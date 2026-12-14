import assert from "node:assert/strict";
import test from "node:test";
import {
  sanitizeBibleBooks,
  sanitizeBibleChapter,
  sanitizeBibleVersions,
  validateBibleRequest,
} from "../src/shared/remote-bible.mjs";

test("requests are validated field by field", () => {
  assert.deepEqual(validateBibleRequest("versions", { junk: 1 }), {});
  assert.deepEqual(validateBibleRequest("books", { version: "KJV", junk: 1 }), { version: "KJV" });
  assert.deepEqual(validateBibleRequest("chapter", { version: "ESV", book: " 1 John ", chapter: 3 }), {
    version: "ESV",
    book: "1 John",
    chapter: 3,
  });
  assert.deepEqual(
    validateBibleRequest("present", { version: "KJV", book: "John", chapter: 3, verses: [18, 16, 16, 17] }),
    { version: "KJV", book: "John", chapter: 3, verses: [16, 17, 18] },
    "verses are de-duplicated and ordered",
  );
  assert.deepEqual(validateBibleRequest("step", { direction: -1 }), { direction: -1, itemId: "" });
  assert.deepEqual(validateBibleRequest("step", { direction: 1, itemId: "i0ab-3" }), { direction: 1, itemId: "i0ab-3" });
  assert.deepEqual(validateBibleRequest("stop", {}), {});
});

test("hostile or malformed requests are rejected", () => {
  const bad = [
    ["books", { version: "../etc" }],
    ["books", { version: "" }],
    ["books", { version: "x".repeat(40) }],
    ["books", { version: 7 }],
    ["chapter", { version: "KJV", book: "", chapter: 1 }],
    ["chapter", { version: "KJV", book: "J\u0000ohn", chapter: 1 }],
    ["chapter", { version: "KJV", book: "<script>", chapter: 1 }],
    ["chapter", { version: "KJV", book: "John", chapter: 0 }],
    ["chapter", { version: "KJV", book: "John", chapter: 201 }],
    ["chapter", { version: "KJV", book: "John", chapter: 1.5 }],
    ["chapter", { version: "KJV", book: "John", chapter: "3" }],
    ["present", { version: "KJV", book: "John", chapter: 3, verses: [] }],
    ["present", { version: "KJV", book: "John", chapter: 3, verses: [0] }],
    ["present", { version: "KJV", book: "John", chapter: 3, verses: [201] }],
    ["present", { version: "KJV", book: "John", chapter: 3, verses: Array.from({ length: 30 }, (_, i) => i + 1) }],
    ["present", { version: "KJV", book: "John", chapter: 3 }],
    ["step", { direction: 0 }],
    ["step", { direction: 2 }],
    ["step", { direction: "1" }],
    ["step", { direction: 1, itemId: "../x" }],
    ["delete", {}],
  ];
  for (const [op, params] of bad) {
    assert.throws(() => validateBibleRequest(op, params), TypeError, `${op} ${JSON.stringify(params)}`);
  }
  assert.throws(() => validateBibleRequest("books", null), TypeError);
});

test("versions accept both strings and metadata objects and drop the unusable", () => {
  const out = sanitizeBibleVersions([
    { abbreviation: "KJV", version: "King James Version" },
    "ESV",
    { abbreviation: "KJV", version: "dup" },
    { abbreviation: "bad/one", version: "x" },
    { version: "no id" },
    null,
  ]);
  assert.deepEqual(out.versions, [
    { id: "KJV", name: "King James Version" },
    { id: "ESV", name: "ESV" },
  ]);
  assert.equal(sanitizeBibleVersions(null).versions.length, 0);
});

test("books keep only what the phone needs", () => {
  const out = sanitizeBibleBooks(
    {
      books: [
        { id: 43, name: "John", abbreviation: "Jhn", chapters: 21, verseCounts: [51], testament: "NT" },
        { name: "Broken", chapters: 0 },
        { name: "", chapters: 3 },
        { name: "Psalms", chapters: 150 },
        { name: "Huge", chapters: 5000 },
      ],
    },
    "KJV",
  );
  assert.deepEqual(out, {
    version: "KJV",
    books: [
      { name: "John", abbreviation: "Jhn", chapters: 21 },
      { name: "Psalms", abbreviation: "", chapters: 150 },
    ],
  });
});

test("a chapter is bounded and its verse text is sanitized", () => {
  const out = sanitizeBibleChapter(
    {
      credit: "Public domain\u202e",
      verses: [
        { n: 1, text: "In the beginning\u0000 was   the Word" },
        { n: 2, text: "  " },
        { n: 0, text: "bad" },
        { n: 3, text: "x".repeat(5000) },
        { n: "4", text: "bad" },
      ],
    },
    { version: "KJV", book: "John", chapter: 1 },
  );
  assert.equal(out.credit, "Public domain");
  assert.deepEqual(
    out.verses.map((v) => v.n),
    [1, 3],
  );
  assert.equal(out.verses[0].text, "In the beginning was the Word");
  assert.equal(Array.from(out.verses[1].text).length, 1200);
  const big = sanitizeBibleChapter(
    { verses: Array.from({ length: 200 }, (_, i) => ({ n: i + 1, text: "y".repeat(1000) })) },
    { version: "KJV", book: "Psalms", chapter: 119 },
  );
  assert.ok(big.verses.length < 200, "an oversized chapter is cut short instead of sent whole");
  assert.ok(JSON.stringify(big).length < 130 * 1024);
});
