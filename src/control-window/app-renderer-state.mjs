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
import { MEDIAPLAYER, STREAMPLAYER, TEXTPLAYER } from "../shared/operating-mode.mjs";
import { setPlaybackState } from "./app-playback-state.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";
import { setPreviewState } from "./app-preview-state.mjs";
import { setScheduleState } from "./app-schedule-state.mjs";

// The control window shares live ESM bindings. Keep this module independent of
// feature modules so reading or updating state never starts the renderer.

export { MEDIAPLAYER, STREAMPLAYER, TEXTPLAYER };

export let stageContentCache = { current: "Waiting for live content", next: "", profile: "current-next" };
export let latestOutputStatus = null;
export let projectStageConfig = { display: "", profile: "current-next" };

export let streamVolume = 1;



export let networkPreviewCueHlsInstance = null;
export let networkPreviewCueDashPlayer = null;
export let networkPreviewCueDashManifestObjectUrl = null;
export let networkPreviewCueSource = "";
export let networkPreviewMirrorSource = "";
export let networkPreviewMirrorLiveEdge = false;
export let networkPreviewCueLiveEdge = false;
export let currentMode = -1;
export let img = null;
export let itc = 0;
export let playPauseBtn;
export let playPauseIcon;
export let timeline;
export let currentTimeDisplay;
export let durationTimeDisplay;
export let repeatButton;


export let videoWrapper;
export let controlsOverlay;
export let lastAudienceBibleTextMessage = null;
export let lastAudienceSongTextMessage = null;
export let lastLowerThirdBibleTextMessage = null;
export let liveTextClearActive = false;
export let bibleShowNowModeActive = false;
export let songShowNowModeActive = false;
export let liveTextTitle = "";
export let bibleLowerThirdOutputActive = false;
export let activeLowerThirdContentType = null;
export let lowerThirdOutputUpdateToken = 0;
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






export let songDragSongId = "";

export let pidController;

export function nextLowerThirdOutputUpdateToken() {
  lowerThirdOutputUpdateToken += 1;
  return lowerThirdOutputUpdateToken;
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
  setScheduleState(patch, { notify: false });
  setPreviewState(patch);
  setPlaybackState(patch);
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
  if (Object.hasOwn(patch, "pidController")) pidController = patch.pidController;
  if (Object.hasOwn(patch, "latestOutputStatus")) latestOutputStatus = patch.latestOutputStatus;
  if (Object.hasOwn(patch, "lastAudienceBibleTextMessage")) lastAudienceBibleTextMessage = patch.lastAudienceBibleTextMessage;
  if (Object.hasOwn(patch, "lastAudienceSongTextMessage")) lastAudienceSongTextMessage = patch.lastAudienceSongTextMessage;
  if (Object.hasOwn(patch, "lowerThirdOutputUpdateToken")) lowerThirdOutputUpdateToken = patch.lowerThirdOutputUpdateToken;
  if (Object.hasOwn(patch, "lowerThirdPreferenceChromaKeyColor")) lowerThirdPreferenceChromaKeyColor = patch.lowerThirdPreferenceChromaKeyColor;
  if (Object.hasOwn(patch, "itc")) itc = patch.itc;
  if (Object.hasOwn(patch, "projectStageConfig")) projectStageConfig = patch.projectStageConfig;
  if (Object.hasOwn(patch, "appliedPresentationTheme")) appliedPresentationTheme = patch.appliedPresentationTheme;
  if (Object.hasOwn(patch, "projectThemeDefaults")) projectThemeDefaults = patch.projectThemeDefaults;
  if (Object.hasOwn(patch, "stageContentCache")) stageContentCache = patch.stageContentCache;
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
  if (Object.hasOwn(patch, "activeLowerThirdContentType")) {
    activeLowerThirdContentType = patch.activeLowerThirdContentType;
  }
  if (Object.hasOwn(patch, "bibleLowerThirdOutputActive")) {
    bibleLowerThirdOutputActive = patch.bibleLowerThirdOutputActive;
  }
  if (Object.hasOwn(patch, "songDragSongId")) songDragSongId = patch.songDragSongId;
  if (Object.hasOwn(patch, "songShowNowModeActive")) {
    songShowNowModeActive = patch.songShowNowModeActive;
  }
  if (notify && presentationKeys.some(key => Object.hasOwn(patch, key))) {
    notifyPresentationChanged();
  }
}
