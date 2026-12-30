/* Copyright (C) 2026 Christian Lockley — GPL-3.0-or-later */

function isSessionObject(session) {
  return (typeof session === "object" && session !== null) || typeof session === "function";
}

/**
 * Tracks YouTube live-HLS header mode independently for each Electron Session.
 * A WeakSet keeps Session lifetime owned by Electron instead of this registry.
 */
export function createYouTubeLiveSessionRegistry() {
  const activeSessions = new WeakSet();
  return Object.freeze({
    set(session, active) {
      if (!isSessionObject(session)) return false;
      if (active) activeSessions.add(session);
      else activeSessions.delete(session);
      return activeSessions.has(session);
    },
    has(session) {
      return isSessionObject(session) && activeSessions.has(session);
    },
  });
}

/**
 * Gives each renderer its own monotonic YouTube-resolution token. A resolved
 * URL may change shared Electron Session headers only while its token is still
 * the renderer's newest request.
 */
export function createYouTubeResolutionRegistry() {
  const currentRequests = new WeakMap();
  let nextToken = 0;

  const newToken = () => {
    nextToken += 1;
    if (!Number.isSafeInteger(nextToken)) nextToken = 1;
    return nextToken;
  };

  return Object.freeze({
    begin(owner) {
      if (!isSessionObject(owner)) return 0;
      const token = newToken();
      currentRequests.set(owner, { token, value: undefined });
      return token;
    },
    invalidate(owner) {
      if (!isSessionObject(owner)) return false;
      currentRequests.set(owner, { token: newToken(), value: undefined });
      return true;
    },
    isCurrent(owner, token) {
      return (
        isSessionObject(owner) &&
        Number.isSafeInteger(token) &&
        token > 0 &&
        currentRequests.get(owner)?.token === token
      );
    },
    complete(owner, token, value) {
      if (
        !isSessionObject(owner) ||
        !Number.isSafeInteger(token) ||
        currentRequests.get(owner)?.token !== token
      ) {
        return false;
      }
      currentRequests.set(owner, { token, value });
      return true;
    },
    value(owner, token) {
      const request = isSessionObject(owner)
        ? currentRequests.get(owner)
        : undefined;
      return request?.token === token ? request.value : undefined;
    },
  });
}

const GOOGLEVIDEO_HOST_RE = /(^|\.)googlevideo\.com$/i;
const DEFAULT_GOOGLEVIDEO_ALLOW_METHODS = "GET, HEAD, OPTIONS";
const DEFAULT_GOOGLEVIDEO_ALLOW_HEADERS = "Range";
const DEFAULT_GOOGLEVIDEO_EXPOSE_HEADERS = "Content-Length, Content-Range";

export function isGooglevideoUrl(url) {
  if (typeof url !== "string" || !url.includes("googlevideo.com")) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  return GOOGLEVIDEO_HOST_RE.test(parsed.hostname);
}

export function rewriteGooglevideoCorsHeaders(
  responseHeaders,
  allowedOrigin = "ems-app://app",
) {
  const out =
    responseHeaders && typeof responseHeaders === "object"
      ? { ...responseHeaders }
      : {};
  let hasAllowMethods = false;
  let hasAllowHeaders = false;
  let hasExposeHeaders = false;
  for (const key of Object.keys(out)) {
    const lower = key.toLowerCase();
    if (
      lower === "access-control-allow-origin" ||
      lower === "cross-origin-resource-policy"
    ) {
      delete out[key];
    } else if (lower === "access-control-allow-methods") {
      hasAllowMethods = true;
    } else if (lower === "access-control-allow-headers") {
      hasAllowHeaders = true;
    } else if (lower === "access-control-expose-headers") {
      hasExposeHeaders = true;
    }
  }
  out["Access-Control-Allow-Origin"] = [allowedOrigin];
  out["Cross-Origin-Resource-Policy"] = ["cross-origin"];
  if (!hasAllowMethods) {
    out["Access-Control-Allow-Methods"] = [DEFAULT_GOOGLEVIDEO_ALLOW_METHODS];
  }
  if (!hasAllowHeaders) {
    out["Access-Control-Allow-Headers"] = [DEFAULT_GOOGLEVIDEO_ALLOW_HEADERS];
  }
  if (!hasExposeHeaders) {
    out["Access-Control-Expose-Headers"] = [DEFAULT_GOOGLEVIDEO_EXPOSE_HEADERS];
  }
  return out;
}
