import { readdir, rm, stat, mkdir, copyFile, rename } from "fs/promises";
import { constants as fsConstants } from "fs";
import { randomUUID } from "crypto";
import path from "path";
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
} from "./emproj.mjs";

import {
  StagingIndex,
  autosaveStagingGuid,
  normalizeProjectGuid,
  normalizeSnapshotId,
  snapshotIdFromStagedFilename,
  stagedMediaPathForSnapshot,
} from "./staging-index.mjs";

import {
  configureMediaFileHasher,
  hashMediaFile,
  storedFileHashFromRecord,
  baselineFileHashFields,
  MEDIA_FILE_HASH_ALG,
} from "../shared/media-file-hash.mjs";
import { MediaLibraryRpcClient } from "./media-library-rpc-client.mjs";

import { AUTOSAVE_CHUNK_LENGTH } from "../shared/autosave-stream.mjs";
import { normalizeItemTheme } from "../shared/theme-item-overrides.mjs";
import { normalizeSlideDeck } from "../shared/app-slide-utils.mjs";
import { importThemeAsset } from "../shared/theme-assets.mjs";
import { ThemeLibrary } from "../shared/theme-manager.mjs";
import { exportThemePack, importThemePack } from "../shared/theme-pack.mjs";

const hostPort = process.parentPort ?? threadParentPort;

function postToHost(message) {
  hostPort?.postMessage(message);
}

function resolveDerivedRoot() {
  if (typeof process.env.EMS_DERIVED_ROOT === "string" && process.env.EMS_DERIVED_ROOT.length > 0) {
    return process.env.EMS_DERIVED_ROOT;
  }
  const candidate = path.resolve(import.meta.dirname, "../..");
  if (path.basename(candidate) === "derived") {
    return candidate;
  }
  return path.join(candidate, "derived");
}

const isPackaged =
  process.env.EMS_IS_PACKAGED !== undefined
    ? process.env.EMS_IS_PACKAGED === "1"
    : !process.defaultApp &&
      !import.meta.dirname.includes(`${path.sep}derived${path.sep}`) &&
      !import.meta.dirname.includes(`${path.sep}src${path.sep}`);

const pendingHostRequests = new Map();
// Allow the media sidecar's ten-minute hash deadline to fire first.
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

let fallbackHasherClient = null;
function getFallbackHasherClient() {
  if (!fallbackHasherClient) {
    fallbackHasherClient = new MediaLibraryRpcClient({
      app: { isPackaged },
      devRoot: resolveDerivedRoot(),
    });
  }
  return fallbackHasherClient;
}
function closeFallbackHasherClient() {
  if (fallbackHasherClient) {
    fallbackHasherClient.close();
    fallbackHasherClient = null;
  }
}

if (process.env.EMS_HOST_HASHER === "1") {
  configureMediaFileHasher((filePath) => requestHost("hashMediaFile", { filePath }));
} else {
  configureMediaFileHasher((filePath) => getFallbackHasherClient().hashFile(filePath));
}
process.once("exit", () => closeFallbackHasherClient());
process.once("SIGTERM", () => {
  closeFallbackHasherClient();
  process.exit(0);
});
process.once("disconnect", () => {
  closeFallbackHasherClient();
});

const activeTasks = new Map(); // taskId -> cancelFlag { canceled: false }
const workerSnapshotsById = new Map(); // snapshotSessionId -> snapshot object owning extracted temp media
const inFlightOperations = new Set();

function projectGuidFromSnapshot(snapshot) {
  return (
    normalizeProjectGuid(snapshot?.projectGuid) ||
    normalizeProjectGuid(snapshot?.project?.guid)
  );
}

// Helper for bounded concurrency
async function mapLimit(items, limit, fn) {
  const results = [];
  const promises = [];
  let index = 0;

  async function runNext() {
    if (index >= items.length) return;
    const curIndex = index++;
    const item = items[curIndex];
    results[curIndex] = await fn(item);
    await runNext();
  }

  for (let i = 0; i < Math.min(limit, items.length); i++) {
    promises.push(runNext());
  }
  await Promise.all(promises);
  return results;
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

function mediaFileMtimeIso(info) {
  return info.mtime instanceof Date && Number.isFinite(info.mtime.getTime())
    ? info.mtime.toISOString()
    : undefined;
}

async function computeMediaVersion(fsPath) {
  const info = await stat(fsPath);
  if (!info.isFile()) throw new Error("Media source is not a file");
  const fileHash = await hashMediaFile(fsPath);
  return {
    fileHash,
    fileHashAlg: MEDIA_FILE_HASH_ALG,
    sizeBytes: info.size,
    modifiedTime: mediaFileMtimeIso(info),
    mtimeMs: info.mtimeMs,
  };
}

async function computeMediaBaseline(p, resolvedFsPath = "") {
  if (isRemoteMediaPath(p) || isVirtualMediaPath(p)) return null;
  let fsPath;
  let info;
  try {
    fsPath =
      typeof resolvedFsPath === "string" && resolvedFsPath.length > 0
        ? resolvedFsPath
        : localFileSystemPathFromMediaPath(p);
    info = await stat(fsPath);
    if (!info.isFile()) return null;
  } catch {
    return null;
  }
  let fileHash;
  try {
    fileHash = await hashMediaFile(fsPath);
  } catch {
    return {
      sizeBytes: info.size,
      modifiedTime: mediaFileMtimeIso(info),
    };
  }
  return {
    sizeBytes: info.size,
    modifiedTime: mediaFileMtimeIso(info),
    ...baselineFileHashFields(fileHash),
  };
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

// 2. Media actions
async function computeMediaBaselines(payload = {}) {
  const { paths, entries } = payload;
  if (Array.isArray(entries)) {
    return await mapLimit(entries, 2, async (entry) => {
      const p = entry?.path;
      const baseline = await computeMediaBaseline(p, entry?.fsPath);
      return { path: p, baseline: baseline?.fileHash ? baseline : null };
    });
  }
  if (!Array.isArray(paths)) return [];

  return await mapLimit(paths, 2, async (p) => {
    const baseline = await computeMediaBaseline(p);
    return { path: p, baseline: baseline?.fileHash ? baseline : null };
  });
}

async function preflightCheckMedia(payload = {}) {
  const { items } = payload;
  if (!Array.isArray(items)) return [];

  return await mapLimit(items, 2, async (raw) => {
    const p = typeof raw?.path === "string" ? raw.path : "";
    if (!p) {
      return { path: p, status: "missing" };
    }
    if (isRemoteMediaPath(p)) {
      return { path: p, status: "ok" };
    }
    let fsPath;
    let info;
    try {
      fsPath =
        typeof raw?.resolvedFsPath === "string" && raw.resolvedFsPath.length > 0
          ? raw.resolvedFsPath
          : localFileSystemPathFromMediaPath(p);
      info = await stat(fsPath);
      if (!info.isFile()) throw new Error("Not a file");
    } catch {
      return { path: p, status: "missing" };
    }
    const currentSizeBytes = info.size;
    const currentModifiedTime = mediaFileMtimeIso(info);
    const currentMtimeMs = info.mtimeMs;
    const baseSize = Number.isFinite(raw?.sizeBytes) ? raw.sizeBytes : null;
    const baseMtime = typeof raw?.modifiedTime === "string" ? raw.modifiedTime : "";
    const storedHash = storedFileHashFromRecord(raw);
    const hasBaseline =
      baseSize !== null || Boolean(baseMtime) || storedHash !== null;
    if (!hasBaseline) {
      return {
        path: p,
        status: "unverifiable",
        currentSizeBytes,
        currentModifiedTime,
        currentMtimeMs,
      };
    }
    if (baseSize !== null && currentSizeBytes !== baseSize) {
      return {
        path: p,
        status: "changed",
        confirmedByHash: false,
        currentSizeBytes,
        currentModifiedTime,
        currentMtimeMs,
      };
    }
    let needConfirm;
    if (baseMtime) {
      if (currentModifiedTime === baseMtime) {
        return { path: p, status: "ok", currentSizeBytes, currentModifiedTime, currentMtimeMs };
      }
      needConfirm = true;
    } else {
      needConfirm = storedHash !== null;
    }
    if (!needConfirm) {
      return { path: p, status: "ok", currentSizeBytes, currentModifiedTime, currentMtimeMs };
    }
    if (storedHash) {
      let computedHash = "";
      try {
        computedHash = await hashMediaFile(fsPath);
      } catch {
        computedHash = "";
      }
      if (computedHash && computedHash === storedHash) {
        return {
          path: p,
          status: "ok",
          currentSizeBytes,
          currentModifiedTime,
          currentMtimeMs,
          currentFileHash: computedHash,
          currentFileHashAlg: MEDIA_FILE_HASH_ALG,
        };
      } else {
        return {
          path: p,
          status: "changed",
          confirmedByHash: true,
          currentSizeBytes,
          currentModifiedTime,
          currentMtimeMs,
          currentFileHash: computedHash || undefined,
          currentFileHashAlg: computedHash ? MEDIA_FILE_HASH_ALG : undefined,
        };
      }
    }
    return {
      path: p,
      status: "changed",
      confirmedByHash: false,
      currentSizeBytes,
      currentModifiedTime,
      currentMtimeMs,
    };
  });
}

// 3. Relink scan
function relinkOriginalName(item) {
  const candidates = [
    item?.originalName,
    item?.originalPath,
    item?.path,
    item?.name,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    const parts = candidate.split(/[/\\]/);
    return parts[parts.length - 1] || candidate;
  }
  return "";
}

async function scoreRelinkCandidate(item, candidatePath, expectedName) {
  let info;
  try {
    info = await stat(candidatePath);
    if (!info.isFile()) return null;
  } catch {
    return null;
  }

  const expectedSize = Number.isFinite(item?.sizeBytes) ? item.sizeBytes : null;
  if (expectedSize !== null && info.size !== expectedSize) {
    return null;
  }

  let score = 100;
  if (path.basename(candidatePath) === expectedName) score += 20;
  if (expectedSize !== null) score += 80;

  const storedHash = storedFileHashFromRecord(item);
  if (storedHash) {
    let computedHash = "";
    try {
      computedHash = await hashMediaFile(candidatePath);
    } catch {
      return null;
    }
    if (computedHash !== storedHash) return null;
    score += 500;
    return {
      path: candidatePath,
      score,
      sizeBytes: info.size,
      modifiedTime:
        info.mtime instanceof Date && Number.isFinite(info.mtime.getTime())
          ? info.mtime.toISOString()
          : undefined,
      ...baselineFileHashFields(computedHash),
    };
  }

  return {
    path: candidatePath,
    score,
    sizeBytes: info.size,
    modifiedTime:
      info.mtime instanceof Date && Number.isFinite(info.mtime.getTime())
        ? info.mtime.toISOString()
        : undefined,
  };
}

async function findRelinkMatches(id, payload = {}) {
  const searchRoot = typeof payload?.searchRoot === "string" ? payload.searchRoot : "";
  const missingItems = Array.isArray(payload?.missingItems) ? payload.missingItems : [];
  if (!searchRoot || missingItems.length === 0) {
    return { matches: [], unresolved: [] };
  }
  const wantedNames = new Set();
  const itemNames = new Map();
  for (const item of missingItems) {
    const originalName = relinkOriginalName(item);
    if (!originalName) continue;
    const lowerName = originalName.toLowerCase();
    wantedNames.add(lowerName);
    itemNames.set(item.index, originalName);
  }

  const cancelToken = { canceled: false };
  activeTasks.set(id, cancelToken);

  try {
    const candidatesByName = new Map();
    const stack = [searchRoot];
    let scannedFiles = 0;
    const skipDirs = new Set([
      ".git",
      "node_modules",
      "derived",
      "dist",
      "build",
      ".cache",
      ".config",
    ]);

    while (stack.length > 0) {
      if (cancelToken.canceled) {
        throw new Error("Task cancelled");
      }
      const dir = stack.pop();
      let entries = [];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (cancelToken.canceled) {
          throw new Error("Task cancelled");
        }
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) stack.push(fullPath);
          continue;
        }
        if (!entry.isFile()) continue;
        scannedFiles += 1;

        if (scannedFiles % 100 === 0) {
          postToHost({ id, type: "progress", progress: { scannedFiles } });
        }

        const lowerName = entry.name.toLowerCase();
        if (!wantedNames.has(lowerName)) continue;
        const list = candidatesByName.get(lowerName) || [];
        list.push(fullPath);
        candidatesByName.set(lowerName, list);
      }
    }

    postToHost({ id, type: "progress", progress: { scannedFiles } });

    const matches = [];
    const unresolved = [];

    for (const item of missingItems) {
      if (cancelToken.canceled) {
        throw new Error("Task cancelled");
      }
      const originalName = itemNames.get(item.index) || relinkOriginalName(item);
      const candidatePaths = candidatesByName.get(originalName.toLowerCase()) || [];
      if (candidatePaths.length === 0) {
        unresolved.push({
          index: item.index,
          name: originalName || item.name || item.path || "Unknown file",
          reason: "not-found",
        });
        continue;
      }

      const scored = [];
      for (const candidatePath of candidatePaths) {
        if (cancelToken.canceled) {
          throw new Error("Task cancelled");
        }
        const score = await scoreRelinkCandidate(item, candidatePath, originalName);
        if (score) scored.push(score);
      }
      scored.sort((a, b) => b.score - a.score);

      if (scored.length === 0) {
        unresolved.push({
          index: item.index,
          name: originalName,
          reason: "metadata-mismatch",
        });
        continue;
      }
      if (scored.length > 1 && scored[0].score === scored[1].score) {
        unresolved.push({
          index: item.index,
          name: originalName,
          reason: "ambiguous",
          candidateCount: scored.length,
        });
        continue;
      }

      matches.push({
        index: item.index,
        path: scored[0].path,
        originalPath: item.originalPath,
        sizeBytes: scored[0].sizeBytes,
        modifiedTime: scored[0].modifiedTime,
        fileHash: scored[0].fileHash,
        fileHashAlg: scored[0].fileHashAlg,
      });
    }

    return { matches, unresolved };
  } finally {
    activeTasks.delete(id);
  }
}

// 4. Staging Index & Reconciliation
let stagingIndexInstance = null;
let stagingIndexDir = "";
function getStagingIndex(stagingDir) {
  if (!stagingIndexInstance || stagingIndexDir !== stagingDir) {
    stagingIndexInstance = new StagingIndex(stagingDir);
    stagingIndexDir = stagingDir;
  }
  return stagingIndexInstance;
}

const sessionStagingByProject = new Map();
const sessionProjectQueues = new Map();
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

function rememberSessionProject(projectGuid, projectPath, queue) {
  const guid = normalizeProjectGuid(projectGuid);
  if (!guid) return;
  sessionProjectPaths.set(guid, projectPathForStaging(projectPath));
  if (Array.isArray(queue)) {
    sessionProjectQueues.set(guid, queue);
  }
}

async function deleteStagedSnapshotsById(stagingDir, snapshotId) {
  const normalizedId = normalizeSnapshotId(snapshotId);
  if (!normalizedId) return;
  let entries = [];
  try {
    entries = await readdir(stagingDir);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.error("Failed to read media staging dir:", err);
    }
    return;
  }
  await Promise.all(
    entries.map(async (entry) => {
      if (snapshotIdFromStagedFilename(entry) !== normalizedId) return;
      try {
        await rm(path.join(stagingDir, entry), { force: true });
      } catch (err) {
        if (err?.code !== "ENOENT") {
          console.error(`Failed to remove staged media file ${entry}:`, err);
        }
      }
    }),
  );
}

async function deleteStagedSnapshots(stagingDir, snapshotIds) {
  const uniqueIds = new Set(
    (Array.isArray(snapshotIds) ? snapshotIds : [])
      .map((snapshotId) => normalizeSnapshotId(snapshotId))
      .filter(Boolean),
  );
  for (const snapshotId of uniqueIds) {
    await deleteStagedSnapshotsById(stagingDir, snapshotId);
  }
}

async function removeReflinkProbeFiles(stagingDir) {
  let entries = [];
  try {
    entries = await readdir(stagingDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.startsWith(".ems-reflink-probe"))
      .map((entry) => rm(path.join(stagingDir, entry), { force: true }).catch(() => {})),
  );
}

async function maintainMediaStagingIndexOnStartup(payload) {
  const { stagingDir } = payload;
  await mkdir(stagingDir, { recursive: true });
  const index = getStagingIndex(stagingDir);
  await index.load();
  const ghostSnapshotIds = await index.sweepGhostProjects(readEmprojProjectGuid);
  await deleteStagedSnapshots(stagingDir, ghostSnapshotIds);
  const orphanSnapshotIds = await index.orphanSnapshotIdsOnDisk();
  await deleteStagedSnapshots(stagingDir, orphanSnapshotIds);
  await removeReflinkProbeFiles(stagingDir);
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

async function collectProtectedStagingSnapshotIds(queue) {
  const protectedIds = new Set();
  if (!Array.isArray(queue)) return protectedIds;

  for (const item of queue) {
    const liveSource = item?.liveSource;
    if (
      !liveSource ||
      liveSource.mode !== "linked" ||
      liveSource.strategy !== "snapshot" ||
      liveSource.stagingTier !== "full"
    ) {
      continue;
    }
    const pinnedSnapshotId = normalizeSnapshotId(
      liveSource.pinnedFileHash || liveSource.snapshotId,
    );
    if (!pinnedSnapshotId) continue;

    const rawPath = queueItemOriginalPathForStaging(item);
    if (!rawPath || isRemoteMediaPath(rawPath) || isVirtualMediaPath(rawPath)) continue;

    let sourcePath;
    try {
      sourcePath = localFileSystemPathFromMediaPath(rawPath);
    } catch {
      protectedIds.add(pinnedSnapshotId);
      const previousSnapshotId = normalizeSnapshotId(liveSource.previousSnapshotId);
      if (previousSnapshotId) protectedIds.add(previousSnapshotId);
      continue;
    }
    try {
      const version = await computeMediaVersion(sourcePath);
      if (version.fileHash.toLowerCase() !== pinnedSnapshotId) {
        protectedIds.add(pinnedSnapshotId);
        const previousSnapshotId = normalizeSnapshotId(liveSource.previousSnapshotId);
        if (previousSnapshotId) {
          protectedIds.add(previousSnapshotId);
        }
      }
    } catch {
      protectedIds.add(pinnedSnapshotId);
      const previousSnapshotId = normalizeSnapshotId(liveSource.previousSnapshotId);
      if (previousSnapshotId) {
        protectedIds.add(previousSnapshotId);
      }
    }
  }
  return protectedIds;
}

function collectSnapshotIdsFromQueue(queue) {
  const ids = new Set();
  if (!Array.isArray(queue)) return ids;
  for (const item of queue) {
    const liveSource = item?.liveSource;
    if (
      !liveSource ||
      liveSource.mode !== "linked" ||
      liveSource.strategy !== "snapshot" ||
      liveSource.stagingTier !== "full"
    ) {
      continue;
    }
    const snapshotId = normalizeSnapshotId(liveSource.snapshotId || liveSource.pinnedFileHash);
    const previousSnapshotId = normalizeSnapshotId(liveSource.previousSnapshotId);
    if (snapshotId) ids.add(snapshotId);
    if (previousSnapshotId) ids.add(previousSnapshotId);
  }
  return ids;
}

async function reconcileStagingForProject(payload) {
  const { projectGuid, projectPath, queue, protectedSnapshotIds, detectProtected, stagingDir, activeProjectGuid, autosave = false } = payload;
  const archiveGuid = projectGuidForStaging(projectGuid, activeProjectGuid);
  if (!archiveGuid) {
    await removeReflinkProbeFiles(stagingDir);
    return { ok: true };
  }
  const resolvedPath = projectPathForStaging(projectPath);
  const guid = autosave ? autosaveStagingGuid(resolvedPath) : archiveGuid;
  const mediaQueue = Array.isArray(queue) ? queue : [];
  const snapshotIds = collectSnapshotIdsFromQueue(mediaQueue);
  let protectedIds = protectedSnapshotIds;
  if (!Array.isArray(protectedIds) && detectProtected) {
    protectedIds = [...(await collectProtectedStagingSnapshotIds(mediaQueue))];
  }

  if (!autosave) rememberSessionProject(guid, resolvedPath, mediaQueue);
  const result = await getStagingIndex(stagingDir).reconcileProject({
    projectGuid: guid,
    projectPath: resolvedPath,
    snapshotIds: [...snapshotIds],
    protectedSnapshotIds: Array.isArray(protectedIds) ? protectedIds : undefined,
    unsaved: resolvedPath.length === 0,
    archiveGuid: autosave ? archiveGuid : undefined,
  });

  if (snapshotIds.size > 0) {
    sessionStagingByProject.set(guid, new Set(snapshotIds));
  } else {
    sessionStagingByProject.delete(guid);
  }
  if (Array.isArray(result?.eligibleSnapshotIds)) {
    for (const snapshotId of result.eligibleSnapshotIds) {
      await deleteStagedSnapshotsById(stagingDir, snapshotId);
    }
  }
  return { ok: true };
}

async function cleanupMediaStagingDir(payload) {
  const {
    projectGuid: explicitGuid,
    projectPath: explicitPath,
    queue: explicitQueue,
    activeProjectSnapshot,
    activeProjectPath,
    activeProjectGuid,
    stagingDir,
    autosave = false,
  } = payload;

  const targetGuid = projectGuidForStaging(explicitGuid, activeProjectGuid);
  const targetPath =
    typeof explicitPath === "string" ? explicitPath : projectPathForStaging(activeProjectPath);
  const queue =
    explicitQueue !== undefined ? explicitQueue : activeProjectSnapshot?.mediaQueue;
  let targetSnapshot = null;
  try {
    if (!autosave && targetPath) {
      targetSnapshot = await loadEmprojSnapshot(targetPath);
      if (projectGuidFromSnapshot(targetSnapshot) !== targetGuid) {
        throw new Error("Saved project identity changed before staging cleanup");
      }
    }
    await reconcileStagingForProject({
      projectGuid: targetGuid,
      projectPath: targetPath,
      queue: targetSnapshot?.mediaQueue || queue,
      detectProtected: true,
      stagingDir,
      activeProjectGuid: targetGuid,
      autosave,
    });
  } catch (err) {
    console.error("Failed to reconcile active media staging files:", err);
  } finally {
    if (targetSnapshot) await cleanupExtractedProjectMedia(targetSnapshot).catch(() => {});
  }

  for (const [guid, projectQueue] of [...sessionProjectQueues.entries()]) {
    if (guid === targetGuid && !autosave) continue;
    let savedSnapshot = null;
    try {
      const projectPath = sessionProjectPaths.get(guid) || "";
      // Session edits are not proof that the saved archive released its pins.
      if (projectPath) savedSnapshot = await loadEmprojSnapshot(projectPath);
      if (savedSnapshot && projectGuidFromSnapshot(savedSnapshot) !== guid) continue;
      await reconcileStagingForProject({
        projectGuid: guid,
        projectPath,
        queue: savedSnapshot?.mediaQueue || projectQueue,
        detectProtected: true,
        stagingDir,
        activeProjectGuid: targetGuid,
      });
    } catch (err) {
      console.error("Failed to reconcile media staging for project:", guid, err);
    } finally {
      if (savedSnapshot) await cleanupExtractedProjectMedia(savedSnapshot).catch(() => {});
    }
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
      for (const snapshotId of result.eligibleSnapshotIds || []) {
        await deleteStagedSnapshotsById(stagingDir, snapshotId);
      }
    } catch (err) {
      console.error("Failed to remove unsaved staging refs:", guid, err);
    }
  }
  sessionStagingByProject.clear();
  sessionProjectQueues.clear();
  sessionProjectPaths.clear();
  return { ok: true };
}

async function ensureStagedMediaFile(payload) {
  const { sourcePath, snapshotId, stagingDir, projectPath, projectGuid, activeProjectGuid } = payload;
  const stagedPath = stagedMediaPathForSnapshot(
    stagingDir,
    sourcePath,
    snapshotId,
  );
  try {
    const existing = await stat(stagedPath);
    if (existing.isFile()) {
      await registerSessionStagedSnapshot({ projectGuid, projectPath, snapshotId, stagingDir, activeProjectGuid });
      return stagedPath;
    }
  } catch {}
  await mkdir(path.dirname(stagedPath), { recursive: true });
  const tmpPath = `${stagedPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await copyFile(sourcePath, tmpPath, fsConstants.COPYFILE_FICLONE);
    const copiedHash = (await hashMediaFile(tmpPath)).toLowerCase();
    if (copiedHash !== snapshotId.toLowerCase()) {
      throw new Error("Media source changed while its staged snapshot was being created");
    }
    await rename(tmpPath, stagedPath).catch(async (err) => {
      if (err?.code !== "EEXIST") throw err;
    });
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
  await registerSessionStagedSnapshot({ projectGuid, projectPath, snapshotId, stagingDir, activeProjectGuid });
  return stagedPath;
}

async function verifyAndRegisterStagedSnapshot(payload) {
  const { sourcePath, snapshotId, stagingDir, projectPath, projectGuid, activeProjectGuid } = payload;
  const id = normalizeSnapshotId(snapshotId);
  if (!id || !sourcePath || !stagingDir) return null;
  const stagedPath = stagedMediaPathForSnapshot(stagingDir, sourcePath, id);
  let info;
  try {
    info = await stat(stagedPath);
    if (!info.isFile()) return null;
  } catch {
    return null;
  }
  await registerSessionStagedSnapshot({
    projectGuid,
    projectPath,
    snapshotId: id,
    stagingDir,
    activeProjectGuid,
  });
  return {
    stagedPath,
    info: { size: info.size, mtimeMs: info.mtimeMs },
  };
}

async function registerSessionStagedSnapshot(payload) {
  const { projectGuid, projectPath, snapshotId, stagingDir, activeProjectGuid } = payload;
  const id = normalizeSnapshotId(snapshotId);
  if (!id) return;
  const guid = projectGuidForStaging(projectGuid, activeProjectGuid);
  if (!guid) return;
  const resolvedPath = projectPathForStaging(projectPath);
  rememberSessionProject(guid, resolvedPath);
  let ids = sessionStagingByProject.get(guid);
  if (!ids) {
    ids = new Set();
    sessionStagingByProject.set(guid, ids);
  }
  ids.add(id);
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
  for (const token of activeTasks.values()) {
    token.canceled = true;
  }
  if (inFlightOperations.size > 0) {
    await Promise.allSettled([...inFlightOperations]);
  }
  await stagingMutationQueue.catch(() => {});
  const remainingSnapshots = [...workerSnapshotsById.values()];
  workerSnapshotsById.clear();
  await Promise.allSettled(
    remainingSnapshots.map((snapshot) => cleanupExtractedProjectMedia(snapshot)),
  );
  closeFallbackHasherClient();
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

  if (action === "cancel") {
    const cancelToken = activeTasks.get(payload?.id);
    if (cancelToken) {
      cancelToken.canceled = true;
    }
    return;
  }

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
        case "importThemeAsset":
          result = await importThemeAsset(payload.sourcePath, payload.assetsDir, payload.metadata);
          break;
        case "importThemePack": {
          const library = new ThemeLibrary(payload.themesRootDir);
          result = await importThemePack(payload.filePath, library, payload.options);
          break;
        }
        case "exportThemePack":
          await exportThemePack({
            theme: payload.theme,
            themeDir: payload.themeDir,
            destination: payload.destination,
            app: payload.app,
          });
          result = { ok: true };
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
        case "hashMediaFile":
          result = await hashMediaFile(payload.filePath);
          break;
        case "computeMediaBaselines":
          result = await computeMediaBaselines(payload);
          break;
        case "preflightCheckMedia":
          result = await preflightCheckMedia(payload);
          break;
        case "findRelinkMatches":
          result = await findRelinkMatches(id, payload);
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
        case "rememberSessionProject": {
          const { projectGuid, projectPath, queue } = payload;
          result = await enqueueStagingMutation(() => {
            rememberSessionProject(projectGuid, projectPath, queue);
            return { ok: true };
          });
          break;
        }
        case "removeProjectsAtPathExcept": {
          const { projectPath, activeProjectGuid, stagingDir } = payload;
          result = await enqueueStagingMutation(async () => {
            const indexResult = await getStagingIndex(stagingDir).removeProjectsAtPathExcept(
              projectPath,
              activeProjectGuid,
            );
            for (const snapshotId of indexResult.eligibleSnapshotIds || []) {
              await deleteStagedSnapshotsById(stagingDir, snapshotId);
            }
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
