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

import {
  enrichLowerThirdPresentationMessage,
  isBibleLowerThirdFeatureEnabled as isBuiltInBibleLowerThirdFeatureEnabled,
  selectedBiblePreviewOutputSize,
} from "../shared/app-bible-scripture-render.mjs";
import { pathToMediaUrl } from "../shared/app-media-utils.mjs";
import { STREAMPLAYER } from "../shared/operating-mode.mjs";
import { resolvedFontFamilyFields } from "../shared/theme-render-message.mjs";
import { resolveThemeForTarget } from "../shared/theme-resolver.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { liveThemeFields } from "./app-live-outputs-helpers.mjs";
import {
  bibleLowerThirdOutputActive, bibleShowNowModeActive, liveTextClearActive, songShowNowModeActive,
} from "./app-output-state.mjs";
import {
  activeLiveStream, activeMediaWindowContentType, isActiveMediaWindow, isPlaying, isQueuePlaying,
} from "./app-playback-state.mjs";
import { appliedPresentationTheme } from "./app-presentation-theme.mjs";
import { currentLiveQueueItem, isQueueItemBible, isQueueItemSong } from "./app-queue-items.mjs";
import { invoke } from "./app-renderer-bridge.mjs";

let bibleLowerThirdLiveCueKey = "";

function setBibleLowerThirdLiveCueKey(value) {
  bibleLowerThirdLiveCueKey = value;
}

let lowerThirdUiEnabled = true;

function isBibleLowerThirdFeatureEnabled() {
  return isBuiltInBibleLowerThirdFeatureEnabled() && lowerThirdUiEnabled;
}

async function discardUnclaimedLowerThirdWindow(windowId) {
  const expectedWindowId = Number(windowId);
  if (!Number.isInteger(expectedWindowId) || expectedWindowId <= 0) return false;
  // A superseding create/update resumes from the same main-process creation
  // promise. Give its continuation one task to claim the window before
  // deciding that the stale creator left an orphan behind.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (bibleLowerThirdOutputActive) return false;
  try {
    return await invoke("close-lower-third-window-now", { expectedWindowId });
  } catch (error) {
    console.error("Failed to discard an unclaimed lower-third window:", error);
    return false;
  }
}

let currentAlertsSnapshot = { alert: null, queue: [], nurseryAlerts: [] };

export function getCurrentAlertsSnapshot() {
  return currentAlertsSnapshot;
}

function nonTextPresentationObjects(objects) {
  return (Array.isArray(objects) ? objects : [])
    .filter((object) => object?.kind === "image" || object?.kind === "shape")
    .map((object) => ({ ...object }));
}

function clearTextFromPresentationMessage(message = {}) {
  const cleared = {
    ...message,
    blocks: [],
    text: "",
    bodyText: "",
    fullBodyText: "",
    referenceText: "",
    attributionText: "",
    copyrightText: "",
    lowerThirdSegments: [],
    lowerThirdSegmentIndex: 0,
    lowerThirdSegmentCount: 0,
  };
  const slideObjects = nonTextPresentationObjects(message.slideObjects);
  if (slideObjects.length > 0) {
    cleared.slideObjects = slideObjects;
  } else {
    delete cleared.slideObjects;
  }
  delete cleared.slideTextObjects;
  return cleared;
}

function shouldApplyLiveTextClearState(type, options = {}) {
  return (
    options.respectLiveTextClearState !== false &&
    liveTextClearActive &&
    (type === "bible" ||
      type === "song" ||
      type === "deck" ||
      type === "lower-third")
  );
}

function selectedDisplayValueFromSelect(id) {
  const select = document.getElementById(id);
  if (!select || select.value === "") return null;
  return select.value;
}

function hasAudienceOutputSelected() {
  const selectId = currentMode === STREAMPLAYER ? "dspSelctStreams" : "dspSelct";
  return selectedDisplayValueFromSelect(selectId) !== null;
}

function hasLowerThirdOutputSelected() {
  if (!isBibleLowerThirdFeatureEnabled()) return false;
  return selectedDisplayValueFromSelect("lowerThirdDspSelct") !== null;
}

function hasLiveAudienceTextPresentation(type) {
  if (activeMediaWindowContentType !== type) return false;
  if (isActiveMediaWindow()) return true;
  if (type === "bible") {
    return Boolean(
      bibleShowNowModeActive ||
        (isQueuePlaying && isQueueItemBible(currentLiveQueueItem())) ||
        (isPlaying && !activeLiveStream),
    );
  }
  if (type === "song") {
    return Boolean(
      songShowNowModeActive ||
        (isQueuePlaying && isQueueItemSong(currentLiveQueueItem())) ||
        (isPlaying && !activeLiveStream),
    );
  }
  return false;
}

function themedLowerThirdMessage(message, resolved) {
  if (!message) return null;
  const fields = liveThemeFields(resolved);
  const backdrop = resolved.backdrop?.background || {};
  // The Theme Manager exposes the lower-third canvas background as the chroma
  // color. Prefer it so themes saved before key.chromaColor was synchronized
  // also render with the color the operator selected.
  const chroma = resolved.canvas?.background?.color || resolved.key?.chromaColor || "#00ff00";
  return enrichLowerThirdPresentationMessage({
    ...message,
    ...fields,
    ...resolvedFontFamilyFields(message, resolved, { lowerThird: true }),
    // textFrame belongs to the audience canvas. The lower-third renderer has
    // its own centered plate geometry and must not inherit that absolute box.
    textBoxPosition: null,
    lowerThirdFontSize: resolved.typography?.fontSize,
    lowerThirdColor: resolved.typography?.color,
    lowerThirdBarBackgroundColor:
      resolved.backdrop?.enabled === false ? "transparent" : backdrop.color || "#101010",
    lowerThirdBarBackgroundPath:
      resolved.backdrop?.enabled === false ? "" : backdrop.assetUrl || backdrop.path || "",
    lowerThirdBackingPlateEnabled: resolved.backdrop?.enabled !== false,
    lowerThirdChromaKeyColor: chroma,
    backgroundColor: chroma,
    chromaKeyColor: chroma,
  }, pathToMediaUrl);
}

function themeLowerThirdMessageIfApplied(message, contentKind) {
  if (message?.resolvedTheme?.themeId) return message;
  if (!appliedPresentationTheme || !message) return message;
  const outputSize = selectedBiblePreviewOutputSize("lowerThirdDspSelct");
  const resolved = resolveThemeForTarget({
    theme: appliedPresentationTheme,
    contentKind,
    outputRole: "lowerThird",
    outputSize,
  });
  return themedLowerThirdMessage(message, resolved);
}

function setCurrentAlertsSnapshot(value) {
  currentAlertsSnapshot = value;
}

function setLowerThirdUiEnabled(value) {
  lowerThirdUiEnabled = value;
}

export {
  bibleLowerThirdLiveCueKey, clearTextFromPresentationMessage, currentAlertsSnapshot,
  discardUnclaimedLowerThirdWindow, hasAudienceOutputSelected, hasLiveAudienceTextPresentation,
  hasLowerThirdOutputSelected, isBibleLowerThirdFeatureEnabled, lowerThirdUiEnabled,
  selectedDisplayValueFromSelect, setBibleLowerThirdLiveCueKey, setCurrentAlertsSnapshot,
  setLowerThirdUiEnabled, shouldApplyLiveTextClearState, themeLowerThirdMessageIfApplied,
  themedLowerThirdMessage,
};
