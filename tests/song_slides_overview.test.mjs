import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
  createSongSlidesOverviewController,
  formatSongOverviewSlideLabel,
} from "../src/control-window/song-slides-overview.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function createFakeOverviewDom() {
  let focusedElement = null;

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.ownerDocument = document;
      this.parentElement = null;
      this.children = [];
      this.dataset = {};
      this.hidden = false;
      this.disabled = false;
      this.title = "";
      this.type = "";
      this.textContent = "";
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {
        setProperty(key, value) {
          this[key] = value;
        },
        removeProperty(key) {
          delete this[key];
        },
      };
      this.clientWidth = 200;
      this.clientHeight = 112;
      this.scrollWidth = 100;
      this.scrollHeight = 40;
      this._html = "";
      this.pause = () => {};
      this.load = () => {};
      this.rect = { top: 0, left: 0, width: 200, height: 150 };
      this.scrollCalls = 0;
      const classes = new Set();
      this._classes = classes;
      this.classList = {
        add: (...tokens) => tokens.forEach((t) => classes.add(t)),
        remove: (...tokens) => tokens.forEach((t) => classes.delete(t)),
        contains: (t) => classes.has(t),
        toggle(t, force) {
          if (force === undefined) {
            if (classes.has(t)) {
              classes.delete(t);
              return false;
            }
            classes.add(t);
            return true;
          }
          if (force) classes.add(t);
          else classes.delete(t);
          return Boolean(force);
        },
      };
    }

    get className() {
      return [...this._classes].join(" ");
    }

    set className(value) {
      this._classes.clear();
      for (const token of String(value || "").split(/\s+/).filter(Boolean)) {
        this._classes.add(token);
      }
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }

    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }

    removeAttribute(name) {
      this.attributes.delete(name);
    }

    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
      }
      this.parentElement = null;
    }

    querySelectorAll(selector) {
      const targetClass = selector.startsWith(".") ? selector.slice(1) : null;
      const matches = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (targetClass ? child.classList?.contains(targetClass) : child.tagName === selector.toUpperCase()) {
            matches.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return matches;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }

    append(...nodes) {
      for (const node of nodes) this.appendChild(node);
    }

    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }

    closest(selector) {
      const targetClass = selector.startsWith(".") ? selector.slice(1) : null;
      let node = this;
      while (node) {
        if (targetClass && node.classList.contains(targetClass)) return node;
        node = node.parentElement;
      }
      return null;
    }

    getBoundingClientRect() {
      return this.rect;
    }

    focus() {
      focusedElement = this;
    }

    scrollIntoView() {
      this.scrollCalls += 1;
    }

    addEventListener(type, handler, options = {}) {
      if (options.signal?.aborted) return;
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      const set = this.listeners.get(type);
      set.add(handler);
      options.signal?.addEventListener("abort", () => {
        set.delete(handler);
      }, { once: true });
    }

    dispatch(type, eventInit = {}) {
      let stopped = false;
      let prevented = false;
      const event = {
        type,
        target: this,
        key: eventInit.key || "",
        code: eventInit.code || "",
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
      };
      let node = this;
      while (node && !stopped) {
        for (const handler of [...(node.listeners.get(type) || [])]) {
          handler(event);
        }
        node = node.parentElement;
      }
      return { stopped, prevented };
    }
  }

  const document = {
    createElement: (tag) => new FakeElement(tag),
    defaultView: { getComputedStyle: () => ({ paddingLeft: "0", paddingRight: "0", paddingTop: "0", paddingBottom: "0", rowGap: "12", gap: "12" }) },
  };

  const overlay = new FakeElement("div");
  overlay.hidden = true;
  const header = new FakeElement("div");
  header.className = "song-slides-overview__header";
  const title = new FakeElement("span");
  const meta = new FakeElement("span");
  const closeBtn = new FakeElement("button");
  header.append(title, meta, closeBtn);

  const grid = new FakeElement("div");
  grid.className = "song-slides-overview__grid";
  overlay.append(header, grid);

  const toggleBtn = new FakeElement("button");
  toggleBtn.disabled = true;
  const editorDrawer = new FakeElement("div");
  editorDrawer.hidden = true;

  return {
    elements: { overlay, header, grid, title, meta, closeBtn, toggleBtn, editorDrawer },
    getFocused: () => focusedElement,
    clearFocused: () => { focusedElement = null; },
  };
}

function sampleSlides() {
  return [
    {
      slideId: "seq_0:0",
      sectionId: "v1",
      sequenceEntryId: "seq_0",
      sectionLabel: "Verse 1",
      chunkIndex: 0,
      occurrenceIndex: 0,
      bodyText: "Amazing grace how sweet the sound",
    },
    {
      slideId: "seq_0:1",
      sectionId: "v1",
      sequenceEntryId: "seq_0",
      sectionLabel: "Verse 1",
      chunkIndex: 1,
      occurrenceIndex: 0,
      bodyText: "That saved a wretch like me",
    },
    {
      slideId: "seq_1:0",
      sectionId: "c1",
      sequenceEntryId: "seq_1",
      sectionLabel: "Chorus",
      chunkIndex: 0,
      occurrenceIndex: 0,
      bodyText: "My chains are gone",
    },
    {
      slideId: "seq_2:0",
      sectionId: "c1",
      sequenceEntryId: "seq_2",
      sectionLabel: "Chorus",
      chunkIndex: 0,
      occurrenceIndex: 1,
      bodyText: "My chains are gone",
    },
  ];
}

test("formatSongOverviewSlideLabel formats multi-part and repeated sections clearly", () => {
  const slides = sampleSlides();
  assert.equal(formatSongOverviewSlideLabel(slides[0], slides), "Verse 1 (1/2)");
  assert.equal(formatSongOverviewSlideLabel(slides[1], slides), "Verse 1 (2/2)");
  assert.equal(formatSongOverviewSlideLabel(slides[2], slides), "Chorus · #1");
  assert.equal(formatSongOverviewSlideLabel(slides[3], slides), "Chorus · #2");
});

test("overview paints paused video thumbnails, highlights active & live slides, and jumps on click", async () => {
  const dom = createFakeOverviewDom();
  const slides = sampleSlides();
  let activeSlideId = "seq_0:1";
  const painted = [];
  const onSelectSlide = mock.fn();

  const controller = createSongSlidesOverviewController({
    getElements: () => dom.elements,
    getPresentationData: () => ({
      songTitle: "Amazing Grace",
      slides,
      activeSlideId,
      fontFamilies: ["Inter"],
      messageForSlide: (slide) => ({
        bodyText: slide.bodyText,
        backgroundVideo: "/loops/clouds.mp4",
      }),
      isLiveSlide: (slide) => slide.slideId === "seq_2:0",
    }),
    onSelectSlide,
    paintPreview: (viewport, message) => {
      painted.push({ viewport, message });
    },
    waitForFonts: async () => {},
  });

  controller.refresh();
  assert.equal(dom.elements.toggleBtn.disabled, false);

  assert.equal(await controller.open(), true);
  assert.equal(controller.isOpen(), true);
  assert.equal(dom.elements.toggleBtn.getAttribute("aria-expanded"), "true");
  assert.equal(dom.elements.toggleBtn.classList.contains("is-active"), true);
  assert.equal(dom.elements.title.textContent, "Amazing Grace");
  assert.match(dom.elements.meta.textContent, /^4 slides/);
  assert.equal(dom.elements.grid.children.length, 4);
  assert.equal(painted.length, 4);
  assert.deepEqual(painted[0].message.backgroundVideoSync, { playing: false, targetTime: 0 });

  const tiles = dom.elements.grid.children;
  assert.equal(tiles[1].classList.contains("is-active"), true);
  assert.equal(tiles[1].getAttribute("aria-selected"), "true");
  assert.equal(dom.getFocused(), tiles[1]);
  assert.equal(tiles[2].classList.contains("is-live"), false);
  assert.equal(tiles[3].classList.contains("is-live"), true);

  // Clicking slide 4 closes the overlay immediately and invokes onSelectSlide.
  tiles[3].dispatch("click");
  assert.equal(controller.isOpen(), false);
  assert.equal(dom.elements.overlay.hidden, true);
  assert.equal(dom.elements.grid.children.length, 0);
  assert.equal(onSelectSlide.mock.callCount(), 1);
  assert.equal(onSelectSlide.mock.calls[0].arguments[0].slideId, "seq_2:0");
});

test("rapid open then close during pending font load aborts without painting or leaking", async () => {
  const dom = createFakeOverviewDom();
  const fontsGate = deferred();
  const painted = [];
  const controller = createSongSlidesOverviewController({
    getElements: () => dom.elements,
    getPresentationData: () => ({
      songTitle: "Slow Font Song",
      slides: sampleSlides(),
      activeSlideId: "seq_0:0",
      fontFamilies: ["Custom Display"],
      messageForSlide: (slide) => ({ bodyText: slide.bodyText }),
      isLiveSlide: () => false,
    }),
    onSelectSlide: mock.fn(),
    paintPreview: (viewport, message) => painted.push({ viewport, message }),
    waitForFonts: () => fontsGate.promise,
  });

  const opening = controller.open();
  assert.equal(controller.close({ restoreFocus: false }), true);
  fontsGate.resolve();
  assert.equal(await opening, false);
  assert.equal(controller.isOpen(), false);
  assert.equal(painted.length, 0);
  assert.equal(dom.elements.grid.children.length, 0);
});

test("keyboard grid navigation moves across rows, stops Enter/Escape propagation, and restores focus", async () => {
  const dom = createFakeOverviewDom();
  const slides = sampleSlides();
  const onSelectSlide = mock.fn();
  const controller = createSongSlidesOverviewController({
    getElements: () => dom.elements,
    getPresentationData: () => ({
      songTitle: "Amazing Grace",
      slides,
      activeSlideId: "seq_0:0",
      fontFamilies: [],
      messageForSlide: (slide) => ({ bodyText: slide.bodyText }),
      isLiveSlide: () => false,
    }),
    onSelectSlide,
    paintPreview: () => {},
    waitForFonts: async () => {},
  });

  await controller.open();
  const tiles = dom.elements.grid.children;
  // Simulate 2-column grid layout: row 0 = [0, 1], row 1 = [2, 3].
  tiles[0].rect = { top: 0, left: 0, width: 200, height: 150 };
  tiles[1].rect = { top: 0, left: 216, width: 200, height: 150 };
  tiles[2].rect = { top: 166, left: 0, width: 200, height: 150 };
  tiles[3].rect = { top: 166, left: 216, width: 200, height: 150 };

  assert.equal(dom.getFocused(), tiles[0]);
  tiles[0].dispatch("keydown", { key: "ArrowRight" });
  assert.equal(dom.getFocused(), tiles[1]);
  tiles[1].dispatch("keydown", { key: "ArrowDown" });
  assert.equal(dom.getFocused(), tiles[3]);
  tiles[3].dispatch("keydown", { key: "Home" });
  assert.equal(dom.getFocused(), tiles[0]);
  tiles[0].dispatch("keydown", { key: "End" });
  assert.equal(dom.getFocused(), tiles[3]);
  tiles[3].dispatch("keydown", { key: "ArrowUp" });
  assert.equal(dom.getFocused(), tiles[1]);

  // Escape closes and restores focus to the All Slides button without propagating.
  const escResult = tiles[1].dispatch("keydown", { key: "Escape" });
  assert.equal(escResult.stopped, true);
  assert.equal(escResult.prevented, true);
  assert.equal(controller.isOpen(), false);
  assert.equal(dom.getFocused(), dom.elements.toggleBtn);

  // Re-open and press Enter on tile 2: stops propagation so GO_LIVE never fires.
  await controller.open();
  const reopenedTiles = dom.elements.grid.children;
  const enterResult = reopenedTiles[2].dispatch("keydown", { key: "Enter" });
  assert.equal(enterResult.stopped, true);
  assert.equal(enterResult.prevented, true);
  assert.equal(controller.isOpen(), false);
  assert.equal(onSelectSlide.mock.callCount(), 1);
  assert.equal(onSelectSlide.mock.calls[0].arguments[0].slideId, "seq_1:0");
});

test("backdrop click closes with focus restoration and dispose tears down listeners", async () => {
  const dom = createFakeOverviewDom();
  const controller = createSongSlidesOverviewController({
    getElements: () => dom.elements,
    getPresentationData: () => ({
      songTitle: "Amazing Grace",
      slides: sampleSlides(),
      activeSlideId: "seq_0:0",
      fontFamilies: [],
      messageForSlide: (slide) => ({ bodyText: slide.bodyText }),
      isLiveSlide: () => false,
    }),
    onSelectSlide: mock.fn(),
    paintPreview: () => {},
    waitForFonts: async () => {},
  });

  await controller.open();
  dom.elements.grid.dispatch("click");
  assert.equal(controller.isOpen(), false);
  assert.equal(dom.getFocused(), dom.elements.toggleBtn);

  await controller.open();
  assert.equal(dom.elements.overlay.listeners.get("click").size, 1);
  controller.dispose();
  assert.equal(dom.elements.overlay.listeners.get("click").size, 0);
  assert.equal(dom.elements.grid.children.length, 0);
});

test("default native renderer path updates active/live in place and disposes previous renderers on content change or close", async () => {
  const dom = createFakeOverviewDom();
  let activeSlideId = "seq_0:0";
  let liveSlideId = null;
  let songTitle = "Amazing Grace";
  let slides = sampleSlides();
  const controller = createSongSlidesOverviewController({
    getElements: () => dom.elements,
    getPresentationData: () => ({
      songTitle,
      slides,
      activeSlideId,
      fontFamilies: [],
      messageForSlide: (slide) => ({
        bodyText: slide.bodyText,
        backgroundColor: "#112233",
        color: "#ffffff",
      }),
      isLiveSlide: (slide) => slide.slideId === liveSlideId,
    }),
    onSelectSlide: mock.fn(),
    waitForFonts: async () => {},
  });

  await controller.open();
  assert.equal(dom.elements.grid.children.length, 4);
  const firstThumbSlide = dom.elements.grid.children[0].querySelector(".stage-native-slide");
  assert.ok(firstThumbSlide, "default paintPreview should mount stage-native-slide inside each thumbnail");

  // Selection/live-only updates mutate tiles in place without disposing renderers or losing focus.
  const focusedTile = dom.elements.grid.children[1];
  focusedTile.focus();
  activeSlideId = "seq_1:0";
  liveSlideId = "seq_1:0";
  controller.refresh();
  await Promise.resolve();
  assert.equal(firstThumbSlide.parentElement !== null, true, "in-place refresh should reuse existing thumbnail renderers");
  assert.equal(dom.getFocused(), focusedTile, "in-place refresh should preserve tile focus");
  assert.equal(dom.elements.grid.children[2].classList.contains("is-active"), true);
  assert.equal(dom.elements.grid.children[2].classList.contains("is-live"), true);
  assert.ok(dom.elements.grid.children[2].querySelector(".song-slides-overview__live-badge"));

  // Clearing live removes the LIVE badge in place.
  liveSlideId = null;
  controller.refresh();
  await Promise.resolve();
  assert.equal(dom.elements.grid.children[2].classList.contains("is-live"), false);
  assert.equal(dom.elements.grid.children[2].querySelector(".song-slides-overview__live-badge"), null);

  // Structural content change disposes previous renderers before mounting new tiles.
  songTitle = "Amazing Grace (Updated)";
  slides = slides.slice(0, 2);
  controller.refresh();
  await Promise.resolve();
  assert.equal(firstThumbSlide.parentElement, null, "structural refresh should dispose previous renderers");
  assert.equal(dom.elements.grid.children.length, 2);

  const secondThumbSlide = dom.elements.grid.children[0].querySelector(".stage-native-slide");
  assert.ok(secondThumbSlide);
  controller.close({ restoreFocus: false });
  assert.equal(secondThumbSlide.parentElement, null, "closing should dispose active thumbnail renderers");
});

test("open re-reads latest presentation data after font wait and preserves focusActive across refresh", async () => {
  const dom = createFakeOverviewDom();
  const fontsGate = deferred();
  let songTitle = "Initial Song";
  let slides = sampleSlides().slice(0, 2);
  let activeSlideId = "seq_0:0";

  const controller = createSongSlidesOverviewController({
    getElements: () => dom.elements,
    getPresentationData: () => ({
      songTitle,
      slides,
      activeSlideId,
      fontFamilies: ["Inter"],
      messageForSlide: (slide) => ({ bodyText: slide.bodyText }),
      isLiveSlide: () => false,
    }),
    onSelectSlide: mock.fn(),
    paintPreview: () => {},
    waitForFonts: () => fontsGate.promise,
  });

  const opening = controller.open();
  // Song changes and a refresh fires while fonts are still loading.
  songTitle = "Updated Song";
  slides = sampleSlides();
  activeSlideId = "seq_2:0";
  controller.refresh();

  fontsGate.resolve();
  await opening;
  await Promise.resolve();

  assert.equal(dom.elements.title.textContent, "Updated Song");
  assert.equal(dom.elements.grid.children.length, 4);
  assert.equal(dom.getFocused(), dom.elements.grid.children[3], "focusActive intent must survive mid-open refresh");
});

test("per-tile paint errors are isolated and object video backgrounds are stripped from thumbnails", async () => {
  const dom = createFakeOverviewDom();
  const paintedMessages = [];
  const slides = sampleSlides().slice(0, 2);
  const controller = createSongSlidesOverviewController({
    getElements: () => dom.elements,
    getPresentationData: () => ({
      songTitle: "Object Video Song",
      slides,
      activeSlideId: "seq_0:0",
      fontFamilies: [],
      messageForSlide: (slide, ) => ({
        bodyText: slide.bodyText,
        slideObjects: [{
          id: "obj1",
          kind: "text",
          background: { type: "video", backgroundVideo: "/loops/motion.mp4", backgroundImage: "/loops/poster.jpg" },
        }],
        slideTextObjects: [{
          id: "obj2",
          kind: "text",
          background: { type: "video", backgroundVideo: "/loops/motion2.mp4" },
        }],
      }),
      isLiveSlide: () => false,
    }),
    onSelectSlide: mock.fn(),
    paintPreview: (_viewport, message) => {
      paintedMessages.push(message);
      if (paintedMessages.length === 1) {
        throw new Error("Simulated thumbnail paint failure");
      }
    },
    waitForFonts: async () => {},
  });

  assert.equal(await controller.open(), true);
  assert.equal(dom.elements.grid.children.length, 2);
  assert.equal(paintedMessages.length, 2, "second slide should still paint after first throws");
  assert.equal(paintedMessages[1].slideObjects[0].background.backgroundVideo, undefined);
  assert.equal(paintedMessages[1].slideObjects[0].background.backgroundImage, "/loops/poster.jpg");
  assert.equal(paintedMessages[1].slideTextObjects[0].background.backgroundVideo, undefined);
});
