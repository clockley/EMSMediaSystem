import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { hostedWorker, readStagingIndex } from "./fixtures/project-worker.mjs";
import { normalizeProjectGuid } from "../src/shared/project-guid.mjs";
import { autosaveStagingGuid, normalizeSnapshotId } from "../src/main-process/staging-index.mjs";
import { baselineFileHashFields } from "../src/shared/media-file-hash.mjs";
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

test("hosted staging registers only successful snapshots and deletes them after the last owner releases them", async t => {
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
  const shared = (await readStagingIndex(stagingDir)).snapshots[snapshotId];
  assert.equal(shared.refCount, 2);
  assert.deepEqual(shared.projectGuids, [owner.projectGuid, second.projectGuid].sort());
  const previousSnapshotId = "0123456789abcdef";
  const previousPath = path.join(stagingDir, previousSnapshotId + ".mp4");
  await writeFile(previousPath, "earlier");
  const liveSource = { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId, previousSnapshotId };
  await client.call("reconcileStagingForProject", {
    ...second, queue: [{ path: sourcePath, liveSource }], detectProtected: true,
  });
  await client.call("reconcileStagingForProject", { ...owner, queue: [] });
  const index = await readStagingIndex(stagingDir);
  for (const id of [snapshotId, previousSnapshotId]) {
    assert.deepEqual(index.snapshots[id].protectedBy, [second.projectGuid]);
  }
  assert.equal(await readFile(staged, "utf8"), "hello");
  await client.call("reconcileStagingForProject", { ...second, queue: [] });
  await assert.rejects(stat(staged), { code: "ENOENT" });
  await assert.rejects(stat(previousPath), { code: "ENOENT" });
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[1]), [
    "staging.ensure", "staging.stat", "staging.ensure", "staging.stat",
    "staging.reconcile", "staging.reconcile", "staging.reconcile",
  ]);
  assert.deepEqual((await readStagingIndex(stagingDir)).snapshots, {});
});

test("staging reconciles conflicting pins and failed reads in a single sidecar request", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-check-originals-"));
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests = t.mock.method(mediaLibrary, "requestSession");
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
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[1]), ["staging.reconcile"]);
  const { snapshots } = await readStagingIndex(stagingDir);
  assert.deepEqual(snapshots[current].protectedBy, []);
  assert.deepEqual(snapshots[older].protectedBy, [projectGuid]);
  assert.deepEqual(snapshots[offline].protectedBy, [projectGuid]);

  await rm(original);
  await client.call("reconcileStagingForProject", request);
  const after = await readStagingIndex(stagingDir);
  assert.deepEqual(after.snapshots[current].protectedBy, [projectGuid]);
});

test("replacing a project at the same path transfers shared snapshots before cleanup", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-staging-transfer-"));
  const stagingDir = path.join(root, "staging");
  const { client } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "service.emproj");
  const old = randomUUID(), replacement = randomUUID();
  const shared = "0123456789abcdef", released = "fedcba9876543210";
  const cue = snapshotId => ({ liveSource: { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId } });
  await client.call("reconcileStagingForProject", {
    projectPath, projectGuid: old, queue: [cue(shared), cue(released)], protectedSnapshotIds: [shared],
  });
  await writeFile(path.join(stagingDir, shared), "shared");
  await writeFile(path.join(stagingDir, released), "old");
  await client.call("reconcileStagingForProject", {
    projectPath, projectGuid: replacement, replaceAtPath: true, queue: [cue(shared)],
  });
  const index = await readStagingIndex(stagingDir);
  assert.deepEqual(Object.keys(index.projects), [replacement]);
  assert.deepEqual(index.snapshots[shared].projectGuids, [replacement]);
  assert.deepEqual(index.snapshots[shared].protectedBy, []);
  assert.equal(await readFile(path.join(stagingDir, shared), "utf8"), "shared");
  await assert.rejects(stat(path.join(stagingDir, released)), { code: "ENOENT" });
});

async function stagedProject(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-staged-project-"));
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, "clip.mp4");
  const projectPath = path.join(root, "service.emproj");
  const autosavePath = path.join(root, "recovery.emproj");
  const projectGuid = randomUUID();
  const snapshotId = "9555e8555c62dcfd";
  const queue = [{ path: sourcePath, liveSource: { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId } }];
  await writeFile(sourcePath, "hello");
  const staged = await client.call("ensureStagedMediaFile", { projectGuid, projectPath: "", sourcePath, snapshotId });
  const save = (file, guid, mediaQueue) => client.call("saveEmprojSnapshot", {
    projectPath: file, snapshot: { projectGuid: guid, mediaQueue }, options: { autosave: file === autosavePath },
  });
  return { client, mediaLibrary, stagingDir, sourcePath, projectPath, autosavePath, projectGuid, snapshotId, queue, staged, save };
}

test("a failed quit RPC keeps the only pin until startup can verify the unindexed autosave", async t => {
  const { client, mediaLibrary, stagingDir, sourcePath, autosavePath, projectGuid, snapshotId, queue, staged, save } =
    await stagedProject(t);
  await save(autosavePath, projectGuid, queue);
  await rm(sourcePath);
  const call = t.mock.method(mediaLibrary, "callRaw");
  call.mock.mockImplementationOnce(async () => {
    mediaLibrary.stop();
    throw new Error("interrupted staging RPC");
  });
  await assert.rejects(client.call("cleanupMediaStagingDir", { autosavePath }), /interrupted staging RPC/);
  assert.equal(call.mock.callCount(), 1);
  assert.equal((await readStagingIndex(stagingDir)).projects[projectGuid].unsaved, true);
  assert.equal(await readFile(staged, "utf8"), "hello");

  await client.close();
  const archive = await readFile(autosavePath);
  await writeFile(autosavePath, "temporarily unreadable");
  await client.call("maintainMediaStagingIndexOnStartup", { autosavePath });
  assert.equal((await readStagingIndex(stagingDir)).projects[projectGuid].unsaved, true);
  await writeFile(autosavePath, archive);
  await client.call("maintainMediaStagingIndexOnStartup", { autosavePath });
  const index = await readStagingIndex(stagingDir);
  const slot = autosaveStagingGuid(autosavePath);
  assert.deepEqual(index.snapshots[snapshotId].projectGuids, [slot]);
  assert.equal(index.projects[slot].archiveGuid, projectGuid);
  assert.equal(await readFile(staged, "utf8"), "hello");
  await save(autosavePath, projectGuid, []);
  await client.call("cleanupMediaStagingDir", { autosavePath });
  await assert.rejects(stat(staged), { code: "ENOENT" });
});

test("quit transfers the only copy from an autosave to a named archive in one commit", async t => {
  const { client, stagingDir, projectPath, sourcePath, autosavePath, projectGuid, snapshotId, queue, staged, save } =
    await stagedProject(t);
  await client.call("reconcileStagingForProject", { projectGuid, projectPath: autosavePath, autosave: true, queue });
  await client.call("reconcileStagingForProject", { projectGuid, projectPath: "", queue: [] });
  await save(autosavePath, projectGuid, []);
  await save(projectPath, projectGuid, queue);
  await rm(sourcePath);
  await client.call("cleanupMediaStagingDir", { projectGuid, projectPath, autosavePath });
  const index = await readStagingIndex(stagingDir);
  assert.deepEqual(index.snapshots[snapshotId].projectGuids, [projectGuid]);
  assert.deepEqual(index.snapshots[snapshotId].protectedBy, [projectGuid]);
  assert.equal(await readFile(staged, "utf8"), "hello");
});

test("startup transfers playback and rollback pins to a replacement archive before sweeping", async t => {
  const { client, mediaLibrary, stagingDir, projectPath, sourcePath, projectGuid, snapshotId, queue, staged, save } =
    await stagedProject(t);
  const previousSnapshotId = "0123456789abcdef";
  const obsolete = "fedcba9876543210";
  queue[0].liveSource.previousSnapshotId = previousSnapshotId;
  await client.call("reconcileStagingForProject", {
    projectGuid, projectPath, queue: [...queue, { liveSource: { ...queue[0].liveSource, snapshotId: obsolete } }],
  });
  await writeFile(path.join(stagingDir, previousSnapshotId), "rollback");
  await writeFile(path.join(stagingDir, obsolete), "obsolete");
  const replacement = randomUUID();
  await save(projectPath, replacement, queue);
  await rm(sourcePath);
  await client.close();
  mediaLibrary.stop();
  await client.call("maintainMediaStagingIndexOnStartup", { autosavePath: "" });
  const index = await readStagingIndex(stagingDir);
  assert.deepEqual(Object.keys(index.projects), [replacement]);
  assert.deepEqual(index.projects[replacement].snapshotIds, [previousSnapshotId, snapshotId]);
  assert.equal(await readFile(staged, "utf8"), "hello");
  assert.equal(await readFile(path.join(stagingDir, previousSnapshotId), "utf8"), "rollback");
  await assert.rejects(stat(path.join(stagingDir, obsolete)), { code: "ENOENT" });
});

test("a pin finishing after Save As preserves the saved path in the index and quit list", async t => {
  const { client, mediaLibrary, stagingDir, projectPath, sourcePath, projectGuid, snapshotId, queue, staged, save } =
    await stagedProject(t);
  const lateSource = sourcePath + ".wav";
  await writeFile(lateSource, "later");
  const hashing = Promise.withResolvers(), resume = Promise.withResolvers();
  const context = {
    console, mainWorker: client, activeProjectPath: "", activeProjectGuid: projectGuid,
    isRemoteMediaPath: () => false, isVirtualMediaPath: () => false, localFileSystemPathFromMediaPath: p => p,
    normalizeProjectGuid, normalizeSnapshotId, baselineFileHashFields, startMediaStagingMaintenanceOnStartup: () => {},
    getItemMediaStagingCapability: async () => ({ tier: "full", stagingDir }),
    mediaLibrary: { async computeMediaVersion(file) {
      hashing.resolve();
      await resume.promise;
      return mediaLibrary.computeMediaVersion(file);
    } },
  };
  const handlers = main.slice(main.indexOf("async function ensureStagedMediaFile("),
    main.indexOf("async function resolveStagedMediaPath("));
  const pin = vm.runInNewContext(handlers + "\npinMediaSource", context);
  const pending = pin({ path: lateSource });
  await hashing.promise;
  await save(projectPath, projectGuid, queue);
  context.activeProjectPath = projectPath;
  await client.call("reconcileStagingForProject", { projectGuid, projectPath, queue, replaceAtPath: true });
  resume.resolve();
  const late = await pending;
  const saved = (await readStagingIndex(stagingDir)).projects[projectGuid];
  assert.equal(saved.path, projectPath);
  assert.equal(saved.unsaved, undefined);
  assert.deepEqual(saved.snapshotIds, [snapshotId, late.liveSource.snapshotId].sort());
  await rm(sourcePath);
  await client.call("cleanupMediaStagingDir", {});
  assert.deepEqual((await readStagingIndex(stagingDir)).projects[projectGuid].snapshotIds, [snapshotId]);
  await assert.rejects(stat(late.resolvedPath), { code: "ENOENT" });
  assert.equal(await readFile(staged, "utf8"), "hello");
});

test("startup preserves recovery holds across sidecar restart while collecting new orphans", async t => {
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), "ems-held-snapshots-"));
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(stagingDir, { recursive: true, force: true }));
  const held = "0123456789abcdef";
  const orphan = "fedcba9876543210";
  const saved = path.join(stagingDir, held + ".mp4");
  const stale = path.join(stagingDir, orphan + ".wav");
  const probe = path.join(stagingDir, ".ems-reflink-probe-abandoned");
  await writeFile(saved, "recover me");
  await writeFile(path.join(stagingDir, "staging-index.json"), "{broken");
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  await client.close();
  mediaLibrary.stop();
  await writeFile(stale, "unreferenced");
  await writeFile(probe, "probe");
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  assert.deepEqual((await readStagingIndex(stagingDir)).recoverySnapshotIds, [held]);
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
  const index = await readStagingIndex(stagingDir);
  assert.equal(index.projects[guid].path, projectPath);
  assert.deepEqual(index.projects[guid].snapshotIds, [pin]);

  // Once the named archive also releases the pin, it is no longer retained.
  await api.handleWriteProjectFile(null, { filePath: projectPath, data: JSON.stringify({ ...state, mediaQueue: [] }), mode: "working" });
  await assert.rejects(stat(staged), { code: "ENOENT" });
});

test("autosave staging owners survive reload and are swept using the archive GUID", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-autosave-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const autosavePath = path.join(root, "autosave.emproj");
  const { client, mediaLibrary } = hostedWorker(t, root);
  const archiveGuid = randomUUID();
  const owner = autosaveStagingGuid(autosavePath);
  const pin = "0123456789abcdef";
  const queue = [{ liveSource: { mode: "linked", strategy: "snapshot", stagingTier: "full", snapshotId: pin } }];
  const save = projectGuid => client.call("saveEmprojSnapshot", {
    projectPath: autosavePath, snapshot: { projectGuid, mediaQueue: [] },
  });
  await save(archiveGuid);
  await client.call("reconcileStagingForProject", {
    projectGuid: archiveGuid, projectPath: autosavePath, queue, autosave: true, stagingDir: root,
  });
  await writeFile(path.join(root, pin), "snapshot");
  mediaLibrary.stop();
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir: root });
  const index = await readStagingIndex(root);
  assert.equal(index.projects[owner].archiveGuid, archiveGuid);
  assert.deepEqual(index.projects[owner].snapshotIds, [pin]);
  await save(randomUUID());
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir: root });
  assert.deepEqual((await readStagingIndex(root)).projects, {});
  await assert.rejects(stat(path.join(root, pin)), { code: "ENOENT" });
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
  assert.deepEqual((await readStagingIndex(stagingDir)).projects, {});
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
  const index = await readStagingIndex(stagingDir);
  assert.deepEqual(index.snapshots[pin].projectGuids, owners.sort());
});
