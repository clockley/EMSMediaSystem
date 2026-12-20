// Pure protocol helpers for the EMS remote PWA. No DOM, no network, no storage,
// so every rule here is covered by Node tests. See
// sidecars/remote-rpc/CONTRACT.md for the host's side of this contract.

export const API_URL = "https://remote-api.ems.church";
export const SIGNALING_URL = "wss://rms.metered.ca/v1";
export const CHANNEL_LABEL = "ems-remote";
export const PROTOCOL_VERSION = 1;

export const LIMITS = Object.freeze({
  frame: 65536, // Metered frame ceiling
  message: 262144, // data channel text from the host (the browser allows 256 KiB)
  sdp: 32 * 1024,
  candidates: 128,
  iceServers: 16,
  items: 300,
  slides: 200,
  nameRunes: 80,
  requestId: 64,
});

const CODE = /^[A-Za-z0-9_-]{8,128}\.[A-Za-z0-9_-]{8,128}$/;
const TOKEN = /^[A-Za-z0-9_.:-]+$/;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const KINDS = new Set(["song", "scripture", "audio", "video", "image", "slides", "section", "other"]);
const THUMBNAIL_KINDS = new Set(["image", "video", "slides"]);
const THUMB = /^[0-9a-f]{16}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9 _.+:-]{0,31}$/;
const THUMB_MAX_BYTES = 24 * 1024;
const THUMB_MAX_HEADER = 256;
const headerDecoder = new TextDecoder("utf-8", { fatal: true });
export const KIND_LABELS = Object.freeze({
  song: "Song", scripture: "Scripture", audio: "Audio", video: "Video", image: "Image",
  slides: "Slides", section: "Section", other: "Item",
});

/** Anything that is not a heading or an unknown item can be shown when the host says so. */
export const isDisplayableKind = (kind) => KINDS.has(kind) && kind !== "section" && kind !== "other";

/** Accepts a full pairing URL, a "#pair=..." fragment, or the bare code. */
export function parsePairing(input) {
  if (typeof input !== "string" || input.length > 512) return null;
  const marker = "pair=";
  const at = input.indexOf(marker);
  const code = (at >= 0 ? input.slice(at + marker.length) : input).trim();
  return CODE.test(code) ? code : null;
}

export function sanitizeDeviceName(value, fallback = "Phone") {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .trim();
  const name = [...cleaned].slice(0, 40).join("").trim();
  return name || fallback;
}

export function sanitizeText(value, max = 200) {
  return [...String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")]
    .slice(0, max)
    .join("");
}

// ---- Outbound data channel messages -----------------------------------------

export function newRequestId(counter, random = Math.random) {
  const salt = Math.floor(random() * 0xffffffff).toString(36);
  return `r${counter.toString(36)}-${salt}`.slice(0, LIMITS.requestId);
}

export const hello = (requestId, snapshotToken) => JSON.stringify({ v: PROTOCOL_VERSION, type: "hello", requestId, snapshotToken });
export const ping = (requestId) => JSON.stringify({ v: PROTOCOL_VERSION, type: "ping", requestId });

export function action(type, requestId, itemId, scheduleRevision) {
  if (type !== "schedule.select" && type !== "presentation.display" && type !== "presentation.stop") {
    throw new TypeError("unknown action");
  }
  if (!TOKEN.test(requestId) || requestId.length > LIMITS.requestId) throw new TypeError("bad requestId");
  if (!TOKEN.test(itemId) || itemId.length > 64) throw new TypeError("bad itemId");
  if (!Number.isSafeInteger(scheduleRevision) || scheduleRevision < 0) throw new TypeError("bad revision");
  return JSON.stringify({ v: PROTOCOL_VERSION, type, requestId, itemId, scheduleRevision });
}

export function thumbnailGet(requestId, itemId, index = 0) {
  if (!TOKEN.test(requestId) || requestId.length > LIMITS.requestId) throw new TypeError("bad requestId");
  if (!TOKEN.test(itemId) || itemId.length > 64) throw new TypeError("bad itemId");
  if (!Number.isSafeInteger(index) || index < 0 || index >= LIMITS.slides) throw new TypeError("bad slide index");
  const message = { v: PROTOCOL_VERSION, type: "thumbnail.get", requestId, itemId };
  if (index) message.index = index;
  return JSON.stringify(message);
}

const BIBLE_OPS = new Set(["versions", "books", "chapter", "present", "step", "stop"]);

/**
 * Bible tab requests. Only the fields an operation uses are sent, because the
 * host rejects anything else.
 */
export function bibleRequest(requestId, op, p = {}) {
  if (!TOKEN.test(requestId) || requestId.length > LIMITS.requestId) throw new TypeError("bad requestId");
  if (!BIBLE_OPS.has(op)) throw new TypeError("unknown operation");
  const message = { v: PROTOCOL_VERSION, type: "bible", requestId, op };
  const version = () => {
    if (typeof p.version !== "string" || !VERSION.test(p.version)) throw new TypeError("bad version");
    message.version = p.version;
  };
  const passage = () => {
    version();
    if (typeof p.book !== "string" || !p.book.trim() || [...p.book].length > 64) throw new TypeError("bad book");
    if (!Number.isSafeInteger(p.chapter) || p.chapter < 1 || p.chapter > 200) throw new TypeError("bad chapter");
    message.book = p.book.trim();
    message.chapter = p.chapter;
  };
  if (op === "books") version();
  if (op === "chapter") passage();
  if (op === "present") {
    passage();
    if (!Array.isArray(p.verses) || p.verses.length < 1 || p.verses.length > 24 ||
        p.verses.some((n) => !Number.isSafeInteger(n) || n < 1 || n > 200)) throw new TypeError("bad verses");
    message.verses = [...new Set(p.verses)].sort((a, b) => a - b);
  }
  if (op === "step") {
    if (p.direction !== 1 && p.direction !== -1) throw new TypeError("bad direction");
    message.direction = p.direction;
    if (p.itemId) {
      if (!TOKEN.test(p.itemId) || p.itemId.length > 64) throw new TypeError("bad itemId");
      message.itemId = p.itemId;
    }
  }
  return JSON.stringify(message);
}

const SLIDES_OPS = new Set(["list", "step", "select"]);
const SLIDE_KINDS = new Set(["song", "slides", "scripture"]);

/**
 * Slides requests: list an item's slides, step forward/back, or jump directly
 * to a slide index. Only the fields an operation uses are sent.
 */
export function slidesRequest(requestId, op, p = {}) {
  if (!TOKEN.test(requestId) || requestId.length > LIMITS.requestId) throw new TypeError("bad requestId");
  if (!SLIDES_OPS.has(op)) throw new TypeError("unknown operation");
  const message = { v: PROTOCOL_VERSION, type: "slides", requestId, op };
  if (p.itemId) {
    if (!TOKEN.test(p.itemId) || p.itemId.length > 64) throw new TypeError("bad itemId");
    message.itemId = p.itemId;
  }
  if (op === "step") {
    if (p.direction !== 1 && p.direction !== -1) throw new TypeError("bad direction");
    message.direction = p.direction;
  }
  if (op === "select") {
    if (!Number.isSafeInteger(p.index) || p.index < 0 || p.index >= LIMITS.slides) {
      throw new TypeError("bad slide index");
    }
    message.index = p.index;
    if (p.scheduleRevision !== undefined && p.scheduleRevision !== null) {
      if (!Number.isSafeInteger(p.scheduleRevision) || p.scheduleRevision < 0) {
        throw new TypeError("bad revision");
      }
      message.scheduleRevision = p.scheduleRevision;
    }
  }
  return JSON.stringify(message);
}

// ---- Inbound data channel messages -------------------------------------------

// A verse or notice is opaque text, rendered with textContent. Refuse the
// whole field on invalid input instead of editing the publisher's words.
function scriptureString(value) {
  return typeof value === "string" &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\ud800-\udfff\ufffd]/u.test(value);
}

function liveScriptureContent(raw) {
  const text = raw.text ?? "";
  const credit = raw.credit ?? "";
  if (raw.textUnavailable || !scriptureString(text) || !scriptureString(credit)) {
    return { text: "", textUnavailable: true };
  }
  return { text, ...(credit && { credit }) };
}

function parseLiveSlides(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.source !== "schedule" && raw.source !== "bible") return null;
  if (!SLIDE_KINDS.has(raw.kind)) return null;
  const count = Number.isSafeInteger(raw.count) ? Math.min(Math.max(raw.count, 0), LIMITS.slides) : 0;
  if (count < 1) return null;
  const index = Number.isSafeInteger(raw.index) ? Math.min(Math.max(raw.index, 0), count - 1) : 0;
  const itemId = typeof raw.itemId === "string" && raw.itemId.length <= 64 && (raw.itemId === "" || TOKEN.test(raw.itemId)) ? raw.itemId : "";
  const title = sanitizeText(raw.title, LIMITS.nameRunes);
  const label = sanitizeText(raw.label, 48);
  const content = raw.kind === "scripture" ? liveScriptureContent(raw) : { text: sanitizeBody(raw.text) };
  if (!title && !label && !content.text && !content.textUnavailable) return null;
  return {
    source: raw.source,
    itemId,
    kind: raw.kind,
    title,
    label,
    ...content,
    index,
    count,
    canPrev: raw.canPrev === true,
    canNext: raw.canNext === true,
  };
}

function parseSlidesData(op, d) {
  if (op !== "list" || !d || typeof d !== "object") return null;
  if (!SLIDE_KINDS.has(d.kind) || !Array.isArray(d.slides) || d.slides.length > LIMITS.slides) return null;
  const itemId = typeof d.itemId === "string" && d.itemId.length <= 64 && (d.itemId === "" || TOKEN.test(d.itemId)) ? d.itemId : "";
  const unloaded = d.unloaded === true;
  const slides = [];
  const scripture = d.kind === "scripture";
  if (scripture && (unloaded || d.count !== d.slides.length || !scriptureString(d.credit ?? ""))) return null;
  for (const s of d.slides) {
    if (scripture) {
      if (s?.index !== slides.length || !scriptureString(s.text) || !s.text.trim()) return null;
      slides.push({
        index: s.index, kind: "scripture", text: s.text,
        label: sanitizeText(s.label, LIMITS.nameRunes) || `Verse ${s.index + 1}`,
      });
      continue;
    }
    if (!s || typeof s !== "object" || !Number.isSafeInteger(s.index) || s.index < 0 || s.index >= LIMITS.slides) continue;
    const tag = String(s.kind ?? "slide").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 16) || "slide";
    slides.push({
      index: s.index,
      label: sanitizeText(s.label, 48) || `Slide ${s.index + 1}`,
      kind: tag,
      text: sanitizeBody(s.text, 240),
    });
  }
  const count = unloaded
    ? (Number.isSafeInteger(d.count) ? Math.min(Math.max(d.count, 0), LIMITS.slides) : 0)
    : slides.length;
  const activeIndex = Number.isSafeInteger(d.activeIndex)
    ? Math.min(Math.max(d.activeIndex, 0), Math.max(0, count - 1))
    : 0;
  return {
    itemId,
    kind: d.kind,
    ...(scripture && { credit: d.credit ?? "" }),
    title: sanitizeText(d.title, LIMITS.nameRunes),
    activeIndex,
    count,
    unloaded,
    slides,
  };
}

function parseScripture(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.source !== "schedule" && raw.source !== "bible") return null;
  const count = Number.isSafeInteger(raw.count) ? Math.min(Math.max(raw.count, 1), 500) : 1;
  const index = Number.isSafeInteger(raw.index) ? Math.min(Math.max(raw.index, 0), count - 1) : 0;
  const itemId = typeof raw.itemId === "string" && raw.itemId.length <= 64 && (raw.itemId === "" || TOKEN.test(raw.itemId)) ? raw.itemId : "";
  return {
    source: raw.source,
    itemId,
    reference: sanitizeText(raw.reference, LIMITS.nameRunes),
    version: sanitizeText(raw.version, LIMITS.nameRunes),
    ...liveScriptureContent(raw),
    index,
    count,
    canPrev: raw.canPrev === true,
    canNext: raw.canNext === true,
  };
}

/** Keeps line breaks (verse text), drops everything else that cannot be shown safely. */
export function sanitizeBody(value, max = 1500) {
  return [...String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")]
    .slice(0, max)
    .join("");
}

function parseBibleData(op, d) {
  if (!d || typeof d !== "object") return null;
  if (op === "versions") {
    if (!Array.isArray(d.versions) || d.versions.length > 64) return null;
    const versions = d.versions
      .filter((v) => v && typeof v.id === "string" && VERSION.test(v.id))
      .map((v) => ({
        id: v.id, name: sanitizeText(v.name, 80) || v.id,
        ...(v.abbreviation && { abbreviation: sanitizeText(v.abbreviation, 80) }),
      }));
    return { versions };
  }
  if (op === "books") {
    if (typeof d.version !== "string" || !VERSION.test(d.version) || !Array.isArray(d.books) || d.books.length > 90) return null;
    const books = d.books
      .filter((b) => b && typeof b.name === "string" && Number.isSafeInteger(b.chapters) && b.chapters >= 1 && b.chapters <= 200)
      .map((b) => ({ name: sanitizeText(b.name, 64), abbreviation: sanitizeText(b.abbreviation, 16), chapters: b.chapters }));
    return { version: d.version, books };
  }
  if (op === "chapter") {
    if (typeof d.version !== "string" || !VERSION.test(d.version) || typeof d.book !== "string" ||
        !Number.isSafeInteger(d.chapter) || !Array.isArray(d.verses) || d.verses.length > 200) return null;
    if (!scriptureString(d.credit ?? "")) return null;
    const verses = [];
    let previous = 0;
    for (const v of d.verses) {
      if (!Number.isSafeInteger(v?.n) || v.n <= previous || v.n > 200 ||
          !scriptureString(v.text) || !v.text.trim()) return null;
      previous = v.n;
      verses.push({ n: v.n, text: v.text });
    }
    return { version: d.version, book: sanitizeText(d.book, 64), chapter: d.chapter, credit: d.credit ?? "", verses };
  }
  return null;
}

const isRev = (n) => Number.isSafeInteger(n) && n >= 0;
const isIdOrEmpty = (s) => s === "" || (typeof s === "string" && s.length <= 64 && TOKEN.test(s));

// Check the declared dimensions and lengths before handing the bytes to
// the browser decoder. A canvas encoder can also include a color profile.
function validWebP(data) {
  if (data.length < 25 || data.length > THUMB_MAX_BYTES) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 || // RIFF, WEBP
      view.getUint32(4, true) !== data.length - 8) return false;
  const size = view.getUint32(16, true);
  const kind = view.getUint32(12);
  if (kind === 0x56503858) { // VP8X with an optional ICC profile, never animation
    return size === 10 && data.length > 30 && (data[20] & ~0x20) === 0 &&
      (view.getUint32(24, true) & 0xffffff) < 384 && (view.getUint32(26, true) >>> 8) < 216;
  }
  if (20 + size + (size % 2) !== data.length) return false;
  if (kind === 0x5650384c && size >= 5 && data[20] === 0x2f) { // VP8L
    const bits = view.getUint32(21, true);
    return (bits >>> 29) === 0 && (bits & 0x3fff) < 384 && ((bits >>> 14) & 0x3fff) < 216;
  }
  if (kind !== 0x56503820 || size < 10 || (data[20] & 1) || // VP8 key frame
      data[23] !== 0x9d || data[24] !== 1 || data[25] !== 0x2a) return false;
  const w = view.getUint16(26, true) & 0x3fff;
  const h = view.getUint16(28, true) & 0x3fff;
  return w > 0 && w <= 384 && h > 0 && h <= 216;
}

// Only the first line of a binary thumbnail is UTF-8 JSON.
function parseBinaryThumbnail(frame) {
  if (frame.byteLength > THUMB_MAX_HEADER + 1 + THUMB_MAX_BYTES) return null;
  const bytes = new Uint8Array(frame);
  const end = bytes.subarray(0, THUMB_MAX_HEADER + 1).indexOf(10);
  if (end < 1) return null;
  const data = bytes.subarray(end + 1);
  if (!validWebP(data)) return null;
  const m = JSON.parse(headerDecoder.decode(bytes.subarray(0, end)));
  if (m?.v !== PROTOCOL_VERSION || m.type !== "thumbnail" || m.data !== undefined ||
      typeof m.requestId !== "string" || m.requestId.length > LIMITS.requestId || !TOKEN.test(m.requestId) ||
      typeof m.itemId !== "string" || m.itemId.length > 64 || !TOKEN.test(m.itemId) ||
      typeof m.thumb !== "string" || !THUMB.test(m.thumb) || m.mime !== "image/webp") return null;
  return { type: "thumbnail", requestId: m.requestId, itemId: m.itemId, thumb: m.thumb, data };
}

const PART_BYTES = 48 * 1024;
const MAX_SCRIPTURE_BYTES = 256 * 1024;

// The pending query owns the buffer. Timeout, disconnect and bible.purge
// discard it with that query. No individual part can reach the UI.
function receiveScripturePart(m, queries) {
  const pending = queries?.get(m.requestId);
  if (!pending || (pending.op !== "chapter" && pending.op !== "list")) return null;
  const type = m.op === "chapter" ? "bible.result" : m.op === "list" ? "slides.result" : null;
  const error = { type: "error", requestId: m.requestId, code: "scripture_unavailable" };
  if (type !== pending.replyType || m.op !== pending.op ||
      !Number.isSafeInteger(m.count) || m.count < 1 || m.count > Math.ceil(MAX_SCRIPTURE_BYTES / PART_BYTES) ||
      m.index !== (pending.parts?.next ?? 0) || (pending.parts && pending.parts.count !== m.count) ||
      typeof m.data !== "string" || m.data.length > PART_BYTES * 4 / 3) return error;
  try {
    const bytes = atob(m.data);
    const last = m.index === m.count - 1;
    const offset = m.index * PART_BYTES;
    if (!bytes.length || (!last && bytes.length !== PART_BYTES) || offset + bytes.length > MAX_SCRIPTURE_BYTES) return error;
    const parts = pending.parts ??= {
      next: 0, count: m.count, buffer: new Uint8Array(Math.min(m.count * PART_BYTES, MAX_SCRIPTURE_BYTES)),
    };
    for (let i = 0; i < bytes.length; i += 1) parts.buffer[offset + i] = bytes.charCodeAt(i);
    parts.next += 1;
    if (!last) return null;
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(parts.buffer.subarray(0, offset + bytes.length));
    const raw = JSON.parse(decoded);
    if (m.op === "list" && raw?.kind !== "scripture") return error;
    const data = m.op === "chapter" ? parseBibleData(m.op, raw) : parseSlidesData(m.op, raw);
    return data ? { type, requestId: m.requestId, op: m.op, data } : error;
  } catch {
    return error;
  }
}

/** Returns a validated, normalized message or null. Never throws. */
export function parseHost(frame, cachedSnapshot = null, queries = null) {
  let m;
  try {
    if (frame instanceof ArrayBuffer) return parseBinaryThumbnail(frame);
    if (typeof frame !== "string" || frame.length === 0 || frame.length > LIMITS.message) return null;
    m = JSON.parse(frame);
  } catch {
    return null;
  }
  if (!m || typeof m !== "object" || m.v !== PROTOCOL_VERSION) return null;
  if (queries && (m.type === "bible.result" || m.type === "slides.result")) {
    const pending = queries.get(m.requestId);
    if (!pending || pending.replyType !== m.type || pending.op !== m.op) return null;
    if (pending.parts) return { type: "error", requestId: m.requestId, code: "scripture_unavailable" };
  }
  switch (m.type) {
    case "scripture.part":
      return receiveScripturePart(m, queries);
    case "bible.purge":
      return { type: "bible.purge" };
    case "hello":
      return { type: "hello", capabilities: Array.isArray(m.capabilities) ? m.capabilities.filter((c) => typeof c === "string").slice(0, 16) : [] };
    case "pong":
      if (m.requestId === undefined) return { type: "pong" };
      return typeof m.requestId === "string" && m.requestId.length <= LIMITS.requestId && TOKEN.test(m.requestId)
        ? { type: "pong", requestId: m.requestId } : null;
    case "schedule.current":
      return cachedSnapshot?.snapshotToken && cachedSnapshot.snapshotToken === m.snapshotToken ? cachedSnapshot : null;
    case "schedule.snapshot": {
      if (!isRev(m.revision) || !Array.isArray(m.items) || m.items.length > LIMITS.items) return null;
      const items = [];
      const seen = new Set();
      for (const it of m.items) {
        if (!it || typeof it.id !== "string" || it.id.length > 64 || !TOKEN.test(it.id) || seen.has(it.id)) return null;
        if (!KINDS.has(it.kind)) return null;
        seen.add(it.id);
        items.push({
          id: it.id,
          kind: it.kind,
          name: sanitizeText(it.name, LIMITS.nameRunes),
          displayable: it.displayable === true && isDisplayableKind(it.kind),
          thumb: THUMBNAIL_KINDS.has(it.kind) && typeof it.thumb === "string" && THUMB.test(it.thumb) ? it.thumb : "",
          text: it.kind === "song" || it.kind === "slides" ? sanitizeText(it.text, 160) : "",
        });
      }
      const snapshot = { type: "snapshot", revision: m.revision, items, truncated: m.truncated === true };
      if (typeof m.snapshotToken === "string" && /^[a-f0-9]{32}$/.test(m.snapshotToken)) snapshot.snapshotToken = m.snapshotToken;
      return snapshot;
    }
    case "presentation.state":
      if (!isRev(m.revision) || !isRev(m.scheduleRevision) || !isIdOrEmpty(m.selectedItemId) || !isIdOrEmpty(m.liveItemId)) return null;
      return {
        type: "state",
        revision: m.revision,
        scheduleRevision: m.scheduleRevision,
        selectedId: m.selectedItemId,
        liveId: m.liveItemId,
        scripture: parseScripture(m.scripture),
        slides: parseLiveSlides(m.slides),
      };
    case "bible.result": {
      if (typeof m.requestId !== "string" || !TOKEN.test(m.requestId) || !BIBLE_OPS.has(m.op)) return null;
      const data = parseBibleData(m.op, m.data);
      return data ? { type: "bible.result", requestId: m.requestId, op: m.op, data } : null;
    }
    case "slides.result": {
      if (typeof m.requestId !== "string" || !TOKEN.test(m.requestId) || !SLIDES_OPS.has(m.op)) return null;
      const data = parseSlidesData(m.op, m.data);
      return data ? { type: "slides.result", requestId: m.requestId, op: m.op, data } : null;
    }
    case "ack":
      return typeof m.requestId === "string" && TOKEN.test(m.requestId) ? { type: "ack", requestId: m.requestId, ok: m.ok === true } : null;
    case "error":
      return {
        type: "error",
        requestId: typeof m.requestId === "string" && TOKEN.test(m.requestId) ? m.requestId : "",
        code: typeof m.code === "string" ? m.code.slice(0, 32) : "unavailable",
        message: sanitizeText(m.message, 200),
      };
    default:
      return null;
  }
}

export const emptyView = () => ({
  items: [],
  scheduleRevision: -1,
  stateRevision: -1,
  selectedId: "",
  liveId: "",
  scripture: null,
  slides: null,
  truncated: false,
});

/** Folds one validated host message into the view. Stale state never wins. */
export function reduce(view, msg) {
  if (msg.type === "bible.purge") {
    return {
      ...view,
      items: view.items.map(item => item.kind === "scripture" ? { ...item, text: "" } : item),
      liveId: view.items.some(item => item.id === view.liveId && item.kind === "scripture") ? "" : view.liveId,
      scripture: null,
      slides: view.slides?.kind === "scripture" ? null : view.slides,
    };
  }
  if (msg.type === "snapshot") {
    if (msg.revision < view.scheduleRevision) return view;
    return { ...view, items: msg.items, scheduleRevision: msg.revision, truncated: msg.truncated };
  }
  if (msg.type === "state") {
    if (msg.revision < view.stateRevision) return view;
    return {
      ...view,
      stateRevision: msg.revision,
      selectedId: msg.selectedId,
      liveId: msg.liveId,
      scripture: msg.scripture,
      slides: msg.slides,
    };
  }
  return view;
}

/**
 * The item a speaker shows after `afterId`: the next one in the service order
 * that can be shown, skipping headings and items the phone cannot show. With
 * nothing shown yet that is the first one. An item that has left the service
 * order has no "next", and neither has the last one.
 */
export function nextShowable(items, afterId = "") {
  let from = 0;
  if (afterId) {
    const at = items.findIndex((item) => item.id === afterId);
    if (at < 0) return null;
    from = at + 1;
  }
  for (let i = from; i < items.length; i += 1) {
    if (items[i].displayable) return items[i];
  }
  return null;
}

const FRIENDLY = {
  stale_schedule: "The schedule changed. Check it and try again.",
  not_found: "That item is no longer in the schedule.",
  not_displayable: "That item cannot be shown from the remote.",
  not_live: "That is no longer being shown.",
  no_more: "Already at the first or last slide.",
  rate_limited: "Slow down a little.",
  busy: "EMS is still working on your last request.",
  unavailable: "EMS could not do that right now.",
  scripture_unavailable: "The complete Scripture text and credit are unavailable on this phone.",
  unauthorized: "This phone is no longer allowed to control EMS.",
  confirmation_pending: "EMS is asking the operator to confirm. Check the computer.",
  bad_request: "That request was not understood.",
};
export const friendlyCode = (code, fallback = "Something went wrong.") => FRIENDLY[code] || fallback;

// ---- Signaling (Metered Realtime) ---------------------------------------------

export function signalingUrl(token) {
  if (typeof token !== "string" || token.length > 16384 || !JWT.test(token)) {
    throw new TypeError("invalid signaling token");
  }
  return `${SIGNALING_URL}?token=${encodeURIComponent(token)}`;
}

export function parseIceServers(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > LIMITS.iceServers) throw new TypeError("invalid ICE servers");
  return raw.map((entry) => {
    const urls = typeof entry?.urls === "string" ? [entry.urls] : entry?.urls;
    if (!Array.isArray(urls) || urls.length === 0 || urls.length > 16) throw new TypeError("invalid ICE URLs");
    for (const u of urls) {
      if (typeof u !== "string" || u.length > 2048 || !/^(stun|stuns|turn|turns):/i.test(u)) {
        throw new TypeError("invalid ICE URL");
      }
    }
    const server = { urls };
    if (entry.username !== undefined) {
      if (typeof entry.username !== "string" || entry.username.length > 1024) throw new TypeError("invalid ICE username");
      server.username = entry.username;
    }
    if (entry.credential !== undefined) {
      if (typeof entry.credential !== "string" || entry.credential.length > 1024) throw new TypeError("invalid ICE credential");
      server.credential = entry.credential;
    }
    return server;
  });
}

export function validateWelcome(frame, selfId) {
  if (!frame || frame.type !== "welcome" || frame.peerId !== selfId) throw new TypeError("welcome identity mismatch");
  if (!(frame.serverTime > 0) || !(frame.expiresAt > frame.serverTime)) throw new TypeError("welcome expiry invalid");
  const frameLimit = frame.maxMessageSize;
  if (!Number.isInteger(frameLimit) || frameLimit <= 0 || frameLimit > LIMITS.frame) throw new TypeError("invalid frame limit");
  return { iceServers: parseIceServers(frame.metadata?.iceServers), frameLimit };
}

export function parseSignalFrame(text) {
  if (typeof text !== "string" || text.length > LIMITS.frame) return null;
  try {
    const f = JSON.parse(text);
    return f && typeof f === "object" && typeof f.type === "string" ? f : null;
  } catch {
    return null;
  }
}

/** Validates an SDP/ICE payload from the host. Returns null if unacceptable. */
export function parseSignalData(data) {
  if (!data || typeof data !== "object") return null;
  if (data.kind === "answer") {
    return typeof data.sdp === "string" && data.sdp.length > 0 && data.sdp.length <= LIMITS.sdp ? { kind: "answer", sdp: data.sdp } : null;
  }
  if (data.kind === "ice") {
    if (data.candidate === null) return { kind: "ice", candidate: null };
    const c = data.candidate;
    if (!c || typeof c.candidate !== "string" || c.candidate.length > 2048) return null;
    return {
      kind: "ice",
      candidate: {
        candidate: c.candidate,
        sdpMid: typeof c.sdpMid === "string" ? c.sdpMid.slice(0, 64) : null,
        sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : null,
      },
    };
  }
  return null;
}
