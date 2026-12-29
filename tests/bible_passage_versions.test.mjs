import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { biblePassageVersions, chooseBiblePassageVersion } from "../src/control-window/bible-passage-versions.mjs";

const passage = {
  version: "KJV", book: "Acts", chapter: 8,
  verseSelector: "36-38", selectedVerses: [36, 37, 38],
};
const book = { name: "Acts", id: 44, chapters: 28, aliases: ["act", "acts"] };
const versions = (...keys) => keys.map(abbreviation => ({ abbreviation }));
const resolve = (version, reference) => ({
  version, reference, book: "Acts", chapter: 8, verse: 36, verseEnd: 38,
  selectedVerses: [36, 37, 38], verseSelector: "36-38",
});

async function getPassage(version, reference) {
  const result = await this.resolveReference(version, reference);
  const verses = result.selectedVerses.map(verse => ({
    verse, text: version === "blank" && verse === 37 ? " " : "Text " + verse,
  }));
  return { ...result, verses, text: verses.map(v => v.text).join(" ") };
}

test("the chooser skips missing books, sparse chapters, partial local ranges and web fallback hints", async () => {
  const resolved = [];
  const api = {
    getPassage,
    async getBookMetadata(version) {
      if (version === "offline") throw new Error("offline");
      const books = {
        OT: [{ name: "Amos", id: 30, chapters: 9 }],
        "apibible.sparse": [{ name: "Acts", code: "ACT", chapters: 28, numbers: [1, 7, 9, 28] }],
        empty: [{ ...book, verseCounts: [1, 2, 3, 4, 5, 6, 7, 0, 9] }],
      };
      return { version, books: books[version] || [book] };
    },
    async resolveReference(version, reference) {
      resolved.push(version);
      const overrides = {
        BSB: { selectedVerses: [36, 38], reference: "Acts 8:36,38" },
        short: { selectedVerses: [36, 37], reference: "Acts 8:36-37" },
        "apibible.partial": { error: "Verse unavailable", firstAvailableVerse: 1 },
        wrong: { version: "KJV" },
        other: { book: "Amos" },
        stale: { chapter: 7 },
      };
      return { ...resolve(version, reference), ...overrides[version] };
    },
  };
  const catalog = versions("offline", "OT", "apibible.sparse", "empty", "BSB", "blank", "short",
    "KJV", "apibible.partial", "wrong", "other", "stale", "YLT");
  const choices = await Array.fromAsync(biblePassageVersions(api, catalog, passage));
  assert.deepEqual(choices.map(({ entry }) => entry.version), ["KJV", "YLT"]);
  assert.deepEqual(resolved, ["KJV", "BSB", "blank", "short", "apibible.partial", "wrong", "other", "stale", "YLT"]);
});

test("nonconsecutive verses survive across localized editions without matching by web catalog position", async () => {
  const selection = { ...passage, version: "apibible.source", verseSelector: "36,38", selectedVerses: [36, 38] };
  const books = {
    "apibible.source": [{ name: "Acts", id: 1, code: "ACT", numbers: [8] }],
    "apibible.other": [{ name: "Amos", id: 1, code: "AMO", numbers: [8] }],
    "apibible.es": [{ name: "Hechos", id: 7, code: "ACT", numbers: [8] }],
    KJV: [book],
    EW: [{ ...book, name: "Actes" }],
  };
  const api = {
    getPassage,
    async getBookMetadata(version) { return { version, books: books[version] }; },
    async resolveReference(version, reference) {
      return { ...resolve(version, reference), book: books[version][0].name,
        verseSelector: "36,38", selectedVerses: [36, 38] };
    },
  };
  const choices = await Array.fromAsync(biblePassageVersions(api, versions(...Object.keys(books)), selection));
  assert.deepEqual(choices.map(({ entry }) => entry.reference),
    ["Acts 8:36,38", "Hechos 8:36,38", "Acts 8:36,38", "Actes 8:36,38"]);
});

test("closing the chooser stops new lookups and ignores a late match", async () => {
  const pending = Promise.withResolvers();
  const calls = [];
  let open = true;
  const api = {
    getPassage,
    async getBookMetadata(version) { calls.push(version); return { version, books: [book] }; },
    async resolveReference() { return pending.promise; },
  };
  const choices = Array.fromAsync(biblePassageVersions(api, versions("KJV", "YLT"), passage, () => open));
  await new Promise(setImmediate);
  open = false;
  pending.resolve(resolve("KJV", "Acts 8:36-38"));
  assert.deepEqual(await choices, []);
  assert.deepEqual(calls, ["KJV"]);
});

function createFakeDOM() {
  const doc = { activeElement: null };
  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = {};
      this.disabled = false;
      this.checked = false;
      this.open = false;
      this.returnValue = "";
      this.value = "";
      this.type = "";
      this.name = "";
      this._text = "";
      this._html = "";
      this._elements = {};
    }
    set innerHTML(html) {
      this._html = html;
      if (this.tagName === "DIALOG") {
        this._elements = {
          '[role="radiogroup"]': new FakeElement("div"),
          '[role="status"]': new FakeElement("div"),
          '[type="submit"]': new FakeElement("button"),
          strong: new FakeElement("strong"),
          '[type="button"]': new FakeElement("button"),
        };
        this._elements['[type="submit"]'].disabled = true;
      }
    }
    get innerHTML() { return this._html; }
    set textContent(value) {
      this._text = String(value);
      this.children = [];
    }
    get textContent() {
      return this._text + this.children.map(child => child.textContent).join("");
    }
    setAttribute(key, value) { this.attributes[key] = value; }
    querySelector(selector) {
      if (this._elements[selector]) return this._elements[selector];
      if (selector === ":checked") {
        for (const child of this.children) {
          const hit = child.checked ? child : child.querySelector(":checked");
          if (hit) return hit;
        }
      }
      return null;
    }
    append(...nodes) {
      for (const node of nodes) this.insertBefore(node, null);
    }
    insertBefore(node, ref) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    contains(target) {
      if (target === this) return true;
      return this.children.some(child => child.contains(target));
    }
    focus() { doc.activeElement = this; }
    showModal() { this.open = true; }
    close(returnValue = "") {
      if (!this.open) return;
      this.open = false;
      this.returnValue = returnValue;
      this.onclose?.();
    }
  }
  doc.body = new FakeElement("body");
  doc.createElement = tag => new FakeElement(tag);
  return doc;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("dialog keeps fast local versions moving while a web version hangs and handles live updates", async () => {
  const prevDocument = globalThis.document;
  const doc = createFakeDOM();
  globalThis.document = doc;
  try {
    const slowWeb = Promise.withResolvers();
    const pendingCatalog = Promise.withResolvers();
    const api = {
      getPassage,
      async getBookMetadata(version) {
        if (version === "apibible.slow") await slowWeb.promise;
        return { version, books: [book] };
      },
      async resolveReference(version, reference) {
        return resolve(version, reference);
      },
    };
    const initial = [
      { abbreviation: "KJV", version: "King James Version" },
      { abbreviation: "apibible.slow", version: "Slow Web Bible" },
      { abbreviation: "YLT", version: "Young's Literal Translation" },
    ];
    const choicePromise = chooseBiblePassageVersion(api, initial, {
      ...passage, reference: "Acts 8:36-38",
    }, { concurrency: 2, pendingCatalog: pendingCatalog.promise });
    const dialog = doc.body.children[0];
    const list = dialog.querySelector('[role="radiogroup"]');
    const status = dialog.querySelector('[role="status"]');
    const submit = dialog.querySelector('[type="submit"]');

    await flush();
    await flush();
    const rowValues = () => list.children.map(row => row.children[0].value);
    assert.deepEqual(rowValues(), ["KJV", "YLT"]);
    assert.equal(status.textContent, "Checking more versions…");
    assert.equal(submit.disabled, true);
    assert.equal(doc.activeElement, list.children[0].children[0]);

    // Trigger onchange with nothing checked: submit must stay disabled.
    list.children[0].children[0].checked = false;
    list.onchange();
    assert.equal(submit.disabled, true);
    list.children[0].children[0].checked = true;
    list.onchange();
    assert.equal(submit.disabled, true);

    // Selecting YLT enables submit.
    list.children[0].children[0].checked = false;
    list.children[1].children[0].checked = true;
    list.onchange();
    assert.equal(submit.disabled, false);

    // Live update adds a colliding web edition sharing the same official abbreviation
    // and removes YLT while checking it.
    dialog.updateVersions([
      { abbreviation: "KJV", version: "King James Version", attribution: { abbreviation: "KJV" } },
      { abbreviation: "apibible.slow", version: "Slow Web Bible", attribution: { abbreviation: "KJV" } },
      { abbreviation: "apibible.dup", version: "Duplicate Web Bible", attribution: { abbreviation: "KJV" } },
    ]);
    await flush();
    await flush();
    assert.deepEqual(rowValues(), ["KJV", "apibible.dup"]);
    assert.equal(list.children[0].children[0].checked, true);
    assert.equal(submit.disabled, true);
    assert.match(list.children[1].children[1].textContent, /KJV \(API\.Bible\) · Edition 2/);
    assert.equal(dialog.open, true);

    // Finish slow web bible and pending catalog; status clears once all finish.
    slowWeb.resolve();
    pendingCatalog.resolve();
    await flush();
    await flush();
    assert.deepEqual(rowValues(), ["KJV", "apibible.slow", "apibible.dup"]);
    assert.match(list.children[1].children[1].textContent, /KJV \(API\.Bible\) · Edition 1/);
    assert.match(list.children[2].children[1].textContent, /KJV \(API\.Bible\) · Edition 2/);
    assert.equal(status.textContent, "");

    // Removing the slow web bible removes its row and collapses the remaining sibling label.
    dialog.updateVersions([
      { abbreviation: "KJV", version: "King James Version", attribution: { abbreviation: "KJV" } },
      { abbreviation: "apibible.dup", version: "Duplicate Web Bible", attribution: { abbreviation: "KJV" } },
    ]);
    assert.deepEqual(rowValues(), ["KJV", "apibible.dup"]);
    assert.doesNotMatch(list.children[1].children[1].textContent, /Edition/);

    // Removing the last alternative updates status to empty message.
    dialog.updateVersions([
      { abbreviation: "KJV", version: "King James Version", attribution: { abbreviation: "KJV" } },
    ]);
    assert.deepEqual(rowValues(), ["KJV"]);
    assert.equal(status.textContent, "No other versions are available for this passage.");

    dialog.close();
    assert.equal(await choicePromise, null);
  } finally {
    globalThis.document = prevDocument;
  }
});

test("setBibleVersionMetadata updates the dialog instead of closing it, while purge still closes it", () => {
  const source = fs.readFileSync(
    new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url),
    "utf8",
  );
  const setFn = source.match(/function setBibleVersionMetadata\(versions\) \{[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(setFn, "expected setBibleVersionMetadata");
  assert.ok(!setFn.includes(".close("), "setBibleVersionMetadata must not close the version dialog");
  assert.ok(setFn.includes("updateVersions"), "setBibleVersionMetadata must call updateVersions");

  const purgeFn = source.match(/export async function purgeApiBibleWorkspace\([\s\S]*?\n\}/)?.[0] || "";
  assert.ok(purgeFn, "expected purgeApiBibleWorkspace");
  assert.ok(
    purgeFn.includes('document.getElementById("biblePassageVersionDialog")?.close()'),
    "purgeApiBibleWorkspace must still close the version dialog",
  );
});

test("multi-passage chooser keeps only versions covering every reading, caches catalogs, and returns aligned entries", async () => {
  const prevDocument = globalThis.document;
  const doc = createFakeDOM();
  globalThis.document = doc;
  try {
    const metadataCalls = [];
    const passages = [
      { version: "KJV", book: "Acts", chapter: 8, reference: "Acts 8:36", verseSelector: "36", selectedVerses: [36] },
      { version: "KJV", book: "Acts", chapter: 8, reference: "Acts 8:37", verseSelector: "37", selectedVerses: [37] },
    ];
    const api = {
      async getBookMetadata(version) {
        metadataCalls.push(version);
        return { version, books: [book] };
      },
      async getPassage(version, reference) {
        // BSB omits Acts 8:37, so it must not appear for the multi-reading selection.
        if (version === "BSB" && reference.endsWith(":37")) {
          return { version, book: "Acts", chapter: 8, reference, selectedVerses: [], verses: [], text: "" };
        }
        const verse = reference.endsWith(":37") ? 37 : 36;
        return {
          version, book: "Acts", chapter: 8, reference,
          verse, verseEnd: 0, verseSelector: String(verse), selectedVerses: [verse],
          verses: [{ verse, text: `${version} ${verse}` }], text: `${version} ${verse}`,
        };
      },
      async resolveReference() { throw new Error("unexpected web call"); },
    };

    const choicePromise = chooseBiblePassageVersion(
      api,
      versions("KJV", "BSB", "YLT"),
      passages,
      { label: "2 readings" },
    );
    const dialog = doc.body.children[0];
    const list = dialog.querySelector('[role="radiogroup"]');
    const status = dialog.querySelector('[role="status"]');
    const submit = dialog.querySelector('[type="submit"]');
    await flush();
    await flush();

    assert.equal(dialog.querySelector("strong").textContent, "2 readings");
    assert.deepEqual(list.children.map(row => row.children[0].value), ["KJV", "YLT"]);
    assert.equal(list.children[0].children[0].checked, true);
    assert.equal(submit.disabled, true);
    assert.equal(status.textContent, "");
    // Catalog fetched once per candidate version even though two passages were checked.
    assert.deepEqual([...metadataCalls].sort(), ["BSB", "KJV", "YLT"]);

    // Live update adding WEB reveals it in catalog order.
    dialog.updateVersions(versions("KJV", "BSB", "YLT", "WEB"));
    await flush();
    await flush();
    assert.deepEqual(list.children.map(row => row.children[0].value), ["KJV", "YLT", "WEB"]);

    list.children[0].children[0].checked = false;
    list.children[2].children[0].checked = true;
    list.onchange();
    assert.equal(submit.disabled, false);
    dialog.close("change");
    const chosen = await choicePromise;
    assert.deepEqual(chosen.map(entry => [entry.version, entry.reference]), [
      ["WEB", "Acts 8:36"],
      ["WEB", "Acts 8:37"],
    ]);

    // Mixed starting versions: no single radio is pre-checked, and every matching version is eligible.
    const mixedPromise = chooseBiblePassageVersion(
      api,
      versions("KJV", "BSB", "YLT"),
      [passages[0], { ...passages[1], version: "YLT" }],
    );
    const mixedDialog = doc.body.children[0];
    const mixedList = mixedDialog.querySelector('[role="radiogroup"]');
    await flush();
    await flush();
    assert.equal(mixedDialog.querySelector("strong").textContent, "2 readings");
    assert.deepEqual(mixedList.children.map(row => row.children[0].value), ["KJV", "YLT"]);
    assert.equal(mixedList.children.some(row => row.children[0].checked), false);
    mixedList.children[0].children[0].checked = true;
    mixedList.onchange();
    assert.equal(mixedDialog.querySelector('[type="submit"]').disabled, false);
    mixedDialog.close("change");
    const mixedChosen = await mixedPromise;
    assert.deepEqual(mixedChosen.map(entry => entry.version), ["KJV", "KJV"]);
  } finally {
    globalThis.document = prevDocument;
  }
});
