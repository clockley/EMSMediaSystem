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

// Owner of the operator preview: the mirror/cue/audio elements, the loaded
// media path, cue volume, and the media-player input selection. Leaf module:
// it imports nothing so reading or updating preview state never starts the
// renderer.

export let video = null;
export let previewAudio = null;
/**
 * Dedicated <video> overlay used for scrubbing a cued video item without
 * disturbing the main #preview element. Hidden unless a video cue is loaded.
 */
export let previewCueVideo = null;
/**
 * Volume (0-1) for the actively-loaded cue. The slider writes here instead of
 * to `video.volume` so the live output is never touched. Null when no cue is
 * active.
 */
export let pendingCueVolume = null;
/** True only after the operator moves the cue volume slider or mute control. */
export let cueVolumeDirty = false;
export let mediaFile;
export let activeResolvedMediaFile = "";
export let activePreviewResolvedMediaFile = "";
export let audioOnlyFile = false;
export let targetTime = 0;
export let startTime = 0;

export const mediaPlayerInputState = {
  filePaths: [],
  urlInpt: null,
};

export const previewStateKeys = [
  "video", "previewAudio", "previewCueVideo", "pendingCueVolume", "cueVolumeDirty",
  "mediaFile", "activeResolvedMediaFile", "activePreviewResolvedMediaFile",
  "audioOnlyFile", "targetTime", "startTime",
];

export function setPreviewState(patch) {
  if (Object.hasOwn(patch, "video")) video = patch.video;
  if (Object.hasOwn(patch, "previewAudio")) previewAudio = patch.previewAudio;
  if (Object.hasOwn(patch, "previewCueVideo")) previewCueVideo = patch.previewCueVideo;
  if (Object.hasOwn(patch, "pendingCueVolume")) pendingCueVolume = patch.pendingCueVolume;
  if (Object.hasOwn(patch, "cueVolumeDirty")) cueVolumeDirty = patch.cueVolumeDirty;
  if (Object.hasOwn(patch, "mediaFile")) mediaFile = patch.mediaFile;
  if (Object.hasOwn(patch, "activeResolvedMediaFile")) activeResolvedMediaFile = patch.activeResolvedMediaFile;
  if (Object.hasOwn(patch, "activePreviewResolvedMediaFile")) activePreviewResolvedMediaFile = patch.activePreviewResolvedMediaFile;
  if (Object.hasOwn(patch, "audioOnlyFile")) audioOnlyFile = patch.audioOnlyFile;
  if (Object.hasOwn(patch, "targetTime")) targetTime = patch.targetTime;
  if (Object.hasOwn(patch, "startTime")) startTime = patch.startTime;
}

export function setMediaPlayerFilePaths(paths) {
  mediaPlayerInputState.filePaths = paths;
}

export function setMediaPlayerUrl(url) {
  mediaPlayerInputState.urlInpt = url;
}

export function clearMediaPlayerInput() {
  mediaPlayerInputState.filePaths = [];
  mediaPlayerInputState.urlInpt = null;
}
