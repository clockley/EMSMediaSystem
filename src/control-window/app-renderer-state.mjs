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
import { setChromeState } from "./app-chrome-state.mjs";
import { setNetworkPreviewState } from "./app-network-preview-state.mjs";
import { setOutputState } from "./app-output-state.mjs";
import { setPlaybackState } from "./app-playback-state.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";
import { setPreviewState } from "./app-preview-state.mjs";
import { setScheduleState } from "./app-schedule-state.mjs";

// The control window shares live ESM bindings. Keep this module independent of
// feature modules so reading or updating state never starts the renderer.

export { MEDIAPLAYER, STREAMPLAYER, TEXTPLAYER };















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
  setChromeState(patch);
  setNetworkPreviewState(patch);
  if (notify && presentationKeys.some(key => Object.hasOwn(patch, key))) {
    notifyPresentationChanged();
  }
}
