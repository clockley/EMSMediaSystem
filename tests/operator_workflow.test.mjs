import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "./helpers/owner-vm.mjs";
import { commandForShortcut, LIVE_COMMANDS, shortcutConflict, shortcutDefaults } from "../src/shared/alert-shortcuts.mjs";
import { showAlert, createAlertState } from "../src/shared/alert-state.mjs";
import { PptxPlayback } from "../src/shared/pptx-playback.mjs";
import { scheduleSectionEndIndex } from "../src/shared/schedule-item-availability.mjs";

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
    LIVE_COMMANDS, commandForShortcut, shortcuts: {}, executeLiveCommand: async value => commands.push(value),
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

test("Take Live shortcuts in Browse Media only activate the visible file action", async () => {
  const actions = [];
  let browsing = true;
  let selected = false;
  const elements = {
    mediaLibraryWorkspace: { checkVisibility: () => browsing },
    mediaLibraryShowNowBtn: { checkVisibility: () => selected, click: () => actions.push("file") },
  };
  const c = await controller("operator-chrome", "function shortcutHandler(", "async function executeLiveCommand(", {
    document: { getElementById: id => elements[id], querySelectorAll: () => [] },
    LIVE_COMMANDS, commandForShortcut, shortcuts: {},
    executeLiveCommand: async value => actions.push(value), playMedia: () => actions.push("start"),
    isSongsWorkspaceVisible: () => false, isActiveMediaWindow: () => false, playingMediaAudioOnly: false,
    navigationState: { state: "media" }, NAVIGATION_STATES: { SLIDES: "slides" },
  });
  const press = key => c.shortcutHandler({ key, preventDefault() {} });
  press("Enter");
  press("F5");
  assert.deepEqual(actions, []);
  selected = true;
  press("Enter");
  press("F5");
  c.shortcuts.GO_LIVE = "F6";
  press("F6");
  assert.deepEqual(actions.splice(0), ["file", "file", "file"]);
  browsing = false;
  press("F6");
  press("F5");
  assert.deepEqual(actions, [LIVE_COMMANDS.GO_LIVE, "start"]);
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

test("loading Web Bibles does not prompt to replace them with KJV", async () => {
  const localItem = { bible: { version: "KJV", reference: "John 3:16" } };
  const webItem = { bible: { version: "apibible.csb", reference: "John 3:16" } };
  let confirmCalls = 0;
  let toastCalls = 0;
  const c = await controller("bible-workspace", "async function fallbackUnavailableBibleTranslationsOnLoad(", "function hideScheduleBibleContextMenu(", {
    mediaQueue: [localItem, webItem],
    isQueueItemBible: () => true,
    isWebBibleVersion: (v) => String(v || "").startsWith("apibible."),
    projectBibleReferenceEntryForQueueItem: cue => cue.bible,
    bibleAPI: {
      waitForReady() {},
      hasEasyWorshipInstallation: () => { throw new Error("should not probe EasyWorship for web Bibles"); },
      listAllVersions: async () => ({ webLoading: true }),
    },
    loadBibleVersionMetadataFromSidecar: () => [{ abbreviation: "KJV" }],
    normalizedProjectBibleVersion: v => v,
    invoke: async () => false,
    showRendererConfirm: async () => { confirmCalls++; return true; },
    projectBibleReferenceOnlyEntry: entry => entry,
    bibleQueuePath: (ref, version) => version + ref,
    projectBibleQueueName: entry => entry.reference,
    currentMode: 1,
    MEDIAPLAYER: 2,
    renderQueue() {},
    updatePreviewCueUI() {},
    updateDynUI() {},
    scheduleAutosaveProjectState() {},
    showGnomeToast() { toastCalls++; },
  });
  const warned = await c.fallbackUnavailableBibleTranslationsOnLoad({ interactive: true });
  assert.equal(warned, false);
  assert.equal(confirmCalls, 0);
  assert.equal(toastCalls, 0);
  assert.equal(localItem.unavailableTranslation, undefined);
  assert.equal(webItem.unavailableTranslation, true);
  assert.equal(webItem.bible.version, "apibible.csb");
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
  const c = await controller("schedule-view", "function revealNewQueueEntries(", "function updateQueueSelectionVisual(", {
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

test("PowerPoint backward step avoids dead keypress on unbuilt slides and rewinds builds step-by-step", async () => {
  const replayed = [];
  let slide = 1;
  let seededCompleted = false;
  const playback = new PptxPlayback({}, { style: {}, contentWindow: {
    countPptxMainClicks: () => 2,
    settlePptxBuild: (_viewer, count, triggers) => replayed.push([count, triggers]),
  } });
  playback.viewer = {
    getCurrentSlide: () => slide,
    goToSlide: index => { slide = index; },
    prev: () => { slide = Math.max(0, slide - 1); },
    renderer: { presentationPlayback: { isSeededCompleted: () => seededCompleted } },
  };
  await playback.step(false);
  assert.equal(slide, 0);
  assert.equal(playback.clickCount, 0, "unbuilt slide lands at clickCount 0 immediately");

  slide = 1;
  seededCompleted = true;
  await playback.step(false);
  assert.equal(slide, 0);
  assert.equal(playback.clickCount, -1, "animated slide lands fully built");
  await playback.step(false);
  assert.equal(slide, 0);
  assert.equal(playback.clickCount, 1, "first rewind steps to total - 1");
  await playback.step(false);
  assert.equal(playback.clickCount, 0);
  assert.deepEqual(replayed, [[1, []], [0, []]]);
});

test("lowSlideContrast composites translucent foreground colors and parses 4/8-digit hex", async () => {
  const c = await controller("song-slides-workspace", "function lowSlideContrast(", "function fitSlideTextEditorElement(", {});
  assert.equal(c.lowSlideContrast("#ffffff", "#000000"), false);
  assert.equal(c.lowSlideContrast("rgba(255, 255, 255, 0.25)", "#000000"), true);
  assert.equal(c.lowSlideContrast("rgb(255 255 255 / 0.2)", "#000000"), true);
  assert.equal(c.lowSlideContrast("#fff3", "#000000"), true);
  assert.equal(c.lowSlideContrast("#ffffff33", "#000000"), true);
  assert.equal(c.lowSlideContrast("#000000", "#111111"), true);
});

test("restoreScheduleOrder reloads preview without calling saveMediaFile concurrently", async () => {
  const a = { id: "a", name: "A" };
  const b = { id: "b", name: "B" };
  const mediaQueue = [a];
  const calls = [];
  const selectedQueueItems = new Set([a]);
  const text = await readFile(new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url), "utf8");
  const start = text.indexOf("const undoRows = [];");
  const end = text.indexOf("function setScheduleSectionCollapsed(", start + 1);
  const c = vm.createContext({
    mediaQueue,
    isQueueItemSection: () => false,
    isScheduleItemCurrentlyPlayable: () => true,
    pendingQueueSwitchIndex: null,
    currentQueueIndex: 0,
    previewCueIndex: -1,
    previewAudioCueIndex: -1,
    previewCueVideoIndex: -1,
    liveAudioQueueIndex: -1,
    manualBoundaryPauseIndex: -1,
    selectedQueueAnchorIndex: 0,
    queueSelectionRangeAnchorIndex: 0,
    selectedQueueItems,
    queueIndexInRange: i => i >= 0 && i < mediaQueue.length,
    audiencePlaybackCoordinator: { isTransitioningItem: () => false },
    queueClearBlockedByLivePresentation: () => false,
    synchronizeScheduleGroupMembership() { calls.push("syncGroups"); },
    flushScheduleNoteEdit() {},
    cancelPendingQueueItemActivation() {},
    invalidateQueueUndoToastAfterMutation() {},
    stopPreviewAudioCue() {},
    clearVideoPreviewCueOverlay() {},
    setSharedRendererState(patch) { Object.assign(c, patch); },
    nextPreviewLoadToken: () => 42,
    resetPreviewSurfaceToEmptyState() { calls.push("reset"); },
    loadQueueItemIntoControlWindow: async (item) => { calls.push("load:" + item.id); },
    renderQueue() { calls.push("render"); },
    updatePreviewCueUI() { calls.push("updateCueUI"); },
    refreshStageNotesForLiveItem: async () => { calls.push("stageNotes"); },
    scheduleAutosaveProjectState() { calls.push("autosave"); },
    scheduleMediaWatchSync() { calls.push("watchSync"); },
    saveMediaFile() { calls.push("saveMediaFile"); },
    showGnomeToast() {},
    document: { getElementById: () => null },
    console,
  });
  const undoApi = vm.runInContext(
    `${text.slice(start, end)}\n({ trackScheduleOrder, undo: () => restoreScheduleOrder(undoRows, redoRows) })`,
    c,
  );
  undoApi.trackScheduleOrder();
  mediaQueue.splice(0, mediaQueue.length, b);
  undoApi.trackScheduleOrder();
  undoApi.undo();
  assert.deepEqual(mediaQueue, [a]);
  assert.equal(c.prePathname, a.path);
  assert.ok(calls.includes("load:a"));
  assert.ok(calls.includes("autosave"));
  assert.ok(calls.includes("watchSync"));
  assert.ok(calls.includes("stageNotes"));
  assert.ok(calls.includes("updateCueUI"));
  assert.ok(!calls.includes("saveMediaFile"), "must not trigger duplicate reload via saveMediaFile");
});

test("Alt+Arrow preserves group membership across headers and skips collapsed groups", async () => {
  const sec1 = { type: "section", id: "g1", collapsed: true };
  const hidden = { type: "image", id: "h1", groupId: "g1" };
  const item = { type: "image", id: "m1", groupId: null };
  const sec2 = { type: "section", id: "g2", collapsed: false };
  const item2 = { type: "image", id: "m2", groupId: "g2" };
  const mediaQueue = [sec1, hidden, item, sec2, item2];
  const moves = [];
  const listeners = new Map();
  const makeRow = idx => ({
    dataset: { queueIndex: String(idx) },
    getAttribute: name => name === "data-queue-index" ? String(idx) : null,
    closest: selector => selector.includes("data-queue-index") ? makeRow(idx) : null,
    focus() {},
  });
  const list = {
    dataset: {},
    contains: () => true,
    addEventListener: (name, fn) => listeners.set(name, fn),
    querySelector: () => ({ focus() {} }),
    querySelectorAll: () => [makeRow(0), makeRow(2), makeRow(3), makeRow(4)],
    closest: () => null,
  };
  const c = await controller("schedule-controller", "function installMediaQueueListDelegation(", "function installQueueStartControls(", {
    document: { getElementById: id => id === "mediaQueueList" ? list : null },
    mediaQueue,
    queueIndexInRange: i => i >= 0 && i < mediaQueue.length,
    isQueueItemSection: entry => entry?.type === "section",
    isScheduleItemCurrentlyPlayable: () => true,
    scheduleSectionEndIndex,
    reorderQueueEntriesAtInsertIndex: (from, insert, opts) => moves.push([from, insert, opts.destinationGroupId]),
    cancelPendingQueueItemActivation() {},
    lastQueueItemClick: null,
    moveScheduleSection() {},
    setSelectedQueueAnchor() {},
    updateQueueSelectionVisual() {},
    onQueueItemActivate: async () => {},
  });
  c.installMediaQueueListDelegation();
  const keydown = listeners.get("keydown");
  keydown({ key: "ArrowUp", altKey: true, target: makeRow(2), preventDefault() {} });
  keydown({ key: "ArrowDown", altKey: true, target: makeRow(2), preventDefault() {} });
  sec1.collapsed = false;
  keydown({ key: "ArrowUp", altKey: true, target: makeRow(4), preventDefault() {} });
  assert.deepEqual(moves, [
    [2, 0, null], // jumps above collapsed g1
    [2, 4, "g2"], // enters expanded g2
    [4, 3, null], // crosses above g2 header into ungrouped space (no group owns index 2)
  ]);
  moves.length = 0;
  sec1.collapsed = true;
  mediaQueue.splice(0, mediaQueue.length, sec2, item2, { type: "section", id: "g3", collapsed: true }, { type: "image", id: "h3", groupId: "g3" });
  keydown({ key: "ArrowDown", altKey: true, target: makeRow(1), preventDefault() {} });
  assert.deepEqual(moves, [
    [1, 4, null], // skips past collapsed g3 block
  ]);
});

test("operator settings ignore standalone Meta and re-filter shortcuts on restore", async () => {
  const source = await readFile(new URL("../src/control-window/operator-settings.mjs", import.meta.url), "utf8");
  const { shortcutKey, shortcutConflict, shortcutDefaults } = await import("../src/shared/alert-shortcuts.mjs");
  const elements = new Map();
  const list = {
    children: [],
    append(row) { this.children.push(row); },
    querySelectorAll() { return this.children.map(row => row.input); },
  };
  const notice = { textContent: "" };
  const search = { value: "logo", oninput: null };
  const reset = { onclick: null };
  const panel = { dataset: {} };
  elements.set("settingsControls", panel);
  elements.set("shortcutList", list);
  elements.set("shortcutNotice", notice);
  elements.set("shortcutSearch", search);
  elements.set("resetShortcuts", reset);
  const store = new Map();
  const ctx = vm.createContext({
    shortcutKey, shortcutConflict, shortcutDefaults,
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, val) => store.set(key, val),
    },
    document: {
      getElementById: id => elements.get(id) ?? null,
      querySelectorAll: () => [],
      createElement: tag => {
        if (tag === "label") return { textContent: "", hidden: false, append(child) { this.input = child; }, querySelector: function () { return this.input; } };
        return { readOnly: false, value: "", listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; } };
      },
      body: { classList: { toggle() {} } },
    },
  });
  vm.runInContext(source.replace(/^import .*\n/, "").replaceAll("export ", ""), ctx);
  ctx.installOperatorSettings();
  const logoRow = list.children.find(r => r.textContent === "Logo");
  logoRow.input.listeners.keydown({ key: "Meta", preventDefault() {}, stopPropagation() {} });
  assert.equal(notice.textContent, "", "standalone Meta must not report an error");
  logoRow.input.listeners.keydown({ key: "k", altKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(logoRow.input.value, "Alt+K");
  search.value = "alt+k";
  search.oninput();
  assert.equal(logoRow.hidden, false);
  reset.onclick();
  assert.equal(logoRow.input.value, "L");
  assert.equal(logoRow.hidden, true, "restore defaults re-applies active search filter");
});

test("preview hold ignores missing media and cancels when switching to a workspace surface", async () => {
  const appended = [];
  const stack = {
    dataset: { activeSurface: "live" },
    clientWidth: 640, clientHeight: 360,
    querySelector: sel => sel.includes("#previewCue") ? null : sel.includes("#audioPreviewInfo") ? null : {
      tagName: "IMG", hidden: false, style: {}, currentSrc: "file:///a.png", src: "file:///a.png", naturalWidth: 100,
    },
    appendChild(node) { appended.push(node); node.removed = false; node.remove = () => { node.removed = true; }; },
  };
  const wrapper = { dataset: { previewSurface: "live" } };
  const c = await controller("app-preview-surfaces".replace("app-", ""), "function setPreviewStackSurface(", "function resetPreviewSurfaceToEmptyState(", {
    PREVIEW_SURFACE_LIVE: "live", PREVIEW_SURFACE_CUE_VIDEO: "cue-video", PREVIEW_SURFACE_CUE_IMAGE: "cue-image",
    PREVIEW_SURFACE_SONGS: "songs", PREVIEW_SURFACE_SLIDES: "slides", PREVIEW_SURFACE_BIBLE: "bible",
    PREVIEW_SURFACE_PPTX: "pptx", PREVIEW_SURFACE_CUE_AUDIO: "cue-audio",
    previewStackElement: () => stack,
    document: { querySelector: () => wrapper },
    updatePreviewEmptyState() {},
    isFileBackedMediaPath: () => true,
    isQueueItemVideo: () => false,
    isQueueItemImage: () => true,
    isPreviewWorkspaceOverlayVisible: () => false,
    mediaQueue: [], currentQueueIndex: -1, previewCueIndex: -1,
    Image: class { setAttribute() {} },
    setTimeout, clearTimeout, requestAnimationFrame: () => 0,
  });
  assert.equal(c.beginSchedulePreviewChange({ path: "/missing.png", missing: true }, true), null);
  assert.equal(appended.length, 0);
  const change = c.beginSchedulePreviewChange({ path: "/next.png", missing: false }, true);
  assert.ok(change && appended.length === 1);
  c.setPreviewStackSurface("songs");
  assert.equal(appended[0].removed, true, "preview hold must be cancelled when switching to a workspace");
});

test("mediaQueueList supports GNOME Shift/Ctrl pointer and keyboard multi-selection and preserves contextmenu selection", async () => {
  const sec = { type: "section", id: "g1", collapsed: true };
  const hidden = { type: "bible", id: "h1", groupId: "g1" };
  const r1 = { type: "bible", id: "r1" };
  const r2 = { type: "bible", id: "r2" };
  const r3 = { type: "bible", id: "r3" };
  const r4 = { type: "bible", id: "r4" };
  const mediaQueue = [r1, sec, hidden, r2, r3, r4];
  const visibleIdx = [0, 1, 3, 4, 5]; // index 2 (hidden) is inside collapsed group g1
  const selectedQueueItems = new Set([r1]);
  const listeners = new Map();
  const focused = [];
  const contextCalls = [];
  const rowByIdx = new Map();
  const makeRow = idx => {
    if (!rowByIdx.has(idx)) {
      const row = {
        dataset: { queueIndex: String(idx) },
        getAttribute: name => name === "data-queue-index" ? String(idx) : null,
        closest: selector => selector.includes("data-queue-index") ? row : null,
        focus() { focused.push(idx); },
      };
      rowByIdx.set(idx, row);
    }
    return rowByIdx.get(idx);
  };
  const list = {
    dataset: {},
    contains: () => true,
    addEventListener: (name, fn) => listeners.set(name, fn),
    querySelector: () => null,
    querySelectorAll: () => visibleIdx.map(makeRow),
    closest: () => null,
  };
  const source = await readFile(new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url), "utf8");
  const selCode = source.slice(
    source.indexOf("function visibleQueueIndices("),
    source.indexOf("function scheduleGroupIdForSectionIndex("),
  );
  const delCode = source.slice(
    source.indexOf("function installMediaQueueListDelegation("),
    source.indexOf("function installQueueStartControls("),
  );
  const c = vm.createContext({
    document: { getElementById: id => id === "mediaQueueList" ? list : null },
    mediaQueue,
    selectedQueueItems,
    selectedQueueAnchorIndex: 0,
    queueSelectionRangeAnchorIndex: 0,
    queueInsertionSelectionExplicit: false,
    queueIndexInRange: i => i >= 0 && i < mediaQueue.length,
    isQueueItemSection: entry => entry?.type === "section",
    isQueueItemBible: entry => entry?.type === "bible",
    isScheduleItemCurrentlyPlayable: () => true,
    setSharedRendererState(patch) { Object.assign(c, patch); },
    setSelectedQueueAnchor(idx) {
      c.selectedQueueAnchorIndex = idx;
      c.queueSelectionRangeAnchorIndex = idx;
      selectedQueueItems.clear();
      if (idx >= 0) selectedQueueItems.add(mediaQueue[idx]);
    },
    updateQueueSelectionVisual() {},
    cancelPendingQueueItemActivation() {},
    lastQueueItemClick: null,
    performance: { now: () => 1000 },
    SCHEDULE_DOUBLE_CLICK_WINDOW_MS: 650,
    onQueueItemActivate: async () => {},
    showScheduleBibleContextMenu: (_e, idx) => contextCalls.push(["bible", idx]),
    attachScheduleMenuItems() {},
    showScheduleSectionContextMenu() {},
    showScheduleSongContextMenu() {},
    showScheduleItemContextMenu: (_e, idx, opts) => contextCalls.push(["item", idx, Boolean(opts?.multi)]),
    ignoreNextQueueItemClick: false,
    ignoreQueueItemClicksUntil: 0,
    window: { setTimeout: () => 0 },
  });
  vm.runInContext(`${selCode}\n${delCode}`, c);
  c.installMediaQueueListDelegation();

  const click = listeners.get("click");
  const keydown = listeners.get("keydown");
  const contextmenu = listeners.get("contextmenu");
  const selectedIds = () => mediaQueue.filter(i => selectedQueueItems.has(i)).map(i => i.id);
  const rowEvt = (idx, extra = {}) => ({ target: makeRow(idx), preventDefault() {}, ...extra });

  // Shift+click from r1 (0) to r3 (4) includes visible section g1 and skips hidden index 2.
  click(rowEvt(4, { shiftKey: true }));
  assert.deepEqual(selectedIds(), ["r1", "g1", "r2", "r3"]);
  assert.ok(!selectedQueueItems.has(hidden));

  // Ctrl+click r2 (3) toggles it off.
  click(rowEvt(3, { ctrlKey: true }));
  assert.deepEqual(selectedIds(), ["r1", "g1", "r3"]);

  // contextmenu on selected r3 inside mixed selection {r1, g1, r3} keeps multi-selection
  // intact and opens the selection-level item menu instead of the Bible menu.
  contextmenu(rowEvt(4));
  assert.deepEqual(selectedIds(), ["r1", "g1", "r3"]);
  assert.deepEqual(contextCalls, [["item", 4, true]]);

  // Ctrl+ArrowDown moves focus only without changing selection.
  keydown(rowEvt(4, { key: "ArrowDown", ctrlKey: true }));
  assert.deepEqual(selectedIds(), ["r1", "g1", "r3"]);
  assert.equal(focused.at(-1), 5);

  // Ctrl+Space toggles r4 (5) on.
  keydown(rowEvt(5, { key: " ", ctrlKey: true }));
  assert.deepEqual(selectedIds(), ["r1", "g1", "r3", "r4"]);

  // Ctrl+A selects all visible rows, excluding hidden collapsed child.
  keydown(rowEvt(5, { key: "a", ctrlKey: true }));
  assert.equal(selectedQueueItems.has(hidden), false);
  assert.equal(selectedQueueItems.size, visibleIdx.length);
});

test("multi-selection context menu shows only actions valid for every selected type", async () => {
  const b1 = { type: "bible", id: "b1" };
  const b2 = { type: "bible", id: "b2" };
  const img = { type: "image", id: "img" };
  const mediaQueue = [b1, b2, img];
  const selectedQueueItems = new Set();
  const listeners = new Map();
  const calls = [];
  const rowByIdx = new Map();
  const makeRow = idx => {
    if (!rowByIdx.has(idx)) {
      const row = {
        dataset: { queueIndex: String(idx) },
        getAttribute: name => name === "data-queue-index" ? String(idx) : null,
        closest: selector => selector.includes("data-queue-index") ? row : null,
        focus() {},
      };
      rowByIdx.set(idx, row);
    }
    return rowByIdx.get(idx);
  };
  const list = {
    dataset: {},
    contains: () => true,
    addEventListener: (name, fn) => listeners.set(name, fn),
    querySelector: () => null,
    querySelectorAll: () => [0, 1, 2].map(makeRow),
    closest: () => null,
  };
  const source = await readFile(new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url), "utf8");
  const delCode = source.slice(
    source.indexOf("function installMediaQueueListDelegation("),
    source.indexOf("function installQueueStartControls("),
  );
  const c = vm.createContext({
    document: { getElementById: id => id === "mediaQueueList" ? list : null },
    mediaQueue,
    selectedQueueItems,
    queueIndexInRange: i => i >= 0 && i < mediaQueue.length,
    isQueueItemSection: entry => entry?.type === "section",
    isQueueItemBible: entry => entry?.type === "bible",
    setSelectedQueueAnchor() {},
    updateQueueSelectionVisual() {},
    cancelPendingQueueItemActivation() {},
    lastQueueItemClick: null,
    showScheduleBibleContextMenu: (_e, idx) => calls.push(["bible", idx]),
    showScheduleItemContextMenu: (_e, idx, opts) => calls.push(["item", idx, Boolean(opts?.multi), opts?.selectedItems?.map(i => i.id)]),
    showScheduleSectionContextMenu: (_e, idx) => calls.push(["section", idx]),
    showScheduleSongContextMenu: (_e, idx) => calls.push(["song", idx]),
    attachScheduleMenuItems: () => {},
    ignoreNextQueueItemClick: false,
    ignoreQueueItemClicksUntil: 0,
  });
  vm.runInContext(delCode, c);
  c.installMediaQueueListDelegation();
  const contextmenu = listeners.get("contextmenu");
  const rowEvt = idx => ({ target: makeRow(idx), preventDefault() {} });

  // Mixed selection {b1, img}: right-clicking either row yields the same multi-item menu (no Change Version).
  selectedQueueItems.clear();
  selectedQueueItems.add(b1);
  selectedQueueItems.add(img);
  contextmenu(rowEvt(0));
  contextmenu(rowEvt(2));
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["item", 0, true, ["b1", "img"]],
    ["item", 2, true, ["b1", "img"]],
  ]);

  // All-Bible selection {b1, b2}: right-clicking either row yields the Bible multi-selection menu.
  calls.length = 0;
  selectedQueueItems.clear();
  selectedQueueItems.add(b1);
  selectedQueueItems.add(b2);
  contextmenu(rowEvt(0));
  contextmenu(rowEvt(1));
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["bible", 0],
    ["bible", 1],
  ]);
});

test("removeSelectedQueueItems removes non-live items and skips a live item with a toast", async () => {
  const a = { type: "bible", id: "a" };
  const live = { type: "image", id: "live" };
  const b = { type: "bible", id: "b" };
  const mediaQueue = [a, live, b];
  const removed = [];
  const toasts = [];
  const source = await readFile(new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url), "utf8");
  const code = source.slice(
    source.indexOf("function isQueueItemRemovalBlocked("),
    source.indexOf("function removeFromQueue("),
  );
  const c = vm.createContext({
    mediaQueue,
    currentQueueIndex: 1,
    queueIndexIsLiveForDisplay: index => mediaQueue[index] === live,
    audiencePlaybackCoordinator: { isTransitioningItem: () => false },
    showGnomeToast: msg => toasts.push(msg),
    removeFromQueue: idx => {
      removed.push(mediaQueue[idx].id);
      mediaQueue.splice(idx, 1);
    },
  });
  vm.runInContext(code, c);
  c.removeSelectedQueueItems([a, live, b]);
  assert.deepEqual(removed, ["b", "a"]);
  assert.deepEqual(mediaQueue.map(i => i.id), ["live"]);
  assert.deepEqual(toasts, ["Removed 2 items; skipped live item"]);
});
