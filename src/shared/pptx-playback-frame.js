
import { fetchPowerPointBytes } from "./ems-media-url.mjs";
import { createPptxViewer } from "pptx-vanilla-viewer";
// The same class the viewer bundles, so the load() patch below applies to loadFile.
import { PptxHandler } from "../../node_modules/.store/ooxml-ui-virtual-5aff7ee3c6/node_modules/ooxml-core/dist/pptx/index.mjs";
import { loadPresentation, revokeBlobUrls } from "ooxml-ui/pptx/dom";
import { partitionTemplateElements, PresentationAnimationController, finishAnimationGroupSteps } from "ooxml-ui/pptx";
import { deckWithOpeningSlide, isPendingDeckSlide, remainingSlideOrder } from "./pptx-deck-slides.mjs";

// The vanilla viewer creates its timeline synchronously when replaying a slide.
// Seed that timeline in this isolated frame so the next live click continues
// from the restored build. Advancing the pure controller runs no media or timers.
window.settlePptxBuild = function (viewer, clicks) {
  const playback = viewer.renderer.presentationPlayback;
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
      while (timeline.hasMoreSteps() && (remaining > 0 || (clicks > 0 && timeline.shouldAutoAdvance()))) {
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

const LOAD_OPTIONS = { allowExternalImages: true };

let loadChain = Promise.resolve();

function loadSlides(indices, task) {
  const run = loadChain.then(async () => {
    const original = PptxHandler.prototype.load;
    PptxHandler.prototype.load = function (data, options = {}) {
      const result = original.call(this, data, indices ? { ...options, slideIndices: indices } : options);
      return Promise.resolve(result).then((loaded) => {
        this.emsTotalSlideCount = loaded?.totalSlideCount || loaded?.slides?.length || 0;
        return loaded;
      });
    };
    try {
      return await task();
    } finally {
      PptxHandler.prototype.load = original;
    }
  });
  loadChain = run.then(() => {}, () => {});
  return run;
}

function mergeMedia(current, extra) {
  const merged = new Map(current || []);
  if (extra) for (const [key, value] of extra) merged.set(key, value);
  return merged;
}

function releaseParsed(parsed) {
  try { parsed?.handler?.dispose?.(); } catch {}
  try { revokeBlobUrls(parsed?.blobUrls || []); } catch {}
}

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

    await loadSlides([index], () => viewer.loadFile(buffer));

    const loaded = performance.now();
    const total = viewer.getHandler()?.emsTotalSlideCount || viewer.getSlideCount();

    if (!total) {
      throw new Error("Presentation contains no slides");
    }

    const retained = [];
    let closed = false;
    const waiters = new Map();
    const slideFailures = new Map();
    const originalDestroy = viewer.destroy.bind(viewer);
    const finishWait = (deckIndex) => {
      const pending = waiters.get(deckIndex);
      if (!pending) return;
      waiters.delete(deckIndex);
      if (slideFailures.has(deckIndex)) pending.reject(slideFailures.get(deckIndex));
      else pending.resolve();
    };
    viewer.ensureDeckSlide = (deckIndex) => {
      if (closed) return Promise.resolve();
      if (!Number.isInteger(deckIndex) || deckIndex < 0 || deckIndex >= total) return Promise.resolve();
      if (slideFailures.has(deckIndex)) return Promise.reject(slideFailures.get(deckIndex));
      const slide = viewer.store.get().slides[deckIndex];
      if (!isPendingDeckSlide(slide)) return Promise.resolve();
      if (!waiters.has(deckIndex)) waiters.set(deckIndex, Promise.withResolvers());
      return waiters.get(deckIndex).promise;
    };
    viewer.destroy = () => {
      closed = true;
      for (const deckIndex of [...waiters.keys()]) finishWait(deckIndex);
      for (const parsed of retained) releaseParsed(parsed);
      retained.length = 0;
      originalDestroy();
    };

    if (total > viewer.getSlideCount()) {
      const state = viewer.store.get();
      viewer.store.set({
        slides: deckWithOpeningSlide(total, index, state.slides[0]),
        currentSlide: index,
      });
      const parsedRest = remainingSlideOrder(total, index);
      const stopRest = () => {
        closed = true;
        for (const deckIndex of parsedRest) finishWait(deckIndex);
      };
      setTimeout(() => {
        void (async () => {
          for (const deckIndex of parsedRest) {
            if (closed || signal?.aborted) {
              stopRest();
              return;
            }
            let parsed = null;
            try {
              parsed = await loadSlides([deckIndex], () => loadPresentation(buffer, LOAD_OPTIONS));
              if (closed || signal?.aborted) {
                stopRest();
                return;
              }
              const part = partitionTemplateElements(parsed.slides || []);
              if (!part.slides[0]) throw new Error("PowerPoint slide did not parse");
              const latest = viewer.store.get();
              const slides = latest.slides.slice();
              slides[deckIndex] = part.slides[0];
              viewer.store.set({
                slides,
                templateElementsBySlideId: {
                  ...latest.templateElementsBySlideId,
                  ...part.templateElementsBySlideId,
                },
                mediaDataUrls: mergeMedia(latest.mediaDataUrls, parsed.mediaDataUrls),
              });
              retained.push(parsed);
              parsed = null;
              if (!closed && viewer.store.get().currentSlide === deckIndex) viewer.goToSlide(deckIndex);
            } catch (error) {
              slideFailures.set(deckIndex, error);
              console.warn("PowerPoint slide could not be parsed:", error);
            } finally {
              if (parsed) releaseParsed(parsed);
              finishWait(deckIndex);
            }
          }
        })();
      }, 0);
    }

    // initialSlide already selects the requested slide when the whole deck loaded at once.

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
