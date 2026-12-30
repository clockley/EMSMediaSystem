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

test("concurrent requests share one render and sequential requests recheck the shared cache", async () => {
  const loaded = [];
  let mtime = 1;
  const svc = createRemoteThumbnailService({
    resolveLocalPath: (p) => p,
    generateVideoPoster: async path => { loaded.push(path); return { ok: true, output: "/poster.png" }; },
    stat: async () => ({ isFile: () => true, mtimeNs: mtime, size: 10 }),
  });
  await Promise.all([svc.get({ kind: "video", path: "/a.mp4" }), svc.get({ kind: "video", path: "/a.mp4" })]);
  assert.equal(loaded.length, 1);
  await svc.get({ kind: "video", path: "/a.mp4" });
  assert.equal(loaded.length, 2);
  mtime = 2;
  await svc.get({ kind: "video", path: "/a.mp4" });
  assert.equal(loaded.length, 3, "a changed file is rechecked");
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

test("PowerPoint sources are versioned and only native deck paths are released", async () => {
  const service = createRemoteThumbnailService({ resolveLocalPath: p => p, stat: async () => file });
  for (const path of ["/media/test.ppt", "/media/test.PPTX"]) {
    assert.deepEqual(await service.get({ kind: "slides", path }), {
      sourcePath: path, version: "1:10", slideSource: true,
    });
  }
  assert.equal(await service.get({ kind: "slides", path: "/media/test.zip" }), null);
});

test("an updated video starts a fresh request while an earlier version is still rendering", async () => {
  const source = { kind: "video", path: "/source.mp4" };
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  let mtimeNs = 1n;
  const svc = createRemoteThumbnailService({
    resolveLocalPath: p => p,
    generateVideoPoster: async () => {
      if (mtimeNs === 1n) { started.resolve(); return first.promise; }
      return { ok: true, output: "/new.png" };
    },
    stat: async () => ({ ...file, mtimeNs }),
  });
  const previous = svc.get(source);
  await started.promise;
  mtimeNs = 2n;
  assert.equal((await svc.get(source)).imagePath, "/new.png");
  first.resolve({ ok: true, output: "/old.png" });
  assert.equal((await previous).version, "1:10");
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
  assert.equal(calls, 2);
});
