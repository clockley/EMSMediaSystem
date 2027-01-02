import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

import {
  Mp4FormatError,
  analyzeMp4SyncSamples,
  analyzeMp4SyncSamplesUncached,
  clearMp4SyncAnalysisCache,
  closeMp4SyncWorker,
} from "../src/main-process/mp4-sync-fix.mjs";
import settings from "../src/main-process/settings.mjs";
import { createMainWorkerClient } from "../src/main-process/worker-client.mjs";
import { hostedWorker } from "./fixtures/project-worker.mjs";
import { buildMp4 } from "./fixtures/synthetic-mp4.mjs";

const PROJECT_GUID = "11111111-1111-4111-8111-111111111111";

test("worker.mjs handles off-thread project save/load, background audio import, cleanup, and staging", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-main-worker-test-"));
  const clipPath = path.join(root, "intro.mp4");
  const audioPath = path.join(root, "pad.ogg");
  const projectPath = path.join(root, "service.emproj");
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir);
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(clipPath, "intro-video-bytes", "utf8");
  await writeFile(audioPath, "ambient-pad-bytes", "utf8");

  const clipHash = await mediaLibrary.hashFile(clipPath);

  // Save packed .emproj from serialized JSON string (JSON.parse off main thread)
  await assert.rejects(
    client.call("saveEmprojSnapshot", {
      projectPath,
      serializedSnapshot: "{not-json",
    }),
    /Project data is invalid JSON/,
  );

  const hashes = t.mock.method(mediaLibrary, "hashFile");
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
  assert.equal(hashes.mock.callCount(), 1);
  assert.equal(await hashes.mock.calls[0].result, clipHash);
  assert.equal(saved.projectGuid, PROJECT_GUID);
  assert.equal(saved.mediaQueue.length, 1);

  // Load packed .emproj with serialized JSON string (JSON.stringify off main thread)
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

  // Staging lifecycle (startup maintenance, ensureStagedMediaFile, reconcile, quit cleanup)
  await client.call("maintainMediaStagingIndexOnStartup", { stagingDir });
  const stagedPath = await client.call("ensureStagedMediaFile", {
    sourcePath: clipPath,
    snapshotId: clipHash,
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
  const clipPath = path.join(root, "clip.mp4");
  const audioPath = path.join(root, "music.ogg");
  const projectPath = path.join(root, "packed.emproj");
  const stagingDir = path.join(root, "staging");
  const { client, mediaLibrary } = hostedWorker(t, stagingDir, {
    onWorker(worker) { currentThread = worker; },
  });
  t.after(() => rm(root, { recursive: true, force: true }));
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
  const clipHash = await mediaLibrary.hashFile(clipPath);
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
  const operation = client.call("saveEmprojSnapshot", {}, {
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
  // The replacement must not start while the failed worker can still write.
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  children[0].emit("exit", 1);
  await new Promise(setImmediate);
  assert.equal(children[0].killed, 1);
  assert.ok(client.isRunning());
  children[1].emit("message", { id: children[1].sent.id, result: "fresh" });
  assert.equal(await second, "fresh");
  children[1].emit("exit", 0);
});

test("worker exit drops queued host work and replies to already running host work", async () => {
  const actions = [];
  const messages = [];
  const worker = Object.assign(new EventEmitter(), { postMessage: msg => messages.push(msg) });
  let finish;
  const client = createMainWorkerClient({
    spawnWorker: () => worker,
    onHostRequest(action) {
      actions.push(action);
      return new Promise(resolve => { finish = resolve; });
    },
  });
  const pending = client.call("save");
  worker.emit("message", { type: "host-request", hostRequestId: 1, action: "first" });
  await new Promise(setImmediate);
  worker.emit("message", { type: "host-request", hostRequestId: 2, action: "stale" });
  worker.emit("exit", 1);
  finish(true);
  await assert.rejects(pending, /exited/);
  await new Promise(setImmediate);
  assert.deepEqual(actions, ["first"]);
  assert.deepEqual(messages.map(msg => msg.action), ["save"]);
});

test("failed shutdown waits for the old worker to exit before dispatching more writes", async () => {
  const children = [];
  const client = createMainWorkerClient({ spawnWorker() {
    const child = Object.assign(new EventEmitter(), {
      kill() {},
      postMessage({ action, id }) {
        if (action === "shutdown") throw new Error("broken IPC");
        this.emit("message", { id, result: action });
      },
    });
    children.push(child);
    return child;
  } });
  await client.call("first");
  await client.close();
  const next = client.call("second");
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  children[0].emit("exit", 1);
  assert.equal(await next, "second");
  children[1].emit("exit", 0);
});

test("a failed progress listener cannot interrupt worker responses", async t => {
  const report = t.mock.method(console, "error", () => {});
  const worker = Object.assign(new EventEmitter(), { postMessage(msg) { this.id = msg.id; } });
  const client = createMainWorkerClient({ spawnWorker: () => worker });
  const pending = client.call("save", {}, { onProgress(step) {
    if (step === 1) throw new Error("closed");
    return Promise.reject(new Error("closed"));
  } });
  for (const progress of [1, 2]) worker.emit("message", { id: worker.id, type: "progress", progress });
  worker.emit("message", { id: worker.id, result: "saved" });
  assert.equal(await pending, "saved");
  await new Promise(setImmediate);
  assert.equal(report.mock.callCount(), 2);
  worker.emit("exit", 0);
});

test("a failed worker that ignores termination is force-killed before its replacement starts", async t => {
  const { spawn } = await import("node:child_process");
  const spawned = [];
  const client = createMainWorkerClient({
    retireGraceMs: 200,
    retireForceMs: 5000,
    spawnWorker() {
      if (spawned.length === 0) {
        // A real process that survives SIGTERM, like a worker stuck in I/O.
        const child = spawn(process.execPath, ["-e",
          "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);",
        ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
        const wrapper = Object.assign(new EventEmitter(), {
          child, pid: child.pid,
          kill: () => child.kill("SIGTERM"),
          postMessage() {},
        });
        child.once("exit", (code, signal) => {
          wrapper.exitSignal = signal;
          wrapper.emit("exit", code);
        });
        wrapper.ready = new Promise(resolve => child.once("message", resolve));
        spawned.push(wrapper);
        return wrapper;
      }
      const replacement = Object.assign(new EventEmitter(), {
        startedAfterExit: spawned[0].exitSignal !== undefined,
        postMessage(message) { queueMicrotask(() => this.emit("message", { id: message.id, result: "ok" })); },
      });
      spawned.push(replacement);
      return replacement;
    },
  });
  t.after(() => {
    try { spawned[0]?.child.kill("SIGKILL"); } catch {}
  });
  const first = client.call("first");
  await spawned[0].ready;
  spawned[0].emit("error", new Error("ipc failed"));
  await assert.rejects(first, /ipc failed/);
  assert.equal(await client.call("second"), "ok");
  assert.equal(spawned[0].exitSignal, "SIGKILL");
  assert.equal(spawned[1].startedAfterExit, true);
});

test("cancelling a request queued behind a retiring worker rejects promptly", async () => {
  const children = [];
  const client = createMainWorkerClient({ spawnWorker() {
    const child = Object.assign(new EventEmitter(), { kill() {}, postMessage() {} });
    children.push(child);
    return child;
  } });
  const first = client.call("first");
  children[0].emit("error", new Error("worker failed"));
  await assert.rejects(first, /worker failed/);
  const controller = new AbortController();
  const queued = client.call("queued", {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  children[0].emit("exit", 1);
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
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
  const { client } = hostedWorker(t, path.join(root, "staging"));
  t.after(() => rm(root, { recursive: true, force: true }));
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

async function themeWorkerFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-theme-worker-"));
  const themesDir = path.join(root, "themes");
  const drafts = [];
  const { client } = hostedWorker(t, path.join(root, "staging"), { themesDir, drafts });
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, "bg.png");
  await writeFile(sourcePath, "theme-asset-bytes");
  const theme = { schema: "ems.theme.v1", id: "worker_theme", name: "Worker Theme", profiles: {}, assets: [] };
  return { client, themesDir, sourcePath, theme, drafts, packPath: path.join(root, "portable.emtheme") };
}

test("worker serializes theme saves, pack imports, duplication, deletion and index reads", async t => {
  const { client, themesDir, sourcePath, theme, packPath } = await themeWorkerFixture(t);
  const id = theme.id;
  const asset = await client.call("importThemeAsset", { sourcePath, id, senderId: 1 });
  const saved = await client.call("saveTheme", { theme: { ...theme, assets: [asset] }, senderId: 1 });
  assert.equal(saved.theme.assets[0].assetUrl, asset.assetUrl);
  assert.doesNotMatch(await readFile(path.join(themesDir, id, "theme.json"), "utf8"), /assetUrl/);
  await client.call("exportThemePack", {
    id, destination: packPath, app: { name: "EMS Media System", version: "test" },
  });
  await client.call("deleteTheme", { id });

  // Submit everything before awaiting any result. Later reads must observe
  // the whole transaction, including the imported assets and rebuilt index.
  const [, imported, duplicate, listed] = await Promise.all([
    client.call("saveTheme", { theme: { ...theme, id: "other" } }),
    client.call("importThemePack", { filePath: packPath }),
    client.call("duplicateTheme", { id }),
    client.call("listThemes"),
  ]);
  assert.equal(imported.theme.name, theme.name);
  assert.equal(imported.importedAsCopy, false);
  const expected = [id, "other", duplicate.theme.id].sort();
  assert.deepEqual(listed.map(item => item.id).sort(), expected);
  const index = JSON.parse(await readFile(path.join(themesDir, "index.json"), "utf8"));
  assert.deepEqual(index.themes.map(item => item.id).sort(), expected);
  for (const item of listed.filter(item => item.id !== "other")) {
    assert.equal(item.source, "user");
    assert.equal(await readFile(new URL(item.theme.assets[0].assetUrl), "utf8"), "theme-asset-bytes");
  }

  const [copy, , afterDelete] = await Promise.all([
    client.call("importThemePack", { filePath: packPath }),
    client.call("deleteTheme", { id }),
    client.call("listThemes"),
  ]);
  assert.equal(copy.importedAsCopy, true);
  assert.deepEqual(afterDelete.map(item => item.id).sort(), ["other", duplicate.theme.id, copy.theme.id].sort());
  await assert.rejects(client.call("getTheme", { id }), { code: "ENOENT" });
  assert.equal((await client.call("getTheme", { id: "other" })).name, theme.name);

  const mainSource = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(mainSource, /theme-pack|new ThemeLibrary|themeLibrary\./);
  assert.match(mainSource, /mainWorker\.call\("importThemePack"/);
  assert.match(mainSource, /mainWorker\.call\("exportThemePack"/);
});

test("theme draft cleanup respects other senders and waits for earlier saves and imports", async t => {
  const { client, theme, sourcePath } = await themeWorkerFixture(t);
  const id = theme.id;
  await client.call("saveTheme", { theme });
  const pick = senderId => client.call("importThemeAsset", { id, sourcePath, senderId });
  const discard = senderId => client.call("discardThemeAssets", { senderId });
  const [first, second, unused] = await Promise.all([pick(1), pick(2), pick(1)]);
  await Promise.all([
    client.call("saveTheme", { senderId: 1, theme: { ...theme, assets: [first] } }),
    discard(1),
  ]);
  assert.equal(await readFile(fileURLToPath(first.assetUrl), "utf8"), "theme-asset-bytes");
  assert.equal(await readFile(fileURLToPath(second.assetUrl), "utf8"), "theme-asset-bytes");
  await assert.rejects(stat(fileURLToPath(unused.assetUrl)), { code: "ENOENT" });
  const [late] = await Promise.all([pick(2), discard(2)]);
  for (const asset of [second, late]) {
    await assert.rejects(stat(fileURLToPath(asset.assetUrl)), { code: "ENOENT" });
  }
  assert.equal((await client.call("getTheme", { id })).assets[0].assetUrl, first.assetUrl);
});

test("worker restart preserves open drafts and recognizes a save committed before its reply", async t => {
  const { client, theme, sourcePath, drafts } = await themeWorkerFixture(t);
  const id = theme.id;
  const senderId = 7;
  const committed = await client.call("importThemeAsset", { id, sourcePath, senderId });
  await client.call("saveTheme", { theme: { ...theme, assets: [committed] }, senderId });
  const pending = await client.call("importThemeAsset", { id, sourcePath, senderId });
  for (const asset of [pending, committed]) drafts.push({ themeId: id, senderId, path: asset.path });
  await client.close();
  await client.call("listThemes");
  assert.equal(await readFile(new URL(pending.assetUrl), "utf8"), "theme-asset-bytes");
  await client.call("discardThemeAssets", { senderId });
  await assert.rejects(stat(new URL(pending.assetUrl)), { code: "ENOENT" });
  assert.equal(await readFile(new URL(committed.assetUrl), "utf8"), "theme-asset-bytes");
});

test("the worker keeps the built-in theme immutable and supports making an editable copy", async t => {
  const { client, theme } = await themeWorkerFixture(t);
  const id = "ems_safe_default";
  await assert.rejects(client.call("saveTheme", { theme: { ...theme, id } }), /Built-in/);
  await assert.rejects(client.call("deleteTheme", { id }), /Built-in/);
  const { theme: copy } = await client.call("duplicateTheme", { id });
  assert.notEqual(copy.id, id);
  assert.equal((await client.call("listThemes"))[0].id, copy.id);
});

test("worker routes staging to its host and drains blocked requests on shutdown", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const never = new Promise(() => {});
  const calls = [];
  let exit;
  const client = createMainWorkerClient({
    spawnWorker() {
      const worker = new Worker(new URL("../src/main-process/worker.mjs", import.meta.url));
      worker.once("exit", code => { exit = code; });
      return worker;
    },
    onHostRequest(action, payload) {
      calls.push([action, payload]);
      if (calls.length === 1) return "/staging/1234567890abcdef.mp4";
      if (calls.length === 2) throw Object.assign(new Error("read failed"), { code: "ENOENT" });
      entered.resolve();
      return never;
    },
  });
  t.after(() => client.close());
  const sourcePath = "/example.mp4";
  const snapshotId = "1234567890abcdef";
  const stage = () => client.call("ensureStagedMediaFile", { sourcePath, snapshotId, stagingDir: "/staging" });
  assert.equal(await stage(), "/staging/1234567890abcdef.mp4");
  assert.deepEqual(calls, [["ensureStagedMediaFile", { sourcePath, snapshotId }]]);
  await assert.rejects(stage(), { code: "ENOENT" });
  const rejected = assert.rejects(stage(), /shutting down/);
  await entered.promise;
  await client.close({ permanent: true });
  await rejected;
  assert.equal(exit, 0);
});
