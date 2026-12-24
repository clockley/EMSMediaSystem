import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as esbuild from "esbuild";

test("renderer entry stays a thin static import of the composition module", async () => {
  const source = await readFile(new URL("../src/control-window/app.js", import.meta.url), "utf8");
  const lines = source.split(/\r?\n/).length;
  assert.ok(lines <= 30, `src/control-window/app.js should remain a bootstrap entry, found ${lines} lines`);
  assert.match(source, /import\s+["']\.\/app-renderer\.mjs["']/);
  assert.doesNotMatch(source, /\bimport\s*\(/);
});

test("renderer bundle is one IIFE with no lazy chunks", async () => {
  const result = await esbuild.build({
    absWorkingDir: new URL("..", import.meta.url).pathname,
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

test("feature modules do not import each other", async () => {
  const files = [
    "app-bible-workspace.mjs",
    "app-song-slides-workspace.mjs",
    "app-confidence-monitor.mjs",
    "app-network-preview.mjs",
    "app-preview-controller.mjs",
    "app-project-session.mjs",
    "app-schedule-controller.mjs",
    "app-presentation-playback.mjs",
    "app-live-outputs.mjs",
    "app-logo-hold.mjs",
    "app-media-loop.mjs",
    "app-preview-surfaces.mjs",
    "app-operator-chrome.mjs",
    "app-media-runtime.mjs",
    "app-workspace-shell.mjs",
  ];
  const sources = await Promise.all(
    files.map((name) => readFile(new URL(`../src/control-window/${name}`, import.meta.url), "utf8")),
  );
  for (let i = 0; i < files.length; i += 1) {
    for (const other of files.filter((_, j) => j !== i)) {
      assert.doesNotMatch(
        sources[i],
        new RegExp(`from\\s+["']\\./${other.replace(".", "\\.")}["']`),
        `${files[i]} must not import ${other}`,
      );
    }
  }
});

test("renderer decisions never use event-loop-blocking browser dialogs", async () => {
  const rendererFiles = [
    "app-renderer.mjs",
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

function importedNames(source) {
  const names = new Set();
  for (const block of source.matchAll(/import\s+\{([\s\S]*?)\}\s+from\s+["'][^"']+["']/g)) {
    for (const part of block[1].split(",")) {
      const ident = part.trim();
      if (!ident) continue;
      const [imported, alias] = ident.split(/\s+as\s+/);
      names.add(imported.trim());
      if (alias) names.add(alias.trim());
    }
  }
  return names;
}

function localDeclarationNames(source) {
  return new Set(
    [...source.matchAll(/^\s*(?:export\s+)?(?:async function|function|let|const|var|class) (\w+)/gm)].map(
      (match) => match[1],
    ),
  );
}

test("renderer binding checks recognize function-local declarations", () => {
  const names = localDeclarationNames("function render() {\n  let video = null;\n  const element = {};\n}");
  assert.ok(names.has("video"));
  assert.ok(names.has("element"));
});

function collectIdentifiers(src) {
  const names = new Set();
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2);
      if (i < 0) break;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (c === "`") {
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "$" && src[i + 1] === "{") {
          i += 2;
          let depth = 1;
          const start = i;
          while (i < src.length && depth > 0) {
            if (src[i] === "{") depth += 1;
            else if (src[i] === "}") depth -= 1;
            i += 1;
          }
          for (const name of collectIdentifiers(src.slice(start, i - 1))) names.add(name);
          continue;
        }
        if (src[i] === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[\w$]/.test(src[j])) j += 1;
      let k = i - 1;
      while (k >= 0 && /[ \t]/.test(src[k])) k -= 1;
      let keyBefore = k;
      while (keyBefore >= 0 && /\s/.test(src[keyBefore])) keyBefore -= 1;
      let keyAfter = j;
      while (keyAfter < src.length && /\s/.test(src[keyAfter])) keyAfter += 1;
      const objectKey =
        keyBefore >= 0 &&
        (src[keyBefore] === "{" || src[keyBefore] === ",") &&
        src[keyAfter] === ":";
      if (!objectKey && (k < 0 || src[k] !== ".")) names.add(src.slice(i, j));
      i = j;
      continue;
    }
    i += 1;
  }
  return names;
}

const FEATURE_MODULE_FILES = [
  "app-bible-workspace.mjs",
  "app-song-slides-workspace.mjs",
  "app-confidence-monitor.mjs",
  "app-network-preview.mjs",
  "app-preview-controller.mjs",
  "app-project-session.mjs",
  "app-schedule-controller.mjs",
  "app-presentation-playback.mjs",
  "app-live-outputs.mjs",
  "app-logo-hold.mjs",
  "app-media-loop.mjs",
  "app-preview-surfaces.mjs",
  "app-operator-chrome.mjs",
  "app-media-runtime.mjs",
  "app-workspace-shell.mjs",
];

test("feature modules import renderer bindings they use", async () => {
  const renderer = await readFile(new URL("../src/control-window/app-renderer.mjs", import.meta.url), "utf8");
  const rendererNames = new Set([
    ...[...renderer.matchAll(/^(?:async function|function|let|const|var) (\w+)/gm)].map((match) => match[1]),
    ...[...renderer.matchAll(/^\s+([A-Z][A-Z0-9_]{2,})\s*=/gm)].map((match) => match[1]),
  ]);
  for (const block of renderer.matchAll(/^import\s+\{([\s\S]*?)\}\s+from\s+["'][^"']+["']/gm)) {
    for (const part of block[1].split(",")) {
      for (const name of part.trim().split(/\s+as\s+/).map((piece) => piece.trim()).filter(Boolean)) {
        rendererNames.add(name);
      }
    }
  }
  for (const file of FEATURE_MODULE_FILES) {
    const source = await readFile(new URL(`../src/control-window/${file}`, import.meta.url), "utf8");
    const imported = importedNames(source);
    const local = localDeclarationNames(source);
    const used = collectIdentifiers(source);
    const missing = [...used].filter((name) => {
      if (!rendererNames.has(name) || imported.has(name) || local.has(name)) return false;
      if (name.length <= 2) return false;
      return true;
    }).sort();
    assert.deepEqual(missing, [], `${file} uses renderer bindings without importing them`);
  }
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
  assert.match(helper, /return createMediaWindow\(\{/);
  assert.match(source.slice(songActionStart, songStart), /showNowPresentationCoalescer\.run/);
  assert.match(source.slice(deckActionStart, deckStart), /showNowPresentationCoalescer\.run/);
  assert.match(source.slice(songStart, songEnd), /slipstreamSongTextToOutput\(transientEntry\)/);
  assert.match(source.slice(deckStart, deckEnd), /slipstreamSongTextToOutput\(entry\)/);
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
  assert.match(createWindow, /await sendSongTextToOutput\(queueItem, \{ expectedPlaybackId: playbackId \}\)/);
  assert.match(createWindow, /await sendBibleTextToOutput\([\s\S]*expectedPlaybackId: playbackId/);
  assert.match(createWindow, /if \(!sent\) \{[\s\S]*discardFailedTextWindow/);
  assert.match(createWindow, /await invoke\("discard-media-window-now"\)/);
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
    new URL("../src/control-window/app-renderer.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function onQueueItemActivate(");
  const end = source.indexOf("\nfunction revealSchedulePreviewForLibraryPath", start);
  const activation = source.slice(start, end);
  assert.doesNotMatch(activation, /clearLowerThirdForUnsupportedMediaSource/);
});

test("playing a cue while idle starts the selected schedule item", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-renderer.mjs", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("async function switchQueueItemLiveWithConfirmation(");
  const end = source.indexOf("\nasync function onQueueItemActivate", start);
  const switchLive = source.slice(start, end);
  assert.match(switchLive, /if \(!presentationActive\) \{\s*return takeQueueItemLive\(index, itemStart\)/);
  assert.doesNotMatch(switchLive, /if \(!presentationActive[\s\S]*onQueueItemActivate/);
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
