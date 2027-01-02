import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { appPageUrl } from "../src/main-process/app-protocol.mjs";

const source = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");

for (const [platform, paths, derivedSrcDir] of [
  ["linux development", path.posix, "/workspace with spaces/derived/src"],
  ["linux packaged", path.posix, "/opt/EMS Media System/resources/app.asar/derived/src"],
  ["windows packaged", path.win32, "C:\\EMS Media System\\resources\\app.asar\\derived\\src"],
]) {
  for (const handler of ["handleCreateMediaWindow", "handleCreateLowerThirdWindow"]) {
    for (const supplied of [false, true]) {
      test(`${handler} owns its canonical preload (${platform}, caller supplied=${supplied})`, async () => {
        const stopped = new Error("constructor intercepted");
        let captured;
        const session = {};
        const selection = { value: "display:1", display: { bounds: { x: 0, y: 0, width: 1920, height: 1080 } } };
        const mediaPath = paths.join(derivedSrcDir, "my file.mp4");
        const state = {
          path: paths, derivedSrcDir, mediaPresentationSession: session,
          isEmsMediaEligiblePath: candidate => candidate === mediaPath,
          emsMediaPathRegistry: { registerPath: () => "ems-media://registered" },
          mediaWindow: null, lowerThirdWindow: null,
          mediaWindowCreatePromise: null, lowerThirdWindowCreatePromise: null,
          audienceSessionId: "old-session", audienceLayerCommands: new Map(),
          outputLayerRevisions: new Map(), audienceContentKind: "none",
          MEDIA_WINDOW_BACKGROUND_COLOR: "#000", randomUUID: () => "new-session",
          hasActiveAlerts: () => false,
          resolveDisplaySelection: () => selection,
          fullscreenWindowBoundsForDisplay: (display) => display.bounds,
          measurePerformance: async (_label, action) => action(),
          BrowserWindow: class { constructor(options) { captured = options; throw stopped; } },
        };
        const implementation = source.match(new RegExp(`^async function ${handler}\\([\\s\\S]*?^}`, "m"))?.[0];
        assert.ok(implementation);
        vm.createContext(state);
        vm.runInContext(implementation, state);
        const args = ["__isText", "__mediafile-ems=" + encodeURIComponent(mediaPath)];
        const preferences = { sandbox: true, contextIsolation: true, additionalArguments: [...args] };
        if (supplied) preferences.preload = `${derivedSrcDir}/control-window/../media-window/media_preload.min.js`;
        await assert.rejects(state[handler]({}, { webPreferences: preferences }, selection.value), (error) => error === stopped);
        const preload = captured.webPreferences.preload;
        assert.equal(preload, paths.join(derivedSrcDir, "media-window", "media_preload.min.js"));
        assert.ok(paths.isAbsolute(preload));
        assert.equal(paths.normalize(preload), preload);
        assert.equal(preload.split(/[\\/]/).includes(".."), false);
        assert.equal(captured.webPreferences.session, session);
        assert.equal(captured.webPreferences.sandbox, true);
        assert.equal(captured.webPreferences.contextIsolation, true);
        assert.equal(captured.webPreferences.backgroundThrottling, false);
        assert.ok(captured.webPreferences.additionalArguments.includes("__isText"));
        if (handler === "handleCreateMediaWindow") {
          const mapping = "__ems-media-map=" + JSON.stringify([[mediaPath, "ems-media://registered"]]);
          assert.ok(captured.webPreferences.additionalArguments.includes(mapping));
        }
        assert.deepEqual(preferences.additionalArguments, args, "incoming preferences remain untouched");
      });
    }
  }
}

test("a cold page load leaves a full media startup deadline and all exit paths clean up", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ipcMain = new EventEmitter();
  const target = new EventEmitter();
  const sender = target.webContents = new EventEmitter();
  const state = vm.createContext({ ipcMain, setTimeout, clearTimeout, AUDIENCE_BOOTSTRAP_TIMEOUT_MS: 60000 });
  vm.runInContext(source.match(/^function waitForAudienceOutputBootstrap\([\s\S]*?^}/m)[0], state);
  const start = () => state.waitForAudienceOutputBootstrap(target, "expected");
  const assertClean = () => {
    for (const emitter of [ipcMain, target, sender]) assert.deepEqual(emitter.eventNames(), []);
  };
  const cold = start();
  t.mock.timers.tick(50000);
  sender.emit("did-finish-load");
  t.mock.timers.tick(20000);
  ipcMain.emit("audience-output-ready", { sender }, { playbackId: "expected" });
  assert.equal((await cold.promise).playbackId, "expected");
  assertClean();
  const readyFirst = start();
  ipcMain.emit("audience-output-ready", { sender }, { playbackId: "expected" });
  sender.emit("did-finish-load");
  assert.equal((await readyFirst.promise).playbackId, "expected");
  assertClean();
  const stuckNavigation = start();
  ipcMain.emit("audience-output-ready", { sender }, { playbackId: "expected" });
  t.mock.timers.tick(60000);
  await assert.rejects(stuckNavigation.promise, /timed out/);
  assertClean();
  const failed = start();
  ipcMain.emit("audience-output-failed", { sender }, { playbackId: "expected", message: "bad file" });
  await assert.rejects(failed.promise, /bad file/);
  assertClean();
  const hung = start();
  sender.emit("did-finish-load");
  t.mock.timers.tick(60000);
  await assert.rejects(hung.promise, /timed out/);
  assertClean();
  start().cancel();
  assertClean();
});

test("audience replacements serialize close and creation, and recover after a failed launch", async () => {
  let nextId = 0;
  const windows = [];
  class Window extends EventEmitter {
    constructor() {
      super();
      assert.ok(windows.every(win => win.destroyed), "only one audience window may exist");
      this.id = ++nextId;
      windows.push(this);
    }
    isDestroyed() { return Boolean(this.destroyed); }
    close() {
      assert.ok(!this.closing, "a window is closed exactly once");
      this.closing = true;
      setImmediate(() => this.destroy());
    }
    destroy() { this.destroyed = true; this.emit("closed"); }
    async loadURL() { if (this.id === 2) throw new Error("load failed"); }
    setBounds() {}
  }
  const state = vm.createContext({
    path, derivedSrcDir: "/derived/src", mediaPresentationSession: {}, appPageUrl,
    mediaWindow: new Window(), mediaWindowCreatePromise: null, BrowserWindow: Window,
    suppressNextMediaClosedNotification: false, audienceWindowPlaybackId: "",
    win: null, audienceLayerCommands: new Map(), outputLayerRevisions: new Map(),
    audienceContentKind: "none", randomUUID: () => "session", hasActiveAlerts: () => false,
    resolveDisplaySelection: value => value ? { display: {}, value } : null,
    fullscreenWindowBoundsForDisplay: () => ({}), measurePerformance: (_label, action) => action(),
    waitForAudienceOutputBootstrap: () => ({ promise: Promise.resolve(), cancel() {} }),
    configureAudiencePeek() {}, applyMediaWindowPresentationMode() {}, installTimeRemainingMessagePort() {}, publishOutputStatus() {},
    stopMediaPlaybackPowerHint() {}, settings: { set: async () => {} },
  });
  vm.runInContext(source.match(/^function additionalArgumentValue\([\s\S]*?^}/m)[0], state);
  vm.runInContext(source.match(/^async function handleCreateMediaWindow\([\s\S]*?^}/m)[0], state);
  assert.equal(await state.handleCreateMediaWindow(null, {}, ""), null);
  assert.equal(windows[0].closing, undefined);
  const failed = state.handleCreateMediaWindow(null, {}, "display");
  const fresh = state.handleCreateMediaWindow(null, {}, "display");
  const overlay = state.handleCreateMediaWindow(null, { webPreferences: { additionalArguments: ["__alertOverlayOnly=true"] } }, "display");
  const last = state.handleCreateMediaWindow(null, {
    webPreferences: { additionalArguments: ["__audience-playback=last"] },
  }, "display");
  await assert.rejects(failed, /load failed/);
  assert.equal(await fresh, 3);
  assert.equal(await overlay, 3);
  assert.equal(await last, 4);
  assert.equal(state.audienceWindowPlaybackId, "last");
  assert.deepEqual(windows.filter(win => !win.destroyed).map(win => win.id), [4]);

  Object.assign(state, {
    assertControlSender() {}, sendOutputLayer() {}, youtubeLiveSessions: new Map(),
  });
  vm.runInContext(source.match(/^async function handleDiscardMediaWindowNow\([\s\S]*?^}/m)[0], state);
  const target = { expectedWindowId: 4, expectedPlaybackId: "last" };
  for (const obsolete of [undefined, { ...target, expectedWindowId: 3 }, { ...target, expectedPlaybackId: "old" }]) {
    assert.equal(await state.handleDiscardMediaWindowNow(null, obsolete), false);
    assert.equal(windows[3].closing, undefined);
    assert.equal(state.youtubeLiveSessions.size, 0);
  }
  const discard = state.handleDiscardMediaWindowNow(null, target);
  const replacement = state.handleCreateMediaWindow(null, {}, "display");
  assert.equal(await discard, true);
  assert.equal(await replacement, 5);
  assert.deepEqual(windows.filter(win => !win.destroyed).map(win => win.id), [5]);
});

for (const handler of ["handleCreateMediaWindow", "handleCreateLowerThirdWindow"]) {
  test(`${handler} releases the queue on a bootstrap failure during navigation`, async () => {
    const firstLoad = Promise.withResolvers();
    const windows = [];
    class Window extends EventEmitter {
      constructor() {
        super();
        windows.push(this);
        this.id = windows.length;
      }
      setIgnoreMouseEvents() {}
      isDestroyed() { return Boolean(this.destroyed); }
      destroy() { this.destroyed = true; this.emit("closed"); }
      loadURL(url) {
        assert.equal(url, "ems-app://app/derived/src/media-window/media.prod.html");
        return this.id === 1 ? firstLoad.promise : Promise.resolve();
      }
    }
    const state = vm.createContext({
      path, derivedSrcDir: "/derived/src", mediaPresentationSession: {}, appPageUrl,
      mediaWindow: null, lowerThirdWindow: null, win: null, BrowserWindow: Window,
      mediaWindowCreatePromise: null, lowerThirdWindowCreatePromise: null,
      audienceLayerCommands: new Map(), outputLayerRevisions: new Map(), randomUUID: () => "session",
      resolveDisplaySelection: value => ({ display: {}, value }),
      fullscreenWindowBoundsForDisplay: () => ({}), measurePerformance: (_label, action) => action(),
      additionalArgumentValue() {}, configureAudiencePeek() {}, applyMediaWindowPresentationMode() {},
      installTimeRemainingMessagePort() {}, publishOutputStatus() {}, stopMediaPlaybackPowerHint() {},
      settings: { set: async () => {} },
      waitForAudienceOutputBootstrap: target => ({
        promise: target.id === 1 ? Promise.reject(new Error("startup timed out")) : Promise.resolve(),
        cancel() {},
      }),
    });
    vm.runInContext(source.match(new RegExp(`^async function ${handler}\\([\\s\\S]*?^}`, "m"))[0], state);
    const first = state[handler](null, {}, "display");
    const next = state[handler](null, {}, "display");
    await assert.rejects(first, /startup timed out/);
    assert.equal(windows[0].isDestroyed(), true);
    assert.equal(await next, 2);
    firstLoad.reject(new Error("late navigation error"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(windows[1].isDestroyed(), false);
  });
}
