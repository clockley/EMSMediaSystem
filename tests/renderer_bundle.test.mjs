import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));

test("renderer entry stays a thin static import of the composition module", async () => {
  const source = await readFile(new URL("../src/control-window/app.js", import.meta.url), "utf8");
  const lines = source.split(/\r?\n/).length;
  assert.ok(lines <= 30, `src/control-window/app.js should remain a bootstrap entry, found ${lines} lines`);
  assert.match(source, /import\s+["']\.\/app-renderer\.mjs["']/);
  assert.doesNotMatch(source, /\bimport\s*\(/);
});

test("renderer bundle is one IIFE with no lazy chunks", async () => {
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ["src/control-window/app.js"],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const outputs = Object.keys(result.metafile.outputs);
  assert.equal(outputs.length, 1, `expected one bundle output, got ${outputs.join(", ")}`);
  const output = result.metafile.outputs[outputs[0]];
  assert.equal(output.imports?.length || 0, 0);
  assert.ok(result.outputFiles[0].text.length > 0);
});

const controlDir = new URL("../src/control-window/", import.meta.url);
const features = (await readdir(controlDir)).filter(name =>
  name.startsWith("app-") && name.endsWith(".mjs") && name !== "app-renderer.mjs"
);

test("only the app entry loads the renderer and the state module has no feature dependencies", async () => {
  const renderer = await readFile(new URL("app-renderer.mjs", controlDir), "utf8");
  assert.doesNotMatch(renderer, /^export\b/m);
  for (const file of features) {
    const source = await readFile(new URL(file, controlDir), "utf8");
    assert.doesNotMatch(source, /["']\.\/app-renderer\.mjs["']/, file);
    if (file === "app-renderer-state.mjs") {
      const localImports = [...source.matchAll(/from\s+["'](\.\/[^"']+)["']/g)].map(match => match[1]);
      assert.deepEqual(localImports, ["./app-chrome-state.mjs", "./app-network-preview-state.mjs", "./app-output-state.mjs", "./app-playback-state.mjs", "./app-presentation-events.mjs", "./app-preview-state.mjs", "./app-schedule-state.mjs"]);
    }
    if (file === "app-presentation-events.mjs") {
      assert.doesNotMatch(source, /from\s+["']\.\//);
    }
    if (source.includes("setSharedRendererState(") && file !== "app-renderer-state.mjs") {
      assert.match(source, /import\s*\{[^}]*\bsetSharedRendererState\b[^}]*\} from "\.\/app-renderer-state\.mjs"/, file);
    }
  }
});

test("the shared renderer state bag cannot grow while it is being removed", async () => {
  const source = await readFile(new URL("app-renderer-state.mjs", controlDir), "utf8");
  const lets = source.match(/^export let /gm) || [];
  assert.ok(lets.length <= 0, `app-renderer-state.mjs has ${lets.length} export lets; the ceiling is 0`);
  assert.doesNotMatch(source, /pendingQueueSwitchStartTime/);
});

test("presentation update batches notify listeners once after the last commit", async () => {
  globalThis.window = new EventTarget();
  try {
    const { runPresentationUpdate, notifyPresentationChanged, beginPresentationUpdate, commitPresentationUpdate } =
      await import("../src/control-window/app-presentation-events.mjs");
    let count = 0;
    window.addEventListener("ems-presentation-changed", () => { count += 1; });
    notifyPresentationChanged();
    assert.equal(count, 1);
    runPresentationUpdate(() => {
      notifyPresentationChanged();
      runPresentationUpdate(notifyPresentationChanged);
      assert.equal(count, 1);
    });
    assert.equal(count, 2);
    runPresentationUpdate(() => {});
    assert.equal(count, 2);
    assert.throws(() => runPresentationUpdate(() => { notifyPresentationChanged(); throw new Error("x"); }));
    assert.equal(count, 3);
    commitPresentationUpdate();
    beginPresentationUpdate();
    commitPresentationUpdate();
    assert.equal(count, 3);
  } finally {
    delete globalThis.window;
  }
});

test("state changes reach imported queue helpers before presentation listeners run", async t => {
  const state = await import("../src/control-window/app-renderer-state.mjs");
  const { currentLiveQueueItem } = await import("../src/control-window/app-queue-items.mjs");
  const previous = { mediaQueue: state.mediaQueue, currentQueueIndex: state.currentQueueIndex };
  globalThis.window = new EventTarget();
  t.after(() => {
    state.setSharedRendererState(previous, { notify: false });
    delete globalThis.window;
  });
  const seen = [];
  window.addEventListener("ems-presentation-changed", () => seen.push(currentLiveQueueItem()));
  const item = { path: "/clip.mp4" };
  state.setSharedRendererState({ mediaQueue: [item], currentQueueIndex: 0 });
  assert.deepEqual(seen, [item]);
  state.setSharedRendererState({ currentQueueIndex: -1 }, { notify: false });
  assert.equal(currentLiveQueueItem(), null);
  assert.equal(seen.length, 1);
});

test("renderer decisions never use event-loop-blocking browser dialogs", async () => {
  const rendererFiles = [
    "app-renderer.mjs",
    "app-renderer-bridge.mjs",
    "app-media-loop.mjs",
    "app-bible-workspace.mjs",
    "app-song-slides-workspace.mjs",
    "app-workspace-shell.mjs",
  ];
  const [rendererSources, main] = await Promise.all([
    Promise.all(
      rendererFiles.map((name) =>
        readFile(new URL(`../src/control-window/${name}`, import.meta.url), "utf8"),
      ),
    ).then((sources) => sources.join("\n")),
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(rendererSources, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);
  assert.match(rendererSources, /invoke\("show-renderer-message-box"/);
  assert.match(rendererSources, /dialogElement\.showModal\(\)/);
  assert.match(main, /ipcMain\.handle\("show-renderer-message-box", handleShowRendererMessageBox\)/);
  assert.match(main, /await dialog\.showMessageBox\(win,/);
  assert.doesNotMatch(main, /showMessageBoxSync/);
});

test("renderer modules bind references to feature exports and shared helpers", async () => {
  // Let esbuild resolve identifiers, including shorthand properties and
  // local shadowing. Only unbound references are replaced by define.
  const entries = [...features, "app-renderer.mjs"].map(name => "src/control-window/" + name);
  const { metafile } = await esbuild.build({
    absWorkingDir: root, entryPoints: entries, outdir: "out", format: "esm",
    write: false, metafile: true,
  });
  const names = new Set(Object.values(metafile.outputs).flatMap(output => output.exports));
  const sources = await Promise.all(entries.map(file => readFile(new URL("../" + file, import.meta.url), "utf8")));
  for (const source of sources) {
    for (const [, block] of source.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const specifier of block.split(",")) {
        const name = specifier.trim().split(/\s+as\s+/).at(-1);
        if (name) names.add(name);
      }
    }
  }
  const define = Object.fromEntries([...names].map(name => [name, "__missingImport." + name]));
  await Promise.all(sources.map(async (source, i) => {
    const { code } = await esbuild.transform(source, { define, format: "esm" });
    const missing = [...code.matchAll(/__missingImport\.(\w+)/g)].map(match => match[1]);
    assert.deepEqual([...new Set(missing)], [], entries[i]);
  }));
});

test("song editor stays on the lyric WYSIWYG, not the slides canvas", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function openSongEditor(");
  assert.ok(start >= 0, "openSongEditor should exist");
  const nextFn = source.indexOf("\nasync function ", start + 1);
  const end = nextFn >= 0 ? nextFn : source.length;
  const openSongEditor = source.slice(start, end);
  assert.match(openSongEditor, /showSongsWorkspace\(\)/);
  assert.match(openSongEditor, /drawer\.removeAttribute\("hidden"\)/);
  assert.doesNotMatch(openSongEditor, /showSlidesWorkspace\(\)/);
  assert.doesNotMatch(openSongEditor, /loadDeckIntoWorkspace\(/);
});

test("reference-only scheduled songs are hydrated before audience output", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function loadSongItemIntoWorkspace(");
  assert.ok(start >= 0, "loadSongItemIntoWorkspace should exist");
  const end = source.indexOf("\nfunction queueItemDeckId(", start);
  const loadScheduledSong = source.slice(start, end);

  assert.match(
    loadScheduledSong,
    /const librarySongId = item\?\.source\?\.songId \|\| parseSongQueuePath\(item\?\.path\)/,
  );
  assert.match(loadScheduledSong, /const song = await songsAPI\.get\(librarySongId\)/);
  assert.match(loadScheduledSong, /item\.songSnapshot = songSnapshot/);
});

test("Show Now slipstreams songs and decks over an existing non-song output", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url),
    "utf8",
  );
  const helperStart = source.indexOf("async function slipstreamSongTextToOutput(");
  const helperEnd = source.indexOf("\nfunction liveSongAudienceTextMessageForClear", helperStart);
  const helper = source.slice(helperStart, helperEnd);
  const songActionStart = source.indexOf("function showSongTextNow(");
  const songStart = source.indexOf("async function performShowSongTextNow(", songActionStart);
  const songEnd = source.indexOf("\nasync function insertSongInSchedule", songStart);
  const deckActionStart = source.indexOf("function showCurrentDeckNow(");
  const deckStart = source.indexOf("async function performShowCurrentDeckNow(", deckActionStart);
  const deckEnd = source.indexOf("\nfunction scheduleCurrentDeck", deckStart);

  assert.match(helper, /invoke\("slipstream-media-window"/);
  assert.match(helper, /isText: true/);
  assert.match(helper, /activation\.reason !== "rejected"/);
  assert.match(helper, /return createSongAudienceWindow\(item, isCurrent\)/);
  assert.match(source.slice(songActionStart, songStart), /audiencePlaybackCoordinator\.runShowNow/);
  assert.match(source.slice(deckActionStart, deckStart), /audiencePlaybackCoordinator\.runShowNow/);
  assert.match(source.slice(songStart, songEnd), /startSongAudienceOutput\(transientEntry, isCurrent\)/);
  assert.match(source.slice(deckStart, deckEnd), /startSongAudienceOutput\(entry, isCurrent\)/);
});

test("scheduled song preview loads do not commit stale workspace identity", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function loadSongItemIntoWorkspace(");
  const end = source.indexOf("\nfunction queueItemDeckId", start);
  const loadScheduledSong = source.slice(start, end);
  const firstTokenCheck = loadScheduledSong.indexOf('typeof token === "number"');

  assert.ok(firstTokenCheck >= 0);
  assert.doesNotMatch(loadScheduledSong, /currentSongQueueItem\s*=/);
  assert.doesNotMatch(loadScheduledSong, /currentSongRenderState\s*=/);
  assert.match(loadScheduledSong, /queueItem: item \|\| null/);
  assert.match(loadScheduledSong, /previewLoadToken: token/);

  const workspaceStart = source.indexOf("async function loadSongIntoWorkspace(");
  const workspaceEnd = source.indexOf("\nfunction updateSongNavButtonsState", workspaceStart);
  const loadWorkspace = source.slice(workspaceStart, workspaceEnd);
  assert.ok(
    loadWorkspace.indexOf("await checkIfSongInLibrary(stagedWorkspaceSong.id)") <
      loadWorkspace.indexOf("currentWorkspaceSong = stagedWorkspaceSong"),
  );
});

test("text output is validated before a media window is reported live", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-media-runtime.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function createMediaWindow(");
  const end = source.indexOf("\nexport {", start);
  const createWindow = source.slice(start, end);

  assert.match(createWindow, /resolvedBibleEntryForItem\(textQueueItem, \{\s*requireLookup: true/);
  assert.match(createWindow, /!resolvedSongPresentation\(textQueueItem\)\?\.message/);
  assert.match(createWindow, /await sendSongTextToOutput\(queueItem, \{ expectedPlaybackId: playbackId, isCurrent \}\)/);
  assert.match(createWindow, /await sendBibleTextToOutput\([\s\S]*expectedPlaybackId: playbackId/);
  assert.match(createWindow, /if \(!sent\) \{[\s\S]*discardUnclaimedWindow/);
  assert.doesNotMatch(createWindow, /send\("close-media-window"/);
  assert.ok(
    createWindow.indexOf("await sendSongTextToOutput(queueItem") <
      createWindow.indexOf(
        "commitMediaWindowOutputState();",
        createWindow.indexOf("await sendSongTextToOutput(queueItem"),
      ),
    "a fresh text window must not be exposed as live before its first payload commits",
  );

  const textCommitStart = createWindow.indexOf("if (isTextItem) {");
  const textCommitEnd = createWindow.indexOf(
    "syncAudienceOutputHoldAfterPresentationStart();",
    createWindow.indexOf("return true;", textCommitStart) + 1,
  );
  assert.doesNotMatch(createWindow.slice(textCommitStart, textCommitEnd), /setTimeout/);
});

test("schedule double-click survives a preview row rebuild", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url),
    "utf8",
  );
  const clickStart = source.indexOf('list.addEventListener("click"');
  const clickEnd = source.indexOf('\n  list.addEventListener("keydown"', clickStart);
  const clickHandler = source.slice(clickStart, clickEnd);
  const takeStart = source.indexOf("function requestQueueItemLiveFromDoubleClick(");
  const takeEnd = source.indexOf("\nfunction createScheduleSectionEntry", takeStart);
  const takeRequest = source.slice(takeStart, takeEnd);

  assert.match(clickHandler, /lastQueueItemClick\?\.item === item/);
  assert.match(clickHandler, /SCHEDULE_DOUBLE_CLICK_WINDOW_MS/);
  assert.match(clickHandler, /requestQueueItemLiveFromDoubleClick\(idx\)/);
  assert.match(clickHandler, /const activationIndex = mediaQueue\.indexOf\(activationItem\)/);
  assert.match(takeRequest, /nextPreviewLoadToken\(\)/);
  assert.match(takeRequest, /queueItemLiveTakeInFlight/);
});

test("preview-only schedule selection does not clear a live lower third", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-queue-playback.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function onQueueItemActivate(");
  const end = source.indexOf("\nfunction revealSchedulePreviewForLibraryPath", start);
  const activation = source.slice(start, end);
  assert.doesNotMatch(activation, /clearLowerThirdForUnsupportedMediaSource/);
});

test("playing a cue while idle starts the selected schedule item", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-queue-playback.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function switchQueueItemLive(");
  const end = source.indexOf("\nasync function onQueueItemActivate", start);
  const switchLive = source.slice(start, end);
  assert.match(switchLive, /return takeQueueItemLive\(index, itemStart\)/);
  assert.doesNotMatch(switchLive, /onQueueItemActivate|showRendererConfirm|confirmLiveSwitch/);
});

test("native decks keep the PowerPoint-like slides workspace", async () => {
  const workspaceSource = await readFile(
    new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url),
    "utf8",
  );
  const templatesSource = await readFile(
    new URL("../src/shared/app-ui-templates.mjs", import.meta.url),
    "utf8",
  );
  const shellSource = await readFile(
    new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url),
    "utf8",
  );

  const start = workspaceSource.indexOf("async function openSlidesWorkspaceFromButton(");
  assert.ok(start >= 0, "openSlidesWorkspaceFromButton should exist");
  const nextFn = workspaceSource.indexOf("\nasync function ", start + 1);
  const end = nextFn >= 0 ? nextFn : workspaceSource.length;
  const openSlidesWorkspace = workspaceSource.slice(start, end);

  assert.match(openSlidesWorkspace, /currentDeckDocumentType = "deck"/);
  assert.match(openSlidesWorkspace, /showSlidesWorkspace\(\)/);
  assert.match(openSlidesWorkspace, /renderSlideEditorState\(\)/);
  assert.match(
    openSlidesWorkspace,
    /const draftDeck = createStarterDeck\(/,
    "opening the Slides editor should initialize an editable starter deck",
  );
  assert.match(openSlidesWorkspace, /setDeckDirty\(false\)/);
  assert.match(openSlidesWorkspace, /enterSlideTextEdit\(firstTextId\)/);
  assert.doesNotMatch(openSlidesWorkspace, /currentDeck = null/);

  for (const editorControl of [
    'id="slidesWorkspace"',
    'id="slidesPageList"',
    'id="slidesCanvas"',
    'id="slidesTemplateList"',
    'id="slidesAddTextBoxBtn"',
    'id="slidesAddImageBtn"',
    'id="slidesSaveDeckBtn"',
  ]) {
    assert.match(
      templatesSource,
      new RegExp(editorControl),
      `${editorControl} should remain in the native slide editor`,
    );
  }

  const propertiesStart = templatesSource.indexOf(
    '<aside class="slides-workspace__properties"',
  );
  assert.ok(propertiesStart >= 0, "the slide properties inspector should exist");
  const propertiesEnd = templatesSource.indexOf("</aside>", propertiesStart);
  assert.ok(propertiesEnd > propertiesStart, "the slide properties inspector should close");
  const propertiesMarkup = templatesSource.slice(propertiesStart, propertiesEnd);
  assert.match(
    propertiesMarkup,
    /id="slidesThemeEditorGroup"/,
    "theme and text formatting must stay inside the right-side inspector",
  );

  assert.match(shellSource, /const DECK_PAGES_DEFAULT_WIDTH = 168/);
  assert.match(shellSource, /const DECK_PAGES_MIN_WIDTH = 128/);
  assert.match(shellSource, /const DECK_PAGES_MAX_WIDTH = 360/);
  assert.doesNotMatch(
    shellSource,
    /const DECK_PAGES_(?:DEFAULT|MIN|MAX)_WIDTH = PPTX_SIDEBAR_/,
    "deck layout must not capture uninitialized constants through the renderer cycle",
  );
});

test("showSongsWorkspace ensures the songs sidebar is populated when switching from non-song items", async () => {
  const [shellSource, workspaceSource] = await Promise.all([
    readFile(new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url), "utf8"),
  ]);

  const showStart = shellSource.indexOf("function showSongsWorkspace(");
  assert.ok(showStart >= 0, "showSongsWorkspace should exist");
  const showEnd = shellSource.indexOf("\nfunction hideSongsWorkspace(", showStart);
  const showFn = shellSource.slice(showStart, showEnd);
  assert.match(showFn, /options\?\.skipBrowserEnsure !== true/);
  assert.match(showFn, /ensureSongsBrowserLoaded\(\)/);

  const openStart = workspaceSource.indexOf("async function openSongsWorkspaceFromButton(");
  assert.ok(openStart >= 0, "openSongsWorkspaceFromButton should exist");
  const openEnd = workspaceSource.indexOf("\nfunction ", openStart + 1);
  const openFn = workspaceSource.slice(openStart, openEnd);
  assert.match(openFn, /showSongsWorkspace\(\{\s*skipBrowserEnsure:\s*true\s*\}\)/);
  assert.match(openFn, /ensureSongsBrowserLoaded\(\{\s*force:\s*true\s*\}\)/);
});

test("song slide overview overlay is wired into templates, workspace lifecycle, and shortcuts", async () => {
  const [templatesSource, shellSource, chromeSource] = await Promise.all([
    readFile(new URL("../src/shared/app-ui-templates.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-operator-chrome.mjs", import.meta.url), "utf8"),
  ]);

  assert.match(templatesSource, /id="songAllSlidesBtn"/);
  assert.match(templatesSource, /id="songSlidesOverviewOverlay"/);
  assert.match(templatesSource, /id="songSlidesOverviewGrid"/);

  const hideStart = shellSource.indexOf("function hideSongsWorkspace(");
  const hideEnd = shellSource.indexOf("\nfunction showSlidesWorkspace(", hideStart);
  const hideFn = shellSource.slice(hideStart, hideEnd);
  assert.match(hideFn, /closeSongSlidesOverview\(\{\s*restoreFocus:\s*false\s*\}\)/);

  const shortcutStart = chromeSource.indexOf("function shortcutHandler(");
  const shortcutEnd = chromeSource.indexOf("\nasync function executeLiveCommand(", shortcutStart);
  const shortcutFn = chromeSource.slice(shortcutStart, shortcutEnd);
  const closeIdx = shortcutFn.indexOf("closeSongSlidesOverview({ restoreFocus: true })");
  const stopLiveIdx = shortcutFn.lastIndexOf("isActiveMediaWindow()");
  assert.ok(closeIdx >= 0 && stopLiveIdx > closeIdx, "Escape should close the song slide overview before stopping live media");
  assert.match(shortcutFn, /!modalOpen/);
  assert.match(shortcutFn, /!event\.repeat/);
  assert.match(shortcutFn, /toggleSongSlidesOverview\(\)\.catch\(console\.error\)/);
});

test("only the schedule owner splices the schedule array", async () => {
  const { readdir } = await import("node:fs/promises");
  for (const file of await readdir(controlDir)) {
    if (!file.endsWith(".mjs") || file === "app-schedule-state.mjs") continue;
    const source = await readFile(new URL(file, controlDir), "utf8");
    assert.doesNotMatch(source, /\bmediaQueue\.(splice|push|pop|shift|unshift)\(/, file);
  }
});
