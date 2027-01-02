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

import { clampQueueStartTime } from "../shared/app-media-utils.mjs";
import { isAnyAudienceHoldActive, isAudienceLogoHoldActive } from "../shared/app-output-hold.mjs";
import { showGnomeToast } from "../shared/app-toasts.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { hideMediaLibraryWorkspaceForSchedulePreview } from "./app-media-library-workspace.mjs";
import {
  ensurePendingMediaUpdateApproved, recheckMissingItemForTake, refreshMissingFlagsAndWarn,
} from "./app-media-loop.mjs";
import {
  clearPreviewSeekForItem, isCurrentPreviewLoad, nextPreviewLoadToken, previewMediaForQueueItem,
  seekMedia, setMasterPauseState, syncGtkSliderToCueState,
} from "./app-preview-playback.mjs";
import {
  isQueueItemBible, isQueueItemDeck, isQueueItemSong, isScheduleItemCurrentlyPlayable,
  nextPlayableQueueIndexAfter, normalizeMediaPathForCompare, previousPlayableQueueIndexBefore,
  queueIndexInRange,
} from "./app-queue-items.mjs";
import { isActiveMediaWindow, setPlaybackState } from "./app-playback-state.mjs";
import { setPreviewState } from "./app-preview-state.mjs";
import {
  bibleUiEnabled, currentQueueIndex, mediaQueue, previewCueIndex, selectedQueueAnchorIndex,
  setScheduleState,
} from "./app-schedule-state.mjs";
import {
  renderQueue, setSelectedQueueAnchor, updateQueueItemCueStartDisplay, updateQueueSelectionVisual,
} from "./app-schedule-view.mjs";
import { updateDynUI } from "./app-operator-refresh.mjs";
import { hideBibleWorkspace, hideSlidesWorkspace, hideSongsWorkspace } from "./app-workspace-visibility.mjs";
import { prepareQueueItemUnderLogoHold } from "./app-logo-hold.mjs";
import { syncMediaLoopState } from "./app-loop-state.mjs";
import { isLocalAppWindowPresentationActive } from "./app-media-queries.mjs";
import {
  saveMediaFile, setMediaCountdownText, setPrePathname, stopLiveAudioPresentation,
  syncPreviewMediaAfterPresentationStateChange,
} from "./app-media-runtime.mjs";
import { scheduleMediaWatchSync } from "./app-media-sources.mjs";
import {
  clearPreviewCue, clearVideoPreviewCueOverlay, loadQueueItemIntoControlWindow,
  loadQueueItemIntoPreviewCue, stopPreviewAudioCue, takeQueueItemLive, updatePlayButtonOnMediaWindow,
  updatePreviewCueUI,
} from "./app-presentation-playback.mjs";
import {
  beginSchedulePreviewChange, restorePreviewToLiveOutput, syncPreviewStackSurface,
} from "./app-preview-surfaces.mjs";
import { scheduleAutosaveProjectState } from "./app-project-session.mjs";
import {
  clearUnsupportedQueueItemCueStartTime, isQueuePresentationActive,
  queueIndexIsCurrentLivePresentation, queueIndexMatchesCurrentLiveOutput, queueItemCueStartTime,
  queueItemMatchesAnySource, queueItemSupportsCueStartTime,
} from "./app-queue-queries.mjs";

function normalizeLiveEdgeQueueItemsForSources(...sources) {
  let changed = false;
  mediaQueue.forEach((item) => {
    if (!queueItemMatchesAnySource(item, sources)) return;
    if (item.networkSource && typeof item.networkSource === "object") {
      if (item.networkSource.isLive !== true) {
        item.networkSource.isLive = true;
        changed = true;
      }
    }
    if (clearUnsupportedQueueItemCueStartTime(item)) {
      changed = true;
    }
  });
  if (changed) {
    renderQueue();
    updatePreviewCueUI();
    scheduleAutosaveProjectState();
  }
  return changed;
}

function setCueStartTime(index, start, opts = {}) {
  if (index < 0 || index >= mediaQueue.length) return false;
  clearPreviewSeekForItem(mediaQueue[index]);
  const render = opts?.render !== false;
  if (!queueItemSupportsCueStartTime(mediaQueue[index])) {
    if (clearUnsupportedQueueItemCueStartTime(mediaQueue[index])) {
      if (render) {
        renderQueue();
      } else {
        updateQueueItemCueStartDisplay(index);
      }
      scheduleAutosaveProjectState();
    }
    return false;
  }
  const itemDuration =
    Number.isFinite(mediaQueue[index]?.duration) && mediaQueue[index].duration > 0
      ? mediaQueue[index].duration
      : 0;
  const safe = clampQueueStartTime(start, itemDuration);
  if (opts.seekPreview) {
    const preview = previewMediaForQueueItem(mediaQueue[index]);
    if (preview) void seekMedia(preview, safe);
  }
  const prev = Number.isFinite(mediaQueue[index].cueStartTime) ? mediaQueue[index].cueStartTime : 0;
  if (Math.abs(prev - safe) < 0.001) return false;
  mediaQueue[index].cueStartTime = safe;
  if (previewCueIndex === index) {
    updatePreviewCueUI();
  }
  if (render) {
    renderQueue();
  } else {
    updateQueueItemCueStartDisplay(index);
  }
  scheduleAutosaveProjectState();
  return true;
}

function syncScheduleAfterBibleFeatureChange() {
  if (!bibleUiEnabled) {
    const liveBible =
      isQueuePresentationActive() &&
      queueIndexInRange(currentQueueIndex) &&
      isQueueItemBible(mediaQueue[currentQueueIndex]);
    if (!liveBible && queueIndexInRange(currentQueueIndex) && isQueueItemBible(mediaQueue[currentQueueIndex])) {
      const next = nextPlayableQueueIndexAfter(currentQueueIndex);
      const previous = previousPlayableQueueIndexBefore(currentQueueIndex);
      const target = next >= 0 ? next : previous;
      setScheduleState({ currentQueueIndex: target }, { notify: false });
      setSelectedQueueAnchor(target);
    }
    if (queueIndexInRange(previewCueIndex) && isQueueItemBible(mediaQueue[previewCueIndex])) {
      clearPreviewCue();
    }
    if (
      queueIndexInRange(selectedQueueAnchorIndex) &&
      isQueueItemBible(mediaQueue[selectedQueueAnchorIndex])
    ) {
      const next = nextPlayableQueueIndexAfter(selectedQueueAnchorIndex);
      const previous = previousPlayableQueueIndexBefore(selectedQueueAnchorIndex);
      setSelectedQueueAnchor(next >= 0 ? next : previous);
    }
  }
  renderQueue();
}

async function switchQueueItemLive(index, startTime = 0) {
  if (index < 0 || index >= mediaQueue.length) return;
  const item = mediaQueue[index];
  const ownsRequest = audiencePlaybackCoordinator.beginTakeRequest();
  if (item.missing) {
    if (!(await recheckMissingItemForTake(item, ownsRequest))) return;
    index = mediaQueue.indexOf(item);
    if (index < 0 || !ownsRequest()) return;
  }
  if (!isScheduleItemCurrentlyPlayable(mediaQueue[index])) {
    const next = nextPlayableQueueIndexAfter(index);
    if (next < 0) {
      showGnomeToast("No playable items in the schedule");
      return;
    }
    return switchQueueItemLive(next, startTime);
  }
  if (!(await ensurePendingMediaUpdateApproved(index, item))) return;
  if (!ownsRequest()) return;
  index = mediaQueue.indexOf(item);
  if (index < 0) {
    showGnomeToast("The selected schedule item is no longer available");
    return;
  }
  if (queueIndexIsCurrentLivePresentation(index) || queueIndexMatchesCurrentLiveOutput(index)) {
    await restorePreviewToLiveOutput(index);
    return;
  }

  const itemStart =
    queueItemSupportsCueStartTime(item) && Number.isFinite(startTime) && startTime > 0
      ? startTime
      : queueItemCueStartTime(item);
  return takeQueueItemLive(index, itemStart);
}

async function onQueueItemActivate(index, opts = {}) {
  if (index < 0 || index >= mediaQueue.length) return;
  const selectedItem = mediaQueue[index];
  if (selectedItem.unavailableTranslation || (selectedItem.type === "bible" && !bibleUiEnabled)) {
    if (!opts.quietDisabled) {
      showGnomeToast(selectedItem.unavailableTranslation ? "Translation unavailable · check Bible preferences" : "Bible disabled in Preferences");
    }
    return;
  }
  // Even before the audience window exists, Present owns the main preview.
  // Starting a new preview load now would abort an opening PowerPoint deck
  // or change the current item while text and display selection resolve.
  const pendingTake = audiencePlaybackCoordinator.waitForPreviewTurn();
  if (pendingTake) {
    const revision = audiencePlaybackCoordinator.requestRevision;
    if (!(await pendingTake) || revision !== audiencePlaybackCoordinator.requestRevision) return;
    index = mediaQueue.indexOf(selectedItem);
    if (index < 0) return;
  }
  if (selectedItem.missing) {
    const token = nextPreviewLoadToken();
    await refreshMissingFlagsAndWarn({ item: selectedItem, warn: false });
    index = mediaQueue.indexOf(selectedItem);
    if (index < 0 || !isCurrentPreviewLoad(token)) return;
  }
  if (isAudienceLogoHoldActive() && isActiveMediaWindow()) {
    await prepareQueueItemUnderLogoHold(index);
    return;
  }
  if (isAnyAudienceHoldActive() && isActiveMediaWindow()) {
    setSelectedQueueAnchor(index);
    updateQueueSelectionVisual();
    return;
  }
  setSelectedQueueAnchor(index);

  // Local audio also owns the live transport while another item is previewed.
  const idle = !isActiveMediaWindow() && !isLocalAppWindowPresentationActive() && !isQueuePresentationActive();
  const change = beginSchedulePreviewChange(selectedItem, idle);
  if (change?.alreadyVisible) return;
  try {
    await previewSelectedQueueItem(index, idle);
    change?.reveal();
  } catch (error) {
    change?.cancel();
    throw error;
  }
}

async function previewSelectedQueueItem(index, idle) {
  if (idle) {
    const activateIndex = index;
    const item = mediaQueue[activateIndex];
    hideMediaLibraryWorkspaceForSchedulePreview();
    if (!isQueueItemBible(item)) hideBibleWorkspace();
    if (!isQueueItemSong(item) || isQueueItemDeck(item)) hideSongsWorkspace();
    if (!isQueueItemDeck(item)) hideSlidesWorkspace();
    syncPreviewStackSurface();
    if (previewCueIndex >= 0) {
      clearPreviewCue();
    }
    setScheduleState({ currentQueueIndex: activateIndex }, { notify: false });
    renderQueue();
    const token = nextPreviewLoadToken();
    const previewStartTime = queueItemCueStartTime(item);
    await loadQueueItemIntoControlWindow(item, {
      previewLoadToken: token,
      startTime: previewStartTime,
    });
    if (
      !isCurrentPreviewLoad(token) ||
      mediaQueue.indexOf(item) < 0 ||
      !queueIndexInRange(currentQueueIndex) ||
      mediaQueue[currentQueueIndex] !== item
    ) {
      return;
    }
    renderQueue();
    // The loader already installed the staged source and sought to the cue.
    // Persisting selection through saveMediaFile would reload it a second time.
    setPrePathname(item.path);
    scheduleAutosaveProjectState();
    scheduleMediaWatchSync();
    return;
  }

  hideMediaLibraryWorkspaceForSchedulePreview();
  syncPreviewStackSurface();
  await loadQueueItemIntoPreviewCue(index);
}

function revealSchedulePreviewForLibraryPath(localPath) {
  if (!localPath) return false;
  const normalized = normalizeMediaPathForCompare(localPath);
  if (!normalized) return false;
  const candidates = [selectedQueueAnchorIndex, currentQueueIndex, previewCueIndex];
  for (const index of candidates) {
    if (!queueIndexInRange(index)) continue;
    if (normalizeMediaPathForCompare(mediaQueue[index]?.path) !== normalized) continue;
    hideMediaLibraryWorkspaceForSchedulePreview();
    syncPreviewStackSurface();
    void onQueueItemActivate(index).catch((error) => {
      console.error("Failed to reveal the scheduled media preview:", error);
      showGnomeToast(error?.message || "Could not load the scheduled item");
    });
    return true;
  }
  return false;
}

async function pauseQueuePresentationAtBoundary(index) {
  stopLiveAudioPresentation();
  setScheduleState({
    pendingQueueSwitchIndex: null,
    manualBoundaryPauseIndex:
      index >= 0 && index < mediaQueue.length && mediaQueue[index]?.autoAdvance === false
        ? index
        : -1,
  }, { notify: false });
  setPreviewState({ audioOnlyFile: false });
  setPlaybackState({
    mediaPlaybackEndedPending: false,
    isQueuePlaying: false,
    isPlaying: false,
    isActiveMediaWindowCache: false,
    userStopPresentationPending: false,
    playingMediaAudioOnly: false,
  });
  setMasterPauseState(false);
  setMediaCountdownText("");

  if (index >= 0 && index < mediaQueue.length) {
    setScheduleState({ currentQueueIndex: index }, { notify: false });
    setSelectedQueueAnchor(index);
    if (previewCueIndex === index) {
      setScheduleState({ previewCueIndex: -1 }, { notify: false });
      setPreviewState({ pendingCueVolume: null, cueVolumeDirty: false });
      stopPreviewAudioCue();
      clearVideoPreviewCueOverlay();
      syncGtkSliderToCueState();
      syncMediaLoopState({ notify: false });
    }
    const item = mediaQueue[index];
    const previewLoadToken = nextPreviewLoadToken();
    await loadQueueItemIntoControlWindow(item, {
      preservePreviewSeek: false,
      previewLoadToken,
      startTime: queueItemCueStartTime(item),
    });
    if (
      !isCurrentPreviewLoad(previewLoadToken) ||
      !queueIndexInRange(currentQueueIndex) ||
      mediaQueue[currentQueueIndex] !== item
    ) return;
  } else if (queueIndexInRange(currentQueueIndex)) {
    // End of queue: don't wrap or jump back to the top. Keep the last played
    // item highlighted (matching EasyWorship/ProPresenter) instead of
    // deselecting. currentQueueIndex already points at the finished item, so
    // leave it in place and keep it as the selected row.
    setScheduleState({ selectedQueueAnchorIndex: currentQueueIndex }, { notify: false });
  } else {
    setScheduleState({ currentQueueIndex: -1 }, { notify: false });
  }

  renderQueue();
  updateDynUI();
  updatePlayButtonOnMediaWindow();
  saveMediaFile();
  syncPreviewMediaAfterPresentationStateChange();
}

export {
  normalizeLiveEdgeQueueItemsForSources, onQueueItemActivate, pauseQueuePresentationAtBoundary,
  revealSchedulePreviewForLibraryPath, setCueStartTime, switchQueueItemLive,
  syncScheduleAfterBibleFeatureChange,
};
