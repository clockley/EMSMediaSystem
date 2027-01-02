import { referenceForBibleVerseNumbers } from "../src/control-window/app-bible-queue.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { adjacentBibleVerseEntry } from "../src/shared/bible-verse-navigation.mjs";
import { parseScriptureReference, selectBibleVerseRows } from "../src/shared/app-bible-reference-utils.mjs";

const books = [
  { name: "Genesis", abbreviation: "Gen", chapters: 2 },
  { name: "Empty", chapters: 0 },
  { name: "Tobit", abbreviation: "Tob", chapters: 1 },
  { name: "4 Maccabees", abbreviation: "4 Mac", chapters: 1 },
];
const chapters = {
  "Genesis 1": [1, 2, 4],
  "Genesis 2": [1, 2],
  "Tobit 1": [1, 2],
  "4 Maccabees 1": [1, 2],
};
function apiFixture() {
  return {
    async getBookMetadata(version) { return { version, books }; },
    async getText(version, book, chapter) {
      return {
        attribution: { abbreviation: version },
        verseRows: (chapters[`${book} ${chapter}`] || []).map((verseNumber) => ({
          verseNumber, text: `${book} ${chapter}:${verseNumber} text`,
        })),
      };
    },
  };
}
function entry(book = "Genesis", chapter = 1, verse = 1, extra = {}) {
  return { version: "TEST", book, chapter, verse, verseEnd: 0,
    reference: `${book} ${chapter}:${verse}`, selectedVerses: [verse], ...extra };
}
function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

test("adjacent verses skip omitted verse numbers in both directions", async () => {
  const next = await adjacentBibleVerseEntry(entry("Genesis", 1, 2), 1, apiFixture());
  assert.equal(next.reference, "Genesis 1:4");
  assert.equal(next.text, "Genesis 1:4 text");
  assert.deepEqual(next.selectedVerses, [4]);
  assert.equal(next.verseEnd, 0);
  const previous = await adjacentBibleVerseEntry(next, -1, apiFixture());
  assert.equal(previous.reference, "Genesis 1:2");
});

test("ranges advance beyond the last verse and go back before the first", async () => {
  const range = entry("Genesis", 1, 2, { verseEnd: 4, selectedVerses: [4, 2] });
  assert.equal((await adjacentBibleVerseEntry(range, 1, apiFixture())).reference, "Genesis 2:1");
  assert.equal((await adjacentBibleVerseEntry(range, -1, apiFixture())).reference, "Genesis 1:1");
  const legacyRange = { ...range, selectedVerses: [] };
  assert.equal((await adjacentBibleVerseEntry(legacyRange, 1, apiFixture())).reference, "Genesis 2:1");
});

test("navigation crosses chapters and follows the translation's book order", async () => {
  const api = apiFixture();
  assert.equal((await adjacentBibleVerseEntry(entry("Genesis", 1, 4), 1, api)).reference, "Genesis 2:1");
  assert.equal((await adjacentBibleVerseEntry(entry("Genesis", 2, 1), -1, api)).reference, "Genesis 1:4");
  assert.equal((await adjacentBibleVerseEntry(entry("Genesis", 2, 2), 1, api)).reference, "Tobit 1:1");
  assert.equal((await adjacentBibleVerseEntry(entry("Tobit", 1, 1), -1, api)).reference, "Genesis 2:2");
  assert.equal((await adjacentBibleVerseEntry(entry("Tobit", 1, 2), 1, api)).reference, "4 Maccabees 1:1");
});

test("navigation stops at Bible boundaries without wrapping", async () => {
  assert.equal(await adjacentBibleVerseEntry(entry(), -1, apiFixture()), null);
  assert.equal(await adjacentBibleVerseEntry(entry("4 Maccabees", 1, 2), 1, apiFixture()), null);
});

test("partial web editions never request unlisted chapters in either direction", async () => {
  const reads = [];
  const version = "apibible.partial";
  const api = {
    async getBookMetadata() {
      return { version, books: [
        { name: "Genesis", chapters: 5, numbers: [5, 3, 3] },
        { name: "John", chapters: 4, numbers: [4] },
      ] };
    },
    async getText(key, book, chapter) {
      assert.equal(key, version);
      reads.push(`${book} ${chapter}`);
      return { verseRows: [{ verseNumber: 1, text: "Verse" }] };
    },
  };
  const start = entry("Genesis", 3, 1, { version });
  await assert.rejects(adjacentBibleVerseEntry({ ...start, chapter: 4 }, 1, api), /valid Bible reference/);
  assert.deepEqual(reads, []);
  const next = await adjacentBibleVerseEntry(start, 1, api);
  const last = await adjacentBibleVerseEntry(next, 1, api);
  assert.equal(last.reference, "John 4:1");
  assert.equal((await adjacentBibleVerseEntry(last, -1, api)).reference, "Genesis 5:1");
  assert.equal((await adjacentBibleVerseEntry(next, -1, api)).reference, start.reference);
  assert.deepEqual(reads, ["Genesis 3", "Genesis 5", "Genesis 5", "John 4",
    "John 4", "Genesis 5", "Genesis 5", "Genesis 3"]);
});

test("chapter-only input navigates from chapter boundaries", async () => {
  const chapter = entry("Genesis", 2, 0, { selectedVerses: [], reference: "Genesis 2" });
  assert.equal((await adjacentBibleVerseEntry(chapter, 1, apiFixture())).reference, "Genesis 2:1");
  assert.equal((await adjacentBibleVerseEntry(chapter, -1, apiFixture())).reference, "Genesis 1:4");
});

test("empty chapters are skipped but API errors are not mistaken for boundaries", async () => {
  const api = apiFixture();
  const original = api.getText;
  api.getText = (version, book, chapter) => book === "Genesis" && chapter === "2"
    ? Promise.resolve({ verseRows: [] }) : original(version, book, chapter);
  assert.equal((await adjacentBibleVerseEntry(entry("Genesis", 1, 4), 1, api)).reference, "Tobit 1:1");
  api.getText = async () => ({ error: "Offline" });
  await assert.rejects(adjacentBibleVerseEntry(entry(), 1, api), /Offline/);
  api.getBookMetadata = async () => ({ version: "WRONG", books });
  await assert.rejects(adjacentBibleVerseEntry(entry(), 1, api), /Could not load Bible books/);
});

test("the resolver checks ownership after asynchronous metadata and text loads", async () => {
  for (const method of ["getBookMetadata", "getText"]) {
    let current = true;
    const api = apiFixture();
    const original = api[method];
    api[method] = async (...args) => { current = false; return original(...args); };
    assert.equal(await adjacentBibleVerseEntry(entry(), 1, api, () => current), null);
  }
});

const workspace = await readFile(new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url), "utf8");
const navigationCode = workspace.slice(
  workspace.indexOf("function cancelBibleVerseNavigation()"),
  workspace.indexOf("async function nextBibleVerseEntryFromDesigner()"),
);

function navigationHarness({ follow = false, live = false, api = apiFixture(), render = async () => {}, take = async () => {} } = {}) {
  const state = entry();
  const elements = new Map([
    ["bibleReferenceInput", { value: state.reference }],
    ["bibleVersionSelect", { value: state.version }],
    ["bibleVerseFollowLive", { checked: follow }],
    ["biblePreviousVerseBtn", {}], ["bibleNextVerseBtn", {}],
    ["bibleVerseNavigationMode", {}],
    ["bibleVerseNavigation", { setAttribute() {} }],
  ]);
  const previews = [];
  const takes = [];
  const toasts = [];
  let selected = [1];
  const context = vm.createContext({
    bibleDesignerState: state,
    document: { getElementById: (id) => elements.get(id) },
    adjacentBibleVerseEntry,
    bibleAPI: api,
    selectedBibleVerseNumbers: () => selected,
    cancelBibleVersePreviewSync() {},
    hideBibleReferenceSuggestions() {},
    async normalizeBibleReferenceInput(input, version) {
      const parsed = parseScriptureReference(input);
      return { ...parsed, version, reference: input, selectedVerses: [], verseEnd: parsed.verseEnd || 0 };
    },
    setBibleDesignerVersion(version) { state.version = version; },
    setBibleVerseSelectionFromEntry(next) { selected = [...next.selectedVerses]; },
    setBibleNavigatorMode() {},
    syncBibleSelectorsFromState() {
      elements.get("bibleReferenceInput").value = state.reference;
      elements.get("bibleVersionSelect").value = state.version;
    },
    getBibleDesignerStyle: () => ({}),
    renderBibleVerseList: render,
    applyBiblePreview(value, options) { previews.push({ reference: value.reference, options }); },
    scrollBibleViewerToCurrentVerse() {},
    isScripturePresentationLive: () => live,
    async performShowBibleTextNow({ isCurrent = () => true } = {}) {
      await take();
      if (!isCurrent()) return false;
      takes.push(state.reference);
      return true;
    },
    showGnomeToast(message) { toasts.push(message); },
  });
  vm.runInContext(`
    let bibleVerseNavigationTail = Promise.resolve();
    let bibleVerseNavigationEpoch = 0;
    let bibleVerseNavigationPending = 0;
    let bibleVerseNavigationBoundary = null;
    ${navigationCode}
  `, context);
  return { context, state, elements, previews, takes, toasts };
}

test("rapid navigation clicks execute in order rather than losing steps", async () => {
  const { context: c, state, previews, takes } = navigationHarness({ live: true });
  assert.deepEqual(await Promise.all([c.navigateBibleVerse(1), c.navigateBibleVerse(1), c.navigateBibleVerse(1)]), [true, true, true]);
  assert.equal(state.reference, "Genesis 2:1");
  assert.deepEqual(previews.map((value) => value.reference), ["Genesis 1:2", "Genesis 1:4", "Genesis 2:1"]);
  assert.deepEqual(takes, [], "preview-only must not touch an existing live output");
});

test("Follow Live takes each step only when Scripture is already live", async () => {
  for (const live of [false, true]) {
    const { context: c, takes } = navigationHarness({ follow: true, live });
    await Promise.all([c.navigateBibleVerse(1), c.navigateBibleVerse(1)]);
    assert.deepEqual(takes, live ? ["Genesis 1:2", "Genesis 1:4"] : []);
  }
});

test("manual input changes cancel an in-flight lookup and all queued steps", async () => {
  const text = deferred();
  const api = apiFixture();
  api.getText = () => text.promise;
  const { context: c, elements, state, previews } = navigationHarness({ api });
  const first = c.navigateBibleVerse(1);
  const second = c.navigateBibleVerse(1);
  await new Promise(setImmediate);
  elements.get("bibleReferenceInput").value = "Tobit 1:1";
  text.resolve({ verseRows: [{ verseNumber: 2, text: "Old text" }] });
  assert.equal(await first, false);
  assert.equal(await second, false);
  assert.equal(state.reference, "Genesis 1:1");
  assert.deepEqual(previews, []);
});

test("a cancelled request cannot cancel navigation in a newer epoch", async () => {
  const text = deferred();
  const api = apiFixture();
  const original = api.getText;
  let calls = 0;
  api.getText = (...args) => ++calls === 1 ? text.promise : original(...args);
  const { context: c, state } = navigationHarness({ api });
  const old = c.navigateBibleVerse(1);
  await new Promise(setImmediate);
  c.cancelBibleVerseNavigation();
  const latest = c.navigateBibleVerse(1);
  text.resolve({ verseRows: [{ verseNumber: 2, text: "Old text" }] });
  assert.equal(await old, false);
  assert.equal(await latest, true);
  assert.equal(state.reference, "Genesis 1:2");
});

test("selection changes during chapter rendering prevent preview and live updates", async () => {
  const rendered = deferred();
  const { context: c, elements, previews, takes } = navigationHarness({
    follow: true, live: true, render: () => rendered.promise,
  });
  const request = c.navigateBibleVerse(1);
  const queued = c.navigateBibleVerse(1);
  await new Promise(setImmediate);
  elements.get("bibleVersionSelect").value = "OTHER";
  rendered.resolve();
  assert.equal(await request, false);
  assert.equal(await queued, false);
  assert.deepEqual(previews, []);
  assert.deepEqual(takes, []);
});

test("turning Follow Live off cancels a preparing take and queued steps", async () => {
  const taking = deferred();
  const { context: c, elements, takes } = navigationHarness({
    follow: true, live: true, take: () => taking.promise,
  });
  const request = c.navigateBibleVerse(1);
  const queued = c.navigateBibleVerse(1);
  await new Promise(setImmediate);
  elements.get("bibleVerseFollowLive").checked = false;
  c.cancelBibleVerseNavigation();
  taking.resolve();
  await request;
  assert.equal(await queued, false);
  assert.deepEqual(takes, []);
});

test("Show Now's navigation guard is checked after text resolution, before any output take", async () => {
  const text = deferred();
  let current = true;
  const context = vm.createContext({ currentBibleTextOnlyEntry: () => text.promise });
  vm.runInContext(workspace.slice(
    workspace.indexOf("async function performShowBibleTextNow("),
    workspace.indexOf("async function slipstreamBiblePresentation("),
  ), context);
  const request = context.performShowBibleTextNow({ isCurrent: () => current });
  current = false;
  text.resolve({ bible: entry() });
  assert.equal(await request, false);
});

test("boundary buttons disable and API errors leave navigation retryable", async () => {
  const { context: c, elements, toasts } = navigationHarness();
  assert.equal(await c.navigateBibleVerse(-1), false);
  assert.equal(elements.get("biblePreviousVerseBtn").disabled, true);
  assert.equal(elements.get("bibleNextVerseBtn").disabled, false);
  assert.deepEqual(toasts, ["Beginning of Bible"]);
  c.cancelBibleVerseNavigation();
  assert.equal(elements.get("biblePreviousVerseBtn").disabled, false,
    "manual selection changes clear the old boundary immediately");
  const api = apiFixture();
  api.getText = async () => { throw new Error("Temporary failure"); };
  const retryable = navigationHarness({ api });
  assert.equal(await retryable.context.navigateBibleVerse(1), false);
  assert.equal(retryable.elements.get("bibleNextVerseBtn").disabled, false);
  api.getText = apiFixture().getText;
  assert.equal(await retryable.context.navigateBibleVerse(1), true);
});

test("verse controls expose accessible symbolic actions and a default-off switch", async () => {
  const template = await readFile(new URL("../src/shared/app-ui-templates.mjs", import.meta.url), "utf8");
  const css = await readFile(new URL("../src/main.css", import.meta.url), "utf8");
  assert.match(template, /id="biblePreviousVerseBtn"[^>]*aria-label="Previous verse"/);
  assert.match(template, /id="bibleNextVerseBtn"[^>]*aria-label="Next verse"/);
  assert.match(template, /id="bibleVerseNavigationMode" role="status">Preview only/);
  const input = template.match(/<input[^>]*id="bibleVerseFollowLive"[^>]*>/)?.[0];
  assert.ok(input);
  assert.match(input, /role="switch"/);
  assert.doesNotMatch(input, /\bchecked\b/);
  assert.match(css, /\.bible-verse-navigation__buttons button:focus-visible/);
});
test("remote steps through a scheduled passage and stops at its boundaries", async () => {
  const slides = ["v16", "v17", "v18"].map(slideId => ({ slideId }));
  const presentation = { slides };
  const designer = { currentSlideId: "v16" };
  const displayed = [];
  const context = vm.createContext({
    bibleDesignerState: designer,
    ensureBibleDesignerSyncedToLive: async () => ({
      scheduled: true, presentation, message: { slideId: designer.currentSlideId },
    }),
    buildBibleTextMessage: () => ({ resolvedPresentation: presentation }),
    SCRIPTURE_LOOK_LOWER_THIRD: "lowerThird",
    scriptureCursorForSlide: slide => slide,
    resolveScriptureSlideForCursor: (_slides, cursor) => cursor,
    previewCueIndex: -1, currentQueueIndex: 0, mediaQueue: [{ bible: {} }],
    bibleEntryMatchesQueueItemShallow: () => true,
    currentBibleEditorTargetIndex: () => 0,
    scripturePresentationSource: () => ({ id: "scheduled" }),
    scripturePresentation: { state: { status: "live", source: { id: "scheduled" } }, dispatch() {} },
    SCRIPTURE_FOLLOW_MODE: { LINKED: "linked" },
    applyBiblePreview() {}, saveMediaFile() {},
    syncActiveScheduledBiblePresentation() {
      displayed.push(designer.currentSlideId);
      return true;
    },
    async syncShowNowBiblePresentation() { return false; },
  });
  for (const [start, end] of [
    ["function selectScriptureResolvedSlide(", "function hideBibleSlideNavigator("],
    ["async function remoteScriptureStep(", "async function remoteScriptureListSlides("],
  ]) {
    vm.runInContext(workspace.slice(workspace.indexOf(start), workspace.indexOf(end)), context);
  }
  for (const [direction, moved] of [[-1, false], [1, true], [1, true], [1, false], [-1, true]]) {
    assert.equal(await context.remoteScriptureStep(direction), moved);
  }
  assert.deepEqual(displayed, ["v17", "v18", "v17"]);
  assert.equal(context.mediaQueue[0].bible.currentSlideId, "v17");
});

test("a pending search cannot restore text after changing versions or purging", async () => {
  const rendered = [];
  let version = "apibible.test";
  const c = vm.createContext({
    biblePurgeGeneration: 0, bibleSearchState: { query: "test", requestId: 0 },
    bibleSearchScopeVersion: () => version, setBibleSearchStatus() {},
    bibleAPI: { async searchText() { return version; } },
    renderBibleSearchResults: data => rendered.push(data),
  });
  vm.runInContext(workspace.slice(workspace.indexOf("async function runBibleSearch("),
    workspace.indexOf("async function applyBibleSearchResult(")), c);
  const purged = c.runBibleSearch();
  c.biblePurgeGeneration++;
  await purged;
  const replaced = c.runBibleSearch();
  version = "KJV";
  await replaced;
  await c.runBibleSearch();
  assert.deepEqual(rendered, ["KJV"]);
});

test("a pending remote verse step cannot restart stopped, replaced or purged Scripture", async () => {
  for (const during of ["lookup", "preview"]) {
    for (const change of ["stop", "replace", "purge"]) {
      const message = { slideId: "one" };
      const started = deferred();
      const resume = deferred();
      const wait = phase => {
        if (phase !== during) return;
        started.resolve();
        return resume.promise;
      };
      let active = true;
      let applied = 0;
      const c = vm.createContext({
        biblePurgeGeneration: 0, lastAudienceBibleTextMessage: message,
        isBiblePresentationActive: () => active,
        ensureBibleDesignerSyncedToLive: async () => ({ message, scheduled: false }),
        bibleDesignerState: entry(), selectedBibleVerseNumbers: () => [1], bibleAPI: {},
        async adjacentBibleVerseEntry() { await wait("lookup"); return entry("Genesis", 1, 2); },
        async applyRemoteBibleEntry() { applied++; await wait("preview"); },
        performShowBibleTextNow() { assert.fail("stale verse sent to the audience"); },
      });
      vm.runInContext(workspace.slice(workspace.indexOf("async function remoteScriptureStep("),
        workspace.indexOf("async function remoteScriptureListSlides(")), c);
      const pending = c.remoteScriptureStep(1);
      await started.promise;
      if (change === "stop") active = false;
      if (change === "replace") c.lastAudienceBibleTextMessage = { slideId: "new" };
      if (change === "purge") c.biblePurgeGeneration++;
      resume.resolve();
      assert.equal(await pending, false);
      assert.equal(applied, during === "lookup" ? 0 : 1);
    }
  }
});

test("browsing does not cache Scripture in the schedule and delayed reads cannot overwrite an edit", async () => {
  const item = { path: "original", bible: entry() };
  const loaded = { ...entry(), text: "full text" };
  const c = vm.createContext({
    biblePurgeGeneration: 0, mediaQueue: [item], SCRIPTURE_LOOK_FULLSCREEN: "fullscreen",
    resolvedBibleEntryForItem: async () => loaded,
    buildBibleTextMessage: data => ({
      resolvedPresentation: { slides: [{ slideId: "one", bodyText: data.text }] },
    }),
    queueItemStageLabel: () => "Genesis",
  });
  vm.runInContext(workspace.slice(workspace.indexOf("async function remoteScriptureListSlides("),
    workspace.indexOf("\nexport {", workspace.indexOf("async function remoteScriptureSelectSlide("))), c);
  assert.equal((await c.remoteScriptureListSlides(item)).slides[0].text, loaded.text);
  assert.equal(item.bible.text, undefined);
  for (const change of ["edit", "purge", "remove"]) {
    const list = c.remoteScriptureListSlides(item);
    const select = c.remoteScriptureSelectSlide(0, { item });
    if (change === "edit") item.bible = entry("Genesis", 2, 1);
    if (change === "purge") c.biblePurgeGeneration++;
    if (change === "remove") c.mediaQueue.pop();
    const expected = item.bible;
    assert.equal(await list, null);
    assert.equal((await select).ok, false);
    assert.equal(item.bible, expected);
  }
});

test("rebuilding a live passage preserves the slide sent to the audience", async () => {
  const state = {
    ...entry("Genesis", 1, 1), reference: "Genesis 1:1-2", selectedVerses: [1, 2],
    currentSlideId: "second", currentLowerThirdSlideId: "caption-2", lowerThirdSegmentIndex: 1,
  };
  const c = vm.createContext({
    bibleDesignerState: state, bibleAPI: apiFixture(),
    selectedBibleVerseNumbers: () => state.selectedVerses,
    selectBibleVerseRows,
    bibleAttributionForVersion: () => null,
    getBibleDesignerStyle: () => ({}),
    syncBibleStateFromControls: async () => true,
    queueEntryFromBibleEntry: bible => ({ bible }),
    bibleQueuePath: () => "scripture",
    referenceForBibleVerseNumbers,
  });
  for (const [start, end] of [
    ["function bibleEntryTextForVerseRows(", "async function bibleVerseRowsForEntry("],
    ["async function bibleEntryFromSelectedVerses(", "async function bibleEntryForSingleVerse("],
    ["async function currentBibleQueueEntry(", "async function sendBibleTextToOutput("],
  ]) {
    vm.runInContext(workspace.slice(workspace.indexOf(start), workspace.indexOf(end)), c);
  }
  for (const rebuild of [c.currentBibleQueueEntry, c.currentBibleTextOnlyEntry]) {
    const { bible } = await rebuild();
    assert.equal(bible.currentSlideId, "second");
    assert.equal(bible.currentLowerThirdSlideId, "caption-2");
    assert.equal(bible.lowerThirdSegmentIndex, 1);
  }
  state.selectedVerses = [4];
  const { bible } = await c.currentBibleQueueEntry();
  assert.equal(bible.reference, "Genesis 1:4");
  assert.equal(bible.currentSlideId, null);
  assert.equal(bible.currentLowerThirdSlideId, null);
});

test("Bible tab navigation follows the live passage when the editor browses elsewhere", async () => {
  const state = { ...entry(), reference: "Genesis 1:1-2" };
  const live = {
    version: state.version, passageReference: state.reference, reference: "Genesis 1:2 TEST",
    resolvedPresentation: { slides: [{ slideId: "one" }, { slideId: "two" }] },
  };
  const lookups = [];
  const c = vm.createContext({
    lastAudienceBibleTextMessage: live, bibleDesignerState: state,
    isBiblePresentationActive: () => true, isScheduledBiblePresentationActive: () => false,
    normalizeScriptureReference: value => value,
    async lookupBibleReference(reference) { lookups.push(reference); return { reference }; },
    async applyRemoteBibleEntry(restored) { Object.assign(state, restored); },
  });
  vm.runInContext(workspace.slice(workspace.indexOf("async function ensureBibleDesignerSyncedToLive("),
    workspace.indexOf("async function remoteScriptureStep(")), c);
  assert.equal((await c.ensureBibleDesignerSyncedToLive()).presentation, live.resolvedPresentation);
  assert.deepEqual(lookups, []);
  state.reference = "Genesis 2:1";
  await c.ensureBibleDesignerSyncedToLive();
  assert.deepEqual(lookups, ["Genesis 1:1-2"]);
  assert.equal(state.reference, live.passageReference);
});
