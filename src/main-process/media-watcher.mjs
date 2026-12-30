/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import path from "node:path";
import { fileURLToPath } from "node:url";
import { MediaLibraryRpcClient, mediaLibraryBinaryName } from "./media-library-rpc-client.mjs";

const WATCH_DEBOUNCE_MS = 300;
const WATCH_STABILITY_INTERVAL_MS = 500;
const WATCH_STABILITY_SAMPLES = 3;
const WATCH_MAX_STABILITY_POLLS = 20;
const WATCH_POLL_INTERVAL_MS = 5000;

export function mediaWatcherBinaryName(platform = process.platform, arch = process.arch) {
  return mediaLibraryBinaryName(platform, arch);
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

export class MediaWatcher {
  constructor({ app, devRoot, sendToRenderer, client = null }) {
    this.sendToRenderer =
      typeof sendToRenderer === "function" ? sendToRenderer : () => {};
    this.itemsByPath = new Map();
    this.itemsByQueueId = new Map();
    this.syncRevision = 0;
    this.syncChain = Promise.resolve();
    this.closed = false;
    this.sharedClient = Boolean(client);
    const onEvent = (payload) => this.handleSidecarChanged(payload);
    const onError = (payload) => {
      const detail = payload?.dir ? `${payload.dir}: ${payload.error}` : payload?.error;
      console.error(`[media-watcher] Sidecar watch error: ${detail || "unknown error"}`);
    };
    if (client) {
      this.sidecar = client;
      this.sidecar.setWatchHandlers?.({ onEvent, onError });
    } else {
      this.sidecar = new MediaLibraryRpcClient({
        app,
        devRoot,
        onWatchEvent: onEvent,
        onWatchError: onError,
      });
    }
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
    if (this.closed) throw new Error("Media watcher closed");
    return this.sidecar.hashFile(filePath);
  }

  closeAll() {
    this.closed = true;
    this.syncRevision++;
    this.resetLocalState();
    if (this.sharedClient) {
      this.sidecar.setWatchHandlers?.({ onEvent: null, onError: null });
      void this.sidecar.clearWatches?.().catch(() => {});
    } else {
      this.sidecar.close?.();
    }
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
