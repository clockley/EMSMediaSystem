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

import { classifyQueueMediaType, pathToMediaUrl } from "../shared/app-media-utils.mjs";
import {
  applyOutputHoldPreferences, configureOutputHold, getAudienceHoldRevision, isAnyAudienceHoldActive,
  isAudienceLogoHoldActive, resetAudienceOutputHold, syncAudienceOutputHoldAfterPresentationStart,
  updateOutputHoldButtonStates,
} from "../shared/app-output-hold.mjs";
import { showGnomeToast } from "../shared/app-toasts.mjs";
import { requestAudienceOutputDevice } from "../shared/audience-output-device.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { applyLowerThirdOutputPreferences, backgroundOnlyReleaseForTake, liveBackgroundOnly, updateClearLiveTextButtonState } from "./app-live-outputs.mjs";
import { ensurePendingMediaUpdateApproved, recheckMissingItemForTake } from "./app-media-loop.mjs";
import { slideTransitionPayloadForQueueItem } from "./app-presentation-theme.mjs";
import { playLivePreviewMirrorSafely } from "./app-preview-playback.mjs";
import { currentLiveQueueItem, isQueueItemAudio } from "./app-queue-items.mjs";
import { invoke, send } from "./app-renderer-bridge.mjs";
import { STREAMPLAYER } from "../shared/operating-mode.mjs";
import { currentMode, itc } from "./app-chrome-state.mjs";
import { activeLowerThirdContentType, bibleLowerThirdOutputActive, liveTextClearActive, setOutputState } from "./app-output-state.mjs";
import { activeMediaWindowContentType, isActiveMediaWindow, isQueuePlaying, setPlaybackState } from "./app-playback-state.mjs";
import {
  mediaQueue,
} from "./app-schedule-state.mjs";
import {
  currentDeck, currentWorkspaceSong, queueIndexForCurrentDeck, queueIndexForCurrentWorkspaceSong,
  restoreLiveSongText, selectDeckPage, selectSongSection, showSongTextNow,
  syncActiveScheduledSongPresentation,
} from "./app-song-slides-workspace.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";
import { isLiveStream } from "./app-media-kind.mjs";
import { updateDynUI } from "./app-operator-refresh.mjs";
import { restoreLiveBibleText } from "./app-bible-workspace.mjs";
import { hasLiveAudienceTextPresentation, isBibleLowerThirdFeatureEnabled } from "./app-output-queries.mjs";
import {
  queueIndexIsCurrentLivePresentation, queueItemCueStartTime, queueItemSupportsCueStartTime,
} from "./app-queue-queries.mjs";
import { setSelectedQueueAnchor } from "./app-schedule-view.mjs";

let loadQueueItemIntoPreviewCue, slipstreamQueueItemAtIndex, takeQueueItemLive, updatePreviewCueUI;

export function configureLogoHold(actions) {
  ({
    loadQueueItemIntoPreviewCue, slipstreamQueueItemAtIndex, takeQueueItemLive, updatePreviewCueUI,
  } = actions);
}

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
let logoHoldStagingPromise = null;
let outputHoldRecoveryGeneration = 0;

let logoHoldOnlyPresentation = false;
let logoHoldStagedPlayback = false;

function clearLogoHoldFlags() {
  logoHoldOnlyPresentation = false;
  logoHoldStagedPlayback = false;
}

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
  const startGeneration = outputHoldRecoveryGeneration;
  const startRevision = audiencePlaybackCoordinator.requestRevision;
  // Fresh-window IPC replaces the current renderer. Recheck before sending
  // it, including while a competing take is still waiting for its first frame.
  const canOpen = () =>
    startGeneration === outputHoldRecoveryGeneration &&
    startRevision === audiencePlaybackCoordinator.requestRevision &&
    !isActiveMediaWindow() && !isQueuePlaying && !audiencePlaybackCoordinator.stagedPlaybackId();
  const displaySelectEl =
    currentMode === STREAMPLAYER
      ? document.getElementById("dspSelctStreams")
      : document.getElementById("dspSelct");
  let selectedDisplay = displaySelectEl?.value || null;
  if (!selectedDisplay) {
    selectedDisplay = await requestAudienceOutputDevice({ invoke });
    if (!selectedDisplay || !canOpen()) return false;
  }

  const ts = await invoke("get-system-time");
  if (!canOpen()) return false;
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

  logoHoldOnlyPresentation = true;
  logoHoldStagedPlayback = false;
  setPlaybackState({ isActiveMediaWindowCache: true });
  notifyPresentationChanged();
  setPlaybackState({ activeMediaWindowContentType: null });
  notifyPresentationChanged();
  setPlaybackState({ isPlaying: true });
  notifyPresentationChanged();
  setPlaybackState({ isQueuePlaying: false });
  notifyPresentationChanged();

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
      logoHoldOnlyPresentation = false;
      setPlaybackState({ isActiveMediaWindowCache: false });
      notifyPresentationChanged();
      setPlaybackState({ activeMediaWindowContentType: null });
      notifyPresentationChanged();
      setPlaybackState({ isPlaying: false });
      notifyPresentationChanged();
      return false;
    }
    audiencePlaybackCoordinator.bindWindow(windowId);
    setPlaybackState({ activeMediaWindowContentType: "logo-hold", userStopPresentationPending: false });
    notifyPresentationChanged();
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
      logoHoldOnlyPresentation = false;
      setPlaybackState({ isActiveMediaWindowCache: false });
      notifyPresentationChanged();
      setPlaybackState({ activeMediaWindowContentType: null });
      notifyPresentationChanged();
      setPlaybackState({ isPlaying: false });
      notifyPresentationChanged();
    }
    throw err;
  }
}

async function handleLogoHoldDeactivated() {
  // The audience may have already accepted a paused clip. Wait for that
  // handoff before deciding whether to resume a clip or close a logo window.
  if (logoHoldStagingPromise) {
    const revision = getAudienceHoldRevision();
    await logoHoldStagingPromise.catch(() => false);
    if (revision !== getAudienceHoldRevision() || !isActiveMediaWindow()) return;
  }
  outputHoldRecoveryGeneration += 1;
  if (logoHoldStagedPlayback) {
    clearLogoHoldFlags();
    await resumeStagedPresentationAfterLogoHold();
    return;
  }
  if (logoHoldOnlyPresentation) {
    audiencePlaybackCoordinator.beginStop();
    logoHoldOnlyPresentation = false;
    setPlaybackState({ isPlaying: false });
    notifyPresentationChanged();
    setPlaybackState({ userStopPresentationPending: true });
    notifyPresentationChanged();
    send("close-media-window", 0);
    updateDynUI();
  }
}

async function resumeStagedPresentationAfterLogoHold() {
  setPlaybackState({ isPlaying: true, isQueuePlaying: true });
  notifyPresentationChanged();
  updateDynUI();
  if (activeMediaWindowContentType === "video" && document.getElementById("autoPlayCtl")?.checked !== false) {
    send("play-ctl", "play");
    await playLivePreviewMirrorSafely("logo hold release");
  }
}

async function prepareQueueItemUnderLogoHold(index, pptxPosition) {
  if (index < 0 || index >= mediaQueue.length) return;
  const item = mediaQueue[index];
  const stagingGeneration = outputHoldRecoveryGeneration;
  const holdRevision = getAudienceHoldRevision();
  const ownsRequest = audiencePlaybackCoordinator.beginTakeRequest();
  const sameHold = () => stagingGeneration === outputHoldRecoveryGeneration &&
    holdRevision === getAudienceHoldRevision() && isAudienceLogoHoldActive() && isActiveMediaWindow();
  if (!(await ensurePendingMediaUpdateApproved(index, item))) return;
  if (!ownsRequest() || !sameHold()) return;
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
  if (!ownsRequest() || !sameHold()) return;
  if (logoHoldStagingPromise) {
    await logoHoldStagingPromise.catch(() => false);
    if (!ownsRequest() || !sameHold()) return;
  }
  index = mediaQueue.indexOf(item);
  if (index < 0) {
    showGnomeToast("The selected schedule item is no longer available");
    return;
  }
  logoHoldStagingPromise = slipstreamQueueItemAtIndex(index, {
    startTime: queueItemCueStartTime(item),
    clearCue: false,
    underLogoHold: true,
    pptxPosition,
    // Replacing the renderer suppresses its close notification, preserving the
    // compositor's logo hold while rebuilding the failed content underneath.
    recreateOnFailure: true,
  });
  try {
    const switched = await logoHoldStagingPromise;
    if (!sameHold()) return;
    if (!switched) {
      showGnomeToast("Could not stage item under logo hold");
      return;
    }
    logoHoldStagedPlayback = true;
    logoHoldOnlyPresentation = false;
    syncAudienceOutputHoldAfterPresentationStart();
  } finally {
    logoHoldStagingPromise = null;
  }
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
  outputHoldRecoveryGeneration += 1;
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
    setOutputState({ liveTextClearActive: false });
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
    clearLogoHoldFlags();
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
  clearLogoHoldFlags, configureOutputHoldBridge, handleLogoHoldDeactivated,
  hasActiveOutputRecoveryState, loadOutputHoldPreferencesFromSettings, prepareQueueItemUnderLogoHold,
  recoverOutputHoldsToDeckPage, recoverOutputHoldsToSongSection,
  releaseOutputHoldsAndGoLiveQueueIndex, releaseOutputHoldsForRecovery,
  resumeStagedPresentationAfterLogoHold, startLogoHoldOnlyPresentation,
};
