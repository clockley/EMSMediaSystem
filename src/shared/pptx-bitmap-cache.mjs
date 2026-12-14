// Single-slide PowerPoint bitmaps. The parsed slide is released inside the
// thumbnail frame; this module only retains the thumbnail URL, and only while a
// caller still wants that exact slide.

import { isDeferredPowerPointUrlSource, nativePowerPointRangeDescriptor } from "./pptx-range-reader.mjs";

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

let remotePortSeq = 0;

function getRemoteServiceConnector() {
  if (typeof window === "undefined") return null;
  const connect =
    window.electron?.connectPptxThumbnailService ??
    window.stageOutput?.connectPptxThumbnailService ??
    null;
  return typeof connect === "function" ? connect : null;
}

function canSerializeSourceForRemote(source) {
  if (typeof source === "string") return true;
  if (isDeferredPowerPointUrlSource(source)) return true;
  if (nativePowerPointRangeDescriptor(source)) return true;
  if (typeof source?.read === "function") return false;
  return source instanceof ArrayBuffer || ArrayBuffer.isView(source);
}

function serializeSourceForRemote(source) {
  if (typeof source === "string") return { deckHandle: source };
  if (isDeferredPowerPointUrlSource(source)) return { url: source.emsMediaUrl };
  const native = nativePowerPointRangeDescriptor(source);
  if (native) return { url: native.url };
  if (ArrayBuffer.isView(source)) {
    return { bytes: new Uint8Array(source.buffer, source.byteOffset, source.byteLength) };
  }
  if (source instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(source) };
  }
  throw new TypeError("Presentation bytes are required");
}

function openRemoteThumbnailService(connect) {
  const existing = frames.get("remoteBitmap");
  if (existing) return existing.promise;
  const { promise, resolve, reject } = Promise.withResolvers();
  const requestId = `pptx-thumb-port-${++remotePortSeq}`;
  let port = null;
  const disconnected = new AbortController();
  let nextRpcId = 0;
  const pendingRpc = new Map();

  const detachWindowListener = () => {
    window.removeEventListener("message", onWindowMessage);
  };
  const failStartup = (error) => {
    clearTimeout(timer);
    detachWindowListener();
    if (frames.get("remoteBitmap") === handle) frames.delete("remoteBitmap");
    try { port?.close(); } catch {}
    reject(error);
  };
  const timer = setTimeout(
    () => failStartup(new Error("PowerPoint thumbnail service timed out")),
    15000,
  );
  const handle = {
    promise,
    disconnected: disconnected.signal,
    cancel: () => failStartup(new Error("PowerPoint thumbnails are closed")),
  };
  frames.set("remoteBitmap", handle);

  function closePort(reason = new Error("PowerPoint thumbnails are closed")) {
    if (frames.get("remoteBitmap") === handle) frames.delete("remoteBitmap");
    disconnected.abort(reason);
    for (const entry of pendingRpc.values()) {
      entry.detach?.();
      entry.reject(reason);
    }
    pendingRpc.clear();
    try { port?.close(); } catch {}
    port = null;
  }

  function rpcCall(payload, signal) {
    if (closed) return Promise.reject(new Error("PowerPoint thumbnails are closed"));
    if (!port) return Promise.reject(new Error("PowerPoint thumbnail service disconnected"));
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    }
    const id = ++nextRpcId;
    return new Promise((res, rej) => {
      const onAbort = () => {
        if (!pendingRpc.delete(id)) return;
        try { port?.postMessage({ type: "abort", id }); } catch {}
        rej(signal.reason ?? new DOMException("Cancelled", "AbortError"));
      };
      const detach = () => signal?.removeEventListener("abort", onAbort);
      pendingRpc.set(id, { resolve: res, reject: rej, detach });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        port.postMessage({ ...payload, id });
      } catch (error) {
        pendingRpc.delete(id);
        detach();
        rej(error);
      }
    });
  }

  function onWindowMessage(event) {
    if (event.source !== window || !event.data) return;
    if (event.data.emsPptxThumbnailPortError === requestId) {
      failStartup(new Error(event.data.message || "PowerPoint thumbnail service failed"));
      return;
    }
    if (event.data.emsPptxThumbnailPort !== requestId) return;
    const receivedPort = event.ports?.[0];
    if (!receivedPort) {
      failStartup(new Error("PowerPoint thumbnail service did not return a port"));
      return;
    }
    clearTimeout(timer);
    detachWindowListener();
    if (closed) {
      try { receivedPort.close(); } catch {}
      failStartup(new Error("PowerPoint thumbnails are closed"));
      return;
    }
    port = receivedPort;
    port.onmessage = ({ data }) => {
      const entry = pendingRpc.get(data?.id);
      if (!entry) {
        // The caller can abort after the renderer posts a successful open.
        if (typeof data?.handle === "string") handle.closeDeck(data.handle);
        return;
      }
      pendingRpc.delete(data.id);
      entry.detach?.();
      if (data.error) {
        entry.reject(
          data.aborted
            ? new DOMException(data.error, "AbortError")
            : new Error(data.error),
        );
        return;
      }
      entry.resolve(data);
    };
    port.onmessageerror = () => closePort(new Error("PowerPoint thumbnail service message failed"));
    port.addEventListener?.("close", () => closePort(new Error("PowerPoint thumbnail service closed")), { once: true });
    port.start?.();

    handle.openDeck = async (bytes, { signal } = {}) => {
      const reply = await rpcCall({ type: "openDeck", ...serializeSourceForRemote(bytes) }, signal);
      return { handle: reply.handle, slideCount: reply.slideCount };
    };
    handle.closeDeck = (deckHandle) => {
      try { port?.postMessage({ type: "closeDeck", handle: deckHandle }); } catch {}
    };
    handle.render = async (source, slideIndex, cssWidth, ppi, options) => {
      const signal = typeof ppi === "object" && ppi ? ppi.signal : options?.signal;
      const numericPpi = typeof ppi === "number" ? ppi : undefined;
      const reply = await rpcCall(
        {
          type: "render",
          ...serializeSourceForRemote(source),
          slideIndex,
          cssWidth,
          ppi: numericPpi,
        },
        signal,
      );
      return {
        bytes: new Uint8Array(reply.buffer),
        width: reply.width,
        height: reply.height,
      };
    };
    handle.cancel = () => closePort(new Error("PowerPoint thumbnails are closed"));
    resolve(handle);
  }

  window.addEventListener("message", onWindowMessage);
  try {
    connect(requestId);
  } catch (error) {
    failStartup(error);
  }
  return promise;
}

function openBitmapBackend(source) {
  const connect = getRemoteServiceConnector();
  if (connect && canSerializeSourceForRemote(source)) {
    return openRemoteThumbnailService(connect);
  }
  return openThumbnailFrame("renderPptxSlideBitmap");
}

// Each caller can leave during cold startup while other callers keep using the frame.
async function waitForBitmapFrame(signal, source) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, {once: true});
  try {
    return await Promise.race([openBitmapBackend(source), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function openPptxBitmapDeck(bytes, signal) {
  bindPagehide();
  if (closed) throw new Error("PowerPoint thumbnails are closed");
  const frame = await waitForBitmapFrame(signal, bytes);
  signal.throwIfAborted();
  if (frame.disconnected) signal = AbortSignal.any([signal, frame.disconnected]);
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
  if (signal) return waitForBitmapFrame(signal, bytes).then(frame => {
    signal.throwIfAborted();
    return frame.render(bytes, slideIndex, cssWidth, thumbnailPpi(cssWidth), {signal});
  });
  key = pptxBitmapKey(key, slideIndex, cssWidth);
  let pending = pngInflight.get(key);
  if (!pending) {
    const ppi = thumbnailPpi(cssWidth);
    pending = openBitmapBackend(bytes)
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
  if (typeof Blob === "function" && typeof URL?.createObjectURL === "function") {
    return URL.createObjectURL(new Blob([bytes], { type: "image/webp" }));
  }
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
