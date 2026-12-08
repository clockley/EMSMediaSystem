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

const { contextBridge, ipcRenderer } = require("electron/renderer");

const audioFxPromise = import(`../shared/audioFx.min.mjs`);
let timeRemainingPort = null;
const TIME_REMAINING_PAYLOAD = [0, 0, 0, ""];
const TIME_REMAINING_PAYLOAD_NO_FILE = [0, 0, 0];

const MAX_EMS_MEDIA_URL_CACHE = 4096;

function createO1LruCache(capacity) {
  const maxEntries = Number.isFinite(capacity) ? Math.max(0, Math.trunc(capacity)) : 0;
  const map = new Map();
  const root = { key: undefined, value: undefined, prev: null, next: null };
  root.prev = root;
  root.next = root;
  const appendMru = (node) => {
    const last = root.prev;
    node.prev = last;
    node.next = root;
    last.next = node;
    root.prev = node;
  };
  const moveToMru = (node) => {
    if (root.prev === node) return;
    node.prev.next = node.next;
    node.next.prev = node.prev;
    appendMru(node);
  };
  return {
    get(key) {
      const node = map.get(key);
      if (!node) return undefined;
      moveToMru(node);
      return node.value;
    },
    set(key, value) {
      if (maxEntries <= 0) return;
      let node = map.get(key);
      if (node) {
        node.value = value;
        moveToMru(node);
        return;
      }
      if (map.size >= maxEntries) {
        const evicted = root.next;
        map.delete(evicted.key);
        evicted.key = key;
        evicted.value = value;
        moveToMru(evicted);
        map.set(key, evicted);
        return;
      }
      node = { key, value, prev: null, next: null };
      appendMru(node);
      map.set(key, node);
    },
  };
}

const emsMediaUrlCache = createO1LruCache(MAX_EMS_MEDIA_URL_CACHE);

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

(function seedInitialEmsMediaUrls(argv) {
  const prefix = "__ems-media-map=";
  for (const arg of argv) {
    if (typeof arg !== "string" || !arg.startsWith(prefix)) continue;
    try {
      cacheEmsMediaEntries(JSON.parse(arg.slice(prefix.length)));
    } catch {}
  }
})(process.argv);

ipcRenderer.on("ems-media-registered", (_event, entries) => {
  cacheEmsMediaEntries(entries);
});

function mediaWindowBirth(argv) {
  const prefix = "__media-birth=";
  const named = argv.find((arg) => arg.startsWith(prefix));
  // Main appends audience-session and alert options after the control window's
  // arguments. Older callers send a bare timestamp, so find it by value rather
  // than assuming it is still the last argument.
  const value = named === undefined
    ? [...argv].reverse().find((arg) => /^\d+(?:\.\d+)?$/.test(arg))
    : named.slice(prefix.length);
  const timestamp = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(timestamp) && timestamp >= 0
    ? timestamp
    : null;
}

ipcRenderer.on("timeRemaining-port", (event) => {
  const [port] = event.ports || [];
  if (!port) return;

  if (timeRemainingPort) {
    try {
      timeRemainingPort.close();
    } catch {}
  }

  timeRemainingPort = port;
  timeRemainingPort.start?.();
});

function postTimeRemainingPayload(payload) {
  if (!timeRemainingPort) return false;
  try {
    timeRemainingPort.postMessage(payload);
    return true;
  } catch {
    try {
      timeRemainingPort.close();
    } catch {}
    timeRemainingPort = null;
    return false;
  }
}

function sendTimeRemainingTick(duration, currentTime, timestamp, mediaFile) {
  const hasMediaFile = typeof mediaFile === "string" && mediaFile.length > 0;
  const payload = hasMediaFile
    ? TIME_REMAINING_PAYLOAD
    : TIME_REMAINING_PAYLOAD_NO_FILE;
  payload[0] = duration;
  payload[1] = currentTime;
  payload[2] = timestamp;
  if (hasMediaFile) {
    payload[3] = mediaFile;
  }
  return postTimeRemainingPayload(payload);
}

function exposeMediaApi() {
  const video = document.getElementById("bigPlayer");

  contextBridge.exposeInMainWorld("api", {
    video,
  });
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", exposeMediaApi, { once: true });
} else {
  exposeMediaApi();
}

contextBridge.exposeInMainWorld("electron", {
  ipcRenderer: {
    send: ipcRenderer.send.bind(ipcRenderer),
    on: ipcRenderer.on.bind(ipcRenderer),
    invoke: ipcRenderer.invoke.bind(ipcRenderer),
  },
  timeRemaining: {
    sendTick: sendTimeRemainingTick,
    isPortReady: () => Boolean(timeRemainingPort),
  },
  attachCubicWaveShaper: async (...args) => {
    const { attachCubicWaveShaper } = await audioFxPromise;
    return attachCubicWaveShaper(...args);
  },
  argv: process.argv,
  birth: mediaWindowBirth(process.argv),
  emsMediaUrlForPath: (filePath) => {
    if (typeof filePath !== "string" || filePath.length === 0) return "";
    const cached = emsMediaUrlCache.get(filePath);
    if (cached !== undefined) return cached;
    const registered = ipcRenderer.sendSync("ems-media-register-path", filePath) || "";
    if (registered) rememberEmsMediaUrl(filePath, registered);
    return registered;
  },

  createFadeOut: (duration = 3, debug = false) => {
    const fadePromise = audioFxPromise.then(
      ({ FadeOut }) => new FadeOut(duration, debug),
    );
    return {
      attach: async (mediaEl, limiter = null) =>
        (await fadePromise).attach(mediaEl, limiter),
      fade: async (mediaEl, onComplete) =>
        (await fadePromise).fade(mediaEl, onComplete),
      cancel: async (mediaEl) => (await fadePromise).cancel(mediaEl),
      detach: async (mediaEl) => (await fadePromise).detach(mediaEl),
      detachAll: async () => (await fadePromise).detachAll(),
    };
  },
});
