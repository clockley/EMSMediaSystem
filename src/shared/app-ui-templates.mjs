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

/** Hidden host for the persistent <video id="preview"> across tab switches. */
import { lowerThirdPreviewMarkup } from "./lower-third-preview.mjs";

export const PREVIEW_STASH_ID = "previewStash";
/** Persistent panel shell under `#dyneForm` — built once so live playback survives UI refreshes. */
export const TAB_PANEL_MEDIA_ID = "tab-panel-media";
export const TAB_PANEL_STREAMS_ID = "tab-panel-streams";

function mediaLibraryWorkspaceMarkup() {
  return `
    <section id="mediaLibraryWorkspace" class="media-library" aria-label="Media">
      <aside id="mediaLibraryBrowsePane" class="media-library__browse" aria-label="Browse Media">
        <nav id="mediaLibrarySmartViews" class="media-library__nav" aria-label="Library views">
          <button type="button" class="is-active" data-media-source="all" aria-current="page">
            <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>
            <span>All Items</span><small id="mediaLibraryAllCount"></small>
          </button>
          <button type="button" data-media-source="recent">
            <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>
            <span>Recent</span>
          </button>
        </nav>
        <div class="media-library__source-heading">
          <span>Sources</span>
          <button id="mediaLibraryAddSourceCompactBtn" class="media-library__icon-button" type="button" aria-label="Add Media Folder" title="Add Media Folder">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>
          </button>
        </div>
        <nav id="mediaLibrarySources" class="media-library__nav media-library__sources" aria-label="Media sources"></nav>
        <div id="mediaLibraryIndexStatus" class="media-library__index-status" role="status" aria-live="polite" hidden></div>
      </aside>
      <div class="media-library__content">
        <header class="media-library__header">
          <button id="mediaLibraryBackBtn" class="media-library__icon-button media-library__back" type="button" aria-label="Back to Media sources">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10.5 3-5 5 5 5"/></svg>
          </button>
          <div class="media-library__title-block">
            <h1 id="mediaLibraryTitle">Media</h1>
            <span id="mediaLibraryResultSummary" aria-live="polite"></span>
          </div>
          <label class="media-library__search">
            <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>
            <input id="mediaLibrarySearch" type="search" placeholder="Search Media" autocomplete="off" aria-label="Search Media">
          </label>
          <button id="mediaLibraryCancelPickerBtn" class="pill-button secondary" type="button" hidden>Cancel</button>
          <button id="mediaLibraryAddSourceBtn" class="pill-button suggested-action" type="button">Add Media Folder</button>
        </header>
        <div id="mediaLibraryFilters" class="media-library__filters" role="group" aria-label="Media type filters">
          <button type="button" class="is-active" data-media-kind="" aria-pressed="true">All</button>
          <button type="button" data-media-kind="image" aria-pressed="false">Images</button>
          <button type="button" data-media-kind="video" aria-pressed="false">Video</button>
          <button type="button" data-media-kind="audio" aria-pressed="false">Audio</button>
          <button type="button" data-media-kind="presentation" aria-pressed="false">Presentations</button>
        </div>
        <div id="mediaLibraryQueryError" class="media-library__query-error" role="alert" hidden>
          <span>Media could not be loaded. The results below may be out of date.</span>
          <button id="mediaLibraryRetryQueryBtn" class="pill-button secondary" type="button">Retry</button>
        </div>
        <nav id="mediaLibraryFolderBar" class="media-library__folder-bar" aria-label="Location" hidden></nav>
        <div id="mediaLibraryItems" class="media-library__items" role="listbox" aria-label="Media items" tabindex="0"></div>
        <div id="mediaLibraryEmpty" class="media-library__empty" role="status" hidden>
          <svg viewBox="0 0 64 64" aria-hidden="true"><path d="M8 18a4 4 0 0 1 4-4h14l6 6h20a4 4 0 0 1 4 4v26H8z"/><path d="M24 35h16M32 27v16"/></svg>
          <strong id="mediaLibraryEmptyTitle">Add your media folders</strong>
          <span id="mediaLibraryEmptyDetail">Browse, preview, and schedule files without moving the originals.</span>
          <button id="mediaLibraryEmptyAction" type="button" class="pill-button suggested-action">Add Media Folder</button>
        </div>
      </div>
      <aside id="mediaLibraryDetails" class="media-library__details" aria-label="Media preview" hidden>
        <div class="media-library__inspect-bar">
          <button id="mediaLibraryLeaveInspectBtn" class="media-library__inspect-back" type="button" aria-label="Browse">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10.5 3-5 5 5 5"/></svg>
            <span>Browse</span>
          </button>
          <span class="media-library__inspect-actions">
            <button id="mediaLibraryShowNowBtn" type="button" class="pill-button suggested-action">Take Live</button>
            <button id="mediaLibraryAddScheduleBtn" type="button" class="pill-button secondary">Add to Schedule</button>
          </span>
          <button id="mediaLibraryCloseDetails" class="media-library__icon-button" type="button" aria-label="Close preview">×</button>
        </div>
        <div id="mediaLibraryPreview" class="media-library__preview"></div>
        <div id="mediaLibraryDetailsBody" class="media-library__details-body">
          <div class="media-library__details-copy">
            <h2 id="mediaLibraryDetailsName"></h2>
            <p id="mediaLibraryDetailsMeta"></p>
          </div>
        </div>
      </aside>
      <div id="mediaLibraryLiveRegion" class="visually-hidden" aria-live="polite"></div>
    </section>`;
}

export function generateDyneTabShellHTML() {
  return `<div id="${TAB_PANEL_MEDIA_ID}" class="tab-panel tab-panel--media"></div>`;
}

export function generateStreamsPanelHTML() {
  return `
    <div class="media-container">
        <div class="video-wrapper stream-preview-host" data-network-stream-active="false">
            <video id="streamRendererPreview" class="stream-renderer-preview" autoplay muted playsinline disablePictureInPicture hidden></video>
            <div id="streamPreviewEmptyState" class="stream-preview-empty-state" role="status" aria-live="polite">
                <svg class="stream-preview-empty-state__icon" viewBox="0 0 64 64" aria-hidden="true">
                    <rect x="12" y="14" width="40" height="28" rx="4" fill="none" stroke="currentColor" stroke-width="3"/>
                    <path d="M25 50h14M32 42v8" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
                    <path d="M22 28h8m4 0h8M24 34h16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" opacity="0.55"/>
                    <path d="M20 20l24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
                </svg>
                <span>No network streams loaded</span>
            </div>
        </div>
        <div class="control-panel">
            <div class="control-group">
                <span class="control-label">URL</span>
                <input type="url"
                       name="mdFile"
                       id="mdFile"
                       placeholder="Paste your video URL here..."
                       class="url-input"
                       accept="video/mp4,video/x-m4v,video/*,audio/x-m4a,audio/*">
            </div>

            <div class="control-group">
                <span class="control-label">Display</span>
                <select name="dspSelctStreams" id="dspSelctStreams" class="display-select">
                    <option value="">No Output</option>
                </select>
            </div>

            <div class="control-group">
                <span class="control-label">Volume</span>
                <div class="volume-control">
                    <input
                    id="volume-slider"
                    class="volume-slider"
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value="1"
                    >
                </div>
            </div>
        </div>
    </div>
    `;
}

export function generateMediaFormHTML() {
  return `
  <div class="media-container">
    <form onsubmit="return false;" class="control-panel control-panel--media">
      <!--
        Schedule is the dominant sidebar content per GNOME HIG adaptive guidance:
        primary task surface fills the space, secondary controls (output
        selector, switches) sit below in a collapsed expander so the schedule
        gets every spare pixel.
      -->
      <div class="queue-section">
        <div class="list-header">
          <span class="queue-section-title">Schedule</span>
          <span class="queue-section-actions">
            <button type="button" class="queue-header-button" id="undoSchedule" title="Undo schedule change (Ctrl+Z)" aria-label="Undo schedule change" disabled>↶</button>
            <button type="button" class="queue-header-button" id="redoSchedule" title="Redo schedule change (Ctrl+Y)" aria-label="Redo schedule change" disabled>↷</button>
            <button type="button" id="addQueueSectionBtn" class="queue-header-button" title="Add a group to the schedule" aria-label="Add schedule group">
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M7.25 2.5h1.5v4.75h4.75v1.5H8.75v4.75h-1.5V8.75H2.5v-1.5h4.75V2.5z"/></svg>
              <span>Group</span>
            </button>
          </span>
        </div>
        <div id="projectStatus">
          <div id="recoveryBanner" role="status" hidden>
            <span>Unsaved changes were recovered</span>
            <button type="button" id="recoverySave">Save As…</button>
          </div>
          <span id="autosaveStatus" role="alert" hidden>Autosave failed</span>
          <button type="button" id="retryAutosave" hidden>Retry</button>
        </div>
        <div id="mediaQueueList" class="boxed-list" role="list" aria-label="Schedule">
          <div class="list-placeholder">
            <span class="list-placeholder-title">No items scheduled</span>
            <span class="list-placeholder-hint">Add media, network items, or Bible text</span>
          </div>
        </div>
        <div id="queueStartControls" class="queue-start-controls queue-item-inspector" hidden>
          <div id="queueStartModeGroup" class="queue-start-controls__start">
            <span class="queue-start-controls__title">Start this item</span>
            <div class="queue-start-mode" role="group" aria-label="Start this item">
              <button type="button" class="queue-start-mode__button" data-queue-start-mode="manual" aria-pressed="true" title="Wait for Take Live">Manual</button>
              <button type="button" class="queue-start-mode__button" data-queue-start-mode="auto" aria-pressed="false" title="Start when the previous item finishes">After previous</button>
            </div>
          </div>
          <div id="startTimeControls" hidden>
            <label>Start (seconds) <input id="startSeconds" type="number" min="0" step="any" placeholder="Playhead"></label>
            <button type="button" id="setStart">Set Start</button>
            <button type="button" id="resetStart">Reset Start</button>
          </div>
          <div id="queueNoteEditor" class="queue-note-editor" data-expanded="false">
            <button type="button" id="queueNoteAddBtn" class="queue-note-editor__add" aria-keyshortcuts="N" title="Add a note for this item (N)">
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.25h9c.69 0 1.25.56 1.25 1.25v5.94c0 .33-.13.65-.37.88l-3.56 3.56c-.23.24-.55.37-.88.37H3.5c-.69 0-1.25-.56-1.25-1.25v-9.5c0-.69.56-1.25 1.25-1.25Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 5v5M5.5 7.5h5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
              <span id="queueNoteAddLabel">Add note</span>
              <kbd class="queue-note-editor__kbd" aria-hidden="true">N</kbd>
            </button>
            <div class="queue-note-editor__body">
              <div class="queue-note-editor__header">
                <label for="queueNoteInput" id="queueNoteLabel" class="queue-note-editor__label">Note</label>
                <span id="queueNoteStatus" class="queue-note-editor__status" role="status" aria-live="polite"></span>
              </div>
              <textarea id="queueNoteInput" class="queue-note-editor__input" rows="2" maxlength="2000" spellcheck="true" aria-describedby="queueNoteHint"></textarea>
              <div class="queue-note-editor__footer">
                <label class="queue-note-editor__stage" title="Show this note on the stage display for the worship team">
                  <input type="checkbox" id="queueNoteStageToggle">
                  <span>Show on stage display</span>
                </label>
                <span id="queueNoteCount" class="queue-note-editor__count" aria-hidden="true"></span>
              </div>
              <span id="queueNoteHint" class="visually-hidden">Saved automatically. Never shown to the audience. Press Escape when done.</span>
            </div>
          </div>
        </div>
      </div>

      <div class="live-heading" id="liveHeading" role="status">
        <strong>Live</strong><span id="nowPlayingLabel">Nothing live</span>
      </div>
      <div id="confidenceMonitor" class="confidence-monitor" aria-label="Confidence monitor">
        <div class="confidence-monitor__viewport">
          <section id="confidenceMonitorIdle" class="confidence-monitor__page confidence-monitor__idle" aria-label="No active outputs">
            <svg class="confidence-monitor__idle-icon" width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
              <rect x="4.5" y="6.5" width="23" height="16" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/>
              <path d="M11 26h10M16 22.5V26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              <path d="m11.5 12.5 9 4.5m0-4.5-9 4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
            </svg>
            <span id="confidenceIdleText">No active outputs</span>
          </section>
          <section id="confidenceAudiencePage" class="confidence-monitor__page" aria-label="Audience output" hidden>
            <video id="confidenceMonitorPreview" class="confidence-monitor__video" autoplay muted playsinline></video>
            <span class="confidence-monitor__label">Audience</span>
          </section>
          <section id="confidenceLowerThirdPage" class="confidence-monitor__page" aria-label="Lower third output" hidden>
            <video id="confidenceLowerThirdPreview" class="confidence-monitor__video" autoplay muted playsinline></video>
            <span class="confidence-monitor__label">Lower Third</span>
          </section>
          <section id="confidenceStagePage" class="confidence-monitor__page" aria-label="Stage output" hidden>
            <video id="confidenceStagePreview" class="confidence-monitor__video" autoplay muted playsinline></video>
            <span class="confidence-monitor__label">Stage</span>
          </section>
        </div>
        <div id="confidenceMonitorControls" class="confidence-monitor__controls" aria-label="Confidence monitor pages" hidden>
          <button type="button" id="confidenceMonitorPrevious" class="confidence-monitor__arrow confidence-monitor__arrow--previous" aria-label="Previous output">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>
          </button>
          <div id="confidenceMonitorDots" class="confidence-monitor__dots"></div>
          <button type="button" id="confidenceMonitorNext" class="confidence-monitor__arrow confidence-monitor__arrow--next" aria-label="Next output">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
          </button>
        </div>
        <button type="button" id="confidenceMonitorPopout" class="confidence-monitor__popout" aria-pressed="false" aria-label="Open larger Picture-in-Picture" title="Open larger Picture-in-Picture" hidden>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v14H4zM12 11h6v6h-6z"/></svg>
        </button>
      </div>
    </form>

    <div class="video-wrapper">
      <div class="preview-heading" id="previewHeading" hidden>
        <strong id="previewCaption">Preview</strong>
        <span id="upNextLabel" aria-live="polite">Select a schedule item</span>
        <button id="takeLiveCue" type="button" class="pill-button suggested-action" disabled>
          <span id="takeLiveCueLabel">Take Live</span>
        </button>
      </div>
      <div id="previewStack" class="preview-stack" data-active-surface="live">
        ${mediaLibraryWorkspaceMarkup()}
        <video id="preview" disablePictureInPicture></video>
        <!--
          Dedicated cue scrub element. The main #preview element used to be
          re-loaded with the cued media's src when the operator clicked a
          non-live queue item, which forcibly paused the live mirror. With
          a separate #previewCue overlay the main mirror keeps playing
          uninterrupted while the operator scrubs the cued item on top of
          it. Hidden by default; revealed only while a video cue is loaded.
        -->
        <!--
          controls is a boolean HTML attribute: any value (even "false") turns
          the native scrubber on. We omit the attribute entirely and re-assert
          native controls disabled in JS (see ensurePreviewCueVideoElement) so the
          operator never sees two scrubbers — the custom controls bar and the
          browser's stock <video> chrome — stacked on top of each other.
        -->
        <div id="audioPreviewInfo" hidden>
          <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
            <path d="M9 18V5l12-2v13M9 9l12-2"/><ellipse cx="6" cy="18" rx="3" ry="2.5"/><ellipse cx="18" cy="16" rx="3" ry="2.5"/>
          </svg>
          <strong></strong><span></span>
        </div>
        <video id="previewCue" class="preview-cue-overlay" disablePictureInPicture muted hidden></video>
        <div id="networkPreviewStatusOverlay" class="preview-stream-status" data-state="loading" role="status" aria-live="polite" hidden>
          <div class="preview-stream-status__spinner" aria-hidden="true"></div>
          <svg class="preview-stream-status__error-symbol" viewBox="0 0 96 96" aria-hidden="true">
            <circle cx="48" cy="48" r="34" fill="none" stroke="currentColor" stroke-width="6"/>
            <path d="M34 34l28 28M62 34L34 62" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
          </svg>
          <div id="networkPreviewStatusTitle" class="preview-stream-status__title"></div>
          <div id="networkPreviewStatusDetail" class="preview-stream-status__detail"></div>
        </div>
        
        <div id="songsWorkspace" class="songs-workspace" hidden>
          <aside class="songs-workspace__navigator" aria-label="Songs navigator">
            <div id="songDrafts" hidden></div>
            <div class="songs-workspace__browser-tools">
              <div class="songs-workspace__nav-header">
                <span class="songs-workspace__heading">Songs</span>
                <div class="songs-workspace__nav-actions">
                  <button type="button" id="importSongBtn" class="songs-icon-btn" title="Import songs" aria-label="Import songs">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h5.5L13 5v9.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-13z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9.5 1.5v3.5h3.5" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M1 8h5M4 5.5L6.5 8 4 10.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
                  </button>
                  <button type="button" id="newSongBtn" class="songs-icon-btn songs-icon-btn--suggested" title="New song" aria-label="New song">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                  </button>
                </div>
              </div>
              <div class="songs-search-field">
                <svg class="songs-search-field__icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 10.5L14 14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                <input type="text" id="songsSearchInput" placeholder="Search songs…" aria-label="Search songs">
                <button type="button" id="songsSearchClearBtn" class="songs-search-field__clear" aria-label="Clear search" hidden>
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M4 4l6 6M10 4l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                </button>
              </div>
              <div id="songsBulkActions" class="songs-bulk-actions" hidden>
                <span id="songsBulkCount" class="songs-bulk-actions__count">0 selected</span>
                <select id="songsBulkMoveFolder" aria-label="Move selected songs to folder">
                  <option value="">Move to folder…</option>
                  <option value="__unfiled__">Default</option>
                </select>
                <button type="button" id="songsBulkMoveBtn" class="pill-button">Move</button>
                <button type="button" id="songsBulkScheduleBtn" class="pill-button">Add to Schedule</button>
                <button type="button" id="songsBulkDeleteBtn" class="pill-button">Delete</button>
                <button type="button" id="songsBulkClearBtn" class="pill-button">Clear</button>
              </div>
              <div class="songs-folder-panel" aria-label="Song folders">
                <div class="songs-folder-panel__header">
                  <span class="songs-folder-panel__title">Folders</span>
                  <button type="button" id="newSongFolderBtn" class="songs-icon-btn songs-icon-btn--small" title="New folder" aria-label="New folder">
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M6 1v10M1 6h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                  </button>
                </div>
                <div id="songsFolderList" class="songs-folder-list" role="listbox" aria-label="Song folders"></div>
              </div>
            </div>
            <div id="songsList" class="songs-list" role="listbox">
               <span class="list-placeholder-title">No songs found</span>
            </div>
            <div id="songFolderPrompt" class="song-folder-prompt" hidden>
              <form id="songFolderPromptForm" class="song-folder-prompt__card">
                <label class="song-folder-prompt__label" for="songFolderPromptInput">New folder</label>
                <input type="text" id="songFolderPromptInput" class="song-folder-prompt__input" placeholder="Songbook or hymnal name" aria-label="Folder name" required>
                <div class="song-folder-prompt__actions">
                  <button type="button" id="songFolderPromptCancel" class="pill-button">Cancel</button>
                  <button type="submit" class="pill-button primary-action">Create</button>
                </div>
              </form>
            </div>
          </aside>
          <div id="songSidebarResizeHandle" class="song-sidebar-resize-handle" role="separator" aria-label="Resize songs navigator pane" aria-orientation="vertical" tabindex="0"></div>
          <section class="songs-workspace__main" aria-label="Songs preview">
             <div class="songs-workspace__toolbar">
               <span id="songsWorkspaceTitle" class="songs-workspace__title">Select a Song</span>
               <div class="songs-workspace__actions-end">
                 <label class="songs-folder-move-field">
                   <span class="visually-hidden">Move to folder</span>
                   <select id="songsMoveFolderSelect" aria-label="Move song to folder" disabled>
                     <option value="">Move to folder…</option>
                   </select>
                 </label>
                 <div class="songs-workspace__btn-group">
                   <button type="button" id="songsShowNowBtn" class="songs-action-btn songs-action-btn--suggested" disabled title="Present this song on the audience display">
                     <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1 3h14v9H1z" stroke="currentColor" stroke-width="1.4"/><path d="M5 14h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M6.5 6l4 2.5-4 2.5z" fill="currentColor"/></svg>
                     <span>Take Live</span>
                   </button>
                    <button type="button" id="songsAddScheduleBtn" class="songs-action-btn" disabled title="Add to the presentation schedule (or drag a song from the list)">
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                      <span>Add to Schedule</span>
                    </button>
                    <button type="button" id="songsSaveToLibraryBtn" class="songs-action-btn" disabled title="Save this song to the song library" hidden>
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 8l3.5 3.5L13 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
                      <span>Save to Library</span>
                    </button>
                 </div>
                 <div class="songs-workspace__btn-group songs-workspace__btn-group--secondary">
                   <button type="button" id="songsEditBtn" class="songs-icon-btn" disabled title="Edit song lyrics">
                     <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M11.5 1.5l3 3L5 14H2v-3z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9.5 3.5l3 3" stroke="currentColor" stroke-width="1.4"/></svg>
                   </button>
                   <button type="button" id="songsDeleteBtn" class="songs-icon-btn songs-icon-btn--destructive" disabled title="Delete song">
                     <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 4h10l-1 10H4z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M2 4h12M6 2h4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M6 7v4M8 7v4M10 7v4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
                   </button>
                 </div>
               </div>
             </div>
              <div class="song-arrangement-wrapper">
                <button type="button" id="songPrevSecBtn" class="pill-button songs-nav-btn" disabled title="Previous slide">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M10 3L5 8l5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </button>
                <div id="songArrangementStrip" class="song-arrangement-strip"></div>
                <button type="button" id="songNextSecBtn" class="pill-button songs-nav-btn" disabled title="Next slide">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M6 3l5 5-5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </button>
                <button type="button" id="songAllSlidesBtn" class="pill-button songs-all-slides-btn" disabled title="See all slides (G)" aria-label="See all slides" aria-haspopup="dialog" aria-expanded="false" aria-controls="songSlidesOverviewOverlay">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <rect x="1.5" y="2" width="5.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.4"/>
                    <rect x="9" y="2" width="5.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.4"/>
                    <rect x="1.5" y="9.5" width="5.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.4"/>
                    <rect x="9" y="9.5" width="5.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.4"/>
                  </svg>
                  <span>All Slides</span>
                </button>
              </div>
             <div class="songs-preview-container">
               <div id="songsLauncher" class="songs-launcher">
                 <button class="songs-launcher-item" id="launcherEditSongsBtn">
                   <div class="songs-launcher-icon">
                     <svg viewBox="0 0 48 48" width="72" height="72"><path fill="currentColor" d="M6 34.5V42h7.5l22.13-22.13-7.5-7.5L6 34.5zm35.41-20.41c.78-.78.78-2.05 0-2.83l-4.67-4.67a2.003 2.003 0 0 0-2.83 0l-3.66 3.66 7.5 7.5 3.66-3.66z"/></svg>
                   </div>
                   <div class="songs-launcher-label">Edit Songs</div>
                 </button>
                 <button class="songs-launcher-item" id="launcherSearchSongsBtn">
                   <div class="songs-launcher-icon">
                     <svg viewBox="0 0 48 48" width="72" height="72"><path fill="currentColor" d="M31 28h-1.59l-.55-.55C30.82 25.18 32 22.23 32 19c0-7.18-5.82-13-13-13S6 11.82 6 19s5.82 13 13 13c3.23 0 6.18-1.18 8.45-3.13l.55.55V31l10 9.98L40.98 38 31 28zm-12 0c-4.97 0-9-4.03-9-9s4.03-9 9-9 9 4.03 9 9-4.03 9-9 9z"/></svg>
                   </div>
                   <div class="songs-launcher-label">Search Songs</div>
                 </button>
               </div>
               <div id="songsPreviewSlide" class="songs-preview-slide" hidden></div>
               <div id="songSlidesOverviewOverlay" class="song-slides-overview" role="dialog" aria-modal="false" aria-labelledby="songSlidesOverviewTitle" hidden>
                 <div class="song-slides-overview__header">
                   <div class="song-slides-overview__heading">
                     <span id="songSlidesOverviewTitle" class="song-slides-overview__title">All Slides</span>
                     <span id="songSlidesOverviewMeta" class="song-slides-overview__meta"></span>
                   </div>
                   <button type="button" id="songSlidesOverviewCloseBtn" class="songs-icon-btn song-slides-overview__close" title="Close slide overview (Esc)" aria-label="Close slide overview">
                     <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                   </button>
                 </div>
                 <div id="songSlidesOverviewGrid" class="song-slides-overview__grid" role="listbox" aria-label="Song slides"></div>
               </div>
              <div id="songEditorDrawer" class="song-editor-drawer song-editor-drawer--lyrics" role="region" aria-labelledby="songEditorHeaderTitle" hidden>
                <div class="song-editor-drawer__headerbar">
                  <button type="button" id="songEditorCancelBtn" class="songs-icon-btn" title="Cancel editing" aria-label="Cancel editing">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                  </button>
                  <span class="song-editor-drawer__title" id="songEditorHeaderTitle">Edit Song</span>
                  <button type="button" id="songApplyLive" class="songs-action-btn songs-action-btn--compact" title="Update the matching live song with this draft">Apply Live</button>
                  <button type="button" id="songEditorSaveScheduleBtn" class="songs-action-btn songs-action-btn--compact">Save to Schedule<small>Only this cue or a new cue</small></button>
                  <button type="button" id="songEditorSaveBtn" class="songs-action-btn songs-action-btn--suggested songs-action-btn--compact">Save to Library<small>Library copy only · Ctrl+S</small></button>
                </div>
                <div class="song-lyrics-editor__body">
                  <div class="song-lyrics-editor__identity">
                    <label class="song-lyrics-editor__title-field" for="songEditorTitle">
                      <span class="song-editor-row-label">Song title</span>
                      <input type="text" id="songEditorTitle" placeholder="Song title" autocomplete="off">
                    </label>
                    <details class="song-lyrics-editor__details">
                      <summary>Song Details</summary>
                      <div class="song-lyrics-editor__metadata">
                        <label for="songEditorNumber">Number
                          <input type="number" id="songEditorNumber" min="1" placeholder="#">
                        </label>
                        <label for="songEditorAuthor">Author
                          <input type="text" id="songEditorAuthor" placeholder="Author names">
                        </label>
                        <label for="songLyricsCopyright">Copyright
                          <input type="text" id="songLyricsCopyright" placeholder="Copyright notice">
                        </label>
                        <label for="songLyricsCcli">CCLI song number
                          <input type="text" id="songLyricsCcli" placeholder="CCLI identifier">
                        </label>
                        <label for="songEditorFolder">Folder
                          <select id="songEditorFolder"><option value="">Default</option></select>
                        </label>
                      </div>
                    </details>
                  </div>
                  <section class="song-lyrics-editor__arrangement" aria-label="Song arrangement">
                    <div class="song-lyrics-editor__section-heading">
                      <h3>Arrangement</h3>
                      <label class="song-lyrics-editor__toggle" for="songArrangementCustom">
                        <input type="checkbox" id="songArrangementCustom" aria-controls="songArrangementChips songArrangementOrder songArrangementAdd">
                        Custom arrangement
                      </label>
                    </div>
                    <p id="songArrangementHint" class="song-lyrics-editor__hint">Drag sections into the arrangement. Drag a card to reorder it, or add a section again to repeat it.</p>
                    <div class="song-lyrics-editor__arrangement-layout">
                      <div class="song-lyrics-editor__section-library">
                        <h4>Available Sections</h4>
                        <div id="songArrangementPalette" class="song-lyrics-editor__palette" role="group" aria-label="Sections available to add"></div>
                        <button type="button" id="songArrangementAdd" class="pill-button secondary" aria-label="Choose a section to add" aria-controls="songArrangementPalette">Choose Section</button>
                      </div>
                      <div class="song-lyrics-editor__sequence">
                        <h4>Singing Order <span id="songArrangementCount"></span></h4>
                        <div id="songArrangementChips" class="song-lyrics-editor__chips" role="group" aria-label="Sections in singing order" aria-describedby="songArrangementHint"></div>
                      </div>
                    </div>
                    <details class="song-lyrics-editor__advanced-order">
                      <summary>Edit Order as Text</summary>
                      <label class="song-lyrics-editor__order" for="songArrangementOrder">
                        <span>Order</span>
                        <input type="text" id="songArrangementOrder" placeholder="V1, C, V2, C" autocomplete="off" spellcheck="false" aria-describedby="songArrangementHint">
                      </label>
                    </details>
                    <div id="songArrangementStatus" class="song-lyrics-editor__sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
                  </section>
                  <div class="song-lyrics-editor__workspace">
                    <section class="song-lyrics-editor__document" aria-label="Lyrics editor">
                      <div class="song-lyrics-editor__section-heading">
                        <label for="songLyricsDocument" class="song-lyrics-editor__heading">Lyrics</label>
                        <div id="songLyricsToolbar" class="song-lyrics-editor__toolbar" role="group" aria-label="Lyrics tools">
                          <button type="button" class="pill-button secondary" data-song-lyrics-action="undo" aria-label="Undo lyrics or arrangement edit">Undo</button>
                          <button type="button" class="pill-button secondary" data-song-lyrics-action="redo" aria-label="Redo lyrics or arrangement edit">Redo</button>
                          <button type="button" class="pill-button secondary" data-song-lyrics-action="bold" aria-label="Bold selected lyrics" aria-pressed="false" title="Bold selection or current lyric line (Ctrl+B)"><b>B</b></button>
                          <button type="button" class="pill-button secondary" data-song-lyrics-action="italic" aria-label="Italicize selected lyrics" aria-pressed="false" title="Italicize selection or current lyric line (Ctrl+I)"><i>I</i></button>
                          <button type="button" class="pill-button secondary" data-song-lyrics-action="clear" aria-label="Remove emphasis from selected lyrics">Normal</button>
                          <button type="button" class="pill-button secondary" data-song-lyrics-action="section" aria-controls="songLyricsDocument">Insert section</button>
                          <button type="button" class="pill-button secondary" data-song-lyrics-action="break" aria-controls="songLyricsDocument">Slide break</button>
                        </div>
                      </div>
                      <textarea id="songLyricsDocument" class="song-lyrics-editor__textarea" rows="14" spellcheck="true" aria-describedby="songLyricsHint" placeholder="VERSE 1&#10;Paste or type lyrics here&#10;&#10;CHORUS&#10;Continue your song"></textarea>
                      <p id="songLyricsHint" class="song-lyrics-editor__hint">Label sections with VERSE 1, CHORUS or {Custom label}. Use an empty line or Slide break to start a new slide. Shift+Enter keeps lines on the same slide. Bold and italic format the selection or current lyric line; see the result in Audience Preview.</p>
                      <div id="songLyricsDiagnostics" class="song-lyrics-editor__diagnostics" role="status" aria-live="polite" aria-atomic="true"></div>
                    </section>
                    <aside class="song-lyrics-editor__preview" aria-label="Song preview and theme">
                      <div class="song-lyrics-editor__section-heading"><h3>Audience Preview</h3></div>
                      <div class="song-lyrics-editor__preview-frame">
                        <div id="songEditorLivePreviewSlide" class="songs-preview-slide" role="img" aria-label="Selected generated song slide"></div>
                      </div>
                      <p class="song-lyrics-editor__hint">Edits update this song if it is already live. Select a generated slide to inspect its source lyrics.</p>
                      <details class="song-lyrics-editor__theme">
                        <summary>Theme &amp; Styling</summary>
                        <div class="boxed-list">
                          <div class="boxed-list-row">
                            <label for="songEditorFontInput">Font Family</label>
                            <select id="songEditorFontInput" class="display-select">
                              <option value="'CMG Sans'">CMG Sans</option>
                              <option value="'Adwaita'">Adwaita</option>
                              <option value="'Arial'">Arial</option>
                              <option value="'Calibri'">Calibri</option>
                              <option value="'Cambria'">Cambria</option>
                              <option value="'Georgia'">Georgia</option>
                              <option value="'Segoe UI'">Segoe UI</option>
                              <option value="'Tahoma'">Tahoma</option>
                              <option value="'Times New Roman'">Times New Roman</option>
                              <option value="'Verdana'">Verdana</option>
                            </select>
                          </div>
                          <div class="boxed-list-row">
                            <label for="songEditorFontSizeInput">Font Size</label>
                            <input id="songEditorFontSizeInput" type="number" min="24" max="160" value="66">
                          </div>
                          <div class="boxed-list-row">
                            <label for="songEditorStyleScope">Apply To</label>
                            <select id="songEditorStyleScope" class="display-select">
                              <option value="allSlides">All Slides</option>
                              <option value="page">Current Slide</option>
                              <option value="selection">Current Text</option>
                            </select>
                          </div>
                          <div class="boxed-list-row">
                            <label for="songEditorTransitionEffect">Transition</label>
                            <div class="transition-inline-controls">
                              <select id="songEditorTransitionEffect" class="display-select" aria-label="Song slide transition"></select>
                              <input id="songEditorTransitionDuration" class="url-input transition-duration-input" type="number" min="0" max="3000" step="50" value="350" aria-label="Song transition duration in milliseconds">
                            </div>
                          </div>
                          <div class="boxed-list-row">
                            <label for="songEditorTextColor">Text Color</label>
                            <div style="position: relative; display: flex; align-items: center; gap: 8px; flex: 1;">
                              <input type="color" id="songEditorTextColor" value="#ffffff" aria-label="Song text color" style="width: 40px; height: 28px; border: 1px solid var(--border-color); border-radius: 4px; padding: 0; cursor: pointer;">
                              <span style="font-size: 12px; color: var(--text-color-secondary);">Select color</span>
                            </div>
                          </div>
                          <div class="boxed-list-row">
                            <label for="songEditorBackgroundColor">Background</label>
                            <div style="position: relative; display: flex; align-items: center; gap: 8px; flex: 1;">
                              <input type="color" id="songEditorBackgroundColor" value="#000000" aria-label="Song background color" style="width: 40px; height: 28px; border: 1px solid var(--border-color); border-radius: 4px; padding: 0; cursor: pointer;">
                              <span style="font-size: 12px; color: var(--text-color-secondary);">Select color</span>
                            </div>
                          </div>
                          <div class="boxed-list-row">
                            <label>Image/Video</label>
                            <div style="display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0;">
                              <button type="button" id="songEditorChooseBackgroundBtn" class="songs-icon-btn" title="Choose Background" aria-label="Choose song background image or video" style="position: relative; overflow: hidden; width: 32px; height: 32px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; border: 1px solid var(--border-color); border-radius: 6px;">
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"><rect x="2" y="3" width="12" height="10" rx="1.5" stroke-width="1.5"/><circle cx="5.5" cy="6.5" r="1.5" fill="currentColor" stroke="none"/><path d="M2 10l3-3 4 4 2-2 3 3" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
                              </button>
                              <button type="button" id="songEditorMediaPickerBtn" class="pill-button secondary" title="Choose an indexed image or video from Media">Media…</button>
                              <button type="button" id="songEditorClearBackgroundBtn" class="songs-icon-btn" title="Clear Background Image" aria-label="Clear background image" style="width: 32px; height: 32px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; border: 1px solid var(--border-color); border-radius: 6px;">
                                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"><path d="M12 4L4 12M4 4l8 8" stroke-width="1.5" stroke-linecap="round"/></svg>
                              </button>
                              <span id="songEditorBackgroundLabel" class="song-editor-background-label" style="font-size: 11px; margin-left: 4px;"></span>
                            </div>
                          </div>
                          <div class="boxed-list-row">
                            <label for="songEditorAutosizeModeInput">Autofit</label>
                            <select id="songEditorAutosizeModeInput">
                              <option value="fit">Fit</option>
                              <option value="normalize">Normalize</option>
                              <option value="none">Off</option>
                            </select>
                          </div>
                          <div class="boxed-list-row">
                            <label for="songEditorMinFontSizeInput">Min Size</label>
                            <input id="songEditorMinFontSizeInput" type="number" min="20" max="160" value="38">
                          </div>
                        </div>
                      </details>
                    </aside>
                  </div>
                  <section class="song-lyrics-editor__generated" aria-label="Generated slides">
                    <div class="song-lyrics-editor__section-heading"><h3>Slide Preview</h3><span class="song-lyrics-editor__hint">Select a slide to edit its lyrics</span></div>
                    <div id="songGeneratedSlides" class="song-lyrics-editor__slides" role="group" aria-label="Generated slide previews" tabindex="0"></div>
                  </section>
                </div>
                <!-- Compatibility field for existing save handlers; not the visible lyrics source. -->
                <textarea id="songEditorTextarea" hidden></textarea>
                <div id="songEditorContextMenu" class="song-editor-context-menu" style="display: none; position: fixed; z-index: 10000;"></div>
              </div>
              </div>
              <section id="songLowerThirdPanel" class="bible-lower-third-cue-panel song-lower-third-panel" aria-labelledby="songLowerThirdHeading" data-lower-third-feature hidden>
                <div class="bible-lower-third-cue-header">
                  <div class="bible-lower-third-cue-heading">
                    <span id="songLowerThirdHeading" class="bible-lower-third-label">Song Lower Third</span>
                    <span class="bible-lower-third-cue-hint">Select a two-line lyric cue, then show it on the lower-third output</span>
                  </div>
                </div>
                ${lowerThirdPreviewMarkup({
                  prefix: "songLowerThirdPreview",
                  ariaLabel: "Song lower-third preview",
                  shellClass: "lower-third-preview--standalone",
                  attribution: false,
                })}
                <div id="songLowerThirdCueList" class="bible-lower-third-cue-list" role="listbox" aria-label="Song lower-third lyric cues" tabindex="0"></div>
                <div class="bible-lower-third-cue-actions">
                  <button type="button" id="songLowerThirdPrevBtn" class="pill-button secondary">Previous</button>
                  <span id="songLowerThirdStatus" class="bible-lower-third-status" aria-live="polite">Cue 0 of 0</span>
                  <button type="button" id="songLowerThirdNextBtn" class="pill-button secondary">Next</button>
                  <button type="button" id="songLowerThirdShowBtn" class="pill-button suggested-action">Show</button>
                </div>
              </section>
           </section>
         </div>

        <div id="slidesWorkspace" class="slides-workspace" data-mode="basic" hidden>
          <aside class="slides-workspace__navigator" aria-label="Slide deck navigator">
            <div class="slides-workspace__nav-header">
              <span class="slides-workspace__heading">Slides</span>
              <div class="slides-workspace__nav-actions">
                <button type="button" id="newDeckBtn" class="songs-icon-btn songs-icon-btn--suggested" title="New slide deck" aria-label="New slide deck">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                </button>
              </div>
            </div>
            <div class="songs-search-field">
              <svg class="songs-search-field__icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 10.5L14 14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
              <input type="text" id="slidesSearchInput" placeholder="Search decks…" aria-label="Search slide decks">
              <button type="button" id="slidesSearchClearBtn" class="songs-search-field__clear" aria-label="Clear search" hidden>
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M4 4l6 6M10 4l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
              </button>
            </div>
            <div class="songs-folder-panel" aria-label="Deck folders">
              <div class="songs-folder-panel__header">
                <span class="songs-folder-panel__title">Folders</span>
                <button type="button" id="newDeckFolderBtn" class="songs-icon-btn songs-icon-btn--small" title="New folder" aria-label="New folder">
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M6 1v10M1 6h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                </button>
              </div>
              <div id="slidesFolderList" class="songs-folder-list" role="listbox" aria-label="Deck folders"></div>
            </div>
            <div id="slidesList" class="songs-list" role="listbox" aria-label="Slide decks">
              <span class="list-placeholder-title">No decks yet</span>
            </div>
          </aside>
          <section class="slides-workspace__main" aria-label="Deck editor">
            <div class="songs-workspace__toolbar slides-editor-headerbar">
              <div class="slides-editor-headerbar__start">
                <button type="button" id="slidesToggleLibraryBtn" class="songs-icon-btn slides-sidebar-toggle" aria-pressed="true" title="Toggle deck library" aria-label="Toggle deck library">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.8" stroke="currentColor" stroke-width="1.4"/><path d="M6 2.5v11" stroke="currentColor" stroke-width="1.4"/></svg>
                </button>
                <select id="slideEditorMode" aria-label="Slide editing mode"><option value="basic">Basic</option><option value="advanced">Advanced</option></select>
                <button type="button" id="slidesWorkspaceTitleButton" class="songs-workspace__title slides-workspace__title-button" disabled title="Rename deck">
                  <span id="slidesWorkspaceTitle">Select or Create a Deck</span>
                </button>
              </div>
              <div class="songs-workspace__actions-end">
                <div class="songs-workspace__btn-group songs-workspace__btn-group--secondary slides-linked-group">
                  <button type="button" id="slidesUndoBtn" class="songs-icon-btn" disabled title="Undo slide edit (Ctrl+Z)" aria-label="Undo slide edit">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 4L3 7l3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3.5 7H10a3 3 0 1 1 0 6H8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                  </button>
                  <button type="button" id="slidesRedoBtn" class="songs-icon-btn" disabled title="Redo slide edit (Ctrl+Y)" aria-label="Redo slide edit">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10 4l3 3-3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M12.5 7H6a3 3 0 1 0 0 6h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                  </button>
                </div>
                <div class="songs-workspace__btn-group">
                  <button type="button" id="slidesSaveDeckBtn" class="songs-action-btn" disabled title="Save deck to library">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8l3.5 3.5L13 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
                    <span>Save</span>
                  </button>
                  <button type="button" id="slidesAddScheduleBtn" class="songs-action-btn" disabled title="Add deck to schedule">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                    <span>Add to Schedule</span>
                  </button>
                  <button type="button" id="slidesShowNowBtn" class="songs-action-btn songs-action-btn--suggested" disabled title="Present current page on audience display">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M1 3h14v9H1z" stroke="currentColor" stroke-width="1.4"/><path d="M5 14h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M6.5 6l4 2.5-4 2.5z" fill="currentColor"/></svg>
                    <span>Take Live</span>
                  </button>
                </div>
                <div class="songs-workspace__btn-group songs-workspace__btn-group--secondary">
                  <button type="button" id="slidesDuplicateDeckBtn" class="songs-icon-btn" disabled title="Duplicate deck" aria-label="Duplicate deck">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="3" width="9" height="9" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="5.5" y="5.5" width="9" height="9" rx="1" stroke="currentColor" stroke-width="1.4" fill="var(--card-bg-color)"/></svg>
                  </button>
                  <button type="button" id="slidesDeleteDeckBtn" class="songs-icon-btn songs-icon-btn--destructive" disabled title="Delete deck" aria-label="Delete deck">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4h10l-1 10H4z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M2 4h12M6 2h4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
                  </button>
                </div>
              </div>
            </div>

            <div class="slides-editor-toolbar" role="toolbar" focusgroup="toolbar wrap" aria-label="Slide editing tools" aria-controls="slidesCanvas">
              <div class="slides-toolbar-group" role="group" aria-label="Insert objects">
                <button type="button" id="slidesAddTextBoxBtn" class="slides-toolbar-btn" disabled title="Insert text box">
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2.5 2"/><path d="M5.2 5.8h5.6M8 5.8v4.8M6.5 10.6h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
                  <span>Text Box</span>
                </button>
                <button type="button" id="slidesAddImageBtn" class="slides-toolbar-btn" disabled title="Insert image">
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.5" stroke="currentColor" stroke-width="1.3"/><circle cx="5.4" cy="6.1" r="1.2" fill="currentColor"/><path d="M2.5 11.2l3.2-3 2.5 2.4 2.3-2.2 3 2.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
                  <span>Image</span>
                </button>
                <button type="button" id="slidesShapeMenuBtn" class="slides-toolbar-btn" disabled popovertarget="slidesShapePopover" aria-haspopup="menu" aria-expanded="false" title="Insert shape">
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="2.8" width="7.2" height="6.2" rx="1" stroke="currentColor" stroke-width="1.3"/><circle cx="10.8" cy="10.2" r="3.4" stroke="currentColor" stroke-width="1.3" fill="var(--headerbar-bg-color)"/></svg>
                  <span>Shape</span>
                  <svg class="slides-toolbar-btn__caret" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M2.5 3.75L5 6.25l2.5-2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </button>
                <button type="button" id="slidesLayoutMenuBtn" class="slides-toolbar-btn" disabled popovertarget="slidesLayoutPopover" aria-haspopup="menu" aria-expanded="false" title="Slide layout">
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="2.5" width="12.4" height="11" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M1.8 6.5h12.4M7.5 6.5v7" stroke="currentColor" stroke-width="1.3"/></svg>
                  <span>Layout</span>
                  <svg class="slides-toolbar-btn__caret" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M2.5 3.75L5 6.25l2.5-2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </button>
              </div>

              <span class="slides-toolbar-sep" role="separator" aria-orientation="vertical"></span>

              <div class="slides-toolbar-group" role="group" aria-label="Text formatting">
                <select id="slidesObjFontFamily" class="slides-toolbar-select" aria-label="Font family" title="Font family" disabled>
                  <option value="Adwaita Sans">Adwaita Sans</option>
                  <option value="CMG Sans">CMG Sans</option>
                  <option value="Arial">Arial</option>
                  <option value="Calibri">Calibri</option>
                  <option value="Cambria">Cambria</option>
                  <option value="Georgia">Georgia</option>
                  <option value="Segoe UI">Segoe UI</option>
                  <option value="Tahoma">Tahoma</option>
                  <option value="Times New Roman">Times New Roman</option>
                  <option value="Verdana">Verdana</option>
                </select>
                <div class="slides-linked-group slides-font-size-stepper" role="group" aria-label="Font size">
                  <button type="button" id="slidesObjFontSizeDec" class="slides-toolbar-btn slides-toolbar-btn--icon" disabled title="Decrease font size" aria-label="Decrease font size">−</button>
                  <input type="number" id="slidesObjFontSize" class="slides-toolbar-num" min="8" max="400" value="96" aria-label="Font size" title="Font size" disabled>
                  <button type="button" id="slidesObjFontSizeInc" class="slides-toolbar-btn slides-toolbar-btn--icon" disabled title="Increase font size" aria-label="Increase font size">+</button>
                </div>
                <div class="slides-linked-group" role="group" aria-label="Text style">
                  <button type="button" id="slidesObjBoldBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Bold (Ctrl+B)" aria-label="Bold"><strong>B</strong></button>
                  <button type="button" id="slidesObjItalicBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Italic (Ctrl+I)" aria-label="Italic"><em>I</em></button>
                  <button type="button" id="slidesObjUnderlineBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Underline (Ctrl+U)" aria-label="Underline"><u>U</u></button>
                </div>
                <label class="slides-toolbar-color" title="Text color">
                  <span class="slides-toolbar-color__glyph" aria-hidden="true">A</span>
                  <input type="color" id="slidesObjTextColor" value="#ffffff" aria-label="Text color" disabled>
                </label>
              </div>

              <span class="slides-toolbar-sep" role="separator" aria-orientation="vertical"></span>

              <div class="slides-toolbar-group" role="group" aria-label="Text alignment">
                <div class="slides-linked-group" role="group" aria-label="Horizontal text alignment">
                  <button type="button" id="slidesObjAlignLeftBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Align text left (Ctrl+L)" aria-label="Align text left">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 3h10M2 6h6.5M2 9h10M2 12h6.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
                  </button>
                  <button type="button" id="slidesObjAlignCenterBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Center text (Ctrl+E)" aria-label="Center text">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 3h10M3.75 6h6.5M2 9h10M3.75 12h6.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
                  </button>
                  <button type="button" id="slidesObjAlignRightBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Align text right (Ctrl+R)" aria-label="Align text right">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 3h10M5.5 6H12M2 9h10M5.5 12H12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
                  </button>
                </div>
                <div class="slides-linked-group" role="group" aria-label="Vertical text alignment">
                  <button type="button" id="slidesObjVAlignTopBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Align text to top" aria-label="Align text to top">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 2.25h10M7 4.75v7M4.5 7.25L7 4.75l2.5 2.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
                  </button>
                  <button type="button" id="slidesObjVAlignMiddleBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Center text vertically" aria-label="Center text vertically">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 7h10M4.5 3.5h5M4.5 10.5h5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
                  </button>
                  <button type="button" id="slidesObjVAlignBottomBtn" class="slides-toolbar-btn slides-toolbar-btn--icon slides-fmt-keep-focus" disabled aria-pressed="false" title="Align text to bottom" aria-label="Align text to bottom">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2 11.75h10M7 9.25v-7M4.5 6.75L7 9.25l2.5-2.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
                  </button>
                </div>
              </div>

              <span class="slides-toolbar-sep" role="separator" aria-orientation="vertical"></span>

              <div class="slides-toolbar-group" role="group" aria-label="Position and arrange">
                <div class="slides-linked-group" role="group" aria-label="Center on slide">
                  <button type="button" id="slidesAlignCenterHBtn" class="slides-toolbar-btn slides-toolbar-btn--icon" disabled title="Center horizontally on slide" aria-label="Center horizontally on slide">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M7 1.5v11" stroke="currentColor" stroke-width="1.2" stroke-dasharray="1.6 1.6"/><rect x="3.2" y="4" width="7.6" height="6" rx="1" fill="currentColor" opacity="0.25" stroke="currentColor" stroke-width="1.2"/></svg>
                  </button>
                  <button type="button" id="slidesAlignCenterVBtn" class="slides-toolbar-btn slides-toolbar-btn--icon" disabled title="Center vertically on slide" aria-label="Center vertically on slide">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M1.5 7h11" stroke="currentColor" stroke-width="1.2" stroke-dasharray="1.6 1.6"/><rect x="4" y="3.2" width="6" height="7.6" rx="1" fill="currentColor" opacity="0.25" stroke="currentColor" stroke-width="1.2"/></svg>
                  </button>
                  <button type="button" id="slidesAlignCenterBothBtn" class="slides-toolbar-btn" disabled title="Center object on slide" aria-label="Center object on slide">
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M7 1.5v11M1.5 7h11" stroke="currentColor" stroke-width="1.2" opacity="0.55"/><rect x="4" y="4" width="6" height="6" rx="1" stroke="currentColor" stroke-width="1.3"/></svg>
                    <span>Center</span>
                  </button>
                </div>
                <button type="button" id="slidesArrangeMenuBtn" class="slides-toolbar-btn" disabled popovertarget="slidesArrangePopover" aria-haspopup="menu" aria-expanded="false" title="Arrange and align objects">
                  <span>Arrange</span>
                  <svg class="slides-toolbar-btn__caret" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M2.5 3.75L5 6.25l2.5-2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
                </button>
              </div>
            </div>

            <div id="slidesShapePopover" class="slides-popover-menu slides-toolbar-popover" popover="auto" role="menu" aria-label="Insert shape">
              <button type="button" id="slidesAddRectBtn" class="slides-popover-menu__item" role="menuitem" disabled>
                <span class="slides-popover-menu__icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="2" y="3" width="10" height="8" stroke="currentColor" stroke-width="1.3"/></svg></span>
                <span class="slides-popover-menu__label">Rectangle</span>
              </button>
              <button type="button" id="slidesAddRoundedRectBtn" class="slides-popover-menu__item" role="menuitem" disabled>
                <span class="slides-popover-menu__icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="2" y="3" width="10" height="8" rx="2.5" stroke="currentColor" stroke-width="1.3"/></svg></span>
                <span class="slides-popover-menu__label">Rounded Rectangle</span>
              </button>
              <button type="button" id="slidesAddEllipseBtn" class="slides-popover-menu__item" role="menuitem" disabled>
                <span class="slides-popover-menu__icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 14 14" fill="none"><ellipse cx="7" cy="7" rx="5" ry="3.8" stroke="currentColor" stroke-width="1.3"/></svg></span>
                <span class="slides-popover-menu__label">Ellipse</span>
              </button>
              <button type="button" id="slidesAddLineBtn" class="slides-popover-menu__item" role="menuitem" disabled>
                <span class="slides-popover-menu__icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2 10L12 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span>
                <span class="slides-popover-menu__label">Line</span>
              </button>
            </div>

            <div id="slidesLayoutPopover" class="slides-popover-menu slides-layout-popover" popover="auto" role="dialog" aria-label="Choose slide layout">
              <div class="slides-popover-menu__heading">Slide Layouts</div>
              <div id="slidesQuickLayoutGrid" class="slides-template-grid slides-template-grid--popover" role="listbox" aria-label="Quick slide layouts"></div>
            </div>

            <div id="slidesArrangePopover" class="slides-popover-menu slides-toolbar-popover" popover="auto" role="menu" aria-label="Arrange objects">
              <div class="slides-popover-menu__heading">Order</div>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-arrange="front"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Bring to Front</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-arrange="forward"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Bring Forward</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-arrange="backward"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Send Backward</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-arrange="back"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Send to Back</span></button>
              <div class="slides-popover-menu__separator" role="separator"></div>
              <div class="slides-popover-menu__heading">Align</div>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-align="left"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Align Left</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-align="center-h"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Align Center Horizontally</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-align="right"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Align Right</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-align="top"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Align Top</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-align="center-v"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Align Middle Vertically</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-align="bottom"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Align Bottom</span></button>
              <div class="slides-popover-menu__separator" role="separator"></div>
              <div class="slides-popover-menu__heading">Distribute</div>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-distribute="x"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Distribute Horizontally</span></button>
              <button type="button" class="slides-popover-menu__item" role="menuitem" data-slide-distribute="y"><span class="slides-popover-menu__icon" aria-hidden="true"></span><span class="slides-popover-menu__label">Distribute Vertically</span></button>
            </div>

            <div class="slides-workspace__editor">
              <aside class="slides-workspace__pages" aria-label="Slides filmstrip">
                <div class="slides-workspace__pages-header">
                  <span>Slides</span>
                  <div class="slides-workspace__pages-actions">
                    <button type="button" id="slidesAddPageBtn" class="songs-icon-btn songs-icon-btn--small" title="Add slide" aria-label="Add slide" disabled>
                      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M6 1v10M1 6h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                    </button>
                    <button type="button" id="slidesDuplicatePageBtn" class="songs-icon-btn songs-icon-btn--small" title="Duplicate slide" aria-label="Duplicate slide" disabled>
                      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><rect x="2" y="2" width="6" height="6" stroke="currentColor" stroke-width="1.2"/><rect x="4" y="4" width="6" height="6" stroke="currentColor" stroke-width="1.2" fill="var(--card-bg-color)"/></svg>
                    </button>
                    <button type="button" id="slidesDeletePageBtn" class="songs-icon-btn songs-icon-btn--small songs-icon-btn--destructive" title="Delete slide" aria-label="Delete slide" disabled>
                      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                    </button>
                  </div>
                </div>
                <div id="slidesPageList" class="slides-page-list" role="listbox" aria-label="Deck pages"></div>
              </aside>
              <div id="slidesPagesResizeHandle" class="deck-pages-resize-handle" role="separator" aria-label="Resize deck pages pane" aria-orientation="vertical" tabindex="0"></div>
              <div class="slides-workspace__stage">
                <div class="slides-workspace__canvas-wrap">
                  <div id="slidesCanvasFrame" class="slides-canvas-frame">
                    <div id="slidesCanvas" class="slides-canvas" aria-label="Slide canvas">
                      <div id="slidesCanvasBackground" class="slides-canvas-background"></div>
                      <div id="slidesTextLayer" class="slides-canvas-text-layer" aria-label="Slide objects"></div>
                      <div id="slidesCanvasGuides" class="slides-canvas-guides" aria-hidden="true"></div>
                      <div id="slidesCanvasMarquee" class="slides-canvas-marquee" hidden aria-hidden="true"></div>
                    </div>
                  </div>
                </div>
                <div id="slideReadability" role="status" hidden></div>
                <div class="slides-canvas-statusbar" aria-label="Canvas status">
                  <span id="slidesStatusPage">No slide</span>
                  <span id="slidesStatusSelection"></span>
                  <span class="slides-canvas-statusbar__hint">Double-click text to edit · Right-click for menu</span>
                </div>
              </div>
              <aside class="slides-workspace__properties" aria-label="Slide inspector">
                <div class="slides-inspector-tabs" role="tablist" aria-label="Inspector sections">
                  <button type="button" role="tab" id="slidesTabObject" class="slides-inspector-tab is-active" data-inspector-tab="object" aria-selected="true" aria-controls="slidesPanelObject">Object</button>
                  <button type="button" role="tab" id="slidesTabSlide" class="slides-inspector-tab" data-inspector-tab="slide" aria-selected="false" aria-controls="slidesPanelSlide">Slide</button>
                  <button type="button" role="tab" id="slidesTabDeck" class="slides-inspector-tab" data-inspector-tab="deck" aria-selected="false" aria-controls="slidesPanelDeck">Deck</button>
                </div>

                <div id="slidesPanelObject" class="slides-inspector-panel" data-inspector-panel="object" role="tabpanel" aria-labelledby="slidesTabObject">
                  <div class="boxed-list-group">
                    <div class="boxed-list-title">Layers</div>
                    <div id="slidesLayersList" class="slides-layers-list" role="listbox" aria-label="Slide layers"></div>
                  </div>

                  <div id="slidesInspectorEmptyObject" class="slides-inspector-empty">
                    <p>Select an object on the slide or insert a new one.</p>
                    <div class="slides-inspector-empty__actions">
                      <button type="button" id="slidesInspectorAddTextBtn" class="pill-button secondary">Add Text Box</button>
                      <button type="button" id="slidesInspectorAddImageBtn" class="pill-button secondary">Add Image</button>
                    </div>
                  </div>

                  <div id="slidesInspectorTextGroup" class="boxed-list-group" hidden>
                    <div class="boxed-list-title">Text Box</div>
                    <div class="boxed-list">
                      <div class="boxed-list-row">
                        <label for="slidesInspTextAlign">Align</label>
                        <div class="slides-linked-group slides-insp-segmented">
                          <button type="button" data-insp-text-align="left" class="slides-insp-seg-btn" title="Left" aria-label="Align text left">L</button>
                          <button type="button" data-insp-text-align="center" class="slides-insp-seg-btn" title="Center" aria-label="Center text">C</button>
                          <button type="button" data-insp-text-align="right" class="slides-insp-seg-btn" title="Right" aria-label="Align text right">R</button>
                          <button type="button" data-insp-text-align="justify" class="slides-insp-seg-btn" title="Justify" aria-label="Justify text">J</button>
                        </div>
                      </div>
                      <div class="boxed-list-row">
                        <label>Vertical</label>
                        <div class="slides-linked-group slides-insp-segmented">
                          <button type="button" data-insp-valign="top" class="slides-insp-seg-btn" title="Top">Top</button>
                          <button type="button" data-insp-valign="center" class="slides-insp-seg-btn" title="Middle">Mid</button>
                          <button type="button" data-insp-valign="bottom" class="slides-insp-seg-btn" title="Bottom">Bot</button>
                        </div>
                      </div>
                      <div class="boxed-list-row"><label for="slidesInspFontFamily">Font</label><select id="slidesInspFontFamily">
                        <option value="Adwaita Sans">Adwaita Sans</option>
                        <option value="CMG Sans">CMG Sans</option>
                        <option value="Arial">Arial</option>
                        <option value="Calibri">Calibri</option>
                        <option value="Cambria">Cambria</option>
                        <option value="Georgia">Georgia</option>
                        <option value="Segoe UI">Segoe UI</option>
                        <option value="Tahoma">Tahoma</option>
                        <option value="Times New Roman">Times New Roman</option>
                        <option value="Verdana">Verdana</option>
                      </select></div>
                      <div class="boxed-list-row"><label for="slidesInspFontSize">Size</label><input type="number" id="slidesInspFontSize" min="8" max="400" value="96"></div>
                      <div class="boxed-list-row"><label for="slidesInspMinFontSize">Min size</label><input type="number" id="slidesInspMinFontSize" min="8" max="200" value="38"></div>
                      <div class="boxed-list-row"><label for="slidesInspAutofit">Fitting</label><select id="slidesInspAutofit"><option value="fit">Fit</option><option value="normalize">Normalize</option><option value="none">Fixed</option></select></div>
                      <div class="boxed-list-row"><label for="slidesInspFontWeight">Weight</label><select id="slidesInspFontWeight"><option value="400">Regular</option><option value="600">Semibold</option><option value="700">Bold</option><option value="800">Extra Bold</option></select></div>
                      <div class="boxed-list-row"><label for="slidesInspLineHeight">Line height</label><input type="number" id="slidesInspLineHeight" min="0.8" max="2.5" step="0.05" value="1.18"></div>
                      <div class="boxed-list-row"><label for="slidesInspLetterSpacing">Spacing</label><input type="number" id="slidesInspLetterSpacing" min="-0.2" max="0.8" step="0.02" value="0"></div>
                      <div class="boxed-list-row"><label for="slidesInspTextTransform">Case</label><select id="slidesInspTextTransform"><option value="none">Normal</option><option value="uppercase">UPPERCASE</option><option value="lowercase">lowercase</option><option value="capitalize">Title Case</option></select></div>
                      <div class="boxed-list-row"><label for="slidesInspTextColor">Text color</label><input type="color" id="slidesInspTextColor" value="#ffffff"></div>
                      <div class="boxed-list-row"><label for="slidesInspTextShadow">Shadow</label><input type="checkbox" id="slidesInspTextShadow" checked></div>
                      <div class="boxed-list-row">
                        <label for="slidesInspBoxBgColor">Box fill</label>
                        <div class="slides-insp-inline">
                          <input type="color" id="slidesInspBoxBgColor" value="#000000">
                          <button type="button" id="slidesInspBoxBgMediaBtn" class="pill-button secondary" title="Set box media background">Media</button>
                          <button type="button" id="slidesInspBoxBgClearBtn" class="songs-icon-btn songs-icon-btn--small" title="Clear box background" aria-label="Clear box background">
                            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                          </button>
                        </div>
                      </div>
                      <div class="boxed-list-row"><label for="slidesInspPadding">Padding</label><input type="number" id="slidesInspPadding" min="0" max="200" step="2" value="0"></div>
                      <div class="boxed-list-row"><label for="slidesInspBorderRadius">Corners</label><input type="number" id="slidesInspBorderRadius" min="0" max="200" step="2" value="0"></div>
                      <div class="boxed-list-row">
                        <label for="slidesInspBorderWidth">Border</label>
                        <div class="slides-insp-inline">
                          <input type="number" id="slidesInspBorderWidth" min="0" max="40" step="1" value="0" aria-label="Border width">
                          <input type="color" id="slidesInspBorderColor" value="#ffffff" aria-label="Border color">
                        </div>
                      </div>
                    </div>
                  </div>

                  <div id="slidesInspectorImageGroup" class="boxed-list-group" hidden>
                    <div class="boxed-list-title">Image</div>
                    <div class="boxed-list">
                      <div class="boxed-list-row">
                        <label>Source</label>
                        <div class="slides-insp-inline">
                          <button type="button" id="slidesInspImageReplaceFileBtn" class="pill-button secondary">File…</button>
                          <button type="button" id="slidesInspImageReplaceMediaBtn" class="pill-button secondary">Media…</button>
                        </div>
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesInspImageFit">Fit</label>
                        <select id="slidesInspImageFit"><option value="contain">Contain</option><option value="cover">Cover</option><option value="fill">Fill</option></select>
                      </div>
                      <div class="boxed-list-row"><label for="slidesInspImageRadius">Corners</label><input type="number" id="slidesInspImageRadius" min="0" max="400" step="4" value="0"></div>
                    </div>
                  </div>

                  <div id="slidesInspectorShapeGroup" class="boxed-list-group" hidden>
                    <div class="boxed-list-title">Shape</div>
                    <div class="boxed-list">
                      <div class="boxed-list-row">
                        <label for="slidesInspShapeType">Type</label>
                        <select id="slidesInspShapeType"><option value="rect">Rectangle</option><option value="ellipse">Ellipse</option><option value="line">Line</option></select>
                      </div>
                      <div class="boxed-list-row"><label for="slidesInspShapeFill">Fill</label><input type="color" id="slidesInspShapeFill" value="#3584e4"></div>
                      <div class="boxed-list-row">
                        <label for="slidesInspShapeStrokeWidth">Stroke</label>
                        <div class="slides-insp-inline">
                          <input type="number" id="slidesInspShapeStrokeWidth" min="0" max="60" step="1" value="0" aria-label="Stroke width">
                          <input type="color" id="slidesInspShapeStrokeColor" value="#ffffff" aria-label="Stroke color">
                        </div>
                      </div>
                      <div class="boxed-list-row"><label for="slidesInspShapeRadius">Corners</label><input type="number" id="slidesInspShapeRadius" min="0" max="300" step="2" value="12"></div>
                    </div>
                  </div>

                  <div id="slidesInspectorTransformGroup" class="boxed-list-group" hidden>
                    <div class="boxed-list-title">Position &amp; Arrange</div>
                    <div class="boxed-list">
                      <div class="boxed-list-row slides-insp-align-row">
                        <div class="slides-linked-group slides-insp-segmented">
                          <button type="button" data-slide-align="left" class="slides-insp-seg-btn" title="Align left">Left</button>
                          <button type="button" data-slide-align="center-h" class="slides-insp-seg-btn" title="Center horizontally">H-Ctr</button>
                          <button type="button" data-slide-align="right" class="slides-insp-seg-btn" title="Align right">Right</button>
                        </div>
                        <div class="slides-linked-group slides-insp-segmented">
                          <button type="button" data-slide-align="top" class="slides-insp-seg-btn" title="Align top">Top</button>
                          <button type="button" data-slide-align="center-v" class="slides-insp-seg-btn" title="Center vertically">V-Ctr</button>
                          <button type="button" data-slide-align="bottom" class="slides-insp-seg-btn" title="Align bottom">Bot</button>
                        </div>
                      </div>
                      <div class="boxed-list-row">
                        <label>Quick</label>
                        <button type="button" id="slidesInspCenterBothBtn" class="pill-button secondary">Center on Slide</button>
                      </div>
                      <div class="boxed-list-row slides-insp-xywh">
                        <label>Frame %</label>
                        <div class="slides-xywh-grid">
                          <label class="slides-xywh-field"><span>X</span><input type="number" id="slidesInspFrameX" min="0" max="100" step="0.5"></label>
                          <label class="slides-xywh-field"><span>Y</span><input type="number" id="slidesInspFrameY" min="0" max="100" step="0.5"></label>
                          <label class="slides-xywh-field"><span>W</span><input type="number" id="slidesInspFrameW" min="1" max="100" step="0.5"></label>
                          <label class="slides-xywh-field"><span>H</span><input type="number" id="slidesInspFrameH" min="1" max="100" step="0.5"></label>
                        </div>
                      </div>
                      <div class="boxed-list-row"><label for="slidesInspRotation">Rotate °</label><input type="number" id="slidesInspRotation" min="-360" max="360" step="1" value="0"></div>
                      <div class="boxed-list-row">
                        <label for="slidesInspOpacity">Opacity</label>
                        <div class="slides-insp-inline">
                          <input type="range" id="slidesInspOpacity" min="0" max="100" step="1" value="100">
                          <span id="slidesInspOpacityLabel" class="slides-insp-value">100%</span>
                        </div>
                      </div>
                      <div class="boxed-list-row">
                        <label>Actions</label>
                        <div class="slides-insp-inline">
                          <button type="button" id="slidesInspLockBtn" class="pill-button secondary" aria-pressed="false">Lock</button>
                          <button type="button" id="slidesInspDuplicateObjBtn" class="pill-button secondary">Duplicate</button>
                          <button type="button" id="slidesInspDeleteObjBtn" class="songs-icon-btn songs-icon-btn--small songs-icon-btn--destructive" title="Delete object" aria-label="Delete object">
                            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 3h7l-.7 7.5H3.2zM1.5 3h9M4.5 1.5h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div id="slidesPanelSlide" class="slides-inspector-panel" data-inspector-panel="slide" role="tabpanel" aria-labelledby="slidesTabSlide" hidden>
                  <div class="boxed-list-group">
                    <div class="boxed-list-title">Templates</div>
                    <div id="slidesTemplateList" class="slides-template-grid" role="listbox" aria-label="Slide templates"></div>
                  </div>
                  <div class="boxed-list-group">
                    <div class="boxed-list-title">Page</div>
                    <div class="boxed-list">
                      <div class="boxed-list-row">
                        <label for="slidesPageLabelInput">Label</label>
                        <input type="text" id="slidesPageLabelInput" placeholder="Page 1" aria-label="Page label">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesPageBackgroundColor">Background</label>
                        <input type="color" id="slidesPageBackgroundColor" value="#000000">
                      </div>
                      <div class="boxed-list-row">
                        <label>Image / Video</label>
                        <div style="display:flex;align-items:center;gap:6px;flex:1;min-width:0;">
                          <button type="button" class="songs-icon-btn" title="Choose background" style="position: relative; overflow: hidden; width: 32px; height: 32px; flex-shrink: 0;">
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5" stroke-width="1.5"/><circle cx="5.5" cy="6.5" r="1.5" fill="currentColor" stroke="none"/><path d="M2 10l3-3 4 4 2-2 3 3" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
                            <input type="file" id="slidesPageBackgroundInput" accept="image/*,video/mp4,video/webm" aria-label="Page background image or video" style="opacity:0;position:absolute;inset:0;cursor:pointer;width:100%;height:100%;">
                          </button>
                          <button type="button" id="slidesPageMediaPickerBtn" class="pill-button secondary" title="Choose an indexed image or video from Media">Media…</button>
                          <span id="slidesPageBackgroundLabel" style="font-size:12px;color:var(--text-color-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;">None</span>
                          <button type="button" id="slidesPageBackgroundClearBtn" class="songs-icon-btn songs-icon-btn--small" title="Clear background" aria-label="Clear background">
                            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
                          </button>
                        </div>
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesPageNotes">Notes</label>
                        <textarea id="slidesPageNotes" rows="3" placeholder="Speaker notes (not shown to audience)" style="width:100%;resize:vertical;"></textarea>
                      </div>
                    </div>
                  </div>
                  <div class="boxed-list-group">
                    <div class="boxed-list-title">Transition</div>
                    <div class="boxed-list">
                      <div class="boxed-list-row">
                        <label for="slidesPageTransitionEffect">Effect</label>
                        <select id="slidesPageTransitionEffect" class="display-select" aria-label="Slide transition effect"></select>
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesPageTransitionDuration">Duration</label>
                        <input id="slidesPageTransitionDuration" class="url-input transition-duration-input" type="number" min="0" max="3000" step="50" value="350" aria-label="Slide transition duration in milliseconds">
                      </div>
                    </div>
                  </div>
                </div>

                <div id="slidesPanelDeck" class="slides-inspector-panel" data-inspector-panel="deck" role="tabpanel" aria-labelledby="slidesTabDeck" hidden>
                  <div id="slidesSongMetadataGroup" class="boxed-list-group" hidden>
                    <div class="boxed-list-title">Song Info</div>
                    <div class="boxed-list">
                      <div class="boxed-list-row">
                        <label for="slidesSongNumber">Number</label>
                        <input type="number" id="slidesSongNumber" min="1" placeholder="#" aria-label="Song number">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesSongAuthors">Authors</label>
                        <input type="text" id="slidesSongAuthors" placeholder="Comma-separated names" aria-label="Song authors">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesSongCopyright">Copyright</label>
                        <input type="text" id="slidesSongCopyright" placeholder="Copyright or Public Domain">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesSongCcli">CCLI</label>
                        <input type="text" id="slidesSongCcli" placeholder="CCLI number">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesSongLicense">License</label>
                        <input type="text" id="slidesSongLicense" placeholder="OneLicense number">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesSongHymnalName">Hymnal</label>
                        <input type="text" id="slidesSongHymnalName" placeholder="Hymnal name">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesSongHymnalNumber">Hymnal #</label>
                        <input type="text" id="slidesSongHymnalNumber" placeholder="Hymnal number">
                      </div>
                      <div class="boxed-list-row">
                        <label for="slidesSongMeter">Meter</label>
                        <input type="text" id="slidesSongMeter" placeholder="e.g. 8.6.8.6">
                      </div>
                    </div>
                  </div>
                  <div class="boxed-list-group" id="slidesThemeEditorGroup">
                    <div class="boxed-list-title">Theme Style</div>
                    <div class="boxed-list">
                    <div class="boxed-list-row" id="slidesResetSongThemeRow" hidden>
                      <label>Song overrides</label>
                      <button type="button" id="slidesResetSongThemeBtn" class="songs-action-btn" title="Reset every song slide to the current theme defaults">Reset to Theme</button>
                    </div>
                    <div class="boxed-list-row"><label for="slidesDeckTitleInput">Title</label><input type="text" id="slidesDeckTitleInput" placeholder="Untitled Deck" aria-label="Deck title"></div>
                    <div class="boxed-list-row"><label for="slidesDeckFolderSelect">Folder</label><select id="slidesDeckFolderSelect" aria-label="Deck folder">
                      <option value="">Default</option>
                    </select></div>
                    <div class="boxed-list-row"><label for="slidesDeckFontFamily">Font</label><select id="slidesDeckFontFamily" class="display-select">
                      <option value="Adwaita Sans">Adwaita Sans</option>
                      <option value="CMG Sans">CMG Sans</option>
                      <option value="Arial">Arial</option>
                      <option value="Calibri">Calibri</option>
                      <option value="Cambria">Cambria</option>
                      <option value="Georgia">Georgia</option>
                      <option value="Segoe UI">Segoe UI</option>
                      <option value="Tahoma">Tahoma</option>
                      <option value="Times New Roman">Times New Roman</option>
                      <option value="Verdana">Verdana</option>
                    </select></div>
                    <div class="boxed-list-row"><label for="slidesDeckFontSize">Font size</label><input type="number" id="slidesDeckFontSize" min="8" max="400" value="96"></div>
                    <div class="boxed-list-row"><label for="slidesDeckMinFontSize">Minimum</label><input type="number" id="slidesDeckMinFontSize" min="8" max="200" value="38"></div>
                    <div class="boxed-list-row"><label for="slidesDeckAutosizeMode">Fitting</label><select id="slidesDeckAutosizeMode" class="display-select"><option value="fit">Fit</option><option value="normalize">Normalize</option><option value="none">Fixed</option></select></div>
                    <div class="boxed-list-row"><label for="slidesDeckTextColor">Text</label><input type="color" id="slidesDeckTextColor" value="#ffffff"></div>
                    <div class="boxed-list-row"><label for="slidesDeckAlign">Horizontal</label><select id="slidesDeckAlign" class="display-select"><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option><option value="justify">Justify</option></select></div>
                    <div class="boxed-list-row"><label for="slidesDeckVerticalAlign">Vertical</label><select id="slidesDeckVerticalAlign" class="display-select"><option value="top">Top</option><option value="center">Center</option><option value="bottom">Bottom</option></select></div>
                    <div class="boxed-list-row"><label for="slidesDeckFontWeight">Weight</label><select id="slidesDeckFontWeight" class="display-select"><option value="400">Regular</option><option value="600">Semibold</option><option value="700">Bold</option><option value="800">Extra Bold</option></select></div>
                    <div class="boxed-list-row"><label for="slidesDeckFontStyle">Style</label><select id="slidesDeckFontStyle" class="display-select"><option value="normal">Normal</option><option value="italic">Italic</option></select></div>
                    <div class="boxed-list-row"><label for="slidesDeckLineHeight">Line height</label><input type="number" id="slidesDeckLineHeight" min="0.8" max="2" step="0.05" value="1.18"></div>
                    <div class="boxed-list-row"><label for="slidesDeckBackdropEnabled">Backing plate</label><input type="checkbox" id="slidesDeckBackdropEnabled"></div>
                    <div class="boxed-list-row"><label for="slidesDeckBackdropColor">Plate color</label><input type="color" id="slidesDeckBackdropColor" value="#101010"></div>
                    </div>
                  </div>
                </div>
              </aside>
              <input type="file" id="slidesTextObjectBackgroundInput" accept="image/*,video/mp4,video/webm" hidden>
              <input type="file" id="slidesObjectImageInput" accept="image/*" hidden>
              <div id="slidesEditorContextMenu" class="slides-popover-menu" popover="auto" role="menu" aria-label="Slide context menu"></div>
              <p id="slidesEditorLiveStatus" class="visually-hidden" role="status" aria-live="polite"></p>
            </div>
          </section>
        </div>

        <div id="bibleWorkspace" class="bible-workspace" hidden>
        <aside class="bible-workspace__navigator" aria-label="Bible chapter navigator">
          <div class="bible-workspace__heading-row">
            <div class="bible-workspace__heading">Bible</div>
            <button
              type="button"
              id="bibleManageTranslationsBtn"
              class="bible-manage-button"
              title="Manage Bibles and ems.church plan"
              aria-label="Manage Bibles and ems.church plan"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
                <circle cx="5.5" cy="4" r="1.4" fill="var(--window-bg-color)" />
                <circle cx="10.5" cy="8" r="1.4" fill="var(--window-bg-color)" />
                <circle cx="6.5" cy="12" r="1.4" fill="var(--window-bg-color)" />
              </svg>
              <span id="bibleManageTranslationsLabel">Bibles</span>
            </button>
          </div>
          <div class="bible-workspace__selectors">
            <select id="bibleVersionSelect" class="display-select" aria-label="Bible version"></select>
            <select id="bibleEditionSelect" class="display-select" aria-label="Bible edition" hidden></select>
          </div>
          <div id="bibleVersionAttribution" class="bible-version-attribution" role="note"></div>
          <div id="biblePlanBanner" class="bible-plan-banner" role="region" aria-label="Licensed Web Bibles" hidden>
            <div class="bible-plan-banner__header">
              <span class="bible-plan-banner__title">Licensed Web Bibles</span>
              <button
                type="button"
                id="biblePlanBannerDismissBtn"
                class="bible-plan-banner__dismiss"
                title="Dismiss tip"
                aria-label="Dismiss licensed Web Bibles tip"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 4.5l7 7m0-7l-7 7" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
                </svg>
              </button>
            </div>
            <p class="bible-plan-banner__body">Project popular copyrighted translations with an ems.church plan.</p>
            <button type="button" id="biblePlanBannerActionBtn" class="bible-plan-banner__action">Plans &amp; Sign In…</button>
          </div>
          <div class="bible-reference-field">
            <input
              type="text"
              class="url-input"
              id="bibleReferenceInput"
              autocomplete="off"
              placeholder="Enter reference"
              aria-haspopup="listbox"
              aria-expanded="false"
              aria-controls="bibleReferenceSuggestions"
            >
            <button
              type="button"
              class="bible-reference-toggle"
              id="bibleReferenceToggle"
              aria-label="Show Bible books"
              aria-haspopup="listbox"
              aria-expanded="false"
              aria-controls="bibleReferenceSuggestions"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4 6l4 4 4-4"/>
              </svg>
            </button>
            <div
              id="bibleReferenceSuggestions"
              class="bible-reference-suggestions"
              role="listbox"
              aria-label="Bible reference suggestions"
              hidden
            ></div>
          </div>
          <details id="bibleRecentSection" class="bible-recent-section" hidden>
            <summary class="bible-recent-summary">
              <span>Recent Scriptures</span>
              <span id="bibleRecentCount" class="bible-recent-count" aria-label="0 recent Scriptures">0</span>
              <svg class="bible-recent-chevron" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M6 4l4 4-4 4"/>
              </svg>
            </summary>
            <div class="bible-recent-popover">
              <div class="bible-recent-header">
                <span class="bible-recent-heading">Recently used</span>
                <button type="button" id="bibleRecentClearBtn" class="bible-recent-clear" title="Clear recent Scriptures" aria-label="Clear recent Scriptures">Clear</button>
              </div>
              <div id="bibleRecentList" class="bible-recent-list" aria-label="Recently used Scriptures"></div>
              <span class="bible-recent-hint">More actions are available from each entry’s context menu</span>
            </div>
          </details>
          <div class="bible-navigator-switch" role="tablist" aria-label="Bible navigator mode">
            <button type="button" id="bibleBrowseModeBtn" class="bible-navigator-switch__button is-active" role="tab" aria-selected="true" aria-controls="bibleVerseList">Browse</button>
            <button type="button" id="bibleSearchModeBtn" class="bible-navigator-switch__button" role="tab" aria-selected="false" aria-controls="bibleSearchPanel">Search</button>
          </div>
          <div id="bibleSearchPanel" class="bible-search-panel" hidden>
            <div class="bible-search-field">
              <input
                type="search"
                class="url-input"
                id="bibleSearchInput"
                autocomplete="off"
                placeholder="Search text"
                aria-label="Search Bible text"
              >
              <button type="button" id="bibleSearchButton" class="bible-search-button" aria-label="Search Bible text">
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" d="M11.3 11.3l3 3"/>
                  <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.6"/>
                </svg>
              </button>
            </div>
            <div class="bible-search-options">
              <select id="bibleSearchScopeSelect" class="display-select" aria-label="Search scope">
                <option value="current">This Version</option>
                <option value="all">All Versions</option>
              </select>
              <div class="bible-search-mode-switch" role="group" aria-label="Match type">
                <button type="button" class="bible-search-mode-button is-active" data-search-mode="all" aria-pressed="true">All</button>
                <button type="button" class="bible-search-mode-button" data-search-mode="phrase" aria-pressed="false">Phrase</button>
                <button type="button" class="bible-search-mode-button" data-search-mode="any" aria-pressed="false">Any</button>
              </div>
            </div>
            <div id="bibleSearchStatus" class="bible-search-status" role="status"></div>
          </div>
          <div class="bible-action-row bible-navigator-actions" aria-label="Bible text actions">
            <button type="button" id="bibleShowNowBtn" class="pill-button suggested-action">Take Live</button>
            <button type="button" id="bibleInsertQueueBtn" class="pill-button secondary">Add to Schedule</button>
          </div>
          <div id="bibleVerseNavigation" class="bible-verse-navigation" role="group" aria-label="Verse navigation">
            <div class="bible-verse-navigation__buttons">
              <button type="button" id="biblePreviousVerseBtn" aria-label="Previous verse" title="Previous verse">←</button>
              <button type="button" id="bibleNextVerseBtn" aria-label="Next verse" title="Next verse">→</button>
            </div>
            <label><input type="checkbox" id="bibleVerseFollowLive" role="switch"> Follow Live</label>
            <span id="bibleVerseNavigationMode" role="status">Preview only</span>
          </div>
          <span class="bible-verse-list-hint">Click to cue · Double-click to show live · Drag to schedule</span>
          <div id="bibleVerseList" class="bible-verse-list" role="listbox" aria-label="Chapter verses">
            <div class="list-placeholder">
              <span class="list-placeholder-title">Loading Bible…</span>
            </div>
          </div>
          <div id="bibleSearchResults" class="bible-search-results" role="listbox" aria-label="Bible search results" hidden>
            <div class="list-placeholder">
              <span class="list-placeholder-title">Search Bible text</span>
              <span class="list-placeholder-hint">Choose words or an exact phrase</span>
            </div>
          </div>
        </aside>
        <section class="bible-workspace__main" aria-label="Bible text preview editor">
          <div class="bible-workspace__toolbar">
            <span id="bibleWorkspaceTitle" class="bible-workspace__title">Bible</span>
          </div>
          <div id="biblePreviewPanel" class="bible-preview-panel bible-preview-panel--audience-only">
            <section id="bibleAudiencePreviewShell" class="bible-preview-surface bible-preview-surface--audience" aria-label="Audience output preview" tabindex="0" aria-haspopup="menu">
              <span class="bible-preview-surface-label">Audience</span>
              <video id="biblePreviewBackgroundVideo" class="bible-preview-background-video" muted loop playsinline hidden></video>
              <div id="biblePreviewRender" class="bible-preview-copy scripture-render scripture-render--fullscreen">
                <div class="scripture-render__box">
                  <div id="biblePreviewText" class="bible-preview-text scripture-render__body"></div>
                  <div id="biblePreviewReference" class="bible-preview-reference scripture-render__reference"></div>
                  <div id="biblePreviewAttribution" class="bible-preview-attribution scripture-render__attribution"></div>
                </div>
              </div>
            </section>
          </div>
          <section id="bibleSlideNavigator" class="bible-slide-navigator" aria-label="Resolved Scripture slides" hidden>
            <div id="bibleSlideThumbnailList" class="bible-slide-thumbnail-list" role="listbox"></div>
            <div class="bible-slide-navigator__actions">
              <button type="button" id="biblePrevSlideBtn" class="pill-button secondary">Previous</button>
              <span id="bibleSlideStatus" class="bible-lower-third-status" aria-live="polite"></span>
              <button type="button" id="bibleNextSlideBtn" class="pill-button secondary">Next</button>
            </div>
          </section>
          <section id="bibleLowerThirdCuePanel" class="bible-lower-third-cue-panel" aria-labelledby="bibleLowerThirdCueHeading" data-lower-third-feature hidden>
            <div class="bible-lower-third-cue-header">
              <div class="bible-lower-third-cue-heading">
                <span id="bibleLowerThirdCueHeading" class="bible-lower-third-label">Lower Third</span>
                <span class="bible-lower-third-cue-hint">Select text to cue, then show it on the lower-third output</span>
              </div>
            </div>
            ${lowerThirdPreviewMarkup({
              prefix: "bibleLowerThirdPreview",
              ariaLabel: "Scripture lower-third preview",
              shellClass: "lower-third-preview--standalone",
            })}
            <div id="bibleLowerThirdCueList" class="bible-lower-third-cue-list" role="listbox" aria-label="Lower-third text cues" tabindex="0"></div>
            <div class="bible-lower-third-cue-actions">
              <button type="button" id="bibleLowerThirdPrevBtn" class="pill-button secondary">Previous</button>
              <span id="bibleLowerThirdStatus" class="bible-lower-third-status" aria-live="polite">Cue 1 of 1</span>
              <button type="button" id="bibleLowerThirdNextBtn" class="pill-button secondary">Next</button>
              <button type="button" id="bibleLowerThirdShowBtn" class="pill-button suggested-action">Show</button>
            </div>
          </section>
          <div id="bibleEditorDrawer" class="bible-editor-drawer" hidden>
            <div class="bible-editor-controls">
              <div class="bible-editor-header">
                <div class="bible-editor-heading">
                  <span class="bible-editor-title">Bible Style</span>
                  <span class="bible-editor-subtitle">Changes are previewed as you make them</span>
                </div>
                <button type="button" id="bibleEditorCloseBtn" class="bible-editor-close" title="Close editor" aria-label="Close Bible style editor">
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
                  </svg>
                </button>
              </div>
              <div class="bible-style-content">
                <section class="bible-style-group" aria-labelledby="bibleAudienceStyleHeading">
                  <div class="bible-style-group__heading">
                    <span id="bibleAudienceStyleHeading">Audience</span>
                    <span>Text and canvas appearance</span>
                  </div>
                  <div class="bible-style-list">
                    <label class="bible-style-row bible-style-row--wide">
                      <span class="bible-style-row__copy"><strong>Font</strong><small>Typeface used for Scripture text</small></span>
                      <select id="bibleFontInput" class="display-select">
                    <option value="'CMG Sans'">CMG Sans</option>
                    <option value="'Adwaita'">Adwaita</option>
                    <option value="'Arial'">Arial</option>
                    <option value="'Calibri'">Calibri</option>
                    <option value="'Cambria'">Cambria</option>
                    <option value="'Georgia'">Georgia</option>
                    <option value="'Segoe UI'">Segoe UI</option>
                    <option value="'Tahoma'">Tahoma</option>
                    <option value="'Times New Roman'">Times New Roman</option>
                    <option value="'Verdana'">Verdana</option>
                      </select>
                    </label>
                    <label class="bible-style-row">
                      <span class="bible-style-row__copy"><strong>Font size</strong><small>Base size before autofit</small></span>
                      <input id="bibleFontSizeInput" type="number" min="24" max="160" value="66" class="url-input bible-style-number">
                    </label>
                    <label class="bible-style-row">
                      <span class="bible-style-row__copy"><strong>Text color</strong><small>Audience Scripture and reference</small></span>
                      <input id="bibleTextColorInput" type="color" value="#ffffff">
                    </label>
                    <label class="bible-style-row">
                      <span class="bible-style-row__copy"><strong>Background color</strong><small>Shown behind media or as a solid fill</small></span>
                      <input id="bibleBackgroundColorInput" type="color" value="#000000">
                    </label>
                    <div class="bible-style-row bible-style-row--actions">
                      <span class="bible-style-row__copy"><strong>Background media</strong><small>Choose an image or looping video</small></span>
                      <span class="bible-style-row__buttons">
                        <label class="pill-button secondary bible-background-picker">
                          <input id="bibleBackgroundInput" type="file" accept="image/*,video/*" hidden>
                          <span id="bibleBackgroundLabel">Choose…</span>
                        </label>
                        <button type="button" id="bibleClearBackgroundBtn" class="pill-button secondary">Clear</button>
                      </span>
                    </div>
                  </div>
                </section>

                <section class="bible-style-group" aria-labelledby="bibleLayoutStyleHeading">
                  <div class="bible-style-group__heading">
                    <span id="bibleLayoutStyleHeading">Layout</span>
                    <span>Fitting and slide behavior</span>
                  </div>
                  <div class="bible-style-list">
                    <label class="bible-style-row">
                      <span class="bible-style-row__copy"><strong>Autofit</strong><small>Resize text to remain inside its frame</small></span>
                      <select id="bibleAutosizeModeInput" class="display-select">
                        <option value="fit">Fit</option>
                        <option value="normalize">Normalize</option>
                        <option value="none">Off</option>
                      </select>
                    </label>
                    <label class="bible-style-row">
                      <span class="bible-style-row__copy"><strong>Minimum size</strong><small>Smallest font size autofit may use</small></span>
                      <input id="bibleMinFontSizeInput" type="number" min="20" max="160" value="38" class="url-input bible-style-number">
                    </label>
                    <label class="bible-style-row bible-style-row--wide">
                      <span class="bible-style-row__copy"><strong>Transition</strong><small>Animation between Scripture slides</small></span>
                      <span class="transition-inline-controls">
                        <select id="bibleTransitionEffectInput" class="display-select" aria-label="Bible text slide transition">
                          <option value="inherit">Use Global</option>
                          <option value="none">Off</option>
                          <option value="fade">Fade</option>
                          <option value="slide-left">Slide Left</option>
                          <option value="slide-right">Slide Right</option>
                          <option value="zoom">Zoom</option>
                        </select>
                        <input id="bibleTransitionDurationInput" type="number" min="0" max="3000" step="50" value="350" class="url-input transition-duration-input" aria-label="Bible text transition duration in milliseconds">
                      </span>
                    </label>
                    <div class="bible-style-row bible-style-row--actions">
                      <span class="bible-style-row__copy"><strong>Defaults</strong><small>Use this fitting behavior for new Bible text</small></span>
                      <button type="button" id="bibleSaveLayoutDefaultsBtn" class="pill-button secondary">Save Defaults</button>
                    </div>
                  </div>
                </section>

                <section class="bible-style-group" aria-labelledby="bibleLowerThirdStyleHeading" data-lower-third-feature hidden>
                  <div class="bible-style-group__heading">
                    <span id="bibleLowerThirdStyleHeading">Lower Third</span>
                    <span>Typography, plate, and key output</span>
                  </div>
                  <div class="bible-style-list">
                    <label class="bible-style-row bible-style-row--wide">
                      <span class="bible-style-row__copy"><strong>Font</strong><small>Typeface for lower-third text</small></span>
                      <select id="bibleLowerThirdFontInput" class="display-select">
                    <option value="'CMG Sans'">CMG Sans</option>
                    <option value="'Adwaita'">Adwaita</option>
                    <option value="'Arial'">Arial</option>
                    <option value="'Calibri'">Calibri</option>
                    <option value="'Cambria'">Cambria</option>
                    <option value="'Georgia'">Georgia</option>
                    <option value="'Segoe UI'">Segoe UI</option>
                    <option value="'Tahoma'">Tahoma</option>
                    <option value="'Times New Roman'">Times New Roman</option>
                    <option value="'Verdana'">Verdana</option>
                      </select>
                    </label>
                    <label class="bible-style-row"><span class="bible-style-row__copy"><strong>Font size</strong><small>Lower-third base size</small></span><input id="bibleLowerThirdFontSizeInput" type="number" min="20" max="80" value="40" class="url-input bible-style-number"></label>
                    <label class="bible-style-row"><span class="bible-style-row__copy"><strong>Text color</strong><small>Lower-third Scripture and reference</small></span><input id="bibleLowerThirdTextColorInput" type="color" value="#ffffff"></label>
                    <label class="bible-style-row"><span class="bible-style-row__copy"><strong>Plate color</strong><small>Background behind lower-third text</small></span><input id="bibleLowerThirdBarBackgroundColorInput" type="color" value="#101010"></label>
                    <label class="bible-style-row" data-lower-third-key-color><span class="bible-style-row__copy"><strong>Key color</strong><small>Transparent key output color</small></span><input id="bibleLowerThirdChromaKeyInput" type="color" value="#00ff00"></label>
                    <div class="bible-style-row bible-style-row--actions">
                      <span class="bible-style-row__copy"><strong>Plate graphic</strong><small>Optional image or video plate</small></span>
                      <span class="bible-style-row__buttons">
                        <label class="pill-button secondary bible-background-picker"><input id="bibleLowerThirdBarBackgroundInput" type="file" accept="image/*,video/*" hidden><span id="bibleLowerThirdBarBackgroundLabel">Choose…</span></label>
                        <button type="button" id="bibleClearLowerThirdBarBackgroundBtn" class="pill-button secondary">Clear</button>
                      </span>
                    </div>
                  </div>
                </section>
              </div>
              <div class="bible-editor-actions">
                <button type="button" id="bibleApplyCurrentBtn" class="pill-button suggested-action">Apply to Selected Text</button>
                <button type="button" id="bibleApplyStyleScheduleBtn" class="pill-button secondary">Apply to Scheduled Text</button>
                <button type="button" id="bibleEditThemeBtn" class="pill-button secondary" title="Edit the shared appearance for songs and text">Theme…</button>
              </div>
            </div>
          </div>
        </section>
        </div>
        <div id="pptxPreviewContainer"></div>
        <div id="previewEmptyState" class="preview-empty-state" hidden>
          <div class="preview-empty-state__card" role="button" tabindex="0" aria-label="Add media to schedule">
            <svg class="preview-empty-state__icon" width="48" height="48" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"
                    d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>
              <path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
                    d="M12 11v6M9 14h6"/>
            </svg>
            <span class="preview-empty-state__title">Drop media here</span>
            <span class="preview-empty-state__hint">or click <strong>Add Media</strong></span>
          </div>
        </div>
        <div id="audioCuePanel" class="audio-cue-panel" hidden>
          <div class="audio-cue-icon" aria-hidden="true">Audio</div>
          <div class="audio-cue-copy">
            <span class="audio-cue-heading">Preview / Cue Audio Track</span>
            <span id="audioCueTitle" class="audio-cue-title"></span>
            <span id="audioCueStart" class="audio-cue-start">Start from: 0:00.000</span>
            <span id="audioCueHelp" class="audio-cue-help">Scrubbing is silent so the live output is not interrupted.</span>
          </div>
        </div>
        <div id="mediaCntDn"></div>
      </div>

      <div id="customControls" class="controls-overlay">

        <button class="control-button custom-media-control" id="mediaWindowRepeatButton" title="Loop off" aria-label="Loop playback" aria-pressed="false">
            <svg viewBox="0 0 24 24">
                <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v3z"/>
            </svg>
        </button>
        <span id="loopStatusBadge" class="loop-status-badge" hidden>Loop On</span>

        <button class="control-button" id="playPauseBtn">
            <svg viewBox="0 0 24 24" id="playPauseIcon"><path d="M8 5v14l11-7z"/></svg>
        </button>

        <span id="audioDestination" hidden></span>
        <span class="time-display" id="currentTime">0:00</span>
        <span id="transportTimelineShell" class="transport-timeline-shell" data-mode="live">
          <input type="range" min="0" max="100" value="0" step="0.1" class="timeline-slider" id="timeline" aria-label="Seek media">
          <span id="transportPositionLabels" class="transport-position-labels" title="The blue slider controls Cue / Next. Live timing is read-only." hidden>
            <span id="cuePositionLabel" class="transport-position-label transport-position-label--cue"></span>
            <span id="livePositionLabel" class="transport-position-label transport-position-label--live"></span>
            <span id="endsInLabel" class="transport-position-label"></span>
          </span>
        </span>
        <span class="time-display" id="durationTime">0:00</span>

        <div class="gtk-volume-popover" id="gtkVolPopover">
        <button class="gtk-control-btn" id="gtkVolBtn" aria-label="Volume">
            <svg id="gtkVolIcon" viewBox="0 0 16 16" fill="currentColor">
                <path d="M 1 5 L 4 5 L 7 2 L 7 14 L 4 11 L 1 11 Z"/>
                <path d="M 9 7.5 C 9.5 7.5 9.5 8.5 9 8.5" fill="none" stroke="currentColor" stroke-width="1" id="arc1"/>
                <path d="M 10 6 C 11 6 11 10 10 10" fill="none" stroke="currentColor" stroke-width="1" id="arc2"/>
                <path d="M 12 4 C 14 4 14 12 12 12" fill="none" stroke="currentColor" stroke-width="1" id="arc3"/>
            </svg>
        </button>

          <div class="gtk-volume-slider-container">
            <input id="gtkVolSlider"
                   type="range"
                   min="0" max="100" value="100"
                   step="1"
                   orient="vertical"
                   class="gtk-volume-slider-vertical">
          </div>
        </div>

      </div>
    </div>
  </div>`;
}

export function generateNetworkItemDialogHTML() {
  return `
    <dialog id="networkItemDialog" class="adw-dialog network-item-dialog" aria-labelledby="networkItemDialogTitle" aria-describedby="networkItemValidation">
      <form id="networkItemForm" method="dialog" class="adw-dialog__surface" novalidate>
        <header class="adw-dialog__header">
          <button type="button" id="networkItemCancelBtn" class="adw-dialog__button">Cancel</button>
          <h2 id="networkItemDialogTitle" class="adw-dialog__title">Add Network Source</h2>
          <button type="submit" id="networkItemAddBtn" class="adw-dialog__button adw-dialog__button--suggested" disabled>Add</button>
        </header>
        <div class="adw-dialog__body">
          <section class="network-item-dialog__group" aria-label="Source">
            <div class="network-item-dialog__group-title">Source</div>
            <div class="network-item-dialog__list">
              <label class="network-item-row network-item-row--entry" for="networkItemUrlInput">
                <span class="network-item-row__text">
                  <span class="network-item-row__title">Address</span>
                </span>
                <input id="networkItemUrlInput" class="network-item-entry" type="url" inputmode="url" autocomplete="url" autocapitalize="none" spellcheck="false" placeholder="https://example.com/live.m3u8" required>
              </label>
              <label class="network-item-row network-item-row--entry" for="networkItemNameInput">
                <span class="network-item-row__text">
                  <span class="network-item-row__title">Name</span>
                </span>
                <input id="networkItemNameInput" class="network-item-entry" type="text" autocomplete="off" placeholder="Optional">
              </label>
            </div>
          </section>

          <section class="network-item-dialog__group" aria-label="Type">
            <fieldset class="network-item-kind">
              <legend class="network-item-dialog__group-title">Type</legend>
              <div class="network-item-dialog__list network-item-dialog__list--radio">
                <label>
                  <input type="radio" name="networkItemKind" value="auto" checked>
                  <span class="network-item-row__text">
                    <span class="network-item-row__title">Automatic</span>
                    <span class="network-item-row__subtitle">Detect the best playback mode</span>
                  </span>
                </label>
                <label>
                  <input type="radio" name="networkItemKind" value="stream">
                  <span class="network-item-row__text">
                    <span class="network-item-row__title">Live Stream</span>
                    <span class="network-item-row__subtitle">Start at the live position</span>
                  </span>
                </label>
                <label>
                  <input type="radio" name="networkItemKind" value="video">
                  <span class="network-item-row__text">
                    <span class="network-item-row__title">Video or File</span>
                    <span class="network-item-row__subtitle">Allow scheduled start times</span>
                  </span>
                </label>
                <label>
                  <input type="radio" name="networkItemKind" value="audio">
                  <span class="network-item-row__text">
                    <span class="network-item-row__title">Audio</span>
                  </span>
                </label>
              </div>
            </fieldset>
          </section>

          <p id="networkItemValidation" class="network-item-validation" role="status" aria-live="polite"></p>
        </div>
      </form>
    </dialog>
  `;
}

export function queueTypeIconMarkup(itemOrType) {
  const item =
    typeof itemOrType === "object" && itemOrType !== null
      ? itemOrType
      : { type: itemOrType };
  if (item?.missing) {
    return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 1.5l6.2 11A1 1 0 0 1 13.3 14H2.7a1 1 0 0 1-.9-1.5l6.2-11zM7.3 6.2v3.9h1.4V6.2H7.3zm0 5.2v1.4h1.4v-1.4H7.3z"/></svg>`;
  }
  if (typeof item.path === "string" && /^(https?|rtsp|rtmp):/i.test(item.path)) {
    return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none"><circle cx="8" cy="8" r="2" fill="currentColor"/><path d="M5.5 5.5a3.5 3.5 0 0 0 0 5M10.5 5.5a3.5 3.5 0 0 1 0 5M3.3 3.3a6.7 6.7 0 0 0 0 9.4M12.7 3.3a6.7 6.7 0 0 1 0 9.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>`;
  }
  const type = item.type;
  switch (type) {
    case "section":
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 3h12v2H2V3zm0 4h8v2H2V7zm0 4h12v2H2v-2z"/></svg>`;
    case "video":
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V8.5l3 2V4.5l-3 2V4a1 1 0 0 0-1-1H2z"/></svg>`;
    case "audio":
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M12 1v9.5a2.5 2.5 0 1 1-1-2.15V5H8V1h4zM5.5 9A1.5 1.5 0 1 0 7 10.5 1.5 1.5 0 0 0 5.5 9z"/></svg>`;
    case "image":
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 2h12v12H2V2zm1 1v8.59l2.5-2.5 2 2L13 5.41V3H3zm7.5 1a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z"/></svg>`;
    case "pptx":
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 2h8l4 4v8H2V2zm8 1.2V6h2.8L10 3.2zM4 8h8v1H4V8zm0 2h8v1H4v-1z"/></svg>`;
    case "bible":
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3 1.5h8.5A1.5 1.5 0 0 1 13 3v11.5H4.5A1.5 1.5 0 0 1 3 13V1.5zM4.5 12.5a.5.5 0 0 0 0 1H12v-1H4.5zM6 4h4v1H8.5v4H7.5V5H6V4z"/></svg>`;
    case "song":
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
    default:
      return `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3 2h10v12H3V2zm1 1v10h8V3H4zm1 1h6v1H5V4zm0 2h4v1H5V6zm0 2h6v1H5V8z"/></svg>`;
  }
}
