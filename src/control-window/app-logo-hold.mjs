/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Logo hold, output-hold recovery, and staged playback under hold.
 */

import { getAudienceHoldRevision } from "../shared/app-output-hold.mjs";
import { requestAudienceOutputDevice } from "../shared/audience-output-device.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";

import {
  __dirname,
  STREAMPLAYER,
  activeLowerThirdContentType,
  activeMediaWindowContentType,
  applyLowerThirdOutputPreferences,
  applyOutputHoldPreferences,
  bibleLowerThirdOutputActive,
  classifyQueueMediaType,
  configureOutputHold,
  currentDeck,
  currentLiveQueueItem,
  updatePreviewCueUI,
  currentMode,
  currentWorkspaceSong,
  ensurePendingMediaUpdateApproved,
  hasLiveAudienceTextPresentation,
  invoke,
  isActiveMediaWindow,
  isActiveMediaWindowCache,
  isAnyAudienceHoldActive,
  isBibleLowerThirdFeatureEnabled,
  isLiveStream,
  isPlaying,
  isQueueItemAudio,
  isQueuePlaying,
  itc,
  liveTextClearActive,
  liveBackgroundOnly,
  backgroundOnlyReleaseForTake,
  loadQueueItemIntoPreviewCue,
  logoHoldOnlyPresentation,
  logoHoldStagedPlayback,
  mediaQueue,
  outputHoldRecoveryGeneration,
  pathToMediaUrl,
  playLivePreviewMirrorSafely,
  queueIndexForCurrentDeck,
  queueIndexForCurrentWorkspaceSong,
  queueIndexIsCurrentLivePresentation,
  queueIndexMatchesCurrentLiveOutput,
  queueItemCueStartTime,
  queueItemSupportsCueStartTime,
  recheckMissingItemForTake,
  resetAudienceOutputHold,
  restoreLiveBibleText,
  restoreLiveSongText,
  selectDeckPage,
  selectSongSection,
  send,
  setSelectedQueueAnchor,
  setSharedRendererState,
  showGnomeToast,
  showSongTextNow,
  slideTransitionPayloadForQueueItem,
  slipstreamQueueItemAtIndex,
  startTime,
  syncActiveScheduledSongPresentation,
  syncAudienceOutputHoldAfterPresentationStart,
  takeQueueItemLive,
  updateClearLiveTextButtonState,
  updateDynUI,
  updateOutputHoldButtonStates,
  userStopPresentationPending,
} from "./app-renderer.mjs";

function configureOutputHoldBridge() {
  configureOutputHold({
    getTransition: (mode) => slideTransitionPayloadForQueueItem(
      mode === "none" && isQueuePlaying ? currentLiveQueueItem() : null,
    ),
    send: (...args) => send(...args),
    isActiveMediaWindow: () => isActiveMediaWindow(),
    showGnomeToast: (...args) => showGnomeToast(...args),
    pathToMediaUrl: (...args) => pathToMediaUrl(...args),
    startLogoHoldPresentation: () => startLogoHoldOnlyPresentation(),
    onStatusChange: updatePreviewCueUI,
    onLogoHoldDeactivated: () => handleLogoHoldDeactivated(),
  });
}

let logoHoldPresentationStartPromise = null;

function startLogoHoldOnlyPresentation() {
  if (logoHoldPresentationStartPromise) return logoHoldPresentationStartPromise;
  const ownedRequest = performStartLogoHoldOnlyPresentation().finally(() => {
    if (logoHoldPresentationStartPromise === ownedRequest) {
      logoHoldPresentationStartPromise = null;
    }
  });
  logoHoldPresentationStartPromise = ownedRequest;
  return ownedRequest;
}

async function performStartLogoHoldOnlyPresentation() {
  const displaySelectEl =
    currentMode === STREAMPLAYER
      ? document.getElementById("dspSelctStreams")
      : document.getElementById("dspSelct");
  let selectedDisplay = displaySelectEl?.value || null;
  if (!selectedDisplay) {
    selectedDisplay = await requestAudienceOutputDevice({ invoke });
    if (!selectedDisplay) return false;
  }

  const ts = await invoke("get-system-time");
  const perfNow = performance.now() * 0.001;
  const birth =
    ts.systemTime +
    (Date.now() - ts.ipcTimestamp) * 0.001 +
    (perfNow - (Number.isFinite(itc) ? itc : perfNow)) +
    "";

  const windowOptions = {
    webPreferences: {
      v8CacheOptions: "bypassHeatCheckAndEagerCompile",
      contextIsolation: true,
      sandbox: true,
      enableWebSQL: false,
      webgl: true,
      skipTaskbar: true,
      additionalArguments: ["__logoHoldOnly=true", birth],
      devTools: true,
    },
  };

  const startGeneration = outputHoldRecoveryGeneration;
  setSharedRendererState({ logoHoldOnlyPresentation: true });
  setSharedRendererState({ logoHoldStagedPlayback: false });
  setSharedRendererState({ isActiveMediaWindowCache: true });
  setSharedRendererState({ activeMediaWindowContentType: null });
  setSharedRendererState({ isPlaying: true });
  setSharedRendererState({ isQueuePlaying: false });

  try {
    const windowId = await invoke("create-media-window", windowOptions, selectedDisplay);
    const superseded =
      startGeneration !== outputHoldRecoveryGeneration ||
      !logoHoldOnlyPresentation ||
      isQueuePlaying ||
      activeMediaWindowContentType !== null ||
      Boolean(
        audiencePlaybackCoordinator.activePlaybackId() ||
          audiencePlaybackCoordinator.stagedPlaybackId(),
      );
    if (superseded) {
      return false;
    }
    if (!windowId) {
      setSharedRendererState({ logoHoldOnlyPresentation: false });
      setSharedRendererState({ isActiveMediaWindowCache: false });
      setSharedRendererState({ activeMediaWindowContentType: null });
      setSharedRendererState({ isPlaying: false });
      return false;
    }
    setSharedRendererState({ activeMediaWindowContentType: "logo-hold" });
    updateOutputHoldButtonStates();
    updateDynUI();
    return true;
  } catch (err) {
    if (
      startGeneration === outputHoldRecoveryGeneration &&
      logoHoldOnlyPresentation &&
      !isQueuePlaying &&
      !audiencePlaybackCoordinator.activePlaybackId() &&
      !audiencePlaybackCoordinator.stagedPlaybackId()
    ) {
      setSharedRendererState({ logoHoldOnlyPresentation: false });
      setSharedRendererState({ isActiveMediaWindowCache: false });
      setSharedRendererState({ activeMediaWindowContentType: null });
      setSharedRendererState({ isPlaying: false });
    }
    throw err;
  }
}

async function handleLogoHoldDeactivated() {
  if (logoHoldStagedPlayback) {
    setSharedRendererState({ logoHoldStagedPlayback: false });
    setSharedRendererState({ logoHoldOnlyPresentation: false });
    await resumeStagedPresentationAfterLogoHold();
    return;
  }
  if (logoHoldOnlyPresentation) {
    setSharedRendererState({ logoHoldOnlyPresentation: false });
    setSharedRendererState({ isPlaying: false });
    setSharedRendererState({ userStopPresentationPending: true });
    send("close-media-window", 0);
    updateDynUI();
  }
}

async function resumeStagedPresentationAfterLogoHold() {
  if (activeMediaWindowContentType === "video" && document.getElementById("autoPlayCtl")?.checked !== false) {
    await send("play-ctl", "play");
    await playLivePreviewMirrorSafely("logo hold release");
  }
  setSharedRendererState({ isPlaying: true });
  setSharedRendererState({ isQueuePlaying: true });
  updateDynUI();
}

async function prepareQueueItemUnderLogoHold(index, pptxPosition) {
  if (index < 0 || index >= mediaQueue.length) return;
  const item = mediaQueue[index];
  const stagingGeneration = outputHoldRecoveryGeneration;
  if (!(await ensurePendingMediaUpdateApproved(index, item))) return;
  if (stagingGeneration !== outputHoldRecoveryGeneration) return;
  index = mediaQueue.indexOf(item);
  if (index < 0) {
    showGnomeToast("The selected schedule item is no longer available");
    return;
  }
  setSelectedQueueAnchor(index);

  if (isLiveStream(item.path)) {
    showGnomeToast("Live streams cannot be staged under logo hold");
    await loadQueueItemIntoPreviewCue(index);
    return;
  }
  if (
    isQueueItemAudio(item) ||
    classifyQueueMediaType(item.path) === "audio"
  ) {
    showGnomeToast("Audio items cannot be staged under logo hold");
    await loadQueueItemIntoPreviewCue(index);
    return;
  }

  await loadQueueItemIntoPreviewCue(index);
  if (stagingGeneration !== outputHoldRecoveryGeneration) return;
  index = mediaQueue.indexOf(item);
  if (index < 0) {
    showGnomeToast("The selected schedule item is no longer available");
    return;
  }
  const switched = await slipstreamQueueItemAtIndex(index, {
    startTime: queueItemCueStartTime(item),
    clearCue: false,
    underLogoHold: true,
    pptxPosition,
    // Replacing the renderer suppresses its close notification, preserving the
    // compositor's logo hold while rebuilding the failed content underneath.
    recreateOnFailure: true,
  });
  if (stagingGeneration !== outputHoldRecoveryGeneration) return;
  if (!switched) {
    showGnomeToast("Could not stage item under logo hold");
    return;
  }
  setSharedRendererState({ logoHoldStagedPlayback: true });
  setSharedRendererState({ logoHoldOnlyPresentation: false });
  syncAudienceOutputHoldAfterPresentationStart();
}

function hasActiveOutputRecoveryState() {
  return (
    liveBackgroundOnly ||
    liveTextClearActive ||
    isAnyAudienceHoldActive() ||
    logoHoldStagedPlayback
  );
}

async function releaseOutputHoldsForRecovery() {
  const deferAudienceHoldSend = Boolean(arguments[0]?.deferAudienceHoldSend);
  setSharedRendererState({ outputHoldRecoveryGeneration: outputHoldRecoveryGeneration + (1) });
  let changed = false;
  if (liveTextClearActive) {
    const hasBibleText =
      hasLiveAudienceTextPresentation("bible") ||
      (isBibleLowerThirdFeatureEnabled() &&
        bibleLowerThirdOutputActive &&
        activeLowerThirdContentType === "bible");
    const hasSongText =
      hasLiveAudienceTextPresentation("song") ||
      (isBibleLowerThirdFeatureEnabled() &&
        bibleLowerThirdOutputActive &&
        activeLowerThirdContentType === "song");
    if (hasBibleText) {
      changed = (await restoreLiveBibleText({ quiet: true })) || changed;
    }
    if (hasSongText) {
      changed = (await restoreLiveSongText({ quiet: true })) || changed;
    }
    setSharedRendererState({ liveTextClearActive: false });
    // The audience renderer keeps the clear-text state in a separate
    // compositor layer. Updating the local flag (and even sending restored
    // song text) does not make that layer visible again, so a queue take after
    // Clear Text could leave the newly selected song hidden on the audience
    // display. Keep both sides in sync before taking the next item live.
    send("set-audience-clear-state", false);
    updateClearLiveTextButtonState();
    changed = true;
  }
  if (isAnyAudienceHoldActive() || logoHoldStagedPlayback) {
    setSharedRendererState({ logoHoldStagedPlayback: false });
    setSharedRendererState({ logoHoldOnlyPresentation: false });
    resetAudienceOutputHold({
      quiet: true,
      force: true,
      sendToAudience: !deferAudienceHoldSend,
    });
    changed = true;
  }
  return changed;
}

async function releaseOutputHoldsAndGoLiveQueueIndex(index, startTime = null, pptxPosition) {
  if (index < 0 || index >= mediaQueue.length) return;
  const item = mediaQueue[index];
  const ownsRequest = audiencePlaybackCoordinator.beginTakeRequest();
  if (item.missing) {
    if (!(await recheckMissingItemForTake(item, ownsRequest))) return;
    index = mediaQueue.indexOf(item);
    if (index < 0 || !ownsRequest()) return;
  }
  if (!(await ensurePendingMediaUpdateApproved(index, item))) return;
  if (!ownsRequest()) return;
  index = mediaQueue.indexOf(item);
  if (index < 0) {
    showGnomeToast("The selected schedule item is no longer available");
    return false;
  }
  const syncDeferredHoldRelease = isAnyAudienceHoldActive() || logoHoldStagedPlayback;
  const releaseBackground = backgroundOnlyReleaseForTake();
  await releaseOutputHoldsForRecovery({ deferAudienceHoldSend: true });
  const holdRevisionAfterRelease =
    typeof getAudienceHoldRevision === "function" ? getAudienceHoldRevision() : null;
  try {
    if (!ownsRequest()) return false;
    const currentIndex = mediaQueue.indexOf(item);
    if (currentIndex < 0) {
      showGnomeToast("The selected schedule item is no longer available");
      return false;
    }
    setSelectedQueueAnchor(currentIndex);
    const itemStart =
      queueItemSupportsCueStartTime(item) && Number.isFinite(startTime) && startTime >= 0
        ? startTime
        : queueItemCueStartTime(item);
    return await takeQueueItemLive(currentIndex, itemStart, {
      pptxPosition,
      onTaken: releaseBackground,
      skipLogoHoldPrep: true,
      clearOutputHold: true,
    });
  } finally {
    if (
      syncDeferredHoldRelease &&
      (holdRevisionAfterRelease === null || getAudienceHoldRevision() === holdRevisionAfterRelease)
    ) {
      resetAudienceOutputHold({ quiet: true, force: true });
    }
  }
}

async function recoverOutputHoldsToSongSection(sectionId, options = {}) {
  if (!currentWorkspaceSong || !sectionId) return false;
  const hadRecovery = hasActiveOutputRecoveryState();
  const syncDeferredHoldRelease = isAnyAudienceHoldActive() || logoHoldStagedPlayback;
  const releaseBackground = backgroundOnlyReleaseForTake();
  await releaseOutputHoldsForRecovery({ deferAudienceHoldSend: true });
  const holdRevisionAfterRelease =
    typeof getAudienceHoldRevision === "function" ? getAudienceHoldRevision() : null;
  try {
    await selectSongSection(sectionId, {
      syncLive: false,
      sequenceEntryId: options.sequenceEntryId,
      slideId: options.slideId,
    });
    const queueIndex = queueIndexForCurrentWorkspaceSong();
    if (queueIndex >= 0) {
      if (hadRecovery || !queueIndexIsCurrentLivePresentation(queueIndex)) {
        await takeQueueItemLive(queueIndex, 0, {
          onTaken: releaseBackground,
          skipLogoHoldPrep: true,
          clearOutputHold: true,
        });
      } else {
        releaseBackground(await syncActiveScheduledSongPresentation());
      }
      return true;
    }
    if (hadRecovery || !hasLiveAudienceTextPresentation("song")) {
      if (hasLiveAudienceTextPresentation("song")) {
        releaseBackground(await syncActiveScheduledSongPresentation());
      } else {
        releaseBackground(await showSongTextNow());
      }
    }
    return true;
  } finally {
    if (
      syncDeferredHoldRelease &&
      (holdRevisionAfterRelease === null || getAudienceHoldRevision() === holdRevisionAfterRelease)
    ) {
      resetAudienceOutputHold({ quiet: true, force: true });
    }
  }
}

async function recoverOutputHoldsToDeckPage(pageId) {
  if (!currentDeck || !pageId) return false;
  const hadRecovery = hasActiveOutputRecoveryState();
  const syncDeferredHoldRelease = isAnyAudienceHoldActive() || logoHoldStagedPlayback;
  const releaseBackground = backgroundOnlyReleaseForTake();
  await releaseOutputHoldsForRecovery({ deferAudienceHoldSend: true });
  const holdRevisionAfterRelease =
    typeof getAudienceHoldRevision === "function" ? getAudienceHoldRevision() : null;
  try {
    const synced = selectDeckPage(pageId);
    const queueIndex = queueIndexForCurrentDeck();
    if (queueIndex >= 0 && (hadRecovery || !queueIndexIsCurrentLivePresentation(queueIndex))) {
      await takeQueueItemLive(queueIndex, 0, {
        onTaken: releaseBackground,
        skipLogoHoldPrep: true,
        clearOutputHold: true,
      });
    } else {
      releaseBackground(await synced);
    }
    return true;
  } finally {
    if (
      syncDeferredHoldRelease &&
      (holdRevisionAfterRelease === null || getAudienceHoldRevision() === holdRevisionAfterRelease)
    ) {
      resetAudienceOutputHold({ quiet: true, force: true });
    }
  }
}

async function loadOutputHoldPreferencesFromSettings() {
  try {
    const prefs = await invoke("get-output-hold-preferences");
    applyOutputHoldPreferences(prefs);
    applyLowerThirdOutputPreferences(prefs);
  } catch (err) {
    console.error("Failed to load output hold preferences:", err);
  }
}

export {
  configureOutputHoldBridge,
  handleLogoHoldDeactivated,
  hasActiveOutputRecoveryState,
  loadOutputHoldPreferencesFromSettings,
  prepareQueueItemUnderLogoHold,
  recoverOutputHoldsToDeckPage,
  recoverOutputHoldsToSongSection,
  releaseOutputHoldsAndGoLiveQueueIndex,
  releaseOutputHoldsForRecovery,
  resumeStagedPresentationAfterLogoHold,
  startLogoHoldOnlyPresentation,
};
