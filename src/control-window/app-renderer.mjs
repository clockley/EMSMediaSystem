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
import * as lbMediaRuntime from "./app-media-runtime.mjs";
import * as lbOperatorChrome from "./app-operator-chrome.mjs";
import * as lbPresentationPlayback from "./app-presentation-playback.mjs";
import * as lbProjectSession from "./app-project-session.mjs";
import * as lbScheduleController from "./app-schedule-controller.mjs";
import * as lbWorkspaceShell from "./app-workspace-shell.mjs";
import * as lbLiveOutputs from "./app-live-outputs.mjs";
import * as lbBibleWorkspace from "./app-bible-workspace.mjs";
import * as lbPreviewSurfaces from "./app-preview-surfaces.mjs";
import * as lbQueuePlayback from "./app-queue-playback.mjs";
import * as lbConfidenceMonitor from "./app-confidence-monitor.mjs";
import * as lbLogoHold from "./app-logo-hold.mjs";
import * as lbQueueUndo from "./app-queue-undo.mjs";
import * as lbNetworkPreview from "./app-network-preview.mjs";
import { configureLateBound } from "./app-late-bound.mjs";
import { configureBackgroundAudio, installBackgroundAudioControls } from "./app-background-audio.mjs";
import { buildBibleTextMessage, closeBibleLowerThirdOutput, purgeApiBibleWorkspace, resolvedBibleStyleDefaults } from "./app-bible-workspace.mjs";
import {
  configureOutputHoldBridge, loadOutputHoldPreferencesFromSettings,
  releaseOutputHoldsAndGoLiveQueueIndex,
} from "./app-logo-hold.mjs";
import { configureMediaLibraryWorkspace } from "./app-media-library-workspace.mjs";
import { hybridSync, setMediaCountdownFromCodes, setMediaCountdownOverlayVisible } from "./app-media-runtime.mjs";
import { installEvents, installIPCHandler, loadOpMode, renderGlobalNavigationState } from "./app-operator-chrome.mjs";
import { handleRemoteMediaWindowTimeTick } from "./app-presentation-playback.mjs";
import { loadActiveThemeFromSettings } from "./app-presentation-theme.mjs";
import { suppressPreviewForwarding } from "./app-preview-playback.mjs";
import {
  flushAutosaveOnClose, markProjectStartupFailed, shouldFlushProjectOnClose,
} from "./app-project-session.mjs";
import {
  currentLiveQueueItem, isQueueItemAudio, isQueueItemBible, isQueueItemImage, isQueueItemPptx,
  isQueueItemSong, mediaPathMatchesCurrentLiveMedia,
} from "./app-queue-items.mjs";
import { findQueueIndexByPath, normalizedQueueItemCueStartTime, queueIndexIsLiveForDisplay, revealSchedulePreviewForLibraryPath } from "./app-queue-playback.mjs";
import { discardQueueClearUndoSnapshot, queueClearUndoSnapshot } from "./app-queue-undo.mjs";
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
import { applyDroppedMediaPaths } from "./app-schedule-controller.mjs";
import { refreshSongFolders, refreshSongsBrowser } from "./app-song-slides-workspace.mjs";
import { isImg } from "./app-media-kind.mjs";
import { showMediaWorkspace, configureWorkspaceVisibility } from "./app-workspace-visibility.mjs";
import { configureScheduleView } from "./app-schedule-view.mjs";
import { configureOperatorRefresh } from "./app-operator-refresh.mjs";
import { editProjectBackgroundAudio } from "./app-project-session.mjs";
import { configurePreviewHooks } from "./app-preview-hooks.mjs";
import * as mediaRuntime from "./app-media-runtime.mjs";
import * as networkPreview from "./app-network-preview.mjs";
import * as presentationPlayback from "./app-presentation-playback.mjs";
import * as previewController from "./app-preview-controller.mjs";
import * as queuePlayback from "./app-queue-playback.mjs";
import * as scheduleController from "./app-schedule-controller.mjs";
import * as workspaceShell from "./app-workspace-shell.mjs";
import { updateClearLiveTextButtonState } from "./app-live-outputs.mjs";
import { syncMediaLoopState } from "./app-media-loop.mjs";
import { syncBibleOperatorPreviewState } from "./app-bible-workspace.mjs";
import { syncSongOperatorPreviewState } from "./app-song-slides-workspace.mjs";
import { bibleDesignerState } from "./app-bible-state.mjs";
import { navigationState } from "./app-navigation-state.mjs";
import { isLocalAppWindowPresentationActive, setMediaCountdownText, currentPreviewCue, isAudioPreviewCueActive, isVideoPreviewCueActive, isQueuePresentationActive, queueItemForPath } from "./app-late-bound.mjs";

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
  configureLateBound({
    createMediaWindow: lbMediaRuntime.createMediaWindow,
    isLocalAppWindowPresentationActive: lbMediaRuntime.isLocalAppWindowPresentationActive,
    saveMediaFile: lbMediaRuntime.saveMediaFile,
    refreshPreviewControlsForCurrentMedia: lbMediaRuntime.refreshPreviewControlsForCurrentMedia,
    syncPreviewAudioTrackState: lbMediaRuntime.syncPreviewAudioTrackState,
    vlCtl: lbMediaRuntime.vlCtl,
    waitForMediaElementBuffer: lbMediaRuntime.waitForMediaElementBuffer,
    stopLiveAudioPresentation: lbMediaRuntime.stopLiveAudioPresentation,
    setMediaCountdownText: lbMediaRuntime.setMediaCountdownText,
    syncPreviewMediaAfterPresentationStateChange: lbMediaRuntime.syncPreviewMediaAfterPresentationStateChange,
    setPrePathname: lbMediaRuntime.setPrePathname,
    populateDisplaySelect: lbOperatorChrome.populateDisplaySelect,
    handleVolumeChange: lbOperatorChrome.handleVolumeChange,
    reportDisplayConflicts: lbOperatorChrome.reportDisplayConflicts,
    closeSettingsControls: lbOperatorChrome.closeSettingsControls,
    consumePendingCueVolume: lbOperatorChrome.consumePendingCueVolume,
    setMasterPauseState: lbOperatorChrome.setMasterPauseState,
    setupCustomMediaControls: lbOperatorChrome.setupCustomMediaControls,
    syncGtkSliderToCueState: lbOperatorChrome.syncGtkSliderToCueState,
    setSBFormMediaPlayer: lbOperatorChrome.setSBFormMediaPlayer,
    selectNavigationForQueueItem: lbOperatorChrome.selectNavigationForQueueItem,
    openMediaFilesDialog: lbOperatorChrome.openMediaFilesDialog,
    installPreviewEventHandlers: lbOperatorChrome.installPreviewEventHandlers,
    clearPreviewCue: lbPresentationPlayback.clearPreviewCue,
    currentPreviewCue: lbPresentationPlayback.currentPreviewCue,
    loadQueueItemIntoControlWindow: lbPresentationPlayback.loadQueueItemIntoControlWindow,
    loadQueueItemIntoPreviewCue: lbPresentationPlayback.loadQueueItemIntoPreviewCue,
    updatePreviewCueUI: lbPresentationPlayback.updatePreviewCueUI,
    isAudioPreviewCueActive: lbPresentationPlayback.isAudioPreviewCueActive,
    isVideoPreviewCueActive: lbPresentationPlayback.isVideoPreviewCueActive,
    slipstreamQueueItemAtIndex: lbPresentationPlayback.slipstreamQueueItemAtIndex,
    advanceQueueAfterMediaWindowClosed: lbPresentationPlayback.advanceQueueAfterMediaWindowClosed,
    beginLiveMediaWindowEpoch: lbPresentationPlayback.beginLiveMediaWindowEpoch,
    clearCueAfterTake: lbPresentationPlayback.clearCueAfterTake,
    clearVideoPreviewCueOverlay: lbPresentationPlayback.clearVideoPreviewCueOverlay,
    playCurrentQueueItem: lbPresentationPlayback.playCurrentQueueItem,
    setPreviewCueVideoLocalAudio: lbPresentationPlayback.setPreviewCueVideoLocalAudio,
    stopPreviewAudioCue: lbPresentationPlayback.stopPreviewAudioCue,
    takeQueueItemLive: lbPresentationPlayback.takeQueueItemLive,
    updatePlayButtonOnMediaWindow: lbPresentationPlayback.updatePlayButtonOnMediaWindow,
    saveCurrentProjectInStorageMode: lbProjectSession.saveCurrentProjectInStorageMode,
    scheduleAutosaveProjectState: lbProjectSession.scheduleAutosaveProjectState,
    acknowledgePreflightWarningForItem: lbProjectSession.acknowledgePreflightWarningForItem,
    getCurrentProjectGuid: lbProjectSession.getCurrentProjectGuid,
    getCurrentProjectPath: lbProjectSession.getCurrentProjectPath,
    queueItemCanKeepOldMediaVersion: lbProjectSession.queueItemCanKeepOldMediaVersion,
    queueItemLiveSource: lbProjectSession.queueItemLiveSource,
    queueItemNeedsDefaultSnapshotPin: lbProjectSession.queueItemNeedsDefaultSnapshotPin,
    queueItemPreflightCheckPayload: lbProjectSession.queueItemPreflightCheckPayload,
    relinkMissingFilesDialog: lbProjectSession.relinkMissingFilesDialog,
    stampBaselineForQueueItems: lbProjectSession.stampBaselineForQueueItems,
    hideScheduleSongContextMenu: lbScheduleController.hideScheduleSongContextMenu,
    nextPlayableQueueItemStageText: lbScheduleController.nextPlayableQueueItemStageText,
    onClearMediaQueueClick: lbScheduleController.onClearMediaQueueClick,
    getQueueDropIndicator: lbScheduleController.getQueueDropIndicator,
    queueInsertionIndexAfterSelection: lbScheduleController.queueInsertionIndexAfterSelection,
    resolveQueueInsertionPoint: lbScheduleController.resolveQueueInsertionPoint,
    revealNewQueueEntries: lbScheduleController.revealNewQueueEntries,
    clearMediaQueue: lbScheduleController.clearMediaQueue,
    captureQueueInsertionPointAfterSelection: lbScheduleController.captureQueueInsertionPointAfterSelection,
    markAudiencePreviewTextSelection: lbWorkspaceShell.markAudiencePreviewTextSelection,
    installBibleMediaControls: lbWorkspaceShell.installBibleMediaControls,
    markSongAudiencePreviewSelection: lbWorkspaceShell.markSongAudiencePreviewSelection,
    getCurrentAlertsSnapshot: lbLiveOutputs.getCurrentAlertsSnapshot,
    audienceTextMessageForSend: lbLiveOutputs.audienceTextMessageForSend,
    clearTextFromPresentationMessage: lbLiveOutputs.clearTextFromPresentationMessage,
    discardUnclaimedLowerThirdWindow: lbLiveOutputs.discardUnclaimedLowerThirdWindow,
    hasAudienceOutputSelected: lbLiveOutputs.hasAudienceOutputSelected,
    hasLiveAudienceTextPresentation: lbLiveOutputs.hasLiveAudienceTextPresentation,
    hasLowerThirdOutputSelected: lbLiveOutputs.hasLowerThirdOutputSelected,
    isBibleLowerThirdFeatureEnabled: lbLiveOutputs.isBibleLowerThirdFeatureEnabled,
    selectedDisplayValueFromSelect: lbLiveOutputs.selectedDisplayValueFromSelect,
    sendAudienceTextMessage: lbLiveOutputs.sendAudienceTextMessage,
    themeLowerThirdMessageIfApplied: lbLiveOutputs.themeLowerThirdMessageIfApplied,
    applyBiblePreview: lbBibleWorkspace.applyBiblePreview,
    clearLiveBibleText: lbBibleWorkspace.clearLiveBibleText,
    currentBibleScheduleOutputSize: lbBibleWorkspace.currentBibleScheduleOutputSize,
    ensureBibleLowerThirdOutput: lbBibleWorkspace.ensureBibleLowerThirdOutput,
    resolvedBibleEntryForItem: lbBibleWorkspace.resolvedBibleEntryForItem,
    restoreLiveBibleText: lbBibleWorkspace.restoreLiveBibleText,
    sendBibleLowerThirdTextMessage: lbBibleWorkspace.sendBibleLowerThirdTextMessage,
    sendBibleLowerThirdTextToOutput: lbBibleWorkspace.sendBibleLowerThirdTextToOutput,
    setBibleLowerThirdLiveCueKey: lbBibleWorkspace.setBibleLowerThirdLiveCueKey,
    bibleQueueItemDisplayNames: lbBibleWorkspace.bibleQueueItemDisplayNames,
    currentPreviewSourcePath: lbPreviewSurfaces.currentPreviewSourcePath,
    applyVideoPoster: lbPreviewSurfaces.applyVideoPoster,
    clearVideoPoster: lbPreviewSurfaces.clearVideoPoster,
    currentQueuePreviewItem: lbPreviewSurfaces.currentQueuePreviewItem,
    previewElementSourceMatchesMediaFile: lbPreviewSurfaces.previewElementSourceMatchesMediaFile,
    queueItemOwnsControlPreview: lbPreviewSurfaces.queueItemOwnsControlPreview,
    syncQueuePreviewMediaElements: lbPreviewSurfaces.syncQueuePreviewMediaElements,
    restorePreviewToLiveOutput: lbPreviewSurfaces.restorePreviewToLiveOutput,
    setPreviewStackSurface: lbPreviewSurfaces.setPreviewStackSurface,
    syncPreviewStackSurface: lbPreviewSurfaces.syncPreviewStackSurface,
    beginSchedulePreviewChange: lbPreviewSurfaces.beginSchedulePreviewChange,
    isQueuePresentationActive: lbQueuePlayback.isQueuePresentationActive,
    queueItemCueStartTime: lbQueuePlayback.queueItemCueStartTime,
    queueItemForPath: lbQueuePlayback.queueItemForPath,
    getConfidenceMonitorElement: lbConfidenceMonitor.getConfidenceMonitorElement,
    setConfidenceMonitorActive: lbConfidenceMonitor.setConfidenceMonitorActive,
    clearLogoHoldFlags: lbLogoHold.clearLogoHoldFlags,
    prepareQueueItemUnderLogoHold: lbLogoHold.prepareQueueItemUnderLogoHold,
    finalizeQueueClearAfterAudienceClose: lbQueueUndo.finalizeQueueClearAfterAudienceClose,
    networkPreviewMirrorLiveEdgeMatches: lbNetworkPreview.networkPreviewMirrorLiveEdgeMatches,
    networkPreviewSourceHidesScrubber: lbNetworkPreview.networkPreviewSourceHidesScrubber,
    getNetworkPreviewTransportState: lbNetworkPreview.getNetworkPreviewTransportState,
    networkPreviewUsesRendererCapture: lbNetworkPreview.networkPreviewUsesRendererCapture,
  });
  configureBackgroundAudio({ editProjectBackgroundAudio });
  configurePreviewHooks({
    refreshPreviewControlsForCurrentMedia: mediaRuntime.refreshPreviewControlsForCurrentMedia,
    waitForMediaElementBuffer: mediaRuntime.waitForMediaElementBuffer,
    waitForMediaElementSource: mediaRuntime.waitForMediaElementSource,
    isNetworkVideoPreviewCueActive: networkPreview.isNetworkVideoPreviewCueActive,
    networkPreviewUsesRendererCapture: networkPreview.networkPreviewUsesRendererCapture,
    isAudioPreviewCueActive: presentationPlayback.isAudioPreviewCueActive,
    isVideoPreviewCueActive: presentationPlayback.isVideoPreviewCueActive,
    cancelPendingPptxPreviewLoad: previewController.cancelPendingPptxPreviewLoad,
    activePresentationOwnsPreviewAudio: queuePlayback.activePresentationOwnsPreviewAudio,
    isPreparingSeparateCue: queuePlayback.isPreparingSeparateCue,
    mediaSourcesMatch: queuePlayback.mediaSourcesMatch,
    normalizedQueueItemCueStartTime: queuePlayback.normalizedQueueItemCueStartTime,
    queueItemCueStartTime: queuePlayback.queueItemCueStartTime,
    queueItemSupportsCueStartTime: queuePlayback.queueItemSupportsCueStartTime,
  });
  configureScheduleView(scheduleController);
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
