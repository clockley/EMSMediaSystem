import "../shared/install-app-local-url-bridge.min.mjs";
import {
  applyOutputCommand,
  createCompositorState,
  outputAcknowledgement,
} from "../shared/output-compositor.min.mjs";
import { openPowerPointSource } from "../shared/pptx-range-reader.min.mjs";
import { resolveAlertTokens } from "../shared/alert-tokens.min.mjs";
import { PptxPlayback } from "../shared/pptx-playback.min.mjs";
import { emsThumbnailUrlFromMediaUrl } from "../shared/ems-media-url.min.mjs";
import { LocalVideoRelay } from "../shared/local-video-relay.min.mjs";
import { createStageVideoSync } from "../shared/stage-video-sync.min.mjs";
import { createNativeSlideRenderer } from "../shared/native-slide-renderer.min.mjs";

const api = window.stageOutput;
let state = createCompositorState("stage", api.sessionId);
let stageDisposed = false;
let audienceSource = null;
let audienceSourcePushed = false;
let audienceStream = null;
let audiencePeerSession = null;
let localMedia = null;
let localMediaRevision = -1;
let localPlayback = null;
let currentVideoActive = false;
let currentPptxToken = 0;
let currentPptxKey = "";
let currentPptxRetryAt = 0;
let currentPptxDeck = null;
const stageVideoSync = createStageVideoSync({ video: document.getElementById("stageAudiencePreview") });
const stageNativeSlides = createNativeSlideRenderer({ viewport: document.getElementById("stageCurrentNative") });
let currentNativeActive = false;
let nextPptxToken = 0;
let nextPptxRenderKey = "";
let nextPptxRetryAt = 0;
const deckSources = new Map();
let nextSourceId = 0;

function setText(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = String(value || "");
}

function safeFileThumbnailUrl(value) {
  if (typeof value !== "string" || !value) return "";
  try {
    const parsed = new URL(value);
    return parsed.protocol === "file:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function renderOverlay(id, titleId, textId, payload) {
  const element = document.getElementById(id);
  if (!element) return;
  element.hidden = !payload;
  setText(titleId, payload?.title);
  setText(textId, resolveAlertTokens(payload?.message, payload?.tokenDefinitions, Date.now()));
}

function clearNextPptx() {
  nextPptxToken += 1;
  nextPptxRenderKey = "";
  nextPptxRetryAt = 0;
  const pptxViewport = document.getElementById("stageNextPptx");
  if (pptxViewport) {
    delete pptxViewport.dataset.bitmap;
    const img = pptxViewport.querySelector?.("img");
    if (img) {
      img.src = "";
      img.remove?.();
    }
  }
}

// Current and next slides share the ZIP directory and previously fetched parts.
function cachedDeckSource(deckKey) {
  const entry = deckSources.get(deckKey);
  try {
    entry?.source?.check?.();
    return entry;
  } catch {
    // A failed part read invalidates the archive. Retry with a fresh directory.
    deckSources.delete(deckKey);
  }
}

function retainDeckSource(deckKey) {
  let entry = cachedDeckSource(deckKey);
  if (!entry) {
    const controller = new AbortController();
    const promise = openPowerPointSource(api.getNextPptxUrl(deckKey), controller.signal);
    entry = { id: ++nextSourceId, promise, controller, users: 0 };
    promise.then(source => { entry.source = source; }, () => {
      if (deckSources.get(deckKey) === entry) deckSources.delete(deckKey);
    });
    deckSources.set(deckKey, entry);
  }
  entry.users += 1;
  let released = false;
  return {
    id: entry.id, promise: entry.promise,
    release() {
      if (released) return;
      released = true;
      entry.users -= 1;
      if (entry.users === 0) {
        if (deckSources.get(deckKey) === entry) deckSources.delete(deckKey);
        entry.controller.abort();
      }
    },
  };
}

function paintStageBitmap(viewport, url) {
  if (!viewport) return;
  viewport.dataset.bitmap = url;
  if (typeof document.createElement !== "function") return;
  let image = viewport.querySelector?.("img");
  if (!image) {
    image = document.createElement("img");
    image.alt = "";
    image.className = "stage-card__pptx-slide";
    if (typeof viewport.replaceChildren === "function") viewport.replaceChildren(image);
    else viewport.appendChild?.(image);
  }
  if (image.getAttribute?.("src") !== url) image.src = url;
}

function renderNextMedia(content = {}) {
  const media = content.nextMedia || null;
  const card = document.getElementById("stageNextCard");
  const container = document.getElementById("stageNextMedia");
  const image = document.getElementById("stageNextImage");
  const pptxViewport = document.getElementById("stageNextPptx");
  const audioNote = document.getElementById("stageNextAudio");

  if (!media || media.kind === "text") {
    clearNextPptx();
    if (card?.dataset) card.dataset.nextMedia = "none";
    if (container) container.hidden = true;
    if (image) {
      image.hidden = true;
      image.removeAttribute?.("src");
    }
    if (pptxViewport) pptxViewport.hidden = true;
    if (audioNote) audioNote.hidden = true;
    return;
  }

  if (media.kind === "audio") {
    clearNextPptx();
    if (card?.dataset) card.dataset.nextMedia = "audio";
    if (container) container.hidden = false;
    if (image) {
      image.hidden = true;
      image.removeAttribute?.("src");
    }
    if (pptxViewport) pptxViewport.hidden = true;
    if (audioNote) audioNote.hidden = false;
    return;
  }

  const thumbnailUrl = safeFileThumbnailUrl(media.thumbnailUrl);
  if ((media.kind === "image" || media.kind === "video") && thumbnailUrl) {
    clearNextPptx();
    if (card?.dataset) card.dataset.nextMedia = media.kind;
    if (container) container.hidden = false;
    if (pptxViewport) pptxViewport.hidden = true;
    if (audioNote) audioNote.hidden = true;
    if (image) {
      image.src = thumbnailUrl;
      image.hidden = false;
    }
    return;
  }

  if (media.kind === "pptx" && media.deckKey) {
    const slideIndex = Number.isInteger(media.slideIndex) && media.slideIndex >= 0
      ? media.slideIndex
      : 0;
    const renderKey = `${media.deckKey}:${slideIndex}:${media.revision || ""}`;
    if (nextPptxRenderKey === renderKey &&
        (!nextPptxRetryAt || Date.now() < nextPptxRetryAt)) {
      if (card?.dataset) card.dataset.nextMedia = "pptx";
      if (container) container.hidden = false;
      if (pptxViewport) pptxViewport.hidden = false;
      return;
    }
    clearNextPptx();
    nextPptxRenderKey = renderKey;
    const token = nextPptxToken;
    if (card?.dataset) card.dataset.nextMedia = "pptx";
    if (container) container.hidden = false;
    if (image) {
      image.hidden = true;
      image.removeAttribute?.("src");
    }
    if (audioNote) audioNote.hidden = true;
    if (pptxViewport) {
      delete pptxViewport.dataset.bitmap;
      pptxViewport.querySelector?.("img")?.remove();
      pptxViewport.hidden = false;
    }
    const cssWidth = Math.max(220, Math.round((pptxViewport?.clientWidth || 320) / 16) * 16);
    void (async () => {
      const isCurrent = () => !stageDisposed && token === nextPptxToken;
      let mediaUrl = "";
      try {
        mediaUrl = await api.getNextPptxUrl(media.deckKey);
      } catch {
        mediaUrl = "";
      }
      if (!isCurrent()) return;
      const thumbUrl = emsThumbnailUrlFromMediaUrl(mediaUrl, slideIndex, {
        width: cssWidth,
        revision: media.revision || "",
      });
      if (!thumbUrl || !pptxViewport) {
        nextPptxRetryAt = Date.now() + 2000;
        return;
      }
      paintStageBitmap(pptxViewport, thumbUrl);
    })().catch(() => {
      if (token === nextPptxToken) nextPptxRetryAt = Date.now() + 2000;
    });
    return;
  }

  clearNextPptx();
  if (card?.dataset) card.dataset.nextMedia = "none";
  if (container) container.hidden = true;
}

function getAudienceSourceKey(source = audienceSource) {
  if (
    !source ||
    source.available !== true ||
    typeof source.sourceKey !== "string" ||
    !source.sourceKey
  ) {
    return "";
  }
  return source.sourceKey;
}

function detachAudienceStream({ stopTracks = false } = {}) {
  const currentStream = audienceStream;
  audienceStream = null;
  const preview = document.getElementById("stageAudiencePreview");
  if (preview && currentStream && preview.srcObject === currentStream) {
    preview.pause?.();
    preview.srcObject = null;
  }
  if (stopTracks && currentStream) {
    currentStream.getTracks?.().forEach((track) => {
      try {
        track.stop();
      } catch {}
    });
  }
}

function attachAudienceStream(stream) {
  if (stageDisposed) return;
  const videoTrack = stream?.getVideoTracks?.()[0] || null;
  if (!stream || (videoTrack && videoTrack.readyState === "ended")) {
    detachAudienceStream();
    render();
    return;
  }
  if (audienceStream && audienceStream !== stream) {
    detachAudienceStream();
  }
  audienceStream = stream;
  videoTrack?.addEventListener?.(
    "ended",
    () => {
      if (audienceStream === stream) {
        detachAudienceStream();
        render();
      }
    },
    { once: true },
  );
  render();
}

const hasAudiencePeerSupport = () =>
  typeof LocalVideoRelay === "function" &&
  typeof api?.sendAudiencePeerSignal === "function";

const AUDIENCE_PEER_MAX_RETRIES = 5;
let audiencePeerRetryTimer = null;
let audiencePeerRetryAttempts = 0;
let audiencePeerRetrySourceKey = "";
let audiencePeerRetryBlockedSourceKey = "";

function clearAudiencePeerRetry() {
  if (audiencePeerRetryTimer !== null) {
    clearTimeout(audiencePeerRetryTimer);
    audiencePeerRetryTimer = null;
  }
}

function resetAudiencePeerRetry() {
  clearAudiencePeerRetry();
  audiencePeerRetryAttempts = 0;
  audiencePeerRetrySourceKey = "";
  audiencePeerRetryBlockedSourceKey = "";
}

function scheduleAudiencePeerRetry(sourceKey) {
  if (stageDisposed || !sourceKey) return;
  if (audiencePeerRetrySourceKey !== sourceKey) {
    clearAudiencePeerRetry();
    audiencePeerRetrySourceKey = sourceKey;
    audiencePeerRetryAttempts = 0;
  }
  if (audiencePeerRetryAttempts >= AUDIENCE_PEER_MAX_RETRIES) {
    audiencePeerRetryBlockedSourceKey = sourceKey;
    return;
  }
  if (audiencePeerRetryTimer !== null) return;
  const delayMs = Math.min(15000, 500 * 2 ** audiencePeerRetryAttempts);
  audiencePeerRetryAttempts += 1;
  audiencePeerRetryTimer = setTimeout(() => {
    audiencePeerRetryTimer = null;
    if (!stageDisposed) render();
  }, delayMs);
}

function closeAudiencePeerSession({ notify = true } = {}) {
  const active = audiencePeerSession;
  audiencePeerSession = null;
  detachAudienceStream({ stopTracks: true });
  active?.relay?.close(notify);
}

function syncAudiencePeerConnection({ allowStream = true } = {}) {
  if (!hasAudiencePeerSupport()) return;
  const sourceKey =
    allowStream &&
    !stageDisposed &&
    audienceSource?.kind !== "audio" &&
    audienceSource?.kind !== "none"
      ? getAudienceSourceKey()
      : "";
  if (!sourceKey) {
    resetAudiencePeerRetry();
    if (audiencePeerSession || audienceStream) {
      closeAudiencePeerSession({ notify: true });
    }
    return;
  }
  if (audiencePeerRetrySourceKey && audiencePeerRetrySourceKey !== sourceKey) {
    resetAudiencePeerRetry();
  }
  if (audiencePeerRetryBlockedSourceKey === sourceKey || audiencePeerRetryTimer !== null) {
    return;
  }
  if (audiencePeerSession?.sourceKey === sourceKey) {
    return;
  }
  closeAudiencePeerSession({ notify: true });
  const peerId = `stage-peer-${crypto.randomUUID()}`;
  let session;
  const relay = new LocalVideoRelay({
    sendSignal(signal) {
      api.sendAudiencePeerSignal({ ...signal, peerId, sourceKey });
    },
    onStream(stream) {
      if (audiencePeerSession !== session) return;
      resetAudiencePeerRetry();
      attachAudienceStream(stream);
    },
    onClose() {
      if (audiencePeerSession === session) {
        audiencePeerSession = null;
        detachAudienceStream({ stopTracks: true });
        scheduleAudiencePeerRetry(sourceKey);
        render();
      }
    },
  });
  session = { peerId, sourceKey, relay };
  audiencePeerSession = session;
  api.sendAudiencePeerSignal({ type: "request", peerId, sourceKey });
}

function render() {
  const content = state.layers.content || {};
  const widgets = state.layers.widgets || {};
  const profile = content.profile || widgets.profile || "current-next";
  const currentKind =
    content.currentMedia?.kind === "audio" ? "audio" : localMedia?.kind || content.currentMedia?.kind || "text";
  const isAudioCurrent = currentKind === "audio";
  const allowLivePeer = profile !== "clock" && !isAudioCurrent;
  if (typeof syncAudiencePeerConnection === "function") {
    syncAudiencePeerConnection({ allowStream: allowLivePeer });
  }
  const activeAudienceStream =
    allowLivePeer && typeof audienceStream !== "undefined" ? audienceStream : null;
  const isVisualCurrent = renderCurrentMedia(
    profile === "clock" || isAudioCurrent ? null : localMedia,
    activeAudienceStream,
  );
  const root = document.getElementById("stageRoot");
  const currentAudio = document.getElementById("stageCurrentAudio");
  if (root?.dataset) {
    root.dataset.profile = profile;
    root.dataset.currentMedia = currentKind;
    root.dataset.audiencePreview = isVisualCurrent
      ? "live"
      : isAudioCurrent && profile !== "clock"
        ? "audio"
        : "off";
  }
  setText(
    "stageCurrentLabel",
    isAudioCurrent && content.currentMedia?.name
      ? `Current — ${content.currentMedia.name}`
      : "Current",
  );
  setText("stageCurrent", content.current || "Waiting for live content");
  if (currentAudio) currentAudio.hidden = !(isAudioCurrent && profile !== "clock");
  setText("stageNext", content.next || "—");
  if (typeof renderNextMedia === "function") {
    renderNextMedia(profile === "current-next" ? content : {});
  }
  setText("stageServiceItem", content.serviceItem || widgets.serviceItem || "");
  setText("stageSectionLabel", content.sectionLabel || widgets.sectionLabel || "");
  setText("stageNotes", content.notes || widgets.notes || "");
  setText(
    "stageCountdown",
    widgets.countdown || widgets.mediaRemaining || content.countdown || "",
  );
  renderOverlay(
    "stageAlert",
    "stageAlertTitle",
    "stageAlertMessage",
    state.layers.alert,
  );
  renderOverlay(
    "stagePrivateMessage",
    "stagePrivateTitle",
    "stagePrivateText",
    state.layers.privateMessage,
  );
  const fault = document.getElementById("stageFault");
  if (fault) fault.hidden = !state.layers.fault;
}

function clearCurrentPptx() {
  currentPptxToken += 1;
  currentPptxKey = "";
  currentPptxRetryAt = 0;
  const deck = currentPptxDeck;
  currentPptxDeck = null;
  try { deck?.release?.(); } catch {}
  try { deck?.viewer?.destroy(); } catch {}
}

async function renderCurrentDeckSlide(deck, slideIndex) {
  const isCurrent = () => deck === currentPptxDeck && !stageDisposed &&
    deck.requestedSlideIndex === slideIndex;
  deck.renderingSlideIndex = slideIndex;
  try {
    await deck.viewer.renderSlide(slideIndex, 0, false, [], isCurrent);
    if (isCurrent()) deck.renderedSlideIndex = slideIndex;
  } catch (error) {
    if (isCurrent()) console.warn("Stage slide could not be rendered:", error);
  } finally {
    if (deck.renderingSlideIndex === slideIndex) deck.renderingSlideIndex = null;
  }
}

function renderCurrentMedia(media, liveStream = null) {
  const preview = document.getElementById("stageAudiencePreview");
  const container = document.getElementById("stageCurrentMedia");
  const image = document.getElementById("stageCurrentImage");
  const viewport = document.getElementById("stageCurrentPptx");
  const nativeViewport = document.getElementById("stageCurrentNative");
  if (liveStream) {
    if (currentNativeActive) {
      stageNativeSlides.clear();
      currentNativeActive = false;
    }
    clearCurrentPptx();
    if (currentVideoActive) {
      stageVideoSync.clear();
      currentVideoActive = false;
    }
    if (image) {
      image.hidden = true;
      image.removeAttribute("src");
    }
    if (viewport) viewport.hidden = true;
    if (nativeViewport) nativeViewport.hidden = true;
    if (container) container.hidden = true;
    if (preview) {
      preview.hidden = false;
      if (preview.srcObject !== liveStream) {
        preview.removeAttribute?.("src");
        preview.srcObject = liveStream;
      }
      preview.muted = true;
      preview.defaultMuted = true;
      preview.volume = 0;
      try {
        Promise.resolve(preview.play?.()).catch(() => {});
      } catch {}
    }
    return true;
  }
  if (preview && preview.srcObject) {
    preview.pause?.();
    preview.srcObject = null;
  }
  const isVideo = media?.kind === "video" && Boolean(media.url);
  const isImage = media?.kind === "image" && Boolean(media.url);
  const isPptx = media?.kind === "pptx" && Boolean(media.deckKey);
  const isNative = media?.kind === "native" && Boolean(media.presentation);
  if (preview) preview.hidden = !isVideo;
  if (container) container.hidden = !(isImage || isPptx || isNative);
  if (nativeViewport) nativeViewport.hidden = !isNative;
  if (isNative) {
    stageNativeSlides.render(media.presentation);
    currentNativeActive = true;
  } else if (currentNativeActive) {
    stageNativeSlides.clear();
    currentNativeActive = false;
  }
  if (image) {
    image.hidden = !isImage;
    if (isImage && image.getAttribute("src") !== media.url) image.src = media.url;
    else if (!isImage) image.removeAttribute("src");
  }
  if (viewport) viewport.hidden = !isPptx;
  if (isVideo) {
    const changed = stageVideoSync.setSource(media);
    if ((!currentVideoActive || changed) && localPlayback) stageVideoSync.receive(localPlayback);
    currentVideoActive = true;
  } else if (currentVideoActive) {
    stageVideoSync.clear();
    currentVideoActive = false;
  }
  if (!isPptx) {
    if (currentPptxKey || currentPptxDeck) clearCurrentPptx();
  } else if (viewport) {
    const key = `${media.deckKey}:${media.revision || ""}`;
    const slideIndex = Number.isInteger(media.slideIndex) && media.slideIndex >= 0 ? media.slideIndex : 0;
    if (currentPptxDeck && currentPptxKey === key &&
        currentPptxDeck.sourcePromise === cachedDeckSource(media.deckKey)?.promise) {
      currentPptxDeck.requestedSlideIndex = slideIndex;
      if (currentPptxDeck.ready && currentPptxDeck.renderedSlideIndex !== slideIndex &&
          currentPptxDeck.renderingSlideIndex !== slideIndex) {
        void renderCurrentDeckSlide(currentPptxDeck, slideIndex);
      }
    } else if (!(currentPptxKey === key && Date.now() < currentPptxRetryAt)) {
      clearCurrentPptx();
      currentPptxKey = key;
      const token = currentPptxToken;
      const retained = retainDeckSource(media.deckKey);
      const deck = {
        viewer: null, requestedSlideIndex: slideIndex, renderedSlideIndex: null, renderingSlideIndex: null,
        token, sourcePromise: retained.promise, release: retained.release, ready: false,
      };
      currentPptxDeck = deck;
      void (async () => {
        try {
          const source = await retained.promise;
          if (currentPptxDeck !== deck || stageDisposed) return;
          const viewer = new PptxPlayback(viewport);
          if (currentPptxDeck !== deck || stageDisposed) {
            viewer.destroy();
            return;
          }
          deck.viewer = viewer;
          const indexAtOpen = deck.requestedSlideIndex;
          await viewer.open(Promise.resolve(source), indexAtOpen);
          if (currentPptxDeck !== deck || stageDisposed) return;
          deck.ready = true;
          deck.renderedSlideIndex = indexAtOpen;
          if (deck.requestedSlideIndex !== indexAtOpen) void renderCurrentDeckSlide(deck, deck.requestedSlideIndex);
        } catch (error) {
          if (currentPptxDeck !== deck || stageDisposed) return;
          currentPptxDeck = null;
          currentPptxRetryAt = Date.now() + 2000;
          try { deck.viewer?.destroy(); } catch {}
          try { deck.release?.(); } catch {}
          deck.release = null;
          console.warn("Stage slide could not be rendered:", error);
        }
      })();
    }
  }
  return isVideo || isImage || isPptx || isNative;
}

function syncAudienceSource(source) {
  if (stageDisposed || !source || typeof source !== "object") return;
  audienceSource = source;
  render();
}

function syncLocalMedia(snapshot) {
  if (stageDisposed || !snapshot || !Number.isInteger(snapshot.revision) || snapshot.revision <= localMediaRevision) return;
  localMediaRevision = snapshot.revision;
  localMedia = snapshot.media;
  localPlayback = snapshot.playback;
  render();
}

function syncLocalPlayback(playback) {
  if (stageDisposed || localMedia?.kind !== "video" ||
      playback?.playbackId !== localMedia.playbackId ||
      playback?.audienceSessionId !== localMedia.audienceSessionId ||
      playback?.sourceGeneration !== localMedia.sourceGeneration) return;
  localPlayback = playback;
  if (currentVideoActive) stageVideoSync.receive(playback);
}

function updateClock() {
  setText(
    "stageClock",
    new Intl.DateTimeFormat([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date()),
  );
}

const removeCommandListener = api.onCommand((command) => {
  try {
    const result = applyOutputCommand(state, command);
    state = result.state;
    if (result.applied) render();
    api.acknowledge(
      outputAcknowledgement(
        command,
        result.applied,
        result.applied ? "" : result.reason,
      ),
    );
  } catch (error) {
    api.acknowledge(
      outputAcknowledgement(command, false, error?.message || error),
    );
  }
});

const removeAudienceSourceListener = api.onAudienceSource?.((source) => {
  audienceSourcePushed = true;
  syncAudienceSource(source);
});
const removeAudiencePeerListener = api.onAudiencePeerSignal?.((message) => {
  if (
    stageDisposed ||
    !audiencePeerSession ||
    !message ||
    typeof message !== "object"
  ) {
    return;
  }
  if (message.peerId && message.peerId !== audiencePeerSession.peerId) {
    return;
  }
  if (message.type === "close") {
    const failedSourceKey = audiencePeerSession.sourceKey;
    closeAudiencePeerSession({ notify: false });
    scheduleAudiencePeerRetry(failedSourceKey);
    render();
    return;
  }
  void audiencePeerSession.relay.receive(message);
});
const removeLocalMediaListener = api.onLocalMedia?.(syncLocalMedia);
const removeLocalPlaybackListener = api.onLocalPlayback?.(syncLocalPlayback);

updateClock();
const clockInterval = setInterval(updateClock, 1000);
const overlayInterval = setInterval(() => {
  if (state.layers.alert || state.layers.privateMessage) render();
}, 1000);

window.addEventListener("beforeunload", () => {
  stageDisposed = true;
  clearInterval(clockInterval);
  clearInterval(overlayInterval);
  clearAudiencePeerRetry();
  removeCommandListener?.();
  removeAudienceSourceListener?.();
  removeAudiencePeerListener?.();
  removeLocalMediaListener?.();
  removeLocalPlaybackListener?.();
  closeAudiencePeerSession({ notify: true });
  clearNextPptx();
  clearCurrentPptx();
  stageVideoSync.dispose();
  stageNativeSlides.dispose();
});

if (typeof api.getAudienceSource === "function") {
  void Promise.resolve(api.getAudienceSource())
    .then((source) => {
      if (!audienceSourcePushed) syncAudienceSource(source);
    })
    .catch(() => {});
}

void Promise.resolve(api.getLocalMedia?.())
  .then(syncLocalMedia)
  .catch(() => {});

api.ready();
