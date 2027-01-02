import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  RPC_BUSY,
  STOP_GRACE_MS,
  RPC_METHOD_NOT_FOUND,
  RemoteRpcClient,
  RemoteRpcError,
  platformBinaryName,
} from "../src/main-process/remote_rpc_client.mjs";

function harness(t, { exitOnStdinEnd = true } = {}) {
  const children = [];
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false,
      kill() {
        if (this.killed) return;
        this.killed = true;
        this.signalCode = "SIGTERM";
        queueMicrotask(() => this.emit("close", null, "SIGTERM"));
      },
    });
    if (exitOnStdinEnd) {
      child.stdin.on("finish", () => {
        child.exitCode = 0;
        queueMicrotask(() => child.emit("close", 0, null));
      });
    }
    // Capture what the client writes.
    child.written = [];
    let buffer = "";
    child.stdin.on("data", (chunk) => {
      buffer += chunk.toString();
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        child.written.push(JSON.parse(buffer.slice(0, i)));
        buffer = buffer.slice(i + 1);
      }
    });
    children.push(child);
    return child;
  };
  const client = new RemoteRpcClient({ app: {}, devRoot: "/tmp", spawn, onDiagnostic: () => {} });
  client.binaryPath = () => process.execPath;
  t.after(() => client.close());
  return { client, children };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const emit = (child, message) => child.stdout.write(`${JSON.stringify(message)}\n`);

test("binary names cover the shipped platforms", () => {
  assert.equal(platformBinaryName("linux", "x64"), "remote-rpc-linux-x64");
  assert.equal(platformBinaryName("win32", "x64"), "remote-rpc-win32-x64.exe");
  assert.throws(() => platformBinaryName("darwin", "arm64"), /Unsupported/);
});

test("calls are correlated by id and errors keep their code and data", async (t) => {
  const { client, children } = harness(t);
  const ok = client.call("remote.listDevices");
  await tick();
  const child = children[0];
  assert.deepEqual(child.written[0], { jsonrpc: "2.0", id: 1, method: "remote.listDevices", params: {} });
  emit(child, { jsonrpc: "2.0", id: 1, result: { devices: [] } });
  assert.deepEqual(await ok, { devices: [] });

  const bad = client.call("remote.approveDevice", { deviceId: "x" });
  await tick();
  emit(child, { jsonrpc: "2.0", id: 2, error: { code: -32001, message: "nope", data: { remoteCode: "busy" } } });
  await assert.rejects(bad, (error) => error instanceof RemoteRpcError && error.code === -32001 && error.data.remoteCode === "busy");
});

test("requests from the sidecar are served and errors are sanitized", async (t) => {
  const { client, children } = harness(t);
  client.setRequestHandler("schedule.selectItem", async (params) => ({ echoed: params.itemId }));
  client.setRequestHandler("presentation.displayItem", async () => {
    throw new RemoteRpcError(-32001, "stale", { remoteCode: "stale_schedule" });
  });
  client.setRequestHandler("boom", async () => { throw new Error("/home/user/secret path"); });
  client.start();
  const child = children[0];
  emit(child, { jsonrpc: "2.0", id: 10, method: "schedule.selectItem", params: { itemId: "a" } });
  emit(child, { jsonrpc: "2.0", id: 11, method: "presentation.displayItem", params: {} });
  emit(child, { jsonrpc: "2.0", id: 12, method: "boom", params: {} });
  emit(child, { jsonrpc: "2.0", id: 13, method: "shell.exec", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const byId = Object.fromEntries(child.written.map((m) => [m.id, m]));
  assert.deepEqual(byId[10].result, { echoed: "a" });
  assert.equal(byId[11].error.data.remoteCode, "stale_schedule");
  assert.equal(byId[12].error.message, "internal error");
  assert.ok(!JSON.stringify(byId[12]).includes("secret"));
  assert.equal(byId[13].error.code, RPC_METHOD_NOT_FOUND);
});

test("inbound request concurrency is bounded", async (t) => {
  const { client, children } = harness(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.setRequestHandler("slow", () => gate);
  client.start();
  const child = children[0];
  for (let id = 1; id <= 18; id += 1) emit(child, { jsonrpc: "2.0", id, method: "slow", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(child.written.filter((m) => m.error?.code === RPC_BUSY).length, 2);
  release();
});

test("notifications reach their handler and unknown ones are ignored", async (t) => {
  const { client, children } = harness(t);
  const seen = [];
  client.setNotificationHandler("remote.pairingRequested", (params) => seen.push(params));
  client.start();
  emit(children[0], { jsonrpc: "2.0", method: "remote.pairingRequested", params: { deviceId: "d1" } });
  emit(children[0], { jsonrpc: "2.0", method: "remote.unknown", params: {} });
  await tick();
  assert.deepEqual(seen, [{ deviceId: "d1" }]);
});

test("garbage on stdout is ignored and the connection keeps working", async (t) => {
  const { client, children } = harness(t);
  const call = client.call("remote.ping");
  await tick();
  children[0].stdout.write("not json\n");
  children[0].stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
  assert.deepEqual(await call, { ok: true });
});

test("an unexpected exit rejects pending calls and notifies listeners", async (t) => {
  const { client, children } = harness(t);
  const exits = [];
  client.onExit((event) => exits.push(event));
  const pending = client.call("remote.start");
  await tick();
  children[0].exitCode = 1;
  children[0].emit("close", 1, null);
  await assert.rejects(pending, /exited with code 1/);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, false);
  assert.equal(client.running, false);
  // A later call restarts a fresh process.
  const again = client.call("remote.ping");
  await tick();
  assert.equal(children.length, 2);
  emit(children[1], { jsonrpc: "2.0", id: 2, result: {} });
  await again;
});

test("a call between process exit and stdio close cannot replace the dying session", async (t) => {
  const { client, children } = harness(t);
  const first = client.call("remote.ping");
  const child = children[0];
  child.exitCode = 1;
  const retry = client.call("remote.ping");
  child.emit("close", 1, null);
  await assert.rejects(first, /exited with code 1/);
  await assert.rejects(retry, /stopping/);
  assert.equal(children.length, 1);
  const next = client.call("remote.ping");
  const [request] = children[1].written;
  emit(children[1], { jsonrpc: "2.0", id: request.id, result: {} });
  await next;
});

test("shutdown refuses new calls even while the process is still alive", async (t) => {
  const { client } = harness(t);
  client.start();
  const stopped = client.stop();
  await assert.rejects(client.call("remote.ping"), /stopping/);
  await stopped;
});

test("stop closes stdin gracefully and reports an expected exit", async (t) => {
  const { client, children } = harness(t, { exitOnStdinEnd: true });
  const exits = [];
  client.onExit((event) => exits.push(event));
  client.start();
  await client.stop();
  assert.equal(children[0].killed, false, "graceful exit must not need a kill");
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, true);
});

test("stop kills a sidecar that ignores stdin closing", async (t) => {
  const { client, children } = harness(t, { exitOnStdinEnd: false });
  client.start();
  await client.stop({ graceMs: 20 });
  assert.equal(children[0].killed, true);
});

test("an oversized message from the sidecar ends the session", async (t) => {
  const { client, children } = harness(t);
  const pending = client.call("remote.ping");
  await tick();
  children[0].stdout.write("x".repeat(1024 * 1024 + 10));
  await assert.rejects(pending, /oversized/);
  assert.equal(children[0].killed, true);
});

test("the stdout limit counts UTF-8 bytes in a partial line after a valid message", async (t) => {
  const { client, children } = harness(t);
  const pending = client.call("remote.ping");
  const child = children[0];
  child.stdout.write('{"jsonrpc":"2.0","method":"ignored"}\n' + "é".repeat(512 * 1024));
  assert.equal(child.killed, false);
  child.stdout.write(" ");
  assert.equal(child.killed, true);
  await assert.rejects(pending, /oversized/);
});

test("calls time out and a closed client refuses new work", async (t) => {
  const { client } = harness(t);
  await assert.rejects(client.call("remote.ping", {}, { timeoutMs: 20 }), /timed out/);
  client.close();
  await assert.rejects(client.call("remote.ping"), /closed/);
  assert.equal(client.notify("x"), false);
});

test("close ignores late output and kills a process that ignores stdin EOF", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, children } = harness(t, { exitOnStdinEnd: false });
  const late = t.mock.fn();
  client.setNotificationHandler("late", late);
  client.start();
  let finished = false;
  const closing = client.close().then(() => { finished = true; });
  await Promise.resolve();
  assert.equal(finished, false, "app shutdown must wait for the child");
  emit(children[0], { jsonrpc: "2.0", method: "late" });
  assert.equal(late.mock.callCount(), 0);
  assert.equal(children[0].killed, false);
  t.mock.timers.tick(STOP_GRACE_MS);
  await closing;
  assert.equal(children[0].killed, true);
});

test("a failed pipe retains its child until close, across concurrent shutdown calls", async (t) => {
  const { client, children } = harness(t, { exitOnStdinEnd: false });
  const pending = client.call("remote.ping");
  const child = children[0];
  const kill = t.mock.method(child, "kill", () => true);
  child.stdin.emit("error", new Error("pipe failed"));
  await assert.rejects(pending, /pipe failed/);
  assert.equal(kill.mock.callCount(), 1);
  assert.equal(client.running, false);
  await assert.rejects(client.call("remote.ping"), /stopping/);
  const stopping = client.stop();
  assert.equal(client.close(), stopping);
  let finished = false;
  stopping.then(() => { finished = true; });
  await tick();
  assert.equal(finished, false);
  child.emit("close", null, "SIGKILL");
  await stopping;
  assert.equal(children.length, 1);
});

test("a forced stop ignores late commands and waits for the child to close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, children } = harness(t, { exitOnStdinEnd: false });
  const handler = t.mock.fn();
  client.setRequestHandler("command", handler);
  client.start();
  const child = children[0];
  const kill = t.mock.method(child, "kill", () => true);
  const stopping = client.stop({ graceMs: 10 });
  emit(child, { jsonrpc: "2.0", id: 1, method: "command" });
  assert.equal(handler.mock.callCount(), 0);
  t.mock.timers.tick(10);
  await tick();
  assert.deepEqual(kill.mock.calls[0].arguments, ["SIGKILL"]);
  await assert.rejects(client.call("remote.ping"), /stopping/);
  child.emit("close", null, "SIGKILL");
  await stopping;
  client.start();
  assert.equal(children.length, 2);
  children[1].emit("close", 0, null);
});

test("a synchronous remote write failure rejects all pending calls and permits a clean restart", async t => {
  const { client, children } = harness(t);
  const pending = client.call("first", {}, { timeoutMs: 100 });
  const failure = new Error("pipe closed");
  const rejected = assert.rejects(pending, error => error === failure);
  t.mock.method(children[0].stdin, "write", () => { throw failure; });
  await Promise.all([rejected, assert.rejects(client.call("second"), error => error === failure)]);
  await tick();
  assert.equal(children[0].killed, true);
  const fresh = client.call("fresh");
  emit(children[1], { jsonrpc: "2.0", id: children[1].written[0].id, result: true });
  assert.equal(await fresh, true);
});

test("a serialization error leaves other remote requests running", async t => {
  const { client, children } = harness(t);
  const first = client.call("first");
  const circular = {};
  circular.self = circular;
  await assert.rejects(client.call("bad", circular));
  assert.equal(client.running, true);
  emit(children[0], { jsonrpc: "2.0", id: 1, result: true });
  assert.equal(await first, true);
});

test("remote diagnostics and exit listener errors stay inside their callbacks", async t => {
  const { client, children } = harness(t);
  const report = t.mock.method(console, "error", () => {});
  client.onDiagnostic = () => { throw new Error("diagnostics closed"); };
  client.onExit(async () => { throw new Error("listener closed"); });
  client.start();
  children[0].stderr.write("warning");
  await client.stop();
  await tick();
  assert.equal(report.mock.callCount(), 2);
});
