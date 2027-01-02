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
import { configureBackgroundAudio, installBackgroundAudioControls } from "./app-background-audio.mjs";
import {
  bibleDesignerState, buildBibleTextMessage, closeBibleLowerThirdOutput,
  purgeApiBibleWorkspace, resolvedBibleStyleDefaults,
} from "./app-bible-workspace.mjs";
import {
  configureOutputHoldBridge, loadOutputHoldPreferencesFromSettings,
  releaseOutputHoldsAndGoLiveQueueIndex,
} from "./app-logo-hold.mjs";
import { configureMediaLibraryWorkspace } from "./app-media-library-workspace.mjs";
import { hybridSync, isLocalAppWindowPresentationActive, setMediaCountdownFromCodes, setMediaCountdownOverlayVisible, setMediaCountdownText } from "./app-media-runtime.mjs";
import {
  installEvents, installIPCHandler, loadOpMode, navigationState, renderGlobalNavigationState,
} from "./app-operator-chrome.mjs";
import {
  currentPreviewCue, handleRemoteMediaWindowTimeTick, isAudioPreviewCueActive,
  isVideoPreviewCueActive,
} from "./app-presentation-playback.mjs";
import { loadActiveThemeFromSettings } from "./app-presentation-theme.mjs";
import { suppressPreviewForwarding } from "./app-preview-playback.mjs";
import {
  flushAutosaveOnClose, markProjectStartupFailed, shouldFlushProjectOnClose,
} from "./app-project-session.mjs";
import {
  currentLiveQueueItem, isQueueItemAudio, isQueueItemBible, isQueueItemImage, isQueueItemPptx,
  isQueueItemSong, mediaPathMatchesCurrentLiveMedia,
} from "./app-queue-items.mjs";
import {
  findQueueIndexByPath, isQueuePresentationActive, normalizedQueueItemCueStartTime,
  queueIndexIsLiveForDisplay, queueItemForPath, revealSchedulePreviewForLibraryPath,
} from "./app-queue-playback.mjs";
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
import * as scheduleController from "./app-schedule-controller.mjs";
import * as workspaceShell from "./app-workspace-shell.mjs";
import { updateClearLiveTextButtonState } from "./app-live-outputs.mjs";
import { syncMediaLoopState } from "./app-media-loop.mjs";
import { syncBibleOperatorPreviewState } from "./app-bible-workspace.mjs";
import { syncSongOperatorPreviewState } from "./app-song-slides-workspace.mjs";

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
  configureBackgroundAudio({ editProjectBackgroundAudio });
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
