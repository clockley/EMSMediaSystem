import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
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

test("the worker can only request approved media operations in the host staging directory", async t => {
  const client = new MediaLibraryRpcClient();
  const request = t.mock.method(client, "callRaw", async method =>
    method === "hash.file" ? "9555e8555c62dcfd" : true);
  const root = () => "/profile/staging";
  assert.equal(await client.handleWorkerRequest("hashMediaFile", { filePath: "/media.mp4" }, root), "9555e8555c62dcfd");
  assert.deepEqual(request.mock.calls[0].arguments.slice(0, 2), ["hash.file", [{ filePath: "/media.mp4" }]]);
  const snapshotIds = ["9555e8555c62dcfd"];
  await client.handleWorkerRequest("deleteStagedSnapshots", { stagingDir: "/elsewhere", snapshotIds }, root);
  assert.deepEqual(request.mock.calls[1].arguments.slice(0, 2), [
    "staging.delete", [{ stagingDir: root(), snapshotIds, removeProbes: false }],
  ]);
  for (const action of ["staging.register", "staging.reconcile", "staging.projectPaths", "staging.maintain", "staging.releaseUnsaved"]) {
    await client.handleWorkerRequest(action, { stagingDir: "/elsewhere" }, root);
    assert.deepEqual(request.mock.calls.at(-1).arguments.slice(0, 2), [action, [{ stagingDir: root() }]]);
  }
  assert.throws(() => client.handleWorkerRequest("staging.unknown", {}, root), /Unknown worker host request/);
  assert.throws(() => client.handleWorkerRequest("close", {}, root), /Unknown worker host request/);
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

function recordingChild(frames) {
  return {
    stdin: {
      write(data, done) {
        frames.push(JSON.parse(data));
        queueMicrotask(done);
        return true;
      },
    },
    kill() {},
  };
}

test("relink progress and cancellation stay with their request on a shared media service", async t => {
  const client = new MediaLibraryRpcClient();
  t.after(() => client.close());
  const frames = [];
  client.child = recordingChild(frames);
  const input = { searchRoot: "/media", missingItems: [{ index: 0, name: "clip.mp4" }] };
  const controller = new AbortController();
  const first = [], second = [];
  const cancelled = client.findRelinkMatches(input, {
    signal: controller.signal, onProgress: p => first.push(p.scannedFiles),
  });
  const other = client.findRelinkMatches({ ...input, searchRoot: "/other" }, {
    onProgress: p => second.push(p.scannedFiles),
  });
  await new Promise(setImmediate);
  const a = frames.find(frame => frame.params[0].searchRoot === "/media");
  const b = frames.find(frame => frame.params[0].searchRoot === "/other");
  assert.equal(a.method, "media.relink");
  const send = message => client.handleData(JSON.stringify(message) + "\n");
  const progress = (id, scannedFiles) => send({ method: "media.relink.progress", params: { id, scannedFiles } });
  progress(a.id, 100);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.deepEqual(frames[2], { jsonrpc: "2.0", method: "$/cancelRequest", params: { id: a.id } });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  progress(a.id, 200);
  send({ id: a.id, result: "late" });
  progress(b.id, 75);
  send({ id: b.id, result: "ok" });
  assert.equal(await other, "ok");
  assert.deepEqual(first, [100]);
  assert.deepEqual(second, [75]);
  assert.equal(client.pending.size, 0);
  await assert.rejects(client.findRelinkMatches(input, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(frames.length, 3);
});

test("cancelling relink during startup leaves the shared library initialization running", async t => {
  const client = new MediaLibraryRpcClient({ app: { getPath: () => "/profile" } });
  t.after(() => client.close());
  const frames = [];
  client.child = recordingChild(frames);
  const controller = new AbortController();
  const request = client.findRelinkMatches({
    searchRoot: "/media", missingItems: [{ index: 0, name: "clip.mp4" }],
  }, { signal: controller.signal });
  const snapshot = client.snapshot();
  await new Promise(setImmediate);
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  client.handleData(JSON.stringify({ id: frames[0].id, result: { revision: 7 } }) + "\n");
  assert.deepEqual(await snapshot, { revision: 7 });
  assert.deepEqual(frames.map(frame => frame.method), ["library.ready"]);
});

test("a relink timeout cancels only that scan on the shared service", async t => {
  const client = new MediaLibraryRpcClient();
  t.after(() => client.close());
  const frames = [];
  client.child = recordingChild(frames);
  const request = client.requestSession.bind(client);
  t.mock.method(client, "requestSession", (session, method, params, timeout, options) =>
    request(session, method, params, method === "media.relink" ? 5 : timeout, options));
  const pending = client.request("watch.ready", [], 1000);
  await assert.rejects(client.findRelinkMatches({ searchRoot: "/tmp", missingItems: [] }), /timed out/);
  const [watch, scan, cancel] = frames;
  client.handleData(JSON.stringify({ id: scan.id, result: "late" }) + "\n");
  client.handleData(JSON.stringify({ id: watch.id, result: "ready" }) + "\n");
  assert.equal(await pending, "ready");
  assert.deepEqual(cancel, { jsonrpc: "2.0", method: "$/cancelRequest", params: { id: scan.id } });
  assert.equal(client.pending.size, 0);
});
