/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Live outputs: stage, alerts, live layers, audience text, and lower-third routing.
 */

import { resolveAlertTokens } from "../shared/alert-tokens.mjs";
import {
  enrichLowerThirdPresentationMessage,
  isBibleLowerThirdFeatureEnabled as isBuiltInBibleLowerThirdFeatureEnabled,
  SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR, selectedBiblePreviewOutputSize,
  syncLowerThirdFeatureAvailability as syncBuiltInLowerThirdFeatureAvailability,
} from "../shared/app-bible-scripture-render.mjs";
import { lowerThirdKeyOnlyMessage, pathToMediaUrl } from "../shared/app-media-utils.mjs";
import { updateOutputHoldButtonStates } from "../shared/app-output-hold.mjs";
import { mergeSongRenderState, resolvedSongPresentation } from "../shared/app-song-utils.mjs";
import { showGnomeToast } from "../shared/app-toasts.mjs";
import { createLatestRequestGate } from "../shared/async-operation-ownership.mjs";
import { createBibleUsageReporter } from "../shared/bible-usage.mjs";
import { NAVIGATION_STATES } from "../shared/global-navigation-state.mjs";
import { createOutputCommand } from "../shared/output-compositor.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import {
  mergeStageNotes, scheduleGroupForItem, scheduleItemStageNotes,
} from "../shared/schedule-item-notes.mjs";
import { stageContentFromPresentation } from "../shared/stage-content.mjs";
import {
  resolvedAudienceBackgroundFields, resolvedFontFamilyFields,
} from "../shared/theme-render-message.mjs";
import { resolveThemeForTarget } from "../shared/theme-resolver.mjs";
import {
  applyBiblePreview, bibleDesignerState, clearLiveBibleText, currentBibleScheduleOutputSize,
  ensureBibleLowerThirdOutput, projectScriptureOverrides, resolvedBibleEntryForItem,
  restoreLiveBibleText, scripturePresentation, sendBibleLowerThirdTextMessage,
  sendBibleLowerThirdTextToOutput, setBibleLowerThirdLiveCueKey,
} from "./app-bible-workspace.mjs";
import {
  syncConfidenceMonitorCarousel, syncStageRendererPreviewCapture,
  syncStreamRendererPreviewCapture,
} from "./app-confidence-monitor.mjs";
import { resolveQueueItemMediaPath } from "./app-media-loop.mjs";
import { appliedPresentationTheme, setPresentationThemeState } from "./app-presentation-theme.mjs";
import { closeSettingsControls, navigationState } from "./app-operator-chrome.mjs";
import { currentPreviewCue } from "./app-presentation-playback.mjs";
import {
  currentLiveQueueItem, isQueueItemAudio, isQueueItemBible, isQueueItemDeck, isQueueItemImage,
  isQueueItemPptx, isQueueItemSong, isQueueItemVideo, isScheduleItemCurrentlyPlayable,
} from "./app-queue-items.mjs";
import { queueItemStageLabel, syncScheduleAfterBibleFeatureChange } from "./app-queue-playback.mjs";
import { bibleAPI, invoke, send } from "./app-renderer-bridge.mjs";
import { STREAMPLAYER } from "../shared/operating-mode.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { activeLowerThirdContentType, bibleLowerThirdOutputActive, bibleShowNowModeActive, lastAudienceBibleTextMessage, lastAudienceSongTextMessage, lastLowerThirdBibleTextMessage, latestOutputStatus, liveTextClearActive, lowerThirdOutputUpdateToken, lowerThirdPreferenceChromaKeyColor, projectStageConfig, songShowNowModeActive, stageContentCache, setOutputState } from "./app-output-state.mjs";
import { activeLiveStream, activeMediaWindowContentType, isActiveMediaWindow, isPlaying, isQueuePlaying } from "./app-playback-state.mjs";
import { bibleUiEnabled, mediaQueue, setScheduleState } from "./app-schedule-state.mjs";
import { nextPlayableQueueItemStageText } from "./app-schedule-controller.mjs";
import { buildSongLowerThirdMessage, clearLiveSongText, currentResolvedSongPresentation, currentSongActiveSection, currentSongPresentationItem, currentSongRenderState, currentWorkspaceSong, renderSongLowerThirdControls, renderSongSectionPreview, restoreLiveSongText, sendSongLowerThirdForLiveItem, setCurrentSongRenderState, songItemForAudienceResolution, clearSongLowerThirdLiveKey } from "./app-song-slides-workspace.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";
import { hideBibleWorkspace, isSongsWorkspaceVisible } from "./app-workspace-visibility.mjs";

let lowerThirdUiEnabled = true;
let stageSessionIdCache = "";

let lastStageCountdownSecond = -1;

function getLastStageCountdownSecond() {
  return lastStageCountdownSecond;
}

function setLastStageCountdownSecond(value) {
  lastStageCountdownSecond = value;
}
let navigationStateBeforeStage = NAVIGATION_STATES.MEDIA;

function isBibleLowerThirdFeatureEnabled() {
  return isBuiltInBibleLowerThirdFeatureEnabled() && lowerThirdUiEnabled;
}

const { report: reportWebBibleUsage, clear: clearReportedWebBibleViews } =
  createBibleUsageReporter((event) => bibleAPI.reportUsage(event));

function reportLiveWebBibleUsage(type, payload) {
  const viewId = payload?.attribution?.viewId;
  if (!viewId || !String(payload?.bodyText || payload?.text || "").trim()) return;
  reportWebBibleUsage({
    version: payload.version,
    viewId,
    displayKind: type === "lower-third" ? "lower-third" : "live",
    reference: payload.reference || payload.referenceText || "",
  });
}

function audienceTextMessageForSend(type, message, options = {}) {
  if (!message || typeof message !== "object") return message;
  const outgoing = shouldApplyLiveTextClearState(type, options)
    ? clearTextFromPresentationMessage(message)
    : message;
  reportLiveWebBibleUsage(type, outgoing);
  return outgoing;
}

function alertQueueRow(alert, live = false, nursery = false) {
  const row = document.createElement("div");
  row.className = `alert-queue-row${live ? " is-live" : ""}`;
  const label = document.createElement("span");
  label.textContent = nursery ? alert.identifier : `${live ? "Live · " : "Queued · "}${alert.message}`;
  row.appendChild(label);
  if (!nursery && !live) {
    const priority = document.createElement("button");
    priority.type = "button";
    priority.textContent = "Show Immediately";
    priority.addEventListener("click", async () => updateAlertsSnapshot(await invoke("alerts:prioritize", alert.id)));
    row.appendChild(priority);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = live ? "Stop" : "Remove";
  remove.setAttribute("aria-label", `Remove ${nursery ? "nursery alert" : "message alert"}`);
  remove.addEventListener("click", async () => {
    const channel = nursery ? "nursery-alerts:remove" : "alerts:remove";
    updateAlertsSnapshot(await invoke(channel, alert.id));
  });
  row.appendChild(remove);
  return row;
}

function appendQuickMessageGroup(select, label, messages) {
  if (!messages.length) return;
  const group = document.createElement("optgroup");
  group.label = label;
  for (const item of messages) {
    const message = typeof item === "string" ? item : item.message;
    if (!message) continue;
    const option = document.createElement("option");
    option.value = message;
    option.textContent = message;
    option.dataset.tokenDefinitions = JSON.stringify(
      typeof item === "object" && item.tokenDefinitions ? item.tokenDefinitions : {},
    );
    option.dataset.dismissAtCountdownEnd = String(
      typeof item === "object" && item.dismissAtCountdownEnd === true,
    );
    group.appendChild(option);
  }
  select.appendChild(group);
}

async function discardUnclaimedLowerThirdWindow(windowId) {
  const expectedWindowId = Number(windowId);
  if (!Number.isInteger(expectedWindowId) || expectedWindowId <= 0) return false;
  // A superseding create/update resumes from the same main-process creation
  // promise. Give its continuation one task to claim the window before
  // deciding that the stale creator left an orphan behind.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (bibleLowerThirdOutputActive) return false;
  try {
    return await invoke("close-lower-third-window-now", { expectedWindowId });
  } catch (error) {
    console.error("Failed to discard an unclaimed lower-third window:", error);
    return false;
  }
}

const stageLayerRevisions = new Map();
const liveThemeApplyGate = createLatestRequestGate();
let stageWidgetsOwnerItem = null;
let stageContentUpdateRevision = 0;
let stageContentUpdatePending = null;
let stageNotesRefreshRevision = 0;
let stageWebBibleUsage = null;

function beginStageContentUpdate() {
  const previous = stageContentUpdatePending;
  const update = { revision: ++stageContentUpdateRevision };
  update.done = new Promise((resolve) => { update.complete = resolve; });
  stageContentUpdatePending = update;
  // Let refreshes waiting on superseded thumbnail work follow its new owner.
  previous?.complete();
  return update;
}

function finishStageContentUpdate(update) {
  if (stageContentUpdatePending === update) stageContentUpdatePending = null;
  update.complete();
}

let currentAlertsSnapshot = { alert: null, queue: [], nurseryAlerts: [] };

let activeLiveLayersPage = "nursery";

let recentAlertMessages = [];

let alertTokenDefinitionsDraft = {};

const READY_ALERT_MESSAGES = Object.freeze([
  "The service will begin shortly.",
  "Please silence your mobile devices.",
  "Your vehicle lights are on.",
  "Please move your vehicle.",
  "Please check in at the information desk.",
]);

function syncLowerThirdFeatureAvailability() {
  syncBuiltInLowerThirdFeatureAvailability();
  const lowerThirdEnabled = isBibleLowerThirdFeatureEnabled();
  document.querySelectorAll("[data-lower-third-feature]").forEach((element) => {
    const unavailable =
      !lowerThirdEnabled ||
      (element.id === "songLowerThirdPanel" && !currentWorkspaceSong);
    element.hidden = unavailable;
    element.setAttribute("aria-hidden", unavailable ? "true" : "false");
  });
  const bibleButton = document.getElementById("openBibleWorkspaceBtn");
  if (bibleButton) bibleButton.hidden = !bibleUiEnabled;
  if (!bibleUiEnabled && document.getElementById("bibleWorkspace")?.hidden === false) {
    hideBibleWorkspace();
  }
}

function applyLowerThirdOutputPreferences(prefs = {}) {
  setScheduleState({ bibleUiEnabled: prefs?.bibleUiEnabled !== false }, { notify: false });
  lowerThirdUiEnabled = prefs?.lowerThirdUiEnabled !== false;
  syncLowerThirdFeatureAvailability();
  syncScheduleAfterBibleFeatureChange();
  const color = String(prefs?.lowerThirdChromaKeyColor || "").trim();
  setOutputState({ lowerThirdPreferenceChromaKeyColor: /^#[0-9a-f]{6}$/i.test(color)
    ? color
    : SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR });
  if (!projectScriptureOverrides.lowerThirdChromaKeyColor) {
    bibleDesignerState.lowerThirdChromaKeyColor = lowerThirdPreferenceChromaKeyColor;
  }
  const input = document.getElementById("bibleLowerThirdChromaKeyInput");
  if (input) input.value = bibleDesignerState.lowerThirdChromaKeyColor;
  if (document.getElementById("bibleWorkspace")?.hidden === false) {
    applyBiblePreview(bibleDesignerState, { show: false });
  }
  if (bibleLowerThirdOutputActive) {
    if (activeLowerThirdContentType === "song") {
      sendBibleLowerThirdTextMessage(buildSongLowerThirdMessage());
    } else if (activeLowerThirdContentType === "bible") {
      void sendBibleLowerThirdTextToOutput(bibleDesignerState);
    }
  }
}

function nonTextPresentationObjects(objects) {
  return (Array.isArray(objects) ? objects : [])
    .filter((object) => object?.kind === "image" || object?.kind === "shape")
    .map((object) => ({ ...object }));
}

function clearTextFromPresentationMessage(message = {}) {
  const cleared = {
    ...message,
    blocks: [],
    text: "",
    bodyText: "",
    fullBodyText: "",
    referenceText: "",
    attributionText: "",
    copyrightText: "",
    lowerThirdSegments: [],
    lowerThirdSegmentIndex: 0,
    lowerThirdSegmentCount: 0,
  };
  const slideObjects = nonTextPresentationObjects(message.slideObjects);
  if (slideObjects.length > 0) {
    cleared.slideObjects = slideObjects;
  } else {
    delete cleared.slideObjects;
  }
  delete cleared.slideTextObjects;
  return cleared;
}

function shouldApplyLiveTextClearState(type, options = {}) {
  return (
    options.respectLiveTextClearState !== false &&
    liveTextClearActive &&
    (type === "bible" ||
      type === "song" ||
      type === "deck" ||
      type === "lower-third")
  );
}

function rememberAudienceTextMessage(type, message) {
  const copy = message && typeof message === "object" ? { ...message } : null;
  if (type === "bible") {
    setOutputState({ lastAudienceBibleTextMessage: copy });
    notifyPresentationChanged();
  } else if (type === "song") {
    setOutputState({ lastAudienceSongTextMessage: copy });
    notifyPresentationChanged();
  }
}

function sendAudienceTextMessage(type, message, options = {}) {
  const remember = options.remember !== false;
  const clearToggle = options.clearToggle !== false;
  const applyClearState = shouldApplyLiveTextClearState(type, options);
  const audienceContentKind = type === "bible" ? "scripture" : type === "song" ? "song" : null;
  const themedMessage = audienceContentKind
    ? themeAudienceMessageIfApplied(message, audienceContentKind)
    : message;
  if (remember) {
    rememberAudienceTextMessage(type, themedMessage);
  }
  const outgoingMessage = audienceTextMessageForSend(type, themedMessage, options);
  send(
    "update-text",
    options.expectedPlaybackId
      ? { ...outgoingMessage, playbackId: String(options.expectedPlaybackId) }
      : outgoingMessage,
  );
  // Output startup and slipstream transitions can send the new audience
  // payload before currentQueueIndex is committed. Capture the owning cue at
  // the send boundary so stage notes cannot be borrowed from the outgoing cue.
  const stageItem = Object.prototype.hasOwnProperty.call(options, "stageItem")
    ? options.stageItem
    : currentLiveQueueItem();
  void syncStageContentFromAudienceMessage(type, themedMessage, stageItem);
  if (clearToggle && !applyClearState) {
    setOutputState({ liveTextClearActive: false });
  }
  updateClearLiveTextButtonState();
  updateOutputHoldButtonStates();
}

function livePresentationForStage(type, message = {}, item = currentLiveQueueItem()) {
  const embedded = message?.resolvedPresentation;
  const embeddedCount = Array.isArray(embedded?.slides) ? embedded.slides.length : 0;
  if (embeddedCount > 1) return embedded;
  if (type === "song") {
    const sourceItem = isQueueItemSong(item)
      ? songItemForAudienceResolution(item)
      : songItemForAudienceResolution(currentSongPresentationItem());
    const live = sourceItem
      ? resolvedSongPresentation(sourceItem)?.resolvedPresentation
      : currentResolvedSongPresentation()?.resolvedPresentation;
    if ((live?.slides?.length || 0) > embeddedCount) return live;
  }
  if (type === "bible") {
    const live = lastAudienceBibleTextMessage?.resolvedPresentation || embedded;
    if ((live?.slides?.length || 0) > embeddedCount) return live;
  }
  return embedded || null;
}

async function sendCachedStageContent() {
  const status = await invoke("get-output-status").catch(() => null);
  if (status?.stage?.window !== "open") return false;
  stageSessionIdCache = status.sessionId || stageSessionIdCache;
  return sendStageLayer("content", stageContentCache);
}

async function clearStageWidgetsIfLiveItemChanged(item, nextServiceItem) {
  const owner = item || null;
  if (owner === stageWidgetsOwnerItem && nextServiceItem === (stageContentCache.serviceItem || "")) return;
  stageWidgetsOwnerItem = owner;
  setLastStageCountdownSecond(-1);
  await sendStageLayer("widgets", {}, "layer.clear");
}

function purgeApiBibleStageContent({ stage, audience }) {
  if (stage || audience || stageContentCache.apiBible) {
    return resetStageContentForProjectChange(stageContentCache.profile);
  }
  // A cue waiting on a thumbnail or widget clear isn't in either cache yet.
  // Cancel it without blanking the unrelated cue currently on stage.
  if (stageContentUpdatePending?.apiBible) {
    stageContentUpdateRevision++;
    finishStageContentUpdate(stageContentUpdatePending);
  }
}

async function resetStageContentForProjectChange(profile = "current-next") {
  const updateRevision = ++stageContentUpdateRevision;
  // Invalidate outstanding content sends before waiting for the stage status.
  nextStageRevision("content");
  stageContentUpdatePending?.complete();
  stageContentUpdatePending = null;
  stageWidgetsOwnerItem = null;
  stageWebBibleUsage = null;
  const empty = {
    current: "Waiting for live content",
    currentMedia: null,
    next: "",
    nextSlide: "",
    nextIsItem: false,
    nextMedia: null,
    pptxSlideIndex: null,
    currentMediaSourcePath: "",
    serviceItem: "",
    sectionLabel: "",
    notes: "",
    slideNotes: "",
    countdown: "",
    profile,
  };
  setOutputState({ stageContentCache: empty });
  setLastStageCountdownSecond(-1);
  const status = await invoke("get-output-status").catch(() => null);
  if (updateRevision !== stageContentUpdateRevision) return false;
  if (status?.sessionId) stageSessionIdCache = status.sessionId;
  await sendStageLayer("widgets", {}, "layer.clear").catch((error) =>
    console.error("Could not clear stage widgets for project change:", error),
  );
  if (updateRevision !== stageContentUpdateRevision) return false;
  await sendStageLayer("content", empty).catch((error) =>
    console.error("Could not reset stage content for project change:", error),
  );
}

const stageResolvedMediaPaths = new WeakMap();

async function resolveStageMediaPathForItem(item, preferredPath = "") {
  if (typeof preferredPath === "string" && preferredPath) return preferredPath;
  if (!item || typeof item !== "object") return "";
  const liveSource = item.liveSource;
  const cached = stageResolvedMediaPaths.get(item);
  const cacheRevision = `${item.path || ""}\u0000${liveSource?.strategy || ""}\u0000${liveSource?.snapshotId || ""}`;
  if (cached && cached.revision === cacheRevision && cached.path) {
    return cached.path;
  }
  let resolved = typeof item.path === "string" ? item.path : "";
  if (
    liveSource?.strategy !== "snapshot" ||
    typeof resolveQueueItemMediaPath !== "function"
  ) {
    return resolved;
  }
  try {
    const candidate = await resolveQueueItemMediaPath(item);
    if (typeof candidate === "string" && candidate) {
      resolved = candidate;
      stageResolvedMediaPaths.set(item, { revision: cacheRevision, path: resolved });
    }
  } catch {}
  return resolved;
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

function stageMediaRevisionForItem(item) {
  const baseline = item?.baseline;
  const liveSource = item?.liveSource;
  return [
    liveSource?.snapshotId || "",
    baseline?.hash || baseline?.fileHash || "",
    Number.isFinite(baseline?.mtimeMs) ? baseline.mtimeMs : "",
    Number.isFinite(baseline?.size) ? baseline.size : "",
  ]
    .filter(Boolean)
    .join(":");
}

async function resolveStageNextMedia(item, nextContent = {}) {
  if (
    !nextContent.nextIsItem &&
    isQueueItemPptx(item) &&
    Number.isInteger(nextContent.pptxSlideIndex) &&
    nextContent.pptxSlideIndex >= 0
  ) {
    const filePath = await resolveStageMediaPathForItem(
      item,
      nextContent.currentMediaSourcePath,
    );
    if (!filePath) return null;
    return {
      kind: "pptx",
      name: queueItemStageLabel(item) || "",
      sourcePath: filePath,
      slideIndex: nextContent.pptxSlideIndex,
      revision: stageMediaRevisionForItem(item),
    };
  }
  if (!nextContent.nextIsItem) return null;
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
  const itemIndex = item ? mediaQueue.indexOf(item) : -1;
  const nextItem =
    cueItem ||
    (itemIndex >= 0
      ? mediaQueue
          .slice(itemIndex + 1)
          .find((candidate) =>
            typeof isScheduleItemCurrentlyPlayable === "function"
              ? isScheduleItemCurrentlyPlayable(candidate)
              : Boolean(candidate),
          ) || null
      : null);
  if (!nextItem) return null;
  const kind = isQueueItemAudio(nextItem)
    ? "audio"
    : isQueueItemPptx(nextItem)
      ? "pptx"
      : isQueueItemImage(nextItem)
        ? "image"
        : isQueueItemVideo(nextItem)
          ? "video"
          : "text";
  const name = queueItemStageLabel(nextItem) || "";
  const revision = stageMediaRevisionForItem(nextItem);
  if (kind === "pptx") {
    const filePath = await resolveStageMediaPathForItem(nextItem);
    return {
      kind,
      name,
      sourcePath: filePath,
      slideIndex:
        Number.isInteger(nextItem.pptxSlideIndex) && nextItem.pptxSlideIndex >= 0
          ? nextItem.pptxSlideIndex
          : 0,
      revision,
    };
  }
  if (kind === "image" || kind === "video") {
    const filePath = await resolveStageMediaPathForItem(nextItem);
    const thumb = filePath
      ? await invoke("stage-item-thumbnail", { kind, path: filePath, revision }).catch(
          () => null,
        )
      : null;
    return {
      kind,
      name,
      revision,
      ...(typeof thumb?.thumbnailUrl === "string" && thumb.thumbnailUrl
        ? { thumbnailUrl: thumb.thumbnailUrl }
        : {}),
    };
  }
  return { kind, name };
}

/**
 * Opted-in schedule notes for the live cue: its group's note, then its own.
 * Never used for audience or lower-third payloads.
 */
function liveScheduleItemStageNotes(item = currentLiveQueueItem()) {
  if (!item) return "";
  return scheduleItemStageNotes(item, scheduleGroupForItem(mediaQueue, item));
}

async function syncStageContentFromAudienceMessage(
  type,
  message = {},
  item = currentLiveQueueItem(),
) {
  const update = beginStageContentUpdate();
  const updateRevision = update.revision;
  try {
    update.apiBible = type === "bible" && String(message?.version || "").startsWith("apibible.");
    const presentation = livePresentationForStage(type, message, item);
    const itemIndex = item ? mediaQueue.indexOf(item) : -1;
    const payload = stageContentFromPresentation(
      { ...message, resolvedPresentation: presentation || message?.resolvedPresentation },
      {
        type,
        nextItemText: itemIndex >= 0 ? nextPlayableQueueItemStageText(itemIndex) : "",
        itemNotes: liveScheduleItemStageNotes(item),
        slides: presentation?.slides,
      },
    );
    const usage = update.apiBible &&
      message?.attribution?.viewId &&
      String(message?.bodyText || message?.text || "").trim()
        ? {
            version: message.version,
            viewId: String(message.attribution.viewId),
            reference: String(message.reference || message.referenceText || payload.serviceItem || "").trim(),
          }
        : null;
    const nextSlide = payload.nextIsItem ? "" : payload.next || "";
    const nextContent = stageNextContentForItem(item, {
      nextSlide,
      nextItemText: itemIndex >= 0 ? nextPlayableQueueItemStageText(itemIndex) : "",
      mediaKind: "text",
    });
    const nextMedia =
      typeof resolveStageNextMedia === "function"
        ? await resolveStageNextMedia(item, nextContent)
        : null;
    if (updateRevision !== stageContentUpdateRevision) return false;
    await clearStageWidgetsIfLiveItemChanged(item, payload.serviceItem);
    if (updateRevision !== stageContentUpdateRevision) return false;
    stageWebBibleUsage = usage;
    setOutputState({ stageContentCache: {
        ...stageContentCache,
        ...payload,
        apiBible: update.apiBible,
        ...nextContent,
        nextMedia,
      } });
    return sendCachedStageContent();
  } finally {
    finishStageContentUpdate(update);
  }
}

async function syncStageContentFromQueueItem(
  item = currentLiveQueueItem(),
  options = {},
) {
  if (!item) return false;
  const update = beginStageContentUpdate();
  const updateRevision = update.revision;
  try {
    const serviceItem = queueItemStageLabel(item);
    const nextContent = stageNextContentForItem(item, {
      nextSlide: "",
      nextPptxSlideIndex: null,
      currentMediaSourcePath: options.currentMediaSourcePath || "",
      mediaKind: options.mediaKind,
    });
    const nextMedia =
      typeof resolveStageNextMedia === "function"
        ? await resolveStageNextMedia(item, nextContent)
        : null;
    if (updateRevision !== stageContentUpdateRevision) return false;
    await clearStageWidgetsIfLiveItemChanged(item, serviceItem);
    if (updateRevision !== stageContentUpdateRevision) return false;
    // This generic path is also used when a text cue is lower-third-only and no
    // audience payload exists to build richer stage content. Explicitly reset
    // slide notes so content from the previous cue cannot linger.
    stageWebBibleUsage = null;
    setOutputState({ stageContentCache: {
        ...stageContentCache,
        apiBible: false,
        current: queueItemStageLabel(item) || "Live content",
        ...nextContent,
        nextMedia,
        serviceItem,
        slideNotes: "",
        notes: liveScheduleItemStageNotes(item),
      } });
    return sendCachedStageContent();
  } finally {
    finishStageContentUpdate(update);
  }
}

/**
 * Re-merge stage notes after a schedule note edit, without re-resolving
 * slides. Only sends when the stage text actually changes.
 */
async function refreshStageNotesForLiveItem(options = {}) {
  const refreshRevision = ++stageNotesRefreshRevision;
  // Notes/Next edits must not cancel an authoritative take while its thumbnail
  // is loading, or merge the outgoing cue's metadata into the incoming cue.
  while (stageContentUpdatePending) {
    await stageContentUpdatePending.done;
    if (refreshRevision !== stageNotesRefreshRevision) return false;
  }
  const hasRevision =
    typeof stageContentUpdateRevision === "number" && stageContentUpdateRevision > 0;
  const item = hasRevision ? stageWidgetsOwnerItem : currentLiveQueueItem();
  if (!item && !stageContentCache.current) return false;
  const updateRevision = stageContentUpdateRevision;
  const notes = mergeStageNotes(
    liveScheduleItemStageNotes(item),
    stageContentCache.slideNotes || "",
  );
  const nextContent =
    typeof stageNextContentForItem === "function"
      ? stageNextContentForItem(item, {
          nextSlide: stageContentCache.nextSlide || "",
          nextPptxSlideIndex: stageContentCache.pptxSlideIndex,
          currentMediaSourcePath: stageContentCache.currentMediaSourcePath || "",
          mediaKind: stageContentCache.currentMedia?.kind,
        })
      : (() => {
          const nextIsItem =
            stageContentCache.nextIsItem === true || !(stageContentCache.next || "");
          const next = nextIsItem
            ? nextPlayableQueueItemStageText(mediaQueue.indexOf(item))
            : stageContentCache.next;
          return {
            next,
            nextIsItem: nextIsItem && Boolean(next),
          };
        })();
  const nextMedia =
    typeof resolveStageNextMedia === "function"
      ? await resolveStageNextMedia(item, nextContent)
      : stageContentCache.nextMedia || null;
  if (
    refreshRevision !== stageNotesRefreshRevision ||
    updateRevision !== stageContentUpdateRevision
  ) {
    return false;
  }
  const prevMediaJson = JSON.stringify(stageContentCache.nextMedia || null);
  const nextMediaJson = JSON.stringify(nextMedia || null);
  if (
    !options.forceSend &&
    notes === (stageContentCache.notes || "") &&
    nextContent.next === (stageContentCache.next || "") &&
    nextContent.nextIsItem === Boolean(stageContentCache.nextIsItem) &&
    prevMediaJson === nextMediaJson
  ) {
    return false;
  }
  setOutputState({ stageContentCache: {
      ...stageContentCache,
      ...nextContent,
      nextMedia,
      notes,
    } });
  return sendCachedStageContent();
}

function nextStageRevision(layer) {
  const next = Math.max(Date.now(), (stageLayerRevisions.get(layer) || 0) + 1);
  stageLayerRevisions.set(layer, next);
  return next;
}

async function sendStageLayer(
  layer,
  payload = {},
  type = "layer.set",
  allowSessionRefresh = true,
  reservedRevision = nextStageRevision(layer),
) {
  // A newer cue can replace the cache before its own status lookup finishes.
  // Keep this command's receipt private and paired with its original payload.
  const apiBible = layer === "content" && type === "layer.set" && payload?.apiBible === true;
  const usage = apiBible ? stageWebBibleUsage : null;
  if (!stageSessionIdCache) {
    const status = await invoke("get-output-status").catch(() => null);
    if (stageLayerRevisions.get(layer) !== reservedRevision || (apiBible && usage !== stageWebBibleUsage)) {
      return { delivered: false, reason: "superseded" };
    }
    stageSessionIdCache = status?.sessionId || "";
  }
  if (!stageSessionIdCache) return { delivered: false, reason: "stage-closed" };
  const showsScripture = usage && payload.profile !== "clock";
  const command = createOutputCommand({
    commandId: globalThis.crypto?.randomUUID?.() || `stage-${Date.now()}-${Math.random()}`,
    sessionId: stageSessionIdCache,
    revision: reservedRevision,
    targetRole: "stage",
    type,
    layer,
    payload,
  });
  const result = await invoke("stage-output-command", command).catch((error) => {
    console.error(`Could not deliver stage ${layer} command:`, error);
    return { delivered: false, reason: "error" };
  });
  if (stageLayerRevisions.get(layer) !== reservedRevision) {
    return { delivered: false, reason: "superseded" };
  }
  if (result?.reason === "session-mismatch" && allowSessionRefresh) {
    if (apiBible && usage !== stageWebBibleUsage) return { delivered: false, reason: "superseded" };
    // The stage window was recreated while this command was in flight (for
    // example the operator enabled the stage output mid-presentation). Adopt
    // the new session and resend once with the original revision so an older
    // payload cannot overtake a newer update to the same layer.
    stageSessionIdCache = result.sessionId || "";
    return sendStageLayer(layer, payload, type, false, reservedRevision);
  }
  if (result?.delivered === true && showsScripture) {
    reportWebBibleUsage({ ...usage, displayKind: "stage" });
  }
  return result;
}

function updateStageStatusUi(status) {
  setOutputState({ latestOutputStatus: status || latestOutputStatus });
  const stage = status?.stage || {};
  if (status?.sessionId) stageSessionIdCache = status.sessionId;
  const open = stage.window === "open";
  const text = open
    ? `Stage output open · ${stage.privateMessage === "live" ? "private message live" : stage.profile || "ready"}`
    : "Stage output closed";
  const label = document.getElementById("stageOutputStatus");
  if (label) label.textContent = text;
  const dot = document.getElementById("stageNavStatus");
  dot?.classList.toggle("is-open", open);
  dot?.setAttribute("aria-label", text);
  const alertDot = document.getElementById("alertNavStatus");
  const alertLive = status?.audience?.alert === "live" || status?.stage?.alert === "live";
  alertDot?.classList.toggle("is-live", alertLive);
  alertDot?.setAttribute("aria-label", alertLive ? "Alert live" : "No live alert");
  void syncStageRendererPreviewCapture().catch(() => {});
}

function audienceAlertDraft() {
  const route = document.getElementById("alertRouteSelect")?.value || "audience";
  const countdownValue = document.getElementById("alertCountdownTarget")?.value || "";
  const countdownTarget = Date.parse(countdownValue);
  const tokenDefinitions = structuredClone(alertTokenDefinitionsDraft);
  if (Number.isFinite(countdownTarget)) {
    tokenDefinitions.countdown = {
      type: "countdown",
      target: new Date(countdownTarget).toISOString(),
      allowOverrun: false,
    };
  }
  return {
    id: globalThis.crypto?.randomUUID?.() || `alert-${Date.now()}`,
    kind: "general",
    title: "",
    message: document.getElementById("alertMessageText")?.value?.trim() || "",
    backgroundColor: document.getElementById("messageAlertBackgroundColor")?.value || "#7a1010",
    textColor: document.getElementById("messageAlertTextColor")?.value || "#ffffff",
    mode: "scroll-needed",
    priority: "normal",
    durationMs: Math.max(0, Number(document.getElementById("alertDurationSeconds")?.value) || 0) * 1000,
    dismissAtCountdownEnd: document.getElementById("alertDismissAtCountdownEnd")?.checked === true,
    repeatCount: Math.max(1, Number(document.getElementById("alertRepeatCount")?.value) || 1),
    routes: { audience: route !== "stage", stage: route === "stage" || route === "both" },
    tokenDefinitions,
  };
}

function updateAlertsSnapshot(result) {
  if (!result) return;
  currentAlertsSnapshot = {
    alert: result.alert || null,
    queue: Array.isArray(result.queue) ? result.queue : [],
    nurseryAlerts: Array.isArray(result.nurseryAlerts) ? result.nurseryAlerts : [],
  };
  updateStageStatusUi(result.status);
  renderAlertLists();
  updateAlertComposerActions();
  syncConfidenceMonitorCarousel();
  syncStreamRendererPreviewCapture();
}

function renderAlertLists() {
  const nurseryList = document.getElementById("nurseryAlertList");
  const nurseryRows = currentAlertsSnapshot.nurseryAlerts.map((alert) => alertQueueRow(alert, true, true));
  if (nurseryList) {
    if (nurseryRows.length) nurseryList.replaceChildren(...nurseryRows);
    else {
      const empty = document.createElement("p");
      empty.className = "live-layer-empty-state";
      empty.textContent = "No nursery alerts are on screen.";
      nurseryList.replaceChildren(empty);
    }
  }
  const messageList = document.getElementById("messageAlertQueue");
  const rows = [
    ...(currentAlertsSnapshot.alert ? [alertQueueRow(currentAlertsSnapshot.alert, true)] : []),
    ...currentAlertsSnapshot.queue.map((alert) => alertQueueRow(alert)),
  ];
  if (messageList) {
    if (rows.length) messageList.replaceChildren(...rows);
    else {
      const empty = document.createElement("p");
      empty.className = "live-layer-empty-state";
      empty.textContent = "No messages are live or waiting.";
      messageList.replaceChildren(empty);
    }
  }
}

function updateAlertComposerActions() {
  const nurseryReady = Boolean(document.getElementById("nurseryAlertIdentifier")?.value?.trim());
  const messageReady = Boolean(document.getElementById("alertMessageText")?.value?.trim());
  const nurseryButton = document.getElementById("addNurseryAlertBtn");
  const messageButton = document.getElementById("showAudienceAlertBtn");
  const stopButton = document.getElementById("clearAudienceAlertBtn");
  if (nurseryButton) nurseryButton.disabled = !nurseryReady;
  const draft = audienceAlertDraft();
  const count = document.getElementById("alertCount");
  if (count) count.textContent = (document.getElementById("alertMessageText")?.value.length || 0) + " / 500";
  const preview = document.getElementById("alertPreview");
  if (preview) {
    preview.style.color = draft.textColor;
    preview.style.background = draft.backgroundColor;
    preview.textContent = resolveAlertTokens(draft.message, draft.tokenDefinitions);
  }
  for (const id of ["queueAudienceAlertBtn", "updateAudienceAlertBtn"]) {
    const action = document.getElementById(id);
    if (action) action.disabled = !messageReady ||
      (id === "updateAudienceAlertBtn" && !currentAlertsSnapshot.alert);
  }
  if (messageButton) messageButton.disabled = !messageReady;
  if (stopButton) stopButton.disabled = !currentAlertsSnapshot.alert;
}

async function addNurseryAlertFromDraft() {
  const input = document.getElementById("nurseryAlertIdentifier");
  const identifier = input?.value?.trim() || "";
  if (!identifier) {
    showGnomeToast("Enter a nursery identifier");
    input?.focus();
    return;
  }
  const result = await invoke("alerts:show", {
    kind: "nursery",
    identifier,
    backgroundColor: document.getElementById("nurseryAlertBackgroundColor")?.value || "#7a1010",
    textColor: document.getElementById("nurseryAlertTextColor")?.value || "#ffffff",
    durationMs: 0,
    routes: { audience: true, stage: false },
  });
  if (input) input.value = "";
  updateAlertsSnapshot(result);
  updateAlertComposerActions();
}

async function showAudienceAlert(action = currentAlertsSnapshot.alert ? "update" : "immediate") {
  const alert = audienceAlertDraft();
  alert.action = action;
  if (action === "update") alert.id = currentAlertsSnapshot.alert?.id;
  if (!alert.message) {
    showGnomeToast("Enter an alert message");
    document.getElementById("alertMessageText")?.focus();
    return false;
  }
  if (
    /\{\{\s*countdown(?:\s*|:[^}]+)\}\}/i.test(alert.message) &&
    !Number.isFinite(Date.parse(alert.tokenDefinitions?.countdown?.target || "")) &&
    !/\{\{\s*countdown:[^}]+\}\}/i.test(alert.message)
  ) {
    showGnomeToast("Choose when the countdown should end");
    const target = document.getElementById("alertCountdownTarget");
    target?.closest("details")?.setAttribute("open", "");
    target?.focus();
    return false;
  }
  if (
    alert.dismissAtCountdownEnd &&
    !Number.isFinite(Date.parse(alert.tokenDefinitions?.countdown?.target || ""))
  ) {
    showGnomeToast("Choose when the countdown should end");
    const target = document.getElementById("alertCountdownTarget");
    target?.closest("details")?.setAttribute("open", "");
    target?.focus();
    return false;
  }
  if (alert.routes.stage) {
    await populateStageDisplaySelect();
    if (!await ensureStageOutput()) return false;
  }
  let result;
  try {
    result = await invoke("alerts:show", alert);
  } catch (error) {
    updateAlertsSnapshot(await invoke("alerts:get").catch(() => null));
    showGnomeToast("Message failed · " + error.message);
    return false;
  }
  updateAlertsSnapshot(result);
  await rememberRecentAlertMessage(
    alert.message,
    alert.tokenDefinitions,
    alert.dismissAtCountdownEnd,
  );
  showGnomeToast(action === "update" ? "Current message updated" :
    action === "queue" && result.alert?.id !== alert.id ? "Message queued" : "Message shown");
  return true;
}

function renderQuickAlertMessages() {
  const select = document.getElementById("quickAlertMessageSelect");
  if (!select) return;
  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Choose a common or recent message…";
  select.appendChild(placeholder);
  appendQuickMessageGroup(select, "Ready to use", READY_ALERT_MESSAGES);
  appendQuickMessageGroup(select, "Recently used", recentAlertMessages);
  select.value = "";
}

async function rememberRecentAlertMessage(
  message,
  tokenDefinitions = {},
  dismissAtCountdownEnd = false,
) {
  const normalized = String(message || "").trim();
  if (!normalized) return;
  const recentEntry = {
    message: normalized,
    tokenDefinitions: structuredClone(tokenDefinitions),
    dismissAtCountdownEnd: dismissAtCountdownEnd === true,
  };
  recentAlertMessages = [
    recentEntry,
    ...recentAlertMessages.filter((item) =>
      String(typeof item === "string" ? item : item.message || "").toLocaleLowerCase() !==
      normalized.toLocaleLowerCase()),
  ].slice(0, 8);
  renderQuickAlertMessages();
  await invoke("set-setting", "recentAlertMessages", recentAlertMessages).catch(() => {});
}

function useQuickAlertMessage() {
  const select = document.getElementById("quickAlertMessageSelect");
  const input = document.getElementById("alertMessageText");
  if (!select?.value || !input) return;
  input.value = select.value.slice(0, input.maxLength);
  try {
    alertTokenDefinitionsDraft = JSON.parse(
      select.selectedOptions[0]?.dataset.tokenDefinitions || "{}",
    );
  } catch {
    alertTokenDefinitionsDraft = {};
  }
  const countdownTarget = alertTokenDefinitionsDraft.countdown?.target;
  const countdownInput = document.getElementById("alertCountdownTarget");
  const dismissInput = document.getElementById("alertDismissAtCountdownEnd");
  if (dismissInput) {
    dismissInput.checked =
      select.selectedOptions[0]?.dataset.dismissAtCountdownEnd === "true";
  }
  if (countdownInput && Number.isFinite(Date.parse(countdownTarget || ""))) {
    const local = new Date(countdownTarget);
    const localOffset = local.getTimezoneOffset() * 60000;
    countdownInput.value = new Date(local.getTime() - localOffset).toISOString().slice(0, 16);
  } else if (countdownInput) {
    countdownInput.value = "";
  }
  select.value = "";
  updateAlertComposerActions();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function insertAlertToken(token) {
  const input = document.getElementById("alertMessageText");
  if (!input) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  if (input.value.length + token.length - (end - start) > input.maxLength) {
    showGnomeToast("The token would exceed 500 characters");
    return;
  }
  input.setRangeText(token, start, end, "end");
  updateAlertComposerActions();
  input.focus();
}

async function clearAudienceAlert() {
  const result = await invoke("alerts:clear");
  updateAlertsSnapshot(result);
  showGnomeToast(result?.alert ? "Next queued alert shown" : "Alert cleared");
  return true;
}

const LIVE_LAYER_PAGE_ORDER = ["nursery", "message"];

function selectLiveLayersPage(page, { focus = false } = {}) {
  const selected = LIVE_LAYER_PAGE_ORDER.includes(page) ? page : "nursery";
  activeLiveLayersPage = selected;
  for (const tab of document.querySelectorAll("[data-live-layer-tab]")) {
    const active = tab.dataset.liveLayerTab === selected;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  for (const panel of document.querySelectorAll("[data-live-layer-page]")) {
    panel.hidden = panel.dataset.liveLayerPage !== selected;
  }
  if (focus) {
    const focusTarget = selected === "nursery"
      ? document.getElementById("nurseryAlertIdentifier")
      : document.getElementById("alertMessageText");
    focusTarget?.focus();
  }
}

function handleLiveLayersTabKeydown(event) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const current = LIVE_LAYER_PAGE_ORDER.indexOf(event.currentTarget.dataset.liveLayerTab);
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? LIVE_LAYER_PAGE_ORDER.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + LIVE_LAYER_PAGE_ORDER.length) % LIVE_LAYER_PAGE_ORDER.length;
  selectLiveLayersPage(LIVE_LAYER_PAGE_ORDER[next], { focus: false });
  document.querySelector(`[data-live-layer-tab="${LIVE_LAYER_PAGE_ORDER[next]}"]`)?.focus();
}

async function openLiveLayers(page = activeLiveLayersPage) {
  document.getElementById("liveLayersBackdrop")?.removeAttribute("hidden");
  selectLiveLayersPage(page);
  const [alerts, recentMessages] = await Promise.all([
    invoke("alerts:get").catch(() => null),
    invoke("get-setting", "recentAlertMessages").catch(() => []),
  ]);
  recentAlertMessages = Array.isArray(recentMessages)
    ? recentMessages.filter((item) =>
      (typeof item === "string" && item.trim()) ||
      (item && typeof item.message === "string" && item.message.trim())).slice(0, 8)
    : [];
  renderQuickAlertMessages();
  updateAlertsSnapshot(alerts);
  updateAlertComposerActions();
  selectLiveLayersPage(page, { focus: true });
}

function closeLiveLayers() {
  document.getElementById("liveLayersBackdrop")?.setAttribute("hidden", "");
}

async function populateStageDisplaySelect() {
  const select = document.getElementById("stageDisplaySelect");
  if (!select) return;
  const result = await invoke("get-all-displays");
  select.options.length = 1;
  for (const display of result.displays || []) {
    const option = document.createElement("option");
    option.value = display.value;
    option.textContent = display.label;
    select.appendChild(option);
  }
  const desired = projectStageConfig.display || result.defaultStageDisplayIndex || "";
  select.value = [...select.options].some(option => option.value === desired) ? desired : "";
  const mirror = document.getElementById("settingsStageDisplay");
  if (mirror) {
    mirror.replaceChildren(...[...select.options].map(option => option.cloneNode(true)));
    mirror.value = select.value;
  }
}

async function ensureStageOutput() {
  const display = document.getElementById("stageDisplaySelect")?.value || "";
  if (!display) {
    showGnomeToast("Choose a stage output display");
    return false;
  }
  // Operators enable the stage output while a presentation is live; any
  // failure here must stay contained to the stage feature.
  try {
    const created = await invoke("create-stage-window", display);
    if (!created) return false;
    stageSessionIdCache = created.sessionId || stageSessionIdCache;
    await sendStageLayer("content", {
      ...stageContentCache,
      profile: document.getElementById("stageProfileSelect")?.value || "current-next",
    });
    updateStageStatusUi(await invoke("get-output-status"));
    return true;
  } catch (error) {
    console.error("Could not start the stage output:", error);
    showGnomeToast("Stage output could not be started");
    updateStageStatusUi(await invoke("get-output-status").catch(() => null));
    return false;
  }
}

async function showPrivateStageMessage() {
  const message = document.getElementById("stageMessageText")?.value?.trim() || "";
  if (!message) {
    showGnomeToast("Enter a private stage message");
    return false;
  }
  const revision = nextStageRevision("privateMessage");
  if (!(await ensureStageOutput())) return false;
  if (stageLayerRevisions.get("privateMessage") !== revision) return false;
  const result = await sendStageLayer("privateMessage", {
    schema: "ems.alert.v1",
    id: globalThis.crypto?.randomUUID?.() || `message-${Date.now()}`,
    kind: "privateStage",
    title: "Stage message",
    message: message.slice(0, 500),
    priority: "normal",
    routes: { audience: false, stage: true },
  }, "layer.set", true, revision);
  if (stageLayerRevisions.get("privateMessage") !== revision) return false;
  showGnomeToast(result?.delivered ? "Private message shown on stage" : "Stage message was not delivered");
  return result?.delivered === true;
}

async function clearPrivateStageMessage() {
  const revision = nextStageRevision("privateMessage");
  const result = await sendStageLayer("privateMessage", {}, "layer.clear", true, revision);
  if (stageLayerRevisions.get("privateMessage") !== revision) return false;
  showGnomeToast(result?.delivered ? "Private stage message cleared" : "Stage output is closed");
  return result?.delivered === true;
}

async function openStageControls() {
  if (!document.getElementById("settingsControlsBackdrop")?.hidden) {
    closeSettingsControls();
  }
  await populateStageDisplaySelect().catch(console.error);
  updateStageStatusUi(await invoke("get-output-status").catch(() => null));
  document.getElementById("stageControlsBackdrop")?.removeAttribute("hidden");
  if (navigationState.state !== NAVIGATION_STATES.STAGE) {
    navigationStateBeforeStage = navigationState.state;
  }
  navigationState.transition(NAVIGATION_STATES.STAGE);
  document.getElementById("stageMessageText")?.focus();
}

function closeStageControls() {
  document.getElementById("stageControlsBackdrop")?.setAttribute("hidden", "");
  if (navigationState.state === NAVIGATION_STATES.STAGE) {
    navigationState.transition(navigationStateBeforeStage);
  }
}

function selectedDisplayValueFromSelect(id) {
  const select = document.getElementById(id);
  if (!select || select.value === "") return null;
  return select.value;
}

function hasAudienceOutputSelected() {
  const selectId = currentMode === STREAMPLAYER ? "dspSelctStreams" : "dspSelct";
  return selectedDisplayValueFromSelect(selectId) !== null;
}

function hasLowerThirdOutputSelected() {
  if (!isBibleLowerThirdFeatureEnabled()) return false;
  return selectedDisplayValueFromSelect("lowerThirdDspSelct") !== null;
}

function hasLiveLowerThirdText(contentType = null) {
  if (!isBibleLowerThirdFeatureEnabled() || !bibleLowerThirdOutputActive) return false;
  if (!activeLowerThirdContentType) return false;
  return contentType ? activeLowerThirdContentType === contentType : true;
}

function hasLiveAudiencePptx() {
  return activeMediaWindowContentType === "pptx" && isActiveMediaWindow();
}

function canClearLiveText() {
  return Boolean(
    hasLiveAudienceTextPresentation("bible") ||
      hasLiveAudienceTextPresentation("song") ||
      hasLiveLowerThirdText() ||
      hasLiveAudiencePptx(),
  );
}

function hasLiveAudienceTextPresentation(type) {
  if (activeMediaWindowContentType !== type) return false;
  if (isActiveMediaWindow()) return true;
  if (type === "bible") {
    return Boolean(
      bibleShowNowModeActive ||
        (isQueuePlaying && isQueueItemBible(currentLiveQueueItem())) ||
        (isPlaying && !activeLiveStream),
    );
  }
  if (type === "song") {
    return Boolean(
      songShowNowModeActive ||
        (isQueuePlaying && isQueueItemSong(currentLiveQueueItem())) ||
        (isPlaying && !activeLiveStream),
    );
  }
  return false;
}

let liveBackgroundOnly = false;
let backgroundOnlyRevision = 0;

// A slow take can finish after the operator has toggled the mode again.
function backgroundOnlyReleaseForTake() {
  const revision = backgroundOnlyRevision;
  return (taken) => {
    if (taken && liveBackgroundOnly && revision === backgroundOnlyRevision) setLiveBackgroundOnly(false);
    return taken;
  };
}

function setLiveBackgroundOnly(active, available = canClearLiveText()) {
  const next = available && active;
  if (liveBackgroundOnly !== next) {
    liveBackgroundOnly = next;
    backgroundOnlyRevision++;
    send("set-live-background-only", next);
  }
  const backgroundButton = document.getElementById("showBackgroundButton");
  if (backgroundButton) {
    backgroundButton.hidden = !available;
    backgroundButton.disabled = !available;
    backgroundButton.setAttribute("aria-pressed", String(liveBackgroundOnly));
    backgroundButton.classList.toggle("is-active", liveBackgroundOnly);
    backgroundButton.querySelector("span").textContent = liveBackgroundOnly ? "Restore Slide" : "Show Background";
    backgroundButton.title = liveBackgroundOnly ? "Restore live slide content" : "Show only the live slide background";
  }
}

function updateClearLiveTextButtonState() {
  const available = canClearLiveText();
  setLiveBackgroundOnly(liveBackgroundOnly, available);
  if (!available && liveTextClearActive) {
    setOutputState({ liveTextClearActive: false });
    // Clear Text is also tracked by the audience compositor. When the live
    // item changes to video, image, or another non-text source, the local
    // toggle becomes unavailable, but the compositor layer must be cleared as
    // well. Otherwise that stale layer hides the whole text canvas when the
    // next song is slipstreamed into the existing audience window.
    send("set-audience-clear-state", false);
  }
  const button = document.getElementById("clearLiveTextButton");
  if (!button) return;
  const textHidden = available && liveTextClearActive;
  const label = document.getElementById("clearLiveTextButtonLabel");
  const buttonLabel = textHidden ? "Show Text" : "Clear Text";
  const buttonDescription = textHidden
    ? "Show live text"
    : "Clear live text and keep background";
  button.hidden = !available;
  button.disabled = !available;
  button.setAttribute("aria-hidden", available ? "false" : "true");
  button.setAttribute("aria-label", buttonDescription);
  button.title = buttonDescription;
  button.setAttribute("aria-pressed", textHidden ? "true" : "false");
  button.classList.toggle("is-active", textHidden);
  if (label) label.textContent = buttonLabel;
}

async function clearLiveText() {
  const hasBibleText =
    hasLiveAudienceTextPresentation("bible") || hasLiveLowerThirdText("bible");
  const hasSongText =
    hasLiveAudienceTextPresentation("song") || hasLiveLowerThirdText("song");
  if (!hasBibleText && !hasSongText && !hasLiveAudiencePptx()) {
    showGnomeToast("No live text to clear");
    updateClearLiveTextButtonState();
    return false;
  }

  const restoringText = liveTextClearActive;
  let changed = false;
  if (hasBibleText) {
    changed =
      (restoringText
        ? await restoreLiveBibleText({ quiet: true })
        : await clearLiveBibleText({ quiet: true })) || changed;
  }
  if (hasSongText) {
    changed =
      (restoringText
        ? await restoreLiveSongText({ quiet: true })
        : await clearLiveSongText({ quiet: true })) || changed;
  }
  // The audience slide frame removes PowerPoint text when this layer is active.
  const hasPptx = hasLiveAudiencePptx();
  if (changed || hasPptx) {
    setOutputState({ liveTextClearActive: !restoringText });
    const hasAudienceText =
      hasLiveAudienceTextPresentation("bible") ||
      hasLiveAudienceTextPresentation("song") ||
      hasPptx;
    send("set-audience-clear-state", liveTextClearActive && hasAudienceText);
    showGnomeToast(restoringText ? "Live text restored" : "Live text cleared");
  } else {
    showGnomeToast(restoringText ? "Could not restore live text" : "Could not clear live text");
  }
  updateClearLiveTextButtonState();
  updateOutputHoldButtonStates();
  return changed || hasPptx;
}

function mediaSourceSupportsLowerThird(item) {
  if (!item) return false;
  // File/media identity wins over any stale text snapshot fields retained by
  // an older project. A PowerPoint or regular media item must never keep a
  // song/Scripture lower third visible merely because it carries legacy data.
  if (
    isQueueItemPptx(item) ||
    isQueueItemDeck(item) ||
    isQueueItemAudio(item) ||
    isQueueItemImage(item) ||
    isQueueItemVideo(item)
  ) {
    return false;
  }
  return isQueueItemBible(item) || isQueueItemSong(item);
}

async function clearLowerThirdForUnsupportedMediaSource(item) {
  if (mediaSourceSupportsLowerThird(item)) return false;
  if (scripturePresentation.state.status !== "idle") {
    scripturePresentation.dispatch({ type: "STOPPED" });
  }
  const updateToken = lowerThirdOutputUpdateToken + 1;
  setOutputState({ lowerThirdOutputUpdateToken: updateToken });
  const keyOnlyMessage = lowerThirdKeyOnlyMessage(
    lastLowerThirdBibleTextMessage || {},
    bibleDesignerState.lowerThirdChromaKeyColor || SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR,
  );
  // Drop the live content type before the send so the header's clear/restore
  // control cannot put the old cue back on air over the new schedule item.
  setOutputState({ activeLowerThirdContentType: null });
  setBibleLowerThirdLiveCueKey("");
  clearSongLowerThirdLiveKey();
  // This is an imperative renderer reset, separate from the normal text
  // update/diff pipeline. It guarantees stale song object DOM is destroyed.
  send("clear-lower-third-text", {
    chromaKeyColor: keyOnlyMessage.chromaKeyColor,
  });
  const rendererCleared = await invoke("clear-lower-third-text-now", {
    chromaKeyColor: keyOnlyMessage.chromaKeyColor,
  }).catch((error) => {
    console.error("Failed to confirm lower-third clear:", error);
    return false;
  });
  if (updateToken !== lowerThirdOutputUpdateToken) return false;
  if (!rendererCleared && bibleLowerThirdOutputActive) {
    console.warn("Lower-third renderer did not acknowledge the clear update");
  }
  sendBibleLowerThirdTextMessage(keyOnlyMessage, {
    remember: false,
    clearToggle: false,
    respectLiveTextClearState: false,
  });
  renderSongLowerThirdControls();
  return true;
}

async function updateLowerThirdForSupportedScheduleItem(item, expectedRevision = null) {
  if (!mediaSourceSupportsLowerThird(item) || !hasLowerThirdOutputSelected()) {
    return false;
  }
  if (!isBibleLowerThirdFeatureEnabled()) return false;
  if (isQueueItemBible(item)) {
    const requestRevision = audiencePlaybackCoordinator.requestRevision;
    const isCurrent = () => requestRevision === audiencePlaybackCoordinator.requestRevision;
    // Reserve ownership before lookup so a newer clear or lookup wins.
    const updateToken = lowerThirdOutputUpdateToken + 1;
    setOutputState({ lowerThirdOutputUpdateToken: updateToken });
    const entry = await resolvedBibleEntryForItem(item);
    if (!isCurrent() || updateToken !== lowerThirdOutputUpdateToken) return false;
    return ensureBibleLowerThirdOutput(entry, expectedRevision, isCurrent);
  }
  if (isQueueItemSong(item)) {
    return sendSongLowerThirdForLiveItem();
  }
  return false;
}

function liveThemeFields(resolved) {
  const typography = resolved.typography || {};
  const background = resolved.canvas?.background || {};
  const backgroundMedia = background.assetUrl || background.url || background.path || "";
  const textFrame = resolved.textFrame || {};
  return {
    fontFamily: typography.fontFamily,
    fontSize: typography.fontSize,
    minFontSize: typography.minFontSize,
    fontWeight: typography.fontWeight,
    lineHeight: typography.lineHeight,
    color: typography.color,
    backgroundColor: background.color,
    backgroundPath: backgroundMedia,
    backgroundImage: background.type === "image" ? backgroundMedia : "",
    backgroundVideo: background.type === "video" ? backgroundMedia : "",
    textBoxPosition: Number.isFinite(textFrame.x)
      ? {
          left: `${textFrame.x * 100}%`,
          top: `${textFrame.y * 100}%`,
          width: `${textFrame.width * 100}%`,
          height: `${textFrame.height * 100}%`,
        }
      : undefined,
    themeId: resolved.themeId,
    themeRevision: resolved.themeRevision,
    resolvedThemeVersion: resolved.resolvedThemeVersion,
    resolvedTheme: resolved,
  };
}

function themedAudienceMessage(message, resolved) {
  if (!message) return null;
  const fields = liveThemeFields(resolved);
  const mustShowAttribution = message.requiresAttribution === true;
  return {
    ...message,
    ...fields,
    ...resolvedFontFamilyFields(message, resolved),
    ...resolvedAudienceBackgroundFields(message, resolved),
    referenceText:
      !mustShowAttribution && resolved.reference?.visible === false ? "" : message.referenceText,
    attributionText:
      !mustShowAttribution && resolved.attribution?.visible === false
        ? ""
        : message.attributionText,
    copyrightText: resolved.copyright?.visible === false ? "" : message.copyrightText,
  };
}

function themedLowerThirdMessage(message, resolved) {
  if (!message) return null;
  const fields = liveThemeFields(resolved);
  const backdrop = resolved.backdrop?.background || {};
  // The Theme Manager exposes the lower-third canvas background as the chroma
  // color. Prefer it so themes saved before key.chromaColor was synchronized
  // also render with the color the operator selected.
  const chroma = resolved.canvas?.background?.color || resolved.key?.chromaColor || "#00ff00";
  return enrichLowerThirdPresentationMessage({
    ...message,
    ...fields,
    ...resolvedFontFamilyFields(message, resolved, { lowerThird: true }),
    // textFrame belongs to the audience canvas. The lower-third renderer has
    // its own centered plate geometry and must not inherit that absolute box.
    textBoxPosition: null,
    lowerThirdFontSize: resolved.typography?.fontSize,
    lowerThirdColor: resolved.typography?.color,
    lowerThirdBarBackgroundColor:
      resolved.backdrop?.enabled === false ? "transparent" : backdrop.color || "#101010",
    lowerThirdBarBackgroundPath:
      resolved.backdrop?.enabled === false ? "" : backdrop.assetUrl || backdrop.path || "",
    lowerThirdBackingPlateEnabled: resolved.backdrop?.enabled !== false,
    lowerThirdChromaKeyColor: chroma,
    backgroundColor: chroma,
    chromaKeyColor: chroma,
  }, pathToMediaUrl);
}

// Lower-third builders always run their output through
// themeLowerThirdMessageIfApplied, so a theme applied in Theme Manager keeps
// styling every subsequent lower third. Audience (fullscreen) sends had no
// equivalent, so once the live re-push in applyThemeToLivePresentation fired
// once, the very next bible/song cue would silently revert to the unthemed
// look. Routing every audience send through this keeps them in sync too.
function themeAudienceMessageIfApplied(message, contentKind) {
  if (message?.resolvedTheme?.themeId) return message;
  if (!appliedPresentationTheme || !message) return message;
  const outputSize = selectedBiblePreviewOutputSize("dspSelct");
  const resolved = resolveThemeForTarget({
    theme: appliedPresentationTheme,
    contentKind,
    outputRole: "audience",
    outputSize,
  });
  return themedAudienceMessage(message, resolved);
}

function themeLowerThirdMessageIfApplied(message, contentKind) {
  if (message?.resolvedTheme?.themeId) return message;
  if (!appliedPresentationTheme || !message) return message;
  const outputSize = selectedBiblePreviewOutputSize("lowerThirdDspSelct");
  const resolved = resolveThemeForTarget({
    theme: appliedPresentationTheme,
    contentKind,
    outputRole: "lowerThird",
    outputSize,
  });
  return themedLowerThirdMessage(message, resolved);
}

async function applyThemeToLivePresentation(theme) {
  const request = liveThemeApplyGate.begin(theme?.id || theme);
  const size = await currentBibleScheduleOutputSize().catch(() => ({ width: 1920, height: 1080 }));
  if (!liveThemeApplyGate.isCurrent(request)) return false;
  setPresentationThemeState({ appliedPresentationTheme: theme });
  if (hasLiveAudienceTextPresentation("song") && lastAudienceSongTextMessage) {
    const resolved = resolveThemeForTarget({ theme, contentKind: "song", outputRole: "audience", outputSize: size });
    const message = themedAudienceMessage(lastAudienceSongTextMessage, resolved);
    const themeFields = liveThemeFields(resolved);
    if (currentSongRenderState.fontFamilyOverride) delete themeFields.fontFamily;
    setCurrentSongRenderState(mergeSongRenderState(currentSongRenderState, themeFields));
    sendAudienceTextMessage("song", message);
  }
  if (hasLiveAudienceTextPresentation("bible") && lastAudienceBibleTextMessage) {
    const resolved = resolveThemeForTarget({ theme, contentKind: "scripture", outputRole: "audience", outputSize: size });
    const message = themedAudienceMessage(lastAudienceBibleTextMessage, resolved);
    const themeFields = liveThemeFields(resolved);
    if (bibleDesignerState.fontFamilyOverride) delete themeFields.fontFamily;
    Object.assign(bibleDesignerState, themeFields);
    sendAudienceTextMessage("bible", message);
    applyBiblePreview(bibleDesignerState);
  }
  if (bibleLowerThirdOutputActive && activeLowerThirdContentType === "bible" && lastLowerThirdBibleTextMessage) {
    const resolved = resolveThemeForTarget({ theme, contentKind: "scripture", outputRole: "lowerThird", outputSize: size });
    const message = themedLowerThirdMessage(lastLowerThirdBibleTextMessage, resolved);
    Object.assign(bibleDesignerState, {
      ...(!bibleDesignerState.lowerThirdFontFamilyOverride
        ? { lowerThirdFontFamily: resolved.typography?.fontFamily }
        : {}),
      lowerThirdFontSize: resolved.typography?.fontSize,
      lowerThirdColor: resolved.typography?.color,
      lowerThirdChromaKeyColor: resolved.key?.chromaColor,
      lowerThirdBackingPlateEnabled: resolved.backdrop?.enabled !== false,
      lowerThirdBarBackgroundColor:
        resolved.backdrop?.enabled === false
          ? "transparent"
          : resolved.backdrop?.background?.color,
    });
    sendBibleLowerThirdTextMessage(message);
  }
  if (bibleLowerThirdOutputActive && activeLowerThirdContentType === "song") {
    sendBibleLowerThirdTextMessage(buildSongLowerThirdMessage());
  }
  if (document.getElementById("bibleWorkspace")?.hidden === false) {
    applyBiblePreview(bibleDesignerState, { show: false });
  }
  if (isSongsWorkspaceVisible()) {
    const section = currentSongActiveSection();
    if (section) {
      await renderSongSectionPreview(section);
      if (!liveThemeApplyGate.isCurrent(request)) return false;
    }
  }
  renderSongLowerThirdControls();
  showGnomeToast(`Applied “${theme.name}” to live outputs`);
  return true;
}

export {
  getLastStageCountdownSecond, setLastStageCountdownSecond,
  audienceTextMessageForSend, clearReportedWebBibleViews, discardUnclaimedLowerThirdWindow,
  isBibleLowerThirdFeatureEnabled, reportWebBibleUsage,
  LIVE_LAYER_PAGE_ORDER,
  READY_ALERT_MESSAGES,
  activeLiveLayersPage,
  addNurseryAlertFromDraft,
  alertTokenDefinitionsDraft,
  applyLowerThirdOutputPreferences,
  applyThemeToLivePresentation,
  audienceAlertDraft,
  canClearLiveText,
  clearAudienceAlert,
  clearLiveText,
  liveBackgroundOnly,
  setLiveBackgroundOnly,
  backgroundOnlyReleaseForTake,
  clearLowerThirdForUnsupportedMediaSource,
  clearPrivateStageMessage,
  clearTextFromPresentationMessage,
  closeLiveLayers,
  closeStageControls,
  currentAlertsSnapshot,
  ensureStageOutput,
  handleLiveLayersTabKeydown,
  hasAudienceOutputSelected,
  hasLiveAudienceTextPresentation,
  hasLiveLowerThirdText,
  hasLowerThirdOutputSelected,
  insertAlertToken,
  livePresentationForStage,
  liveThemeFields,
  mediaSourceSupportsLowerThird,
  nextStageRevision,
  nonTextPresentationObjects,
  openLiveLayers,
  openStageControls,
  populateStageDisplaySelect,
  recentAlertMessages,
  refreshStageNotesForLiveItem,
  purgeApiBibleStageContent,
  resetStageContentForProjectChange,
  rememberAudienceTextMessage,
  rememberRecentAlertMessage,
  renderAlertLists,
  renderQuickAlertMessages,
  selectLiveLayersPage,
  selectedDisplayValueFromSelect,
  sendAudienceTextMessage,
  sendCachedStageContent,
  sendStageLayer,
  shouldApplyLiveTextClearState,
  showAudienceAlert,
  showPrivateStageMessage,
  stageLayerRevisions,
  stageNextContentForItem,
  syncLowerThirdFeatureAvailability,
  syncStageContentFromAudienceMessage,
  syncStageContentFromQueueItem,
  themeLowerThirdMessageIfApplied,
  themedAudienceMessage,
  themedLowerThirdMessage,
  updateAlertComposerActions,
  updateAlertsSnapshot,
  updateClearLiveTextButtonState,
  updateLowerThirdForSupportedScheduleItem,
  updateStageStatusUi,
  useQuickAlertMessage,
};
