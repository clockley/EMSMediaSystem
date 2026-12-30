/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { realpath, stat as statPath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EMS_APP_ORIGIN,
  EMS_APP_SCHEME,
  fromAppLocalUrl,
} from "../shared/app-local-url.mjs";
import { classifyMediaFile } from "../shared/media-library-contract.mjs";
import {
  createFileRangeStream,
  parseByteRange,
} from "./media-protocol.mjs";

export { EMS_APP_ORIGIN, EMS_APP_SCHEME };

export const EMS_APP_SCHEME_PRIVILEGES = Object.freeze({
  standard: true,
  secure: true,
  supportFetchAPI: true,
  stream: true,
  codeCache: true,
});

// Use the library's media formats plus renderer assets and container overrides.
const LOCAL_ASSET_TYPES = Object.freeze({
  ".m4v": "video/mp4",
  ".ogg": "application/ogg",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".pdf": "application/pdf",
  ".bin": "application/octet-stream",
});

const APP_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
});

function textResponse(status, message) {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function localContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return LOCAL_ASSET_TYPES[ext] || classifyMediaFile(ext)?.mimeType;
}

function contentTypeForPath(filePath) {
  return APP_TYPES[path.extname(filePath).toLowerCase()] || localContentType(filePath) || "application/octet-stream";
}

/**
 * Build an `ems-app://app/...` URL for an app-bundled HTML page.
 */
export function appPageUrl(relativePath, { query, hash } = {}) {
  const normalized = String(relativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized ? normalized.split("/").map(encodeURIComponent) : [];
  const url = new URL(`${EMS_APP_ORIGIN}/${segments.join("/")}`);
  if (query && typeof query === "object") {
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, String(value ?? ""));
    }
  }
  if (hash) {
    url.hash = String(hash);
  }
  return url.href;
}

// Use the same inverse as the renderer. A UNC server is the file URL's
// authority, while a drive letter belongs to the pathname.
export function appLocalFilePath(url, platform = process.platform) {
  const fileUrl = fromAppLocalUrl(url);
  if (fileUrl === url) return null;
  return fileURLToPath(fileUrl, { windows: platform === "win32" });
}

function isInside(root, filePath) {
  const relative = path.relative(root, filePath);
  return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function abortedResponse() {
  return new Response(null, { status: 499 });
}

/**
 * Serve packaged renderer resources through Chromium's native loader to
 * retain Last-Modified for the code cache. Keep user files on a separate,
 * non-executable path, with the same identity checks for full and range reads.
 */
export function createEmsAppProtocolHandler({
  appRoot,
  assetRoots = ["."],
  nativeFileFetch,
  platform = process.platform,
}) {
  const resolvedRoot = path.resolve(appRoot);
  const roots = assetRoots.map(dir => path.resolve(resolvedRoot, dir));
  const canonicalRoots = new Map();
  // Electron's ASAR loader omits Last-Modified and its virtual stat timestamps
  // change at each launch. Use the archive's real mtime for bundled resources.
  const archiveModified = process.versions.electron && /\.asar$/i.test(resolvedRoot)
    ? createRequire(import.meta.url)("original-fs").promises.stat(resolvedRoot)
      .then(info => info.mtime.toUTCString(), () => null)
    : null;

  return async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return textResponse(400, "Bad request");
    }
    if (url.protocol !== `${EMS_APP_SCHEME}:` || url.host.toLowerCase() !== "app" || url.username || url.password) {
      return textResponse(404, "Not found");
    }
    const origin = request.headers?.get?.("origin");
    if (origin && origin !== EMS_APP_ORIGIN) return textResponse(403, "Forbidden");
    const method = String(request.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return textResponse(405, "Method not allowed");
    if (request.signal?.aborted) return abortedResponse();

    let filePath;
    try {
      filePath = appLocalFilePath(url.href, platform);
    } catch {
      return textResponse(404, "Not found");
    }
    const local = filePath !== null;
    if (!local) {
      let decoded;
      try {
        decoded = decodeURIComponent(url.pathname);
      } catch {
        return textResponse(400, "Bad request");
      }
      if (decoded.includes("\0")) return textResponse(400, "Bad request");
      filePath = path.resolve(resolvedRoot, `.${decoded}`);
      const root = roots.find(dir => isInside(dir, filePath));
      if (!root) return textResponse(403, "Forbidden");
      try {
        // Check the actual target as well as the URL, including in dev trees
        // where node_modules packages themselves can be symlinks.
        if (!canonicalRoots.has(root)) canonicalRoots.set(root, await realpath(root));
        filePath = await realpath(filePath);
        if (!isInside(canonicalRoots.get(root), filePath)) return textResponse(403, "Forbidden");
      } catch {
        return textResponse(404, "Not found");
      }
    } else {
      if (!localContentType(filePath)) return textResponse(403, "Forbidden");
      try {
        filePath = await realpath(filePath);
      } catch {
        return textResponse(404, "Not found");
      }
      if (!localContentType(filePath)) return textResponse(403, "Forbidden");
    }
    const lastModified = !local && archiveModified ? await archiveModified : null;
    if (request.signal?.aborted) return abortedResponse();

    const rangeHeader = request.headers?.get?.("range");
    if (!local && !rangeHeader && method === "GET") {
      let upstream;
      try {
        upstream = await nativeFileFetch(pathToFileURL(filePath).href, {
          method: "GET",
          signal: request.signal,
        });
      } catch {
        return request.signal?.aborted ? abortedResponse() : textResponse(404, "Not found");
      }
      if (request.signal?.aborted || !upstream?.ok) {
        await upstream?.body?.cancel().catch(() => {});
        return request.signal?.aborted ? abortedResponse() : textResponse(404, "Not found");
      }
      if (!lastModified || upstream.headers.has("Last-Modified")) return upstream;
      const headers = new Headers(upstream.headers);
      headers.set("Last-Modified", lastModified);
      return new Response(upstream.body, { status: upstream.status, headers });
    }

    let info;
    try {
      info = await statPath(filePath);
    } catch {
      return textResponse(404, "Not found");
    }
    if (request.signal?.aborted) return abortedResponse();
    if (!info.isFile()) return textResponse(404, "Not found");
    const { size } = info;
    const range = parseByteRange(rangeHeader, size);
    const headers = {
      "Content-Type": contentTypeForPath(filePath),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
      "Last-Modified": lastModified || info.mtime.toUTCString(),
    };
    if (local) {
      headers["X-Content-Type-Options"] = "nosniff";
      headers["Cross-Origin-Resource-Policy"] = "same-origin";
      headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
    }
    if (range.kind === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${size}` },
      });
    }
    const start = range.kind === "partial" ? range.start : 0;
    const end = range.kind === "partial" ? range.end : size - 1;
    const status = range.kind === "partial" ? 206 : 200;
    headers["Content-Length"] = String(end - start + 1);
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    const body = method === "HEAD" || size === 0 ? null : createFileRangeStream({
      filePath,
      start,
      end,
      expectedSize: size,
      expectedMtimeMs: info.mtimeMs,
      expectedCtimeMs: info.ctimeMs,
      expectedIno: info.ino,
      expectedDev: info.dev,
      verifyFinalRead: true,
      signal: request.signal,
    });
    return new Response(body, { status, headers });
  };
}

export async function installEmsAppProtocol(targetSession, handler) {
  const sessionProtocol = targetSession?.protocol;
  if (!sessionProtocol) return false;
  if (typeof sessionProtocol.isProtocolHandled === "function" && sessionProtocol.isProtocolHandled(EMS_APP_SCHEME)) {
    return false;
  }
  await sessionProtocol.handle(EMS_APP_SCHEME, handler);
  return true;
}
