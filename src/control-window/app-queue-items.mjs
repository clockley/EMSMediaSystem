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
  bibleUriPrefix, classifyQueueMediaType, isSongPath, mediaSourceAsLocalPath,
} from "../shared/app-media-utils.mjs";
import { isDeckPath } from "../shared/app-slide-utils.mjs";
import {
  firstPlayableScheduleIndex, isScheduleItemPlayable, isScheduleItemVisible,
  isScheduleSectionItem, nextPlayableScheduleIndex, previousPlayableScheduleIndex,
} from "../shared/schedule-item-availability.mjs";
import {
  activeResolvedMediaFile, mediaFile,
} from "./app-renderer-state.mjs";
import {
  bibleUiEnabled, currentQueueIndex, mediaQueue,
} from "./app-schedule-state.mjs";

function scheduleAvailabilityOptions() {
  return { bibleUiEnabled };
}

function isScheduleItemCurrentlyVisible(item) {
  return isScheduleItemVisible(item, scheduleAvailabilityOptions());
}

function isScheduleItemCurrentlyPlayable(item) {
  return isScheduleItemPlayable(item, scheduleAvailabilityOptions());
}

function isQueueItemSection(item) {
  return isScheduleSectionItem(item);
}

function nextPlayableQueueIndexAfter(fromIndex) {
  return nextPlayableScheduleIndex(mediaQueue, fromIndex, scheduleAvailabilityOptions());
}

function previousPlayableQueueIndexBefore(fromIndex) {
  return previousPlayableScheduleIndex(mediaQueue, fromIndex, scheduleAvailabilityOptions());
}

function firstPlayableQueueIndex() {
  return firstPlayableScheduleIndex(mediaQueue, scheduleAvailabilityOptions());
}

function isQueueItemBible(item) {
  return Boolean(item && (item.type === "bible" || item.path?.startsWith?.(bibleUriPrefix)));
}

function isQueueItemSong(item) {
  return Boolean(
    item &&
      (item.type === "song" || isSongPath(item.path) || item.songSnapshot),
  );
}

function isQueueItemDeck(item) {
  return Boolean(
    item &&
      (item.type === "deck" ||
        item.source?.kind === "deck" ||
        item.source?.deckId ||
        isDeckPath(item.path)),
  );
}

function isQueueItemAudio(item) {
  return Boolean(
    item &&
      (item.type === "audio" || classifyQueueMediaType(item.path) === "audio"),
  );
}

function isQueueItemImage(item) {
  return Boolean(
    item && (item.type === "image" || classifyQueueMediaType(item.path) === "image"),
  );
}

function isQueueItemPptx(item) {
  return Boolean(
    item && (item.type === "pptx" || classifyQueueMediaType(item.path) === "pptx"),
  );
}

function isQueueItemVideo(item) {
  return Boolean(
    item &&
      (item.type === "video" || classifyQueueMediaType(item.path) === "video"),
  );
}

function isQueueItemTransitionCapable(item) {
  return isQueueItemBible(item) || isQueueItemSong(item) || isQueueItemPptx(item) ||
    isQueueItemImage(item) || isQueueItemVideo(item);
}

function queueIndexInRange(index) {
  return Number.isInteger(index) && index >= 0 && index < mediaQueue.length;
}

function currentLiveQueueItem() {
  return currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length
    ? mediaQueue[currentQueueIndex]
    : null;
}

/** Canonical form for comparing a queue path to the preview element's `src`. */
function normalizeMediaPathForCompare(filePath) {
  if (!filePath || typeof filePath !== "string") return "";
  // Only local URLs need decoding. A native filename can contain a literal
  // percent escape, and a remote URL's query can identify the video.
  const path = mediaSourceAsLocalPath(filePath.trim()).replace(/\\/g, "/");
  return /^(?:[a-z]:\/|\/\/)/i.test(path) ? path.toLowerCase() : path;
}

function mediaPathMatchesCurrentLiveMedia(filePath) {
  if (!filePath) return false;
  const normalized = normalizeMediaPathForCompare(filePath);
  return (
    normalized === normalizeMediaPathForCompare(mediaFile) ||
    normalized === normalizeMediaPathForCompare(activeResolvedMediaFile)
  );
}

function removeFileProtocol(filePath) {
  return mediaSourceAsLocalPath(filePath);
}

export {
  currentLiveQueueItem, firstPlayableQueueIndex, isQueueItemAudio, isQueueItemBible,
  isQueueItemDeck, isQueueItemImage, isQueueItemPptx, isQueueItemSection, isQueueItemSong,
  isQueueItemTransitionCapable, isQueueItemVideo, isScheduleItemCurrentlyPlayable,
  isScheduleItemCurrentlyVisible, mediaPathMatchesCurrentLiveMedia,
  nextPlayableQueueIndexAfter, normalizeMediaPathForCompare, previousPlayableQueueIndexBefore,
  queueIndexInRange, removeFileProtocol,
};
