/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

import { API_BIBLE_PROVIDER_ID, parseBibleProviderVersion } from "./bible-providers.mjs";

const GROUP_META = [
  { id: "web", title: "Web Bibles (API.Bible)" },
  { id: "plugin", title: "Installed Bibles" },
  { id: "local", title: "Bundled & Public Domain Bibles" },
];

export function isSafeHttpsUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!/^https:\/\/[^\s]+$/i.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? trimmed : "";
  } catch {
    return "";
  }
}

export function publisherHostLabel(rawUrl) {
  const safeUrl = isSafeHttpsUrl(rawUrl);
  if (!safeUrl) return "";
  try {
    return new URL(safeUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

export function buildBibleCopyrightEntries(versions) {
  const list = Array.isArray(versions) ? versions : [];
  const seenKeys = new Set();
  const buckets = {
    web: [],
    plugin: [],
    local: [],
  };

  for (const raw of list) {
    if (raw == null) continue;
    const isString = typeof raw === "string";
    const key = String(isString ? raw : raw.abbreviation || "").trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const versionObj = isString ? { abbreviation: key } : raw;
    const attribution =
      versionObj.attribution && typeof versionObj.attribution === "object"
        ? versionObj.attribution
        : {};

    const source = String(versionObj.source || "").trim();
    const provider = String(versionObj.provider || "").trim();
    const sourceKind =
      source === "api.bible" ||
      provider === API_BIBLE_PROVIDER_ID ||
      parseBibleProviderVersion(key).isWeb
        ? "web"
        : source === "ewb"
          ? "plugin"
          : "local";

    const displayAbbreviation = String(attribution.abbreviation || key).trim() || key;
    const name = String(
      versionObj.version || versionObj.name || attribution.version || displayAbbreviation,
    ).trim();
    const language = String(versionObj.language || "").trim();
    const providerLabel = String(
      versionObj.providerLabel ||
        (sourceKind === "web"
          ? "API.Bible"
          : sourceKind === "plugin"
            ? "Installed Bible"
            : "Bundled Bible"),
    ).trim();
    const publicDomain = Boolean(
      attribution.publicDomain !== undefined ? attribution.publicDomain : versionObj.publicDomain,
    );

    const notice =
      sourceKind === "plugin"
        ? [
            versionObj.copyright && `Copyright\n${versionObj.copyright}`,
            versionObj.license && `License\n${versionObj.license}`,
          ]
            .filter(Boolean)
            .join("\n\n")
            .trim()
        : String(
            attribution.text ||
              attribution.copyrightInfo ||
              versionObj.copyrightInfo ||
              attribution.copyright ||
              versionObj.copyright ||
              attribution.shortText ||
              "",
          ).trim();

    const links = [];
    const seenUrls = new Set();
    const infoUrl = isSafeHttpsUrl(attribution.infoUrl) || isSafeHttpsUrl(versionObj.infoUrl);
    if (infoUrl) {
      seenUrls.add(infoUrl);
      links.push({
        label: publisherHostLabel(infoUrl) || "Publisher Website",
        url: infoUrl,
        kind: "publisher",
      });
    }
    const apiBibleUrl = isSafeHttpsUrl(attribution.apiBibleUrl);
    if (apiBibleUrl && !seenUrls.has(apiBibleUrl)) {
      seenUrls.add(apiBibleUrl);
      links.push({
        label: publisherHostLabel(apiBibleUrl) || "api.bible",
        url: apiBibleUrl,
        kind: "provider",
      });
    }

    buckets[sourceKind].push({
      key,
      displayAbbreviation,
      name,
      language,
      sourceKind,
      providerLabel,
      publicDomain,
      notice,
      links,
    });
  }

  const compareEntries = (a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
    a.displayAbbreviation.localeCompare(b.displayAbbreviation, undefined, { sensitivity: "base" });

  const groups = [];
  const entries = [];
  for (const meta of GROUP_META) {
    const groupEntries = buckets[meta.id];
    if (!groupEntries.length) continue;
    groupEntries.sort(compareEntries);
    groups.push({
      id: meta.id,
      title: meta.title,
      entries: groupEntries,
    });
    entries.push(...groupEntries);
  }

  return { groups, entries };
}

export function filterBibleCopyrightGroups(groups, query) {
  const list = Array.isArray(groups) ? groups : [];
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return list;

  const filtered = [];
  for (const group of list) {
    if (!group || !Array.isArray(group.entries)) continue;
    const matches = group.entries.filter((entry) => {
      if (!entry) return false;
      const fields = [
        entry.name,
        entry.displayAbbreviation,
        entry.notice,
        entry.language,
        entry.providerLabel,
      ];
      if (Array.isArray(entry.links)) {
        for (const link of entry.links) {
          fields.push(link?.label, link?.url);
        }
      }
      return fields.some((field) => String(field || "").toLowerCase().includes(needle));
    });
    if (matches.length) {
      filtered.push({
        id: group.id,
        title: group.title,
        entries: matches,
      });
    }
  }
  return filtered;
}
