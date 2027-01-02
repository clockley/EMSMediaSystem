/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Schedule queue rendering, selection, drag/drop, and insertion/removal.
 */

import { restoreCountdownForLiveMedia } from "../shared/app-countdown.mjs";
import { createQueueEntry, escapeHtml, formatCueTime } from "../shared/app-media-utils.mjs";
import { invalidateQueueUndoToastAfterMutation, showGnomeToast } from "../shared/app-toasts.mjs";
import { queueTypeIconMarkup } from "../shared/app-ui-templates.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { generateProjectGuid } from "../shared/project-guid.mjs";
import {
  DEFAULT_SCHEDULE_GROUP_NAME, reorderScheduleItemsAtInsertion, scheduleDropPlacementForTarget,
  scheduleGroupIdForItem, scheduleInsertionIndexAfterItem, scheduleSectionBlockDropPlacement,
  scheduleSectionEndIndex, scheduleSectionIndexesForItems, scheduleSectionIndexForInsertion,
  synchronizeScheduleGroupMembership, ungroupScheduleSectionMembers,
} from "../shared/schedule-item-availability.mjs";
import {
  SCHEDULE_NOTE_MAX_LENGTH, scheduleItemHasNote, scheduleItemNoteText, scheduleNotePreview,
} from "../shared/schedule-item-notes.mjs";
import {
  BIBLE_VERSE_DRAG_MIME, bibleQueueItemDisplayNames, bibleVerseDragPayload,
  bibleVerseDragPayloadFromDataTransfer, clearBibleVerseDragVisualState,
  hideScheduleBibleContextMenu, queueEntriesForBibleVerseDragPayload,
  showScheduleBibleContextMenu,
} from "./app-bible-workspace.mjs";
import { refreshStageNotesForLiveItem } from "./app-live-outputs.mjs";
import { releaseOutputHoldsAndGoLiveQueueIndex } from "./app-logo-hold.mjs";
import {
  mediaLibraryDragIsActive, mediaLibraryItemIdFromDataTransfer, recordScheduledMediaPaths,
  resolveMediaLibraryDragItem, syncMediaLibraryOperationalMetadata,
} from "./app-media-library-workspace.mjs";
import {
  approvePendingMediaUpdate, keepPendingMediaUpdate, scheduleMediaWatchSync,
  syncMediaLoopState,
} from "./app-media-loop.mjs";
import {
  isLocalAppWindowPresentationActive, saveMediaFile, syncPlayPauseIconToControlMedia,
  syncPreviewAudioTrackState,
} from "./app-media-runtime.mjs";
import { setSBFormMediaPlayer } from "./app-operator-chrome.mjs";
import { setPrePathname } from "./app-media-runtime.mjs";
import {
  clearVideoPreviewCueOverlay, loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue,
  playCurrentQueueItem, stopPreviewAudioCue, updatePreviewCueUI,
} from "./app-presentation-playback.mjs";
import { slideTransitionBadgeMarkup } from "./app-presentation-theme.mjs";
import { hidePptxPreviewIfNeeded, schedulePptxThumbnailRefresh } from "./app-preview-controller.mjs";
import {
  getPreviewControlMediaElement, isCurrentPreviewLoad, nextPreviewLoadToken,
  presentationStartTimeForQueueItem, previewLoadToken, refreshLiveAudioControls,
} from "./app-preview-playback.mjs";
import { resetPreviewSurfaceToEmptyState, updatePreviewEmptyState } from "./app-preview-surfaces.mjs";
import {
  currentProjectGuid, firstDroppedProjectPath, openProjectByPath,
  queueItemCanKeepOldMediaVersion, scheduleAutosaveProjectState, stampBaselineForQueueItems,
} from "./app-project-session.mjs";
import {
  isQueueItemAudio, isQueueItemBible, isQueueItemSection, isQueueItemSong,
  isScheduleItemCurrentlyPlayable, isScheduleItemCurrentlyVisible, nextPlayableQueueIndexAfter,
  queueIndexInRange,
} from "./app-queue-items.mjs";
import {
  clearSongDragVisualState, currentCueEditableQueueIndex, dataTransferHasType,
  hideQueueDropIndicator, insertQueueEntriesAfterSelection, isPreparingSeparateCue,
  isQueuePresentationActive, onQueueItemActivate, queueClearBlockedByLivePresentation,
  queueIndexIsLiveForDisplay, queueItemCueStartTime, queueItemStageLabel,
  queueItemSupportsCueStartTime, queueStartIndexForPresent, setCueStartTime,
  setSelectedQueueAnchor,
} from "./app-queue-playback.mjs";
import { captureQueueClearUndoState, finalizeQueueClearDestructive } from "./app-queue-undo.mjs";
import {
  getPathForFile, invoke, prewarmScheduleMediaPaths, showRendererPrompt, songsAPI,
} from "./app-renderer-bridge.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { currentMode, songDragSongId } from "./app-chrome-state.mjs";
import { activeMediaWindowContentType, isActiveMediaWindow, isPlaying, isQueuePlaying, liveAudio, playingMediaAudioOnly, setPlaybackState } from "./app-playback-state.mjs";
import { video } from "./app-preview-state.mjs";
import { bibleUiEnabled, currentQueueIndex, liveAudioQueueIndex, manualBoundaryPauseIndex, mediaQueue, pendingQueueSwitchIndex, previewAudioCueIndex, previewCueIndex, previewCueVideoIndex, queueInsertionSelectionExplicit, queueSelectionRangeAnchorIndex, selectedQueueAnchorIndex, insertScheduleItems, removeScheduleItem, replaceScheduleQueue, setScheduleState } from "./app-schedule-state.mjs";
import {
  buildSongQueueEntryFromDeck, currentWorkspaceSong, currentWorkspaceSongDeck, openSongEditor,
  renderStateForLibrarySong,
} from "./app-song-slides-workspace.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";
import { updateDynUI } from "./app-operator-refresh.mjs";
import { selectedQueueItems } from "./app-schedule-view.mjs";
import { showMediaWorkspace } from "./app-workspace-visibility.mjs";

function nextPlayableQueueItemStageText(fromIndex = currentQueueIndex) {
  const index = nextPlayableQueueIndexAfter(fromIndex);
  return index >= 0 ? queueItemStageLabel(mediaQueue[index]) : "";
}


/** After reorder drop, ignore the synthetic click on the row. */
let ignoreNextQueueItemClick = false;

let ignoreQueueItemClicksUntil = 0;

let queueItemClickTimer = null;

const SCHEDULE_DOUBLE_CLICK_WINDOW_MS = 650;

let lastQueueItemClick = null;

let queueItemLiveTakeInFlight = false;

let queueClearInFlight = false;

let lastQueueItemLiveTakeRequest = null;

let queueDragFromIndex = -1;

const recentlyAddedQueueItems = new Set();

let recentlyAddedQueueItemsTimer = null;

let queueDropIndicator = null;

const DEFAULT_SCHEDULE_SECTION_NAME = DEFAULT_SCHEDULE_GROUP_NAME;

/* ------------------------------------------------------------------------ *
 * Schedule item notes
 *
 * Operator-only notes on cues and groups. Editing is modeless: the inspector
 * below the schedule writes straight into the queue item, and persistence,
 * row refresh, and stage updates are debounced. Notes never enter audience
 * or lower-third payloads; the stage sees them only when opted in.
 * ------------------------------------------------------------------------ */

const SCHEDULE_NOTE_COMMIT_DELAY_MS = 350;
const SCHEDULE_NOTE_COUNT_THRESHOLD = Math.floor(SCHEDULE_NOTE_MAX_LENGTH * 0.8);

const SCHEDULE_NOTE_ICON =
  '<svg class="schedule-note-icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.25h9c.69 0 1.25.56 1.25 1.25v5.94c0 .33-.13.65-.37.88l-3.56 3.56c-.23.24-.55.37-.88.37H3.5c-.69 0-1.25-.56-1.25-1.25v-9.5c0-.69.56-1.25 1.25-1.25Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M9.25 13.6V10.5c0-.55.45-1 1-1h3.1M5 5.75h6M5 8.25h3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

const SCHEDULE_NOTE_ADD_ICON =
  '<svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.25h9c.69 0 1.25.56 1.25 1.25v5.94c0 .33-.13.65-.37.88l-3.56 3.56c-.23.24-.55.37-.88.37H3.5c-.69 0-1.25-.56-1.25-1.25v-9.5c0-.69.56-1.25 1.25-1.25Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 5v5M5.5 7.5h5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

const SCHEDULE_NOTE_STAGE_ICON =
  '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3.25h12v8H2zM5.5 14h5M8 11.25V14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>';

/** Queue item currently bound to the inspector's note editor. */
let noteEditorItem = null;
/** Keep the editor open while its note is still empty (after Add note / N). */
let noteEditorExpanded = false;
/** Unpersisted keystrokes exist for `noteEditorItem`. */
let noteEditorDirty = false;
let noteCommitTimer = null;
let noteStatusTimer = null;
let noteSaveStatusRevision = 0;
let noteRowsRefreshFrame = 0;

function isElementShown(element) {
  if (!element) return false;
  return typeof element.checkVisibility === "function"
    ? element.checkVisibility()
    : element.offsetParent !== null;
}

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

function noteEditorElements() {
  return {
    controls: document.getElementById("queueStartControls"),
    editor: document.getElementById("queueNoteEditor"),
    input: document.getElementById("queueNoteInput"),
    stage: document.getElementById("queueNoteStageToggle"),
    status: document.getElementById("queueNoteStatus"),
    count: document.getElementById("queueNoteCount"),
    addButton: document.getElementById("queueNoteAddBtn"),
    addLabel: document.getElementById("queueNoteAddLabel"),
    label: document.getElementById("queueNoteLabel"),
  };
}

function setScheduleNoteStatus(text, { transient = true } = {}) {
  const { status } = noteEditorElements();
  if (!status) return;
  if (noteStatusTimer !== null) {
    window.clearTimeout(noteStatusTimer);
    noteStatusTimer = null;
  }
  status.textContent = text;
  status.dataset.visible = text ? "true" : "false";
  if (text && transient) {
    noteStatusTimer = window.setTimeout(() => {
      noteStatusTimer = null;
      status.dataset.visible = "false";
    }, 1600);
  }
}

function updateScheduleNoteCount() {
  const { input, count } = noteEditorElements();
  if (!input || !count) return;
  const length = input.value.length;
  count.textContent = length >= SCHEDULE_NOTE_COUNT_THRESHOLD
    ? `${length} / ${SCHEDULE_NOTE_MAX_LENGTH}`
    : "";
}

/** Coalesce row re-renders so a burst of note edits repaints the list once. */
function scheduleNoteRowsRefresh() {
  if (noteRowsRefreshFrame) return;
  noteRowsRefreshFrame = window.requestAnimationFrame(() => {
    noteRowsRefreshFrame = 0;
    renderQueue();
  });
}

function persistScheduleNoteChange({ status = "Saved" } = {}) {
  const statusRevision = ++noteSaveStatusRevision;
  if (status) setScheduleNoteStatus("Saving…", { transient: false });
  void Promise.resolve(scheduleAutosaveProjectState()).then((saved) => {
    if (statusRevision !== noteSaveStatusRevision) return;
    if (saved) {
      if (status) setScheduleNoteStatus(status);
    } else {
      setScheduleNoteStatus("Autosave failed", { transient: false });
    }
  });
  void Promise.resolve(refreshStageNotesForLiveItem()).catch(() => {});
  scheduleNoteRowsRefresh();
}

/** Persist pending keystrokes for the bound item. Safe to call at any time. */
function flushScheduleNoteEdit() {
  if (noteCommitTimer !== null) {
    window.clearTimeout(noteCommitTimer);
    noteCommitTimer = null;
  }
  if (!noteEditorDirty) return false;
  noteEditorDirty = false;
  if (!noteEditorItem || !mediaQueue.includes(noteEditorItem)) return false;
  persistScheduleNoteChange();
  return true;
}

function syncScheduleNoteEditor(item) {
  const els = noteEditorElements();
  if (!els.editor || !els.input) return;
  const focused = document.activeElement === els.input;
  if (item !== noteEditorItem) {
    flushScheduleNoteEdit();
    // A completed save for the previously selected item must not paint a
    // misleading status into the newly selected item's editor.
    noteSaveStatusRevision += 1;
    noteEditorItem = item;
    noteEditorExpanded = false;
    els.input.value = typeof item?.notes === "string" ? item.notes : "";
    setScheduleNoteStatus("");
  } else if (item && !focused && !noteEditorDirty) {
    // Pick up changes made elsewhere (context menu, undo) without ever
    // clobbering an in-progress edit.
    const value = typeof item.notes === "string" ? item.notes : "";
    if (els.input.value !== value) els.input.value = value;
  }
  els.editor.hidden = !item;
  if (!item) return;
  const isSection = isQueueItemSection(item);
  if (els.stage) els.stage.checked = item.notesOnStage === true;
  const expanded = noteEditorExpanded || focused || els.input.value.trim().length > 0;
  els.editor.dataset.expanded = expanded ? "true" : "false";
  if (els.addLabel) els.addLabel.textContent = isSection ? "Add group note" : "Add note";
  if (els.label) els.label.textContent = isSection ? "Group note" : "Note";
  els.input.placeholder = isSection
    ? "Applies to the whole group, e.g. \u201cLights to 40%\u201d or \u201cBand stays on stage\u201d"
    : "Cues and reminders, e.g. \u201cSkip verse 3\u201d or \u201cFade music under prayer\u201d";
  updateScheduleNoteCount();
}

/**
 * Select `index` (if needed), expand the inspector's note editor, and focus
 * it with the caret at the end. Used by N, row previews, the hover button,
 * callouts, and context menus.
 */
function openScheduleNoteEditor(index) {
  if (!queueIndexInRange(index)) return false;
  const item = mediaQueue[index];
  if (
    selectedQueueIndexForDisplay() !== index ||
    selectedQueueItems.size > 1 ||
    !selectedQueueItems.has(item)
  ) {
    setSelectedQueueAnchor(index, { explicit: true });
  }
  updateQueueSelectionVisual();
  noteEditorExpanded = true;
  syncScheduleNoteEditor(item);
  const { input, editor, controls } = noteEditorElements();
  if (!input || !editor || editor.hidden || controls?.hidden) return false;
  input.focus({ preventScroll: true });
  const end = input.value.length;
  input.setSelectionRange(end, end);
  editor.scrollIntoView({ block: "nearest" });
  return true;
}

function finishScheduleNoteEditing() {
  flushScheduleNoteEdit();
  const { input } = noteEditorElements();
  const index = noteEditorItem ? mediaQueue.indexOf(noteEditorItem) : -1;
  input?.blur();
  const row = index >= 0
    ? document.querySelector(`.queue-item[data-queue-index="${index}"]`)
    : null;
  if (row?.hasAttribute("tabindex")) row.focus({ preventScroll: true });
}

function removeScheduleItemNote(index) {
  if (!queueIndexInRange(index)) return;
  const item = mediaQueue[index];
  if (!scheduleItemHasNote(item)) return;
  const previous = { notes: item.notes, notesOnStage: item.notesOnStage === true };
  if (noteEditorItem === item) {
    if (noteCommitTimer !== null) window.clearTimeout(noteCommitTimer);
    noteCommitTimer = null;
    noteEditorDirty = false;
    noteEditorExpanded = false;
    noteEditorElements().input?.blur();
  }
  delete item.notes;
  delete item.notesOnStage;
  persistScheduleNoteChange({ status: "" });
  updateQueueStartControls();
  showGnomeToast("Note removed", {
    onUndo: () => {
      if (!mediaQueue.includes(item) || scheduleItemHasNote(item)) return;
      item.notes = previous.notes;
      if (previous.notesOnStage) item.notesOnStage = true;
      persistScheduleNoteChange({ status: "" });
      updateQueueStartControls();
    },
  });
}

function scheduleNoteMenuMarkup() {
  return `
    <div class="song-context-menu__separator" role="separator" data-schedule-note-menu></div>
    <button type="button" role="menuitem" data-schedule-note-menu data-schedule-note-action="edit">Add Note</button>
    <button type="button" role="menuitemcheckbox" aria-checked="false" data-schedule-note-menu data-schedule-note-action="stage">Show Note on Stage</button>
    <button type="button" role="menuitem" data-schedule-note-menu data-schedule-note-action="remove">Remove Note</button>
  `;
}

function setScheduleItemNoteOnStage(index, onStage) {
  if (!queueIndexInRange(index)) return;
  const item = mediaQueue[index];
  if (onStage) item.notesOnStage = true;
  else delete item.notesOnStage;
  persistScheduleNoteChange({ status: onStage ? "Shown on stage" : "Hidden from stage" });
  updateQueueStartControls();
}

/** Add shared schedule actions, then keep the expanded menu inside the viewport. */
function attachScheduleMenuItems(menu, index) {
  if (!menu || menu.hidden || !queueIndexInRange(index)) return;
  const item = mediaQueue[index];
  const isMulti =
    typeof selectedQueueItems !== "undefined" &&
    selectedQueueItems.size > 1 &&
    selectedQueueItems.has(item);
  let take = menu.querySelector("[data-schedule-take-live]");
  if (!isQueueItemSection(item)) {
    if (!take) {
      take = document.createElement("button");
      take.type = "button";
      take.setAttribute("role", "menuitem");
      take.dataset.scheduleTakeLive = "";
      take.textContent = "Take Live";
      menu.prepend(take);
    }
    take.hidden = isMulti;
    take.style.display = isMulti ? "none" : "";
    take.disabled = isMulti || !isScheduleItemCurrentlyPlayable(item);
    take.onclick = () => {
      menu.hidden = true;
      // Schedule edits can move or remove the row while the menu is open.
      requestQueueItemLive(mediaQueue.indexOf(item));
    };
  } else if (take) {
    take.hidden = true;
    take.style.display = "none";
    take.disabled = true;
    take.onclick = null;
  }
  if (!menu.querySelector("[data-schedule-note-menu]")) {
    const destructiveSeparator = menu.querySelector(
      ".song-context-menu__separator:not([data-schedule-note-menu]):not([data-schedule-multi-remove-separator])",
    );
    if (destructiveSeparator) {
      destructiveSeparator.insertAdjacentHTML("beforebegin", scheduleNoteMenuMarkup());
    } else {
      menu.insertAdjacentHTML("beforeend", scheduleNoteMenuMarkup());
    }
    menu.addEventListener("click", (event) => {
      const button = event.target.closest("[data-schedule-note-action]");
      if (!button || !menu.contains(button)) return;
      event.stopPropagation();
      const targetIndex = menu._queueIndex;
      menu.setAttribute("hidden", "");
      const action = button.getAttribute("data-schedule-note-action");
      if (action === "edit") {
        requestAnimationFrame(() => openScheduleNoteEditor(targetIndex));
      } else if (action === "stage") {
        setScheduleItemNoteOnStage(
          targetIndex,
          mediaQueue[targetIndex]?.notesOnStage !== true,
        );
      } else if (action === "remove") {
        removeScheduleItemNote(targetIndex);
      }
    });
  }
  menu.querySelectorAll("[data-schedule-note-menu]").forEach((el) => {
    el.hidden = isMulti;
    el.style.display = isMulti ? "none" : "";
  });
  const hasNote = scheduleItemHasNote(item);
  const editButton = menu.querySelector('[data-schedule-note-action="edit"]');
  const stageButton = menu.querySelector('[data-schedule-note-action="stage"]');
  const removeButton = menu.querySelector('[data-schedule-note-action="remove"]');
  if (editButton && !isMulti) {
    editButton.textContent = hasNote
      ? "Edit Note"
      : isQueueItemSection(item)
        ? "Add Group Note"
        : "Add Note";
  }
  if (stageButton && !isMulti) {
    const onStage = item.notesOnStage === true;
    stageButton.hidden = !hasNote;
    stageButton.style.display = hasNote ? "" : "none";
    stageButton.setAttribute("aria-checked", onStage ? "true" : "false");
    stageButton.textContent = onStage ? "\u2713 Show Note on Stage" : "Show Note on Stage";
  }
  if (removeButton && !isMulti) {
    removeButton.hidden = !hasNote;
    removeButton.style.display = hasNote ? "" : "none";
  }
  if (menu.id === "scheduleBibleContextMenu") {
    let multiSeparator = menu.querySelector("[data-schedule-multi-remove-separator]");
    let multiRemove = menu.querySelector("[data-schedule-multi-remove]");
    if (!multiRemove) {
      multiSeparator = document.createElement("div");
      multiSeparator.className = "song-context-menu__separator";
      multiSeparator.setAttribute("role", "separator");
      multiSeparator.dataset.scheduleMultiRemoveSeparator = "";
      multiRemove = document.createElement("button");
      multiRemove.type = "button";
      multiRemove.setAttribute("role", "menuitem");
      multiRemove.className = "song-context-menu__destructive";
      multiRemove.dataset.scheduleMultiRemove = "";
      multiRemove.textContent = "Remove from Schedule";
      menu.append(multiSeparator, multiRemove);
    }
    if (multiSeparator) {
      multiSeparator.hidden = !isMulti;
      multiSeparator.style.display = isMulti ? "" : "none";
    }
    multiRemove.hidden = !isMulti;
    multiRemove.style.display = isMulti ? "" : "none";
    if (isMulti) {
      const selectedItems = mediaQueue.filter((entry) => selectedQueueItems.has(entry));
      multiRemove.disabled = selectedItems.every(isQueueItemRemovalBlocked);
      multiRemove.onclick = () => {
        menu.setAttribute("hidden", "");
        removeSelectedQueueItems(selectedItems);
      };
    } else {
      multiRemove.disabled = false;
      multiRemove.onclick = null;
    }
  }
  const rect = menu.getBoundingClientRect();
  if (rect.bottom > window.innerHeight - 8) {
    menu.style.top = `${Math.round(Math.max(8, window.innerHeight - rect.height - 8))}px`;
  }
  if (rect.right > window.innerWidth - 8) {
    menu.style.left = `${Math.round(Math.max(8, window.innerWidth - rect.width - 8))}px`;
  }
}

function hideScheduleItemContextMenu() {
  document.getElementById("scheduleItemContextMenu")?.setAttribute("hidden", "");
}

/** Context menu for media, presentation, and audio cues, which had none. */
function ensureScheduleItemContextMenu() {
  let menu = document.getElementById("scheduleItemContextMenu");
  if (menu) return menu;
  menu = document.createElement("div");
  menu.id = "scheduleItemContextMenu";
  menu.className = "song-context-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `
    <div class="song-context-menu__separator" role="separator"></div>
    <button type="button" role="menuitem" data-schedule-item-action="remove" class="song-context-menu__destructive">Remove from Schedule</button>
  `;
  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    const button = event.target.closest("[data-schedule-item-action]");
    if (!button) return;
    event.stopPropagation();
    const index = menu._queueIndex;
    const selectedItems = menu._selectedItems;
    hideScheduleItemContextMenu();
    if (button.getAttribute("data-schedule-item-action") === "remove") {
      if (Array.isArray(selectedItems) && selectedItems.length > 1) {
        removeSelectedQueueItems(selectedItems);
      } else {
        removeFromQueue(index);
      }
    }
  });
  document.body.appendChild(menu);
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.target.closest?.("#scheduleItemContextMenu")) return;
      hideScheduleItemContextMenu();
    },
    true,
  );
  window.addEventListener("resize", hideScheduleItemContextMenu);
  window.addEventListener("scroll", hideScheduleItemContextMenu, true);
  return menu;
}

function showScheduleItemContextMenu(event, index, { multi = false, selectedItems = null } = {}) {
  event.preventDefault();
  event.stopPropagation();
  hideScheduleBibleContextMenu();
  hideScheduleSongContextMenu();
  hideScheduleSectionContextMenu();
  const menu = ensureScheduleItemContextMenu();
  const target = event.target?.closest?.("button, [data-queue-index], [tabindex]") || document.activeElement;
  const dismiss = () => {
    hideScheduleItemContextMenu();
    if (target?.isConnected) target.focus({ preventScroll: true });
  };
  menu._queueIndex = index;
  menu._selectedItems = multi ? selectedItems : null;
  const leadingSeparator = menu.querySelector(
    ".song-context-menu__separator:not([data-schedule-note-menu])",
  );
  if (leadingSeparator) {
    leadingSeparator.hidden = multi;
    leadingSeparator.style.display = multi ? "none" : "";
  }
  const removeButton = menu.querySelector('[data-schedule-item-action="remove"]');
  if (removeButton) {
    removeButton.disabled = Boolean(
      multi && Array.isArray(selectedItems) && selectedItems.every(isQueueItemRemovalBlocked),
    );
  }
  const buttons = () => [...menu.querySelectorAll("button:not([hidden]):enabled")];
  menu.onkeydown = (keyEvent) => {
    const items = buttons();
    const focusedIndex = items.indexOf(keyEvent.target);
    if (keyEvent.key === "Tab") {
      dismiss();
      return;
    }
    if (keyEvent.key === "Escape") dismiss();
    else if (keyEvent.key === "ArrowDown") items[(focusedIndex + 1) % items.length]?.focus();
    else if (keyEvent.key === "ArrowUp") items[(focusedIndex + items.length - 1) % items.length]?.focus();
    else if (keyEvent.key === "Home") items[0]?.focus();
    else if (keyEvent.key === "End") items.at(-1)?.focus();
    else return;
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
  };
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const menuRect = menu.getBoundingClientRect();
  const targetRect = event.clientX === 0 && event.clientY === 0 && target?.getBoundingClientRect
    ? target.getBoundingClientRect()
    : null;
  const requestedLeft = targetRect
    ? targetRect.left + Math.min(24, targetRect.width / 2)
    : event.clientX;
  const requestedTop = targetRect ? targetRect.bottom : event.clientY;
  const left = Math.max(8, Math.min(requestedLeft, window.innerWidth - menuRect.width - 8));
  const top = Math.max(8, Math.min(requestedTop, window.innerHeight - menuRect.height - 8));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  buttons()[0]?.focus({ preventScroll: true });
}

function installScheduleNoteEditor() {
  const els = noteEditorElements();
  if (!els.editor || !els.input || els.editor.dataset.noteEditorBound === "1") return;
  els.editor.dataset.noteEditorBound = "1";
  const { editor, input, stage, addButton } = els;

  addButton?.addEventListener("click", (event) => {
    event.preventDefault();
    const index = noteEditorItem ? mediaQueue.indexOf(noteEditorItem) : -1;
    openScheduleNoteEditor(index);
  });

  input.addEventListener("input", () => {
    const item = noteEditorItem;
    if (!item) return;
    if (input.value.trim()) item.notes = input.value;
    else {
      delete item.notes;
      delete item.notesOnStage;
      if (stage) stage.checked = false;
    }
    noteEditorDirty = true;
    noteEditorExpanded = true;
    noteSaveStatusRevision += 1;
    setScheduleNoteStatus("");
    updateScheduleNoteCount();
    if (noteCommitTimer !== null) window.clearTimeout(noteCommitTimer);
    noteCommitTimer = window.setTimeout(() => {
      noteCommitTimer = null;
      flushScheduleNoteEdit();
    }, SCHEDULE_NOTE_COMMIT_DELAY_MS);
  });

  input.addEventListener("keydown", (event) => {
    const done =
      event.key === "Escape" ||
      (event.key === "Enter" && (event.ctrlKey || event.metaKey));
    if (!done) return;
    // Escape must never reach the global handler, where it stops the live
    // presentation.
    event.preventDefault();
    event.stopPropagation();
    finishScheduleNoteEditing();
  });

  stage?.addEventListener("change", () => {
    const index = noteEditorItem ? mediaQueue.indexOf(noteEditorItem) : -1;
    if (index < 0) return;
    flushScheduleNoteEdit();
    setScheduleItemNoteOnStage(index, stage.checked);
  });

  editor.addEventListener("focusout", () => {
    flushScheduleNoteEdit();
    // Defer so focus moving to the stage checkbox (inside the editor) does not
    // collapse the editor under the pointer.
    requestAnimationFrame(() => {
      if (editor.contains(document.activeElement)) return;
      if (!input.value.trim()) noteEditorExpanded = false;
      updateQueueStartControls();
    });
  });

  // N edits the selected item's note in one keystroke. Ignored while typing
  // or when a dialog or menu is open.
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.repeat || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key !== "n" && event.key !== "N") return;
    const target = event.target;
    if (
      target?.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName) ||
      target?.closest?.('[role="dialog"], [role="menu"]')
    ) {
      return;
    }
    if ([...document.querySelectorAll('[aria-modal="true"]')].some(isElementShown)) return;
    if (!isElementShown(document.getElementById("mediaQueueList"))) return;
    const index = selectedQueueIndexForDisplay();
    if (!queueIndexInRange(index)) return;
    event.preventDefault();
    openScheduleNoteEditor(index);
  });
}

function normalizeScheduleSectionName(value) {
  const name = String(value || "").trim();
  return name || DEFAULT_SCHEDULE_SECTION_NAME;
}

function cancelPendingQueueItemActivation() {
  if (queueItemClickTimer === null) return;
  window.clearTimeout(queueItemClickTimer);
  queueItemClickTimer = null;
}

function requestQueueItemLiveFromDoubleClick(index) {
  if (!document.getElementById("doubleClickLive")?.checked) return;
  requestQueueItemLive(index);
}

function requestQueueItemLive(index) {
  if (!queueIndexInRange(index)) return;
  const item = mediaQueue[index];
  if (!isScheduleItemCurrentlyPlayable(item)) return;
  const requestTime = performance.now();
  if (
    queueItemLiveTakeInFlight ||
    (lastQueueItemLiveTakeRequest?.item === item &&
      requestTime - lastQueueItemLiveTakeRequest.time <= SCHEDULE_DOUBLE_CLICK_WINDOW_MS)
  ) {
    return;
  }

  // Snapshot the playhead before cancelling any outstanding preview load.
  const startTime = presentationStartTimeForQueueItem(index);
  nextPreviewLoadToken();
  lastQueueItemLiveTakeRequest = { item, time: requestTime };
  queueItemLiveTakeInFlight = true;
  void releaseOutputHoldsAndGoLiveQueueIndex(index, startTime)
    .catch((error) => {
      console.error("Failed to take the selected schedule item live:", error);
      showGnomeToast(error?.message || "Could not take the selected item live");
    })
    .finally(() => {
      queueItemLiveTakeInFlight = false;
    });
}

function createScheduleSectionEntry(name = DEFAULT_SCHEDULE_SECTION_NAME) {
  return {
    id: `section-${generateProjectGuid()}`,
    type: "section",
    name: normalizeScheduleSectionName(name),
    collapsed: false,
  };
}

function sectionItemCount(sectionIndex) {
  if (!queueIndexInRange(sectionIndex) || !isQueueItemSection(mediaQueue[sectionIndex])) {
    return 0;
  }
  const sectionIndexes = scheduleSectionIndexesForItems(mediaQueue);
  let count = 0;
  for (let index = 0; index < mediaQueue.length; index += 1) {
    const item = mediaQueue[index];
    if (
      !isQueueItemSection(item) &&
      sectionIndexes[index] === sectionIndex &&
      isScheduleItemCurrentlyVisible(item)
    ) {
      count += 1;
    }
  }
  return count;
}

function adjacentScheduleBlockTargetIndex(sectionIndex, direction) {
  if (!queueIndexInRange(sectionIndex) || !isQueueItemSection(mediaQueue[sectionIndex])) {
    return -1;
  }
  const sectionIndexes = scheduleSectionIndexesForItems(mediaQueue);
  const targetIndex = direction === "up"
    ? sectionIndex - 1
    : direction === "down"
      ? scheduleSectionEndIndex(mediaQueue, sectionIndex)
      : -1;
  if (!queueIndexInRange(targetIndex)) return -1;
  return sectionIndexes[targetIndex] >= 0
    ? sectionIndexes[targetIndex]
    : targetIndex;
}

function moveScheduleSection(sectionIndex, direction) {
  const targetIndex = adjacentScheduleBlockTargetIndex(sectionIndex, direction);
  if (targetIndex < 0) return false;
  const section = mediaQueue[sectionIndex];
  reorderScheduleSectionBlock(sectionIndex, targetIndex);
  requestAnimationFrame(() => {
    const nextIndex = mediaQueue.indexOf(section);
    if (nextIndex < 0) return;
    document
      .querySelector(`.queue-item--section[data-queue-index="${nextIndex}"]`)
      ?.focus?.();
  });
  return true;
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

// Store references so undo cannot overwrite later edits to notes, lyrics or media.
const undoRows = [];
const redoRows = [];
let lastOrder;
function scheduleOrder() {
  return {
    queue: mediaQueue,
    rows: mediaQueue.map(item => ({ item, groupId: item.groupId, name: isQueueItemSection(item) ? item.name : null })),
  };
}

function trackScheduleOrder() {
  if (lastOrder?.queue !== mediaQueue) {
    undoRows.length = redoRows.length = 0;
    lastOrder = scheduleOrder();
  } else if (lastOrder.rows.length !== mediaQueue.length || lastOrder.rows.some(({ item, groupId, name }, i) =>
    item !== mediaQueue[i] || item.groupId !== groupId || (name !== null && name !== item.name))) {
    undoRows.push(lastOrder);
    if (undoRows.length > 40) undoRows.shift();
    redoRows.length = 0;
    lastOrder = scheduleOrder();
  }
  for (const [id, stack] of [["undoSchedule", undoRows], ["redoSchedule", redoRows]]) {
    const button = document.getElementById(id);
    if (button) button.disabled = stack.length === 0;
  }
}

function restoreScheduleOrder(from, to) {
  trackScheduleOrder();
  const target = from.at(-1);
  if (!target) return;
  const items = target.rows.map(row => row.item);
  const positions = { currentQueueIndex, previewCueIndex, previewAudioCueIndex, previewCueVideoIndex,
    liveAudioQueueIndex, manualBoundaryPauseIndex, selectedQueueAnchorIndex, queueSelectionRangeAnchorIndex };
  const removed = mediaQueue.filter(item => !items.includes(item));
  if (pendingQueueSwitchIndex !== null || removed.some(item =>
    audiencePlaybackCoordinator.isTransitioningItem(item) ||
    (queueClearBlockedByLivePresentation() && (item === mediaQueue[currentQueueIndex] || item === mediaQueue[liveAudioQueueIndex])))) {
    showGnomeToast("Stop playback before undoing this change");
    return;
  }
  flushScheduleNoteEdit();
  cancelPendingQueueItemActivation();
  invalidateQueueUndoToastAfterMutation();
  const patch = {};
  for (const [key, index] of Object.entries(positions)) patch[key] = items.indexOf(mediaQueue[index]);
  if (previewCueIndex >= 0 && patch.previewCueIndex < 0) {
    stopPreviewAudioCue();
    clearVideoPreviewCueOverlay();
  }
  const needsPreview = patch.currentQueueIndex < 0 && !queueClearBlockedByLivePresentation();
  for (const { item, groupId, name } of target.rows) {
    item.groupId = groupId;
    if (name !== null) item.name = name;
  }
  to.push(lastOrder);
  lastOrder = from.pop();
  replaceScheduleQueue(items);
  synchronizeScheduleGroupMembership(mediaQueue, { preserveExisting: true });
  if (needsPreview) {
    patch.currentQueueIndex = mediaQueue.findIndex(isScheduleItemCurrentlyPlayable);
    if (patch.selectedQueueAnchorIndex < 0) {
      patch.selectedQueueAnchorIndex = patch.currentQueueIndex;
      patch.queueSelectionRangeAnchorIndex = patch.currentQueueIndex;
    }
  }
  for (const item of selectedQueueItems) {
    if (!mediaQueue.includes(item)) selectedQueueItems.delete(item);
  }
  if (selectedQueueItems.size === 0 && queueIndexInRange(patch.selectedQueueAnchorIndex)) {
    selectedQueueItems.add(mediaQueue[patch.selectedQueueAnchorIndex]);
  }
  setScheduleState(patch);
  renderQueue();
  updatePreviewCueUI();
  void refreshStageNotesForLiveItem().catch(() => {});
  if (needsPreview) {
    const previewLoadToken = nextPreviewLoadToken();
    if (currentQueueIndex < 0) resetPreviewSurfaceToEmptyState();
    else {
      setPrePathname(mediaQueue[currentQueueIndex].path);
      void loadQueueItemIntoControlWindow(mediaQueue[currentQueueIndex], { previewLoadToken }).catch(console.error);
    }
    scheduleAutosaveProjectState();
    scheduleMediaWatchSync();
  } else {
    saveMediaFile();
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

function setScheduleSectionCollapsed(index, collapsed) {
  if (!queueIndexInRange(index) || !isQueueItemSection(mediaQueue[index])) return;
  mediaQueue[index].collapsed = collapsed === true;
  renderQueue();
  saveMediaFile();
}

function toggleScheduleSectionCollapsed(index) {
  if (!queueIndexInRange(index) || !isQueueItemSection(mediaQueue[index])) return;
  if (sectionItemCount(index) === 0) return;
  setScheduleSectionCollapsed(index, mediaQueue[index].collapsed !== true);
}

async function renameScheduleSection(index) {
  if (!queueIndexInRange(index) || !isQueueItemSection(mediaQueue[index])) return;
  const section = mediaQueue[index];
  const currentName = section.name || DEFAULT_SCHEDULE_SECTION_NAME;
  const nextName = await showRendererPrompt("Group name", currentName, {
    title: "Rename Group",
    confirmLabel: "Rename",
    required: true,
    maxLength: 80,
  });
  if (nextName === null) return;
  // The prompt yields while the queue remains interactive. Resolve the target
  // by object identity so a reorder cannot redirect the rename to whatever
  // later occupies the original numeric index.
  if (!mediaQueue.includes(section) || !isQueueItemSection(section)) return;
  const normalized = normalizeScheduleSectionName(nextName);
  if (normalized === currentName) return;
  section.name = normalized;
  renderQueue();
  saveMediaFile();
}

async function addScheduleSectionAfterSelection() {
  const scheduleAtPrompt = mediaQueue;
  const projectAtPrompt = currentProjectGuid;
  const insertionPoint = captureQueueInsertionPointAfterSelection();
  const name = await showRendererPrompt("Group name", DEFAULT_SCHEDULE_SECTION_NAME, {
    title: "Add Group",
    confirmLabel: "Add",
    required: true,
    maxLength: 80,
  });
  if (name === null || mediaQueue !== scheduleAtPrompt || currentProjectGuid !== projectAtPrompt) return;
  invalidateQueueUndoToastAfterMutation();
  const insertIndex = resolveQueueInsertionPoint(insertionPoint);
  insertQueueEntriesAt([createScheduleSectionEntry(name)], insertIndex);
  renderQueue();
  saveMediaFile();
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

function queueInsertionIndexAfterSelection() {
  const selectedIndex = selectedQueueIndexForInsertion();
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
    before: safeInsertIndex < mediaQueue.length ? mediaQueue[safeInsertIndex] : null,
    after: safeInsertIndex > 0 ? mediaQueue[safeInsertIndex - 1] : null,
    atStart: safeInsertIndex === 0,
    preference: options.preference === "after" ? "after" : "before",
  });
}

function captureQueueInsertionPointAfterSelection() {
  return captureQueueInsertionPoint(queueInsertionIndexAfterSelection());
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

function visibleQueueIndices(list = document.getElementById("mediaQueueList")) {
  const rows = list?.querySelectorAll?.(".queue-item[data-queue-index]");
  if (rows?.length) {
    return [...rows]
      .map((row) => Number.parseInt(row.getAttribute("data-queue-index"), 10))
      .filter((index) => queueIndexInRange(index));
  }
  return mediaQueue.map((_, index) => index);
}

function extendQueueSelectionTo(index, { additive = false } = {}) {
  if (!queueIndexInRange(index)) return;
  setScheduleState({ queueInsertionSelectionExplicit: true }, { notify: false });
  const anchor = queueIndexInRange(queueSelectionRangeAnchorIndex)
    ? queueSelectionRangeAnchorIndex
    : queueIndexInRange(selectedQueueAnchorIndex)
      ? selectedQueueAnchorIndex
      : index;
  if (!additive) selectedQueueItems.clear();
  const rangeStart = Math.min(anchor, index);
  const rangeEnd = Math.max(anchor, index);
  for (const i of visibleQueueIndices()) {
    if (i >= rangeStart && i <= rangeEnd) {
      selectedQueueItems.add(mediaQueue[i]);
    }
  }
  setScheduleState({ queueSelectionRangeAnchorIndex: anchor }, { notify: false });
  setScheduleState({ selectedQueueAnchorIndex: index }, { notify: false });
}

function toggleQueueSelectionAt(index) {
  if (!queueIndexInRange(index)) return;
  const item = mediaQueue[index];
  setScheduleState({ queueInsertionSelectionExplicit: true }, { notify: false });
  setScheduleState({ queueSelectionRangeAnchorIndex: index }, { notify: false });
  if (selectedQueueItems.has(item)) {
    selectedQueueItems.delete(item);
    if (selectedQueueItems.size === 0) {
      setScheduleState({ selectedQueueAnchorIndex: -1 }, { notify: false });
    } else if (selectedQueueAnchorIndex === index) {
      const firstSelected = mediaQueue.findIndex((entry) => selectedQueueItems.has(entry));
      setScheduleState({ selectedQueueAnchorIndex: firstSelected }, { notify: false });
    }
  } else {
    selectedQueueItems.add(item);
    setScheduleState({ selectedQueueAnchorIndex: index }, { notify: false });
  }
}

function selectAllVisibleQueueItems() {
  const indices = visibleQueueIndices();
  if (!indices.length) return;
  selectedQueueItems.clear();
  for (const i of indices) {
    selectedQueueItems.add(mediaQueue[i]);
  }
  setScheduleState({
    queueInsertionSelectionExplicit: true,
    queueSelectionRangeAnchorIndex: indices[0],
    selectedQueueAnchorIndex: indices.at(-1),
  }, { notify: false });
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

function scheduleGroupIdForSectionIndex(sectionIndex) {
  if (sectionIndex < 0 || !isQueueItemSection(mediaQueue[sectionIndex])) return null;
  return mediaQueue[sectionIndex]?.id || null;
}

function scheduleGroupIdForDropPlacement(placement) {
  const groupId = typeof placement?.destinationGroupId === "string"
    ? placement.destinationGroupId.trim()
    : "";
  return mediaQueue.some(
    (item) => isQueueItemSection(item) && item.id === groupId,
  )
    ? groupId
    : null;
}

function queueDropPlacementWithStableContext(placement) {
  const sectionIndex = Number.isInteger(placement?.sectionIndex)
    ? placement.sectionIndex
    : -1;
  const preference = [
    "after-item",
    "after-section",
    "schedule-end",
    "section-end",
  ].includes(placement?.kind)
    ? "after"
    : "before";
  return {
    ...placement,
    destinationGroupId: scheduleGroupIdForSectionIndex(sectionIndex),
    insertionPoint: captureQueueInsertionPoint(placement?.insertIndex, {
      preference,
    }),
  };
}

function resolveQueueDropInsertIndex(placement) {
  return resolveQueueInsertionPoint(
    placement?.insertionPoint,
  );
}

function insertQueueEntriesAt(entries, insertIndex, options = {}) {
  const nextEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (!nextEntries.length) return -1;
  const index = Math.max(0, Math.min(insertIndex, mediaQueue.length));
  const hasDestinationGroup = Object.prototype.hasOwnProperty.call(
    options,
    "destinationGroupId",
  );
  const destinationGroupId = hasDestinationGroup
    ? options.destinationGroupId || null
    : scheduleGroupIdForSectionIndex(
        scheduleSectionIndexForInsertion(mediaQueue, index),
      );
  for (const entry of nextEntries) {
    if (!isQueueItemSection(entry)) entry.groupId = destinationGroupId;
  }
  insertScheduleItems(index, nextEntries);
  synchronizeScheduleGroupMembership(mediaQueue, { preserveExisting: true });
  revealNewQueueEntries(nextEntries);
  void prewarmScheduleMediaPaths(nextEntries);
  return index;
}

function queueDropPlacementFromEvent(list, event, options = {}) {
  const row = event.target.closest(".queue-item[data-queue-index]");
  if (!row || !list.contains(row)) {
    return queueDropPlacementWithStableContext(
      options.sectionBlock === true
        ? scheduleSectionBlockDropPlacement(mediaQueue, -1)
        : scheduleDropPlacementForTarget(mediaQueue, -1),
    );
  }
  const idx = Number.parseInt(row.getAttribute("data-queue-index"), 10);
  if (Number.isNaN(idx)) {
    return queueDropPlacementWithStableContext(
      options.sectionBlock === true
        ? scheduleSectionBlockDropPlacement(mediaQueue, -1)
        : scheduleDropPlacementForTarget(mediaQueue, -1),
    );
  }
  const rect = row.getBoundingClientRect();
  const afterTarget = event.clientY > rect.top + rect.height / 2;
  if (options.sectionBlock === true) {
    return queueDropPlacementWithStableContext(
      scheduleSectionBlockDropPlacement(mediaQueue, idx, {
        // A section dropped anywhere on another section's children belongs
        // after that whole section, never in the middle of its child rows.
        afterSection: isQueueItemSection(mediaQueue[idx]) ? afterTarget : true,
        afterTarget,
      }),
    );
  }
  return queueDropPlacementWithStableContext(
    scheduleDropPlacementForTarget(mediaQueue, idx, {
      afterTarget,
      allowBeforeSection: options.allowBeforeSection === true,
    }),
  );
}

function queueDropInsertIndexFromEvent(list, event) {
  return queueDropPlacementFromEvent(list, event).insertIndex;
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

function reorderQueueEntriesAtInsertIndex(fromIndex, rawInsertIndex, options = {}) {
  if (!queueIndexInRange(fromIndex) || !Number.isInteger(rawInsertIndex)) return;
  const sourceIsSection = isQueueItemSection(mediaQueue[fromIndex]);
  let movingIndexes;
  if (sourceIsSection) {
    const sectionIndexes = scheduleSectionIndexesForItems(mediaQueue);
    movingIndexes = mediaQueue
      .map((_, index) =>
        index === fromIndex || sectionIndexes[index] === fromIndex
          ? index
          : -1,
      )
      .filter((index) => index >= 0);
  } else if (options.forceSingle === true) {
    movingIndexes = [fromIndex];
  } else {
    const selectedIndexes = mediaQueue
      .map((item, index) => (selectedQueueItems.has(item) ? index : -1))
      .filter((index) => index >= 0);
    const selectionContainsSection = selectedIndexes.some((index) =>
      isQueueItemSection(mediaQueue[index]),
    );
    movingIndexes =
      selectedIndexes.length > 1 &&
      selectedIndexes.includes(fromIndex) &&
      !selectionContainsSection
        ? selectedIndexes
        : [fromIndex];
  }
  if (!movingIndexes.length) return;

  const movingItems = movingIndexes.map((index) => mediaQueue[index]);
  const movingSet = new Set(movingItems);
  const activeItem = queueIndexInRange(currentQueueIndex) ? mediaQueue[currentQueueIndex] : null;
  const cueItem = queueIndexInRange(previewCueIndex) ? mediaQueue[previewCueIndex] : null;
  const previewAudioItem = queueIndexInRange(previewAudioCueIndex)
    ? mediaQueue[previewAudioCueIndex]
    : null;
  const liveAudioItem = queueIndexInRange(liveAudioQueueIndex)
    ? mediaQueue[liveAudioQueueIndex]
    : null;
  const boundaryItem = queueIndexInRange(manualBoundaryPauseIndex)
    ? mediaQueue[manualBoundaryPauseIndex]
    : null;
  const pendingSwitchItem =
    audiencePlaybackCoordinator.pendingCloseItem() ||
    (queueIndexInRange(pendingQueueSwitchIndex)
      ? mediaQueue[pendingQueueSwitchIndex]
      : null);
  const movedLiveAudio = Boolean(
    (liveAudioItem && movingSet.has(liveAudioItem)) ||
    (activeItem &&
      movingSet.has(activeItem) &&
      (playingMediaAudioOnly || liveAudio?.paused === false || isQueueItemAudio(activeItem))),
  );
  const rangeAnchorItem = queueIndexInRange(queueSelectionRangeAnchorIndex)
    ? mediaQueue[queueSelectionRangeAnchorIndex]
    : movingItems[0];
  const focusItem = queueIndexInRange(selectedQueueAnchorIndex)
    ? mediaQueue[selectedQueueAnchorIndex]
    : movingItems[movingItems.length - 1];

  const reordered = reorderScheduleItemsAtInsertion(
    mediaQueue,
    movingIndexes,
    rawInsertIndex,
  );
  const hasDestinationGroup =
    !sourceIsSection &&
    Object.prototype.hasOwnProperty.call(options, "destinationGroupId");
  const destinationGroupId = hasDestinationGroup
    ? options.destinationGroupId || null
    : null;
  const membershipChanged = hasDestinationGroup && movingItems.some((item) =>
    destinationGroupId === null
      ? item?.groupId !== null
      : scheduleGroupIdForItem(item) !== destinationGroupId,
  );
  if (!reordered.changed && !membershipChanged) return;
  if (reordered.changed) {
    replaceScheduleQueue(reordered.items);
  }
  if (hasDestinationGroup) {
    for (const item of movingItems) {
      if (!isQueueItemSection(item)) item.groupId = destinationGroupId;
    }
  }
  synchronizeScheduleGroupMembership(mediaQueue, { preserveExisting: true });

  setScheduleState({ currentQueueIndex: activeItem ? mediaQueue.indexOf(activeItem) : -1 }, { notify: false });
  notifyPresentationChanged();
  setScheduleState({ previewCueIndex: cueItem ? mediaQueue.indexOf(cueItem) : -1 }, { notify: false });
  setScheduleState({ previewAudioCueIndex: previewAudioItem ? mediaQueue.indexOf(previewAudioItem) : -1 }, { notify: false });
  setScheduleState({ liveAudioQueueIndex: liveAudioItem ? mediaQueue.indexOf(liveAudioItem) : -1 }, { notify: false });
  notifyPresentationChanged();
  setScheduleState({ manualBoundaryPauseIndex: boundaryItem ? mediaQueue.indexOf(boundaryItem) : -1 }, { notify: false });
  if (pendingSwitchItem) (setScheduleState({ pendingQueueSwitchIndex: mediaQueue.indexOf(pendingSwitchItem) }, { notify: false }), notifyPresentationChanged());
  if (previewCueVideoIndex >= 0) setScheduleState({ previewCueVideoIndex: previewCueIndex }, { notify: false });
  setScheduleState({ queueSelectionRangeAnchorIndex: mediaQueue.indexOf(rangeAnchorItem) }, { notify: false });
  setScheduleState({ selectedQueueAnchorIndex: mediaQueue.indexOf(focusItem) }, { notify: false });

  if (!options.keyboard) {
    ignoreNextQueueItemClick = true;
    ignoreQueueItemClicksUntil = performance.now() + 1500;
    window.setTimeout(() => {
      ignoreNextQueueItemClick = false;
    }, 400);
  }
  invalidateQueueUndoToastAfterMutation();
  renderQueue();
  // Reordering can change which item follows the live item (and where the
  // cue sits); recompute Stage Next from the new queue order.
  void refreshStageNotesForLiveItem().catch(() => {});
  if (movedLiveAudio) {
    hidePptxPreviewIfNeeded();
    restoreCountdownForLiveMedia();
    refreshLiveAudioControls();
    syncPlayPauseIconToControlMedia();
    syncPreviewAudioTrackState();
  }
  saveMediaFile();
}

function reorderMediaQueue(fromIndex, toIndex) {
  if (!queueIndexInRange(fromIndex) || !queueIndexInRange(toIndex)) return;
  if (isQueueItemSection(mediaQueue[fromIndex])) {
    reorderScheduleSectionBlock(fromIndex, toIndex);
    return;
  }
  const insertIndex = fromIndex < toIndex ? toIndex + 1 : toIndex;
  const sectionIndexes = scheduleSectionIndexesForItems(mediaQueue);
  reorderQueueEntriesAtInsertIndex(fromIndex, insertIndex, {
    forceSingle: true,
    destinationGroupId: scheduleGroupIdForSectionIndex(sectionIndexes[toIndex]),
  });
}

function reorderScheduleSectionBlock(fromIndex, toIndex) {
  if (
    !queueIndexInRange(fromIndex) ||
    !isQueueItemSection(mediaQueue[fromIndex]) ||
    !queueIndexInRange(toIndex)
  ) {
    return;
  }
  const placement = scheduleSectionBlockDropPlacement(mediaQueue, toIndex, {
    afterSection: toIndex > fromIndex,
    afterTarget: toIndex > fromIndex,
  });
  reorderQueueEntriesAtInsertIndex(fromIndex, placement.insertIndex, {
    forceSingle: true,
  });
}

function reorderSelectedMediaQueue(fromIndex, toIndex) {
  if (!queueIndexInRange(fromIndex) || !queueIndexInRange(toIndex)) return;
  if (isQueueItemSection(mediaQueue[fromIndex])) {
    reorderScheduleSectionBlock(fromIndex, toIndex);
    return;
  }
  const insertIndex = fromIndex < toIndex ? toIndex + 1 : toIndex;
  const sectionIndexes = scheduleSectionIndexesForItems(mediaQueue);
  reorderQueueEntriesAtInsertIndex(fromIndex, insertIndex, {
    destinationGroupId: scheduleGroupIdForSectionIndex(sectionIndexes[toIndex]),
  });
}

function enqueuePathsFromFilePicker(paths, options = {}) {
  if (currentMode !== MEDIAPLAYER || !paths.length) return;
  invalidateQueueUndoToastAfterMutation();
  // Native slides and songs share the song output. Stage the new file on the
  // independent preview surface while that output continues displaying text.
  const liveText = isActiveMediaWindow() &&
    (activeMediaWindowContentType === "bible" || activeMediaWindowContentType === "song");
  const newEntries = paths.map(path => createQueueEntry(path));
  const requestedInsertIndex = Number.isInteger(options.insertIndex)
    ? Math.max(0, Math.min(options.insertIndex, mediaQueue.length))
    : null;
  const firstNewIndex =
    requestedInsertIndex === null
      ? insertQueueEntriesAfterSelection(newEntries, options.insertionPoint)
      : insertQueueEntriesAt(newEntries, requestedInsertIndex, {
          destinationGroupId: Object.prototype.hasOwnProperty.call(
            options,
            "destinationGroupId",
          )
            ? options.destinationGroupId
            : scheduleGroupIdForSectionIndex(
                scheduleSectionIndexForInsertion(mediaQueue, requestedInsertIndex),
              ),
        });
  if (firstNewIndex < 0) return;
  const insertionAnchorName = mediaQueue[firstNewIndex - 1]?.name;
  // Persist the schedule without reloading the active media or resetting its timer.
  scheduleAutosaveProjectState();
  scheduleMediaWatchSync();
  renderQueue();
  const addedLabel = `${newEntries.length} media item${newEntries.length === 1 ? "" : "s"}`;
  showGnomeToast(
    insertionAnchorName
      ? `Added ${addedLabel} after ${insertionAnchorName}`
      : `Added ${addedLabel} to the end of the schedule`,
  );
  void (async () => {
    try {
      if (
        !options.preserveWorkspace &&
        (liveText || (!isActiveMediaWindow() && !isLocalAppWindowPresentationActive())) &&
        mediaQueue[firstNewIndex] === newEntries[0]
      ) {
        // The newly-added row is already painted as selected. Load it before
        // the slower integrity-baseline work so selection and preview cannot
        // visibly disagree while a large video is being inspected.
        await onQueueItemActivate(firstNewIndex);
      }
    } catch (error) {
      console.error("Failed to preview added media", error);
      showGnomeToast("Media added, but the preview could not load. Select the item to retry.");
    } finally {
      await stampBaselineForQueueItems(newEntries);
    }
  })().catch((err) => console.error(err));
}

async function extractAndFilterDroppedMediaPaths(dataTransfer) {
  if (!dataTransfer?.files?.length) return [];
  const paths = [];
  for (const file of dataTransfer.files) {
    const p = getPathForFile(file);
    if (typeof p === "string" && p.length > 0) paths.push(p);
  }
  if (paths.length === 0) return [];
  try {
    const filtered = await invoke("filter-media-drop-paths", paths);
    return Array.isArray(filtered) ? filtered : [];
  } catch (err) {
    console.error("filter-media-drop-paths failed:", err);
    return [];
  }
}

function applyDroppedMediaPaths(paths, options = {}) {
  if (!paths || paths.length === 0) return;
  if (currentMode !== MEDIAPLAYER) setSBFormMediaPlayer();
  if (!options.preserveWorkspace) showMediaWorkspace();
  enqueuePathsFromFilePicker(paths, options);
  invoke("remember-media-folder", paths).catch((err) => {
    console.error("remember-media-folder failed:", err);
  });
  void recordScheduledMediaPaths(paths).catch((err) => {
    console.error("Failed to record scheduled media in Recent:", err);
  });
}

function clearMediaQueue() {
  audiencePlaybackCoordinator.cancel();
  stopPreviewAudioCue();
  clearVideoPreviewCueOverlay();
  selectedQueueItems.clear();
  setScheduleState({ mediaQueue: [] }, { notify: false });
  setScheduleState({ currentQueueIndex: -1 }, { notify: false });
  notifyPresentationChanged();
  setScheduleState({ previewCueIndex: -1 }, { notify: false });
  setScheduleState({ selectedQueueAnchorIndex: -1 }, { notify: false });
  setScheduleState({ queueSelectionRangeAnchorIndex: -1 }, { notify: false });
  setScheduleState({ queueInsertionSelectionExplicit: false }, { notify: false });
  setPlaybackState({ isQueuePlaying: false });
  notifyPresentationChanged();
  setScheduleState({ manualBoundaryPauseIndex: -1 }, { notify: false });
  // Hand the countdown overlay back to the live media (or hide it if the
  // queue clear leaves nothing playing). Without this, a cleared queue
  // that previously hosted an image cue would leave the overlay hidden
  // even after the operator dragged in a new audio/video clip.
  restoreCountdownForLiveMedia();
  syncMediaLoopState({ notify: false });
  resetPreviewSurfaceToEmptyState();
  renderQueue();
}

async function onClearMediaQueueClick() {
  if (mediaQueue.length === 0 || queueClearInFlight) return;
  // Never pull a live schedule item off an output from the Clear button. The
  // operator stops the presentation first, which keeps Clear a list-only
  // operation with no output side effects to undo.
  if (queueClearBlockedByLivePresentation()) {
    showGnomeToast("Stop the presentation to clear the schedule");
    return;
  }
  queueClearInFlight = true;
  try {
    // Capture first: if cloning throws, Clear aborts before any state changes.
    captureQueueClearUndoState();
    audiencePlaybackCoordinator.cancel();
    setScheduleState({ pendingQueueSwitchIndex: null }, { notify: false });
    notifyPresentationChanged();
    await finalizeQueueClearDestructive();
  } catch (error) {
    console.error("Failed to clear the schedule:", error);
    showGnomeToast("Could not clear the schedule");
  } finally {
    queueClearInFlight = false;
  }
}

function isQueueItemRemovalBlocked(item) {
  const index = mediaQueue.indexOf(item);
  if (index < 0) return true;
  if (audiencePlaybackCoordinator.isTransitioningItem(item)) return true;
  return index === currentQueueIndex && isQueuePresentationActive();
}

function removeSelectedQueueItems(items) {
  const present = (Array.isArray(items) ? items : []).filter((item) => mediaQueue.includes(item));
  const removable = [];
  let blocked = 0;
  for (const item of present) {
    if (isQueueItemRemovalBlocked(item)) {
      blocked++;
    } else {
      removable.push(item);
    }
  }
  if (removable.length === 0) {
    showGnomeToast("Stop the presentation to remove the live item");
    return;
  }
  removable.sort((left, right) => mediaQueue.indexOf(right) - mediaQueue.indexOf(left));
  for (const item of removable) {
    const idx = mediaQueue.indexOf(item);
    if (idx >= 0) removeFromQueue(idx);
  }
  if (blocked > 0) {
    showGnomeToast(
      `Removed ${removable.length} item${removable.length === 1 ? "" : "s"}; skipped live item${blocked === 1 ? "" : "s"}`,
    );
  }
}

function removeFromQueue(index) {
  if (index < 0 || index >= mediaQueue.length) return;
  const removedItem = mediaQueue[index];
  const previewAudioItem = queueIndexInRange(previewAudioCueIndex)
    ? mediaQueue[previewAudioCueIndex]
    : null;
  const liveAudioItem = queueIndexInRange(liveAudioQueueIndex)
    ? mediaQueue[liveAudioQueueIndex]
    : null;
  if (audiencePlaybackCoordinator.isTransitioningItem(removedItem)) {
    showGnomeToast("Wait for the live transition to finish before removing this item");
    return;
  }
  const removedCurrentItem = index === currentQueueIndex;
  if (removedCurrentItem && isQueuePresentationActive()) {
    showGnomeToast("Stop the presentation to remove the current item");
    return;
  }
  invalidateQueueUndoToastAfterMutation();
  if (isQueueItemSection(removedItem)) {
    // Removing a group keeps its cues; they become explicit top-level items.
    ungroupScheduleSectionMembers(mediaQueue, index);
  }
  removeScheduleItem(index);
  synchronizeScheduleGroupMembership(mediaQueue, { preserveExisting: true });
  if (previewAudioItem) {
    if (previewAudioItem === removedItem) {
      stopPreviewAudioCue();
    } else {
      setScheduleState({ previewAudioCueIndex: mediaQueue.indexOf(previewAudioItem) }, { notify: false });
    }
  }
  if (liveAudioItem) {
    setScheduleState({ liveAudioQueueIndex:
        liveAudioItem === removedItem ? -1 : mediaQueue.indexOf(liveAudioItem) }, { notify: false });
    notifyPresentationChanged();
  }
  const pendingSwitchItem = audiencePlaybackCoordinator.pendingCloseItem();
  if (pendingSwitchItem) {
    const pendingIndex = mediaQueue.indexOf(pendingSwitchItem);
    setScheduleState({ pendingQueueSwitchIndex: pendingIndex >= 0 ? pendingIndex : null }, { notify: false });
    notifyPresentationChanged();
  }
  selectedQueueItems.delete(removedItem);
  if (selectedQueueAnchorIndex === index) {
    setScheduleState({ selectedQueueAnchorIndex: mediaQueue.length > 0 ? Math.min(index, mediaQueue.length - 1) : -1 }, { notify: false });
  } else if (selectedQueueAnchorIndex > index) {
    setScheduleState({ selectedQueueAnchorIndex: selectedQueueAnchorIndex - 1 }, { notify: false });
  } else if (selectedQueueAnchorIndex >= mediaQueue.length) {
    setScheduleState({ selectedQueueAnchorIndex: -1 }, { notify: false });
  }
  if (queueSelectionRangeAnchorIndex === index) {
    setScheduleState({ queueSelectionRangeAnchorIndex: selectedQueueAnchorIndex }, { notify: false });
  } else if (queueSelectionRangeAnchorIndex > index) {
    setScheduleState({ queueSelectionRangeAnchorIndex: queueSelectionRangeAnchorIndex - 1 }, { notify: false });
  } else if (queueSelectionRangeAnchorIndex >= mediaQueue.length) {
    setScheduleState({ queueSelectionRangeAnchorIndex: selectedQueueAnchorIndex }, { notify: false });
  }
  if (selectedQueueItems.size > 0) {
    const firstSelectedIndex = mediaQueue.findIndex((item) => selectedQueueItems.has(item));
    if (!selectedQueueItems.has(mediaQueue[selectedQueueAnchorIndex])) {
      setScheduleState({ selectedQueueAnchorIndex: firstSelectedIndex }, { notify: false });
    }
    if (!selectedQueueItems.has(mediaQueue[queueSelectionRangeAnchorIndex])) {
      setScheduleState({ queueSelectionRangeAnchorIndex: firstSelectedIndex }, { notify: false });
    }
  } else if (queueIndexInRange(selectedQueueAnchorIndex)) {
    selectedQueueItems.add(mediaQueue[selectedQueueAnchorIndex]);
  }
  if (currentQueueIndex > index) (setScheduleState({ currentQueueIndex: currentQueueIndex - 1 }, { notify: false }), notifyPresentationChanged());
  else if (removedCurrentItem) {
    if (mediaQueue.length === 0) {
      setScheduleState({ currentQueueIndex: -1 }, { notify: false });
      notifyPresentationChanged();
    } else if (index >= mediaQueue.length) {
      setScheduleState({ currentQueueIndex: mediaQueue.length - 1 }, { notify: false });
      notifyPresentationChanged();
    } else {
      setScheduleState({ currentQueueIndex: index }, { notify: false });
      notifyPresentationChanged();
    }
  } else if (currentQueueIndex >= mediaQueue.length) (setScheduleState({ currentQueueIndex: -1 }, { notify: false }), notifyPresentationChanged());
  if (manualBoundaryPauseIndex === index) {
    setScheduleState({ manualBoundaryPauseIndex: -1 }, { notify: false });
  } else if (manualBoundaryPauseIndex > index) {
    setScheduleState({ manualBoundaryPauseIndex: manualBoundaryPauseIndex - 1 }, { notify: false });
  } else if (manualBoundaryPauseIndex >= mediaQueue.length) {
    setScheduleState({ manualBoundaryPauseIndex: -1 }, { notify: false });
  }
  if (previewCueIndex === index) {
    setScheduleState({ previewCueIndex: -1 }, { notify: false });
    stopPreviewAudioCue();
    clearVideoPreviewCueOverlay();
    // The removed item was the cue, so the cue is gone — hand the
    // countdown overlay back to the live media (image: hidden;
    // audio/video: repainted with live time).
    restoreCountdownForLiveMedia();
    syncPlayPauseIconToControlMedia();
  } else if (previewCueIndex > index) {
    setScheduleState({ previewCueIndex: previewCueIndex - 1 }, { notify: false });
    // Keep the cue overlay's index in sync with the shifted cue index so
    // isVideoPreviewCueActive() keeps recognising the loaded overlay as
    // the still-active cue after the surrounding queue shrinks.
    if (previewCueVideoIndex > index) setScheduleState({ previewCueVideoIndex: previewCueVideoIndex - 1 }, { notify: false });
  } else if (previewCueIndex >= mediaQueue.length) setScheduleState({ previewCueIndex: -1 }, { notify: false });
  syncMediaLoopState({ notify: false });
  if (liveAudioItem && liveAudioItem !== removedItem) {
    refreshLiveAudioControls();
    syncPreviewAudioTrackState();
  }
  if (mediaQueue.length === 0) {
    resetPreviewSurfaceToEmptyState();
  }
  renderQueue();
  // Removing the cued item (or a neighbour of the live item) changes what
  // "Next" means on stage; the refresh dedupes, so it's a no-op otherwise.
  void refreshStageNotesForLiveItem().catch(() => {});
  if (
    removedCurrentItem &&
    currentMode === MEDIAPLAYER &&
    mediaQueue.length > 0 &&
    !isQueuePresentationActive()
  ) {
    const previewIndex =
      currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length
        ? currentQueueIndex
        : 0;
    const previewItem = mediaQueue[previewIndex];
    const loadToken = nextPreviewLoadToken();
    void loadQueueItemIntoControlWindow(previewItem, {
      previewLoadToken: loadToken,
    }).catch(
      (err) => console.error(err),
    );
  }
  saveMediaFile();
}

function moveQueueItemOutOfSection(index) {
  if (!queueIndexInRange(index) || isQueueItemSection(mediaQueue[index])) return false;
  const sectionIndex = scheduleSectionIndexesForItems(mediaQueue)[index];
  if (sectionIndex < 0) return false;
  reorderQueueEntriesAtInsertIndex(
    index,
    scheduleSectionEndIndex(mediaQueue, sectionIndex),
    {
      forceSingle: true,
      destinationGroupId: null,
    },
  );
  return true;
}

function setQueueItemAutoAdvance(index, autoAdvanceEnabled, options = {}) {
  if (index < 0 || index >= mediaQueue.length) return;
  const nextAutoAdvanceEnabled = autoAdvanceEnabled !== false;
  const wasAutoAdvanceEnabled = mediaQueue[index].autoAdvance !== false;
  if (wasAutoAdvanceEnabled === nextAutoAdvanceEnabled) {
    updateQueueStartControls();
    return;
  }
  mediaQueue[index].autoAdvance = nextAutoAdvanceEnabled;
  renderQueue();
  schedulePptxThumbnailRefresh();
  saveMediaFile();
  if (nextAutoAdvanceEnabled && options.resumeIfReady === true) {
    void resumeQueueFromManualBoundaryIfReady(index).catch((err) =>
      console.error("Failed to resume queue after auto-advance toggle:", err),
    );
  }
}

function toggleQueueItemAutoAdvance(index) {
  if (index < 0 || index >= mediaQueue.length) return;
  setQueueItemAutoAdvance(index, mediaQueue[index].autoAdvance === false, {
    resumeIfReady: true,
  });
}

function hideScheduleSongContextMenu() {
  document.getElementById("scheduleSongContextMenu")?.setAttribute("hidden", "");
}

function hideScheduleSectionContextMenu() {
  document.getElementById("scheduleSectionContextMenu")?.setAttribute("hidden", "");
}

function ensureScheduleSongContextMenu() {
  let menu = document.getElementById("scheduleSongContextMenu");
  if (menu) return menu;

  menu = document.createElement("div");
  menu.id = "scheduleSongContextMenu";
  menu.className = "song-context-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `
    <button type="button" role="menuitem" data-schedule-song-action="edit">Edit</button>
  `;

  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = event.target.closest("[data-schedule-song-action]");
    if (!button) return;
    const index = menu._queueIndex;
    hideScheduleSongContextMenu();
    if (button.getAttribute("data-schedule-song-action") !== "edit") return;
    const item = mediaQueue[index];
    if (!item || !["song", "deck"].includes(item.type)) return;
    const previewLoad = loadQueueItemIntoPreviewCue(index);
    // The loader claims its token synchronously, including for a live item.
    const token = previewLoadToken;
    void previewLoad
      .then(() => {
        if (
          !isCurrentPreviewLoad(token) ||
          !mediaQueue.includes(item) ||
          mediaQueue[selectedQueueAnchorIndex] !== item
        ) return;
        const song = currentWorkspaceSongDeck || currentWorkspaceSong;
        if (song) return openSongEditor(song);
      })
      .catch((error) => {
        if (!isCurrentPreviewLoad(token) || !mediaQueue.includes(item)) return;
        console.error("Failed to open scheduled song editor:", error);
        showGnomeToast("Failed to open song editor");
      });
  });

  document.body.appendChild(menu);
  if (document.body.dataset.scheduleSongContextMenuBound !== "1") {
    document.body.dataset.scheduleSongContextMenuBound = "1";
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target.closest?.("#scheduleSongContextMenu")) return;
        hideScheduleSongContextMenu();
      },
      true,
    );
    window.addEventListener("resize", hideScheduleSongContextMenu);
    window.addEventListener("scroll", hideScheduleSongContextMenu, true);
  }
  return menu;
}

function showScheduleSongContextMenu(event, index) {
  event.preventDefault();
  event.stopPropagation();
  hideScheduleBibleContextMenu();
  hideScheduleSectionContextMenu();
  const menu = ensureScheduleSongContextMenu();
  menu._queueIndex = index;
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const menuRect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(event.clientX, window.innerWidth - menuRect.width - 8));
  const top = Math.max(8, Math.min(event.clientY, window.innerHeight - menuRect.height - 8));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  attachScheduleMenuItems(menu, index);
}

function ensureScheduleSectionContextMenu() {
  let menu = document.getElementById("scheduleSectionContextMenu");
  if (menu) return menu;

  menu = document.createElement("div");
  menu.id = "scheduleSectionContextMenu";
  menu.className = "song-context-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `
    <button type="button" role="menuitem" data-schedule-section-action="rename">Rename</button>
    <button type="button" role="menuitem" data-schedule-section-action="toggle">Collapse</button>
    <button type="button" role="menuitem" data-schedule-section-action="move-up">Move Up</button>
    <button type="button" role="menuitem" data-schedule-section-action="move-down">Move Down</button>
    <div class="song-context-menu__separator" role="separator"></div>
    <button type="button" role="menuitem" data-schedule-section-action="remove" class="song-context-menu__destructive" title="Remove the group and keep its items in the schedule">Remove Group</button>
  `;

  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = event.target.closest("[data-schedule-section-action]");
    if (!button) return;
    const index = menu._queueIndex;
    const action = button.getAttribute("data-schedule-section-action");
    hideScheduleSectionContextMenu();
    if (!queueIndexInRange(index) || !isQueueItemSection(mediaQueue[index])) return;
    if (action === "rename") {
      void renameScheduleSection(index);
    } else if (action === "toggle") {
      toggleScheduleSectionCollapsed(index);
    } else if (action === "move-up") {
      moveScheduleSection(index, "up");
    } else if (action === "move-down") {
      moveScheduleSection(index, "down");
    } else if (action === "remove") {
      removeFromQueue(index);
    }
  });

  document.body.appendChild(menu);
  if (document.body.dataset.scheduleSectionContextMenuBound !== "1") {
    document.body.dataset.scheduleSectionContextMenuBound = "1";
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target.closest?.("#scheduleSectionContextMenu")) return;
        hideScheduleSectionContextMenu();
      },
      true,
    );
    window.addEventListener("resize", hideScheduleSectionContextMenu);
    window.addEventListener("scroll", hideScheduleSectionContextMenu, true);
  }
  return menu;
}

function showScheduleSectionContextMenu(event, index, options = {}) {
  event.preventDefault();
  event.stopPropagation();
  hideScheduleBibleContextMenu();
  hideScheduleSongContextMenu();
  const menu = ensureScheduleSectionContextMenu();
  menu._queueIndex = index;
  const toggleButton = menu.querySelector('[data-schedule-section-action="toggle"]');
  if (toggleButton) {
    toggleButton.textContent = mediaQueue[index]?.collapsed === true ? "Expand" : "Collapse";
    toggleButton.disabled = sectionItemCount(index) === 0;
  }
  const moveUpButton = menu.querySelector('[data-schedule-section-action="move-up"]');
  const moveDownButton = menu.querySelector('[data-schedule-section-action="move-down"]');
  if (moveUpButton) {
    moveUpButton.disabled = adjacentScheduleBlockTargetIndex(index, "up") < 0;
  }
  if (moveDownButton) {
    moveDownButton.disabled = adjacentScheduleBlockTargetIndex(index, "down") < 0;
  }
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const menuRect = menu.getBoundingClientRect();
  const anchorRect = options.anchorElement?.getBoundingClientRect?.();
  const requestedLeft = anchorRect ? anchorRect.right - menuRect.width : event.clientX;
  const requestedTop = anchorRect ? anchorRect.bottom + 4 : event.clientY;
  const left = Math.max(8, Math.min(requestedLeft, window.innerWidth - menuRect.width - 8));
  const top = Math.max(8, Math.min(requestedTop, window.innerHeight - menuRect.height - 8));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  attachScheduleMenuItems(menu, index);
}

async function resumeQueueFromManualBoundaryIfReady(index) {
  if (
    manualBoundaryPauseIndex !== index ||
    isQueuePlaying ||
    isPlaying ||
    index < 0 ||
    index >= mediaQueue.length ||
    currentQueueIndex !== index ||
    mediaQueue[index]?.autoAdvance === false
  ) {
    return;
  }

  setScheduleState({ manualBoundaryPauseIndex: -1 }, { notify: false });
  setPlaybackState({ isQueuePlaying: true });
  notifyPresentationChanged();
  setPlaybackState({ isPlaying: true });
  notifyPresentationChanged();
  updateDynUI();
  renderQueue();
  const item = mediaQueue[index];
  const transitionToken = audiencePlaybackCoordinator.begin(item, {
    startTime: queueItemCueStartTime(item),
  });
  try {
    const started = await playCurrentQueueItem({
      preservePreviewSeek: false,
      startTime: queueItemCueStartTime(item),
      transitionToken,
    });
    if (!audiencePlaybackCoordinator.owns(transitionToken)) return;
    if (started) audiencePlaybackCoordinator.complete(transitionToken);
    else audiencePlaybackCoordinator.cancel();
  } catch (error) {
    if (audiencePlaybackCoordinator.owns(transitionToken)) {
      audiencePlaybackCoordinator.cancel();
    }
    throw error;
  }
}

function installMediaQueueListDelegation() {
  const list = document.getElementById("mediaQueueList");
  if (!list || list.dataset.queueDelegation === "1") return;
  list.dataset.queueDelegation = "1";
  document.getElementById("undoSchedule")?.addEventListener("click", () => restoreScheduleOrder(undoRows, redoRows));
  document.getElementById("redoSchedule")?.addEventListener("click", () => restoreScheduleOrder(redoRows, undoRows));
  list.addEventListener("click", event => {
    const starter = event.target.closest("[data-start]");
    if (starter) document.getElementById(starter.dataset.start)?.click();
  });
  const scheduleDropRoot = list.closest(".queue-section") || list;
  const queueRowActionSelector =
    "[data-queue-remove], [data-queue-ungroup], [data-queue-reload-update], [data-queue-keep-update], [data-queue-apply-update], [data-queue-section-toggle], [data-queue-section-menu], [data-queue-note-edit]";
  list.addEventListener("contextmenu", (event) => {
    if (event.target.closest(queueRowActionSelector)) return;
    const row = event.target.closest(".queue-item[data-queue-index]");
    if (!row || !list.contains(row)) return;
    const index = Number.parseInt(row.getAttribute("data-queue-index"), 10);
    if (!queueIndexInRange(index)) return;
    cancelPendingQueueItemActivation();
    lastQueueItemClick = null;
    if (!selectedQueueItems.has(mediaQueue[index])) {
      setSelectedQueueAnchor(index, { explicit: true });
      updateQueueSelectionVisual();
    }
    const clickedItem = mediaQueue[index];
    const selectedItems =
      selectedQueueItems.size > 1 && selectedQueueItems.has(clickedItem)
        ? mediaQueue.filter((entry) => selectedQueueItems.has(entry))
        : [clickedItem];
    if (selectedItems.length > 1) {
      if (selectedItems.every((entry) => isQueueItemBible(entry))) {
        showScheduleBibleContextMenu(event, index);
        attachScheduleMenuItems(document.getElementById("scheduleBibleContextMenu"), index);
      } else {
        showScheduleItemContextMenu(event, index, { multi: true, selectedItems });
        attachScheduleMenuItems(document.getElementById("scheduleItemContextMenu"), index);
      }
      return;
    }
    if (isQueueItemBible(clickedItem)) {
      showScheduleBibleContextMenu(event, index);
      attachScheduleMenuItems(document.getElementById("scheduleBibleContextMenu"), index);
    } else if (isQueueItemSection(clickedItem)) {
      showScheduleSectionContextMenu(event, index);
    } else if (["song", "deck"].includes(clickedItem?.type)) {
      showScheduleSongContextMenu(event, index);
    } else {
      showScheduleItemContextMenu(event, index);
      attachScheduleMenuItems(document.getElementById("scheduleItemContextMenu"), index);
    }
  });
  list.addEventListener("click", (e) => {
    const noteEditTarget = e.target.closest("[data-queue-note-edit]");
    if (noteEditTarget && list.contains(noteEditTarget)) {
      e.preventDefault();
      cancelPendingQueueItemActivation();
      lastQueueItemClick = null;
      openScheduleNoteEditor(
        Number.parseInt(noteEditTarget.getAttribute("data-queue-note-edit"), 10),
      );
      return;
    }
    const sectionMenuButton = e.target.closest("[data-queue-section-menu]");
    if (sectionMenuButton && list.contains(sectionMenuButton)) {
      e.preventDefault();
      const index = Number.parseInt(
        sectionMenuButton.getAttribute("data-queue-section-menu"),
        10,
      );
      if (!queueIndexInRange(index) || !isQueueItemSection(mediaQueue[index])) return;
      setSelectedQueueAnchor(index, { explicit: true });
      updateQueueSelectionVisual();
      showScheduleSectionContextMenu(e, index, { anchorElement: sectionMenuButton });
      return;
    }
    const sectionToggle = e.target.closest("[data-queue-section-toggle]");
    if (sectionToggle && list.contains(sectionToggle)) {
      e.preventDefault();
      toggleScheduleSectionCollapsed(
        Number.parseInt(sectionToggle.getAttribute("data-queue-section-toggle"), 10),
      );
      return;
    }
    const ungroupButton = e.target.closest("[data-queue-ungroup]");
    if (ungroupButton && list.contains(ungroupButton)) {
      e.preventDefault();
      moveQueueItemOutOfSection(
        Number.parseInt(ungroupButton.getAttribute("data-queue-ungroup"), 10),
      );
      return;
    }
    const keepUpdateBtn = e.target.closest("[data-queue-keep-update]");
    if (keepUpdateBtn && list.contains(keepUpdateBtn)) {
      e.preventDefault();
      keepPendingMediaUpdate(
        Number.parseInt(keepUpdateBtn.getAttribute("data-queue-keep-update"), 10),
      );
      return;
    }
    const reloadUpdateBtn = e.target.closest(
      "[data-queue-reload-update], [data-queue-apply-update]",
    );
    if (reloadUpdateBtn && list.contains(reloadUpdateBtn)) {
      e.preventDefault();
      const rawIndex =
        reloadUpdateBtn.getAttribute("data-queue-reload-update") ??
        reloadUpdateBtn.getAttribute("data-queue-apply-update");
      void approvePendingMediaUpdate(Number.parseInt(rawIndex, 10));
      return;
    }
    const removeBtn = e.target.closest("[data-queue-remove]");
    if (removeBtn && list.contains(removeBtn)) {
      e.preventDefault();
      removeFromQueue(
        Number.parseInt(removeBtn.getAttribute("data-queue-remove"), 10),
      );
      return;
    }
    if (ignoreNextQueueItemClick || performance.now() < ignoreQueueItemClicksUntil) {
      return;
    }
    const row = e.target.closest(".queue-item[data-queue-index]");
    if (!row || !list.contains(row)) return;
    const idx = Number.parseInt(row.getAttribute("data-queue-index"), 10);
    if (Number.isNaN(idx)) return;
    const item = mediaQueue[idx];
    const toggleSelection = e.ctrlKey || e.metaKey;
    const extendSelection = e.shiftKey;
    const clickTime = performance.now();
    const isRepeatedItemClick = Boolean(
      document.getElementById("doubleClickLive")?.checked &&
        !extendSelection &&
        !toggleSelection &&
        !isQueueItemSection(item) &&
        lastQueueItemClick?.item === item &&
        clickTime - lastQueueItemClick.time <= SCHEDULE_DOUBLE_CLICK_WINDOW_MS,
    );
    if (extendSelection) {
      extendQueueSelectionTo(idx, { additive: toggleSelection });
    } else if (toggleSelection) {
      toggleQueueSelectionAt(idx);
    } else {
      setSelectedQueueAnchor(idx, { explicit: true });
    }
    updateQueueSelectionVisual();
    if (extendSelection || toggleSelection) {
      e.preventDefault();
      cancelPendingQueueItemActivation();
      lastQueueItemClick = null;
      row.focus?.({ preventScroll: true });
      return;
    }
    if (isQueueItemSection(item)) {
      e.preventDefault();
      cancelPendingQueueItemActivation();
      lastQueueItemClick = null;
      return;
    }
    if (isRepeatedItemClick) {
      e.preventDefault();
      cancelPendingQueueItemActivation();
      lastQueueItemClick = null;
      requestQueueItemLiveFromDoubleClick(idx);
      return;
    }
    lastQueueItemClick = { item, time: clickTime };
    if (e.detail > 1 && document.getElementById("doubleClickLive")?.checked) {
      cancelPendingQueueItemActivation();
      return;
    }
    cancelPendingQueueItemActivation();
    const activationItem = item;
    const previewSelection = () => {
      queueItemClickTimer = null;
      const activationIndex = mediaQueue.indexOf(activationItem);
      if (activationIndex < 0) return;
      void onQueueItemActivate(activationIndex).catch((error) => {
        console.error("Failed to load the selected schedule item:", error);
        showGnomeToast(error?.message || "Could not load the selected schedule item");
      });
    };
    if (document.getElementById("doubleClickLive")?.checked) {
      queueItemClickTimer = window.setTimeout(previewSelection, 220);
    } else {
      previewSelection();
    }
  });

  list.addEventListener("keydown", (event) => {
    if (event.target.closest("button")) return;
    const row = event.target.closest(".queue-item[data-queue-index]");
    if (!row || !list.contains(row)) return;
    const index = Number.parseInt(row.getAttribute("data-queue-index"), 10);
    if (!queueIndexInRange(index)) return;
    const isSection = isQueueItemSection(mediaQueue[index]);
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      cancelPendingQueueItemActivation();
      lastQueueItemClick = null;
      selectAllVisibleQueueItems();
      updateQueueSelectionVisual();
      return;
    }
    if (mod && !event.altKey && event.key === " ") {
      event.preventDefault();
      cancelPendingQueueItemActivation();
      lastQueueItemClick = null;
      toggleQueueSelectionAt(index);
      updateQueueSelectionVisual();
      return;
    }
    const direction = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    const isBoundaryKey = event.key === "Home" || event.key === "End";
    if (
      direction ||
      (isBoundaryKey && !event.altKey) ||
      (!isSection && !mod && !event.shiftKey && ["Enter", " "].includes(event.key))
    ) {
      event.preventDefault();
      cancelPendingQueueItemActivation();
      lastQueueItemClick = null;
      if (event.altKey && direction) {
        const item = mediaQueue[index];
        if (isSection) moveScheduleSection(index, direction < 0 ? "up" : "down");
        else if (direction < 0 && index > 0) {
          const adjacent = mediaQueue[index - 1];
          const prevGroupId = isQueueItemSection(adjacent)
            ? (index >= 2
              ? (isQueueItemSection(mediaQueue[index - 2]) ? mediaQueue[index - 2].id : mediaQueue[index - 2].groupId || null)
              : null)
            : (adjacent.groupId || null);
          const prevGroup = prevGroupId
            ? mediaQueue.find(entry => isQueueItemSection(entry) && entry.id === prevGroupId)
            : null;
          if (prevGroup?.collapsed) {
            const groupIdx = mediaQueue.indexOf(prevGroup);
            const beforeGroup = groupIdx > 0 ? mediaQueue[groupIdx - 1] : null;
            const beforeGroupSection = beforeGroup && !isQueueItemSection(beforeGroup) && beforeGroup.groupId
              ? mediaQueue.find(entry => isQueueItemSection(entry) && entry.id === beforeGroup.groupId)
              : null;
            const destinationGroupId = !beforeGroup
              ? null
              : isQueueItemSection(beforeGroup)
                ? (beforeGroup.collapsed ? null : beforeGroup.id)
                : (beforeGroupSection?.collapsed ? null : beforeGroup.groupId || null);
            reorderQueueEntriesAtInsertIndex(index, groupIdx, {
              forceSingle: true, keyboard: true, destinationGroupId,
            });
          } else {
            reorderQueueEntriesAtInsertIndex(index, index - 1, {
              forceSingle: true, keyboard: true, destinationGroupId: prevGroupId,
            });
          }
        } else if (direction > 0 && queueIndexInRange(index + 1)) {
          const adjacent = mediaQueue[index + 1];
          if (isQueueItemSection(adjacent) && adjacent.collapsed) {
            const endIdx = scheduleSectionEndIndex(mediaQueue, index + 1);
            reorderQueueEntriesAtInsertIndex(index, endIdx, {
              forceSingle: true, keyboard: true, destinationGroupId: null,
            });
          } else {
            reorderQueueEntriesAtInsertIndex(index, index + 2, {
              forceSingle: true, keyboard: true,
              destinationGroupId: isQueueItemSection(adjacent) ? adjacent.id : adjacent.groupId || null,
            });
          }
        }
        list.querySelector('[data-queue-index="' + mediaQueue.indexOf(item) + '"]')?.focus();
        return;
      }
      const rows = [...list.querySelectorAll(".queue-item[data-queue-index]")];
      const currentPos = rows.indexOf(row);
      const targetPos = event.key === "Home"
        ? 0
        : event.key === "End"
          ? rows.length - 1
          : currentPos + direction;
      const next = rows[targetPos];
      if (!next) return;
      const idx = Number(next.dataset.queueIndex);
      if (event.shiftKey) {
        if (!queueIndexInRange(queueSelectionRangeAnchorIndex)) {
          setScheduleState({ queueSelectionRangeAnchorIndex: index }, { notify: false });
        }
        extendQueueSelectionTo(idx, { additive: mod });
        updateQueueSelectionVisual();
        next.focus();
        return;
      }
      if (mod) {
        next.focus();
        return;
      }
      setSelectedQueueAnchor(idx, { explicit: true });
      updateQueueSelectionVisual();
      next.focus();
      if (!isQueueItemSection(mediaQueue[idx])) {
        void onQueueItemActivate(idx, { quietDisabled: Boolean(direction || isBoundaryKey) }).catch(console.error);
      }
      return;
    }
    if (!isSection) return;
    if (event.key === "F2") {
      event.preventDefault();
      void renameScheduleSection(index);
    } else if ((event.key === "Enter" || event.key === " ") && sectionItemCount(index) > 0) {
      event.preventDefault();
      toggleScheduleSectionCollapsed(index);
    } else if (
      event.key === "ArrowLeft" &&
      sectionItemCount(index) > 0 &&
      mediaQueue[index].collapsed !== true
    ) {
      event.preventDefault();
      setScheduleSectionCollapsed(index, true);
    } else if (
      event.key === "ArrowRight" &&
      sectionItemCount(index) > 0 &&
      mediaQueue[index].collapsed === true
    ) {
      event.preventDefault();
      setScheduleSectionCollapsed(index, false);
    }
  });

  list.addEventListener("dblclick", (e) => {
    if (e.target.closest(queueRowActionSelector)) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (!document.getElementById("doubleClickLive")?.checked && !e.target.closest(".queue-item--section")) return;
    cancelPendingQueueItemActivation();
    const row = e.target.closest(".queue-item[data-queue-index]");
    if (!row || !list.contains(row)) return;
    const idx = Number.parseInt(row.getAttribute("data-queue-index"), 10);
    if (Number.isNaN(idx)) return;
    setSelectedQueueAnchor(idx, { explicit: true });
    updateQueueSelectionVisual();
    if (isQueueItemSection(mediaQueue[idx])) {
      toggleScheduleSectionCollapsed(idx);
      return;
    }
    lastQueueItemClick = null;
    requestQueueItemLiveFromDoubleClick(idx);
  });

  list.addEventListener("dragstart", (e) => {
    const row = e.target.closest(".queue-item[data-queue-index]");
    if (!row || !list.contains(row)) return;
    cancelPendingQueueItemActivation();
    lastQueueItemClick = null;
    if (e.target.closest(queueRowActionSelector)) {
      e.preventDefault();
      return;
    }
    e.stopPropagation();
    const idx = Number.parseInt(row.getAttribute("data-queue-index"), 10);
    if (Number.isNaN(idx)) return;
    const selectionContainsSection = [...selectedQueueItems].some((item) =>
      isQueueItemSection(item),
    );
    if (
      !selectedQueueItems.has(mediaQueue[idx]) ||
      isQueueItemSection(mediaQueue[idx]) ||
      selectionContainsSection
    ) {
      setSelectedQueueAnchor(idx, { explicit: true });
    }
    updateQueueSelectionVisual();
    queueDragFromIndex = idx;
    e.dataTransfer.setData("application/x-queue-index", String(idx));
    e.dataTransfer.setData("text/plain", String(idx));
    e.dataTransfer.effectAllowed = "move";
    list.querySelectorAll(".queue-item[data-queue-index]").forEach((queueRow) => {
      const queueIndex = Number.parseInt(queueRow.getAttribute("data-queue-index"), 10);
      if (selectedQueueItems.has(mediaQueue[queueIndex])) {
        queueRow.classList.add("queue-item-dragging");
      }
    });
  });

  list.addEventListener("dragend", (e) => {
    queueDragFromIndex = -1;
    hideQueueDropIndicator();
    list.querySelectorAll(".queue-item-dragging").forEach((el) => {
      el.classList.remove("queue-item-dragging");
    });
    list.querySelectorAll(".queue-item-drag-over").forEach((el) => {
      el.classList.remove("queue-item-drag-over");
    });
  });

  scheduleDropRoot.addEventListener("dragover", (e) => {
    const hasInternalQueueDrag = queueDragFromIndex >= 0;
    const hasSongDrag = Boolean(songDragSongId);
    const hasMediaLibraryDrag = mediaLibraryDragIsActive(e.dataTransfer);
    const hasBibleVerseDrag =
      Boolean(bibleVerseDragPayload) ||
      dataTransferHasType(e.dataTransfer, BIBLE_VERSE_DRAG_MIME);
    if ((hasSongDrag || hasBibleVerseDrag || hasMediaLibraryDrag) && !hasInternalQueueDrag) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      list.querySelectorAll(".queue-item-drag-over").forEach((el) => {
        el.classList.remove("queue-item-drag-over");
      });
      updateQueueDropIndicator(list, queueDropPlacementFromEvent(list, e));
      return;
    }
    if (
      !hasInternalQueueDrag &&
      e.dataTransfer?.types &&
      Array.from(e.dataTransfer.types).includes("Files")
    ) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      list.querySelectorAll(".queue-item-drag-over").forEach((el) => {
        el.classList.remove("queue-item-drag-over");
      });
      updateQueueDropIndicator(list, queueDropPlacementFromEvent(list, e));
      return;
    }
    if (!hasInternalQueueDrag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    list.querySelectorAll(".queue-item-drag-over").forEach((el) => {
      el.classList.remove("queue-item-drag-over");
    });
    updateQueueDropIndicator(
      list,
      queueDropPlacementFromEvent(list, e, {
        sectionBlock: isQueueItemSection(mediaQueue[queueDragFromIndex]),
        allowBeforeSection: !isQueueItemSection(mediaQueue[queueDragFromIndex]),
      }),
      { verb: "Move" },
    );
  });

  scheduleDropRoot.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget || !scheduleDropRoot.contains(e.relatedTarget)) {
      hideQueueDropIndicator();
    }
    const row = e.target.closest(".queue-item[data-queue-index]");
    if (
      row &&
      list.contains(row) &&
      typeof e.relatedTarget === "object" &&
      e.relatedTarget &&
      !row.contains(e.relatedTarget)
    ) {
      row.classList.remove("queue-item-drag-over");
    }
  });

  scheduleDropRoot.addEventListener("drop", async (e) => {
    const scheduleAtDrop = mediaQueue;
    const projectAtDrop = currentProjectGuid;
    const dropStillTargetsSchedule = () =>
      mediaQueue === scheduleAtDrop && currentProjectGuid === projectAtDrop;
    const hasInternalQueueDrag = queueDragFromIndex >= 0;
    const droppedSongId = songDragSongId;
    const droppedBibleVersePayload = bibleVerseDragPayloadFromDataTransfer(e.dataTransfer);
    const droppedMediaLibraryItemId = mediaLibraryItemIdFromDataTransfer(e.dataTransfer);
    if (droppedMediaLibraryItemId && !hasInternalQueueDrag) {
      e.preventDefault();
      e.stopPropagation();
      const placement = queueDropPlacementFromEvent(list, e);
      hideQueueDropIndicator();
      try {
        const item = await resolveMediaLibraryDragItem(droppedMediaLibraryItemId);
        if (!dropStillTargetsSchedule()) return;
        if (!item?.localPath || item.availability !== "available") {
          showGnomeToast("This media item is not available");
          return;
        }
        const insertIndex = resolveQueueDropInsertIndex(placement);
        applyDroppedMediaPaths([item.localPath], {
          insertIndex,
          destinationGroupId: scheduleGroupIdForDropPlacement(placement),
          preserveWorkspace: true,
        });
      } catch (err) {
        console.error("Failed to schedule Media item:", err);
        showGnomeToast("Failed to add media to the schedule");
      }
      return;
    }
    if (droppedSongId && !hasInternalQueueDrag) {
      e.preventDefault();
      e.stopPropagation();
      const placement = queueDropPlacementFromEvent(list, e);
      hideQueueDropIndicator();
      clearSongDragVisualState();
      try {
        const song = await songsAPI.get(droppedSongId);
        if (!dropStillTargetsSchedule()) return;
        const entry = buildSongQueueEntryFromDeck({
          deck: song,
          render: renderStateForLibrarySong(song),
        });
        if (!entry) return;
        invalidateQueueUndoToastAfterMutation();
        insertQueueEntriesAt([entry], resolveQueueDropInsertIndex(placement), {
          destinationGroupId: scheduleGroupIdForDropPlacement(placement),
        });
        renderQueue();
        saveMediaFile();
        showGnomeToast(`Scheduled ${entry.name}`);
      } catch (err) {
        console.error("Failed to schedule dropped song:", err);
        showGnomeToast("Failed to schedule song");
      }
      return;
    }
    if (droppedBibleVersePayload && !hasInternalQueueDrag) {
      e.preventDefault();
      e.stopPropagation();
      const placement = queueDropPlacementFromEvent(list, e);
      hideQueueDropIndicator();
      clearBibleVerseDragVisualState();
      if (!bibleUiEnabled) {
        showGnomeToast("Bible items are disabled in Preferences");
        return;
      }
      try {
        const entries = await queueEntriesForBibleVerseDragPayload(droppedBibleVersePayload);
        if (!dropStillTargetsSchedule()) return;
        if (!entries.length) {
          showGnomeToast("No Bible verses found");
          return;
        }
        invalidateQueueUndoToastAfterMutation();
        insertQueueEntriesAt(entries, resolveQueueDropInsertIndex(placement), {
          destinationGroupId: scheduleGroupIdForDropPlacement(placement),
        });
        renderQueue();
        saveMediaFile();
        showGnomeToast(
          entries.length > 1
            ? `Scheduled ${entries.length} Bible slides`
            : `Scheduled ${entries[0]?.name || "Bible text"}`,
        );
      } catch (err) {
        console.error("Failed to schedule dropped Bible verses:", err);
        showGnomeToast("Failed to schedule Bible verses");
      }
      return;
    }
    if (hasInternalQueueDrag) {
      e.preventDefault();
      e.stopPropagation();
      const from = queueDragFromIndex;
      const placement = queueDropPlacementFromEvent(list, e, {
        sectionBlock: isQueueItemSection(mediaQueue[from]),
        allowBeforeSection: !isQueueItemSection(mediaQueue[from]),
      });
      hideQueueDropIndicator();
      list.querySelectorAll(".queue-item-drag-over").forEach((el) => {
        el.classList.remove("queue-item-drag-over");
      });
      queueDragFromIndex = -1;
      if (Number.isNaN(from)) return;
      if (isQueueItemSection(mediaQueue[from])) {
        reorderQueueEntriesAtInsertIndex(from, placement.insertIndex);
      } else {
        reorderQueueEntriesAtInsertIndex(from, placement.insertIndex, {
          destinationGroupId: scheduleGroupIdForDropPlacement(placement),
        });
      }
      return;
    }

    const hasOSFiles =
      e.dataTransfer?.files?.length > 0 ||
      (e.dataTransfer?.types &&
        Array.from(e.dataTransfer.types).includes("Files"));
    if (hasOSFiles) {
      e.preventDefault();
      e.stopPropagation();
      const placement = queueDropPlacementFromEvent(list, e);
      hideQueueDropIndicator();
      list.querySelectorAll(".queue-item-drag-over").forEach((el) => {
        el.classList.remove("queue-item-drag-over");
      });
      const droppedProject = firstDroppedProjectPath(e.dataTransfer);
      if (droppedProject) {
        try {
          await openProjectByPath(droppedProject);
        } catch (err) {
          console.error("Failed to open dropped project:", err);
          showGnomeToast(["EMS_AUTOSAVE_FAILED", "EMS_PROJECT_SWITCH_BLOCKED"].includes(err?.code) ? err.message : "Failed to open project");
        }
        return;
      }
      const paths = await extractAndFilterDroppedMediaPaths(e.dataTransfer);
      if (!dropStillTargetsSchedule()) return;
      applyDroppedMediaPaths(paths, {
        insertIndex: resolveQueueDropInsertIndex(placement),
        destinationGroupId: scheduleGroupIdForDropPlacement(placement),
      });
      return;
    }
    // Neither internal queue drag nor OS file drop.
    list.querySelectorAll(".queue-item-drag-over").forEach((el) => {
      el.classList.remove("queue-item-drag-over");
    });
  });
}

function installQueueStartControls() {
  const controls = document.getElementById("queueStartControls");
  if (!controls || controls.dataset.queueStartBound === "1") return;
  controls.dataset.queueStartBound = "1";
  const seconds = document.getElementById("startSeconds");
  function applyStart(reset) {
    const index = Number.parseInt(controls.dataset.queueIndex, 10);
    if (!queueIndexInRange(index) || !queueItemSupportsCueStartTime(mediaQueue[index])) return;
    if (!reset && !seconds.reportValidity()) return;
    const start = reset ? 0 : seconds.value !== "" ? seconds.valueAsNumber :
      index === currentCueEditableQueueIndex() ? getPreviewControlMediaElement()?.currentTime : NaN;
    if (!Number.isFinite(start)) return showGnomeToast("Enter a start time in seconds");
    setCueStartTime(index, start, { seekPreview: true });
    seconds.value = "";
    showGnomeToast("Start set to " + formatCueTime(queueItemCueStartTime(mediaQueue[index])));
  }
  document.getElementById("setStart")?.addEventListener("click", () => applyStart(false));
  document.getElementById("resetStart")?.addEventListener("click", () => applyStart(true));
  seconds?.addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); applyStart(false); }
  });
  controls.addEventListener("click", (event) => {
    const button = event.target.closest("[data-queue-start-mode]");
    if (!button || !controls.contains(button)) return;
    event.preventDefault();
    const index = Number.parseInt(controls.dataset.queueIndex || "", 10);
    if (!queueIndexInRange(index)) return;
    setQueueItemAutoAdvance(index, button.getAttribute("data-queue-start-mode") === "auto");
  });
  installScheduleNoteEditor();
  if (!installQueueStartControls.liveProgressTimer) {
    installQueueStartControls.liveProgressTimer = window.setInterval(
      updateScheduleLiveProgress,
      250,
    );
  }
}

function installAddQueueSectionButton() {
  const button = document.getElementById("addQueueSectionBtn");
  if (!button || button.dataset.addSectionBound === "1") return;
  button.dataset.addSectionBound = "1";
  button.addEventListener("click", (event) => {
    event.preventDefault();
    void addScheduleSectionAfterSelection().catch((err) => {
      console.error("Failed to add schedule section:", err);
      showGnomeToast("Failed to add group");
    });
  });
}

export {
  applyDroppedMediaPaths,
  captureQueueInsertionPointAfterSelection,
  clearMediaQueue,
  enqueuePathsFromFilePicker,
  ensureQueueDropIndicator,
  ensureScheduleSongContextMenu,
  extendQueueSelectionTo,
  extractAndFilterDroppedMediaPaths,
  fallbackSelectedQueueIndex,
  hideScheduleSongContextMenu,
  ignoreNextQueueItemClick,
  ignoreQueueItemClicksUntil,
  insertQueueEntriesAt,
  installAddQueueSectionButton,
  installMediaQueueListDelegation,
  installQueueStartControls,
  nextPlayableQueueItemStageText,
  onClearMediaQueueClick,
  openScheduleNoteEditor,
  queueDragFromIndex,
  queueDropIndicator,
  queueDropInsertIndexFromEvent,
  queueInsertionIndexAfterSelection,
  queueItemClickTimer,
  recentlyAddedQueueItems,
  recentlyAddedQueueItemsTimer,
  removeFromQueue,
  renderQueue,
  reorderMediaQueue,
  reorderSelectedMediaQueue,
  resumeQueueFromManualBoundaryIfReady,
  revealNewQueueEntries,
  resolveQueueInsertionPoint,
  selectedQueueIndexForDisplay,
  selectedQueueIndexForInsertion,
  showScheduleSongContextMenu,
  toggleQueueItemAutoAdvance,
  updateClearQueueButtonState,
  updateQueueDropIndicator,
  updateQueueSelectionVisual,
  updateScheduleLiveProgress,
  updateQueueStartControls,
};
