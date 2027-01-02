import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import { MediaLibraryRpcClient } from "../src/main-process/media-library-rpc-client.mjs";
import { MediaWatcher } from "../src/main-process/media-watcher.mjs";

function harness(t) {
  const children = [];
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false, killCalls: 0, frames: [],
      autoReady: true, autoSet: true,
      kill() { this.killed = true; this.killCalls++; this.emit("close", null, "SIGTERM"); },
    });
    child.stdin.on("data", chunk => {
      const frame = JSON.parse(chunk.toString());
      child.frames.push(frame);
      if ((frame.method === "watch.ready" && child.autoReady) ||
          (frame.method === "watch.set" && child.autoSet) || frame.method === "watch.clear") {
        queueMicrotask(() => reply(child, frame.id, { watchedDirectories: 1 }));
      }
    });
    queueMicrotask(() => child.emit("spawn"));
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, "error", () => {});
  const events = [];
  const client = new MediaLibraryRpcClient();
  client.binaryPath = () => process.execPath;
  const watcher = new MediaWatcher({ client, sendToRenderer: (...args) => events.push(args) });
  t.after(() => {
    watcher.closeAll();
    client.close();
    for (const child of children) {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    }
  });
  return { watcher, client, children, events };
}

function reply(child, id, result) {
  child.stdout.write(`${JSON.stringify({ id, result })}\n`);
}

const items = [{ queueItemId: "queue-1", originalPath: "/tmp/media.mp4", pinnedSizeBytes: 1.9 }];

test("notifications in flight during relink cannot change a cue's new source", async t => {
  const { watcher, children, events } = harness(t);
  await watcher.sync(items);
  const child = children[0];
  child.autoSet = false;
  const replacement = { ...items[0], originalPath: "/tmp/replacement.mp4" };
  const syncing = watcher.sync([replacement]);
  await new Promise(setImmediate);
  const notify = item => child.stdout.write(`${JSON.stringify({
    method: "watch.changed", params: { ...item, status: "stabilizing" },
  })}\n`);
  notify(items[0]);
  assert.equal(events.length, 0);
  assert.equal(watcher.itemsByQueueId.get("queue-1").pending, false);
  reply(child, child.frames.at(-1).id, { watchedDirectories: 1 });
  await syncing;
  notify(replacement);
  assert.equal(events.length, 1);
  assert.equal(watcher.itemsByQueueId.get("queue-1").pending, true);
});

for (const transport of ["stdin", "stdout", "stderr", "child"]) {
  test(`watcher retires all pending calls on ${transport} error and isolates stale events`, async t => {
    const { client, children } = harness(t);
    await client.watchReady();
    const old = children[0];
    const error = Object.assign(new Error("broken transport"), { code: "EPIPE" });
    const calls = [client.request("first", [], 1000), client.request("second", [], 1000)];
    const rejected = Promise.all(calls.map(call => assert.rejects(call, candidate => candidate === error)));
    const source = transport === "child" ? old : old[transport];
    assert.doesNotThrow(() => source.emit("error", error));
    await rejected;
    assert.equal(client.pending.size, 0);
    assert.equal(old.killCalls, 1);
    await client.watchReady();
    const fresh = client.request("fresh", [], 1000);
    const id = client.nextId - 1;
    assert.doesNotThrow(() => source.emit("error", error));
    old.emit("close", 1, null);
    reply(old, id, "stale");
    assert.equal(client.child, children[1]);
    assert.equal(client.pending.size, 1);
    reply(children[1], id, "fresh");
    assert.equal(await fresh, "fresh");
  });
}

for (const mode of ["callback", "throw"]) {
  test(`watcher retires on write ${mode}, including a late failure after timeout`, async t => {
    const { client, children } = harness(t);
    await client.watchReady();
    const child = children[0];
    const error = new Error("write failed");
    let callback;
    t.mock.method(child.stdin, "write", (_frame, done) => {
      if (mode === "throw") throw error;
      callback = done;
      return true;
    });
    if (mode === "callback") {
      await assert.rejects(client.request("expired", [], 1), /timed out|timeout/);
      const pending = client.request("pending", [], 1000);
      const rejected = assert.rejects(pending, candidate => candidate === error);
      callback(error);
      await rejected;
    } else {
      await assert.rejects(client.request("failing", [], 1000), candidate => candidate === error);
    }
    assert.equal(client.child, null);
    assert.equal(client.pending.size, 0);
    assert.equal(child.killCalls, 1);
  });
}

test("watcher handles a real asynchronous Writable EPIPE without an uncaught error", async t => {
  const { client, children } = harness(t);
  await client.watchReady();
  const error = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
  const pending = client.request("pending", [], 1000);
  const rejected = assert.rejects(pending, candidate => candidate === error);
  children[0].stdin.destroy(error);
  await rejected;
  assert.equal(client.child, null);
  assert.equal(client.pending.size, 0);
});

test("watcher drains split final replies and notifications after exit, rejecting only at close", async t => {
  const { watcher, client, children, events } = harness(t);
  await watcher.sync(items);
  const child = children[0];
  const final = client.request("final", [], 1000);
  const id = client.nextId - 1;
  const missing = client.request("missing", [], 1000);
  const rejected = assert.rejects(missing, /exited with code 0/);
  child.stdout.write(`{"id":${id},"result":"`);
  child.exitCode = 0;
  child.emit("exit", 0, null);
  await client.ensureStarted();
  assert.equal(children.length, 1);
  await assert.rejects(client.request("too-late", [], 1000), /not running/);
  child.stdout.write('complete"}\n');
  child.stdout.write(`${JSON.stringify({ method: "watch.changed", params: {
    originalPath: items[0].originalPath, queueItemIds: ["queue-1"], status: "missing",
  } })}\n`);
  assert.equal(await final, "complete");
  assert.equal(events.length, 1);
  child.emit("close", 0, null);
  await rejected;
  assert.equal(client.child, null);
  assert.equal(child.killCalls, 0);
});

test("replacement startup replays normalized watches before concurrent hash calls", async t => {
  const { watcher, client, children } = harness(t);
  await watcher.sync(items);
  const original = children[0].frames.find(frame => frame.method === "watch.set").params;
  children[0].exitCode = 1;
  children[0].emit("close", 1, null);
  const hashes = [client.hashFile("/tmp/one"), client.hashFile("/tmp/two")];
  await new Promise((resolve) => setTimeout(resolve, 10));
  const child = children[1];
  assert.equal(children.length, 2);
  assert.deepEqual(child.frames.map(frame => frame.method), ["watch.ready", "watch.set", "hash.file", "hash.file"]);
  assert.deepEqual(child.frames[1].params, original);
  assert.equal(original[0].items[0].pinnedSizeBytes, 1);
  for (const frame of child.frames.filter(frame => frame.method === "hash.file")) reply(child, frame.id, "0123456789abcdef");
  assert.deepEqual(await Promise.all(hashes), ["0123456789abcdef", "0123456789abcdef"]);
  assert.equal(client.pending.size, 0);
});

for (const [startup, open] of [
  ["start()", client => client.start()],
  ["ensureSession()", client => client.ensureSession()],
  ["startup without replay", client => client.ensureStarted({ replayWatches: false })],
]) {
  test(`saved watches replay once after ${startup}`, async t => {
    const { watcher, client, children } = harness(t);
    await watcher.sync(items);
    const original = children[0].frames.find(frame => frame.method === "watch.set").params;
    children[0].emit("close", 1, null);

    await open(client);
    assert.deepEqual(children[1].frames, []);
    await Promise.all([client.ensureStarted(), client.ensureStarted()]);
    await client.ensureStarted();

    assert.equal(children.length, 2);
    assert.deepEqual(children[1].frames.map(frame => frame.method), ["watch.ready", "watch.set"]);
    assert.deepEqual(children[1].frames[1].params, original);
  });
}

test("a replay request during startup waits for watch.set even when the first caller skipped replay", async t => {
  const { watcher, client, children } = harness(t);
  await watcher.sync(items);
  children[0].emit("close", 1, null);
  const opening = client.ensureStarted({ replayWatches: false });
  const child = children[1];
  child.autoSet = false;
  let ready = false;
  const replay = client.ensureStarted().then(() => { ready = true; });
  await opening;
  await new Promise(setImmediate);
  assert.deepEqual(child.frames.map(frame => frame.method), ["watch.ready", "watch.set"]);
  assert.equal(ready, false);
  reply(child, child.frames[1].id, { watchedDirectories: 1 });
  await replay;
  assert.equal(ready, true);
});

test("a direct start before the old child's close needs its own watch registration", async t => {
  const { watcher, client, children } = harness(t);
  await watcher.sync(items);
  children[0].exitCode = 1;
  await client.start();
  children[0].emit("close", 1, null);
  await client.ensureStarted();
  assert.deepEqual(children[1].frames.map(frame => frame.method), ["watch.ready", "watch.set"]);
});

test("a fresh watch list during startup supersedes the old list for concurrent callers", async t => {
  const { watcher, client, children } = harness(t);
  await watcher.sync(items);
  children[0].emit("close", 1, null);
  const replacement = [{ queueItemId: "queue-2", originalPath: "/tmp/new.mp4" }];
  await Promise.all([client.setWatches(replacement), client.ensureStarted()]);
  await client.ensureStarted();
  assert.deepEqual(children[1].frames.map(frame => frame.method), ["watch.ready", "watch.set"]);
  assert.deepEqual(children[1].frames[1].params[0].items, replacement);
});

test("failed replay rejects startup and retains watches for the next replacement", async t => {
  const { watcher, client, children } = harness(t);
  await watcher.sync(items);
  children[0].exitCode = 1;
  children[0].emit("close", 1, null);
  const starting = client.watchReady();
  children[1].autoSet = false;
  const rejected = assert.rejects(starting, /replay failed/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const frame = children[1].frames.find(frame => frame.method === "watch.set");
  children[1].stdout.write(`${JSON.stringify({ id: frame.id, error: { message: "replay failed" } })}\n`);
  await rejected;
  assert.equal(children[1].killCalls, 1);
  await client.watchReady();
  assert.deepEqual(children[2].frames.map(frame => frame.method), ["watch.ready", "watch.set"]);
});

test("clearing watches while stopped prevents stale replay", async t => {
  const { watcher, client, children } = harness(t);
  await watcher.sync(items);
  children[0].exitCode = 1;
  children[0].emit("close", 1, null);
  await watcher.sync([]);
  await client.watchReady();
  assert.deepEqual(children[1].frames.map(frame => frame.method), ["watch.ready"]);
});

test("shutdown invalidates queued sync and prevents late sync/hash/startup", async t => {
  const { watcher, client, children } = harness(t);
  const queued = watcher.sync(items);
  watcher.closeAll();
  assert.equal((await queued).superseded, true);
  assert.equal(watcher.watchedItemCount(), 0);
  await assert.rejects(watcher.sync(items), /closed/);
  client.close();
  await assert.rejects(client.hashFile("/tmp/one"), /closed/);
  await assert.rejects(client.start(), /closed/);
  assert.equal(children.length, 0);
});

test("client shutdown settles startup and does not allow its continuation to restart", async t => {
  const { watcher, client, children } = harness(t);
  const starting = client.watchReady();
  children[0].autoReady = false;
  const rejected = assert.rejects(starting, /stopped|closed/);
  watcher.closeAll();
  client.close();
  await rejected;
  await assert.rejects(client.watchReady(), /closed/);
  assert.equal(children.length, 1);
  assert.equal(client.pending.size, 0);
  assert.equal(children[0].killCalls, 1);
});

test("client shutdown during setWatches startup leaves no saved replay state", async t => {
  const { watcher, client, children } = harness(t);
  const setting = client.setWatches(items);
  children[0].autoReady = false;
  const rejected = assert.rejects(setting, /stopped|closed/);
  watcher.closeAll();
  client.close();
  await rejected;
  assert.equal(client.watchParams, null);
  assert.equal(children.length, 1);
});

test("shared client closeAll clears watches without closing the library process", async t => {
  const { watcher, client, children } = harness(t);
  await watcher.sync(items);
  watcher.closeAll();
  await new Promise(setImmediate);
  assert.equal(client.closed, false);
  assert.equal(children[0].killed, false);
  assert.equal(client.watchParams, null);
});

test("library-first restart restores queue watches before servicing a snapshot", async t => {
  const { watcher, client, children } = harness(t);
  client.thumbnailCachePath = () => ".";
  client.databasePath = () => "unused";
  await watcher.sync(items);
  children[0].emit("close", 1, null);
  const snapshot = client.snapshot();
  await new Promise(setImmediate);
  const child = children[1];
  assert.deepEqual(child.frames.map(f => f.method), ["watch.ready", "watch.set", "library.ready"]);
  reply(child, child.frames.at(-1).id, { sources: [] });
  assert.deepEqual(await snapshot, { sources: [] });
});

test("closing a shared watcher invalidates a set still waiting for watch.ready", async t => {
  const { watcher, client, children } = harness(t);
  await client.ensureStarted();
  const child = children[0];
  child.autoReady = false;
  const sync = watcher.sync(items);
  await new Promise(setImmediate);
  watcher.closeAll();
  reply(child, child.frames[0].id, { ok: true });
  await sync;
  assert.equal(client.watchParams, null);
  assert.deepEqual(child.frames.map(f => f.method), ["watch.ready", "watch.clear"]);
});
