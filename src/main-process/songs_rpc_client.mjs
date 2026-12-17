/*
Copyright (C) 2024 Christian Lockley
*/

import { spawn } from "child_process";
import { existsSync, mkdirSync } from "fs";
import path from "path";

const RPC_TIMEOUT_MS = 120000;

const SONGS_RPC_BINARIES = Object.freeze({
  linux: Object.freeze({
    x64: "songs-rpc-linux-x64",
    arm64: "songs-rpc-linux-arm64",
  }),
  win32: Object.freeze({
    x64: "songs-rpc-win32-x64.exe",
    arm64: "songs-rpc-win32-arm64.exe",
  }),
});

export function platformBinaryName(platform = process.platform, arch = process.arch) {
  const platformBinaries = SONGS_RPC_BINARIES[platform];
  if (!platformBinaries) {
    throw new Error(`Unsupported Songs sidecar platform: ${platform}`);
  }
  const binaryName = platformBinaries[arch];
  if (!binaryName) {
    throw new Error(`Unsupported Songs sidecar architecture: ${platform}/${arch}`);
  }
  return binaryName;
}

export class SongsRpcClient {
  constructor({ app, devRoot, onInstalledImportFinished }) {
    this.app = app;
    this.devRoot = devRoot;
    this.onInstalledImportFinished = onInstalledImportFinished;
    this.child = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.startPromise = null;
    this.startup = null;
    this.closed = false;
    this.closing = null;
  }

  resourcesRoot() {
    return this.app?.isPackaged ? process.resourcesPath : this.devRoot;
  }

  binaryPath() {
    return path.join(this.resourcesRoot(), "bin", platformBinaryName());
  }

  databasePath() {
    if (this.app?.getPath) {
      return path.join(this.app.getPath("userData"), "songs", "songs-sqlite.db");
    }
    return path.join(this.resourcesRoot(), "songs", "songs-sqlite.db");
  }

  ensureDatabasePath() {
    const databasePath = this.databasePath();
    const dbDir = path.dirname(databasePath);
    if (!existsSync(dbDir)) {
      mkdirSync(dbDir, { recursive: true });
    }
    return databasePath;
  }

  async ready() {
    await this.call("songs.ready");
    return true;
  }

  async call(method, params = [], { timeoutMs } = {}) {
    const ready = this.ensureStarted();
    const child = this.child;
    await ready;
    if (this.child !== child) throw new Error("Songs sidecar restarted");
    return this.request(method, params, timeoutMs);
  }

  async ensureStarted() {
    if (this.closed) throw new Error("Songs sidecar closed");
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

  async start() {
    if (this.closed) throw new Error("Songs sidecar closed");
    const binaryPath = this.binaryPath();
    const databasePath = this.ensureDatabasePath();
    // For local dev, we might not have it built, so fallback to running from go
    if (!existsSync(binaryPath)) {
        // Fallback for dev mode
        console.warn(`Songs sidecar not found at ${binaryPath}, using fallback if in dev`);
    }

    // Try to ensure db path dir exists
    const dbDir = path.dirname(databasePath);
    if (!existsSync(dbDir)) {
      mkdirSync(dbDir, { recursive: true });
    }

    return new Promise((resolve, reject) => {
      let spawnPath = binaryPath;
      const modelPath = this.app?.isPackaged
        ? path.join(process.resourcesPath, "models")
        : path.resolve(this.devRoot, "..", "models");
      let spawnArgs = ["-db", databasePath, "-models", modelPath];
      
      if (!existsSync(binaryPath) && !this.app?.isPackaged) {
          spawnPath = "go";
          spawnArgs = ["run", ".", ...spawnArgs];
          const cwd = path.resolve(this.devRoot, "..", "sidecars", "songs-rpc");
          this.child = spawn(spawnPath, spawnArgs, { cwd });
      } else {
          this.child = spawn(spawnPath, spawnArgs);
      }

      const child = this.child;
      this.startup = { child, reject };
      this.buffer = "";
      let recentStderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (data) => {
        if (!this.closed && this.child === child) this.handleData(data);
      });
      child.stderr.on("data", (data) => {
        const text = data.toString();
        recentStderr = `${recentStderr}${text}`.slice(-4096);
        console.error(`[Songs RPC] ${text}`);
      });

      const failSession = (err) => {
        console.error("Songs RPC Error:", err);
        reject(err);
        this.retireSession(child, err);
      };
      child.on("error", failSession);
      // Write callbacks do not consume the stream's error event (for example EPIPE).
      child.stdin.on("error", failSession);
      child.stdout.on("error", failSession);
      child.stderr.on("error", failSession);

      // stdout can still deliver replies after exit; close marks the end of stdio.
      child.on("close", (code) => {
        console.log(`Songs RPC exited with code ${code}`);
        if (this.child === child) {
          this.child = null;
          this.startup = null;
          this.startPromise = null;
          this.buffer = "";
          const detail = recentStderr.trim();
          this.rejectAll(
            new Error(
              detail
                ? `Songs service exited with code ${code}: ${detail}`
                : `Songs service exited with code ${code}`,
            ),
          );
        }
        reject(new Error("Songs sidecar stopped during startup"));
      });

      child.once("spawn", () => {
        if (this.startup?.child === child) this.startup = null;
        if (this.child === child) resolve();
        else reject(new Error("Songs sidecar stopped during startup"));
      });
    });
  }

  handleData(data) {
    this.buffer += data;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop();

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const response = JSON.parse(line);
        if (response.method === "songs.installedImportFinished") {
          this.onInstalledImportFinished?.();
          continue;
        }
        const pendingCall = this.pending.get(response.id);
        if (pendingCall) {
          this.pending.delete(response.id);
          clearTimeout(pendingCall.timeout);
          if (response.error) {
            pendingCall.reject(new Error(response.error.message));
          } else {
            pendingCall.resolve(response.result);
          }
        }
      } catch (err) {
        console.error("Failed to parse Songs RPC response:", err, line);
      }
    }
  }

  request(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("Songs sidecar closed"));
      const child = this.child;
      if (!child || child.killed || child.exitCode != null || child.signalCode != null || child.stdin.destroyed || child.stdin.writableEnded) {
        reject(new Error("Songs sidecar is not running"));
        return;
      }
      const id = this.nextId++;
      const request = JSON.stringify({ jsonrpc: "2.0", id, method, params });

      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Songs RPC timeout for ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timeout });

      try {
        child.stdin.write(request + "\n", (err) => {
          if (err) this.retireSession(child, err);
        });
      } catch (err) {
        this.retireSession(child, err);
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
      try { child.kill(); } catch (killError) { console.error("Failed to stop Songs sidecar:", killError); }
    }
  }

  rejectAll(err) {
    for (const pendingCall of this.pending.values()) {
      clearTimeout(pendingCall.timeout);
      pendingCall.reject(err);
    }
    this.pending.clear();
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    const child = this.child;
    if (!child) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    const error = new Error("Songs sidecar closed");
    this.startup?.reject(error);
    this.startup = null;
    this.startPromise = null;
    this.buffer = "";
    this.rejectAll(error);
    // EOF lets the Go process stop its import/index workers and close SQLite.
    this.closing = new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        child.removeListener("close", done);
        resolve();
      };
      const timer = setTimeout(() => {
        this.retireSession(child, error);
        done();
      }, 2000);
      child.once("close", done);
      try {
        child.stdin.end();
      } catch (err) {
        this.retireSession(child, err);
        done();
      }
    });
    return this.closing;
  }
}
