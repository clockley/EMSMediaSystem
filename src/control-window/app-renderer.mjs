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

import { configureBibleScriptureRender } from "../shared/app-bible-scripture-render.mjs";
import { configureCountdown } from "../shared/app-countdown.mjs";
import { pathToMediaUrl } from "../shared/app-media-utils.mjs";
import {
  configureToasts, invalidateQueueUndoToastAfterMutation, showGnomeToast,
} from "../shared/app-toasts.mjs";
import {
  configureMediaRuntime, hybridSync, refreshPreviewControlsForCurrentMedia, saveMediaFile,
  setMediaCountdownFromCodes, setMediaCountdownOverlayVisible, setMediaCountdownText,
  stopLiveAudioPresentation, syncPreviewAudioTrackState, vlCtl,
} from "./app-media-runtime.mjs";
import {
  closeSettingsControls, configureOperatorChrome, handleVolumeChange, installEvents,
  installIPCHandler, installPreviewEventHandlers, loadOpMode, openMediaFilesDialog,
  populateDisplaySelect, renderGlobalNavigationState, reportDisplayConflicts, setSBFormMediaPlayer,
  setupCustomMediaControls,
} from "./app-operator-chrome.mjs";
import {
  advanceQueueAfterMediaWindowClosed, clearCueAfterTake, clearPreviewCue, clearVideoPreviewCueOverlay,
  configurePresentationPlayback, handleRemoteMediaWindowTimeTick, loadQueueItemIntoControlWindow,
  loadQueueItemIntoPreviewCue, playCurrentQueueItem, setPreviewCueVideoLocalAudio,
  slipstreamQueueItemAtIndex, stopPreviewAudioCue, takeQueueItemLive, updatePreviewCueUI,
} from "./app-presentation-playback.mjs";
import {
  configureProjectSession, editProjectBackgroundAudio, flushAutosaveOnClose, markProjectStartupFailed,
  saveCurrentProjectInStorageMode, scheduleAutosaveProjectState, shouldFlushProjectOnClose,
} from "./app-project-session.mjs";
import {
  applyDroppedMediaPaths, clearMediaQueue, configureScheduleController, hideScheduleSongContextMenu,
  onClearMediaQueueClick, syncScheduleNoteEditor, trackScheduleOrder,
} from "./app-schedule-controller.mjs";
import { installBibleMediaControls } from "./app-workspace-shell.mjs";
import {
  audienceTextMessageForSend, configureLiveOutputs, refreshStageNotesForLiveItem,
  sendAudienceTextMessage, sendCachedStageContent,
  syncStageContentFromQueueItem, updateClearLiveTextButtonState,
} from "./app-live-outputs.mjs";
import {
  applyBiblePreview, buildBibleTextMessage, clearLiveBibleText, closeBibleLowerThirdOutput,
  configureBibleWorkspace, currentBibleScheduleOutputSize, ensureBibleLowerThirdOutput,
  loadBibleEntryIntoEditor, purgeApiBibleWorkspace, resolvedBibleEntryForItem,
  resolvedBibleStyleDefaults, restoreLiveBibleText, sendBibleLowerThirdTextMessage,
  sendBibleLowerThirdTextToOutput, sendBibleTextToOutput, syncBibleOperatorPreviewState,
} from "./app-bible-workspace.mjs";
import {
  configurePreviewSurfaces, restorePreviewToLiveOutput, setPreviewStackSurface,
  syncPreviewStackSurface, syncQueuePreviewMediaElements, updatePreviewEmptyState,
} from "./app-preview-surfaces.mjs";
import {
  normalizeLiveEdgeQueueItemsForSources, onQueueItemActivate, pauseQueuePresentationAtBoundary,
  revealSchedulePreviewForLibraryPath, setCueStartTime, switchQueueItemLive,
  syncScheduleAfterBibleFeatureChange,
} from "./app-queue-playback.mjs";
import {
  configureConfidenceMonitor, setConfidenceMonitorActive,
} from "./app-confidence-monitor.mjs";
import {
  configureLogoHold, configureOutputHoldBridge, loadOutputHoldPreferencesFromSettings,
  releaseOutputHoldsAndGoLiveQueueIndex,
} from "./app-logo-hold.mjs";
import {
  configureQueueUndo, discardQueueClearUndoSnapshot, finalizeQueueClearAfterAudienceClose,
  queueClearUndoSnapshot,
} from "./app-queue-undo.mjs";
import { configureNetworkPreview } from "./app-network-preview.mjs";
import { configureBackgroundAudio, installBackgroundAudioControls } from "./app-background-audio.mjs";
import { configureMediaLibraryWorkspace } from "./app-media-library-workspace.mjs";
import { loadActiveThemeFromSettings } from "./app-presentation-theme.mjs";
import { configurePreviewPlayback, suppressPreviewForwarding } from "./app-preview-playback.mjs";
import {
  currentLiveQueueItem, isQueueItemAudio, isQueueItemBible, isQueueItemImage, isQueueItemPptx,
  isQueueItemSong, mediaPathMatchesCurrentLiveMedia,
} from "./app-queue-items.mjs";
import {
  attachElectronBridge, getPathForFile, invoke, on, send, timeRemaining, waitForPreloadBridge,
} from "./app-renderer-bridge.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { bibleLowerThirdOutputActive } from "./app-output-state.mjs";
import { activeMediaWindowContentType, isActiveMediaWindow, liveAudio, localTimeStampUpdateIsRunning, setPlaybackState } from "./app-playback-state.mjs";
import { mediaFile, previewAudio, previewCueVideo, video, setPreviewState } from "./app-preview-state.mjs";
import {
  mediaQueue,
} from "./app-schedule-state.mjs";
import {
  clearSongShowNowPresentation, configureSongSlidesWorkspace, loadDeckQueueItemIntoWorkspace,
  loadSongItemIntoWorkspace, markSongShowNowPresentation, refreshSongFolders, refreshSongsBrowser,
  sendSongTextToOutput, syncSongOperatorPreviewState,
} from "./app-song-slides-workspace.mjs";
import { isImg } from "./app-media-kind.mjs";
import { showMediaWorkspace, configureWorkspaceVisibility } from "./app-workspace-visibility.mjs";
import { configureScheduleView } from "./app-schedule-view.mjs";
import { configureOperatorRefresh } from "./app-operator-refresh.mjs";
import { cancelPendingPptxPreviewLoad, configurePreviewController } from "./app-preview-controller.mjs";
import { configureMediaLoop, refreshMissingFlagsAndWarn } from "./app-media-loop.mjs";
import { bibleDesignerState } from "./app-bible-state.mjs";
import { navigationState } from "./app-navigation-state.mjs";
import { syncMediaLoopState } from "./app-loop-state.mjs";
import { isLocalAppWindowPresentationActive } from "./app-media-queries.mjs";
import {
  currentPreviewCue, findQueueIndexByPath, isAudioPreviewCueActive, isQueuePresentationActive,
  isVideoPreviewCueActive, normalizedQueueItemCueStartTime, queueIndexIsLiveForDisplay,
  queueItemForPath,
} from "./app-queue-queries.mjs";
import * as workspaceShell from "./app-workspace-shell.mjs";

navigationState.subscribe(renderGlobalNavigationState);

configureToasts({
  getVideo: () => video,
  onQueueMutation: () => discardQueueClearUndoSnapshot(),
});

configureCountdown({
  getActiveMediaWindowContentType: () => activeMediaWindowContentType,
  getCurrentLiveQueueItem: () => currentLiveQueueItem(),
  getCurrentMode: () => currentMode,
  getCurrentPreviewCue: () => currentPreviewCue(),
  getLiveAudio: () => liveAudio,
  getLocalTimeStampUpdateIsRunning: () => localTimeStampUpdateIsRunning,
  getMediaFile: () => mediaFile,
  getPreviewAudio: () => previewAudio,
  getPreviewCueVideo: () => previewCueVideo,
  getSuppressPreviewForwarding: () => suppressPreviewForwarding,
  getVideo: () => video,
  hybridSync: (nextTargetTime) => hybridSync(nextTargetTime),
  isActiveMediaWindow: () => isActiveMediaWindow(),
  isAudioPreviewCueActive: () => isAudioPreviewCueActive(),
  isImg: (filePath) => isImg(filePath),
  isQueueItemImage: (item) => isQueueItemImage(item),
  isRemoteCountdownAuthoritative: () => remoteCountdownOwnsLiveMedia(),
  isVideoPreviewCueActive: () => isVideoPreviewCueActive(),
  mediaPathMatchesCurrentLiveMedia: (filePath) => mediaPathMatchesCurrentLiveMedia(filePath),
  mediaPlayerMode: MEDIAPLAYER,
  onRemoteTimeTick: (duration, currentTime, timestamp, tickMediaFile) =>
    handleRemoteMediaWindowTimeTick(duration, currentTime, timestamp, tickMediaFile),
  setLocalTimeStampUpdateIsRunning: (value) => {
    setPlaybackState({ localTimeStampUpdateIsRunning: value });
  },
  setMediaCountdownOverlayVisible: (value) => setMediaCountdownOverlayVisible(value),
  setMediaCountdownText: (value) => setMediaCountdownText(value),
  setMediaCountdownFromCodes: (codes) => setMediaCountdownFromCodes(codes),
  setTargetTime: (value) => {
    setPreviewState({ targetTime: value });
  },
});

configureBibleScriptureRender({
  bibleDesignerState,
  buildBibleTextMessage: (...args) => buildBibleTextMessage(...args),
  closeBibleLowerThirdOutput: (...args) => closeBibleLowerThirdOutput(...args),
  getBibleLowerThirdOutputActive: () => bibleLowerThirdOutputActive,
  invoke: (...args) => invoke(...args),
  isQueueItemAudio: (item) => isQueueItemAudio(item),
  isQueueItemBible: (item) => isQueueItemBible(item),
  isQueueItemSong: (item) => isQueueItemSong(item),
  isQueueItemImage: (item) => isQueueItemImage(item),
  isQueueItemPptx: (item) => isQueueItemPptx(item),
  resolvedBibleStyleDefaults: (...args) => resolvedBibleStyleDefaults(...args),
});

function configureRenderer() {
  configureScheduleView({
    refreshStageNotesForLiveItem, syncScheduleNoteEditor, trackScheduleOrder, updatePreviewCueUI,
    updatePreviewEmptyState,
  });
  configurePreviewPlayback({
    cancelPendingPptxPreviewLoad, refreshPreviewControlsForCurrentMedia,
  });
  configureMediaRuntime({
    advanceQueueAfterMediaWindowClosed, clearCueAfterTake, clearSongShowNowPresentation,
    clearVideoPreviewCueOverlay, closeBibleLowerThirdOutput, handleVolumeChange,
    markSongShowNowPresentation, normalizeLiveEdgeQueueItemsForSources, onClearMediaQueueClick,
    pauseQueuePresentationAtBoundary, playCurrentQueueItem, resolvedBibleEntryForItem,
    scheduleAutosaveProjectState, sendBibleTextToOutput, sendSongTextToOutput, setupCustomMediaControls,
    syncQueuePreviewMediaElements, syncStageContentFromQueueItem, updateClearLiveTextButtonState,
    updatePreviewCueUI,
  });
  configurePreviewSurfaces({
    clearVideoPreviewCueOverlay, loadBibleEntryIntoEditor, loadDeckQueueItemIntoWorkspace,
    loadQueueItemIntoControlWindow, loadSongItemIntoWorkspace, openMediaFilesDialog,
    resolvedBibleEntryForItem, stopPreviewAudioCue, updatePreviewCueUI,
  });
  configurePreviewController({
    clearVideoPreviewCueOverlay, refreshStageNotesForLiveItem, restorePreviewToLiveOutput,
    scheduleAutosaveProjectState, sendCachedStageContent, setPreviewStackSurface,
    stopLiveAudioPresentation, stopPreviewAudioCue, syncPreviewAudioTrackState,
    syncPreviewStackSurface,
  });
  configureNetworkPreview({
    normalizeLiveEdgeQueueItemsForSources, onQueueItemActivate,
    refreshPreviewControlsForCurrentMedia, saveMediaFile, setConfidenceMonitorActive,
    setPreviewCueVideoLocalAudio, setSBFormMediaPlayer, setupCustomMediaControls,
    syncPreviewAudioTrackState, vlCtl,
  });
  configureConfidenceMonitor({
    handleVolumeChange, populateDisplaySelect, reportDisplayConflicts,
  });
  configureBibleWorkspace({
    clearPreviewCue, hideScheduleSongContextMenu, loadQueueItemIntoControlWindow,
    loadQueueItemIntoPreviewCue, populateDisplaySelect, saveCurrentProjectInStorageMode,
    scheduleAutosaveProjectState, switchQueueItemLive, updatePreviewCueUI,
  });
  configureSongSlidesWorkspace({
    audienceTextMessageForSend, sendAudienceTextMessage, sendBibleLowerThirdTextMessage,
  });
  configureLiveOutputs({
    applyBiblePreview, clearLiveBibleText, closeSettingsControls, currentBibleScheduleOutputSize,
    ensureBibleLowerThirdOutput, resolvedBibleEntryForItem, restoreLiveBibleText,
    sendBibleLowerThirdTextMessage, sendBibleLowerThirdTextToOutput,
    syncScheduleAfterBibleFeatureChange,
  });
  configureLogoHold({
    loadQueueItemIntoPreviewCue, slipstreamQueueItemAtIndex, takeQueueItemLive, updatePreviewCueUI,
  });
  configureMediaLoop({
    loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue, slipstreamQueueItemAtIndex,
  });
  configureProjectSession({
    installPreviewEventHandlers, loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue,
    refreshMissingFlagsAndWarn, setSBFormMediaPlayer, updatePreviewCueUI,
  });
  configureScheduleController({ setSBFormMediaPlayer });
  configureQueueUndo({ clearMediaQueue });
  configurePresentationPlayback({
    finalizeQueueClearAfterAudienceClose, normalizeLiveEdgeQueueItemsForSources,
    pauseQueuePresentationAtBoundary, setCueStartTime, setupCustomMediaControls,
  });
  configureOperatorChrome({ installBibleMediaControls });
  configureBackgroundAudio({ editProjectBackgroundAudio });
  configureWorkspaceVisibility(workspaceShell);
  configureOperatorRefresh({
    setMediaCountdownText,
    updateClearLiveTextButtonState,
    syncBibleOperatorPreviewState,
    syncSongOperatorPreviewState,
    syncMediaLoopState,
  });
  on("bible-purge", async (_event, request) => {
    let ok = false;
    try {
      if (queueClearUndoSnapshot?.items.some(item => item.bible?.version?.startsWith("apibible."))) {
        invalidateQueueUndoToastAfterMutation();
      }
      await purgeApiBibleWorkspace(request);
      ok = true;
    } catch {
      console.error("Web Bible workspace purge failed.");
    } finally {
      send("bible-purge-complete", request.requestId, ok);
      if (ok) window.dispatchEvent(new Event("ems-bible-purged"));
    }
  });
  on("songs-installed-import-finished", async () => {
    await refreshSongFolders();
    const search = document.getElementById("songsSearchInput");
    if (search) await refreshSongsBrowser(search.value);
  });
  on("app-close-autosave-requested", (_event, requestId) => {
    send("app-close-autosave-progress", { requestId, phase: "received" });
    if (!shouldFlushProjectOnClose()) {
      send("app-close-autosave-complete", { requestId, ok: true, skipped: true });
      return;
    }
    void flushAutosaveOnClose({
      onProgress: () => send("app-close-autosave-progress", { requestId, phase: "saving" }),
    })
      .then(() => send("app-close-autosave-complete", { requestId, ok: true }))
      .catch((err) => {
        console.error("Close autosave failed:", err);
        send("app-close-autosave-complete", {
          requestId,
          ok: false,
          error: err?.message || String(err),
        });
      });
  });

  configureMediaLibraryWorkspace({
    invoke,
    on,
    getPathForFile,
    pathToMediaUrl,
    addToSchedule: applyDroppedMediaPaths,
    showToast: showGnomeToast,
    showMediaWorkspace,
    revealSchedulePreviewForLibraryPath,
    scheduleStateForPath: (localPath) => {
      const item = queueItemForPath(localPath);
      return {
        scheduled: Boolean(item),
        missing: item?.missing === true,
        changed: Boolean(item?.changedSinceSave || item?.pendingMediaUpdate),
      };
    },
    isPathLive: (localPath) => {
      const index = findQueueIndexByPath(localPath);
      return index >= 0 && queueIndexIsLiveForDisplay(index);
    },
    showNow: async (localPath, pptxPosition, previewTime) => {
      let index = findQueueIndexByPath(localPath);
      if (index < 0) {
        applyDroppedMediaPaths([localPath], { preserveWorkspace: true });
        index = findQueueIndexByPath(localPath);
      }
      if (index < 0) throw new Error("Media item could not be added to the schedule");
      await releaseOutputHoldsAndGoLiveQueueIndex(
        index,
        normalizedQueueItemCueStartTime(mediaQueue[index], previewTime),
        pptxPosition,
      );
    },
    isLivePresentationActive: () =>
      Boolean(
        isQueuePresentationActive() ||
          isActiveMediaWindow() ||
          isLocalAppWindowPresentationActive(),
      ),
  });
}

function remoteCountdownOwnsLiveMedia() {
  return Boolean(
    currentMode === MEDIAPLAYER &&
      isActiveMediaWindow() &&
      activeMediaWindowContentType === "video" &&
      timeRemaining?.isPortReady?.(),
  );
}

async function bootstrapRenderer() {
  await waitForPreloadBridge();
  attachElectronBridge();
  configureRenderer();
  configureOutputHoldBridge();
  const operatingModePromise = invoke("get-setting", "operating-mode");
  operatingModePromise.catch(() => {});
  await Promise.all([
    loadOutputHoldPreferencesFromSettings(),
    loadActiveThemeFromSettings(),
  ]);
  installIPCHandler();
  installEvents();
  installBackgroundAudioControls();
  return operatingModePromise.then(loadOpMode);
}

bootstrapRenderer().catch((error) => {
  markProjectStartupFailed();
  console.error("Failed to bootstrap application:", error);
});
