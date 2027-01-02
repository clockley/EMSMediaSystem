import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";
import { isQueueItemPptx } from "../src/control-window/app-queue-items.mjs";
import { classifyQueueMediaType } from "../src/shared/app-media-utils.mjs";
import { getPptxContainLayout } from "../src/shared/app-pptx-utils.mjs";

const mediaQueries = await readFile(new URL("../src/control-window/app-media-queries.mjs", import.meta.url), "utf8");

function functionSource(source, name, nextName) {
  const starts = [
    source.indexOf(`function ${name}(`),
    source.indexOf(`async function ${name}(`),
  ].filter((index) => index >= 0);
  const start = starts.length > 0 ? Math.min(...starts) : -1;
  const ends = [
    source.indexOf(`\nfunction ${nextName}(`, start + 1),
    source.indexOf(`\nasync function ${nextName}(`, start + 1),
  ].filter((index) => index >= 0);
  const end = ends.length > 0 ? Math.min(...ends) : -1;
  assert.ok(start >= 0 && end > start, `${name} should exist`);
  return source.slice(start, end);
}

test("scheduled PowerPoint preview shows every slide in a selectable navigator", async () => {
  const [source, css] = await Promise.all([
    readFile(new URL("../src/control-window/app-preview-controller.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.css", import.meta.url), "utf8"),
  ]);
  const shell = functionSource(source, "ensurePptxPreviewShell", "updatePptxNavigatorSelection");
  const navigatorStart = source.indexOf("function buildPptxNavigator(");
  const navigatorEnd = source.indexOf("\nasync function showPptxSlide(", navigatorStart);
  assert.ok(navigatorStart >= 0 && navigatorEnd > navigatorStart, "buildPptxNavigator should exist");
  const navigator = source.slice(navigatorStart, navigatorEnd);
  const layout = functionSource(source, "layoutPptxSlideStage", "relayoutVisiblePptxThumbnails");
  assert.match(shell, /pptxSlideNavigator/);
  assert.match(shell, /pptxThumbnailList/);
  assert.match(shell, /bindPptxSidebarResize/);
  assert.match(shell, /songs-workspace__nav-header/);
  assert.match(shell, /songs-workspace__heading/);
  assert.match(shell, /pptx-thumbnail-list slides-page-list/);
  assert.match(navigator, /for \(let i = 0; i < pptxSlideCount; i\+\+\)/);
  assert.match(navigator, /pptx-thumbnail-button/);
  assert.match(navigator, /slides-page-list__item/);
  assert.match(navigator, /slides-page-list__index/);
  assert.match(navigator, /slides-page-list__thumb-wrap/);
  assert.match(navigator, /pptx-thumbnail-viewport slides-page-list__thumb/);
  assert.doesNotMatch(navigator, /slides-page-list__label|Slide \$\{i \+ 1\}/);
  assert.match(navigator, /jumpToPptxSlide\(i\)/);
  assert.match(navigator, /IntersectionObserver/);
  assert.match(source, /emsThumbnailUrlFromMediaUrl\(/);
  assert.match(source, /await image\.decode\(\)/);
  assert.doesNotMatch(source, /document\.adoptNode/);
  assert.match(source, /pptxThumbnailRequests\.has\(button\)/);
  assert.match(source, /handle\?\.dispose\?\.\(\)/);
  assert.match(source, /new PptxPlayback\(/);
  assert.doesNotMatch(source, /pptx-renderer|new PptxViewer\(/);
  assert.match(layout, /applyPptxThumbnailAspectRatio/);
  assert.match(source, /relayoutVisiblePptxThumbnails\(\)/);
  assert.match(css, /#pptxPreviewContainer\s*\{[^}]*--pptx-sidebar-width:\s*320px/s);
  assert.doesNotMatch(css, /#pptxSlideNavigator\s*\{[^}]*width:\s*112px/s);
  assert.match(source, /const PPTX_SIDEBAR_DEFAULT_WIDTH = 320/);
  assert.match(source, /const PPTX_SIDEBAR_MIN_WIDTH = 220/);
  assert.match(source, /const PPTX_SIDEBAR_MAX_WIDTH = 560/);
});

test("scheduled PowerPoint preview releases the one deck and drops its bytes", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-preview-controller.mjs", import.meta.url),
    "utf8",
  );
  const cleanup = functionSource(source, "disposePptxRenderResources", "ensurePptxPreviewShell");
  const invalidateThumbnails = cleanup.indexOf("disposePptxThumbnails()");
  const cleanupSlide = cleanup.indexOf("disposePptxPreviewSlide()");
  const dropBytes = cleanup.indexOf("pptxPreviewSource = null");
  assert.ok(invalidateThumbnails >= 0 && invalidateThumbnails < cleanupSlide);
  assert.ok(cleanupSlide >= 0 && cleanupSlide < dropBytes);
  assert.match(source, /pptxThumbnailHandleOwners\.get\(index\) !== button/);
  assert.match(source, /renderToken !== pptxThumbnailRenderToken/);
  assert.match(source, /document\.getElementById\("pptxMainSlidePane"\)\?\.replaceChildren\(\)/);
  assert.match(source, /playback\.destroy\(\)/);
  assert.doesNotMatch(source, /new PptxViewer\(/);
  assert.match(cleanup, /pptxOpenAbortController\?\.abort/);

  const layoutRefresh = functionSource(source, "schedulePptxLayoutRefresh", "applyPptxThumbnailAspectRatio");
  assert.match(layoutRefresh, /schedulePptxLiveRelayout\(\)/);
  assert.doesNotMatch(layoutRefresh, /showPptxSlide|buildPptxNavigator/);
});

test("Media presentation details render PPTX slides without a thumbnail strip", async () => {
  const source = await readFile(new URL("../src/control-window/app-media-library-workspace.mjs", import.meta.url), "utf8");
  const loader = source.slice(source.indexOf("async function loadPresentationPreview("), source.indexOf("\nfunction showDetails("));
  const cleanup = functionSource(source, "disposePresentationPreview", "updatePresentationControls");
  assert.match(loader, /new PptxPlayback/);
  assert.match(loader, /stepPresentationPreview/);
  assert.match(loader, /Previous presentation step/);
  assert.match(loader, /Next presentation step/);
  assert.doesNotMatch(loader, /thumbnail/i);
  assert.match(cleanup, /presentationViewer\?\.destroy/);
  assert.match(loader, /token !== presentationPreviewToken/);
});

test("PowerPoint contain layout respects both output dimensions", () => {
  assert.deepEqual(getPptxContainLayout(1280, 720, 2560, 1080), {
    scale: 1.5,
    displayWidth: 1920,
    displayHeight: 1080,
  });
  assert.deepEqual(getPptxContainLayout(1280, 720, 1024, 768), {
    scale: 0.8,
    displayWidth: 1024,
    displayHeight: 576,
  });
  assert.equal(getPptxContainLayout(1280, 720, 0, 1080), null);
});

test("PPTX preview clicks do not bubble to video-wrapper or trigger saveMediaFile video fallback", async () => {
  const [previewController, mediaRuntime, workspaceShell, renderer] = await Promise.all([
    readFile(new URL("../src/control-window/app-preview-controller.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-media-runtime.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-preview-playback.mjs", import.meta.url), "utf8"),
  ]);

  // 1. saveMediaFile must not assign a .pptx URL to #preview video or call video.load().
  const saveMediaFileFn = functionSource(mediaRuntime, "saveMediaFile", "restoreMediaFile");
  const videoOps = [];
  const fakeVideo = {
    id: "preview",
    style: {},
    setAttribute(name, value) { videoOps.push(["setAttribute", name, value]); },
    load() { videoOps.push(["load"]); },
  };
  const pptxItem = { path: "/decks/presentation.pptx", type: "pptx" };
  const runtimeCtx = vm.createContext({
    MEDIAPLAYER: "mediaplayer",
    STREAMPLAYER: "streamplayer",
    currentMode: "mediaplayer",
    playingMediaAudioOnly: false,
    mediaPlayerInputState: { filePaths: ["/decks/presentation.pptx"], clear() { this.filePaths = []; }, urlInpt: "" },
    mediaQueue: [pptxItem],
    currentQueueIndex: 0,
    mediaFile: "/decks/presentation.pptx",
    prePathname: "",
    startTime: 0,
    activeLiveStream: false,
    video: fakeVideo,
    document: {
      getElementById: (id) => (id === "preview" ? fakeVideo : null),
      querySelector: () => null,
    },
    scheduleAutosaveProjectState() {},
    scheduleMediaWatchSync() {},
    resetPreviewWarningState() {},
    setMediaCountdownText() {},
    isActiveMediaWindow: () => false,
    setSharedRendererState(patch) { Object.assign(runtimeCtx, patch); },
    isImg: () => false,
    isLiveStream: () => false,
    currentQueuePreviewItem: () => pptxItem,
    isQueueItemBible: () => false,
    isQueueItemSong: () => false,
    isBiblePath: () => false,
    isSongPath: () => false,
    classifyQueueMediaType, isQueueItemPptx,
    queueItemOwnsControlPreview: () => false,
  });
  vm.runInContext(`${saveMediaFileFn}\nsaveMediaFile();`, runtimeCtx);
  assert.deepEqual(videoOps, []);

  // 2. PPTX shell and thumbnail buttons stop click/dblclick propagation; cleanup removes listeners.
  const shellFn = functionSource(previewController, "ensurePptxPreviewShell", "updatePptxNavigatorSelection");
  const disposeFn = functionSource(previewController, "disposePptxRenderResources", "ensurePptxPreviewShell");
  const stopClickFn = functionSource(previewController, "stopPptxPreviewClick", "handlePptxPreviewKeydown");
  const navigatorFn = functionSource(previewController, "buildPptxNavigator", "showPptxSlide");
  assert.match(shellFn, /container\.addEventListener\("click", stopPptxPreviewClick\)/);
  assert.match(shellFn, /container\.addEventListener\("dblclick", stopPptxPreviewClick\)/);
  assert.match(shellFn, /controls\.addEventListener\("click", event => \{\s*event\.stopPropagation\(\);/);
  assert.match(disposeFn, /container\?\.removeEventListener\("click", stopPptxPreviewClick\)/);
  assert.match(disposeFn, /container\?\.removeEventListener\("dblclick", stopPptxPreviewClick\)/);
  assert.match(navigatorFn, /button\.addEventListener\("click", \(event\) => \{\s*event\.stopPropagation\(\);/);
  assert.match(stopClickFn, /event\.stopPropagation\(\);/);

  // 3. isPreviewWorkspaceOverlayVisible includes isPptxPreviewVisible, and mediaElementLoadedAudioOnly excludes PPTX/deck.
  const overlayFn = functionSource(workspaceShell, "isPreviewWorkspaceOverlayVisible", "pauseInactivePreviewBehindWorkspace");
  const audioOnlyFn = functionSource(mediaQueries, "mediaElementLoadedAudioOnly", "isLocalAppWindowPresentationActive");
  const helperCtx = vm.createContext({
    isBibleWorkspaceVisible: () => false,
    isSongsWorkspaceVisible: () => false,
    isSlidesWorkspaceVisible: () => false,
    isMediaLibraryWorkspaceVisible: () => false,
    isPptxPreviewVisible: () => true,
    isLikelyAudioItem: () => false,
    isBiblePath: () => false,
    isSongPath: () => false,
    isDeckPath: (p) => /\.deck$/i.test(p || ""),
    isImg: () => false,
    classifyQueueMediaType,
  });
  vm.runInContext(`${overlayFn}\n${audioOnlyFn}`, helperCtx);
  assert.equal(helperCtx.isPreviewWorkspaceOverlayVisible(), true);
  assert.equal(helperCtx.mediaElementLoadedAudioOnly({ videoTracks: { length: 0 } }, "/decks/slides.pptx"), false);
  assert.equal(helperCtx.mediaElementLoadedAudioOnly({ videoTracks: { length: 0 } }, "https://example.test/slides.pptx?token=abc"), false);
  assert.equal(helperCtx.mediaElementLoadedAudioOnly({ videoTracks: { length: 0 } }, "/decks/sample.deck"), false);
});
