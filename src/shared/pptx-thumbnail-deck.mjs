import { loadPresentation, SelectedSlideSource, revokeBlobUrls } from "ooxml-ui/pptx/dom";
import { isDeferredPowerPointUrlSource, openPowerPointSource } from "./pptx-range-reader.mjs";
import { parseDeckSlide } from "./pptx-slide-parser.mjs";
import { documentSlideAssets, openSlideWorker } from "./pptx-slide-worker.mjs";

function collectZoomTargets(elements, targets) {
  for (const element of elements) {
    if (element.type === "group") collectZoomTargets(element.children, targets);
    if (element.type !== "zoom") continue;
    targets.add(element.targetSlideIndex);
    for (const tile of element.summaryTargets ?? []) targets.add(tile.targetSlideIndex);
  }
}

export async function openThumbnailPresentation(bytes, openingSignal, { preferWorkerOpen = false } = {}) {
  openingSignal?.throwIfAborted();
  let deferredUrl = isDeferredPowerPointUrlSource(bytes) ? bytes : null;
  let archive = !deferredUrl && typeof bytes?.read === "function" ? bytes : null;
  let documentAssets = null;
  const ensureDocumentAssets = () => (documentAssets ??= documentSlideAssets({signal: openingSignal}));
  let localDeck = null;
  let localDeckPromise = null;
  let worker;
  let workerMeta = null;

  async function loadLocalDeck() {
    if (localDeck) return localDeck;
    localDeckPromise ??= (async () => {
      if (deferredUrl && !archive && bytes === deferredUrl) {
        const resolved = await openPowerPointSource(deferredUrl.emsMediaUrl, openingSignal);
        openingSignal?.throwIfAborted();
        if (typeof resolved?.read === "function") archive = resolved;
        else bytes = resolved;
      }
      // Use the yielding archive reader for the document fallback.
      const options = {slideIndices: [], allowExternalImages: false, thumbnailOnly: true, ...ensureDocumentAssets().options};
      const source = archive
        ? new SelectedSlideSource(Uint8Array.of(80, 75, 3, 4).buffer, {...options, rangeArchive: archive})
        : new SelectedSlideSource(bytes, options);
      const loaded = await loadPresentation(source, {allowExternalImages: false}).catch(error => {
        documentAssets?.dispose();
        throw error;
      });
      loaded._totalSlideCount = source.totalSlideCount ?? loaded.slides.length;
      localDeck = loaded;
      return loaded;
    })();
    return localDeckPromise;
  }

  if (preferWorkerOpen && typeof Worker === "function") {
    await Promise.resolve();
    openingSignal?.throwIfAborted();
    let candidateWorker;
    const abortCandidate = () => candidateWorker?.dispose(openingSignal?.reason);
    try {
      candidateWorker = openSlideWorker(
        deferredUrl || archive ? undefined : bytes,
        deferredUrl ?? archive,
        "thumbnail",
      );
      openingSignal?.addEventListener("abort", abortCandidate, {once: true});
      const opened = await candidateWorker.ready;
      openingSignal?.throwIfAborted();
      if (opened?.deck) {
        worker = candidateWorker;
        workerMeta = opened.deck;
      } else {
        candidateWorker.dispose();
      }
    } catch {
      candidateWorker?.dispose();
      openingSignal?.throwIfAborted();
    } finally {
      openingSignal?.removeEventListener("abort", abortCandidate);
    }
  }

  let deck;
  let totalSlideCount;
  if (workerMeta) {
    totalSlideCount = workerMeta.totalSlideCount;
    const lazyBlobUrls = [];
    const lazyHandler = {
      loadAdditionalSlides: async (indices) => (await loadLocalDeck()).handler.loadAdditionalSlides(indices),
      getMediaArrayBuffer: async (...args) => (await loadLocalDeck()).handler.getMediaArrayBuffer(...args),
      getImageData: async (...args) => (await loadLocalDeck()).handler.getImageData(...args),
      dispose() {
        localDeck?.handler.dispose();
      },
    };
    deck = {
      ...workerMeta,
      handler: lazyHandler,
      blobUrls: lazyBlobUrls,
    };
  } else {
    deck = await loadLocalDeck();
    totalSlideCount = deck._totalSlideCount;
  }

  function disposeHandler() {
    const activeDeck = localDeck ?? deck;
    try { activeDeck?.handler?.dispose(); }
    finally {
      if (localDeck && localDeck !== deck) {
        revokeBlobUrls(localDeck.blobUrls);
        localDeck.blobUrls.length = 0;
      }
      if (deck?.blobUrls) {
        revokeBlobUrls(deck.blobUrls);
        deck.blobUrls.length = 0;
      }
    }
  }
  if (openingSignal?.aborted) {
    worker?.dispose(openingSignal.reason);
    disposeHandler();
    openingSignal.throwIfAborted();
  }
  const primary = {
    async parse(index, width) {
      const fallbackDeck = localDeck ?? (workerMeta ? await loadLocalDeck() : deck);
      return parseDeckSlide(fallbackDeck.handler, index, fallbackDeck.blobUrls, width);
    },
  };
  const slides = new Array(totalSlideCount);
  const slidesByWidth = new Map([[0, slides]]);
  const assets = new Map();
  const pending = new Map();
  const queue = [];
  let primaryRun;
  let closed;
  let cleanup;
  if (!worker && totalSlideCount && typeof Worker === "function" && !localDeck?.handler?.thumbnailNeedsDocument?.()) {
    try {
      worker = openSlideWorker(archive ? undefined : bytes, archive, "thumbnail");
    } catch {
      // Worker construction can fail before the first request.
    }
  }
  let parser = worker ?? primary;
  let parsing;
  function releaseParser(job) {
    if (parsing !== job) return;
    parsing = undefined;
    queueMicrotask(pump);
  }

  function promoteSlide(index, width, priority) {
    const job = pending.get(width + ":" + index);
    if (!job || priority <= job.priority) return;
    job.priority = priority;
    if (queue.includes(job)) queue.sort((a, b) => b.priority - a.priority);
    else worker?.promote(index, width, priority);
  }

  async function run(job, selected) {
    try {
      const loaded = await selected.parse(job.index, job.width, () => releaseParser(job), job.priority);
      if (closed) return;
      loaded.slides = slidesByWidth.get(job.width);
      loaded.slides[job.index] = loaded.slide;
      assets.set(job.key, loaded);
      for (const reader of job.readers) reader.resolve(loaded);
    } catch (error) {
      if (closed) return;
      if (selected === worker) {
        worker.retire();
        if (job.readers.size) queue.unshift(job);
        else pending.delete(job.key);
        parser = primary;
        queueMicrotask(pump);
        return;
      }
      for (const reader of job.readers) reader.reject(error);
    } finally {
      releaseParser(job);
    }
    pending.delete(job.key);
  }

  function pump() {
    if (closed || parsing || !queue.length) return;
    parsing = queue.shift();
    const task = run(parsing, parser);
    if (parser === primary) primaryRun = task;
  }

  function loadSlide(index, signal, width, priority) {
    const key = `${width}:${index}`;
    if (assets.has(key)) return assets.get(key);
    let job = pending.get(key);
    if (!job) {
      job = {index, width, key, priority, readers: new Set()};
      pending.set(key, job);
      queue.push(job);
      queue.sort((a, b) => b.priority - a.priority);
      queueMicrotask(pump);
    } else promoteSlide(index, width, priority);
    return new Promise((resolve, reject) => {
      const reader = {
        resolve(value) { detach(); resolve(value); },
        reject(error) { detach(); reject(error); },
      };
      function detach() {
        job.readers.delete(reader);
        signal?.removeEventListener("abort", abort);
      }
      function abort() {
        reader.reject(signal.reason);
        if (job.readers.size) return;
        const position = queue.indexOf(job);
        if (position >= 0) {
          queue.splice(position, 1);
          pending.delete(key);
        }
      }
      job.readers.add(reader);
      signal?.addEventListener("abort", abort, {once: true});
    });
  }

  return {
    ...deck, slides, promoteSlide,
    dispose() {
      if (cleanup) return cleanup;
      closed = new DOMException("Thumbnail deck closed", "AbortError");
      worker?.dispose(closed);
      worker = undefined;
      parser = undefined;
      archive = undefined;
      documentAssets?.dispose();
      for (const job of pending.values()) {
        for (const reader of job.readers) reader.reject(closed);
      }
      queue.length = 0;
      pending.clear();
      assets.clear();
      for (const variant of slidesByWidth.values()) variant.length = 0;
      slidesByWidth.clear();
      deferredUrl = null;
      bytes = undefined;
      // The local decoder can still allocate URLs after its readers leave.
      // Release the handler and its URLs together once that parse has settled.
      cleanup = Promise.allSettled([primaryRun, localDeckPromise]).then(disposeHandler);
      return cleanup;
    },
    async getSlide(index, signal, width = 0, priority = 0) {
      if (closed) throw closed;
      signal?.throwIfAborted();
      if (!Number.isInteger(index) || index < 0 || index >= slides.length)
        throw new RangeError(`Slide ${index} does not exist`);
      if (!slidesByWidth.has(width)) slidesByWidth.set(width, new Array(slides.length));
      const loaded = await loadSlide(index, signal, width, priority);
      if (closed) throw closed;
      signal?.throwIfAborted();
      const targets = new Set();
      collectZoomTargets(loaded.slide.elements, targets);
      for (const target of targets) {
        if (Number.isInteger(target) && target >= 0 && target < slides.length) {
          await loadSlide(target, signal, width, priority);
          if (closed) throw closed;
          signal?.throwIfAborted();
        }
      }
      archive?.check();
      return loaded;
    },
  };
}
