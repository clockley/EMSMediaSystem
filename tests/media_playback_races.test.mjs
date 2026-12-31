import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";
import { createMediaWatchIdentityRegistry } from "../src/shared/media-watch-identity.mjs";

const [runtimeSource, playbackSource, mediaLoopSource, scheduleSource] = await Promise.all([
  readFile(new URL("../src/control-window/app-media-runtime.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-presentation-playback.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-media-loop.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url), "utf8"),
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
  const renderer = await readFile(new URL("../src/control-window/app-renderer.mjs", import.meta.url), "utf8");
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

test("Show Now sends text to the audience even with an audio-only preview loaded", async () => {
  const code = functionSource(runtimeSource, "async function createMediaWindow(", "\nexport {");
  const coordinator = new PlaybackTransitionCoordinator();
  const entry = { message: "Test verse" };
  let displayed;
  const state = vm.createContext({
    audiencePlaybackCoordinator: coordinator, createAudiencePlaybackId: () => "text",
    video: { volume: 1, currentTime: 0 }, audioOnlyFile: true, playAudioOnlyLocally: assert.fail,
    mediaQueue: [], currentQueueIndex: -1, currentMode: 1, MEDIAPLAYER: 1, STREAMPLAYER: 2,
    performance, itc: 0, playbackTraceEnabled: false, isActiveMediaWindow: () => false,
    document: { getElementById: id => id === "dspSelct" ? { value: "display" } : null },
    setSharedRendererState: patch => Object.assign(state, patch),
    networkPreviewMirrorLiveEdgeMatches: () => false, isQueueItemBible: () => true,
    isQueueItemSong: () => false, loopEnabledForLiveMedia: () => false,
    consumePendingCueVolume() {}, syncMediaLoopState() {}, validMediaStartTime: value => value,
    syncPreviewAudioTrackState() {}, queueBiblePreviewMediaWindowSizeRefresh() {},
    async invoke(channel, options) {
      if (channel === "get-system-time") return { systemTime: 1, ipcTimestamp: Date.now() };
      assert.equal(channel, "create-media-window");
      assert.ok(options.webPreferences.additionalArguments.includes("__isText"));
      return 42;
    },
    activateAudiencePlayback: async launch => ({ ok: true, activation: await launch() }),
    beginLiveMediaWindowEpoch: id => coordinator.activatePlayback(id),
    sendBibleTextToOutput: async text => { displayed = text; return true; },
    send() {}, networkPreviewUsesRendererCapture: () => false, refreshPreviewControlsForCurrentMedia() {},
    clearSongShowNowPresentation() {}, updateClearLiveTextButtonState() {}, updateOutputHoldButtonStates() {},
    syncAudienceOutputHoldAfterPresentationStart() {}, syncStreamRendererPreviewCapture() {},
  });
  vm.runInContext(code, state);
  const started = await state.createMediaWindow({
    transientText: true, textItem: { path: "bible://test" }, resolvedBibleEntry: entry,
  });
  assert.equal(started, true);
  assert.equal(displayed, entry);
  assert.equal(state.activeMediaWindowContentType, "bible");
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
  const renderer = await readFile(new URL("../src/control-window/app-renderer.mjs", import.meta.url), "utf8");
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
  const renderer = await readFile(new URL("../src/control-window/app-renderer.mjs", import.meta.url), "utf8");
  const boundary = functionSource(renderer, "function nextQueueBoundaryIndex(", "function rememberLivePreviewMirrorMuteState(");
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
  test(`a late ${action} reply cannot restore the previous audio source`, async () => {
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
    vm.runInContext(functionSource(mediaLoopSource, "async function resolveQueueItemMediaPath(", "async function resolveQueueMediaPathByPath("), context);
    const resolving = context.resolveQueueItemMediaPath(item);
    if (action === "pin-media-source") item.path = "/music/relinked.wav";
    item.liveSource.snapshotId = "new";
    first.resolve(action === "pin-media-source" ? { resolvedPath: "/staged/old.wav" } : "/staged/old.wav");
    assert.equal(await resolving, "/staged/new.wav");
    assert.deepEqual(calls, [action, "resolve-staged-media-path"]);
  });
}

test("repinning invalidates old preflight results and warning acknowledgements", () => {
  const item = {
    path: "/music/source.m4a", lastPreflightWarningFingerprint: "acknowledged",
    liveSource: { mode: "linked", snapshotId: "old" },
  };
  const latestPreflightByItem = new WeakMap([[item, {}]]);
  const context = vm.createContext({
    latestPreflightByItem, classifyQueueMediaType: () => "audio",
    normalizeLiveSource: (_path, source) => source,
  });
  vm.runInContext(
    functionSource(mediaLoopSource, "function applyPinnedMediaSource(", "function mediaPinPayloadForItem(") +
    functionSource(mediaLoopSource, "function mediaPinStillCurrent(", "async function resolveQueueMediaPathByPath("),
    context,
  );
  const request = { path: item.path, liveSource: { ...item.liveSource } };
  const newPin = { liveSource: { mode: "linked", snapshotId: "new" } };
  assert.equal(context.applyPinnedMediaSource(item, newPin, { request }), true);
  assert.equal(item.lastPreflightWarningFingerprint, undefined);
  assert.equal(latestPreflightByItem.has(item), false);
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
