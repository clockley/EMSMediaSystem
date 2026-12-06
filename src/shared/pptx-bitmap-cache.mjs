// Single-slide PowerPoint bitmaps. The parsed slide is released inside the
// thumbnail frame; this module only retains the thumbnail URL, and only while a
// caller still wants that exact slide.

const URL_CACHE_LIMIT = 80;
const pngInflight = new Map();
// Each document owns a viewer instance and serialization queue. A mounted
// preview can hold its lease indefinitely while the bitmap frame keeps working.
const frames = new Map();
const previewDecks = new Map();
let closed = false;
let pagehideBound = false;
let urlCache = null;

export function thumbnailPpi(cssWidth, devicePixelRatio = globalThis.devicePixelRatio || 1) {
  const width = Math.max(1, Number(cssWidth) || 240);
  const ratio = Math.min(Math.max(Number(devicePixelRatio) || 1, 1), 2);
  // Widescreen slides are 13.333 inches wide. A 320px card at 2x is about 48ppi.
  return Math.max(12, Math.min(96, Math.round(width * ratio / 13.333)));
}

export function pptxBitmapKey(identity, slideIndex, cssWidth) {
  return JSON.stringify(["native-png-v1", identity, slideIndex, cssWidth, thumbnailPpi(cssWidth)]);
}

function bindPagehide() {
  if (pagehideBound || typeof window === "undefined") return;
  pagehideBound = true;
  window.addEventListener("pagehide", () => {
    releasePptxBitmaps();
  });
}

function revokeUrl(url) {
  try { if (url.startsWith("blob:")) URL.revokeObjectURL(url); } catch {}
}

function openThumbnailFrame(operation) {
  const existing = frames.get(operation);
  if (existing) return existing.promise;
  const { promise, resolve, reject } = Promise.withResolvers();
  // Store ownership BEFORE DOM insertion: a frame can fire load synchronously.
  const frame = document.createElement("iframe");
  frame.title = "";
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  // Chromium culls paint records in an offscreen iframe. Clip its composited
  // output while keeping the rendering document inside the viewport.
  frame.style.cssText = "position:fixed;left:0;top:0;clip-path:inset(50%);width:640px;height:480px;border:0;pointer-events:none";
  const cleanup = () => {
    clearTimeout(timer);
    frame.onload = frame.onerror = null;
  };
  const fail = (error) => {
    cleanup();
    try { frame.remove(); } catch {}
    if (frames.get(operation) === handle) frames.delete(operation);
    reject(error);
  };
  const timer = setTimeout(() => fail(new Error("PowerPoint thumbnail frame timed out")), 15000);
  const handle = { promise, cancel: () => fail(new Error("PowerPoint thumbnails are closed")) };
  frames.set(operation, handle);
  frame.onload = () => {
    const render = frame.contentWindow?.[operation];
    if (typeof render !== "function") {
      fail(new Error("PowerPoint thumbnail renderer did not load"));
      return;
    }
    cleanup();
    // Destroying the iframe also destroys its paint timers and mount leases.
    // Settle parent-realm callers even if their frame promise can no longer run.
    const active = new Set();
    function track(operation) {
      return (...args) => new Promise((resolve, reject) => {
        active.add(reject);
        Promise.resolve().then(() => {
          if (closed) throw new Error("PowerPoint thumbnails are closed");
          return operation(...args);
        }).then(resolve, reject)
          .finally(() => active.delete(reject));
      });
    }
    handle.render = track(render);
    if (operation === "renderPptxSlideBitmap") {
      handle.openDeck = track(frame.contentWindow.openThumbnailDeck);
      handle.closeDeck = id => frame.contentWindow?.closeThumbnailDeck(id);
    }
    handle.cancel = () => {
      for (const reject of active) reject(new Error("PowerPoint thumbnails are closed"));
      active.clear();
      frame.remove();
    };
    resolve(handle);
  };
  frame.onerror = () => fail(new Error("PowerPoint thumbnail frame failed"));
  // Setting src after insertion fires about:blank's load first in Electron,
  // permanently poisoning the old cached promise before the script loads.
  frame.src = "../shared/pptx-thumbnail.prod.html";
  try { document.body.appendChild(frame); } catch (error) { fail(error); }
  return promise;
}

// Each caller can leave during cold startup while other callers keep using the frame.
async function waitForBitmapFrame(signal) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, {once: true});
  try {
    return await Promise.race([openThumbnailFrame("renderPptxSlideBitmap"), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function openPptxBitmapDeck(bytes, signal) {
  bindPagehide();
  if (closed) throw new Error("PowerPoint thumbnails are closed");
  const frame = await waitForBitmapFrame(signal);
  signal.throwIfAborted();
  const {handle} = await frame.openDeck(bytes, {signal});
  if (closed || signal.aborted) {
    frame.closeDeck(handle);
    if (closed) throw new Error("PowerPoint thumbnails are closed");
    signal.throwIfAborted();
  }
  const render = ({slideIndex = 0, cssWidth = 240, signal: reader}) => {
    const lifetime = reader ? AbortSignal.any([signal, reader]) : signal;
    return frame.render(handle, slideIndex, cssWidth, thumbnailPpi(cssWidth), {signal: lifetime});
  };
  const cache = createPptxBitmapCache({render});
  const close = () => {
    signal.removeEventListener("abort", close);
    previewDecks.delete(handle);
    cache.close();
    frame.closeDeck(handle);
  };
  previewDecks.set(handle, {cache, render, close});
  signal.addEventListener("abort", close, {once: true});
  return handle;
}

export function mountPptxSlideThumbnail({ bytes, slideIndex = 0, cssWidth = 240, isCurrent = () => true }) {
  bindPagehide();
  if (closed) return Promise.reject(new Error("PowerPoint thumbnails are closed"));
  return openThumbnailFrame("mountPptxSlideThumbnail").then((frame) => {
    if (closed || !isCurrent()) return null;
    return frame.render(bytes, slideIndex, cssWidth, thumbnailPpi(cssWidth), isCurrent);
  });
}

export function renderPptxSlidePng({ key, bytes, deckHandle, signal, slideIndex = 0, cssWidth = 240 }) {
  bindPagehide();
  if (closed) return Promise.reject(new Error("PowerPoint thumbnails are closed"));
  if (!key) return Promise.reject(new TypeError("A thumbnail cache key is required"));
  if (deckHandle) {
    const deck = previewDecks.get(deckHandle);
    if (!deck) return Promise.reject(new Error("Thumbnail deck closed"));
    return deck.render({slideIndex, cssWidth, signal});
  }
  // A cancellable poster owns its subscriber in the frame. Sharing this outer
  // promise would let a removed card cancel its replacement.
  if (signal) return waitForBitmapFrame(signal).then(frame => {
    signal.throwIfAborted();
    return frame.render(bytes, slideIndex, cssWidth, thumbnailPpi(cssWidth), {signal});
  });
  key = pptxBitmapKey(key, slideIndex, cssWidth);
  let pending = pngInflight.get(key);
  if (!pending) {
    const ppi = thumbnailPpi(cssWidth);
    pending = openThumbnailFrame("renderPptxSlideBitmap")
      .then((frame) => {
        if (closed) throw new Error("PowerPoint thumbnails are closed");
        return frame.render(bytes, slideIndex, cssWidth, ppi);
      })
      .finally(() => {
        if (pngInflight.get(key) === pending) pngInflight.delete(key);
      });
    pngInflight.set(key, pending);
  }
  return pending;
}

function touchEntry(store, key, entry, limit, revoke) {
  if (store.has(key)) store.delete(key);
  store.set(key, entry);
  while (limit > 0 && store.size > limit) {
    const oldest = store.keys().next().value;
    const evicted = store.get(oldest);
    store.delete(oldest);
    if (evicted?.url) revoke(evicted.url);
  }
}

export function thumbnailDataUrl(bytes) {
  return "data:image/webp;base64," + bytes.toBase64();
}

export function createPptxBitmapCache({
  render,
  limit = URL_CACHE_LIMIT,
  createUrl = thumbnailDataUrl,
  revoke = revokeUrl,
} = {}) {
  const urls = new Map();
  const inflight = new Map();
  let cacheClosed = false;
  return {
    get size() { return urls.size; },
    async bitmap({ key: identity, bytes, deckHandle, slideIndex = 0, cssWidth = 240, isCurrent = () => true }) {
      if (cacheClosed || !identity || !isCurrent()) return null;
      const key = pptxBitmapKey(identity, slideIndex, cssWidth);
      const cached = urls.get(key);
      if (cached) {
        touchEntry(urls, key, cached, limit, revoke);
        return isCurrent() ? cached : null;
      }
      let pending = inflight.get(key);
      if (!pending) {
        pending = Promise.resolve(render({ key: identity, bytes, deckHandle, slideIndex, cssWidth })).finally(() => {
          if (inflight.get(key) === pending) inflight.delete(key);
        });
        inflight.set(key, pending);
      }
      let png;
      try {
        png = await pending;
      } catch (error) {
        if (cacheClosed || !isCurrent()) return null;
        throw error;
      }
      if (cacheClosed || !png?.bytes) return null;
      let entry = urls.get(key);
      if (!entry) {
        // A superseded caller must not publish a URL that nobody stored.
        if (!isCurrent()) return null;
        const url = createUrl(png.bytes);
        if (cacheClosed || !isCurrent()) {
          revoke(url);
          return null;
        }
        entry = { url, width: Number(png.width) || 0, height: Number(png.height) || 0 };
        touchEntry(urls, key, entry, limit, revoke);
      }
      return isCurrent() ? entry : null;
    },
    close() {
      cacheClosed = true;
      for (const entry of urls.values()) revoke(entry.url);
      urls.clear();
    },
  };
}

function productionCache() {
  urlCache ||= createPptxBitmapCache({ render: renderPptxSlidePng });
  return urlCache;
}

export function pptxSlideBitmap(options) {
  if (options.deckHandle) {
    return previewDecks.get(options.deckHandle)?.cache.bitmap(options) ?? Promise.resolve(null);
  }
  return productionCache().bitmap(options);
}

export function releasePptxBitmaps() {
  closed = true;
  for (const deck of previewDecks.values()) deck.close();
  pngInflight.clear();
  try { urlCache?.close(); } catch {}
  urlCache = null;
  for (const handle of frames.values()) {
    try { handle.cancel(); } catch {}
  }
  frames.clear();
}
