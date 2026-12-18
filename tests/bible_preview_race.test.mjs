import test from "node:test";
import vm from "node:vm";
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
  const sendIndex = sendToAudience.indexOf('sendAudienceTextMessage("bible", message)');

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
  const resolveIndex = slipstream.indexOf(
    "bibleEntryWithLookupText(entry, { requireLookup: true })",
  );
  const rejectIndex = slipstream.indexOf("if (!resolvedEntry) return false");
  const invokeIndex = slipstream.indexOf('invoke("slipstream-media-window"');

  assert.ok(resolveIndex >= 0, "the slipstream should require a current Bible lookup");
  assert.ok(
    rejectIndex > resolveIndex && rejectIndex < invokeIndex,
    "a failed lookup must not replace the audience window payload",
  );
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

test("Show Now exceptions settle owned takes and restore an unused queue selection", () => {
  const showNowAction = functionSource(
    bibleWorkspace,
    "function showBibleTextNow",
    "async function performShowBibleTextNow",
  );
  assert.match(showNowAction, /bibleShowNowCoalescer\.run/);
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
  assert.match(
    showNow,
    /!audienceStarted &&\s*!lowerThirdStarted[\s\S]*currentQueueIndex === -1[\s\S]*setSharedRendererState\(\{ currentQueueIndex: previousQueueIndex \}\)/,
  );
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
      bibleSlipstream.indexOf("setSharedRendererState({ activeMediaWindowContentType"),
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

test("the renderer keeps no Bible metadata cache", () => {
  assert.doesNotMatch(bibleWorkspace, /bibleBookAbbreviationCache/);
  const displayName = functionSource(
    bibleWorkspace,
    "function bibleQueueItemDisplayNames",
    "function isBiblePresentationActive",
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
    vm.runInContext(bibleWorkspace.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"))[0], context);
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

test("startup applies the remembered Bible version over a restored schedule item and keeps its passage valid", async () => {
  const source = functionSource(
    bibleWorkspace,
    "async function applyRememberedBibleVersion(",
    "function bibleAttributionText(",
  );
  const run = async ({ reference, operatorChanges = false }) => {
    const state = { version: "KJVA", reference };
    const calls = [];
    const context = vm.createContext({
      bibleDesignerState: state,
      document: { getElementById: () => ({}) },
      normalizeScriptureReference: (value) => String(value || "").trim(),
      normalizedProjectBibleVersion: (value) => value,
      loadBibleVersionMetadataFromSidecar: async () => [],
      resolveStoredBibleVersion: async () => "NIV-EW",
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

  const changed = await run({ reference: "John 3:16", operatorChanges: true });
  assert.equal(changed.version, "ASV");
  assert.ok(!changed.calls.some((call) => call[0] === "refresh"));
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
