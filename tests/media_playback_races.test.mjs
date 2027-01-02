import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";

import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";
import { activateAudiencePlayback, activateAudienceSlipstream } from "../src/shared/audience-playback-activation.mjs";
import { createLatestRequestGate } from "../src/shared/async-operation-ownership.mjs";
import { createMediaWatchIdentityRegistry } from "../src/shared/media-watch-identity.mjs";
import { createScripturePresentationMachine, scriptureCursorForSlide, resolveScriptureSlideForCursor } from "../src/shared/scripture-presentation-state.mjs";

const mediaSources = await readFile(new URL("../src/control-window/app-media-sources.mjs", import.meta.url), "utf8");
const [runtimeSource, playbackSource, mediaLoopSource, scheduleSource, songSource, bibleSource] = await Promise.all([
  readFile(new URL("../src/control-window/app-media-runtime.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-presentation-playback.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-media-loop.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url), "utf8"),
]);

function functionSource(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not find ${startMarker}`);
  return source.slice(start, end);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test("preview time survives a closed output and ignores replies from an older playback", async () => {
  const context = vm.createContext({
    liveMediaWindowEpoch: 1, targetTime: 12,
    invoke: async () => { throw new Error("window closed"); },
  });
  vm.runInContext(functionSource(runtimeSource, "async function syncPreviewTimeFromMediaWindow(",
    "async function pauseMedia("), context);
  await context.syncPreviewTimeFromMediaWindow();
  assert.equal(context.targetTime, 12);
  const stale = deferred();
  context.invoke = () => stale.promise;
  const pending = context.syncPreviewTimeFromMediaWindow();
  context.liveMediaWindowEpoch++;
  context.invoke = async () => 27;
  await context.syncPreviewTimeFromMediaWindow();
  stale.resolve(40);
  await pending;
  assert.equal(context.targetTime, 27);
});

test("media watch notifications follow a cue through reorder and reject another project", () => {
  const registry = createMediaWatchIdentityRegistry();
  const first = { path: "/media/shared.mp4" };
  const second = { path: "/media/shared.mp4" };
  const firstId = registry.idFor(first);
  const secondId = registry.idFor(second);
  assert.notEqual(firstId, secondId);

  const reordered = [second, first];
  assert.equal(registry.matches(reordered[1], firstId), true);
  assert.equal(registry.matches(reordered[0], firstId), false);
  assert.equal(registry.matches({ path: first.path }, firstId), false);
  assert.equal(registry.idFor(first), firstId);
});

test("a delayed file change marks the original cue after two copies trade places", () => {
  const registry = createMediaWatchIdentityRegistry();
  const first = { path: "/media/shared.mp4", liveSource: { mode: "linked", originalPath: "/media/shared.mp4" } };
  const second = { path: first.path, liveSource: { mode: "linked", originalPath: first.path } };
  const firstId = registry.idFor(first);
  registry.idFor(second);
  const queue = [second, first];
  const context = {
    mediaQueue: queue,
    mediaWatchIdentity: registry,
    latestPreflightByItem: new WeakMap(),
    selectedQueueAnchorIndex: -1,
    mediaUpdatePayloadQueueItemIds: (payload) => new Set(payload.queueItemIds),
    normalizeMediaPathForCompare: (path) => path,
    queueItemLiveSource: (item) => item.liveSource,
    queueItemCanKeepOldMediaVersion: () => false,
    mediaUpdateWarningFingerprint: () => "",
    shouldPreserveReadyMediaUpdate: () => false,
    pendingMediaUpdateMatches: () => false,
    applyMediaUpdateMissingFlag: () => false,
    queueIndexInRange: () => false,
    setSharedRendererState() {},
    renderQueue() {},
    showGnomeToast() {},
    scheduleAutosaveProjectState() {},
    Date,
  };
  const code = functionSource(mediaLoopSource, "function markQueueItemMediaUpdate(", "async function approvePendingMediaUpdate(");
  const markQueueItemMediaUpdate = vm.runInNewContext(`${code}\nmarkQueueItemMediaUpdate`, context);
  markQueueItemMediaUpdate({
    originalPath: first.path,
    queueItemIds: [firstId],
    fileHash: "changed",
    status: "ready",
  });

  assert.equal(second.pendingMediaUpdate, undefined);
  assert.equal(first.pendingMediaUpdate?.fileHash, "changed");
});

test("a media-library drop cannot finish in a project opened during lookup", async () => {
  const lookup = deferred();
  const added = [];
  let drop;
  const context = {
    mediaQueue: [],
    getCurrentProjectGuid: () => context.currentProjectGuid,
    currentProjectGuid: "project-one",
    queueDragFromIndex: -1,
    songDragSongId: "",
    list: {},
    scheduleDropRoot: {
      addEventListener: (_eventName, callback) => { drop = callback; },
    },
    bibleVerseDragPayloadFromDataTransfer: () => null,
    mediaLibraryItemIdFromDataTransfer: () => "library-item",
    queueDropPlacementFromEvent: () => ({ insertIndex: 0 }),
    hideQueueDropIndicator() {},
    resolveMediaLibraryDragItem: () => lookup.promise,
    applyDroppedMediaPaths: (...args) => added.push(args),
    showGnomeToast() {},
    console,
  };
  const start = scheduleSource.indexOf('scheduleDropRoot.addEventListener("drop", async (e) => {');
  const end = scheduleSource.indexOf("\n  });\n}", start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(scheduleSource.slice(start, end + "\n  });".length), context);

  const pendingDrop = drop({
    dataTransfer: {},
    preventDefault() {},
    stopPropagation() {},
  });
  context.currentProjectGuid = "project-two";
  context.mediaQueue = [];
  lookup.resolve({ localPath: "/media/clip.mp4", availability: "available" });
  await pendingDrop;
  assert.deepEqual(added, []);
});

function audioHarness({ fileBacked, resolvePath, play }) {
  const item = { path: "/media/clip.mp3" };
  const patches = [];
  const sends = [];
  const audio = {
    src: "file:///media/clip.mp3",
    pause() {},
    removeAttribute() {},
    load() {},
    play,
  };
  const context = {
    document: { getElementById: () => null },
    audioOnlyFile: false,
    currentQueueIndex: 0,
    liveStartToken: 0,
    mediaFile: item.path,
    mediaQueue: [item],
    video: { src: "", volume: 1, pause() {} },
    console: { error() {} },
    resolveQueuePresentationVideo() {},
    hidePptxPreview() {},
    nextLiveStartToken() { return ++context.liveStartToken; },
    ensureLiveAudioElement: () => audio,
    isFileBackedMediaPath: () => fileBacked,
    resolveQueueItemMediaPath: resolvePath,
    setSharedRendererState(patch) { Object.assign(context, patch); patches.push(patch); },
    removeFileProtocol: (value) => value,
    pathToMediaUrl: () => "file:///media/clip.mp3",
    queueItemMediaCacheBust: () => "",
    queueItemCueStartTime: () => 0,
    syncMediaLoopState() {},
    send: (...args) => sends.push(args),
    addFilenameToTitlebar() {},
    syncPreviewAudioTrackState() {},
    syncPreviewMediaAfterPresentationStateChange() {},
    updateDynUI() {},
    normalizeMediaPathForCompare: (value) => value,
    waitForLoadedMetadata: async () => {},
    consumePendingCueVolume() {},
    loopTargetEnabled: () => false,
    liveLoopTarget: () => null,
    refreshLiveAudioControls() {},
    updateTimestamp() {},
  };
  const code = functionSource(runtimeSource, "async function playAudioOnlyLocally(", "async function createMediaWindow(");
  const start = vm.runInNewContext(`${code}\nplayAudioOnlyLocally`, context);
  return { audio, context, item, patches, sends, start };
}

test("a superseded audio path resolution cannot replace the new cue", async () => {
  const path = deferred();
  const harness = audioHarness({
    fileBacked: true,
    resolvePath: () => path.promise,
    play: async () => {},
  });
  const oldStart = harness.start();
  harness.context.liveStartToken += 1;
  harness.context.mediaQueue.push({ path: "/media/new.mp3" });
  harness.context.currentQueueIndex = 1;
  path.resolve(harness.item.path);

  assert.equal(await oldStart, false);
  assert.deepEqual(harness.patches, []);
  assert.equal(harness.audio.src, "file:///media/clip.mp3");
});

test("a rejected local audio play reports failure and clears live state", async () => {
  const harness = audioHarness({
    fileBacked: false,
    resolvePath: async () => "/media/clip.mp3",
    play: async () => { throw new Error("autoplay blocked"); },
  });
  assert.equal(await harness.start(), false);
  assert.equal(harness.context.playingMediaAudioOnly, false);
  assert.equal(harness.context.isPlaying, false);
  assert.equal(harness.context.liveAudioQueueIndex, -1);
  assert.deepEqual(harness.sends.at(-1), ["localMediaState", 0, "stop"]);
});

for (const scenario of ["failed", "updated", "loading"]) {
  test(`a reused ${scenario} audio element waits for the selected file revision before playing`, async () => {
    const metadata = deferred();
    const played = [];
    const { audio, context, start } = audioHarness({
      fileBacked: false,
      play: async () => { played.push(audio.src); },
    });
    const url = "file:///media/clip.wav?v=current";
    audio.src = scenario === "updated" ? "file:///media/clip.wav?v=previous" : url;
    audio.error = scenario === "failed" ? { code: 4 } : null;
    context.pathToMediaUrl = () => url;
    context.normalizeMediaPathForCompare = source => source.split("?")[0];
    context.waitForLoadedMetadata = () => metadata.promise;
    const taking = start();
    assert.equal(audio.src, url);
    assert.deepEqual(played, []);
    metadata.resolve();
    assert.equal(await taking, true);
    assert.deepEqual(played, [url]);
  });
}

test("cancelling a take during metadata loading cannot play even if the same cue stays selected", async () => {
  const metadata = deferred();
  let owns = true;
  const { context, start } = audioHarness({ fileBacked: false, play: assert.fail });
  context.waitForLoadedMetadata = () => metadata.promise;
  const taking = start(0, () => owns);
  owns = false;
  metadata.resolve();
  assert.equal(await taking, false);
});

test("a delayed ended event cannot stop a replacement or advance after Stop", async () => {
  const code = functionSource(runtimeSource, "async function endLiveAudioPresentation(", "async function playAudioOnlyLocally(");
  const liveAudio = { ended: false };
  const context = { liveAudio, playingMediaAudioOnly: true, setSharedRendererState: assert.fail };
  const ended = vm.runInNewContext(`${code}\nendLiveAudioPresentation`, context);
  await ended({ target: liveAudio });
  liveAudio.ended = true;
  await ended({ target: { ended: true } });
  context.playingMediaAudioOnly = false;
  await ended({ target: liveAudio });
});

test("an obsolete queue start failure leaves a newer take's state alone", async () => {
  const loading = deferred();
  const item = { path: "/media/old.mp4" };
  const token = { item };
  const patches = [];
  let owns = true;
  const context = {
    mediaQueue: [item],
    currentQueueIndex: 0,
    video: null,
    performance: { now: () => 1 },
    console: { error() {} },
    audiencePlaybackCoordinator: {
      owns: () => owns,
      indexOf: () => 0,
    },
    nextPreviewLoadToken() {},
    resolveQueuePresentationVideo() {},
    setSharedRendererState: (patch) => patches.push(patch),
    isScheduleItemCurrentlyPlayable: () => true,
    queueItemNeedsPendingUpdateApproval: () => false,
    isQueueItemAudio: () => false,
    isNetworkStreamSource: () => false,
    clearLowerThirdForUnsupportedMediaSource: () => loading.promise,
  };
  const code = functionSource(playbackSource, "async function playCurrentQueueItem(", "async function advanceQueueAfterMediaWindowClosed(");
  const playCurrentQueueItem = vm.runInNewContext(`${code}\nplayCurrentQueueItem`, context);
  const oldStart = playCurrentQueueItem({ transitionToken: token });
  const beforeSupersession = patches.length;
  owns = false;
  loading.reject(new Error("old file failed"));

  assert.equal(await oldStart, false);
  assert.equal(patches.length, beforeSupersession);
});

test("preview clicks during startup leave the live item alone and cue only the latest selection", async () => {
  const renderer = await readFile(new URL("../src/control-window/app-queue-playback.mjs", import.meta.url), "utf8");
  const preview = functionSource(renderer, "async function onQueueItemActivate(", "function revealSchedulePreviewForLibraryPath(");
  for (const output of ["pptx", "lower-third", "cancel", "replace", "remove", "stop"]) {
    const coordinator = new PlaybackTransitionCoordinator();
    const live = { type: output === "pptx" ? "pptx" : "bible" };
    const first = { path: "first.mp4" };
    const latest = { path: "latest.mp4" };
    const queue = [live, first, latest];
    const cues = [];
    let started = false;
    const state = vm.createContext({
      audiencePlaybackCoordinator: coordinator, mediaQueue: queue, currentQueueIndex: 0,
      isActiveMediaWindow: () => started && output !== "lower-third",
      isLocalAppWindowPresentationActive: () => false, isQueuePresentationActive: () => started,
      isAudienceLogoHoldActive: () => false, isAnyAudienceHoldActive: () => false,
      setSelectedQueueAnchor() {}, hideMediaLibraryWorkspaceForSchedulePreview() {},
      syncPreviewStackSurface() {}, beginSchedulePreviewChange() {},
      loadQueueItemIntoPreviewCue: async index => cues.push(queue[index]),
      loadQueueItemIntoControlWindow: assert.fail,
    });
    vm.runInContext(preview, state);
    const token = coordinator.begin(live);
    const attempts = [state.onQueueItemActivate(1), state.onQueueItemActivate(2)];
    await Promise.resolve();
    assert.deepEqual(cues, []);
    assert.equal(state.currentQueueIndex, 0);
    queue.splice(1, 2, latest, first);
    if (output === "remove") queue.splice(1, 1);
    if (output === "cancel") coordinator.cancel();
    else if (output === "replace") coordinator.begin(first);
    else {
      started = true;
      coordinator.complete(token);
      if (output === "stop") coordinator.cancel();
    }
    await Promise.all(attempts);
    assert.deepEqual(cues, ["pptx", "lower-third"].includes(output) ? [latest] : [], output);
    assert.equal(state.currentQueueIndex, 0);
  }
});

function showNowHarness() {
  const coordinator = new PlaybackTransitionCoordinator();
  coordinator.activatePlayback("original");
  const fonts = deferred();
  const output = [];
  const entry = id => ({ path: "song://" + id, songSnapshot: { id }, render: {}, sequence: {} });
  const state = vm.createContext({
    audiencePlaybackCoordinator: coordinator,
    activateAudienceSlipstream: (invoke, payload, options) =>
      activateAudienceSlipstream(invoke, payload, { ...options, coordinator }),
    currentWorkspaceSong: { id: "first" }, currentWorkspaceSongDeck: null,
    currentSongRenderState: {}, currentSongSectionId: null, currentSongSequenceEntryId: null,
    currentSongSlideId: null, songEditorRevision: 0, currentDeck: { id: "deck" },
    currentSongQueueItem: null, selectedBiblePreviewOutputSize: () => null, resolvedThemeForItem: () => null,
    songOutputRevision: 0, songLyricsEditor: null, mediaQueue: [],
    currentDeckPageId: "first", deckEditRevision: 1,
    buildSongQueueEntryFromDeck: ({ deck }) => entry(deck.id),
    buildDeckQueueEntry: () => entry(state.currentDeckPageId),
    normalizeSlideDeck: deck => deck, mergeSongRenderState: () => ({}), DEFAULT_SONG_RENDER: {},
    hasAudienceOutputSelected: () => true, isActiveMediaWindow: () => state.isActiveMediaWindowCache,
    isActiveMediaWindowCache: true, activeMediaWindowContentType: "video",
    currentQueueIndex: 2, isQueuePlaying: true, isPlaying: true, userStopPresentationPending: false,
    songItemForAudienceResolution: item => item,
    waitForTextFonts: () => { state.waitForTextFonts = async () => {}; return fonts.promise; },
    resolvedSongPresentation: item => ({ message: { id: item.songSnapshot.id } }),
    slideTransitionPayloadForQueueItem: () => null, audienceTextMessageForSend: (_, message) => message,
    async invoke(channel, payload) {
      output.push([channel, payload.textPayload.id]);
      return state.isActiveMediaWindowCache;
    },
    createMediaWindow: async ({ textItem }) => { output.push(["create", textItem.path]); return true; },
    sendAudienceTextMessage: (_, message) => output.push(["send", message.id]),
    setSharedRendererState: patch => Object.assign(state, patch),
    markSongShowNowPresentation() {}, updateDynUI() {}, renderQueue() {}, syncStreamRendererPreviewCapture() {},
    showGnomeToast: assert.fail, console,
  });
  for (const [start, end] of [
    ["function currentSongPresentationItem(", "function songItemForAudienceResolution("],
    ["async function sendSongTextToOutput(", "function liveSongAudienceTextMessageForClear("],
    ["async function syncActiveScheduledSongPresentation(", "async function insertSongInSchedule("],
    ["function showCurrentDeckNow(", "function scheduleCurrentDeck("],
    ["async function showSongFromLibraryNow(", "function hideSongContextMenu("],
  ]) vm.runInContext(functionSource(songSource, start, end), state);
  return { state, coordinator, fonts, output };
}

for (const show of ["showSongTextNow", "showCurrentDeckNow"]) {
  test(show + " supersedes a delayed scheduled update on the same audience playback", async () => {
    const { state, coordinator, fonts, output } = showNowHarness();
    Object.assign(state, {
      activeMediaWindowContentType: "song", currentQueueIndex: 0,
      mediaQueue: [{ songSnapshot: { id: "previous" } }],
      hasLiveAudienceTextPresentation: () => true, isQueueItemSong: () => true,
    });
    const previous = state.syncActiveScheduledSongPresentation();
    assert.equal(await state[show](), true);
    fonts.resolve();
    assert.equal(await previous, false);
    assert.equal(coordinator.activePlaybackId(), "original");
    assert.equal(state.currentQueueIndex, -1);
    assert.deepEqual(output, [["send", "first"]]);
  });

  test(show + " wins when the outgoing song refreshes during the font wait", async () => {
    for (const refreshFirst of [true, false]) {
      const { state, fonts, output } = showNowHarness();
      const refreshFonts = deferred();
      Object.assign(state, {
        activeMediaWindowContentType: "song", currentQueueIndex: 0,
        mediaQueue: [{ songSnapshot: { id: "previous" } }],
        hasLiveAudienceTextPresentation: () => true, isQueueItemSong: () => true,
      });
      const take = state[show]();
      state.waitForTextFonts = () => refreshFonts.promise;
      const refresh = state.syncActiveScheduledSongPresentation();
      if (refreshFirst) {
        refreshFonts.resolve();
        assert.equal(await refresh, true);
      }
      fonts.resolve();
      assert.equal(await take, true);
      refreshFonts.resolve();
      assert.equal(await refresh, refreshFirst);
      assert.deepEqual(output.at(-1), ["send", "first"]);
      assert.equal(state.currentQueueIndex, -1);
    }
  });

  test(show + " cannot replace a newer take or reopen stopped output after loading fonts", async () => {
    for (const stop of [true, false]) {
      const { state, coordinator, fonts, output } = showNowHarness();
      const pending = state[show]();
      if (stop) {
        coordinator.cancel();
        coordinator.deactivatePlayback();
        state.isActiveMediaWindowCache = state.isPlaying = false;
      } else {
        coordinator.beginTakeRequest();
        coordinator.activatePlayback("newer");
        state.currentQueueIndex = 4;
      }
      fonts.resolve();
      assert.equal(await pending, false);
      assert.deepEqual(output, []);
      assert.equal(state.isPlaying, !stop);
      assert.equal(state.currentQueueIndex, stop ? 2 : 4);
      assert.equal(coordinator.activePlaybackId(), stop ? "" : "newer");
    }
  });

  test(show + " coalesces duplicates while a different selection takes over immediately", async () => {
    const { state, fonts, output } = showNowHarness();
    const first = state[show]();
    assert.equal(await state[show](), false);
    if (show === "showSongTextNow") state.currentWorkspaceSong = { id: "second" };
    else state.currentDeckPageId = "second";
    assert.equal(await state[show](), true);
    fonts.resolve();
    assert.equal(await first, false);
    assert.deepEqual(output, [["slipstream-media-window", "second"], ["send", "second"]]);
  });
}

function installBibleShowNow(state) {
  Object.assign(state, {
    scripturePresentation: createScripturePresentationMachine(), scriptureCursorForSlide,
    resolveScriptureSlideForCursor, normalizeScriptureReference: value => value,
    bibleDesignerState: { version: "KJV", reference: "John 3:16" },
    currentBibleTextOnlyEntry: async () => ({ bible: state.bibleDesignerState }),
    bibleEntryWithShowNowStyle: entry => entry, hasLowerThirdOutputSelected: () => false,
    bibleEntryWithLookupText: async entry => entry, bibleQueuePath: () => "bible://test",
    buildBibleTextMessage: () => ({ id: "verse" }), SCRIPTURE_LOOK_FULLSCREEN: 1, SCRIPTURE_LOOK_LOWER_THIRD: 2,
    clearSongShowNowPresentation() {}, rememberRecentScripture() {},
  });
  for (const [start, end] of [
    ["function scripturePresentationSource(", "let bibleVersionPicker"],
    ["function showBibleTextNow()", "async function syncLiveBiblePresentation("],
  ]) vm.runInContext(functionSource(bibleSource, start, end), state);
}

for (const show of ["showSongTextNow", "showCurrentDeckNow", "showBibleTextNow"]) {
  test(show + " tracks an acknowledged in-place switch after a failed replacement", async () => {
    const { state, coordinator, fonts, output } = showNowHarness();
    installBibleShowNow(state);
    const acknowledgement = deferred();
    const dispatched = deferred();
    state.invoke = (channel, payload) => {
      assert.equal(channel, "slipstream-media-window");
      dispatched.resolve(payload.playbackId);
      return acknowledgement.promise;
    };
    fonts.resolve();
    const first = state[show]();
    const playbackId = await dispatched.promise;
    state.currentWorkspaceSong = { id: "unavailable" };
    state.resolvedSongPresentation = () => null;
    state.showGnomeToast = () => {};
    assert.equal(await state.showSongTextNow(), false);
    acknowledgement.resolve({ ok: true, playbackId });
    await first;
    assert.equal(coordinator.activePlaybackId(), playbackId);
    assert.equal(coordinator.stagedPlaybackId(), "");
    assert.equal(state.currentQueueIndex, -1);
    assert.equal(state.isQueuePlaying, false);
    assert.equal(state.activeMediaWindowContentType, show === "showBibleTextNow" ? "bible" : "song");
    assert.deepEqual(output, [["send", show === "showBibleTextNow" ? "verse" : "first"]]);
  });
}

test("Stop or a successful replacement prevents a delayed in-place switch from reclaiming output", async () => {
  for (const stop of [true, false]) {
    const { state, coordinator, fonts, output } = showNowHarness();
    const acknowledgement = deferred();
    const dispatched = deferred();
    state.invoke = (_channel, { playbackId }) => {
      dispatched.resolve(playbackId);
      return acknowledgement.promise;
    };
    fonts.resolve();
    const obsolete = state.showSongTextNow();
    const playbackId = await dispatched.promise;
    if (stop) {
      coordinator.cancel();
      coordinator.deactivatePlayback();
      state.isPlaying = false;
    } else {
      state.invoke = async () => true;
      state.currentDeckPageId = "replacement";
      assert.equal(await state.showCurrentDeckNow(), true);
    }
    const active = coordinator.activePlaybackId();
    acknowledgement.resolve({ ok: true, playbackId });
    assert.equal(await obsolete, false);
    assert.equal(coordinator.activePlaybackId(), active);
    assert.equal(state.isPlaying, !stop);
    assert.deepEqual(output, stop ? [] : [["send", "replacement"]]);
  }
});

test("a superseded Bible take keeps the live queue selection when the replacement fails", async () => {
  const { state, coordinator, fonts } = showNowHarness();
  installBibleShowNow(state);
  const lowerThird = deferred();
  Object.assign(state, {
    currentQueueIndex: 0, mediaQueue: [{ type: "video" }], pendingQueueSwitchIndex: 1,
    hasLowerThirdOutputSelected: () => true, ensureBibleLowerThirdOutput: () => lowerThird.promise,
    resolvedSongPresentation: () => null, showGnomeToast() {},
  });
  const bible = state.showBibleTextNow();
  await new Promise(setImmediate);
  assert.equal(state.scripturePresentation.state.status, "taking");
  assert.equal(state.currentQueueIndex, 0);
  fonts.resolve();
  assert.equal(await state.showSongTextNow(), false);
  lowerThird.resolve(false);
  assert.equal(await bible, false);
  assert.equal(state.currentQueueIndex, 0);
  assert.equal(state.pendingQueueSwitchIndex, 1);
  assert.equal(state.isQueuePlaying, true);
  assert.equal(coordinator.activePlaybackId(), "original");
});

test("a direct slide update supersedes an older one without starting another take", async () => {
  const { state, fonts, output } = showNowHarness();
  const previous = state.sendSongTextToOutput({ songSnapshot: { id: "previous" } });
  assert.equal(await state.sendSongTextToOutput({ songSnapshot: { id: "next" } }), true);
  fonts.resolve();
  assert.equal(await previous, false);
  assert.deepEqual(output, [["send", "next"]]);
});

test("Show Now sends the selected slide of a repeated song section", async () => {
  const { state, fonts, output } = showNowHarness();
  state.activeMediaWindowContentType = "song";
  state.currentSongSectionId = "chorus";
  state.currentSongSequenceEntryId = "repeat";
  state.currentSongSlideId = "slide-two";
  state.resolvedSongPresentation = item => ({
    message: { id: [item.currentSlideId, item.sequence.currentSequenceEntryId] },
  });
  fonts.resolve();
  assert.equal(await state.showSongTextNow(), true);
  assert.deepEqual(output, [["send", ["slide-two", "repeat"]]]);
});

test("Stop during library lookup cancels Show Now before it loads the workspace", async () => {
  const { state, coordinator, output } = showNowHarness();
  const song = deferred();
  Object.assign(state, {
    songLibraryIntentGate: createLatestRequestGate(), songWorkspaceLoadGate: createLatestRequestGate(),
    songEditorOpenGate: createLatestRequestGate(), loadFullLibrarySong: () => song.promise,
    loadSongIntoWorkspace: assert.fail,
  });
  const pending = state.showSongFromLibraryNow({ id: "library" });
  coordinator.cancel();
  song.resolve({ id: "library" });
  assert.equal(await pending, false);
  assert.deepEqual(output, []);
});

test("a superseded fresh Show Now never opens its window after the system clock lookup", async () => {
  const { state, coordinator, output } = showNowHarness();
  const clock = deferred();
  state.video = {};
  state.isActiveMediaWindowCache = false;
  state.invoke = channel => { output.push(channel); return clock.promise; };
  vm.runInContext(functionSource(runtimeSource, "async function createMediaWindow(", "\nexport {"), state);
  const pending = state.showCurrentDeckNow();
  coordinator.beginTakeRequest();
  clock.resolve({ systemTime: 1, ipcTimestamp: Date.now() });
  assert.equal(await pending, false);
  assert.deepEqual(output, ["get-system-time"]);
});

function freshTextWindowHarness({ create = () => 42, discard = () => true } = {}) {
  const code = functionSource(runtimeSource, "async function createMediaWindow(", "\nexport {");
  const harness = showNowHarness();
  const { state, coordinator, output } = harness;
  coordinator.deactivatePlayback();
  Object.assign(state, {
    createAudiencePlaybackId: () => "text",
    video: { volume: 1, currentTime: 0 }, audioOnlyFile: true, playAudioOnlyLocally: assert.fail,
    mediaQueue: [], currentQueueIndex: -1, currentMode: 1, MEDIAPLAYER: 1, STREAMPLAYER: 2,
    performance, itc: 0, playbackTraceEnabled: false, isActiveMediaWindowCache: false,
    activeMediaWindowContentType: null, isPlaying: false, isQueuePlaying: false,
    document: { getElementById: id => id === "dspSelct" ? { value: "display" } : null },
    networkPreviewMirrorLiveEdgeMatches: () => false, isQueueItemBible: item => !item?.songSnapshot,
    isQueueItemSong: item => Boolean(item?.songSnapshot), loopEnabledForLiveMedia: () => false,
    consumePendingCueVolume() {}, syncMediaLoopState() {}, validMediaStartTime: value => value,
    syncPreviewAudioTrackState() {}, queueBiblePreviewMediaWindowSizeRefresh() {},
    async invoke(channel, options) {
      if (channel === "get-system-time") return { systemTime: 1, ipcTimestamp: Date.now() };
      if (channel === "discard-media-window-now") {
        output.push([channel, { ...options }]);
        return discard();
      }
      if (channel === "slipstream-media-window") return true;
      assert.equal(channel, "create-media-window");
      assert.ok(options.webPreferences.additionalArguments.includes("__isText"));
      return create();
    },
    activateAudiencePlayback: (launch, options) => activateAudiencePlayback(launch, { ...options, coordinator }),
    beginLiveMediaWindowEpoch: id => coordinator.activatePlayback(id),
    send: (...args) => output.push(args),
    networkPreviewUsesRendererCapture: () => false, refreshPreviewControlsForCurrentMedia() {},
    clearSongShowNowPresentation() {}, updateClearLiveTextButtonState() {}, updateOutputHoldButtonStates() {},
    syncAudienceOutputHoldAfterPresentationStart() {}, syncStreamRendererPreviewCapture() {},
  });
  vm.runInContext(code, state);
  return harness;
}

function installHeaderStop({ state, output }) {
  Object.assign(state, {
    scripturePresentation: { dispatch() {} },
    presentationStartInProgress: false, previewCueIndex: -1, presentationStartTimeForQueueItem: () => 0,
    mediaPlayerInputState: { filePaths: ["live.mp4"] }, mediaFile: "live.mp4", startTime: 0,
    currentMode: 1, MEDIAPLAYER: 1, performance, validMediaStartTime: time => time,
    currentQueueIndex: 0, mediaQueue: [{ type: "video", path: "live.mp4" }],
    isPlaying: true, isQueuePlaying: true, isActiveMediaWindowCache: true, activeMediaWindowContentType: "video",
    video: { paused: true, currentTime: 0, volume: 1, pause() {} },
    document: { getElementById: id => id === "dspSelct" ? { value: "display" } : null },
    mediaElementComparableSource: () => "", previewElementSourceMatchesMediaFile: () => true,
    audioOnlyFile: false, playingMediaAudioOnly: false, liveAudio: null,
    isLikelyAudioItem: () => false, currentPreviewSourcePath: () => "", isImg: () => false,
    syncPreviewAudioTrackState() {}, syncPreviewMediaAfterPresentationStateChange() {},
    refreshPreviewControlsForCurrentMedia() {}, clearSongShowNowPresentation() {},
    send: (...args) => output.push(args), closeBibleLowerThirdOutput: async () => true,
  });
  vm.runInContext(functionSource(runtimeSource, "async function playMedia(e)", "function saveMediaFile("), state);
  vm.runInContext(functionSource(runtimeSource, "async function toggleLocalAudioOnlyPlaybackFromControls(", "function timelineSync("), state);
  vm.runInContext(functionSource(runtimeSource, "function stopLiveAudioPresentation(", "function previewAudioCueShouldBeAudible("), state);
}

for (const phase of ["clock", "bootstrap", "live"]) {
  test("an old Stop close preserves the next Show Now during " + phase, async () => {
    const clock = deferred();
    const bootstrap = deferred();
    const harness = freshTextWindowHarness({ create: () => bootstrap.promise });
    const { state, coordinator, fonts, output } = harness;
    installHeaderStop(harness);
    vm.runInContext(functionSource(playbackSource, "async function handleMediaWindowClosed(", "function updatePlayButtonOnMediaWindow("), state);
    coordinator.bindWindow(17);
    coordinator.activatePlayback("outgoing");
    await state.playMedia();
    assert.equal(state.userStopPresentationPending, true);
    const invoke = state.invoke;
    state.invoke = (channel, ...args) => channel === "get-system-time" ? clock.promise : invoke(channel, ...args);
    const showing = state.showSongTextNow();
    fonts.resolve();
    if (phase !== "clock") clock.resolve({ systemTime: 1, ipcTimestamp: Date.now() });
    if (phase === "live") bootstrap.resolve(42);
    await new Promise(setImmediate);
    if (phase === "bootstrap") assert.equal(coordinator.stagedPlaybackId(), "text");
    if (phase === "live") assert.equal(coordinator.activePlaybackId(), "text");
    await state.handleMediaWindowClosed(null, 17);
    clock.resolve({ systemTime: 1, ipcTimestamp: Date.now() });
    bootstrap.resolve(42);
    assert.equal(await showing, true);
    assert.equal(state.userStopPresentationPending, false);
    assert.equal(state.activeMediaWindowContentType, "song");
    assert.equal(state.isPlaying, true);
    assert.equal(coordinator.activePlaybackId(), "text");
    assert.deepEqual(output, [["close-media-window", 0], ["send", "first"], ["set-output-content-status", "song"]]);
  });
}

test("Stop on local audio invalidates a pending Show Now before it creates a window", async () => {
  const harness = freshTextWindowHarness({ create: assert.fail });
  const { state, output } = harness;
  installHeaderStop(harness);
  const clock = deferred();
  Object.assign(state, {
    isActiveMediaWindowCache: false, activeMediaWindowContentType: null,
    mediaQueue: [{ path: "live.mp3", type: "audio" }], mediaFile: "live.mp3",
    audioOnlyFile: true, playingMediaAudioOnly: true, liveStartToken: 1,
    liveAudio: { paused: false, pause() { this.paused = true; }, removeAttribute() {}, load() {} },
    closeBibleLowerThirdOutput: async () => { output.push(["lower-third-closed"]); },
    invoke(channel) { assert.equal(channel, "get-system-time"); return clock.promise; },
  });
  const pending = state.showSongTextNow();
  await state.playMedia();
  clock.resolve({ systemTime: 1, ipcTimestamp: Date.now() });
  assert.equal(await pending, false);
  assert.equal(state.isPlaying, false);
  assert.equal(state.liveAudio.paused, true);
  assert.deepEqual(output, [["localMediaState", 0, "stop"], ["lower-third-closed"]]);
});

test("a song that finishes loading after Stop sends the close starts in a fresh window", async () => {
  const harness = showNowHarness();
  const { state, fonts, output } = harness;
  installHeaderStop(harness);
  const lower = deferred();
  state.closeBibleLowerThirdOutput = () => lower.promise;
  const stopping = state.playMedia();
  await new Promise(setImmediate);
  const take = state.showSongTextNow();
  lower.resolve(true);
  await stopping;
  fonts.resolve();
  assert.equal(await take, true);
  assert.deepEqual(output, [["close-media-window", 0], ["create", "song://first"]]);
});

for (const show of ["showSongTextNow", "showCurrentDeckNow"]) {
  test(show + " replaces a dispatched Scripture switch even while Stop awaits the lower third", async () => {
    const harness = showNowHarness();
    const { state, coordinator, fonts, output } = harness;
    installHeaderStop(harness);
    installBibleShowNow(state);
    state.activeMediaWindowContentType = "song";
    const lower = deferred();
    const acknowledgement = deferred();
    state.closeBibleLowerThirdOutput = () => lower.promise;
    let rendererId = "original";
    state.invoke = async (channel, payload) => {
      assert.equal(channel, "slipstream-media-window");
      rendererId = payload.playbackId;
      if (payload.textPayload.id === "verse") return acknowledgement.promise;
      return { ok: true, playbackId: rendererId };
    };
    state.sendAudienceTextMessage = (type, message, options) => {
      if ((options.expectedPlaybackId || message.playbackId) === rendererId) output.push([type, message.id]);
    };
    const old = state.showBibleTextNow();
    await new Promise(setImmediate);
    const verseId = rendererId;
    assert.notEqual(verseId, "original");
    const stopping = state.playMedia();
    await new Promise(setImmediate);
    fonts.resolve();
    assert.equal(await state[show](), true);
    lower.resolve(true);
    await stopping;
    acknowledgement.resolve({ ok: true, playbackId: verseId });
    assert.equal(await old, false);
    assert.notEqual(rendererId, verseId);
    assert.equal(coordinator.activePlaybackId(), rendererId);
    assert.deepEqual(output, [["song", "first"]]);
  });
}

for (const audienceSelected of [true, false]) {
  test("a Bible lower third preserves control of live video " + (audienceSelected ? "when lookup fails" : "on its own"), async () => {
    const harness = showNowHarness();
    const { state, coordinator, output } = harness;
    installHeaderStop(harness);
    installBibleShowNow(state);
    Object.assign(state, {
      hasAudienceOutputSelected: () => audienceSelected, hasLowerThirdOutputSelected: () => true,
      ensureBibleLowerThirdOutput: async () => true, bibleEntryWithLookupText: async () => null,
      closeBibleLowerThirdOutput: async () => { output.push(["lower-third-closed"]); },
      syncStageContentFromQueueItem: assert.fail, showGnomeToast() {},
    });
    assert.equal(await state.showBibleTextNow(), true);
    assert.equal(state.activeMediaWindowContentType, "video");
    assert.equal(state.currentQueueIndex, 0);
    assert.equal(state.isQueuePlaying, true);
    assert.equal(coordinator.activePlaybackId(), "original");
    await state.playMedia();
    assert.deepEqual(output, [["lower-third-closed"], ["close-media-window", 0]]);
  });
}

for (const failFirst of [false, true]) {
  test("a failed Scripture lookup preserves the acknowledged passage when " + (failFirst ? "failure" : "activation") + " comes first", async () => {
    const { state, coordinator, output } = showNowHarness();
    installBibleShowNow(state);
    const acknowledgement = deferred();
    const lookup = deferred();
    state.buildBibleTextMessage = entry => ({ id: entry.reference });
    state.showGnomeToast = () => {};
    state.invoke = () => acknowledgement.promise;
    const first = state.showBibleTextNow();
    await new Promise(setImmediate);
    const playbackId = coordinator.stagedPlaybackId();
    assert.ok(playbackId);
    state.bibleDesignerState = { version: "KJV", reference: "John 3:17" };
    state.bibleEntryWithLookupText = () => lookup.promise;
    const second = state.showBibleTextNow();
    await new Promise(setImmediate);
    if (failFirst) {
      lookup.resolve(null);
      assert.equal(await second, false);
    }
    acknowledgement.resolve({ ok: true, playbackId });
    await first;
    lookup.resolve(null);
    assert.equal(await second, false);
    const current = state.scripturePresentation.state;
    assert.equal(current.status, "live");
    assert.equal(current.source.id, "show-now:KJV:John 3:16");
    assert.equal(current.outputs.audience.status, "live");
    assert.equal(coordinator.activePlaybackId(), playbackId);
    assert.deepEqual(output, [["send", "John 3:16"]]);
  });
}

test("Show Now sends text to the audience even with an audio-only preview loaded", async () => {
  const { state } = freshTextWindowHarness();
  const entry = { message: "Test verse" };
  let displayed;
  state.sendBibleTextToOutput = async text => { displayed = text; return true; };
  const started = await state.createMediaWindow({
    transientText: true, textItem: { path: "bible://test" }, resolvedBibleEntry: entry,
  });
  assert.equal(started, true);
  assert.equal(displayed, entry);
  assert.equal(state.activeMediaWindowContentType, "bible");
});

test("fresh Bible output uses its own transition and stage notes while the previous cue is selected", async () => {
  for (const previous of [{ type: "bible" }, { type: "song", songSnapshot: {} }]) {
    const { state } = freshTextWindowHarness();
    installBibleShowNow(state);
    const sent = [];
    Object.assign(state, {
      currentQueueIndex: 0, isQueuePlaying: true,
      mediaQueue: [{ ...previous, transition: "previous", notes: "previous" }],
      bibleAudienceOutputUpdateToken: 0, waitForScriptureFonts: async () => {},
      appliedPresentationTheme: null, setLastShownBibleStyleOverrides() {}, bibleStyleSnapshot: entry => entry,
      syncBibleOperatorPreviewState() {}, slideTransitionPayloadForQueueItem: item => item.transition,
      sendAudienceTextMessage: (kind, message, options) => sent.push([kind, message.transition, options.stageItem]),
      resolvedBibleEntryForItem: async item => item.bible,
    });
    state.bibleDesignerState.transition = "selected";
    vm.runInContext(functionSource(bibleSource,
      "async function sendBibleTextToOutput(", "function isPresentationActiveForBibleLowerThird("), state);
    assert.equal(await state.showBibleTextNow(), true);
    assert.deepEqual(sent, [["bible", "selected", null]]);
    assert.equal(state.activeMediaWindowContentType, "bible");
    assert.equal(state.currentQueueIndex, -1);
  }
});

for (const waitFor of ["bootstrap", "fonts"]) {
  test("a failed replacement releases the unclaimed window waiting for " + waitFor, async () => {
    const bootstrap = deferred();
    const { state, coordinator, fonts, output } = freshTextWindowHarness({
      create: () => waitFor === "bootstrap" ? bootstrap.promise : 42,
    });
    // A replacement keeps the old ID until the new renderer acknowledges startup.
    if (waitFor === "bootstrap") coordinator.activatePlayback("previous");
    const pending = state.showSongTextNow();
    await new Promise(setImmediate);
    assert.equal(coordinator.stagedPlaybackId(), waitFor === "bootstrap" ? "text" : "");
    assert.equal(coordinator.activePlaybackId(), waitFor === "fonts" ? "text" : "previous");
    assert.equal(await coordinator.runShowNow(["deck", "other"], async () => false), false);
    bootstrap.resolve(42);
    fonts.resolve();
    assert.equal(await pending, false);
    assert.deepEqual(output, [["discard-media-window-now", { expectedWindowId: 42, expectedPlaybackId: "text" }]]);
    assert.equal(coordinator.activePlaybackId(), "");
    assert.equal(state.isActiveMediaWindowCache, false);
    assert.equal(state.activeResolvedMediaFile, "");
  });
}

test("a new in-place song survives an older window's delayed cleanup response", async () => {
  const cleanup = deferred();
  const { state, coordinator, fonts, output } = freshTextWindowHarness({ discard: () => cleanup.promise });
  const pending = state.showSongTextNow();
  await new Promise(setImmediate);
  coordinator.beginTakeRequest();
  fonts.resolve();
  await new Promise(setImmediate);
  assert.equal(output[0][0], "discard-media-window-now");
  state.currentWorkspaceSong = { id: "latest" };
  assert.equal(await state.showSongTextNow(), true);
  const latest = coordinator.activePlaybackId();
  assert.ok(latest && latest !== "text");
  cleanup.resolve(true);
  assert.equal(await pending, false);
  assert.equal(coordinator.activePlaybackId(), latest);
  assert.equal(state.isActiveMediaWindowCache, true);
  assert.equal(state.activeMediaWindowContentType, "song");
  assert.deepEqual(output.slice(1), [["send", "latest"]]);
});

test("an audio cue replaces a previous PowerPoint preview while Scripture stays live", async () => {
  const code = functionSource(playbackSource, "async function loadAudioQueueItemIntoPreviewCue(", "function clearVideoPreviewCueOverlay(");
  const item = { path: "cue.wav" };
  let surface = "pptx";
  let controlsVisible = false;
  const state = vm.createContext({
    mediaQueue: [item], timeline: null, previewAudioCueIndex: -1,
    isBiblePresentationActive: () => true, stopLiveAudioPresentation: assert.fail,
    restoreNonPptxPreviewSurface() { surface = "live"; },
    ensurePreviewAudioElement: () => ({ pause() {}, removeAttribute() {}, load() {}, duration: 10 }),
    setSharedRendererState: patch => Object.assign(state, patch),
    loopEnabledForQueueItem: () => false, stagedMediaUrlForItem: async () => item.path,
    previewCueIndexForItem: () => 0, syncPreviewAudioCueAudibility() {},
    waitForLoadedMetadata: async () => {}, seekMedia: async () => 0,
    setCueStartTime() {}, syncMediaLoopState() {},
    syncPreviewStackSurface() { if (surface !== "pptx") surface = "cue-audio"; },
    refreshPreviewControlsForCurrentMedia() { controlsVisible = surface === "cue-audio"; },
  });
  vm.runInContext(code, state);
  await state.loadAudioQueueItemIntoPreviewCue(0, item, 0, 1);
  assert.equal(controlsVisible, true);
  const metadata = deferred();
  state.waitForLoadedMetadata = () => metadata.promise;
  const obsolete = state.loadAudioQueueItemIntoPreviewCue(0, item, 0, 2);
  await Promise.resolve();
  state.previewCueIndexForItem = () => -1;
  metadata.reject(new Error("superseded"));
  await obsolete;
  state.previewCueIndexForItem = () => 0;
  await assert.rejects(state.loadAudioQueueItemIntoPreviewCue(0, item, 0, 3), /superseded/);
});

test("selecting or taking a reconnected file rechecks the selected item before playback", async () => {
  const renderer = await readFile(new URL("../src/control-window/app-queue-playback.mjs", import.meta.url), "utf8");
  const preflight = functionSource(mediaLoopSource, "async function refreshMissingFlagsAndWarn(", "function loopCtlHandler(");
  const preview = functionSource(renderer, "async function onQueueItemActivate(", "function revealSchedulePreviewForLibraryPath(");
  const take = functionSource(playbackSource, "async function takeQueueItemLive(", "async function stopQueuePresentationUserClosed(");

  for (const action of ["onQueueItemActivate", "takeQueueItemLive"]) {
    const item = { path: "/drive/video.mp4", missing: true, pendingMediaUpdate: { status: "missing" } };
    const mediaQueue = [item, { path: "/other.mp4" }];
    let target;
    const context = vm.createContext({
      mediaQueue, latestPreflightByItem: new WeakMap(), audiencePlaybackCoordinator: new PlaybackTransitionCoordinator(),
      queueItemPreflightCheckPayload: ({ path }) => ({ path }),
      invoke: async (channel, items) => {
        assert.equal(channel, "preflight-check-media");
        assert.deepEqual(Array.from(items, (i) => i.path), [item.path]);
        mediaQueue.reverse();
        return [{ path: item.path, status: "ok", currentModifiedTime: "2026-12-01T00:00:00Z" }];
      },
      isQueueItemBible: () => false, isQueueItemSong: () => false, isQueueItemDeck: () => false,
      renderQueue() {}, scheduleAutosaveProjectState() {},
      isScheduleItemCurrentlyPlayable: (entry) => !entry.missing,
      pendingQueueSwitchIndex: null, queueSlipstreamTransitionInProgress: false,
      nextPreviewLoadToken: () => 1, isCurrentPreviewLoad: () => true,
      isAudienceLogoHoldActive: () => true, isActiveMediaWindow: () => true,
      prepareQueueItemUnderLogoHold(index) { target = mediaQueue[index]; },
    });
    await vm.runInContext(preflight + preview + take + action + "(0)", context);
    assert.equal(target, item);
    assert.equal(item.missing, false);
    assert.equal(item.pendingMediaUpdate, undefined);
  }
});

test("an unavailable preview cue cannot block the next playable Auto item", async () => {
  const renderer = await readFile(new URL("../src/control-window/app-queue-queries.mjs", import.meta.url), "utf8");
  const boundary = functionSource(renderer, "function nextQueueBoundaryIndex(", "function queueItemSupportsCueStartTime(");
  const slipstream = functionSource(playbackSource, "async function trySlipstreamNextQueueItem(", "function handleRemoteMediaWindowTimeTick(");
  const advance = functionSource(playbackSource, "async function advanceQueueAfterMediaWindowClosed(", "async function slipstreamQueueItemAtIndex(");
  for (const action of ["trySlipstreamNextQueueItem", "advanceQueueAfterMediaWindowClosed"]) {
    const mediaQueue = [{}, { missing: true }, { autoAdvance: true }];
    let target;
    const context = vm.createContext({
      mediaQueue, currentQueueIndex: 0,
      queueSlipstreamTransitionInProgress: false, isAdvancingQueue: false,
      currentPreviewCue: () => ({ index: 1, item: mediaQueue[1], startTime: 12 }),
      isScheduleItemCurrentlyPlayable: (item) => !item.missing,
      nextPlayableQueueIndexAfter: () => 2,
      shouldAutoTransitionToIndex: (index) => mediaQueue[index]?.autoAdvance === true,
      queueItemCueStartTime: () => 0, loopEnabledForLiveMedia: () => false,
      slipstreamQueueItemAtIndex(index) { target = index; return true; },
      playCurrentQueueItem() { target = context.currentQueueIndex; return true; },
      audiencePlaybackCoordinator: new PlaybackTransitionCoordinator(),
      tracePlayback() {}, renderQueue() {}, setSelectedQueueAnchor() {}, updateDynUI() {}, syncPreviewAudioTrackState() {},
      setSharedRendererState: (patch) => Object.assign(context, patch),
      setTimeout: (cb) => cb(),
    });
    await vm.runInContext(boundary + advance + slipstream + action + "()", context);
    assert.equal(target, 2);
    assert.equal(context.audiencePlaybackCoordinator.waitForPreviewTurn(), null);
    if (action === "advanceQueueAfterMediaWindowClosed") {
      context.currentQueueIndex = 0;
      let pendingPreview;
      context.playCurrentQueueItem = async () => {
        pendingPreview = context.audiencePlaybackCoordinator.waitForPreviewTurn();
        throw new Error("failed to open the next item");
      };
      await assert.rejects(context.advanceQueueAfterMediaWindowClosed(), /failed to open the next item/);
      assert.equal(await pendingPreview, false);
      assert.equal(context.audiencePlaybackCoordinator.waitForPreviewTurn(), null);
    }
  }
});

test("a late preflight cannot clear a newer missing result", async () => {
  const item = { path: "/drive/clip.mp4", missing: true };
  const first = deferred();
  const second = deferred();
  const checks = [first, second];
  const context = vm.createContext({
    item, mediaQueue: [item], latestPreflightByItem: new WeakMap(),
    queueItemPreflightCheckPayload: ({ path }) => ({ path }),
    isQueueItemBible: () => false, isQueueItemSong: () => false, isQueueItemDeck: () => false,
    invoke: () => checks.shift().promise,
    renderQueue() {}, scheduleAutosaveProjectState() {},
  });
  vm.runInContext(functionSource(mediaLoopSource, "async function refreshMissingFlagsAndWarn(", "function loopCtlHandler("), context);
  const older = context.refreshMissingFlagsAndWarn({ item, warn: false });
  const newer = context.refreshMissingFlagsAndWarn({ item, warn: false });
  second.resolve([{ path: item.path, status: "missing" }]);
  await newer;
  first.resolve([{ path: item.path, status: "ok" }]);
  await older;
  assert.equal(item.missing, true);
});

for (const action of ["pin-media-source", "resolve-staged-media-path"]) {
  for (const rejects of [false, true]) {
    test(`a late ${action} ${rejects ? "error" : "reply"} cannot restore the previous audio source`, async () => {
      const first = deferred();
      const item = {
        path: "/music/original.wav",
        liveSource: { mode: "linked", snapshotId: action === "pin-media-source" ? null : "old" },
      };
      const calls = [];
      const context = vm.createContext({
        isQueueItemBible: () => false, isQueueItemSong: () => false,
        mediaPinPayloadForItem: item => ({ path: item.path, liveSource: { ...item.liveSource } }),
        queueItemLiveSource: item => item.liveSource,
        queueItemNeedsDefaultSnapshotPin: item => !item.liveSource.snapshotId,
        applyPinnedMediaSource: assert.fail,
        invoke(channel, payload) {
          calls.push(channel);
          if (calls.length === 1) return first.promise;
          return `/staged/${payload.liveSource.snapshotId}.wav`;
        },
      });
      vm.runInContext(functionSource(mediaSources, "async function resolveQueueItemMediaPath(", "async function resolveQueueMediaPathByPath("), context);
      const resolving = context.resolveQueueItemMediaPath(item);
      if (action === "pin-media-source") item.path = "/music/relinked.wav";
      item.liveSource.snapshotId = "new";
      if (rejects) first.reject(new Error("obsolete path missing"));
      else first.resolve(action === "pin-media-source" ? { resolvedPath: "/staged/old.wav" } : "/staged/old.wav");
      assert.equal(await resolving, "/staged/new.wav");
      assert.deepEqual(calls, [action, "resolve-staged-media-path"]);
    });
  }
}

test("repinning invalidates old preflight results and warning acknowledgements", () => {
  const item = {
    path: "/music/source.m4a", lastPreflightWarningFingerprint: "acknowledged",
    liveSource: { mode: "linked", snapshotId: "old" },
  };
  const latestPreflightByItem = new WeakMap([[item, {}]]);
  const mediaWatchIdentity = createMediaWatchIdentityRegistry();
  const oldWatch = mediaWatchIdentity.idFor(item);
  let scheduled = 0;
  const context = vm.createContext({
    mediaWatchIdentity, scheduleMediaWatchSync: () => scheduled++,
    latestPreflightByItem, classifyQueueMediaType: () => "audio",
    normalizeLiveSource: (_path, source) => source,
  });
  vm.runInContext(
    functionSource(mediaSources, "function applyPinnedMediaSource(", "function mediaPinPayloadForItem(") +
    functionSource(mediaSources, "function mediaPinStillCurrent(", "async function resolveQueueMediaPathByPath("),
    context,
  );
  const request = { path: item.path, liveSource: { ...item.liveSource } };
  const newPin = { liveSource: { mode: "linked", snapshotId: "new" } };
  assert.equal(context.applyPinnedMediaSource(item, newPin, { request }), true);
  assert.equal(item.lastPreflightWarningFingerprint, undefined);
  assert.equal(latestPreflightByItem.has(item), false);
  assert.equal(mediaWatchIdentity.matches(item, oldWatch), false);
  assert.notEqual(mediaWatchIdentity.idFor(item), oldWatch);
  assert.equal(scheduled, 1);
  assert.equal(context.applyPinnedMediaSource(item, request, { request }), false);
  assert.equal(item.liveSource.snapshotId, "new");
});

test("taking another item or stopping while a missing file is checked supersedes the old take", async () => {
  const take = functionSource(playbackSource, "async function takeQueueItemLive(", "async function stopQueuePresentationUserClosed(");
  for (const action of ["stop", "take"]) {
    const check = deferred();
    const item = { missing: true };
    const coordinator = new PlaybackTransitionCoordinator();
    const context = vm.createContext({
      mediaQueue: [item, {}], audiencePlaybackCoordinator: coordinator,
      refreshMissingFlagsAndWarn: () => check.promise,
      isScheduleItemCurrentlyPlayable: () => true,
      isAudienceLogoHoldActive: () => true, isActiveMediaWindow: () => true,
      pendingQueueSwitchIndex: null, queueSlipstreamTransitionInProgress: false,
      prepareQueueItemUnderLogoHold: (index) => assert.equal(index, 1),
    });
    vm.runInContext(functionSource(mediaLoopSource, "async function recheckMissingItemForTake(", "function loopCtlHandler(") + take, context);
    const pending = context.takeQueueItemLive(0);
    if (action === "take") await context.takeQueueItemLive(1);
    else coordinator.cancel();
    item.missing = false;
    check.resolve();
    await pending;
  }
});

test("switching the next item to Manual during the close delay pauses at that item", async () => {
  const advance = functionSource(playbackSource, "async function advanceQueueAfterMediaWindowClosed(", "async function slipstreamQueueItemAtIndex(");
  let elapsed;
  let pausedAt;
  const item = { autoAdvance: true };
  const context = vm.createContext({
    mediaQueue: [{}, item], currentQueueIndex: 0, isAdvancingQueue: false,
    audiencePlaybackCoordinator: new PlaybackTransitionCoordinator(),
    tracePlayback() {}, updateDynUI() {}, loopEnabledForLiveMedia: () => false,
    setSharedRendererState: (patch) => Object.assign(context, patch),
    nextQueueBoundaryIndex: () => 1, shouldAutoTransitionToIndex: () => item.autoAdvance,
    pauseQueuePresentationAtBoundary: (index) => { pausedAt = index; },
    setTimeout: (cb) => { elapsed = cb; },
  });
  vm.runInContext(advance, context);
  const pending = context.advanceQueueAfterMediaWindowClosed();
  item.autoAdvance = false;
  elapsed();
  await pending;
  assert.equal(pausedAt, 1);
  assert.equal(context.isAdvancingQueue, false);
});
