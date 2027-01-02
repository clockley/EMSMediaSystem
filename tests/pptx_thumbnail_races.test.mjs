import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";

const source = await readFile(new URL("../src/control-window/app-preview-controller.mjs", import.meta.url), "utf8");
function fn(name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"));
  assert.ok(match, name);
  return match[0];
}

function harness() {
  const requests = [];
  const paints = [];
  const viewport = { clientWidth: 240, querySelector: () => null, replaceChildren() {} };
  const button = { isConnected: true, dataset: { slideIndex: "0" }, querySelector: () => viewport };
  const context = vm.createContext({
    pptxPlayback: { frame: { isConnected: true } },
    pptxThumbnailMediaUrl: "ems-media://e0123456789abcdef/deck-1/deck.pptx",
    pptxPreviewItem: null, pptxPreviewEpoch: 1, pptxFilePath: "/deck.pptx", pptxThumbnailRenderToken: 1,
    pptxThumbnailRequests: new Map(), pptxThumbnailHandleOwners: new Map(), pptxThumbnailHandles: new Map(),
    pptxPreviewRequestToken: 1, pptxCurrentSlide: 0, pptxSlideNavigationPromise: null,
    pptxSlideNavigationTarget: null, pptxSlideCount: 1,
    emsThumbnailUrlFromMediaUrl: (url, index, opts) => `${url}#${index}:${opts.width}`,
    document: {
      createElement() {
        const deferred = Promise.withResolvers();
        const img = {
          src: "",
          naturalWidth: 160,
          naturalHeight: 90,
          decode() { return deferred.promise; },
        };
        requests.push({ ...deferred, img });
        return img;
      },
    },
    paintPptxThumbnail(_viewport, _button, index) { paints.push(index); },
    console,
    clampPptxSlideIndex: n => n,
    isCurrentPptxPreviewRequest: token => context.pptxPreviewRequestToken === token,
    updatePptxNavigatorSelection() {}, isActiveMediaWindow: () => false,
    isQueueItemPptx: () => true, normalizeMediaPathForCompare: value => value,
    isSavedPptxSlideIndex: value => Number.isInteger(value) && value >= 0,
  });
  vm.runInContext(["renderPptxThumbnail", "unmountPptxThumbnail", "queuePptxPreviewAction", "jumpToPptxSlide", "pptxStartSlideForItem"].map(fn).join("\n"), context);
  return { context, button, requests, paints, render: () => context.renderPptxThumbnail(0, button) };
}

test("only the current, clipped selection scrolls the PowerPoint rail", () => {
  const callbacks = [], scrolled = [];
  class IntersectionObserver {
    constructor(callback) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  }
  const children = [0, 1].map(index => ({
    classList: { add() {}, remove() {} }, setAttribute() {},
    scrollIntoView() { scrolled.push(index); },
  }));
  const context = vm.createContext({
    pptxSelectedThumbnail: null, pptxSelectionObserver: null, pptxCurrentSlide: 0,
    window: { IntersectionObserver }, IntersectionObserver,
    document: { getElementById: () => ({ children }), querySelector: () => null },
  });
  vm.runInContext(fn("updatePptxNavigatorSelection"), context);
  context.updatePptxNavigatorSelection();
  context.pptxCurrentSlide = 1;
  context.updatePptxNavigatorSelection();
  callbacks[0]([{ intersectionRatio: 0 }]);
  callbacks[1]([{ intersectionRatio: 0.25 }, { intersectionRatio: 1 }]);
  context.updatePptxNavigatorSelection();
  assert.equal(callbacks.length, 2);
  assert.deepEqual(scrolled, []);
  context.pptxCurrentSlide = 0;
  context.updatePptxNavigatorSelection();
  callbacks[2]([{ intersectionRatio: 0.5 }]);
  assert.deepEqual(scrolled, [0]);
});

test("observer and layout refresh deduplicate the same pending rail thumbnail", async () => {
  const h = harness();
  const first = h.render();
  const duplicate = h.render();
  await Promise.resolve();
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0].img.src, /^ems-media:.*#0:/);
  h.requests[0].resolve();
  await Promise.all([first, duplicate]);
  assert.deepEqual(h.paints, [0]);
  assert.equal(h.context.pptxThumbnailRequests.size, 0);
});

test("the rail keeps four WebP requests in flight while decode and paint are pending", async () => {
  const { context, button, requests, paints } = harness();
  const frames = [];
  Object.assign(context, {
    pptxThumbnailActiveCount: 0, pptxThumbnailPendingQueue: new Map(),
    pptxThumbnailPaintRaf: 0, pptxPendingThumbnailPaints: [],
    requestAnimationFrame(cb) { return frames.push(cb); },
  });
  vm.runInContext([
    source.match(/^const MAX_CONCURRENT_PPTX_THUMBNAILS = .*;$/m)[0],
    fn("enqueuePptxThumbnail"), fn("pumpPptxThumbnailQueue"),
  ].join("\n"), context);
  for (let i = 0; i < 8; i++) {
    context.enqueuePptxThumbnail(i, { ...button, dataset: { slideIndex: String(i) } }, 208);
  }
  assert.equal(requests.length, 4);
  assert.equal(new Set(requests.map(r => r.img.src)).size, 4);
  requests[2].img.onload();
  assert.equal(requests.length, 5);
  requests[2].resolve();
  await new Promise(setImmediate);
  assert.equal(requests.length, 5, "decode must not release the same slot twice");
  for (const i of [0, 1, 3]) requests[i].img.onload();
  assert.equal(requests.length, 8);
  assert.deepEqual(paints, []);
  for (const req of requests) req.resolve();
  await new Promise(setImmediate);
  assert.equal(context.pptxThumbnailActiveCount, 0);
  assert.equal(frames.length, 1);
  frames[0]();
  await new Promise(setImmediate);
  assert.deepEqual(paints.sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(context.pptxThumbnailRequests.size, 0);
});

test("unmounting offscreen thumbnails immediately frees slots and evicts pending RAF paints", async () => {
  const { context, button, requests, paints } = harness();
  const frames = [];
  Object.assign(context, {
    pptxThumbnailActiveCount: 0, pptxThumbnailPendingQueue: new Map(),
    pptxThumbnailPaintRaf: 0, pptxPendingThumbnailPaints: [],
    requestAnimationFrame(cb) { return frames.push(cb); },
  });
  vm.runInContext([
    source.match(/^const MAX_CONCURRENT_PPTX_THUMBNAILS = .*;$/m)[0],
    fn("enqueuePptxThumbnail"), fn("pumpPptxThumbnailQueue"),
  ].join("\n"), context);

  const buttons = Array.from({ length: 6 }, (_, i) => ({ ...button, dataset: { slideIndex: String(i) } }));
  for (let i = 0; i < 6; i++) context.enqueuePptxThumbnail(i, buttons[i], 208);
  assert.equal(requests.length, 4);

  // Unmounting an in-flight load synchronously releases its slot to queued slide 4.
  context.unmountPptxThumbnail(0, buttons[0]);
  assert.equal(requests[0].img.onload, null);
  assert.equal(requests[0].img.src, "");
  assert.equal(requests.length, 5);

  // Slide 1 finishes decoding and queues a RAF paint, then leaves the viewport before RAF fires.
  requests[1].img.onload();
  assert.equal(requests.length, 6);
  requests[1].resolve();
  await new Promise(setImmediate);
  assert.equal(context.pptxPendingThumbnailPaints.length, 1);
  context.unmountPptxThumbnail(1, buttons[1]);
  assert.equal(context.pptxPendingThumbnailPaints.length, 0);

  for (const req of requests.slice(2)) {
    req.img.onload?.();
    req.resolve();
  }
  requests[0].resolve();
  await new Promise(setImmediate);
  assert.equal(context.pptxThumbnailActiveCount, 0);
  frames[0]?.();
  await new Promise(setImmediate);
  assert.deepEqual(paints.sort(), [2, 3, 4, 5]);
  assert.equal(context.pptxThumbnailRequests.size, 0);
});

test("leaving the visible rail cancels pending publication and clears image src", async () => {
  const h = harness();
  const pending = h.render();
  await Promise.resolve();
  h.context.unmountPptxThumbnail(0, h.button);
  assert.equal(h.requests[0].img.src, "");
  h.requests[0].resolve();
  await pending;
  assert.deepEqual(h.paints, []);
});

test("a stale thumbnail finally cannot erase a replacement request for the same button", async () => {
  const h = harness();
  const old = h.render();
  await Promise.resolve();
  h.context.unmountPptxThumbnail(0, h.button);
  const replacement = h.render();
  await Promise.resolve();
  assert.equal(h.requests.length, 2);
  h.requests[0].resolve();
  await old;
  assert.equal(h.context.pptxThumbnailRequests.size, 1);
  h.requests[1].resolve();
  await replacement;
  assert.deepEqual(h.paints, [0]);
});

test("queued navigation cannot jump a replacement deck or save stale state", async () => {
  const h = harness();
  const gate = Promise.withResolvers();
  const renders = [];
  h.context.showPptxSlide = index => { renders.push(index); return gate.promise; };
  h.context.rememberPptxSlide = () => assert.fail("stale slide was saved");
  const old = h.context.jumpToPptxSlide(1);
  const queued = h.context.jumpToPptxSlide(2);
  h.context.pptxPlayback = { frame: { isConnected: true } };
  h.context.pptxPreviewRequestToken++;
  gate.resolve(true);
  await Promise.all([old, queued]);
  assert.deepEqual(renders, [1]);
});

test("saved initial slide of an unopened deck is not bounded by the previous deck", () => {
  const h = harness();
  assert.equal(h.context.pptxStartSlideForItem({ path: "/new-deck.ppt", pptxSlideIndex: 7 }), 7);
});
test("rapid A, B, A thumbnail clicks publish the final A and coalesce consecutive duplicates", async () => {
  const { context } = harness();
  const gate = Promise.withResolvers();
  const published = [];
  context.showPptxSlide = async index => {
    await gate.promise;
    context.pptxCurrentSlide = index;
    return true;
  };
  context.publishPptxPosition = () => published.push(context.pptxCurrentSlide);
  const clicks = [1, 2, 1, 1].map(index => context.jumpToPptxSlide(index));
  gate.resolve();
  await Promise.all(clicks);
  assert.deepEqual(published, [1, 2, 1]);
});

test("PPTX thumbnail click updates live audience slide only when this PPTX is live", async () => {
  const { context } = harness();
  const live = [];
  const saved = [];
  let active = true;
  let cue = null;
  const gate = Promise.withResolvers();
  Object.assign(context, {
    window: { dispatchEvent() {} }, Event,
    isActiveMediaWindow: () => active,
    activeMediaWindowContentType: "pptx",
    isQueuePlaying: true,
    currentQueueIndex: 0,
    currentPreviewCue: () => cue,
    rememberPptxSlide: (_, index) => { saved.push(index); return false; },
    sendPptxSlideToMediaWindow: index => live.push(index),
    showPptxSlide: async index => {
      await gate.promise;
      context.pptxCurrentSlide = index;
      return true;
    },
  });
  vm.runInContext(fn("publishPptxPosition"), context);

  // Coalescing distinct syncLive modes on the same slide, and publishing when live.
  const cueJump = context.jumpToPptxSlide(1, { syncLive: false });
  const liveJump = context.jumpToPptxSlide(1);
  gate.resolve();
  await Promise.all([cueJump, liveJump]);
  assert.deepEqual(saved, [1, 1]);
  assert.deepEqual(live, [1]);

  // Clicking a thumbnail when previewing a separate cued PPTX does NOT change audience slide.
  cue = { index: 2 };
  await context.jumpToPptxSlide(2);
  assert.deepEqual(live, [1]);

  // Clicking a thumbnail when nothing is presenting or non-PPTX is live does NOT take it live.
  cue = null;
  active = false;
  await context.jumpToPptxSlide(3);
  active = true;
  context.activeMediaWindowContentType = "video";
  await context.jumpToPptxSlide(4);
  assert.deepEqual(live, [1]);
});

test("Next and Take Live observe queued thumbnail jumps in operator order", async () => {
  const { context } = harness();
  vm.runInContext([fn("stepPptxPreview"), fn("pptxPositionForItem")].join("\n"), context);
  const gate = Promise.withResolvers();
  const published = [];
  let slide = 0;
  context.showPptxSlide = async index => {
    await gate.promise;
    context.pptxCurrentSlide = slide = index;
    return true;
  };
  Object.assign(context.pptxPlayback, {
    viewer: {}, step: async () => ++slide, snapshotPosition: async () => ({ slideIndex: slide }),
  });
  context.publishPptxPosition = () => published.push(context.pptxCurrentSlide);
  const first = context.jumpToPptxSlide(1);
  const second = context.jumpToPptxSlide(4);
  const next = context.stepPptxPreview(true);
  context.pptxPreviewItem = { path: "/deck.pptx" };
  const snapshot = context.pptxPositionForItem(context.pptxPreviewItem);
  const last = context.jumpToPptxSlide(4);
  gate.resolve();
  await Promise.all([first, second, next, last]);
  assert.deepEqual(published, [1, 4, 5, 4]);
  assert.equal((await snapshot).slideIndex, 5);
});

test("a tab restore cannot remember an audience reply for another deck or reopen a superseded preview", async () => {
  const { context } = harness();
  const reply = Promise.withResolvers();
  const saved = [];
  Object.assign(context, {
    isActiveMediaWindow: () => true,
    audiencePlaybackCoordinator: { activePlaybackId: () => "live" },
    mediaQueue: [{ path: "/a.pptx" }], currentPreviewCue: () => null,
    currentLiveQueueItem: () => context.mediaQueue[0], updateQueueFileLabel() {},
    activeResolvedMediaFile: "/staged-a.pptx",
    currentPptxPreviewFilePath: () => "/a.pptx",
    isNonPptxPreviewCueActive: () => false,
    setSharedRendererState() {}, mediaPlayerInputState: {},
    findQueueIndexByPath: () => -1, previewLoadToken: 0,
    invoke: () => reply.promise,
    rememberPptxSlide: (...args) => saved.push(args),
  });
  context.document.getElementById = () => null;
  vm.runInContext([fn("getLivePptxSlideFromMediaWindow"), fn("restorePptxPreviewForMediaTab")].join("\n"), context);
  const restore = context.restorePptxPreviewForMediaTab();
  context.previewLoadToken++;
  reply.resolve({ filePath: "/staged-a.pptx", playbackId: "live", slideIndex: 2 });
  await restore;
  assert.deepEqual(saved, []);
  assert.equal(await context.getLivePptxSlideFromMediaWindow("/b.pptx"), undefined);
  assert.deepEqual(saved, []);
  assert.equal(await context.getLivePptxSlideFromMediaWindow("/a.pptx"), 2);
  assert.deepEqual(saved, [["/a.pptx", 2, context.mediaQueue[0]]]);
});

test("replacing a pending source check cancels only the obsolete read", async () => {
  const checks = [];
  const live = new AbortController();
  const context = vm.createContext({
    AbortController, pptxSourceCheckController: null, pptxOpenAbortController: live,
    pptxPreviewRequestToken: 0, pptxSlideNavigationPromise: null, pptxSlideNavigationTarget: null,
    pptxPreviewItem: null, pptxPreviewSource: {}, pptxCurrentSlide: 0, document: { getElementById: () => ({style: {}}) },
    video: null, resolvePptxPreviewStartSlide: () => 0, hasLoadedPptxPreview: () => true,
    stopPreviewAudioCue() {}, clearVideoPreviewCueOverlay() {}, invoke: () => "ems-media://test/deck",
    openPowerPointSource(_, signal) {
      const request = Promise.withResolvers();
      checks.push({...request, signal});
      return request.promise;
    },
    samePowerPointSource: () => true, clampPptxSlideIndex: n => n,
    setPreviewStackSurface() {}, syncPreviewAudioTrackState() {}, PREVIEW_SURFACE_PPTX: "pptx",
  });
  vm.runInContext(["nextPptxPreviewRequestToken", "isCurrentPptxPreviewRequest", "loadPptxPreview"].map(fn).join("\n"), context);
  const open = () => context.loadPptxPreview("/deck.pptx", {resolvedPath: "/deck.pptx", preserveLiveBible: true});
  const first = open();
  await Promise.resolve();
  const second = open();
  await Promise.resolve();
  assert.ok(checks[0].signal.aborted);
  checks[0].reject(new Error("obsolete read"));
  await first;
  assert.equal(context.pptxSourceCheckController.signal, checks[1].signal);
  checks[1].resolve({});
  await second;
  assert.equal(context.pptxSourceCheckController, null);
  assert.equal(live.signal.aborted, false);
});

test("loadPptxPreview reuses an open deck even when resolvedPath is omitted", async () => {
  let disposed = 0;
  let openCalls = 0;
  let lastOpenOptions = null;
  const existingSource = { kind: "range-archive" };
  const context = vm.createContext({
    AbortController,
    pptxSourceCheckController: null,
    pptxOpenAbortController: null,
    pptxPreviewRequestToken: 0,
    pptxSlideNavigationPromise: null,
    pptxSlideNavigationTarget: null,
    pptxPreviewItem: null, pptxPreviewSource: existingSource,
    pptxThumbnailMediaUrl: "",
    pptxCurrentSlide: 2,
    document: { getElementById: () => ({ style: { setProperty() {} } }) },
    video: null,
    resolvePptxPreviewStartSlide: () => 2,
    hasLoadedPptxPreview: () => true,
    stopLiveAudioPresentation() {},
    stopPreviewAudioCue() {},
    clearVideoPreviewCueOverlay() {},
    mediaReadPayloadForPath: async (filePath) => `/staged${filePath}`,
    invoke: async (_channel, payload) => `ems-media://test${payload}`,
    openPowerPointSource: async (_url, _signal, options) => {
      openCalls += 1;
      lastOpenOptions = options;
      return existingSource;
    },
    samePowerPointSource: (a, b) => a === b,
    clampPptxSlideIndex: (n) => n,
    setPreviewStackSurface() {},
    syncPreviewAudioTrackState() {},
    disposePptxRenderResources: () => { disposed += 1; },
    PREVIEW_SURFACE_PPTX: "pptx",
  });
  vm.runInContext(["nextPptxPreviewRequestToken", "isCurrentPptxPreviewRequest", "loadPptxPreview"].map(fn).join("\n"), context);
  await context.loadPptxPreview("/deck.pptx");
  assert.equal(openCalls, 1);
  assert.equal(lastOpenOptions?.previousSource, existingSource);
  assert.equal(disposed, 0);
  assert.equal(context.pptxThumbnailMediaUrl, "ems-media://test/staged/deck.pptx");
});

test("selecting a new cue cancels an opening deck before resolving the new path", async () => {
  const renderer = await readFile(new URL("../src/control-window/app-preview-playback.mjs", import.meta.url), "utf8");
  const opening = new AbortController();
  const context = vm.createContext({
    previewLoadToken: 1, pptxPreviewRequestToken: 3, pptxPlayback: null,
    pptxSourceCheckController: null, pptxOpenAbortController: opening,
    pptxSlideNavigationPromise: null, pptxSlideNavigationTarget: null,
  });
  vm.runInContext([
    fn("cancelPendingPptxPreviewLoad"), fn("nextPptxPreviewRequestToken"),
    renderer.match(/^function nextPreviewLoadToken\([\s\S]*?^}/m)[0],
  ].join("\n"), context);
  assert.equal(context.nextPreviewLoadToken(), 2);
  assert.equal(opening.signal.aborted, true);
  assert.equal(context.pptxPreviewRequestToken, 4);

  const displayed = new AbortController();
  context.pptxPlayback = {};
  context.pptxOpenAbortController = displayed;
  const check = new AbortController();
  context.pptxSourceCheckController = check;
  context.nextPreviewLoadToken();
  assert.equal(check.signal.aborted, true);
  assert.equal(displayed.signal.aborted, false);
});

test("duplicate PowerPoint cues keep separate saved slides and playback positions", async () => {
  const { context } = harness();
  const first = { path: "/deck.pptx", pptxSlideIndex: 1 };
  const second = { path: "/deck.pptx", pptxSlideIndex: 6 };
  Object.assign(context, {
    mediaQueue: [first, second], pptxPreviewItem: first, pptxSlideCount: 10,
    pptxCurrentSlide: 1, scheduleAutosaveProjectState() {},
    pptxPlayback: { viewer: {}, snapshotPosition: async () => ({ slideIndex: 1, clickCount: 2 }) },
  });
  vm.runInContext([
    "rememberPptxSlide", "isLivePptxPreviewLoaded", "remotePptxSelectSlide",
    "pptxPositionForItem", "resolvePptxPreviewStartSlide",
  ].map(fn).join("\n"), context);
  assert.equal((await context.remotePptxSelectSlide(second, 1, 7)).ok, true);
  assert.equal(first.pptxSlideIndex, 1);
  assert.equal(second.pptxSlideIndex, 7);
  assert.equal(context.resolvePptxPreviewStartSlide(second.path, { queueItem: second }), 7);
  assert.equal((await context.pptxPositionForItem(second)).slideIndex, 7);
  assert.equal((await context.pptxPositionForItem(first)).clickCount, 2);
  context.mediaQueue.reverse();
  assert.equal(context.rememberPptxSlide(first.path, 3), true);
  assert.deepEqual(context.mediaQueue.map(item => item.pptxSlideIndex), [7, 3]);
  context.mediaQueue.pop();
  assert.equal(context.rememberPptxSlide(first.path, 4), false);
});
