import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const [preloadSource, mediaSource] = await Promise.all([
  readFile(new URL("../src/media-window/media_preload.js", import.meta.url), "utf8"),
  readFile(new URL("../src/media-window/media.mjs", import.meta.url), "utf8"),
]);

function declaredFunction(name) {
  const match = mediaSource.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}`, "m"));
  assert.ok(match, `media renderer declares ${name}`);
  return match[0];
}

for (const pauseStage of ["metadata", "play", "rejected play"]) {
  test(`decode recovery respects an operator pause during ${pauseStage}`, async () => {
    let resolveMetadata;
    let settlePlay;
    let finishRecovery;
    const metadata = new Promise(resolve => { resolveMetadata = resolve; });
    const playing = new Promise((resolve, reject) => {
      settlePlay = () => pauseStage === "rejected play" ? reject(new Error("aborted play")) : resolve();
    });
    const finished = new Promise(resolve => { finishRecovery = resolve; });
    let playCalls = 0;
    let pauseCalls = 0;
    const errors = [];
    const context = {
      video: {
        error: { code: 3 }, currentTime: 12, paused: true,
        play() { playCalls++; return playing; },
        pause() { pauseCalls++; this.paused = true; },
      },
      liveStreamMode: false, isImg: false, isPptx: false, isText: false,
      projectionVideoSource: "/clip.mp4", videoSourceGeneration: 1,
      decodeRecoveryGeneration: -1, projectionPlaybackRequested: true, explicitPauseRevision: 0,
      setProjectionVideoSource() { context.videoSourceGeneration++; },
      tracePlayback() {}, beginPlaybackStateStabilizing() {}, bindProjectionVideoEndHandler() {},
      applyVideoStartTime: () => metadata,
      markPlaybackStateStable() {}, playbackStateUpdate: () => finishRecovery(),
      reportProjectionError: (...args) => errors.push(args),
      console: { warn() {} },
    };
    const recover = vm.runInNewContext(`${declaredFunction("recoverProjectionDecodeError")}\nrecoverProjectionDecodeError`, context);
    assert.equal(recover(), true);
    if (pauseStage !== "metadata") {
      resolveMetadata();
      await Promise.resolve();
      assert.equal(playCalls, 1);
    }
    context.explicitPauseRevision++;
    context.projectionPlaybackRequested = false;
    if (pauseStage === "metadata") resolveMetadata();
    else {
      context.video.paused = false;
      settlePlay();
    }
    await finished;
    assert.equal(playCalls, pauseStage === "metadata" ? 0 : 1);
    assert.equal(pauseCalls, pauseStage === "play" ? 1 : 0);
    assert.deepEqual(errors, []);
  });
}

function preloadElectron(argv) {
  let electron;
  const ipcRenderer = { on() {}, send() {}, invoke() {} };
  vm.runInNewContext(preloadSource, {
    require() {
      return {
        ipcRenderer,
        contextBridge: {
          exposeInMainWorld(name, value) {
            if (name === "electron") electron = value;
          },
        },
      };
    },
    process: { argv },
    document: { readyState: "loading" },
    window: { addEventListener() {} },
  });
  return electron;
}

async function startProjection(extraArguments, {
  seekOnly = false, stream = false, registry = false, slowMetadata = false, autoplay = true,
} = {}) {
  const argv = [
    "electron",
    "--type=renderer",
    "__mediafile-ems=file%3A%2F%2F%2Fclip.mp4",
    "__start-time=42",
    `__autoplay=${autoplay}`,
    ...(seekOnly ? ["__seek-only"] : []),
    ...extraArguments,
  ];
  const { birth } = preloadElectron(argv);
  const starts = [];
  const stageMedia = [];
  const handlers = new Map();
  const video = {
    currentTime: 0,
    duration: slowMetadata ? NaN : 120,
    readyState: slowMetadata ? 0 : 1,
    events: new EventTarget(),
    addEventListener(...args) { this.events.addEventListener(...args); },
    removeEventListener(...args) { this.events.removeEventListener(...args); },
    pause() { this.paused = true; },
    play() {
      if (slowMetadata) {
        // Some decoders reset the pending seek when metadata finally arrives.
        this.currentTime = 0;
        this.duration = 120;
        this.readyState = 1;
        this.events.dispatchEvent(new Event("loadedmetadata"));
      }
      starts.push(this.currentTime);
      return Promise.resolve();
    },
  };
  const context = vm.createContext({
    argv,
    birth,
    i: argv.length - 1,
    strtTm: 0,
    strtvl: 1,
    seekOnly: false,
    loopFile: false,
    autoPlay: false,
    logoHoldOnly: false,
    isText: false,
    isImg: false,
    isPptx: false,
    isLowerThirdOutput: false,
    liveStreamMode: false,
    mediaFile: "",
    video,
    videoSourceGeneration: 0,
    explicitSeekRevision: 0,
    streamActsAsLiveEdge: false,
    ipcHandlersInstalled: false,
    playbackSyncPhase: "stable",
    slipstreamActivationGeneration: 0, explicitPauseRevision: 0,
    audiencePlaybackId: "test-playback",
    pendingSlipstream: null,
    audienceSessionId: "test-session",
    pptxMediaGeneration: 0,
    pptxMediaLoad: null,
    window: { _pptxMediaViewer: null, setTimeout, clearTimeout, addEventListener() {} },
    MEDIA_METADATA_WAIT_TIMEOUT_MS: 1,
    // No registry bridge: projectionVideoUrl() passes sources through unchanged.
    emsMediaUrlForPath: registry ? () => "" : null,
    registeredProjectionMediaUrls: new Map(),
    localPathFromFileUrl: (source) => source.slice(7),
    isEmsMediaEligiblePath: (source) => /\.mp4$/i.test(source),
    projectionVideoSource: "",
    CUE_START_TOLERANCE_SECONDS: 0.25,
    HTMLMediaElement: { HAVE_METADATA: 1 },
    Date: { now: () => 2000125 },
    performance: { now: () => 0 },
    requestAnimationFrame: callback => callback(),
    ipcRenderer: {
      on(channel, callback) { handlers.set(channel, callback); },
      async invoke(channel, paths) {
        if (channel === "ems-media-register-paths") {
          assert.deepEqual([...paths], ["/clip.mp4"]);
          return [["/clip.mp4", "ems-media://registered/clip.mp4"]];
        }
        if (channel === "get-system-time") return { systemTime: 1000.75, ipcTimestamp: 2000000 };
        return "linux";
      },
      send(channel, payload) {
        assert.equal(channel, "stage-local-media");
        stageMedia.push({ ...payload });
      },
    },
    document: { getElementById: () => null },
    attachCubicWaveShaper: async () => {},
    teardownStreamingPlayers() {},
    hideStreamStatus() {},
    waitForMediaElementVideoFrame: async () => {},
    playbackStateUpdate() {},
    installVideoPlaybackWiring() {},
    setLoopEnabled() {},
    beginPlaybackStateStabilizing() {},
  });
  const argumentParser = mediaSource.match(/^do \{[^]*?^\} while \(argv\[i\]\[0\] !== "-"\);/m);
  assert.ok(argumentParser, "media renderer parses window arguments");
  vm.runInContext([
    argumentParser[0],
    ...[
      "projectionVideoUrl",
      "prepareProjectionVideoSource",
      "setProjectionVideoSource",
      "publishStageLocalMedia",
      "disposePptxMediaLoad",
      "teardownPptxViewer",
      "waitForMediaMetadata",
      "cueStartTimeWithinDuration",
      "holdVideoStartTime",
      "applyVideoStartTime",
      "installICPHandlers",
      "markPlaybackStateStable",
      "seekProjectionMediaFromSession",
      "effectiveWindowStartTime",
      "currentVideoSourceOwner", "playVideoWithStartupBuffer",
      "loadMedia",
    ].map(declaredFunction),
  ].join("\n"), context);
  if (stream) {
    // Seekable network media uses the same cue application with this helper.
    await vm.runInContext(
      "(async () => { await applyVideoStartTime(video, await effectiveWindowStartTime()); await video.play(); })()",
      context,
    );
  } else {
    await vm.runInContext("loadMedia()", context);
  }
  return {
    birth, starts, currentTime: video.currentTime, src: video.src, stageMedia, video, handlers, context,
    pptxMediaGeneration: context.pptxMediaGeneration,
  };
}

test("projection registers legacy file URLs before loading local MP4 video", async () => {
  const result = await startProjection(["__media-birth=1000.25"], { registry: true });
  assert.equal(result.src, "ems-media://registered/clip.mp4");
  assert.equal(result.pptxMediaGeneration, 1, "video startup invalidates prior PowerPoint work");
  assert.deepEqual(result.stageMedia, [
    {
      kind: "text", url: "", slideIndex: 0,
      playbackId: "test-playback", audienceSessionId: "test-session", sourceGeneration: 0,
    },
    {
      kind: "video", url: "ems-media://registered/clip.mp4", slideIndex: 0,
      playbackId: "test-playback", audienceSessionId: "test-session", sourceGeneration: 1,
    },
  ]);
});

for (const timestamp of ["1000.25", "__media-birth=1000.25"]) {
  for (const alertArguments of [[], ["__disable-content-transitions=true"]]) {
    test(`projection starts at its cue with ${timestamp} before appended session/alert arguments ${alertArguments.length}`, async () => {
      const result = await startProjection([
        timestamp,
        "__audience-session=test-session",
        ...alertArguments,
      ]);
      assert.equal(result.birth, 1000.25);
      assert.deepEqual(result.starts, [42.625]);
      assert.equal(result.currentTime, 42.625);
    });
  }
}

test("named media birth wins over unrelated numeric arguments", async () => {
  const result = await startProjection([
    "__media-birth=1000.25",
    "9999",
    "__audience-session=test-session",
  ]);
  assert.equal(result.birth, 1000.25);
  assert.deepEqual(result.starts, [42.625]);
});

test("seek-only projection starts at the exact cue without startup compensation", async () => {
  const result = await startProjection([
    "__media-birth=1000.25",
    "__audience-session=test-session",
  ], { seekOnly: true });
  assert.deepEqual(result.starts, [42]);
});

test("Take Live keeps a paused preview's position when audience metadata arrives after the startup timeout", async () => {
  const result = await startProjection(["__media-birth=1000.25"], { seekOnly: true, slowMetadata: true });
  assert.deepEqual(result.starts, [42]);
});

for (const control of ["timeGoto-message", "Media Session"]) {
  test(`a paused projection keeps a backward seek from ${control} through canplay and playing`, async () => {
    const { video, handlers, context } = await startProjection([], { autoplay: false });
    assert.equal(video.paused, true);
    assert.equal(video.currentTime, 42);
    video.currentTime = 0;
    video.events.dispatchEvent(new Event("canplay"));
    assert.equal(video.currentTime, 42, "a decoder reset still restores the cue before any seek");
    if (control === "timeGoto-message") {
      handlers.get(control)(null, { currentTime: 5, timestamp: context.Date.now() });
    } else {
      assert.equal(context.seekProjectionMediaFromSession(5), true);
    }
    assert.equal(video.currentTime, 5);
    video.events.dispatchEvent(new Event("canplay"));
    assert.equal(video.currentTime, 5);
    video.events.dispatchEvent(new Event("playing"));
    assert.equal(video.currentTime, 5);
  });
}

test("an explicit seek supersedes a cue still waiting for metadata", async () => {
  const { video, handlers, context } = await startProjection([], { autoplay: false });
  video.events.dispatchEvent(new Event("emptied"));
  video.readyState = 0;
  const cue = context.applyVideoStartTime(video, 30);
  handlers.get("timeGoto-message")(null, { currentTime: 0, timestamp: context.Date.now() });
  video.readyState = 1;
  video.events.dispatchEvent(new Event("loadedmetadata"));
  await cue;
  video.events.dispatchEvent(new Event("canplay"));
  assert.equal(video.currentTime, 0);
});

test("seekable network media preserves the cue when audience arguments follow its birth time", async () => {
  const result = await startProjection([
    "__media-birth=1000.25",
    "__audience-session=test-session",
    "__disable-content-transitions=true",
  ], { stream: true });
  assert.deepEqual(result.starts, [42.625]);
});

for (const timestamp of [[], ["__media-birth="], ["__media-birth=invalid"]]) {
  test(`missing or invalid birth preserves the requested cue: ${timestamp.join() || "missing"}`, async () => {
    const result = await startProjection([
      ...timestamp,
      "__audience-session=test-session",
    ]);
    assert.equal(result.birth, null);
    assert.deepEqual(result.starts, [42.125]);
  });
}

for (const replacement of ["pause", "source"]) {
  test(`pending stream playback respects a newer ${replacement}`, async () => {
    const buffering = Promise.withResolvers();
    const context = vm.createContext({
      videoSourceGeneration: 1, slipstreamActivationGeneration: 0, explicitPauseRevision: 0,
      liveStreamMode: true, waitForMediaStartBuffer: () => buffering.promise,
      video: { play() { assert.fail("obsolete buffering resumed playback"); } },
    });
    vm.runInContext(["currentVideoSourceOwner", "playVideoWithStartupBuffer", "markNextPauseSyncExplicit"].map(declaredFunction).join("\n"), context);
    const started = context.playVideoWithStartupBuffer();
    if (replacement === "pause") context.markNextPauseSyncExplicit();
    else context.videoSourceGeneration++;
    buffering.resolve();
    assert.equal(await started, null);
  });
}
