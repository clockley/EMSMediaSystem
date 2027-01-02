/* Copyright (C) 2026 Christian Lockley */

import path from "node:path";
import { StdioRpcClient } from "./stdio_rpc_client.mjs";
import { normalizeSnapshotId, stagedMediaPathForSnapshot } from "./staging-index.mjs";

const WATCH_RPC_TIMEOUT_MS = 10_000;
const HASH_RPC_TIMEOUT_MS = 10 * 60 * 1000;
const POSTER_RPC_TIMEOUT_MS = 15_000;
const BINARIES = Object.freeze({
  linux: Object.freeze({ x64: "media-library-rpc-linux-x64", arm64: "media-library-rpc-linux-arm64" }),
  win32: Object.freeze({ x64: "media-library-rpc-win32-x64.exe", arm64: "media-library-rpc-win32-arm64.exe" }),
});

export function mediaLibraryBinaryName(platform = process.platform, arch = process.arch) {
  const name = BINARIES[platform]?.[arch];
  if (!name) throw new Error(`Unsupported Media Library sidecar platform: ${platform}/${arch}`);
  return name;
}

function normalizeWatchInteger(value) {
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

function stagedFileParams({ stagingDir, sourcePath, snapshotId, projectGuid, projectPath }) {
  const id = normalizeSnapshotId(snapshotId);
  if (!id) throw new Error("Invalid staged snapshot ID");
  const fileName = path.basename(stagedMediaPathForSnapshot(stagingDir, sourcePath, id));
  return projectGuid ? { stagingDir, fileName, projectGuid, projectPath } : { stagingDir, fileName };
}

class MediaLibraryClosedError extends Error {
  constructor() { super("Media Library sidecar closed"); }
}

export class MediaLibraryRpcClient extends StdioRpcClient {
  constructor({ app, devRoot, notify, onWatchEvent, onWatchError } = {}) {
    super({
      app,
      devRoot,
      binaryName: mediaLibraryBinaryName,
      label: "Media Library",
      maxRequestBytes: null,
      arrayParamsOnly: false,
      waitForSpawn: true,
      logStderr: true,
      captureStderr: true,
      stderrTag: "[Media Library RPC]",
      redactParseErrors: false,
      closedErrorFactory: () => new MediaLibraryClosedError(),
    });
    this.notify = notify;
    this.setWatchHandlers({ onEvent: onWatchEvent, onError: onWatchError });
    this.initialized = false;
    this.initializing = null;
    this.watchParams = null;
    this.watchRevision = 0;
    this.watchReadyInfo = null;
  }

  setWatchHandlers({ onEvent, onError } = {}) {
    this.onWatchEvent = typeof onEvent === "function" ? onEvent : () => {};
    this.onWatchError = typeof onError === "function" ? onError : () => {};
  }

  storageRoot() { return path.join(this.app.getPath("userData"), "media-library"); }
  databasePath() { return path.join(this.storageRoot(), "media-library.sqlite"); }
  thumbnailCachePath() { return path.join(this.storageRoot(), "thumbnails"); }

  handleNotification(method, params) {
    if (method === "media.relink.progress") {
      return this.pending.get(String(params?.id))?.onProgress?.({ scannedFiles: params.scannedFiles });
    }
    if (method === "media-library.changed") {
      return this.notify?.("media-library:changed", params);
    }
    if (method === "watch.changed") {
      return this.onWatchEvent?.(params || {});
    }
    if (method === "watch.error") {
      return this.onWatchError?.(params || {});
    }
    return super.handleNotification(method, params);
  }

  onSessionRetired() {
    this.initialized = false;
    this.initializing = null;
    this.watchReadyInfo = null;
  }

  reset(error) {
    if (this.session) {
      this.retireSession(this.session, error, { kill: false });
    } else {
      this.startPromise = null;
      this.onSessionRetired();
    }
  }

  async ensureStarted({ replayWatches = true } = {}) {
    const starting = super.ensureStarted();
    const session = this.session;
    await starting;
    if (this.closed) throw this.closedError();
    if (this.session !== session) throw new Error("Media Library sidecar restarted");

    // A direct start or a caller skipping replay may have spawned this child.
    // Share the replay separately so all callers wait for its watch.set reply.
    if (replayWatches && this.watchParams && !session.watchSetRequested) {
      session.watchReplay ??= this.replayWatches(session);
    }
    return session.watchReplay;
  }

  async replayWatches(session) {
    try {
      const info = await this.requestSession(session, "watch.ready", [], WATCH_RPC_TIMEOUT_MS);
      if (this.session !== session) throw new Error("Media Library sidecar stopped during startup");
      this.watchReadyInfo = info;
      if (this.watchParams && !session.watchSetRequested) {
        await this.requestSession(session, "watch.set", this.watchParams, WATCH_RPC_TIMEOUT_MS);
        if (this.session !== session) throw new Error("Media Library sidecar stopped during startup");
      }
    } catch (error) {
      this.retireSession(session, error);
      throw error;
    }
  }

  async ready({ snapshot = true } = {}) {
    const ready = this.ensureStarted();
    const child = this.child;
    await ready;
    if (this.closed) throw this.closedError();
    if (this.child !== child) throw new Error("Media Library sidecar restarted");
    if (this.initializing) return this.initializing;
    if (!this.initialized) {
      const opening = this.request("library.ready", [{
        databasePath: this.databasePath(),
        thumbnailCachePath: this.thumbnailCachePath(),
      }]).then((result) => {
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
    return snapshot ? this.request("library.snapshot", []) : undefined;
  }

  async watchReady() {
    await this.ensureStarted({ replayWatches: true });
    if (this.closed) throw this.closedError();
    if (!this.watchReadyInfo) {
      const child = this.child;
      const info = await this.request("watch.ready", [], WATCH_RPC_TIMEOUT_MS);
      if (this.child !== child) throw new Error("Media Library sidecar stopped during startup");
      this.watchReadyInfo = info;
    }
    return this.watchReadyInfo;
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
    if (this.closed) throw this.closedError();
    const params = [{ items: normalizedItems, options: { ...options } }];
    const revision = ++this.watchRevision;
    const starting = this.ensureStarted({ replayWatches: false });
    // This child is getting an explicit watch list. Keep the saved list for
    // a future child if startup fails, but never replay it over this update.
    if (this.session) this.session.watchSetRequested = true;
    await starting;
    if (this.closed) throw this.closedError();
    if (!this.watchReadyInfo) {
      const child = this.child;
      const info = await this.request("watch.ready", [], WATCH_RPC_TIMEOUT_MS);
      if (this.child !== child) throw new Error("Media Library sidecar stopped during startup");
      this.watchReadyInfo = info;
    }
    if (this.closed) throw this.closedError();
    if (revision !== this.watchRevision) return { superseded: true };
    this.watchParams = params;
    return this.request("watch.set", params, WATCH_RPC_TIMEOUT_MS);
  }

  async clearWatches() {
    if (this.closed) throw this.closedError();
    ++this.watchRevision;
    this.watchParams = null;
    if (!this.child || this.child.killed || this.child.exitCode != null || this.child.signalCode != null) {
      return { watchedItems: 0, watchedFiles: 0, watchedDirectories: 0 };
    }
    return this.callRaw("watch.clear", [], WATCH_RPC_TIMEOUT_MS);
  }

  handleWorkerRequest(action, payload, mediaStagingDir) {
    switch (action) {
      case "hashMediaFile":
        return this.hashFile(payload?.filePath);
      case "ensureStagedMediaFile":
      case "statStagedMediaFile":
      case "deleteStagedSnapshots":
        // Only the app chooses the directory where the sidecar can stage and delete.
        return this[action]({ ...payload, stagingDir: mediaStagingDir() });
      case "staging.register":
      case "staging.reconcile":
      case "staging.releaseUnsaved":
      case "staging.projectPaths":
      case "staging.maintain":
        return this.callRaw(action, [{ ...payload, stagingDir: mediaStagingDir() }], HASH_RPC_TIMEOUT_MS);
      default:
        throw new Error(`Unknown worker host request: ${action}`);
    }
  }

  async hashFile(filePath) {
    const digest = await this.callRaw("hash.file", [{ filePath }], HASH_RPC_TIMEOUT_MS);
    if (typeof digest !== "string" || !/^[a-f0-9]{16}$/i.test(digest)) {
      throw new Error("Media Library returned an invalid XXH3-64 digest");
    }
    return digest.toLowerCase();
  }

  async computeMediaVersion(filePath) {
    const version = await this.callRaw("hash.file", [{ filePath, includeMetadata: true }], HASH_RPC_TIMEOUT_MS);
    if (version?.fileHashAlg !== "xxh3-64" || !/^[a-f0-9]{16}$/.test(version.fileHash) ||
        !Number.isFinite(version.sizeBytes) || !Number.isFinite(version.mtimeMs)) {
      throw new Error("Media Library returned an invalid media version");
    }
    return version;
  }

  async checkMediaPathsExist(paths) {
    const flags = await this.callRaw("media.pathsExist", [{ paths }]);
    if (!Array.isArray(flags) || flags.length !== paths.length || flags.some(flag => typeof flag !== "boolean")) {
      throw new Error("Media Library returned invalid path checks");
    }
    return flags;
  }

  probeMediaStaging(stagingDir) {
    return this.callRaw("staging.probe", [{ stagingDir }], HASH_RPC_TIMEOUT_MS);
  }

  async statStagedMediaFile(request) {
    const params = stagedFileParams(request);
    const result = await this.callRaw("staging.stat", [params], HASH_RPC_TIMEOUT_MS);
    if (result === null) return null;
    if (result?.stagedPath !== path.resolve(params.stagingDir, params.fileName) ||
        !Number.isFinite(result.info?.size) || !Number.isFinite(result.info?.mtimeMs)) {
      throw new Error("Media Library returned invalid staged file metadata");
    }
    return result;
  }

  async ensureStagedMediaFile(request) {
    const params = { ...stagedFileParams(request), sourcePath: request.sourcePath };
    const stagedPath = await this.callRaw("staging.ensure", [params], HASH_RPC_TIMEOUT_MS);
    if (stagedPath !== path.resolve(params.stagingDir, params.fileName)) {
      throw new Error("Media Library returned an unexpected staged path");
    }
    return stagedPath;
  }

  deleteStagedSnapshots({ stagingDir, snapshotIds, removeProbes = false }) {
    return this.callRaw("staging.delete", [{ stagingDir, snapshotIds, removeProbes }], HASH_RPC_TIMEOUT_MS);
  }

  computeMediaBaselines(entries) {
    return this.callRaw("media.baselines", [{ entries }], HASH_RPC_TIMEOUT_MS);
  }

  preflightCheckMedia(items) {
    return this.callRaw("media.preflight", [{ items }], HASH_RPC_TIMEOUT_MS);
  }

  async findRelinkMatches({ searchRoot, missingItems }, { signal, onProgress } = {}) {
    signal?.throwIfAborted();
    const opening = this.app?.getPath && !this.initialized
      ? this.ready({ snapshot: false })
      : this.ensureStarted();
    const session = this.session;
    let onAbort;
    try {
      if (signal) {
        // Stop waiting for shared initialization without cancelling it for other callers.
        const aborted = new Promise((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        await Promise.race([opening, aborted]);
      } else {
        await opening;
      }
    } catch (error) {
      // A database error still permits a disk scan on the same live service.
      if (signal?.aborted || !this.isSessionAlive(session) || this.closed) throw error;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    if (session !== this.session) throw new Error("Media Library sidecar restarted");
    return this.requestSession(session, "media.relink", [{
      searchRoot, missingItems, reportProgress: typeof onProgress === "function",
    }], HASH_RPC_TIMEOUT_MS, { signal, onProgress, cancelOnTimeout: true });
  }

  generateVideoPoster(filePath, { size = 512, timeoutMs = POSTER_RPC_TIMEOUT_MS } = {}) {
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.ceil(timeoutMs) : POSTER_RPC_TIMEOUT_MS;
    // Let the sidecar expire this caller before the transport gives up.
    const deadlineMs = Date.now() + budget;
    return this.callRaw("poster.generate", [{ path: filePath, size, deadlineMs }], budget + 1000);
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
    const ready = this.ready({ snapshot: false });
    const child = this.child;
    await ready;
    if (this.child !== child) throw new Error("Media Library sidecar restarted");
    return this.request(method, params, options?.timeoutMs);
  }

  async callRaw(method, params = [], timeoutMs = this.defaultTimeoutMs) {
    const starting = this.ensureStarted({ replayWatches: true });
    const child = this.child;
    await starting;
    if (this.closed) throw this.closedError();
    if (child && this.child !== child) throw new Error("Media Library sidecar restarted");
    return this.request(method, params, timeoutMs);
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
    this.watchParams = null;
    super.close();
  }
}
