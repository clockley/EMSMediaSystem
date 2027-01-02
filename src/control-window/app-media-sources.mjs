/*
Copyright (C) 2019-2024 Christian Lockley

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

import {
  classifyQueueMediaType, createLiveSource, isFileBackedMediaPath, normalizeLiveSource,
  pathToMediaUrl,
} from "../shared/app-media-utils.mjs";
import { createMediaWatchIdentityRegistry } from "../shared/media-watch-identity.mjs";
import { isEmbeddedScheduleItem } from "../shared/schedule-item-availability.mjs";
import {
  getCurrentProjectGuid, getCurrentProjectPath, queueItemLiveSource, queueItemNeedsDefaultSnapshotPin,
} from "./app-project-media.mjs";
import { isQueueItemBible, isQueueItemSong } from "./app-queue-items.mjs";
import { queueItemForPath } from "./app-queue-queries.mjs";
import { invoke } from "./app-renderer-bridge.mjs";
import { mediaQueue } from "./app-schedule-state.mjs";

const latestPreflightByItem = new WeakMap();

const mediaWatchIdentity = createMediaWatchIdentityRegistry();

function applyPinnedMediaSource(item, pinned, opts = {}) {
  if (!item || !pinned) return false;
  if (opts.request && !mediaPinStillCurrent(item, opts.request)) return false;
  const previousSnapshotId = item.liveSource?.snapshotId;
  const clearPendingMediaUpdate = opts.clearPendingMediaUpdate === true;
  if (item.pendingMediaUpdate && !clearPendingMediaUpdate) {
    return false;
  }
  let changed = false;
  if (typeof pinned.fileHash === "string" && item.fileHash !== pinned.fileHash) {
    item.fileHash = pinned.fileHash;
    changed = true;
  }
  if (typeof pinned.fileHashAlg === "string" && item.fileHashAlg !== pinned.fileHashAlg) {
    item.fileHashAlg = pinned.fileHashAlg;
    changed = true;
  }
  if (Number.isFinite(pinned.sizeBytes) && item.sizeBytes !== pinned.sizeBytes) {
    item.sizeBytes = pinned.sizeBytes;
    changed = true;
  }
  if (
    typeof pinned.modifiedTime === "string" &&
    item.modifiedTime !== pinned.modifiedTime
  ) {
    item.modifiedTime = pinned.modifiedTime;
    changed = true;
  }
  if (pinned.liveSource && typeof pinned.liveSource === "object") {
    const normalized = normalizeLiveSource(item.path, pinned.liveSource, {
      type: item.type || classifyQueueMediaType(item.path),
      originalPath: item.originalPath || item.path,
    });
    item.liveSource = normalized;
    changed = true;
  }
  if (clearPendingMediaUpdate && item.pendingMediaUpdate) {
    delete item.pendingMediaUpdate;
    changed = true;
  }
  if (clearPendingMediaUpdate && item.changedSinceSave) {
    item.changedSinceSave = false;
    changed = true;
  }
  if (item.missing) {
    item.missing = false;
    changed = true;
  }
  if (item.lastPreflightWarningFingerprint) {
    const nextSnapshotId =
      typeof pinned?.liveSource?.snapshotId === "string"
        ? pinned.liveSource.snapshotId
        : "";
    if (!nextSnapshotId || !previousSnapshotId || nextSnapshotId !== previousSnapshotId) {
      delete item.lastPreflightWarningFingerprint;
      changed = true;
    }
  }
  if (changed) invalidateQueueMediaChecks(item);
  return changed;
}

function invalidateQueueMediaChecks(item) {
  latestPreflightByItem.delete(item);
  // A queued notification can still carry the same path after a repin.
  if (mediaWatchIdentity.invalidate(item)) scheduleMediaWatchSync();
}

function mediaPinPayloadForItem(item, opts = {}) {
  if (
    !item ||
    isEmbeddedScheduleItem(item) ||
    !isFileBackedMediaPath(item.path)
  ) {
    return null;
  }
  const liveSource = queueItemLiveSource(item) || createLiveSource(item.path, {
    type: item.type || classifyQueueMediaType(item.path),
    originalPath: item.originalPath || item.path,
  });
  return {
    path: item.path,
    type: item.type || classifyQueueMediaType(item.path),
    projectPath: getCurrentProjectPath() || "",
    projectGuid: getCurrentProjectGuid(),
    liveSource: {
      ...liveSource,
      ...(opts.liveSource || {}),
    },
  };
}

let mediaWatchSyncTimer = null;

function scheduleMediaWatchSync() {
  if (mediaWatchSyncTimer !== null) {
    clearTimeout(mediaWatchSyncTimer);
  }
  mediaWatchSyncTimer = setTimeout(() => {
    mediaWatchSyncTimer = null;
    void syncMediaWatches().catch((err) =>
      console.error("register-media-watches failed:", err),
    );
  }, 250);
}

async function syncMediaWatches() {
  const watchItems = mediaQueue
    .map((item) => {
      if (isEmbeddedScheduleItem(item)) return null;
      const liveSource = queueItemLiveSource(item);
      if (!liveSource || liveSource.mode !== "linked") return null;
      const originalPath = liveSource.originalPath || item.path;
      if (!isFileBackedMediaPath(originalPath)) return null;
      return {
        queueItemId: mediaWatchIdentity.idFor(item),
        originalPath,
        pinnedFileHash: liveSource.pinnedFileHash || item.fileHash,
        pinnedSizeBytes: Number.isFinite(liveSource.pinnedSizeBytes)
          ? liveSource.pinnedSizeBytes
          : item.sizeBytes,
        pinnedMtimeMs: Number.isFinite(liveSource.pinnedMtimeMs)
          ? liveSource.pinnedMtimeMs
          : null,
        fileHash: item.fileHash,
        sizeBytes: item.sizeBytes,
      };
    })
    .filter(Boolean);
  await invoke("register-media-watches", watchItems);
}

function queueItemUsesPackagedMedia(item) {
  return queueItemLiveSource(item)?.mode === "packaged";
}

async function resolveQueueItemMediaPath(item) {
  if (!item || isQueueItemBible(item) || isQueueItemSong(item)) {
    return item?.path || "";
  }
  let payload;
  try {
    payload = mediaPinPayloadForItem(item);
    if (!payload) return item?.path || "";
    const liveSource = queueItemLiveSource(item);
    if (liveSource?.mode === "packaged") {
      return item.path;
    }
    if (!liveSource || queueItemNeedsDefaultSnapshotPin(item)) {
      const pinned = await invoke("pin-media-source", payload);
      if (!mediaPinStillCurrent(item, payload)) return resolveQueueItemMediaPath(item);
      if (applyPinnedMediaSource(item, pinned) &&
          typeof pinned?.resolvedPath === "string" && pinned.resolvedPath.length > 0) {
        return pinned.resolvedPath;
      }
      payload = mediaPinPayloadForItem(item);
      if (!payload) return item?.path || "";
    }
    const resolved = await invoke("resolve-staged-media-path", payload);
    return mediaPinStillCurrent(item, payload) ? resolved : resolveQueueItemMediaPath(item);
  } catch (err) {
    if (payload && !mediaPinStillCurrent(item, payload)) return resolveQueueItemMediaPath(item);
    console.error(`Failed to resolve staged media path ${item.path}:`, err);
    return item.path;
  }
}

// Relinking or approving a new revision keeps the queue item object. The
// liveSource object itself is normalized on reads, so compare its values.
function mediaPinStillCurrent(item, request) {
  return item.path === request.path && [
    "mode", "originalPath", "strategy", "stagingTier", "snapshotId",
    "pinnedFileHash", "pinnedSizeBytes", "pinnedMtimeMs",
  ].every(key => item.liveSource?.[key] === request.liveSource?.[key]);
}

async function resolveQueueMediaPathByPath(filePath) {
  const item = queueItemForPath(filePath);
  if (item) return resolveQueueItemMediaPath(item);
  return filePath;
}

function queueItemMediaCacheBust(item) {
  if (!item) return undefined;
  const liveSource = queueItemLiveSource(item);
  if (
    liveSource?.strategy === "snapshot" &&
    typeof liveSource.snapshotId === "string" &&
    liveSource.snapshotId.length > 0
  ) {
    return liveSource.snapshotId;
  }
  return typeof item.fileHash === "string" && item.fileHash.length > 0
    ? item.fileHash
    : undefined;
}

async function stagedMediaUrlForItem(item) {
  if (!item || isQueueItemBible(item) || isQueueItemSong(item)) return "";
  const resolvedPath = await resolveQueueItemMediaPath(item);
  return pathToMediaUrl(resolvedPath, queueItemMediaCacheBust(item));
}

async function mediaReadPayloadForPath(filePath) {
  return resolveQueueMediaPathByPath(filePath);
}

export {
  applyPinnedMediaSource, invalidateQueueMediaChecks, latestPreflightByItem, mediaPinPayloadForItem,
  mediaReadPayloadForPath, mediaWatchIdentity, queueItemMediaCacheBust, queueItemUsesPackagedMedia,
  resolveQueueItemMediaPath, scheduleMediaWatchSync, stagedMediaUrlForItem,
};
