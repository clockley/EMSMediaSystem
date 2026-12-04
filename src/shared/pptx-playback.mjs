import { openPowerPointSource } from "./pptx-range-reader.mjs";

// A frame keeps the presentation inside its EMS pane, including in windowed
// output. Its removal also cancels deck timers and releases its document.
export class PptxPlayback {
  constructor(host, openingFrame) {
    this.host = host;
    this.clickCount = 0;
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
      return typeof content === "string" ? openPowerPointSource(content, signal) : content;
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
        const viewer = await frame.contentWindow.openPptxPlayback(bytes, index, signal);
        if (signal.aborted) {
          viewer.destroy();
          signal.throwIfAborted();
        }
        this.viewer = viewer;
        this.slideCount = viewer.getSlideCount();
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

  async step(forward) {
    const viewer = this.viewer;
    if (!viewer) return 0;
    return this.navigate(async () => {
      if (this.viewer !== viewer) return 0;
      const previous = viewer.getCurrentSlide();
      const leaving = forward
        ? viewer.renderer.presentationPlayback.isComplete()
        : true;
      if (leaving && viewer.ensureDeckSlide) {
        await viewer.ensureDeckSlide(forward ? previous + 1 : previous - 1);
      }
      if (this.viewer !== viewer) return previous;
      if (forward) viewer.next();
      else viewer.prev();
      const index = viewer.getCurrentSlide();
      if (index !== previous) {
        // -1 denotes the fully built slide reached by stepping backward.
        this.clickCount = forward ? 0 : -1;
      } else if (viewer.store.get().endOfShow) {
        viewer.goToSlide(index);
      } else if (forward) {
        this.clickCount++;
      } else if (this.clickCount === -1) {
        this.clickCount = 0;
      }
      return index;
    });
  }

  async renderSlide(index, clicks = 0, live = false) {
    const viewer = this.viewer;
    const frame = this.frame;
    return this.navigate(async () => {
      if (this.viewer !== viewer) return;
      if (viewer.ensureDeckSlide) await viewer.ensureDeckSlide(index);
      if (this.viewer !== viewer || !frame.isConnected) return;
      const sameSlide = viewer.getCurrentSlide() === index;
      if (sameSlide && this.clickCount === clicks) return;
      if (live && sameSlide && this.clickCount >= 0 && clicks === this.clickCount + 1) {
        viewer.next();
        if (viewer.getCurrentSlide() === index && !viewer.store.get().endOfShow) {
          this.clickCount = clicks;
          return;
        }
      }
      viewer.goToSlide(index);
      if (sameSlide || clicks !== 0) frame.contentWindow.settlePptxBuild(viewer, clicks);
      this.clickCount = clicks;
    });
  }

  destroy() {
    this.abort.abort();
    try { this.viewer?.destroy(); } finally {
      this.viewer = null;
      this.frame.remove();
    }
  }
}
