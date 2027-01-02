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

// Owner of live playback state: live flags, the audience-window cache, clip
// epochs, slipstream and pending stop/start state. Leaf module. Presentation
// change notifications are raised by the caller's batch, not here.

export let liveAudio = null;

export let activeLiveStream = false;

export let presentationStartInProgress = false;

export let playbackStateSyncGeneration = 0;

export let isPlaying = false;

export let isQueuePlaying = false;

export let isActiveMediaWindowCache = false;

export let activeMediaWindowContentType = null;

export let playingMediaAudioOnly = false;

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

export let queueSlipstreamTransitionInProgress = false;

/**
 * When true, the next media-window-closed finishes a full-queue clear (snapshot already taken;
 * presentation was closed from the clear action).
 */
export let pendingQueueClearPostClose = false;

export let localTimeStampUpdateIsRunning = false;

export function isActiveMediaWindow() {
  return isActiveMediaWindowCache;
}

export function setPlaybackState(patch) {
  if (Object.hasOwn(patch, "liveAudio")) liveAudio = patch.liveAudio;
  if (Object.hasOwn(patch, "activeLiveStream")) activeLiveStream = patch.activeLiveStream;
  if (Object.hasOwn(patch, "presentationStartInProgress")) presentationStartInProgress = patch.presentationStartInProgress;
  if (Object.hasOwn(patch, "playbackStateSyncGeneration")) playbackStateSyncGeneration = patch.playbackStateSyncGeneration;
  if (Object.hasOwn(patch, "isPlaying")) isPlaying = patch.isPlaying;
  if (Object.hasOwn(patch, "isQueuePlaying")) isQueuePlaying = patch.isQueuePlaying;
  if (Object.hasOwn(patch, "isActiveMediaWindowCache")) isActiveMediaWindowCache = patch.isActiveMediaWindowCache;
  if (Object.hasOwn(patch, "activeMediaWindowContentType")) activeMediaWindowContentType = patch.activeMediaWindowContentType;
  if (Object.hasOwn(patch, "playingMediaAudioOnly")) playingMediaAudioOnly = patch.playingMediaAudioOnly;
  if (Object.hasOwn(patch, "mediaPlaybackEndedPending")) mediaPlaybackEndedPending = patch.mediaPlaybackEndedPending;
  if (Object.hasOwn(patch, "liveMediaWindowEpoch")) liveMediaWindowEpoch = patch.liveMediaWindowEpoch;
  if (Object.hasOwn(patch, "consumedMediaWindowEndEpoch")) consumedMediaWindowEndEpoch = patch.consumedMediaWindowEndEpoch;
  if (Object.hasOwn(patch, "userStopPresentationPending")) userStopPresentationPending = patch.userStopPresentationPending;
  if (Object.hasOwn(patch, "queueSlipstreamTransitionInProgress")) queueSlipstreamTransitionInProgress = patch.queueSlipstreamTransitionInProgress;
  if (Object.hasOwn(patch, "pendingQueueClearPostClose")) pendingQueueClearPostClose = patch.pendingQueueClearPostClose;
  if (Object.hasOwn(patch, "localTimeStampUpdateIsRunning")) localTimeStampUpdateIsRunning = patch.localTimeStampUpdateIsRunning;
}
