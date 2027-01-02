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

import { classifyQueueMediaType, isBiblePath, isSongPath, pptxRegex } from "../shared/app-media-utils.mjs";
import { repeatButton, videoWrapper } from "./app-chrome-state.mjs";
import { isImg, isLiveStream } from "./app-media-kind.mjs";
import { currentPreviewSourcePath } from "./app-media-queries.mjs";
import {
  activeMediaWindowContentType, isActiveMediaWindow, liveAudio, playingMediaAudioOnly,
} from "./app-playback-state.mjs";
import { mediaFile, previewAudio, previewCueVideo, video } from "./app-preview-state.mjs";
import { normalizeMediaPathForCompare } from "./app-queue-items.mjs";
import {
  currentPreviewCue, isAudioPreviewCueActive, isVideoPreviewCueActive, nextQueueBoundaryIndex,
  shouldAutoTransitionToIndex,
} from "./app-queue-queries.mjs";
import { invoke } from "./app-renderer-bridge.mjs";
import { currentQueueIndex, liveAudioQueueIndex, mediaQueue } from "./app-schedule-state.mjs";

const mediaLoopByPath = new Map();

function mediaPathSupportsLoop(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  if (isBiblePath(filePath) || isSongPath(filePath) || pptxRegex.test(filePath) || isImg(filePath)) {
    return false;
  }
  if (isLiveStream(filePath)) return false;
  const type = classifyQueueMediaType(filePath);
  return type === "video" || type === "audio" || type === "file";
}

function mediaLoopKey(filePath) {
  return normalizeMediaPathForCompare(filePath);
}

function queueItemSupportsLoop(item) {
  return Boolean(item && mediaPathSupportsLoop(item.path));
}

function loopEnabledForQueueItem(item) {
  return queueItemSupportsLoop(item) && item.loop === true;
}

function queueLoopTarget(index) {
  if (!Number.isInteger(index) || index < 0 || index >= mediaQueue.length) {
    return null;
  }
  const item = mediaQueue[index];
  return item ? { type: "queue", index, item, path: item.path } : null;
}

function pathLoopTarget(filePath) {
  return filePath ? { type: "path", path: filePath } : null;
}

function liveLoopTarget(filePath = mediaFile) {
  if (
    liveAudioQueueIndex >= 0 &&
    liveAudioQueueIndex < mediaQueue.length &&
    queueItemSupportsLoop(mediaQueue[liveAudioQueueIndex]) &&
    (playingMediaAudioOnly || liveAudio?.src)
  ) {
    return queueLoopTarget(liveAudioQueueIndex);
  }
  if (
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    queueItemSupportsLoop(mediaQueue[currentQueueIndex])
  ) {
    return queueLoopTarget(currentQueueIndex);
  }
  return pathLoopTarget(filePath);
}

function loopControlTarget() {
  const cue = currentPreviewCue();
  if (cue && queueItemSupportsLoop(cue.item)) {
    return queueLoopTarget(cue.index);
  }
  const liveTarget = liveLoopTarget();
  if (loopTargetSupportsLoop(liveTarget)) {
    return liveTarget;
  }
  return pathLoopTarget(currentPreviewSourcePath());
}

function loopTargetSupportsLoop(target) {
  if (!target) return false;
  if (target.item) return queueItemSupportsLoop(target.item);
  return mediaPathSupportsLoop(target.path);
}

function loopEnabledForMediaPath(filePath) {
  const key = mediaLoopKey(filePath);
  return Boolean(key && mediaPathSupportsLoop(filePath) && mediaLoopByPath.get(key));
}

function loopTargetEnabled(target) {
  if (!loopTargetSupportsLoop(target)) return false;
  if (target.item) return loopEnabledForQueueItem(target.item);
  return loopEnabledForMediaPath(target.path);
}

function loopEnabledForLiveMedia(filePath = mediaFile) {
  return loopTargetEnabled(liveLoopTarget(filePath));
}

function setLoopTargetEnabled(target, enabled) {
  if (!loopTargetSupportsLoop(target)) return false;
  if (target.item) {
    target.item.loop = !!enabled;
    return true;
  }
  const key = mediaLoopKey(target.path);
  if (!key) return false;
  if (enabled) {
    mediaLoopByPath.set(key, true);
  } else {
    mediaLoopByPath.delete(key);
  }
  return true;
}

function applyLoopStateToPreviewMedia() {
  const liveEnabled = loopEnabledForLiveMedia();
  const cue = currentPreviewCue();
  const cueEnabled = cue ? loopTargetEnabled(queueLoopTarget(cue.index)) : false;
  if (video) {
    video.loop = liveEnabled;
  }
  if (liveAudio) {
    liveAudio.loop = liveEnabled;
  }
  if (previewAudio) {
    previewAudio.loop = isAudioPreviewCueActive() && cueEnabled;
  }
  if (previewCueVideo) {
    previewCueVideo.loop = isVideoPreviewCueActive() && cueEnabled;
  }
  return loopTargetEnabled(loopControlTarget());
}

function updateLoopControlState() {
  const target = loopControlTarget();
  const supportsLoop = loopTargetSupportsLoop(target);
  const active = loopTargetEnabled(target);
  const loopBadge = document.getElementById("loopStatusBadge");
  const wrapper = videoWrapper || document.querySelector(".video-wrapper");

  if (repeatButton) {
    repeatButton.classList.toggle("active", active);
    repeatButton.disabled = !supportsLoop;
    repeatButton.setAttribute("aria-pressed", active ? "true" : "false");
    repeatButton.setAttribute("aria-disabled", supportsLoop ? "false" : "true");
    repeatButton.title = supportsLoop
      ? active
        ? "Loop on for this item - auto advance paused"
        : "Loop off for this item"
      : "Loop unavailable for this item";
  }
  if (loopBadge) {
    loopBadge.hidden = !active;
  }
  if (wrapper) {
    wrapper.dataset.loopActive = active ? "true" : "false";
  }
}

function activeMediaWindowSupportsLoop() {
  const target = liveLoopTarget();
  return Boolean(
    isActiveMediaWindow() &&
      activeMediaWindowContentType === "video" &&
      loopTargetSupportsLoop(target),
  );
}

async function notifyMediaWindowLoopState() {
  if (!activeMediaWindowSupportsLoop()) return;
  try {
    await invoke("set-media-loop-status", loopEnabledForLiveMedia());
  } catch (err) {
    console.error("Failed to sync media window loop state:", err);
  }
}

function syncMediaLoopState({ notify = true } = {}) {
  applyLoopStateToPreviewMedia();
  updateLoopControlState();
  if (notify) {
    void notifyMediaWindowLoopState();
  }
}

function shouldAdvanceAfterCurrentItemEnds() {
  if (loopEnabledForLiveMedia()) return false;
  return shouldAutoTransitionToIndex(nextQueueBoundaryIndex());
}

export {
  liveLoopTarget, loopControlTarget, loopEnabledForLiveMedia, loopEnabledForQueueItem,
  loopTargetEnabled, loopTargetSupportsLoop, mediaPathSupportsLoop, setLoopTargetEnabled,
  shouldAdvanceAfterCurrentItemEnds, syncMediaLoopState, updateLoopControlState,
};
