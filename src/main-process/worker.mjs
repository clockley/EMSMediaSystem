import { randomUUID } from "crypto";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "url";
import { parentPort as threadParentPort } from "node:worker_threads";

import {
  adoptRecoveredExtractedProjectRoot,
  cleanupExtractedProjectMedia,
  extractedProjectRootForSnapshot,
  importProjectBackgroundAudio,
  loadEmprojSnapshot,
  saveEmprojSnapshot,
  readEmprojStagingMetadata,
  sweepStaleExtractedProjectRoots,
} from "./emproj.mjs";

import {
  autosaveStagingGuid,
  normalizeProjectGuid,
  normalizeSnapshotId,
} from "./staging-index.mjs";

import { configureMediaFileHasher } from "../shared/media-file-hash.mjs";

import { AUTOSAVE_CHUNK_LENGTH } from "../shared/autosave-stream.mjs";
import { normalizeItemTheme } from "../shared/theme-item-overrides.mjs";
import { normalizeSlideDeck } from "../shared/app-slide-utils.mjs";
import { createThemeLibraryWorker } from "./theme-library-worker.mjs";

const runThemeOperation = createThemeLibraryWorker(() => requestHost("themeLibraryContext"));
const hostPort = process.parentPort ?? threadParentPort;

function postToHost(message) {
  hostPort?.postMessage(message);
}

const pendingHostRequests = new Map();
// Allow the media sidecar's ten-minute deadline to fire first.
const HOST_REQUEST_TIMEOUT_MS = 610_000;
let shuttingDown = false;
function requestHost(action, payload) {
  return new Promise((resolve, reject) => {
    if (!hostPort || shuttingDown) {
      reject(new Error("Worker host port unavailable"));
      return;
    }
    const hostRequestId = randomUUID();
    const timer = setTimeout(() => {
      pendingHostRequests.delete(hostRequestId);
      reject(Object.assign(new Error(`Host request timed out: ${action}`), { code: "ETIMEDOUT" }));
    }, HOST_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    pendingHostRequests.set(hostRequestId, { resolve, reject, timer });
    try {
      postToHost({ type: "host-request", hostRequestId, action, payload });
    } catch (err) {
      clearTimeout(timer);
      pendingHostRequests.delete(hostRequestId);
      reject(err);
    }
  });
}

configureMediaFileHasher((filePath) => requestHost("hashMediaFile", { filePath }));

const workerSnapshotsById = new Map(); // snapshotSessionId -> snapshot object owning extracted temp media
const inFlightOperations = new Set();

function projectGuidFromSnapshot(snapshot) {
  return (
    normalizeProjectGuid(snapshot?.projectGuid) ||
    normalizeProjectGuid(snapshot?.project?.guid)
  );
}

// Helpers for paths and classifiers
function isRemoteMediaPath(p) {
  return typeof p === "string" && /^(https?|m3u8|mpd|blob):/i.test(p);
}

// Check if a media path represents a virtual resource (e.g. bible or song rpc)
function isVirtualMediaPath(p) {
  return typeof p === "string" && /^(bible|song):\/\//i.test(p);
}

function localFileSystemPathFromMediaPath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("Invalid file path");
  }
  const trimmed = filePath.trim();
  return /^file:\/\//i.test(trimmed) ? fileURLToPath(trimmed) : trimmed;
}

// Only the control frame owns the recovery slot. Starting another upload or
// losing its owner releases an incomplete buffer without touching the archive.
let autosaveUpload = null;

async function commitAutosave({ token, filePath, stagingDir, appInfo }, requestId = "") {
  if (!autosaveUpload || token !== autosaveUpload.token) throw new Error("Autosave upload expired");
  const chunks = autosaveUpload.chunks;
  autosaveUpload = null;
  const state = JSON.parse(chunks.join(""));
  chunks.length = 0;
  if (!Array.isArray(state?.mediaQueue)) throw new Error("Invalid autosave queue");
  for (const item of state.mediaQueue) {
    if (item.deckSnapshot) item.deckSnapshot = normalizeSlideDeck(item.deckSnapshot);
    if (item.bible?.itemTheme) item.bible.itemTheme = normalizeItemTheme(item.bible.itemTheme);
    if (item.type !== "section") item.itemTheme = normalizeItemTheme(item.itemTheme);
  }
  const onProgress = requestId
    ? () => postToHost({ id: requestId, type: "progress", progress: { stage: "saving" } })
    : undefined;
  const result = await saveEmprojSnapshot(filePath, state, appInfo, {
    autosave: true, autosaveId: token, packMedia: state.projectStorageMode === "packed", stagingDir, onProgress,
  });
  const projectGuid = normalizeProjectGuid(result.projectGuid) || projectGuidFromSnapshot(state);
  await enqueueStagingMutation(() => reconcileStagingForProject({
    projectGuid, projectPath: filePath, queue: state.mediaQueue,
    autosave: true, detectProtected: false,
  })).catch(error => console.error("Autosave staging reconciliation failed:", error));
  return { ...result, projectGuid, sourceProjectPath: state.projectPath };
}

// 1. Project actions
async function loadProject(payload = {}) {
  const { projectPath, includeSerialized = false } = payload;
  const snapshot = await loadEmprojSnapshot(projectPath);
  const snapshotSessionId = randomUUID();
  const extractedRoot = extractedProjectRootForSnapshot(snapshot);
  workerSnapshotsById.set(snapshotSessionId, snapshot);
  if (!includeSerialized) {
    return { snapshot, snapshotSessionId, extractedRoot };
  }
  let data;
  try {
    data = JSON.stringify(snapshot);
  } catch (err) {
    workerSnapshotsById.delete(snapshotSessionId);
    await cleanupExtractedProjectMedia(snapshot).catch(() => {});
    throw err;
  }
  return { snapshot, data, snapshotSessionId, extractedRoot };
}

async function saveProject(payload = {}, requestId = "") {
  const {
    projectPath,
    serializedSnapshot,
    appInfo,
    options,
    returnMetadata = false,
  } = payload;
  let snapshot = payload.snapshot;
  if (typeof serializedSnapshot === "string") {
    try {
      snapshot = JSON.parse(serializedSnapshot);
    } catch {
      throw new Error("Project data is invalid JSON");
    }
  }
  const onProgress = requestId
    ? () => postToHost({ id: requestId, type: "progress", progress: { stage: "saving" } })
    : undefined;
  const result = await saveEmprojSnapshot(projectPath, snapshot, appInfo, {
    ...(options && typeof options === "object" ? options : {}),
    ...(onProgress ? { onProgress } : {}),
  });
  if (!returnMetadata) {
    return result;
  }
  const projectGuid =
    normalizeProjectGuid(result?.projectGuid) || projectGuidFromSnapshot(snapshot);
  return {
    ...result,
    projectGuid,
    mediaQueue: Array.isArray(snapshot?.mediaQueue) ? snapshot.mediaQueue : [],
  };
}

async function importBackgroundAudioForProject(payload = {}) {
  const { snapshotSessionId, extractedRoot, source } = payload;
  let ownedSnapshot =
    typeof snapshotSessionId === "string" && snapshotSessionId.length > 0
      ? workerSnapshotsById.get(snapshotSessionId)
      : null;
  if (!ownedSnapshot && typeof extractedRoot === "string" && extractedRoot.length > 0) {
    ownedSnapshot = await adoptRecoveredExtractedProjectRoot(extractedRoot);
    if (ownedSnapshot && typeof snapshotSessionId === "string" && snapshotSessionId.length > 0) {
      workerSnapshotsById.set(snapshotSessionId, ownedSnapshot);
    }
  }
  return await importProjectBackgroundAudio(ownedSnapshot, source);
}

async function cleanupExtractedMediaForProject(payload = {}) {
  const { snapshotSessionId, extractedRoot, snapshot } = payload;
  let target = null;
  if (typeof snapshotSessionId === "string" && snapshotSessionId.length > 0) {
    target = workerSnapshotsById.get(snapshotSessionId) || null;
    workerSnapshotsById.delete(snapshotSessionId);
  }
  if (!target && typeof extractedRoot === "string" && extractedRoot.length > 0) {
    target = await adoptRecoveredExtractedProjectRoot(extractedRoot);
  }
  await cleanupExtractedProjectMedia(target || snapshot || null);
  return { ok: true };
}

// 2. Project archives and session ordering. The media sidecar owns the index.
const sessionProjectPaths = new Map();
let stagingMutationQueue = Promise.resolve();

function enqueueStagingMutation(operation) {
  const run = stagingMutationQueue.catch(() => {}).then(operation);
  stagingMutationQueue = run.catch(() => {});
  return run;
}

function projectPathForStaging(projectPath) {
  return typeof projectPath === "string" ? projectPath : "";
}

function projectGuidForStaging(projectGuid, activeProjectGuid) {
  return normalizeProjectGuid(projectGuid) || normalizeProjectGuid(activeProjectGuid);
}

function rememberSessionPin({ projectGuid, projectPath }) {
  // An in-flight pin cannot supersede a later Save As in the quit list.
  if (projectPath && !sessionProjectPaths.has(projectGuid)) sessionProjectPaths.set(projectGuid, projectPath);
}

async function maintainMediaStagingIndexOnStartup({ autosavePath, lastOpenedProjectPath } = {}) {
  try {
    await sweepStaleExtractedProjectRoots();
  } catch (err) {
    console.error("Failed to sweep stale project extraction roots:", err);
  }
  const paths = new Set(await requestHost("staging.projectPaths"));
  if (autosavePath) paths.add(autosavePath);
  if (typeof lastOpenedProjectPath === "string" && lastOpenedProjectPath) paths.add(lastOpenedProjectPath);

  // Without recovery information, defer unsaved cleanup until a verified quit.
  let releaseUnsaved = typeof autosavePath === "string";
  const archives = [];
  for (const projectPath of paths) {
    try {
      if (!(await stat(projectPath)).isFile()) {
        archives.push({ projectPath, notFile: true });
        continue;
      }
      const { projectGuid, mediaQueue } = await readEmprojStagingMetadata(projectPath);
      archives.push({
        projectPath, projectGuid,
        autosaveGuid: projectPath === autosavePath ? autosaveStagingGuid(projectPath) : undefined,
        pins: stagingPins(mediaQueue, false),
      });
    } catch {
      // An offline archive keeps its owners. A failed quit may also have
      // left its only references under an unsaved owner.
      if (projectPath === autosavePath || projectPath === lastOpenedProjectPath) releaseUnsaved = false;
    }
  }
  await requestHost("staging.maintain", { archives, releaseUnsaved });
  return { ok: true };
}

function queueItemOriginalPathForStaging(item) {
  if (typeof item?.resolvedOriginalFsPath === "string" && item.resolvedOriginalFsPath.length > 0) {
    return item.resolvedOriginalFsPath;
  }
  const liveSource = item?.liveSource;
  if (typeof liveSource?.originalPath === "string" && liveSource.originalPath.length > 0) {
    return liveSource.originalPath;
  }
  if (typeof item?.originalPath === "string" && item.originalPath.length > 0) {
    return item.originalPath;
  }
  return typeof item?.path === "string" ? item.path : "";
}

function stagingPins(queue, checkOriginals) {
  const pins = [];
  for (const item of queue) {
    const live = item?.liveSource;
    if (live?.mode !== "linked" || live.strategy !== "snapshot" || live.stagingTier !== "full") continue;
    const snapshotId = normalizeSnapshotId(live.snapshotId || live.pinnedFileHash);
    const previousSnapshotId = normalizeSnapshotId(live.previousSnapshotId);
    if (!snapshotId && !previousSnapshotId) continue;
    const pin = { snapshotId, previousSnapshotId };
    if (checkOriginals && snapshotId) {
      const raw = queueItemOriginalPathForStaging(item);
      if (raw && !isRemoteMediaPath(raw) && !isVirtualMediaPath(raw)) {
        // Keep an unreadable local original distinct from a virtual cue.
        try { pin.sourcePath = localFileSystemPathFromMediaPath(raw); }
        catch { pin.sourcePath = ""; }
      }
    }
    pins.push(pin);
  }
  return pins;
}

function stagingProject(projectGuid, projectPath, queue, { autosave, replaceAtPath, detectProtected, protectedSnapshotIds }) {
  const checkOriginals = detectProtected && !Array.isArray(protectedSnapshotIds);
  return {
    projectGuid: autosave ? autosaveStagingGuid(projectPath) : projectGuid,
    projectPath,
    archiveGuid: autosave ? projectGuid : undefined,
    replaceAtPath: !autosave && replaceAtPath === true,
    pins: stagingPins(Array.isArray(queue) ? queue : [], checkOriginals),
    detectProtected,
    protectedSnapshotIds,
  };
}

async function reconcileStagingForProject(payload) {
  const guid = projectGuidForStaging(payload.projectGuid, payload.activeProjectGuid);
  if (!guid) {
    await requestHost("deleteStagedSnapshots", { snapshotIds: [], removeProbes: true });
    return { ok: true };
  }
  const projectPath = projectPathForStaging(payload.projectPath);
  const project = stagingProject(guid, projectPath, payload.queue, payload);
  if (!payload.autosave && projectPath) {
    if (project.replaceAtPath) {
      for (const [owner, path] of sessionProjectPaths) {
        if (path === projectPath) sessionProjectPaths.delete(owner);
      }
    }
    // Record the saved path even if the sidecar needs to retry at quit.
    sessionProjectPaths.set(guid, projectPath);
  }
  await requestHost("staging.reconcile", project);
  return { ok: true };
}

async function cleanupMediaStagingDir(payload) {
  const { autosave = false, activeProjectGuid } = payload;
  const targetGuid = projectGuidForStaging(payload.projectGuid, activeProjectGuid);
  const targetPath = projectPathForStaging(payload.projectPath ?? payload.activeProjectPath);
  const autosavePath = autosave ? targetPath : payload.autosavePath;
  const savedPaths = new Map(sessionProjectPaths);
  if (!autosave && targetGuid && targetPath) savedPaths.set(targetGuid, targetPath);

  // Verify the full set first. The sidecar commits the new owners and
  // releases unsaved pins together, so a failed read or RPC cannot drop them.
  const archives = [];
  async function collectArchive(projectPath, expectedGuid, isAutosave) {
    if (!(await stat(projectPath)).isFile()) throw new Error("Expected a project file");
    const { projectGuid, mediaQueue } = await readEmprojStagingMetadata(projectPath);
    if (expectedGuid && projectGuid !== expectedGuid) {
      throw new Error("Saved project identity changed before staging cleanup");
    }
    archives.push(stagingProject(projectGuid, projectPath, mediaQueue, {
      detectProtected: true, autosave: isAutosave,
    }));
  }

  try {
    if (autosavePath) await collectArchive(autosavePath, autosave ? targetGuid : "", true);
    for (const [guid, projectPath] of savedPaths) {
      if (projectPath !== autosavePath) await collectArchive(projectPath, guid, false);
    }
  } catch (err) {
    console.error("Deferring staging cleanup after an archive read failed:", err);
    return { ok: false };
  }

  await requestHost("staging.releaseUnsaved", { archives });
  sessionProjectPaths.clear();
  return { ok: true };
}

function stagingOwner(payload) {
  const projectGuid = projectGuidForStaging(payload.projectGuid, payload.activeProjectGuid);
  return projectGuid ? { projectGuid, projectPath: projectPathForStaging(payload.projectPath) } : {};
}

async function ensureStagedMediaFile(payload) {
  const snapshotId = normalizeSnapshotId(payload.snapshotId);
  if (!snapshotId) throw new Error("Invalid staged snapshot ID");
  const owner = stagingOwner(payload);
  const stagedPath = await requestHost("ensureStagedMediaFile", { sourcePath: payload.sourcePath, snapshotId, ...owner });
  rememberSessionPin(owner);
  return stagedPath;
}

async function verifyAndRegisterStagedSnapshot(payload) {
  const { sourcePath, stagingDir } = payload;
  const snapshotId = normalizeSnapshotId(payload.snapshotId);
  if (!snapshotId || !sourcePath || !stagingDir) return null;
  const owner = stagingOwner(payload);
  const staged = await requestHost("statStagedMediaFile", { sourcePath, snapshotId, ...owner });
  if (staged) rememberSessionPin(owner);
  return staged;
}

async function registerSessionStagedSnapshot(payload) {
  const snapshotId = normalizeSnapshotId(payload.snapshotId);
  const owner = stagingOwner(payload);
  if (!snapshotId || !owner.projectGuid) return;
  await requestHost("staging.register", { ...owner, snapshotId });
  rememberSessionPin(owner);
}

async function shutdownWorker() {
  shuttingDown = true;
  // In-flight staging work may itself be waiting for a host reply.
  for (const entry of pendingHostRequests.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error("Worker is shutting down"));
  }
  pendingHostRequests.clear();
  if (inFlightOperations.size > 0) {
    await Promise.allSettled([...inFlightOperations]);
  }
  await stagingMutationQueue.catch(() => {});
  const remainingSnapshots = [...workerSnapshotsById.values()];
  workerSnapshotsById.clear();
  await Promise.allSettled(
    remainingSnapshots.map((snapshot) => cleanupExtractedProjectMedia(snapshot)),
  );
}

hostPort?.on("message", async (rawEvent) => {
  const message =
    process.parentPort && rawEvent && typeof rawEvent === "object" && "data" in rawEvent
      ? rawEvent.data
      : rawEvent;
  if (message?.type === "host-response" && message.hostRequestId) {
    const entry = pendingHostRequests.get(message.hostRequestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingHostRequests.delete(message.hostRequestId);
    if (Object.prototype.hasOwnProperty.call(message, "error") && message.error !== undefined) {
      const err = new Error(message.error || "Host request failed");
      if (typeof message.errorName === "string" && message.errorName) err.name = message.errorName;
      if (typeof message.errorCode === "string" && message.errorCode) err.code = message.errorCode;
      entry.reject(err);
    } else {
      entry.resolve(message.result);
    }
    return;
  }
  const { id, action, payload } = message || {};

  if (action === "cancel") return;

  if (action === "shutdown") {
    await shutdownWorker().catch(() => {});
    postToHost({ id, result: { ok: true } });
    setImmediate(() => process.exit(0));
    return;
  }

  const operation = (async () => {
    try {
      let result;
      switch (action) {
        case "beginAutosave":
          autosaveUpload = { token: payload.token, chunks: [] };
          result = true;
          break;
        case "appendAutosave":
          if (!autosaveUpload || payload.token !== autosaveUpload.token) throw new Error("Autosave upload expired");
          if (typeof payload.chunk !== "string" || payload.chunk.length > AUTOSAVE_CHUNK_LENGTH) throw new Error("Invalid autosave chunk");
          autosaveUpload.chunks.push(payload.chunk);
          result = true;
          break;
        case "discardAutosave":
          if (autosaveUpload?.token === payload.token) autosaveUpload = null;
          result = true;
          break;
        case "commitAutosave":
          result = await commitAutosave(payload, id);
          break;
        case "listThemes":
        case "getTheme":
        case "saveTheme":
        case "duplicateTheme":
        case "deleteTheme":
        case "importThemeAsset":
        case "discardThemeAssets":
        case "importThemePack":
        case "exportThemePack":
          result = await runThemeOperation(action, payload);
          break;
        case "loadEmprojSnapshot":
          result = await loadProject(payload);
          break;
        case "saveEmprojSnapshot":
          result = await saveProject(payload, id);
          break;
        case "importProjectBackgroundAudio":
          result = await importBackgroundAudioForProject(payload);
          break;
        case "cleanupExtractedProjectMedia":
          result = await cleanupExtractedMediaForProject(payload);
          break;
        case "maintainMediaStagingIndexOnStartup":
          result = await enqueueStagingMutation(() => maintainMediaStagingIndexOnStartup(payload));
          break;
        case "reconcileStagingForProject":
          result = await enqueueStagingMutation(() => reconcileStagingForProject(payload));
          break;
        case "cleanupMediaStagingDir":
          result = await enqueueStagingMutation(() => cleanupMediaStagingDir(payload));
          break;
        case "ensureStagedMediaFile":
          result = await enqueueStagingMutation(() => ensureStagedMediaFile(payload));
          break;
        case "registerSessionStagedSnapshot":
          result = await enqueueStagingMutation(() => registerSessionStagedSnapshot(payload));
          break;
        case "verifyAndRegisterStagedSnapshot":
          result = await enqueueStagingMutation(() => verifyAndRegisterStagedSnapshot(payload));
          break;
        default:
          throw new Error(`Unknown action: ${action}`);
      }
      postToHost({ id, result });
    } catch (err) {
      postToHost({
        id,
        error: err?.message || String(err),
        errorCode: typeof err?.code === "string" ? err.code : undefined,
        errorName: typeof err?.name === "string" ? err.name : undefined,
      });
    }
  })();
  inFlightOperations.add(operation);
  try {
    await operation;
  } finally {
    inFlightOperations.delete(operation);
  }
});
