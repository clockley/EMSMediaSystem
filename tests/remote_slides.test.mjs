import assert from "node:assert/strict";
import test from "node:test";
import {
  SLIDES_MAX_COUNT,
  sanitizeRemoteLiveSlides,
  sanitizeSlidesListResult,
  validateSlidesRequest,
} from "../src/shared/remote-slides.mjs";

test("validateSlidesRequest validates list, step, and select fields strictly", () => {
  assert.deepEqual(validateSlidesRequest("list", {}), { itemId: "" });
  assert.deepEqual(validateSlidesRequest("list", { itemId: "song1" }), { itemId: "song1" });
  assert.deepEqual(validateSlidesRequest("step", { direction: 1, itemId: "song1" }), { direction: 1, itemId: "song1" });
  assert.deepEqual(validateSlidesRequest("step", { direction: -1 }), { direction: -1, itemId: "" });
  assert.deepEqual(validateSlidesRequest("select", { index: 0, itemId: "song1" }), {
    index: 0, itemId: "song1", scheduleRevision: null,
  });
  assert.deepEqual(validateSlidesRequest("select", { index: 4, itemId: "song1", scheduleRevision: 3 }), {
    index: 4, itemId: "song1", scheduleRevision: 3,
  });

  for (const [op, params] of [
    ["drop", {}],
    ["list", { itemId: "../bad" }],
    ["step", {}],
    ["step", { direction: 2 }],
    ["step", { direction: 1, itemId: "a b" }],
    ["select", {}],
    ["select", { index: -1 }],
    ["select", { index: SLIDES_MAX_COUNT }],
    ["select", { index: 1.5 }],
    ["select", { index: 0, scheduleRevision: -1 }],
    ["select", { index: 0, scheduleRevision: "1" }],
  ]) {
    assert.throws(() => validateSlidesRequest(op, params), TypeError, `${op} ${JSON.stringify(params)}`);
  }
});

test("sanitizeRemoteLiveSlides bounds, cleans, and rejects invalid slide state", () => {
  assert.equal(sanitizeRemoteLiveSlides(null), null);
  assert.equal(sanitizeRemoteLiveSlides({ source: "evil", kind: "song", count: 2 }), null);
  assert.equal(sanitizeRemoteLiveSlides({ source: "schedule", kind: "video", count: 2 }), null);
  assert.equal(sanitizeRemoteLiveSlides({ source: "schedule", kind: "song", count: 0 }), null);
  assert.equal(sanitizeRemoteLiveSlides({ source: "schedule", kind: "song", count: 1 }), null);

  const clean = sanitizeRemoteLiveSlides({
    source: "schedule",
    itemId: "song_1",
    kind: "song",
    title: "  Amazing\u202e Grace ",
    label: "Verse\n\n 1",
    text: "Line 1\r\n\r\n\r\n\r\nLine 2\u0007" + "x".repeat(3000),
    index: 99,
    count: 4,
    canPrev: true,
    canNext: "nope",
  });
  assert.equal(clean.title, "Amazing Grace");
  assert.equal(clean.label, "Verse 1");
  assert.equal(clean.index, 3);
  assert.equal(clean.count, 4);
  assert.equal(clean.canPrev, true);
  assert.equal(clean.canNext, false);
  assert.equal(Array.from(clean.text).length, 1500);
  assert.ok(clean.text.startsWith("Line 1\n\nLine 2"));
});

test("sanitizeSlidesListResult normalizes slide cards and enforces bounds", () => {
  const out = sanitizeSlidesListResult({
    itemId: "song1",
    kind: "song",
    title: "How Great\u0000",
    activeIndex: 99,
    slides: [
      { index: 0, label: "Verse\n1", kind: "VERSE!", text: "O Lord my God\r\n" },
      { index: 1, label: "", kind: "Chorus", text: "Then sings my soul" },
    ],
  });
  assert.equal(out.title, "How Great");
  assert.equal(out.count, 2);
  assert.equal(out.activeIndex, 1);
  assert.deepEqual(out.slides, [
    { index: 0, label: "Verse 1", kind: "verse", text: "O Lord my God" },
    { index: 1, label: "Slide 2", kind: "chorus", text: "Then sings my soul" },
  ]);

  const unloaded = sanitizeSlidesListResult({
    itemId: "ppt1",
    kind: "slides",
    title: "Deck",
    activeIndex: 2,
    count: 10,
    unloaded: true,
    slides: [],
  });
  assert.equal(unloaded.unloaded, true);
  assert.equal(unloaded.count, 10);
  assert.equal(unloaded.activeIndex, 2);
});

test("Scripture slide cards and both live fields carry complete content", () => {
  const text = "ا\u200cب  語\r\n".repeat(300);
  const credit = "Publisher ".repeat(30);
  const live = { kind: "scripture", source: "bible", credit, text, count: 1, index: 0 };
  assert.equal(sanitizeRemoteLiveSlides(live).text, text);
  assert.equal(sanitizeRemoteLiveSlides(live).credit, credit);
  assert.equal(sanitizeRemoteLiveSlides({ ...live, text: "語".repeat(20000) }).textUnavailable, true);
  const slides = Array.from({ length: 50 }, (_, index) => ({ index, label: "John", kind: "scripture", text }));
  const data = { kind: "scripture", slides, count: slides.length, credit };
  const out = sanitizeSlidesListResult(data);
  assert.deepEqual(out.slides, slides);
  assert.equal(out.credit, credit);
  assert.throws(() => sanitizeSlidesListResult({ ...data, count: 51 }));
  assert.throws(() => sanitizeSlidesListResult({ ...data, slides: [null], count: 1 }));
  assert.throws(() => sanitizeSlidesListResult({ ...data, slides: [{ index: 0, text: "x".repeat(300000) }], count: 1 }));
  assert.throws(() => sanitizeSlidesListResult({ ...data, requiresAttribution: true, credit: "" }));
});
