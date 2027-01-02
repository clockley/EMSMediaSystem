import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { SongsRpcClient } from "../src/main-process/songs_rpc_client.mjs";
import { MediaLibraryRpcClient } from "../src/main-process/media-library-rpc-client.mjs";
import { AtemRpcClient } from "../src/main-process/atem_rpc_client.mjs";
import { WebBibleRpcClient } from "../src/main-process/web_bible_rpc_client.mjs";

function makeChild() {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    killed: false,
    killCalls: 0,
    writeError: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      this.killCalls += 1;
      this.killed = true;
      this.emit("close", null, "SIGTERM");
      return true;
    },
  });
  child.stdin = new Writable({
    write(_chunk, _encoding, callback) {
      setImmediate(() => callback(child.writeError));
    },
  });
  return child;
}

async function setup(t, Client, { autoSpawn = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "ems-rpc-lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const children = [];
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const child = makeChild();
    children.push(child);
    if (autoSpawn) queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  const notifications = [];
  const client = new Client({
    app: { getPath: () => root }, devRoot: root,
    onInstalledImportFinished: () => notifications.push("songs"),
    notify: (...args) => notifications.push(args),
    onNotification: (...args) => notifications.push(args),
  });
  client.binaryPath = client.scriptPath = () => process.execPath;
  t.after(() => {
    const child = client.child;
    if (child) child.emit("close", 0, null);
    for (const session of children) {
      session.stdin.destroy();
      session.stdout.destroy();
      session.stderr.destroy();
    }
  });
  return { client, children, notifications, spawn };
}

test("starting a synchronous RPC client twice preserves its session and pending reply", async t => {
  const { client, children } = await setup(t, WebBibleRpcClient);
  const session = client.start();
  const reply = client.request("first", [], 1000);
  assert.equal(client.start(), session);
  assert.equal(children.length, 1);
  assert.equal(client.pending.size, 1);
  children[0].stdout.write('{"id":1,"result":"ok"}\n');
  assert.equal(await reply, "ok");
});

for (const Client of [SongsRpcClient, MediaLibraryRpcClient]) {
  test(`${Client.name} shares a direct start with other callers until spawn`, async t => {
    const { client, children } = await setup(t, Client, { autoSpawn: false });
    const opening = client.start();
    assert.equal(client.start(), opening);
    const ready = client.ensureStarted();
    const session = client.ensureSession();
    const failure = new Error("spawn failed");
    const rejected = Promise.all([opening, ready, session].map(p =>
      assert.rejects(p, error => error === failure)));
    await new Promise(setImmediate);
    assert.equal(children.length, 1);
    children[0].emit("error", failure);
    await rejected;
    assert.equal(client.session, null);
  });
}

test("RPC frames wait for write completion and drain while responses remain concurrent", async t => {
  const { client, children } = await setup(t, SongsRpcClient);
  await client.ensureStarted();
  const child = children[0];
  const writes = [];
  t.mock.method(child.stdin, "write", (data, done) => {
    assert.ok(data.endsWith("\n"));
    writes.push({ frame: JSON.parse(data), done });
    return writes.length > 2;
  });
  const first = client.request("first", ["x".repeat(128 * 1024)], 1000);
  const second = client.request("second", [], 1000);
  const third = client.request("third", [], 1000);
  const session = client.session;
  assert.equal(await client.start(), session);
  assert.equal(children.length, 1);
  assert.equal(client.pending.size, 3);
  assert.equal(writes.length, 1);
  writes[0].done();
  assert.equal(writes.length, 1);
  child.stdin.emit("drain");
  assert.equal(writes.length, 2);
  child.stdin.emit("drain");
  assert.equal(writes.length, 2);
  writes[1].done();
  assert.deepEqual(writes.map(w => w.frame.method), ["first", "second", "third"]);
  writes[2].done();
  for (const { frame } of writes.reverse()) {
    child.stdout.write(JSON.stringify({ id: frame.id, result: frame.method }) + "\n");
  }
  assert.deepEqual(await Promise.all([first, second, third]), ["first", "second", "third"]);
});

test("blocked RPC writes drop expired requests and serialize cancellation of sent requests", async t => {
  const { client, children } = await setup(t, MediaLibraryRpcClient);
  await client.ensureStarted();
  const { stdin } = children[0];
  const writes = [];
  t.mock.method(stdin, "write", (data, done) => {
    writes.push({ frame: JSON.parse(data), done });
    return false;
  });
  const sent = new AbortController();
  const queued = new AbortController();
  const request = (method, signal) => client.requestSession(client.session, method, [], 1000, { signal });
  const first = request("sent", sent.signal);
  const second = request("queued", queued.signal);
  queued.abort();
  sent.abort();
  await Promise.all([first, second].map(call => assert.rejects(call, { name: "AbortError" })));
  await assert.rejects(client.request("expired", [], 1), /timed out/);
  assert.equal(writes.length, 1);
  writes[0].done();
  stdin.emit("drain");
  assert.deepEqual(writes[1].frame, {
    jsonrpc: "2.0", method: "$/cancelRequest", params: { id: writes[0].frame.id },
  });
  const last = client.request("last", [], 1000);
  client.stop();
  await assert.rejects(last, /stopped/);
  assert.equal(stdin.listenerCount("drain"), 0);
  writes[1].done();
  stdin.emit("drain");
  assert.equal(writes.length, 2);
});

for (const Client of [SongsRpcClient, MediaLibraryRpcClient, AtemRpcClient]) {
  test(`${Client.name} rejects every pending call on a stream-only stdin error`, async t => {
    const { client, children } = await setup(t, Client);
    await client.ensureStarted();
    const error = Object.assign(new Error("stdin failed"), { code: "EPIPE" });
    const replies = [client.request("first", [], 1000), client.request("second", [], 1000)];
    const rejected = Promise.all(replies.map(reply => assert.rejects(reply, candidate => candidate === error)));
    assert.doesNotThrow(() => children[0].stdin.emit("error", error));
    await rejected;
    assert.equal(client.child, null);
    assert.equal(client.pending.size, 0);
    assert.equal(children[0].killCalls, 1);
  });

  test(`${Client.name} handles asynchronous EPIPE and isolates retired session events`, async t => {
    const { client, children } = await setup(t, Client);
    await client.ensureStarted();
    const oldChild = children[0];
    const error = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    const first = client.request("first", [], 1000);
    const second = client.request("second", [], 1000);
    const rejected = Promise.all([
      assert.rejects(first, candidate => candidate === error),
      assert.rejects(second, candidate => candidate === error),
    ]);
    oldChild.writeError = error;
    await rejected;
    // Writable emits error separately, after invoking the failing write callbacks.
    await new Promise(setImmediate);
    assert.equal(client.child, null);
    assert.equal(client.pending.size, 0);
    assert.equal(oldChild.killCalls, 1);
    await client.ensureStarted();
    const newChild = children[1];
    if (Client === MediaLibraryRpcClient) client.initialized = true;
    const reply = client.request("new-session", [], 1000);
    const id = client.nextId - 1;
    assert.doesNotThrow(() => oldChild.stdin.emit("error", error));
    oldChild.emit("error", error);
    oldChild.emit("exit", 1, null);
    oldChild.stdout.write(`${JSON.stringify({ id, result: "stale" })}\n`);
    oldChild.emit("close", 1, null);
    assert.equal(client.child, newChild);
    assert.equal(oldChild.killCalls, 1);
    assert.equal(newChild.killCalls, 0);
    assert.equal(client.pending.size, 1);
    if (Client === MediaLibraryRpcClient) assert.equal(client.initialized, true);
    newChild.stdout.write(`${JSON.stringify({ id, result: "fresh" })}\n`);
    assert.equal(await reply, "fresh");
  });

  test(`${Client.name} drains stdout after exit and rejects only unresolved calls at close`, async t => {
    const { client, children, notifications, spawn } = await setup(t, Client);
    await client.ensureStarted();
    const child = children[0];
    const reply = client.request("reply", [], 1000);
    const missing = client.request("missing", [], 1000);
    const rejected = assert.rejects(missing, Client === AtemRpcClient ? /exited with code 0/ : /final stderr detail/);
    child.stdout.write('{"id":1,"result":"');
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await client.ensureStarted();
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(client.child, child);
    assert.equal(client.pending.size, 2);
    await assert.rejects(client.request("too-late", [], 1000), /not running/);
    child.stdout.write('last reply"}\n');
    const method = Client === SongsRpcClient ? "songs.installedImportFinished"
      : Client === MediaLibraryRpcClient ? "media-library.changed" : "atem.changed";
    child.stdout.write(`${JSON.stringify({ method, params: { revision: 2 } })}\n`);
    assert.equal(await reply, "last reply");
    assert.equal(notifications.length, 1);
    child.stderr.write("final stderr detail");
    child.emit("close", 0, null);
    await rejected;
    assert.equal(client.child, null);
    assert.equal(client.pending.size, 0);
    assert.equal(child.killCalls, 0);
    if (Client === MediaLibraryRpcClient) assert.equal(client.initialized, false);
  });

  test(`${Client.name} rejects startup on stdin error and ignores a late spawn`, async t => {
    const { client, children } = await setup(t, Client, { autoSpawn: false });
    const starting = client.ensureStarted();
    const error = Object.assign(new Error("startup pipe failure"), { code: "EPIPE" });
    const rejected = assert.rejects(starting, candidate => candidate === error);
    children[0].stdin.emit("error", error);
    children[0].emit("spawn");
    await rejected;
    assert.equal(client.child, null);
    assert.equal(client.startPromise, null);
    assert.equal(children[0].killCalls, 1);
  });

  test(`${Client.name} rejects startup when close precedes spawn`, async t => {
    const { client, children } = await setup(t, Client, { autoSpawn: false });
    const starting = client.ensureStarted();
    const rejected = assert.rejects(starting, /stopped during startup/);
    children[0].emit("close", 1, null);
    await rejected;
    assert.equal(client.child, null);
    assert.equal(client.startPromise, null);
  });

  for (const transport of ["stdout", "stderr", "child"]) {
    test(`${Client.name} retires a live child on ${transport} error`, async t => {
      const { client, children } = await setup(t, Client);
      await client.ensureStarted();
      const child = children[0];
      if (Client === MediaLibraryRpcClient) client.initialized = true;
      child.stdout.write('{"id":');
      const error = new Error(`${transport} failed`);
      const replies = [client.request("first", [], 1000), client.request("second", [], 1000)];
      const rejected = Promise.all(replies.map(reply => assert.rejects(reply, candidate => candidate === error)));
      const source = transport === "child" ? child : child[transport];
      assert.doesNotThrow(() => source.emit("error", error));
      await rejected;
      assert.equal(child.killCalls, 1);
      assert.equal(client.child, null);
      assert.equal(client.pending.size, 0);
      assert.equal(client.buffer, "");
      if (Client === MediaLibraryRpcClient) assert.equal(client.initialized, false);
      await client.ensureStarted();
      assert.doesNotThrow(() => source.emit("error", error));
      assert.equal(client.child, children[1]);
      assert.equal(children[1].killCalls, 0);
    });
  }

  for (const mode of ["callback", "throw"]) {
    test(`${Client.name} retires on write ${mode} without a stream error`, async t => {
      const { client, children } = await setup(t, Client);
      await client.ensureStarted();
      const child = children[0];
      const error = new Error("write failed without error event");
      const pending = client.request("pending", [], 1000);
      const rejected = assert.rejects(pending, candidate => candidate === error);
      // Allow the first write to finish, leaving its reply outstanding.
      await new Promise(setImmediate);
      let callback;
      t.mock.method(child.stdin, "write", (_frame, done) => {
        if (mode === "throw") throw error;
        callback = done;
        return true;
      });
      const failing = client.request("failing", [], 1000);
      const failure = assert.rejects(failing, candidate => candidate === error);
      if (mode === "callback") callback(error);
      await Promise.all([rejected, failure]);
      assert.equal(child.killCalls, 1);
      assert.equal(client.pending.size, 0);
      await client.ensureStarted();
      const fresh = client.request("fresh", [], 1000);
      const id = client.nextId - 1;
      if (mode === "callback") callback(error);
      child.stdout.write(`${JSON.stringify({ id, result: "stale" })}\n`);
      assert.equal(client.child, children[1]);
      assert.equal(client.pending.size, 1);
      assert.equal(children[1].killCalls, 0);
      children[1].stdout.write(`${JSON.stringify({ id, result: "fresh" })}\n`);
      assert.equal(await fresh, "fresh");
    });
  }

  test(`${Client.name} retires on a late write failure even after request timeout`, async t => {
    const { client, children } = await setup(t, Client);
    await client.ensureStarted();
    const child = children[0];
    let callback;
    t.mock.method(child.stdin, "write", (_frame, done) => { callback = done; return true; });
    await assert.rejects(client.request("timeout", [], 1), /timed out|timeout/);
    callback(new Error("late transport failure"));
    assert.equal(client.child, null);
    assert.equal(child.killCalls, 1);
  });

  test(`${Client.name} preserves replacement startup when the failed startup settles`, async t => {
    const { client, children, spawn } = await setup(t, Client, { autoSpawn: false });
    const first = client.ensureStarted();
    const error = new Error("startup transport failed");
    const rejected = assert.rejects(first, candidate => candidate === error);
    children[0].stdout.emit("error", error);
    const second = client.ensureStarted();
    const opening = client.startPromise;
    await rejected;
    assert.equal(client.startPromise, opening);
    const shared = client.ensureStarted();
    assert.equal(spawn.mock.callCount(), 2);
    children[1].emit("spawn");
    await Promise.all([second, shared]);
    assert.equal(client.child, children[1]);
  });
}

for (const Client of [SongsRpcClient, MediaLibraryRpcClient, AtemRpcClient]) {
  test(`${Client.name} does not retain a failed serialization or disturb other RPCs`, async t => {
    const { client, children } = await setup(t, Client);
    await client.ensureStarted();
    const good = client.request("good", [], 1000);
    const id = client.nextId - 1;
    await assert.rejects(client.request("bad", { n: 1n }, 1000), TypeError);
    children[0].stdout.write(`${JSON.stringify({ id, result: "ok" })}\n`);
    assert.equal(await good, "ok");
    assert.equal(client.pending.size, 0);
    assert.equal(children[0].killCalls, 0);
  });
}

for (const Client of [SongsRpcClient, AtemRpcClient]) {
  test(`${Client.name} never writes an old call to a replacement process`, async t => {
    const { client, children } = await setup(t, Client);
    await client.ensureStarted();
    const oldCall = client.call("old", {}, { timeoutMs: 100 });
    children[0].emit("close", 1);
    const newSession = client.ensureStarted();
    const write = t.mock.method(children[1].stdin, "write");
    await assert.rejects(oldCall, /restarted|stopped/);
    await newSession;
    assert.equal(client.pending.size, 0);
    assert.equal(write.mock.callCount(), 0);
  });
}

test("ATEM stop settles a stalled spawn before another start", { timeout: 1000 }, async t => {
  const { client, children } = await setup(t, AtemRpcClient, { autoSpawn: false });
  const opening = client.call("first");
  children[0].kill = () => true; // Process close can arrive well after stop.
  client.stop();
  const fresh = client.ensureStarted();
  await assert.rejects(opening, /stopped/);
  children[0].emit("spawn");
  children[1].emit("spawn");
  await fresh;
  assert.equal(client.child, children[1]);
});

test("Songs shutdown closes stdin, rejects pending calls and prevents restarts", { timeout: 1000 }, async t => {
  const { client, children } = await setup(t, SongsRpcClient);
  await client.ensureStarted();
  const pending = client.request("search", []);
  const closing = client.close();
  assert.equal(client.close(), closing);
  assert.equal(children[0].stdin.writableEnded, true);
  await assert.rejects(pending, /closed/);
  await assert.rejects(client.call("new"), /closed/);
  children[0].emit("close", 0);
  await closing;
  assert.equal(children[0].killCalls, 0);
  assert.equal(children.length, 1);
  assert.equal(client.pending.size, 0);
});

test("a throwing or rejecting notification handler cannot strand the next response", async t => {
  const { client, children } = await setup(t, SongsRpcClient);
  await client.ensureStarted();
  for (const fn of [() => { throw Error("renderer gone"); }, async () => { throw Error("async failure"); }]) {
    client.onInstalledImportFinished = fn;
    const request = client.request("songs.ready", [], 1000);
    children[0].stdout.write(JSON.stringify({ method: "songs.installedImportFinished" }) + "\n" +
      JSON.stringify({ id: client.nextId - 1, result: true }) + "\n");
    assert.equal(await request, true);
  }
});

test("requests waiting for provider initialization stay with the original sidecar", async t => {
  const { client, children } = await setup(t, WebBibleRpcClient);
  const seeds = [];
  client.onSessionStart = () => {
    const seed = Promise.withResolvers();
    seeds.push(seed);
    return seed.promise;
  };
  const previous = [client.call("old"), client.call("waiting")];
  const rejected = Promise.all(previous.map(call => assert.rejects(call, /stopped|restarted/)));
  await new Promise(setImmediate);
  client.stop();
  const replacement = client.call("new");
  const write = t.mock.method(children[1].stdin, "write");
  seeds[0].resolve();
  await new Promise(setImmediate);
  assert.equal(write.mock.callCount(), 0);
  await rejected;
  seeds[1].resolve();
  await new Promise(setImmediate);
  assert.equal(write.mock.callCount(), 1);
  const frame = JSON.parse(write.mock.calls[0].arguments[0]);
  assert.equal(frame.method, "new");
  children[1].stdout.write(JSON.stringify({ id: frame.id, result: true }) + "\n");
  assert.equal(await replacement, true);
});

test("failed provider initialization retires the process before another request", async t => {
  const { client, children } = await setup(t, WebBibleRpcClient);
  let starts = 0;
  client.onSessionStart = async () => { if (++starts === 1) throw new Error("seed failure"); };
  await assert.rejects(client.call("first"), /seed failure/);
  assert.equal(children[0].killCalls, 1);
  const session = await client.ensureSession();
  assert.equal(starts, 2);
  assert.equal(session.child, children[1]);
});
