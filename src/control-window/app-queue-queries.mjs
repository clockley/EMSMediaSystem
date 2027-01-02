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
import { clampQueueStartTime, isFileBackedMediaPath, isNonVideoPresentationPath } from "../shared/app-media-utils.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { bibleQueueItemDisplayNames } from "./app-bible-queue.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { isImg, isLiveStream, isNetworkStreamSource } from "./app-media-kind.mjs";
import { isLocalAppWindowPresentationActive } from "./app-media-queries.mjs";
import { matchYouTubeNetworkUrl } from "./app-network-preview-helpers.mjs";
import {
  networkPreviewCueSource, networkPreviewMirrorLiveEdge, networkPreviewMirrorSource,
} from "./app-network-preview-state.mjs";
import {
  bibleLowerThirdOutputActive, bibleShowNowModeActive, liveTextTitle, songShowNowModeActive, stageContentCache,
} from "./app-output-state.mjs";
import {
  activeMediaWindowContentType, isActiveMediaWindow, isPlaying, isQueuePlaying,
  userStopPresentationPending,
} from "./app-playback-state.mjs";
import {
  activePreviewResolvedMediaFile, activeResolvedMediaFile, mediaFile, pendingCueVolume, previewAudio,
  previewCueVideo,
} from "./app-preview-state.mjs";
import {
  currentLiveQueueItem, firstPlayableQueueIndex, isQueueItemAudio, isQueueItemBible, isQueueItemImage,
  isQueueItemPptx, isQueueItemSong, isQueueItemVideo, isScheduleItemCurrentlyPlayable,
  nextPlayableQueueIndexAfter, normalizeMediaPathForCompare, previousPlayableQueueIndexBefore,
  queueIndexInRange,
} from "./app-queue-items.mjs";
import {
  currentQueueIndex, mediaQueue, pendingQueueSwitchIndex, previewAudioCueIndex, previewCueIndex,
  previewCueVideoIndex,
} from "./app-schedule-state.mjs";

function queueItemOwnsControlPreview(item) {
  return (
    item &&
    isFileBackedMediaPath(item.path) &&
    !isQueueItemPptx(item) &&
    !isQueueItemBible(item) &&
    !isQueueItemSong(item)
  );
}

function currentQueuePreviewItem() {
  if (currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length) {
    return mediaQueue[currentQueueIndex];
  }
  return queueItemForPath(mediaFile);
}

function networkPreviewMirrorLiveEdgeMatches(...sources) {
  if (!networkPreviewMirrorLiveEdge || !networkPreviewMirrorSource) return false;
  return sources.some((source) => mediaSourcesMatch(networkPreviewMirrorSource, source));
}

function isNetworkVideoPreviewCueActive() {
  const cue = currentPreviewCue();
  return Boolean(
    isVideoPreviewCueActive() &&
      cue &&
      (isNetworkStreamSource(cue.item?.path) ||
        isNetworkStreamSource(networkPreviewCueSource)),
  );
}

function activeNetworkPreviewSource() {
  const liveItem = currentLiveQueueItem();
  const candidates = [
    mediaFile,
    activeResolvedMediaFile,
    activePreviewResolvedMediaFile,
    liveItem?.path,
  ];
  return candidates.find((source) => isNetworkStreamSource(source)) || "";
}

function networkPreviewUsesRendererCapture() {
  return Boolean(
    currentMode === MEDIAPLAYER &&
      isActiveMediaWindow() &&
      activeMediaWindowContentType === "video" &&
      activeNetworkPreviewSource(),
  );
}

function networkPreviewSourceHidesScrubber(source) {
  if (typeof source !== "string" || source.trim().length === 0) return false;
  return /\.m3u8(?:[?#]|$)/i.test(
    source,
  );
}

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

function isAudioPreviewCueActive() {
  const cue = currentPreviewCue();
  return Boolean(
    previewAudio &&
      cue &&
      isQueueItemAudio(cue.item) &&
      previewAudioCueIndex === previewCueIndex,
  );
}

function isVideoPreviewCueActive() {
  const cue = currentPreviewCue();
  return Boolean(
    previewCueVideo &&
      cue &&
      !isQueueItemAudio(cue.item) &&
      previewCueVideoIndex === previewCueIndex &&
      !previewCueVideo.hidden,
  );
}

function currentPreviewCue() {
  if (previewCueIndex < 0 || previewCueIndex >= mediaQueue.length) {
    return null;
  }
  const item = mediaQueue[previewCueIndex];
  if (!item) return null;
  return {
    index: previewCueIndex,
    item,
    startTime: queueItemCueStartTime(item),
  };
}

function nextPlayableQueueItemStageText(fromIndex = currentQueueIndex) {
  const index = nextPlayableQueueIndexAfter(fromIndex);
  return index >= 0 ? queueItemStageLabel(mediaQueue[index]) : "";
}

function stageNextContentForItem(item = currentLiveQueueItem(), options = {}) {
  const itemIndex = item ? mediaQueue.indexOf(item) : -1;
  const rawCue = typeof currentPreviewCue === "function" ? currentPreviewCue() : null;
  const cueItem =
    rawCue &&
    Number.isInteger(rawCue.index) &&
    rawCue.index >= 0 &&
    rawCue.index < mediaQueue.length &&
    mediaQueue[rawCue.index] === rawCue.item &&
    rawCue.item &&
    rawCue.item !== item &&
    (typeof isScheduleItemCurrentlyPlayable !== "function" ||
      isScheduleItemCurrentlyPlayable(rawCue.item))
      ? rawCue.item
      : null;
  const nextSlide = typeof options.nextSlide === "string" ? options.nextSlide : "";
  const fallbackItemText =
    typeof options.nextItemText === "string"
      ? options.nextItemText
      : itemIndex >= 0
        ? nextPlayableQueueItemStageText(itemIndex)
        : "";
  const cueText = cueItem ? queueItemStageLabel(cueItem) || "" : "";
  const next = cueItem ? cueText : nextSlide ? nextSlide : fallbackItemText || "";
  const nextIsItem = cueItem
    ? Boolean(cueText)
    : nextSlide
      ? false
      : Boolean(next);
  const nextPptxSlideIndex =
    !cueItem &&
    Number.isInteger(options.nextPptxSlideIndex) &&
    options.nextPptxSlideIndex >= 0
      ? options.nextPptxSlideIndex
      : null;
  const itemKind =
    options.mediaKind ||
    (typeof isQueueItemAudio === "function" && isQueueItemAudio(item)
      ? "audio"
      : typeof isQueueItemPptx === "function" && isQueueItemPptx(item)
        ? "pptx"
        : typeof isQueueItemImage === "function" && isQueueItemImage(item)
          ? "image"
          : typeof isQueueItemVideo === "function" && isQueueItemVideo(item)
            ? "video"
            : "text");
  const currentMedia = item
    ? {
        kind: itemKind,
        name: queueItemStageLabel(item) || "",
      }
    : {
        kind: options.mediaKind || "text",
        name: "",
      };
  return {
    next,
    nextSlide,
    nextIsItem,
    pptxSlideIndex: nextPptxSlideIndex,
    currentMediaSourcePath: options.currentMediaSourcePath || "",
    currentMedia,
    nextMedia: stageContentCache.nextMedia || null,
  };
}

export {
  stageNextContentForItem,
  nextPlayableQueueItemStageText,
  activeNetworkPreviewSource, activePresentationOwnsPreviewAudio,
  clearUnsupportedQueueItemCueStartTime, currentCueEditableQueueIndex, currentImplicitNextItem,
  currentImplicitPreviousItem, currentLivePresentationLabel, currentPreviewCue,
  currentQueuePreviewItem, findQueueIndexByPath, isAudioPreviewCueActive,
  isNetworkVideoPreviewCueActive, isNonVideoPresentationItem, isPreparingSeparateCue,
  isQueuePresentationActive, isVideoPreviewCueActive, matchingLiveQueueItem, mediaSourcesMatch,
  networkPreviewMirrorLiveEdgeMatches, networkPreviewSourceHidesScrubber,
  networkPreviewUsesRendererCapture, nextQueueBoundaryIndex, normalizedQueueItemCueStartTime,
  queueClearBlockedByLivePresentation, queueIndexIsCurrentLivePresentation,
  queueIndexIsLiveForDisplay, queueIndexMatchesCurrentLiveOutput, queueItemCueStartTime,
  queueItemForPath, queueItemIsLiveEdgeStream, queueItemMatchesAnySource, queueItemOwnsControlPreview,
  queueItemStageLabel, queueItemSupportsCueStartTime, queueStartIndexForPresent,
  resolveQueueItemPlaybackVolume, shouldAutoTransitionToIndex, validMediaStartTime,
};
