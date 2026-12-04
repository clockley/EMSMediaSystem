import { fetchPowerPointBytes } from "./ems-media-url.mjs";
import { createPptxViewer } from "pptx-vanilla-viewer";
import { PresentationAnimationController, finishAnimationGroupSteps } from "ooxml-ui/pptx";

// The vanilla viewer creates its timeline synchronously when replaying a slide.
// Seed that timeline in this isolated frame so the next live click continues
// from the restored build. Advancing the pure controller runs no media or timers.
window.settlePptxBuild = function (viewer, clicks) {
  const playback = viewer.renderer.presentationPlayback;
  if (clicks === 0) {
    playback.replayCurrentSlide(document);
    return;
  }
  const fromSlide = PresentationAnimationController.fromSlide;
  try {
    PresentationAnimationController.fromSlide = (...args) => {
      const timeline = fromSlide(...args);
      if (clicks === -1) {
        timeline.completeAll();
        return timeline;
      }
      let states = timeline.computeStates();
      let remaining = clicks;
      let time = 0;
      while (timeline.hasMoreSteps() && (remaining > 0 || timeline.shouldAutoAdvance())) {
        if (!timeline.shouldAutoAdvance()) remaining--;
        const group = timeline.advance(time);
        if (!group) break;
        time += Math.max(1, group.totalDurationMs + 1);
        finishAnimationGroupSteps(group, update => { states = update(states); },
          timeline.computeStates({ elapsedMs: time }));
      }
      // Only the initial snapshot is seeded. Subsequent clicks use the live timeline.
      const computeStates = timeline.computeStates;
      timeline.computeStates = function () {
        this.computeStates = computeStates;
        return states;
      };
      return timeline;
    };
    playback.replayCurrentSlide(document);
    for (const animation of host.getAnimations({ subtree: true })) {
      if (animation.effect?.getComputedTiming().endTime < Infinity) animation.finish();
    }
  } finally {
    PresentationAnimationController.fromSlide = fromSlide;
  }
};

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
