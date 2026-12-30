/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

// The utility process owns networking. Player code only runs in QuickJS.
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import quickJSVariant from "@jitl/quickjs-singlefile-cjs-release-sync";
import { parentPort as threadParentPort } from "node:worker_threads";

const hostPort = process.parentPort ?? threadParentPort;

let innertubePromise = null;
let interpreter;
const youtubePathNTransformCache = new Map();
const youtubeMetadataCache = new Map();

const YOUTUBE_LIVE_INFO_CLIENTS = [
  "IOS",
  "ANDROID_VR",
  "WEB",
  "ANDROID",
];

const YOUTUBE_VOD_INFO_CLIENTS = [
  "TV_SIMPLY",
  "WEB_EMBEDDED",
  "MWEB",
  "ANDROID_VR",
  "IOS",
];

function postToHost(message) {
  hostPort?.postMessage(message);
}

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

// Cache the WASM module only. Each evaluation gets a fresh runtime with no
// module loader, host callbacks, environment, filesystem or IPC capabilities.
export async function evaluatePlayerScript({ output }) {
  if (typeof output !== "string" || output.length > 4 * 1024 * 1024) {
    throw new Error("Invalid YouTube player script");
  }
  interpreter ??= newQuickJSWASMModuleFromVariant(quickJSVariant).catch(error => {
    interpreter = null;
    throw error;
  });
  const engine = await interpreter;
  const deadline = performance.now() + 1000;
  const result = engine.evalCode(`(function () { "use strict";\n${output}\n})()`, {
    shouldInterrupt: () => performance.now() >= deadline,
    memoryLimitBytes: 32 * 1024 * 1024,
    maxStackSizeBytes: 512 * 1024,
  });
  const tokens = {};
  for (const key of ["n", "sig"]) {
    const value = result?.[key];
    if (typeof value === "string" && value.length <= 8192) tokens[key] = value;
  }
  if (!Object.keys(tokens).length) throw new Error("Invalid YouTube player result");
  return tokens;
}

async function resolveUtilityFetch() {
  try {
    const electron = await import("electron");
    if (typeof electron?.net?.fetch === "function") {
      return electron.net.fetch.bind(electron.net);
    }
  } catch {
    // Running outside Electron (e.g. node:worker_threads unit tests).
  }
  return typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
}

async function getInnertube() {
  if (!innertubePromise) {
    innertubePromise = (async () => {
      const { Innertube, Platform } = await import("youtubei.js");
      Platform.shim.eval = evaluatePlayerScript;
      const po = process.env.EMS_YOUTUBE_PO_TOKEN?.trim();
      const sessionFetch = await resolveUtilityFetch();
      return Innertube.create({
        generate_session_locally: true,
        ...(sessionFetch ? { fetch: sessionFetch } : {}),
        ...(po ? { po_token: po } : {}),
      });
    })().catch((err) => {
      innertubePromise = null;
      throw err;
    });
  }
  return innertubePromise;
}

export function youtubePathParts(url) {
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

export function shouldFilterOutAudioFormat(format) {
  if (!format?.has_audio) return false;
  if (format.has_video) return false;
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

export async function transformYoutubePathNUrl(url) {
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

  return { originalN, transformedN };
}

export async function getYouTubeMetadata(url) {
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

export async function resolveYouTubeStream(url) {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    throw new Error(`Could not extract a YouTube video ID from: ${url}`);
  }
  const yt = await getInnertube();
  const player = yt.session?.player;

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

hostPort?.on("message", async (rawEvent) => {
  const message =
    process.parentPort && rawEvent && typeof rawEvent === "object" && "data" in rawEvent
      ? rawEvent.data
      : rawEvent;
  const { id, action, payload } = message || {};

  if (action === "shutdown") {
    postToHost({ id, result: { ok: true } });
    setImmediate(() => process.exit(0));
    return;
  }

  try {
    let result;
    switch (action) {
      case "getMetadata":
        result = await getYouTubeMetadata(payload?.url);
        break;
      case "resolveStream":
        result = await resolveYouTubeStream(payload?.url);
        break;
      case "transformPathN":
        result = await transformYoutubePathNUrl(payload?.url);
        break;
      default:
        throw new Error(`Unknown YouTube worker action: ${action}`);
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
});
