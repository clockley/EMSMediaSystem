import { MetafilePool } from "./pptx-metafile-pool.mjs";
import { createWorkerRangeArchive, openPowerPointSource } from "./pptx-range-reader.mjs";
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
  const createUrl = (bytes, mimeType = "image/png") => {
    const url = URL.createObjectURL(new Blob([bytes], {type: mimeType}));
    blobUrls.push(url);
    return url;
  };
  const opening = {signal: controller.signal, priority: 2, createUrl};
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
      if (data.mime !== "metafile" && url?.startsWith("blob:")) blobUrls.push(url);
      return {url};
    }
    if (data.type === "open") {
      let inputBytes = data.bytes;
      if (data.port) {
        archive = rangeArchive(data);
      } else if (data.url && data.parts) {
        archive = createWorkerRangeArchive({
          url: data.url,
          version: data.version,
          byteLength: data.byteLength,
          parts: data.parts,
          signal: controller.signal,
        });
      } else if (data.url) {
        const opened = await openPowerPointSource(data.url, controller.signal);
        if (closed) throw deckClosed;
        if (typeof opened?.read === "function") archive = opened;
        else inputBytes = opened;
      }
      const [{PptxHandler}, parser] = await Promise.all([
        import("ooxml-core/pptx"), import("./pptx-slide-parser.mjs"),
      ]);
      if (closed) throw deckClosed;
      const {playbackLoadOptions, thumbnailLoadOptions} = parser;
      parseDeckSlide = parser.parseDeckSlide;
      handler = new PptxHandler();
      thumbnail = data.purpose === "thumbnail";
      const hasInitialSlide = !thumbnail && Number.isInteger(data.initialSlide);
      const options = {...(thumbnail ? thumbnailLoadOptions : playbackLoadOptions)};
      if (hasInitialSlide) options.slideIndices = [Math.max(0, data.initialSlide)];
      options.metafilePreviewSize = data.metafilePreviewSize;
      options.readSelectedEntry = (entry, alreadyRead, limits) => {
        if (/\.tiff?$/i.test(entry.name)) {
          documentError = new Error("PowerPoint TIFF needs a document");
          throw documentError;
        }
        return playbackLoadOptions.readSelectedEntry(entry, alreadyRead, limits);
      };
      const background = {signal: controller.signal, priority: 0, createUrl};
      const openOwner = hasInitialSlide ? opening : background;
      options.renderPicture = (bytes, mime, w, h) => render(bytes, mime, w, h, playbackOwner ?? openOwner);
      if (archive) options.rangeArchive = archive;
      const buffer = inputBytes ?? Uint8Array.of(80, 75, 3, 4).buffer;
      const parsed = await handler.load(buffer, options);
      if (closed) throw deckClosed;
      if (documentError) throw documentError;
      const ranged = Boolean(archive);
      const byteLength = archive?.byteLength ?? buffer.byteLength;
      if (thumbnail) {
        if (handler.thumbnailNeedsDocument?.()) {
          throw new Error("PowerPoint thumbnail needs a document");
        }
        const {resolveTableStyleImageUrls} = await import("ooxml-ui/pptx/loader");
        const tableStyleMap = await resolveTableStyleImageUrls(
          parsed.tableStyleMap,
          path => handler.getImageData(path),
        );
        if (closed) throw deckClosed;
        if (documentError) throw documentError;
        return {
          ready: true,
          ranged,
          inputBytes: byteLength,
          deck: {
            totalSlideCount: parsed.totalSlideCount ?? parsed.slides?.length ?? 0,
            canvasSize: {
              width: parsed.width ?? 960,
              height: parsed.height ?? 540,
            },
            headerFooter: parsed.headerFooter ?? {},
            customProperties: parsed.customProperties ?? [],
            firstSlideNumber: parsed.firstSlideNumber,
            theme: parsed.theme,
            colorScheme: parsed.theme?.colorScheme,
            fontScheme: parsed.theme?.fontScheme,
            formatScheme: parsed.theme?.formatScheme,
            tableStyleMap,
          },
        };
      }
      if (!hasInitialSlide) return {ready: true, ranged, inputBytes: byteLength};
      const totalSlideCount = parsed.totalSlideCount ?? parsed.slides?.length ?? 0;
      let actualSlide = Math.max(0, data.initialSlide);
      let initialSlides = parsed.slides ?? [];
      if (!initialSlides.length && totalSlideCount > 0) {
        actualSlide = Math.min(totalSlideCount - 1, actualSlide);
        initialSlides = await handler.loadAdditionalSlides([actualSlide]);
      }
      const {resolveSlideAssets, resolveTableStyleImageUrls} = await import("ooxml-ui/pptx/loader");
      const urls = [];
      try {
        let resolvedSlides = initialSlides;
        let mediaDataUrls = new Map();
        if (initialSlides.length) {
          const resolved = await resolveSlideAssets(handler, initialSlides, urls);
          resolvedSlides = resolved.slides;
          mediaDataUrls = resolved.mediaDataUrls;
        }
        const tableStyleMap = await resolveTableStyleImageUrls(
          parsed.tableStyleMap,
          path => handler.getImageData(path),
        );
        for (const url of urls) blobUrls.push(url);
        urls.length = 0;
        if (closed) throw deckClosed;
        const embeddedFonts = [];
        for (const font of parsed.embeddedFonts ?? []) {
          await font.load?.().catch(() => null);
          embeddedFonts.push({
            ...font,
            dataUrl: font.dataUrl ?? "",
            rawFontData: font.rawFontData,
            format: font.format,
          });
        }
        if (closed) throw deckClosed;
        if (documentError) throw documentError;
        if (totalSlideCount <= 1) {
          archive?.close?.();
          archive = undefined;
        }
        const slideSize =
          typeof parsed.widthEmu === "number" &&
          typeof parsed.heightEmu === "number" &&
          parsed.widthEmu > 0 &&
          parsed.heightEmu > 0
            ? {widthEmu: parsed.widthEmu, heightEmu: parsed.heightEmu, type: parsed.slideSizeType}
            : undefined;
        const notesCanvasSize =
          typeof parsed.notesWidth === "number" &&
          typeof parsed.notesHeight === "number" &&
          parsed.notesWidth > 0 &&
          parsed.notesHeight > 0
            ? {width: parsed.notesWidth, height: parsed.notesHeight}
            : undefined;
        return {
          ready: true,
          ranged,
          inputBytes: byteLength,
          deck: {
            totalSlideCount,
            initialSlideIndex: actualSlide,
            slides: resolvedSlides,
            sections: parsed.sections ?? [],
            presentationProperties: parsed.presentationProperties ?? {},
            viewProperties: parsed.viewProperties,
            headerFooter: parsed.headerFooter ?? {},
            firstSlideNumber: parsed.firstSlideNumber,
            coreProperties: parsed.coreProperties,
            appProperties: parsed.appProperties,
            customProperties: parsed.customProperties ?? [],
            customShows: parsed.customShows ?? [],
            modernCommentAuthors: parsed.modernCommentAuthors ?? [],
            commentAuthors: parsed.commentAuthors ?? [],
            embeddedFonts,
            signatures: parsed.signatures,
            isPasswordProtected: parsed.isPasswordProtected ?? false,
            canvasSize: {
              width: parsed.width ?? 960,
              height: parsed.height ?? 540,
            },
            mediaDataUrls,
            colorScheme: parsed.theme?.colorScheme,
            fontScheme: parsed.theme?.fontScheme,
            formatScheme: parsed.theme?.formatScheme,
            themeName: parsed.theme?.name,
            tagCollections: parsed.tags ?? [],
            tableStyleMap,
            tableStylesDefaultId: parsed.tableStylesDefaultId,
            slideMasters: parsed.slideMasters ?? [],
            themeOptions: parsed.themeOptions ?? [],
            notesMaster: parsed.notesMaster,
            notesCanvasSize,
            handoutMaster: parsed.handoutMaster,
            hasMacros: parsed.hasMacros ?? false,
            modifyVerifier: parsed.modifyVerifier,
            warnings: parsed.warnings ?? [],
            slideSize,
          },
        };
      } catch (error) {
        for (const url of urls) URL.revokeObjectURL(url);
        throw error;
      }
    }
    if (!handler) throw new Error("Presentation is not open");
    const key = JSON.stringify([data.index, data.width]);
    const owner = {signal: controller.signal, priority: data.priority ?? 0, createUrl};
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
