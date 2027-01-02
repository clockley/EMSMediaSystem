import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { createSerializedAsyncQueue } from "../src/shared/async-operation-ownership.mjs";

const source = await readFile(new URL("../src/media-window/media.mjs", import.meta.url), "utf8");

function fn(name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"));
  assert.ok(match, `${name} must be extracted from the audience source`);
  return match[0];
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class Element {
  nodeType = 1;
  style = {};
  dataset = {};
  children = [];
  parentNode = null;
  queries = 0;
  get clientWidth() { return this.parentNode?.clientWidth ?? 1920; }
  get clientHeight() { return this.parentNode?.clientHeight ?? 1080; }
  get firstElementChild() { return this.children[0] ?? null; }
  append(child) { this.children.push(child); child.parentNode = this; }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = children;
    for (const child of children) child.parentNode = this;
  }
  remove() {
    if (this.parentNode) {
      const parent = this.parentNode;
      parent.children = parent.children.filter((child) => child !== this);
      this.parentNode = null;
    }
  }
  querySelectorAll() { this.queries += 1; return []; }
}

function harness(openingFrame) {
  const canvas = new Element();
  const hooks = {};
  const calls = [];
  const paints = [];
  const sends = [];
  const transitions = [];
  const viewers = [];
  const handlers = new Map();
  const listeners = new Map();
  class Viewer {
    slideCount = 8;
    slideWidth = 1280;
    slideHeight = 720;
    active = 0;
    maxActive = 0;
    destroyed = 0;
    textCleared = false;
    constructor(host, frame, {onPreparePictures}) {
      this.preparePictures = onPreparePictures;
      this.host = host;
      this.openingFrame = frame;
      viewers.push(this);
    }
    paint(index) {
      this.index = index;
      const wrapper = new Element();
      wrapper.replaceChildren(new Element());
      this.host.replaceChildren(wrapper);
      this.host.painted = index;
      paints.push({ viewer: this, index, attached: this.host.parentNode === canvas });
    }
    async operation(phase, index, paint = true) {
      calls.push({ viewer: this, phase, index });
      this.active += 1;
      this.maxActive = Math.max(this.maxActive, this.active);
      try {
        await hooks[phase]?.(this, index);
        if (paint) this.paint(index);
      } finally {
        this.active -= 1;
      }
    }
    async open(source, index) {
      const file = new URL(await source).pathname;
      calls.push({ phase: "read", file });
      await hooks.read?.(file);
      this.file = file;
      await this.operation("open", index);
    }
    async renderSlide(index, clicks, live, triggers) {
      await this.operation("render", index);
      this.position = { index, clicks, live, triggers };
    }
    prepareReplacementFrame(host) { return hooks.transfer?.(host); }
    destroy() {
      this.destroyed += 1;
      this.host.replaceChildren();
    }
    setBackgroundOnly(active) { this.backgroundOnly = active; }
    setTextCleared(cleared) {
      const next = cleared === true;
      const changed = this.textCleared !== next;
      this.textCleared = next;
      return changed;
    }
  }
  const context = vm.createContext({
    createSerializedAsyncQueue,
    HTMLElement: Element,
    window: {
      _pptxMediaViewer: null,
      addEventListener(name, callback) {
        const callbacks = listeners.get(name) ?? [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
      },
    },
    document: {
      getElementById: (id) => id === "pptxCanvas" ? canvas : openingFrame?.id === id ? openingFrame : null,
      createElement: () => new Element(),
      body: { classList: { add() {}, toggle() {} } },
    },
    ipcRenderer: {
      on(name, callback) { handlers.set(name, callback); },
      async invoke(channel, file) {
        if (channel === "get-live-background-only") return hooks.backgroundSnapshot?.() ?? false;
        assert.equal(channel, "powerpoint-url");
        return `ems-media://test${file}`;
      },
      send: (channel, payload) => sends.push({ channel, payload }),
    },
    importPptxRenderer: async () => {
      await hooks.import?.();
      return { PptxPlayback: Viewer };
    },
    mediaFile: "/deck-a.pptx", audiencePlaybackId: "play-a", audienceSessionId: "session-a",
    videoSourceGeneration: 7, slipstreamActivationGeneration: 0, pendingSlipstream: null,
    slipstreamActivationQueue: createSerializedAsyncQueue(),
    pptxIpcHandlersInstalled: false, pptxMediaGeneration: 0, pptxMediaLoad: null,
    pptxCurrentSlide: 0, pptxStartSlide: 0, pptxStartClicks: 0, hasPptxOpeningTriggers: false,
    isPptx: true, isText: false, isImg: false, isLowerThirdOutput: false,
    logoHoldOnly: false, streamActsAsLiveEdge: false, liveStreamMode: false,
    projectionVideoSource: "", video: { pause() {}, removeAttribute() {}, load() {}, addEventListener() {} },
    audienceTransitions: null, createAudienceTransitions: async () => null,
    audienceCompositorState: { layers: {} }, outputBackgroundOnly: undefined,
    observeProjectedSong() {}, textPresentationState: {},
    argv: [], disableContentTransitions: false, waitForDomReady: async () => {},
    SLIPSTREAM_TARGET_TEXT: "text", SLIPSTREAM_TARGET_PPTX: "pptx",
    SLIPSTREAM_TARGET_IMAGE: "image", SLIPSTREAM_TARGET_VIDEO: "video",
    installICPHandlers() {}, teardownStreamingPlayers() {}, hideStreamStatus() {},
    teardownTextPresentation() {}, teardownImageElement() {},
    setProjectionVideoVisible() {}, setLoopEnabled() {}, tracePlayback() {},
    reapplyOutputHoldIfActive() {}, activateTextTarget() {},
    applySlideTransition: (element, transition) => transitions.push({ element, transition }),
  });
  context.window.api = { video: context.video };
  const names = [
    "applyOutputBackgroundOnly", "initializeOutputBackgroundOnly",
    "ownsPptxMediaLoad", "disposePptxMediaLoad", "teardownPptxViewer",
    "syncPptxLiveTextClear", "activatePptxTarget", "loadPptxInMediaWindow", "showPptxSlideInMediaWindow",
    "installPptxIpcHandlers", "publishStageLocalMedia",
    "projectionTargetPlaybackId", "resolveSlipstreamTargetType", "applySlipstream", "applySlipstreamActivation",
    "setProjectionVideoSource", "teardownVideoElement", "loadMedia", "bootstrapMediaWindow",
  ];
  // Only replace the module import boundary; all async control flow, ownership,
  // slide publication and startup/slipstream wiring execute real source.
  const code = names.map(fn).join("\n");
  const moduleImport = /import\("\.\.\/shared\/pptx-playback\.mjs"\)/g;
  assert.equal([...code.matchAll(moduleImport)].length, 1, "setup must share a single loader");
  vm.runInContext(code.replace(moduleImport, "importPptxRenderer()"), context);
  const publications = () => sends.filter(({ channel, payload }) =>
    channel === "stage-local-media" && payload.kind === "pptx").map(({ payload }) => payload);
  const phases = (viewer) => calls.filter((call) => call.viewer === viewer).map(({ phase, index }) => `${phase}:${index}`);
  const drain = () => context.pptxMediaLoad.queue.run(() => {});
  const changeSource = (file = "/deck-b.pptx", playbackId = "play-b") => {
    context.mediaFile = file;
    context.audiencePlaybackId = playbackId;
    context.videoSourceGeneration += 1;
  };
  return {
    context, canvas, hooks, calls, paints, sends, transitions,
    viewers, handlers, listeners, publications, phases, drain, changeSource,
    load: (...args) => context.loadPptxInMediaWindow(...args),
    show: (...args) => context.showPptxSlideInMediaWindow(...args),
    async ready() {
      assert.equal(await context.loadPptxInMediaWindow(), true);
      sends.length = 0; calls.length = 0; paints.length = 0; transitions.length = 0;
      return viewers.at(-1);
    },
  };
}

function hold(h, phase, predicate = () => true) {
  const started = deferred();
  const gate = deferred();
  h.hooks[phase] = async (viewer, index) => {
    if (!predicate(viewer, index)) return;
    started.resolve();
    await gate.promise;
  };
  return { started: started.promise, resolve: gate.resolve, reject: gate.reject };
}

test("a superseded deck releases its transferred frame while the viewer import is pending", async () => {
  const h = harness();
  await h.ready();
  const frame = new Element();
  h.hooks.transfer = host => { host.append(frame); return frame; };
  const importing = hold(h, "import");
  const pending = h.load(1);
  await importing.started;
  const incomingHost = frame.parentNode;
  assert.equal(incomingHost.parentNode, h.canvas);
  h.context.teardownPptxViewer();
  assert.equal(incomingHost.parentNode, null);
  importing.resolve();
  assert.equal(await pending, false);
  assert.equal(h.viewers.length, 1);
});

test("an active clear-text layer is given to the PowerPoint viewer before it opens", async () => {
  const h = harness();
  h.context.audienceCompositorState.layers.clearText = { active: true };
  let clearedAtOpen;
  h.hooks.open = (viewer) => {
    clearedAtOpen = viewer.textCleared;
  };
  await h.load(0);
  assert.equal(clearedAtOpen, true);
  h.context.audienceCompositorState.layers.clearText = null;
  h.context.syncPptxLiveTextClear();
  assert.equal(h.viewers.at(-1).textCleared, false);
});

test("PowerPoint opens with the current background state even if a restore races the startup snapshot", async () => {
  for (const restored of [false, true]) {
    const h = harness();
    const snapshot = deferred();
    const requested = deferred();
    h.hooks.backgroundSnapshot = () => { requested.resolve(); return snapshot.promise; };
    let backgroundAtOpen;
    h.hooks.open = viewer => { backgroundAtOpen = viewer.backgroundOnly; };
    const startup = h.context.bootstrapMediaWindow();
    await requested.promise;
    assert.equal(h.viewers.length, 0);
    if (restored) h.context.applyOutputBackgroundOnly(false);
    snapshot.resolve(true);
    await startup;
    assert.equal(backgroundAtOpen, !restored);
  }
});

test("same-slide animations advance without republishing the stage slide", async () => {
  const h = harness();
  const viewer = await h.ready();
  await h.show(0, null, 1);
  assert.equal(viewer.position.clicks, 1);
  assert.deepEqual(h.publications(), []);
  await h.show(1);
  assert.deepEqual(h.publications().map(message => message.slideIndex), [1]);
});

test("rapid slides serialize actual paints, skip queued obsolete slides and publish only the latest", async () => {
  const h = harness();
  const viewer = await h.ready();
  const gate = hold(h, "render", (_viewer, index) => index === 1);
  const first = h.show(1, { effect: "fade" });
  await gate.started;
  const middle = h.show(2);
  const latestTransition = { effect: "zoom" };
  const latest = h.show(3, latestTransition);
  assert.equal(h.context.pptxCurrentSlide, 0, "pending renders do not commit globals");
  assert.deepEqual(h.phases(viewer), ["render:1"]);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, middle, latest]), [false, false, true]);
  assert.deepEqual(h.phases(viewer), ["render:1", "render:3"]);
  assert.equal(viewer.maxActive, 1, "concurrent renders never overlap on a viewer");
  assert.equal(h.canvas.children[0].painted, 3);
  assert.equal(h.context.pptxCurrentSlide, 3);
  assert.deepEqual(h.publications().map((payload) => ({ ...payload })), [{
    kind: "pptx", url: "/deck-a.pptx", slideIndex: 3,
    playbackId: "play-a", audienceSessionId: "session-a", sourceGeneration: 7,
  }]);
  assert.deepEqual(h.transitions, [], "the presentation owns slide-to-slide transitions");
});

test(`a replacement deck completes while old render is pending; late painting stays detached`, async () => {
  const h = harness();
  const oldViewer = await h.ready();
  const gate = hold(h, "render", (viewer) => viewer === oldViewer);
  const old = h.show(1);
  await gate.started;
  const oldHost = oldViewer.host;
  const paintsBeforeReplacement = h.paints.length;
  h.changeSource();
  assert.equal(await h.load(6), true, "different viewers must not share a blocking queue");
  const replacement = h.viewers.at(-1);
  assert.equal(oldHost.parentNode, null);
  assert.equal(h.context.window._pptxMediaViewer, replacement);
  gate.resolve();
  assert.equal(await old, false);
  assert.equal(h.canvas.children[0], replacement.host);
  assert.equal(replacement.host.painted, 6);
  assert.equal(h.context.pptxCurrentSlide, 6);
  const latePaints = h.paints.slice(paintsBeforeReplacement).filter(({ viewer }) => viewer === oldViewer);
  assert.ok(latePaints.length > 0, "the obsolete renderer really does finish painting");
  assert.ok(latePaints.every(({ attached }) => !attached));
  assert.deepEqual(h.publications().map((payload) => [payload.url, payload.playbackId, payload.slideIndex]), [
    ["/deck-b.pptx", "play-b", 6],
  ]);
});

test(`a non-PPTX slipstream invalidates old render before the replacement activation runs`, async () => {
  const h = harness();
  const viewer = await h.ready();
  const gate = hold(h, "render");
  const old = h.show(2);
  await gate.started;
  const next = h.context.applySlipstream({ isText: true, mediaFile: "", playbackId: "text-play" });
  assert.equal(viewer.host.parentNode, h.canvas, "keep the outgoing deck until capture");
  await next;
  assert.equal(viewer.host.parentNode, null);
  assert.equal(h.context.window._pptxMediaViewer, null);
  gate.resolve();
  assert.equal(await old, false);
  assert.equal(h.context.isPptx, false);
  assert.equal(h.context.pptxCurrentSlide, 0);
  assert.deepEqual(h.publications(), []);
});

for (const [label, invalidate] of [
  ["file", (h) => { h.context.mediaFile = "/different.pptx"; }],
  ["playback", (h) => { h.context.audiencePlaybackId = "other-play"; }],
  ["source generation", (h) => { h.context.videoSourceGeneration += 1; }],
  ["activation generation", (h) => { h.context.slipstreamActivationGeneration += 1; }],
  ["viewer", (h) => { h.context.window._pptxMediaViewer = {}; }],
  ["content type", (h) => { h.context.isPptx = false; }],
  ["load generation", (h) => { h.context.pptxMediaGeneration += 1; }],
]) {
  test(`ownership rechecks ${label} after render, before publication`, async () => {
    const h = harness();
    const viewer = await h.ready();
    const gate = hold(h, "render");
    const old = h.show(1);
    await gate.started;
    invalidate(h);
    gate.resolve();
    assert.equal(await old, false);
    assert.equal(h.context.pptxCurrentSlide, 0);
    assert.deepEqual(h.phases(viewer), ["render:1"]);
    assert.deepEqual(h.publications(), []);
    assert.deepEqual(h.transitions, []);
  });
}

test("only the current load can claim the opening frame when imports finish out of order", async () => {
  const openingFrame = { id: "openingPptxFrame", removeAttribute(name) { delete this[name]; } };
  const h = harness(openingFrame);
  const gate = hold(h, "import");
  const old = h.load(1);
  await gate.started;
  delete h.hooks.import;
  h.changeSource();
  assert.equal(await h.load(3), true);
  gate.resolve();
  assert.equal(await old, false);
  assert.deepEqual(h.calls.filter(({ phase }) => phase === "read").map(({ file }) => file), ["/deck-b.pptx"]);
  assert.equal(h.viewers.length, 1);
  assert.equal(h.context.window._pptxMediaViewer, h.viewers[0]);
  assert.equal(h.viewers[0].openingFrame, openingFrame);
  assert.equal(await h.load(4), true);
  assert.equal(h.viewers[1].openingFrame, null);
});

test("file reads overlap viewer startup and a superseded read cannot publish", async () => {
  const h = harness();
  const started = deferred();
  const gate = deferred();
  h.hooks.read = async (file) => {
    if (file !== "/deck-a.pptx") return { file };
    started.resolve();
    return gate.promise;
  };
  const old = h.load(1);
  await started.promise;
  h.changeSource();
  assert.equal(await h.load(3), true);
  gate.resolve({ file: "/deck-a.pptx" });
  assert.equal(await old, false);
  assert.equal(h.viewers.length, 2);
  assert.ok(h.viewers[0].destroyed);
  assert.equal(h.viewers[1].file, "/deck-b.pptx");
  assert.deepEqual(h.publications().map((payload) => payload.url), ["/deck-b.pptx"]);
});

for (const reject of [false, true]) {
  test(`a superseded same-file open ${reject ? "rejection" : "completion"} cannot clear or replace the new viewer`, async () => {
    const h = harness();
    const gate = hold(h, "open", (viewer) => viewer === h.viewers[0]);
    const old = h.load(1);
    await gate.started;
    const oldViewer = h.viewers[0];
    assert.equal(await h.load(5), true, "new load generation invalidates even identical file/playback");
    const replacement = h.viewers[1];
    if (reject) gate.reject(new Error("obsolete open failed"));
    else gate.resolve();
    assert.equal(await old, false);
    assert.ok(oldViewer.destroyed >= 1);
    assert.equal(oldViewer.host.parentNode, null);
    assert.equal(replacement.destroyed, 0);
    assert.equal(h.context.window._pptxMediaViewer, replacement);
    assert.equal(h.canvas.children[0], replacement.host);
    assert.equal(h.context.pptxCurrentSlide, 5);
    assert.deepEqual(h.publications().map((payload) => payload.slideIndex), [5]);
  });
}

test("navigation while open is pending supersedes the configured initial slide", async () => {
  const h = harness();
  const gate = hold(h, "open");
  const pending = h.load(1);
  await gate.started;
  const transition = { effect: "fade" };
  h.handlers.get("pptx-goto-slide")(null, { slideIndex: 6, playbackId: "play-a", filePath: "/deck-a.pptx", transition });
  h.handlers.get("pptx-goto-slide")(null, { slideIndex: 2, playbackId: "wrong" });
  h.handlers.get("pptx-goto-slide")(null, { slideIndex: 3, filePath: "/wrong.pptx" });
  gate.resolve();
  assert.equal(await pending, true);
  assert.deepEqual(h.phases(h.viewers[0]), ["open:1", "render:6"]);
  assert.equal(h.context.pptxCurrentSlide, 6);
  assert.equal(h.transitions[0].transition, transition);
  assert.deepEqual(h.publications().map((payload) => payload.slideIndex), [6]);
});

test("a superseded image decode cannot publish to the stage", async () => {
  const { context, sends } = harness();
  const decoding = deferred();
  const started = deferred();
  context.img = { style: {}, decode() { started.resolve(); return decoding.promise; } };
  vm.runInContext([fn("awaitProjectionImageReady"), fn("activateImageTarget")].join("\n"), context);
  const first = context.applySlipstream({ isImg: true, mediaFile: "/image.png", playbackId: "image" });
  await started.promise;
  assert.equal(context.audiencePlaybackId, "play-a");
  assert.deepEqual(sends, []);
  const next = context.applySlipstream({ isText: true, playbackId: "text" });
  decoding.resolve();
  await Promise.all([first, next]);
  assert.equal(context.audiencePlaybackId, "text");
  assert.deepEqual(sends.map(({ payload }) => payload.playbackId), ["text"]);
});

test("failed teardown and video startup leave playback identity and stage media intact", async () => {
  const { context, sends } = harness();
  context.teardownImageElement = () => { throw new Error("teardown failed"); };
  const data = { mediaFile: "/video.mp4", playbackId: "video" };
  await assert.rejects(context.applySlipstream(data), /teardown failed/);
  assert.equal(context.audiencePlaybackId, "play-a");
  assert.equal(context.pendingSlipstream, null);
  context.teardownImageElement = () => {};
  context.activateVideoTarget = async () => {
    context.publishStageLocalMedia("video", data.mediaFile);
    throw new Error("startup failed");
  };
  await assert.rejects(context.applySlipstream(data), /startup failed/);
  assert.equal(context.audiencePlaybackId, "play-a");
  assert.equal(context.pendingSlipstream, null);
  assert.deepEqual(sends, []);
});

test("video startup defers the stage descriptor, playback state and a short clip's end until commit", async () => {
  const { context, sends } = harness();
  const gate = deferred();
  const started = deferred();
  Object.assign(context, {
    loopFile: false, strtvl: null, playbackSyncPhase: "stable",
    consumePauseSyncIntent: () => "implicit", projectionVideoUrl: url => url,
  });
  vm.runInContext(["bindProjectionVideoEndHandler", "projectionVideoAtEnd", "playbackStateUpdate"]
    .map(fn).join("\n"), context);
  context.activateVideoTarget = async data => {
    context.setProjectionVideoSource(data.mediaFile);
    context.bindProjectionVideoEndHandler();
    Object.assign(context.video, { currentTime: 0.1, paused: true, ended: true });
    context.playbackStateUpdate();
    context.video.onended();
    started.resolve();
    await gate.promise;
  };
  const pending = context.applySlipstream({ mediaFile: "/video.mp4", playbackId: "video" });
  await started.promise;
  assert.equal(context.audiencePlaybackId, "play-a");
  assert.deepEqual(sends, []);
  gate.resolve();
  await pending;
  assert.equal(context.audiencePlaybackId, "video");
  assert.deepEqual(sends.map(({ channel, payload }) => [channel, payload.playbackId]), [
    ["stage-local-media", "video"], ["playback-state-change", "video"], ["media-playback-ended", "video"],
  ]);
  assert.equal(sends[0].payload.kind, "video");
  assert.equal(sends[0].payload.url, "/video.mp4");
});

test("PPTX navigation follows the incoming identity before the stage and audience commit together", async () => {
  const h = harness();
  const gate = hold(h, "open");
  const pending = h.context.applySlipstream({ isPptx: true, mediaFile: "/next.pptx", playbackId: "next" });
  await gate.started;
  assert.equal(h.context.audiencePlaybackId, "play-a");
  assert.deepEqual(h.sends, []);
  const navigate = h.handlers.get("pptx-goto-slide");
  navigate(null, { slideIndex: 5, playbackId: "next" });
  navigate(null, { slideIndex: 2, playbackId: "play-a" });
  gate.resolve();
  await pending;
  assert.equal(h.context.audiencePlaybackId, "next");
  assert.equal(h.context.pptxCurrentSlide, 5);
  assert.deepEqual(h.sends.map(({ payload }) => [payload.kind, payload.playbackId, payload.slideIndex]),
    [["pptx", "next", 5]]);
});

test("a queued non-PPTX take invalidates an in-flight PPTX activation without stale publication", async () => {
  const h = harness();
  const gate = hold(h, "open");
  const old = h.context.applySlipstream({ isPptx: true, mediaFile: "/old.pptx", playbackId: "old", pptxStartSlide: 1 });
  await gate.started;
  assert.equal(h.context.audiencePlaybackId, "play-a");
  assert.deepEqual(h.sends, []);
  const viewer = h.viewers[0];
  const next = h.context.applySlipstream({ isText: true, mediaFile: "", playbackId: "new" });
  assert.equal(viewer.host.parentNode, null);
  gate.resolve();
  await Promise.all([old, next]);
  assert.equal(h.context.audiencePlaybackId, "new");
  assert.equal(h.context.isPptx, false);
  assert.equal(h.context.window._pptxMediaViewer, null);
  assert.deepEqual(h.publications(), []);
  assert.deepEqual(h.sends.map(({ payload }) => payload.playbackId), ["new"]);
});

for (const phase of ["import", "read", "open", "render"]) {
  test(`an active ${phase} failure cleans up initialization and permits a fresh load`, async () => {
    const h = harness();
    h.hooks[phase] = async () => { throw new Error(`${phase} failed`); };
    await assert.rejects(h.load(1), new RegExp(`${phase} failed`));
    assert.equal(h.context.window._pptxMediaViewer, null);
    assert.equal(h.context.pptxMediaLoad, null);
    assert.equal(h.canvas.children.length, 0);
    assert.equal(h.canvas.style.display, "none");
    assert.ok(h.viewers.every((viewer) => viewer.destroyed >= 1));
    assert.deepEqual(h.publications(), []);
    delete h.hooks[phase];
    assert.equal(await h.load(4), true);
    assert.equal(h.context.pptxCurrentSlide, 4);
    assert.deepEqual(h.publications().map((payload) => payload.slideIndex), [4]);
  });
}

test(`a slide render rejection does not publish an unpainted slide or poison the render queue`, async () => {
  const h = harness();
  const viewer = await h.ready();
  const gate = hold(h, "render", (_viewer, index) => index === 1);
  const pending = h.show(1);
  await gate.started;
  gate.reject(new Error(`render failed`));
  await assert.rejects(pending, /render failed/);
  assert.equal(h.context.pptxCurrentSlide, 0);
  assert.deepEqual(h.publications(), []);
  assert.deepEqual(h.transitions, []);
  assert.equal(await h.show(2), true);
  assert.equal(h.context.window._pptxMediaViewer, viewer);
  assert.equal(h.context.pptxCurrentSlide, 2);
  assert.deepEqual(h.publications().map((payload) => payload.slideIndex), [2]);
});

test("a stale render rejection allows an already queued newer slide to finish", async () => {
  const h = harness();
  await h.ready();
  const gate = hold(h, "render", (_viewer, index) => index === 1);
  const old = h.show(1);
  await gate.started;
  const latest = h.show(2);
  gate.reject(new Error("old slide failed"));
  assert.equal(await old, false);
  assert.equal(await latest, true);
  assert.deepEqual(h.publications().map((payload) => payload.slideIndex), [2]);
});

test("a live position during startup supersedes the pending opening triggers before first paint", async () => {
  const h = harness();
  const opening = deferred();
  h.context.hasPptxOpeningTriggers = true;
  const invoke = h.context.ipcRenderer.invoke;
  h.context.ipcRenderer.invoke = (channel, file) =>
    channel === "pptx-opening-triggers" ? opening.promise : invoke(channel, file);
  const gate = hold(h, "open");
  const loading = h.context.loadMedia();
  await gate.started;
  const triggers = [{ after: 1, shapeId: "card3" }];
  await h.show(2, null, 1, true, triggers);
  gate.resolve();
  await loading;
  opening.reject(new Error("obsolete trigger reply"));
  assert.deepEqual(h.viewers[0].position, { index: 2, clicks: 1, live: false, triggers });
  assert.deepEqual(h.publications().map(msg => msg.slideIndex), [2]);
});

test("teardown releases startup while its opening trigger reply is outstanding", async () => {
  const h = harness();
  const opening = deferred();
  const gate = hold(h, "open");
  const loading = h.load(0, null, 0, opening.promise);
  await gate.started;
  gate.resolve();
  await new Promise(setImmediate);
  h.context.teardownPptxViewer();
  assert.equal(await loading, false);
  opening.reject(new Error("late IPC failure"));
  assert.deepEqual(h.publications(), []);
});

test("a trigger received during the first render commits before audience-ready", async () => {
  const h = harness();
  const first = hold(h, "render");
  const startup = h.context.bootstrapMediaWindow();
  await first.started;
  const latest = hold(h, "render");
  const triggers = [{ after: 0, shapeId: "question" }];
  const update = h.show(0, null, 0, true, triggers);
  first.resolve();
  await latest.started;
  await new Promise(setImmediate);
  const announcedEarly = h.sends.some(({ channel }) => channel === "audience-output-ready");
  latest.resolve();
  await Promise.all([startup, update]);
  assert.equal(announcedEarly, false);
  assert.deepEqual(h.viewers[0].position, { index: 0, clicks: 0, live: false, triggers });
  assert.equal(h.publications().length, 1);
  assert.equal(h.sends.filter(({ channel }) => channel === "audience-output-ready").length, 1);
});

test("startup and PPTX slipstream share guarded setup", async () => {
  const h = harness();
  h.context.pptxStartSlide = 2;
  await h.context.loadMedia();
  assert.equal(h.context.pptxCurrentSlide, 2);
  const initial = h.viewers[0];
  await h.context.applySlipstream({ isPptx: true, mediaFile: "/deck-b.pptx", playbackId: "play-b", pptxStartSlide: 5 });
  assert.ok(initial.destroyed >= 1);
  assert.equal(h.context.pptxCurrentSlide, 5);
  await h.drain();
  assert.equal(h.canvas.children[0].painted, 5);
  assert.equal(h.viewers[1].maxActive, 1);

  const fromText = harness();
  fromText.context.isPptx = false;
  fromText.context.isText = true;
  await fromText.context.applySlipstream({ isPptx: true, mediaFile: "/first.pptx", playbackId: "first", pptxStartSlide: 3 });
  await fromText.drain();
  assert.equal(fromText.canvas.children[0].painted, 3);
});

test("non-PPTX initial loading invalidates an open before it can commit", async () => {
  const h = harness();
  const gate = hold(h, "open");
  const pending = h.load(1);
  await gate.started;
  const viewer = h.viewers[0];
  h.context.logoHoldOnly = true;
  h.context.isPptx = false;
  await h.context.loadMedia();
  assert.equal(viewer.host.parentNode, null);
  gate.resolve();
  assert.equal(await pending, false);
  assert.equal(h.context.window._pptxMediaViewer, null);
  assert.deepEqual(h.publications(), []);
});

test("startup opens the deck during compositor setup and waits for both before publication", async () => {
  const h = harness();
  const compositor = deferred();
  h.context.createAudienceTransitions = () => compositor.promise;
  const open = hold(h, "open");
  const startup = h.context.bootstrapMediaWindow();
  await open.started;
  open.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(h.publications(), []);
  assert.ok(!h.context.window._pptxMediaViewer);
  assert.ok(!h.sends.some(({ channel }) => channel === "audience-output-ready"));
  compositor.resolve(null);
  await startup;
  assert.equal(h.context.window._pptxMediaViewer, h.viewers[0]);
  assert.equal(h.sends.filter(({ channel }) => channel === "audience-output-ready").length, 1);
});

test("compositor failure disposes a pending deck even when its open finishes late", async () => {
  const h = harness();
  const compositor = deferred();
  h.context.createAudienceTransitions = () => compositor.promise;
  const open = hold(h, "open");
  const startup = h.context.bootstrapMediaWindow();
  await open.started;
  compositor.reject(new Error("compositor failed"));
  await assert.rejects(startup, /compositor failed/);
  open.resolve();
  await new Promise(setImmediate);
  assert.equal(h.viewers[0].host.parentNode, null);
  assert.ok(!h.context.window._pptxMediaViewer);
  assert.deepEqual(h.publications(), []);
  assert.ok(!h.sends.some(({ channel }) => channel === "audience-output-ready"));
});

test("an obsolete startup PPTX cannot acknowledge a new non-PPTX playback as ready", async () => {
  const h = harness();
  const gate = hold(h, "open");
  const startup = h.context.bootstrapMediaWindow();
  await gate.started;
  await h.context.applySlipstream({ isText: true, mediaFile: "", playbackId: "replacement" });
  gate.resolve();
  await startup;
  assert.deepEqual(h.sends.filter(({ channel }) => channel === "audience-output-ready"), []);
  assert.equal(h.context.audiencePlaybackId, "replacement");
});

test("startup acknowledges a successfully rendered PPTX, but not a superseded same-identity load", async () => {
  const h = harness();
  await h.context.bootstrapMediaWindow();
  assert.deepEqual(h.sends.filter(({ channel }) => channel === "audience-output-ready").map(({ payload }) => payload.playbackId), ["play-a"]);

  const cancelled = harness();
  const gate = hold(cancelled, "open", (viewer) => viewer === cancelled.viewers[0]);
  const startup = cancelled.context.bootstrapMediaWindow();
  await gate.started;
  assert.equal(await cancelled.load(4), true);
  gate.resolve();
  await startup;
  assert.deepEqual(cancelled.sends.filter(({ channel }) => channel === "audience-output-ready"), []);
  assert.equal(cancelled.context.pptxCurrentSlide, 4);
});

test("invalid navigation is ignored and out-of-range slides publish the actual clamped index", async () => {
  const h = harness();
  const viewer = await h.ready();
  for (const index of [-1, 1.5, NaN, Infinity, "2"]) assert.equal(await h.show(index), false);
  assert.deepEqual(h.phases(viewer), []);
  assert.equal(await h.show(99), true);
  assert.equal(h.context.pptxCurrentSlide, 7);
  assert.deepEqual(h.publications().map((payload) => payload.slideIndex), [7]);
});
test("opening a deck keeps the latest warmup when the compositor becomes ready mid-open", async () => {
  const h = harness();
  const opening = hold(h, "open");
  const init = deferred();
  h.context.window._emsAudienceTransitionsInit = init.promise;
  const loading = h.load();
  await opening.started;
  const viewer = h.viewers[0];
  viewer.preparePictures(["blob:old"]);
  const received = [];
  h.context.audienceTransitions = {
    preparePptxPictures: (_host, urls) => received.push(urls),
  };
  init.resolve();
  viewer.preparePictures([]);
  opening.resolve();
  assert.equal(await loading, true);
  assert.deepEqual(received, [[]]);
});
