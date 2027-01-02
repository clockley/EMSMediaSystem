// Late-bound calls from lower modules up to higher ones. Registered once
// from app-renderer.mjs so the module import graph stays acyclic.
let hooks = null;

export function configureLateBound(options) {
  hooks = options;
}

function hook(name) {
  const fn = hooks?.[name];
  if (typeof fn !== "function") throw new Error("configureLateBound: missing hook " + name);
  return fn;
}

export function acknowledgePreflightWarningForItem(...args) {
  return hook("acknowledgePreflightWarningForItem")(...args);
}

export function advanceQueueAfterMediaWindowClosed(...args) {
  return hook("advanceQueueAfterMediaWindowClosed")(...args);
}

export function applyBiblePreview(...args) {
  return hook("applyBiblePreview")(...args);
}

export function applyVideoPoster(...args) {
  return hook("applyVideoPoster")(...args);
}

export function audienceTextMessageForSend(...args) {
  return hook("audienceTextMessageForSend")(...args);
}

export function beginLiveMediaWindowEpoch(...args) {
  return hook("beginLiveMediaWindowEpoch")(...args);
}

export function beginSchedulePreviewChange(...args) {
  return hook("beginSchedulePreviewChange")(...args);
}

export function bibleQueueItemDisplayNames(...args) {
  return hook("bibleQueueItemDisplayNames")(...args);
}

export function captureQueueInsertionPointAfterSelection(...args) {
  return hook("captureQueueInsertionPointAfterSelection")(...args);
}

export function clearCueAfterTake(...args) {
  return hook("clearCueAfterTake")(...args);
}

export function clearLiveBibleText(...args) {
  return hook("clearLiveBibleText")(...args);
}

export function clearLogoHoldFlags(...args) {
  return hook("clearLogoHoldFlags")(...args);
}

export function clearMediaQueue(...args) {
  return hook("clearMediaQueue")(...args);
}

export function clearPreviewCue(...args) {
  return hook("clearPreviewCue")(...args);
}

export function clearTextFromPresentationMessage(...args) {
  return hook("clearTextFromPresentationMessage")(...args);
}

export function clearVideoPoster(...args) {
  return hook("clearVideoPoster")(...args);
}

export function clearVideoPreviewCueOverlay(...args) {
  return hook("clearVideoPreviewCueOverlay")(...args);
}

export function closeSettingsControls(...args) {
  return hook("closeSettingsControls")(...args);
}

export function consumePendingCueVolume(...args) {
  return hook("consumePendingCueVolume")(...args);
}

export function createMediaWindow(...args) {
  return hook("createMediaWindow")(...args);
}

export function currentBibleScheduleOutputSize(...args) {
  return hook("currentBibleScheduleOutputSize")(...args);
}

export function currentPreviewCue(...args) {
  return hook("currentPreviewCue")(...args);
}

export function currentPreviewSourcePath(...args) {
  return hook("currentPreviewSourcePath")(...args);
}

export function currentQueuePreviewItem(...args) {
  return hook("currentQueuePreviewItem")(...args);
}

export function discardUnclaimedLowerThirdWindow(...args) {
  return hook("discardUnclaimedLowerThirdWindow")(...args);
}

export function ensureBibleLowerThirdOutput(...args) {
  return hook("ensureBibleLowerThirdOutput")(...args);
}

export function finalizeQueueClearAfterAudienceClose(...args) {
  return hook("finalizeQueueClearAfterAudienceClose")(...args);
}

export function getConfidenceMonitorElement(...args) {
  return hook("getConfidenceMonitorElement")(...args);
}

export function getCurrentAlertsSnapshot(...args) {
  return hook("getCurrentAlertsSnapshot")(...args);
}

export function getCurrentProjectGuid(...args) {
  return hook("getCurrentProjectGuid")(...args);
}

export function getCurrentProjectPath(...args) {
  return hook("getCurrentProjectPath")(...args);
}

export function getNetworkPreviewTransportState(...args) {
  return hook("getNetworkPreviewTransportState")(...args);
}

export function getQueueDropIndicator(...args) {
  return hook("getQueueDropIndicator")(...args);
}

export function handleVolumeChange(...args) {
  return hook("handleVolumeChange")(...args);
}

export function hasAudienceOutputSelected(...args) {
  return hook("hasAudienceOutputSelected")(...args);
}

export function hasLiveAudienceTextPresentation(...args) {
  return hook("hasLiveAudienceTextPresentation")(...args);
}

export function hasLowerThirdOutputSelected(...args) {
  return hook("hasLowerThirdOutputSelected")(...args);
}

export function hideScheduleSongContextMenu(...args) {
  return hook("hideScheduleSongContextMenu")(...args);
}

export function installBibleMediaControls(...args) {
  return hook("installBibleMediaControls")(...args);
}

export function installPreviewEventHandlers(...args) {
  return hook("installPreviewEventHandlers")(...args);
}

export function isAudioPreviewCueActive(...args) {
  return hook("isAudioPreviewCueActive")(...args);
}

export function isBibleLowerThirdFeatureEnabled(...args) {
  return hook("isBibleLowerThirdFeatureEnabled")(...args);
}

export function isLocalAppWindowPresentationActive(...args) {
  return hook("isLocalAppWindowPresentationActive")(...args);
}

export function isQueuePresentationActive(...args) {
  return hook("isQueuePresentationActive")(...args);
}

export function isVideoPreviewCueActive(...args) {
  return hook("isVideoPreviewCueActive")(...args);
}

export function loadQueueItemIntoControlWindow(...args) {
  return hook("loadQueueItemIntoControlWindow")(...args);
}

export function loadQueueItemIntoPreviewCue(...args) {
  return hook("loadQueueItemIntoPreviewCue")(...args);
}

export function markAudiencePreviewTextSelection(...args) {
  return hook("markAudiencePreviewTextSelection")(...args);
}

export function markSongAudiencePreviewSelection(...args) {
  return hook("markSongAudiencePreviewSelection")(...args);
}

export function networkPreviewMirrorLiveEdgeMatches(...args) {
  return hook("networkPreviewMirrorLiveEdgeMatches")(...args);
}

export function networkPreviewSourceHidesScrubber(...args) {
  return hook("networkPreviewSourceHidesScrubber")(...args);
}

export function networkPreviewUsesRendererCapture(...args) {
  return hook("networkPreviewUsesRendererCapture")(...args);
}

export function nextPlayableQueueItemStageText(...args) {
  return hook("nextPlayableQueueItemStageText")(...args);
}

export function onClearMediaQueueClick(...args) {
  return hook("onClearMediaQueueClick")(...args);
}

export function openMediaFilesDialog(...args) {
  return hook("openMediaFilesDialog")(...args);
}

export function playCurrentQueueItem(...args) {
  return hook("playCurrentQueueItem")(...args);
}

export function populateDisplaySelect(...args) {
  return hook("populateDisplaySelect")(...args);
}

export function prepareQueueItemUnderLogoHold(...args) {
  return hook("prepareQueueItemUnderLogoHold")(...args);
}

export function previewElementSourceMatchesMediaFile(...args) {
  return hook("previewElementSourceMatchesMediaFile")(...args);
}

export function queueInsertionIndexAfterSelection(...args) {
  return hook("queueInsertionIndexAfterSelection")(...args);
}

export function queueItemCanKeepOldMediaVersion(...args) {
  return hook("queueItemCanKeepOldMediaVersion")(...args);
}

export function queueItemCueStartTime(...args) {
  return hook("queueItemCueStartTime")(...args);
}

export function queueItemForPath(...args) {
  return hook("queueItemForPath")(...args);
}

export function queueItemLiveSource(...args) {
  return hook("queueItemLiveSource")(...args);
}

export function queueItemNeedsDefaultSnapshotPin(...args) {
  return hook("queueItemNeedsDefaultSnapshotPin")(...args);
}

export function queueItemOwnsControlPreview(...args) {
  return hook("queueItemOwnsControlPreview")(...args);
}

export function queueItemPreflightCheckPayload(...args) {
  return hook("queueItemPreflightCheckPayload")(...args);
}

export function refreshPreviewControlsForCurrentMedia(...args) {
  return hook("refreshPreviewControlsForCurrentMedia")(...args);
}

export function relinkMissingFilesDialog(...args) {
  return hook("relinkMissingFilesDialog")(...args);
}

export function reportDisplayConflicts(...args) {
  return hook("reportDisplayConflicts")(...args);
}

export function resolveQueueInsertionPoint(...args) {
  return hook("resolveQueueInsertionPoint")(...args);
}

export function resolvedBibleEntryForItem(...args) {
  return hook("resolvedBibleEntryForItem")(...args);
}

export function restoreLiveBibleText(...args) {
  return hook("restoreLiveBibleText")(...args);
}

export function restorePreviewToLiveOutput(...args) {
  return hook("restorePreviewToLiveOutput")(...args);
}

export function revealNewQueueEntries(...args) {
  return hook("revealNewQueueEntries")(...args);
}

export function saveCurrentProjectInStorageMode(...args) {
  return hook("saveCurrentProjectInStorageMode")(...args);
}

export function saveMediaFile(...args) {
  return hook("saveMediaFile")(...args);
}

export function scheduleAutosaveProjectState(...args) {
  return hook("scheduleAutosaveProjectState")(...args);
}

export function selectNavigationForQueueItem(...args) {
  return hook("selectNavigationForQueueItem")(...args);
}

export function selectedDisplayValueFromSelect(...args) {
  return hook("selectedDisplayValueFromSelect")(...args);
}

export function sendAudienceTextMessage(...args) {
  return hook("sendAudienceTextMessage")(...args);
}

export function sendBibleLowerThirdTextMessage(...args) {
  return hook("sendBibleLowerThirdTextMessage")(...args);
}

export function sendBibleLowerThirdTextToOutput(...args) {
  return hook("sendBibleLowerThirdTextToOutput")(...args);
}

export function setBibleLowerThirdLiveCueKey(...args) {
  return hook("setBibleLowerThirdLiveCueKey")(...args);
}

export function setConfidenceMonitorActive(...args) {
  return hook("setConfidenceMonitorActive")(...args);
}

export function setMasterPauseState(...args) {
  return hook("setMasterPauseState")(...args);
}

export function setMediaCountdownText(...args) {
  return hook("setMediaCountdownText")(...args);
}

export function setPrePathname(...args) {
  return hook("setPrePathname")(...args);
}

export function setPreviewCueVideoLocalAudio(...args) {
  return hook("setPreviewCueVideoLocalAudio")(...args);
}

export function setPreviewStackSurface(...args) {
  return hook("setPreviewStackSurface")(...args);
}

export function setSBFormMediaPlayer(...args) {
  return hook("setSBFormMediaPlayer")(...args);
}

export function setupCustomMediaControls(...args) {
  return hook("setupCustomMediaControls")(...args);
}

export function slipstreamQueueItemAtIndex(...args) {
  return hook("slipstreamQueueItemAtIndex")(...args);
}

export function stampBaselineForQueueItems(...args) {
  return hook("stampBaselineForQueueItems")(...args);
}

export function stopLiveAudioPresentation(...args) {
  return hook("stopLiveAudioPresentation")(...args);
}

export function stopPreviewAudioCue(...args) {
  return hook("stopPreviewAudioCue")(...args);
}

export function syncGtkSliderToCueState(...args) {
  return hook("syncGtkSliderToCueState")(...args);
}

export function syncPreviewAudioTrackState(...args) {
  return hook("syncPreviewAudioTrackState")(...args);
}

export function syncPreviewMediaAfterPresentationStateChange(...args) {
  return hook("syncPreviewMediaAfterPresentationStateChange")(...args);
}

export function syncPreviewStackSurface(...args) {
  return hook("syncPreviewStackSurface")(...args);
}

export function syncQueuePreviewMediaElements(...args) {
  return hook("syncQueuePreviewMediaElements")(...args);
}

export function takeQueueItemLive(...args) {
  return hook("takeQueueItemLive")(...args);
}

export function themeLowerThirdMessageIfApplied(...args) {
  return hook("themeLowerThirdMessageIfApplied")(...args);
}

export function updatePlayButtonOnMediaWindow(...args) {
  return hook("updatePlayButtonOnMediaWindow")(...args);
}

export function updatePreviewCueUI(...args) {
  return hook("updatePreviewCueUI")(...args);
}

export function vlCtl(...args) {
  return hook("vlCtl")(...args);
}

export function waitForMediaElementBuffer(...args) {
  return hook("waitForMediaElementBuffer")(...args);
}
