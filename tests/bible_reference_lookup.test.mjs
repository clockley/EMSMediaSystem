import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import {
  normalizeScriptureReference,
  parseScriptureReference,
} from "../src/shared/app-bible-reference-utils.mjs";

const source = await readFile(
  new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url),
  "utf8",
);

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source section: ${start}`);
  return source.slice(from, to);
}

const books = [
  { name: "Genesis", abbreviation: "Gen", testament: "OT", category: "Law", aliases: ["ge"] },
  { name: "Exodus", abbreviation: "Ex", testament: "OT", category: "Law" },
  { name: "Matthew", abbreviation: "Matt", testament: "NT", category: "Gospels", aliases: ["mat", "mt"] },
  { name: "Mark", abbreviation: "Mk", testament: "NT", category: "Gospels", aliases: ["mar"] },
  { name: "John", abbreviation: "Jn", testament: "NT", aliases: ["jhn"] },
  { name: "1 John", abbreviation: "1 Jn", testament: "NT" },
  { name: "Psalms", abbreviation: "Ps", testament: "OT" },
  { name: "Song of Solomon", abbreviation: "Song", testament: "OT" },
  { name: "Revelation", abbreviation: "Rev", testament: "NT" },
  { name: "Tobit", abbreviation: "Tob", testament: "OT" },
  { name: "Judith", abbreviation: "Jdt", testament: "OT" },
  { name: "4 Maccabees", abbreviation: "4 Mac", testament: "OT" },
];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class Element {
  constructor() {
    this.children = [];
    this.hidden = true;
    this.value = "";
    this.style = {};
    this.dataset = {};
    this.attributes = {};
  }
  set innerHTML(_html) { this.children = []; }
  appendChild(child) {
    if (child.fragment) this.children.push(...child.children);
    else this.children.push(child);
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener() {}
}

function harness(overrides = {}) {
  const elements = new Map([
    ["bibleReferenceInput", new Element()],
    ["bibleReferenceSuggestions", new Element()],
    ["bibleReferenceToggle", new Element()],
    ["bibleVersionSelect", new Element()],
  ]);
  const versionSelect = elements.get("bibleVersionSelect");
  versionSelect.value = "KJV";
  versionSelect.options = ["KJV", "NKJV", "NIV"].map((value) => ({ value, textContent: value }));
  const api = {
    async getBookMetadata(version) { return { version, books }; },
    async resolveReference(version, reference) {
      return { version, reference, book: "John", chapter: 3, verse: 16 };
    },
    async suggestReferences(version, reference) { return suggestionResult(version, reference); },
    ...overrides,
  };
  const context = vm.createContext({
    bibleAPI: api,
    bibleVerseSelection: { verses: new Set(), anchor: 0 },
    normalizeScriptureReference,
    parseScriptureReference,
    document: {
      getElementById: (id) => elements.get(id),
      createElement: () => new Element(),
      createDocumentFragment: () => Object.assign(new Element(), { fragment: true }),
    },
    positionBibleReferenceSuggestionsOverlay() {},
    updateBibleReferenceSuggestionActiveState() {},
  });
  vm.runInContext(`
    const DEFAULT_BIBLE_VERSION = "KJV";
    const bibleDesignerState = { version: "KJV" };
    const bibleVersionMetadataByKey = new Map();
    let bibleVersionPicker;
    let bibleReferenceSuggestionIndex = -1;
    function normalizedProjectBibleVersion(version) { return version || "KJV"; }
    function bibleVersionValue(version) { return version; }
    function setSharedRendererState(patch) {
      bibleReferenceSuggestionIndex = patch.bibleReferenceSuggestionIndex;
    }
    ${section("const BIBLE_REFERENCE_VERSION_SUFFIX_MAX_WORDS", "function positionBibleReferenceSuggestionsOverlay")}
    ${section("function hideBibleReferenceSuggestions()", "async function applyBibleReferenceSuggestion")}
    ${section("async function renderBibleReferenceSuggestions", "function isBibleReferenceSuggestionsOpen")}
    globalThis.state = bibleDesignerState;
  `, context);
  return {
    context,
    api,
    input: elements.get("bibleReferenceInput"),
    suggestions: elements.get("bibleReferenceSuggestions"),
    versionSelect,
  };
}

function suggestionResult(version, reference) {
  return { version, suggestions: [{ type: "reference", book: "John", reference }] };
}

test("API aliases, book-name typos and translation suffixes remain supported", async () => {
  const { context: c } = harness();
  for (const [input, expected] of [
    ["gnesis1:1", "Genesis 1:1"],
    ["song sol2:1", "Song of Solomon 2:1"],
    ["rev1:1", "Revelation 1:1"],
    ["tob2:1", "Tobit 2:1"],
    ["4mac1:1", "4 Maccabees 1:1"],
  ]) {
    assert.equal(await c.normalizeBibleReferenceQueryForLookup(input, "KJV"), expected);
  }
  for (const [input, reference, version] of [
    ["jn3:16 nkjv", "John 3:16", "NKJV"],
    ["ps23 niv", "Psalms 23", "NIV"],
  ]) {
    const result = await c.parseBibleReferenceLookupInput(input, { allowVersionSuffix: true });
    assert.equal(result.reference, reference);
    assert.equal(result.version, version);
    assert.equal(result.explicitVersion, true);
  }
});

test("a typed translation uses its preferred edition while an unsuffixed passage keeps the active one", async () => {
  const { context: c } = harness();
  vm.runInContext(`
    bibleVersionMetadataByKey.set("apibible.small", {
      abbreviation: "apibible.small", attribution: { abbreviation: "WEBU" },
    });
    bibleVersionPicker = {
      preferredVersion: async key => key === "apibible.small" ? "apibible.large" : key,
    };
  `, c);
  const options = { allowVersionSuffix: true, version: "apibible.greek" };
  assert.equal((await c.parseBibleReferenceLookupInput("jn3:16 webu", options)).version, "apibible.large");
  assert.equal((await c.parseBibleReferenceLookupInput("jn3:16", options)).version, "apibible.greek");
});

test("changing Bibles selects the first available chapter when the old book is absent", async () => {
  for (const [version, previous, catalog, expected] of [
    ["apibible.newtestament", "Job 3:16", [
      { name: "Matthew", abbreviation: "Mat", numbers: [1, 2], chapters: 2 },
      { name: "John", abbreviation: "Jhn", chapters: 21 },
    ], "Matthew 1:1"],
    ["apibible.webu", "Daniel (Greek) 14:1", [
      { name: "Genesis", chapters: 50 }, { name: "Daniel", chapters: 12 },
    ], "Genesis 1:1"],
    ["apibible.partial", "Genesis 1:1", [
      { name: "Psalms", numbers: [3, 4], chapters: 4 },
    ], "Psalms 3:1"],
    ["KJV", "Tobit 2:3", [
      { name: "Empty", verseCounts: [0] }, { name: "Genesis", verseCounts: [31, 25] },
    ], "Genesis 1:1"],
  ]) {
    let attempts = 0;
    const { context: c, input } = harness({
      async getBookMetadata() { return { version, books: catalog }; },
      async resolveReference() { attempts++; return { reference: "John 3:16" }; },
    });
    Object.assign(c.state, { version, reference: previous, text: "Previous verse", currentSlideId: "old" });
    input.value = previous;
    c.bibleVerseSelection.verses.add(16);
    assert.equal(await c.selectBibleReferenceForVersion(version, previous), true);
    assert.equal(attempts, 0, "a missing book should not be guessed from a similar name");
    assert.equal(c.state.reference, expected);
    assert.equal(input.value, expected);
    assert.equal(c.state.text, "");
    assert.equal(c.state.currentSlideId, null);
    assert.deepEqual([...c.bibleVerseSelection.verses], [1]);
    assert.equal(c.bibleVerseSelection.anchor, 1);
  }
});

test("changing Bibles keeps a shared passage and its selected verses", async () => {
  const { context: c, input } = harness({
    async resolveReference(version, reference) {
      return { version, reference, book: "John", chapter: 3, verse: 16, selectedVerses: [16, 18] };
    },
  });
  assert.equal(await c.selectBibleReferenceForVersion("KJV", "Jn 3:16,18"), true);
  assert.equal(input.value, "John 3:16,18");
  assert.deepEqual([...c.bibleVerseSelection.verses], [16, 18]);
});

test("a late first-book lookup cannot overwrite a newer version selection", async () => {
  const pending = deferred();
  const { context: c, input } = harness({ getBookMetadata: () => pending.promise });
  const change = c.selectBibleReferenceForVersion("KJV", "Tobit 1:1");
  c.state.version = "NIV";
  input.value = "Matthew 2:3";
  pending.resolve({ version: "KJV", books: [{ name: "Genesis", chapters: 50 }] });
  assert.equal(await change, false);
  assert.equal(input.value, "Matthew 2:3");
});

test("space-separated chapter and verse work in lookups and realtime suggestions", async () => {
  const { context: c } = harness();
  for (const [input, expected] of [
    ["1 John 1 1", "1 John 1:1"],
    ["Ex 20 8", "Exodus 20:8"],
    ["  Ex   20   8  ", "Exodus 20:8"],
    ["1jn1 1", "1 John 1:1"],
    ["Ex 20 8-11", "Exodus 20:8-11"],
    ["4 Mac 1 1", "4 Maccabees 1:1"],
    ["1 John 1", "1 John 1"],
    ["Ex 20", "Exodus 20"],
  ]) {
    const resolved = await c.normalizeBibleReferenceInput(input, "KJV");
    assert.equal(resolved.reference, expected, input);
    const suggestions = await c.bibleReferenceSuggestionsForInput(input);
    assert.equal(suggestions[0].value, expected, input);
  }
  const parsed = await c.parseBibleReferenceLookupInput("Ex 20 8 nkjv", { allowVersionSuffix: true });
  assert.equal(parsed.reference, "Exodus 20:8");
  assert.equal(parsed.version, "NKJV");
});

test("testament/category metadata and non-string aliases are not book aliases", async () => {
  const { context: c } = harness();
  const lookup = await c.bibleBookLookupForVersion("KJV");
  for (const alias of ["ot", "nt", "law", "gospels"]) {
    assert.equal(lookup.aliasToBook.has(alias), false, alias);
  }
  assert.equal(await c.resolveCanonicalBibleBookName("NT", "KJV"), "");
  const aliases = c.collectBibleBookAliasStrings({ name: "John", aliases: [123, {}, "Jn"] });
  assert.equal(aliases.has("123"), false);
  assert.equal(aliases.has("[object Object]"), false);
  assert.equal(aliases.has("Jn"), true);
});

test("ambiguous API aliases and fuzzy ties never select the first book", async () => {
  const { context: c } = harness({
    async getBookMetadata(version) {
      return { version, books: books.map((book) => ({
        ...book,
        aliases: [...(book.aliases || []), ...(["Matthew", "Mark"].includes(book.name) ? ["ma"] : [])],
      })) };
    },
  });
  assert.equal(await c.resolveCanonicalBibleBookName("ma", "KJV"), "");
  assert.equal(await c.resolveCanonicalBibleBookName("matk", "KJV"), "");
  assert.equal(await c.resolveCanonicalBibleBookName("gnesis", "KJV"), "Genesis");
});

test("canonical names outrank another book's alias", async () => {
  const { context: c } = harness({
    async getBookMetadata(version) {
      return { version, books: [{ name: "Exodus", aliases: ["Genesis"] }, { name: "Genesis" }] };
    },
  });
  assert.equal(await c.resolveCanonicalBibleBookName("Genesis", "KJV"), "Genesis");
});

test("fuzzy matching preserves numbered books, including books beyond three", async () => {
  const { context: c } = harness();
  assert.equal(await c.resolveCanonicalBibleBookName("2 John", "KJV"), "");
  assert.equal(await c.resolveCanonicalBibleBookName("1 Jhon", "KJV"), "1 John");
  assert.equal(await c.resolveCanonicalBibleBookName("4 Maccabes", "KJV"), "4 Maccabees");
});

test("alias indexes contain only books from the requested translation", async () => {
  const { context: c } = harness({
    async getBookMetadata(version) {
      return { version, books: version === "NIV" ? [{ name: "John", abbreviation: "Jn" }] : books };
    },
  });
  assert.equal(await c.resolveCanonicalBibleBookName("Tobit", "KJV"), "Tobit");
  assert.equal(await c.resolveCanonicalBibleBookName("Tobit", "NIV"), "");
});

test("failed metadata requests are shared in flight but retried afterwards", async () => {
  for (const failure of ["throw", "error", "wrong-version", "malformed"]) {
    const first = deferred();
    let calls = 0;
    const { context: c } = harness({
      getBookMetadata(version) {
        calls += 1;
        return calls === 1 ? first.promise : Promise.resolve({ version, books });
      },
    });
    const a = c.bibleBookLookupForVersion("KJV");
    const b = c.bibleBookLookupForVersion("KJV");
    assert.equal(calls, 1);
    if (failure === "throw") first.reject(new Error("temporary failure"));
    else if (failure === "error") first.resolve({ error: "not ready" });
    else if (failure === "wrong-version") first.resolve({ version: "NIV", books });
    else first.resolve({ version: "KJV" });
    assert.equal(await a, null);
    assert.equal(await b, null);
    assert.ok((await c.bibleBookLookupForVersion("KJV")).aliasToBook.size > 0);
    assert.equal(calls, 2, failure);
    await c.bibleBookLookupForVersion("KJV");
    assert.equal(calls, 2, "successful metadata is cached");
  }
});

test("explicit translation suffix does not bypass source-version ownership", async () => {
  const response = deferred();
  const { context: c } = harness({ suggestReferences: () => response.promise });
  const request = c.bibleReferenceSuggestionsForInput("jn3:16 niv");
  await new Promise(setImmediate);
  c.state.version = "NKJV";
  response.resolve(suggestionResult("NIV", "John 3:16"));
  assert.equal((await request).length, 0);
});

test("newer suggestions win even when old replies arrive last", async () => {
  const pending = [];
  const { context: c, input, suggestions } = harness({
    suggestReferences(version, query) {
      const request = deferred();
      pending.push({ ...request, version, query });
      return request.promise;
    },
  });
  input.value = "jn3:16";
  const old = c.renderBibleReferenceSuggestions();
  await new Promise(setImmediate);
  input.value = "ex1:1";
  const latest = c.renderBibleReferenceSuggestions();
  await new Promise(setImmediate);
  pending[1].resolve(suggestionResult("KJV", "Exodus 1:1"));
  await latest;
  assert.equal(suggestions.children[0].dataset.referenceValue, "Exodus 1:1");
  pending[0].resolve(suggestionResult("KJV", "John 3:16"));
  await old;
  assert.equal(suggestions.children[0].dataset.referenceValue, "Exodus 1:1");
});

test("a new request immediately removes selectable obsolete rows", async () => {
  const { context: c, input, suggestions, api } = harness();
  input.value = "jn3:16";
  await c.renderBibleReferenceSuggestions();
  assert.equal(suggestions.hidden, false);
  const response = deferred();
  api.suggestReferences = () => response.promise;
  input.value = "ex1:1";
  const request = c.renderBibleReferenceSuggestions();
  assert.equal(suggestions.hidden, true);
  assert.equal(suggestions.children.length, 0);
  await new Promise(setImmediate);
  response.resolve(suggestionResult("KJV", "Exodus 1:1"));
  await request;
});

test("dismissal, changed input, and changed translations prevent late rendering", async () => {
  for (const change of ["dismiss", "input", "state-version", "control-version"]) {
    const response = deferred();
    const { context: c, input, suggestions, versionSelect } = harness({
      suggestReferences: () => response.promise,
    });
    input.value = "jn3:16 niv";
    const request = c.renderBibleReferenceSuggestions();
    await new Promise(setImmediate);
    if (change === "dismiss") c.hideBibleReferenceSuggestions();
    else if (change === "input") input.value = "";
    else if (change === "state-version") c.state.version = "NKJV";
    else versionSelect.value = "NKJV";
    response.resolve(suggestionResult("NIV", "John 3:16"));
    await request;
    assert.equal(suggestions.hidden, true, change);
    assert.equal(suggestions.children.length, 0, change);
  }
});

test("an obsolete empty reply cannot hide newer suggestions", async () => {
  const oldResponse = deferred();
  let calls = 0;
  const { context: c, input, suggestions } = harness({
    suggestReferences(version, query) {
      calls += 1;
      return calls === 1 ? oldResponse.promise : Promise.resolve(suggestionResult(version, query));
    },
  });
  input.value = "jn3:16";
  const old = c.renderBibleReferenceSuggestions();
  await new Promise(setImmediate);
  input.value = "ex1:1";
  await c.renderBibleReferenceSuggestions();
  oldResponse.resolve({ version: "KJV", suggestions: [] });
  await old;
  assert.equal(suggestions.hidden, false);
  assert.equal(suggestions.children[0].dataset.referenceValue, "Exodus 1:1");
});

test("show-all metadata responses also respect dismissal", async () => {
  const metadata = deferred();
  const { context: c, suggestions } = harness({ getBookMetadata: () => metadata.promise });
  const request = c.renderBibleReferenceSuggestions({ showAll: true });
  c.hideBibleReferenceSuggestions();
  metadata.resolve({ version: "KJV", books });
  await request;
  assert.equal(suggestions.hidden, true);
  assert.equal(suggestions.children.length, 0);
});
test("Recent Scriptures migrates saved text and keeps only the reference and translation on every write", () => {
  const { context } = harness();
  const key = "ems.bibleRecentScriptures";
  const storage = new Map([[key, JSON.stringify([
    { reference: "John 3:16, 18", version: "KJV-EW", text: "Old text", selectedVerses: [16, 18] },
    { reference: "john 3:16,18", version: "KJV-EW", text: "Duplicate" },
    { reference: "John 3:16,18", version: "KJV", attribution: { text: "Old attribution" } },
  ])]]);
  context.window = { localStorage: {
    getItem: (name) => storage.get(name),
    setItem: (name, value) => storage.set(name, value),
  } };
  vm.runInContext(`
    ${section("const BIBLE_RECENT_STORAGE_KEY", "const LAST_BIBLE_VERSION_SETTING_KEY")}
    ${section("function loadRecentScriptures()", "function renderRecentScriptures()")}
    ${section("function rememberRecentScripture(", "async function openRecentScripture(")}
    function renderRecentScriptures() {}
  `, context);
  const reference = "John 3:16,18";
  assert.deepEqual(JSON.parse(storage.get(key)), [
    { reference, version: "KJV-EW" }, { reference, version: "KJV" },
  ]);
  context.rememberRecentScripture({ reference, version: "KJV", text: "Fresh text" });
  assert.deepEqual(JSON.parse(storage.get(key)), [
    { reference, version: "KJV" }, { reference, version: "KJV-EW" },
  ]);
});

test("reopening a recent passage uses the installed translation and ignores stale text", async () => {
  const { context, input, versionSelect } = harness();
  const item = { reference: "John 3:16,18", version: "NIV", text: "Old text" };
  context.setBibleDesignerVersion = (version) => {
    context.state.version = version;
    versionSelect.value = version;
  };
  context.jumpBibleReferenceToBrowser = async ({ previewChapter }) => {
    assert.equal(previewChapter, true);
    assert.equal(versionSelect.value, item.version);
    assert.equal(input.value, item.reference);
    context.state.text = "Fresh text";
    return true;
  };
  context.setBibleVerseSelectionFromEntry = () => {};
  context.syncBibleVerseListSelection = () => {};
  const remembered = [];
  context.rememberRecentScripture = (entry) => remembered.push(entry);
  context.showGnomeToast = () => {};
  vm.runInContext(section("async function openRecentScripture(", "function clearRecentScriptures()"), context);
  assert.equal(await context.openRecentScripture(item), true);
  assert.equal(context.state.text, "Fresh text");
  context.jumpBibleReferenceToBrowser = async () => false;
  assert.equal(await context.openRecentScripture(item), false);
  assert.equal(await context.openRecentScripture({ ...item, version: "Missing" }), false);
  assert.equal(remembered.length, 1);
});

test("the Bible information panel shows available plugin notices and clears them when switching versions", () => {
  const { context } = harness();
  const panel = { classList: { toggle() {} } };
  context.document.getElementById = () => panel;
  const plugin = { source: "ewb", copyright: "© Publisher", license: "Line one\nLine two" };
  context.bibleVersionMetadata = () => plugin;
  vm.runInContext(section("function bibleAttributionText(", "function syncBibleSelectorsFromState("), context);
  context.syncBibleVersionAttributionDisplay();
  assert.equal(panel.textContent, "Copyright\n© Publisher\n\nLicense\nLine one\nLine two");
  delete plugin.license;
  context.syncBibleVersionAttributionDisplay();
  assert.equal(panel.textContent, "Copyright\n© Publisher");
  delete plugin.copyright;
  context.syncBibleVersionAttributionDisplay();
  assert.equal(panel.hidden, true);
  context.bibleVersionMetadata = () => ({ attribution: { text: "EMS attribution" } });
  context.syncBibleVersionAttributionDisplay();
  assert.equal(panel.textContent, "EMS attribution");
  assert.equal(panel.hidden, false);
});

test("Recent Scriptures hides unavailable EasyWorship references and restores them after opt-in", () => {
  const history = [{ version: "DARBY", reference: "Genesis 1:1" }];
  const versions = new Map([["KJV", {}]]);
  const panel = new Element();
  const count = new Element();
  const list = new Element();
  list.replaceChildren = () => { list.children = []; };
  const context = vm.createContext({
    bibleRecentScriptures: history,
    bibleVersionMetadataByKey: versions,
    document: {
      getElementById: (id) => ({ bibleRecentSection: panel, bibleRecentCount: count, bibleRecentList: list })[id],
      createElement: () => Object.assign(new Element(), { append(...children) { this.children.push(...children); } }),
    },
  });
  vm.runInContext(section("function renderRecentScriptures()", "function rememberRecentScripture("), context);
  context.renderRecentScriptures();
  assert.equal(panel.hidden, true);
  assert.equal(count.textContent, "0");
  versions.set("DARBY", {});
  context.renderRecentScriptures();
  assert.equal(panel.hidden, false);
  assert.equal(list.children[0].attributes["aria-label"], "Open Genesis 1:1 in DARBY");
  assert.equal(count.textContent, "1");
});

test("a temporary Bible service failure preserves the project's translation", async () => {
  const { context } = harness({
    waitForReady: async () => { throw new Error("sidecar restarting"); },
  });
  const item = { bible: { version: "RSV", reference: "Genesis 1:1" } };
  Object.assign(context, {
    mediaQueue: [item],
    isQueueItemBible: () => true,
    projectBibleReferenceEntryForQueueItem: item => item.bible,
    console: { error() {} },
  });
  vm.runInContext(section("async function fallbackUnavailableBibleTranslationsOnLoad", "function hideScheduleBibleContextMenu"), context);
  assert.equal(await context.fallbackUnavailableBibleTranslationsOnLoad(), false);
  assert.deepEqual(item, { bible: { version: "RSV", reference: "Genesis 1:1" } });
});

test("a failed verse lookup from an earlier translation leaves the current preview alone", async () => {
  const { context, input } = harness();
  const started = deferred();
  const lookup = deferred();
  Object.assign(context.state, { version: "RSV", reference: "Genesis 1:1", text: "Current preview" });
  input.value = context.state.reference;
  Object.assign(context, {
    syncBibleStateFromControls: async () => true,
    lookupBibleReference: () => { started.resolve(); return lookup.promise; },
    setBiblePreviewText: () => assert.fail("obsolete lookup changed preview"),
  });
  vm.runInContext(section("async function refreshBibleLookupPreview", "async function currentBibleQueueEntry"), context);
  const request = context.refreshBibleLookupPreview({ showMissing: true });
  await started.promise;
  context.state.version = "NVI";
  lookup.resolve(null);
  assert.equal(await request, false);
  assert.equal(context.state.text, "Current preview");
});
