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

import { contextBridge, ipcRenderer, webUtils } from "electron/renderer";
import { FadeOut, attachCubicWaveShaper } from "../shared/audioFx.min.mjs";
import {
  createEmsMediaLruCache,
  isEmsMediaEligiblePath,
  localPathFromFileUrl,
} from "../shared/ems-media-url.min.mjs";

let bibleInitialized = false;
let bibleInitPromise = null;
let songsInitialized = false;
let songsInitPromise = null;
let timeRemainingPort = null;
let timeRemainingTickListener = null;

function closeTimeRemainingPort() {
  if (!timeRemainingPort) return;

  const port = timeRemainingPort;
  timeRemainingPort = null;
  port.onmessage = null;

  try {
    port.close();
  } catch {}
}

function handleTimeRemainingMessage(messageEvent) {
  try {
    timeRemainingTickListener(
      messageEvent.data[0],
      messageEvent.data[1],
      messageEvent.data[2],
      messageEvent.data[3],
    );
  } catch (err) {
    console.error("timeRemaining tick listener failed:", err);
  }
}

const MAX_EMS_MEDIA_URL_CACHE = 4096;
const emsMediaUrlCache = createEmsMediaLruCache(MAX_EMS_MEDIA_URL_CACHE);
const inFlightEmsMediaPrewarms = new Map();

function rememberEmsMediaUrl(filePath, url) {
  if (typeof filePath !== "string" || typeof url !== "string" || !filePath || !url) return;
  emsMediaUrlCache.set(filePath, url);
}

function cacheEmsMediaEntries(entries) {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (Array.isArray(entry)) {
      rememberEmsMediaUrl(entry[0], entry[1]);
    }
  }
}

ipcRenderer.on("ems-media-registered", (_event, entries) => {
  cacheEmsMediaEntries(entries);
});

ipcRenderer.on("timeRemaining-port", (event) => {
  const port = event.ports?.[0];
  if (!port) return;

  closeTimeRemainingPort();
  timeRemainingPort = port;
  timeRemainingPort.onmessage = handleTimeRemainingMessage;
  timeRemainingPort.start?.();
});

async function initializeBible() {
  if (bibleInitialized) return;
  if (!bibleInitPromise) {
    bibleInitPromise = (async () => {
      try {
        await ipcRenderer.invoke("bible-rpc", "bible.ready", []);
        bibleInitialized = true;
      } catch (err) {
        bibleInitPromise = null;
        throw err;
      }
    })();
  }
  return bibleInitPromise;
}

async function initializeSongs() {
  if (songsInitialized) return;
  if (!songsInitPromise) {
    songsInitPromise = (async () => {
      try {
        await ipcRenderer.invoke("songs-rpc", "songs.ready", []);
        songsInitialized = true;
      } catch (err) {
        songsInitPromise = null;
        throw err;
      }
    })();
  }
  return songsInitPromise;
}

async function callBible(method, params = []) {
  await initializeBible();
  return ipcRenderer.invoke("bible-rpc", method, params);
}

async function callSongs(method, params = []) {
  await initializeSongs();
  return ipcRenderer.invoke("songs-rpc", method, params);
}

// Keep a large selection from becoming one long-running RPC call. Song files are
// committed individually by the sidecar, so a slow filesystem can otherwise hit
// the fixed RPC deadline after only part of the selection has been written.
const SONG_IMPORT_BATCH_SIZE = 50;

async function importEasyWorshipLibrary(path, folderId, review, combined) {
  const pages = [];
  let after = null;
  while (true) {
    const preview = await callSongs("songs.previewEasyWorship", [{ path, after }]);
    const rows = preview.rows ?? [];
    if (!rows.length) break;
    pages.push(rows);
    after = rows.at(-1).rowId;
  }
  const requested = await review(pages.flat());
  if (!requested?.length) {
    combined.dismissed = true;
    return;
  }
  const ids = new Set(requested);
  let lastID;
  for (const rows of pages) {
    const selected = Object.fromEntries(rows
      .filter(row => !row.error && ids.has(row.rowId))
      .map(row => [row.rowId, row.fingerprint]));
    if (!Object.keys(selected).length) continue;
    let result;
    try {
      result = await callSongs("songs.importEasyWorship", [{ path, selected, folderId }]);
    } catch (error) {
      for (const row of rows.filter(row => Object.hasOwn(selected, row.rowId))) {
        combined.failed.push({ path: row.title || path, error: error.message || "Import could not be confirmed" });
      }
      continue;
    }
    combined.imported.push(...(result.imported ?? []));
    combined.failed.push(...(result.failed ?? []));
    combined.skipped += result.skipped ?? 0;
    lastID = result.imported?.at(-1) ?? lastID;
  }
  if (lastID) combined.lastSong = await callSongs("songs.get", [lastID]);
}

async function importSongFiles(paths, options = {}) {
  const allPaths = Array.isArray(paths) ? paths.filter(Boolean) : [];
  const libraryPath = path => /(?:^|[\\/])Songs\.db$/i.test(path) || /\.ewp$/i.test(path);
  const selectedPaths = allPaths.filter(path => !libraryPath(path));
  const requestOptions = {
    defaultFolderId: options.defaultFolderId ?? null,
    search: {
      query: options.search?.query ?? "",
      folderId: options.search?.folderId ?? null,
      all: options.search?.all === true,
      unfiled: options.search?.unfiled === true,
    },
  };
  const combined = {
    imported: [],
    skipped: 0,
    failed: [],
    lastSong: null,
    folders: null,
    searchResults: null,
  };

  for (const path of new Set(allPaths.filter(libraryPath))) {
    try {
      await importEasyWorshipLibrary(path, requestOptions.defaultFolderId, options.reviewEasyWorship, combined);
    } catch (error) {
      combined.failed.push({ path, error: error.message || "EasyWorship import failed" });
    }
  }

  for (let offset = 0; offset < selectedPaths.length; offset += SONG_IMPORT_BATCH_SIZE) {
    const batch = selectedPaths.slice(offset, offset + SONG_IMPORT_BATCH_SIZE);
    let result;
    try {
      result = await callSongs("songs.importFiles", [{
        ...requestOptions,
        paths: batch,
      }]);
    } catch (err) {
      // A single batch failing (e.g. an RPC timeout on a slow disk) must not
      // abort the whole import: earlier batches may already be committed, and
      // later batches would otherwise be skipped without ever being attempted
      // or reported, making it look like files vanished. Record the whole
      // batch as failed and keep going so every selected file is accounted for.
      const message = err instanceof Error && err.message ? err.message : "Import failed";
      for (const failedPath of batch) {
        combined.failed.push({ path: failedPath, error: message });
      }
      continue;
    }

    if (Array.isArray(result?.imported)) combined.imported.push(...result.imported);
    if (Array.isArray(result?.failed)) combined.failed.push(...result.failed);
    if (result?.lastSong) combined.lastSong = result.lastSong;
    if (Array.isArray(result?.folders)) combined.folders = result.folders;
    if (Array.isArray(result?.searchResults)) combined.searchResults = result.searchResults;
  }

  return combined;
}

const bibleAPI = {
  waitForReady: () => initializeBible(),
  getVersions: () => callBible("bible.getVersions"),
  listAllVersions: () => callBible("bible.versions.list", []),
  hasEasyWorshipInstallation: () => callBible("bible.hasEasyWorshipInstallation"),
  getText: (version, book, verse) => callBible("bible.getText", [version, book, verse]),
  getBookInfo: (version, name) => callBible("bible.getBookInfo", [version, name]),
  getChapterInfo: (version, name, chapterNumber) =>
    callBible("bible.getChapterInfo", [version, name, chapterNumber]),
  resolveReference: (version, reference) =>
    callBible("bible.resolveReference", [version, reference]),
  getPassage: (version, reference) => callBible("bible.getPassage", [version, reference]),
  getBookMetadata: (version) => callBible("bible.getBookMetadata", [version]),
  searchText: (version, query, options = {}) =>
    callBible("bible.searchText", [version, query, options]),
  suggestReferences: (version, input) =>
    input === undefined
      ? callBible("bible.suggestReferences", [version])
      : callBible("bible.suggestReferences", [version, input]),
  reportUsage: (event) => callBible("bible.reportUsage", [event]),
  openAttributionUrl: (version, url) => callBible("bible.openAttributionUrl", [version, url]),
  openCopyrightPage: (version = "") =>
    ipcRenderer.invoke("open-bible-copyright-window", version ? { version } : {}),
  listProviders: () => callBible("bible.providers.list", []),
  configureProvider: (providerId, config) =>
    callBible("bible.providers.configure", [providerId, config]),
  purgeProviderCache: (providerId = "") =>
    callBible("bible.providers.purgeCache", providerId ? [providerId] : []),
  onProvidersChanged: (listener) => {
    if (typeof listener !== "function") return () => {};
    const wrapped = () => listener();
    ipcRenderer.on("bible-providers-changed", wrapped);
    return () => ipcRenderer.removeListener("bible-providers-changed", wrapped);
  },
};

const songsAPI = {
  waitForReady: () => initializeSongs(),
  search: (query = "", options = {}) =>
    callSongs("songs.search", [{
      query,
      interactive: options.interactive === true,
      lexicalOnly: options.lexicalOnly === true,
      folderId: options.folderId ?? null,
      all: options.all === true,
      unfiled: options.unfiled === true,
    }]),
  get: (id) => callSongs("songs.get", [id]),
  save: (song, originalJSON) => callSongs("songs.save", [song, originalJSON]),
  delete: (id) => callSongs("songs.delete", [id]),
  listFolders: () => callSongs("songs.folders.list", []),
  createFolder: (name) => callSongs("songs.folders.create", [name]),
  renameFolder: (id, name) => callSongs("songs.folders.rename", [id, name]),
  deleteFolder: (id) => callSongs("songs.folders.delete", [id]),
  moveToFolder: (songId, folderId) => callSongs("songs.moveToFolder", [songId, folderId ?? null]),
  resetDatabase: () => callSongs("songs.resetDatabase", []),
  importFiles: (paths, options = {}) => importSongFiles(paths, options),
  parseLyricsText: (text) => callSongs("songs.parseLyricsText", [text]),
};

const slidesAPI = {
  waitForReady: () => ipcRenderer.invoke("slides:ready"),
  list: (options = {}) => ipcRenderer.invoke("slides:list", options),
  get: (id) => ipcRenderer.invoke("slides:get", id),
  save: (deck) => ipcRenderer.invoke("slides:save", deck),
  delete: (id) => ipcRenderer.invoke("slides:delete", id),
  duplicate: (id, options = {}) => ipcRenderer.invoke("slides:duplicate", id, options),
  listFolders: () => ipcRenderer.invoke("slides:list-folders"),
  createFolder: (name) => ipcRenderer.invoke("slides:create-folder", name),
  renameFolder: (id, name) => ipcRenderer.invoke("slides:rename-folder", id, name),
  deleteFolder: (id) => ipcRenderer.invoke("slides:delete-folder", id),
  moveToFolder: (deckId, folderId) => ipcRenderer.invoke("slides:move-to-folder", deckId, folderId ?? null),
};

contextBridge.exposeInMainWorld("electron", {
  ipcRenderer: {
    send: ipcRenderer.send.bind(ipcRenderer),
    on: ipcRenderer.on.bind(ipcRenderer),
    once: ipcRenderer.once.bind(ipcRenderer),
    invoke: ipcRenderer.invoke.bind(ipcRenderer),
  },
  timeRemaining: {
    onTick: (listener) => {
      if (typeof listener !== "function") return () => {};
      timeRemainingTickListener = listener;
      return () => {
        if (timeRemainingTickListener === listener) {
          timeRemainingTickListener = null;
        }
      };
    },
    isPortReady: () => Boolean(timeRemainingPort),
  },
  __dirname: import.meta.dirname,
  // Synchronously returns the opaque ems-media URL for a local video/deck,
  // checking the preload push/batch cache first so live cues avoid sendSync.
  emsMediaUrlForPath: (filePath) => {
    if (typeof filePath !== "string" || filePath.length === 0) return "";
    const cached = emsMediaUrlCache.get(filePath);
    if (cached !== undefined) return cached;
    const registered = ipcRenderer.sendSync("ems-media-register-path", filePath) || "";
    if (registered) rememberEmsMediaUrl(filePath, registered);
    return registered;
  },
  prewarmEmsMediaPaths: async (filePaths) => {
    if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
    const allPairs = [];
    const missing = [];
    const pendingInFlight = [];
    const seen = new Set();
    for (const raw of filePaths) {
      if (typeof raw !== "string" || raw.length === 0) continue;
      const localPath = /^file:\/\//i.test(raw) ? localPathFromFileUrl(raw) : raw;
      if (!localPath || !isEmsMediaEligiblePath(localPath) || seen.has(localPath)) continue;
      seen.add(localPath);
      const cached = emsMediaUrlCache.get(localPath);
      if (cached !== undefined) {
        allPairs.push([localPath, cached]);
        continue;
      }
      const inFlight = inFlightEmsMediaPrewarms.get(localPath);
      if (inFlight) {
        pendingInFlight.push(inFlight.then((url) => (url ? [localPath, url] : null)));
        continue;
      }
      missing.push(localPath);
    }
    for (let offset = 0; offset < missing.length; offset += 512) {
      const chunk = missing.slice(offset, offset + 512);
      const chunkInFlight = new Map();
      const chunkPromise = ipcRenderer
        .invoke("ems-media-register-paths", chunk)
        .then((pairs) => {
          cacheEmsMediaEntries(pairs);
          return Array.isArray(pairs) ? pairs : [];
        });
      for (const localPath of chunk) {
        const perPath = chunkPromise.then(
          () => emsMediaUrlCache.get(localPath) || "",
          () => "",
        );
        chunkInFlight.set(localPath, perPath);
        inFlightEmsMediaPrewarms.set(localPath, perPath);
      }
      try {
        const pairs = await chunkPromise;
        for (const pair of pairs) allPairs.push(pair);
      } finally {
        for (const [localPath, perPath] of chunkInFlight) {
          if (inFlightEmsMediaPrewarms.get(localPath) === perPath) {
            inFlightEmsMediaPrewarms.delete(localPath);
          }
        }
      }
    }
    if (pendingInFlight.length > 0) {
      const settled = await Promise.all(pendingInFlight);
      for (const pair of settled) {
        if (pair) allPairs.push(pair);
      }
    }
    return allPairs;
  },
  bibleAPI,
  songsAPI,
  slidesAPI,
  webUtils,
  attachCubicWaveShaper,

  createFadeOut: (duration = 3, debug = false) => {
    const fade = new FadeOut(duration, debug);
    return {
      attach: (mediaEl, limiter = null) => fade.attach(mediaEl, limiter),
      fade: (mediaEl, onComplete) => fade.fade(mediaEl, onComplete),
      cancel: (mediaEl) => fade.cancel(mediaEl),
      detach: (mediaEl) => fade.detach(mediaEl),
      detachAll: () => fade.detachAll(),
    };
  },
});

contextBridge.exposeInMainWorld("windowControls", {
  minimize: () => ipcRenderer.send("minimize-window"),
  maximize: () => ipcRenderer.send("maximize-window"),
  onMaximizeChange: (callback) => ipcRenderer.on("maximize-change", callback),
});
