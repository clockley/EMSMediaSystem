import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { Worker } from "node:worker_threads";
import { createMainWorkerClient } from "../src/main-process/worker-client.mjs";
import { autosaveStagingGuid, normalizeProjectGuid, StagingIndex } from "../src/main-process/staging-index.mjs";
import { writeAutosaveChunks } from "../src/shared/autosave-stream.mjs";
import { readEmprojProjectGuid } from "../src/main-process/emproj.mjs";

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

test("production autosaves retain saved working pins through removal, quit, and worker restart", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-pin-persistence-"));
  const client = createMainWorkerClient({
    spawnWorker: ({ env }) => new Worker(new URL("../src/main-process/worker.mjs", import.meta.url), { env }),
    getEnv: () => ({ ...process.env, EMS_IS_PACKAGED: "0" }),
  });
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  const source = path.join(root, "pad.wav");
  const projectPath = path.join(root, "Service.emproj");
  const autosavePath = path.join(root, "autosave.emproj");
  const stagingDir = path.join(root, "staging");
  const guid = randomUUID();
  const originalAudio = pcmWav(100);
  await writeFile(source, originalAudio);
  const pin = await client.call("hashMediaFile", { filePath: source });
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
  const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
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
  const client = createMainWorkerClient({
    spawnWorker: ({ env }) => new Worker(new URL("../src/main-process/worker.mjs", import.meta.url), { env }),
    getEnv: () => ({ ...process.env, EMS_IS_PACKAGED: "0" }),
  });
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  const source = path.join(root, "pad.wav");
  const projectPath = path.join(root, "autosave.emproj");
  const stagingDir = path.join(root, "staging");
  const guid = randomUUID();
  const recoveryAudio = pcmWav(300);
  await writeFile(source, recoveryAudio);
  const pin = await client.call("hashMediaFile", { filePath: source });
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
  const client = createMainWorkerClient({
    spawnWorker: () => new Worker(new URL("../src/main-process/worker.mjs", import.meta.url), {
      env: { ...process.env, EMS_IS_PACKAGED: "0", TMPDIR: source, TEMP: source, TMP: source, EMS_HOST_HASHER: "1" },
    }),
    onHostRequest: () => "aaaaaaaaaaaaaaaa",
  });
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });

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
  const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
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
  const client = createMainWorkerClient({
    spawnWorker: () => new Worker(new URL("../src/main-process/worker.mjs", import.meta.url)),
  });
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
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
