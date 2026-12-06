import assert from "node:assert/strict";
import test from "node:test";
import { createPptxBitmapCache, thumbnailPpi } from "../src/shared/pptx-bitmap-cache.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("thumbnail ppi stays small for a card and capped for a large pane", () => {
  assert.equal(thumbnailPpi(320, 2), 48);
  assert.equal(thumbnailPpi(4000, 2), 96);
  assert.equal(thumbnailPpi(10, 1), 12);
});

test("one slide bitmap is shared, then revoked when the cache closes or evicts it", async () => {
  const urls = [];
  let renders = 0;
  const pending = deferred();
  const cache = createPptxBitmapCache({
    limit: 1,
    render() { renders += 1; return pending.promise; },
    createUrl(bytes) { const url = `blob:${urls.length}:${bytes[0]}`; urls.push(url); return url; },
    revoke(url) { urls.splice(urls.indexOf(url), 1); },
  });
  let firstCurrent = true;
  const first = cache.bitmap({
    key: "deck:0", bytes: new Uint8Array([1]), slideIndex: 0, cssWidth: 200,
    isCurrent: () => firstCurrent,
  });
  const second = cache.bitmap({
    key: "deck:0", bytes: new Uint8Array([1]), slideIndex: 0, cssWidth: 200,
  });
  assert.equal(renders, 1);
  pending.resolve({ bytes: new Uint8Array([7]), width: 160, height: 90 });
  firstCurrent = false;
  assert.equal(await first, null);
  const kept = await second;
  assert.equal(kept.url, "blob:0:7");
  assert.equal(cache.size, 1);
  const again = await cache.bitmap({ key: "deck:0", cssWidth: 200, bytes: new Uint8Array([1]), isCurrent: () => true });
  assert.equal(again, kept);
  assert.equal(renders, 1);
  await cache.bitmap({ key: "deck:0", bytes: new Uint8Array([1]), cssWidth: 320 });
  assert.equal(renders, 2);
  const evicting = createPptxBitmapCache({
    limit: 1,
    render(request) {
      return Promise.resolve({ bytes: new Uint8Array([request.slideIndex + 1]), width: 1, height: 1 });
    },
    createUrl(bytes) { return `blob:${bytes[0]}`; },
    revoke(url) { urls.push(`revoked:${url}`); },
  });
  await evicting.bitmap({ key: "a", bytes: new Uint8Array([1]), slideIndex: 0, isCurrent: () => true });
  await evicting.bitmap({ key: "b", bytes: new Uint8Array([2]), slideIndex: 1, isCurrent: () => true });
  assert.deepEqual(urls.filter((url) => url.startsWith("revoked:")), ["revoked:blob:1"]);
  evicting.close();
  assert.ok(urls.includes("revoked:blob:2"));
  assert.equal(evicting.size, 0);
});

test("a failed bitmap is not cached and a stale caller does not publish a URL", async () => {
  let attempt = 0;
  const created = [];
  const cache = createPptxBitmapCache({
    render() {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("parse failed"));
      return Promise.resolve({ bytes: new Uint8Array([4]), width: 2, height: 2 });
    },
    createUrl() { created.push("blob:only"); return "blob:only"; },
    revoke() {},
  });
  await assert.rejects(
    cache.bitmap({ key: "deck", bytes: new Uint8Array([1]), isCurrent: () => true }),
    /parse failed/,
  );
  assert.equal(cache.size, 0);
  const entry = await cache.bitmap({ key: "deck", bytes: new Uint8Array([1]), isCurrent: () => true });
  assert.equal(entry.url, "blob:only");
  assert.equal(created.length, 1);
  const stale = createPptxBitmapCache({
    render: async () => ({ bytes: new Uint8Array([5]), width: 1, height: 1 }),
    createUrl() { throw new Error("stale caller published a URL"); },
    revoke() {},
  });
  assert.equal(await stale.bitmap({ key: "gone", bytes: new Uint8Array([1]), isCurrent: () => false }), null);
});

async function withFrameHarness(run) {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const frames = [];
  let appended = 0;
  let failNext = false;
  let holdNext = false;
  globalThis.window = { addEventListener() {} };
  globalThis.document = {
    createElement() {
      const frame = { style: {}, setAttribute() {}, remove() { this.removed = true; },
        contentWindow: { renderPptxSlideBitmap: async () => ({ bytes: new Uint8Array([7]), width: 160, height: 90 }) } };
      frames.push(frame);
      return frame;
    },
    body: { appendChild(frame) {
      appended++;
      // Electron fires about:blank's load on insertion if src is not set yet.
      if (!frame.src) frame.onload?.();
      else if (holdNext) holdNext = false;
      else {
        if (failNext) { frame.contentWindow = {}; failNext = false; }
        queueMicrotask(() => frame.onload?.());
      }
    } },
  };
  const module = await import(`../src/shared/pptx-bitmap-cache.mjs?frame-test=${Math.random()}`);
  try {
    await run({ module, frames, get appended() { return appended; },
      fail() { failNext = true; }, hold() { holdNext = true; } });
  } finally {
    module.releasePptxBitmaps();
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
  }
}

test("thumbnail startup sets src before insertion and shares its pending frame", () => withFrameHarness(async h => {
  const a = h.module.renderPptxSlidePng({ key: "a", bytes: new Uint8Array([1]) });
  const b = h.module.renderPptxSlidePng({ key: "b", bytes: new Uint8Array([2]) });
  assert.equal(h.appended, 1);
  assert.equal(h.frames[0].src, "../shared/pptx-thumbnail.prod.html");
  assert.ok((await a).bytes.length);
  assert.ok((await b).bytes.length);
  assert.equal(h.frames[0].onload, null);
}));

test("a preview holds its bitmap deck across batches and closes a superseded open", () => withFrameHarness(async h => {
  h.hold();
  const controller = new AbortController();
  const first = h.module.openPptxBitmapDeck(new Uint8Array([1]), controller.signal);
  const frame = h.frames[0];
  const closed = [];
  const rendered = [];
  const started = deferred();
  const replacement = deferred();
  let opens = 0;
  Object.assign(frame.contentWindow, {
    openThumbnailDeck() {
      if (++opens === 1) return {handle: "first"};
      started.resolve();
      return replacement.promise;
    },
    closeThumbnailDeck: handle => closed.push(handle),
    renderPptxSlideBitmap: (handle, index) => rendered.push([handle, index]),
  });
  frame.onload();
  const deckHandle = await first;
  for (const slideIndex of [0, 6]) {
    await h.module.renderPptxSlidePng({key: "rail", deckHandle, slideIndex});
  }
  assert.equal(opens, 1);
  assert.deepEqual(rendered, [["first", 0], ["first", 6]]);
  assert.deepEqual(closed, []);
  controller.abort();
  const next = new AbortController();
  const pending = h.module.openPptxBitmapDeck(new Uint8Array([2]), next.signal);
  await started.promise;
  next.abort();
  replacement.resolve({handle: "superseded"});
  await assert.rejects(pending, {name: "AbortError"});
  assert.deepEqual(closed, ["first", "superseded"]);
}));

test("a thumbnail frame failure is retryable rather than cached forever", () => withFrameHarness(async h => {
  h.fail();
  await assert.rejects(h.module.renderPptxSlidePng({ key: "a", bytes: new Uint8Array([1]) }), /did not load/);
  assert.equal(h.frames[0].removed, true);
  const retried = await h.module.renderPptxSlidePng({ key: "a", bytes: new Uint8Array([1]) });
  assert.ok(retried.bytes.length);
  assert.equal(h.appended, 2);
}));

test("closing thumbnails cancels and removes a frame that is still loading", () => withFrameHarness(async h => {
  h.hold();
  const loading = h.module.renderPptxSlidePng({ key: "a", bytes: new Uint8Array([1]) });
  h.module.releasePptxBitmaps();
  await assert.rejects(loading, /closed/);
  assert.equal(h.frames[0].removed, true);
  assert.equal(h.frames[0].onload, null);
}));

test("closing a bitmap cache during a render never creates an abandoned URL", async () => {
  const gate = deferred();
  const cache = createPptxBitmapCache({
    render: () => gate.promise,
    createUrl() { assert.fail("closed cache created a URL"); },
  });
  const loading = cache.bitmap({ key: "closing", bytes: new Uint8Array([1]) });
  cache.close();
  gate.resolve({ bytes: new Uint8Array([7]), width: 1, height: 1 });
  assert.equal(await loading, null);
});

test("cancelled cold-frame readers settle while a replacement is still waiting", {timeout: 2000}, () => withFrameHarness(async h => {
  const controller = new AbortController();
  const bytes = Uint8Array.of(1);
  const poster = signal => h.module.renderPptxSlidePng({key: "poster", bytes, signal});
  await assert.rejects(poster(AbortSignal.abort()), {name: "AbortError"});
  assert.equal(h.appended, 0);

  h.hold();
  const deck = h.module.openPptxBitmapDeck(bytes, controller.signal);
  const cancelled = poster(controller.signal);
  const survivor = poster(new AbortController().signal);
  controller.abort();
  await Promise.all([deck, cancelled].map(read => assert.rejects(read, {name: "AbortError"})));
  assert.equal(h.appended, 1);
  h.frames[0].onload();
  assert.ok((await survivor).bytes.length);
}));

test("a thumbnail reader can cancel independently of its deck handle", () => withFrameHarness(async h => {
  const owner = new AbortController();
  const reader = new AbortController();
  const started = deferred();
  h.hold();
  const opening = h.module.openPptxBitmapDeck(Uint8Array.of(1), owner.signal);
  Object.assign(h.frames[0].contentWindow, {
    openThumbnailDeck: () => ({handle: "shared"}),
    closeThumbnailDeck() {},
    async renderPptxSlideBitmap(handle, index, width, ppi, {signal}) {
      signal.throwIfAborted();
      if (index === 1) return "ready";
      started.resolve();
      return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
    },
  });
  h.frames[0].onload();
  const deckHandle = await opening;
  const draw = (slideIndex, signal) => h.module.renderPptxSlidePng({key: "test", deckHandle, slideIndex, signal});
  const first = draw(0, reader.signal);
  await started.promise;
  reader.abort();
  await assert.rejects(first, {name: "AbortError"});
  assert.equal(await draw(1), "ready");
  owner.abort();
}));
