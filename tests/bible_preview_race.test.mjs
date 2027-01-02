import test from "node:test";
import vm from "./helpers/owner-vm.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  normalizeScriptureReference, parseScriptureReference, scriptureDisplayReference,
} from "../src/shared/app-bible-reference-utils.mjs";
import { bibleQueuePath, bibleUriPrefix, isBiblePath } from "../src/shared/app-media-utils.mjs";
import { isWebBibleVersion } from "../src/shared/bible-providers.mjs";

const bibleWorkspace = await readFile(
  new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url),
  "utf8",
);
const presentationPlayback = await readFile(
  new URL("../src/control-window/app-presentation-playback.mjs", import.meta.url),
  "utf8",
);
const mediaRuntime = await readFile(
  new URL("../src/control-window/app-media-runtime.mjs", import.meta.url),
  "utf8",
);
const mediaWindow = await readFile(
  new URL("../src/media-window/media.mjs", import.meta.url),
  "utf8",
);

function functionSource(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0, `missing ${startMarker}`);
  assert.ok(end > start, `missing ${endMarker}`);
  return source.slice(start, end);
}

test("finishing a Bible font load after returning to PowerPoint does not reopen the Bible workspace", async () => {
  const fonts = Promise.withResolvers();
  const entry = { reference: "John 1:1", text: "In the beginning" };
  let activeWorkspace = "media";
  let visible = true;
  const context = vm.createContext({
    bibleDesignerState: entry, biblePreviewRenderToken: 0,
    bibleLowerThirdPreviewSourceKey: "", appliedPresentationTheme: null,
    SCRIPTURE_BODY_FONT_SIZE: 66,
    document: { getElementById: () => visible ? { querySelectorAll: () => [], normalize() {}, replaceChildren() {} } : null },
    showBibleWorkspace() { activeWorkspace = "bible"; },
    isBibleLowerThirdFeatureEnabled: () => false,
    syncLowerThirdFeatureAvailability() {},
    normalizeScriptureReference: value => value,
    cleanBibleVerseTextForDisplay: value => value,
    waitForScriptureFonts: () => fonts.promise,
    waitForTextFonts: async () => {},
  });
  const render = bibleWorkspace.match(/^function applyBiblePreview\([\s\S]*?^}/m)[0];
  vm.runInContext(render, context);
  context.applyBiblePreview();
  assert.equal(activeWorkspace, "bible");
  activeWorkspace = "pptx";
  visible = false;
  fonts.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activeWorkspace, "pptx");
});

test("an obsolete scheduled Scripture lookup cannot repaint a newer preview", () => {
  const loadQueueItem = functionSource(
    presentationPlayback,
    "async function loadQueueItemIntoControlWindow",
    "async function playCurrentQueueItem",
  );
  const resolveIndex = loadQueueItem.indexOf("await resolvedBibleEntryForItem(item)");
  const ownershipIndex = loadQueueItem.indexOf(
    "if (!previewRequestStillOwnsMainSurface()) return",
    resolveIndex,
  );
  const applyIndex = loadQueueItem.indexOf("loadBibleEntryIntoEditor(bibleEntry", resolveIndex);

  assert.ok(resolveIndex >= 0, "the scheduled Scripture should be resolved asynchronously");
  assert.ok(
    ownershipIndex > resolveIndex && ownershipIndex < applyIndex,
    "the lookup must still own the preview before it can update the editor",
  );
  assert.match(
    loadQueueItem.slice(applyIndex, applyIndex + 180),
    /previewLoadToken:\s*loadToken/,
    "the editor must receive the same preview request token",
  );
});

test("an obsolete verse click cannot replace the current Scripture body", () => {
  const applySelection = functionSource(
    bibleWorkspace,
    "async function applySelectedBibleVersePreview",
    "async function refreshBibleLookupPreview",
  );
  const lookupIndex = applySelection.indexOf("await bibleEntryFromSelectedVerses()");
  const currentSelectionIndex = applySelection.indexOf(
    "bibleEntryMatchesCurrentVerseSelection(selectedEntry)",
  );
  const applyIndex = applySelection.indexOf("Object.assign(bibleDesignerState, selectedEntry)");

  assert.ok(lookupIndex >= 0, "the verse text should be loaded asynchronously");
  assert.ok(
    currentSelectionIndex > lookupIndex && currentSelectionIndex < applyIndex,
    "the selection must still be current before its reference and body are applied",
  );
});

test("an obsolete typed reference lookup cannot replace newer controls", () => {
  const refreshLookup = functionSource(
    bibleWorkspace,
    "async function refreshBibleLookupPreview",
    "async function currentBibleQueueEntry",
  );
  const lookupIndex = refreshLookup.indexOf("await lookupBibleReference(");
  const identityIndex = refreshLookup.indexOf(
    "bibleDesignerState.reference !== requestedReference",
  );
  const applyIndex = refreshLookup.indexOf("Object.assign(bibleDesignerState, result");

  assert.ok(lookupIndex >= 0, "the reference should be loaded asynchronously");
  assert.ok(
    identityIndex > lookupIndex && identityIndex < applyIndex,
    "the reference and version must still be current before lookup text is applied",
  );
});

test("audience Scripture updates require freshly resolved body text", () => {
  const sendToAudience = functionSource(
    bibleWorkspace,
    "async function sendBibleTextToOutput",
    "function isPresentationActiveForBibleLowerThird",
  );
  const resolveIndex = sendToAudience.indexOf(
    "bibleEntryWithLookupText(entry, { requireLookup: true })",
  );
  const rejectIndex = sendToAudience.indexOf(
    "if (!resolvedEntry || updateToken !== bibleAudienceOutputUpdateToken) return false",
  );
  const sendIndex = sendToAudience.indexOf('sendAudienceTextMessage("bible", message,');

  assert.ok(resolveIndex >= 0, "audience text should require a current Bible lookup");
  assert.ok(
    rejectIndex > resolveIndex && rejectIndex < sendIndex,
    "a failed lookup must leave the prior complete Scripture live",
  );
  assert.match(
    sendToAudience.slice(resolveIndex, sendIndex),
    /updateToken !== bibleAudienceOutputUpdateToken/,
    "only the newest concurrent audience lookup may be sent",
  );
});

test("Scripture slipstreams require fresh text before changing the audience window", () => {
  const slipstream = functionSource(
    bibleWorkspace,
    "async function slipstreamBiblePresentation",
    "async function syncLiveBiblePresentation",
  );
  const show = functionSource(bibleWorkspace, "async function performShowBibleTextNow", "async function slipstreamBiblePresentation");
  const lookup = show.indexOf("await bibleEntryWithLookupText(");
  assert.ok(lookup >= 0 && lookup < show.indexOf("beginScriptureTake("));
  assert.match(slipstream, /if \(!resolvedEntry\) return false[\s\S]*invoke\("slipstream-media-window"/);
  assert.match(slipstream, /activation\.reason !== "rejected"/);
  assert.match(slipstream, /return createMediaWindow\(\{/);
});

test("scheduled Scripture slipstreams reject fallback text", () => {
  const slipstream = functionSource(
    presentationPlayback,
    "async function slipstreamQueueItemAtIndex",
    "async function trySlipstreamNextQueueItem",
  );
  assert.match(
    slipstream,
    /resolvedBibleEntryForItem\(nextItem, \{ requireLookup: true \}\)/,
  );
  assert.match(slipstream, /if \(isBibleItem && !resolvedBibleEntry\) return false/);
  assert.match(
    slipstream,
    /scripturePresentation\.state\.takeRevision === scriptureTakeRevision/,
  );
  assert.match(
    slipstream,
    /confirmScriptureTake\(scriptureTakeRevision, \{\s*audience: scriptureAudienceStarted,\s*lowerThird: scriptureLowerThirdStarted,/,
  );
});

test("an acknowledged Scripture slipstream remains live after queue ownership loss", () => {
  const slipstream = functionSource(
    presentationPlayback,
    "async function slipstreamQueueItemAtIndex",
    "async function trySlipstreamNextQueueItem",
  );
  const activationIndex = slipstream.indexOf(
    "const slipstreamSuccess = slipstreamResult.ok === true",
  );
  const audienceStartedIndex = slipstream.indexOf(
    "scriptureAudienceStarted = true",
    activationIndex,
  );
  const ownershipIndex = slipstream.indexOf(
    "if (!audiencePlaybackCoordinator.owns(transitionToken)) return false",
    activationIndex,
  );

  assert.ok(activationIndex >= 0, "the slipstream activation should be acknowledged");
  assert.ok(
    audienceStartedIndex > activationIndex && audienceStartedIndex < ownershipIndex,
    "the audience must be recorded live before a lost queue token can return",
  );
});

test("Show Now exceptions settle owned takes without clearing the live cue during preparation", () => {
  const showNowAction = functionSource(
    bibleWorkspace,
    "function showBibleTextNow",
    "async function performShowBibleTextNow",
  );
  assert.match(showNowAction, /audiencePlaybackCoordinator\.runShowNow/);
  assert.match(showNowAction, /performShowBibleTextNow/);

  const showNow = functionSource(
    bibleWorkspace,
    "async function performShowBibleTextNow",
    "async function slipstreamBiblePresentation",
  );
  assert.match(showNow, /let presentationRevision = null/);
  assert.match(showNow, /let audienceStarted = false/);
  assert.match(showNow, /let lowerThirdStarted = false/);
  assert.equal(
    (showNow.match(/onAudienceStarted:/g) || []).length,
    2,
    "both audience activation paths must report partial success before later bookkeeping",
  );
  assert.match(
    showNow,
    /scripturePresentation\.state\.takeRevision === presentationRevision/,
  );
  assert.match(
    showNow,
    /confirmScriptureTake\(presentationRevision, \{\s*audience: audienceStarted === true,\s*lowerThird: lowerThirdStarted === true,/,
  );
  const failure = showNow.indexOf("if (!audienceStarted && !lowerThirdStarted)");
  assert.ok(failure >= 0 && showNow.indexOf("currentQueueIndex: -1") > failure);
  assert.doesNotMatch(showNow, /previousQueueIndex/);
});

test("Show Now audience helpers report activation before fallible bookkeeping", () => {
  const bibleSlipstream = functionSource(
    bibleWorkspace,
    "async function slipstreamBiblePresentation",
    "async function syncLiveBiblePresentation",
  );
  const createWindow = functionSource(
    mediaRuntime,
    "async function createMediaWindow",
    "\nexport {",
  );
  assert.ok(
    bibleSlipstream.indexOf("options.onAudienceStarted?.") <
      bibleSlipstream.indexOf("setPlaybackState({ activeMediaWindowContentType"),
    "slipstream activation must be reported before local state can throw",
  );
  assert.ok(
    createWindow.indexOf("options?.onAudienceStarted?.") <
      createWindow.indexOf("commitMediaWindowOutputState();"),
    "fresh-window activation must be reported before local state can throw",
  );
});

test("the audience renderer cannot let song blocks override Scripture body text", () => {
  const applyText = functionSource(
    mediaWindow,
    "function applyTextMessage",
    "function installTextHandlers",
  );
  assert.match(
    applyText,
    /safeMessage\.contentKind === "scripture"\s*\? ""\s*:\s*renderSongSectionHTML/,
  );
});

const bibleQueue = await readFile(new URL("../src/control-window/app-bible-queue.mjs", import.meta.url), "utf8");
test("the renderer keeps no Bible metadata cache", () => {
  assert.doesNotMatch(bibleWorkspace, /bibleBookAbbreviationCache/);
  const displayName = functionSource(
    bibleQueue,
    "function bibleQueueItemDisplayNames",
    "function referenceForBibleVerseNumbers",
  );
  assert.match(displayName, /bible\.bookAbbreviation/);
  assert.doesNotMatch(displayName, /getBookMetadata|new Map/);
});

test("scheduled Scripture uses the row's verse and human-readable translation in both labels", () => {
  const bibleVersionMetadataByKey = new Map();
  const context = vm.createContext({
    bibleUriPrefix, isBiblePath, bibleVersionMetadataByKey, isWebBibleVersion,
    normalizeScriptureReference, parseScriptureReference, scriptureDisplayReference,
  });
  for (const name of [
    "parseBibleQueuePath", "bibleQueueItemDisplayNames", "referenceForBibleVerseNumbers",
    "bibleSelectedVersesForEntry", "normalizedProjectBibleSelectedVerses",
  ]) {
    vm.runInContext(bibleQueue.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"))[0], context);
  }
  const labels = item => ({ ...context.bibleQueueItemDisplayNames(item) });
  const version = "apibible.a556c5305ee15c3f-01";
  const attribution = { abbreviation: "CSB", version: "Christian Standard Bible" };
  const item = {
    path: bibleQueuePath("John 3:3", version),
    name: `John 3:3 ${version}`,
    bible: {
      version, attribution, book: "John", bookAbbreviation: "Jhn",
      reference: "John 3:1-4", selectedVerses: [1, 2, 3, 4],
    },
  };
  const expected = { label: "John 3:3 · CSB", title: "John 3:3 · Christian Standard Bible (CSB)" };
  assert.deepEqual(labels(item), expected);

  // Restored schedules can render before the translation catalog arrives.
  const restored = { path: item.path, name: item.name };
  assert.deepEqual(labels(restored), { label: "John 3:3 · API.Bible", title: "John 3:3 · API.Bible" });
  bibleVersionMetadataByKey.set(version, { attribution, version: attribution.version });
  assert.deepEqual(labels(restored), expected);
  assert.deepEqual(labels({
    path: bibleQueuePath("1 Thessalonians 1", "KJV"),
    bible: { book: "1 Thessalonians", bookAbbreviation: "1 Thess", selectedVerses: [1, 2, 4] },
  }), { label: "1 Thess 1:1-2,4 · KJV", title: "1 Thessalonians 1:1-2,4 · KJV" });
});

test("startup applies the remembered Bible version unless a restored schedule item owns the preview", async () => {
  const source = functionSource(
    bibleWorkspace,
    "async function applyRememberedBibleVersion(",
    "function bibleAttributionText(",
  );
  const run = async ({
    reference,
    operatorChanges = false,
    mediaQueue = [],
    currentQueueIndex = -1,
    previewCueIndex = -1,
    onResolveStoredVersion = null,
    initialVersion = "KJVA",
  }) => {
    const state = { version: initialVersion, reference };
    const calls = [];
    let currentToken = 1;
    const context = vm.createContext({
      bibleDesignerState: state,
      mediaQueue,
      currentQueueIndex,
      previewCueIndex,
      get previewLoadToken() { return currentToken; },
      isCurrentPreviewLoad: (token) => token === currentToken,
      isQueueItemBible: (item) => item?.type === "bible",
      document: { getElementById: () => ({}) },
      normalizeScriptureReference: (value) => String(value || "").trim(),
      normalizedProjectBibleVersion: (value) => value,
      loadBibleVersionMetadataFromSidecar: async () => [],
      resolveStoredBibleVersion: async () => {
        if (onResolveStoredVersion) {
          onResolveStoredVersion({
            mediaQueue,
            setToken: (next) => { currentToken = next; },
            setCurrentIndex: (next) => { context.currentQueueIndex = next; },
            setStateVersion: (next) => { state.version = next; },
          });
        }
        return "NIV-EW";
      },
      setBibleDesignerVersion: (version, options) => {
        calls.push(["version", version, options.persist]);
        state.version = version;
      },
      hideBibleReferenceSuggestions: () => {},
      selectBibleReferenceForVersion: async (version, preferred) => {
        calls.push(["reference", version, preferred]);
        if (operatorChanges) state.version = "ASV";
      },
      syncBibleSelectorsFromState: () => calls.push(["sync"]),
      refreshBibleBrowser: async () => calls.push(["refresh"]),
      refreshBibleLookupPreview: async ({ liveSync }) => {
        calls.push(["lookup", state.version, state.reference, liveSync]);
        return true;
      },
      applyBiblePreview: () => calls.push(["preview"]),
    });
    vm.runInContext(`${source}; globalThis.apply = applyRememberedBibleVersion;`, context);
    return { version: await context.apply([]), calls };
  };

  const withItem = await run({ reference: "1 Esdras 1:1" });
  assert.equal(withItem.version, "NIV-EW");
  // The remembered version is applied without being written back as a new choice,
  // and the loaded passage is re-resolved for that translation.
  assert.deepEqual(withItem.calls.slice(0, 2), [
    ["version", "NIV-EW", false],
    ["reference", "NIV-EW", "1 Esdras 1:1"],
  ]);
  assert.ok(withItem.calls.some((call) => call[0] === "refresh"));

  assert.deepEqual(withItem.calls.at(-1), ["lookup", "NIV-EW", "1 Esdras 1:1", false]);

  const empty = await run({ reference: "" });
  assert.equal(empty.version, "NIV-EW");
  assert.ok(!empty.calls.some((call) => call[0] === "lookup"));
  assert.ok(!empty.calls.some((call) => call[0] === "reference"));

  const unavailable = await run({
    reference: "Genesis 1:4",
    initialVersion: "KJV",
    mediaQueue: [{ type: "bible", unavailableTranslation: true }],
    currentQueueIndex: 0,
  });
  assert.equal(unavailable.version, "NIV-EW");

  const changed = await run({ reference: "John 3:16", operatorChanges: true });
  assert.equal(changed.version, "ASV");
  assert.ok(!changed.calls.some((call) => call[0] === "refresh"));

  const scheduledCurrent = await run({
    reference: "Genesis 1:4",
    initialVersion: "KJV",
    mediaQueue: [{ type: "bible", name: "Genesis 1:4 KJV" }],
    currentQueueIndex: 0,
  });
  assert.equal(scheduledCurrent.version, "KJV");
  assert.deepEqual(scheduledCurrent.calls, []);

  const scheduledCued = await run({
    reference: "Genesis 1:4",
    initialVersion: "KJV",
    mediaQueue: [{ type: "audio" }, { type: "bible", name: "Genesis 1:4 KJV" }],
    currentQueueIndex: 0,
    previewCueIndex: 1,
  });
  assert.equal(scheduledCued.version, "KJV");
  assert.deepEqual(scheduledCued.calls, []);

  const restoredInFlight = await run({
    reference: "Genesis 1:4",
    initialVersion: "NIV-EW",
    mediaQueue: [],
    currentQueueIndex: -1,
    onResolveStoredVersion({ mediaQueue, setToken, setCurrentIndex, setStateVersion }) {
      mediaQueue.push({ type: "bible", name: "Genesis 1:4 KJV" });
      setCurrentIndex(0);
      setToken(2);
      setStateVersion("KJV");
    },
  });
  assert.equal(restoredInFlight.version, "KJV");
  assert.deepEqual(restoredInFlight.calls, []);
});

test("loading a schedule item into the Bible editor does not replace the remembered version", () => {
  const body = functionSource(
    bibleWorkspace,
    "async function loadBibleEntryIntoEditor(",
    "function currentBibleEditorTargetIndex()",
  );
  assert.match(body, /setBibleDesignerVersion\(bibleDesignerState\.version, \{ syncControls: false, persist: false \}\)/);
});

test("startup and project restore both reapply the remembered Bible version", () => {
  const shell = readFileSync(new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url), "utf8");
  const session = readFileSync(new URL("../src/control-window/app-project-session.mjs", import.meta.url), "utf8");
  assert.match(shell, /await applyRememberedBibleVersion\(versions\)/);
  assert.match(session, /await applyRememberedBibleVersion\(\)/);
});

test("loadBibleEntryIntoEditor waits for preview fonts before painting and rechecks token ownership", async () => {
  const source = functionSource(
    bibleWorkspace,
    "async function loadBibleEntryIntoEditor(",
    "function currentBibleEditorTargetIndex()",
  );
  const run = async (supersedeDuringFonts) => {
    const fonts = Promise.withResolvers();
    const state = { version: "KJV", text: "Old KJV", reference: "John 3:16" };
    let currentToken = 1;
    const calls = [];
    const context = vm.createContext({
      biblePurgeGeneration: 0,
      bibleReferenceRequestId: 0,
      bibleDesignerState: state,
      SCRIPTURE_LOOK_FULLSCREEN: "fullscreen",
      scripturePresentation: { state: { status: "live" }, dispatch() {} },
      window: { requestAnimationFrame() {} },
      hydrateBibleEntryStyle: (entry) => entry,
      bibleEntryWithLookupText: async (entry) => entry,
      isCurrentPreviewLoad: (token) => token === currentToken,
      waitForBiblePreviewFonts: async () => {
        calls.push(["fonts"]);
        await fonts.promise;
      },
      setBibleDesignerVersion: (version) => calls.push(["version", version]),
      setBibleVerseSelectionFromEntry() {},
      syncBibleSelectorsFromState() {},
      syncBibleStyleControlsFromState() {},
      syncBibleBackgroundLabel() {},
      renderBibleVerseList: async () => {},
      scrollBibleViewerToCurrentVerse() {},
      applyBiblePreview: (entry, opts) => calls.push(["preview", entry.version, entry.text, { ...opts }]),
    });
    vm.runInContext(`${source}; globalThis.load = loadBibleEntryIntoEditor;`, context);
    const pending = context.load(
      { version: "YLT", text: "New YLT", reference: "John 3:16" },
      { previewLoadToken: 1, show: true },
    );
    await new Promise(setImmediate);
    assert.deepEqual(calls, [["fonts"]]);
    assert.equal(state.version, "KJV");
    if (supersedeDuringFonts) currentToken = 2;
    fonts.resolve();
    const result = await pending;
    return { result, state, calls, requestId: context.bibleReferenceRequestId };
  };

  const completed = await run(false);
  assert.equal(completed.result, true);
  assert.equal(completed.state.version, "YLT");
  assert.equal(completed.requestId, 1);
  assert.deepEqual(completed.calls.at(-1), [
    "preview",
    "YLT",
    "New YLT",
    { show: true, fontsReadyRetry: true },
  ]);

  const superseded = await run(true);
  assert.equal(superseded.result, false);
  assert.equal(superseded.state.version, "KJV");
  assert.equal(superseded.requestId, 0);
  assert.deepEqual(superseded.calls, [["fonts"]]);
});

test("applyBiblePreview clears stale DOM text when revealing a hidden workspace for a new version", () => {
  const fonts = Promise.withResolvers();
  const nodes = {
    bibleWorkspace: { hidden: true },
    biblePreviewPanel: {},
    bibleAudiencePreviewShell: {},
    biblePreviewRender: {},
    biblePreviewReference: { textContent: "Acts 8:37 KJV" },
    biblePreviewText: {
      textContent: "Old KJV text",
      querySelectorAll: () => [],
      normalize() {},
    },
    bibleWorkspaceTitle: { textContent: "Acts 8:37 KJV" },
    bibleLowerThirdPreviewRender: {},
    bibleLowerThirdPreviewReference: { textContent: "Acts 8:37 KJV" },
    bibleLowerThirdPreviewText: { textContent: "Old LT text" },
    bibleSlideThumbnailList: {
      cleared: false,
      replaceChildren() { this.cleared = true; },
    },
  };
  let workspaceShown = false;
  const context = vm.createContext({
    bibleDesignerState: { version: "YLT", reference: "Acts 8:37", text: "New YLT text" },
    biblePreviewRenderToken: 0,
    bibleLowerThirdPreviewSourceKey: "KJV\u0000Acts 8:37\u0000Old KJV text",
    appliedPresentationTheme: null,
    SCRIPTURE_BODY_FONT_SIZE: 66,
    document: { getElementById: (id) => nodes[id] || null },
    showBibleWorkspace() {
      workspaceShown = true;
      nodes.bibleWorkspace.hidden = false;
    },
    isBibleLowerThirdFeatureEnabled: () => true,
    syncLowerThirdFeatureAvailability() {},
    normalizeScriptureReference: (value) => value,
    cleanBibleVerseTextForDisplay: (value) => value,
    waitForScriptureFonts: () => fonts.promise,
    waitForTextFonts: async () => {},
  });
  const render = bibleWorkspace.match(/^function applyBiblePreview\([\s\S]*?^}/m)[0];
  vm.runInContext(render, context);
  context.applyBiblePreview();
  assert.equal(workspaceShown, true);
  assert.equal(nodes.biblePreviewText.textContent, "");
  assert.equal(nodes.biblePreviewReference.textContent, "");
  assert.equal(nodes.bibleWorkspaceTitle.textContent, "");
  assert.equal(nodes.bibleLowerThirdPreviewText.textContent, "");
  assert.equal(nodes.bibleLowerThirdPreviewReference.textContent, "");
  assert.equal(nodes.bibleSlideThumbnailList.cleared, true);
});

test("changeScheduledBibleVersion avoids reopening a hidden workspace and keeps mediaFile and stage next current", async () => {
  const source = functionSource(
    bibleWorkspace,
    "async function changeScheduledBibleVersion(",
    "async function changeBiblePassageVersion(",
  );
  const run = async ({ currentQueueIndex, workspaceVisible }) => {
    const oldPath = bibleQueuePath("Acts 8:36-38", "KJV");
    const newPath = bibleQueuePath("Acts 8:36-38", "YLT");
    const item = { type: "bible", path: oldPath, name: "Acts 8:36-38 KJV", bible: { version: "KJV", text: "Old" } };
    const mediaPlayerInputState = { filePaths: [oldPath] };
    const calls = [];
    const state = { mediaFile: oldPath };
    const context = vm.createContext({
      mediaQueue: [item],
      previewCueIndex: -1,
      currentQueueIndex,
      get mediaFile() { return state.mediaFile; },
      mediaPlayerInputState,
      scheduledVersionChangeBlocked: () => false,
      showGnomeToast: (msg) => calls.push(["toast", msg]),
      invalidateQueueUndoToastAfterMutation() {},
      bibleQueuePath,
      projectBibleQueueName: (chosen) => `${chosen.reference} ${chosen.version}`,
      renderQueue() {},
      scheduleAutosaveProjectState() {},
      isBibleWorkspaceVisible: () => workspaceVisible,
      nextPreviewLoadToken: () => 42,
      loadQueueItemIntoPreviewCue: async (idx) => calls.push(["cue", idx]),
      loadQueueItemIntoControlWindow: async (target, opts) => calls.push(["control", target.path, opts.previewLoadToken]),
      setSharedRendererState: (patch) => {
        Object.assign(state, patch);
        calls.push(["state", patch]);
      },
      updateQueueFileLabel: (name) => calls.push(["label", name]),
      refreshStageNotesForLiveItem: async () => calls.push(["stage"]),
    });
    vm.runInContext(`${source}; globalThis.change = changeScheduledBibleVersion;`, context);
    await context.change(item, oldPath, { version: "YLT", reference: "Acts 8:36-38" });
    return { newPath, state, mediaPlayerInputState, calls };
  };

  const hiddenCurrent = await run({ currentQueueIndex: 0, workspaceVisible: false });
  assert.equal(hiddenCurrent.state.mediaFile, hiddenCurrent.newPath);
  assert.deepEqual([...hiddenCurrent.mediaPlayerInputState.filePaths], [hiddenCurrent.newPath]);
  assert.ok(!hiddenCurrent.calls.some((call) => call[0] === "control"));
  assert.deepEqual(hiddenCurrent.calls.find((call) => call[0] === "label"), ["label", "Acts 8:36-38 YLT"]);
  assert.ok(hiddenCurrent.calls.some((call) => call[0] === "stage"));

  const visibleCurrent = await run({ currentQueueIndex: 0, workspaceVisible: true });
  assert.deepEqual(visibleCurrent.calls.find((call) => call[0] === "control"), ["control", visibleCurrent.newPath, 42]);
  assert.ok(visibleCurrent.calls.some((call) => call[0] === "stage"));

  const idleFirst = await run({ currentQueueIndex: -1, workspaceVisible: false });
  assert.equal(idleFirst.state.mediaFile, idleFirst.newPath);
  assert.deepEqual([...idleFirst.mediaPlayerInputState.filePaths], [idleFirst.newPath]);
  assert.ok(!idleFirst.calls.some((call) => call[0] === "control"));
  assert.ok(idleFirst.calls.some((call) => call[0] === "stage"));
});

test("changeScheduledBibleVersions updates eligible readings in one batch and skips blocked or changed items", async () => {
  const source = functionSource(
    bibleWorkspace,
    "async function changeScheduledBibleVersions(",
    "async function changeBiblePassageVersion(",
  );
  const p1 = bibleQueuePath("Acts 8:36", "KJV");
  const p2 = bibleQueuePath("Acts 8:37", "KJV");
  const p3 = bibleQueuePath("Acts 8:38", "KJV");
  const item1 = { type: "bible", path: p1, name: "Acts 8:36 KJV", bible: { version: "KJV", text: "Old 36", color: "#111" } };
  const item2 = { type: "bible", path: p2, name: "Acts 8:37 KJV", bible: { version: "KJV", text: "Old 37", color: "#222" } };
  const item3 = { type: "bible", path: p3, name: "Acts 8:38 KJV", bible: { version: "KJV", text: "Old 38", color: "#333" } };
  let renders = 0;
  let autosaves = 0;
  const toasts = [];
  const stageCalls = [];
  const cueLoads = [];
  const context = vm.createContext({
    mediaQueue: [item1, item2, item3],
    previewCueIndex: 0,
    currentQueueIndex: -1,
    mediaFile: p1,
    mediaPlayerInputState: { filePaths: [p1] },
    scheduledVersionChangeBlocked: (item) => item === item2,
    showGnomeToast: (msg) => toasts.push(msg),
    invalidateQueueUndoToastAfterMutation() {},
    bibleQueuePath,
    projectBibleQueueName: (chosen) => `${chosen.reference} ${chosen.version}`,
    renderQueue() { renders++; },
    scheduleAutosaveProjectState() { autosaves++; },
    isBibleWorkspaceVisible: () => true,
    nextPreviewLoadToken: () => 99,
    loadQueueItemIntoPreviewCue: async (idx) => cueLoads.push(idx),
    loadQueueItemIntoControlWindow: async () => {},
    setSharedRendererState() {},
    updateQueueFileLabel() {},
    refreshStageNotesForLiveItem: async () => stageCalls.push(1),
  });
  vm.runInContext(`${source}; globalThis.batch = changeScheduledBibleVersions;`, context);
  await context.batch(
    [
      { item: item1, path: p1 },
      { item: item2, path: p2 },
      { item: item3, path: p3 },
    ],
    [
      { version: "YLT", reference: "Acts 8:36" },
      { version: "YLT", reference: "Acts 8:37" },
      { version: "YLT", reference: "Acts 8:38" },
    ],
  );
  assert.equal(item1.bible.version, "YLT");
  assert.equal(item1.bible.text, undefined);
  assert.equal(item1.bible.color, "#111");
  assert.equal(item2.bible.version, "KJV"); // blocked item skipped
  assert.equal(item3.bible.version, "YLT");
  assert.equal(item3.bible.color, "#333");
  assert.equal(renders, 1);
  assert.equal(autosaves, 1);
  assert.deepEqual(cueLoads, [0]);
  assert.equal(stageCalls.length, 1);
  assert.deepEqual(toasts, ["Changed 2 readings; 1 could not be edited"]);
});

test("scheduledVersionChangeBlocked allows settled live readings and blocks only missing, pending, or transitioning items", () => {
  const source = functionSource(
    bibleWorkspace,
    "function scheduledVersionChangeBlocked(",
    "async function resolveLiveScheduledBibleEntry(",
  );
  const live = { id: "live" };
  const other = { id: "other" };
  const context = vm.createContext({
    mediaQueue: [live, other],
    pendingQueueSwitchIndex: -1,
    audiencePlaybackCoordinator: { isTransitioningItem: () => false },
  });
  vm.runInContext(`${source}; globalThis.blocked = scheduledVersionChangeBlocked;`, context);

  assert.equal(context.blocked(live), false);
  assert.equal(context.blocked({ id: "missing" }), true);
  context.pendingQueueSwitchIndex = 0;
  assert.equal(context.blocked(live), true);
  context.pendingQueueSwitchIndex = -1;
  context.audiencePlaybackCoordinator.isTransitioningItem = (item) => item === live;
  assert.equal(context.blocked(live), true);
  assert.equal(context.blocked(other), false);
});

test("changeScheduledBibleVersion updates a live scheduled reading, preserves slide cursors, and leaves outputs intact on lookup failure", async () => {
  const source = functionSource(
    bibleWorkspace,
    "function scheduledVersionChangeBlocked(",
    "async function changeBiblePassageVersion(",
  );
  const run = async ({ lookupResult }) => {
    const oldPath = bibleQueuePath("Acts 8:36-38", "KJV");
    const item = {
      type: "bible",
      path: oldPath,
      name: "Acts 8:36-38 KJV",
      transition: { type: "fade" },
      bible: { version: "KJV", text: "Old KJV", reference: "Acts 8:36-38", currentSlideId: "s2" },
    };
    const calls = [];
    const toasts = [];
    const mediaPlayerInputState = { filePaths: [oldPath] };
    const context = vm.createContext({
      mediaQueue: [item],
      previewCueIndex: -1,
      currentQueueIndex: 0,
      pendingQueueSwitchIndex: -1,
      mediaFile: oldPath,
      mediaPlayerInputState,
      activeMediaWindowContentType: "bible",
      bibleLowerThirdOutputActive: true,
      DEFAULT_ITEM_SLIDE_TRANSITION: { type: "none" },
      SCRIPTURE_LOOK_FULLSCREEN: "fullscreen",
      SCRIPTURE_LOOK_LOWER_THIRD: "lower-third",
      scripturePresentation: { state: { status: "live", revision: 7 } },
      audiencePlaybackCoordinator: { isTransitioningItem: () => false },
      lastAudienceBibleTextMessage: {
        resolvedPresentation: {
          slides: [{ slideId: "s1", verse: 36 }, { slideId: "s2", verse: 37 }],
          activeSlide: { slideId: "s2", verse: 37 },
        },
      },
      lastLowerThirdBibleTextMessage: {
        resolvedPresentation: {
          slides: [{ slideId: "lt1", verse: 36 }, { slideId: "lt2", verse: 37 }],
          activeSlide: { slideId: "lt2", verse: 37 },
        },
      },
      isScheduledBiblePresentationActive: () => true,
      isActiveMediaWindow: () => true,
      isBibleLowerThirdFeatureEnabled: () => true,
      isBibleWorkspaceVisible: () => true,
      isBibleEditorTargetLiveItem: () => true,
      hydrateBibleEntryStyle: (entry) => ({ ...entry }),
      bibleEntryWithLookupText: async (entry, opts) => {
        calls.push(["lookup", entry.version, opts?.requireLookup]);
        return lookupResult ? { ...entry, ...lookupResult } : null;
      },
      scriptureCursorFromPresentation: (pres) => ({ verse: pres.activeSlide.verse }),
      buildBibleTextMessage: (_entry, { look }) => ({
        resolvedPresentation: {
          slides: look === "lower-third"
            ? [{ slideId: "ylt-lt1", verse: 36 }, { slideId: "ylt-lt2", verse: 37 }]
            : [{ slideId: "ylt-s1", verse: 36 }, { slideId: "ylt-s2", verse: 37 }],
        },
      }),
      resolveScriptureSlideForCursor: (slides, cursor) => slides.find((s) => s.verse === cursor.verse),
      sendBibleTextToOutput: async (entry, rev) => calls.push(["audience", entry.version, entry.currentSlideId, rev]),
      sendBibleLowerThirdTextToOutput: async (entry, _tok, rev) => calls.push(["lowerThird", entry.version, entry.currentLowerThirdSlideId, entry.lowerThirdSegmentIndex, rev]),
      syncStageContentFromQueueItem: async () => calls.push(["stageItem"]),
      updateDynUI: () => calls.push(["dynUI"]),
      showGnomeToast: (msg) => toasts.push(msg),
      invalidateQueueUndoToastAfterMutation() {},
      bibleQueuePath,
      projectBibleQueueName: (chosen) => `${chosen.reference} ${chosen.version}`,
      renderQueue: () => calls.push(["renderQueue"]),
      scheduleAutosaveProjectState: () => calls.push(["autosave"]),
      nextPreviewLoadToken: () => 55,
      loadQueueItemIntoPreviewCue: async () => calls.push(["cue"]),
      loadQueueItemIntoControlWindow: async (target, opts) => calls.push(["control", target.path, opts.previewLoadToken]),
      setSharedRendererState() {},
      updateQueueFileLabel() {},
      refreshStageNotesForLiveItem: async () => calls.push(["stageNotes"]),
    });
    vm.runInContext(`${source}; globalThis.change = changeScheduledBibleVersion;`, context);
    await context.change(item, oldPath, { version: "YLT", reference: "Acts 8:36-38" });
    return { item, calls, toasts };
  };

  const success = await run({ lookupResult: { text: "New YLT text" } });
  assert.equal(success.item.bible.version, "YLT");
  assert.equal(success.item.bible.currentSlideId, "ylt-s2");
  assert.equal(success.item.bible.currentLowerThirdSlideId, "ylt-lt2");
  assert.equal(success.item.bible.lowerThirdSegmentIndex, 1);
  assert.ok(success.calls.some((c) => c[0] === "lookup" && c[1] === "YLT" && c[2] === true));
  assert.deepEqual(success.calls.find((c) => c[0] === "audience"), ["audience", "YLT", "ylt-s2", 7]);
  assert.deepEqual(success.calls.find((c) => c[0] === "lowerThird"), ["lowerThird", "YLT", "ylt-lt2", 1, 7]);
  assert.ok(success.calls.some((c) => c[0] === "dynUI"));
  assert.deepEqual(success.calls.find((c) => c[0] === "control"), ["control", bibleQueuePath("Acts 8:36-38", "YLT"), 55]);

  const failed = await run({ lookupResult: null });
  assert.equal(failed.item.bible.version, "KJV");
  assert.equal(failed.item.bible.text, "Old KJV");
  assert.ok(!failed.calls.some((c) => c[0] === "audience" || c[0] === "lowerThird" || c[0] === "renderQueue"));
  assert.deepEqual(failed.toasts, ["Could not load that version"]);
});

test("changeScheduledBibleVersions updates a batch including a live reading in place", async () => {
  const source = functionSource(
    bibleWorkspace,
    "function scheduledVersionChangeBlocked(",
    "async function changeBiblePassageVersion(",
  );
  const p1 = bibleQueuePath("Acts 8:36", "KJV");
  const p2 = bibleQueuePath("Acts 8:37", "KJV");
  const item1 = { type: "bible", path: p1, name: "Acts 8:36 KJV", bible: { version: "KJV", text: "Old 36" } };
  const item2 = { type: "bible", path: p2, name: "Acts 8:37 KJV", bible: { version: "KJV", text: "Old 37" } };
  let renders = 0;
  let autosaves = 0;
  const outputs = [];
  const context = vm.createContext({
    mediaQueue: [item1, item2],
    previewCueIndex: -1,
    currentQueueIndex: 0,
    pendingQueueSwitchIndex: -1,
    mediaFile: p1,
    mediaPlayerInputState: { filePaths: [p1] },
    activeMediaWindowContentType: "bible",
    bibleLowerThirdOutputActive: false,
    DEFAULT_ITEM_SLIDE_TRANSITION: { type: "none" },
    SCRIPTURE_LOOK_FULLSCREEN: "fullscreen",
    SCRIPTURE_LOOK_LOWER_THIRD: "lower-third",
    scripturePresentation: { state: { status: "live", revision: 3 } },
    audiencePlaybackCoordinator: { isTransitioningItem: () => false },
    lastAudienceBibleTextMessage: null,
    lastLowerThirdBibleTextMessage: null,
    isScheduledBiblePresentationActive: () => true,
    isActiveMediaWindow: () => true,
    isBibleLowerThirdFeatureEnabled: () => false,
    isBibleWorkspaceVisible: () => false,
    isBibleEditorTargetLiveItem: () => false,
    hydrateBibleEntryStyle: (entry) => ({ ...entry }),
    bibleEntryWithLookupText: async (entry) => ({ ...entry, text: "New YLT 36" }),
    sendBibleTextToOutput: async (entry, rev) => outputs.push(["audience", entry.version, entry.text, rev]),
    sendBibleLowerThirdTextToOutput: async () => {},
    syncStageContentFromQueueItem: async () => {},
    updateDynUI: () => outputs.push(["dynUI"]),
    showGnomeToast() {},
    invalidateQueueUndoToastAfterMutation() {},
    bibleQueuePath,
    projectBibleQueueName: (chosen) => `${chosen.reference} ${chosen.version}`,
    renderQueue() { renders++; },
    scheduleAutosaveProjectState() { autosaves++; },
    nextPreviewLoadToken: () => 1,
    loadQueueItemIntoPreviewCue: async () => {},
    loadQueueItemIntoControlWindow: async () => {},
    setSharedRendererState() {},
    updateQueueFileLabel() {},
    refreshStageNotesForLiveItem: async () => {},
  });
  vm.runInContext(`${source}; globalThis.batch = changeScheduledBibleVersions;`, context);
  await context.batch(
    [{ item: item1, path: p1 }, { item: item2, path: p2 }],
    [{ version: "YLT", reference: "Acts 8:36" }, { version: "YLT", reference: "Acts 8:37" }],
  );
  assert.equal(item1.bible.version, "YLT");
  assert.equal(item2.bible.version, "YLT");
  assert.equal(renders, 1);
  assert.equal(autosaves, 1);
  assert.deepEqual(outputs, [["audience", "YLT", "New YLT 36", 3], ["dynUI"]]);
});
