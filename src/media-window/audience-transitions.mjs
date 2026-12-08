// Chromium paints the audience planes into GPU textures. Alerts remain sibling
// DOM overlays above #audienceProgram so ticker and nursery chips never become
// part of a frozen outgoing frame.
import { evaluateTransitionWeights } from "../shared/app-media-utils.mjs";
import {
  AUDIENCE_TRANSITION_EFFECT_INDEX,
  createWebGLBackend,
  isEmptyHoldLayer,
} from "./audience-webgl-backend.mjs";

export { AUDIENCE_TRANSITION_EFFECT_INDEX };
const effectIndex = AUDIENCE_TRANSITION_EFFECT_INDEX;
const FIRST_FRAME_WAIT_MS = 1500;

function createPptxWorker(source, name) {
  const url = URL.createObjectURL(new Blob([`
    let surface, ctx;
    self.onmessage = ({data: {canvas, snapshot, warm, id}}) => {
      let bitmap;
      try {
        if (canvas) { surface = canvas; ctx = surface.getContext("2d"); return; }
        ctx.drawElementImage(snapshot, 0, 0, surface.width, surface.height);
        bitmap = surface.transferToImageBitmap();
        if (warm) self.postMessage({warmed: true});
        else self.postMessage({id, bitmap}, [bitmap]);
      } catch (error) { self.postMessage({id, error: String(error)}); }
      finally { bitmap?.close(); snapshot?.close(); }
    };`], {type: "text/javascript"}));
  let worker;
  try {
    worker = new Worker(url, {name});
    const canvas = source.transferControlToOffscreen();
    worker.postMessage({canvas}, [canvas]);
    return worker;
  } catch (error) {
    worker?.terminate();
    throw error;
  } finally { URL.revokeObjectURL(url); }
}

// Each transferable snapshot must be replayed on its own capture canvas.
function createPptxRasterWarmup(anchorSource, isCurrent, onFailure) {
  const quietMs = 40;
  let urls = [];
  const attempted = new Set();
  let image, timer, timeout, source, worker;
  let disposed = false;
  let busy = false;
  let ready = false;
  let lastLivePaint = performance.now();

  function currentSize() {
    return {
      width: typeof anchorSource.getWidth === "function" ? anchorSource.getWidth() : anchorSource.width,
      height: typeof anchorSource.getHeight === "function" ? anchorSource.getHeight() : anchorSource.height,
      cssText: anchorSource.style?.cssText ?? "position:absolute;inset:0;width:100%;height:100%",
      anchor: anchorSource.anchor ?? anchorSource,
    };
  }

  function removeImage() {
    clearTimeout(timer);
    if (image) {
      image.onload = image.onerror = null;
      image.removeAttribute("src");
      image.remove();
      image = undefined;
    }
    ready = false;
  }
  function requestWarmPaint() {
    clearTimeout(timer);
    const delay = quietMs - (performance.now() - lastLivePaint);
    timer = setTimeout(() => source?.requestPaint(), Math.max(0, Math.ceil(delay)));
  }
  function startWorker() {
    const { width, height, cssText, anchor } = currentSize();
    if (!width || !height) return false;
    source = document.createElement("canvas");
    source.setAttribute("content", "drawable");
    source.style.cssText = cssText;
    source.width = width;
    source.height = height;
    anchor.before(source);
    worker = createPptxWorker(source, "ems-audience-pptx-warmup");
    worker.onerror = event => { event.preventDefault(); fail(); };
    worker.onmessageerror = fail;
    worker.onmessage = ({data}) => {
      if (!worker || !isCurrent()) return;
      if (!data.warmed) return fail();
      clearTimeout(timeout);
      busy = false;
      nextImage();
    };
    source.onpaint = paint;
    return true;
  }
  function nextImage() {
    if (disposed || image || busy) return;
    const url = urls.find(url => !attempted.has(url));
    if (!url) return;
    if (!worker) {
      try {
        if (!startWorker()) return;
      } catch { fail(); return; }
    }
    image = new Image();
    image.setAttribute("drawable", "");
    image.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:fill";
    image.onload = () => {
      ready = true;
      requestWarmPaint();
    };
    image.onerror = () => {
      attempted.add(url);
      removeImage();
      nextImage();
    };
    image.src = url;
    source.append(image);
  }
  function resetWorker() {
    removeImage();
    clearTimeout(timeout);
    busy = false;
    worker?.terminate();
    worker = undefined;
    if (source) {
      source.onpaint = null;
      source.remove();
      source = undefined;
    }
  }
  function dispose() {
    disposed = true;
    urls = [];
    attempted.clear();
    resetWorker();
  }
  function fail() {
    if (disposed) return;
    dispose();
    onFailure();
  }
  function paint() {
    if (!ready || busy || !isCurrent()) return;
    if (performance.now() - lastLivePaint < quietMs) {
      requestWarmPaint();
      return;
    }
    let snapshot;
    try {
      snapshot = source.captureElementImage(image);
      worker.postMessage({snapshot, warm: true}, [snapshot]);
      busy = true;
      attempted.add(image.src);
      removeImage();
      timeout = setTimeout(fail, 5000);
    } catch {
      snapshot?.close();
      fail();
    }
  }
  return {
    set(nextUrls) {
      if (disposed) return;
      urls = nextUrls;
      for (const url of attempted) if (!urls.includes(url)) attempted.delete(url);
      if (image && !urls.includes(image.src)) removeImage();
      nextImage();
    },
    resize() {
      if (disposed || !source) return;
      const { width, height } = currentSize();
      if (width === source.width && height === source.height) return;
      resetWorker();
      if (width && height) nextImage();
    },
    livePaint() {
      lastLivePaint = performance.now();
      if (ready) requestWarmPaint();
    },
    dispose,
  };
}

function planeHasActiveVideo(layer) {
  if (typeof layer?.querySelectorAll !== "function") return false;
  for (const video of layer.querySelectorAll("video")) {
    if (video.hidden || video.style?.display === "none") continue;
    const hasSource = Boolean(
      video.srcObject ||
      video.currentSrc ||
      video.src ||
      video.getAttribute?.("src"),
    );
    if (hasSource) return true;
  }
  return false;
}

function resolveWorkerModuleUrl() {
  const filename = import.meta.url.endsWith(".min.mjs")
    ? "./audience-transitions-worker.min.mjs"
    : "./audience-transitions-worker.mjs";
  return new URL(filename, import.meta.url);
}

async function createOffscreenAudienceTransitions(canvas, planeEntries, pptx, onError, worker) {
  let take = null;
  let takeSeq = 0;
  let lastSubmittedBlendId = 0;
  let sized = false;
  let sizedWidth = 0;
  let sizedHeight = 0;
  let presented = false;
  let displayedBlend = false;
  let verified = false;
  let stopped = false;
  let lost = false;
  let uploadedShowHold = false;
  const dirtyPlanes = new Set();
  const picturesByHost = new WeakMap();
  const failedWarmups = new WeakSet();
  let warmupHost = null;
  let warmup = null;

  const initialWidth = Math.max(1, Math.round((canvas.clientWidth || 1) * (globalThis.devicePixelRatio || 1)));
  const initialHeight = Math.max(1, Math.round((canvas.clientHeight || 1) * (globalThis.devicePixelRatio || 1)));
  canvas.width = initialWidth;
  canvas.height = initialHeight;
  const offscreen = canvas.transferControlToOffscreen();
  sizedWidth = initialWidth;
  sizedHeight = initialHeight;
  Object.defineProperties(canvas, {
    width: { get: () => sizedWidth, configurable: true },
    height: { get: () => sizedHeight, configurable: true },
    _emsOffscreenWorker: { value: true, configurable: true },
    _emsContextLoss: {
      value: {
        loseContext: () => worker.postMessage({ type: "loseContext" }),
        restoreContext: () => worker.postMessage({ type: "restoreContext" }),
      },
      configurable: true,
    },
  });

  function disposeWarmup() {
    warmup?.dispose();
    warmup = null;
    warmupHost = null;
  }

  function syncWarmupForHost(host) {
    if (!host || pptx?.style.display !== "flex" || pptx.firstElementChild !== host) {
      disposeWarmup();
      return;
    }
    if (warmupHost && warmupHost !== host) disposeWarmup();
    if (failedWarmups.has(host)) return;
    const urls = picturesByHost.get(host) ?? [];
    if (!urls.length) {
      disposeWarmup();
      return;
    }
    warmupHost = host;
    warmup ??= createPptxRasterWarmup(
      {
        getWidth: () => sizedWidth,
        getHeight: () => sizedHeight,
        style: { cssText: "position:absolute;inset:0;width:100%;height:100%" },
        anchor: canvas,
      },
      () => !stopped && !lost && sized && pptx?.style.display === "flex" && pptx.firstElementChild === host,
      () => {
        failedWarmups.add(host);
        picturesByHost.delete(host);
        if (warmupHost === host) {
          warmup = null;
          warmupHost = null;
        }
      },
    );
    warmup.set(urls);
  }

  function markAllDirty() {
    for (const [, name] of planeEntries) dirtyPlanes.add(name);
  }
  markAllDirty();

  let resolveFirstFrame;
  let rejectFirstFrame;
  const firstFrame = new Promise((resolve, reject) => {
    resolveFirstFrame = resolve;
    rejectFirstFrame = reject;
  });

  function stop(error) {
    if (stopped) return;
    stopped = true;
    disposeWarmup();
    canvas.onpaint = null;
    try { worker.postMessage({ type: "dispose" }); } catch {}
    worker.terminate();
    rejectFirstFrame(error);
    if (verified) onError(error);
  }

  worker.onerror = event => {
    event.preventDefault?.();
    stop(new Error(event.message || "WebGL audience worker failed"));
  };
  worker.onmessageerror = () => stop(new Error("WebGL audience worker message failed"));
  worker.onmessage = ({ data }) => {
    if (!data || stopped) return;
    if (data.type === "firstFrame") {
      if (!verified) {
        verified = true;
        resolveFirstFrame();
      }
      return;
    }
    if (data.type === "settled") {
      if (data.id === lastSubmittedBlendId && (!take || take.painted)) {
        displayedBlend = false;
      }
      if (take && take.id === data.id && take.painted) {
        take = null;
      }
      return;
    }
    if (data.type === "contextlost") {
      lost = true;
      disposeWarmup();
      take = null;
      presented = false;
      displayedBlend = false;
      uploadedShowHold = false;
      if (typeof Event === "function" && typeof canvas.dispatchEvent === "function") {
        canvas.dispatchEvent(new Event("webglcontextlost"));
      }
      if (verified && !stopped) onError(new Error("WebGL context lost"));
      return;
    }
    if (data.type === "contextrestored") {
      sized = false;
      lost = false;
      displayedBlend = false;
      uploadedShowHold = false;
      markAllDirty();
      if (typeof Event === "function" && typeof canvas.dispatchEvent === "function") {
        canvas.dispatchEvent(new Event("webglcontextrestored"));
      }
      canvas.requestPaint();
      return;
    }
    if (data.type === "error") {
      stop(new Error(data.message || "WebGL transition rendering failed"));
    }
  };

  worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);

  canvas.onpaint = event => {
    if (event?.changedElements) {
      for (const [layer, name] of planeEntries) {
        if (event.changedElements.includes(layer)) dirtyPlanes.add(name);
      }
    } else {
      markAllDirty();
    }
    if (stopped || lost || (take && !take.ready)) return;
    try {
      const width = Math.round(canvas.clientWidth * devicePixelRatio);
      const height = Math.round(canvas.clientHeight * devicePixelRatio);
      if (!width || !height) {
        disposeWarmup();
        return;
      }
      const resized = !sized || width !== sizedWidth || height !== sizedHeight;
      let resizePayload = null;
      if (resized) {
        sizedWidth = width;
        sizedHeight = height;
        sized = true;
        presented = false;
        take = null;
        displayedBlend = false;
        uploadedShowHold = false;
        markAllDirty();
        for (const [layer] of planeEntries) {
          canvas.updateElementGeometry(layer, { canvasTransform: new DOMMatrix() });
        }
        warmup?.resize();
        resizePayload = { width, height };
      }
      if (pptx?.style.display === "flex" && pptx.firstElementChild) {
        syncWarmupForHost(pptx.firstElementChild);
      } else if (warmup) {
        disposeWarmup();
      }
      const planes = [];
      const transfer = [];
      try {
        for (const [layer, name] of planeEntries) {
          if (!dirtyPlanes.has(name)) continue;
          dirtyPlanes.delete(name);
          if (name === "foreground") warmup?.livePaint();
          const emptyHold = name === "hold" && isEmptyHoldLayer(layer);
          if (emptyHold && !uploadedShowHold) continue;
          const snapshot = canvas.captureElementImage(layer);
          if (name === "hold") uploadedShowHold = !emptyHold;
          planes.push({ name, snapshot, emptyHold });
          transfer.push(snapshot);
        }
        const startingTake = take && !take.painted;
        if (!resizePayload && !startingTake && take?.painted && !planes.length) return;
        let takePayload = null;
        if (startingTake) {
          take.painted = true;
          takePayload = {
            id: take.id,
            effect: take.effect,
            durationMs: take.durationMs,
            easing: take.easing,
            ramp: take.ramp,
            mirrorEasing: take.mirrorEasing,
            lock: take.lock,
            sharedLiveBackground: take.sharedLiveBackground,
          };
          if (take.durationMs > 0) {
            lastSubmittedBlendId = take.id;
            displayedBlend = true;
          } else {
            displayedBlend = false;
            take = null;
          }
        }
        presented = true;
        worker.postMessage(
          { type: "paint", resize: resizePayload, planes, take: takePayload },
          transfer,
        );
      } catch (postError) {
        for (const entry of planes) {
          try { entry.snapshot?.close?.(); } catch {}
        }
        throw postError;
      }
    } catch (error) {
      stop(error);
    }
  };

  const timeout = setTimeout(
    () => stop(new Error("WebGL audience output did not render its first frame")),
    FIRST_FRAME_WAIT_MS * 2,
  );
  try {
    canvas.requestPaint();
    await firstFrame;
  } finally {
    clearTimeout(timeout);
  }

  function createRevealHandle(next) {
    const reveal = () => {
      if (stopped || take !== next) return;
      next.ready = true;
      canvas.requestPaint();
    };
    reveal.cancel = () => {
      if (stopped || take !== next) return;
      take = null;
      displayedBlend = false;
      worker.postMessage({ type: "pause", clearTake: true });
      canvas.requestPaint();
    };
    return reveal;
  }

  return {
    get hasUnpaintedBackground() {
      return Boolean(take && !take.painted && !take.sharedLiveBackground);
    },
    preparePptxPictures(host, urls) {
      if (stopped || pptx?.firstElementChild !== host || failedWarmups.has(host)) return;
      picturesByHost.set(host, urls);
      if (sized) syncWarmupForHost(host);
    },
    releasePptxHost(host) {
      picturesByHost.delete(host);
      if (warmupHost === host) disposeWarmup();
    },
    cut() {
      if (stopped || lost) return;
      markAllDirty();
      displayedBlend = false;
      take = { id: ++takeSeq, effect: "none", durationMs: 0, lock: false, ready: true, painted: false };
      worker.postMessage({ type: "pause", clearTake: true });
      canvas.requestPaint();
    },
    invalidate() {
      if (stopped || lost) return;
      markAllDirty();
      if (take && !take.ready) return;
      if (take) take.painted = false;
      canvas.requestPaint();
    },
    hold() {
      if (stopped || lost || !presented) return;
      const next = {
        id: ++takeSeq,
        effect: "none",
        durationMs: 0,
        lock: false,
        sharedLiveBackground: false,
        ready: false,
        painted: false,
      };
      take = next;
      worker.postMessage({ type: "pause", clearTake: false });
      return createRevealHandle(next);
    },
    begin(transition = {}, lockOptions = false) {
      if (stopped || lost) return;
      worker.postMessage({ type: "pause", clearTake: false });
      if (!presented) return;
      const effect = transition?.effect;
      let durationMs = Number(transition?.durationMs) || 0;
      if (!(effect in effectIndex)) durationMs = 0;
      const opts = typeof lockOptions === "object" && lockOptions !== null
        ? lockOptions
        : { lockBackground: Boolean(lockOptions || transition?.lockBackground), sharedLiveBackground: Boolean(lockOptions) };
      const wantLock = Boolean(opts.lockBackground || transition?.lockBackground);
      const wantShared = Boolean(opts.sharedLiveBackground);
      const lock = Boolean(wantLock && !displayedBlend);
      const sharedLiveBackground = Boolean(wantShared && lock);
      const id = ++takeSeq;
      worker.postMessage({
        type: "begin",
        id,
        durationMs,
        wantLock,
        wantShared,
      });
      const next = {
        id,
        effect,
        durationMs,
        easing: transition?.easing,
        ramp: transition?.ramp,
        mirrorEasing: Boolean(transition?.mirrorEasing),
        lock,
        sharedLiveBackground,
        ready: false,
        painted: false,
      };
      take = next;
      return createRevealHandle(next);
    },
  };
}

export async function createAudienceTransitions(onError, options = {}) {
  const background = document.getElementById("audienceBackground");
  const foreground = document.getElementById("audienceForeground");
  const hold = document.getElementById("audienceHold");
  if (!background || !foreground) throw new Error("Audience rendering layers are missing");
  const planeEntries = [
    [background, "background"],
    [foreground, "foreground"],
    ...(hold ? [[hold, "hold"]] : []),
  ];
  const canvas = document.createElement("canvas");
  canvas.id = "audienceProgram";
  canvas.setAttribute("content", "drawable");
  background.before(canvas);
  for (const [layer] of planeEntries) {
    layer.setAttribute("drawable", "");
    canvas.moveBefore(layer, null);
  }
  if (!canvas.requestPaint) throw new Error("WebGL audience layer painting is unavailable");
  const pptx = document.getElementById("pptxCanvas");

  if (
    options?.offscreen !== false &&
    typeof canvas.transferControlToOffscreen === "function" &&
    typeof canvas.captureElementImage === "function" &&
    typeof Worker === "function"
  ) {
    // DedicatedWorkerGlobalScope OffscreenCanvas bypasses Document WebGL
    // preferences (such as BrowserWindow webPreferences.webgl = false). Verify
    // document-level WebGL + ElementImage support on a detached canvas first.
    const probeCanvas = document.createElement("canvas");
    const probeGl =
      probeCanvas.getContext?.("webgl2") || probeCanvas.getContext?.("webgl");
    if (!probeGl || typeof probeGl.texElementSubImage2D !== "function") {
      throw new Error("WebGL element textures are unavailable");
    }
    if (probeCanvas !== canvas) {
      probeGl.getExtension?.("WEBGL_lose_context")?.loseContext?.();
    }
    let offscreenWorker = null;
    try {
      offscreenWorker = new Worker(resolveWorkerModuleUrl(), {
        name: "ems-audience-webgl",
        type: "module",
      });
    } catch {
      offscreenWorker = null;
    }
    if (offscreenWorker) {
      return createOffscreenAudienceTransitions(canvas, planeEntries, pptx, onError, offscreenWorker);
    }
  }

  let backend = createWebGLBackend(canvas);
  let take = null;
  let frame = 0;
  let sized = false;
  let presented = false;
  let fromLivePlanes = false;
  let displayedBlend = false;
  let verified = false;
  let stopped = false;
  let lost = false;
  const dirtyPlanes = new Set();
  const textCanvas = document.getElementById("textCanvas");
  // ElementImage must be replayed on the canvas that captured it. Keep static
  // and slide planes in persistent transferable capture canvases and upload
  // their finished ImageBitmaps without tearing down workers across takes.
  // moveBefore preserves iframes, media elements, and active slide builds.
  const picturesByHost = new WeakMap();
  const failedWarmups = new WeakSet();
  const failedRasters = new WeakSet();
  const failedPlaneRasters = new Set();
  const planeRasters = new Map();

  function releasePlaneRaster(name) {
    const raster = planeRasters.get(name);
    if (!raster) return;
    planeRasters.delete(name);
    raster.warmup?.dispose();
    raster.warmup = undefined;
    raster.firstBitmap?.close();
    raster.firstBitmap = undefined;
    clearTimeout(raster.timeout);
    raster.source.onpaint = null;
    raster.worker.terminate();
    canvas.moveBefore(raster.layer, raster.source);
    raster.source.remove();
    dirtyPlanes.add(name);
  }

  function releaseAllPlaneRasters() {
    for (const name of [...planeRasters.keys()]) releasePlaneRaster(name);
  }

  function invalidatePlaneRastersForTake(sharedBackground = false) {
    for (const [name, raster] of planeRasters.entries()) {
      const skipCleanSharedBg = sharedBackground && name === "background" && !dirtyPlanes.has("background");
      raster.invalidate(!skipCleanSharedBg);
    }
  }

  function setRasterPictures(raster, urls) {
    if (!urls.length) {
      raster.warmup?.dispose();
      raster.warmup = undefined;
      return;
    }
    raster.warmup ??= createPptxRasterWarmup(raster.source, raster.isCurrent, () => {
      if (raster.host) {
        failedWarmups.add(raster.host);
        picturesByHost.delete(raster.host);
      }
      raster.warmup = undefined;
    });
    raster.warmup.set(urls);
  }

  function shouldRasterPlane(layer, name) {
    if (options?.planeWorkers === false || !canvas.captureElementImage || typeof Worker !== "function") {
      return false;
    }
    if (failedPlaneRasters.has(name)) return false;
    if (name === "foreground") {
      if (pptx?.style.display === "flex") {
        const host = pptx.firstElementChild;
        return Boolean(host && !failedRasters.has(host));
      }
      if (typeof layer.querySelectorAll !== "function") return false;
      const textVisible = !textCanvas || textCanvas.style?.display !== "none";
      return textVisible && !planeHasActiveVideo(layer);
    }
    if (typeof layer.querySelectorAll !== "function") return false;
    if (name === "hold") {
      const emptyHold = isEmptyHoldLayer(layer);
      if (emptyHold && !backend.showHold) return false;
      return !planeHasActiveVideo(layer);
    }
    return !planeHasActiveVideo(layer);
  }

  function ensurePlaneRaster(layer, name, width, height) {
    const activePptxHost = name === "foreground" && pptx?.style.display === "flex"
      ? pptx.firstElementChild
      : null;
    const existing = planeRasters.get(name);
    if (existing) {
      if (existing.host !== activePptxHost) {
        existing.warmup?.dispose();
        existing.warmup = undefined;
        existing.host = activePptxHost;
        existing.invalidate();
        if (activePptxHost && !failedWarmups.has(activePptxHost)) {
          setRasterPictures(existing, picturesByHost.get(activePptxHost) ?? []);
        }
      }
      return existing;
    }
    let worker;
    const source = document.createElement("canvas");
    source.setAttribute("content", "drawable");
    source.setAttribute("drawable", "");
    source.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
    source.width = width;
    source.height = height;
    const workerName = name === "foreground" && activePptxHost
      ? "ems-audience-pptx-raster"
      : `ems-audience-${name}-raster`;
    try {
      worker = createPptxWorker(source, workerName);
      layer.before(source);
      source.moveBefore(layer, null);
      let busy = false;
      let pending = false;
      let nextId = 0;
      let inFlightId = 0;
      let minValidId = 1;
      const raster = {
        name,
        layer,
        source,
        worker,
        isCurrent,
        host: activePptxHost,
        awaitingFirst: true,
        firstBitmap: undefined,
        timeout: undefined,
        paintRequested: false,
        warmup: undefined,
        invalidate(requireFirst = true) {
          this.firstBitmap?.close();
          this.firstBitmap = undefined;
          minValidId = nextId + 1;
          this.awaitingFirst = requireFirst;
          this.paintRequested = false;
          if (requireFirst) pending = true;
          clearTimeout(this.timeout);
          this.timeout = undefined;
        },
        requestCapture() {
          if (this.paintRequested || this.firstBitmap) return;
          this.paintRequested = true;
          pending = true;
          armTimeout();
          source.requestPaint();
        },
      };
      planeRasters.set(name, raster);

      function isCurrent() {
        if (planeRasters.get(name)?.worker !== worker) return false;
        if (raster.host) {
          if (pptx?.style.display === "flex" && pptx.firstElementChild === raster.host) return true;
          releasePlaneRaster(name);
          canvas.requestPaint();
          return false;
        }
        if (shouldRasterPlane(layer, name)) return true;
        releasePlaneRaster(name);
        canvas.requestPaint();
        return false;
      }

      const fail = error => {
        if (planeRasters.get(name)?.worker !== worker) return;
        console.warn(`Audience ${name} raster failed`, String(error?.message ?? error));
        if (raster.host) failedRasters.add(raster.host);
        else failedPlaneRasters.add(name);
        releasePlaneRaster(name);
        canvas.requestPaint();
      };

      const armTimeout = () => {
        clearTimeout(raster.timeout);
        raster.timeout = setTimeout(() => fail(new Error(`Audience ${name} raster timed out`)), 5000);
      };

      worker.onmessageerror = fail;
      worker.onerror = event => {
        event.preventDefault();
        fail(event);
      };
      worker.onmessage = ({data: {id, bitmap, error}}) => {
        if (!bitmap) return fail(error);
        if (!isCurrent()) {
          bitmap.close();
          return;
        }
        const replyId = id ?? inFlightId;
        clearTimeout(raster.timeout);
        raster.timeout = undefined;
        if (replyId < minValidId) {
          bitmap.close();
          busy = false;
          if (pending) {
            raster.paintRequested = true;
            armTimeout();
            source.requestPaint();
          }
          return;
        }
        if (raster.awaitingFirst) {
          // Commit all dirty planes together in the next program paint. Keep
          // capture busy until then so at most one bitmap needs ownership.
          raster.firstBitmap?.close();
          raster.firstBitmap = bitmap;
          raster.paintRequested = false;
          canvas.requestPaint();
          return;
        }
        try {
          busy = false;
          const emptyHold = name === "hold" && isEmptyHoldLayer(layer);
          backend.uploadBitmap(bitmap, name, emptyHold);
          dirtyPlanes.delete(name);
          draw();
          if (pending) {
            armTimeout();
            source.requestPaint();
          }
        } catch (error) { fail(error); }
        finally { bitmap.close(); }
      };

      raster.commitFirst = () => {
        const bitmap = raster.firstBitmap;
        raster.firstBitmap = undefined;
        try {
          const emptyHold = name === "hold" && isEmptyHoldLayer(layer);
          backend.uploadBitmap(bitmap, name, emptyHold);
          dirtyPlanes.delete(name);
        } catch (error) {
          fail(error);
          return false;
        } finally {
          bitmap.close();
        }
        raster.awaitingFirst = false;
        raster.paintRequested = false;
        busy = false;
        if (pending) {
          armTimeout();
          source.requestPaint();
        }
        return true;
      };

      source.onpaint = event => {
        if (!isCurrent()) return;
        if (!pending && event?.changedElements && !event.changedElements.includes(layer)) {
          return;
        }
        raster.warmup?.livePaint();
        if (busy) { pending = true; return; }
        pending = false;
        raster.paintRequested = false;
        let snapshot;
        try {
          snapshot = source.captureElementImage(layer);
          const id = ++nextId;
          inFlightId = id;
          worker.postMessage({id, snapshot}, [snapshot]);
          busy = true;
          armTimeout();
        } catch (error) { snapshot?.close(); fail(error); }
      };

      if (activePptxHost && !failedWarmups.has(activePptxHost)) {
        setRasterPictures(raster, picturesByHost.get(activePptxHost) ?? []);
      }
      raster.requestCapture();
      return raster;
    } catch (error) {
      if (activePptxHost) failedRasters.add(activePptxHost);
      else failedPlaneRasters.add(name);
      if (planeRasters.has(name)) { releasePlaneRaster(name); canvas.requestPaint(); }
      else { worker?.terminate(); source.remove(); }
      console.warn(`Audience ${name} raster unavailable`, String(error));
      return null;
    }
  }

  function markAllDirty() {
    for (const [, name] of planeEntries) dirtyPlanes.add(name);
  }
  markAllDirty();
  let resolveFirstFrame;
  let rejectFirstFrame;
  const firstFrame = new Promise((resolve, reject) => {
    resolveFirstFrame = resolve;
    rejectFirstFrame = reject;
  });
  function stop(error) {
    if (stopped) return;
    stopped = true;
    releaseAllPlaneRasters();
    cancelAnimationFrame(frame);
    canvas.onpaint = null;
    rejectFirstFrame(error);
    if (verified) onError(error);
  }

  canvas.addEventListener("webglcontextlost", event => {
    event.preventDefault();
    lost = true;
    releaseAllPlaneRasters();
    take = null;
    presented = false;
    cancelAnimationFrame(frame);
    if (verified && !stopped) onError(new Error("WebGL context lost"));
  });
  canvas.addEventListener("webglcontextrestored", () => {
    if (stopped) return;
    try {
      backend = createWebGLBackend(canvas);
      sized = false;
      lost = false;
      markAllDirty();
      canvas.requestPaint();
    } catch (error) { stop(error); }
  });

  function draw() {
    cancelAnimationFrame(frame);
    if (stopped || lost || !sized || (take && !take.painted)) return;
    try {
      const now = performance.now();
      const elapsed = take ? now - (take.start ??= now) : 0;
      const rawProgress = take?.durationMs
        ? Math.max(0, Math.min(1, elapsed / take.durationMs))
        : 1;
      if (rawProgress === 1) {
        backend.renderLive();
        fromLivePlanes = true;
      } else {
        const weights = evaluateTransitionWeights(rawProgress, take);
        const bgProgress = take.sharedLiveBackground
          ? 1
          : evaluateTransitionWeights(rawProgress, {}).incoming;
        backend.render(
          weights.incoming,
          weights.outgoing,
          bgProgress,
          effectIndex[take.effect] || 0,
          !!take.lock,
          take.sharedLiveBackground,
        );
        fromLivePlanes = false;
      }
      displayedBlend = rawProgress < 1;
      if (!verified) {
        backend.confirm();
        verified = true;
        resolveFirstFrame();
      }
      presented = true;
      if (rawProgress < 1) frame = requestAnimationFrame(draw);
      else take = null;
    } catch (error) { stop(error); }
  }

  canvas.onpaint = event => {
    if (event?.changedElements) {
      for (const [layer, name] of planeEntries) {
        if (event.changedElements.includes(layer)) dirtyPlanes.add(name);
      }
    } else {
      markAllDirty();
    }
    if (stopped || lost || (take && !take.ready)) return;
    try {
      const width = Math.round(canvas.clientWidth * devicePixelRatio);
      const height = Math.round(canvas.clientHeight * devicePixelRatio);
      if (!width || !height) {
        releaseAllPlaneRasters();
        return;
      }
      const resized = !sized || width !== canvas.width || height !== canvas.height;
      // Restoring a drawable changes its paint record. Request a new paint
      // before sampling the plane at its new parent or viewport size.
      let releasedAny = false;
      for (const [layer, name] of planeEntries) {
        const existing = planeRasters.get(name);
        if (!existing) continue;
        if (resized || !shouldRasterPlane(layer, name)) {
          releasePlaneRaster(name);
          releasedAny = true;
        }
      }
      if (releasedAny) {
        markAllDirty();
        canvas.requestPaint();
        return;
      }
      if (resized) {
        canvas.width = width;
        canvas.height = height;
        backend.resize(width, height);
        sized = true;
        presented = false;
        take = null;
        markAllDirty();
        for (const [layer] of planeEntries) {
          canvas.updateElementGeometry(layer, { canvasTransform: new DOMMatrix() });
        }
      }

      let waitingForFirst = false;
      for (const [layer, name] of planeEntries) {
        if (!shouldRasterPlane(layer, name)) continue;
        const existing = planeRasters.get(name);
        if (!existing || dirtyPlanes.has(name) || existing.awaitingFirst) {
          const raster = ensurePlaneRaster(layer, name, width, height);
          if (raster?.awaitingFirst) {
            if (!raster.firstBitmap) {
              raster.requestCapture();
              waitingForFirst = true;
            }
          }
        }
      }
      if (waitingForFirst) return;

      let uploaded = false;
      for (const [, name] of planeEntries) {
        const raster = planeRasters.get(name);
        if (raster?.awaitingFirst) {
          if (!raster.commitFirst()) return;
          uploaded = true;
        }
      }
      for (const [layer, name] of planeEntries) {
        if (!dirtyPlanes.has(name)) continue;
        if (planeRasters.has(name)) continue;
        if (backend.uploadLayer(layer, name)) uploaded = true;
        dirtyPlanes.delete(name);
      }
      // The animation callback already advances a painted take between input changes.
      if (take?.painted && !uploaded) return;
      if (take) take.painted = true;
      // Worker replies draw live raster planes. Avoid submitting the old
      // picture again unless another plane actually uploaded.
      if (!planeRasters.size || uploaded) draw();
    } catch (error) { stop(error); }
  };
  const firstFrameExpired = () => stop(new Error("WebGL audience output did not render its first frame"));
  let timeout = setTimeout(() => {
    // Raster workers have a longer watchdog than startup. Give synchronous
    // fallback a paint before reporting that the whole compositor failed.
    const awaiting = [...planeRasters.values()].filter(r => r.awaitingFirst);
    if (!awaiting.length) return firstFrameExpired();
    for (const raster of awaiting) {
      if (raster.host) failedRasters.add(raster.host);
      else failedPlaneRasters.add(raster.name);
      releasePlaneRaster(raster.name);
    }
    canvas.requestPaint();
    timeout = setTimeout(firstFrameExpired, FIRST_FRAME_WAIT_MS);
  }, FIRST_FRAME_WAIT_MS);
  try {
    canvas.requestPaint();
    await firstFrame;
  } finally {
    clearTimeout(timeout);
  }

  function createRevealHandle(next) {
    const reveal = () => {
      if (stopped || take !== next) return;
      next.ready = true;
      canvas.requestPaint();
    };
    reveal.cancel = () => {
      if (stopped || take !== next) return;
      invalidatePlaneRastersForTake();
      take = null;
      canvas.requestPaint();
    };
    return reveal;
  }

  return {
    get hasUnpaintedBackground() {
      return Boolean(take && !take.painted && !take.sharedLiveBackground);
    },
    preparePptxPictures(host, urls) {
      if (stopped || pptx?.firstElementChild !== host || failedWarmups.has(host)) return;
      picturesByHost.set(host, urls);
      const fg = planeRasters.get("foreground");
      if (fg?.host === host) setRasterPictures(fg, urls);
    },
    releasePptxHost(host) {
      picturesByHost.delete(host);
      const fg = planeRasters.get("foreground");
      if (fg?.host !== host) return;
      releasePlaneRaster("foreground");
      canvas.requestPaint();
    },
    cut() {
      if (stopped || lost) return;
      invalidatePlaneRastersForTake();
      cancelAnimationFrame(frame);
      markAllDirty();
      take = { effect: "none", durationMs: 0, lock: false, ready: true, painted: false };
      canvas.requestPaint();
    },
    invalidate() {
      if (stopped || lost) return;
      invalidatePlaneRastersForTake();
      markAllDirty();
      if (take && !take.ready) return;
      if (take) take.painted = false;
      canvas.requestPaint();
    },
    hold() {
      if (stopped || lost || !presented) return;
      invalidatePlaneRastersForTake();
      cancelAnimationFrame(frame);
      const next = {
        effect: "none",
        durationMs: 0,
        lock: false,
        sharedLiveBackground: false,
        ready: false,
        painted: false,
      };
      take = next;
      return createRevealHandle(next);
    },
    begin(transition = {}, lockOptions = false) {
      if (stopped || lost) return;
      const opts = typeof lockOptions === "object" && lockOptions !== null
        ? lockOptions
        : { lockBackground: Boolean(lockOptions || transition?.lockBackground), sharedLiveBackground: Boolean(lockOptions) };
      const lock = Boolean((opts.lockBackground || transition?.lockBackground) && !displayedBlend);
      const sharedLiveBackground = Boolean(opts.sharedLiveBackground && lock);
      invalidatePlaneRastersForTake(sharedLiveBackground);
      cancelAnimationFrame(frame);
      if (!presented) return;
      const effect = transition?.effect;
      let durationMs = Number(transition?.durationMs) || 0;
      if (!(effect in effectIndex)) durationMs = 0;
      if (durationMs > 0) {
        try {
          backend.captureOutgoing(lock, fromLivePlanes, sharedLiveBackground);
        } catch (error) {
          stop(error);
          return;
        }
      }
      const next = {
        effect,
        durationMs,
        easing: transition?.easing,
        ramp: transition?.ramp,
        mirrorEasing: Boolean(transition?.mirrorEasing),
        lock,
        sharedLiveBackground,
        ready: false,
        painted: false,
      };
      take = next;
      return createRevealHandle(next);
    },
  };
}
