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

import { pptxRegex } from "../shared/app-media-utils.mjs";
import {
  clampPptxSlideIndex as clampPptxSlideIndexValue, isSavedPptxSlideIndex,
} from "../shared/app-pptx-utils.mjs";
import { showGnomeToast } from "../shared/app-toasts.mjs";
import { emsThumbnailUrlFromMediaUrl } from "../shared/ems-media-url.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { PptxPlayback } from "../shared/pptx-playback.mjs";
import { openPowerPointSource, samePowerPointSource } from "../shared/pptx-range-reader.mjs";
import { restoreLivePreview } from "./app-confidence-monitor.mjs";
import { slideTransitionPayloadForQueueItem } from "./app-presentation-theme.mjs";
import { previewLoadToken, resolveQueuePresentationVideo } from "./app-preview-playback.mjs";
import {
  currentLiveQueueItem, isQueueItemPptx, normalizeMediaPathForCompare,
} from "./app-queue-items.mjs";
import { invoke, send } from "./app-renderer-bridge.mjs";
import { stageContentCache, setOutputState } from "./app-output-state.mjs";
import { activeMediaWindowContentType, isActiveMediaWindow, isQueuePlaying } from "./app-playback-state.mjs";
import { activeResolvedMediaFile, mediaFile, setMediaPlayerFilePaths, video, setPreviewState } from "./app-preview-state.mjs";
import {
  currentQueueIndex, mediaQueue,
} from "./app-schedule-state.mjs";
import { isImg } from "./app-media-kind.mjs";
import { PREVIEW_SURFACE_LIVE, PREVIEW_SURFACE_PPTX } from "./app-preview-surface-ids.mjs";
import { isLocalAppWindowPresentationActive } from "./app-media-queries.mjs";
import { mediaReadPayloadForPath, resolveQueueItemMediaPath } from "./app-media-sources.mjs";
import {
  currentPreviewCue, findQueueIndexByPath, isQueuePresentationActive, nextPlayableQueueItemStageText,
  queueItemStageLabel, stageNextContentForItem,
} from "./app-queue-queries.mjs";
import { updateQueueFileLabel } from "./app-schedule-view.mjs";

let clearVideoPreviewCueOverlay, refreshStageNotesForLiveItem, restorePreviewToLiveOutput,
  scheduleAutosaveProjectState, sendCachedStageContent, setPreviewStackSurface,
  stopLiveAudioPresentation, stopPreviewAudioCue, syncPreviewAudioTrackState,
  syncPreviewStackSurface;

export function configurePreviewController(actions) {
  ({
    clearVideoPreviewCueOverlay, refreshStageNotesForLiveItem, restorePreviewToLiveOutput,
    scheduleAutosaveProjectState, sendCachedStageContent, setPreviewStackSurface,
    stopLiveAudioPresentation, stopPreviewAudioCue, syncPreviewAudioTrackState,
    syncPreviewStackSurface,
  } = actions);
}

const PPTX_SIDEBAR_STORAGE_KEY = "ems.pptxSidebarWidth";
const PPTX_SIDEBAR_DEFAULT_WIDTH = 320;
const PPTX_SIDEBAR_MIN_WIDTH = 220;
const PPTX_SIDEBAR_MAX_WIDTH = 560;

let pptxPlayback = null;

let pptxPreviewSource = null;
let pptxThumbnailMediaUrl = "";

let pptxPreviewEpoch = 0;

let pptxThumbnailHandles = new Map();

let pptxThumbnailHandleOwners = new Map();

const MAX_CONCURRENT_PPTX_THUMBNAILS = 4;
const PPTX_THUMBNAIL_PREFETCH_PX = 560;

let pptxThumbnailRequests = new Map();
let pptxThumbnailPendingQueue = new Map();
let pptxThumbnailActiveCount = 0;
let pptxThumbnailPaintRaf = 0;
const pptxPendingThumbnailPaints = [];

let pptxThumbnailObserver = null;
let pptxSelectedThumbnail = null;
let pptxSelectionObserver = null;

let pptxSlideCount = 0;

let pptxCurrentSlide = 0;

let pptxFilePath = null;
// The viewer can be reused for multiple cues, each with its own slide and builds.
let pptxPreviewItem = null;

let pptxLayoutRefreshRaf = 0;

let pptxPreviewRequestToken = 0;

let pptxOpenAbortController = null;
let pptxSourceCheckController = null;

let pptxThumbnailRenderToken = 0;

let pptxSlideNavigationTarget = null;

let pptxSlideNavigationPromise = null;

function clampPptxSlideIndex(index, count = pptxSlideCount) {
  return clampPptxSlideIndexValue(index, count);
}

function clampPptxSidebarWidth(width) {
  if (!Number.isFinite(width)) return PPTX_SIDEBAR_DEFAULT_WIDTH;
  return Math.min(PPTX_SIDEBAR_MAX_WIDTH, Math.max(PPTX_SIDEBAR_MIN_WIDTH, Math.round(width)));
}

function currentPptxSidebarWidth() {
  const container = document.getElementById("pptxPreviewContainer");
  const raw = container?.style?.getPropertyValue("--pptx-sidebar-width") || "";
  const parsed = Number.parseFloat(raw);
  return clampPptxSidebarWidth(parsed || PPTX_SIDEBAR_DEFAULT_WIDTH);
}

function syncPptxResizeHandleAria(width = currentPptxSidebarWidth()) {
  const handle = document.getElementById("pptxSidebarResizeHandle");
  if (!handle) return;
  const safeWidth = clampPptxSidebarWidth(width);
  handle.setAttribute("aria-valuemin", String(PPTX_SIDEBAR_MIN_WIDTH));
  handle.setAttribute("aria-valuemax", String(PPTX_SIDEBAR_MAX_WIDTH));
  handle.setAttribute("aria-valuenow", String(safeWidth));
  handle.setAttribute("aria-valuetext", `Slides pane width ${safeWidth} pixels`);
}

function applyPptxSidebarWidth(width, opts = {}) {
  const container = document.getElementById("pptxPreviewContainer");
  if (!container) return;
  const safeWidth = clampPptxSidebarWidth(width);
  container.style.setProperty("--pptx-sidebar-width", `${safeWidth}px`);
  container.style.setProperty("--deck-pages-width", `${safeWidth}px`);
  container.style.setProperty("--deck-pages-scale", String(Math.max(0.82, Math.min(2.1, safeWidth / 168))));
  syncPptxResizeHandleAria(safeWidth);
  if (opts.persist !== false) {
    try {
      window.localStorage.setItem(PPTX_SIDEBAR_STORAGE_KEY, String(safeWidth));
    } catch {}
  }
}

function restorePptxSidebarWidth(container) {
  if (!container) return;
  let savedWidth = PPTX_SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(PPTX_SIDEBAR_STORAGE_KEY);
    const parsed = Number.parseFloat(raw || "");
    if (Number.isFinite(parsed)) savedWidth = parsed;
  } catch {}
  const safeWidth = clampPptxSidebarWidth(savedWidth);
  container.style.setProperty(
    "--pptx-sidebar-width",
    `${safeWidth}px`,
  );
  container.style.setProperty("--deck-pages-width", `${safeWidth}px`);
  container.style.setProperty("--deck-pages-scale", String(Math.max(0.82, Math.min(2.1, safeWidth / 168))));
}

function schedulePptxLayoutRefresh() {
  schedulePptxLiveRelayout();
}

function applyPptxThumbnailAspectRatio(viewport, width, height) {
  if (!viewport || !(width > 0) || !(height > 0)) return;
  const aspectRatio = `${width} / ${height}`;
  if (viewport.style.aspectRatio !== aspectRatio) {
    viewport.style.aspectRatio = aspectRatio;
  }
  const frame = viewport.closest(".pptx-thumbnail-frame");
  if (frame && frame.style?.getPropertyValue?.("aspect-ratio") !== aspectRatio) {
    frame.style.setProperty("aspect-ratio", aspectRatio);
  }
}

function layoutPptxSlideStage(_stage, _slideEl, containerEl, fallbackSize = {}) {
  const width = Number(fallbackSize.slideWidth);
  const height = Number(fallbackSize.slideHeight);
  if (!containerEl || !(width > 0) || !(height > 0)) return;
  // Native decks are 16:9, but imported presentations may be 4:3 or use a
  // custom page size. Match the thumbnail viewport to the imported deck so
  // contain-fitting does not leave a black strip beside the slide.
  applyPptxThumbnailAspectRatio(containerEl, width, height);
}

function relayoutVisiblePptxThumbnails() {
  const thumbnailList = document.getElementById("pptxThumbnailList");
  if (!thumbnailList) return;
  pptxThumbnailHandleOwners.forEach((button) => {
    const viewport = button.querySelector(".pptx-thumbnail-viewport");
    if (!viewport) return;
    layoutPptxSlideStage(null, null, viewport, {
      slideWidth: Number(viewport.dataset.slideWidth),
      slideHeight: Number(viewport.dataset.slideHeight),
    });
  });
}

function schedulePptxLiveRelayout() {
  if (pptxLayoutRefreshRaf) return;
  pptxLayoutRefreshRaf = requestAnimationFrame(() => {
    pptxLayoutRefreshRaf = 0;
    if (!pptxPlayback) return;
    relayoutVisiblePptxThumbnails();
  });
}

function cancelPptxLayoutRefresh() {
  if (!pptxLayoutRefreshRaf) return;
  cancelAnimationFrame(pptxLayoutRefreshRaf);
  pptxLayoutRefreshRaf = 0;
}

function bindPptxSidebarResize(container) {
  const handle = document.getElementById("pptxSidebarResizeHandle");
  if (!container || !handle || handle.dataset.resizeBound === "1") return;
  handle.dataset.resizeBound = "1";
  syncPptxResizeHandleAria();

  const finishResize = () => {
    document.body.classList.remove("is-pptx-sidebar-resizing");
    schedulePptxLayoutRefresh();
  };

  handle.addEventListener("dblclick", () => {
    applyPptxSidebarWidth(PPTX_SIDEBAR_DEFAULT_WIDTH);
    finishResize();
  });

  handle.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 32 : 16;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      applyPptxSidebarWidth(currentPptxSidebarWidth() - step);
      finishResize();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      applyPptxSidebarWidth(currentPptxSidebarWidth() + step);
      finishResize();
    } else if (event.key === "Home") {
      event.preventDefault();
      applyPptxSidebarWidth(PPTX_SIDEBAR_MIN_WIDTH);
      finishResize();
    } else if (event.key === "End") {
      event.preventDefault();
      applyPptxSidebarWidth(PPTX_SIDEBAR_MAX_WIDTH);
      finishResize();
    }
  });

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const containerRect = container.getBoundingClientRect();
    document.body.classList.add("is-pptx-sidebar-resizing");
    handle.setPointerCapture(pointerId);

    const onPointerMove = (moveEvent) => {
      const nextWidth = clampPptxSidebarWidth(
        moveEvent.clientX - containerRect.left,
      );
      applyPptxSidebarWidth(nextWidth, { persist: false });
      schedulePptxLiveRelayout();
    };

    let finished = false;
    const onPointerUp = () => {
      if (finished) return;
      finished = true;
      handle.removeEventListener("pointermove", onPointerMove);
      handle.removeEventListener("pointerup", onPointerUp);
      handle.removeEventListener("pointercancel", onPointerUp);
      handle.removeEventListener("lostpointercapture", onPointerUp);
      try {
        handle.releasePointerCapture(pointerId);
      } catch {}
      applyPptxSidebarWidth(currentPptxSidebarWidth());
      finishResize();
    };

    handle.addEventListener("pointermove", onPointerMove);
    handle.addEventListener("pointerup", onPointerUp);
    handle.addEventListener("pointercancel", onPointerUp);
    handle.addEventListener("lostpointercapture", onPointerUp);
  });
}

function nextPptxPreviewRequestToken() {
  pptxSourceCheckController?.abort();
  pptxSourceCheckController = null;
  pptxSlideNavigationPromise = null;
  pptxSlideNavigationTarget = null;
  pptxPreviewRequestToken += 1;
  return pptxPreviewRequestToken;
}

function cancelPendingPptxPreviewLoad() {
  const opening = !pptxPlayback && pptxOpenAbortController;
  if (!opening && !pptxSourceCheckController) return;
  nextPptxPreviewRequestToken();
  opening?.abort?.();
}

function isCurrentPptxPreviewRequest(token) {
  return token === pptxPreviewRequestToken;
}

function resolvePptxPreviewStartSlide(filePath, opts) {
  if (Number.isFinite(opts?.startSlide)) {
    return Math.max(0, Math.floor(opts.startSlide));
  }
  if (opts?.queueItem) return pptxStartSlideForItem(opts.queueItem);
  const sameDeck =
    pptxFilePath &&
    normalizeMediaPathForCompare(pptxFilePath) === normalizeMediaPathForCompare(filePath);
  if (sameDeck) return clampPptxSlideIndex(pptxCurrentSlide);
  const queueIndex = findQueueIndexByPath(filePath);
  const savedSlide = queueIndex >= 0 ? mediaQueue[queueIndex]?.pptxSlideIndex : null;
  return isSavedPptxSlideIndex(savedSlide) ? Math.max(0, Math.floor(savedSlide)) : 0;
}

function rememberPptxSlide(filePath, slideIndex, item = pptxPreviewItem) {
  if (!filePath || !Number.isFinite(slideIndex) || !item || !mediaQueue.includes(item) ||
      !isQueueItemPptx(item) || normalizeMediaPathForCompare(item.path) !== normalizeMediaPathForCompare(filePath)) {
    return false;
  }
  const safeSlide = Math.max(0, Math.floor(slideIndex));
  if (item.pptxSlideIndex === safeSlide) return false;
  item.pptxSlideIndex = safeSlide;
  return true;
}

function hasLoadedPptxPreview(filePath) {
  return Boolean(pptxPlayback?.frame.isConnected && pptxFilePath === filePath);
}

async function loadPptxPreview(filePath, opts = {}) {
  const requestToken = nextPptxPreviewRequestToken();
  const position = opts.pptxPosition?.filePath === filePath ? opts.pptxPosition : null;
  const startSlide = position?.slideIndex ?? resolvePptxPreviewStartSlide(filePath, opts);
  const preserveLiveAudio = opts?.preserveLiveAudio === true;
  const preserveLiveVideo = opts?.preserveLiveVideo === true;
  const preserveLiveBible = opts?.preserveLiveBible === true;
  const preserveLiveMedia = preserveLiveAudio || preserveLiveVideo || preserveLiveBible;
  if (!isCurrentPptxPreviewRequest(requestToken)) return;
  const container = document.getElementById("pptxPreviewContainer");
  if (!container) return;
  if (!preserveLiveAudio && !preserveLiveBible) stopLiveAudioPresentation();
  stopPreviewAudioCue();
  clearVideoPreviewCueOverlay();
  if (video && !preserveLiveMedia) {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {}
  }
  if (!preserveLiveBible) {
    document
      .getElementById("customControls")
      ?.style.setProperty("visibility", "hidden");
    const videoPreview = document.getElementById("preview");
    if (videoPreview) videoPreview.style.display = "none";
  }
  const openAbortController = new AbortController();
  let checkedSource;
  let checkedMediaUrl = "";
  let resolvedReadPayload = opts.resolvedPath || null;
  if (hasLoadedPptxPreview(filePath)) {
    // The displayed archive stays live until the replacement check succeeds.
    pptxSourceCheckController = openAbortController;
    try {
      if (!resolvedReadPayload) {
        resolvedReadPayload = await mediaReadPayloadForPath(filePath);
        openAbortController.signal.throwIfAborted();
      }
      checkedMediaUrl = await invoke("powerpoint-url", resolvedReadPayload);
      openAbortController.signal.throwIfAborted();
      checkedSource = await openPowerPointSource(checkedMediaUrl, openAbortController.signal, {
        previousSource: pptxPreviewSource,
      });
    } catch (error) {
      if (openAbortController.signal.aborted || !isCurrentPptxPreviewRequest(requestToken)) return;
      throw error;
    } finally {
      if (pptxSourceCheckController === openAbortController) pptxSourceCheckController = null;
    }
    if (!isCurrentPptxPreviewRequest(requestToken)) return;
    if (samePowerPointSource(pptxPreviewSource, checkedSource)) {
      pptxThumbnailMediaUrl = checkedMediaUrl;
      container.style.display = "flex";
      setPreviewStackSurface(PREVIEW_SURFACE_PPTX);
      const slide = clampPptxSlideIndex(startSlide);
      const queueItem = opts.queueItem ?? null;
      if (position || slide !== pptxCurrentSlide || queueItem !== pptxPreviewItem) {
        const rendered = await showPptxSlide(slide, position?.clickCount, position?.triggers);
        if (!rendered || !isCurrentPptxPreviewRequest(requestToken)) return;
        pptxPreviewItem = queueItem;
        if (rememberPptxSlide(filePath, slide)) scheduleAutosaveProjectState();
      }
      if (preserveLiveMedia) syncPreviewAudioTrackState();
      return;
    }
  }
  disposePptxRenderResources();
  container.style.display = "flex";
  setPreviewStackSurface(PREVIEW_SURFACE_PPTX);
  ensurePptxPreviewShell(container);
  pptxOpenAbortController = openAbortController;
  const playback = new PptxPlayback(document.getElementById("pptxMainSlidePane"));
  const cancelOpening = () => playback.destroy();
  openAbortController.signal.addEventListener("abort", cancelOpening, { once: true });
  // Compile the viewer and read the deck concurrently. Check ownership before
  // registering the deck so an obsolete source-resolution result cannot start a read.
  let mediaUrl = checkedMediaUrl;
  const sourcePromise = (async () => {
    if (checkedSource) return checkedSource;
    const readPayload = resolvedReadPayload || await mediaReadPayloadForPath(filePath);
    openAbortController.signal.throwIfAborted();
    mediaUrl = await invoke("powerpoint-url", readPayload);
    openAbortController.signal.throwIfAborted();
    return openPowerPointSource(mediaUrl, openAbortController.signal);
  })();
  let source;
  try {
    await playback.open(sourcePromise, startSlide);
    source = await sourcePromise;
  } catch (err) {
    if (pptxOpenAbortController === openAbortController) pptxOpenAbortController = null;
    const cancelled = openAbortController.signal.aborted;
    openAbortController.abort();
    if (pptxPreviewSource === source) pptxPreviewSource = null;
    if (
      cancelled ||
      !isCurrentPptxPreviewRequest(requestToken)
    ) {
      return;
    }
    throw err;
  } finally {
    openAbortController.signal.removeEventListener("abort", cancelOpening);
  }
  if (!isCurrentPptxPreviewRequest(requestToken)) {
    if (pptxOpenAbortController === openAbortController) pptxOpenAbortController = null;
    openAbortController.abort();
    playback.destroy();
    if (pptxPreviewSource === source) pptxPreviewSource = null;
    return;
  }
  pptxThumbnailMediaUrl = mediaUrl || "";
  pptxPreviewEpoch += 1;
  pptxPreviewSource = source;
  pptxPlayback = playback;
  playback.enablePreviewClicks((shapeId, slide, mediaAction) => stepPptxPreview(true, shapeId, slide, mediaAction));
  pptxFilePath = filePath;
  pptxPreviewItem = opts.queueItem ?? null;
  pptxSlideCount = playback.slideCount;
  buildPptxNavigator();
  window.addEventListener("resize", schedulePptxLayoutRefresh, { signal: openAbortController.signal });
  const didRender = await showPptxSlide(
    clampPptxSlideIndex(startSlide, pptxSlideCount), position?.clickCount, position?.triggers,
  );
  if (!isCurrentPptxPreviewRequest(requestToken)) return;
  if (!didRender) return;
  if (rememberPptxSlide(filePath, pptxCurrentSlide)) {
    scheduleAutosaveProjectState();
  }
  setPreviewStackSurface(PREVIEW_SURFACE_PPTX);
  if (preserveLiveMedia) {
    syncPreviewAudioTrackState();
  }
}

function disposePptxThumbnails() {
  pptxSelectionObserver?.disconnect();
  pptxSelectionObserver = null;
  pptxSelectedThumbnail = null;
  pptxThumbnailRenderToken += 1;
  if (pptxThumbnailPaintRaf) {
    cancelAnimationFrame(pptxThumbnailPaintRaf);
    pptxThumbnailPaintRaf = 0;
  }
  for (const entry of pptxPendingThumbnailPaints.splice(0, pptxPendingThumbnailPaints.length)) {
    entry.cancel?.();
  }
  pptxThumbnailPendingQueue.clear();
  pptxThumbnailActiveCount = 0;
  for (const req of pptxThumbnailRequests.values()) {
    if (req?.image) {
      req.image.onload = null;
      req.image.src = "";
      req.image.removeAttribute?.("src");
    }
  }
  pptxThumbnailRequests.clear();
  if (pptxThumbnailObserver) {
    try {
      pptxThumbnailObserver.disconnect();
    } catch {}
    pptxThumbnailObserver = null;
  }
  pptxThumbnailHandles.forEach((handle) => {
    try { handle?.dispose?.(); } catch {}
  });
  pptxThumbnailHandleOwners.forEach((button) => {
    button?.querySelector?.(".pptx-thumbnail-viewport")?.replaceChildren?.();
  });
  pptxThumbnailHandles.clear();
  pptxThumbnailHandleOwners.clear();
}

function disposePptxPreviewSlide() {
  const handle = pptxPlayback;
  pptxPlayback = null;
  try {
    handle?.destroy();
  } catch {}
  document.getElementById("pptxMainSlidePane")?.replaceChildren();
}

function disposePptxRenderResources() {
  try {
    pptxOpenAbortController?.abort?.();
  } catch {}
  pptxOpenAbortController = null;
  cancelPptxLayoutRefresh();
  // Invalidate thumbnail paints before dropping the bytes they close over.
  disposePptxThumbnails();
  pptxThumbnailMediaUrl = "";
  disposePptxPreviewSlide();
  const container = document.getElementById("pptxPreviewContainer");
  container?.removeEventListener("keydown", handlePptxPreviewKeydown);
  container?.removeEventListener("click", stopPptxPreviewClick);
  container?.removeEventListener("dblclick", stopPptxPreviewClick);
  container?.replaceChildren();
  document.body.classList.remove("is-pptx-sidebar-resizing");
  pptxPreviewSource = null;
  pptxPreviewItem = null;
}

function ensurePptxPreviewShell(container) {
  let mainPane = document.getElementById("pptxMainSlidePane");
  let thumbnailList = document.getElementById("pptxThumbnailList");
  if (mainPane && thumbnailList) return { mainPane, thumbnailList };

  container.innerHTML = "";
  container.removeEventListener("click", stopPptxPreviewClick);
  container.removeEventListener("dblclick", stopPptxPreviewClick);
  container.addEventListener("click", stopPptxPreviewClick);
  container.addEventListener("dblclick", stopPptxPreviewClick);
  restorePptxSidebarWidth(container);
  const sidebar = document.createElement("aside");
  sidebar.id = "pptxSlideNavigator";
  sidebar.setAttribute("aria-label", "PowerPoint slide navigator");

  const header = document.createElement("div");
  header.className = "pptx-slide-navigator__header songs-workspace__nav-header";

  const heading = document.createElement("div");
  heading.className = "pptx-slide-navigator__heading songs-workspace__heading";
  heading.textContent = "Slides";
  header.appendChild(heading);

  thumbnailList = document.createElement("div");
  thumbnailList.id = "pptxThumbnailList";
  thumbnailList.className = "pptx-thumbnail-list slides-page-list";
  thumbnailList.setAttribute("role", "listbox");
  thumbnailList.setAttribute("aria-label", "PowerPoint slides");

  mainPane = document.createElement("div");
  mainPane.id = "pptxMainSlidePane";
  mainPane.setAttribute("aria-label", "Selected PowerPoint slide");
  mainPane.tabIndex = 0;

  const slideArea = document.createElement("div");
  slideArea.className = "pptx-slide-area";
  const controls = document.createElement("div");
  controls.className = "pptx-slide-controls";
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "PowerPoint navigation");
  controls.innerHTML = `
    <button type="button" data-step="previous" disabled>Back</button>
    <span id="pptxSlidePosition" aria-live="polite"></span>
    <button type="button" data-step="next" disabled>Reveal / Next slide</button>
  `;
  controls.addEventListener("click", event => {
    event.stopPropagation();
    const button = event.target.closest("button[data-step]");
    if (button) stepPptxPreview(button.dataset.step === "next");
  });
  slideArea.append(mainPane, controls);

  const resizeHandle = document.createElement("div");
  resizeHandle.id = "pptxSidebarResizeHandle";
  resizeHandle.className = "pptx-sidebar-resize-handle";
  resizeHandle.setAttribute("role", "separator");
  resizeHandle.setAttribute("aria-label", "Resize slides pane");
  resizeHandle.setAttribute("aria-orientation", "vertical");
  resizeHandle.tabIndex = 0;

  sidebar.appendChild(header);
  sidebar.appendChild(thumbnailList);
  container.appendChild(sidebar);
  container.appendChild(resizeHandle);
  container.appendChild(slideArea);
  bindPptxSidebarResize(container);
  return { mainPane, thumbnailList };
}

function updatePptxNavigatorSelection() {
  const thumbnailList = document.getElementById("pptxThumbnailList");
  if (!thumbnailList) return;
  const controls = document.querySelector("#pptxPreviewContainer .pptx-slide-controls");
  if (controls && pptxPlayback?.viewer) {
    controls.querySelector("[data-step=previous]").disabled = pptxCurrentSlide === 0 && pptxPlayback.clickCount === 0;
    controls.querySelector("[data-step=next]").disabled = pptxCurrentSlide === pptxSlideCount - 1 &&
      pptxPlayback.viewer.renderer.presentationPlayback.isComplete();
    controls.querySelector("#pptxSlidePosition").textContent = `Slide ${pptxCurrentSlide + 1} of ${pptxSlideCount}`;
  }
  const active = thumbnailList.children[pptxCurrentSlide];
  const previous = pptxSelectedThumbnail;
  if (previous !== active) {
    if (previous) {
      previous.classList.remove("is-active");
      previous.setAttribute("aria-selected", "false");
      previous.tabIndex = -1;
    }
    if (active) {
      active.classList.add("is-active");
      active.setAttribute("aria-selected", "true");
      active.tabIndex = 0;
    }
    pptxSelectedThumbnail = active;
    pptxSelectionObserver?.disconnect();
    pptxSelectionObserver = null;
    if (!active) return;
    const reveal = () => active.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    if (!("IntersectionObserver" in window)) {
      reveal();
      return;
    }
    // Let layout finish for the incoming slide before checking the rail.
    const observer = new IntersectionObserver(entries => {
      observer.disconnect();
      if (observer !== pptxSelectionObserver) return;
      pptxSelectionObserver = null;
      if (entries.at(-1).intersectionRatio < 1) reveal();
    }, { root: thumbnailList, threshold: 1 });
    pptxSelectionObserver = observer;
    observer.observe(active);
  }
}

function paintPptxThumbnail(viewport, button, index, bitmap, image) {
  viewport.dataset.slideWidth = String(bitmap.width || 0);
  viewport.dataset.slideHeight = String(bitmap.height || 0);
  layoutPptxSlideStage(null, null, viewport, {
    slideWidth: bitmap.width,
    slideHeight: bitmap.height,
  });
  const wrap = document.createElement("div");
  wrap.className = "pptx-thumbnail-slide";
  wrap.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;background:#fff;";
  viewport.style.position = "relative";
  image.style.cssText = "width:100%;height:100%;object-fit:contain;display:block";
  wrap.appendChild(image);
  viewport.replaceChildren(wrap);
  pptxThumbnailHandles.set(index, { dispose: () => wrap.remove() });
  pptxThumbnailHandleOwners.set(index, button);
}

async function renderPptxThumbnail(index, button, measuredWidth = 0, onLoaded = null) {
  if (!pptxPlayback || !pptxThumbnailMediaUrl || !button?.isConnected) return;
  const viewport = button.querySelector(".pptx-thumbnail-viewport");
  if (!viewport) return;
  const renderToken = pptxThumbnailRenderToken;
  const epoch = pptxPreviewEpoch;
  const filePath = pptxFilePath;
  const rawWidth = measuredWidth > 0 ? measuredWidth : (viewport.clientWidth || 220);
  const width = Math.max(160, Math.round(rawWidth / 16) * 16);
  if (viewport.querySelector(".pptx-thumbnail-slide") && pptxThumbnailHandleOwners.get(index) === button) return;
  if (pptxThumbnailRequests.has(button)) return;
  const url = emsThumbnailUrlFromMediaUrl(pptxThumbnailMediaUrl, index, {
    width,
    revision: epoch,
  });
  if (!url) return;
  const image = document.createElement("img");
  const request = { image, release: onLoaded, cancelPaint: null };
  pptxThumbnailRequests.set(button, request);
  const paintLive = () =>
    renderToken === pptxThumbnailRenderToken &&
    epoch === pptxPreviewEpoch &&
    filePath === pptxFilePath &&
    pptxThumbnailRequests.get(button) === request &&
    button.isConnected &&
    button.dataset.slideIndex === String(index);
  try {
    image.alt = "";
    image.decoding = "async";
    image.fetchPriority = "high";
    image.onload = onLoaded;
    image.src = url;
    await image.decode();
    onLoaded?.();
    if (!paintLive()) return;
    if (typeof requestAnimationFrame === "function" && typeof pptxPendingThumbnailPaints !== "undefined") {
      await new Promise((resolve) => {
        const paintEntry = {
          commit: () => {
            request.cancelPaint = null;
            try {
              if (paintLive()) {
                paintPptxThumbnail(
                  viewport,
                  button,
                  index,
                  { width: image.naturalWidth || width, height: image.naturalHeight || Math.round(width * 9 / 16) },
                  image,
                );
              }
            } finally {
              resolve();
            }
          },
          cancel: () => {
            request.cancelPaint = null;
            resolve();
          },
        };
        request.cancelPaint = () => {
          request.cancelPaint = null;
          const idx = pptxPendingThumbnailPaints.indexOf(paintEntry);
          if (idx >= 0) pptxPendingThumbnailPaints.splice(idx, 1);
          resolve();
        };
        pptxPendingThumbnailPaints.push(paintEntry);
        if (!pptxThumbnailPaintRaf) {
          pptxThumbnailPaintRaf = requestAnimationFrame(() => {
            pptxThumbnailPaintRaf = 0;
            const batch = pptxPendingThumbnailPaints.splice(0, pptxPendingThumbnailPaints.length);
            for (const entry of batch) entry.commit();
          });
        }
      });
    } else {
      paintPptxThumbnail(
        viewport,
        button,
        index,
        { width: image.naturalWidth || width, height: image.naturalHeight || Math.round(width * 9 / 16) },
        image,
      );
    }
  } catch (error) {
    if (paintLive()) {
      console.error("Failed to render PPTX thumbnail:", error);
      viewport.textContent = "Preview unavailable";
    }
  } finally {
    image.onload = null;
    request.cancelPaint = null;
    if (pptxThumbnailRequests.get(button) === request) pptxThumbnailRequests.delete(button);
  }
}

function unmountPptxThumbnail(index, button) {
  // Also cancel a request that is still queued or decoding, before it owns DOM.
  if (typeof pptxThumbnailPendingQueue !== "undefined") {
    pptxThumbnailPendingQueue.delete(button);
  }
  const pending = pptxThumbnailRequests.get(button);
  if (pending?.image) {
    pending.image.onload = null;
    pending.image.src = "";
    pending.image.removeAttribute?.("src");
  }
  pptxThumbnailRequests.delete(button);
  pending?.cancelPaint?.();
  pending?.release?.();
  if (pptxThumbnailHandleOwners.get(index) !== button) return;
  const handle = pptxThumbnailHandles.get(index);
  try { handle?.dispose?.(); } catch {}
  const viewport = button?.querySelector?.(".pptx-thumbnail-viewport");
  if (viewport) viewport.replaceChildren();
  pptxThumbnailHandleOwners.delete(index);
  pptxThumbnailHandles.delete(index);
}

function refreshVisiblePptxThumbnails() {
  const thumbnailList = document.getElementById("pptxThumbnailList");
  if (!pptxPlayback || !thumbnailList) return;
  const listRect = thumbnailList.getBoundingClientRect();
  thumbnailList.querySelectorAll(".pptx-thumbnail-button").forEach((button) => {
    const index = Number(button.dataset.slideIndex);
    if (!Number.isFinite(index)) return;
    const rect = button.getBoundingClientRect();
    const isVisible =
      rect.bottom >= listRect.top - PPTX_THUMBNAIL_PREFETCH_PX && rect.top <= listRect.bottom + PPTX_THUMBNAIL_PREFETCH_PX;
    if (isVisible) enqueuePptxThumbnail(index, button, rect.width);
    else unmountPptxThumbnail(index, button);
  });
}

function schedulePptxThumbnailRefresh() {
  if (pptxThumbnailObserver) return;
  const renderToken = pptxThumbnailRenderToken;
  requestAnimationFrame(() => {
    if (renderToken !== pptxThumbnailRenderToken || !pptxPlayback) return;
    refreshVisiblePptxThumbnails();
    requestAnimationFrame(() => {
      if (renderToken !== pptxThumbnailRenderToken || !pptxPlayback) return;
      refreshVisiblePptxThumbnails();
    });
  });
}

function stepPptxPreview(forward, shapeId, sourceSlide, mediaAction) {
  return queuePptxPreviewAction(null, async (playback, isCurrent) => {
    let index;
    try {
      index = await playback.step(forward, shapeId, sourceSlide, mediaAction);
    } catch {
      if (isCurrent()) showGnomeToast("This slide could not be displayed.");
      return;
    }
    if (playback !== pptxPlayback) return;
    pptxCurrentSlide = index;
    updatePptxNavigatorSelection();
    if (isCurrent()) publishPptxPosition();
  });
}

function stopPptxPreviewClick(event) {
  event.stopPropagation();
}

function handlePptxPreviewKeydown(event) {
  if (event.defaultPrevented || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) stepPptxPreview(event.key === "ArrowRight");
}

function pumpPptxThumbnailQueue() {
  if (!pptxPlayback || !pptxThumbnailMediaUrl) {
    pptxThumbnailPendingQueue.clear();
    return;
  }
  const renderToken = pptxThumbnailRenderToken;
  while (
    pptxThumbnailActiveCount < MAX_CONCURRENT_PPTX_THUMBNAILS &&
    pptxThumbnailPendingQueue.size > 0
  ) {
    const nextEntry = pptxThumbnailPendingQueue.entries().next().value;
    if (!nextEntry) break;
    const [button, job] = nextEntry;
    pptxThumbnailPendingQueue.delete(button);
    if (!button?.isConnected || pptxThumbnailRequests.has(button)) continue;
    pptxThumbnailActiveCount += 1;
    // Refill on load. Decode and the batched paint can finish independently.
    // Failed or cancelled requests also release their slot exactly once.
    let released = false;
    const release = () => {
      if (released || renderToken !== pptxThumbnailRenderToken) return;
      released = true;
      pptxThumbnailActiveCount -= 1;
      if (pptxThumbnailPendingQueue.size > 0) pumpPptxThumbnailQueue();
    };
    void renderPptxThumbnail(job.index, button, job.width, release).finally(release);
  }
}

function enqueuePptxThumbnail(index, button, measuredWidth = 0) {
  if (!pptxPlayback || !pptxThumbnailMediaUrl || !button?.isConnected) return;
  if (pptxThumbnailRequests.has(button)) return;
  const viewport = button.querySelector?.(".pptx-thumbnail-viewport");
  if (viewport?.querySelector(".pptx-thumbnail-slide") && pptxThumbnailHandleOwners.get(index) === button) {
    return;
  }
  pptxThumbnailPendingQueue.set(button, { index, width: measuredWidth });
  pumpPptxThumbnailQueue();
}

function buildPptxNavigator() {
  const container = document.getElementById("pptxPreviewContainer");
  if (!container) return;
  container.addEventListener("keydown", handlePptxPreviewKeydown);
  container.tabIndex = 0;
  const { thumbnailList } = ensurePptxPreviewShell(container);
  disposePptxThumbnails();
  thumbnailList.innerHTML = "";

  const fragment = document.createDocumentFragment ? document.createDocumentFragment() : null;
  for (let i = 0; i < pptxSlideCount; i++) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pptx-thumbnail-button slides-page-list__item";
    button.dataset.slideIndex = String(i);
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", "false");
    button.tabIndex = -1;
    button.setAttribute("aria-label", `Go to slide ${i + 1}`);
    button.innerHTML = `
      <span class="pptx-thumbnail-number slides-page-list__index">${i + 1}</span>
      <span class="pptx-thumbnail-frame slides-page-list__thumb-wrap">
        <span class="pptx-thumbnail-viewport slides-page-list__thumb"></span>
      </span>
    `;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void jumpToPptxSlide(i);
    });
    button.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = thumbnailList.querySelector(
          `.pptx-thumbnail-button[data-slide-index="${Math.min(i + 1, pptxSlideCount - 1)}"]`,
        );
        next?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const previous = thumbnailList.querySelector(
          `.pptx-thumbnail-button[data-slide-index="${Math.max(i - 1, 0)}"]`,
        );
        previous?.focus();
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void jumpToPptxSlide(i);
      }
    });
    (fragment || thumbnailList).appendChild(button);
  }
  if (fragment) thumbnailList.appendChild(fragment);

  if ("IntersectionObserver" in window) {
    pptxThumbnailObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const index = Number(entry.target.dataset.slideIndex);
          if (!Number.isFinite(index)) return;
          if (entry.isIntersecting) {
            enqueuePptxThumbnail(index, entry.target, entry.boundingClientRect?.width || 0);
          } else {
            unmountPptxThumbnail(index, entry.target);
          }
        });
      },
      {
        root: thumbnailList,
        rootMargin: `${PPTX_THUMBNAIL_PREFETCH_PX}px 0px`,
      },
    );
    thumbnailList.querySelectorAll(".pptx-thumbnail-button").forEach((button) => {
      pptxThumbnailObserver.observe(button);
    });
  } else {
    thumbnailList.onscroll = () => refreshVisiblePptxThumbnails();
  }
  schedulePptxThumbnailRefresh();
  updatePptxNavigatorSelection();
}

async function showPptxSlide(index, clickCount = 0, triggers = []) {
  const playback = pptxPlayback;
  if (!playback) return false;
  const slideIndex = clampPptxSlideIndex(index);
  await playback.renderSlide(slideIndex, clickCount, false, triggers);
  if (playback !== pptxPlayback) return false;
  pptxCurrentSlide = slideIndex;
  updatePptxNavigatorSelection();
  return true;
}

function sendPptxSlideToMediaWindow(
  slideIndex,
  playbackId = audiencePlaybackCoordinator.activePlaybackId(),
  clickCount = 0,
  live = true,
  triggers = [],
) {
  const livePptxItem =
    isQueuePlaying &&
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    isQueueItemPptx(mediaQueue[currentQueueIndex])
      ? mediaQueue[currentQueueIndex]
      : null;
  if (isQueuePlaying && !livePptxItem) {
    return false;
  }
  const livePptxPath = livePptxItem?.path || mediaFile || "";
  if (
    !pptxFilePath ||
    !livePptxPath ||
    (livePptxItem && pptxPreviewItem && livePptxItem !== pptxPreviewItem) ||
    normalizeMediaPathForCompare(pptxFilePath) !==
      normalizeMediaPathForCompare(livePptxPath)
  ) {
    return false;
  }
  send("pptx-goto-slide", {
    slideIndex, clickCount, live, triggers,
    // The audience window owns the resolved/staged path, which may differ
    // from the project path used by the operator preview.
    filePath: activeResolvedMediaFile || livePptxPath,
    playbackId: String(playbackId || ""),
    transition: slideTransitionPayloadForQueueItem(livePptxItem),
  });
  const hasNextSlide = Number.isInteger(slideIndex) && slideIndex + 1 < pptxSlideCount;
  const nextSlide = hasNextSlide ? `Slide ${slideIndex + 2}` : "";
  const nextItemText = nextPlayableQueueItemStageText();
  const nextIsItem = !hasNextSlide && Boolean(nextItemText);
  const nextContent =
    typeof stageNextContentForItem === "function"
      ? stageNextContentForItem(livePptxItem, {
          nextSlide,
          nextItemText,
          nextIsItem,
          nextPptxSlideIndex: hasNextSlide ? slideIndex + 1 : null,
          currentMediaSourcePath: activeResolvedMediaFile || livePptxPath,
        })
      : {
          next: nextSlide || nextItemText || "",
          nextSlide,
          nextIsItem,
        };
  setOutputState({ stageContentCache: {
      ...stageContentCache,
      apiBible: false,
      current: `Slide ${Math.max(1, (Number(slideIndex) || 0) + 1)}`,
      ...nextContent,
      serviceItem: queueItemStageLabel(livePptxItem) || "",
    } });
  if (typeof refreshStageNotesForLiveItem === "function") {
    void refreshStageNotesForLiveItem({ forceSend: true }).catch(() => {});
  } else {
    void sendCachedStageContent().catch(() => {});
  }
  return true;
}

function pptxStartSlideForItem(item) {
  if (!isQueueItemPptx(item)) return 0;
  const sameDeck =
    pptxPreviewItem === item &&
    pptxFilePath &&
    item?.path &&
    normalizeMediaPathForCompare(pptxFilePath) === normalizeMediaPathForCompare(item.path);
  if (sameDeck) return clampPptxSlideIndex(pptxCurrentSlide);
  const savedSlide = isSavedPptxSlideIndex(item?.pptxSlideIndex)
    ? item.pptxSlideIndex
    : null;
  // The previous deck's count cannot bound the start slide of an unopened deck.
  return isSavedPptxSlideIndex(savedSlide) ? Math.max(0, Math.floor(savedSlide)) : 0;
}

function publishPptxPosition(syncLive = true) {
  window.dispatchEvent(new Event("ems-presentation-changed"));
  if (pptxFilePath && rememberPptxSlide(pptxFilePath, pptxCurrentSlide)) scheduleAutosaveProjectState();
  const cue = typeof currentPreviewCue === "function" ? currentPreviewCue() : null;
  const previewingSeparateCue = Boolean(
    cue && (typeof isQueuePlaying === "undefined" || !isQueuePlaying || cue.index !== currentQueueIndex),
  );
  if (
    syncLive &&
    !previewingSeparateCue &&
    isActiveMediaWindow() &&
    activeMediaWindowContentType === "pptx"
  ) {
    sendPptxSlideToMediaWindow(pptxCurrentSlide, undefined, pptxPlayback.clickCount, true, pptxPlayback.triggers);
  }
}

async function pptxPositionForItem(item) {
  const playback = pptxPlayback;
  const sameDeck = pptxPreviewItem === item && pptxFilePath && item?.path &&
    normalizeMediaPathForCompare(pptxFilePath) === normalizeMediaPathForCompare(item.path);
  if (sameDeck && playback) {
    return queuePptxPreviewAction(null, async (player, isCurrent) => {
      const position = await player.snapshotPosition();
      return isCurrent() ? position : null;
    });
  }
  return { slideIndex: pptxStartSlideForItem(item), clickCount: 0, triggers: [] };
}

function queuePptxPreviewAction(target, action) {
  const playback = pptxPlayback;
  const requestToken = pptxPreviewRequestToken;
  const isCurrent = () => playback === pptxPlayback && isCurrentPptxPreviewRequest(requestToken);
  if (!playback) return Promise.resolve(null);
  const previous = pptxSlideNavigationPromise;
  if (previous && target !== null && target === pptxSlideNavigationTarget) return previous;

  const run = () => isCurrent() ? action(playback, isCurrent) : null;
  const navigation = (previous ? previous.then(run, run) : run()).finally(() => {
    if (pptxSlideNavigationPromise === navigation) {
      pptxSlideNavigationPromise = null;
      pptxSlideNavigationTarget = null;
    }
  });
  pptxSlideNavigationTarget = target;
  pptxSlideNavigationPromise = navigation;
  return navigation;
}

function jumpToPptxSlide(index, { syncLive = true } = {}) {
  const slideIndex = clampPptxSlideIndex(index);
  return queuePptxPreviewAction(`${syncLive ? "live" : "preview"}:${slideIndex}`, async (_playback, isCurrent) => {
    try {
      if (await showPptxSlide(slideIndex) && isCurrent()) publishPptxPosition(syncLive);
    } catch {
      if (isCurrent()) showGnomeToast("This slide could not be displayed.");
    }
  });
}

function hidePptxPreview(options = {}) {
  nextPptxPreviewRequestToken();
  const restoreVideoPreview = options.restoreVideoPreview !== false;
  const container = document.getElementById("pptxPreviewContainer");
  if (container) container.style.display = "none";
  const videoPreview = document.getElementById("preview");
  if (videoPreview && restoreVideoPreview) videoPreview.style.display = "";
  if (mediaFile && isImg(mediaFile)) {
    document
      .getElementById("customControls")
      ?.style.setProperty("visibility", "hidden");
  } else {
    document.getElementById("customControls")?.style.setProperty("visibility", "");
  }
  disposePptxRenderResources();
  pptxFilePath = null;
  pptxSlideCount = 0;
  pptxCurrentSlide = 0;
  syncPreviewStackSurface();
}

function isPptxPreviewVisible() {
  const container = document.getElementById("pptxPreviewContainer");
  return Boolean(
    pptxPlayback ||
      (container && container.style.display !== "none" && container.style.display !== ""),
  );
}

function hidePptxPreviewIfNeeded(options = {}) {
  if (isPptxPreviewVisible()) {
    hidePptxPreview(options);
  } else {
    // A slow PPTX load may still be between the async import/read steps and
    // the first visible render. Invalidate it even when there is nothing on
    // screen yet, otherwise it can re-activate after the user returns to live.
    nextPptxPreviewRequestToken();
  }
}

function restoreNonPptxPreviewSurface(options = {}) {
  const isImage = options.isImage === true;
  hidePptxPreviewIfNeeded({ restoreVideoPreview: !isImage });
  restoreLivePreview();
  resolveQueuePresentationVideo();
  setPreviewStackSurface(PREVIEW_SURFACE_LIVE);

  if (!isImage) {
    const liveImg = document.querySelector("img#preview");
    if (liveImg) {
      liveImg.remove();
      liveImg.src = "";
    }
    const previewEl = document.querySelector("video#preview");
    if (previewEl) {
      setPreviewState({ video: previewEl });
      previewEl.hidden = false;
      previewEl.style.display = "";
      previewEl.style.visibility = "";
    }
  }
}

function currentPptxPreviewFilePath() {
  if (mediaFile && pptxRegex.test(mediaFile)) return mediaFile;
  const liveItem = currentLiveQueueItem();
  if (isQueuePresentationActive() && isQueueItemPptx(liveItem)) return liveItem.path;
  return null;
}

async function getLivePptxSlideFromMediaWindow(filePath) {
  if (!isActiveMediaWindow()) return undefined;
  try {
    const requestToken = pptxPreviewRequestToken;
    const selection = previewLoadToken;
    const playbackId = audiencePlaybackCoordinator.activePlaybackId();
    const liveItem = currentLiveQueueItem();
    const expectedPath = activeResolvedMediaFile && isQueueItemPptx(liveItem) &&
      normalizeMediaPathForCompare(liveItem.path) === normalizeMediaPathForCompare(filePath)
      ? activeResolvedMediaFile : filePath;
    const position = await invoke("get-pptx-current-slide", true);
    if (!position || !isCurrentPptxPreviewRequest(requestToken) || selection !== previewLoadToken ||
        playbackId !== audiencePlaybackCoordinator.activePlaybackId() || position.playbackId !== playbackId ||
        normalizeMediaPathForCompare(position.filePath) !== normalizeMediaPathForCompare(expectedPath) ||
        !isSavedPptxSlideIndex(position.slideIndex)) return undefined;
    const slide = position.slideIndex;
    rememberPptxSlide(filePath, slide, liveItem);
    return slide;
  } catch (err) {
    console.error("Failed to get current PPTX slide from media window:", err);
    return undefined;
  }
}

async function syncCurrentPptxSlideForProjectSnapshot() {
  const pptxPath = currentPptxPreviewFilePath();
  if (!pptxPath) return;

  const liveSlide = await getLivePptxSlideFromMediaWindow(pptxPath);
  if (isSavedPptxSlideIndex(liveSlide)) return;

  const samePreviewDeck =
    pptxFilePath &&
    normalizeMediaPathForCompare(pptxFilePath) === normalizeMediaPathForCompare(pptxPath);
  if (samePreviewDeck && isSavedPptxSlideIndex(pptxCurrentSlide)) {
    rememberPptxSlide(pptxPath, pptxCurrentSlide);
  }
}

async function restorePptxPreviewForMediaTab() {
  if (isNonPptxPreviewCueActive()) return;
  const pptxPath = currentPptxPreviewFilePath();
  if (!pptxPath) return;

  setPreviewState({ mediaFile: pptxPath });
  setMediaPlayerFilePaths([pptxPath]);
  const liveItem = currentLiveQueueItem();
  const queueItem = [currentPreviewCue()?.item, liveItem, pptxPreviewItem].find(item =>
    item && mediaQueue.includes(item) && normalizeMediaPathForCompare(item.path) === normalizeMediaPathForCompare(pptxPath),
  ) ?? mediaQueue[findQueueIndexByPath(pptxPath)];
  if (queueItem) updateQueueFileLabel(queueItem.name);

  const container = document.getElementById("pptxPreviewContainer");
  const requestToken = pptxPreviewRequestToken;
  const selection = previewLoadToken;
  const liveSlide = queueItem === liveItem ? await getLivePptxSlideFromMediaWindow(pptxPath) : undefined;
  if (!isCurrentPptxPreviewRequest(requestToken) || selection !== previewLoadToken ||
      currentPptxPreviewFilePath() !== pptxPath || isNonPptxPreviewCueActive()) return;
  const savedSlide = isSavedPptxSlideIndex(liveSlide)
    ? liveSlide
    : queueItem?.pptxSlideIndex;
  const sameDeck =
    pptxPreviewItem === queueItem &&
    pptxPlayback &&
    pptxFilePath &&
    normalizeMediaPathForCompare(pptxFilePath) === normalizeMediaPathForCompare(pptxPath);

  if (sameDeck) {
    const videoPreview = document.querySelector("video#preview");
    const imagePreview = document.querySelector("img#preview");
    if (videoPreview) videoPreview.style.display = "none";
    if (imagePreview) imagePreview.style.display = "none";
    if (container) container.style.display = "flex";
    setPreviewStackSurface(PREVIEW_SURFACE_PPTX);
    if (isSavedPptxSlideIndex(savedSlide) && savedSlide !== pptxCurrentSlide) {
      await showPptxSlide(savedSlide);
    } else {
      updatePptxNavigatorSelection();
    }
  } else {
    const resolvedPath =
      queueItem && typeof resolveQueueItemMediaPath === "function"
        ? await resolveQueueItemMediaPath(queueItem)
        : undefined;
    if (!isCurrentPptxPreviewRequest(requestToken) || selection !== previewLoadToken ||
        currentPptxPreviewFilePath() !== pptxPath || isNonPptxPreviewCueActive()) return;
    await loadPptxPreview(pptxPath, {
      queueItem, resolvedPath,
      startSlide: savedSlide,
      preserveLiveAudio: isLocalAppWindowPresentationActive(),
    });
  }

  document
    .getElementById("customControls")
    ?.style.setProperty("visibility", "hidden");
}

function isNonPptxPreviewCueActive() {
  const cue = currentPreviewCue();
  return Boolean(cue && !isQueueItemPptx(cue.item));
}

function isLivePptxPreviewLoaded(item) {
  return Boolean(
    pptxPlayback?.viewer &&
      pptxPreviewItem === item &&
      pptxSlideCount > 0 &&
      pptxFilePath &&
      item?.path &&
      normalizeMediaPathForCompare(pptxFilePath) === normalizeMediaPathForCompare(item.path),
  );
}

function pptxCanStep(direction) {
  if (!pptxPlayback?.viewer || pptxSlideCount <= 0) return false;
  if (direction < 0) {
    return !(pptxCurrentSlide === 0 && pptxPlayback.clickCount === 0);
  }
  return !(
    pptxCurrentSlide >= pptxSlideCount - 1 &&
    Boolean(pptxPlayback.viewer.renderer?.presentationPlayback?.isComplete?.())
  );
}

function remoteCurrentLivePptxSlides(item, itemId) {
  if (!item) return null;
  const title = queueItemStageLabel(item) || item.name || "";
  if (isLivePptxPreviewLoaded(item)) {
    return {
      source: "schedule",
      itemId,
      kind: "slides",
      title,
      label: `Slide ${pptxCurrentSlide + 1}`,
      text: "",
      index: pptxCurrentSlide,
      count: pptxSlideCount,
      canPrev: pptxCanStep(-1),
      canNext: pptxCanStep(1),
    };
  }
  const index = isSavedPptxSlideIndex(item.pptxSlideIndex) ? item.pptxSlideIndex : 0;
  return {
    source: "schedule",
    itemId,
    kind: "slides",
    title,
    label: `Slide ${index + 1}`,
    text: "",
    index,
    count: Math.max(index + 1, 1),
    canPrev: true,
    canNext: true,
  };
}

function remotePptxListSlides(item) {
  if (!item) return null;
  const title = queueItemStageLabel(item) || item.name || "";
  if (isLivePptxPreviewLoaded(item)) {
    return {
      kind: "slides",
      title,
      activeIndex: pptxCurrentSlide,
      count: pptxSlideCount,
      unloaded: false,
      slides: Array.from({ length: pptxSlideCount }, (_, index) => ({
        index,
        label: `Slide ${index + 1}`,
        kind: "slide",
        text: "",
      })),
    };
  }
  const activeIndex = isSavedPptxSlideIndex(item.pptxSlideIndex) ? item.pptxSlideIndex : 0;
  return {
    kind: "slides",
    title,
    activeIndex,
    count: 0,
    unloaded: true,
    slides: [],
  };
}

async function remotePptxStepSlide(item, queueIndex, direction) {
  if (!item) return { ok: false, code: "not_found" };
  if (!isLivePptxPreviewLoaded(item)) {
    await restorePreviewToLiveOutput(queueIndex);
  }
  if (!isLivePptxPreviewLoaded(item)) {
    return { ok: false, code: "unavailable" };
  }
  if (!pptxCanStep(direction)) {
    return { ok: false, code: "no_more" };
  }
  await stepPptxPreview(direction > 0);
  return { ok: true };
}

async function remotePptxSelectSlide(item, queueIndex, targetIndex, { isLive = false } = {}) {
  if (!item) return { ok: false, code: "not_found" };
  if (!Number.isSafeInteger(targetIndex) || targetIndex < 0) {
    return { ok: false, code: "no_more" };
  }
  if (!isLive) {
    if (mediaQueue[queueIndex] !== item) return { ok: false, code: "not_found" };
    if (isLivePptxPreviewLoaded(item)) {
      if (targetIndex >= pptxSlideCount) return { ok: false, code: "no_more" };
      await jumpToPptxSlide(targetIndex, { syncLive: false });
    } else if (rememberPptxSlide(item.path, targetIndex, item)) {
      scheduleAutosaveProjectState();
    }
    return { ok: true };
  }
  if (!isLivePptxPreviewLoaded(item)) {
    await restorePreviewToLiveOutput(queueIndex);
  }
  if (!isLivePptxPreviewLoaded(item)) {
    return { ok: false, code: "unavailable" };
  }
  if (targetIndex >= pptxSlideCount) {
    return { ok: false, code: "no_more" };
  }
  await jumpToPptxSlide(targetIndex, { syncLive: true });
  return { ok: true };
}

export {
  applyPptxSidebarWidth, bindPptxSidebarResize, buildPptxNavigator, cancelPendingPptxPreviewLoad,
  clampPptxSidebarWidth, clampPptxSlideIndex, currentPptxPreviewFilePath, currentPptxSidebarWidth,
  disposePptxThumbnails, ensurePptxPreviewShell, getLivePptxSlideFromMediaWindow,
  hasLoadedPptxPreview, hidePptxPreview, hidePptxPreviewIfNeeded, isCurrentPptxPreviewRequest,
  isNonPptxPreviewCueActive, isPptxPreviewVisible, jumpToPptxSlide, layoutPptxSlideStage,
  loadPptxPreview, nextPptxPreviewRequestToken, pptxCurrentSlide, pptxFilePath, pptxLayoutRefreshRaf,
  pptxPlayback, pptxPositionForItem, pptxPreviewRequestToken, pptxSlideCount,
  pptxSlideNavigationPromise, pptxSlideNavigationTarget, pptxStartSlideForItem, pptxThumbnailHandles,
  pptxThumbnailObserver, refreshVisiblePptxThumbnails, rememberPptxSlide, remoteCurrentLivePptxSlides,
  remotePptxListSlides, remotePptxSelectSlide, remotePptxStepSlide, renderPptxThumbnail,
  resolvePptxPreviewStartSlide, restoreNonPptxPreviewSurface, restorePptxPreviewForMediaTab,
  restorePptxSidebarWidth, schedulePptxLayoutRefresh, schedulePptxLiveRelayout,
  schedulePptxThumbnailRefresh, sendPptxSlideToMediaWindow, showPptxSlide,
  syncCurrentPptxSlideForProjectSnapshot, syncPptxResizeHandleAria, unmountPptxThumbnail,
  updatePptxNavigatorSelection,
};
