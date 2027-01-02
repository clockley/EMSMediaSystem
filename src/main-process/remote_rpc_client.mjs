/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { spawn as nodeSpawn } from "child_process";
import { existsSync } from "fs";
import path from "path";

/*
 * Bidirectional newline-delimited JSON-RPC 2.0 client for the mobile remote
 * sidecar. Unlike the request-only Bible/Songs clients, the sidecar also sends
 * requests (a phone asked to select something) and notifications (a device
 * wants to pair). Stdout carries protocol messages only; stderr is diagnostics.
 */

export const CALL_TIMEOUT_MS = 15000;
export const STOP_GRACE_MS = 7000;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_INBOUND_REQUESTS = 16;
const MAX_PENDING_WRITE_BYTES = 4 * 1024 * 1024;

export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL = -32603;
export const RPC_BUSY = -32000;
export const RPC_REJECTED = -32001;
export const RPC_METHOD_NOT_FOUND = -32601;

const REMOTE_RPC_BINARIES = Object.freeze({
  linux: Object.freeze({ x64: "remote-rpc-linux-x64", arm64: "remote-rpc-linux-arm64" }),
  win32: Object.freeze({ x64: "remote-rpc-win32-x64.exe", arm64: "remote-rpc-win32-arm64.exe" }),
});

export function platformBinaryName(platform = process.platform, arch = process.arch) {
  const binaries = REMOTE_RPC_BINARIES[platform];
  if (!binaries) throw new Error(`Unsupported remote sidecar platform: ${platform}`);
  const name = binaries[arch];
  if (!name) throw new Error(`Unsupported remote sidecar architecture: ${platform}/${arch}`);
  return name;
}

/** Error carrying a JSON-RPC code and optional data, for handlers to throw. */
export class RemoteRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "RemoteRpcError";
    this.code = code;
    this.data = data;
  }
}

function invokeListener(label, run) {
  const report = error => console.error(`[remote-rpc] ${label} failed:`, error);
  try {
    Promise.resolve(run()).catch(report);
  } catch (error) {
    report(error);
  }
}

export class RemoteRpcClient {
  constructor({ app, devRoot, spawn = nodeSpawn, onDiagnostic = null }) {
    this.app = app;
    this.devRoot = devRoot;
    this.spawn = spawn;
    this.onDiagnostic = onDiagnostic;
    this.session = null;
    this.closed = false;
    this.nextId = 1;
    this.requestHandlers = new Map();
    this.notificationHandlers = new Map();
    this.exitListeners = new Set();
  }

  resourcesRoot() {
    return this.app?.isPackaged ? process.resourcesPath : this.devRoot;
  }

  binaryPath() {
    return path.join(this.resourcesRoot(), "bin", platformBinaryName());
  }

  get running() {
    const child = this.session?.child;
    return Boolean(child && !this.session.ended && !this.session.expected && child.exitCode === null && child.signalCode == null && !child.killed);
  }

  /** Handle a request from the sidecar. The handler's result is the response. */
  setRequestHandler(method, handler) {
    this.requestHandlers.set(method, handler);
  }

  /** Handle a one-way notification from the sidecar. */
  setNotificationHandler(method, handler) {
    this.notificationHandlers.set(method, handler);
  }

  /** Called when RPC ends. The exited promise settles after the child closes. */
  onExit(listener) {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  start() {
    if (this.closed) throw new Error("Remote sidecar closed");
    if (this.running) return this.session;
    if (this.session) throw new Error("Remote sidecar is stopping");
    const binaryPath = this.binaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error(`Remote sidecar not found: ${binaryPath}`);
    }
    const child = this.spawn(binaryPath, [], {
      env: { ...process.env, EMS_REMOTE_PROFILE_DIR: this.app?.getPath?.("userData") || "" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const session = { child, buffer: "", bufferedBytes: 0, pending: new Map(), inbound: 0, expected: false, ended: false };
    this.session = session;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.handleStdout(session, chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const message = String(chunk || "").trim();
      if (!message) return;
      if (this.onDiagnostic) invokeListener("diagnostic handler", () => this.onDiagnostic(message));
      else console.error(`[remote-rpc] ${message}`);
    });
    const fail = (error) => this.failSession(session, error);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.on("error", fail);
    session.exited = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        if (this.session === session) this.session = null;
        this.endSession(session, new Error(`Remote sidecar exited with ${signal ? `signal ${signal}` : `code ${code}`}`), { code, signal });
        resolve();
      });
    });
    return session;
  }

  endSession(session, error, exit = { code: null, signal: null }) {
    if (session.ended) return;
    session.ended = true;
    session.buffer = "";
    for (const [id, pending] of session.pending) {
      clearTimeout(pending.timer);
      session.pending.delete(id);
      pending.reject(error);
    }
    for (const listener of [...this.exitListeners]) {
      invokeListener("exit listener", () =>
        listener({ ...exit, expected: session.expected, error, exited: session.exited }));
    }
  }

  failSession(session, error) {
    if (session.ended) return;
    this.endSession(session, error);
    const { child } = session;
    if (child.exitCode === null && child.signalCode == null) child.kill("SIGKILL");
  }

  handleStdout(session, chunk) {
    if (session.ended) return;
    let offset = 0;
    while (offset < chunk.length && !session.ended) {
      const newline = chunk.indexOf("\n", offset);
      const part = chunk.slice(offset, newline < 0 ? chunk.length : newline);
      session.bufferedBytes += Buffer.byteLength(part, "utf8");
      if (session.bufferedBytes > MAX_LINE_BYTES) {
        this.failSession(session, new Error("Remote sidecar sent an oversized message"));
        return;
      }
      session.buffer += part;
      if (newline < 0) return;
      const line = session.buffer.trim();
      session.buffer = "";
      session.bufferedBytes = 0;
      if (line) this.handleLine(session, line);
      offset = newline + 1;
    }
  }

  handleLine(session, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      console.error("[remote-rpc] Ignored a malformed message");
      return;
    }
    if (!message || message.jsonrpc !== "2.0") return;
    if (typeof message.method === "string") {
      if (session.expected) return;
      const isRequest = message.id !== undefined && message.id !== null;
      if (isRequest) void this.serveRequest(session, message);
      else this.serveNotification(message);
      return;
    }
    const pending = session.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    session.pending.delete(message.id);
    if (message.error) {
      pending.reject(new RemoteRpcError(message.error.code, message.error.message || "Remote RPC error", message.error.data));
    } else {
      pending.resolve(message.result);
    }
  }

  serveNotification(message) {
    const handler = this.notificationHandlers.get(message.method);
    if (!handler) return;
    invokeListener(`${message.method} handler`, () => handler(message.params ?? {}));
  }

  async serveRequest(session, message) {
    const respond = (payload) => this.write(session, { jsonrpc: "2.0", id: message.id, ...payload });
    const handler = this.requestHandlers.get(message.method);
    if (!handler) {
      respond({ error: { code: RPC_METHOD_NOT_FOUND, message: "method not found" } });
      return;
    }
    if (session.inbound >= MAX_INBOUND_REQUESTS) {
      respond({ error: { code: RPC_BUSY, message: "too many concurrent requests" } });
      return;
    }
    session.inbound += 1;
    try {
      const result = await handler(message.params ?? {});
      respond({ result: result === undefined ? {} : result });
    } catch (error) {
      if (error instanceof RemoteRpcError) {
        respond({ error: { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) } });
      } else {
        console.error(`[remote-rpc] ${message.method} handler failed:`, error);
        respond({ error: { code: RPC_INTERNAL, message: "internal error" } });
      }
    } finally {
      session.inbound -= 1;
    }
  }

  write(session, payload) {
    const { child } = session;
    if (session.ended || !child.stdin.writable) return false;
    if (child.stdin.writableLength > MAX_PENDING_WRITE_BYTES) {
      this.failSession(session, new Error("Remote sidecar is not reading its input"));
      return false;
    }
    let frame;
    try {
      frame = JSON.stringify(payload);
    } catch {
      return false;
    }
    try {
      child.stdin.write(`${frame}\n`, "utf8", (error) => {
        if (error) this.failSession(session, error);
      });
      return true;
    } catch (error) {
      this.failSession(session, error);
      return false;
    }
  }

  /** Start the sidecar if needed and call a method. */
  async call(method, params = {}, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
    if (this.closed) throw new Error("Remote sidecar closed");
    const session = this.running ? this.session : this.start();
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`Remote RPC timed out: ${method}`));
      }, timeoutMs);
      session.pending.set(id, { resolve, reject, timer });
      const ok = this.write(session, { jsonrpc: "2.0", id, method, params });
      if (!ok && session.pending.delete(id)) {
        clearTimeout(timer);
        reject(new Error("Remote sidecar is not accepting input"));
      }
    });
  }

  /** One-way message; silently dropped when the sidecar is not running. */
  notify(method, params = {}) {
    if (!this.running) return false;
    return this.write(this.session, { jsonrpc: "2.0", method, params });
  }

  /**
   * Gracefully stop the current sidecar process: closing stdin tells it to
   * release its pairing session, then it is killed if it overstays.
   */
  stop({ graceMs = STOP_GRACE_MS } = {}) {
    const session = this.session;
    if (!session) return Promise.resolve();
    if (session.stopping) return session.stopping;
    session.expected = true;
    const { child } = session;
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode == null) child.kill("SIGKILL");
    }, graceMs);
    session.stopping = session.exited.finally(() => clearTimeout(timer));
    if (!session.ended) {
      try {
        child.stdin.end();
      } catch (error) {
        this.failSession(session, error);
      }
    }
    return session.stopping;
  }

  /** Permanently shut down; further calls fail. Safe during app quit. */
  close() {
    if (this.closed) return this.closing;
    this.closed = true;
    const session = this.session;
    this.closing = this.stop();
    if (session) this.endSession(session, new Error("Remote sidecar stopped"));
    return this.closing;
  }
}
