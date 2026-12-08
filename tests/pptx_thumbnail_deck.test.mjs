import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { loadPresentation, revokeBlobUrls } from "ooxml-ui/pptx/dom";
import { openThumbnailPresentation } from "../src/shared/pptx-thumbnail-deck.mjs";

// Exercise the real MessageChannel boundary, including late replies after close.
function installWorker(t, Session) {
  globalThis.Worker = class extends EventTarget {
    postMessage({port}) {
      const session = this.session = new Session();
      session.onerror = ({message}) => this.dispatchEvent(Object.assign(new Event("error"), {message}));
      port.onmessage = ({data: {id, ...message}}) => {
        if (message.type === "close") return port.close();
        session.onmessage = ({data}) => port.postMessage({...data, id});
        session.postMessage(message);
      };
    }
    terminate() { this.session.terminate(); }
  };
  t.after(() => {
    delete globalThis.Worker;
    delete globalThis[Symbol.for("ems.pptx.slideWorker")];
  });
}

test("releasing a deck during its initial load prevents a late parser worker", async t => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  let starts = 0;
  installWorker(t, class { constructor() { starts++; } });
  const owner = new AbortController();
  const opening = openThumbnailPresentation(bytes, owner.signal);
  owner.abort();
  await assert.rejects(opening, {name: "AbortError"});
  assert.equal(starts, 0);
});

test("thumbnail slides load on demand and serialize requests when workers are unavailable", async () => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const full = await loadPresentation(bytes);
  const deck = await openThumbnailPresentation(bytes);
  try {
    assert.equal(deck.slides.length, full.slides.length);
    assert.deepEqual(Object.keys(deck.slides), []);
    const load = deck.handler.loadAdditionalSlides.bind(deck.handler);
    const calls = [];
    const gate = Promise.withResolvers();
    deck.handler.loadAdditionalSlides = async positions => {
      calls.push(...positions);
      await gate.promise;
      return load(positions);
    };
    const cancel = new AbortController();
    const first = deck.getSlide(1);
    const duplicate = deck.getSlide(1);
    const cancelled = deck.getSlide(2, cancel.signal);
    const next = deck.getSlide(0);
    await Promise.resolve();
    assert.deepEqual(calls, [1]);
    cancel.abort();
    gate.resolve();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.equal(await first, await duplicate);
    assert.deepEqual((await first).slide, full.slides[1]);
    assert.deepEqual((await next).slide, full.slides[0]);
    assert.deepEqual(calls, [1, 0]);
    assert.equal(deck.slides[2], undefined);

    deck.handler.loadAdditionalSlides = async () => { throw new Error("read failed"); };
    await assert.rejects(deck.getSlide(2), /read failed/);
    deck.handler.loadAdditionalSlides = load;
    assert.deepEqual((await deck.getSlide(2)).slide, full.slides[2]);
  } finally {
    await deck.dispose();
    full.handler.dispose();
    revokeBlobUrls(full.blobUrls);
  }
});

test("a picture on an unopened slide acquires a blob URL only on demand and releases it at teardown", async t => {
  const parts = unzipSync(await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url)));
  const insert = (path, closing, xml) => {
    parts[path] = strToU8(strFromU8(parts[path]).replace(closing, xml + closing));
  };
  insert("ppt/slides/slide3.xml", "</p:spTree>", `<p:pic><p:nvPicPr><p:cNvPr id="123" name="Sample"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
    <p:blipFill><a:blip r:embed="picture"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
    <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></a:xfrm></p:spPr></p:pic>`);
  insert("ppt/slides/_rels/slide3.xml.rels", "</Relationships>",
    '<Relationship Id="picture" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/sample.png"/>');
  parts["ppt/media/sample.png"] = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=", "base64");
  const create = t.mock.method(URL, "createObjectURL");
  const revoke = t.mock.method(URL, "revokeObjectURL");
  const deck = await openThumbnailPresentation(zipSync(parts));
  try {
    await deck.getSlide(0);
    assert.equal(create.mock.callCount(), 0);
    const [slide, duplicate] = await Promise.all([deck.getSlide(2), deck.getSlide(2)]);
    assert.equal(slide, duplicate);
    assert.ok(create.mock.callCount() > 0);
  } finally {
    await deck.dispose();
  }
  assert.deepEqual(new Set(revoke.mock.calls.map(call => call.arguments[0])),
    new Set(create.mock.calls.map(call => call.result)));
});

test("aborting during parsing rejects only the cancelled reader and skips its Zoom targets", async () => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const deck = await openThumbnailPresentation(bytes);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const load = deck.handler.loadAdditionalSlides.bind(deck.handler);
  deck.handler.loadAdditionalSlides = async ([index]) => {
    calls.push(index);
    const parsed = await load([index]);
    if (index === 0) {
      started.resolve();
      await release.promise;
      parsed[0].elements.push({ type: "zoom", targetSlideIndex: 1 });
    }
    return parsed;
  };
  try {
    const controller = new AbortController();
    const cancelled = deck.getSlide(0, controller.signal);
    await started.promise;
    controller.abort();
    release.resolve();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.deepEqual(calls, [0]);
    const ready = await deck.getSlide(0);
    assert.equal(ready.slide, deck.slides[0]);
    assert.deepEqual(calls, [0, 1]);

    // Even a cache hit crosses an await before the caller receives the slide.
    const cachedReader = new AbortController();
    const cached = deck.getSlide(1, cachedReader.signal);
    cachedReader.abort();
    await assert.rejects(cached, { name: "AbortError" });
  } finally {
    release.resolve();
    await deck.dispose();
  }
});

test("slides referencing the same media path keep their own resolved media URLs", async () => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const deck = await openThumbnailPresentation(bytes);
  const load = deck.handler.loadAdditionalSlides.bind(deck.handler);
  const path = "ppt/media/shared";
  deck.handler.loadAdditionalSlides = async ([index]) => {
    const parsed = await load([index]);
    parsed[0].elements.push({ type: "media", mediaType: "audio", mediaPath: path,
      mediaMimeType: index === 0 ? "audio/wav" : "audio/mpeg" });
    return parsed;
  };
  deck.handler.getMediaArrayBuffer = async () => Uint8Array.of(42).buffer;
  try {
    const [first, second] = await Promise.all([deck.getSlide(0), deck.getSlide(1)]);
    const firstUrl = first.mediaDataUrls.get(path);
    const secondUrl = second.mediaDataUrls.get(path);
    assert.notEqual(firstUrl, secondUrl);
    assert.equal((await fetch(firstUrl)).headers.get("content-type"), "audio/wav");
    assert.equal((await fetch(secondUrl)).headers.get("content-type"), "audio/mpeg");
  } finally {
    await deck.dispose();
  }
});

test("one worker parses successive slides and a failed slide retries locally", async t => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const messages = [];
  let terminated = false;
  class ParserWorker {
    postMessage(message) {
      messages.push(message);
      queueMicrotask(() => {
        if (message.type === "open") this.onmessage({data: {ready: true}});
        else if (message.index === 2) this.onerror({ message: "worker failed" });
        else this.onmessage({ data: { loaded: { slide: { elements: [] }, mediaDataUrls: new Map() } } });
      });
    }
    terminate() { terminated = true; }
  }
  installWorker(t, ParserWorker);
  const deck = await openThumbnailPresentation(bytes);
  const load = deck.handler.loadAdditionalSlides.bind(deck.handler);
  const local = [];
  deck.handler.loadAdditionalSlides = async ([index]) => {
    local.push(index);
    return load([index]);
  };
  try {
    const first = deck.getSlide(0);
    const controller = new AbortController();
    const cancelled = deck.getSlide(1, controller.signal);
    const duplicate = deck.getSlide(1);
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    await duplicate;
    assert.deepEqual(messages.map(m => m.type), ["open", "parse", "parse"]);
    assert.deepEqual(messages[0].bytes, new Uint8Array(bytes));
    const retry = deck.getSlide(2);
    await Promise.all([first, retry]);
    assert.deepEqual(messages[3], {type: "parse", index: 2, width: 0});
    assert.deepEqual(local, [2]);
  } finally {
    await deck.dispose();
  }
  assert.ok(terminated);
});

test("disposing during local fallback settles queued readers and revokes late URLs", {timeout: 3000}, async t => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const sent = Promise.withResolvers();
  let terminations = 0;
  class FailedWorker {
    postMessage() { queueMicrotask(() => this.onerror({message: "open failed"})); }
    terminate() { terminations++; }
  }
  installWorker(t, FailedWorker);
  const deck = await openThumbnailPresentation(bytes);
  const release = Promise.withResolvers();
  const path = "ppt/media/late";
  const load = deck.handler.loadAdditionalSlides.bind(deck.handler);
  deck.handler.loadAdditionalSlides = async indexes => {
    const parsed = await load(indexes);
    parsed[0].elements.push({ type: "media", mediaType: "audio", mediaPath: path });
    return parsed;
  };
  deck.handler.getMediaArrayBuffer = () => { sent.resolve(); return release.promise; };
  const disposeHandler = t.mock.method(deck.handler, "dispose");
  const create = t.mock.method(URL, "createObjectURL");
  const revoke = t.mock.method(URL, "revokeObjectURL");
  const readers = Promise.allSettled([0, 1, 2].map(i => deck.getSlide(i)));
  try {
    await sent.promise;
    const cleanup = deck.dispose();
    assert.equal(deck.dispose(), cleanup);
    assert.equal(disposeHandler.mock.callCount(), 0);
    assert.equal(terminations, 1);
    for (const reader of await readers) assert.equal(reader.reason.name, "AbortError");
    await assert.rejects(deck.getSlide(0), {name: "AbortError"});
    release.resolve(Uint8Array.of(1).buffer);
    await cleanup;
    assert.equal(disposeHandler.mock.callCount(), 1);
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(revoke.mock.calls.map(call => call.arguments[0]), create.mock.calls.map(call => call.result));
    assert.equal(deck.slides.length, 0);
    assert.equal(deck.blobUrls.length, 0);
  } finally {
    release.resolve(Uint8Array.of(1).buffer);
    await deck.dispose();
  }
});

test("a silent parser times out and retries locally while its cancelled duplicate leaves immediately", async t => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const sent = Promise.withResolvers();
  let terminations = 0;
  class SilentWorker {
    postMessage() { sent.resolve(); }
    terminate() { terminations++; }
  }
  installWorker(t, SilentWorker);
  t.mock.timers.enable({apis: ["setTimeout"]});
  const deck = await openThumbnailPresentation(bytes);
  const gate = Promise.withResolvers();
  const load = deck.handler.loadAdditionalSlides.bind(deck.handler);
  const calls = [];
  deck.handler.loadAdditionalSlides = async ([index]) => {
    calls.push(index);
    await gate.promise;
    return load([index]);
  };
  try {
    const first = deck.getSlide(0);
    const controller = new AbortController();
    const cancelled = deck.getSlide(1, controller.signal);
    const duplicate = deck.getSlide(1);
    await Promise.resolve();
    await sent.promise;
    controller.abort();
    await assert.rejects(cancelled, {name: "AbortError"});
    t.mock.timers.tick(30_000);
    gate.resolve();
    t.mock.timers.reset();
    await Promise.all([first, duplicate]);
    assert.deepEqual(calls, [0, 1]);
    assert.equal(terminations, 1);
  } finally {
    gate.resolve();
    await deck.dispose();
  }
});

test("an idle worker error switches the next slide to the local parser immediately", {timeout: 2000}, async t => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  let worker;
  const parsed = [];
  class Worker {
    constructor() { worker = this; }
    postMessage(message) {
      if (message.type === "open") queueMicrotask(() => this.onmessage({data: {ready: true}}));
      else {
        parsed.push(message.index);
        if (message.index === 0) queueMicrotask(() => this.onmessage({data: {loaded: {slide: {elements: []}}}}));
      }
    }
    terminate() {}
  }
  installWorker(t, Worker);
  const deck = await openThumbnailPresentation(bytes);
  try {
    await deck.getSlide(0);
    worker.onerror({message: "worker stopped while idle"});
    const next = await deck.getSlide(1);
    assert.ok(next.slide.elements.length);
    assert.deepEqual(parsed, [0]);
  } finally {
    await deck.dispose();
  }
});

test("a detached raster failure retries when the parser queue is already idle", async t => {
  const held = Promise.withResolvers();
  installWorker(t, class {
    postMessage(message) {
      if (message.type === "open") return this.onmessage({data: {ready: true}});
      const reply = this.onmessage;
      if (message.index === 0) {
        reply({data: {prepared: true}});
        held.promise.then(() => reply({data: {error: "Replay failed"}}));
      } else reply({data: {loaded: {slide: {elements: []}}}});
    }
    terminate() {}
  });
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  const deck = await openThumbnailPresentation(bytes);
  try {
    const first = deck.getSlide(0);
    await deck.getSlide(1);
    held.resolve();
    assert.ok((await first).slide);
  } finally {
    await deck.dispose();
  }
});

test("promoting a second slide also promotes its pending shared EMF", async () => {
  const {parseDeckSlide} = await import("../src/shared/pptx-slide-parser.mjs");
  const pending = new Map();
  const gate = Promise.withResolvers();
  const signal = new AbortController().signal;
  let reads = 0, rasterOwner;
  const handler = {
    async loadAdditionalSlides() { return [{elements: [{type: "picture", imagePath: "shared.emf"}]}]; },
    async getImageData(path, width, render) {
      reads++;
      return render(new ArrayBuffer(1), "metafile", width, 156);
    },
  };
  function slide(index) {
    const owner = {signal, priority: 0};
    const prepared = Promise.withResolvers();
    const result = parseDeckSlide(handler, index, [], 208, {
      pending, owner, prepared: prepared.resolve,
      render(bytes, mime, width, height, jobOwner) {
        rasterOwner = jobOwner;
        return gate.promise;
      },
    });
    return {owner, prepared: prepared.promise, result};
  }
  const first = slide(0);
  await first.prepared;
  const second = slide(1);
  await second.prepared;
  second.owner.priority = 2;
  assert.equal(rasterOwner.priority, 2);
  gate.resolve("resolved");
  for (const {slide} of await Promise.all([first.result, second.result])) {
    assert.equal(slide.elements[0].imageData, "resolved");
  }
  assert.equal(reads, 1);
  assert.equal(pending.size, 0);
});

test("preferWorkerOpen hydrates thumbnail deck metadata in worker without main-thread zip inflation", async t => {
  const bytes = await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url));
  let openCount = 0;
  installWorker(t, class {
    postMessage(message) {
      if (message.type === "open") {
        openCount++;
        queueMicrotask(() => this.onmessage({
          data: {
            ready: true,
            deck: {
              totalSlideCount: 3,
              canvasSize: { width: 960, height: 540 },
              headerFooter: {},
              customProperties: [],
            },
          },
        }));
      } else if (message.index === 0) {
        queueMicrotask(() => this.onmessage({
          data: { loaded: { slide: { id: "worker-thumb-0", elements: [] }, mediaDataUrls: new Map() } },
        }));
      } else {
        queueMicrotask(() => this.onerror({ message: "simulate fallback on slide 1" }));
      }
    }
    terminate() {}
  });
  // Pass an invalid 4-byte placeholder for slide 0 first to prove main-thread loadPresentation did NOT run:
  const placeholderDeck = await openThumbnailPresentation(new Uint8Array([1, 2, 3, 4]), undefined, {
    preferWorkerOpen: true,
  });
  try {
    assert.equal(openCount, 1);
    assert.equal(placeholderDeck.slides.length, 3);
    const s0 = await placeholderDeck.getSlide(0);
    assert.equal(s0.slide.id, "worker-thumb-0");
  } finally {
    await placeholderDeck.dispose();
  }

  // Also verify lazy local fallback works if a subsequent slide fails in the worker:
  const fallbackDeck = await openThumbnailPresentation(bytes, undefined, { preferWorkerOpen: true });
  try {
    const s1 = await fallbackDeck.getSlide(1);
    assert.ok(s1.slide.elements.length > 0);
  } finally {
    await fallbackDeck.dispose();
  }
});
