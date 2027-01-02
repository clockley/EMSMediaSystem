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
  classifyQueueMediaType, isBiblePath, isSongPath, mediaSourceAsLocalPath, pathToMediaUrl,
} from "../shared/app-media-utils.mjs";
import { isDeckPath } from "../shared/app-slide-utils.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { isImg, isNetworkStreamSource } from "./app-media-kind.mjs";
import { networkPreviewMirrorSource } from "./app-network-preview-state.mjs";
import { isActiveMediaWindow, isPlaying, liveAudio, playingMediaAudioOnly } from "./app-playback-state.mjs";
import {
  activePreviewResolvedMediaFile, activeResolvedMediaFile, audioOnlyFile, mediaFile, video,
} from "./app-preview-state.mjs";
import { isQueueItemAudio, normalizeMediaPathForCompare } from "./app-queue-items.mjs";
import { invoke } from "./app-renderer-bridge.mjs";
import { currentQueueIndex, liveAudioQueueIndex, mediaQueue } from "./app-schedule-state.mjs";

function isLikelyAudioItem(filePath) {
  return classifyQueueMediaType(filePath) === "audio";
}

function mediaElementComparableSource(mediaEl = video) {
  const src = mediaEl?.src || "";
  if (!src) return "";
  return mediaSourceAsLocalPath(src);
}

function mediaElementLoadedAudioOnly(mediaEl, filePath) {
  if (isLikelyAudioItem(filePath)) return true;
  if (isBiblePath(filePath) || isSongPath(filePath) || isDeckPath(filePath)) return false;
  if (isImg(filePath) || classifyQueueMediaType(filePath) === "pptx") return false;

  const videoTracks = mediaEl?.videoTracks;
  if (!videoTracks || typeof videoTracks.length !== "number") {
    return false;
  }

  return videoTracks.length === 0;
}

function isLocalAppWindowPresentationActive() {
  if (currentMode !== MEDIAPLAYER || isActiveMediaWindow()) return false;
  const localPlaying = Boolean(
    isPlaying ||
      playingMediaAudioOnly ||
      liveAudio?.paused === false,
  );
  if (!localPlaying) return false;

  const currentItem =
    currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length
      ? mediaQueue[currentQueueIndex]
      : null;
  const sourcePath = mediaFile || video?.src || currentItem?.path || "";
  return Boolean(
    playingMediaAudioOnly ||
      liveAudioQueueIndex >= 0 ||
      audioOnlyFile ||
      isQueueItemAudio(currentItem) ||
      mediaElementLoadedAudioOnly(video, sourcePath),
  );
}

const videoPosterRequestIds = new WeakMap();

const videoPosterSourcePaths = new WeakMap();

let nextVideoPosterRequestId = 1;

function currentPreviewSourcePath() {
  const src = video?.src || "";
  return mediaFile || mediaElementComparableSource(video);
}

function previewElementSourceMatchesMediaFile(
  sourcePath = mediaElementComparableSource(video),
  filePath = mediaFile,
) {
  if (!filePath) return !sourcePath;
  if (networkPreviewRepresentsMediaFile(filePath)) return true;
  return normalizeMediaPathForCompare(sourcePath) === normalizeMediaPathForCompare(filePath);
}

function clearVideoPoster(mediaEl) {
  if (!mediaEl) return;
  videoPosterRequestIds.set(mediaEl, nextVideoPosterRequestId++);
  videoPosterSourcePaths.delete(mediaEl);
  mediaEl.removeAttribute("poster");
}

async function applyVideoPoster(mediaEl, sourcePath) {
  if (!mediaEl || !sourcePath || isNetworkStreamSource(sourcePath)) {
    clearVideoPoster(mediaEl);
    return;
  }
  if (videoPosterSourcePaths.get(mediaEl) === sourcePath) return;
  const requestId = nextVideoPosterRequestId++;
  videoPosterRequestIds.set(mediaEl, requestId);
  videoPosterSourcePaths.set(mediaEl, sourcePath);
  mediaEl.removeAttribute("poster");
  try {
    const poster = await invoke("generate-video-poster", sourcePath);
    if (videoPosterRequestIds.get(mediaEl) !== requestId) return;
    if (!poster?.ok || typeof poster.output !== "string" || !poster.output) {
      videoPosterSourcePaths.delete(mediaEl);
      return;
    }
    const cacheVersion = Number.isFinite(poster.mtime) ? String(poster.mtime) : undefined;
    mediaEl.poster = pathToMediaUrl(poster.output, cacheVersion);
  } catch (error) {
    if (videoPosterRequestIds.get(mediaEl) === requestId) {
      videoPosterSourcePaths.delete(mediaEl);
      console.warn("Failed to generate video poster:", error);
    }
  }
}

let networkPreviewTransportState = {
  currentTime: 0,
  duration: 0,
  updatedAt: 0,
  paused: true,
  volume: 1,
  muted: false,
  mediaFile: "",
};

export function getNetworkPreviewTransportState() {
  return networkPreviewTransportState;
}

const NETWORK_PREVIEW_PREROLL_BUFFER_SECONDS = 12;

const NETWORK_PREVIEW_PREROLL_TIMEOUT_MS = 12000;

function networkPreviewRepresentsMediaFile(filePath) {
  if (!isNetworkStreamSource(filePath)) return false;
  const liveItem =
    currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length
      ? mediaQueue[currentQueueIndex]
      : null;
  return [
    liveItem?.path,
    networkPreviewMirrorSource,
    activePreviewResolvedMediaFile,
    activeResolvedMediaFile,
  ].some(
    (candidate) =>
      candidate &&
      normalizeMediaPathForCompare(candidate) === normalizeMediaPathForCompare(filePath),
  );
}

function setNetworkPreviewTransportState(value) {
  networkPreviewTransportState = value;
}

export {
  NETWORK_PREVIEW_PREROLL_BUFFER_SECONDS, NETWORK_PREVIEW_PREROLL_TIMEOUT_MS, applyVideoPoster,
  clearVideoPoster, currentPreviewSourcePath, isLikelyAudioItem, isLocalAppWindowPresentationActive,
  mediaElementComparableSource, mediaElementLoadedAudioOnly, networkPreviewTransportState,
  previewElementSourceMatchesMediaFile, setNetworkPreviewTransportState,
};
