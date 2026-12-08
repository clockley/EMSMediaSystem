import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { documentSlideAssets } from "../src/shared/pptx-slide-worker.mjs";
import { readSelectedEntry } from "../src/shared/pptx-selected-entry.mjs";
import * as deckSlides from "../src/shared/pptx-deck-slides.mjs";
import test from "node:test";
import { PptxPlayback } from "../src/shared/pptx-playback.mjs";

function deferred() { return Promise.withResolvers(); }

async function withPlayback(run) {
  const previous = globalThis.document;
  const calls = [];
  const open = deferred();
  const frame = { style: {}, set title(value) {},
    remove() { calls.push("removed"); },
    contentWindow: { openPptxPlayback() { calls.push("open"); return open.promise; } },
  };
  globalThis.document = { createElement: () => frame };
  const viewer = { getSlideCount: () => 3, getCurrentSlide: () => 0,
    goToSlide(index) { calls.push(index); }, destroy() { calls.push("destroyed"); } };
  const playback = new PptxPlayback({ replaceChildren() { queueMicrotask(() => frame.onload?.()); } });
  try { await run({ playback, calls, frame, open, viewer }); }
  finally {
    playback.destroy();
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
  }
}

test("a superseded audience seek cannot promote pictures or paint after parsing", () => withPlayback(async h => {
  const started = deferred(), parsed = deferred(), promotions = [];
  h.playback.viewer = h.viewer;
  h.frame.isConnected = true;
  h.viewer.ensureDeckSlide = index => {
    if (index === 1) { started.resolve(); return parsed.promise; }
  };
  h.viewer.promoteSlidePictures = index => promotions.push(index);
  let revision = 1;
  const first = h.playback.renderSlide(1, 0, true, [], () => revision === 1);
  await started.promise;
  revision++;
  const latest = h.playback.renderSlide(2, 0, true, [], () => revision === 2);
  parsed.resolve();
  await Promise.all([first, latest]);
  assert.deepEqual(promotions, [2]);
  assert.deepEqual(h.calls, [2]);
}));

test("taking a position waits for navigation and drops a queued click on the old slide", () => withPlayback(async h => {
  const loading = deferred();
  let slide = 0;
  h.playback.viewer = h.viewer;
  h.playback.slideCount = 2;
  Object.assign(h.viewer, {
    getCurrentSlide: () => slide,
    ensureDeckSlide: () => loading.promise,
    renderer: { presentationPlayback: { isComplete: () => true } },
  });
  h.frame.contentWindow.advancePptxMain = () => { slide++; };
  h.frame.contentWindow.playPptxTrigger = () => assert.fail("an old slide's trigger fired");
  const next = h.playback.step(true);
  const staleClick = h.playback.step(true, "question", 0);
  const snapshot = h.playback.snapshotPosition();
  assert.equal(slide, 0);
  loading.resolve();
  assert.deepEqual(await snapshot, { slideIndex: 1, clickCount: 0, triggers: [] });
  assert.deepEqual(await Promise.all([next, staleClick]), [1, 1]);
}));

test("playback reads and frame startup overlap, and failed reads release the frame", () => withPlayback(async h => {
  const read = deferred();
  const opening = h.playback.open(read.promise);
  assert.equal(h.frame.style.visibility, "hidden");
  read.reject(new Error("read failed"));
  await assert.rejects(opening, /read failed/);
  assert.ok(h.calls.includes("removed"));
  assert.equal(h.frame.onload, null);
  assert.equal(h.playback.viewer, null);
}));

test("a registered deck starts fetching before frame load and teardown cancels the read", t => withPlayback(async h => {
  const started = deferred();
  t.mock.method(globalThis, "fetch", (_url, { signal }) => {
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  h.playback.host.replaceChildren = () => {}; // Keep frame startup pending.
  const opening = h.playback.open(Promise.resolve("ems-media://test/deck.pptx"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  const signal = await started.promise;
  assert.ok(!h.calls.includes("open"));
  h.playback.destroy();
  await assert.rejects(opening, { name: "AbortError" });
  assert.equal(signal.aborted, true);
  assert.ok(!h.calls.includes("open"));
}));

test("cleared PowerPoint text is applied before the slide frame is shown", () => withPlayback(async h => {
  const applied = [];
  h.frame.contentWindow.setPptxTextCleared = cleared => {
    applied.push([cleared, h.frame.style.visibility]);
  };
  h.playback.setTextCleared(true);
  const opening = h.playback.open(new Uint8Array([1]));
  await new Promise(resolve => setImmediate(resolve));
  h.open.resolve(h.viewer);
  await opening;
  assert.equal(h.frame.style.visibility, "");
  assert.deepEqual(applied.at(-1), [true, "hidden"]);
  assert.equal(h.playback.setTextCleared(false), true);
  assert.deepEqual(applied.at(-1), [false, ""]);
}));

test("a ready frame constructs the viewer while its deck bytes are still pending", () => withPlayback(async h => {
  const bytes = deferred();
  const constructed = deferred();
  const buffer = new ArrayBuffer(8);
  h.frame.contentWindow.openPptxPlayback = async source => {
    constructed.resolve();
    assert.equal(await source, buffer);
    return h.viewer;
  };
  const opening = h.playback.open(bytes.promise);
  await constructed.promise;
  assert.equal(h.frame.style.visibility, "hidden");
  assert.equal(h.playback.viewer, undefined);
  bytes.resolve(buffer);
  await opening;
  assert.equal(h.playback.viewer, h.viewer);
}));

test("teardown releases the frame's wait for an external read that never settles", () => withPlayback(async h => {
  const constructed = deferred();
  let read;
  h.frame.contentWindow.openPptxPlayback = async source => {
    read = source;
    constructed.resolve();
    await source;
    return h.viewer;
  };
  const opening = h.playback.open(deferred().promise);
  await constructed.promise;
  h.playback.destroy();
  await assert.rejects(opening, { name: "AbortError" });
  await assert.rejects(read, { name: "AbortError" });
  assert.equal(h.playback.viewer, null);
}));

test("aborting a playback releases a viewer that finishes parsing late", () => withPlayback(async h => {
  const opening = h.playback.open(new Uint8Array([1]));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.calls.includes("open"));
  h.playback.destroy();
  await assert.rejects(opening, { name: "AbortError" });
  h.open.resolve(h.viewer);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.calls.includes("destroyed"));
  assert.equal(h.playback.viewer, null);
}));

test("an already cancelled playback observes an in-flight failed read", () => withPlayback(async h => {
  h.playback.destroy();
  await assert.rejects(h.playback.open(Promise.reject(new Error("late read failed"))), { name: "AbortError" });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!h.calls.includes("open"));
}));

test("an active parse failure releases its frame without caller cleanup", () => withPlayback(async h => {
  const opening = h.playback.open(new Uint8Array([1]));
  h.open.reject(new Error("parse failed"));
  await assert.rejects(opening, /parse failed/);
  assert.ok(h.calls.includes("removed"));
  assert.equal(h.frame.onload, null);
}));
test("one triggered reveal group gets a repeatable hide and authored click sequences stay intact", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const context = vm.createContext({ window: {}, document: { getElementById() {} } });
  vm.runInContext(source.replace(/^import .*;$/gm, ""), context);
  const reveal = { targetId: "answer", triggerShapeId: "question", trigger: "onShapeClick", presetClass: "entr" };
  const authored = [
    reveal,
    { ...reveal, targetId: "caption", startMode: "withPrevious", trigger: "withPrevious", interactiveSequence: true },
    { ...reveal, targetId: "picture", startMode: "afterPrevious", trigger: "afterPrevious", interactiveSequence: true },
    { ...reveal, triggerShapeId: "other", targetId: "details" },
    { ...reveal, triggerShapeId: "other", targetId: "more-details" },
    { targetId: "bullet", trigger: "onClick", presetClass: "entr" },
  ];
  const slide = { nativeAnimations: [...authored] };
  context.addRevealToggleExits(slide);
  context.addRevealToggleExits(slide);
  assert.equal(slide.nativeAnimations.length, authored.length + 3);
  assert.deepEqual(slide.nativeAnimations.slice(0, authored.length), authored);
  const exits = slide.nativeAnimations.slice(authored.length);
  const [hide] = exits;
  assert.deepEqual(exits.map(effect => effect.targetId), ["answer", "caption", "picture"]);
  assert.deepEqual(exits.map(effect => effect.startMode), ["onClick", "withPrevious", "withPrevious"]);
  const { PresentationAnimationController } = await import("ooxml-ui/pptx");
  const timeline = PresentationAnimationController.fromSlide({ ...slide, elements: [] });
  for (const [index, preset] of ["entr", "exit", "entr"].entries()) {
    const group = timeline.advanceInteractive("question", index * 1000);
    assert.deepEqual(group.steps.map(step => step.presetClass), [preset, preset, preset]);
  }
  assert.equal(hide.presetClass, "exit");
  assert.equal(hide.triggerShapeId, "question");
  assert.equal(hide.targetId, "answer");
  assert.equal(hide.interactiveRestart, true);
});

test("a failed background parse rejects early and late navigation while other slides remain available", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const state = { slides: [{ id: "opening" }] };
  const failed = Promise.withResolvers();
  const parsedOrder = [];
  class Handler {
    loadAdditionalSlides([index]) {
      parsedOrder.push(index);
      return index === 1 ? failed.promise : [{ id: `slide-${index}` }];
    }
  }
  const handler = new Handler();
  const viewer = {
    store: { get: () => state, set: patch => Object.assign(state, patch) },
    getSlideCount: () => state.slides.length, getHandler: () => handler,
    async loadFile(opening) { opening.totalSlideCount = 4; }, destroy() {},
  };
  let startBackground;
  const context = {
    ...deckSlides, readSelectedEntry, scheduler: { yield: () => new Promise(resolve => setImmediate(resolve)) }, window: {}, document: { getElementById: () => ({ querySelectorAll: () => [] }) }, performance,
    createPptxViewer: () => viewer, SelectedSlideSource: class {}, console: { warn() {} },
    setTimeout: fn => { startBackground = fn; }, clearTimeout() {},
    requestAnimationFrame() {}, cancelAnimationFrame() {},
    resolveSlideAssets: async (opened, slides) => {
      assert.equal(opened, handler);
      return { slides };
    },
    revokeBlobUrls() {},
    partitionTemplateElements: slides => ({ slides }),
  };
  context.documentSlideAssets = documentSlideAssets;
  vm.runInNewContext(source.replace(/^import .*;$/gm, ""), context);
  await context.window.openPptxPlayback(new ArrayBuffer(1), 0);
  const early = assert.rejects(viewer.ensureDeckSlide(1), /bad slide/);
  startBackground();
  await new Promise(resolve => setImmediate(resolve));
  const jump = viewer.ensureDeckSlide(3);
  assert.equal(viewer.ensureDeckSlide(3), jump);
  assert.deepEqual(parsedOrder, [1]);
  failed.reject(new Error("bad slide"));
  await early;
  await jump;
  await viewer.ensureDeckSlide(2);
  await assert.rejects(viewer.ensureDeckSlide(1), /bad slide/);
  assert.deepEqual(parsedOrder, [1, 3, 2]);
  assert.equal(state.slides[3].id, "slide-3");
  viewer.destroy();
});

test("pending navigation releases opening-image preparation even if an image stalls", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const requested = deferred();
  const image = deferred();
  let frames = 0;
  const context = vm.createContext({
    window: {}, setTimeout, clearTimeout,
    requestAnimationFrame() { frames++; }, cancelAnimationFrame() {},
    document: { getElementById: () => ({ querySelectorAll: () => [{ decode: () => image.promise }] }) },
  });
  vm.runInContext(source.replace(/^import .*;$/gm, ""), context);
  const waiting = context.waitForOpeningPaint(requested.promise);
  requested.resolve();
  await waiting;
  image.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(frames, 0);
});

test("claiming an opening frame keeps its document and teardown cancels a late frame load", () => withPlayback(async h => {
  const ready = deferred();
  h.frame.pptxDocumentReady = ready.promise;
  const host = { moveBefore(frame) { assert.equal(frame, h.frame); } };
  const playback = new PptxPlayback(host, h.frame);
  const opening = playback.open(new Uint8Array([1]));
  assert.equal(h.frame.src, undefined, "claim does not navigate the frame a second time");
  playback.destroy();
  await assert.rejects(opening, { name: "AbortError" });
  ready.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!h.calls.includes("open"));
}));

test("a failed prepared-frame move settles the open and observes cancellation", () => withPlayback(async h => {
  h.frame.pptxDocumentReady = Promise.resolve();
  const playback = new PptxPlayback({ moveBefore() { throw new Error("host detached"); } }, h.frame);
  await assert.rejects(playback.open(deferred().promise), /host detached/);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(playback.abort.signal.aborted);
  assert.ok(!h.calls.includes("open"));
}));

test("opening image preparation shares the viewer's read and skips decode after cancellation", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const path = "ppt/media/image1.png";
  const bytes = deferred();
  const signal = new AbortController();
  const calls = [];
  const context = vm.createContext({
    window: {}, document: { getElementById() {} },
    collectImagePaths: () => ({ paths: [path, "https://example.com/image.png"] }),
    Image: class { constructor() { calls.push("image"); } },
  });
  vm.runInContext(source.replace(/^import .*;$/gm, ""), context);
  const handler = { getImageData(name) { calls.push(name); return bytes.promise; } };
  context.prepareOpeningSlideImages(handler, { check: () => signal.signal.throwIfAborted() }, { slides: [] });
  const normal = handler.getImageData(path);
  signal.abort();
  bytes.resolve("blob:opening-image");
  assert.equal(await normal, "blob:opening-image");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [path]);
});

test("Morph picture warming reuses embedded images and releases them on a jump or teardown", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const decoded = [], released = [];
  const context = vm.createContext({
    window: {}, document: { getElementById() {} },
    Image: class {
      async decode() { decoded.push(this.src); }
      removeAttribute(name) { assert.equal(name, "src"); released.push(this.src); }
    },
  });
  vm.runInContext(source.replace(/^import .*;$/gm, ""), context);
  const picture = imageData => ({type: "picture", imageData});
  const pictures = new Map();
  const urls = Array.from({length: 10}, (_, i) => "blob:" + i);
  context.warmSlidePictures({elements: [{type: "group", children: [
    picture("https://example.com/external.png"), picture(urls[0]), ...urls.map(picture),
  ]}]}, pictures);
  assert.deepEqual(decoded, urls.slice(0, 8));
  const next = {elements: [picture(urls[1]), picture(urls[8])]};
  context.warmSlidePictures(next, pictures, {deferDecode: true});
  assert.deepEqual([...pictures.keys()], [urls[1]]);
  assert.deepEqual(decoded, urls.slice(0, 8));
  context.warmSlidePictures(next, pictures);
  assert.deepEqual(decoded, urls.slice(0, 9));
  context.warmSlidePictures(undefined, pictures);
  assert.equal(pictures.size, 0);
  assert.deepEqual(released.sort(), decoded.sort());
});

test("audience promotion reuses incomplete decodes while the next slide warms", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const started = [], released = [], published = [];
  const pending = deferred();
  const context = vm.createContext({
    window: {}, document: {getElementById() {}},
    Image: class {
      decode() {
        started.push(this.src);
        return this.src === "blob:slow" ? pending.promise : Promise.resolve();
      }
      removeAttribute() { released.push(this.src); }
    },
  });
  vm.runInContext(source.replace(/^import .*;$/gm, ""), context);
  const warm = context.createMorphPictureWarmup(urls => published.push(Array.from(urls)));
  const slide = (...names) => ({elements: names.map(name => ({type: "picture", imageData: "blob:" + name}))});
  const target = slide("ready", "slow"), neighbor = slide("ready", "next");
  warm.prefetch(target);
  await Promise.resolve();
  assert.equal(warm.promote(target), undefined);
  warm.showing(target);
  warm.prefetch(neighbor, {deferDecode: true});
  warm.prefetch(neighbor);
  assert.deepEqual(started, ["blob:ready", "blob:slow", "blob:next"]);
  assert.deepEqual(released, []);
  assert.deepEqual(published.at(-1), ["blob:ready", "blob:next"]);
  warm.promote(neighbor);
  assert.deepEqual(released, ["blob:slow"]);
  pending.resolve();
  await Promise.resolve();
  warm.showing(slide("unrelated"));
  warm.prefetch(undefined);
  assert.deepEqual(released, ["blob:slow", "blob:ready", "blob:next"]);
  warm.dispose();
});

test("settled promoted images are released without canceling a new owner of the same URL", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const jobs = [], released = [];
  const context = vm.createContext({
    window: {}, document: {getElementById() {}},
    Image: class {
      decode() {
        const gate = deferred();
        jobs.push(gate);
        return gate.promise;
      }
      removeAttribute() { released.push(this.src); }
    },
  });
  vm.runInContext(source.replace(/^import .*;$/gm, ""), context);
  const warm = context.createMorphPictureWarmup();
  const slide = {elements: [{type: "picture", imageData: "blob:shared"}]};
  warm.promote(slide);
  warm.showing(slide);
  warm.prefetch(undefined);
  jobs[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ["blob:shared"], "the static slide no longer retains its detached image");

  warm.promote(slide);
  warm.showing(slide);
  warm.prefetch(undefined);
  warm.prefetch(slide);
  jobs[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released.length, 1, "the next slide still owns this picture");

  warm.showing(undefined);
  warm.prefetch(undefined);
  warm.promote(slide);
  warm.showing(slide);
  warm.prefetch(undefined);
  warm.showing(undefined);
  warm.prefetch(undefined);
  warm.prefetch(slide);
  jobs[2].reject(new Error("old decode failed"));
  await new Promise(resolve => setImmediate(resolve));
  warm.prefetch(slide);
  assert.equal(jobs.length, 4, "a late failure cannot evict a replacement image");
  warm.dispose();
  assert.equal(released.length, 4);
});

test("Morph jumps own their decodes until completion, timeout, replacement or teardown", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const timers = new Set(), decodes = new Map(), released = [];
  const context = vm.createContext({
    window: {}, document: {getElementById() {}},
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    Image: class {
      decode() { const gate = deferred(); decodes.set(this.src, gate); return gate.promise; }
      removeAttribute() { released.push(this.src); }
    },
  });
  vm.runInContext(source.replace(/^import .*;$/gm, ""), context);
  const warm = context.createMorphPictureWarmup();
  const slide = name => ({elements: [{type: "picture", imageData: "blob:" + name}]});
  const first = slide("first"), next = slide("next");
  const firstWait = warm.waitFor(first);
  assert.equal(warm.waitFor(first), firstWait);
  warm.prefetch(next);
  assert.deepEqual(released, []);
  assert.equal(decodes.size, 1);
  const secondWait = warm.waitFor(next);
  await firstWait;
  decodes.get("blob:first").reject(new Error("late decode"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 1);
  assert.equal(warm.waitFor(next), secondWait);
  [...timers][0]();
  await secondWait;
  assert.deepEqual(released, ["blob:first", "blob:next"]);
  assert.equal(timers.size, 0);
  const failed = warm.waitFor(slide("broken"));
  decodes.get("blob:broken").reject(new Error("bad image"));
  await failed;
  assert.equal(timers.size, 0);
  const hanging = warm.waitFor(slide("last"));
  warm.dispose();
  await hanging;
  warm.prefetch(first);
  warm.waitFor(next);
  assert.equal(decodes.size, 4);
  assert.equal(timers.size, 0);
  assert.deepEqual(released, ["blob:first", "blob:next", "blob:broken", "blob:last"]);
});

test("range playback warms only the two neighbors and follows committed jumps", { timeout: 3000 }, async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const state = { currentSlide: 0, slides: [{ id: "opening" }] };
  const parsed = [];
  const prepared = [];
  const decoded = [];
  const published = [];
  const timers = new Set();
  let controlWarmups = false;
  function fireWarmup() {
    assert.equal(timers.size, 1);
    const [callback] = timers;
    timers.delete(callback);
    callback();
  }
  let onSlideChange;
  let pauseYield;
  const warmed = new Map([1, 4].map(index => [index, deferred()]));
  const handler = {
    async loadAdditionalSlides([index]) {
      parsed.push(index);
      return [{ id: `slide-${index}`, transition: {type: "morph"},
        elements: [{type: "picture", imageData: `blob:slide-${index}`}] }];
    },
  };
  const viewer = {
    async loadFile(opening) { opening.totalSlideCount = 8; },
    getSlideCount: () => state.slides.length,
    getHandler: () => handler,
    store: {
      get: () => state,
      set(patch) {
        const previous = state.currentSlide;
        Object.assign(state, patch);
        if (state.currentSlide !== previous) onSlideChange(state.currentSlide);
      },
    },
    renderer: { prepareSlide(index) {
      assert.equal(deckSlides.isPendingDeckSlide(state.slides[index]), false);
      prepared.push(index);
      warmed.get(index)?.resolve();
    } },
    destroy() {},
  };
  let overlay, onMutation;
  const observing = deferred();
  const host = {
    querySelectorAll: () => [], querySelector: () => overlay,
    contains: node => node === overlay,
  };
  const context = {
    ...deckSlides, window: {}, document: { getElementById: () => host },
    Image: class {
      decode() {
        decoded.push(this.src);
        if (this.src === "blob:slide-0") throw new Error("simulated decode setup failure");
        return Promise.resolve();
      }
      removeAttribute() {}
    },
    MutationObserver: class {
      constructor(callback) { onMutation = callback; }
      observe() { observing.resolve(); }
      disconnect() { onMutation = undefined; }
    },
    performance,
    setTimeout(callback, delay) {
      if (!controlWarmups || delay !== 250) return setTimeout(callback, delay);
      timers.add(callback);
      return callback;
    },
    clearTimeout(handle) {
      if (!timers.delete(handle)) clearTimeout(handle);
    },
    requestAnimationFrame: setImmediate, cancelAnimationFrame: clearImmediate,
    scheduler: { yield() {
      if (pauseYield) {
        const pause = pauseYield;
        pauseYield = undefined;
        pause.started.resolve();
        return pause.resume.promise;
      }
      return new Promise(resolve => setImmediate(resolve));
    } },
    createPptxViewer(host, options) { onSlideChange = options.onSlideChange; return viewer; },
    SelectedSlideSource: class {}, readSelectedEntry, resolveSlideAssets: async (_, slides) => ({ slides }),
    partitionTemplateElements: slides => ({ slides }), revokeBlobUrls() {},
  };
  context.documentSlideAssets = documentSlideAssets;
  vm.runInNewContext(source.replace(/^import .*;$/gm, ""), context);
  await context.window.openPptxPlayback({ read() {}, check() {} }, 2, undefined, {
    audience: true,
    onPreparePictures(urls) {
      published.push(Array.from(urls));
      if (urls.includes("blob:slide-3")) throw new Error("simulated audience warmup failure");
    },
  });
  try {
    await warmed.get(1).promise;
    assert.deepEqual(parsed, [3, 1]);
    assert.deepEqual(prepared, [3, 1]);
    await viewer.ensureDeckSlide(3); // A warmup failure must leave the parsed slide usable.
    controlWarmups = true;
    await viewer.ensureDeckSlide(5);
    viewer.store.set({ currentSlide: 5 });
    await warmed.get(4).promise;
    assert.deepEqual(parsed, [3, 1, 5, 6, 4]);
    assert.deepEqual(prepared, [3, 1, 6, 4]);
    // Custom shows and hidden slides can send the viewer past the requested neighbor.
    warmed.set(6, deferred());
    viewer.store.set({ currentSlide: 7 });
    await warmed.get(6).promise;
    assert.equal(state.slides[7].id, "slide-7");

    const pause = { started: deferred(), resume: deferred() };
    pauseYield = pause;
    viewer.store.set({ currentSlide: 3 });
    await pause.started.promise; // Slide 4 is queued for preparation.
    const beforeJump = prepared.length;
    warmed.set(4, deferred());
    viewer.store.set({ currentSlide: 5 }); // Slide 4 is still adjacent, but slide 6 now comes first.
    pause.resume.resolve();
    await warmed.get(4).promise;
    assert.deepEqual(prepared.slice(beforeJump), [6, 4]);

    fireWarmup();
    assert.deepEqual(published.at(-1), ["blob:slide-6"]);
    const beforeOverlay = decoded.length;
    overlay = {};
    viewer.store.set({ currentSlide: 4 });
    assert.deepEqual(published.at(-1), [], "release the previous worker queue immediately");
    await observing.promise;
    assert.deepEqual(decoded.slice(beforeOverlay), [], "upcoming Morph pictures leave the cue clear");
    const beforeFade = prepared.length;
    // A click on an unloaded slide takes priority while the fade is still active.
    const jump = viewer.ensureDeckSlide(0);
    fireWarmup();
    assert.deepEqual(decoded.slice(beforeOverlay), [], "pending navigation owns the decoder");
    await jump;
    assert.equal(state.slides[0].id, "slide-0");
    assert.deepEqual(decoded.slice(beforeOverlay), [], "parsing alone cannot pin audience pictures");
    viewer.promoteSlidePictures(0);
    assert.equal(decoded.at(-1), "blob:slide-0");
    assert.equal(prepared.length, beforeFade);
    viewer.store.set({currentSlide: 3});
    viewer.store.set({currentSlide: 4});
    fireWarmup();
    assert.equal(decoded.at(-1), "blob:slide-5", "pictures warm while the effect is still active");
    warmed.set(5, deferred());
    overlay = null;
    onMutation?.();
    await warmed.get(5).promise;
    assert.equal(onMutation, undefined);
    viewer.store.set({currentSlide: 5});
    assert.equal(timers.size, 1);
  } finally {
    viewer.destroy();
    assert.equal(timers.size, 0);
  }
});

test("a nonadjacent step and its queued snapshot wait for the actual slide", () => withPlayback(async h => {
  const jump = deferred();
  const started = deferred();
  let current = 0;
  Object.assign(h.viewer, {
    renderer: { presentationPlayback: { isComplete: () => true } },
    getCurrentSlide: () => current,
    ensureDeckSlide(index) { if (index === 3) { started.resolve(); return jump.promise; } },
  });
  h.playback.viewer = h.viewer;
  h.playback.slideCount = 5;
  h.frame.contentWindow.advancePptxMain = () => { current = 3; };
  const step = h.playback.step(true);
  const snapshot = h.playback.snapshotPosition();
  let published = false;
  snapshot.then(() => { published = true; });
  await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(published, false);
  jump.resolve();
  assert.equal(await step, 3);
  assert.equal((await snapshot).slideIndex, 3);
}));

for (const audience of [true, false]) test(
  `teardown during the opening parse releases the ${audience ? "audience" : "preview"} session`, async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const loading = deferred(), finish = deferred();
  const controller = new AbortController();
  let destroys = 0, workerDisposals = 0;
  const context = {
    window: {}, document: { getElementById() {}, addEventListener() {} }, performance,
    Worker: class {}, HTMLMediaElement: class {}, innerWidth: 800, innerHeight: 600, devicePixelRatio: 2,
    openSlideWorker(_bytes, _archive, _purpose, size) {
      assert.equal(size.width, 1600);
      assert.equal(size.height, 1200);
      return {dispose() { workerDisposals++; }};
    },
    createPptxViewer: () => ({
      loadFile() { loading.resolve(); return finish.promise; },
      destroy() { destroys++; },
    }),
    SelectedSlideSource: class {}, readSelectedEntry,
    setTimeout() { assert.fail("scheduled prefetch on a closed viewer"); },
  };
  context.documentSlideAssets = documentSlideAssets;
  vm.runInNewContext(source.replace(/^import .*;$/gm, ""), context);
  const archive = {parts: new Map([["ppt/slides/slide2.xml", {}]]), read() {}, check() {}};
  const opening = context.window.openPptxPlayback(archive, 0, controller.signal, {audience});
  await loading.promise;
  controller.abort();
  assert.equal(workerDisposals, audience ? 0 : 1);
  finish.resolve();
  await assert.rejects(opening, { name: "AbortError" });
  assert.equal(destroys, 1);
  assert.equal(workerDisposals, audience ? 0 : 1);
});

for (const worker of [false, true]) test(`teardown discards a late slide from the ${worker ? "worker" : "local parser"} and releases the handler once`, async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const state = { currentSlide: 0, slides: [{ id: "opening" }] };
  const resolving = deferred();
  const assets = deferred();
  const disposed = deferred();
  const revoked = [];
  let destroys = 0;
  const handler = { async loadAdditionalSlides() { return [{ id: "neighbor" }]; } };
  const viewer = {
    async loadFile(opening) { opening.totalSlideCount = 4; },
    getSlideCount: () => state.slides.length, getHandler: () => handler,
    store: { get: () => state, set: patch => Object.assign(state, patch) },
    destroy() { destroys++; disposed.resolve(); },
  };
  const context = {
    ...deckSlides, window: {}, document: { getElementById: () => ({ querySelectorAll: () => [] }) },
    performance, setTimeout, clearTimeout, requestAnimationFrame: setImmediate, cancelAnimationFrame: clearImmediate,
    scheduler: { yield: () => new Promise(resolve => setImmediate(resolve)) }, createPptxViewer: () => viewer,
    SelectedSlideSource: class {}, readSelectedEntry,
    async resolveSlideAssets(_, slides, urls) {
      resolving.resolve();
      await assets.promise;
      urls.push("blob:late");
      return { slides };
    },
    partitionTemplateElements: slides => ({ slides }), revokeBlobUrls: urls => revoked.push(...urls),
  };
  let terminations = 0;
  const archive = { read() {}, check() {} };
  if (worker) {
    context.Worker = class {};
    context.openSlideWorker = (bytes, source, purpose) => {
      assert.equal(bytes, undefined);
      assert.equal(source, archive);
      assert.equal(purpose, "playback");
      return {
        ready: Promise.resolve(),
        promote(index, width, priority) { assert.deepEqual([index, width, priority], [1, undefined, 2]); },
        async parse(index) {
          assert.equal(index, 1);
          resolving.resolve();
          await assets.promise;
          return { slide: { id: "late" } };
        },
        dispose() { terminations++; },
      };
    };
  }
  context.documentSlideAssets = documentSlideAssets;
  vm.runInNewContext(source.replace(/^import .*;$/gm, ""), context);
  await context.window.openPptxPlayback(archive, 0, undefined, { audience: true });
  await resolving.promise;
  assert.equal(viewer.canReusePlaybackFrame(), worker, "only a local parser borrows the viewer handler");
  const requests = [viewer.ensureDeckSlide(1), viewer.ensureDeckSlide(3)];
  viewer.destroy();
  viewer.destroy();
  await Promise.all(requests);
  assert.equal(terminations, worker ? 1 : 0);
  assert.equal(destroys, worker ? 1 : 0);
  assets.resolve();
  await disposed.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(destroys, 1);
  assert.deepEqual(revoked, worker ? [] : ["blob:late"]);
  assert.equal(state.slides[1].id, "ems-pending-1");
});

for (const audience of [true, false]) test(
  `early ${audience ? "audience" : "preview"} navigation uses the worker and recovers from worker failure`,
  { timeout: 2000 }, async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const state = { currentSlide: 0, slides: [{ id: "opening" }] };
  const opened = deferred(), ready = deferred();
  const events = [];
  const worker = {
    ready: ready.promise,
    async parse(index) {
      events.push(`worker ${index}`);
      if (index === 1) throw new Error("Image needs a document");
      return { slide: { id: "requested" }, mediaDataUrls: new Map([["sound", "blob:worker"]]) };
    },
    retire() { events.push("retire"); },
    dispose() { events.push("dispose"); },
  };
  const handler = {
    async loadAdditionalSlides([index]) {
      events.push(`local ${index}`);
      return [{ id: "neighbor" }];
    },
  };
  const viewer = {
    async loadFile(opening) { opening.totalSlideCount = 5; },
    getSlideCount: () => state.slides.length, getHandler: () => handler,
    store: { get: () => state, set: patch => Object.assign(state, patch) },
    renderer: { prepareSlide() {} }, destroy() {},
  };
  const context = {
    ...deckSlides, window: {}, document: { addEventListener() {}, getElementById: () => ({ querySelectorAll: () => [] }) },
    HTMLMediaElement: class {}, innerWidth: 800, innerHeight: 600,
    screen: {width: 1920, height: 1080}, devicePixelRatio: 1,
    performance, setTimeout, clearTimeout, requestAnimationFrame: setImmediate, cancelAnimationFrame: clearImmediate,
    Worker: class {}, openSlideWorker() { opened.resolve(); return worker; },
    scheduler: { yield: () => new Promise(resolve => setImmediate(resolve)) }, createPptxViewer: () => viewer,
    SelectedSlideSource: class {}, readSelectedEntry, resolveSlideAssets: async (_, slides) => ({ slides }),
    partitionTemplateElements: slides => ({ slides }), revokeBlobUrls() {}, console: { warn() {} },
  };
  context.documentSlideAssets = documentSlideAssets;
  vm.runInNewContext(source.replace(/^import .*;$/gm, ""), context);
  await context.window.openPptxPlayback({ read() {}, check() {} }, 0, undefined, { audience });
  try {
    await opened.promise;
    const first = viewer.ensureDeckSlide(3);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, []);
    ready.resolve();
    await first;
    assert.deepEqual(events, ["worker 3"]);
    await viewer.ensureDeckSlide(4);
    await viewer.ensureDeckSlide(1);
    assert.deepEqual(events, ["worker 3", "worker 4", "worker 1", "retire", "local 1"]);
    assert.equal(state.slides[4].id, "requested");
    assert.equal(state.slides[1].id, "neighbor");
    assert.equal(state.mediaDataUrls.get("sound"), "blob:worker");
  } finally {
    viewer.destroy();
  }
  assert.equal(events.at(-1), "dispose");
});

test("playback hydrates opening deck and initial slide directly from worker without main-thread loadFile or duplicate open", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");
  const { describeFontEmbedding, resolveAuthoredCustomShowId } = await import("ooxml-ui/pptx");
  const state = { currentSlide: 0, slides: [], deckLoad: 0 };
  let loadFileCalls = 0;
  let openWorkerCalls = 0;
  let assignedHandler = null;
  const workerParsed = [];
  const worker = {
    ready: Promise.resolve({
      ready: true,
      ranged: true,
      inputBytes: 8192,
      deck: {
        totalSlideCount: 3,
        initialSlideIndex: 1,
        slides: [{ id: "worker-opening-1", elements: [] }],
        canvasSize: { width: 1280, height: 720 },
        embeddedFonts: [{ name: "DeckFont", rawFontData: Uint8Array.of(1, 2, 3), format: "truetype" }],
      },
    }),
    async parse(index) {
      workerParsed.push(index);
      return { slide: { id: `worker-slide-${index}`, elements: [] }, mediaDataUrls: new Map() };
    },
    promote() {},
    retire() {},
    dispose() {},
  };
  const viewer = {
    loading: {
      setHandler(h) {
        assignedHandler = h;
      },
    },
    async loadFile() {
      loadFileCalls++;
    },
    getSlideCount: () => state.slides.length,
    getHandler: () => assignedHandler,
    store: {
      get: () => state,
      set(patch) {
        Object.assign(state, patch);
      },
    },
    renderer: { prepareSlide() {} },
    destroy() {
      assignedHandler?.dispose();
    },
  };
  const context = {
    ...deckSlides,
    describeFontEmbedding,
    resolveAuthoredCustomShowId,
    window: {},
    document: { addEventListener() {}, getElementById: () => ({ querySelectorAll: () => [] }) },
    HTMLMediaElement: class {},
    innerWidth: 1280,
    innerHeight: 720,
    screen: { width: 1920, height: 1080 },
    devicePixelRatio: 1,
    performance,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: setImmediate,
    cancelAnimationFrame: clearImmediate,
    Worker: class {},
    openSlideWorker(_bytes, raw, purpose, _size, initialSlide) {
      openWorkerCalls++;
      assert.equal(raw.emsMediaUrl, "ems-media://test/deck.pptx");
      assert.equal(purpose, "playback");
      assert.equal(initialSlide, 1);
      return worker;
    },
    scheduler: { yield: () => new Promise(resolve => setImmediate(resolve)) },
    createPptxViewer: () => viewer,
    SelectedSlideSource: class {},
    readSelectedEntry,
    partitionTemplateElements: slides => ({ slides, templateElementsBySlideId: {} }),
    revokeBlobUrls() {},
    console: { warn() {} },
  };
  context.documentSlideAssets = documentSlideAssets;
  vm.runInNewContext(source.replace(/^import .*;$/gm, ""), context);
  await context.window.openPptxPlayback({ emsMediaUrl: "ems-media://test/deck.pptx" }, 1, undefined, { audience: true });
  try {
    assert.equal(loadFileCalls, 0, "main-thread viewer.loadFile must be skipped when worker hydrates opening deck");
    assert.equal(openWorkerCalls, 1, "worker must be opened only once");
    assert.equal(state.currentSlide, 1);
    assert.equal(state.slides[1].id, "worker-opening-1");
    assert.equal(typeof state.embeddedFonts[0].load, "function");
    await viewer.ensureDeckSlide(2);
    assert.equal(state.slides[2].id, "worker-slide-2");
    assert.equal(openWorkerCalls, 1);
  } finally {
    viewer.destroy();
  }
});
