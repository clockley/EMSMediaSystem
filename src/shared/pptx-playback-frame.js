import { readSelectedEntry } from "./pptx-selected-entry.mjs";
import { createPptxViewer } from "pptx-vanilla-viewer";
// The same class the viewer bundles, so the load() patch below applies to loadFile.
import { PptxHandler } from "ooxml-core/pptx";
import { loadPresentation, revokeBlobUrls } from "ooxml-ui/pptx/dom";
import { collectImagePaths, partitionTemplateElements, PresentationAnimationController, finishAnimationGroupSteps } from "ooxml-ui/pptx";
import { deckWithOpeningSlide, isPendingDeckSlide, remainingSlideOrder } from "./pptx-deck-slides.mjs";

// The vanilla viewer creates its timeline synchronously when replaying a slide.
// Seed that timeline in this isolated frame so the next live click continues
// from the restored build. Advancing the pure controller runs no media or timers.
window.settlePptxBuild = function (viewer, clicks, triggers = []) {
  const playback = viewer.renderer.presentationPlayback;
  const fromSlide = PresentationAnimationController.fromSlide;
  try {
    PresentationAnimationController.fromSlide = (...args) => {
      const timeline = fromSlide(...args);
      if (clicks === -1) timeline.completeAll();
      let states = timeline.computeStates();
      let count = 0;
      let time = 0;
      const finish = group => {
        time += Math.max(1, group.totalDurationMs + 1);
        finishAnimationGroupSteps(group, update => { states = update(states); },
          timeline.computeStates({ elapsedMs: time }));
      };
      const seekMain = target => {
        while (timeline.hasMoreSteps() && (count < target || (target > 0 && timeline.shouldAutoAdvance()))) {
          if (!timeline.shouldAutoAdvance()) count++;
          const group = timeline.advance(time);
          if (!group) break;
          finish(group);
        }
      };
      for (const { after, shapeId } of triggers) {
        seekMain(after);
        const group = timeline.advanceInteractive(shapeId, time);
        if (group) finish(group);
      }
      seekMain(clicks);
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

// Resolve against the slide in this frame so letterboxing and scaled shapes
// use the same hit test as the presentation itself.
window.pptxClickAt = function (x, y, viewer) {
  const target = document.elementFromPoint(x, y);
  if (!target?.closest("[data-pptx-presenting]")) return null;
  const id = target.closest("[data-pptx-anim-trigger]")?.dataset.elementId;
  const slide = viewer.store.get().slides[viewer.getCurrentSlide()];
  const isClickTrigger = id && slide.nativeAnimations?.some(animation =>
    animation.triggerShapeId === id && (animation.interactiveSequence || animation.trigger === "onShapeClick"));
  return { shapeId: isClickTrigger ? id : undefined };
};

// The viewer owns animation timers, media and active groups. Observe its
// synchronous advance so clicks that only finish an active animation or hit
// an exhausted sequence don't add a step to the published position.
function observePptxAdvance(method, run) {
  const prototype = PresentationAnimationController.prototype;
  const advance = prototype[method];
  let accepted = false;
  prototype[method] = function (...args) {
    const group = advance.apply(this, args);
    if (group?.steps.length) accepted = true;
    return group;
  };
  try {
    run();
    return accepted;
  } finally {
    prototype[method] = advance;
  }
}

window.advancePptxMain = viewer => observePptxAdvance("advance", () => viewer.next());

window.playPptxTrigger = function (shapeId) {
  const shape = host.querySelector(`[data-pptx-presenting] [data-element-id="${CSS.escape(shapeId)}"][data-pptx-anim-trigger]`);
  if (!shape) return false;
  return observePptxAdvance("advanceInteractive", () => {
    shape.dispatchEvent(new Event("click", { bubbles: true }));
  });
};

const VIEWER_OPTIONS = {
  readOnly: true,
  showToolbar: false,
  showFormatToolbar: false,
  showInspector: false,
  showThumbnails: false,
  showCompatibilityToasts: false,
  googleFonts: false,
  allowExternalContent: false,
  fitPadding: 0,
  autosave: false,
};

const LOAD_OPTIONS = { allowExternalImages: true };

let loadChain = Promise.resolve();

// Start decoding the selected slide's embedded raster images while the viewer
// finishes building the slide. Its normal image resolver shares any pending read.
function prepareOpeningSlideImages(handler, archive, onParsed) {
  const getImage = handler.getImageData.bind(handler);
  const pending = new Map();
  handler.getImageData = path => {
    if (!pending.has(path)) pending.set(path, getImage(path).finally(() => pending.delete(path)));
    return pending.get(path);
  };
  return progress => {
    onParsed?.(progress);
    let started = 0;
    for (const path of collectImagePaths(progress.slides).paths) {
      if (!/^ppt\/media\/.*\.(?:png|jpe?g|webp)$/i.test(path)) continue;
      // Leave the remaining pictures to the viewer on image-heavy slides.
      if (started === 4) break;
      started++;
      void handler.getImageData(path).then(url => {
        if (!url?.startsWith("blob:")) return;
        archive.check();
        const image = new Image();
        image.src = url;
        return image.decode();
      }).catch(() => {});
    }
  };
}

// Toggle a trigger's single reveal group. PowerPoint can represent one
// click with several entrances that run together or one after another.
function addRevealToggleExits(slide) {
  const sequences = Map.groupBy(
    (slide.nativeAnimations ?? []).filter(effect =>
      effect.triggerShapeId && (effect.interactiveSequence || effect.trigger === "onShapeClick")),
    effect => effect.triggerShapeId,
  );
  for (const [triggerShapeId, effects] of sequences) {
    const singleReveal = effects.every((effect, index) =>
      effect.presetClass === "entr" && effect.targetId &&
      (index === 0 || ["withPrevious", "afterPrevious"].includes(effect.startMode ?? effect.trigger)));
    if (!singleReveal) continue;

    for (const [index, entrance] of effects.entries()) {
      slide.nativeAnimations.push({
        targetId: entrance.targetId,
        target: entrance.target,
        triggerShapeId,
        trigger: index === 0 ? "onShapeClick" : "withPrevious",
        startMode: index === 0 ? "onClick" : "withPrevious",
        interactiveSequence: true,
        interactiveRestart: true,
        presetClass: "exit",
        presetId: 10, // Fade
        durationMs: Math.min(entrance.durationMs ?? 200, 400),
      });
    }
  }
}

function loadSlides(indices, task, rangeArchive, prepareImages = false) {
  const run = loadChain.then(async () => {
    const original = PptxHandler.prototype.load;
    PptxHandler.prototype.load = function (data, options = {}) {
      // The frame stays hidden during load. A progressive preview would build
      // another slide surface before the presenting surface can be shown.
      const onSlidesParsed = prepareImages && rangeArchive
        ? prepareOpeningSlideImages(this, rangeArchive, options.onSlidesParsed)
        : options.onSlidesParsed;
      const result = original.call(this, data, {
        ...options, onSlideLoaded: undefined, onSlidesParsed, slideIndices: indices, readSelectedEntry, rangeArchive,
      });
      return Promise.resolve(result).then((loaded) => {
        this.emsTotalSlideCount = loaded?.totalSlideCount || loaded?.slides?.length || 0;
        for (const slide of loaded?.slides ?? []) addRevealToggleExits(slide);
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

async function waitForOpeningPaint(requested) {
  // Let the selected slide's images decode ahead of speculative parsing.
  // A live navigation request (or teardown) releases this wait immediately.
  const images = host.querySelectorAll(".pptxv-presenting img");
  if (images.length) {
    let deadline, frame, afterPaint;
    let waiting = true;
    const decoded = Promise.allSettled(Array.from(images, image => image.decode()));
    try {
      // Bound the delay for hidden frames and unresponsive images.
      await Promise.race([
        decoded.then(() => new Promise(resolve => {
          if (!waiting) return resolve();
          frame = requestAnimationFrame(() => { afterPaint = setTimeout(resolve, 0); });
        })),
        new Promise(resolve => { deadline = setTimeout(resolve, 250); }),
        requested,
      ]);
    } finally {
      waiting = false;
      clearTimeout(deadline);
      cancelAnimationFrame(frame);
      clearTimeout(afterPaint);
    }
  }
}

window.openPptxPlayback = async function (source, index, signal) {
  const started = performance.now();

  const viewer = createPptxViewer(host, {
    ...VIEWER_OPTIONS,
    initialSlide: index,
  });

  const initialized = performance.now();

  try {
    const bytes = await source;
    signal?.throwIfAborted();
    const received = performance.now();
    const archive = typeof bytes?.read === "function" ? bytes : null;
    // The viewer sniffs a binary signature before handing the indexed archive to its handler.
    const buffer = archive ? Uint8Array.of(80, 75, 3, 4).buffer : normalizeBuffer(bytes);
    const normalized = performance.now();

    await loadSlides([index], () => {
      signal?.throwIfAborted();
      return viewer.loadFile(buffer);
    }, archive, true);
    archive?.check();
    signal?.throwIfAborted();

    const loaded = performance.now();
    const total = viewer.getHandler()?.emsTotalSlideCount || viewer.getSlideCount();

    if (!total) {
      throw new Error("Presentation contains no slides");
    }

    const retained = [];
    let closed = false;
    const navigationRequested = Promise.withResolvers();
    let demand;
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
      navigationRequested.resolve();
      demand?.resolve();
      if (!waiters.has(deckIndex)) waiters.set(deckIndex, Promise.withResolvers());
      return waiters.get(deckIndex).promise;
    };
    viewer.destroy = () => {
      closed = true;
      navigationRequested.resolve();
      demand?.resolve();
      for (const deckIndex of [...waiters.keys()]) finishWait(deckIndex);
      for (const parsed of retained) releaseParsed(parsed);
      retained.length = 0;
      originalDestroy();
    };

    const state = viewer.store.get();
    const presentation = {
      presentationProperties: { ...state.presentationProperties, advanceMode: "manual" },
      presenting: true,
    };
    if (total > viewer.getSlideCount()) {
      Object.assign(presentation, {
        slides: deckWithOpeningSlide(total, index, state.slides[0]),
        currentSlide: index,
      });
      const stopRest = () => {
        closed = true;
        for (const deckIndex of waiters.keys()) finishWait(deckIndex);
      };
      setTimeout(() => {
        void (async () => {
          if (closed || signal?.aborted) return stopRest();
          if (!archive) await waitForOpeningPaint(navigationRequested.promise);
          const remaining = new Set(remainingSlideOrder(total, index));
          while (remaining.size) {
            if (archive && !waiters.size && !closed) {
              demand = Promise.withResolvers();
              await demand.promise;
              demand = null;
            }
            if (closed || signal?.aborted) {
              stopRest();
              return;
            }
            // The active parse always finishes before choosing another slide.
            const deckIndex = waiters.keys().next().value ?? remaining.values().next().value;
            remaining.delete(deckIndex);
            let parsed = null;
            try {
              parsed = await loadSlides([deckIndex], () => loadPresentation(buffer, LOAD_OPTIONS), archive);
              archive?.check();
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
            // Fast entry reads may finish entirely within microtasks. Let input,
            // paint and teardown run before choosing another background slide.
            if (remaining.size && !closed) await scheduler.yield();
          }
        })();
      }, 0);
    }

    viewer.store.set(presentation);

    const presented = performance.now();

    performance.clearMeasures("ems.pptx.playback.open");

    performance.measure("ems.pptx.playback.open", {
      start: started,
      end: presented,
      detail: {
        slideIndex: index,
        slideCount: viewer.getSlideCount(),
        inputBytes: archive?.byteLength ?? buffer.byteLength,
        initializationMs: initialized - started,
        waitForBytesMs: received - initialized,
        normalizationMs: normalized - received,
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
