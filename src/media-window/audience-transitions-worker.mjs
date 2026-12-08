// Persistent OffscreenCanvas WebGL compositor worker.
// Compiles shaders, uploads ElementImage plane snapshots, captures outgoing
// frames, runs the transition animation loop, and verifies the first rendered
// frame entirely off the audience renderer's main thread.
import { evaluateTransitionWeights } from "../shared/app-media-utils.mjs";
import {
  AUDIENCE_TRANSITION_EFFECT_INDEX as effectIndex,
  createWebGLBackend,
} from "./audience-webgl-backend.mjs";

let surface = null;
let backend = null;
let loseContextExt = null;
let take = null;
let frame = 0;
let sized = false;
let fromLivePlanes = false;
let displayedBlend = false;
let verified = false;
let stopped = false;
let lost = false;
const preparedLocks = new Map();

function stop(error) {
  if (stopped) return;
  stopped = true;
  if (frame) self.cancelAnimationFrame(frame);
  frame = 0;
  take = null;
  preparedLocks.clear();
  self.postMessage({ type: "error", message: String(error?.message ?? error) });
}

function draw() {
  if (frame) {
    self.cancelAnimationFrame(frame);
    frame = 0;
  }
  if (stopped || lost || !sized || (take && !take.painted)) return;
  try {
    const now = self.performance.now();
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
      self.postMessage({ type: "firstFrame" });
    }
    if (rawProgress < 1) {
      frame = self.requestAnimationFrame(draw);
    } else {
      const settledId = take?.durationMs > 0 ? take.id : 0;
      take = null;
      if (settledId) self.postMessage({ type: "settled", id: settledId });
    }
  } catch (error) {
    stop(error);
  }
}

function closeSnapshots(planes) {
  for (const entry of planes ?? []) {
    try { entry?.snapshot?.close?.(); } catch {}
  }
}

self.onmessage = ({ data }) => {
  if (!data || stopped) {
    if (data?.planes) closeSnapshots(data.planes);
    return;
  }
  try {
    switch (data.type) {
      case "init": {
        surface = data.canvas;
        surface.addEventListener("webglcontextlost", event => {
          event.preventDefault();
          lost = true;
          take = null;
          preparedLocks.clear();
          if (frame) {
            self.cancelAnimationFrame(frame);
            frame = 0;
          }
          self.postMessage({ type: "contextlost" });
        });
        surface.addEventListener("webglcontextrestored", () => {
          if (stopped) return;
          try {
            backend = createWebGLBackend(surface);
            loseContextExt = null;
            sized = false;
            lost = false;
            displayedBlend = false;
            fromLivePlanes = false;
            take = null;
            preparedLocks.clear();
            self.postMessage({ type: "contextrestored" });
          } catch (error) {
            stop(error);
          }
        });
        backend = createWebGLBackend(surface);
        return;
      }
      case "begin": {
        if (lost || !sized) return;
        if (frame) {
          self.cancelAnimationFrame(frame);
          frame = 0;
        }
        const lock = Boolean(data.wantLock && !displayedBlend);
        const sharedLiveBackground = Boolean(data.wantShared && lock);
        preparedLocks.clear();
        preparedLocks.set(data.id, { lock, sharedLiveBackground });
        if (data.durationMs > 0) {
          backend.captureOutgoing(lock, fromLivePlanes, sharedLiveBackground);
        }
        return;
      }
      case "pause": {
        if (frame) {
          self.cancelAnimationFrame(frame);
          frame = 0;
        }
        if (data.clearTake) {
          take = null;
          preparedLocks.clear();
        }
        return;
      }
      case "paint": {
        let completed = false;
        try {
          if (lost) {
            closeSnapshots(data.planes);
            completed = true;
            return;
          }
          if (data.resize) {
            const { width, height } = data.resize;
            surface.width = width;
            surface.height = height;
            backend.resize(width, height);
            sized = true;
            take = null;
            displayedBlend = false;
            fromLivePlanes = false;
            preparedLocks.clear();
          }
          if (!sized) {
            closeSnapshots(data.planes);
            completed = true;
            return;
          }
          let uploaded = false;
          for (const entry of data.planes ?? []) {
            try {
              if (entry.emptyHold && !backend.showHold) continue;
              if (backend.uploadSnapshot(entry.snapshot, entry.name, entry.emptyHold)) {
                uploaded = true;
              }
            } finally {
              try { entry.snapshot?.close?.(); } catch {}
            }
          }
          if (data.take) {
            const resolved = preparedLocks.get(data.take.id);
            preparedLocks.clear();
            take = {
              ...data.take,
              lock: resolved ? resolved.lock : Boolean(data.take.lock && !displayedBlend),
              sharedLiveBackground: resolved
                ? resolved.sharedLiveBackground
                : Boolean(data.take.sharedLiveBackground && data.take.lock && !displayedBlend),
              painted: true,
              start: undefined,
            };
            draw();
            completed = true;
            return;
          }
          if (take?.painted && !uploaded && frame) {
            completed = true;
            return;
          }
          draw();
          completed = true;
          return;
        } finally {
          if (completed && !stopped && data.paintId) {
            self.postMessage({ type: "paintAck", id: data.paintId });
          }
        }
      }
      case "loseContext": {
        loseContextExt ??= backend?.gl?.getExtension?.("WEBGL_lose_context") ?? null;
        loseContextExt?.loseContext?.();
        return;
      }
      case "restoreContext": {
        loseContextExt?.restoreContext?.();
        return;
      }
      case "dispose": {
        stopped = true;
        if (frame) self.cancelAnimationFrame(frame);
        frame = 0;
        take = null;
        preparedLocks.clear();
        return;
      }
    }
  } catch (error) {
    if (data.planes) closeSnapshots(data.planes);
    stop(error);
  }
};
