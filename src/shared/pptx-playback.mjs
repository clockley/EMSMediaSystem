// A frame keeps the presentation inside its EMS pane, including in windowed
// output. Its removal also cancels deck timers and releases its document.
export class PptxPlayback {
  constructor(host) {
    this.host = host;
    this.clickCount = 0;
    this.frame = document.createElement("iframe");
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
    const contentPromise = Promise.resolve(source);
    contentPromise.catch(() => {});
    const frame = this.frame;
    const { signal } = this.abort;
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers();
    const onAbort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const loaded = new Promise((resolve, reject) => {
        frame.onload = resolve;
        frame.onerror = () => reject(new Error("Could not load PowerPoint viewer"));
      });
      frame.src = "../shared/pptx-playback.prod.html";
      frame.style.visibility = "hidden";
      this.host.replaceChildren(frame);
      // Reading a large deck and compiling the viewer in its frame can overlap.
      const [, content] = await Promise.race([Promise.all([loaded, contentPromise]), cancelled.promise]);
      signal.throwIfAborted();
      const opening = frame.contentWindow.openPptxPlayback(content, index, signal).then(viewer => {
        if (signal.aborted) {
          viewer.destroy();
          signal.throwIfAborted();
        }
        this.viewer = viewer;
        this.slideCount = viewer.getSlideCount();
        frame.style.visibility = "";
      });
      await Promise.race([opening, cancelled.promise]);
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
