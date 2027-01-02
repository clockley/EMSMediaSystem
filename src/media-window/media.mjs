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

import "../shared/install-app-local-url-bridge.min.mjs";
import { appCssUrl } from "../shared/app-local-url.min.mjs";
import {
  boxFitsMeasurement,
  findLargestFittingFontSize,
} from "../shared/text-measure.mjs";
import {
  installEmsMediaCrossOriginPolicy,
  isEmsMediaEligiblePath,
  localPathFromFileUrl,
} from "../shared/ems-media-url.min.mjs";

import {
  mediaAssetUrl,
  normalizeSlideTransition,
  OPTIONS_SLIDE_TRANSITION,
  SLIDE_TRANSITION_FADE,
  SLIDE_TRANSITION_NONE,
} from "../shared/app-media-utils.mjs";
import { createAudienceTransitions } from "./audience-transitions.mjs";
import { attachCubicWaveShaper } from "../shared/audioFx.mjs";

let audienceTransitions = null;

const {
  ipcRenderer,
  argv,
  birth,
  timeRemaining,
  emsMediaUrlForPath,
} = window.electron;
const sendTimeRemainingTick =
  timeRemaining?.sendTick ||
  (() => false);
let disableContentTransitions = argv.includes("__disable-content-transitions=true");
/**
 * Local MP4/M4V/MOV clips are loaded through ems-media:// so the main process
 * can hide non-IDR "sync samples" that make Chromium fail seeks with a fatal
 * decode error. Those loads are cross-origin to this page, so the
 * policy marks them CORS (`crossorigin="anonymous"`) to keep Web Audio and
 * captureStream() working. Installed before any element gets a source.
 */
installEmsMediaCrossOriginPolicy(window);
const registeredProjectionMediaUrls = new Map();
let video = null;
/**
 * Live-stream player handles are hoisted to module scope so that slipstream
 * transitions can tear them down when switching away from a stream. Without
 * this, an hls.js / dash.js instance created in loadMedia would keep feeding
 * the shared <video> element after we slipstream to a different media type.
 */
import {
  applyOutputCommand,
  createCompositorState,
  outputAcknowledgement,
} from "../shared/output-compositor.min.mjs";
import { resolveAlertTokens } from "../shared/alert-tokens.min.mjs";
import { tickerDurationSeconds, tickerPhaseDelaySeconds } from "../shared/alert-motion.min.mjs";
import { createSerializedAsyncQueue } from "../shared/async-operation-ownership.min.mjs";
import { LocalVideoRelay } from "../shared/local-video-relay.min.mjs";
import { createProjectionTracker } from "../shared/song-projection.min.mjs";
import { stagePresentationFields } from "../shared/stage-native-presentation.min.mjs";
import { fitTextElementToBox, renderSongSectionHTML } from "../shared/native-slide-renderer.min.mjs";
let hlsInstance = null;
let dashPlayer = null;
let previewRtcPeer = null;
let previewRtcCapture = null;
let previewRtcSessionId = "";
let previewRtcStream = null;
let previewRtcPendingCandidates = [];
/** Object URL backing the active dash.js manifest, revoked when the player is torn down. */
let dashManifestObjectUrl = null;
let streamManagedCrossOrigin = false;
/** Guards one-time installation of the <video> playback event wiring. */
let videoPlaybackWiringInstalled = false;
/** Sent with playback-state-change so the control preview ignores source-swap churn. */
let playbackSyncPhase = "stable";
/**
 * Bumped on every assignment to the <video> element's source. Deferred work that
 * writes a playback position (notably the mirrored `timeGoto-message` seek)
 * captures this and bails when it no longer matches, so a position belonging to
 * the outgoing clip can never be applied to the clip that replaced it.
 */
let videoSourceGeneration = 0;
/** Tags the next paused playback-state-change as operator intent, not source churn. */
let explicitPauseSyncPending = false;
var img = null;
var mediaFile;
var loopFile = false;
var strtvl = 1;
var strtTm = 0;
var isText = false;
var liveStreamMode = false;
var seekableNetworkMode = false;
var isImg = false;
var isPptx = false;
var isLowerThirdOutput = false;
var pptxStartSlide = 0;
var pptxStartClicks = 0;
var hasPptxOpeningTriggers = false;
var pptxCurrentSlide = 0;
var autoPlay = false;
var seekOnly = false;
var logoHoldOnly = false;
var debugPlayback = false;
let audiencePlaybackId =
  argv.find((arg) => String(arg).startsWith("__audience-playback="))?.split("=")[1] || "";
const slipstreamActivationQueue = createSerializedAsyncQueue();
let slipstreamActivationGeneration = 0;
// Only the activation currently running in the queue can prepare output.
// Its identity stays separate from the playback visible to other windows.
let pendingSlipstream = null;
let pptxIpcHandlersInstalled = false;
let pptxMediaGeneration = 0;
let pptxMediaLoad = null;
let textIpcHandlersInstalled = false;
let ipcHandlersInstalled = false;
const PRESENTATION_START_BUFFER_SECONDS = 12;
const PRESENTATION_START_BUFFER_TIMEOUT_MS = 12000;
const MEDIA_METADATA_WAIT_TIMEOUT_MS = 4000;
/** How far the position may sit below a cue before it counts as lost, in seconds. */
const CUE_START_TOLERANCE_SECONDS = 0.25;
const STREAM_MIN_LOADING_STATUS_MS = 500;
const PREVIEW_RTC_CAPTURE_ATTEMPTS = 8;
const PREVIEW_RTC_CAPTURE_TRACK_WAIT_MS = 1200;
const PREVIEW_RTC_CAPTURE_RETRY_DELAY_MS = 250;
const SCRIPTURE_FONT_FAMILY = "'CMG Sans'";
const SCRIPTURE_BODY_FONT_SIZE = 66;
const SCRIPTURE_REFERENCE_FONT_SIZE = 38;
const SCRIPTURE_FONT_WEIGHT = 700;
const SCRIPTURE_LINE_HEIGHT = 1.32;
const SCRIPTURE_LOOK_FULLSCREEN = "fullscreen";
const SCRIPTURE_LOOK_LOWER_THIRD = "lower-third";
const SCRIPTURE_REFERENCE_LIGHT_COLOR = "rgba(255, 255, 255, 0.78)";
const SCRIPTURE_REFERENCE_DARK_COLOR = "rgba(24, 24, 28, 0.84)";
const SCRIPTURE_REFERENCE_LIGHT_SHADOW = "0 2px 14px rgba(0, 0, 0, 0.72)";
const SCRIPTURE_REFERENCE_DARK_SHADOW = "0 2px 12px rgba(255, 255, 255, 0.62)";
const SCRIPTURE_REFERENCE_LIGHT_BACKGROUND_LUMINANCE = 0.58;
const SCRIPTURE_MIN_BODY_FONT_SIZE = 38;
const SCRIPTURE_ABSOLUTE_MIN_BODY_FONT_SIZE = 20;
const SCRIPTURE_MIN_REFERENCE_FONT_SIZE = 20;
const SCRIPTURE_FIT_HEIGHT_RATIO = 0.86;
const TEXT_OUTPUT_HARD_MIN_FONT_SIZE = 8;
const SCRIPTURE_AUTOSIZE_NONE = "none";
const SCRIPTURE_AUTOSIZE_FIT = "fit";
const SCRIPTURE_AUTOSIZE_NORMALIZE = "normalize";
const SCRIPTURE_DEFAULT_AUTOSIZE_MODE = SCRIPTURE_AUTOSIZE_FIT;
const TEXT_BACKGROUND_VIDEO_LOAD_COMPENSATION_SEC = 0.15;
/** Live edge: true HLS-style live (no sync/duration UI); false for YouTube VOD in stream mode. */
var streamActsAsLiveEdge = false;
let i = argv.length - 1;

function applySlideTransition(el, transition) {
  if (!el) return;
  if (disableContentTransitions || audienceTransitions) {
    clearSlideTransition(el);
    return;
  }
  const normalized = normalizeSlideTransition(transition);
  if (normalized.effect === SLIDE_TRANSITION_NONE || normalized.durationMs <= 0) {
    return;
  }
  const classes = [
    "ems-slide-transition",
    "ems-slide-transition--fade",
    "ems-slide-transition--slide-left",
    "ems-slide-transition--slide-right",
    "ems-slide-transition--zoom",
  ];
  el.classList.remove(...classes);
  el.style.setProperty("--ems-slide-transition-duration", `${normalized.durationMs}ms`);
  const token = `${performance.now()}-${Math.random()}`;
  el.dataset.emsSlideTransitionToken = token;
  void el.offsetWidth;
  el.classList.add("ems-slide-transition", `ems-slide-transition--${normalized.effect}`);
  window.setTimeout(() => {
    if (el.dataset.emsSlideTransitionToken !== token) return;
    el.classList.remove(...classes);
    el.style.removeProperty("--ems-slide-transition-duration");
    delete el.dataset.emsSlideTransitionToken;
  }, normalized.durationMs + 80);
}

function clearSlideTransition(el) {
  if (!el) return;
  el.classList.remove(
    "ems-slide-transition",
    "ems-slide-transition--fade",
    "ems-slide-transition--slide-left",
    "ems-slide-transition--slide-right",
    "ems-slide-transition--zoom",
  );
  el.style.removeProperty("--ems-slide-transition-duration");
  delete el.dataset.emsSlideTransitionToken;
}

function applyTextPresentationTransition(
  textCanvas,
  textContent,
  transition,
  lowerThirdOutput,
  contentChanged = true,
) {
  // Never animate the full lower-third canvas: opacity-based transitions on
  // that element expose the BrowserWindow's black backing surface for their
  // first frame, which produces a destructive black flash for chroma-key
  // users. Keep the key color continuously opaque and animate only the
  // foreground text/plate.
  // Live style edits must update in place. Restarting an opacity transition
  // for a color/font/layout-only message makes both text outputs visibly
  // blink. Lower thirds keep their key and foreground continuously opaque;
  // full-screen text transitions only when the presented content changes.
  if (lowerThirdOutput || !contentChanged) {
    clearSlideTransition(lowerThirdOutput ? textContent : textCanvas);
    return;
  }
  applySlideTransition(textCanvas, transition);
}

function setLoopEnabled(enabled) {
  loopFile = !!enabled;
  if (video) {
    video.loop = loopFile;
  }
  tracePlayback("setLoopEnabled", loopFile, "file=" + mediaFile);
  return loopFile;
}

/**
 * Show or hide the projection surface.
 *
 * `#bigPlayer` is not the only <video> in this document: `#liveBackgroundVideo`
 * precedes it in `#liveBackgroundLayer` and the output hold overlay has its own.
 * `document.querySelector("video")` therefore resolves to a background layer,
 * not the audience surface, so visibility changes must always go through the
 * resolved `#bigPlayer` element. Both the `hidden` attribute and the inline
 * display are cleared when showing, because the two are set from different
 * paths and an inline `display: none` silently outlives `hidden = false`.
 */
function setProjectionVideoVisible(visible) {
  const el = video ?? document.getElementById("bigPlayer");
  if (!el) return;
  if (visible) {
    el.hidden = false;
    el.style.display = "block";
  } else {
    el.style.display = "none";
  }
}

/**
 * URL the projection <video> should load for `source`. Native paths of local
 * MP4/M4V/MOV clips map to ems-media:// (see shared/ems-media-url.mjs); every
 * other value (URLs, other containers, or no registry bridge) is used as before.
 */
function projectionVideoUrl(source) {
  const localPath = /^file:\/\//i.test(source) ? localPathFromFileUrl(source) : source;
  if (typeof emsMediaUrlForPath === "function" && isEmsMediaEligiblePath(localPath)) {
    let registered = registeredProjectionMediaUrls.get(localPath);
    if (!registered) {
      registered = emsMediaUrlForPath(localPath);
      if (registered) registeredProjectionMediaUrls.set(localPath, registered);
    }
    return registered || source;
  }
  return source;
}

// Startup arguments and slipstream normally include the URL already. On a
// cold miss keep the renderer responsive while main registers the clip.
async function prepareProjectionVideoSource(source) {
  const localPath = /^file:\/\//i.test(source) ? localPathFromFileUrl(source) : source;
  if (emsMediaUrlForPath && isEmsMediaEligiblePath(localPath) && projectionVideoUrl(source) === source) {
    const isCurrent = currentVideoSourceOwner();
    const pairs = await ipcRenderer.invoke("ems-media-register-paths", [localPath]);
    if (!isCurrent()) return null;
    const registered = pairs.find(([candidate]) => candidate === localPath)?.[1];
    if (registered) registeredProjectionMediaUrls.set(localPath, registered);
  }
  setProjectionVideoSource(source);
  return currentVideoSourceOwner();
}

/**
 * Point the projection <video> at `url`, or detach it entirely when `url` is
 * empty. Routing every source change through here keeps `videoSourceGeneration`
 * accurate, which is what stops a deferred seek for the previous clip from
 * landing on the new one.
 */
function setProjectionVideoSource(url) {
  videoSourceGeneration += 1;
  projectionVideoSource = typeof url === "string" ? url : "";
  if (!video) return;
  if (typeof url === "string" && url.length > 0) {
    // Per HTML5 spec, assigning to .src aborts the current load and resets the
    // media element. Don't call removeAttribute("src") + load() first — that
    // briefly puts the element in NETWORK_EMPTY and races the new src assignment.
    video.src = projectionVideoUrl(url);
    publishStageLocalMedia("video", video.src);
    return;
  }
  video.removeAttribute("src");
  video.load();
}

/** Source last handed to {@link setProjectionVideoSource} (before URL mapping). */
let projectionVideoSource = "";
// The stage double-loads visual media, just like the control preview. Never
// publish audio URLs or renderer-owned blob URLs to another window.
function publishStageLocalMedia(kind, url = "", slideIndex = 0, presentation = null) {
  if (isLowerThirdOutput) return;
  if (pendingSlipstream) {
    // Navigation can replace the initial slide before the deck is ready.
    pendingSlipstream.stageMedia = [kind, url, slideIndex, presentation];
    return;
  }
  ipcRenderer.send("stage-local-media", {
    kind, url, slideIndex,
    playbackId: audiencePlaybackId,
    audienceSessionId,
    sourceGeneration: videoSourceGeneration,
    ...(presentation ? { presentation: stagePresentationFields(presentation) } : {}),
  });
}
/** Whether the operator last asked the projection clip to play (vs. pause). */
let projectionPlaybackRequested = false;
/** Source generation created by the last decode recovery; it gets no second try. */
let decodeRecoveryGeneration = -1;

/**
 * Recover once from a fatal MEDIA_ERR_DECODE on a local clip by reloading the
 * same source and restoring its position and play state.
 *
 * ems-media already removes the known trigger (seeking to a non-IDR "sync
 * sample"); this is a bounded safety net for anything it cannot repair. The
 * reload itself is never retried, so a clip that keeps failing reports its
 * error instead of looping. Returns true when a recovery was started.
 */
function recoverProjectionDecodeError() {
  if (!video || liveStreamMode || isImg || isPptx || isText) return false;
  if (video.error?.code !== 3) return false; // MediaError.MEDIA_ERR_DECODE
  const source = projectionVideoSource;
  if (!source || /^(?:https?|blob|rtsp|rtmp|data):/i.test(source)) return false;
  if (decodeRecoveryGeneration === videoSourceGeneration) return false;

  const resumeAt = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const resumePlaying = projectionPlaybackRequested;
  const pauseRevision = explicitPauseRevision;
  console.warn(
    `Projection decode error at ${resumeAt.toFixed(2)}s; reloading ${source} once.`,
    video.error?.message || "",
  );
  tracePlayback("decode-recovery", "file=" + source, "t=" + resumeAt, "playing=" + resumePlaying);
  beginPlaybackStateStabilizing();
  setProjectionVideoSource(source);
  const generation = videoSourceGeneration;
  decodeRecoveryGeneration = generation;
  // The end-of-media handler is bound to a source generation; rebind it so the
  // reloaded clip can still advance the schedule when it finishes.
  bindProjectionVideoEndHandler();
  applyVideoStartTime(video, resumeAt)
    .then(async () => {
      if (generation !== videoSourceGeneration || !resumePlaying ||
          pauseRevision !== explicitPauseRevision || !projectionPlaybackRequested) return;
      await video.play();
      if (generation === videoSourceGeneration && pauseRevision !== explicitPauseRevision &&
          !projectionPlaybackRequested) video.pause();
    })
    .catch((error) => {
      if (generation !== videoSourceGeneration || pauseRevision !== explicitPauseRevision) return;
      reportProjectionError("Projection media recovery failed", error);
    })
    .finally(() => {
      if (generation !== videoSourceGeneration) return;
      markPlaybackStateStable();
      playbackStateUpdate();
    });
  return true;
}

function beginPlaybackStateStabilizing() {
  playbackSyncPhase = "stabilizing";
}

function markPlaybackStateStable() {
  playbackSyncPhase = "stable";
}

let explicitPauseRevision = 0;
// An operator seek supersedes the cue even if metadata or playback is still pending.
let explicitSeekRevision = 0;

function markNextPauseSyncExplicit() {
  explicitPauseRevision++;
  explicitPauseSyncPending = true;
}

function consumePauseSyncIntent() {
  if (!video?.paused) return undefined;
  const intent = explicitPauseSyncPending ? "explicit" : "implicit";
  explicitPauseSyncPending = false;
  return intent;
}

function waitForDomReady() {
  if (
    document.readyState === "interactive" ||
    document.readyState === "complete"
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    document.addEventListener("DOMContentLoaded", resolve, { once: true });
  });
}

function reportProjectionError(context, error, options = {}) {
  const detail =
    error?.stack ||
    error?.message ||
    (typeof error === "string" ? error : JSON.stringify(error));
  const message = `${context}: ${detail}`;
  console.error(message, error);
  if (liveStreamMode && options.showStreamOverlay !== false) {
    showStreamError("Stream unavailable", "The live stream could not be loaded.");
  }
  try {
    ipcRenderer.send("media-window-error", message);
  } catch {
    /* Main process may already be gone during shutdown. */
  }
}

function showStreamStatus(state, title, detail = "") {
  streamStatusRevision += 1;
  const overlay = document.getElementById("streamStatusOverlay");
  if (!overlay) return;
  overlay.dataset.state = state;
  overlay.setAttribute("role", state === "error" ? "alert" : "status");
  overlay.setAttribute("aria-live", state === "error" ? "assertive" : "polite");
  overlay.hidden = false;
  const titleEl = document.getElementById("streamStatusTitle");
  const detailEl = document.getElementById("streamStatusDetail");
  if (titleEl) titleEl.textContent = title || "";
  if (detailEl) detailEl.textContent = detail || "";
  streamStatusState = state;
  if (state === "loading") {
    streamStatusShownAt = Date.now();
  }
}

function hideStreamStatus() {
  streamStatusRevision += 1;
  const overlay = document.getElementById("streamStatusOverlay");
  if (!overlay) return;
  overlay.hidden = true;
  overlay.dataset.state = "";
  streamStatusState = "";
}

function showStreamError(title, detail = "") {
  const elapsed = Date.now() - streamStatusShownAt;
  if (
    streamStatusState === "loading" &&
    elapsed < STREAM_MIN_LOADING_STATUS_MS
  ) {
    const revision = streamStatusRevision;
    window.setTimeout(
      () => {
        if (revision === streamStatusRevision) showStreamError(title, detail);
      },
      STREAM_MIN_LOADING_STATUS_MS - elapsed,
    );
    return;
  }
  showStreamStatus("error", title, detail);
}

function showStreamLoading(detail = "Connecting to live stream") {
  if (liveStreamMode) {
    showStreamStatus("loading", "Loading stream", detail);
  }
}

/**
 * Tracks the media-element listeners installed for the current live stream so
 * they can be removed before a new stream attaches. Without this, every
 * slipstream into a stream would stack another set of buffering/ready
 * listeners on the persistent <video> element.
 */
let liveStreamStatusListeners = null;
let streamStatusState = "";
let streamStatusShownAt = 0;
let streamStatusRevision = 0;

function clearLiveStreamStatusHandlers() {
  streamStatusRevision += 1;
  if (!liveStreamStatusListeners) return;
  const { mediaEl, entries } = liveStreamStatusListeners;
  for (const [type, handler, options] of entries) {
    mediaEl.removeEventListener(type, handler, options);
  }
  liveStreamStatusListeners = null;
}

function installLiveStreamStatusHandlers(mediaEl, hls = null) {
  if (!liveStreamMode || !mediaEl) return;
  // Drop any listeners left over from a previous stream before re-attaching.
  clearLiveStreamStatusHandlers();
  const showBuffering = () => {
    if (
      !mediaEl.error &&
      mediaEl.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
    ) {
      showStreamLoading("Buffering live stream");
    }
  };
  const hideReady = () => hideStreamStatus();
  const showLoadingOnce = () => showStreamLoading();

  mediaEl.addEventListener("loadstart", showLoadingOnce, { once: true });
  mediaEl.addEventListener("waiting", showBuffering);
  mediaEl.addEventListener("stalled", showBuffering);
  mediaEl.addEventListener("canplay", hideReady);
  mediaEl.addEventListener("playing", hideReady);
  liveStreamStatusListeners = {
    mediaEl,
    entries: [
      ["loadstart", showLoadingOnce, { once: true }],
      ["waiting", showBuffering, undefined],
      ["stalled", showBuffering, undefined],
      ["canplay", hideReady, undefined],
      ["playing", hideReady, undefined],
    ],
  };

  const hlsEvents = hls?.constructor?.Events;
  if (hlsEvents?.MANIFEST_PARSED) {
    hls.on(hlsEvents.MANIFEST_PARSED, () =>
      showStreamLoading("Buffering live stream"),
    );
  }
  if (hlsEvents?.ERROR) {
    hls.on(hlsEvents.ERROR, (_event, data) => {
      if (data?.fatal) {
        reportProjectionError(
          "Live stream playback failed",
          data?.details || data?.reason || data?.type || "HLS error",
        );
      }
    });
  }
}

do {
  if (argv[i].startsWith("__mediaf")) {
    mediaFile = decodeURIComponent(argv[i].substring(16));
  } else if (argv[i] === "__isImg") {
    isImg = true;
  } else if (argv[i] === "__isPptx") {
    isPptx = true;
  } else if (argv[i] === "__pptxTriggers") {
    hasPptxOpeningTriggers = true;
  } else if (argv[i].startsWith("__pptxClicks=")) {
    pptxStartClicks = Number(argv[i].slice("__pptxClicks=".length));
  } else if (argv[i].startsWith("__pptxSlide=")) {
    pptxStartSlide = parseInt(argv[i].substring(12), 10) || 0;
  } else if (argv[i] === "__live-stream=true") {
    liveStreamMode = true;
  } else if (argv[i] === "__seekable-network=true") {
    seekableNetworkMode = true;
  } else if (argv[i].startsWith("__start-t")) {
    strtTm = parseFloat(argv[i].substring(13));
  } else if (argv[i].startsWith("__start-v")) {
    strtvl = parseFloat(argv[i].substring(12));
  } else if (argv[i] === "__media-loop=true") {
    loopFile = true;
  } else if (argv[i] === "__autoplay=true") {
    autoPlay = true;
  } else if (argv[i] === "__seek-only") {
    seekOnly = true;
  } else if (argv[i] === "__isText") {
    isText = true;
  } else if (argv[i] === "__lowerThirdOutput") {
    isLowerThirdOutput = true;
  } else if (argv[i] === "__logoHoldOnly=true") {
    logoHoldOnly = true;
  } else if (argv[i] === "__debug-playback") {
    debugPlayback = true;
  }
  --i;
} while (argv[i][0] !== "-");

/**
 * Forward a timestamped projection-side trace to the main-process terminal so
 * the queue advance / loop / preview-sync race can be diagnosed on slower
 * machines (the projection window has no devtools). Enabled only when the
 * control window was launched with playback tracing on.
 */
function tracePlayback(...parts) {
  if (!debugPlayback) return;
  try {
    ipcRenderer.send(
      "playback-trace",
      "[media +" +
        Math.round(performance.now()) +
        "ms] " +
        parts
          .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
          .join(" "),
    );
  } catch {}
}

/**
 * Wait briefly for metadata so we can clamp the requested seek to the clip.
 *
 * Swapping the source aborts the outgoing clip's load, which can deliver a late
 * `error` belonging to the clip we just left. Treating that as fatal rejected
 * the incoming clip's `applyVideoStartTime`, so its cue seek was skipped and it
 * started from the top. Errors are therefore only honoured for the source being
 * waited on. A timeout still lets the caller set a pending start position
 * before play() and reapply it when metadata arrives.
 */
function waitForMediaMetadata(mediaEl) {
  if (!mediaEl) {
    return Promise.reject(new Error("Missing media element"));
  }
  if (mediaEl.readyState >= HTMLMediaElement.HAVE_METADATA) {
    return Promise.resolve();
  }
  const generation = videoSourceGeneration;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      mediaEl.removeEventListener("loadedmetadata", finishWait);
      mediaEl.removeEventListener("error", onError);
      if (timer !== null) window.clearTimeout(timer);
    };
    const finishWait = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      // Not `once`: a stale error must not consume the listener that the
      // current source still needs.
      if (settled || generation !== videoSourceGeneration) return;
      settled = true;
      cleanup();
      reject(mediaEl.error ?? new Error("Failed to load media metadata"));
    };
    timer = window.setTimeout(finishWait, MEDIA_METADATA_WAIT_TIMEOUT_MS);
    mediaEl.addEventListener("loadedmetadata", finishWait);
    mediaEl.addEventListener("error", onError);
  });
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

function waitForMediaStartBuffer(
  mediaEl,
  targetSeconds = PRESENTATION_START_BUFFER_SECONDS,
  timeoutMs = PRESENTATION_START_BUFFER_TIMEOUT_MS,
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
      mediaEl.removeEventListener("loadeddata", check);
      mediaEl.removeEventListener("canplay", check);
      mediaEl.removeEventListener("canplaythrough", check);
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
    mediaEl.addEventListener("loadeddata", check);
    mediaEl.addEventListener("canplay", check);
    mediaEl.addEventListener("canplaythrough", check);
    mediaEl.addEventListener("stalled", check);
    mediaEl.addEventListener("waiting", check);
    timer = window.setTimeout(finish, timeoutMs);
    check();
  });
}

function currentVideoSourceOwner() {
  const source = videoSourceGeneration;
  const activation = slipstreamActivationGeneration;
  return () => source === videoSourceGeneration && activation === slipstreamActivationGeneration;
}

async function playVideoWithStartupBuffer(errorContext = "Video playback did not start", isCurrent = currentVideoSourceOwner(), pauseRevision = explicitPauseRevision) {
  // Local media can begin decoding directly from disk. Waiting for an
  // arbitrary buffered range only delays its first painted frame, especially
  // on Windows. Keep the anti-stall runway exclusively for network streams.
  if (liveStreamMode) {
    await waitForMediaStartBuffer(video);
  }
  if (!isCurrent() || pauseRevision !== explicitPauseRevision) return null;
  try {
    await video.play();
    return true;
  } catch (error) {
    if (!isCurrent() || pauseRevision !== explicitPauseRevision) return null;
    if (typeof errorContext === "string" && errorContext.length > 0) {
      reportProjectionError(errorContext, error);
    }
    markPlaybackStateStable();
    playbackStateUpdate();
    return false;
  }
}

function cueStartTimeWithinDuration(mediaEl, requestedStartTime) {
  let safeTime = requestedStartTime;
  if (Number.isFinite(mediaEl.duration) && mediaEl.duration > 0) {
    safeTime = Math.min(requestedStartTime, Math.max(0, mediaEl.duration - 0.15));
  }
  return safeTime < 0 ? 0 : safeTime;
}

/**
 * Keep the cue position asserted until playback starts or the operator seeks.
 *
 * A single write on `loadedmetadata` is not enough: the element can still be
 * re-running its load, and Chromium resets the playback position to zero each
 * time it does. Re-asserting on the events that precede playback means the first
 * frame the audience sees is the cued one. The generation check retires the
 * guard the moment a newer source takes over the element.
 */
function holdVideoStartTime(mediaEl, requestedStartTime, generation, seekRevision) {
  const events = ["loadedmetadata", "loadeddata", "canplay"];
  const reassert = () => {
    if (generation !== videoSourceGeneration || seekRevision !== explicitSeekRevision) {
      stop();
      return;
    }
    const target = cueStartTimeWithinDuration(mediaEl, requestedStartTime);
    if (target > 0 && (mediaEl.currentTime === 0 || mediaEl.currentTime < target - CUE_START_TOLERANCE_SECONDS)) {
      mediaEl.currentTime = target;
    }
  };
  const stop = () => {
    events.forEach((name) => mediaEl.removeEventListener(name, reassert));
    mediaEl.removeEventListener("playing", finish);
    mediaEl.removeEventListener("emptied", stop);
  };
  const finish = () => {
    reassert();
    stop();
  };
  events.forEach((name) => mediaEl.addEventListener(name, reassert));
  mediaEl.addEventListener("playing", finish, { once: true });
  // Every source swap re-runs the load algorithm and fires `emptied`, so this is
  // the one event guaranteed to retire a guard whose clip never played.
  mediaEl.addEventListener("emptied", stop);
}

async function applyVideoStartTime(mediaEl, requestedStartTime) {
  if (!mediaEl || !Number.isFinite(requestedStartTime) || requestedStartTime <= 0) {
    return;
  }
  const generation = videoSourceGeneration;
  const seekRevision = explicitSeekRevision;
  await waitForMediaMetadata(mediaEl);
  if (generation !== videoSourceGeneration || seekRevision !== explicitSeekRevision) return;
  mediaEl.currentTime = cueStartTimeWithinDuration(mediaEl, requestedStartTime);
  holdVideoStartTime(mediaEl, requestedStartTime, generation, seekRevision);
}

async function effectiveWindowStartTime() {
  if (!Number.isFinite(strtTm) || strtTm <= 0) return 0;
  if (seekOnly) return strtTm;
  const ts = await ipcRenderer.invoke("get-system-time");
  return (
    strtTm +
    (Number.isFinite(birth) ? ts.systemTime - birth : 0) +
    (Date.now() - ts.ipcTimestamp) * 0.001
  );
}

/**
 * hls.js tuning for network streams (YouTube live HLS, generic m3u8) in the
 * projection window. Favor a deeper buffer before playback over starting on
 * the live edge.
 */
const HLS_PRESENTATION_CONFIG = {
  maxBufferLength: 60,
  maxMaxBufferLength: 360,
  maxBufferSize: 160 * 1000 * 1000,
  startFragPrefetch: true,
  highBufferWatchdogPeriod: 1,
  /** Live only: stay about 60s behind live for a larger stability cushion. */
  liveSyncDuration: 60,
  /** Prefer filling the standard buffer over LL-HLS “stay on the edge” behaviour */
  lowLatencyMode: false,
  /** Quality: never cap quality to player render size — projection is fullscreen. */
  capLevelToPlayerSize: false,
  /** Let hls.js measure bandwidth instead of assuming top-quality capacity. */
  testBandwidth: true,
  /** Conservative startup estimate; ABR can still ramp up after playback begins. */
  abrEwmaDefaultEstimate: 5_000_000,
  /** Start in ABR mode instead of pinning the first fragment to the highest level. */
  startLevel: -1,
};

async function createStreamingHls() {
  const { default: Hls } = await import(
    "../../../node_modules/hls.js/dist/hls.mjs"
  );
  return new Hls(HLS_PRESENTATION_CONFIG);
}

/** dash.js tuning for YouTube DASH (and similar): higher buffer targets before switching down */
function configureDashAggressiveBuffer(player) {
  player.updateSettings({
    streaming: {
      buffer: {
        bufferTimeDefault: 45,
        bufferTimeAtTopQuality: 35,
        bufferTimeAtTopQualityLongForm: 90,
        initialBufferLevel: 15,
        bufferToKeep: 40,
      },
      scheduling: {
        scheduleWhilePaused: true,
      },
    },
  });
}

function isDubbedOrDescriptiveLabel(label) {
  if (typeof label !== "string" || label.length === 0) return false;
  return /(dub(?:bed)?|translated|translation|voice.?over|describ|narrat)/i.test(
    label,
  );
}

function scoreAudioTrack(track, index) {
  const label = [
    track?.name,
    track?.label,
    track?.lang,
    track?.language,
    track?.id,
    Array.isArray(track?.roles) ? track.roles.join(" ") : "",
  ]
    .filter((value) => typeof value === "string" && value.length > 0)
    .join(" ");
  let score = 0;
  if (track?.default === true || track?.audio_is_default === true) score += 200;
  if (/\boriginal\b/i.test(label)) score += 120;
  if (/\b(main|primary|default)\b/i.test(label)) score += 60;
  if (isDubbedOrDescriptiveLabel(label)) score -= 300;
  score -= index * 0.01;
  return score;
}

function pickPreferredTrackIndex(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return -1;
  let bestIndex = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < tracks.length; i += 1) {
    const score = scoreAudioTrack(tracks[i], i);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  return bestIndex;
}

function selectPreferredNativeAudioTrack(videoEl) {
  const tracks = videoEl?.audioTracks;
  if (!tracks || typeof tracks.length !== "number" || tracks.length === 0) return;
  const list = [];
  for (let i = 0; i < tracks.length; i += 1) {
    list.push(tracks[i]);
  }
  const preferredIndex = pickPreferredTrackIndex(list);
  if (preferredIndex < 0) return;
  for (let i = 0; i < tracks.length; i += 1) {
    tracks[i].enabled = i === preferredIndex;
  }
}

function selectPreferredHlsAudioTrack(hls) {
  const trackList = hls?.audioTracks;
  if (!Array.isArray(trackList) || trackList.length === 0) return;
  const idx = pickPreferredTrackIndex(trackList);
  if (idx >= 0 && hls.audioTrack !== idx) {
    hls.audioTrack = idx;
  }
}

function ensurePreferredDashAudioTrack(player, maxAttempts = 25) {
  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    try {
      const tracks = player.getTracksFor("audio");
      if (Array.isArray(tracks) && tracks.length > 0) {
        const idx = pickPreferredTrackIndex(tracks);
        if (idx >= 0 && tracks[idx]) {
          player.setCurrentTrack(tracks[idx]);
        }
        clearInterval(timer);
        return;
      }
    } catch {
      // Ignore transient startup errors while dash.js enumerates tracks.
    }
    if (attempts >= maxAttempts) {
      clearInterval(timer);
    }
  }, 200);
}

/**
 * Resolve which kind of content a slipstream payload describes. Every supported
 * content type is represented here so the transition logic can be expressed as
 * a single any-to-any state machine instead of a chain of pairwise special
 * cases.
 */
const SLIPSTREAM_TARGET_TEXT = "text";
const SLIPSTREAM_TARGET_PPTX = "pptx";
const SLIPSTREAM_TARGET_IMAGE = "image";
const SLIPSTREAM_TARGET_VIDEO = "video";

function projectionTargetPlaybackId() {
  return pendingSlipstream?.playbackId ?? audiencePlaybackId;
}

function resolveSlipstreamTargetType(data) {
  if (data?.isText) return SLIPSTREAM_TARGET_TEXT;
  if (data?.isPptx) return SLIPSTREAM_TARGET_PPTX;
  if (data?.isImg) return SLIPSTREAM_TARGET_IMAGE;
  return SLIPSTREAM_TARGET_VIDEO;
}

/** Destroy any live-stream player attached to the shared <video> element. */
function teardownStreamingPlayers() {
  clearLiveStreamStatusHandlers();
  if (hlsInstance) {
    try {
      hlsInstance.destroy();
    } catch {}
    hlsInstance = null;
  }
  if (dashPlayer) {
    try {
      dashPlayer.reset();
    } catch {}
    try {
      dashPlayer.destroy?.();
    } catch {}
    dashPlayer = null;
  }
  if (dashManifestObjectUrl) {
    try {
      URL.revokeObjectURL(dashManifestObjectUrl);
    } catch {}
    dashManifestObjectUrl = null;
  }
  if (streamManagedCrossOrigin && video) {
    video.removeAttribute("crossorigin");
    streamManagedCrossOrigin = false;
  }
}

/** Stop the <video> element and fully detach its current source. */
function teardownVideoElement() {
  globalThis._emsStopRemainingTime?.();
  teardownStreamingPlayers();
  try {
    video?.pause();
  } catch {
    /* element may already be paused-at-end */
  }
  setProjectionVideoSource("");
  setProjectionVideoVisible(false);
}

function teardownImageElement() {
  if (!img) return;
  img.style.display = "none";
  img.removeAttribute("src");
}

const projectionTracker = createProjectionTracker((projection) => {
  ipcRenderer.send("song-projected", { audienceSessionId, projection });
});

function observeProjectedSong(message, replay = false) {
  if (isLowerThirdOutput) return;
  if (pendingSlipstream) {
    pendingSlipstream.observeSong = () => observeProjectedSong(message, replay);
    return;
  }
  const visible = outputHoldState.mode === OUTPUT_HOLD_NONE &&
    !audienceCompositorState.layers.clearText?.active &&
    !outputBackgroundOnly &&
    Boolean(document.getElementById("textContent")?.textContent.trim());
  projectionTracker.update(message?.projectionSong, { visible, replay, playbackId: audiencePlaybackId });
}

function teardownTextPresentation() {
  projectionTracker.update(null);
  textPresentationState.lastMessage = null;
  textPresentationState.signature = "";
  textPresentationState.contentSignature = "";
  const textCanvas = document.getElementById("textCanvas");
  if (textCanvas) {
    textCanvas.style.display = "none";
    textCanvas.style.backgroundImage = "";
    textCanvas.style.backgroundSize = "";
    textCanvas.style.backgroundPosition = "";
  }
  const backgroundSurface = document.getElementById("textBackgroundSurface");
  if (backgroundSurface) {
    backgroundSurface.hidden = true;
    backgroundSurface.style.backgroundColor = "";
    backgroundSurface.style.backgroundImage = "";
  }
  const backgroundVideo = document.getElementById("textBackgroundVideo");
  if (backgroundVideo) {
    resetTextBackgroundVideo(backgroundVideo);
  }
}

function syncPptxLiveTextClear() {
  const load = pptxMediaLoad;
  const viewer = load?.viewer;
  if (!viewer || typeof viewer.setTextCleared !== "function") return;
  const cleared = audienceCompositorState.layers.clearText?.active === true;
  if (viewer.setTextCleared(cleared) && load.ready) audienceTransitions?.invalidate?.();
}

function ownsPptxMediaLoad(load) {
  return Boolean(load) &&
    pptxMediaLoad === load &&
    load.generation === pptxMediaGeneration &&
    load.activationGeneration === slipstreamActivationGeneration &&
    load.sourceGeneration === videoSourceGeneration &&
    load.file === mediaFile &&
    load.playbackId === projectionTargetPlaybackId() &&
    isPptx &&
    document.getElementById("pptxCanvas") === load.canvas &&
    load.host.parentNode === load.canvas &&
    window._pptxMediaViewer === (load.ready ? load.viewer : null);
}

function disposePptxMediaLoad(load) {
  if (!load) return;
  // Detach before destroy: even a renderer that finishes after cancellation
  // can now only paint into its own obsolete host, never the replacement.
  load.releaseOpeningTriggers?.();
  load.host.remove();
  audienceTransitions?.releasePptxHost(load.host);
  load.upcomingPictures = null;
  try {
    load.viewer?.destroy();
  } catch {}
}

function teardownPptxViewer() {
  pptxMediaGeneration += 1;
  const load = pptxMediaLoad;
  if (load) audienceTransitions?.discardDirectPptx?.();
  pptxMediaLoad = null;
  const viewer = window._pptxMediaViewer;
  window._pptxMediaViewer = null;
  const pptxCanvas = document.getElementById("pptxCanvas");
  if (pptxCanvas) pptxCanvas.style.display = "none";
  disposePptxMediaLoad(load);
  if (viewer && viewer !== load?.viewer) {
    try {
      viewer.destroy();
    } catch {}
  }
}

/** Release every content-only resource while leaving compositor overlays live. */
function teardownAudienceContent() {
  closePreviewRtcPeer();
  teardownTextPresentation();
  teardownPptxViewer();
  teardownImageElement();
  teardownVideoElement();
  streamActsAsLiveEdge = false;
  liveStreamMode = false;
}

function activateTextTarget(data, takingItem = false) {
  installTextHandlers();
  const textCanvas = document.getElementById("textCanvas");
  if (textCanvas) textCanvas.style.display = "flex";
  if (data.textPayload) {
    applyTextMessage(data.textPayload, takingItem);
    observeProjectedSong(data.textPayload);
  } else {
    publishStageLocalMedia("text");
    scheduleStableTextPresentationRefit();
  }
}

async function activatePptxTarget(data) {
  return loadPptxInMediaWindow(data.pptxStartSlide || 0, data.transition, data.pptxStartClicks, data.pptxTriggers);
}

async function loadPptxInMediaWindow(index = 0, transition = null, clicks = 0, triggers = []) {
  const pptxCanvas = document.getElementById("pptxCanvas");
  if (!isPptx || !pptxCanvas) {
    teardownPptxViewer();
    return false;
  }
  installPptxIpcHandlers();
  const host = document.createElement("div");
  Object.assign(host.style, {
    width: "100%", height: "100%", display: "flex",
    alignItems: "center", justifyContent: "center", overflow: "hidden",
  });
  host.style.visibility = "hidden";
  // Transfer directly between connected hosts. If import or activation is
  // cancelled, removing the incoming host also releases its unclaimed frame.
  pptxCanvas.append(host);
  let replacementFrame;
  if (pptxMediaLoad?.ready) {
    try { replacementFrame = pptxMediaLoad.viewer.prepareReplacementFrame(host); }
    catch (error) { console.warn("Could not reuse the PowerPoint playback frame", error); }
  }
  teardownPptxViewer();
  pptxCanvas.style.display = "flex";
  const load = {
    generation: pptxMediaGeneration,
    activationGeneration: slipstreamActivationGeneration,
    sourceGeneration: videoSourceGeneration,
    file: mediaFile,
    playbackId: projectionTargetPlaybackId(),
    canvas: pptxCanvas, host, viewer: null, ready: false,
    queue: createSerializedAsyncQueue(),
    slideRevision: 0, slideIndex: index, clicks, triggers, transition,
  };
  // Navigation and teardown can both supersede the startup IPC reply.
  const supersededTriggers = Promise.withResolvers();
  load.releaseOpeningTriggers = supersededTriggers.resolve;
  const openingTriggers = Promise.race([triggers, supersededTriggers.promise]);
  pptxMediaLoad = load;
  try {
    const openViewer = async () => {
      const { PptxPlayback } = await import("../shared/pptx-playback.mjs");
      if (!ownsPptxMediaLoad(load)) return;
      const openingFrame = replacementFrame ?? document.getElementById("openingPptxFrame");
      openingFrame?.removeAttribute("id");
      load.viewer = new PptxPlayback(host, openingFrame, {
        audience: true,
        onPreparePictures(urls) {
          if (!ownsPptxMediaLoad(load)) return;
          if (audienceTransitions) {
            load.upcomingPictures = null;
            audienceTransitions.preparePptxPictures(host, urls);
          } else if (window._emsAudienceTransitionsInit) {
            load.upcomingPictures = urls;
          }
        },
      });
      load.viewer.setBackgroundOnly(outputBackgroundOnly === true);
      syncPptxLiveTextClear();
      await load.viewer.open(ipcRenderer.invoke("powerpoint-url", load.file), load.slideIndex);
    };
    // The host stays hidden until both the deck and the compositor are ready.
    const [, , initialTriggers] = await Promise.all([openViewer(), window._emsAudienceTransitionsInit, openingTriggers]);
    load.releaseOpeningTriggers = null;
    if (!load.slideRevision) load.triggers = initialTriggers;
    if (!ownsPptxMediaLoad(load)) return false;
    if (load.upcomingPictures) {
      audienceTransitions?.preparePptxPictures(host, load.upcomingPictures);
      load.upcomingPictures = null;
    }
    window._pptxMediaViewer = load.viewer;
    load.ready = true;
    // Navigation received during import/read/open supersedes the start slide.
    let render = showPptxSlideInMediaWindow(load.slideIndex, load.transition, load.clicks, false, load.triggers);
    // A click may supersede the first render while it waits for a slide.
    // Bootstrap must follow the replacement through its visible commit.
    while (!await render) {
      if (!ownsPptxMediaLoad(load) || !load.latestRender || render === load.latestRender) return false;
      render = load.latestRender;
    }
    return ownsPptxMediaLoad(load);
  } catch (error) {
    if (!ownsPptxMediaLoad(load)) return false;
    teardownPptxViewer();
    throw error;
  } finally {
    if (!ownsPptxMediaLoad(load)) disposePptxMediaLoad(load);
  }
}

/**
 * Resolve once the image is decoded and paintable, so an image activation can
 * fail the same way a video or PPTX one does instead of reporting a blank
 * surface as live.
 */
function awaitProjectionImageReady(element) {
  if (typeof element.decode === "function") return element.decode();
  if (element.complete) {
    return element.naturalWidth > 0
      ? Promise.resolve()
      : Promise.reject(new Error("image failed to load"));
  }
  return new Promise((resolve, reject) => {
    element.addEventListener("load", () => resolve(), { once: true });
    element.addEventListener(
      "error",
      () => reject(new Error("image failed to load")),
      { once: true },
    );
  });
}

async function activateImageTarget() {
  if (!img) {
    img = document.createElement("img");
    img.id = "projectionImage";
    document.getElementById("audienceBackground").appendChild(img);
  }
  img.src = mediaFile;
  img.style.display = "block";
  const activatedSrc = img.src;
  try {
    await awaitProjectionImageReady(img);
  } catch (err) {
    // A newer activation already replaced the source; its own decode owns the
    // outcome and this failure belongs to an image that is no longer on screen.
    if (img?.src !== activatedSrc) return false;
    throw new Error(`Projection image could not be loaded: ${mediaFile}`, { cause: err });
  }
  if (img?.src !== activatedSrc) return false;
  publishStageLocalMedia("image", activatedSrc);
}

async function activateVideoTarget(data) {
  beginPlaybackStateStabilizing();
  // A previous live stream could still own the <video> element; drop its
  // player so it can't keep pushing data into the element we're reusing.
  teardownStreamingPlayers();
  setLoopEnabled(loopFile);
  if (data.startVolume != null && video) {
    video.volume = data.startVolume;
  }
  const pauseRevision = explicitPauseRevision;
  const isCurrent = await prepareProjectionVideoSource(mediaFile);
  if (!isCurrent?.()) return false;
  // The previous clip's natural end hid this element; a slipstreamed clip is
  // only ever seen again if the surface is explicitly restored here.
  setProjectionVideoVisible(true);
  // A video reached via slipstream (e.g. image -> video) must behave exactly
  // like one loaded fresh, including firing media-playback-ended for queue
  // auto-advance. Install the shared wiring here in case the initial media
  // type bypassed it.
  installVideoPlaybackWiring();
  if (Number.isFinite(data.startTime) && data.startTime > 0) {
    try {
      await applyVideoStartTime(video, data.startTime);
    } catch {}
  }
  if (data.underLogoHold || data.autoplay === false) {
    await waitForMediaElementVideoFrame(video, 500);
    if (!isCurrent()) return false;
    try {
      video.pause();
    } catch {}
    markPlaybackStateStable();
    playbackStateUpdate();
    return;
  }
  const started = await playVideoWithStartupBuffer("Projection video playback did not start", isCurrent, pauseRevision);
  if (started === false) throw new Error("Projection video playback did not start");
  await waitForMediaElementVideoFrame(video, 250);
}

/**
 * Attach a live stream (HLS / DASH / progressive, including resolved YouTube
 * URLs) to the shared <video> element during the initial window load. Any
 * previously attached stream player and its status listeners are destroyed
 * first. Live streams are not slipstreamed; the queue close/reopens the window
 * for them.
 */
function isDirectHlsStream(url) {
  return /\.m3u8(?:[?#]|$)/i.test(String(url || ""));
}

function isDirectDashStream(url) {
  return /\.mpd(?:[?#]|$)/i.test(String(url || ""));
}

async function startLiveStreamPlayback(url) {
  beginPlaybackStateStabilizing();
  teardownStreamingPlayers();
  try {
    video.pause();
  } catch {}
  videoSourceGeneration++;
  const isCurrent = currentVideoSourceOwner();
  const pauseRevision = explicitPauseRevision;
  liveStreamMode = true;

  let ytResolved = null;
  streamActsAsLiveEdge = !seekableNetworkMode && !matchYouTubeUrl(url);
  if (matchYouTubeUrl(url)) {
    showStreamLoading("Resolving YouTube stream");
    ytResolved = await ipcRenderer.invoke("resolve-youtube-stream", url);
    if (!isCurrent()) {
      await ipcRenderer.invoke("cancel-youtube-resolution", { resolutionToken: ytResolved.resolutionToken });
      return false;
    }
    const committed = await ipcRenderer.invoke("commit-youtube-session-mode", {
      resolutionToken: ytResolved.resolutionToken,
    });
    if (!isCurrent()) {
      await ipcRenderer.invoke("cancel-youtube-resolution", { resolutionToken: ytResolved.resolutionToken });
      return false;
    }
    if (!committed) {
      throw new Error("YouTube stream resolution was superseded");
    }
    streamActsAsLiveEdge = ytResolved.type === "hls";
  } else {
    // This renderer can be retained for overlays, so explicitly invalidate
    // any older YouTube resolution before attaching a direct stream.
    await ipcRenderer.invoke("reset-youtube-session-mode");
  }

  if (!isCurrent()) return false;
  showStreamLoading("Connecting to live stream");
  if (ytResolved) {
    if (ytResolved.type === "hls") {
      const player = await createStreamingHls();
      if (!isCurrent()) {
        player.destroy();
        return false;
      }
      hlsInstance = player;
      installLiveStreamStatusHandlers(video, hlsInstance);
      hlsInstance.loadSource(ytResolved.url);
    } else if (ytResolved.type === "progressive") {
      installLiveStreamStatusHandlers(video);
      video.crossOrigin = "anonymous";
      streamManagedCrossOrigin = true;
      video.src = ytResolved.url;
    } else if (ytResolved.type === "dash") {
      installLiveStreamStatusHandlers(video);
      const { MediaPlayer } = await import("../../../node_modules/dashjs/dist/modern/esm/dash.all.min.js");
      if (!isCurrent()) return false;
      dashPlayer = MediaPlayer().create();
      configureDashAggressiveBuffer(dashPlayer);
      dashManifestObjectUrl = URL.createObjectURL(
        new Blob([ytResolved.manifest], { type: "application/dash+xml" }),
      );
      dashPlayer.initialize(video, dashManifestObjectUrl, false);
    }
  } else if (isDirectHlsStream(url)) {
    const player = await createStreamingHls();
    if (!isCurrent()) {
      player.destroy();
      return false;
    }
    hlsInstance = player;
    installLiveStreamStatusHandlers(video, hlsInstance);
    hlsInstance.loadSource(url);
  } else if (isDirectDashStream(url)) {
    installLiveStreamStatusHandlers(video);
    const { MediaPlayer } = await import("../../../node_modules/dashjs/dist/modern/esm/dash.all.min.js");
    if (!isCurrent()) return false;
    dashPlayer = MediaPlayer().create();
    configureDashAggressiveBuffer(dashPlayer);
    dashPlayer.initialize(video, url, false);
  } else {
    // Legacy projects may still contain a non-HLS/DASH network source. Let the
    // media element report its normal unsupported-source error instead of
    // handing an unrelated protocol to the HLS parser.
    installLiveStreamStatusHandlers(video);
    video.src = url;
  }

  // A non-live-edge stream (e.g. YouTube VOD) behaves like a finite clip, so it
  // gets the full playback wiring (remaining time, end-of-media). A true live
  // edge only needs end-of-media handling for unexpected stops.
  if (!streamActsAsLiveEdge) installVideoPlaybackWiring();
  else bindProjectionVideoEndHandler();

  if (hlsInstance) {
    const hlsEvents = hlsInstance.constructor?.Events;
    if (hlsEvents?.MANIFEST_PARSED) {
      hlsInstance.on(hlsEvents.MANIFEST_PARSED, () =>
        selectPreferredHlsAudioTrack(hlsInstance),
      );
    }
    if (hlsEvents?.AUDIO_TRACKS_UPDATED) {
      hlsInstance.on(hlsEvents.AUDIO_TRACKS_UPDATED, () =>
        selectPreferredHlsAudioTrack(hlsInstance),
      );
    }
    hlsInstance.attachMedia(video);
  }
  if (!streamActsAsLiveEdge && Number.isFinite(strtTm) && strtTm > 0) {
    try {
      const startTime = await effectiveWindowStartTime();
      if (!isCurrent()) return false;
      await applyVideoStartTime(video, startTime);
    } catch (err) {
      console.error("Failed to apply network video start time:", err);
    }
  }
  if (!isCurrent()) return false;
  // once:true so each stream load installs exactly one track-selection pass and
  // nothing accumulates on the persistent <video> element across slipstreams.
  video.addEventListener(
    "loadedmetadata",
    () => { if (isCurrent()) selectPreferredNativeAudioTrack(video); },
    { once: true },
  );
  if (!autoPlay) {
    video.pause();
    hideStreamStatus();
    markPlaybackStateStable();
    playbackStateUpdate();
    return;
  }
  const started = await playVideoWithStartupBuffer("Live stream playback did not start", isCurrent, pauseRevision);
  if (!isCurrent()) return false;
  if (started === false) throw new Error("Live stream playback did not start");
}

/**
 * Swap the projection window to a new piece of media without tearing the window
 * down. This is an any-to-any transition between local media files, PPTX decks,
 * images, and text/scripture: whatever is currently showing is torn down before
 * the new target is activated, so every combination behaves identically. (Live
 * streams are not slipstreamed; the queue close/reopens the window for those.)
 */
function applySlipstream(data) {
  if (!data?.playbackId) return Promise.reject(new TypeError("Slipstream playback identity is required"));
  const activationGeneration = ++slipstreamActivationGeneration;
  window._emsPendingSlipstreams = (window._emsPendingSlipstreams || 0) + 1;
  // Invalidate pending PPTX work when requested, not after the activation queue
  // reaches the replacement. Keep a ready deck visible for outgoing capture.
  if (pptxMediaLoad && !pptxMediaLoad.ready) teardownPptxViewer();
  return slipstreamActivationQueue.run(() =>
    applySlipstreamActivation(data, activationGeneration),
  ).finally(() => {
    window._emsPendingSlipstreams = Math.max(0, (window._emsPendingSlipstreams || 1) - 1);
  });
}

async function applySlipstreamActivation(data, activationGeneration) {
  tracePlayback(
    "applySlipstream",
    "file=" + (data?.mediaFile || ""),
    "loopFile=" + !!data?.loopFile,
    "isImg=" + !!data?.isImg,
    "isPptx=" + !!data?.isPptx,
  );
  const nextPlaybackId = String(data?.playbackId || "");
  const ownsActivation = () =>
    activationGeneration === slipstreamActivationGeneration;
  // A newer request can arrive while this activation is waiting its turn. It
  // will perform the real swap, so acknowledge this obsolete request without
  // touching the surface or making the newer request wait on unnecessary I/O.
  if (!ownsActivation()) return { playbackId: nextPlaybackId };
  if (
    typeof data?.emsMediaUrl === "string"
    && data.emsMediaUrl.startsWith("ems-media://")
    && typeof data?.mediaFile === "string"
    && data.mediaFile.length > 0
  ) {
    const seededLocalPath = /^file:\/\//i.test(data.mediaFile)
      ? localPathFromFileUrl(data.mediaFile)
      : data.mediaFile;
    if (seededLocalPath) registeredProjectionMediaUrls.set(seededLocalPath, data.emsMediaUrl);
  }
  installICPHandlers();
  if (!audienceTransitions && window._emsAudienceTransitionsInit) {
    try {
      await window._emsAudienceTransitionsInit;
    } catch {}
    if (!ownsActivation()) return { playbackId: nextPlaybackId };
  }
  const handoff = audienceTransitions?.leaveDirectPptx?.();
  if (handoff) {
    try {
      await handoff;
    } catch (error) {
      if (ownsActivation()) throw error;
    }
    if (!ownsActivation()) return { playbackId: nextPlaybackId };
  }
  // Freeze the current picture until the incoming item is ready, including
  // while a new PowerPoint deck is loading.
  const reveal = audienceTransitions
    ? data?.underLogoHold ||
      (outputHoldState.mode !== OUTPUT_HOLD_NONE && !data?.clearOutputHold)
      ? (() => {
          audienceTransitions.cut();
          return () => audienceTransitions.cut();
        })()
      : liveStreamMode
        ? audienceTransitions.hold?.() ?? (() => audienceTransitions.cut())
        : audienceTransitions.begin(
            normalizeSlideTransition(data?.transition ?? data?.textPayload?.transition),
            textLockOptionsForMessage(data?.textPayload),
          )
    : null;
  let revealed = false;
  const activation = { playbackId: nextPlaybackId, stageMedia: ["text"] };
  pendingSlipstream = activation;
  try {
    hideStreamStatus();
    if (data?.clearOutputHold === true) {
      applyOutputHold({ mode: OUTPUT_HOLD_NONE, transitionDurationMs: 0 }, false, {
        skipTransition: true,
      });
    }
    const target = resolveSlipstreamTargetType(data);
    mediaFile = data.mediaFile ?? mediaFile;
    setLoopEnabled(!!data.loopFile);

    // Canonical content-type flags are derived solely from the new target so
    // stale flags from the previous type can never leak through.
    isText = target === SLIPSTREAM_TARGET_TEXT;
    isPptx = target === SLIPSTREAM_TARGET_PPTX;
    isImg = target === SLIPSTREAM_TARGET_IMAGE;
    streamActsAsLiveEdge = false;
    liveStreamMode = false;

    // Tear down every subsystem that is not the new target. Each teardown is
    // idempotent, so it is safe regardless of what was previously showing.
    if (target !== SLIPSTREAM_TARGET_TEXT) teardownTextPresentation();
    if (target !== SLIPSTREAM_TARGET_PPTX) teardownPptxViewer();
    if (target !== SLIPSTREAM_TARGET_IMAGE) teardownImageElement();
    // The video target reuses the <video> element directly (assigning .src), so
    // the element must not be detached here; every other target releases it.
    if (target !== SLIPSTREAM_TARGET_VIDEO) teardownVideoElement();

    try {
      let activated;
      switch (target) {
        case SLIPSTREAM_TARGET_TEXT:
          activateTextTarget(data, true);
          if (audienceTransitions && data.textPayload) {
            await awaitTextBackgroundMediaReady(data.textPayload);
          }
          break;
        case SLIPSTREAM_TARGET_PPTX:
          activated = await activatePptxTarget(data);
          break;
        case SLIPSTREAM_TARGET_IMAGE:
          activated = await activateImageTarget();
          break;
        default:
          activated = await activateVideoTarget(data);
          break;
      }
      if (activated === false && ownsActivation()) {
        throw new Error("Projection target could not be activated");
      }
    } catch (err) {
      // A newer request is queued behind this one. Its target has not started yet,
      // but it owns the audience surface now; leave cleanup to that activation so
      // this stale failure cannot tear down the replacement.
      if (!ownsActivation()) return { playbackId: nextPlaybackId };
      // The outgoing content was released before this point, so there is nothing
      // left to roll back to. Leave a blank surface instead of a half-activated
      // one and report the failure, which the control window answers by closing
      // and rebuilding the window.
      teardownTextPresentation();
      teardownPptxViewer();
      teardownImageElement();
      teardownVideoElement();
      window._emsCommittedIsPptx = false;
      revealed = true;
      reveal?.();
      throw err;
    }

    if (!ownsActivation()) return { playbackId: nextPlaybackId };
    pendingSlipstream = null;
    audiencePlaybackId = nextPlaybackId;
    publishStageLocalMedia(...activation.stageMedia);
    if (isText) activation.observeSong?.();
    if (target === SLIPSTREAM_TARGET_VIDEO && activation.playbackState) {
      ipcRenderer.send("playback-state-change", activation.playbackState);
    }
    window._emsCommittedIsPptx = isPptx;
    document.body?.classList?.remove?.("is-transparent-output");
    revealed = true;
    reveal?.();
    reapplyOutputHoldIfActive();
    if (isPptx) audienceTransitions?.showDirectPptx?.();
    activation.onEnded?.();
    return { playbackId: nextPlaybackId };
  } finally {
    pendingSlipstream = null;
    if (!revealed && ownsActivation()) {
      reveal?.cancel?.();
    }
  }
}

window.emsApplySlipstream = applySlipstream;
window.emsGetPptxCurrentSlide = (includeIdentity = false) => {
  const load = pptxMediaLoad;
  if (!ownsPptxMediaLoad(load) || !Number.isInteger(load.committedSlide)) return null;
  return includeIdentity
    ? { slideIndex: load.committedSlide, filePath: load.file, playbackId: load.playbackId }
    : load.committedSlide;
};
window.emsSetLoopEnabled = (enabled) => {
  const looping = setLoopEnabled(enabled);
  // A clip that reached its natural end already hid this surface and reported
  // the end to the control window. If the control window answers with "loop"
  // instead of an advance, nothing else brings the element back, so restore and
  // restart it here. play() on an ended element seeks back to the start.
  if (looping && video?.ended && !isText && !isImg && !isPptx) {
    setProjectionVideoVisible(true);
    void video.play().catch(() => {});
  }
  return looping;
};
window.emsGetLoopEnabled = () => !!loopFile;

const OUTPUT_HOLD_NONE = "none";
const OUTPUT_HOLD_BLACK = "black";
const OUTPUT_HOLD_LOGO = "logo";
const DEFAULT_OUTPUT_HOLD_BLACK = "#000000";
const DEFAULT_OUTPUT_HOLD_TRANSITION_MS = 350;

let outputHoldState = {
  mode: OUTPUT_HOLD_NONE,
  blackColor: DEFAULT_OUTPUT_HOLD_BLACK,
  logoBackground: DEFAULT_OUTPUT_HOLD_BLACK,
  logoUrl: "",
  logoFit: "contain",
};
let outputHoldHideTimer = null;
let outputHoldGeneration = 0;
let outputHoldPendingReveal = null;

function normalizeOutputHoldColor(value) {
  const color = String(value || "").trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)
    ? color
    : DEFAULT_OUTPUT_HOLD_BLACK;
}

function outputHoldTransitionMs(payload = {}) {
  if (payload?.transition && typeof payload.transition === "object") {
    const normalized = normalizeSlideTransition(payload.transition);
    return normalized.effect === SLIDE_TRANSITION_NONE ? 0 : normalized.durationMs;
  }
  const ms = Number(payload?.transitionDurationMs);
  return Number.isFinite(ms) && ms >= 0
    ? Math.min(3000, Math.round(ms))
    : DEFAULT_OUTPUT_HOLD_TRANSITION_MS;
}

function outputHoldTransitionSpec(payload = {}, fallbackMs = DEFAULT_OUTPUT_HOLD_TRANSITION_MS) {
  if (payload?.transition && typeof payload.transition === "object") {
    return normalizeSlideTransition(payload.transition);
  }
  return {
    effect: fallbackMs > 0 ? SLIDE_TRANSITION_FADE : SLIDE_TRANSITION_NONE,
    durationMs: fallbackMs,
  };
}

function isVideoLogoUrl(url = "") {
  return /\.(mp4|webm|mov|m4v)(\?|$)/i.test(String(url));
}

function hideOutputHoldLogoElements(logoImage, logoVideo) {
  if (logoImage) {
    logoImage.hidden = true;
    logoImage.removeAttribute("src");
  }
  if (logoVideo) {
    logoVideo.hidden = true;
    logoVideo.pause?.();
    logoVideo.removeAttribute("src");
    logoVideo.load?.();
  }
}

function applyOutputHold(payload = {}, observeRelease = true, opts = {}) {
  const overlay = document.getElementById("outputHoldOverlay");
  const logoImage = document.getElementById("outputHoldLogoImage");
  const logoVideo = document.getElementById("outputHoldLogoVideo");
  if (!overlay) return;

  const previousMode = outputHoldState.mode;
  const mode =
    payload?.mode === OUTPUT_HOLD_BLACK
      ? OUTPUT_HOLD_BLACK
      : payload?.mode === OUTPUT_HOLD_LOGO
        ? OUTPUT_HOLD_LOGO
        : OUTPUT_HOLD_NONE;
  const transitionMs = outputHoldTransitionMs(payload);
  const holdTransition = outputHoldTransitionSpec(payload, transitionMs);
  overlay.style.transition = `opacity ${transitionMs}ms ease`;
  outputHoldState = {
    mode,
    blackColor: normalizeOutputHoldColor(payload?.blackColor),
    logoBackground: normalizeOutputHoldColor(
      payload?.logoBackground || payload?.blackColor,
    ),
    logoUrl: typeof payload?.logoUrl === "string" ? payload.logoUrl : "",
    logoFit: payload?.logoFit === "cover" ? "cover" : "contain",
    transition: holdTransition,
  };

  const paintHoldContent = () => {
    if (mode === OUTPUT_HOLD_BLACK) {
      overlay.style.backgroundColor = outputHoldState.blackColor;
      hideOutputHoldLogoElements(logoImage, logoVideo);
      return;
    }
    overlay.style.backgroundColor = outputHoldState.logoBackground;
    const logoUrl = outputHoldState.logoUrl;
    if (!logoUrl) {
      hideOutputHoldLogoElements(logoImage, logoVideo);
      return;
    }
    if (isVideoLogoUrl(logoUrl)) {
      if (logoImage) {
        logoImage.hidden = true;
        logoImage.removeAttribute("src");
      }
      if (logoVideo) {
        logoVideo.hidden = false;
        logoVideo.style.objectFit = outputHoldState.logoFit;
        if (logoVideo.getAttribute("src") !== logoUrl) {
          logoVideo.src = logoUrl;
        }
        const playPromise = logoVideo.play?.();
        if (playPromise?.catch) playPromise.catch(() => {});
      }
      return;
    }
    if (logoVideo) {
      logoVideo.hidden = true;
      logoVideo.pause?.();
      logoVideo.removeAttribute("src");
      logoVideo.load?.();
    }
    if (logoImage) {
      logoImage.hidden = false;
      logoImage.src = logoUrl;
      logoImage.style.objectFit = outputHoldState.logoFit;
    }
  };

  if (audienceTransitions) {
    if (outputHoldHideTimer) {
      window.clearTimeout(outputHoldHideTimer);
      outputHoldHideTimer = null;
    }
    if (opts.preserveHold) {
      if (mode !== OUTPUT_HOLD_NONE) {
        overlay.hidden = false;
        overlay.setAttribute("aria-hidden", "false");
        overlay.dataset.mode = mode;
        overlay.classList.add("is-output-hold-visible");
        paintHoldContent();
      }
      return;
    }
    const generation = ++outputHoldGeneration;
    const previousPendingReveal = outputHoldPendingReveal;
    outputHoldPendingReveal = null;
    const shouldRunHoldTransition =
      !opts.skipTransition &&
      mode !== previousMode &&
      !(window._emsCommittedIsPptx ?? isPptx) &&
      !liveStreamMode;
    if (mode === OUTPUT_HOLD_NONE) {
      if (previousMode === OUTPUT_HOLD_NONE && overlay.hidden) {
        if (observeRelease) observeProjectedSong(textPresentationState.lastMessage, true);
        if (opts.skipTransition) previousPendingReveal?.cancel?.();
        return;
      }
      const reveal = opts.skipTransition
        ? null
        : shouldRunHoldTransition
          ? audienceTransitions.begin(holdTransition, false)
          : () => audienceTransitions.cut();
      overlay.classList.remove("is-output-hold-visible");
      overlay.setAttribute("aria-hidden", "true");
      overlay.dataset.mode = OUTPUT_HOLD_NONE;
      overlay.hidden = true;
      overlay.style.backgroundColor = "";
      hideOutputHoldLogoElements(logoImage, logoVideo);
      if (observeRelease) observeProjectedSong(textPresentationState.lastMessage, true);
      if (reveal) reveal();
      else previousPendingReveal?.cancel?.();
      return;
    }
    const reveal = opts.skipTransition
      ? null
      : shouldRunHoldTransition
        ? audienceTransitions.begin(holdTransition, false)
        : () => audienceTransitions.cut();
    overlay.hidden = false;
    overlay.setAttribute("aria-hidden", "false");
    overlay.dataset.mode = mode;
    overlay.classList.add("is-output-hold-visible");
    paintHoldContent();
    if (!reveal) {
      previousPendingReveal?.cancel?.();
      return;
    }
    if (mode === OUTPUT_HOLD_LOGO && outputHoldState.logoUrl) {
      outputHoldPendingReveal = reveal;
      const ready = isVideoLogoUrl(outputHoldState.logoUrl)
        ? waitForMediaElementVideoFrame(logoVideo, 300)
        : Promise.race([
            awaitProjectionImageReady(logoImage).catch(() => {}),
            new Promise((resolve) => window.setTimeout(resolve, 400)),
          ]);
      void ready.finally(() => {
        if (generation === outputHoldGeneration) {
          if (outputHoldPendingReveal === reveal) outputHoldPendingReveal = null;
          reveal();
        }
      });
      return;
    }
    reveal();
    return;
  }

  if (mode === OUTPUT_HOLD_NONE) {
    overlay.classList.remove("is-output-hold-visible");
    overlay.setAttribute("aria-hidden", "true");
    overlay.dataset.mode = OUTPUT_HOLD_NONE;
    if (observeRelease) observeProjectedSong(textPresentationState.lastMessage, true);
    if (outputHoldHideTimer) window.clearTimeout(outputHoldHideTimer);
    if (transitionMs <= 0 || opts.skipTransition) {
      overlay.hidden = true;
      overlay.style.backgroundColor = "";
      hideOutputHoldLogoElements(logoImage, logoVideo);
      outputHoldHideTimer = null;
      return;
    }
    outputHoldHideTimer = window.setTimeout(() => {
      overlay.hidden = true;
      overlay.style.backgroundColor = "";
      hideOutputHoldLogoElements(logoImage, logoVideo);
      outputHoldHideTimer = null;
    }, transitionMs);
    return;
  }

  if (outputHoldHideTimer) {
    window.clearTimeout(outputHoldHideTimer);
    outputHoldHideTimer = null;
  }
  overlay.hidden = false;
  overlay.setAttribute("aria-hidden", "false");
  overlay.dataset.mode = mode;
  paintHoldContent();
  overlay.classList.remove("is-output-hold-visible");
  const scheduledHold = outputHoldState;
  requestAnimationFrame(() => {
    if (outputHoldState !== scheduledHold) return;
    overlay.classList.add("is-output-hold-visible");
  });
}

function reapplyOutputHoldIfActive() {
  if (outputHoldState.mode !== OUTPUT_HOLD_NONE) {
    applyOutputHold(outputHoldState, false, { preserveHold: true });
  }
}

function sendPreviewRtcSignal(message) {
  ipcRenderer.send("media-preview-rtc-to-control", message);
}

function closePreviewRtcPeer(options = {}) {
  previewRtcCapture?.abort();
  previewRtcCapture = null;
  const sessionId = previewRtcSessionId;
  if (options.notifyControl !== false && sessionId) {
    sendPreviewRtcSignal({ type: "closed", sessionId });
  }
  if (previewRtcPeer) {
    try {
      previewRtcPeer.onicecandidate = null;
      previewRtcPeer.onconnectionstatechange = null;
      previewRtcPeer.close();
    } catch {}
  }
  if (previewRtcStream) {
    previewRtcStream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {}
    });
  }
  previewRtcPeer = null;
  previewRtcSessionId = "";
  previewRtcStream = null;
  previewRtcPendingCandidates = [];
}

function captureMediaWindowVideoStream() {
  const mediaEl = video || window.api?.video;
  const captureStream =
    typeof mediaEl?.captureStream === "function"
      ? mediaEl.captureStream.bind(mediaEl)
      : typeof mediaEl?.mozCaptureStream === "function"
        ? mediaEl.mozCaptureStream.bind(mediaEl)
        : null;
  return captureStream ? captureStream() : null;
}

function waitForCaptureRetry(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = window.setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function stopPreviewCaptureRetryStream(stream) {
  if (!stream || stream === previewRtcStream) return;
  stream.getTracks?.().forEach((track) => {
    try {
      track.stop();
    } catch {}
  });
}

function mediaElementHasVideoFrame(mediaEl) {
  return Boolean(
    mediaEl &&
      mediaEl.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      Number.isFinite(mediaEl.videoWidth) &&
      mediaEl.videoWidth > 0 &&
      Number.isFinite(mediaEl.videoHeight) &&
      mediaEl.videoHeight > 0
  );
}

function waitForMediaElementVideoFrame(mediaEl, timeoutMs = PREVIEW_RTC_CAPTURE_RETRY_DELAY_MS, signal) {
  if (!mediaEl || timeoutMs <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  const canRequestFrame = typeof mediaEl.requestVideoFrameCallback === "function";
  if (mediaElementHasVideoFrame(mediaEl) && (!canRequestFrame || mediaEl.paused)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let frameHandle = null;
    let timeoutTimer = null;
    let armedFrameCallback = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", finish);
      mediaEl.removeEventListener?.("loadeddata", onMediaProgress);
      mediaEl.removeEventListener?.("canplay", onMediaProgress);
      mediaEl.removeEventListener?.("playing", onMediaProgress);
      mediaEl.removeEventListener?.("timeupdate", onMediaProgress);
      mediaEl.removeEventListener?.("seeked", onMediaProgress);
      mediaEl.removeEventListener?.("error", finish);
      if (
        frameHandle !== null &&
        typeof mediaEl.cancelVideoFrameCallback === "function"
      ) {
        try {
          mediaEl.cancelVideoFrameCallback(frameHandle);
        } catch {}
      }
      if (timeoutTimer !== null) window.clearTimeout(timeoutTimer);
      resolve();
    };
    const onMediaProgress = () => {
      if (mediaElementHasVideoFrame(mediaEl) && (!armedFrameCallback || mediaEl.paused)) {
        finish();
      }
    };

    signal?.addEventListener("abort", finish, { once: true });
    mediaEl.addEventListener?.("loadeddata", onMediaProgress);
    mediaEl.addEventListener?.("canplay", onMediaProgress);
    mediaEl.addEventListener?.("playing", onMediaProgress);
    mediaEl.addEventListener?.("timeupdate", onMediaProgress);
    mediaEl.addEventListener?.("seeked", onMediaProgress);
    mediaEl.addEventListener?.("error", finish, { once: true });
    if (canRequestFrame && !mediaEl.paused) {
      try {
        frameHandle = mediaEl.requestVideoFrameCallback(finish);
        armedFrameCallback = frameHandle !== null && frameHandle !== undefined;
      } catch {}
    }
    timeoutTimer = window.setTimeout(finish, timeoutMs);
    onMediaProgress();
  });
}

function waitForPreviewCaptureTracks(
  stream,
  mediaEl = video || window.api?.video,
  timeoutMs = PREVIEW_RTC_CAPTURE_TRACK_WAIT_MS,
  signal,
) {
  if (!stream || signal?.aborted) return Promise.resolve(null);
  if (stream.getVideoTracks().length > 0) return Promise.resolve(stream);
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", finish);
      stream.removeEventListener?.("addtrack", onTrack);
      mediaEl?.removeEventListener?.("loadedmetadata", onMediaReady);
      mediaEl?.removeEventListener?.("loadeddata", onMediaReady);
      mediaEl?.removeEventListener?.("canplay", onMediaReady);
      mediaEl?.removeEventListener?.("playing", onMediaReady);
      mediaEl?.removeEventListener?.("timeupdate", onMediaReady);
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (timeoutTimer !== null) window.clearTimeout(timeoutTimer);
      resolve(stream);
    };
    const onTrack = () => {
      if (stream.getVideoTracks().length > 0) finish();
    };
    const onMediaReady = () => {
      if (stream.getVideoTracks().length > 0) {
        finish();
      }
    };
    signal?.addEventListener("abort", finish, { once: true });
    stream.addEventListener?.("addtrack", onTrack);
    mediaEl?.addEventListener?.("loadedmetadata", onMediaReady);
    mediaEl?.addEventListener?.("loadeddata", onMediaReady);
    mediaEl?.addEventListener?.("canplay", onMediaReady);
    mediaEl?.addEventListener?.("playing", onMediaReady);
    mediaEl?.addEventListener?.("timeupdate", onMediaReady);
    pollTimer = window.setInterval(onMediaReady, 100);
    timeoutTimer = window.setTimeout(finish, timeoutMs);
    onMediaReady();
  });
}

async function captureMediaWindowVideoStreamWithRetries(signal) {
  const mediaEl = video || window.api?.video;
  for (let attempt = 0; attempt < PREVIEW_RTC_CAPTURE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await waitForCaptureRetry(PREVIEW_RTC_CAPTURE_RETRY_DELAY_MS * attempt, signal);
    }
    await waitForMediaElementVideoFrame(mediaEl, PREVIEW_RTC_CAPTURE_RETRY_DELAY_MS, signal);
    if (signal.aborted) return null;
    const stream = captureMediaWindowVideoStream();
    let accepted = false;
    try {
      await waitForPreviewCaptureTracks(stream, mediaEl, PREVIEW_RTC_CAPTURE_TRACK_WAIT_MS, signal);
      if (signal.aborted) return null;
      if (stream?.getVideoTracks().length > 0) {
        accepted = true;
        return stream;
      }
    } finally {
      if (!accepted) stopPreviewCaptureRetryStream(stream);
    }
  }
  return null;
}

async function startPreviewRtcPeer(message = {}) {
  if (!message.sessionId || !message.sdp) return;
  closePreviewRtcPeer({ notifyControl: false });

  const peer = new RTCPeerConnection();
  const capture = new AbortController();
  previewRtcCapture = capture;
  previewRtcPeer = peer;
  previewRtcSessionId = message.sessionId;
  previewRtcPendingCandidates = [];
  peer.onicecandidate = (event) => {
    if (!event.candidate || previewRtcPeer !== peer) return;
    sendPreviewRtcSignal({
      type: "candidate",
      sessionId: message.sessionId,
      candidate: event.candidate.toJSON
        ? event.candidate.toJSON()
        : event.candidate,
    });
  };
  peer.onconnectionstatechange = () => {
    if (
      peer.connectionState === "failed" ||
      peer.connectionState === "closed" ||
      peer.connectionState === "disconnected"
    ) {
      if (previewRtcPeer === peer) {
        closePreviewRtcPeer({ notifyControl: peer.connectionState !== "closed" });
      }
    }
  };

  const ownsPreviewRtcSession = () =>
    previewRtcPeer === peer && previewRtcSessionId === message.sessionId;

  try {
    await peer.setRemoteDescription({ type: "offer", sdp: message.sdp });
    if (!ownsPreviewRtcSession()) return;
    const pending = previewRtcPendingCandidates;
    previewRtcPendingCandidates = [];
    for (const candidate of pending) {
      await peer.addIceCandidate(candidate);
    }
    if (!ownsPreviewRtcSession()) return;
    const capturedStream = await captureMediaWindowVideoStreamWithRetries(capture.signal);
    if (!ownsPreviewRtcSession()) {
      stopPreviewCaptureRetryStream(capturedStream);
      return;
    }
    previewRtcStream = capturedStream;
    if (!previewRtcStream || previewRtcStream.getVideoTracks().length === 0) {
      throw new Error("Media window capture stream did not expose tracks");
    }
    previewRtcStream.getVideoTracks().forEach((track) => {
      peer.addTrack(track, previewRtcStream);
    });
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    if (!ownsPreviewRtcSession()) return;
    sendPreviewRtcSignal({
      type: "answer",
      sessionId: message.sessionId,
      sdp: peer.localDescription?.sdp || answer.sdp,
    });
  } catch (err) {
    // A newer offer replaced (and closed) this peer, which also rejects the
    // negotiation in flight here. The replacement owns the session now, so a
    // stale failure must not tear it down.
    if (!ownsPreviewRtcSession()) return;
    reportProjectionError("Preview capture could not start", err, { showStreamOverlay: false });
    closePreviewRtcPeer();
  }
}

async function handlePreviewRtcSignal(_event, message = {}) {
  if (!message || typeof message !== "object") return;
  if (message.type === "offer") {
    await startPreviewRtcPeer(message);
    return;
  }
  if (message.type === "candidate") {
    if (
      previewRtcPeer &&
      message.sessionId === previewRtcSessionId &&
      message.candidate
    ) {
      try {
        if (!previewRtcPeer.remoteDescription) {
          previewRtcPendingCandidates.push(message.candidate);
          return;
        }
        await previewRtcPeer.addIceCandidate(message.candidate);
      } catch (err) {
        console.error("Failed to add preview RTC candidate:", err);
      }
    }
    return;
  }
  if (message.type === "close" && message.sessionId === previewRtcSessionId) {
    closePreviewRtcPeer({ notifyControl: false });
  }
}

function createStageAudiencePeerHost({
  acquireStream = () =>
    navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }),
  sendSignal = (message) => ipcRenderer.send("stage-audience-peer", message),
  Relay = LocalVideoRelay,
} = {}) {
  let activeSession = null;
  let stream = null;
  let acquirePromise = null;
  let generation = 0;
  let activeSourceKey = "";

  const stopOwnedStream = (targetStream) => {
    if (!targetStream) return;
    targetStream.getTracks?.().forEach((track) => {
      try {
        track.stop();
      } catch {}
    });
  };

  const close = ({ notify = false } = {}) => {
    generation += 1;
    acquirePromise = null;
    activeSourceKey = "";
    const previousSession = activeSession;
    activeSession = null;
    if (previousSession?.relay) {
      previousSession.relay.close(notify);
    } else if (previousSession && notify) {
      sendSignal({
        type: "close",
        peerId: previousSession.peerId,
        sourceKey: previousSession.sourceKey,
      });
    }
    const currentStream = stream;
    stream = null;
    stopOwnedStream(currentStream);
  };

  const ensureStream = async (sourceKey) => {
    const existingTrack = stream?.getVideoTracks?.()[0] || null;
    if (
      stream &&
      existingTrack &&
      existingTrack.readyState === "live" &&
      activeSourceKey === sourceKey
    ) {
      return stream;
    }
    if (acquirePromise && activeSourceKey === sourceKey) {
      return acquirePromise;
    }
    const currentGeneration = ++generation;
    activeSourceKey = sourceKey;
    const previousStream = stream;
    stream = null;
    stopOwnedStream(previousStream);
    const pending = (async () => {
      try {
        const captured = await acquireStream();
        if (generation !== currentGeneration) {
          stopOwnedStream(captured);
          return null;
        }
        captured?.getAudioTracks?.().forEach((track) => {
          try {
            track.enabled = false;
            track.stop();
          } catch {}
        });
        const videoTrack = captured?.getVideoTracks?.()[0] || null;
        if (!videoTrack || videoTrack.readyState === "ended") {
          stopOwnedStream(captured);
          return null;
        }
        try {
          await videoTrack.applyConstraints?.({
            width: { ideal: 1280, max: 1280 },
            height: { ideal: 720, max: 720 },
            frameRate: { ideal: 30, max: 30 },
          });
        } catch {}
        if (
          generation !== currentGeneration ||
          videoTrack.readyState === "ended"
        ) {
          stopOwnedStream(captured);
          return null;
        }
        stream = captured;
        videoTrack.addEventListener?.(
          "ended",
          () => {
            if (stream === captured) {
              close({ notify: true });
            }
          },
          { once: true },
        );
        return captured;
      } catch {
        if (generation === currentGeneration) {
          close({ notify: true });
        }
        return null;
      }
    })();
    acquirePromise = pending;
    try {
      return await pending;
    } finally {
      if (acquirePromise === pending) acquirePromise = null;
    }
  };

  const handleSignal = async (message = {}) => {
    if (!message || typeof message !== "object") return false;
    const peerId = typeof message.peerId === "string" ? message.peerId : "";
    const sourceKey =
      typeof message.sourceKey === "string" ? message.sourceKey : "";
    if (message.type === "request") {
      if (!peerId || !sourceKey) return false;
      const previousSession = activeSession;
      const session = { peerId, sourceKey, relay: null };
      activeSession = session;
      previousSession?.relay?.close(false);
      const capturedStream = await ensureStream(sourceKey);
      if (!capturedStream || activeSession !== session) {
        return false;
      }
      const relay = new Relay({
        sendSignal(signal) {
          sendSignal({ ...signal, peerId, sourceKey });
        },
        onClose() {
          if (activeSession === session) {
            activeSession = null;
            const currentStream = stream;
            stream = null;
            activeSourceKey = "";
            stopOwnedStream(currentStream);
          }
        },
      });
      session.relay = relay;
      await relay.start(capturedStream);
      return activeSession === session;
    }
    if (message.type === "close") {
      if (!activeSession || (peerId && activeSession.peerId !== peerId)) {
        return false;
      }
      close({ notify: false });
      return true;
    }
    if (!activeSession || (peerId && activeSession.peerId !== peerId)) {
      return false;
    }
    await activeSession.relay?.receive(message);
    return true;
  };

  return { handleSignal, close };
}

const stageAudiencePeerHost = createStageAudiencePeerHost();
ipcRenderer.on("stage-audience-peer", (_event, message) => {
  void stageAudiencePeerHost.handleSignal(message);
});
window.addEventListener("pagehide", () => {
  stageAudiencePeerHost.close({ notify: false });
});

let outputHoldHandlersInstalled = false;
function installOutputHoldHandlers() {
  if (outputHoldHandlersInstalled) return;
  outputHoldHandlersInstalled = true;
  ipcRenderer.on("set-output-hold", (_event, payload) => {
    applyOutputHold(payload);
  });
}
installOutputHoldHandlers();

const audienceSessionId =
  argv.find((arg) => String(arg).startsWith("__audience-session="))?.split("=")[1] || "";
let audienceCompositorState = createCompositorState("audience", audienceSessionId);
let activeAudienceTickerId = "";

function audienceTickerId(messageAlert) {
  return String(messageAlert?.id || messageAlert?.message || "");
}

function updateAudienceTickerMotion(layer, text, messageAlert) {
  const tickerId = audienceTickerId(messageAlert);
  if (!messageAlert || !tickerId) {
    layer.classList.remove("is-scrolling");
    layer.style.removeProperty("--audience-alert-scroll-duration");
    layer.style.removeProperty("--audience-alert-scroll-delay");
    activeAudienceTickerId = "";
    return;
  }
  const shouldScroll = text.scrollWidth > text.clientWidth;
  if (!shouldScroll) {
    layer.classList.remove("is-scrolling");
    layer.style.removeProperty("--audience-alert-scroll-duration");
    layer.style.removeProperty("--audience-alert-scroll-delay");
    activeAudienceTickerId = "";
    return;
  }
  // Reapplying the scrolling class restarts the CSS animation. Keep it intact
  // when the same alert is re-routed during a content/transparent-base change.
  if (activeAudienceTickerId === tickerId && layer.classList.contains("is-scrolling")) return;
  const duration = tickerDurationSeconds({
    viewportWidth: window.innerWidth,
    textWidth: text.scrollWidth,
  });
  layer.style.setProperty("--audience-alert-scroll-duration", `${duration.toFixed(2)}s`);
  const phaseDelay = tickerPhaseDelaySeconds({ shownAt: messageAlert.shownAt, duration });
  layer.style.setProperty("--audience-alert-scroll-delay", `${phaseDelay.toFixed(2)}s`);
  layer.classList.remove("is-scrolling");
  void text.offsetWidth;
  layer.classList.add("is-scrolling");
  activeAudienceTickerId = tickerId;
}

function renderAudienceAlert(payload) {
  const layer = document.getElementById("audienceAlertLayer");
  const nurseryLayer = document.getElementById("audienceNurseryLayer");
  if (!layer) return;
  const messageAlert = payload?.schema === "ems.alert-layer.v1" ? payload.messageAlert : payload;
  const nurseryAlerts = payload?.schema === "ems.alert-layer.v1" ? payload.nurseryAlerts || [] : [];
  layer.hidden = !messageAlert;
  layer.style.backgroundColor = messageAlert?.backgroundColor || "#7a1010";
  layer.style.color = messageAlert?.textColor || "#ffffff";
  const identifier = document.getElementById("audienceAlertIdentifier");
  const text = document.getElementById("audienceAlertText");
  if (identifier) {
    identifier.textContent = messageAlert?.title || "";
    identifier.hidden = !identifier.textContent;
  }
  if (text) {
    text.textContent = resolveAlertTokens(messageAlert?.message, messageAlert?.tokenDefinitions, Date.now());
    const scheduledTickerId = audienceTickerId(messageAlert);
    requestAnimationFrame(() => {
      const currentPayload = audienceCompositorState.layers.alert;
      const currentMessage = currentPayload?.schema === "ems.alert-layer.v1"
        ? currentPayload.messageAlert
        : currentPayload;
      if (audienceTickerId(currentMessage) !== scheduledTickerId) return;
      updateAudienceTickerMotion(layer, text, messageAlert);
    });
  }
  if (nurseryLayer) {
    nurseryLayer.replaceChildren();
    nurseryLayer.hidden = nurseryAlerts.length === 0;
    for (const nursery of nurseryAlerts) {
      const chip = document.createElement("span");
      chip.className = "audience-nursery-chip";
      chip.textContent = nursery.identifier;
      chip.style.backgroundColor = nursery.backgroundColor || "#7a1010";
      chip.style.color = nursery.textColor || "#ffffff";
      nurseryLayer.appendChild(chip);
    }
  }
}

function renderLiveBackground(payload) {
  const layer = document.getElementById("liveBackgroundLayer");
  const image = document.getElementById("liveBackgroundImage");
  const backgroundVideo = document.getElementById("liveBackgroundVideo");
  if (!layer || !image || !backgroundVideo) return;
  layer.classList.remove("is-visible");
  layer.classList.toggle("is-cut", payload?.transition === "cut");
  layer.style.transitionDuration = `${Math.max(0, Number(payload?.durationMs) || 0)}ms`;
  image.hidden = true;
  backgroundVideo.hidden = true;
  backgroundVideo.pause();
  backgroundVideo.removeAttribute("src");
  image.removeAttribute("src");
  if (!payload?.sourceUrl) {
    layer.hidden = true;
    document.body.classList.remove("has-live-background");
    return;
  }
  const target = payload.kind === "image" ? image : backgroundVideo;
  target.style.objectFit = payload.fit === "contain" ? "contain" : "cover";
  target.src = payload.sourceUrl;
  target.hidden = false;
  if (target === backgroundVideo) {
    backgroundVideo.muted = true;
    backgroundVideo.loop = true;
    void backgroundVideo.play().catch((error) => {
      ipcRenderer.send("media-window-error", `Live background playback failed: ${error?.message || error}`);
    });
  }
  layer.hidden = false;
  document.body.classList.add("has-live-background");
  requestAnimationFrame(() => layer.classList.add("is-visible"));
}

// Undefined until the first snapshot or live command for this window.
let outputBackgroundOnly;
function applyOutputBackgroundOnly(active) {
  if (outputBackgroundOnly === active) return;
  outputBackgroundOnly = active;
  document.body.classList.toggle("slide-background-only", active);
  if (isLowerThirdOutput) return;
  pptxMediaLoad?.viewer?.setBackgroundOnly(active);
  // A transition can retain foreground pixels from before the toggle.
  audienceTransitions?.cut();
  observeProjectedSong(textPresentationState.lastMessage, true);
}

async function initializeOutputBackgroundOnly() {
  const active = await ipcRenderer.invoke("get-live-background-only");
  // Listeners are already installed. A toggle delivered while the snapshot
  // was in flight owns the newer state, including an explicit restore.
  if (outputBackgroundOnly === undefined) applyOutputBackgroundOnly(active === true);
}

function renderAudienceLayer(layer) {
  if (layer === "base") {
    const transparent = audienceCompositorState.layers.base?.transparent === true;
    const wasTransparent = document.body.classList.contains("is-transparent-output");
    document.body.classList.toggle("is-transparent-output", transparent);
    if (transparent) {
      audienceTransitions?.cut();
    } else if (wasTransparent) {
      audienceTransitions?.invalidate?.();
    }
  }
  if (layer === "media") renderLiveBackground(audienceCompositorState.layers.media);
  if (layer === "alert") renderAudienceAlert(audienceCompositorState.layers.alert);
  if (layer === "hold") {
    applyOutputHold(audienceCompositorState.layers.hold || { mode: "none", transitionDurationMs: 350 });
  }
  if (layer === "backgroundOnly") {
    applyOutputBackgroundOnly(audienceCompositorState.layers.backgroundOnly?.active === true);
  }
  if (layer === "clearText") {
    const textCanvas = document.getElementById("textCanvas");
    // Song and scripture clear by sending a payload with its text objects
    // removed. Hiding the whole canvas would also hide the background and the
    // non-text graphics that must remain visible. PowerPoint text is removed
    // inside the slide frame, which leaves pictures and shapes on screen.
    if (textCanvas) textCanvas.style.visibility = "";
    syncPptxLiveTextClear();
    observeProjectedSong(textPresentationState.lastMessage, true);
  }
}

ipcRenderer.on("lower-third-background-only", (_event, active) => {
  if (isLowerThirdOutput) applyOutputBackgroundOnly(active === true);
});

ipcRenderer.on("audience-output-command", (_event, command) => {
  try {
    const result = applyOutputCommand(audienceCompositorState, command);
    audienceCompositorState = result.state;
    if (result.applied) renderAudienceLayer(command.layer);
    ipcRenderer.send("audience-output-ack", outputAcknowledgement(command, result.applied, result.applied ? "" : result.reason));
  } catch (error) {
    ipcRenderer.send("audience-output-ack", outputAcknowledgement(command, false, error?.message || error));
  }
});

ipcRenderer.on("audience-enter-alert-only", () => {
  ++slipstreamActivationGeneration;
  document.body.classList.add("is-transparent-output");
  audienceTransitions?.cut();
  stageAudiencePeerHost.close({ notify: false });
  teardownAudienceContent();
});

setInterval(() => {
  const payload = audienceCompositorState.layers.alert;
  const message = payload?.schema === "ems.alert-layer.v1" ? payload.messageAlert : payload;
  if (message && /\{\{/.test(message.message || "")) renderAudienceAlert(payload);
}, 1000);

window.addEventListener("resize", () => {
  const payload = audienceCompositorState.layers.alert;
  if (payload) renderAudienceAlert(payload);
});

function installICPHandlers() {
  if (ipcHandlersInstalled) return;
  ipcHandlersInstalled = true;

  ipcRenderer.on("timeGoto-message", function (evt, message) {
    if (
      streamActsAsLiveEdge ||
      isText ||
      isPptx ||
      isImg ||
      !message ||
      !Number.isFinite(message.currentTime) ||
      !Number.isFinite(message.timestamp)
    ) {
      return;
    }
    // A source swap applies its own cue start time. Positions mirrored from the
    // control preview describe the clip that was loaded when they were sent, so
    // honouring them here would overwrite that cue seek with a stale position.
    if (playbackSyncPhase === "stabilizing") {
      return;
    }

    const localTs = performance.now();
    const now = Date.now();
    const travelTime = now - message.timestamp;
    const sourceGeneration = videoSourceGeneration;

    const adjustedTime = message.currentTime + travelTime * 0.001;
    requestAnimationFrame(() => {
      // The write is deferred a frame, which is long enough for a queue advance
      // to have swapped the source and seeked it to the new clip's cue point.
      if (sourceGeneration !== videoSourceGeneration) return;
      video.currentTime =
        adjustedTime + (performance.now() - localTs) * 0.001;
      explicitSeekRevision++;
    });
  });

  ipcRenderer.on("play-ctl", async function (event, cmd) {
    if (cmd == "pause") {
      markPlaybackStateStable();
      markNextPauseSyncExplicit();
      video.pause();
      playbackStateUpdate();
    } else if (cmd == "play") {
      await playVideoWithStartupBuffer(null);
    }
  });

  ipcRenderer.on("vlcl", function (evt, message) {
    video.volume = message;
  });

  ipcRenderer.on("slipstream", async (event, data) => {
    await applySlipstream(data);
  });

  ipcRenderer.on("media-preview-rtc-signal", (event, message) => {
    void handlePreviewRtcSignal(event, message);
  });

  window.addEventListener("pagehide", () => {
    closePreviewRtcPeer();
  });
}

async function showPptxSlideInMediaWindow(index, transition = null, clicks = 0, live = true, triggers = []) {
  const load = pptxMediaLoad;
  if (!ownsPptxMediaLoad(load) || !Number.isInteger(index) || index < 0) return false;
  if (load.ready && load.viewer.slideCount > 0) {
    index = Math.min(index, load.viewer.slideCount - 1);
  }
  load.slideIndex = index;
  clicks = Number.isSafeInteger(clicks) && clicks >= -1 ? clicks : 0;
  load.clicks = clicks;
  load.triggers = triggers;
  load.transition = transition;
  const revision = ++load.slideRevision;
  if (!load.ready) {
    load.releaseOpeningTriggers?.();
    return false;
  }
  const viewer = load.viewer;
  const ownsSlide = () => ownsPptxMediaLoad(load) && load.slideRevision === revision;
  load.latestRender = load.queue.run(async () => {
    if (!ownsSlide()) return false;
    const opening = !Number.isInteger(load.committedSlide);
    try {
      await viewer.renderSlide(index, clicks, live && !opening, triggers, ownsSlide);
    } catch (error) {
      if (!ownsSlide()) return false;
      throw error;
    }
    if (!ownsSlide()) return false;
    load.host.style.visibility = "";
    pptxCurrentSlide = index;
    if (load.committedSlide !== index) publishStageLocalMedia("pptx", load.file, index);
    load.committedSlide = index;
    if (opening) applySlideTransition(load.canvas, transition);
    return true;
  });
  return load.latestRender;
}

function installPptxIpcHandlers() {
  if (pptxIpcHandlersInstalled) return;
  pptxIpcHandlersInstalled = true;
  ipcRenderer.on("pptx-goto-slide", (event, data) => {
    if (
      typeof data?.slideIndex === "number" &&
      isPptx &&
      (!data?.playbackId || data.playbackId === projectionTargetPlaybackId()) &&
      (!data?.filePath || data.filePath === mediaFile)
    ) {
      void showPptxSlideInMediaWindow(data.slideIndex, data.transition, data.clickCount, data.live !== false, data.triggers).catch(() => {});
    }
  });
}

function sendRemainingTime(video) {
  let lastTime = 0; // Last time the message was sent
  let frameId = 0;
  const interval = 1000 / 30; // Set the interval for 30 updates per second
  const shouldRun = () =>
    Boolean(
      video &&
        !video.paused &&
        !video.ended &&
        !streamActsAsLiveEdge &&
        !isText &&
        !isImg &&
        !isPptx,
    );
  const stop = () => {
    if (!frameId) return;
    cancelAnimationFrame(frameId);
    frameId = 0;
  };
  const send = () => {
    frameId = 0;
    if (!shouldRun()) return;
    const currentTime = performance.now();
    // Update only if at least 33.33 milliseconds have passed. Skip live-edge
    // streams: this loop is installed once for the window's lifetime, so a
    // slipstream into a true live stream must not start emitting bogus
    // (Infinity-duration) remaining-time updates.
    if (!pendingSlipstream && currentTime - lastTime > interval) {
      const duration = video.duration;
      const playbackTime = video.currentTime;
      const timestamp = Date.now() + (currentTime - performance.now());
      sendTimeRemainingTick(duration, playbackTime, timestamp, mediaFile);
      // The control preview receives these clock samples over its existing
      // port. The stage has its own silent local player and PID follower.
      if (!isLowerThirdOutput) {
        ipcRenderer.send("stage-local-playback", {
          currentTime: playbackTime, playing: true, syncPhase: playbackSyncPhase,
          playbackId: audiencePlaybackId, audienceSessionId,
          sourceGeneration: videoSourceGeneration,
        });
      }
      lastTime = currentTime;
    }
    frameId = requestAnimationFrame(send);
  };
  const start = () => {
    if (!frameId && shouldRun()) {
      frameId = requestAnimationFrame(send);
    }
  };
  globalThis._emsStopRemainingTime = stop;
  video.addEventListener?.("play", start);
  video.addEventListener?.("playing", start);
  video.addEventListener?.("pause", stop);
  video.addEventListener?.("ended", stop);
  video.addEventListener?.("emptied", stop);
  start();
}

function pauseMediaSessionHandler() {
  markPlaybackStateStable();
  markNextPauseSyncExplicit();
  ipcRenderer.send("remoteplaypause", true);
  video.pause();
  playbackStateUpdate();
}

function playMediaSessionHandler() {
  ipcRenderer.send("remoteplaypause", false);
  void playVideoWithStartupBuffer(null);
}

function matchYouTubeUrl(url) {
  if (typeof url !== "string" || url.length === 0) return false;
  if (/^[\w-]{11}$/.test(url.trim())) return true;
  try {
    const u = new URL(url.includes("://") ? url : `https://${url}`);
    const h = u.hostname.replace(/^www\./, "").toLowerCase();
    return (
      h === "youtu.be" ||
      h === "youtube.com" ||
      h === "m.youtube.com" ||
      h === "music.youtube.com"
    );
  } catch {
    return false;
  }
}

function playbackStateUpdate(options = {}) {
  // A true live-edge stream has no meaningful preview mirror; don't forward its
  // play/pause state (these listeners persist for the window's lifetime and may
  // still be attached from an earlier non-stream clip).
  if (streamActsAsLiveEdge) return;
  const positionIntent =
    options?.positionIntent === "explicit-seek" ? "explicit-seek" : undefined;
  const playbackState = {
    currentTime: video.currentTime,
    playing: !video.paused,
    syncPhase: playbackSyncPhase,
    pauseIntent: consumePauseSyncIntent(),
    ...(positionIntent ? { positionIntent } : {}),
    playbackId: projectionTargetPlaybackId(),
    audienceSessionId,
    sourceGeneration: videoSourceGeneration,
  };
  if (pendingSlipstream) pendingSlipstream.playbackState = playbackState;
  else ipcRenderer.send("playback-state-change", playbackState);
  if (strtvl != null) {
    video.volume = strtvl;
    strtvl = null;
  }
}

/**
 * Media Session seek actions originate in the projection renderer, whose
 * video is the authoritative transport. Apply the position there first, then
 * publish an explicit one-shot position intent so the control mirror follows
 * even when it is already paused.
 */
function seekProjectionMediaFromSession(requestedTime) {
  if (
    !video ||
    streamActsAsLiveEdge ||
    isText ||
    isPptx ||
    isImg ||
    !Number.isFinite(requestedTime) ||
    !Number.isFinite(video.duration) ||
    video.duration <= 0
  ) {
    return false;
  }

  const target = Math.max(0, Math.min(video.duration, requestedTime));
  try {
    video.currentTime = target;
    explicitSeekRevision++;
  } catch {
    return false;
  }
  playbackStateUpdate({ positionIntent: "explicit-seek" });
  return true;
}

/**
 * Install the media-session controls, playback-state listeners, remaining-time
 * reporting and end-of-media handling on the shared <video> element. Safe to
 * call from any entry point (initial load or a slipstream transition) — the
 * guard ensures the listeners are only attached once, while the persistent
 * handlers always read the current `mediaFile` / `loopFile` globals.
 */
function bindProjectionVideoEndHandler() {
  if (!video) return;
  const playbackId = projectionTargetPlaybackId();
  const endedMediaFile = mediaFile;
  const sourceGeneration = videoSourceGeneration;
  video.onended = function onEnded() {
    // A short clip can end while we are still waiting for its first frame.
    if (pendingSlipstream?.playbackId === playbackId && sourceGeneration === videoSourceGeneration) {
      pendingSlipstream.onEnded = onEnded;
      return;
    }
    // An ended task queued for the outgoing resource can run after a source
    // replacement. Require both the captured source identity and the element's
    // current end-of-clip state before it is allowed to advance the schedule.
    // A seek to the final position between the end being reached and this
    // task running (e.g. a mirrored timeGoto from the control window) leaves
    // `video.ended` false, so the position is checked as well.
    if (
      sourceGeneration !== videoSourceGeneration ||
      playbackId !== audiencePlaybackId ||
      !projectionVideoAtEnd(video)
    ) {
      return;
    }
    tracePlayback(
      "video.onended",
      "file=" + endedMediaFile,
      "loopFile=" + loopFile,
      "video.loop=" + video.loop,
      "t=" + video.currentTime,
      "dur=" + video.duration,
      "playbackId=" + playbackId,
    );
    if (loopFile || video.loop) return;
    // Keep the final decoded video frame on #audienceBackground when the GPU
    // compositor is active so an auto-advance slipstream blends out of the
    // video's last frame rather than cutting to black first.
    if (typeof audienceTransitions === "undefined" || !audienceTransitions) {
      setProjectionVideoVisible(false);
    }
    ipcRenderer.send("media-playback-ended", {
      mediaFile: endedMediaFile,
      playbackId,
      audienceSessionId,
      sourceGeneration,
    });
  };
}

function installVideoPlaybackWiring() {
  if (!video) return;
  bindProjectionVideoEndHandler();
  if (videoPlaybackWiringInstalled) return;
  videoPlaybackWiringInstalled = true;

  navigator.mediaSession.setActionHandler("play", playMediaSessionHandler);
  navigator.mediaSession.setActionHandler("pause", pauseMediaSessionHandler);
  navigator.mediaSession.setActionHandler("seekbackward", (details = {}) => {
    const offset = Number.isFinite(details.seekOffset)
      ? Math.max(0, details.seekOffset)
      : 10;
    seekProjectionMediaFromSession(video.currentTime - offset);
  });
  navigator.mediaSession.setActionHandler("seekforward", (details = {}) => {
    const offset = Number.isFinite(details.seekOffset)
      ? Math.max(0, details.seekOffset)
      : 10;
    seekProjectionMediaFromSession(video.currentTime + offset);
  });
  navigator.mediaSession.setActionHandler("seekto", (details) => {
    seekProjectionMediaFromSession(details?.seekTime);
  });

  video.addEventListener("play", playbackStateUpdate);
  video.addEventListener("pause", playbackStateUpdate);
  video.addEventListener("playing", (event) => {
    markPlaybackStateStable();
    playbackStateUpdate(event);
  });

  sendRemainingTime(video);
  video.addEventListener("pause", () => {
    // A natural end fires `pause` immediately before `ended`. Writing
    // currentTime here (even to the position it already has) starts a seek,
    // and Chromium reports `video.ended === false` while that seek is pending,
    // so the ended handler below saw a "not ended" element and dropped the
    // end-of-clip IPC that drives schedule auto-advance. Only snap a pause the
    // operator made just short of the end.
    if (projectionVideoAtEnd(video) || video.seeking) return;
    if (video.duration - video.currentTime < 0.1) {
      video.currentTime = video.duration;
    }
  });
}

/**
 * True when the projection clip has played to its end. `ended` alone is not
 * enough: a seek that lands on the final position (including a same-position
 * write) clears it even though the clip is finished.
 */
function projectionVideoAtEnd(mediaEl) {
  if (!mediaEl) return false;
  if (mediaEl.ended) return true;
  const duration = mediaEl.duration;
  return Number.isFinite(duration) && duration > 0 && mediaEl.currentTime >= duration;
}

const DEFAULT_TEXT_PRESENTATION = Object.freeze({
  text: "",
  color: "#ffffff",
  fontSize: SCRIPTURE_BODY_FONT_SIZE,
  autosizeMode: SCRIPTURE_DEFAULT_AUTOSIZE_MODE,
  minFontSize: SCRIPTURE_MIN_BODY_FONT_SIZE,
  autoSplit: true,
  autosizeGroupFontSize: undefined,
  fontFamily: SCRIPTURE_FONT_FAMILY,
  fontWeight: SCRIPTURE_FONT_WEIGHT,
  lineHeight: SCRIPTURE_LINE_HEIGHT,
  referenceFontSize: SCRIPTURE_REFERENCE_FONT_SIZE,
  attributionText: "",
  copyrightText: "",
  backgroundColor: "#000000",
  backgroundImage: "",
  backgroundVideo: "",
  backgroundVideoSync: null,
  chromaKeyColor: "#00ff00",
  outputRole: "",
  bodyText: "",
  referenceText: "",
  referenceColor: "",
  referenceTextShadow: "",
  fullBodyText: "",
  look: SCRIPTURE_LOOK_FULLSCREEN,
  lowerThirdSegments: [],
  lowerThirdSegmentIndex: 0,
  lowerThirdSegmentCount: 0,
  transition: null,
  position: {
    vertical: "center",
    horizontal: "center",
  },
});

const textPresentationState = {
  backgroundVideo: "",
  contentSignature: "",
  lastMessage: null,
  signature: "",
};
let textPresentationResizeFrame = 0;
let textPresentationResizeObserver = null;

function normalizeScriptureLook(value) {
  return value === SCRIPTURE_LOOK_LOWER_THIRD
    ? SCRIPTURE_LOOK_LOWER_THIRD
    : SCRIPTURE_LOOK_FULLSCREEN;
}

function normalizeScriptureAutosizeMode(value) {
  if (value === SCRIPTURE_AUTOSIZE_NONE) return SCRIPTURE_AUTOSIZE_NONE;
  if (value === SCRIPTURE_AUTOSIZE_NORMALIZE) return SCRIPTURE_AUTOSIZE_NORMALIZE;
  return SCRIPTURE_AUTOSIZE_FIT;
}

function normalizeScriptureFontSize(value, fallback = SCRIPTURE_BODY_FONT_SIZE) {
  const numeric = Number(value);
  const resolved = Number.isFinite(numeric) ? numeric : fallback;
  return Math.max(
    SCRIPTURE_ABSOLUTE_MIN_BODY_FONT_SIZE,
    Math.min(160, Math.round(resolved)),
  );
}

function normalizeScriptureMinFontSize(value, preferredFontSize = SCRIPTURE_BODY_FONT_SIZE) {
  const preferred = normalizeScriptureFontSize(preferredFontSize);
  const numeric = Number(value);
  const resolved = Number.isFinite(numeric) ? numeric : SCRIPTURE_MIN_BODY_FONT_SIZE;
  return Math.max(
    SCRIPTURE_ABSOLUTE_MIN_BODY_FONT_SIZE,
    Math.min(preferred, Math.round(resolved)),
  );
}

function scriptureLowerThirdFontSize(fontSize) {
  const base = Number.isFinite(fontSize) ? fontSize : SCRIPTURE_BODY_FONT_SIZE;
  return Math.max(26, Math.min(40, Math.round(base * 0.56)));
}

const SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND = "#101010";

function resolveLowerThirdFontSize(message = {}) {
  if (Number.isFinite(message.lowerThirdFontSize)) {
    return Math.max(20, Math.min(80, Math.round(message.lowerThirdFontSize)));
  }
  if (Number.isFinite(message.fontSize)) {
    return scriptureLowerThirdFontSize(message.fontSize);
  }
  return 40;
}

function resolveLowerThirdFontFamily(message = {}) {
  const value = message.lowerThirdFontFamily || message.fontFamily || SCRIPTURE_FONT_FAMILY;
  return typeof value === "string" && value.trim() ? value : SCRIPTURE_FONT_FAMILY;
}

function applyLowerThirdBarBackground(box, message = {}) {
  if (!box) return;
  // The resolved theme is authoritative for whether a plate exists. Some
  // live-update paths retain legacy flat plate fields from the Bible designer;
  // without this guard those stale values can keep a black plate on the real
  // output even though Theme Manager and the operator preview show it disabled.
  const backingPlateDisabled = !lowerThirdBackingPlateIsEnabled(message);
  const barColor = backingPlateDisabled
    ? "transparent"
    : message.lowerThirdBarBackgroundColor || SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND;
  const barImage = backingPlateDisabled ? "" : message.lowerThirdBarBackgroundImage || "";
  const barVideo = backingPlateDisabled ? "" : message.lowerThirdBarBackgroundVideo || "";

  box.style.backgroundColor = barColor;

  let video = box.querySelector(".scripture-render__bar-video");
  if (barVideo) {
    box.style.backgroundImage = "";
    box.style.backgroundSize = "";
    box.style.backgroundPosition = "";
    if (!video) {
      video = document.createElement("video");
      video.className = "scripture-render__bar-video";
      video.autoplay = true;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      box.prepend(video);
    }
    if (video.getAttribute("src") !== barVideo) {
      video.setAttribute("src", barVideo);
      video.load();
    }
    video.hidden = false;
    void video.play().catch(() => {});
    return;
  }

  if (video) {
    video.pause();
    video.removeAttribute("src");
    video.hidden = true;
  }

  if (barImage) {
    box.style.backgroundImage = appCssUrl(barImage);
    box.style.backgroundSize = "cover";
    box.style.backgroundPosition = "center";
    return;
  }

  box.style.backgroundImage = "";
  box.style.backgroundSize = "";
  box.style.backgroundPosition = "";
}

function scriptureColorToRgb(value) {
  const color = String(value || "").trim();
  const hexMatch = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      return {
        r: Number.parseInt(hex[0] + hex[0], 16),
        g: Number.parseInt(hex[1] + hex[1], 16),
        b: Number.parseInt(hex[2] + hex[2], 16),
      };
    }
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
    };
  }
  const rgbMatch = color.match(
    /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+[\d.]+)?\s*\)$/i,
  );
  if (!rgbMatch) return null;
  return {
    r: Math.max(0, Math.min(255, Number.parseInt(rgbMatch[1], 10))),
    g: Math.max(0, Math.min(255, Number.parseInt(rgbMatch[2], 10))),
    b: Math.max(0, Math.min(255, Number.parseInt(rgbMatch[3], 10))),
  };
}

function scriptureRelativeLuminance({ r, g, b }) {
  const channel = (value) => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function scriptureReferencePresentationForBackground(backgroundColor, options = {}) {
  if (options.forceLight === true) {
    return {
      color: SCRIPTURE_REFERENCE_LIGHT_COLOR,
      shadow: SCRIPTURE_REFERENCE_LIGHT_SHADOW,
    };
  }
  const rgb = scriptureColorToRgb(backgroundColor);
  if (!rgb) {
    return {
      color: SCRIPTURE_REFERENCE_LIGHT_COLOR,
      shadow: SCRIPTURE_REFERENCE_LIGHT_SHADOW,
    };
  }
  const isLightBackground =
    scriptureRelativeLuminance(rgb) >= SCRIPTURE_REFERENCE_LIGHT_BACKGROUND_LUMINANCE;
  return isLightBackground
    ? {
        color: SCRIPTURE_REFERENCE_DARK_COLOR,
        shadow: SCRIPTURE_REFERENCE_DARK_SHADOW,
      }
    : {
        color: SCRIPTURE_REFERENCE_LIGHT_COLOR,
        shadow: SCRIPTURE_REFERENCE_LIGHT_SHADOW,
      };
}

function applyScriptureRenderVariables(el, message) {
  if (!el) return;
  const look = normalizeScriptureLook(message.look);
  const bodyFontSize = normalizeScriptureFontSize(
    message.fontSize,
    SCRIPTURE_BODY_FONT_SIZE,
  );
  const lowerThirdFontSize = resolveLowerThirdFontSize(message);
  const referenceFontSize = Math.max(
    14,
    Math.round(message.referenceFontSize || SCRIPTURE_REFERENCE_FONT_SIZE),
  );
  const attributionFontSize = Math.max(12, Math.round(referenceFontSize * 0.42));
  el.style.setProperty("--scripture-font-size", `${bodyFontSize}px`);
  el.style.setProperty(
    "--scripture-lower-third-font-size",
    `${lowerThirdFontSize}px`,
  );
  // Chroma output geometry stays on whole device-independent pixels. This
  // avoids adding a second fractional resampling pass around text baselines.
  el.style.setProperty(
    "--lower-third-body-line-height",
    `${snapToDevicePixel(lowerThirdFontSize * 1.18)}px`,
  );
  el.style.setProperty(
    "--lower-third-reference-margin",
    `${snapToDevicePixel(lowerThirdFontSize * 0.4)}px`,
  );
  el.style.setProperty(
    "--lower-third-attribution-margin",
    `${snapToDevicePixel(lowerThirdFontSize * 0.15)}px`,
  );
  el.style.setProperty(
    "--scripture-lower-third-backdrop",
    message.lowerThirdBarBackgroundColor || SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
  );
  el.style.setProperty("--scripture-reference-font-size", `${referenceFontSize}px`);
  el.style.setProperty("--scripture-attribution-font-size", `${attributionFontSize}px`);
  el.style.setProperty("--scripture-line-height", `${message.lineHeight || SCRIPTURE_LINE_HEIGHT}`);
  el.style.setProperty("--scripture-font-weight", `${message.fontWeight || SCRIPTURE_FONT_WEIGHT}`);
  el.style.setProperty(
    "--scripture-color",
    look === SCRIPTURE_LOOK_LOWER_THIRD
      ? message.lowerThirdColor || message.color || "#ffffff"
      : message.color || "#ffffff",
  );
  const referencePresentation = scriptureReferencePresentationForBackground(
    message.backgroundColor,
    {
      forceLight:
        look === SCRIPTURE_LOOK_LOWER_THIRD ||
        Boolean(message.backgroundImage || message.backgroundVideo || message.backgroundPath),
    },
  );
  el.style.setProperty(
    "--scripture-reference-color",
    message.referenceColor || referencePresentation.color,
  );
  el.style.setProperty(
    "--scripture-reference-shadow",
    message.referenceTextShadow || referencePresentation.shadow,
  );
  el.style.fontFamily =
    look === SCRIPTURE_LOOK_LOWER_THIRD
      ? resolveLowerThirdFontFamily(message)
      : message.fontFamily || SCRIPTURE_FONT_FAMILY;
}

function snapToDevicePixel(value) {
  const scale = Number(window.devicePixelRatio) || 1;
  return Math.round(value * scale) / scale;
}

function lowerThirdBackingPlateIsEnabled(message = {}) {
  if (message.clearLowerThird === true) return false;
  if (typeof message.lowerThirdBackingPlateEnabled === "boolean") {
    return message.lowerThirdBackingPlateEnabled;
  }
  if (typeof message.resolvedTheme?.backdrop?.enabled === "boolean") {
    return message.resolvedTheme.backdrop.enabled;
  }
  if (message.lowerThirdBarBackgroundImage || message.lowerThirdBarBackgroundVideo) {
    return true;
  }
  const color = String(
    message.lowerThirdBarBackgroundColor || SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
  ).trim();
  if (!color || color.toLowerCase() === "transparent") return false;
  const rgba = color.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)$/i);
  return !rgba || Number(rgba[1]) > 0;
}

function applyLowerThirdChromaPolicy(textContent, enabled, message = {}) {
  if (!textContent) return;
  textContent.classList.toggle("chroma-edge-optimized", enabled);
  const opaquePlate = enabled && lowerThirdBackingPlateIsEnabled(message);
  textContent.classList.toggle("chroma-edge-no-plate", enabled && !opaquePlate);
  textContent.classList.toggle("chroma-edge-opaque-plate", opaquePlate);
  if (!enabled) {
    textContent.style.removeProperty("--lower-third-side-padding");
    textContent.style.removeProperty("--lower-third-bottom-padding");
    return;
  }
  textContent.style.setProperty(
    "--lower-third-side-padding",
    `${snapToDevicePixel(window.innerWidth * 0.04)}px`,
  );
  textContent.style.setProperty(
    "--lower-third-bottom-padding",
    `${snapToDevicePixel(window.innerHeight * 0.08)}px`,
  );
  const morphology = document.querySelector("#ems-chroma-text-edge feMorphology");
  if (morphology) {
    const scale = Number(window.devicePixelRatio) || 1;
    morphology.setAttribute("radius", String(0.75 / scale));
  }
}

function scriptureReferenceSizeForBody(bodyFontSize, baseReferenceSize, baseBodySize) {
  const referenceScale = baseReferenceSize / Math.max(1, baseBodySize);
  return Math.max(
    SCRIPTURE_MIN_REFERENCE_FONT_SIZE,
    Math.round(bodyFontSize * referenceScale),
  );
}

function setFullscreenScriptureRenderFontSize(
  render,
  bodyFontSize,
  baseReferenceSize,
  baseBodySize,
) {
  const referenceFontSize = scriptureReferenceSizeForBody(
    bodyFontSize,
    baseReferenceSize,
    baseBodySize,
  );
  render.style.setProperty("--scripture-font-size", `${bodyFontSize}px`);
  render.style.setProperty("--scripture-reference-font-size", `${referenceFontSize}px`);
  render.style.setProperty(
    "--scripture-attribution-font-size",
    `${Math.max(12, Math.round(referenceFontSize * 0.42))}px`,
  );
  return referenceFontSize;
}

function scriptureRenderBoxFits(render, box, maxHeight) {
  const boxBounds = box.getBoundingClientRect();
  const availableWidth = Math.max(1, box.clientWidth || boxBounds.width || render.clientWidth);
  return boxFitsMeasurement(
    { width: box.scrollWidth, height: box.scrollHeight },
    { width: availableWidth, height: maxHeight },
  );
}

function findLargestFittingScriptureFontSize(
  render,
  box,
  maxHeight,
  minBodySize,
  maxBodySize,
  applyCandidate,
) {
  const result = findLargestFittingFontSize({
    minFontSize: minBodySize,
    maxFontSize: maxBodySize,
    bounds: { width: Number.POSITIVE_INFINITY, height: maxHeight },
    measureAt: (candidate) => {
      applyCandidate(candidate);
      return { candidate };
    },
    fits: () => scriptureRenderBoxFits(render, box, maxHeight),
  });
  applyCandidate(result.fontSize);
  return result.fontSize;
}

function fitFullscreenScriptureRender(render, message) {
  if (!render || normalizeScriptureLook(message?.look) !== SCRIPTURE_LOOK_FULLSCREEN) return;
  const box = render.querySelector(".scripture-render__box");
  if (!box) return;
  const autosizeMode = normalizeScriptureAutosizeMode(message.autosizeMode);
  const baseBodySize = normalizeScriptureFontSize(
    message.fontSize,
    SCRIPTURE_BODY_FONT_SIZE,
  );
  const baseReferenceSize = Math.max(
    14,
    Math.round(message.referenceFontSize || SCRIPTURE_REFERENCE_FONT_SIZE),
  );
  const minBodySize = normalizeScriptureMinFontSize(message.minFontSize, baseBodySize);
  const renderBounds = render.getBoundingClientRect();
  const maxHeight =
    Math.max(180, render.clientHeight || renderBounds.height || window.innerHeight || 720) *
    SCRIPTURE_FIT_HEIGHT_RATIO;
  const groupFontSize = Number.isFinite(message.autosizeGroupFontSize)
    ? Math.max(
        minBodySize,
        Math.min(baseBodySize, normalizeScriptureFontSize(message.autosizeGroupFontSize)),
      )
    : null;

  const applyCandidate = (fontSize) =>
    setFullscreenScriptureRenderFontSize(
      render,
      fontSize,
      baseReferenceSize,
      baseBodySize,
    );

  const enforceVisibleOutput = (currentSize) => {
    if (scriptureRenderBoxFits(render, box, maxHeight)) return currentSize;
    return findLargestFittingScriptureFontSize(
      render,
      box,
      maxHeight,
      Math.min(TEXT_OUTPUT_HARD_MIN_FONT_SIZE, currentSize),
      currentSize,
      applyCandidate,
    );
  };

  if (message?.resolvedLayout?.measurementMode === "dom") {
    const resolvedSize = Number(message.resolvedLayout.resolvedFontSize);
    const initialSize = Number.isFinite(resolvedSize) ? resolvedSize : baseBodySize;
    applyCandidate(initialSize);
    enforceVisibleOutput(initialSize);
    return message.resolvedLayout;
  }

  if (autosizeMode === SCRIPTURE_AUTOSIZE_NONE) {
    applyCandidate(baseBodySize);
    enforceVisibleOutput(baseBodySize);
    return;
  }

  if (groupFontSize !== null) {
    applyCandidate(groupFontSize);
    if (!scriptureRenderBoxFits(render, box, maxHeight)) {
      const fittedSize = findLargestFittingScriptureFontSize(
        render,
        box,
        maxHeight,
        minBodySize,
        groupFontSize,
        applyCandidate,
      );
      enforceVisibleOutput(fittedSize);
    }
    return;
  }

  const fittedSize = findLargestFittingScriptureFontSize(
    render,
    box,
    maxHeight,
    minBodySize,
    baseBodySize,
    applyCandidate,
  );
  enforceVisibleOutput(fittedSize);
}

function refitCurrentTextPresentation() {
  if (!textPresentationState.lastMessage) return;
  const textContent = document.getElementById("textContent");
  if (!textContent) return;
  applyLowerThirdChromaPolicy(
    textContent,
    isLowerThirdOutput || textPresentationState.lastMessage?.outputRole === "lower-third",
    textPresentationState.lastMessage,
  );
  const objectBodies = textContent.querySelectorAll(
    ".slide-text-output-object__body[data-fit-base-size]",
  );
  if (objectBodies.length > 0) {
    objectBodies.forEach((body) => {
      const box = body.closest(".slide-text-output-object");
      if (!box) return;
      fitTextElementToBox(box, body, {
        baseSize: Number(body.dataset.fitBaseSize),
        minSize: Number(body.dataset.fitMinSize),
        mode: body.dataset.fitMode || "fit",
      });
    });
    return;
  }
  fitFullscreenScriptureRender(textContent, textPresentationState.lastMessage);
}

function scheduleTextPresentationRefit() {
  if (textPresentationResizeFrame) {
    window.cancelAnimationFrame(textPresentationResizeFrame);
  }
  textPresentationResizeFrame = window.requestAnimationFrame(() => {
    textPresentationResizeFrame = window.requestAnimationFrame(() => {
      textPresentationResizeFrame = 0;
      refitCurrentTextPresentation();
    });
  });
}

function scheduleStableTextPresentationRefit() {
  scheduleTextPresentationRefit();
  const fontsReady = document.fonts?.ready;
  if (fontsReady?.then) {
    void fontsReady.then(() => scheduleTextPresentationRefit());
  }
}

function ensureScriptureTextShell(textContent) {
  if (!textContent) return {};
  let box = textContent.querySelector(".scripture-render__box");
  if (!box) {
    textContent.textContent = "";
    box = document.createElement("div");
    box.className = "scripture-render__box";
    const body = document.createElement("div");
    body.id = "textBody";
    body.className = "scripture-render__body";
    const reference = document.createElement("div");
    reference.id = "textReference";
    reference.className = "scripture-render__reference";
    const attribution = document.createElement("div");
    attribution.id = "textAttribution";
    attribution.className = "scripture-render__attribution";
    box.append(body, reference, attribution);
    textContent.appendChild(box);
  }
  if (!box.querySelector(".scripture-render__attribution")) {
    const attribution = document.createElement("div");
    attribution.id = "textAttribution";
    attribution.className = "scripture-render__attribution";
    box.appendChild(attribution);
  }
  return {
    box,
    body: box.querySelector(".scripture-render__body"),
    reference: box.querySelector(".scripture-render__reference"),
    attribution: box.querySelector(".scripture-render__attribution"),
  };
}

function renderTextCopyrightOverlay(textCanvas, copyrightText) {
  const text = String(copyrightText || "").trim();
  let copyright = document.getElementById("songCopyright");
  if (!text) {
    copyright?.remove();
    return;
  }
  if (!textCanvas) return;
  if (!copyright) {
    copyright = document.createElement("div");
    copyright.id = "songCopyright";
    copyright.className = "song-copyright-overlay";
  }
  if (copyright.parentElement !== textCanvas) {
    textCanvas.appendChild(copyright);
  }
  copyright.textContent = text;
  copyright.hidden = false;
}

function renderSlideTextObjectBackground(box, object) {
  const bg = object?.background && typeof object.background === "object" ? object.background : null;
  if (!bg) return;
  const bgEl = document.createElement("div");
  bgEl.className = "slide-text-output-object__background";
  if (bg.type === "color") {
    bgEl.style.backgroundColor = bg.color || "transparent";
  } else if (bg.backgroundVideo) {
    const videoEl = document.createElement("video");
    videoEl.src = bg.backgroundVideo;
    videoEl.autoplay = true;
    videoEl.loop = true;
    videoEl.muted = true;
    videoEl.playsInline = true;
    bgEl.appendChild(videoEl);
    void videoEl.play().catch(() => {});
  } else if (bg.backgroundImage) {
    bgEl.style.backgroundImage = appCssUrl(bg.backgroundImage);
  } else if (bg.path) {
    const src = mediaAssetUrl(bg.path);
    if (bg.type === "video") {
      const videoEl = document.createElement("video");
      videoEl.src = src;
      videoEl.autoplay = true;
      videoEl.loop = true;
      videoEl.muted = true;
      videoEl.playsInline = true;
      bgEl.appendChild(videoEl);
      void videoEl.play().catch(() => {});
    } else {
      bgEl.style.backgroundImage = appCssUrl(src);
    }
  }
  box.appendChild(bgEl);
}

function renderSlideObjects(textContent, objects, message) {
  textContent.textContent = "";
  textContent.classList.add("scripture-render--slide-objects");
  const safeObjects = (Array.isArray(objects) ? objects : [])
    .map((object, index) => ({ object, index }))
    .sort((a, b) => {
      const az = Number.isFinite(a.object?.zIndex) ? a.object.zIndex : 0;
      const bz = Number.isFinite(b.object?.zIndex) ? b.object.zIndex : 0;
      return az === bz ? a.index - b.index : az - bz;
    })
    .map(({ object }) => object);
  for (const object of safeObjects) {
    if (!object || object.hidden === true) continue;
    const kind = object.kind === "image" || object.kind === "shape" ? object.kind : "text";
    const position = object?.textBoxPosition || {};
    const box = document.createElement("div");
    box.className = `slide-text-output-object slide-output-object slide-output-object--${kind}`;
    box.style.left = position.left || "10%";
    box.style.top = position.top || "10%";
    box.style.width = position.width || "80%";
    box.style.height = position.height || "80%";
    box.style.zIndex = String(Number.isFinite(object.zIndex) ? object.zIndex : 0);
    box.style.opacity = String(Math.max(0, Math.min(1, Number.isFinite(Number(object.opacity)) ? Number(object.opacity) : 1)));
    const rotation = Number(object.rotation);
    if (Number.isFinite(rotation) && rotation !== 0) {
      box.style.transform = `rotate(${rotation}deg)`;
    }

    if (kind === "image") {
      const image = object.image && typeof object.image === "object" ? object.image : {};
      const imageRadius = Number(image.radius);
      if (Number.isFinite(imageRadius) && imageRadius > 0) {
        box.style.borderRadius = `${imageRadius}px`;
      }
      const src = image.imageUrl || image.url || image.src || "";
      if (src) {
        const img = document.createElement("img");
        img.className = "slide-output-object__image";
        img.src = src;
        img.alt = "";
        img.draggable = false;
        img.style.objectFit = image.fit === "cover" || image.fit === "fill" ? image.fit : "contain";
        if (Number.isFinite(imageRadius) && imageRadius > 0) {
          img.style.borderRadius = `${imageRadius}px`;
        }
        box.appendChild(img);
      }
      textContent.appendChild(box);
      continue;
    }

    if (kind === "shape") {
      const shape = object.shape && typeof object.shape === "object" ? object.shape : {};
      const shapeEl = document.createElement("div");
      shapeEl.className = "slide-output-object__shape";
      if (shape.type === "ellipse") {
        shapeEl.style.borderRadius = "999px";
      } else if (Number.isFinite(shape.radius) && shape.radius > 0) {
        shapeEl.style.borderRadius = `${shape.radius}px`;
      }
      shapeEl.style.backgroundColor = shape.type === "line" ? "transparent" : (shape.fill || "#ffffff");
      if (shape.stroke || Number.isFinite(shape.strokeWidth)) {
        const strokeWidth = Number.isFinite(shape.strokeWidth) ? shape.strokeWidth : 1;
        shapeEl.style.border = `${strokeWidth}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
      }
      if (shape.type === "line") {
        const strokeWidth = Number.isFinite(shape.strokeWidth) && shape.strokeWidth > 0 ? shape.strokeWidth : 4;
        shapeEl.classList.add("slide-output-object__shape--line");
        shapeEl.style.border = "none";
        shapeEl.style.borderTop = `${strokeWidth}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
      }
      box.appendChild(shapeEl);
      textContent.appendChild(box);
      continue;
    }

    const alignValue = ["left", "center", "right", "justify"].includes(object.align) ? object.align : "center";
    box.style.textAlign = alignValue;
    box.style.alignItems =
      alignValue === "left" ? "flex-start" : alignValue === "right" ? "flex-end" : alignValue === "justify" ? "stretch" : "center";
    box.style.justifyContent =
      object.verticalAlign === "top"
        ? "flex-start"
        : object.verticalAlign === "bottom"
          ? "flex-end"
          : "center";
    const padding = Number(object.padding);
    if (Number.isFinite(padding) && padding > 0) {
      box.style.padding = `${padding}px`;
    }
    const borderRadius = Number(object.borderRadius);
    if (Number.isFinite(borderRadius) && borderRadius > 0) {
      box.style.borderRadius = `${borderRadius}px`;
    }
    const borderWidth = Number(object.borderWidth);
    if (Number.isFinite(borderWidth) && borderWidth > 0 && object.borderColor) {
      box.style.border = `${borderWidth}px solid ${object.borderColor}`;
    }

    renderSlideTextObjectBackground(box, object);

    const body = document.createElement("div");
    body.className = "slide-text-output-object__body";
    const bodyFontSize = normalizeScriptureFontSize(object.fontSize, message.fontSize);
    body.style.color = object.color || message.color || "#ffffff";
    body.style.fontFamily = object.fontFamily || message.fontFamily || SCRIPTURE_FONT_FAMILY;
    body.style.fontSize = `${bodyFontSize}px`;
    body.style.fontWeight = object.fontWeight || message.fontWeight || SCRIPTURE_FONT_WEIGHT;
    body.style.fontStyle = object.fontStyle || "";
    body.style.textDecoration = object.textDecoration || "";
    body.style.lineHeight = String(object.lineHeight || message.lineHeight || SCRIPTURE_LINE_HEIGHT);
    const letterSpacing = Number(object.letterSpacing);
    if (Number.isFinite(letterSpacing) && letterSpacing !== 0) {
      body.style.letterSpacing = `${letterSpacing}em`;
    }
    if (["uppercase", "lowercase", "capitalize", "none"].includes(object.textTransform) && object.textTransform !== "none") {
      body.style.textTransform = object.textTransform;
    }
    if (object.textShadow === false) {
      body.style.textShadow = "none";
    }
    body.innerHTML = renderSongSectionHTML(object.blocks);
    const fitBaseSize = bodyFontSize;
    const fitMinSize = normalizeScriptureFontSize(
      object.minFontSize,
      message.minFontSize || SCRIPTURE_MIN_BODY_FONT_SIZE,
    );
    const fitMode = object.autofit || message.autosizeMode || "fit";
    body.dataset.fitBaseSize = String(fitBaseSize);
    body.dataset.fitMinSize = String(fitMinSize);
    body.dataset.fitMode = fitMode;
    box.appendChild(body);
    textContent.appendChild(box);
    fitTextElementToBox(box, body, {
      baseSize: fitBaseSize,
      minSize: fitMinSize,
      mode: fitMode,
    });
  }
}

function textPresentationSignature(message, bodyText, referenceText, attributionText, copyrightText) {
  const position =
    message && typeof message.position === "object"
      ? message.position
      : DEFAULT_TEXT_PRESENTATION.position;
  return JSON.stringify({
    themeRevision: message.themeRevision || "",
    text: message.text || "",
    bodyText,
    referenceText,
    attributionText,
    copyrightText,
    reference: message.reference || "",
    version: message.version || "",
    book: message.book || "",
    chapter: Number.isFinite(message.chapter) ? message.chapter : 0,
    verse: Number.isFinite(message.verse) ? message.verse : 0,
    verseEnd: Number.isFinite(message.verseEnd) ? message.verseEnd : 0,
    color: message.color || "",
    fontSize: Number.isFinite(message.fontSize) ? message.fontSize : DEFAULT_TEXT_PRESENTATION.fontSize,
    autosizeMode: normalizeScriptureAutosizeMode(message.autosizeMode),
    minFontSize: Number.isFinite(message.minFontSize)
      ? message.minFontSize
      : DEFAULT_TEXT_PRESENTATION.minFontSize,
    autoSplit:
      typeof message.autoSplit === "boolean"
        ? message.autoSplit
        : DEFAULT_TEXT_PRESENTATION.autoSplit,
    autosizeGroupFontSize: Number.isFinite(message.autosizeGroupFontSize)
      ? message.autosizeGroupFontSize
      : 0,
    fontFamily: message.fontFamily || "",
    fontWeight: Number.isFinite(message.fontWeight)
      ? message.fontWeight
      : DEFAULT_TEXT_PRESENTATION.fontWeight,
    lineHeight: Number.isFinite(message.lineHeight)
      ? message.lineHeight
      : DEFAULT_TEXT_PRESENTATION.lineHeight,
    referenceFontSize: Number.isFinite(message.referenceFontSize)
      ? message.referenceFontSize
      : DEFAULT_TEXT_PRESENTATION.referenceFontSize,
    referenceColor: message.referenceColor || "",
    referenceTextShadow: message.referenceTextShadow || "",
    look: normalizeScriptureLook(message.look),
    lowerThirdSegmentIndex: Number.isFinite(message.lowerThirdSegmentIndex)
      ? message.lowerThirdSegmentIndex
      : 0,
    lowerThirdSegmentCount: Number.isFinite(message.lowerThirdSegmentCount)
      ? message.lowerThirdSegmentCount
      : 0,
    lowerThirdSegments: Array.isArray(message.lowerThirdSegments)
      ? message.lowerThirdSegments.map((segment) => segment?.text || segment).join("|")
      : "",
    slideObjects: Array.isArray(message.slideObjects)
      ? message.slideObjects
      : "",
    slideTextObjects: Array.isArray(message.slideTextObjects)
      ? message.slideTextObjects
      : "",
    textBoxPosition: message.textBoxPosition && message.textBoxPosition.left !== undefined 
      ? `${message.textBoxPosition.left},${message.textBoxPosition.top},${message.textBoxPosition.width},${message.textBoxPosition.height}`
      : "",
    backgroundColor: message.backgroundColor || "",
    backgroundImage: message.backgroundImage || "",
    backgroundVideo: message.backgroundVideo || "",
    backgroundPath: message.backgroundPath || "",
    blocks: message.blocks ?? null,
    backdrop: message.resolvedTheme?.backdrop ?? null,
    chromaKeyColor: message.chromaKeyColor || "",
    lowerThirdColor: message.lowerThirdColor || "",
    lowerThirdBackingPlateEnabled: message.lowerThirdBackingPlateEnabled ?? null,
    lowerThirdFontFamily: message.lowerThirdFontFamily || "",
    lowerThirdFontSize: Number.isFinite(message.lowerThirdFontSize)
      ? message.lowerThirdFontSize
      : "",
    lowerThirdBarBackgroundColor: message.lowerThirdBarBackgroundColor || "",
    lowerThirdBarBackgroundImage: message.lowerThirdBarBackgroundImage || "",
    lowerThirdBarBackgroundVideo: message.lowerThirdBarBackgroundVideo || "",
    outputRole: message.outputRole || "",
    vertical: position.vertical || "",
    horizontal: position.horizontal || "",
  });
}

function textPresentationContentSignature(
  message,
  bodyText,
  referenceText,
  attributionText,
  copyrightText,
) {
  return JSON.stringify({
    type: message?.type || "",
    look: normalizeScriptureLook(message?.look),
    bodyText,
    referenceText,
    attributionText,
    copyrightText,
    currentSlideId: message?.currentSlideId || message?.slideId || "",
    lowerThirdSegmentIndex: Number.isFinite(message?.lowerThirdSegmentIndex)
      ? message.lowerThirdSegmentIndex
      : 0,
  });
}

function applyTextCanvasBackground(textCanvas, safeMessage, lowerThirdOutput, look) {
  textCanvas.style.alignItems = safeMessage.position.vertical;
  textCanvas.style.justifyContent = safeMessage.position.horizontal;
  const backgroundSurface = document.getElementById("textBackgroundSurface");
  const useBackgroundPlane =
    Boolean(backgroundSurface) && !lowerThirdOutput && look !== SCRIPTURE_LOOK_LOWER_THIRD;
  if (useBackgroundPlane) {
    backgroundSurface.hidden = false;
    backgroundSurface.style.backgroundColor = safeMessage.backgroundColor;
    backgroundSurface.style.backgroundImage = safeMessage.backgroundImage
      ? appCssUrl(safeMessage.backgroundImage)
      : "";
    textCanvas.style.backgroundColor = "transparent";
    textCanvas.style.backgroundImage = "";
    textCanvas.style.backgroundSize = "";
    textCanvas.style.backgroundPosition = "";
  } else {
    if (backgroundSurface) {
      backgroundSurface.hidden = true;
      backgroundSurface.style.backgroundColor = "";
      backgroundSurface.style.backgroundImage = "";
    }
    textCanvas.style.backgroundColor =
      lowerThirdOutput
        ? safeMessage.chromaKeyColor || "#00ff00"
        : look === SCRIPTURE_LOOK_LOWER_THIRD
        ? "transparent"
        : safeMessage.backgroundColor;
    textCanvas.style.backgroundRepeat = "no-repeat";
    if (!lowerThirdOutput && look !== SCRIPTURE_LOOK_LOWER_THIRD && safeMessage.backgroundImage) {
      textCanvas.style.backgroundImage = appCssUrl(safeMessage.backgroundImage);
      textCanvas.style.backgroundSize = "cover";
      textCanvas.style.backgroundPosition = "center";
    } else {
      textCanvas.style.backgroundImage = "";
      textCanvas.style.backgroundSize = "";
      textCanvas.style.backgroundPosition = "";
    }
  }

  if (lowerThirdOutput || look === SCRIPTURE_LOOK_LOWER_THIRD) {
    const backgroundVideo = document.getElementById("textBackgroundVideo");
    if (backgroundVideo) resetTextBackgroundVideo(backgroundVideo);
  } else {
    applyTextBackgroundVideoState(safeMessage);
  }
}

function seekTextBackgroundVideoToPreview(backgroundVideo, sync, { onlyIfDrifted = false } = {}) {
  if (
    !backgroundVideo ||
    !sync ||
    !Number.isFinite(sync.currentTime) ||
    !Number.isFinite(sync.capturedAt)
  ) {
    return;
  }
  const elapsed = Math.max(0, (Date.now() - sync.capturedAt) * 0.001);
  let target = Math.max(
    0,
    sync.currentTime + elapsed + TEXT_BACKGROUND_VIDEO_LOAD_COMPENSATION_SEC,
  );
  if (Number.isFinite(backgroundVideo.duration) && backgroundVideo.duration > 0) {
    target %= backgroundVideo.duration;
  }
  if (
    onlyIfDrifted &&
    Number.isFinite(backgroundVideo.currentTime) &&
    Math.abs(backgroundVideo.currentTime - target) <= 0.35
  ) {
    return;
  }
  try {
    backgroundVideo.currentTime = target;
  } catch {}
}

function resetTextBackgroundVideo(backgroundVideo, { keepSource = false } = {}) {
  if (!backgroundVideo) return;
  backgroundVideo.pause();
  if (!keepSource) {
    backgroundVideo.removeAttribute("src");
    backgroundVideo.load();
    textPresentationState.backgroundVideo = "";
  }
  backgroundVideo.style.display = "none";
  backgroundVideo.hidden = true;
}

function applyTextBackgroundVideoState(safeMessage) {
  let backgroundVideo = document.getElementById("textBackgroundVideo");
  if (safeMessage.backgroundVideo) {
    if (!backgroundVideo) {
      backgroundVideo = document.createElement("video");
      backgroundVideo.id = "textBackgroundVideo";
      backgroundVideo.autoplay = true;
      backgroundVideo.loop = true;
      backgroundVideo.muted = true;
      backgroundVideo.playsInline = true;
      document.getElementById("audienceBackground").prepend(backgroundVideo);
    }

    const shouldReloadVideo =
      textPresentationState.backgroundVideo !== safeMessage.backgroundVideo ||
      backgroundVideo.getAttribute("src") !== safeMessage.backgroundVideo;
    if (shouldReloadVideo) {
      const expectedVideoUrl = safeMessage.backgroundVideo;
      backgroundVideo.addEventListener(
        "loadedmetadata",
        () => {
          if (textPresentationState.backgroundVideo === expectedVideoUrl) {
            seekTextBackgroundVideoToPreview(backgroundVideo, safeMessage.backgroundVideoSync);
          }
        },
        { once: true },
      );
      backgroundVideo.src = safeMessage.backgroundVideo;
      backgroundVideo.load();
      textPresentationState.backgroundVideo = safeMessage.backgroundVideo;
    } else {
      seekTextBackgroundVideoToPreview(backgroundVideo, safeMessage.backgroundVideoSync, {
        onlyIfDrifted: !backgroundVideo.paused,
      });
    }
    backgroundVideo.hidden = false;
    backgroundVideo.style.display = "block";
    backgroundVideo.muted = true;
    backgroundVideo.defaultMuted = true;
    backgroundVideo.loop = true;
    if (shouldReloadVideo || backgroundVideo.paused) {
      void backgroundVideo.play().catch(() => {});
    }
  } else if (backgroundVideo) {
    resetTextBackgroundVideo(backgroundVideo);
  }
}

function sharesTextBackground(message) {
  // lastMessage and the video element can already describe a pending take.
  if (!message || !isText || audienceTransitions?.hasUnpaintedBackground) return false;
  if (message.backgroundVideo && message.backgroundVideo === textPresentationState.backgroundVideo) {
    return true;
  }
  if (message.backgroundVideo || textPresentationState.backgroundVideo) {
    return false;
  }
  if (document.body.classList.contains("has-live-background")) {
    return true;
  }
  const previous = textPresentationState.lastMessage;
  if (!previous) return false;
  return (
    (message.backgroundImage || "") === (previous.backgroundImage || "") &&
    (message.backgroundColor || "#000000") === (previous.backgroundColor || "#000000")
  );
}

function awaitTextBackgroundMediaReady(message, timeoutMs = 250) {
  if (
    !message ||
    typeof message !== "object" ||
    isLowerThirdOutput ||
    message.outputRole === "lower-third" ||
    normalizeScriptureLook(message.look) === SCRIPTURE_LOOK_LOWER_THIRD
  ) {
    return Promise.resolve();
  }
  const waits = [];
  if (message.backgroundVideo) {
    const backgroundVideo = document.getElementById("textBackgroundVideo");
    if (backgroundVideo) {
      waits.push(waitForMediaElementVideoFrame(backgroundVideo, timeoutMs));
    }
  } else if (message.backgroundImage && typeof Image === "function") {
    const probe = new Image();
    probe.src = message.backgroundImage;
    waits.push(
      Promise.race([
        awaitProjectionImageReady(probe).catch(() => {}),
        new Promise((resolve) => window.setTimeout(resolve, timeoutMs)),
      ]),
    );
  }
  return waits.length ? Promise.all(waits).then(() => {}) : Promise.resolve();
}

function textLockOptionsForMessage(message) {
  const shared = sharesTextBackground(message);
  const explicitLock = Boolean(
    message?.transition?.lockBackground,
  );
  return {
    lockBackground: explicitLock || shared,
    sharedLiveBackground: shared,
  };
}

function applyTextMessage(message, takingItem = false) {
  const textCanvas = document.getElementById("textCanvas");
  const textContent = document.getElementById("textContent");
  const safeMessage =
    message && typeof message === "object"
      ? {
          ...DEFAULT_TEXT_PRESENTATION,
          ...message,
          position: {
            ...DEFAULT_TEXT_PRESENTATION.position,
            ...(message.position || {}),
          },
        }
      : DEFAULT_TEXT_PRESENTATION;

  const lowerThirdOutput = isLowerThirdOutput || safeMessage.outputRole === "lower-third";
  if (!lowerThirdOutput) {
    publishStageLocalMedia("native", "", 0, {
      ...safeMessage,
      outputSize: { width: window.innerWidth, height: window.innerHeight },
    });
  }
  applyLowerThirdChromaPolicy(textContent, lowerThirdOutput, safeMessage);
  const explicitLowerThirdClear = lowerThirdOutput && (
    message == null || message?.clearLowerThird === true
  );
  if (lowerThirdOutput) {
    safeMessage.look = SCRIPTURE_LOOK_LOWER_THIRD;
    safeMessage.backgroundImage = "";
    safeMessage.backgroundVideo = "";
    safeMessage.backgroundPath = "";
  }

  if (explicitLowerThirdClear) {
    const previousMessage = textPresentationState.lastMessage || {};
    const chromaKeyColor =
      safeMessage.chromaKeyColor ||
      previousMessage.chromaKeyColor ||
      previousMessage.backgroundColor ||
      "#00ff00";
    const clearMessage = {
      ...safeMessage,
      clearLowerThird: true,
      text: "",
      bodyText: "",
      fullBodyText: "",
      referenceText: "",
      attributionText: "",
      copyrightText: "",
      blocks: [],
      slideObjects: [],
      slideTextObjects: [],
      lowerThirdSegments: [],
      lowerThirdSegmentIndex: 0,
      lowerThirdSegmentCount: 0,
      lowerThirdBarBackgroundColor: "transparent",
      lowerThirdBarBackgroundImage: "",
      lowerThirdBarBackgroundVideo: "",
      backgroundColor: chromaKeyColor,
      chromaKeyColor,
      transition: { effect: "none", durationMs: 0 },
    };

    clearSlideTransition(textContent);
    clearSlideTransition(textCanvas);
    textContent.replaceChildren();
    textContent.classList.remove("scripture-render--slide-objects", "scripture-render--fullscreen");
    textContent.classList.add("scripture-render--lower-third");
    textContent.dataset.scriptureLook = SCRIPTURE_LOOK_LOWER_THIRD;
    const shell = ensureScriptureTextShell(textContent);
    applyScriptureRenderVariables(textContent, clearMessage);
    applyLowerThirdBarBackground(shell.box, clearMessage);
    if (shell.body) shell.body.textContent = "";
    if (shell.reference) {
      shell.reference.textContent = "";
      shell.reference.hidden = true;
    }
    if (shell.attribution) {
      shell.attribution.textContent = "";
      shell.attribution.hidden = true;
    }
    renderTextCopyrightOverlay(textCanvas, "");
    applyTextCanvasBackground(
      textCanvas,
      clearMessage,
      true,
      SCRIPTURE_LOOK_LOWER_THIRD,
    );
    textPresentationState.signature = "__lower_third_clear__";
    textPresentationState.contentSignature = "__lower_third_clear__";
    textPresentationState.lastMessage = clearMessage;
    return;
  }

  const activeSegment =
    Array.isArray(safeMessage.lowerThirdSegments) &&
    safeMessage.look === SCRIPTURE_LOOK_LOWER_THIRD
      ? safeMessage.lowerThirdSegments[
          Number.isFinite(safeMessage.lowerThirdSegmentIndex)
            ? Math.max(0, Math.trunc(safeMessage.lowerThirdSegmentIndex))
            : 0
        ]
      : null;
  const bodyText =
    (typeof activeSegment?.text === "string" ? activeSegment.text : "") ||
    (typeof activeSegment === "string" ? activeSegment : "") ||
    safeMessage.bodyText ||
    safeMessage.text ||
    "";
  const referenceText = safeMessage.referenceText || "";
  const attributionText = safeMessage.attributionText || "";
  const copyrightText = safeMessage.copyrightText || "";
  const signature = textPresentationSignature(
    safeMessage,
    bodyText,
    referenceText,
    attributionText,
    copyrightText,
  );
  const contentSignature = textPresentationContentSignature(
    safeMessage,
    bodyText,
    referenceText,
    attributionText,
    copyrightText,
  );
  const contentChanged = contentSignature !== textPresentationState.contentSignature;
  const look = lowerThirdOutput
    ? SCRIPTURE_LOOK_LOWER_THIRD
    : normalizeScriptureLook(safeMessage.look);
  const slideObjects =
    !lowerThirdOutput && Array.isArray(safeMessage.slideObjects) && safeMessage.slideObjects.length > 0
      ? safeMessage.slideObjects
      : !lowerThirdOutput && Array.isArray(safeMessage.slideTextObjects)
        ? safeMessage.slideTextObjects
        : [];
  if (signature === textPresentationState.signature) {
    if (normalizeScriptureLook(safeMessage.look) === SCRIPTURE_LOOK_LOWER_THIRD) {
      const backgroundVideo = document.getElementById("textBackgroundVideo");
      if (backgroundVideo) resetTextBackgroundVideo(backgroundVideo);
      const shell = ensureScriptureTextShell(textContent);
      applyLowerThirdBarBackground(shell.box, safeMessage);
    } else {
      applyTextBackgroundVideoState(safeMessage);
    }
    renderTextCopyrightOverlay(textCanvas, copyrightText);
    textPresentationState.lastMessage = { ...safeMessage, look };
    refitCurrentTextPresentation();
    scheduleStableTextPresentationRefit();
    return;
  }
  const isOptionsTransition =
    safeMessage.goLiveState === "options" ||
    safeMessage.goLiveState === "restore-options";
  const hadSharedBackground = sharesTextBackground(safeMessage);
  const reveal =
    (contentChanged || isOptionsTransition) && !takingItem && !lowerThirdOutput && audienceTransitions
      ? outputHoldState.mode !== OUTPUT_HOLD_NONE
        ? () => audienceTransitions.cut()
        : isOptionsTransition
          ? audienceTransitions.begin(OPTIONS_SLIDE_TRANSITION, false)
          : audienceTransitions.begin(
              normalizeSlideTransition(safeMessage.transition),
              textLockOptionsForMessage(safeMessage),
            )
      : null;
  const commitTextReveal = () => {
    if (!reveal) {
      if (!takingItem && !lowerThirdOutput) audienceTransitions?.invalidate?.();
      return;
    }
    const needsAsyncBackgroundWait =
      !hadSharedBackground &&
      outputHoldState.mode === OUTPUT_HOLD_NONE &&
      look !== SCRIPTURE_LOOK_LOWER_THIRD &&
      Boolean(safeMessage.backgroundImage || safeMessage.backgroundVideo);
    if (needsAsyncBackgroundWait) {
      void awaitTextBackgroundMediaReady(safeMessage).finally(() => reveal());
    } else {
      reveal();
    }
  };
  textPresentationState.signature = signature;
  textPresentationState.contentSignature = contentSignature;
  if (slideObjects.length > 0) {
    textContent.classList.toggle("scripture-render--fullscreen", true);
    textContent.classList.toggle("scripture-render--lower-third", false);
    textContent.dataset.scriptureLook = look;
    applyScriptureRenderVariables(textContent, safeMessage);
    renderSlideObjects(textContent, slideObjects, safeMessage);
    renderTextCopyrightOverlay(textCanvas, copyrightText);
    textPresentationState.lastMessage = { ...safeMessage, look };
    scheduleStableTextPresentationRefit();
    applyTextCanvasBackground(textCanvas, safeMessage, lowerThirdOutput, look);
    applyTextPresentationTransition(
      textCanvas,
      textContent,
      safeMessage.transition,
      lowerThirdOutput,
      contentChanged,
    );
    commitTextReveal();
    return;
  }
  textContent.classList.remove("scripture-render--slide-objects");
  const shell = ensureScriptureTextShell(textContent);
  if (shell.box) {
    // A lower-third may arrive with legacy audience text-frame metadata. Do
    // not let it replace the centered plate layout with absolute positioning.
    if (look !== SCRIPTURE_LOOK_LOWER_THIRD && safeMessage.textBoxPosition) {
      shell.box.style.position = "absolute";
      shell.box.style.left = safeMessage.textBoxPosition.left;
      shell.box.style.top = safeMessage.textBoxPosition.top;
      shell.box.style.width = safeMessage.textBoxPosition.width;
      shell.box.style.height = safeMessage.textBoxPosition.height;
      shell.box.style.display = "flex";
      shell.box.style.flexDirection = "column";
      shell.box.style.justifyContent = "center";
    } else {
      shell.box.style.position = "";
      shell.box.style.left = "";
      shell.box.style.top = "";
      shell.box.style.width = "";
      shell.box.style.height = "";
      shell.box.style.display = "";
      shell.box.style.flexDirection = "";
      shell.box.style.justifyContent = "";
    }
    const themedBackdrop = safeMessage.resolvedTheme?.backdrop;
    if (look === SCRIPTURE_LOOK_FULLSCREEN && themedBackdrop?.enabled) {
      shell.box.style.backgroundColor = themedBackdrop.background?.color || "#101010";
      shell.box.style.opacity = String(themedBackdrop.opacity ?? 1);
      shell.box.style.borderRadius = `${Number(themedBackdrop.cornerRadius) || 0}px`;
      shell.box.style.padding = `${Number(themedBackdrop.paddingPx?.y) || 0}px ${Number(themedBackdrop.paddingPx?.x) || 0}px`;
      shell.box.style.boxSizing = "border-box";
    } else if (look === SCRIPTURE_LOOK_FULLSCREEN) {
      shell.box.style.backgroundColor = "";
      shell.box.style.opacity = "";
      shell.box.style.borderRadius = "";
      shell.box.style.padding = "";
      shell.box.style.boxSizing = "";
    }
  }
  textContent.classList.toggle("scripture-render--fullscreen", look === SCRIPTURE_LOOK_FULLSCREEN);
  textContent.classList.toggle("scripture-render--lower-third", look === SCRIPTURE_LOOK_LOWER_THIRD);
  textContent.dataset.scriptureLook = look;
  applyScriptureRenderVariables(textContent, safeMessage);
  if (look === SCRIPTURE_LOOK_LOWER_THIRD) {
    applyLowerThirdBarBackground(shell.box, safeMessage);
  } else if (shell.box) {
    shell.box.style.backgroundImage = "";
    shell.box.style.backgroundSize = "";
    shell.box.style.backgroundPosition = "";
    const barVideo = shell.box.querySelector?.(".scripture-render__bar-video");
    if (barVideo) {
      try {
        barVideo.pause();
        barVideo.removeAttribute("src");
        barVideo.load();
      } catch {}
      barVideo.remove();
    }
  }
  if (shell.body) {
    const html = safeMessage.contentKind === "scripture"
      ? ""
      : renderSongSectionHTML(safeMessage.blocks);
    if (html) {
      shell.body.innerHTML = html;
    } else {
      shell.body.textContent = bodyText;
    }
  }
  if (shell.reference) {
    shell.reference.textContent = referenceText;
    shell.reference.hidden = !referenceText;
  }
  if (shell.attribution) {
    shell.attribution.textContent = attributionText;
    shell.attribution.hidden = !attributionText;
  }
  renderTextCopyrightOverlay(textCanvas, copyrightText);
  textPresentationState.lastMessage = { ...safeMessage, look };
  refitCurrentTextPresentation();
  scheduleStableTextPresentationRefit();

  applyTextCanvasBackground(textCanvas, safeMessage, lowerThirdOutput, look);

  applyTextPresentationTransition(
    textCanvas,
    textContent,
    safeMessage.transition,
    lowerThirdOutput,
    contentChanged,
  );
  commitTextReveal();
}

// Main-process acknowledged clear hook. Unlike fire-and-forget IPC, callers
// can wait until the lower-third renderer has actually removed its old DOM.
globalThis.emsClearLowerThird = (payload = {}) => {
  applyTextMessage({
    clearLowerThird: true,
    outputRole: "lower-third",
    chromaKeyColor:
      payload?.chromaKeyColor ||
      textPresentationState.lastMessage?.chromaKeyColor ||
      "#00ff00",
  });
  const textContent = document.getElementById("textContent");
  return Boolean(
    textContent &&
    !(textContent.textContent || "").trim() &&
    !textContent.querySelector(".slide-output-object, .scripture-render__bar-video"),
  );
};

function installTextHandlers() {
  if (textIpcHandlersInstalled) return;
  textIpcHandlersInstalled = true;
  ipcRenderer.on("update-text", (evt, message) => {
    const runUpdateText = async () => {
      if (message?.playbackId && message.playbackId !== audiencePlaybackId) return;
      const lowerThird = isLowerThirdOutput || message?.outputRole === "lower-third";
      if (!lowerThird && (window._emsPendingSlipstreams || 0) > 0 && !message?.playbackId) {
        return;
      }
      const handoff = isPptx && audienceTransitions?.leaveDirectPptx?.();
      if (handoff) {
        const generation = slipstreamActivationGeneration;
        try {
          await handoff;
        } catch (error) {
          if (generation === slipstreamActivationGeneration) throw error;
        }
        if (generation !== slipstreamActivationGeneration) return;
      }
      const replacingMedia = !isText;
      if (!lowerThird) {
        document.body?.classList?.remove?.("is-transparent-output");
      }
      const reveal =
        replacingMedia && audienceTransitions
          ? liveStreamMode || outputHoldState.mode !== OUTPUT_HOLD_NONE
            ? () => audienceTransitions.cut()
            : audienceTransitions.begin(normalizeSlideTransition(message?.transition), false)
          : null;
      if (replacingMedia) {
        isText = true;
        isPptx = false;
        isImg = false;
        window._emsCommittedIsPptx = false;
        teardownPptxViewer();
        teardownImageElement();
        teardownVideoElement();
        setProjectionVideoVisible(false);
      }
      activateTextTarget({ textPayload: message }, replacingMedia);
      const textCanvas = document.getElementById("textCanvas");
      if (textCanvas) textCanvas.style.visibility = "";
      if (reveal) {
        if (
          outputHoldState.mode === OUTPUT_HOLD_NONE &&
          !lowerThird &&
          (message?.backgroundImage || message?.backgroundVideo)
        ) {
          void awaitTextBackgroundMediaReady(message).finally(() => reveal());
        } else {
          reveal();
        }
      }
    };
    if (
      !isLowerThirdOutput &&
      message?.outputRole !== "lower-third" &&
      (window._emsPendingSlipstreams || 0) > 0
    ) {
      const generation = slipstreamActivationGeneration;
      void slipstreamActivationQueue.run(() => {
        if (generation !== slipstreamActivationGeneration) return;
        return runUpdateText();
      }).catch(error => reportProjectionError("Failed to take text", error));
      return;
    }
    void runUpdateText().catch(error => reportProjectionError("Failed to take text", error));
  });
  ipcRenderer.on("clear-lower-third-text", (_evt, payload = {}) => {
    applyTextMessage({
      clearLowerThird: true,
      outputRole: "lower-third",
      chromaKeyColor:
        payload?.chromaKeyColor ||
        textPresentationState.lastMessage?.chromaKeyColor ||
        "#00ff00",
    });
  });
  window.addEventListener("resize", scheduleTextPresentationRefit);
  const textCanvas = document.getElementById("textCanvas");
  if (!textPresentationResizeObserver && textCanvas && typeof ResizeObserver === "function") {
    textPresentationResizeObserver = new ResizeObserver(() => {
      scheduleTextPresentationRefit();
    });
    textPresentationResizeObserver.observe(textCanvas);
  }
}

async function loadMedia() {
  if (!isPptx || logoHoldOnly) teardownPptxViewer();
  publishStageLocalMedia("text");
  // Reuse the module-level stream handles so slipstream transitions can later
  // tear these players down when switching to a different media type.
  teardownStreamingPlayers();
  hideStreamStatus();

  const textCanvas = document.getElementById("textCanvas");

  if (logoHoldOnly) {
    installICPHandlers();
    setProjectionVideoVisible(false);
    if (textCanvas) textCanvas.style.display = "none";
    const pptxCanvas = document.getElementById("pptxCanvas");
    if (pptxCanvas) pptxCanvas.style.display = "none";
    return;
  }

  if (isText) {
    installICPHandlers();
    setProjectionVideoVisible(false);
    if (textCanvas) textCanvas.style.display = "flex";
    installTextHandlers();
    scheduleStableTextPresentationRefit();
    return;
  }

  if (textCanvas) textCanvas.style.display = "none";
  const pptxCanvas = document.getElementById("pptxCanvas");
  if (pptxCanvas) pptxCanvas.style.display = "none";

  if (isImg) {
    // Slipstream still needs to work when the first queue item is an image
    // (e.g. image -> video). Install the IPC listeners before the early return
    // so the "slipstream" message can swap us into a video later.
    installICPHandlers();
    setProjectionVideoVisible(false);
    await activateImageTarget();
    return;
  }

  if (isPptx) {
    installICPHandlers();
    setProjectionVideoVisible(false);
    try {
      video.pause();
    } catch {}
    setProjectionVideoSource("");
    const triggers = hasPptxOpeningTriggers ? ipcRenderer.invoke("pptx-opening-triggers") : [];
    return loadPptxInMediaWindow(pptxStartSlide, null, pptxStartClicks, triggers);
  }

  installICPHandlers();

  video.volume = strtvl;
  // `loop` is a boolean HTML attribute — its mere presence enables looping,
  // so setAttribute("loop", false) would still loop. Use the IDL property.
  setLoopEnabled(loopFile);
  video.preload = "auto";

  ipcRenderer
    .invoke("get-platform")
    .then(async (operatingSystem) => {
      await attachCubicWaveShaper(video, undefined, undefined, operatingSystem);
    })
    .catch((error) => {
      console.error("Failed to get platform, skipping audio setup:", error);
    });

  // Live streams (HLS / DASH / progressive / YouTube) share the same setup as
  // slipstream transitions so the two code paths cannot drift apart.
  if (liveStreamMode) {
    return startLiveStreamPlayback(mediaFile);
  }

  if (autoPlay) {
    beginPlaybackStateStabilizing();
  }
  const pauseRevision = explicitPauseRevision;
  const isCurrent = await prepareProjectionVideoSource(mediaFile);
  if (!isCurrent?.()) return false;
  const ts = await ipcRenderer.invoke("get-system-time");
  if (!isCurrent()) return false;
  if (strtTm != 0) {
    let t = seekOnly || !autoPlay
      ? strtTm
      : strtTm +
        (Number.isFinite(birth) ? ts.systemTime - birth : 0) +
        (Date.now() - ts.ipcTimestamp) * 0.001;
    try {
      await applyVideoStartTime(video, t);
    } catch {}
  }

  if (!isCurrent()) return false;
  installVideoPlaybackWiring();

  if (autoPlay) {
    const started = await playVideoWithStartupBuffer("Projection video playback did not start", isCurrent, pauseRevision);
    if (!isCurrent()) return false;
    if (started === false) throw new Error("Projection video playback did not start");
  } else {
    await waitForMediaElementVideoFrame(video, 500);
    if (!isCurrent()) return false;
    try {
      video.pause();
    } catch {}
    markPlaybackStateStable();
    playbackStateUpdate();
  }
}

async function bootstrapMediaWindow() {
  await waitForDomReady();
  await initializeOutputBackgroundOnly();
  video = window.api?.video ?? document.getElementById("bigPlayer");
  if (!video) {
    throw new Error("Projection media element #bigPlayer was not found.");
  }
  video.addEventListener("play", () => {
    projectionPlaybackRequested = true;
  });
  video.addEventListener("pause", () => {
    // Chromium may pause the element while it reports a decode failure; that
    // is not the operator pausing, so keep the request for the recovery.
    if (!video.error) projectionPlaybackRequested = false;
  });
  video.addEventListener("error", () => {
    if (recoverProjectionDecodeError()) return;
    const err = video.error;
    const code = err?.code ? ` code ${err.code}` : "";
    const detail = err?.message || "unknown media element error";
    reportProjectionError("Projection media playback failed", `${detail}${code}`);
  });
  if (argv.includes("__alertOverlayOnly=true")) {
    document.body.classList.add("is-transparent-output");
    video.hidden = true;
    ipcRenderer.send("audience-output-ready", {
      playbackId: audiencePlaybackId,
      audienceSessionId,
    });
    return;
  }
  const playbackId = audiencePlaybackId;
  const activationGeneration = slipstreamActivationGeneration;
  if (disableContentTransitions) document.body.classList.add("disable-content-transitions");
  let loaded;
  if (!isLowerThirdOutput && !disableContentTransitions && !liveStreamMode) {
    const initPromise = createAudienceTransitions(
      error => reportProjectionError("WebGL audience rendering interrupted", error),
      { allowDirectFallback: true },
    ).then(renderer => {
      if (!renderer) {
        disableContentTransitions = true;
        document.body.classList.add("disable-content-transitions");
      }
      audienceTransitions = renderer;
      return renderer;
    }).finally(() => {
      if (window._emsAudienceTransitionsInit === initPromise) {
        window._emsAudienceTransitionsInit = null;
      }
    });
    window._emsAudienceTransitionsInit = initPromise;
    if (isPptx && !logoHoldOnly && !isImg && !isText) {
      [loaded] = await Promise.all([loadMedia(), initPromise]);
    } else {
      await initPromise;
    }
  }
  if (activationGeneration !== slipstreamActivationGeneration) return;
  if (loaded === undefined) loaded = await loadMedia();
  // A cancelled startup PPTX load must not acknowledge whichever source took
  // its place while import/read/open/render was pending.
  if (loaded === false || playbackId !== audiencePlaybackId ||
      activationGeneration !== slipstreamActivationGeneration) return;
  window._emsCommittedIsPptx = Boolean(isPptx && !logoHoldOnly);
  if (window._emsCommittedIsPptx) audienceTransitions?.showDirectPptx?.();
  ipcRenderer.send("audience-output-ready", {
    playbackId,
    audienceSessionId,
  });
}

bootstrapMediaWindow().catch((error) => {
  reportProjectionError("Failed to load projection media", error);
  ipcRenderer.send("audience-output-failed", {
    playbackId: audiencePlaybackId,
    audienceSessionId,
    message: error?.message || String(error),
  });
});
