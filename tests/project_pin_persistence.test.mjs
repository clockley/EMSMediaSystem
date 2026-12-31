import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { hostedWorker } from "./fixtures/project-worker.mjs";
import { autosaveStagingGuid, normalizeProjectGuid, StagingIndex } from "../src/main-process/staging-index.mjs";
import { writeAutosaveChunks } from "../src/shared/autosave-stream.mjs";
import { readEmprojProjectGuid } from "../src/main-process/emproj.mjs";

const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");

function pcmWav(sample) {
  const bytes = Buffer.alloc(44 + 1600);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(1600, 40);
  for (let offset = 44; offset < bytes.length; offset += 2) bytes.writeInt16LE(sample, offset);
  return bytes;
}

test("concurrent staging probes share a request and retry after a service failure", async t => {
  const first = Promise.withResolvers();
  const probe = t.mock.fn(async () => true);
  probe.mock.mockImplementationOnce(() => first.promise);
  const source = main.slice(main.indexOf("function stagingCapabilityPayload("),
    main.indexOf("async function getItemMediaStagingCapability("));
  const capability = vm.runInNewContext(source + "\ngetSessionMediaStagingCapability", {
    mediaStagingDir: () => "/staging", process: { platform: "linux" },
    mkdir: async () => {}, realpath: async file => file, stat: async () => ({ dev: 1 }),
    filesystemTypeForPath: async () => "btrfs", COW_FSTYPES_BY_PLATFORM: { linux: new Set(["btrfs"]) },
    startMediaStagingMaintenanceOnStartup: async () => {}, stagingCapabilityCache: new Map(),
    mediaLibrary: { probeMediaStaging: probe },
  });
  const pending = Promise.all([capability(), capability()]);
  await new Promise(setImmediate);
  assert.equal(probe.mock.callCount(), 1);
  first.reject(new Error("sidecar stopped"));
  assert.deepEqual((await pending).map(result => result.tier), ["warn-only", "warn-only"]);
  assert.equal((await capability()).tier, "full");
  assert.equal((await capability()).tier, "full");
  assert.equal(probe.mock.callCount(), 2);
});

test("hosted staging registers only successful snapshots and sends one deletion after the last owner releases them", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-hosted-staging-"));
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests = t.mock.method(mediaLibrary, "requestSession");
  const owner = { stagingDir, projectGuid: randomUUID() };
  const second = { stagingDir, projectGuid: randomUUID() };
  const sourcePath = path.join(root, "intro.MP4");
  const snapshotId = "9555e8555c62dcfd"; // XXH3-64 of "hello"
  const pin = { sourcePath, snapshotId };
  await writeFile(sourcePath, "changed");
  await assert.rejects(client.call("ensureStagedMediaFile", { ...owner, ...pin }), /source changed/);
  assert.equal(await client.call("verifyAndRegisterStagedSnapshot", { ...owner, ...pin }), null);
  await assert.rejects(stat(path.join(stagingDir, "staging-index.json")), { code: "ENOENT" });

  await writeFile(sourcePath, "hello");
  const staged = await client.call("ensureStagedMediaFile", { ...owner, ...pin });
  await rm(sourcePath);
  const restored = await client.call("verifyAndRegisterStagedSnapshot", { ...second, ...pin });
  assert.equal(restored.stagedPath, staged);
  assert.equal(restored.info.size, 5);
  assert.equal(restored.info.mtimeMs, (await stat(staged)).mtimeMs);
  const previousSnapshotId = "0123456789abcdef";
  const previousPath = path.join(stagingDir, previousSnapshotId + ".mp4");
  await writeFile(previousPath, "earlier");
  const liveSource = { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId, previousSnapshotId };
  await client.call("reconcileStagingForProject", {
    ...second, queue: [{ path: sourcePath, liveSource }], detectProtected: true,
  });
  await client.call("reconcileStagingForProject", { ...owner, queue: [] });
  const index = await new StagingIndex(stagingDir).load();
  for (const id of [snapshotId, previousSnapshotId]) {
    assert.deepEqual(index.snapshots[id].protectedBy, [second.projectGuid]);
  }
  assert.equal(await readFile(staged, "utf8"), "hello");
  await client.call("reconcileStagingForProject", { ...second, queue: [] });
  await assert.rejects(stat(staged), { code: "ENOENT" });
  await assert.rejects(stat(previousPath), { code: "ENOENT" });
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[1]), [
    "staging.ensure", "staging.stat", "staging.ensure", "staging.stat", "media.baselines", "staging.delete",
  ]);
  assert.deepEqual(requests.mock.calls.at(-1).arguments[2][0].snapshotIds, [previousSnapshotId, snapshotId]);
});

test("staging checks each original once and protects conflicting pins or failed reads", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-check-originals-"));
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const batches = t.mock.method(mediaLibrary, "computeMediaBaselines");
  const original = path.join(root, "song.wav");
  const missing = path.join(root, "missing.wav");
  await writeFile(original, "hello");
  const current = "9555e8555c62dcfd";
  const older = "0123456789abcdef";
  const offline = "0000000000000000";
  const cue = (path, snapshotId, pinnedFileHash) => ({
    path, liveSource: { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId, pinnedFileHash },
  });
  const projectGuid = randomUUID();
  const request = {
    stagingDir, projectGuid, detectProtected: true,
    queue: [cue(original, current), cue(original, older, current), cue(missing, offline)],
  };
  await client.call("reconcileStagingForProject", request);
  assert.equal(batches.mock.callCount(), 1);
  assert.deepEqual(batches.mock.calls[0].arguments[0].map(entry => entry.path), [original, missing]);
  const { snapshots } = await new StagingIndex(stagingDir).load();
  assert.deepEqual(snapshots[current].protectedBy, []);
  assert.deepEqual(snapshots[older].protectedBy, [projectGuid]);
  assert.deepEqual(snapshots[offline].protectedBy, [projectGuid]);

  batches.mock.mockImplementationOnce(() => { throw new Error("sidecar stopped"); });
  await client.call("reconcileStagingForProject", request);
  const after = await new StagingIndex(stagingDir).load();
  assert.deepEqual(after.snapshots[current].protectedBy, [projectGuid]);
});

test("startup never sends snapshots held for recovery to the sidecar for deletion", async t => {
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), "ems-held-snapshots-"));
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(stagingDir, { recursive: true, force: true }));
  const deletions = t.mock.method(mediaLibrary, "deleteStagedSnapshots");
  const held = "0123456789abcdef";
  const orphan = "fedcba9876543210";
  const saved = path.join(stagingDir, held + ".mp4");
  const stale = path.join(stagingDir, orphan + ".wav");
  const probe = path.join(stagingDir, ".ems-reflink-probe-abandoned");
  await writeFile(saved, "recover me");
  await writeFile(path.join(stagingDir, "staging-index.json"), "{broken");
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  await client.close();
  await writeFile(stale, "unreferenced");
  await writeFile(probe, "probe");
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  assert.deepEqual(deletions.mock.calls.map(call => call.arguments[0].snapshotIds), [[], [orphan]]);
  assert.equal(await readFile(saved, "utf8"), "recover me");
  await assert.rejects(stat(stale), { code: "ENOENT" });
  await assert.rejects(stat(probe), { code: "ENOENT" });
});

test("production autosaves retain saved working pins through removal, quit, and worker restart", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-pin-persistence-"));
  const source = path.join(root, "pad.wav");
  const projectPath = path.join(root, "Service.emproj");
  const autosavePath = path.join(root, "autosave.emproj");
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const guid = randomUUID();
  const originalAudio = pcmWav(100);
  await writeFile(source, originalAudio);
  const pin = await mediaLibrary.hashFile(source);
  const info = await stat(source);
  const cue = {
    id: randomUUID(), groupId: null, type: "audio", path: source, name: "Pad",
    fileHash: pin, fileHashAlg: "xxh3-64", sizeBytes: info.size, modifiedTime: info.mtime.toISOString(),
    liveSource: {
      mode: "linked", strategy: "snapshot", stagingTier: "full", originalPath: source,
      snapshotId: pin, pinnedFileHash: pin, pinnedSizeBytes: info.size, pinnedMtimeMs: info.mtimeMs,
    },
  };
  const staged = await client.call("ensureStagedMediaFile", {
    sourcePath: source, snapshotId: pin, stagingDir, projectPath: "", projectGuid: guid, activeProjectGuid: guid,
  });

  // Exercise the production handlers without booting Electron's window services.
  const handlers = main.slice(main.indexOf("async function handleWriteProjectFile("), main.indexOf("async function handleSetActiveProjectPath("));
  const context = {
    console, normalizeProjectGuid, projectFileVersion: async path => (await stat(path)).mtimeMs, activeAutosaveId: "", activeProjectPath: "", activeProjectGuid: guid,
    mainWorker: client, mediaStagingDir: () => stagingDir, autosaveProjectFilePath: () => autosavePath,
    projectWriterAppInfo: () => ({ name: "EMS", version: "test" }),
    saveEmprojSnapshotOffThread: payload => client.call("saveEmprojSnapshot", payload),
    normalizeQueueForWorkerStaging: queue => queue,
    settings: { getSync: () => autosavePath, flush: async () => {} },
    writeSettings: async () => {}, rememberProjectFolder: async () => {},
    AUTOSAVE_PROJECT_PATH_KEY: "autosaveProjectPath", projectGuidFromSnapshot: state => state.projectGuid,
  };
  context.reconcileStagingForProject = payload => client.call("reconcileStagingForProject", {
    ...payload, stagingDir, activeProjectGuid: context.activeProjectGuid,
  });
  const api = vm.runInNewContext(`${handlers}\n({ handleWriteProjectFile, handleSaveAutosaveProjectState })`, context);
  async function autosave(snapshot) {
    const token = randomUUID();
    await client.call("beginAutosave", { token });
    await writeAutosaveChunks(snapshot, chunk => client.call("appendAutosave", { token, chunk }), () => {});
    return api.handleSaveAutosaveProjectState(token);
  }
  const state = { schemaVersion: 2, projectPath, projectGuid: guid, project: { guid }, projectStorageMode: "working", mediaQueue: [cue] };
  await api.handleWriteProjectFile(null, { filePath: projectPath, data: JSON.stringify(state), mode: "working", activateProject: true });
  await autosave(state);
  const savedBytes = await readFile(projectPath);
  const recoveryBeforeFailure = await readFile(autosavePath);
  const incomplete = randomUUID();
  await client.call("beginAutosave", { token: incomplete });
  await client.call("appendAutosave", { token: incomplete, chunk: '{"mediaQueue":[' });
  await assert.rejects(api.handleSaveAutosaveProjectState(incomplete));
  assert.deepEqual(await readFile(autosavePath), recoveryBeforeFailure);

  await writeFile(source, pcmWav(200));
  await autosave({ ...state, mediaQueue: [] });
  assert.deepEqual(await readFile(projectPath), savedBytes);
  assert.equal(await readEmprojProjectGuid(projectPath), guid);
  assert.equal(await readEmprojProjectGuid(autosavePath), guid);
  assert.deepEqual(await readFile(staged), originalAudio);

  await client.call("cleanupMediaStagingDir", {
    projectGuid: guid, projectPath, queue: [], activeProjectGuid: guid, stagingDir,
  });
  assert.deepEqual(await readFile(staged), originalAudio);
  await client.call("cleanupMediaStagingDir", {
    projectGuid: guid, projectPath: autosavePath, queue: [], autosave: true, activeProjectGuid: guid, stagingDir,
  });
  await client.close();
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  assert.deepEqual(await readFile(staged), originalAudio);
  const index = new StagingIndex(stagingDir);
  await index.load();
  assert.equal(index.index.projects[guid].path, projectPath);
  assert.deepEqual(index.index.projects[guid].snapshotIds, [pin]);

  // Once the named archive also releases the pin, it is no longer retained.
  await api.handleWriteProjectFile(null, { filePath: projectPath, data: JSON.stringify({ ...state, mediaQueue: [] }), mode: "working" });
  await assert.rejects(stat(staged), { code: "ENOENT" });
});

test("autosave staging owners survive reload and are swept using the archive GUID", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-autosave-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const autosavePath = path.join(root, "autosave.emproj");
  await writeFile(autosavePath, "archive placeholder");
  const archiveGuid = randomUUID();
  const owner = autosaveStagingGuid(autosavePath);
  const pin = "0123456789abcdef";
  const index = new StagingIndex(root);
  await index.reconcileProject({ projectGuid: owner, archiveGuid, projectPath: autosavePath, snapshotIds: [pin] });
  const reloaded = new StagingIndex(root);
  await reloaded.load();
  assert.deepEqual(await reloaded.sweepGhostProjects(async () => archiveGuid), []);
  assert.deepEqual(reloaded.index.projects[owner].snapshotIds, [pin]);
  assert.deepEqual(await reloaded.sweepGhostProjects(async () => randomUUID()), [pin]);
});

test("recovery-only pins survive quit and restart, then release when the autosave slot is replaced", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-recovery-pins-"));
  const source = path.join(root, "pad.wav");
  const projectPath = path.join(root, "autosave.emproj");
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const guid = randomUUID();
  const recoveryAudio = pcmWav(300);
  await writeFile(source, recoveryAudio);
  const pin = await mediaLibrary.hashFile(source);
  const staged = await client.call("ensureStagedMediaFile", {
    sourcePath: source, snapshotId: pin, stagingDir, projectPath: "", projectGuid: guid, activeProjectGuid: guid,
  });
  const queue = [{ path: source, liveSource: { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId: pin } }];
  await client.call("saveEmprojSnapshot", { projectPath, snapshot: { projectGuid: guid, mediaQueue: queue } });
  await client.call("reconcileStagingForProject", { projectPath, projectGuid: guid, queue, stagingDir, autosave: true });
  await client.call("cleanupMediaStagingDir", { projectPath, projectGuid: guid, queue, stagingDir, autosave: true });
  await client.close();
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  assert.deepEqual(await readFile(staged), recoveryAudio);
  const replacementGuid = randomUUID();
  await client.call("saveEmprojSnapshot", { projectPath, snapshot: { projectGuid: replacementGuid, mediaQueue: [] } });
  await client.call("reconcileStagingForProject", { projectPath, projectGuid: replacementGuid, queue: [], stagingDir, autosave: true });
  await assert.rejects(stat(staged), { code: "ENOENT" });
});

test("quit reconciles the autosave, active and earlier projects without an extraction workspace", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-quit-staging-"));
  const stagingDir = path.join(root, "staging");
  const source = path.join(root, "clip.mp4");
  await writeFile(source, "packed clip");
  // A file in place of the temp directory makes any full snapshot load fail.
  const { client } = hostedWorker(t, stagingDir, { env: { TMPDIR: source, TEMP: source, TMP: source } });
  t.after(() => rm(root, { recursive: true, force: true }));

  const activeProjectGuid = randomUUID();
  const activeProjectPath = path.join(root, "active.emproj");
  const autosavePath = path.join(root, "autosave.emproj");
  const projects = [
    { projectPath: activeProjectPath, projectGuid: activeProjectGuid },
    { projectPath: path.join(root, "earlier.emproj"), projectGuid: randomUUID() },
    { projectPath: autosavePath, projectGuid: activeProjectGuid, autosave: true },
  ];
  const pin = "0123456789abcdef";
  const staged = path.join(stagingDir, pin + ".mp4");
  const liveSource = { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId: pin };
  for (const project of projects) {
    await client.call("saveEmprojSnapshot", {
      projectPath: project.projectPath,
      snapshot: { projectGuid: project.projectGuid, mediaQueue: [{ path: source }] },
      options: { packMedia: true, autosave: project.autosave },
    });
    // These session pins have all been released by the saved archives.
    await client.call("reconcileStagingForProject", { ...project, queue: [{ liveSource }], stagingDir });
  }
  await writeFile(staged, "staged");
  await assert.rejects(client.call("loadEmprojSnapshot", { projectPath: activeProjectPath }), /ENOTDIR|ENOENT/);
  const cleanup = main.slice(main.indexOf("async function cleanupMediaStagingDir()"),
    main.indexOf("async function handleCleanupProjectStaging("));
  const quit = vm.runInNewContext(cleanup + "\ncleanupMediaStagingDir", {
    console, mainWorker: client, activeProjectPath, activeProjectGuid,
    autosaveProjectPathFromSettings: () => autosavePath, mediaStagingDir: () => stagingDir,
    stagingCapabilityCache: new Map(),
  });
  await quit();
  await assert.rejects(stat(staged), { code: "ENOENT" });
  assert.deepEqual((await new StagingIndex(stagingDir).load()).projects, {});
});

test("quit retains pins when a named archive is unreadable or replaced by another project", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-quit-guard-"));
  const stagingDir = path.join(root, "staging");
  const { client } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const pin = "0123456789abcdef";
  const owners = [randomUUID(), randomUUID()];
  for (const [index, projectGuid] of owners.entries()) {
    const projectPath = path.join(root, index + ".emproj");
    if (index === 0) await writeFile(projectPath, "unreadable");
    else await client.call("saveEmprojSnapshot", { projectPath, snapshot: { projectGuid: randomUUID(), mediaQueue: [] } });
    await client.call("reconcileStagingForProject", {
      projectGuid, projectPath, stagingDir,
      queue: [{ liveSource: { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId: pin } }],
    });
  }
  await client.call("cleanupMediaStagingDir", { stagingDir });
  const index = await new StagingIndex(stagingDir).load();
  assert.deepEqual(index.snapshots[pin].projectGuids, owners.sort());
});
