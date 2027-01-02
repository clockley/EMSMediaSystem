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

import { classifyQueueMediaType, isFileBackedMediaPath, normalizeLiveSource } from "../shared/app-media-utils.mjs";
import { generateProjectGuid } from "../shared/project-guid.mjs";
import { isQueueItemBible } from "./app-queue-items.mjs";

function liveSourcePinnedModifiedTime(liveSource) {
  if (!Number.isFinite(liveSource?.pinnedMtimeMs)) return undefined;
  const modified = new Date(liveSource.pinnedMtimeMs);
  return Number.isFinite(modified.getTime()) ? modified.toISOString() : undefined;
}

function queueItemLiveSource(item) {
  if (!item || isQueueItemBible(item) || !isFileBackedMediaPath(item.path)) {
    return undefined;
  }
  const normalized = normalizeLiveSource(item.path, item.liveSource, {
    type: item.type || classifyQueueMediaType(item.path),
    originalPath: item.originalPath || item.path,
    mode: currentProjectStorageMode === "packed" ? "packaged" : undefined,
  });
  item.liveSource = normalized;
  return normalized;
}

let currentProjectPath = "";

export function getCurrentProjectPath() {
  return currentProjectPath;
}

let currentProjectStorageMode = "working";

let currentProjectGuid = generateProjectGuid();

export function getCurrentProjectGuid() {
  return currentProjectGuid;
}

function queueItemPreflightCheckPayload(item) {
  const liveSource = queueItemLiveSource(item);
  const sourcePath =
    liveSource?.mode === "linked"
      ? liveSource.originalPath || item.originalPath || item.path
      : item.path;
  return {
    path: sourcePath,
    queuePath: item.path,
    sizeBytes: Number.isFinite(liveSource?.pinnedSizeBytes)
      ? liveSource.pinnedSizeBytes
      : item.sizeBytes,
    modifiedTime: liveSourcePinnedModifiedTime(liveSource) || item.modifiedTime,
    fileHash: liveSource?.pinnedFileHash || item.fileHash,
    fileHashAlg: item.fileHashAlg,
    verifyHash: Boolean(item.pendingMediaUpdate || item.changedSinceSave),
  };
}

function queueItemNeedsDefaultSnapshotPin(item) {
  const liveSource = queueItemLiveSource(item);
  if (!liveSource || liveSource.mode !== "linked") return false;
  if (
    liveSource.strategy === "snapshot" &&
    liveSource.stagingTier === "full" &&
    typeof liveSource.snapshotId === "string" &&
    liveSource.snapshotId.length > 0
  ) {
    return false;
  }
  if (liveSource.strategy !== "snapshot") {
    return liveSource.stagingTier === "full" || !liveSource.reason;
  }
  // createLiveSource defaults strategy to "snapshot" before pin completes.
  return !liveSource.snapshotId || liveSource.snapshotId.length === 0;
}

function queueItemHasSafeSnapshotPin(item) {
  const liveSource = queueItemLiveSource(item);
  return Boolean(
    liveSource &&
      liveSource.mode === "linked" &&
      liveSource.strategy === "snapshot" &&
      liveSource.stagingTier === "full" &&
      typeof liveSource.snapshotId === "string" &&
      liveSource.snapshotId.length > 0,
  );
}

function queueItemCanKeepOldMediaVersion(item) {
  return queueItemHasSafeSnapshotPin(item);
}

function setCurrentProjectGuid(value) {
  currentProjectGuid = value;
}

function setCurrentProjectPath(value) {
  currentProjectPath = value;
}

function setCurrentProjectStorageMode(value) {
  currentProjectStorageMode = value;
}

export {
  currentProjectGuid, currentProjectPath, currentProjectStorageMode, queueItemCanKeepOldMediaVersion,
  queueItemHasSafeSnapshotPin, queueItemLiveSource, queueItemNeedsDefaultSnapshotPin,
  queueItemPreflightCheckPayload, setCurrentProjectGuid, setCurrentProjectPath,
  setCurrentProjectStorageMode,
};
