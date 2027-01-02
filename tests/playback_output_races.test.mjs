import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";
import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";
import { createLatestRequestGate } from "../src/shared/async-operation-ownership.mjs";

const [playback, runtime, outputs] = await Promise.all([
  "app-presentation-playback.mjs", "app-media-runtime.mjs", "app-live-outputs.mjs",
].map((name) => readFile(new URL(`../src/control-window/${name}`, import.meta.url), "utf8")));

function loadFunctions(state, source, names) {
  for (const name of names) {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"));
    assert.ok(match, name);
    vm.runInContext(match[0], state);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function closeHarness(phase) {
  const pending = deferred();
  const entered = deferred();
  const item = { path: "/new.mp4" };
  const s = {
    audiencePlaybackCoordinator: new PlaybackTransitionCoordinator(),
    isPlaying: true, isQueuePlaying: true, isActiveMediaWindowCache: true,
    activeResolvedMediaFile: "/old.mp4", activePreviewResolvedMediaFile: "/old.mp4",
    mediaFile: item.path, mediaQueue: [item], currentQueueIndex: 0, previewCueIndex: -1,
    MEDIAPLAYER: 1, currentMode: 1, audioOnlyFile: false, presentationStartInProgress: false,
    video: { currentTime: 0, readyState: 1, src: item.path },
    performance: { now: () => 1 }, startTime: 0,
    mediaPlayerInputState: { filePaths: [item.path] },
    scripturePresentation: { dispatch() {} },
    stopLiveAudioPresentation() {}, clearSongShowNowPresentation() {}, updateDynUI() {}, renderQueue() {},
    updatePlayButtonOnMediaWindow() {}, removeFilenameFromTitlebar() {}, syncPreviewMediaAfterPresentationStateChange() {},
    updateQueueFileLabel() {}, setMediaCountdownText() {}, hidePptxPreviewIfNeeded() {},
    queueIndexInRange: () => true, queueItemCueStartTime: () => 0, classifyQueueMediaType: () => "video",
    isImg: () => false, validMediaStartTime: (time) => time,
    currentPreviewSourcePath: () => item.path, isLikelyAudioItem: () => false,
    mediaElementComparableSource: () => item.path, previewElementSourceMatchesMediaFile: () => true,
    toggleLocalAudioOnlyPlaybackFromControls: async () => false, mediaElementLoadedAudioOnly: () => false,
    document: { getElementById: () => null }, queueStartIndexForPresent: () => 0,
    presentationStartTimeForQueueItem: () => 0, clearCueAfterTake() {},
    saved: 0, resets: 0, starts: 0,
    saveMediaFile() { s.saved++; }, resetVideoState() { s.resets++; },
    playCurrentQueueItem: async () => {
      s.starts++;
      Object.assign(s, {
        isPlaying: true, isQueuePlaying: true, isActiveMediaWindowCache: true,
        activeResolvedMediaFile: item.path, activePreviewResolvedMediaFile: item.path,
      });
      return true;
    },
    setSharedRendererState: (patch) => Object.assign(s, patch),
  };
  for (const [name, result] of [
    ["closeBibleLowerThirdOutput", true], ["restorePreviewCueAfterPresentationStopped", false],
    ["restoreWorkspacePreviewForQueueItem", false], ["restoreStagedPreviewPlayback", true],
  ]) {
    s[name] = async () => {
      if (name !== phase) return result;
      entered.resolve();
      return pending.promise;
    };
  }
  vm.createContext(s);
  loadFunctions(s, playback, ["stopQueuePresentationUserClosed"]);
  loadFunctions(s, runtime, ["runPresentationStart", "playMedia"]);
  return { s, pending, entered };
}

function installCloseHandler(s) {
  Object.assign(s, {
    tracePlayback() {}, mediaPlaybackEndedPending: false, userStopPresentationPending: false,
    pendingQueueSwitchIndex: null, pendingQueueClearPostClose: false, playbackStateSyncGeneration: 0,
    resolveQueuePresentationVideo() {}, finishProjectionPlaybackStartupSync() {},
    restoreLivePreviewMirrorMuteState() {}, stopNetworkPreviewRtcCapture() {}, stopStreamRendererPreviewCapture() {},
    resetAudienceOutputHold() {}, loopEnabledForLiveMedia: () => false, isLiveStream: () => false,
    syncPreviewAudioTrackState() {}, isActiveMediaWindow: () => s.isActiveMediaWindowCache,
    liveAudio: null, playingMediaAudioOnly: false, send() {},
  });
  loadFunctions(s, playback, ["handleMediaWindowClosed"]);
}

test("a failed replacement during Stop still retires the previous audience state", async () => {
  const { s, entered, pending } = closeHarness("closeBibleLowerThirdOutput");
  installCloseHandler(s);
  s.video.pause = () => {};
  s.activeMediaWindowContentType = "song";
  s.songShowNowModeActive = true;
  s.clearSongShowNowPresentation = () => { s.songShowNowModeActive = false; };
  const coordinator = s.audiencePlaybackCoordinator;
  coordinator.bindWindow(17);
  coordinator.activatePlayback("old");
  const stopping = s.playMedia();
  await entered.promise;
  await coordinator.runShowNow(["song", "missing"], async () => false);
  pending.resolve(true);
  await stopping;
  await s.handleMediaWindowClosed(null, 17);
  assert.equal(s.activeMediaWindowContentType, null);
  assert.equal(s.activeResolvedMediaFile, "");
  assert.equal(s.songShowNowModeActive, false);
  assert.equal(s.userStopPresentationPending, false);
});

test("a delayed single-file loop restart cannot reopen over a new take", async () => {
  const { s, pending, entered } = closeHarness();
  installCloseHandler(s);
  s.isQueuePlaying = false;
  s.loopEnabledForLiveMedia = () => true;
  Object.assign(s.video, { duration: 12, currentTime: 12 });
  s.playVideoSafely = () => { entered.resolve(); return pending.promise; };
  const opens = [];
  s.createMediaWindow = () => opens.push("old");
  const closing = s.handleMediaWindowClosed(null, 17);
  await entered.promise;
  const take = s.audiencePlaybackCoordinator.begin(s.mediaQueue[0]);
  s.audiencePlaybackCoordinator.activatePlayback("new");
  pending.resolve(true);
  await closing;
  assert.deepEqual(opens, []);
  assert.equal(s.audiencePlaybackCoordinator.owns(take), true);
});

function switchHarness() {
  const { s } = closeHarness();
  installCloseHandler(s);
  const coordinator = s.audiencePlaybackCoordinator;
  coordinator.bindWindow(17);
  coordinator.activatePlayback("old");
  Object.assign(s, {
    window: { dispatchEvent() {} }, Event, console, setSelectedQueueAnchor() {},
    nextPreviewLoadToken() {}, clearLowerThirdForUnsupportedMediaSource: async () => {},
    loadQueueItemIntoControlWindow: async () => true, isScheduleItemCurrentlyPlayable: () => true,
    queueItemNeedsPendingUpdateApproval: () => false, isNetworkStreamSource: () => false,
    isQueueItemBible: () => false, isQueueItemSong: () => false, isQueueItemAudio: () => false,
    isQueueItemImage: () => false,
    scripturePresentation: { state: { status: "idle" } }, hasAudienceOutputSelected: () => true,
    syncStageContentFromQueueItem: async () => {},
    queueItemSupportsCueStartTime: () => true, showGnomeToast() {},
    createMediaWindow: async options => {
      s.starts++;
      s.startedAt = options.startTime;
      coordinator.bindWindow(42);
      coordinator.activatePlayback("new");
      return true;
    },
  });
  loadFunctions(s, playback, ["playCurrentQueueItem", "reopenAudienceWindowForTransition"]);
  return { s, coordinator, item: s.mediaQueue[0] };
}

test("a failed preview during a close/reopen switch releases the queue transport", async () => {
  const { s, coordinator, item } = switchHarness();
  s.loadQueueItemIntoControlWindow = async () => false;
  coordinator.setPendingClose(coordinator.begin(item));
  s.pendingQueueSwitchIndex = 0;
  await s.handleMediaWindowClosed(null, 17);
  assert.equal(s.starts, 0);
  assert.equal(s.isQueuePlaying, false);
  assert.equal(s.isPlaying, false);
  assert.equal(s.pendingQueueSwitchIndex, null);
  assert.equal(coordinator.isTransitioningItem(item), false);
});

test("a missing audience window resumes the pending switch exactly once at its cue point", async () => {
  const { s, coordinator, item } = switchHarness();
  const token = coordinator.begin(item);
  s.closeActiveMediaWindowNow = async () => false;
  await s.reopenAudienceWindowForTransition(token, 7);
  assert.equal(s.starts, 1);
  assert.equal(s.startedAt, 7);
  assert.equal(s.pendingQueueSwitchIndex, null);
  await s.handleMediaWindowClosed(null, 17);
  assert.equal(s.starts, 1);
  assert.equal(coordinator.activePlaybackId(), "new");
});

test("a close/reopen Scripture take confirms the same revision on both outputs", async () => {
  const { s, coordinator, item } = switchHarness();
  const outputs = [];
  Object.assign(s, {
    isQueueItemBible: () => true, resolvedBibleEntryForItem: async () => ({ reference: "John 3:16" }),
    hasLowerThirdOutputSelected: () => true, beginScriptureTake: () => 8,
    updateLowerThirdForSupportedScheduleItem: async (_, revision) => { outputs.push(["lower", revision]); return true; },
    createMediaWindow: async options => { outputs.push(["audience", options.presentationRevision]); return true; },
    confirmScriptureTake: (revision, roles) => outputs.push(["confirm", revision, roles.audience, roles.lowerThird]),
  });
  coordinator.setPendingClose(coordinator.begin(item));
  s.pendingQueueSwitchIndex = 0;
  await s.handleMediaWindowClosed(null, 17);
  assert.deepEqual(outputs, [["lower", 8], ["audience", 8], ["confirm", 8, true, true]]);
});

for (const type of ["bible", "song"]) {
  test("reopening a lower-third-only " + type + " cue initializes its stage notes once", async () => {
    const { s, coordinator, item } = switchHarness();
    const stage = [];
    Object.assign(item, { type, notes: "Next cue" });
    Object.assign(s, {
      isQueueItemBible: () => type === "bible", isQueueItemSong: () => type === "song",
      resolvedBibleEntryForItem: async () => ({ reference: "John 3:16" }),
      hasAudienceOutputSelected: () => false, hasLowerThirdOutputSelected: () => true,
      beginScriptureTake: () => 8, confirmScriptureTake() {},
      updateLowerThirdForSupportedScheduleItem: async () => true,
      syncStageContentFromQueueItem: async cue => stage.push(cue.notes),
    });
    coordinator.setPendingClose(coordinator.begin(item));
    s.pendingQueueSwitchIndex = 0;
    await s.handleMediaWindowClosed(null, 17);
    assert.deepEqual(stage, ["Next cue"]);
    assert.equal(s.starts, 0);
  });
}

test("an automatic video-to-audio switch survives a close event arriving before the IPC reply", async () => {
  const { s, coordinator, item } = switchHarness();
  const entered = deferred();
  const audio = deferred();
  let closing;
  Object.assign(item, { path: "/track.mp3", type: "audio" });
  Object.assign(s, {
    queueSlipstreamTransitionInProgress: false, activeMediaWindowContentType: "video",
    activeLiveStream: false, isQueueItemPptx: () => false, isQueueItemAudio: () => true,
    resolveQueueItemMediaPath: async item => item.path, beginPreviewForwardingSuppression() {},
    endPreviewForwardingSuppression() {}, isLiveStream: () => false,
    closeActiveMediaWindowNow: async () => {
      s.isActiveMediaWindowCache = false;
      closing = s.handleMediaWindowClosed(null, 17);
      await entered.promise;
      return true;
    },
    playAudioOnlyLocally: async (time, isCurrent) => {
      entered.resolve();
      await audio.promise;
      return isCurrent();
    },
  });
  loadFunctions(s, playback, ["slipstreamQueueItemAtIndex"]);
  assert.equal(await s.slipstreamQueueItemAtIndex(0), true);
  assert.equal(coordinator.isTransitioningItem(item), true);
  audio.resolve();
  await closing;
  assert.equal(s.isQueuePlaying, true);
  assert.equal(coordinator.isTransitioningItem(item), false);
});

for (const phase of [
  "closeBibleLowerThirdOutput", "restorePreviewCueAfterPresentationStopped",
  "restoreWorkspacePreviewForQueueItem", "restoreStagedPreviewPlayback",
]) {
  for (const rejects of [false, true]) {
    test(`old audience cleanup ${rejects ? "rejection" : "completion"} cannot change replacement playback during ${phase}`, async () => {
      const { s, pending, entered } = closeHarness(phase);
      const stopping = s.stopQueuePresentationUserClosed();
      await entered.promise;
      await s.playMedia();
      assert.equal(s.starts, 1, "Present starts a replacement while old cleanup awaits");
      if (rejects) pending.reject(new Error("obsolete cleanup failed"));
      else pending.resolve(true);
      await stopping;
      assert.equal(s.isPlaying, true);
      assert.equal(s.isQueuePlaying, true);
      assert.equal(s.isActiveMediaWindowCache, true);
      assert.equal(s.activeResolvedMediaFile, "/new.mp4");
      assert.equal(s.activePreviewResolvedMediaFile, "/new.mp4");
      assert.equal(s.saved, 0);
      assert.equal(s.resets, 0);
    });
  }
}

test("current audience cleanup still restores and saves its cue", async () => {
  const { s, pending, entered } = closeHarness("closeBibleLowerThirdOutput");
  s.restorePreviewCueAfterPresentationStopped = async () => true;
  const stopping = s.stopQueuePresentationUserClosed();
  await entered.promise;
  pending.resolve(true);
  await stopping;
  assert.equal(s.isPlaying, false);
  assert.equal(s.isActiveMediaWindowCache, false);
  assert.equal(s.activeResolvedMediaFile, "");
  assert.equal(s.saved, 1);
});

test("current audience cleanup failures still reach the close-event caller", async () => {
  const { s, pending, entered } = closeHarness("restorePreviewCueAfterPresentationStopped");
  const stopping = s.stopQueuePresentationUserClosed();
  await entered.promise;
  pending.reject(new Error("current cleanup failed"));
  await assert.rejects(stopping, /current cleanup failed/);
});

for (const emptyInput of [false, true]) {
  test(`header Stop survives a failed Show Now with ${emptyInput ? "empty" : "schedule"} input`, async () => {
    const { s, pending, entered } = closeHarness("closeBibleLowerThirdOutput");
    const sends = [];
    Object.assign(s, {
      liveAudio: null, playingMediaAudioOnly: false, isActiveMediaWindow: () => s.isActiveMediaWindowCache,
      send: (...args) => sends.push(args), syncPreviewAudioTrackState() {},
    });
    if (emptyInput) s.mediaPlayerInputState.filePaths = [];
    s.video.pause = () => {};
    const stopping = s.playMedia();
    await entered.promise;
    await s.audiencePlaybackCoordinator.runShowNow(["song", "missing"], async () => false);
    pending.resolve(true);
    await stopping;
    assert.equal(s.isPlaying, false);
    assert.equal(s.isQueuePlaying, false);
    assert.equal(s.isActiveMediaWindowCache, false);
    assert.deepEqual(sends, [["close-media-window", 0]]);
  });

  test(`header Stop cannot close a newer take with ${emptyInput ? "empty" : "schedule"} input`, async () => {
    const { s, pending, entered } = closeHarness("closeBibleLowerThirdOutput");
    const sends = [];
    const item = s.mediaQueue[0];
    Object.assign(s, {
      liveAudio: null, playingMediaAudioOnly: false, isActiveMediaWindow: () => true,
      send: (...args) => sends.push(args),
      isScheduleItemCurrentlyPlayable: () => true,
      pendingQueueSwitchIndex: null, queueSlipstreamTransitionInProgress: false,
      isAudienceLogoHoldActive: () => false,
      ensurePendingMediaUpdateApproved: async () => true,
      setSelectedQueueAnchor() {}, hideMediaLibraryWorkspaceForSchedulePreview() {}, syncPreviewStackSurface() {},
      queueItemSupportsCueStartTime: () => true, normalizedQueueItemCueStartTime: (_item, time) => time,
      isAudioOnlyQueuePresentationActive: () => false,
      slipstreamQueueItemAtIndex: async (_index, { transitionToken }) => {
        s.audiencePlaybackCoordinator.activatePlayback("replacement");
        s.audiencePlaybackCoordinator.complete(transitionToken);
        Object.assign(s, { isPlaying: true, isQueuePlaying: true, activeMediaWindowContentType: "video" });
        return true;
      },
    });
    if (emptyInput) s.mediaPlayerInputState.filePaths = [];
    s.video.pause = () => { throw new Error("obsolete Stop paused replacement"); };
    loadFunctions(s, playback, ["takeQueueItemLive"]);
    const stopping = s.playMedia();
    await entered.promise;
    await s.takeQueueItemLive(s.mediaQueue.indexOf(item));
    pending.resolve(true);
    await stopping;
    assert.equal(s.isPlaying, true);
    assert.equal(s.isQueuePlaying, true);
    assert.equal(s.isActiveMediaWindowCache, true);
    assert.equal(s.activeMediaWindowContentType, "video");
    assert.equal(s.audiencePlaybackCoordinator.activePlaybackId(), "replacement");
    assert.equal(s.saved, 0);
    assert.deepEqual(sends, []);
  });
}

for (const outcome of ["same song window", "committed switch", "rejected switch"]) {
  test("Stop respects the actual outcome of a later take: " + outcome, async () => {
    const { s, pending, entered } = closeHarness("closeBibleLowerThirdOutput");
    const coordinator = s.audiencePlaybackCoordinator;
    const sends = [];
    Object.assign(s, {
      liveAudio: null, playingMediaAudioOnly: false, isActiveMediaWindow: () => s.isActiveMediaWindowCache,
      send: (...args) => sends.push(args), syncPreviewAudioTrackState() {},
    });
    s.video.pause = () => {};
    const stopping = s.playMedia();
    await entered.promise;
    if (outcome === "same song window") {
      await coordinator.runShowNow(["song", "next"], async () => true);
    } else {
      coordinator.stagePlayback("replacement");
    }
    pending.resolve(true);
    await new Promise(setImmediate);
    assert.deepEqual(sends, []);
    if (outcome === "committed switch") coordinator.commitStagedPlayback("replacement");
    if (outcome === "rejected switch") coordinator.discardStagedPlayback("replacement");
    await stopping;
    const stopped = outcome === "rejected switch";
    assert.equal(s.isPlaying, !stopped);
    assert.equal(s.isActiveMediaWindowCache, !stopped);
    assert.deepEqual(sends, stopped ? [["close-media-window", 0]] : []);
  });
}

for (const laterTake of [false, true]) {
  test(`current header Stop closes output; metadata ${laterTake ? "ignores a later take" : "saves the stopped cue"}`, async () => {
    const { s, pending, entered } = closeHarness("closeBibleLowerThirdOutput");
    const metadata = deferred();
    const sends = [];
    Object.assign(s, {
      liveAudio: null, playingMediaAudioOnly: false, isActiveMediaWindow: () => true,
      send: (...args) => sends.push(args),
      waitForMetadata: () => metadata.promise,
      syncPreviewAudioTrackState() {},
      console,
    });
    s.video.pause = () => {};
    const stopping = s.playMedia();
    await entered.promise;
    s.previewElementSourceMatchesMediaFile = () => false;
    pending.resolve(true);
    await stopping;
    assert.equal(s.isPlaying, false);
    assert.equal(s.isQueuePlaying, false);
    assert.equal(s.isActiveMediaWindowCache, false);
    assert.deepEqual(sends, [["close-media-window", 0]]);
    if (laterTake) s.audiencePlaybackCoordinator.begin(s.mediaQueue[0]);
    metadata.resolve();
    await metadata.promise;
    assert.equal(s.saved, laterTake ? 0 : 1);
  });
}

const bibleOutputs = await readFile(new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url), "utf8");

function scriptureOutputHarness() {
  const lookups = [];
  const fonts = [];
  const messages = [];
  const fontsEntered = deferred();
  const s = {
    audiencePlaybackCoordinator: new PlaybackTransitionCoordinator(),
    lowerThirdOutputUpdateToken: 0, bibleLowerThirdOutputActive: false,
    mediaSourceSupportsLowerThird: () => true, hasLowerThirdOutputSelected: () => true,
    isBibleLowerThirdFeatureEnabled: () => true, isQueueItemBible: () => true,
    resolvedBibleEntryForItem: () => { const job = deferred(); lookups.push(job); return job.promise; },
    selectedDisplayValueFromSelect: () => "display",
    nextLowerThirdOutputUpdateToken: () => ++s.lowerThirdOutputUpdateToken,
    waitForBibleLowerThirdFonts: () => {
      const job = deferred();
      fonts.push(job);
      fontsEntered.resolve();
      return job.promise;
    },
    scripturePresentation: { isCurrentRevision: () => true },
    buildBibleLowerThirdOutputMessage: () => ({ chromaKeyColor: "#00ff00" }),
    SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR: "#00ff00", bibleQueuePath: () => "bible://test",
    invoke: async () => 42, updateClearLiveTextButtonState() {},
    sendBibleLowerThirdTextToOutput: async (entry) => { messages.push(entry.text); return true; },
    setSharedRendererState: (patch) => Object.assign(s, patch), console,
  };
  vm.createContext(s);
  loadFunctions(s, outputs, ["updateLowerThirdForSupportedScheduleItem"]);
  loadFunctions(s, bibleOutputs, ["ensureBibleLowerThirdOutput"]);
  return { s, lookups, fonts, messages, fontsEntered };
}

for (const supersession of ["clear", "take", "stop", "lookup"]) {
  test(`Scripture lookup superseded by ${supersession} cannot reopen lower third`, async () => {
    const { s, lookups, fonts, messages, fontsEntered } = scriptureOutputHarness();
    const first = s.updateLowerThirdForSupportedScheduleItem({});
    let second;
    if (supersession === "clear") s.lowerThirdOutputUpdateToken++;
    if (supersession === "take") s.audiencePlaybackCoordinator.begin({});
    if (supersession === "stop") s.audiencePlaybackCoordinator.cancel();
    if (supersession === "lookup") second = s.updateLowerThirdForSupportedScheduleItem({});
    lookups[0].resolve({ text: "OLD" });
    assert.equal(await first, false);
    assert.equal(fonts.length, 0);
    assert.equal(s.bibleLowerThirdOutputActive, false);
    if (second) {
      lookups[1].resolve({ text: "NEW" });
      await fontsEntered.promise;
      fonts[0].resolve();
      assert.equal(await second, true);
      assert.deepEqual(messages, ["NEW"]);
    } else assert.deepEqual(messages, []);
  });
}

test("a take during lower-third font loading still supersedes the resolved Scripture", async () => {
  const { s, lookups, fonts, messages, fontsEntered } = scriptureOutputHarness();
  const updating = s.updateLowerThirdForSupportedScheduleItem({});
  lookups[0].resolve({ text: "OLD" });
  await fontsEntered.promise;
  s.audiencePlaybackCoordinator.begin({});
  fonts[0].resolve();
  assert.equal(await updating, false);
  assert.equal(s.bibleLowerThirdOutputActive, false);
  assert.deepEqual(messages, []);
});

test("a take during close dispatch prevents obsolete close recovery", async () => {
  const coordinator = new PlaybackTransitionCoordinator();
  const s = {
    audiencePlaybackCoordinator: coordinator,
    tracePlayback() {}, isQueuePlaying: true, mediaPlaybackEndedPending: false,
    userStopPresentationPending: false, pendingQueueSwitchIndex: null, currentQueueIndex: 0,
    loopEnabledForLiveMedia: () => false, playbackStateSyncGeneration: 0,
    resolveQueuePresentationVideo() {}, video: null, finishProjectionPlaybackStartupSync() {},
    restoreLivePreviewMirrorMuteState() {}, stopNetworkPreviewRtcCapture() {}, stopStreamRendererPreviewCapture() {},
    resetAudienceOutputHold() {}, clearSongShowNowPresentation() {},
    setSharedRendererState: (patch) => Object.assign(s, patch),
  };
  vm.createContext(s);
  loadFunctions(s, playback, ["handleMediaWindowClosed"]);
  const closing = s.handleMediaWindowClosed(null, 1);
  const replacement = coordinator.begin({ path: "/new.mp4" });
  coordinator.activatePlayback("replacement");
  s.activeMediaWindowContentType = "video";
  await closing;
  assert.equal(coordinator.owns(replacement), true);
  assert.equal(coordinator.activePlaybackId(), "replacement");
  assert.equal(s.activeMediaWindowContentType, "video");
});

for (const outcome of ["acknowledged", "rejected", "current"]) {
  test(`lower-third clear ${outcome} cannot overwrite newer text`, async () => {
    const pending = deferred();
    const messages = [];
    const s = {
      lowerThirdOutputUpdateToken: 0, activeLowerThirdContentType: "song",
      scripturePresentation: { state: { status: "idle" } }, clearSongLowerThirdLiveKey() {},
      bibleDesignerState: {}, SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR: "#00ff00",
      lastLowerThirdBibleTextMessage: { text: "OLD" }, bibleLowerThirdOutputActive: true,
      mediaSourceSupportsLowerThird: () => false,
      lowerThirdKeyOnlyMessage: () => ({ text: "", chromaKeyColor: "#00ff00" }),
      send() {}, invoke: () => pending.promise, renderSongLowerThirdControls() {},
      sendBibleLowerThirdTextMessage: (message) => messages.push(message),
      console: { error() {}, warn() {} }, setSharedRendererState: (patch) => Object.assign(s, patch),
    };
    vm.createContext(s);
    loadFunctions(s, outputs, ["clearLowerThirdForUnsupportedMediaSource"]);
    const clearing = s.clearLowerThirdForUnsupportedMediaSource({ type: "video" });
    if (outcome !== "current") {
      s.lowerThirdOutputUpdateToken++;
      s.activeLowerThirdContentType = "song";
      messages.push({ text: "NEW SONG" });
    }
    if (outcome === "rejected") pending.reject(new Error("old renderer closed"));
    else pending.resolve(true);
    assert.equal(await clearing, outcome === "current");
    assert.equal(messages.length, 1);
    assert.equal(messages[0].text, outcome === "current" ? "" : "NEW SONG");
    assert.equal(s.activeLowerThirdContentType, outcome === "current" ? null : "song");
  });
}

function stageHarness() {
  const openings = [];
  const commands = [];
  const s = {
    stageSessionIdCache: "session", stageContentCache: {}, stageLayerRevisions: new Map(),
    document: { getElementById: (id) => ({ value: id === "stageMessageText" ? s.message : "display" }) },
    message: "FIRST", open: false, showGnomeToast() {}, updateStageStatusUi() {}, console,
    stageStatusGate: createLatestRequestGate(),
    createOutputCommand: (command) => command,
    setSharedRendererState: (patch) => Object.assign(s, patch),
    invoke: async (channel, command) => {
      if (channel === "create-stage-window") {
        const opening = deferred();
        openings.push(opening);
        return opening.promise;
      }
      if (channel === "get-output-status") return { sessionId: "session", stage: { window: s.open ? "open" : "closed" } };
      assert.equal(channel, "stage-output-command");
      commands.push(command);
      return { delivered: s.open, reason: s.open ? undefined : "stage-closed" };
    },
  };
  vm.createContext(s);
  loadFunctions(s, outputs, ["nextStageRevision", "sendStageLayer", "refreshStageStatus", "ensureStageOutput", "showPrivateStageMessage", "clearPrivateStageMessage"]);
  return { s, openings, commands };
}

test("private-stage Clear cancels Show awaiting stage creation", async () => {
  const { s, openings, commands } = stageHarness();
  const showing = s.showPrivateStageMessage();
  await s.clearPrivateStageMessage();
  s.open = true;
  openings[0].resolve({ id: 1, sessionId: "session" });
  assert.equal(await showing, false);
  assert.deepEqual(commands.filter((command) => command.layer === "privateMessage").map((command) => command.type), ["layer.clear"]);
});

test("overlapping private-stage Shows publish only the newest message", async () => {
  const { s, openings, commands } = stageHarness();
  const first = s.showPrivateStageMessage();
  s.message = "SECOND";
  const second = s.showPrivateStageMessage();
  s.open = true;
  openings[1].resolve({ id: 1, sessionId: "session" });
  assert.equal(await second, true);
  openings[0].resolve({ id: 1, sessionId: "session" });
  assert.equal(await first, false);
  assert.deepEqual(commands.filter((command) => command.layer === "privateMessage").map((command) => command.payload.message), ["SECOND"]);
});

test("current private-stage Show and Clear retain their reserved revisions", async () => {
  const { s, openings, commands } = stageHarness();
  const showing = s.showPrivateStageMessage();
  s.open = true;
  openings[0].resolve({ id: 1, sessionId: "session" });
  assert.equal(await showing, true);
  assert.equal(await s.clearPrivateStageMessage(), true);
  const privateCommands = commands.filter((command) => command.layer === "privateMessage");
  assert.deepEqual(privateCommands.map((command) => command.type), ["layer.set", "layer.clear"]);
  assert.ok(privateCommands[1].revision > privateCommands[0].revision);
});
