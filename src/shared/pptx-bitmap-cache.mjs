// Single-slide PowerPoint bitmaps. The parsed slide is released inside the
// thumbnail frame; this module only retains the PNG URL, and only while a
// caller still wants that exact slide.

const URL_CACHE_LIMIT = 80;
const pngInflight = new Map();
let framePromise = null;
let frameHandle = null;
let closed = false;
let pagehideBound = false;
let urlCache = null;

export function thumbnailPpi(cssWidth, devicePixelRatio = globalThis.devicePixelRatio || 1) {
  const width = Math.max(1, Number(cssWidth) || 240);
  const ratio = Math.min(Math.max(Number(devicePixelRatio) || 1, 1), 2);
  // Widescreen slides are 13.333 inches wide. A 320px card at 2x is about 48ppi.
  return Math.max(12, Math.min(96, Math.round(width * ratio / 13.333)));
}

function bindPagehide() {
  if (pagehideBound || typeof window === "undefined") return;
  pagehideBound = true;
  window.addEventListener("pagehide", () => {
    releasePptxBitmaps();
  });
}

function revokeUrl(url) {
  try { URL.revokeObjectURL(url); } catch {}
}

function openBitmapFrame() {
  if (framePromise) return framePromise;
  const { promise, resolve, reject } = Promise.withResolvers();
  // Store ownership BEFORE DOM insertion: a frame can fire load synchronously.
  framePromise = promise;
  const frame = document.createElement("iframe");
  frame.title = "";
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  // Keep layout available, without placing the thumbnail workspace on screen.
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:640px;height:480px;border:0;pointer-events:none";
  const cleanup = () => {
    clearTimeout(timer);
    frame.onload = frame.onerror = null;
  };
  const fail = (error) => {
    cleanup();
    try { frame.remove(); } catch {}
    if (frameHandle?.frame === frame) frameHandle = null;
    if (framePromise === promise) framePromise = null;
    reject(error);
  };
  const timer = setTimeout(() => fail(new Error("PowerPoint thumbnail frame timed out")), 15000);
  const handle = { frame, cancel: () => fail(new Error("PowerPoint thumbnails are closed")) };
  frameHandle = handle;
  frame.onload = () => {
    const render = frame.contentWindow?.renderPptxSlideBitmap;
    if (typeof render !== "function") {
      fail(new Error("PowerPoint thumbnail renderer did not load"));
      return;
    }
    cleanup();
    handle.render = render;
    handle.mount = frame.contentWindow.mountPptxSlideThumbnail;
    handle.cancel = () => { cleanup(); frame.remove(); };
    resolve(handle);
  };
  frame.onerror = () => fail(new Error("PowerPoint thumbnail frame failed"));
  // Setting src after insertion fires about:blank's load first in Electron,
  // permanently poisoning the old cached promise before the script loads.
  frame.src = "../shared/pptx-thumbnail.prod.html";
  try { document.body.appendChild(frame); } catch (error) { fail(error); }
  return promise;
}

export function mountPptxSlideThumbnail({ bytes, slideIndex = 0, cssWidth = 240, isCurrent = () => true }) {
  bindPagehide();
  if (closed) return Promise.reject(new Error("PowerPoint thumbnails are closed"));
  return openBitmapFrame().then((frame) => {
    if (closed || !isCurrent()) return null;
    if (typeof frame.mount !== "function") throw new Error("PowerPoint thumbnail renderer did not load");
    return frame.mount(bytes, slideIndex, cssWidth, thumbnailPpi(cssWidth), isCurrent);
  });
}

export function renderPptxSlidePng({ key, bytes, slideIndex = 0, cssWidth = 240 }) {
  bindPagehide();
  if (closed) return Promise.reject(new Error("PowerPoint thumbnails are closed"));
  if (!key) return Promise.reject(new TypeError("A thumbnail cache key is required"));
  let pending = pngInflight.get(key);
  if (!pending) {
    const ppi = thumbnailPpi(cssWidth);
    pending = openBitmapFrame()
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

export function createPptxBitmapCache({
  render,
  limit = URL_CACHE_LIMIT,
  createUrl = (bytes) => URL.createObjectURL(new Blob([bytes], { type: "image/png" })),
  revoke = revokeUrl,
} = {}) {
  const urls = new Map();
  const inflight = new Map();
  let cacheClosed = false;
  return {
    get size() { return urls.size; },
    async bitmap({ key, bytes, slideIndex = 0, cssWidth = 240, isCurrent = () => true }) {
      if (cacheClosed || !key) return null;
      const cached = urls.get(key);
      if (cached) {
        touchEntry(urls, key, cached, limit, revoke);
        return isCurrent() ? cached : null;
      }
      let pending = inflight.get(key);
      if (!pending) {
        pending = Promise.resolve(render({ key, bytes, slideIndex, cssWidth })).finally(() => {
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
  return productionCache().bitmap(options);
}

export function releasePptxBitmaps() {
  closed = true;
  pngInflight.clear();
  try { urlCache?.close(); } catch {}
  urlCache = null;
  const handle = frameHandle;
  frameHandle = null;
  framePromise = null;
  try { handle?.cancel?.(); } catch {}
}
