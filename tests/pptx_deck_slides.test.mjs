import assert from "node:assert/strict";
import test from "node:test";

import {
  deckWithOpeningSlide,
  isPendingDeckSlide,
  remainingSlideOrder,
} from "../src/shared/pptx-deck-slides.mjs";

test("the opening slide keeps its deck index while the others wait", () => {
  const opening = { id: "ppt/slides/slide3.xml", elements: [{ id: "shape" }] };
  const slides = deckWithOpeningSlide(4, 2, opening);
  assert.equal(slides.length, 4);
  assert.equal(slides[2], opening);
  assert.equal(isPendingDeckSlide(slides[0]), true);
  assert.equal(isPendingDeckSlide(slides[1]), true);
  assert.equal(isPendingDeckSlide(slides[3]), true);
  assert.equal(isPendingDeckSlide(opening), false);
});

test("remaining slides are parsed from the neighbors outward", () => {
  assert.deepEqual(remainingSlideOrder(5, 2), [3, 1, 4, 0]);
  assert.deepEqual(remainingSlideOrder(1, 0), []);
  assert.deepEqual(remainingSlideOrder(3, 0), [1, 2]);
});
