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

import { notifyPresentationChanged } from "./app-presentation-events.mjs";

// Owner of the schedule (media queue) and every index that points into it.
// Other modules read the live bindings and change them only through the
// functions below, so index bookkeeping stays in one place.

/** @type {{ path: string, name: string, type: string, cueStartTime?: number, cueVolume?: number, loop?: boolean, pptxSlideIndex?: number }[]} */
export let mediaQueue = [];
export let currentQueueIndex = -1;
export let previewCueIndex = -1;
export let selectedQueueAnchorIndex = -1;
export let queueSelectionRangeAnchorIndex = -1;
export let queueInsertionSelectionExplicit = false;
export let manualBoundaryPauseIndex = -1;
export let previewAudioCueIndex = -1;
export let previewCueVideoIndex = -1;
export let liveAudioQueueIndex = -1;
/** When set, closing the media window switches to this queue index instead of advancing/stopping. */
export let pendingQueueSwitchIndex = null;
export let bibleUiEnabled = true;

export function getMediaQueue() {
  return mediaQueue;
}

export function getCurrentQueueIndex() {
  return currentQueueIndex;
}

// Keys whose change is visible to remote clients.
const presentationKeys = ["currentQueueIndex", "liveAudioQueueIndex", "pendingQueueSwitchIndex"];

export function setScheduleState(patch, { notify = true } = {}) {
  if (Object.hasOwn(patch, "mediaQueue")) mediaQueue = patch.mediaQueue;
  if (Object.hasOwn(patch, "currentQueueIndex")) currentQueueIndex = patch.currentQueueIndex;
  if (Object.hasOwn(patch, "previewCueIndex")) previewCueIndex = patch.previewCueIndex;
  if (Object.hasOwn(patch, "selectedQueueAnchorIndex")) selectedQueueAnchorIndex = patch.selectedQueueAnchorIndex;
  if (Object.hasOwn(patch, "queueSelectionRangeAnchorIndex")) queueSelectionRangeAnchorIndex = patch.queueSelectionRangeAnchorIndex;
  if (Object.hasOwn(patch, "queueInsertionSelectionExplicit")) queueInsertionSelectionExplicit = patch.queueInsertionSelectionExplicit;
  if (Object.hasOwn(patch, "manualBoundaryPauseIndex")) manualBoundaryPauseIndex = patch.manualBoundaryPauseIndex;
  if (Object.hasOwn(patch, "previewAudioCueIndex")) previewAudioCueIndex = patch.previewAudioCueIndex;
  if (Object.hasOwn(patch, "previewCueVideoIndex")) previewCueVideoIndex = patch.previewCueVideoIndex;
  if (Object.hasOwn(patch, "liveAudioQueueIndex")) liveAudioQueueIndex = patch.liveAudioQueueIndex;
  if (Object.hasOwn(patch, "pendingQueueSwitchIndex")) pendingQueueSwitchIndex = patch.pendingQueueSwitchIndex;
  if (Object.hasOwn(patch, "bibleUiEnabled")) bibleUiEnabled = patch.bibleUiEnabled;
  if (notify && presentationKeys.some(key => Object.hasOwn(patch, key))) {
    notifyPresentationChanged();
  }
}

export const scheduleStateKeys = [
  "mediaQueue", "currentQueueIndex", "previewCueIndex", "selectedQueueAnchorIndex",
  "queueSelectionRangeAnchorIndex", "queueInsertionSelectionExplicit",
  "manualBoundaryPauseIndex", "previewAudioCueIndex", "previewCueVideoIndex",
  "liveAudioQueueIndex", "pendingQueueSwitchIndex", "bibleUiEnabled",
];

export function shiftQueueIndexesForInsertion(insertIndex, count) {
  if (count <= 0) return;
  if (currentQueueIndex >= insertIndex) currentQueueIndex += count;
  if (previewCueIndex >= insertIndex) previewCueIndex += count;
  if (selectedQueueAnchorIndex >= insertIndex) selectedQueueAnchorIndex += count;
  if (queueSelectionRangeAnchorIndex >= insertIndex) queueSelectionRangeAnchorIndex += count;
  if (previewAudioCueIndex >= insertIndex) previewAudioCueIndex += count;
  if (previewCueVideoIndex >= insertIndex) previewCueVideoIndex += count;
  if (liveAudioQueueIndex >= insertIndex) liveAudioQueueIndex += count;
  if (manualBoundaryPauseIndex >= insertIndex) manualBoundaryPauseIndex += count;
  if (
    Number.isInteger(pendingQueueSwitchIndex) &&
    pendingQueueSwitchIndex >= insertIndex
  ) {
    pendingQueueSwitchIndex += count;
  }
}

/** Replace every schedule item in place (the array identity is stable). */
export function replaceScheduleQueue(items) {
  mediaQueue.splice(0, mediaQueue.length, ...items);
}

/** Insert items at `index` and shift every index that pointed at or past it. */
export function insertScheduleItems(index, items) {
  mediaQueue.splice(index, 0, ...items);
  shiftQueueIndexesForInsertion(index, items.length);
}

/** Insert items at `index` without shifting indexes (caller owns the bookkeeping). */
export function insertScheduleItemsRaw(index, items) {
  mediaQueue.splice(index, 0, ...items);
}

export function removeScheduleItem(index) {
  return mediaQueue.splice(index, 1)[0];
}

/** Replace one item with several; indexes after it shift by `items.length - 1`. */
export function splitScheduleItem(index, items) {
  mediaQueue.splice(index, 1, ...items);
  shiftQueueIndexesForInsertion(index + 1, items.length - 1);
}
