import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteThumbnailService } from "../src/main-process/remote_thumbnails.mjs";

const file = { isFile: () => true, mtimeNs: 1n, size: 10n };

test("image preparation supplies an approved, versioned path without rendering", async () => {
  const svc = createRemoteThumbnailService({ resolveLocalPath: () => "/a.png", stat: async () => file });
  assert.deepEqual(await svc.get({ kind: "image", path: "schedule entry" }), {
    sourcePath: "/a.png", imagePath: "/a.png", version: "1:10",
  });
});

test("videos use their poster frame", async () => {
  const posterPath = join(tmpdir(), "video poster.png");
  const calls = [];
  const svc = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    generateVideoPoster: async (path, options) => { calls.push([path, options]); return { ok: true, output: posterPath }; },
    posterOptions: { marker: 1 },
    stat: async () => file,
  });
  const out = await svc.get({ kind: "video", path: "/v.mp4" });
  assert.deepEqual(out, { imagePath: posterPath, sourcePath: "/v.mp4", version: "1:10" });
  assert.deepEqual(calls, [["/v.mp4", { marker: 1 }]]);
});

test("video posters are cached per version and concurrent requests share one render", async () => {
  const loaded = [];
  let mtime = 1;
  const svc = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    generateVideoPoster: async path => { loaded.push(path); return { ok: true, output: "/poster.png" }; },
    stat: async () => ({ isFile: () => true, mtimeNs: mtime, size: 10 }),
  });
  await Promise.all([svc.get({ kind: "video", path: "/a.mp4" }), svc.get({ kind: "video", path: "/a.mp4" })]);
  await svc.get({ kind: "video", path: "/a.mp4" });
  assert.equal(loaded.length, 1);
  mtime = 2;
  await svc.get({ kind: "video", path: "/a.mp4" });
  assert.equal(loaded.length, 2, "a changed file is re-rendered");
});

test("anything that cannot be rendered yields null instead of throwing", async () => {
  const base = { resolveLocalPath: (p) => (p.startsWith("/") ? p : ""), generateVideoPoster: async () => { throw new Error("ffmpeg"); }, stat: async () => file };
  const svc = createRemoteThumbnailService(base);
  assert.equal(await svc.get(null), null);
  assert.equal(await svc.get({ kind: "audio", path: "/a.mp3" }), null);
  assert.equal(await svc.get({ kind: "image", path: 5 }), null);
  assert.equal(await svc.get({ kind: "image", path: "relative.png" }), null);
  assert.equal(await svc.get({ kind: "slides", path: "/empty.png" }), null);
  assert.equal(await svc.get({ kind: "video", path: "/v.mp4" }), null);
  const missing = createRemoteThumbnailService({ ...base, stat: async () => { throw new Error("ENOENT"); } });
  assert.equal(await missing.get({ kind: "image", path: "/gone.png" }), null);
  const dir = createRemoteThumbnailService({ ...base, stat: async () => ({ isFile: () => false }) });
  assert.equal(await dir.get({ kind: "image", path: "/dir" }), null);
});

test("the cache is bounded", async () => {
  const loaded = [];
  const svc = createRemoteThumbnailService({
    resolveLocalPath: p => p, generateVideoPoster: async path => { loaded.push(path); return { ok: true, output: "/poster.png" }; },
    stat: async () => file, cacheLimit: 2,
  });
  for (const name of ["/1.png", "/2.png", "/3.png"]) await svc.get({ kind: "video", path: name });
  await svc.get({ kind: "video", path: "/1.png" });
  assert.equal(loaded.length, 4, "the oldest entry was evicted");
});

test("PowerPoint sources are versioned and only native deck paths are released", async () => {
  const service = createRemoteThumbnailService({ resolveLocalPath: p => p, stat: async () => file });
  for (const path of ["/media/test.ppt", "/media/test.PPTX"]) {
    assert.deepEqual(await service.get({ kind: "slides", path }), {
      sourcePath: path, version: "1:10", slideSource: true,
    });
  }
  assert.equal(await service.get({ kind: "slides", path: "/media/test.zip" }), null);
});

test("concurrent poster cache hits share the file check and keep the cached render", async () => {
  const source = { kind: "video", path: "/source.mp4" };
  const checking = Promise.withResolvers();
  const checked = Promise.withResolvers();
  let posterCalls = 0;
  const svc = createRemoteThumbnailService({
    resolveLocalPath: p => p,
    generateVideoPoster: async () => { posterCalls++; return { ok: true, output: "/poster.png" }; },
    stat: async path => {
      if (path === "/poster.png") { checking.resolve(); await checked.promise; }
      return file;
    },
  });
  await svc.get(source);
  const first = svc.get(source);
  await checking.promise;
  const second = svc.get(source);
  checked.resolve();
  assert.deepEqual(await first, await second);
  assert.equal(posterCalls, 1);
});

test("clearing a session during rendering isolates a new request for the same file", async () => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const started = gates.map(() => Promise.withResolvers());
  let calls = 0;
  const svc = createRemoteThumbnailService({
    stat: async () => file, resolveLocalPath: p => p,
    generateVideoPoster: async () => { const i = calls++; started[i].resolve(); return gates[i].promise; },
  });
  const get = () => svc.get({ kind: "video", path: "/slide.mp4" });
  const old = get();
  await started[0].promise;
  svc.clear();
  const fresh = get();
  await started[1].promise;
  gates[0].resolve({ ok: true, output: "/old.png" });
  assert.equal(await old, null);
  const duplicate = get();
  gates[1].resolve({ ok: true, output: "/fresh.png" });
  assert.equal((await fresh).imagePath, "/fresh.png");
  assert.deepEqual(await duplicate, await fresh);
  assert.deepEqual(await get(), await fresh);
  assert.equal(calls, 2);
});
