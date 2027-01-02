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

// Owner of operator chrome state: operating mode, stream volume, transport
// element refs, the PID controller and the song drag id. Leaf module.

export let currentMode = -1;
export let streamVolume = 1;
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
export let pidController;
export let songDragSongId = "";

export function setChromeState(patch) {
  if (Object.hasOwn(patch, "currentMode")) currentMode = patch.currentMode;
  if (Object.hasOwn(patch, "streamVolume")) streamVolume = patch.streamVolume;
  if (Object.hasOwn(patch, "img")) img = patch.img;
  if (Object.hasOwn(patch, "itc")) itc = patch.itc;
  if (Object.hasOwn(patch, "playPauseBtn")) playPauseBtn = patch.playPauseBtn;
  if (Object.hasOwn(patch, "playPauseIcon")) playPauseIcon = patch.playPauseIcon;
  if (Object.hasOwn(patch, "timeline")) timeline = patch.timeline;
  if (Object.hasOwn(patch, "currentTimeDisplay")) currentTimeDisplay = patch.currentTimeDisplay;
  if (Object.hasOwn(patch, "durationTimeDisplay")) durationTimeDisplay = patch.durationTimeDisplay;
  if (Object.hasOwn(patch, "repeatButton")) repeatButton = patch.repeatButton;
  if (Object.hasOwn(patch, "videoWrapper")) videoWrapper = patch.videoWrapper;
  if (Object.hasOwn(patch, "controlsOverlay")) controlsOverlay = patch.controlsOverlay;
  if (Object.hasOwn(patch, "pidController")) pidController = patch.pidController;
  if (Object.hasOwn(patch, "songDragSongId")) songDragSongId = patch.songDragSongId;
}
