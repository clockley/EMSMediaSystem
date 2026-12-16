import {
  buildPreviewElements, buildSlidesPaneFieldContext, deriveSlideFieldContext,
  loadSlideThumbnail, slideThumbnailLayout, slideThumbnailTransitionBadge,
  slideThumbnailTransitionBadgeStyle,
} from "ooxml-ui/pptx";
import { createDefaultRegistry, createEl, disposePptxRenderStage, renderSlideStage } from "ooxml-ui/pptx/dom";
import { createTranslator } from "ooxml-ui/pptx/i18n";
import { REMOTE_THUMBNAIL_MAX_BYTES, THUMBNAIL_BOX, THUMBNAIL_QUALITY } from "./remote-schedule.mjs";
import viewerCss from "pptx-vanilla-viewer/styles.css";
import { powerPointBufferIdentity } from "./ems-media-url.mjs";
import { isDeferredPowerPointUrlSource } from "./pptx-range-reader.mjs";
import { openThumbnailPresentation } from "./pptx-thumbnail-deck.mjs";

const WORKER_COUNT = 4;
// Throttle only on measured audience frame pressure, not playback state.
const NORMAL_LIMIT = 8; // bounded in-flight preparation + raster jobs
const PRESSURE_LIMIT = 1;
const MAX_PARSER_WORKERS = 4;
let activeLimit = NORMAL_LIMIT;
let activeJobs = 0;
const rasterPending = [];
const bitmapRequests = new Map();
const deckHandles = new Map();
const rendererId = crypto.randomUUID();
let nextDeckId = 0, nextHandleId = 0;
let parserPool = null;
const PAINT_TIMEOUT_MS = 5000;
const RESOURCE_TIMEOUT_MS = 15000;
const WORKER_TIMEOUT_MS = 30000;
const PPI = 12;
const MIME_TYPE = "image/webp";
const QUALITY = 1;

// Inline worker source keeps this implementation in one module.
// The renderer CSP must permit blob: workers.
const workerSource = `
self.onmessage = async ({ data }) => {
  const { id, canvas, snapshot, width, height, mimeType, quality } = data;
  try {
    const ctx = canvas.getContext("2d", { alpha: false });
    if (typeof ctx?.drawElementImage !== "function") {
      throw new Error("Worker HTML-in-Canvas support is required");
    }
    const started = performance.now();
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawElementImage(snapshot, 0, 0, width, height);
    const drawn = performance.now();
    const blob = await canvas.convertToBlob({ type: mimeType, quality });
    if (blob.type !== mimeType) throw new Error("Unexpected thumbnail format");
    const buffer = await blob.arrayBuffer();
    self.postMessage({ id, buffer, drawMs: drawn - started,
      encodeMs: performance.now() - drawn }, [buffer]);
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  } finally {
    snapshot.close?.();
    // A transferred canvas is job-owned, not reused by another slide.
  }
};`;

const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
const slots = [];
const pending = [];
let nextId = 0;
let closed = false;
const shutdown = new AbortController();
const mountedReleases = new Set();
const outstanding = new Set();
const deckDisposals = new Set();
const abortReason = signal => signal?.reason ?? new DOMException("Cancelled", "AbortError");
function check(signal) { if (signal?.aborted) throw abortReason(signal); }
function track(promise) {
  outstanding.add(promise);
  promise.then(() => outstanding.delete(promise), () => outstanding.delete(promise));
  return promise;
}
function combined(signal) { return signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal; }


function createWorker(slot) {
  const worker = new Worker(workerUrl, { name: `ems-pptx-raster-${slot.index}` });
  slot.worker = worker;
  worker.onmessage = ({ data }) => {
    if (slot.worker !== worker || slot.request?.id !== data.id) return;
    const request = slot.request;
    slot.request = null;
    clearTimeout(request.timer); request.detach?.();
    if (data.error) request.reject(new Error(data.error));
    else request.resolve({...data, worker: slot.index});
  };
  const fail = error => {
    if (slot.worker !== worker) return;
    const request = slot.request;
    slot.request = null;
    worker.terminate();
    slot.worker = null;
    if (request) {
      clearTimeout(request.timer); request.detach?.();
      request.reject(error);
    }
  };
  worker.onerror = event => fail(new Error(event.message || "Thumbnail worker failed"));
  worker.onmessageerror = () => fail(new Error("Thumbnail worker message could not be decoded"));
  return worker;
}

function rasterize(slot, canvas, snapshot, width, height, signal) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    if (closed) { snapshot.close?.(); reject(new Error("Thumbnail worker pool closed")); return; }
    let worker;
    try {
      worker = slot.worker || createWorker(slot);
      const timer = setTimeout(() => {
        if (slot.request?.id !== id) return;
        slot.request.detach?.();
        slot.request = null;
        worker.terminate();
        slot.worker = null;
        reject(new Error("Thumbnail worker timed out"));
      }, WORKER_TIMEOUT_MS);
      const abort = () => {
        if (slot.request?.id !== id) return;
        slot.request = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        worker.terminate(); slot.worker = null;
        reject(abortReason(signal));
      };
      const detach = () => signal?.removeEventListener("abort", abort);
      slot.request = { id, resolve, reject, timer, detach };
      signal?.addEventListener("abort", abort, {once:true});
      worker.postMessage({ id, canvas, snapshot, width, height,
        mimeType: MIME_TYPE, quality: QUALITY }, [canvas, snapshot]);
    } catch (error) {
      clearTimeout(slot.request?.timer); slot.request?.detach?.();
      slot.request = null;
      snapshot.close?.();
      reject(error);
    }
  });
}

function insertPriority(queue, job) {
  const i = queue.findIndex(x => x.priority < job.priority);
  if (i < 0) queue.push(job); else queue.splice(i, 0, job);
}
function pumpRaster() {
  if (closed) return;
  let active = slots.filter(s => s.busy).length;
  for (const slot of slots) {
    if (active >= Math.min(WORKER_COUNT, activeLimit) || !rasterPending.length) break;
    if (slot.busy) continue;
    const job = rasterPending.shift();
    if (job.request?.controller.signal.aborted) { job.snapshot.close?.(); job.reject(abortReason(job.request.controller.signal)); return pumpRaster(); }
    slot.busy = true; active++;
    rasterize(slot, job.canvas, job.snapshot, job.width, job.height, job.request?.controller.signal)
      .then(job.resolve, job.reject)
      .finally(() => { slot.busy = false; pumpRaster(); });
  }
}
function enqueueRaster(canvas, snapshot, width, height, request) {
  if (closed || request?.controller.signal.aborted) { snapshot.close?.(); return Promise.reject(abortReason(request?.controller.signal ?? shutdown.signal)); }
  return new Promise((resolve, reject) => {
    insertPriority(rasterPending, {canvas, snapshot, width, height, request,
      resolve, reject, priority: request?.priority ?? 0});
    pumpRaster();
  });
}
function pump() {
  if (closed) return;
  while (activeJobs < activeLimit && pending.length) {
    const job = pending.shift(); job.detach?.(); activeJobs++;
    Promise.resolve().then(job.task).then(
      value => { activeJobs--; pump(); job.resolve(value); },
      error => { activeJobs--; pump(); job.reject(error); });
  }
}
function enqueue(task, priority = 0, request = null, signal) {
  if (closed) return Promise.reject(new Error("Pool closed"));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortReason(signal)); return; }
    const job = {task, priority, request, resolve, reject};
    const abort = () => {
      const i = pending.indexOf(job);
      if (i >= 0) { pending.splice(i,1); job.detach?.(); reject(abortReason(signal)); }
    };
    job.detach = () => signal?.removeEventListener("abort",abort);
    signal?.addEventListener("abort",abort,{once:true});
    insertPriority(pending, job); pump();
  });
}
function promote(request, priority) {
  if (request.priority >= priority) return;
  request.priority = priority;
  request.promoteParser?.(priority);
  for (const queue of [pending, rasterPending]) {
    const i = queue.findIndex(j => j.request === request);
    if (i >= 0) { const [job] = queue.splice(i, 1); job.priority = priority; insertPriority(queue, job); }
  }
}

for (let index = 0; index < WORKER_COUNT; index++) {
  slots.push({ index, busy: false, worker: null, request: null });
}
// Warm the four persistent workers once per renderer.
try {
  for (const slot of slots) createWorker(slot);
} catch (error) {
  for (const slot of slots) slot.worker?.terminate();
  URL.revokeObjectURL(workerUrl);
  throw error;
}

function bytesInThisRealm(bytes) {
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (Object.prototype.toString.call(bytes) === "[object ArrayBuffer]") return new Uint8Array(bytes);
  throw new TypeError("Presentation bytes are required");
}

const viewerStyle = document.createElement("style");
viewerStyle.textContent = viewerCss;
document.head.appendChild(viewerStyle);

function waitBounded(promise, signal, ms, message) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => finish(abortReason(signal));
    // Always observe the underlying operation, even when already cancelled.
    Promise.resolve(promise).then(v => finish(null, v), e => finish(e));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, {once:true});
    if (Number.isFinite(ms)) timer = setTimeout(() => finish(new Error(message)), ms);
  });
}
async function waitForResources(root, signal) {
  check(signal);
  root.getBoundingClientRect();
  const resources = [document.fonts.ready];
  for (const image of root.querySelectorAll("img")) resources.push(image.decode().catch(() => {}));
  await waitBounded(Promise.all(resources), signal, RESOURCE_TIMEOUT_MS, "PowerPoint thumbnail resources timed out");
}
function captureOnPaint(canvas, drawable, signal) {
  return new Promise((resolve, reject) => {
    let settled = false, timer;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      canvas.removeEventListener("paint", paint);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(result);
    }
    function abort() { finish(abortReason(signal)); }
    function paint() {
      const paintStarted = performance.now();
      try { check(signal); finish(null, {snapshot: canvas.captureElementImage(drawable), paintStarted}); }
      catch (error) { finish(error); }
    }
    if (signal?.aborted) { abort(); return; }
    timer = setTimeout(() => finish(new Error("PowerPoint thumbnail paint timed out")), PAINT_TIMEOUT_MS);
    signal?.addEventListener("abort", abort, {once:true});
    canvas.addEventListener("paint", paint);
    try { canvas.requestPaint(); } catch (error) { finish(error); }
  });
}

// Use the viewer's DOM stage directly so the thumbnail frame can start
// without initializing the presentation editor and its controls.
function renderThumbnail(loaded, width, slideIndex) {
  const {slide, slides, theme, templateElements} = loaded;
  const canvasSize = {
    width: Math.max(1, loaded.canvasSize.width),
    height: Math.max(1, loaded.canvasSize.height),
  };
  const layout = slideThumbnailLayout(canvasSize.width, canvasSize.height, width);
  const index = Number.isInteger(slideIndex) && slides?.[slideIndex] === slide
    ? slideIndex : slides?.indexOf(slide);
  const t = createTranslator();
  const stage = renderSlideStage({
    document, slide: {...slide, elements: buildPreviewElements(slide, templateElements)},
    canvasSize, mediaDataUrls: loaded.mediaDataUrls ?? new Map(),
    colorScheme: loaded.colorScheme ?? theme?.colorScheme,
    fontScheme: loaded.fontScheme ?? theme?.fontScheme,
    formatScheme: loaded.formatScheme ?? theme?.formatScheme,
    tableStyleMap: loaded.tableStyleMap,
    fieldContext: deriveSlideFieldContext(buildSlidesPaneFieldContext(loaded), slide),
    registry: createDefaultRegistry(), t, scale: layout.scale,
    slides, currentSlideIndex: index >= 0 ? index : undefined,
    linkedContent: false, exposeElementIds: false,
  });
  stage.inert = true;
  const box = createEl(document, "div", "pptxv-slide-thumbnail", {
    position: "relative", width: "100%", height: layout.height + "px", overflow: "hidden",
  });
  box.appendChild(stage);
  const transition = slideThumbnailTransitionBadge(slide, t);
  if (transition) {
    const badge = createEl(document, "div", undefined, slideThumbnailTransitionBadgeStyle(layout));
    badge.dataset.pptxThumbnailTransition = "";
    badge.title = transition.title;
    badge.textContent = transition.label;
    box.appendChild(badge);
  }
  return box;
}

// Optional parser-worker bridge. The adapter must be extracted from the pinned
// upstream thumbnail loader, not a simplified SVG or core-only renderer.
// A worker returns cloneable prepared data; hydration owns renderer-local fonts,
// object URLs and disposal. The default path is unchanged until the adapter exists.
const parserWorkerSource = `
let adapter;
self.onmessage = async ({data}) => {
  const {id, url, bytes, options} = data;
  try {
    adapter ??= await import(url);
    const prepared = await adapter.prepareThumbnail(bytes, options);
    self.postMessage({id, prepared});
  } catch (error) {
    self.postMessage({id, error: String(error)});
  }
};`;

class ParserPool {
  constructor(url, hydrate) {
    this.adapterUrl = url;
    this.hydrate = hydrate;
    this.url = URL.createObjectURL(new Blob([parserWorkerSource], {type: "text/javascript"}));
    this.slots = Array.from({length: MAX_PARSER_WORKERS}, () => ({worker: null, job: null}));
    this.queue = [];
    this.id = 0;
    this.closed = false;
  }
  submit(bytes, options) {
    if (this.closed) return Promise.reject(new Error("Parser pool closed"));
    return new Promise((resolve, reject) => {
      this.queue.push({id: ++this.id, bytes, options, resolve, reject});
      this.pump();
    });
  }
  pump() {
    if (this.closed) return;
    let active = this.slots.filter(s => s.job).length;
    for (const slot of this.slots) {
      if (active >= activeLimit || !this.queue.length) break;
      if (slot.job) continue;
      const job = this.queue.shift();
      slot.job = job;
      active++;
      const finish = (error, prepared, reset = false) => {
        if (slot.job !== job) return;
        clearTimeout(job.timer);
        slot.job = null;
        if (slot.worker) slot.worker.onmessage = slot.worker.onerror = slot.worker.onmessageerror = null;
        if (reset) { slot.worker?.terminate(); slot.worker = null; }
        if (error) job.reject(error); else job.resolve(prepared);
        this.pump();
      };
      try {
        slot.worker ??= new Worker(this.url, {type: "module", name: "ems-pptx-parser"});
        slot.worker.onmessage = ({data}) => {
          if (data.id !== job.id) return;
          finish(data.error ? new Error(data.error) : null, data.prepared);
        };
        slot.worker.onerror = event => finish(new Error(event.message || "Parser worker failed"), null, true);
        slot.worker.onmessageerror = () => finish(new Error("Parser worker message error"), null, true);
        job.timer = setTimeout(() => finish(new Error("Parser worker timed out"), null, true), WORKER_TIMEOUT_MS);
        // Structured clone preserves the caller's source buffer. No detachment.
        slot.worker.postMessage({id: job.id, url: this.adapterUrl, bytes: job.bytes, options: job.options});
      } catch (error) { finish(error, null, true); }
    }
  }
  close() {
    this.closed = true;
    const error = new Error("Parser pool closed");
    for (const job of this.queue.splice(0)) job.reject(error);
    for (const slot of this.slots) {
      if (slot.job) { clearTimeout(slot.job.timer); slot.job.reject(error); slot.job = null; }
      slot.worker?.terminate();
    }
    URL.revokeObjectURL(this.url);
    this.slots.length = 0;
  }
}

// Call once before submitting jobs. Module URL must be a bundled/served module,
// not a bare npm specifier. hydrate must preserve all original thumbnail fields.
window.configurePptxParserWorkers = function (adapterUrl, hydrate) {
  if (closed || parserPool || reuseDecks || activeJobs || pending.length)
    throw new Error("Configure parser workers before starting thumbnail jobs");
  if (typeof hydrate !== "function") throw new TypeError("Thumbnail hydration function required");
  parserPool = new ParserPool(new URL(adapterUrl, document.baseURI).href, hydrate);
};

// Reused decks load requested slides with their original pictures.
const decks = new Set();
let reuseDecks = true;
let deckLoads = 0, deckHits = 0;

const SAMPLE_EDGE_BYTES = 64;

function sameEdgeSample(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const edge = Math.min(SAMPLE_EDGE_BYTES, a.byteLength);
  for (let i = 0; i < edge; i++) {
    if (a[i] !== b[i]) return false;
  }
  const tailStart = Math.max(edge, a.byteLength - SAMPLE_EDGE_BYTES);
  for (let i = tailStart; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function bufferIdentityOf(source) {
  const direct = powerPointBufferIdentity(source);
  if (direct) return direct;
  if (ArrayBuffer.isView(source) && source.byteOffset === 0 && source.byteLength === source.buffer.byteLength) {
    return powerPointBufferIdentity(source.buffer);
  }
  return null;
}

function digestOfEntry(entry) {
  if (!(entry.source instanceof Uint8Array)) return Promise.resolve(null);
  entry.digestPromise ??= crypto.subtle.digest("SHA-256", entry.source).then(buf => new Uint8Array(buf).toHex());
  return entry.digestPromise;
}

async function disposeDeck(deck) {
  // The public shell documentation requires releasing the handler and its
  // blob URLs. Some versions expose a dedicated disposer instead.
  if (typeof deck.dispose === "function") {
    await deck.dispose();
    return;
  }
  try { await deck.handler?.dispose(); }
  finally {
    const urls = deck.blobUrls;
    if (urls && typeof urls[Symbol.iterator] === "function") {
      for (const url of urls) if (typeof url === "string" && url.startsWith("blob:")) URL.revokeObjectURL(url);
    }
  }
}

const deckReleased = new DOMException("Thumbnail deck released", "AbortError");
function retireDeck(entry) {
  entry.retired = true;
  decks.delete(entry);
  if (entry.refs || entry.disposing) return;
  entry.disposing = true;
  entry.source = null;
  entry.digestPromise = null;
  entry.controller.abort(deckReleased);
  if (entry.sharedParent) {
    const parent = entry.sharedParent;
    entry.sharedParent = null;
    releaseDeck(parent);
    return;
  }
  const cleanup = entry.promise.then(disposeDeck, () => {}).catch(error => console.warn("[PPTX] Deck cleanup", error));
  entry.cleanup = cleanup;
  deckDisposals.add(cleanup);
  cleanup.then(() => deckDisposals.delete(cleanup));
}

function releaseDeck(entry) {
  entry.refs--;
  if (entry.refs !== 0) return;
  entry.lastUsed = performance.now();
  retireDeck(entry);
}

function retainDeck(source) {
  if (closed) throw new Error("Thumbnail worker pool closed");
  const deferredUrl = isDeferredPowerPointUrlSource(source);
  const archive = !deferredUrl && typeof source?.read === "function";
  const local = deferredUrl || archive ? source : bytesInThisRealm(source);
  const identity = !deferredUrl && !archive ? bufferIdentityOf(source) : null;
  let entry = [...decks].find(e => {
    if (deferredUrl) return isDeferredPowerPointUrlSource(e.source) && e.source.emsMediaUrl === local.emsMediaUrl;
    if (archive) {
      return e.source === local ||
        Boolean(local.url && local.version && e.source?.url === local.url && e.source?.version === local.version);
    }
    if (!(e.source instanceof Uint8Array) || e.source.byteLength !== local.byteLength) return false;
    if (identity && e.identity) {
      return identity.url === e.identity.url && identity.version === e.identity.version;
    }
    if (local.byteLength <= SAMPLE_EDGE_BYTES * 2) {
      return sameEdgeSample(e.source, local);
    }
    return false;
  });
  if (entry) {
    deckHits++;
  } else {
    const candidates = !deferredUrl && !archive
      ? [...decks].filter(e => e.source instanceof Uint8Array && sameEdgeSample(e.source, local))
      : [];
    // Snapshot once on a miss so caller mutations cannot poison the cache.
    const deckSource = deferredUrl || archive ? local : local.slice();
    entry = {
      id: ++nextDeckId,
      source: deckSource,
      identity,
      digestPromise: null,
      sharedParent: null,
      controller: new AbortController(),
      refs: 0,
      lastUsed: performance.now(),
      retired: false,
      disposing: false,
    };
    // Insert the pending promise synchronously: simultaneous slides share it.
    entry.promise = (async () => {
      if (candidates.length && typeof crypto?.subtle?.digest === "function") {
        const digest = await digestOfEntry(entry);
        entry.controller.signal.throwIfAborted();
        for (const candidate of candidates) {
          if (candidate === entry || candidate.retired || candidate.disposing) continue;
          const candidateDigest = await digestOfEntry(candidate);
          entry.controller.signal.throwIfAborted();
          if (candidateDigest === digest && !candidate.retired && !candidate.disposing) {
            candidate.refs++;
            entry.sharedParent = candidate;
            deckHits++;
            return candidate.promise;
          }
        }
      }
      entry.controller.signal.throwIfAborted();
      deckLoads++;
      return openThumbnailPresentation(deckSource, entry.controller.signal, { preferWorkerOpen: true });
    })();
    decks.add(entry);
    entry.promise.catch(() => retireDeck(entry));
  }
  entry.refs++;
  return entry;
}
async function acquireDeck(entry, slideIndex, signal, width, request) {
  entry.refs++;
  try {
    const deck = await waitBounded(entry.promise, signal, Infinity);
    check(signal);
    if (closed) throw new Error("Thumbnail worker pool closed");
    if (request) request.promoteParser = priority => deck.promoteSlide(slideIndex, width, priority);
    const {slide, slides, mediaDataUrls} = await deck.getSlide(slideIndex, signal, width, request?.priority ?? 2);
    if (closed) throw new Error("Thumbnail worker pool closed");
    let released = false;
    return {
      slide, slides, canvasSize: deck.canvasSize,
      mediaDataUrls, headerFooter: deck.headerFooter,
      customProperties: deck.customProperties, firstSlideNumber: deck.firstSlideNumber,
      theme: deck.theme, colorScheme: deck.colorScheme, fontScheme: deck.fontScheme,
      formatScheme: deck.formatScheme, tableStyleMap: deck.tableStyleMap,
      // loadPresentation includes layout/master elements in its slides.
      dispose() { if (!released) { released = true; releaseDeck(entry); } },
    };
  } catch (error) {
    releaseDeck(entry);
    throw error;
  } finally {
    if (request) delete request.promoteParser;
  }
}

// Explicit handles avoid scanning the presentation bytes on each request.
window.openThumbnailDeck = function (bytes, {signal} = {}) {
  return track(openThumbnailDeck(bytes, combined(signal)));
};
async function openThumbnailDeck(bytes, signal) {
  check(signal);
  if (closed || !reuseDecks) throw new Error("Deck reuse must be enabled");
  const entry = retainDeck(bytes);
  try {
    const deck = await waitBounded(entry.promise, signal, Infinity);
    check(signal);
    if (closed || entry.retired) throw new Error("Deck closed");
    const handle = `pptx-deck:${rendererId}:${++nextHandleId}`;
    deckHandles.set(handle, entry);
    return {handle, slideCount: deck.slides.length};
  } catch (error) { releaseDeck(entry); throw error; }
}
window.closeThumbnailDeck = function (handle) {
  const entry = deckHandles.get(handle);
  if (!entry) return false;
  deckHandles.delete(handle); releaseDeck(entry); return true;
};
function retainSource(source) {
  if (closed) throw new Error("Pool closed");
  if (typeof source === "string") {
    const entry = deckHandles.get(source);
    if (!entry || entry.retired) throw new Error("Invalid deck handle");
    entry.refs++;
    return {entry, release: () => releaseDeck(entry)};
  }
  if (!reuseDecks) return {local: bytesInThisRealm(source), release() {}};
  const entry = retainDeck(source);
  return {entry, release: () => releaseDeck(entry)};
}

// Change mode only when idle and with no open deck handles.
window.setPptxThumbnailDeckReuse = function (enabled = true) {
  if (closed || activeJobs || pending.length || deckHandles.size)
    throw new Error("Change deck reuse mode before starting thumbnail jobs");
  if (enabled && parserPool) throw new Error("Deck reuse and parser adapter are mutually exclusive");
  reuseDecks = Boolean(enabled);
  if (!reuseDecks) for (const entry of [...decks]) retireDeck(entry);
};
window.clearPptxThumbnailDeckCache = function () {
  for (const handle of [...deckHandles.keys()]) window.closeThumbnailDeck(handle);
  for (const entry of [...decks]) retireDeck(entry);
};
window.getPptxThumbnailDeckCacheStats = () => ({
  enabled: reuseDecks, loads: deckLoads, hits: deckHits,
  cachedDecks: decks.size, activeLeases: [...decks].reduce((n,e) => n + e.refs, 0),
});

function readPpi(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : PPI;
}

async function loadThumbnail(source, slideIndex, ppi, signal, width, request) {
  const options = {
    slideIndex: Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0,
    ppi: readPpi(ppi), allowExternalImages: false, thumbnailOnly: true,
  };
  const pool = parserPool;
  if (source.entry) return acquireDeck(source.entry, options.slideIndex, signal, width, request);
  const local = source.local;
  if (!pool) return loadSlideThumbnail(local, options);
  const prepared = await pool.submit(local, options);
  if (closed) throw new Error("Thumbnail worker pool closed");
  return pool.hydrate(prepared, options);
}

// Several parser replies can arrive together. Give input and paint a turn
// between synchronous DOM stage builds, even when the frame is offscreen.
let mountTurn = Promise.resolve();
let lastMount = -Infinity;
function waitForThumbnailMount(signal) {
  const turn = mountTurn.then(() => scheduler.postTask(() => {
    lastMount = performance.now();
  }, {priority: "background", signal, delay: Math.max(0, 16 - (performance.now() - lastMount))}));
  mountTurn = turn.catch(() => {});
  return turn;
}

async function paintSlideBitmap(source, slideIndex, cssWidth, queued, request, ppi = PPI) {
  const started = performance.now();
  const signal = combined(request?.controller.signal);
  check(signal);
  const canvas = document.createElement("canvas");
  canvas.setAttribute("content", "drawable");
  canvas.setAttribute("aria-hidden", "true");
  if (typeof canvas.captureElementImage !== "function" ||
      typeof canvas.requestPaint !== "function" ||
      typeof canvas.transferControlToOffscreen !== "function") {
    throw new Error("Electron with worker HTML-in-Canvas support is required");
  }
  const width = Math.max(16, Math.min(240, Math.round(Number(cssWidth) || 128)));
  let loaded, box;
  try {
    loaded = await loadThumbnail(source, slideIndex, ppi, signal, width, request);
    check(signal);
    const loadedAt = performance.now();
    await waitForThumbnailMount(signal);
    check(signal);
    const mountStarted = performance.now();
    const slideWidth = loaded.canvasSize?.width || width;
    const slideHeight = loaded.canvasSize?.height || Math.round(width * 9 / 16);
    const height = Math.max(1, Math.round(width * slideHeight / slideWidth));
    if (!Number.isFinite(height) || height > 4096) throw new Error("Invalid thumbnail dimensions");
    canvas.width = width;
    canvas.height = height;
    canvas.style.cssText = `display:block;width:${width}px;height:${height}px;pointer-events:none`;
    const drawable = document.createElement("div");
    drawable.setAttribute("drawable", "");
    drawable.classList.add("pptxv");
    drawable.style.cssText = `position:relative;width:${width}px;height:${height}px;overflow:hidden;background:white`;
    box = renderThumbnail(loaded, width, slideIndex);
    drawable.appendChild(box);
    canvas.appendChild(drawable);
    // No main-thread getContext(): transfer must precede context creation.
    const offscreen = canvas.transferControlToOffscreen();
    document.body.appendChild(canvas);
    const mounted = performance.now();
    await waitForResources(drawable, signal);
    const rect = box.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) throw new Error("Slide thumbnail has no layout");
    const ready = performance.now();
    const { snapshot, paintStarted } = await captureOnPaint(canvas, drawable, signal);
    const captured = performance.now();
    // Keep the source DOM/resources alive until the worker finishes.
    const result = await enqueueRaster(offscreen, snapshot, width, height, request);
    check(signal);
    const encoded = performance.now();
    const output = new Uint8Array(result.buffer);
    const name = "ems.pptx.thumbnail";
    performance.clearMeasures(name);
    performance.measure(name, { start: queued, end: encoded, detail: {
      slideIndex, width, height, ppi: source.entry ? null : readPpi(ppi), outputBytes: output.byteLength,
      worker: result.worker, activeLimit, deckReuse: Boolean(source.entry), parserWorkersEnabled: Boolean(parserPool), queueMs: started - queued, loadMs: loadedAt - started,
      mountWaitMs: mountStarted - loadedAt, mountMs: mounted - mountStarted, resourcesMs: ready - mounted,
      paintWaitMs: paintStarted - ready, captureMs: captured - paintStarted,
      drawMs: result.drawMs, encodeMs: result.encodeMs,
      workerRoundTripMs: encoded - captured, totalMs: encoded - queued,
    }});
    return { bytes: output, width: slideWidth, height: slideHeight };
  } finally {
    try { if (box) disposePptxRenderStage(box); } catch (error) { console.warn(error); }
    canvas.remove();
    // Do not resize a transferred HTMLCanvasElement: it is now a placeholder.
    try { await loaded?.dispose(); } catch (error) { console.warn(error); }
  }
}

async function mountSlideThumbnail(source, slideIndex, cssWidth, signal, ppi = PPI) {
  check(signal);
  const width = Math.max(16, Math.min(640, Math.round(Number(cssWidth) || 240)));
  let loaded = await loadThumbnail(source, slideIndex, ppi, signal, width);
  let host, box, released = false;
  const release = () => {
    if (released) return;
    released = true;
    mountedReleases.delete(release);
    signal?.removeEventListener("abort", release);
    try { if (box) disposePptxRenderStage(box); } catch (error) { console.warn(error); }
    box?.remove();
    host?.remove();
    try { track(Promise.resolve(loaded.dispose()).catch(console.warn)); } catch (error) { console.warn(error); }
    box = host = loaded = null;
  };
  try {
    check(signal);
    host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.classList.add("pptxv");
    host.style.cssText = `position:fixed;left:0;top:0;width:${width}px;overflow:hidden;pointer-events:none`;
    document.body.appendChild(host);
    box = renderThumbnail(loaded, width, slideIndex);
    host.appendChild(box);
    await waitForResources(host, signal);
    check(signal);
    mountedReleases.add(release);
    signal?.addEventListener("abort", release, {once:true});
    return { element: box, width: loaded.canvasSize?.width || width,
      height: loaded.canvasSize?.height || Math.round(width * 9 / 16),
      css: viewerStyle.textContent, dispose: release };
  } catch (error) { release(); throw error; }
}

// Deduplicate pending requests for the same deck, slide and output width.
// Each subscriber receives its own bytes (safe for IPC transfer).
function subscribe(request, signal) {
  return new Promise((resolve, reject) => {
    const subscriber = {
      resolve(value) {
        detach();
        try { resolve({...value, bytes: value.bytes.slice()}); }
        catch (error) { reject(error); }
      },
      reject(error) { detach(); reject(error); },
    };
    function detach() {
      request.subscribers.delete(subscriber);
      signal?.removeEventListener("abort", abort);
    }
    function abort() {
      subscriber.reject(abortReason(signal));
      if (!request.subscribers.size) {
        request.controller.abort(abortReason(signal));
        if (request.key && bitmapRequests.get(request.key) === request) bitmapRequests.delete(request.key);
        const i = pending.findIndex(j => j.request === request);
        if (i >= 0) pending.splice(i, 1)[0].reject(abortReason(signal));
        const r = rasterPending.findIndex(j => j.request === request);
        if (r >= 0) {
          const [job] = rasterPending.splice(r,1);
          job.snapshot.close?.(); job.reject(abortReason(signal));
        }
        pump(); pumpRaster();
      }
    }
    request.subscribers.add(subscriber);
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, {once: true});
  });
}
function requestBitmap(source, slideIndex, cssWidth, priority, signal, ppi = PPI) {
  signal = combined(signal);
  if (signal.aborted) return Promise.reject(abortReason(signal));
  const retained = retainSource(source);
  const index = Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0;
  const width = Math.max(16, Math.min(240, Math.round(Number(cssWidth) || 128)));
  const key = retained.entry ? `${retained.entry.id}:${index}:${width}:${QUALITY}` : null;
  let request = key && bitmapRequests.get(key);
  if (request) { retained.release(); promote(request, priority); return subscribe(request, signal); }
  request = {key, priority, subscribers: new Set(), controller: new AbortController()};
  const queued = performance.now();
  const rendering = track(enqueue(() => paintSlideBitmap(retained, index, width, queued, request, ppi), priority, request)
    .finally(() => {
      retained.release();
      if (key && bitmapRequests.get(key) === request) bitmapRequests.delete(key);
    }));
  rendering.then(
    value => { for (const subscriber of request.subscribers) subscriber.resolve(value); },
    error => { for (const subscriber of request.subscribers) subscriber.reject(error); });
  if (key) bitmapRequests.set(key, request);
  return subscribe(request, signal);
}
window.renderPptxSlideBitmap = async function (source, slideIndex, cssWidth, ppi, options) {
  // Callers pass the card ppi here. An options object in that position is the abort signal.
  const signal = typeof ppi === "object" && ppi ? ppi.signal : options?.signal;
  return requestBitmap(source, slideIndex, cssWidth, 1, signal, readPpi(ppi));
};
async function encodeRemoteJpeg(blob, signal, stage = false) {
  check(signal);
  const bitmap = await createImageBitmap(blob);
  try {
    check(signal);
    const scale = stage ? Math.min(1, 640 / bitmap.width) : Math.min(1, THUMBNAIL_BOX.width / bitmap.width, THUMBNAIL_BOX.height / bitmap.height);
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)));
    const ctx = canvas.getContext("2d", { alpha: false });
    for (;;) {
      ctx.fillStyle = stage ? "#000" : "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: stage ? 0.86 : THUMBNAIL_QUALITY / 100 });
      check(signal);
      if (jpeg.type !== "image/jpeg") throw new Error("JPEG encoding unavailable");
      if (stage || jpeg.size <= REMOTE_THUMBNAIL_MAX_BYTES) return jpeg.arrayBuffer();
      if (canvas.width === 1 && canvas.height === 1) throw new Error("Thumbnail exceeds size limit");
      canvas.width = Math.max(1, Math.floor(canvas.width / 2));
      canvas.height = Math.max(1, Math.floor(canvas.height / 2));
    }
  } finally {
    bitmap.close();
  }
}

window.renderRemotePptxSlide = function (url, index) {
  const signal = combined(AbortSignal.timeout(20000));
  return track(window.renderPptxSlideBitmap({emsMediaUrl: url}, index, 240, PPI, {signal})
    .then(({bytes}) => encodeRemoteJpeg(new Blob([bytes], {type: MIME_TYPE}), signal)));
};

// Chromium handles image formats outside the Go decoder set in this renderer.
window.renderRemoteImage = function (url, stage = false) {
  const signal = combined(AbortSignal.timeout(20000));
  return track(fetch(url, { signal }).then(response => {
    if (!response.ok) throw new Error("Could not read thumbnail source");
    return response.blob();
  }).then(blob => encodeRemoteJpeg(blob, signal, stage)));
};

window.encodeRemotePptxCover = function (id) {
  check(shutdown.signal);
  return track(window.readPptxThumbnailCover(id).then(bytes => encodeRemoteJpeg(new Blob([bytes]), shutdown.signal)));
};
window.prefetchPptxSlideBitmaps = async function (
  source, slideCount, cssWidth = 128,
  {visibleIndices = [], cachedIndices = [], onThumbnail = () => {}, onError = () => {}, signal} = {}
) {
  if (!Number.isSafeInteger(slideCount) || slideCount < 0) throw new RangeError("Invalid slide count");
  signal = combined(signal);
  check(signal);
  let temporaryHandle;
  if (reuseDecks && typeof source !== "string") {
    const opened = await window.openThumbnailDeck(source, {signal});
    source = temporaryHandle = opened.handle;
  }
  try {
    const cached = new Set(cachedIndices);
    const visible = new Set(visibleIndices.filter(i => Number.isInteger(i) && i >= 0 && i < slideCount && !cached.has(i)));
    const order = [...visible];
    for (let i = 0; i < slideCount; i++) if (!visible.has(i) && !cached.has(i)) order.push(i);
    const results = [];
    // Bound completed images retained by slow host/IPC callbacks.
    for (let start = 0; start < order.length; start += 16) {
      check(signal);
      results.push(...await Promise.allSettled(order.slice(start,start+16).map(async index => {
      try {
        const thumbnail = await requestBitmap(source, index, cssWidth, visible.has(index) ? 1 : 0, signal);
        if (signal?.aborted) throw signal.reason ?? new DOMException("Cancelled", "AbortError");
        // Callback runs after the rendering admission slot has been released.
        await onThumbnail(index, thumbnail); return index;
      } catch (error) { if (!signal?.aborted) await onError(index, error); throw error; }
      })));
    }
    return results;
  } finally { if (temporaryHandle) window.closeThumbnailDeck(temporaryHandle); }
};
window.mountPptxSlideThumbnail = function (source, slideIndex, cssWidth, ppi, isCurrent = () => true, options) {
  // The ppi used to land in isCurrent, so a numeric ppi was called as a function.
  if (typeof ppi === "function") return track(mountRequest(source, slideIndex, cssWidth, ppi, combined(isCurrent?.signal), PPI));
  const signal = options?.signal ?? (typeof isCurrent === "object" ? isCurrent?.signal : undefined);
  const current = typeof isCurrent === "function" ? isCurrent : () => true;
  return track(mountRequest(source, slideIndex, cssWidth, current, combined(signal), readPpi(ppi)));
};
async function mountRequest(source, slideIndex, cssWidth, isCurrent, signal, ppi = PPI) {
  check(signal);
  const retainedSource = retainSource(source);
  try {
    return await enqueue(async () => {
      if (signal.aborted || !isCurrent()) return null;
      const mounted = await mountSlideThumbnail(retainedSource, slideIndex, cssWidth, signal, ppi);
      let retained = false;
      try { retained = !signal.aborted && isCurrent(); return retained ? mounted : null; }
      finally { if (!retained) mounted.dispose(); }
    }, 2, null, signal);
  } finally { retainedSource.release(); }
}

// Optional measured frame pressure from the separate audience renderer.
// Limits apply to new jobs; in-flight captures are allowed to finish.
let recoveryTimer;
let audienceFramePressure = false;
function updateConcurrency() {
  activeLimit = audienceFramePressure ? PRESSURE_LIMIT : NORMAL_LIMIT;
  pump();
  pumpRaster();
  parserPool?.pump();
}
// Call with actual audience renderer telemetry, not this thumbnail frame's FPS.
// A dropped-frame or over-budget signal reduces concurrency immediately;
// recover only after two seconds without another pressure signal.
window.reportPptxThumbnailAudiencePressure = function (overBudget) {
  if (closed) return;
  if (overBudget) {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    audienceFramePressure = true;
    updateConcurrency();
  } else if (audienceFramePressure && recoveryTimer === undefined) {
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      audienceFramePressure = false;
      updateConcurrency();
    }, 2000);
  }
};
window.getPptxThumbnailConcurrency = () => ({
  activeLimit, activeJobs,
  queuedJobs: pending.length, queuedCaptures: rasterPending.length, pendingBitmaps: bitmapRequests.size, openDeckHandles: deckHandles.size, rasterWorkersBusy: slots.filter(s => s.request).length, audienceFramePressure,
  parserWorkersEnabled: Boolean(parserPool),
});

// Dedicated renderer teardown. Do not call while intending to reuse this module.
const activeClientCleanups = new Set();
const clientCleanupsById = new Map();

window.disposePptxThumbnailWorkers = function () {
  if (closed) return;
  closed = true;
  shutdown.abort(new DOMException("Thumbnail renderer closed", "AbortError"));
  for (const cleanupClient of [...activeClientCleanups]) cleanupClient();
  for (const release of [...mountedReleases]) release();
  clearTimeout(recoveryTimer);
  parserPool?.close();
  window.clearPptxThumbnailDeckCache();
  const error = new Error("Thumbnail worker pool closed");
  for (const job of pending.splice(0)) { job.detach?.(); job.reject(error); }
  for (const job of rasterPending.splice(0)) { job.snapshot.close?.(); job.reject(error); }
  for (const slot of slots) {
    if (slot.request) {
      clearTimeout(slot.request.timer); slot.request.detach?.();
      slot.request.reject(error);
      slot.request = null;
    }
    slot.worker?.terminate();
    slot.worker = null;
  }
  URL.revokeObjectURL(workerUrl);
  viewerStyle.remove();
  window.removeEventListener("unload", onUnload);
};
function onUnload() { window.disposePptxThumbnailWorkers(); }
window.addEventListener("unload", onUnload, { once: true });
// Await on graceful shutdown; for a stuck upstream parser destroy the dedicated renderer.
window.drainPptxThumbnailWorkers = async function () {
  window.disposePptxThumbnailWorkers();
  while (outstanding.size || deckDisposals.size) {
    await Promise.allSettled([...outstanding, ...deckDisposals]);
  }
};
// Import-time thumbnail pass. No live playback viewer is created here.
// Output is streamed to the host; this module does not persist thumbnails to disk.
window.generatePptxThumbnailDeck = async function (bytes, {width = 128, signal, onMetadata = () => {}, onThumbnail = () => {}, onError = () => {}, visibleIndices = [], cachedIndices = []} = {}) {
  signal = combined(signal);
  check(signal);
  const {handle, slideCount} = await window.openThumbnailDeck(bytes, {signal});
  const entry = deckHandles.get(handle);
  try {
    check(signal);
    if (!entry) throw new Error("Deck closed");
    const deck = await entry.promise;
    check(signal);
    const metadata = {slideCount, width: deck.canvasSize?.width, height: deck.canvasSize?.height, thumbnailWidth: Math.max(16, Math.min(240, Math.round(Number(width) || 128))), picturePpi: null, quality: QUALITY};
    await onMetadata(metadata);
    check(signal);
    const results = await window.prefetchPptxSlideBitmaps(handle, slideCount, width, {signal, onThumbnail, onError, visibleIndices, cachedIndices});
    check(signal);
    return {...metadata, results};
  } finally {
    window.closeThumbnailDeck(handle);
    if (entry?.cleanup) await entry.cleanup;
  }
};

function attachThumbnailClientPort(port, clientId = "") {
  const clientHandles = new Set();
  const inFlight = new Map();
  let portClosed = false;

  function cleanupClient() {
    if (portClosed) return;
    portClosed = true;
    activeClientCleanups.delete(cleanupClient);
    if (clientId && clientCleanupsById.get(clientId) === cleanupClient) {
      clientCleanupsById.delete(clientId);
    }
    for (const ctrl of inFlight.values()) {
      ctrl.abort(new DOMException("Thumbnail client closed", "AbortError"));
    }
    inFlight.clear();
    for (const handle of clientHandles) {
      try { window.closeThumbnailDeck(handle); } catch {}
    }
    clientHandles.clear();
    try { port.close(); } catch {}
    if (clientId) window.notifyPptxThumbnailClientClosed?.(clientId);
  }

  if (closed) { cleanupClient(); return; }
  activeClientCleanups.add(cleanupClient);
  if (clientId) clientCleanupsById.set(clientId, cleanupClient);

  port.addEventListener?.("close", cleanupClient, { once: true });
  port.onmessageerror = cleanupClient;
  port.onmessage = async ({ data }) => {
    if (portClosed || !data || typeof data.type !== "string") return;
    if (data.type === "ping") {
      port.postMessage({ id: data.id, ok: true });
      return;
    }
    if (data.type === "abort") {
      const ctrl = inFlight.get(data.id);
      if (ctrl) {
        inFlight.delete(data.id);
        ctrl.abort(new DOMException("Cancelled", "AbortError"));
      }
      return;
    }
    if (data.type === "closeDeck") {
      if (clientHandles.delete(data.handle)) {
        try { window.closeThumbnailDeck(data.handle); } catch {}
      }
      return;
    }
    if (data.type === "openDeck") {
      const ctrl = new AbortController();
      inFlight.set(data.id, ctrl);
      try {
        const source = typeof data.url === "string" ? { emsMediaUrl: data.url } : data.bytes;
        const opened = await window.openThumbnailDeck(source, { signal: ctrl.signal });
        if (portClosed || ctrl.signal.aborted) {
          window.closeThumbnailDeck(opened.handle);
          return;
        }
        clientHandles.add(opened.handle);
        port.postMessage({ id: data.id, handle: opened.handle, slideCount: opened.slideCount });
      } catch (error) {
        if (!portClosed) {
          port.postMessage({
            id: data.id,
            error: String(error?.message ?? error),
            aborted: ctrl.signal.aborted || error?.name === "AbortError",
          });
        }
      } finally {
        if (inFlight.get(data.id) === ctrl) inFlight.delete(data.id);
      }
      return;
    }
    if (data.type === "render") {
      const ctrl = new AbortController();
      inFlight.set(data.id, ctrl);
      try {
        const source =
          typeof data.deckHandle === "string"
            ? data.deckHandle
            : typeof data.url === "string"
              ? { emsMediaUrl: data.url }
              : data.bytes;
        const result = await window.renderPptxSlideBitmap(
          source,
          data.slideIndex,
          data.cssWidth,
          data.ppi,
          { signal: ctrl.signal },
        );
        if (portClosed || ctrl.signal.aborted) return;
        const out = result.bytes;
        const buffer =
          out.byteOffset === 0 && out.byteLength === out.buffer.byteLength
            ? out.buffer
            : out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
        port.postMessage(
          { id: data.id, buffer, width: result.width, height: result.height },
          [buffer],
        );
      } catch (error) {
        if (!portClosed) {
          port.postMessage({
            id: data.id,
            error: String(error?.message ?? error),
            aborted: ctrl.signal.aborted || error?.name === "AbortError",
          });
        }
      } finally {
        if (inFlight.get(data.id) === ctrl) inFlight.delete(data.id);
      }
    }
  };
  port.start?.();
}

window.addEventListener("message", (event) => {
  if (event.source !== window || !event.data) return;
  if (event.data.emsPptxThumbnailClientDisconnect) {
    const fn = clientCleanupsById.get(String(event.data.clientId || ""));
    fn?.();
    return;
  }
  if (!event.data.emsPptxThumbnailClient) return;
  const port = event.ports?.[0];
  if (port) attachThumbnailClientPort(port, String(event.data.clientId || ""));
});