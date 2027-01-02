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

import { showGnomeToast } from "../shared/app-toasts.mjs";
import { nextPreviewLoadToken } from "./app-preview-playback.mjs";
import {
  isQueueItemBible, isQueueItemDeck, isQueueItemSong, normalizeMediaPathForCompare,
  queueIndexInRange,
} from "./app-queue-items.mjs";
import { invoke, showRendererConfirm } from "./app-renderer-bridge.mjs";
import {
  currentQueueIndex, mediaQueue, previewCueIndex, selectedQueueAnchorIndex, setScheduleState,
} from "./app-schedule-state.mjs";
import { renderQueue, selectedQueueIndexForDisplay } from "./app-schedule-view.mjs";
import { preflightWarningFingerprint } from "./app-project-session-helpers.mjs";
import {
  loopControlTarget, loopTargetEnabled, loopTargetSupportsLoop, setLoopTargetEnabled,
  syncMediaLoopState, updateLoopControlState,
} from "./app-loop-state.mjs";
import { saveMediaFile } from "./app-media-runtime.mjs";
import {
  applyPinnedMediaSource, latestPreflightByItem, mediaPinPayloadForItem, mediaWatchIdentity,
  scheduleMediaWatchSync,
} from "./app-media-sources.mjs";
import {
  queueItemCanKeepOldMediaVersion, queueItemLiveSource, queueItemPreflightCheckPayload,
} from "./app-project-media.mjs";
import {
  acknowledgePreflightWarningForItem, relinkMissingFilesDialog, scheduleAutosaveProjectState,
  stampBaselineForQueueItems,
} from "./app-project-session.mjs";
import { isQueuePresentationActive, queueItemCueStartTime } from "./app-queue-queries.mjs";

let loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue, slipstreamQueueItemAtIndex;

export function configureMediaLoop(actions) {
  ({
    loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue, slipstreamQueueItemAtIndex,
  } = actions);
}

function setMediaLoopEnabled(enabled, options) {
  const target = options?.target || loopControlTarget();
  if (!setLoopTargetEnabled(target, enabled)) {
    updateLoopControlState();
    return;
  }
  saveMediaFile();
  syncMediaLoopState(options);
}

function toggleMediaLoopEnabled() {
  const target = loopControlTarget();
  if (!loopTargetSupportsLoop(target)) {
    updateLoopControlState();
    return;
  }
  setMediaLoopEnabled(!loopTargetEnabled(target), { target });
}

function mediaUpdateWarningFingerprint(update) {
  if (!update || typeof update !== "object") return "";
  const hash =
    typeof update.currentFileHash === "string" && update.currentFileHash.length > 0
      ? update.currentFileHash
      : typeof update.fileHash === "string" && update.fileHash.length > 0
        ? update.fileHash
        : "";
  if (hash) {
    return `${update.currentFileHashAlg || update.fileHashAlg || "xxh3-64"}:${hash}`;
  }
  const size = Number.isFinite(update.currentSizeBytes)
    ? String(update.currentSizeBytes)
    : Number.isFinite(update.sizeBytes)
      ? String(update.sizeBytes)
      : "";
  const modified =
    typeof update.currentModifiedTime === "string" && update.currentModifiedTime.length > 0
      ? update.currentModifiedTime
      : typeof update.modifiedTime === "string" && update.modifiedTime.length > 0
        ? update.modifiedTime
        : Number.isFinite(update.currentMtimeMs)
          ? String(update.currentMtimeMs)
          : Number.isFinite(update.mtimeMs)
            ? String(update.mtimeMs)
            : "";
  return size || modified ? `meta:${size}:${modified}` : "";
}

function pendingMediaUpdateStatus(update) {
  return update?.status || "ready";
}

function pendingMediaUpdateMatches(existingUpdate, nextUpdate) {
  if (!existingUpdate || !nextUpdate) return false;
  if (pendingMediaUpdateStatus(existingUpdate) !== pendingMediaUpdateStatus(nextUpdate)) {
    return false;
  }
  const existingFingerprint =
    existingUpdate.warningFingerprint || mediaUpdateWarningFingerprint(existingUpdate);
  const nextFingerprint =
    nextUpdate.warningFingerprint || mediaUpdateWarningFingerprint(nextUpdate);
  return (
    (existingFingerprint || "") === (nextFingerprint || "") &&
    (existingUpdate.errorReason || "") === (nextUpdate.errorReason || "")
  );
}

function shouldPreserveReadyMediaUpdate(existingUpdate, nextUpdate) {
  return (
    Boolean(existingUpdate) &&
    pendingMediaUpdateStatus(existingUpdate) === "ready" &&
    pendingMediaUpdateStatus(nextUpdate) !== "ready"
  );
}

function applyMediaUpdateMissingFlag(item, status) {
  if (!item) return false;
  if (status === "missing" && item.missing !== true) {
    item.missing = true;
    return true;
  }
  if (status === "ready" && item.missing) {
    item.missing = false;
    return true;
  }
  return false;
}

function mediaUpdatePayloadQueueItemIds(payload) {
  const values = [];
  if (Array.isArray(payload?.queueItemIds)) values.push(...payload.queueItemIds);
  if (payload?.queueItemId !== undefined && payload.queueItemId !== null) {
    values.push(payload.queueItemId);
  }
  const ids = values
    .map((value) => String(value))
    .filter((value) => value.length > 0);
  return ids.length > 0 ? new Set(ids) : null;
}

function markQueueItemMediaUpdate(payload) {
  if (!payload || typeof payload !== "object") return;
  const originalPath = normalizeMediaPathForCompare(payload.originalPath || "");
  const payloadQueueItemIds = mediaUpdatePayloadQueueItemIds(payload);
  let changed = false;
  let visibleReadyChange = false;
  mediaQueue.forEach((item, index) => {
    if (payloadQueueItemIds && ![...payloadQueueItemIds].some((id) => mediaWatchIdentity.matches(item, id))) return;
    const liveSource = queueItemLiveSource(item);
    if (!liveSource || liveSource.mode !== "linked") return;
    if (normalizeMediaPathForCompare(liveSource.originalPath || item.path) !== originalPath) {
      return;
    }
    if (payload.status !== "stabilizing") latestPreflightByItem.delete(item);
    if (payload.status === "unchanged") {
      if (
        item.pendingMediaUpdate &&
        (payload.matchesPinned === true ||
          pendingMediaUpdateStatus(item.pendingMediaUpdate) === "stabilizing")
      ) {
        delete item.pendingMediaUpdate;
        if (payload.matchesPinned === true && item.changedSinceSave) {
          item.changedSinceSave = false;
        }
        changed = true;
      }
      changed = applyMediaUpdateMissingFlag(item, "ready") || changed;
      return;
    }
    const pendingMediaUpdate = {
      mtimeMs: payload.mtimeMs,
      sizeBytes: payload.sizeBytes,
      fileHash: payload.fileHash,
      fileHashAlg: payload.fileHashAlg,
      detectedAt: Date.now(),
      status: payload.status || "ready",
      errorReason: payload.errorReason,
      sourcePath: liveSource.originalPath || item.path,
      canKeepOld: queueItemCanKeepOldMediaVersion(item),
    };
    const warningFingerprint = mediaUpdateWarningFingerprint(pendingMediaUpdate);
    if (warningFingerprint) {
      pendingMediaUpdate.warningFingerprint = warningFingerprint;
    }
    const existingPendingMediaUpdate = item.pendingMediaUpdate;
    if (shouldPreserveReadyMediaUpdate(existingPendingMediaUpdate, pendingMediaUpdate)) {
      changed = applyMediaUpdateMissingFlag(item, pendingMediaUpdate.status) || changed;
      return;
    }
    if (pendingMediaUpdateMatches(existingPendingMediaUpdate, pendingMediaUpdate)) {
      changed = applyMediaUpdateMissingFlag(item, pendingMediaUpdate.status) || changed;
      return;
    }
    item.pendingMediaUpdate = pendingMediaUpdate;
    item.changedSinceSave = pendingMediaUpdate.status !== "stabilizing";
    applyMediaUpdateMissingFlag(item, pendingMediaUpdate.status);
    if (pendingMediaUpdate.status === "ready") visibleReadyChange = true;
    changed = true;
    if (payloadQueueItemIds?.size) {
      setScheduleState({ selectedQueueAnchorIndex: queueIndexInRange(selectedQueueAnchorIndex)
        ? selectedQueueAnchorIndex
        : index }, { notify: false });
    }
  });
  if (changed) {
    renderQueue();
    if (visibleReadyChange) {
      showGnomeToast("A linked media file changed outside EMS");
    }
    scheduleAutosaveProjectState();
  }
}

async function approvePendingMediaUpdate(index, expectedItem = mediaQueue[index]) {
  const item = expectedItem;
  if (!item || mediaQueue.indexOf(item) < 0) return false;
  const pendingUpdate = item.pendingMediaUpdate;
  if (!pendingUpdate) return false;
  const payload = mediaPinPayloadForItem(item);
  if (!payload) return false;
  try {
    const pinned = await invoke("approve-media-refresh", payload);
    const currentIndex = mediaQueue.indexOf(item);
    if (currentIndex < 0) {
      showGnomeToast("The selected schedule item is no longer available");
      return false;
    }
    if (item.pendingMediaUpdate !== pendingUpdate || item.path !== payload.path) return false;
    if (!applyPinnedMediaSource(item, pinned, { clearPendingMediaUpdate: true, request: payload })) return false;
    renderQueue();
    scheduleAutosaveProjectState();
    scheduleMediaWatchSync();
    if (currentIndex === currentQueueIndex && isQueuePresentationActive()) {
      await slipstreamQueueItemAtIndex(currentIndex, {
        startTime: queueItemCueStartTime(item),
        // Nothing here can fall back to a close/reopen on its own, so a swap
        // that dies after the renderer released the outgoing file would leave
        // the audience with a blank window.
        reopenOnFailure: true,
      });
    } else if (currentIndex === previewCueIndex) {
      await loadQueueItemIntoPreviewCue(currentIndex);
    } else if (currentIndex === selectedQueueIndexForDisplay()) {
      await loadQueueItemIntoControlWindow(item, {
        preservePreviewSeek: false,
        previewLoadToken: nextPreviewLoadToken(),
        startTime: queueItemCueStartTime(item),
      });
    }
    showGnomeToast("Media file reloaded");
    return true;
  } catch (err) {
    console.error("Failed to approve media refresh:", err);
    showGnomeToast("Could not reload media file");
    return false;
  }
}

function keepPendingMediaUpdate(index) {
  if (!queueIndexInRange(index)) return false;
  const item = mediaQueue[index];
  if (!item?.pendingMediaUpdate || !queueItemCanKeepOldMediaVersion(item)) {
    return false;
  }
  const changed = acknowledgePreflightWarningForItem(item);
  if (changed) {
    renderQueue();
    scheduleAutosaveProjectState();
    scheduleMediaWatchSync();
  }
  showGnomeToast("Keeping old media file");
  return true;
}

function queueItemNeedsPendingUpdateApproval(item) {
  return Boolean(
    item?.pendingMediaUpdate?.status === "ready" &&
      !queueItemCanKeepOldMediaVersion(item),
  );
}

async function ensurePendingMediaUpdateApproved(index, expectedItem = mediaQueue[index]) {
  const item = expectedItem;
  if (!item || mediaQueue.indexOf(item) < 0) return false;
  if (!queueItemNeedsPendingUpdateApproval(item)) return true;
  const name = item.name || item.path || "This media item";
  const pendingUpdate = item.pendingMediaUpdate;
  const accepted = await showRendererConfirm(
    `${name} changed outside EMS. EMS cannot keep the old linked version pinned for this item on the current system.\n\nReload the changed file before taking it live?`,
    {
      title: "Media file changed",
      confirmLabel: "Reload",
    },
  );
  if (!accepted || item.pendingMediaUpdate !== pendingUpdate) return false;
  const currentIndex = mediaQueue.indexOf(item);
  if (currentIndex < 0) {
    showGnomeToast("The selected schedule item is no longer available");
    return false;
  }
  return approvePendingMediaUpdate(currentIndex, item);
}

async function refreshMissingFlagsAndWarn(opts = {}) {
  const warn = opts?.warn !== false;
  if (!Array.isArray(mediaQueue) || mediaQueue.length === 0) return;
  let embeddedPreflightStateCleared = false;
  const items = opts.item ? [opts.item] : mediaQueue;
  for (const item of items) {
    // Bible passages, songs, and native slide decks carry their presentation
    // content inside the project. Their original library/source path is not a
    // runtime dependency and must never make the schedule appear incomplete.
    if (
      !isQueueItemBible(item) &&
      !isQueueItemSong(item) &&
      !isQueueItemDeck(item)
    ) {
      continue;
    }
    embeddedPreflightStateCleared ||= Boolean(
      item.missing ||
        item.changedSinceSave ||
        item.pendingMediaUpdate ||
        item.lastPreflightWarningFingerprint,
    );
    item.missing = false;
    item.changedSinceSave = false;
    if (item.pendingMediaUpdate) {
      delete item.pendingMediaUpdate;
    }
    if (item.lastPreflightWarningFingerprint) {
      delete item.lastPreflightWarningFingerprint;
    }
  }
  if (embeddedPreflightStateCleared) {
    renderQueue();
    scheduleAutosaveProjectState();
  }
  const fileItems = items
    .map((item) => ({ item, missing: item.missing, pendingUpdate: item.pendingMediaUpdate }))
    .filter(
      ({ item }) =>
        !isQueueItemBible(item) &&
        !isQueueItemSong(item) &&
        !isQueueItemDeck(item) &&
        typeof item.path === "string" &&
        item.path.length > 0,
    );
  if (fileItems.length === 0) return;
  const preflightItems = fileItems.map(({ item }) => queueItemPreflightCheckPayload(item));
  const request = {};
  for (const { item } of fileItems) latestPreflightByItem.set(item, request);
  let results = [];
  try {
    results = await invoke("preflight-check-media", preflightItems);
  } catch (err) {
    console.error("preflight-check-media failed:", err);
    return;
  }
  const missingFiles = [];
  const missingTargets = [];
  const changedItems = [];
  const changedItemTargets = [];
  const unverifiableItems = [];
  let baselineStamped = false;
  fileItems.forEach(({ item, missing, pendingUpdate }, i) => {
    const result = results?.[i] || {};
    const preflightItem = preflightItems[i] || {};
    const checkedPath = result.path || preflightItem.path || item.path;
    const status = result.status;
    const index = mediaQueue.indexOf(item);
    if (
      index < 0 ||
      !status ||
      latestPreflightByItem.get(item) !== request ||
      item.missing !== missing ||
      (item.pendingMediaUpdate !== pendingUpdate &&
        !(missing && item.pendingMediaUpdate?.status === "stabilizing")) ||
      queueItemPreflightCheckPayload(item).path !== preflightItem.path
    ) return;
    if (item.missing && status !== "missing") {
      baselineStamped = true;
      if (pendingUpdate?.status === "missing") delete item.pendingMediaUpdate;
    }
    item.missing = status === "missing";
    item.changedSinceSave = status === "changed";
    if (status === "missing") {
      missingTargets.push(item);
      missingFiles.push({
        name: item.originalName || item.name || item.path,
        path: checkedPath,
      });
    } else if (status === "changed") {
      const warningFingerprint = preflightWarningFingerprint(result);
      const liveSource = queueItemLiveSource(item);
      const canKeepOld = queueItemCanKeepOldMediaVersion(item);
      item.pendingMediaUpdate = {
        mtimeMs: result.currentMtimeMs,
        sizeBytes: result.currentSizeBytes,
        fileHash: result.currentFileHash,
        fileHashAlg: result.currentFileHashAlg,
        detectedAt: Date.now(),
        status: "ready",
        sourcePath: checkedPath,
        warningFingerprint,
        canKeepOld,
      };
      if (item.lastPreflightWarningFingerprint) {
        delete item.lastPreflightWarningFingerprint;
        baselineStamped = true;
      }
      const changedItem = {
        index,
        name: item.name || item.path,
        path: checkedPath,
        queuePath: item.path,
        savedModifiedTime: preflightItem.modifiedTime || item.modifiedTime,
        currentModifiedTime: result.currentModifiedTime,
        confirmedByHash: result.confirmedByHash === true,
        warningFingerprint,
        canKeepOld,
        stagingTier: liveSource?.stagingTier,
        reason: liveSource?.reason,
      };
      changedItems.push(changedItem);
      changedItemTargets.push({ changedItem, item, pendingUpdate: item.pendingMediaUpdate });
    } else if (status === "unverifiable") {
      // First sighting with no stored baseline. Adopt the current state as the
      // baseline so future changes are detectable. This does not assert the
      // file is unchanged from any prior version.
      if (Number.isFinite(result.currentSizeBytes)) {
        item.sizeBytes = result.currentSizeBytes;
        baselineStamped = true;
      }
      if (typeof result.currentModifiedTime === "string") {
        item.modifiedTime = result.currentModifiedTime;
      }
      unverifiableItems.push(item);
    } else if (status === "ok" && typeof result.currentModifiedTime === "string") {
      // Hash-confirmed identical despite mtime drift: adopt the new mtime so we
      // skip re-hashing next time.
      item.modifiedTime = result.currentModifiedTime;
      if (item.lastPreflightWarningFingerprint) {
        delete item.lastPreflightWarningFingerprint;
        baselineStamped = true;
      }
      if (item.pendingMediaUpdate) {
        delete item.pendingMediaUpdate;
        baselineStamped = true;
      }
      if (item.changedSinceSave) {
        item.changedSinceSave = false;
        baselineStamped = true;
      }
    }
  });
  renderQueue();
  if (unverifiableItems.length > 0) {
    // Fill in full baselines (including hash) in the background.
    void stampBaselineForQueueItems(unverifiableItems, { force: true });
  } else if (baselineStamped) {
    scheduleAutosaveProjectState();
  }
  if (warn && (missingFiles.length > 0 || changedItems.length > 0)) {
    try {
      const actionMode =
        changedItems.length > 0
          ? changedItems.some((changedItem) => changedItem.canKeepOld)
            ? "choice"
            : "reload-only"
          : "ok";
      const action = await invoke("show-preflight-summary-dialog", {
        changedItems,
        missingItems: missingFiles,
        actionMode,
      });
      if (action === "relink" || action === "recheck" || action?.startsWith("locate:")) {
        if (!missingTargets.some(item => mediaQueue.includes(item))) return;
        if (action !== "recheck") {
          const target = action === "relink" ? null : missingTargets[Number(action.slice(7))];
          if (target === undefined) return;
          await relinkMissingFilesDialog(target);
        }
        await refreshMissingFlagsAndWarn();
        if (missingTargets.every(item => mediaQueue.includes(item) && !item.missing)) {
          showGnomeToast("All media files located");
        }
        return;
      }
      for (const { changedItem, item, pendingUpdate } of changedItemTargets) {
        const index = mediaQueue.indexOf(item);
        if (!queueIndexInRange(index) || item.pendingMediaUpdate !== pendingUpdate) continue;
        if (action === "reload" || !changedItem.canKeepOld) {
          await approvePendingMediaUpdate(index, item);
          continue;
        }
        // Keep Old from the launch dialog keeps the staged old file active, but
        // leaves the queue-row Reload/Keep controls visible for an explicit choice.
      }
    } catch (err) {
      console.error("Failed to show preflight dialog:", err);
    }
  }
}

async function recheckMissingItemForTake(item, ownsRequest) {
  await refreshMissingFlagsAndWarn({ item, warn: false });
  if (!mediaQueue.includes(item) || !ownsRequest()) return false;
  if (item.missing) {
    showGnomeToast("The selected media file is missing");
    return false;
  }
  return true;
}

function loopCtlHandler(event) {
  setMediaLoopEnabled(event.target.checked);
  event.target.checked = loopTargetEnabled(loopControlTarget());
}

export {
  applyMediaUpdateMissingFlag, approvePendingMediaUpdate, ensurePendingMediaUpdateApproved,
  keepPendingMediaUpdate, loopCtlHandler, markQueueItemMediaUpdate, mediaUpdatePayloadQueueItemIds,
  mediaUpdateWarningFingerprint, pendingMediaUpdateMatches, pendingMediaUpdateStatus,
  queueItemNeedsPendingUpdateApproval, recheckMissingItemForTake, refreshMissingFlagsAndWarn,
  shouldPreserveReadyMediaUpdate, toggleMediaLoopEnabled,
};
