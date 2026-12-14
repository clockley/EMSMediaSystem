import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { SongsRpcClient } from "../src/main-process/songs_rpc_client.mjs";
import { MediaLibraryRpcClient, mediaLibraryBinaryName } from "../src/main-process/media-library-rpc-client.mjs";

test("media library sidecar names are platform-specific", () => {
  assert.equal(mediaLibraryBinaryName("linux", "x64"), "media-library-rpc-linux-x64");
  assert.equal(mediaLibraryBinaryName("win32", "x64"), "media-library-rpc-win32-x64.exe");
  assert.throws(() => mediaLibraryBinaryName("darwin", "x64"), /Unsupported/);
});

for (const Client of [SongsRpcClient, MediaLibraryRpcClient]) {
  test(`${Client.name} preserves multibyte characters split across stdout chunks`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), "ems-rpc-chunks-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null,
    });
    const spawn = t.mock.method(childProcess, "spawn", () => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
    const client = new Client({ app: { getPath: () => root }, devRoot: root });
    client.binaryPath = () => process.execPath;
    await client.ensureStarted();
    const reply = client.request("test", [], 1000);
    const title = "Música 🎵";
    const frame = Buffer.from(JSON.stringify({ id: 1, result: title }) + "\n");
    for (const byte of frame) child.stdout.write(Buffer.of(byte));
    assert.equal(await reply, title);
  });
}

test("overlapping library requests share initialization and discard a stopped child's ready reply", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "ems-rpc-ready-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = new MediaLibraryRpcClient({ app: { getPath: () => root }, devRoot: root });
  client.child = { exitCode: null };
  const gate = Promise.withResolvers();
  let calls = 0;
  client.request = () => { calls++; return gate.promise; };
  const first = client.ready(), second = client.ready();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  client.reset(new Error("stopped"));
  gate.resolve({ sources: [] });
  await Promise.all([assert.rejects(first, /stopped/), assert.rejects(second, /stopped/)]);
  assert.equal(client.initialized, false);
});

test("library close settles startup and pending requests and blocks late IPC", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "ems-library-close-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const children = [];
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false,
      kill() { this.killed = true; this.emit("close", null, "SIGTERM"); },
    });
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const client = new MediaLibraryRpcClient({ app: { getPath: () => root }, devRoot: root });
  client.binaryPath = () => process.execPath;
  t.after(() => client.close());
  const snapshot = client.snapshot();
  const ready = client.ready();
  const rejected = assert.rejects(ready, /closed|stopped/);
  const pending = client.request("pending", [], 1000);
  const pendingRejected = assert.rejects(pending, /closed/);
  client.close();
  await Promise.all([rejected, pendingRejected]);
  assert.equal(await snapshot, null);
  assert.equal(await client.snapshot(), null);
  children[0].emit("spawn");
  await assert.rejects(client.query({}), /closed/);
  await assert.rejects(client.ready(), /closed/);
  await assert.rejects(client.start(), /closed/);
  await assert.rejects(client.request("late", []), /closed/);
  assert.equal(children.length, 1);
  assert.equal(children[0].killed, true);
  assert.equal(client.pending.size, 0);
});

test("library close between spawn resolution and ready continuation does not initialize", async t => {
  const client = new MediaLibraryRpcClient({});
  let requests = 0;
  client.child = { killed: false, exitCode: null, signalCode: null, kill() { this.killed = true; } };
  client.request = () => { requests++; return Promise.resolve({}); };
  const ready = client.ready();
  client.close();
  await assert.rejects(ready, /closed/);
  assert.equal(requests, 0);
  assert.equal(client.initialized, false);
});

test("snapshot returns library data and propagates sidecar failures", async () => {
  const client = new MediaLibraryRpcClient({});
  client.initialized = true;
  client.child = { stdin: { write() {} } };
  const snapshot = client.snapshot();
  await new Promise(setImmediate);
  client.handleData(JSON.stringify({ id: 1, result: { sources: [] } }) + "\n");
  assert.deepEqual(await snapshot, { sources: [] });

  const failed = client.snapshot();
  await new Promise(setImmediate);
  client.reset(new Error("unexpected exit"));
  await assert.rejects(failed, /unexpected exit/);
});

test("shutdown cancels a snapshot awaiting its RPC reply", async () => {
  const client = new MediaLibraryRpcClient({});
  client.initialized = true;
  const sent = Promise.withResolvers();
  client.child = { stdin: { write: sent.resolve }, kill() {} };
  const snapshot = client.snapshot();
  assert.equal(JSON.parse(await sent.promise).method, "library.snapshot");
  client.close();
  assert.equal(await snapshot, null);
  assert.equal(client.pending.size, 0);
});
