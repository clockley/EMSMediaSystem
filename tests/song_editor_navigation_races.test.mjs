import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createLatestRequestGate } from "../src/shared/async-operation-ownership.mjs";
import { orderedDeckPages } from "../src/shared/app-slide-utils.mjs";

const [schedule, shell, songs] = await Promise.all(
  ["app-schedule-controller", "app-workspace-shell", "app-song-slides-workspace"].map(
    (name) => readFile(new URL(`../src/control-window/${name}.mjs`, import.meta.url), "utf8"),
  ),
);

function functionSource(source, name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}`, "m"));
  assert.ok(match, `missing ${name}`);
  return match[0];
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function scheduleHarness() {
  const elements = new Map();
  const opens = [];
  const loads = [];
  const errors = [];
  const context = vm.createContext({
    mediaQueue: [{ type: "song", id: "a" }, { type: "song", id: "b" }],
    selectedQueueAnchorIndex: -1,
    previewLoadToken: 0,
    currentWorkspaceSong: null,
    currentWorkspaceSongDeck: null,
    document: {
      getElementById: (id) => elements.get(id),
      createElement: () => ({
        listeners: {},
        setAttribute(name) { if (name === "hidden") this.hidden = true; },
        addEventListener(name, handler) { this.listeners[name] = handler; },
      }),
      body: { dataset: {}, appendChild: (element) => elements.set(element.id, element) },
      addEventListener() {},
    },
    window: { addEventListener() {} },
    console: { error: (...args) => errors.push(args) },
    showGnomeToast: (message) => errors.push(message),
    isCurrentPreviewLoad: (token) => token === context.previewLoadToken,
    loadQueueItemIntoPreviewCue(index) {
      context.selectedQueueAnchorIndex = index;
      context.previewLoadToken += 1;
      const load = deferred();
      loads.push(load);
      return load.promise;
    },
    openSongEditor: async (song) => { opens.push(song); },
  });
  vm.runInContext([
    functionSource(schedule, "hideScheduleSongContextMenu"),
    functionSource(schedule, "ensureScheduleSongContextMenu"),
  ].join("\n"), context);
  const menu = context.ensureScheduleSongContextMenu();
  return {
    context, opens, loads, errors,
    edit(index) {
      menu._queueItem = context.mediaQueue[index];
      menu.listeners.click({
        stopPropagation() {},
        target: { closest: () => ({ getAttribute: () => "edit" }) },
      });
    },
    complete(index, song = { id: "loaded" }) {
      context.currentWorkspaceSong = { id: "fallback" };
      context.currentWorkspaceSongDeck = song;
      loads[index].resolve();
      return flush();
    },
  };
}

test("schedule Edit opens the loaded snapshot, including after a reorder", async () => {
  const h = scheduleHarness();
  h.edit(0);
  h.context.mediaQueue.reverse();
  h.context.selectedQueueAnchorIndex = 1;
  const snapshot = { id: "a", title: "Scheduled snapshot" };
  await h.complete(0, snapshot);
  assert.deepEqual(h.opens, [snapshot]);
  assert.deepEqual(h.errors, []);
});

test("an older schedule Edit cannot open the newer preview's song", async () => {
  const h = scheduleHarness();
  h.edit(0);
  h.edit(1);
  const newer = { id: "b" };
  await h.complete(1, newer);
  h.loads[0].resolve();
  await flush();
  assert.deepEqual(h.opens, [newer]);
});

for (const change of ["token", "selection", "removal", "replacement"]) {
  test(`schedule Edit ignores a stale ${change}`, async () => {
    const h = scheduleHarness();
    h.edit(0);
    if (change === "token") h.context.previewLoadToken += 1;
    if (change === "selection") h.context.selectedQueueAnchorIndex = 1;
    if (change === "removal") h.context.mediaQueue.splice(0, 1);
    if (change === "replacement") h.context.mediaQueue[0] = { ...h.context.mediaQueue[0] };
    await h.complete(0);
    assert.deepEqual(h.opens, []);
  });
}

test("schedule Edit does not turn an empty workspace into a new song", async () => {
  const h = scheduleHarness();
  h.edit(0);
  h.loads[0].resolve();
  await flush();
  assert.deepEqual(h.opens, []);
});

test("schedule Edit reports current failures but ignores superseded failures", async () => {
  const h = scheduleHarness();
  h.edit(0);
  h.edit(1);
  h.loads[0].reject(new Error("stale"));
  await flush();
  assert.deepEqual(h.errors, []);
  h.loads[1].reject(new Error("current"));
  await flush();
  assert.equal(h.errors.length, 2);
  assert.equal(h.errors[1], "Failed to open song editor");
});

function navigationHarness() {
  const lookup = deferred();
  const elements = new Map(
    ["songEditorDrawer", "songsWorkspace", "bibleWorkspace", "slidesWorkspace"].map(
      (id) => [id, { hidden: true, setAttribute() { this.hidden = true; } }],
    ),
  );
  const context = vm.createContext({
    document: { getElementById: (id) => elements.get(id) },
    structuredClone,
    songLyricsEditor: null,
    songLyricsEditorOriginal: null,
    songLyricsEditorQueueItem: null,
    currentWorkspaceSong: null,
    currentWorkspaceSongDeck: null,
    currentSongRenderState: {},
    currentSongSectionId: null,
    currentSongSequenceEntryId: null,
    currentSongSlideId: null,
    currentSongQueueItem: null,
    mediaQueue: [],
    previewLoadToken: 7,
    songEditorOpenGate: createLatestRequestGate(),
    songEditorSaveGate: createLatestRequestGate(),
    songLibraryIntentGate: createLatestRequestGate(),
    songWorkspaceLoadGate: createLatestRequestGate(),
    checkIfSongInLibrary: () => lookup.promise,
    parseSongQueuePath: () => null,
    bibleUiEnabled: true,
    isPptxPreviewVisible: () => false,
    NAVIGATION_STATES: { MEDIA: "media", BIBLE: "bible", SONGS: "songs", SLIDES: "slides" },
    navigationState: { state: "songs", transition(state) { this.state = state; } },
    PREVIEW_SURFACE_BIBLE: "bible",
    PREVIEW_SURFACE_SLIDES: "slides",
  });
  for (const name of [
    "markSongEditorChanged", "restoreSongWorkspaceView", "closeSongSlidesOverview", "hideMediaLibraryWorkspace",
    "showMediaLibraryWorkspace", "syncPreviewStackSurface", "setBibleStyleEditorVisible",
    "setMediaCountdownOverlayVisible", "setMediaCountdownText", "setPreviewStackSurface",
    "syncLowerThirdFeatureAvailability", "installBibleWorkspaceEventGuards", "reportVisibleBibleWorkspaceUsage",
    "installSlidesWorkspaceEventGuards", "bindDeckPagesResize", "pauseInactivePreviewBehindWorkspace",
  ]) context[name] = () => {};
  vm.runInContext([
    ...["openSongEditor", "closeSongEditor"].map((name) => functionSource(songs, name)),
    ...["hideSongsWorkspace", "hideBibleWorkspace", "hideSlidesWorkspace",
      "showMediaWorkspace", "showBibleWorkspace", "showSlidesWorkspace"].map(
      (name) => functionSource(shell, name),
    ),
  ].join("\n"), context);
  return { context, elements, lookup };
}

test("returning from Songs to Media restores the open slide selector before browsing the library", () => {
  const { context, elements } = navigationHarness();
  let libraryVisible = false;
  context.isPptxPreviewVisible = () => true;
  context.showMediaLibraryWorkspace = () => { libraryVisible = true; };
  context.hideMediaLibraryWorkspace = () => { libraryVisible = false; };
  elements.get("songsWorkspace").hidden = false;

  context.showMediaWorkspace();
  assert.equal(elements.get("songsWorkspace").hidden, true);
  assert.equal(libraryVisible, false);
  assert.equal(context.navigationState.state, "media");

  context.showMediaWorkspace();
  assert.equal(libraryVisible, true);
});

for (const destination of ["Media", "Bible", "Slides"]) {
  for (const visible of [false, true]) {
    test(`${destination} navigation cancels a pending editor open with Songs ${visible ? "visible" : "hidden"}`, async () => {
      const { context, elements, lookup } = navigationHarness();
      elements.get("songsWorkspace").hidden = !visible;
      const pending = context.openSongEditor({ id: "a" });
      context[`show${destination}Workspace`]();
      lookup.resolve(true);
      assert.equal(await pending, false);
      assert.equal(elements.get("songEditorDrawer").hidden, true);
      assert.equal(elements.get("songsWorkspace").hidden, true);
      assert.equal(context.navigationState.state, destination.toLowerCase());
      assert.equal(context.previewLoadToken, 7, "navigation must not invalidate an active playback load");
    });
  }
}

test("choosing song background files updates the preview and saved path, and cancel preserves both", async () => {
  const { queueEntryFromSong, resolvedSongPresentation, songDefaultRenderFromRender,
    songRenderStateFromDefaultRender } = await import("../src/shared/app-song-utils.mjs");
  const { queueBasename } = await import("../src/shared/app-media-utils.mjs");
  const { songAstToDeck, deckDefaultRender } = await import("../src/shared/app-slide-utils.mjs");
  const song = { id: "test-song", title: "Song", sections: [
    { id: "verse", kind: "verse", blocks: [{ type: "lyricLine", primary: { segments: [{ type: "text", text: "Verse" }] } }] },
  ] };
  const elements = new Map();
  let dialogResult;
  let preview;
  const context = vm.createContext({
    songBackgroundPickerGate: createLatestRequestGate(),
    currentWorkspaceSong: song,
    currentSongRenderState: { backgroundLibraryItemId: "previous" },
    queueBasename,
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, new EventTarget());
      return elements.get(id);
    } },
    invoke: async channel => {
      assert.equal(channel, "show-song-background-dialog");
      return dialogResult;
    },
    setCurrentSongRenderState(render) { context.currentSongRenderState = render; },
    markSongEditorChanged() {},
    syncCurrentWorkspaceSongDefaultRender() {
      song.defaultRender = songDefaultRenderFromRender(context.currentSongRenderState);
    },
    syncSongEditorWorkspaceStyles() {
      preview = resolvedSongPresentation(queueEntryFromSong({ song, render: context.currentSongRenderState })).message;
    },
    syncActiveScheduledSongPresentation: async () => {},
  });
  const start = shell.indexOf("  function applySongBackground(");
  const end = shell.indexOf("  const syncSongEditorRenderChange", start);
  vm.runInContext(functionSource(songs, "syncSongBackgroundLabel") + "\n" + shell.slice(start, end), context);
  const choose = elements.get("songEditorChooseBackgroundBtn");
  for (const [filename, field] of [["Morning sky.jpg", "backgroundImage"], ["Moving sky.mp4", "backgroundVideo"]]) {
    const filePath = "/media/" + filename;
    dialogResult = { canceled: false, filePath };
    choose.dispatchEvent(new Event("click"));
    await flush();
    assert.equal(preview.backgroundPath, filePath);
    assert.ok(preview[field]);
    assert.equal(elements.get("songEditorBackgroundLabel").textContent, filename);
    assert.equal(elements.get("songEditorBackgroundLabel").title, filePath);
    assert.equal(context.currentSongRenderState.backgroundLibraryItemId, undefined);
    assert.equal(songRenderStateFromDefaultRender(song.defaultRender).backgroundPath, filePath);
    assert.equal(deckDefaultRender(songAstToDeck(song)).backgroundPath, filePath);
    dialogResult = { canceled: true, filePath: "" };
    choose.dispatchEvent(new Event("click"));
    await flush();
    assert.equal(context.currentSongRenderState.backgroundPath, filePath);
    assert.equal(elements.get("songEditorBackgroundLabel").textContent, filename);
  }
  elements.get("songEditorClearBackgroundBtn").dispatchEvent(new Event("click"));
  assert.equal(preview.backgroundPath, "");
  assert.equal(song.defaultRender.background.path, "");
});

test("a native deck thumbnail never takes live, and updates live output only when this deck is live", async () => {
  let row;
  let cuedPage;
  const liveSyncs = [];
  const deckItem = { id: "deck-item", type: "deck" };
  const otherItem = { id: "other-item", type: "song" };
  const host = { appendChild(element) { row = element; } };
  let isLive = false;
  const context = vm.createContext({
    currentDeck: { id: "deck-1", pages: [{ id: "second" }] },
    currentDeckPageId: "first",
    orderedDeckPages,
    selectedSlideObjectIds: new Set(),
    editingSlideTextObjectId: null,
    slideInspectorTabManual: false,
    slideObjectMediaGate: createLatestRequestGate(),
    ensureSlideContextMenu: () => ({ open() {} }),
    activeSlideTextObjectId: null,
    currentSongQueueItem: deckItem,
    mediaQueue: [deckItem, otherItem],
    currentQueueIndex: 0,
    songShowNowModeActive: false,
    songShowNowSourceId: null,
    currentWorkspaceSong: { id: "deck-1" },
    document: {
      getElementById: () => host,
      createElement: () => {
        const listeners = {};
        return {
          dataset: {},
          style: {},
          setAttribute() {},
          appendChild() {},
          addEventListener(name, handler) { listeners[name] = handler; },
          dispatch(name) { listeners[name]?.({ detail: 1, preventDefault() {}, stopPropagation() {} }); },
        };
      },
    },
    hasLiveAudienceTextPresentation: (kind) => isLive && kind === "song",
    isQueueItemSong: () => true,
    commitSlideUndoTransaction() {},
    renderSlideEditorState() {},
    renderDeckPageThumbnail() {},
    syncCurrentDeckQueueItemSnapshot() {
      cuedPage = context.currentDeckPageId;
      return context.currentSongQueueItem;
    },
    syncActiveScheduledSongPresentation: async () => {
      liveSyncs.push(context.currentDeckPageId);
      return true;
    },
    recoverOutputHoldsToDeckPage() {
      assert.fail("thumbnail double-click must not take the deck live");
    },
  });
  vm.runInContext(
    [
      "isCurrentWorkspaceSongShownNow",
      "isCurrentWorkspaceSongLive",
      "selectDeckPage",
      "syncActiveDeckPresentation",
      "renderDeckPageStrip",
    ].map((name) => functionSource(songs, name)).join("\n"),
    context,
  );
  context.renderDeckPageStrip();

  // Not live: click and dblclick only cue the page without syncing live output.
  row.dispatch("click");
  row.dispatch("dblclick");
  await flush();
  assert.equal(cuedPage, "second");
  assert.deepEqual(liveSyncs, []);

  // Another item is live: clicking a cued deck thumbnail must not send live output.
  isLive = true;
  context.currentQueueIndex = 1;
  context.currentDeckPageId = "first";
  row.dispatch("click");
  await flush();
  assert.equal(cuedPage, "second");
  assert.deepEqual(liveSyncs, []);

  // Opening another page's menu must not cue or present it.
  context.currentQueueIndex = 0;
  context.currentDeckPageId = "first";
  row.dispatch("contextmenu");
  await flush();
  assert.equal(context.currentDeckPageId, "first");
  assert.deepEqual(liveSyncs, []);

  // This deck is live: clicking a thumbnail updates the audience slide.
  row.dispatch("click");
  await flush();
  assert.deepEqual(liveSyncs, ["second"]);
});

test("selecting a song thumbnail previews without taking live, and syncs live only when this song is live", async () => {
  const section = { id: "chorus" };
  const slide = { sectionId: section.id, sequenceEntryId: "repeat", slideId: "chorus-repeat" };
  const scheduledSong = { id: "song-item", type: "song" };
  const otherSong = { id: "other-song", type: "song" };
  const previews = [];
  const liveSyncs = [];
  let audienceSongLive = false;
  const context = vm.createContext({
    createSongSlidesOverviewController: (options) => options,
    currentWorkspaceSong: { id: "song-1", sections: [section] },
    currentSongQueueItem: null,
    mediaQueue: [scheduledSong, otherSong],
    currentQueueIndex: -1,
    songShowNowModeActive: false,
    songShowNowSourceId: null,
    currentSongSectionId: null,
    currentSongSlideId: null,
    currentSongSequenceEntryId: null,
    currentSongEnabledSections: () => [section],
    currentResolvedSongPresentation: () => ({ resolvedPresentation: { slides: [slide] } }),
    renderSongSectionPreview: async () => previews.push(context.currentSongSlideId),
    setSongLowerThirdCue() {},
    syncCurrentSongQueueItemSection() {},
    saveMediaFile() {},
    updateSongArrangementSelection() {},
    updateSongNavButtonsState() {},
    hasLiveAudienceTextPresentation: (kind) => audienceSongLive && kind === "song",
    isQueueItemSong: () => true,
    syncActiveScheduledSongPresentation: async () => {
      liveSyncs.push(context.currentSongSlideId);
      return true;
    },
  });
  const overview = songs.slice(songs.indexOf("const songSlidesOverview ="), songs.indexOf("function openSongSlidesOverview("));
  vm.runInContext(
    [
      functionSource(songs, "isCurrentWorkspaceSongShownNow"),
      functionSource(songs, "isCurrentWorkspaceSongLive"),
      functionSource(songs, "selectSongSection"),
      overview,
    ].join("\n"),
    context,
  );
  const selectTile = () => vm.runInContext("songSlidesOverview", context).onSelectSlide(slide);

  // 1. Not presenting: previews exact slide without publishing live.
  selectTile();
  await flush();
  assert.deepEqual(previews, [slide.slideId]);
  assert.equal(context.currentSongSequenceEntryId, slide.sequenceEntryId);
  assert.deepEqual(liveSyncs, []);

  // 2. Different song is live in queue: previewing a cued song does not overwrite live output.
  audienceSongLive = true;
  context.currentQueueIndex = 1;
  context.currentSongQueueItem = scheduledSong;
  selectTile();
  await flush();
  assert.deepEqual(liveSyncs, []);

  // 3. Same song is live in queue: clicking a thumbnail changes the live audience slide.
  context.currentQueueIndex = 0;
  selectTile();
  await flush();
  assert.deepEqual(liveSyncs, [slide.slideId]);

  // 4. Shown via Show Now (not in queue): clicking a thumbnail changes the live audience slide.
  context.currentQueueIndex = -1;
  context.currentSongQueueItem = null;
  context.songShowNowModeActive = true;
  context.songShowNowSourceId = "song-1";
  selectTile();
  await flush();
  assert.deepEqual(liveSyncs, [slide.slideId, slide.slideId]);
});

test("an older live deck page cannot publish after a newer page finishes loading fonts", async () => {
  const item = { page: "A" };
  const fonts = [];
  const sent = [];
  const context = vm.createContext({
    mediaQueue: [item], currentQueueIndex: 0, songLyricsEditor: null,
    songOutputRevision: 0,
    isCurrentWorkspaceSongLive: () => true,
    syncCurrentDeckQueueItemSnapshot: () => item,
    hasLiveAudienceTextPresentation: () => true,
    isQueueItemSong: () => true,
    audiencePlaybackCoordinator: {
      activePlaybackId: () => "same-playback",
      matchesActivePlayback: () => true,
    },
    songItemForAudienceResolution: source => ({ ...source }),
    waitForTextFonts() {
      const load = deferred();
      fonts.push(load);
      return load.promise;
    },
    resolvedSongPresentation: source => ({ message: { page: source.page } }),
    slideTransitionPayloadForQueueItem: () => null,
    sendAudienceTextMessage: (_, message) => sent.push(message.page),
  });
  vm.runInContext(["syncActiveDeckPresentation", "syncActiveScheduledSongPresentation", "sendSongTextToOutput"]
    .map(name => functionSource(songs, name)).join("\n"), context);
  const first = context.syncActiveDeckPresentation();
  item.page = "B";
  const second = context.syncActiveDeckPresentation();
  fonts[1].resolve();
  assert.equal(await second, true);
  fonts[0].resolve();
  assert.equal(await first, false);
  assert.deepEqual(sent, ["B"]);
});
