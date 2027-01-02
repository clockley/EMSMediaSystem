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

import { NAVIGATION_STATES } from "../shared/global-navigation-state.mjs";
import { navigationState } from "./app-navigation-state.mjs";
import { isQueueItemBible, isQueueItemDeck, isQueueItemSong } from "./app-queue-items.mjs";
import { bibleUiEnabled } from "./app-schedule-state.mjs";

function normalizedCueMatchText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function selectNavigationForQueueItem(item) {
  if (isQueueItemBible(item)) {
    if (!bibleUiEnabled) {
      navigationState.transition(NAVIGATION_STATES.MEDIA);
      return;
    }
    navigationState.transition(NAVIGATION_STATES.BIBLE);
  } else if (isQueueItemDeck(item)) {
    navigationState.transition(NAVIGATION_STATES.SLIDES);
  } else if (isQueueItemSong(item)) {
    navigationState.transition(NAVIGATION_STATES.SONGS);
  } else {
    // PowerPoint remains externally-authored presentation media. It uses its
    // contextual PPT/PPTX viewer inside Media, not the native Slides editor.
    navigationState.transition(NAVIGATION_STATES.MEDIA);
  }
}

function markAudiencePreviewTextSelection(element, cueText) {
  if (!element) return;
  element.querySelectorAll("mark.operator-lower-third-selection").forEach((mark) => {
    mark.replaceWith(document.createTextNode(mark.textContent || ""));
  });
  element.normalize();
  const source = element.textContent || "";
  const cue = normalizedCueMatchText(cueText);
  if (!cue || element.childNodes.length !== 1 || element.firstChild?.nodeType !== Node.TEXT_NODE) return;
  const normalizedSource = normalizedCueMatchText(source);
  const normalizedIndex = normalizedSource.toLocaleLowerCase().indexOf(cue.toLocaleLowerCase());
  if (normalizedIndex < 0) return;

  // Scripture preview text is normalized before rendering, so normalized and
  // source offsets normally match. Walk the source to tolerate repeated spaces.
  let sourceStart = 0;
  let normalizedOffset = 0;
  while (sourceStart < source.length && normalizedOffset < normalizedIndex) {
    if (/\s/.test(source[sourceStart])) {
      while (sourceStart + 1 < source.length && /\s/.test(source[sourceStart + 1])) sourceStart += 1;
    }
    sourceStart += 1;
    normalizedOffset += 1;
  }
  let sourceEnd = sourceStart;
  let cueOffset = 0;
  while (sourceEnd < source.length && cueOffset < cue.length) {
    if (/\s/.test(source[sourceEnd])) {
      while (sourceEnd + 1 < source.length && /\s/.test(source[sourceEnd + 1])) sourceEnd += 1;
    }
    sourceEnd += 1;
    cueOffset += 1;
  }
  const before = document.createTextNode(source.slice(0, sourceStart));
  const mark = document.createElement("mark");
  mark.className = "operator-lower-third-selection";
  mark.textContent = source.slice(sourceStart, sourceEnd);
  const after = document.createTextNode(source.slice(sourceEnd));
  element.replaceChildren(before, mark, after);
}

function markSongAudiencePreviewSelection(cue, cueOccurrence = 0) {
  const preview = document.getElementById("songsPreviewSlide");
  if (!preview) return;
  const lines = [...preview.querySelectorAll(".song-preview-block:not(.song-preview-block--spacer)")];
  lines.forEach((line) => line.classList.remove("operator-lower-third-selection"));
  preview.querySelectorAll("mark.operator-lower-third-selection").forEach((mark) => {
    mark.replaceWith(...mark.childNodes);
  });
  lines.forEach((line) => line.normalize());
  const cueBlockIds = new Set(
    (Array.isArray(cue?.blockIds) ? cue.blockIds : []).filter(
      (blockId) => typeof blockId === "string" && blockId.length > 0,
    ),
  );
  if (cueBlockIds.size > 0) {
    const matchingLines = lines.filter((line) => cueBlockIds.has(line.dataset.songBlockId || ""));
    if (matchingLines.length > 0) {
      matchingLines.forEach((line) => line.classList.add("operator-lower-third-selection"));
      return;
    }
  }

  // Compatibility fallback for legacy/imported slides whose rendered blocks
  // do not carry stable AST block IDs.
  const cueText = typeof cue === "string" ? cue : cue?.text;
  const normalizedCue = normalizedCueMatchText(cueText).toLocaleLowerCase();
  if (!normalizedCue || !lines.length) return;

  let combined = "";
  const characterLocations = [];
  const appendSpace = () => {
    if (!combined || combined.endsWith(" ")) return;
    combined += " ";
    characterLocations.push(null);
  };
  lines.forEach((line, lineIndex) => {
    if (lineIndex > 0) appendSpace();
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const text = node.textContent || "";
      for (let offset = 0; offset < text.length; offset += 1) {
        const character = text[offset];
        if (/\s/.test(character)) {
          appendSpace();
        } else {
          combined += character.toLocaleLowerCase();
          characterLocations.push({ node, start: offset, end: offset + 1 });
        }
      }
      node = walker.nextNode();
    }
  });
  const requestedOccurrence = Math.max(
    0,
    Number.isFinite(cueOccurrence) ? Math.trunc(cueOccurrence) : 0,
  );
  let matchStart = -1;
  let searchFrom = 0;
  for (let occurrence = 0; occurrence <= requestedOccurrence; occurrence += 1) {
    matchStart = combined.indexOf(normalizedCue, searchFrom);
    if (matchStart < 0) break;
    searchFrom = matchStart + Math.max(1, normalizedCue.length);
  }
  // The audience slide may contain fewer copies than the whole lower-third
  // section. In that case prefer its last visible copy instead of leaving a
  // stale highlight behind.
  if (matchStart < 0 && requestedOccurrence > 0) {
    matchStart = combined.lastIndexOf(normalizedCue);
  }
  if (matchStart < 0) return;
  const matchEnd = matchStart + normalizedCue.length;

  const rangesByNode = new Map();
  characterLocations.slice(matchStart, matchEnd).forEach((location) => {
    if (!location) return;
    const range = rangesByNode.get(location.node) || {
      start: location.start,
      end: location.end,
    };
    range.start = Math.min(range.start, location.start);
    range.end = Math.max(range.end, location.end);
    rangesByNode.set(location.node, range);
  });
  [...rangesByNode.entries()].reverse().forEach(([node, offsets]) => {
    if (!node.isConnected || offsets.end <= offsets.start) return;
    const range = document.createRange();
    range.setStart(node, offsets.start);
    range.setEnd(node, offsets.end);
    const mark = document.createElement("mark");
    mark.className = "operator-lower-third-selection";
    range.surroundContents(mark);
  });
}

function getConfidenceMonitorElement() {
  return document.getElementById("confidenceMonitorPreview");
}

export {
  getConfidenceMonitorElement,
  markAudiencePreviewTextSelection, markSongAudiencePreviewSelection, normalizedCueMatchText,
  selectNavigationForQueueItem,
};
