/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Pure validation for the mobile remote's Bible tab. Requests come from a
 * phone (through the sidecar), so every field is checked here before the
 * control renderer is asked to do anything; answers come from the renderer, so
 * they are bounded and re-sanitized before they go back out to a phone.
 */

import { isValidRemoteId, sanitizeRemotePreviewText } from "./remote-schedule.mjs";

export const BIBLE_OP_VERSIONS = "versions";
export const BIBLE_OP_BOOKS = "books";
export const BIBLE_OP_CHAPTER = "chapter";
export const BIBLE_OP_PRESENT = "present";
export const BIBLE_OP_STEP = "step";
export const BIBLE_OP_STOP = "stop";

export const BIBLE_QUERY_OPS = new Set([BIBLE_OP_VERSIONS, BIBLE_OP_BOOKS, BIBLE_OP_CHAPTER]);
export const BIBLE_ACTION_OPS = new Set([BIBLE_OP_PRESENT, BIBLE_OP_STEP, BIBLE_OP_STOP]);

export const BIBLE_MAX_VERSIONS = 64;
export const BIBLE_MAX_BOOKS = 90;
export const BIBLE_MAX_CHAPTER = 200;
export const BIBLE_MAX_VERSE = 200;
export const BIBLE_MAX_SELECTED_VERSES = 24;
export const BIBLE_VERSE_TEXT_MAX = 1200;
export const BIBLE_CHAPTER_BYTES_MAX = 60 * 1024;

const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.+:-]{0,31}$/;
// Book names are shown to people in many languages; reject only what is not text.
// eslint-disable-next-line no-control-regex
const BOOK_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff<>]/;

function fail(message) {
  throw new TypeError(message);
}

function validVersion(value) {
  if (typeof value !== "string" || !VERSION_PATTERN.test(value)) fail("Invalid Bible version");
  return value;
}

function validBook(value) {
  if (typeof value !== "string") fail("Invalid book");
  const book = value.trim();
  if (!book || Array.from(book).length > 64 || BOOK_FORBIDDEN.test(book)) fail("Invalid book");
  return book;
}

function validChapter(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > BIBLE_MAX_CHAPTER) fail("Invalid chapter");
  return value;
}

function validVerses(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > BIBLE_MAX_SELECTED_VERSES) {
    fail("Invalid verses");
  }
  const verses = [];
  for (const verse of value) {
    if (!Number.isSafeInteger(verse) || verse < 1 || verse > BIBLE_MAX_VERSE) fail("Invalid verses");
    if (!verses.includes(verse)) verses.push(verse);
  }
  return verses.sort((a, b) => a - b);
}

/**
 * Validate the parameters of one Bible request. Throws TypeError on anything
 * unexpected and returns only the fields the operation uses.
 */
export function validateBibleRequest(op, params) {
  const p = params && typeof params === "object" ? params : {};
  switch (op) {
    case BIBLE_OP_VERSIONS:
      return {};
    case BIBLE_OP_BOOKS:
      return { version: validVersion(p.version) };
    case BIBLE_OP_CHAPTER:
      return { version: validVersion(p.version), book: validBook(p.book), chapter: validChapter(p.chapter) };
    case BIBLE_OP_PRESENT:
      return {
        version: validVersion(p.version),
        book: validBook(p.book),
        chapter: validChapter(p.chapter),
        verses: validVerses(p.verses),
      };
    case BIBLE_OP_STEP: {
      if (p.direction !== 1 && p.direction !== -1) fail("Invalid direction");
      const itemId = p.itemId === undefined || p.itemId === "" ? "" : p.itemId;
      if (itemId && !isValidRemoteId(itemId)) fail("Invalid item");
      return { direction: p.direction, itemId };
    }
    case BIBLE_OP_STOP:
      return {};
    default:
      return fail("Unknown Bible operation");
  }
}

function list(value, max) {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

/** Installed translations: [{ id, name }]. */
export function sanitizeBibleVersions(raw) {
  const versions = [];
  const seen = new Set();
  for (const entry of list(raw?.versions ?? raw, BIBLE_MAX_VERSIONS * 2)) {
    const id = typeof entry === "string" ? entry : entry?.abbreviation;
    if (typeof id !== "string" || !VERSION_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = typeof entry === "string" ? id : sanitizeRemotePreviewText(entry?.version || entry?.name || id, 80);
    versions.push({ id, name: name || id });
    if (versions.length >= BIBLE_MAX_VERSIONS) break;
  }
  return { versions };
}

/** Books of one translation: [{ name, abbreviation, chapters }]. */
export function sanitizeBibleBooks(raw, version) {
  const books = [];
  for (const entry of list(raw?.books, BIBLE_MAX_BOOKS)) {
    const name = sanitizeRemotePreviewText(entry?.name, 64);
    const chapters = Number.isSafeInteger(entry?.chapters) ? entry.chapters : Number(entry?.verseCounts?.length) || 0;
    if (!name || BOOK_FORBIDDEN.test(name) || chapters < 1 || chapters > BIBLE_MAX_CHAPTER) continue;
    books.push({
      name,
      abbreviation: sanitizeRemotePreviewText(entry?.abbreviation, 16),
      chapters,
    });
  }
  return { version, books };
}

/**
 * One chapter's verses. `rows` are [{ verseNumber, text }] already extracted by
 * the renderer; the credit line is the translation's short attribution.
 */
export function sanitizeBibleChapter(raw, { version, book, chapter }) {
  const verses = [];
  let bytes = 0;
  for (const row of list(raw?.verses, BIBLE_MAX_VERSE)) {
    const n = row?.n;
    if (!Number.isSafeInteger(n) || n < 1 || n > BIBLE_MAX_VERSE) continue;
    const text = sanitizeRemotePreviewText(row?.text, BIBLE_VERSE_TEXT_MAX);
    if (!text) continue;
    bytes += text.length * 2 + 16;
    if (bytes > BIBLE_CHAPTER_BYTES_MAX) break;
    verses.push({ n, text });
  }
  return {
    version,
    book,
    chapter,
    credit: sanitizeRemotePreviewText(raw?.credit, 200),
    verses,
  };
}
