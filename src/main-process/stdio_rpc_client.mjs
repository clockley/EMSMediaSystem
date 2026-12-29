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
const RPC_TIMEOUT_MS = 120_000;
const MAX_REQUEST_BYTES = 64 * 1024;

export class StdioRpcClient {
  constructor({ app, devRoot, binaryName, label, profileVariable, args = [], onSessionStart = null }) {
    this.app = app;
    this.devRoot = devRoot;
    this.binaryName = binaryName;
    this.label = label;
    this.profileVariable = profileVariable;
    this.args = args;
    this.onSessionStart = typeof onSessionStart === "function" ? onSessionStart : null;
    this.session = null;
    this.seedPromise = null;
    this.closed = false;
    this.nextId = 1;
  }

  get child() {
    return this.session?.child ?? null;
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

  isSessionAlive(session) {
    const child = session?.child;
    return Boolean(
      session &&
      child &&
      !child.killed &&
      child.exitCode === null &&
      child.signalCode == null &&
      child.stdin?.writable,
    );
  }

  async ensureSession({ skipSeed = false } = {}) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.closed) throw new Error(`${this.label} sidecar closed`);
      if (this.isSessionAlive(this.session)) {
        if (!skipSeed && this.seedPromise) await this.seedPromise;
        if (this.closed) throw new Error(`${this.label} sidecar closed`);
        if (this.isSessionAlive(this.session)) return this.session;
        continue;
      }
      const session = this.start();
      if (this.onSessionStart) {
        const seedTask = Promise.resolve()
          .then(() => this.onSessionStart((m, p) => this.request(session, m, p)))
          .finally(() => {
            if (this.seedPromise === seedTask) this.seedPromise = null;
          });
        this.seedPromise = seedTask;
        if (!skipSeed) {
          await seedTask;
          if (this.closed) throw new Error(`${this.label} sidecar closed`);
          if (this.session !== session || !this.isSessionAlive(session)) continue;
        } else {
          seedTask.catch(() => {});
        }
      }
      return session;
    }
    throw new Error(`${this.label} sidecar closed`);
  }

  async call(method, params = [], options = {}) {
    const session = await this.ensureSession(options);
    return this.request(session, method, params);
  }

  start() {
    const binaryPath = this.binaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error(`${this.label} sidecar not found: ${binaryPath}`);
    }
    const child = spawn(binaryPath, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, [this.profileVariable]: this.app?.getPath?.("userData") || "" },
    });
    const session = { child, buffer: "", pending: new Map() };
    this.session = session;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.handleStdout(session, chunk);
    });
    // Diagnostics may contain credential fragments. Never forward raw output.
    child.stderr.resume();
    const fail = (err) => {
      this.rejectSession(session, err);
      if (child.exitCode === null && child.signalCode == null && !child.killed) child.kill();
    };
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.on("error", (err) => this.rejectSession(session, err));
    child.once("close", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code}`;
      this.rejectSession(session, new Error(`${this.label} sidecar exited with ${detail}`));
    });
    return session;
  }

  handleStdout(session, chunk) {
    session.buffer += chunk;
    let newlineIndex = session.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = session.buffer.slice(0, newlineIndex).trim();
      session.buffer = session.buffer.slice(newlineIndex + 1);
      if (line) this.handleMessage(session, line);
      newlineIndex = session.buffer.indexOf("\n");
    }
  }

  handleMessage(session, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // JSON parser errors can include fragments of credentials or Scripture.
      console.error(`[${this.label}] Failed to parse response`);
      return;
    }

    const pending = session.pending.get(message?.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    session.pending.delete(message.id);
    if (message.error) {
      const error = new Error(message.error.message || `${this.label} RPC error`);
      error.code = message.error.code;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
  }

  request(session, method, params = []) {
    if (!this.isSessionAlive(session)) {
      return Promise.reject(new Error(`${this.label} sidecar unavailable`));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: Array.isArray(params) ? params : [],
    });
    if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
      return Promise.reject(Object.assign(new Error(`${this.label} request too large`), { code: -32600 }));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`${this.label} RPC timed out: ${method}`));
      }, RPC_TIMEOUT_MS);
      session.pending.set(id, { resolve, reject, timer });
      const onWrite = (err) => {
        if (!err) return;
        clearTimeout(timer);
        session.pending.delete(id);
        reject(err);
      };
      try {
        session.child.stdin.write(`${payload}\n`, "utf8", onWrite);
      } catch (err) {
        onWrite(err);
      }
    });
  }

  rejectSession(session, err) {
    if (this.session === session) {
      this.session = null;
      this.seedPromise = null;
    }
    for (const [id, pending] of session.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      session.pending.delete(id);
    }
  }

  stop() {
    const session = this.session;
    if (!session) return;
    this.rejectSession(session, new Error(`${this.label} sidecar stopped`));
    if (!session.child.killed) session.child.kill();
  }

  close() {
    this.closed = true;
    this.stop();
  }
}
