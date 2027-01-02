/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Preview stack surfaces, video posters, empty-state, and restore-to-live helpers.
 */

import { isImagePreviewCueActive, restoreCountdownForLiveMedia } from "../shared/app-countdown.mjs";
import { isFileBackedMediaPath, pathToMediaUrl } from "../shared/app-media-utils.mjs";
import { isSavedPptxSlideIndex } from "../shared/app-pptx-utils.mjs";
import { resetPreviewWarningState } from "../shared/app-toasts.mjs";
import { setPrePathname } from "./app-media-runtime.mjs";
import { loadBibleEntryIntoEditor, resolvedBibleEntryForItem } from "./app-bible-workspace.mjs";
import { isNetworkStreamSource } from "./app-confidence-monitor.mjs";
import {
  queueItemMediaCacheBust, resolveQueueItemMediaPath, syncMediaLoopState,
} from "./app-media-loop.mjs";
import {
  handleImageDisplay, handleMediaPlayback, refreshPreviewControlsForCurrentMedia,
  setMediaCountdownOverlayVisible, setMediaCountdownText, stopLiveAudioPresentation,
  syncPlayPauseIconToControlMedia, syncPreviewAudioTrackState,
} from "./app-media-runtime.mjs";
import {
  networkPreviewRepresentsMediaFile, resetNetworkPreviewStatus, stopNetworkPreviewRtcCapture,
} from "./app-network-preview.mjs";
import {
  openMediaFilesDialog, selectNavigationForQueueItem, syncGtkSliderToCueState,
} from "./app-operator-chrome.mjs";
import {
  clearVideoPreviewCueOverlay, isAudioPreviewCueActive, isVideoPreviewCueActive,
  loadQueueItemIntoControlWindow, stopPreviewAudioCue, updatePreviewCueUI,
} from "./app-presentation-playback.mjs";
import {
  getLivePptxSlideFromMediaWindow, hidePptxPreview, isPptxPreviewVisible, loadPptxPreview,
  pptxStartSlideForItem, restoreNonPptxPreviewSurface,
} from "./app-preview-controller.mjs";
import {
  isCurrentPreviewLoad, mediaElementComparableSource, nextPreviewLoadToken,
  refreshLiveAudioControls,
} from "./app-preview-playback.mjs";
import {
  isQueueItemBible, isQueueItemDeck, isQueueItemImage, isQueueItemPptx, isQueueItemSong,
  isQueueItemVideo, normalizeMediaPathForCompare,
} from "./app-queue-items.mjs";
import {
  commitActiveCueVolume, queueItemCueStartTime, queueItemForPath, updateQueueFileLabel,
} from "./app-queue-playback.mjs";
import { invoke } from "./app-renderer-bridge.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { liveAudio, setPlaybackState } from "./app-playback-state.mjs";
import { activePreviewResolvedMediaFile, activeResolvedMediaFile, clearMediaPlayerInput, mediaFile, setMediaPlayerFilePaths, video, setPreviewState } from "./app-preview-state.mjs";
import { currentQueueIndex, liveAudioQueueIndex, mediaQueue, previewCueIndex, setScheduleState } from "./app-schedule-state.mjs";
import { renderQueue } from "./app-schedule-controller.mjs";
import {
  loadDeckQueueItemIntoWorkspace, loadSongItemIntoWorkspace,
} from "./app-song-slides-workspace.mjs";
import {
  hideBibleWorkspace, hideSlidesWorkspace, hideSongsWorkspace,
  isPreviewWorkspaceOverlayVisible, showBibleWorkspace, showSlidesWorkspace,
  showSongsWorkspace,
} from "./app-workspace-shell.mjs";
import { setNetworkPreviewState } from "./app-network-preview-state.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";

const PREVIEW_SURFACE_LIVE = "live";
const PREVIEW_SURFACE_CUE_VIDEO = "cue-video";
const PREVIEW_SURFACE_CUE_IMAGE = "cue-image";
const PREVIEW_SURFACE_CUE_AUDIO = "cue-audio";
const PREVIEW_SURFACE_PPTX = "pptx";
const PREVIEW_SURFACE_BIBLE = "bible";
const PREVIEW_SURFACE_SONGS = "songs";
const PREVIEW_SURFACE_SLIDES = "slides";

const videoPosterRequestIds = new WeakMap();

const videoPosterSourcePaths = new WeakMap();

let nextVideoPosterRequestId = 1;

function previewStackElement() {
  return document.getElementById("previewStack");
}

function setPreviewStackSurface(surface = PREVIEW_SURFACE_LIVE) {
  const stack = previewStackElement();
  const wrapper = document.querySelector(".video-wrapper");
  if (!stack) return;
  if (stack.dataset.activeSurface === surface && wrapper?.dataset.previewSurface === surface) {
    return;
  }

  if (
    surface !== PREVIEW_SURFACE_LIVE &&
    surface !== PREVIEW_SURFACE_CUE_VIDEO &&
    surface !== PREVIEW_SURFACE_CUE_IMAGE
  ) {
    pendingPreviewChange?.cancel();
  }
  stack.dataset.activeSurface = surface;
  if (wrapper) wrapper.dataset.previewSurface = surface;
  updatePreviewEmptyState();
}

function syncPreviewStackSurface() {
  if (document.getElementById("songsWorkspace")?.hidden === false) {
    setPreviewStackSurface(PREVIEW_SURFACE_SONGS);
  } else if (document.getElementById("slidesWorkspace")?.hidden === false) {
    setPreviewStackSurface(PREVIEW_SURFACE_SLIDES);
  } else if (document.getElementById("bibleWorkspace")?.hidden === false) {
    setPreviewStackSurface(PREVIEW_SURFACE_BIBLE);
  } else if (isPptxPreviewVisible()) {
    setPreviewStackSurface(PREVIEW_SURFACE_PPTX);
  } else if (isImagePreviewCueActive()) {
    setPreviewStackSurface(PREVIEW_SURFACE_CUE_IMAGE);
  } else if (isVideoPreviewCueActive()) {
    setPreviewStackSurface(PREVIEW_SURFACE_CUE_VIDEO);
  } else if (isAudioPreviewCueActive()) {
    setPreviewStackSurface(PREVIEW_SURFACE_CUE_AUDIO);
  } else {
    setPreviewStackSurface(PREVIEW_SURFACE_LIVE);
  }
}

// The persistent videos own transport and audio. Keep only the last visible
// frame over them while a schedule selection replaces their source.
let pendingPreviewChange = null;

function cancelSchedulePreviewChange() {
  pendingPreviewChange?.cancel();
}

function visiblePreviewMedia(stack, idle = true) {
  const cue = stack.querySelector("#previewCue:not([hidden])");
  if (cue) return cue;
  // While a live presentation owns #preview, staging a separate cue loads #previewCue.
  if (!idle) return null;
  if (
    stack.querySelector(
      "#audioPreviewInfo:not([hidden]), #audioCuePanel:not([hidden]), #previewEmptyState:not([hidden]), #networkPreviewStatusOverlay:not([hidden])",
    )
  ) {
    return null;
  }
  const img = stack.querySelector("img#preview");
  if (img && !img.hidden && img.style.display !== "none") return img;
  const vid = stack.querySelector("video#preview");
  if (vid && !vid.hidden && vid.style.display !== "none") return vid;
  return null;
}

function capturePreviewFrame(stack, media) {
  if (!media || isPreviewWorkspaceOverlayVisible()) return null;
  if (stack.clientWidth <= 0 || stack.clientHeight <= 0) return null;
  if (media.tagName === "IMG" || (!media.videoWidth && media.poster)) {
    const still = new Image();
    still.src = media.currentSrc || media.poster || media.src;
    return still;
  }
  if (!media.videoWidth || !media.videoHeight || media.readyState < 2) return null;
  const frame = document.createElement("canvas");
  const scale = Math.min(1, stack.clientWidth / media.videoWidth, stack.clientHeight / media.videoHeight);
  frame.width = Math.max(1, Math.round(media.videoWidth * scale));
  frame.height = Math.max(1, Math.round(media.videoHeight * scale));
  try {
    frame.getContext("2d").drawImage(media, 0, 0, frame.width, frame.height);
    return frame;
  } catch {
    return null;
  }
}

function beginSchedulePreviewChange(item, idle) {
  const stack = previewStackElement();
  const previous = pendingPreviewChange?.frame;
  pendingPreviewChange?.cancel();
  if (!stack || !item || item.missing === true || !isFileBackedMediaPath(item.path) || (!isQueueItemVideo(item) && !isQueueItemImage(item))) return null;
  const current = visiblePreviewMedia(stack, idle);
  if (!previous && idle && previewCueIndex < 0 && mediaQueue[currentQueueIndex] === item &&
      !item.missing && !item.pendingMediaUpdate && mediaFile === item.path && activePreviewResolvedMediaFile &&
      !isPreviewWorkspaceOverlayVisible() && current && !current.error &&
      (current.naturalWidth || current.readyState >= 2) &&
      current.src === pathToMediaUrl(activePreviewResolvedMediaFile, queueItemMediaCacheBust(item))) {
    return { alreadyVisible: true };
  }
  const frame = previous || capturePreviewFrame(stack, current);
  if (!frame) return null;
  frame.className = "preview-hold";
  frame.setAttribute("aria-hidden", "true");
  stack.appendChild(frame);

  // A slow or failed file must never leave another cue on screen indefinitely.
  const timeout = setTimeout(cancel, 800);
  function cancel() {
    if (pendingPreviewChange !== change) return;
    pendingPreviewChange = null;
    clearTimeout(timeout);
    frame.remove();
  }
  function reveal() {
    if (pendingPreviewChange !== change) return;
    const next = visiblePreviewMedia(stack);
    if (!next || next.error) return cancel();
    if (next.tagName === "IMG" || (!next.src && next.poster)) {
      const image = next.tagName === "IMG" ? next : new Image();
      if (image !== next) image.src = next.poster;
      image.decode().then(() => requestAnimationFrame(cancel), cancel);
      return;
    }
    // Metadata can arrive before the first decoded frame or the cue seek.
    const checkFrame = () => {
      if (pendingPreviewChange !== change) return;
      if (next.error || !next.isConnected) return cancel();
      if (next.readyState >= 2 && !next.seeking) requestAnimationFrame(cancel);
      else requestAnimationFrame(checkFrame);
    };
    requestAnimationFrame(checkFrame);
  }
  const change = { frame, cancel, reveal };
  pendingPreviewChange = change;
  return change;
}

function resetPreviewSurfaceToEmptyState() {
  pendingPreviewChange?.cancel();
  stopNetworkPreviewRtcCapture();
  resetNetworkPreviewStatus();
  setNetworkPreviewState({ networkPreviewMirrorSource: "" });
  setNetworkPreviewState({ networkPreviewMirrorLiveEdge: false });
  setNetworkPreviewState({ networkPreviewCueLiveEdge: false });
  stopLiveAudioPresentation();
  stopPreviewAudioCue();
  clearVideoPreviewCueOverlay();
  hidePptxPreview({ restoreVideoPreview: true });
  resetPreviewWarningState();

  const previewImg = document.querySelector(".video-wrapper img#preview");
  if (previewImg) {
    previewImg.remove();
    previewImg.src = "";
  }

  const previewVideo = document.querySelector(".video-wrapper video#preview");
  if (previewVideo) {
    setPreviewState({ video: previewVideo });
    try {
      previewVideo.pause();
      previewVideo.removeAttribute("src");
      previewVideo.removeAttribute("poster");
      previewVideo.src = "";
      previewVideo.load();
    } catch (err) {
      console.error("Failed to reset preview surface:", err);
    }
    previewVideo.hidden = false;
    previewVideo.style.display = "";
    previewVideo.style.visibility = "";
  }

  setPreviewState({ mediaFile: "" });
  setPrePathname("");
  setPreviewState({ startTime: 0 });
  setPreviewState({ targetTime: 0 });
  setPreviewState({ audioOnlyFile: false });
  setPlaybackState({ playingMediaAudioOnly: false });
  notifyPresentationChanged();
  setPlaybackState({ localTimeStampUpdateIsRunning: false });
  clearMediaPlayerInput();
  setMediaCountdownText("");
  setPreviewState({ pendingCueVolume: null });
  setPreviewState({ cueVolumeDirty: false });
  setMediaCountdownOverlayVisible(false);
  const audioInfo = document.getElementById("audioPreviewInfo");
  if (audioInfo) audioInfo.hidden = true;
  const audioDest = document.getElementById("audioDestination");
  if (audioDest) audioDest.hidden = true;
  const controls = document.getElementById("customControls");
  if (controls) {
    controls.dataset.audio = "false";
    controls.style.setProperty("visibility", "hidden");
  }
  syncGtkSliderToCueState();
  updatePreviewCueUI();
  updatePreviewEmptyState();
}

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

function previewMediaSourcePath() {
  if (activePreviewResolvedMediaFile) return activePreviewResolvedMediaFile;
  if (activeResolvedMediaFile) return activeResolvedMediaFile;
  return mediaFile;
}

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

async function syncQueuePreviewMediaElements(item = null) {
  const previewItem = item || currentQueuePreviewItem();
  if (!queueItemOwnsControlPreview(previewItem)) return false;
  const queueIndex = mediaQueue.indexOf(previewItem);
  if (queueIndex < 0) return false;
  return restoreStagedPreviewPlayback(isQueueItemImage(previewItem), queueIndex, {
    previewItem,
  });
}

async function restoreStagedPreviewPlayback(
  isImgFile,
  queueIndex = currentQueueIndex,
  options = {},
) {
  const requestToken = Number.isFinite(options.previewLoadToken)
    ? options.previewLoadToken
    : nextPreviewLoadToken();
  const requestedMediaFile = mediaFile;
  let previewItem =
    options.previewItem ||
    (queueIndex >= 0 && queueIndex < mediaQueue.length ? mediaQueue[queueIndex] : null);
  if (!previewItem && mediaFile) {
    previewItem = queueItemForPath(mediaFile);
  }
  const requestStillOwnsPreview = () =>
    isCurrentPreviewLoad(requestToken) &&
    (previewItem
      ? currentQueuePreviewItem() === previewItem
      : mediaFile === requestedMediaFile);
  if (!requestStillOwnsPreview()) return false;
  if (
    previewItem &&
    isFileBackedMediaPath(previewItem.path) &&
    !isQueueItemPptx(previewItem) &&
    !isQueueItemBible(previewItem) &&
    !isQueueItemSong(previewItem)
  ) {
    const resolvedPath = await resolveQueueItemMediaPath(previewItem);
    if (!requestStillOwnsPreview()) return false;
    setPreviewState({ activePreviewResolvedMediaFile: resolvedPath });
    const cacheBust = queueItemMediaCacheBust(previewItem);
    handleMediaPlayback(isImgFile, resolvedPath, cacheBust);
    // Restaging after Stop should show the same saved start as the next take.
    const savedStart = queueItemCueStartTime(previewItem);
    if (video && savedStart > 0) video.currentTime = savedStart;
    handleImageDisplay(isImgFile, document.querySelector("img#preview"), resolvedPath, cacheBust);
    if (isImgFile) {
      const audioInfo = document.getElementById("audioPreviewInfo");
      if (audioInfo) audioInfo.hidden = true;
      const audioDest = document.getElementById("audioDestination");
      if (audioDest) audioDest.hidden = true;
      const controls = document.getElementById("customControls");
      if (controls) controls.dataset.audio = "false";
    }
    return true;
  }
  if (!requestStillOwnsPreview()) return false;
  handleMediaPlayback(isImgFile);
  handleImageDisplay(isImgFile, document.querySelector("img#preview"));
  if (isImgFile) {
    const audioInfo = document.getElementById("audioPreviewInfo");
    if (audioInfo) audioInfo.hidden = true;
    const audioDest = document.getElementById("audioDestination");
    if (audioDest) audioDest.hidden = true;
    const controls = document.getElementById("customControls");
    if (controls) controls.dataset.audio = "false";
  }
  return true;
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

function updatePreviewEmptyState() {
  const overlay = document.getElementById("previewEmptyState");
  if (!overlay) return;
  const mediaLibrary = document.getElementById("mediaLibraryWorkspace");
  if (mediaLibrary && mediaLibrary.hidden === false) {
    overlay.hidden = true;
    return;
  }
  if (currentMode !== MEDIAPLAYER) {
    overlay.hidden = true;
    return;
  }
  const previewEl = document.getElementById("preview");
  const hasPreviewSrc = Boolean(
    previewEl?.matches?.("video") &&
      (
        (previewEl.getAttribute("src") || "").length > 0 ||
        (previewEl.getAttribute("poster") || "").length > 0
      ),
  );
  const hasImage = !!document.querySelector(".video-wrapper img#preview");
  const pptxVisible = isPptxPreviewVisible();
  const workspaceVisible = [
    "bibleWorkspace",
    "songsWorkspace",
    "slidesWorkspace",
  ].some((id) => document.getElementById(id)?.hidden === false);
  const empty =
    mediaQueue.length === 0 &&
    !hasPreviewSrc &&
    !hasImage &&
    !pptxVisible &&
    !workspaceVisible;
  overlay.hidden = !empty;
}

function installPreviewEmptyStateHandlers() {
  const card = document.querySelector(
    "#previewEmptyState .preview-empty-state__card",
  );
  if (!card || card.dataset.emptyStateBound === "1") return;
  card.dataset.emptyStateBound = "1";
  card.addEventListener("click", () => {
    void openMediaFilesDialog();
  });
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void openMediaFilesDialog();
    }
  });
}

function queueItemUsesWorkspacePreview(item) {
  return Boolean(
    item &&
      (isQueueItemBible(item) ||
        isQueueItemDeck(item) ||
        isQueueItemSong(item) ||
        isQueueItemPptx(item)),
  );
}

async function restoreWorkspacePreviewForQueueItem(item, options = {}) {
  if (!queueItemUsesWorkspacePreview(item)) return false;
  selectNavigationForQueueItem(item);

  const token = Number.isFinite(options.previewLoadToken)
    ? options.previewLoadToken
    : nextPreviewLoadToken();
  const startTime =
    typeof options.startTime === "number" && Number.isFinite(options.startTime)
      ? options.startTime
      : queueItemCueStartTime(item);

  setPreviewState({ mediaFile: item.path });
  setMediaPlayerFilePaths([item.path]);
  updateQueueFileLabel(item.name);

  if (options.preserveCue !== true) {
    commitActiveCueVolume();
    setScheduleState({ previewCueIndex: -1 }, { notify: false });
    setPreviewState({ pendingCueVolume: null });
    setPreviewState({ cueVolumeDirty: false });
    syncGtkSliderToCueState();
  }

  stopPreviewAudioCue();
  clearVideoPreviewCueOverlay();
  setMediaCountdownOverlayVisible(false);
  setMediaCountdownText("");

  await loadQueueItemIntoControlWindow(item, {
    previewLoadToken: token,
    preservePreviewSeek: false,
    pptxStartSlide: isQueueItemPptx(item)
      ? Number.isFinite(options.pptxStartSlide)
        ? options.pptxStartSlide
        : pptxStartSlideForItem(item)
      : undefined,
    startTime,
  });

  if (!isCurrentPreviewLoad(token)) return true;

  if (isQueueItemBible(item)) {
    showBibleWorkspace();
  } else if (isQueueItemDeck(item)) {
    showSlidesWorkspace();
  } else if (isQueueItemSong(item)) {
    showSongsWorkspace();
  }

  document
    .getElementById("customControls")
    ?.style.setProperty("visibility", "hidden");
  syncMediaLoopState({ notify: false });
  updatePreviewCueUI();
  renderQueue();
  return true;
}

async function restorePreviewToLiveOutput(index) {
  if (index < 0 || index >= mediaQueue.length) return;
  const item = mediaQueue[index];
  selectNavigationForQueueItem(item);
  const token = nextPreviewLoadToken();
  if (!isQueueItemBible(item)) {
    hideBibleWorkspace();
  }
  if (!isQueueItemSong(item) || isQueueItemDeck(item)) {
    hideSongsWorkspace();
  }
  if (!isQueueItemDeck(item)) {
    hideSlidesWorkspace();
  }
  if (isQueueItemPptx(item)) {
    const [liveSlide, resolvedPath] = await Promise.all([
      getLivePptxSlideFromMediaWindow(item.path),
      resolveQueueItemMediaPath(item),
    ]);
    if (!isCurrentPreviewLoad(token)) return;
    const startSlide = isSavedPptxSlideIndex(liveSlide)
      ? liveSlide
      : pptxStartSlideForItem(item);
    setPreviewState({ mediaFile: item.path });
    setMediaPlayerFilePaths([item.path]);
    updateQueueFileLabel(item.name);
    commitActiveCueVolume();
    setScheduleState({ previewCueIndex: -1 }, { notify: false });
    setPreviewState({ pendingCueVolume: null });
    setPreviewState({ cueVolumeDirty: false });
    syncGtkSliderToCueState();
    stopPreviewAudioCue();
    clearVideoPreviewCueOverlay();
    setMediaCountdownOverlayVisible(false);
    setMediaCountdownText("");
    await loadPptxPreview(item.path, { startSlide, resolvedPath, queueItem: item });
    if (!isCurrentPreviewLoad(token)) return;
    syncMediaLoopState({ notify: false });
    updatePreviewCueUI();
    renderQueue();
    syncPlayPauseIconToControlMedia();
    return;
  } else if (isQueueItemBible(item)) {
    const liveBibleEntry = await resolvedBibleEntryForItem(item);
    if (!isCurrentPreviewLoad(token)) return;
    setPreviewState({ mediaFile: item.path });
    setMediaPlayerFilePaths([item.path]);
    updateQueueFileLabel(item.name);
    commitActiveCueVolume();
    setScheduleState({ previewCueIndex: -1 }, { notify: false });
    setPreviewState({ pendingCueVolume: null });
    setPreviewState({ cueVolumeDirty: false });
    syncGtkSliderToCueState();
    stopPreviewAudioCue();
    clearVideoPreviewCueOverlay();
    setMediaCountdownOverlayVisible(false);
    setMediaCountdownText("");
    item.bible = { ...liveBibleEntry };
    const loaded = await loadBibleEntryIntoEditor(liveBibleEntry, {
      previewLoadToken: token,
    });
    if (!loaded || !isCurrentPreviewLoad(token)) return;
    showBibleWorkspace();
    document.getElementById("customControls")?.style.setProperty("visibility", "hidden");
    syncMediaLoopState({ notify: false });
    updatePreviewCueUI();
    renderQueue();
    return;
  } else if (isQueueItemDeck(item)) {
    if (!isCurrentPreviewLoad(token)) return;
    setPreviewState({ mediaFile: item.path });
    setMediaPlayerFilePaths([item.path]);
    updateQueueFileLabel(item.name);
    commitActiveCueVolume();
    setScheduleState({ previewCueIndex: -1 }, { notify: false });
    setPreviewState({ pendingCueVolume: null });
    setPreviewState({ cueVolumeDirty: false });
    syncGtkSliderToCueState();
    stopPreviewAudioCue();
    clearVideoPreviewCueOverlay();
    setMediaCountdownOverlayVisible(false);
    setMediaCountdownText("");

    const loaded = await loadDeckQueueItemIntoWorkspace(item, token);
    if (!loaded || !isCurrentPreviewLoad(token)) return;
    showSlidesWorkspace();
    document.getElementById("customControls")?.style.setProperty("visibility", "hidden");
    syncMediaLoopState({ notify: false });
    updatePreviewCueUI();
    renderQueue();
    return;
  } else if (isQueueItemSong(item)) {
    if (!isCurrentPreviewLoad(token)) return;
    setPreviewState({ mediaFile: item.path });
    setMediaPlayerFilePaths([item.path]);
    updateQueueFileLabel(item.name);
    commitActiveCueVolume();
    setScheduleState({ previewCueIndex: -1 }, { notify: false });
    setPreviewState({ pendingCueVolume: null });
    setPreviewState({ cueVolumeDirty: false });
    syncGtkSliderToCueState();
    stopPreviewAudioCue();
    clearVideoPreviewCueOverlay();
    setMediaCountdownOverlayVisible(false);
    setMediaCountdownText("");
    const loaded = await loadSongItemIntoWorkspace(item, token);

    if (!loaded || !isCurrentPreviewLoad(token)) return;
    showSongsWorkspace();
    document.getElementById("customControls")?.style.setProperty("visibility", "hidden");
    syncMediaLoopState({ notify: false });
    updatePreviewCueUI();
    renderQueue();
    return;
  } else {
    restoreNonPptxPreviewSurface({ isImage: isQueueItemImage(item) });
  }

  // The main #preview element has been mirroring the live output the whole
  // time the cue overlay was visible — it was never reloaded with the cued
  // source — so "restoring" just means tearing down the cue scratch state.
  // No reload, no replay, no risk of the live mirror lingering in a paused
  // state because the resume race was lost.
  commitActiveCueVolume();
  setScheduleState({ previewCueIndex: -1 }, { notify: false });
  setPreviewState({ pendingCueVolume: null });
  setPreviewState({ cueVolumeDirty: false });
  syncGtkSliderToCueState();
  stopPreviewAudioCue();
  clearVideoPreviewCueOverlay();
  // The cue may have hidden the countdown overlay (image cue) or pinned
  // it to the cue's time-remaining (video/audio cue). Either way the
  // live media is now back in charge, so re-establish whatever the live
  // source dictates: hidden for image live, repainted with live time
  // otherwise. handleTimeMessage takes over from the next IPC tick.
  restoreCountdownForLiveMedia();
  if (!isQueueItemImage(item)) {
    document.getElementById("customControls")?.style.setProperty("visibility", "");
  }

  if (liveAudioQueueIndex >= 0 && liveAudio?.src && liveAudio.src !== "") {
    // The audio-cue panel may have been displayed over the audio-only mirror;
    // refresh the scrubber so it shows liveAudio's position again.
    refreshLiveAudioControls();
  }

  syncPreviewAudioTrackState();
  syncMediaLoopState({ notify: false });
  updatePreviewCueUI();
  renderQueue();

  refreshPreviewControlsForCurrentMedia();
}

export {
  PREVIEW_SURFACE_BIBLE, PREVIEW_SURFACE_CUE_IMAGE, PREVIEW_SURFACE_CUE_VIDEO,
  PREVIEW_SURFACE_LIVE, PREVIEW_SURFACE_PPTX, PREVIEW_SURFACE_SLIDES, PREVIEW_SURFACE_SONGS,
  applyVideoPoster,
  beginSchedulePreviewChange,
  cancelSchedulePreviewChange,
  clearVideoPoster,
  currentPreviewSourcePath,
  currentQueuePreviewItem,
  installPreviewEmptyStateHandlers,
  nextVideoPosterRequestId,
  previewElementSourceMatchesMediaFile,
  previewMediaSourcePath,
  previewStackElement,
  queueItemOwnsControlPreview,
  queueItemUsesWorkspacePreview,
  resetPreviewSurfaceToEmptyState,
  restorePreviewToLiveOutput,
  restoreStagedPreviewPlayback,
  restoreWorkspacePreviewForQueueItem,
  setPreviewStackSurface,
  syncPreviewStackSurface,
  syncQueuePreviewMediaElements,
  updatePreviewEmptyState,
  videoPosterRequestIds,
  videoPosterSourcePaths,
};
