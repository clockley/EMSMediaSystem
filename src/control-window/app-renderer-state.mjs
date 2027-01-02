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

import { MEDIAPLAYER, STREAMPLAYER, TEXTPLAYER } from "../shared/operating-mode.mjs";
import { setOutputState } from "./app-output-state.mjs";
import { setPlaybackState } from "./app-playback-state.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";
import { setPreviewState } from "./app-preview-state.mjs";
import { setScheduleState } from "./app-schedule-state.mjs";

// The control window shares live ESM bindings. Keep this module independent of
// feature modules so reading or updating state never starts the renderer.

export { MEDIAPLAYER, STREAMPLAYER, TEXTPLAYER };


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






export let songDragSongId = "";

export let pidController;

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
  setOutputState(patch);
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
  if (Object.hasOwn(patch, "itc")) itc = patch.itc;
  if (Object.hasOwn(patch, "streamVolume")) streamVolume = patch.streamVolume;
  if (Object.hasOwn(patch, "networkPreviewCueHlsInstance")) networkPreviewCueHlsInstance = patch.networkPreviewCueHlsInstance;
  if (Object.hasOwn(patch, "networkPreviewCueDashPlayer")) networkPreviewCueDashPlayer = patch.networkPreviewCueDashPlayer;
  if (Object.hasOwn(patch, "networkPreviewCueDashManifestObjectUrl")) networkPreviewCueDashManifestObjectUrl = patch.networkPreviewCueDashManifestObjectUrl;
  if (Object.hasOwn(patch, "networkPreviewCueSource")) networkPreviewCueSource = patch.networkPreviewCueSource;
  if (Object.hasOwn(patch, "networkPreviewMirrorSource")) networkPreviewMirrorSource = patch.networkPreviewMirrorSource;
  if (Object.hasOwn(patch, "networkPreviewMirrorLiveEdge")) networkPreviewMirrorLiveEdge = patch.networkPreviewMirrorLiveEdge;
  if (Object.hasOwn(patch, "networkPreviewCueLiveEdge")) networkPreviewCueLiveEdge = patch.networkPreviewCueLiveEdge;
  if (Object.hasOwn(patch, "songDragSongId")) songDragSongId = patch.songDragSongId;
  if (notify && presentationKeys.some(key => Object.hasOwn(patch, key))) {
    notifyPresentationChanged();
  }
}
