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

import { SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR } from "../shared/app-bible-scripture-render.mjs";
import { NAVIGATION_STATES } from "../shared/global-navigation-state.mjs";

// The control window shares live ESM bindings. Keep this module independent of
// feature modules so reading or updating state never starts the renderer.

export const MEDIAPLAYER = 0,
  STREAMPLAYER = 1,
  TEXTPLAYER = 6;

export let stageSessionIdCache = "";
export let stageContentCache = { current: "Waiting for live content", next: "", profile: "current-next" };
export let latestOutputStatus = null;
export let lastStageCountdownSecond = -1;
export let projectStageConfig = { display: "", profile: "current-next" };
export let navigationStateBeforeStage = NAVIGATION_STATES.MEDIA;

export let streamVolume = 1;
export let video = null;
export let previewAudio = null;
export let previewAudioCueIndex = -1;

/**
 * Dedicated <video> overlay used for scrubbing a cued video item without
 * disturbing the main #preview element. Repurposing #preview for cue used
 * to pause the live mirror; routing video cues through this element keeps
 * the mirror playing the whole time. Hidden unless a video cue is loaded.
 */
export let previewCueVideo = null;
export let previewCueVideoIndex = -1;
/**
 * Volume (0–1) for the actively-loaded cue. While a cue is loaded the GTK
 * slider writes here (and to mediaQueue[previewCueIndex].cueVolume) instead
 * of to `video.volume` so the live output is never touched. Null when no cue
 * is active.
 */
export let pendingCueVolume = null;
/** True only after the operator moves the cue volume slider or mute control. */
export let cueVolumeDirty = false;

export let liveAudio = null;
export let liveAudioQueueIndex = -1;

export let networkPreviewCueHlsInstance = null;
export let networkPreviewCueDashPlayer = null;
export let networkPreviewCueDashManifestObjectUrl = null;
export let networkPreviewCueSource = "";
export let networkPreviewMirrorSource = "";
export let networkPreviewMirrorLiveEdge = false;
export let networkPreviewCueLiveEdge = false;
export let liveStartToken = 0;
export let isHandlingLiveEnded = false;
export let isAdvancingQueue = false;
export let masterPauseState = false;
export let activeLiveStream = false;
export let targetTime = 0;
export let startTime = 0;
export let prePathname = "";
export let playingMediaAudioOnly = false;
export let audioOnlyFile = false;
export let currentMode = -1;
export let localTimeStampUpdateIsRunning = false;
export let mediaFile;
export let activeResolvedMediaFile = "";
export let activePreviewResolvedMediaFile = "";
export let fileEnded = false;
export let mediaSessionPause = false;
export let isPlaying = false;
export let img = null;
export let itc = 0;
export let playPauseBtn;
export let playPauseIcon;
export let timeline;
export let currentTimeDisplay;
export let durationTimeDisplay;
export let repeatButton;

export let isActiveMediaWindowCache = false;
export let logoHoldOnlyPresentation = false;
export let logoHoldStagedPlayback = false;
export let outputHoldRecoveryGeneration = 0;

export let videoWrapper;
export let controlsOverlay;
export const mediaPlayerInputState = {
  filePaths: [],
  urlInpt: null,
  clear() {
    this.filePaths = [];
    this.urlInpt = null;
  },
};
export let activeMediaWindowContentType = null;
export let lastAudienceBibleTextMessage = null;
export let lastAudienceSongTextMessage = null;
export let lastLowerThirdBibleTextMessage = null;
export let liveTextClearActive = false;
export let bibleShowNowModeActive = false;
export let songShowNowModeActive = false;
export let songShowNowSourceId = null;
export let liveTextTitle = "";
export let bibleLowerThirdOutputActive = false;
export let activeLowerThirdContentType = null;
export let lowerThirdOutputUpdateToken = 0;
export let bibleLowerThirdLiveCueKey = "";
export const songLowerThirdState = {
  sourceKey: "",
  sectionId: "",
  sourceText: "",
  layoutKey: "",
  segments: [],
  index: 0,
  liveKey: "",
};
export let lowerThirdPreferenceChromaKeyColor = SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR;
// Keep the committed theme available after the Theme Manager window closes.
// Lower-third cues are rebuilt whenever the operator changes cue, so styling
// only the message that happened to be live at apply time is not sufficient.
export let appliedPresentationTheme = null;
export let projectThemeDefaults = null;
export let bibleUiEnabled = true;
export let lowerThirdUiEnabled = true;

export let bibleReferenceSuggestionIndex = -1;
/** @type {{ path: string, name: string, type: string, cueStartTime?: number, cueVolume?: number, loop?: boolean, pptxSlideIndex?: number }[]} */
export let mediaQueue = [];
export let currentQueueIndex = -1;
export let previewCueIndex = -1;
export let selectedQueueAnchorIndex = -1;
export let queueSelectionRangeAnchorIndex = -1;
export let isQueuePlaying = false;
export let manualBoundaryPauseIndex = -1;

/** True after natural playback end (signaled before media window closes). */
export let mediaPlaybackEndedPending = false;
/**
 * Monotonic id of the clip currently live in the audience media window. It is
 * bumped every time a new clip starts projecting (window created or
 * slipstreamed in). The projection window fires its natural-end IPC
 * (media-playback-ended) while the control side may be mid-transition on a
 * slower machine, and a stale/duplicate end can arrive after the control side
 * has already advanced. Keying the end-of-clip decision to this epoch makes it
 * idempotent so a duplicate/stale end can neither replay the finished clip
 * ("loop") nor advance past the clip the mirror is still showing (desync).
 */
export let liveMediaWindowEpoch = 0;
/** liveMediaWindowEpoch whose natural end has already driven a transition. */
export let consumedMediaWindowEndEpoch = -1;
/** True when the operator pressed Stop, so the close must not advance the queue. */
export let userStopPresentationPending = false;
export let presentationStartInProgress = false;
export let queueSlipstreamTransitionInProgress = false;
export let activeQueueSlipstreamPromise = null;

/** When set, closing the media window switches to this queue index instead of advancing/stopping. */
export let pendingQueueSwitchIndex = null;
export let pendingQueueSwitchStartTime = 0;

export let playbackStateSyncGeneration = 0;
export let desiredProjectionPreviewPlayback = null;
export let latestExplicitProjectionPauseState = null;

/**
 * When true, the next media-window-closed finishes a full-queue clear (snapshot already taken;
 * presentation was closed from the clear action).
 */
export let pendingQueueClearPostClose = false;

export let queueInsertionSelectionExplicit = false;
export let songDragSongId = "";

/** Last <video> element that received cubic waveshaper wiring. */
export let cubicWaveShaperAttachedVideo = null;

export let mediaWatchSyncTimer = null;

export let pidController;

export function isActiveMediaWindow() {
  return isActiveMediaWindowCache;
}

export function nextLiveStartToken() {
  liveStartToken += 1;
  return liveStartToken;
}

export function nextLowerThirdOutputUpdateToken() {
  lowerThirdOutputUpdateToken += 1;
  return lowerThirdOutputUpdateToken;
}

export function shiftQueueIndexesForInsertion(insertIndex, count) {
  if (count <= 0) return;
  if (currentQueueIndex >= insertIndex) currentQueueIndex += count;
  if (previewCueIndex >= insertIndex) previewCueIndex += count;
  if (selectedQueueAnchorIndex >= insertIndex) selectedQueueAnchorIndex += count;
  if (queueSelectionRangeAnchorIndex >= insertIndex) queueSelectionRangeAnchorIndex += count;
  if (previewAudioCueIndex >= insertIndex) previewAudioCueIndex += count;
  if (previewCueVideoIndex >= insertIndex) previewCueVideoIndex += count;
  if (liveAudioQueueIndex >= insertIndex) liveAudioQueueIndex += count;
  if (manualBoundaryPauseIndex >= insertIndex) manualBoundaryPauseIndex += count;
  if (
    Number.isInteger(pendingQueueSwitchIndex) &&
    pendingQueueSwitchIndex >= insertIndex
  ) {
    pendingQueueSwitchIndex += count;
  }
}

const presentationKeys = [
  "lastAudienceBibleTextMessage", "lastAudienceSongTextMessage", "currentQueueIndex",
  "isPlaying", "isQueuePlaying", "userStopPresentationPending", "isActiveMediaWindowCache",
  "activeMediaWindowContentType", "bibleShowNowModeActive", "bibleLowerThirdOutputActive",
  "liveAudioQueueIndex", "playingMediaAudioOnly", "pendingQueueSwitchIndex",
];

// Queue transitions can update several fields before rendering the new queue.
// Suppress intermediate presentation events until the schedule reflects the change.
export function setSharedRendererState(patch, { notify = true } = {}) {
  if (Object.hasOwn(patch, "previewAudio")) previewAudio = patch.previewAudio;
  if (Object.hasOwn(patch, "liveAudio")) liveAudio = patch.liveAudio;
  if (Object.hasOwn(patch, "liveStartToken")) liveStartToken = patch.liveStartToken;
  if (Object.hasOwn(patch, "isHandlingLiveEnded")) isHandlingLiveEnded = patch.isHandlingLiveEnded;
  if (Object.hasOwn(patch, "activeLiveStream")) activeLiveStream = patch.activeLiveStream;
  if (Object.hasOwn(patch, "mediaSessionPause")) mediaSessionPause = patch.mediaSessionPause;
  if (Object.hasOwn(patch, "presentationStartInProgress")) presentationStartInProgress = patch.presentationStartInProgress;
  if (Object.hasOwn(patch, "playbackStateSyncGeneration")) playbackStateSyncGeneration = patch.playbackStateSyncGeneration;
  if (Object.hasOwn(patch, "desiredProjectionPreviewPlayback")) desiredProjectionPreviewPlayback = patch.desiredProjectionPreviewPlayback;
  if (Object.hasOwn(patch, "latestExplicitProjectionPauseState")) latestExplicitProjectionPauseState = patch.latestExplicitProjectionPauseState;
  if (Object.hasOwn(patch, "lastStageCountdownSecond")) lastStageCountdownSecond = patch.lastStageCountdownSecond;
  if (Object.hasOwn(patch, "currentMode")) currentMode = patch.currentMode;
  if (Object.hasOwn(patch, "img")) img = patch.img;
  if (Object.hasOwn(patch, "playPauseBtn")) playPauseBtn = patch.playPauseBtn;
  if (Object.hasOwn(patch, "playPauseIcon")) playPauseIcon = patch.playPauseIcon;
  if (Object.hasOwn(patch, "timeline")) timeline = patch.timeline;
  if (Object.hasOwn(patch, "currentTimeDisplay")) currentTimeDisplay = patch.currentTimeDisplay;
  if (Object.hasOwn(patch, "durationTimeDisplay")) durationTimeDisplay = patch.durationTimeDisplay;
  if (Object.hasOwn(patch, "repeatButton")) repeatButton = patch.repeatButton;
  if (Object.hasOwn(patch, "videoWrapper")) videoWrapper = patch.videoWrapper;
  if (Object.hasOwn(patch, "controlsOverlay")) controlsOverlay = patch.controlsOverlay;
  if (Object.hasOwn(patch, "cubicWaveShaperAttachedVideo")) cubicWaveShaperAttachedVideo = patch.cubicWaveShaperAttachedVideo;
  if (Object.hasOwn(patch, "pidController")) pidController = patch.pidController;
  if (Object.hasOwn(patch, "prePathname")) prePathname = patch.prePathname;
  if (Object.hasOwn(patch, "mediaWatchSyncTimer")) mediaWatchSyncTimer = patch.mediaWatchSyncTimer;
  if (Object.hasOwn(patch, "outputHoldRecoveryGeneration")) outputHoldRecoveryGeneration = patch.outputHoldRecoveryGeneration;
  if (Object.hasOwn(patch, "stageSessionIdCache")) stageSessionIdCache = patch.stageSessionIdCache;
  if (Object.hasOwn(patch, "latestOutputStatus")) latestOutputStatus = patch.latestOutputStatus;
  if (Object.hasOwn(patch, "navigationStateBeforeStage")) navigationStateBeforeStage = patch.navigationStateBeforeStage;
  if (Object.hasOwn(patch, "lastAudienceBibleTextMessage")) lastAudienceBibleTextMessage = patch.lastAudienceBibleTextMessage;
  if (Object.hasOwn(patch, "lastAudienceSongTextMessage")) lastAudienceSongTextMessage = patch.lastAudienceSongTextMessage;
  if (Object.hasOwn(patch, "lowerThirdOutputUpdateToken")) lowerThirdOutputUpdateToken = patch.lowerThirdOutputUpdateToken;
  if (Object.hasOwn(patch, "lowerThirdPreferenceChromaKeyColor")) lowerThirdPreferenceChromaKeyColor = patch.lowerThirdPreferenceChromaKeyColor;
  if (Object.hasOwn(patch, "bibleUiEnabled")) bibleUiEnabled = patch.bibleUiEnabled;
  if (Object.hasOwn(patch, "lowerThirdUiEnabled")) lowerThirdUiEnabled = patch.lowerThirdUiEnabled;
  if (Object.hasOwn(patch, "previewCueVideo")) previewCueVideo = patch.previewCueVideo;
  if (Object.hasOwn(patch, "pendingCueVolume")) pendingCueVolume = patch.pendingCueVolume;
  if (Object.hasOwn(patch, "cueVolumeDirty")) cueVolumeDirty = patch.cueVolumeDirty;
  if (Object.hasOwn(patch, "isAdvancingQueue")) isAdvancingQueue = patch.isAdvancingQueue;
  if (Object.hasOwn(patch, "masterPauseState")) masterPauseState = patch.masterPauseState;
  if (Object.hasOwn(patch, "targetTime")) targetTime = patch.targetTime;
  if (Object.hasOwn(patch, "startTime")) startTime = patch.startTime;
  if (Object.hasOwn(patch, "playingMediaAudioOnly")) playingMediaAudioOnly = patch.playingMediaAudioOnly;
  if (Object.hasOwn(patch, "audioOnlyFile")) audioOnlyFile = patch.audioOnlyFile;
  if (Object.hasOwn(patch, "localTimeStampUpdateIsRunning")) localTimeStampUpdateIsRunning = patch.localTimeStampUpdateIsRunning;
  if (Object.hasOwn(patch, "activeResolvedMediaFile")) activeResolvedMediaFile = patch.activeResolvedMediaFile;
  if (Object.hasOwn(patch, "activePreviewResolvedMediaFile")) activePreviewResolvedMediaFile = patch.activePreviewResolvedMediaFile;
  if (Object.hasOwn(patch, "fileEnded")) fileEnded = patch.fileEnded;
  if (Object.hasOwn(patch, "itc")) itc = patch.itc;
  if (Object.hasOwn(patch, "logoHoldOnlyPresentation")) logoHoldOnlyPresentation = patch.logoHoldOnlyPresentation;
  if (Object.hasOwn(patch, "logoHoldStagedPlayback")) logoHoldStagedPlayback = patch.logoHoldStagedPlayback;
  if (Object.hasOwn(patch, "liveMediaWindowEpoch")) liveMediaWindowEpoch = patch.liveMediaWindowEpoch;
  if (Object.hasOwn(patch, "consumedMediaWindowEndEpoch")) consumedMediaWindowEndEpoch = patch.consumedMediaWindowEndEpoch;
  if (Object.hasOwn(patch, "queueSlipstreamTransitionInProgress")) queueSlipstreamTransitionInProgress = patch.queueSlipstreamTransitionInProgress;
  if (Object.hasOwn(patch, "activeQueueSlipstreamPromise")) activeQueueSlipstreamPromise = patch.activeQueueSlipstreamPromise;
  if (Object.hasOwn(patch, "previewAudioCueIndex")) previewAudioCueIndex = patch.previewAudioCueIndex;
  if (Object.hasOwn(patch, "previewCueVideoIndex")) previewCueVideoIndex = patch.previewCueVideoIndex;
  if (Object.hasOwn(patch, "liveAudioQueueIndex")) liveAudioQueueIndex = patch.liveAudioQueueIndex;
  if (Object.hasOwn(patch, "queueSelectionRangeAnchorIndex")) queueSelectionRangeAnchorIndex = patch.queueSelectionRangeAnchorIndex;
  if (Object.hasOwn(patch, "manualBoundaryPauseIndex")) manualBoundaryPauseIndex = patch.manualBoundaryPauseIndex;
  if (Object.hasOwn(patch, "pendingQueueClearPostClose")) pendingQueueClearPostClose = patch.pendingQueueClearPostClose;
  if (Object.hasOwn(patch, "queueInsertionSelectionExplicit")) queueInsertionSelectionExplicit = patch.queueInsertionSelectionExplicit;
  if (Object.hasOwn(patch, "projectStageConfig")) projectStageConfig = patch.projectStageConfig;
  if (Object.hasOwn(patch, "appliedPresentationTheme")) appliedPresentationTheme = patch.appliedPresentationTheme;
  if (Object.hasOwn(patch, "projectThemeDefaults")) projectThemeDefaults = patch.projectThemeDefaults;
  if (Object.hasOwn(patch, "mediaQueue")) mediaQueue = patch.mediaQueue;
  if (Object.hasOwn(patch, "previewCueIndex")) previewCueIndex = patch.previewCueIndex;
  if (Object.hasOwn(patch, "selectedQueueAnchorIndex")) selectedQueueAnchorIndex = patch.selectedQueueAnchorIndex;
  if (Object.hasOwn(patch, "stageContentCache")) stageContentCache = patch.stageContentCache;
  if (Object.hasOwn(patch, "video")) video = patch.video;
  if (Object.hasOwn(patch, "mediaFile")) mediaFile = patch.mediaFile;
  if (Object.hasOwn(patch, "streamVolume")) streamVolume = patch.streamVolume;
  if (Object.hasOwn(patch, "networkPreviewCueHlsInstance")) networkPreviewCueHlsInstance = patch.networkPreviewCueHlsInstance;
  if (Object.hasOwn(patch, "networkPreviewCueDashPlayer")) networkPreviewCueDashPlayer = patch.networkPreviewCueDashPlayer;
  if (Object.hasOwn(patch, "networkPreviewCueDashManifestObjectUrl")) networkPreviewCueDashManifestObjectUrl = patch.networkPreviewCueDashManifestObjectUrl;
  if (Object.hasOwn(patch, "networkPreviewCueSource")) networkPreviewCueSource = patch.networkPreviewCueSource;
  if (Object.hasOwn(patch, "networkPreviewMirrorSource")) networkPreviewMirrorSource = patch.networkPreviewMirrorSource;
  if (Object.hasOwn(patch, "networkPreviewMirrorLiveEdge")) networkPreviewMirrorLiveEdge = patch.networkPreviewMirrorLiveEdge;
  if (Object.hasOwn(patch, "networkPreviewCueLiveEdge")) networkPreviewCueLiveEdge = patch.networkPreviewCueLiveEdge;
  if (Object.hasOwn(patch, "lastLowerThirdBibleTextMessage")) lastLowerThirdBibleTextMessage = patch.lastLowerThirdBibleTextMessage;
  if (Object.hasOwn(patch, "liveTextClearActive")) liveTextClearActive = patch.liveTextClearActive;
  if (Object.hasOwn(patch, "bibleShowNowModeActive")) bibleShowNowModeActive = patch.bibleShowNowModeActive;
  if (Object.hasOwn(patch, "liveTextTitle")) liveTextTitle = patch.liveTextTitle;
  if (Object.hasOwn(patch, "bibleReferenceSuggestionIndex")) bibleReferenceSuggestionIndex = patch.bibleReferenceSuggestionIndex;
  if (Object.hasOwn(patch, "activeLowerThirdContentType")) {
    activeLowerThirdContentType = patch.activeLowerThirdContentType;
  }
  if (Object.hasOwn(patch, "activeMediaWindowContentType")) {
    activeMediaWindowContentType = patch.activeMediaWindowContentType;
  }
  if (Object.hasOwn(patch, "bibleLowerThirdLiveCueKey")) {
    bibleLowerThirdLiveCueKey = patch.bibleLowerThirdLiveCueKey;
  }
  if (Object.hasOwn(patch, "bibleLowerThirdOutputActive")) {
    bibleLowerThirdOutputActive = patch.bibleLowerThirdOutputActive;
  }
  if (Object.hasOwn(patch, "currentQueueIndex")) currentQueueIndex = patch.currentQueueIndex;
  if (Object.hasOwn(patch, "isActiveMediaWindowCache")) {
    isActiveMediaWindowCache = patch.isActiveMediaWindowCache;
  }
  if (Object.hasOwn(patch, "isPlaying")) isPlaying = patch.isPlaying;
  if (Object.hasOwn(patch, "isQueuePlaying")) isQueuePlaying = patch.isQueuePlaying;
  if (Object.hasOwn(patch, "mediaPlaybackEndedPending")) {
    mediaPlaybackEndedPending = patch.mediaPlaybackEndedPending;
  }
  if (Object.hasOwn(patch, "pendingQueueSwitchIndex")) {
    pendingQueueSwitchIndex = patch.pendingQueueSwitchIndex;
  }
  if (Object.hasOwn(patch, "pendingQueueSwitchStartTime")) {
    pendingQueueSwitchStartTime = patch.pendingQueueSwitchStartTime;
  }
  if (Object.hasOwn(patch, "songDragSongId")) songDragSongId = patch.songDragSongId;
  if (Object.hasOwn(patch, "songShowNowModeActive")) {
    songShowNowModeActive = patch.songShowNowModeActive;
  }
  if (Object.hasOwn(patch, "songShowNowSourceId")) {
    songShowNowSourceId = patch.songShowNowSourceId;
  }
  if (Object.hasOwn(patch, "userStopPresentationPending")) {
    userStopPresentationPending = patch.userStopPresentationPending;
  }
  if (notify && presentationKeys.some(key => Object.hasOwn(patch, key))) {
    window.dispatchEvent(new Event("ems-presentation-changed"));
  }
}
