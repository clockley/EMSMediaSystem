import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getPptxContainLayout } from "../src/shared/app-pptx-utils.mjs";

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
  const [source, css, renderer] = await Promise.all([
    readFile(new URL("../src/control-window/app-preview-controller.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main.css", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-renderer.mjs", import.meta.url), "utf8"),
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
  assert.match(shell, /song-slide-navigator/);
  assert.match(shell, /song-slide-thumbnail-list/);
  assert.match(navigator, /for \(let i = 0; i < pptxSlideCount; i\+\+\)/);
  assert.match(navigator, /pptx-thumbnail-button/);
  assert.match(navigator, /song-slide-thumbnail-button/);
  assert.match(navigator, /song-slide-thumbnail-button__number/);
  assert.match(navigator, /song-slide-thumbnail-button__viewport/);
  assert.match(navigator, /song-slide-thumbnail-button__thumb/);
  assert.doesNotMatch(navigator, /slides-page-list__label|Slide \$\{i \+ 1\}/);
  assert.match(navigator, /jumpToPptxSlide\(i\)/);
  assert.match(navigator, /IntersectionObserver/);
  assert.match(source, /pptxSlideBitmap\(\{/);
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
  assert.match(renderer, /const PPTX_SIDEBAR_DEFAULT_WIDTH = 320/);
  assert.match(renderer, /const PPTX_SIDEBAR_MIN_WIDTH = 220/);
  assert.match(renderer, /const PPTX_SIDEBAR_MAX_WIDTH = 560/);
});

test("scheduled PowerPoint preview releases the one deck and drops its bytes", async () => {
  const source = await readFile(
    new URL("../src/control-window/app-preview-controller.mjs", import.meta.url),
    "utf8",
  );
  const cleanup = functionSource(source, "disposePptxRenderResources", "ensurePptxPreviewShell");
  const invalidateThumbnails = cleanup.indexOf("disposePptxThumbnails()");
  const cleanupSlide = cleanup.indexOf("disposePptxPreviewSlide()");
  const dropBytes = cleanup.indexOf("pptxPreviewBytes = null");
  assert.ok(invalidateThumbnails >= 0 && invalidateThumbnails < cleanupSlide);
  assert.ok(cleanupSlide >= 0 && cleanupSlide < dropBytes);
  assert.match(source, /pptxThumbnailHandleOwners\.get\(index\) !== button/);
  assert.match(source, /renderToken !== pptxThumbnailRenderToken/);
  assert.match(source, /pptxPlayback.renderSlide\(slideIndex, clickCount\)/);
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
  assert.match(source, /presentationSlideIndex = presentationViewer\.step\(forward\)/);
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
