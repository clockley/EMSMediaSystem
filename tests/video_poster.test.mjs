import assert from "node:assert/strict";
import test from "node:test";

import { generateVideoPoster } from "../src/main-process/video-poster.mjs";
import { MediaLibraryRpcClient } from "../src/main-process/media-library-rpc-client.mjs";

test("video poster is disabled without spawning a sidecar on unsupported platforms", async () => {
  const result = await generateVideoPoster("/tmp/example.mp4", {
    platform: "darwin",
  });
  assert.deepEqual(result, { ok: false, code: "unsupported_platform" });
});

test("a missing shared poster client fails without launching a private helper", async () => {
  const result = await generateVideoPoster("/clip.mp4", { platform: "linux" });
  assert.equal(result.code, "sidecar_unavailable");
});

test("poster RPC carries an absolute deadline within the transport timeout", async () => {
  const client = new MediaLibraryRpcClient();
  const before = Date.now();
  client.callRaw = (method, [request], timeout) => {
    assert.equal(method, "poster.generate");
    assert.equal(request.size, 128);
    assert.ok(request.deadlineMs >= before + 500 && request.deadlineMs <= Date.now() + 500);
    assert.ok(timeout > 500);
    return { ok: true };
  };
  assert.ok((await client.generateVideoPoster("/clip.mp4", { size: 128, timeoutMs: 500 })).ok);
});

test("video poster delegates to shared mediaLibrary RPC client when provided", async () => {
  const calls = [];
  const mediaLibrary = {
    async generateVideoPoster(filePath, opts) {
      calls.push({ filePath, opts });
      return { ok: true, output: "/tmp/cached.png", mtime: 1234 };
    },
  };
  const result = await generateVideoPoster("/clip.mp4", {
    platform: "linux",
    mediaLibrary,
    size: 256,
    timeoutMs: 9000,
  });
  assert.deepEqual(result, { ok: true, output: "/tmp/cached.png", mtime: 1234 });
  assert.deepEqual(calls, [{ filePath: "/clip.mp4", opts: { size: 256, timeoutMs: 9000 } }]);

  const failed = await generateVideoPoster("/clip.mp4", {
    platform: "linux",
    mediaLibrary: {
      async generateVideoPoster() {
        throw new Error("sidecar crashed");
      },
    },
  });
  assert.deepEqual(failed, { ok: false, code: "sidecar_unavailable", message: "sidecar crashed" });
});
