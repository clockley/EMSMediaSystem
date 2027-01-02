import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";

import { stageContentFromPresentation } from "../src/shared/stage-content.mjs";

const [mainSource, projectSource, liveSource, stageSource, mediaLibrarySource, previewSource] = await Promise.all([
  readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-project-session.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-live-outputs.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/stage-window/stage.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-media-library-workspace.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-preview-controller.mjs", import.meta.url), "utf8"),
]);

function functionSlice(source, first, next) {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start);
  assert.ok(start >= 0 && end > start, `Could not find ${first}`);
  return source.slice(start, end);
}

function closeHarness(dialogResponses = [], extraContext = {}) {
  const ipcMain = new EventEmitter();
  const sends = [];
  const prompts = [];
  const timers = new Map();
  let nextTimer = 0;
  let nextRequest = 0;
  const window = new EventEmitter();
  window.destroyed = false;
  window.webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (...args) => sends.push(args),
  });
  window.isClosable = () => true;
  window.isDestroyed = () => window.destroyed;
  window.close = () => {
    let prevented = false;
    window.emit("close", { preventDefault: () => { prevented = true; } });
    if (!prevented) window.destroyed = true;
  };
  const context = {
    allowMainWindowClose: false,
    clearTimeout: (id) => timers.delete(id),
    console,
    dialog: {
      showMessageBox: async (_window, options) => {
        prompts.push(options);
        return { response: dialogResponses.shift() ?? 1 };
      },
    },
    ipcMain,
    randomUUID: () => `request-${++nextRequest}`,
    setTimeout: (callback) => {
      const id = ++nextTimer;
      timers.set(id, callback);
      return id;
    },
    ...extraContext,
  };
  const code = functionSlice(mainSource, "function wireMainWindowCloseAutosave(", "function createPreflightDialogWindow(");
  vm.runInNewContext(`${code}\nwireMainWindowCloseAutosave(mainWindow);`, { ...context, mainWindow: window });
  return { ipcMain, sends, prompts, timers, window };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("confirmed control close closes all surviving outputs before quitting even if one fails", () => {
  const code = functionSlice(mainSource, 'win.on("closed", () => {', 'measurePerformanceAsync(');
  const calls = [];
  const output = (name, destroyed = false) => ({
    isDestroyed: () => destroyed,
    close() {
      calls.push(name);
      if (name === "audience") throw new Error("already closing");
    },
  });
  const win = new EventEmitter();
  vm.runInNewContext(code, {
    win, allowMainWindowClose: false, clearIdentifyDisplayBadges() {}, pptxThumbnailService: null,
    mediaWindow: output("audience"), lowerThirdWindow: output("lower-third", true), stageWindow: output("stage"),
    console: { error() {} }, app: { quit: () => calls.push("quit") },
  });
  win.emit("closed");
  assert.deepEqual(calls, ["audience", "stage", "quit"]);
});

test("Alt+F4 closes only the receiving window and waits for project autosave", async () => {
  const app = new EventEmitter();
  const shortcut = functionSlice(mainSource, 'app.on("browser-window-created",', "const gotSingleInstanceLock");
  vm.runInNewContext(shortcut, { app });
  const main = closeHarness();
  const other = closeHarness();
  for (const { window } of [main, other]) app.emit("browser-window-created", {}, window);
  const press = (overrides = {}) => {
    let prevented = false;
    main.window.webContents.emit("before-input-event",
      { preventDefault() { prevented = true; } },
      { type: "keyDown", alt: true, key: "F4", ...overrides });
    return prevented;
  };
  for (const input of [{ alt: false }, { control: true }, { shift: true }, { meta: true }, { type: "keyUp" }, { key: "F1" }]) {
    assert.equal(press(input), false);
  }
  assert.equal(press({ isAutoRepeat: true }), true);
  assert.equal(main.sends.length, 0);
  assert.equal(press(), true);
  assert.deepEqual(main.sends, [["app-close-autosave-requested", "request-1"]]);
  assert.equal(main.window.destroyed, false);
  main.ipcMain.emit("app-close-autosave-complete", { sender: main.window.webContents }, { requestId: "request-1", ok: true });
  await settle();
  assert.equal(main.window.destroyed, true);
  assert.equal(other.sends.length, 0);
});

test("a failed close autosave keeps the project open and allows a later retry", async () => {
  const harness = closeHarness([1]);
  harness.window.close();
  const requestId = harness.sends[0][1];
  harness.ipcMain.emit("app-close-autosave-complete", { sender: {} }, { requestId, ok: true });
  assert.equal(harness.window.destroyed, false, "another renderer cannot approve the close");
  harness.ipcMain.emit("app-close-autosave-complete", { sender: harness.window.webContents }, { requestId, ok: false, error: "disk full" });
  await settle();
  assert.equal(harness.window.destroyed, false);
  assert.equal(harness.prompts.length, 1);
  assert.match(harness.prompts[0].detail, /disk full/);

  harness.window.close();
  const retryId = harness.sends.at(-1)[1];
  assert.notEqual(retryId, requestId);
  harness.ipcMain.emit("app-close-autosave-complete", { sender: harness.window.webContents }, { requestId: retryId, ok: true });
  await settle();
  assert.equal(harness.window.destroyed, true);
  assert.equal(harness.timers.size, 0);
});

test("a timed out close save requires an explicit exit choice", async () => {
  const harness = closeHarness([2]);
  harness.window.close();
  const timeout = [...harness.timers.values()][0];
  timeout();
  await settle();
  assert.equal(harness.prompts.length, 1);
  assert.equal(harness.window.destroyed, true, "the operator chose Exit Without Saving");
});

test("Retry Save waits for the new request and ignores a late old reply", async () => {
  const harness = closeHarness([0]);
  harness.window.close();
  const firstId = harness.sends[0][1];
  harness.ipcMain.emit("app-close-autosave-complete", { sender: harness.window.webContents }, { requestId: firstId, ok: false });
  await settle();
  assert.equal(harness.sends.length, 2);
  const retryId = harness.sends[1][1];
  harness.ipcMain.emit("app-close-autosave-complete", { sender: harness.window.webContents }, { requestId: firstId, ok: true });
  assert.equal(harness.window.destroyed, false);
  harness.ipcMain.emit("app-close-autosave-complete", { sender: harness.window.webContents }, { requestId: retryId, ok: true });
  await settle();
  assert.equal(harness.window.destroyed, true);
});

test("close autosave progress resets the 30s inactivity timer", async () => {
  const harness = closeHarness([1]);
  harness.window.close();
  const requestId = harness.sends[0][1];
  const [firstTimerId, firstTimer] = [...harness.timers.entries()][0];
  harness.ipcMain.emit("app-close-autosave-progress", { sender: harness.window.webContents }, { requestId, phase: "saving" });
  assert.equal(harness.timers.has(firstTimerId), false, "progress must clear the previous timer");
  firstTimer();
  await settle();
  assert.equal(harness.prompts.length, 0);
  harness.ipcMain.emit("app-close-autosave-complete", { sender: harness.window.webContents }, { requestId, ok: true });
  await settle();
  assert.equal(harness.window.destroyed, true);
  assert.equal(harness.timers.size, 0);
});

test("close autosave waits while a project save is actively running", async () => {
  let activeSave = true;
  const harness = closeHarness([1], {
    hasActiveProjectSave: () => activeSave,
  });
  harness.window.close();
  const [firstTimer] = [...harness.timers.values()];
  firstTimer();
  await settle();
  assert.equal(harness.prompts.length, 0, "must re-arm instead of failing during an active save");
  assert.equal(harness.timers.size, 1);

  activeSave = false;
  const [secondTimer] = [...harness.timers.values()];
  secondTimer();
  await settle();
  assert.equal(harness.prompts.length, 1);
  assert.match(harness.prompts[0].detail, /30 seconds/);
});

test("close autosave settles immediately if the control renderer crashes", async () => {
  const harness = closeHarness([1]);
  harness.window.close();
  assert.equal(harness.timers.size, 1);
  harness.window.webContents.emit("render-process-gone");
  await settle();
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.prompts.length, 1);
  assert.match(harness.prompts[0].detail, /stopped responding/);
});

test("closing while the main frame is still loading does not block on autosave", () => {
  const harness = closeHarness();
  harness.window.webContents.isLoadingMainFrame = () => true;
  harness.window.close();
  assert.equal(harness.sends.length, 0);
  assert.equal(harness.window.destroyed, true);
});

test("Retry Save after render-process-gone fails immediately instead of hanging", async () => {
  const harness = closeHarness([0, 1]);
  harness.window.close();
  assert.equal(harness.sends.length, 1);
  harness.window.webContents.emit("render-process-gone");
  await settle();
  assert.equal(harness.prompts.length, 2, "Retry Save should immediately re-open the dialog without resending");
  assert.equal(harness.sends.length, 1, "must not resend to a crashed renderer");
  assert.equal(harness.timers.size, 0);
  assert.match(harness.prompts[1].detail, /stopped responding/);
});

test("skipped close and Exit Without Saving do not acknowledge lastClosedAutosaveId", async () => {
  for (const scenario of [
    { name: "skipped", complete: { ok: true, skipped: true }, responses: [], expectedAck: false },
    { name: "exit-without-saving", complete: { ok: false, error: "failed" }, responses: [2], expectedAck: false },
    { name: "committed", complete: { ok: true }, responses: [], expectedAck: true },
  ]) {
    const code = functionSlice(mainSource, "function wireMainWindowCloseAutosave(", "function createPreflightDialogWindow(");
    const freshIpc = new EventEmitter();
    const freshWindow = new EventEmitter();
    freshWindow.destroyed = false;
    freshWindow.webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: (...args) => freshWindow.sends.push(args),
    });
    freshWindow.sends = [];
    freshWindow.isDestroyed = () => freshWindow.destroyed;
    freshWindow.close = () => {
      let prevented = false;
      freshWindow.emit("close", { preventDefault: () => { prevented = true; } });
      if (!prevented) freshWindow.destroyed = true;
    };
    const sandbox = {
      allowMainWindowClose: false,
      acknowledgeAutosaveOnClose: false,
      clearTimeout() {},
      console,
      dialog: { showMessageBox: async () => ({ response: scenario.responses.shift() ?? 1 }) },
      ipcMain: freshIpc,
      randomUUID: () => "req-ack",
      setTimeout: () => 1,
      mainWindow: freshWindow,
    };
    vm.runInNewContext(`${code}\nwireMainWindowCloseAutosave(mainWindow);`, sandbox);
    freshWindow.close();
    freshIpc.emit("app-close-autosave-complete", { sender: freshWindow.webContents }, { requestId: "req-ack", ...scenario.complete });
    await settle();
    assert.equal(freshWindow.destroyed, true, scenario.name);
    assert.equal(sandbox.acknowledgeAutosaveOnClose, scenario.expectedAck, scenario.name);
  }
});

test("wireMainWindowCloseAutosave does not touch destroyed webContents getter on closed", async () => {
  const code = functionSlice(mainSource, "function wireMainWindowCloseAutosave(", "function createPreflightDialogWindow(");

  // Scenario 1: Normal close finishes and emits "closed" after BrowserWindow is destroyed.
  {
    const ipcMain = new EventEmitter();
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => true,
      send: () => {},
    });
    const win = new EventEmitter();
    win.destroyed = false;
    win.isDestroyed = () => win.destroyed;
    Object.defineProperty(win, "webContents", {
      get() {
        if (win.destroyed) throw new TypeError("Object has been destroyed");
        return contents;
      },
    });
    win.close = () => {
      let prevented = false;
      win.emit("close", { preventDefault: () => { prevented = true; } });
      if (!prevented) {
        win.destroyed = true;
        win.emit("closed");
      }
    };
    const sandbox = {
      allowMainWindowClose: false,
      clearTimeout() {},
      console,
      dialog: { showMessageBox: async () => ({ response: 2 }) },
      ipcMain,
      randomUUID: () => "req-destroyed-1",
      setTimeout: () => 1,
      mainWindow: win,
    };
    vm.runInNewContext(`${code}\nwireMainWindowCloseAutosave(mainWindow);`, sandbox);
    contents.isDestroyed = () => false;
    win.close();
    ipcMain.emit("app-close-autosave-complete", { sender: contents }, { requestId: "req-destroyed-1", ok: true });
    await settle();
    assert.equal(win.destroyed, true);
  }

  // Scenario 2: Window closes / emits "closed" while an autosave request is still in flight.
  {
    const ipcMain = new EventEmitter();
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: () => {},
    });
    const win = new EventEmitter();
    win.destroyed = false;
    win.isDestroyed = () => win.destroyed;
    Object.defineProperty(win, "webContents", {
      get() {
        if (win.destroyed) throw new TypeError("Object has been destroyed");
        return contents;
      },
    });
    win.close = () => {
      let prevented = false;
      win.emit("close", { preventDefault: () => { prevented = true; } });
      if (!prevented) {
        win.destroyed = true;
        win.emit("closed");
      }
    };
    const sandbox = {
      allowMainWindowClose: false,
      clearTimeout() {},
      console,
      dialog: { showMessageBox: async () => ({ response: 1 }) },
      ipcMain,
      randomUUID: () => "req-destroyed-2",
      setTimeout: () => 1,
      mainWindow: win,
    };
    vm.runInNewContext(`${code}\nwireMainWindowCloseAutosave(mainWindow);`, sandbox);
    win.close();
    // Simulate OS destroying the window while autosave IPC is still pending.
    win.destroyed = true;
    contents.isDestroyed = () => true;
    assert.doesNotThrow(() => win.emit("closed"));
    await settle();
  }
});

test("stalled active saves eventually time out after bounded extensions and progress resets the bound", async () => {
  const harness = closeHarness([1], {
    hasActiveProjectSave: () => true,
  });
  harness.window.close();
  const requestId = harness.sends[0][1];

  // 5 stalled extensions, then a progress event resets the counter.
  for (let i = 0; i < 5; i++) {
    const [timer] = [...harness.timers.values()];
    timer();
  }
  assert.equal(harness.prompts.length, 0);
  harness.ipcMain.emit("app-close-autosave-progress", { sender: harness.window.webContents }, { requestId, phase: "saving" });

  // After progress resets the counter, a full 10 stalled extensions still re-arm,
  // and the 11th times out so the user can choose Exit Without Saving.
  for (let i = 0; i < 10; i++) {
    const [timer] = [...harness.timers.values()];
    timer();
    assert.equal(harness.prompts.length, 0, `extension ${i + 1} should re-arm`);
  }
  const [finalTimer] = [...harness.timers.values()];
  finalTimer();
  await settle();
  assert.equal(harness.prompts.length, 1);
  assert.match(harness.prompts[0].detail, /30 seconds/);
});

function switchContext(context, response = 2) {
  const invoke = context.invoke;
  return {
    ...context, recoveredProject: context.currentProjectNeedsSaveAs, savedContent: "previous",
    projectSwitchContentFingerprint: () => "edited",
    async invoke(channel, payload) {
      if (channel === "show-renderer-message-box") {
        assert.deepEqual(Array.from(payload.buttons), ["Cancel", "Discard", "Save"]);
        return { response };
      }
      return invoke(channel, payload);
    },
    saveProject: context.currentProjectPath && !context.currentProjectNeedsSaveAs
      ? context.saveCurrentProjectInStorageMode : context.saveProjectAsDialog,
  };
}

test("discard and cancel never write a project", async () => {
  const code = functionSlice(projectSource, "async function preserveCurrentProjectBeforeSwitch(", "function applyProjectStateSnapshot(");
  for (const response of [0, 1]) {
    const context = switchContext({ projectSessionIsActive: () => true,
      saveProjectAsDialog: () => assert.fail("unexpected write") }, response);
    const preserve = vm.runInNewContext(`${code}\npreserveCurrentProjectBeforeSwitch`, context);
    if (response === 0) await assert.rejects(preserve(), { code: "EMS_PROJECT_SWITCH_BLOCKED" });
    else await preserve();
  }
});

test("a failed autosave prevents project cleanup and replacement", async () => {
  let cleanupCalled = false;
  const code = functionSlice(projectSource, "async function preserveCurrentProjectBeforeSwitch(", "function applyProjectStateSnapshot(");
  const context = {
    projectSessionIsActive: () => true,
    currentProjectPath: "/projects/current.emproj",
    currentProjectNeedsSaveAs: false,
    saveCurrentProjectInStorageMode: async () => true,
    flushAutosaveOnClose: async () => { throw new Error("disk full"); },
    assertProjectSwitchIsIdle: () => {},
    invoke: async () => { cleanupCalled = true; },
    console,
  };
  const cleanup = vm.runInNewContext(`${code}\ncleanupStagingForCurrentProjectBeforeSwitch`, switchContext(context));
  await assert.rejects(cleanup(), (error) => error.code === "EMS_AUTOSAVE_FAILED" && error.cause?.message === "disk full");
  assert.equal(cleanupCalled, false);
});

test("project switching commits the outgoing named project before replacing its recovery autosave", async () => {
  const calls = [];
  const code = functionSlice(projectSource, "async function preserveCurrentProjectBeforeSwitch(", "function applyProjectStateSnapshot(");
  const context = {
    projectSessionIsActive: () => true,
    currentProjectPath: "/projects/current.emproj",
    currentProjectNeedsSaveAs: false,
    currentProjectGuid: "project-guid",
    saveCurrentProjectInStorageMode: async () => { calls.push("save-project"); return true; },
    flushAutosaveOnClose: async () => { calls.push("flush-autosave"); },
    assertProjectSwitchIsIdle: () => {},
    buildProjectQueueSnapshot: () => [],
    invoke: async (channel) => { calls.push(channel); },
    console,
  };
  const cleanup = vm.runInNewContext(`${code}\ncleanupStagingForCurrentProjectBeforeSwitch`, switchContext(context));
  await cleanup();
  assert.deepEqual(calls, ["save-project", "flush-autosave", "cleanup-project-staging"]);
  const openStart = projectSource.indexOf("async function openProjectByPathSerialized(");
  const preserve = projectSource.indexOf("await preserveCurrentProjectBeforeSwitch()", openStart);
  const read = projectSource.indexOf('invoke("read-project-file", filePath)', openStart);
  assert.ok(openStart >= 0 && preserve > openStart && read > preserve,
    "the incoming file must be read after the outgoing project is saved");
});

test("cancelling Save As leaves an untitled project in place", async () => {
  let flushCalled = false;
  const code = functionSlice(projectSource, "async function preserveCurrentProjectBeforeSwitch(", "function applyProjectStateSnapshot(");
  const context = {
    projectSessionIsActive: () => true,
    currentProjectPath: "",
    currentProjectNeedsSaveAs: false,
    saveProjectAsDialog: async () => false,
    flushAutosaveOnClose: async () => { flushCalled = true; },
    assertProjectSwitchIsIdle: () => {},
  };
  const cleanup = vm.runInNewContext(`${code}\ncleanupStagingForCurrentProjectBeforeSwitch`, switchContext(context));
  await assert.rejects(cleanup(), (error) => error.code === "EMS_PROJECT_SWITCH_BLOCKED");
  assert.equal(flushCalled, false);
});

test("a recovered autosave must be saved under a new project path before switching", async () => {
  const calls = [];
  const code = functionSlice(projectSource, "async function preserveCurrentProjectBeforeSwitch(", "function applyProjectStateSnapshot(");
  const context = {
    projectSessionIsActive: () => true,
    currentProjectPath: "/userData/autosave.emproj",
    currentProjectNeedsSaveAs: true,
    currentProjectGuid: "recovered-guid",
    saveCurrentProjectInStorageMode: async () => { calls.push("overwrite-recovery"); return true; },
    saveProjectAsDialog: async () => { calls.push("save-as"); return true; },
    flushAutosaveOnClose: async () => { calls.push("flush-autosave"); },
    assertProjectSwitchIsIdle: () => {},
    buildProjectQueueSnapshot: () => [],
    invoke: async (channel) => { calls.push(channel); },
    console,
  };
  const cleanup = vm.runInNewContext(`${code}\ncleanupStagingForCurrentProjectBeforeSwitch`, switchContext(context));
  await cleanup();
  assert.deepEqual(calls, ["save-as", "flush-autosave", "cleanup-project-staging"]);
});

test("a project file save failure cancels the switch before autosave replacement", async () => {
  let flushCalled = false;
  const code = functionSlice(projectSource, "async function preserveCurrentProjectBeforeSwitch(", "function applyProjectStateSnapshot(");
  const context = {
    projectSessionIsActive: () => true,
    currentProjectPath: "/projects/current.emproj",
    currentProjectNeedsSaveAs: false,
    saveCurrentProjectInStorageMode: async () => false,
    flushAutosaveOnClose: async () => { flushCalled = true; },
    assertProjectSwitchIsIdle: () => {},
  };
  const cleanup = vm.runInNewContext(`${code}\ncleanupStagingForCurrentProjectBeforeSwitch`, switchContext(context));
  await assert.rejects(cleanup(), (error) => error.code === "EMS_PROJECT_SWITCH_BLOCKED");
  assert.equal(flushCalled, false);
});

test("a live output blocks a project switch before any project state is replaced", () => {
  const helper = functionSlice(projectSource, "function projectSwitchBlockedByLiveOutput(", "function assertProjectSwitchIsIdle(");
  const context = {
    queueClearBlockedByLivePresentation: () => false,
    isActiveMediaWindow: () => true,
    isLocalAppWindowPresentationActive: () => false,
    bibleLowerThirdOutputActive: false,
    activeLowerThirdContentType: null,
  };
  const blocked = vm.runInNewContext(`${helper}\nprojectSwitchBlockedByLiveOutput`, context);
  assert.equal(blocked(), true);
  assert.ok(projectSource.indexOf("assertProjectSwitchIsIdle()", projectSource.indexOf("const applyState = async"))
    < projectSource.indexOf("await resetStageContentForProjectChange(nextStageProfile)"));
});

test("a presentation started during project saving blocks staging cleanup", async () => {
  let live = false;
  let cleanupCalled = false;
  const code = functionSlice(projectSource, "async function preserveCurrentProjectBeforeSwitch(", "function applyProjectStateSnapshot(");
  const context = {
    projectSessionIsActive: () => true,
    currentProjectPath: "/projects/current.emproj",
    currentProjectNeedsSaveAs: false,
    saveCurrentProjectInStorageMode: async () => { live = true; return true; },
    flushAutosaveOnClose: async () => {},
    assertProjectSwitchIsIdle: () => {
      if (!live) return;
      const error = new Error("Live output active");
      error.code = "EMS_PROJECT_SWITCH_BLOCKED";
      throw error;
    },
    invoke: async () => { cleanupCalled = true; },
  };
  const cleanup = vm.runInNewContext(`${code}\ncleanupStagingForCurrentProjectBeforeSwitch`, switchContext(context));
  await assert.rejects(cleanup(), (error) => error.code === "EMS_PROJECT_SWITCH_BLOCKED");
  assert.equal(cleanupCalled, false);
});

test("PowerPoint stage Next tracks whether it names a slide or another cue", () => {
  const item = { path: "/slides/deck.pptx", name: "Deck" };
  const context = {
    audiencePlaybackCoordinator: { activePlaybackId: () => "playback" },
    isQueuePlaying: true,
    currentQueueIndex: 0,
    mediaQueue: [item],
    isQueueItemPptx: () => true,
    pptxFilePath: item.path, pptxPreviewItem: item,
    mediaFile: item.path,
    normalizeMediaPathForCompare: (value) => value,
    activeResolvedMediaFile: "",
    send: () => {},
    pptxSlideCount: 3,
    nextPlayableQueueItemStageText: () => "Following cue",
    stageContentCache: { nextIsItem: true },
    queueItemStageLabel: () => "Deck",
    slideTransitionPayloadForQueueItem: () => null,
    sendCachedStageContent: async () => {},
  };
  context.setSharedRendererState = (patch) => { context.stageContentCache = patch.stageContentCache; };
  const code = functionSlice(previewSource, "function sendPptxSlideToMediaWindow(", "function pptxStartSlideForItem(");
  const sendSlide = vm.runInNewContext(`${code}\nsendPptxSlideToMediaWindow`, context);
  assert.equal(sendSlide(0), true);
  assert.equal(context.stageContentCache.next, "Slide 2");
  assert.equal(context.stageContentCache.nextIsItem, false);
  assert.equal(sendSlide(2), true);
  assert.equal(context.stageContentCache.next, "Following cue");
  assert.equal(context.stageContentCache.nextIsItem, true);
});

test("stage content identifies a next cue and gives current content priority", () => {
  const nextCue = stageContentFromPresentation(
    { bodyText: "Last slide" },
    { type: "song", nextItemText: "Welcome video" },
  );
  assert.equal(nextCue.nextIsItem, true);
  assert.equal(nextCue.current, "Last slide");
  assert.equal(nextCue.next, "Welcome video");
  const nextSlide = stageContentFromPresentation({
    resolvedPresentation: {
      navigation: { activeSlideId: "one", nextSlideId: "two" },
      slides: [{ slideId: "one", bodyText: "One" }, { slideId: "two", bodyText: "Two" }],
    },
  }, { type: "song", nextItemText: "Welcome video" });
  assert.equal(nextSlide.nextIsItem, false);
  assert.equal(nextSlide.current, "One");
  assert.equal(nextSlide.next, "Two");

  const rendered = new Map();
  // Isolate render from the local-media/PPTX helpers declared after it.
  const code = functionSlice(stageSource, "function render()", "function clearCurrentPptx()");
  const currentMediaCalls = [];
  const nextMediaCalls = [];
  const context = {
    localMedia: null,
    state: {
      layers: {
        content: { ...nextSlide, serviceItem: "Current song", notes: "Current notes" },
        widgets: { serviceItem: "Previous video", notes: "Previous notes", countdown: "1:23" },
      },
    },
    document: {
      getElementById: (id) => id === "stageRoot" ? { dataset: {} } : { hidden: false },
    },
    setText: (id, value) => rendered.set(id, value),
    renderOverlay: () => {},
    renderCurrentMedia: (media) => { currentMediaCalls.push(media); return false; },
    renderNextMedia: (content) => nextMediaCalls.push(content),
  };
  vm.runInNewContext(`${code}\nrender()`, context);
  assert.deepEqual(currentMediaCalls, [null]);
  assert.deepEqual(nextMediaCalls, [context.state.layers.content]);
  assert.equal(rendered.get("stageCurrent"), "One");
  assert.equal(rendered.get("stageNext"), "Two");
  assert.equal(rendered.get("stageServiceItem"), "Current song");
  assert.equal(rendered.get("stageNotes"), "Current notes");
  assert.equal(rendered.get("stageCountdown"), "1:23");
});

test("opening a project clears stage content and countdown before changing project identity", async () => {
  const resetAt = projectSource.indexOf("await resetStageContentForProjectChange(nextStageProfile)");
  const identityAt = projectSource.indexOf("setCurrentProjectPath(nextProjectPath)", resetAt);
  assert.ok(resetAt >= 0 && identityAt > resetAt);

  const layers = [];
  const applied = [];
  const code = functionSlice(liveSource, "async function resetStageContentForProjectChange(", "/**\n * Opted-in schedule notes");
  const context = {
    stageContentUpdateRevision: 0,
    stageContentUpdatePending: null,
    stageWidgetsOwnerItem: { id: "old" },
    nextStageRevision(layer) { assert.equal(layer, "content"); },
    setSharedRendererState: (patch) => applied.push(patch),
    invoke: async () => ({ sessionId: "stage-session" }),
    sendStageLayer: async (...args) => layers.push(args),
  };
  const reset = vm.runInNewContext(`${code}\nresetStageContentForProjectChange`, context);
  await reset("notes");
  assert.equal(applied[0].stageContentCache.current, "Waiting for live content");
  assert.equal(applied[0].stageContentCache.notes, "");
  assert.equal(applied[0].stageContentCache.profile, "notes");
  assert.equal(layers[0][0], "widgets");
  assert.equal(Object.keys(layers[0][1]).length, 0);
  assert.equal(layers[0][2], "layer.clear");
  assert.equal(layers[1][0], "content");
});

test("a schedule edit refreshes stage Next when it names another cue", async () => {
  const item = { id: "live" };
  const context = {
    stageContentUpdateRevision: 0,
    stageContentUpdatePending: null,
    stageNotesRefreshRevision: 0,
    stageContentCache: { next: "Old cue", nextIsItem: true, notes: "", slideNotes: "" },
    currentLiveQueueItem: () => item,
    liveScheduleItemStageNotes: () => "",
    mergeStageNotes: (first, second) => [first, second].filter(Boolean).join("\n"),
    mediaQueue: [item],
    nextPlayableQueueItemStageText: () => "New cue",
    setSharedRendererState(patch) { this.stageContentCache = patch.stageContentCache; },
    sendCachedStageContent: async () => true,
  };
  context.setSharedRendererState = (patch) => { context.stageContentCache = patch.stageContentCache; };
  const code = functionSlice(liveSource, "async function refreshStageNotesForLiveItem(", "function nextStageRevision(");
  const refresh = vm.runInNewContext(`${code}\nrefreshStageNotesForLiveItem`, context);
  assert.equal(await refresh(), true);
  assert.equal(context.stageContentCache.next, "New cue");
  assert.equal(context.stageContentCache.nextIsItem, true);
});

test("a failed Media query displays a retry state and recovers after success", async () => {
  const elements = new Map([
    ["mediaLibraryQueryError", { hidden: true }],
    ["mediaLibraryLiveRegion", { textContent: "" }],
  ]);
  const state = {
    sourceId: "all", parentId: "", query: "", kind: "", items: [],
    total: 0, hasMore: false, requestId: 0, loadingMore: false,
  };
  let fail = true;
  const bridge = {
    invoke: async (channel) => {
      if (channel === "media-library:list-folders") return [];
      if (fail) throw new Error("service unavailable");
      return { items: [{ id: "one" }], total: 1, hasMore: false };
    },
  };
  const code = functionSlice(mediaLibrarySource, "function showMediaLibraryQueryError(", "function maybeLoadMore()");
  const context = {
    bridge, state, pickerRequest: null, PAGE_SIZE: 60,
    element: (id) => elements.get(id),
    renderItems: () => {}, renderFolders: () => {},
    refreshOpenDetailsForAvailabilityChange: () => {},
    console: { error: () => {} },
  };
  const runQuery = vm.runInNewContext(`${code}\nrunQuery`, context);
  assert.equal(await runQuery(), false);
  assert.equal(elements.get("mediaLibraryQueryError").hidden, false);
  assert.match(elements.get("mediaLibraryLiveRegion").textContent, /could not be loaded/);
  fail = false;
  assert.equal(await runQuery(), true);
  assert.equal(elements.get("mediaLibraryQueryError").hidden, true);
  assert.equal(state.items.length, 1);
});

test("packed Save As publishes a self-contained copy before changing the session identity", async t => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { saveEmprojSnapshot, loadEmprojSnapshot, cleanupExtractedProjectMedia } = await import("../src/main-process/emproj.mjs");
  const root = await mkdtemp(join(tmpdir(), "ems-save-as-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, "first.emproj");
  const copy = join(root, "copy.emproj");
  const clip = join(root, "clip.mp4");
  await writeFile(clip, "media");
  await saveEmprojSnapshot(original, { mediaQueue: [{ path: clip }] }, {}, { packMedia: true });
  const loaded = await loadEmprojSnapshot(original);
  t.after(() => cleanupExtractedProjectMedia(loaded));
  await rm(clip);
  const newGuid = "22222222-2222-4222-8222-222222222222";
  let simulateFailure = true;
  const state = vm.createContext({
    currentProjectPath: original, currentProjectGuid: loaded.projectGuid,
    updateProjectWindowTitle() {},
    currentProjectCreated: loaded.projectCreated, currentProjectNeedsSaveAs: false,
    currentProjectStorageMode: loaded.projectStorageMode,
    generateProjectGuid: () => newGuid, normalizeProjectGuid: value => value,
    syncCurrentPptxSlideForProjectSnapshot() {},
    buildProjectStateSnapshot: options => ({ ...loaded, ...options, projectStorageMode: state.currentProjectStorageMode }),
    async invoke(channel, payload) {
      if (channel === "show-save-project-dialog") return { filePath: copy };
      assert.equal(channel, "write-project-file");
      assert.equal(state.currentProjectPath, original);
      assert.equal(state.currentProjectGuid, loaded.projectGuid);
      if (simulateFailure) throw new Error("disk unavailable");
      return saveEmprojSnapshot(copy, payload.snapshot, {}, { packMedia: payload.mode === "packed" });
    },
    projectSwitchContentFingerprint: JSON.stringify,
    scheduleAutosaveProjectState() {}, refreshBaselinesAfterSave() {}, showGnomeToast() {},
    console: { error() {} },
  });
  vm.runInContext(functionSlice(projectSource, "function normalizedProjectDestination(", "async function restoreAutosavedProjectState("), state);
  vm.runInContext(functionSlice(projectSource, "async function saveProjectAsDialog(", "async function saveProject()"), state);
  assert.equal(await state.saveProjectAsDialog(), false);
  assert.equal(state.currentProjectGuid, loaded.projectGuid);
  simulateFailure = false;
  assert.equal(await state.saveProjectAsDialog(), true);
  assert.equal(state.currentProjectPath, copy);
  assert.equal(state.currentProjectGuid, newGuid);
  await cleanupExtractedProjectMedia(loaded);
  const restored = await loadEmprojSnapshot(copy);
  t.after(() => cleanupExtractedProjectMedia(restored));
  assert.equal(restored.projectStorageMode, "packed");
  assert.equal(await readFile(restored.mediaQueue[0].path, "utf8"), "media");
});

test("launcher requests survive renderer startup and are consumed in order after recovery", async () => {
  const operator = await readFile(new URL("../src/control-window/app-operator-chrome.mjs", import.meta.url), "utf8");
  const notifications = new EventEmitter();
  const sender = { isDestroyed: () => false, send: name => notifications.emit(name) };
  let sequence = 0;
  const main = vm.createContext({
    win: { isDestroyed: () => false, webContents: sender }, randomUUID: () => String(++sequence),
    pendingProjectOpens: [], isProjectFilePath: () => true,
  });
  vm.runInContext(functionSlice(mainSource, "function dispatchProjectOpenPath(", "function saveWindowBounds("), main);
  main.dispatchProjectOpenPath("early.emproj");
  assert.equal(main.handleNextProjectOpen({ sender: {} }), null);
  const startup = Promise.withResolvers();
  const events = [];
  const control = vm.createContext({
    on: notifications.on.bind(notifications), invoke: (_channel, ack) => main.handleNextProjectOpen({ sender }, ack),
    async restoreAutosavedProjectState() { await startup.promise; events.push("recovered"); },
    async openProjectByPath(file) { events.push(file); },
    console,
  });
  vm.runInContext(functionSlice(operator, "let projectLauncherReady;", "async function loadOpMode("), control);
  const starting = control.initializeProjectLauncher();
  main.dispatchProjectOpenPath("during-recovery.emproj");
  await new Promise(setImmediate);
  assert.deepEqual(events, []);
  startup.resolve();
  await starting;
  assert.deepEqual(events, ["recovered", "early.emproj", "during-recovery.emproj"]);
  main.dispatchProjectOpenPath("after.emproj");
  await new Promise(setImmediate);
  assert.equal(events.at(-1), "after.emproj");
  assert.equal(main.handleNextProjectOpen({ sender }), null);
  await control.initializeProjectLauncher();
  assert.equal(events.length, 4);
});
