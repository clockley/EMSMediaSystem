import {
  disposePptxRenderStage,
  getViewerCss,
  loadSlideThumbnail,
  loadPresentation,
  renderSlideThumbnail,
} from "pptx-vanilla-viewer";

const WORKER_COUNT = 4;
// Throttle only on measured audience frame pressure, not playback state.
const NORMAL_LIMIT = WORKER_COUNT;
const PRESSURE_LIMIT = 1;
const MAX_PARSER_WORKERS = 4;
let activeLimit = NORMAL_LIMIT;
let parserPool = null;
const PAINT_TIMEOUT_MS = 5000;
const RESOURCE_TIMEOUT_MS = 15000;
const WORKER_TIMEOUT_MS = 30000;
const PPI = 12;
const MIME_TYPE = "image/webp";
const QUALITY = 0.75;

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

function createWorker(slot) {
  const worker = new Worker(workerUrl, { name: `ems-pptx-raster-${slot.index}` });
  slot.worker = worker;
  worker.onmessage = ({ data }) => {
    if (slot.worker !== worker || slot.request?.id !== data.id) return;
    const request = slot.request;
    slot.request = null;
    clearTimeout(request.timer);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data);
  };
  const fail = error => {
    if (slot.worker !== worker) return;
    const request = slot.request;
    slot.request = null;
    worker.terminate();
    slot.worker = null;
    if (request) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  };
  worker.onerror = event => fail(new Error(event.message || "Thumbnail worker failed"));
  worker.onmessageerror = () => fail(new Error("Thumbnail worker message could not be decoded"));
  return worker;
}

function rasterize(slot, canvas, snapshot, width, height) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    if (closed) { snapshot.close?.(); reject(new Error("Thumbnail worker pool closed")); return; }
    let worker;
    try {
      worker = slot.worker || createWorker(slot);
      const timer = setTimeout(() => {
        if (slot.request?.id !== id) return;
        slot.request = null;
        worker.terminate();
        slot.worker = null;
        reject(new Error("Thumbnail worker timed out"));
      }, WORKER_TIMEOUT_MS);
      slot.request = { id, resolve, reject, timer };
      worker.postMessage({ id, canvas, snapshot, width, height,
        mimeType: MIME_TYPE, quality: QUALITY }, [canvas, snapshot]);
    } catch (error) {
      clearTimeout(slot.request?.timer);
      slot.request = null;
      snapshot.close?.();
      reject(error);
    }
  });
}

function pump() {
  if (closed) return;
  let active = slots.filter(slot => slot.busy).length;
  for (const slot of slots) {
    if (active >= activeLimit) break;
    if (slot.busy || !pending.length) continue;
    active++;
    const job = pending.shift();
    slot.busy = true;
    Promise.resolve().then(() => job.task(slot)).then(job.resolve, job.reject)
      .finally(() => { slot.busy = false; pump(); });
  }
}

function enqueue(task, priority = 0) {
  if (closed) return Promise.reject(new Error("Thumbnail worker pool closed"));
  return new Promise((resolve, reject) => {
    const job = { task, resolve, reject, priority };
    const position = pending.findIndex(item => item.priority < priority);
    if (position < 0) pending.push(job);
    else pending.splice(position, 0, job);
    pump();
  });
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
viewerStyle.textContent = getViewerCss();
document.head.appendChild(viewerStyle);

async function waitForResources(root) {
  root.getBoundingClientRect();
  const pending = [document.fonts.ready];
  for (const image of root.querySelectorAll("img")) pending.push(image.decode().catch(() => {}));
  let timer;
  try {
    await Promise.race([
      Promise.all(pending),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("PowerPoint thumbnail resources timed out")), RESOURCE_TIMEOUT_MS);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function captureOnPaint(canvas, drawable) {
  return new Promise((resolve, reject) => {
    let settled = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      canvas.removeEventListener("paint", paint);
      if (error) reject(error); else resolve(result);
    }
    function paint() {
      const paintStarted = performance.now();
      try {
        const snapshot = canvas.captureElementImage(drawable);
        finish(null, { snapshot, paintStarted });
      } catch (error) { finish(error); }
    }
    const timer = setTimeout(() => finish(new Error("PowerPoint thumbnail paint timed out")), PAINT_TIMEOUT_MS);
    canvas.addEventListener("paint", paint);
    try { canvas.requestPaint(); } catch (error) { finish(error); }
  });
}

function slideThumbnailOptions(loaded, width) {
  const theme = loaded.theme || {};
  return {
    document, slide: loaded.slide, templateElements: loaded.templateElements,
    canvasSize: loaded.canvasSize, mediaDataUrls: loaded.mediaDataUrls,
    previewWidth: width, headerFooter: loaded.headerFooter,
    customProperties: loaded.customProperties, firstSlideNumber: loaded.firstSlideNumber,
    colorScheme: loaded.colorScheme ?? theme.colorScheme,
    fontScheme: loaded.fontScheme ?? theme.fontScheme,
    formatScheme: loaded.formatScheme ?? theme.formatScheme, tableStyleMap: loaded.tableStyleMap,
    slides: loaded.slides,
    linkedContent: false,
  };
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
  }
}

// Call once before submitting jobs. Module URL must be a bundled/served module,
// not a bare npm specifier. hydrate must preserve all original thumbnail fields.
window.configurePptxParserWorkers = function (adapterUrl, hydrate) {
  if (closed || parserPool || reuseDecks || slots.some(s => s.busy) || pending.length)
    throw new Error("Configure parser workers before starting thumbnail jobs");
  if (typeof hydrate !== "function") throw new TypeError("Thumbnail hydration function required");
  parserPool = new ParserPool(new URL(adapterUrl, document.baseURI).href, hydrate);
};

// Reusable full-deck loading is opt-in because upstream loadPresentation does
// not document the 12 PPI picture-resampling option of loadSlideThumbnail.
// The output dimensions and WebP quality remain identical in both modes.
const MAX_CACHED_DECKS = 2;
const DECK_IDLE_MS = 60_000;
const decks = new Set();
let reuseDecks = true;
let deckLoads = 0, deckHits = 0;

function equalBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  // Compare bytes, not filenames or mutable buffer identities. Use 32-bit
  // views for the common aligned case; handle sliced input and tails safely.
  let i = 0;
  if ((a.byteOffset % 4) === 0 && (b.byteOffset % 4) === 0) {
    const n = Math.floor(a.byteLength / 4);
    const x = new Uint32Array(a.buffer, a.byteOffset, n);
    const y = new Uint32Array(b.buffer, b.byteOffset, n);
    for (let j = 0; j < n; j++) if (x[j] !== y[j]) return false;
    i = n * 4;
  }
  for (; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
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

function retireDeck(entry) {
  entry.retired = true;
  clearTimeout(entry.timer);
  decks.delete(entry);
  if (entry.refs || entry.disposing) return;
  entry.disposing = true;
  entry.promise.then(disposeDeck).catch(error => console.warn("[PPTX] Deck cleanup", error));
}

function trimDecks() {
  const idle = [...decks].filter(e => e.refs === 0).sort((a,b) => a.lastUsed - b.lastUsed);
  while (decks.size > MAX_CACHED_DECKS && idle.length) retireDeck(idle.shift());
}

function releaseDeck(entry) {
  entry.refs--;
  if (entry.refs !== 0) return;
  entry.lastUsed = performance.now();
  if (entry.retired || closed) { retireDeck(entry); return; }
  entry.timer = setTimeout(() => retireDeck(entry), DECK_IDLE_MS);
  trimDecks();
}

async function acquireDeck(local, slideIndex) {
  if (closed) throw new Error("Thumbnail worker pool closed");
  let entry = [...decks].find(e => equalBytes(e.bytes, local));
  if (entry) {
    deckHits++;
    clearTimeout(entry.timer);
  } else {
    // Snapshot once on a miss so caller mutations cannot poison the cache.
    const bytes = local.slice();
    entry = { bytes, refs: 0, lastUsed: performance.now(), retired: false, disposing: false };
    // Insert the pending promise synchronously: simultaneous slides share it.
    entry.promise = Promise.resolve().then(() => {
      deckLoads++;
      return loadPresentation(bytes, { allowExternalImages: false, allowExternalContent: false, googleFonts: false });
    });
    decks.add(entry);
    entry.promise.catch(() => retireDeck(entry));
  }
  entry.refs++;
  trimDecks();
  try {
    const deck = await entry.promise;
    if (closed) throw new Error("Thumbnail worker pool closed");
    const slide = deck.slides?.[slideIndex];
    if (!slide) throw new RangeError(`Slide ${slideIndex} does not exist`);
    let released = false;
    return {
      slide, slides: deck.slides, canvasSize: deck.canvasSize,
      mediaDataUrls: deck.mediaDataUrls, headerFooter: deck.headerFooter,
      customProperties: deck.customProperties, firstSlideNumber: deck.firstSlideNumber,
      theme: deck.theme, colorScheme: deck.colorScheme, fontScheme: deck.fontScheme,
      formatScheme: deck.formatScheme, tableStyleMap: deck.tableStyleMap,
      // loadPresentation includes layout/master elements in its slides.
      dispose() { if (!released) { released = true; releaseDeck(entry); } },
    };
  } catch (error) {
    releaseDeck(entry);
    throw error;
  }
}

// Enable before issuing thumbnail requests. The original loader remains the
// default until fidelity, embedded fonts and cleanup are verified in Electron.
window.setPptxThumbnailDeckReuse = function (enabled = true) {
  if (closed || slots.some(s => s.busy) || pending.length)
    throw new Error("Change deck reuse mode before starting thumbnail jobs");
  if (enabled && parserPool) throw new Error("Deck reuse and parser adapter are mutually exclusive");
  reuseDecks = Boolean(enabled);
  if (!reuseDecks) for (const entry of [...decks]) retireDeck(entry);
};
window.clearPptxThumbnailDeckCache = function () {
  for (const entry of [...decks]) retireDeck(entry);
};
window.getPptxThumbnailDeckCacheStats = () => ({
  enabled: reuseDecks, loads: deckLoads, hits: deckHits,
  cachedDecks: decks.size, activeLeases: [...decks].reduce((n,e) => n + e.refs, 0),
});

async function loadThumbnail(bytes, slideIndex) {
  const options = {
    slideIndex: Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0,
    ppi: PPI, allowExternalImages: false,
  };
  const local = bytesInThisRealm(bytes);
  const pool = parserPool;
  if (reuseDecks) return acquireDeck(local, options.slideIndex);
  if (!pool) return loadSlideThumbnail(local, options);
  const prepared = await pool.submit(local, options);
  if (closed) throw new Error("Thumbnail worker pool closed");
  return pool.hydrate(prepared, options);
}

async function paintSlideBitmap(bytes, slideIndex, cssWidth, queued, slot) {
  const started = performance.now();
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
    loaded = await loadThumbnail(bytes, slideIndex);
    const loadedAt = performance.now();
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
    box = renderSlideThumbnail(slideThumbnailOptions(loaded, width));
    drawable.appendChild(box);
    canvas.appendChild(drawable);
    // No main-thread getContext(): transfer must precede context creation.
    const offscreen = canvas.transferControlToOffscreen();
    document.body.appendChild(canvas);
    const mounted = performance.now();
    await waitForResources(drawable);
    const rect = box.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) throw new Error("Slide thumbnail has no layout");
    const ready = performance.now();
    const { snapshot, paintStarted } = await captureOnPaint(canvas, drawable);
    const captured = performance.now();
    // Keep the source DOM/resources alive until the worker finishes.
    const result = await rasterize(slot, offscreen, snapshot, width, height);
    const encoded = performance.now();
    const output = new Uint8Array(result.buffer);
    const name = "ems.pptx.thumbnail";
    performance.clearMeasures(name);
    performance.measure(name, { start: queued, end: encoded, detail: {
      slideIndex, width, height, ppi: PPI, outputBytes: output.byteLength,
      worker: slot.index, activeLimit, deckReuse: reuseDecks, parserWorkersEnabled: Boolean(parserPool), queueMs: started - queued, loadMs: loadedAt - started,
      mountMs: mounted - loadedAt, resourcesMs: ready - mounted,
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

async function mountSlideThumbnail(bytes, slideIndex, cssWidth) {
  const width = Math.max(16, Math.min(640, Math.round(Number(cssWidth) || 240)));
  const loaded = await loadThumbnail(bytes, slideIndex);
  let host, box, released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { if (box) disposePptxRenderStage(box); } catch (error) { console.warn(error); }
    box?.remove();
    host?.remove();
    try { Promise.resolve(loaded.dispose()).catch(console.warn); } catch (error) { console.warn(error); }
    box = host = null;
  };
  try {
    host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.classList.add("pptxv");
    host.style.cssText = `position:fixed;left:0;top:0;width:${width}px;overflow:hidden;pointer-events:none`;
    document.body.appendChild(host);
    box = renderSlideThumbnail(slideThumbnailOptions(loaded, width));
    host.appendChild(box);
    await waitForResources(host);
    return { element: box, width: loaded.canvasSize?.width || width,
      height: loaded.canvasSize?.height || Math.round(width * 9 / 16),
      css: viewerStyle.textContent, dispose: release };
  } catch (error) { release(); throw error; }
}

window.renderPptxSlideBitmap = function (bytes, slideIndex, cssWidth) {
  const queued = performance.now();
  return enqueue(slot => paintSlideBitmap(bytes, slideIndex, cssWidth, queued, slot), 1);
};

// Submit the full deck when it opens, not when a slide enters the viewport.
// Call onThumbnail for each completed bitmap; retain it in the caller's cache.
// Visible slide indices are queued first. The caller owns cache invalidation.
window.prefetchPptxSlideBitmaps = function (
  bytes, slideCount, cssWidth = 128,
  { visibleIndices = [], onThumbnail = () => {}, onError = () => {}, signal } = {}
) {
  if (!Number.isSafeInteger(slideCount) || slideCount < 0)
    throw new RangeError("Invalid slide count");
  if (closed) return Promise.reject(new Error("Thumbnail worker pool closed"));
  const visible = new Set(visibleIndices.filter(i => Number.isInteger(i) && i >= 0 && i < slideCount));
  const order = [...visible];
  for (let i = 0; i < slideCount; i++) if (!visible.has(i)) order.push(i);
  const abortError = () => signal?.reason ?? new DOMException("Thumbnail prefetch cancelled", "AbortError");
  return Promise.allSettled(order.map(slideIndex => {
    const queued = performance.now();
    return enqueue(async slot => {
      if (signal?.aborted) throw abortError();
      const thumbnail = await paintSlideBitmap(bytes, slideIndex, cssWidth, queued, slot);
      if (signal?.aborted) throw abortError();
      await onThumbnail(slideIndex, thumbnail);
      // Avoid retaining every bitmap in the batch completion result.
      return slideIndex;
    }, visible.has(slideIndex) ? 1 : 0).catch(async error => {
      if (!signal?.aborted) await onError(slideIndex, error);
      throw error;
    });
  }));
};

window.mountPptxSlideThumbnail = function (bytes, slideIndex, cssWidth, isCurrent = () => true) {
  return enqueue(async () => {
    if (!isCurrent()) return null;
    const mounted = await mountSlideThumbnail(bytes, slideIndex, cssWidth);
    let retained = false;
    try { retained = isCurrent(); return retained ? mounted : null; }
    finally { if (!retained) mounted.dispose(); }
  }, 2);
};

// Optional measured frame pressure from the separate audience renderer.
// Limits apply to new jobs; in-flight captures are allowed to finish.
let recoveryTimer;
let audienceFramePressure = false;
function updateConcurrency() {
  activeLimit = audienceFramePressure ? PRESSURE_LIMIT : NORMAL_LIMIT;
  pump();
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
  activeLimit, activeJobs: slots.filter(s => s.busy).length,
  queuedJobs: pending.length, rasterWorkersBusy: slots.filter(s => s.request).length, audienceFramePressure,
  parserWorkersEnabled: Boolean(parserPool),
});

// Dedicated renderer teardown. Do not call while intending to reuse this module.
window.disposePptxThumbnailWorkers = function () {
  if (closed) return;
  closed = true;
  clearTimeout(recoveryTimer);
  parserPool?.close();
  window.clearPptxThumbnailDeckCache();
  const error = new Error("Thumbnail worker pool closed");
  for (const job of pending.splice(0)) job.reject(error);
  for (const slot of slots) {
    if (slot.request) {
      clearTimeout(slot.request.timer);
      slot.request.reject(error);
      slot.request = null;
    }
    slot.worker?.terminate();
    slot.worker = null;
  }
  URL.revokeObjectURL(workerUrl);
};
window.addEventListener("unload", window.disposePptxThumbnailWorkers, { once: true });