/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

// One lookup can fetch metadata and solve multiple 30-second ALTCHA challenges.
const DEFAULT_RPC_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 4096;

export class StdioRpcClient {
  constructor({
    app,
    devRoot,
    binaryName,
    label,
    profileVariable = null,
    args = [],
    onSessionStart = null,
    defaultTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    maxRequestBytes = DEFAULT_MAX_REQUEST_BYTES,
    arrayParamsOnly = true,
    waitForSpawn = false,
    logStderr = false,
    captureStderr = false,
    stderrTag = null,
    redactParseErrors = true,
    onNotification = null,
    closedErrorFactory = null,
  } = {}) {
    this.app = app;
    this.devRoot = devRoot;
    this.binaryName = binaryName;
    this.label = label;
    this.profileVariable = profileVariable;
    this.args = args;
    this.onSessionStart = typeof onSessionStart === "function" ? onSessionStart : null;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.maxRequestBytes = maxRequestBytes;
    this.arrayParamsOnly = arrayParamsOnly;
    this.waitForSpawn = waitForSpawn;
    this.logStderr = logStderr;
    this.captureStderr = captureStderr;
    this.stderrTag = stderrTag || `[${label}]`;
    this.redactParseErrors = redactParseErrors;
    this.onNotification = typeof onNotification === "function" ? onNotification : null;
    this.closedErrorFactory = typeof closedErrorFactory === "function" ? closedErrorFactory : null;

    this.session = null;
    this.startPromise = null;
    this.closed = false;
    this.closing = null;
    this.nextId = 1;
    this._emptyPending = new Map();
  }

  get child() {
    return this.session?.child ?? null;
  }

  set child(value) {
    if (!value) {
      this.session = null;
      return;
    }
    this.session = {
      child: value,
      buffer: "",
      pending: new Map(),
      writeQueue: new Map(),
      writing: false,
      onDrain: null,
      stderr: "",
      startup: null,
      retired: false,
    };
  }

  get pending() {
    return this.session ? this.session.pending : this._emptyPending;
  }

  get buffer() {
    return this.session?.buffer ?? "";
  }

  closedError() {
    return this.closedErrorFactory
      ? this.closedErrorFactory()
      : new Error(`${this.label} sidecar closed`);
  }

  resourcesRoot() {
    return this.app?.isPackaged ? process.resourcesPath : this.devRoot;
  }

  binaryPath() {
    return path.join(this.resourcesRoot(), "bin", this.binaryName());
  }

  isAvailable() {
    try {
      return existsSync(this.binaryPath());
    } catch {
      return false;
    }
  }

  getSpawnSpec() {
    const binaryPath = this.binaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error(`${this.label} sidecar not found: ${binaryPath}`);
    }
    const env = this.profileVariable
      ? { ...process.env, [this.profileVariable]: this.app?.getPath?.("userData") || "" }
      : undefined;
    return { command: binaryPath, args: this.args, env, cwd: undefined };
  }

  isSessionAlive(session) {
    const child = session?.child;
    return Boolean(
      session &&
      !session.retired &&
      child &&
      !child.killed &&
      child.exitCode == null &&
      child.signalCode == null &&
      !child.stdin?.destroyed &&
      !child.stdin?.writableEnded &&
      child.stdin?.writable !== false,
    );
  }

  async ensureStarted() {
    if (this.closed) throw this.closedError();
    if (this.startPromise) return this.startPromise;
    if (this.child && !this.child.killed) return this.session.startup?.promise;
    let opening;
    try {
      opening = Promise.resolve(this.start());
    } catch (err) {
      throw err;
    }
    this.startPromise = opening;
    try {
      await opening;
    } finally {
      if (this.startPromise === opening) this.startPromise = null;
    }
  }

  async ensureSession({ skipSeed = false } = {}) {
    const started = this.start();
    const session = this.waitForSpawn ? await started : started;
    // Both initialization and its waiters belong to a particular child.
    // A stop rejects them even if the provider is still doing external I/O.
    if (this.onSessionStart && !session.seed) {
      const seed = session.seed = Promise.withResolvers();
      seed.promise.catch(() => {}); // skipSeed callers need not await initialization.
      Promise.resolve().then(() => {
        if (this.session !== session || session.retired) throw this.closedError();
        return this.onSessionStart((m, p) => this.request(session, m, p));
      }).then(seed.resolve, error => this.retireSession(session, error));
    }
    if (!skipSeed && session.seed) await session.seed.promise;
    if (this.closed) throw this.closedError();
    if (this.session !== session || !this.isSessionAlive(session)) {
      throw new Error(`${this.label} sidecar restarted`);
    }
    return session;
  }

  call(method, params = [], options = {}) {
    if (this.waitForSpawn) {
      return (async () => {
        const ready = this.ensureStarted();
        const session = this.session;
        await ready;
        if (this.closed) throw this.closedError();
        if (!session || this.session !== session) throw new Error(`${this.label} sidecar restarted`);
        return this.request(session, method, params, options?.timeoutMs);
      })();
    }
    if (!this.closed && !this.onSessionStart) {
      let session = this.session;
      if (!this.isSessionAlive(session)) {
        try {
          session = this.start();
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return this.request(session, method, params, options?.timeoutMs);
    }
    return this.ensureSession(options).then((session) =>
      this.request(session, method, params, options?.timeoutMs),
    );
  }

  start() {
    if (this.closed) {
      const err = this.closedError();
      return this.waitForSpawn ? Promise.reject(err) : (() => { throw err; })();
    }

    // A direct start can overlap another caller's spawn or pending writes.
    // Reuse the child and its queue until the session stops accepting work.
    const current = this.session;
    if (this.isSessionAlive(current)) {
      if (!this.waitForSpawn) return current;
      return current.startup?.promise ?? Promise.resolve(current);
    }

    let spec;
    try {
      spec = this.getSpawnSpec();
    } catch (err) {
      return this.waitForSpawn ? Promise.reject(err) : (() => { throw err; })();
    }

    const spawnOpts = {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(spec.env ? { env: spec.env } : {}),
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
    };
    const child = spawn(spec.command, spec.args || [], spawnOpts);
    this.child = child;
    const session = this.session;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (!session.retired) {
        this.handleStdout(session, chunk);
      }
    });

    if (this.logStderr || this.captureStderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        const text = String(chunk || "");
        if (this.captureStderr) {
          session.stderr = `${session.stderr}${text}`.slice(-MAX_STDERR_BYTES);
        }
        if (this.logStderr) {
          const trimmed = text.trim();
          if (trimmed) console.error(`${this.stderrTag} ${trimmed}`);
        }
      });
    } else {
      // Diagnostics may contain credential fragments. Never forward raw output.
      child.stderr.resume();
    }

    const fail = (err) => {
      this.retireSession(session, err);
    };
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.on("error", (err) => this.retireSession(session, err));
    // Node can deliver the last stdout data after the process exit event.
    child.once("close", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code}`;
      const captured = this.captureStderr ? session.stderr.trim() : "";
      const exitError = new Error(captured || `${this.label} sidecar exited with ${detail}`);
      const startupError = new Error(`${this.label} sidecar stopped during startup`);
      this.retireSession(session, exitError, { kill: false, startupError });
    });

    if (!this.waitForSpawn) {
      return session;
    }

    const startup = session.startup = Promise.withResolvers();
    child.once("spawn", () => {
      session.startup = null;
      if (this.session === session && !session.retired) {
        startup.resolve(session);
      } else {
        startup.reject(new Error(`${this.label} sidecar stopped during startup`));
      }
    });
    return startup.promise;
  }

  handleData(chunk) {
    if (this.session && !this.session.retired) {
      this.handleStdout(this.session, chunk);
    }
  }

  handleStdout(session, chunk) {
    if (!session || session.retired) return;
    session.buffer += chunk;
    let newlineIndex = session.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = session.buffer.slice(0, newlineIndex).trim();
      session.buffer = session.buffer.slice(newlineIndex + 1);
      if (line) this.handleMessage(session, line);
      newlineIndex = session.buffer.indexOf("\n");
    }
  }

  handleNotification(method, params) {
    return this.onNotification?.(method, params);
  }

  handleMessage(session, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (err) {
      if (this.redactParseErrors) {
        // JSON parser errors can include fragments of credentials or Scripture.
        console.error(`${this.stderrTag} Failed to parse response`);
      } else {
        console.error(`${this.stderrTag} Failed to parse response:`, err, line);
      }
      return;
    }

    if (typeof message?.method === "string" && message.id == null) {
      if (session !== this.session) return;
      // A closed renderer or rejected listener must not interrupt the next frame.
      const report = () => console.error(`${this.stderrTag} Notification handler failed`);
      try {
        Promise.resolve(this.handleNotification(message.method, message.params)).catch(report);
      } catch {
        report();
      }
      return;
    }

    const key = String(message?.id);
    const pending = session.pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    session.pending.delete(key);
    if (message.error) {
      const error = new Error(message.error.message || `${this.label} RPC error`);
      error.code = message.error.code;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
  }

  // Serialize frames within a child, while allowing replies to arrive in any
  // order. A backpressured write needs both its callback and the drain event.
  flushWrites(session) {
    if (session.writing || session.onDrain || !session.writeQueue.size ||
        !this.isSessionAlive(session)) return;
    const [key, payload] = session.writeQueue.entries().next().value;
    session.writeQueue.delete(key);
    session.writing = true;
    const { stdin } = session.child;
    try {
      const accepted = stdin.write(`${payload}\n`, error => {
        if (error) return this.retireSession(session, error);
        session.writing = false;
        this.flushWrites(session);
      });
      if (accepted === false && !session.retired) {
        session.onDrain = () => {
          session.onDrain = null;
          this.flushWrites(session);
        };
        stdin.once("drain", session.onDrain);
      }
    } catch (error) {
      this.retireSession(session, error);
    }
  }

  request(sessionOrMethod, ...rest) {
    if (typeof sessionOrMethod === "string") {
      return this.requestSession(this.session, sessionOrMethod, rest[0], rest[1]);
    }
    return this.requestSession(sessionOrMethod, rest[0], rest[1], rest[2]);
  }

  requestSession(session, method, params = [], timeoutMs = this.defaultTimeoutMs,
    { signal, onProgress, cancelOnTimeout = false } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) {
      return Promise.reject(this.closedError());
    }
    if (!session) {
      return Promise.reject(new Error(`${this.label} sidecar unavailable`));
    }
    if (!this.isSessionAlive(session)) {
      return Promise.reject(new Error(`${this.label} sidecar is not running`));
    }

    const wireParams = this.arrayParamsOnly
      ? (Array.isArray(params) ? params : [])
      : params;
    const id = this.nextId++;
    let payload;
    try {
      payload = JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: wireParams,
      });
    } catch (err) {
      return Promise.reject(err);
    }

    if (this.maxRequestBytes && Buffer.byteLength(payload) > this.maxRequestBytes) {
      return Promise.reject(
        Object.assign(new Error(`${this.label} request too large`), { code: -32600 }),
      );
    }

    const key = String(id);
    let onAbort;
    const result = new Promise((resolve, reject) => {
      const cancel = (reason, notify) => {
        if (!session.pending.delete(key)) return;
        clearTimeout(timer);
        reject(reason);
        // An unsent request needs no cancellation frame.
        if (session.writeQueue.delete(key) || !notify) return;
        const frame = { jsonrpc: "2.0", method: "$/cancelRequest", params: { id } };
        session.writeQueue.set(key, JSON.stringify(frame));
        this.flushWrites(session);
      };
      const timer = setTimeout(() => {
        cancel(new Error(`${this.label} RPC timed out: ${method}`), cancelOnTimeout);
      }, timeoutMs);
      session.pending.set(key, { resolve, reject, timer, onProgress });
      if (signal) {
        onAbort = () => cancel(signal.reason, true);
        signal.addEventListener("abort", onAbort, { once: true });
      }
      session.writeQueue.set(key, payload);
      this.flushWrites(session);
    });
    return signal ? result.finally(() => signal.removeEventListener("abort", onAbort)) : result;
  }

  onSessionRetired(_session, _err) {}

  rejectSession(session, err, { startupError = err } = {}) {
    if (!session) return;
    session.writeQueue.clear();
    if (session.onDrain) {
      session.child.stdin.removeListener("drain", session.onDrain);
      session.onDrain = null;
    }
    session.seed?.reject(err);
    if (session.startup) {
      const { reject } = session.startup;
      session.startup = null;
      reject(startupError);
    }
    if (this.session === session) {
      this.session = null;
      this.startPromise = null;
    }
    session.buffer = "";
    for (const [key, pending] of session.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      session.pending.delete(key);
    }
  }

  retireSession(session, err, { kill = true, startupError = err } = {}) {
    if (!session || session.retired) return;
    session.retired = true;
    const isCurrent = this.session === session;
    this.rejectSession(session, err, { startupError });
    if (isCurrent) {
      this.onSessionRetired(session, err);
    }
    const child = session.child;
    if (kill && child && !child.killed && child.exitCode == null && child.signalCode == null) {
      try {
        child.kill();
      } catch (killError) {
        console.error(`Failed to stop ${this.label} sidecar:`, killError);
      }
    }
  }

  stop() {
    const session = this.session;
    if (!session) return;
    this.retireSession(session, new Error(`${this.label} sidecar stopped`));
  }

  close() {
    this.closed = true;
    const session = this.session;
    if (session) {
      this.retireSession(session, this.closedError());
    }
  }

  closeGracefully(timeoutMs = 2000) {
    if (this.closing) return this.closing;
    this.closed = true;
    const session = this.session;
    if (!session) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    const err = this.closedError();
    const child = session.child;
    // Reject pending/startup immediately without killing yet so EOF can flush cleanly.
    session.retired = true;
    this.rejectSession(session, err);
    this.onSessionRetired(session, err);

    this.closing = new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        child.removeListener?.("close", done);
        resolve();
      };
      const timer = setTimeout(() => {
        if (!child.killed && child.exitCode == null && child.signalCode == null) {
          try { child.kill(); } catch {}
        }
        done();
      }, timeoutMs);
      child.once("close", done);
      try {
        child.stdin.end();
      } catch {
        if (!child.killed && child.exitCode == null && child.signalCode == null) {
          try { child.kill(); } catch {}
        }
        done();
      }
    });
    return this.closing;
  }
}
