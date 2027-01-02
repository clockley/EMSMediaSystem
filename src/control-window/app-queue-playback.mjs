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

import { getHostnameOrBasename } from "../shared/app-controls-utils.mjs";
import {
  clampQueueStartTime, formatCueTime, isNonVideoPresentationPath,
} from "../shared/app-media-utils.mjs";
import { isAnyAudienceHoldActive, isAudienceLogoHoldActive } from "../shared/app-output-hold.mjs";
import { showGnomeToast } from "../shared/app-toasts.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { scheduleSectionIndexForInsertion } from "../shared/schedule-item-availability.mjs";
import { bibleQueueItemDisplayNames } from "./app-bible-workspace.mjs";
import { prepareQueueItemUnderLogoHold } from "./app-logo-hold.mjs";
import { hideMediaLibraryWorkspaceForSchedulePreview } from "./app-media-library-workspace.mjs";
import {
  ensurePendingMediaUpdateApproved, loopEnabledForLiveMedia, recheckMissingItemForTake,
  refreshMissingFlagsAndWarn, scheduleMediaWatchSync, syncMediaLoopState,
} from "./app-media-loop.mjs";
import { isLocalAppWindowPresentationActive, saveMediaFile, setMediaCountdownText, stopLiveAudioPresentation, syncPreviewMediaAfterPresentationStateChange } from "./app-media-runtime.mjs";
import {
  matchYouTubeNetworkUrl, networkPreviewMirrorLiveEdgeMatches,
  networkPreviewSourceHidesScrubber, networkPreviewTransportState,
  networkPreviewUsesRendererCapture,
} from "./app-network-preview.mjs";
import { setMasterPauseState, syncGtkSliderToCueState } from "./app-operator-chrome.mjs";
import { setPrePathname } from "./app-media-runtime.mjs";
import {
  clearPreviewCue, clearVideoPreviewCueOverlay, currentPreviewCue, isVideoPreviewCueActive,
  loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue, stopPreviewAudioCue,
  takeQueueItemLive, updatePlayButtonOnMediaWindow, updatePreviewCueUI,
} from "./app-presentation-playback.mjs";
import {
  clearPreviewSeekForItem, isCurrentPreviewLoad, isLivePreviewMirrorInternallyMuted,
  nextPreviewLoadToken, presentationStartTimeForQueueItem, previewMediaForQueueItem, seekMedia,
} from "./app-preview-playback.mjs";
import {
  beginSchedulePreviewChange, restorePreviewToLiveOutput, syncPreviewStackSurface,
} from "./app-preview-surfaces.mjs";
import { scheduleAutosaveProjectState } from "./app-project-session.mjs";
import {
  currentLiveQueueItem, firstPlayableQueueIndex, isQueueItemAudio, isQueueItemBible,
  isQueueItemDeck, isQueueItemImage, isQueueItemPptx, isQueueItemSong, isQueueItemVideo,
  isScheduleItemCurrentlyPlayable, nextPlayableQueueIndexAfter, normalizeMediaPathForCompare,
  previousPlayableQueueIndexBefore, queueIndexInRange,
} from "./app-queue-items.mjs";
import { prewarmScheduleMediaPaths } from "./app-renderer-bridge.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { currentMode, setChromeState } from "./app-chrome-state.mjs";
import { bibleLowerThirdOutputActive, bibleShowNowModeActive, liveTextTitle, songShowNowModeActive } from "./app-output-state.mjs";
import { activeMediaWindowContentType, isActiveMediaWindow, isPlaying, isQueuePlaying, userStopPresentationPending, setPlaybackState } from "./app-playback-state.mjs";
import { activePreviewResolvedMediaFile, activeResolvedMediaFile, cueVolumeDirty, mediaFile, pendingCueVolume, previewCueVideo, video, setPreviewState } from "./app-preview-state.mjs";
import { bibleUiEnabled, currentQueueIndex, mediaQueue, pendingQueueSwitchIndex, previewCueIndex, queueInsertionSelectionExplicit, selectedQueueAnchorIndex, insertScheduleItems, setScheduleState } from "./app-schedule-state.mjs";
import { queueDropIndicator, queueInsertionIndexAfterSelection, resolveQueueInsertionPoint, revealNewQueueEntries } from "./app-schedule-controller.mjs";
import { isImg, isLiveStream } from "./app-media-kind.mjs";
import { renderQueue, selectedQueueIndexForDisplay, selectedQueueItems, updateQueueSelectionVisual } from "./app-schedule-view.mjs";
import { updateDynUI } from "./app-operator-refresh.mjs";
import { hideBibleWorkspace, hideSlidesWorkspace, hideSongsWorkspace } from "./app-workspace-visibility.mjs";

function queueItemStageLabel(item) {
  if (!item) return "";
  return String(
    isQueueItemBible(item) ? bibleQueueItemDisplayNames(item).label : item.name || "",
  ).trim();
}

function isNonVideoPresentationItem(filePath) {
  return isNonVideoPresentationPath(filePath, isImg);
}

function isQueueItemAutoAdvanceEnabled(index) {
  if (index < 0 || index >= mediaQueue.length) return true;
  return mediaQueue[index]?.autoAdvance !== false;
}

function shouldAutoTransitionToIndex(nextIndex) {
  if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= mediaQueue.length) {
    return false;
  }
  if (!isScheduleItemCurrentlyPlayable(mediaQueue[nextIndex])) return false;
  return isQueueItemAutoAdvanceEnabled(nextIndex);
}

function shouldAdvanceAfterCurrentItemEnds() {
  if (loopEnabledForLiveMedia()) return false;
  return shouldAutoTransitionToIndex(nextQueueBoundaryIndex());
}

function nextQueueBoundaryIndex() {
  const cue = currentPreviewCue();
  if (
    cue &&
    cue.index !== currentQueueIndex &&
    isScheduleItemCurrentlyPlayable(cue.item)
  ) {
    return cue.index;
  }
  return nextPlayableQueueIndexAfter(currentQueueIndex);
}

function queueItemSupportsCueStartTime(item) {
  return Boolean(
    item &&
      !isQueueItemBible(item) &&
      !isQueueItemImage(item) &&
      !isQueueItemPptx(item) &&
      !queueItemIsLiveEdgeStream(item) &&
      (isQueueItemAudio(item) || isQueueItemVideo(item) || item.type === "file"),
  );
}

function queueItemIsLiveEdgeStream(item) {
  if (!item) return false;
  const network = item.networkSource;
  if (
    networkPreviewMirrorLiveEdgeMatches(
      item.path,
      item.originalPath,
      item.liveSource?.originalPath,
    )
  ) {
    return true;
  }
  if (
    networkPreviewSourceHidesScrubber(item.path) ||
    networkPreviewSourceHidesScrubber(item.originalPath) ||
    networkPreviewSourceHidesScrubber(item.liveSource?.originalPath)
  ) {
    return true;
  }
  if (network?.kind === "stream" || network?.isLive === true) return true;
  if (network?.kind === "video" || network?.kind === "audio") return false;
  if (network && matchYouTubeNetworkUrl(item.path)) return false;
  return isLiveStream(item.path);
}

function queueItemCueStartTime(item) {
  return normalizedQueueItemCueStartTime(item);
}

function normalizedQueueItemCueStartTime(item, value = item?.cueStartTime) {
  if (!queueItemSupportsCueStartTime(item)) return 0;
  const duration =
    Number.isFinite(item?.duration) && item.duration > 0 ? item.duration : 0;
  return clampQueueStartTime(value, duration);
}

function clearUnsupportedQueueItemCueStartTime(item) {
  if (!item || queueItemSupportsCueStartTime(item)) return false;
  if (!Number.isFinite(item.cueStartTime) || item.cueStartTime === 0) {
    item.cueStartTime = 0;
    return false;
  }
  item.cueStartTime = 0;
  return true;
}

function validMediaStartTime(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function mediaSourcesMatch(left, right) {
  return Boolean(
    left &&
      right &&
      normalizeMediaPathForCompare(left) === normalizeMediaPathForCompare(right),
  );
}

function queueItemMatchesAnySource(item, sources) {
  if (!item || !Array.isArray(sources) || sources.length === 0) return false;
  const candidates = [
    item.path,
    item.originalPath,
    item.liveSource?.originalPath,
  ];
  return candidates.some((candidate) =>
    sources.some((source) => mediaSourcesMatch(candidate, source)),
  );
}

function normalizeLiveEdgeQueueItemsForSources(...sources) {
  let changed = false;
  mediaQueue.forEach((item) => {
    if (!queueItemMatchesAnySource(item, sources)) return;
    if (item.networkSource && typeof item.networkSource === "object") {
      if (item.networkSource.isLive !== true) {
        item.networkSource.isLive = true;
        changed = true;
      }
    }
    if (clearUnsupportedQueueItemCueStartTime(item)) {
      changed = true;
    }
  });
  if (changed) {
    renderQueue();
    updatePreviewCueUI();
    scheduleAutosaveProjectState();
  }
  return changed;
}

function queueIndexIsCurrentLivePresentation(index) {
  return Boolean(
    index >= 0 &&
      index < mediaQueue.length &&
      index === currentQueueIndex &&
      (isQueuePresentationActive() ||
        isActiveMediaWindow() ||
        isLocalAppWindowPresentationActive()),
  );
}

function queueIndexMatchesCurrentLiveOutput(index) {
  if (!isQueuePresentationActive()) return false;
  if (index < 0 || index >= mediaQueue.length) return false;
  const item = mediaQueue[index];
  if (!item?.path || !mediaFile) return false;
  if (isQueueItemPptx(item) && currentQueueIndex >= 0 && index !== currentQueueIndex) return false;
  return (
    normalizeMediaPathForCompare(mediaFile) ===
    normalizeMediaPathForCompare(item.path)
  );
}

function matchingLiveQueueItem() {
  return queueIndexMatchesCurrentLiveOutput(currentQueueIndex)
    ? currentLiveQueueItem()
    : null;
}

// Best-effort human name for whatever is currently live: the queue item's name
// (a Bible reference for scripture, otherwise the file name), or the basename of
// the live media/stream. Returns "" when nothing identifiable is live so callers
// can fall back to a generic phrase rather than a quoted placeholder.
function currentLivePresentationLabel() {
  const liveItem = matchingLiveQueueItem();
  if (liveItem?.name) return liveItem.name;
  if (!isQueuePlaying && (songShowNowModeActive || bibleShowNowModeActive) && liveTextTitle) {
    return liveTextTitle;
  }
  if (mediaFile) return getHostnameOrBasename(mediaFile);
  return "";
}

function findQueueIndexByPath(filePath) {
  const normalized = normalizeMediaPathForCompare(filePath);
  if (!normalized) return -1;
  return mediaQueue.findIndex(
    (item) => normalizeMediaPathForCompare(item.path) === normalized,
  );
}

function queueItemForPath(filePath) {
  const index = findQueueIndexByPath(filePath);
  return index >= 0 ? mediaQueue[index] : null;
}

function queueStartIndexForPresent() {
  const cue = currentPreviewCue();
  if (cue && isScheduleItemCurrentlyPlayable(cue.item)) {
    return cue.index;
  }
  if (
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    isScheduleItemCurrentlyPlayable(mediaQueue[currentQueueIndex])
  ) {
    return currentQueueIndex;
  }
  if (currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length) {
    const afterCurrent = nextPlayableQueueIndexAfter(currentQueueIndex);
    if (afterCurrent >= 0) return afterCurrent;
  }
  const firstPlayable = firstPlayableQueueIndex();
  return firstPlayable;
}

function liveTakeTarget() {
  let index = previewCueIndex;
  if (isAnyAudienceHoldActive() && isActiveMediaWindow()) {
    const selected = selectedQueueIndexForDisplay();
    if (isScheduleItemCurrentlyPlayable(mediaQueue[selected])) index = selected;
  }
  const item = mediaQueue[index];
  if (!item || !isScheduleItemCurrentlyPlayable(item)) return null;
  return { item, index, startTime: presentationStartTimeForQueueItem(index) };
}

function currentCueEditableQueueIndex() {
  const explicitCue = currentPreviewCue();
  if (explicitCue && queueItemSupportsCueStartTime(explicitCue.item)) {
    return explicitCue.index;
  }

  // Before pressing Present, the selected/previewed queue item is still
  // allowed to receive a cue start time. This lets the operator prep the
  // queue before going live.
  if (
    currentMode === MEDIAPLAYER &&
    !isQueuePresentationActive() &&
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    queueItemSupportsCueStartTime(mediaQueue[currentQueueIndex])
  ) {
    return currentQueueIndex;
  }

  return -1;
}

/**
 * Fallback "next up" when the operator has not explicitly cued anything.
 *
 * Without this, the Presentation status card said "No item cued" forever
 * once a show was running — even after the operator added five more files
 * to the queue. The status card is the operator's single source of truth
 * for "what plays after this"; if it lies, they reach for the queue list
 * to double-check every time they add a file.
 *
 * Rules:
 *   - If something is actively playing, the implicit next is the item
 *     directly after `currentQueueIndex`.
 *   - If nothing is playing yet, the implicit next is the Take Live selection.
 *   - Returns null at the end of the queue or when empty.
 *
 * Returned shape mirrors {@link currentPreviewCue} so callers can treat
 * the two interchangeably for label rendering.
 */
function currentImplicitNextItem() {
  if (mediaQueue.length === 0) return null;
  let nextIdx = -1;
  if (!isQueuePresentationActive()) nextIdx = queueStartIndexForPresent();
  else if (currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length) {
    nextIdx = nextPlayableQueueIndexAfter(currentQueueIndex);
  } else if (currentQueueIndex < 0) {
    nextIdx = firstPlayableQueueIndex();
  }
  if (nextIdx < 0) return null;
  const item = mediaQueue[nextIdx];
  if (!item) return null;
  return {
    index: nextIdx,
    item,
    startTime: queueItemCueStartTime(item),
    implicit: true,
  };
}

function currentImplicitPreviousItem() {
  if (mediaQueue.length === 0 || currentQueueIndex <= 0) return null;
  const prevIdx = previousPlayableQueueIndexBefore(currentQueueIndex);
  if (prevIdx < 0) return null;
  const item = mediaQueue[prevIdx];
  if (!item) return null;
  return {
    index: prevIdx,
    item,
    startTime: queueItemCueStartTime(item),
    implicit: true,
  };
}

function isQueuePresentationActive() {
  return Boolean(
    isQueuePlaying &&
      (isPlaying || isActiveMediaWindow() || isLocalAppWindowPresentationActive()),
  );
}

/**
 * Clear is refused while the schedule owns a live output: an item is playing
 * or paused on an output, starting, switching, or stopping. Show Now output is
 * not schedule-owned and does not block Clear.
 */
function queueClearBlockedByLivePresentation() {
  if (isQueuePresentationActive()) return true;
  if (userStopPresentationPending || pendingQueueSwitchIndex !== null) return true;
  if (audiencePlaybackCoordinator.pendingCloseItem()) return true;
  if (mediaQueue.some((item) => audiencePlaybackCoordinator.isTransitioningItem(item))) return true;
  // A schedule item can remain on an output after queue playback is flagged
  // stopped; the queue already shows that row as Live.
  return queueIndexIsLiveForDisplay(currentQueueIndex);
}

function queueIndexIsLiveForDisplay(index) {
  if (!queueIndexInRange(index) || index !== currentQueueIndex) return false;
  if (isQueuePresentationActive()) return true;
  if (userStopPresentationPending || pendingQueueSwitchIndex !== null) return false;

  const item = mediaQueue[index];
  if (!item || !(isPlaying || isActiveMediaWindow() || isLocalAppWindowPresentationActive())) {
    return false;
  }

  const activePath = activeResolvedMediaFile || activePreviewResolvedMediaFile || mediaFile;
  if (
    activePath &&
    item.path &&
    normalizeMediaPathForCompare(activePath) === normalizeMediaPathForCompare(item.path)
  ) {
    return true;
  }

  if (isQueueItemSong(item)) return activeMediaWindowContentType === "song";
  if (isQueueItemBible(item)) {
    return activeMediaWindowContentType === "bible" || bibleLowerThirdOutputActive;
  }
  if (isQueueItemPptx(item)) return activeMediaWindowContentType === "pptx";
  if (isQueueItemImage(item)) return activeMediaWindowContentType === "image";
  if (isQueueItemAudio(item)) return isLocalAppWindowPresentationActive();
  if (isQueueItemVideo(item)) return activeMediaWindowContentType === "video";
  return false;
}

function isPreparingSeparateCue() {
  const presentationActive =
    isQueuePresentationActive() || isActiveMediaWindow() || isLocalAppWindowPresentationActive();
  return Boolean(
    currentMode === MEDIAPLAYER &&
      presentationActive &&
      previewCueIndex >= 0 &&
      previewCueIndex < mediaQueue.length &&
      (currentQueueIndex < 0 || previewCueIndex !== currentQueueIndex),
  );
}

function updateQueueItemCueStartDisplay(index) {
  const item = mediaQueue[index];
  const row = document.querySelector(`.queue-item[data-queue-index="${index}"]`);
  const itemText = row?.querySelector(".item-text");
  if (!item || !row || !itemText) return false;

  const cueStartTime = queueItemCueStartTime(item);
  let statusRow = row.querySelector(".item-status-row");
  let cueStartEl = row.querySelector(".item-cue-start");

  if (cueStartTime > 0) {
    if (!statusRow) {
      statusRow = document.createElement("span");
      statusRow.className = "item-status-row";
      itemText.appendChild(statusRow);
    }
    if (!cueStartEl) {
      cueStartEl = document.createElement("span");
      cueStartEl.className = "item-cue-start";
      statusRow.appendChild(cueStartEl);
    }
    cueStartEl.textContent = `Start @ ${formatCueTime(cueStartTime)}`;
  } else if (cueStartEl) {
    cueStartEl.remove();
    if (statusRow && !statusRow.querySelector(".state-badge, .item-cue-start")) {
      statusRow.remove();
    }
  }

  return true;
}

function setCueStartTime(index, start, opts = {}) {
  if (index < 0 || index >= mediaQueue.length) return false;
  clearPreviewSeekForItem(mediaQueue[index]);
  const render = opts?.render !== false;
  if (!queueItemSupportsCueStartTime(mediaQueue[index])) {
    if (clearUnsupportedQueueItemCueStartTime(mediaQueue[index])) {
      if (render) {
        renderQueue();
      } else {
        updateQueueItemCueStartDisplay(index);
      }
      scheduleAutosaveProjectState();
    }
    return false;
  }
  const itemDuration =
    Number.isFinite(mediaQueue[index]?.duration) && mediaQueue[index].duration > 0
      ? mediaQueue[index].duration
      : 0;
  const safe = clampQueueStartTime(start, itemDuration);
  if (opts.seekPreview) {
    const preview = previewMediaForQueueItem(mediaQueue[index]);
    if (preview) void seekMedia(preview, safe);
  }
  const prev = Number.isFinite(mediaQueue[index].cueStartTime) ? mediaQueue[index].cueStartTime : 0;
  if (Math.abs(prev - safe) < 0.001) return false;
  mediaQueue[index].cueStartTime = safe;
  if (previewCueIndex === index) {
    updatePreviewCueUI();
  }
  if (render) {
    renderQueue();
  } else {
    updateQueueItemCueStartDisplay(index);
  }
  scheduleAutosaveProjectState();
  return true;
}

function setActiveCueVolume(vol) {
  setPreviewState({ pendingCueVolume: vol, cueVolumeDirty: true });
  if (previewCueIndex >= 0 && previewCueIndex < mediaQueue.length) {
    mediaQueue[previewCueIndex].cueVolume = vol;
  }
  if (isVideoPreviewCueActive()) {
    const safe = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 1));
    previewCueVideo.volume = safe;
    previewCueVideo.muted = safe === 0;
    previewCueVideo.defaultMuted = false;
  }
}

function getLivePreviewDisplayVolume() {
  if (networkPreviewUsesRendererCapture()) {
    return networkPreviewTransportState.muted
      ? 0
      : networkPreviewTransportState.volume;
  }
  // An autoplay-workaround mute on the mirror does not change the audience
  // volume, so it must not read as 0 on the operator's slider either.
  if (video?.muted && !isLivePreviewMirrorInternallyMuted(video)) return 0;
  return video?.volume ?? 1;
}

/** Persist the in-memory cue slider value onto the active queue entry. */
function commitActiveCueVolume() {
  if (
    !cueVolumeDirty ||
    previewCueIndex < 0 ||
    previewCueIndex >= mediaQueue.length ||
    pendingCueVolume === null
  ) {
    return;
  }
  mediaQueue[previewCueIndex].cueVolume = pendingCueVolume;
  setPreviewState({ cueVolumeDirty: false });
}

function resolveQueueItemPlaybackVolume(index) {
  if (index >= 0 && index < mediaQueue.length) {
    const itemVol = mediaQueue[index].cueVolume;
    if (Number.isFinite(itemVol)) return itemVol;
  }
  if (pendingCueVolume !== null) return pendingCueVolume;
  return null;
}

function activePresentationOwnsPreviewAudio() {
  return Boolean(
    isQueuePresentationActive() ||
      isActiveMediaWindow() ||
      isLocalAppWindowPresentationActive() ||
      isPlaying,
  );
}

function syncScheduleAfterBibleFeatureChange() {
  if (!bibleUiEnabled) {
    const liveBible =
      isQueuePresentationActive() &&
      queueIndexInRange(currentQueueIndex) &&
      isQueueItemBible(mediaQueue[currentQueueIndex]);
    if (!liveBible && queueIndexInRange(currentQueueIndex) && isQueueItemBible(mediaQueue[currentQueueIndex])) {
      const next = nextPlayableQueueIndexAfter(currentQueueIndex);
      const previous = previousPlayableQueueIndexBefore(currentQueueIndex);
      const target = next >= 0 ? next : previous;
      setScheduleState({ currentQueueIndex: target }, { notify: false });
      setSelectedQueueAnchor(target);
    }
    if (queueIndexInRange(previewCueIndex) && isQueueItemBible(mediaQueue[previewCueIndex])) {
      clearPreviewCue();
    }
    if (
      queueIndexInRange(selectedQueueAnchorIndex) &&
      isQueueItemBible(mediaQueue[selectedQueueAnchorIndex])
    ) {
      const next = nextPlayableQueueIndexAfter(selectedQueueAnchorIndex);
      const previous = previousPlayableQueueIndexBefore(selectedQueueAnchorIndex);
      setSelectedQueueAnchor(next >= 0 ? next : previous);
    }
  }
  renderQueue();
}

function setSelectedQueueAnchor(index, options = {}) {
  const nextIndex = queueIndexInRange(index) ? index : -1;
  const explicit = options.explicit === true
    ? nextIndex >= 0
    : options.explicit !== false && nextIndex === selectedQueueAnchorIndex && queueInsertionSelectionExplicit;
  setScheduleState({
    selectedQueueAnchorIndex: nextIndex,
    queueSelectionRangeAnchorIndex: nextIndex,
    queueInsertionSelectionExplicit: explicit,
  }, { notify: false });
  selectedQueueItems.clear();
  if (selectedQueueAnchorIndex >= 0) {
    selectedQueueItems.add(mediaQueue[selectedQueueAnchorIndex]);
  }
}

function insertQueueEntriesAfterSelection(entries, insertionPoint = null) {
  const nextEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (!nextEntries.length) return -1;
  const requestedIndex = insertionPoint
    ? resolveQueueInsertionPoint(insertionPoint)
    : queueInsertionIndexAfterSelection();
  const insertIndex = Math.max(
    0,
    Math.min(requestedIndex, mediaQueue.length),
  );
  const sectionIndex = scheduleSectionIndexForInsertion(mediaQueue, insertIndex);
  const destinationGroupId = sectionIndex >= 0
    ? mediaQueue[sectionIndex]?.id || null
    : null;
  for (const entry of nextEntries) {
    if (entry?.type !== "section") entry.groupId = destinationGroupId;
  }
  insertScheduleItems(insertIndex, nextEntries);
  revealNewQueueEntries(nextEntries);
  void prewarmScheduleMediaPaths(nextEntries);
  return insertIndex;
}

function hideQueueDropIndicator() {
  if (queueDropIndicator) queueDropIndicator.hidden = true;
  document.querySelectorAll(".queue-item--section.is-drop-target").forEach((row) => {
    row.classList.remove("is-drop-target");
  });
}

function clearSongDragVisualState() {
  setChromeState({ songDragSongId: "" });
  hideQueueDropIndicator();
  document.querySelectorAll(".songs-list-item--dragging").forEach((el) => {
    el.classList.remove("songs-list-item--dragging");
  });
  document.querySelectorAll(".songs-folder-item--drag-over").forEach((el) => {
    el.classList.remove("songs-folder-item--drag-over");
  });
}

function dataTransferHasType(dataTransfer, mimeType) {
  return Boolean(
    dataTransfer?.types &&
      Array.from(dataTransfer.types).includes(mimeType),
  );
}

async function switchQueueItemLive(index, startTime = 0) {
  if (index < 0 || index >= mediaQueue.length) return;
  const item = mediaQueue[index];
  const ownsRequest = audiencePlaybackCoordinator.beginTakeRequest();
  if (item.missing) {
    if (!(await recheckMissingItemForTake(item, ownsRequest))) return;
    index = mediaQueue.indexOf(item);
    if (index < 0 || !ownsRequest()) return;
  }
  if (!isScheduleItemCurrentlyPlayable(mediaQueue[index])) {
    const next = nextPlayableQueueIndexAfter(index);
    if (next < 0) {
      showGnomeToast("No playable items in the schedule");
      return;
    }
    return switchQueueItemLive(next, startTime);
  }
  if (!(await ensurePendingMediaUpdateApproved(index, item))) return;
  if (!ownsRequest()) return;
  index = mediaQueue.indexOf(item);
  if (index < 0) {
    showGnomeToast("The selected schedule item is no longer available");
    return;
  }
  if (queueIndexIsCurrentLivePresentation(index) || queueIndexMatchesCurrentLiveOutput(index)) {
    await restorePreviewToLiveOutput(index);
    return;
  }

  const itemStart =
    queueItemSupportsCueStartTime(item) && Number.isFinite(startTime) && startTime > 0
      ? startTime
      : queueItemCueStartTime(item);
  return takeQueueItemLive(index, itemStart);
}

async function onQueueItemActivate(index, opts = {}) {
  if (index < 0 || index >= mediaQueue.length) return;
  const selectedItem = mediaQueue[index];
  if (selectedItem.unavailableTranslation || (selectedItem.type === "bible" && !bibleUiEnabled)) {
    if (!opts.quietDisabled) {
      showGnomeToast(selectedItem.unavailableTranslation ? "Translation unavailable · check Bible preferences" : "Bible disabled in Preferences");
    }
    return;
  }
  // Even before the audience window exists, Present owns the main preview.
  // Starting a new preview load now would abort an opening PowerPoint deck
  // or change the current item while text and display selection resolve.
  const pendingTake = audiencePlaybackCoordinator.waitForPreviewTurn();
  if (pendingTake) {
    const revision = audiencePlaybackCoordinator.requestRevision;
    if (!(await pendingTake) || revision !== audiencePlaybackCoordinator.requestRevision) return;
    index = mediaQueue.indexOf(selectedItem);
    if (index < 0) return;
  }
  if (selectedItem.missing) {
    const token = nextPreviewLoadToken();
    await refreshMissingFlagsAndWarn({ item: selectedItem, warn: false });
    index = mediaQueue.indexOf(selectedItem);
    if (index < 0 || !isCurrentPreviewLoad(token)) return;
  }
  if (isAudienceLogoHoldActive() && isActiveMediaWindow()) {
    await prepareQueueItemUnderLogoHold(index);
    return;
  }
  if (isAnyAudienceHoldActive() && isActiveMediaWindow()) {
    setSelectedQueueAnchor(index);
    updateQueueSelectionVisual();
    return;
  }
  setSelectedQueueAnchor(index);

  // Local audio also owns the live transport while another item is previewed.
  const idle = !isActiveMediaWindow() && !isLocalAppWindowPresentationActive() && !isQueuePresentationActive();
  const change = beginSchedulePreviewChange(selectedItem, idle);
  if (change?.alreadyVisible) return;
  try {
    await previewSelectedQueueItem(index, idle);
    change?.reveal();
  } catch (error) {
    change?.cancel();
    throw error;
  }
}

async function previewSelectedQueueItem(index, idle) {
  if (idle) {
    const activateIndex = index;
    const item = mediaQueue[activateIndex];
    hideMediaLibraryWorkspaceForSchedulePreview();
    if (!isQueueItemBible(item)) hideBibleWorkspace();
    if (!isQueueItemSong(item) || isQueueItemDeck(item)) hideSongsWorkspace();
    if (!isQueueItemDeck(item)) hideSlidesWorkspace();
    syncPreviewStackSurface();
    if (previewCueIndex >= 0) {
      clearPreviewCue();
    }
    setScheduleState({ currentQueueIndex: activateIndex }, { notify: false });
    renderQueue();
    const token = nextPreviewLoadToken();
    const previewStartTime = queueItemCueStartTime(item);
    await loadQueueItemIntoControlWindow(item, {
      previewLoadToken: token,
      startTime: previewStartTime,
    });
    if (
      !isCurrentPreviewLoad(token) ||
      mediaQueue.indexOf(item) < 0 ||
      !queueIndexInRange(currentQueueIndex) ||
      mediaQueue[currentQueueIndex] !== item
    ) {
      return;
    }
    renderQueue();
    // The loader already installed the staged source and sought to the cue.
    // Persisting selection through saveMediaFile would reload it a second time.
    setPrePathname(item.path);
    scheduleAutosaveProjectState();
    scheduleMediaWatchSync();
    return;
  }

  hideMediaLibraryWorkspaceForSchedulePreview();
  syncPreviewStackSurface();
  await loadQueueItemIntoPreviewCue(index);
}

function revealSchedulePreviewForLibraryPath(localPath) {
  if (!localPath) return false;
  const normalized = normalizeMediaPathForCompare(localPath);
  if (!normalized) return false;
  const candidates = [selectedQueueAnchorIndex, currentQueueIndex, previewCueIndex];
  for (const index of candidates) {
    if (!queueIndexInRange(index)) continue;
    if (normalizeMediaPathForCompare(mediaQueue[index]?.path) !== normalized) continue;
    hideMediaLibraryWorkspaceForSchedulePreview();
    syncPreviewStackSurface();
    void onQueueItemActivate(index).catch((error) => {
      console.error("Failed to reveal the scheduled media preview:", error);
      showGnomeToast(error?.message || "Could not load the scheduled item");
    });
    return true;
  }
  return false;
}

async function pauseQueuePresentationAtBoundary(index) {
  stopLiveAudioPresentation();
  setScheduleState({
    pendingQueueSwitchIndex: null,
    manualBoundaryPauseIndex:
      index >= 0 && index < mediaQueue.length && mediaQueue[index]?.autoAdvance === false
        ? index
        : -1,
  }, { notify: false });
  setPreviewState({ audioOnlyFile: false });
  setPlaybackState({
    mediaPlaybackEndedPending: false,
    isQueuePlaying: false,
    isPlaying: false,
    isActiveMediaWindowCache: false,
    userStopPresentationPending: false,
    playingMediaAudioOnly: false,
  });
  setMasterPauseState(false);
  setMediaCountdownText("");

  if (index >= 0 && index < mediaQueue.length) {
    setScheduleState({ currentQueueIndex: index }, { notify: false });
    setSelectedQueueAnchor(index);
    if (previewCueIndex === index) {
      setScheduleState({ previewCueIndex: -1 }, { notify: false });
      setPreviewState({ pendingCueVolume: null, cueVolumeDirty: false });
      stopPreviewAudioCue();
      clearVideoPreviewCueOverlay();
      syncGtkSliderToCueState();
      syncMediaLoopState({ notify: false });
    }
    const item = mediaQueue[index];
    const previewLoadToken = nextPreviewLoadToken();
    await loadQueueItemIntoControlWindow(item, {
      preservePreviewSeek: false,
      previewLoadToken,
      startTime: queueItemCueStartTime(item),
    });
    if (
      !isCurrentPreviewLoad(previewLoadToken) ||
      !queueIndexInRange(currentQueueIndex) ||
      mediaQueue[currentQueueIndex] !== item
    ) return;
  } else if (queueIndexInRange(currentQueueIndex)) {
    // End of queue: don't wrap or jump back to the top. Keep the last played
    // item highlighted (matching EasyWorship/ProPresenter) instead of
    // deselecting. currentQueueIndex already points at the finished item, so
    // leave it in place and keep it as the selected row.
    setScheduleState({ selectedQueueAnchorIndex: currentQueueIndex }, { notify: false });
  } else {
    setScheduleState({ currentQueueIndex: -1 }, { notify: false });
  }

  renderQueue();
  updateDynUI();
  updatePlayButtonOnMediaWindow();
  saveMediaFile();
  syncPreviewMediaAfterPresentationStateChange();
}

function updateQueueFileLabel(name) {
  const fileNameSpan = document.querySelector(
    ".file-input-label:not(.bible-background-picker) span",
  );
  if (fileNameSpan) {
    fileNameSpan.textContent = name;
    fileNameSpan.title = name;
  }
}

/** True when the preview <video> is showing the same local file as `filePath`. */
function previewShowsSameClipAsPath(filePath) {
  if (!video || !video.src) return false;
  if (!filePath || isNonVideoPresentationItem(filePath) || isLiveStream(filePath)) return false;
  if (isImg(video.src) || isLiveStream(video.src)) return false;
  return (
    normalizeMediaPathForCompare(video.src) ===
    normalizeMediaPathForCompare(filePath)
  );
}

export {
  activePresentationOwnsPreviewAudio, clearSongDragVisualState, commitActiveCueVolume,
  currentCueEditableQueueIndex, currentImplicitNextItem, currentImplicitPreviousItem,
  currentLivePresentationLabel, dataTransferHasType, findQueueIndexByPath,
  getLivePreviewDisplayVolume, hideQueueDropIndicator, insertQueueEntriesAfterSelection,
  isNonVideoPresentationItem, isPreparingSeparateCue, isQueuePresentationActive,
  liveTakeTarget, matchingLiveQueueItem, mediaSourcesMatch, nextQueueBoundaryIndex,
  normalizedQueueItemCueStartTime, normalizeLiveEdgeQueueItemsForSources, onQueueItemActivate,
  pauseQueuePresentationAtBoundary, previewShowsSameClipAsPath,
  queueClearBlockedByLivePresentation, queueIndexIsCurrentLivePresentation,
  queueIndexIsLiveForDisplay, queueItemCueStartTime, queueItemForPath,
  queueItemIsLiveEdgeStream, queueItemStageLabel, queueItemSupportsCueStartTime,
  queueStartIndexForPresent, resolveQueueItemPlaybackVolume,
  revealSchedulePreviewForLibraryPath, setActiveCueVolume, setCueStartTime,
  setSelectedQueueAnchor, shouldAdvanceAfterCurrentItemEnds, shouldAutoTransitionToIndex,
  switchQueueItemLive, syncScheduleAfterBibleFeatureChange, updateQueueFileLabel,
  validMediaStartTime,
};
