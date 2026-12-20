import assert from "node:assert/strict";
import test from "node:test";
import { scriptureViewFromAudienceMessage } from "../src/shared/remote-scripture-view.mjs";

const slides = [
  { slideId: "s1", bodyText: "For God so loved the world", referenceText: "John 3:16" },
  { slideId: "s2", bodyText: "For God sent not his Son", referenceText: "John 3:17" },
  { slideId: "s3", bodyText: "He that believeth", referenceText: "John 3:18" },
];

test("the active slide decides the verse, position and count", () => {
  const view = scriptureViewFromAudienceMessage({
    version: "KJV",
    reference: "John 3:16-18",
    resolvedPresentation: { slides },
    resolvedUnit: { slideId: "s2", bodyText: "For God sent not his Son" },
  });
  assert.deepEqual(view, { reference: "John 3:17", version: "KJV", text: "For God sent not his Son", index: 1, count: 3 });
});

test("falls back to the slide id, then the navigation cursor, then the first slide", () => {
  assert.equal(scriptureViewFromAudienceMessage({ resolvedPresentation: { slides }, slideId: "s3" }).index, 2);
  assert.equal(scriptureViewFromAudienceMessage({ resolvedPresentation: { slides, navigation: { activeSlideId: "s2" } } }).index, 1);
  assert.equal(scriptureViewFromAudienceMessage({ resolvedPresentation: { slides }, slideId: "gone" }).index, 0);
});

test("a single-slide passage uses the message's own text", () => {
  const view = scriptureViewFromAudienceMessage({ reference: "Psalm 23:1", referenceText: "Psalm 23:1 KJV", version: "KJV", bodyText: "The LORD is my shepherd" });
  assert.deepEqual(view, { reference: "Psalm 23:1 KJV", version: "KJV", text: "The LORD is my shepherd", index: 0, count: 1 });
});

test("nothing is shown for empty or malformed messages", () => {
  assert.equal(scriptureViewFromAudienceMessage(null), null);
  assert.equal(scriptureViewFromAudienceMessage("x"), null);
  assert.equal(scriptureViewFromAudienceMessage({}), null);
  assert.equal(scriptureViewFromAudienceMessage({ resolvedPresentation: { slides: "no" }, bodyText: 5 }), null);
});

test("the phone uses the translation abbreviation and audience notice without forwarding private metadata", () => {
  const credit = "Publisher ".repeat(30);
  const view = scriptureViewFromAudienceMessage({
    version: "apibible.abcdef0123456789-01", attribution: { abbreviation: "TEST", viewId: "private" },
    reference: "John 1:1", bodyText: "Full text", attributionText: credit, requiresAttribution: true,
  });
  assert.deepEqual(view, { reference: "John 1:1", version: "TEST", text: "Full text", credit,
    requiresAttribution: true, index: 0, count: 1 });
});
