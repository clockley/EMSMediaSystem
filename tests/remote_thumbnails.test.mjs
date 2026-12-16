import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { createRemoteThumbnailService } from "../src/main-process/remote_thumbnails.mjs";

const file = { isFile: () => true, mtimeNs: 1n, size: 10n };

test("image preparation supplies an approved, versioned path without rendering", async () => {
  const svc = createRemoteThumbnailService({ resolveLocalPath: () => "/a.png", stat: async () => file });
  assert.deepEqual(await svc.get({ kind: "image", path: "schedule entry" }, 0, true), {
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
  const out = await svc.get({ kind: "video", path: "/v.mp4" }, 0, true);
  assert.deepEqual(out, { imagePath: posterPath, sourcePath: "/v.mp4", version: "1:10" });
  assert.deepEqual(calls, [["/v.mp4", { marker: 1 }]]);
});

test("results are cached per file version and concurrent requests share one render", async () => {
  const loaded = [];
  let mtime = 1;
  const svc = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    renderImage: async path => { loaded.push(path); return Buffer.from("jpeg"); },
    stat: async () => ({ isFile: () => true, mtimeNs: mtime, size: 10 }),
  });
  await Promise.all([svc.get({ kind: "image", path: "/a.png" }), svc.get({ kind: "image", path: "/a.png" })]);
  await svc.get({ kind: "image", path: "/a.png" });
  assert.equal(loaded.length, 1);
  mtime = 2;
  await svc.get({ kind: "image", path: "/a.png" });
  assert.equal(loaded.length, 2, "a changed file is re-rendered");
});

test("anything that cannot be rendered yields null instead of throwing", async () => {
  const base = { resolveLocalPath: (p) => (p.startsWith("/") ? p : ""), renderImage: async () => null, generateVideoPoster: async () => { throw new Error("ffmpeg"); }, stat: async () => file };
  const svc = createRemoteThumbnailService(base);
  assert.equal(await svc.get(null), null);
  assert.equal(await svc.get({ kind: "audio", path: "/a.mp3" }), null);
  assert.equal(await svc.get({ kind: "image", path: 5 }), null);
  assert.equal(await svc.get({ kind: "image", path: "relative.png" }), null);
  assert.equal(await svc.get({ kind: "image", path: "/empty.png" }), null);
  assert.equal(await svc.get({ kind: "video", path: "/v.mp4" }), null);
  const missing = createRemoteThumbnailService({ ...base, stat: async () => { throw new Error("ENOENT"); } });
  assert.equal(await missing.get({ kind: "image", path: "/gone.png" }), null);
  const dir = createRemoteThumbnailService({ ...base, stat: async () => ({ isFile: () => false }) });
  assert.equal(await dir.get({ kind: "image", path: "/dir" }), null);
});

test("the cache is bounded", async () => {
  const loaded = [];
  const svc = createRemoteThumbnailService({
    resolveLocalPath: p => p, renderImage: async path => { loaded.push(path); return Buffer.from("jpeg"); },
    stat: async () => file, cacheLimit: 2,
  });
  for (const name of ["/1.png", "/2.png", "/3.png"]) await svc.get({ kind: "image", path: name });
  await svc.get({ kind: "image", path: "/1.png" });
  assert.equal(loaded.length, 4, "the oldest entry was evicted");
});

test("PowerPoint previews use the embedded cover when present", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ems-cover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    encodePowerPointCover: async bytes => {
      assert.equal(bytes.toString(), "cover bytes");
      return Buffer.from("encoded cover");
    },
  });
  for (const withCover of [true, false]) {
    const path = join(dir, String(withCover) + ".pptx");
    const archive = new yazl.ZipFile();
    archive.addBuffer(Buffer.from("slide"), "ppt/slides/slide1.xml");
    if (withCover) archive.addBuffer(Buffer.from("cover bytes"), "docProps/thumbnail.jpeg");
    archive.end();
    await pipeline(archive.outputStream, createWriteStream(path));
    const result = await service.get({ kind: "slides", path });
    assert.equal(result?.data.toString() ?? null, withCover ? "encoded cover" : null);
  }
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
  await svc.get(source, 0, true);
  const first = svc.get(source, 0, true);
  await checking.promise;
  const second = svc.get(source, 0, true);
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
    renderImage: async () => { const i = calls++; started[i].resolve(); return gates[i].promise; },
  });
  const get = () => svc.get({ kind: "image", path: "/slide.png" });
  const old = get();
  await started[0].promise;
  svc.clear();
  const fresh = get();
  await started[1].promise;
  gates[0].resolve(Buffer.from("old"));
  assert.equal(await old, null);
  const duplicate = get();
  gates[1].resolve(Buffer.from("fresh"));
  assert.equal((await fresh).data.toString(), "fresh");
  assert.deepEqual(await duplicate, await fresh);
  assert.deepEqual(await get(), await fresh);
  assert.equal(calls, 2);
});
