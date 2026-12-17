import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { zipSync, unzipSync, strToU8 } from "fflate";
import { openPowerPointSource, samePowerPointSource } from "../src/shared/pptx-range-reader.mjs";
import { loadPresentation, SelectedSlideSource } from "ooxml-ui/pptx/dom";
import { parseByteRange } from "../src/main-process/media-protocol.mjs";

const url = "ems-media://test/deck.pptx";
function serve(t, file) {
  const state = { version: '"first"', requests: [], headRequests: 0 };
  t.mock.method(globalThis, "fetch", (_url, { method = "GET", headers, signal } = {}) => {
    signal?.throwIfAborted();
    if (method === "HEAD") {
      state.headRequests++;
      return new Response(null, {
        status: 200,
        headers: { ETag: state.version, "Content-Length": String(file.length) },
      });
    }
    const span = parseByteRange(headers?.Range, file.length);
    state.requests.push(span);
    const partial = span.kind === "partial";
    const sourceBytes = new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
    const slice = partial
      ? sourceBytes.slice(span.start, span.end + 1)
      : sourceBytes.slice();
    const body = slice.byteLength >= 256 * 1024
      ? new ReadableStream({
          type: "bytes",
          start(controller) {
            const mid = slice.byteLength >>> 1;
            controller.enqueue(slice.slice(0, mid));
            controller.enqueue(slice.slice(mid));
            controller.close();
          },
        })
      : slice;
    const response = new Response(body, {
      status: partial ? 206 : 200,
      headers: { ETag: state.version, "Content-Range": `bytes ${span.start}-${span.end}/${file.length}` },
    });
    return state.hold?.(span, response, signal) ?? response;
  });
  return state;
}

function sample() {
  return zipSync({
    "selected.xml": [strToU8("selected"), { level: 0, extra: { 0x5455: Uint8Array.of(1, 2, 3) } }],
    "other.xml": [strToU8("other"), { level: 0 }],
    "unused.bin": [new Uint8Array(512 * 1024), { level: 0 }],
  });
}

test("index and selected ranges stay bounded and concurrent readers share the fetched part", async t => {
  const file = sample();
  const server = serve(t, file);
  const source = await openPowerPointSource(url);
  assert.equal(server.requests.length, 1);
  const first = source.read("selected.xml");
  assert.equal(source.read("selected.xml"), first);
  assert.equal(new TextDecoder().decode(await first), "selected");
  // Opening the archive (1 tail read) + reading `selected.xml` with its 0x5455
  // local extra field resolves in a single entry Range request (2 total).
  assert.equal(server.requests.length, 2);
  const other = source.parts.get("other.xml");
  assert.ok(server.requests.every(({ start, end }) => end < other.offset || start > other.end));
  assert.ok(server.requests.reduce((total, span) => total + span.end - span.start + 1, 0) < 66000);
});

test("worker transfers own their bytes and fetch large payloads in one exact range", async t => {
  const file = sample();
  const server = serve(t, file);
  const archive = await openPowerPointSource(url);
  const selected = await archive.read("selected.xml");
  const small = await archive.readForTransfer("selected.xml");
  structuredClone(small, {transfer: [small.buffer]});
  assert.equal(new TextDecoder().decode(selected), "selected");

  const name = "unused.bin";
  const part = archive.parts.get(name);
  const large = await archive.readForTransfer(name);
  const payload = server.requests.at(-1);
  assert.equal(payload.end - payload.start + 1, part.compressed);
  assert.equal(large.buffer.byteLength, part.compressed);
  const received = structuredClone(large, {transfer: [large.buffer]});
  assert.deepEqual(received, await archive.read(name));

  server.version = '"replacement"';
  await assert.rejects(archive.readForTransfer(name), /changed/);
  assert.throws(() => archive.check(), /changed/);
});

for (const phase of ["header", "payload"]) {
  test(`worker cancellation during the large entry ${phase} leaves other readers live`, async t => {
    const server = serve(t, sample());
    const archive = await openPowerPointSource(url, new AbortController().signal);
    const worker = new AbortController();
    const waiting = Promise.withResolvers();
    server.hold = (span, response, signal) => {
      const payload = span.end - span.start + 1 === archive.parts.get("unused.bin").compressed;
      if (payload !== (phase === "payload")) return response;
      waiting.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
    };
    const pending = archive.readForTransfer("unused.bin", worker.signal);
    await waiting.promise;
    worker.abort();
    await assert.rejects(pending, {name: "AbortError"});
    server.hold = null;
    assert.equal((await archive.readForTransfer("unused.bin")).length, 512 * 1024);
  });
}

test("replacement discovered during a large entry header prevents its payload request", async t => {
  const server = serve(t, sample());
  const archive = await openPowerPointSource(url);
  const gate = Promise.withResolvers();
  server.hold = (_span, response) => gate.promise.then(() => response);
  const pending = archive.readForTransfer("unused.bin");
  server.hold = null;
  server.version = '"replacement"';
  await assert.rejects(archive.read("other.xml"), /changed/);
  const count = server.requests.length;
  gate.resolve();
  await assert.rejects(pending, /changed/);
  assert.equal(server.requests.length, count);
});

test("a cached small transfer rechecks cancellation before copying", async t => {
  serve(t, sample());
  const controller = new AbortController();
  const archive = await openPowerPointSource(url, controller.signal);
  await archive.read("selected.xml");
  const pending = archive.readForTransfer("selected.xml");
  controller.abort();
  await assert.rejects(pending, {name: "AbortError"});
});

test("a range-backed PowerPoint source reads its slide without transferring the rest of the deck", async t => {
  const parts = unzipSync(await readFile(new URL("./fixtures/impress/builds.pptx", import.meta.url)));
  const file = zipSync({
    "ppt/media/unused.mp4": [new Uint8Array(2 * 1024 * 1024), { level: 0 }],
    ...parts,
    "padding.bin": [new Uint8Array(65557), { level: 0 }],
  });
  const server = serve(t, file);
  const archive = await openPowerPointSource(Promise.resolve(url));
  const source = new SelectedSlideSource(Uint8Array.of(80, 75, 3, 4).buffer, {
    slideIndices: [0],
    allowExternalImages: false,
    rangeArchive: archive,
  });
  const deck = await loadPresentation(source, { allowExternalImages: false });
  try {
    assert.ok(deck.slides[0].elements.length);
    assert.equal(deck.slides.length, 1);
    const unused = archive.parts.get("ppt/media/unused.mp4");
    assert.ok(server.requests.every(span => span.kind === "partial" && span.start >= unused.end));
  } finally {
    deck.handler?.dispose();
  }
});

test("replacement of the file fails the session, including later cached requests", async t => {
  const server = serve(t, sample());
  const source = await openPowerPointSource(url);
  await source.read("selected.xml");
  server.version = '"replacement"';
  await assert.rejects(source.read("other.xml"), /changed/);
  assert.throws(() => source.check(), /changed/);
  assert.throws(() => source.read("selected.xml"), /changed/);
});

test("teardown prevents further reads and legacy data keeps its complete binary representation", async t => {
  const server = serve(t, sample());
  const controller = new AbortController();
  const source = await openPowerPointSource(url, controller.signal);
  controller.abort();
  assert.throws(() => source.read("selected.xml"), { name: "AbortError" });
  assert.equal(server.requests.length, 1);
  const legacy = new Uint8Array(100000).fill(7);
  t.mock.restoreAll();
  const fallback = serve(t, legacy);
  assert.deepEqual(new Uint8Array(await openPowerPointSource(url)), legacy);
  assert.deepEqual(fallback.requests.map(request => request.kind), ["partial", "full"]);
});

test("rejects local headers that disagree with the directory before exposing a member", async t => {
  const bytes = sample();
  bytes[30] ^= 1;
  serve(t, bytes);
  const source = await openPowerPointSource(url);
  await assert.rejects(source.read("selected.xml"), /headers disagree/);
});

test("the range-backed parser enforces archive limits even for unread entries", async t => {
  const { PptxHandler } = await import("ooxml-core/pptx");
  const file = sample();
  const server = serve(t, file);
  const rangeArchive = await openPowerPointSource(url);
  const handler = new PptxHandler();
  try {
    await assert.rejects(handler.load(Uint8Array.of(80, 75, 3, 4).buffer, {
      rangeArchive, limits: { maxUncompressedBytes: 100000 },
    }), /exceeds/i);
    assert.equal(server.requests.length, 1);
  } finally {
    handler.dispose();
  }
});

test("legacy .PPT gets one complete binary read even with query and fragment", async t => {
  const file = await readFile(new URL("./fixtures/impress/builds.ppt", import.meta.url));
  const server = serve(t, file);
  const bytes = await openPowerPointSource("ems-media://test/Slide%20Deck.PPT?v=2#preview");
  assert.deepEqual(Buffer.from(bytes), file);
  assert.deepEqual(server.requests.map(request => request.kind), ["full"]);
});

for (const event of ["replacement", "teardown"]) {
  test(`an in-flight range finishing after ${event} cannot return stale data`, async t => {
    const server = serve(t, sample());
    const controller = new AbortController();
    const source = await openPowerPointSource(url, controller.signal);
    const gate = Promise.withResolvers();
    server.hold = (_span, response) => gate.promise.then(() => response);
    const pending = source.read("other.xml");
    server.hold = null;
    const expected = event === "replacement" ? /changed/ : { name: "AbortError" };
    if (event === "replacement") {
      server.version = '"replacement"';
      await assert.rejects(source.read("selected.xml"), expected);
    } else {
      controller.abort();
    }
    gate.resolve();
    await assert.rejects(pending, expected);
  });
}

test("concurrent inflation of one member charges its bytes once", async t => {
  const { openZip } = await import("../node_modules/ooxml-core/dist/chunk-OTX4B5OB.mjs");
  const file = sample();
  serve(t, file);
  const rangeArchive = await openPowerPointSource(url);
  const limit = [...rangeArchive.parts.values()].reduce((sum, part) => sum + part.size, 0);
  const zip = await openZip(new Uint8Array(), { rangeArchive, maxTotalBytes: limit });
  const selected = zip.file("selected.xml");
  assert.deepEqual(await Promise.all([selected.async("string"), selected.async("string")]), ["selected", "selected"]);
  assert.equal(await zip.file("other.xml").async("string"), "other");
  assert.equal((await zip.file("unused.bin").async("uint8array")).length, 512 * 1024);
});

test("preview reuse requires the same healthy source and file version", async t => {
  const server = serve(t, sample());
  const controller = new AbortController();
  const first = await openPowerPointSource(url, controller.signal);
  const second = await openPowerPointSource(url);
  assert.ok(samePowerPointSource(first, second));
  server.version = '"changed"';
  const replaced = await openPowerPointSource(url);
  assert.equal(samePowerPointSource(first, replaced), false);
  controller.abort();
  assert.equal(samePowerPointSource(first, second), false);
  assert.equal(samePowerPointSource(second, first), false);
  const binary = Uint8Array.of(1, 2).buffer;
  assert.ok(samePowerPointSource(binary, binary.slice(0)));
  assert.equal(samePowerPointSource(binary, Uint8Array.of(1, 3).buffer), false);
});

test("invalid range headers release the unread response stream", async t => {
  const server = serve(t, sample());
  let cancelled = 0;
  const invalid = () => new Response(new ReadableStream({cancel() { cancelled++; }}), {
    status: 206, headers: {ETag: server.version, "Content-Range": "bytes 0-1/2"},
  });
  const source = await openPowerPointSource(url);
  server.hold = invalid;
  await assert.rejects(source.read("selected.xml"), /entry range/);
  server.hold = () => new Response(new ReadableStream({cancel() { cancelled++; }}), {status: 206});
  await assert.rejects(openPowerPointSource(url), /range response/);
  assert.equal(cancelled, 2);
});

test("a long-lived deck evicts older compressed data and shares concurrent rereads", async t => {
  const entry = [new Uint8Array(6 * 1024 * 1024), {level: 0}];
  const server = serve(t, zipSync({"a.bin": entry, "b.bin": entry, "c.bin": entry}));
  const archive = await openPowerPointSource(url);
  await archive.read("a.bin");
  await archive.read("b.bin");
  await archive.read("a.bin"); // Keep A while making room for C.
  await archive.read("c.bin");
  const before = server.requests.length;
  await archive.read("a.bin");
  assert.equal(server.requests.length, before);
  const reread = archive.read("b.bin");
  assert.equal(archive.read("b.bin"), reread);
  assert.equal((await reread).byteLength, entry[0].length);
  assert.equal(server.requests.length, before + 1);
});

test("openPowerPointSource reuses previousSource via HEAD when ETag and length match", async t => {
  const file = sample();
  const server = serve(t, file);
  const first = await openPowerPointSource(url);
  const requestsAfterOpen = server.requests.length;
  const reused = await openPowerPointSource(url, undefined, { previousSource: first });
  assert.equal(reused, first);
  assert.equal(server.headRequests, 1);
  assert.equal(server.requests.length, requestsAfterOpen);

  // Changed ETag falls back to a fresh read.
  server.version = '"second"';
  const replaced = await openPowerPointSource(url, undefined, { previousSource: first });
  assert.notEqual(replaced, first);
  assert.ok(server.requests.length > requestsAfterOpen);

  // Legacy .ppt buffers tagged with identity also reuse via HEAD without fetching bytes.
  const pptUrl = "ems-media://test/legacy.ppt";
  const legacyServer = serve(t, Uint8Array.from([1, 2, 3, 4]));
  const legacyFirst = await openPowerPointSource(pptUrl);
  const legacyGetsAfterOpen = legacyServer.requests.length;
  const legacyReused = await openPowerPointSource(pptUrl, undefined, { previousSource: legacyFirst });
  assert.equal(legacyReused, legacyFirst);
  assert.equal(legacyServer.headRequests, 1);
  assert.equal(legacyServer.requests.length, legacyGetsAfterOpen);

  // Aborting during HEAD propagates cancellation instead of falling back to GET.
  const abortController = new AbortController();
  t.mock.method(globalThis, "fetch", () => {
    abortController.abort();
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  });
  await assert.rejects(
    openPowerPointSource(url, abortController.signal, { previousSource: replaced }),
    { name: "AbortError" },
  );
});

test("closing an archive cancels outstanding reads and prevents reuse of a closed deck", async t => {
  const server = serve(t, sample());
  const archive = await openPowerPointSource(url);
  const gate = Promise.withResolvers();
  const signals = [];
  server.hold = (_span, response, signal) => {
    signals.push(signal);
    return gate.promise.then(() => response);
  };
  const small = archive.read("selected.xml");
  const large = archive.readForTransfer("unused.bin", new AbortController().signal);
  archive.close();
  archive.close();
  gate.resolve();
  await Promise.all([small, large].map(read => assert.rejects(read, { name: "AbortError" })));
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  assert.throws(() => archive.read("selected.xml"), { name: "AbortError" });
  server.hold = null;
  const next = await openPowerPointSource(url, undefined, { previousSource: archive });
  assert.notEqual(archive, next);
  assert.equal(server.headRequests, 0);
  next.close();
});
