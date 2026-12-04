import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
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
    setTimeout: fn => { startBackground = fn; },
    resolveSlideAssets: async (opened, slides) => {
      assert.equal(opened, handler);
      return { slides };
    },
    revokeBlobUrls() {},
    partitionTemplateElements: slides => ({ slides }),
  };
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
