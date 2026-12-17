import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  emsThumbnailUrlFromMediaUrl,
  isEmsThumbnailUrl,
  parseEmsThumbnailUrl,
} from "../src/shared/ems-media-url.mjs";
import {
  createPptxThumbnailService,
  installEmsThumbnailProtocol,
  pptxThumbnailBinaryName,
} from "../src/main-process/pptx-thumbnail-service.mjs";

const TOKEN = "e0123456789abcdef0123456789abcdef";
const MEDIA_URL = `ems-media://${TOKEN}/deck-id-1234567890/Presentation.pptx`;

test("emsThumbnailUrlFromMediaUrl and parseEmsThumbnailUrl validate tokens, slide indices, widths, and revisions", () => {
  const url = emsThumbnailUrlFromMediaUrl(MEDIA_URL, 3, { width: 220, revision: "v1" });
  assert.equal(url, `ems-thumbnail://${TOKEN}/deck-id-1234567890/3.png?w=220&v=v1`);
  assert.equal(isEmsThumbnailUrl(url), true);
  assert.deepEqual(parseEmsThumbnailUrl(url), {
    token: TOKEN,
    mediaId: "deck-id-1234567890",
    slideIndex: 3,
    width: 220,
    revision: "v1",
  });

  // Width clamps to [16, 640]; invalid media URL yields "".
  const clamped = emsThumbnailUrlFromMediaUrl(MEDIA_URL, 0, { width: 2000 });
  assert.equal(parseEmsThumbnailUrl(clamped).width, 640);
  assert.equal(emsThumbnailUrlFromMediaUrl("https://example.com/a.pptx", 0), "");

  // Rejects bad tokens, traversal segments, and non-png paths.
  assert.equal(parseEmsThumbnailUrl(`ems-thumbnail://12345/deck-id-1234567890/0.png`), null);
  assert.equal(parseEmsThumbnailUrl(`ems-thumbnail://${TOKEN}/../0.png`), null);
  assert.equal(parseEmsThumbnailUrl(`ems-thumbnail://${TOKEN}/deck-id-1234567890/0.jpg`), null);
});

test("installEmsThumbnailProtocol registers each session once", async () => {
  const handled = new Set();
  const fakeSession = {
    protocol: {
      isProtocolHandled: (scheme) => handled.has(scheme),
      handle: (scheme) => handled.add(scheme),
    },
  };
  assert.equal(await installEmsThumbnailProtocol(fakeSession, () => {}), true);
  assert.equal(await installEmsThumbnailProtocol(fakeSession, () => {}), false);
  assert.equal(await installEmsThumbnailProtocol(null, () => {}), false);
  assert.equal(handled.has("ems-thumbnail"), true);
});

test("createPptxThumbnailService binary-frames stdout, serves ems-thumbnail:// with LRU cache + invalidation, and handles remote/stage encoding", { timeout: 30000 }, async (t) => {
  const root = path.resolve(import.meta.dirname, "..");
  const fixturePath = path.join(root, "tests", "fixtures", "impress", "builds.pptx");
  const mixedPath = path.join(root, "tests", "fixtures", "impress", "mixed-builds.pptx");
  const devRoot = path.join(root, "derived");
  const dir = await mkdtemp(path.join(tmpdir(), "ems-thumb-proto-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const deckCopyPath = path.join(dir, "deck.pptx");
  await copyFile(fixturePath, deckCopyPath);

  assert.equal(pptxThumbnailBinaryName("linux", "x64"), "pptx-thumbnail-rpc-linux-x64");
  assert.equal(pptxThumbnailBinaryName("win32", "x64"), "pptx-thumbnail-rpc-win32-x64.exe");

  const service = createPptxThumbnailService({
    app: { isPackaged: false },
    devRoot,
    cacheMaxEntries: 2,
    cacheMaxBytes: 1024 * 1024,
  });
  t.after(() => service.destroy());

  const paths = new Map([["deck-id-1234567890", deckCopyPath]]);
  const handler = service.createProtocolHandler({
    accessToken: TOKEN,
    pathForId: (id) => paths.get(id) || "",
  });

  // HTTP method & auth/validation boundaries
  assert.equal((await handler({ method: "POST", url: `ems-thumbnail://${TOKEN}/deck-id-1234567890/0.png` })).status, 405);
  assert.equal((await handler({ method: "GET", url: `ems-thumbnail://${TOKEN}/bad/../../x.png` })).status, 400);
  assert.equal((await handler({ method: "GET", url: `ems-thumbnail://wrongtoken01234567/deck-id-1234567890/0.png` })).status, 403);
  assert.equal((await handler({ method: "GET", url: `ems-thumbnail://${TOKEN}/missing-id-123456/0.png` })).status, 404);
  assert.equal((await handler({ method: "GET", url: `ems-thumbnail://${TOKEN}/deck-id-1234567890/999.png` })).status, 404);

  // Concurrent requests for the same slide share one render and populate cache.
  const thumbUrl = emsThumbnailUrlFromMediaUrl(MEDIA_URL, 0, { width: 240, revision: "1" });
  const [resA, resB] = await Promise.all([
    handler({ method: "GET", url: thumbUrl }),
    handler({ method: "GET", url: thumbUrl }),
  ]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(resA.headers.get("Content-Type"), "image/png");
  assert.equal(resA.headers.get("Cache-Control"), "no-store");
  assert.ok(Number(resA.headers.get("X-Slide-Width")) > 0);
  assert.ok(Number(resA.headers.get("X-Slide-Height")) > 0);
  const bytesA = Buffer.from(await resA.arrayBuffer());
  const bytesB = Buffer.from(await resB.arrayBuffer());
  assert.deepEqual([...bytesA.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(bytesA.equals(bytesB), true);
  assert.equal(service.cacheStats().entries, 1);

  // HEAD returns headers with empty body.
  const headRes = await handler({ method: "HEAD", url: thumbUrl });
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get("Content-Length")), bytesA.length);
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // Bounded LRU evicts oldest beyond cacheMaxEntries = 2.
  const slide1Res = await handler({ method: "GET", url: emsThumbnailUrlFromMediaUrl(MEDIA_URL, 1, { width: 240 }) });
  assert.equal(slide1Res.status, 200);
  assert.equal(service.cacheStats().entries, 2);
  const slide2Res = await handler({ method: "GET", url: emsThumbnailUrlFromMediaUrl(MEDIA_URL, 0, { width: 160 }) });
  assert.equal(slide2Res.status, 200);
  assert.equal(service.cacheStats().entries, 2);

  // File change on disk invalidates cache automatically via stat(mtimeNs, size).
  const warmAgain = await handler({ method: "GET", url: thumbUrl });
  assert.equal(warmAgain.status, 200);
  await writeFile(deckCopyPath, Buffer.from("not-a-pptx"));
  const corruptedRes = await handler({ method: "GET", url: thumbUrl });
  assert.notEqual(corruptedRes.status, 200);

  await copyFile(mixedPath, deckCopyPath);
  const afterReplace = await handler({ method: "GET", url: thumbUrl });
  assert.equal(afterReplace.status, 200);
  const replacedBytes = Buffer.from(await afterReplace.arrayBuffer());
  assert.deepEqual([...replacedBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  // Aborted request cancels cleanly without caching.
  const ctrl = new AbortController();
  ctrl.abort();
  const abortedRes = await handler({
    method: "GET",
    url: emsThumbnailUrlFromMediaUrl(MEDIA_URL, 0, { width: 320 }),
    signal: ctrl.signal,
  });
  assert.equal(abortedRes.status, 499);

  // Remote & stage JPEG encoding helpers over binary stdout framing
  const remoteSlide = await service.renderRemoteSlide(fixturePath, 0);
  assert.deepEqual([...remoteSlide.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(remoteSlide.length <= 24 * 1024);

  const encodedCover = await service.encodeRemoteCover(bytesA);
  assert.deepEqual([...encodedCover.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(encodedCover.length <= 24 * 1024);

  const svgPath = path.join(dir, "sample.svg");
  await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="#ff0000"/></svg>');
  const remoteSvg = await service.renderRemoteImage(svgPath);
  assert.deepEqual([...remoteSvg.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(remoteSvg.length <= 24 * 1024);

  const stageSvg = await service.renderStageImage(svgPath);
  assert.deepEqual([...stageSvg.subarray(0, 3)], [0xff, 0xd8, 0xff]);

  service.destroy();
  assert.equal(service.cacheStats().entries, 0);
});

test("a replacement during rendering cannot populate the previous file's thumbnail cache", async t => {
  const devRoot = path.resolve(import.meta.dirname, "../derived");
  const deck = path.resolve(import.meta.dirname, "fixtures/impress/builds.pptx");
  const service = createPptxThumbnailService({ devRoot });
  t.after(() => service.destroy());
  let reads = 0;
  const handler = service.createProtocolHandler({
    accessToken: TOKEN,
    pathForId: () => deck,
    stat: async () => ({ isFile: () => true, mtimeNs: 1n, size: 10n, ino: ++reads === 1 ? 1n : 2n }),
  });
  const url = emsThumbnailUrlFromMediaUrl(MEDIA_URL, 0, { width: 240 });
  const response = await handler({ url });
  assert.equal(response.ok, false);
  assert.equal(service.cacheStats().entries, 0);
  assert.equal((await handler({ url })).status, 200);
  assert.equal(service.cacheStats().entries, 1);
});

test("cancel and destroy detach independent waiters during a stalled file stat", { timeout: 2000 }, async t => {
  const service = createPptxThumbnailService({});
  t.after(() => service.destroy());
  const pending = Promise.withResolvers();
  let reads = 0;
  const handler = service.createProtocolHandler({
    accessToken: TOKEN,
    pathForId: () => "/deck.pptx",
    stat() { reads++; return pending.promise; },
  });
  const signals = [new AbortController(), new AbortController()];
  const [first, second] = signals.map(({ signal }, i) => handler({
    url: emsThumbnailUrlFromMediaUrl(MEDIA_URL, i), signal,
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  signals[0].abort();
  assert.equal((await first).status, 499);
  assert.equal(getEventListeners(signals[1].signal, "abort").length, 1);
  service.destroy();
  assert.equal((await second).status, 503);
  assert.equal(getEventListeners(signals[1].signal, "abort").length, 0);
  pending.resolve({ isFile: () => true });
});

test("a replacement sidecar rejects old RPCs even before the previous pipes close", { timeout: 2000 }, async t => {
  const children = [];
  const service = createPptxThumbnailService({
    devRoot: ".", fontDirs: [],
    spawnProcess() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter(),
        kill() { this.killed = true; },
      });
      child.stdin.write = () => true;
      children.push(child);
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  });
  t.after(() => service.destroy());
  const old = assert.rejects(service.renderSlidePng("/deck.pptx", 0), /sidecar stopped/);
  await new Promise(resolve => setImmediate(resolve));
  children[0].exitCode = 1;
  const next = assert.rejects(service.renderSlidePng("/deck.pptx", 1), /service is closed/);
  await old;
  children[0].emit("close", 1);
  assert.equal(children.length, 2);
  service.destroy();
  await next;
});

test("shutdown during post-render validation releases waiters and prevents cache writes", { timeout: 10000 }, async t => {
  const service = createPptxThumbnailService({ devRoot: path.resolve(import.meta.dirname, "../derived") });
  t.after(() => service.destroy());
  const validation = Promise.withResolvers();
  const started = Promise.withResolvers();
  const info = { isFile: () => true, size: 1n };
  let reads = 0;
  const handler = service.createProtocolHandler({
    accessToken: TOKEN,
    pathForId: () => path.resolve(import.meta.dirname, "fixtures/impress/builds.pptx"),
    stat() {
      if (++reads === 1) return info;
      started.resolve();
      return validation.promise;
    },
  });
  const { signal } = new AbortController();
  const response = handler({ url: emsThumbnailUrlFromMediaUrl(MEDIA_URL, 0), signal });
  await started.promise;
  service.destroy();
  assert.equal((await response).status, 503);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  validation.resolve(info);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.cacheStats().entries, 0);
});

test("bad thumbnail inputs and corrupt replies release RPC slots and listeners", { timeout: 2000 }, async t => {
  const children = [];
  const service = createPptxThumbnailService({
    devRoot: ".", fontDirs: [],
    spawnProcess() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter(),
        frames: [], kill() { this.killed = true; },
      });
      child.stdin.write = frame => { child.frames.push(frame); return true; };
      children.push(child);
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  });
  t.after(() => service.destroy());
  const { signal } = new AbortController();
  for (let i = 0; i < 16; i++) {
    await assert.rejects(service.renderSlidePng(1n, 0, 240, { signal }), TypeError);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
  for (const text of ["null", "{"]) {
    const pending = assert.rejects(service.renderSlidePng("/deck.pptx", 0, 240, { signal }), /Invalid thumbnail/);
    await new Promise(setImmediate);
    const child = children.at(-1);
    assert.equal(child.frames.length, 1);
    const frame = Buffer.alloc(8 + text.length);
    frame.writeUInt32BE(text.length);
    frame.write(text, 4);
    child.stdout.emit("data", frame);
    await pending;
    assert.equal(child.killed, true);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
  assert.equal(children.length, 2);
});
