import { MetafilePool } from "./pptx-metafile-pool.mjs";
import { pictureUrl } from "ooxml-core/opc";

// The ZIP parser can report cancellations to the browser console. Create the
// reason outside any deck session so a retained diagnostic cannot pin its buffers.
const deckClosed = new DOMException("Deck closed", "AbortError");

function rangeArchive({parts, byteLength, port}) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  port.onmessage = ({data: {id, bytes, error, aborted}}) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (aborted) request.reject(deckClosed);
    else if (error) request.reject(new Error(error));
    else request.resolve(bytes);
  };
  function close() {
    if (closed) return;
    closed = true;
    port.close();
    for (const request of pending.values()) request.reject(deckClosed);
    pending.clear();
  }
  port.addEventListener("close", close);
  port.onmessageerror = close;
  return {
    parts, byteLength, close,
    read(name) {
      if (closed) return Promise.reject(deckClosed);
      const id = nextId++;
      const request = Promise.withResolvers();
      pending.set(id, request);
      port.postMessage({id, name});
      return request.promise;
    },
  };
}

// Decode once across overlapping deck sessions. Cache only display fields,
// never a handler, font descriptor, archive or embedding permission decision.
const fonts = new Map();
const FONT_CACHE_BYTES = 32 * 1024 * 1024;
let fontBytes = 0;
async function fontFields(source, guid) {
  const {decodeEmbeddedFontPart} = await import("ooxml-core/pptx");
  const digest = await crypto.subtle.digest("SHA-256", source.originalPartBytes);
  const key = (guid ?? "") + ":" + new Uint8Array(digest).toHex();
  const entry = fonts.get(key);
  if (entry) {
    fonts.delete(key);
    fonts.set(key, entry);
    return entry.fields;
  }
  const decoded = decodeEmbeddedFontPart(source);
  const fields = {dataUrl: decoded?.dataUrl ?? "", rawFontData: decoded?.rawFontData, format: decoded?.format};
  const size = fields.dataUrl.length + (fields.rawFontData?.length ?? 0);
  if (size <= FONT_CACHE_BYTES) {
    fonts.set(key, {fields, size});
    fontBytes += size;
    while (fontBytes > FONT_CACHE_BYTES || fonts.size > 128) {
      const oldest = fonts.keys().next().value;
      fontBytes -= fonts.get(oldest).size;
      fonts.delete(oldest);
    }
  }
  return fields;
}

const metafiles = new MetafilePool();

self.onmessage = ({data: {port}}) => {
  let handler, archive, documentError, parseDeckSlide;
  let closed = false;
  const blobUrls = [];
  const active = new Set();
  const controller = new AbortController();
  const pendingImages = new Map();
  const slideOwners = new Map();
  let thumbnail = false;
  let playbackOwner;
  const opening = {signal: controller.signal, priority: 2};
  async function render(bytes, mime, width, height, owner = opening) {
    if (mime !== "metafile") return;
    try {
      return await metafiles.render(bytes, width, height, owner);
    } catch {
      controller.signal.throwIfAborted();
      // Keep the existing worker-side fallback if a nested worker cannot start.
      const {renderSlideMetafile} = await import("ooxml-core/pptx");
      controller.signal.throwIfAborted();
      return renderSlideMetafile(bytes, width, height);
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    controller.abort(deckClosed);
    port.close();
    archive?.close();
    Promise.allSettled(active).then(() => {
      try { handler?.dispose(); }
      finally { for (const url of blobUrls) URL.revokeObjectURL(url); }
    });
  }
  async function handle(data) {
    if (data.type === "font") return {fields: await fontFields(data.source, data.guid)};
    if (data.type === "picture") {
      const url = data.mime === "metafile"
        ? await render(data.bytes, data.mime, data.width, data.height)
        : pictureUrl(new Uint8Array(data.bytes), data.mime);
      if (url?.startsWith("blob:")) blobUrls.push(url);
      return {url};
    }
    if (data.type === "open") {
      if (data.port) archive = rangeArchive(data);
      const [{PptxHandler}, parser] = await Promise.all([
        import("ooxml-core/pptx"), import("./pptx-slide-parser.mjs"),
      ]);
      if (closed) throw deckClosed;
      const {playbackLoadOptions, thumbnailLoadOptions} = parser;
      parseDeckSlide = parser.parseDeckSlide;
      handler = new PptxHandler();
      const options = {...(data.purpose === "playback" ? playbackLoadOptions : thumbnailLoadOptions)};
      options.metafilePreviewSize = data.metafilePreviewSize;
      options.readSelectedEntry = (entry, alreadyRead, limits) => {
        if (/\.tiff?$/i.test(entry.name)) {
          documentError = new Error("PowerPoint TIFF needs a document");
          throw documentError;
        }
        return playbackLoadOptions.readSelectedEntry(entry, alreadyRead, limits);
      };
      thumbnail = data.purpose === "thumbnail";
      const background = {signal: controller.signal, priority: 0};
      options.renderPicture = (bytes, mime, w, h) => render(bytes, mime, w, h, playbackOwner ?? background);
      if (archive) options.rangeArchive = archive;
      await handler.load(data.bytes ?? Uint8Array.of(80, 75, 3, 4).buffer, options);
      if (documentError) throw documentError;
      return {ready: true};
    }
    const key = JSON.stringify([data.index, data.width]);
    const owner = {signal: controller.signal, priority: data.priority ?? 0};
    slideOwners.set(key, owner);
    // Playback parses one slide at a time. Its queued pictures share the slide priority.
    if (!thumbnail) playbackOwner = owner;
    try {
      const replay = thumbnail && {
        pending: pendingImages,
        owner, render,
        prepared() { if (!closed) port.postMessage({id: data.id, prepared: true}); },
      };
      const loaded = await parseDeckSlide(handler, data.index, blobUrls, data.width, replay);
      if (documentError) throw documentError;
      return {loaded};
    } finally {
      slideOwners.delete(key);
      if (playbackOwner === owner) playbackOwner = undefined;
    }
  }
  port.addEventListener("close", close);
  port.onmessageerror = close;
  port.onmessage = ({data}) => {
    if (closed) return;
    if (data.type === "close") return close();
    if (data.type === "promote") {
      const owner = slideOwners.get(JSON.stringify([data.index, data.width]));
      if (owner) owner.priority = Math.max(owner.priority, data.priority);
      return;
    }
    const job = handle(data);
    active.add(job);
    job.then(result => {
      if (!closed) port.postMessage({id: data.id, ...result});
    }).catch(error => {
      if (!closed) port.postMessage({id: data.id, error: String(error)});
    }).finally(() => active.delete(job));
  };
};
