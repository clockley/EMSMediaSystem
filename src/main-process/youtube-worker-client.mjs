/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { randomUUID } from "node:crypto";

const DEFAULT_TIMEOUTS = Object.freeze({
  getMetadata: 20_000,
  resolveStream: 30_000,
  transformPathN: 10_000,
});

const METADATA_CACHE_LIMIT = 256;
const PATH_N_CACHE_LIMIT = 512;

export function extractYouTubeVideoId(input) {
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

function mediaURL(value) {
  if (typeof value !== "string") return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return null;
  return /(^|\.)googlevideo\.com$/i.test(url.hostname) ? url : null;
}

function youtubePathParts(url) {
  try {
    const u = mediaURL(url);
    if (!u) return null;
    const raw = u.pathname.split("/");
    return {
      url: u,
      raw,
      decoded: raw.map((part) => decodeURIComponent(part)),
    };
  } catch {
    return null;
  }
}

function reconstructError(message, code, name) {
  const err = new Error(
    typeof message === "string" && message.length > 0
      ? message
      : "YouTube resolver request failed",
  );
  if (typeof name === "string" && name.length > 0) err.name = name;
  if (typeof code === "string" && code.length > 0) err.code = code;
  return err;
}

function setBounded(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    map.delete(map.keys().next().value);
  }
}

/**
 * Isolated utilityProcess client for YouTube resolution (`youtube-worker.mjs`).
 * Enforces per-request timeouts, kills & recycles hung workers, and keeps
 * bounded in-main caches so repeat metadata / `n` token lookups skip IPC.
 */
export function createYouTubeWorkerClient({
  utilityProcess = null,
  workerPath,
  serviceName = "EMS YouTube Resolver",
  getEnv = () => ({}),
  spawnWorker = null,
  timeouts = {},
} = {}) {
  const actionTimeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const metadataCache = new Map();
  const pathNTransformCache = new Map();

  let activeSession = null;
  let closePromise = null;
  let closed = false;

  function normalizeIncomingMessage(raw) {
    if (raw && typeof raw === "object" && "id" in raw) return raw;
    if (raw && typeof raw === "object" && raw.data && typeof raw.data === "object") {
      return raw.data;
    }
    return null;
  }

  function rejectSessionPending(session, reason) {
    const entries = [...session.pending.values()];
    session.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
  }

  function terminateSession(session) {
    if (session.terminated) return;
    session.terminated = true;
    try {
      const child = session.child;
      if (typeof child.kill === "function") child.kill();
      else child.terminate?.()?.catch?.(() => {});
    } catch {}
  }

  function recycleSession(session, reason) {
    if (activeSession === session) {
      activeSession = null;
    }
    session.closing = true;
    rejectSessionPending(session, reason);
    terminateSession(session);
  }

  function ensureSession() {
    if (activeSession) return activeSession;
    if (closed || closePromise) {
      throw new Error("YouTube resolver is shutting down");
    }
    const instance =
      typeof spawnWorker === "function"
        ? spawnWorker({ workerPath, serviceName, env: getEnv() })
        : utilityProcess.fork(workerPath, [], {
            serviceName,
            env: getEnv(),
          });

    const session = {
      child: instance,
      pending: new Map(),
      closing: false,
      terminated: false,
    };

    const detachListeners = () => {
      instance.removeListener?.("message", handleMessage);
      instance.removeListener?.("error", handleError);
    };

    const handleMessage = (raw) => {
      const msg = normalizeIncomingMessage(raw);
      if (!msg || !msg.id) return;
      const entry = session.pending.get(msg.id);
      if (!entry) return;
      session.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (Object.prototype.hasOwnProperty.call(msg, "error") && msg.error !== undefined) {
        entry.reject(reconstructError(msg.error, msg.errorCode, msg.errorName));
      } else {
        entry.resolve(msg.result);
      }
    };

    const handleExit = (code) => {
      detachListeners();
      if (activeSession === session) {
        activeSession = null;
      }
      if (session.pending.size > 0) {
        rejectSessionPending(
          session,
          new Error(
            session.closing
              ? "YouTube resolver exited during shutdown"
              : `YouTube resolver exited unexpectedly (code ${code ?? "unknown"})`,
          ),
        );
      }
    };

    const handleError = (err) => {
      if (activeSession === session) {
        activeSession = null;
      }
      instance.removeListener?.("message", handleMessage);
      rejectSessionPending(session, err instanceof Error ? err : new Error(String(err)));
      terminateSession(session);
    };

    instance.on("message", handleMessage);
    instance.once("exit", handleExit);
    instance.on?.("error", handleError);
    activeSession = session;
    try {
      instance.start?.();
    } catch (error) {
      handleError(error);
      throw error;
    }
    if (activeSession !== session) throw new Error("YouTube resolver stopped during startup");
    return session;
  }

  function call(action, payload = {}, timeoutMs = actionTimeouts[action] ?? 30_000) {
    return new Promise((resolve, reject) => {
      let session;
      try {
        session = ensureSession();
      } catch (err) {
        reject(err);
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        if (!session.pending.has(id)) return;
        const timeoutError = new Error(`YouTube resolver timed out: ${action}`);
        timeoutError.code = "ETIMEDOUT";
        // Recycle the worker so runaway remote player JS cannot wedge future calls.
        recycleSession(session, timeoutError);
      }, timeoutMs);
      timer.unref?.();

      session.pending.set(id, { resolve, reject, timer });
      try {
        session.child.postMessage({ id, action, payload });
      } catch (err) {
        session.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async function getMetadata(url) {
    const videoId = extractYouTubeVideoId(url);
    if (!videoId) {
      throw new Error(`Could not extract a YouTube video ID from: ${url}`);
    }
    const cached = metadataCache.get(videoId);
    if (cached) return cached;
    const metadata = await call("getMetadata", { url });
    if (metadata && typeof metadata === "object") {
      setBounded(metadataCache, videoId, metadata, METADATA_CACHE_LIMIT);
    }
    return metadata;
  }

  async function resolveStream(url) {
    const videoId = extractYouTubeVideoId(url);
    if (!videoId) {
      return Promise.reject(new Error(`Could not extract a YouTube video ID from: ${url}`));
    }
    const result = await call("resolveStream", { url });
    if (result?.type === "dash" && typeof result.manifest === "string" && result.manifest.length) {
      return { type: "dash", manifest: result.manifest, sessionMode: "browser" };
    }
    const type = result?.type;
    if ((type === "hls" || type === "progressive") && mediaURL(result.url)) {
      return { type, url: result.url, sessionMode: type === "hls" ? "ios-live" : "browser" };
    }
    throw new Error("Invalid YouTube playback response");
  }

  async function transformPathN(url) {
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

    let token = pathNTransformCache.get(originalN);
    if (!token) {
      const result = await call("transformPathN", { url });
      token = result?.transformedN;
      if (result?.originalN !== originalN || typeof token !== "string" ||
          !/^[A-Za-z0-9_-]{1,8192}$/.test(token)) return null;
      setBounded(pathNTransformCache, originalN, token, PATH_N_CACHE_LIMIT);
      setBounded(pathNTransformCache, token, token, PATH_N_CACHE_LIMIT);
    }
    // Only replace the requested path segment. The worker never selects a destination.
    parsed.raw[nIndex + 1] = token;
    parsed.url.pathname = parsed.raw.join("/");
    return parsed.url.href;
  }

  function close({ permanent = false } = {}) {
    if (permanent) closed = true;
    if (closePromise) return closePromise;
    const session = activeSession;
    if (!session) return Promise.resolve();
    session.closing = true;
    activeSession = null;
    const active = session.child;
    closePromise = new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (session.pending.size > 0) {
          rejectSessionPending(session, new Error("YouTube resolver closed"));
        }
        resolve();
      };
      const timer = setTimeout(() => {
        terminateSession(session);
        done();
      }, 500);
      timer.unref?.();
      active.once("exit", done);
      try {
        active.postMessage({ id: "__shutdown__", action: "shutdown", payload: {} });
      } catch {
        terminateSession(session);
        done();
      }
    }).finally(() => {
      closePromise = null;
    });
    return closePromise;
  }

  return {
    getMetadata,
    resolveStream,
    transformPathN,
    close,
    isRunning() {
      return activeSession !== null;
    },
  };
}
