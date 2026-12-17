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
import { fileURLToPath } from "node:url";

const RPC_TIMEOUT_MS = 10000;
const HASH_RPC_TIMEOUT_MS = 10 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 300;
const WATCH_STABILITY_INTERVAL_MS = 500;
const WATCH_STABILITY_SAMPLES = 3;
const WATCH_MAX_STABILITY_POLLS = 20;
const WATCH_POLL_INTERVAL_MS = 5000;

const MEDIA_WATCHER_BINARIES = Object.freeze({
  linux: Object.freeze({
    x64: "media-watcher-linux-x64",
    arm64: "media-watcher-linux-arm64",
  }),
  win32: Object.freeze({
    x64: "media-watcher-win32-x64.exe",
    arm64: "media-watcher-win32-arm64.exe",
  }),
});

export function mediaWatcherBinaryName(platform = process.platform, arch = process.arch) {
  const platformBinaries = MEDIA_WATCHER_BINARIES[platform];
  if (!platformBinaries) {
    throw new Error(`Unsupported media watcher sidecar platform: ${platform}`);
  }
  const binaryName = platformBinaries[arch];
  if (!binaryName) {
    throw new Error(`Unsupported media watcher sidecar architecture: ${platform}/${arch}`);
  }
  return binaryName;
}

function normalizeLocalPath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return "";
  const trimmed = filePath.trim();
  try {
    const fsPath = /^file:/i.test(trimmed) ? fileURLToPath(trimmed) : trimmed;
    return path.resolve(fsPath);
  } catch {
    return "";
  }
}

function normalizeWatchInteger(value) {
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

function pinnedMetadataMatches(item, payload) {
  return (
    Number.isFinite(item.pinnedSizeBytes) &&
    item.pinnedSizeBytes === payload.sizeBytes &&
    Number.isFinite(item.pinnedMtimeMs) &&
    item.pinnedMtimeMs === payload.mtimeMs
  );
}

function sidecarWatchOptions() {
  return {
    debounceMs: WATCH_DEBOUNCE_MS,
    stabilityIntervalMs: WATCH_STABILITY_INTERVAL_MS,
    stabilitySamples: WATCH_STABILITY_SAMPLES,
    maxStabilityPolls: WATCH_MAX_STABILITY_POLLS,
    pollIntervalMs: WATCH_POLL_INTERVAL_MS,
  };
}

class MediaWatcherSidecarClient {
  constructor({ app, devRoot, onEvent, onError }) {
    this.app = app;
    this.devRoot = devRoot;
    this.onEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onError = typeof onError === "function" ? onError : () => {};
    this.child = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.startPromise = null;
    this.readyInfo = null;
    this.closed = false;
    this.watchParams = null;
  }

  resourcesRoot() {
    return this.app?.isPackaged ? process.resourcesPath : this.devRoot;
  }

  binaryPath() {
    return path.join(this.resourcesRoot(), "bin", mediaWatcherBinaryName());
  }

  async ready() {
    await this.ensureStarted();
    return this.readyInfo;
  }

  async setWatches(items, options = {}) {
    const normalizedItems = Array.isArray(items)
      ? items.map((item) => {
          if (!item || typeof item !== "object") return item;
          const pinnedSizeBytes = normalizeWatchInteger(item.pinnedSizeBytes);
          const pinnedMtimeMs = normalizeWatchInteger(item.pinnedMtimeMs);
          return {
            ...item,
            pinnedSizeBytes: pinnedSizeBytes !== null ? pinnedSizeBytes : undefined,
            pinnedMtimeMs: pinnedMtimeMs !== null ? pinnedMtimeMs : undefined,
          };
        })
      : [];
    await this.ensureStarted();
    if (this.closed) throw new Error("Media watcher sidecar closed");
    this.watchParams = [{ items: normalizedItems, options: { ...options } }];
    return this.request("watch.set", this.watchParams);
  }

  async clearWatches() {
    if (this.closed) throw new Error("Media watcher sidecar closed");
    this.watchParams = null;
    if (!this.child || this.child.killed) {
      return { watchedItems: 0, watchedFiles: 0, watchedDirectories: 0 };
    }
    return this.call("watch.clear");
  }

  async hashFile(filePath) {
    const digest = await this.call(
      "hash.file",
      [{ filePath }],
      HASH_RPC_TIMEOUT_MS,
    );
    if (typeof digest !== "string" || !/^[a-f0-9]{16}$/i.test(digest)) {
      throw new Error("Media watcher returned an invalid XXH3-64 digest");
    }
    return digest.toLowerCase();
  }

  async call(method, params = [], timeoutMs = RPC_TIMEOUT_MS) {
    await this.ensureStarted();
    return this.request(method, params, timeoutMs);
  }

  async ensureStarted() {
    if (this.closed) throw new Error("Media watcher sidecar closed");
    if (this.startPromise) return this.startPromise;
    // Keep the old session until close so its final stdout can still settle calls.
    if (this.child && !this.child.killed) return;
    const opening = this.start();
    this.startPromise = opening;
    try {
      await opening;
    } finally {
      if (this.startPromise === opening) this.startPromise = null;
    }
  }

  async start() {
    if (this.closed) throw new Error("Media watcher sidecar closed");
    const binaryPath = this.binaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error(`Media watcher sidecar not found: ${binaryPath}`);
    }

    const child = spawn(binaryPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.buffer = "";
    this.readyInfo = null;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (this.child === child) this.handleStdout(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const message = String(chunk || "").trim();
      if (message) console.error(`[media-watcher] ${message}`);
    });
    const failSession = (error) => this.retireSession(child, error);
    child.on("error", failSession);
    child.stdin.on("error", failSession);
    child.stdout.on("error", failSession);
    child.stderr.on("error", failSession);
    child.on("close", (code, signal) => {
      if (this.child !== child) return;
      const detail = signal ? `signal ${signal}` : `code ${code}`;
      this.retireSession(child, new Error(`Media watcher sidecar exited with ${detail}`));
    });

    try {
      const info = await this.request("watch.ready");
      if (this.child !== child) throw new Error("Sidecar stopped during startup");
      if (this.watchParams) await this.request("watch.set", this.watchParams);
      if (this.child !== child) throw new Error("Sidecar stopped during startup");
      this.readyInfo = info;
    } catch (error) {
      this.retireSession(child, error);
      throw error;
    }
  }

  handleStdout(chunk) {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) this.handleMessage(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  handleMessage(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (err) {
      console.error("[media-watcher] Failed to parse sidecar message:", err);
      return;
    }

    if (message.method) {
      this.handleNotification(message);
      return;
    }

    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(String(message.id));
    if (message.error) {
      pending.reject(new Error(message.error.message || "Media watcher RPC error"));
    } else {
      pending.resolve(message.result);
    }
  }

  handleNotification(message) {
    const params = message.params || {};
    if (message.method === "watch.changed") {
      this.onEvent(params);
    } else if (message.method === "watch.error") {
      this.onError(params);
    }
  }

  request(method, params = [], timeoutMs = RPC_TIMEOUT_MS) {
    const child = this.child;
    if (this.closed || !child || child.killed || child.exitCode != null || child.signalCode != null || child.stdin.destroyed || child.stdin.writableEnded) {
      return Promise.reject(new Error(this.closed ? "Media watcher sidecar closed" : "Media watcher sidecar is not running"));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: Array.isArray(params) ? params : [],
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Media watcher RPC timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(String(id), { resolve, reject, timer });
      try {
        child.stdin.write(`${payload}\n`, "utf8", (error) => {
          if (error) this.retireSession(child, error);
        });
      } catch (error) {
        this.retireSession(child, error);
      }
    });
  }

  rejectAll(err) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }

  retireSession(child, error) {
    if (this.child !== child) return;
    this.child = null;
    this.startPromise = null;
    this.buffer = "";
    this.readyInfo = null;
    this.rejectAll(error);
    if (!child.killed && child.exitCode == null && child.signalCode == null) {
      try { child.kill(); } catch (error) { console.error("Failed to stop Media watcher sidecar:", error); }
    }
  }

  stop() {
    this.closed = true;
    this.watchParams = null;
    if (this.child) this.retireSession(this.child, new Error("Media watcher sidecar stopped"));
  }
}

export class MediaWatcher {
  constructor({ app, devRoot, sendToRenderer }) {
    this.sendToRenderer =
      typeof sendToRenderer === "function" ? sendToRenderer : () => {};
    this.itemsByPath = new Map();
    this.itemsByQueueId = new Map();
    this.syncRevision = 0;
    this.syncChain = Promise.resolve();
    this.closed = false;
    this.sidecar = new MediaWatcherSidecarClient({
      app,
      devRoot,
      onEvent: (payload) => this.handleSidecarChanged(payload),
      onError: (payload) => {
        const detail = payload?.dir ? `${payload.dir}: ${payload.error}` : payload?.error;
        console.error(`[media-watcher] Sidecar watch error: ${detail || "unknown error"}`);
      },
    });
  }

  async sync(items) {
    if (this.closed) throw new Error("Media watcher closed");
    const revision = ++this.syncRevision;
    const run = this.syncChain.catch(() => {}).then(() => this.performSync(items, revision));
    this.syncChain = run.catch(() => {});
    return run;
  }

  async performSync(items, revision) {
    if (this.closed || revision !== this.syncRevision) {
      return {
        watchedItems: this.watchedItemCount(),
        watchedFiles: this.itemsByPath.size,
        watchedDirectories: 0,
        superseded: true,
      };
    }
    this.resetLocalState();
    const nextItems = Array.isArray(items) ? items : [];
    const sidecarItems = [];
    for (const raw of nextItems) {
      const item = this.normalizeWatchItem(raw);
      if (!item) continue;
      this.addItem(item);
      sidecarItems.push({
        queueItemId: item.queueItemId,
        originalPath: item.originalPath,
        pinnedFileHash: item.pinnedFileHash,
        pinnedSizeBytes: Number.isFinite(item.pinnedSizeBytes)
          ? item.pinnedSizeBytes
          : undefined,
        pinnedMtimeMs: Number.isFinite(item.pinnedMtimeMs)
          ? item.pinnedMtimeMs
          : undefined,
      });
    }

    try {
      const result = sidecarItems.length > 0
        ? await this.sidecar.setWatches(sidecarItems, sidecarWatchOptions())
        : await this.sidecar.clearWatches();
      return {
        watchedItems: this.watchedItemCount(),
        watchedFiles: this.itemsByPath.size,
        watchedDirectories: result?.watchedDirectories ?? 0,
        pollIntervalMs: result?.pollIntervalMs ?? 0,
        failedDirectories: result?.failedDirectories || [],
      };
    } catch (err) {
      console.error("[media-watcher] Failed to sync sidecar watches:", err);
      return {
        watchedItems: this.watchedItemCount(),
        watchedFiles: this.itemsByPath.size,
        watchedDirectories: 0,
        error: err?.message || String(err),
      };
    }
  }

  async hashFile(filePath) {
    return this.sidecar.hashFile(filePath);
  }

  closeAll() {
    this.closed = true;
    this.syncRevision++;
    this.resetLocalState();
    this.sidecar.stop();
  }

  resetLocalState() {
    this.itemsByPath.clear();
    this.itemsByQueueId.clear();
  }

  normalizeWatchItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    const originalPath = normalizeLocalPath(raw.originalPath || raw.path);
    if (!originalPath) return null;
    if (/^(https?|m3u8|mpd|blob|bible):/i.test(String(raw.originalPath || raw.path || ""))) {
      return null;
    }
    const pinnedFileHash =
      typeof raw.pinnedFileHash === "string" && raw.pinnedFileHash.length > 0
        ? raw.pinnedFileHash.toLowerCase()
        : typeof raw.fileHash === "string" && raw.fileHash.length > 0
          ? raw.fileHash.toLowerCase()
          : "";
    return {
      queueItemId: String(raw.queueItemId ?? ""),
      originalPath,
      pinnedFileHash,
      pinnedSizeBytes: Number.isFinite(raw.pinnedSizeBytes)
        ? Math.trunc(raw.pinnedSizeBytes)
        : Number.isFinite(raw.sizeBytes)
          ? Math.trunc(raw.sizeBytes)
          : null,
      pinnedMtimeMs: normalizeWatchInteger(raw.pinnedMtimeMs),
      pending: false,
    };
  }

  addItem(item) {
    const existing = this.itemsByPath.get(item.originalPath) || [];
    existing.push(item);
    this.itemsByPath.set(item.originalPath, existing);
    if (item.queueItemId) this.itemsByQueueId.set(item.queueItemId, item);
  }

  watchedItemCount() {
    let count = 0;
    for (const items of this.itemsByPath.values()) {
      count += items.length;
    }
    return count;
  }

  queueItemIdsForItems(items) {
    return (Array.isArray(items) ? items : [])
      .map((item) => item.queueItemId)
      .filter(Boolean);
  }

  payloadQueueItemIds(payload) {
    const values = [];
    if (Array.isArray(payload?.queueItemIds)) values.push(...payload.queueItemIds);
    if (payload?.queueItemId !== undefined && payload.queueItemId !== null) {
      values.push(payload.queueItemId);
    }
    const normalized = values
      .map((value) => String(value))
      .filter((value) => value.length > 0);
    return normalized.length > 0 ? new Set(normalized) : null;
  }

  itemsForPayload(originalPath, payload) {
    const watchedItems = this.itemsByPath.get(originalPath) || [];
    const queueItemIds = this.payloadQueueItemIds(payload);
    if (!queueItemIds) return watchedItems;
    // Relinking keeps the cue ID. A change from the old watch may still be
    // in stdout while the replacement watch is being installed.
    return [...queueItemIds]
      .map((queueItemId) => this.itemsByQueueId.get(queueItemId))
      .filter(item => item && (!payload.originalPath || item.originalPath === originalPath ||
        item.originalPath.toLowerCase() === originalPath.toLowerCase()));
  }

  sidecarFacts(payload) {
    return {
      mtimeMs: Number.isFinite(payload?.mtimeMs) ? Math.trunc(payload.mtimeMs) : undefined,
      sizeBytes: Number.isFinite(payload?.sizeBytes) ? Math.trunc(payload.sizeBytes) : undefined,
      modifiedTime:
        typeof payload?.modifiedTime === "string" ? payload.modifiedTime : undefined,
      fileHash:
        typeof payload?.fileHash === "string" && payload.fileHash.length > 0
          ? payload.fileHash.toLowerCase()
          : "",
      fileHashAlg:
        typeof payload?.fileHashAlg === "string" && payload.fileHashAlg.length > 0
          ? payload.fileHashAlg
          : undefined,
    };
  }

  handleSidecarChanged(payload) {
    const originalPath = normalizeLocalPath(payload?.originalPath || payload?.eventPath || "");
    if (!originalPath) return;
    const watchedItems = this.itemsForPayload(originalPath, payload);
    if (watchedItems.length === 0) return;

    const status = payload?.status || "ready";
    if (status === "stabilizing") {
      watchedItems.forEach((item) => {
        item.pending = true;
      });
      this.sendToRenderer("media-source-stabilizing", {
        originalPath,
        queueItemIds: this.queueItemIdsForItems(watchedItems),
        errorReason: payload?.errorReason,
      });
      return;
    }

    if (status === "missing" || status === "error") {
      watchedItems.forEach((item) => {
        item.pending = false;
      });
      this.sendToRenderer("media-source-changed", {
        originalPath,
        queueItemIds: this.queueItemIdsForItems(watchedItems),
        status,
        errorReason: payload?.errorReason || status,
      });
      return;
    }

    if (status === "unchanged") {
      watchedItems.forEach((item) => {
        item.pending = false;
      });
      this.sendToRenderer("media-source-changed", {
        originalPath,
        queueItemIds: this.queueItemIdsForItems(watchedItems),
        status: "unchanged",
      });
      return;
    }

    if (status !== "ready") return;
    const facts = this.sidecarFacts(payload);
    for (const item of watchedItems) {
      item.pending = false;
      if (item.pinnedFileHash && facts.fileHash === item.pinnedFileHash) {
        if (Number.isFinite(facts.mtimeMs)) item.pinnedMtimeMs = facts.mtimeMs;
        if (Number.isFinite(facts.sizeBytes)) item.pinnedSizeBytes = facts.sizeBytes;
        this.sendToRenderer("media-source-changed", {
          originalPath,
          queueItemId: item.queueItemId,
          queueItemIds: item.queueItemId ? [item.queueItemId] : undefined,
          status: "unchanged",
          matchesPinned: true,
        });
        continue;
      }
      if (!item.pinnedFileHash && pinnedMetadataMatches(item, facts)) {
        this.sendToRenderer("media-source-changed", {
          originalPath,
          queueItemId: item.queueItemId,
          queueItemIds: item.queueItemId ? [item.queueItemId] : undefined,
          status: "unchanged",
          matchesPinned: true,
        });
        continue;
      }
      this.sendToRenderer("media-source-changed", {
        originalPath,
        queueItemId: item.queueItemId,
        queueItemIds: item.queueItemId ? [item.queueItemId] : undefined,
        mtimeMs: facts.mtimeMs,
        sizeBytes: facts.sizeBytes,
        modifiedTime: facts.modifiedTime,
        fileHash: facts.fileHash || undefined,
        fileHashAlg: facts.fileHashAlg,
        status: "ready",
      });
    }
  }
}
