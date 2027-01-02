import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";
import {
  clampMediaTime, clampQueueStartTime, mediaSourceAsLocalPath, previewPlayheadTime,
} from "../src/shared/app-media-utils.mjs";
import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";
import { syncPreviewMediaAudioTracks } from "../src/shared/preview-audio-tracks.mjs";
import { isLiveStream, isNetworkStreamSource } from "../src/control-window/app-media-kind.mjs";
import { generateMediaFormHTML } from "../src/shared/app-ui-templates.mjs";

test("the schedule uses the timeline for seeking and keeps advance modes and notes", () => {
  const html = generateMediaFormHTML();
  assert.match(html, /<input type="range"[^>]*id="timeline"/);
  assert.doesNotMatch(html, /id="(?:startTimeControls|startSeconds|setStart|resetStart)"/);
  assert.match(html, /data-queue-start-mode="manual"/);
  assert.match(html, /data-queue-start-mode="auto"/);
  assert.match(html, /id="queueNoteEditor"/);
});

const sourceFiles = await Promise.all([
  "app-queue-items.mjs", "app-queue-playback.mjs", "app-preview-playback.mjs",
  "app-queue-queries.mjs", "app-loop-state.mjs", "app-media-queries.mjs", "app-schedule-view.mjs",
  "app-media-runtime.mjs", "app-presentation-playback.mjs",
  "app-operator-chrome.mjs", "app-logo-hold.mjs", "app-schedule-controller.mjs",
  "app-preview-surfaces.mjs", "app-media-library-workspace.mjs",
].map((name) => readFile(new URL(`../src/control-window/${name}`, import.meta.url), "utf8")));

// Execute complete production functions, without importing the renderer's DOM boot sequence.
function productionFunction(name) {
  const pattern = new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m");
  for (const source of sourceFiles) {
    const match = source.match(pattern);
    if (match) return match[0];
  }
  throw new Error(`Missing production function ${name}`);
}

class Element {
  constructor() {
    this.listeners = new Map();
    this.currentTime = 0;
    this.duration = 120;
    this.readyState = 1;
    this.paused = true;
    this.src = "file:///clip.mp4";
    this.volume = 0.8;
    this.style = { setProperty() {} };
    this.dataset = {};
    this.hidden = false;
    this.isConnected = true;
  }
  addEventListener(name, callback, options = {}) {
    const handlers = this.listeners.get(name) || [];
    handlers.push({ callback, once: options.once });
    this.listeners.set(name, handlers);
  }
  removeEventListener(name, callback) {
    this.listeners.set(name, (this.listeners.get(name) || []).filter((entry) => entry.callback !== callback));
  }
  emit(name) {
    for (const entry of [...(this.listeners.get(name) || [])]) {
      if (entry.once) this.removeEventListener(name, entry.callback);
      entry.callback({ target: this, preventDefault() {}, stopPropagation() {} });
    }
  }
  pause() { this.paused = true; }
  async play() { this.playedAt = this.currentTime; this.paused = false; }
  load() { this.currentTime = 0; }
  removeAttribute(name) { if (name === "src") this.src = ""; }
  matches() { return true; }
}

function harness({ audio = false, cue = false, paused = true } = {}) {
  const main = new Element();
  const previewAudio = new Element();
  const previewCueVideo = new Element();
  const liveAudio = new Element();
  liveAudio.src = "";
  const item = { path: audio ? "/clip.mp3" : "/clip.mp4", type: audio ? "audio" : "video", duration: 120, cueStartTime: 0 };
  main.src = `file://${item.path}`;
  const controlMedia = cue ? audio ? previewAudio : previewCueVideo : main;
  controlMedia.paused = paused;
  const elements = new Map([["preview", main]]);
  const document = new Element();
  document.getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  document.querySelector = () => null;
  const state = {
    console, document, window: { setTimeout, clearTimeout }, queueMicrotask,
    AbortController, performance, clampMediaTime, clampQueueStartTime, previewPlayheadTime,
    audienceActive: false, activeMediaWindowContentType: null, sent: [], pidSeeking: false,
    audiencePlaybackCoordinator: new PlaybackTransitionCoordinator(),
    mediaQueue: [item], currentQueueIndex: 0, previewCueIndex: cue ? 0 : -1,
    previewAudioCueIndex: cue && audio ? 0 : -1,
    previewCueVideoIndex: cue && !audio ? 0 : -1,
    previewSeek: null, previewLoadToken: 0,
    LIVE_COMMANDS: { GO_LIVE: "go-live" },
    pendingQueueSwitchIndex: null, queueSlipstreamTransitionInProgress: false,
    logoHoldStagedPlayback: false,
    isAnyAudienceHoldActive: () => false,
    isAudioOnlyQueuePresentationActive: () => false,
    ensurePendingMediaUpdateApproved: async () => true,
    backgroundOnlyReleaseForTake: () => undefined,
    video: main, previewAudio, previewCueVideo, liveAudio,
    currentMode: "media", MEDIAPLAYER: "media", STREAMPLAYER: "stream",
    mediaFile: item.path, activePreviewResolvedMediaFile: item.path,
    mediaPlayerInputState: { filePaths: [item.path] },
    isPlaying: false, isQueuePlaying: false, audioOnlyFile: audio, bibleLowerThirdOutputActive: false,
    playingMediaAudioOnly: false, liveAudioQueueIndex: -1, liveStartToken: 0,
    startTime: 0, presentationStartInProgress: false,
    networkPreviewMirrorLiveEdge: false, networkPreviewMirrorSource: "",
    networkPreviewCueLiveEdge: false, networkPreviewCueSource: "",
    scripturePresentation: { state: { status: "idle" } },
    setSharedRendererState: (patch) => Object.assign(state, patch),
    isQueueItemAudio: (entry) => entry?.type === "audio",
    isQueueItemVideo: (entry) => entry?.type === "video",
    isQueueItemBible: () => false, isQueueItemSong: () => false,
    isQueueItemImage: () => false, isQueueItemPptx: () => false,
    queueItemIsLiveEdgeStream: () => false,
    isActiveMediaWindow: () => state.audienceActive,
    isLocalAppWindowPresentationActive: () => false,
    isPreviewWorkspaceOverlayVisible: () => false,
    previewShowsSameClipAsPath: () => true,
    networkPreviewUsesRendererCapture: () => false,
    isNetworkVideoPreviewCueActive: () => false,
    queueItemHidesNetworkScrubber: () => false,
    networkPreviewSourceHidesScrubber: () => false,
    currentQueuePreviewItem: () => item,
    previewTransportLoadIsPending: () => false,
    ensurePreviewCueVideoElement: () => previewCueVideo,
    ensurePreviewAudioElement: () => previewAudio,
    ensureLiveAudioElement: () => liveAudio,
    nextLiveStartToken: () => ++state.liveStartToken,
    isFileBackedMediaPath: () => true,
    resolveQueueItemMediaPath: async (entry) => entry.path,
    pathToMediaUrl: (path) => `file://${path}`,
    mediaSourceAsLocalPath,
    queueItemMediaCacheBust: () => "",
    waitForLoadedMetadata: async () => {},
    loopTargetEnabled: () => false,
    liveLoopTarget: () => null,
    currentPreviewSourcePath: () => item.path,
    isLikelyAudioItem: () => audio,
    mediaElementLoadedAudioOnly: () => audio,
    mediaElementComparableSource: (element) => element.src,
    previewElementSourceMatchesMediaFile: () => false,
    isImg: () => false,
    isLiveStream: () => false,
    isNetworkStreamSource: () => false,
    isScheduleItemCurrentlyPlayable: () => true,
    queueItemNeedsPendingUpdateApproval: () => false,
    hasAudienceOutputSelected: () => true,
    syncStageContentFromQueueItem: async () => {},
    // Reloading the preview is a real transition boundary: it loses currentTime.
    loadQueueItemIntoControlWindow: async () => { main.load(); },
    createMediaWindow: async (options) => {
      state.outputStartTime = options.startTime;
      state.outputSeekOnly = options.seekOnly;
      return true;
    },
    saveMediaFile: () => { state.nextPreviewLoadToken(); state.startTime = 0; main.load(); },
    clearCueAfterTake: () => { state.previewCueIndex = -1; },
    toggleLocalAudioOnlyPlaybackFromControls: async () => false,
    removeFileProtocol: (value) => value,
    pidController: {
      reset() { state.pidResetCount = (state.pidResetCount || 0) + 1; },
    },
    send: (...args) => { state.sent.push(args); },
  };
  for (const name of [
    "renderQueue", "updatePreviewCueUI", "updateQueueItemCueStartDisplay",
    "scheduleAutosaveProjectState", "paintTransportTimeDisplay", "bindTransportTimeDisplay",
    "disableNativeVideoControls", "syncMediaLoopState", "updateLoopControlState",
    "updateDynUI", "resolveQueuePresentationVideo", "hidePptxPreview", "cancelPendingPptxPreviewLoad",
    "releaseOutputHoldsForRecovery", "setSelectedQueueAnchor",
    "hideMediaLibraryWorkspaceForSchedulePreview", "syncPreviewStackSurface",
    "clearLowerThirdForUnsupportedMediaSource", "closeBibleLowerThirdOutput", "consumePendingCueVolume",
    "syncPreviewAudioTrackState", "addFilenameToTitlebar", "refreshLiveAudioControls",
    "syncPreviewMediaAfterPresentationStateChange", "updateTimestamp",
  ]) state[name] = () => {};
  vm.createContext(state);
  const names = [
    "queueItemSupportsCueStartTime", "queueItemCueStartTime", "normalizedQueueItemCueStartTime",
    "validMediaStartTime", "previewMediaForQueueItem", "presentationStartTimeForQueueItem", "rememberPreviewSeek", "clearPreviewSeekForItem",
    "nextPreviewLoadToken", "liveTakeTarget", "executeLiveCommand",
    "releaseOutputHoldsAndGoLiveQueueIndex", "takeQueueItemLive",
    "currentPreviewCue", "isAudioPreviewCueActive", "isVideoPreviewCueActive",
    "getPreviewControlMediaElement", "queueStartIndexForPresent", "isQueuePresentationActive",
    "isPreparingSeparateCue", "activePresentationOwnsPreviewAudio", "mediaSourcesMatch", "normalizeMediaPathForCompare",
    "setCueStartTime", "seekMedia", "previewMediaControlsLiveProjection",
    "setupCustomMediaControls", "runPresentationStart",
    "playMedia", "playCurrentQueueItem", "playAudioOnlyLocally",
  ];
  vm.runInContext(names.map(productionFunction).join("\n"), state);
  state.setupCustomMediaControls();
  return { state, item, main, controlMedia, liveAudio, elements };
}

function installPreviewTrackSync(state) {
  state.activePresentationOwnsPreviewAudio = () => state.isPlaying || state.audienceActive;
  state.shouldSuppressPreviewForwarding = () => false;
  state.syncPreviewMediaAudioTracks = syncPreviewMediaAudioTracks;
  state.syncPreviewMediaAfterPresentationStateChange = () => state.syncPreviewAudioTrackState();
  vm.runInContext([
    productionFunction("previewAudioCueShouldBeAudible"),
    productionFunction("syncPreviewAudioTrackState"),
  ].join("\n"), state);
}

test("a video cue loses audio before the audience window finishes starting", async () => {
  const { state } = harness({ cue: true });
  const track = { enabled: true };
  state.previewCueVideo.audioTracks = [track];
  installPreviewTrackSync(state);
  let finishStart;
  state.createMediaWindow = () => new Promise((resolve) => { finishStart = resolve; });

  const pending = state.playMedia();
  for (let i = 0; i < 10 && !finishStart; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(typeof finishStart, "function");
  assert.equal(track.enabled, false);

  finishStart(true);
  await pending;
});

test("a failed audience start restores the video cue's audio track", async () => {
  const { state } = harness({ cue: true });
  const track = { enabled: true };
  state.previewCueVideo.audioTracks = [track];
  installPreviewTrackSync(state);
  state.createMediaWindow = async () => false;

  await state.playMedia();
  assert.equal(state.isPlaying, false);
  assert.equal(track.enabled, true);
});

for (const phase of ["display", "startup"]) {
  test("a delayed direct stream start cannot replace Show Now during " + phase, async () => {
    const { state } = harness();
    state.currentMode = state.STREAMPLAYER;
    state.mediaQueue = [];
    state.currentQueueIndex = -1;
    state.document.getElementById("mdFile").value = "https://example.test/clip.mp4";
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const opened = [];
    state.hasAudienceOutputSelected = () => phase !== "display";
    state.invoke = () => {};
    state.requestAudienceOutputDevice = () => {
      entered.resolve();
      return pending.promise;
    };
    state.createMediaWindow = async options => {
      entered.resolve();
      if (phase === "startup") await pending.promise;
      if (options?.isCurrent?.() === false) return false;
      opened.push("stream");
      return true;
    };
    const starting = state.playMedia();
    await entered.promise;
    await state.audiencePlaybackCoordinator.runShowNow(["song", "new"], async () => {
      state.isPlaying = true;
      state.audienceActive = true;
      state.audiencePlaybackCoordinator.activatePlayback("new");
      return true;
    });
    pending.resolve("display");
    await starting;
    assert.deepEqual(opened, []);
    assert.equal(state.isPlaying, true);
  });
}

test("a superseded stream and a failed replacement release the pending transport", async () => {
  const { state } = harness();
  state.currentMode = state.STREAMPLAYER;
  state.mediaQueue = [];
  state.currentQueueIndex = -1;
  state.document.getElementById("mdFile").value = "https://example.test/clip.mp4";
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  state.createMediaWindow = () => { entered.resolve(); return pending.promise; };
  const starting = state.playMedia();
  await entered.promise;
  await state.audiencePlaybackCoordinator.runShowNow(["song", "missing"], async () => false);
  pending.resolve(false);
  assert.equal(await starting, false);
  assert.equal(state.isPlaying, false);
});

test("a failed direct media start restores preview audio", async () => {
  const { state, main } = harness();
  const track = { enabled: true };
  main.audioTracks = [track];
  state.currentMode = state.STREAMPLAYER;
  state.mediaQueue = [];
  state.currentQueueIndex = -1;
  state.document.getElementById("mdFile").value = "/clip.mp4";
  installPreviewTrackSync(state);
  state.createMediaWindow = async () => false;

  assert.equal(await state.playMedia(), false);
  assert.equal(state.isPlaying, false);
  assert.equal(track.enabled, true);
});

for (const audio of [false, true]) {
  for (const cue of [false, true]) {
    for (const paused of [false, true]) {
      test(`${audio ? "audio" : "video"} ${cue ? "dedicated cue" : "main preview"}, ${paused ? "paused" : "playing"}: Take Live uses the current playhead`, async () => {
        const { state, liveAudio, elements, item, controlMedia } = harness({ audio, cue, paused });
        item.cueStartTime = 8;
        elements.get("timeline").value = 31.25;
        elements.get("timeline").emit("input");
        await new Promise((resolve) => setImmediate(resolve));
        if (!paused) controlMedia.currentTime += 2;
        await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
        assert.equal(audio ? liveAudio.playedAt : state.outputStartTime, paused ? 37.5 : 39.5);
        if (!audio) assert.equal(state.outputSeekOnly, true);
        assert.equal(item.cueStartTime, 8);
        assert.equal(state.presentationStartTimeForQueueItem(0), 8);
      });
    }
    test(`Take Live snapshots ${audio ? "audio" : "video"} playback without a scrub in the ${cue ? "cue" : "main"} preview`, async () => {
      const { state, liveAudio, item, controlMedia } = harness({ audio, cue, paused: false });
      controlMedia.currentTime = 22.75;
      const taking = state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
      controlMedia.currentTime = 24;
      await taking;
      assert.equal(audio ? liveAudio.playedAt : state.outputStartTime, 22.75);
      assert.equal(item.cueStartTime, 0);
    });
  }
}

test("Take Live preserves a paused local videoplayback.mp4 instead of treating it as a live stream", async () => {
  const { state, item, main } = harness();
  Object.assign(state, { isLiveStream, isNetworkStreamSource });
  vm.runInContext(["queueItemIsLiveEdgeStream", "networkPreviewMirrorLiveEdgeMatches"].map(productionFunction).join("\n"), state);
  item.path = state.mediaFile = "/downloads/videoplayback.mp4";
  state.activePreviewResolvedMediaFile = "/staged/123.mp4";
  main.src = "file:///staged/123.mp4?v=123";
  main.currentTime = 11.85;
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(state.outputStartTime, 11.85);
  assert.equal(state.outputSeekOnly, true);
  assert.equal(isNetworkStreamSource(item.path), false);
  assert.equal(isLiveStream("https://rr1.googlevideo.com/videoplayback?id=123"), true);
  assert.equal(isLiveStream("https://youtu.be/abc"), true);
  assert.equal(isLiveStream("/videos/playlist.m3u8"), true);
});

test("image URLs containing stream identifiers stay out of live stream mode", () => {
  for (const url of [
    "https://cdn.example/youtube.com/cover.jpg",
    "https://cdn.example/youtu.be/preview.webp#small",
    "https://cdn.example/videoplayback.PNG?size=640",
  ]) {
    assert.equal(isLiveStream(url), false, url);
  }
});

test("Take Live uses the cue position while the audience is still playing another clip", async () => {
  const { state, main, controlMedia, item } = harness({ cue: true });
  state.mediaQueue.push({ ...item, path: "/on-air.mp4" });
  state.currentQueueIndex = 1;
  state.isPlaying = state.isQueuePlaying = state.audienceActive = true;
  main.currentTime = 62;
  controlMedia.currentTime = 15.25;
  state.slipstreamQueueItemAtIndex = async (index, options) => {
    assert.equal(index, 0);
    state.outputStartTime = options.startTime;
    return true;
  };
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(state.outputStartTime, 15.25);
  assert.equal(main.currentTime, 62);
});

test("Take Live releases a hold at the paused video position without changing its saved start", async () => {
  const { state, main, item } = harness();
  state.isPlaying = state.isQueuePlaying = state.audienceActive = true;
  state.activeMediaWindowContentType = "video";
  state.isAnyAudienceHoldActive = () => true;
  state.selectedQueueIndexForDisplay = () => 0;
  state.releaseOutputHoldsForRecovery = () => {
    state.isAnyAudienceHoldActive = () => false;
    main.load();
  };
  state.resetAudienceOutputHold = () => {};
  state.slipstreamQueueItemAtIndex = async (index, options) => {
    assert.equal(index, 0);
    state.outputStartTime = options.startTime;
    return true;
  };
  main.currentTime = 33.83;
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(state.outputStartTime, 33.83);
  assert.equal(item.cueStartTime, 0);
});

test("a paused audio cue can report ended even with the playhead midway through the track", async () => {
  const { state, controlMedia, liveAudio } = harness({ audio: true, cue: true });
  controlMedia.currentTime = 13.5;
  controlMedia.ended = true;
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(liveAudio.playedAt, 13.5);
});

test("a pending video scrub uses the latest slider target before the decoder catches up", async () => {
  const { state, controlMedia, elements } = harness();
  controlMedia.seeking = true;
  controlMedia.currentTime = 18;
  state.seekMedia = async () => controlMedia.currentTime;
  elements.get("timeline").value = 40;
  elements.get("timeline").emit("input");
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(state.outputStartTime, 48);
});

test("a rewind to zero survives a stale video clock and Stop restores the saved start", async () => {
  const { state, main, elements, item } = harness();
  state.setCueStartTime(0, 4.5, { seekPreview: true });
  assert.equal(main.currentTime, 4.5);
  elements.get("timeline").value = 0;
  elements.get("timeline").emit("input");
  state.resolveQueuePresentationVideo = () => main;
  state.loadQueueItemIntoControlWindow = async () => { main.currentTime = 31; };
  await state.playMedia();
  assert.equal(state.outputStartTime, 0);
  assert.equal(item.cueStartTime, 4.5);
  state.isPlaying = state.isQueuePlaying = false;
  state.handleMediaPlayback = () => main.load();
  state.handleImageDisplay = () => {};
  vm.runInContext(["restoreStagedPreviewPlayback", "isCurrentPreviewLoad"].map(productionFunction).join("\n"), state);
  await state.restoreStagedPreviewPlayback(false);
  assert.equal(main.currentTime, 4.5);
  await state.playMedia();
  assert.equal(state.outputStartTime, 4.5);
});

test("a different row, stale source, live mirror or loading cue uses its saved start", () => {
  const { state, item, main } = harness();
  const duplicate = { ...item, cueStartTime: 9 };
  state.mediaQueue.push(duplicate);
  item.cueStartTime = 7;
  main.currentTime = 42;
  assert.equal(state.presentationStartTimeForQueueItem(1), 9);
  main.src = "file:///previous.mp4";
  assert.equal(state.presentationStartTimeForQueueItem(0), 7);
  main.src = "file:///staged.mp4?v=snapshot";
  state.activePreviewResolvedMediaFile = "/staged.mp4";
  assert.equal(state.presentationStartTimeForQueueItem(0), 42);
  state.audienceActive = true;
  assert.equal(state.presentationStartTimeForQueueItem(0), 7);
  state.previewCueIndex = state.previewCueVideoIndex = 1;
  state.previewCueVideo.currentTime = 28;
  state.previewTransportLoadIsPending = () => true;
  assert.equal(state.liveTakeTarget().startTime, 9);
});

test("Browse Media passes the playhead only for the file in its preview", async () => {
  const item = { id: "clip", localPath: "/clip.mp4" };
  const preview = new Element();
  const starts = [];
  const context = vm.createContext({
    state: { previewItem: item, selectedId: item.id },
    canTakeLibraryItemLive: () => true, previewPlayheadTime,
    element: id => id === "mediaLibraryPreview"
      ? { querySelector: () => preview }
      : { hidden: true, setAttribute() {}, removeAttribute() {} },
    presentationPreviewPath: null,
    bridge: {
      showNow: async (path, position, time) => starts.push([path, time]),
      invoke: async () => {},
    },
  });
  vm.runInContext(productionFunction("showItemNow"), context);
  preview.currentTime = 10.5;
  await context.showItemNow(item);
  await context.showItemNow({ id: "other", localPath: "/other.mp4" });
  preview.currentTime = 0;
  await context.showItemNow(item);
  assert.deepEqual(starts, [["/clip.mp4", 10.5], ["/other.mp4", undefined], ["/clip.mp4", 0]]);
});

function scheduleMenuHarness({ audio = true } = {}) {
  const context = harness({ audio });
  const { state } = context;
  Object.assign(state, {
    queueItemLiveTakeInFlight: false, lastQueueItemLiveTakeRequest: null,
    selectedQueueItems: new Set(),
    SCHEDULE_DOUBLE_CLICK_WINDOW_MS: 650,
    isQueueItemSection: (item) => item.type === "section",
    isScheduleItemCurrentlyPlayable: (item) => !item.missing,
    scheduleItemHasNote: () => false,
  });
  state.document.getElementById("doubleClickLive").checked = false;
  state.document.createElement = () => ({ dataset: {}, style: {}, setAttribute() {} });
  vm.runInContext([
    "queueIndexInRange", "attachScheduleMenuItems", "requestQueueItemLive",
    "requestQueueItemLiveFromDoubleClick",
  ].map(productionFunction).join("\n"), state);
  const menu = {
    querySelector(selector) {
      if (selector === "[data-schedule-note-menu]") return {};
      if (selector === "[data-schedule-take-live]") return this.take;
      return null;
    },
    querySelectorAll: () => [],
    prepend(button) { this.take = button; },
    getBoundingClientRect: () => ({ bottom: 0, right: 0 }),
  };
  return { ...context, menu };
}

test("right-click Take Live uses the paused video only for the current row and source", async () => {
  const { state, menu, item, main } = scheduleMenuHarness({ audio: false });
  state.isPlaying = state.isQueuePlaying = state.audienceActive = true;
  state.activeMediaWindowContentType = "video";
  item.cueStartTime = 7;
  state.mediaQueue.push({ ...item, cueStartTime: 9 });
  main.currentTime = 32.5;
  assert.equal(state.presentationStartTimeForQueueItem(1), 9);
  main.src = "file:///unrelated.mp4";
  assert.equal(state.presentationStartTimeForQueueItem(0), 7);
  main.src = "file:///clip.mp4";
  main.paused = false;
  assert.equal(state.presentationStartTimeForQueueItem(0), 7);
  main.paused = true;
  state.slipstreamQueueItemAtIndex = async (index, options) => {
    state.outputStartTime = options.startTime;
    return true;
  };
  state.attachScheduleMenuItems(menu, 0);
  menu.take.onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.outputStartTime, 32.5);
  assert.equal(item.cueStartTime, 7);
});

test("right-click Take Live follows the chosen item and its audio seek with double-click off", async () => {
  const { state, menu, elements, item, liveAudio } = scheduleMenuHarness();
  item.cueStartTime = 8;
  elements.get("timeline").value = 25;
  elements.get("timeline").emit("input");
  state.requestQueueItemLiveFromDoubleClick(0);
  assert.equal(state.queueItemLiveTakeInFlight, false);
  state.attachScheduleMenuItems(menu, 0);
  assert.equal(menu.take.textContent, "Take Live");
  assert.equal(menu.take.disabled, false);
  state.mediaQueue.unshift({ ...item, path: "/other.mp3" });
  menu.take.onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(menu.hidden, true);
  assert.equal(state.currentQueueIndex, 1);
  assert.equal(liveAudio.src, "file:///clip.mp3");
  assert.equal(liveAudio.playedAt, 30);
  assert.equal(item.cueStartTime, 8);
});

test("right-click Take Live skips groups, disables missing items and ignores removed targets", () => {
  const { state, menu, item } = scheduleMenuHarness();
  state.mediaQueue.push({ type: "section" }, { ...item, missing: true });
  state.attachScheduleMenuItems(menu, 1);
  assert.equal(menu.take, undefined);
  state.attachScheduleMenuItems(menu, 2);
  assert.equal(menu.take.disabled, true);
  state.attachScheduleMenuItems(menu, 0);
  assert.equal(menu.take.disabled, false);
  // Right-clicking a section header after a media item must hide/disable the reused button.
  state.attachScheduleMenuItems(menu, 1);
  assert.equal(menu.take.hidden, true);
  assert.equal(menu.take.disabled, true);
  assert.equal(menu.take.onclick, null);
  state.attachScheduleMenuItems(menu, 0);
  assert.equal(menu.take.hidden, false);
  assert.equal(menu.take.disabled, false);
  state.mediaQueue[0] = { ...item, path: "/replacement.mp3" };
  menu.take.onclick();
  assert.equal(state.queueItemLiveTakeInFlight, false);
});

test("dragging to zero overrides the saved cue and rewinds a reused live audio source", async () => {
  const { state, liveAudio, elements, item } = harness({ audio: true, cue: true });
  item.cueStartTime = 12;
  liveAudio.src = `file://${item.path}`;
  liveAudio.currentTime = 42;
  elements.get("timeline").value = 0;
  elements.get("timeline").emit("input");
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(liveAudio.playedAt, 0);
  assert.equal(item.cueStartTime, 12);
});

test("the latest drag works immediately with autoplay off and no saved cue", async () => {
  const { state, liveAudio, elements } = harness({ audio: true });
  state.document.getElementById("autoPlayCtl").checked = false;
  const timeline = elements.get("timeline");
  timeline.emit("mousedown");
  timeline.value = 10;
  timeline.emit("input");
  timeline.value = 40;
  timeline.emit("input");
  timeline.emit("change");
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(liveAudio.paused, true);
  assert.equal(liveAudio.currentTime, 48);
});

test("releasing an unchanged audio slider resumes only the track it paused, once", () => {
  const { state, elements, controlMedia } = harness({ audio: true, paused: false });
  const timeline = elements.get("timeline");
  let plays = 0;
  controlMedia.play = async () => { controlMedia.paused = false; plays++; };
  timeline.emit("mousedown");
  assert.equal(controlMedia.paused, true);
  state.document.emit("mouseup");
  assert.equal(controlMedia.paused, false);
  timeline.emit("change");
  assert.equal(plays, 1);
});

test("changing cues mid-drag cannot seek or start the new audio on release", () => {
  const { state, elements, controlMedia, item } = harness({ audio: true, cue: true, paused: false });
  const timeline = elements.get("timeline");
  timeline.emit("touchstart");
  assert.equal(controlMedia.paused, true);
  state.mediaQueue = [{ ...item, name: "Another use of the same track" }];
  controlMedia.currentTime = 13;
  timeline.value = 50;
  timeline.emit("input");
  timeline.emit("change");
  state.document.emit("touchend");
  assert.equal(controlMedia.currentTime, 13);
  assert.equal(controlMedia.paused, true);
});

test("a pending seek ignores the target time and older seeked events until the player settles", async () => {
  const { state, controlMedia } = harness({ audio: true });
  const listenerCount = controlMedia.listeners.get("seeked")?.length ?? 0;
  controlMedia.seeking = true;
  let finished = false;
  const pending = state.seekMedia(controlMedia, 37).then(time => { finished = true; return time; });
  assert.equal(controlMedia.currentTime, 37);
  controlMedia.emit("seeked");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  controlMedia.seeking = false;
  controlMedia.emit("seeked");
  assert.equal(await pending, 37);
  assert.equal(controlMedia.listeners.get("seeked").length, listenerCount);
});

test("applying a saved audio cue supersedes a temporary position", async () => {
  for (const start of [0, 14]) {
    const { state, elements, liveAudio } = harness({ audio: true });
    elements.get("timeline").value = 25;
    elements.get("timeline").emit("input");
    state.setCueStartTime(0, start, { seekPreview: true });
    await state.playMedia();
    assert.equal(liveAudio.playedAt, start);
  }
});

test("a temporary preview position and later live audio seeks leave the saved start intact", async () => {
  const { state, item, liveAudio, elements, main } = harness({ audio: true });
  item.cueStartTime = 9;
  main.currentTime = 34;
  await state.playMedia();
  assert.equal(liveAudio.playedAt, 34);
  elements.get("timeline").value = 75;
  elements.get("timeline").emit("input");
  assert.equal(liveAudio.currentTime, 90);
  assert.equal(state.presentationStartTimeForQueueItem(0), 9);
});

test("Stop restores the saved audio position in the preview for the next take", async () => {
  const { state, item, main, liveAudio, elements } = harness({ audio: true });
  item.cueStartTime = 6;
  elements.get("timeline").value = 25;
  elements.get("timeline").emit("input");
  await state.playMedia();
  assert.equal(liveAudio.playedAt, 30);
  main.currentTime = liveAudio.playedAt;
  let refreshedAt;
  state.refreshPreviewControlsForCurrentMedia = () => { refreshedAt = main.currentTime; };
  state.seekMediaElementSuppressed = (media, time) => { media.currentTime = time; };
  vm.runInContext([
    "toggleLocalAudioOnlyPlaybackFromControls", "stopLiveAudioPresentation",
  ].map(productionFunction).join("\n"), state);
  await state.toggleLocalAudioOnlyPlaybackFromControls();
  assert.equal(refreshedAt, 6);
  await state.playMedia();
  assert.equal(liveAudio.playedAt, 6);
});

test("scrubbing a second audio track leaves the first playing until Play Live", async () => {
  const { state, item, liveAudio, elements } = harness({ audio: true });
  const next = { ...item, path: "/next.wav", cueStartTime: 7 };
  state.mediaQueue.push(next);
  installPreviewTrackSync(state);
  Object.assign(state, {
    isLocalAppWindowPresentationActive: () => state.playingMediaAudioOnly,
    isAudioOnlyQueuePresentationActive: () => state.playingMediaAudioOnly,
    isBiblePresentationActive: () => false, isQueueItemDeck: () => false,
    queueIndexIsCurrentLivePresentation: index => index === state.currentQueueIndex,
    stagedMediaUrlForItem: async entry => `file://${entry.path}`,
    refreshStageNotesForLiveItem: async () => {}, loopEnabledForQueueItem: () => false,
    selectNavigationForQueueItem() {}, commitActiveCueVolume() {}, syncGtkSliderToCueState() {},
    clearVideoPreviewCueOverlay() {}, setMediaCountdownOverlayVisible() {}, setMediaCountdownText() {},
    restoreNonPptxPreviewSurface() {}, refreshPreviewControlsForCurrentMedia() {},
  });
  for (const id of ["bibleWorkspace", "songsWorkspace", "slidesWorkspace"]) {
    state.document.getElementById(id).hidden = true;
  }
  vm.runInContext([
    "loadQueueItemIntoPreviewCue", "loadAudioQueueItemIntoPreviewCue", "previewCueIndexForItem",
    "isCurrentPreviewLoad", "syncPreviewAudioCueAudibility", "stopLiveAudioPresentation",
  ].map(productionFunction).join("\n"), state);
  await state.playMedia();
  liveAudio.currentTime = 15;
  await state.loadQueueItemIntoPreviewCue(1);
  elements.get("timeline").value = 50;
  elements.get("timeline").emit("input");
  assert.equal(state.previewAudio.currentTime, 60);
  assert.equal(state.previewAudio.muted, true);
  assert.equal(liveAudio.currentTime, 15);
  assert.equal(liveAudio.paused, false);
  await state.executeLiveCommand(state.LIVE_COMMANDS.GO_LIVE);
  assert.equal(liveAudio.src, "file:///next.wav");
  assert.equal(liveAudio.playedAt, 60);
  assert.equal(next.cueStartTime, 7);
});

test("the countdown follows the audio slider during preview and paused live playback", async () => {
  const { state, main, liveAudio, elements } = harness({ audio: true });
  elements.get("customControls").style.display = "";
  elements.get("customControls").dataset.audio = "true";
  state.paintCountdownFor = media => { state.remaining = media.duration - media.currentTime; };
  elements.get("timeline").value = 25;
  elements.get("timeline").emit("input");
  main.emit("timeupdate");
  assert.equal(state.remaining, 90);
  state.document.getElementById("autoPlayCtl").checked = false;
  await state.playMedia();
  elements.get("timeline").value = 75;
  elements.get("timeline").emit("input");
  main.emit("timeupdate");
  liveAudio.emit("timeupdate");
  assert.equal(state.remaining, 30);
});

test("scrubbing a paused audio cue sets the next take without changing the saved cue", async () => {
  const { state, item, controlMedia, elements } = harness({ audio: true, cue: true, paused: true });
  elements.get("timeline").value = 25;
  elements.get("timeline").emit("input");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controlMedia.currentTime, 30);
  assert.equal(item.cueStartTime, 0);
  await state.playMedia();
  assert.equal(state.liveAudio.playedAt, 30);
  assert.equal(item.cueStartTime, 0);
});

test("a pending scrub cannot overwrite the newly selected item's saved cue", async () => {
  const { state, item, controlMedia, elements } = harness({ audio: true, cue: true });
  let completeSeek;
  state.seekMedia = () => new Promise((resolve) => { completeSeek = resolve; });
  elements.get("timeline").value = 25;
  elements.get("timeline").emit("input");
  const nextItem = { ...item, path: "/next.mp3", cueStartTime: 12 };
  state.mediaQueue = [nextItem];
  controlMedia.src = "file:///next.mp3";
  controlMedia.currentTime = 12;
  completeSeek(30);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nextItem.cueStartTime, 12);
  assert.equal(state.liveTakeTarget().startTime, 12);
  assert.equal(item.cueStartTime, 0);
});

test("scrubbing the live preview does not rewrite its saved presentation cue", async () => {
  const { state, item, elements } = harness();
  item.cueStartTime = 12;
  state.isPlaying = true;
  state.isQueuePlaying = true;
  elements.get("timeline").value = 25;
  elements.get("timeline").emit("input");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(item.cueStartTime, 12);
});

test("a live timeline scrub reaches the audience during PID seek suppression", async () => {
  const { state, elements } = harness({ paused: false });
  state.audienceActive = true;
  // Reproduce the intermittent race: an internal PID seek has opened its
  // event-suppression window when the operator moves the timeline.
  state.pidSeeking = true;

  elements.get("timeline").value = 50;
  elements.get("timeline").emit("input");
  await new Promise((resolve) => setImmediate(resolve));

  const seek = state.sent.find(([channel]) => channel === "timeGoto-message");
  assert.ok(seek, "operator seek must not depend on suppressed media events");
  assert.equal(seek[1].currentTime, 60);
  assert.equal(state.targetTime, 60);
  assert.equal(state.pidResetCount, 1);
});
