import { isEmsMediaUrl } from "./ems-media-url.mjs";
import { createDeferredPowerPointUrlSource, openPowerPointSource } from "./pptx-range-reader.mjs";

// A frame keeps the presentation inside its EMS pane, including in windowed
// output. Its removal also cancels deck timers and releases its document.
export class PptxPlayback {
  constructor(host, openingFrame, { audience = false, onPreparePictures } = {}) {
    this.host = host;
    this.audience = audience;
    this.onPreparePictures = onPreparePictures;
    this.clickCount = 0;
    this.triggers = [];
    this.textCleared = false;
    this.backgroundOnly = false;
    this.frame = openingFrame ?? document.createElement("iframe");
    this.frame.title = "PowerPoint slide";
    this.frame.tabIndex = -1;
    this.frame.inert = true;
    this.frame.allow = "fullscreen 'none'";
    Object.assign(this.frame.style, {
      width: "100%", height: "100%", border: "0", pointerEvents: "none",
    });
    this.abort = new AbortController();
  }

  async open(source, index = 0) {
    // A read may already be in flight when the owner cancels this instance.
    // Observe it even if the abort check below exits before frame startup.
    const { signal } = this.abort;
    const contentPromise = Promise.resolve(source).then(content => {
      signal.throwIfAborted();
      if (typeof content !== "string") return content;
      if (typeof Worker === "function" && isEmsMediaUrl(content)) {
        return createDeferredPowerPointUrlSource(content);
      }
      return openPowerPointSource(content, signal);
    });
    contentPromise.catch(() => {});
    const frame = this.frame;
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers();
    const onAbort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const loaded = new Promise((resolve, reject) => {
        frame.style.visibility = "hidden";
        if (frame.pptxDocumentReady) {
          this.host.moveBefore(frame, null);
          frame.hidden = false;
          resolve(frame.pptxDocumentReady);
        } else {
          frame.onload = resolve;
          frame.onerror = () => reject(new Error("Could not load PowerPoint viewer"));
          frame.src = "../shared/pptx-playback.prod.html";
          this.host.replaceChildren(frame);
        }
      });
      // Construct the viewer as soon as the frame is ready. Only its parser
      // needs the bytes, which may still be in transit.
      const bytes = Promise.race([contentPromise, cancelled.promise]);
      const opening = loaded.then(async () => {
        signal.throwIfAborted();
        const viewer = await frame.contentWindow.openPptxPlayback(bytes, index, signal, {
          audience: this.audience, onPreparePictures: this.onPreparePictures,
        });
        if (signal.aborted) {
          viewer.destroy();
          signal.throwIfAborted();
        }
        this.viewer = viewer;
        this.slideCount = viewer.getSlideCount();
        this.setTextCleared(this.textCleared);
        this.setBackgroundOnly(this.backgroundOnly);
        frame.style.visibility = "";
      });
      await Promise.race([Promise.all([opening, bytes]), cancelled.promise]);
    } catch (error) {
      // A failed open must release its frame even when the caller forgets to
      // destroy it; late parser completion is still guarded by the abort.
      this.destroy();
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
      frame.onload = frame.onerror = null;
    }
  }

  navigate(task) {
    const run = (this.navigation || Promise.resolve()).then(task, task);
    this.navigation = run.then(() => {}, () => {});
    return run;
  }

  // Take Live reads one position after all previously requested clicks and
  // navigation, even if the target slide is still being parsed.
  snapshotPosition() {
    return this.navigate(() => this.viewer && ({
      slideIndex: this.viewer.getCurrentSlide(),
      clickCount: this.clickCount,
      triggers: this.triggers,
    }));
  }

  enablePreviewClicks(onStep) {
    const frame = this.frame;
    // The parent owns pointer and keyboard input. Keep the slide document
    // available for hit testing while pointer events pass through to the host.
    frame.inert = false;
    this.host.addEventListener("click", event => {
      if (event.target !== this.host || !this.viewer) return;
      const rect = frame.getBoundingClientRect();
      const hit = frame.contentWindow.pptxClickAt(event.clientX - rect.left, event.clientY - rect.top, this.viewer);
      if (!hit) return;
      // Browse Media also expands the preview on click. A slide action owns
      // this click so its trigger stays under the pointer for the next one.
      event.stopPropagation();
      onStep(hit.shapeId, this.viewer.getCurrentSlide(), hit.mediaAction);
    }, { signal: this.abort.signal });
  }

  async step(forward, shapeId, sourceSlide, mediaAction) {
    const viewer = this.viewer;
    if (!viewer) return 0;
    return this.navigate(async () => {
      if (this.viewer !== viewer) return 0;
      const previous = viewer.getCurrentSlide();
      if (sourceSlide !== undefined && sourceSlide !== previous) return previous;
      if (shapeId) {
        if (this.frame.contentWindow.playPptxTrigger(shapeId, mediaAction)) {
          const trigger = { after: this.clickCount, shapeId };
          if (mediaAction) trigger.mediaAction = mediaAction;
          this.triggers = [...this.triggers, trigger];
        }
        return previous;
      }
      if (!forward && this.clickCount > 0) {
        // Replay just the builds that precede the one being undone.
        this.clickCount--;
        this.triggers = this.triggers.filter(trigger => trigger.after <= this.clickCount);
        viewer.goToSlide(previous);
        this.frame.contentWindow.settlePptxBuild(viewer, this.clickCount, this.triggers);
        return previous;
      }
      if (!forward && this.clickCount === -1) {
        const total = this.frame.contentWindow?.countPptxMainClicks?.(viewer);
        if (Number.isInteger(total) && total > 0) {
          this.clickCount = total - 1;
          this.triggers = [];
          viewer.goToSlide(previous);
          this.frame.contentWindow.settlePptxBuild(viewer, this.clickCount, this.triggers);
          return previous;
        }
      }
      const leaving = forward
        ? viewer.renderer.presentationPlayback.isComplete()
        : true;
      if (leaving && viewer.ensureDeckSlide) {
        await viewer.ensureDeckSlide(forward ? previous + 1 : previous - 1);
      }
      if (this.viewer !== viewer) return previous;
      if (forward && leaving && previous === this.slideCount - 1) return previous;
      if (leaving) viewer.promoteSlidePictures?.(forward ? previous + 1 : previous - 1);
      const advanced = forward && this.frame.contentWindow.advancePptxMain(viewer);
      if (!forward) viewer.prev();
      const index = viewer.getCurrentSlide();
      if (index !== previous) {
        // A custom show or a hidden slide can change the destination chosen by the viewer.
        if (viewer.ensureDeckSlide && index !== previous + (forward ? 1 : -1)) {
          await viewer.ensureDeckSlide(index);
        }
        if (this.viewer !== viewer) return previous;
        // -1 denotes the fully built slide reached by stepping backward.
        this.triggers = [];
        const hasBuilds = viewer.renderer?.presentationPlayback?.isSeededCompleted
          ? viewer.renderer.presentationPlayback.isSeededCompleted()
          : true;
        this.clickCount = forward ? 0 : (hasBuilds ? -1 : 0);
      } else if (viewer.store.get().endOfShow) {
        viewer.goToSlide(index);
        this.frame.contentWindow.settlePptxBuild(viewer, this.clickCount, this.triggers);
      } else if (advanced) {
        this.clickCount++;
      } else if (!forward && this.clickCount === -1) {
        this.triggers = [];
        this.clickCount = 0;
      }
      return index;
    });
  }

  async renderSlide(index, clicks = 0, live = false, triggers = [], isCurrent = () => true) {
    const viewer = this.viewer;
    if (!viewer) return;
    const frame = this.frame;
    return this.navigate(async () => {
      if (this.viewer !== viewer || !isCurrent()) return;
      if (viewer.ensureDeckSlide) await viewer.ensureDeckSlide(index);
      if (this.viewer !== viewer || !frame.isConnected || !isCurrent()) return;
      const sameSlide = viewer.getCurrentSlide() === index;
      const prefixMatches = sameSlide && this.triggers.length <= triggers.length &&
        this.triggers.every((trigger, i) =>
          trigger.after === triggers[i].after && trigger.shapeId === triggers[i].shapeId &&
          trigger.mediaAction === triggers[i].mediaAction);
      const sameTriggers = prefixMatches && this.triggers.length === triggers.length;
      if (sameTriggers && this.clickCount === clicks) return;
      const lastTrigger = triggers.at(-1);
      const nextTrigger = prefixMatches && triggers.length === this.triggers.length + 1 &&
        lastTrigger.after === clicks && this.clickCount === clicks;
      if (live && nextTrigger && frame.contentWindow.playPptxTrigger(lastTrigger.shapeId, lastTrigger.mediaAction)) {
        this.triggers = triggers;
        return;
      }
      if (live && sameTriggers && this.clickCount >= 0 && clicks === this.clickCount + 1) {
        const advanced = frame.contentWindow.advancePptxMain(viewer);
        if (advanced && viewer.getCurrentSlide() === index && !viewer.store.get().endOfShow) {
          this.clickCount = clicks;
          return;
        }
      }
      if (!sameSlide) viewer.promoteSlidePictures?.(index);
      viewer.goToSlide(index);
      if (sameSlide || clicks !== 0 || triggers.length) frame.contentWindow.settlePptxBuild(viewer, clicks, triggers);
      this.triggers = triggers;
      this.clickCount = clicks;
    });
  }

  setBackgroundOnly(active) {
    this.backgroundOnly = active === true;
    this.frame?.contentDocument?.documentElement.classList.toggle("pptx-background-only", this.backgroundOnly);
  }

  setTextCleared(cleared) {
    const next = cleared === true;
    const changed = this.textCleared !== next;
    this.textCleared = next;
    const apply = this.frame?.contentWindow?.setPptxTextCleared;
    if (typeof apply === "function") apply(next);
    return changed;
  }

  prepareReplacementFrame(nextHost) {
    if (!this.audience || !this.viewer?.canReusePlaybackFrame() || !this.frame.isConnected) return;
    // Keep the evaluated module graph, but release the deck, its URLs and media
    // before a new playback can claim the document.
    this.viewer.destroy();
    this.viewer = null;
    this.abort.abort();
    const frame = this.frame;
    frame.contentDocument.getElementById("slide").replaceChildren();
    frame.hidden = true;
    nextHost.moveBefore(frame, null);
    frame.pptxDocumentReady = Promise.resolve();
    this.frame = null;
    return frame;
  }

  destroy() {
    this.abort.abort();
    try { this.viewer?.destroy(); } finally {
      this.viewer = null;
      this.frame?.remove();
    }
  }
}
