import { randomUUID } from "crypto";
import { fileURLToPath } from "url";
import { parentPort as threadParentPort } from "node:worker_threads";

import {
  adoptRecoveredExtractedProjectRoot,
  cleanupExtractedProjectMedia,
  extractedProjectRootForSnapshot,
  importProjectBackgroundAudio,
  loadEmprojSnapshot,
  saveEmprojSnapshot,
  readEmprojProjectGuid,
  readEmprojStagingMetadata,
  sweepStaleExtractedProjectRoots,
} from "./emproj.mjs";

import {
  StagingIndex,
  autosaveStagingGuid,
  normalizeProjectGuid,
  normalizeSnapshotId,
} from "./staging-index.mjs";

import {
  configureMediaFileHasher,
  storedFileHashFromRecord,
} from "../shared/media-file-hash.mjs";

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
    autosave: true, detectProtected: false, stagingDir, activeProjectGuid: projectGuid,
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

// 2. Staging Index & Reconciliation
let stagingIndexInstance = null;
let stagingIndexDir = "";
function getStagingIndex(stagingDir) {
  if (!stagingIndexInstance || stagingIndexDir !== stagingDir) {
    stagingIndexInstance = new StagingIndex(stagingDir);
    stagingIndexDir = stagingDir;
  }
  return stagingIndexInstance;
}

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

function rememberSessionProject(projectGuid, projectPath) {
  const guid = normalizeProjectGuid(projectGuid);
  if (!guid) return;
  sessionProjectPaths.set(guid, projectPathForStaging(projectPath));
}

async function deleteStagedSnapshots(snapshotIds, removeProbes = false) {
  const ids = [...new Set(snapshotIds.map(normalizeSnapshotId).filter(Boolean))];
  if (!ids.length && !removeProbes) return;
  try {
    await requestHost("deleteStagedSnapshots", { snapshotIds: ids, removeProbes });
  } catch (err) {
    // The index is already committed. Orphan cleanup can retry on startup.
    console.error("Failed to remove staged media files:", err);
  }
}

async function maintainMediaStagingIndexOnStartup(payload) {
  const { stagingDir } = payload;
  // Independent of the staging index: never let a sweep failure block it.
  try {
    await sweepStaleExtractedProjectRoots();
  } catch (err) {
    console.error("Failed to sweep stale project extraction roots:", err);
  }
  const index = getStagingIndex(stagingDir);
  await index.load();
  const ghostSnapshotIds = await index.sweepGhostProjects(readEmprojProjectGuid);
  const orphanSnapshotIds = await index.orphanSnapshotIdsOnDisk();
  await deleteStagedSnapshots([...ghostSnapshotIds, ...orphanSnapshotIds], true);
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

async function stagingReferences(queue, protectedSnapshotIds, detectProtected) {
  const snapshotIds = new Set();
  const checkOriginals = detectProtected && !Array.isArray(protectedSnapshotIds);
  const originals = new Set();
  const pins = [];
  for (const item of queue) {
    const live = item?.liveSource;
    if (live?.mode !== "linked" || live.strategy !== "snapshot" || live.stagingTier !== "full") continue;

    // Protect the same snapshot that playback and the index use, even if
    // an older project's pinnedFileHash disagrees with its snapshotId.
    const snapshotId = normalizeSnapshotId(live.snapshotId || live.pinnedFileHash);
    const previousSnapshotId = normalizeSnapshotId(live.previousSnapshotId);
    if (snapshotId) snapshotIds.add(snapshotId);
    if (previousSnapshotId) snapshotIds.add(previousSnapshotId);
    if (!checkOriginals || !snapshotId) continue;

    const rawPath = queueItemOriginalPathForStaging(item);
    if (!rawPath || isRemoteMediaPath(rawPath) || isVirtualMediaPath(rawPath)) continue;
    let sourcePath = "";
    try { sourcePath = localFileSystemPathFromMediaPath(rawPath); } catch {}
    if (sourcePath) originals.add(sourcePath);
    pins.push({ sourcePath, snapshotId, previousSnapshotId });
  }
  if (!checkOriginals) return { snapshotIds: [...snapshotIds], protectedSnapshotIds };

  // Hash each distinct original once with the service's bounded batch workers.
  // Only the index owner decides which current and rollback pins to protect.
  const digests = new Map();
  if (originals.size) {
    const entries = Array.from(originals, path => ({ path, fsPath: path }));
    try {
      const results = await requestHost("computeMediaBaselines", entries);
      for (const result of results) digests.set(result.path, storedFileHashFromRecord(result.baseline));
    } catch (err) {
      // A failed check cannot prove that a pin is replaceable.
      digests.clear();
      console.error("Failed to check staging originals:", err);
    }
  }
  const protectedIds = new Set();
  for (const { sourcePath, snapshotId, previousSnapshotId } of pins) {
    if (digests.get(sourcePath) === snapshotId) continue;
    protectedIds.add(snapshotId);
    if (previousSnapshotId) protectedIds.add(previousSnapshotId);
  }
  return { snapshotIds: [...snapshotIds], protectedSnapshotIds: [...protectedIds] };
}

async function reconcileStagingForProject(payload) {
  const { projectGuid, projectPath, queue, protectedSnapshotIds, detectProtected, stagingDir, activeProjectGuid, autosave = false } = payload;
  const archiveGuid = projectGuidForStaging(projectGuid, activeProjectGuid);
  if (!archiveGuid) {
    await deleteStagedSnapshots([], true);
    return { ok: true };
  }
  const resolvedPath = projectPathForStaging(projectPath);
  const guid = autosave ? autosaveStagingGuid(resolvedPath) : archiveGuid;
  const mediaQueue = Array.isArray(queue) ? queue : [];
  const refs = await stagingReferences(mediaQueue, protectedSnapshotIds, detectProtected);

  if (!autosave) rememberSessionProject(guid, resolvedPath);
  const result = await getStagingIndex(stagingDir).reconcileProject({
    projectGuid: guid,
    projectPath: resolvedPath,
    ...refs,
    unsaved: resolvedPath.length === 0,
    archiveGuid: autosave ? archiveGuid : undefined,
  });

  await deleteStagedSnapshots(result.eligibleSnapshotIds);
  return { ok: true };
}

async function cleanupMediaStagingDir(payload) {
  const { stagingDir, autosave = false, activeProjectGuid } = payload;
  const targetGuid = projectGuidForStaging(payload.projectGuid, activeProjectGuid);
  const targetPath = projectPathForStaging(payload.projectPath ?? payload.activeProjectPath);
  const autosavePath = autosave ? targetPath : payload.autosavePath;
  const savedPaths = new Map(sessionProjectPaths);
  if (!autosave && targetGuid && targetPath) savedPaths.set(targetGuid, targetPath);

  // Only a verified on-disk queue can release saved pins. Reconcile the
  // independent recovery slot first, before dropping any session references.
  async function reconcileArchive(projectPath, expectedGuid, isAutosave) {
    try {
      const { projectGuid, mediaQueue } = await readEmprojStagingMetadata(projectPath);
      if (expectedGuid && projectGuid !== expectedGuid) {
        throw new Error("Saved project identity changed before staging cleanup");
      }
      await reconcileStagingForProject({
        projectGuid, projectPath, queue: mediaQueue, detectProtected: true,
        stagingDir, autosave: isAutosave,
      });
    } catch (err) {
      console.error("Failed to reconcile media staging for project:", projectPath, err);
    }
  }

  if (autosavePath) await reconcileArchive(autosavePath, autosave ? targetGuid : "", true);
  for (const [guid, projectPath] of savedPaths) {
    if (projectPath && projectPath !== autosavePath) await reconcileArchive(projectPath, guid, false);
  }

  const index = getStagingIndex(stagingDir);
  await index.load().catch(() => {});
  const unsavedGuids = new Set();
  for (const [guid, projectPathHint] of sessionProjectPaths.entries()) {
    if (!projectPathHint) unsavedGuids.add(guid);
  }
  for (const [guid, project] of Object.entries(index.index?.projects || {})) {
    if (project?.unsaved === true) unsavedGuids.add(guid);
  }
  for (const guid of unsavedGuids) {
    try {
      const result = await index.removeProject(guid);
      await deleteStagedSnapshots(result.eligibleSnapshotIds);
    } catch (err) {
      console.error("Failed to remove unsaved staging refs:", guid, err);
    }
  }
  sessionProjectPaths.clear();
  return { ok: true };
}

async function ensureStagedMediaFile(payload) {
  const { sourcePath } = payload;
  const snapshotId = normalizeSnapshotId(payload.snapshotId);
  if (!snapshotId) throw new Error("Invalid staged snapshot ID");
  const stagedPath = await requestHost("ensureStagedMediaFile", { sourcePath, snapshotId });
  await registerSessionStagedSnapshot(payload);
  return stagedPath;
}

async function verifyAndRegisterStagedSnapshot(payload) {
  const { sourcePath, stagingDir } = payload;
  const snapshotId = normalizeSnapshotId(payload.snapshotId);
  if (!snapshotId || !sourcePath || !stagingDir) return null;
  const staged = await requestHost("statStagedMediaFile", { sourcePath, snapshotId });
  if (!staged) return null;
  await registerSessionStagedSnapshot(payload);
  return staged;
}

async function registerSessionStagedSnapshot(payload) {
  const { projectGuid, projectPath, snapshotId, stagingDir, activeProjectGuid } = payload;
  const id = normalizeSnapshotId(snapshotId);
  if (!id) return;
  const guid = projectGuidForStaging(projectGuid, activeProjectGuid);
  if (!guid) return;
  const resolvedPath = projectPathForStaging(projectPath);
  rememberSessionProject(guid, resolvedPath);
  await getStagingIndex(stagingDir).registerSnapshot({
    projectGuid: guid,
    projectPath: resolvedPath,
    snapshotId: id,
    unsaved: resolvedPath.length === 0,
  });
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
        case "removeProjectsAtPathExcept": {
          const { projectPath, activeProjectGuid, stagingDir } = payload;
          result = await enqueueStagingMutation(async () => {
            const indexResult = await getStagingIndex(stagingDir).removeProjectsAtPathExcept(
              projectPath,
              activeProjectGuid,
            );
            await deleteStagedSnapshots(indexResult.eligibleSnapshotIds);
            return { ok: true };
          });
          break;
        }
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
