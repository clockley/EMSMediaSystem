import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { commandForShortcut, LIVE_COMMANDS, shortcutConflict, shortcutDefaults } from "../src/shared/alert-shortcuts.mjs";
import { showAlert, createAlertState } from "../src/shared/alert-state.mjs";
import { PptxPlayback } from "../src/shared/pptx-playback.mjs";

async function controller(name, first, last, globals) {
  const text = await readFile(new URL("../src/control-window/app-" + name + ".mjs", import.meta.url), "utf8");
  const start = text.indexOf(first);
  const end = text.indexOf(last, start + 1);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(text.slice(start, end), globals);
  return globals;
}

test("live bindings ignore held keys, including custom and modified shortcuts", () => {
  for (const [id, [, binding]] of Object.entries(shortcutDefaults)) {
    const event = { key: binding.split("+").at(-1), ctrlKey: binding.includes("Ctrl"), shiftKey: binding.includes("Shift") };
    assert.equal(commandForShortcut(event), LIVE_COMMANDS[id]);
    assert.equal(commandForShortcut({ ...event, repeat: true }), null);
    assert.equal(commandForShortcut({ ...event, isComposing: true }), null);
  }
  const overrides = { LOGO: "Alt+K" };
  assert.equal(commandForShortcut({ key: "l" }, overrides), null);
  assert.equal(commandForShortcut({ key: "k", altKey: true }, overrides), LIVE_COMMANDS.LOGO);
  assert.equal(commandForShortcut({ key: "k", altKey: true, repeat: true }, overrides), null);
  assert.match(shortcutConflict("BLACK", "Alt+K", overrides), /Logo/);
  assert.match(shortcutConflict("BLACK", "Ctrl+S", overrides), /Reserved/);
  assert.equal(shortcutConflict("BLACK", "L", overrides), "");
});

test("Enter respects focused controls, Escape prioritizes menus and dialogs", async () => {
  let stopped = 0;
  const commands = [];
  let dialogOpen = false;
  const menu = { id: "gtkDropdownMenu", open: false, getClientRects: () => [1], matches: () => false,
    classList: { add() { menu.open = false; } } };
  const c = await controller("operator-chrome", "function shortcutHandler(", "async function executeLiveCommand(", {
    document: {
      getElementById: () => null, querySelector: () => null,
      querySelectorAll: selector => selector.includes("gtkDropdownMenu")
        ? (menu.open ? [menu] : []) : (dialogOpen ? [menu] : []),
    },
    commandForShortcut, shortcuts: {}, executeLiveCommand: async value => commands.push(value),
    isSongsWorkspaceVisible: () => false, isActiveMediaWindow: () => true, playMedia: () => stopped++,
    navigationState: { state: "media" }, NAVIGATION_STATES: { SLIDES: "slides" },
  });
  const press = (key, element = "", repeat = false) => c.shortcutHandler({
    key, repeat, target: { closest: selector => Boolean(element && selector.includes(element)) }, preventDefault() {},
  });
  for (const tag of ["input", "button", "summary", "select", "textarea", "data-queue-index"]) press("Enter", tag);
  assert.deepEqual(commands, []);
  press("Enter");
  assert.deepEqual(commands, [LIVE_COMMANDS.GO_LIVE]);
  menu.open = true;
  press("Escape");
  assert.equal(menu.open, false);
  dialogOpen = true;
  press("Escape");
  dialogOpen = false;
  press("Escape", "", true);
  assert.equal(stopped, 0);
  press("Escape");
  assert.equal(stopped, 1);
});

test("Page Down stays in PowerPoint until the deck is exhausted", async () => {
  let code;
  const taken = [];
  const c = await controller("operator-chrome", "async function executeLiveCommand(", "function modeSwitchHandler(", {
    LIVE_COMMANDS, mediaQueue: [{ type: "pptx" }, { type: "video" }], currentQueueIndex: 0,
    isActiveMediaWindow: () => true, isQueueItemPptx: () => true, activeMediaWindowContentType: "pptx",
    remotePptxStepSlide: async () => ({ code }), queueItemCueStartTime: () => 5,
    nextPlayableQueueIndexAfter: index => index + 1, takeQueueItemLive: (...args) => taken.push(args),
  });
  await c.executeLiveCommand(LIVE_COMMANDS.NEXT);
  code = "unavailable";
  await c.executeLiveCommand(LIVE_COMMANDS.NEXT);
  assert.deepEqual(taken, []);
  code = "no_more";
  await c.executeLiveCommand(LIVE_COMMANDS.NEXT);
  assert.deepEqual(taken, [[1, 5]]);
});

test("Page Up rewinds the current PowerPoint build even on slide one", async () => {
  const replayed = [];
  const playback = new PptxPlayback({}, { style: {}, contentWindow: {
    settlePptxBuild: (_viewer, count, triggers) => replayed.push([count, triggers]),
  } });
  playback.viewer = { getCurrentSlide: () => 0, goToSlide: index => assert.equal(index, 0) };
  playback.clickCount = 2;
  playback.triggers = [{ after: 1 }, { after: 2 }];
  await playback.step(false);
  await playback.step(false);
  assert.deepEqual(replayed, [[1, [{ after: 1 }]], [0, []]]);
});

test("alert update is scoped to the displayed message and preserves the queue", () => {
  const first = showAlert(createAlertState(), { id: "one", message: "First" }, 1);
  const waiting = showAlert(first, { action: "queue", id: "two", priority: "high", message: "Second" }, 2);
  const updated = showAlert(waiting, { action: "update", id: "one", message: "Revised",
    routes: { stage: true, audience: false } }, 3);
  assert.deepEqual(updated.live.routes, { stage: true, audience: false });
  assert.equal(updated.live.message, "Revised");
  assert.deepEqual(updated.queue.map(a => a.id), ["two"]);
  const urgent = showAlert(updated, { action: "immediate", id: "three", message: "Third" }, 4);
  assert.equal(urgent.live.id, "three");
  assert.deepEqual(urgent.queue.map(a => a.id), ["one", "two"]);
  assert.throws(() => showAlert(urgent, { action: "update", id: "one", message: "Old draft" }), /changed/);
});

test("unavailable Scripture stays in its requested translation until approved", async () => {
  const item = { bible: { version: "RSV", reference: "Genesis 1:1" } };
  let approved = false;
  const c = await controller("bible-workspace", "async function fallbackUnavailableBibleTranslationsOnLoad(", "function hideScheduleBibleContextMenu(", {
    mediaQueue: [item], isQueueItemBible: () => true, projectBibleReferenceEntryForQueueItem: cue => cue.bible,
    bibleAPI: { waitForReady() {}, hasEasyWorshipInstallation: () => false },
    loadBibleVersionMetadataFromSidecar: () => [{ abbreviation: "KJV" }], normalizedProjectBibleVersion: v => v,
    invoke: async () => false, showRendererConfirm: async () => approved,
    projectBibleReferenceOnlyEntry: entry => entry, bibleQueuePath: (ref, version) => version + ref,
    projectBibleQueueName: entry => entry.reference, currentMode: 1, MEDIAPLAYER: 2,
    renderQueue() {}, updatePreviewCueUI() {}, updateDynUI() {}, scheduleAutosaveProjectState() {}, showGnomeToast() {},
  });
  await c.fallbackUnavailableBibleTranslationsOnLoad();
  assert.equal(item.unavailableTranslation, true);
  assert.equal(item.bible.version, "RSV");
  approved = true;
  await c.fallbackUnavailableBibleTranslationsOnLoad();
  assert.equal(item.unavailableTranslation, undefined);
  assert.equal(item.bible.version, "KJV");
});

test("Add Media returns the selection even if remembering the folder fails", async () => {
  const source = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  const paths = ["/media/Opening song.wav", "/media/Slide #1.png"];
  const remembered = [];
  const warnings = [];
  const context = {
    BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
    getInitialMediaFolder: async () => { throw new Error("Drive disconnected"); },
    rememberMediaFolder: async path => { remembered.push(path); throw new Error("Read only"); },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: paths }) },
    ALLOWED_MEDIA_EXTENSIONS: ["png", "wav"],
    console: { warn: message => warnings.push(message) },
  };
  vm.runInNewContext(source.slice(source.indexOf("async function handleShowMediaFilesDialog("),
    source.indexOf("async function handleShowBackgroundAudioDialog(")), context);
  const result = await context.handleShowMediaFilesDialog({});
  assert.equal(result.canceled, false);
  assert.deepEqual(result.filePaths, paths);
  assert.deepEqual(remembered, [paths[0]]);
  assert.equal(warnings.length, 1);
  context.dialog.showOpenDialog = async () => ({ canceled: true });
  assert.equal((await context.handleShowMediaFilesDialog({})).canceled, true);
  assert.equal(remembered.length, 1);
});

test("Add Media uses the original selection, reports failures, and never adds to another project", async () => {
  const toasts = [], added = [];
  const paths = ["A.png", "B.png"];
  const c = await controller("operator-chrome", "async function openMediaFilesDialog(", "function installBrowseMediaLibraryButton(", {
    currentMode: 1, MEDIAPLAYER: 1, projectLauncherReady: Promise.resolve(), mediaQueue: ["opening", "closing"],
    captureQueueInsertionPointAfterSelection: () => c.selected,
    enqueuePathsFromFilePicker: (files, options) => added.push([files, options.insertionPoint]),
    recordScheduledMediaPaths: async () => {}, showGnomeToast: message => toasts.push(message),
    selected: "opening", console: { error() {} }, invoke: async () => ({ canceled: true }),
  });
  await c.openMediaFilesDialog();
  assert.equal(toasts.length, 0);
  c.invoke = async () => { throw new Error("Picker unavailable"); };
  await c.openMediaFilesDialog();
  assert.match(toasts[0], /Could not add media/);
  c.invoke = async () => { c.selected = "closing"; return { filePaths: paths }; };
  await c.openMediaFilesDialog();
  c.invoke = async () => { c.mediaQueue = []; return { filePaths: paths }; };
  await c.openMediaFilesDialog();
  assert.match(toasts[1], /schedule changed/);
  assert.deepEqual(added, [[paths, "opening"]]);
});

test("adding media opens only the destination group and clears older highlights", async () => {
  const group = { type: "section", id: "intro", collapsed: true };
  const other = { type: "section", id: "music", collapsed: true };
  const batch = [{ groupId: group.id }, { groupId: group.id }];
  let expire;
  const c = await controller("schedule-controller", "function revealNewQueueEntries(", "function updateQueueSelectionVisual(", {
    mediaQueue: [group, ...batch, other], isQueueItemSection: item => item.type === "section",
    selectedQueueItems: new Set(), recentlyAddedQueueItems: new Set([{}]), recentlyAddedQueueItemsTimer: 1,
    setSharedRendererState() {}, requestAnimationFrame() {}, document: { querySelectorAll: () => [] },
    window: { clearTimeout() {}, setTimeout(fn) { expire = fn; return 2; } },
  });
  c.revealNewQueueEntries(batch);
  assert.equal(group.collapsed, false);
  assert.equal(other.collapsed, true);
  assert.deepEqual([...c.recentlyAddedQueueItems], batch);
  expire();
  assert.equal(c.recentlyAddedQueueItems.size, 0);
});

test("files added over live Scripture, lyrics or text slides are scheduled and cued without a take", async () => {
  for (const type of ["bible", "song", "deck"]) {
    const live = { type, name: "On screen" };
    const mediaQueue = [live];
    const previews = [];
    let saves = 0;
    const c = await controller("schedule-controller", "function enqueuePathsFromFilePicker(", "async function extractAndFilterDroppedMediaPaths(", {
      currentMode: 1, MEDIAPLAYER: 1, mediaQueue,
      // Songs and native slide decks both use the song renderer.
      activeMediaWindowContentType: type === "deck" ? "song" : type,
      isActiveMediaWindow: () => true, invalidateQueueUndoToastAfterMutation() {},
      createQueueEntry: path => ({ path }), insertQueueEntriesAfterSelection: entries => {
        mediaQueue.splice(1, 0, ...entries);
        return 1;
      },
      scheduleAutosaveProjectState() { saves++; }, scheduleMediaWatchSync() {}, renderQueue() {}, showGnomeToast() {},
      onQueueItemActivate: index => previews.push(mediaQueue[index].path), stampBaselineForQueueItems() {},
    });
    c.enqueuePathsFromFilePicker(["First.png", "Second.webm"]);
    assert.equal(mediaQueue[0], live);
    assert.deepEqual(mediaQueue.slice(1).map(item => item.path), ["First.png", "Second.webm"]);
    assert.deepEqual(previews, ["First.png"]);
    assert.equal(saves, 1);
    c.enqueuePathsFromFilePicker(["Extra.png"], { preserveWorkspace: true });
    assert.equal(mediaQueue.length, 4);
    assert.deepEqual(previews, ["First.png"]);
  }
});

test("Linux uses the native picker on older portals and respects launcher and sandbox settings", async () => {
  const source = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  const start = source.indexOf('const chromiumFeatures = ');
  const config = source.slice(start, source.indexOf('app.commandLine.appendSwitch("disable-ipv6")', start));
  const pickerVersion = (platform, env = {}, initial) => {
    const switches = new Map();
    const key = "xdg-portal-required-version";
    if (initial) switches.set(key, initial);
    const commandLine = {
      getSwitchValue: name => switches.get(name) || "",
      hasSwitch: name => switches.has(name),
      appendSwitch: (name, value) => switches.set(name, value),
    };
    vm.runInNewContext(config, { app: { commandLine }, process: { platform, env } });
    return switches.get(key);
  };
  assert.equal(pickerVersion("linux"), "4");
  assert.equal(pickerVersion("linux", {}, "3"), "3");
  assert.equal(pickerVersion("linux", { FLATPAK_ID: "church.ems.app" }), undefined);
  assert.equal(pickerVersion("linux", { SNAP: "/snap/ems" }), undefined);
  assert.equal(pickerVersion("win32"), undefined);
});
