import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createBibleVersionPicker } from "../src/control-window/bible-version-picker.mjs";

class Select {
  value = "";
  options = [];
  replaceChildren(...options) {
    this.options = options;
    this.value = options[0]?.value ?? "";
  }
}

function picker(t, getBookMetadata) {
  globalThis.Option = class {
    constructor(text, value) { Object.assign(this, { text, value }); }
  };
  t.after(() => { delete globalThis.Option; });
  const select = new Select();
  const editions = new Select();
  const controls = createBibleVersionPicker(select, editions, getBookMetadata);
  const choose = (control, value) => {
    assert.ok(control.options.some(option => option.value === value));
    control.value = value;
    return controls.chooseVersion(control);
  };
  return { select, editions, choose, ...controls };
}

const local = { abbreviation: "WEBU", version: "World English Bible Updated" };
const web = suffix => ({
  abbreviation: `apibible.72f4e6dc683324df-${suffix}`,
  version: local.version,
  attribution: { abbreviation: "WEBU" },
});
const largest = web("01");
const standard = web("02");
const greek = web("03");
const books = Array.from({ length: 80 }, (_, index) => ({
  code: "B" + index, name: "Book " + index, chapters: 3,
}));
const catalog = new Map([
  [largest.abbreviation, { books }],
  [standard.abbreviation, { books: books.slice(0, 66) }],
  [greek.abbreviation, {
    books: [...books.slice(0, 72), { code: "DAG", name: "Daniel (Greek)", chapters: 14 }],
  }],
]);

test("choosing a translation prefers its largest edition and hides fully covered editions", async t => {
  const lookups = [];
  const { select, editions, setVersions, choose, selectVersion, preferredVersion } = picker(t, async key => {
    lookups.push(key);
    return catalog.get(key);
  });
  setVersions([local, standard, largest, standard]);
  assert.deepEqual(select.options.map(o => o.text), ["WEBU", "WEBU (API.Bible)"]);
  assert.equal(editions.hidden, true);
  assert.deepEqual(lookups, []);

  assert.equal(await choose(select, standard.abbreviation), largest.abbreviation);
  assert.equal(select.value, largest.abbreviation);
  assert.equal(editions.hidden, true);
  assert.equal(await preferredVersion(standard.abbreviation, { preserveDistinct: true }), largest.abbreviation);

  // An existing scheduled passage can still use its exact source.
  selectVersion(standard.abbreviation);
  assert.equal(select.value, standard.abbreviation);
  await choose(select, local.abbreviation);
  await choose(select, standard.abbreviation);
  assert.equal(select.value, largest.abbreviation);
  assert.deepEqual(lookups, [standard.abbreviation, largest.abbreviation]);
});

test("an alternate edition with Greek Daniel remains selectable and can be remembered", async t => {
  const { select, editions, setVersions, choose, selectVersion, preferredVersion } = picker(t, key => catalog.get(key));
  setVersions([local, greek, standard, largest]);
  await choose(select, greek.abbreviation);
  assert.equal(select.value, largest.abbreviation);
  assert.equal(editions.hidden, false);
  assert.deepEqual(editions.options.map(o => o.text), ["80 books", "Greek Daniel"]);
  assert.equal(editions.value, largest.abbreviation);
  assert.equal(await choose(editions, greek.abbreviation), greek.abbreviation);
  assert.equal(select.value, greek.abbreviation);
  assert.equal(await preferredVersion(greek.abbreviation, { preserveDistinct: true }), greek.abbreviation);
  assert.equal(await preferredVersion(greek.abbreviation), largest.abbreviation);
  selectVersion(standard.abbreviation);
  await setImmediate();
  assert.equal(editions.value, standard.abbreviation);
  assert.equal(editions.options.at(-1).text, "Saved edition");
  await choose(editions, largest.abbreviation);
  assert.deepEqual(editions.options.map(o => o.text), ["80 books", "Greek Daniel"]);
});

test("editions with unique chapters survive even when their book codes overlap", async t => {
  const { select, editions, setVersions, choose } = picker(t, key => ({
    books: key === largest.abbreviation ? books : [{ ...books[0], numbers: [1, 2, 4] }],
  }));
  setVersions([local, standard, largest]);
  await choose(select, standard.abbreviation);
  assert.equal(select.value, largest.abbreviation);
  assert.deepEqual(editions.options.map(o => o.value), [largest.abbreviation, standard.abbreviation]);
  assert.equal(editions.options[1].text, "Book 0 4");
});

test("identical coverage collapses, and missing metadata leaves an explicit choice", async t => {
  const { select, editions, setVersions, choose } = picker(t, key => {
    if (key === greek.abbreviation) throw new Error("offline");
    return { books };
  });
  setVersions([local, largest, standard, greek]);
  await choose(select, largest.abbreviation);
  assert.deepEqual(editions.options.map(o => o.value), [largest.abbreviation, greek.abbreviation]);
  assert.equal(await choose(editions, greek.abbreviation), greek.abbreviation);
});

test("a slow comparison cannot override a newer choice or restored schedule", async t => {
  const pending = Promise.withResolvers();
  const { select, editions, setVersions, choose, selectVersion } = picker(t, key =>
    key === largest.abbreviation ? pending.promise : catalog.get(key));
  setVersions([local, standard, largest, greek]);
  const obsolete = choose(select, standard.abbreviation);
  await choose(select, local.abbreviation);
  const superseded = choose(select, standard.abbreviation);
  selectVersion(standard.abbreviation);
  pending.resolve({ books });
  assert.equal(await obsolete, null);
  assert.equal(await superseded, null);
  assert.equal(select.value, standard.abbreviation);
  assert.equal(editions.value, standard.abbreviation);
});
