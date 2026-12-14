/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Pure validation for remote slide listing, selection, and forward/previous
 * stepping across songs, slide decks, PowerPoint files, and scripture.
 */

import {
  isValidRemoteId,
  sanitizeRemoteName,
  sanitizeRemotePreviewText,
} from "./remote-schedule.mjs";

export const SLIDES_OP_LIST = "list";
export const SLIDES_OP_STEP = "step";
export const SLIDES_OP_SELECT = "select";

export const SLIDES_QUERY_OPS = new Set([SLIDES_OP_LIST]);
export const SLIDES_ACTION_OPS = new Set([SLIDES_OP_STEP, SLIDES_OP_SELECT]);

export const SLIDES_MAX_COUNT = 200;
export const SLIDES_LABEL_MAX = 48;
export const SLIDES_TEXT_MAX = 240;
export const SLIDES_BODY_MAX = 1500;
export const SLIDES_RESULT_BYTES_MAX = 64 * 1024;

export const SLIDES_KINDS = new Set(["song", "slides", "scripture"]);
export const SLIDES_SOURCES = new Set(["schedule", "bible"]);

function fail(message) {
  throw new TypeError(message);
}

function sanitizeSlideBody(value, max = SLIDES_BODY_MAX) {
  const text = String(value ?? "")
    // Keep line breaks for verse/lyric layout, strip control/bidi/zero-width chars.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return Array.from(text).slice(0, max).join("");
}

function sanitizeSlideTag(value) {
  const cleaned = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 16);
  return cleaned || "slide";
}

function optionalItemId(value) {
  if (value === undefined || value === "") return "";
  if (!isValidRemoteId(value)) fail("Invalid item");
  return value;
}

/**
 * Validate the parameters of one slides request. Throws TypeError on anything
 * unexpected and returns only the fields the operation uses.
 */
export function validateSlidesRequest(op, params) {
  const p = params && typeof params === "object" ? params : {};
  switch (op) {
    case SLIDES_OP_LIST:
      return { itemId: optionalItemId(p.itemId) };
    case SLIDES_OP_STEP: {
      if (p.direction !== 1 && p.direction !== -1) fail("Invalid direction");
      return { direction: p.direction, itemId: optionalItemId(p.itemId) };
    }
    case SLIDES_OP_SELECT: {
      if (!Number.isSafeInteger(p.index) || p.index < 0 || p.index >= SLIDES_MAX_COUNT) {
        fail("Invalid slide index");
      }
      let scheduleRevision = null;
      if (p.scheduleRevision !== undefined && p.scheduleRevision !== null) {
        if (!Number.isSafeInteger(p.scheduleRevision) || p.scheduleRevision < 0) {
          fail("Invalid schedule revision");
        }
        scheduleRevision = p.scheduleRevision;
      }
      return {
        index: p.index,
        itemId: optionalItemId(p.itemId),
        scheduleRevision,
      };
    }
    default:
      return fail("Unknown slides operation");
  }
}

/**
 * Normalize the currently live presentation's slide state for the phone.
 * Returns null if no slide-capable item is live.
 */
export function sanitizeRemoteLiveSlides(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!SLIDES_SOURCES.has(raw.source) || !SLIDES_KINDS.has(raw.kind)) return null;
  const count = Number.isSafeInteger(raw.count)
    ? Math.min(Math.max(raw.count, 0), SLIDES_MAX_COUNT)
    : 0;
  if (count < 1) return null;
  const index = Number.isSafeInteger(raw.index)
    ? Math.min(Math.max(raw.index, 0), count - 1)
    : 0;
  const title = sanitizeRemoteName(raw.title);
  const label = sanitizeRemotePreviewText(raw.label, SLIDES_LABEL_MAX);
  const text = sanitizeSlideBody(raw.text, SLIDES_BODY_MAX);
  if (!title && !label && !text) return null;
  return {
    source: raw.source,
    itemId: isValidRemoteId(raw.itemId) ? raw.itemId : "",
    kind: raw.kind,
    title,
    label,
    text,
    index,
    count,
    canPrev: raw.canPrev === true,
    canNext: raw.canNext === true,
  };
}

/**
 * Sanitize and bound the slide list answer returned to a phone.
 */
export function sanitizeSlidesListResult(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const kind = SLIDES_KINDS.has(src.kind) ? src.kind : "slides";
  const itemId = isValidRemoteId(src.itemId) ? src.itemId : "";
  const title = sanitizeRemoteName(src.title);
  const unloaded = src.unloaded === true;
  const list = Array.isArray(src.slides) ? src.slides.slice(0, SLIDES_MAX_COUNT) : [];
  const slides = [];
  let bytes = 0;
  for (let idx = 0; idx < list.length; idx += 1) {
    const entry = list[idx];
    if (!entry || typeof entry !== "object") continue;
    const index = Number.isSafeInteger(entry.index) && entry.index >= 0 && entry.index < SLIDES_MAX_COUNT
      ? entry.index
      : slides.length;
    const label = sanitizeRemotePreviewText(entry.label, SLIDES_LABEL_MAX) || `Slide ${index + 1}`;
    const slideKind = sanitizeSlideTag(entry.kind);
    const text = sanitizeSlideBody(entry.text, SLIDES_TEXT_MAX);
    const estimate = (label.length + slideKind.length + text.length) * 2 + 48;
    if (bytes + estimate > SLIDES_RESULT_BYTES_MAX) break;
    bytes += estimate;
    slides.push({ index, label, kind: slideKind, text });
  }
  const count = unloaded
    ? (Number.isSafeInteger(src.count) ? Math.min(Math.max(src.count, 0), SLIDES_MAX_COUNT) : 0)
    : slides.length;
  const maxIndex = Math.max(0, count - 1);
  const activeIndex = Number.isSafeInteger(src.activeIndex)
    ? Math.min(Math.max(src.activeIndex, 0), maxIndex)
    : 0;
  return {
    itemId,
    kind,
    title,
    activeIndex,
    count,
    unloaded,
    slides,
  };
}
