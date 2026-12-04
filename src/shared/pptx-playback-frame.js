
import { fetchPowerPointBytes } from "./ems-media-url.mjs";
import { createPptxViewer } from "pptx-vanilla-viewer";

const host = document.getElementById("slide");

const VIEWER_OPTIONS = {
  readOnly: true,
  showToolbar: false,
  showThumbnails: false,
  showCompatibilityToasts: false,
  googleFonts: false,
  allowExternalContent: false,
  fitPadding: 0,
  autosave: false,
};

function normalizeBuffer(bytes) {
  if (!ArrayBuffer.isView(bytes)) {
    return bytes;
  }

  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }

  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  );
}

window.openPptxPlayback = async function (source, index, signal) {
  const started = performance.now();

  const viewer = createPptxViewer(host, {
    ...VIEWER_OPTIONS,
    initialSlide: index,
  });

  const initialized = performance.now();

  try {
    const buffer = typeof source === "string"
      ? await fetchPowerPointBytes(source, signal)
      : normalizeBuffer(source);
    const normalized = performance.now();

    await viewer.loadFile(buffer);

    const loaded = performance.now();

    if (!viewer.getSlideCount()) {
      throw new Error("Presentation contains no slides");
    }

    // initialSlide already selects the requested slide.

    viewer.store.set({
      presentationProperties: {
        ...viewer.store.get().presentationProperties,
        advanceMode: "manual",
      },
      presenting: true,
    });

    const presented = performance.now();

    performance.clearMeasures("ems.pptx.playback.open");

    performance.measure("ems.pptx.playback.open", {
      start: started,
      end: presented,
      detail: {
        slideIndex: index,
        slideCount: viewer.getSlideCount(),
        inputBytes: buffer.byteLength,
        initializationMs: initialized - started,
        normalizationMs: normalized - initialized,
        loadMs: loaded - normalized,
        presentationMs: presented - loaded,
        totalMs: presented - started,
      },
    });

    return viewer;
  } catch (error) {
    viewer.destroy();
    throw error;
  }
};
