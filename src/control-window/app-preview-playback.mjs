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

import { paintTransportTimeDisplay } from "../shared/app-controls-utils.mjs";
import { waitForLoadedMetadata } from "../shared/app-media-loading-utils.mjs";
import {
  clampMediaTime, isBiblePath, isPlayInterruptedError, isSongPath, previewPlayheadTime,
} from "../shared/app-media-utils.mjs";
import { PREVIEW_STASH_ID } from "../shared/app-ui-templates.mjs";
import { MediaElementForwardingSuppression } from "../shared/media-element-forwarding-suppression.mjs";
import { currentTimeDisplay, durationTimeDisplay, playPauseIcon, timeline } from "./app-chrome-state.mjs";
import { networkPreviewCueLiveEdge, networkPreviewMirrorSource } from "./app-network-preview-state.mjs";
import {
  activeMediaWindowContentType, isActiveMediaWindow, liveAudio, liveMediaWindowEpoch,
  playbackStateSyncGeneration, setPlaybackState,
} from "./app-playback-state.mjs";
import {
  activePreviewResolvedMediaFile, cueVolumeDirty, mediaFile, pendingCueVolume, previewAudio,
  previewCueVideo, setPreviewState, video,
} from "./app-preview-state.mjs";
import {
  currentQueueIndex, liveAudioQueueIndex, mediaQueue, previewCueIndex,
} from "./app-schedule-state.mjs";
import { isHlsNetworkSource, isImg, isLiveStream, isNetworkStreamSource } from "./app-media-kind.mjs";
import { isAnyAudienceHoldActive } from "../shared/app-output-hold.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import {
  NETWORK_PREVIEW_PREROLL_BUFFER_SECONDS, NETWORK_PREVIEW_PREROLL_TIMEOUT_MS,
  getNetworkPreviewTransportState,
} from "./app-media-queries.mjs";
import { isScheduleItemCurrentlyPlayable, normalizeMediaPathForCompare } from "./app-queue-items.mjs";
import {
  activePresentationOwnsPreviewAudio, isAudioPreviewCueActive, isNetworkVideoPreviewCueActive,
  isNonVideoPresentationItem, isPreparingSeparateCue, isVideoPreviewCueActive, mediaSourcesMatch,
  networkPreviewUsesRendererCapture, normalizedQueueItemCueStartTime, queueItemCueStartTime,
  queueItemSupportsCueStartTime, resolveQueueItemPlaybackVolume,
} from "./app-queue-queries.mjs";
import { tracePlayback } from "./app-renderer-bridge.mjs";
import { selectedQueueIndexForDisplay } from "./app-schedule-view.mjs";

let cancelPendingPptxPreviewLoad, refreshPreviewControlsForCurrentMedia;

export function configurePreviewPlayback(actions) {
  ({ cancelPendingPptxPreviewLoad, refreshPreviewControlsForCurrentMedia } = actions);
}

let previewSeek = null;

let desiredProjectionPreviewPlayback = null;
let latestExplicitProjectionPauseState = null;

function setDesiredProjectionPreviewPlayback(value) {
  desiredProjectionPreviewPlayback = value;
}

function setLatestExplicitProjectionPauseState(value) {
  latestExplicitProjectionPauseState = value;
}

let previewLoadToken = 0;
let previewTransportLoadToken = null;

let suppressPreviewForwarding = false;
/**
 * Re-entrancy depth for preview→projection forwarding suppression. The mirror
 * play/pause helpers can overlap on slower machines (a slipstream's mirror
 * play races the projection's "playing" state event, which also plays the
 * mirror). A boolean save/restore leaves the flag stuck "true" when the nested
 * calls' finally blocks run out of order — which suppresses all scrub/seek and
 * play-pause forwarding, so the operator loses control of the media window
 * after an advance. A counter is order-independent: suppression is active iff
 * depth > 0.
 */
let previewForwardingSuppressionDepth = 0;
const mediaElementForwardingSuppression =
  new MediaElementForwardingSuppression();
function beginPreviewForwardingSuppression() {
  previewForwardingSuppressionDepth += 1;
  suppressPreviewForwarding = true;
}
function endPreviewForwardingSuppression() {
  previewForwardingSuppressionDepth = Math.max(
    0,
    previewForwardingSuppressionDepth - 1,
  );
  suppressPreviewForwarding = previewForwardingSuppressionDepth > 0;
}
let projectionPlaybackStartupPending = false;
let projectionPlaybackStartupGeneration = 0;

let livePreviewMirrorMutedState = null;

function rememberLivePreviewMirrorMuteState(mediaEl = video) {
  if (!mediaEl || livePreviewMirrorMutedState !== null) return;
  livePreviewMirrorMutedState = !!mediaEl.muted;
}

function restoreLivePreviewMirrorMuteState(mediaEl = video) {
  if (!mediaEl || livePreviewMirrorMutedState === null) return;
  mediaEl.muted = livePreviewMirrorMutedState;
  mediaEl.defaultMuted = livePreviewMirrorMutedState;
  livePreviewMirrorMutedState = null;
}

/**
 * True while the live mirror's `muted` flag is owned by the autoplay
 * workaround in playLivePreviewMirrorSafely rather than by the operator. In
 * that state a mute on #preview says nothing about the audience volume.
 */
function isLivePreviewMirrorInternallyMuted(mediaEl = video) {
  return Boolean(
    mediaEl && mediaEl === video && livePreviewMirrorMutedState !== null && mediaEl.muted,
  );
}

function beginProjectionPlaybackStartupSync() {
  projectionPlaybackStartupGeneration += 1;
  projectionPlaybackStartupPending = true;
  return projectionPlaybackStartupGeneration;
}

function finishProjectionPlaybackStartupSync(generation = null) {
  if (
    Number.isInteger(generation) &&
    generation !== projectionPlaybackStartupGeneration
  ) {
    return false;
  }
  projectionPlaybackStartupPending = false;
  return true;
}

async function playVideoSafely(mediaEl, context = "", options = {}) {
  if (!mediaEl || typeof mediaEl.play !== "function") return false;
  if (
    mediaEl === video &&
    (isBiblePath(mediaFile) ||
      isSongPath(mediaFile) ||
      activeMediaWindowContentType === "bible" ||
      activeMediaWindowContentType === "song")
  ) {
    return false;
  }
  try {
    if (previewMediaElementNeedsBufferedStart(mediaEl)) {
      await waitForMediaElementBuffer(mediaEl);
    }
    await mediaEl.play();
    return true;
  } catch (error) {
    if (isPlayInterruptedError(error)) {
      options.onInterrupted?.(error);
      return false;
    }
    const suffix = context ? ` (${context})` : "";
    if (options.logFailure !== false) {
      console.error(`Failed to start playback${suffix}:`, error);
    }
    return false;
  }
}

function previewMediaElementNeedsBufferedStart(mediaEl) {
  if (!mediaEl || mediaEl.srcObject) return false;
  if (mediaEl === previewCueVideo) {
    return isNetworkVideoPreviewCueActive();
  }
  if (mediaEl !== video || networkPreviewUsesRendererCapture()) {
    return false;
  }
  const source =
    networkPreviewMirrorSource ||
    activePreviewResolvedMediaFile ||
    mediaFile ||
    mediaEl.currentSrc ||
    mediaEl.src ||
    "";
  return isNetworkStreamSource(source) || isHlsNetworkSource(source);
}

async function playLivePreviewMirrorSafely(context = "") {
  if (!video || isImg(video.src)) return false;
  beginPreviewForwardingSuppression();
  try {
    let interruptedByPause = false;
    if (
      await playVideoSafely(video, context, {
        logFailure: false,
        onInterrupted: () => {
          interruptedByPause = true;
        },
      })
    ) {
      return true;
    }

    // A play() that was cut short by a pause() is not an autoplay refusal;
    // the pause is the newer intent, so a muted retry would fight it.
    if (interruptedByPause || !isActiveMediaWindow() || video.muted) {
      return false;
    }

    rememberLivePreviewMirrorMuteState(video);
    video.muted = true;
    video.defaultMuted = true;
    return playVideoSafely(video, `${context} muted retry`);
  } finally {
    endPreviewForwardingSuppression();
  }
}

function shouldSuppressMediaElementForwarding(mediaEl, eventName) {
  return mediaElementForwardingSuppression.shouldSuppress(mediaEl, eventName);
}

/**
 * Write `currentTime` on a preview element as a projection→preview sync (not
 * operator intent), keeping forwarding suppressed until the resulting
 * `seeking`/`seeked` events have been delivered. Returns the promise for the
 * suppression window; callers that do not need to sequence on it may `void` it.
 */
async function seekMediaElementSuppressed(mediaEl, time) {
  if (!mediaEl || !Number.isFinite(time)) return;
  await mediaElementForwardingSuppression.suppressSeek(mediaEl, time);
}

/**
 * Pause a preview element (optionally seeking it first) as a
 * projection→preview sync, keeping forwarding suppressed until the resulting
 * `pause` (and `seeked`) events have been delivered.
 */
async function pauseMediaElementSuppressed(mediaEl, options = {}) {
  if (!mediaEl) return;
  const settled = [];
  if (Number.isFinite(options.currentTime)) {
    const target = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0
      ? clampMediaTime(options.currentTime, mediaEl.duration)
      : Math.max(0, options.currentTime);
    settled.push(mediaElementForwardingSuppression.suppressSeek(mediaEl, target));
  }
  const wasPlaying = !mediaEl.paused;
  if (wasPlaying) {
    settled.push(mediaElementForwardingSuppression.suppressPause(mediaEl));
  } else {
    mediaEl.pause();
  }
  await Promise.all(settled);
}

async function pauseLivePreviewMirrorFromProjection(playbackState) {
  if (!video) return;
  await pauseMediaElementSuppressed(video, {
    currentTime: playbackState?.currentTime,
  });
}

async function reconcileStalePlaybackSync(generation) {
  if (generation === playbackStateSyncGeneration) return;
  if (desiredProjectionPreviewPlayback !== "paused") return;
  await pauseLivePreviewMirrorFromProjection(latestExplicitProjectionPauseState || {});
}

function seekMedia(mediaEl, requestedTime) {
  if (!mediaEl) return Promise.resolve(0);
  const target = clampMediaTime(requestedTime, mediaEl.duration);
  if (!mediaEl.seeking && mediaEl.currentTime === target) return Promise.resolve(target);

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      mediaEl.removeEventListener("seeked", onSeeked);
      mediaEl.removeEventListener("error", finish);
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : target);
    };

    // currentTime can already report the requested target while a decoder
    // is seeking. An earlier seeked task may also still be queued.
    const onSeeked = () => {
      if (!mediaEl.seeking) finish();
    };
    mediaEl.addEventListener("seeked", onSeeked);
    mediaEl.addEventListener("error", finish, { once: true });

    try {
      mediaEl.currentTime = target;
    } catch {
      cleanup();
      resolve(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
      return;
    }

    if (settled) return;
    if (!mediaEl.seeking && Math.abs(mediaEl.currentTime - target) < 0.05) {
      queueMicrotask(onSeeked);
    }
    timer = window.setTimeout(finish, 800);
  });
}

function nextPreviewLoadToken() {
  cancelPendingPptxPreviewLoad();
  previewSeek = null;
  previewLoadToken += 1;
  return previewLoadToken;
}

function isCurrentPreviewLoad(token) {
  return token === previewLoadToken;
}

function beginPreviewTransportLoad(token) {
  previewTransportLoadToken = token;
  if (timeline) timeline.disabled = true;
}

function finishPreviewTransportLoad(token) {
  if (previewTransportLoadToken !== token) return;
  previewTransportLoadToken = null;
  refreshPreviewControlsForCurrentMedia();
}

function previewTransportLoadIsPending() {
  return previewTransportLoadToken !== null;
}

function previewMediaForQueueItem(item) {
  if (!queueItemSupportsCueStartTime(item)) return null;
  const mediaEl = getPreviewControlMediaElement();
  if (!mediaEl?.src) return null;
  if (previewCueIndex >= 0) {
    // A cue that is still loading can leave the previous clip or live mirror visible.
    if (mediaQueue[previewCueIndex] !== item || mediaEl === video) return null;
    if (mediaEl === previewCueVideo && (previewTransportLoadIsPending() || networkPreviewCueLiveEdge)) return null;
    return mediaEl;
  }
  if (activePresentationOwnsPreviewAudio()) {
    // A paused video can be taken again from the schedule or when releasing
    // a hold. Never borrow a running mirror's position or another row's time.
    const pausedTarget = isActiveMediaWindow() && video.paused &&
      mediaQueue[currentQueueIndex] === item &&
      (activeMediaWindowContentType === "video" || isAnyAudienceHoldActive());
    if (!pausedTarget) return null;
  }
  // A scrub belongs to the item even if its row moves while the menu is open.
  const owner = previewSeek?.mediaEl === video && previewSeek.src === video.src
    ? previewSeek.item
    : mediaQueue[currentQueueIndex];
  if (owner !== item) return null;
  const matchesSource = mediaSourcesMatch(video.src, item.path) ||
    mediaSourcesMatch(networkPreviewMirrorSource, item.path) ||
    (mediaSourcesMatch(mediaFile, item.path) && mediaSourcesMatch(video.src, activePreviewResolvedMediaFile));
  return matchesSource ? video : null;
}

function clearPreviewSeekForItem(item) {
  if (previewSeek?.item === item) previewSeek = null;
}

function rememberPreviewSeek(item, mediaEl, time) {
  if (mediaEl && mediaEl === previewMediaForQueueItem(item)) {
    previewSeek = { item, mediaEl, src: mediaEl.src, time };
  }
}

function presentationStartTimeForQueueItem(index) {
  const item = mediaQueue[index];
  const mediaEl = previewMediaForQueueItem(item);
  if (!mediaEl) return queueItemCueStartTime(item);
  const scrubbed = previewSeek?.item === item && previewSeek.mediaEl === mediaEl &&
    previewSeek.src === mediaEl.src;
  const time = previewPlayheadTime(mediaEl, scrubbed ? previewSeek.time : undefined);
  // A freshly reset player can still be at zero. An explicit rewind to zero
  // always overrides the saved cue for this take.
  if (time === undefined || (time === 0 && !scrubbed)) return queueItemCueStartTime(item);
  return normalizedQueueItemCueStartTime(item, time);
}

function disableNativeVideoControls(el) {
  if (!el) return;
  el.controls = false;
  el.removeAttribute("controls");
  try {
    el.controlsList?.add("nodownload", "nofullscreen", "noremoteplayback");
  } catch {}
  try {
    el.disablePictureInPicture = true;
  } catch {}
}

/**
 * True when the dedicated cue overlay holds a loaded video cue. Used by
 * the controls so the timeline / play button drive the cue overlay
 * instead of the live mirror while the operator is scrubbing.
 */

function getPreviewControlMediaElement() {
  if (isAudioPreviewCueActive()) return previewAudio;
  if (isVideoPreviewCueActive()) return previewCueVideo;
  return video;
}

function shouldSuppressPreviewForwarding() {
  return (
    suppressPreviewForwarding ||
    projectionPlaybackStartupPending ||
    isPreparingSeparateCue()
  );
}

function mediaElementBufferedAhead(mediaEl) {
  if (!mediaEl?.buffered || typeof mediaEl.buffered.length !== "number") return 0;
  const current = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
  let bestAhead = 0;
  for (let i = 0; i < mediaEl.buffered.length; i += 1) {
    let start = 0;
    let end = 0;
    try {
      start = mediaEl.buffered.start(i);
      end = mediaEl.buffered.end(i);
    } catch {
      continue;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      continue;
    }
    if (current >= start && current <= end) {
      bestAhead = Math.max(bestAhead, end - current);
    } else if (current < start) {
      bestAhead = Math.max(bestAhead, end - start);
    }
  }
  return bestAhead;
}

async function waitForCueVideoMetadata(el, itemIsNetworkVideo) {
  if (itemIsNetworkVideo) {
    await waitForMediaElementSource(el);
  }
  try {
    await waitForLoadedMetadata(el);
  } catch (err) {
    if (itemIsNetworkVideo && !el?.error) {
      return;
    }
    throw err;
  }
}

/**
 * Resolve the persistent queue/presentation <video id="preview">, including
 * when the operator has switched to another tab and the element lives in the
 * preview stash. Queue auto-advance must keep working in that state (GNOME HIG:
 * an ongoing presentation is not cancelled by changing views).
 */
function resolveQueuePresentationVideo() {
  if (video?.isConnected) return video;
  const stashed = document
    .getElementById(PREVIEW_STASH_ID)
    ?.querySelector("video#preview");
  if (stashed) {
    setPreviewState({ video: stashed });
    return video;
  }
  const inDom = document.getElementById("preview");
  if (inDom) {
    setPreviewState({ video: inDom });
    return video;
  }
  return null;
}

// Called whenever we transition into "mirror mode" (video.src === liveAudio.src)
// so that the custom controls immediately reflect liveAudio's current state rather
// than waiting for the next timeupdate event (which does not update the duration
// display or the play/pause icon).
function refreshLiveAudioControls() {
  if (!liveAudio || liveAudioQueueIndex < 0 || !liveAudio.src) return;
  if (!timeline || !playPauseIcon) return;
  const d = liveAudio.duration;
  const c = liveAudio.currentTime;
  if (isFinite(d) && d > 0) {
    if (durationTimeDisplay) paintTransportTimeDisplay(durationTimeDisplay, d);
    if (currentTimeDisplay) paintTransportTimeDisplay(currentTimeDisplay, c);
    timeline.min = 0;
    timeline.max = 100;
    timeline.value = (c / d) * 100;
    const overlay = document.getElementById("customControls");
    if (overlay) {
      overlay.style.display = "";
      overlay.style.visibility = "visible";
    }
  }
  playPauseIcon.innerHTML = liveAudio.paused
    ? `<path d="M8 5v14l11-7z"/>`
    : `<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>`;
}

function waitForMediaElementSource(mediaEl, timeoutMs = 750) {
  if (!mediaEl || mediaEl.src) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      mediaEl.removeEventListener("loadstart", finish);
      mediaEl.removeEventListener("loadedmetadata", finish);
      if (timer !== null) window.clearTimeout(timer);
      resolve();
    };
    mediaEl.addEventListener("loadstart", finish, { once: true });
    mediaEl.addEventListener("loadedmetadata", finish, { once: true });
    timer = window.setTimeout(finish, timeoutMs);
  });
}

function waitForMediaElementBuffer(
  mediaEl,
  targetSeconds = NETWORK_PREVIEW_PREROLL_BUFFER_SECONDS,
  timeoutMs = NETWORK_PREVIEW_PREROLL_TIMEOUT_MS,
) {
  if (!mediaEl || !Number.isFinite(targetSeconds) || targetSeconds <= 0) {
    return Promise.resolve();
  }
  if (mediaElementBufferedAhead(mediaEl) >= targetSeconds) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      mediaEl.removeEventListener("progress", check);
      mediaEl.removeEventListener("canplay", check);
      mediaEl.removeEventListener("canplaythrough", check);
      mediaEl.removeEventListener("timeupdate", check);
      mediaEl.removeEventListener("stalled", check);
      mediaEl.removeEventListener("waiting", check);
      if (timer !== null) window.clearTimeout(timer);
      resolve();
    };
    const check = () => {
      const remaining =
        Number.isFinite(mediaEl.duration) && mediaEl.duration > 0
          ? Math.max(0, mediaEl.duration - (mediaEl.currentTime || 0))
          : targetSeconds;
      const effectiveTarget = Math.min(targetSeconds, remaining || targetSeconds);
      if (mediaElementBufferedAhead(mediaEl) >= effectiveTarget) {
        finish();
      }
    };
    mediaEl.addEventListener("progress", check);
    mediaEl.addEventListener("canplay", check);
    mediaEl.addEventListener("canplaythrough", check);
    mediaEl.addEventListener("timeupdate", check);
    mediaEl.addEventListener("stalled", check);
    mediaEl.addEventListener("waiting", check);
    timer = window.setTimeout(finish, timeoutMs);
    check();
  });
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
    return getNetworkPreviewTransportState().muted
      ? 0
      : getNetworkPreviewTransportState().volume;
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

/** Slider level while a cue is loaded — stored cueVolume wins over live mirror. */
function getPreviewCueDisplayVolume() {
  if (previewCueIndex < 0 || previewCueIndex >= mediaQueue.length) {
    return null;
  }
  const item = mediaQueue[previewCueIndex];
  if (Number.isFinite(item?.cueVolume)) return item.cueVolume;
  if (pendingCueVolume !== null) return pendingCueVolume;
  return getLivePreviewDisplayVolume();
}

function beginLiveMediaWindowEpoch(playbackId) {
  if (
    !audiencePlaybackCoordinator.matchesActivePlayback({ playbackId }) &&
    !audiencePlaybackCoordinator.commitStagedPlayback(playbackId)
  ) {
    audiencePlaybackCoordinator.activatePlayback(playbackId);
  }
  setPlaybackState({ liveMediaWindowEpoch: liveMediaWindowEpoch + (1) });
  tracePlayback(
    "beginLiveMediaWindowEpoch",
    liveMediaWindowEpoch,
    "idx=" + currentQueueIndex,
    mediaFile,
  );
}

let masterPauseState = false;

function setMasterPauseState(value) {
  masterPauseState = value;
}

let gtkUpdateVolIcon = null;

function syncGtkSliderToCueState() {
  const slider = document.getElementById("gtkVolSlider");
  if (!slider) return;
  const cueVol = getPreviewCueDisplayVolume();
  const displayVol = cueVol !== null ? cueVol : getLivePreviewDisplayVolume();
  slider.value = Math.round(displayVol * 100);
  gtkUpdateVolIcon?.(slider.value);
}

function consumePendingCueVolume(playbackIndex) {
  const index =
    typeof playbackIndex === "number" ? playbackIndex : currentQueueIndex;
  const vol = resolveQueueItemPlaybackVolume(index) ?? 1;
  setPreviewState({ pendingCueVolume: null });
  setPreviewState({ cueVolumeDirty: false });

  if (video) video.volume = vol;
  syncGtkSliderToCueState();
}

function setGtkUpdateVolIcon(value) {
  gtkUpdateVolIcon = value;
}

export {
  beginLiveMediaWindowEpoch, beginPreviewForwardingSuppression, beginPreviewTransportLoad,
  beginProjectionPlaybackStartupSync, clearPreviewSeekForItem, commitActiveCueVolume,
  consumePendingCueVolume, disableNativeVideoControls, endPreviewForwardingSuppression,
  finishPreviewTransportLoad, finishProjectionPlaybackStartupSync, getLivePreviewDisplayVolume,
  getPreviewControlMediaElement, getPreviewCueDisplayVolume, gtkUpdateVolIcon, isCurrentPreviewLoad,
  isLivePreviewMirrorInternallyMuted, liveTakeTarget, masterPauseState, mediaElementBufferedAhead,
  nextPreviewLoadToken, pauseLivePreviewMirrorFromProjection, pauseMediaElementSuppressed,
  playLivePreviewMirrorSafely, playVideoSafely, presentationStartTimeForQueueItem,
  previewForwardingSuppressionDepth, previewLoadToken, previewMediaForQueueItem,
  previewShowsSameClipAsPath, previewTransportLoadIsPending, projectionPlaybackStartupPending,
  reconcileStalePlaybackSync, refreshLiveAudioControls, rememberPreviewSeek,
  resolveQueuePresentationVideo, restoreLivePreviewMirrorMuteState, seekMedia,
  seekMediaElementSuppressed, setActiveCueVolume, setDesiredProjectionPreviewPlayback,
  setGtkUpdateVolIcon, setLatestExplicitProjectionPauseState, setMasterPauseState,
  shouldSuppressMediaElementForwarding, shouldSuppressPreviewForwarding, suppressPreviewForwarding,
  syncGtkSliderToCueState, waitForCueVideoMetadata, waitForMediaElementBuffer,
};
