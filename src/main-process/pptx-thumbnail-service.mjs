/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat as statFile } from "node:fs/promises";
import path from "node:path";
import {
  EMS_THUMBNAIL_SCHEME,
  parseEmsThumbnailUrl,
} from "../shared/ems-media-url.mjs";
import {
  REMOTE_THUMBNAIL_MAX_BYTES,
  THUMBNAIL_BOX,
  THUMBNAIL_QUALITY,
} from "../shared/remote-schedule.mjs";

const RPC_TIMEOUT_MS = 60000;
const MAX_ACTIVE_RPC = 16;
const MAX_META_BYTES = 1024 * 1024;
const MAX_BIN_BYTES = 32 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES = 200;
const DEFAULT_CACHE_MAX_BYTES = 16 * 1024 * 1024;

const BINARIES = Object.freeze({
  linux: Object.freeze({
    x64: "pptx-thumbnail-rpc-linux-x64",
    arm64: "pptx-thumbnail-rpc-linux-arm64",
  }),
  win32: Object.freeze({
    x64: "pptx-thumbnail-rpc-win32-x64.exe",
    arm64: "pptx-thumbnail-rpc-win32-arm64.exe",
  }),
});

export function pptxThumbnailBinaryName(
  platform = process.platform,
  arch = process.arch,
) {
  const name = BINARIES[platform]?.[arch];
  if (!name) {
    throw new Error(
      `Unsupported PowerPoint thumbnail sidecar platform: ${platform}/${arch}`,
    );
  }
  return name;
}

class PptxThumbnailClosedError extends Error {
  constructor(message = "PowerPoint thumbnail service is closed") {
    super(message);
  }
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason ? String(reason) : "Cancelled");
  error.name = "AbortError";
  return error;
}

function thumbnailFileVersion(info) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

function bytesToBase64(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes.toString("base64");
  if (ArrayBuffer.isView(bytes)) {
    return Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString("base64");
  }
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(bytes).toString("base64");
  }
  throw new TypeError("Image bytes are required");
}

function collectFontDirs({ app, devRoot, fontDirs }) {
  if (Array.isArray(fontDirs)) {
    return fontDirs.filter((dir) => typeof dir === "string" && existsSync(dir));
  }
  const candidates = [];
  if (app?.isPackaged) {
    candidates.push(
      path.join(process.resourcesPath, "app.asar.unpacked", "fonts", "OfficeFallbacks"),
      path.join(process.resourcesPath, "fonts", "OfficeFallbacks"),
    );
  } else if (devRoot) {
    candidates.push(
      path.resolve(devRoot, "..", "fonts", "OfficeFallbacks"),
      path.resolve(devRoot, "fonts", "OfficeFallbacks"),
    );
  }
  return [...new Set(candidates)].filter((dir) => existsSync(dir));
}

/** Register the `ems-thumbnail://` protocol handler on `targetSession` once. */
export async function installEmsThumbnailProtocol(targetSession, handler) {
  const sessionProtocol = targetSession?.protocol;
  if (!sessionProtocol) return false;
  if (
    typeof sessionProtocol.isProtocolHandled === "function" &&
    sessionProtocol.isProtocolHandled(EMS_THUMBNAIL_SCHEME)
  ) {
    return false;
  }
  await sessionProtocol.handle(EMS_THUMBNAIL_SCHEME, handler);
  return true;
}

export function createPptxThumbnailService({
  app,
  devRoot,
  binaryPath: binaryOverride,
  fontDirs: fontDirsOverride,
  spawnProcess = spawn,
  cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES,
  cacheMaxBytes = DEFAULT_CACHE_MAX_BYTES,
} = {}) {
  let child = null;
  let rxBuffer = Buffer.alloc(0);
  let rxLength = 0;
  let nextId = 1;
  let activeRpcCount = 0;
  const rpcHighQueue = [];
  const rpcNormalQueue = [];
  const pending = new Map();
  const cache = new Map();
  const inflight = new Map();
  const inflightStats = new Map();
  let cachedBytes = 0;
  let startPromise = null;
  let startup = null;
  let closed = false;

  function resourcesRoot() {
    return app?.isPackaged ? process.resourcesPath : devRoot;
  }

  function binaryPath() {
    if (binaryOverride) return binaryOverride;
    return path.join(resourcesRoot(), "bin", pptxThumbnailBinaryName());
  }

  function fontArgs() {
    const args = [];
    for (const dir of collectFontDirs({ app, devRoot, fontDirs: fontDirsOverride })) {
      args.push("--font-dir", dir);
    }
    return args;
  }

  function reset(error) {
    startup?.reject(error);
    startup = null;
    startPromise = null;
    child = null;
    rxBuffer = Buffer.alloc(0);
    rxLength = 0;
    activeRpcCount = 0;
    for (const queue of [rpcHighQueue, rpcNormalQueue]) {
      while (queue.length > 0) {
        const queued = queue.shift();
        queued.settled = true;
        queued.detach?.();
        queued.reject(error);
      }
    }
    for (const entry of pending.values()) {
      if (entry.item) entry.item.settled = true;
      clearTimeout(entry.timeout);
      entry.detach?.();
      entry.reject(error);
    }
    pending.clear();
  }

  function retireSession(targetChild, error) {
    if (child !== targetChild) return;
    reset(error);
    if (
      !targetChild.killed &&
      targetChild.exitCode == null &&
      targetChild.signalCode == null
    ) {
      try {
        targetChild.kill();
      } catch {}
    }
  }

  function handleData(spawned, chunk) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (part.length === 0) return;
    if (rxLength === 0) {
      rxBuffer = part;
    } else {
      // Grow geometrically so a fragmented image costs linear time to receive.
      const required = rxLength + part.length;
      if (required > rxBuffer.length) {
        const expanded = Buffer.allocUnsafe(Math.max(required, rxLength * 2));
        rxBuffer.copy(expanded, 0, 0, rxLength);
        rxBuffer = expanded;
      }
      part.copy(rxBuffer, rxLength);
    }
    rxLength += part.length;

    let offset = 0;
    let drained = false;
    while (rxLength - offset >= 4) {
      const metaLen = rxBuffer.readUInt32BE(offset);
      if (metaLen > MAX_META_BYTES) {
        retireSession(spawned, new Error(`Corrupt thumbnail metadata frame (${metaLen} bytes)`));
        return;
      }
      if (rxLength - offset < 8 + metaLen) break;
      const binLen = rxBuffer.readUInt32BE(offset + 4 + metaLen);
      if (binLen > MAX_BIN_BYTES) {
        retireSession(spawned, new Error(`Corrupt thumbnail binary frame (${binLen} bytes)`));
        return;
      }
      const totalLen = 8 + metaLen + binLen;
      if (rxLength - offset < totalLen) break;

      const metaJson = rxBuffer.subarray(offset + 4, offset + 4 + metaLen).toString("utf8");
      const dataBuf = binLen > 0
        ? Buffer.from(rxBuffer.subarray(offset + 8 + metaLen, offset + totalLen))
        : Buffer.alloc(0);
      offset += totalLen;

      let message;
      try {
        message = JSON.parse(metaJson);
      } catch {
        retireSession(spawned, new Error("Invalid thumbnail JSON frame"));
        return;
      }
      if (!Number.isSafeInteger(message?.id)) {
        retireSession(spawned, new Error("Invalid thumbnail response ID"));
        return;
      }

      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (entry.item) entry.item.settled = true;
      clearTimeout(entry.timeout);
      entry.detach?.();
      activeRpcCount = Math.max(0, activeRpcCount - 1);
      drained = true;
      if (message.error) {
        const err = new Error(message.error.message || "PPTX thumbnail RPC failed");
        if (message.error.code === -32800 || err.message === "Cancelled") {
          err.name = "AbortError";
        }
        entry.reject(err);
      } else {
        entry.resolve({ ...(message.result || {}), data: dataBuf });
      }
    }

    if (child !== spawned) return;
    if (offset === rxLength) {
      rxBuffer = Buffer.alloc(0);
    } else if (offset > 0) {
      rxBuffer = rxBuffer.subarray(offset, rxLength);
    }
    rxLength -= offset;
    if (drained) pumpRpcQueue();
  }

  function start() {
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(new PptxThumbnailClosedError());
        return;
      }
      const bin = binaryPath();
      const extraArgs = fontArgs();
      const useCargoFallback = !existsSync(bin) && !app?.isPackaged;
      const command = useCargoFallback ? "cargo" : bin;
      const args = useCargoFallback
        ? [
            "run",
            "--release",
            "--quiet",
            "--manifest-path",
            path.resolve(
              devRoot,
              "..",
              "sidecars",
              "pptx-thumbnail-rpc",
              "Cargo.toml",
            ),
            "--",
            ...extraArgs,
          ]
        : extraArgs;
      const spawned = spawnProcess(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child = spawned;
      startup = { child: spawned, reject };
      rxBuffer = Buffer.alloc(0);
      rxLength = 0;
      let stderr = "";
      spawned.stdout.on("data", (data) => {
        if (child === spawned) handleData(spawned, data);
      });
      spawned.stderr.on("data", (data) => {
        stderr = `${stderr}${data}`.slice(-4096);
        console.error(`[PPTX Thumbnail RPC] ${data}`);
      });
      const failSession = (error) => {
        reject(error);
        retireSession(spawned, error);
      };
      spawned.on("error", failSession);
      spawned.stdin.on("error", failSession);
      spawned.stdout.on("error", failSession);
      spawned.stderr.on("error", failSession);
      spawned.on("close", (code) => {
        if (child !== spawned) return;
        const err = new Error(
          stderr.trim() || `PowerPoint thumbnail sidecar exited with code ${code}`,
        );
        reject(err);
        reset(err);
      });
      spawned.once("spawn", () => {
        if (startup?.child === spawned) startup = null;
        if (child === spawned) resolve();
        else reject(new Error("PowerPoint thumbnail sidecar stopped during startup"));
      });
    });
  }

  async function ensureStarted() {
    if (closed) throw new PptxThumbnailClosedError();
    if (startPromise) return startPromise;
    if (child && !child.killed && child.exitCode == null && child.signalCode == null) {
      return;
    }
    // exitCode can be set before "close" drains the old process's pipes.
    // Settle its queue before swapping children, or close will be ignored.
    if (child) retireSession(child, new Error("PowerPoint thumbnail sidecar stopped"));
    const opening = start();
    startPromise = opening;
    try {
      await opening;
    } finally {
      if (startPromise === opening) startPromise = null;
    }
  }

  function pumpRpcQueue() {
    while (
      activeRpcCount < MAX_ACTIVE_RPC &&
      (rpcHighQueue.length > 0 || rpcNormalQueue.length > 0)
    ) {
      const item = rpcHighQueue.length > 0 ? rpcHighQueue.shift() : rpcNormalQueue.shift();
      if (!item || item.settled || item.signal?.aborted) continue;
      const activeChild = child;
      if (
        closed ||
        !activeChild ||
        activeChild.killed ||
        activeChild.exitCode != null ||
        activeChild.signalCode != null ||
        activeChild.stdin.destroyed ||
        activeChild.stdin.writableEnded
      ) {
        item.settled = true;
        item.detach?.();
        item.reject(closed ? new PptxThumbnailClosedError() : new Error("PowerPoint thumbnail sidecar is not running"));
        continue;
      }
      const id = nextId++;
      let frame;
      try {
        frame = `${JSON.stringify({ jsonrpc: "2.0", id, method: item.method, params: [item.param] })}\n`;
      } catch (error) {
        item.settled = true;
        item.detach();
        item.reject(error);
        continue;
      }
      item.dispatched = true;
      item.id = id;
      activeRpcCount += 1;
      const timeout = setTimeout(() => {
        if (!pending.delete(id)) return;
        item.settled = true;
        item.detach?.();
        activeRpcCount = Math.max(0, activeRpcCount - 1);
        notify("cancel", { id });
        item.reject(new Error(`PowerPoint thumbnail RPC timeout for ${item.method}`));
        pumpRpcQueue();
      }, item.timeoutMs);
      pending.set(id, {
        item,
        resolve: item.resolve,
        reject: item.reject,
        timeout,
        detach: item.detach,
      });
      try {
        activeChild.stdin.write(frame, (error) => {
          if (error) retireSession(activeChild, error);
        });
      } catch (error) {
        retireSession(activeChild, error);
      }
    }
  }

  async function call(method, param, { signal, timeoutMs = RPC_TIMEOUT_MS, priority = "normal" } = {}) {
    if (signal?.aborted) throw abortError(signal);
    const ready = ensureStarted();
    const target = child;
    await ready;
    if (signal?.aborted) throw abortError(signal);
    if (child !== target) throw new Error("PowerPoint thumbnail sidecar stopped");
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(new PptxThumbnailClosedError());
        return;
      }
      if (
        !child ||
        child.killed ||
        child.exitCode != null ||
        child.signalCode != null ||
        child.stdin.destroyed ||
        child.stdin.writableEnded
      ) {
        reject(new Error("PowerPoint thumbnail sidecar is not running"));
        return;
      }
      const targetQueue = priority === "high" ? rpcHighQueue : rpcNormalQueue;
      const item = {
        id: null,
        method,
        param,
        signal,
        timeoutMs,
        resolve,
        reject,
        dispatched: false,
        settled: false,
        detach: () => {},
      };
      const onAbort = () => {
        if (item.settled) return;
        item.settled = true;
        item.detach();
        if (!item.dispatched) {
          const idx = targetQueue.indexOf(item);
          if (idx >= 0) targetQueue.splice(idx, 1);
          reject(abortError(signal));
          return;
        }
        const entry = pending.get(item.id);
        if (entry) {
          pending.delete(item.id);
          clearTimeout(entry.timeout);
          activeRpcCount = Math.max(0, activeRpcCount - 1);
          notify("cancel", { id: item.id });
          pumpRpcQueue();
        }
        reject(abortError(signal));
      };
      item.detach = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      targetQueue.push(item);
      pumpRpcQueue();
    });
  }

  function notify(method, param) {
    if (
      closed ||
      !child ||
      child.killed ||
      child.exitCode != null ||
      child.signalCode != null ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      return;
    }
    const frame = `${JSON.stringify({ jsonrpc: "2.0", method, params: [param] })}\n`;
    try {
      child.stdin.write(frame, () => {});
    } catch {}
  }

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }

  function cacheSet(key, entry) {
    if (cacheMaxEntries <= 0 || cacheMaxBytes <= 0) return;
    const size = entry.data.byteLength;
    if (size > cacheMaxBytes) return;
    const existing = cache.get(key);
    if (existing) {
      cachedBytes -= existing.data.byteLength;
      cache.delete(key);
    }
    while (
      cache.size >= cacheMaxEntries ||
      (cache.size > 0 && cachedBytes + size > cacheMaxBytes)
    ) {
      const oldestKey = cache.keys().next().value;
      const evicted = cache.get(oldestKey);
      cache.delete(oldestKey);
      cachedBytes -= evicted.data.byteLength;
    }
    cache.set(key, entry);
    cachedBytes += size;
  }

  function clearCache() {
    cache.clear();
    cachedBytes = 0;
  }

  async function renderSlidePng(localPath, slideIndex = 0, width = 240, { signal } = {}) {
    const result = await call(
      "slide.render",
      {
        path: localPath,
        slideIndex: Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0,
        width: Number(width) > 0 ? Math.round(Number(width)) : 240,
        format: "png",
      },
      { signal },
    );
    return {
      data: result.data,
      mime: result.mime || "image/png",
      width: result.width,
      height: result.height,
    };
  }

  // A file stat cannot be interrupted. Keep its subscribers detachable so a
  // slow filesystem never holds cancelled protocol requests until it returns.
  function sharedRequest(records, key, signal, run) {
    if (closed) return Promise.reject(new PptxThumbnailClosedError());
    if (signal?.aborted) return Promise.reject(abortError(signal));
    let record = records.get(key);
    if (!record) {
      const controller = new AbortController();
      const waiters = new Set();
      const settle = (method, value) => {
        if (records.get(key) === record) records.delete(key);
        for (const waiter of waiters) {
          waiter.detach();
          waiter[method](value);
        }
        waiters.clear();
      };
      record = { waiters, cancel(error) {
        settle("reject", error);
        controller.abort(error);
      } };
      records.set(key, record);
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return run(controller.signal);
      }).then(
        value => settle("resolve", value),
        error => settle("reject", error),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, detach: () => signal?.removeEventListener("abort", onAbort) };
      const onAbort = () => {
        if (!record.waiters.delete(waiter)) return;
        waiter.detach();
        const error = abortError(signal);
        reject(error);
        if (!record.waiters.size) record.cancel(error);
      };
      record.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  function getOrRenderCachedSlide({ key, localPath, slideIndex, width, signal, version, stat }) {
    if (closed) return Promise.reject(new PptxThumbnailClosedError());
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const hit = cacheGet(key);
    if (hit) return Promise.resolve(hit);
    return sharedRequest(inflight, key, signal, async renderSignal => {
      const entry = await renderSlidePng(localPath, slideIndex, width, { signal: renderSignal });
      renderSignal.throwIfAborted();
      const after = await stat(localPath, { bigint: true });
      renderSignal.throwIfAborted();
      if (thumbnailFileVersion(after) !== version) throw new Error("Presentation changed while rendering");
      cacheSet(key, entry);
      return entry;
    });
  }

  function createProtocolHandler({ accessToken, pathForId, stat = statFile } = {}) {
    return async (request) => {
      const method = String(request?.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const parsed = parseEmsThumbnailUrl(request?.url);
      if (!parsed) {
        return new Response("Bad Request", { status: 400 });
      }
      if (!accessToken || parsed.token !== accessToken) {
        return new Response("Forbidden", { status: 403 });
      }
      const localPath = pathForId?.(parsed.mediaId);
      if (!localPath) {
        return new Response("Not Found", { status: 404 });
      }
      if (request?.signal?.aborted) {
        return new Response("Aborted", { status: 499 });
      }
      const started = performance.now();
      let info;
      try {
        info = await sharedRequest(inflightStats, localPath, request?.signal,
          async () => stat(localPath, { bigint: true }));
      } catch {
        if (request?.signal?.aborted) return new Response("Aborted", { status: 499 });
        if (closed) return new Response("Service closed", { status: 503 });
        return new Response("Not Found", { status: 404 });
      }
      if (!info?.isFile?.()) {
        return new Response("Not Found", { status: 404 });
      }
      const version = thumbnailFileVersion(info);
      const key = `${localPath}\0${version}\0${parsed.slideIndex}\0${parsed.width}`;
      try {
        const ready = performance.now();
        const entry = await getOrRenderCachedSlide({
          key,
          version,
          stat,
          localPath,
          slideIndex: parsed.slideIndex,
          width: parsed.width,
          signal: request?.signal,
        });
        return new Response(method === "HEAD" ? null : entry.data, {
          status: 200,
          headers: {
            "Server-Timing": `stat;dur=${(ready - started).toFixed(1)}, thumbnail;dur=${(performance.now() - ready).toFixed(1)}`,
            "Timing-Allow-Origin": "*",
            "Content-Type": entry.mime,
            "Content-Length": String(entry.data.byteLength),
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
            "Cross-Origin-Resource-Policy": "cross-origin",
            "X-Slide-Width": String(entry.width),
            "X-Slide-Height": String(entry.height),
          },
        });
      } catch (error) {
        if (request?.signal?.aborted || error?.name === "AbortError") {
          return new Response("Aborted", { status: 499 });
        }
        if (closed) return new Response("Service closed", { status: 503 });
        if (/does not exist|ENOENT|Failed to read/i.test(String(error?.message || ""))) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response("Thumbnail render failed", { status: 500 });
      }
    };
  }

  return {
    renderSlidePng,
    createProtocolHandler,
    warm() {
      if (!closed) void ensureStarted().catch(() => {});
    },
    async renderRemoteSlide(localPath, index) {
      const result = await call(
        "slide.render",
        {
          path: localPath,
          slideIndex: Number.isInteger(index) && index >= 0 ? index : 0,
          maxWidth: THUMBNAIL_BOX.width,
          maxHeight: THUMBNAIL_BOX.height,
          format: "jpeg",
          quality: THUMBNAIL_QUALITY,
          maxBytes: REMOTE_THUMBNAIL_MAX_BYTES,
          background: "white",
          priority: "high",
        },
        { priority: "high" },
      );
      return result.data;
    },
    async renderStageImage(localPath) {
      const result = await call(
        "image.encode",
        {
          path: localPath,
          maxWidth: 640,
          maxHeight: 4096,
          quality: 86,
          background: "black",
          priority: "high",
        },
        { priority: "high" },
      );
      return result.data;
    },
    async renderRemoteImage(localPath) {
      const result = await call(
        "image.encode",
        {
          path: localPath,
          maxWidth: THUMBNAIL_BOX.width,
          maxHeight: THUMBNAIL_BOX.height,
          quality: THUMBNAIL_QUALITY,
          maxBytes: REMOTE_THUMBNAIL_MAX_BYTES,
          background: "white",
          priority: "high",
        },
        { priority: "high" },
      );
      return result.data;
    },
    async encodeRemoteCover(bytes) {
      const result = await call(
        "image.encode",
        {
          bytesBase64: bytesToBase64(bytes),
          maxWidth: THUMBNAIL_BOX.width,
          maxHeight: THUMBNAIL_BOX.height,
          quality: THUMBNAIL_QUALITY,
          maxBytes: REMOTE_THUMBNAIL_MAX_BYTES,
          background: "white",
          priority: "high",
        },
        { priority: "high" },
      );
      return result.data;
    },
    cacheStats: () => ({ entries: cache.size, bytes: cachedBytes }),
    clearCache,
    destroy() {
      if (closed) return;
      closed = true;
      for (const records of [inflight, inflightStats]) {
        for (const record of records.values()) record.cancel(new PptxThumbnailClosedError());
      }
      clearCache();
      const currentChild = child;
      reset(new PptxThumbnailClosedError());
      if (
        currentChild &&
        !currentChild.killed &&
        currentChild.exitCode == null &&
        currentChild.signalCode == null
      ) {
        try {
          currentChild.kill();
        } catch {}
      }
    },
  };
}
