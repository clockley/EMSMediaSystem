import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  createYouTubeWorkerClient,
  extractYouTubeVideoId,
} from "../src/main-process/youtube-worker-client.mjs";

test("youtube-worker.mjs avoids filesystem and child_process imports", async () => {
  const source = await readFile(
    new URL("../src/main-process/youtube-worker.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /from\s+["'](?:node:)?(?:fs|fs\/promises|child_process)["']/);
  assert.doesNotMatch(source, /import\s*\(\s*["'](?:node:)?(?:fs|fs\/promises|child_process)["']/);
});

test("youtube worker client kills and recycles a hung worker on timeout", async (t) => {
  // The client unrefs its timeout timers, so hold the loop open for the test.
  const keepAlive = setInterval(() => {}, 10);
  t.after(() => clearInterval(keepAlive));
  const workers = [];
  const client = createYouTubeWorkerClient({
    timeouts: { resolveStream: 40 },
    spawnWorker() {
      const worker = Object.assign(new EventEmitter(), {
        kills: 0,
        posts: [],
        postMessage(msg) {
          this.posts.push(msg);
          if (msg.action === "shutdown") {
            queueMicrotask(() => this.emit("exit", 0));
            return;
          }
          // First worker hangs forever; second worker replies promptly.
          if (workers.length === 2) {
            queueMicrotask(() =>
              this.emit("message", {
                id: msg.id,
                result: { type: "progressive", url: "https://video.googlevideo.com/ok.mp4", sessionMode: "browser" },
              }),
            );
          }
        },
        kill() {
          this.kills += 1;
          this.emit("exit", null);
        },
      });
      workers.push(worker);
      return worker;
    },
  });
  t.after(() => client.close({ permanent: true }));

  await assert.rejects(
    client.resolveStream("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    /timed out/i,
  );
  assert.equal(workers.length, 1);
  assert.equal(workers[0].kills, 1);
  assert.equal(client.isRunning(), false);

  const recovered = await client.resolveStream("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(workers.length, 2);
  assert.equal(recovered.url, "https://video.googlevideo.com/ok.mp4");
});

test("youtube worker client caches path n transforms and metadata in main", async (t) => {
  const calls = [];
  const client = createYouTubeWorkerClient({
    spawnWorker() {
      return Object.assign(new EventEmitter(), {
        postMessage(msg) {
          if (msg.action === "shutdown") {
            queueMicrotask(() => this.emit("exit", 0));
            return;
          }
          calls.push(msg.action);
          if (msg.action === "transformPathN") {
            queueMicrotask(() =>
              this.emit("message", {
                id: msg.id,
                result: {
                  redirectURL: "https://rr1.googlevideo.com/videoplayback/n/NEWTOK/seg1.ts",
                  originalN: "OLDTOK",
                  transformedN: "NEWTOK",
                },
              }),
            );
          } else if (msg.action === "getMetadata") {
            queueMicrotask(() =>
              this.emit("message", {
                id: msg.id,
                result: { videoId: "dQw4w9WgXcQ", title: "Test", author: "Author", isLive: false },
              }),
            );
          }
        },
        kill() {
          this.emit("exit", null);
        },
      });
    },
  });
  t.after(() => client.close({ permanent: true }));

  const first = await client.transformPathN("https://rr1.googlevideo.com/videoplayback/n/OLDTOK/seg1.ts");
  const second = await client.transformPathN("https://rr1.googlevideo.com/videoplayback/n/OLDTOK/seg2.ts");
  assert.equal(first, "https://rr1.googlevideo.com/videoplayback/n/NEWTOK/seg1.ts");
  assert.equal(second, "https://rr1.googlevideo.com/videoplayback/n/NEWTOK/seg2.ts");
  assert.deepEqual(calls, ["transformPathN"]);

  const meta1 = await client.getMetadata("https://youtu.be/dQw4w9WgXcQ");
  const meta2 = await client.getMetadata("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.deepEqual(meta1, meta2);
  assert.deepEqual(calls, ["transformPathN", "getMetadata"]);
});

test("youtube-worker.mjs runs in worker_threads and rejects invalid URLs cleanly", async (t) => {
  const workerPath = new URL("../src/main-process/youtube-worker.mjs", import.meta.url);
  const worker = new Worker(workerPath, { env: {} });
  t.after(() => worker.terminate());
  const received = once(worker, "message");
  worker.postMessage({ id: "invalid", action: "getMetadata", payload: { url: "invalid" } });
  const [response] = await received;
  assert.equal(response.id, "invalid");
  assert.match(response.error, /Could not extract/);
  const client = createYouTubeWorkerClient({
    spawnWorker: () => worker,
  });
  t.after(() => client.close({ permanent: true }));

  assert.equal(extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  await assert.rejects(client.getMetadata("https://example.com/not-youtube"), /Could not extract/);
  assert.equal(await client.transformPathN("https://example.com/other"), null);
});

test("player evaluation isolates each call, exposes no Node globals and interrupts runaway code", async () => {
  const { evaluatePlayerScript } = await import("../src/main-process/youtube-worker.mjs");
  const first = await evaluatePlayerScript({ output: `
    globalThis.leftover = 42;
    return { n: [typeof process, typeof require, typeof fetch, typeof parentPort].join(","), extra: 1 };
  ` });
  assert.deepEqual(first, { n: "undefined,undefined,undefined,undefined" });
  assert.deepEqual(await evaluatePlayerScript({ output: "return {sig:typeof leftover};" }), { sig: "undefined" });
  await assert.rejects(evaluatePlayerScript({ output: "while (true) {}" }), { message: "interrupted" });
  assert.deepEqual(await evaluatePlayerScript({ output: 'return {n:"ok"};' }), { n: "ok" });
});

test("path transforms stay on the original HTTPS host and cannot replace other tokens", async t => {
  const client = createYouTubeWorkerClient({
    spawnWorker: () => Object.assign(new EventEmitter(), {
      postMessage({ action, id, payload }) {
        if (action === "shutdown") return this.emit("exit", 0);
        const result = action === "resolveStream"
          ? { type: "progressive", url: "https://other.example/video" }
          : { originalN: "original", transformedN: payload.url.endsWith("unsafe") ? ".." : "safe",
              redirectURL: "https://other.example/" };
        this.emit("message", { id, result });
      },
    }),
  });
  t.after(() => client.close());
  const base = "https://r1.googlevideo.com/video/n/original/";
  assert.equal(await client.transformPathN("https://googlevideo.com.other.example/n/original/"), null);
  assert.equal(await client.transformPathN(base + "unsafe"), null);
  assert.equal(await client.transformPathN(base + "clip?q=1"), "https://r1.googlevideo.com/video/n/safe/clip?q=1");
  await assert.rejects(client.resolveStream("abcdefghijk"), /Invalid YouTube/);
});

test("the interpreter handles youtubei.js's generated token processor", async () => {
  const { Utils } = await import("youtubei.js");
  const { evaluatePlayerScript } = await import("../src/main-process/youtube-worker.mjs");
  const output = `
    const exportedVars = {
      nsigFunction(url, sp, s) {
        return new class { get(key) { return key === sp ? s : url.split("n=").pop(); } };
      }
    };
    ${Utils.getNsigProcessorFn("abc", "signature", "def")}
  `;
  assert.deepEqual(await evaluatePlayerScript({ output }), { n: "abc", sig: "def" });
});
