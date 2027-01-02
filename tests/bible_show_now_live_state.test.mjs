import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const bibleWorkspace = await readFile(
  new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url),
  "utf8",
);

test("double-clicking a verse while idle starts Show Now with the selected text", async () => {
  const state = { version: "KJV", book: "John", chapter: 11 };
  const takes = [];
  const context = vm.createContext({
    bibleDesignerState: state,
    selectedBibleVerseNumbers: () => [35],
    bibleVerseSelectionRequestMatchesCurrent: () => true,
    document: { getElementById: () => ({}) },
    setBiblePreviewText(reference, text) {
      Object.assign(state, { reference, text });
      return true;
    },
    biblePreviewMirrorsLiveOutput: () => false,
    isQueuePresentationActive: () => false,
    isActiveMediaWindow: () => false,
    isLocalAppWindowPresentationActive: () => false,
    isPlaying: false,
    showBibleTextNow: () => takes.push([state.reference, state.text]),
  });
  vm.runInContext(bibleWorkspace.slice(
    bibleWorkspace.indexOf("async function presentBibleSelectionFromDoubleClick("),
    bibleWorkspace.indexOf("function selectedBibleVerseNumbers("),
  ), context);

  await context.presentBibleSelectionFromDoubleClick(35, "Jesus wept.");
  assert.deepEqual(takes, [["John 11:35", "Jesus wept."]]);
});

test("committing Bible audience text refreshes the Show Now live state", () => {
  const start = bibleWorkspace.indexOf("async function sendBibleTextToOutput");
  const end = bibleWorkspace.indexOf(
    "function isPresentationActiveForBibleLowerThird",
    start,
  );
  const sendBibleTextToOutput = bibleWorkspace.slice(start, end);

  const sendIndex = sendBibleTextToOutput.indexOf(
    'sendAudienceTextMessage("bible", message, { stageItem: liveQueueItem })',
  );
  const syncIndex = sendBibleTextToOutput.indexOf(
    "syncBibleOperatorPreviewState()",
  );

  assert.ok(sendIndex >= 0, "Bible text should be sent to the audience output");
  assert.ok(
    syncIndex > sendIndex,
    "the live indicator should refresh after the audience message is committed",
  );
});

test("syncBibleOperatorPreviewState keeps Live steady during pending syncs and reverts when idle or stopped", () => {
  const button = {
    textContent: "Live",
    disabled: true,
    title: "",
    classes: new Set(["is-live-status"]),
    classList: {
      contains: (name) => button.classes.has(name),
      toggle: (name, force) => {
        if (force) button.classes.add(name);
        else button.classes.delete(name);
      },
    },
  };
  const shell = {};
  const previewStates = [];
  let matchesLive = false;
  let presentationActive = true;
  const context = vm.createContext({
    document: {
      getElementById: (id) => id === "bibleAudiencePreviewShell" ? shell : id === "bibleShowNowBtn" ? button : null,
    },
    bibleDesignerState: {},
    SCRIPTURE_LOOK_FULLSCREEN: "fullscreen",
    buildBibleTextMessage: () => ({ bodyText: "In the beginning" }),
    bibleAudiencePreviewIsLive: () => matchesLive,
    isBiblePresentationActive: () => presentationActive,
    renderOperatorPreviewState: (_shell, state) => previewStates.push(state),
    syncBibleVerseListSelection() {},
  });
  const syncButtonSource = bibleWorkspace.slice(
    bibleWorkspace.indexOf("function syncBibleShowNowButton("),
    bibleWorkspace.indexOf("function waitForBiblePreviewFonts("),
  );
  vm.runInContext(`let bibleLiveSyncPending = 0;\n${syncButtonSource}`, context);

  // preserveLive keeps Live steady while an auto-sync is starting.
  assert.equal(context.syncBibleOperatorPreviewState(null, { preserveLive: true }), true);
  assert.equal(button.textContent, "Live");
  assert.equal(button.disabled, true);
  assert.equal(previewStates.at(-1).live, true);

  // Pending sync keeps Live steady even without preserveLive.
  vm.runInContext("bibleLiveSyncPending = 1;", context);
  assert.equal(context.syncBibleOperatorPreviewState(), true);
  assert.equal(button.textContent, "Live");

  // Stopping presentation immediately reverts to Take Live even while pending.
  presentationActive = false;
  assert.equal(context.syncBibleOperatorPreviewState(), false);
  assert.equal(button.textContent, "Take Live");
  assert.equal(button.disabled, false);

  // Restoring Live state and finishing pending sync without match reverts to Take Live.
  presentationActive = true;
  button.classes.add("is-live-status");
  vm.runInContext("bibleLiveSyncPending = 0;", context);
  assert.equal(context.syncBibleOperatorPreviewState(), false);
  assert.equal(button.textContent, "Take Live");
  assert.equal(button.disabled, false);

  // Matching message restores Live.
  matchesLive = true;
  assert.equal(context.syncBibleOperatorPreviewState(), true);
  assert.equal(button.textContent, "Live");
  assert.equal(button.disabled, true);
});

test("navigateBibleVerse preserves Live only when Follow Live is enabled and presentation is live", async () => {
  const navCode = bibleWorkspace.slice(
    bibleWorkspace.indexOf("function cancelBibleVerseNavigation()"),
    bibleWorkspace.indexOf("async function nextBibleVerseEntryFromDesigner()"),
  );
  const run = async ({ follow, live }) => {
    const state = { version: "KJV", book: "Genesis", chapter: 1, verse: 1, reference: "Genesis 1:1", selectedVerses: [1] };
    const elements = new Map([
      ["bibleReferenceInput", { value: state.reference }],
      ["bibleVersionSelect", { value: state.version }],
      ["bibleVerseFollowLive", { checked: follow }],
      ["biblePreviousVerseBtn", {}], ["bibleNextVerseBtn", {}],
      ["bibleVerseNavigationMode", {}],
      ["bibleVerseNavigation", { setAttribute() {} }],
    ]);
    const previews = [];
    const context = vm.createContext({
      bibleDesignerState: state,
      document: { getElementById: (id) => elements.get(id) },
      adjacentBibleVerseEntry: async () => ({
        version: "KJV", book: "Genesis", chapter: 1, verse: 2, verseEnd: 0,
        reference: "Genesis 1:2", selectedVerses: [2], text: "V2",
      }),
      bibleAPI: {},
      selectedBibleVerseNumbers: () => [1],
      cancelBibleVersePreviewSync() {},
      hideBibleReferenceSuggestions() {},
      setBibleDesignerVersion() {},
      setBibleVerseSelectionFromEntry() {},
      setBibleNavigatorMode() {},
      syncBibleSelectorsFromState() {},
      getBibleDesignerStyle: () => ({}),
      renderBibleVerseList: async () => {},
      applyBiblePreview: (_value, opts) => previews.push({ ...opts }),
      scrollBibleViewerToCurrentVerse() {},
      isScripturePresentationLive: () => live,
      performShowBibleTextNow: async () => true,
      showGnomeToast() {},
    });
    vm.runInContext(`
      let bibleVerseNavigationTail = Promise.resolve();
      let bibleVerseNavigationEpoch = 0;
      let bibleVerseNavigationPending = 0;
      let bibleVerseNavigationBoundary = null;
      ${navCode}
    `, context);
    await context.navigateBibleVerse(1);
    return previews;
  };

  assert.deepEqual(await run({ follow: true, live: true }), [{ show: false, preserveLive: true }]);
  assert.deepEqual(await run({ follow: false, live: true }), [{ show: false }]);
});
