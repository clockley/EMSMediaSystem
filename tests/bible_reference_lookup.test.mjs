import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "./helpers/owner-vm.mjs";
import { isWebBibleVersion } from "../src/shared/bible-providers.mjs";
import {
  bibleChapterNumbers,
  bibleTextVerseRows,
  normalizeScriptureReference,
  parseScriptureReference,
  selectBibleVerseRows,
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
    async getText(version) { return { version, verseRows: [{ verseNumber: 1, text: "First" }] }; },
    async resolveReference(version, reference) {
      return { version, reference, book: "John", chapter: 3, verse: 16 };
    },
    async suggestReferences(version, reference) { return suggestionResult(version, reference); },
    ...overrides,
  };
  const context = vm.createContext({
    bibleAPI: api,
    bibleVerseSelection: { verses: new Set(), anchor: 0 },
    bibleChapterNumbers,
    bibleTextVerseRows,
    selectBibleVerseRows,
    isWebBibleVersion,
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

test("web book suggestions and version fallback respect the first available chapter and verse", async () => {
  const version = "apibible.partial";
  const reads = [];
  const { context: c, input } = harness({
    async getBookMetadata() {
      return { version, books: [{ name: "John", code: "JHN", chapters: 5, numbers: [5, 3] }] };
    },
    async suggestReferences() {
      return { version, suggestions: [{ type: "book", book: "John", chapter: 3, reference: "John 3" }] };
    },
    async getText(...args) {
      reads.push(args);
      return { version, verseRows: [{ verseNumber: 16, text: "First" }] };
    },
  });
  c.state.version = version;
  assert.equal((await c.bibleReferenceSuggestionsForInput("Joh"))[0].value, "John 3");
  assert.equal((await c.bibleReferenceAllBooks())[0].value, "John 3");
  assert.deepEqual(reads, []);
  assert.equal(await c.selectBibleReferenceForVersion(version, "Genesis 1:1"), true);
  assert.deepEqual(reads, [[version, "John", "3"]]);
  assert.equal(input.value, "John 3:16");
  assert.deepEqual([...c.bibleVerseSelection.verses], [16]);
});

test("web reference errors keep the current selection and never load a substitute passage", async () => {
  const version = "apibible.partial";
  const { context: c, input, versionSelect } = harness({
    async resolveReference(key, reference) {
      assert.equal(key, version);
      assert.equal(reference, input.value);
      return { version, error: "Verse unavailable." };
    },
  });
  const messages = [];
  Object.assign(c, { showGnomeToast: message => messages.push(message), setBibleNavigatorMode() {} });
  vm.runInContext(section("async function jumpBibleReferenceToBrowser", "async function openBibleWorkspaceFromButton"), c);
  vm.runInContext(section("async function syncBibleStateFromControls", "async function setBiblePreviewText"), c);
  versionSelect.value = version;
  Object.assign(c.state, { version, reference: "John 3:16", text: "Current" });
  for (const reference of ["John 3:17", "John 3x:16", "John 3:", "John 3:16 19"]) {
    input.value = reference;
    assert.equal(await c.jumpBibleReferenceToBrowser(), false);
    assert.equal(messages.at(-1), "Verse unavailable.");
    assert.equal(await c.syncBibleStateFromControls(), false);
    assert.equal(c.state.reference, "John 3:16");
    assert.equal(c.state.text, "Current");
  }
});

test("one web jump resolves once and reuses the displayed chapter for its preview", async () => {
  const version = "apibible.partial";
  const calls = [];
  const { context: c, input, versionSelect } = harness({
    async resolveReference(key, reference) {
      calls.push(["resolve", key, reference]);
      return { version: key, reference, book: "John", chapter: 3, verse: 16,
        verseSelector: "16-17,19", selectedVerses: [16, 17, 19] };
    },
    async getText(key, book, chapter) {
      calls.push(["getText", key, book, chapter]);
      return { version: key, chapter, attribution: { viewId: "view", expiresAt: Date.now() + 60_000 },
        verseRows: [
          { verseNumber: 16, verseEnd: 17, text: "Combined" },
          { verseNumber: 18, text: "Unselected" }, { verseNumber: 19, text: "Last" },
        ] };
    },
    async getPassage() { calls.push(["getPassage"]); },
  });
  versionSelect.value = c.state.version = version;
  input.value = "John 3:16-17,19";
  Object.assign(c, {
    setBibleNavigatorMode() {}, syncBibleSelectorsFromState() {}, syncBibleVersionAttributionDisplay() {},
    renderBibleVerseList: () => c.bibleAPI.getText(c.state.version, c.state.book, String(c.state.chapter)),
    scrollBibleViewerToCurrentVerse() {}, syncBibleVerseListSelection() {}, normalizeScriptureLook: value => value,
    readSlideTransitionControls() {}, getBibleDesignerStyle: () => ({}), bibleAttributionForVersion() {},
    applyBiblePreview() {}, syncActiveScheduledBiblePresentation() {}, async syncShowNowBiblePresentation() {},
  });
  vm.runInContext([
    section("async function syncBibleStateFromControls", "async function setBiblePreviewText"),
    section("function bibleEntryTextForVerseRows(", "async function bibleVerseRowsForEntry("),
    section("function setBibleVerseSelectionFromEntry(", "function scrollBibleViewerToCurrentVerse("),
    section("function previewFromBibleChapter(", "async function currentBibleQueueEntry"),
    section("async function refreshBibleBrowser(", "async function openBibleWorkspaceFromButton"),
  ].join("\n"), c);
  assert.equal(await c.jumpBibleReferenceToBrowser(), true);
  assert.equal(c.state.text, "16. Combined\n19. Last");
  assert.deepEqual([...c.state.selectedVerses], [16, 19]);
  assert.deepEqual([...c.bibleVerseSelection.verses], [16, 19]);
  assert.equal(await c.syncBibleStateFromControls(), true, "changing a look needs no read");
  assert.equal(c.state.attribution.viewId, "view");
  assert.deepEqual(calls, [["resolve", version, input.value], ["getText", version, "John", "3"]]);
});

test("failed web catalogs do not trigger immediate resolution or suggestion retries", async () => {
  const version = "apibible.partial";
  const calls = [];
  const { context: c } = harness({
    async getBookMetadata() { calls.push("books"); throw new Error("offline"); },
    async resolveReference() { calls.push("resolve"); },
    async suggestReferences() { calls.push("suggest"); },
  });
  c.state.version = version;
  assert.ok((await c.normalizeBibleReferenceInput("John 3:16", version, { includeWebError: true })).error);
  assert.deepEqual(calls, ["books"]);
  assert.equal((await c.bibleReferenceSuggestionsForInput("John 3")).length, 0);
  assert.deepEqual(calls, ["books", "books"], "the next action may retry");
});

test("version changes stay in a known chapter on omissions and never fall back on outages", async () => {
  const version = "apibible.partial";
  for (const failure of ["verse", "metadata", "network"]) {
    const reads = [];
    const { context: c, input } = harness({
      async getBookMetadata() {
        reads.push("books");
        if (failure === "metadata") throw new Error("offline");
        return { version, books: [{ name: "Genesis", numbers: [1] }, { name: "John", numbers: [3] }] };
      },
      async resolveReference() {
        reads.push("resolve");
        if (failure === "network") throw new Error("offline");
        return { version, error: "Verse unavailable.", book: "John", chapter: 3, firstAvailableVerse: 16 };
      },
      async getText() { reads.push("another chapter"); },
    });
    c.state.version = version;
    input.value = "John 3:15";
    assert.equal(await c.selectBibleReferenceForVersion(version, input.value), failure === "verse");
    assert.equal(input.value, failure === "verse" ? "John 3:16" : "John 3:15");
    assert.deepEqual(reads, failure === "metadata" ? ["books"] : ["books", "resolve"]);
  }
});

test("a late fallback cannot replace a newer reference in the same edition", async () => {
  const version = "apibible.partial";
  const first = deferred();
  const { context: c, input } = harness({
    async getBookMetadata() { return { version, books: [{ name: "John", numbers: [3] }] }; },
    getText: () => first.promise,
  });
  c.state.version = version;
  input.value = "Genesis 1:1";
  const old = c.selectBibleReferenceForVersion(version, input.value);
  await new Promise(setImmediate);
  assert.equal(await c.selectBibleReferenceForVersion(version, "John 3:16"), true);
  first.resolve({ version, verseRows: [{ verseNumber: 1, text: "Old" }] });
  assert.equal(await old, false);
  assert.equal(input.value, "John 3:16");
});

test("Shift-click skips missing rows and late replies cannot restore a previous chapter", async () => {
  const version = "apibible.partial";
  const { context: c, api } = harness();
  Object.assign(c.state, { version, book: "John", chapter: 3 });
  const list = new Element();
  list.hidden = false;
  const views = [];
  let visible = false;
  const handlers = new Map();
  list.addEventListener = (event, handler) => handlers.set(event, handler);
  list.querySelectorAll = () => list.children;
  list.replaceChildren = () => { list.children = []; };
  c.document.getElementById = id => id === "bibleVerseList" ? list : null;
  Object.assign(c, {
    biblePurgeGeneration: 0, bibleVerseListRequestId: 0, MAX_WEB_BIBLE_SELECTED_VERSES: 100,
    bibleSearchState: { active: false }, isBibleWorkspaceVisible: () => visible,
    reportWebBibleUsage: event => views.push(event),
    cancelBibleVersePreviewSync() {}, syncBibleVerseListSelection() {}, scheduleSelectedBibleVersePreview() {},
    escapeHtml: text => text,
  });
  vm.runInContext([
    section("let renderedBibleBrowseView", "// A normal \"clear text\""),
    section("function selectedBibleVerseNumbers()", "function syncBibleVerseListSelection()"),
    section("async function renderBibleVerseList(", "async function refreshBibleBrowser("),
  ].join("\n"), c);
  const chapter = { version, chapter: "3", attribution: { viewId: "third" }, verseRows: [
    { verseNumber: 1, verseEnd: 2, text: "Combined" }, { verseNumber: 4, text: "Fourth" },
  ] };
  api.getText = async () => chapter;
  await c.renderBibleVerseList();
  const click = handlers.get("click");
  click({ target: { closest: () => list.children[0] } });
  click({ shiftKey: true, target: { closest: () => list.children[1] } });
  assert.deepEqual([...c.bibleVerseSelection.verses], [1, 4]);

  const slow = deferred();
  api.getText = () => slow.promise;
  c.state.chapter = 4;
  const older = c.renderBibleVerseList();
  assert.equal(list.children.length, 0, "no clickable John 3 rows while loading John 4");
  visible = true;
  c.reportVisibleBibleWorkspaceUsage();
  assert.equal(views.length, 0, "opening an empty list cannot report the removed chapter");
  c.state.chapter = 5;
  api.getText = async () => ({ version, chapter: "5", attribution: { viewId: "fifth" },
    verseRows: [{ verseNumber: 2, text: "New" }] });
  await c.renderBibleVerseList();
  slow.resolve({ ...chapter, chapter: "4" });
  assert.equal(await older, false);
  assert.deepEqual(list.children.map(row => row.dataset.text), ["New"]);
  assert.deepEqual(views.map(view => [view.viewId, view.displayKind, view.reference]), [["fifth", "browse", "John 5"]]);
});

test("bibleVerseList supports GNOME Shift/Ctrl pointer and keyboard selection and preserves contextmenu selection", async () => {
  const version = "KJV";
  const { context: c, api } = harness();
  Object.assign(c.state, { version, book: "John", chapter: 3 });
  const list = new Element();
  list.hidden = false;
  const handlers = new Map();
  const focused = [];
  list.addEventListener = (event, handler) => handlers.set(event, handler);
  list.querySelectorAll = () => list.children;
  list.replaceChildren = () => { list.children = []; };
  c.document.getElementById = id => id === "bibleVerseList" ? list : null;
  Object.assign(c, {
    biblePurgeGeneration: 0, bibleVerseListRequestId: 0, MAX_WEB_BIBLE_SELECTED_VERSES: 100,
    bibleSearchState: { active: false }, isBibleWorkspaceVisible: () => false,
    reportWebBibleUsage() {},
    cancelBibleVersePreviewSync() {}, syncBibleVerseListSelection() {}, scheduleSelectedBibleVersePreview() {},
    applySelectedBibleVersePreview: async () => {},
    showBibleTextContextMenu() {},
    referenceForSelectedBibleVerses: verses => `John 3:${verses.join(",")}`,
    escapeHtml: text => text,
    showGnomeToast() {},
  });
  vm.runInContext([
    section("let renderedBibleBrowseView", "// A normal \"clear text\""),
    section("function selectedBibleVerseNumbers()", "function syncBibleVerseListSelection()"),
    section("async function renderBibleVerseList(", "async function refreshBibleBrowser("),
  ].join("\n"), c);
  api.getText = async () => ({
    version,
    chapter: "3",
    verseRows: [1, 2, 3, 4, 5].map(verseNumber => ({ verseNumber, text: `V${verseNumber}` })),
  });
  await c.renderBibleVerseList();
  for (const row of list.children) {
    row.focus = () => focused.push(Number(row.dataset.verse));
  }
  const click = handlers.get("click");
  const keydown = handlers.get("keydown");
  const contextmenu = handlers.get("contextmenu");
  const evt = (row, extra = {}) => ({
    target: { closest: () => row },
    preventDefault() {},
    ...extra,
  });

  const selected = () => [...c.selectedBibleVerseNumbers()];

  // Select verse 1, Ctrl+click sole verse keeps it selected.
  click(evt(list.children[0]));
  assert.deepEqual([...c.bibleVerseSelection.verses], [1]);
  click(evt(list.children[0], { ctrlKey: true }));
  assert.deepEqual([...c.bibleVerseSelection.verses], [1]);

  // Ctrl+click verse 3 toggles it on and moves anchor to 3.
  click(evt(list.children[2], { ctrlKey: true }));
  assert.deepEqual(selected(), [1, 3]);
  assert.equal(c.bibleVerseSelection.anchor, 3);

  // Ctrl+Shift+click verse 5 additively adds 3..5 while preserving 1.
  click(evt(list.children[4], { ctrlKey: true, shiftKey: true }));
  assert.deepEqual(selected(), [1, 3, 4, 5]);

  // contextmenu on an already-selected verse keeps full selection and anchor.
  contextmenu(evt(list.children[0]));
  assert.deepEqual(selected(), [1, 3, 4, 5]);
  assert.equal(c.bibleVerseSelection.anchor, 3);

  // Ctrl+ArrowDown moves focus only without changing selection.
  keydown(evt(list.children[0], { key: "ArrowDown", ctrlKey: true }));
  assert.deepEqual(selected(), [1, 3, 4, 5]);
  assert.equal(focused.at(-1), 2);

  // Ctrl+Space toggles focused verse 2 on.
  keydown(evt(list.children[1], { key: " ", ctrlKey: true }));
  assert.deepEqual(selected(), [1, 2, 3, 4, 5]);
  assert.equal(c.bibleVerseSelection.anchor, 2);

  // Plain ArrowDown selects single verse 3.
  keydown(evt(list.children[1], { key: "ArrowDown" }));
  assert.deepEqual(selected(), [3]);
  assert.equal(c.bibleVerseSelection.anchor, 3);

  // Shift+ArrowDown extends range to [3, 4].
  keydown(evt(list.children[2], { key: "ArrowDown", shiftKey: true }));
  assert.deepEqual(selected(), [3, 4]);

  // Ctrl+A selects all visible verses.
  keydown(evt(list.children[3], { key: "a", ctrlKey: true }));
  assert.deepEqual(selected(), [1, 2, 3, 4, 5]);
});

test("typing a new reference supersedes a verse click even if the original row is still selected", async () => {
  const { context: c, input } = harness();
  const old = deferred();
  c.bibleEntryFromSelectedVerses = () => old.promise;
  c.bibleEntryMatchesCurrentVerseSelection = () => true;
  vm.runInContext(section("async function applySelectedBibleVersePreview(", "function previewFromBibleChapter("), c);
  const pending = c.applySelectedBibleVersePreview();
  input.value = "John 4:4";
  vm.runInContext("bibleReferenceRequestId++", c);
  old.resolve({ reference: "John 3:16", text: "Old" });
  assert.equal(await pending, false);
  assert.equal(input.value, "John 4:4");
});

test("a superseded catalog lookup never starts a content read", async () => {
  const version = "apibible.partial";
  const metadata = deferred();
  const reads = [];
  const { context: c } = harness({
    getBookMetadata: () => metadata.promise,
    async resolveReference() { reads.push("resolve"); },
    async getText() { reads.push("chapter"); },
  });
  c.state.version = version;
  const pending = c.selectBibleReferenceForVersion(version, "John 3:16");
  vm.runInContext("bibleReferenceRequestId++; bibleBookLookupRequestByVersion.clear()", c);
  metadata.resolve({ version, books: [{ name: "John", numbers: [3] }] });
  assert.equal(await pending, false);
  assert.deepEqual(reads, []);
  assert.equal(vm.runInContext("bibleBookLookupByVersion.size", c), 0);
});

test("the alias index is bounded and refreshes expired web catalogs", async () => {
  let requests = 0;
  const { context: c } = harness({
    async getBookMetadata(version) { requests++; return { version, books }; },
  });
  for (let i = 0; i < 40; i++) await c.bibleBookLookupForVersion("apibible.test" + i);
  assert.equal(vm.runInContext("bibleBookLookupByVersion.size", c), 32);
  const key = "apibible.test39";
  const latest = await c.bibleBookLookupForVersion(key);
  assert.equal(requests, 40);
  latest.expiresAt = 0;
  await c.bibleBookLookupForVersion(key);
  assert.equal(requests, 41);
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

test("typo suggestions cannot silently substitute another book in a partial web edition", async () => {
  const version = "apibible.partial";
  const { context: c } = harness({
    async getBookMetadata() { return { version, books: [{ name: "Jonah", code: "JON", numbers: [1] }] }; },
  });
  assert.equal(await c.normalizeBibleReferenceQueryForLookup("John 1:1", version), "John 1:1");
  assert.equal(await c.normalizeBibleReferenceQueryForLookup("JON 1:1", version), "Jonah 1:1");
  assert.equal(await c.normalizeBibleReferenceQueryForLookup("Jnoah 1:1", version, { suggesting: true }), "Jonah 1:1");
});

test("numbered web books in non-Latin scripts keep their distinct names", async () => {
  const version = "apibible.partial";
  const { context: c } = harness({
    async getBookMetadata() {
      return { version, books: [{ name: "1 Иоанна", numbers: [1] }, { name: "1 Петра", numbers: [1] }] };
    },
  });
  assert.equal(await c.normalizeBibleReferenceQueryForLookup("1 Иоанна 1:1", version), "1 Иоанна 1:1");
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
