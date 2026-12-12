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
