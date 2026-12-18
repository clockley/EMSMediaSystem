/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

export const LOCAL_BIBLE_PROVIDER_ID = "local";
export const API_BIBLE_PROVIDER_ID = "apibible";
export const DEFAULT_EMS_BIBLE_WORKER_ORIGIN = "https://bible-api.ems.church";
export const EMS_CHURCH_DOMAIN = "ems.church";
export const MAX_WEB_BIBLE_SELECTED_VERSES = 100;

const PROVIDER_PREFIX_PATTERN = /^([a-z0-9][a-z0-9-]{1,15})\.([A-Za-z0-9][A-Za-z0-9_+-]{1,48})$/;
const KNOWN_WEB_PROVIDERS = new Set([API_BIBLE_PROVIDER_ID]);

export function registerKnownWebBibleProviderId(providerId) {
  if (typeof providerId === "string" && /^[a-z0-9][a-z0-9-]{1,15}$/.test(providerId)) {
    KNOWN_WEB_PROVIDERS.add(providerId);
  }
}

export function formatWebBibleVersionId(providerId, remoteVersionId) {
  const p = String(providerId || "").trim().toLowerCase();
  const r = String(remoteVersionId || "").trim();
  if (!p || !r) throw new TypeError("Invalid web Bible provider version identifier");
  return `${p}.${r}`;
}

export function parseBibleProviderVersion(version) {
  const rawVersion = typeof version === "string" ? version.trim() : "";
  const match = PROVIDER_PREFIX_PATTERN.exec(rawVersion);
  if (match && KNOWN_WEB_PROVIDERS.has(match[1])) {
    return {
      providerId: match[1],
      remoteVersionId: match[2],
      rawVersion,
      isWeb: true,
    };
  }
  return {
    providerId: LOCAL_BIBLE_PROVIDER_ID,
    remoteVersionId: rawVersion,
    rawVersion,
    isWeb: false,
  };
}

export function isWebBibleVersion(version) {
  return parseBibleProviderVersion(version).isWeb;
}

export function normalizeEmsBibleWorkerOrigin(rawOrigin, { allowLoopbackHttp = false } = {}) {
  const trimmed = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
  if (!trimmed) return DEFAULT_EMS_BIBLE_WORKER_ORIGIN;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid https://*.ems.church Worker URL (e.g. https://bible-api.ems.church).");
  }

  if (
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("Worker origin must include only scheme and host (e.g. https://bible-api.ems.church).");
  }

  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:") {
    const isEmsChurch =
      host === EMS_CHURCH_DOMAIN ||
      (host.endsWith(`.${EMS_CHURCH_DOMAIN}`) && host.length > EMS_CHURCH_DOMAIN.length + 1);
    if (!isEmsChurch) {
      throw new Error("Worker origin must use the ems.church domain (e.g. https://bible-api.ems.church).");
    }
    return parsed.origin;
  }

  if (allowLoopbackHttp && parsed.protocol === "http:" && host === "127.0.0.1") {
    return parsed.origin;
  }

  throw new Error("Worker origin must use HTTPS on ems.church (https://bible-api.ems.church).");
}

export function bibleVersionOptionLabel(metadata, collisionAbbreviations = new Set()) {
  if (!metadata || typeof metadata !== "object") return String(metadata || "KJV");
  const key = String(metadata.abbreviation || "KJV");
  const officialAbbr = String(metadata.attribution?.abbreviation || key).trim() || key;
  if (!isWebBibleVersion(key)) {
    return key;
  }
  const providerLabel = String(metadata.providerLabel || "API.Bible").trim();
  if (collisionAbbreviations.has(officialAbbr.toUpperCase())) {
    return `${officialAbbr} (${providerLabel})`;
  }
  return `${officialAbbr} · ${providerLabel}`;
}
