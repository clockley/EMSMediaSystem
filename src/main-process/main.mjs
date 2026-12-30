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

// Expand libuv's shared threadpool from Node's default of 4 threads before any
// async fs/crypto work initializes it, preventing background worker probes or
// media hashing from stalling foreground ems-media:// Range reads.
process.env.UV_THREADPOOL_SIZE ||= "8";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  MessageChannelMain,
  nativeTheme,
  net as electronNet,
  screen,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  safeStorage,
  session,
  shell,
  utilityProcess,
} from "electron/main";
import { constants as fsConstants } from "fs";
import {
  appendFile,
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "crypto";
import { isIP } from "net";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import {
  baselineFileHashFields,
  configureMediaFileHasher,
  hashMediaFile,
  MEDIA_FILE_HASH_ALG,
  storedFileHashFromRecord,
} from "../shared/media-file-hash.min.mjs";
import { BibleRpcClient } from "./bible_rpc_client.min.mjs";
import { AuthService } from "./auth_service.min.mjs";
import { WebBibleRpcClient } from "./web_bible_rpc_client.min.mjs";
import { BibleService } from "./bible_service.min.mjs";
import { disablePrinting } from "./print-protection.min.mjs";
import { projectionReportCsv } from "../shared/ccli-report.min.mjs";
import writeFileAtomic from "write-file-atomic";
import { SongsRpcClient } from "./songs_rpc_client.min.mjs";
import { AtemService } from "./atem_service.min.mjs";
import { RemoteRpcClient } from "./remote_rpc_client.min.mjs";
import { REMOTE_REQUEST_CHANNEL, RemoteService } from "./remote_service.min.mjs";
import { createRemoteThumbnailService } from "./remote_thumbnails.min.mjs";
import { ThemeLibrary } from "../shared/theme-manager.min.mjs";
import { EMS_SAFE_DEFAULT_THEME } from "../shared/theme-resolver.min.mjs";
import { resolveManagedThemeAsset } from "../shared/theme-assets.min.mjs";
import { isWindowOnConnectedDisplay, isWindowTiled } from "../shared/window-layout.min.mjs";
import settings from "./settings.min.mjs";
import { MediaWatcher } from "./media-watcher.min.mjs";
import { MediaLibraryRpcClient } from "./media-library-rpc-client.min.mjs";
import { generateVideoPoster } from "./video-poster.min.mjs";
import {
  createYouTubeLiveSessionRegistry,
  createYouTubeResolutionRegistry,
} from "./youtube-live-session.min.mjs";
import { createOutputCommand, validateOutputCommand } from "../shared/output-compositor.min.mjs";
import {
  advanceAlertState,
  createAlertState,
  dismissLiveAlert,
  nextAlertDeadline,
  prioritizeAlert,
  removeAlert,
  showAlert,
} from "../shared/alert-state.min.mjs";
import {
  addNurseryAlert,
  createNurseryAlertsState,
  expireNurseryAlerts,
  nextNurseryDeadline,
  removeNurseryAlert,
} from "../shared/nursery-alerts.min.mjs";
import {
  clearLiveBackground,
  createBackgroundState,
  revertLiveBackground,
  setLiveBackground,
} from "../shared/live-background.min.mjs";
import { AUTOSAVE_CHUNK_LENGTH } from "../shared/autosave-stream.min.mjs";
import { createOutputStatus, mergeOutputStatus } from "../shared/output-status.min.mjs";
import {
  StagingIndex,
  normalizeProjectGuid,
  normalizeSnapshotId,
  snapshotIdFromStagedFilename,
  stagedMediaPathForSnapshot,
} from "./staging-index.min.mjs";
import {
  sanitizeStageContentPayload,
  stageDeckKey,
} from "./stage-item-media.min.mjs";
import { sanitizeStageLocalMedia } from "./stage-local-media.min.mjs";
import {
  EMS_APP_SCHEME,
  EMS_APP_SCHEME_PRIVILEGES,
  appPageUrl,
  createEmsAppProtocolHandler,
  installEmsAppProtocol,
} from "./app-protocol.min.mjs";
import {
  clearEmsMediaFileHandlePools,
  createEmsMediaAccessToken,
  createEmsMediaPathRegistry,
  createEmsMediaProtocolHandler,
  installEmsMediaProtocol,
  registerEmsMediaSchemePrivileges,
} from "./media-protocol.min.mjs";
import {
  EMS_MEDIA_POWERPOINT_EXTENSION_RE,
  EMS_MEDIA_VIDEO_EXTENSION_RE,
  isEmsMediaEligiblePath,
  isEmsMediaUrl,
  localPathFromFileUrl,
} from "../shared/ems-media-url.min.mjs";
import { configureConfidenceCaptureRuntime } from "./confidence-capture-runtime.min.mjs";
import { closeMp4SyncWorker, warmMp4SyncWorker } from "./mp4-sync-fix.min.mjs";
import {
  createPptxThumbnailService,
  installEmsThumbnailProtocol,
} from "./pptx-thumbnail-service.min.mjs";
import { installSystemAppearance } from "./system-appearance.min.mjs";
import { createMainWorkerClient } from "./worker-client.min.mjs";
const nativeConfidenceCaptureEnabled = configureConfidenceCaptureRuntime({
  platform: process.platform,
  electronVersion: process.versions.electron,
  commandLine: app.commandLine,
});
const nativeStageConfidenceCaptureEnabled = configureConfidenceCaptureRuntime({
  platform: process.platform,
  electronVersion: process.versions.electron,
  commandLine: app.commandLine,
  target: "stage",
});
const derivedSrcDir = path.dirname(import.meta.dirname);
const derivedRoot = path.dirname(derivedSrcDir);
const mainWorker = createMainWorkerClient({
  utilityProcess,
  workerPath: path.join(derivedSrcDir, "main-process", "worker-bootstrap.min.mjs"),
  getEnv: () => ({
    ...process.env,
    EMS_IS_PACKAGED: app.isPackaged ? "1" : "0",
    EMS_DERIVED_ROOT: derivedRoot,
    // enableCompileCache adds the Node version suffix in each process.
    EMS_COMPILE_CACHE_DIR: process.env.APPIMAGE
      ? ""
      : path.join(app.getPath("userData"), "compile-cache"),
  }),
});
const workerSnapshotMeta = new WeakMap();

async function loadEmprojSnapshotOffThread(projectPath) {
  const result = await mainWorker.call("loadEmprojSnapshot", {
    projectPath,
  });
  const snapshot = result?.snapshot ?? null;
  if (snapshot && typeof snapshot === "object") {
    workerSnapshotMeta.set(snapshot, {
      snapshotSessionId: typeof result?.snapshotSessionId === "string" ? result.snapshotSessionId : "",
      extractedRoot: typeof result?.extractedRoot === "string" ? result.extractedRoot : "",
    });
  }
  return snapshot;
}

async function saveEmprojSnapshotOffThread(payload, options) {
  return mainWorker.call("saveEmprojSnapshot", payload, options);
}

async function importProjectBackgroundAudioOffThread(snapshot, source) {
  const meta = snapshot && typeof snapshot === "object" ? workerSnapshotMeta.get(snapshot) : null;
  if (!meta?.snapshotSessionId && !meta?.extractedRoot) {
    const { importProjectBackgroundAudio } = await import("./emproj.min.mjs");
    return importProjectBackgroundAudio(snapshot, source);
  }
  return mainWorker.call("importProjectBackgroundAudio", {
    snapshotSessionId: meta.snapshotSessionId,
    extractedRoot: meta.extractedRoot,
    source,
  });
}

async function readEmprojProjectGuid(filePath) {
  const { readEmprojProjectGuid: readGuid } = await import("./emproj.min.mjs");
  return readGuid(filePath);
}

async function cleanupExtractedProjectMediaOffThread(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  const meta = workerSnapshotMeta.get(snapshot) || null;
  workerSnapshotMeta.delete(snapshot);
  if (!meta?.snapshotSessionId && !meta?.extractedRoot) {
    const { cleanupExtractedProjectMedia } = await import("./emproj.min.mjs");
    await cleanupExtractedProjectMedia(snapshot);
    return;
  }
  try {
    await mainWorker.call("cleanupExtractedProjectMedia", {
      snapshotSessionId: meta.snapshotSessionId,
      extractedRoot: meta.extractedRoot,
    });
  } catch (err) {
    if (meta.extractedRoot) {
      await rm(meta.extractedRoot, { recursive: true, force: true }).catch(() => {});
    } else {
      throw err;
    }
  }
}
let sessionID = 0;
let innertubePromise = null;
const youtubePathNTransformCache = new Map();
const youtubeMetadataCache = new Map();
const youtubeLiveSessions = createYouTubeLiveSessionRegistry();
const youtubeResolutionRequests = createYouTubeResolutionRegistry();
const isDevMode = process.env.ems_dev === "true";
const openDevConsole = process.env.ems_dev_console === "true";
let lastKnownDisplayState = null;
let wasDisplayDisconnected = false;
let aboutWindow = null;
let helpWindow = null;
let pptxThumbnailService = null;
let preflightDialogWindow = null;
const PREFLIGHT_DIALOG_IPC_CHANNEL = "preflight-dialog-response";
let preferencesWindow = null;
let copyrightWindow = null;
let themeManagerWindow = null;
const PREFERENCES_DIALOG_CLOSE_CHANNEL = "preferences-dialog-close";
const THEME_MANAGER_CLOSE_CHANNEL = "theme-manager-close";
const OUTPUT_HOLD_LOGO_PATH_KEY = "outputHoldLogoPath";
const OUTPUT_HOLD_LOGO_FIT_KEY = "outputHoldLogoFit";
const OUTPUT_HOLD_LOGO_BACKGROUND_KEY = "outputHoldLogoBackground";
const MEDIA_WINDOW_BACKGROUND_COLOR = "#000000";
const LOWER_THIRD_CHROMA_KEY_COLOR_KEY = "lowerThirdChromaKeyColor";
const USE_INSTALLED_EASYWORSHIP_KEY = "useInstalledEasyWorshipBibles";
const BIBLE_UI_ENABLED_KEY = "bibleUiEnabled";
const LOWER_THIRD_UI_ENABLED_KEY = "lowerThirdUiEnabled";
const STAGE_DISPLAY_KEY = "lastStageDisplayIndex";
const SWITCHER_CONNECTIONS_KEY = "switcherConnections";
const ACTIVE_THEME_ID_KEY = "activeThemeId";
let allowMainWindowClose = false;
let acknowledgeAutosaveOnClose = false;
let quitCleanupStarted = false;
let quitCleanupComplete = false;
let appWillQuit = false;
app.once("will-quit", () => {
  appWillQuit = true;
});
const TIME_REMAINING_PORT_CHANNEL = "timeRemaining-port";
const pendingProjectOpens = [];
const bibleRpcClient = new BibleRpcClient({
  includeInstalledEasyWorship: () => readSettings()[USE_INSTALLED_EASYWORSHIP_KEY] === true,
  app,
  devRoot: derivedRoot,
});
const webBibleRpcClient = new WebBibleRpcClient({
  app,
  devRoot: derivedRoot,
});
const apiBibleOutputs = new WeakSet();
let awaitingBiblePurgeAck = false;
function isApiBibleMessage(message) {
  return typeof message?.version === "string" && message.version.startsWith("apibible.");
}

function trackBibleOutput(target, message) {
  if (isApiBibleMessage(message)) apiBibleOutputs.add(target);
  else apiBibleOutputs.delete(target);
}

async function purgeWebBibleDisplays() {
  // Ignore periodic schedule snapshots already in transit. The renderer sends
  // a fresh snapshot immediately after acknowledging that its memory is clear.
  awaitingBiblePurgeAck = true;
  const audience = apiBibleOutputs.has(mediaWindow);
  const lowerThird = apiBibleOutputs.has(lowerThirdWindow);
  // A recreated stage session reuses the sanitized payload in a new command.
  const stage = apiBibleOutputs.has(stageLayerCommands.get("content")?.payload);
  // Main owns the windows. Blank them even if the control renderer is hung.
  const tasks = [
    async () => remoteService.purgeBible(),
    async () => {
      if (stage || audience) sendOutputLayer("stage", "content", null);
    },
    async () => {
      if (!audience) return;
      ++mediaWindowSlipstreamGeneration;
      suppressNextMediaClosedNotification = true;
      if (mediaWindow && !mediaWindow.isDestroyed()) mediaWindow.destroy();
      if (hasActiveAlerts()) await ensureAlertOverlayWindow();
    },
    async () => {
      if (lowerThird && lowerThirdWindow && !lowerThirdWindow.isDestroyed()) {
        lowerThirdWindow.destroy();
      }
    },
    () => new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const finish = ok => {
        clearTimeout(timer);
        ipcMain.removeListener("bible-purge-complete", receive);
        if (ok) {
          awaitingBiblePurgeAck = false;
          resolve();
        } else reject(new Error("Bible purge was not acknowledged."));
      };
      const receive = (event, id, ok) => {
        if (isControlSender(event) && id === requestId) finish(ok === true);
      };
      const timer = setTimeout(() => finish(false), 5000);
      ipcMain.on("bible-purge-complete", receive);
      try {
        win.webContents.send("bible-purge", { requestId, audience, lowerThird, stage });
      } catch { finish(false); }
    }),
  ];
  const results = await Promise.allSettled(tasks.map(task => task()));
  const [remote, stageClear, audienceClear, lowerClear, operator] = results.map(r => r.status === "fulfilled");
  if (copyrightWindow && !copyrightWindow.isDestroyed() && !copyrightWindow.webContents.isDestroyed()) {
    copyrightWindow.webContents.send("bible-providers-changed");
  }
  return { remote, live: stageClear && audienceClear && lowerClear, operator };
}

const authService = new AuthService({
  app, devRoot: derivedRoot,
  openExternal: url => shell.openExternal(url),
  onChange: hasAccess => bibleService.accountChanged(hasAccess),
});
const bibleService = new BibleService({
  getWebBibleGrant: origin => authService.webBibleGrant(origin),
  bibleRpcClient,
  webBibleRpcClient,
  readSettings: () => readSettings(),
  writeSettings: (patch) => writeSettings(patch),
  safeStorage,
  openExternal: (url) => shell.openExternal(url),
  onCachePurge: purgeWebBibleDisplays,
  logPurge: entry => appendFile(path.join(app.getPath("userData"), "bible-purge.jsonl"),
    JSON.stringify(entry) + "\n", { mode: 0o600 }),
  onProvidersChanged: () => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("bible-providers-changed");
    }
    if (copyrightWindow && !copyrightWindow.isDestroyed() && !copyrightWindow.webContents.isDestroyed()) {
      copyrightWindow.webContents.send("bible-providers-changed");
    }
    if (preferencesWindow && !preferencesWindow.isDestroyed() && !preferencesWindow.webContents.isDestroyed()) {
      preferencesWindow.webContents.send("bible-providers-changed");
    }
  },
});
const remoteRpcClient = new RemoteRpcClient({ app, devRoot: derivedRoot });
// The control window restores the operator’s local Mobile Remote preference.
const remoteService = new RemoteService({
  client: remoteRpcClient,
  onBibleUsage: (event) => bibleService.reportUsage(event),
  sendToRenderer(channel, payload) {
    // Until the control window clears its copy, even a new lookup could
    // republish an old passage from the schedule.
    if (awaitingBiblePurgeAck && channel === REMOTE_REQUEST_CHANNEL) {
      throw new Error("Waiting for the control window to finish the Bible purge");
    }
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      throw new Error("The control window is not available");
    }
    win.webContents.send(channel, payload);
  },
  // Development override for testing against a local Worker.
  getApiUrl: () => String(process.env.EMS_REMOTE_API_URL || ""),
  // Main resolves scheduled sources and supplies video posters.
  // The helpers below are declared further down; they are only read when a phone asks.
  thumbnails: createRemoteThumbnailService({
    resolveLocalPath: (rawPath) => resolveStageMediaLocalPath(rawPath),
    generateVideoPoster: (localPath) => generateVideoPoster(localPath, videoPosterOptions),
  }),
});
const songsRpcClient = new SongsRpcClient({
  onInstalledImportFinished() {
    if (win && !win.isDestroyed()) win.webContents.send("songs-installed-import-finished");
  },
  app,
  devRoot: derivedRoot,
});
// Keep failed writes available for retry when the operator opens the report.
const unsavedProjections = new Map();
let projectionWrites = Promise.resolve();

function persistProjection(projection) {
  unsavedProjections.set(projection.id, projection);
  projectionWrites = projectionWrites.then(async () => {
    if (!unsavedProjections.has(projection.id)) return;
    try {
      await songsRpcClient.call("usage.record", projection);
      unsavedProjections.delete(projection.id);
    } catch (error) {
      console.error("Could not record song projection:", error);
      if (win && !win.isDestroyed()) win.webContents.send("song-projection-error");
    }
  });
}

async function flushProjectionWrites() {
  await projectionWrites;
  for (const projection of [...unsavedProjections.values()]) persistProjection(projection);
  await projectionWrites;
  if (unsavedProjections.size) throw new Error("Song activity could not be saved. Reopen the report to retry.");
}

// Internal capability for action plugins. Intentionally not exposed through renderer IPC.
const atemService = new AtemService({
  app,
  devRoot: derivedRoot,
});
const themeLibrary = new ThemeLibrary(path.join(app.getPath("userData"), "themes"));
let themeLibraryReady = null;
let themeActivationRevision = 0;
let themeActivationQueue = Promise.resolve();
const pendingThemeAssetsBySender = new Map();
function readyThemeLibrary() {
  if (!themeLibraryReady) {
    themeLibraryReady = themeLibrary.init().catch((err) => {
      themeLibraryReady = null;
      throw err;
    });
  }
  return themeLibraryReady;
}

function trackPendingThemeAsset(senderId, themeId, assetId, assetPath) {
  if (!Number.isInteger(senderId) || !themeId || !assetId || !assetPath) return;
  let senderAssets = pendingThemeAssetsBySender.get(senderId);
  if (!senderAssets) {
    senderAssets = new Map();
    pendingThemeAssetsBySender.set(senderId, senderAssets);
  }
  let themeAssets = senderAssets.get(themeId);
  if (!themeAssets) {
    themeAssets = new Map();
    senderAssets.set(themeId, themeAssets);
  }
  themeAssets.set(assetId, assetPath);
}

async function settlePendingThemeAssets(senderId, themeId, committedAssetIds = new Set()) {
  const senderAssets = pendingThemeAssetsBySender.get(senderId);
  const themeAssets = senderAssets?.get(themeId);
  if (!themeAssets) return;
  for (const [assetId, assetPath] of [...themeAssets]) {
    if (committedAssetIds.has(assetId)) {
      themeAssets.delete(assetId);
      continue;
    }
    try {
      await rm(assetPath, { force: true });
      themeAssets.delete(assetId);
    } catch (error) {
      console.error("Failed to remove discarded theme asset:", error);
    }
  }
  if (themeAssets.size === 0) senderAssets.delete(themeId);
  if (senderAssets.size === 0) pendingThemeAssetsBySender.delete(senderId);
}

async function cleanupPendingThemeAssetsForSender(senderId) {
  const senderAssets = pendingThemeAssetsBySender.get(senderId);
  if (!senderAssets) return;
  for (const themeId of [...senderAssets.keys()]) {
    await settlePendingThemeAssets(senderId, themeId);
  }
}

function getActiveThemeId() {
  const id = readSettings()[ACTIVE_THEME_ID_KEY];
  return typeof id === "string" && id ? id : EMS_SAFE_DEFAULT_THEME.id;
}

async function setActiveThemeId(id) {
  await writeSettings({ [ACTIVE_THEME_ID_KEY]: id });
}

async function resolveThemeRecordById(id) {
  if (id === EMS_SAFE_DEFAULT_THEME.id) return EMS_SAFE_DEFAULT_THEME;
  await readyThemeLibrary();
  return hydrateThemeAssetUrls(await themeLibrary.get(id));
}

function stripThemeRuntimeAssetUrls(theme) {
  const copy = structuredClone(theme);
  for (const asset of copy.assets || []) delete asset.assetUrl;
  for (const profiles of Object.values(copy.profiles || {})) {
    for (const profile of Object.values(profiles || {})) {
      if (profile?.canvas?.background) delete profile.canvas.background.assetUrl;
    }
  }
  return copy;
}

async function hydrateThemeAssetUrls(theme) {
  if (!theme || theme.id === EMS_SAFE_DEFAULT_THEME.id) return theme;
  const copy = structuredClone(theme);
  const themeDir = themeLibrary.themeDir(copy.id);
  copy.assets = await Promise.all((copy.assets || []).map(async asset => {
    const managedPath = await resolveManagedThemeAsset(themeDir, asset);
    return managedPath
      ? { ...asset, assetUrl: pathToFileURL(managedPath).href }
      : { ...asset };
  }));
  return copy;
}

async function broadcastThemeApplied(theme) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("theme-applied", theme);
  }
}

const chromiumFeatures = new Set(app.commandLine.getSwitchValue("enable-features").split(",").filter(Boolean));
chromiumFeatures.add("CustomizableSelectElement");
app.commandLine.appendSwitch("enable-features", [...chromiumFeatures].join(","));

// On GNOME's v3 portal a successful selection can fail to reach Electron
// while the fullscreen audience window is open. v4 also supports defaultPath.
// Leave sandboxed packages and explicit launcher choices alone.
if (process.platform === "linux" && !process.env.FLATPAK_ID && !process.env.SNAP &&
    !app.commandLine.hasSwitch("xdg-portal-required-version")) {
  app.commandLine.appendSwitch("xdg-portal-required-version", "4");
}

// Force IPv4 for all outbound connections. YouTube signs HLS/DASH segment
// URLs against the *exact* client IP that requested the manifest (the URL
// embeds the IP in its path, e.g. `.../ip/<ipv6>/...`). When the host has
// IPv6, Chromium's "happy eyeballs" opens new sockets per fragment fetch
// and often lands on either a different IPv6 address (privacy extensions
// rotate the temporary address) or on IPv4, neither of which matches the
// IP encoded in the signed URL — and the segment server 403s every
// fragment. Pinning the network stack to IPv4 makes the egress IP stable
// across the manifest fetch and all subsequent segment fetches. Must run
// before `app.whenReady` so the network service starts in IPv4-only mode.
app.commandLine.appendSwitch("disable-ipv6");

// Local MP4/M4V/MOV clips are played through ems-media:// so the main process
// can hide non-IDR "sync samples" from Chromium's seek index (Chromium >= 134
// fails with PIPELINE_ERROR_DECODE when it seeks to one). Scheme privileges
// must be registered before `app.whenReady`. Per-launch, unguessable media IDs
// keep native paths out of URLs and limit the handler to registered resources.
registerEmsMediaSchemePrivileges(protocol, [
  { scheme: EMS_APP_SCHEME, privileges: { ...EMS_APP_SCHEME_PRIVILEGES } },
]);
let emsMediaBroadcastReady = false;
function broadcastEmsMediaEntries(entries, excludeSender = null) {
  if (!emsMediaBroadcastReady || !Array.isArray(entries) || entries.length === 0) return;
  for (const targetWindow of [win, mediaWindow, lowerThirdWindow]) {
    if (
      targetWindow
      && !targetWindow.isDestroyed()
      && !targetWindow.webContents.isDestroyed()
      && targetWindow.webContents !== excludeSender
    ) {
      try {
        targetWindow.webContents.send("ems-media-registered", entries);
      } catch {}
    }
  }
}

const emsMediaAccessToken = createEmsMediaAccessToken();
const emsMediaPathRegistry = createEmsMediaPathRegistry({
  accessToken: emsMediaAccessToken,
  prewarm: true,
  onRegister: ({ filePath, candidate, url, options }) => {
    if (options?.batch) return;
    const pairs = [[filePath, url]];
    if (candidate && candidate !== filePath) pairs.push([candidate, url]);
    const excludeSender = options?.excludeSender ?? null;
    queueMicrotask(() => broadcastEmsMediaEntries(pairs, excludeSender));
  },
});

function preRegisterEmsMediaBatch(candidates, { prewarmLimit = 0, excludeSender = null } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const pairs = [];
  let prewarmed = 0;
  for (const raw of candidates) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    const localCandidate = /^file:\/\//i.test(raw) ? localPathFromFileUrl(raw) : raw;
    if (!localCandidate || !isEmsMediaEligiblePath(localCandidate)) continue;
    const isVideo = EMS_MEDIA_VIDEO_EXTENSION_RE.test(localCandidate);
    const allowPrewarm = isVideo && prewarmed < prewarmLimit;
    const url = emsMediaPathRegistry.registerPath(localCandidate, {
      prewarm: allowPrewarm,
      batch: true,
    });
    if (!url) continue;
    if (allowPrewarm) prewarmed += 1;
    pairs.push([localCandidate, url]);
    if (raw !== localCandidate) pairs.push([raw, url]);
  }
  if (pairs.length > 0) broadcastEmsMediaEntries(pairs, excludeSender);
  return pairs;
}

let settingsReady = Promise.resolve();

/**
 * Fullscreen presentation window must not use {@link session.defaultSession}.
 * Set in {@link app.whenReady} — {@link session.fromPartition} is invalid before then.
 */
let mediaPresentationSession = null;

if (isDevMode) {
  console.log(process.versions);
}

function measurePerformance(operation, func) {
  if (isDevMode) {
    const start = performance.now();
    const result = func();
    const end = performance.now();
    console.log(`${operation} took ${(end - start).toFixed(2)} ms`);
    return result;
  } else {
    return func();
  }
}

async function measurePerformanceAsync(operation, func) {
  if (isDevMode) {
    const start = performance.now();
    const result = await func();
    const end = performance.now();
    console.log(`${operation} took ${(end - start).toFixed(2)} ms`);
    return result;
  } else {
    return func();
  }
}

const appStartTime = isDevMode ? performance.now() : null;

function getWindowBounds() {
  const { x = 0, y = 0, width = 960, height = 548 } = settings.getSync("windowBounds") || {};
  return { x, y, width, height };
}

//not ideal but this is necessary to keep compatibility with older config file
function getHelpWindowBounds() {
  return settings.getSync("windowHelpBounds");
}

function getPreferencesWindowBounds() {
  return settings.getSync("windowPreferencesBounds");
}

let mediaWindow = null;
let lowerThirdWindow = null;
let stageWindow = null;
let stageWindowPendingReconnect = false;
let audienceSessionId = randomUUID();
const audienceLayerCommands = new Map();
let liveBackgroundOnly = false;
let audienceHealth = "inactive";
let stageWindowCreatePromise = null;
let displayChangePromise = null;
let stagePreviewFrameRequest = null;
let stageSessionId = randomUUID();
const stageLayerCommands = new Map();
let stageNextPptxKey = "";
let stageNextPptxPath = "";
let stageLocalMedia = null;
let stageLocalMediaRevision = 0;
let stageCurrentPptxPath = "";
let stageLocalPlayback = null;
const STAGE_IMAGE_THUMBNAIL_CACHE_LIMIT = 200;
let stageAudienceRelaySession = null;
let stageAudiencePeerSession = null;
let stageAudienceSourceSignature = "";
let presentationPreviewFrameRequests = { media: null, "lower-third": null };
let stageHealth = "inactive";
let audienceContentKind = "none";
let lowerThirdContentKind = "none";
let mediaWindowSlipstreamGeneration = 0;
let audienceHoldMode = "none";
let audienceHoldPayload = null;
let audienceWindowOverlayOnly = false;
let suppressNextMediaClosedNotification = false;
let alertState = createAlertState();
let nurseryAlertsState = createNurseryAlertsState();
let alertTimer = null;
let backgroundState = createBackgroundState();
const outputLayerRevisions = new Map();
let mediaWindowCreatePromise = null;
let lowerThirdWindowCreatePromise = null;
const AUDIENCE_BOOTSTRAP_TIMEOUT_MS = 60000;

function additionalArgumentValue(args, prefix) {
  const match = Array.isArray(args)
    ? args.find((arg) => String(arg).startsWith(prefix))
    : null;
  return match ? String(match).slice(prefix.length) : "";
}

function waitForAudienceOutputBootstrap(targetWindow, expectedPlaybackId) {
  const targetWebContents = targetWindow.webContents;
  let settled = false;
  let pageLoaded = false;
  let readyPayload = null;
  let timer = null;
  let resolvePromise;
  let rejectPromise;

  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (targetWebContents && !targetWebContents.isDestroyed?.()) {
      targetWebContents.removeListener("did-finish-load", handleLoaded);
    }
    ipcMain.removeListener("audience-output-ready", handleReady);
    ipcMain.removeListener("audience-output-failed", handleFailure);
    if (targetWindow && !targetWindow.isDestroyed?.()) {
      targetWindow.removeListener("closed", handleClosed);
    }
  };
  const settle = (callback, value) => {
    if (settled) return;
    settled = true;
    cleanup();
    callback(value);
  };
  const payloadMatches = (event, payload) =>
    event.sender === targetWebContents &&
    (!expectedPlaybackId || payload?.playbackId === expectedPlaybackId);
  const handleReady = (event, payload) => {
    if (!payloadMatches(event, payload)) return;
    // IPC can arrive before the page's remaining resources finish loading.
    // Keep the navigation deadline and close listener until both are ready.
    readyPayload = payload || {};
    if (pageLoaded) settle(resolvePromise, readyPayload);
  };
  const handleLoaded = () => {
    pageLoaded = true;
    if (readyPayload) settle(resolvePromise, readyPayload);
    else armTimeout();
  };
  const handleFailure = (event, payload) => {
    if (!payloadMatches(event, payload)) return;
    settle(
      rejectPromise,
      new Error(payload?.message || "Audience output failed to initialize"),
    );
  };
  const handleClosed = () => {
    settle(rejectPromise, new Error("Audience output closed while it was loading"));
  };
  const armTimeout = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      settle(rejectPromise, new Error("Audience output timed out while starting"));
    }, AUDIENCE_BOOTSTRAP_TIMEOUT_MS);
  };

  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
    ipcMain.on("audience-output-ready", handleReady);
    ipcMain.on("audience-output-failed", handleFailure);
    targetWindow.on("closed", handleClosed);
    // A cold renderer can spend much of the startup budget loading the page.
    // Give media initialization its full deadline once the page has loaded.
    targetWebContents.once("did-finish-load", handleLoaded);
    armTimeout();
  });

  return {
    promise,
    cancel() {
      if (settled) return;
      settled = true;
      cleanup();
    },
  };
}
let win = null;
emsMediaBroadcastReady = true;
const mediaWatcher = new MediaWatcher({
  app,
  devRoot: derivedRoot,
  sendToRenderer(channel, payload) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  },
});
configureMediaFileHasher((filePath) => mediaWatcher.hashFile(filePath));
const mediaLibrary = new MediaLibraryRpcClient({
  app,
  devRoot: derivedRoot,
  notify(channel, payload) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  },
});
const videoPosterOptions = {
  app,
  devRoot: derivedRoot,
};

function isProjectFilePath(filePath) {
  return (
    typeof filePath === "string" &&
    /\.(emproj|zip)$/i.test(filePath)
  );
}

function firstProjectPathFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (isProjectFilePath(arg)) return arg;
  }
  return null;
}

function dispatchProjectOpenPath(filePath) {
  if (!isProjectFilePath(filePath)) return;
  pendingProjectOpens.push({ id: randomUUID(), filePath });
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("project-open-pending");
  }
}

function handleNextProjectOpen(event, completedId) {
  if (event.sender !== win?.webContents) return null;
  if (completedId && pendingProjectOpens[0]?.id === completedId) pendingProjectOpens.shift();
  return pendingProjectOpens[0] || null;
}

function saveWindowBounds(bounds) {
  settings.set("windowBounds", bounds).catch((error) => {
    console.error("Error saving window bounds:", error);
  });
}

function saveHelpWindowBounds(bounds) {
  settings.set("windowHelpBounds", bounds).catch((error) => {
    console.error("Error saving window bounds:", error);
  });
}

function savePreferencesWindowBounds() {
  if (!preferencesWindow || preferencesWindow.isDestroyed()) return;
  settings.set("windowPreferencesBounds", preferencesWindow.getBounds()).catch((error) => {
    console.error("Error saving preferences window bounds:", error);
  });
}

async function checkHelpWindowState() {
  if (!helpWindow || helpWindow.isDestroyed() || helpWindow.webContents.isDestroyed()) return;
  const bounds = helpWindow.getBounds();
  saveHelpWindowBounds(helpWindow.getNormalBounds());
  const targetScreen = screen.getDisplayMatching(bounds);

  if (helpWindow.isMaximized()) {
    helpWindow.webContents.send("window-maximized", true);
    return;
  }

  helpWindow.webContents.send("window-maximized", isWindowTiled(bounds, targetScreen.bounds));
}

async function checkWindowState() {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const bounds = win.getBounds();
  saveWindowBounds(win.getNormalBounds());
  const targetScreen = screen.getDisplayMatching(bounds);

  if (win.isMaximized()) {
    win.webContents.send("window-maximized", true);
    return;
  }

  win.webContents.send("window-maximized", isWindowTiled(bounds, targetScreen.bounds));
}

let deferredStartupWarmupScheduled = false;
let deferredStartupWarmupTimer = null;

function scheduleDeferredStartupWarmup() {
  if (deferredStartupWarmupScheduled || quitCleanupStarted) return;
  deferredStartupWarmupScheduled = true;
  deferredStartupWarmupTimer = setTimeout(() => {
    deferredStartupWarmupTimer = null;
    if (quitCleanupStarted || !win || win.isDestroyed()) return;
    warmMp4SyncWorker();
    pptxThumbnailService?.warm();
  }, 400);
  deferredStartupWarmupTimer.unref?.();
}

function lateInit() {
  if (!win || win.isDestroyed()) return;
  measurePerformance(
    "Setting window aspect ratio",
    win.setAspectRatio.bind(win, 1.778),
  );
  win.show();
  scheduleDeferredStartupWarmup();
}

let stageStartupRestoreAttempted = false;

function restoreStageOutputAtStartup() {
  // Reopen the operator's saved stage routing once per launch, after the
  // control window is ready to receive output-status updates. A saved
  // selection whose display is not currently connected is left saved but
  // not opened; the operator must reselect it explicitly.
  if (stageStartupRestoreAttempted) return;
  stageStartupRestoreAttempted = true;
  const savedStageDisplay = settings.getSync(STAGE_DISPLAY_KEY) || "";
  if (!savedStageDisplay || !resolveDisplaySelection(savedStageDisplay)) return;
  void handleCreateStageWindow(null, savedStageDisplay).catch((error) => {
    console.error("Failed to restore stage output at startup:", error);
  });
}

function handleMaximizeChange(isMaximized) {
  if (!win || win.isDestroyed()) return;
  saveWindowBounds(win.getNormalBounds());
  win.setBackgroundColor("#00000000");
  if (!win.webContents.isDestroyed()) {
    win.webContents.send("maximize-change", isMaximized);
  }
}

function handleMaximizeChangeHelpWindow(isMaximized) {
  if (!helpWindow || helpWindow.isDestroyed()) return;
  saveHelpWindowBounds(helpWindow.getNormalBounds());
  helpWindow.setBackgroundColor("#00000000");
  if (!helpWindow.webContents.isDestroyed()) {
    helpWindow.webContents.send("maximize-change", isMaximized);
  }
}

let identifyDisplayBadges = [];
let identifyDisplayTimer = null;

function clearIdentifyDisplayBadges() {
  if (identifyDisplayTimer) {
    clearTimeout(identifyDisplayTimer);
    identifyDisplayTimer = null;
  }
  for (const badge of identifyDisplayBadges) {
    if (badge && !badge.isDestroyed()) badge.destroy();
  }
  identifyDisplayBadges = [];
}

function createWindow() {
  if (!gotSingleInstanceLock) return;
  win = measurePerformance(
    "Creating BrowserWindow",
    () => new BrowserWindow({ ...mainWindowOptions, ...getWindowBounds() }),
  );
  win.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (url !== "about:blank" || frameName !== "ems-confidence-monitor") {
      return { action: "deny" };
    }
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        title: "EMS Confidence Monitor",
        width: 960,
        height: 540,
        minWidth: 480,
        minHeight: 270,
        alwaysOnTop: true,
        autoHideMenuBar: true,
        // A sandboxed child of the transparent control window is created, but
        // window.open returns null. The popout then stays an empty black
        // window because the opener never attaches the preview.
        transparent: false,
        backgroundColor: "#000000",
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
          backgroundThrottling: false,
          autoplayPolicy: "no-user-gesture-required",
        },
      },
    };
  });
  win.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
  });
  if (openDevConsole) {
    win.openDevTools();
  }

  win.webContents.on("did-finish-load", lateInit);
  win.webContents.on("did-finish-load", restoreStageOutputAtStartup);
  win.webContents.on("did-finish-load", installTimeRemainingMessagePort);
  win.on("maximize", handleMaximizeChange.bind(null, true));
  win.on("unmaximize", handleMaximizeChange.bind(null, false));
  win.on("move", checkWindowState);
  win.on("resize", checkWindowState);
  wireMainWindowCloseAutosave(win);

  win.on("closed", () => {
    // Only a confirmed close acknowledges the last committed session. The
    // before-quit cleanup flushes settings before terminating the process.
    if (allowMainWindowClose && acknowledgeAutosaveOnClose && activeAutosaveId) {
      settings.setSync("lastClosedAutosaveId", activeAutosaveId);
    }
    clearIdentifyDisplayBadges();
    win = null;
    pptxThumbnailService?.destroy();
    app.quit();
  });

  measurePerformanceAsync(
    "Loading index.prod.html",
    win.loadURL.bind(
      win,
      appPageUrl("derived/src/control-window/index.prod.html"),
    ),
  ).catch((error) => {
    if (app.isQuitting || !gotSingleInstanceLock) return;
    console.error("Failed to load main window:", error);
  });
}

function startMediaPlaybackPowerHint() {
  measurePerformance("Enabling power save blocker", () => {
    if (typeof startMediaPlaybackPowerHint.powerSaveBlockerId === "undefined") {
      startMediaPlaybackPowerHint.powerSaveBlockerId = powerSaveBlocker.start(
        "prevent-display-sleep",
      );
      console.log(
        `Power Save Blocker started: ${startMediaPlaybackPowerHint.powerSaveBlockerId}`,
      );
    } else {
      console.log(
        `Power Save Blocker is already active: ${startMediaPlaybackPowerHint.powerSaveBlockerId}`,
      );
    }
  });
}

function stopMediaPlaybackPowerHint() {
  measurePerformance("Disabling power save blocker", () => {
    if (typeof startMediaPlaybackPowerHint.powerSaveBlockerId !== "undefined") {
      powerSaveBlocker.stop(startMediaPlaybackPowerHint.powerSaveBlockerId);
      console.log(
        `Power Save Blocker stopped: ${startMediaPlaybackPowerHint.powerSaveBlockerId}`,
      );
      startMediaPlaybackPowerHint.powerSaveBlockerId = undefined;
    } else {
      console.log("No active Power Save Blocker to stop.");
    }
  });
}

// Keeps connected displays awake while any presentation output window
// (audience, lower-third, or stage) is open, independent of media playback.
// Without this, the OS blanks the stage monitor after its display-sleep
// timeout whenever nothing is actively playing.
let outputWindowPowerBlockerId;

function syncOutputWindowPowerBlocker() {
  const anyOutputWindowOpen =
    (mediaWindow && !mediaWindow.isDestroyed()) ||
    (lowerThirdWindow && !lowerThirdWindow.isDestroyed()) ||
    (stageWindow && !stageWindow.isDestroyed());
  if (anyOutputWindowOpen) {
    if (
      outputWindowPowerBlockerId === undefined ||
      !powerSaveBlocker.isStarted(outputWindowPowerBlockerId)
    ) {
      outputWindowPowerBlockerId = powerSaveBlocker.start(
        "prevent-display-sleep",
      );
    }
  } else if (outputWindowPowerBlockerId !== undefined) {
    if (powerSaveBlocker.isStarted(outputWindowPowerBlockerId)) {
      powerSaveBlocker.stop(outputWindowPowerBlockerId);
    }
    outputWindowPowerBlockerId = undefined;
  }
}

function installTimeRemainingMessagePort() {
  if (
    !win ||
    win.isDestroyed() ||
    win.webContents.isDestroyed() ||
    !mediaWindow ||
    mediaWindow.isDestroyed() ||
    mediaWindow.webContents.isDestroyed()
  ) {
    return false;
  }

  const { port1, port2 } = new MessageChannelMain();
  try {
    win.webContents.postMessage(TIME_REMAINING_PORT_CHANNEL, null, [port1]);
    mediaWindow.webContents.postMessage(TIME_REMAINING_PORT_CHANNEL, null, [
      port2,
    ]);
    return true;
  } catch (err) {
    try {
      port1.close();
    } catch {}
    try {
      port2.close();
    } catch {}
    console.error("Failed to install time remaining MessagePort:", err);
    return false;
  }
}

function getSetting(_, setting) {
  if (setting === EMBEDDED_AUTOSAVE_STATE_KEY) return undefined;
  if (typeof setting === "string" && setting.length > 0) {
    return readSettings()[setting];
  }
  return readSettings();
}

async function setSetting(_event, setting, value) {
  if (typeof setting !== "string" || !setting.trim() || setting === EMBEDDED_AUTOSAVE_STATE_KEY) {
    throw new Error("Invalid setting key");
  }
  await writeSettings({ [setting]: value });
  return value;
}

function handleCloseMediaWindow(event, id) {
  if (hasActiveAlerts() && mediaWindow && !mediaWindow.isDestroyed()) {
    void replaceContentWindowWithAlertOverlay();
    return;
  }
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    mediaWindow.close();
  }
  // Closing the projection window ends any active YouTube live HLS session;
  // clear only the presentation session so control-window previews are isolated.
  youtubeLiveSessions.set(mediaPresentationSession, false);
}

function isMediaWindowCapturable() {
  return Boolean(
    mediaWindow &&
      !mediaWindow.isDestroyed() &&
      !mediaWindow.webContents.isDestroyed(),
  );
}

function isLowerThirdWindowCapturable() {
  return Boolean(
    lowerThirdWindow &&
      !lowerThirdWindow.isDestroyed() &&
      !lowerThirdWindow.webContents.isDestroyed(),
  );
}

function isStageWindowCapturable() {
  return Boolean(stageWindow && !stageWindow.isDestroyed() && !stageWindow.webContents.isDestroyed());
}

function currentStageAudienceSource() {
  const available = Boolean(
    mediaWindow &&
      !mediaWindow.isDestroyed() &&
      !mediaWindow.webContents.isDestroyed() &&
      !mediaWindow.webContents.isCrashed() &&
      !mediaWindow.webContents.isLoadingMainFrame() &&
      (typeof audienceWindowOverlayOnly === "undefined" || !audienceWindowOverlayOnly),
  );
  const windowId = available && Number.isFinite(mediaWindow?.id) ? mediaWindow.id : 0;
  const sessionId = available ? String(audienceSessionId || "") : "";
  return {
    available,
    windowId,
    sessionId,
    sourceKey: available && windowId && sessionId ? `${windowId}:${sessionId}` : "",
    kind: available ? String(audienceContentKind || "none") : "none",
  };
}

function closeStageAudienceRelay(peerId = stageAudienceRelaySession?.peerId || "") {
  const activePeerId =
    typeof peerId === "string" && peerId
      ? peerId
      : stageAudienceRelaySession?.peerId || "";
  stageAudienceRelaySession = null;
  if (!activePeerId) return;
  const closeMessage = { type: "close", peerId: activePeerId };
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("stage-audience-relay", closeMessage);
  }
  if (stageWindow && !stageWindow.isDestroyed() && !stageWindow.webContents.isDestroyed()) {
    stageWindow.webContents.send("stage-audience-relay", closeMessage);
  }
}

function handleStageAudienceRelay(event, message = {}) {
  if (!message || typeof message !== "object") return false;
  const peerId = typeof message.peerId === "string" ? message.peerId.slice(0, 120) : "";
  if (!peerId) return false;
  const sender = event?.sender;
  const stageReady = Boolean(
    stageWindow &&
      !stageWindow.isDestroyed() &&
      !stageWindow.webContents.isDestroyed(),
  );
  const controlReady = Boolean(
    win && !win.isDestroyed() && !win.webContents.isDestroyed(),
  );
  const fromStage = stageReady && sender === stageWindow.webContents;
  const fromControl = controlReady && sender === win.webContents;
  if (!fromStage && !fromControl) return false;

  const source = currentStageAudienceSource();
  if (message.type === "request") {
    if (!fromStage || !controlReady) return false;
    if (!source.available || !source.sourceKey || message.sourceKey !== source.sourceKey) {
      return false;
    }
    stageAudienceRelaySession = { peerId, sourceKey: source.sourceKey };
    win.webContents.send("stage-audience-relay", {
      type: "request",
      peerId,
      sourceKey: source.sourceKey,
    });
    return true;
  }

  if (
    !stageAudienceRelaySession ||
    stageAudienceRelaySession.peerId !== peerId ||
    stageAudienceRelaySession.sourceKey !== source.sourceKey
  ) {
    return false;
  }

  if (message.type === "close") {
    closeStageAudienceRelay(peerId);
    return true;
  }

  if (message.type === "description") {
    const description = message.description;
    const expectedType = fromControl ? "offer" : "answer";
    if (
      !description ||
      description.type !== expectedType ||
      typeof description.sdp !== "string" ||
      !description.sdp ||
      description.sdp.length > 131072
    ) {
      return false;
    }
    const target = fromControl ? stageWindow : win;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return false;
    target.webContents.send("stage-audience-relay", {
      type: "description",
      peerId,
      sourceKey: stageAudienceRelaySession.sourceKey,
      description: { type: description.type, sdp: description.sdp },
    });
    return true;
  }

  if (message.type === "candidate") {
    const candidate = message.candidate;
    if (
      candidate !== null &&
      (!candidate ||
        typeof candidate !== "object" ||
        typeof candidate.candidate !== "string" ||
        candidate.candidate.length > 4096)
    ) {
      return false;
    }
    const target = fromControl ? stageWindow : win;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return false;
    target.webContents.send("stage-audience-relay", {
      type: "candidate",
      peerId,
      sourceKey: stageAudienceRelaySession.sourceKey,
      candidate: candidate
        ? {
            candidate: candidate.candidate,
            sdpMid: typeof candidate.sdpMid === "string" ? candidate.sdpMid.slice(0, 64) : null,
            sdpMLineIndex: Number.isInteger(candidate.sdpMLineIndex)
              ? candidate.sdpMLineIndex
              : null,
            usernameFragment:
              typeof candidate.usernameFragment === "string"
                ? candidate.usernameFragment.slice(0, 128)
                : null,
          }
        : null,
    });
    return true;
  }

  return false;
}

function closeStageAudiencePeer(peerId = stageAudiencePeerSession?.peerId || "") {
  const activePeerId =
    typeof peerId === "string" && peerId
      ? peerId
      : stageAudiencePeerSession?.peerId || "";
  stageAudiencePeerSession = null;
  if (!activePeerId) return;
  const closeMessage = { type: "close", peerId: activePeerId };
  if (mediaWindow && !mediaWindow.isDestroyed() && !mediaWindow.webContents.isDestroyed()) {
    mediaWindow.webContents.send("stage-audience-peer", closeMessage);
  }
  if (stageWindow && !stageWindow.isDestroyed() && !stageWindow.webContents.isDestroyed()) {
    stageWindow.webContents.send("stage-audience-peer", closeMessage);
  }
}

function handleStageAudiencePeer(event, message = {}) {
  if (!message || typeof message !== "object") return false;
  const peerId = typeof message.peerId === "string" ? message.peerId.slice(0, 120) : "";
  if (!peerId) return false;
  const sender = event?.sender;
  const stageReady = Boolean(
    stageWindow &&
      !stageWindow.isDestroyed() &&
      !stageWindow.webContents.isDestroyed(),
  );
  const audienceReady = Boolean(
    mediaWindow &&
      !mediaWindow.isDestroyed() &&
      !mediaWindow.webContents.isDestroyed(),
  );
  const fromStage = stageReady && sender === stageWindow.webContents;
  const fromAudience = audienceReady && sender === mediaWindow.webContents;
  if (!fromStage && !fromAudience) return false;

  const source = currentStageAudienceSource();
  if (message.type === "request") {
    if (!fromStage || !audienceReady) return false;
    if (!source.available || !source.sourceKey || message.sourceKey !== source.sourceKey) {
      return false;
    }
    stageAudiencePeerSession = { peerId, sourceKey: source.sourceKey };
    mediaWindow.webContents.send("stage-audience-peer", {
      type: "request",
      peerId,
      sourceKey: source.sourceKey,
    });
    return true;
  }

  if (
    !stageAudiencePeerSession ||
    stageAudiencePeerSession.peerId !== peerId ||
    stageAudiencePeerSession.sourceKey !== source.sourceKey
  ) {
    return false;
  }

  if (message.type === "close") {
    closeStageAudiencePeer(peerId);
    return true;
  }

  if (message.type === "description") {
    const description = message.description;
    const expectedType = fromAudience ? "offer" : "answer";
    if (
      !description ||
      description.type !== expectedType ||
      typeof description.sdp !== "string" ||
      !description.sdp ||
      description.sdp.length > 131072
    ) {
      return false;
    }
    const target = fromAudience ? stageWindow : mediaWindow;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return false;
    target.webContents.send("stage-audience-peer", {
      type: "description",
      peerId,
      sourceKey: stageAudiencePeerSession.sourceKey,
      description: { type: description.type, sdp: description.sdp },
    });
    return true;
  }

  if (message.type === "candidate") {
    const candidate = message.candidate;
    if (
      candidate !== null &&
      (!candidate ||
        typeof candidate !== "object" ||
        typeof candidate.candidate !== "string" ||
        candidate.candidate.length > 4096)
    ) {
      return false;
    }
    const target = fromAudience ? stageWindow : mediaWindow;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return false;
    target.webContents.send("stage-audience-peer", {
      type: "candidate",
      peerId,
      sourceKey: stageAudiencePeerSession.sourceKey,
      candidate: candidate
        ? {
            candidate: candidate.candidate,
            sdpMid: typeof candidate.sdpMid === "string" ? candidate.sdpMid.slice(0, 64) : null,
            sdpMLineIndex: Number.isInteger(candidate.sdpMLineIndex)
              ? candidate.sdpMLineIndex
              : null,
            usernameFragment:
              typeof candidate.usernameFragment === "string"
                ? candidate.usernameFragment.slice(0, 128)
                : null,
          }
        : null,
    });
    return true;
  }

  return false;
}

function handleAudienceSelfDisplayMediaRequest(request, callback) {
  if (
    !nativeConfidenceCaptureEnabled ||
    !request?.videoRequested ||
    request.audioRequested ||
    !mediaWindow ||
    mediaWindow.isDestroyed() ||
    mediaWindow.webContents.isDestroyed() ||
    request.frame !== mediaWindow.webContents.mainFrame
  ) {
    callback(null);
    return;
  }

  let video = null;
  try {
    const id = mediaWindow.getMediaSourceId();
    if (typeof id === "string" && /^window:[1-9]\d*:\d+$/.test(id)) {
      video = { id, name: mediaWindow.getTitle() || "EMS Media System" };
    }
  } catch {
    // Refuse capture if the native window source is unavailable.
  }
  callback(video ? { video } : null);
}

function handlePresentationPreviewSource(event, target = "media") {
  assertControlSender(event);
  if (target !== "media" && target !== "lower-third") {
    return { mode: "unavailable" };
  }
  const targetWindow = target === "lower-third" ? lowerThirdWindow : mediaWindow;
  const capturable =
    target === "lower-third" ? isLowerThirdWindowCapturable() : isMediaWindowCapturable();
  if (
    !capturable ||
    !targetWindow ||
    targetWindow.isDestroyed() ||
    targetWindow.webContents.isDestroyed() ||
    targetWindow.webContents.isCrashed()
  ) {
    return { mode: "unavailable" };
  }
  const sessionId =
    target === "lower-third"
      ? `lower-third-${targetWindow.id}`
      : `${targetWindow.id}:${audienceSessionId}`;
  return {
    mode: nativeConfidenceCaptureEnabled ? "native" : "snapshot",
    sessionId,
  };
}

async function handlePresentationPreviewFrame(event, input = {}) {
  assertControlSender(event);
  const target =
    input?.target === "lower-third"
      ? "lower-third"
      : input?.target === "media"
        ? "media"
        : "";
  if (!target) return null;
  const targetWindow = target === "lower-third" ? lowerThirdWindow : mediaWindow;
  const expectedSessionId =
    targetWindow && !targetWindow.isDestroyed()
      ? target === "lower-third"
        ? `lower-third-${targetWindow.id}`
        : `${targetWindow.id}:${audienceSessionId}`
      : "";
  const isCurrent = () =>
    Boolean(
      targetWindow &&
        (target === "lower-third" ? lowerThirdWindow : mediaWindow) === targetWindow &&
        expectedSessionId &&
        input?.sessionId === expectedSessionId &&
        !targetWindow.isDestroyed() &&
        !targetWindow.webContents.isDestroyed() &&
        !targetWindow.webContents.isCrashed() &&
        !targetWindow.webContents.isLoadingMainFrame(),
    );
  if (!isCurrent() || presentationPreviewFrameRequests[target]) return null;
  const request = (async () => {
    try {
      const image = await targetWindow.webContents.capturePage(undefined, {
        stayHidden: true,
        stayAwake: true,
      });
      if (!isCurrent() || image.isEmpty()) return null;
      const size = image.getSize();
      if (!(size.width > 0 && size.height > 0)) return null;
      const scale = Math.min(1, 640 / size.width, 360 / size.height);
      const width = Math.max(1, Math.round(size.width * scale));
      const height = Math.max(1, Math.round(size.height * scale));
      const thumbnail = image.resize({ width, height, quality: "good" });
      return { sessionId: expectedSessionId, width, height, bytes: thumbnail.toJPEG(65) };
    } catch {
      return null;
    }
  })();
  presentationPreviewFrameRequests[target] = request;
  try {
    return await request;
  } finally {
    if (presentationPreviewFrameRequests[target] === request) {
      presentationPreviewFrameRequests[target] = null;
    }
  }
}

function publishStageAudienceSource(force = false) {
  const source = currentStageAudienceSource();
  if (stageLocalMedia && (!source.available || stageLocalMedia.audienceSessionId !== audienceSessionId)) {
    stageLocalMedia = null;
    stageLocalPlayback = null;
    stageCurrentPptxPath = "";
    stageLocalMediaRevision += 1;
    sendStageLocalMedia();
  }
  if (
    stageAudienceRelaySession &&
    (!source.available || stageAudienceRelaySession.sourceKey !== source.sourceKey)
  ) {
    closeStageAudienceRelay();
  }
  if (
    typeof stageAudiencePeerSession !== "undefined" &&
    stageAudiencePeerSession &&
    (!source.available || stageAudiencePeerSession.sourceKey !== source.sourceKey) &&
    typeof closeStageAudiencePeer === "function"
  ) {
    closeStageAudiencePeer();
  }
  const signature = `${source.available ? 1 : 0}:${source.sourceKey}:${source.kind}`;
  if (!force && signature === stageAudienceSourceSignature) return source;
  stageAudienceSourceSignature = signature;
  if (stageWindow && !stageWindow.isDestroyed() && !stageWindow.webContents.isDestroyed()) {
    stageWindow.webContents.send("stage-audience-source", source);
  }
  return source;
}

function currentStageLocalMedia() {
  return { revision: stageLocalMediaRevision, media: stageLocalMedia, playback: stageLocalPlayback };
}

function sendStageLocalMedia() {
  if (stageWindow && !stageWindow.isDestroyed() && !stageWindow.webContents.isDestroyed()) {
    stageWindow.webContents.send("stage-local-media", currentStageLocalMedia());
  }
}

function handleStageLocalMedia(event, descriptor) {
  if (!mediaWindow || mediaWindow.isDestroyed() || event.sender !== mediaWindow.webContents ||
      descriptor?.audienceSessionId !== audienceSessionId) return;
  const { media, pptxPath } = sanitizeStageLocalMedia(descriptor, resolveStageMediaLocalPath);
  stageLocalMedia = media;
  stageCurrentPptxPath = pptxPath;
  stageLocalPlayback = null;
  stageLocalMediaRevision += 1;
  sendStageLocalMedia();
}

let displayMediaCaptureTarget = "media";

function handleMediaWindowCaptureAvailable(_event, target = "media") {
  if (target === "lower-third") return isLowerThirdWindowCapturable();
  if (target === "stage") return isStageWindowCapturable();
  return isMediaWindowCapturable();
}

function handleMediaWindowDisplayMediaRequest(request, callback) {
  const targetWindow = displayMediaCaptureTarget === "lower-third"
    ? lowerThirdWindow
    : displayMediaCaptureTarget === "stage"
      ? null
      : mediaWindow;
  displayMediaCaptureTarget = "media";
  if (!nativeConfidenceCaptureEnabled || !request.videoRequested || !targetWindow || targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) {
    callback(null);
    return;
  }

  // Native WINDOW capture avoids the WebFrameMain/tab pipeline implicated in
  // Electron 40 SIGILL, also reproduced with audience-only confidence capture.
  // Stage uses session-bound stage-preview-source instead of this target slot.
  let video = null;
  try {
    const id = targetWindow.getMediaSourceId();
    if (typeof id === "string" && /^window:[1-9]\d*:\d+$/.test(id)) {
      video = { id, name: targetWindow.getTitle() };
    }
  } catch {
    // A lost/unsupported window source must never capture a different window.
  }
  callback(video ? { video } : null);
}

function handleSetDisplayMediaCaptureTarget(_event, target) {
  displayMediaCaptureTarget = target === "lower-third" || target === "stage" ? target : "media";
  return target !== "stage";
}

async function handleStagePreviewSource(event, input = {}) {
  assertControlSender(event);
  const target = stageWindow;
  const sessionId = stageSessionId;
  if (!nativeStageConfidenceCaptureEnabled) return null;
  try {
    const isCurrent = () => Boolean(target && target === stageWindow && sessionId === stageSessionId &&
      input?.sessionId === sessionId && sessionId && stageHealth === "ok" &&
      !target.isDestroyed() && !target.webContents.isDestroyed() && !target.webContents.isCrashed());
    if (!isCurrent()) return null;
    if (target.webContents.isLoadingMainFrame()) {
      // stage-output-ready can arrive while the document is still loading.
      // Wait for the real completion event rather than permanently selecting
      // snapshots for a healthy stage that is only milliseconds from ready.
      const contents = target.webContents;
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          contents.removeListener("did-stop-loading", finish);
          contents.removeListener("destroyed", finish);
          resolve();
        };
        const timer = setTimeout(finish, 2000);
        contents.once("did-stop-loading", finish);
        contents.once("destroyed", finish);
        if (!isCurrent() || !contents.isLoadingMainFrame()) finish();
      });
    }
    if (!isCurrent() || target.webContents.isLoadingMainFrame()) return null;
    // Unlike WebFrameMain this selects the native window-capture backend.
    // Never enumerate desktop sources or fall back to a screen/portal source.
    const sourceId = target.getMediaSourceId();
    if (typeof sourceId !== "string" || !/^window:[1-9]\d*:\d+$/.test(sourceId) || !isCurrent()) return null;
    return { sessionId, sourceId };
  } catch {
    // An unsupported backend or closing window uses the snapshot fallback.
    return null;
  }
}

async function handleStagePreviewFrame(event, input = {}) {
  assertControlSender(event);
  const target = stageWindow;
  const sessionId = stageSessionId;
  const isCurrent = () => Boolean(
    target && stageWindow === target && stageSessionId === sessionId &&
    input?.sessionId === sessionId && stageHealth === "ok" &&
    !target.isDestroyed() && !target.webContents.isDestroyed() &&
    !target.webContents.isCrashed() && !target.webContents.isLoadingMainFrame(),
  );
  // Bound native work across all callers and replacement windows. A preview
  // retries later instead of building a queue of expensive full-window frames.
  if (!isCurrent() || stagePreviewFrameRequest) return null;
  const request = (async () => {
    try {
      const image = await target.webContents.capturePage(undefined, {
        stayHidden: true,
        stayAwake: true,
      });
      if (!isCurrent() || image.isEmpty()) return null;
      const size = image.getSize();
      if (!(size.width > 0 && size.height > 0)) return null;
      const scale = Math.min(1, 640 / size.width, 360 / size.height);
      const width = Math.max(1, Math.round(size.width * scale));
      const height = Math.max(1, Math.round(size.height * scale));
      const thumbnail = image.resize({ width, height, quality: "good" });
      return { sessionId, width, height, bytes: thumbnail.toJPEG(65) };
    } catch {
      // Window closure/reload can abort capturePage; never propagate a preview
      // failure into presentation playback or stage window creation.
      return null;
    }
  })();
  stagePreviewFrameRequest = request;
  try {
    return await request;
  } finally {
    if (stagePreviewFrameRequest === request) stagePreviewFrameRequest = null;
  }
}

async function handleCloseMediaWindowNow() {
  if (!mediaWindow || mediaWindow.isDestroyed()) {
    youtubeLiveSessions.set(mediaPresentationSession, false);
    return false;
  }

  if (hasActiveAlerts()) {
    return replaceContentWindowWithAlertOverlay();
  }

  const windowToClose = mediaWindow;
  const mediaClosed = new Promise((resolve) => {
    windowToClose.once("closed", () => resolve(true));
  });
  windowToClose.close();
  youtubeLiveSessions.set(mediaPresentationSession, false);
  return mediaClosed;
}

async function handleDiscardMediaWindowNow() {
  if (!mediaWindow || mediaWindow.isDestroyed()) {
    youtubeLiveSessions.set(mediaPresentationSession, false);
    return false;
  }

  // A renderer can finish bootstrapping successfully and still fail to receive
  // its first text payload (for example, a font load or Scripture lookup can
  // fail). That window was never a committed presentation, so closing it must
  // not look like a natural media end and advance or stop the schedule.
  if (hasActiveAlerts()) {
    const contentWindow = mediaWindow;
    audienceContentKind = "none";
    youtubeResolutionRequests.invalidate(contentWindow.webContents);
    youtubeLiveSessions.set(mediaPresentationSession, false);
    audienceWindowOverlayOnly = true;
    if (!contentWindow.webContents.isDestroyed()) {
      contentWindow.webContents.send("audience-enter-alert-only");
    }
    setAudienceWindowTransparent(true);
    publishOutputStatus();
    return true;
  }

  const windowToClose = mediaWindow;
  suppressNextMediaClosedNotification = true;
  const mediaClosed = new Promise((resolve) => {
    windowToClose.once("closed", () => resolve(true));
  });
  windowToClose.close();
  youtubeLiveSessions.set(mediaPresentationSession, false);
  return mediaClosed;
}

async function handleCloseLowerThirdWindowNow(_event, options = {}) {
  if (!lowerThirdWindow || lowerThirdWindow.isDestroyed()) {
    return false;
  }
  const expectedWindowId = Number(options?.expectedWindowId);
  if (
    Number.isInteger(expectedWindowId) &&
    expectedWindowId > 0 &&
    lowerThirdWindow.id !== expectedWindowId
  ) {
    return false;
  }
  const windowToClose = lowerThirdWindow;
  const closed = new Promise((resolve) => {
    windowToClose.once("closed", () => resolve(true));
  });
  windowToClose.close();
  return closed;
}

function localMediaStateUpdate(event, id, state) {
  switch (state) {
    case "play":
      startMediaPlaybackPowerHint();
      break;
    case "stop":
      stopMediaPlaybackPowerHint();
      youtubeResolutionRequests.invalidate(event?.sender);
      youtubeLiveSessions.set(event?.sender?.session, false);
      break;
  }
}

function displayValueForDisplay(display, index) {
  return Number.isInteger(display?.id) && display.id >= 0
    ? `display:${display.id}`
    : `index:${index}`;
}

function displayIndexForSelection(selection, displays = screen.getAllDisplays()) {
  if (selection === null || selection === undefined || selection === "") return null;

  if (Number.isInteger(selection)) {
    return selection >= 0 && displays[selection] ? selection : null;
  }

  if (typeof selection !== "string") return null;
  const value = selection.trim();
  if (!value) return null;

  const displayIdMatch = value.match(/^display:(-?\d+)$/);
  if (displayIdMatch) {
    const displayId = Number.parseInt(displayIdMatch[1], 10);
    const index = displays.findIndex((display) => display.id === displayId);
    return index >= 0 ? index : null;
  }

  const displayIndexMatch = value.match(/^index:(\d+)$/);
  if (displayIndexMatch) {
    const index = Number.parseInt(displayIndexMatch[1], 10);
    return displays[index] ? index : null;
  }

  if (/^\d+$/.test(value)) {
    const legacyIndex = Number.parseInt(value, 10);
    return displays[legacyIndex] ? legacyIndex : null;
  }

  return null;
}

function resolveDisplaySelection(selection) {
  const displays = screen.getAllDisplays();
  const index = displayIndexForSelection(selection, displays);
  if (index === null) return null;
  const display = displays[index];
  if (!display) return null;
  return {
    display,
    value: displayValueForDisplay(display, index),
  };
}

function defaultDisplayValueForSavedSelection(selection, displays) {
  const index = displayIndexForSelection(selection, displays);
  return index === null ? "" : displayValueForDisplay(displays[index], index);
}

function fullscreenWindowBoundsForDisplay(display) {
  return {
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
  };
}

// Temporary audience DevTools. Uncomment this block and the call in
// applyMediaWindowPresentationMode, plus the devTools override below.
/*
const audienceDevToolsWindows = new WeakMap();
const AUDIENCE_DEVTOOLS_CURSOR_CSS = "html, body, body * { cursor: default !important; }";

function audienceDevToolsHostBounds(targetWindow) {
  const audienceDisplay = screen.getDisplayMatching(targetWindow.getBounds());
  const controlDisplay = win && !win.isDestroyed()
    ? screen.getDisplayMatching(win.getBounds())
    : null;
  const hostDisplay = controlDisplay && controlDisplay.id !== audienceDisplay.id
    ? controlDisplay
    : screen.getAllDisplays().find((display) => display.id !== audienceDisplay.id) || controlDisplay || audienceDisplay;
  const area = hostDisplay.workArea;
  return {
    x: area.x + 40,
    y: area.y + 40,
    width: Math.min(1280, Math.max(720, area.width - 80)),
    height: Math.min(900, Math.max(520, area.height - 80)),
  };
}

function showAudienceCursor(contents) {
  if (!contents || contents.isDestroyed()) return;
  contents.insertCSS(AUDIENCE_DEVTOOLS_CURSOR_CSS).catch(() => {});
  contents.executeJavaScript(`(() => {
    let style = document.getElementById("ems-dev-cursor");
    if (!style) {
      style = document.createElement("style");
      style.id = "ems-dev-cursor";
      document.documentElement.appendChild(style);
    }
    style.textContent = ${JSON.stringify(AUDIENCE_DEVTOOLS_CURSOR_CSS)};
  })()`).catch(() => {});
}

function focusAudienceDevTools(devWindow) {
  if (!devWindow || devWindow.isDestroyed()) return;
  devWindow.show();
  devWindow.setAlwaysOnTop(true);
  devWindow.moveTop();
  devWindow.focus();
}

function enableAudienceDevTools(targetWindow) {
  if (!isDevMode || !targetWindow || targetWindow.isDestroyed()) return;
  targetWindow.setIgnoreMouseEvents(false);
  const contents = targetWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  showAudienceCursor(contents);

  let devWindow = audienceDevToolsWindows.get(targetWindow);
  if (!devWindow || devWindow.isDestroyed()) {
    // Electron's own detached DevTools window stays hidden behind this
    // fullscreen always-on-top output. Host DevTools in a window we show.
    devWindow = new BrowserWindow({
      ...audienceDevToolsHostBounds(targetWindow),
      title: "Audience DevTools",
      show: true,
      autoHideMenuBar: true,
      backgroundColor: "#1e1e1e",
      alwaysOnTop: true,
    });
    audienceDevToolsWindows.set(targetWindow, devWindow);
    targetWindow.once("closed", () => {
      if (!devWindow.isDestroyed()) devWindow.destroy();
    });
    contents.on("did-finish-load", () => showAudienceCursor(contents));
    try {
      contents.setDevToolsWebContents(devWindow.webContents);
      contents.openDevTools({ mode: "detach", activate: true, title: "Audience DevTools" });
      console.log("[audience] DevTools window shown", devWindow.getBounds());
    } catch (error) {
      console.error("[audience] DevTools window failed", error);
      if (!devWindow.isDestroyed()) devWindow.destroy();
      audienceDevToolsWindows.delete(targetWindow);
      if (!contents.isDevToolsOpened()) {
        contents.openDevTools({ mode: "undocked", activate: true, title: "Audience DevTools" });
      }
      return;
    }
  }
  focusAudienceDevTools(devWindow);
  setTimeout(() => focusAudienceDevTools(devWindow), 400);
}
*/

function openSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      void shell.openExternal(parsed.toString());
    }
  } catch {}
}

function applyMediaWindowPresentationMode(targetWindow) {
  // Keep an opaque native surface behind renderer transitions so Windows never
  // composites the desktop through a fading or not-yet-painted media frame.
  targetWindow.setBackgroundColor(audienceWindowOverlayOnly ? "#00000000" : MEDIA_WINDOW_BACKGROUND_COLOR);
  targetWindow.setFullScreen(true);
  targetWindow.setAlwaysOnTop(true, "screen-saver");
  targetWindow.setIgnoreMouseEvents(false);
  // enableAudienceDevTools(targetWindow);
}

function hasActiveAlerts() {
  return Boolean(alertState.live?.routes.audience || alertState.queue.some(item => item.routes.audience) || nurseryAlertsState.alerts.length);
}

function setAudienceWindowTransparent(transparent) {
  if (!mediaWindow || mediaWindow.isDestroyed()) return;
  mediaWindow.setBackgroundColor(transparent ? "#00000000" : MEDIA_WINDOW_BACKGROUND_COLOR);
  sendOutputLayer("audience", "base", { transparent: transparent === true });
}

async function ensureAlertOverlayWindow() {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    if (audienceContentKind === "none") setAudienceWindowTransparent(true);
    return true;
  }
  const selection = settings.getSync("lastDisplayIndex") || "";
  if (!resolveDisplaySelection(selection)) {
    throw new Error("Choose an Audience Output display in Settings before showing an alert");
  }
  const id = await handleCreateMediaWindow(null, {
    transparent: true,
    backgroundColor: "#00000000",
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: path.join(derivedSrcDir, "media-window", "media_preload.min.js"),
      additionalArguments: ["__alertOverlayOnly=true", String(Date.now() / 1000)],
    },
  }, selection);
  if (id && audienceWindowOverlayOnly === true) {
    audienceContentKind = "none";
    setAudienceWindowTransparent(true);
  }
  return Boolean(id);
}

async function replaceContentWindowWithAlertOverlay() {
  if (!mediaWindow || mediaWindow.isDestroyed()) return ensureAlertOverlayWindow();
  if (audienceWindowOverlayOnly) {
    setAudienceWindowTransparent(true);
    return true;
  }
  const contentWindow = mediaWindow;
  const closedId = contentWindow.id;
  audienceContentKind = "none";
  youtubeResolutionRequests.invalidate(contentWindow.webContents);
  youtubeLiveSessions.set(mediaPresentationSession, false);
  audienceWindowOverlayOnly = true;
  if (!contentWindow.webContents.isDestroyed()) {
    contentWindow.webContents.send("audience-enter-alert-only");
  }
  setAudienceWindowTransparent(true);
  if (win && !win.isDestroyed()) win.webContents.send("media-window-closed", closedId);
  publishOutputStatus();
  return true;
}

function closeUnusedAlertOverlayWindow() {
  if (audienceContentKind !== "none" || hasActiveAlerts() || backgroundState.current) return;
  if (mediaWindow && !mediaWindow.isDestroyed()) mediaWindow.close();
}

function boundsPayload(bounds) {
  if (!bounds) return null;
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  };
}

function handleGetMediaWindowBounds() {
  if (!mediaWindow || mediaWindow.isDestroyed()) return null;
  return boundsPayload(mediaWindow.getContentBounds?.() || mediaWindow.getBounds());
}

const execFileAsync = promisify(execFile);

async function configureAudiencePeek(audienceWindow) {
  if (process.platform !== "win32" || audienceWindow.isDestroyed()) return;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  audienceWindow.once("closed", cancel);
  try {
    const handle = audienceWindow.getNativeWindowHandle();
    let hwnd;
    if (handle.length === 8) hwnd = handle.readBigUInt64LE();
    else if (handle.length === 4) hwnd = BigInt(handle.readUInt32LE());
    else throw new Error("Unexpected HWND size");
    if (!hwnd) throw new Error("Invalid audience HWND");

    const resourcesRoot = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "derived");
    const helper = path.join(resourcesRoot, "bin", "AeroPeekHelper.exe");
    const { stdout } = await execFileAsync(helper, [hwnd.toString(), String(process.pid), "1"], {
      shell: false, windowsHide: true, timeout: 2000, maxBuffer: 4096, signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    const result = JSON.parse(stdout);
    for (const key of ["excludedHresult", "disallowedHresult"]) {
      const hr = result[key];
      if (!Number.isInteger(hr)) throw new Error("Invalid Aero Peek helper response");
      if (hr < 0) console.warn(`Audience Aero Peek ${key}: 0x${(hr >>> 0).toString(16).padStart(8, "0")}`);
    }
  } catch (error) {
    if (!controller.signal.aborted) console.warn("Audience Aero Peek configuration failed", error.message);
  } finally {
    audienceWindow.removeListener("closed", cancel);
  }
}

async function handleCreateMediaWindow(event, windowOptions, displayIndex) {
  const create = async () => {
    const targetSelection = resolveDisplaySelection(displayIndex);
    if (!targetSelection) return null;
    const requestedOverlayOnly = windowOptions?.webPreferences?.additionalArguments?.includes("__alertOverlayOnly=true") === true;
    if (mediaWindow && !mediaWindow.isDestroyed()) {
      if (!requestedOverlayOnly) {
        // create-media-window is the fresh-window activation path. Reusing an
        // existing content renderer here would acknowledge arguments it never
        // received (cue, loop, volume and playback identity). In-place changes
        // belong exclusively to slipstream-media-window; recover stale control
        // state by replacing the window and honoring the complete argument set.
        const previousWindow = mediaWindow;
        suppressNextMediaClosedNotification = true;
        await new Promise((resolve) => {
          previousWindow.once("closed", resolve);
          previousWindow.close();
        });
      } else {
        mediaWindow.setBounds(fullscreenWindowBoundsForDisplay(targetSelection.display));
        applyMediaWindowPresentationMode(mediaWindow);
        installTimeRemainingMessagePort();
        publishOutputStatus();
        return mediaWindow.id;
      }
    }

    const { webPreferences: incomingPrefs = {}, pptxTriggers, ...restWindowOptions } = windowOptions || {};

    audienceSessionId = randomUUID();
    audienceLayerCommands.clear();
    outputLayerRevisions.delete("audience:alert");
    outputLayerRevisions.delete("audience:media");
    const incomingAdditionalArgs = Array.isArray(incomingPrefs.additionalArguments)
      ? incomingPrefs.additionalArguments
      : [];
    const startupMediaEntries = [];
    if (
      typeof isEmsMediaEligiblePath === "function"
      && typeof emsMediaPathRegistry !== "undefined"
    ) {
      for (const arg of incomingAdditionalArgs) {
        if (typeof arg !== "string" || arg.length === 0 || arg.startsWith("-")) continue;
        let candidateArg = arg;
        if (arg.startsWith("__mediafile-ems=") || arg.startsWith("__mediafilename=")) {
          try {
            candidateArg = decodeURIComponent(arg.slice(arg.indexOf("=") + 1));
          } catch {
            continue;
          }
        } else if (arg.startsWith("__")) {
          continue;
        }
        const localCandidate = /^file:\/\//i.test(candidateArg) && typeof localPathFromFileUrl === "function"
          ? localPathFromFileUrl(candidateArg)
          : candidateArg;
        if (!localCandidate || !isEmsMediaEligiblePath(localCandidate)) continue;
        const registeredUrl = emsMediaPathRegistry.registerPath(localCandidate);
        if (registeredUrl) {
          startupMediaEntries.push([localCandidate, registeredUrl]);
          if (candidateArg !== localCandidate) startupMediaEntries.push([candidateArg, registeredUrl]);
        }
      }
    }
    const bgColor = typeof MEDIA_WINDOW_BACKGROUND_COLOR === "string"
      ? MEDIA_WINDOW_BACKGROUND_COLOR
      : "#000000";
    const finalWindowOptions = {
      ...restWindowOptions,
      backgroundColor: requestedOverlayOnly ? "#00000000" : bgColor,
      transparent: true,
      fullscreen: true,
      frame: false,
      icon: `${derivedSrcDir}/icon.png`,
      ...fullscreenWindowBoundsForDisplay(targetSelection.display),
      webPreferences: {
        ...incomingPrefs,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        v8CacheOptions: "bypassHeatCheck",
        backgroundThrottling: false,
        // devTools: isDevMode ? true : incomingPrefs.devTools,
        // Electron 45's sandbox preload reader rejects otherwise valid paths
        // containing `..`. Own this path in main rather than accepting a
        // renderer-built control-window/../media-window path over IPC.
        preload: path.join(derivedSrcDir, "media-window", "media_preload.min.js"),
        session: mediaPresentationSession,
        additionalArguments: [
          ...incomingAdditionalArgs,
          ...(startupMediaEntries.length > 0 ? [`__ems-media-map=${JSON.stringify(startupMediaEntries)}`] : []),
          `__audience-session=${audienceSessionId}`,
        ],
      },
    };

    const createdMediaWindow = new BrowserWindow(finalWindowOptions);
    createdMediaWindow.webContents?.on?.("will-navigate", (navEvent) => {
      navEvent.preventDefault();
    });
    createdMediaWindow.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    if (typeof emsMediaPathRegistry !== "undefined") {
      createdMediaWindow.webContents?.once?.("did-finish-load", () => {
        if (createdMediaWindow.isDestroyed() || createdMediaWindow.webContents?.isDestroyed?.()) return;
        const recentEntries = emsMediaPathRegistry.recentEntries(256);
        if (recentEntries.length > 0) {
          try {
            createdMediaWindow.webContents.send("ems-media-registered", recentEntries);
          } catch {}
        }
      });
    }
    void configureAudiencePeek(createdMediaWindow);
    if (pptxTriggers?.length) {
      createdMediaWindow.webContents.ipc.handle("pptx-opening-triggers", () => pptxTriggers);
    }
    const windowId = createdMediaWindow.id;
    const createdAsOverlayOnly = requestedOverlayOnly;
    let creationComplete = false;
    mediaWindow = createdMediaWindow;
    audienceWindowOverlayOnly = createdAsOverlayOnly;
    audienceHealth = "starting";
    const releaseMediaWindow = () => {
      const wasActiveMediaWindow = mediaWindow === createdMediaWindow;
      if (wasActiveMediaWindow) {
        mediaWindow = null;
        audienceHealth = "inactive";
        audienceContentKind = "none";
        stopMediaPlaybackPowerHint();
        if (creationComplete && !createdAsOverlayOnly && !audienceWindowOverlayOnly && !suppressNextMediaClosedNotification && win && !win.isDestroyed()) {
          win.webContents.send("media-window-closed", windowId);
        }
        suppressNextMediaClosedNotification = false;
        audienceWindowOverlayOnly = false;
        publishOutputStatus();
      }
    };
    createdMediaWindow.once("closed", releaseMediaWindow);
    const expectedPlaybackId = additionalArgumentValue(
      finalWindowOptions.webPreferences.additionalArguments,
      "__audience-playback=",
    );
    const bootstrap = waitForAudienceOutputBootstrap(
      createdMediaWindow,
      expectedPlaybackId,
    );
    try {
      applyMediaWindowPresentationMode(createdMediaWindow);
      // A renderer failure or startup deadline must also interrupt a pending
      // navigation, otherwise it blocks every queued replacement.
      const bootstrapResult = Promise.all([
        createdMediaWindow.loadURL(appPageUrl("derived/src/media-window/media.prod.html")),
        bootstrap.promise,
      ]);
      await bootstrapResult;
      if (createdMediaWindow.isDestroyed() || mediaWindow !== createdMediaWindow) {
        throw new Error("Audience output closed while it was loading");
      }
      creationComplete = true;
      installTimeRemainingMessagePort();
    } catch (error) {
      bootstrap.cancel();
      if (!createdMediaWindow.isDestroyed()) createdMediaWindow.destroy();
      releaseMediaWindow();
      throw error;
    }

    // Store a stable display selector; older numeric settings still load as indexes.
    settings.set("lastDisplayIndex", targetSelection.value).catch((error) => {
      console.error("Error saving display preference:", error);
    });

    publishOutputStatus();

    return windowId;
  };
  // Claim the entire replacement, including the asynchronous close, before it starts.
  const creation = Promise.resolve(mediaWindowCreatePromise).catch(() => {}).then(
    () => measurePerformance("Creating media window", create),
  );
  mediaWindowCreatePromise = creation;
  try {
    return await creation;
  } finally {
    if (mediaWindowCreatePromise === creation) mediaWindowCreatePromise = null;
  }
}

async function handleCreateLowerThirdWindow(event, windowOptions, displayIndex) {
  const targetSelection = resolveDisplaySelection(displayIndex);
  if (!targetSelection) return null;
  const { webPreferences: incomingPrefs = {}, ...restWindowOptions } =
    windowOptions || {};
  const backgroundColor =
    typeof restWindowOptions.backgroundColor === "string"
      ? restWindowOptions.backgroundColor
      : "#00ff00";
  const configureOpenWindow = () => {
    if (!lowerThirdWindow || lowerThirdWindow.isDestroyed()) return null;
    lowerThirdWindow.setBounds(fullscreenWindowBoundsForDisplay(targetSelection.display));
    lowerThirdWindow.setFullScreen(true);
    lowerThirdWindow.setBackgroundColor(backgroundColor);
    publishOutputStatus();
    return lowerThirdWindow.id;
  };

  const create = async () => {
    const existingWindowId = configureOpenWindow();
    if (existingWindowId) return existingWindowId;

    return measurePerformance("Creating lower third window", async () => {
      const createdLowerThirdWindow = new BrowserWindow({
        ...restWindowOptions,
        backgroundColor,
        transparent: false,
        fullscreen: true,
        frame: false,
        skipTaskbar: true,
        icon: `${derivedSrcDir}/icon.png`,
        ...fullscreenWindowBoundsForDisplay(targetSelection.display),
        webPreferences: {
          ...incomingPrefs,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          v8CacheOptions: "bypassHeatCheck",
          backgroundThrottling: false,
          preload: path.join(derivedSrcDir, "media-window", "media_preload.min.js"),
          session: mediaPresentationSession,
        },
      });
      createdLowerThirdWindow.webContents?.on?.("will-navigate", (navEvent) => {
        navEvent.preventDefault();
      });
      createdLowerThirdWindow.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
      lowerThirdWindow = createdLowerThirdWindow;
      lowerThirdContentKind = "none";
      let creationComplete = false;
      const releaseLowerThirdWindow = () => {
        if (lowerThirdWindow === createdLowerThirdWindow) {
          lowerThirdWindow = null;
          lowerThirdContentKind = "none";
          if (creationComplete && win && !win.isDestroyed()) {
            win.webContents.send("lower-third-window-closed");
          }
          publishOutputStatus();
        }
      };
      createdLowerThirdWindow.once("closed", releaseLowerThirdWindow);
      const bootstrap = waitForAudienceOutputBootstrap(createdLowerThirdWindow, "");
      try {
        createdLowerThirdWindow.setIgnoreMouseEvents(true);
        const bootstrapResult = Promise.all([
          createdLowerThirdWindow.loadURL(appPageUrl("derived/src/media-window/media.prod.html")),
          bootstrap.promise,
        ]);
        await bootstrapResult;
        if (createdLowerThirdWindow.isDestroyed() || lowerThirdWindow !== createdLowerThirdWindow) {
          throw new Error("Lower-third output closed while it was loading");
        }
        creationComplete = true;
      } catch (error) {
        bootstrap.cancel();
        if (!createdLowerThirdWindow.isDestroyed()) createdLowerThirdWindow.destroy();
        releaseLowerThirdWindow();
        throw error;
      }
      settings.set("lastLowerThirdDisplayIndex", targetSelection.value).catch((error) => {
        console.error("Error saving lower third display preference:", error);
      });
      publishOutputStatus();
      return createdLowerThirdWindow.id;
    });
  };
  const creationPromise = (lowerThirdWindowCreatePromise ?? Promise.resolve()).then(create, create);
  lowerThirdWindowCreatePromise = creationPromise;
  try {
    return await creationPromise;
  } finally {
    if (lowerThirdWindowCreatePromise === creationPromise) {
      lowerThirdWindowCreatePromise = null;
    }
  }
}

function currentOutputStatus() {
  return mergeOutputStatus(createOutputStatus(stageSessionId), {
    audience: {
      window: mediaWindow && !mediaWindow.isDestroyed() ? "open" : "closed",
      display: settings.getSync("lastDisplayIndex") || "",
      content: audienceContentKind,
      hold: audienceHoldMode,
      text: audienceLayerCommands.has("clearText") || liveBackgroundOnly ? "clear" : "visible",
      alert: audienceLayerCommands.has("alert")
        ? mediaWindow && !mediaWindow.isDestroyed() ? "live" : "pending"
        : "clear",
      background: backgroundState.current?.name || "none",
      health: mediaWindow && !mediaWindow.isDestroyed() ? audienceHealth : "inactive",
    },
    lowerThird: {
      window: lowerThirdWindow && !lowerThirdWindow.isDestroyed() ? "open" : "closed",
      display: settings.getSync("lastLowerThirdDisplayIndex") || "",
      content: lowerThirdWindow && !lowerThirdWindow.isDestroyed() ? lowerThirdContentKind : "none",
      health: lowerThirdWindow && !lowerThirdWindow.isDestroyed() ? "ok" : "inactive",
    },
    stage: {
      window: stageWindow && !stageWindow.isDestroyed() ? "open" : "closed",
      display: settings.getSync(STAGE_DISPLAY_KEY) || "",
      profile: stageLayerCommands.get("content")?.payload?.profile || "current-next",
      privateMessage: stageLayerCommands.has("privateMessage") ? "live" : "clear",
      alert: stageLayerCommands.has("alert")
        ? stageWindow && !stageWindow.isDestroyed() ? "live" : "pending"
        : "clear",
      health: stageWindow && !stageWindow.isDestroyed() ? stageHealth : "inactive",
    },
  });
}

function publishOutputStatus() {
  syncOutputWindowPowerBlocker();
  publishStageAudienceSource();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("output-status", currentOutputStatus());
  }
}

function nextOutputLayerRevision(role, layer) {
  const key = `${role}:${layer}`;
  const revision = (outputLayerRevisions.get(key) || 0) + 1;
  outputLayerRevisions.set(key, revision);
  return revision;
}

function outputSessionForRole(role) {
  return role === "stage" ? stageSessionId : audienceSessionId;
}

function outputCommandsForRole(role) {
  return role === "stage" ? stageLayerCommands : audienceLayerCommands;
}

function outputWindowForRole(role) {
  return role === "stage" ? stageWindow : mediaWindow;
}

function resolveStageMediaLocalPath(rawPath) {
  try {
    const localPath = localFileSystemPathFromMediaPath(rawPath);
    return typeof localPath === "string" && path.isAbsolute(localPath) ? localPath : "";
  } catch {
    return "";
  }
}

function sanitizeAndStoreStageContentPayload(payload) {
  // Stage content arrives from live playback paths; a malformed payload must
  // degrade to an empty stage card instead of rejecting window creation or
  // the output command that carried it.
  try {
    const sanitized = sanitizeStageContentPayload(payload, resolveStageMediaLocalPath);
    stageNextPptxPath = sanitized.pptxPath;
    stageNextPptxKey = sanitized.deckKey;
    return sanitized.payload;
  } catch (error) {
    console.error("Could not sanitize stage content payload:", error);
    stageNextPptxPath = "";
    stageNextPptxKey = "";
    return {};
  }
}

function sendOutputLayer(role, layer, payload = null) {
  const normalizedPayload =
    role === "stage" && layer === "content"
      ? payload === null
        ? ((stageNextPptxKey = ""), (stageNextPptxPath = ""), {})
        : sanitizeAndStoreStageContentPayload(payload)
      : payload || {};
  const command = createOutputCommand({
    commandId: randomUUID(),
    sessionId: outputSessionForRole(role),
    revision: nextOutputLayerRevision(role, layer),
    targetRole: role,
    type: payload === null ? "layer.clear" : "layer.set",
    layer,
    payload: normalizedPayload,
  });
  const commands = outputCommandsForRole(role);
  if (payload === null) commands.delete(layer);
  else commands.set(layer, command);
  const target = outputWindowForRole(role);
  if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
    target.webContents.send(`${role}-output-command`, command);
  }
  publishOutputStatus();
  return command;
}

function routeLiveAlert() {
  const live = alertState.live;
  const audiencePayload = nurseryAlertsState.alerts.length || live?.routes?.audience
    ? {
        schema: "ems.alert-layer.v1",
        nurseryAlerts: nurseryAlertsState.alerts,
        messageAlert: live?.routes?.audience ? live : null,
      }
    : null;
  sendOutputLayer("audience", "alert", audiencePayload);
  sendOutputLayer("stage", "alert", live?.routes?.stage ? live : null);
  scheduleAlertDeadline();
}

function scheduleAlertDeadline() {
  if (alertTimer) clearTimeout(alertTimer);
  alertTimer = null;
  const deadlines = [nextAlertDeadline(alertState), nextNurseryDeadline(nurseryAlertsState)].filter(Number.isFinite);
  const deadline = deadlines.length ? Math.min(...deadlines) : null;
  if (!deadline) return;
  alertTimer = setTimeout(() => {
    alertTimer = null;
    const now = Date.now();
    const advanced = advanceAlertState(alertState, now);
    const nurseryAdvanced = expireNurseryAlerts(nurseryAlertsState, now);
    if (advanced !== alertState || nurseryAdvanced !== nurseryAlertsState) {
      alertState = advanced;
      nurseryAlertsState = nurseryAdvanced;
      routeLiveAlert();
      closeUnusedAlertOverlayWindow();
    } else {
      scheduleAlertDeadline();
    }
  }, Math.min(2147483647, Math.max(0, deadline - Date.now())));
}

function isControlSender(event) {
  return Boolean(win && !win.isDestroyed() && event?.sender === win.webContents);
}

// Mobile remote. Only the control window may operate it, and the renderer can
// only publish a schedule snapshot or answer a request main made of it.
function registerRemoteIpc() {
  const control = (handler) => (event, ...args) => {
    assertControlSender(event);
    return handler(...args);
  };
  ipcMain.handle("remote:get-status", control(() => remoteService.status()));
  ipcMain.handle("remote:enable", control((slot) => remoteService.enable(slot)));
  ipcMain.handle("remote:disable", control(() => remoteService.disable()));
  ipcMain.handle("remote:new-pairing", control(() => remoteService.newPairing()));
  ipcMain.handle("remote:approve", control((deviceId) => remoteService.approve(deviceId)));
  ipcMain.handle("remote:reject", control((deviceId) => remoteService.reject(deviceId)));
  ipcMain.handle("remote:revoke", control((deviceId) => remoteService.revoke(deviceId)));
  ipcMain.on("remote:publish-state", (event, snapshot) => {
    if (!awaitingBiblePurgeAck && isControlSender(event)) remoteService.publishState(snapshot);
  });
  ipcMain.on("remote:response", (event, payload) => {
    if (isControlSender(event)) remoteService.handleRendererResponse(payload);
  });
}

function assertControlSender(event) {
  if (!win || win.isDestroyed() || event?.sender !== win.webContents) {
    throw new TypeError("Output commands are accepted only from the control window");
  }
  if (event.senderFrame && event.senderFrame !== win.webContents.mainFrame) {
    throw new TypeError("Output commands are accepted only from the control window main frame");
  }
}

function assertControlOrPreferencesSender(event) {
  const isControl =
    win && !win.isDestroyed() && event?.sender === win.webContents &&
    (!event.senderFrame || event.senderFrame === win.webContents.mainFrame);
  const isPrefs =
    preferencesWindow && !preferencesWindow.isDestroyed() &&
    event?.sender === preferencesWindow.webContents &&
    (!event.senderFrame || event.senderFrame === preferencesWindow.webContents.mainFrame);
  if (!isControl && !isPrefs) {
    throw new TypeError("This action is accepted only from the control or preferences window");
  }
}

function assertControlOrThemeManagerSender(event) {
  const isControl =
    win && !win.isDestroyed() && event?.sender === win.webContents &&
    (!event.senderFrame || event.senderFrame === win.webContents.mainFrame);
  const isThemeManager =
    themeManagerWindow && !themeManagerWindow.isDestroyed() &&
    event?.sender === themeManagerWindow.webContents &&
    (!event.senderFrame || event.senderFrame === themeManagerWindow.webContents.mainFrame);
  if (!isControl && !isThemeManager) {
    throw new TypeError("Theme actions are accepted only from the control or theme manager window");
  }
}

function assertYouTubePlaybackSender(event) {
  const sender = event?.sender;
  const isControlWindow = Boolean(
    win && !win.isDestroyed() && sender === win.webContents,
  );
  const isCurrentMediaWindow = Boolean(
    mediaWindow &&
      !mediaWindow.isDestroyed() &&
      sender === mediaWindow.webContents,
  );
  if (!isControlWindow && !isCurrentMediaWindow) {
    throw new TypeError(
      "YouTube playback requests are accepted only from an active playback window",
    );
  }
  return sender;
}

function handleCommitYouTubeSessionMode(event, input = {}) {
  const sender = assertYouTubePlaybackSender(event);
  const token = input?.resolutionToken;
  if (!youtubeResolutionRequests.isCurrent(sender, token)) return false;
  const sessionMode = youtubeResolutionRequests.value(sender, token);
  if (sessionMode !== "ios-live" && sessionMode !== "browser") return false;
  youtubeLiveSessions.set(sender.session, sessionMode === "ios-live");
  return true;
}

function handleResetYouTubeSessionMode(event) {
  const sender = assertYouTubePlaybackSender(event);
  youtubeResolutionRequests.invalidate(sender);
  youtubeLiveSessions.set(sender.session, false);
  return true;
}

function handleCancelYouTubeResolution(event, input = {}) {
  const sender = assertYouTubePlaybackSender(event);
  const token = input?.resolutionToken;
  if (!youtubeResolutionRequests.isCurrent(sender, token)) return false;
  youtubeResolutionRequests.invalidate(sender);
  youtubeLiveSessions.set(sender.session, false);
  return true;
}

async function handleShowAlert(event, input) {
  assertControlSender(event);
  if (input?.routes?.stage && (!stageWindow || stageWindow.isDestroyed())) {
    throw new Error("Choose a Stage display before showing this message");
  }
  if (input?.kind === "nursery" || input?.routes?.audience !== false) await ensureAlertOverlayWindow();
  const nextAlertState = input?.kind === "nursery"
    ? null
    : showAlert(alertState, input, Date.now());
  const nextNurseryState = input?.kind === "nursery"
    ? addNurseryAlert(nurseryAlertsState, input, Date.now())
    : null;
  if (nextNurseryState) nurseryAlertsState = nextNurseryState;
  else alertState = nextAlertState;
  routeLiveAlert();
  closeUnusedAlertOverlayWindow();
  return { alert: alertState.live, queue: alertState.queue, nurseryAlerts: nurseryAlertsState.alerts, status: currentOutputStatus() };
}

function handleClearAlert(event) {
  assertControlSender(event);
  alertState = dismissLiveAlert(alertState, Date.now());
  routeLiveAlert();
  closeUnusedAlertOverlayWindow();
  return { alert: alertState.live, queue: alertState.queue, nurseryAlerts: nurseryAlertsState.alerts, status: currentOutputStatus() };
}

function handleRemoveAlert(event, id) {
  assertControlSender(event);
  alertState = removeAlert(alertState, String(id || ""), Date.now());
  routeLiveAlert();
  closeUnusedAlertOverlayWindow();
  return { alert: alertState.live, queue: alertState.queue, nurseryAlerts: nurseryAlertsState.alerts, status: currentOutputStatus() };
}

function handlePrioritizeAlert(event, id) {
  assertControlSender(event);
  alertState = prioritizeAlert(alertState, String(id || ""), Date.now());
  routeLiveAlert();
  return { alert: alertState.live, queue: alertState.queue, nurseryAlerts: nurseryAlertsState.alerts, status: currentOutputStatus() };
}

function handleRemoveNurseryAlert(event, id) {
  assertControlSender(event);
  nurseryAlertsState = removeNurseryAlert(nurseryAlertsState, String(id || ""));
  routeLiveAlert();
  closeUnusedAlertOverlayWindow();
  return { alert: alertState.live, queue: alertState.queue, nurseryAlerts: nurseryAlertsState.alerts, status: currentOutputStatus() };
}

function handleGetAlerts(event) {
  assertControlSender(event);
  return { alert: alertState.live, queue: alertState.queue, nurseryAlerts: nurseryAlertsState.alerts, status: currentOutputStatus() };
}

async function handleSetLiveBackground(event, input) {
  assertControlSender(event);
  const candidate = setLiveBackground(backgroundState, input);
  const source = candidate.current.source;
  if (!/^(https?:|rtsp:|rtmp:)/i.test(source)) {
    const info = await stat(source).catch(() => null);
    if (!info?.isFile()) throw new Error(`Background media is missing: ${source}`);
  }
  backgroundState = candidate;
  const payload = {
    ...backgroundState.current,
    sourceUrl: /^(https?:|rtsp:|rtmp:)/i.test(source) ? source : pathToFileURL(source).href,
  };
  sendOutputLayer("audience", "media", payload);
  return { background: backgroundState.current, status: currentOutputStatus() };
}

function applyBackgroundState() {
  const current = backgroundState.current;
  sendOutputLayer("audience", "media", current ? {
    ...current,
    sourceUrl: /^(https?:|rtsp:|rtmp:)/i.test(current.source) ? current.source : pathToFileURL(current.source).href,
  } : null);
  return { background: current, status: currentOutputStatus() };
}

function handleClearLiveBackground(event) {
  assertControlSender(event);
  backgroundState = clearLiveBackground(backgroundState);
  return applyBackgroundState();
}

function handleRevertLiveBackground(event) {
  assertControlSender(event);
  backgroundState = revertLiveBackground(backgroundState);
  return applyBackgroundState();
}

function serializeDisplayChange(task) {
  // Include renderer loading and preference writes in the same operation.
  const run = displayChangePromise
    ? displayChangePromise.then(task)
    : (async () => task())();
  const settled = run.then(() => {}, () => {});
  displayChangePromise = settled;
  void settled.then(() => {
    if (displayChangePromise === settled) displayChangePromise = null;
  });
  return run;
}

function handleCreateStageWindow(event, displayIndex) {
  return serializeDisplayChange(() => createStageWindow(event, displayIndex));
}

async function createStageWindow(_event, displayIndex) {
  if (stageWindowCreatePromise) await stageWindowCreatePromise;
  const targetSelection = resolveDisplaySelection(displayIndex);
  if (!targetSelection) return null;
  if (stageWindow && !stageWindow.isDestroyed()) {
    const existing = stageWindow;
    existing.setBounds(fullscreenWindowBoundsForDisplay(targetSelection.display));
    existing.setFullScreen(true);
    await settings.set(STAGE_DISPLAY_KEY, targetSelection.value);
    if (existing.isDestroyed() || stageWindow !== existing) {
      throw new Error("Stage output closed while changing displays");
    }
    publishOutputStatus();
    return { id: existing.id, sessionId: stageSessionId };
  }
  if (stageWindowCreatePromise) return stageWindowCreatePromise;
  const restorableStageLayers = [...stageLayerCommands.entries()]
    .filter(([layer]) => layer === "content" || layer === "widgets");
  stageSessionId = randomUUID();
  stageLayerCommands.clear();
  for (const key of outputLayerRevisions.keys()) {
    if (key.startsWith("stage:")) outputLayerRevisions.delete(key);
  }
  // Seed the new session before loading can accept newer control commands.
  // Saved payloads are already sanitized; sanitizing again would discard the
  // Next PPTX deck key and its private path allow-list.
  for (const [layer, command] of restorableStageLayers) {
    try {
      stageLayerCommands.set(layer, createOutputCommand({
        ...command,
        commandId: randomUUID(),
        sessionId: stageSessionId,
        revision: nextOutputLayerRevision("stage", layer),
      }));
    } catch (error) {
      console.error(`Could not restore stage ${layer} layer:`, error);
    }
  }
  stageWindowCreatePromise = (async () => {
    const created = new BrowserWindow({
      ...fullscreenWindowBoundsForDisplay(targetSelection.display),
      backgroundColor: "#08090b",
      fullscreen: true,
      frame: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      icon: `${derivedSrcDir}/icon.png`,
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        sandbox: true,
        v8CacheOptions: "bypassHeatCheck",
        preload: path.join(derivedSrcDir, "stage-window", "stage_preload.min.js"),
        additionalArguments: [`__stage-session=${stageSessionId}`],
      },
    });
    created.webContents?.on?.("will-navigate", (navEvent) => {
      navEvent.preventDefault();
    });
    created.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    stageWindow = created;
    stageHealth = "starting";
    const closed = Promise.withResolvers();
    const releaseStageWindow = () => {
      closed.resolve();
      if (stageWindow === created) {
        stageWindow = null;
        stageHealth = "inactive";
        stageLayerCommands.delete("privateMessage");
        stageLayerCommands.delete("alert");
        closeStageAudienceRelay();
        if (typeof closeStageAudiencePeer === "function") {
          closeStageAudiencePeer();
        }
        publishOutputStatus();
      }
    };
    created.once("closed", releaseStageWindow);
    try {
      created.setAlwaysOnTop(true, "screen-saver");
      // A destroyed window must release the display queue even if its
      // navigation hasn't settled yet.
      await Promise.race([
        created.loadURL(appPageUrl("derived/src/stage-window/stage.prod.html")),
        closed.promise,
      ]);
      if (created.isDestroyed() || stageWindow !== created) {
        throw new Error("Stage output closed while it was loading");
      }
      await settings.set(STAGE_DISPLAY_KEY, targetSelection.value);
      if (created.isDestroyed() || stageWindow !== created) {
        throw new Error("Stage output closed while it was loading");
      }
      stageHealth = "ok";
    } catch (error) {
      if (!created.isDestroyed()) created.destroy();
      releaseStageWindow();
      throw error;
    }
    try {
      if (alertState.live?.routes?.stage) sendOutputLayer("stage", "alert", alertState.live);
    } catch (error) {
      console.error("Could not restore stage alert layer:", error);
    }
    publishOutputStatus();
    return { id: created.id, sessionId: stageSessionId };
  })();
  try {
    return await stageWindowCreatePromise;
  } finally {
    stageWindowCreatePromise = null;
  }
}

function handleStageOutputCommand(event, command) {
  if (!win || event.sender !== win.webContents) {
    throw new TypeError("Stage output commands are accepted only from the control window");
  }
  validateOutputCommand(command, "stage");
  if (command.sessionId !== stageSessionId) {
    // Live playback keeps syncing stage content while a new stage window is
    // still being created (fresh session id). A stale session is an expected
    // transient, not an error: report it so the sender can refresh its cached
    // session instead of surfacing an unhandled rejection mid-presentation.
    return { delivered: false, reason: "session-mismatch", sessionId: stageSessionId };
  }
  const revisionKey = `stage:${command.layer}`;
  const priorRevision = outputLayerRevisions.get(revisionKey);
  if (priorRevision !== undefined && command.revision <= priorRevision) {
    return { delivered: false, reason: "stale-revision" };
  }
  const storedCommand =
    command.layer === "content" && command.type !== "layer.clear"
      ? {
          ...command,
          payload: sanitizeAndStoreStageContentPayload(command.payload),
        }
      : command;
  if (command.layer === "content" && command.payload?.apiBible === true) {
    if (bibleService.purging || bibleService.purgeRetry) return { delivered: false, reason: "superseded" };
    apiBibleOutputs.add(storedCommand.payload);
  }
  if (command.layer === "content" && command.type === "layer.clear") {
    stageNextPptxKey = "";
    stageNextPptxPath = "";
  }
  // Retain the watermark even when a clear removes the replayable payload,
  // and let subsequent main-originated commands continue from this revision.
  outputLayerRevisions.set(revisionKey, Number(command.revision));
  if (storedCommand.type === "layer.clear") stageLayerCommands.delete(storedCommand.layer);
  else stageLayerCommands.set(storedCommand.layer, storedCommand);
  if (!stageWindow || stageWindow.isDestroyed()) {
    if (storedCommand.layer === "privateMessage" || storedCommand.layer === "alert") {
      stageLayerCommands.delete(storedCommand.layer);
    }
    publishOutputStatus();
    return { delivered: false, reason: "stage-closed" };
  }
  stageWindow.webContents.send("stage-output-command", storedCommand);
  publishOutputStatus();
  return { delivered: true };
}

async function handleStageNextPptx(event, deckKey) {
  if (!stageWindow || event.sender !== stageWindow.webContents) {
    throw new TypeError("Stage PowerPoint requests are accepted only from the stage window");
  }
  const pptxPath = deckKey && deckKey === stageLocalMedia?.deckKey
    ? stageCurrentPptxPath
    : deckKey === stageNextPptxKey ? stageNextPptxPath : "";
  if (!deckKey || !pptxPath) return null;
  return emsMediaPathRegistry.registerPath(pptxPath) || null;
}

async function pruneStageThumbnailCache(outputDir, keepPath) {
  const names = await readdir(outputDir).catch(() => []);
  if (names.length <= STAGE_IMAGE_THUMBNAIL_CACHE_LIMIT) return;
  const entries = (
    await Promise.all(
      names.map(async (name) => {
        const filePath = path.join(outputDir, name);
        const info = await stat(filePath).catch(() => null);
        return info?.isFile() ? { filePath, mtimeMs: info.mtimeMs } : null;
      }),
    )
  )
    .filter(Boolean)
    .sort((left, right) => left.mtimeMs - right.mtimeMs);
  const removeCount = Math.max(0, entries.length - STAGE_IMAGE_THUMBNAIL_CACHE_LIMIT);
  for (let index = 0; index < removeCount; index += 1) {
    const entry = entries[index];
    if (entry.filePath === keepPath) continue;
    await rm(entry.filePath, { force: true }).catch(() => {});
  }
}

async function handleStageItemThumbnail(event, request = {}) {
  assertControlSender(event);
  if (request?.kind !== "video" && request?.kind !== "image") return null;
  const localPath = resolveStageMediaLocalPath(request?.path);
  if (!localPath) return null;
  if (request.kind === "video") {
    const poster = await generateVideoPoster(localPath, videoPosterOptions);
    return poster?.ok && typeof poster.thumbnailUrl === "string"
      ? { thumbnailUrl: poster.thumbnailUrl }
      : null;
  }
  try {
    const outputDir = path.join(app.getPath("temp"), "ems-stage-thumbnails");
    await mkdir(outputDir, { recursive: true });
    const cacheKey = stageDeckKey(localPath, request?.revision || "");
    const output = path.join(outputDir, `${cacheKey}.jpg`);
    const existing = await stat(output).catch(() => null);
    if (!existing?.isFile()) {
      const jpeg = await pptxThumbnailService.renderStageImage(localPath);
      await writeFileAtomic(output, jpeg);
      await pruneStageThumbnailCache(outputDir, output);
    }
    return { thumbnailUrl: pathToFileURL(output).href };
  } catch (error) {
    console.warn("Could not create stage image thumbnail:", error);
    return null;
  }
}

function handleSetStageDisplayIndex(event, selection) {
  return serializeDisplayChange(() => setStageDisplayIndex(event, selection));
}

async function setStageDisplayIndex(_event, selection) {
  const target = resolveDisplaySelection(selection);
  await settings.set(STAGE_DISPLAY_KEY, target?.value || "");
  if (!target) stageWindowPendingReconnect = false;
  if (stageWindow && !stageWindow.isDestroyed()) {
    if (!target) stageWindow.close();
    else {
      stageWindow.setBounds(fullscreenWindowBoundsForDisplay(target.display));
      stageWindow.setFullScreen(true);
    }
  }
  publishOutputStatus();
}

async function clearLowerThirdRendererNow(payload = {}) {
  if (!lowerThirdWindow || lowerThirdWindow.isDestroyed()) return false;
  const currentBackground = String(lowerThirdWindow.getBackgroundColor?.() || "").slice(0, 7);
  const chromaKeyColor =
    typeof payload?.chromaKeyColor === "string" && /^#[0-9a-f]{6}$/i.test(payload.chromaKeyColor)
      ? payload.chromaKeyColor
      : /^#[0-9a-f]{6}$/i.test(currentBackground)
        ? currentBackground
        : "#00ff00";
  lowerThirdWindow.setBackgroundColor(chromaKeyColor);
  try {
    const cleared = await lowerThirdWindow.webContents.executeJavaScript(
      `Boolean(window.emsClearLowerThird?.(${JSON.stringify({ chromaKeyColor })}))`,
    );
    if (cleared) {
      lowerThirdContentKind = "none";
      publishOutputStatus();
    }
    return cleared;
  } catch (error) {
    if (!lowerThirdWindow.isDestroyed()) {
      console.error("Failed to clear lower-third renderer:", error);
    }
    return false;
  }
}

function handleDisplayChange() {
  return serializeDisplayChange(applyDisplayChange);
}

async function applyDisplayChange() {
  const currentDisplays = screen.getAllDisplays();

  if (stageWindow && !stageWindow.isDestroyed()) {
    const bounds = stageWindow.getBounds();
    const stageDisplayStillConnected = isWindowOnConnectedDisplay(bounds, currentDisplays);
    // Never fail a disconnected confidence display over to the audience or
    // primary monitor: close it and require an explicit operator selection.
    if (!stageDisplayStillConnected) {
      stageWindowPendingReconnect = true;
      stageWindow.close();
    }
  }

  if (stageWindowPendingReconnect && (!stageWindow || stageWindow.isDestroyed())) {
    const savedStageDisplay = settings.getSync(STAGE_DISPLAY_KEY) || "";
    if (savedStageDisplay && resolveDisplaySelection(savedStageDisplay)) {
      // Reconnect only a stage output that this handler closed when its
      // display disappeared. Display sleep/wake and metrics changes must not
      // spontaneously open a stage window the operator never started.
      stageWindowPendingReconnect = false;
      await createStageWindow(null, savedStageDisplay).catch((error) => {
        console.error("Failed to reconnect stage output:", error);
      });
    }
  }

  if (lowerThirdWindow && !lowerThirdWindow.isDestroyed()) {
    const currentBounds = lowerThirdWindow.getBounds();
    const isOnValidDisplay = isWindowOnConnectedDisplay(currentBounds, currentDisplays);
    const savedDisplay = settings.getSync("lastLowerThirdDisplayIndex");
    const targetSelection = resolveDisplaySelection(savedDisplay);
    if (!isOnValidDisplay || !targetSelection) {
      // A keyed fullscreen surface must not cover the operator's primary
      // display when its assigned output disappears.
      lowerThirdWindow.close();
    }
  }

  if (mediaWindow && !mediaWindow.isDestroyed()) {
    const currentBounds = mediaWindow.getBounds();
    const currentDisplayIndex = settings.getSync("lastDisplayIndex");

    if (!lastKnownDisplayState) {
      lastKnownDisplayState = {
        bounds: currentBounds,
        displayIndex: currentDisplayIndex,
      };
    }

    const isOnValidDisplay = isWindowOnConnectedDisplay(currentBounds, currentDisplays);

    if (!isOnValidDisplay) {
      wasDisplayDisconnected = true;
      const primaryDisplay = screen.getPrimaryDisplay();
      mediaWindow.setBounds({
        x: primaryDisplay.bounds.x,
        y: primaryDisplay.bounds.y,
        width: primaryDisplay.bounds.width,
        height: primaryDisplay.bounds.height,
      });

      await settings.set("lastMediaWindowBounds", lastKnownDisplayState.bounds);
      await settings.set(
        "lastDisplayIndex",
        lastKnownDisplayState.displayIndex,
      );
    } else if (wasDisplayDisconnected) {
      const savedBounds = settings.getSync("lastMediaWindowBounds");
      const savedDisplayIndex = settings.getSync("lastDisplayIndex");

      if (savedBounds && savedDisplayIndex !== undefined) {
        const targetSelection = resolveDisplaySelection(savedDisplayIndex);

        if (targetSelection) {
          mediaWindow.setBounds({
            x: targetSelection.display.bounds.x,
            y: targetSelection.display.bounds.y,
            width: targetSelection.display.bounds.width,
            height: targetSelection.display.bounds.height,
          });
          wasDisplayDisconnected = false;
          lastKnownDisplayState = null;
        }
      }
    }
  }

  if (win && !win.isDestroyed()) {
    win.webContents.send("display-changed");
  }
}

function handlePlayCtl(event, cmd, id) {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    mediaWindow.send("play-ctl", cmd);
    startMediaPlaybackPowerHint();
  }
}

function handleRemotePlayPause(_, arg) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("remoteplaypause", arg);
  }
}

function handlePlaybackStateChange(event, playbackState) {
  if (
    !mediaWindow ||
    mediaWindow.isDestroyed() ||
    event.sender !== mediaWindow.webContents ||
    (playbackState?.audienceSessionId &&
      playbackState.audienceSessionId !== audienceSessionId)
  ) {
    return;
  }
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send("update-playback-state", playbackState);
  }
  handleStageLocalPlayback(event, playbackState);
}

function handleStageLocalPlayback(event, playbackState) {
  if (!mediaWindow || mediaWindow.isDestroyed() || event.sender !== mediaWindow.webContents ||
      playbackState?.audienceSessionId !== audienceSessionId) return;
  if (stageLocalMedia?.kind === "video" &&
      playbackState.playbackId === stageLocalMedia.playbackId &&
      playbackState.sourceGeneration === stageLocalMedia.sourceGeneration) {
    stageLocalPlayback = playbackState;
    if (stageWindow && !stageWindow.isDestroyed() && !stageWindow.webContents.isDestroyed()) {
      stageWindow.webContents.send("stage-local-playback", playbackState);
    }
  }
}

async function handleGetMediaCurrentTime() {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    const t = await mediaWindow.webContents.executeJavaScript(
      "window.api.video.currentTime",
    );
    return typeof t === "number" && Number.isFinite(t) ? t : 0;
  }
  return 0;
}

async function handleGetMediaPlaybackState() {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    const state = await mediaWindow.webContents.executeJavaScript(`(() => {
      const video = window.api && window.api.video;
      if (!video) return null;
      return {
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        paused: !!video.paused,
        volume: Number.isFinite(video.volume) ? video.volume : 1,
        muted: !!video.muted
      };
    })()`);
    if (state && typeof state === "object") {
      return state;
    }
  }
  return {
    currentTime: 0,
    duration: 0,
    paused: true,
    volume: 1,
    muted: false,
  };
}

async function handleGetPptxCurrentSlide(_event, includeIdentity = false) {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    const slide = await mediaWindow.webContents.executeJavaScript(
      `window.emsGetPptxCurrentSlide?.(${includeIdentity === true}) ?? null`,
    );
    if (includeIdentity === true) return Number.isInteger(slide?.slideIndex) ? slide : null;
    return typeof slide === "number" && Number.isFinite(slide) ? slide : null;
  }
  return null;
}

async function handleSetLoopStatus(event, arg) {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    if (arg !== undefined) {
      const enabled = arg === true;
      return await mediaWindow.webContents.executeJavaScript(
        `typeof window.emsSetLoopEnabled === "function" ? window.emsSetLoopEnabled(${enabled}) : (window.api && window.api.video ? (window.api.video.loop = ${enabled}, window.api.video.loop) : false)`,
      );
    }
    return await mediaWindow.webContents.executeJavaScript(
      'typeof window.emsGetLoopEnabled === "function" ? window.emsGetLoopEnabled() : !!(window.api && window.api.video && window.api.video.loop)',
    );
  }
  return false;
}

function handleSetMode(event, arg) {
  settings.set("operating-mode", arg).catch((error) => {
    console.error("Error saving window bounds:", error);
  });
}

function handleTimeGotoMessage(event, arg) {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    mediaWindow.send("timeGoto-message", arg);
  }
}

function handleVlcl(event, v, id) {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    mediaWindow.send("vlcl", v);
  }
}

function handleMediaPreviewRtcToMedia(event, message) {
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    mediaWindow.webContents.send("media-preview-rtc-signal", message);
  }
}

function handleMediaPreviewRtcToControl(event, message) {
  if (win && !win.isDestroyed()) {
    win.webContents.send("media-preview-rtc-signal", message);
  }
}

const DRM_PATH = "/sys/class/drm";

function parseManufacturerId(edidBuffer) {
  try {
    const manBytes = edidBuffer.readUInt16BE(8);
    if (manBytes === 0 || manBytes === 0xffff) return null;

    // Calculate ASCII codes and verify they're valid uppercase letters
    const char1 = ((manBytes >> 10) & 0x1f) + 64;
    const char2 = ((manBytes >> 5) & 0x1f) + 64;
    const char3 = (manBytes & 0x1f) + 64;

    // Verify each character is a valid uppercase letter
    if (
      char1 < 65 ||
      char1 > 90 ||
      char2 < 65 ||
      char2 > 90 ||
      char3 < 65 ||
      char3 > 90
    ) {
      return null;
    }

    return String.fromCharCode(char1, char2, char3);
  } catch {
    return null;
  }
}

function parseDescriptorBlock(edidBuffer, blockStart) {
  try {
    // Validate block header
    if (edidBuffer[blockStart] !== 0 || edidBuffer[blockStart + 1] !== 0) {
      return null;
    }

    // Get descriptor type
    const descriptorType = edidBuffer[blockStart + 3];

    // Parse text fields
    if (descriptorType === 0xfc || descriptorType === 0xff) {
      // Monitor name or Serial
      let text = "";
      for (let i = 0; i < 13; i++) {
        const charCode = edidBuffer[blockStart + 5 + i];
        // Stop at terminator or invalid characters
        if (charCode === 0x0a || charCode === 0x00 || charCode > 127) break;
        // Only accept printable ASCII
        if (charCode >= 32) {
          text += String.fromCharCode(charCode);
        }
      }
      return {
        type: descriptorType,
        text: text.trim(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function validateResolution(width, height) {
  // Sanity check for reasonable resolution values
  return width >= 640 && width <= 7680 && height >= 480 && height <= 4320;
}

function parseDetailedTimingResolution(edidBuffer, blockStart) {
  try {
    const pixelClock = edidBuffer.readUInt16LE(blockStart);
    if (!pixelClock) return null;

    const hActive =
      edidBuffer[blockStart + 2] + ((edidBuffer[blockStart + 4] & 0xf0) << 4);
    const vActive =
      edidBuffer[blockStart + 5] + ((edidBuffer[blockStart + 7] & 0xf0) << 4);

    if (validateResolution(hActive, vActive)) {
      return {
        width: hActive,
        height: vActive,
      };
    }
  } catch {
    // Keep null resolution if timing parsing fails
  }

  return null;
}

function parseDisplayModeSize(modeText) {
  const match = String(modeText || "")
    .trim()
    .match(/^(\d+)x(\d+)/);
  if (!match) return null;

  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  return validateResolution(width, height) ? { width, height } : null;
}

function parseDisplayModeSizes(modesText) {
  const seen = new Set();
  const sizes = [];

  for (const line of String(modesText || "").split(/\r?\n/)) {
    const size = parseDisplayModeSize(line);
    if (!size) continue;

    const key = `${size.width}x${size.height}`;
    if (seen.has(key)) continue;

    seen.add(key);
    sizes.push(size);
  }

  return sizes;
}

function addDisplaySizeCandidate(candidates, width, height) {
  const candidateWidth = Math.round(Number(width));
  const candidateHeight = Math.round(Number(height));
  if (
    !validateResolution(candidateWidth, candidateHeight) &&
    !validateResolution(candidateHeight, candidateWidth)
  ) {
    return;
  }

  const key = `${candidateWidth}x${candidateHeight}`;
  if (!candidates.some((candidate) => candidate.key === key)) {
    candidates.push({
      key,
      width: candidateWidth,
      height: candidateHeight,
    });
  }
}

function displaySizeCandidates(display) {
  const candidates = [];
  const bounds = display?.bounds || {};
  const size = display?.size || {};
  const scaleFactor =
    Number.isFinite(display?.scaleFactor) && display.scaleFactor > 0
      ? display.scaleFactor
      : 1;

  addDisplaySizeCandidate(candidates, bounds.width, bounds.height);
  addDisplaySizeCandidate(candidates, size.width, size.height);

  if (scaleFactor !== 1) {
    addDisplaySizeCandidate(
      candidates,
      bounds.width * scaleFactor,
      bounds.height * scaleFactor,
    );
    addDisplaySizeCandidate(
      candidates,
      size.width * scaleFactor,
      size.height * scaleFactor,
    );
  }

  return candidates;
}

function displaySizeMatches(display, size) {
  if (!size) return false;

  return displaySizeCandidates(display).some(
    (candidate) =>
      (candidate.width === size.width && candidate.height === size.height) ||
      (candidate.width === size.height && candidate.height === size.width),
  );
}

function normalizeConnectorToken(value) {
  return String(value || "")
    .replace(/^card\d+-/i, "")
    .replace(/^HDMI-A-/i, "HDMI-")
    .replace(/^DP-/i, "DisplayPort-")
    .toLowerCase();
}

function connectorAliases(connector) {
  const withoutCard = String(connector || "").replace(/^card\d+-/i, "");
  const aliases = new Set([
    withoutCard,
    normalizeConnectorToken(withoutCard),
    withoutCard.replace(/^HDMI-A-/i, "HDMI-"),
    withoutCard.replace(/^DisplayPort-/i, "DP-"),
  ]);

  if (/^eDP-/i.test(withoutCard)) {
    aliases.add("edp");
    aliases.add("built-in");
    aliases.add("internal");
  }

  return Array.from(aliases)
    .map((alias) => String(alias || "").toLowerCase())
    .filter(Boolean);
}

function displayLabelMatchesConnector(display, drmDisplay) {
  const label = String(display?.label || "").toLowerCase();
  if (!label) return false;

  return connectorAliases(drmDisplay?.connector).some((alias) =>
    label.includes(alias),
  );
}

function scoreDrmDisplayMatch(display, drmDisplay) {
  let score = 0;

  if (displayLabelMatchesConnector(display, drmDisplay)) {
    score += 120;
  }

  if (displaySizeMatches(display, drmDisplay?.currentResolution)) {
    score += 80;
  } else if (displaySizeMatches(display, drmDisplay?.nativeResolution)) {
    score += 65;
  } else if (
    Array.isArray(drmDisplay?.modes) &&
    drmDisplay.modes.some((modeSize) => displaySizeMatches(display, modeSize))
  ) {
    score += 8;
  }

  if (typeof display?.internal === "boolean") {
    score += display.internal === Boolean(drmDisplay?.internal) ? 20 : -15;
  }

  return score;
}

function matchDrmDisplaysToElectronDisplays(displays, drmDisplays) {
  const matches = new Map();
  const usedDrmIndexes = new Set();
  const minimumScore = 50;
  const minimumMargin = 20;

  let changed = true;
  while (changed) {
    changed = false;
    const confidentMatches = [];

    displays.forEach((display, displayIndex) => {
      if (matches.has(displayIndex)) return;

      const candidates = drmDisplays
        .map((drmDisplay, drmIndex) => ({
          drmDisplay,
          drmIndex,
          score: usedDrmIndexes.has(drmIndex)
            ? Number.NEGATIVE_INFINITY
            : scoreDrmDisplayMatch(display, drmDisplay),
        }))
        .filter((candidate) => candidate.score >= minimumScore)
        .sort((a, b) => b.score - a.score);

      const best = candidates[0];
      if (!best) return;

      const secondBest = candidates[1];
      const margin = secondBest
        ? best.score - secondBest.score
        : Number.POSITIVE_INFINITY;
      if (margin >= minimumMargin) {
        confidentMatches.push({
          displayIndex,
          ...best,
          margin,
        });
      }
    });

    confidentMatches
      .sort((a, b) => b.score - a.score || b.margin - a.margin)
      .forEach((match) => {
        if (matches.has(match.displayIndex) || usedDrmIndexes.has(match.drmIndex)) {
          return;
        }

        matches.set(match.displayIndex, match.drmDisplay);
        usedDrmIndexes.add(match.drmIndex);
        changed = true;
      });
  }

  const unmatchedDisplayIndexes = displays
    .map((display, index) => index)
    .filter((index) => !matches.has(index));
  const unmatchedDrmIndexes = drmDisplays
    .map((display, index) => index)
    .filter((index) => !usedDrmIndexes.has(index));

  if (unmatchedDisplayIndexes.length === 1 && unmatchedDrmIndexes.length === 1) {
    matches.set(unmatchedDisplayIndexes[0], drmDisplays[unmatchedDrmIndexes[0]]);
  }

  return matches;
}

function nameForDrmDisplay(drmDisplay) {
  const manufacturer = drmDisplay?.manufacturer
    ? `${drmDisplay.manufacturer} `
    : "";
  const name = drmDisplay?.name || "";
  return name.includes(manufacturer) ? name : `${manufacturer}${name}`.trim();
}

function fallbackLinuxDisplayName(display, index) {
  if (display?.label) return display.label;
  if (display?.internal) return "Internal Display";
  return `Display ${index + 1}`;
}

function parseEdid(edidBuffer) {
  try {
    // Verify buffer size
    if (!edidBuffer || edidBuffer.length < 128) {
      throw new Error("EDID data too short");
    }

    // Verify EDID header
    const header = Buffer.from([
      0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00,
    ]);
    if (!edidBuffer.subarray(0, 8).equals(header)) {
      throw new Error("Invalid EDID header");
    }

    // Parse with fallbacks for each section
    const result = {
      manufacturer: null,
      modelName: null,
      serialNumber: null,
      year: null,
      week: null,
      resolution: null,
    };

    // Manufacturer ID
    result.manufacturer = parseManufacturerId(edidBuffer);

    // Parse descriptor blocks
    for (let i = 54; i <= 108; i += 18) {
      try {
        const timingResolution = parseDetailedTimingResolution(edidBuffer, i);
        if (timingResolution && !result.resolution) {
          result.resolution = timingResolution;
        }

        const block = parseDescriptorBlock(edidBuffer, i);
        if (block) {
          if (block.type === 0xfc && !result.modelName) {
            result.modelName = block.text;
          } else if (block.type === 0xff && !result.serialNumber) {
            result.serialNumber = block.text;
          }
        }
      } catch {
        continue; // Skip invalid blocks
      }
    }

    // Manufacturing date
    try {
      const week = edidBuffer[16];
      const year = edidBuffer[17] + 1990;

      // Validate date is reasonable
      if (
        week >= 1 &&
        week <= 53 &&
        year >= 1990 &&
        year <= new Date().getFullYear()
      ) {
        result.week = week;
        result.year = year;
      }
    } catch {
      // Keep null values if date parsing fails
    }

    // Resolution
    try {
      const hPixels = ((edidBuffer[4] >> 4) & 0x0f) * 16 + edidBuffer[2];
      const vPixels = ((edidBuffer[7] >> 4) & 0x0f) * 16 + edidBuffer[5];

      if (validateResolution(hPixels, vPixels)) {
        result.resolution = {
          width: hPixels,
          height: vPixels,
        };
      }
    } catch {
      // Keep null resolution if parsing fails
    }

    // Generate display name with fallbacks
    let displayName = "";
    if (result.manufacturer) displayName += result.manufacturer + " ";
    if (result.modelName) {
      displayName += result.modelName;
    } else {
      displayName += "Display";
    }

    return {
      ...result,
      displayName: displayName.trim(),
    };
  } catch (error) {
    console.error("EDID parse error:", error);
    return null;
  }
}

async function getConnectedDisplays() {
  try {
    const entries = await readdir(DRM_PATH);
    const displays = await Promise.all(
      entries.map(async (entry) => {
        if (!entry.match(/card\d+[-\w]+/)) return null;

        const displayPath = DRM_PATH + "/" + entry;
        try {
          // Check if display is connected
          const statusPath = displayPath + "/" + "status";
          const status = await readFile(statusPath, "utf8").catch(
            () => "disconnected",
          );
          if (status.trim() !== "connected") return null;

          // Try to read EDID
          const edidPath = displayPath + "/" + "edid";
          const modesPath = displayPath + "/" + "modes";
          let edidInfo = null;
          let modeSizes = [];

          try {
            const edidBuffer = await readFile(edidPath);
            edidInfo = parseEdid(edidBuffer);
          } catch (edidError) {
            console.debug(`Failed to read EDID for ${entry}:`, edidError);
          }

          try {
            modeSizes = parseDisplayModeSizes(await readFile(modesPath, "utf8"));
          } catch (modesError) {
            console.debug(`Failed to read display modes for ${entry}:`, modesError);
          }

          const isInternalDisplay = entry.includes("eDP");
          const name = edidInfo?.displayName || entry.replace(/^card\d+-/, "");
          const preferredResolution = modeSizes[0] || null;

          // Return all information without attempting to match displays yet
          return {
            path: displayPath,
            name,
            manufacturer: edidInfo?.manufacturer || null,
            serialNumber: edidInfo?.serialNumber || null,
            manufactureDate: edidInfo?.year
              ? {
                  year: edidInfo.year,
                  week: edidInfo.week,
                }
              : null,
            nativeResolution: edidInfo?.resolution || preferredResolution,
            currentResolution: preferredResolution,
            modes: modeSizes,
            internal: isInternalDisplay,
            connector: entry,
          };
        } catch (error) {
          console.debug(`Error processing display ${entry}:`, error);
          return null;
        }
      }),
    );

    return displays.filter(Boolean);
  } catch (error) {
    console.error("Failed to get display info:", error);
    return [];
  }
}

async function handleGetAllDisplays() {
  const displays = screen.getAllDisplays();
  let edidDisplayInfo = [];
  const savedDisplayIndex = settings.getSync("lastDisplayIndex");
  const savedLowerThirdDisplayIndex = settings.getSync("lastLowerThirdDisplayIndex");
  const savedStageDisplayIndex = settings.getSync(STAGE_DISPLAY_KEY);

  const defaultDisplayIndex = defaultDisplayValueForSavedSelection(
    savedDisplayIndex,
    displays,
  );
  const defaultLowerThirdDisplayIndex = defaultDisplayValueForSavedSelection(
    savedLowerThirdDisplayIndex,
    displays,
  );
  const defaultStageDisplayIndex = defaultDisplayValueForSavedSelection(
    savedStageDisplayIndex,
    displays,
  );

  if (process.platform === "linux") {
    try {
      edidDisplayInfo = await getConnectedDisplays();
    } catch (error) {
      console.error("Failed to get EDID info:", error);
    }
  }

  if (isDevMode) {
    console.log("EDID Display Info:", edidDisplayInfo);
    console.log("Electron Displays:", displays);
  }

  const linuxDrmDisplayMatches =
    process.platform === "linux"
      ? matchDrmDisplaysToElectronDisplays(displays, edidDisplayInfo)
      : new Map();

  const displayOptions = displays.map((display, index) => {
    let name;

    switch (process.platform) {
      case "linux":
        name =
          nameForDrmDisplay(linuxDrmDisplayMatches.get(index)) ||
          fallbackLinuxDisplayName(display, index);
        break;

      case "win32":
      case "darwin":
        name = display.label;
        break;

      default:
        name = display.label || "Display";
    }

    return {
      value: displayValueForDisplay(display, index),
      label: `${index + 1} · ${name} ${display.bounds.width}x${display.bounds.height}`,
      isSecondary: display.bounds.x !== 0 || display.bounds.y !== 0,
      x: display.bounds.x,
      y: display.bounds.y,
      internal: display.internal,
      bounds: {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      },
    };
  });

  return {
    displays: displayOptions,
    defaultDisplayIndex,
    defaultLowerThirdDisplayIndex,
    defaultStageDisplayIndex,
  };
}

function handleSetDisplayIndex(event, index) {
  const targetSelection = resolveDisplaySelection(index);
  const displayValue = targetSelection?.value || "";
  settings.set("lastDisplayIndex", displayValue).catch((error) => {
    console.error("Error saving display index:", error);
  });

  // If there's an active media window, move it to the new display
  if (mediaWindow && !mediaWindow.isDestroyed()) {
    if (!targetSelection) {
      mediaWindow.close();
      return;
    }

    mediaWindow.setBounds(fullscreenWindowBoundsForDisplay(targetSelection.display));
    applyMediaWindowPresentationMode(mediaWindow);
  }
}

function handleSetLowerThirdDisplayIndex(event, index) {
  const targetSelection = resolveDisplaySelection(index);
  const displayValue = targetSelection?.value || "";
  settings.set("lastLowerThirdDisplayIndex", displayValue).catch((error) => {
    console.error("Error saving lower third display index:", error);
  });

  if (lowerThirdWindow && !lowerThirdWindow.isDestroyed()) {
    if (!targetSelection) {
      lowerThirdWindow.close();
      return;
    }
    lowerThirdWindow.setBounds(fullscreenWindowBoundsForDisplay(targetSelection.display));
    lowerThirdWindow.setFullScreen(true);
  }
}

async function getSystemTIme() {
  const [seconds, nanoseconds] = process.hrtime();
  return {
    systemTime: seconds + nanoseconds / 1e9,
    ipcTimestamp: Date.now(),
  };
}

function bindDialogHelp(dialog, section) {
  dialog.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.key !== "F1" || input.isAutoRepeat) return;
    event.preventDefault();
    createHelpWindow(section);
  });
}

// A second open request can arrive before the dialog has installed its IPC
// listeners. Keep just the latest destination for that particular window.
const pendingDialogLoads = new WeakMap();

function sendDialogNavigation(target, channel, payload) {
  const loading = pendingDialogLoads.get(target);
  if (loading) loading.navigation = { channel, payload };
  else if (!target.isDestroyed() && !target.webContents.isDestroyed()) {
    target.webContents.send(channel, payload);
  }
}

async function loadDialogPage(target, url, onLoaded) {
  const loading = {};
  pendingDialogLoads.set(target, loading);
  try {
    await target.loadURL(url);
    if (target.isDestroyed() || target.webContents.isDestroyed()) return;
    if (loading.navigation) {
      target.webContents.send(loading.navigation.channel, loading.navigation.payload);
    }
    if (onLoaded) await onLoaded(target.webContents);
  } catch (error) {
    if (target.isDestroyed()) return;
    console.error("Failed to load dialog:", error);
    // Release the modal and let its closed handler settle any pending reply.
    target.destroy();
  } finally {
    pendingDialogLoads.delete(target);
  }
}

function createHelpWindow(section = "") {
  const hash = typeof section === "string" && /^[a-z-]+$/.test(section) ? section : "";
  if (helpWindow != null && !helpWindow?.isDestroyed()) {
    if (helpWindow.isMinimized()) {
      helpWindow.restore();
    }
    if (hash) sendDialogNavigation(helpWindow, "help-section", hash);
    helpWindow.focus();
    return;
  }

  const primaryDisplay = screen.getPrimaryDisplay();
  const { x, y, width } = primaryDisplay.workArea;

  let helpWindowX = x + 50;
  let helpWindowY = y + 50;
  let helpWindowWidth = 800; // Default width
  let helpWindowHeight = 600; // Default height

  let ovrdHWindBnd = getHelpWindowBounds();
  if (ovrdHWindBnd != undefined) {
    helpWindowX = ovrdHWindBnd.x;
    helpWindowY = ovrdHWindBnd.y;
    helpWindowWidth = ovrdHWindBnd.width;
    helpWindowHeight = ovrdHWindBnd.height;
  }

  helpWindow = new BrowserWindow({
    width: helpWindowWidth,
    height: helpWindowHeight,
    minWidth: 700,
    minHeight: 600,
    resizable: true,
    minimizable: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    x: helpWindowX,
    y: helpWindowY,
    title: "Help",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: false,
      sandbox: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      v8CacheOptions: "bypassHeatCheck",
      preload: path.join(derivedSrcDir, "dialogs", "help_preload.min.mjs"),
      devTools: false,
    },
  });

  void loadDialogPage(helpWindow, appPageUrl("derived/src/dialogs/help.prod.html", { hash }));

  helpWindow.on("move", checkHelpWindowState);
  helpWindow.on("resize", checkHelpWindowState);
  helpWindow.on("maximize", handleMaximizeChangeHelpWindow.bind(null, true));
  helpWindow.on("unmaximize", handleMaximizeChangeHelpWindow.bind(null, false));

  helpWindow.webContents.setWindowOpenHandler(({ url }) => {
    openSafeExternalUrl(url);
    return { action: "deny" };
  });

  return helpWindow;
}

function createAboutWindow(parentWindow) {
  if (!parentWindow || parentWindow.isDestroyed()) return;
  if (aboutWindow != null && !aboutWindow?.isDestroyed()) {
    return;
  }
  aboutWindow = new BrowserWindow({
    parent: parentWindow,
    modal: true,
    width: 500,
    height: 480,
    resizable: false,
    minimizable: false,
    frame: false,
    transparent: true,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: false,
      sandbox: true,
      v8CacheOptions: "bypassHeatCheck",
      navigateOnDragDrop: false,
      spellcheck: false,
      devTools: false,
    },
  });

  void loadDialogPage(aboutWindow, appPageUrl("derived/src/dialogs/about.prod.html"));

  // Position it centered relative to parent
  aboutWindow.once("ready-to-show", () => {
    if (!aboutWindow || aboutWindow.isDestroyed() || !parentWindow || parentWindow.isDestroyed()) {
      return;
    }
    const parentBounds = parentWindow.getBounds();
    const x = Math.round(parentBounds.x + (parentBounds.width - 500) / 2);
    const y = Math.round(parentBounds.y + (parentBounds.height - 480) / 2);
    aboutWindow.setBounds({ x, y, width: 500, height: 480 });
    aboutWindow.show();
  });

  aboutWindow.webContents.setWindowOpenHandler(({ url }) => {
    openSafeExternalUrl(url);
    return { action: "deny" };
  });

  return aboutWindow;
}

function createCopyrightWindow(parentWindow, options = {}) {
  const focusVersion = typeof options?.version === "string" ? options.version.trim().slice(0, 128) : "";
  if (copyrightWindow != null && !copyrightWindow.isDestroyed()) {
    if (copyrightWindow.isMinimized()) {
      copyrightWindow.restore();
    }
    copyrightWindow.show();
    copyrightWindow.focus();
    if (!copyrightWindow.webContents.isDestroyed()) {
      copyrightWindow.webContents.focus();
      if (focusVersion) {
        sendDialogNavigation(copyrightWindow, "bible-copyright-focus", focusVersion);
      }
    }
    return copyrightWindow;
  }

  const defaultWidth = 760;
  const defaultHeight = 640;
  const anchorBounds = parentWindow && !parentWindow.isDestroyed()
    ? parentWindow.getBounds()
    : screen.getPrimaryDisplay().workArea;
  const x = Math.round(anchorBounds.x + (anchorBounds.width - defaultWidth) / 2);
  const y = Math.round(anchorBounds.y + (anchorBounds.height - defaultHeight) / 2);

  copyrightWindow = new BrowserWindow({
    parent: parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined,
    modal: false,
    x,
    y,
    width: defaultWidth,
    height: defaultHeight,
    minWidth: 560,
    minHeight: 440,
    resizable: true,
    minimizable: true,
    maximizable: true,
    fullscreenable: false,
    frame: false,
    transparent: true,
    show: false,
    title: "Bible Copyrights",
    backgroundColor: "#00000000",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      v8CacheOptions: "bypassHeatCheck",
      devTools: isDevMode,
      preload: path.join(derivedSrcDir, "dialogs", "copyright_preload.min.mjs"),
    },
  });

  copyrightWindow.once("closed", () => {
    copyrightWindow = null;
  });

  copyrightWindow.on("maximize", () => {
    if (copyrightWindow && !copyrightWindow.isDestroyed() && !copyrightWindow.webContents.isDestroyed()) {
      copyrightWindow.webContents.send("maximize-change", true);
    }
  });
  copyrightWindow.on("unmaximize", () => {
    if (copyrightWindow && !copyrightWindow.isDestroyed() && !copyrightWindow.webContents.isDestroyed()) {
      copyrightWindow.webContents.send("maximize-change", false);
    }
  });

  copyrightWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  copyrightWindow.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });

  bindDialogHelp(copyrightWindow, "bible-workspace");
  void loadDialogPage(
    copyrightWindow,
    appPageUrl(
      "derived/src/dialogs/copyright.prod.html",
      focusVersion ? { query: { version: focusVersion } } : undefined,
    ),
  );

  copyrightWindow.once("ready-to-show", () => {
    if (!copyrightWindow || copyrightWindow.isDestroyed()) return;
    copyrightWindow.show();
    copyrightWindow.focus();
  });

  return copyrightWindow;
}

function normalizePreferencesNavigation(options = {}) {
  const page = ["general", "bibles", "outputs"].includes(options?.page) ? options.page : "";
  const section = ["plans", "translations", "connection"].includes(options?.section) ? options.section : "";
  return { page, section };
}

function createPreferencesWindow(parentWindow, options = {}) {
  const { page, section } = normalizePreferencesNavigation(options);
  if (preferencesWindow != null && !preferencesWindow.isDestroyed()) {
    preferencesWindow.focus();
    if (!preferencesWindow.webContents.isDestroyed()) {
      if (page || section) {
        sendDialogNavigation(preferencesWindow, "preferences-navigate", { page: page || "bibles", section });
      }
      preferencesWindow.webContents.focus();
    }
    return preferencesWindow;
  }

  const savedBounds = getPreferencesWindowBounds();
  const defaultWidth = 740;
  const defaultHeight = 720;
  const parentBounds = parentWindow.getBounds();
  const initialBounds = savedBounds &&
    Number.isFinite(savedBounds.x) && Number.isFinite(savedBounds.y) &&
    Number.isFinite(savedBounds.width) && Number.isFinite(savedBounds.height)
    ? savedBounds
    : {
        x: Math.round(parentBounds.x + (parentBounds.width - defaultWidth) / 2),
        y: Math.round(parentBounds.y + (parentBounds.height - defaultHeight) / 2),
        width: defaultWidth,
        height: defaultHeight,
      };

  preferencesWindow = new BrowserWindow({
    parent: parentWindow,
    modal: true,
    ...initialBounds,
    minWidth: 600,
    minHeight: 520,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    transparent: true,
    acceptFirstMouse: true,
    show: false,
    skipTaskbar: true,
    title: "Preferences",
    backgroundColor: "#00000000",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      v8CacheOptions: "bypassHeatCheck",
      devTools: isDevMode,
      preload: path.join(derivedSrcDir, "dialogs", "preferences_dialog_preload.min.mjs"),
    },
  });

  const created = preferencesWindow;
  created.webContents.ipc.once(PREFERENCES_DIALOG_CLOSE_CHANNEL, (_event, openSettings) => {
    if (preferencesWindow !== created || created.isDestroyed()) return;
    if (openSettings === true && parentWindow && !parentWindow.isDestroyed()) {
      parentWindow.webContents.send("open-operator-settings");
    }
    created.close();
  });
  created.once("closed", () => {
    if (preferencesWindow === created) preferencesWindow = null;
  });

  preferencesWindow.on("move", savePreferencesWindowBounds);
  preferencesWindow.on("resize", savePreferencesWindowBounds);

  const query = {
    ...(page ? { page } : {}),
    ...(section ? { section } : {}),
  };
  bindDialogHelp(preferencesWindow, "themes-preferences");
  void loadDialogPage(
    preferencesWindow,
    appPageUrl(
      "derived/src/dialogs/preferences_dialog.prod.html",
      Object.keys(query).length ? { query } : undefined,
    ),
  );

  preferencesWindow.once("ready-to-show", () => {
    if (!preferencesWindow || preferencesWindow.isDestroyed()) return;
    preferencesWindow.show();
    preferencesWindow.focus();
    if (!preferencesWindow.webContents.isDestroyed()) {
      preferencesWindow.webContents.focus();
    }
  });

  preferencesWindow.webContents.setWindowOpenHandler(({ url }) => {
    openSafeExternalUrl(url);
    return { action: "deny" };
  });

  return preferencesWindow;
}

function normalizeThemeManagerContext(context = {}) {
  const queueItemId =
    typeof context?.queueItemId === "string" && context.queueItemId.trim()
      ? context.queueItemId.trim()
      : null;
  return {
    contentKind: ["song", "scripture", "text"].includes(context?.contentKind)
      ? context.contentKind
      : "song",
    outputRole: ["audience", "lowerThird"].includes(context?.outputRole)
      ? context.outputRole
      : "audience",
    scope: context?.scope === "item" ? "item" : "global",
    queueItemId,
    queueIndex: Number.isInteger(context?.queueIndex) && context.queueIndex >= 0
      ? context.queueIndex
      : null,
  };
}

function createThemeManagerWindow(parentWindow, requestedContext = {}) {
  const context = normalizeThemeManagerContext(requestedContext);
  if (themeManagerWindow && !themeManagerWindow.isDestroyed()) {
    if (!themeManagerWindow.webContents.isDestroyed()) {
      sendDialogNavigation(themeManagerWindow, "theme-manager-open-context", context);
    }
    themeManagerWindow.focus();
    return themeManagerWindow;
  }
  themeManagerWindow = new BrowserWindow({
    parent: parentWindow,
    modal: true,
    width: 1120,
    height: 760,
    minWidth: 860,
    minHeight: 620,
    resizable: true,
    minimizable: false,
    maximizable: true,
    fullscreenable: false,
    frame: false,
    transparent: true,
    acceptFirstMouse: true,
    show: false,
    skipTaskbar: true,
    title: "Theme Manager",
    backgroundColor: "#00000000",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      spellcheck: false,
      v8CacheOptions: "bypassHeatCheck",
      devTools: isDevMode,
      preload: path.join(derivedSrcDir, "dialogs", "theme_manager_preload.min.mjs"),
    },
  });
  themeManagerWindow.webContents?.on?.("will-navigate", (navEvent) => {
    navEvent.preventDefault();
  });
  themeManagerWindow.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
  const created = themeManagerWindow;
  const themeManagerSenderId = created.webContents.id;
  created.webContents.ipc.once(THEME_MANAGER_CLOSE_CHANNEL, () => {
    if (!created.isDestroyed()) created.close();
  });
  created.once("closed", () => {
    if (themeManagerWindow === created) themeManagerWindow = null;
    void cleanupPendingThemeAssetsForSender(themeManagerSenderId);
  });
  bindDialogHelp(themeManagerWindow, "themes-preferences");
  void loadDialogPage(themeManagerWindow, appPageUrl("derived/src/dialogs/theme_manager.prod.html", {
    query: {
      contentKind: context.contentKind,
      outputRole: context.outputRole,
      scope: context.scope,
      queueItemId: context.queueItemId || "",
      queueIndex: context.queueIndex === null ? "" : String(context.queueIndex),
    },
  }));
  themeManagerWindow.once("ready-to-show", () => {
    if (!themeManagerWindow || themeManagerWindow.isDestroyed()) return;
    themeManagerWindow.center();
    themeManagerWindow.show();
    themeManagerWindow.focus();
  });
  return themeManagerWindow;
}

function getPlatform() {
  return process.platform;
}

function extractYouTubeVideoId(input) {
  if (typeof input !== "string" || input.length === 0) return null;
  if (/^[\w-]{11}$/.test(input)) return input;
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.slice(1).split("/")[0];
    return /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (
    host !== "youtube.com" &&
    host !== "m.youtube.com" &&
    host !== "music.youtube.com"
  ) {
    return null;
  }
  const v = url.searchParams.get("v");
  if (v && /^[\w-]{11}$/.test(v)) return v;
  const m = url.pathname.match(
    /^\/(?:live|embed|v|shorts)\/([\w-]{11})(?:[/?#]|$)/,
  );
  return m ? m[1] : null;
}

let youtubePlayerEvalInstalled = false;

/**
 * youtubei.js's Node entry loads {@code Platform.shim.eval} as a stub that throws.
 * Transforming the live HLS `n` challenge requires executing YouTube's extracted
 * player code — same as ytjs.dev "custom JavaScript interpreter" / FreeTube's
 * manifest decipher step.
 */
function installYoutubePlayerEval(Platform) {
  if (youtubePlayerEvalInstalled) return;
  Platform.shim.eval = async (data, _env) =>
    new Function(`"use strict";\n${data.output}`)();
  youtubePlayerEvalInstalled = true;
}

async function getInnertube() {
  if (!innertubePromise) {
    innertubePromise = (async () => {
      const { Innertube, Platform } = await import("youtubei.js");
      installYoutubePlayerEval(Platform);
      const po = process.env.EMS_YOUTUBE_PO_TOKEN?.trim();
      // Use Chromium's network stack (same as renderer playback) so any
      // YouTube signed URL decisions are based on the same egress behavior
      // as subsequent media segment requests.
      const sessionFetch =
        mediaPresentationSession?.fetch?.bind(mediaPresentationSession) ??
        session.defaultSession?.fetch?.bind(session.defaultSession);
      return Innertube.create({
        generate_session_locally: true,
        ...(sessionFetch ? { fetch: sessionFetch } : {}),
        ...(po ? { po_token: po } : {}),
      });
    })().catch((err) => {
      // Reset so a retry can re-attempt session creation.
      innertubePromise = null;
      throw err;
    });
  }
  return innertubePromise;
}

function youtubePathParts(url) {
  try {
    const u = new URL(url);
    const raw = u.pathname.split("/").filter(Boolean);
    return {
      url: u,
      raw,
      decoded: raw.map((part) => decodeURIComponent(part)),
    };
  } catch {
    return null;
  }
}

async function transformYoutubePathNUrl(url) {
  if (typeof url !== "string" || !url.includes("googlevideo.com")) {
    return null;
  }
  const parsed = youtubePathParts(url);
  if (!parsed) return null;
  const nIndex = parsed.decoded.indexOf("n");
  if (nIndex < 0 || nIndex + 1 >= parsed.decoded.length) {
    return null;
  }

  const originalN = parsed.decoded[nIndex + 1];
  if (!originalN) return null;
  let transformedN = youtubePathNTransformCache.get(originalN);

  if (!transformedN) {
    const yt = await getInnertube();
    const player = yt.session?.player;
    if (!player) return null;

    // youtubei.js transforms query-string `n`, while live WEB HLS segment
    // URLs carry it in the path (`.../n/<token>/...`). Temporarily mirror the
    // path token into the query, let the player transform it, then write the
    // transformed value back into the original path.
    const probe = new URL(url);
    probe.searchParams.set("n", originalN);
    const deciphered = await player.decipher(probe.href);
    transformedN = new URL(deciphered).searchParams.get("n");
    if (!transformedN || transformedN === originalN) return null;
    youtubePathNTransformCache.set(originalN, transformedN);
    youtubePathNTransformCache.set(transformedN, transformedN);
    while (youtubePathNTransformCache.size > 512) {
      const oldestKey = youtubePathNTransformCache.keys().next().value;
      youtubePathNTransformCache.delete(oldestKey);
    }
  }

  parsed.raw[nIndex + 1] = encodeURIComponent(transformedN);
  parsed.url.pathname = `/${parsed.raw.join("/")}`;
  return parsed.url.href;
}

async function handleGetYouTubeMetadata(_event, url) {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    throw new Error(`Could not extract a YouTube video ID from: ${url}`);
  }
  const cached = youtubeMetadataCache.get(videoId);
  if (cached) return cached;

  const yt = await getInnertube();
  const info = await yt.getBasicInfo(videoId);
  const details = info?.basic_info || info?.page?.[0]?.video_details || {};
  const title =
    typeof details.title === "string" && details.title.trim().length > 0
      ? details.title.trim()
      : "";
  const author =
    typeof details.author === "string" && details.author.trim().length > 0
      ? details.author.trim()
      : typeof details.channel?.name === "string"
        ? details.channel.name.trim()
        : "";
  const metadata = {
    videoId,
    title,
    author,
    isLive: details.is_live === true,
  };
  youtubeMetadataCache.set(videoId, metadata);
  if (youtubeMetadataCache.size > 256) {
    const oldestKey = youtubeMetadataCache.keys().next().value;
    youtubeMetadataCache.delete(oldestKey);
  }
  return metadata;
}

/** Clients to try for live HLS; IOS-first because its manifest works with the iOS UA spoof. */
const YOUTUBE_LIVE_INFO_CLIENTS = [
  "IOS",
  "ANDROID_VR",
  "WEB",
  "ANDROID",
];

/**
 * YouTube live-HLS state is tracked per Electron Session. The control preview
 * uses defaultSession while audience output uses mediaPresentationSession, so
 * resolving or stopping one cannot change the signed-request headers of the
 * other. Live HLS segment URLs frequently omit `c=IOS` / `yt_live_broadcast`,
 * making this explicit per-session state necessary for the iOS UA injection.
 */

/**
 * Clients to try for VOD playback. {@code TV_SIMPLY} (TVHTML5 simply embedded
 * player) is preferred because its signed URLs are not bound to a specific
 * IP / User-Agent the way IOS / ANDROID URLs are, so dash.js fetches from
 * the Electron renderer aren't 403'd by googlevideo. {@code WEB_EMBEDDED}
 * and {@code MWEB} are close-enough fallbacks; raw {@code IOS} is last
 * because its URLs trigger 403s once the renderer's source IP or UA differs
 * from what the manifest was signed against.
 */
const YOUTUBE_VOD_INFO_CLIENTS = [
  "TV_SIMPLY",
  "WEB_EMBEDDED",
  "MWEB",
  "ANDROID_VR",
  "IOS",
];

/**
 * Returns true when an audio adaptive format should be DROPPED from the DASH
 * manifest. We keep all video-only formats, drop any audio format flagged as
 * a dub/auto-dub/description/secondary, and drop formats whose `audio_track`
 * metadata says it is not the default. The aim is to leave a single audio
 * AdaptationSet (the speaker's original track), preventing both auto-dub
 * playback and dash.js audio-track switching mid-playback.
 */
function shouldFilterOutAudioFormat(format) {
  if (!format?.has_audio) return false;
  if (format.has_video) return false; // keep combined formats untouched
  if (
    format.is_dubbed ||
    format.is_auto_dubbed ||
    format.is_descriptive ||
    format.is_secondary
  ) {
    return true;
  }
  if (format.audio_track && format.audio_track.audio_is_default === false) {
    return true;
  }
  return false;
}

/**
 * Resolves a YouTube URL to something the media window can play. This pure
 * resolution step reports its required header mode but does not mutate the
 * shared Electron Session; the owning renderer commits it separately.
 * @returns {{ type: 'hls', url: string, sessionMode: 'ios-live' } | { type: 'progressive', url: string, sessionMode: 'browser' } | { type: 'dash', manifest: string, sessionMode: 'browser' }}
 */
async function resolveYouTubeStream(url) {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    throw new Error(`Could not extract a YouTube video ID from: ${url}`);
  }
  const yt = await getInnertube();
  const player = yt.session?.player;

  // Probe with WEB first to cheaply learn live vs VOD; pick the right client
  // list, then iterate to find a playable stream.
  let isLive = false;
  try {
    const probe = await yt.getBasicInfo(videoId).catch(() => null);
    isLive =
      probe?.basic_info?.is_live === true ||
      probe?.page?.[0]?.video_details?.is_live === true;
  } catch {
    // Fall through; treat as VOD by default and let the per-client loop sort it out.
  }

  const clients = isLive ? YOUTUBE_LIVE_INFO_CLIENTS : YOUTUBE_VOD_INFO_CLIENTS;
  let lastError = null;
  for (const client of clients) {
    try {
      const info = await yt.getInfo(videoId, { client });

      const liveAccordingToClient =
        info.basic_info?.is_live === true ||
        info.page?.[0]?.video_details?.is_live === true;

      if (liveAccordingToClient) {
        let hlsUrl = info?.streaming_data?.hls_manifest_url;
        if (hlsUrl) {
          if (player) {
            hlsUrl = await player.decipher(hlsUrl);
          }
          return { type: "hls", url: hlsUrl, sessionMode: "ios-live" };
        }
        continue;
      }

      if (!info.streaming_data) {
        continue;
      }

      try {
        const preferredFormat = info.chooseFormat({
          quality: "best",
          type: "video+audio",
          format: "mp4",
          language: "original",
        });
        const progressiveUrl = preferredFormat?.decipher
          ? await preferredFormat.decipher(player)
          : preferredFormat?.url;
        if (progressiveUrl) {
          return {
            type: "progressive",
            url: progressiveUrl,
            sessionMode: "browser",
          };
        }
      } catch {
        // No combined progressive format (typical for 1080p+); use DASH below.
      }

      const manifest = await info.toDash({
        format_filter: shouldFilterOutAudioFormat,
      });
      if (manifest) {
        return { type: "dash", manifest, sessionMode: "browser" };
      }
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(
    lastError?.message ??
      "No playable stream is available for this YouTube video.",
  );
}

async function handleResolveYouTubeStream(event, url) {
  const sender = assertYouTubePlaybackSender(event);
  const resolutionToken = youtubeResolutionRequests.begin(sender);
  try {
    const result = await resolveYouTubeStream(url);
    youtubeResolutionRequests.complete(
      sender,
      resolutionToken,
      result.sessionMode,
    );
    return { ...result, resolutionToken };
  } catch (error) {
    // A failed newest request must not leave an earlier live-stream header
    // mode behind. An older failure, however, must not disturb its successor.
    if (youtubeResolutionRequests.isCurrent(sender, resolutionToken)) {
      youtubeResolutionRequests.invalidate(sender);
      youtubeLiveSessions.set(sender.session, false);
    }
    throw error;
  }
}

const ALLOWED_MEDIA_EXTENSIONS = [
  "mp4",
  "m4v",
  "webm",
  "ogg",
  "ogv",
  "mkv",
  "mov",
  "avi",
  "mp3",
  "wav",
  "flac",
  "m4a",
  "aac",
  "opus",
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "bmp",
  "svg",
  "pptx",
  "ppt",
];

const ALLOWED_MEDIA_EXTENSION_SET = new Set(
  ALLOWED_MEDIA_EXTENSIONS.map((ext) => "." + ext.toLowerCase()),
);
const PROJECT_FILE_EXTENSIONS = ["emproj", "zip"];
const AUTOSAVE_PROJECT_FILENAME = "autosave.emproj";
let activeAutosaveId = "";
const AUTOSAVE_PROJECT_PATH_KEY = "autosaveProjectPath";
const EMBEDDED_AUTOSAVE_STATE_KEY = "autosaveProjectState";
const LAST_BIBLE_VERSION_KEY = "lastBibleVersion";

function normalizeOutputHoldHexColor(value, fallback = "#000000") {
  const color = String(value || "").trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color) ? color : fallback;
}

function getOutputHoldPreferencesFromSettings() {
  const settings = readSettings();
  return {
    logoPath:
      typeof settings[OUTPUT_HOLD_LOGO_PATH_KEY] === "string"
        ? settings[OUTPUT_HOLD_LOGO_PATH_KEY]
        : "",
    logoFit: settings[OUTPUT_HOLD_LOGO_FIT_KEY] === "cover" ? "cover" : "contain",
    logoBackground: normalizeOutputHoldHexColor(
      settings[OUTPUT_HOLD_LOGO_BACKGROUND_KEY],
      "#000000",
    ),
    lowerThirdChromaKeyColor: normalizeOutputHoldHexColor(
      settings[LOWER_THIRD_CHROMA_KEY_COLOR_KEY],
      "#00ff00",
    ),
    bibleUiEnabled: settings[BIBLE_UI_ENABLED_KEY] !== false,
    lowerThirdUiEnabled: settings[LOWER_THIRD_UI_ENABLED_KEY] !== false,
  };
}

function autosaveProjectFilePath() {
  return path.join(app.getPath("userData"), AUTOSAVE_PROJECT_FILENAME);
}

function sanitizeSettingsData(data) {
  const next = data && typeof data === "object" ? { ...data } : {};
  delete next[EMBEDDED_AUTOSAVE_STATE_KEY];
  return next;
}

function readSettings() {
  const data = settings.getSync();
  return sanitizeSettingsData(data);
}

async function writeSettings(partial) {
  if (!partial || typeof partial !== "object") return;
  await settings.set(sanitizeSettingsData({ ...readSettings(), ...partial }));
  await settings.flush();
}

async function purgeEmbeddedAutosaveProjectState() {
  const raw = settings.getSync();
  if (
    !raw ||
    typeof raw !== "object" ||
    !Object.prototype.hasOwnProperty.call(raw, EMBEDDED_AUTOSAVE_STATE_KEY)
  ) {
    return;
  }
  await settings.set(sanitizeSettingsData(raw));
  await settings.flush();
}

function autosaveProjectPathFromSettings() {
  const savedPath = readSettings()[AUTOSAVE_PROJECT_PATH_KEY];
  return typeof savedPath === "string" && savedPath.length > 0 ? savedPath : "";
}

function isExtractedProjectTempPath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  return localFileSystemPathFromMediaPath(filePath).includes(`${path.sep}ems-emproj-`);
}

async function autosaveSnapshotHasMissingExtractedMedia(snapshot) {
  const queue = Array.isArray(snapshot?.mediaQueue) ? snapshot.mediaQueue : [];
  for (const item of queue) {
    const itemPath = typeof item?.path === "string" ? item.path : "";
    if (!isExtractedProjectTempPath(itemPath)) continue;
    try {
      const info = await stat(localFileSystemPathFromMediaPath(itemPath));
      if (!info.isFile()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isMissingArchiveMemberError(err) {
  const message = err instanceof Error ? err.message : String(err || "");
  return message.includes("Project integrity references missing archive member ");
}

async function loadAutosaveProjectSnapshotFromSettings() {
  const filePath = autosaveProjectPathFromSettings();
  if (!filePath) return null;
  let snapshot = null;
  try {
    snapshot = await loadEmprojSnapshotOffThread(filePath);
    if (await autosaveSnapshotHasMissingExtractedMedia(snapshot)) {
      console.warn("Ignoring autosave with missing extracted project media:", filePath);
      const staleSnapshot = snapshot;
      snapshot = null;
      await cleanupExtractedProjectMediaOffThread(staleSnapshot).catch(() => {});
      await writeSettings({ [AUTOSAVE_PROJECT_PATH_KEY]: "" });
      return null;
    }
    return snapshot;
  } catch (err) {
    if (snapshot) {
      await cleanupExtractedProjectMediaOffThread(snapshot).catch(() => {});
    }
    console.error("Failed to load autosave project:", err);
    if (isMissingArchiveMemberError(err)) {
      console.warn("Ignoring corrupt autosave with missing archive member:", filePath);
      await writeSettings({ [AUTOSAVE_PROJECT_PATH_KEY]: "" }).catch((writeErr) => {
        console.error("Failed to clear corrupt autosave project path:", writeErr);
      });
    }
    return null;
  }
}

async function pathExists(dir) {
  if (typeof dir !== "string" || dir.length === 0) return false;
  try {
    const info = await stat(dir);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function rememberMediaFolder(fileOrFolderPath) {
  if (typeof fileOrFolderPath !== "string" || fileOrFolderPath.length === 0) {
    return;
  }
  let folder = fileOrFolderPath;
  try {
    const info = await stat(fileOrFolderPath);
    folder = info.isDirectory()
      ? fileOrFolderPath
      : path.dirname(fileOrFolderPath);
  } catch {
    folder = path.dirname(fileOrFolderPath);
  }
  if (!(await pathExists(folder))) return;
  await writeSettings({ lastMediaFolder: folder });
}

async function getInitialMediaFolder() {
  const { lastMediaFolder } = readSettings();
  if (lastMediaFolder && (await pathExists(lastMediaFolder))) {
    return lastMediaFolder;
  }
  for (const name of ["videos", "music", "documents", "home"]) {
    let candidate;
    try {
      candidate = app.getPath(name);
    } catch {
      continue;
    }
    if (candidate && (await pathExists(candidate))) {
      return candidate;
    }
  }
  return undefined;
}

async function rememberProjectFolder(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return;
  const folder = path.dirname(filePath);
  if (!(await pathExists(folder))) return;
  await writeSettings({ lastProjectFolder: folder });
}

async function rememberLastBibleVersion(version) {
  const normalized = typeof version === "string" ? version.trim() : "";
  if (!normalized) return;
  await writeSettings({ [LAST_BIBLE_VERSION_KEY]: normalized });
}

async function getInitialProjectFolder() {
  const { lastProjectFolder } = readSettings();
  if (lastProjectFolder && (await pathExists(lastProjectFolder))) {
    return lastProjectFolder;
  }
  return getInitialMediaFolder();
}

async function handleShowMediaFilesDialog(event, options = {}) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, filePaths: [] };
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: options?.locate ? "Locate File" : "Open media",
    defaultPath: await getInitialMediaFolder().catch(() => undefined),
    properties: options?.locate ? ["openFile"] : ["openFile", "multiSelections"],
    filters: [
      { name: "Media", extensions: ALLOWED_MEDIA_EXTENSIONS },
      { name: "PowerPoint Presentations", extensions: ["pptx", "ppt"] },
    ],
  });
  if (result.canceled) {
    return { canceled: true, filePaths: [] };
  }
  if (!result.filePaths?.length) throw new Error("The file picker returned no files");
  // A slow drive or a failed preference write must never hold up the selection.
  void rememberMediaFolder(result.filePaths[0]).catch((error) => {
    console.warn("Could not remember the media folder", error);
  });
  return { canceled: false, filePaths: result.filePaths };
}

async function handleShowBackgroundAudioDialog(event, storageMode) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, filePath: "" };
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Choose Background Audio",
    defaultPath: await getInitialMediaFolder(),
    properties: ["openFile"],
    filters: [
      { name: "Audio", extensions: ["mp3", "m4a", "aac", "wav", "flac", "ogg", "oga", "opus"] },
    ],
  });
  if (result.canceled || !result.filePaths?.length) {
    return { canceled: true, filePath: "" };
  }
  const source = result.filePaths[0];
  const name = path.basename(source);
  await rememberMediaFolder(source);
  if (storageMode === "packed") {
    // Keep playback and later saves independent of the picked file.
    const filePath = await importProjectBackgroundAudioOffThread(activeProjectSnapshot, source);
    return { canceled: false, filePath, name };
  }
  return { canceled: false, filePath: source, name };
}

async function handleShowMediaSourceDialog(event) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, source: null };
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Add Media Folder",
    defaultPath: await getInitialMediaFolder(),
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths?.length) {
    return { canceled: true, source: null };
  }
  const source = await mediaLibrary.addSource(result.filePaths[0]);
  await rememberMediaFolder(path.join(result.filePaths[0], "placeholder"));
  return { canceled: false, source };
}

async function showVisualMediaDialog(event, title, filterName) {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  const parentWindow =
    senderWindow && !senderWindow.isDestroyed()
      ? senderWindow.getParentWindow?.() || senderWindow
      : senderWindow;
  if (!parentWindow || parentWindow.isDestroyed()) {
    return { canceled: true, filePath: "" };
  }
  const result = await dialog.showOpenDialog(parentWindow, {
    title,
    defaultPath: await getInitialMediaFolder(),
    properties: ["openFile"],
    filters: [
      {
        name: filterName,
        extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "mp4", "webm", "mov", "m4v"],
      },
    ],
  });
  if (result.canceled || !result.filePaths?.length) {
    return { canceled: true, filePath: "" };
  }
  await rememberMediaFolder(result.filePaths[0]);
  return { canceled: false, filePath: result.filePaths[0] };
}

async function handleGetOutputHoldPreferences() {
  const switcherConnections = await ensureSwitcherConnectionRegistry();
  return {
    ...getOutputHoldPreferencesFromSettings(),
    switcherConnections: switcherConnections.filter(
      (connection) => connection.type === "blackmagic-atem",
    ),
  };
}

async function handleSaveOutputHoldPreferences(event, prefs) {
  const logoPath = typeof prefs?.logoPath === "string" ? prefs.logoPath.trim() : "";
  const logoFit = prefs?.logoFit === "cover" ? "cover" : "contain";
  const logoBackground = normalizeOutputHoldHexColor(prefs?.logoBackground);
  const lowerThirdChromaKeyColor = normalizeOutputHoldHexColor(
    prefs?.lowerThirdChromaKeyColor,
    "#00ff00",
  );
  await writeSettings({
    [OUTPUT_HOLD_LOGO_PATH_KEY]: logoPath,
    [OUTPUT_HOLD_LOGO_FIT_KEY]: logoFit,
    [OUTPUT_HOLD_LOGO_BACKGROUND_KEY]: logoBackground,
    [LOWER_THIRD_CHROMA_KEY_COLOR_KEY]: lowerThirdChromaKeyColor,
    [BIBLE_UI_ENABLED_KEY]: prefs?.bibleUiEnabled !== false,
    [LOWER_THIRD_UI_ENABLED_KEY]: prefs?.lowerThirdUiEnabled !== false,
  });
  const saved = getOutputHoldPreferencesFromSettings();
  const prefsWindow = BrowserWindow.fromWebContents(event.sender);
  const parentWindow = prefsWindow?.getParentWindow?.();
  if (parentWindow && !parentWindow.isDestroyed()) {
    parentWindow.webContents.send("preferences-updated", saved);
  }
  return saved;
}

function normalizeSwitcherConnection(connection) {
  if (!connection || typeof connection !== "object") return null;
  const id = typeof connection.id === "string" ? connection.id.trim() : "";
  const type = typeof connection.type === "string" ? connection.type.trim() : "";
  if (!id || !type) return null;
  const host = typeof connection.host === "string" ? connection.host.trim() : "";
  if (type === "blackmagic-atem" && host && isIP(host) === 0) return null;
  const name = typeof connection.name === "string" ? connection.name.trim() : "";
  return {
    id,
    type,
    name: name || (type === "blackmagic-atem" ? "ATEM Switcher" : "Switcher"),
    host,
    enabled: connection.enabled !== false,
    ...(connection.config && typeof connection.config === "object" && !Array.isArray(connection.config)
      ? { config: { ...connection.config } }
      : {}),
  };
}

async function ensureSwitcherConnectionRegistry() {
  const currentSettings = readSettings();
  if (Array.isArray(currentSettings[SWITCHER_CONNECTIONS_KEY])) {
    return currentSettings[SWITCHER_CONNECTIONS_KEY]
      .map(normalizeSwitcherConnection)
      .filter(Boolean);
  }

  const connections = [];
  await writeSettings({ [SWITCHER_CONNECTIONS_KEY]: connections });
  return connections;
}

async function saveSwitcherConnections(connections) {
  await writeSettings({ [SWITCHER_CONNECTIONS_KEY]: connections });
  return connections;
}

let switcherRegistryMutation = Promise.resolve();
function mutateSwitcherRegistry(operation) {
  const result = switcherRegistryMutation.then(operation, operation);
  switcherRegistryMutation = result.catch(() => {});
  return result;
}

function handleAddSwitcherConnection(_event, input = {}) {
  return mutateSwitcherRegistry(async () => {
    const connections = await ensureSwitcherConnectionRegistry();
    const atemCount = connections.filter(
      (connection) => connection.type === "blackmagic-atem",
    ).length;
    const connection = {
      id: randomUUID(),
      type: "blackmagic-atem",
      name: typeof input?.name === "string" && input.name.trim()
        ? input.name.trim()
        : `ATEM ${atemCount + 1}`,
      host: "",
      enabled: true,
    };
    connections.push(connection);
    await saveSwitcherConnections(connections);
    return connection;
  });
}

function handleUpdateSwitcherConnection(_event, id, patch = {}) {
  return mutateSwitcherRegistry(async () => {
    const connections = await ensureSwitcherConnectionRegistry();
    const index = connections.findIndex((connection) => connection.id === id);
    if (index < 0) throw new Error("Switcher connection not found");
    if (connections[index].type !== "blackmagic-atem") {
      throw new Error("This switcher type cannot be edited here");
    }
    const candidate = {
      ...connections[index],
      ...(typeof patch.name === "string" ? { name: patch.name } : {}),
      ...(typeof patch.host === "string" ? { host: patch.host } : {}),
      ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
    };
    const normalized = normalizeSwitcherConnection(candidate);
    if (!normalized) {
      throw new Error("Enter a valid IPv4 or IPv6 address");
    }
    connections[index] = normalized;
    await saveSwitcherConnections(connections);
    return normalized;
  });
}

function handleRemoveSwitcherConnection(_event, id) {
  return mutateSwitcherRegistry(async () => {
    const connections = await ensureSwitcherConnectionRegistry();
    const remaining = connections.filter((connection) => connection.id !== id);
    if (remaining.length === connections.length) throw new Error("Switcher connection not found");
    await saveSwitcherConnections(remaining);
    return { removed: true, id };
  });
}

async function handleClearSongsDatabase(event) {
  const prefsWindow = BrowserWindow.fromWebContents(event.sender);
  const dialogParent =
    prefsWindow && !prefsWindow.isDestroyed() ? prefsWindow : undefined;
  const { response } = await dialog.showMessageBox(dialogParent, {
    type: "warning",
    buttons: ["Cancel", "Clear Songs Database"],
    defaultId: 0,
    cancelId: 0,
    title: "Clear Songs Database",
    message: "Clear the entire songs database?",
    detail:
      "This permanently removes every song and folder from the library and prepares the database to load new songs. Songs already added to projects keep their embedded copies. This cannot be undone.",
    noLink: true,
  });
  if (response !== 1) {
    return { cleared: false };
  }
  await songsRpcClient.call("songs.resetDatabase", []);
  const parentWindow = prefsWindow?.getParentWindow?.();
  if (parentWindow && !parentWindow.isDestroyed()) {
    parentWindow.webContents.send("songs-database-cleared");
  }
  return { cleared: true };
}

async function handleShowImportSongDialog(event) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, filePaths: [] };
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Import Songs",
    defaultPath: await getInitialMediaFolder(),
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "Songs (JSON, text, EasyWorship profile or Songs.db)", extensions: ["json", "txt", "ewp", "EWP", "db", "DB"] },
    ],
  });
  if (result.canceled || !result.filePaths?.length) {
    return { canceled: true, filePaths: [] };
  }
  await rememberMediaFolder(result.filePaths[0]);
  return { canceled: false, filePaths: result.filePaths };
}

async function handleShowSongImportResultsDialog(event, result = {}) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const importedCount = Number.isSafeInteger(result?.importedCount)
    ? Math.max(0, result.importedCount)
    : 0;
  const failures = Array.isArray(result?.failed)
    ? result.failed
        .slice(0, 100)
        .map((failure) => ({
          file:
            typeof failure?.path === "string" && failure.path
              ? path.basename(failure.path)
              : "Unknown file",
          error:
            typeof failure?.error === "string" && failure.error.trim()
              ? failure.error.trim()
              : "No error details were provided.",
        }))
    : [];
  if (failures.length === 0) return;

  const heading =
    importedCount > 0
      ? `${importedCount} imported; ${failures.length} failed`
      : `${failures.length} song${failures.length === 1 ? "" : "s"} could not be imported`;
  const detail = failures
    .map((failure, index) => `${index + 1}. ${failure.file}\n${failure.error}`)
    .join("\n\n");

  await dialog.showMessageBox(mainWindow, {
    type: "error",
    buttons: ["OK"],
    defaultId: 0,
    title: "Song Import Problems",
    message: heading,
    detail,
    noLink: true,
  });
}

async function handleReadFileAsText(_, filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("File path is required");
  }
  return readFile(filePath, "utf8");
}

async function handleShowOpenProjectDialog(event) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, filePaths: [] };
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Open Project",
    defaultPath: await getInitialProjectFolder(),
    properties: ["openFile"],
    filters: [{ name: "EMS Project", extensions: PROJECT_FILE_EXTENSIONS }],
  });
  if (result.canceled || !result.filePaths?.length) {
    return { canceled: true, filePaths: [] };
  }
  await rememberProjectFolder(result.filePaths[0]);
  return { canceled: false, filePaths: result.filePaths };
}

async function handleShowSaveProjectDialog(event, opts = {}) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, filePath: "" };
  }
  const requested = typeof opts?.defaultPath === "string" ? opts.defaultPath : "";
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Save Project",
    defaultPath: requested || (await getInitialProjectFolder()),
    filters: [{ name: "EMS Project", extensions: ["emproj"] }],
  });
  if (result.canceled || !result.filePath) {
    return { canceled: true, filePath: "" };
  }
  await rememberProjectFolder(result.filePath);
  return { canceled: false, filePath: result.filePath };
}

async function handleShowExportProjectDialog(event, opts = {}) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, filePath: "" };
  }
  const requested = typeof opts?.defaultPath === "string" ? opts.defaultPath : "";
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Export Portable Project",
    defaultPath: requested || (await getInitialProjectFolder()),
    filters: [{ name: "EMS Project", extensions: ["emproj"] }],
  });
  if (result.canceled || !result.filePath) {
    return { canceled: true, filePath: "" };
  }
  await rememberProjectFolder(result.filePath);
  return { canceled: false, filePath: result.filePath };
}

async function handleShowMissingProjectFilesDialog(event, opts = {}) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const missingFiles = Array.isArray(opts?.missingFiles) ? opts.missingFiles : [];
  if (missingFiles.length === 0) return false;
  const previewLines = missingFiles.slice(0, 10).map((x) => `• ${x}`);
  const extra = missingFiles.length > 10
    ? `\n… and ${missingFiles.length - 10} more`
    : "";
  const detail =
    "The project loaded, but some media files could not be found:\n\n" +
    previewLines.join("\n") +
    extra;
  await dialog.showMessageBox(mainWindow, {
    type: "warning",
    title: "Missing Project Files",
    message: `${missingFiles.length} file(s) are missing`,
    detail,
    buttons: ["OK"],
    defaultId: 0,
  });
  return true;
}

async function handleShowRelinkFolderDialog(event) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { canceled: true, filePath: "" };
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Relink Missing Files",
    defaultPath: await getInitialMediaFolder(),
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths?.length) {
    return { canceled: true, filePath: "" };
  }
  await rememberMediaFolder(result.filePaths[0]);
  return { canceled: false, filePath: result.filePaths[0] };
}

async function handleRelinkMissingMedia(event, payload = {}) {
  const searchRoot = typeof payload?.searchRoot === "string" ? payload.searchRoot : "";
  const missingItems = Array.isArray(payload?.missingItems) ? payload.missingItems : [];
  if (!searchRoot || missingItems.length === 0) {
    return { matches: [], unresolved: [] };
  }
  const sender = event?.sender;
  if (sender?.isDestroyed?.()) {
    return { matches: [], unresolved: [] };
  }
  const controller = new AbortController();
  const onSenderDestroyed = () => controller.abort();
  sender?.once?.("destroyed", onSenderDestroyed);
  try {
    return await mainWorker.call(
      "findRelinkMatches",
      {
        searchRoot,
        missingItems,
      },
      { signal: controller.signal },
    );
  } finally {
    sender?.removeListener?.("destroyed", onSenderDestroyed);
  }
}

async function handleShowRelinkSummaryDialog(event, opts = {}) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const matchedCount = Number.isFinite(opts?.matchedCount) ? opts.matchedCount : 0;
  const totalCount = Number.isFinite(opts?.totalCount) ? opts.totalCount : matchedCount;
  const unresolved = Array.isArray(opts?.unresolved) ? opts.unresolved : [];
  const unresolvedLines = unresolved
    .slice(0, 10)
    .map((item) => `• ${item.name || "Unknown file"} (${item.reason || "unresolved"})`);
  const extra = unresolved.length > 10 ? `\n… and ${unresolved.length - 10} more` : "";
  const detail =
    unresolved.length > 0
      ? `EMS searched:\n${opts?.searchedFolder || ""}\n\nStill missing:\n${unresolvedLines.join("\n")}${extra}`
      : `EMS searched:\n${opts?.searchedFolder || ""}`;
  await dialog.showMessageBox(mainWindow, {
    type: unresolved.length > 0 ? "warning" : "info",
    title: "Relink Missing Files",
    message: `Relinked ${matchedCount} of ${totalCount} missing file(s)`,
    detail,
    buttons: ["OK"],
    defaultId: 0,
  });
  return true;
}

let activeProjectSnapshot = null;
let activeProjectOperationQueue = Promise.resolve();
const pendingProjectLoadsBySender = new Map();
const pendingProjectLoadCleanupSenders = new Set();

function enqueueActiveProjectOperation(operation) {
  const run = activeProjectOperationQueue.catch(() => {}).then(operation);
  activeProjectOperationQueue = run.catch(() => {});
  return run;
}

const activeProjectSavesBySender = new Map();
const closeAutosaveActivityListeners = new Set();

function notifyCloseAutosaveActivity(sender) {
  for (const listener of closeAutosaveActivityListeners) {
    listener(sender);
  }
}

function hasActiveProjectSave(sender) {
  return (activeProjectSavesBySender.get(sender) || 0) > 0;
}

async function trackActiveProjectSave(sender, operation) {
  activeProjectSavesBySender.set(sender, (activeProjectSavesBySender.get(sender) || 0) + 1);
  notifyCloseAutosaveActivity(sender);
  try {
    return await operation();
  } finally {
    const nextCount = (activeProjectSavesBySender.get(sender) || 1) - 1;
    if (nextCount > 0) activeProjectSavesBySender.set(sender, nextCount);
    else activeProjectSavesBySender.delete(sender);
    notifyCloseAutosaveActivity(sender);
  }
}

function projectGuidFromSnapshot(snapshot) {
  return (
    normalizeProjectGuid(snapshot?.projectGuid) ||
    normalizeProjectGuid(snapshot?.project?.guid)
  );
}

function projectWriterAppInfo() {
  return {
    name: app.getName(),
    version: app.getVersion(),
  };
}

async function reconcileStagingFromSnapshot(snapshot, opts = {}) {
  const projectGuid = projectGuidFromSnapshot(snapshot);
  if (!projectGuid) return;
  await reconcileStagingForProject({
    projectGuid,
    projectPath: typeof snapshot?.projectPath === "string" ? snapshot.projectPath : "",
    queue: Array.isArray(snapshot?.mediaQueue) ? snapshot.mediaQueue : [],
    detectProtected: opts.detectProtected === true,
  });
}

async function cleanupPendingProjectLoad(pending) {
  if (!pending?.snapshot) return;
  await cleanupExtractedProjectMediaOffThread(pending.snapshot).catch((error) => {
    console.error("Failed to clean up a pending project load:", error);
  });
}

async function discardPendingProjectLoadForSender(senderId, openToken = "") {
  const pending = pendingProjectLoadsBySender.get(senderId);
  if (!pending || (openToken && pending.openToken !== openToken)) return false;
  pendingProjectLoadsBySender.delete(senderId);
  await cleanupPendingProjectLoad(pending);
  return true;
}

function watchPendingProjectLoadSender(webContents) {
  const senderId = webContents?.id;
  if (!Number.isInteger(senderId) || pendingProjectLoadCleanupSenders.has(senderId)) return;
  pendingProjectLoadCleanupSenders.add(senderId);
  webContents.once("destroyed", () => {
    pendingProjectLoadCleanupSenders.delete(senderId);
    void discardPendingProjectLoadForSender(senderId);
  });
}

async function projectFileVersion(filePath) {
  try {
    const info = await stat(filePath, { bigint: true });
    return info.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs].join(":") : "";
  } catch {
    return "";
  }
}

async function handleReadProjectFile(event, filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("Invalid project path");
  }
  const version = await projectFileVersion(filePath);
  const snapshot = await loadEmprojSnapshotOffThread(filePath);
  const sender = event?.sender;
  const senderId = sender?.id;
  if (!Number.isInteger(senderId) || sender?.isDestroyed?.()) {
    await cleanupExtractedProjectMediaOffThread(snapshot).catch(() => {});
    throw new Error("Project open request has no renderer owner");
  }
  const pending = {
    openToken: randomUUID(),
    version,
    filePath,
    snapshot,
  };
  const previousPending = pendingProjectLoadsBySender.get(senderId);
  pendingProjectLoadsBySender.set(senderId, pending);
  watchPendingProjectLoadSender(sender);
  await cleanupPendingProjectLoad(previousPending);
  return { filePath, snapshot, openToken: pending.openToken };
}

async function handleCommitProjectFileOpen(event, payload = {}) {
  const senderId = event?.sender?.id;
  const openToken = typeof payload?.openToken === "string" ? payload.openToken : "";
  const pending = pendingProjectLoadsBySender.get(senderId);
  if (!pending || !openToken || pending.openToken !== openToken) {
    throw new Error("Project open request is no longer pending");
  }
  pendingProjectLoadsBySender.delete(senderId);

  const previousSnapshot = activeProjectSnapshot;
  activeProjectSnapshot = pending.snapshot;
  activeProjectPath = pending.filePath;
  activeProjectGuid = projectGuidFromSnapshot(pending.snapshot);

  if (previousSnapshot && previousSnapshot !== pending.snapshot) {
    await cleanupExtractedProjectMediaOffThread(previousSnapshot).catch((error) => {
      console.error("Failed to clean up the previous project media:", error);
    });
  }
  try {
    await mainWorker.call("removeProjectsAtPathExcept", {
      projectPath: pending.filePath,
      activeProjectGuid,
      stagingDir: mediaStagingDir(),
    });
    await reconcileStagingFromSnapshot(pending.snapshot, { detectProtected: false });
  } catch (error) {
    console.error("Failed to reconcile staging after opening a project:", error);
  }
  await writeSettings({
    lastOpenedProjectPath: pending.filePath,
    lastOpenedProjectVersion: pending.version,
    lastOpenedProjectGuid: activeProjectGuid,
  }).catch((error) => {
    console.error("Failed to remember the opened project path:", error);
  });
  return {
    ok: true,
    filePath: pending.filePath,
    projectGuid: activeProjectGuid,
  };
}

async function handleDiscardProjectFileOpen(event, payload = {}) {
  const senderId = event?.sender?.id;
  const openToken = typeof payload?.openToken === "string" ? payload.openToken : "";
  return {
    discarded: Number.isInteger(senderId)
      ? await discardPendingProjectLoadForSender(senderId, openToken)
      : false,
  };
}

async function handleWriteProjectFile(event, payload) {
  const filePath = typeof payload?.filePath === "string" ? payload.filePath : "";
  const data = typeof payload?.data === "string" ? payload.data : "";
  const mode = payload?.mode === "packed" ? "packed" : "working";
  const activateProject = payload?.activateProject !== false;
  if (!filePath) throw new Error("Invalid project path");
  const snapshot = payload?.snapshot;
  if (!data && (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))) throw new Error("Project data is empty");
  const sender = event?.sender || null;
  const workerCallOptions = sender && typeof notifyCloseAutosaveActivity === "function"
    ? { onProgress: () => notifyCloseAutosaveActivity(sender) }
    : undefined;
  const result = await saveEmprojSnapshotOffThread({
    projectPath: filePath,
    ...(data ? { serializedSnapshot: data } : { snapshot }),
    returnMetadata: Boolean(data),
    appInfo: projectWriterAppInfo(),
    options: {
      packMedia: mode === "packed",
      stagingDir: mediaStagingDir(),
    },
  }, workerCallOptions);
  const projectGuid = normalizeProjectGuid(result?.projectGuid);
  if (activateProject) {
    // The snapshot from open owns this session's extracted media until the next open.
    activeProjectPath = filePath;
    activeProjectGuid = projectGuid;
    try {
      await mainWorker.call("removeProjectsAtPathExcept", {
        projectPath: filePath,
        activeProjectGuid,
        stagingDir: mediaStagingDir(),
      });
      if (activeProjectGuid) {
        await reconcileStagingForProject({
          projectGuid: activeProjectGuid,
          projectPath: filePath,
          queue: data ? result.mediaQueue : snapshot.mediaQueue,
          detectProtected: false,
        });
      }
    } catch (error) {
      console.error("Failed to reconcile staging after saving a project:", error);
    }
    await writeSettings({
      lastOpenedProjectPath: filePath,
      lastOpenedProjectVersion: await projectFileVersion(filePath),
      lastOpenedProjectGuid: projectGuid,
    }).catch(error => {
      console.error("Failed to remember the saved project path:", error);
    });
  }
  await rememberProjectFolder(filePath).catch(error => {
    console.error("Failed to remember the project folder:", error);
  });
  return {
    ok: true,
    filePath,
    projectGuid,
    projectCreated: result?.projectCreated,
    summary: result?.summary,
  };
}

async function handleSaveAutosaveProjectState(token, sender = null) {
  const filePath = autosaveProjectFilePath();
  const workerCallOptions = sender && typeof notifyCloseAutosaveActivity === "function"
    ? { onProgress: () => notifyCloseAutosaveActivity(sender) }
    : undefined;
  const result = await mainWorker.call("commitAutosave", {
    token, filePath, stagingDir: mediaStagingDir(), appInfo: projectWriterAppInfo(),
  }, workerCallOptions);
  activeAutosaveId = token;
  if (typeof result.sourceProjectPath === "string") activeProjectPath = result.sourceProjectPath;
  activeProjectGuid = result.projectGuid;
  if (settings.getSync(AUTOSAVE_PROJECT_PATH_KEY) !== filePath) {
    await writeSettings({ [AUTOSAVE_PROJECT_PATH_KEY]: filePath });
  } else {
    await settings.flush();
  }
  return { ok: true, filePath, projectGuid: result.projectGuid, projectCreated: result.projectCreated };
}

async function handleSetActiveProjectPath(_, payload = {}) {
  activeProjectPath =
    payload && typeof payload.projectPath === "string" ? payload.projectPath : "";
  activeProjectGuid = normalizeProjectGuid(payload?.projectGuid) || activeProjectGuid;
  return { ok: true };
}

async function restoredSession(snapshot, prefs) {
  // A path in a recovery archive is never sufficient authority to overwrite
  // a file. Match the file the user opened or saved and its on-disk version.
  const session = snapshot.session;
  const lastPath = prefs.lastOpenedProjectPath;
  const guid = projectGuidFromSnapshot(snapshot);
  let projectPath = "";
  let unchanged = false;
  if (guid && typeof lastPath === "string" && lastPath && lastPath !== snapshot.projectPath) {
    if (session && session.projectPath === lastPath && prefs.lastOpenedProjectGuid === guid) {
      projectPath = lastPath;
      unchanged = Boolean(prefs.lastOpenedProjectVersion) &&
        prefs.lastOpenedProjectVersion === await projectFileVersion(lastPath);
    } else if (!session && await readEmprojProjectGuid(lastPath).catch(() => "") === guid) {
      // Older versions did not record clean shutdowns or a source version.
      projectPath = lastPath;
    }
  }
  const modified = session ? session.modified || Boolean(session.projectPath && !unchanged)
    : Boolean(projectPath || snapshot.mediaQueue?.length || snapshot.backgroundAudio?.path);
  const recovered = Boolean(session?.modified && session.id && session.id !== prefs.lastClosedAutosaveId);
  return { projectPath, modified, recovered, needsSaveAs: recovered || !unchanged || session?.needsSaveAs !== false };
}

async function handleLoadAutosaveProjectState() {
  const snapshot = await loadAutosaveProjectSnapshotFromSettings();
  const prefs = readSettings();
  if (!snapshot) {
    const filePath = prefs.lastOpenedProjectPath;
    if (pendingProjectOpens.length || typeof filePath !== "string" || !filePath ||
        filePath === autosaveProjectFilePath() || !await projectFileVersion(filePath)) return null;
    return { reopenPath: filePath };
  }
  const session = await restoredSession(snapshot, prefs);
  activeAutosaveId = snapshot.session?.id || "";
  snapshot.projectPath = session.projectPath;
  snapshot.session = session;
  const previousSnapshot = activeProjectSnapshot;
  activeProjectSnapshot = snapshot;
  if (previousSnapshot) {
    await cleanupExtractedProjectMediaOffThread(previousSnapshot).catch(() => {});
  }
  activeProjectPath = typeof snapshot.projectPath === "string" ? snapshot.projectPath : "";
  activeProjectGuid = projectGuidFromSnapshot(snapshot) || activeProjectGuid;
  return snapshot;
}

async function handleRememberMediaFolder(_, paths) {
  if (!Array.isArray(paths)) return;
  for (const p of paths) {
    if (typeof p === "string" && p.length > 0) {
      await rememberMediaFolder(p);
      return;
    }
  }
}

async function handleRememberLastBibleVersion(_, version) {
  await rememberLastBibleVersion(version);
}

/** Filter renderer-supplied dropped paths to those with a recognized media extension. */
function handleFilterMediaDropPaths(_, paths) {
  if (!Array.isArray(paths)) return [];
  const out = [];
  for (const p of paths) {
    if (typeof p !== "string" || p.length === 0) continue;
    const dot = p.lastIndexOf(".");
    if (dot < 0) continue;
    const ext = p.slice(dot).toLowerCase();
    if (ALLOWED_MEDIA_EXTENSION_SET.has(ext)) out.push(p);
  }
  return out;
}

async function handlePowerPointUrl(event, source) {
  if (![win, mediaWindow, lowerThirdWindow].some((window) => window && event.sender === window.webContents)) {
    throw new Error("Unrecognized PowerPoint requester");
  }
  const filePath = await resolveStagedMediaPath(source);
  if (!EMS_MEDIA_POWERPOINT_EXTENSION_RE.test(filePath)) throw new Error("Invalid PowerPoint path");
  return emsMediaPathRegistry.registerPath(filePath);
}

function localFileSystemPathFromMediaPath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("Invalid file path");
  }
  const trimmed = filePath.trim();
  if (isEmsMediaUrl(trimmed)) {
    const localPath = emsMediaPathRegistry.pathForUrl(trimmed);
    if (!localPath) throw new Error("Invalid file path");
    return localPath;
  }
  return /^file:\/\//i.test(trimmed) ? fileURLToPath(trimmed) : trimmed;
}

const COW_FSTYPES_BY_PLATFORM = Object.freeze({
  linux: new Set(["btrfs", "xfs", "zfs"]),
  darwin: new Set(["apfs"]),
});
const stagingCapabilityCache = new Map();
let activeProjectPath = "";
let activeProjectGuid = "";

function mediaStagingDir() {
  return path.join(app.getPath("userData"), "media-staging");
}

function queueItemOriginalPathForStaging(item) {
  const liveSource = item?.liveSource;
  if (typeof liveSource?.originalPath === "string" && liveSource.originalPath.length > 0) {
    return liveSource.originalPath;
  }
  if (typeof item?.originalPath === "string" && item.originalPath.length > 0) {
    return item.originalPath;
  }
  return typeof item?.path === "string" ? item.path : "";
}

function normalizeQueueForWorkerStaging(queue) {
  if (!Array.isArray(queue)) return queue;
  const pins = [];
  for (const item of queue) {
    const source = item?.liveSource;
    if (source?.mode !== "linked" || source.strategy !== "snapshot" || source.stagingTier !== "full") continue;
    const originalPath = queueItemOriginalPathForStaging(item);
    const pin = {
      originalPath,
      liveSource: {
        mode: source.mode, strategy: source.strategy, stagingTier: source.stagingTier,
        snapshotId: source.snapshotId, pinnedFileHash: source.pinnedFileHash,
        previousSnapshotId: source.previousSnapshotId,
      },
    };
    if (isEmsMediaUrl(originalPath.trim())) {
      try { pin.resolvedOriginalFsPath = localFileSystemPathFromMediaPath(originalPath); } catch {}
    }
    pins.push(pin);
  }
  return pins;
}

async function rememberSessionProject(projectGuid, projectPath, queue) {
  const guid = normalizeProjectGuid(projectGuid);
  if (!guid) return;
  await mainWorker.call("rememberSessionProject", {
    projectGuid: guid,
    projectPath: typeof projectPath === "string" ? projectPath : "",
    queue: normalizeQueueForWorkerStaging(queue),
  });
}

async function registerSessionStagedSnapshot(projectGuid, projectPath, snapshotId) {
  const id = normalizeSnapshotId(snapshotId);
  if (!id) return;
  const guid = normalizeProjectGuid(projectGuid) || activeProjectGuid;
  if (!guid) return;
  await mainWorker.call("registerSessionStagedSnapshot", {
    projectGuid: guid,
    projectPath: typeof (projectPath || activeProjectPath) === "string"
      ? projectPath || activeProjectPath
      : "",
    snapshotId: id,
    stagingDir: mediaStagingDir(),
    activeProjectGuid,
  });
}

async function verifyAndRegisterStagedSnapshot(
  projectGuid,
  projectPath,
  sourcePath,
  snapshotId,
  stagingDir,
) {
  const id = normalizeSnapshotId(snapshotId);
  if (!id || !sourcePath || !stagingDir) return null;
  const guid = normalizeProjectGuid(projectGuid) || activeProjectGuid;
  if (!guid) return null;
  return mainWorker.call("verifyAndRegisterStagedSnapshot", {
    projectGuid: guid,
    projectPath: typeof (projectPath || activeProjectPath) === "string"
      ? projectPath || activeProjectPath
      : "",
    sourcePath,
    snapshotId: id,
    stagingDir,
    activeProjectGuid,
  });
}

let startupStagingMaintenancePromise = null;

function startMediaStagingMaintenanceOnStartup() {
  if (!startupStagingMaintenancePromise) {
    if (quitCleanupStarted) return Promise.resolve();
    startupStagingMaintenancePromise = maintainMediaStagingIndexOnStartup().catch((err) => {
      console.error("media staging index maintenance failed:", err);
    });
  }
  return startupStagingMaintenancePromise;
}

async function maintainMediaStagingIndexOnStartup() {
  await mainWorker.call("maintainMediaStagingIndexOnStartup", {
    stagingDir: mediaStagingDir(),
  });
}

/**
 * Reconcile one project's queue refs in the utilityProcess worker. Staged files
 * are deleted only after the index confirms no project guid still references the snapshot.
 */
async function reconcileStagingForProject({
  projectGuid,
  projectPath,
  queue,
  protectedSnapshotIds,
  detectProtected = true,
}) {
  startMediaStagingMaintenanceOnStartup();
  await mainWorker.call("reconcileStagingForProject", {
    projectGuid,
    projectPath: typeof (projectPath || activeProjectPath) === "string"
      ? projectPath || activeProjectPath
      : "",
    queue: normalizeQueueForWorkerStaging(queue),
    protectedSnapshotIds,
    detectProtected,
    stagingDir: mediaStagingDir(),
    activeProjectGuid,
  });
}

/** Reconcile all touched projects before quit and remove eligible cache files. */
async function cleanupMediaStagingDir() {
  const autosaveSnapshot = await loadAutosaveProjectSnapshotFromSettings();
  const projectPath =
    typeof autosaveSnapshot?.projectPath === "string"
      ? autosaveSnapshot.projectPath
      : activeProjectPath;
  const projectGuid =
    projectGuidFromSnapshot(autosaveSnapshot) || activeProjectGuid;
  try {
    await mainWorker.call("cleanupMediaStagingDir", {
      projectGuid,
      projectPath,
      queue: normalizeQueueForWorkerStaging(autosaveSnapshot?.mediaQueue),
      autosave: Boolean(autosaveSnapshot),
      activeProjectGuid,
      stagingDir: mediaStagingDir(),
    });
  } catch (err) {
    console.error("Failed to reconcile media staging files on quit:", err);
  }
  stagingCapabilityCache.clear();
  if (autosaveSnapshot && autosaveSnapshot !== activeProjectSnapshot) {
    await cleanupExtractedProjectMediaOffThread(autosaveSnapshot).catch(() => {});
  }
}

async function handleCleanupProjectStaging(_, payload = {}) {
  const projectPath =
    typeof payload?.projectPath === "string" ? payload.projectPath : activeProjectPath;
  const projectGuid = normalizeProjectGuid(payload?.projectGuid) || activeProjectGuid;
  const queue = Array.isArray(payload?.mediaQueue) ? payload.mediaQueue : [];
  await reconcileStagingForProject({
    projectGuid,
    projectPath,
    queue,
    detectProtected: true,
  });
  return { ok: true };
}

function decodeMountPath(value) {
  return String(value || "").replace(/\\([0-7]{3})/g, (_match, octal) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

function pathWithinMount(filePath, mountPoint) {
  const normalizedPath = path.resolve(filePath);
  const normalizedMount = path.resolve(mountPoint);
  if (normalizedMount === path.parse(normalizedMount).root) return true;
  return (
    normalizedPath === normalizedMount ||
    normalizedPath.startsWith(`${normalizedMount}${path.sep}`)
  );
}

async function linuxFilesystemTypeForPath(filePath) {
  let mountinfo = "";
  try {
    mountinfo = await readFile("/proc/self/mountinfo", "utf8");
  } catch {
    return null;
  }
  const resolvedPath = path.resolve(filePath);
  let best = null;
  for (const line of mountinfo.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split(" ");
    const separatorIndex = parts.indexOf("-");
    if (separatorIndex < 0 || separatorIndex + 1 >= parts.length) continue;
    const mountPoint = decodeMountPath(parts[4]);
    if (!pathWithinMount(resolvedPath, mountPoint)) continue;
    if (!best || mountPoint.length > best.mountPoint.length) {
      best = {
        mountPoint,
        filesystem: parts[separatorIndex + 1],
      };
    }
  }
  return best?.filesystem || null;
}

async function filesystemTypeForPath(filePath) {
  if (process.platform === "linux") {
    return linuxFilesystemTypeForPath(filePath);
  }
  return null;
}

function stagingCapabilityPayload(tier, reason, filesystem, stagingDir) {
  return {
    tier,
    reason,
    filesystem: filesystem || null,
    stagingDir,
  };
}

const stagingCapabilityProbes = new Map();

async function canReflinkOnMount(stagingDir) {
  const probeId = `${process.pid}-${randomUUID()}`;
  const probeSrc = path.join(stagingDir, `.ems-reflink-probe-${probeId}-src`);
  const probeDst = path.join(stagingDir, `.ems-reflink-probe-${probeId}-dst`);
  await writeFile(probeSrc, "x");
  try {
    // Match ensureStagedMediaFile: FICLONE works on ZFS/XFS/Btrfs/APFS but
    // FICLONE_FORCE returns ENOTSUP on some CoW filesystems (notably ZFS).
    await copyFile(
      probeSrc,
      probeDst,
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE,
    );
    return true;
  } catch {
    return false;
  } finally {
    await rm(probeSrc, { force: true }).catch(() => {});
    await rm(probeDst, { force: true }).catch(() => {});
  }
}

async function getSessionMediaStagingCapability() {
  const stagingDir = mediaStagingDir();
  if (process.platform === "win32") {
    return stagingCapabilityPayload("warn-only", "windows", null, stagingDir);
  }
  await mkdir(stagingDir, { recursive: true });
  const stagingRealPath = await realpath(stagingDir).catch(() => stagingDir);
  const stagingInfo = await stat(stagingRealPath);
  const filesystem = await filesystemTypeForPath(stagingRealPath);
  const supported = COW_FSTYPES_BY_PLATFORM[process.platform];
  if (!supported || !supported.has(filesystem)) {
    return stagingCapabilityPayload(
      "warn-only",
      "unsupported-filesystem",
      filesystem,
      stagingDir,
    );
  }
  const cacheKey = `${stagingInfo.dev}:${filesystem}`;
  await startMediaStagingMaintenanceOnStartup();
  if (!stagingCapabilityCache.has(cacheKey)) {
    let probe = stagingCapabilityProbes.get(cacheKey);
    if (!probe) {
      probe = canReflinkOnMount(stagingDir).then((result) => {
        stagingCapabilityCache.set(cacheKey, result);
        return result;
      }).finally(() => {
        stagingCapabilityProbes.delete(cacheKey);
      });
      stagingCapabilityProbes.set(cacheKey, probe);
    }
    await probe;
  }
  if (!stagingCapabilityCache.get(cacheKey)) {
    return stagingCapabilityPayload(
      "warn-only",
      "reflink-unsupported",
      filesystem,
      stagingDir,
    );
  }
  return stagingCapabilityPayload("full", null, filesystem, stagingDir);
}

async function getItemMediaStagingCapability(sourcePath) {
  const sessionCapability = await getSessionMediaStagingCapability();
  if (sessionCapability.tier !== "full") return sessionCapability;
  let sourceRealPath;
  let stagingRealPath;
  try {
    sourceRealPath = await realpath(sourcePath);
    stagingRealPath = await realpath(sessionCapability.stagingDir);
  } catch {
    return stagingCapabilityPayload(
      "warn-only",
      "unsupported-filesystem",
      sessionCapability.filesystem,
      sessionCapability.stagingDir,
    );
  }
  const [sourceInfo, stagingInfo] = await Promise.all([
    stat(sourceRealPath),
    stat(stagingRealPath),
  ]);
  const sourceFilesystem = await filesystemTypeForPath(sourceRealPath);
  const supported = COW_FSTYPES_BY_PLATFORM[process.platform];
  if (!supported || !supported.has(sourceFilesystem)) {
    return stagingCapabilityPayload(
      "warn-only",
      "unsupported-filesystem",
      sourceFilesystem,
      sessionCapability.stagingDir,
    );
  }
  if (sourceInfo.dev !== stagingInfo.dev) {
    return stagingCapabilityPayload(
      "warn-only",
      "cross-device",
      sourceFilesystem,
      sessionCapability.stagingDir,
    );
  }
  return stagingCapabilityPayload(
    "full",
    null,
    sourceFilesystem,
    sessionCapability.stagingDir,
  );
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

async function ensureStagedMediaFile(
  sourcePath,
  snapshotId,
  capability,
  projectPath = activeProjectPath,
  projectGuid = activeProjectGuid,
) {
  return mainWorker.call("ensureStagedMediaFile", {
    sourcePath,
    snapshotId,
    stagingDir: capability.stagingDir,
    projectPath,
    projectGuid,
    activeProjectGuid,
  });
}

function requestedLiveSourceStrategy(filePath, type, liveSource) {
  if (liveSource?.mode === "packaged") return "reference";
  return filePath || type ? "snapshot" : "reference";
}

function liveSourceModeForPin(liveSource) {
  return liveSource?.mode === "packaged" ? "packaged" : "linked";
}

function activePinnedSnapshotId(liveSource) {
  return normalizeSnapshotId(liveSource?.snapshotId || liveSource?.pinnedFileHash);
}

function pinnedModifiedTimeIso(liveSource, stagedStat = null) {
  if (Number.isFinite(liveSource?.pinnedMtimeMs)) {
    return new Date(liveSource.pinnedMtimeMs).toISOString();
  }
  if (stagedStat) return mediaFileMtimeIso(stagedStat);
  return undefined;
}

async function stagedSnapshotFileExists(stagingDir, sourcePath, snapshotId) {
  const stagedPath = stagedMediaPathForSnapshot(stagingDir, sourcePath, snapshotId);
  try {
    const info = await stat(stagedPath);
    return info.isFile() ? { stagedPath, info } : null;
  } catch {
    return null;
  }
}

function buildLinkedSnapshotPinResult(
  rawPath,
  sourcePath,
  snapshotId,
  capability,
  opts = {},
) {
  const previousLiveSource =
    opts.previousLiveSource && typeof opts.previousLiveSource === "object"
      ? opts.previousLiveSource
      : {};
  const stagedStat = opts.stagedStat || null;
  const pinnedMtimeMs = Number.isFinite(opts.pinnedMtimeMs)
    ? opts.pinnedMtimeMs
    : stagedStat?.mtimeMs ?? null;
  const pinnedSizeBytes = Number.isFinite(opts.pinnedSizeBytes)
    ? opts.pinnedSizeBytes
    : stagedStat?.size ?? null;
  const resolvedPath =
    typeof opts.resolvedPath === "string" && opts.resolvedPath.length > 0
      ? opts.resolvedPath
      : stagedMediaPathForSnapshot(capability.stagingDir, sourcePath, snapshotId);
  return {
    path: rawPath,
    ...baselineFileHashFields(snapshotId),
    sizeBytes: pinnedSizeBytes,
    modifiedTime: pinnedModifiedTimeIso({ pinnedMtimeMs }, stagedStat),
    liveSource: {
      mode: "linked",
      strategy: "snapshot",
      stagingTier: capability.tier,
      originalPath: previousLiveSource.originalPath || rawPath,
      snapshotId,
      pinnedMtimeMs,
      pinnedSizeBytes,
      pinnedFileHash: snapshotId,
      previousSnapshotId:
        normalizeSnapshotId(opts.previousSnapshotId) ||
        normalizeSnapshotId(previousLiveSource.previousSnapshotId) ||
        null,
      reason: typeof opts.reason === "string" ? opts.reason : null,
    },
    resolvedPath,
  };
}

/** Reuse an existing staged clone when the operator kept an older pinned version. */
async function tryResolvePreservedStagedPin({
  sourcePath,
  rawPath,
  previousLiveSource,
  capability,
  diskVersion,
  forceRefresh,
  projectPath = activeProjectPath,
  projectGuid = activeProjectGuid,
}) {
  if (forceRefresh) return null;
  const pinnedSnapshotId = activePinnedSnapshotId(previousLiveSource);
  if (!pinnedSnapshotId || capability.tier !== "full") return null;
  if (diskVersion.fileHash.toLowerCase() === pinnedSnapshotId) return null;

  const staged = await verifyAndRegisterStagedSnapshot(
    projectGuid,
    projectPath,
    sourcePath,
    pinnedSnapshotId,
    capability.stagingDir,
  );
  if (!staged) return null;

  return buildLinkedSnapshotPinResult(rawPath, sourcePath, pinnedSnapshotId, capability, {
    previousLiveSource,
    stagedStat: staged.info,
    resolvedPath: staged.stagedPath,
    pinnedMtimeMs: Number.isFinite(previousLiveSource.pinnedMtimeMs)
      ? previousLiveSource.pinnedMtimeMs
      : staged.info.mtimeMs,
    pinnedSizeBytes: Number.isFinite(previousLiveSource.pinnedSizeBytes)
      ? previousLiveSource.pinnedSizeBytes
      : staged.info.size,
  });
}

async function pinMediaSource(payload = {}) {
  startMediaStagingMaintenanceOnStartup();
  const rawPath =
    typeof payload?.path === "string"
      ? payload.path
      : typeof payload?.originalPath === "string"
        ? payload.originalPath
        : "";
  if (!rawPath || isRemoteMediaPath(rawPath) || isVirtualMediaPath(rawPath)) {
    return null;
  }
  const sourcePath = localFileSystemPathFromMediaPath(rawPath);
  const type = typeof payload?.type === "string" ? payload.type : "";
  const previousLiveSource =
    payload?.liveSource && typeof payload.liveSource === "object"
      ? payload.liveSource
      : {};
  const mode = liveSourceModeForPin(previousLiveSource);
  const requestedStrategy = requestedLiveSourceStrategy(
    sourcePath,
    type,
    previousLiveSource,
  );
  let forceRefresh = payload?.forceRefresh === true;
  const preservePreviousSnapshot = payload?.preservePreviousSnapshot === true;
  const verifyStagedPin = payload?.verifyStagedPin === true;
  const projectPath =
    typeof payload?.projectPath === "string" ? payload.projectPath : activeProjectPath;
  const projectGuid = normalizeProjectGuid(payload?.projectGuid) || activeProjectGuid;

  const existingSnapshotId = activePinnedSnapshotId(previousLiveSource);
  if (
    mode === "linked" &&
    requestedStrategy === "snapshot" &&
    !forceRefresh &&
    existingSnapshotId &&
    previousLiveSource.stagingTier === "full"
  ) {
    const sessionCapability = await getSessionMediaStagingCapability();
    if (sessionCapability.tier === "full") {
      const staged = await verifyAndRegisterStagedSnapshot(
        projectGuid,
        projectPath,
        sourcePath,
        existingSnapshotId,
        sessionCapability.stagingDir,
      );
      if (staged) {
        return buildLinkedSnapshotPinResult(
          rawPath,
          sourcePath,
          existingSnapshotId,
          sessionCapability,
          {
            previousLiveSource,
            stagedStat: staged.info,
            resolvedPath: staged.stagedPath,
            pinnedMtimeMs: Number.isFinite(previousLiveSource.pinnedMtimeMs)
              ? previousLiveSource.pinnedMtimeMs
              : staged.info.mtimeMs,
            pinnedSizeBytes: Number.isFinite(previousLiveSource.pinnedSizeBytes)
              ? previousLiveSource.pinnedSizeBytes
              : staged.info.size,
          },
        );
      }
    }
  }

  const version = await computeMediaVersion(sourcePath);

  if (mode === "packaged") {
    return {
      path: rawPath,
      ...baselineFileHashFields(version.fileHash),
      sizeBytes: version.sizeBytes,
      modifiedTime: version.modifiedTime,
      liveSource: {
        mode: "packaged",
        strategy: "reference",
        stagingTier: "full",
        originalPath: previousLiveSource.originalPath || rawPath,
        snapshotId: null,
        pinnedMtimeMs: version.mtimeMs,
        pinnedSizeBytes: version.sizeBytes,
        pinnedFileHash: version.fileHash,
        previousSnapshotId: null,
        reason: null,
      },
      resolvedPath: sourcePath,
    };
  }

  let capability = await getItemMediaStagingCapability(sourcePath);
  let strategy = requestedStrategy;
  let snapshotId = null;
  let resolvedPath = sourcePath;
  let previousSnapshotId =
    preservePreviousSnapshot && typeof previousLiveSource.previousSnapshotId === "string"
      ? previousLiveSource.previousSnapshotId
      : null;

  if (requestedStrategy === "snapshot" && capability.tier === "full") {
    const preservedPin = await tryResolvePreservedStagedPin({
      sourcePath,
      rawPath,
      previousLiveSource,
      capability,
      diskVersion: version,
      forceRefresh,
      projectPath,
      projectGuid,
    });
    if (preservedPin) {
      return preservedPin;
    }

    const pinnedSnapshotId = activePinnedSnapshotId(previousLiveSource);
    if (!forceRefresh && pinnedSnapshotId) {
      const staged = await stagedSnapshotFileExists(
        capability.stagingDir,
        sourcePath,
        pinnedSnapshotId,
      );
      if (!staged) {
        if (pinnedSnapshotId === version.fileHash.toLowerCase()) {
          resolvedPath = await ensureStagedMediaFile(
            sourcePath,
            pinnedSnapshotId,
            capability,
            projectPath,
            projectGuid,
          );
          return buildLinkedSnapshotPinResult(
            rawPath,
            sourcePath,
            pinnedSnapshotId,
            capability,
            {
              previousLiveSource,
              resolvedPath,
              pinnedMtimeMs: version.mtimeMs,
              pinnedSizeBytes: version.sizeBytes,
            },
          );
        }
        if (verifyStagedPin) {
          console.warn(
            "Staged keep-old pin missing on restore; reloading linked source:",
            rawPath,
          );
          forceRefresh = true;
          previousSnapshotId = preservePreviousSnapshot ? pinnedSnapshotId : null;
        }
      }
    }

    try {
      resolvedPath = await ensureStagedMediaFile(
        sourcePath,
        version.fileHash,
        capability,
        projectPath,
        projectGuid,
      );
      snapshotId = version.fileHash;
      if (
        typeof previousLiveSource.snapshotId === "string" &&
        previousLiveSource.snapshotId.length > 0 &&
        previousLiveSource.snapshotId !== snapshotId &&
        preservePreviousSnapshot
      ) {
        previousSnapshotId = previousLiveSource.snapshotId;
        await registerSessionStagedSnapshot(projectGuid, projectPath, previousSnapshotId);
      }
    } catch (err) {
      console.error("Failed to stage media source; falling back to warn-only:", err);
      capability = {
        ...capability,
        tier: "warn-only",
        reason: err?.code || "reflink-unsupported",
      };
      strategy = "reference";
      snapshotId = null;
      resolvedPath = sourcePath;
    }
  } else if (capability.tier !== "full") {
    strategy = "reference";
  }

  return {
    path: rawPath,
    ...baselineFileHashFields(version.fileHash),
    sizeBytes: version.sizeBytes,
    modifiedTime: version.modifiedTime,
    liveSource: {
      mode: "linked",
      strategy,
      stagingTier: capability.tier,
      originalPath: previousLiveSource.originalPath || rawPath,
      snapshotId,
      pinnedMtimeMs: version.mtimeMs,
      pinnedSizeBytes: version.sizeBytes,
      pinnedFileHash: version.fileHash,
      previousSnapshotId,
      reason: capability.reason,
    },
    resolvedPath,
  };
}

async function resolveStagedMediaPath(payload = {}) {
  startMediaStagingMaintenanceOnStartup();
  if (typeof payload === "string") {
    return localFileSystemPathFromMediaPath(payload);
  }
  const liveSource =
    payload?.liveSource && typeof payload.liveSource === "object"
      ? payload.liveSource
      : {};
  const rawPath =
    typeof payload?.path === "string"
      ? payload.path
      : typeof liveSource.originalPath === "string"
        ? liveSource.originalPath
        : "";
  const projectPath =
    typeof payload?.projectPath === "string" ? payload.projectPath : activeProjectPath;
  const projectGuid = normalizeProjectGuid(payload?.projectGuid) || activeProjectGuid;
  if (!rawPath || isRemoteMediaPath(rawPath) || isVirtualMediaPath(rawPath)) return rawPath;
  const sourcePath = localFileSystemPathFromMediaPath(rawPath);
  if (
    liveSource.mode === "linked" &&
    liveSource.strategy === "snapshot" &&
    liveSource.stagingTier === "full" &&
    typeof liveSource.snapshotId === "string" &&
    liveSource.snapshotId.length > 0
  ) {
    const capability = await getSessionMediaStagingCapability();
    const pinnedSnapshotId = activePinnedSnapshotId(liveSource);
    if (!pinnedSnapshotId) return sourcePath;
    const staged = await verifyAndRegisterStagedSnapshot(
      projectGuid,
      projectPath,
      sourcePath,
      pinnedSnapshotId,
      capability.stagingDir,
    );
    if (staged) {
      return staged.stagedPath;
    }

    let diskVersion = null;
    try {
      diskVersion = await computeMediaVersion(sourcePath);
    } catch {
      return sourcePath;
    }
    if (diskVersion.fileHash.toLowerCase() === pinnedSnapshotId) {
      try {
        return await ensureStagedMediaFile(
          sourcePath,
          pinnedSnapshotId,
          capability,
          projectPath,
          projectGuid,
        );
      } catch {
        return sourcePath;
      }
    }

    // Staged keep-old bytes are gone — read from the linked source instead of ENOENT.
    return sourcePath;
  }
  return sourcePath;
}

async function handleGetMediaStagingCapability(_, payload = {}) {
  const sourceCandidate =
    typeof payload === "string"
      ? payload
      : typeof payload?.path === "string"
        ? payload.path
        : "";
  const sourcePath = sourceCandidate
    ? localFileSystemPathFromMediaPath(sourceCandidate)
    : "";
  if (sourcePath) return getItemMediaStagingCapability(sourcePath);
  return getSessionMediaStagingCapability();
}

async function handlePinMediaSource(_, payload) {
  return pinMediaSource(payload);
}

async function handleResolveStagedMediaPath(_, payload) {
  const resolved = await resolveStagedMediaPath(payload);
  if (typeof resolved === "string" && isEmsMediaEligiblePath(resolved)) {
    emsMediaPathRegistry.registerPath(resolved);
  }
  return resolved;
}

async function handleApproveMediaRefresh(_, payload) {
  return pinMediaSource({ ...(payload || {}), forceRefresh: true });
}

async function handleRollbackMediaRefresh(_, payload = {}) {
  const liveSource =
    payload?.liveSource && typeof payload.liveSource === "object"
      ? payload.liveSource
      : null;
  if (
    !liveSource ||
    liveSource.strategy !== "snapshot" ||
    typeof liveSource.previousSnapshotId !== "string" ||
    liveSource.previousSnapshotId.length === 0
  ) {
    return null;
  }
  return {
    liveSource: {
      ...liveSource,
      snapshotId: liveSource.previousSnapshotId,
      previousSnapshotId:
        typeof liveSource.snapshotId === "string" ? liveSource.snapshotId : null,
      pinnedFileHash: liveSource.previousSnapshotId,
    },
  };
}

async function handleReadMediaOriginalBytes(_, payload = {}) {
  const rawPath =
    typeof payload === "string"
      ? payload
      : typeof payload?.originalPath === "string"
        ? payload.originalPath
        : typeof payload?.path === "string"
          ? payload.path
          : "";
  const buf = await readFile(localFileSystemPathFromMediaPath(rawPath));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function handleRegisterMediaWatches(_, items) {
  return mediaWatcher.sync(items);
}

async function handleGenerateVideoPoster(_, filePath) {
  let localPath;
  try {
    localPath = localFileSystemPathFromMediaPath(filePath);
  } catch {
    return { ok: false, code: "invalid_request" };
  }
  return generateVideoPoster(localPath, videoPosterOptions);
}

async function handleCheckMediaPathsExist(_, paths) {
  if (!Array.isArray(paths)) return [];
  const out = [];
  for (const p of paths) {
    if (typeof p !== "string" || p.length === 0) {
      out.push({ path: p, exists: false });
      continue;
    }
    if (/^(https?|m3u8|mpd|blob):/i.test(p)) {
      out.push({ path: p, exists: true });
      continue;
    }
    let fsPath;
    try {
      fsPath = localFileSystemPathFromMediaPath(p);
    } catch {
      out.push({ path: p, exists: false });
      continue;
    }
    try {
      const info = await stat(fsPath);
      out.push({ path: p, exists: info.isFile() });
    } catch {
      out.push({ path: p, exists: false });
    }
  }
  return out;
}

function isRemoteMediaPath(p) {
  return typeof p === "string" && /^(https?|m3u8|mpd|blob):/i.test(p);
}

function isVirtualMediaPath(p) {
  return typeof p === "string" && /^(bible|song):\/\//i.test(p);
}

async function handleComputeMediaBaselines(_, paths) {
  if (!Array.isArray(paths)) return [];
  const entries = paths.map((p) => {
    if (typeof p === "string" && isEmsMediaUrl(p.trim())) {
      try {
        return { path: p, fsPath: localFileSystemPathFromMediaPath(p) };
      } catch {
        return { path: p };
      }
    }
    return { path: p };
  });
  return mainWorker.call("computeMediaBaselines", { entries });
}

// Classify each item against its stored baseline {sizeBytes, modifiedTime, fileHash}.
// Status is one of: ok | missing | changed | unverifiable.
// Strategy: compare size+mtime first (cheap); hash with XXH3 only when metadata
// drifted and a baseline fingerprint exists.
async function handlePreflightCheckMedia(_, items) {
  if (!Array.isArray(items)) return [];
  const normalizedItems = items.map((raw) => {
    if (!raw || typeof raw !== "object") return raw;
    const p = typeof raw.path === "string" ? raw.path : "";
    if (!p || !isEmsMediaUrl(p.trim())) return raw;
    try {
      return {
        ...raw,
        resolvedFsPath: localFileSystemPathFromMediaPath(p),
      };
    } catch {
      return raw;
    }
  });
  return mainWorker.call("preflightCheckMedia", { items: normalizedItems });
}

function wireMainWindowCloseAutosave(mainWindow) {
  const CLOSE_AUTOSAVE_IDLE_TIMEOUT_MS = 30000;
  const MAX_STALLED_ACTIVE_SAVE_EXTENSIONS = 10;
  const contents = mainWindow.webContents;
  allowMainWindowClose = false;
  if (typeof acknowledgeAutosaveOnClose !== "undefined") {
    acknowledgeAutosaveOnClose = false;
  }
  let closeRequestInProgress = false;
  let rendererGone = false;
  const onWindowRendererGone = () => {
    rendererGone = true;
  };
  contents?.on?.("render-process-gone", onWindowRendererGone);
  mainWindow.once?.("closed", () => {
    if (contents && !contents.isDestroyed?.()) {
      contents.removeListener?.("render-process-gone", onWindowRendererGone);
    }
  });

  const requestAutosave = () => {
    if (
      rendererGone ||
      mainWindow.isDestroyed?.() ||
      !contents ||
      contents.isDestroyed?.() ||
      contents.isCrashed?.()
    ) {
      return Promise.resolve({ ok: false, error: "The control window stopped responding while saving." });
    }
    return new Promise((resolve) => {
      const requestId = randomUUID();
      let settled = false;
      let timer = null;
      let timerGeneration = 0;
      let stalledActiveSaveExtensions = 0;
      const onActivity = (sender) => {
        if (sender === contents) resetTimer();
      };
      const onAutosaveProgress = (event, payload) => {
        if (event.sender !== contents || payload?.requestId !== requestId) return;
        resetTimer();
      };
      const onRenderProcessGone = () => {
        rendererGone = true;
        finish({ ok: false, error: "The control window stopped responding while saving." });
      };
      const onClosed = () => {
        finish({ ok: false, error: "The window closed before saving finished." });
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        timerGeneration += 1;
        clearTimeout(timer);
        ipcMain.removeListener("app-close-autosave-complete", onAutosaveComplete);
        ipcMain.removeListener("app-close-autosave-progress", onAutosaveProgress);
        if (typeof closeAutosaveActivityListeners !== "undefined") {
          closeAutosaveActivityListeners.delete(onActivity);
        }
        if (contents && !contents.isDestroyed?.()) {
          contents.removeListener?.("render-process-gone", onRenderProcessGone);
        }
        if (!mainWindow.isDestroyed?.()) {
          mainWindow.removeListener?.("closed", onClosed);
        }
        resolve(result);
      };
      const resetTimer = ({ fromStallExtension = false } = {}) => {
        if (settled) return;
        if (!fromStallExtension) stalledActiveSaveExtensions = 0;
        const currentGeneration = ++timerGeneration;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (currentGeneration !== timerGeneration) return;
          if (
            typeof hasActiveProjectSave === "function" &&
            hasActiveProjectSave(contents) &&
            stalledActiveSaveExtensions < MAX_STALLED_ACTIVE_SAVE_EXTENSIONS
          ) {
            stalledActiveSaveExtensions += 1;
            resetTimer({ fromStallExtension: true });
            return;
          }
          finish({ ok: false, error: "The save did not finish within 30 seconds." });
        }, CLOSE_AUTOSAVE_IDLE_TIMEOUT_MS);
      };
      const onAutosaveComplete = (event, result) => {
        if (event.sender !== contents || result?.requestId !== requestId) return;
        finish(result?.ok === true
          ? { ok: true, skipped: result?.skipped === true }
          : { ok: false, error: result?.error || "The project could not be saved." });
      };
      ipcMain.on("app-close-autosave-complete", onAutosaveComplete);
      ipcMain.on("app-close-autosave-progress", onAutosaveProgress);
      if (typeof closeAutosaveActivityListeners !== "undefined") {
        closeAutosaveActivityListeners.add(onActivity);
      }
      contents?.once?.("render-process-gone", onRenderProcessGone);
      mainWindow.once?.("closed", onClosed);
      resetTimer();
      try {
        contents.send("app-close-autosave-requested", requestId);
      } catch (error) {
        finish({ ok: false, error: error?.message || String(error) });
      }
    });
  };

  const finishClose = (acknowledge = false) => {
    if (typeof acknowledgeAutosaveOnClose !== "undefined") {
      acknowledgeAutosaveOnClose = acknowledge === true;
    }
    allowMainWindowClose = true;
    if (!mainWindow.isDestroyed()) mainWindow.close();
  };

  mainWindow.on("close", (event) => {
    if (allowMainWindowClose) return;
    if (!contents || contents.isDestroyed?.()) return;
    if (contents.isLoadingMainFrame?.()) return;
    event.preventDefault();
    if (closeRequestInProgress) return;
    closeRequestInProgress = true;
    void (async () => {
      while (!mainWindow.isDestroyed()) {
        const result = await requestAutosave();
        if (mainWindow.isDestroyed()) return;
        if (result.ok) {
          finishClose(result.skipped !== true);
          return;
        }
        const choice = await dialog.showMessageBox(mainWindow, {
          type: "warning",
          title: "Project save failed",
          message: "The current project could not be saved before closing.",
          detail: result.error,
          buttons: ["Retry Save", "Cancel Close", "Exit Without Saving"],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (mainWindow.isDestroyed()) return;
        if (choice.response === 0) continue;
        if (choice.response === 2) finishClose(false);
        return;
      }
    })().catch((error) => {
      console.error("Could not complete the close autosave flow:", error);
    }).finally(() => {
      closeRequestInProgress = false;
    });
  });
}

function createPreflightDialogWindow(parentWindow, payload) {
  return new Promise((resolve) => {
    if (preflightDialogWindow && !preflightDialogWindow.isDestroyed()) {
      if (!preflightDialogWindow.webContents.isDestroyed()) {
        preflightDialogWindow.focus();
        preflightDialogWindow.webContents.focus();
        resolve("dismiss");
        return;
      }
      preflightDialogWindow = null;
    }

    const changedCount = Array.isArray(payload?.changedItems)
      ? payload.changedItems.length
      : 0;
    const missingCount = Array.isArray(payload?.missingItems)
      ? payload.missingItems.length
      : 0;
    const rowCount = changedCount + missingCount;
    const sectionCount =
      (changedCount > 0 ? 1 : 0) + (missingCount > 0 ? 1 : 0);
    // Base height fits header + intro + one section title + one row + OK without scrolling.
    const dialogHeight = Math.min(
      680,
      Math.max(420, 340 + sectionCount * 36 + rowCount * 58),
    );

    const dialogWindow = new BrowserWindow({
      parent: parentWindow,
      modal: true,
      width: 520,
      height: dialogHeight,
      minWidth: 420,
      minHeight: 420,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      transparent: true,
      acceptFirstMouse: true,
      show: false,
      skipTaskbar: true,
      title: "Media Preflight",
      backgroundColor: "#00000000",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        v8CacheOptions: "bypassHeatCheck",
        devTools: isDevMode,
        preload: path.join(derivedSrcDir, "dialogs", "preflight_dialog_preload.min.mjs"),
      },
    });

    preflightDialogWindow = dialogWindow;
    dialogWindow.webContents.ipc.once(PREFLIGHT_DIALOG_IPC_CHANNEL, (_event, action) => {
      if (preflightDialogWindow !== dialogWindow || dialogWindow.isDestroyed()) return;
      const normalizedAction =
        ["reload", "keep", "ok", "relink", "recheck"].includes(action) || /^locate:\d+$/.test(action)
          ? action
          : "dismiss";
      resolve(normalizedAction);
      dialogWindow.close();
    });
    dialogWindow.once("closed", () => {
      if (preflightDialogWindow === dialogWindow) preflightDialogWindow = null;
      resolve("dismiss");
    });

    bindDialogHelp(dialogWindow, "projects");
    void loadDialogPage(dialogWindow, appPageUrl("derived/src/dialogs/preflight_dialog.prod.html"), contents =>
      contents.executeJavaScript(`window.preflightDialog.render(${JSON.stringify(payload ?? {})});`),
    );

    dialogWindow.once("ready-to-show", () => {
      if (preflightDialogWindow !== dialogWindow || dialogWindow.isDestroyed() || !parentWindow || parentWindow.isDestroyed()) {
        return;
      }
      const parentBounds = parentWindow.getBounds();
      const w = 520;
      const h = dialogHeight;
      const x = Math.round(parentBounds.x + (parentBounds.width - w) / 2);
      const y = Math.round(parentBounds.y + (parentBounds.height - h) / 2);
      dialogWindow.setBounds({ x, y, width: w, height: h });
      dialogWindow.show();
      dialogWindow.focus();
      if (!dialogWindow.webContents.isDestroyed()) {
        dialogWindow.webContents.focus();
      }
    });

    dialogWindow.webContents.setWindowOpenHandler(({ url }) => {
      openSafeExternalUrl(url);
      return { action: "deny" };
    });
  });
}

async function handleShowPreflightSummaryDialog(event, opts = {}) {
  const mainWindow = BrowserWindow.fromWebContents(event.sender);
  if (!mainWindow || mainWindow.isDestroyed()) return "dismiss";
  const changedItems = Array.isArray(opts?.changedItems) ? opts.changedItems : [];
  const missingItems = Array.isArray(opts?.missingItems) ? opts.missingItems : [];
  const actionMode =
    opts?.actionMode === "choice" || opts?.actionMode === "reload-only"
      ? opts.actionMode
      : "ok";
  if (changedItems.length === 0 && missingItems.length === 0) return "ok";
  return createPreflightDialogWindow(mainWindow, {
    changedItems,
    missingItems,
    actionMode,
  });
}

let easyWorshipPrompt = null;
let easyWorshipPromptDismissed = false;
let easyWorshipLoadPending = false;

async function requestInstalledEasyWorshipBibles(event) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new Error("EasyWorship discovery requires the control window");
  }
  if (easyWorshipPrompt) return easyWorshipPrompt;
  const approved = readSettings()[USE_INSTALLED_EASYWORSHIP_KEY] === true;
  if (easyWorshipPromptDismissed || (approved && !easyWorshipLoadPending)) return;
  easyWorshipPrompt = (async () => {
    if (!approved) {
      if (!await bibleRpcClient.call("bible.hasEasyWorshipInstallation")) return;
      const choice = await handleShowRendererMessageBox(event, {
        type: "question",
        title: "EasyWorship Bibles",
        message: "Use EasyWorship Bibles?",
        detail: "EMS can read EasyWorship Bibles from this computer, including its configured Bible folders. Enable this option if you have permission to use those translations in EMS.",
        buttons: ["Not Now", "Use Bibles"],
        defaultId: 1,
        cancelId: 0,
      });
      if (choice.response !== 1) {
        easyWorshipPromptDismissed = true;
        return;
      }
      easyWorshipLoadPending = true;
      await writeSettings({ [USE_INSTALLED_EASYWORSHIP_KEY]: true });
    }
    await bibleRpcClient.call("bible.loadInstalledEasyWorship");
    easyWorshipLoadPending = false;
  })().finally(() => { easyWorshipPrompt = null; });
  return easyWorshipPrompt;
}

async function handleBibleRPC(event, method, params = []) {
  const isMainFrame = Boolean(event?.senderFrame && event.senderFrame === event?.sender?.mainFrame);
  const isCopyrightSender =
    isMainFrame &&
    Boolean(copyrightWindow && !copyrightWindow.isDestroyed() && event.sender === copyrightWindow.webContents);
  const isPrivilegedSender =
    isMainFrame &&
    ((win && !win.isDestroyed() && event.sender === win.webContents) ||
      (preferencesWindow && !preferencesWindow.isDestroyed() && event.sender === preferencesWindow.webContents) ||
      (isCopyrightSender && method === "bible.openAttributionUrl"));
  return bibleService.handleRpc(method, params, { isPrivilegedSender });
}
// Song files are parsed and written one at a time by the sidecar (see
// songs-rpc/main.go), so a batch of N files can legitimately take much longer
// than a single-song RPC call, especially on slower disks/CPUs or when
// antivirus software is scanning each file read. Scale the deadline with the
// batch size instead of using the flat default, so slow machines get enough
// time to finish instead of hitting spurious timeouts partway through.
const IMPORT_TIMEOUT_BASE_MS = 30000;
const IMPORT_TIMEOUT_PER_FILE_MS = 6000;
const IMPORT_TIMEOUT_MAX_MS = 15 * 60 * 1000;

function importFilesTimeoutMs(params) {
  const fileCount = Array.isArray(params?.[0]?.paths) ? params[0].paths.length : 0;
  const scaled = IMPORT_TIMEOUT_BASE_MS + fileCount * IMPORT_TIMEOUT_PER_FILE_MS;
  return Math.min(scaled, IMPORT_TIMEOUT_MAX_MS);
}

async function handleSongsRPC(event, method, params = []) {
  assertControlSender(event);
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new TypeError("Song library commands require the main control frame");
  }
  if (typeof method !== "string" || !method.startsWith("songs.")) {
    throw new Error("Invalid Songs RPC method");
  }
  if (!Array.isArray(params)) {
    throw new Error("Invalid Songs RPC params");
  }
  const timeoutMs = method === "songs.importFiles" ? importFilesTimeoutMs(params) : undefined;
  return songsRpcClient.call(method, params, { timeoutMs });
}

function boundedDialogText(value, maxLength) {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

async function handleShowRendererMessageBox(event, input = {}) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) {
    throw new TypeError("Renderer dialogs are accepted only from the control window");
  }
  const type = ["none", "info", "error", "question", "warning"].includes(input.type)
    ? input.type
    : "none";
  const buttons = Array.isArray(input.buttons)
    ? input.buttons.slice(0, 4).map((button) => boundedDialogText(button, 80)).filter(Boolean)
    : [];
  if (buttons.length === 0) buttons.push("OK");
  const maxButtonIndex = buttons.length - 1;
  const defaultId = Math.min(maxButtonIndex, Math.max(0, Number.parseInt(input.defaultId, 10) || 0));
  const cancelId = Math.min(maxButtonIndex, Math.max(0, Number.parseInt(input.cancelId, 10) || 0));
  const result = await dialog.showMessageBox(win, {
    type,
    title: boundedDialogText(input.title, 160) || "EMS Media System",
    message: boundedDialogText(input.message, 2_000) || "EMS Media System",
    detail: boundedDialogText(input.detail, 8_000),
    buttons,
    defaultId,
    cancelId,
    noLink: true,
  });
  return { response: result.response };
}

function setIPC() {
  ipcMain.on("ems-media-register-path", (event, filePath) => {
    // Assigning `event.returnValue` sends the synchronous reply immediately and
    // later assignments are ignored, so compute the answer first and assign it
    // exactly once. (An early `= ""` default made every renderer receive "" and
    // silently fall back to file://, bypassing the stss repair.)
    const sender = event.sender;
    const isOwnedRenderer = [win, mediaWindow, lowerThirdWindow].some(
      (targetWindow) => targetWindow && !targetWindow.isDestroyed() && targetWindow.webContents === sender,
    );
    let url = "";
    if (isOwnedRenderer) {
      try {
        url = emsMediaPathRegistry.registerPath(filePath, { excludeSender: sender }) || "";
      } catch (err) {
        console.error("ems-media path registration failed:", err);
      }
    }
    event.returnValue = url;
  });
  ipcMain.handle("ems-media-register-paths", (event, filePaths) => {
    const sender = event.sender;
    const isOwnedRenderer = [win, mediaWindow, lowerThirdWindow].some(
      (targetWindow) => targetWindow && !targetWindow.isDestroyed() && targetWindow.webContents === sender,
    );
    if (!isOwnedRenderer || !Array.isArray(filePaths)) return [];
    return preRegisterEmsMediaBatch(filePaths.slice(0, 512), {
      prewarmLimit: 16,
      excludeSender: sender,
    });
  });
  ipcMain.handle("get-system-time", getSystemTIme);
  ipcMain.handle("get-platform", getPlatform);
  ipcMain.handle("get-youtube-metadata", handleGetYouTubeMetadata);
  ipcMain.handle("resolve-youtube-stream", handleResolveYouTubeStream);
  ipcMain.handle(
    "commit-youtube-session-mode",
    handleCommitYouTubeSessionMode,
  );
  ipcMain.handle("cancel-youtube-resolution", handleCancelYouTubeResolution);
  ipcMain.handle("reset-youtube-session-mode", handleResetYouTubeSessionMode);
  ipcMain.on("set-mode", handleSetMode);
  ipcMain.handle("get-setting", (event, ...args) => {
    assertControlSender(event);
    return getSetting(event, ...args);
  });
  ipcMain.handle("set-setting", (event, ...args) => {
    assertControlSender(event);
    return setSetting(event, ...args);
  });
  ipcMain.handle("get-all-displays", handleGetAllDisplays);
  ipcMain.handle("identify-displays", (event) => {
    assertControlSender(event);
    clearIdentifyDisplayBadges();
    identifyDisplayBadges = screen.getAllDisplays().map(({ bounds }, index) => {
      const badge = new BrowserWindow({
        x: bounds.x + Math.floor((bounds.width - 220) / 2),
        y: bounds.y + Math.floor((bounds.height - 160) / 2),
        width: 220, height: 160, frame: false, focusable: false, alwaysOnTop: true,
        show: false, skipTaskbar: true, backgroundColor: "#153e75",
        webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
      });
      badge.setIgnoreMouseEvents(true);
      try {
        badge.setAlwaysOnTop(true, "screen-saver");
      } catch {}
      try {
        badge.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      } catch {}
      badge.once("ready-to-show", () => { if (!badge.isDestroyed()) badge.showInactive(); });
      const html = '<body style="margin:0;text-align:center;color:white;font:bold 100px/160px sans-serif">' + (index + 1);
      void badge.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
      return badge;
    });
    identifyDisplayTimer = setTimeout(clearIdentifyDisplayBadges, 4000);
  });
  ipcMain.handle("show-media-files-dialog", handleShowMediaFilesDialog);
  ipcMain.handle("show-background-audio-dialog", handleShowBackgroundAudioDialog);
  ipcMain.handle("media-library:snapshot", (event) => {
    assertControlSender(event);
    return mediaLibrary.snapshot();
  });
  ipcMain.handle("media-library:changes", (event, revision) => {
    assertControlSender(event);
    return mediaLibrary.changesSince(revision);
  });
  ipcMain.handle("media-library:query", async (event, options) => {
    assertControlSender(event);
    const result = await mediaLibrary.query(options);
    const items = Array.isArray(result?.items) ? result.items : Array.isArray(result) ? result : [];
    if (items.length > 0) {
      preRegisterEmsMediaBatch(
        items.map((item) => item?.localPath).filter(Boolean),
        { prewarmLimit: 0 },
      );
    }
    return result;
  });
  ipcMain.handle("media-library:get-item", async (event, itemId) => {
    assertControlSender(event);
    const item = await mediaLibrary.getItem(itemId);
    if (typeof item?.localPath === "string" && isEmsMediaEligiblePath(item.localPath)) {
      emsMediaPathRegistry.registerPath(item.localPath);
    }
    return item;
  });
  ipcMain.handle("media-library:list-folders", (event, sourceId, parentId) => {
    assertControlSender(event);
    return mediaLibrary.listFolders(sourceId, parentId);
  });
  ipcMain.handle("media-library:add-source-dialog", (event, ...args) => {
    assertControlSender(event);
    return handleShowMediaSourceDialog(event, ...args);
  });
  ipcMain.handle("media-library:add-source", (event, folderPath) => {
    assertControlSender(event);
    return mediaLibrary.addSource(folderPath);
  });
  ipcMain.handle("media-library:add-files", (event, filePaths) => {
    assertControlSender(event);
    return mediaLibrary.addFiles(filePaths);
  });
  ipcMain.handle("media-library:add-dropped-paths", (event, paths) => {
    assertControlSender(event);
    return mediaLibrary.addDroppedPaths(paths);
  });
  ipcMain.handle("media-library:remove-source", (event, sourceId) => {
    assertControlSender(event);
    return mediaLibrary.removeSource(sourceId);
  });
  ipcMain.handle("media-library:remove-added-items", (event, itemIds) => {
    assertControlSender(event);
    return mediaLibrary.removeAddedItems(itemIds);
  });
  ipcMain.handle("media-library:remove-missing-items", (event, itemIds) => {
    assertControlSender(event);
    return mediaLibrary.removeMissingItems(itemIds);
  });
  ipcMain.handle("media-library:rescan", (event, sourceId) => {
    assertControlSender(event);
    return sourceId ? mediaLibrary.scanSource(sourceId) : mediaLibrary.refreshAll();
  });
  ipcMain.handle("media-library:record-activity", (event, activity) => {
    assertControlSender(event);
    return mediaLibrary.recordActivity(activity);
  });
  ipcMain.handle("media-library:thumbnail", (event, request) => {
    assertControlSender(event);
    return mediaLibrary.thumbnail(request);
  });
  registerRemoteIpc();
  ipcMain.handle("show-import-song-dialog", handleShowImportSongDialog);
  ipcMain.handle("show-song-import-results-dialog", handleShowSongImportResultsDialog);
  ipcMain.handle("show-renderer-message-box", handleShowRendererMessageBox);
  ipcMain.handle("get-songs-database-path", () => songsRpcClient.databasePath());
  ipcMain.handle("read-file-as-text", (event, ...args) => {
    assertControlSender(event);
    return handleReadFileAsText(event, ...args);
  });
  ipcMain.handle("show-open-project-dialog", handleShowOpenProjectDialog);
  ipcMain.handle("show-save-project-dialog", handleShowSaveProjectDialog);
  ipcMain.handle("show-export-project-dialog", handleShowExportProjectDialog);
  ipcMain.handle("show-missing-project-files-dialog", handleShowMissingProjectFilesDialog);
  ipcMain.handle("show-relink-folder-dialog", handleShowRelinkFolderDialog);
  ipcMain.handle("relink-missing-media", (event, ...args) => {
    assertControlSender(event);
    return handleRelinkMissingMedia(event, ...args);
  });
  ipcMain.handle("show-relink-summary-dialog", handleShowRelinkSummaryDialog);
  ipcMain.handle("next-project-open", handleNextProjectOpen);
  ipcMain.handle("read-project-file", (event, ...args) => {
    assertControlSender(event);
    return enqueueActiveProjectOperation(() => handleReadProjectFile(event, ...args));
  });
  ipcMain.handle("commit-project-file-open", (event, ...args) => {
    assertControlSender(event);
    return enqueueActiveProjectOperation(() => handleCommitProjectFileOpen(event, ...args));
  });
  ipcMain.handle("discard-project-file-open", (...args) =>
    enqueueActiveProjectOperation(() => handleDiscardProjectFileOpen(...args)));
  ipcMain.handle("write-project-file", (event, ...args) => {
    assertControlSender(event);
    return trackActiveProjectSave(event.sender, () =>
      enqueueActiveProjectOperation(() => handleWriteProjectFile(event, ...args)));
  });
  let pendingAutosave = null;
  function releaseAutosave(owner) {
    if (pendingAutosave !== owner) return;
    pendingAutosave = null;
    owner.sender.removeListener("destroyed", owner.abandon);
    owner.sender.removeListener("render-process-gone", owner.abandon);
    owner.sender.removeListener("did-navigate", owner.abandon);
  }
  function assertAutosaveFrame(event) {
    assertControlSender(event);
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error("Autosave requires the control frame");
  }
  function autosaveOwner(event, token) {
    assertAutosaveFrame(event);
    if (!pendingAutosave || pendingAutosave.sender !== event.sender || pendingAutosave.token !== token) {
      throw new Error("Autosave upload expired");
    }
    return pendingAutosave;
  }
  ipcMain.handle("begin-autosave-upload", async event => {
    assertAutosaveFrame(event);
    notifyCloseAutosaveActivity(event.sender);
    pendingAutosave?.abandon();
    const owner = { sender: event.sender, token: randomUUID() };
    owner.abandon = () => {
      releaseAutosave(owner);
      void mainWorker.call("discardAutosave", { token: owner.token }).catch(() => {});
    };
    pendingAutosave = owner;
    owner.sender.once("destroyed", owner.abandon);
    owner.sender.once("render-process-gone", owner.abandon);
    owner.sender.once("did-navigate", owner.abandon);
    try {
      await mainWorker.call("beginAutosave", { token: owner.token });
      return owner.token;
    } catch (error) {
      releaseAutosave(owner);
      throw error;
    }
  });
  ipcMain.handle("append-autosave-chunk", (event, token, chunk) => {
    autosaveOwner(event, token);
    notifyCloseAutosaveActivity(event.sender);
    if (typeof chunk !== "string" || chunk.length > AUTOSAVE_CHUNK_LENGTH) throw new Error("Invalid autosave chunk");
    return mainWorker.call("appendAutosave", { token, chunk });
  });
  ipcMain.handle("discard-autosave-upload", (event, token) => {
    autosaveOwner(event, token).abandon();
  });
  ipcMain.handle("save-autosave-project-state", (event, token) => {
    const owner = autosaveOwner(event, token);
    return trackActiveProjectSave(event.sender, () =>
      enqueueActiveProjectOperation(async () => {
        autosaveOwner(event, token);
        try {
          return await handleSaveAutosaveProjectState(token, event.sender);
        } finally {
          releaseAutosave(owner);
        }
      }));
  });
  ipcMain.handle("set-active-project-path", (...args) =>
    enqueueActiveProjectOperation(() => handleSetActiveProjectPath(...args)));
  ipcMain.handle("load-autosave-project-state", (...args) =>
    enqueueActiveProjectOperation(() => handleLoadAutosaveProjectState(...args)));
  ipcMain.handle("remember-media-folder", handleRememberMediaFolder);
  ipcMain.handle("remember-last-bible-version", handleRememberLastBibleVersion);
  ipcMain.handle("filter-media-drop-paths", handleFilterMediaDropPaths);
  ipcMain.handle("powerpoint-url", handlePowerPointUrl);
  ipcMain.handle("check-media-paths-exist", handleCheckMediaPathsExist);
  ipcMain.handle("compute-media-baselines", handleComputeMediaBaselines);
  ipcMain.handle("preflight-check-media", handlePreflightCheckMedia);
  ipcMain.handle("get-media-staging-capability", handleGetMediaStagingCapability);
  ipcMain.handle("pin-media-source", handlePinMediaSource);
  ipcMain.handle("cleanup-project-staging", handleCleanupProjectStaging);
  ipcMain.handle("resolve-staged-media-path", handleResolveStagedMediaPath);
  ipcMain.handle("approve-media-refresh", handleApproveMediaRefresh);
  ipcMain.handle("rollback-media-refresh", handleRollbackMediaRefresh);
  ipcMain.handle("read-media-original-bytes", (event, ...args) => {
    assertControlSender(event);
    return handleReadMediaOriginalBytes(event, ...args);
  });
  ipcMain.handle("register-media-watches", handleRegisterMediaWatches);
  ipcMain.handle("generate-video-poster", handleGenerateVideoPoster);
  ipcMain.handle("show-preflight-summary-dialog", handleShowPreflightSummaryDialog);
  ipcMain.handle("ems-account", (event, action) => {
    const privileged = event.senderFrame && preferencesWindow && !preferencesWindow.isDestroyed() &&
      event.sender === preferencesWindow.webContents && event.senderFrame === event.sender.mainFrame;
    return authService.handle(action, privileged);
  });
  ipcMain.handle("bible-rpc", handleBibleRPC);
  ipcMain.handle("request-installed-easyworship-bibles", requestInstalledEasyWorshipBibles);
  ipcMain.handle("songs-rpc", handleSongsRPC);
  ipcMain.on("song-projected", (event, { audienceSessionId: sessionId, projection } = {}) => {
    if (event.sender !== mediaWindow?.webContents || sessionId !== audienceSessionId ||
        audienceHoldMode !== "none" || !projection?.id || !projection.songId) return;
    persistProjection(projection);
  });
  ipcMain.handle("song-projections:list", async (event, range) => {
    assertControlSender(event);
    await flushProjectionWrites();
    return songsRpcClient.call("usage.list", range);
  });
  ipcMain.handle("song-projections:review", (event, review) => {
    assertControlSender(event);
    return songsRpcClient.call("usage.review", review);
  });
  ipcMain.handle("song-projections:export", async (event, { rows, from, to }) => {
    assertControlSender(event);
    const csv = projectionReportCsv(rows, from, to);
    const result = await dialog.showSaveDialog(win, {
      title: "Export CCLI projection report",
      defaultPath: `CCLI-projections-${from}-to-${to}.csv`,
      filters: [{ name: "CSV spreadsheet", extensions: ["csv"] }],
    });
    if (!result.canceled && result.filePath) await writeFileAtomic(result.filePath, csv, "utf8");
    return !result.canceled && Boolean(result.filePath);
  });
  for (const [channel, method] of Object.entries({
    list: "list", get: "get", save: "save", delete: "delete", duplicate: "duplicate",
    "list-folders": "listFolders", "create-folder": "createFolder", "rename-folder": "renameFolder",
    "delete-folder": "deleteFolder", "move-to-folder": "moveToFolder", ready: "ready",
  })) {
    ipcMain.handle(`slides:${channel}`, (event, ...args) => {
      assertControlSender(event);
      if (method === "list") args[0] ??= {};
      if (method === "duplicate") args[1] ??= {};
      return mainWorker.call("slideStoreOperation", { userDataPath: app.getPath("userData"), method, args });
    });
  }
  ipcMain.on("remoteplaypause", handleRemotePlayPause);
  ipcMain.on("localMediaState", localMediaStateUpdate);
  ipcMain.on("playback-state-change", handlePlaybackStateChange);
  ipcMain.on("stage-local-media", handleStageLocalMedia);
  ipcMain.on("stage-local-playback", handleStageLocalPlayback);
  ipcMain.handle("stage-local-media", (event) => {
    if (!stageWindow || event.sender !== stageWindow.webContents) return null;
    return currentStageLocalMedia();
  });
  ipcMain.handle("get-media-current-time", handleGetMediaCurrentTime);
  ipcMain.handle("get-media-playback-state", handleGetMediaPlaybackState);
  ipcMain.handle("get-media-window-bounds", handleGetMediaWindowBounds);
  ipcMain.handle("get-pptx-current-slide", handleGetPptxCurrentSlide);
  ipcMain.handle("set-media-loop-status", handleSetLoopStatus);
  ipcMain.handle(
    "media-window-capture-available",
    handleMediaWindowCaptureAvailable,
  );
  ipcMain.handle("stage-audience-source", (event) => {
    const sender = event?.sender;
    const fromStage = Boolean(
      stageWindow && !stageWindow.isDestroyed() && sender === stageWindow.webContents,
    );
    const fromControl = Boolean(
      win && !win.isDestroyed() && sender === win.webContents,
    );
    if (!fromStage && !fromControl) {
      return { available: false, windowId: 0, sessionId: "", sourceKey: "", kind: "none" };
    }
    return currentStageAudienceSource();
  });
  ipcMain.on("stage-audience-relay", handleStageAudienceRelay);
  ipcMain.on("stage-audience-peer", handleStageAudiencePeer);
  ipcMain.handle(
    "presentation-preview-source",
    handlePresentationPreviewSource,
  );
  ipcMain.handle("presentation-preview-frame", handlePresentationPreviewFrame);
  ipcMain.handle("set-display-media-capture-target", (event, ...args) => {
    assertControlSender(event);
    return handleSetDisplayMediaCaptureTarget(event, ...args);
  });
  ipcMain.on("close-media-window", (event, ...args) => {
    assertControlSender(event);
    handleCloseMediaWindow(event, ...args);
  });
  ipcMain.handle("close-media-window-now", (event, ...args) => {
    assertControlSender(event);
    return handleCloseMediaWindowNow(event, ...args);
  });
  ipcMain.on("media-playback-ended", (event, endedMediaFile) => {
    if (
      !mediaWindow ||
      mediaWindow.isDestroyed() ||
      event.sender !== mediaWindow.webContents ||
      (endedMediaFile?.audienceSessionId &&
        endedMediaFile.audienceSessionId !== audienceSessionId)
    ) {
      return;
    }
    // The window stays visible with its black native backing between queue
    // items; the renderer hides its <video>/<img> until the next item is ready.
    // Calling mediaWindow.hide() here would trigger Electron #50250, where
    // a hidden+throttled renderer stops decoding video frames after un-hide.
    if (mediaWindow && !mediaWindow.isDestroyed()) {
      if (!isDevMode) mediaWindow.setIgnoreMouseEvents(true);
      mediaWindow.setSkipTaskbar(true);
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send("media-playback-ended", endedMediaFile);
    }
  });
  ipcMain.on("media-window-error", (_event, message) => {
    console.error("[media-window]", message);
  });
  ipcMain.on("playback-trace", (_event, message) => {
    console.log("[playback-trace]", message);
  });
  ipcMain.handle("slipstream-media-window", async (event, data) => {
    assertControlSender(event);
    const slipstreamGeneration = ++mediaWindowSlipstreamGeneration;
    const targetMediaWindow = mediaWindow;
    const acknowledgedPlayback = () => ({
      ok: true,
      playbackId: String(data?.playbackId || ""),
    });
    const isLatestSlipstream = () =>
      slipstreamGeneration === mediaWindowSlipstreamGeneration;
    const stillOwnsTargetWindow = () =>
      isLatestSlipstream() &&
      targetMediaWindow === mediaWindow &&
      !targetMediaWindow?.isDestroyed();
    if (targetMediaWindow && !targetMediaWindow.isDestroyed()) {
      applyMediaWindowPresentationMode(targetMediaWindow);
      targetMediaWindow.setSkipTaskbar(false);
      let activation = null;
      try {
        let slipstreamPayload = data;
        if (typeof data?.mediaFile === "string" && data.mediaFile.length > 0) {
          const localCandidate = /^file:\/\//i.test(data.mediaFile)
            ? localPathFromFileUrl(data.mediaFile)
            : data.mediaFile;
          const preRegisteredUrl = localCandidate && isEmsMediaEligiblePath(localCandidate)
            ? emsMediaPathRegistry.registerPath(localCandidate)
            : "";
          if (preRegisteredUrl) {
            slipstreamPayload = { ...data, emsMediaUrl: preRegisteredUrl };
          }
        }
        if (isApiBibleMessage(data?.textPayload)) {
          if (bibleService.purging || bibleService.purgeRetry) return false;
          apiBibleOutputs.add(targetMediaWindow);
        }
        activation = await targetMediaWindow.webContents.executeJavaScript(
          `window.emsApplySlipstream(${JSON.stringify(slipstreamPayload)})`,
        );
        // The renderer serializes activations, but IPC handlers can still
        // resume out of order. A newer request owns all main-process output
        // metadata and will publish it when its renderer activation completes.
        if (!isLatestSlipstream()) return acknowledgedPlayback();
        if (!stillOwnsTargetWindow()) return false;
        if (data?.isText !== true) {
          await clearLowerThirdRendererNow({});
        }
        if (!isLatestSlipstream()) return acknowledgedPlayback();
        if (!stillOwnsTargetWindow()) return false;
        trackBibleOutput(targetMediaWindow, data?.textPayload);
        audienceContentKind = data?.isText === true
          ? String(
              data?.textPayload?.contentKind ||
                data?.textPayload?.resolvedPresentation?.contentKind ||
                "text",
            )
          : data?.isPptx === true
            ? "pptx"
            : data?.isImg === true
              ? "image"
              : "video";
        sendOutputLayer("audience", "content", { kind: audienceContentKind });
        setAudienceWindowTransparent(false);
        publishOutputStatus();
      } catch (err) {
        if (!isLatestSlipstream()) return acknowledgedPlayback();
        if (!targetMediaWindow.isDestroyed()) {
          console.error("Failed to slipstream media window:", err);
        }
        return false;
      }
      return {
        ok: true,
        playbackId: activation?.playbackId || data?.playbackId || "",
      };
    }
    return false;
  });
  ipcMain.on("vlcl", handleVlcl);
  ipcMain.on("media-preview-rtc-to-media", handleMediaPreviewRtcToMedia);
  ipcMain.on("media-preview-rtc-to-control", handleMediaPreviewRtcToControl);
  ipcMain.on("update-text", (event, message) => {
    assertControlSender(event);
    if (isApiBibleMessage(message) && (bibleService.purging || bibleService.purgeRetry)) return;
    audienceContentKind =
      message?.contentKind ||
      message?.type ||
      (audienceContentKind !== "none" ? audienceContentKind : "text");
    setAudienceWindowTransparent(audienceContentKind === "none");
    if (mediaWindow && !mediaWindow.isDestroyed()) {
      trackBibleOutput(mediaWindow, message);
      mediaWindow.webContents.send("update-text", message);
    }
    sendOutputLayer("audience", "content", {
      kind: audienceContentKind,
      slideId: message?.resolvedPresentation?.navigation?.activeSlideId || message?.slideId || null,
    });
    publishOutputStatus();
  });
  ipcMain.on("set-output-hold", (event, payload) => {
    assertControlSender(event);
    audienceHoldMode = ["black", "logo"].includes(payload?.mode) ? payload.mode : "none";
    audienceHoldPayload = audienceHoldMode === "none" ? null : payload;
    sendOutputLayer("audience", "hold", payload);
  });
  ipcMain.on("update-lower-third-text", (event, message) => {
    assertControlSender(event);
    if (isApiBibleMessage(message) && (bibleService.purging || bibleService.purgeRetry)) return;
    if (lowerThirdWindow && !lowerThirdWindow.isDestroyed()) {
      trackBibleOutput(lowerThirdWindow, message);
      const chromaKeyColor =
        typeof message?.chromaKeyColor === "string" &&
        /^#[0-9a-f]{6}$/i.test(message.chromaKeyColor)
          ? message.chromaKeyColor
          : null;
      if (chromaKeyColor) {
        lowerThirdWindow.setBackgroundColor(chromaKeyColor);
      }
      lowerThirdWindow.webContents.send("update-text", message);
    }
    lowerThirdContentKind = message?.clearLowerThird === true
      ? "none"
      : String(
          message?.contentKind ||
            message?.resolvedPresentation?.contentKind ||
            "text",
        );
    publishOutputStatus();
  });
  ipcMain.on("clear-lower-third-text", (event, payload = {}) => {
    assertControlSender(event);
    lowerThirdContentKind = "none";
    publishOutputStatus();
    if (!lowerThirdWindow || lowerThirdWindow.isDestroyed()) return;
    const chromaKeyColor =
      typeof payload?.chromaKeyColor === "string" &&
      /^#[0-9a-f]{6}$/i.test(payload.chromaKeyColor)
        ? payload.chromaKeyColor
        : null;
    if (chromaKeyColor) lowerThirdWindow.setBackgroundColor(chromaKeyColor);
    lowerThirdWindow.webContents.send("clear-lower-third-text", {
      chromaKeyColor,
    });
  });
  ipcMain.handle("clear-lower-third-text-now", (event, payload = {}) => {
    assertControlSender(event);
    return clearLowerThirdRendererNow(payload);
  });
  ipcMain.handle("create-media-window", (event, ...args) => {
    assertControlSender(event);
    return handleCreateMediaWindow(event, ...args);
  });
  ipcMain.handle("discard-media-window-now", handleDiscardMediaWindowNow);
  ipcMain.handle("create-lower-third-window", (event, ...args) => {
    assertControlSender(event);
    return handleCreateLowerThirdWindow(event, ...args);
  });
  ipcMain.handle("create-stage-window", (event, ...args) => {
    assertControlSender(event);
    return handleCreateStageWindow(event, ...args);
  });
  ipcMain.handle("stage-preview-source", handleStagePreviewSource);
  ipcMain.handle("stage-preview-frame", handleStagePreviewFrame);
  ipcMain.handle("stage-output-command", handleStageOutputCommand);
  ipcMain.handle("stage-next-pptx", handleStageNextPptx);
  ipcMain.handle("stage-item-thumbnail", handleStageItemThumbnail);
  ipcMain.handle("get-output-status", () => currentOutputStatus());
  ipcMain.handle("alerts:show", handleShowAlert);
  ipcMain.handle("alerts:clear", handleClearAlert);
  ipcMain.handle("alerts:get", handleGetAlerts);
  ipcMain.handle("alerts:remove", handleRemoveAlert);
  ipcMain.handle("alerts:prioritize", handlePrioritizeAlert);
  ipcMain.handle("nursery-alerts:remove", handleRemoveNurseryAlert);
  // The generic compositor media layer and background state handlers remain
  // available for future output features, but no independent live-background
  // controls or renderer-callable IPC endpoints are exposed.
  ipcMain.on("set-output-content-status", (event, kind) => {
    assertControlSender(event);
    audienceContentKind = String(kind || "none");
    sendOutputLayer("audience", "content", audienceContentKind === "none" ? null : { kind: audienceContentKind });
    setAudienceWindowTransparent(audienceContentKind === "none");
    if (audienceContentKind === "none") closeUnusedAlertOverlayWindow();
    publishOutputStatus();
  });
  ipcMain.handle("get-live-background-only", (event) => {
    if (event.sender !== mediaWindow?.webContents && event.sender !== lowerThirdWindow?.webContents) {
      throw new Error("Live slide state is available only to presentation outputs");
    }
    return liveBackgroundOnly;
  });
  ipcMain.on("set-live-background-only", (event, active) => {
    assertControlSender(event);
    liveBackgroundOnly = active === true;
    sendOutputLayer("audience", "backgroundOnly", liveBackgroundOnly ? { active: true } : null);
    if (lowerThirdWindow && !lowerThirdWindow.isDestroyed()) {
      lowerThirdWindow.webContents.send("lower-third-background-only", liveBackgroundOnly);
    }
  });
  ipcMain.on("set-audience-clear-state", (event, active) => {
    assertControlSender(event);
    sendOutputLayer("audience", "clearText", active === true ? { active: true } : null);
  });
  ipcMain.on("audience-output-ready", (event, payload) => {
    if (
      !mediaWindow ||
      event.sender !== mediaWindow.webContents ||
      (payload?.audienceSessionId && payload.audienceSessionId !== audienceSessionId)
    ) {
      return;
    }
    audienceHealth = "ok";
    setAudienceWindowTransparent(audienceWindowOverlayOnly === true);
    if (backgroundState.current) applyBackgroundState();
    routeLiveAlert();
    publishStageAudienceSource(true);
    if (audienceHoldPayload) sendOutputLayer("audience", "hold", audienceHoldPayload);
    publishOutputStatus();
  });
  ipcMain.on("audience-output-failed", (event, payload) => {
    if (
      !mediaWindow ||
      event.sender !== mediaWindow.webContents ||
      (payload?.audienceSessionId && payload.audienceSessionId !== audienceSessionId)
    ) {
      return;
    }
    audienceHealth = "degraded";
    console.error("[media-window]", payload?.message || "Audience output failed to initialize");
    publishOutputStatus();
  });
  ipcMain.on("audience-output-ack", (event, acknowledgement) => {
    if (!mediaWindow || event.sender !== mediaWindow.webContents) return;
    audienceHealth = acknowledgement?.applied === false ? "degraded" : "ok";
    publishOutputStatus();
  });
  ipcMain.on("set-stage-display-index", (event, selection) => {
    void handleSetStageDisplayIndex(event, selection).catch(console.error);
  });
  ipcMain.on("stage-output-ready", (event) => {
    if (!stageWindow || event.sender !== stageWindow.webContents) return;
    stageHealth = "ok";
    for (const command of stageLayerCommands.values()) {
      stageWindow.webContents.send("stage-output-command", command);
    }
    sendStageLocalMedia();
    publishStageAudienceSource(true);
    publishOutputStatus();
  });
  ipcMain.on("stage-output-ack", (event, acknowledgement) => {
    if (!stageWindow || event.sender !== stageWindow.webContents) return;
    // Readiness replays and live cues can legitimately reach the renderer
    // twice or after a newer revision. Rejecting that obsolete command is not
    // a render failure: toggling health here tears down a healthy confidence
    // capture and immediately starts another one when the next ACK arrives.
    const obsolete = acknowledgement?.applied === false &&
      (acknowledgement.error === "stale-revision" || acknowledgement.error === "session-mismatch");
    if (!obsolete) {
      stageHealth = acknowledgement?.applied === false ? "degraded" : "ok";
      publishOutputStatus();
    }
    if (win && !win.isDestroyed()) win.webContents.send("stage-output-ack", acknowledgement);
  });
  ipcMain.handle("close-lower-third-window-now", handleCloseLowerThirdWindowNow);
  ipcMain.on("timeGoto-message", handleTimeGotoMessage);
  ipcMain.on("play-ctl", handlePlayCtl);
  ipcMain.on("pptx-goto-slide", (_event, data) => {
    if (mediaWindow && !mediaWindow.isDestroyed()) {
      mediaWindow.webContents.send("pptx-goto-slide", data);
    }
  });
  ipcMain.on("set-display-index", (event, ...args) => {
    assertControlSender(event);
    handleSetDisplayIndex(event, ...args);
  });
  ipcMain.on("set-lower-third-display-index", handleSetLowerThirdDisplayIndex);
  ipcMain.on("minimize-window", (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    if (senderWindow && !senderWindow.isDestroyed()) {
      senderWindow.minimize();
    }
  });

  ipcMain.on("maximize-window", (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);

    if (senderWindow && !senderWindow.isDestroyed()) {
      if (senderWindow.isMaximized()) {
        senderWindow.unmaximize();
      } else {
        senderWindow.maximize();
      }
    }
  });
  ipcMain.handle("open-about-window", (event) => {
    const mainWindow = BrowserWindow.fromWebContents(event.sender);
    if (mainWindow && !mainWindow.isDestroyed()) {
      createAboutWindow(mainWindow);
    }
  });
  ipcMain.handle("open-bible-copyright-window", (event, options = {}) => {
    const isMainFrame = Boolean(event?.senderFrame && event.senderFrame === event?.sender?.mainFrame);
    const isAllowedSender =
      isMainFrame &&
      ((win && !win.isDestroyed() && event.sender === win.webContents) ||
        (preferencesWindow && !preferencesWindow.isDestroyed() && event.sender === preferencesWindow.webContents));
    if (!isAllowedSender) {
      throw new Error("Bible Copyrights requires the operator window");
    }
    const parentWindow = BrowserWindow.fromWebContents(event.sender) || win;
    createCopyrightWindow(parentWindow, options);
  });
  ipcMain.handle("open-preferences-window", (event, options) => {
    const mainWindow = BrowserWindow.fromWebContents(event.sender);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    createPreferencesWindow(mainWindow, options);
  });
  ipcMain.handle("open-theme-manager-window", (event, context) => {
    const mainWindow = BrowserWindow.fromWebContents(event.sender);
    if (mainWindow && !mainWindow.isDestroyed()) {
      createThemeManagerWindow(mainWindow, context);
    }
  });
  ipcMain.handle("themes:list", async (event) => {
    assertControlOrThemeManagerSender(event);
    await readyThemeLibrary();
    const userThemes = await Promise.all((await themeLibrary.list()).map(async item => ({
      ...item, source: "user", theme: await resolveThemeRecordById(item.id),
    })));
    const themes = [{ id: EMS_SAFE_DEFAULT_THEME.id, name: EMS_SAFE_DEFAULT_THEME.name, description: "Built-in fallback theme", source: "built-in", revision: "built-in", theme: EMS_SAFE_DEFAULT_THEME }, ...userThemes];
    return { themes, activeThemeId: getActiveThemeId() };
  });
  ipcMain.handle("themes:save", async (event, theme) => {
    assertControlOrThemeManagerSender(event);
    await readyThemeLibrary();
    if (theme?.id === EMS_SAFE_DEFAULT_THEME.id) throw new Error("Built-in themes cannot be modified");
    const saved = await themeLibrary.save(stripThemeRuntimeAssetUrls(theme));
    await settlePendingThemeAssets(
      event.sender.id,
      saved.theme.id,
      new Set((saved.theme.assets || []).map((asset) => asset?.id).filter(Boolean)),
    );
    return { ...saved, theme: await hydrateThemeAssetUrls(saved.theme), source: "user" };
  });
  ipcMain.handle("themes:chooseBackgroundAsset", async (event, id, rawContext = {}) => {
    assertControlOrThemeManagerSender(event);
    await readyThemeLibrary();
    const itemScope = rawContext?.scope === "item";
    if (!itemScope && id === EMS_SAFE_DEFAULT_THEME.id) {
      throw new Error("Duplicate the built-in theme before adding a background graphic");
    }
    const parent = BrowserWindow.fromWebContents(event.sender);
    const dialogOptions = {
      title: "Choose Audience Background Graphic",
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"] }],
    };
    const selected = parent && !parent.isDestroyed()
      ? await dialog.showOpenDialog(parent, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (selected.canceled || !selected.filePaths?.[0]) return { canceled: true };
    if (itemScope) {
      const selectedPath = selected.filePaths[0];
      return {
        canceled: false,
        asset: {
          type: "image",
          path: selectedPath,
          assetUrl: pathToFileURL(selectedPath).href,
          name: path.basename(selectedPath),
        },
      };
    }
    const asset = await mainWorker.call("importThemeAsset", {
      sourcePath: selected.filePaths[0],
      assetsDir: path.join(themeLibrary.themeDir(id), "assets"),
      metadata: { type: "image" },
    });
    const managedPath = await resolveManagedThemeAsset(themeLibrary.themeDir(id), asset);
    if (managedPath) {
      trackPendingThemeAsset(event.sender.id, id, asset.id, managedPath);
    }
    return {
      canceled: false,
      asset: { ...asset, assetUrl: managedPath ? pathToFileURL(managedPath).href : "" },
    };
  });
  // Saving a draft only persists edits. Applying is a separate, always-available
  // action so the operator can re-select the built-in default (or any theme
  // that has no unsaved changes) as the live theme, not just whatever was most
  // recently edited.
  ipcMain.handle("themes:apply", (event, id) => {
    assertControlOrThemeManagerSender(event);
    const revision = ++themeActivationRevision;
    const activation = themeActivationQueue.catch(() => {}).then(async () => {
      const theme = await resolveThemeRecordById(id);
      if (revision !== themeActivationRevision) {
        return { theme, activeThemeId: getActiveThemeId(), superseded: true };
      }
      await setActiveThemeId(theme.id);
      // A newer request may have arrived while settings were being written.
      // The serialized successor will establish the final value; do not leak
      // this superseded intermediate activation to renderer windows.
      if (revision !== themeActivationRevision) {
        return { theme, activeThemeId: getActiveThemeId(), superseded: true };
      }
      await broadcastThemeApplied(theme);
      return { theme, activeThemeId: theme.id, superseded: false };
    });
    themeActivationQueue = activation.catch(() => {});
    return activation;
  });
  ipcMain.handle("themes:applyToItem", async (event, id, rawContext, profile) => {
    assertControlOrThemeManagerSender(event);
    const context = normalizeThemeManagerContext(rawContext);
    if (context.scope !== "item" || (context.queueItemId === null && context.queueIndex === null)) {
      throw new Error("A scheduled item is required");
    }
    const theme = await resolveThemeRecordById(id);
    const owner = BrowserWindow.fromWebContents(event.sender)?.getParentWindow();
    if (!owner || owner.isDestroyed()) throw new Error("The project window is unavailable");
    owner.webContents.send("theme-applied-to-item", {
      queueItemId: context.queueItemId,
      queueIndex: context.queueIndex,
      outputRole: context.outputRole,
      theme,
      profile: profile && typeof profile === "object" ? profile : undefined,
    });
    return {
      theme,
      queueItemId: context.queueItemId,
      queueIndex: context.queueIndex,
      outputRole: context.outputRole,
    };
  });
  ipcMain.handle("themes:clearItem", async (event, rawContext) => {
    assertControlOrThemeManagerSender(event);
    const context = normalizeThemeManagerContext(rawContext);
    if (context.scope !== "item" || (context.queueItemId === null && context.queueIndex === null)) {
      throw new Error("A scheduled item is required");
    }
    const owner = BrowserWindow.fromWebContents(event.sender)?.getParentWindow();
    if (!owner || owner.isDestroyed()) throw new Error("The project window is unavailable");
    owner.webContents.send("theme-cleared-from-item", {
      queueItemId: context.queueItemId,
      queueIndex: context.queueIndex,
    });
    return { queueItemId: context.queueItemId, queueIndex: context.queueIndex };
  });
  ipcMain.handle("themes:getActiveTheme", async (event) => {
    assertControlOrThemeManagerSender(event);
    const activeThemeId = getActiveThemeId();
    try {
      return { theme: await resolveThemeRecordById(activeThemeId), activeThemeId };
    } catch {
      return { theme: EMS_SAFE_DEFAULT_THEME, activeThemeId: EMS_SAFE_DEFAULT_THEME.id };
    }
  });
  ipcMain.handle("themes:duplicate", async (event, id) => {
    assertControlOrThemeManagerSender(event);
    await readyThemeLibrary();
    if (id === EMS_SAFE_DEFAULT_THEME.id) {
      return themeLibrary.save({ ...structuredClone(EMS_SAFE_DEFAULT_THEME), id: `theme_${randomUUID().replace(/-/g, "")}`, name: `${EMS_SAFE_DEFAULT_THEME.name} Copy`, baseThemeId: null });
    }
    return themeLibrary.duplicate(id);
  });
  ipcMain.handle("themes:delete", async (event, id) => {
    assertControlOrThemeManagerSender(event);
    await readyThemeLibrary();
    if (id === EMS_SAFE_DEFAULT_THEME.id) throw new Error("Built-in themes cannot be deleted");
    const parent = BrowserWindow.fromWebContents(event.sender);
    const boxOptions = { type: "warning", buttons: ["Cancel", "Delete"], defaultId: 0, cancelId: 0, title: "Delete Theme?", message: "Delete this theme?", detail: "This cannot be undone. Projects with embedded snapshots will keep their saved appearance." };
    const result = parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, boxOptions)
      : await dialog.showMessageBox(boxOptions);
    if (result.response !== 1) return { deleted: false };
    await themeLibrary.delete(id);
    // Active-theme writes share one serial queue. Without this, deleting the
    // active theme can race a concurrent apply and let the fallback settings
    // write land after the newer selection.
    const reconcileDeletedActiveTheme = themeActivationQueue.catch(() => {}).then(async () => {
      if (getActiveThemeId() === id) {
        await setActiveThemeId(EMS_SAFE_DEFAULT_THEME.id);
        await broadcastThemeApplied(EMS_SAFE_DEFAULT_THEME);
      }
    });
    themeActivationQueue = reconcileDeletedActiveTheme.catch(() => {});
    await reconcileDeletedActiveTheme;
    return { deleted: true, activeThemeId: getActiveThemeId() };
  });
  ipcMain.handle("themes:import", async event => {
    assertControlOrThemeManagerSender(event);
    await readyThemeLibrary(); const parent = BrowserWindow.fromWebContents(event.sender);
    const dialogOptions = { title: "Import Theme", properties: ["openFile"], filters: [{ name: "EMS Theme Pack", extensions: ["emtheme"] }] };
    const selected = parent && !parent.isDestroyed()
      ? await dialog.showOpenDialog(parent, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (selected.canceled || !selected.filePaths[0]) return { canceled: true };
    const { importThemePack } = await import("../shared/theme-pack.min.mjs");
    return { canceled: false, ...(await importThemePack(selected.filePaths[0], themeLibrary, { conflict: "copy" })) };
  });
  ipcMain.handle("themes:export", async (event, id) => {
    assertControlOrThemeManagerSender(event);
    await readyThemeLibrary(); const parent = BrowserWindow.fromWebContents(event.sender);
    const theme = id === EMS_SAFE_DEFAULT_THEME.id ? EMS_SAFE_DEFAULT_THEME : await themeLibrary.get(id);
    const dialogOptions = { title: "Export Theme", defaultPath: `${theme.name.replace(/[^A-Za-z0-9._ -]/g, "_")}.emtheme`, filters: [{ name: "EMS Theme Pack", extensions: ["emtheme"] }] };
    const selected = parent && !parent.isDestroyed()
      ? await dialog.showSaveDialog(parent, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions);
    if (selected.canceled || !selected.filePath) return { canceled: true };
    const themeDir = id === EMS_SAFE_DEFAULT_THEME.id ? path.join(app.getPath("userData"), "themes", id) : themeLibrary.themeDir(id);
    const { exportThemePack } = await import("../shared/theme-pack.min.mjs");
    await exportThemePack({ theme, themeDir, destination: selected.filePath, app: { name: app.getName(), version: app.getVersion() } });
    return { canceled: false, filePath: selected.filePath };
  });
  ipcMain.handle("get-output-hold-preferences", (event, ...args) => {
    assertControlOrPreferencesSender(event);
    return handleGetOutputHoldPreferences(event, ...args);
  });
  ipcMain.handle("save-output-hold-preferences", (event, ...args) => {
    assertControlOrPreferencesSender(event);
    return handleSaveOutputHoldPreferences(event, ...args);
  });
  ipcMain.handle("switcher-connections:add", (event, ...args) => {
    assertControlOrPreferencesSender(event);
    return handleAddSwitcherConnection(event, ...args);
  });
  ipcMain.handle("switcher-connections:update", (event, ...args) => {
    assertControlOrPreferencesSender(event);
    return handleUpdateSwitcherConnection(event, ...args);
  });
  ipcMain.handle("switcher-connections:remove", (event, ...args) => {
    assertControlOrPreferencesSender(event);
    return handleRemoveSwitcherConnection(event, ...args);
  });
  ipcMain.handle("clear-songs-database", (event, ...args) => {
    assertControlOrPreferencesSender(event);
    return handleClearSongsDatabase(event, ...args);
  });
  ipcMain.handle("show-logo-file-dialog", event => {
    assertControlOrPreferencesSender(event);
    return showVisualMediaDialog(event, "Choose Logo Image", "Logo Media");
  });
  ipcMain.handle("show-song-background-dialog", event => showVisualMediaDialog(event, "Choose Song Background", "Images and Videos"));
  ipcMain.handle("open-help-window", (_event, section) => {
    createHelpWindow(section);
  });
  ipcMain.handle("get-session-id", () => {
    if (sessionID === 0) {
      sessionID =
        process.hrtime.bigint().toString(36) +
        Math.random().toString(36).substr(2, 9);
    }
    return sessionID;
  });
}

app.once("browser-window-created", setIPC);

// Some desktops pass Alt+F4 through to Electron instead of requesting a
// native close. Close only the receiving window, including its save checks.
app.on("browser-window-created", (_event, browserWindow) => {
  browserWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || !input.alt || input.control || input.meta || input.shift) return;
    if (input.key !== "F4" && input.code !== "F4") return;
    event.preventDefault();
    if (!input.isAutoRepeat && browserWindow.isClosable()) browserWindow.close();
  });
});

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.isQuitting = true;
  app.quit();
} else {
  settingsReady = settings.init(app.getPath("userData"));
  app.on("second-instance", (_event, argv) => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    const projectPath = firstProjectPathFromArgv(argv);
    if (projectPath) {
      dispatchProjectOpenPath(projectPath);
    }
  });
}

app.on("open-file", (event, filePath) => {
  event.preventDefault();
  if (isProjectFilePath(filePath)) {
    dispatchProjectOpenPath(filePath);
  }
});

app.on("window-all-closed", () => {
  if (!gotSingleInstanceLock) return;
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  if (!gotSingleInstanceLock) return;
  if (quitCleanupComplete) return;
  event.preventDefault();
  if (quitCleanupStarted) return;
  if (win && !win.isDestroyed()) {
    // Its closed handler resumes quitting after the renderer flushes the project.
    win.close();
    return;
  }
  quitCleanupStarted = true;
  if (deferredStartupWarmupTimer) {
    clearTimeout(deferredStartupWarmupTimer);
    deferredStartupWarmupTimer = null;
  }
  pptxThumbnailService?.destroy();
  bibleService.close();
  authService.close();
  const remoteShutdown = remoteService.close();
  atemService.stop();
  mediaWatcher.closeAll();
  mediaLibrary.close();
  const cleanupTasks = [remoteShutdown, cleanupMediaStagingDir(), settings.flush()];
  if (unsavedProjections.size) cleanupTasks.push(flushProjectionWrites());
  if (activeProjectSnapshot) {
    const snapshotToClean = activeProjectSnapshot;
    activeProjectSnapshot = null;
    cleanupTasks.push(cleanupExtractedProjectMediaOffThread(snapshotToClean));
  }
  for (const pending of pendingProjectLoadsBySender.values()) {
    cleanupTasks.push(cleanupPendingProjectLoad(pending));
  }
  pendingProjectLoadsBySender.clear();
  // Cleanup still needs the project worker and the song usage database.
  void Promise.allSettled(cleanupTasks).then(() => {
    closeMp4SyncWorker();
    clearEmsMediaFileHandlePools();
    return Promise.allSettled([mainWorker.close({ permanent: true }), songsRpcClient.close()]);
  }).finally(() => {
    quitCleanupComplete = true;
    app.quit();
  });
});

app.whenReady().then(async () => {
  powerMonitor.on("resume", () => void bibleService.checkWebCache());
  if (!gotSingleInstanceLock) return;
  await settingsReady;
  const systemAppearancePromise = installSystemAppearance({ nativeTheme })
    .then((dispose) => {
      if (quitCleanupStarted || appWillQuit) dispose();
      else app.once("will-quit", dispose);
    })
    .catch((err) => {
      console.error("Failed to install system appearance:", err);
    });
  void systemAppearancePromise;
  await purgeEmbeddedAutosaveProjectState().catch((err) => {
    console.error("failed to purge embedded autosave project state:", err);
  });
  const startupProjectPath = firstProjectPathFromArgv(process.argv.slice(1));
  if (startupProjectPath && !pendingProjectOpens.some(request => request.filePath === startupProjectPath)) {
    pendingProjectOpens.unshift({ id: randomUUID(), filePath: startupProjectPath });
  }
  // The main UI enables COOP + COEP (`require-corp`) for high-resolution timers /
  // SharedArrayBuffer; that policy blocks cross-origin XHR from hls.js to
  // `*.googlevideo.com` because those responses do not opt into CORP.
  mediaPresentationSession = session.fromPartition(
    "persist:ems-media-presentation",
  );

  // Scripture can appear in the operator, stage, confidence and presentation
  // windows. Cover both sessions before any of their pages start running.
  disablePrinting(app, [session.defaultSession, mediaPresentationSession],
    path.join(derivedSrcDir, "shared", "disable-printing.min.js"));

  // One handler (and analysis cache) shared by the control window's
  // defaultSession and the presentation session.
  const nativeFileFetch = (fileUrl, init) =>
    electronNet.fetch(fileUrl, { ...init, bypassCustomProtocolHandlers: true });
  const emsAppProtocolHandler = createEmsAppProtocolHandler({
    appRoot: path.dirname(derivedRoot),
    assetRoots: ["derived/src", "fonts", "node_modules/hls.js/dist", "node_modules/dashjs/dist"],
    nativeFileFetch,
  });
  const emsMediaProtocolHandler = createEmsMediaProtocolHandler({
    accessToken: emsMediaAccessToken,
    pathForMediaId: emsMediaPathRegistry.pathForId,
    nativeFileFetch,
  });
  pptxThumbnailService = createPptxThumbnailService({
    app,
    devRoot: derivedRoot,
  });
  const emsThumbnailProtocolHandler = pptxThumbnailService.createProtocolHandler({
    accessToken: emsMediaAccessToken,
    pathForId: emsMediaPathRegistry.pathForId,
  });
  await Promise.all([
    installEmsAppProtocol(session.defaultSession, emsAppProtocolHandler),
    installEmsAppProtocol(mediaPresentationSession, emsAppProtocolHandler),
    installEmsMediaProtocol(session.defaultSession, emsMediaProtocolHandler),
    installEmsMediaProtocol(mediaPresentationSession, emsMediaProtocolHandler),
    installEmsThumbnailProtocol(session.defaultSession, emsThumbnailProtocolHandler),
    installEmsThumbnailProtocol(mediaPresentationSession, emsThumbnailProtocolHandler),
  ]);
  app.on("web-contents-created", (_event, contents) => {
    contents.on("console-message", (details) => {
      if (String(details?.message || "").includes("Not allowed to load local resource")) {
        console.warn(`[ems-app] ${contents.getURL()} blocked local resource: ${details.message}`);
      }
    });
  });

  // Many googlevideo URLs expect a YouTube Referer; hls.js / dash.js XHRs
  // do not send one by default.
  //
  // Live HLS URLs come from the IOS-client manifest and the segment URLs are
  // signed against the *exact* request shape the IOS app would send: the
  // iOS User-Agent string, and crucially, *no* Referer / Origin / Sec-CH-UA*
  // client hints. If we add browser-style headers to those requests, YouTube
  // 403s every fragment because the request no longer looks like an iOS app.
  //
  // VOD URLs from TV_SIMPLY / WEB_EMBEDDED are signed against a browser
  // request and *do* expect a YouTube Referer + Origin; for those we keep
  // the original Chromium UA and inject Referer / Origin.
  //
  // The primary live signal is the per-Session registry (committed by the
  // renderer that still owns the resolver token); URL-substring patterns are
  // a defensive fallback for late-arriving requests.
  //
  // IOS_USER_AGENT must match youtubei.js's Constants.CLIENTS.IOS.USER_AGENT
  // verbatim — the manifest is signed against this exact string and any
  // drift (older version, different device model, trailing semicolon, etc.)
  // makes the segment server reject the URL.
  const IOS_USER_AGENT =
    "com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)";
  const urlLooksLikeLiveSegment = (url) =>
    url.includes("yt_live_broadcast") ||
    url.includes("/source/yt_live") ||
    url.includes("c=IOS") ||
    url.includes("client=ios") ||
    // Path-style live HLS segment markers used by the IOS manifest.
    /\/videoplayback\/.+?\/index\.m3u8\//.test(url) ||
    url.includes("/file/seg.ts");
  const needsIosUserAgent = (targetSession, url) =>
    url.includes("googlevideo.com") &&
    (youtubeLiveSessions.has(targetSession) || urlLooksLikeLiveSegment(url));
  const stripBrowserIdentityHeaders = (headers) => {
    // Chromium fills in these on every fetch and leaks the real browser
    // identity even after we override `User-Agent`. The iOS app never sends
    // them, so YouTube's signed-URL validator on live segments rejects the
    // request if they are present. Strip in-place.
    const out = { ...headers };
    for (const key of Object.keys(out)) {
      const k = key.toLowerCase();
      if (
        k === "sec-ch-ua" ||
        k.startsWith("sec-ch-ua-") ||
        k === "sec-fetch-site" ||
        k === "sec-fetch-mode" ||
        k === "sec-fetch-dest" ||
        k === "sec-fetch-user" ||
        k === "referer" ||
        k === "origin"
      ) {
        delete out[key];
      }
    }
    return out;
  };
  const injectGooglevideoHeaders = (targetSession, details, callback) => {
    let requestHeaders = details.requestHeaders;
    if (details.url.includes("googlevideo.com")) {
      if (needsIosUserAgent(targetSession, details.url)) {
        // iOS-signed live segments: strip browser identity, then set iOS UA.
        // NB: order matters — we strip first so a leftover lowercase
        // "user-agent" from Chromium does not shadow our override.
        const stripped = stripBrowserIdentityHeaders(details.requestHeaders);
        for (const k of Object.keys(stripped)) {
          if (k.toLowerCase() === "user-agent") delete stripped[k];
        }
        requestHeaders = { ...stripped, "User-Agent": IOS_USER_AGENT };
      } else {
        // VOD / browser-style googlevideo URLs need a YouTube Referer +
        // Origin; UA stays as Chromium because the URL was signed for it.
        requestHeaders = {
          ...details.requestHeaders,
          Referer: "https://www.youtube.com/",
          Origin: "https://www.youtube.com",
        };
      }
    }
    callback({ requestHeaders });
  };
  const redirectGooglevideoPathN = (details, callback) => {
    transformYoutubePathNUrl(details.url)
      .then((redirectURL) => {
        callback(
          redirectURL && redirectURL !== details.url ? { redirectURL } : {},
        );
      })
      .catch((err) => {
        console.error("Failed to transform YouTube HLS segment URL:", err);
        callback({});
      });
  };
  const googlevideoRequestFilter = { urls: ["*://*.googlevideo.com/*"] };
  mediaPresentationSession.webRequest.onBeforeRequest(
    googlevideoRequestFilter,
    redirectGooglevideoPathN,
  );
  mediaPresentationSession.webRequest.onBeforeSendHeaders(
    (details, callback) =>
      injectGooglevideoHeaders(mediaPresentationSession, details, callback),
  );

  // COOP + COEP for the main renderer only (SharedArrayBuffer / high-res timers).
  // Do not attach this to mediaPresentationSession.
  const headersHandler = (details, callback) => {
    // file:// pages were never cross-origin isolated, and isolating ems-app
    // pages would block remote no-CORP images and media.
    if (/^ems-app:/i.test(details.url)) {
      callback({});
      return;
    }
    if (!details.responseHeaders) details.responseHeaders = {};

    details.responseHeaders["Cross-Origin-Opener-Policy"] = ["same-origin"];
    details.responseHeaders["Cross-Origin-Embedder-Policy"] = ["require-corp"];

    callback({ responseHeaders: details.responseHeaders });
  };

  session.defaultSession.webRequest.onHeadersReceived(headersHandler);

  // Mirror the googlevideo header injection for the control window's stream
  // preview (uses defaultSession). Same conditional UA logic as the
  // presentation session: iOS UA only for live broadcast URLs.
  session.defaultSession.webRequest.onBeforeRequest(
    googlevideoRequestFilter,
    redirectGooglevideoPathN,
  );
  session.defaultSession.webRequest.onBeforeSendHeaders(
    (details, callback) =>
      injectGooglevideoHeaders(session.defaultSession, details, callback),
  );
  session.defaultSession.setDisplayMediaRequestHandler(
    handleMediaWindowDisplayMediaRequest,
    { useSystemPicker: false },
  );
  mediaPresentationSession.setDisplayMediaRequestHandler(
    handleAudienceSelfDisplayMediaRequest,
    { useSystemPicker: false },
  );
  if (quitCleanupStarted) return;
  measurePerformance("Creating window", createWindow);
  startMediaStagingMaintenanceOnStartup();
  app.on("activate", () => {
    if (!win && !quitCleanupStarted) measurePerformance("Creating window on activate", createWindow);
  });
  if (isDevMode) {
    const appReadyTime = performance.now();
    console.log(
      `Application ready in ${(appReadyTime - appStartTime).toFixed(2)} ms`,
    );
  }

  const onDisplayChange = () => { void handleDisplayChange().catch(console.error); };
  screen.on("display-added", onDisplayChange);
  screen.on("display-removed", onDisplayChange);
  screen.on("display-metrics-changed", onDisplayChange);
});

const mainWindowOptions = {
  frame: false,
  transparent: true,
  minWidth: 960,
  minHeight: 548,
  icon: `${derivedSrcDir}/icon.png`,
  paintWhenInitiallyHidden: true,
  show: false,
  webPreferences: {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
    v8CacheOptions: "bypassHeatCheck",
    userGesture: true,
    backgroundThrottling: false,
    experimentalFeatures: true,
    autoplayPolicy: "no-user-gesture-required",
    preload: path.join(derivedSrcDir, "control-window", "app_preload.min.mjs"),
    devTools: isDevMode,
  },
};
