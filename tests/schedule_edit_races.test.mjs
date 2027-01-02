import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";
import { createAsyncActionCoalescer } from "../src/shared/async-operation-ownership.mjs";
import { MEDIAPLAYER, STREAMPLAYER } from "../src/shared/operating-mode.mjs";
import {
  nextPlayableScheduleIndex, previousPlayableScheduleIndex, scheduleInsertionIndexAfterItem,
  scheduleSectionIndexForInsertion, synchronizeScheduleGroupMembership,
} from "../src/shared/schedule-item-availability.mjs";

const [view, songs, bible, network, controller, runtime] = await Promise.all(
  ["schedule-view", "song-slides-workspace", "bible-workspace",
    "network-preview", "schedule-controller", "media-runtime"].map(name =>
    readFile(new URL(`../src/control-window/app-${name}.mjs`, import.meta.url), "utf8")),
);

function install(context, source, ...names) {
  for (const name of names) {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}$`, "m"));
    assert.ok(match, `missing ${name}`);
    vm.runInContext(match[0], context);
  }
}

function insertionHarness() {
  const lookup = Promise.withResolvers();
  const first = { name: "first", groupId: null };
  const last = { name: "last", groupId: null };
  const reading = { book: "John", chapter: 3, version: "KJV", verse: 16 };
  const actions = [];
  const context = vm.createContext({
    mediaQueue: [first, last], selectedQueueItems: new Set([first]),
    selectedQueueAnchorIndex: 0, queueInsertionSelectionExplicit: true,
    queueIndexInRange: index => index >= 0 && index < context.mediaQueue.length,
    scheduleInsertionIndexAfterItem, scheduleSectionIndexForInsertion,
    revealNewQueueEntries() {}, prewarmScheduleMediaPaths() {},
    invalidateQueueUndoToastAfterMutation: () => actions.push("discard undo"),
    renderQueue: () => actions.push("render"), saveMediaFile: () => actions.push("save"),
    showGnomeToast: message => actions.push(message),
    selectedSongIds: new Set(["song"]), songSelectionRevision: 0,
    songsBulkOperationInFlight: false, syncSongsBulkActions() {},
    clearSongSelection: () => actions.push("clear selection"),
    scheduleInsertionCoalescer: createAsyncActionCoalescer(),
    loadFullLibrarySong: () => lookup.promise, songsAPI: { get: () => lookup.promise },
    buildSongQueueEntryFromDeck: ({ deck }) => deck, renderStateForLibrarySong() {},
    bibleScheduleInsertionCoalescer: createAsyncActionCoalescer(),
    bibleDesignerState: { ...reading }, bibleUiEnabled: true, biblePurgeGeneration: 0,
    currentBibleQueueEntry: async () => ({ bible: reading }),
    queueEntriesForBibleScheduleEntry: async () => [await lookup.promise],
    selectedBibleVerseNumbers: () => [16], bibleEntryForSingleVerse: () => lookup.promise,
    normalizeBibleScheduleEntryGroup: entries => entries, queueEntryFromBibleEntry: entry => entry,
    referenceForBibleVerseNumbers: (book, chapter, verses) => `${book} ${chapter}:${verses}`,
    rememberRecentScripture: entry => actions.push(entry.reference),
    currentMode: MEDIAPLAYER, MEDIAPLAYER, isActiveMediaWindow: () => true,
    normalizeNetworkScheduleUrl: url => url, resolveNetworkItemDetails: () => lookup.promise,
    createNetworkQueueEntry: ({ name }) => ({ name }),
  });
  install(context, view, "selectedQueueIndexForInsertion", "queueInsertionIndexAfterSelection",
    "captureQueueInsertionPoint", "captureQueueInsertionPointAfterSelection",
    "resolveQueueInsertionPoint", "insertQueueEntriesAfterSelection");
  install(context, songs, "scheduleSongFromLibrary", "bulkScheduleSelectedSongs");
  install(context, bible, "canScheduleBibleVersion", "scheduleBibleSelection",
    "insertBibleInSchedule", "addSelectedBibleVersesToSchedule",
    "addEachSelectedBibleVerseToSchedule");
  install(context, network, "enqueueNetworkScheduleItem");
  return { context, lookup, actions, first, last };
}

for (const [label, start] of [
  ["library song", c => c.scheduleSongFromLibrary({ id: "song" })],
  ["bulk songs", c => c.bulkScheduleSelectedSongs()],
  ["Scripture", c => c.insertBibleInSchedule()],
  ["selected verses", c => c.addSelectedBibleVersesToSchedule()],
  ["individual verses", c => c.addEachSelectedBibleVerseToSchedule()],
  ["network media", c => c.enqueueNetworkScheduleItem({ url: "https://example.org/video" })],
]) {
  test(`pending ${label} cannot edit a replacement schedule or discard its undo`, async () => {
    const { context, lookup, actions } = insertionHarness();
    const pending = start(context);
    context.mediaQueue = [];
    context.selectedQueueItems.clear();
    context.queueInsertionSelectionExplicit = false;
    lookup.resolve({ name: "added", displayName: "added" });
    await pending;
    assert.deepEqual(context.mediaQueue, []);
    assert.deepEqual(actions, []);
    assert.equal(context.songsBulkOperationInFlight, false);
  });

  test(`a pending addition (${label}) follows the insertion anchor through a reorder`, async () => {
    const { context, lookup, actions, first, last } = insertionHarness();
    const pending = start(context);
    context.mediaQueue.reverse();
    context.selectedQueueItems = new Set([last]);
    context.bibleDesignerState.book = "Mark";
    lookup.resolve({ name: "added", displayName: "added" });
    await pending;
    assert.deepEqual(context.mediaQueue.slice(0, 2), [last, first]);
    assert.equal(context.mediaQueue[2]?.name, "added");
    assert.equal(actions.filter(action => action === "save").length, 1);
    if (label === "individual verses") assert.ok(actions.includes("John 3:16"));
  });
}

test("an API.Bible purge during verse lookup cannot reinsert the discarded reading", async () => {
  const { context, lookup, actions } = insertionHarness();
  context.bibleDesignerState.version = "apibible.test";
  const pending = context.addEachSelectedBibleVerseToSchedule();
  context.biblePurgeGeneration++;
  lookup.resolve({ name: "discarded", version: "apibible.test" });
  await pending;
  assert.equal(context.mediaQueue.length, 2);
  assert.deepEqual(actions, []);
});

for (const version of ["apibible.test", "KJV"]) {
  test(`a purge during layout of a dragged verse only cancels web content (${version})`, async () => {
    const { context, lookup } = insertionHarness();
    const started = Promise.withResolvers();
    context.bibleEntryFromVerseDragPayload = async () => ({ version });
    context.queueEntriesForBibleScheduleEntry = () => {
      started.resolve();
      return lookup.promise;
    };
    install(context, bible, "queueEntriesForBibleVerseDragPayload");
    const pending = context.queueEntriesForBibleVerseDragPayload({ version });
    await started.promise;
    context.biblePurgeGeneration++;
    lookup.resolve([{ version }]);
    assert.equal((await pending).length, version === "KJV" ? 1 : 0);
  });
}

for (const change of ["version changed", "transition started", "pending switch"]) {
  test(`splitting a passage is cancelled if its state changes during layout (${change})`, async () => {
    const item = { type: "bible", path: "original", bible: { version: "KJV" } };
    const lookup = Promise.withResolvers();
    const context = vm.createContext({
      mediaQueue: [item], currentQueueIndex: -1, pendingQueueSwitchIndex: null,
      queueIndexInRange: index => index === 0, isQueueItemBible: () => true,
      audiencePlaybackCoordinator: { isTransitioningItem: () => false },
      bibleUiEnabled: true, biblePurgeGeneration: 0, isQueuePresentationActive: () => false,
      resolvedBibleEntryForItem: () => lookup.promise, bibleVerseRowsForEntry: () => [1, 2],
      bibleEntryForVerseRows: (entry, rows) => ({ ...entry, rows }),
      normalizeBibleScheduleEntryGroup: entries => entries,
      queueEntriesForBibleScheduleEntry: entry => [{ bible: entry }],
      copyScheduleNoteFields() {}, showGnomeToast() {},
      invalidateQueueUndoToastAfterMutation() {}, hideBibleSlideNavigator() {},
      setSelectedQueueAnchor() {}, renderQueue() {}, saveMediaFile() {}, loadQueueItemIntoPreviewCue() {},
    });
    install(context, bible, "canScheduleBibleVersion", "scheduledVersionChangeBlocked",
      "splitScheduledBiblePassageIntoVerses");
    const pending = context.splitScheduledBiblePassageIntoVerses(0);
    if (change === "version changed") Object.assign(item, { path: "new", bible: { version: "YLT" } });
    if (change === "transition started") context.audiencePlaybackCoordinator.isTransitioningItem = () => true;
    if (change === "pending switch") context.pendingQueueSwitchIndex = 0;
    lookup.resolve({ version: "KJV" });
    assert.equal(await pending, false);
    assert.deepEqual(context.mediaQueue, [item]);
  });
}

function menuHarness() {
  const elements = new Map();
  const actions = [];
  const target = { type: "video", name: "target" };
  const context = vm.createContext({
    mediaQueue: [target, { type: "video", name: "other" }], selectedQueueItems: new Set(),
    queueIndexInRange: i => i >= 0 && i < context.mediaQueue.length,
    isQueueItemSection: item => item.type === "section", isScheduleItemCurrentlyPlayable: () => true,
    scheduleItemHasNote: () => true, scheduleNoteMenuMarkup: () => "",
    hideScheduleBibleContextMenu() {}, hideScheduleSongContextMenu() {},
    removeFromQueue: index => actions.push(context.mediaQueue[index]),
    openScheduleNoteEditor: index => actions.push(context.mediaQueue[index]),
    requestAnimationFrame: fn => { context.nextFrame = fn; },
    window: { addEventListener() {}, innerWidth: 800, innerHeight: 600 },
    document: {
      getElementById: id => elements.get(id), addEventListener() {},
      body: { dataset: {}, appendChild: el => elements.set(el.id, el) },
      createElement: () => ({
        style: {}, dataset: {}, listeners: [], setAttribute() {}, insertAdjacentHTML() {},
        querySelector: () => null, querySelectorAll: () => [], prepend() {}, contains: () => true,
        getBoundingClientRect: () => ({ width: 100, height: 100 }),
        addEventListener(name, handler) { if (name === "click") this.listeners.push(handler); },
      }),
    },
  });
  install(context, controller, "ensureScheduleItemContextMenu", "showScheduleItemContextMenu",
    "hideScheduleItemContextMenu", "attachScheduleMenuItems", "ensureScheduleSectionContextMenu",
    "showScheduleSectionContextMenu", "hideScheduleSectionContextMenu");
  const event = { clientX: 10, clientY: 10, preventDefault() {}, stopPropagation() {} };
  function open(section) {
    const kind = section ? "Section" : "Item";
    context[`showSchedule${kind}ContextMenu`](event, 0);
    const menu = elements.get(`schedule${kind}ContextMenu`);
    if (!section) context.attachScheduleMenuItems(menu, 0);
    return (selector, action) => {
      const button = { getAttribute: () => action };
      for (const handler of menu.listeners) {
        handler({ ...event, target: { closest: key => key === selector ? button : null } });
      }
    };
  }
  return { context, actions, open, target };
}

for (const type of ["item", "section"]) {
  test(`Remove from an open ${type} menu follows the original row and ignores replacements`, () => {
    const { context, actions, open, target } = menuHarness();
    if (type === "section") context.mediaQueue.forEach(item => { item.type = "section"; });
    const click = open(type === "section");
    context.mediaQueue.reverse();
    click(`[data-schedule-${type}-action]`, "remove");
    assert.deepEqual(actions, [target]);
    context.mediaQueue = [{ ...target }];
    click(`[data-schedule-${type}-action]`, "remove");
    assert.equal(actions.length, 1);
  });
}

test("a note editor follows the requested item until the next animation frame", () => {
  const { context, actions, open, target } = menuHarness();
  const click = open(false);
  click("[data-schedule-note-action]", "edit");
  context.mediaQueue.reverse();
  context.nextFrame();
  assert.deepEqual(actions, [target]);
});

test("a removed row during click debounce clears stale selection and preserves any new selection", () => {
  const listeners = {};
  const list = {
    dataset: {}, closest: () => null, contains: () => true,
    addEventListener(name, fn) { listeners[name] = fn; },
  };
  const row = { getAttribute: () => "0" };
  const notices = [], previews = [], selections = [];
  const context = vm.createContext({
    document: { getElementById: id => id === "mediaQueueList" ? list : id === "doubleClickLive" ? { checked: true } : null },
    window: { setTimeout: callback => callback }, performance,
    mediaQueue: [{}, {}, {}], selectedQueueItems: new Set(), queueItemClickTimer: null,
    lastQueueItemClick: null, ignoreNextQueueItemClick: false, ignoreQueueItemClicksUntil: 0,
    queueIndexInRange: i => i >= 0 && i < context.mediaQueue.length,
    isQueueItemSection: () => false, SCHEDULE_DOUBLE_CLICK_WINDOW_MS: 650,
    updateQueueSelectionVisual: () => selections.push(context.selectedQueueAnchorIndex),
    onQueueItemActivate: async i => previews.push(i), showGnomeToast: msg => notices.push(msg),
  });
  install(context, view, "setSelectedQueueAnchor");
  install(context, controller, "cancelPendingQueueItemActivation", "installMediaQueueListDelegation");
  context.installMediaQueueListDelegation();
  for (const reselect of [false, true]) {
    listeners.click({ target: { closest: selector => selector.startsWith(".queue-item") ? row : null } });
    context.mediaQueue.shift();
    if (reselect) context.setSelectedQueueAnchor(0);
    context.queueItemClickTimer();
    assert.equal(context.queueItemClickTimer, null);
    assert.equal(context.lastQueueItemClick, null);
    assert.deepEqual([...context.selectedQueueItems], reselect ? [context.mediaQueue[0]] : []);
  }
  assert.deepEqual(selections, [0, -1, 0, 0]);
  assert.deepEqual(previews, []);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /removed/);

  listeners.click({ target: { closest: selector => selector.startsWith(".queue-item") ? row : null } });
  context.mediaQueue = [];
  context.setSelectedQueueAnchor(-1);
  context.queueItemClickTimer();
  assert.equal(notices.length, 2, "clearing the queue keeps its Undo toast");
  assert.equal(context.lastQueueItemClick, null);
});

test("dropping a schedule row follows the dragged item and ignores a replaced schedule", async () => {
  const listeners = {};
  const list = {
    dataset: {}, closest: () => null, contains: () => true, querySelectorAll: () => [],
    addEventListener(name, fn) { listeners[name] = fn; },
  };
  const target = { name: "dragged" };
  const moves = [];
  const context = vm.createContext({
    document: { getElementById: id => id === "mediaQueueList" ? list : null },
    mediaQueue: [target, { name: "other" }], selectedQueueItems: new Set([target]),
    isQueueItemSection: () => false, queueDragFromIndex: -1, songDragSongId: "",
    getCurrentProjectGuid: () => "project", hideQueueDropIndicator() {},
    cancelPendingQueueItemActivation() {}, updateQueueSelectionVisual() {},
    bibleVerseDragPayloadFromDataTransfer() {}, mediaLibraryItemIdFromDataTransfer() {},
    queueDropPlacementFromEvent: () => ({ insertIndex: 0 }), scheduleGroupIdForDropPlacement() {},
    reorderQueueEntriesAtInsertIndex: from => moves.push(context.mediaQueue[from]),
  });
  install(context, controller, "installMediaQueueListDelegation");
  context.installMediaQueueListDelegation();
  const row = { getAttribute: () => String(context.mediaQueue.indexOf(target)) };
  const event = {
    target: { closest: selector => selector.startsWith(".queue-item") ? row : null },
    dataTransfer: { setData() {} }, preventDefault() {}, stopPropagation() {},
  };
  listeners.dragstart(event);
  context.mediaQueue.reverse();
  await listeners.drop(event);
  assert.deepEqual(moves, [target]);
  listeners.dragstart(event);
  context.mediaQueue = [{}, {}];
  await listeners.drop(event);
  assert.equal(moves.length, 1);
});

function removalHarness(items, index) {
  const previews = [];
  const context = vm.createContext({
    mediaQueue: items, currentQueueIndex: index, selectedQueueAnchorIndex: index,
    selectedQueueItems: new Set([items[index]]), queueSelectionRangeAnchorIndex: index,
    currentMode: MEDIAPLAYER, MEDIAPLAYER, manualBoundaryPauseIndex: -1,
    previewAudioCueIndex: -1, liveAudioQueueIndex: -1, previewCueIndex: -1,
    queueIndexInRange: i => Number.isInteger(i) && i >= 0 && i < items.length,
    nextPlayableQueueIndexAfter: i => nextPlayableScheduleIndex(items, i),
    previousPlayableQueueIndexBefore: i => previousPlayableScheduleIndex(items, i),
    audiencePlaybackCoordinator: { isTransitioningItem: () => false, pendingCloseItem: () => null },
    isQueuePresentationActive: () => false, queueIndexIsLiveForDisplay: () => false,
    isQueueItemSection: item => item?.type === "section", synchronizeScheduleGroupMembership,
    showGnomeToast() {}, invalidateQueueUndoToastAfterMutation() {}, syncMediaLoopState() {},
    refreshStageNotesForLiveItem: async () => {}, renderQueue() {}, setPrePathname() {},
    nextPreviewLoadToken: () => 1, scheduleAutosaveProjectState() {}, scheduleMediaWatchSync() {},
    saveMediaFile() {}, resetPreviewSurfaceToEmptyState: () => previews.push(null),
    loadQueueItemIntoControlWindow: async item => previews.push(item.path),
  });
  install(context, controller, "isQueueItemRemovalBlocked", "removeFromQueue");
  return { context, previews };
}

for (const fallback of ["next", "previous", "none"]) {
  test(`removing the preview skips groups and unavailable cues (fallback: ${fallback})`, () => {
    const items = [{ path: "removed" }, { type: "section", id: "g" },
      { path: "missing", missing: true }, { type: "bible", unavailableTranslation: true }];
    if (fallback === "next") items.push({ path: "next" });
    if (fallback === "previous") items.unshift({ path: "previous" });
    const index = items.findIndex(item => item.path === "removed");
    const { context, previews } = removalHarness(items, index);
    context.removeFromQueue(index);
    const expected = items.findIndex(item => item.path === fallback);
    assert.equal(context.currentQueueIndex, expected);
    if (expected >= 0) assert.equal(context.selectedQueueAnchorIndex, expected);
    assert.deepEqual(previews, [expected >= 0 ? fallback : null]);
  });
}

test("a row still marked Live cannot be removed even after queue playback stops", () => {
  const item = { path: "live" };
  const { context } = removalHarness([item], 0);
  context.queueIndexIsLiveForDisplay = i => i === 0;
  assert.equal(context.isQueueItemRemovalBlocked(item), true);
  context.removeFromQueue(0);
  assert.deepEqual(context.mediaQueue, [item]);
});

test("saving with no current preview never selects the first group as a media file", () => {
  const context = vm.createContext({
    currentMode: MEDIAPLAYER, MEDIAPLAYER, STREAMPLAYER, currentQueueIndex: -1, playingMediaAudioOnly: false,
    mediaPlayerInputState: { filePaths: [] }, mediaQueue: [{ type: "section" }],
    firstPlayableQueueIndex: () => nextPlayableScheduleIndex(context.mediaQueue, -1),
    scheduleAutosaveProjectState() {}, scheduleMediaWatchSync() {},
    resetPreviewWarningState() {}, setMediaCountdownText() {},
    isActiveMediaWindow: () => true, document: { getElementById: () => null },
  });
  install(context, runtime, "saveMediaFile");
  context.saveMediaFile();
  assert.equal(context.mediaPlayerInputState.filePaths.length, 0);
  context.mediaQueue.push({ path: "clip.mp4" });
  context.currentQueueIndex = 0;
  context.saveMediaFile();
  assert.equal(context.mediaPlayerInputState.filePaths[0], "clip.mp4");
});

test("a save while the stream form is detached leaves its URL alone", () => {
  const context = vm.createContext({
    currentMode: STREAMPLAYER, MEDIAPLAYER, STREAMPLAYER, currentQueueIndex: 0,
    mediaPlayerInputState: { filePaths: [] }, mediaQueue: [{ path: "clip.mp4" }],
    mediaFile: "https://example.org/stream", playingMediaAudioOnly: false,
    scheduleAutosaveProjectState() {}, scheduleMediaWatchSync() {},
    resetPreviewWarningState() {}, setMediaCountdownText() {},
    isActiveMediaWindow: () => false, document: { getElementById: () => null },
  });
  install(context, runtime, "saveMediaFile");
  context.saveMediaFile();
  assert.equal(context.mediaFile, "https://example.org/stream");
  assert.equal(context.mediaPlayerInputState.filePaths.length, 0);
});

for (const live of [true, false]) {
  test(`a reordered Scripture edit checks the current live item (editing ${live ? "live" : "cue"})`, async () => {
    const target = { name: "original" };
    const lookup = Promise.withResolvers();
    const context = vm.createContext({
      mediaQueue: [target, {}], currentQueueIndex: live ? 0 : 1, previewCueIndex: live ? -1 : 0,
      bibleUiEnabled: true, biblePurgeGeneration: 0,
      isQueueItemBible: () => true, isQueuePlaying: true, isActiveMediaWindow: () => true,
      activeMediaWindowContentType: "bible", currentBibleQueueEntry: () => lookup.promise,
      bibleEntryMatchesQueueItem: async () => true, normalizeItemSlideTransitionOverride() {},
      renderQueue() {},
    });
    install(context, bible, "canScheduleBibleVersion", "currentBibleEditorTargetIndex",
      "syncBibleDesignerStateToPreviewedQueueItem");
    const pending = context.syncBibleDesignerStateToPreviewedQueueItem();
    context.mediaQueue.reverse();
    context.currentQueueIndex = live ? 1 : 0;
    if (!live) context.previewCueIndex = 1;
    lookup.resolve({ name: "edited", bible: {} });
    assert.equal(await pending, !live);
    assert.equal(target.name, live ? "original" : "edited");
  });
}
