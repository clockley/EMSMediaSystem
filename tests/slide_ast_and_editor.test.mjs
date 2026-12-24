import assert from "node:assert/strict";
import test from "node:test";
import {
  createBlankDeck,
  createBlankPage,
  createImageObject,
  createShapeObject,
  createTextObject,
  deckPagesToSongSections,
  deckToTransientSong,
  normalizeSlideDeck,
  orderedDeckPages,
  reorderDeckPage,
  songAstToDeck,
} from "../src/shared/app-slide-utils.mjs";
import { renderSlideObjects } from "../src/shared/native-slide-renderer.mjs";
import { queueEntryFromSong, resolvedSongPresentation } from "../src/shared/app-song-utils.mjs";

function makeMiniDoc() {
  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.dataset = {};
      this.style = {
        setProperty(k, v) { this[k] = v; },
      };
      this.className = "";
      this.classList = {
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
        remove: (...names) => { this.className = this.className.split(/\s+/).filter((n) => !names.includes(n)).join(" "); },
        contains: (n) => this.className.split(/\s+/).includes(n),
      };
      this.clientWidth = 800;
      this.clientHeight = 400;
      this.scrollWidth = 100;
      this.scrollHeight = 50;
    }
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
    querySelectorAll() { return []; }
    getBoundingClientRect() { return { width: this.clientWidth, height: this.clientHeight }; }
    set innerHTML(v) { this._html = v; }
    get innerHTML() { return this._html || ""; }
    set textContent(v) { this._text = v; this.children = []; }
    get textContent() { return this._text || ""; }
  }
  const doc = { createElement: (tag) => new El(tag) };
  return doc;
}

test("new AST object fields normalize and round-trip cleanly", () => {
  const deck = createBlankDeck({
    title: "Extended AST",
    pages: [
      createBlankPage({
        label: "Slide 1",
        objects: [
          createTextObject({
            text: "Hello world",
            name: "Headline",
            rotation: 12,
            locked: true,
            style: {
              align: "justify",
              verticalAlign: "bottom",
              padding: 24,
              borderRadius: 16,
              borderColor: "#3584e4",
              borderWidth: 3,
              textShadow: false,
              letterSpacing: 0.08,
              textTransform: "uppercase",
            },
          }),
          createImageObject({
            path: "/tmp/logo.png",
            fit: "cover",
            radius: 32,
            name: "Logo",
            rotation: -5,
          }),
          createShapeObject({
            type: "rect",
            fill: "#3584e4",
            radius: 12,
            name: "Accent",
          }),
        ],
      }),
    ],
  });

  const norm = normalizeSlideDeck(deck);
  const [textObj, imgObj, shapeObj] = norm.pages[0].objects;
  assert.equal(textObj.name, "Headline");
  assert.equal(textObj.rotation, 12);
  assert.equal(textObj.locked, true);
  assert.equal(textObj.style.align, "justify");
  assert.equal(textObj.style.padding, 24);
  assert.equal(textObj.style.borderRadius, 16);
  assert.equal(textObj.style.borderColor, "#3584e4");
  assert.equal(textObj.style.borderWidth, 3);
  assert.equal(textObj.style.textShadow, false);
  assert.equal(textObj.style.letterSpacing, 0.08);
  assert.equal(textObj.style.textTransform, "uppercase");
  assert.equal(imgObj.image.radius, 32);
  assert.equal(imgObj.rotation, -5);
  assert.equal(shapeObj.name, "Accent");

  // Round-trip through song AST compatibility layer (sorted by zIndex: image/shape before text)
  const transient = deckToTransientSong(norm);
  const back = songAstToDeck(transient);
  const rtText = back.pages[0].objects.find((o) => o.kind === "text");
  const rtImg = back.pages[0].objects.find((o) => o.kind === "image");
  assert.ok(rtText && rtImg);
  assert.equal(rtText.name, "Headline");
  assert.equal(rtText.rotation, 12);
  assert.equal(rtText.locked, true);
  assert.equal(rtText.style.align, "justify");
  assert.equal(rtText.style.padding, 24);
  assert.equal(rtText.style.borderRadius, 16);
  assert.equal(rtText.style.borderColor, "#3584e4");
  assert.equal(rtText.style.borderWidth, 3);
  assert.equal(rtText.style.textShadow, false);
  assert.equal(rtText.style.letterSpacing, 0.08);
  assert.equal(rtText.style.textTransform, "uppercase");
  assert.equal(rtImg.image.radius, 32);
});

test("hiding the last text layer leaves the correct deck page on screen", () => {
  for (const shapes of [[], [createShapeObject({ type: "rect" })]]) {
    const page = createBlankPage({
      objects: [createTextObject({ text: "Secret", hidden: true }), ...shapes],
    });
    const deck = createBlankDeck({
      pages: [createBlankPage({ objects: [createTextObject({ text: "First" })] }), page],
    });
    const song = deckToTransientSong(deck);
    const entry = queueEntryFromSong({ song, currentSectionId: page.id });
    const presentation = resolvedSongPresentation(entry);
    assert.equal(presentation.resolvedPresentation.slides.length, 2);
    assert.equal(presentation.activeUnit.sectionId, page.id);
    assert.equal(presentation.activeUnit.bodyText, "");
    assert.deepEqual(song.sections[1].slideObjects.map((obj) => obj.kind), shapes.map((obj) => obj.kind));
  }
});

test("hidden objects stay in AST but are excluded from presentation sections and native renderer", () => {
  const deck = createBlankDeck({
    pages: [
      createBlankPage({
        label: "P1",
        objects: [
          createTextObject({ text: "Visible" }),
          createTextObject({ text: "Secret", hidden: true }),
        ],
      }),
    ],
  });
  const norm = normalizeSlideDeck(deck);
  assert.equal(norm.pages[0].objects.length, 2);
  assert.equal(norm.pages[0].objects[1].hidden, true);

  const sections = deckPagesToSongSections(norm);
  assert.equal(sections[0].slideObjects.length, 1);
  assert.equal(sections[0].slideObjects[0].blocks[0].primary.segments[0].text, "Visible");

  const doc = makeMiniDoc();
  const root = doc.createElement("div");
  renderSlideObjects(root, [
    { kind: "text", hidden: true, blocks: [], textBoxPosition: { left: "0%", top: "0%", width: "50%", height: "50%" } },
    {
      kind: "text",
      rotation: 15,
      align: "justify",
      padding: 20,
      borderRadius: 12,
      borderWidth: 2,
      borderColor: "#ffffff",
      textShadow: false,
      letterSpacing: 0.05,
      textTransform: "uppercase",
      blocks: [{ type: "lyricLine", primary: { lang: "en", segments: [{ text: "Shown" }] } }],
      textBoxPosition: { left: "10%", top: "10%", width: "80%", height: "80%" },
    },
    {
      kind: "image",
      image: { imageUrl: "file:///a.png", radius: 24, fit: "cover" },
      textBoxPosition: { left: "0%", top: "0%", width: "20%", height: "20%" },
    },
  ], {});
  assert.equal(root.children.length, 2);
  const textBox = root.children[0];
  assert.equal(textBox.style.transform, "rotate(15deg)");
  assert.equal(textBox.style.textAlign, "justify");
  assert.equal(textBox.style.padding, "20px");
  assert.equal(textBox.style.borderRadius, "12px");
  assert.equal(textBox.style.border, "2px solid #ffffff");
  const body = textBox.children[0];
  assert.equal(body.style.textShadow, "none");
  assert.equal(body.style.letterSpacing, "0.05em");
  assert.equal(body.style.textTransform, "uppercase");
  const imgBox = root.children[1];
  assert.equal(imgBox.style.borderRadius, "24px");
});

test("reorderDeckPage reorders pageSequence and aligns pages", () => {
  const p1 = createBlankPage({ label: "One" });
  const p2 = createBlankPage({ label: "Two" });
  const p3 = createBlankPage({ label: "Three" });
  const deck = createBlankDeck({ pages: [p1, p2, p3] });
  const next = reorderDeckPage(deck, p3.id, 0);
  assert.deepEqual(next, [p3.id, p1.id, p2.id]);
  assert.deepEqual(orderedDeckPages(deck).map((p) => p.label), ["Three", "One", "Two"]);
});
