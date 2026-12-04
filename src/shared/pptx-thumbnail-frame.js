import {
  disposePptxRenderStage,
  getViewerCss,
  loadSlideThumbnail,
  renderSlideThumbnail,
} from "pptx-vanilla-viewer";

// One slide at a time. Picture resampling inside loadSlideThumbnail is already
// serialized, and a second slide's DOM must not overlap the first one's dispose.
let thumbnailChain = Promise.resolve();
// Failure deadline for a missing paint event. Successful captures never wait on this timer.
const PAINT_TIMEOUT_MS = 5000;

function bytesInThisRealm(bytes) {
  // Typed arrays from the parent frame fail instanceof here. Construct a
  // local view over the same presentation, preserving slices without copying.
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (Object.prototype.toString.call(bytes) === "[object ArrayBuffer]") return new Uint8Array(bytes);
  throw new TypeError("Presentation bytes are required");
}

const viewerStyle = document.createElement("style");
viewerStyle.textContent = getViewerCss();
document.head.appendChild(viewerStyle);

async function waitForResources(root) {
  root.getBoundingClientRect(); // Discover fonts used by the mounted subtree.
  const pending = [document.fonts.ready];
  for (const image of root.querySelectorAll("img")) pending.push(image.decode().catch(() => {}));
  await Promise.all(pending);
}

function drawOnPaint(canvas, drawable, ctx) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let paintStarted;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      canvas.removeEventListener("paint", paint);
      if (error) reject(error);
      else resolve(paintStarted);
    }
    function paint() {
      paintStarted = performance.now();
      try {
        ctx.resetTransform();
        ctx.imageSmoothingQuality = "low";
        ctx.imageSmoothingEnabled = false;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawElementImage(drawable, 0, 0, canvas.width, canvas.height);
        finish();
      } catch (error) { finish(error); }
    }
    const timer = setTimeout(() => finish(new Error("PowerPoint thumbnail paint timed out")), PAINT_TIMEOUT_MS);
    canvas.addEventListener("paint", paint);
    try { canvas.requestPaint(); } catch (error) { finish(error); }
  });
}

async function paintSlideBitmap(bytes, slideIndex, cssWidth, queued) {
  const started = performance.now();
  const canvas = document.createElement("canvas");
  canvas.setAttribute("content", "drawable");
  const ctx = canvas.getContext("2d", { alpha: false });
  if (typeof ctx?.drawElementImage !== "function" || typeof canvas.requestPaint !== "function") {
    throw new Error("PowerPoint thumbnails require Electron with native HTML-in-canvas support");
  }
  const width = Math.max(16, Math.min(240, Math.round(Number(cssWidth) || 128)));
  const loaded = await loadSlideThumbnail(bytesInThisRealm(bytes), {
    slideIndex: Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0,
    ppi: 12,
    allowExternalImages: false,
  });
  const loadedAt = performance.now();
  let box;
  try {
    const slideWidth = loaded.canvasSize?.width || width;
    const slideHeight = loaded.canvasSize?.height || Math.round(width * 9 / 16);
    const height = Math.max(1, Math.round(width * slideHeight / slideWidth));
    if (!Number.isFinite(height) || height > 4096) throw new Error("Invalid thumbnail dimensions");
    canvas.width = width;
    canvas.height = height;
    canvas.style.display = "block";
    const drawable = document.createElement("div");
    drawable.setAttribute("drawable", "");
    drawable.style.cssText = `position:relative;width:${width}px;height:${height}px;overflow:hidden;background:white`;
    box = renderSlideThumbnail(slideThumbnailOptions(loaded, width));
    drawable.appendChild(box);
    canvas.appendChild(drawable);
    document.body.appendChild(canvas);
    const mounted = performance.now();
    await waitForResources(drawable);
    const rect = box.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) throw new Error("Slide thumbnail has no layout");
    const ready = performance.now();
    const paintStarted = await drawOnPaint(canvas, drawable, ctx);
    const drawn = performance.now();
    const png = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", .65));
    if (png?.type !== "image/jpeg") throw new Error("Could not encode PNG thumbnail");
    const output = new Uint8Array(await png.arrayBuffer());
    const encoded = performance.now();
    // Keep the latest sample available in DevTools. PerformanceObserver can
    // collect every sample without retaining a growing timeline in this frame.
    const name = "ems.pptx.thumbnail";
    performance.clearMeasures(name);
    performance.measure(name, {
      start: queued, end: encoded,
      detail: {
        slideIndex, width, height, ppi: 12, outputBytes: output.byteLength,
        queueMs: started - queued, loadMs: loadedAt - started, mountMs: mounted - loadedAt,
        resourcesMs: ready - mounted, paintWaitMs: paintStarted - ready,
        drawMs: drawn - paintStarted, encodeMs: encoded - drawn,
      },
    });
    return { bytes: output, width: slideWidth, height: slideHeight };
  } finally {
    try { if (box) disposePptxRenderStage(box); } catch {}
    try { loaded.dispose(); } catch {}
    canvas.remove();
    canvas.width = canvas.height = 0;
  }
}

function slideThumbnailOptions(loaded, width) {
  const theme = loaded.theme || {};
  return {
    document,
    slide: loaded.slide,
    templateElements: loaded.templateElements,
    canvasSize: loaded.canvasSize,
    mediaDataUrls: loaded.mediaDataUrls,
    previewWidth: width,
    headerFooter: loaded.headerFooter,
    customProperties: loaded.customProperties,
    firstSlideNumber: loaded.firstSlideNumber,
    colorScheme: theme.colorScheme,
    fontScheme: theme.fontScheme,
    formatScheme: theme.formatScheme,
    tableStyleMap: loaded.tableStyleMap,
    linkedContent: false,
  };
}

async function mountSlideThumbnail(bytes, slideIndex, cssWidth) {
  const width = Math.max(16, Math.min(640, Math.round(Number(cssWidth) || 240)));
  const loaded = await loadSlideThumbnail(bytesInThisRealm(bytes), {
    slideIndex: Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0,
    ppi:  12,
    allowExternalImages: false,
  });
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position:fixed;left:0;top:0;width:${width}px;overflow:hidden;pointer-events:none`;
  document.body.appendChild(host);
  let box = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { if (box) disposePptxRenderStage(box); } catch {}
    try { loaded.dispose(); } catch {}
    try { box?.remove(); } catch {}
    try { host.remove(); } catch {}
    box = null;
  };
  try {
    box = renderSlideThumbnail(slideThumbnailOptions(loaded, width));
    host.appendChild(box);
    await waitForResources(host);
    return {
      element: box,
      width: loaded.canvasSize?.width || width,
      height: loaded.canvasSize?.height || Math.round(width * 9 / 16),
      css: viewerStyle.textContent,
      dispose: release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

window.renderPptxSlideBitmap = function (bytes, slideIndex, cssWidth) {
  const queued = performance.now();
  const run = thumbnailChain.then(() => paintSlideBitmap(bytes, slideIndex, cssWidth, queued));
  thumbnailChain = run.then(() => {}, () => {});
  return run;
};

window.mountPptxSlideThumbnail = function (bytes, slideIndex, cssWidth, isCurrent = () => true) {
  const released = Promise.withResolvers();
  const run = thumbnailChain.then(async () => {
    if (!isCurrent()) return null;
    const mounted = await mountSlideThumbnail(bytes, slideIndex, cssWidth);
    let retained = false;
    try {
      retained = isCurrent();
      if (!retained) return null;
      return {
        ...mounted,
        dispose() {
          try { mounted.dispose(); } finally { released.resolve(); }
        },
      };
    } finally {
      if (!retained) mounted.dispose();
    }
  });
  thumbnailChain = run.then(mounted => mounted && released.promise, () => {});
  return run;
};
