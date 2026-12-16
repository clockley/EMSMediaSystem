/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Pure helpers for the mobile remote: project the control renderer's schedule
 * into the small, stable-ID snapshot a phone may see, validate that snapshot
 * in the main process, and assign revisions.
 *
 * Any playable schedule item can be shown or stopped remotely. Section
 * headings and items of unknown type are visible (so the phone mirrors the
 * schedule) and selectable, never live.
 *
 * Local file paths never reach the phone. The renderer may name the file behind
 * a media or PowerPoint item so main can resolve its thumbnail source. The snapshot the phone sees
 * carries only an opaque token for it.
 */

import { sanitizeRemoteLiveSlides } from "./remote-slides.mjs";

export const REMOTE_KIND_SONG = "song";
export const REMOTE_KIND_SCRIPTURE = "scripture";
export const REMOTE_KIND_AUDIO = "audio";
export const REMOTE_KIND_VIDEO = "video";
export const REMOTE_KIND_IMAGE = "image";
export const REMOTE_KIND_SLIDES = "slides";
export const REMOTE_KIND_SECTION = "section";
export const REMOTE_KIND_OTHER = "other";

export const REMOTE_MAX_ITEMS = 300;
export const THUMBNAIL_BOX = Object.freeze({ width: 384, height: 216 });
export const THUMBNAIL_QUALITY = 60;
export const REMOTE_THUMBNAIL_MAX_BYTES = 24 * 1024;
export const REMOTE_NAME_MAX = 80;
export const REMOTE_TEXT_MAX = 160;
export const REMOTE_PATH_MAX = 4096;
export const REMOTE_SCRIPTURE_TEXT_MAX = 1500;
export const REMOTE_SCRIPTURE_MAX_COUNT = 500;

const KINDS = new Set([
  REMOTE_KIND_SONG,
  REMOTE_KIND_SCRIPTURE,
  REMOTE_KIND_AUDIO,
  REMOTE_KIND_VIDEO,
  REMOTE_KIND_IMAGE,
  REMOTE_KIND_SLIDES,
  REMOTE_KIND_SECTION,
  REMOTE_KIND_OTHER,
]);
const THUMBNAIL_KINDS = new Set([REMOTE_KIND_IMAGE, REMOTE_KIND_VIDEO, REMOTE_KIND_SLIDES]);
const TEXT_PREVIEW_KINDS = new Set([REMOTE_KIND_SONG, REMOTE_KIND_SCRIPTURE, REMOTE_KIND_SLIDES]);
const THUMB_PATTERN = /^[0-9a-f]{16}$/;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export function isValidRemoteId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export function isDisplayableRemoteKind(kind) {
  return KINDS.has(kind) && kind !== REMOTE_KIND_SECTION && kind !== REMOTE_KIND_OTHER;
}

export function isThumbnailRemoteKind(kind) {
  return THUMBNAIL_KINDS.has(kind);
}

/**
 * Opaque, non-reversible-in-practice token that changes when the file behind an
 * item changes. Not a security boundary: it only tells a phone whether the
 * thumbnail it already holds is still the right one.
 */
export function thumbToken(kind, path) {
  const text = `${kind}\u0000${path}`;
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b + code + index, 0x85ebca6b) >>> 0;
    b ^= b >>> 13;
  }
  return a.toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

export function sanitizeRemotePreviewText(value, max = REMOTE_TEXT_MAX) {
  // Previews are one line; control, bidi and zero-width characters are removed
  // like names, and runs of whitespace collapse.
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(text).slice(0, max).join("");
}

function sanitizeScriptureBody(value) {
  const text = String(value ?? "")
    // Keep line breaks (verse text), drop everything else that can spoof or hide.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return Array.from(text).slice(0, REMOTE_SCRIPTURE_TEXT_MAX).join("");
}

const SCRIPTURE_SOURCES = new Set(["schedule", "bible"]);

/**
 * What the phone shows for the scripture that is live right now: the current
 * verse text, which part of a multi-verse passage it is, and whether it can
 * step either way. Returns null when no scripture is live.
 */
export function sanitizeRemoteScripture(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!SCRIPTURE_SOURCES.has(raw.source)) return null;
  const count = Number.isSafeInteger(raw.count) ? Math.min(Math.max(raw.count, 0), REMOTE_SCRIPTURE_MAX_COUNT) : 0;
  const index = Number.isSafeInteger(raw.index) ? Math.min(Math.max(raw.index, 0), Math.max(count - 1, 0)) : 0;
  const reference = sanitizeRemoteName(raw.reference);
  const text = sanitizeScriptureBody(raw.text);
  if (!reference && !text) return null;
  return {
    source: raw.source,
    itemId: isValidRemoteId(raw.itemId) ? raw.itemId : "",
    reference,
    version: sanitizeRemotePreviewText(raw.version, 24),
    text,
    index,
    count,
    canPrev: raw.canPrev === true,
    canNext: raw.canNext === true,
  };
}

export function sanitizeRemoteName(value) {
  const text = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    // Control, bidi-override and zero-width characters can spoof names on a phone.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/g, "")
    .trim();
  return Array.from(text).slice(0, REMOTE_NAME_MAX).join("");
}

/**
 * Hands out opaque, stable item identifiers. Queue entries carry no persistent
 * ID of their own, so identity is tracked by object reference; reordering keeps
 * IDs and a removed item's ID simply stops resolving.
 */
export function createRemoteItemIds(random = Math.random) {
  const ids = new WeakMap();
  const nonce = Math.floor(random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0");
  let counter = 0;
  return {
    idFor(item) {
      if (!item || typeof item !== "object") return "";
      let id = ids.get(item);
      if (!id) {
        counter += 1;
        id = `i${nonce}-${counter}`;
        ids.set(item, id);
      }
      return id;
    },
    peek(item) {
      return item && typeof item === "object" ? ids.get(item) || "" : "";
    },
    indexOf(queue, id) {
      if (!isValidRemoteId(id) || !Array.isArray(queue)) return -1;
      return queue.findIndex((item) => ids.get(item) === id);
    },
  };
}

/**
 * Build the phone-visible snapshot from the live queue.
 * classify(item) => "song" | "scripture" | "section" | "other"
 * isPlayable(item) => whether the operator could take the item live now
 * displayName(item, kind) => human label
 */
export function buildRemoteSnapshot({
  queue,
  ids,
  classify,
  isPlayable,
  displayName,
  previewText = () => "",
  mediaSource = () => null,
  scripture = null,
  slides = null,
  selectedIndex = -1,
  liveIndex = -1,
}) {
  const list = Array.isArray(queue) ? queue : [];
  const items = [];
  let selectedItemId = "";
  let liveItemId = "";
  const limit = Math.min(list.length, REMOTE_MAX_ITEMS);
  for (let index = 0; index < limit; index += 1) {
    const item = list[index];
    const classified = classify(item);
    const kind = KINDS.has(classified) ? classified : REMOTE_KIND_OTHER;
    const id = ids.idFor(item);
    const entry = {
      id,
      kind,
      name: sanitizeRemoteName(displayName(item, kind)) || "Untitled",
      displayable: isDisplayableRemoteKind(kind) && Boolean(isPlayable(item)),
    };
    if (TEXT_PREVIEW_KINDS.has(kind)) {
      const text = sanitizeRemotePreviewText(previewText(item, kind));
      if (text) entry.text = text;
    }
    if (isThumbnailRemoteKind(kind)) {
      const source = mediaSource(item, kind);
      if (source && typeof source === "string") entry.source = source;
    }
    items.push(entry);
    if (index === selectedIndex) selectedItemId = id;
    if (index === liveIndex) liveItemId = id;
  }
  return { items, selectedItemId, liveItemId, scripture, slides };
}

/**
 * Validate and normalize a snapshot received from the renderer. The renderer is
 * a trusted component, but its output ends up in a network-facing protocol, so
 * it is bounded and re-sanitized here. Item `source` paths are consumed here:
 * they become a thumbnail token on the item and a private id-to-path map.
 */
export function sanitizeRemoteSnapshot(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) {
    throw new TypeError("Invalid remote snapshot");
  }
  if (raw.items.length > REMOTE_MAX_ITEMS) {
    throw new RangeError("Remote snapshot has too many items");
  }
  const seen = new Set();
  const sources = new Map();
  const items = raw.items.map((entry) => {
    if (!entry || typeof entry !== "object" || !isValidRemoteId(entry.id)) {
      throw new TypeError("Invalid remote item id");
    }
    if (seen.has(entry.id)) throw new TypeError("Duplicate remote item id");
    seen.add(entry.id);
    if (!KINDS.has(entry.kind)) throw new TypeError("Invalid remote item kind");
    const item = {
      id: entry.id,
      kind: entry.kind,
      name: sanitizeRemoteName(entry.name) || "Untitled",
      displayable: entry.displayable === true && isDisplayableRemoteKind(entry.kind),
    };
    if (TEXT_PREVIEW_KINDS.has(entry.kind)) {
      const text = sanitizeRemotePreviewText(entry.text);
      if (text) item.text = text;
    }
    if (
      isThumbnailRemoteKind(entry.kind) &&
      typeof entry.source === "string" &&
      entry.source &&
      entry.source.length <= REMOTE_PATH_MAX
    ) {
      item.thumb = thumbToken(entry.kind, entry.source);
      sources.set(entry.id, { kind: entry.kind, path: entry.source });
    }
    return item;
  });
  return { items, sources, ...sanitizeRemotePresentation(raw, (id) => seen.has(id)) };
}

export function sanitizeRemotePresentation(raw, hasId) {
  const pick = (value) => {
    if (value === "" || value == null) return "";
    if (!isValidRemoteId(value) || !hasId(value)) {
      throw new TypeError("Remote selection refers to an unknown item");
    }
    return value;
  };
  const scripture = sanitizeRemoteScripture(raw.scripture);
  if (scripture && scripture.itemId && !hasId(scripture.itemId)) scripture.itemId = "";
  const slides = sanitizeRemoteLiveSlides(raw.slides);
  if (slides && slides.itemId && !hasId(slides.itemId)) slides.itemId = "";
  return {
    selectedItemId: pick(raw.selectedItemId),
    liveItemId: pick(raw.liveItemId),
    scripture,
    slides,
  };
}

export function isValidThumbToken(value) {
  return typeof value === "string" && THUMB_PATTERN.test(value);
}

/**
 * Assigns monotonically increasing revisions. The schedule revision changes
 * when the item list (ids, kinds, names, displayability) changes; the state
 * revision changes when the schedule or the selected/live item changes.
 */
export class RemoteStateTracker {
  constructor() {
    this.scheduleRevision = 0;
    this.stateRevision = 0;
    this.items = [];
    this.selectedItemId = "";
    this.liveItemId = "";
    this.scripture = null;
    this.slides = null;
    this.sources = new Map();
    this.scheduleKey = "";
    this.scriptureKey = "null";
    this.slidesKey = "null";
    this.hasState = false;
  }

  /** Returns true if anything observable changed. */
  update(snapshot, { stateOnly = false } = {}) {
    const key = stateOnly ? this.scheduleKey : JSON.stringify(snapshot.items);
    const scheduleChanged = key !== this.scheduleKey;
    const scriptureKey = JSON.stringify(snapshot.scripture ?? null);
    const slidesKey = JSON.stringify(snapshot.slides ?? null);
    const stateChanged =
      snapshot.selectedItemId !== this.selectedItemId ||
      snapshot.liveItemId !== this.liveItemId ||
      scriptureKey !== this.scriptureKey ||
      slidesKey !== this.slidesKey;
    // Paths can change without the phone-visible schedule changing; keep them current.
    this.sources = snapshot.sources instanceof Map ? snapshot.sources : new Map();
    if (this.hasState && !scheduleChanged && !stateChanged) return false;
    if (scheduleChanged || !this.hasState) this.scheduleRevision += 1;
    this.stateRevision += 1;
    this.scheduleKey = key;
    this.scriptureKey = scriptureKey;
    this.slidesKey = slidesKey;
    this.scripture = snapshot.scripture ?? null;
    this.slides = snapshot.slides ?? null;
    this.items = snapshot.items;
    this.selectedItemId = snapshot.selectedItemId;
    this.liveItemId = snapshot.liveItemId;
    this.hasState = true;
    return true;
  }

  updateSlideState(raw) {
    const slides = sanitizeRemoteLiveSlides(raw.slides);
    const scripture = sanitizeRemoteScripture(raw.scripture);
    if (!slides || (slides.itemId && slides.itemId !== this.liveItemId) ||
        (scripture?.itemId && scripture.itemId !== this.liveItemId)) {
      throw new TypeError("Invalid remote slide update");
    }
    const slidesKey = JSON.stringify(slides);
    const scriptureKey = JSON.stringify(scripture);
    if (slidesKey === this.slidesKey && scriptureKey === this.scriptureKey) return false;
    this.slides = slides;
    this.scripture = scripture;
    this.slidesKey = slidesKey;
    this.scriptureKey = scriptureKey;
    this.stateRevision += 1;
    return true;
  }

  toRpc({ stateOnly = false } = {}) {
    return {
      scheduleRevision: this.scheduleRevision,
      stateRevision: this.stateRevision,
      ...(stateOnly ? { stateOnly: true } : { items: this.items }),
      selectedItemId: this.selectedItemId,
      liveItemId: this.liveItemId,
      scripture: this.scripture,
      slides: this.slides,
    };
  }

  item(id) {
    return this.items.find((entry) => entry.id === id) || null;
  }

  /** The local file behind a schedule item, for thumbnail generation. */
  source(id) {
    return this.sources.get(id) || null;
  }
}
