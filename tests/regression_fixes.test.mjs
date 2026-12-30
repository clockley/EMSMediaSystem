import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { themeBackdropCornerRadius, themeSafeMargin } from "../src/shared/theme-editor-values.mjs";
import { isWindowOnConnectedDisplay, isWindowTiled } from "../src/shared/window-layout.mjs";

test("theme editor preserves explicit zero safe margins", () => {
  assert.equal(themeSafeMargin(0), 0);
  assert.equal(themeSafeMargin("0"), 0);
  assert.equal(themeSafeMargin(undefined), 0.06);
  assert.equal(themeSafeMargin("not-a-number"), 0.06);
});

test("theme editor preserves an explicit square backdrop", () => {
  assert.equal(themeBackdropCornerRadius(0), 0);
  assert.equal(themeBackdropCornerRadius("0"), 0);
  assert.equal(themeBackdropCornerRadius(undefined), 8);
  assert.equal(themeBackdropCornerRadius("not-a-number"), 8);
});

test("tiled windows use the selected display's coordinate origin", () => {
  const secondary = { x: 1920, y: -200, width: 1600, height: 1000 };
  assert.equal(isWindowTiled({ x: 1920, y: -200, width: 800, height: 1000 }, secondary), true);
  assert.equal(isWindowTiled({ x: 2720, y: -200, width: 800, height: 500 }, secondary), true);
  assert.equal(isWindowTiled({ x: 2100, y: 0, width: 900, height: 600 }, secondary), false);
});

test("window connectivity uses the window origin and current display bounds", () => {
  const displays = [
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { bounds: { x: 1920, y: -200, width: 1600, height: 1000 } },
  ];
  assert.equal(isWindowOnConnectedDisplay({ x: 1920, y: -200 }, displays), true);
  assert.equal(isWindowOnConnectedDisplay({ x: 4000, y: 0 }, displays), false);
});

test("output windows install cleanup before loading their renderer", async () => {
  const source = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  const audience = source.slice(source.indexOf("const createdMediaWindow"), source.indexOf("async function handleCreateLowerThirdWindow"));
  const lowerThird = source.slice(source.indexOf("const createdLowerThirdWindow"), source.indexOf("function currentOutputStatus"));
  const stageStart = source.indexOf("async function createStageWindow");
  assert.ok(stageStart >= 0, "stage creation implementation exists behind the serialized wrapper");
  const stage = source.slice(source.indexOf("const created = new BrowserWindow", stageStart), source.indexOf("function handleStageOutputCommand"));
  for (const creation of [audience, lowerThird, stage]) {
    assert.match(creation, /\.once\("closed"[\s\S]*?\.loadURL\(/);
  }
  assert.match(audience, /catch \(error\)[\s\S]*createdMediaWindow\.destroy\(\)[\s\S]*throw error/);
  assert.match(lowerThird, /catch \(error\)[\s\S]*createdLowerThirdWindow\.destroy\(\)[\s\S]*throw error/);
  assert.match(stage, /catch \(error\)[\s\S]*created\.destroy\(\)[\s\S]*throw error/);
});

test("a disconnected lower-third display closes its fullscreen window", async () => {
  const source = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  assert.match(source, /function handleDisplayChange\(\) \{\s+return serializeDisplayChange\(applyDisplayChange\);\s+\}/);
  const displayChangeStart = source.indexOf("async function applyDisplayChange");
  assert.ok(displayChangeStart >= 0, "display-change implementation exists behind the serialized wrapper");
  const displayChange = source.slice(displayChangeStart, source.indexOf("function handlePlayCtl"));
  const lowerThird = displayChange.slice(displayChange.indexOf("if (lowerThirdWindow"), displayChange.indexOf("if (mediaWindow"));
  assert.match(lowerThird, /if \(!isOnValidDisplay \|\| !targetSelection\) \{\s+[^}]*lowerThirdWindow\.close\(\)/);
  assert.doesNotMatch(lowerThird, /getPrimaryDisplay\(\)/);
});

test("startup restores saved bounds and creates the control window before handling activation", async () => {
  const source = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  const startup = source.slice(source.indexOf("app.whenReady().then"));
  const initialWindow = startup.indexOf('measurePerformance("Creating window", createWindow)');
  assert.ok(startup.indexOf("await settingsReady") >= 0 && initialWindow > startup.indexOf("await settingsReady"));
  assert.ok(source.indexOf('app.on("activate"') > source.indexOf("app.whenReady().then") + initialWindow);
  assert.match(source, /new BrowserWindow\(\{ \.\.\.mainWindowOptions, \.\.\.getWindowBounds\(\) \}\)/);
});

test("application shutdown includes settings persistence in awaited cleanup", async () => {
  const source = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  const beforeQuit = source.slice(source.indexOf('app.on("before-quit"'), source.indexOf("app.whenReady().then"));
  assert.match(beforeQuit, /const cleanupTasks = \[remoteShutdown, cleanupMediaStagingDir\(\), settings\.flush\(\)\]/);
  assert.ok(beforeQuit.indexOf("win.close()") < beforeQuit.indexOf("cleanupMediaStagingDir()"));
  const writes = Promise.withResolvers();
  const settings = Promise.withResolvers();
  const worker = Promise.withResolvers();
  const songs = Promise.withResolvers();
  const media = Promise.withResolvers();
  const events = [];
  let quit;
  const context = {
    app: { on: (_, listener) => { quit = listener; }, quit: () => events.push("quit") },
    gotSingleInstanceLock: true,
    win: null, quitCleanupComplete: false, quitCleanupStarted: false,
    deferredStartupWarmupTimer: null,
    pptxThumbnailService: null, bibleService: { close() {} }, remoteService: { close() {} },
    authService: { close() { events.push("auth"); } },
    atemService: { stop() {} }, mediaWatcher: { closeAll() {} },
    mediaLibrary: { closeGracefully() { events.push("media"); return media.promise; } },
    settings: { flush: () => settings.promise }, cleanupMediaStagingDir() {},
    unsavedProjections: new Map([["id", {}]]), flushProjectionWrites: () => writes.promise,
    activeProjectSnapshot: null, pendingProjectLoadsBySender: new Map(),
    mainWorker: { close() { events.push("worker"); return worker.promise; } },
    youtubeWorkerClient: { close() { return Promise.resolve(); } },
    songsRpcClient: { close() { events.push("songs"); return songs.promise; } },
    closeMp4SyncWorker() {}, clearEmsMediaFileHandlePools() {},
  };
  vm.runInNewContext(beforeQuit, context);
  quit({ preventDefault() {} });
  assert.equal(events.shift(), "auth");
  writes.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(events, []);
  settings.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(events, ["worker", "media", "songs"]);
  worker.resolve();
  await new Promise(setImmediate);
  assert.equal(context.quitCleanupComplete, false);
  songs.resolve();
  await new Promise(setImmediate);
  assert.equal(context.quitCleanupComplete, false);
  media.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(events, ["worker", "media", "songs", "quit"]);
  assert.equal(context.quitCleanupComplete, true);
});

test("project files are committed only after renderer application succeeds", async () => {
  const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  const readHandler = main.slice(
    main.indexOf("async function handleReadProjectFile"),
    main.indexOf("async function handleCommitProjectFileOpen"),
  );
  assert.doesNotMatch(readHandler, /activeProjectSnapshot\s*=/);
  assert.match(readHandler, /pendingProjectLoadsBySender\.set/);

  const renderer = await readFile(
    new URL("../src/control-window/app-project-session.mjs", import.meta.url),
    "utf8",
  );
  const openHandler = renderer.slice(
    renderer.indexOf("async function openProjectByPath"),
    renderer.indexOf("async function saveProjectAsDialog"),
  );
  assert.ok(
    openHandler.indexOf('invoke("commit-project-file-open"') >
      openHandler.indexOf("applyProjectStateSnapshot"),
  );
  assert.match(openHandler, /invoke\("discard-project-file-open"/);
  assert.match(openHandler, /projectOpenQueue\.run\(\(\) => openProjectByPathSerialized\(filePath\)\)/);
});

test("Makefile uses the Go command configured by the user environment", async () => {
  const makefile = await readFile(new URL("../Makefile", import.meta.url), "utf8");
  assert.match(makefile, /^GO \?= go$/m);
  assert.doesNotMatch(makefile, /\/usr\/local\/go\/bin\/go/);
});

test("shipped Go sidecars pin the original AMD64 CPU baseline", async () => {
  const makefile = await readFile(new URL("../Makefile", import.meta.url), "utf8");
  assert.match(makefile, /^override GOAMD64_BASELINE := v1$/m);
  const sidecarBuilds = makefile
    .split("\n")
    .filter((line) => /\$\(GO\).* build -C/.test(line));
  for (const name of ["BIBLE", "SONGS", "REMOTE"]) {
    assert.equal(sidecarBuilds.filter(line => line.includes(name + "_RPC_ROOT")).length, 2);
  }
  assert.match(makefile, /MEDIA_LIBRARY_RPC_PROJECT = .*MediaLibraryRpc\.fsproj/);
  assert.match(makefile, /\$\(MEDIA_LIBRARY_RPC_BINS\): PROJECT := \$\(MEDIA_LIBRARY_RPC_PROJECT\)/);
  for (const build of sidecarBuilds) {
    assert.doesNotMatch(build, /MEDIA_LIBRARY_RPC_ROOT/);
    assert.match(build, /GOAMD64.*GOAMD64_BASELINE/);
  }
});

test("renderer file logging and its machine-specific path are removed", async () => {
  const sources = await Promise.all([
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
    readFile(
      new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url),
      "utf8",
    ),
  ]);
  for (const source of sources) {
    assert.doesNotMatch(source, /log-to-file|renderer_log\.txt/);
  }
});
