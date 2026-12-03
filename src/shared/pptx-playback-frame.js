import {
  createPptxViewer,
  disposePptxRenderStage,
  getViewerCss,
  loadSlideThumbnail,
  renderToCanvas,
  renderSlideThumbnail,
} from "pptx-vanilla-viewer";

// The frame owns the viewer's styles, keyboard listeners and presentation mode.
window.openPptxPlayback = async function (bytes, index) {
  const viewer = createPptxViewer(document.getElementById("slide"), {
    readOnly: true, showToolbar: false, showThumbnails: false,
    showCompatibilityToasts: false, googleFonts: false, allowExternalContent: false,
    initialSlide: index, fitPadding: 0, autosave: false,
  });
  try {
    await viewer.loadFile(new Uint8Array(bytes));
    if (!viewer.getSlideCount()) throw new Error("Presentation contains no slides");
    viewer.goToSlide(index);
    // Enter the embedded show directly. EMS owns fullscreen and all slide
    // changes, including when a slide has a recorded advance-after timing.
    viewer.store.set({
      presentationProperties: { ...viewer.store.get().presentationProperties, advanceMode: "manual" },
      presenting: true,
    });
    return viewer;
  } catch (error) {
    viewer.destroy();
    throw error;
  }
};

// One slide at a time. Picture resampling inside loadSlideThumbnail is already
// serialized, and a second slide's DOM must not overlap the first one's dispose.
let thumbnailChain = Promise.resolve();

function bytesInThisRealm(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (bytes && typeof bytes.byteLength === "number") return new Uint8Array(bytes);
  throw new TypeError("Presentation bytes are required");
}

async function rasterizeThumbnail(element) {
  // Chromium does not paint HTML inside an SVG foreignObject when that SVG is
  // drawn as an image, so a canvas snapshot of one comes out blank. Capture
  // the laid-out slide directly instead.
  if (document.fonts?.ready) await document.fonts.ready;
  const width = Math.ceil(element.getBoundingClientRect().width);
  const height = Math.ceil(element.getBoundingClientRect().height);
  if (!(width > 0 && height > 0)) throw new Error("Slide thumbnail has no layout");
  // The viewer normalizes SVG/3D content, CSS colors and capture clipping in
  // its clone. Calling html2canvas directly bypasses those export fixes.
  const canvas = await renderToCanvas(element, {
    backgroundColor: "#ffffff",
    scale: Math.min(window.devicePixelRatio || 1, 2),
    width,
    height,
    logging: false,
    useCORS: true,
  });
  try {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Could not encode slide thumbnail");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function paintSlideBitmap(bytes, slideIndex, cssWidth, ppi) {
  const width = Math.max(16, Math.min(640, Math.round(Number(cssWidth) || 240)));
  const loaded = await loadSlideThumbnail(bytesInThisRealm(bytes), {
    slideIndex: Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0,
    ppi: Number(ppi) > 0 ? Number(ppi) : undefined,
    allowExternalImages: false,
  });
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position:fixed;left:0;top:0;width:${width}px;overflow:hidden;pointer-events:none`;
  document.body.appendChild(host);
  let box = null;
  try {
    const theme = loaded.theme || {};
    box = renderSlideThumbnail({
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
    });
    host.appendChild(box);
    await Promise.all([...host.querySelectorAll("img")].map((image) => image.decode?.().catch(() => {})));
    const slideWidth = loaded.canvasSize?.width || width;
    const slideHeight = loaded.canvasSize?.height || Math.round(width * 9 / 16);
    const png = await rasterizeThumbnail(box);
    return { bytes: png, width: slideWidth, height: slideHeight };
  } finally {
    try { if (box) disposePptxRenderStage(box); } catch {}
    try { loaded.dispose(); } catch {}
    host.remove();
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

async function mountSlideThumbnail(bytes, slideIndex, cssWidth, ppi) {
  const width = Math.max(16, Math.min(640, Math.round(Number(cssWidth) || 240)));
  const loaded = await loadSlideThumbnail(bytesInThisRealm(bytes), {
    slideIndex: Number.isInteger(slideIndex) && slideIndex >= 0 ? slideIndex : 0,
    ppi: Number(ppi) > 0 ? Number(ppi) : undefined,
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
    await Promise.all([...host.querySelectorAll("img")].map((image) => image.decode?.().catch(() => {})));
    if (document.fonts?.ready) await document.fonts.ready;
    return {
      element: box,
      width: loaded.canvasSize?.width || width,
      height: loaded.canvasSize?.height || Math.round(width * 9 / 16),
      css: getViewerCss(),
      dispose: release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

window.renderPptxSlideBitmap = function (bytes, slideIndex, cssWidth, ppi) {
  const run = thumbnailChain.then(() => paintSlideBitmap(bytes, slideIndex, cssWidth, ppi));
  thumbnailChain = run.then(() => {}, () => {});
  return run;
};

window.mountPptxSlideThumbnail = function (bytes, slideIndex, cssWidth, ppi, isCurrent = () => true) {
  const run = thumbnailChain.then(async () => {
    if (!isCurrent()) return null;
    const mounted = await mountSlideThumbnail(bytes, slideIndex, cssWidth, ppi);
    if (isCurrent()) return mounted;
    mounted.dispose();
    return null;
  });
  thumbnailChain = run.then(() => {}, () => {});
  return run;
};
