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

/**
 * `ems-media://` protocol: range-capable streaming of local PowerPoint files and MP4-family video
 * with an optional virtual `stss` overlay (see mp4-sync-fix.mjs).
 *
 * The handler streams the ORIGINAL file and replaces only the bytes of the
 * video track's `stss` box with a same-length patch, so Chromium never seeks
 * to a non-IDR "keyframe". Files that need no repair are served unchanged
 * through the same Range implementation. Large PowerPoint decks stream in
 * 4 MiB chunks so disk reads overlap delivery to the playback frame.
 */

import { watch as watchPath } from "node:fs";
import { open, stat as statPath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { EMS_APP_ORIGIN } from "../shared/app-local-url.mjs";
import {
  analyzeMp4SyncSamples,
  fileIdentityMatches,
  peekResolvedMp4SyncSamples,
  prewarmMp4SyncSamples,
} from "./mp4-sync-fix.mjs";
import {
  EMS_MEDIA_POWERPOINT_EXTENSION_RE,
  EMS_MEDIA_SCHEME,
  EMS_MEDIA_VIDEO_EXTENSION_RE,
  EMS_THUMBNAIL_SCHEME,
  isEmsMediaEligiblePath,
  parseEmsMediaUrl,
  registeredMediaIdToEmsMediaUrl,
} from "../shared/ems-media-url.mjs";

export { EMS_MEDIA_SCHEME, EMS_THUMBNAIL_SCHEME };

/**
 * - standard/secure: a normal hierarchical, potentially-trustworthy origin.
 * - stream: required for media elements to issue Range requests.
 * - corsEnabled + supportFetchAPI: lets elements with `crossorigin` (Web Audio,
 *   captureStream, canvas readback) load the clip CORS-approved.
 * - bypassCSP: page CSPs list file:/self/* but not custom schemes; the scheme
 *   only ever serves registered media files, so it does not need CSP gating.
 */
export const EMS_MEDIA_SCHEME_PRIVILEGES = Object.freeze({
  standard: true,
  secure: true,
  supportFetchAPI: true,
  stream: true,
  corsEnabled: true,
  bypassCSP: true,
});

export const EMS_MEDIA_STREAM_CHUNK_BYTES = 512 * 1024;
export const EMS_MEDIA_STREAM_HIGH_WATER_MARK = 2;
/**
 * Maximum byte span served via a single inline `pread` into `new Response(bytes)`.
 * Covers MP4 `ftyp`/`moov`/`stss` probes, `.pptx` 65 KiB ZIP tails, central
 * directories, and slide XML/relationship entries without delaying TTFB on
 * multi-megabyte assets.
 */
export const EMS_MEDIA_FAST_INLINE_RANGE_BYTES = 128 * 1024;

/** Chunk size for PowerPoint reads, including large full-deck requests. */
export const EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES = 4096 * 1024;

/** Video ranges stay on the video stream chunk. PowerPoint ranges use the larger chunk. */
export function emsMediaRangeChunkBytes(filePath) {
  return EMS_MEDIA_POWERPOINT_EXTENSION_RE.test(filePath)
    ? EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES
    : EMS_MEDIA_STREAM_CHUNK_BYTES;
}

export const EMS_THUMBNAIL_SCHEME_PRIVILEGES = Object.freeze({
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  bypassCSP: true,
});

/** Must be called before `app.whenReady()`. */
export function registerEmsMediaSchemePrivileges(protocol, extraSchemes = []) {
  protocol.registerSchemesAsPrivileged([
    { scheme: EMS_MEDIA_SCHEME, privileges: { ...EMS_MEDIA_SCHEME_PRIVILEGES } },
    { scheme: EMS_THUMBNAIL_SCHEME, privileges: { ...EMS_THUMBNAIL_SCHEME_PRIVILEGES } },
    ...extraSchemes,
  ]);
}

/** Per-launch secret placed in every ems-media URL host. */
export function createEmsMediaAccessToken() {
  return `e${randomBytes(16).toString("hex")}`;
}

/**
 * Per-launch registry behind opaque ems-media URLs. Registration is kept in
 * the trusted main process; the protocol never accepts a path from a URL.
 */
export function createEmsMediaPathRegistry({
  accessToken = createEmsMediaAccessToken(),
  platform = process.platform,
  prewarm = false,
  onRegister = null,
  recentCapacity = 256,
} = {}) {
  const pathToId = new Map();
  const idToPath = new Map();
  const inFlightPrewarms = new Set();
  const ringCapacity = Number.isFinite(recentCapacity) ? Math.max(0, Math.trunc(recentCapacity)) : 0;
  const recentRing = new Array(ringCapacity);
  const inRing = new Set();
  let recentWriteIndex = 0;
  let recentCount = 0;
  const impl = platform === "win32" ? path.win32 : path.posix;
  const prewarmFn = typeof prewarm === "function"
    ? prewarm
    : prewarm === true
      ? prewarmMp4SyncSamples
      : null;

  const recordRecentEntry = (filePath, url) => {
    if (ringCapacity <= 0 || !url || inRing.has(filePath)) return;
    if (recentCount === ringCapacity) {
      inRing.delete(recentRing[recentWriteIndex][0]);
    } else {
      recentCount += 1;
    }
    recentRing[recentWriteIndex] = [filePath, url];
    inRing.add(filePath);
    recentWriteIndex = (recentWriteIndex + 1) % ringCapacity;
  };

  const registerPath = (candidate, options = undefined) => {
    if (typeof candidate !== "string" || candidate.length === 0) return "";
    const filePath = nativePathFromEmsMediaPath(candidate, platform);
    if (!filePath || !isEmsMediaEligiblePath(filePath)) return "";
    let mediaId = pathToId.get(filePath);
    const isNew = !mediaId;
    if (isNew) {
      do {
        mediaId = randomBytes(18).toString("base64url");
      } while (idToPath.has(mediaId));
      pathToId.set(filePath, mediaId);
      idToPath.set(mediaId, filePath);
    }
    const url = registeredMediaIdToEmsMediaUrl(mediaId, impl.basename(filePath), accessToken);
    recordRecentEntry(filePath, url);
    const allowPrewarm = options?.prewarm !== undefined ? Boolean(options.prewarm) : Boolean(prewarmFn);
    if (allowPrewarm && prewarmFn && !inFlightPrewarms.has(filePath) && EMS_MEDIA_VIDEO_EXTENSION_RE.test(filePath)) {
      inFlightPrewarms.add(filePath);
      try {
        void Promise.resolve(prewarmFn(filePath))
          .catch(() => {})
          .finally(() => inFlightPrewarms.delete(filePath));
      } catch {
        inFlightPrewarms.delete(filePath);
      }
    }
    if (typeof onRegister === "function" && url) {
      try {
        onRegister({ filePath, candidate, url, isNew, options });
      } catch {}
    }
    return url;
  };

  const pathForId = (mediaId) => idToPath.get(mediaId) || "";
  const pathForUrl = (url) => {
    const parsed = parseEmsMediaUrl(url);
    if (!parsed || parsed.token !== accessToken) return "";
    return pathForId(parsed.mediaId);
  };
  const entries = () =>
    Array.from(pathToId.entries(), ([filePath, mediaId]) => [
      filePath,
      registeredMediaIdToEmsMediaUrl(mediaId, impl.basename(filePath), accessToken),
    ]);
  const recentEntries = (limit = ringCapacity) => {
    if (ringCapacity <= 0 || recentCount === 0) return [];
    const normalizedLimit = limit === Infinity
      ? recentCount
      : Number.isFinite(limit)
        ? Math.trunc(limit)
        : 0;
    const count = Math.max(0, Math.min(recentCount, normalizedLimit));
    const out = new Array(count);
    const start = (recentWriteIndex + ringCapacity - count) % ringCapacity;
    for (let i = 0; i < count; i++) {
      out[i] = recentRing[(start + i) % ringCapacity];
    }
    return out;
  };

  return Object.freeze({ accessToken, registerPath, pathForId, pathForUrl, entries, recentEntries });
}

// ---------------------------------------------------------------------------
// HTTP-like helpers
// ---------------------------------------------------------------------------

/**
 * Interpret a `Range` request header against a resource of `size` bytes.
 * Multi-range and malformed headers are ignored (served as 200), which RFC
 * 9110 permits; Chromium's media stack only ever sends a single range.
 * @returns {{kind: "full"} | {kind: "partial", start: number, end: number} | {kind: "unsatisfiable"}}
 */
export function parseByteRange(header, size) {
  if (typeof header !== "string") return { kind: "full" };
  const value = header.trim();
  const match = value.match(/^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/i);
  if (!match || value.includes(",")) return { kind: "full" };
  const [, firstText, lastText] = match;
  if (firstText === "" && lastText === "") return { kind: "full" };
  if (firstText === "") {
    const suffix = Number(lastText);
    if (!Number.isSafeInteger(suffix)) return { kind: "full" };
    if (suffix === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(firstText);
  const requestedEnd = lastText === "" ? Infinity : Number(lastText);
  if (!Number.isSafeInteger(start) || (lastText !== "" && !Number.isSafeInteger(requestedEnd))) return { kind: "full" };
  // A closed range whose last byte precedes its first is invalid, so ignored.
  if (requestedEnd < start) return { kind: "full" };
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "partial", start, end: Math.min(requestedEnd, size - 1) };
}

/** Copy the part of `patch` (living at file offset `patchOffset`) that overlaps `chunk`. */
export function overlayPatch(chunk, chunkStart, chunkLength, patchOffset, patch) {
  if (!patch || patch.length === 0) return;
  const overlapStart = Math.max(chunkStart, patchOffset);
  const overlapEnd = Math.min(chunkStart + chunkLength, patchOffset + patch.length);
  if (overlapStart < overlapEnd) {
    patch.copy(chunk, overlapStart - chunkStart, overlapStart - patchOffset, overlapEnd - patchOffset);
  }
}

/**
 * Read all of `filePath` in one pass. `expected` is the stat captured before
 * the response headers were chosen. The open handle is checked against it,
 * and so is the handle after the read, so a rewrite is not returned as a 200.
 */
export async function readWholeFile(filePath, expected) {
  const fh = await open(filePath, "r");
  try {
    const opened = await fh.stat();
    if (!fileIdentityMatches(opened, expected)) {
      throw new Error(`ems-media: ${filePath} changed while it was being served`);
    }
    const bytes = await fh.readFile();
    const after = await fh.stat();
    if (!fileIdentityMatches(after, expected) || bytes.length !== expected.size) {
      throw new Error(`ems-media: ${filePath} changed while it was being served`);
    }
    return bytes;
  } finally {
    await fh.close();
  }
}

export function emsMediaContentType(filePath) {
  if (/\.pptx$/i.test(filePath)) return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (/\.ppt$/i.test(filePath)) return "application/vnd.ms-powerpoint";
  return /\.mov$/i.test(filePath) ? "video/quicktime" : "video/mp4";
}

const activeFileHandlePoolRefs = new Set();

function registerPoolRef(pool) {
  for (const ref of activeFileHandlePoolRefs) {
    if (!ref.deref()) activeFileHandlePoolRefs.delete(ref);
  }
  activeFileHandlePoolRefs.add(new WeakRef(pool));
}

/**
 * Short-lived LRU pool of read-only FileHandles so burst Range requests (video
 * seeks and PowerPoint ZIP entry reads) avoid repeated `open`/`close`/`stat` churn.
 */
export function createEmsMediaFileHandlePool({
  maxHandles = 16,
  idleTtlMs = 15_000,
  statFreshnessMs = 200,
} = {}) {
  const entries = new Map();
  const opening = new Map();
  const inFlightStats = new Map();
  let poolGeneration = 0;

  const clearIdleTimer = (entry) => {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };

  const finalizeClose = (entry) => {
    if (entry.closed) return;
    entry.closed = true;
    clearIdleTimer(entry);
    try {
      entry.watcher?.close?.();
    } catch {}
    entry.watcher = null;
    const handle = entry.fh;
    entry.fh = null;
    if (handle) void handle.close().catch(() => {});
  };

  const evictEntry = (entry) => {
    if (!entry.evicted) {
      entry.evicted = true;
      if (entries.get(entry.filePath) === entry) {
        entries.delete(entry.filePath);
      }
    }
    clearIdleTimer(entry);
    try {
      entry.watcher?.close?.();
    } catch {}
    entry.watcher = null;
    if (entry.refCount <= 0 && entry.pendingWaiters <= 0) {
      finalizeClose(entry);
    }
  };

  const armIdleTimer = (entry) => {
    clearIdleTimer(entry);
    if (entry.evicted || entry.closed || entry.refCount > 0 || entry.pendingWaiters > 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.refCount <= 0 && entry.pendingWaiters <= 0) evictEntry(entry);
    }, idleTtlMs);
    entry.idleTimer.unref?.();
  };

  const makeLease = (entry) => {
    clearIdleTimer(entry);
    entry.refCount += 1;
    let released = false;
    return {
      fh: entry.fh,
      stat: entry.stat,
      isStale: () => entry.stale,
      async release() {
        if (released) return;
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        if (entry.refCount === 0 && entry.pendingWaiters <= 0) {
          if (entry.evicted || entry.stale) {
            finalizeClose(entry);
          } else {
            armIdleTimer(entry);
          }
        }
      },
    };
  };

  /**
   * Synchronously return a recently verified `fs.Stats` when an active kernel
   * watcher (`fs.watch`) guards `filePath` and has reported no modifications,
   * eliminating redundant `statPath` main-thread/libuv round-trips during bursts.
   */
  const peekFreshStat = (filePath) => {
    if (statFreshnessMs <= 0) return null;
    const existing = entries.get(filePath);
    if (
      existing
      && !existing.evicted
      && !existing.closed
      && !existing.stale
      && existing.watcher !== null
      && performance.now() - existing.statVerifiedAt <= statFreshnessMs
    ) {
      return existing.stat;
    }
    return null;
  };

  /** Coalesce concurrent `statPath` syscalls during cold request bursts. */
  const resolveStat = (filePath) => {
    const fresh = peekFreshStat(filePath);
    if (fresh) return fresh;
    let pending = inFlightStats.get(filePath);
    if (!pending) {
      pending = statPath(filePath).then(
        (info) => {
          if (inFlightStats.get(filePath) !== pending) return info;
          const existing = entries.get(filePath);
          if (existing && !existing.evicted && !existing.closed) {
            if (!existing.stale && fileIdentityMatches(info, existing.stat)) {
              existing.statVerifiedAt = performance.now();
            } else if (!fileIdentityMatches(info, existing.stat)) {
              evictEntry(existing);
            }
          }
          return info;
        },
      ).finally(() => {
        if (inFlightStats.get(filePath) === pending) {
          inFlightStats.delete(filePath);
        }
      });
      inFlightStats.set(filePath, pending);
    }
    return pending;
  };

  const acquireSync = (filePath, expectedIdentity = null, matchesIdentity = fileIdentityMatches) => {
    const existing = entries.get(filePath);
    if (existing && !existing.evicted && !existing.closed) {
      if (!existing.stale && (!expectedIdentity || matchesIdentity(existing.stat, expectedIdentity))) {
        entries.delete(filePath);
        entries.set(filePath, existing);
        return makeLease(existing);
      }
      evictEntry(existing);
    }
    return null;
  };

  const acquire = async (filePath, expectedIdentity = null, matchesIdentity = fileIdentityMatches) => {
    const warmLease = acquireSync(filePath, expectedIdentity, matchesIdentity);
    if (warmLease) return warmLease;

    let pendingState = opening.get(filePath);
    if (!pendingState) {
      const openGen = poolGeneration;
      const state = { waiters: 0, promise: null, entry: null };
      state.promise = (async () => {
        const fh = await open(filePath, "r");
        try {
          const stat = await fh.stat();
          const entry = {
            filePath,
            fh,
            stat,
            statVerifiedAt: performance.now(),
            watcher: null,
            refCount: 0,
            pendingWaiters: state.waiters,
            stale: false,
            evicted: openGen !== poolGeneration,
            closed: false,
            idleTimer: null,
          };
          if (!entry.evicted) {
            try {
              entry.watcher = watchPath(filePath, { persistent: false }, () => {
                entry.stale = true;
                evictEntry(entry);
              });
              entry.watcher.on?.("error", () => {
                entry.stale = true;
                evictEntry(entry);
              });
            } catch {}
            const prior = entries.get(filePath);
            if (prior && prior !== entry) evictEntry(prior);
            entries.set(filePath, entry);
            while (entries.size > maxHandles) {
              const oldest = entries.values().next().value;
              if (!oldest || oldest === entry) break;
              evictEntry(oldest);
            }
          }
          entry.pendingWaiters = state.waiters;
          state.entry = entry;
          return entry;
        } catch (error) {
          await fh.close().catch(() => {});
          throw error;
        }
      })().finally(() => {
        if (opening.get(filePath) === state) {
          opening.delete(filePath);
        }
      });
      pendingState = state;
      opening.set(filePath, pendingState);
    }

    pendingState.waiters += 1;
    if (pendingState.entry) pendingState.entry.pendingWaiters += 1;
    let entry;
    try {
      entry = await pendingState.promise;
    } catch (error) {
      pendingState.waiters = Math.max(0, pendingState.waiters - 1);
      if (pendingState.entry) {
        pendingState.entry.pendingWaiters = Math.max(0, pendingState.entry.pendingWaiters - 1);
      }
      throw error;
    }

    try {
      if (expectedIdentity && !matchesIdentity(entry.stat, expectedIdentity)) {
        throw new Error(`ems-media: ${filePath} changed while it was being served`);
      }
      if (entry.evicted || entry.closed) {
        const fh = await open(filePath, "r");
        try {
          const stat = await fh.stat();
          if (expectedIdentity && !matchesIdentity(stat, expectedIdentity)) {
            throw new Error(`ems-media: ${filePath} changed while it was being served`);
          }
          let released = false;
          return {
            fh,
            stat,
            isStale: () => false,
            async release() {
              if (released) return;
              released = true;
              await fh.close().catch(() => {});
            },
          };
        } catch (error) {
          await fh.close().catch(() => {});
          throw error;
        }
      }
      entries.delete(filePath);
      entries.set(filePath, entry);
      return makeLease(entry);
    } finally {
      pendingState.waiters = Math.max(0, pendingState.waiters - 1);
      entry.pendingWaiters = Math.max(0, entry.pendingWaiters - 1);
      if (entry.refCount === 0 && entry.pendingWaiters === 0) {
        if (entry.evicted || entry.stale) {
          finalizeClose(entry);
        } else {
          armIdleTimer(entry);
        }
      }
    }
  };

  const closeAll = () => {
    poolGeneration += 1;
    // Old waiters can still finish, but must not supply the next generation.
    opening.clear();
    inFlightStats.clear();
    for (const entry of [...entries.values()]) {
      evictEntry(entry);
    }
  };

  const pool = Object.freeze({
    acquire,
    acquireSync,
    peekFreshStat,
    resolveStat,
    closeAll,
    size: () => entries.size,
  });
  registerPoolRef(pool);
  return pool;
}

/** Close all idle pooled FileHandles (useful on shutdown or before temp-dir removal on Windows). */
export function clearEmsMediaFileHandlePools() {
  for (const ref of activeFileHandlePoolRefs) {
    const pool = ref.deref();
    if (pool) {
      pool.closeAll();
    } else {
      activeFileHandlePoolRefs.delete(ref);
    }
  }
}

function rangeOverlapsPatch(start, length, patchOffset, patch) {
  if (!patch || patch.length === 0 || length <= 0) return false;
  return start < patchOffset + patch.length && start + length > patchOffset;
}

/**
 * Single-`pread` fast path for bounded ranges (`<= EMS_MEDIA_FAST_INLINE_RANGE_BYTES`),
 * avoiding `ReadableStream` state-machine and multi-pull overhead on small probes
 * and individual PowerPoint XML / directory reads.
 */
async function readFileRangeBytes({
  handlePool,
  filePath,
  start,
  end,
  expectedInfo,
  verifyFinalRead = false,
  patchOffset = 0,
  patch = null,
}) {
  const length = end - start + 1;
  const lease = handlePool.acquireSync?.(filePath, expectedInfo)
    || await handlePool.acquire(filePath, expectedInfo);
  try {
    const chunk = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await lease.fh.read(chunk, filled, length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled !== length) {
      throw new Error(`ems-media: ${filePath} changed while it was being served`);
    }
    const overlapsPatch = rangeOverlapsPatch(start, filled, patchOffset, patch);
    const reachesFileEnd = start + filled >= expectedInfo.size;
    const mustVerifyAfterRead =
      verifyFinalRead
      || overlapsPatch
      || (Boolean(patch && patch.length > 0) && reachesFileEnd)
      || lease.isStale();
    if (mustVerifyAfterRead && !fileIdentityMatches(await lease.fh.stat(), expectedInfo)) {
      throw new Error(`ems-media: ${filePath} changed while it was being served`);
    }
    overlayPatch(chunk, start, filled, patchOffset, patch);
    return new Uint8Array(chunk.buffer, chunk.byteOffset, filled);
  } finally {
    await lease.release();
  }
}

/**
 * Stream `[start, end]` (inclusive) of `filePath`, overlaying the optional
 * patch. The file's size and mtime are re-checked when the stream opens; a
 * mismatch or an unexpected EOF errors the stream instead of mixing stale
 * patch metadata with new payload bytes.
 */
export function createFileRangeStream({
  filePath,
  start,
  end,
  expectedSize,
  expectedMtimeMs,
  expectedCtimeMs,
  expectedIno,
  expectedDev,
  patchOffset = 0,
  verifyFinalRead = false,
  patch = null,
  chunkBytes = EMS_MEDIA_STREAM_CHUNK_BYTES,
  handlePool = null,
  signal,
}) {
  let fh = null;
  let lease = null;
  let onAbort;
  let position = start;
  let closed = false;
  const expectedIdentity = {
    size: expectedSize,
    mtimeMs: expectedMtimeMs,
    ctimeMs: expectedCtimeMs,
    ino: expectedIno,
    dev: expectedDev,
  };
  const identityMatches = (info) => {
    // Keep the helper independently useful in tests/callers that only provide
    // the historical size + mtime fields, while production supplies all five.
    if (expectedCtimeMs == null || expectedIno == null || expectedDev == null) {
      return info.size === expectedSize
        && (expectedMtimeMs == null || info.mtimeMs === expectedMtimeMs);
    }
    return fileIdentityMatches(info, expectedIdentity);
  };
  const closeHandle = async () => {
    if (closed) return;
    closed = true;
    if (onAbort) signal.removeEventListener("abort", onAbort);
    const activeLease = lease;
    const handle = fh;
    lease = null;
    fh = null;
    if (activeLease) {
      await activeLease.release().catch(() => {});
    } else if (handle) {
      await handle.close().catch(() => {});
    }
  };
  return new ReadableStream({
    async start(controller) {
      if (signal) {
        onAbort = () => {
          controller.error(signal.reason);
          void closeHandle();
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        if (handlePool) {
          const acquired = await handlePool.acquire(filePath, expectedIdentity, identityMatches);
          if (closed) return acquired.release();
          lease = acquired;
          fh = acquired.fh;
          return;
        }
        const handle = await open(filePath, "r");
        if (closed) return handle.close();
        fh = handle;
        if (!identityMatches(await handle.stat())) {
          throw new Error(`ems-media: ${filePath} changed while it was being served`);
        }
      } catch (error) {
        await closeHandle();
        throw error;
      }
    },
    async pull(controller) {
      try {
        if (position > end) {
          controller.close();
          return closeHandle();
        }
        const length = Math.min(chunkBytes, end - position + 1);
        const chunk = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await fh.read(chunk, filled, length - filled, position + filled);
          if (closed) return;
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (filled === 0) throw new Error(`ems-media: unexpected end of ${filePath}`);
        // A chosen metadata patch must never be combined with bytes from an
        // in-place rewrite. Verify whenever a chunk overlaps the patched stss
        // region, reaches the final read of the requested span, or the file
        // watcher flagged a mutation — avoiding thousands of redundant `fstat`
        // syscalls across multi-gigabyte unpatched `mdat` media runs.
        const isFinalChunk = position + filled > end;
        const overlapsPatch = rangeOverlapsPatch(position, filled, patchOffset, patch);
        const mustVerify =
          overlapsPatch
          || ((Boolean(patch) || verifyFinalRead) && isFinalChunk)
          || Boolean(lease?.isStale?.());
        if (mustVerify && !identityMatches(await fh.stat())) {
          throw new Error(`ems-media: ${filePath} changed while it was being served`);
        }
        if (closed) return;
        overlayPatch(chunk, position, filled, patchOffset, patch);
        position += filled;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, filled));
        if (isFinalChunk) {
          controller.close();
          await closeHandle();
        }
      } catch (error) {
        await closeHandle();
        controller.error(error);
      }
    },
    async cancel() {
      await closeHandle();
    },
  }, { highWaterMark: EMS_MEDIA_STREAM_HIGH_WATER_MARK });
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

function textResponse(status, message, extraHeaders = {}) {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
  });
}

/** Normalize a registered path to a native absolute path, or "". */
export function nativePathFromEmsMediaPath(localPath, platform = process.platform) {
  if (!localPath || localPath.includes("\0")) return "";
  const impl = platform === "win32" ? path.win32 : path.posix;
  if (platform !== "win32" && /^(?:[a-z]:\/|\/\/)/i.test(localPath)) return "";
  const native = impl.normalize(platform === "win32" ? localPath.replace(/\//g, "\\") : localPath);
  return impl.isAbsolute(native) ? native : "";
}

/**
 * Allow the EMS app, file-based viewers and requests without an Origin
 * (plain no-cors media loads). The token and media ID are always required.
 */
function isAllowedRequestOrigin(origin) {
  if (origin == null || origin === "") return true;
  return origin === EMS_APP_ORIGIN || origin === "null" || origin === "file://";
}

/**
 * Create a `protocol.handle` callback for the ems-media scheme.
 * @param {{
 *   accessToken: string,
 *   pathForMediaId: (mediaId: string) => string,
 *   analyze?: typeof analyzeMp4SyncSamples,
 *   logger?: Pick<Console, "info" | "warn">,
 *   platform?: string,
 *   handlePool?: ReturnType<typeof createEmsMediaFileHandlePool> | null,
 *   nativeFileFetch?: ((fileUrl: string, init?: RequestInit) => Promise<Response>) | null,
 * }} options
 */
export function createEmsMediaProtocolHandler({
  accessToken,
  pathForMediaId,
  analyze = analyzeMp4SyncSamples,
  logger = console,
  platform = process.platform,
  handlePool = createEmsMediaFileHandlePool(),
  nativeFileFetch = null,
} = {}) {
  const reportedRepairs = new Set();
  const useDefaultAnalyzer = analyze === analyzeMp4SyncSamples;
  return async function handleEmsMediaRequest(request) {
    const method = request.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      return textResponse(405, "Method not allowed", { Allow: "GET, HEAD" });
    }
    const parsed = parseEmsMediaUrl(request.url);
    if (!parsed || parsed.token !== accessToken) return textResponse(403, "Forbidden");
    const origin = request.headers.get("origin");
    if (!isAllowedRequestOrigin(origin)) return textResponse(403, "Forbidden");
    const registeredPath = typeof pathForMediaId === "function" ? pathForMediaId(parsed.mediaId) : "";
    const filePath = nativePathFromEmsMediaPath(registeredPath, platform);
    if (!filePath || !isEmsMediaEligiblePath(filePath)) return textResponse(404, "Not found");
    if (request.signal?.aborted) return new Response(null, { status: 499 });

    let info = handlePool?.peekFreshStat?.(filePath) ?? null;
    if (!info) {
      try {
        info = handlePool?.resolveStat ? await handlePool.resolveStat(filePath) : await statPath(filePath);
      } catch {
        return textResponse(404, "Not found");
      }
    }
    if (!info.isFile()) return textResponse(404, "Not found");

    const isPowerPoint = EMS_MEDIA_POWERPOINT_EXTENSION_RE.test(filePath);
    let analysis = null;
    if (!isPowerPoint && EMS_MEDIA_VIDEO_EXTENSION_RE.test(filePath)) {
      const cached = useDefaultAnalyzer ? peekResolvedMp4SyncSamples(filePath, info) : null;
      analysis = cached
        ? cached.value
        : await analyze(filePath, info, {
            onError: (error) => logger?.warn?.(`ems-media: could not analyse ${filePath}; serving it unmodified:`, error?.message || error),
          });
    }
    if (request.signal?.aborted) return new Response(null, { status: 499 });
    const patch = analysis && fileIdentityMatches(info, analysis) ? analysis : null;
    if (patch && !reportedRepairs.has(filePath)) {
      if (reportedRepairs.size >= 1024) {
        reportedRepairs.delete(reportedRepairs.values().next().value);
      }
      reportedRepairs.add(filePath);
      logger?.info?.(
        `ems-media: limiting seek points of ${filePath} to real IDR frames (${patch.originalSyncCount} -> ${patch.idrSyncCount} sync samples)`,
      );
    }

    const size = info.size;
    const range = parseByteRange(request.headers.get("range"), size);
    const version = isPowerPoint
      ? [size, info.mtimeMs, info.ctimeMs, info.dev, info.ino].join("-")
      : `${size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}`;
    const headers = {
      "Content-Type": emsMediaContentType(filePath),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
      ETag: `"${version}-${patch ? "p" : "o"}"`,
      "Last-Modified": new Date(info.mtimeMs).toUTCString(),
      "Access-Control-Allow-Origin": origin || "*",
      "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range, ETag",
      "Cross-Origin-Resource-Policy": "cross-origin",
      Vary: "Origin",
    };
    if (range.kind === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    }
    const start = range.kind === "partial" ? range.start : 0;
    const end = range.kind === "partial" ? range.end : size - 1;
    const rangeLength = Math.max(0, end - start + 1);
    const status = range.kind === "partial" ? 206 : 200;
    headers["Content-Length"] = String(rangeLength);
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    if (method === "HEAD" || size === 0) {
      return new Response(null, { status, headers });
    }

    const fullDeck = range.kind === "full" && isPowerPoint;
    const chunkBytes = emsMediaRangeChunkBytes(filePath);
    const patchOffset = patch?.stssOffset ?? 0;
    const patchBytes = patch?.patchBytes ?? null;

    // Small ranges (<= 128 KiB: MP4 header/moov/stss probes, .pptx 65 KiB ZIP
    // tails, central directories, and XML/rels entries) resolve in one pooled
    // `pread` without ReadableStream or URLLoader setup overhead.
    if (handlePool && rangeLength <= EMS_MEDIA_FAST_INLINE_RANGE_BYTES) {
      try {
        const bytes = await readFileRangeBytes({
          handlePool,
          filePath,
          start,
          end,
          expectedInfo: info,
          verifyFinalRead: fullDeck,
          patchOffset,
          patch: patchBytes,
        });
        return new Response(bytes, { status, headers });
      } catch (error) {
        if (error?.code === "ENOENT") return textResponse(404, "Not found");
        throw error;
      }
    }

    // Medium/large unpatched streams (> 128 KiB: clean video playback/seeks AND
    // multi-megabyte PowerPoint 206 slide image/media ranges) stream straight
    // through Chromium's C++ FileURLLoader Mojo pipe off the V8 main thread.
    if (typeof nativeFileFetch === "function" && !patch && !fullDeck) {
      try {
        const fileUrl = pathToFileURL(filePath).href;
        const fetchInit = {
          method: "GET",
          ...(range.kind === "partial" ? { headers: { Range: `bytes=${start}-${end}` } } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        };
        const upstream = await nativeFileFetch(fileUrl, fetchInit);
        if (request.signal?.aborted) {
          await upstream?.body?.cancel?.().catch(() => {});
          return new Response(null, { status: 499 });
        }
        const upstreamLen = upstream?.headers?.get?.("content-length");
        const upstreamRange = upstream?.headers?.get?.("content-range");
        const expectedContentRange = status === 206 ? `bytes ${start}-${end}/${size}` : null;
        if (
          upstream
          && upstream.status === status
          && upstream.body != null
          && (upstreamLen == null || upstreamLen === String(rangeLength))
          && (status !== 206 || upstreamRange == null || upstreamRange === expectedContentRange)
        ) {
          return new Response(upstream.body, { status, headers });
        }
        await upstream?.body?.cancel?.().catch(() => {});
      } catch {
        if (request.signal?.aborted) return new Response(null, { status: 499 });
        // Fall through to the JS range stream on other upstream loader errors.
      }
    }

    if (fullDeck && size <= EMS_MEDIA_POWERPOINT_RANGE_CHUNK_BYTES) {
      const bytes = await readWholeFile(filePath, info);
      return new Response(bytes, { status, headers });
    }

    const body = createFileRangeStream({
      filePath,
      start,
      end,
      expectedSize: size,
      expectedMtimeMs: info.mtimeMs,
      expectedCtimeMs: info.ctimeMs,
      expectedIno: info.ino,
      expectedDev: info.dev,
      verifyFinalRead: isPowerPoint,
      patchOffset,
      patch: patchBytes,
      chunkBytes,
      handlePool,
      signal: request.signal,
    });
    return new Response(body, { status, headers });
  };
}

/** Register the handler on `targetSession` once. */
export async function installEmsMediaProtocol(targetSession, handler) {
  const sessionProtocol = targetSession?.protocol;
  if (!sessionProtocol) return false;
  if (typeof sessionProtocol.isProtocolHandled === "function" && sessionProtocol.isProtocolHandled(EMS_MEDIA_SCHEME)) {
    return false;
  }
  await sessionProtocol.handle(EMS_MEDIA_SCHEME, handler);
  return true;
}
