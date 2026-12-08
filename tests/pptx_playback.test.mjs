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

test("audience range playback parses both neighbors, pre-stages only selected + 1, and warms non-Morph images", { timeout: 3000 }, async () => {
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
  const warmed = new Map([3, 6].map(index => [index, deferred()]));
  const stored = new Map([1, 4, 7].map(index => [index, deferred()]));
  const handler = {
    async loadAdditionalSlides([index]) {
      parsed.push(index);
      return [{ id: `slide-${index}`, transition: {type: index % 2 === 0 ? "fade" : "morph"},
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
        for (const [index, gate] of stored) {
          if (state.slides[index] && !deckSlides.isPendingDeckSlide(state.slides[index])) gate.resolve();
        }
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
    await Promise.all([warmed.get(3).promise, stored.get(1).promise]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(parsed, [3, 1]);
    assert.deepEqual(prepared, [3], "audience mode only pre-stages selected + 1");
    await viewer.ensureDeckSlide(3); // A warmup failure must leave the parsed slide usable.
    controlWarmups = true;
    await viewer.ensureDeckSlide(5);
    viewer.store.set({ currentSlide: 5 });
    await Promise.all([warmed.get(6).promise, stored.get(4).promise]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(parsed, [3, 1, 5, 6, 4]);
    assert.deepEqual(prepared, [3, 6], "selected - 1 is parsed without building its detached DOM stage");
    // Custom shows and hidden slides can send the viewer past the requested neighbor.
    viewer.store.set({ currentSlide: 7 });
    await stored.get(7).promise;
    assert.equal(state.slides[7].id, "slide-7");

    const pause = { started: deferred(), resume: deferred() };
    pauseYield = pause;
    viewer.store.set({ currentSlide: 3 });
    await pause.started.promise; // Slide 4 is queued for preparation.
    const beforeJump = prepared.length;
    warmed.set(6, deferred());
    viewer.store.set({ currentSlide: 5 }); // Slide 4 is now selected - 1, so only slide 6 is prepared.
    pause.resume.resolve();
    await warmed.get(6).promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(prepared.slice(beforeJump), [6]);

    fireWarmup();
    assert.deepEqual(published.at(-1), ["blob:slide-6"], "non-Morph slide-6 pictures warm in audience mode");
    const beforeOverlay = decoded.length;
    overlay = {};
    viewer.store.set({ currentSlide: 4 });
    assert.deepEqual(published.at(-1), [], "release the previous worker queue immediately");
    await observing.promise;
    assert.deepEqual(decoded.slice(beforeOverlay), [], "upcoming pictures wait for the 250 ms cue window");
    const beforeFade = prepared.length;
    // A click on an unloaded slide takes priority while the fade is still active.
    const jump = viewer.ensureDeckSlide(0);
    fireWarmup();
    assert.deepEqual(decoded.slice(beforeOverlay), [], "pending navigation owns the decoder");
    await jump;
    assert.equal(state.slides[0].id, "slide-0");
    assert.deepEqual(decoded.slice(beforeOverlay), [], "parsing alone cannot pin audience pictures");
    viewer.promoteSlidePictures(0);
    assert.equal(decoded.at(-1), "blob:slide-0", "non-Morph slide-0 promotes pictures in audience mode");
    viewer.promoteSlidePictures(7); // Slide 7 was parsed, now verify pending slide promotion is ignored:
    const savedSlide6 = state.slides[6];
    state.slides[6] = deckSlides.deckWithOpeningSlide(8, 0, { id: "opening" })[6];
    const decodedBeforePendingPromote = decoded.length;
    viewer.promoteSlidePictures(6);
    state.slides[6] = savedSlide6;
    assert.equal(decoded.length, decodedBeforePendingPromote, "pending placeholder slide cannot evict or promote pictures");
    assert.equal(prepared.length, beforeFade);
    viewer.store.set({currentSlide: 3});
    fireWarmup();
    assert.equal(decoded.at(-1), "blob:slide-4", "non-Morph slide-4 pictures warm while the effect is active");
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

test("preview mode still pre-stages both neighbors and restricts picture warmup to Morph, while audience warms post-parse non-Morph slides", async () => {
  const source = await readFile(new URL("../src/shared/pptx-playback-frame.js", import.meta.url), "utf8");

  async function runSession(audience) {
    const state = { currentSlide: 0, slides: [{ id: "opening" }], mediaDataUrls: new Map() };
    const prepared = [];
    const decoded = [];
    const gates = new Map([[2, deferred()], [1, deferred()], [3, deferred()]]);
    const preparedGates = new Map([[1, deferred()], [3, deferred()]]);
    let onSlideChange;
    const handler = {
      async loadAdditionalSlides([index]) {
        await gates.get(index)?.promise;
        return [{
          id: `slide-${index}`,
          transition: { type: "fade" },
          elements: [{ type: "picture", imageData: `blob:fade-${index}` }],
        }];
      },
    };
    const viewer = {
      async loadFile(opening) { opening.totalSlideCount = 5; },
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
      renderer: {
        prepareSlide(index) {
          prepared.push(index);
          preparedGates.get(index)?.resolve();
        },
      },
      destroy() {},
    };
    const context = {
      ...deckSlides,
      window: {},
      document: { addEventListener() {}, getElementById: () => ({ querySelectorAll: () => [] }) },
      HTMLMediaElement: class {},
      innerWidth: 1280,
      innerHeight: 720,
      screen: { width: 1920, height: 1080 },
      devicePixelRatio: 1,
      Image: class {
        decode() {
          decoded.push(this.src);
          return Promise.resolve();
        }
        removeAttribute() {}
      },
      performance,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: setImmediate,
      cancelAnimationFrame: clearImmediate,
      scheduler: { yield: () => new Promise(resolve => setImmediate(resolve)) },
      createPptxViewer(_host, options) { onSlideChange = options.onSlideChange; return viewer; },
      SelectedSlideSource: class {},
      readSelectedEntry,
      resolveSlideAssets: async (_, slides) => ({
        slides,
        mediaDataUrls: new Map([["audio", "blob:audio"]]),
      }),
      partitionTemplateElements: slides => ({ slides }),
      revokeBlobUrls() {},
    };
    context.documentSlideAssets = documentSlideAssets;
    vm.runInNewContext(source.replace(/^import .*;$/gm, ""), context);
    await context.window.openPptxPlayback({ read() {}, check() {} }, 2, undefined, { audience });
    try {
      gates.get(3).resolve();
      gates.get(1).resolve();
      if (audience) {
        await preparedGates.get(3).promise;
        await new Promise(resolve => setTimeout(resolve, 20));
      } else {
        await Promise.all([preparedGates.get(3).promise, preparedGates.get(1).promise]);
      }
      return { prepared, decoded };
    } finally {
      viewer.destroy();
    }
  }

  const preview = await runSession(false);
  assert.deepEqual(preview.prepared, [3, 1], "preview mode pre-stages both selected + 1 and selected - 1");
  assert.deepEqual(preview.decoded, [], "preview mode does not pre-decode non-Morph transitions");

  const audience = await runSession(true);
  assert.deepEqual(audience.prepared, [3], "audience mode only pre-stages selected + 1 even after mediaDataUrls updates");
  assert.deepEqual(audience.decoded, ["blob:fade-3"], "audience mode pre-decodes non-Morph currentSlide + 1 once parsed");
});

test("selection overlay only attaches rotate-handle placement while visible and editor controller skips mounting in presentation", async () => {
  const viewerIndex = await readFile(
    new URL("../node_modules/pptx-vanilla-viewer/dist/index.js", import.meta.url),
    "utf8",
  );
  assert.ok(
    viewerIndex.includes("let I=o.get(),W=!I.presenting&&(I.editable||I.showGuides&&I.guides.length>0);if(!W){n?.unmount(),r?.dispose(),i?.dispose();return}"),
    "editor controller must skip creating/mounting selection overlays when !editable || presenting",
  );
  assert.ok(
    viewerIndex.includes("n.root.parentElement!==s&&n.mount(s)"),
    "store updates in editable mode must not re-append an already-mounted overlay and blur inline editors",
  );
  assert.ok(
    viewerIndex.includes("r.root.parentElement!==s?r.mount(s):r.sync(),i.root.parentElement!==s?i.mount(s):i.sync()"),
    "connector and chart overlays sync in place without DOM childList churn on store updates",
  );

  const oaStart = viewerIndex.indexOf("function oa(");
  const oaEnd = viewerIndex.indexOf("function na(", oaStart);
  assert.ok(oaStart >= 0 && oaEnd > oaStart, "oa should exist in viewer bundle");

  let placements = 0;
  let disconnects = 0;
  function makeEl(tag, className = "", styles = {}) {
    const node = {
      localName: tag,
      className,
      hidden: false,
      dataset: {},
      attributes: new Map(),
      children: [],
      parentElement: null,
      firstElementChild: null,
      lastElementChild: null,
      style: {
        ...styles,
        setProperty(k, v) { this[k] = v; },
      },
      classList: { toggle() {} },
      setAttribute(k, v) { this.attributes.set(k, v); },
      addEventListener() {},
      appendChild(child) {
        child.remove?.();
        child.parentElement = this;
        this.children.push(child);
        this.firstElementChild = this.children[0] ?? null;
        this.lastElementChild = this.children.at(-1) ?? null;
        return child;
      },
      replaceChildren() {
        for (const c of this.children) c.parentElement = null;
        this.children = [];
        this.firstElementChild = this.lastElementChild = null;
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement.firstElementChild = this.parentElement.children[0] ?? null;
        this.parentElement.lastElementChild = this.parentElement.children.at(-1) ?? null;
        this.parentElement = null;
      },
    };
    return node;
  }

  const doc = { createElement: tag => makeEl(tag) };
  const context = vm.createContext({
    a$2: { createEl: (_doc, tag, cls, styles) => makeEl(tag, cls, styles) },
    getSelectionOutlineColor: v => v,
    ROTATE_STEM_PX: 24,
    RESIZE_HANDLES: ["nw", "ne"],
    RESIZE_HANDLE_GEOMETRY: { nw: { fx: 0, fy: 0, cursor: "nwse-resize" }, ne: { fx: 1, fy: 0, cursor: "nesw-resize" } },
    getResizeHandleHitAreaStyle: () => ({}),
    ea() {},
    attachRotateHandlePlacement() {
      placements++;
      return () => { disconnects++; };
    },
  });
  vm.runInContext(viewerIndex.slice(oaStart, oaEnd), context);
  const stageWrap = makeEl("div", "stage-wrap");
  const overlay = context.oa(doc, k => k, {
    onHandlePointerDown() {},
    onRotatePointerDown() {},
    onAdjustPointerDown() {},
  });

  overlay.mount(stageWrap);
  assert.equal(overlay.root.parentElement, stageWrap);
  assert.equal(placements, 0, "hidden selection box must not attach rotate-handle observers");

  overlay.setBox({ x: 10, y: 20, width: 100, height: 50, rotation: 0 }, 1);
  assert.equal(placements, 1, "showing selection box attaches rotate-handle placement once");
  overlay.setBox({ x: 15, y: 25, width: 100, height: 50, rotation: 15 }, 1);
  assert.equal(placements, 1, "updating selection box reuses active observer");
  assert.equal(disconnects, 0);

  overlay.setBox(null, 1);
  assert.equal(disconnects, 1, "clearing selection disconnects rotate-handle observers immediately");

  overlay.setBox({ x: 0, y: 0, width: 50, height: 50, rotation: 0 }, 1);
  assert.equal(placements, 2);
  overlay.unmount();
  assert.equal(disconnects, 2, "unmount disconnects observers and removes overlay DOM");
  assert.equal(overlay.root.parentElement, null);
});

test("createStageUpdates indexes stages without dataset wrappers or per-node contains walks", async () => {
  const { createStageUpdates } = await import("../node_modules/pptx-vanilla-viewer/dist/presentation-updates.js");

  let observerCallback;
  let queuedRecords = [];
  class FakeMutationObserver {
    constructor(cb) { observerCallback = cb; }
    observe() {}
    disconnect() { observerCallback = null; }
    takeRecords() {
      const out = queuedRecords;
      queuedRecords = [];
      return out;
    }
  }

  let containsCalls = 0;
  function makeNode(localName, attrs = {}, order = 0) {
    const attrMap = new Map(Object.entries(attrs));
    const descendants = [];
    const node = {
      nodeType: 1,
      localName,
      order,
      parentElement: null,
      get dataset() {
        return assert.fail("dataset getter must not be accessed (allocates Blink DOMStringMap)");
      },
      getAttribute: name => attrMap.get(name) ?? null,
      setAttribute(name, value) { attrMap.set(name, value); },
      removeAttribute(name) { attrMap.delete(name); },
      hasAttribute: name => attrMap.has(name),
      matches(sel) {
        return (sel.includes("[data-element-id]") && attrMap.has("data-element-id")) ||
          (sel.includes("[data-anim-id]") && attrMap.has("data-anim-id")) ||
          (sel.includes("pptx-three-view") && localName === "pptx-three-view");
      },
      querySelector(sel) {
        return descendants.find(d => d.matches(sel)) ?? null;
      },
      querySelectorAll(sel) {
        return descendants.filter(d => d.matches(sel));
      },
      compareDocumentPosition(other) {
        return this.order < other.order ? 4 : 2;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches?.(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      addDescendant(child) {
        child.parentElement = this;
        descendants.push(child);
      },
      removeDescendant(child) {
        child.parentElement = null;
        const i = descendants.indexOf(child);
        if (i >= 0) descendants.splice(i, 1);
      },
      _descendants: descendants,
    };
    return node;
  }

  const stage = makeNode("div", {}, 0);
  stage.ownerDocument = { defaultView: { MutationObserver: FakeMutationObserver } };
  stage.contains = target => {
    containsCalls++;
    return target === stage || stage._descendants.includes(target);
  };

  const shapeA = makeNode("div", { "data-element-id": "shape-a" }, 1);
  const para1 = makeNode("p", { "data-anim-id": "shape-a::p0" }, 2);
  const both = makeNode("div", { "data-element-id": "shape-b", "data-anim-id": "anim-b" }, 3);
  stage.addDescendant(shapeA);
  stage.addDescendant(para1);
  stage.addDescendant(both);

  const updates = createStageUpdates();
  const painted = [];
  updates.apply(
    stage,
    new Map([["shape-a", { opacity: 0.5 }]]),
    new Set(),
    new Set(),
    undefined,
    (_stage, _states, _clicks, _hovers, nodes, hasViews) => {
      painted.push({ nodes: [...nodes], hasViews });
    },
  );

  assert.equal(containsCalls, 0, "initial stage scan must not call stage.contains per element");
  assert.equal(painted.length, 1);
  assert.equal(painted[0].hasViews, false);
  assert.deepEqual(painted[0].nodes, [shapeA, para1, both]);

  // Subtree removal checks stage.contains once on the subtree root, then unindexes descendants.
  const group = makeNode("div", { "data-element-id": "group-1" }, 4);
  const child1 = makeNode("div", { "data-element-id": "child-1" }, 5);
  const child2 = makeNode("div", { "data-anim-id": "child-2" }, 6);
  group.addDescendant(child1);
  group.addDescendant(child2);
  stage.addDescendant(group);
  stage._descendants.push(child1, child2);

  queuedRecords.push({ type: "childList", target: stage, addedNodes: [group], removedNodes: [] });
  updates.apply(stage, new Map([["shape-a", { opacity: 0.5 }]]), new Set(), new Set(), undefined, (_s, _st, _c, _h, nodes) => {
    painted.push({ nodes: [...nodes] });
  });
  assert.equal(containsCalls, 1, "added subtree checks stage.contains only once on its root");
  assert.deepEqual(painted[1].nodes, [group, child1, child2]);

  containsCalls = 0;
  stage.removeDescendant(group);
  stage._descendants.splice(stage._descendants.indexOf(child1), 2);
  queuedRecords.push({ type: "childList", target: stage, addedNodes: [], removedNodes: [group] });
  updates.apply(
    stage,
    new Map([["shape-a", { opacity: 0.5 }], ["child-1", { opacity: 0.2 }]]),
    new Set(),
    new Set(),
    undefined,
    (_s, _st, _c, _h, nodes) => {
      painted.push({ nodes: [...nodes] });
    },
  );
  assert.equal(containsCalls, 1, "removed subtree checks stage.contains only once on its root");
  assert.deepEqual(painted[2].nodes, [], "unindexed removed nodes are not repainted");

  // Re-entrant reset() during render callback must make firstHost()/flush() a safe no-op.
  let capturedFirstHost;
  updates.apply(
    stage,
    new Map([["shape-a", { build: true }]]),
    new Set(),
    new Set(),
    (_ids, firstHost) => {
      capturedFirstHost = firstHost;
      queuedRecords.push({ type: "attributes", target: shapeA });
      updates.reset();
      assert.equal(capturedFirstHost("shape-a"), undefined);
    },
    () => assert.fail("superseded commit must not paint after reset()"),
  );
  updates.reset();
});
