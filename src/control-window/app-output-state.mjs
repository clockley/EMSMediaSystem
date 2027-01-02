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

// Owner of audience, lower-third and stage output state: the last messages sent
// to each output, show-now flags, stage caches and the project stage config.
// Leaf module. Presentation change notifications are raised by the caller.

export let stageContentCache = { current: "Waiting for live content", next: "", profile: "current-next" };
export let latestOutputStatus = null;
// null uses the machine default until a project or operator chooses a display.
// An empty string explicitly disables stage output.
export let projectStageConfig = { display: null, profile: "current-next" };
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
export let lowerThirdPreferenceChromaKeyColor = SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR;

export function nextLowerThirdOutputUpdateToken() {
  lowerThirdOutputUpdateToken += 1;
  return lowerThirdOutputUpdateToken;
}

export function setStageDisplay(display) {
  projectStageConfig.display = display || "";
}

export function setStageProfile(profile) {
  stageContentCache.profile = profile;
  projectStageConfig.profile = profile;
}

export function setOutputState(patch) {
  if (Object.hasOwn(patch, "stageContentCache")) stageContentCache = patch.stageContentCache;
  if (Object.hasOwn(patch, "latestOutputStatus")) latestOutputStatus = patch.latestOutputStatus;
  if (Object.hasOwn(patch, "projectStageConfig")) projectStageConfig = patch.projectStageConfig;
  if (Object.hasOwn(patch, "lastAudienceBibleTextMessage")) lastAudienceBibleTextMessage = patch.lastAudienceBibleTextMessage;
  if (Object.hasOwn(patch, "lastAudienceSongTextMessage")) lastAudienceSongTextMessage = patch.lastAudienceSongTextMessage;
  if (Object.hasOwn(patch, "lastLowerThirdBibleTextMessage")) lastLowerThirdBibleTextMessage = patch.lastLowerThirdBibleTextMessage;
  if (Object.hasOwn(patch, "liveTextClearActive")) liveTextClearActive = patch.liveTextClearActive;
  if (Object.hasOwn(patch, "bibleShowNowModeActive")) bibleShowNowModeActive = patch.bibleShowNowModeActive;
  if (Object.hasOwn(patch, "songShowNowModeActive")) songShowNowModeActive = patch.songShowNowModeActive;
  if (Object.hasOwn(patch, "liveTextTitle")) liveTextTitle = patch.liveTextTitle;
  if (Object.hasOwn(patch, "bibleLowerThirdOutputActive")) bibleLowerThirdOutputActive = patch.bibleLowerThirdOutputActive;
  if (Object.hasOwn(patch, "activeLowerThirdContentType")) activeLowerThirdContentType = patch.activeLowerThirdContentType;
  if (Object.hasOwn(patch, "lowerThirdOutputUpdateToken")) lowerThirdOutputUpdateToken = patch.lowerThirdOutputUpdateToken;
  if (Object.hasOwn(patch, "lowerThirdPreferenceChromaKeyColor")) lowerThirdPreferenceChromaKeyColor = patch.lowerThirdPreferenceChromaKeyColor;
}
