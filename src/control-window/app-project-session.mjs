/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Project save/load/autosave, snapshots, relinking, and preflight checks.
 */

import {
  bibleQueuePath, classifyQueueMediaType, isBiblePath, isFileBackedMediaPath, isSongPath,
  normalizeLiveSource, queueBasename,
} from "../shared/app-media-utils.mjs";
import {
  applyOutputHoldPreferences, getOutputHoldLogoSettings, normalizeOutputHoldPreferences,
  OUTPUT_HOLD_TRANSITION_MS,
} from "../shared/app-output-hold.mjs";
import {
  deckQueuePath, deckToTransientSong, normalizeSlideDeck, parseDeckQueuePath,
} from "../shared/app-slide-utils.mjs";
import { parseSongQueuePath, songQueuePath } from "../shared/app-song-utils.mjs";
import { invalidateQueueUndoToastAfterMutation, showGnomeToast } from "../shared/app-toasts.mjs";
import { createSerializedAsyncQueue } from "../shared/async-operation-ownership.mjs";
import { writeAutosaveChunks } from "../shared/autosave-stream.mjs";
import {
  generateProjectGuid, normalizeProjectGuid, projectGuidFromSnapshot,
} from "../shared/project-guid.mjs";
import {
  overridesFromProjectScriptureText, projectScriptureTextFromOverrides,
} from "../shared/project-scripture.mjs";
import {
  DEFAULT_SCHEDULE_GROUP_NAME, scheduleGroupMembershipSteps,
} from "../shared/schedule-item-availability.mjs";
import { scheduleNoteFields } from "../shared/schedule-item-notes.mjs";
import { normalizeItemTheme } from "../shared/theme-item-overrides.mjs";
import { clearBackgroundAudio, loadBackgroundAudioTrack } from "./app-background-audio.mjs";
import {
  applyProjectBibleStyle, applyRememberedBibleVersion,
  fallbackUnavailableBibleTranslationsOnLoad, parseBibleQueuePath, projectBibleQueueName,
  projectBibleReferenceEntryForQueueItem, projectBibleReferenceOnlyEntry,
  projectScriptureOverrides, resolvedBibleStyleDefaults, syncBibleStyleControlsFromState,
} from "./app-bible-workspace.mjs";
import { isNetworkStreamSource } from "./app-confidence-monitor.mjs";
import { resetStageContentForProjectChange } from "./app-live-outputs.mjs";
import {
  applyPinnedMediaSource, invalidateQueueMediaChecks, liveSourcePinnedModifiedTime, loopEnabledForQueueItem,
  mediaPathSupportsLoop, mediaPinPayloadForItem, queueItemUsesPackagedMedia,
  refreshMissingFlagsAndWarn, scheduleMediaWatchSync,
} from "./app-media-loop.mjs";
import { isLocalAppWindowPresentationActive } from "./app-media-runtime.mjs";
import { installPreviewEventHandlers, setSBFormMediaPlayer } from "./app-operator-chrome.mjs";
import {
  loadQueueItemIntoControlWindow, loadQueueItemIntoPreviewCue, updatePreviewCueUI,
} from "./app-presentation-playback.mjs";
import { normalizeItemSlideTransitionOverride, projectThemeDefaults, setPresentationThemeState } from "./app-presentation-theme.mjs";
import { syncCurrentPptxSlideForProjectSnapshot } from "./app-preview-controller.mjs";
import { nextPreviewLoadToken } from "./app-preview-playback.mjs";
import { resetPreviewSurfaceToEmptyState } from "./app-preview-surfaces.mjs";
import {
  isQueueItemBible, isQueueItemSong, isQueueItemTransitionCapable,
  isScheduleItemCurrentlyPlayable, queueIndexInRange,
} from "./app-queue-items.mjs";
import {
  isQueuePresentationActive, queueClearBlockedByLivePresentation, queueItemCueStartTime,
  setSelectedQueueAnchor,
} from "./app-queue-playback.mjs";
import { getPathForFile, invoke, prewarmScheduleMediaPaths, send } from "./app-renderer-bridge.mjs";
import { MEDIAPLAYER } from "../shared/operating-mode.mjs";
import { currentMode } from "./app-chrome-state.mjs";
import { activeLowerThirdContentType, bibleLowerThirdOutputActive, projectStageConfig, setStageDisplay, setStageProfile, stageContentCache, setOutputState } from "./app-output-state.mjs";
import { isActiveMediaWindow } from "./app-playback-state.mjs";
import { currentQueueIndex, mediaQueue, previewCueIndex, setScheduleState } from "./app-schedule-state.mjs";
import { clearSlideUndoHistory, closeSongEditor } from "./app-song-slides-workspace.mjs";
import { setPreviewState } from "./app-preview-state.mjs";
import { notifyPresentationChanged } from "./app-presentation-events.mjs";
import { renderQueue } from "./app-schedule-view.mjs";
import { updateDynUI } from "./app-operator-refresh.mjs";

function queueItemLiveSource(item) {
  if (!item || isQueueItemBible(item) || !isFileBackedMediaPath(item.path)) {
    return undefined;
  }
  const normalized = normalizeLiveSource(item.path, item.liveSource, {
    type: item.type || classifyQueueMediaType(item.path),
    originalPath: item.originalPath || item.path,
    mode: currentProjectStorageMode === "packed" ? "packaged" : undefined,
  });
  item.liveSource = normalized;
  return normalized;
}

function restoreOperatingMode(mode) {
  const targetMode = MEDIAPLAYER;
  if (currentMode === targetMode) return;
  const radio = document.getElementById("MdPlyrRBtnFrmID");
  if (radio) radio.checked = true;
  setSBFormMediaPlayer();
  installPreviewEventHandlers();
}

const PROJECT_SCHEMA_VERSION = 2;

const AUTOSAVE_WRITE_DEBOUNCE_MS = 300;

let autosaveWriteTimer = null;

let autosaveWriteWaiters = [];
let autosaveRevision = 0;
let committedAutosaveRevision = -1;

let currentProjectPath = "";

// Unnamed projects and unverified copies need an explicit save destination.
let currentProjectNeedsSaveAs = false;

let currentProjectStorageMode = "working";
let projectBackgroundAudio = null;

let currentProjectGuid = generateProjectGuid();

let currentProjectCreated = new Date().toISOString();

// Serialize extraction, cue preparation, main-process commit and renderer
// activation so another read cannot discard media that is still in use.
const projectOpenQueue = createSerializedAsyncQueue();
let projectSessionRevision = 0;
let projectStartupState = "pending";

function markProjectStartupReady() {
  projectStartupState = "ready";
}

function markProjectStartupFailed() {
  if (projectStartupState === "pending") projectStartupState = "failed";
}

function shouldFlushProjectOnClose() {
  return projectStartupState === "ready" || projectSessionIsActive();
}

// Public save/export actions share the open transaction. Its preservation step
// calls the underlying save directly while it already owns the queue.
function forCurrentProject(action) {
  return (...args) => {
    const revision = projectSessionRevision;
    return projectOpenQueue.run(() => {
      if (revision !== projectSessionRevision) return false;
      return action(...args);
    });
  };
}

let autosaveInFlight = null;

function restoredQueueMediaType(savedType, itemPath) {
  if (["video", "audio", "image", "pptx", "file"].includes(savedType)) {
    return savedType;
  }
  return classifyQueueMediaType(itemPath);
}

function liveSourceSnapshotFields(liveSource) {
  if (!liveSource || typeof liveSource !== "object") return undefined;
  return {
    mode: liveSource.mode === "packaged" ? "packaged" : "linked",
    strategy: liveSource.strategy === "snapshot" ? "snapshot" : "reference",
    stagingTier: liveSource.stagingTier === "full" ? "full" : "warn-only",
    originalPath:
      typeof liveSource.originalPath === "string" ? liveSource.originalPath : undefined,
    snapshotId:
      typeof liveSource.snapshotId === "string" ? liveSource.snapshotId : undefined,
    pinnedMtimeMs: Number.isFinite(liveSource.pinnedMtimeMs)
      ? liveSource.pinnedMtimeMs
      : undefined,
    pinnedSizeBytes: Number.isFinite(liveSource.pinnedSizeBytes)
      ? liveSource.pinnedSizeBytes
      : undefined,
    pinnedFileHash:
      typeof liveSource.pinnedFileHash === "string"
        ? liveSource.pinnedFileHash
        : undefined,
    previousSnapshotId:
      typeof liveSource.previousSnapshotId === "string"
        ? liveSource.previousSnapshotId
        : undefined,
    reason: typeof liveSource.reason === "string" ? liveSource.reason : undefined,
  };
}

function queueItemPreflightCheckPayload(item) {
  const liveSource = queueItemLiveSource(item);
  const sourcePath =
    liveSource?.mode === "linked"
      ? liveSource.originalPath || item.originalPath || item.path
      : item.path;
  return {
    path: sourcePath,
    queuePath: item.path,
    sizeBytes: Number.isFinite(liveSource?.pinnedSizeBytes)
      ? liveSource.pinnedSizeBytes
      : item.sizeBytes,
    modifiedTime: liveSourcePinnedModifiedTime(liveSource) || item.modifiedTime,
    fileHash: liveSource?.pinnedFileHash || item.fileHash,
    fileHashAlg: item.fileHashAlg,
    verifyHash: Boolean(item.pendingMediaUpdate || item.changedSinceSave),
  };
}

function queueItemNeedsDefaultSnapshotPin(item) {
  const liveSource = queueItemLiveSource(item);
  if (!liveSource || liveSource.mode !== "linked") return false;
  if (
    liveSource.strategy === "snapshot" &&
    liveSource.stagingTier === "full" &&
    typeof liveSource.snapshotId === "string" &&
    liveSource.snapshotId.length > 0
  ) {
    return false;
  }
  if (liveSource.strategy !== "snapshot") {
    return liveSource.stagingTier === "full" || !liveSource.reason;
  }
  // createLiveSource defaults strategy to "snapshot" before pin completes.
  return !liveSource.snapshotId || liveSource.snapshotId.length === 0;
}

async function pinQueueMediaSources(items, opts = {}) {
  const targets = (Array.isArray(items) ? items : [])
    .filter(
      (item) =>
        item &&
        !isQueueItemBible(item) &&
        !isQueueItemSong(item) &&
        isFileBackedMediaPath(item.path) &&
        !queueItemUsesPackagedMedia(item),
    )
    .filter(
      (item) =>
        opts.force === true ||
        (opts.repairStaging === true && queueItemHasSafeSnapshotPin(item)) ||
        !item.liveSource ||
        !queueItemHasStoredFileHash(item) ||
        queueItemNeedsDefaultSnapshotPin(item),
    );
  if (targets.length === 0) {
    if (!opts.pendingProject) scheduleMediaWatchSync();
    return false;
  }
  const sessionRevision = projectSessionRevision;
  let changed = false;
  const pinnedTargets = [];
  const resolvedPaths = [];
  for (const item of targets) {
    if (projectSessionRevision !== sessionRevision) return false;
    const payload = mediaPinPayloadForItem(item);
    if (!payload) continue;
    const pendingUpdate = item.pendingMediaUpdate;
    try {
      const pinned = await invoke("pin-media-source", {
        ...payload,
        ...opts.pendingProject,
        verifyStagedPin: opts.repairStaging === true,
      });
      if (projectSessionRevision !== sessionRevision) return false;
      if (!opts.pendingProject && !mediaQueue.includes(item)) continue;
      if (item.path !== payload.path || item.pendingMediaUpdate !== pendingUpdate) continue;
      const applied = applyPinnedMediaSource(item, pinned, {
        request: payload,
        clearPendingMediaUpdate: opts.clearPendingMediaUpdate === true,
      });
      if (!applied) continue;
      changed = true;
      pinnedTargets.push(item);
      if (typeof pinned?.resolvedPath === "string" && pinned.resolvedPath.length > 0) {
        resolvedPaths.push(pinned.resolvedPath);
      }
    } catch (err) {
      console.error(`Failed to pin media source ${item.path}:`, err);
    }
  }
  if (projectSessionRevision !== sessionRevision) return false;
  if (pinnedTargets.length > 0 || resolvedPaths.length > 0) {
    await prewarmScheduleMediaPaths(pinnedTargets, { extraPaths: resolvedPaths });
    if (projectSessionRevision !== sessionRevision) return false;
  }
  if (opts.pendingProject) return changed;
  if (changed) {
    renderQueue();
    if (opts.skipScheduleAutosave !== true) {
      scheduleAutosaveProjectState();
    }
  }
  scheduleMediaWatchSync();
  return changed;
}

function queueItemHasSafeSnapshotPin(item) {
  const liveSource = queueItemLiveSource(item);
  return Boolean(
    liveSource &&
      liveSource.mode === "linked" &&
      liveSource.strategy === "snapshot" &&
      liveSource.stagingTier === "full" &&
      typeof liveSource.snapshotId === "string" &&
      liveSource.snapshotId.length > 0,
  );
}

function queueItemCanKeepOldMediaVersion(item) {
  return queueItemHasSafeSnapshotPin(item);
}

async function saveCurrentProjectInStorageMode({ quiet = false, backgroundAudio = projectBackgroundAudio } = {}) {
  if (!currentProjectPath || currentProjectNeedsSaveAs) {
    scheduleAutosaveProjectState();
    return false;
  }
  try {
    await syncCurrentPptxSlideForProjectSnapshot();
    const snapshot = {
      ...buildProjectStateSnapshot({ backgroundAudio }),
      backgroundAudio,
    };
    const writtenSnapshot = buildProjectStateSnapshot({
      deferNormalization: true,
      backgroundAudio,
    });
    const result = await invoke("write-project-file", {
      filePath: currentProjectPath,
      snapshot,
      mode: currentProjectStorageMode === "packed" ? "packed" : "working",
      activateProject: true,
    });
    currentProjectGuid = normalizeProjectGuid(result?.projectGuid) || currentProjectGuid;
    if (typeof result?.projectCreated === "string" && result.projectCreated.length > 0) {
      currentProjectCreated = result.projectCreated;
    }
    savedContent = projectSwitchContentFingerprint({
      ...writtenSnapshot,
      projectGuid: currentProjectGuid,
      projectCreated: currentProjectCreated,
      project: {
        ...writtenSnapshot.project,
        guid: currentProjectGuid,
        created: currentProjectCreated,
      },
    });
    updateProjectWindowTitle(false);
    scheduleAutosaveProjectState();
    refreshBaselinesAfterSave();
    if (!quiet) showGnomeToast("Project saved");
    return true;
  } catch (err) {
    console.error("Failed to save project:", err);
    if (!quiet) showGnomeToast("Failed to save project");
    return false;
  }
}

function queueItemHasStoredFileHash(item) {
  return (
    typeof item?.fileHash === "string" &&
    typeof item?.fileHashAlg === "string" &&
    item.fileHash.length > 0
  );
}

function queueItemFingerprintSnapshotFields(item, bibleEntry) {
  if (bibleEntry) return {};
  if (typeof item.fileHash === "string" && typeof item.fileHashAlg === "string") {
    return { fileHash: item.fileHash, fileHashAlg: item.fileHashAlg };
  }
  return {};
}

function normalizedQueueItemId(value) {
  return typeof value === "string" ? value.trim() : "";
}

function ensureProjectQueueItemId(item, prefix, usedIds = null) {
  let id = normalizedQueueItemId(item?.id);
  if (!id || usedIds?.has(id)) {
    do {
      id = `${prefix}-${generateProjectGuid()}`;
    } while (usedIds?.has(id));
  }
  item.id = id;
  usedIds?.add(id);
  return id;
}

function* projectQueueIdentitySteps(preserveExistingGroups) {
  const usedIds = new Set();
  for (const item of mediaQueue) {
    yield;
    if (!item || typeof item !== "object") continue;
    ensureProjectQueueItemId(item, item.type === "section" ? "section" : "cue", usedIds);
    if (item.type === "section" && item.parentId == null) item.parentId = null;
  }
  yield* scheduleGroupMembershipSteps(mediaQueue, preserveExistingGroups);
}

function ensureProjectQueueIdentityAndGroups({ preserveExistingGroups = false } = {}) {
  for (const _ of projectQueueIdentitySteps(preserveExistingGroups)) {}
}

function buildProjectQueueSnapshot() {
  // Save the membership that was loaded or deliberately assigned by queue
  // mutations. Only missing or dangling group ids fall back to position.
  ensureProjectQueueIdentityAndGroups({ preserveExistingGroups: true });
  return mediaQueue.map(item => buildProjectQueueItemSnapshot(item));
}

function buildProjectQueueItemSnapshot(item, deferNormalization = false) {
  if (item?.type === "section") {
    return {
      id: ensureProjectQueueItemId(item, "section"),
      type: "section",
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : DEFAULT_SCHEDULE_GROUP_NAME,
      collapsed: item.collapsed === true,
      parentId: normalizedQueueItemId(item.parentId) || null,
      ...scheduleNoteFields(item),
    };
  }
  const bibleEntry = isQueueItemBible(item)
    ? projectBibleReferenceEntryForQueueItem(item, deferNormalization)
    : null;
  const songEntry = isQueueItemSong(item) ? item : null;
  const deckBackedEntry = songEntry?.deckSnapshot ? songEntry : null;
  const itemPath = bibleEntry
    ? bibleQueuePath(bibleEntry.reference, bibleEntry.version)
    : songEntry
      ? item.type === "deck"
        ? deckQueuePath(
            songEntry.deckSnapshot?.id || songEntry.source?.deckId || "deck",
            songEntry.render?.currentSectionId || songEntry.source?.pageId || null,
          )
        : songQueuePath(songEntry.deckSnapshot?.id || songEntry.songSnapshot?.id || parseSongQueuePath(songEntry.path) || songEntry.source?.songId || "song")
      : item.path;
  const itemName = bibleEntry
    ? projectBibleQueueName(bibleEntry)
    : songEntry
      ? songEntry.name || songEntry.songSnapshot?.title || "Song"
      : item.name;
  return {
    id: ensureProjectQueueItemId(item, "cue"),
    groupId: normalizedQueueItemId(item.groupId) || null,
    ...scheduleNoteFields(item),
    presentationId:
      bibleEntry && typeof item.presentationId === "string"
        ? item.presentationId
        : undefined,
    path: itemPath,
    name: itemName,
    type: bibleEntry ? "bible" : songEntry ? (item.type === "deck" ? "deck" : "song") : item.type,
    missing: bibleEntry || songEntry ? false : item.missing === true,
    originalPath:
      typeof item.originalPath === "string" && item.originalPath.length > 0 && !bibleEntry && !songEntry
        ? item.originalPath
        : itemPath,
    originalName:
      typeof item.originalName === "string" && item.originalName.length > 0 && !bibleEntry && !songEntry
        ? item.originalName
        : itemName || queueBasename(itemPath),
    ...queueItemFingerprintSnapshotFields(item, bibleEntry),
    sizeBytes: Number.isFinite(item.sizeBytes) && !bibleEntry && !songEntry ? item.sizeBytes : undefined,
    modifiedTime:
      typeof item.modifiedTime === "string" && !bibleEntry && !songEntry ? item.modifiedTime : undefined,
    liveSource: !bibleEntry && !songEntry ? liveSourceSnapshotFields(item.liveSource) : undefined,
    networkSource:
      !bibleEntry && !songEntry && item.networkSource && typeof item.networkSource === "object"
        ? { ...item.networkSource }
        : undefined,
    autoAdvance: item.autoAdvance !== false,
    cueStartTime: bibleEntry || songEntry ? 0 : queueItemCueStartTime(item),
    cueVolume: Number.isFinite(item.cueVolume) ? item.cueVolume : undefined,
    loop: bibleEntry || songEntry ? false : loopEnabledForQueueItem(item),
    pptxSlideIndex: Number.isFinite(item.pptxSlideIndex) && !bibleEntry && !songEntry
      ? item.pptxSlideIndex
      : undefined,
    transition: isQueueItemTransitionCapable(item)
      ? normalizeItemSlideTransitionOverride(item.transition)
      : undefined,
    bible: bibleEntry || undefined,
    source: songEntry?.source,
    songSnapshot: deckBackedEntry ? undefined : songEntry?.songSnapshot,
    deckSnapshot: songEntry?.deckSnapshot && !deferNormalization ? normalizeSlideDeck(songEntry.deckSnapshot) : songEntry?.deckSnapshot || undefined,
    sequence: songEntry?.sequence,
    render: songEntry?.render,
    itemTheme: deferNormalization ? item.itemTheme || bibleEntry?.itemTheme || null : normalizeItemTheme(item.itemTheme || bibleEntry?.itemTheme),
  };
}

function buildProjectOutputHoldSnapshot() {
  const settings = getOutputHoldLogoSettings();
  return {
    logoPath: settings.logoPath,
    logoFit: settings.logoFit,
    logoBackground: settings.logoBackground,
    holdTransitionDurationMs: OUTPUT_HOLD_TRANSITION_MS,
  };
}

function buildProjectOutputsSnapshot() {
  setOutputState({ projectStageConfig: {
    display: document.getElementById("stageDisplaySelect")?.value || projectStageConfig.display || "",
    profile: document.getElementById("stageProfileSelect")?.value || projectStageConfig.profile || "current-next",
  } });
  return {
    schema: "ems.project-outputs.v1",
    stage: {
      ...projectStageConfig,
    },
  };
}

function buildProjectStateSnapshot(opts = {}) {
  const projectGuid = normalizeProjectGuid(opts.projectGuid) || currentProjectGuid;
  const projectCreated =
    typeof opts.projectCreated === "string" && opts.projectCreated.length > 0
      ? opts.projectCreated
      : currentProjectCreated;
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    projectPath: opts.projectPath ?? (currentProjectPath || ""),
    projectGuid,
    projectCreated,
    project: {
      guid: projectGuid,
      name: "EMS Project",
      created: projectCreated,
    },
    projectStorageMode: currentProjectStorageMode,
    backgroundAudio: Object.hasOwn(opts, "backgroundAudio")
      ? opts.backgroundAudio
      : projectBackgroundAudio,
    projectScriptureText: projectScriptureTextFromOverrides(projectScriptureOverrides),
    projectThemes: projectThemeDefaults,
    projectOutputHold: buildProjectOutputHoldSnapshot(),
    projectOutputs: buildProjectOutputsSnapshot(),
    currentMode,
    currentQueueIndex,
    previewCueIndex,
    mediaQueue: opts.queue ?? (opts.deferNormalization === true
      ? (ensureProjectQueueIdentityAndGroups({ preserveExistingGroups: true }),
         mediaQueue.map(item => buildProjectQueueItemSnapshot(item, true)))
      : buildProjectQueueSnapshot()),
  };
}

let savedContent = null;
let projectModified = false;
let recoveredProject = false;
let autosaveFailed = false;
let projectStatusInstalled = false;
function paintProjectStatus(failed = autosaveFailed) {
  autosaveFailed = failed;
  const label = document.getElementById("autosaveStatus");
  if (!label) return;
  label.hidden = !failed;
  document.getElementById("retryAutosave").hidden = !failed;
  document.getElementById("recoveryBanner").hidden = !recoveredProject;
}

export function installProjectStatus() {
  if (!projectSessionIsActive()) savedContent = projectSwitchContentFingerprint();
  if (!projectStatusInstalled) {
    projectStatusInstalled = true;
    document.addEventListener("click", event => {
      if (event.target.closest?.("#retryAutosave")) void scheduleAutosaveProjectState();
      if (event.target.closest?.("#recoverySave")) void requestProjectSaveAs();
    });
  }
  updateProjectWindowTitle();
}

function projectSessionIsActive() {
  return Boolean(currentProjectPath || projectBackgroundAudio || projectModified) || mediaQueue.length > 0 ||
    (savedContent !== null && savedContent !== projectSwitchContentFingerprint());
}

function projectContent(snapshot) {
  // Playback position, navigation and disk checks are independent of edits.
  function* items() {
    for (const item of snapshot.mediaQueue) {
      const { fileHash, fileHashAlg, sizeBytes, modifiedTime, liveSource, missing, ...content } = item;
      yield content;
    }
  }
  return {
    backgroundAudio: snapshot.backgroundAudio,
    projectScriptureText: snapshot.projectScriptureText,
    projectThemes: snapshot.projectThemes,
    projectOutputHold: snapshot.projectOutputHold,
    projectOutputs: snapshot.projectOutputs,
    mediaQueue: items(),
  };
}

function projectSwitchContentFingerprint(snapshot = buildProjectStateSnapshot({ deferNormalization: true })) {
  const content = projectContent(snapshot);
  return JSON.stringify({ ...content, mediaQueue: [...content.mediaQueue] });
}

// Compare in chunks, stopping at the first edit. Avoid building a second
// project-sized string or normalizing an entire schedule on the UI thread.
async function projectHasChanges(snapshot, checkpoint) {
  const baseline = savedContent;
  if (baseline === null) return true;
  let offset = 0;
  const changed = new Error("Content changed");
  try {
    await writeAutosaveChunks(projectContent(snapshot), chunk => {
      if (!baseline.startsWith(chunk, offset)) throw changed;
      offset += chunk.length;
    }, checkpoint);
    return offset !== baseline.length;
  } catch (error) {
    if (error !== changed) throw error;
    return true;
  }
}

function assertProjectSwitchContentUnchanged(fingerprint) {
  if (fingerprint === projectSwitchContentFingerprint()) return;
  const error = new Error("The current project changed while opening another one. Try opening it again to save your edits.");
  error.code = "EMS_PROJECT_SWITCH_BLOCKED";
  throw error;
}

function projectSwitchBlockedByLiveOutput() {
  return queueClearBlockedByLivePresentation() ||
    isActiveMediaWindow() ||
    isLocalAppWindowPresentationActive() ||
    bibleLowerThirdOutputActive ||
    Boolean(activeLowerThirdContentType);
}

function assertProjectSwitchIsIdle() {
  if (!projectSwitchBlockedByLiveOutput()) return;
  const error = new Error("Stop the live presentation before opening another project.");
  error.code = "EMS_PROJECT_SWITCH_BLOCKED";
  throw error;
}

function updateProjectWindowTitle(modified = projectModified) {
  projectModified = modified;
  const name = currentProjectPath ? queueBasename(currentProjectPath) : "Untitled Project";
  const title = (modified ? "• " : "") + name;
  if (document.title !== title) document.title = title;
  const header = document.getElementById("WindowTitle");
  if (header) {
    header.textContent = title;
    header.title = title;
  }
  paintProjectStatus();
}

async function syncActiveProjectPathToMain(projectPath) {
  try {
    await invoke("set-active-project-path", {
      projectPath: typeof projectPath === "string" ? projectPath : "",
      projectGuid: currentProjectGuid,
    });
  } catch (err) {
    console.error("set-active-project-path failed:", err);
  }
}

async function preserveCurrentProjectBeforeSwitch() {
  if (!projectSessionIsActive()) return;
  if (!recoveredProject && savedContent === projectSwitchContentFingerprint()) return;
  const choice = await invoke("show-renderer-message-box", {
    type: "question", title: "Switch project",
    message: "Save changes to the current project?",
    detail: "Discard replaces the current recovery copy. The last saved project file will stay unchanged.",
    buttons: ["Cancel", "Discard", "Save"], defaultId: 0, cancelId: 0,
  });
  if (choice?.response === 1) return;
  if (choice?.response !== 2 || !(await saveProject())) {
    const error = new Error("Project switch cancelled");
    error.code = "EMS_PROJECT_SWITCH_BLOCKED";
    throw error;
  }
  try {
    await flushAutosaveOnClose();
  } catch (error) {
    const switchError = new Error("Autosave failed; project switch cancelled", { cause: error });
    switchError.code = "EMS_AUTOSAVE_FAILED";
    throw switchError;
  }
  // A presentation may have started while the project file was being saved.
  assertProjectSwitchIsIdle();
}

async function cleanupStagingForCurrentProjectBeforeSwitch({ alreadyPreserved = false } = {}) {
  if (!projectSessionIsActive()) return;
  if (!alreadyPreserved) await preserveCurrentProjectBeforeSwitch();
  assertProjectSwitchIsIdle();
  try {
    await invoke("cleanup-project-staging", {
      projectPath: currentProjectPath || "",
      projectGuid: currentProjectGuid,
      mediaQueue: buildProjectQueueSnapshot(),
    });
  } catch (err) {
    console.error("cleanup-project-staging failed:", err);
  }
}

function applyProjectStateSnapshot(state, opts = {}) {
  if (!state || typeof state !== "object") return Promise.resolve(false);
  if (!Array.isArray(state.mediaQueue)) return Promise.resolve(false);

  const applyState = async () => {
    const skipStagingCleanup = opts.skipStagingCleanup === true;
    const outgoingFingerprint = skipStagingCleanup
      ? null
      : opts.outgoingFingerprint ?? projectSwitchContentFingerprint();
    if (!skipStagingCleanup) assertProjectSwitchIsIdle();
    if (!skipStagingCleanup && projectSessionIsActive()) {
      await cleanupStagingForCurrentProjectBeforeSwitch({
        alreadyPreserved: opts.outgoingProjectPreserved === true,
      });
    }
    if (!skipStagingCleanup) assertProjectSwitchIsIdle();

    const nextProjectPath =
      typeof state.projectPath === "string" ? state.projectPath : currentProjectPath || "";
    const nextProjectGuid = projectGuidFromSnapshot(state) || generateProjectGuid();
    const nextStorageMode = state.projectStorageMode === "packed" ? "packed" : "working";
    const sessionRevision = projectSessionRevision;
    const incomingThemes = state.projectThemes && typeof state.projectThemes === "object"
      ? structuredClone(state.projectThemes)
      : null;
    const incomingScriptureOverrides = overridesFromProjectScriptureText(state.projectScriptureText);
    const incomingBibleDefaults = resolvedBibleStyleDefaults(incomingScriptureOverrides);
    const incomingQueue = state.mediaQueue
      .map((x) => {
        if (!x || typeof x !== "object") return null;
        const rawPath = typeof x.path === "string" ? x.path : "";
        const isBibleItem =
          x.type === "bible" ||
          isBiblePath(rawPath) ||
          (x.bible && typeof x.bible === "object");
        const isSongItem =
          x.type === "song" ||
          x.type === "deck" ||
          isSongPath(rawPath) ||
          (x.songSnapshot && typeof x.songSnapshot === "object") ||
          (x.deckSnapshot && typeof x.deckSnapshot === "object");
        const bibleEntry = isBibleItem
          ? projectBibleReferenceOnlyEntry(x.bible || {}, {
              pathEntry: parseBibleQueuePath(rawPath),
              defaults: incomingBibleDefaults,
            })
          : null;
        if (x.type === "section") {
          return {
            id: typeof x.id === "string" && x.id.trim() ? x.id : `section-${generateProjectGuid()}`,
            type: "section",
            name: typeof x.name === "string" && x.name.trim() ? x.name.trim() : DEFAULT_SCHEDULE_GROUP_NAME,
            collapsed: x.collapsed === true,
            parentId: normalizedQueueItemId(x.parentId) || null,
            ...scheduleNoteFields(x),
          };
        }
        const itemPath = bibleEntry
          ? bibleQueuePath(bibleEntry.reference, bibleEntry.version)
          : isSongItem
            ? x.type === "deck"
              ? deckQueuePath(
                  x.deckSnapshot?.id || x.source?.deckId || parseDeckQueuePath(rawPath)?.deckId || "deck",
                  x.render?.currentSectionId || x.source?.pageId || parseDeckQueuePath(rawPath)?.pageId || null,
                )
              : songQueuePath(
                  x.deckSnapshot?.id || x.songSnapshot?.id || parseSongQueuePath(rawPath) || x.source?.songId || "song",
                )
            : rawPath;
        if (!itemPath) return null;
        const itemName = bibleEntry
          ? projectBibleQueueName(bibleEntry)
          : isSongItem
            ? typeof x.name === "string" && x.name.length > 0
              ? x.name
              : x.songSnapshot?.title || "Song"
            : typeof x.name === "string" && x.name.length > 0
              ? x.name
              : queueBasename(itemPath);
        const mediaType = restoredQueueMediaType(x.type, itemPath);
        const item = {
          id: normalizedQueueItemId(x.id) || `cue-${generateProjectGuid()}`,
          groupId: Object.prototype.hasOwnProperty.call(x, "groupId")
            ? normalizedQueueItemId(x.groupId) || null
            : undefined,
          ...scheduleNoteFields(x),
          presentationId: bibleEntry
            ? typeof x.presentationId === "string" && x.presentationId.trim()
              ? x.presentationId
              : `scripture-${generateProjectGuid()}`
            : undefined,
          path: itemPath,
          name: itemName,
          type: bibleEntry ? "bible" : isSongItem ? (x.type === "deck" ? "deck" : "song") : mediaType,
          missing: bibleEntry || isSongItem ? false : x.missing === true,
          originalPath:
            typeof x.originalPath === "string" && x.originalPath.length > 0 && !bibleEntry && !isSongItem
              ? x.originalPath
              : itemPath,
          originalName:
            typeof x.originalName === "string" && x.originalName.length > 0 && !bibleEntry && !isSongItem
              ? x.originalName
              : itemName || queueBasename(itemPath),
          ...queueItemFingerprintSnapshotFields(x, bibleEntry),
          sizeBytes: Number.isFinite(x.sizeBytes) && !bibleEntry && !isSongItem ? x.sizeBytes : undefined,
          modifiedTime:
            typeof x.modifiedTime === "string" && !bibleEntry && !isSongItem ? x.modifiedTime : undefined,
          liveSource: !bibleEntry && !isSongItem
            ? normalizeLiveSource(itemPath, x.liveSource, {
                type: mediaType,
                originalPath:
                  typeof x.originalPath === "string" && x.originalPath.length > 0
                    ? x.originalPath
                    : itemPath,
                mode: nextStorageMode === "packed" ? "packaged" : undefined,
              })
            : undefined,
          networkSource:
            !bibleEntry && !isSongItem && x.networkSource && typeof x.networkSource === "object"
              ? { ...x.networkSource }
              : !bibleEntry && !isSongItem && isNetworkStreamSource(itemPath)
                ? { kind: "auto" }
                : undefined,
          autoAdvance: x.autoAdvance !== false,
          cueStartTime: bibleEntry || isSongItem ? 0 : Number.isFinite(x.cueStartTime) ? x.cueStartTime : 0,
          cueVolume: Number.isFinite(x.cueVolume) ? x.cueVolume : undefined,
          loop: bibleEntry || isSongItem ? false : x.loop === true && mediaPathSupportsLoop(itemPath),
          pptxSlideIndex: Number.isFinite(x.pptxSlideIndex) && !bibleEntry && !isSongItem ? x.pptxSlideIndex : -1,
          transition: isQueueItemTransitionCapable({
            type: bibleEntry ? "bible" : isSongItem ? "song" : mediaType,
            path: itemPath,
            songSnapshot: isSongItem
              ? x.songSnapshot || (x.deckSnapshot ? deckToTransientSong(normalizeSlideDeck(x.deckSnapshot)) : undefined)
              : undefined,
          })
            ? normalizeItemSlideTransitionOverride(x.transition)
            : undefined,
          bible: bibleEntry || undefined,
          source: isSongItem && x.source ? x.source : undefined,
          songSnapshot: isSongItem && x.songSnapshot
            ? x.songSnapshot
            : isSongItem && x.deckSnapshot
              ? deckToTransientSong(normalizeSlideDeck(x.deckSnapshot))
              : undefined,
          deckSnapshot: isSongItem && x.deckSnapshot ? normalizeSlideDeck(x.deckSnapshot) : undefined,
          sequence: isSongItem && x.sequence ? x.sequence : undefined,
          render: isSongItem && x.render ? x.render : undefined,
          itemTheme: normalizeItemTheme(x.itemTheme || x.bible?.itemTheme),
        };
        if (bibleEntry && item.itemTheme) item.bible.itemTheme = item.itemTheme;
        item.cueStartTime = queueItemCueStartTime(item);
        return item;
      })
      .filter(Boolean);

    // Prepare detached cues. Until the main process accepts the open, saves,
    // undo, preview and the window title must still belong to the old project.
    await Promise.all([
      prewarmScheduleMediaPaths(incomingQueue, { projectThemes: incomingThemes }),
      pinQueueMediaSources(incomingQueue, {
        pendingProject: { projectPath: nextProjectPath, projectGuid: nextProjectGuid },
        repairStaging: true,
      }),
    ]);
    if (projectSessionRevision !== sessionRevision) return false;
    if (!skipStagingCleanup) {
      assertProjectSwitchIsIdle();
      assertProjectSwitchContentUnchanged(outgoingFingerprint);
    }
    const nextStageProfile = ["current-only", "current-next", "notes", "clock"].includes(state.projectOutputs?.stage?.profile)
      ? state.projectOutputs.stage.profile
      : "current-next";
    await resetStageContentForProjectChange(nextStageProfile);
    if (!skipStagingCleanup) {
      assertProjectSwitchIsIdle();
      assertProjectSwitchContentUnchanged(outgoingFingerprint);
    }

    if (opts.commitOpen) {
      // The last edit check has run. Keep the outgoing controls read-only
      // until the commit settles and always release them on failure.
      const body = document.body;
      const wasInert = body?.inert;
      if (body) body.inert = true;
      try {
        await opts.commitOpen();
      } finally {
        if (body) body.inert = wasInert;
      }
    }
    if (document.getElementById("songEditorDrawer")?.hidden === false) {
      closeSongEditor({ preserveDraft: true });
    }
    projectSessionRevision++;
    currentProjectPath = nextProjectPath;
    recoveredProject = opts.session?.recovered === true;
    currentProjectNeedsSaveAs = opts.session ? opts.session.needsSaveAs !== false : !opts.commitOpen;
    updateProjectWindowTitle(opts.session?.modified === true);
    currentProjectGuid = nextProjectGuid;
    currentProjectCreated =
      typeof state.projectCreated === "string" && state.projectCreated.length > 0
        ? state.projectCreated
        : typeof state.project?.created === "string" && state.project.created.length > 0
          ? state.project.created
          : new Date().toISOString();
    currentProjectStorageMode = nextStorageMode;
    projectBackgroundAudio = state.backgroundAudio?.path ? state.backgroundAudio : null;
    if (projectBackgroundAudio) {
      void loadBackgroundAudioTrack(projectBackgroundAudio.path, projectBackgroundAudio.name, false);
    } else {
      clearBackgroundAudio();
    }
    // Keep the session identity, queue and defaults together across IPC waits.
    const activation = opts.deferMainActivation === true ? null : syncActiveProjectPathToMain(nextProjectPath);

    if (Number.isInteger(state.currentMode)) {
      restoreOperatingMode(state.currentMode);
    }
    applyProjectBibleStyle(incomingScriptureOverrides, incomingBibleDefaults);
    const preferredId = incomingThemes?.bindings?.song || incomingThemes?.bindings?.scripture;
    setPresentationThemeState({
      projectThemeDefaults: incomingThemes,
      appliedPresentationTheme: preferredId ? incomingThemes.snapshots?.[preferredId]?.theme || null : null,
    });
    applyOutputHoldPreferences(normalizeOutputHoldPreferences(
      state.projectOutputHold && typeof state.projectOutputHold === "object" ? state.projectOutputHold : {},
    ));
    if (state.projectOutputs?.stage) {
      const profile = nextStageProfile;
      setStageProfile(profile);
      setStageDisplay(String(state.projectOutputs.stage.display || ""));
      const profileSelect = document.getElementById("stageProfileSelect");
      if (profileSelect) profileSelect.value = profile;
      const displaySelect = document.getElementById("stageDisplaySelect");
      if (displaySelect && projectStageConfig.display) displaySelect.value = projectStageConfig.display;
      if (projectStageConfig.display) send("set-stage-display-index", projectStageConfig.display);
    }
    // Loading a project replaces the schedule wholesale. Invalidate a pending
    // Clear Undo before that replacement so its pre-clear snapshot can never be
    // applied over the newly opened project while post-load checks are pending.
    invalidateQueueUndoToastAfterMutation();
    // Slide checkpoints own complete deck documents. They must never survive a
    // project boundary, even when the restored preview is media or Scripture and
    // therefore does not pass through loadDeckIntoWorkspace().
    clearSlideUndoHistory();
    setScheduleState({ mediaQueue: incomingQueue }, { notify: false });
    ensureProjectQueueIdentityAndGroups({ preserveExistingGroups: true });
    const firstPlayableIndex = mediaQueue.findIndex((item) =>
      isScheduleItemCurrentlyPlayable(item),
    );
    const savedCurrentIndexInRange =
      Number.isInteger(state.currentQueueIndex) &&
      state.currentQueueIndex >= 0 &&
      state.currentQueueIndex < mediaQueue.length;
    let restoredCurrentIndex = firstPlayableIndex;
    if (
      savedCurrentIndexInRange &&
      isScheduleItemCurrentlyPlayable(mediaQueue[state.currentQueueIndex])
    ) {
      restoredCurrentIndex = state.currentQueueIndex;
    } else if (savedCurrentIndexInRange) {
      const nextPlayableIndex = mediaQueue.findIndex((item, index) =>
        index > state.currentQueueIndex && isScheduleItemCurrentlyPlayable(item),
      );
      if (nextPlayableIndex >= 0) restoredCurrentIndex = nextPlayableIndex;
    }
    const restoredPreviewIndex = queueIndexInRange(state.previewCueIndex) &&
      isScheduleItemCurrentlyPlayable(mediaQueue[state.previewCueIndex]) &&
      (state.previewCueIndex !== restoredCurrentIndex || isQueuePresentationActive())
        ? state.previewCueIndex
        : -1;
    setScheduleState({
      currentQueueIndex: restoredCurrentIndex >= 0 ? restoredCurrentIndex : -1,
      previewCueIndex: restoredPreviewIndex,
      manualBoundaryPauseIndex: -1,
    }, { notify: false });
    setPreviewState({
      pendingCueVolume: null,
      cueVolumeDirty: false,
    });
    notifyPresentationChanged();
    setSelectedQueueAnchor(queueIndexInRange(previewCueIndex) ? previewCueIndex : currentQueueIndex, {
      explicit: false,
    });
    renderQueue();
    updatePreviewCueUI();
    updateDynUI();
    syncBibleStyleControlsFromState();
    savedContent = projectModified ? null : projectSwitchContentFingerprint();
    if (currentMode === MEDIAPLAYER) {
      try {
        if (previewCueIndex >= 0) {
          await loadQueueItemIntoPreviewCue(previewCueIndex);
        } else if (currentQueueIndex >= 0) {
          await loadQueueItemIntoControlWindow(mediaQueue[currentQueueIndex], {
            previewLoadToken: nextPreviewLoadToken(),
          });
        } else {
          nextPreviewLoadToken();
          resetPreviewSurfaceToEmptyState();
        }
      } catch (err) {
        console.error("Failed to load restored preview:", err);
      }
    }
    await activation;
    scheduleMediaWatchSync();
    return true;
  };

  return applyState().catch((err) => {
    console.error("Failed to apply project state:", err);
    if (opts.commitOpen || err?.code === "EMS_AUTOSAVE_FAILED" || err?.code === "EMS_PROJECT_SWITCH_BLOCKED") throw err;
    return false;
  });
}

// A yielded snapshot may span operator edits. Discard that upload and capture
// the newer state before acknowledging any caller, including a close flush.
async function persistAutosave() {
  const session = projectSessionRevision;
  for (;;) {
    const revision = autosaveRevision;
    const superseded = new Error("Autosave changed during capture");
    function checkpoint() {
      if (session !== projectSessionRevision) throw new Error("Project changed during autosave");
      if (revision !== autosaveRevision) throw superseded;
    }
    let upload;
    try {
      const snapshot = await captureAutosaveSnapshot(checkpoint);
      if (snapshot.modified !== projectModified) updateProjectWindowTitle(snapshot.modified);
      upload = await invoke("begin-autosave-upload");
      checkpoint();
      const digest = createAutosaveDigest();
      await writeAutosaveChunks(snapshot, chunk => {
        digest.update(chunk);
        return invoke("append-autosave-chunk", upload, chunk);
      }, checkpoint);
      const result = await invoke("save-autosave-project-state", upload);
      if (result?.ok !== true) throw new Error("Autosave was not committed");
      upload = null;
      checkpoint();
      committedAutosaveRevision = revision;
      committedAutosaveSession = session;
      committedAutosaveDigest = digest.value();
      return;
    } catch (error) {
      if (error !== superseded) throw error;
    } finally {
      if (upload) await invoke("discard-autosave-upload", upload).catch(() => {});
    }
  }
}

let committedAutosaveSession = -1;
let committedAutosaveDigest = "";

function createAutosaveDigest() {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  let length = 0;
  return {
    update(chunk) {
      length += chunk.length;
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
      }
    },
    value() {
      return `${h1.toString(16)}:${h2.toString(16)}:${length}`;
    },
  };
}

async function captureAutosaveSnapshot(checkpoint) {
  let deadline = performance.now() + 4;
  for (const _ of projectQueueIdentitySteps(true)) {
    if (performance.now() < deadline) continue;
    if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
    else await new Promise(resolve => setTimeout(resolve, 0));
    checkpoint();
    deadline = performance.now() + 4;
  }
  function* queueItems() {
    for (const item of mediaQueue) yield buildProjectQueueItemSnapshot(item, true);
  }
  const snapshot = buildProjectStateSnapshot({ queue: queueItems() });
  snapshot.modified = await projectHasChanges(snapshot, checkpoint);
  checkpoint();
  snapshot.mediaQueue = queueItems();
  snapshot.needsSaveAs = currentProjectNeedsSaveAs;
  return snapshot;
}

async function computeCurrentAutosaveDigest(session) {
  const checkpoint = () => {
    if (session !== projectSessionRevision) throw new Error("Project changed during autosave");
  };
  const snapshot = await captureAutosaveSnapshot(checkpoint);
  const digest = createAutosaveDigest();
  await writeAutosaveChunks(snapshot, chunk => { digest.update(chunk); }, checkpoint);
  return digest.value();
}

async function commitLatestAutosave() {
  const session = projectSessionRevision;
  while (committedAutosaveRevision !== autosaveRevision || committedAutosaveSession !== session) {
    if (session !== projectSessionRevision) throw new Error("Project changed during autosave");
    if (autosaveInFlight && autosaveInFlight.session !== session) {
      // The previous project still owns the upload slot until its cleanup finishes.
      await autosaveInFlight.completion.catch(() => {});
      continue;
    }
    autosaveInFlight ??= {
      session,
      completion: persistAutosave().finally(() => { autosaveInFlight = null; }),
    };
    await autosaveInFlight.completion;
  }
}

function scheduleAutosaveProjectState() {
  autosaveRevision++;
  const completion = new Promise((resolve) => {
    autosaveWriteWaiters.push(resolve);
  });
  if (autosaveWriteTimer !== null) {
    clearTimeout(autosaveWriteTimer);
  }
  autosaveWriteTimer = setTimeout(async () => {
    autosaveWriteTimer = null;
    const waiters = autosaveWriteWaiters;
    autosaveWriteWaiters = [];
    const session = projectSessionRevision;
    let saved = true;
    try {
      await commitLatestAutosave();
    } catch (err) {
      saved = false;
      console.error("autosave failed:", err);
    }
    if (session === projectSessionRevision) paintProjectStatus(!saved);
    for (const resolve of waiters) resolve(saved);
  }, AUTOSAVE_WRITE_DEBOUNCE_MS);
  return completion;
}

async function stampBaselineForQueueItems(items, opts = {}) {
  const force = opts?.force === true;
  const skipScheduleAutosave = opts?.skipScheduleAutosave === true;
  const targets = (Array.isArray(items) ? items : []).filter(
    (item) =>
      item &&
      !isQueueItemBible(item) &&
      typeof item.path === "string" &&
      item.path.length > 0 &&
      (opts.clearPendingMediaUpdate === true || !item.pendingMediaUpdate) &&
      (force ||
        !(queueItemHasStoredFileHash(item) && Number.isFinite(item.sizeBytes))),
  );
  if (targets.length === 0) return false;
  const changed = await pinQueueMediaSources(targets, {
    force: true,
    skipScheduleAutosave: true,
    clearPendingMediaUpdate: opts.clearPendingMediaUpdate === true,
  });
  if (changed) {
    renderQueue();
    if (!skipScheduleAutosave) {
      scheduleAutosaveProjectState();
    }
  }
  return changed;
}

/** Persist pending autosave on app close without re-reading baselines from disk. */
async function flushAutosaveOnClose(opts = {}) {
  if (autosaveWriteTimer !== null) {
    clearTimeout(autosaveWriteTimer);
    autosaveWriteTimer = null;
  }
  const waiters = autosaveWriteWaiters;
  autosaveWriteWaiters = [];
  opts?.onProgress?.();
  const session = projectSessionRevision;
  try {
    for (;;) {
      if (session !== projectSessionRevision) throw new Error("Project changed during autosave");
      if (autosaveInFlight || committedAutosaveRevision !== autosaveRevision || committedAutosaveSession !== session) {
        await commitLatestAutosave();
      }
      opts?.onProgress?.();
      const digest = await computeCurrentAutosaveDigest(session);
      if (
        session === projectSessionRevision &&
        committedAutosaveSession === session &&
        committedAutosaveRevision === autosaveRevision &&
        committedAutosaveDigest === digest &&
        !autosaveInFlight
      ) {
        break;
      }
      if (
        session === projectSessionRevision &&
        committedAutosaveSession === session &&
        committedAutosaveRevision === autosaveRevision
      ) {
        autosaveRevision++;
      }
    }
    for (const resolve of waiters) resolve(true);
  } catch (error) {
    for (const resolve of waiters) resolve(false);
    throw error;
  }
}

/** Re-stamp baselines for all file items so the preflight resets after a save. */
function refreshBaselinesAfterSave() {
  const fileItems = mediaQueue.filter((item) => !isQueueItemBible(item));
  void stampBaselineForQueueItems(fileItems, { force: true });
}

function preflightWarningFingerprint(result) {
  if (!result || typeof result !== "object") return "";
  if (
    typeof result.currentFileHash === "string" &&
    result.currentFileHash.length > 0
  ) {
    return `${result.currentFileHashAlg || "xxh3-64"}:${result.currentFileHash}`;
  }
  const size = Number.isFinite(result.currentSizeBytes)
    ? String(result.currentSizeBytes)
    : "";
  const modified =
    typeof result.currentModifiedTime === "string" && result.currentModifiedTime.length > 0
      ? result.currentModifiedTime
      : Number.isFinite(result.currentMtimeMs)
        ? String(result.currentMtimeMs)
        : "";
  return size || modified ? `meta:${size}:${modified}` : "";
}

function acknowledgePreflightWarningForItem(item) {
  if (!item) return false;
  let changed = false;
  if (item.lastPreflightWarningFingerprint) {
    delete item.lastPreflightWarningFingerprint;
    changed = true;
  }
  if (item.pendingMediaUpdate) {
    delete item.pendingMediaUpdate;
    changed = true;
  }
  if (item.changedSinceSave) {
    item.changedSinceSave = false;
    changed = true;
  }
  return changed;
}

async function relinkMissingFilesDialog(locateItem = null) {
  const session = projectSessionRevision;
  const missingItems = mediaQueue
    .map((item, index) => ({ item, index, path: item?.path, originalPath: item?.originalPath }))
    .filter(({ item }) => item?.missing === true && (!locateItem || locateItem === item));
  const missingItemTargets = new Map(
    missingItems.map(target => [target.index, target]),
  );
  if (missingItems.length === 0) {
    showGnomeToast("No missing files to relink");
    return false;
  }

  try {
    const selection = locateItem ? await invoke("show-media-files-dialog", { locate: true }) : null;
    const folder = locateItem ? { filePath: selection?.filePaths?.[0] } : await invoke("show-relink-folder-dialog");
    if (session !== projectSessionRevision) return false;
    if (!folder || folder.canceled || !folder.filePath) return false;
    const result = locateItem ?
      { matches: [{ index: missingItems[0].index, path: folder.filePath }] } :
      await invoke("relink-missing-media", {
      searchRoot: folder.filePath,
      missingItems: missingItems.map(({ item, index }) => ({
        index,
        path: item.path,
        name: item.name,
        originalPath: item.originalPath || item.path,
        originalName: item.originalName || queueBasename(item.originalPath || item.path),
        fileHash: item.fileHash,
        fileHashAlg: item.fileHashAlg,
        sizeBytes: item.sizeBytes,
        modifiedTime: item.modifiedTime,
      })),
    });

    if (session !== projectSessionRevision) return false;
    const matches = Array.isArray(result?.matches) ? result.matches : [];
    const relinkedItems = [];
    for (const match of matches) {
      if (!Number.isInteger(match.index)) continue;
      const target = missingItemTargets.get(match.index);
      const item = target?.item;
      const currentIndex = mediaQueue.indexOf(item);
      // Folder selection and recursive matching are asynchronous. The queue
      // may have been reordered, or this item may have been removed/relinked
      // by a newer request, while that work was in flight.
      if (!item || currentIndex < 0 || item.missing !== true) continue;
      if (item.path !== target.path || item.originalPath !== target.originalPath) continue;
      invalidateQueueMediaChecks(item);
      acknowledgePreflightWarningForItem(item);
      const previousDefaultName = queueBasename(item.originalPath || item.path || "");
      item.path = match.path;
      item.type = classifyQueueMediaType(match.path);
      item.missing = false;
      item.originalPath = match.path;
      item.originalName = queueBasename(match.path);
      delete item.liveSource;
      if (locateItem) {
        for (const key of ["fileHash", "fileHashAlg", "sizeBytes", "modifiedTime", "duration"]) delete item[key];
      }
      if (Number.isFinite(match.sizeBytes)) item.sizeBytes = match.sizeBytes;
      if (typeof match.fileHash === "string") item.fileHash = match.fileHash;
      if (typeof match.fileHashAlg === "string") item.fileHashAlg = match.fileHashAlg;
      if (typeof match.modifiedTime === "string") {
        item.modifiedTime = match.modifiedTime;
      }
      if (!item.name || item.name === previousDefaultName) {
        item.name = queueBasename(match.path);
      }
      relinkedItems.push(item);
    }

    if (relinkedItems.length > 0) {
      await pinQueueMediaSources(relinkedItems, {
        force: true,
        skipScheduleAutosave: true,
        clearPendingMediaUpdate: true,
      });
      if (session !== projectSessionRevision) return false;
      renderQueue();
      const relinkedItemSet = new Set(relinkedItems);
      const currentCueItem = queueIndexInRange(previewCueIndex)
        ? mediaQueue[previewCueIndex]
        : null;
      const currentPreviewItem = queueIndexInRange(currentQueueIndex)
        ? mediaQueue[currentQueueIndex]
        : null;
      if (currentCueItem && relinkedItemSet.has(currentCueItem)) {
        await loadQueueItemIntoPreviewCue(mediaQueue.indexOf(currentCueItem));
      } else if (currentPreviewItem && relinkedItemSet.has(currentPreviewItem)) {
        await loadQueueItemIntoControlWindow(currentPreviewItem, {
          previewLoadToken: nextPreviewLoadToken(),
        });
      }
      if (session !== projectSessionRevision) return false;
      await refreshMissingFlagsAndWarn({ warn: false });
      if (session !== projectSessionRevision) return false;
      scheduleAutosaveProjectState();
    }
    if (!locateItem) await invoke("show-relink-summary-dialog", {
      searchedFolder: folder.filePath,
      matchedCount: relinkedItems.length,
      totalCount: missingItems.length,
      unresolved: Array.isArray(result?.unresolved) ? result.unresolved : [],
    });
    if (session !== projectSessionRevision) return false;
    showGnomeToast(
      relinkedItems.length === missingItems.length
        ? "Missing files relinked"
        : `Relinked ${relinkedItems.length} of ${missingItems.length} missing files`,
    );
    return relinkedItems.length > 0;
  } catch (err) {
    if (session !== projectSessionRevision) return false;
    console.error("Failed to relink missing files:", err);
    showGnomeToast("Failed to relink files");
    return false;
  }
}

export function newProject() {
  return projectOpenQueue.run(async () => {
    assertProjectSwitchIsIdle();
    await syncCurrentPptxSlideForProjectSnapshot();
    const outgoingFingerprint = projectSwitchContentFingerprint();
    await preserveCurrentProjectBeforeSwitch();
    assertProjectSwitchContentUnchanged(outgoingFingerprint);
    const empty = { projectPath: "", projectGuid: generateProjectGuid(), mediaQueue: [],
      currentMode: MEDIAPLAYER, projectOutputs: buildProjectOutputsSnapshot() };
    if (!await applyProjectStateSnapshot(empty, { outgoingProjectPreserved: true, outgoingFingerprint })) return;
    document.getElementById("openMediaWorkspaceBtn")?.click();
    await scheduleAutosaveProjectState();
    showGnomeToast("New project created");
  }).catch(error => showGnomeToast(error.message));
}

async function openProjectDialog() {
  try {
    const res = await invoke("show-open-project-dialog");
    if (!res || res.canceled || !res.filePaths?.length) return;
    await openProjectByPath(res.filePaths[0]);
  } catch (err) {
    console.error("Failed to open project:", err);
    showGnomeToast(["EMS_AUTOSAVE_FAILED", "EMS_PROJECT_SWITCH_BLOCKED"].includes(err?.code) ? err.message : "Failed to open project");
  }
}

async function openProjectByPath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  return projectOpenQueue.run(() => openProjectByPathSerialized(filePath));
}

async function openProjectByPathSerialized(filePath, { startup = false } = {}) {
  assertProjectSwitchIsIdle();
  await syncCurrentPptxSlideForProjectSnapshot();
  const outgoingFingerprint = projectSwitchContentFingerprint();
  if (projectSessionIsActive()) await preserveCurrentProjectBeforeSwitch();
  assertProjectSwitchIsIdle();
  const project = await invoke("read-project-file", filePath);
  let committed = false;
  try {
    const parsed = project.snapshot;
    assertProjectSwitchContentUnchanged(outgoingFingerprint);
    if (!(
      await applyProjectStateSnapshot(
        { ...parsed, projectPath: filePath },
        {
          deferMainActivation: true, outgoingProjectPreserved: true, outgoingFingerprint,
          async commitOpen() {
            await invoke("commit-project-file-open", { openToken: project.openToken });
            committed = true;
          },
        },
      )
    )) {
      throw new Error("Project does not contain a valid queue.");
    }
  } finally {
    if (!committed && project?.openToken) {
      await invoke("discard-project-file-open", { openToken: project.openToken }).catch(
        (error) => console.error("Failed to discard an unopened project:", error),
      );
    }
  }
  const bibleTranslationWarningShown = await fallbackUnavailableBibleTranslationsOnLoad({ interactive: !startup });
  await refreshMissingFlagsAndWarn();
  scheduleAutosaveProjectState();
  if (!startup && !bibleTranslationWarningShown) {
    showGnomeToast("Project opened");
  }
  return true;
}

async function saveProjectAsDialog() {
  try {
    const defaultPath = currentProjectNeedsSaveAs ? "Untitled.emproj" : currentProjectPath || "Untitled.emproj";
    const res = await invoke("show-save-project-dialog", { defaultPath });
    if (!res || res.canceled || !res.filePath) return false;
    await syncCurrentPptxSlideForProjectSnapshot();
    const newDestination = currentProjectPath &&
      normalizedProjectDestination(res.filePath) !== normalizedProjectDestination(currentProjectPath);
    const snapshot = buildProjectStateSnapshot({
      projectPath: res.filePath,
      ...(newDestination ? { projectGuid: generateProjectGuid(), projectCreated: new Date().toISOString() } : {}),
    });
    const writtenSnapshot = buildProjectStateSnapshot({
      deferNormalization: true,
      projectPath: res.filePath,
      projectGuid: snapshot.projectGuid,
      projectCreated: snapshot.projectCreated,
    });
    const result = await invoke("write-project-file", {
      filePath: res.filePath,
      snapshot,
      mode: snapshot.projectStorageMode,
      activateProject: true,
    });
    currentProjectPath = res.filePath;
    currentProjectGuid = normalizeProjectGuid(result?.projectGuid) || snapshot.projectGuid;
    currentProjectCreated = result?.projectCreated || snapshot.projectCreated;
    currentProjectNeedsSaveAs = false;
    recoveredProject = false;
    savedContent = projectSwitchContentFingerprint({
      ...writtenSnapshot,
      projectPath: res.filePath,
      projectGuid: currentProjectGuid,
      projectCreated: currentProjectCreated,
      project: {
        ...writtenSnapshot.project,
        guid: currentProjectGuid,
        created: currentProjectCreated,
      },
    });
    updateProjectWindowTitle(false);
    scheduleAutosaveProjectState();
    refreshBaselinesAfterSave();
    showGnomeToast("Project saved");
    return true;
  } catch (err) {
    console.error("Failed to save project as:", err);
    showGnomeToast("Failed to save project");
    return false;
  }
}

async function saveProject() {
  if (!currentProjectPath || currentProjectNeedsSaveAs) {
    return saveProjectAsDialog();
  }
  return saveCurrentProjectInStorageMode();
}

async function exportPortableProjectDialog() {
  try {
    const defaultPath = currentProjectPath
      ? currentProjectPath.replace(/\.(emproj|zip)$/i, "") + "-Portable.emproj"
      : "Untitled-Portable.emproj";
    const res = await invoke("show-export-project-dialog", { defaultPath });
    if (!res || res.canceled || !res.filePath) return false;
    if (currentProjectPath && normalizedProjectDestination(res.filePath) === normalizedProjectDestination(currentProjectPath)) {
      showGnomeToast("Choose a different path for the portable project export");
      return false;
    }
    await syncCurrentPptxSlideForProjectSnapshot();
    const snapshot = buildProjectStateSnapshot({
      projectGuid: generateProjectGuid(),
      projectCreated: new Date().toISOString(),
    });
    const result = await invoke("write-project-file", {
      filePath: res.filePath,
      snapshot,
      mode: "packed",
      activateProject: false,
    });
    const summary = document.getElementById("exportContents");
    if (summary && result?.summary) {
      summary.replaceChildren();
      for (const [key, title] of [["packaged", "Packaged files"], ["missing", "Missing files"], ["online", "Requires internet"]]) {
        const items = result.summary[key];
        const heading = document.createElement("h3");
        heading.textContent = title + " (" + items.length + ")";
        summary.append(heading);
        for (const item of items) {
          const row = document.createElement("div");
          row.textContent = item;
          summary.append(row);
        }
      }
      document.getElementById("exportSummary").showModal();
    } else showGnomeToast("Portable project exported");
    return true;
  } catch (err) {
    console.error("Failed to export portable project:", err);
    showGnomeToast("Failed to export project · " + (err?.message || "Check media files and destination"));
    return false;
  }
}

function normalizedProjectDestination(filePath) {
  const parts = [];
  for (const part of filePath.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  const normalized = parts.join("/");
  return /^win/i.test(globalThis.navigator?.platform || "") ? normalized.toLowerCase() : normalized;
}

async function restoreAutosavedProjectState() {
  try {
    const state = await invoke("load-autosave-project-state");
    if (!state) return;
    if (state.reopenPath) {
      await openProjectByPathSerialized(state.reopenPath, { startup: true });
      return;
    }
    const session = state.session || {
      projectPath: "", modified: Boolean(state.mediaQueue?.length || state.backgroundAudio?.path), needsSaveAs: true,
    };
    if (await applyProjectStateSnapshot({ ...state, projectPath: session.projectPath }, { skipStagingCleanup: true, session })) {
      await fallbackUnavailableBibleTranslationsOnLoad();
      // The restored schedule must not leave the Bible editor on another
      // translation than the one the operator last chose.
      await applyRememberedBibleVersion().catch((error) =>
        console.error("Failed to restore the Bible translation:", error));
      await refreshMissingFlagsAndWarn();
    }
  } catch (err) {
    console.error("Failed to restore autosave:", err);
  }
}

function firstDroppedProjectPath(dataTransfer) {
  if (!dataTransfer?.files?.length) return null;
  for (const file of dataTransfer.files) {
    const p = getPathForFile(file);
    if (typeof p === "string" && /\.(emproj|zip)$/i.test(p)) {
      return p;
    }
  }
  return null;
}

const editProjectBackgroundAudio = forCurrentProject(async (choose) => {
  let track = null;
  if (choose) {
    const result = await invoke("show-background-audio-dialog", currentProjectStorageMode);
    if (!result?.filePath || result.canceled) return;
    track = { path: result.filePath, name: result.name };
  }
  if (currentProjectStorageMode === "packed" && currentProjectPath && !currentProjectNeedsSaveAs) {
    if (!await saveCurrentProjectInStorageMode({ quiet: true, backgroundAudio: track })) {
      showGnomeToast("Could not save background audio to the project");
      return;
    }
  }
  projectBackgroundAudio = track;
  if (track) void loadBackgroundAudioTrack(track.path, track.name);
  else clearBackgroundAudio();
  scheduleAutosaveProjectState();
});

const flushAfterProjectOperations = (opts) => {
  opts?.onProgress?.();
  return projectOpenQueue.run(() => {
    opts?.onProgress?.();
    return flushAutosaveOnClose(opts);
  });
};
const requestProjectSave = forCurrentProject(saveProject);
const requestProjectSaveAs = forCurrentProject(saveProjectAsDialog);
const requestStorageModeSave = forCurrentProject(saveCurrentProjectInStorageMode);
const requestPortableExport = forCurrentProject(exportPortableProjectDialog);
const restoreProjectOnStartup = () => projectOpenQueue.run(restoreAutosavedProjectState);

export {
  queueItemLiveSource,
  AUTOSAVE_WRITE_DEBOUNCE_MS,
  PROJECT_SCHEMA_VERSION,
  acknowledgePreflightWarningForItem,
  applyProjectStateSnapshot,
  autosaveWriteTimer,
  buildProjectOutputHoldSnapshot,
  buildProjectOutputsSnapshot,
  buildProjectQueueItemSnapshot,
  buildProjectStateSnapshot,
  cleanupStagingForCurrentProjectBeforeSwitch,
  currentProjectCreated,
  currentProjectGuid,
  currentProjectPath,
  currentProjectStorageMode,
  editProjectBackgroundAudio,
  requestPortableExport as exportPortableProjectDialog,
  firstDroppedProjectPath,
  flushAfterProjectOperations as flushAutosaveOnClose,
  liveSourceSnapshotFields,
  markProjectStartupFailed,
  markProjectStartupReady,
  openProjectByPath,
  openProjectDialog,
  pinQueueMediaSources,
  preflightWarningFingerprint,
  projectSessionIsActive,
  queueItemCanKeepOldMediaVersion,
  queueItemFingerprintSnapshotFields,
  queueItemHasSafeSnapshotPin,
  queueItemHasStoredFileHash,
  queueItemNeedsDefaultSnapshotPin,
  queueItemPreflightCheckPayload,
  refreshBaselinesAfterSave,
  relinkMissingFilesDialog,
  restoreProjectOnStartup as restoreAutosavedProjectState,
  restoredQueueMediaType,
  requestStorageModeSave as saveCurrentProjectInStorageMode,
  requestProjectSave as saveProject,
  requestProjectSaveAs as saveProjectAsDialog,
  scheduleAutosaveProjectState,
  shouldFlushProjectOnClose,
  stampBaselineForQueueItems,
  syncActiveProjectPathToMain,
};
