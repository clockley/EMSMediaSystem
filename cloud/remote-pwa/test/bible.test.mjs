import assert from "node:assert/strict";
import test from "node:test";
import { describeVerses, matchBooks, parseReference, referenceLabel } from "../public/bible.mjs";

test("verse selections are described as compact ranges", () => {
  assert.equal(describeVerses([16]), "16");
  assert.equal(describeVerses([18, 16, 17]), "16\u201318");
  assert.equal(describeVerses([1, 2, 5, 7, 8, 9]), "1\u20132, 5, 7\u20139");
  assert.equal(describeVerses([3, 3, 3]), "3");
  assert.equal(describeVerses([]), "");
});

const BOOKS = [
  ["Genesis", 50], ["Joshua", 24], ["Judges", 21], ["1 Samuel", 31], ["Job", 42], ["Psalms", 150], ["Proverbs", 31],
  ["Song of Solomon", 8], ["Joel", 3], ["Jonah", 4], ["Matthew", 28], ["Mark", 16], ["John", 21], ["Romans", 16],
  ["1 Corinthians", 16], ["2 Corinthians", 13], ["Philippians", 4], ["Philemon", 1], ["1 John", 5], ["2 John", 1],
  ["Jude", 1], ["Revelation", 22],
].map(([name, chapters]) => ({ name, abbreviation: name, chapters }));
const names = (list) => list.map((book) => book.name);

test("a typed book name finds the book a speaker means first", () => {
  assert.equal(matchBooks("john", BOOKS)[0].name, "John");
  assert.equal(matchBooks("JOHN", BOOKS)[0].name, "John");
  assert.equal(matchBooks("rom", BOOKS)[0].name, "Romans");
  assert.equal(matchBooks("ps", BOOKS)[0].name, "Psalms");
  assert.equal(matchBooks("gen", BOOKS)[0].name, "Genesis");
  assert.equal(matchBooks("rev", BOOKS)[0].name, "Revelation");
  // Short forms that would otherwise land on Joshua or Job.
  assert.equal(matchBooks("jo", BOOKS)[0].name, "John");
  assert.equal(matchBooks("jn", BOOKS)[0].name, "John");
  // Consonant-style short forms.
  assert.equal(matchBooks("rm", BOOKS)[0].name, "Romans");
  assert.equal(matchBooks("php", BOOKS)[0].name, "Philippians");
  assert.equal(matchBooks("mk", BOOKS)[0].name, "Mark");
});

test("numbered books are found with or without the space", () => {
  assert.equal(matchBooks("1 jn", BOOKS)[0].name, "1 John");
  assert.equal(matchBooks("1jn", BOOKS)[0].name, "1 John");
  assert.equal(matchBooks("2 cor", BOOKS)[0].name, "2 Corinthians");
  assert.equal(matchBooks("1sm", BOOKS)[0].name, "1 Samuel");
  // Without the number both letters are offered, in Bible order.
  assert.deepEqual(names(matchBooks("cor", BOOKS)), ["1 Corinthians", "2 Corinthians"]);
  // "john" is the gospel first, the letters after it.
  assert.deepEqual(names(matchBooks("john", BOOKS)), ["John", "1 John", "2 John"]);
  // A number never crosses over to another numbered book.
  assert.ok(!names(matchBooks("2 jn", BOOKS)).includes("1 John"));
});

test("nothing typed or nothing alike finds no book", () => {
  assert.deepEqual(matchBooks("", BOOKS), []);
  assert.deepEqual(matchBooks("  ", BOOKS), []);
  assert.deepEqual(matchBooks("xyz", BOOKS), []);
});

test("references are read the way they are spoken", () => {
  const read = (text, current) => {
    const r = parseReference(text, BOOKS, current);
    return r && [r.book?.name ?? null, r.chapter, r.verses];
  };
  assert.deepEqual(read("jn 3 16"), ["John", 3, [16]]);
  assert.deepEqual(read("John 3:16"), ["John", 3, [16]]);
  assert.deepEqual(read("john 3.16"), ["John", 3, [16]]);
  assert.deepEqual(read("John 3:16-18"), ["John", 3, [16, 17, 18]]);
  assert.deepEqual(read("John 3:16\u201318"), ["John", 3, [16, 17, 18]]);
  assert.deepEqual(read("1 cor 13 4-7"), ["1 Corinthians", 13, [4, 5, 6, 7]]);
  assert.deepEqual(read("1cor13:4"), ["1 Corinthians", 13, [4]]);
  assert.deepEqual(read("rom 8 28, 31"), ["Romans", 8, [28, 31]]);
  assert.deepEqual(read("ps 23"), ["Psalms", 23, []]);
  assert.deepEqual(read("song 2 1"), ["Song of Solomon", 2, [1]]);
  assert.deepEqual(read("  romans   8  "), ["Romans", 8, []]);
  assert.deepEqual(read("romans"), ["Romans", 0, []]);
});

test("a one-chapter book takes a single number as the verse", () => {
  const jude = parseReference("jude 5", BOOKS);
  assert.deepEqual([jude.book.name, jude.chapter, jude.verses], ["Jude", 1, [5]]);
  const both = parseReference("jude 1 5", BOOKS);
  assert.deepEqual([both.book.name, both.chapter, both.verses], ["Jude", 1, [5]]);
  const philemon = parseReference("philemon 6-7", BOOKS);
  assert.deepEqual([philemon.book.name, philemon.chapter, philemon.verses], ["Philemon", 1, [6, 7]]);
});

test("numbers alone stay in the book that is open", () => {
  const r = parseReference("3 16", BOOKS, "John");
  assert.equal(r.named, false);
  assert.deepEqual([r.book.name, r.chapter, r.verses], ["John", 3, [16]]);
  assert.equal(parseReference("3 16", BOOKS, ""), null);
  assert.equal(parseReference("3 16", BOOKS, "Not a book"), null);
});

test("a reference that cannot be used says why, without throwing", () => {
  assert.equal(parseReference("", BOOKS), null);
  assert.equal(parseReference("   ", BOOKS), null);
  assert.equal(parseReference(null, BOOKS), null);

  const unknown = parseReference("xyz 3", BOOKS);
  assert.equal(unknown.named, true);
  assert.equal(unknown.book, null);
  assert.deepEqual(unknown.matches, []);

  const tooFar = parseReference("john 99", BOOKS);
  assert.equal(tooFar.book.name, "John");
  assert.equal(tooFar.chapter, 0);
  assert.equal(tooFar.problem, "John has 21 chapters.");

  const zero = parseReference("john 0", BOOKS);
  assert.equal(zero.chapter, 0);
  assert.ok(zero.problem);

  assert.equal(parseReference("jude 2 5", BOOKS).problem, "Jude has one chapter.");
});

test("typed verses stay inside what the desktop accepts", () => {
  // At most 24 verses can be shown at once, and verse numbers stop at 200.
  assert.equal(parseReference("ps 119 1-176", BOOKS).verses.length, 24);
  assert.deepEqual(parseReference("john 3 0", BOOKS).verses, []);
  assert.deepEqual(parseReference("john 3 999", BOOKS).verses, []);
  // A backwards range is read as its first verse.
  assert.deepEqual(parseReference("john 3 18-16", BOOKS).verses, [18]);
  // A huge range does not hang.
  assert.equal(parseReference("john 3 1-99999999999", BOOKS).verses.length, 24);
  assert.deepEqual(parseReference("john 3 201-99999999999", BOOKS).verses, []);
  assert.deepEqual(parseReference("john 3 199-99999999999", BOOKS).verses, [199, 200]);
});

test("passages are labelled the way they are written", () => {
  assert.equal(referenceLabel("John", 3), "John 3");
  assert.equal(referenceLabel("John", 3, [16]), "John 3:16");
  assert.equal(referenceLabel("John", 3, [18, 16, 17]), "John 3:16\u201318");
  assert.equal(referenceLabel("1 Corinthians", 13, [4, 5, 7]), "1 Corinthians 13:4\u20135, 7");
});
