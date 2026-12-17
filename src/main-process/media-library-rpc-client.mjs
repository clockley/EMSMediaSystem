/* Copyright (C) 2026 Christian Lockley */

import { spawn } from "child_process";
import { existsSync, mkdirSync } from "fs";
import path from "path";

const RPC_TIMEOUT_MS = 120000;
const BINARIES = Object.freeze({
  linux: Object.freeze({ x64: "media-library-rpc-linux-x64", arm64: "media-library-rpc-linux-arm64" }),
  win32: Object.freeze({ x64: "media-library-rpc-win32-x64.exe", arm64: "media-library-rpc-win32-arm64.exe" }),
});

export function mediaLibraryBinaryName(platform = process.platform, arch = process.arch) {
  const name = BINARIES[platform]?.[arch];
  if (!name) throw new Error(`Unsupported Media Library sidecar platform: ${platform}/${arch}`);
  return name;
}

class MediaLibraryClosedError extends Error {
  constructor() { super("Media Library sidecar closed"); }
}

export class MediaLibraryRpcClient {
  constructor({ app, devRoot, notify }) {
    this.app = app;
    this.devRoot = devRoot;
    this.notify = notify;
    this.child = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.startPromise = null;
    this.startup = null;
    this.initialized = false;
    this.initializing = null;
    this.closed = false;
  }

  resourcesRoot() { return this.app?.isPackaged ? process.resourcesPath : this.devRoot; }
  binaryPath() { return path.join(this.resourcesRoot(), "bin", mediaLibraryBinaryName()); }
  storageRoot() { return path.join(this.app.getPath("userData"), "media-library"); }
  databasePath() { return path.join(this.storageRoot(), "media-library.sqlite"); }
  thumbnailCachePath() { return path.join(this.storageRoot(), "thumbnails"); }

  async ready() {
    const ready = this.ensureStarted();
    const child = this.child;
    await ready;
    if (this.closed) throw new MediaLibraryClosedError();
    if (this.child !== child) throw new Error("Media Library sidecar restarted");
    if (this.initializing) return this.initializing;
    if (!this.initialized) {
      mkdirSync(this.thumbnailCachePath(), { recursive: true });
      const opening = this.request("library.ready", [{
        databasePath: this.databasePath(),
        thumbnailCachePath: this.thumbnailCachePath(),
      }]).then(result => {
        if (child !== this.child) throw new Error("Media Library sidecar stopped during startup");
        this.initialized = true;
        return result;
      });
      this.initializing = opening;
      try {
        return await opening;
      } finally {
        if (this.initializing === opening) this.initializing = null;
      }
    }
    return this.request("library.snapshot", []);
  }

  async snapshot() {
    try {
      return await this.ready();
    } catch (error) {
      if (error instanceof MediaLibraryClosedError) return null;
      throw error;
    }
  }

  async call(method, params = [], options) {
    const ready = this.ready();
    const child = this.child;
    await ready;
    if (this.child !== child) throw new Error("Media Library sidecar restarted");
    return this.request(method, params, options?.timeoutMs);
  }

  async ensureStarted() {
    if (this.closed) throw new MediaLibraryClosedError();
    if (this.startPromise) return this.startPromise;
    if (this.child && !this.child.killed) return;
    const opening = this.start();
    this.startPromise = opening;
    try { await opening; } finally {
      if (this.startPromise === opening) this.startPromise = null;
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new MediaLibraryClosedError()); return; }
      const binary = this.binaryPath();
      const fallback = !existsSync(binary) && !this.app?.isPackaged;
      const command = fallback ? "go" : binary;
      const args = fallback ? ["run", "."] : [];
      const cwd = fallback ? path.resolve(this.devRoot, "..", "sidecars", "media-library-rpc") : undefined;
      const child = spawn(command, args, cwd ? { cwd } : undefined);
      this.child = child;
      this.startup = { child, reject };
      this.buffer = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (data) => {
        if (this.child === child) this.handleData(data);
      });
      child.stderr.on("data", (data) => { stderr = `${stderr}${data}`.slice(-4096); console.error(`[Media Library RPC] ${data}`); });
      const failSession = (error) => { reject(error); this.retireSession(child, error); };
      child.on("error", failSession);
      // Write callbacks do not consume the stream's error event (for example EPIPE).
      child.stdin.on("error", failSession);
      child.stdout.on("error", failSession);
      child.stderr.on("error", failSession);
      // stdout can still deliver replies after exit; close marks the end of stdio.
      child.on("close", (code) => {
        if (this.child !== child) return;
        reject(new Error("Media Library sidecar stopped during startup"));
        this.reset(new Error(stderr.trim() || `Media Library service exited with code ${code}`));
      });
      child.once("spawn", () => {
        if (this.startup?.child === child) this.startup = null;
        if (this.child === child) resolve();
        else reject(new Error("Media Library sidecar stopped during startup"));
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
        const message = JSON.parse(line);
        if (message.method === "media-library.changed") {
          this.notify?.("media-library:changed", message.params);
          continue;
        }
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        clearTimeout(pending.timeout);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      } catch (error) { console.error("Failed to parse Media Library RPC response:", error, line); }
    }
  }

  request(method, params = [], timeoutMs = RPC_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new MediaLibraryClosedError()); return; }
      const child = this.child;
      if (!child || child.killed || child.exitCode != null || child.signalCode != null || child.stdin.destroyed || child.stdin.writableEnded) { reject(new Error("Media Library sidecar is not running")); return; }
      const id = this.nextId++;
      const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`Media Library RPC timeout for ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timeout });
      try {
        child.stdin.write(frame, (error) => {
          if (error) this.retireSession(child, error);
        });
      } catch (error) {
        this.retireSession(child, error);
      }
    });
  }

  reset(error) {
    this.startup?.reject(error);
    this.startup = null;
    this.startPromise = null;
    this.child = null;
    this.buffer = "";
    this.initialized = false;
    this.initializing = null;
    for (const pending of this.pending.values()) { clearTimeout(pending.timeout); pending.reject(error); }
    this.pending.clear();
  }

  retireSession(child, error) {
    if (this.child !== child) return;
    this.reset(error);
    if (!child.killed && child.exitCode == null && child.signalCode == null) {
      try { child.kill(); } catch (killError) { console.error("Failed to stop Media Library sidecar:", killError); }
    }
  }

  changesSince(revision) { return this.call("library.changes", [revision]); }
  query(options) { return this.call("library.query", [options || {}]); }
  getItem(id) { return this.call("library.item.get", [id]); }
  listFolders(sourceId, parentId = "") { return this.call("library.folders.list", [sourceId, parentId]); }
  addSource(folderPath) { return this.call("library.source.add", [folderPath]); }
  addFiles(paths) { return this.call("library.items.add", [paths]); }
  addDroppedPaths(paths) { return this.call("library.drop.add", [paths]); }
  removeSource(id) { return this.call("library.source.remove", [id]); }
  removeAddedItems(ids) { return this.call("library.items.removeAdded", [ids]); }
  removeMissingItems(ids) { return this.call("library.items.removeMissing", [ids]); }
  scanSource(id) { return this.call("library.source.rescan", [id]); }
  refreshAll() { return this.call("library.source.rescan", []); }
  recordActivity(activity) { return this.call("library.activity.record", [activity]); }
  thumbnail(request) { return this.call("library.thumbnail", [request]); }
  close() {
    this.closed = true;
    const child = this.child;
    if (child) this.retireSession(child, new MediaLibraryClosedError());
    else this.reset(new MediaLibraryClosedError());
  }
}
