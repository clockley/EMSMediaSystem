import { documentSlideAssets, openSlideWorker } from "./pptx-slide-worker.mjs";
import { openPowerPointSource } from "./pptx-range-reader.mjs";
import { createPptxViewer } from "pptx-vanilla-viewer";
import { SelectedSlideSource, loadPresentation, resolveSlideAssets, revokeBlobUrls } from "ooxml-ui/pptx/dom";
import { collectImagePaths, describeFontEmbedding, finishAnimationGroupSteps, partitionTemplateElements, PresentationAnimationController, resolveAuthoredCustomShowId } from "ooxml-ui/pptx";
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
      for (const { after, shapeId, mediaAction } of triggers) {
        if (mediaAction) continue;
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
      const effect = animation.effect;
      if (effect?.getComputedTiming().endTime < Infinity &&
          !effect.target?.closest?.("[data-pptx-transition-overlay]")) animation.finish();
    }
  } finally {
    PresentationAnimationController.fromSlide = fromSlide;
  }
};

window.countPptxMainClicks = function (viewer) {
  const slide = viewer?.store?.get?.().slides?.[viewer.getCurrentSlide()];
  if (!slide) return 0;
  const timeline = PresentationAnimationController.fromSlide(slide);
  let clicks = 0;
  let time = 0;
  while (timeline.hasMoreSteps()) {
    if (!timeline.shouldAutoAdvance()) clicks++;
    const group = timeline.advance(time);
    if (!group) break;
    time += Math.max(1, group.totalDurationMs + 1);
  }
  return clicks;
};

const host = document.getElementById("slide");

// Clear Text keeps pictures and shapes. Hiding the text nodes, instead of the
// slide, also covers words the viewer rebuilds for the next click or slide.
window.setPptxTextCleared = function (cleared) {
  document.documentElement.classList.toggle("pptx-text-cleared", cleared === true);
};

// Resolve against the slide in this frame so letterboxing and scaled shapes
// use the same hit test as the presentation itself.
window.pptxClickAt = function (x, y, viewer) {
  const target = document.elementFromPoint(x, y);
  if (!target?.closest("[data-pptx-presenting]")) return null;
  const id = target.closest("[data-pptx-anim-trigger]")?.dataset.elementId;
  const slide = viewer.store.get().slides[viewer.getCurrentSlide()];
  const isClickTrigger = id && slide.nativeAnimations?.some(animation =>
    animation.triggerShapeId === id && (animation.interactiveSequence || animation.trigger === "onShapeClick"));
  if (isClickTrigger) return { shapeId: id };
  const shape = target.closest("[data-element-id]");
  const media = shape?.querySelector("video, audio");
  if (media) return { shapeId: shape.dataset.elementId, mediaAction: media.paused ? "play" : "pause" };
  return {};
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

window.playPptxTrigger = function (shapeId, mediaAction) {
  if (mediaAction) {
    const shape = host.querySelector(`[data-pptx-presenting] [data-element-id="${CSS.escape(shapeId)}"]`);
    const media = shape?.querySelector("video, audio");
    if (!media) return false;
    if (mediaAction === "pause") media.pause();
    else if (mediaAction === "play") void media.play().catch(error => console.warn("PowerPoint media playback failed", error));
    else return false;
    return true;
  }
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
  customization: {
    hiddenPanels: [
      "slidesPane",
      "statusBar",
      "inspector",
      "notes",
      "titleBar",
      "quickAccessToolbar",
    ],
  },
  googleFonts: false,
  allowExternalContent: false,
  fitPadding: 0,
  autosave: false,
};

// Start decoding the selected slide's embedded raster images while the viewer
// finishes building the slide. Its normal image resolver shares any pending read.
function prepareOpeningSlideImages(handler, archive, progress) {
  const getImage = handler.getImageData.bind(handler);
  const pending = new Map();
  handler.getImageData = path => {
    if (!pending.has(path)) pending.set(path, getImage(path).finally(() => pending.delete(path)));
    return pending.get(path);
  };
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
}

function warmResolvedOpeningSlideImages(slides) {
  let started = 0;
  function visit(elements) {
    for (const element of elements ?? []) {
      if (started >= 4) return;
      if (element.type === "group") visit(element.children);
      if (
        (element.type === "picture" || element.type === "image") &&
        typeof element.imageData === "string" &&
        element.imageData.startsWith("blob:")
      ) {
        started++;
        try {
          const image = new Image();
          image.src = element.imageData;
          void image.decode().catch(() => {});
        } catch {}
      }
    }
  }
  for (const slide of slides ?? []) visit(slide?.elements);
}

function hydrateViewerFromWorkerDeck(viewer, deck, lazyHandler) {
  for (const font of deck.embeddedFonts ?? []) {
    Object.defineProperties(font, {
      load: {
        value: () => Promise.resolve(font.rawFontData?.length || font.dataUrl ? font : null),
        configurable: true,
      },
      isLoaded: { value: true, configurable: true },
    });
  }
  const part = partitionTemplateElements(deck.slides ?? []);
  warmResolvedOpeningSlideImages(part.slides);
  viewer.loading.setHandler(lazyHandler);
  viewer.store.set({
    slides: part.slides,
    templateElementsBySlideId: part.templateElementsBySlideId,
    sections: deck.sections ?? [],
    presentationProperties: deck.presentationProperties ?? {},
    viewProperties: deck.viewProperties,
    headerFooter: deck.headerFooter ?? {},
    firstSlideNumber: deck.firstSlideNumber,
    coreProperties: deck.coreProperties,
    appProperties: deck.appProperties,
    customProperties: deck.customProperties ?? [],
    customShows: deck.customShows ?? [],
    activeCustomShowId:
      resolveAuthoredCustomShowId(deck.presentationProperties ?? {}, deck.customShows ?? []) ?? null,
    modernCommentAuthors: deck.modernCommentAuthors ?? [],
    commentAuthors: deck.commentAuthors ?? [],
    embeddedFonts: deck.embeddedFonts ?? [],
    embedFonts: describeFontEmbedding((deck.embeddedFonts ?? []).map(f => f.name)).initialEnabled,
    signatures: deck.signatures,
    isPasswordProtected: deck.isPasswordProtected ?? false,
    slideMasters: deck.slideMasters ?? [],
    themeOptions: deck.themeOptions ?? [],
    notesMaster: deck.notesMaster,
    notesCanvasSize: deck.notesCanvasSize,
    handoutMaster: deck.handoutMaster,
    handoutSlidesPerPage: deck.handoutMaster?.slidesPerPage ?? 4,
    hasMacros: deck.hasMacros ?? false,
    modifyVerifier: deck.modifyVerifier,
    canvasSize: deck.canvasSize,
    slideSize: deck.slideSize,
    mediaDataUrls: deck.mediaDataUrls ?? new Map(),
    colorScheme: deck.colorScheme,
    fontScheme: deck.fontScheme,
    formatScheme: deck.formatScheme,
    themeName: deck.themeName,
    tagCollections: deck.tagCollections ?? [],
    tableStyleMap: deck.tableStyleMap,
    tableStylesDefaultId: deck.tableStylesDefaultId,
    tableStylesToDelete: [],
    currentSlide: 0,
    loading: false,
    error: null,
    fontProgress: null,
    deckLoad: (viewer.store.get().deckLoad ?? 0) + 1,
  });
}

// The detached stage is built after the current transition. Decode the next
// slide's embedded pictures earlier so Morph can paint its first frame on time.
function warmSlidePictures(slide, pictures, {deferDecode = false, pinned} = {}) {
  const wanted = new Set();
  function visit(elements) {
    for (const element of elements ?? []) {
      if (wanted.size >= 8) break;
      if (element.type === "group") visit(element.children);
      if ((element.type === "picture" || element.type === "image") &&
          typeof element.imageData === "string" && element.imageData.startsWith("blob:")) wanted.add(element.imageData);
    }
  }
  visit(slide?.elements);
  for (const [url, entry] of pictures) {
    entry.releaseAfterDecode = undefined;
    if (wanted.has(url)) continue;
    if (pinned?.has(url) && !entry.settled) {
      // The live slide owns its DOM image now. Keep the detached image only
      // until its outstanding decode settles, unless a neighbor requests it.
      entry.releaseAfterDecode = () => {
        entry.image.removeAttribute("src");
        pictures.delete(url);
      };
    } else {
      entry.image.removeAttribute("src");
      entry.done();
      pictures.delete(url);
    }
  }
  if (deferDecode) return wanted;
  for (const url of wanted) {
    if (pictures.has(url)) continue;
    let image, decode;
    try {
      image = new Image();
      image.src = url;
      decode = image.decode();
    } catch {
      // Image warmup is optional. A setup failure must still release navigation.
      image?.removeAttribute("src");
      wanted.delete(url);
      continue;
    }
    const {promise: ready, resolve: done} = Promise.withResolvers();
    const entry = {image, ready, done, settled: false, releaseAfterDecode: undefined};
    pictures.set(url, entry);
    ready.then(() => {
      entry.settled = true;
      entry.releaseAfterDecode?.();
      entry.releaseAfterDecode = undefined;
    });
    decode.then(done, done);
  }
  return wanted;
}

function createMorphPictureWarmup(onPreparePictures) {
  const pictures = new Map();
  let active, promotedSlide, pinned, disposed = false;
  function finish(wait) {
    if (wait !== active) return;
    clearTimeout(wait.timer);
    active = undefined;
    wait.resolve();
  }
  return {
    promote(slide) {
      if (disposed) return;
      // The live DOM paints each image as it becomes available. Keep matching
      // decodes alive when neighbor preparation switches to the following cue.
      pinned = warmSlidePictures(slide, pictures);
      promotedSlide = slide;
    },
    showing(slide) {
      if (slide !== promotedSlide) {
        promotedSlide = undefined;
        pinned = undefined;
      }
    },
    prefetch(slide, {deferDecode = false} = {}) {
      // A late neighbor parse must not replace pictures for a direct jump.
      if (disposed || (active && slide && !deferDecode)) return;
      const wanted = active ? [] : warmSlidePictures(slide, pictures, {deferDecode, pinned});
      try {
        onPreparePictures?.(deferDecode ? [] : [...wanted]);
      } catch (error) {
        console.warn("PowerPoint audience picture warmup failed:", error);
      }
    },
    waitFor(slide) {
      if (disposed) return;
      if (active && active.slide === slide) return active.promise;
      if (active) finish(active);
      warmSlidePictures(slide, pictures);
      if (!pictures.size) return;
      const {promise, resolve} = Promise.withResolvers();
      const wait = {promise, resolve, slide};
      active = wait;
      wait.timer = setTimeout(() => {
        if (active !== wait) return;
        warmSlidePictures(undefined, pictures);
        finish(wait);
      }, 120);
      Promise.all(Array.from(pictures.values(), picture => picture.ready)).then(() => finish(wait));
      return wait.promise;
    },
    dispose() {
      disposed = true;
      promotedSlide = undefined;
      pinned = undefined;
      if (active) finish(active);
      warmSlidePictures(undefined, pictures);
    },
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

function mergeMedia(current, extra) {
  let merged = current;
  for (const [key, value] of extra ?? []) {
    if (merged?.get(key) === value) continue;
    if (merged === current) merged = new Map(current);
    merged.set(key, value);
  }
  return merged;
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

window.openPptxPlayback = async function (source, index, signal, { audience = true, onPreparePictures } = {}) {
  host?.classList?.toggle("pptx-audience", audience);
  // The viewer also plays detached Audio objects (effects and transition sounds).
  // Each playback owns this frame and its media prototype until teardown.
  if (!audience) {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.muted = true;
      return play.call(this);
    };
    document.addEventListener("play", event => { event.target.muted = true; }, true);
  }
  const started = performance.now();

  let updateNeighbors;
  const viewer = createPptxViewer(host, {
    ...VIEWER_OPTIONS,
    initialSlide: index,
    onSlideChange: selected => updateNeighbors?.(selected),
  });

  // The control preview displays pictures inside this frame, including on HiDPI screens.
  const metafilePreviewSize = audience ? undefined : {
    width: Math.ceil((innerWidth || screen.width) * devicePixelRatio),
    height: Math.ceil((innerHeight || screen.height) * devicePixelRatio),
  };
  const canHydrateFromWorker =
    typeof Worker === "function" && typeof viewer.loading?.setHandler === "function";
  let assets = canHydrateFromWorker ? null : documentSlideAssets({warm: true, signal});
  const ensureAssets = () => (assets ??= documentSlideAssets({warm: false, signal}));
  const initialized = performance.now();
  let worker;
  const disposeWorker = () => {
    worker?.dispose();
    worker = undefined;
  };

  try {
    let rawSource = await source;
    signal?.throwIfAborted();
    const received = performance.now();
    const deferredUrl =
      rawSource && typeof rawSource === "object" && typeof rawSource.emsMediaUrl === "string"
        ? rawSource
        : null;
    let archive = !deferredUrl && typeof rawSource?.read === "function" ? rawSource : null;
    // The viewer sniffs a binary signature before handing the indexed archive to its handler.
    let buffer = deferredUrl || archive ? Uint8Array.of(80, 75, 3, 4).buffer : normalizeBuffer(rawSource);
    rawSource = null;
    const normalized = performance.now();

    let hydratedFromWorker = false;
    let rangedDeck = Boolean(archive);
    let inputBytes = archive?.byteLength ?? (deferredUrl ? 0 : buffer.byteLength);
    let effectiveIndex = index;
    let total = 0;

    let localFallbackPromise = null;
    let localFallbackDeck = null;
    let fallbackBytes = deferredUrl || archive ? null : buffer;
    let fallbackArchive = archive;
    let fallbackUrl = deferredUrl?.emsMediaUrl ?? null;

    const ensureLocalFallbackHandler = async () => {
      if (localFallbackDeck) return localFallbackDeck.handler;
      localFallbackPromise ??= (async () => {
        if (fallbackUrl && !fallbackArchive && !fallbackBytes) {
          const resolved = await openPowerPointSource(fallbackUrl, signal);
          fallbackArchive = typeof resolved?.read === "function" ? resolved : null;
          fallbackBytes = fallbackArchive
            ? Uint8Array.of(80, 75, 3, 4).buffer
            : normalizeBuffer(resolved);
        }
        const fallbackSource = new SelectedSlideSource(
          fallbackArchive ? Uint8Array.of(80, 75, 3, 4).buffer : fallbackBytes,
          {
            ...ensureAssets().options,
            metafilePreviewSize,
            slideIndices: [],
            rangeArchive: fallbackArchive,
          },
        );
        const loadedDeck = await loadPresentation(fallbackSource, { allowExternalImages: false });
        localFallbackDeck = loadedDeck;
        return loadedDeck.handler;
      })().catch((error) => {
        localFallbackPromise = null;
        throw error;
      });
      return localFallbackPromise;
    };

    const lazyHandler = {
      loadAdditionalSlides: async (indices) => (await ensureLocalFallbackHandler()).loadAdditionalSlides(indices),
      getImageData: async (...args) => (await ensureLocalFallbackHandler()).getImageData(...args),
      save: (slides) => localFallbackDeck?.handler.save(slides) ?? null,
      dispose() {
        fallbackBytes = null;
        fallbackArchive = null;
        fallbackUrl = null;
        if (localFallbackDeck) {
          try {
            localFallbackDeck.handler.dispose();
          } finally {
            revokeBlobUrls(localFallbackDeck.blobUrls);
            localFallbackDeck.blobUrls.length = 0;
            localFallbackDeck = null;
          }
        } else if (localFallbackPromise) {
          localFallbackPromise.then(() => {
            if (!localFallbackDeck) return;
            try {
              localFallbackDeck.handler.dispose();
            } finally {
              revokeBlobUrls(localFallbackDeck.blobUrls);
              localFallbackDeck.blobUrls.length = 0;
              localFallbackDeck = null;
            }
          }, () => {});
        }
      },
    };

    if (canHydrateFromWorker) {
      try {
        worker = openSlideWorker(
          deferredUrl || archive ? undefined : buffer,
          deferredUrl ?? archive,
          "playback",
          metafilePreviewSize,
          index,
        );
        signal?.addEventListener("abort", disposeWorker, { once: true });
        const opened = await worker.ready;
        signal?.throwIfAborted();
        archive?.check();
        signal?.throwIfAborted();
        if (opened?.deck) {
          hydrateViewerFromWorkerDeck(viewer, opened.deck, lazyHandler);
          hydratedFromWorker = true;
          rangedDeck = Boolean(opened.ranged);
          inputBytes = opened.inputBytes ?? inputBytes;
          total = opened.deck.totalSlideCount ?? viewer.getSlideCount();
          effectiveIndex = opened.deck.initialSlideIndex ?? index;
        } else {
          disposeWorker();
        }
      } catch (error) {
        signal?.removeEventListener("abort", disposeWorker);
        disposeWorker();
        signal?.throwIfAborted();
        console.warn("PowerPoint opening worker fallback:", error);
      }
    }

    if (!hydratedFromWorker) {
      if (deferredUrl) {
        const resolved = await openPowerPointSource(deferredUrl.emsMediaUrl, signal);
        signal?.throwIfAborted();
        archive = typeof resolved?.read === "function" ? resolved : null;
        buffer = archive ? Uint8Array.of(80, 75, 3, 4).buffer : normalizeBuffer(resolved);
        rangedDeck = Boolean(archive);
        inputBytes = archive?.byteLength ?? buffer.byteLength;
      }
      // For a conventional multi-slide range archive, overlap the worker's deck
      // open with the viewer's. Other layouts use the manifest count below.
      if (!audience && typeof Worker === "function" && archive?.parts?.has("ppt/slides/slide2.xml")) {
        try {
          worker = openSlideWorker(undefined, archive, "playback", metafilePreviewSize);
          signal?.addEventListener("abort", disposeWorker, {once: true});
        } catch (error) {
          console.warn("PowerPoint preview worker could not start:", error);
        }
      }
      const opening = new SelectedSlideSource(buffer, {
        ...ensureAssets().options, metafilePreviewSize, slideIndices: [index], rangeArchive: archive,
      }, archive && ((handler, progress) => prepareOpeningSlideImages(handler, archive, progress)));
      await viewer.loadFile(opening);
      signal?.throwIfAborted();
      archive?.check();
      signal?.throwIfAborted();
      total = opening.totalSlideCount ?? viewer.getSlideCount();
    }

    const loaded = performance.now();
    const handler = viewer.getHandler();

    if (!handler || !total) {
      throw new Error(viewer.store.get().error || "Presentation contains no slides");
    }

    const slideBlobUrls = [];
    const morphPictures = createMorphPictureWarmup(onPreparePictures);
    let pictureWarmupTimer;
    let parsingIndex;
    let readingWithHandler = false;
    let closed = false;
    if (total === 1 && !hydratedFromWorker) disposeWorker();
    let useWorker = hydratedFromWorker;
    async function parseSlide(deckIndex, blobUrls) {
      if (useWorker) {
        try {
          const { slide, mediaDataUrls } = await worker.parse(deckIndex, undefined, undefined, waiters.has(deckIndex) ? 2 : 0);
          return { slides: [slide], mediaDataUrls };
        } catch (error) {
          if (closed) throw error;
          // Keep URLs from previously delivered slides alive until teardown.
          worker.retire();
          useWorker = false;
          console.warn("PowerPoint worker failed, retrying in the viewer:", error);
        }
      }
      readingWithHandler = true;
      const activeHandler = hydratedFromWorker ? await ensureLocalFallbackHandler() : handler;
      const additional = await activeHandler.loadAdditionalSlides([deckIndex]);
      if (!closed) return resolveSlideAssets(activeHandler, additional, blobUrls);
    }
    const navigationRequested = Promise.withResolvers();
    let demand;
    const waiters = new Map();
    const slideFailures = new Map();
    const originalDestroy = viewer.destroy.bind(viewer);
    function prepareMorphPictures(index) {
      if (closed) return;
      const state = viewer.store.get();
      const slide = state.slides[index];
      if (!slide || isPendingDeckSlide(slide) || index === state.currentSlide) return;
      if (audience) return morphPictures.promote(slide);
      const transition = index < state.currentSlide ? state.slides[state.currentSlide]?.transition : slide?.transition;
      if (transition?.type !== "morph") return;
      // A direct jump can bypass neighbor prefetch. Hold the outgoing slide
      // briefly for the incoming pictures, including a decode already in flight.
      return morphPictures.waitFor(slide);
    }
    if (audience) viewer.promoteSlidePictures = prepareMorphPictures;
    const finishWait = (deckIndex) => {
      const pending = waiters.get(deckIndex);
      if (!pending) return;
      waiters.delete(deckIndex);
      if (slideFailures.has(deckIndex)) pending.reject(slideFailures.get(deckIndex));
      else pending.resolve(audience ? undefined : prepareMorphPictures(deckIndex));
    };
    viewer.ensureDeckSlide = (deckIndex) => {
      if (closed) return Promise.resolve();
      if (!Number.isInteger(deckIndex) || deckIndex < 0 || deckIndex >= total) return Promise.resolve();
      if (slideFailures.has(deckIndex)) return Promise.reject(slideFailures.get(deckIndex));
      const slide = viewer.store.get().slides[deckIndex];
      if (!isPendingDeckSlide(slide)) return Promise.resolve(audience ? undefined : prepareMorphPictures(deckIndex));
      navigationRequested.resolve();
      demand?.resolve();
      if (useWorker && parsingIndex === deckIndex) worker.promote(deckIndex, undefined, 2);
      if (!waiters.has(deckIndex)) waiters.set(deckIndex, Promise.withResolvers());
      return waiters.get(deckIndex).promise;
    };
    // Only the local fallback borrows the viewer’s handler. A pending worker
    // reply can be discarded without keeping the old document alive.
    viewer.canReusePlaybackFrame = () => !closed && !readingWithHandler;
    viewer.destroy = () => {
      if (closed) return;
      closed = true;
      // The viewer removes its chrome but leaves the presentation toolbar's
      // document mousemove listener and hide timer attached on destroy.
      viewer.lifecycle?.chrome.presentationToolbar.dispose();
      clearTimeout(pictureWarmupTimer);
      morphPictures.dispose();
      assets?.dispose();
      disposeWorker();
      signal?.removeEventListener("abort", viewer.destroy);
      navigationRequested.resolve();
      demand?.resolve();
      for (const deckIndex of [...waiters.keys()]) finishWait(deckIndex);
      updateNeighbors = undefined;
      slideFailures.clear();
      revokeBlobUrls(slideBlobUrls);
      slideBlobUrls.length = 0;
      buffer = null;
      archive = null;
      // The viewer owns the handler. Let an active read finish before it disposes it.
      if (!readingWithHandler) {
        lazyHandler.dispose();
        originalDestroy();
      }
    };
    signal?.removeEventListener("abort", disposeWorker);
    signal?.addEventListener("abort", viewer.destroy, { once: true });

    const state = viewer.store.get();
    for (const slide of state.slides) addRevealToggleExits(slide);
    const presentation = {
      presentationProperties: { ...state.presentationProperties, advanceMode: "manual" },
      presenting: true,
    };
    if (total > viewer.getSlideCount()) {
      Object.assign(presentation, {
        slides: deckWithOpeningSlide(total, effectiveIndex, state.slides[0]),
        currentSlide: effectiveIndex,
      });
    } else if (hydratedFromWorker && viewer.getSlideCount() === 1) {
      presentation.currentSlide = 0;
    }

    viewer.store.set(presentation);

    if (total > 1) {
      const committed = viewer.store.get();
      const remaining = new Set(remainingSlideOrder(total, effectiveIndex).filter(position =>
        isPendingDeckSlide((committed.slides ?? state.slides)[position])));
      let neighbors;
      let toPrepare;
      function stagesToPrepare(selected) {
        return new Set(audience ? (selected + 1 < total ? [selected + 1] : []) : neighbors);
      }
      function warmNextPictures(selected, options) {
        const next = viewer.store.get().slides[selected + 1];
        morphPictures.prefetch(audience || next?.transition?.type === "morph" ? next : undefined, options);
      }
      updateNeighbors = (selected, opening = false) => {
        morphPictures.showing(viewer.store.get().slides[selected]);
        if (remaining.has(selected)) navigationRequested.resolve();
        neighbors = [selected + 1, selected - 1].filter(position => position >= 0 && position < total);
        toPrepare = stagesToPrepare(selected);
        clearTimeout(pictureWarmupTimer);
        pictureWarmupTimer = undefined;
        if (audience && !opening && selected + 1 < total) {
          // Cancel the previous neighbor's image queue before delaying its replacement.
          warmNextPictures(selected, {deferDecode: true});
          // Large embedded PNGs use Chromium's shared decode queue. Give the
          // new cue its first frames before submitting the following slide.
          pictureWarmupTimer = setTimeout(() => {
            pictureWarmupTimer = undefined;
            if (!closed && !waiters.size && viewer.store.get().currentSlide === selected) warmNextPictures(selected);
          }, 250);
        } else {
          warmNextPictures(selected);
        }
        demand?.resolve();
      };
      updateNeighbors(committed.currentSlide ?? presentation.currentSlide ?? state.currentSlide, true);
      setTimeout(() => {
        void (async () => {
          if (closed) return;
          const openingPaint = waitForOpeningPaint(navigationRequested.promise);
          if (audience) await openingPaint;
          if (!closed && remaining.size && typeof Worker === "function") {
            try {
              worker ??= openSlideWorker(
                deferredUrl || archive ? undefined : buffer,
                deferredUrl ?? archive,
                "playback",
                metafilePreviewSize,
              );
              // A click during startup takes the first worker slot. Parsing it
              // locally would compete with live paint and duplicate worker setup.
              await worker.ready;
              useWorker = !closed;
            } catch (error) {
              if (!closed) console.warn("PowerPoint worker could not start:", error);
            }
          }
          if (!audience) await openingPaint;
          while (!closed) {
            // A navigation request takes the next parser slot, including after a jump.
            let deckIndex = waiters.keys().next().value;
            // The viewer can select a pending slide directly (for example, a custom show jump).
            const selected = viewer.store.get().currentSlide;
            if (deckIndex === undefined && remaining.has(selected)) deckIndex = selected;
            if (deckIndex === undefined) {
              // A detached stage still takes synchronous DOM work. Let the
              // worker fetch adjacent slides while the authored effect plays,
              // then build their stages when the overlay leaves the document.
              const overlay = host.querySelector?.("[data-pptx-transition-overlay]");
              const neighbor = neighbors.find(position => overlay
                ? useWorker && remaining.has(position)
                : remaining.has(position) || toPrepare.has(position));
              if (overlay && neighbor === undefined) {
                demand = Promise.withResolvers();
                const wake = demand.resolve;
                const removal = new MutationObserver(() => {
                  if (!host.contains(overlay)) wake();
                });
                removal.observe(host, {childList: true, subtree: true});
                try { await demand.promise; }
                finally { removal.disconnect(); demand = null; }
                continue;
              }
              if (remaining.has(neighbor)) {
                deckIndex = neighbor;
              } else if (neighbor !== undefined) {
                const scheduled = toPrepare;
                await scheduler.yield();
                if (closed || waiters.size || scheduled !== toPrepare || host.querySelector?.("[data-pptx-transition-overlay]")) continue;
                toPrepare.delete(neighbor);
                if (!slideFailures.has(neighbor)) {
                  try {
                    viewer.renderer.prepareSlide(neighbor);
                  } catch (error) {
                    console.warn("PowerPoint neighbor stage preparation failed:", error);
                  }
                }
                continue;
              } else if (!rangedDeck && remaining.size) {
                deckIndex = remaining.values().next().value;
              }
            }
            if (deckIndex === undefined) {
              demand = Promise.withResolvers();
              await demand.promise;
              demand = null;
              continue;
            }
            remaining.delete(deckIndex);
            const blobUrls = [];
            parsingIndex = deckIndex;
            try {
              const parsed = await parseSlide(deckIndex, blobUrls);
              if (closed) return;
              archive?.check();
              for (const slide of parsed.slides) addRevealToggleExits(slide);
              const part = partitionTemplateElements(parsed.slides || []);
              if (!part.slides[0]) throw new Error("PowerPoint slide did not parse");
              const latest = viewer.store.get();
              const slides = latest.slides.slice();
              slides[deckIndex] = part.slides[0];
              for (const url of blobUrls) slideBlobUrls.push(url);
              blobUrls.length = 0;
              const mediaDataUrls = mergeMedia(latest.mediaDataUrls, parsed.mediaDataUrls);
              viewer.store.set({
                slides,
                templateElementsBySlideId: {
                  ...latest.templateElementsBySlideId,
                  ...part.templateElementsBySlideId,
                },
                mediaDataUrls,
              });
              if (pictureWarmupTimer === undefined && !waiters.size &&
                  deckIndex === viewer.store.get().currentSlide + 1 &&
                  (audience || part.slides[0].transition?.type === "morph")) {
                morphPictures.prefetch(part.slides[0]);
              }
              if (mediaDataUrls !== latest.mediaDataUrls && (rangedDeck || !remaining.size)) {
                toPrepare = stagesToPrepare(viewer.store.get().currentSlide);
              }
            } catch (error) {
              if (closed) return;
              slideFailures.set(deckIndex, error);
              console.warn("PowerPoint slide could not be parsed:", error);
            } finally {
              parsingIndex = undefined;
              revokeBlobUrls(blobUrls);
              if (closed && readingWithHandler) {
                lazyHandler.dispose();
                originalDestroy();
              }
              readingWithHandler = false;
              finishWait(deckIndex);
            }
            // Fast entry reads may finish entirely within microtasks. Let input,
            // paint and teardown run before choosing another background slide.
            if (remaining.size && !closed) await scheduler.yield();
          }
        })();
      }, 0);
    }

    const presented = performance.now();

    performance.clearMeasures("ems.pptx.playback.open");

    performance.measure("ems.pptx.playback.open", {
      start: started,
      end: presented,
      detail: {
        slideIndex: effectiveIndex,
        slideCount: viewer.getSlideCount(),
        inputBytes,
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
    signal?.removeEventListener("abort", disposeWorker);
    disposeWorker();
    assets?.dispose();
    viewer.destroy();
    throw error;
  }
};
