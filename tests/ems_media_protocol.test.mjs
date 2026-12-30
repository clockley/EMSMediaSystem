import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES,
  EMS_MEDIA_SCHEME_PRIVILEGES,
  EMS_MEDIA_STREAM_CHUNK_BYTES,
  clearEmsMediaFileHandlePools,
  createEmsMediaFileHandlePool,
  emsMediaRangeChunkBytes,
  createEmsMediaAccessToken,
  createEmsMediaPathRegistry,
  createEmsMediaProtocolHandler,
  createFileRangeStream,
  emsMediaContentType,
  installEmsMediaProtocol,
  nativePathFromEmsMediaPath,
  overlayPatch,
  parseByteRange,
  readWholeFile,
  registerEmsMediaSchemePrivileges,
} from "../src/main-process/media-protocol.mjs";
import { analyzeMp4SyncSamples, clearMp4SyncAnalysisCache } from "../src/main-process/mp4-sync-fix.mjs";
import { isValidEmsMediaAccessToken, registeredMediaIdToEmsMediaUrl } from "../src/shared/ems-media-url.mjs";
import { applyPatch, buildMp4 } from "./fixtures/synthetic-mp4.mjs";

const MIXED_KINDS = ["idr", "p", "p", "i", "p", "p", "idr", "p", "i", "p", "i", "p"];

let tmpDir;
let clipPath;
let clipBytes;
let expectedBytes;
let patchInfo;

test.before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "ems-media-protocol-"));
  clipBytes = buildMp4({ kinds: MIXED_KINDS });
  clipPath = path.join(tmpDir, "my clip #1.mp4");
  await writeFile(clipPath, clipBytes);
  patchInfo = await analyzeMp4SyncSamples(clipPath, await stat(clipPath));
  assert.ok(patchInfo, "fixture must need a repair");
  expectedBytes = applyPatch(clipBytes, patchInfo.stssOffset, patchInfo.patchBytes);
  await writeFile(path.join(tmpDir, "notes.txt"), "hello");
});
test.after(async () => {
  clearEmsMediaFileHandlePools();
  await rm(tmpDir, { recursive: true, force: true });
  clearMp4SyncAnalysisCache();
});

const TOKEN = createEmsMediaAccessToken();
const mediaRegistry = createEmsMediaPathRegistry({ accessToken: TOKEN });

function registeredUrl(filePath) {
  return mediaRegistry.registerPath(filePath);
}

function protocolHandler(options = {}) {
  return createEmsMediaProtocolHandler({
    accessToken: TOKEN,
    pathForMediaId: mediaRegistry.pathForId,
    ...options,
  });
}

function silentLogger() {
  const lines = { info: [], warn: [] };
  return {
    lines,
    info: (...args) => lines.info.push(args.join(" ")),
    warn: (...args) => lines.warn.push(args.join(" ")),
  };
}

function request(url, { method = "GET", headers = {} } = {}) {
  return { method, url, headers: new Headers(headers) };
}

async function bodyBytes(response) {
  return Buffer.from(await response.arrayBuffer());
}

test("access tokens are valid URL hosts and unique", () => {
  const a = createEmsMediaAccessToken();
  const b = createEmsMediaAccessToken();
  assert.ok(isValidEmsMediaAccessToken(a));
  assert.notEqual(a, b);
});

test("path registry returns stable opaque URLs and rejects unsupported paths", () => {
  const url = registeredUrl(clipPath);
  assert.equal(registeredUrl(clipPath), url);
  assert.ok(url.startsWith(`ems-media://${TOKEN}/`));
  assert.equal(url.includes(clipPath), false);
  assert.equal(mediaRegistry.pathForUrl(url), clipPath);
  assert.equal(mediaRegistry.registerPath(path.join(tmpDir, "notes.txt")), "");
  assert.equal(mediaRegistry.registerPath("relative.mp4"), "");
});

test("PowerPoint decks stream their original bytes and skip MP4 analysis", async () => {
  const bytes = Buffer.from([0x50, 0x4b, 0, 0xff, 0x80]);
  const handle = protocolHandler({ analyze: () => assert.fail("PowerPoint passed to MP4 analysis") });
  for (const [ext, mime] of [
    ["PPTX", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["ppt", "application/vnd.ms-powerpoint"],
  ]) {
    const file = path.join(tmpDir, `Service #1.${ext}`);
    await writeFile(file, bytes);
    const url = registeredUrl(file);
    const response = await handle(request(url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), mime);
    assert.deepEqual(await bodyBytes(response), bytes);
    const partial = await handle(request(url, { headers: { range: "bytes=1-3" } }));
    assert.equal(partial.status, 206);
    assert.deepEqual(await bodyBytes(partial), bytes.subarray(1, 4));
  }
});

test("PowerPoint ranges are read 4096 KiB at a time", () => {
  assert.equal(EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES, 4096 * 1024);
  assert.equal(emsMediaRangeChunkBytes("/decks/Service.pptx"), EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES);
  assert.equal(emsMediaRangeChunkBytes("/decks/Service.PPT"), EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES);
  assert.equal(emsMediaRangeChunkBytes("/clips/sermon.mp4"), EMS_MEDIA_STREAM_CHUNK_BYTES);
});

test("a full PowerPoint response is the whole deck, including past one stream chunk", async () => {
  const size = EMS_MEDIA_STREAM_CHUNK_BYTES + 100;
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i & 0xff;
  const file = path.join(tmpDir, "large deck.pptx");
  await writeFile(file, bytes);
  const handle = protocolHandler({ analyze: () => assert.fail("PowerPoint passed to MP4 analysis") });
  const url = registeredUrl(file);
  const response = await handle(request(url));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), String(size));
  assert.deepEqual(await bodyBytes(response), bytes);
  const partial = await handle(request(url, { headers: { range: `bytes=${EMS_MEDIA_STREAM_CHUNK_BYTES}-` } }));
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-length"), "100");
  assert.deepEqual(await bodyBytes(partial), bytes.subarray(EMS_MEDIA_STREAM_CHUNK_BYTES));
});

test("a streamed full PowerPoint read rejects a deck rewritten between chunks", async () => {
  const size = 4 * EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES;
  const file = path.join(tmpDir, "changing-deck.pptx");
  await writeFile(file, Buffer.alloc(size, 17));
  const response = await protocolHandler()(request(registeredUrl(file)));
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.value.byteLength, EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES);
  const rewrite = await open(file, "r+");
  try {
    await rewrite.write(Buffer.from([23]), 0, 1, size - 1);
    await rewrite.utimes(new Date(0), new Date(0));
  } finally {
    await rewrite.close();
  }
  await assert.rejects(async () => {
    while (!(await reader.read()).done) { /* drain to the identity check */ }
  }, /changed while it was being served/);
});

test("readWholeFile refuses a file that no longer matches the stat it was opened for", async () => {
  const info = await stat(clipPath);
  await assert.rejects(
    readWholeFile(clipPath, { ...info, size: info.size + 1 }),
    /changed while it was being served/,
  );
});

test("scheme privileges register ems-media and ems-thumbnail once", () => {
  assert.equal(EMS_MEDIA_SCHEME_PRIVILEGES.stream, true);
  assert.equal(EMS_MEDIA_SCHEME_PRIVILEGES.corsEnabled, true);
  assert.equal(EMS_MEDIA_SCHEME_PRIVILEGES.standard, true);
  const calls = [];
  registerEmsMediaSchemePrivileges({ registerSchemesAsPrivileged: (schemes) => calls.push(schemes) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].map((entry) => entry.scheme), ["ems-media", "ems-thumbnail"]);
});

test("installEmsMediaProtocol registers each session once", async () => {
  const handled = new Set();
  const fakeSession = {
    protocol: {
      isProtocolHandled: (scheme) => handled.has(scheme),
      handle: (scheme) => handled.add(scheme),
    },
  };
  const handler = () => {};
  assert.equal(await installEmsMediaProtocol(fakeSession, handler), true);
  assert.equal(await installEmsMediaProtocol(fakeSession, handler), false);
  assert.equal(await installEmsMediaProtocol(null, handler), false);
});

test("parseByteRange covers open, closed, suffix, invalid and unsatisfiable ranges", () => {
  assert.deepEqual(parseByteRange(undefined, 100), { kind: "full" });
  assert.deepEqual(parseByteRange(null, 100), { kind: "full" });
  assert.deepEqual(parseByteRange("bytes=0-", 100), { kind: "partial", start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=10-19", 100), { kind: "partial", start: 10, end: 19 });
  assert.deepEqual(parseByteRange("bytes=90-500", 100), { kind: "partial", start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { kind: "partial", start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-500", 100), { kind: "partial", start: 0, end: 99 });
  assert.deepEqual(parseByteRange("BYTES = 5 - 6", 100), { kind: "partial", start: 5, end: 6 });
  assert.deepEqual(parseByteRange("bytes=100-", 100), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=-0", 100), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=0-", 0), { kind: "unsatisfiable" });
  // Ignored (served as 200): multipart, reversed, malformed, other units.
  assert.deepEqual(parseByteRange("bytes=0-1,5-6", 100), { kind: "full" });
  assert.deepEqual(parseByteRange("bytes=20-10", 100), { kind: "full" });
  assert.deepEqual(parseByteRange("bytes=abc", 100), { kind: "full" });
  assert.deepEqual(parseByteRange("items=0-1", 100), { kind: "full" });
  assert.deepEqual(parseByteRange("bytes=-", 100), { kind: "full" });
});

test("overlayPatch copies only the overlapping part of the patch", () => {
  const patch = Buffer.from("PATCH");
  const cases = [
    // [chunkStart, chunkLength, expected chunk]
    [0, 10, "..PATCH..."],
    [3, 4, "ATCH"],
    [5, 5, "CH..."],
    [0, 3, "..P"],
    [7, 3, "..."],
  ];
  for (const [chunkStart, chunkLength, expected] of cases) {
    const chunk = Buffer.alloc(chunkLength, ".");
    overlayPatch(chunk, chunkStart, chunkLength, 2, patch);
    assert.equal(chunk.toString(), expected, `chunk at ${chunkStart}`);
  }
  const untouched = Buffer.alloc(4, ".");
  overlayPatch(untouched, 0, 4, 0, null);
  assert.equal(untouched.toString(), "....");
});

test("createFileRangeStream overlays the patch across chunk boundaries", async () => {
  const info = await stat(clipPath);
  for (const chunkBytes of [7, 64, 1 << 20]) {
    const stream = createFileRangeStream({
      filePath: clipPath,
      start: 0,
      end: info.size - 1,
      expectedSize: info.size,
      expectedMtimeMs: info.mtimeMs,
      patchOffset: patchInfo.stssOffset,
      patch: patchInfo.patchBytes,
      chunkBytes,
    });
    assert.deepEqual(await bodyBytes(new Response(stream)), expectedBytes, `chunkBytes=${chunkBytes}`);
  }
});

test("createFileRangeStream refuses to mix a changed file with stale patch metadata", async () => {
  const info = await stat(clipPath);
  const resized = createFileRangeStream({
    filePath: clipPath, start: 0, end: 10, expectedSize: info.size + 1, expectedMtimeMs: info.mtimeMs,
  });
  await assert.rejects(new Response(resized).arrayBuffer(), /changed while it was being served/);
  const touched = createFileRangeStream({
    filePath: clipPath, start: 0, end: 10, expectedSize: info.size, expectedMtimeMs: info.mtimeMs - 5000,
  });
  await assert.rejects(new Response(touched).arrayBuffer(), /changed while it was being served/);
});

test("content type follows the container", () => {
  assert.equal(emsMediaContentType("/a/b.MOV"), "video/quicktime");
  assert.equal(emsMediaContentType("/a/b.mp4"), "video/mp4");
  assert.equal(emsMediaContentType("/a/b.m4v"), "video/mp4");
});

test("nativePathFromEmsMediaPath maps URL paths per platform", () => {
  assert.equal(nativePathFromEmsMediaPath("/home/me/a.mp4", "linux"), "/home/me/a.mp4");
  assert.equal(nativePathFromEmsMediaPath("/home/me/../me/a.mp4", "linux"), "/home/me/a.mp4");
  assert.equal(nativePathFromEmsMediaPath("C:/Users/me/a.mp4", "linux"), "");
  assert.equal(nativePathFromEmsMediaPath("//server/share/a.mp4", "darwin"), "");
  assert.equal(nativePathFromEmsMediaPath("C:/Users/me/a.mp4", "win32"), "C:\\Users\\me\\a.mp4");
  assert.equal(nativePathFromEmsMediaPath("//server/share/a.mp4", "win32"), "\\\\server\\share\\a.mp4");
  assert.equal(nativePathFromEmsMediaPath("relative/a.mp4", "win32"), "");
  assert.equal(nativePathFromEmsMediaPath("", "linux"), "");
});

test("handler serves the repaired bytes with 200 / 206 / HEAD / 416", async () => {
  const logger = silentLogger();
  const handle = protocolHandler({ logger });
  const url = registeredUrl(clipPath);
  const size = clipBytes.length;

  const full = await handle(request(url));
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-length"), String(size));
  assert.equal(full.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.match(full.headers.get("etag"), /-p"$/);
  assert.deepEqual(await bodyBytes(full), expectedBytes);
  assert.deepEqual(await readFile(clipPath), clipBytes, "virtual patch must not modify the source file");

  // A range that straddles the start of the patched stss box.
  const start = patchInfo.stssOffset - 3;
  const end = patchInfo.stssOffset + 9;
  const partial = await handle(request(url, { headers: { Range: `bytes=${start}-${end}` } }));
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
  assert.equal(partial.headers.get("content-length"), String(end - start + 1));
  assert.deepEqual(await bodyBytes(partial), expectedBytes.subarray(start, end + 1));

  const suffix = await handle(request(url, { headers: { Range: "bytes=-16" } }));
  assert.equal(suffix.status, 206);
  assert.deepEqual(await bodyBytes(suffix), expectedBytes.subarray(size - 16));

  const head = await handle(request(url, { method: "HEAD", headers: { Range: "bytes=0-99" } }));
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("content-length"), "100");
  assert.equal(head.body, null);

  const unsatisfiable = await handle(request(url, { headers: { Range: `bytes=${size}-` } }));
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get("content-range"), `bytes */${size}`);

  // The repair is logged once per file, not once per range request.
  assert.equal(logger.lines.info.length, 1);
  assert.match(logger.lines.info[0], /5 -> 2 sync samples/);
});

test("overlapping concurrent ranges all see the same virtual patch", async () => {
  const handle = protocolHandler({ logger: silentLogger() });
  const url = registeredUrl(clipPath);
  const windows = [
    [0, 63],
    [patchInfo.stssOffset - 8, patchInfo.stssOffset + 31],
    [patchInfo.stssOffset, patchInfo.stssOffset + patchInfo.patchBytes.length - 1],
    [clipBytes.length - 32, clipBytes.length - 1],
  ];
  const responses = await Promise.all(
    windows.map(([start, end]) => handle(request(url, { headers: { Range: `bytes=${start}-${end}` } }))),
  );
  const bodies = await Promise.all(responses.map(bodyBytes));
  for (let i = 0; i < windows.length; i++) {
    const [start, end] = windows[i];
    assert.equal(responses[i].status, 206);
    assert.deepEqual(bodies[i], expectedBytes.subarray(start, end + 1));
  }
});

test("handler serves files that need no repair byte-for-byte", async () => {
  const cleanPath = path.join(tmpDir, "clean.mov");
  const clean = buildMp4({ kinds: ["idr", "p", "idr", "p"] });
  await writeFile(cleanPath, clean);
  const handle = protocolHandler({ logger: silentLogger() });
  const response = await handle(request(registeredUrl(cleanPath)));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/quicktime");
  assert.match(response.headers.get("etag"), /-o"$/);
  assert.deepEqual(await bodyBytes(response), clean);
});

test("analysis failures fail open to the original bytes", async () => {
  const logger = silentLogger();
  const handle = protocolHandler({
    logger,
    analyze: async (_filePath, _info, { onError }) => {
      onError(new Error("boom"));
      return null;
    },
  });
  const response = await handle(request(registeredUrl(clipPath)));
  assert.equal(response.status, 200);
  assert.deepEqual(await bodyBytes(response), clipBytes);
  assert.equal(logger.lines.warn.length, 1);
});

test("a patch computed for a different file identity is never applied", async (t) => {
  for (const [name, changed] of [
    ["size", { fileSize: patchInfo.fileSize + 1 }],
    ["mtime", { mtimeMs: patchInfo.mtimeMs + 1 }],
    ["ctime", { ctimeMs: patchInfo.ctimeMs + 1 }],
    ["inode", { ino: patchInfo.ino + 1 }],
    ["device", { dev: patchInfo.dev + 1 }],
  ]) {
    await t.test(name, async () => {
      const handle = protocolHandler({
        logger: silentLogger(),
        analyze: async () => ({ ...patchInfo, ...changed }),
      });
      const response = await handle(request(registeredUrl(clipPath)));
      assert.deepEqual(await bodyBytes(response), clipBytes);
    });
  }
});

test("handler rejects bad tokens, foreign origins, methods and non-video paths", async () => {
  const handle = protocolHandler({ logger: silentLogger() });
  const url = registeredUrl(clipPath);

  const otherToken = createEmsMediaAccessToken();
  const otherRegistry = createEmsMediaPathRegistry({ accessToken: otherToken });
  assert.equal((await handle(request(otherRegistry.registerPath(clipPath)))).status, 403);
  assert.equal((await handle(request(`ems-media://${TOKEN}`))).status, 403);
  assert.equal((await handle(request(url, { headers: { Origin: "https://evil.example" } }))).status, 403);
  assert.equal((await handle(request(url, { headers: { Origin: "ems-app://other" } }))).status, 403);
  assert.equal((await handle(request(url, { method: "POST" }))).status, 405);
  const unknown = registeredMediaIdToEmsMediaUrl("unknown_media_id_1234", "notes.txt", TOKEN);
  assert.equal((await handle(request(unknown))).status, 404);
  assert.equal((await handle(request(registeredUrl(path.join(tmpDir, "missing.mp4"))))).status, 404);
  assert.equal((await handle(request(registeredUrl(tmpDir + ".mp4")))).status, 404);

  // App pages and the file-based viewers need CORS for Web Audio and captureStream.
  for (const origin of ["ems-app://app", "null", "file://"]) {
    const response = await handle(request(url, { headers: { Origin: origin, Range: "bytes=0-7" } }));
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    await response.arrayBuffer();
  }
});

test("FileHandle pool reuses open descriptors across Range bursts and invalidates on file change", async () => {
  const pool = createEmsMediaFileHandlePool({ maxHandles: 4, idleTtlMs: 5000 });
  const poolFile = path.join(tmpDir, "pooled.mp4");
  await writeFile(poolFile, Buffer.from("0123456789abcdef"));
  const info1 = await stat(poolFile);
  const leaseA = await pool.acquire(poolFile, info1);
  const fdA = leaseA.fh.fd;
  await leaseA.release();
  const leaseB = await pool.acquire(poolFile, info1);
  assert.equal(leaseB.fh.fd, fdA, "warm pool entry reuses the open FileHandle");
  await leaseB.release();

  await writeFile(poolFile, Buffer.from("0123456789abcdefCHANGED"));
  const info2 = await stat(poolFile);
  const leaseC = await pool.acquire(poolFile, info2);
  const buf = Buffer.alloc(7);
  await leaseC.fh.read(buf, 0, 7, 16);
  assert.equal(buf.toString(), "CHANGED");
  await leaseC.release();
  pool.closeAll();
});

test("path registry supports deferred prewarm promotion and registration callbacks", () => {
  const prewarmed = [];
  const registeredEvents = [];
  const registry = createEmsMediaPathRegistry({
    accessToken: TOKEN,
    prewarm: (p) => prewarmed.push(p),
    onRegister: (evt) => registeredEvents.push(evt),
  });
  // Library listing registers URL without disk prewarm.
  const url1 = registry.registerPath(clipPath, { prewarm: false });
  assert.ok(url1);
  assert.equal(prewarmed.length, 0);
  // Schedule/live promotion triggers prewarm exactly once.
  assert.equal(registry.registerPath(clipPath), url1);
  assert.deepEqual(prewarmed, [clipPath]);
  assert.equal(registry.registerPath(clipPath), url1);
  assert.equal(prewarmed.length, 1);
  assert.equal(registeredEvents.length, 3);
  assert.deepEqual(registry.entries(), [[clipPath, url1]]);
  assert.deepEqual(registry.recentEntries(), [[clipPath, url1]]);

  const ringRegistry = createEmsMediaPathRegistry({
    accessToken: TOKEN,
    recentCapacity: 3,
  });
  const p1 = path.join(tmpDir, "r1.mp4");
  const p2 = path.join(tmpDir, "r2.mp4");
  const p3 = path.join(tmpDir, "r3.mp4");
  const p4 = path.join(tmpDir, "r4.mp4");
  const u1 = ringRegistry.registerPath(p1);
  const u2 = ringRegistry.registerPath(p2);
  // Consecutive duplicate does not evict older ring slots.
  assert.equal(ringRegistry.registerPath(p2), u2);
  const u3 = ringRegistry.registerPath(p3);
  // Alternating between already-present ring members must not duplicate or evict p1.
  ringRegistry.registerPath(p2);
  ringRegistry.registerPath(p3);
  ringRegistry.registerPath(p2);
  assert.deepEqual(ringRegistry.recentEntries(), [[p1, u1], [p2, u2], [p3, u3]]);
  assert.deepEqual(ringRegistry.recentEntries(Number.NaN), []);
  assert.deepEqual(ringRegistry.recentEntries(Infinity), [[p1, u1], [p2, u2], [p3, u3]]);
  const u4 = ringRegistry.registerPath(p4);
  assert.deepEqual(ringRegistry.recentEntries(), [[p2, u2], [p3, u3], [p4, u4]]);
  assert.deepEqual(ringRegistry.recentEntries(2), [[p3, u3], [p4, u4]]);
  // Re-cueing p1 wraps the ring cleanly in O(1).
  assert.equal(ringRegistry.registerPath(p1), u1);
  assert.deepEqual(ringRegistry.recentEntries(), [[p3, u3], [p4, u4], [p1, u1]]);
});

test("nativeFileFetch streams large unpatched video ranges and skips stss-overlapping ranges", async () => {
  const largeSize = EMS_MEDIA_STREAM_CHUNK_BYTES + 4096;
  const largePayload = Buffer.alloc(largeSize, 0x42);
  clipBytes.copy(largePayload, 0);
  const largeCleanPath = path.join(tmpDir, "large-clean.mp4");
  await writeFile(largeCleanPath, largePayload);

  const nativeCalls = [];
  const handle = protocolHandler({
    logger: silentLogger(),
    analyze: async (p) => (p === clipPath ? patchInfo : null),
    nativeFileFetch: async (fileUrl, init) => {
      nativeCalls.push({ fileUrl, init });
      const rangeHeader = init?.headers?.Range;
      const parsed = parseByteRange(rangeHeader, largeSize);
      const slice = parsed.kind === "partial"
        ? largePayload.subarray(parsed.start, parsed.end + 1)
        : largePayload;
      return new Response(slice, {
        status: parsed.kind === "partial" ? 206 : 200,
        headers: {
          "Content-Length": String(slice.length),
          ...(parsed.kind === "partial" ? { "Content-Range": `bytes ${parsed.start}-${parsed.end}/${largeSize}` } : {}),
        },
      });
    },
  });

  const cleanUrl = registeredUrl(largeCleanPath);
  const fullRes = await handle(request(cleanUrl));
  assert.equal(fullRes.status, 200);
  assert.equal(nativeCalls.length, 1);
  assert.deepEqual(await bodyBytes(fullRes), largePayload);

  // Small probes (<= chunkBytes) use the single-pread fast path instead of nativeFileFetch.
  const smallProbe = await handle(request(cleanUrl, { headers: { Range: "bytes=0-127" } }));
  assert.equal(smallProbe.status, 206);
  assert.equal(nativeCalls.length, 1);
  assert.deepEqual(await bodyBytes(smallProbe), largePayload.subarray(0, 128));

  // If nativeFileFetch fails, handler falls back cleanly to createFileRangeStream.
  const fallbackHandle = protocolHandler({
    logger: silentLogger(),
    analyze: async () => null,
    nativeFileFetch: async () => {
      throw new Error("simulated native loader error");
    },
  });
  const fallbackRes = await fallbackHandle(request(cleanUrl));
  assert.equal(fallbackRes.status, 200);
  assert.deepEqual(await bodyBytes(fallbackRes), largePayload);

  // Large partial PowerPoint ranges (206 > 128 KiB, e.g. slide images) also stream
  // via nativeFileFetch, while full-deck 200 reads keep Node rewrite verification.
  const largePptxPath = path.join(tmpDir, "slides-media.pptx");
  await writeFile(largePptxPath, largePayload);
  const pptxUrl = registeredUrl(largePptxPath);
  const beforePptxCalls = nativeCalls.length;
  const pptxPartial = await handle(request(pptxUrl, { headers: { Range: `bytes=0-${largeSize - 1}` } }));
  assert.equal(pptxPartial.status, 206);
  assert.equal(nativeCalls.length, beforePptxCalls + 1);
  assert.deepEqual(await bodyBytes(pptxPartial), largePayload);

  const pptxFull = await handle(request(pptxUrl));
  assert.equal(pptxFull.status, 200);
  assert.equal(nativeCalls.length, beforePptxCalls + 1, "full-deck 200 read stays on verified Node path");
  assert.deepEqual(await bodyBytes(pptxFull), largePayload);
});

test("FileHandle pool survives concurrent cold acquires raced against closeAll", async () => {
  const pool = createEmsMediaFileHandlePool({ maxHandles: 2, idleTtlMs: 5000 });
  const raceFile = path.join(tmpDir, "race.mp4");
  const payload = Buffer.from("concurrent-open-and-close-test");
  await writeFile(raceFile, payload);
  const info = await stat(raceFile);

  const p1 = pool.acquire(raceFile, info);
  const p2 = pool.acquire(raceFile, info);
  pool.closeAll();
  const [l1, l2] = await Promise.all([p1, p2]);
  const b1 = Buffer.alloc(payload.length);
  const b2 = Buffer.alloc(payload.length);
  await Promise.all([
    l1.fh.read(b1, 0, b1.length, 0),
    l2.fh.read(b2, 0, b2.length, 0),
  ]);
  assert.deepEqual(b1, payload);
  assert.deepEqual(b2, payload);
  await Promise.all([l1.release(), l2.release()]);
  assert.equal(pool.size(), 0);
});

test("clearing the file pool isolates new opens and stats from unfinished work", async () => {
  const pool = createEmsMediaFileHandlePool();
  const oldStat = pool.resolveStat(clipPath);
  const oldOpen = pool.acquire(clipPath);
  pool.closeAll();
  const newStat = pool.resolveStat(clipPath);
  const newOpen = pool.acquire(clipPath);
  const [oldLease, newLease] = await Promise.all([oldOpen, newOpen, oldStat, newStat]);
  try {
    assert.notEqual(oldStat, newStat);
    assert.equal(pool.size(), 1);
    assert.notEqual(oldLease.fh, newLease.fh);
  } finally {
    await Promise.all([oldLease.release(), newLease.release()]);
    pool.closeAll();
  }
});

test("aborting a stalled media response releases its lease even without a reader", async () => {
  const controller = new AbortController();
  const firstRead = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let releases = 0;
  const handle = protocolHandler({
    analyze: async () => null,
    handlePool: {
      resolveStat: async () => ({ ...await stat(clipPath), isFile: () => true, size: 4 * EMS_MEDIA_STREAM_CHUNK_BYTES }),
      acquire: async () => ({
        fh: { read() { firstRead.resolve(); return resume.promise; } },
        async release() { releases++; },
      }),
    },
  });
  const response = await handle({ ...request(registeredUrl(clipPath)), signal: controller.signal });
  await firstRead.promise;
  controller.abort();
  resume.resolve({ bytesRead: 1 });
  await new Promise(setImmediate);
  assert.equal(releases, 1);
  await assert.rejects(response.arrayBuffer(), { name: "AbortError" });
  assert.equal(releases, 1);
});

test("range streams release a lease acquired after abort and detach the abort handler", async () => {
  const controller = new AbortController();
  const acquired = Promise.withResolvers();
  let releases = 0;
  const stream = createFileRangeStream({
    filePath: clipPath, start: 0, end: 1, expectedSize: 2, signal: controller.signal,
    handlePool: { acquire: () => acquired.promise },
  });
  controller.abort();
  acquired.resolve({ fh: {}, async release() { releases++; } });
  await assert.rejects(stream.getReader().read(), { name: "AbortError" });
  await new Promise(setImmediate);
  assert.equal(releases, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("range streams release the file as soon as the final chunk is buffered", async () => {
  const controller = new AbortController();
  let releases = 0;
  const stream = createFileRangeStream({
    filePath: clipPath, start: 0, end: 1, expectedSize: 2, chunkBytes: 1, signal: controller.signal,
    handlePool: { acquire: async () => ({
      fh: { async read(buffer, offset, length, position) { buffer[offset] = position; return { bytesRead: 1 }; } },
      async release() { releases++; },
    }) },
  });
  await new Promise(setImmediate);
  assert.equal(releases, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.deepEqual(await bodyBytes(new Response(stream)), Buffer.from([0, 1]));
});
