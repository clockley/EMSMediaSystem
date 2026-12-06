import { loadPresentation, SelectedSlideSource, revokeBlobUrls } from "ooxml-ui/pptx/dom";
import { parseThumbnailSlide, thumbnailLoadOptions } from "./pptx-thumbnail-parser.mjs";

const WORKER_TIMEOUT_MS = 30_000;

function collectZoomTargets(elements, targets) {
  for (const element of elements) {
    if (element.type === "group") collectZoomTargets(element.children, targets);
    if (element.type !== "zoom") continue;
    targets.add(element.targetSlideIndex);
    for (const tile of element.summaryTargets ?? []) targets.add(tile.targetSlideIndex);
  }
}

// One worker per busy deck. Send its archive once and keep its object URLs
// alive until the frame releases the last paint/mount lease.
function workerParser(bytes, archive) {
  const worker = new Worker("pptx-thumbnail-parser-worker.min.js", {name: "ems-pptx-slide-parser"});
  let active;
  let port;
  let delivered = false;
  let disposed = false;
  function dispose(reason) {
    if (disposed) return;
    disposed = true;
    port?.close();
    worker.terminate();
    active?.reject(reason);
  }
  worker.onmessage = ({data}) => {
    if (data?.error) active?.reject(new Error(data.error));
    else active?.resolve(data);
  };
  worker.onerror = event => active?.reject(new Error(event.message || "Slide parser worker failed"));
  worker.onmessageerror = () => active?.reject(new Error("Invalid slide parser worker reply"));

  async function request(message, transfer = []) {
    if (disposed) throw new Error("Slide parser worker closed");
    const reply = Promise.withResolvers();
    active = reply;
    const timer = setTimeout(() => reply.reject(new Error("Slide parser worker timed out")), WORKER_TIMEOUT_MS);
    try {
      worker.postMessage(message, transfer);
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      active = undefined;
    }
  }

  async function open() {
    let result;
    if (archive) {
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = async ({data: {id, name}}) => {
        try {
          const part = await archive.read(name);
          if (disposed) return;
          // Range readers cache views, sometimes into a shared ZIP tail.
          const copy = new Uint8Array(part);
          port.postMessage({id, bytes: copy}, [copy.buffer]);
        } catch (error) {
          if (!disposed) port.postMessage({id, error: String(error)});
        }
      };
      result = await request({type: "open", parts: archive.parts, byteLength: archive.byteLength, port: channel.port2}, [channel.port2]);
    } else {
      result = await request({type: "open", bytes});
    }
    if (!result?.ready) throw new Error("Slide parser worker failed to open");
  }
  const ready = open();
  bytes = undefined;
  ready.catch(dispose);
  return {
    async parse(index, width) {
      await ready;
      const {loaded} = await request({type: "parse", index, width});
      if (!loaded?.slide) throw new Error("Invalid slide parser worker reply");
      delivered = true;
      return loaded;
    },
    retire() {
      // Mounted slides may still reference URLs created by this worker.
      if (!delivered) dispose();
    },
    dispose,
  };
}

export async function openThumbnailPresentation(bytes) {
  const archive = typeof bytes?.read === "function" ? bytes : null;
  const source = archive
    ? new SelectedSlideSource(Uint8Array.of(80, 75, 3, 4).buffer, {...thumbnailLoadOptions, rangeArchive: archive})
    : new SelectedSlideSource(bytes, thumbnailLoadOptions);
  const deck = await loadPresentation(source, {allowExternalImages: false});
  const primary = {parse: (index, width) => parseThumbnailSlide(deck.handler, index, deck.blobUrls, width)};
  const slides = new Array(source.totalSlideCount);
  const slidesByWidth = new Map([[0, slides]]);
  const assets = new Map();
  const pending = new Map();
  const queue = [];
  let primaryRun;
  let closed;
  let cleanup;
  let worker;
  if (source.totalSlideCount && typeof Worker === "function" && !deck.handler.thumbnailNeedsDocument()) {
    try {
      worker = workerParser(archive ? undefined : bytes, archive);
    } catch {
      // Worker construction can fail before the first request.
    }
  }
  let parser = worker ?? primary;
  let busy = false;

  async function run(job) {
    try {
      const loaded = await parser.parse(job.index, job.width);
      if (closed) return;
      loaded.slides = slidesByWidth.get(job.width);
      loaded.slides[job.index] = loaded.slide;
      assets.set(job.key, loaded);
      for (const reader of job.readers) reader.resolve(loaded);
    } catch (error) {
      if (closed) return;
      if (parser === worker) {
        worker.retire();
        if (job.readers.size) queue.unshift(job);
        else pending.delete(job.key);
        parser = primary;
        return;
      }
      for (const reader of job.readers) reader.reject(error);
    } finally {
      busy = false;
      queueMicrotask(pump);
    }
    pending.delete(job.key);
  }

  function pump() {
    if (closed || busy || !queue.length) return;
    busy = true;
    const task = run(queue.shift());
    if (parser === primary) primaryRun = task;
  }

  function loadSlide(index, signal, width) {
    const key = `${width}:${index}`;
    if (assets.has(key)) return assets.get(key);
    let job = pending.get(key);
    if (!job) {
      job = {index, width, key, readers: new Set()};
      pending.set(key, job);
      queue.push(job);
      queueMicrotask(pump);
    }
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
    ...deck, slides,
    dispose() {
      if (cleanup) return cleanup;
      closed = new DOMException("Thumbnail deck closed", "AbortError");
      worker?.dispose(closed);
      worker = undefined;
      for (const job of pending.values()) {
        for (const reader of job.readers) reader.reject(closed);
      }
      queue.length = 0;
      pending.clear();
      assets.clear();
      for (const variant of slidesByWidth.values()) variant.length = 0;
      slidesByWidth.clear();
      bytes = undefined;
      // The local decoder can still allocate URLs after its readers leave.
      // Release the handler and its URLs together once that parse has settled.
      cleanup = Promise.resolve(primaryRun).then(() => {
        try { deck.handler.dispose(); }
        finally {
          revokeBlobUrls(deck.blobUrls);
          deck.blobUrls.length = 0;
        }
      });
      return cleanup;
    },
    async getSlide(index, signal, width = 0) {
      if (closed) throw closed;
      signal?.throwIfAborted();
      if (!Number.isInteger(index) || index < 0 || index >= slides.length)
        throw new RangeError(`Slide ${index} does not exist`);
      if (!slidesByWidth.has(width)) slidesByWidth.set(width, new Array(slides.length));
      const loaded = await loadSlide(index, signal, width);
      if (closed) throw closed;
      signal?.throwIfAborted();
      const targets = new Set();
      collectZoomTargets(loaded.slide.elements, targets);
      for (const target of targets) {
        if (Number.isInteger(target) && target >= 0 && target < slides.length) {
          await loadSlide(target, signal, width);
          if (closed) throw closed;
          signal?.throwIfAborted();
        }
      }
      archive?.check();
      return loaded;
    },
  };
}
