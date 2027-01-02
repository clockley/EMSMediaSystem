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

import { escapeHtml, formatCueTime } from "../shared/app-media-utils.mjs";
import { queueTypeIconMarkup } from "../shared/app-ui-templates.mjs";
import {
  DEFAULT_SCHEDULE_GROUP_NAME, scheduleInsertionIndexAfterItem, scheduleSectionEndIndex,
  scheduleSectionIndexForInsertion, scheduleSectionIndexesForItems,
} from "../shared/schedule-item-availability.mjs";
import { scheduleItemHasNote, scheduleItemNoteText, scheduleNotePreview } from "../shared/schedule-item-notes.mjs";
import { bibleQueueItemDisplayNames } from "./app-bible-queue.mjs";
import { setChromeState } from "./app-chrome-state.mjs";
import { syncMediaLibraryOperationalMetadata } from "./app-media-library-workspace.mjs";
import { liveAudio } from "./app-playback-state.mjs";
import { slideTransitionBadgeMarkup } from "./app-presentation-theme.mjs";
import { video } from "./app-preview-state.mjs";
import { queueItemCanKeepOldMediaVersion } from "./app-project-media.mjs";
import {
  isQueueItemBible, isQueueItemSection, isQueueItemSong, isScheduleItemCurrentlyPlayable,
  isScheduleItemCurrentlyVisible, nextPlayableQueueIndexAfter, queueIndexInRange,
} from "./app-queue-items.mjs";
import {
  currentCueEditableQueueIndex, isPreparingSeparateCue, queueIndexIsLiveForDisplay,
  queueItemCueStartTime, queueItemSupportsCueStartTime,
  queueStartIndexForPresent,
} from "./app-queue-queries.mjs";
import { prewarmScheduleMediaPaths } from "./app-renderer-bridge.mjs";
import {
  bibleUiEnabled, currentQueueIndex, insertScheduleItems, liveAudioQueueIndex, mediaQueue,
  previewCueIndex, queueInsertionSelectionExplicit, selectedQueueAnchorIndex, setScheduleState,
} from "./app-schedule-state.mjs";

let refreshStageNotesForLiveItem, syncScheduleNoteEditor, trackScheduleOrder, updatePreviewCueUI,
  updatePreviewEmptyState;

export function configureScheduleView(actions) {
  ({
    refreshStageNotesForLiveItem, syncScheduleNoteEditor, trackScheduleOrder, updatePreviewCueUI,
    updatePreviewEmptyState,
  } = actions);
}

// Selected schedule rows. Owned here so every module can read it without importing the controller.
export const selectedQueueItems = new Set();

const recentlyAddedQueueItems = new Set();

let recentlyAddedQueueItemsTimer = null;

let queueDropIndicator = null;

export function getQueueDropIndicator() {
  return queueDropIndicator;
}

const DEFAULT_SCHEDULE_SECTION_NAME = DEFAULT_SCHEDULE_GROUP_NAME;

const SCHEDULE_NOTE_ICON =
  '<svg class="schedule-note-icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.25h9c.69 0 1.25.56 1.25 1.25v5.94c0 .33-.13.65-.37.88l-3.56 3.56c-.23.24-.55.37-.88.37H3.5c-.69 0-1.25-.56-1.25-1.25v-9.5c0-.69.56-1.25 1.25-1.25Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M9.25 13.6V10.5c0-.55.45-1 1-1h3.1M5 5.75h6M5 8.25h3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

const SCHEDULE_NOTE_ADD_ICON =
  '<svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.25h9c.69 0 1.25.56 1.25 1.25v5.94c0 .33-.13.65-.37.88l-3.56 3.56c-.23.24-.55.37-.88.37H3.5c-.69 0-1.25-.56-1.25-1.25v-9.5c0-.69.56-1.25 1.25-1.25Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 5v5M5.5 7.5h5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

const SCHEDULE_NOTE_STAGE_ICON =
  '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3.25h12v8H2zM5.5 14h5M8 11.25V14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>';

function scheduleNotePreviewMarkup(item, index) {
  const text = scheduleItemNoteText(item);
  if (!text) return "";
  const preview = scheduleNotePreview(text);
  const onStage = item.notesOnStage === true;
  const moreMarkup = preview.truncated && !preview.text.endsWith("…")
    ? '<span class="queue-item-note__more" aria-hidden="true">…</span>'
    : "";
  const stageMarkup = onStage
    ? `<span class="queue-item-note__stage" title="Also shown on the stage display">${SCHEDULE_NOTE_STAGE_ICON}<span class="visually-hidden">Shown on stage</span></span>`
    : "";
  return `<button type="button" class="queue-item-note${onStage ? " queue-item-note--stage" : ""}" draggable="false" data-queue-note-edit="${index}" title="${escapeHtml(text)}" aria-label="Edit note: ${escapeHtml(preview.text)}">${SCHEDULE_NOTE_ICON}<span class="queue-item-note__text">${escapeHtml(preview.text)}</span>${moreMarkup}${stageMarkup}</button>`;
}

function scheduleNoteAddButtonMarkup(item, index, name) {
  if (scheduleItemHasNote(item)) return "";
  return `<button type="button" class="queue-note-add-btn" draggable="false" data-queue-note-edit="${index}" title="Add note (N)" aria-label="Add note to ${escapeHtml(name || "item")}">${SCHEDULE_NOTE_ADD_ICON}</button>`;
}

function sectionChildShouldShowWhenCollapsed(index, item, selectedQueueIndex, separatePreviewCue) {
  return (
    queueIndexIsLiveForDisplay(index) ||
    (separatePreviewCue && index === previewCueIndex) ||
    (selectedQueueItems.size > 0
      ? selectedQueueItems.has(item)
      : index === selectedQueueIndex)
  );
}

// Track the markup used to create each row. Live progress and drag indicators
// can update the DOM independently between schedule renders.
const scheduleRowMarkup = new WeakMap();

function updateScheduleRows(container, rows) {
  if (!container.firstElementChild || !scheduleRowMarkup.has(container.firstElementChild)) {
    container.innerHTML = rows.join("");
    rows.forEach((html, i) => scheduleRowMarkup.set(container.children[i], html));
    return;
  }
  let row = container.firstElementChild;
  for (const html of rows) {
    if (!row) {
      container.insertAdjacentHTML("beforeend", html);
      scheduleRowMarkup.set(container.lastElementChild, html);
      continue;
    }
    const next = row.nextElementSibling;
    if (scheduleRowMarkup.get(row) !== html) {
      row.insertAdjacentHTML("beforebegin", html);
      scheduleRowMarkup.set(row.previousElementSibling, html);
      row.remove();
    }
    row = next;
  }
  while (row) {
    const next = row.nextElementSibling;
    row.remove();
    row = next;
  }
}

function renderQueue() {
  const listContainer = document.getElementById("mediaQueueList");
  if (!listContainer) return;
  trackScheduleOrder();
  // Lets the mobile remote publish promptly without importing this module.
  queueMicrotask(() => window.dispatchEvent(new Event("ems-schedule-rendered")));

  for (const item of selectedQueueItems) {
    if (!mediaQueue.includes(item)) selectedQueueItems.delete(item);
  }
  if (!queueIndexInRange(selectedQueueAnchorIndex)) {
    selectedQueueItems.clear();
    setScheduleState({ queueSelectionRangeAnchorIndex: -1 }, { notify: false });
  } else if (selectedQueueItems.size === 0) {
    selectedQueueItems.add(mediaQueue[selectedQueueAnchorIndex]);
  }

  const separatePreviewCue = isPreparingSeparateCue();
  const selectedQueueIndex = selectedQueueIndexForDisplay();
  const hasLiveItem =
    queueIndexInRange(currentQueueIndex) &&
    queueIndexIsLiveForDisplay(currentQueueIndex);
  const upNextIndex =
    separatePreviewCue && isScheduleItemCurrentlyPlayable(mediaQueue[previewCueIndex])
      ? previewCueIndex
      : hasLiveItem
        ? nextPlayableQueueIndexAfter(currentQueueIndex)
        : queueStartIndexForPresent();
  const visibleQueueItems = [];
  const sectionIndexes = scheduleSectionIndexesForItems(mediaQueue);
  const visibleSectionItemCounts = new Map();
  const visibleSectionNoteCounts = new Map();

  mediaQueue.forEach((item, index) => {
    if (!isScheduleItemCurrentlyVisible(item)) return;
    if (isQueueItemSection(item)) {
      visibleQueueItems.push({
        item,
        index,
        inSection: false,
        sectionIndex: -1,
        collapsedPreview: false,
      });
      return;
    }
    const sectionIndex = sectionIndexes[index];
    if (sectionIndex >= 0) {
      visibleSectionItemCounts.set(
        sectionIndex,
        (visibleSectionItemCounts.get(sectionIndex) || 0) + 1,
      );
      if (scheduleItemHasNote(item)) {
        visibleSectionNoteCounts.set(
          sectionIndex,
          (visibleSectionNoteCounts.get(sectionIndex) || 0) + 1,
        );
      }
    }
    const collapsedSectionIndex =
      sectionIndex >= 0 && mediaQueue[sectionIndex]?.collapsed === true
        ? sectionIndex
        : -1;
    const collapsedPreview =
      collapsedSectionIndex >= 0 &&
      sectionChildShouldShowWhenCollapsed(index, item, selectedQueueIndex, separatePreviewCue);
    if (collapsedSectionIndex >= 0 && !collapsedPreview) return;
    visibleQueueItems.push({
      item,
      index,
      inSection: sectionIndex >= 0,
      sectionIndex,
      collapsedPreview,
    });
  });

  if (visibleQueueItems.length === 0) {
    listContainer.innerHTML =
      '<div class="list-placeholder">' +
      '<span class="list-placeholder-title">No items scheduled</span>' +
      '<span class="list-placeholder-hint">Start with a file or workspace</span>' +
      '<div class="schedule-starters"><button type="button" data-start="headerAddMediaButton">Add Media</button>' +
      '<button type="button" data-start="openSongsWorkspaceBtn">Songs</button>' +
      (bibleUiEnabled ? '<button type="button" data-start="openBibleWorkspaceBtn">Scripture</button>' : "") +
      '<button type="button" data-start="openSlidesWorkspaceBtn">Slides</button>' +
      '<button type="button" data-start="menuOpenProject">Open Project…</button></div></div>';
  } else {
    // Queue order is the primary source of truth. Badges show live/cued
    // state, plus an optional start-offset label for non-zero cue starts.
    const rows = visibleQueueItems
      .map(({ item, index, inSection, sectionIndex, collapsedPreview }, visibleIndex) => {
        const cueStartTime = queueItemCueStartTime(item);
        const hasCueStart = cueStartTime > 0;

        const isLive = queueIndexIsLiveForDisplay(index);
        const isCued = separatePreviewCue && index === previewCueIndex;
        const isUpNext = !isLive && index === upNextIndex;
        const isSelected =
          selectedQueueItems.size > 0
            ? selectedQueueItems.has(item)
            : index === selectedQueueIndex;
        if (isQueueItemSection(item)) {
          const collapsed = item.collapsed === true;
          const childCount = visibleSectionItemCounts.get(index) || 0;
          const sectionName = item.name || DEFAULT_SCHEDULE_SECTION_NAME;
          const childLabel = childCount === 0
            ? "Empty group"
            : `${childCount} item${childCount === 1 ? "" : "s"}`;
          const hiddenNoteCount = collapsed ? visibleSectionNoteCounts.get(index) || 0 : 0;
          const hiddenNotesMarkup = hiddenNoteCount > 0
            ? `<span class="section-note-count" title="Items in this collapsed group have notes">${SCHEDULE_NOTE_ICON}${hiddenNoteCount} note${hiddenNoteCount === 1 ? "" : "s"}</span>`
            : "";
          const classes = [
            "queue-item",
            "queue-item--section",
            isSelected ? "is-selected" : "",
            collapsed ? "is-collapsed" : "",
            recentlyAddedQueueItems.has(item) ? "is-newly-added" : "",
          ].filter(Boolean).join(" ");
          return `<div class="${classes}" role="listitem" tabindex="0" data-queue-index="${index}" draggable="true" ${isSelected ? 'data-selected="true"' : ""}>
      <span class="section-drag-handle" title="Drag to move group" aria-label="Drag to move group">
        <svg width="12" height="18" viewBox="0 0 12 18" aria-hidden="true"><circle cx="3" cy="4" r="1" fill="currentColor"/><circle cx="9" cy="4" r="1" fill="currentColor"/><circle cx="3" cy="9" r="1" fill="currentColor"/><circle cx="9" cy="9" r="1" fill="currentColor"/><circle cx="3" cy="14" r="1" fill="currentColor"/><circle cx="9" cy="14" r="1" fill="currentColor"/></svg>
      </span>
      <button type="button" class="section-toggle-btn" draggable="false" data-queue-section-toggle="${index}" aria-label="${collapsed ? "Expand group" : "Collapse group"}" aria-expanded="${collapsed ? "false" : "true"}" ${childCount === 0 ? "disabled" : ""}>
        <svg class="section-toggle-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.75 6.25 3.25 3.5 3.25-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <span class="section-folder-icon" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16"><path d="M1.75 4.25c0-.83.67-1.5 1.5-1.5h3.1l1.4 1.5h5c.83 0 1.5.67 1.5 1.5v6.5c0 .55-.45 1-1 1h-10.5c-.55 0-1-.45-1-1v-8Z" fill="currentColor" opacity=".24"/><path d="M1.75 5.25h12.5v7c0 .55-.45 1-1 1h-10.5c-.55 0-1-.45-1-1v-7Z" fill="currentColor"/></svg>
      </span>
      <span class="item-text section-text">
        <span class="item-label" title="${escapeHtml(sectionName)}">${escapeHtml(sectionName)}</span>
        <span class="section-count">${childLabel}${hiddenNotesMarkup}</span>
        ${scheduleNotePreviewMarkup(item, index)}
      </span>
      <button type="button" class="section-menu-btn" draggable="false" data-queue-section-menu="${index}" title="Group options" aria-label="Options for ${escapeHtml(sectionName)}" aria-haspopup="menu">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.25" fill="currentColor"/><circle cx="8" cy="8" r="1.25" fill="currentColor"/><circle cx="13" cy="8" r="1.25" fill="currentColor"/></svg>
      </button>
    </div>`;
        }
        const autoAdvanceEnabled = item.autoAdvance !== false;
        const isLastSectionChild =
          inSection &&
          (visibleIndex === visibleQueueItems.length - 1 ||
            visibleQueueItems[visibleIndex + 1]?.sectionIndex !== sectionIndex);

        const classes = [
          "queue-item",
          inSection ? "queue-item--section-child" : "",
          isLastSectionChild ? "queue-item--section-child-last" : "",
          collapsedPreview ? "queue-item--collapsed-preview" : "",
          isSelected ? "is-selected" : "",
          recentlyAddedQueueItems.has(item) ? "is-newly-added" : "",
          isLive ? "is-live" : "",
          isCued ? "is-cued" : "",
          isUpNext ? "is-up-next" : "",
          item.pendingMediaUpdate?.status === "ready" ? "queue-item--pending-update" : "",
          scheduleItemHasNote(item) ? "has-note" : "",
        ].filter(Boolean).join(" ");
        const cueStartMarkup = hasCueStart
          ? `<span class="item-cue-start">Start @ ${formatCueTime(cueStartTime)}</span>`
          : "";
        const badges = [];
        if (isQueueItemBible(item) && (!bibleUiEnabled || item.unavailableTranslation)) {
          badges.push('<span class="state-badge state-badge--missing">' +
            (!bibleUiEnabled ? "Bible disabled" : "Translation unavailable") + '</span>');
        }
        if (isLive) {
          badges.push('<span class="state-badge state-badge--live">Live</span>');
        }
        if (isCued) {
          badges.push('<span class="state-badge state-badge--cued">Cued</span>');
        }
        if (isUpNext) {
          badges.push('<span class="state-badge state-badge--up-next">Up Next</span>');
        }
        if (item.itemTheme) {
          badges.push('<span class="state-badge" title="This item overrides the project theme">Theme override</span>');
        }
        const transitionBadge = slideTransitionBadgeMarkup(item);
        if (transitionBadge) {
          badges.push(transitionBadge);
        }
        if (item.missing && !isQueueItemSong(item)) {
          badges.push(
            '<span class="state-badge state-badge--missing" title="File could not be found">Missing</span>',
          );
        } else if (item.pendingMediaUpdate?.status === "stabilizing" && !isQueueItemSong(item)) {
          badges.push(
            '<span class="state-badge state-badge--changed" title="Source file is still being saved">Updating</span>',
          );
        } else if (item.pendingMediaUpdate?.status === "error" && !isQueueItemSong(item)) {
          badges.push(
            '<span class="state-badge state-badge--missing" title="EMS could not inspect the changed source file">Update Error</span>',
          );
        } else if (item.pendingMediaUpdate?.status === "ready" && !isQueueItemSong(item)) {
          badges.push(
            '<span class="state-badge state-badge--changed" title="Source file changed outside EMS">Updated</span>',
          );
        } else if (item.changedSinceSave && !isQueueItemSong(item)) {
          badges.push(
            '<span class="state-badge state-badge--changed" title="Source file changed since this project was last saved">Changed</span>',
          );
        }
        const statusMarkup =
          badges.length || hasCueStart
            ? `<span class="item-status-row">${badges.join("")}${cueStartMarkup}</span>`
            : "";
        const canKeepOldUpdate =
          item.pendingMediaUpdate?.status === "ready" &&
          queueItemCanKeepOldMediaVersion(item);
        const updateActionMarkup =
          item.pendingMediaUpdate?.status === "ready"
            ? `<span class="item-update-actions">${canKeepOldUpdate ? `<button type="button" class="row-media-update-btn" data-queue-keep-update="${index}" title="Keep using the staged old version and clear this update notice" aria-label="Keep old media file">Keep</button>` : ""}<button type="button" class="row-media-update-btn" data-queue-reload-update="${index}" title="Reload this schedule item from the changed source file" aria-label="Reload media file">Reload</button></span>`
            : "";
        const secondaryMarkup =
          statusMarkup || updateActionMarkup
            ? `<span class="item-secondary-row">${statusMarkup}${updateActionMarkup}</span>`
            : "";
        const autoStartBadgeMarkup = autoAdvanceEnabled
          ? '<span class="queue-auto-start-badge" title="Starts when the previous item finishes">Auto</span>'
          : "";
        const liveProgressMarkup = isLive
          ? '<span class="queue-live-progress" aria-hidden="true"><span class="queue-live-progress__fill"></span></span>'
          : "";
        const liveRemainingMarkup = isLive
          ? '<span class="queue-live-remaining" aria-label="Live item remaining"></span>'
          : "";
        const { label, title } = isQueueItemBible(item)
          ? bibleQueueItemDisplayNames(item)
          : { label: item.name, title: item.name };
        return `<div class="${classes}" role="listitem" tabindex="0" data-queue-index="${index}" draggable="true" ${isSelected ? 'data-selected="true"' : ""} ${isLive ? 'data-live="true"' : ""} ${isCued ? 'data-cued="true"' : ""}>
      <span class="item-icon">${queueTypeIconMarkup(item)}</span>
      <span class="item-text">
        <span class="item-label" title="${escapeHtml(title)}">${escapeHtml(label)}</span>
        ${secondaryMarkup}
        ${scheduleNotePreviewMarkup(item, index)}
      </span>
      <span class="queue-item-trailing-actions">
      ${liveRemainingMarkup}
      ${autoStartBadgeMarkup}
      ${scheduleNoteAddButtonMarkup(item, index, title)}
      ${inSection ? `<button type="button" class="queue-ungroup-btn" draggable="false" data-queue-ungroup="${index}" title="Move out of group" aria-label="Move out of group"><svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.25 3.25 2.5 7l3.75 3.75M3 7h6.25a3.25 3.25 0 0 1 3.25 3.25v2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` : ""}
      <button type="button" class="remove-btn" draggable="false" data-queue-remove="${index}" title="Remove from schedule" aria-label="Remove from schedule">✕</button>
      </span>
      ${liveProgressMarkup}
    </div>`;
      });
    const focused = document.activeElement?.matches?.("[data-queue-index]") ? document.activeElement : null;
    updateScheduleRows(listContainer, rows);
    if (focused && !focused.isConnected) {
      listContainer.querySelector('[data-queue-index="' + focused.dataset.queueIndex + '"]')?.focus({ preventScroll: true });
    }
  }
  updateClearQueueButtonState();
  updateQueueStartControls();
  updateScheduleLiveProgress();
  updatePreviewCueUI();
  syncMediaLibraryOperationalMetadata();
  if (hasLiveItem) {
    // A schedule edit can change the next cue or its group notes without
    // changing the slide currently on the audience output.
    void refreshStageNotesForLiveItem().catch((error) =>
      console.error("Failed to refresh stage content after schedule edit:", error),
    );
  }
}

function liveProgressMediaElement() {
  if (
    liveAudioQueueIndex === currentQueueIndex &&
    liveAudio?.src &&
    liveAudio.src !== ""
  ) {
    return liveAudio;
  }
  return video;
}

function compactRundownTime(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(safe / 60);
  return `${String(minutes).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`;
}

function updateScheduleLiveProgress() {
  const row = document.querySelector('.queue-item[data-live="true"]');
  if (!row) return;
  const index = Number.parseInt(row.dataset.queueIndex || "", 10);
  const item = queueIndexInRange(index) ? mediaQueue[index] : null;
  const mediaEl = liveProgressMediaElement();
  const mediaDuration = Number(mediaEl?.duration);
  const duration = Number.isFinite(mediaDuration) && mediaDuration > 0
    ? mediaDuration
    : Number.isFinite(item?.duration) && item.duration > 0
      ? item.duration
      : 0;
  const mediaCurrent = Number(mediaEl?.currentTime);
  const current = Number.isFinite(mediaCurrent) && mediaCurrent >= 0 ? mediaCurrent : 0;
  const progress = duration > 0
    ? Math.max(0, Math.min(100, (current / duration) * 100))
    : 0;
  row.style.setProperty("--live-progress", `${progress.toFixed(2)}%`);
  const remaining = row.querySelector(".queue-live-remaining");
  if (remaining) {
    remaining.textContent = duration > 0
      ? `−${compactRundownTime(duration - current)}`
      : "Live";
  }
}

function updateQueueStartControls() {
  const controls = document.getElementById("queueStartControls");
  if (!controls) return;
  const index = selectedQueueIndexForDisplay();
  const item = queueIndexInRange(index) ? mediaQueue[index] : null;
  const hasPlayableSelection =
    Boolean(item) && !isQueueItemSection(item) && isScheduleItemCurrentlyPlayable(item);
  // Notes are edited one item at a time; any visible cue or group qualifies,
  // including items that cannot currently play (e.g. missing media).
  const noteTarget =
    item && selectedQueueItems.size <= 1 && isScheduleItemCurrentlyVisible(item)
      ? item
      : null;
  controls.hidden = !hasPlayableSelection && !noteTarget;
  controls.dataset.queueIndex = hasPlayableSelection ? String(index) : "";
  const startGroup = document.getElementById("queueStartModeGroup");
  if (startGroup) startGroup.hidden = !hasPlayableSelection;
  controls.querySelectorAll("[data-queue-start-mode]").forEach((button) => {
    const mode = button.getAttribute("data-queue-start-mode");
    const active =
      hasPlayableSelection &&
      (mode === "auto") === (mediaQueue[index].autoAdvance !== false);
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
    button.disabled = !hasPlayableSelection;
  });
  const timeControls = document.getElementById("startTimeControls");
  if (timeControls) {
    timeControls.hidden = !hasPlayableSelection || !queueItemSupportsCueStartTime(item);
    const seconds = document.getElementById("startSeconds");
    if (seconds.dataset.index !== String(index)) seconds.value = "";
    seconds.dataset.index = String(index);
    seconds.placeholder = index === currentCueEditableQueueIndex() ? "Playhead" : "Seconds";
  }
  syncScheduleNoteEditor(noteTarget);
}

function fallbackSelectedQueueIndex() {
  const separatePreviewCue = isPreparingSeparateCue();
  if (separatePreviewCue && queueIndexInRange(previewCueIndex)) {
    return previewCueIndex;
  }
  if (queueIndexInRange(currentQueueIndex)) {
    return currentQueueIndex;
  }
  return -1;
}

function selectedQueueIndexForDisplay() {
  return queueIndexInRange(selectedQueueAnchorIndex)
    ? selectedQueueAnchorIndex
    : fallbackSelectedQueueIndex();
}

function selectedQueueIndexForInsertion() {
  if (!queueInsertionSelectionExplicit) return -1;
  const selectedIndexes = mediaQueue
    .map((item, index) => (selectedQueueItems.has(item) ? index : -1))
    .filter((index) => index >= 0);
  if (selectedIndexes.length > 0) return Math.max(...selectedIndexes);
  return queueIndexInRange(selectedQueueAnchorIndex) ? selectedQueueAnchorIndex : -1;
}

function queueInsertionIndexAfterSelection(selectedIndex = selectedQueueIndexForInsertion()) {
  return selectedIndex >= 0
    ? scheduleInsertionIndexAfterItem(mediaQueue, selectedIndex)
    : mediaQueue.length;
}

function captureQueueInsertionPoint(insertIndex, options = {}) {
  const safeInsertIndex = Math.max(
    0,
    Math.min(Number.isInteger(insertIndex) ? insertIndex : mediaQueue.length, mediaQueue.length),
  );
  return Object.freeze({
    queue: mediaQueue,
    before: safeInsertIndex < mediaQueue.length ? mediaQueue[safeInsertIndex] : null,
    after: safeInsertIndex > 0 ? mediaQueue[safeInsertIndex - 1] : null,
    atStart: safeInsertIndex === 0,
    preference: options.preference === "after" ? "after" : "before",
  });
}

function captureQueueInsertionPointAfterSelection() {
  const selectedIndex = selectedQueueIndexForInsertion();
  // With no explicit selection, append even if other additions finish first.
  if (selectedIndex < 0) return Object.freeze({ queue: mediaQueue });
  return captureQueueInsertionPoint(queueInsertionIndexAfterSelection(selectedIndex), {
    preference: "after",
  });
}

function resolveQueueInsertionPoint(point) {
  if (!point || typeof point !== "object") return mediaQueue.length;
  const beforeIndex = point.before ? mediaQueue.indexOf(point.before) : -1;
  const afterIndex = point.after ? mediaQueue.indexOf(point.after) : -1;
  if (beforeIndex >= 0 && afterIndex >= 0 && beforeIndex === afterIndex + 1) {
    return beforeIndex;
  }
  if (point.preference === "after" && afterIndex >= 0) return afterIndex + 1;
  if (beforeIndex >= 0) return beforeIndex;
  if (afterIndex >= 0) return afterIndex + 1;
  return point.atStart ? 0 : mediaQueue.length;
}

function revealNewQueueEntries(entries) {
  const addedEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (!addedEntries.length) return;
  // Loading the first preview narrows the selection. Keep the whole batch visible.
  const groupId = addedEntries[0].groupId;
  if (groupId) {
    const group = mediaQueue.find(item => isQueueItemSection(item) && item.id === groupId);
    if (group?.collapsed) group.collapsed = false;
  }
  selectedQueueItems.clear();
  recentlyAddedQueueItems.clear();
  addedEntries.forEach((item) => {
    selectedQueueItems.add(item);
    recentlyAddedQueueItems.add(item);
  });
  setScheduleState({ selectedQueueAnchorIndex: mediaQueue.indexOf(addedEntries[addedEntries.length - 1]) }, { notify: false });
  setScheduleState({ queueSelectionRangeAnchorIndex: mediaQueue.indexOf(addedEntries[0]) }, { notify: false });
  setScheduleState({ queueInsertionSelectionExplicit: true }, { notify: false });

  if (recentlyAddedQueueItemsTimer !== null) {
    window.clearTimeout(recentlyAddedQueueItemsTimer);
  }
  requestAnimationFrame(() => {
    const firstIndex = mediaQueue.indexOf(addedEntries[0]);
    document
      .querySelector(`.queue-item[data-queue-index="${firstIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  });
  recentlyAddedQueueItemsTimer = window.setTimeout(() => {
    recentlyAddedQueueItems.clear();
    document.querySelectorAll(".queue-item.is-newly-added").forEach((row) => {
      row.classList.remove("is-newly-added");
    });
    recentlyAddedQueueItemsTimer = null;
  }, 1800);
}

function updateQueueSelectionVisual() {
  window.dispatchEvent(new Event("ems-schedule-selection-changed"));
  updatePreviewCueUI();
  const selectedIndex = selectedQueueIndexForDisplay();
  document.querySelectorAll(".queue-item[data-queue-index]").forEach((row) => {
    const index = Number.parseInt(row.getAttribute("data-queue-index"), 10);
    const isSelected =
      Number.isFinite(index) &&
      (selectedQueueItems.size > 0
        ? selectedQueueItems.has(mediaQueue[index])
        : index === selectedIndex);
    row.classList.toggle("is-selected", isSelected);
    if (isSelected) {
      row.dataset.selected = "true";
    } else {
      delete row.dataset.selected;
    }
  });
  updateQueueStartControls();
}

function ensureQueueDropIndicator(list) {
  if (!queueDropIndicator) {
    queueDropIndicator = document.createElement("div");
    queueDropIndicator.className = "queue-drop-indicator";
    queueDropIndicator.hidden = true;
    queueDropIndicator.setAttribute("aria-hidden", "true");
  }
  if (queueDropIndicator.parentNode !== list) {
    list.appendChild(queueDropIndicator);
  }
  return queueDropIndicator;
}

function updateQueueDropIndicator(list, placementOrIndex, options = {}) {
  const indicator = ensureQueueDropIndicator(list);
  const insertIndex = Number.isInteger(placementOrIndex)
    ? placementOrIndex
    : placementOrIndex?.insertIndex;
  const safeInsertIndex = Number.isInteger(insertIndex)
    ? Math.max(0, Math.min(insertIndex, mediaQueue.length))
    : mediaQueue.length;
  const sectionIndex = Number.isInteger(placementOrIndex?.sectionIndex)
    ? placementOrIndex.sectionIndex
    : scheduleSectionIndexForInsertion(mediaQueue, safeInsertIndex);
  const placementKind = placementOrIndex?.kind || "";
  const verb = options.verb === "Move" ? "Move" : "Add";
  const rows = [...list.querySelectorAll(".queue-item[data-queue-index]")];
  const beforeItem = safeInsertIndex < mediaQueue.length ? mediaQueue[safeInsertIndex] : null;
  const section = sectionIndex >= 0 ? mediaQueue[sectionIndex] : null;
  const sectionName = section?.name || DEFAULT_SCHEDULE_SECTION_NAME;
  if (placementKind === "before-section" && section) {
    indicator.dataset.label = `${verb} before “${sectionName}”`;
  } else if (placementKind === "after-section" && section) {
    indicator.dataset.label = `${verb} after “${sectionName}”`;
  } else if (
    section &&
    scheduleSectionEndIndex(mediaQueue, sectionIndex) === safeInsertIndex
  ) {
    indicator.dataset.label = `${verb} to end of “${sectionName}”`;
  } else if (beforeItem?.name) {
    indicator.dataset.label = `${verb} before “${beforeItem.name}”`;
  } else {
    indicator.dataset.label = `${verb} to end of Schedule`;
  }
  list.querySelectorAll(".queue-item--section.is-drop-target").forEach((sectionRow) => {
    sectionRow.classList.remove("is-drop-target");
  });
  if (sectionIndex >= 0) {
    list
      .querySelector(`.queue-item--section[data-queue-index="${sectionIndex}"]`)
      ?.classList.add("is-drop-target");
  }
  if (rows.length === 0) {
    indicator.style.top = "0px";
  } else {
    const nextRow = rows.find((row) => {
      const rowIndex = Number.parseInt(row.getAttribute("data-queue-index"), 10);
      return Number.isInteger(rowIndex) && rowIndex >= safeInsertIndex;
    });
    if (!nextRow) {
      const lastRow = rows[rows.length - 1];
      indicator.style.top = `${lastRow.offsetTop + lastRow.offsetHeight}px`;
    } else {
      indicator.style.top = `${nextRow.offsetTop}px`;
    }
  }
  indicator.hidden = false;
}

function updateClearQueueButtonState() {
  const btn = document.getElementById("clearQueueBtn");
  if (btn) {
    const empty = mediaQueue.length === 0;
    // Per HIG: don't draw attention to actions that have no effect.
    // Hide the Clear button entirely when there is nothing to clear,
    // rather than leaving a disabled control next to the empty header.
    btn.hidden = empty;
    btn.disabled = empty;
    btn.setAttribute("aria-disabled", empty ? "true" : "false");
  }
  updatePreviewEmptyState();
}

function updateQueueItemCueStartDisplay(index) {
  const item = mediaQueue[index];
  const row = document.querySelector(`.queue-item[data-queue-index="${index}"]`);
  const itemText = row?.querySelector(".item-text");
  if (!item || !row || !itemText) return false;

  const cueStartTime = queueItemCueStartTime(item);
  let statusRow = row.querySelector(".item-status-row");
  let cueStartEl = row.querySelector(".item-cue-start");

  if (cueStartTime > 0) {
    if (!statusRow) {
      statusRow = document.createElement("span");
      statusRow.className = "item-status-row";
      itemText.appendChild(statusRow);
    }
    if (!cueStartEl) {
      cueStartEl = document.createElement("span");
      cueStartEl.className = "item-cue-start";
      statusRow.appendChild(cueStartEl);
    }
    cueStartEl.textContent = `Start @ ${formatCueTime(cueStartTime)}`;
  } else if (cueStartEl) {
    cueStartEl.remove();
    if (statusRow && !statusRow.querySelector(".state-badge, .item-cue-start")) {
      statusRow.remove();
    }
  }

  return true;
}

function setSelectedQueueAnchor(index, options = {}) {
  const nextIndex = queueIndexInRange(index) ? index : -1;
  const explicit = options.explicit === true
    ? nextIndex >= 0
    : options.explicit !== false && nextIndex === selectedQueueAnchorIndex && queueInsertionSelectionExplicit;
  setScheduleState({
    selectedQueueAnchorIndex: nextIndex,
    queueSelectionRangeAnchorIndex: nextIndex,
    queueInsertionSelectionExplicit: explicit,
  }, { notify: false });
  selectedQueueItems.clear();
  if (selectedQueueAnchorIndex >= 0) {
    selectedQueueItems.add(mediaQueue[selectedQueueAnchorIndex]);
  }
}

function insertQueueEntriesAfterSelection(entries, insertionPoint = null) {
  // Reordering keeps the queue object. Clear, Undo Clear and project loads replace it.
  if (insertionPoint && insertionPoint.queue !== mediaQueue) return -1;
  const nextEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (!nextEntries.length) return -1;
  const requestedIndex = insertionPoint
    ? resolveQueueInsertionPoint(insertionPoint)
    : queueInsertionIndexAfterSelection();
  const insertIndex = Math.max(
    0,
    Math.min(requestedIndex, mediaQueue.length),
  );
  const sectionIndex = scheduleSectionIndexForInsertion(mediaQueue, insertIndex);
  const destinationGroupId = sectionIndex >= 0
    ? mediaQueue[sectionIndex]?.id || null
    : null;
  for (const entry of nextEntries) {
    if (entry?.type !== "section") entry.groupId = destinationGroupId;
  }
  insertScheduleItems(insertIndex, nextEntries);
  revealNewQueueEntries(nextEntries);
  void prewarmScheduleMediaPaths(nextEntries);
  return insertIndex;
}

function hideQueueDropIndicator() {
  if (getQueueDropIndicator()) getQueueDropIndicator().hidden = true;
  document.querySelectorAll(".queue-item--section.is-drop-target").forEach((row) => {
    row.classList.remove("is-drop-target");
  });
}

function clearSongDragVisualState() {
  setChromeState({ songDragSongId: "" });
  hideQueueDropIndicator();
  document.querySelectorAll(".songs-list-item--dragging").forEach((el) => {
    el.classList.remove("songs-list-item--dragging");
  });
  document.querySelectorAll(".songs-folder-item--drag-over").forEach((el) => {
    el.classList.remove("songs-folder-item--drag-over");
  });
}

function dataTransferHasType(dataTransfer, mimeType) {
  return Boolean(
    dataTransfer?.types &&
      Array.from(dataTransfer.types).includes(mimeType),
  );
}

function updateQueueFileLabel(name) {
  const fileNameSpan = document.querySelector(
    ".file-input-label:not(.bible-background-picker) span",
  );
  if (fileNameSpan) {
    fileNameSpan.textContent = name;
    fileNameSpan.title = name;
  }
}

export {
  DEFAULT_SCHEDULE_SECTION_NAME, captureQueueInsertionPoint, captureQueueInsertionPointAfterSelection,
  clearSongDragVisualState, dataTransferHasType, hideQueueDropIndicator,
  insertQueueEntriesAfterSelection, renderQueue,
  resolveQueueInsertionPoint, revealNewQueueEntries, selectedQueueIndexForDisplay,
  setSelectedQueueAnchor, updateQueueDropIndicator, updateQueueFileLabel,
  updateQueueItemCueStartDisplay, updateQueueSelectionVisual, updateQueueStartControls,
  updateScheduleLiveProgress,
};
