import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";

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
    queueIndexInRange: () => true, queueItemCueStartTime: () => 0, pptxRegex: /\.pptx$/,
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

test("a take during close-dialog dismissal prevents obsolete close recovery", async () => {
  const pending = deferred();
  const coordinator = new PlaybackTransitionCoordinator();
  const s = {
    audiencePlaybackCoordinator: coordinator,
    tracePlayback() {}, isQueuePlaying: true, mediaPlaybackEndedPending: false,
    userStopPresentationPending: false, pendingQueueSwitchIndex: null, currentQueueIndex: 0,
    loopEnabledForLiveMedia: () => false, playbackStateSyncGeneration: 0,
    resolveQueuePresentationVideo() {}, video: null, finishProjectionPlaybackStartupSync() {},
    restoreLivePreviewMirrorMuteState() {}, stopNetworkPreviewRtcCapture() {}, stopStreamRendererPreviewCapture() {},
    resetAudienceOutputHold() {}, clearSongShowNowPresentation() {}, invoke: () => pending.promise,
    setSharedRendererState: (patch) => Object.assign(s, patch),
  };
  vm.createContext(s);
  loadFunctions(s, playback, ["handleMediaWindowClosed"]);
  const closing = s.handleMediaWindowClosed(null, 1);
  const replacement = coordinator.begin({ path: "/new.mp4" });
  coordinator.activatePlayback("replacement");
  s.activeMediaWindowContentType = "video";
  pending.resolve();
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
      scripturePresentation: { state: { status: "idle" } }, songLowerThirdState: { liveKey: "old" },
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
  loadFunctions(s, outputs, ["nextStageRevision", "sendStageLayer", "ensureStageOutput", "showPrivateStageMessage", "clearPrivateStageMessage"]);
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
