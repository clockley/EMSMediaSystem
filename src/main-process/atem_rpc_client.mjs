/* Copyright (C) 2026 Christian Lockley — GPL-3.0-or-later */

import { spawn } from "child_process";
import { existsSync } from "fs";
import path from "path";

const RPC_TIMEOUT_MS = 15_000;

export class AtemRpcClient {
  constructor({ app, devRoot, onNotification = () => {} }) {
    this.app = app;
    this.devRoot = devRoot;
    this.onNotification = onNotification;
    this.child = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.startPromise = null;
    this.startup = null;
  }

  scriptPath() {
    const root = this.app?.isPackaged ? process.resourcesPath : this.devRoot;
    return path.join(root, "bin", "atem-rpc.cjs");
  }

  async call(method, params = {}, options = {}) {
    const ready = this.ensureStarted();
    const child = this.child;
    await ready;
    if (this.child !== child) throw new Error("ATEM sidecar restarted");
    return this.request(method, params, options.timeoutMs);
  }

  async ensureStarted() {
    if (this.startPromise) return this.startPromise;
    if (this.child && !this.child.killed) return;
    const opening = this.start();
    this.startPromise = opening;
    try {
      await this.startPromise;
    } finally {
      if (this.startPromise === opening) this.startPromise = null;
    }
  }

  start() {
    const scriptPath = this.scriptPath();
    if (!existsSync(scriptPath)) throw new Error(`ATEM sidecar not found: ${scriptPath}`);

    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;
      this.startup = { child, reject };
      this.buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => this.handleData(child, chunk));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        const message = String(chunk || "").trim();
        if (message) console.error(`[atem-rpc] ${message}`);
      });
      child.once("spawn", () => {
        if (this.startup?.child === child) this.startup = null;
        if (this.child === child) resolve();
        else reject(new Error("ATEM sidecar stopped during startup"));
      });
      const failSession = (error) => {
        reject(error);
        this.retireSession(child, error);
      };
      child.on("error", failSession);
      // Write callbacks do not consume the stream's error event (for example EPIPE).
      child.stdin.on("error", failSession);
      child.stdout.on("error", failSession);
      child.stderr.on("error", failSession);
      // stdout can still deliver replies after exit; close marks the end of stdio.
      child.on("close", (code, signal) => {
        if (this.child !== child) return;
        this.child = null;
        this.buffer = "";
        this.startup = null;
        this.startPromise = null;
        const detail = signal ? `signal ${signal}` : `code ${code}`;
        this.rejectAll(new Error(`ATEM sidecar exited with ${detail}`));
        reject(new Error("ATEM sidecar stopped during startup"));
      });
    });
  }

  handleData(child, chunk) {
    if (this.child !== child) return;
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleMessage(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  handleMessage(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      console.error("[atem-rpc] Invalid JSON response:", error);
      return;
    }
    if (typeof message.method === "string" && message.id === undefined) {
      this.onNotification(message.method, message.params);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) {
      const error = new Error(message.error.message || "ATEM RPC error");
      error.code = message.error.code;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
  }

  request(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    const child = this.child;
    if (!child || child.killed || child.exitCode != null || child.signalCode != null || child.stdin.destroyed || child.stdin.writableEnded) {
      return Promise.reject(new Error("ATEM sidecar is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ATEM RPC timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(frame, (error) => {
          if (error) this.retireSession(child, error);
        });
      } catch (error) {
        this.retireSession(child, error);
      }
    });
  }

  retireSession(child, error) {
    if (this.child !== child) return;
    this.startup?.reject(error);
    this.startup = null;
    this.child = null;
    this.startPromise = null;
    this.buffer = "";
    this.rejectAll(error);
    if (!child.killed && child.exitCode == null && child.signalCode == null) {
      try { child.kill(); } catch (killError) { console.error("Failed to stop ATEM sidecar:", killError); }
    }
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  stop() {
    if (this.child) this.retireSession(this.child, new Error("ATEM sidecar stopped"));
  }
}
