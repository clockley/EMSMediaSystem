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

import { showGnomeToast } from "../shared/app-toasts.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import {
  cloneScheduleQueueForUndo, restoreScheduleQueueFromUndo,
} from "../shared/schedule-clear-undo.mjs";
import { closeBibleLowerThirdOutput } from "./app-bible-workspace.mjs";
import { projectThemeDefaults } from "./app-presentation-theme.mjs";
import { isNetworkStreamSource } from "./app-confidence-monitor.mjs";
import { saveMediaFile, stopLiveAudioPresentation } from "./app-media-runtime.mjs";
import { networkPreviewTransportCurrentTime } from "./app-network-preview.mjs";
import { syncGtkSliderToCueState } from "./app-operator-chrome.mjs";
import {
  loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue, playCurrentQueueItem,
} from "./app-presentation-playback.mjs";
import { nextPreviewLoadToken } from "./app-preview-playback.mjs";
import {
  firstPlayableQueueIndex, isQueueItemAudio, isQueueItemBible, isQueueItemImage,
  isQueueItemPptx, isQueueItemSong, isScheduleItemCurrentlyPlayable, queueIndexInRange,
} from "./app-queue-items.mjs";
import { queueItemIsLiveEdgeStream } from "./app-queue-playback.mjs";
import { prewarmScheduleMediaPaths, send } from "./app-renderer-bridge.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { activeLowerThirdContentType, bibleLowerThirdOutputActive } from "./app-output-state.mjs";
import { isActiveMediaWindow, isPlaying, isQueuePlaying, liveAudio, pendingQueueClearPostClose, playingMediaAudioOnly, setPlaybackState } from "./app-playback-state.mjs";
import { mediaFile, targetTime, video, setPreviewState } from "./app-preview-state.mjs";
import { currentQueueIndex, manualBoundaryPauseIndex, mediaQueue, previewCueIndex, queueInsertionSelectionExplicit, queueSelectionRangeAnchorIndex, selectedQueueAnchorIndex, setScheduleState } from "./app-schedule-state.mjs";
import { clearMediaQueue } from "./app-schedule-controller.mjs";
import { isImg } from "./app-media-kind.mjs";
import { renderQueue, selectedQueueItems } from "./app-schedule-view.mjs";
import { updateDynUI } from "./app-operator-refresh.mjs";

/** Complete runtime snapshot for the one-shot Undo shown after queue Clear. */
let queueClearUndoSnapshot = null;

/** Stop local preview playback after the queue is cleared (HIG: no “ghost” audio/video). */
function pauseLocalPreviewAfterQueueClear() {
  stopLiveAudioPresentation();
  if (playingMediaAudioOnly) {
    send("localMediaState", 0, "stop");
    setPlaybackState({ playingMediaAudioOnly: false });
  }
  setPlaybackState({ localTimeStampUpdateIsRunning: false });
  if (video !== null && mediaFile && !isImg(mediaFile)) {
    video.pause();
    video.currentTime = 0;
    setPreviewState({ targetTime: 0, startTime: 0 });
  }
}

function discardQueueClearUndoSnapshot() {
  queueClearUndoSnapshot = null;
}

function queueClearSeekTimeSnapshot() {
  const item = queueIndexInRange(currentQueueIndex)
    ? mediaQueue[currentQueueIndex]
    : null;
  if (
    !item ||
    isQueueItemBible(item) ||
    isQueueItemSong(item) ||
    isQueueItemImage(item) ||
    isQueueItemPptx(item) ||
    queueItemIsLiveEdgeStream(item)
  ) {
    return 0;
  }
  if (
    isQueueItemAudio(item) &&
    playingMediaAudioOnly &&
    Number.isFinite(liveAudio?.currentTime)
  ) {
    return Math.max(0, liveAudio.currentTime);
  }
  if (isNetworkStreamSource(item.path)) {
    const networkTime = networkPreviewTransportCurrentTime();
    if (Number.isFinite(networkTime)) return Math.max(0, networkTime);
  }
  if (Number.isFinite(video?.currentTime)) {
    return Math.max(0, video.currentTime);
  }
  return Number.isFinite(targetTime) ? Math.max(0, targetTime) : 0;
}

function captureQueueClearUndoState() {
  const currentItem = queueIndexInRange(currentQueueIndex)
    ? mediaQueue[currentQueueIndex]
    : null;
  const currentTextType = isQueueItemSong(currentItem)
    ? "song"
    : isQueueItemBible(currentItem)
      ? "bible"
      : null;
  const audienceWasActive = isActiveMediaWindow();
  const lowerThirdWasActive = Boolean(
    bibleLowerThirdOutputActive &&
      currentTextType &&
      activeLowerThirdContentType === currentTextType,
  );
  const localAudioWasActive = Boolean(
    playingMediaAudioOnly && isQueueItemAudio(currentItem),
  );
  queueClearUndoSnapshot = {
    items: cloneScheduleQueueForUndo(mediaQueue),
    index: currentQueueIndex,
    cueIndex: previewCueIndex,
    selectedIndex: selectedQueueAnchorIndex,
    selectedIndexes: [...selectedQueueItems]
      .map((item) => mediaQueue.indexOf(item))
      .filter((index) => index >= 0),
    selectionRangeAnchorIndex: queueSelectionRangeAnchorIndex,
    insertionSelectionExplicit: queueInsertionSelectionExplicit,
    manualBoundaryPauseIndex,
    seekTime: queueClearSeekTimeSnapshot(),
    outputs: {
      audience: audienceWasActive,
      lowerThird: lowerThirdWasActive,
      localAudio: localAudioWasActive,
    },
    wasPresentationActive: Boolean(
      isQueuePlaying &&
        isPlaying &&
        (audienceWasActive || lowerThirdWasActive || localAudioWasActive),
    ),
  };
  return queueClearUndoSnapshot;
}

function showQueueClearedUndoToast() {
  // The schedule may have been edited between Clear and this point (the
  // audience-window close gap). Offering Undo then would overwrite those edits.
  if (!queueClearUndoSnapshot) {
    showGnomeToast("Queue cleared");
    return;
  }
  showGnomeToast("Queue cleared", {
    onUndo: () => {
      void restoreQueueClearUndoSnapshot().catch((error) => {
        console.error("Failed to restore the cleared schedule:", error);
        showGnomeToast("Could not restore the cleared schedule");
      });
    },
    onUndoExpire: () => {
      discardQueueClearUndoSnapshot();
    },
    duration: 10000,
    undoStyle: "pill-accent",
  });
}

function showQueueRestoreResumeRetryToast(snap) {
  if (!snap || queueClearUndoSnapshot !== snap) {
    showGnomeToast("The schedule was restored, but its live output could not be resumed");
    return;
  }
  showGnomeToast("The schedule was restored, but its live output could not be resumed", {
    onUndo: () => {
      void restoreQueueClearUndoSnapshot().catch((error) => {
        console.error("Failed to retry restored live output:", error);
        showQueueRestoreResumeRetryToast(snap);
      });
    },
    onUndoExpire: () => {
      if (queueClearUndoSnapshot === snap) discardQueueClearUndoSnapshot();
    },
    duration: 10000,
    undoLabel: "Retry",
    undoStyle: "pill-accent",
  });
}

async function finalizeQueueClearDestructive() {
  // Clear is refused while a schedule item is live, so any output still open
  // here belongs to Show Now (audience text or a Bible lower third). Emptying
  // the schedule must not take that output down or mark it stopped.
  const showNowOutputLive = Boolean(isActiveMediaWindow() || bibleLowerThirdOutputActive);
  setScheduleState({ pendingQueueSwitchIndex: null }, { notify: false });
  setPlaybackState({
    mediaPlaybackEndedPending: false,
    pendingQueueClearPostClose: false,
    isQueuePlaying: false,
  });
  if (!showNowOutputLive) setPlaybackState({ isPlaying: false });
  updateDynUI();
  if (!showNowOutputLive) setPlaybackState({ isActiveMediaWindowCache: false });
  clearMediaQueue();
  saveMediaFile();
  pauseLocalPreviewAfterQueueClear();
  showQueueClearedUndoToast();
}

async function finalizeQueueClearAfterAudienceClose() {
  if (!pendingQueueClearPostClose) return false;
  setPlaybackState({
    pendingQueueClearPostClose: false,
    userStopPresentationPending: false,
    mediaPlaybackEndedPending: false,
    isPlaying: false,
    isQueuePlaying: false,
  });
  await closeBibleLowerThirdOutput();
  updateDynUI();
  setPlaybackState({ isActiveMediaWindowCache: false });
  saveMediaFile();
  pauseLocalPreviewAfterQueueClear();
  showQueueClearedUndoToast();
  return true;
}

async function resumeQueuePresentationAtTime(seekTime, outputs = {}) {
  const item =
    currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length
      ? mediaQueue[currentQueueIndex]
      : null;
  if (!item) return false;

  const stagedCueItem =
    queueIndexInRange(previewCueIndex) && previewCueIndex !== currentQueueIndex
      ? mediaQueue[previewCueIndex]
      : null;
  if (stagedCueItem) {
    setScheduleState({ previewCueIndex: -1 }, { notify: false });
    setPreviewState({ pendingCueVolume: null, cueVolumeDirty: false });
  }
  const safeSeekTime = Number.isFinite(seekTime) ? Math.max(0, seekTime) : 0;
  const transitionToken = audiencePlaybackCoordinator.begin(item, {
    startTime: safeSeekTime,
  });
  setPlaybackState({
    mediaPlaybackEndedPending: false,
    isQueuePlaying: true,
    isPlaying: true,
  });
  updateDynUI();
  renderQueue();
  let started;
  try {
    started = await playCurrentQueueItem({
      preservePreviewSeek: false,
      startTime: safeSeekTime,
      transitionToken,
      outputRoles: {
        audience: outputs.audience === true,
        lowerThird: outputs.lowerThird === true,
      },
    });
  } catch (error) {
    if (audiencePlaybackCoordinator.owns(transitionToken)) {
      audiencePlaybackCoordinator.cancel();
    }
    throw error;
  }
  const restoreStagedCue = async () => {
    if (!stagedCueItem || !mediaQueue.includes(item)) return;
    const cueIndex = mediaQueue.indexOf(stagedCueItem);
    if (cueIndex < 0) return;
    setScheduleState({ previewCueIndex: cueIndex }, { notify: false });
    setPreviewState({ pendingCueVolume: Number.isFinite(stagedCueItem.cueVolume) ? stagedCueItem.cueVolume : 1 });
    await loadQueueItemIntoPreviewCue(cueIndex);
  };
  if (started === false) {
    if (audiencePlaybackCoordinator.owns(transitionToken)) {
      audiencePlaybackCoordinator.cancel();
    }
    await restoreStagedCue();
    return false;
  }
  if (!audiencePlaybackCoordinator.owns(transitionToken)) return false;
  const committedIndex = audiencePlaybackCoordinator.indexOf(transitionToken, mediaQueue);
  if (committedIndex < 0) {
    audiencePlaybackCoordinator.cancel();
    return false;
  }
  setScheduleState({ currentQueueIndex: committedIndex }, { notify: false });
  audiencePlaybackCoordinator.complete(transitionToken);
  await restoreStagedCue();
  return true;
}

function restoreQueueClearSelectionState(snap) {
  selectedQueueItems.clear();
  for (const index of snap.selectedIndexes || []) {
    if (queueIndexInRange(index)) selectedQueueItems.add(mediaQueue[index]);
  }
  const anchor = queueIndexInRange(snap.selectedIndex)
    ? snap.selectedIndex
    : queueIndexInRange(previewCueIndex)
      ? previewCueIndex
      : queueIndexInRange(currentQueueIndex)
        ? currentQueueIndex
        : -1;
  setScheduleState({
    selectedQueueAnchorIndex: anchor,
    queueSelectionRangeAnchorIndex: queueIndexInRange(snap.selectionRangeAnchorIndex)
      ? snap.selectionRangeAnchorIndex
      : anchor,
    queueInsertionSelectionExplicit: snap.insertionSelectionExplicit === true,
  }, { notify: false });
}

async function restoreQueueClearUndoSnapshot() {
  const snap = queueClearUndoSnapshot;
  if (!snap) return;
  let restoredQueue;
  try {
    restoredQueue = restoreScheduleQueueFromUndo(snap.items);
  } catch (error) {
    console.error("Failed to restore the cleared schedule:", error);
    showGnomeToast("Could not restore the cleared schedule");
    return false;
  }
  setScheduleState({ mediaQueue: restoredQueue }, { notify: false });
  const index = Math.max(-1, Math.min(snap.index, mediaQueue.length - 1));
  const current = index >= 0 && !isScheduleItemCurrentlyPlayable(mediaQueue[index])
    ? firstPlayableQueueIndex()
    : index;

  // Restore the cued item and its per-item start time and volume.
  const cueIndex = queueIndexInRange(snap.cueIndex) && isScheduleItemCurrentlyPlayable(mediaQueue[snap.cueIndex])
    ? snap.cueIndex
    : -1;
  const cueVolume = mediaQueue[cueIndex]?.cueVolume;
  setScheduleState({
    currentQueueIndex: current,
    previewCueIndex: cueIndex,
    manualBoundaryPauseIndex: queueIndexInRange(snap.manualBoundaryPauseIndex)
      ? snap.manualBoundaryPauseIndex
      : -1,
  }, { notify: false });
  setPreviewState({
    pendingCueVolume: cueIndex < 0 ? null : Number.isFinite(cueVolume) ? cueVolume : 1,
    cueVolumeDirty: false,
  });
  restoreQueueClearSelectionState(snap);
  syncGtkSliderToCueState();

  renderQueue();
  saveMediaFile();
  void prewarmScheduleMediaPaths(restoredQueue, {
    projectThemes: projectThemeDefaults,
  });

  if (
    snap.wasPresentationActive &&
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length
  ) {
    // The schedule is already restored at this point; a resume exception must
    // not surface as "Could not restore the cleared schedule".
    let restored = false;
    try {
      restored = await resumeQueuePresentationAtTime(
        snap.seekTime,
        snap.outputs,
      );
    } catch (error) {
      console.error("Failed to resume live output after restoring the schedule:", error);
      restored = false;
    }
    if (!restored) {
      restoreQueueClearSelectionState(snap);
      renderQueue();
      showQueueRestoreResumeRetryToast(snap);
      return false;
    }
    restoreQueueClearSelectionState(snap);
    renderQueue();
    if (queueClearUndoSnapshot === snap) queueClearUndoSnapshot = null;
    return true;
  }

  if (queueClearUndoSnapshot === snap) queueClearUndoSnapshot = null;
  if (currentMode === MEDIAPLAYER && mediaQueue.length > 0 && !isPlaying) {
    const previewIndex = queueIndexInRange(previewCueIndex)
      ? previewCueIndex
      : queueIndexInRange(selectedQueueAnchorIndex) &&
          isScheduleItemCurrentlyPlayable(mediaQueue[selectedQueueAnchorIndex])
        ? selectedQueueAnchorIndex
        : currentQueueIndex;
    if (!queueIndexInRange(previewIndex)) return true;
    const previewItem = mediaQueue[previewIndex];
    const previewLoadToken = nextPreviewLoadToken();
    void loadQueueItemIntoControlWindow(previewItem, {
      previewLoadToken,
    }).catch((err) => console.error(err));
  }
  return true;
}

export {
  captureQueueClearUndoState, discardQueueClearUndoSnapshot,
  finalizeQueueClearAfterAudienceClose, finalizeQueueClearDestructive, queueClearUndoSnapshot,
};
