import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { parseHost } from "../cloud/remote-pwa/public/protocol.mjs";
import { createRemoteThumbnailService } from "../src/main-process/remote_thumbnails.mjs";

function fakeNativeImage(sizes = {}) {
  const loaded = [];
  return {
    loaded,
    createFromPath(path) {
      loaded.push(path);
      const size = sizes[path] ?? { width: 1920, height: 1080 };
      return {
        isEmpty: () => size.empty === true,
        getSize: () => size,
        resize: (opts) => ({ toJPEG: (q) => Buffer.from(`jpeg ${opts.width}x${opts.height} q${q}`) }),
      };
    },
  };
}

const file = { isFile: () => true, mtimeMs: 1, size: 10 };

test("images are scaled into the box and encoded as small JPEGs", async () => {
  const nativeImage = fakeNativeImage({ "/a.png": { width: 1920, height: 1080 }, "/tall.png": { width: 100, height: 400 }, "/tiny.png": { width: 50, height: 20 } });
  const svc = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    nativeImage,
    generateVideoPoster: async () => null,
    stat: async () => file,
  });
  assert.equal((await svc.get({ kind: "image", path: "/a.png" })).data.toString(), "jpeg 384x216 q60");
  assert.equal((await svc.get({ kind: "image", path: "/tall.png" })).data.toString(), "jpeg 54x216 q60");
  assert.equal((await svc.get({ kind: "image", path: "/tiny.png" })).data.toString(), "jpeg 50x20 q60", "small images are not enlarged");
});

test("videos use their poster frame", async () => {
  const nativeImage = fakeNativeImage();
  const posterPath = join(tmpdir(), "video poster.png");
  const calls = [];
  const svc = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    nativeImage,
    generateVideoPoster: async (path, options) => { calls.push([path, options]); return { ok: true, output: posterPath }; },
    posterOptions: { marker: 1 },
    stat: async () => file,
  });
  const out = await svc.get({ kind: "video", path: "/v.mp4" });
  assert.ok(out.data.length > 0);
  assert.deepEqual(nativeImage.loaded, [posterPath]);
  assert.deepEqual(calls, [["/v.mp4", { marker: 1 }]]);
});

test("results are cached per file version and concurrent requests share one render", async () => {
  const nativeImage = fakeNativeImage();
  let mtime = 1;
  const svc = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    nativeImage,
    generateVideoPoster: async () => null,
    stat: async () => ({ isFile: () => true, mtimeMs: mtime, size: 10 }),
  });
  await Promise.all([svc.get({ kind: "image", path: "/a.png" }), svc.get({ kind: "image", path: "/a.png" })]);
  await svc.get({ kind: "image", path: "/a.png" });
  assert.equal(nativeImage.loaded.length, 1);
  mtime = 2;
  await svc.get({ kind: "image", path: "/a.png" });
  assert.equal(nativeImage.loaded.length, 2, "a changed file is re-rendered");
});

test("anything that cannot be rendered yields null instead of throwing", async () => {
  const base = { resolveLocalPath: (p) => (p.startsWith("/") ? p : ""), nativeImage: fakeNativeImage({ "/empty.png": { empty: true } }), generateVideoPoster: async () => { throw new Error("ffmpeg"); }, stat: async () => file };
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
  const nativeImage = fakeNativeImage();
  const svc = createRemoteThumbnailService({ resolveLocalPath: (p) => p, nativeImage, generateVideoPoster: async () => null, stat: async () => file, cacheLimit: 2 });
  for (const name of ["/1.png", "/2.png", "/3.png"]) await svc.get({ kind: "image", path: name });
  await svc.get({ kind: "image", path: "/1.png" });
  assert.equal(nativeImage.loaded.length, 4, "the oldest entry was evicted");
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

test("a detailed thumbnail shrinks until it fits the desktop and PWA payload limits", async () => {
  const widths = [];
  const nativeImage = {
    createFromPath: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 1920, height: 1080 }),
      resize: ({ width }) => ({
        toJPEG() {
          widths.push(width);
          return Buffer.alloc(width > 96 ? 24577 : 24576, 255);
        },
      }),
    }),
  };
  const svc = createRemoteThumbnailService({ resolveLocalPath: (p) => p, nativeImage, stat: async () => file });
  const { data } = await svc.get({ kind: "image", path: "/detailed.png" });
  assert.deepEqual(widths, [384, 192, 96]);
  const frame = { v: 1, type: "thumbnail", mime: "image/jpeg", requestId: "r1", itemId: "image1",
    thumb: "1234567890abcdef", data: data.toString("base64") };
  assert.equal(frame.data.length, 32768);
  assert.equal(parseHost(JSON.stringify(frame))?.data, frame.data);
});
