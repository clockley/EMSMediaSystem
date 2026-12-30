import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  Mp4FormatError,
  analyzeMp4SyncSamples,
  analyzeMp4SyncSamplesUncached,
  clearMp4SyncAnalysisCache,
  closeMp4SyncWorker,
} from "../src/main-process/mp4-sync-fix.mjs";
import settings from "../src/main-process/settings.mjs";
import { createMainWorkerClient } from "../src/main-process/worker-client.mjs";
import { buildMp4 } from "./fixtures/synthetic-mp4.mjs";

const PROJECT_GUID = "11111111-1111-4111-8111-111111111111";

function createThreadBackedMainWorkerClient() {
  const workerPath = new URL("../src/main-process/worker.mjs", import.meta.url);
  return createMainWorkerClient({
    spawnWorker: ({ env }) => new Worker(workerPath, { env }),
    getEnv: () => ({
      ...process.env,
      EMS_IS_PACKAGED: "0",
    }),
  });
}

test("worker.mjs handles off-thread project save/load, background audio import, cleanup, baselines, preflight, relink, and staging", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-main-worker-test-"));
  const client = createThreadBackedMainWorkerClient();
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });

  const clipPath = path.join(root, "intro.mp4");
  const audioPath = path.join(root, "pad.ogg");
  const projectPath = path.join(root, "service.emproj");
  const stagingDir = path.join(root, "staging");
  await writeFile(clipPath, "intro-video-bytes", "utf8");
  await writeFile(audioPath, "ambient-pad-bytes", "utf8");

  // 1. Baselines + preflight (including metadata-only drift without hash)
  const baselines = await client.call("computeMediaBaselines", {
    entries: [
      { path: "ems-media://token/1", fsPath: clipPath },
      { path: "https://example.com/live.m3u8" },
    ],
  });
  assert.equal(baselines.length, 2);
  assert.equal(baselines[0].path, "ems-media://token/1");
  assert.ok(baselines[0].baseline?.fileHash);
  assert.equal(baselines[1].baseline, null);

  const preflightOk = await client.call("preflightCheckMedia", {
    items: [
      {
        path: "ems-media://token/1",
        resolvedFsPath: clipPath,
        ...baselines[0].baseline,
      },
    ],
  });
  assert.equal(preflightOk[0].status, "ok");

  // Metadata-only baseline with drifted mtime and no stored hash must report "changed"
  const preflightDriftedNoHash = await client.call("preflightCheckMedia", {
    items: [
      {
        path: clipPath,
        sizeBytes: baselines[0].baseline.sizeBytes,
        modifiedTime: "2000-01-01T00:00:00.000Z",
      },
    ],
  });
  assert.equal(preflightDriftedNoHash[0].status, "changed");
  assert.equal(preflightDriftedNoHash[0].confirmedByHash, false);

  // Touch mtime without changing contents; stored hash confirms "ok"
  const later = new Date(Date.now() + 5000);
  await utimes(clipPath, later, later);
  const preflightHashConfirmed = await client.call("preflightCheckMedia", {
    items: [
      {
        path: clipPath,
        ...baselines[0].baseline,
      },
    ],
  });
  assert.equal(preflightHashConfirmed[0].status, "ok");
  assert.equal(preflightHashConfirmed[0].currentFileHash, baselines[0].baseline.fileHash);

  // 2. Relink scan preserves originalPath and reports progress
  const progressUpdates = [];
  const relink = await client.call(
    "findRelinkMatches",
    {
      searchRoot: root,
      missingItems: [
        {
          index: 3,
          originalPath: "/old/folder/intro.mp4",
          sizeBytes: baselines[0].baseline.sizeBytes,
          fileHash: baselines[0].baseline.fileHash,
          fileHashAlg: baselines[0].baseline.fileHashAlg,
        },
      ],
    },
    {
      onProgress: (p) => progressUpdates.push(p),
    },
  );
  assert.ok(progressUpdates.length >= 1);
  assert.equal(relink.matches.length, 1);
  assert.equal(relink.matches[0].index, 3);
  assert.equal(relink.matches[0].path, clipPath);
  assert.equal(relink.matches[0].originalPath, "/old/folder/intro.mp4");

  // 3. Save packed .emproj from serialized JSON string (JSON.parse off main thread)
  await assert.rejects(
    client.call("saveEmprojSnapshot", {
      projectPath,
      serializedSnapshot: "{not-json",
    }),
    /Project data is invalid JSON/,
  );

  const saved = await client.call("saveEmprojSnapshot", {
    projectPath,
    serializedSnapshot: JSON.stringify({
      projectGuid: PROJECT_GUID,
      mediaQueue: [{ path: clipPath, name: "Intro" }],
    }),
    returnMetadata: true,
    appInfo: { name: "EMS Media System", version: "test" },
    options: { packMedia: true, stagingDir },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.projectGuid, PROJECT_GUID);
  assert.equal(saved.mediaQueue.length, 1);

  // 4. Load packed .emproj with serialized JSON string (JSON.stringify off main thread)
  const loaded = await client.call("loadEmprojSnapshot", {
    projectPath,
    includeSerialized: true,
  });
  assert.ok(loaded.snapshotSessionId);
  assert.equal(JSON.parse(loaded.data).projectGuid, PROJECT_GUID);
  const extractedClipPath = loaded.snapshot.mediaQueue[0].path;
  assert.equal((await stat(extractedClipPath)).isFile(), true);
  const extractedRoot = path.dirname(path.dirname(extractedClipPath));

  // Import background audio into the worker-owned packed extraction root
  const importedAudio = await client.call("importProjectBackgroundAudio", {
    snapshotSessionId: loaded.snapshotSessionId,
    source: audioPath,
  });
  assert.equal((await stat(importedAudio)).isFile(), true);

  // Clean up extracted project media in the worker
  await client.call("cleanupExtractedProjectMedia", {
    snapshotSessionId: loaded.snapshotSessionId,
  });
  await assert.rejects(stat(extractedRoot), { code: "ENOENT" });

  // 5. Staging lifecycle (startup maintenance, ensureStagedMediaFile, reconcile, quit cleanup)
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  const stagedPath = await client.call("ensureStagedMediaFile", {
    sourcePath: clipPath,
    snapshotId: baselines[0].baseline.fileHash,
    stagingDir,
    projectPath,
    projectGuid: PROJECT_GUID,
    activeProjectGuid: PROJECT_GUID,
  });
  assert.equal((await stat(stagedPath)).isFile(), true);

  await client.call("reconcileStagingForProject", {
    projectGuid: PROJECT_GUID,
    projectPath,
    queue: [],
    detectProtected: false,
    stagingDir,
    activeProjectGuid: PROJECT_GUID,
  });
  await assert.rejects(stat(stagedPath), { code: "ENOENT" });
});

test("mp4-sync-fix worker pool runs concurrent scans off-thread and preserves Buffer + Mp4FormatError contracts", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-mp4-worker-test-"));
  t.after(async () => {
    closeMp4SyncWorker();
    await rm(root, { recursive: true, force: true });
  });

  const mixed = buildMp4({ kinds: ["idr", "p", "i", "p", "idr", "p", "i", "p"] });
  const clipA = path.join(root, "a.mp4");
  const clipB = path.join(root, "b.mp4");
  const truncated = path.join(root, "truncated.mp4");
  await writeFile(clipA, mixed);
  await writeFile(clipB, mixed);
  // Claim a 64-byte moov box at the end of a 12-byte buffer so parse fails with Mp4FormatError.
  const badBuf = Buffer.alloc(12);
  badBuf.writeUInt32BE(64, 0);
  badBuf.write("moov", 4, "latin1");
  await writeFile(truncated, badBuf);

  const [resA, resB] = await Promise.all([
    analyzeMp4SyncSamplesUncached(clipA),
    analyzeMp4SyncSamplesUncached(clipB),
  ]);
  assert.ok(resA && resB);
  assert.equal(Buffer.isBuffer(resA.patchBytes), true, "patchBytes must be a Node Buffer");
  assert.equal(Buffer.isBuffer(resB.patchBytes), true, "patchBytes must be a Node Buffer");
  const target = Buffer.alloc(resA.patchBytes.length);
  resA.patchBytes.copy(target);
  assert.deepEqual(target, resA.patchBytes);

  await assert.rejects(
    analyzeMp4SyncSamplesUncached(truncated),
    (err) => err instanceof Mp4FormatError,
  );
  await assert.rejects(
    analyzeMp4SyncSamplesUncached(path.join(root, "missing.mp4")),
    { code: "ENOENT" },
  );
});

test("settings.flush serializes concurrent async writes without losing in-flight mutations", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-settings-async-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  await settings.init(path.join(root, "nested-profile"));
  settings.setSync("step", 1);
  const f1 = settings.flush();
  await settings.set("step", 2);
  await settings.set("nested.flag", true);
  const f2 = settings.flush();
  await Promise.all([f1, f2]);

  const disk = JSON.parse(
    await readFile(path.join(root, "nested-profile", "settings.json"), "utf8"),
  );
  assert.deepEqual(disk, {
    step: 2,
    nested: { flag: true },
  });

  // Prototype-pollution guard & primitive intermediate replacement
  settings.setSync("step.inner", 42);
  settings.setSync("__proto__.polluted", true);
  assert.equal(({}).polluted, undefined);
  await settings.flush();
  const afterOverwrite = JSON.parse(
    await readFile(path.join(root, "nested-profile", "settings.json"), "utf8"),
  );
  assert.deepEqual(afterOverwrite, {
    step: { inner: 42 },
    nested: { flag: true },
  });
});

test("worker crash recovery preserves packed extracted roots, unsaved staging cleanup, and session isolation", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-worker-recovery-"));
  let currentThread = null;
  const workerPath = new URL("../src/main-process/worker.mjs", import.meta.url);
  const client = createMainWorkerClient({
    spawnWorker: ({ env }) => {
      currentThread = new Worker(workerPath, { env });
      return currentThread;
    },
    getEnv: () => ({ ...process.env, EMS_IS_PACKAGED: "0" }),
  });
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });

  const clipPath = path.join(root, "clip.mp4");
  const audioPath = path.join(root, "music.ogg");
  const projectPath = path.join(root, "packed.emproj");
  const stagingDir = path.join(root, "staging");
  const unsavedGuid = "22222222-2222-4222-8222-222222222222";
  await writeFile(clipPath, "video-bytes", "utf8");
  await writeFile(audioPath, "audio-bytes", "utf8");

  await client.call("saveEmprojSnapshot", {
    projectPath,
    snapshot: { projectGuid: PROJECT_GUID, mediaQueue: [{ path: clipPath }] },
    appInfo: {},
    options: { packMedia: true, stagingDir },
  });
  const loaded = await client.call("loadEmprojSnapshot", { projectPath });
  assert.ok(loaded.extractedRoot);
  assert.equal((await stat(loaded.extractedRoot)).isDirectory(), true);

  // Stage an unsaved project's media snapshot in worker #1
  const clipHash = await client.call("hashMediaFile", { filePath: clipPath });
  const stagedPath = await client.call("ensureStagedMediaFile", {
    sourcePath: clipPath,
    snapshotId: clipHash,
    stagingDir,
    projectPath: "",
    projectGuid: unsavedGuid,
    activeProjectGuid: unsavedGuid,
  });
  assert.equal((await stat(stagedPath)).isFile(), true);

  // Simulate an abrupt worker crash!
  await currentThread.terminate();

  // Respawned worker #2 still imports background audio into the recovered extractedRoot
  const imported = await client.call("importProjectBackgroundAudio", {
    snapshotSessionId: loaded.snapshotSessionId,
    extractedRoot: loaded.extractedRoot,
    source: audioPath,
  });
  assert.equal((await stat(imported)).isFile(), true);

  // Respawned worker #2 still cleans up extractedRoot without leaking /tmp/ems-emproj-*
  await client.call("cleanupExtractedProjectMedia", {
    snapshotSessionId: loaded.snapshotSessionId,
    extractedRoot: loaded.extractedRoot,
  });
  await assert.rejects(stat(loaded.extractedRoot), { code: "ENOENT" });

  // Respawned worker #2 still cleans up unsaved staging snapshots recorded on disk
  await client.call("cleanupMediaStagingDir", {
    projectGuid: PROJECT_GUID,
    projectPath,
    queue: [],
    activeProjectGuid: PROJECT_GUID,
    stagingDir,
  });
  await assert.rejects(stat(stagedPath), { code: "ENOENT" });

  // Concurrent close() calls share one shutdown promise cleanly
  await Promise.all([client.close(), client.close()]);
  assert.equal(client.isRunning(), false);
});

test("mp4-sync-fix evicts transient worker lifecycle errors from analysisCache so subsequent opens recover", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-mp4-cache-recovery-"));
  t.after(async () => {
    closeMp4SyncWorker();
    clearMp4SyncAnalysisCache();
    await rm(root, { recursive: true, force: true });
  });

  const clip = path.join(root, "recover.mp4");
  await writeFile(clip, buildMp4({ kinds: ["idr", "p", "i", "p", "idr", "p", "i", "p"] }));
  const info = await stat(clip);

  const inFlight = analyzeMp4SyncSamples(clip, info);
  closeMp4SyncWorker();
  assert.equal(await inFlight, null);

  // Next open must NOT be poisoned with null — it spawns a fresh worker and repairs stss!
  const recovered = await analyzeMp4SyncSamples(clip, info);
  assert.ok(recovered?.patchBytes);
  assert.equal(Buffer.isBuffer(recovered.patchBytes), true);
});


test("worker cancellation settles locally and ignores late progress and results", { timeout: 1000 }, async () => {
  const messages = [];
  const child = Object.assign(new EventEmitter(), { postMessage: message => messages.push(message) });
  const client = createMainWorkerClient({ spawnWorker: () => child });
  const controller = new AbortController();
  const updates = [];
  const operation = client.call("findRelinkMatches", {}, {
    signal: controller.signal, onProgress: value => updates.push(value),
  });
  const { id } = messages[0];
  controller.abort();
  child.emit("message", { id, type: "progress", progress: 123 });
  child.emit("message", { id, result: "late" });
  await assert.rejects(operation, { name: "AbortError" });
  assert.deepEqual(messages[1], { action: "cancel", payload: { id } });
  assert.deepEqual(updates, []);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  child.emit("exit", 0);
});

test("a failed main worker is stopped and cannot interfere with its replacement", async () => {
  const children = [];
  const client = createMainWorkerClient({ spawnWorker() {
    const child = Object.assign(new EventEmitter(), {
      killed: 0, kill() { this.killed++; }, postMessage(message) { this.sent = message; },
    });
    children.push(child);
    return child;
  } });
  const first = client.call("first");
  children[0].emit("error", new Error("worker failed"));
  await assert.rejects(first, /worker failed/);
  const second = client.call("second");
  children[0].emit("error", new Error("late"));
  children[0].emit("exit", 1);
  assert.equal(children[0].killed, 1);
  assert.ok(client.isRunning());
  children[1].emit("message", { id: children[1].sent.id, result: "fresh" });
  assert.equal(await second, "fresh");
  children[1].emit("exit", 0);
});

test("permanent worker shutdown blocks late calls even after the worker exits", async () => {
  let starts = 0;
  const client = createMainWorkerClient({ spawnWorker() {
    starts++;
    return Object.assign(new EventEmitter(), {
      postMessage({ id, action }) {
        if (action === "shutdown") this.emit("exit", 0);
        else this.emit("message", { id, result: true });
      },
    });
  } });
  await client.call("first");
  await client.close({ permanent: true });
  await assert.rejects(client.call("late"), /shutting down/);
  assert.equal(starts, 1);
});

test("the autosave worker retains session identity and selection across omitted cues", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-navigation-test-"));
  const client = createThreadBackedMainWorkerClient();
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });
  const token = "navigation";
  const filePath = path.join(root, "autosave.emproj");
  const state = {
    projectGuid: PROJECT_GUID, currentMode: 1, currentQueueIndex: 1, previewCueIndex: 2,
    projectPath: path.join(root, "Sunday.emproj"), modified: true, needsSaveAs: false,
    mediaQueue: [
      { id: "empty", path: "" },
      { id: "current", path: "https://example.test/current.mp4" },
      { id: "next", path: "https://example.test/next.mp4" },
    ],
  };
  await client.call("beginAutosave", { token });
  await client.call("appendAutosave", { token, chunk: JSON.stringify(state) });
  await client.call("commitAutosave", { token, filePath, stagingDir: path.join(root, "staging") });
  const { snapshot, snapshotSessionId } = await client.call("loadEmprojSnapshot", { projectPath: filePath });
  await client.call("cleanupExtractedProjectMedia", { snapshotSessionId });
  assert.deepEqual(snapshot.session, {
    id: token, projectPath: state.projectPath, modified: true, needsSaveAs: false,
  });
  assert.equal(snapshot.currentMode, 1);
  assert.equal(snapshot.mediaQueue[snapshot.currentQueueIndex].id, "current");
  assert.equal(snapshot.mediaQueue[snapshot.previewCueIndex].id, "next");
});

test("worker.mjs offloads exportThemePack and importThemePack from main.mjs", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-theme-worker-"));
  const client = createThreadBackedMainWorkerClient();
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });

  const sourceAsset = path.join(root, "bg.png");
  const packPath = path.join(root, "portable.emtheme");
  const sourceThemesDir = path.join(root, "source-themes");
  const destThemesDir = path.join(root, "dest-themes");
  await writeFile(sourceAsset, Buffer.from("theme-asset-bytes"));

  const asset = await client.call("importThemeAsset", {
    sourcePath: sourceAsset,
    assetsDir: path.join(sourceThemesDir, "worker_theme", "assets"),
    metadata: { id: "bg", name: "Background" },
  });
  const theme = {
    schema: "ems.theme.v1",
    id: "worker_theme",
    name: "Worker Theme",
    profiles: {},
    assets: [asset],
  };

  await client.call("exportThemePack", {
    theme,
    themeDir: path.join(sourceThemesDir, "worker_theme"),
    destination: packPath,
    app: { name: "EMS Media System", version: "test" },
  });
  const imported = await client.call("importThemePack", {
    filePath: packPath,
    themesRootDir: destThemesDir,
    options: { conflict: "copy" },
  });
  assert.equal(imported.theme.name, "Worker Theme");
  assert.equal(
    await readFile(path.join(destThemesDir, imported.theme.id, asset.path), "utf8"),
    "theme-asset-bytes",
  );

  const mainSource = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(mainSource, /theme-pack/);
  assert.match(mainSource, /mainWorker\.call\("importThemePack"/);
  assert.match(mainSource, /mainWorker\.call\("exportThemePack"/);
});

test("production worker routes hashes to its host and drains blocked requests on shutdown", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const never = new Promise(() => {});
  const calls = [];
  let exit;
  const client = createMainWorkerClient({
    spawnWorker() {
      const worker = new Worker(new URL("../src/main-process/worker.mjs", import.meta.url), {
        env: { ...process.env, EMS_HOST_HASHER: "1" },
      });
      worker.once("exit", code => { exit = code; });
      return worker;
    },
    onHostRequest(action, payload) {
      calls.push([action, payload.filePath]);
      if (calls.length === 1) return "1234567890abcdef";
      if (calls.length === 2) throw Object.assign(new Error("read failed"), { code: "ENOENT" });
      entered.resolve();
      return never;
    },
  });
  t.after(() => client.close());
  const hash = () => client.call("hashMediaFile", { filePath: "/example.mp4" });
  assert.equal(await hash(), "1234567890abcdef");
  assert.deepEqual(calls, [["hashMediaFile", "/example.mp4"]]);
  await assert.rejects(hash(), { code: "ENOENT" });
  const rejected = assert.rejects(hash(), /shutting down/);
  await entered.promise;
  await client.close({ permanent: true });
  await rejected;
  assert.equal(exit, 0);
});
