import {
  SCRIPTURE_BODY_FONT_SIZE, SCRIPTURE_FONT_FAMILY, SCRIPTURE_FONT_WEIGHT, SCRIPTURE_LINE_HEIGHT,
  SCRIPTURE_LOOK_LOWER_THIRD, SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
  SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE, SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
  SCRIPTURE_MIN_BODY_FONT_SIZE, applyScriptureRenderToPreview, clampLowerThirdSegmentIndex,
  enrichLowerThirdPresentationMessage, normalizeScriptureFontSize, normalizeScriptureMinFontSize,
  selectedBiblePreviewOutputSize,
} from "../shared/app-bible-scripture-render.mjs";
import { appCssUrl } from "../shared/app-local-url.mjs";
import {
  escapeHtml, mediaAssetUrl as pathToUrlSafe, pathToMediaUrl, queueBasename,
} from "../shared/app-media-utils.mjs";
import { getElementContentSize } from "../shared/app-pptx-utils.mjs";
import {
  DEFAULT_CANVAS, DEFAULT_DECK_THEME, DEFAULT_TEXT_FRAME, SONG_DECK_DOCUMENT_TYPE, blocksToText,
  clearTextObjectInlineStyles, createBlankDeck, createBlankPage, createImageObject, createShapeObject,
  createTextObject, deckDefaultRender, deckQueuePath, deckToTransientSong, findPage,
  isSlideDeckDocument, normalizeSlideDeck, orderedDeckPages, pageRenderOverrides, parseDeckQueuePath,
  reorderDeckPage, songAstToDeck, textToSegmentsBlocks,
} from "../shared/app-slide-utils.mjs";
import {
  DEFAULT_SONG_RENDER, arrangementSequenceEntries, enabledSongSections, mergeSongRenderState,
  normalizeToSongAST, parseSongQueuePath, queueEntryFromSong, reconcileSongPlayOrder,
  resolvedSongPresentation, songBlockText, songDefaultRenderFromRender, songQueuePath,
  songRenderFromItem, songRenderStateFromDefaultRender, songSectionBlockTexts, songSectionLyricsText,
} from "../shared/app-song-utils.mjs";
import { invalidateQueueUndoToastAfterMutation, showGnomeToast } from "../shared/app-toasts.mjs";
import {
  createAsyncActionCoalescer, createLatestRequestGate,
} from "../shared/async-operation-ownership.mjs";
import { requestAudienceOutputDevice } from "../shared/audience-output-device.mjs";
import { activateAudienceSlipstream } from "../shared/audience-playback-activation.mjs";
import {
  applyLowerThirdPreviewScale, installLowerThirdPreviewScaleObserver, renderLowerThirdPreview,
  renderOperatorPreviewState, resolvedPreviewMessagesMatch,
} from "../shared/lower-third-preview.mjs";
import { fitTextElementToBox } from "../shared/native-slide-renderer.mjs";
import { applyOperatorSelectionContrast } from "../shared/operator-selection-contrast.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { SCHEDULE_NOTE_FIELDS } from "../shared/schedule-item-notes.mjs";
import {
  alignObjectFrames, clampFrame, computeResizeFrame, computeSnapGuides, distributeObjectFrames,
  nudgeFrame, smartNextTextBoxFrame,
} from "../shared/slide-editor-geometry.mjs";
import { waitForTextFonts } from "../shared/text-measure.mjs";
import {
  itemThemeForRole, normalizeItemTheme, setItemThemeRole,
} from "../shared/theme-item-overrides.mjs";
import { resolveThemeForTarget } from "../shared/theme-resolver.mjs";
import { runPresentationUpdate, notifyPresentationChanged } from "./app-presentation-events.mjs";
import { syncStreamRendererPreviewCapture } from "./app-confidence-monitor.mjs";
import { openMediaLibraryPicker } from "./app-media-library-workspace.mjs";
import {
  appliedPresentationTheme, normalizeItemSlideTransitionOverride, readSlideTransitionControls,
  resolvedThemeForItem, slideTransitionPayloadForQueueItem, syncSlideTransitionControls,
} from "./app-presentation-theme.mjs";
import { isCurrentPreviewLoad } from "./app-preview-playback.mjs";
import { currentLiveQueueItem, isQueueItemDeck, isQueueItemSong } from "./app-queue-items.mjs";
import {
  getPathForFile, invoke, showRendererAlert, showRendererConfirm, showRendererPrompt,
  slidesAPI, songsAPI,
} from "./app-renderer-bridge.mjs";
import { songDragSongId, setChromeState } from "./app-chrome-state.mjs";
import {
  activeLowerThirdContentType, bibleLowerThirdOutputActive, lastAudienceSongTextMessage,
  lastLowerThirdBibleTextMessage, lowerThirdOutputUpdateToken, lowerThirdPreferenceChromaKeyColor,
  nextLowerThirdOutputUpdateToken, setOutputState, songShowNowModeActive,
} from "./app-output-state.mjs";
import { activeMediaWindowContentType, isActiveMediaWindow, setPlaybackState } from "./app-playback-state.mjs";
import { currentQueueIndex, mediaQueue, setScheduleState } from "./app-schedule-state.mjs";
import { createSlideContextMenu } from "./slide-editor-context-menu.mjs";
import {
  readSongEditorColorInput, syncSongEditorColorInput, syncSongEditorFontInput,
} from "./song-editor-style-controls.mjs";
import { createSongLyricsEditor } from "./song-lyrics-editor.mjs";
import { createSongSlidesOverviewController } from "./song-slides-overview.mjs";
import {
  captureQueueInsertionPointAfterSelection, clearSongDragVisualState,
  insertQueueEntriesAfterSelection, renderQueue,
} from "./app-schedule-view.mjs";
import { updateDynUI } from "./app-operator-refresh.mjs";
import { isSlidesWorkspaceVisible, isSongsWorkspaceVisible, showSlidesWorkspace, showSongsWorkspace } from "./app-workspace-visibility.mjs";
import { liveThemeFields } from "./app-live-outputs-helpers.mjs";
import { bibleDesignerState } from "./app-bible-state.mjs";
import { createMediaWindow, saveMediaFile } from "./app-media-runtime.mjs";
import {
  clearTextFromPresentationMessage, discardUnclaimedLowerThirdWindow, hasAudienceOutputSelected,
  hasLiveAudienceTextPresentation, hasLowerThirdOutputSelected, isBibleLowerThirdFeatureEnabled,
  selectedDisplayValueFromSelect, setBibleLowerThirdLiveCueKey, themeLowerThirdMessageIfApplied,
} from "./app-output-queries.mjs";
import { markSongAudiencePreviewSelection, normalizedCueMatchText } from "./app-preview-selection.mjs";
import { queueItemCueStartTime, queueItemStageLabel, queueItemSupportsCueStartTime } from "./app-queue-queries.mjs";

let audienceTextMessageForSend, sendAudienceTextMessage, sendBibleLowerThirdTextMessage;

export function configureSongSlidesWorkspace(actions) {
  ({
    audienceTextMessageForSend, sendAudienceTextMessage, sendBibleLowerThirdTextMessage,
  } = actions);
}

// Song lower-third cue state. Other modules reset or read it through the
// functions below instead of touching the fields.
const songLowerThirdState = {
  sourceKey: "",
  sectionId: "",
  sourceText: "",
  layoutKey: "",
  segments: [],
  index: 0,
  liveKey: "",
};

export function clearSongLowerThirdLiveKey() {
  songLowerThirdState.liveKey = "";
}

export function songLowerThirdCueIndex() {
  return songLowerThirdState.index;
}

export function songLowerThirdCueCount() {
  return songLowerThirdState.segments.length;
}

const SONG_DRAG_MIME = "application/x-ems-song-id";

function queueIndexForSongId(songId) {
  if (!songId) return -1;
  return mediaQueue.findIndex((item) => {
    if (!item || (item.type !== "song" && item.type !== "deck")) return false;
    return (
      item.source?.songId === songId ||
      item.deckSnapshot?.id === songId ||
      item.source?.deckId === songId ||
      parseSongQueuePath(item.path) === songId ||
      parseDeckQueuePath(item.path)?.deckId === songId
    );
  });
}

function queueIndexForCurrentWorkspaceSong() {
  if (currentWorkspaceSongDeck?.id) {
    const byDeck = mediaQueue.findIndex((item) =>
      queueItemMatchesDeck(item, currentWorkspaceSongDeck),
    );
    if (byDeck >= 0) return byDeck;
  }
  if (currentWorkspaceSong?.id) {
    return queueIndexForSongId(currentWorkspaceSong.id);
  }
  return -1;
}

function queueIndexForCurrentDeck() {
  if (!currentDeck?.id) return -1;
  return mediaQueue.findIndex((item) => queueItemMatchesDeck(item, currentDeck));
}

let songLyricsEditor = null;
let songLyricsEditorOriginal = null;
let songLyricsEditorQueueItem = null;
let currentWorkspaceSong = null;
let currentWorkspaceSongDeck = null;
let currentEditingSongId = null;
let currentSongRenderState = { ...DEFAULT_SONG_RENDER };
let currentSongSectionId = null;
let currentSongSequenceEntryId = null;
let currentSongSlideId = null;
let currentSongQueueItem = null;
let currentSongThemeEditingContext = null;
let currentSongFolderFilter = "__all__";
let songFoldersCache = [];
const loadedSongBrowserLists = new WeakSet();
const loadedSongFolderLists = new WeakSet();
let songsBrowserLoadPromise = null;
let songLibraryRefineTimer = null;
let selectedSongIds = new Set();
let songsBulkDeleteArmed = false;
let songSelectionRevision = 0;
let songsBulkOperationInFlight = false;
let songPreviewRenderToken = 0;
let songPreviewRerenderRaf = 0;
let songLibraryClickTimer = null;
let songLibraryInteraction = 0;

const songWorkspaceLoadGate = createLatestRequestGate();
const songLibraryIntentGate = createLatestRequestGate();
const songLibraryQueryGate = createLatestRequestGate();
const songBrowserLoadGate = createLatestRequestGate();
const songFolderQueryGate = createLatestRequestGate();
const songFolderMutationGate = createLatestRequestGate();
const songEditorOpenGate = createLatestRequestGate();
const songEditorSaveGate = createLatestRequestGate();
const deckLibraryActivationGate = createLatestRequestGate();
const deckLibraryQueryGate = createLatestRequestGate();
const deckFolderQueryGate = createLatestRequestGate();
const deckMutationGate = createLatestRequestGate();
const scheduleInsertionCoalescer = createAsyncActionCoalescer();
let songEditorRevision = 0;
let songOutputRevision = 0;
let songEditorLibrarySaveInFlight = false;
let songEditorInitialFolderId = null;

function markSongEditorChanged() {
  if (songLyricsEditor) songLyricsEditor.dirty = true;
  songEditorRevision += 1;
  songEditorSaveGate.invalidate();
}

const SONG_PREVIEW_OUTPUT_WIDTH = 1920;
const SONG_PREVIEW_OUTPUT_HEIGHT = 1080;
const SONG_FOLDER_ALL = "__all__";
const SONG_FOLDER_UNFILED = "__unfiled__";

function asSongArray(value) {
  return Array.isArray(value) ? value : [];
}

function formatSongListLabel(song) {
  const authorSuffix = song.author ? ` (${song.author})` : "";
  return `${song.title || "Untitled Song"}${authorSuffix}`;
}

function formatSongListNumber(song) {
  return Number.isFinite(song.songNumber) && song.songNumber > 0 ? `#${song.songNumber}` : "";
}

function songFontFamilyCSS(fontFamily = DEFAULT_SONG_RENDER.fontFamily) {
  const family = String(fontFamily || DEFAULT_SONG_RENDER.fontFamily).trim();
  if (!family) return `${DEFAULT_SONG_RENDER.fontFamily}, sans-serif`;
  return family.includes(",") ? family : `${family}, sans-serif`;
}

function songDeckDocumentFromSongDocument(document, render = currentSongRenderState) {
  if (!document) return null;
  const deck = isSlideDeckDocument(document)
    ? normalizeSlideDeck({
        ...document,
        documentType: document.documentType || SONG_DECK_DOCUMENT_TYPE,
        type: SONG_DECK_DOCUMENT_TYPE,
      })
    : songAstToDeck(normalizeToSongAST(document), { documentType: SONG_DECK_DOCUMENT_TYPE });
  if (!deck) return null;
  deck.documentType = SONG_DECK_DOCUMENT_TYPE;
  deck.type = SONG_DECK_DOCUMENT_TYPE;
  if (render && typeof render === "object") {
    deck.theme = {
      ...(deck.theme || DEFAULT_DECK_THEME),
      ...(render.fontFamily ? { fontFamily: render.fontFamily } : {}),
      ...(Number.isFinite(Number(render.fontSize)) ? { fontSize: Number(render.fontSize) } : {}),
      ...(Number.isFinite(Number(render.minFontSize)) ? { minFontSize: Number(render.minFontSize) } : {}),
      ...(render.autosizeMode ? { autosizeMode: render.autosizeMode } : {}),
      ...(render.color ? { textColor: render.color } : {}),
      ...(render.backgroundColor ? { backgroundColor: render.backgroundColor } : {}),
      ...(typeof render.backgroundPath === "string" ? { backgroundPath: render.backgroundPath } : {}),
    };
    for (const key of ["fontFamilyOverride", "fontSizeOverride", "colorOverride",
      "backgroundColorOverride", "backgroundPathOverride"]) {
      if (typeof render[key] === "boolean") deck.theme[key] = render[key];
    }
  }
  return normalizeSlideDeck(deck);
}

function songDeckWithResolvedTheme(deck, resolvedTheme) {
  if (!deck || !resolvedTheme) return deck;
  const typography = resolvedTheme.typography || {};
  const background = resolvedTheme.canvas?.background || {};
  const textFrame = resolvedTheme.textFrame || DEFAULT_TEXT_FRAME;
  const backdrop = resolvedTheme.backdrop || {};
  const themed = structuredClone(deck);
  themed.theme = {
    ...(themed.theme || DEFAULT_DECK_THEME),
    fontFamily: typography.fontFamily || DEFAULT_DECK_THEME.fontFamily,
    fontSize: Number(typography.fontSize) || DEFAULT_DECK_THEME.fontSize,
    minFontSize: Number(typography.minFontSize) || DEFAULT_DECK_THEME.minFontSize,
    autosizeMode: typography.autosizeMode || "fit",
    textColor: typography.color || typography.fontColor || DEFAULT_DECK_THEME.textColor,
    backgroundColor: background.color || DEFAULT_DECK_THEME.backgroundColor,
    align: typography.align || "center",
    verticalAlign: typography.verticalAlign || "center",
    fontWeight: typography.fontWeight || 700,
    fontStyle: typography.fontStyle || "normal",
    lineHeight: Number(typography.lineHeight) || 1.18,
    textFrame: { ...textFrame },
    backdrop: structuredClone(backdrop),
  };
  for (const page of themed.pages || []) {
    page.backgroundOverride = false;
    page.background = background.type === "image" || background.type === "video"
      ? { type: background.type, color: background.color || "#000000", path: background.assetUrl || background.url || background.path || "", ...(background.assetId ? { assetId: background.assetId } : {}) }
      : { type: "color", color: background.color || DEFAULT_DECK_THEME.backgroundColor };
    for (const object of page.objects || []) {
      if (object.kind !== "text") continue;
      clearTextObjectInlineStyles(object);
      object.frame = { ...textFrame };
      object.autofit = typography.autosizeMode || "fit";
      object.style = {
        ...(object.style || {}),
        fontFamily: themed.theme.fontFamily,
        fontSize: themed.theme.fontSize,
        minFontSize: themed.theme.minFontSize,
        color: themed.theme.textColor,
        align: themed.theme.align,
        verticalAlign: themed.theme.verticalAlign,
        fontWeight: themed.theme.fontWeight,
        fontStyle: themed.theme.fontStyle,
        lineHeight: themed.theme.lineHeight,
      };
      object.background = backdrop.enabled
        ? { type: "color", color: backdrop.background?.color || "#101010" }
        : null;
    }
  }
  return normalizeSlideDeck(themed);
}

function itemThemeProfileFromSongDeck(deck, baseProfile = {}) {
  const theme = deck?.theme || {};
  const firstText = deck?.pages?.flatMap(page => page.objects || []).find(object => object.kind === "text");
  const style = firstText?.style || {};
  const frame = firstText?.frame || theme.textFrame || DEFAULT_TEXT_FRAME;
  const pageBackground = deck?.pages?.[0]?.background || {};
  return {
    ...structuredClone(baseProfile || {}),
    typography: {
      ...(baseProfile.typography || {}),
      fontFamily: theme.fontFamily,
      fontSize: Number(theme.fontSize),
      minFontSize: Number(theme.minFontSize),
      autosizeMode: theme.autosizeMode || firstText?.autofit || "fit",
      color: theme.textColor,
      align: style.align || theme.align || "center",
      verticalAlign: style.verticalAlign || theme.verticalAlign || "center",
      fontWeight: style.fontWeight || theme.fontWeight || 700,
      fontStyle: style.fontStyle || theme.fontStyle || "normal",
      lineHeight: Number(style.lineHeight || theme.lineHeight) || 1.18,
    },
    canvas: {
      ...(baseProfile.canvas || {}),
      background: { ...(baseProfile.canvas?.background || {}), ...pageBackground },
    },
    textFrame: { ...frame },
    backdrop: structuredClone(theme.backdrop || baseProfile.backdrop || {}),
  };
}

function transientSongFromSongDocument(document) {
  if (!document) return null;
  if (isSlideDeckDocument(document)) {
    return deckToTransientSong(document);
  }
  return normalizeToSongAST(document);
}

function songRenderStateFromSongDocument(document) {
  if (isSlideDeckDocument(document)) {
    return mergeSongRenderState(DEFAULT_SONG_RENDER, deckDefaultRender(document));
  }
  return document?.defaultRender
    ? songRenderStateFromDefaultRender(document.defaultRender)
    : mergeSongRenderState();
}

function buildSongQueueEntryFromDeck({
  deck,
  render = currentSongRenderState,
  currentSectionId = currentSongSectionId,
  sourceKind = "library",
} = {}) {
  const canonicalDeck = songDeckDocumentFromSongDocument(deck, render);
  if (!canonicalDeck) return null;
  const transientSong = deckToTransientSong(canonicalDeck);
  if (!transientSong) return null;
  const pageId = currentSectionId || canonicalDeck.pages?.[0]?.id || transientSong.sections?.[0]?.id || null;
  const page = findPage(canonicalDeck, pageId);
  const pageRender = {
    ...deckDefaultRender(canonicalDeck),
    ...definedSongQueueRenderValues(render),
    // A page is the most specific visual scope. Theme/song defaults must not
    // replace a color, media background, text frame, or transition explicitly
    // edited on this slide.
    ...pageRenderOverrides(page, canonicalDeck),
  };
  const entry = queueEntryFromSong({
    song: transientSong,
    render: pageRender,
    currentSectionId: pageId,
  });
  entry.type = "song";
  entry.path = songQueuePath(canonicalDeck.id);
  entry.name = canonicalDeck.title || "Song";
  entry.source = {
    kind: sourceKind,
    songId: canonicalDeck.id,
    pageId,
  };
  entry.deckSnapshot = canonicalDeck;
  const transitionOverride = normalizeItemSlideTransitionOverride(page?.transition || render?.transition);
  if (transitionOverride) entry.transition = transitionOverride;
  return entry;
}

function definedSongQueueRenderValues(render = {}) {
  if (!render || typeof render !== "object") return {};
  const keys = [
    "backgroundColor",
    "backgroundColorOverride",
    "backgroundPath",
    "backgroundPathOverride",
    "color",
    "colorOverride",
    "fontFamily",
    "fontFamilyOverride",
    "fontSize",
    "fontSizeOverride",
    "autosizeMode",
    "minFontSize",
    "copyrightPlacement",
    "textBoxPosition",
    "textBoxPositionOverride",
    "copyright",
    "ccliNumber",
    "oneLicense",
    "transition",
  ];
  const values = {};
  for (const key of keys) {
    if (render[key] !== undefined) values[key] = render[key];
  }
  return values;
}

function songSectionsFromParsedSections(sections) {
  return normalizeToSongAST({
    id: "editor_song",
    title: "Editor Song",
    metadata: {},
    sections: Array.isArray(sections) ? sections : [],
  })?.sections || [];
}

function songEditorTextFromSections(sections) {
  const parts = [];
  for (const section of Array.isArray(sections) ? sections : []) {
    const label = (section.label || "").trim();
    parts.push(label ? `[${label}]` : "");
    for (const text of songSectionBlockTexts(section)) {
      parts.push(text.trim() === "" ? "" : text);
    }
    parts.push("");
  }
  return parts.join("\n").trim();
}

function clearSongPreviewContent(preview) {
  // Keep the slide-wide video connected so changing lyrics does not restart it.
  for (const child of Array.from(preview.children)) {
    if (child.classList.contains("song-preview-background-video")) continue;
    for (const video of child.querySelectorAll("video")) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    child.remove();
  }
}

function syncSongPreviewBackground(preview, message = {}) {
  const backgroundVideo = message.backgroundVideo ||
    (/\.(mp4|m4v|mov|mkv|webm)$/i.test(message.backgroundPath || "")
      ? pathToUrlSafe(message.backgroundPath) : "");
  const backgroundImage = backgroundVideo ? "" : message.backgroundImage ||
    (message.backgroundPath ? pathToUrlSafe(message.backgroundPath) : "");
  preview.style.backgroundColor = message.backgroundColor || "#000000";
  preview.style.backgroundImage = backgroundImage ? appCssUrl(backgroundImage) : "";
  let video = preview.querySelector(".song-preview-background-video");
  if (video && video.getAttribute("src") !== backgroundVideo) {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    video = null;
  }
  if (!backgroundVideo || video) return;
  video = document.createElement("video");
  video.className = "song-preview-background-video";
  video.autoplay = true;
  video.loop = true;
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.preload = "auto";
  // Isolate the negative video layer beneath text and operator-selection cues.
  preview.style.isolation = "isolate";
  Object.assign(video.style, {
    position: "absolute", inset: "0", width: "100%", height: "100%",
    objectFit: "cover", pointerEvents: "none", zIndex: "-1",
  });
  video.src = backgroundVideo;
  preview.appendChild(video);
  void video.play().catch(() => {});
}

function renderSongBlocksIntoPreview(preview, blocks, color = "#ffffff", textBoxPosition = null) {
  clearSongPreviewContent(preview);
  const container = document.createElement("div");
  container.className = "song-preview-text-box";
  if (textBoxPosition) {
    container.style.position = "absolute";
    container.style.left = textBoxPosition.left || "10%";
    container.style.top = textBoxPosition.top || "10%";
    container.style.width = textBoxPosition.width || "80%";
    container.style.height = textBoxPosition.height || "80%";
  }
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.alignItems = "center";
  container.style.justifyContent = "center";
  container.style.pointerEvents = "none";

  const astBlocks = Array.isArray(blocks) ? blocks : [];
  for (const block of astBlocks) {
    const lineEl = document.createElement("div");
    if (typeof block?.id === "string" && block.id) {
      lineEl.dataset.songBlockId = block.id;
    }
    const text = block?.type === "lyricLine"
      ? block.primary?.segments?.map((segment) => segment?.text || "").join("") || ""
      : "";
    lineEl.className = text.trim() === ""
      ? "song-preview-block song-preview-block--spacer"
      : "song-preview-block";
    lineEl.style.color = color;
    if (text.trim() === "") {
      lineEl.innerHTML = "&nbsp;";
    } else {
      const segments = Array.isArray(block.primary?.segments) ? block.primary.segments : [];
      for (const segment of segments) {
        const span = document.createElement("span");
        span.textContent = segment?.text || "";
        applySongSegmentStyleToElement(span, segment?.style);
        lineEl.appendChild(span);
      }
    }
    container.appendChild(lineEl);
  }
  preview.appendChild(container);
}

function renderSlideObjectsIntoPreview(preview, objects, message = {}) {
  clearSongPreviewContent(preview);
  const previewScale = Math.max(preview.clientWidth || 1920, 1) / 1920;
  const orderedObjects = (Array.isArray(objects) ? objects : [])
    .map((object, index) => ({ object, index }))
    .sort((a, b) => {
      const az = Number.isFinite(a.object?.zIndex) ? a.object.zIndex : 0;
      const bz = Number.isFinite(b.object?.zIndex) ? b.object.zIndex : 0;
      return az === bz ? a.index - b.index : az - bz;
    })
    .map(({ object }) => object);
  for (const object of orderedObjects) {
    if (!object || object.hidden === true) continue;
    const kind = object?.kind === "image" || object?.kind === "shape" ? object.kind : "text";
    const position = object?.textBoxPosition || {};
    const box = document.createElement("div");
    box.className = `song-preview-slide-object song-preview-slide-object--${kind}`;
    if (kind === "text") box.classList.add("song-preview-text-box");
    box.style.position = "absolute";
    box.style.left = position.left || "10%";
    box.style.top = position.top || "10%";
    box.style.width = position.width || "80%";
    box.style.height = position.height || "80%";
    box.style.overflow = "hidden";
    box.style.pointerEvents = "none";
    box.style.zIndex = String(Number.isFinite(object.zIndex) ? object.zIndex : 0);
    box.style.opacity = String(clampSlideOpacity(object.opacity, 1));
    const rotation = Number(object.rotation);
    if (Number.isFinite(rotation) && rotation !== 0) {
      box.style.transform = `rotate(${rotation}deg)`;
    }

    if (kind === "image") {
      const image = object.image && typeof object.image === "object" ? object.image : {};
      const imageRadius = Number(image.radius);
      if (Number.isFinite(imageRadius) && imageRadius > 0) {
        box.style.borderRadius = `${imageRadius * previewScale}px`;
      }
      const src = image.imageUrl || image.url || (image.path ? pathToUrlSafe(image.path) : "");
      if (src) {
        const img = document.createElement("img");
        img.className = "song-preview-slide-object__image";
        img.src = src;
        img.alt = "";
        img.draggable = false;
        img.style.width = "100%";
        img.style.height = "100%";
        img.style.display = "block";
        img.style.objectFit = image.fit === "cover" || image.fit === "fill" ? image.fit : "contain";
        if (Number.isFinite(imageRadius) && imageRadius > 0) {
          img.style.borderRadius = `${imageRadius * previewScale}px`;
        }
        box.appendChild(img);
      }
      preview.appendChild(box);
      continue;
    }

    if (kind === "shape") {
      const shape = object.shape && typeof object.shape === "object" ? object.shape : {};
      const shapeEl = document.createElement("div");
      shapeEl.className = "song-preview-slide-object__shape";
      shapeEl.style.position = "absolute";
      shapeEl.style.inset = "0";
      if (shape.type === "ellipse") {
        shapeEl.style.borderRadius = "999px";
      } else if (Number.isFinite(shape.radius) && shape.radius > 0) {
        shapeEl.style.borderRadius = `${shape.radius * previewScale}px`;
      }
      shapeEl.style.backgroundColor = shape.type === "line" ? "transparent" : (shape.fill || "#ffffff");
      if (shape.stroke || Number.isFinite(shape.strokeWidth)) {
        const strokeWidth = Number.isFinite(shape.strokeWidth) ? shape.strokeWidth : 1;
        shapeEl.style.border = `${strokeWidth * previewScale}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
      }
      if (shape.type === "line") {
        const strokeWidth = Number.isFinite(shape.strokeWidth) && shape.strokeWidth > 0 ? shape.strokeWidth : 4;
        shapeEl.style.inset = "50% 0 auto 0";
        shapeEl.style.height = "0";
        shapeEl.style.border = "none";
        shapeEl.style.borderTop = `${strokeWidth * previewScale}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
      }
      box.appendChild(shapeEl);
      preview.appendChild(box);
      continue;
    }

    const alignValue = ["left", "center", "right", "justify"].includes(object.align) ? object.align : "center";
    box.style.display = "flex";
    box.style.flexDirection = "column";
    box.style.boxSizing = "border-box";
    box.style.justifyContent =
      object.verticalAlign === "top"
        ? "flex-start"
        : object.verticalAlign === "bottom"
          ? "flex-end"
          : "center";
    box.style.alignItems =
      alignValue === "left" ? "flex-start" : alignValue === "right" ? "flex-end" : alignValue === "justify" ? "stretch" : "center";
    box.style.textAlign = alignValue;
    const padding = Number(object.padding);
    if (Number.isFinite(padding) && padding > 0) {
      box.style.padding = `${padding * previewScale}px`;
    }
    const borderRadius = Number(object.borderRadius);
    if (Number.isFinite(borderRadius) && borderRadius > 0) {
      box.style.borderRadius = `${borderRadius * previewScale}px`;
    }
    const borderWidth = Number(object.borderWidth);
    if (Number.isFinite(borderWidth) && borderWidth > 0 && object.borderColor) {
      box.style.border = `${borderWidth * previewScale}px solid ${object.borderColor}`;
    }
    box.style.color = object.color || message.color || "#ffffff";
    box.style.fontFamily = songFontFamilyCSS(object.fontFamily || message.fontFamily);
    box.style.fontWeight = object.fontWeight || message.fontWeight || "";
    box.style.fontStyle = object.fontStyle || "";
    box.style.textDecoration = object.textDecoration || "";
    const objectFontSize = Math.max(
      12,
      (Number(object.fontSize) || Number(message.fontSize) || DEFAULT_SONG_RENDER.fontSize) * previewScale,
    );
    box.style.fontSize = `${objectFontSize}px`;
    box.style.lineHeight = object.lineHeight || message.lineHeight || SCRIPTURE_LINE_HEIGHT;
    const letterSpacing = Number(object.letterSpacing);
    if (Number.isFinite(letterSpacing) && letterSpacing !== 0) {
      box.style.letterSpacing = `${letterSpacing}em`;
    }
    if (["uppercase", "lowercase", "capitalize"].includes(object.textTransform)) {
      box.style.textTransform = object.textTransform;
    }
    if (object.textShadow === false) {
      box.style.textShadow = "none";
    }

    const bg = object.background && typeof object.background === "object" ? object.background : null;
    if (bg?.type === "color") {
      box.style.backgroundColor = bg.color || "transparent";
    } else if (bg?.backgroundVideo || (bg?.path && bg.type === "video")) {
      const videoEl = document.createElement("video");
      videoEl.src = bg.backgroundVideo || pathToUrlSafe(bg.path);
      videoEl.autoplay = true;
      videoEl.loop = true;
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.style.position = "absolute";
      videoEl.style.inset = "0";
      videoEl.style.width = "100%";
      videoEl.style.height = "100%";
      videoEl.style.objectFit = "cover";
      videoEl.style.zIndex = "0";
      box.appendChild(videoEl);
      void videoEl.play().catch(() => {});
    } else if (bg?.backgroundImage || bg?.path) {
      box.style.backgroundImage = appCssUrl(bg.backgroundImage || pathToUrlSafe(bg.path));
      box.style.backgroundSize = "cover";
      box.style.backgroundPosition = "center";
    }

    const content = document.createElement("div");
    content.style.position = "relative";
    content.style.zIndex = "1";
    content.style.width = "100%";
    for (const block of Array.isArray(object.blocks) ? object.blocks : []) {
      const lineEl = document.createElement("div");
      lineEl.className = "song-preview-block";
      if (typeof block?.id === "string" && block.id) {
        lineEl.dataset.songBlockId = block.id;
      }
      const segments = block?.type === "lyricLine" && Array.isArray(block.primary?.segments)
        ? block.primary.segments
        : [];
      if (!segments.length || segments.every((segment) => !segment?.text?.trim())) {
        lineEl.classList.add("song-preview-block--spacer");
        lineEl.textContent = "\u00a0";
      } else {
        for (const segment of segments) {
          const span = document.createElement("span");
          span.textContent = segment?.text || "";
          applySongSegmentStyleToElement(span, segment?.style);
          lineEl.appendChild(span);
        }
      }
      content.appendChild(lineEl);
    }
    box.appendChild(content);
    preview.appendChild(box);
    fitTextElementToBox(box, content, {
      baseSize: objectFontSize,
      minSize: Math.max(
        8,
        (Number(object.minFontSize) || Number(message.minFontSize) || DEFAULT_SONG_RENDER.minFontSize) * previewScale,
      ),
      mode: object.autofit || message.autosizeMode || "fit",
    });
  }
}

function renderSongCopyrightIntoPreview(preview, copyrightText) {
  if (!preview) return;
  const text = String(copyrightText || "").trim();
  let copyright = preview.querySelector(".song-copyright-overlay");
  if (!text) {
    copyright?.remove();
    return;
  }
  if (!copyright) {
    copyright = document.createElement("div");
    copyright.className = "song-copyright-overlay";
  }
  copyright.textContent = text;
  preview.appendChild(copyright);
}

function renderResolvedSongMessageIntoPreview(preview, message = {}, { fontSize } = {}) {
  if (!preview) return;
  const outputFontSize = Number(message.fontSize) || DEFAULT_SONG_RENDER.fontSize;
  const renderedFontSize = Number(fontSize) || outputFontSize;
  syncSongPreviewBackground(preview, message);
  preview.style.setProperty("--base-font-size", outputFontSize);
  preview.style.setProperty("--song-preview-font-size", `${renderedFontSize}px`);
  preview.style.setProperty(
    "--font-family",
    songFontFamilyCSS(message.fontFamily || DEFAULT_SONG_RENDER.fontFamily),
  );
  preview.style.setProperty("--song-preview-font-weight", String(message.fontWeight || 700));
  preview.style.setProperty("--song-preview-font-style", message.fontStyle || "normal");
  preview.style.setProperty("--song-preview-line-height", String(message.lineHeight || 1.35));

  const slideObjects = Array.isArray(message.slideObjects) && message.slideObjects.length > 0
    ? message.slideObjects
    : Array.isArray(message.slideTextObjects)
      ? message.slideTextObjects
      : [];
  if (slideObjects.length > 0) {
    renderSlideObjectsIntoPreview(preview, slideObjects, message);
  } else {
    renderSongBlocksIntoPreview(
      preview,
      message.blocks,
      message.color || "#ffffff",
      message.textBoxPosition || null,
    );
  }

  if (message.referenceText) {
    const reference = document.createElement("div");
    reference.className = "song-preview-reference";
    reference.style.color = message.referenceColor || message.color || "#ffffff";
    reference.textContent = message.referenceText;
    preview.appendChild(reference);
  }
  if (message.attributionText) {
    const attribution = document.createElement("div");
    attribution.className = "song-preview-attribution";
    attribution.textContent = message.attributionText;
    preview.appendChild(attribution);
  }
  renderSongCopyrightIntoPreview(preview, message.copyrightText);
}

function textStyleFromSegment(segment) {
  const style = segment?.style && typeof segment.style === "object" ? segment.style : {};
  const normalized = {};
  if (typeof style.color === "string" && style.color.trim()) normalized.color = style.color.trim();
  if (typeof style.fontFamily === "string" && style.fontFamily.trim()) normalized.fontFamily = style.fontFamily.trim();
  if (Number.isFinite(Number(style.fontSize)) && Number(style.fontSize) > 0) {
    normalized.fontSize = Number(style.fontSize);
  }
  if (typeof style.backgroundColor === "string" && style.backgroundColor.trim()) {
    normalized.backgroundColor = style.backgroundColor.trim();
  }
  if (typeof style.fontWeight === "string" && style.fontWeight.trim()) {
    normalized.fontWeight = style.fontWeight.trim();
  } else if (Number.isFinite(Number(style.fontWeight))) {
    normalized.fontWeight = String(Number(style.fontWeight));
  }
  if (typeof style.fontStyle === "string" && style.fontStyle.trim()) {
    normalized.fontStyle = style.fontStyle.trim();
  }
  if (typeof style.textDecoration === "string" && style.textDecoration.trim()) {
    normalized.textDecoration = style.textDecoration.trim();
  }
  return normalized;
}

function mergeSongSegmentStyle(baseStyle = {}, overrideStyle = {}) {
  const merged = { ...textStyleFromSegment({ style: baseStyle }) };
  const override = textStyleFromSegment({ style: overrideStyle });
  for (const [key, value] of Object.entries(override)) {
    if (value == null || value === "") {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function sameSongSegmentStyle(a = {}, b = {}) {
  const left = textStyleFromSegment({ style: a });
  const right = textStyleFromSegment({ style: b });
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if ((left[key] || "") !== (right[key] || "")) return false;
  }
  return true;
}

function applySongSegmentStyleToElement(el, style = {}) {
  if (!el) return;
  // EasyWorship run metrics stay on the segment. The editor shows the EMS
  // theme until that formatting is mapped on purpose. Operator styles do not
  // carry fontSizePt, so they still paint.
  if (style && typeof style === "object" && Object.prototype.hasOwnProperty.call(style, "fontSizePt")) return;
  const normalized = textStyleFromSegment({ style });
  if (normalized.color) el.style.color = normalized.color;
  if (normalized.fontFamily) el.style.fontFamily = songFontFamilyCSS(normalized.fontFamily);
  if (normalized.fontSize) el.style.fontSize = `${normalized.fontSize}px`;
  if (normalized.backgroundColor) el.style.backgroundColor = normalized.backgroundColor;
  if (normalized.fontWeight) el.style.fontWeight = normalized.fontWeight;
  if (normalized.fontStyle) el.style.fontStyle = normalized.fontStyle;
  if (normalized.textDecoration) el.style.textDecoration = normalized.textDecoration;
}

function normalizeSongSegments(segments = []) {
  const merged = [];
  for (const segment of Array.isArray(segments) ? segments : []) {
    const text = typeof segment?.text === "string" ? segment.text : "";
    if (!text) continue;
    const style = textStyleFromSegment(segment);
    const normalized = {
      type: segment?.type || "text",
      text,
      ...(Object.keys(style).length > 0 ? { style } : {}),
    };
    const previous = merged[merged.length - 1];
    if (previous && previous.type === normalized.type && sameSongSegmentStyle(previous.style, normalized.style)) {
      previous.text += normalized.text;
    } else {
      merged.push(normalized);
    }
  }
  return merged;
}

function applySongStyleToBlockRange(block, start, end, style) {
  if (!block || block.type !== "lyricLine" || !Array.isArray(block.primary?.segments)) return block;
  if (end <= start) return block;

  const nextSegments = [];
  let offset = 0;
  for (const segment of block.primary.segments) {
    const text = typeof segment?.text === "string" ? segment.text : "";
    const segmentStart = offset;
    const segmentEnd = segmentStart + text.length;
    offset = segmentEnd;

    if (!text || end <= segmentStart || start >= segmentEnd) {
      nextSegments.push(segment);
      continue;
    }

    const localStart = Math.max(0, start - segmentStart);
    const localEnd = Math.min(text.length, end - segmentStart);
    if (localStart > 0) {
      nextSegments.push({ ...segment, text: text.slice(0, localStart) });
    }
    const styledText = text.slice(localStart, localEnd);
    if (styledText) {
      const nextStyle = mergeSongSegmentStyle(segment.style, style);
      nextSegments.push({
        ...segment,
        text: styledText,
        ...(Object.keys(nextStyle).length > 0 ? { style: nextStyle } : {}),
      });
    }
    if (localEnd < text.length) {
      nextSegments.push({ ...segment, text: text.slice(localEnd) });
    }
  }

  return {
    ...block,
    primary: {
      ...(block.primary || {}),
      segments: normalizeSongSegments(nextSegments),
    },
  };
}

function applySongStyleToWholeBlock(block, style) {
  const text = songBlockText(block);
  return applySongStyleToBlockRange(block, 0, text.length, style);
}

function applySongStyleToSectionRange(section, start, end, style) {
  if (!section || !Array.isArray(section.blocks)) return section;
  let offset = 0;
  return {
    ...section,
    blocks: section.blocks.map((block, blockIndex) => {
      const blockText = songBlockText(block);
      const blockStart = offset;
      const blockEnd = blockStart + blockText.length;
      offset = blockEnd + (blockIndex < section.blocks.length - 1 ? 1 : 0);
      if (end <= blockStart || start >= blockEnd) return block;
      return applySongStyleToBlockRange(
        block,
        Math.max(0, start - blockStart),
        Math.min(blockText.length, end - blockStart),
        style,
      );
    }),
  };
}

function applySongStyleToWholeSection(section, style) {
  if (!section || !Array.isArray(section.blocks)) return section;
  return {
    ...section,
    blocks: section.blocks.map((block) => applySongStyleToWholeBlock(block, style)),
  };
}

function currentSongEditorStyleScope() {
  const scope = document.getElementById("songEditorStyleScope")?.value;
  return scope === "selection" || scope === "page" || scope === "allSlides" ? scope : "allSlides";
}

function setSongEditorStyleScope(scope) {
  const select = document.getElementById("songEditorStyleScope");
  if (select && (scope === "selection" || scope === "page" || scope === "allSlides")) {
    select.value = scope;
  }
}

function selectedSongEditorTextRange(textarea) {
  const savedPos = saveSongEditorCursorPosition(textarea);
  if (!savedPos) return null;
  let { start, end } = savedPos;
  if (start !== end) return { start: Math.min(start, end), end: Math.max(start, end) };
  const value = textarea.innerText || textarea.textContent || "";
  if (!value) return null;
  if (start < value.length && value[start] !== "\n") return { start, end: start + 1 };
  if (start > 0 && value[start - 1] !== "\n") return { start: start - 1, end: start };
  return null;
}

function updateSongEditorSection(index, section) {
  if (index < 0 || index >= songEditorSections.length || !section) return;
  songEditorSections[index] = section;
  if (currentWorkspaceSong) {
    currentWorkspaceSong.sections = songEditorSections;
  }
}

function saveSongEditorCursorPosition(contentEditableEl) {
  const selection = window.getSelection();
  if (!selection.rangeCount || !contentEditableEl.contains(selection.anchorNode)) return null;

  const range = selection.getRangeAt(0);
  let start = 0, end = 0, currentOffset = 0;
  let foundStart = false, foundEnd = false;

  const walk = (node) => {
    if (foundEnd) return;
    if (node.nodeType === 3) {
      if (!foundStart && range.startContainer === node) { start = currentOffset + range.startOffset; foundStart = true; }
      if (!foundEnd && range.endContainer === node) { end = currentOffset + range.endOffset; foundEnd = true; }
      currentOffset += node.textContent.length;
    } else if (node.nodeType === 1) {
      for (let i = 0; i < node.childNodes.length; i++) {
        if (!foundStart && range.startContainer === node && range.startOffset === i) { start = currentOffset; foundStart = true; }
        if (!foundEnd && range.endContainer === node && range.endOffset === i) { end = currentOffset; foundEnd = true; }
        walk(node.childNodes[i]);
      }
      if (!foundStart && range.startContainer === node && range.startOffset === node.childNodes.length) { start = currentOffset; foundStart = true; }
      if (!foundEnd && range.endContainer === node && range.endOffset === node.childNodes.length) { end = currentOffset; foundEnd = true; }

      if ((node.tagName === "DIV" || node.tagName === "P") && node.nextSibling) {
        currentOffset += 1;
      }
    }
  };

  walk(contentEditableEl);
  if (!foundStart) start = currentOffset;
  if (!foundEnd) end = start;
  return { start, end };
}

function restoreSongEditorCursorPosition(contentEditableEl, savedPosition) {
  if (!savedPosition) return;
  const { start, end } = savedPosition;
  let currentOffset = 0;
  const range = document.createRange();
  range.setStart(contentEditableEl, 0);
  range.collapse(true);

  let foundStart = false, foundEnd = false;

  const walk = (node) => {
    if (foundEnd) return;
    if (node.nodeType === 3) {
      const len = node.textContent.length;
      if (!foundStart && start >= currentOffset && start <= currentOffset + len) {
        range.setStart(node, start - currentOffset);
        foundStart = true;
      }
      if (foundStart && !foundEnd && end >= currentOffset && end <= currentOffset + len) {
        range.setEnd(node, end - currentOffset);
        foundEnd = true;
      }
      currentOffset += len;
    } else if (node.nodeType === 1) {
      for (const child of node.childNodes) walk(child);
      if ((node.tagName === "DIV" || node.tagName === "P") && node.nextSibling) {
        currentOffset += 1;
      }
    }
  };

  walk(contentEditableEl);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function refreshSongEditorAfterStyleChange() {
  syncSongEditorHiddenTextarea();
  if (currentWorkspaceSong) {
    currentWorkspaceSongDeck = songDeckDocumentFromSongDocument(
      currentWorkspaceSong,
      currentSongRenderState,
    );
    clearSlideThumbnailState();
  }
  const activeSection = songEditorSections[songEditorActiveIndex];
  if (activeSection) {
    renderSongSectionPreview(activeSection);
    void syncActiveScheduledSongPresentation().catch(console.error);
  }
  renderSongEditorSlideList();
  const textarea = document.getElementById("songEditorSlideTextarea");
  if (textarea && activeSection) {
    const savedPos = saveSongEditorCursorPosition(textarea);
    populateSongEditorTextarea(textarea, activeSection);
    restoreSongEditorCursorPosition(textarea, savedPos);
  }
}

function populateSongEditorTextarea(textarea, section) {
  if (!textarea || !section) return;
  textarea.innerHTML = "";
  const blocks = Array.isArray(section.blocks) ? section.blocks : [];
  for (const block of blocks) {
    const lineEl = document.createElement("div");
    lineEl.dataset.blockId = block.id;
    if (block.type === "spacer" || !block.primary?.segments?.length) {
      lineEl.innerHTML = "<br>";
    } else {
      for (const segment of block.primary.segments) {
        const span = document.createElement("span");
        span.textContent = segment.text || "";
        applySongSegmentStyleToElement(span, segment.style);
        lineEl.appendChild(span);
      }
    }
    textarea.appendChild(lineEl);
    if (block.manualBreakAfter === true) {
      const breakEl = document.createElement("div");
      breakEl.dataset.manualSlideBreak = "true";
      breakEl.textContent = "---";
      textarea.appendChild(breakEl);
    }
  }
}

function applySongEditorTextStyle(style, scope = currentSongEditorStyleScope()) {
  if (songLyricsEditor) {
    songLyricsEditor.applyStyle(style, scope);
    return;
  }
  if (!style || typeof style !== "object") return;
  const textarea = document.getElementById("songEditorSlideTextarea");
  if (scope === "allSlides") {
    songEditorSections = songEditorSections.map((section) => applySongStyleToWholeSection(section, style));
    if (currentWorkspaceSong) currentWorkspaceSong.sections = songEditorSections;
  } else if (scope === "page") {
    const activeSection = songEditorSections[songEditorActiveIndex];
    updateSongEditorSection(songEditorActiveIndex, applySongStyleToWholeSection(activeSection, style));
  } else {
    const activeSection = songEditorSections[songEditorActiveIndex];
    const range = selectedSongEditorTextRange(textarea);
    if (!activeSection || !range) return;
    updateSongEditorSection(
      songEditorActiveIndex,
      applySongStyleToSectionRange(activeSection, range.start, range.end, style),
    );
  }
  markSongEditorChanged();
  syncCurrentWorkspaceSongDefaultRender();
  refreshSongEditorAfterStyleChange();
}

function songListExcerpt(song) {
  const sections = Array.isArray(song?.sections) ? song.sections : [];
  for (const section of sections) {
    for (const blockText of songSectionBlockTexts(section)) {
      const text = blockText.trim();
      if (text.length > 0) return text.length > 60 ? text.slice(0, 57) + "…" : text;
    }
  }
  return "";
}

function syncSongsBulkMoveFolderOptions() {
  const select = document.getElementById("songsBulkMoveFolder");
  if (!select) return;
  const currentValue = select.value;
  select.innerHTML =
    '<option value="">Move to folder…</option><option value="__unfiled__">Default</option>';
  for (const folder of songFoldersCache) {
    if (folder.virtual) continue;
    const option = document.createElement("option");
    option.value = folder.id;
    option.textContent = folder.name;
    select.appendChild(option);
  }
  if (currentValue) select.value = currentValue;
}

function syncSongsBulkActions() {
  const bar = document.getElementById("songsBulkActions");
  const countEl = document.getElementById("songsBulkCount");
  const deleteBtn = document.getElementById("songsBulkDeleteBtn");
  const moveBtn = document.getElementById("songsBulkMoveBtn");
  const scheduleBtn = document.getElementById("songsBulkScheduleBtn");
  const folderSelect = document.getElementById("songsBulkMoveFolder");
  const count = selectedSongIds.size;
  if (bar) bar.hidden = count === 0;
  if (countEl) countEl.textContent = `${count} selected`;
  if (deleteBtn && songsBulkDeleteArmed) {
    deleteBtn.textContent = `Confirm delete ${count}`;
  } else if (deleteBtn) {
    deleteBtn.textContent = "Delete";
  }
  if (deleteBtn) deleteBtn.disabled = songsBulkOperationInFlight;
  if (moveBtn) moveBtn.disabled = songsBulkOperationInFlight;
  if (scheduleBtn) scheduleBtn.disabled = songsBulkOperationInFlight;
  if (folderSelect) folderSelect.disabled = songsBulkOperationInFlight;
  syncSongsBulkMoveFolderOptions();
}

function clearSongSelection() {
  if (selectedSongIds.size > 0 || songsBulkDeleteArmed) songSelectionRevision += 1;
  selectedSongIds.clear();
  songsBulkDeleteArmed = false;
  syncSongsBulkActions();
  document.querySelectorAll(".songs-list-item.is-checked").forEach((row) => {
    row.classList.remove("is-checked");
    const checkbox = row.querySelector(".songs-list-item__checkbox");
    if (checkbox) checkbox.checked = false;
  });
}

function setSongRowSelected(row, songId, checked) {
  if (selectedSongIds.has(songId) !== checked) songSelectionRevision += 1;
  if (checked) selectedSongIds.add(songId);
  else selectedSongIds.delete(songId);
  row.classList.toggle("is-checked", checked);
  songsBulkDeleteArmed = false;
  syncSongsBulkActions();
}

async function bulkMoveSelectedSongs() {
  const folderSelect = document.getElementById("songsBulkMoveFolder");
  const value = folderSelect?.value || "";
  if (!value || selectedSongIds.size === 0) {
    showGnomeToast("Choose a folder and select songs to move");
    return;
  }
  const folderId = value === SONG_FOLDER_UNFILED ? null : value;
  const ids = Object.freeze([...selectedSongIds]);
  const selectionRevision = songSelectionRevision;
  if (songsBulkOperationInFlight) return;
  songsBulkOperationInFlight = true;
  syncSongsBulkActions();
  let moved = 0;
  try {
    for (const id of ids) {
      try {
        await songsAPI.moveToFolder(id, folderId);
        moved += 1;
        if (currentWorkspaceSong?.id === id) {
          currentWorkspaceSong.folderId = folderId;
        }
      } catch (err) {
        console.error(`Failed to move song ${id}:`, err);
      }
    }
    await refreshSongFolders();
    const searchInput = document.getElementById("songsSearchInput");
    await refreshSongsBrowser(searchInput?.value || "");
    syncSongsMoveFolderSelect(currentWorkspaceSong);
    showGnomeToast(`Moved ${moved} song${moved === 1 ? "" : "s"}`);
  } finally {
    songsBulkOperationInFlight = false;
    if (songSelectionRevision === selectionRevision) clearSongSelection();
    else syncSongsBulkActions();
  }
}

async function bulkScheduleSelectedSongs() {
  if (selectedSongIds.size === 0) {
    showGnomeToast("Select songs to schedule");
    return;
  }
  if (songsBulkOperationInFlight) return;
  const ids = Object.freeze([...selectedSongIds]);
  const selectionRevision = songSelectionRevision;
  const insertionPoint = captureQueueInsertionPointAfterSelection();
  songsBulkOperationInFlight = true;
  syncSongsBulkActions();
  let scheduled = false;
  try {
    const entries = [];
    for (const id of ids) {
      try {
        const song = await songsAPI.get(id);
        if (mediaQueue !== insertionPoint.queue) return;
        const entry = buildSongQueueEntryFromDeck({
          deck: song,
          render: renderStateForLibrarySong(song),
        });
        if (entry) entries.push(entry);
      } catch (err) {
        console.error(`Failed to load song ${id} for schedule:`, err);
      }
    }
    if (mediaQueue !== insertionPoint.queue) return;
    if (entries.length === 0) {
      showGnomeToast("Could not schedule selected songs");
      return;
    }
    if (insertQueueEntriesAfterSelection(entries, insertionPoint) < 0) return;
    invalidateQueueUndoToastAfterMutation();
    renderQueue();
    saveMediaFile();
    scheduled = true;
    showGnomeToast(`Scheduled ${entries.length} song${entries.length === 1 ? "" : "s"}`);
  } finally {
    songsBulkOperationInFlight = false;
    if (scheduled && songSelectionRevision === selectionRevision) clearSongSelection();
    else syncSongsBulkActions();
  }
}

async function bulkDeleteSelectedSongs() {
  if (songsBulkOperationInFlight) return;
  const count = selectedSongIds.size;
  if (count === 0) return;
  if (!songsBulkDeleteArmed) {
    songsBulkDeleteArmed = true;
    syncSongsBulkActions();
    return;
  }
  const ids = Object.freeze([...selectedSongIds]);
  const selectionRevision = songSelectionRevision;
  const libraryIntentRevision = songLibraryIntentGate.currentRevision();
  songsBulkOperationInFlight = true;
  syncSongsBulkActions();
  let deleted = 0;
  try {
    for (const id of ids) {
      try {
        await songsAPI.delete(id);
        deleted += 1;
        if (
          currentWorkspaceSong?.id === id &&
          songLibraryIntentGate.currentRevision() === libraryIntentRevision
        ) {
          await loadSongIntoWorkspace(null);
        }
      } catch (err) {
        console.error(`Failed to delete song ${id}:`, err);
      }
    }
    await refreshSongFolders();
    const searchInput = document.getElementById("songsSearchInput");
    await refreshSongsBrowser(searchInput?.value || "");
    showGnomeToast(`Deleted ${deleted} song${deleted === 1 ? "" : "s"}`);
  } finally {
    songsBulkDeleteArmed = false;
    songsBulkOperationInFlight = false;
    if (songSelectionRevision === selectionRevision) clearSongSelection();
    else syncSongsBulkActions();
  }
}

async function handleSongsDatabaseCleared() {
  songsBulkDeleteArmed = false;
  clearSongSelection();
  currentSongFolderFilter = SONG_FOLDER_ALL;
  const searchInput = document.getElementById("songsSearchInput");
  if (searchInput) searchInput.value = "";
  if (currentWorkspaceSong) {
    await loadSongIntoWorkspace(null);
  }
  await refreshSongFolders();
  await refreshSongsBrowser("");
  showGnomeToast("Songs database cleared");
}

function songSearchOptionsForCurrentFolder() {
  if (currentSongFolderFilter === SONG_FOLDER_ALL) {
    return { all: true };
  }
  if (currentSongFolderFilter === SONG_FOLDER_UNFILED) {
    return { unfiled: true };
  }
  return { folderId: currentSongFolderFilter };
}

async function ensureSongFolder(name) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return null;
  const folder = await songsAPI.createFolder(trimmed);
  await refreshSongFolders();
  return folder?.id || null;
}

function syncSongEditorFolderOptions(selectedFolderId = "") {
  const select = document.getElementById("songEditorFolder");
  if (!select) return;
  const currentValue =
    selectedFolderId ||
    (typeof select.value === "string" ? select.value : "") ||
    "";
  select.innerHTML = '<option value="">Default</option>';
  for (const folder of songFoldersCache) {
    if (folder.virtual) continue;
    const option = document.createElement("option");
    option.value = folder.id;
    option.textContent = folder.name;
    select.appendChild(option);
  }
  select.value = currentValue;
}

function syncSongsMoveFolderSelect(song = currentWorkspaceSong, inLibrary = true) {
  const select = document.getElementById("songsMoveFolderSelect");
  if (!select) return;
  const selectedFolderId = song?.folderId || "";
  select.innerHTML =
    '<option value="">Move to folder…</option><option value="__unfiled__">Default</option>';
  for (const folder of songFoldersCache) {
    if (folder.virtual) continue;
    const option = document.createElement("option");
    option.value = folder.id;
    option.textContent = folder.name;
    select.appendChild(option);
  }
  select.disabled = !song?.id || !inLibrary;
  select.value = selectedFolderId || "";
}

function restoreSongWorkspaceView() {
  const launcher = document.getElementById("songsLauncher");
  const slide = document.getElementById("songsPreviewSlide");
  if (!launcher || !slide) return;
  if (currentWorkspaceSong) {
    launcher.hidden = true;
    slide.hidden = false;
  } else {
    launcher.hidden = false;
    slide.hidden = true;
  }
}

function currentSongEnabledSections() {
  if (!currentWorkspaceSong) return [];
  const enabled = enabledSongSections(currentWorkspaceSong);
  return enabled.length ? enabled : (currentWorkspaceSong.sections || []);
}

function currentSongSequenceItems() {
  if (!currentWorkspaceSong) return [];
  const sections = Array.isArray(currentWorkspaceSong.sections) ? currentWorkspaceSong.sections : [];
  const byId = new Map(sections.map((section) => [section.id, section]));
  return arrangementSequenceEntries(currentWorkspaceSong)
    .filter((entry) => entry.enabled !== false)
    .map((entry, index) => ({
      entry,
      entryId: entry.id || `play_${index}`,
      section: byId.get(entry.sectionId),
    }))
    .filter((item) => item.section);
}

function syncCurrentSongSequenceEntry() {
  const items = currentSongSequenceItems();
  if (items.some((item) => item.entryId === currentSongSequenceEntryId)) return;
  currentSongSequenceEntryId =
    items.find((item) => item.section.id === currentSongSectionId)?.entryId ||
    items[0]?.entryId ||
    null;
}

function currentSongActiveSection() {
  if (!currentWorkspaceSong) return null;
  const sections = currentSongEnabledSections();
  return (
    sections.find((section) => section.id === currentSongSectionId) ||
    sections[0] ||
    currentWorkspaceSong.sections?.[0] ||
    null
  );
}

function currentResolvedSongPresentation() {
  if (!currentWorkspaceSong) return null;
  return resolvedSongPresentation(songItemForAudienceResolution(currentSongPresentationItem()));
}

function scheduleSongPreviewRerender() {
  if (songPreviewRerenderRaf) {
    cancelAnimationFrame(songPreviewRerenderRaf);
  }
  songPreviewRerenderRaf = requestAnimationFrame(() => {
    songPreviewRerenderRaf = requestAnimationFrame(() => {
      songPreviewRerenderRaf = 0;
      if (!isSongsWorkspaceVisible()) return;
      const section = currentSongActiveSection();
      if (section) renderSongSectionPreview(section);
    });
  });
}

function layoutSongPreviewStage(preview = document.getElementById("songsPreviewSlide")) {
  if (!preview) return { width: 0, height: 0, scale: 0 };
  const container = preview.parentElement;
  if (!container) return { width: 0, height: 0, scale: 0 };
  const { width: containerWidth, height: containerHeight } = getElementContentSize(container);
  if (!containerWidth || !containerHeight) {
    return { width: 0, height: 0, scale: 0 };
  }
  const outputSize = selectedBiblePreviewOutputSize("dspSelct");
  const scale = Math.min(
    containerWidth / outputSize.width,
    containerHeight / outputSize.height,
  );
  const width = Math.max(1, outputSize.width * scale);
  const height = Math.max(1, outputSize.height * scale);
  preview.style.width = `${width}px`;
  preview.style.height = `${height}px`;
  preview.style.setProperty("--song-preview-output-scale", String(scale));
  return { width, height, scale, outputSize };
}

function songDeckPageForSection(section, index = 0) {
  if (!currentWorkspaceSongDeck) return null;
  return (
    findPage(currentWorkspaceSongDeck, section?.id) ||
    currentWorkspaceSongDeck.pages?.[index] ||
    null
  );
}

function updateSongArrangementSelection() {
  const strip = document.getElementById("songArrangementStrip");
  if (!strip) return;
  strip.querySelectorAll(".pill-button").forEach((btn) => {
    const isActive = currentSongSequenceEntryId
      ? btn.dataset.sequenceEntryId === currentSongSequenceEntryId
      : btn.dataset.sectionId === currentSongSectionId;
    btn.classList.toggle("primary-action", isActive);
  });
  if (strip.scrollHeight > strip.clientHeight) {
    strip.querySelector(".primary-action")?.scrollIntoView({ block: "nearest", container: "nearest" });
  }
}

function syncSongShowNowButton(live) {
  const button = document.getElementById("songsShowNowBtn");
  if (!button) return;
  const label = button.querySelector("span");
  if (label) label.textContent = live ? "Live" : "Take Live";
  button.disabled = !currentWorkspaceSong || live;
  button.classList.toggle("is-live-status", live);
  button.title = live
    ? "This song slide is live on the audience display"
    : "Present this song on the audience display";
}

function syncSongOperatorPreviewState(previewMessage = null) {
  const preview = document.getElementById("songsPreviewSlide");
  if (!preview) return false;
  const message =
    previewMessage || currentResolvedSongPresentation()?.message || null;
  const hasCue = Boolean(
    currentWorkspaceSong && String(message?.bodyText || message?.text || "").trim(),
  );
  const live = Boolean(
    hasCue &&
      hasLiveAudienceTextPresentation("song") &&
      resolvedPreviewMessagesMatch(lastAudienceSongTextMessage, message),
  );
  renderOperatorPreviewState(preview, { live, cued: hasCue });
  syncSongShowNowButton(live);
  if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();
  return live;
}

function syncCurrentSongQueueItemSection(sectionId, slideId = currentSongSlideId) {
  if (!currentSongQueueItem || !sectionId) return;
  if (!currentSongQueueItem.render || typeof currentSongQueueItem.render !== "object") {
    currentSongQueueItem.render = {};
  }
  currentSongQueueItem.render.currentSectionId = sectionId;
  currentSongQueueItem.render.currentSlideId = slideId || null;
  currentSongQueueItem.render.currentSequenceEntryId = currentSongSequenceEntryId || null;
  currentSongQueueItem.currentSlideId = slideId || null;
  currentSongQueueItem.currentSequenceEntryId = currentSongSequenceEntryId || null;
  if (currentSongQueueItem.sequence && typeof currentSongQueueItem.sequence === "object") {
    currentSongQueueItem.sequence.currentSequenceEntryId = currentSongSequenceEntryId || null;
  }
  if (!currentSongQueueItem.source || typeof currentSongQueueItem.source !== "object") {
    currentSongQueueItem.source = {};
  }
  currentSongQueueItem.source.pageId = sectionId;
  const page = currentWorkspaceSongDeck ? findPage(currentWorkspaceSongDeck, sectionId) : null;
  const transitionOverride = normalizeItemSlideTransitionOverride(
    page?.transition || currentSongRenderState.transition,
  );
  if (transitionOverride) {
    currentSongQueueItem.transition = transitionOverride;
  } else {
    delete currentSongQueueItem.transition;
  }
}

async function selectSongSection(sectionId, opts = {}) {
  if (!currentWorkspaceSong || !sectionId) return false;
  const sections = currentSongEnabledSections();
  const section =
    sections.find((s) => s.id === sectionId) ||
    currentWorkspaceSong.sections?.find((s) => s.id === sectionId) ||
    null;
  if (!section) return false;
  currentSongSectionId = section.id;
  if (opts.sequenceEntryId) {
    currentSongSequenceEntryId = opts.sequenceEntryId;
  } else {
    syncCurrentSongSequenceEntry();
  }
  const resolved = currentResolvedSongPresentation();
  const selectedUnit =
    (opts.slideId
      ? resolved?.resolvedPresentation?.slides?.find((unit) => unit.slideId === opts.slideId)
      : null) ||
    resolved?.resolvedPresentation?.slides?.find(
      (unit) => unit.sequenceEntryId === currentSongSequenceEntryId,
    ) ||
    resolved?.activeUnit ||
    null;
  currentSongSlideId = selectedUnit?.slideId || null;
  currentSongSequenceEntryId =
    selectedUnit?.sequenceEntryId || currentSongSequenceEntryId;
  currentSongSectionId = selectedUnit?.sectionId || section.id;
  await renderSongSectionPreview(section);
  if (
    selectedUnit?.slideId &&
    (currentSongSlideId !== selectedUnit.slideId ||
      currentSongSequenceEntryId !== selectedUnit.sequenceEntryId)
  ) {
    return false;
  }
  setSongLowerThirdCue(0);
  syncCurrentSongQueueItemSection(currentSongSectionId, currentSongSlideId);
  if (currentSongQueueItem) saveMediaFile();
  updateSongArrangementSelection();
  updateSongNavButtonsState();
  if (opts.syncLive !== false && isCurrentWorkspaceSongLive()) {
    await syncActiveScheduledSongPresentation();
  }
  return true;
}

function closeSongFolderPrompt() {
  document.getElementById("songFolderPrompt")?.setAttribute("hidden", "");
}

function openSongFolderPrompt() {
  const prompt = document.getElementById("songFolderPrompt");
  const input = document.getElementById("songFolderPromptInput");
  if (!prompt || !input) return;
  input.value = "";
  prompt.removeAttribute("hidden");
  input.focus();
}

// Visual WYSIWYG Song Editor state and helpers
let songEditorSections = [];
let songEditorActiveIndex = 0;

function renderSongEditorSlideList() {
  const list = document.getElementById("songEditorSlideList");
  if (!list) return;

  list.innerHTML = "";
  songEditorSections.forEach((section, i) => {
    const item = document.createElement("div");
    item.className = "song-editor-slide-item";
    if (i === songEditorActiveIndex) {
      item.classList.add("active");
    }
    item.setAttribute("data-index", i);
    item.setAttribute("title", "Double-click to rename");
    item.addEventListener("click", () => {
      selectSongEditorSlide(i);
    });
    item.addEventListener("dblclick", async () => {
      const editorOwner = currentWorkspaceSong;
      const newLabel = await showRendererPrompt(
        "Enter section label (e.g. Verse 1, Chorus):",
        section.label,
        { title: "Rename section", confirmLabel: "Rename" },
      );
      if (currentWorkspaceSong !== editorOwner || !songEditorSections.includes(section)) return;
      if (newLabel !== null) {
        const trimmed = newLabel.trim();
        if (trimmed) {
          section.label = trimmed;
          markSongEditorChanged();
          labelEl.textContent = trimmed;
          syncSongEditorHiddenTextarea();
          if (currentWorkspaceSong) {
            currentWorkspaceSong.sections = songEditorSections;
            renderSongSectionPreview(section);
            void syncActiveScheduledSongPresentation().catch(console.error);
          }
        }
      }
    });

    const indexEl = document.createElement("div");
    indexEl.className = "song-editor-slide-item__index";
    indexEl.textContent = i + 1;

    const detailsEl = document.createElement("div");
    detailsEl.className = "song-editor-slide-item__details";

    const labelEl = document.createElement("div");
    labelEl.className = "song-editor-slide-item__label";
    labelEl.textContent = section.label || `Section ${i + 1}`;

    const snippetEl = document.createElement("div");
    snippetEl.className = "song-editor-slide-item__snippet";
    const textContent = songSectionLyricsText(section);
    const linesText = textContent.split("\n")
      .filter(t => t.trim() !== "")
      .slice(0, 2)
      .join(" / ");
    snippetEl.textContent = linesText || "Empty slide";

    detailsEl.appendChild(labelEl);
    detailsEl.appendChild(snippetEl);
    item.appendChild(indexEl);
    item.appendChild(detailsEl);
    list.appendChild(item);
  });
}

function selectSongEditorSlide(index) {
  if (index < 0 || index >= songEditorSections.length) return;
  songEditorActiveIndex = index;

  const items = document.querySelectorAll(".song-editor-slide-item");
  items.forEach((item, i) => {
    if (i === index) {
      item.classList.add("active");
    } else {
      item.classList.remove("active");
    }
  });

  const section = songEditorSections[index];
  const textarea = document.getElementById("songEditorSlideTextarea");
  if (textarea) {
    populateSongEditorTextarea(textarea, section);
  }

  const label = section.label || "";
  const match = label.match(/^(Verse|Chorus|Bridge|Pre-Chorus|Tag)\s*(\d*)$/i);
  const typeSelect = document.getElementById("songEditorSectionType");
  const numInput = document.getElementById("songEditorSectionNumber");
  const customInput = document.getElementById("songEditorSectionCustomLabel");

  if (typeSelect && numInput && customInput) {
    if (match) {
      typeSelect.value = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
      numInput.value = match[2] || "1";
      numInput.style.display = "block";
      customInput.style.display = "none";
    } else {
      typeSelect.value = "Custom";
      customInput.value = label;
      numInput.style.display = "none";
      customInput.style.display = "block";
    }
  }

  if (currentWorkspaceSong) {
    currentWorkspaceSong.sections = songEditorSections;
    currentSongSectionId = section.id;
    renderSongSectionPreview(section);
    void syncActiveScheduledSongPresentation().catch(console.error);
  }
}

function syncSongEditorWorkspaceStyles(message = null) {
  if (songLyricsEditor) {
    // The lyrics editor uses its own internal ATC-based preview logic.
    // Calling refresh() here ensures the visual style changes are compiled
    // and painted into the editor's live preview slide.
    songLyricsEditor.refresh();
    return;
  }
  const style = mergeSongRenderState(currentSongRenderState, {
    backgroundColor: message?.backgroundColor,
    backgroundPath: message?.backgroundPath,
    color: message?.color,
    fontFamily: message?.fontFamily,
    fontSize: message?.fontSize,
    textBoxPosition: message?.textBoxPosition,
  });
  const preview = document.getElementById("songEditorLivePreviewSlide");
  const canvas = document.getElementById("songEditorSlideCanvas");
  if (canvas) {
    canvas.style.backgroundColor = style.backgroundColor || DEFAULT_SONG_RENDER.backgroundColor;
    if (message?.backgroundImage) {
      canvas.style.backgroundImage = appCssUrl(message.backgroundImage);
    } else {
      canvas.style.backgroundImage = "";
    }
    canvas.style.color = style.color || DEFAULT_SONG_RENDER.color;
    canvas.style.fontFamily = songFontFamilyCSS(style.fontFamily);
    canvas.style.setProperty("--base-font-size", style.fontSize || DEFAULT_SONG_RENDER.fontSize);
    canvas.style.setProperty("--font-family", songFontFamilyCSS(style.fontFamily));
  }
  if (preview) {
    preview.style.setProperty("--base-font-size", style.fontSize || DEFAULT_SONG_RENDER.fontSize);
    preview.style.setProperty("--font-family", songFontFamilyCSS(style.fontFamily));
  }
  const activeSection = Array.isArray(songEditorSections) && Number.isFinite(songEditorActiveIndex)
    ? songEditorSections[songEditorActiveIndex]
    : null;
  const sectionStyle = activeSection?.primary?.style || {};
  const activeColor = sectionStyle.color || style.color || DEFAULT_SONG_RENDER.color;
  const activeFontFamily = sectionStyle.fontFamily || style.fontFamily;
  const activeFontSize = sectionStyle.fontSize || style.fontSize || DEFAULT_SONG_RENDER.fontSize;

  const textBox = document.getElementById("songEditorTextBox");
  if (textBox) {
    textBox.style.color = activeColor;
    textBox.style.fontFamily = songFontFamilyCSS(activeFontFamily);
    textBox.style.setProperty("--base-font-size", activeFontSize);
    textBox.style.setProperty("--font-family", songFontFamilyCSS(activeFontFamily));
  }
  const textarea = document.getElementById("songEditorSlideTextarea");
  if (textarea) {
    textarea.style.color = activeColor;
    textarea.style.fontFamily = songFontFamilyCSS(activeFontFamily);
    textarea.style.setProperty("--font-family", songFontFamilyCSS(activeFontFamily));
  }
  if (textBox && style.textBoxPosition) {
    const pos = style.textBoxPosition;
    textBox.style.left = pos.left;
    textBox.style.top = pos.top;
    textBox.style.width = pos.width;
    textBox.style.height = pos.height;
  }
}

function initSongEditorTextBoxDragAndDrop() {
  const textBox = document.getElementById("songEditorTextBox");
  const canvas = document.getElementById("songEditorSlideCanvas");
  const handle = document.getElementById("songEditorDragHandle");
  const resizeHandle = document.getElementById("songEditorResizeHandle");

  if (!textBox || !canvas || !handle) return;

  let isDragging = false;
  let isResizing = false;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;
  let startWidth = 0;
  let startHeight = 0;
  let resizeStartLeft = 0;
  let resizeStartTop = 0;

  const snapThreshold = 10;
  const minResizeWidth = 72;
  const minResizeHeight = 48;

  const clamp = (value, min, max) => {
    if (!Number.isFinite(max) || max <= 0) return min;
    if (max < min) return max;
    return Math.max(min, Math.min(value, max));
  };

  const toPercent = (value, total) => {
    if (!total) return "0%";
    return `${(value / total) * 100}%`;
  };

  const renderActiveSongEditorSection = () => {
    if (!currentWorkspaceSong) return;
    const section =
      enabledSongSections(currentWorkspaceSong).find((s) => s.id === currentSongSectionId) ||
      currentWorkspaceSong.sections?.[0];
    if (section) renderSongSectionPreview(section);
  };

  const saveTextBoxPosition = () => {
    if (!currentSongRenderState) return;
    currentSongRenderState.textBoxPosition = {
      left: textBox.style.left || "10%",
      top: textBox.style.top || "10%",
      width: textBox.style.width || "80%",
      height: textBox.style.height || "80%",
    };
    syncCurrentWorkspaceSongDefaultRender();
    renderActiveSongEditorSection();
    void syncActiveScheduledSongPresentation().catch(console.error);
  };

  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;
    startLeft = textBox.offsetLeft;
    startTop = textBox.offsetTop;

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  });

  function onMouseMove(e) {
    if (!isDragging) return;

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    let newLeft = startLeft + dx;
    let newTop = startTop + dy;

    const canvasWidth = canvas.clientWidth;
    const canvasHeight = canvas.clientHeight;
    const boxWidth = textBox.offsetWidth;
    const boxHeight = textBox.offsetHeight;

    const guideV = document.getElementById("snapGuideV");
    const guideH = document.getElementById("snapGuideH");
    let showGuideV = false;
    let showGuideH = false;

    const boxCenterH = newLeft + boxWidth / 2;
    const canvasCenterH = canvasWidth / 2;
    const marginL = canvasWidth * 0.1;
    const marginR = canvasWidth * 0.9;

    if (Math.abs(boxCenterH - canvasCenterH) < snapThreshold) {
      newLeft = canvasCenterH - boxWidth / 2;
      showGuideV = true;
      if (guideV) guideV.style.left = `${canvasCenterH}px`;
    } else if (Math.abs(newLeft - marginL) < snapThreshold) {
      newLeft = marginL;
      showGuideV = true;
      if (guideV) guideV.style.left = `${marginL}px`;
    } else if (Math.abs((newLeft + boxWidth) - marginR) < snapThreshold) {
      newLeft = marginR - boxWidth;
      showGuideV = true;
      if (guideV) guideV.style.left = `${marginR}px`;
    }

    const boxCenterV = newTop + boxHeight / 2;
    const canvasCenterV = canvasHeight / 2;
    const marginT = canvasHeight * 0.1;
    const marginB = canvasHeight * 0.9;

    if (Math.abs(boxCenterV - canvasCenterV) < snapThreshold) {
      newTop = canvasCenterV - boxHeight / 2;
      showGuideH = true;
      if (guideH) guideH.style.top = `${canvasCenterV}px`;
    } else if (Math.abs(newTop - marginT) < snapThreshold) {
      newTop = marginT;
      showGuideH = true;
      if (guideH) guideH.style.top = `${marginT}px`;
    } else if (Math.abs((newTop + boxHeight) - marginB) < snapThreshold) {
      newTop = marginB - boxHeight;
      showGuideH = true;
      if (guideH) guideH.style.top = `${marginB}px`;
    }

    if (guideV) guideV.style.display = showGuideV ? "block" : "none";
    if (guideH) guideH.style.display = showGuideH ? "block" : "none";

    newLeft = Math.max(0, Math.min(newLeft, canvasWidth - boxWidth));
    newTop = Math.max(0, Math.min(newTop, canvasHeight - boxHeight));

    const leftPct = (newLeft / canvasWidth) * 100;
    const topPct = (newTop / canvasHeight) * 100;

    textBox.style.left = `${leftPct}%`;
    textBox.style.top = `${topPct}%`;
  }

  function onMouseUp() {
    if (!isDragging) return;
    isDragging = false;
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);

    const guideV = document.getElementById("snapGuideV");
    const guideH = document.getElementById("snapGuideH");
    if (guideV) guideV.style.display = "none";
    if (guideH) guideH.style.display = "none";

    saveTextBoxPosition();
  }

  if (resizeHandle) {
    resizeHandle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      isResizing = true;
      startX = e.clientX;
      startY = e.clientY;

      const textBoxRect = textBox.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      startWidth = textBoxRect.width;
      startHeight = textBoxRect.height;
      resizeStartLeft = textBoxRect.left - canvasRect.left;
      resizeStartTop = textBoxRect.top - canvasRect.top;

      document.addEventListener("mousemove", onResizeMove);
      document.addEventListener("mouseup", onResizeUp);
    });
  }

  function onResizeMove(e) {
    if (!isResizing) return;

    const canvasWidth = canvas.clientWidth;
    const canvasHeight = canvas.clientHeight;
    if (!canvasWidth || !canvasHeight) return;

    const maxWidth = Math.max(0, canvasWidth - resizeStartLeft);
    const maxHeight = Math.max(0, canvasHeight - resizeStartTop);
    const width = clamp(
      startWidth + e.clientX - startX,
      Math.min(minResizeWidth, maxWidth),
      maxWidth,
    );
    const height = clamp(
      startHeight + e.clientY - startY,
      Math.min(minResizeHeight, maxHeight),
      maxHeight,
    );

    textBox.style.width = toPercent(width, canvasWidth);
    textBox.style.height = toPercent(height, canvasHeight);
  }

  function onResizeUp() {
    if (!isResizing) return;
    isResizing = false;
    document.removeEventListener("mousemove", onResizeMove);
    document.removeEventListener("mouseup", onResizeUp);
    saveTextBoxPosition();
  }
}

function getOrCreateBodyColorInput(id, realInputId) {
  let input = document.getElementById(id);
  if (!input) {
    input = document.createElement("input");
    input.type = "color";
    input.id = id;
    input.style.position = "fixed";
    input.style.left = "-100px";
    input.style.top = "-100px";
    input.style.width = "32px";
    input.style.height = "32px";
    input.style.opacity = "0.01";
    input.style.pointerEvents = "none";
    input.style.zIndex = "999999";
    input.style.border = "0";
    input.style.margin = "0";
    input.style.padding = "0";
    document.body.appendChild(input);

    const updateRealInput = (e) => {
      const realInput = document.getElementById(realInputId);
      if (realInput) {
        realInput.value = e.target.value;
        realInput.dispatchEvent(new Event("input"));
        realInput.dispatchEvent(new Event("change"));
      }
    };
    input.addEventListener("input", updateRealInput);
    input.addEventListener("change", updateRealInput);
  }
  return input;
}

function initSongEditorContextMenu() {
  const canvas = document.getElementById("songEditorSlideCanvas");
  const textarea = document.getElementById("songEditorSlideTextarea");
  const menu = document.getElementById("songEditorContextMenu");

  if (!canvas || !textarea || !menu) return;

  let menuAnchor = { x: 0, y: 0 };

  const hideMenu = () => {
    menu.style.display = "none";
    menu.style.visibility = "";
  };

  const positionColorInput = (input, fallbackEvent) => {
    const anchorX = Number.isFinite(menuAnchor.x) && menuAnchor.x > 0
      ? menuAnchor.x
      : fallbackEvent?.clientX || 0;
    const anchorY = Number.isFinite(menuAnchor.y) && menuAnchor.y > 0
      ? menuAnchor.y
      : fallbackEvent?.clientY || 0;
    const x = Math.max(0, Math.min(anchorX, window.innerWidth - input.offsetWidth));
    const y = Math.max(0, Math.min(anchorY, window.innerHeight - input.offsetHeight));
    input.style.left = `${x}px`;
    input.style.top = `${y}px`;
    input.getBoundingClientRect();
  };

  const showColorInputPicker = (input) => {
    input.focus({ preventScroll: true });
    try {
      if (typeof input.showPicker === "function") {
        input.showPicker();
        return;
      }
    } catch (err) {
      console.debug("Color input showPicker failed, falling back to click:", err);
    }
    input.click();
  };

  const openColorPickerFromMenu = (event, inputId, realInputId) => {
    event.preventDefault();
    event.stopPropagation();
    const colorInput = getOrCreateBodyColorInput(inputId, realInputId);
    const realInput = document.getElementById(realInputId);
    if (realInput) {
      colorInput.value = realInput.value;
    }
    positionColorInput(colorInput, event);
    hideMenu();
    showColorInputPicker(colorInput);
  };

  document.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || menu.style.display === "none") return;
    if (menu.contains(event.target)) return;
    hideMenu();
  }, true);

  document.addEventListener("click", (event) => {
    if (menu.contains(event.target)) return;
    hideMenu();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideMenu();
  });

  textarea.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setSongEditorStyleScope("selection");

    menu.innerHTML = "";

    const header = document.createElement("div");
    header.className = "song-editor-context-menu__header";
    header.textContent = "Text Format";
    menu.appendChild(header);

    const colorOpt = document.createElement("div");
    colorOpt.className = "song-editor-context-menu__item";
    colorOpt.innerHTML = `<span class="icon">🎨</span> Change Text Color`;
    colorOpt.addEventListener("click", (evt) => {
      setSongEditorStyleScope("selection");
      openColorPickerFromMenu(evt, "tempBodyTextColorInput", "songEditorTextColor");
    });
    menu.appendChild(colorOpt);

    menu.appendChild(document.createElement("div")).className = "song-editor-context-menu__separator";

    const fontHeader = document.createElement("div");
    fontHeader.className = "song-editor-context-menu__header";
    fontHeader.textContent = "Font Family";
    menu.appendChild(fontHeader);

    const fontInput = document.getElementById("songEditorFontInput");
    const fonts = fontInput
      ? Array.from(fontInput.options).map((option) => ({
          label: option.textContent || option.value,
          value: option.value,
        }))
      : [
          { label: "CMG Sans", value: "'CMG Sans'" },
          { label: "Arial", value: "'Arial'" },
          { label: "Times New Roman", value: "'Times New Roman'" },
          { label: "Georgia", value: "'Georgia'" },
        ];
    for (const font of fonts) {
      const fontOpt = document.createElement("div");
      fontOpt.className = "song-editor-context-menu__item";
      fontOpt.textContent = font.label;
      if (currentSongRenderState.fontFamily === font.value) {
        fontOpt.classList.add("song-editor-context-menu__item--active");
      }
      fontOpt.addEventListener("click", () => {
        if (fontInput) {
          setSongEditorStyleScope("selection");
          fontInput.value = font.value;
          fontInput.dispatchEvent(new Event("change"));
        }
        hideMenu();
      });
      menu.appendChild(fontOpt);
    }

    showMenu(e.clientX, e.clientY);
  });

  canvas.addEventListener("contextmenu", (e) => {
    if (e.target === textarea) return;
    e.preventDefault();
    e.stopPropagation();
    showBackgroundMenu(e.clientX, e.clientY);
  });

  function showBackgroundMenu(x, y) {
    menu.innerHTML = "";

    const header = document.createElement("div");
    header.className = "song-editor-context-menu__header";
    header.textContent = "Background Options";
    menu.appendChild(header);

    const colorOpt = document.createElement("div");
    colorOpt.className = "song-editor-context-menu__item";
    colorOpt.innerHTML = `<span class="icon">🎨</span> Change Background Color`;
    colorOpt.addEventListener("click", (evt) => {
      openColorPickerFromMenu(evt, "tempBodyBackgroundColorInput", "songEditorBackgroundColor");
    });
    menu.appendChild(colorOpt);

    const graphicOpt = document.createElement("div");
    graphicOpt.className = "song-editor-context-menu__item";
    graphicOpt.innerHTML = `<span class="icon">🖼️</span> Choose Background Graphic`;
    graphicOpt.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      hideMenu();
      document.getElementById("songEditorChooseBackgroundBtn")?.click();
    });
    menu.appendChild(graphicOpt);

    if (currentSongRenderState.backgroundPath) {
      const clearOpt = document.createElement("div");
      clearOpt.className = "song-editor-context-menu__item";
      clearOpt.innerHTML = `<span class="icon">❌</span> Clear Background`;
      clearOpt.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        hideMenu();
        document.getElementById("songEditorClearBackgroundBtn")?.click();
      });
      menu.appendChild(clearOpt);
    }

    showMenu(x, y);
  }

  function showMenu(x, y) {
    menuAnchor = { x, y };
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.style.visibility = "hidden";
    menu.style.display = "block";

    const rect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(x, Math.max(8, window.innerWidth - rect.width - 8)));
    const top = Math.max(8, Math.min(y, Math.max(8, window.innerHeight - rect.height - 8)));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.visibility = "";
  }
}

function handleSongEditorCanvasTextInput(editorDiv) {
  const activeSection = songEditorSections[songEditorActiveIndex];
  if (!activeSection) return;

  const previousBlocks = Array.isArray(activeSection.blocks) ? activeSection.blocks : [];
  const blocks = [];

  for (const node of editorDiv.childNodes) {
    if (node.nodeType === 3) { // Text node outside div
      if (node.textContent.trim() !== "") {
        if (node.textContent.trim() === "---") {
          if (blocks.length > 0) blocks[blocks.length - 1].manualBreakAfter = true;
          continue;
        }
        blocks.push({
          type: "lyricLine",
          id: "block_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          primary: { lang: "en", segments: [{ type: "text", text: node.textContent }] },
          translations: [], annotations: []
        });
      }
    } else if (node.nodeType === 1) { // Element
      if (node.tagName === "BR") {
        blocks.push({ type: "spacer", id: "block_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6) });
      } else if (node.tagName === "DIV" || node.tagName === "P") {
        if (node.dataset.manualSlideBreak === "true" || node.textContent.trim() === "---") {
          if (blocks.length > 0) blocks[blocks.length - 1].manualBreakAfter = true;
          continue;
        }
        const segments = [];
        const walk = (n, currentStyle) => {
          if (n.nodeType === 3) {
            if (n.textContent) segments.push({ type: "text", text: n.textContent, style: currentStyle });
          } else if (n.nodeType === 1 && n.tagName !== "BR") {
            const newStyle = { ...currentStyle };
            if (n.style.fontFamily) newStyle.fontFamily = n.style.fontFamily;
            if (n.style.fontSize) newStyle.fontSize = Number.parseFloat(n.style.fontSize);
            if (n.style.color) newStyle.color = n.style.color;
            for (const child of n.childNodes) walk(child, newStyle);
          }
        };
        for (const child of node.childNodes) walk(child, {});

        let blockId = node.dataset.blockId || ("block_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6));
        const existingBlock = previousBlocks.find(b => b.id === blockId);

        if (segments.length === 0) {
          blocks.push(
            existingBlock && existingBlock.type === "spacer"
              ? { ...existingBlock, manualBreakAfter: false }
              : { type: "spacer", id: blockId, manualBreakAfter: false },
          );
        } else {
          blocks.push({
            ...(existingBlock || {}),
            type: "lyricLine",
            id: blockId,
            primary: { lang: "en", segments },
            translations: existingBlock?.translations || [],
            annotations: existingBlock?.annotations || [],
            manualBreakAfter: false,
          });
        }
      }
    }
  }

  activeSection.blocks = blocks;
  markSongEditorChanged();

  syncSongEditorHiddenTextarea();

  if (currentWorkspaceSong) {
    currentWorkspaceSong.sections = songEditorSections;
    currentSongSectionId = activeSection.id;
    renderSongSectionPreview(activeSection);
    void syncActiveScheduledSongPresentation().catch(console.error);
  }

  const snippetEl = document.querySelector(`.song-editor-slide-item[data-index="${songEditorActiveIndex}"] .song-editor-slide-item__snippet`);
  if (snippetEl) {
    snippetEl.textContent = songSectionBlockTexts(activeSection).filter(t => t.trim() !== "").slice(0, 2).join(" / ") || "Empty slide";
  }
}

function syncSongEditorHiddenTextarea() {
  const hiddenTextarea = document.getElementById("songEditorTextarea");
  if (hiddenTextarea) {
    hiddenTextarea.value = songEditorTextFromSections(songEditorSections);
  }
}

function handleSongEditorSectionMetaChange() {
  const activeSection = songEditorSections[songEditorActiveIndex];
  if (!activeSection) return;

  const typeSelect = document.getElementById("songEditorSectionType");
  const numInput = document.getElementById("songEditorSectionNumber");
  const customInput = document.getElementById("songEditorSectionCustomLabel");

  if (!typeSelect || !numInput || !customInput) return;

  let label = "";
  if (typeSelect.value === "Custom") {
    customInput.style.display = "block";
    numInput.style.display = "none";
    label = customInput.value.trim();
    activeSection.kind = "custom";
  } else {
    customInput.style.display = "none";
    numInput.style.display = "block";
    const type = typeSelect.value;
    const num = numInput.value;
    label = `${type} ${num}`.trim();
    activeSection.kind = type.toLowerCase();
    activeSection.number = Number(num) || 1;
  }

  activeSection.label = label || "Untitled Section";
  markSongEditorChanged();

  const labelEl = document.querySelector(`.song-editor-slide-item[data-index="${songEditorActiveIndex}"] .song-editor-slide-item__label`);
  if (labelEl) {
    labelEl.textContent = activeSection.label;
  }

  syncSongEditorHiddenTextarea();
  if (currentWorkspaceSong) {
    currentWorkspaceSong.sections = songEditorSections;
    currentSongSectionId = activeSection.id;
    renderSongSectionPreview(activeSection);
    void syncActiveScheduledSongPresentation().catch(console.error);
  }
}

function handleSongEditorAddSection() {
  const verseCount = songEditorSections.filter(s => s.kind === "verse").length;
  const newSection = {
    id: `sec_${crypto.randomUUID().slice(0, 8)}`,
    kind: "verse",
    number: verseCount + 1,
    label: `Verse ${verseCount + 1}`,
    blocks: []
  };
  songEditorSections.splice(songEditorActiveIndex + 1, 0, newSection);
  markSongEditorChanged();
  syncSongEditorHiddenTextarea();
  renderSongEditorSlideList();
  selectSongEditorSlide(songEditorActiveIndex + 1);
}

function handleSongEditorDeleteSection() {
  if (songEditorSections.length <= 1) {
    showGnomeToast("Cannot delete the only section.");
    return;
  }
  const indexToDelete = songEditorActiveIndex;
  songEditorSections.splice(indexToDelete, 1);
  markSongEditorChanged();
  syncSongEditorHiddenTextarea();
  renderSongEditorSlideList();
  const nextIndex = Math.min(indexToDelete, songEditorSections.length - 1);
  selectSongEditorSlide(nextIndex);
}

function handleSongEditorMoveSectionUp() {
  if (songEditorActiveIndex <= 0) return;
  const idx = songEditorActiveIndex;
  const temp = songEditorSections[idx];
  songEditorSections[idx] = songEditorSections[idx - 1];
  songEditorSections[idx - 1] = temp;
  markSongEditorChanged();
  syncSongEditorHiddenTextarea();
  renderSongEditorSlideList();
  selectSongEditorSlide(idx - 1);
}

function handleSongEditorMoveSectionDown() {
  if (songEditorActiveIndex >= songEditorSections.length - 1) return;
  const idx = songEditorActiveIndex;
  const temp = songEditorSections[idx];
  songEditorSections[idx] = songEditorSections[idx + 1];
  songEditorSections[idx + 1] = temp;
  markSongEditorChanged();
  syncSongEditorHiddenTextarea();
  renderSongEditorSlideList();
  selectSongEditorSlide(idx + 1);
}

// Each suspended editor owns a detached song and the exact text, including
// unfinished arrangement syntax that cannot yet be written to the library.
function preserveSongDraft() {
  const panel = document.getElementById("songDrafts");
  if (!panel || !currentWorkspaceSong) return;
  const song = structuredClone(currentWorkspaceSong);
  const render = structuredClone(currentSongRenderState);
  const target = songLyricsEditorQueueItem;
  const values = new Map(["songEditorNumber", "songEditorFolder", "songLyricsDocument", "songArrangementOrder"]
    .map(id => [id, document.getElementById(id)?.value]));
  const row = document.createElement("div");
  const remove = () => {
    row.remove();
    panel.hidden = !panel.childElementCount;
  };
  const discard = document.createElement("button");
  discard.type = "button";
  discard.textContent = "Discard";
  discard.onclick = async () => {
    if (await showRendererConfirm("Discard this song draft?", {
      title: "Unsaved lyrics", detail: song.title, confirmLabel: "Discard",
    })) remove();
  };
  let resuming = false;
  const resume = document.createElement("button");
  resume.type = "button";
  resume.textContent = "Resume draft · " + (song.title || "Untitled Song");
  resume.onclick = async () => {
    if (resuming) return;
    resuming = true;
    resume.disabled = true;
    try {
      const draftQueueItem = mediaQueue.includes(target) ? target : null;
      if (!await openSongEditor(song, { resumeDraft: true, draftQueueItem, draftRender: render })) return;
      songLyricsEditorQueueItem = draftQueueItem;
      for (const [id, value] of values) {
        const input = document.getElementById(id);
        if (input && value !== undefined && input.value !== value) {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          if (input.tagName === "SELECT") input.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      if (songLyricsEditor) {
        songLyricsEditor.dirty = true;
        songLyricsEditor.refresh?.();
      }
      remove();
    } finally {
      resuming = false;
      resume.disabled = false;
    }
  };
  row.append(resume, discard);
  panel.append(row);
  panel.hidden = false;
}

function closeSongEditor({ preserveDraft = false } = {}) {
  if (preserveDraft && songLyricsEditor?.dirty) preserveSongDraft();
  songLyricsEditor?.dispose();
  songLyricsEditor = null;
  if (songLyricsEditorOriginal) {
    currentWorkspaceSong = songLyricsEditorOriginal.song;
    currentWorkspaceSongDeck = songLyricsEditorOriginal.deck;
    currentSongRenderState = songLyricsEditorOriginal.render;
    currentSongSectionId = songLyricsEditorOriginal.sectionId;
    currentSongSequenceEntryId = songLyricsEditorOriginal.sequenceEntryId;
    currentSongSlideId = songLyricsEditorOriginal.slideId;
    songLyricsEditorOriginal = null;
  }
  songLyricsEditorQueueItem = null;
  songEditorOpenGate.invalidate();
  markSongEditorChanged();
  document.getElementById("songEditorDrawer")?.setAttribute("hidden", "");
  restoreSongWorkspaceView();
  if (currentWorkspaceSong) {
    const activeSection =
      enabledSongSections(currentWorkspaceSong).find((s) => s.id === currentSongSectionId) ||
      currentWorkspaceSong.sections?.[0] ||
      null;
    if (activeSection) renderSongSectionPreview(activeSection);
  }
  if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();
}

async function refreshSongFolders(prefetchedFolders = null) {
  const request = songFolderQueryGate.begin();
  let loadFailed = false;
  try {
    const folders = asSongArray(
      prefetchedFolders ?? (await songsAPI.listFolders()),
    );
    if (!songFolderQueryGate.isCurrent(request)) return false;
    songFoldersCache = folders;
    if (currentSongFolderFilter !== SONG_FOLDER_ALL && currentSongFolderFilter !== SONG_FOLDER_UNFILED
        && !folders.some(folder => folder.id === currentSongFolderFilter)) {
      currentSongFolderFilter = SONG_FOLDER_ALL;
    }
  } catch (err) {
    if (!songFolderQueryGate.isCurrent(request)) return false;
    console.error("Failed to load song folders:", err);
    songFoldersCache = [];
    loadFailed = true;
  }

  const list = document.getElementById("songsFolderList");
  if (!list) return false;

  list.innerHTML = "";
  const entries = [
    { id: SONG_FOLDER_ALL, name: "All Songs", count: null },
    ...songFoldersCache.map((folder) => ({
      id: folder.id,
      name: folder.name,
      count: folder.songCount,
      virtual: folder.virtual,
    })),
  ];

  for (const entry of entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "songs-folder-item";
    row.dataset.folderId = entry.id;
    if (entry.id === currentSongFolderFilter) {
      row.classList.add("is-selected");
    }

    const label = document.createElement("span");
    label.textContent = entry.name;
    row.appendChild(label);

    if (Number.isFinite(entry.count)) {
      const count = document.createElement("span");
      count.className = "songs-folder-item__count";
      count.textContent = String(entry.count);
      row.appendChild(count);
    }

    row.addEventListener("click", () => {
      currentSongFolderFilter = entry.id;
      clearSongSelection();
      list.querySelectorAll(".songs-folder-item").forEach((el) => {
        el.classList.toggle("is-selected", el === row);
      });
      const searchInput = document.getElementById("songsSearchInput");
      void refreshSongsBrowser(searchInput?.value || "").catch(console.error);
    });

    if (entry.id !== SONG_FOLDER_ALL && !entry.virtual) {
      row.addEventListener("dragover", (event) => {
        if (!songDragSongId) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        list.querySelectorAll(".songs-folder-item--drag-over").forEach((el) => {
          if (el !== row) el.classList.remove("songs-folder-item--drag-over");
        });
        row.classList.add("songs-folder-item--drag-over");
      });
      row.addEventListener("dragleave", (event) => {
        if (
          typeof event.relatedTarget === "object" &&
          event.relatedTarget &&
          row.contains(event.relatedTarget)
        ) {
          return;
        }
        row.classList.remove("songs-folder-item--drag-over");
      });
      row.addEventListener("drop", (event) => {
        if (!songDragSongId) return;
        event.preventDefault();
        event.stopPropagation();
        row.classList.remove("songs-folder-item--drag-over");
        const songId = songDragSongId;
        clearSongDragVisualState();
        const folderId = entry.id === SONG_FOLDER_UNFILED ? null : entry.id;
        const moveRequest = songFolderMutationGate.begin(songId);
        void songsAPI
          .moveToFolder(songId, folderId)
          .then(async (updated) => {
            if (!songFolderMutationGate.owns(moveRequest, songId)) return;
            if (updated && currentWorkspaceSong?.id === songId) {
              currentWorkspaceSong = updated;
            } else if (currentWorkspaceSong?.id === songId) {
              currentWorkspaceSong.folderId = folderId;
            }
            syncSongsMoveFolderSelect(currentWorkspaceSong);
            await refreshSongFolders();
            const searchInput = document.getElementById("songsSearchInput");
            await refreshSongsBrowser(searchInput?.value || "");
            if (songFolderMutationGate.owns(moveRequest, songId)) showGnomeToast("Song moved");
          })
          .catch((err) => {
            if (!songFolderMutationGate.owns(moveRequest, songId)) return;
            console.error("Failed to move song to folder:", err);
            showGnomeToast("Failed to move song");
          });
      });
    }

    list.appendChild(row);
  }

  syncSongEditorFolderOptions();
  syncSongsMoveFolderSelect();
  syncSongsBulkMoveFolderOptions();
  if (!loadFailed) {
    loadedSongFolderLists.add(list);
  }
  return !loadFailed;
}

function readSongEditorRenderState(controlId) {
  const input = document.getElementById(controlId);
  const changes = {};
  switch (controlId) {
    case "songEditorFontInput":
      Object.assign(changes, { fontFamily: input.value, fontFamilyOverride: true });
      break;
    case "songEditorFontSizeInput":
    case "songEditorMinFontSizeInput": {
      const size = Number(input.value);
      if (!(size > 0)) break;
      const key = controlId === "songEditorFontSizeInput" ? "fontSize" : "minFontSize";
      Object.assign(changes, { [key]: size, fontSizeOverride: true });
      break;
    }
    case "songEditorAutosizeModeInput":
      Object.assign(changes, { autosizeMode: input.value, fontSizeOverride: true });
      break;
    case "songEditorTextColor":
      changes.color = readSongEditorColorInput(input, currentSongRenderState.color);
      changes.colorOverride = true;
      break;
    case "songEditorBackgroundColor":
      changes.backgroundColor = readSongEditorColorInput(input, currentSongRenderState.backgroundColor);
      changes.backgroundColorOverride = true;
      break;
    case "songEditorTransitionEffect":
    case "songEditorTransitionDuration":
      changes.transition = readSlideTransitionControls(
        "songEditorTransitionEffect", "songEditorTransitionDuration", { allowInherit: true },
      );
      break;
  }
  const state = mergeSongRenderState(currentSongRenderState, changes);

  const isEditing = document.getElementById("songEditorDrawer")?.hidden === false;
  if (isEditing) {
    currentSongRenderState = state;
    syncCurrentWorkspaceSongDefaultRender();
    if (songLyricsEditor) {
      songLyricsEditor.refresh();
    }
    void syncActiveScheduledSongPresentation().catch(console.error);
  }

  return state;
}

function syncSongEditorRenderControls(render = currentSongRenderState) {
  const fontInput = document.getElementById("songEditorFontInput");
  const fontSizeInput = document.getElementById("songEditorFontSizeInput");
  const autosizeModeInput = document.getElementById("songEditorAutosizeModeInput");
  const minFontSizeInput = document.getElementById("songEditorMinFontSizeInput");
  const textColorInput = document.getElementById("songEditorTextColor");
  const backgroundColorInput = document.getElementById("songEditorBackgroundColor");

  syncSongEditorFontInput(fontInput, render.fontFamily || DEFAULT_SONG_RENDER.fontFamily);
  if (fontSizeInput) fontSizeInput.value = render.fontSize || DEFAULT_SONG_RENDER.fontSize;
  if (autosizeModeInput) autosizeModeInput.value = render.autosizeMode || DEFAULT_SONG_RENDER.autosizeMode;
  if (minFontSizeInput) minFontSizeInput.value = render.minFontSize || DEFAULT_SONG_RENDER.minFontSize;

  syncSongEditorColorInput(textColorInput, render.color, DEFAULT_SONG_RENDER.color);
  syncSongEditorColorInput(backgroundColorInput, render.backgroundColor, DEFAULT_SONG_RENDER.backgroundColor);
  syncSlideTransitionControls(
    "songEditorTransitionEffect",
    "songEditorTransitionDuration",
    render.transition,
    { allowInherit: true },
  );
  syncSongBackgroundLabel(render.backgroundPath || "");
}

function syncSongBackgroundLabel(filePath = currentSongRenderState.backgroundPath) {
  const label = document.getElementById("songEditorBackgroundLabel");
  if (!label) return;
  label.title = filePath;
  label.textContent = filePath ? queueBasename(filePath) : "No background selected";
}

function syncCurrentWorkspaceSongDefaultRender() {
  if (!currentWorkspaceSong) return;
  currentWorkspaceSong.defaultRender = songDefaultRenderFromRender(currentSongRenderState);
  if (currentWorkspaceSongDeck) {
    currentWorkspaceSongDeck = songDeckDocumentFromSongDocument(
      document.getElementById("songEditorDrawer")?.hidden === false
        ? currentWorkspaceSong
        : currentWorkspaceSongDeck,
      currentSongRenderState,
    );
  }
}

function currentWorkspaceSongSequenceEntries() {
  const arrangedEntries = arrangementSequenceEntries(currentWorkspaceSong);
  if (
    !currentSongSectionId ||
    arrangedEntries.some(
      (entry) => entry.enabled !== false && entry.sectionId === currentSongSectionId,
    )
  ) {
    return arrangedEntries;
  }
  return (currentWorkspaceSong?.sections || [])
    .map((section, index) => (
      section?.id
        ? { id: `workspace_${index}_${section.id}`, sectionId: section.id, enabled: true }
        : null
    ))
    .filter(Boolean);
}

function flushSongEditorStateForSave() {
  const slideTextarea = document.getElementById("songEditorSlideTextarea");
  const activeSection = songEditorSections[songEditorActiveIndex];
  if (slideTextarea && activeSection) {
    handleSongEditorCanvasTextInput(slideTextarea);
  }
  if (songLyricsEditor) {
    Object.assign(currentSongRenderState, {
      copyright: currentWorkspaceSong.metadata?.copyright || "",
      ccliNumber: currentWorkspaceSong.metadata?.ccliNumber || null,
      oneLicense: currentWorkspaceSong.metadata?.oneLicense || null,
    });
  }
  if (currentWorkspaceSong) {
    currentWorkspaceSong.sections = songEditorSections;
  }
  syncCurrentWorkspaceSongDefaultRender();
  return currentSongRenderState;
}

function currentSongPresentationItem() {
  if (!currentWorkspaceSongDeck && !currentWorkspaceSong) return null;
  const item = buildSongQueueEntryFromDeck({
    deck: currentWorkspaceSongDeck || currentWorkspaceSong,
    render: {
      ...currentSongRenderState,
      currentSectionId: currentSongSectionId,
      currentSlideId: currentSongSlideId,
      currentSequenceEntryId: currentSongSequenceEntryId,
    },
    currentSectionId: currentSongSectionId,
  });
  if (!item) return null;
  item.currentSlideId = currentSongSlideId;
  item.currentSequenceEntryId = currentSongSequenceEntryId;
  item.render.currentSlideId = currentSongSlideId;
  item.render.currentSequenceEntryId = currentSongSequenceEntryId;
  if (currentSongQueueItem?.itemTheme) {
    item.itemTheme = normalizeItemTheme(currentSongQueueItem.itemTheme);
  }
  const outputSize = selectedBiblePreviewOutputSize("dspSelct");
  item.render.outputRole = "audience";
  item.render.outputSize = outputSize;
  item.resolvedTheme = resolvedThemeForItem(item, "song", "audience", outputSize);
  item.sequence.currentSequenceEntryId = currentSongSequenceEntryId;
  return item;
}

function songItemForAudienceResolution(item) {
  if (!item) return null;
  const outputSize = selectedBiblePreviewOutputSize("dspSelct");
  const render = songRenderFromItem(item);
  let resolvedTheme = resolvedThemeForItem(item, "song", "audience", outputSize);
  if (resolvedTheme) {
    resolvedTheme = {
      ...resolvedTheme,
      typography: {
        ...resolvedTheme.typography,
        ...(render.colorOverride ? { color: render.color, fontColor: render.color } : {}),
        ...(render.fontFamilyOverride ? { fontFamily: render.fontFamily } : {}),
        ...(render.fontSizeOverride ? { fontSize: render.fontSize, autosizeMode: render.autosizeMode,
          minFontSize: render.minFontSize } : {}),
      },
      ...(render.backgroundColorOverride || render.backgroundPathOverride ? {
        canvas: { ...resolvedTheme.canvas, background: {
          type: render.backgroundPath ? (/\.(mp4|m4v|webm|mov|mkv)$/i.test(render.backgroundPath) ? "video" : "image") : "color",
          color: render.backgroundColor, path: render.backgroundPath || "",
        } },
      } : {}),
    };
  }
  return {
    ...item,
    render: {
      ...(item.render || {}),
      outputRole: "audience",
      outputSize,
    },
    resolvedTheme,
  };
}

function songItemForLowerThirdResolution(item) {
  if (!item) return null;
  const outputSize = selectedBiblePreviewOutputSize("lowerThirdDspSelct");
  const baseResolvedTheme = resolvedThemeForItem(item, "song", "lowerThird", outputSize);
  const resolvedTheme = baseResolvedTheme
    ? {
        ...baseResolvedTheme,
        typography: {
          ...(baseResolvedTheme.typography || {}),
          maxLines: 2,
        },
      }
    : null;
  return {
    ...item,
    render: {
      ...(item.render || {}),
      outputRole: "lowerThird",
      outputSize,
      fontFamily:
        bibleDesignerState.lowerThirdFontFamily ||
        bibleDesignerState.fontFamily ||
        item.render?.fontFamily,
      fontSize:
        bibleDesignerState.lowerThirdFontSize ||
        bibleDesignerState.fontSize ||
        item.render?.fontSize,
      minFontSize: bibleDesignerState.minFontSize || SCRIPTURE_MIN_BODY_FONT_SIZE,
      lineHeight: SCRIPTURE_LINE_HEIGHT,
      maxLines: 2,
    },
    resolvedTheme,
    chunking: {
      mode: "autoFit",
      avoidOrphans: true,
      spacerBreaks: true,
    },
  };
}

function songPresentationSourceId(item) {
  return (
    item?.deckSnapshot?.id ||
    item?.songSnapshot?.id ||
    item?.source?.songId ||
    parseSongQueuePath(item?.path) ||
    null
  );
}

let songShowNowSourceId = null;

function markSongShowNowPresentation(item) {
  const sourceId = songPresentationSourceId(item);
  setOutputState({ liveTextTitle: item?.name || item?.deckSnapshot?.title || item?.songSnapshot?.title || "" });
  setOutputState({ songShowNowModeActive: Boolean(sourceId) });
  songShowNowSourceId = sourceId;
  syncSlidesShowNowButton();
}

function clearSongShowNowPresentation() {
  setOutputState({ songShowNowModeActive: false });
  songShowNowSourceId = null;
  syncSlidesShowNowButton();
}

function isCurrentWorkspaceSongShownNow() {
  return Boolean(
    songShowNowModeActive &&
      currentWorkspaceSong &&
      songShowNowSourceId &&
      currentWorkspaceSong.id === songShowNowSourceId
  );
}

function isCurrentWorkspaceSongLive() {
  if (!hasLiveAudienceTextPresentation("song")) return false;
  const liveIndex = currentQueueIndex;
  if (liveIndex >= 0 && liveIndex < mediaQueue.length) {
    const liveItem = mediaQueue[liveIndex];
    if (isQueueItemSong(liveItem)) {
      return currentSongQueueItem === liveItem;
    }
  }
  if (!isCurrentWorkspaceSongShownNow()) return false;
  return !currentSongQueueItem || !mediaQueue.includes(currentSongQueueItem);
}

async function loadSongItemIntoWorkspace(item, token) {
  if (typeof token === "number" && !isCurrentPreviewLoad(token)) return false;
  const workspaceIdentity = {
    queueItem: item || null,
    currentSlideId: item?.currentSlideId || item?.render?.currentSlideId || null,
    currentSequenceEntryId:
      item?.currentSequenceEntryId ||
      item?.sequence?.currentSequenceEntryId ||
      item?.render?.currentSequenceEntryId ||
      null,
  };
  if (item?.deckSnapshot) {
    const deck = normalizeSlideDeck(item.deckSnapshot);
    const songSnapshot = deckToTransientSong(deck);
    if (!songSnapshot) return false;
    if (typeof token === "number" && !isCurrentPreviewLoad(token)) return false;
    // Audience output resolves directly from the scheduled item, not from the
    // workspace globals populated below. Keep legacy deck-backed entries
    // renderable even when they were saved without a parallel song snapshot.
    item.deckSnapshot = deck;
    item.songSnapshot = songSnapshot;
    const itemRender = songRenderFromItem({
      ...item,
      songSnapshot,
    });
    const render = mergeSongRenderState(songRenderStateFromSongDocument(deck), itemRender);
    return (await loadSongIntoWorkspace(deck, {
      ...workspaceIdentity,
      render,
      currentSectionId: itemRender.currentSectionId || item?.source?.pageId || null,
      previewLoadToken: token,
    })) !== false;
  }
  if (item?.songSnapshot) {
    const sourceDocument = item.songSnapshot;
    const songSnapshot = transientSongFromSongDocument(sourceDocument);
    if (!songSnapshot) return false;
    if (typeof token === "number" && !isCurrentPreviewLoad(token)) return false;
    // Some older projects stored a deck document in songSnapshot. Normalize
    // the runtime field so the audience resolver always receives ems.song.v1.
    item.songSnapshot = songSnapshot;
    const itemRender = songRenderFromItem({ ...item, songSnapshot });
    return (await loadSongIntoWorkspace(sourceDocument, {
      ...workspaceIdentity,
      render: itemRender,
      currentSectionId: itemRender.currentSectionId || null,
      previewLoadToken: token,
    })) !== false;
  }
  const librarySongId = item?.source?.songId || parseSongQueuePath(item?.path);
  if (librarySongId) {
    const song = await songsAPI.get(librarySongId);
    if (typeof token === "number" && !isCurrentPreviewLoad(token)) return false;
    const songSnapshot = transientSongFromSongDocument(song);
    if (!songSnapshot) return false;
    // Reference-only schedule entries can still occur in legacy/autosaved
    // projects. Loading one used to populate only the operator workspace;
    // createMediaWindow later resolved the untouched queue item, found no
    // snapshot, and sent no text or background at all to the audience window.
    item.songSnapshot = songSnapshot;
    if (isSlideDeckDocument(song)) {
      item.deckSnapshot = normalizeSlideDeck(song);
    }
    item.source = {
      ...(item.source && typeof item.source === "object" ? item.source : {}),
      kind: item.source?.kind || "library",
      songId: librarySongId,
    };
    const itemRender = songRenderFromItem({ ...item, songSnapshot });
    const render = mergeSongRenderState(songRenderStateFromSongDocument(song), itemRender);
    return (await loadSongIntoWorkspace(song, {
      ...workspaceIdentity,
      render,
      currentSectionId: itemRender.currentSectionId || null,
      previewLoadToken: token,
    })) !== false;
  }
  return false;
}

function queueItemDeckId(item) {
  if (!item || typeof item !== "object") return null;
  return (
    item.deckSnapshot?.id ||
    item.source?.deckId ||
    parseDeckQueuePath(item.path) ||
    null
  );
}

function queueItemMatchesDeck(item, deck) {
  const itemDeckId = queueItemDeckId(item);
  return Boolean(deck?.id && itemDeckId && itemDeckId === deck.id);
}

function normalizedCssUnit(value, fallback) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.endsWith("%")) {
      const pct = Number.parseFloat(trimmed.slice(0, -1));
      return Number.isFinite(pct) ? pct / 100 : fallback;
    }
    if (/px$/i.test(trimmed)) return fallback;
    const numeric = Number.parseFloat(trimmed);
    if (Number.isFinite(numeric)) return numeric > 1 ? numeric / 100 : numeric;
    return fallback;
  }
  if (Number.isFinite(value)) return value > 1 ? value / 100 : value;
  return fallback;
}

function frameFromSongTextBoxPosition(position = {}) {
  const fallback = DEFAULT_TEXT_FRAME;
  return normalizeSlideTextObjectFrame({
    x: normalizedCssUnit(position.left, fallback.x),
    y: normalizedCssUnit(position.top, fallback.y),
    width: normalizedCssUnit(position.width, fallback.width),
    height: normalizedCssUnit(position.height, fallback.height),
  });
}

function blocksClone(blocks, fallbackText = "") {
  const source = Array.isArray(blocks) && blocks.length
    ? blocks
    : textToSegmentsBlocks(fallbackText);
  try {
    return structuredClone(source);
  } catch {
    return JSON.parse(JSON.stringify(source));
  }
}

function compactStyle(style) {
  return Object.fromEntries(
    Object.entries(style || {}).filter(([, value]) => value !== undefined && value !== null),
  );
}

function deckObjectFromSongPresentation(object, { fallbackText = "", sectionId = "", pageIndex = 0, objectIndex = 0 } = {}) {
  const hasImage = object?.kind === "image" || (object?.image && typeof object.image === "object");
  const hasShape = object?.kind === "shape" || (object?.shape && typeof object.shape === "object");
  const kind = hasImage ? "image" : hasShape ? "shape" : "text";
  const base = {
    id: object?.id || `obj_${sectionId || pageIndex}_${objectIndex}`,
    kind,
    frame: frameFromSongTextBoxPosition(object?.textBoxPosition || {}),
    zIndex: Number.isFinite(object?.zIndex) ? object.zIndex : objectIndex + 1,
    opacity: Number.isFinite(object?.opacity) ? object.opacity : 1,
  };

  if (kind === "image") {
    const image = object?.image && typeof object.image === "object" ? object.image : {};
    return {
      ...base,
      image: {
        path: typeof image.path === "string" ? image.path : "",
        ...(image.assetId ? { assetId: String(image.assetId) } : {}),
        fit: image.fit === "cover" || image.fit === "fill" ? image.fit : "contain",
      },
    };
  }

  if (kind === "shape") {
    const shape = object?.shape && typeof object.shape === "object" ? object.shape : {};
    return {
      ...base,
      shape: {
        type: shape.type === "ellipse" || shape.type === "line" ? shape.type : "rect",
        fill: shape.fill || "#ffffff",
        ...(shape.stroke ? { stroke: shape.stroke } : {}),
        strokeWidth: Number.isFinite(shape.strokeWidth) ? shape.strokeWidth : 0,
        radius: Number.isFinite(shape.radius) ? shape.radius : 0,
      },
    };
  }

  return {
    ...base,
    role: "body",
    autofit: object?.autofit || "fit",
    style: compactStyle({
      color: object?.color,
      fontFamily: object?.fontFamily,
      fontSize: Number.isFinite(Number(object?.fontSize)) ? Number(object.fontSize) : undefined,
      minFontSize: Number.isFinite(Number(object?.minFontSize)) ? Number(object.minFontSize) : undefined,
      align: object?.align,
      verticalAlign: object?.verticalAlign,
      fontWeight: object?.fontWeight,
      fontStyle: object?.fontStyle,
      textDecoration: object?.textDecoration,
      lineHeight: Number.isFinite(Number(object?.lineHeight)) ? Number(object.lineHeight) : undefined,
    }),
    ...(object?.background && typeof object.background === "object"
      ? { background: { ...object.background } }
      : {}),
    blocks: blocksClone(object?.blocks, fallbackText),
  };
}

function deckFromSongQueueItem(item) {
  const song = item?.songSnapshot ? normalizeToSongAST(item.songSnapshot) : null;
  if (!song?.sections?.length) return null;
  const render = {
    ...(song.defaultRender && typeof song.defaultRender === "object" ? song.defaultRender : {}),
    ...(item.render && typeof item.render === "object" ? item.render : {}),
  };
  const theme = {
    ...DEFAULT_DECK_THEME,
    ...(render.fontFamily ? { fontFamily: render.fontFamily } : {}),
    ...(Number.isFinite(Number(render.fontSize)) ? { fontSize: Number(render.fontSize) } : {}),
    ...(render.color ? { textColor: render.color } : {}),
    ...(render.backgroundColor ? { backgroundColor: render.backgroundColor } : {}),
  };
  const pages = song.sections.map((section, index) => {
    const fallbackText = blocksToText(section.blocks || []);
    const sectionObjects = Array.isArray(section.slideObjects) && section.slideObjects.length
      ? section.slideObjects
      : Array.isArray(section.slideTextObjects) && section.slideTextObjects.length
        ? section.slideTextObjects
        : null;
    const objects = sectionObjects
      ? sectionObjects.map((object, objectIndex) => deckObjectFromSongPresentation(object, {
          fallbackText,
          sectionId: section.id,
          pageIndex: index,
          objectIndex,
        }))
      : [createTextObject({ text: fallbackText })];
    return {
      id: section.id || `page_${index + 1}`,
      label: section.label || `Page ${index + 1}`,
      durationMs: 0,
      autoAdvance: false,
      background: {
        type: "color",
        color: theme.backgroundColor || DEFAULT_DECK_THEME.backgroundColor,
      },
      notes: "",
      objects,
    };
  });
  return normalizeSlideDeck({
    id: queueItemDeckId(item) || song.id,
    title: item?.name || song.title || "Slide Deck",
    folderId: null,
    theme,
    pages,
  });
}

function deckFromQueueItem(item) {
  if (!isQueueItemDeck(item)) return null;
  const snapshot = item?.deckSnapshot ? normalizeSlideDeck(item.deckSnapshot) : null;
  return snapshot || deckFromSongQueueItem(item);
}

async function loadDeckQueueItemIntoWorkspace(item, token) {
  const deck = deckFromQueueItem(item);
  if (!deck) return false;
  if (typeof token === "number" && !isCurrentPreviewLoad(token)) return false;
  const pageId =
    item?.render?.currentSectionId ||
    item?.source?.pageId ||
    deck.pages?.[0]?.id ||
    null;
  currentSongQueueItem = item || null;
  currentWorkspaceSongDeck = deck;
  currentWorkspaceSong = item?.songSnapshot || deckToTransientSong(deck);
  currentSongRenderState = mergeSongRenderState(
    DEFAULT_SONG_RENDER,
    item?.render || deckDefaultRender(deck),
  );
  currentSongSectionId = pageId;
  loadDeckIntoWorkspace(deck, {
    pageId,
    queueItem: item || null,
    documentType: item?.type === "song" ? SONG_DECK_DOCUMENT_TYPE : "deck",
  });
  return true;
}

async function loadSongIntoWorkspace(song, opts = {}) {
  const libraryIntentRequest = opts.libraryIntentRequest || null;
  if (libraryIntentRequest && !songLibraryIntentGate.isCurrent(libraryIntentRequest)) {
    return false;
  }
  if (
    typeof opts.previewLoadToken === "number" &&
    !isCurrentPreviewLoad(opts.previewLoadToken)
  ) {
    return false;
  }
  const isSaveReload = opts.isSaveReload === true;
  if (!libraryIntentRequest && !isSaveReload) songLibraryIntentGate.invalidate();
  if (!isSaveReload) songEditorSaveGate.invalidate();
  songEditorOpenGate.invalidate();
  const sourceDocument = song || null;
  const loadRequest = songWorkspaceLoadGate.begin(sourceDocument);
  const stagedWorkspaceSongDeck = sourceDocument
    ? songDeckDocumentFromSongDocument(sourceDocument, opts.render || songRenderStateFromSongDocument(sourceDocument))
    : null;
  const stagedWorkspaceSong = stagedWorkspaceSongDeck
    ? transientSongFromSongDocument(stagedWorkspaceSongDeck)
    : null;
  const renderOverrides = opts.render
    ? structuredClone(opts.render)
    : sourceDocument
      ? songRenderStateFromSongDocument(sourceDocument)
      : null;
  const stillOwnsWorkspace = () =>
    opts.isCurrent?.() !== false &&
    songWorkspaceLoadGate.owns(loadRequest, sourceDocument) &&
    (!libraryIntentRequest || songLibraryIntentGate.isCurrent(libraryIntentRequest)) &&
    (typeof opts.previewLoadToken !== "number" || isCurrentPreviewLoad(opts.previewLoadToken));

  let inLibrary = false;
  if (stagedWorkspaceSong) {
    inLibrary = await checkIfSongInLibrary(stagedWorkspaceSong.id);
    if (!stillOwnsWorkspace()) return false;
  }

  // Commit the workspace as one transaction. Nothing above this point mutates
  // the active song, so a cancelled preview load cannot leave half of its
  // identity or render state behind when a video or newer item takes over.
  if (songLyricsEditor?.dirty) preserveSongDraft();
  songLyricsEditor?.dispose();
  songLyricsEditor = null;
  songLyricsEditorOriginal = null;
  songLyricsEditorQueueItem = null;
  const previousSongId = currentWorkspaceSong?.id || null;
  currentWorkspaceSongDeck = stagedWorkspaceSongDeck;
  currentWorkspaceSong = stagedWorkspaceSong;
  if ((!song || previousSongId !== currentWorkspaceSong?.id) && typeof closeSongSlidesOverview === "function") {
    closeSongSlidesOverview({ restoreFocus: false });
  }
  document.querySelectorAll("#songsList .songs-list-item").forEach((el) => {
    el.classList.toggle(
      "is-selected",
      Boolean(currentWorkspaceSong?.id && el.dataset.songId === currentWorkspaceSong.id),
    );
  });
  if (renderOverrides) {
    currentSongRenderState = mergeSongRenderState(currentSongRenderState, renderOverrides);
  }
  if (Object.prototype.hasOwnProperty.call(opts, "queueItem")) {
    currentSongQueueItem = opts.queueItem || null;
  }
  if (Object.prototype.hasOwnProperty.call(opts, "currentSlideId")) {
    currentSongSlideId = opts.currentSlideId || null;
  }
  if (Object.prototype.hasOwnProperty.call(opts, "currentSequenceEntryId")) {
    currentSongSequenceEntryId = opts.currentSequenceEntryId || null;
  }
  if (Object.prototype.hasOwnProperty.call(opts, "currentSectionId")) {
    currentSongSectionId = opts.currentSectionId || null;
  }

  const nextLowerThirdSongId = currentWorkspaceSong?.id || "";
  if (
    songLowerThirdState.sourceKey &&
    !songLowerThirdState.sourceKey.startsWith(`${nextLowerThirdSongId}\u0000`)
  ) {
    songLowerThirdState.sourceKey = nextLowerThirdSongId
      ? `${nextLowerThirdSongId}\u0000`
      : "";
    songLowerThirdState.sectionId = "";
    songLowerThirdState.sourceText = "";
    songLowerThirdState.layoutKey = "";
    songLowerThirdState.segments = [];
    songLowerThirdState.index = 0;
    document.getElementById("songLowerThirdCueList")?.replaceChildren();
    document.getElementById("songLowerThirdPreviewText")?.replaceChildren();
    document.getElementById("songLowerThirdPreviewReference")?.replaceChildren();
    document
      .getElementById("songLowerThirdPreviewRender")
      ?.classList.remove("is-operator-cued", "is-operator-live");
    markSongAudiencePreviewSelection({ text: "", blockIds: [] });
  }

  const launcher = document.getElementById("songsLauncher");
  const slide = document.getElementById("songsPreviewSlide");
  if (launcher && slide) {
    if (currentWorkspaceSong) {
      launcher.hidden = true;
      slide.hidden = false;
    } else {
      launcher.hidden = false;
      slide.hidden = true;
    }
  }

  if (!song) {
    document.getElementById("songsWorkspaceTitle").textContent = "Select a Song";
    document.getElementById("songsShowNowBtn").disabled = true;
    document.getElementById("songsAddScheduleBtn").disabled = true;
    document.getElementById("songsEditBtn").disabled = true;
    document.getElementById("songsDeleteBtn").disabled = true;
    const saveToLibraryBtn = document.getElementById("songsSaveToLibraryBtn");
    if (saveToLibraryBtn) {
      saveToLibraryBtn.disabled = true;
      saveToLibraryBtn.hidden = true;
    }
    document.getElementById("songEditorDrawer")?.setAttribute("hidden", "");
    document.getElementById("songArrangementStrip").innerHTML = "";
    const prevBtn = document.getElementById("songPrevSecBtn");
    const nextBtn = document.getElementById("songNextSecBtn");
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (slide) slide.innerHTML = "";
    syncSongOperatorPreviewState();
    currentSongSectionId = null;
    currentSongSequenceEntryId = null;
    currentSongSlideId = null;
    currentSongQueueItem = null;
    currentWorkspaceSongDeck = null;
    syncSongsMoveFolderSelect(null);
    syncSongLowerThirdForSection(null);
    if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();
    return true;
  }

  const saveToLibraryBtn = document.getElementById("songsSaveToLibraryBtn");
  if (saveToLibraryBtn) {
    saveToLibraryBtn.hidden = inLibrary;
    saveToLibraryBtn.disabled = inLibrary;
  }

  document.getElementById("songsWorkspaceTitle").textContent = currentWorkspaceSong.title;
  document.getElementById("songsShowNowBtn").disabled = false;
  document.getElementById("songsAddScheduleBtn").disabled = false;
  document.getElementById("songsEditBtn").disabled = false;
  document.getElementById("songsDeleteBtn").disabled = !inLibrary;
  document.getElementById("songEditorDrawer")?.setAttribute("hidden", "");
  syncSongsMoveFolderSelect(currentWorkspaceSongDeck || currentWorkspaceSong, inLibrary);

  const enabledSections = currentSongEnabledSections();
  if (!currentSongSectionId || !enabledSections.some((s) => s.id === currentSongSectionId)) {
    currentSongSectionId = enabledSections[0]?.id || currentWorkspaceSong.sections?.[0]?.id || null;
  }
  syncCurrentSongSequenceEntry();
  const initialPresentation = currentResolvedSongPresentation();
  const initialUnit =
    initialPresentation?.resolvedPresentation?.slides?.find(
      (unit) => unit.slideId === currentSongSlideId,
    ) ||
    initialPresentation?.resolvedPresentation?.slides?.find(
      (unit) => unit.sequenceEntryId === currentSongSequenceEntryId,
    ) ||
    initialPresentation?.activeUnit;
  currentSongSlideId = initialUnit?.slideId || null;
  currentSongSequenceEntryId =
    initialUnit?.sequenceEntryId || currentSongSequenceEntryId;

  const strip = document.getElementById("songArrangementStrip");
  if (strip) {
    strip.innerHTML = "";
    currentSongSequenceItems().forEach(({ section, entryId }, index) => {
      const chip = document.createElement("button");
      chip.className = "pill-button";
      chip.type = "button";
      chip.textContent = section.label || `Slide ${index + 1}`;
      chip.dataset.sectionId = section.id;
      chip.dataset.sequenceEntryId = entryId;
      if (entryId === currentSongSequenceEntryId) {
        chip.classList.add("primary-action");
      }
      chip.addEventListener("click", () => {
        void selectSongSection(section.id, { sequenceEntryId: entryId }).catch(console.error);
      });
      strip.appendChild(chip);
    });
  }

  const activeSection = currentSongActiveSection();
  if (activeSection) {
    renderSongSectionPreview(activeSection);
    syncCurrentSongQueueItemSection(activeSection.id);
  }
  updateSongNavButtonsState();
  if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();
  return true;
}

const songSlidesOverview = createSongSlidesOverviewController({
  getElements: () => ({
    overlay: document.getElementById("songSlidesOverviewOverlay"),
    grid: document.getElementById("songSlidesOverviewGrid"),
    title: document.getElementById("songSlidesOverviewTitle"),
    meta: document.getElementById("songSlidesOverviewMeta"),
    closeBtn: document.getElementById("songSlidesOverviewCloseBtn"),
    toggleBtn: document.getElementById("songAllSlidesBtn"),
    editorDrawer: document.getElementById("songEditorDrawer"),
  }),
  getPresentationData: () => {
    if (!currentWorkspaceSong) return null;
    const baseItem = songItemForAudienceResolution(currentSongPresentationItem());
    const resolved = resolvedSongPresentation(baseItem);
    const slides = resolved?.resolvedPresentation?.slides || [];
    const songLive = hasLiveAudienceTextPresentation("song");
    const liveSlideId = songLive
      ? lastAudienceSongTextMessage?.resolvedUnit?.slideId || lastAudienceSongTextMessage?.slideId || null
      : null;
    const fontFamilies = [
      baseItem?.resolvedTheme?.typography?.fontFamily,
      currentSongRenderState?.fontFamily,
    ].filter(Boolean);
    return {
      songTitle: currentWorkspaceSong.title || "All Slides",
      slides,
      activeSlideId: currentSongSlideId || resolved?.activeUnit?.slideId || null,
      fontFamilies,
      messageForSlide: (slide) => {
        if (!slide || !baseItem) return null;
        return resolvedSongPresentation({
          ...baseItem,
          currentSlideId: slide.slideId,
          currentSequenceEntryId: slide.sequenceEntryId,
          render: {
            ...(baseItem.render || {}),
            currentSectionId: slide.sectionId,
            currentSlideId: slide.slideId,
            currentSequenceEntryId: slide.sequenceEntryId,
          },
        })?.message || null;
      },
      isLiveSlide: (slide, message) => {
        if (!songLive || !message) return false;
        if (liveSlideId && slide?.slideId !== liveSlideId) return false;
        return resolvedPreviewMessagesMatch(lastAudienceSongTextMessage, message);
      },
    };
  },
  onSelectSlide: (slide) => {
    void selectSongSection(slide.sectionId, {
      sequenceEntryId: slide.sequenceEntryId,
      slideId: slide.slideId,
    }).catch(console.error);
  },
});

function openSongSlidesOverview() {
  return songSlidesOverview.open();
}

function closeSongSlidesOverview(opts) {
  return songSlidesOverview.close(opts);
}

function toggleSongSlidesOverview() {
  return songSlidesOverview.toggle();
}

function isSongSlidesOverviewOpen() {
  return songSlidesOverview.isOpen();
}

function syncSongSlidesOverview() {
  return songSlidesOverview.refresh();
}

function updateSongNavButtonsState() {
  const prevBtn = document.getElementById("songPrevSecBtn");
  const nextBtn = document.getElementById("songNextSecBtn");
  if (!prevBtn || !nextBtn || !currentWorkspaceSong) {
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();
    return;
  }
  const slides = currentResolvedSongPresentation()?.resolvedPresentation?.slides || [];
  if (slides.length <= 1) {
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();
    return;
  }
  const currentIndex = slides.findIndex((item) => item.slideId === currentSongSlideId);
  prevBtn.disabled = currentIndex <= 0;
  nextBtn.disabled = currentIndex >= slides.length - 1 || currentIndex === -1;
  if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();
}

function navigateSongSection(direction) {
  if (!currentWorkspaceSong) return;
  const slides = currentResolvedSongPresentation()?.resolvedPresentation?.slides || [];
  if (slides.length === 0) return;
  const currentIndex = slides.findIndex((item) => item.slideId === currentSongSlideId);
  if (currentIndex === -1) return;
  const nextIndex = currentIndex + direction;
  if (nextIndex >= 0 && nextIndex < slides.length) {
    const nextItem = slides[nextIndex];
    void selectSongSection(nextItem.sectionId, {
      sequenceEntryId: nextItem.sequenceEntryId,
      slideId: nextItem.slideId,
    }).catch(console.error);
  }
}

async function renderSongSectionPreview(section) {
  if (songLyricsEditor) {
    songLyricsEditor.refresh();
    return;
  }
  try {
  const renderToken = ++songPreviewRenderToken;
  const isEditing = document.getElementById("songEditorDrawer")?.hidden === false;
  const targetId = isEditing ? "songEditorLivePreviewSlide" : "songsPreviewSlide";
  const preview = document.getElementById(targetId);
  if (!preview || !section || !currentWorkspaceSong) return;
  currentSongSectionId = section.id;
  const targetItem = songItemForAudienceResolution(currentSongPresentationItem());
  await waitForTextFonts(
    [
      targetItem?.resolvedTheme?.typography?.fontFamily,
      currentSongRenderState.fontFamily,
    ],
    {
      documentRef: globalThis.document,
      sample: currentWorkspaceSong.title || "EMS",
      fontSize:
        targetItem?.resolvedTheme?.typography?.fontSize ||
        currentSongRenderState.fontSize,
    },
  );
  if (renderToken !== songPreviewRenderToken) return;

  let presentation = currentResolvedSongPresentation();
  if (
    presentation?.activeUnit?.sectionId &&
    presentation.activeUnit.sectionId !== section.id
  ) {
    currentSongSlideId = null;
    currentSongSequenceEntryId =
      currentSongSequenceItems().find((item) => item.section.id === section.id)?.entryId ||
      currentSongSequenceEntryId;
    presentation = currentResolvedSongPresentation();
  }
  const message = presentation?.message;
  if (!message) return;
  currentSongSlideId = presentation.activeUnit?.slideId || currentSongSlideId;
  currentSongSequenceEntryId =
    presentation.activeUnit?.sequenceEntryId || currentSongSequenceEntryId;

  preview.style.backgroundColor = message.backgroundColor || "#000000";
  const outputFontSize = Number(message.fontSize) || DEFAULT_SONG_RENDER.fontSize;
  const fittedStage = isEditing ? null : layoutSongPreviewStage(preview);
  const previewRect = preview.getBoundingClientRect?.() || {};
  const previewWidth =
    fittedStage?.width ||
    preview.clientWidth ||
    previewRect.width ||
    preview.parentElement?.clientWidth ||
    0;
  if (!previewWidth && !isEditing && isSongsWorkspaceVisible()) {
    scheduleSongPreviewRerender();
  }
  const scaledPreviewFontSize = Math.max(
    12,
    outputFontSize *
      Math.max(previewWidth || 1280, 1) /
      (fittedStage?.outputSize?.width || selectedBiblePreviewOutputSize("dspSelct").width),
  );
  preview.style.setProperty('--base-font-size', outputFontSize);
  preview.style.setProperty('--song-preview-font-size', `${scaledPreviewFontSize}px`);
  if (message.fontFamily) {
    preview.style.setProperty('--font-family', songFontFamilyCSS(message.fontFamily));
  }
  renderResolvedSongMessageIntoPreview(preview, message, { fontSize: scaledPreviewFontSize });
  applyOperatorSelectionContrast(preview, message);
  if (!isEditing) syncSongOperatorPreviewState(message);

  if (isEditing) {
    syncSongEditorWorkspaceStyles(message);
  } else {
    updateSongArrangementSelection();
  }
  syncSongLowerThirdForSection(section);
  } catch (err) {
    console.error(err);
  }
}

function songLowerThirdCueKey(index = songLowerThirdState.index) {
  return `${currentWorkspaceSong?.id || "song"}\u0000${songLowerThirdState.sectionId}\u0000${index}`;
}

function syncSongLowerThirdForSection(section = currentSongActiveSection(), { rebuild = false } = {}) {
  const panel = document.getElementById("songLowerThirdPanel");
  if (!panel) return;
  const lowerThirdEnabled = isBibleLowerThirdFeatureEnabled();
  panel.hidden = !currentWorkspaceSong || !lowerThirdEnabled;
  panel.setAttribute("aria-hidden", panel.hidden ? "true" : "false");
  if (!lowerThirdEnabled || !currentWorkspaceSong || !section) {
    songLowerThirdState.sourceKey = "";
    songLowerThirdState.sectionId = "";
    songLowerThirdState.sourceText = "";
    songLowerThirdState.layoutKey = "";
    songLowerThirdState.segments = [];
    songLowerThirdState.index = 0;
    renderSongLowerThirdControls();
    return;
  }
  const resolved = resolvedSongPresentation(
    songItemForLowerThirdResolution(currentSongPresentationItem()),
  );
  const presentation = resolved?.resolvedPresentation;
  const sectionSlides = (presentation?.slides || []).filter(
    (slide) =>
      slide.sequenceEntryId === currentSongSequenceEntryId ||
      (!currentSongSequenceEntryId && slide.sectionId === section.id),
  );
  const audiencePresentation = currentResolvedSongPresentation()?.resolvedPresentation;
  const audienceSlide =
    audiencePresentation?.slides?.find((slide) => slide.slideId === currentSongSlideId) ||
    audiencePresentation?.activeSlide ||
    null;
  const audienceBlockIds = new Set(
    (Array.isArray(audienceSlide?.blocks) ? audienceSlide.blocks : [])
      .map((block) => block?.id)
      .filter((blockId) => typeof blockId === "string" && blockId.length > 0),
  );
  const slidesForAudienceCue = audienceSlide
    ? sectionSlides.filter((slide) => {
        const sharesBlock = (Array.isArray(slide.blocks) ? slide.blocks : []).some(
          (block) => audienceBlockIds.has(block?.id),
        );
        if (sharesBlock) return true;
        return (
          Number.isFinite(slide.sourceBlockStart) &&
          Number.isFinite(slide.sourceBlockEnd) &&
          Number.isFinite(audienceSlide.sourceBlockStart) &&
          Number.isFinite(audienceSlide.sourceBlockEnd) &&
          slide.sourceBlockEnd >= audienceSlide.sourceBlockStart &&
          slide.sourceBlockStart <= audienceSlide.sourceBlockEnd
        );
      })
    : sectionSlides;
  const cueSlides = slidesForAudienceCue.length > 0 ? slidesForAudienceCue : sectionSlides;
  const sourceText = cueSlides.map((slide) => slide.bodyText).join("\n").trim();
  const sourceKey = [
    currentWorkspaceSong.id || "song",
    currentSongSequenceEntryId || section.id,
    audienceSlide?.slideId || currentSongSlideId || "",
  ].join("\u0000");
  const layoutKey = presentation?.layoutKey || "";
  const sourceChanged =
    songLowerThirdState.sourceKey !== sourceKey ||
    songLowerThirdState.sectionId !== section.id ||
    songLowerThirdState.sourceText !== sourceText ||
    songLowerThirdState.layoutKey !== layoutKey;
  if (rebuild || sourceChanged || songLowerThirdState.segments.length === 0) {
    songLowerThirdState.sourceKey = sourceKey;
    songLowerThirdState.sectionId = section.id;
    songLowerThirdState.sourceText = sourceText;
    songLowerThirdState.layoutKey = layoutKey;
    songLowerThirdState.segments = cueSlides.map((slide) => ({
      text: slide.bodyText,
      slideId: slide.slideId,
      sequenceEntryId: slide.sequenceEntryId,
      sourceBlockStart: slide.sourceBlockStart,
      sourceBlockEnd: slide.sourceBlockEnd,
      blockIds: (Array.isArray(slide.blocks) ? slide.blocks : [])
        .map((block) => block?.id)
        .filter((blockId) => typeof blockId === "string" && blockId.length > 0),
    }));
    songLowerThirdState.index = 0;
  }
  songLowerThirdState.index = clampLowerThirdSegmentIndex(
    songLowerThirdState.index,
    songLowerThirdState.segments,
  );
  renderSongLowerThirdControls();
}

function buildSongLowerThirdMessage() {
  const cue = songLowerThirdState.segments[songLowerThirdState.index] || null;
  const item = songItemForLowerThirdResolution(currentSongPresentationItem());
  if (item && cue?.slideId) {
    item.currentSlideId = cue.slideId;
    item.currentSequenceEntryId = cue.sequenceEntryId || item.currentSequenceEntryId;
    item.render.currentSlideId = cue.slideId;
    item.render.currentSequenceEntryId = item.currentSequenceEntryId;
  }
  const presentation = resolvedSongPresentation(item);
  const base = presentation?.message || {};
  const text = presentation?.activeUnit?.bodyText || cue?.text || "";
  const keyColor =
    bibleDesignerState.lowerThirdChromaKeyColor || lowerThirdPreferenceChromaKeyColor;
  const message = {
    ...base,
    transition: item?.transition,
    blocks: [],
    slideObjects: [],
    slideTextObjects: [],
    text,
    bodyText: text,
    fullBodyText: songLowerThirdState.sourceText,
    referenceText: "",
    attributionText: "",
    copyrightText: "",
    textBoxPosition: null,
    fontFamily: base.fontFamily || SCRIPTURE_FONT_FAMILY,
    lowerThirdFontFamily: base.fontFamily || "",
    fontSize: base.fontSize || SCRIPTURE_BODY_FONT_SIZE,
    lowerThirdFontSize: base.fontSize || SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE,
    minFontSize: base.minFontSize || SCRIPTURE_MIN_BODY_FONT_SIZE,
    fontWeight: base.fontWeight || SCRIPTURE_FONT_WEIGHT,
    lineHeight: base.lineHeight || SCRIPTURE_LINE_HEIGHT,
    color: bibleDesignerState.lowerThirdColor || SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
    lowerThirdColor: bibleDesignerState.lowerThirdColor || SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
    lowerThirdBarBackgroundColor:
      bibleDesignerState.lowerThirdBarBackgroundColor || SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
    lowerThirdBarBackgroundPath: bibleDesignerState.lowerThirdBarBackgroundPath || "",
    look: SCRIPTURE_LOOK_LOWER_THIRD,
    outputRole: "lower-third",
    backgroundColor: keyColor,
    chromaKeyColor: keyColor,
    backgroundImage: "",
    backgroundVideo: "",
    backgroundPath: "",
    lowerThirdSegments: songLowerThirdState.segments,
    lowerThirdSegmentIndex: songLowerThirdState.index,
    lowerThirdSegmentCount: songLowerThirdState.segments.length,
    resolvedPresentation: presentation?.resolvedPresentation || null,
    resolvedUnit: presentation?.activeUnit || null,
    slideId: presentation?.activeUnit?.slideId || cue?.slideId || null,
    position: { vertical: "center", horizontal: "center" },
  };
  return themeLowerThirdMessageIfApplied(
    enrichLowerThirdPresentationMessage(message, pathToMediaUrl),
    "song",
  );
}

function installSongLowerThirdPreviewScaleObserver() {
  const shell = document.getElementById("songLowerThirdPreviewShell");
  installLowerThirdPreviewScaleObserver(
    shell,
    syncSongLowerThirdPreviewOutputScale,
    "_songLowerThirdPreviewScaleObserver",
  );
}

function syncSongLowerThirdPreviewOutputScale() {
  const shell = document.getElementById("songLowerThirdPreviewShell");
  if (!shell) return;
  applyLowerThirdPreviewScale(shell, selectedBiblePreviewOutputSize("lowerThirdDspSelct"), {
    fit: "width",
    align: "bottom",
  });
}

function renderSongLowerThirdControls() {
  const list = document.getElementById("songLowerThirdCueList");
  if (!list) return;
  list.replaceChildren();
  songLowerThirdState.segments.forEach((segment, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "bible-lower-third-cue-row";
    row.dataset.cueIndex = String(index);
    row.setAttribute("role", "option");
    row.title = "Click to cue; double-click to show live";
    row.setAttribute("aria-selected", index === songLowerThirdState.index ? "true" : "false");
    row.classList.toggle("is-cued", index === songLowerThirdState.index);
    // Bind the generated row itself. The Songs workspace can be rebuilt,
    // replacing the cue-list element and its delegated listener; direct row
    // activation ensures every regenerated cue remains selectable, including
    // the final row at the bottom of the scrolling list.
    row.addEventListener("click", () => setSongLowerThirdCue(index, { focus: true }));
    row.addEventListener("dblclick", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setSongLowerThirdCue(index, { focus: true });
      void showCuedSongLowerThird().catch((error) => {
        console.error("Failed to show double-clicked song lower third:", error);
        showGnomeToast("Failed to show song lower third");
      });
    });
    const isLive = bibleLowerThirdOutputActive && songLowerThirdState.liveKey === songLowerThirdCueKey(index);
    row.classList.toggle("is-live", isLive);
    const marker = document.createElement("span");
    marker.className = "bible-lower-third-cue-row__marker";
    marker.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "bible-lower-third-cue-row__text";
    text.textContent = segment.text;
    const live = document.createElement("span");
    live.className = "bible-lower-third-cue-row__live";
    live.textContent = isLive ? "Live" : "";
    row.append(marker, text, live);
    list.append(row);
  });
  list.querySelector(".is-cued")?.scrollIntoView?.({ block: "nearest" });

  const count = songLowerThirdState.segments.length;
  const index = songLowerThirdState.index;
  const status = document.getElementById("songLowerThirdStatus");
  if (status) status.textContent = `Cue ${count ? index + 1 : 0} of ${count}`;
  const prev = document.getElementById("songLowerThirdPrevBtn");
  const next = document.getElementById("songLowerThirdNextBtn");
  const show = document.getElementById("songLowerThirdShowBtn");
  list.hidden = count <= 1;
  if (status) status.hidden = count <= 1;
  if (prev) {
    prev.hidden = count <= 1;
    prev.disabled = count === 0 || index <= 0;
  }
  if (next) {
    next.hidden = count <= 1;
    next.disabled = count === 0 || index >= count - 1;
  }
  if (show) {
    show.disabled = count === 0;
    show.textContent = bibleLowerThirdOutputActive ? "Update" : "Show";
  }

  const shell = document.getElementById("songLowerThirdPreviewShell");
  const render = document.getElementById("songLowerThirdPreviewRender");
  const body = document.getElementById("songLowerThirdPreviewText");
  const reference = document.getElementById("songLowerThirdPreviewReference");
  const message = buildSongLowerThirdMessage();
  const lowerThirdLive = Boolean(
    bibleLowerThirdOutputActive &&
      activeLowerThirdContentType === "song" &&
      songLowerThirdState.liveKey === songLowerThirdCueKey(index),
  );
  renderLowerThirdPreview({
    shell,
    render,
    body,
    reference,
    message,
    outputSize: selectedBiblePreviewOutputSize("lowerThirdDspSelct"),
    renderMessage: applyScriptureRenderToPreview,
    live: lowerThirdLive,
    cued: count > 0,
  });
  const selectedCueText = normalizedCueMatchText(message.bodyText).toLocaleLowerCase();
  const selectedCueOccurrence = songLowerThirdState.segments
    .slice(0, index)
    .filter(
      (segment) =>
        normalizedCueMatchText(segment?.text).toLocaleLowerCase() === selectedCueText,
    ).length;
  markSongAudiencePreviewSelection(
    songLowerThirdState.segments[index] || { text: message.bodyText },
    selectedCueOccurrence,
  );
}

function setSongLowerThirdCue(index, options = {}) {
  songLowerThirdState.index = clampLowerThirdSegmentIndex(index, songLowerThirdState.segments);
  renderSongLowerThirdControls();
  if (options.focus === true) {
    const selectedIndex = songLowerThirdState.index;
    requestAnimationFrame(() => {
      const selectedRow = document.querySelector(
        `#songLowerThirdCueList [data-cue-index="${selectedIndex}"]`,
      );
      selectedRow?.focus?.({ preventScroll: true });
      selectedRow?.scrollIntoView?.({ block: "nearest" });
    });
  }
}

async function waitForSongLowerThirdFonts() {
  const item = songItemForLowerThirdResolution(currentSongPresentationItem());
  await waitForTextFonts(
    [
      item?.resolvedTheme?.typography?.fontFamily,
      item?.render?.fontFamily,
      bibleDesignerState.lowerThirdFontFamily,
    ],
    {
      documentRef: globalThis.document,
      sample: songLowerThirdState.sourceText || currentWorkspaceSong?.title || "EMS",
      fontSize:
        item?.resolvedTheme?.typography?.fontSize ||
        bibleDesignerState.lowerThirdFontSize ||
        item?.render?.fontSize,
    },
  );
}

function pushLiveSongLowerThirdMessage() {
  sendBibleLowerThirdTextMessage(buildSongLowerThirdMessage());
  setOutputState({ activeLowerThirdContentType: "song" });
  setBibleLowerThirdLiveCueKey("");
  songLowerThirdState.liveKey = songLowerThirdCueKey();
  renderSongLowerThirdControls();
}

async function sendSongLowerThirdForLiveItem() {
  if (!isBibleLowerThirdFeatureEnabled() || !hasLowerThirdOutputSelected()) {
    return false;
  }
  const alreadyOpen = bibleLowerThirdOutputActive;
  const updateToken = nextLowerThirdOutputUpdateToken();
  syncSongLowerThirdForSection();
  await waitForSongLowerThirdFonts();
  if (updateToken !== lowerThirdOutputUpdateToken) return false;
  if (alreadyOpen) {
    pushLiveSongLowerThirdMessage();
    return true;
  }
  const displayValue = selectedDisplayValueFromSelect("lowerThirdDspSelct");
  if (!displayValue) return false;
  const message = buildSongLowerThirdMessage();
  const windowOptions = {
    backgroundColor: message.chromaKeyColor,
    webPreferences: {
      v8CacheOptions: "bypassHeatCheckAndEagerCompile",
      contextIsolation: true,
      sandbox: true,
      enableWebSQL: false,
      webgl: false,
      skipTaskbar: true,
      additionalArguments: [
        "__mediafile-ems=" + encodeURIComponent(songQueuePath(currentWorkspaceSong?.id || "song")),
        "__isText",
        "__lowerThirdOutput",
      ],
      devTools: true,
    },
  };
  const windowId = await invoke("create-lower-third-window", windowOptions, displayValue);
  if (updateToken !== lowerThirdOutputUpdateToken) {
    if (!alreadyOpen) await discardUnclaimedLowerThirdWindow(windowId);
    return false;
  }
  setOutputState({ bibleLowerThirdOutputActive: Boolean(windowId) });
  notifyPresentationChanged();
  if (!bibleLowerThirdOutputActive) return false;
  pushLiveSongLowerThirdMessage();
  return true;
}

async function ensureSongLowerThirdOutput() {
  if (!isBibleLowerThirdFeatureEnabled()) {
    showGnomeToast("Lower-third controls are disabled in Preferences");
    return false;
  }
  if (!hasLowerThirdOutputSelected()) {
    showGnomeToast("Choose a lower-third output display");
    return false;
  }
  const started = await sendSongLowerThirdForLiveItem();
  if (!started) return false;
  setPlaybackState({ isPlaying: true });
  notifyPresentationChanged();
  setPlaybackState({ isQueuePlaying: false });
  notifyPresentationChanged();
  const item = currentSongPresentationItem();
  if (item) markSongShowNowPresentation(item);
  updateDynUI();
  return true;
}

async function showCuedSongLowerThird() {
  if (!isBibleLowerThirdFeatureEnabled()) {
    showGnomeToast("Lower-third controls are disabled in Preferences");
    return false;
  }
  if (!songLowerThirdState.segments.length) return false;
  if (!bibleLowerThirdOutputActive) return ensureSongLowerThirdOutput();
  const started = await sendSongLowerThirdForLiveItem();
  if (started) showGnomeToast("Song lower third updated");
  return started;
}

async function sendSongTextToOutput(item = null, options = {}) {
  const expectedPlaybackId = String(
    options.expectedPlaybackId ?? audiencePlaybackCoordinator.activePlaybackId() ?? "",
  );
  const requestRevision = audiencePlaybackCoordinator.requestRevision;
  const stillOwnsAudience = () =>
    requestRevision === audiencePlaybackCoordinator.requestRevision &&
    options.isCurrent?.() !== false &&
    (!expectedPlaybackId || audiencePlaybackCoordinator.matchesActivePlayback({ playbackId: expectedPlaybackId }));
  if (!stillOwnsAudience()) return false;
  // A refresh of the outgoing song can start while Show Now waits for fonts.
  // Only a newer take can cancel Show Now. Refreshes compete with each other.
  const showNow = options.showNow === true;
  const revision = showNow ? null : ++songOutputRevision;
  const canPublish = () => stillOwnsAudience() && (showNow || revision === songOutputRevision);
  const sourceItem = songItemForAudienceResolution(item || currentSongPresentationItem());
  await waitForTextFonts(
    [
      sourceItem?.resolvedTheme?.typography?.fontFamily,
      sourceItem?.render?.fontFamily || sourceItem?.songSnapshot?.defaultRender?.fontFamily,
    ],
    {
      documentRef: globalThis.document,
      sample: sourceItem?.songSnapshot?.title || "EMS",
      fontSize: sourceItem?.render?.fontSize,
    },
  );
  if (!canPublish()) return false;
  const presentation = resolvedSongPresentation(sourceItem);
  if (!presentation?.message) return false;
  const message = { ...presentation.message };
  message.transition = slideTransitionPayloadForQueueItem(sourceItem);
  if (!canPublish()) return false;
  if (expectedPlaybackId) message.playbackId = expectedPlaybackId;
  const stageItem = Object.prototype.hasOwnProperty.call(options, "stageItem")
    ? options.stageItem
    : item
      ? mediaQueue.includes(item) ? item : null
      : currentLiveQueueItem();
  // In-place takes reuse the playback ID. Retire refreshes of the old item
  // at the point the new one actually replaces it.
  if (showNow) songOutputRevision++;
  sendAudienceTextMessage("song", message, { stageItem });
  return true;
}

async function slipstreamSongTextToOutput(item, { isCurrent }) {
  const sourceItem = songItemForAudienceResolution(item);
  await waitForTextFonts(
    [
      sourceItem?.resolvedTheme?.typography?.fontFamily,
      sourceItem?.render?.fontFamily || sourceItem?.songSnapshot?.defaultRender?.fontFamily,
    ],
    {
      documentRef: globalThis.document,
      sample: sourceItem?.songSnapshot?.title || "EMS",
      fontSize: sourceItem?.render?.fontSize,
    },
  );
  if (!isCurrent()) return false;
  const presentation = resolvedSongPresentation(sourceItem);
  if (!presentation?.message) return false;
  const transition = slideTransitionPayloadForQueueItem(item);
  const audienceMessage = {
    ...presentation.message,
    transition,
  };
  if (!isCurrent()) return false;
  // A preceding Stop may have sent the close while fonts were loading.
  if (!isActiveMediaWindow()) return createSongAudienceWindow(item, isCurrent);
  const activation = await activateAudienceSlipstream(
    (activationPayload) => invoke("slipstream-media-window", activationPayload),
    {
      isText: true,
      mediaFile: item?.path || "",
      textPayload: audienceTextMessageForSend("song", audienceMessage),
      transition,
    },
    { isCurrent },
  );
  if (!activation.ok) {
    if (activation.reason !== "rejected") return false;
    if (!isCurrent()) return false;
    // The failed renderer already released the outgoing presentation. Rebuild
    // the requested song in a fresh window; create-media-window replaces the
    // blank renderer without emitting a misleading natural-close event.
    return createSongAudienceWindow(item, isCurrent);
  }
  if (
    !audiencePlaybackCoordinator.matchesActivePlayback({
      playbackId: activation.playbackId,
    })
  ) {
    return false;
  }
  sendAudienceTextMessage("song", audienceMessage, {
    expectedPlaybackId: activation.playbackId,
    stageItem: null,
  });
  return true;
}

function liveSongAudienceTextMessageForClear() {
  const liveItem = currentLiveQueueItem();
  if (isQueueItemSong(liveItem)) {
    return resolvedSongPresentation(songItemForAudienceResolution(liveItem))?.message || null;
  }
  if (lastAudienceSongTextMessage) return lastAudienceSongTextMessage;
  const presentation = resolvedSongPresentation(
    currentSongPresentationItem(),
  );
  return presentation?.message || null;
}

async function clearLiveSongText({ quiet = false } = {}) {
  const audienceLive = hasLiveAudienceTextPresentation("song");
  const lowerThirdLive = Boolean(
    isBibleLowerThirdFeatureEnabled() &&
      bibleLowerThirdOutputActive &&
      activeLowerThirdContentType === "song",
  );
  if (!audienceLive && !lowerThirdLive) {
    if (!quiet) showGnomeToast("No song text is live");
    return false;
  }

  let cleared = false;
  if (audienceLive) {
    const message = liveSongAudienceTextMessageForClear();
    if (message) {
      const clearedMessage = clearTextFromPresentationMessage(message);
      sendAudienceTextMessage("song", clearedMessage, {
        remember: false,
        clearToggle: false,
      });
      cleared = true;
    }
  }
  if (lowerThirdLive) {
    const message = lastLowerThirdBibleTextMessage || buildSongLowerThirdMessage();
    sendBibleLowerThirdTextMessage(
      clearTextFromPresentationMessage({ ...message, outputRole: "lower-third" }),
      { remember: false, clearToggle: false },
    );
    cleared = true;
  }
  if (cleared) {
    if (!quiet) showGnomeToast("Song text cleared");
    return true;
  }
  if (!quiet) showGnomeToast("Could not clear song text");
  return false;
}

async function restoreLiveSongText({ quiet = false } = {}) {
  const audienceLive = hasLiveAudienceTextPresentation("song");
  const lowerThirdLive = Boolean(
    isBibleLowerThirdFeatureEnabled() &&
      bibleLowerThirdOutputActive &&
      activeLowerThirdContentType === "song",
  );
  if (!audienceLive && !lowerThirdLive) {
    if (!quiet) showGnomeToast("No song text is live");
    return false;
  }

  let restored = false;
  if (audienceLive) {
    const message = lastAudienceSongTextMessage || liveSongAudienceTextMessageForClear();
    if (message) {
      sendAudienceTextMessage("song", message, { respectLiveTextClearState: false });
      restored = true;
    }
  }
  if (lowerThirdLive) {
    const message = {
      ...(lastLowerThirdBibleTextMessage || buildSongLowerThirdMessage()),
      outputRole: "lower-third",
    };
    sendBibleLowerThirdTextMessage(message, { respectLiveTextClearState: false });
    restored = true;
  }
  if (restored) {
    if (!quiet) showGnomeToast("Song text restored");
    return true;
  }
  if (!quiet) showGnomeToast("Could not restore song text");
  return false;
}

async function syncActiveScheduledSongPresentation({ applyDraft = false } = {}) {
  if (songLyricsEditor && applyDraft && !songLyricsEditor.flush()) return false;
  if (songLyricsEditor && !applyDraft && !document.getElementById("immediateLyrics")?.checked) return false;
  if (!hasLiveAudienceTextPresentation("song")) return false;
  if (songLyricsEditor) {
    const owner = currentWorkspaceSong;
    const editorRevision = songEditorRevision;
    const liveItem = mediaQueue[currentQueueIndex];
    const shownNow = isCurrentWorkspaceSongShownNow();
    if (!shownNow && songLyricsEditorQueueItem && liveItem !== songLyricsEditorQueueItem) return false;
    if (!shownNow && (!isQueueItemSong(liveItem) ||
        songPresentationSourceId(liveItem) !== owner?.id)) return false;
    const draftItem = currentSongPresentationItem();
    if (!draftItem) return false;
    if (!shownNow) {
      draftItem.itemTheme = liveItem.itemTheme;
      draftItem.render.currentSectionId = liveItem.render?.currentSectionId;
      draftItem.currentSlideId = liveItem.currentSlideId || liveItem.render?.currentSlideId;
      draftItem.currentSequenceEntryId = liveItem.currentSequenceEntryId || liveItem.render?.currentSequenceEntryId;
      draftItem.render.currentSlideId = draftItem.currentSlideId;
      draftItem.render.currentSequenceEntryId = draftItem.currentSequenceEntryId;
      draftItem.sequence.currentSequenceEntryId = draftItem.currentSequenceEntryId;
    }
    return sendSongTextToOutput(draftItem, {
      stageItem: shownNow ? null : liveItem,
      isCurrent: () => currentWorkspaceSong === owner && songEditorRevision === editorRevision &&
        (shownNow ? isCurrentWorkspaceSongShownNow() : mediaQueue[currentQueueIndex] === liveItem),
    });
  }
  const liveIndex = currentQueueIndex;
  if (liveIndex < 0 || liveIndex >= mediaQueue.length) {
    if (!isCurrentWorkspaceSongShownNow()) return false;
    const item = currentSongPresentationItem();
    if (!item) return false;
    return sendSongTextToOutput(item);
  }
  const item = mediaQueue[liveIndex];
  if (!isQueueItemSong(item)) {
    if (!isCurrentWorkspaceSongShownNow()) return false;
    const currentItem = currentSongPresentationItem();
    if (!currentItem) return false;
    return sendSongTextToOutput(currentItem);
  }
  return sendSongTextToOutput(item);
}

function createSongAudienceWindow(item, isCurrent) {
  return createMediaWindow({ textItem: item, transientText: true, songItem: true, isCurrent });
}

// Songs and decks share the audience text renderer. Only reuse its identity
// when the most recent activation is known to have reached that renderer.
function startSongAudienceOutput(item, isCurrent) {
  if (!isActiveMediaWindow()) return createSongAudienceWindow(item, isCurrent);
  if (activeMediaWindowContentType === "song" && audiencePlaybackCoordinator.canReuseActivePlayback()) {
    return sendSongTextToOutput(item, { isCurrent, showNow: true });
  }
  return slipstreamSongTextToOutput(item, { isCurrent });
}

function commitSongAudienceOutput(item) {
  runPresentationUpdate(() => {
    setScheduleState({
      pendingQueueSwitchIndex: null,
      currentQueueIndex: -1,
    }, { notify: false });
    setPlaybackState({
      mediaPlaybackEndedPending: false,
      userStopPresentationPending: false,
      activeMediaWindowContentType: "song",
      isPlaying: true,
      isQueuePlaying: false,
      isActiveMediaWindowCache: true,
    });
    setOutputState({ bibleShowNowModeActive: false });
    notifyPresentationChanged();
    markSongShowNowPresentation(item);
  });
  updateDynUI();
  renderQueue();
  syncStreamRendererPreviewCapture();
}

function showSongTextNow() {
  const songOwner = currentWorkspaceSong;
  const deckOwner = currentWorkspaceSongDeck;
  return audiencePlaybackCoordinator.runShowNow(
    ["song", songOwner?.id ?? songOwner, currentSongSectionId, currentSongSequenceEntryId,
      currentSongSlideId, songEditorRevision],
    ({ isCurrent }) => performShowSongTextNow({ songOwner, deckOwner, isCurrent }),
  );
}

async function performShowSongTextNow({ songOwner, deckOwner, isCurrent }) {
  if (!songOwner || currentWorkspaceSong !== songOwner) {
    showGnomeToast("Choose a song to show");
    return false;
  }

  const transientEntry = currentSongPresentationItem();
  if (!transientEntry) return false;

  if (
    !hasAudienceOutputSelected() &&
    !(await requestAudienceOutputDevice({ invoke }))
  ) {
    return false;
  }
  if (
    !isCurrent() ||
    currentWorkspaceSong !== songOwner ||
    currentWorkspaceSongDeck !== deckOwner
  ) {
    return false;
  }

  try {
    const audienceStarted = await startSongAudienceOutput(transientEntry, isCurrent);
    if (!audienceStarted) {
      if (isCurrent()) showGnomeToast("No song output started");
      return false;
    }
    commitSongAudienceOutput(transientEntry);
    return true;
  } catch (err) {
    if (!isCurrent()) return false;
    console.error("Failed to show song:", err);
    showGnomeToast("Failed to show song");
    return false;
  }
}

async function insertSongInSchedule() {
  if (!currentWorkspaceSong) {
    showGnomeToast("Choose a song to schedule");
    return false;
  }
  const songOwner = currentWorkspaceSong;
  const insertionKey = `workspace-song:${songOwner.id || songOwner.title || "song"}`;
  return scheduleInsertionCoalescer.run(insertionKey, async () => {
    if (currentWorkspaceSong !== songOwner) return false;
    const entry = buildSongQueueEntryFromDeck({
      deck: currentWorkspaceSongDeck || currentWorkspaceSong,
      render: currentSongRenderState,
      currentSectionId: currentSongSectionId,
    });
    if (!entry) return false;
    invalidateQueueUndoToastAfterMutation();
    insertQueueEntriesAfterSelection([entry]);
    renderQueue();
    saveMediaFile();
    showGnomeToast(`Scheduled ${entry.name}`);
    return true;
  });
}

function reviewEasyWorshipSongs(rows) {
  const dialog = document.createElement("dialog");
  dialog.className = "adw-dialog renderer-prompt-dialog";
  dialog.setAttribute("aria-label", "Import EasyWorship songs");
  const form = document.createElement("form");
  form.className = "renderer-prompt-dialog__form";
  form.method = "dialog";
  const heading = document.createElement("h2");
  heading.textContent = "Import EasyWorship songs";
  const detail = document.createElement("p");
  detail.textContent = rows.length
    ? "Select songs to import with their lyrics, cue order and text formatting. EMS supplies the theme and background."
    : "This library contains no songs.";
  const list = document.createElement("div");
  list.style.cssText = "overflow:auto;max-height:50vh";
  const checks = [];
  const selectAll = document.createElement("input");
  selectAll.type = "checkbox";
  const selectLabel = document.createElement("label");
  selectLabel.append(selectAll, " Select all songs");
  for (const row of rows) {
    const label = document.createElement("label");
    label.style.display = "block";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = !row.error;
    check.disabled = Boolean(row.error);
    if (!check.disabled) checks.push({ check, id: row.rowId });
    const details = row.error || [row.action, `${row.cues} cue(s)`, ...(row.warnings ?? [])].join(" · ");
    label.append(check, ` ${row.title || "Untitled song"} — ${details}`);
    list.append(label);
  }
  const actions = document.createElement("div");
  actions.className = "renderer-prompt-dialog__actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Close";
  cancel.onclick = () => dialog.close();
  const accept = document.createElement("button");
  accept.className = "suggested-action";
  accept.value = "import";
  const update = () => {
    const count = checks.filter(entry => entry.check.checked).length;
    selectAll.checked = count > 0 && count === checks.length;
    selectAll.indeterminate = count > 0 && count < checks.length;
    selectAll.disabled = !checks.length;
    accept.disabled = !count;
    accept.textContent = `Import ${count} song${count === 1 ? "" : "s"}`;
  };
  selectAll.onchange = () => {
    for (const entry of checks) entry.check.checked = selectAll.checked;
    update();
  };
  list.onchange = update;
  update();
  actions.append(cancel, accept);
  form.append(heading, detail, selectLabel, list, actions);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue === "import" ? checks.filter(entry => entry.check.checked).map(entry => entry.id) : []);
    }, { once: true });
    dialog.showModal();
  });
}

async function importSongFromDialog() {
  const libraryIntentRequest = songLibraryIntentGate.begin();
  try {
    const res = await invoke("show-import-song-dialog");
    if (!res || res.canceled) return;
    const filePaths = Array.isArray(res.filePaths)
      ? res.filePaths.filter(Boolean)
      : typeof res.filePath === "string" && res.filePath
        ? [res.filePath]
        : typeof res.filePaths === "string" && res.filePaths
          ? [res.filePaths]
          : [];
    if (filePaths.length === 0) return;

    const searchInput = document.getElementById("songsSearchInput");
    const defaultFolderId =
      songFoldersCache.find(folder => !folder.virtual && folder.id === currentSongFolderFilter)?.id ?? null;

    const result = await songsAPI.importFiles(filePaths, {
      reviewEasyWorship: reviewEasyWorshipSongs,
      defaultFolderId,
      search: {
        query: searchInput?.value || "",
        ...songSearchOptionsForCurrentFolder(),
      },
    });

    const importedCount = Array.isArray(result?.imported) ? result.imported.length : 0;
    const failedCount = Array.isArray(result?.failed) ? result.failed.length : 0;

    if (result?.lastSong && songLibraryIntentGate.isCurrent(libraryIntentRequest)) {
      const render = mergeSongRenderState(DEFAULT_SONG_RENDER, {
        copyright: result.lastSong.metadata?.copyright || "",
        ccliNumber: result.lastSong.metadata?.ccliNumber || null,
      });
      await loadSongIntoWorkspace(result.lastSong, { render, libraryIntentRequest });
    }

    await refreshSongFolders();
    if (searchInput) {
      await refreshSongsBrowser(searchInput.value);
    }

    if (result?.skipped && failedCount === 0) {
      showGnomeToast(`Imported ${importedCount}, ${result.skipped} already in the library`);
    } else if (result?.dismissed && !importedCount && !failedCount) {
      return;
    } else if (importedCount > 0 && failedCount === 0) {
      showGnomeToast(`Imported ${importedCount} song${importedCount === 1 ? "" : "s"}`);
    } else if (importedCount > 0) {
      showGnomeToast(`Imported ${importedCount} song(s), ${failedCount} failed`);
    } else {
      showGnomeToast(
        failedCount === 1 ? "Song could not be imported" : `${failedCount} songs could not be imported`,
      );
    }

    const failures = Array.isArray(result?.failed) ? result.failed : [];
    for (const failure of failures) {
      console.error(`Song import failed for ${failure.path}:`, failure.error);
    }
    if (failures.length > 0) {
      await invoke("show-song-import-results-dialog", {
        importedCount,
        failed: failures,
      });
    }
  } catch (err) {
    console.error("Song import failed:", err);
    const message =
      err instanceof Error && err.message ? err.message : "An unknown import error occurred.";
    showGnomeToast("Song import could not start");
    await invoke("show-song-import-results-dialog", {
      importedCount: 0,
      failed: [{ path: "Song import", error: message }],
    }).catch((dialogError) => {
      console.error("Could not show song import error details:", dialogError);
    });
  }
}

async function openSongsWorkspaceFromButton() {
  // Restore the previously selected song (and its folder filter, which
  // persists in currentSongFolderFilter) when returning to the browser;
  // only reset to the launcher when no song was selected.
  const restoreSongId = currentWorkspaceSong?.id || null;
  if (!restoreSongId) {
    if (typeof closeSongSlidesOverview === "function") {
      closeSongSlidesOverview({ restoreFocus: false });
    }
    currentWorkspaceSong = null;
    currentWorkspaceSongDeck = null;
    currentSongSectionId = null;
    currentSongSequenceEntryId = null;
    currentSongSlideId = null;
    currentSongQueueItem = null;
    const launcher = document.getElementById("songsLauncher");
    const slide = document.getElementById("songsPreviewSlide");
    if (launcher) launcher.hidden = false;
    if (slide) slide.hidden = true;
  }
  document.getElementById("songEditorDrawer")?.setAttribute("hidden", "");

  showSongsWorkspace({ skipBrowserEnsure: true });
  await ensureSongsBrowserLoaded({ force: true });
  // Re-check after the awaits: the selection may have changed (user clicked
  // another song, deleted this one, or the database was cleared) while the
  // folder/browser refreshes were in flight.
  if (restoreSongId && currentWorkspaceSong?.id === restoreSongId) {
    const row = Array.from(document.querySelectorAll("#songsList .songs-list-item")).find(
      (el) => el.dataset.songId === restoreSongId,
    );
    if (row) {
      row.classList.add("is-selected");
      row.scrollIntoView({ block: "nearest" });
    }
  }
}

/* ════════════════════════════════════════════════════════════
   SLIDES WORKSPACE
   ════════════════════════════════════════════════════════════ */

let currentDeck = null;
let currentDeckPageId = null;
let currentDeckFolderFilter = null;
let currentDeckDocumentType = "deck";
let activeSlideTextObjectId = null;
let selectedSlideObjectIds = new Set();
let editingSlideTextObjectId = null;
let slideContextMenu = null;
let slideInspectorTab = "object";
let slideInspectorTabManual = false;
let draggingSlidePageId = null;
const slideObjectMediaGate = createLatestRequestGate();
let slideTextSelectionState = null;
let slideObjectClipboard = null;
let slideObjectPasteCount = 0;
let deckDirty = false;
let deckEditRevision = 0;
let deckLibraryDecks = [];
let deckLibraryFolders = [];
const SLIDE_UNDO_LIMIT = 50;
let slideUndoStack = [];
let slideRedoStack = [];
let slideUndoTransaction = null;
let slideUndoRestoring = false;
const SLIDE_THUMBNAIL_WIDTH = 320;
const SLIDE_THUMBNAIL_HEIGHT = 180;
const SLIDE_THUMBNAIL_MIN_PIXEL_RATIO = 2;

function slideThumbnailPixelRatio() {
  const deviceRatio = Number(globalThis.devicePixelRatio) || 1;
  return Math.max(SLIDE_THUMBNAIL_MIN_PIXEL_RATIO, Math.min(3, deviceRatio));
}
const SLIDE_THUMBNAIL_IDLE_MS = 3000;
const slideThumbnailCache = new Map();
const slideThumbnailTimers = new Map();
const readySlideThumbnails = new Set();
let renderingSlideThumbnails = false;

const SLIDE_LAYOUT_TEMPLATES = Object.freeze([
  {
    id: "blank",
    label: "Blank",
    objects: [],
  },
  {
    id: "center",
    label: "Center",
    objects: [
      { frame: { x: 0.12, y: 0.2, width: 0.76, height: 0.6 }, align: "center", verticalAlign: "center" },
    ],
  },
  {
    id: "left",
    label: "Left",
    objects: [
      { frame: { x: 0.07, y: 0.16, width: 0.46, height: 0.68 }, align: "left", verticalAlign: "center" },
    ],
  },
  {
    id: "right",
    label: "Right",
    objects: [
      { frame: { x: 0.47, y: 0.16, width: 0.46, height: 0.68 }, align: "right", verticalAlign: "center" },
    ],
  },
  {
    id: "two-column",
    label: "Two Columns",
    objects: [
      { frame: { x: 0.07, y: 0.16, width: 0.4, height: 0.68 }, align: "left", verticalAlign: "center" },
      { frame: { x: 0.53, y: 0.16, width: 0.4, height: 0.68 }, align: "left", verticalAlign: "center" },
    ],
  },
  {
    id: "title-body",
    label: "Title + Body",
    objects: [
      { frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.18 }, align: "center", verticalAlign: "center", fontScale: 0.78 },
      { frame: { x: 0.14, y: 0.36, width: 0.72, height: 0.44 }, align: "center", verticalAlign: "center", fontScale: 0.58 },
    ],
  },
  {
    id: "lower-third",
    label: "Lower Third",
    objects: [
      { frame: { x: 0.08, y: 0.65, width: 0.84, height: 0.22 }, align: "center", verticalAlign: "center", fontScale: 0.62 },
    ],
  },
]);

function setDeckDirty(dirty) {
  deckDirty = !!dirty;
  if (deckDirty) deckEditRevision += 1;
  const saveBtn = document.getElementById("slidesSaveDeckBtn");
  if (saveBtn) saveBtn.disabled = !currentDeck || !deckDirty;
  syncSlidesWorkspaceTitle();
  syncSlideUndoRedoButtons();
  if (deckDirty) scheduleCurrentSlideThumbnailRefresh();
}

function syncSlidesWorkspaceTitle() {
  const titleEl = document.getElementById("slidesWorkspaceTitle");
  if (titleEl) {
    titleEl.textContent = currentDeck
      ? `${currentDeckIsSongDocument() ? "Song: " : ""}${currentDeck.title || "Untitled Deck"}${deckDirty ? " •" : ""}`
      : "Select or Create a Deck";
  }
  const titleBtn = document.getElementById("slidesWorkspaceTitleButton");
  if (titleBtn) titleBtn.disabled = !currentDeck;
  syncSlidesShowNowButton();
}

function syncSlidesShowNowButton() {
  const button = document.getElementById("slidesShowNowBtn");
  if (!button) return;
  const live = Boolean(
    currentDeck &&
      songShowNowModeActive &&
      songShowNowSourceId &&
      currentDeck.id === songShowNowSourceId,
  );
  const label = button.querySelector("span");
  if (label) label.textContent = live ? "Live" : "Take Live";
  button.disabled = !currentDeck || live;
  button.classList.toggle("is-live-status", live);
  button.title = live
    ? "This deck is live on the audience display"
    : "Present this deck on the audience display";
}

function currentDeckIsSongDocument() {
  return Boolean(
    currentDeckDocumentType === SONG_DECK_DOCUMENT_TYPE ||
      currentDeck?.documentType === SONG_DECK_DOCUMENT_TYPE ||
      currentDeck?.type === SONG_DECK_DOCUMENT_TYPE,
  );
}

function cloneSlideDeckValue(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function createSlideEditorCheckpoint() {
  if (!currentDeck) return null;
  return {
    deck: cloneSlideDeckValue(currentDeck),
    pageId: currentDeckPageId,
    activeObjectId: activeSlideTextObjectId,
    dirty: deckDirty,
  };
}

function slideCheckpointSignature(checkpoint) {
  if (!checkpoint?.deck) return "";
  try {
    return JSON.stringify({
      deck: checkpoint.deck,
      pageId: checkpoint.pageId || null,
      activeObjectId: checkpoint.activeObjectId || null,
      dirty: Boolean(checkpoint.dirty),
    });
  } catch {
    return "";
  }
}

function slideCheckpointsEqual(left, right) {
  return Boolean(left && right && slideCheckpointSignature(left) === slideCheckpointSignature(right));
}

function pushSlideHistoryEntry(stack, checkpoint) {
  if (!checkpoint?.deck) return false;
  const last = stack[stack.length - 1];
  if (slideCheckpointsEqual(last, checkpoint)) return false;
  stack.push(checkpoint);
  if (stack.length > SLIDE_UNDO_LIMIT) stack.shift();
  return true;
}

function syncSlideUndoRedoButtons() {
  const undoBtn = document.getElementById("slidesUndoBtn");
  const redoBtn = document.getElementById("slidesRedoBtn");
  if (undoBtn) undoBtn.disabled = !currentDeck || slideUndoStack.length === 0;
  if (redoBtn) redoBtn.disabled = !currentDeck || slideRedoStack.length === 0;
}

function clearSlideUndoHistory() {
  slideUndoStack = [];
  slideRedoStack = [];
  slideUndoTransaction = null;
  syncSlideUndoRedoButtons();
}

function pushSlideUndoCheckpoint(checkpoint, { clearRedo = true } = {}) {
  const pushed = pushSlideHistoryEntry(slideUndoStack, checkpoint);
  if (pushed && clearRedo) slideRedoStack = [];
  syncSlideUndoRedoButtons();
  return pushed;
}

function beginSlideUndoTransaction(label = "Edit slide") {
  if (slideUndoRestoring || !currentDeck || slideUndoTransaction) return;
  slideUndoTransaction = {
    label,
    before: createSlideEditorCheckpoint(),
  };
}

function commitSlideUndoTransaction() {
  if (!slideUndoTransaction) return false;
  const transaction = slideUndoTransaction;
  slideUndoTransaction = null;
  const after = createSlideEditorCheckpoint();
  if (!after || slideCheckpointsEqual(transaction.before, after)) {
    syncSlideUndoRedoButtons();
    return false;
  }
  pushSlideUndoCheckpoint(transaction.before);
  return true;
}

function recordSlideUndoCheckpoint(label = "Edit slide") {
  if (slideUndoRestoring || !currentDeck) return;
  commitSlideUndoTransaction();
  pushSlideUndoCheckpoint({
    ...createSlideEditorCheckpoint(),
    label,
  });
}

function recordSlideUndoForMutation(label = "Edit slide") {
  if (slideUndoRestoring || !currentDeck || slideUndoTransaction) return;
  // Callers mutate synchronously right after this call. Wrapping the mutation
  // in a transaction committed on the next microtask compares before/after,
  // so a mutation that changes nothing neither adds an empty step nor wipes
  // Redo.
  beginSlideUndoTransaction(label);
  const transaction = slideUndoTransaction;
  if (!transaction) return;
  queueMicrotask(() => {
    if (slideUndoTransaction === transaction) commitSlideUndoTransaction();
  });
}

function restoreSlideEditorCheckpoint(checkpoint) {
  if (!checkpoint?.deck) return false;
  slideUndoRestoring = true;
  try {
    // Loading a scheduled deck/song and saving a song both make the Songs-tab
    // workspace deck share the editor's deck object. Restoring swaps in a new
    // object, so carry that link over or Show Now / lower third keep
    // presenting the pre-undo content.
    const workspaceFollowsEditor = Boolean(
      currentDeck && currentWorkspaceSongDeck === currentDeck,
    );
    currentDeck = normalizeSlideDeck(cloneSlideDeckValue(checkpoint.deck));
    if (workspaceFollowsEditor && currentDeck) {
      currentWorkspaceSongDeck = currentDeck;
      currentWorkspaceSong = deckToTransientSong(currentDeck);
    }
    currentDeckPageId =
      checkpoint.pageId && findPage(currentDeck, checkpoint.pageId)
        ? checkpoint.pageId
        : currentDeck?.pages?.[0]?.id || null;
    const page = currentPage();
    activeSlideTextObjectId = slideObjectById(page, checkpoint.activeObjectId)
      ? checkpoint.activeObjectId
      : orderedSlideObjects(page)[0]?.id || null;
    selectedSlideObjectIds = activeSlideTextObjectId ? new Set([activeSlideTextObjectId]) : new Set();
    editingSlideTextObjectId = null;
    setDeckDirty(Boolean(checkpoint.dirty));
    syncSlidesDeckFolderSelect();
    renderSlidesList();
    renderSlideEditorState();
    queueAllSlideThumbnailRenders(250);
    void syncActiveDeckPresentation().catch(console.error);
    return true;
  } finally {
    slideUndoRestoring = false;
    syncSlideUndoRedoButtons();
  }
}

function undoSlideEdit() {
  if (!currentDeck) return false;
  commitSlideUndoTransaction();
  const previous = slideUndoStack.pop();
  if (!previous) {
    syncSlideUndoRedoButtons();
    return false;
  }
  pushSlideHistoryEntry(slideRedoStack, createSlideEditorCheckpoint());
  restoreSlideEditorCheckpoint(previous);
  return true;
}

function redoSlideEdit() {
  if (!currentDeck) return false;
  commitSlideUndoTransaction();
  const next = slideRedoStack.pop();
  if (!next) {
    syncSlideUndoRedoButtons();
    return false;
  }
  pushSlideUndoCheckpoint(createSlideEditorCheckpoint(), { clearRedo: false });
  restoreSlideEditorCheckpoint(next);
  return true;
}

async function renameCurrentDeck() {
  if (!currentDeck) return;
  const deckToRename = currentDeck;
  const nextTitle = (
    await showRendererPrompt("Deck name", deckToRename.title || "Untitled Deck", {
      title: "Rename deck",
      confirmLabel: "Rename",
    }) || ""
  ).trim();
  if (currentDeck !== deckToRename) return;
  if (!nextTitle || nextTitle === deckToRename.title) return;
  recordSlideUndoCheckpoint("Rename deck");
  deckToRename.title = nextTitle;
  const titleInput = document.getElementById("slidesDeckTitleInput");
  if (titleInput) titleInput.value = nextTitle;
  setDeckDirty(true);
  renderSlidesList();
}

function deckSummaryFromDeck(deck) {
  if (!deck) return null;
  return {
    id: deck.id,
    title: deck.title || "Untitled Deck",
    folderId: deck.folderId || null,
    pageCount: Array.isArray(deck.pages) ? deck.pages.length : 0,
    updatedAt: deck.updatedAt || null,
  };
}

function createStarterSlidePage({ label = "Page 1", theme = DEFAULT_DECK_THEME } = {}) {
  const safeTheme = theme && typeof theme === "object" ? theme : DEFAULT_DECK_THEME;
  return createBlankPage({
    label,
    objects: [
      createTextObject({
        text: "",
        frame: smartNextTextBoxFrame([]),
        style: {
          fontFamily: safeTheme.fontFamily || DEFAULT_DECK_THEME.fontFamily,
          fontSize: Number(safeTheme.fontSize) || DEFAULT_DECK_THEME.fontSize,
          color: safeTheme.textColor || DEFAULT_DECK_THEME.textColor,
          align: safeTheme.align || "center",
          verticalAlign: safeTheme.verticalAlign || "center",
        },
        zIndex: 1,
      }),
    ],
  });
}

function createStarterDeck({ folderId = null } = {}) {
  return createBlankDeck({
    folderId,
    pages: [createStarterSlidePage({ label: "Page 1" })],
  });
}

async function openSlidesWorkspaceFromButton() {
  deckLibraryActivationGate.invalidate();
  deckMutationGate.invalidate();
  const draftDeck = createStarterDeck({ folderId: currentDeckFolderFilter || null });
  const firstTextId = draftDeck.pages[0]?.objects?.[0]?.id || null;
  currentDeck = draftDeck;
  currentDeckPageId = draftDeck.pages[0].id;
  currentDeckDocumentType = "deck";
  activeSlideTextObjectId = firstTextId;
  selectedSlideObjectIds = firstTextId ? new Set([firstTextId]) : new Set();
  editingSlideTextObjectId = firstTextId;
  slideInspectorTabManual = false;
  clearSlideUndoHistory();
  clearSlideThumbnailState();
  setDeckDirty(false);
  showSlidesWorkspace();
  syncSlidesDeckFolderSelect();
  renderSlideEditorState();
  if (firstTextId) enterSlideTextEdit(firstTextId);
  try {
    await slidesAPI.waitForReady();
  } catch (err) {
    console.warn("Slides store not ready:", err);
    showGnomeToast(`Slide library setup failed. ${err.message || err}`);
  }
  await refreshSlidesFolderList();
  await refreshSlidesList();
  if (currentDeck === draftDeck) {
    syncSlidesDeckFolderSelect();
    queueAllSlideThumbnailRenders(250);
  }
}

async function refreshSlidesList(query = "") {
  const requestedFolder = currentDeckFolderFilter;
  const request = deckLibraryQueryGate.begin({ query, folder: requestedFolder });
  try {
    const list = await slidesAPI.list({ search: query, folderId: requestedFolder });
    if (!deckLibraryQueryGate.isCurrent(request)) return false;
    deckLibraryDecks = Array.isArray(list) ? list : [];
  } catch (err) {
    if (!deckLibraryQueryGate.isCurrent(request)) return false;
    console.error("Failed to list decks:", err);
    deckLibraryDecks = [];
  }
  renderSlidesList();
  return true;
}

function renderSlidesList() {
  const host = document.getElementById("slidesList");
  if (!host) return;
  host.innerHTML = "";
  if (deckLibraryDecks.length === 0) {
    const empty = document.createElement("span");
    empty.className = "list-placeholder-title";
    empty.textContent = "No decks yet";
    host.appendChild(empty);
    return;
  }
  for (const summary of deckLibraryDecks) {
    const item = document.createElement("div");
    item.className = "slides-list-item";
    if (currentDeck && currentDeck.id === summary.id) item.classList.add("is-selected");
    item.dataset.deckId = summary.id;
    item.setAttribute("role", "option");

    const title = document.createElement("span");
    title.className = "slides-list-item__title";
    title.textContent = summary.title || "Untitled Deck";
    const count = document.createElement("span");
    count.className = "slides-list-item__count";
    count.textContent = `${summary.pageCount || 0}`;
    item.appendChild(title);
    item.appendChild(count);

    item.addEventListener("click", () => {
      void activateDeckFromLibrary(summary.id).catch(console.error);
    });
    item.addEventListener("dblclick", () => {
      void activateDeckFromLibrary(summary.id).catch(console.error);
    });
    item.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const menu = ensureSlideContextMenu();
      const isCurrent = Boolean(currentDeck && currentDeck.id === summary.id);
      menu.open(event.clientX, event.clientY, [
        {
          label: "Open Deck",
          onSelect: () => { void activateDeckFromLibrary(summary.id).catch(console.error); },
        },
        ...(isCurrent ? [{
          label: "Rename…",
          onSelect: () => { void renameCurrentDeck().catch(console.error); },
        }] : []),
        {
          label: "Duplicate",
          onSelect: () => { void duplicateCurrentDeck(summary.id).catch(console.error); },
        },
        { type: "separator" },
        {
          label: "Delete",
          destructive: true,
          onSelect: () => { void deleteLibraryDeck(summary).catch(console.error); },
        },
      ], { ariaLabel: `Actions for ${summary.title || "deck"}` });
    });
    host.appendChild(item);
  }
}

async function refreshSlidesFolderList() {
  const request = deckFolderQueryGate.begin();
  try {
    const folders = await slidesAPI.listFolders();
    if (!deckFolderQueryGate.isCurrent(request)) return false;
    deckLibraryFolders = Array.isArray(folders) ? folders : [];
  } catch (err) {
    if (!deckFolderQueryGate.isCurrent(request)) return false;
    console.error("Failed to list deck folders:", err);
    deckLibraryFolders = [];
  }
  renderSlidesFolderList();
  syncSlidesDeckFolderSelect();
  return true;
}

function renderSlidesFolderList() {
  const host = document.getElementById("slidesFolderList");
  if (!host) return;
  host.innerHTML = "";
  const allRow = document.createElement("div");
  allRow.className = "songs-folder-item";
  if (currentDeckFolderFilter === null) allRow.classList.add("is-selected");
  allRow.textContent = "All Decks";
  allRow.addEventListener("click", () => {
    currentDeckFolderFilter = null;
    renderSlidesFolderList();
    void refreshSlidesList(document.getElementById("slidesSearchInput")?.value || "");
  });
  host.appendChild(allRow);
  const unfiledRow = document.createElement("div");
  unfiledRow.className = "songs-folder-item";
  if (currentDeckFolderFilter === "") unfiledRow.classList.add("is-selected");
  unfiledRow.textContent = "Default";
  unfiledRow.addEventListener("click", () => {
    currentDeckFolderFilter = "";
    renderSlidesFolderList();
    void refreshSlidesList(document.getElementById("slidesSearchInput")?.value || "");
  });
  host.appendChild(unfiledRow);
  for (const folder of deckLibraryFolders) {
    const row = document.createElement("div");
    row.className = "songs-folder-item";
    if (currentDeckFolderFilter === folder.id) row.classList.add("is-selected");
    const label = document.createElement("span");
    label.textContent = folder.name;
    row.appendChild(label);
    row.addEventListener("click", () => {
      currentDeckFolderFilter = folder.id;
      renderSlidesFolderList();
      void refreshSlidesList(document.getElementById("slidesSearchInput")?.value || "");
    });
    host.appendChild(row);
  }
}

function syncSlidesDeckFolderSelect() {
  const select = document.getElementById("slidesDeckFolderSelect");
  if (!select) return;
  const currentValue = currentDeck?.folderId || "";
  select.innerHTML = "";
  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "Default";
  select.appendChild(defaultOpt);
  for (const folder of deckLibraryFolders) {
    const opt = document.createElement("option");
    opt.value = folder.id;
    opt.textContent = folder.name;
    select.appendChild(opt);
  }
  select.value = currentValue;
}

async function activateDeckFromLibrary(deckId) {
  const request = deckLibraryActivationGate.begin(deckId);
  const deckOwner = currentDeck;
  const editRevision = deckEditRevision;
  const stillOwnsEditor = () =>
    currentDeck === deckOwner && deckEditRevision === editRevision;
  if (
    deckDirty &&
    currentDeck &&
    !(await showRendererConfirm("Discard unsaved changes to the current deck?", {
      title: "Discard changes?",
      confirmLabel: "Discard",
      type: "warning",
    }))
  ) return;
  if (!deckLibraryActivationGate.isCurrent(request)) return;
  if (!stillOwnsEditor()) return;
  try {
    const deck = await slidesAPI.get(deckId);
    if (!deckLibraryActivationGate.isCurrent(request)) return;
    if (!stillOwnsEditor()) return;
    if (!deck) {
      showGnomeToast("Deck not found");
      return;
    }
    loadDeckIntoWorkspace(normalizeSlideDeck(deck));
  } catch (err) {
    if (!deckLibraryActivationGate.isCurrent(request)) return;
    if (!stillOwnsEditor()) return;
    console.error("Failed to load deck:", err);
    showGnomeToast("Failed to load deck");
  }
}

function loadDeckIntoWorkspace(deck, opts = {}) {
  deckLibraryActivationGate.invalidate();
  deckMutationGate.invalidate();
  clearSlideThumbnailState();
  clearSlideUndoHistory();
  currentDeck = deck;
  currentDeckDocumentType =
    opts.documentType ||
    (deck?.documentType === SONG_DECK_DOCUMENT_TYPE || deck?.type === SONG_DECK_DOCUMENT_TYPE
      ? SONG_DECK_DOCUMENT_TYPE
      : "deck");
  if (currentDeckDocumentType === SONG_DECK_DOCUMENT_TYPE && currentDeck) {
    currentDeck.documentType = SONG_DECK_DOCUMENT_TYPE;
    currentDeck.type = SONG_DECK_DOCUMENT_TYPE;
  }
  const requestedPageId = opts.pageId || null;
  currentDeckPageId =
    requestedPageId && findPage(deck, requestedPageId)
      ? requestedPageId
      : deck?.pages?.[0]?.id || null;
  activeSlideTextObjectId = null;
  selectedSlideObjectIds.clear();
  editingSlideTextObjectId = null;
  slideInspectorTabManual = false;
  if (Object.prototype.hasOwnProperty.call(opts, "queueItem")) {
    currentSongQueueItem = opts.queueItem || null;
  } else if (!queueItemMatchesDeck(currentSongQueueItem, deck)) {
    currentSongQueueItem = null;
  }
  setDeckDirty(false);
  syncSlidesDeckFolderSelect();
  renderSlidesList();
  renderSlideEditorState();
  queueAllSlideThumbnailRenders(250);
}

async function createNewDeck() {
  const previousDeck = currentDeck;
  if (
    deckDirty &&
    currentDeck &&
    !(await showRendererConfirm("Discard unsaved changes to the current deck?", {
      title: "Discard changes?",
      confirmLabel: "Discard",
      type: "warning",
    }))
  ) return;
  if (currentDeck !== previousDeck) return;
  deckLibraryActivationGate.invalidate();
  deckMutationGate.invalidate();
  clearSlideThumbnailState();
  clearSlideUndoHistory();
  const deck = createStarterDeck({ folderId: currentDeckFolderFilter || null });
  const firstTextId = deck.pages[0]?.objects?.[0]?.id || null;
  currentDeck = deck;
  currentDeckDocumentType = "deck";
  currentDeckPageId = deck.pages[0].id;
  activeSlideTextObjectId = firstTextId;
  selectedSlideObjectIds = firstTextId ? new Set([firstTextId]) : new Set();
  editingSlideTextObjectId = firstTextId;
  slideInspectorTabManual = false;
  setDeckDirty(true);
  syncSlidesDeckFolderSelect();
  renderSlideEditorState();
  if (firstTextId) enterSlideTextEdit(firstTextId);
  queueAllSlideThumbnailRenders(250);
}

async function saveCurrentDeck() {
  if (!currentDeck) return;
  commitSlideUndoTransaction();
  const deckToSave = currentDeck;
  const deckIdToSave = deckToSave.id;
  const pageIdToSave = currentDeckPageId;
  const editRevision = deckEditRevision;
  const operation = deckMutationGate.begin(deckToSave);
  const stillOwnsEditor = () =>
    deckMutationGate.owns(operation, currentDeck) &&
    currentDeck === deckToSave &&
    deckEditRevision === editRevision;
  const savingSongDocument = currentDeckIsSongDocument();
  if (savingSongDocument) {
    if (currentSongThemeEditingContext) {
      const previous = currentSongThemeEditingContext.queueItem;
      const index = mediaQueue.indexOf(previous);
      if (index < 0) {
        showGnomeToast("The scheduled song being edited is no longer available");
        return;
      }
      const updated = buildSongQueueEntryFromDeck({
        deck: currentDeck,
        render: deckDefaultRender(currentDeck),
        currentSectionId: currentDeckPageId,
      });
      if (!updated) return;
      updated.autoAdvance = previous.autoAdvance;
      updated.cueStartTime = queueItemCueStartTime(previous);
      updated.cueVolume = previous.cueVolume;
      const priorPage = findPage(previous.deckSnapshot, previous.source?.pageId);
      if (!updated.transition && !priorPage?.transition) updated.transition = previous.transition;
      updated.itemTheme = setItemThemeRole(previous.itemTheme, {
        theme: currentSongThemeEditingContext.theme,
        outputRole: "audience",
        profile: itemThemeProfileFromSongDeck(currentDeck, currentSongThemeEditingContext.baseProfile),
      });
      updated.itemTheme.editorMaterialized = true;
      // Keep the queue object's identity stable so selection, transition, and
      // editor owners that already reference it continue to follow this song.
      Object.assign(previous, updated);
      currentSongThemeEditingContext.queueItem = previous;
      currentSongQueueItem = previous;
      currentWorkspaceSongDeck = currentDeck;
      currentWorkspaceSong = deckToTransientSong(currentDeck);
      currentSongRenderState = mergeSongRenderState(currentSongRenderState, deckDefaultRender(currentDeck));
      clearSlideUndoHistory();
      setDeckDirty(false);
      renderQueue();
      saveMediaFile();
      showGnomeToast(`Saved local theme and song changes for ${currentDeck.title || "song"}`);
      return;
    }
    try {
      deckToSave.documentType = SONG_DECK_DOCUMENT_TYPE;
      deckToSave.type = SONG_DECK_DOCUMENT_TYPE;
      deckToSave.updatedAt = new Date().toISOString();
      const saved = await songsAPI.save(deckToSave);
      const savedDeckSource = saved || deckToSave;
      const savedDeck = songDeckDocumentFromSongDocument(
        savedDeckSource,
        deckDefaultRender(savedDeckSource),
      );
      if (!stillOwnsEditor()) {
        await refreshSongFolders();
        const searchInput = document.getElementById("songsSearchInput");
        if (searchInput) await refreshSongsBrowser(searchInput.value);
        return true;
      }
      currentDeck = savedDeck || deckToSave;
      currentWorkspaceSongDeck = currentDeck;
      currentWorkspaceSong = deckToTransientSong(currentDeck);
      currentSongRenderState = mergeSongRenderState(currentSongRenderState, deckDefaultRender(currentDeck));
      currentEditingSongId = currentDeck.id;
      const savedEditorDeck = currentDeck;
      const savedEditRevision = deckEditRevision;
      await updateScheduleSongsWithUpdatedSong(currentDeck, {
        render: deckDefaultRender(currentDeck),
        currentSectionId: pageIdToSave,
        previousSongId: deckIdToSave,
      });
      const savedTitle = savedEditorDeck.title || "song";
      if (currentDeck === savedEditorDeck && deckEditRevision === savedEditRevision) {
        clearSlideUndoHistory();
        setDeckDirty(false);
      }
      const searchInput = document.getElementById("songsSearchInput");
      await refreshSongFolders();
      if (searchInput) await refreshSongsBrowser(searchInput.value);
      if (currentDeck === savedEditorDeck) showGnomeToast(`Saved ${savedTitle}`);
      return true;
    } catch (err) {
      console.error("Failed to save song deck:", err);
      if (stillOwnsEditor()) showGnomeToast(`Save failed: ${err.message || err}`);
      return false;
    }
  }
  try {
    const summary = await slidesAPI.save(deckToSave);
    const ownsEditor = stillOwnsEditor();
    if (summary?.id) deckToSave.id = summary.id;
    if (ownsEditor) {
      deckToSave.updatedAt = summary?.updatedAt || new Date().toISOString();
      updateScheduleDecksWithUpdatedDeck(deckToSave, {
        currentPageId: pageIdToSave,
        previousDeckId: summary?.draftId || deckIdToSave,
      });
      clearSlideUndoHistory();
      setDeckDirty(false);
    }
    await refreshSlidesList(document.getElementById("slidesSearchInput")?.value || "");
    if (ownsEditor) showGnomeToast(`Saved “${deckToSave.title || "Untitled"}” to the slide library and matching schedule entries`);
    return true;
  } catch (err) {
    console.error("Failed to save deck:", err);
    if (stillOwnsEditor()) showGnomeToast(`Save failed: ${err.message || err}`);
    return false;
  }
}

function resetCurrentSongToThemeDefault() {
  if (!currentDeck || !currentDeckIsSongDocument()) return;
  const selected = itemThemeForRole(currentSongQueueItem, "audience");
  const theme = currentSongThemeEditingContext?.theme || selected.theme || appliedPresentationTheme;
  if (!theme) {
    showGnomeToast("Select or apply a theme before resetting this song");
    return;
  }

  const outputSize = selectedBiblePreviewOutputSize("dspSelct");
  const resolvedTheme = resolveThemeForTarget({
    theme,
    contentKind: "song",
    outputRole: "audience",
    outputSize,
  });
  recordSlideUndoCheckpoint("Reset song to theme");
  currentDeck = songDeckWithResolvedTheme(currentDeck, resolvedTheme);
  currentDeck.documentType = SONG_DECK_DOCUMENT_TYPE;
  currentDeck.type = SONG_DECK_DOCUMENT_TYPE;
  currentWorkspaceSongDeck = currentDeck;
  currentWorkspaceSong = deckToTransientSong(currentDeck);
  currentSongRenderState = mergeSongRenderState(
    songRenderStateFromSongDocument(currentDeck),
    liveThemeFields(resolvedTheme),
  );
  if (currentSongThemeEditingContext) {
    // Subsequent saves persist the clean theme profile instead of rebuilding
    // overrides from the profile that existed before the reset.
    currentSongThemeEditingContext.baseProfile = resolvedTheme;
  }
  setDeckDirty(true);
  renderSlideEditorState();
  queueAllSlideThumbnailRenders(0);
  showGnomeToast(`Reset ${currentDeck.title || "song"} to “${theme.name || "Theme"}”`);
}

function confirmDeckDeletion(deck) {
  return showRendererConfirm(`Delete "${deck.title || "Untitled Deck"}"?`, {
    title: "Delete deck?",
    confirmLabel: "Delete",
    type: "warning",
  });
}

async function deleteLibraryDeck(summary) {
  if (currentDeck?.id === summary.id) return deleteCurrentDeck();
  if (!(await confirmDeckDeletion(summary))) return;
  if (currentDeck?.id === summary.id) return;
  try {
    const deleted = await slidesAPI.delete(summary.id);
    if (!deleted) throw new Error("The deck could not be found in the slide library");
    await refreshSlidesList(document.getElementById("slidesSearchInput")?.value || "");
  } catch (err) {
    showGnomeToast(`Delete failed: ${err.message || err}`);
  }
}

async function deleteCurrentDeck() {
  if (!currentDeck) return;
  const deckToDelete = currentDeck;
  const editRevision = deckEditRevision;
  const request = deckLibraryActivationGate.begin(deckToDelete.id);
  if (!(await confirmDeckDeletion(deckToDelete))) return;
  // A confirmation dialog yields to the event loop.  If the operator selected
  // a different document while it was open, the destructive command belongs
  // to the old selection and must not continue against the new one.
  if (currentDeck !== deckToDelete) return;
  if (deckEditRevision !== editRevision || !deckLibraryActivationGate.isCurrent(request)) return;
  const operation = deckMutationGate.begin(deckToDelete);
  const stillOwnsEditor = () =>
    deckMutationGate.owns(operation, currentDeck) &&
    deckLibraryActivationGate.isCurrent(request) &&
    deckEditRevision === editRevision;
  const deletingSongDocument =
    deckToDelete.documentType === SONG_DECK_DOCUMENT_TYPE ||
    deckToDelete.type === SONG_DECK_DOCUMENT_TYPE;
  if (deletingSongDocument) {
    try {
      await songsAPI.delete(deckToDelete.id);
      if (!stillOwnsEditor()) return false;
      currentDeck = null;
      currentDeckPageId = null;
      currentDeckDocumentType = "deck";
      currentWorkspaceSongDeck = null;
      currentWorkspaceSong = null;
      clearSlideUndoHistory();
      setDeckDirty(false);
      const searchInput = document.getElementById("songsSearchInput");
      await refreshSongFolders();
      if (searchInput) await refreshSongsBrowser(searchInput.value);
      showSongsWorkspace();
      return true;
    } catch (err) {
      console.error("Failed to delete song:", err);
      if (stillOwnsEditor()) showGnomeToast(`Delete failed: ${err.message || err}`);
    }
    return false;
  }
  try {
    const deleted = await slidesAPI.delete(deckToDelete.id);
    if (!deleted) throw new Error("The deck could not be found in the slide library");
    const clearEditor = stillOwnsEditor();
    if (clearEditor) {
      currentDeck = null;
      currentDeckPageId = null;
      clearSlideUndoHistory();
      setDeckDirty(false);
      renderSlideEditorState();
    }
    await refreshSlidesList(document.getElementById("slidesSearchInput")?.value || "");
    return clearEditor;
  } catch (err) {
    console.error("Failed to delete deck:", err);
    if (stillOwnsEditor()) showGnomeToast(`Delete failed: ${err.message || err}`);
    return false;
  }
}

async function duplicateCurrentDeck(deckId = currentDeck?.id) {
  if (!deckId) return;
  const owner = currentDeck;
  const editRevision = deckEditRevision;
  const request = deckLibraryActivationGate.begin(deckId);
  const stillOwnsEditor = () =>
    deckLibraryActivationGate.isCurrent(request) &&
    currentDeck === owner && deckEditRevision === editRevision;
  const duplicatingCurrent = owner?.id === deckId;
  if (owner && deckDirty) {
    const confirmed = duplicatingCurrent
      ? await showRendererConfirm("Save changes before duplicating? Duplicating will save first.", {
          title: "Save before duplicating?",
          confirmLabel: "Save and duplicate",
        })
      : await showRendererConfirm("Discard unsaved changes to the current deck?", {
          title: "Discard changes?",
          confirmLabel: "Discard",
          type: "warning",
        });
    if (!confirmed || !stillOwnsEditor()) return;
    if (duplicatingCurrent && !(await saveCurrentDeck())) return;
    if (!stillOwnsEditor() || (duplicatingCurrent && deckDirty)) return;
  }
  const operation = deckMutationGate.begin(owner);
  try {
    // Saving a draft may have assigned it a permanent library ID.
    const copy = await slidesAPI.duplicate(duplicatingCurrent ? owner.id : deckId, {});
    if (copy && stillOwnsEditor() && deckMutationGate.owns(operation, currentDeck)) {
      loadDeckIntoWorkspace(normalizeSlideDeck(copy));
    }
    await refreshSlidesList(document.getElementById("slidesSearchInput")?.value || "");
  } catch (err) {
    console.error("Failed to duplicate deck:", err);
    if (stillOwnsEditor() && deckMutationGate.owns(operation, currentDeck)) {
      showGnomeToast(`Duplicate failed: ${err.message || err}`);
    }
  }
}

/* ── Page operations ──────────────────────────────────────── */

function currentPage() {
  if (!currentDeck || !currentDeckPageId) return null;
  return findPage(currentDeck, currentDeckPageId);
}

function selectDeckPage(pageId, { syncLive = true } = {}) {
  commitSlideUndoTransaction();
  slideObjectMediaGate.invalidate();
  currentDeckPageId = pageId;
  activeSlideTextObjectId = null;
  selectedSlideObjectIds.clear();
  editingSlideTextObjectId = null;
  slideInspectorTabManual = false;
  renderSlideEditorState();
  if (syncLive) return syncActiveDeckPresentation().catch(console.error);
  syncCurrentDeckQueueItemSnapshot();
}

function addDeckPage({ afterPageId = currentDeckPageId } = {}) {
  if (!currentDeck) return;
  recordSlideUndoCheckpoint("Add page");
  const ordered = orderedDeckPages(currentDeck);
  const page = createStarterSlidePage({
    label: `Page ${ordered.length + 1}`,
    theme: currentDeck.theme || DEFAULT_DECK_THEME,
  });
  const firstTextId = page.objects?.[0]?.id || null;
  const afterIdx = afterPageId ? ordered.findIndex((p) => p.id === afterPageId) : -1;
  const insertIdx = afterIdx >= 0 ? afterIdx + 1 : ordered.length;
  ordered.splice(insertIdx, 0, page);
  currentDeck.pages = ordered;
  currentDeck.pageSequence = ordered.map((p) => p.id);
  if (currentDeckIsSongDocument()) {
    currentDeck.playOrder = reconcileSongPlayOrder(currentDeck.playOrder, currentDeck.pages);
  }
  currentDeckPageId = page.id;
  activeSlideTextObjectId = firstTextId;
  selectedSlideObjectIds = firstTextId ? new Set([firstTextId]) : new Set();
  editingSlideTextObjectId = firstTextId;
  setDeckDirty(true);
  renderSlideEditorState();
  if (firstTextId) enterSlideTextEdit(firstTextId);
  announceSlideStatus(`Added slide ${insertIdx + 1}`);
}

function duplicateDeckPage(targetPageId = currentDeckPageId) {
  if (!currentDeck) return;
  const ordered = orderedDeckPages(currentDeck);
  const idx = ordered.findIndex((p) => p.id === targetPageId);
  const page = idx >= 0 ? ordered[idx] : currentPage();
  if (!page) return;
  recordSlideUndoCheckpoint("Duplicate page");
  const copy = JSON.parse(JSON.stringify(page));
  copy.id = `page_${(crypto.randomUUID?.() || String(Math.random())).replace(/-/g, "").slice(0, 12)}`;
  for (const obj of copy.objects || []) {
    obj.id = `obj_${(crypto.randomUUID?.() || String(Math.random())).replace(/-/g, "").slice(0, 12)}`;
  }
  const insertIdx = idx >= 0 ? idx + 1 : ordered.length;
  ordered.splice(insertIdx, 0, copy);
  currentDeck.pages = ordered;
  currentDeck.pageSequence = ordered.map((p) => p.id);
  if (currentDeckIsSongDocument()) {
    currentDeck.playOrder = reconcileSongPlayOrder(currentDeck.playOrder, currentDeck.pages);
  }
  currentDeckPageId = copy.id;
  activeSlideTextObjectId = null;
  selectedSlideObjectIds.clear();
  editingSlideTextObjectId = null;
  setDeckDirty(true);
  renderSlideEditorState();
  announceSlideStatus("Duplicated slide");
}

function deleteDeckPage(targetPageId = currentDeckPageId) {
  if (!currentDeck) return;
  const ordered = orderedDeckPages(currentDeck);
  if (ordered.length <= 1) {
    showGnomeToast("A deck must have at least one page");
    return;
  }
  const idx = ordered.findIndex((p) => p.id === targetPageId);
  if (idx < 0) return;
  recordSlideUndoCheckpoint("Delete page");
  ordered.splice(idx, 1);
  currentDeck.pages = ordered;
  currentDeck.pageSequence = ordered.map((p) => p.id);
  if (currentDeckIsSongDocument()) {
    currentDeck.playOrder = reconcileSongPlayOrder(currentDeck.playOrder, currentDeck.pages);
  }
  currentDeckPageId = ordered[Math.min(idx, ordered.length - 1)].id;
  activeSlideTextObjectId = null;
  selectedSlideObjectIds.clear();
  editingSlideTextObjectId = null;
  setDeckDirty(true);
  renderSlideEditorState();
  announceSlideStatus("Deleted slide");
}

function moveDeckPage(pageId, targetIndex) {
  if (!currentDeck || !pageId) return;
  const before = orderedDeckPages(currentDeck).map((p) => p.id);
  const clamped = Math.max(0, Math.min(before.length - 1, targetIndex));
  if (before.indexOf(pageId) === clamped) return;
  recordSlideUndoCheckpoint("Reorder slides");
  reorderDeckPage(currentDeck, pageId, clamped);
  setDeckDirty(true);
  renderDeckPageStrip();
  updateSlideStatusBar();
  announceSlideStatus(`Moved slide to position ${clamped + 1}`);
  void syncActiveDeckPresentation().catch(console.error);
}

/* ── Editor render ────────────────────────────────────────── */

function renderSlideEditorState() {
  const hasDeck = Boolean(currentDeck);
  const page = currentPage();
  const isSong = currentDeckIsSongDocument();

  syncSlidesWorkspaceTitle();
  const themeEditorGroup = document.getElementById("slidesThemeEditorGroup");
  const deckPanel = document.getElementById("slidesPanelDeck");
  if (themeEditorGroup && deckPanel && themeEditorGroup.parentElement !== deckPanel) {
    deckPanel.appendChild(themeEditorGroup);
  }
  const themeEditorTitle = themeEditorGroup?.querySelector(".boxed-list-title");
  if (themeEditorTitle) {
    themeEditorTitle.textContent = currentSongThemeEditingContext && isSong
      ? "Theme Style · Local Song Override"
      : "Theme Style";
  }
  const resetSongThemeRow = document.getElementById("slidesResetSongThemeRow");
  const resetSongThemeBtn = document.getElementById("slidesResetSongThemeBtn");
  const resetTheme = currentSongThemeEditingContext?.theme ||
    itemThemeForRole(currentSongQueueItem, "audience").theme ||
    appliedPresentationTheme;
  if (resetSongThemeRow) resetSongThemeRow.hidden = !isSong;
  if (resetSongThemeBtn) resetSongThemeBtn.disabled = !isSong || !resetTheme;

  const titleInput = document.getElementById("slidesDeckTitleInput");
  if (titleInput) titleInput.value = currentDeck?.title || "";

  const fontFamily = document.getElementById("slidesDeckFontFamily");
  if (fontFamily) fontFamily.value = currentDeck?.theme?.fontFamily || DEFAULT_DECK_THEME.fontFamily;
  const fontSize = document.getElementById("slidesDeckFontSize");
  if (fontSize) fontSize.value = currentDeck?.theme?.fontSize ?? DEFAULT_DECK_THEME.fontSize;
  const textColor = document.getElementById("slidesDeckTextColor");
  if (textColor) textColor.value = currentDeck?.theme?.textColor || DEFAULT_DECK_THEME.textColor;
  const bgColor = document.getElementById("slidesDeckBgColor");
  if (bgColor) bgColor.value = currentDeck?.theme?.backgroundColor || DEFAULT_DECK_THEME.backgroundColor;
  const deckTheme = currentDeck?.theme || DEFAULT_DECK_THEME;
  const themeControls = {
    slidesDeckMinFontSize: deckTheme.minFontSize ?? DEFAULT_DECK_THEME.minFontSize,
    slidesDeckAutosizeMode: deckTheme.autosizeMode || "fit",
    slidesDeckAlign: deckTheme.align || "center",
    slidesDeckVerticalAlign: deckTheme.verticalAlign || "center",
    slidesDeckFontWeight: String(deckTheme.fontWeight || 700),
    slidesDeckFontStyle: deckTheme.fontStyle || "normal",
    slidesDeckLineHeight: deckTheme.lineHeight || 1.18,
    slidesDeckBackdropColor: deckTheme.backdrop?.background?.color || "#101010",
  };
  for (const [id, value] of Object.entries(themeControls)) {
    const control = document.getElementById(id);
    if (control) control.value = value;
  }
  const backdropEnabled = document.getElementById("slidesDeckBackdropEnabled");
  if (backdropEnabled) backdropEnabled.checked = deckTheme.backdrop?.enabled === true;

  const songMetadataGroup = document.getElementById("slidesSongMetadataGroup");
  if (songMetadataGroup) songMetadataGroup.hidden = !isSong;
  const songMetadata = currentDeck?.metadata || {};
  const songHymnal = songMetadata.hymnal || {};
  const songFieldValues = {
    slidesSongNumber:
      Number.isFinite(currentDeck?.songNumber) && currentDeck.songNumber > 0
        ? String(currentDeck.songNumber)
        : "",
    slidesSongAuthors: Array.isArray(songMetadata.authors) ? songMetadata.authors.join(", ") : "",
    slidesSongCopyright: songMetadata.copyright || "",
    slidesSongCcli: songMetadata.ccliNumber || songMetadata.ccli_number || "",
    slidesSongLicense: songMetadata.oneLicense || songMetadata.one_license || "",
    slidesSongHymnalName: songHymnal.name || "",
    slidesSongHymnalNumber: songHymnal.number || "",
    slidesSongMeter: songMetadata.meter || songHymnal.meter || "",
  };
  for (const [id, value] of Object.entries(songFieldValues)) {
    const field = document.getElementById(id);
    if (field) {
      field.value = isSong ? value : "";
      field.disabled = !isSong;
    }
  }

  const pageLabel = document.getElementById("slidesPageLabelInput");
  if (pageLabel) pageLabel.value = page?.label || "";
  const pageBg = document.getElementById("slidesPageBackgroundColor");
  if (pageBg) {
    pageBg.value = page?.background?.color || currentDeck?.theme?.backgroundColor || DEFAULT_DECK_THEME.backgroundColor;
  }
  const bgLabel = document.getElementById("slidesPageBackgroundLabel");
  if (bgLabel) {
    if (page?.background?.type === "image" || page?.background?.type === "video") {
      const p = page.background.path || "";
      bgLabel.textContent = p ? p.split(/[\\/]/).pop() : (page.background.type === "video" ? "Video" : "Image");
    } else {
      bgLabel.textContent = "None";
    }
  }
  const pageNotes = document.getElementById("slidesPageNotes");
  if (pageNotes) pageNotes.value = page?.notes || "";
  syncSlideTransitionControls(
    "slidesPageTransitionEffect",
    "slidesPageTransitionDuration",
    page?.transition,
    { allowInherit: true },
  );
  renderSlideTemplatePicker();

  // Buttons enable/disable
  for (const id of [
    "slidesShowNowBtn",
    "slidesAddScheduleBtn",
    "slidesDeleteDeckBtn",
    "slidesDuplicateDeckBtn",
    "slidesAddPageBtn",
    "slidesDuplicatePageBtn",
    "slidesDeletePageBtn",
    "slidesAddTextBoxBtn",
    "slidesAddImageBtn",
    "slidesShapeMenuBtn",
    "slidesLayoutMenuBtn",
    "slidesAddRectBtn",
    "slidesAddRoundedRectBtn",
    "slidesAddEllipseBtn",
    "slidesAddLineBtn",
  ]) {
    const el = document.getElementById(id);
    if (el) el.disabled = !hasDeck;
  }
  const saveBtn = document.getElementById("slidesSaveDeckBtn");
  if (saveBtn) saveBtn.disabled = !hasDeck || !deckDirty;
  syncSlidesShowNowButton();
  syncSlideUndoRedoButtons();

  renderDeckPageStrip();
  renderSlideCanvas();
  renderSlideInspector();
  updateSlideStatusBar();
}

function applyDeckPageThumbnailBackground(thumb, page) {
  const bg = page?.background || {};
  thumb.style.backgroundColor = "#000";
  thumb.style.backgroundImage = "";
  thumb.style.backgroundRepeat = "no-repeat";
  thumb.style.backgroundSize = "contain";
  thumb.style.backgroundPosition = "center";
  if (bg.type === "image" && bg.path) {
    thumb.style.backgroundColor = "#000";
    thumb.style.backgroundImage = appCssUrl(pathToUrlSafe(bg.path));
  } else if (bg.type === "color" && bg.color) {
    thumb.style.backgroundColor = bg.color;
  }
}

function applyDeckPageThumbnailObjectBox(el, object) {
  const frame = normalizeSlideTextObjectFrame(object?.frame || DEFAULT_TEXT_FRAME);
  el.style.left = `${frame.x * 100}%`;
  el.style.top = `${frame.y * 100}%`;
  el.style.width = `${frame.width * 100}%`;
  el.style.height = `${frame.height * 100}%`;
  el.style.zIndex = String(Number.isFinite(object?.zIndex) ? object.zIndex : 0);
  el.style.opacity = String(clampSlideOpacity(object?.opacity, 1));
  const rotation = Number(object?.rotation);
  if (Number.isFinite(rotation) && rotation !== 0) {
    el.style.transform = `rotate(${rotation}deg)`;
  }
}

function deckFontSizeToThumbCqw(fontSizePx, deckWidth) {
  const width = Number(deckWidth) > 0 ? Number(deckWidth) : 1920;
  const cqw = (Math.max(1, Number(fontSizePx) || 1) / width) * 100;
  return `${Math.max(0.4, cqw).toFixed(3)}cqw`;
}

function createDeckPageThumbnailObject(object, deck = currentDeck) {
  const kind = object?.kind === "image" || object?.kind === "shape" ? object.kind : "text";
  const el = document.createElement("div");
  el.className = `slides-page-list__thumb-object slides-page-list__thumb-object--${kind}`;
  applyDeckPageThumbnailObjectBox(el, object);

  if (kind === "image") {
    const image = object.image && typeof object.image === "object" ? object.image : {};
    if (Number.isFinite(Number(image.radius)) && Number(image.radius) > 0) {
      el.style.borderRadius = `${Math.max(1, Number(image.radius) / 8)}px`;
    }
    if (image.path) {
      const img = document.createElement("img");
      img.src = pathToUrlSafe(image.path);
      img.alt = "";
      img.draggable = false;
      img.style.objectFit = image.fit === "cover" || image.fit === "fill" ? image.fit : "contain";
      el.appendChild(img);
    }
    return el;
  }

  if (kind === "shape") {
    const shape = object.shape && typeof object.shape === "object" ? object.shape : {};
    const shapeEl = document.createElement("div");
    shapeEl.className = "slides-page-list__thumb-shape";
    if (shape.type === "ellipse") {
      shapeEl.style.borderRadius = "999px";
    } else if (Number.isFinite(shape.radius) && shape.radius > 0) {
      shapeEl.style.borderRadius = `${Math.max(1, shape.radius / 8)}px`;
    }
    shapeEl.style.backgroundColor = shape.type === "line" ? "transparent" : (shape.fill || "#ffffff");
    if (shape.stroke || Number.isFinite(shape.strokeWidth)) {
      const strokeWidth = Number.isFinite(shape.strokeWidth) ? Math.max(1, shape.strokeWidth / 3) : 1;
      shapeEl.style.border = `${strokeWidth}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
    }
    if (shape.type === "line") {
      const strokeWidth = Number.isFinite(shape.strokeWidth) && shape.strokeWidth > 0
        ? Math.max(1, shape.strokeWidth / 3)
        : 1;
      shapeEl.classList.add("slides-page-list__thumb-shape--line");
      shapeEl.style.border = "none";
      shapeEl.style.borderTop = `${strokeWidth}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
    }
    el.appendChild(shapeEl);
    return el;
  }

  const style = object.style && typeof object.style === "object" ? object.style : {};
  const alignValue = ["left", "center", "right", "justify"].includes(style.align) ? style.align : "center";
  el.style.color = style.color || deck?.theme?.textColor || "#ffffff";
  el.style.fontFamily = songFontFamilyCSS(style.fontFamily || deck?.theme?.fontFamily);
  const deckWidth = Number(deck?.canvas?.width) || 1920;
  el.style.fontSize = deckFontSizeToThumbCqw(Number(style.fontSize) || Number(deck?.theme?.fontSize) || 72, deckWidth);
  el.style.lineHeight = String(style.lineHeight || 1.15);
  el.style.textAlign = alignValue;
  el.style.alignItems =
    alignValue === "left" ? "flex-start" : alignValue === "right" ? "flex-end" : alignValue === "justify" ? "stretch" : "center";
  el.style.justifyContent =
    style.verticalAlign === "top"
      ? "flex-start"
      : style.verticalAlign === "bottom"
        ? "flex-end"
        : "center";
  if (Number.isFinite(Number(style.borderRadius)) && Number(style.borderRadius) > 0) {
    el.style.borderRadius = `${Math.max(1, Number(style.borderRadius) / 8)}px`;
  }
  if (style.textShadow === false) el.style.textShadow = "none";
  if (Number.isFinite(Number(style.letterSpacing)) && Number(style.letterSpacing) !== 0) {
    el.style.letterSpacing = `${Number(style.letterSpacing)}em`;
  }
  if (["uppercase", "lowercase", "capitalize"].includes(style.textTransform)) {
    el.style.textTransform = style.textTransform;
  }
  if (object.background?.type === "color" && object.background.color) {
    el.style.backgroundColor = object.background.color;
  }
  const blocks = Array.isArray(object.blocks) ? object.blocks : [];
  for (const block of blocks) {
    const line = document.createElement("div");
    line.className = "slides-page-list__thumb-text-line";
    const segments = Array.isArray(block?.primary?.segments) ? block.primary.segments : [];
    if (block?.type === "spacer" || segments.length === 0) {
      line.textContent = "\u00a0";
    } else {
      for (const segment of segments) {
        const span = document.createElement("span");
        span.textContent = segment?.text || "";
        const segmentStyle = textStyleFromSegment(segment);
        if (segmentStyle.color) span.style.color = segmentStyle.color;
        if (segmentStyle.fontFamily) span.style.fontFamily = songFontFamilyCSS(segmentStyle.fontFamily);
        if (segmentStyle.fontSize) {
          span.style.fontSize = deckFontSizeToThumbCqw(segmentStyle.fontSize, deckWidth);
        }
        if (segmentStyle.backgroundColor) span.style.backgroundColor = segmentStyle.backgroundColor;
        if (segmentStyle.fontWeight) span.style.fontWeight = segmentStyle.fontWeight;
        if (segmentStyle.fontStyle) span.style.fontStyle = segmentStyle.fontStyle;
        if (segmentStyle.textDecoration) span.style.textDecoration = segmentStyle.textDecoration;
        line.appendChild(span);
      }
    }
    el.appendChild(line);
  }
  if (blocks.length === 0) el.textContent = slideTextObjectText(object);
  return el;
}

function renderDeckPageThumbnail(thumb, page, deck = currentDeck) {
  thumb.innerHTML = "";
  const signature = slideThumbnailSignature(page, deck);
  const cached = slideThumbnailCache.get(page?.id);
  if (cached?.signature === signature && cached.url) {
    thumb.classList.add("slides-page-list__thumb--rendered");
    thumb.style.backgroundColor = "#000";
    thumb.style.backgroundImage = appCssUrl(cached.url);
    thumb.style.backgroundRepeat = "no-repeat";
    thumb.style.backgroundSize = "contain";
    thumb.style.backgroundPosition = "center";
    return;
  }
  thumb.classList.remove("slides-page-list__thumb--rendered");
  applyDeckPageThumbnailBackground(thumb, page);
  const objects = orderedSlideObjects(page).filter((obj) => obj && obj.hidden !== true);
  for (const object of objects) {
    thumb.appendChild(createDeckPageThumbnailObject(object, deck));
  }
}

function renderDeckPageStrip() {
  const host = document.getElementById("slidesPageList");
  if (!host) return;
  host.innerHTML = "";
  if (!currentDeck) return;
  const pages = orderedDeckPages(currentDeck);
  const clearDropClasses = () => {
    host.querySelectorAll(".is-drag-over-before, .is-drag-over-after").forEach((el) => {
      el.classList.remove("is-drag-over-before", "is-drag-over-after");
    });
  };
  pages.forEach((page, idx) => {
    const row = document.createElement("div");
    row.className = "slides-page-list__item";
    row.draggable = true;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", page.id === currentDeckPageId ? "true" : "false");
    if (page.id === currentDeckPageId) row.classList.add("is-active");
    row.dataset.pageId = page.id;

    const idxEl = document.createElement("span");
    idxEl.className = "slides-page-list__index";
    idxEl.textContent = String(idx + 1);

    const wrap = document.createElement("div");
    wrap.style.flex = "1";
    wrap.style.minWidth = "0";

    const thumb = document.createElement("div");
    thumb.className = "slides-page-list__thumb";
    renderDeckPageThumbnail(thumb, page, currentDeck);

    const label = document.createElement("div");
    label.className = "slides-page-list__label";
    label.textContent = page.label || `Page ${idx + 1}`;

    wrap.appendChild(thumb);
    wrap.appendChild(label);
    row.appendChild(idxEl);
    row.appendChild(wrap);
    row.addEventListener("click", () => {
      selectDeckPage(page.id);
    });
    row.addEventListener("dblclick", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const menu = ensureSlideContextMenu();
      menu.open(event.clientX, event.clientY, [
        { label: "New Slide After", onSelect: () => addDeckPage({ afterPageId: page.id }) },
        { label: "Duplicate Slide", onSelect: () => duplicateDeckPage(page.id) },
        { type: "separator" },
        { label: "Move Up", disabled: idx === 0, onSelect: () => moveDeckPage(page.id, idx - 1) },
        { label: "Move Down", disabled: idx === pages.length - 1, onSelect: () => moveDeckPage(page.id, idx + 1) },
        { type: "separator" },
        { label: "Delete Slide", destructive: true, disabled: pages.length <= 1, onSelect: () => deleteDeckPage(page.id) },
      ], { ariaLabel: `Actions for slide ${idx + 1}` });
    });
    row.addEventListener("dragstart", (event) => {
      draggingSlidePageId = page.id;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", page.id);
      }
      row.style.opacity = "0.55";
    });
    row.addEventListener("dragend", () => {
      draggingSlidePageId = null;
      row.style.opacity = "";
      clearDropClasses();
    });
    row.addEventListener("dragover", (event) => {
      if (!draggingSlidePageId || draggingSlidePageId === page.id) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      const rect = row.getBoundingClientRect();
      const before = event.clientY < rect.top + rect.height / 2;
      clearDropClasses();
      row.classList.add(before ? "is-drag-over-before" : "is-drag-over-after");
    });
    row.addEventListener("dragleave", () => {
      row.classList.remove("is-drag-over-before", "is-drag-over-after");
    });
    row.addEventListener("drop", (event) => {
      if (!draggingSlidePageId || draggingSlidePageId === page.id) return;
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      const before = event.clientY < rect.top + rect.height / 2;
      const fromId = draggingSlidePageId;
      draggingSlidePageId = null;
      clearDropClasses();
      const currentOrdered = orderedDeckPages(currentDeck).map((p) => p.id);
      const fromIdx = currentOrdered.indexOf(fromId);
      let targetIdx = idx + (before ? 0 : 1);
      if (fromIdx >= 0 && fromIdx < targetIdx) targetIdx -= 1;
      moveDeckPage(fromId, targetIdx);
    });
    host.appendChild(row);
  });
}

function slideThumbnailSignature(page, deck = currentDeck) {
  if (!page || !deck) return "";
  try {
    return JSON.stringify({
      canvas: deck.canvas || null,
      rendererPixelRatio: slideThumbnailPixelRatio(),
      theme: deck.theme || null,
      background: page.background || null,
      objects: Array.isArray(page.objects) ? page.objects : [],
    });
  } catch {
    return `${Date.now()}`;
  }
}

function scheduleCurrentSlideThumbnailRefresh(delayMs = SLIDE_THUMBNAIL_IDLE_MS) {
  if (!currentDeck || !currentDeckPageId) return;
  queueSlideThumbnailRender(currentDeckPageId, delayMs);
}

function queueAllSlideThumbnailRenders(delayMs = 250) {
  if (!currentDeck || !Array.isArray(currentDeck.pages)) return;
  for (const page of currentDeck.pages) {
    queueSlideThumbnailRender(page.id, delayMs);
  }
}

function clearSlideThumbnailState() {
  for (const timer of slideThumbnailTimers.values()) {
    clearTimeout(timer);
  }
  slideThumbnailTimers.clear();
  readySlideThumbnails.clear();
  for (const { url } of slideThumbnailCache.values()) URL.revokeObjectURL(url);
  slideThumbnailCache.clear();
}

function queueSlideThumbnailRender(pageId, delayMs = SLIDE_THUMBNAIL_IDLE_MS) {
  if (!currentDeck || !pageId) return;
  readySlideThumbnails.delete(pageId);
  clearTimeout(slideThumbnailTimers.get(pageId));
  const timer = setTimeout(() => {
    slideThumbnailTimers.delete(pageId);
    readySlideThumbnails.add(pageId);
    void drainSlideThumbnailQueue();
  }, Math.max(0, delayMs));
  slideThumbnailTimers.set(pageId, timer);
}

async function drainSlideThumbnailQueue() {
  if (renderingSlideThumbnails) return;
  renderingSlideThumbnails = true;
  try {
    for (const pageId of readySlideThumbnails) {
      readySlideThumbnails.delete(pageId);
      try {
        await renderSlideThumbnailForPage(pageId);
      } catch (err) {
        console.warn("Failed to render slide thumbnail:", err);
      }
      if (readySlideThumbnails.size) await scheduler.yield();
    }
  } finally {
    renderingSlideThumbnails = false;
  }
}

async function renderSlideThumbnailForPage(pageId) {
  const deck = currentDeck;
  const page = findPage(deck, pageId);
  if (!deck || !page) return;
  const scheduledSignature = slideThumbnailSignature(page, deck);
  if (slideThumbnailCache.get(pageId)?.signature === scheduledSignature) return;
  const blob = await renderSlidePageThumbnail(page, deck);
  if (!blob || deck !== currentDeck || findPage(deck, pageId) !== page ||
      slideThumbnailSignature(page, deck) !== scheduledSignature) return;
  const previous = slideThumbnailCache.get(pageId);
  if (previous) URL.revokeObjectURL(previous.url);
  slideThumbnailCache.set(pageId, { signature: scheduledSignature, url: URL.createObjectURL(blob) });
  if (isSlidesWorkspaceVisible()) {
    const thumb = document.querySelector(`#slidesPageList [data-page-id="${CSS.escape(pageId)}"] .slides-page-list__thumb`);
    if (thumb) renderDeckPageThumbnail(thumb, page, deck);
  }
}

function slideThumbnailRectForFrame(frame) {
  const f = normalizeSlideTextObjectFrame(frame || DEFAULT_TEXT_FRAME);
  return {
    x: f.x * SLIDE_THUMBNAIL_WIDTH,
    y: f.y * SLIDE_THUMBNAIL_HEIGHT,
    width: f.width * SLIDE_THUMBNAIL_WIDTH,
    height: f.height * SLIDE_THUMBNAIL_HEIGHT,
  };
}

function loadSlideThumbnailImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timeout = setTimeout(() => finish(null), 1800);
    img.onload = () => {
      clearTimeout(timeout);
      finish(img);
    };
    img.onerror = () => {
      clearTimeout(timeout);
      finish(null);
    };
    img.src = src;
  });
}

function drawSlideThumbnailImage(ctx, img, x, y, width, height, fit = "cover") {
  if (!img || !width || !height) return;
  if (fit === "fill") {
    ctx.drawImage(img, x, y, width, height);
    return;
  }
  const iw = img.naturalWidth || img.width || 1;
  const ih = img.naturalHeight || img.height || 1;
  const scale = fit === "contain" ? Math.min(width / iw, height / ih) : Math.max(width / iw, height / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  ctx.drawImage(img, x + (width - dw) / 2, y + (height - dh) / 2, dw, dh);
}

async function drawSlideThumbnailBackground(ctx, page, deck) {
  const bg = page?.background || {};
  const color = bg.color || deck?.theme?.backgroundColor || DEFAULT_DECK_THEME.backgroundColor;
  ctx.fillStyle = color || "#000000";
  ctx.fillRect(0, 0, SLIDE_THUMBNAIL_WIDTH, SLIDE_THUMBNAIL_HEIGHT);
  if (bg.type === "image" && bg.path) {
    const img = await loadSlideThumbnailImage(pathToUrlSafe(bg.path));
    if (img) drawSlideThumbnailImage(ctx, img, 0, 0, SLIDE_THUMBNAIL_WIDTH, SLIDE_THUMBNAIL_HEIGHT, "contain");
  }
}

async function drawSlideThumbnailObject(ctx, object, deck) {
  if (!object || object.hidden === true) return;
  const kind = object.kind === "image" || object.kind === "shape" ? object.kind : "text";
  const rect = slideThumbnailRectForFrame(object.frame);
  ctx.save();
  ctx.globalAlpha = clampSlideOpacity(object.opacity, 1);
  const rotation = Number(object.rotation);
  if (Number.isFinite(rotation) && rotation !== 0) {
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    ctx.translate(cx, cy);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.translate(-cx, -cy);
  }
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.width, rect.height);
  ctx.clip();

  if (kind === "image") {
    const image = object.image && typeof object.image === "object" ? object.image : {};
    const img = await loadSlideThumbnailImage(pathToUrlSafe(image.path));
    if (img) drawSlideThumbnailImage(ctx, img, rect.x, rect.y, rect.width, rect.height, image.fit || "contain");
    ctx.restore();
    return;
  }

  if (kind === "shape") {
    const shape = object.shape && typeof object.shape === "object" ? object.shape : {};
    const rawStrokeWidth = Number(shape.strokeWidth);
    const hasStroke = Boolean(shape.stroke) || (Number.isFinite(rawStrokeWidth) && rawStrokeWidth > 0);
    ctx.fillStyle = shape.fill || "#ffffff";
    ctx.strokeStyle = shape.stroke || shape.fill || "#ffffff";
    ctx.lineWidth = hasStroke ? Math.max(1, rawStrokeWidth || 1) : 0;
    if (shape.type === "line") {
      ctx.beginPath();
      ctx.moveTo(rect.x, rect.y + rect.height / 2);
      ctx.lineTo(rect.x + rect.width, rect.y + rect.height / 2);
      ctx.lineWidth = Math.max(1, Number(shape.strokeWidth) || 4);
      ctx.stroke();
    } else if (shape.type === "ellipse") {
      ctx.beginPath();
      ctx.ellipse(rect.x + rect.width / 2, rect.y + rect.height / 2, rect.width / 2, rect.height / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      if (hasStroke) ctx.stroke();
    } else {
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
      if (hasStroke) ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
    }
    ctx.restore();
    return;
  }

  const bg = object.background && typeof object.background === "object" ? object.background : null;
  if (bg?.type === "color") {
    ctx.fillStyle = bg.color || "transparent";
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
  } else if (bg?.type === "image" && bg.path) {
    const bgImg = await loadSlideThumbnailImage(pathToUrlSafe(bg.path));
    if (bgImg) drawSlideThumbnailImage(ctx, bgImg, rect.x, rect.y, rect.width, rect.height, "cover");
  }

  const style = object.style && typeof object.style === "object" ? object.style : {};
  const deckFontSize = Number(deck?.theme?.fontSize) || DEFAULT_DECK_THEME.fontSize;
  const scale = SLIDE_THUMBNAIL_WIDTH / (deck?.canvas?.width || 1920);
  const baseFontSize = Math.max(3, (Number(style.fontSize) || deckFontSize) * scale);
  const baseFamily = style.fontFamily || deck?.theme?.fontFamily;
  const baseColor = style.color || deck?.theme?.textColor || "#ffffff";
  const blocks = Array.isArray(object.blocks) ? object.blocks : [];
  const lines = blocks.length
    ? blocks.map((block) => {
        const segments = Array.isArray(block?.primary?.segments) ? block.primary.segments : [];
        return segments.map((segment) => {
          const segmentStyle = textStyleFromSegment(segment);
          return {
            text: segment?.text || "",
            color: segmentStyle.color || baseColor,
            backgroundColor: segmentStyle.backgroundColor || "",
            fontFamily: segmentStyle.fontFamily || baseFamily,
            fontSize: Math.max(3, (segmentStyle.fontSize || Number(style.fontSize) || deckFontSize) * scale),
            fontWeight: segmentStyle.fontWeight || style.fontWeight || "700",
            fontStyle: segmentStyle.fontStyle || style.fontStyle || "normal",
          };
        });
      })
    : slideTextObjectText(object).split(/\r?\n/).map((text) => [{
        text,
        color: baseColor,
        backgroundColor: "",
        fontFamily: baseFamily,
        fontSize: baseFontSize,
        fontWeight: style.fontWeight || "700",
        fontStyle: style.fontStyle || "normal",
      }]);
  const lineHeights = lines.map((runs) =>
    Math.max(baseFontSize, ...runs.map((run) => run.fontSize)) * (Number(style.lineHeight) || 1.15));
  const totalHeight = Math.max(baseFontSize, lineHeights.reduce((sum, height) => sum + height, 0));
  const pad = Math.max(3, baseFontSize * 0.25);
  const verticalAlign = style.verticalAlign || "center";
  let y = rect.y + pad;
  if (verticalAlign === "center") y = rect.y + (rect.height - totalHeight) / 2;
  if (verticalAlign === "bottom") y = rect.y + rect.height - totalHeight - pad;
  const align = style.align || "center";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  for (const [lineIndex, runs] of lines.entries()) {
    const measuredRuns = [];
    let lineWidth = 0;
    for (const run of runs) {
      const family = songFontFamilyCSS(run.fontFamily);
      const font = `${run.fontStyle} ${run.fontWeight} ${run.fontSize}px ${family}`;
      try {
        await document.fonts?.load?.(font, run.text || " ");
      } catch {}
      ctx.font = font;
      const width = ctx.measureText(run.text).width;
      measuredRuns.push({ ...run, font, width });
      lineWidth += width;
    }
    let x = rect.x + pad;
    if (align === "center") x = rect.x + (rect.width - lineWidth) / 2;
    if (align === "right") x = rect.x + rect.width - pad - lineWidth;
    for (const run of measuredRuns) {
      ctx.font = run.font;
      if (run.backgroundColor) {
        ctx.fillStyle = run.backgroundColor;
        ctx.fillRect(x, y, run.width, lineHeights[lineIndex]);
      }
      ctx.fillStyle = run.color;
      ctx.fillText(run.text || " ", x, y);
      x += run.width;
    }
    y += lineHeights[lineIndex];
  }
  ctx.restore();
}

async function renderSlidePageThumbnail(page, deck) {
  if (typeof document === "undefined") return "";
  const canvas = document.createElement("canvas");
  const pixelRatio = slideThumbnailPixelRatio();
  canvas.width = Math.round(SLIDE_THUMBNAIL_WIDTH * pixelRatio);
  canvas.height = Math.round(SLIDE_THUMBNAIL_HEIGHT * pixelRatio);
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.scale(pixelRatio, pixelRatio);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  await drawSlideThumbnailBackground(ctx, page, deck);
  for (const object of orderedSlideObjects(page)) {
    await drawSlideThumbnailObject(ctx, object, deck);
  }
  try {
    // PNG keeps text edges and per-segment colors exact; JPEG introduces
    // visible color shifts and halos in small lyric thumbnails.
    return await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  } catch {
    return "";
  }
}

function clampSlideFrame(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function slideTextObjectsForPage(page, { create = false } = {}) {
  if (!page) return [];
  if (!Array.isArray(page.objects)) {
    if (!create) return [];
    page.objects = [];
  }
  let textObjects = page.objects.filter((o) => o && o.kind === "text");
  if (textObjects.length === 0 && create) {
    const obj = createTextObject({});
    page.objects.push(obj);
    textObjects = [obj];
    setDeckDirty(true);
  }
  return textObjects;
}

function slideObjectsForPage(page, { createText = false } = {}) {
  if (!page) return [];
  if (!Array.isArray(page.objects)) {
    if (!createText) return [];
    page.objects = [];
  }
  if (createText) slideTextObjectsForPage(page, { create: true });
  return Array.isArray(page.objects) ? page.objects.filter(Boolean) : [];
}

function slideObjectById(page, objectId) {
  if (!page || !objectId || !Array.isArray(page.objects)) return null;
  return page.objects.find((o) => o && o.id === objectId) || null;
}

function slideTextObjectById(page, objectId) {
  const obj = slideObjectById(page, objectId);
  return obj?.kind === "text" ? obj : null;
}

function activeSlideTextObject(page = currentPage(), { create = false } = {}) {
  const textObjects = slideTextObjectsForPage(page, { create });
  if (textObjects.length === 0) return null;
  let obj = slideTextObjectById(page, activeSlideTextObjectId);
  if (!obj) {
    obj = textObjects[0];
    activeSlideTextObjectId = obj.id;
  }
  return obj;
}

function orderedSlideObjects(page, { kind = null } = {}) {
  const objects = slideObjectsForPage(page);
  return objects
    .map((object, index) => ({ object, index }))
    .filter(({ object }) => !kind || object.kind === kind)
    .sort((a, b) => {
      const az = Number.isFinite(a.object?.zIndex) ? a.object.zIndex : 0;
      const bz = Number.isFinite(b.object?.zIndex) ? b.object.zIndex : 0;
      return az === bz ? a.index - b.index : az - bz;
    })
    .map(({ object }) => object);
}

function maxSlideObjectZIndex(page) {
  return slideObjectsForPage(page).reduce(
    (max, obj) => Math.max(max, Number.isFinite(obj?.zIndex) ? obj.zIndex : 0),
    0,
  );
}

function newSlideObjectId() {
  return `obj_${(crypto.randomUUID?.() || String(Math.random())).replace(/-/g, "").slice(0, 12)}`;
}

function cloneSlideObject(object) {
  try {
    return structuredClone(object);
  } catch {
    return JSON.parse(JSON.stringify(object));
  }
}

function clampSlideOpacity(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function slideObjectFrameAtCanvasPoint(frame, { clientX = null, clientY = null } = {}) {
  const canvas = document.getElementById("slidesCanvas");
  const f = normalizeSlideTextObjectFrame(frame || DEFAULT_TEXT_FRAME);
  if (!canvas || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return f;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return f;
  return {
    ...f,
    x: Math.max(0, Math.min(1 - f.width, (clientX - rect.left) / rect.width - f.width / 2)),
    y: Math.max(0, Math.min(1 - f.height, (clientY - rect.top) / rect.height - f.height / 2)),
  };
}

function offsetSlideObjectFrame(frame, { clientX = null, clientY = null } = {}) {
  const f = normalizeSlideTextObjectFrame(frame || DEFAULT_TEXT_FRAME);
  if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
    return slideObjectFrameAtCanvasPoint(f, { clientX, clientY });
  }
  const offset = Math.min(0.24, (slideObjectPasteCount + 1) * 0.04);
  return {
    ...f,
    x: Math.max(0, Math.min(1 - f.width, f.x + offset)),
    y: Math.max(0, Math.min(1 - f.height, f.y + offset)),
  };
}

function announceSlideStatus(message) {
  const region = document.getElementById("slidesEditorLiveStatus");
  if (!region) return;
  region.textContent = "";
  queueMicrotask(() => {
    region.textContent = String(message || "");
  });
}

function ensureSlideContextMenu() {
  if (!slideContextMenu) {
    slideContextMenu = createSlideContextMenu({
      menuEl: document.getElementById("slidesEditorContextMenu"),
    });
  }
  return slideContextMenu;
}

function syncSlideObjectDomClasses() {
  document.querySelectorAll(".slides-canvas-text-object").forEach((el) => {
    const id = el.dataset.objectId || "";
    const isSelected = Boolean(id) && selectedSlideObjectIds.has(id);
    const isPrimary = Boolean(activeSlideTextObjectId) && id === activeSlideTextObjectId;
    const isEditing = Boolean(editingSlideTextObjectId) && id === editingSlideTextObjectId;
    el.classList.toggle("is-selected", isSelected);
    el.classList.toggle("is-active", isPrimary);
    el.classList.toggle("is-editing", isEditing);
    const editor = el.querySelector(".slides-canvas-text-input");
    if (editor) {
      editor.contentEditable = isEditing ? "true" : "false";
    }
  });
}

function selectedSlideObjects(page = currentPage()) {
  if (!page) return [];
  const objects = orderedSlideObjects(page);
  const selected = objects.filter((obj) => selectedSlideObjectIds.has(obj.id));
  if (selected.length) return selected;
  if (activeSlideTextObjectId) {
    const single = slideObjectById(page, activeSlideTextObjectId);
    if (single) return [single];
  }
  return [];
}

function enterSlideTextEdit(objectId, { selectAll = false, cursorAtEnd = true } = {}) {
  const page = currentPage();
  const obj = slideTextObjectById(page, objectId);
  if (!obj || obj.locked === true || obj.hidden === true) return false;
  activeSlideTextObjectId = obj.id;
  selectedSlideObjectIds = new Set([obj.id]);
  editingSlideTextObjectId = obj.id;
  slideTextSelectionState = null;
  syncSlideObjectDomClasses();
  const editor = slideTextInputForObject(obj.id);
  if (editor) {
    editor.focus({ preventScroll: true });
    try {
      const sel = window.getSelection?.();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editor);
        if (!selectAll) range.collapse(!cursorAtEnd);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {}
  }
  syncSlideToolbarState();
  renderSlideInspector();
  updateSlideStatusBar();
  return true;
}

function exitSlideTextEdit({ commit = true } = {}) {
  if (!editingSlideTextObjectId) return false;
  editingSlideTextObjectId = null;
  slideTextSelectionState = null;
  if (commit) commitSlideUndoTransaction();
  syncSlideObjectDomClasses();
  syncSlideToolbarState();
  updateSlideStatusBar();
  return true;
}

function clearSlideObjectSelection() {
  exitSlideTextEdit();
  activeSlideTextObjectId = null;
  selectedSlideObjectIds.clear();
  syncSlideObjectDomClasses();
  syncSlideToolbarState();
  renderSlideInspector();
  updateSlideStatusBar();
}

function selectSlideObject(objectId, { focus = false, additive = false, edit = false } = {}) {
  const page = currentPage();
  const obj = objectId ? slideObjectById(page, objectId) : null;
  if (editingSlideTextObjectId && editingSlideTextObjectId !== objectId) {
    exitSlideTextEdit();
  }
  if (!obj) {
    if (!additive) clearSlideObjectSelection();
    return;
  }
  if (additive) {
    if (selectedSlideObjectIds.has(obj.id)) {
      selectedSlideObjectIds.delete(obj.id);
      if (activeSlideTextObjectId === obj.id) {
        activeSlideTextObjectId = Array.from(selectedSlideObjectIds).at(-1) || null;
      }
    } else {
      selectedSlideObjectIds.add(obj.id);
      activeSlideTextObjectId = obj.id;
    }
  } else {
    selectedSlideObjectIds = new Set([obj.id]);
    activeSlideTextObjectId = obj.id;
  }
  slideInspectorTabManual = false;
  syncSlideObjectDomClasses();
  if ((focus || edit) && obj.kind === "text" && obj.locked !== true && obj.hidden !== true) {
    enterSlideTextEdit(obj.id);
    return;
  }
  syncSlideToolbarState();
  renderSlideInspector();
  updateSlideStatusBar();
}

function selectSlideTextObject(objectId, opts = {}) {
  selectSlideObject(objectId, opts);
}

function slideTextObjectText(object) {
  return blocksToText(object?.blocks || []);
}

function renderSlideTextInputFromBlocks(editor, blocks) {
  if (!editor) return;
  editor.innerHTML = "";
  const source = Array.isArray(blocks) && blocks.length ? blocks : textToSegmentsBlocks("");
  for (const block of source) {
    const lineEl = document.createElement("div");
    lineEl.className = "slides-canvas-text-line";
    if (block?.id) lineEl.dataset.blockId = block.id;
    if (block?.align && ["left", "center", "right", "justify"].includes(block.align)) {
      lineEl.style.textAlign = block.align;
    }
    const segments = block?.type === "lyricLine" && Array.isArray(block.primary?.segments)
      ? block.primary.segments
      : [];
    if (!segments.length || segments.every((segment) => !segment?.text)) {
      lineEl.appendChild(document.createElement("br"));
    } else {
      for (const segment of segments) {
        const span = document.createElement("span");
        span.textContent = segment?.text || "";
        applySongSegmentStyleToElement(span, segment?.style);
        lineEl.appendChild(span);
      }
    }
    editor.appendChild(lineEl);
  }
}

function isSlideTextBlockElement(node) {
  return (
    node?.nodeType === Node.ELEMENT_NODE &&
    ["DIV", "P", "LI"].includes(node.tagName)
  );
}

function styleFromDomElement(element, inherited = {}) {
  const next = { ...inherited };
  if (!element || element.nodeType !== Node.ELEMENT_NODE) return next;
  const style = element.style || {};
  if (style.color) next.color = style.color;
  if (style.fontFamily) next.fontFamily = style.fontFamily;
  if (style.backgroundColor) next.backgroundColor = style.backgroundColor;
  if (style.fontWeight) next.fontWeight = style.fontWeight;
  if (style.fontStyle) next.fontStyle = style.fontStyle;
  const decoration = style.textDecorationLine || style.textDecoration;
  if (decoration) next.textDecoration = decoration;
  return textStyleFromSegment({ style: next });
}

function appendRichTextSegment(lines, text, style) {
  if (typeof text !== "string" || text.length === 0) return;
  const parts = text.replace(/\u00a0/g, " ").split("\n");
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) lines.push([]);
    if (!parts[i]) continue;
    lines[lines.length - 1].push({
      type: "text",
      text: parts[i],
      ...(Object.keys(style || {}).length > 0 ? { style } : {}),
    });
  }
}

function collectRichTextLines(node, inheritedStyle = {}) {
  const lines = [[]];
  const walk = (current, style) => {
    if (!current) return;
    if (current.nodeType === Node.TEXT_NODE) {
      appendRichTextSegment(lines, current.nodeValue || "", style);
      return;
    }
    if (current.nodeType !== Node.ELEMENT_NODE) return;
    if (current.tagName === "BR") {
      lines.push([]);
      return;
    }
    const nextStyle = styleFromDomElement(current, style);
    for (const child of current.childNodes) {
      walk(child, nextStyle);
    }
  };
  walk(node, inheritedStyle);
  while (
    lines.length > 1 &&
    lines[lines.length - 1].length === 0 &&
    isSlideTextBlockElement(node)
  ) {
    lines.pop();
  }
  return lines;
}

function slideTextBlocksFromInput(editor, previousBlocks = []) {
  if (!editor) return textToSegmentsBlocks("");
  const childNodes = Array.from(editor.childNodes);
  const hasDirectBlocks = childNodes.some(isSlideTextBlockElement);
  const entries = [];
  if (hasDirectBlocks) {
    for (const child of childNodes) {
      if (isSlideTextBlockElement(child)) {
        const align = ["left", "center", "right", "justify"].includes(child.style?.textAlign)
          ? child.style.textAlign
          : null;
        const blockId = child.dataset?.blockId || null;
        for (const [index, segments] of collectRichTextLines(child).entries()) {
          entries.push({ segments, align, blockId: index === 0 ? blockId : null, line: index === 0 ? child : null });
        }
      } else {
        const collected = collectRichTextLines(child);
        if (collected.some((line) => line.length > 0)) {
          for (const lineSegments of collected) {
            entries.push({ segments: lineSegments, align: null, blockId: null });
          }
        }
      }
    }
  } else {
    for (const lineSegments of collectRichTextLines(editor)) {
      entries.push({ segments: lineSegments, align: null, blockId: null });
    }
  }
  const normalizedEntries = entries.length ? entries : [{ segments: [], align: null, blockId: null }];
  // Enter can clone a line's data-block-id. Only the first occurrence owns
  // that line's translations and annotations. Reserve IDs of later lines too.
  const previousById = new Map(previousBlocks.map((block) => [block.id, block]));
  const reserved = new Set(normalizedEntries.map((entry) => entry.blockId).filter(Boolean));
  const used = new Set();
  return normalizedEntries.map(({ segments, align, blockId, line }, index) => {
    const candidate = blockId ? previousById.get(blockId) : previousBlocks[index];
    const previous = candidate && !used.has(candidate.id) && (blockId || !reserved.has(candidate.id))
      ? candidate : {};
    const id = previous.id || `block_${(crypto.randomUUID?.() || String(Math.random())).replace(/-/g, "").slice(0, 8)}`;
    used.add(id);
    if (line && line.dataset.blockId !== id) line.dataset.blockId = id;
    const normalizedSegments = normalizeSongSegments(segments);
    const preservedAlign = align || (["left", "center", "right", "justify"].includes(previous.align) ? previous.align : null);
    const preservedParagraphStyle = previous.paragraphStyle && typeof previous.paragraphStyle === "object"
      ? structuredClone(previous.paragraphStyle)
      : null;
    const baseMeta = {
      id,
      ...(preservedAlign ? { align: preservedAlign } : {}),
      ...(preservedParagraphStyle ? { paragraphStyle: preservedParagraphStyle } : {}),
      translations: Array.isArray(previous.translations) ? previous.translations : [],
      annotations: Array.isArray(previous.annotations) ? previous.annotations : [],
    };
    if (!normalizedSegments.length) {
      return {
        type: "spacer",
        ...baseMeta,
        primary: {
          lang: previous.primary?.lang || "en",
          segments: [],
        },
      };
    }
    return {
      type: "lyricLine",
      ...baseMeta,
      primary: {
        lang: previous.primary?.lang || "en",
        segments: normalizedSegments,
      },
    };
  });
}

function slideTextObjectElementById(objectId) {
  if (!objectId) return null;
  return Array.from(document.querySelectorAll(".slides-canvas-text-object"))
    .find((el) => el.dataset.objectId === objectId) || null;
}

function slideTextInputForObject(objectId) {
  return slideTextObjectElementById(objectId)?.querySelector(".slides-canvas-text-input") || null;
}

function captureSlideTextSelection(objectId) {
  const editor = slideTextInputForObject(objectId);
  const range = editor ? saveSongEditorCursorPosition(editor) : null;
  if (range && range.start !== range.end) {
    slideTextSelectionState = {
      objectId,
      start: Math.min(range.start, range.end),
      end: Math.max(range.start, range.end),
    };
    return slideTextSelectionState;
  }
  slideTextSelectionState = null;
  return null;
}

function selectedSlideTextRange(objectId) {
  if (
    slideTextSelectionState &&
    slideTextSelectionState.objectId === objectId &&
    slideTextSelectionState.start !== slideTextSelectionState.end
  ) {
    return slideTextSelectionState;
  }
  const live = captureSlideTextSelection(objectId);
  if (live) return live;
  return null;
}

let readabilityFrame = 0;
function scheduleSlideReadabilityCheck() {
  if (readabilityFrame) return;
  readabilityFrame = requestAnimationFrame(() => {
    readabilityFrame = 0;
    const notice = document.getElementById("slideReadability");
    const canvas = document.getElementById("slidesCanvas");
    if (!notice || !canvas) return;
    const scale = canvas.getBoundingClientRect().width / (currentDeck?.canvas?.width || 1920);
    const warnings = new Set();
    const page = currentPage();
    if (scale > 0 && page) for (const object of orderedSlideObjects(page)) {
      if (object.kind !== "text" || object.hidden) continue;
      const editor = slideTextInputForObject(object.id);
      if (!editor?.textContent.trim()) continue;
      const box = editor.parentElement;
      if (editor.scrollHeight > box.clientHeight + 1 || editor.scrollWidth > box.clientWidth + 1 ||
          box.scrollHeight > box.clientHeight + 1) warnings.add("Text may overflow");
      const style = getComputedStyle(editor);
      if (parseFloat(style.fontSize) / scale < 32) warnings.add("Text below 32 px");
      const bg = object.background?.type === "color"
        ? object.background
        : (object.style?.backgroundColor ? { type: "color", color: object.style.backgroundColor } : page.background);
      if (bg?.type === "image" || bg?.type === "video") warnings.add("Check contrast over media");
      else if (lowSlideContrast(style.color, bg?.color || currentDeck?.theme?.backgroundColor || "#000")) {
        warnings.add("Low text contrast");
      }
    }
    notice.textContent = [...warnings].join(" · ");
    notice.hidden = !warnings.size;
  });
}

function lowSlideContrast(text, background) {
  const parseRgba = value => {
    if (typeof value !== "string") return null;
    const raw = value.trim();
    const rgbMatch = raw.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
    if (rgbMatch) {
      return [
        Math.min(255, Math.max(0, Number(rgbMatch[1]))),
        Math.min(255, Math.max(0, Number(rgbMatch[2]))),
        Math.min(255, Math.max(0, Number(rgbMatch[3]))),
        rgbMatch[4] !== undefined ? Math.min(1, Math.max(0, Number(rgbMatch[4]))) : 1,
      ];
    }
    if (/^#[0-9a-f]{3,4}$/i.test(raw)) {
      const hex = raw.slice(1).split("").map(c => c + c).join("");
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      ];
    }
    if (/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(raw)) {
      const hex = raw.slice(1);
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      ];
    }
    return null;
  };
  const luminance = ([r, g, b]) => {
    const channel = c => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const fg = parseRgba(text);
  const bg = parseRgba(background);
  if (!fg || !bg) return false;
  const effectiveFg = fg[3] < 1
    ? [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3]))
    : fg;
  const a = luminance(effectiveFg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 4.5;
}

function fitSlideTextEditorElement(el, object, scale) {
  scheduleSlideReadabilityCheck();
  const editor = el?.querySelector(".slides-canvas-text-input");
  if (!el || !editor || object?.kind !== "text") return;
  const style = object.style && typeof object.style === "object" ? object.style : {};
  const deckFontSize = Number(currentDeck?.theme?.fontSize);
  const baseSize = Number.isFinite(Number(style.fontSize))
    ? Number(style.fontSize)
    : Number.isFinite(deckFontSize)
      ? deckFontSize
      : DEFAULT_DECK_THEME.fontSize;
  const minSize = Number.isFinite(Number(style.minFontSize))
    ? Number(style.minFontSize)
    : Number(currentDeck?.theme?.minFontSize) || DEFAULT_DECK_THEME.minFontSize;
  const audienceBaseSize = normalizeScriptureFontSize(baseSize, DEFAULT_DECK_THEME.fontSize);
  const audienceMinSize = normalizeScriptureMinFontSize(minSize, audienceBaseSize);
  fitTextElementToBox(editor.parentElement, editor, {
    baseSize: Math.max(8, audienceBaseSize * scale),
    minSize: Math.max(6, audienceMinSize * scale),
    mode: object.autofit || currentDeck?.theme?.autosizeMode || "fit",
  });
}

function applySlideTextObjectFormatting(style, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideTextObjectById(page, objectId);
  if (!obj || obj.locked || !style || typeof style !== "object") return;
  const selected = selectedSlideTextRange(obj.id);
  if (!selected) {
    updateSlideTextObjectStyle(style, obj.id);
    return;
  }
  recordSlideUndoForMutation("Style selected text");
  const styledSection = applySongStyleToSectionRange(
    { blocks: obj.blocks || [] },
    selected.start,
    selected.end,
    style,
  );
  obj.blocks = styledSection.blocks;
  activeSlideTextObjectId = obj.id;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  void syncActiveDeckPresentation().catch(console.error);
}

function normalizeSlideTextObjectFrame(frame = DEFAULT_TEXT_FRAME) {
  const x = clampSlideFrame(frame.x, DEFAULT_TEXT_FRAME.x);
  const y = clampSlideFrame(frame.y, DEFAULT_TEXT_FRAME.y);
  const width = Math.max(0.01, Math.min(1 - x, Number(frame.width) || DEFAULT_TEXT_FRAME.width));
  const height = Math.max(0.01, Math.min(1 - y, Number(frame.height) || DEFAULT_TEXT_FRAME.height));
  return { x, y, width, height };
}

function applySlideTextObjectBackground(el, object) {
  const bgEl = el.querySelector(".slides-canvas-text-object-bg");
  if (!bgEl) return;
  bgEl.innerHTML = "";
  bgEl.style.backgroundColor = "";
  bgEl.style.backgroundImage = "";
  const bg = object?.background && typeof object.background === "object" ? object.background : null;
  if (!bg) return;
  if (bg.type === "color") {
    bgEl.style.backgroundColor = bg.color || "transparent";
    return;
  }
  if (bg.path) {
    if (bg.type === "video") {
      const videoEl = document.createElement("video");
      videoEl.src = pathToUrlSafe(bg.path);
      videoEl.autoplay = true;
      videoEl.loop = true;
      videoEl.muted = true;
      videoEl.playsInline = true;
      bgEl.appendChild(videoEl);
      void videoEl.play().catch(() => {});
    } else {
      bgEl.style.backgroundImage = appCssUrl(pathToUrlSafe(bg.path));
    }
  }
}

function renderSlideSnapGuides(guides = []) {
  const host = document.getElementById("slidesCanvasGuides");
  if (!host) return;
  host.innerHTML = "";
  for (const guide of guides) {
    const line = document.createElement("div");
    line.className = `slides-canvas-guide slides-canvas-guide--${guide.axis} slides-canvas-guide--${guide.kind || "object"}`;
    if (guide.axis === "x") {
      line.style.left = `${guide.position * 100}%`;
    } else {
      line.style.top = `${guide.position * 100}%`;
    }
    host.appendChild(line);
  }
}

function clearSlideSnapGuides() {
  const host = document.getElementById("slidesCanvasGuides");
  if (host) host.innerHTML = "";
}

function applySlideObjectElementBoxStyle(el, object) {
  const frame = normalizeSlideTextObjectFrame(object.frame);
  object.frame = frame;
  el.style.left = `${frame.x * 100}%`;
  el.style.top = `${frame.y * 100}%`;
  el.style.width = `${frame.width * 100}%`;
  el.style.height = `${frame.height * 100}%`;
  el.style.zIndex = String(Number.isFinite(object.zIndex) ? object.zIndex : 1);
  el.style.setProperty("--slide-object-opacity", String(clampSlideOpacity(object.opacity, 1)));
  const rotation = Number(object.rotation);
  el.style.transform = Number.isFinite(rotation) && rotation !== 0 ? `rotate(${rotation}deg)` : "";
  el.classList.toggle("is-locked", object.locked === true);
}

function applySlideTextObjectElementStyle(el, editor, object, scale) {
  applySlideObjectElementBoxStyle(el, object);
  const style = object.style && typeof object.style === "object" ? object.style : {};
  const objectFontSize = Number(style.fontSize);
  const deckFontSize = Number(currentDeck?.theme?.fontSize);
  const fontSize = Number.isFinite(objectFontSize)
    ? objectFontSize
    : Number.isFinite(deckFontSize)
      ? deckFontSize
      : DEFAULT_DECK_THEME.fontSize;
  const audienceFontSize = normalizeScriptureFontSize(fontSize, DEFAULT_DECK_THEME.fontSize);
  const alignValue = ["left", "center", "right", "justify"].includes(style.align) ? style.align : "center";
  const clip = el.querySelector(".slides-canvas-object__clip");
  const viewport = el.querySelector(".slides-canvas-text-viewport");
  const borderRadius = Number(style.borderRadius);
  const borderWidth = Number(style.borderWidth);
  const padding = Number(style.padding);
  if (clip) {
    clip.style.borderRadius = Number.isFinite(borderRadius) && borderRadius > 0 ? `${borderRadius * scale}px` : "";
    clip.style.border = Number.isFinite(borderWidth) && borderWidth > 0 && style.borderColor
      ? `${borderWidth * scale}px solid ${style.borderColor}`
      : "";
  }
  if (viewport) {
    viewport.style.padding = Number.isFinite(padding) && padding > 0 ? `${padding * scale}px` : "";
    viewport.style.justifyContent =
      style.verticalAlign === "top"
        ? "flex-start"
        : style.verticalAlign === "bottom"
          ? "flex-end"
          : "center";
    viewport.style.alignItems =
      alignValue === "left" ? "flex-start" : alignValue === "right" ? "flex-end" : "stretch";
  }
  editor.style.fontFamily =
    style.fontFamily || currentDeck?.theme?.fontFamily || DEFAULT_DECK_THEME.fontFamily;
  editor.style.fontSize = `${Math.max(8, audienceFontSize * scale)}px`;
  editor.style.color = style.color || currentDeck?.theme?.textColor || "#fff";
  editor.style.fontWeight = String(style.fontWeight || currentDeck?.theme?.fontWeight || 700);
  editor.style.fontStyle = style.fontStyle || currentDeck?.theme?.fontStyle || "normal";
  editor.style.textDecoration = style.textDecoration || "";
  editor.style.lineHeight = String(style.lineHeight || currentDeck?.theme?.lineHeight || SCRIPTURE_LINE_HEIGHT);
  const letterSpacing = Number(style.letterSpacing);
  editor.style.letterSpacing = Number.isFinite(letterSpacing) && letterSpacing !== 0 ? `${letterSpacing}em` : "";
  editor.style.textTransform = ["uppercase", "lowercase", "capitalize"].includes(style.textTransform)
    ? style.textTransform
    : "";
  editor.style.textShadow = style.textShadow === false
    ? "none"
    : `0 ${2 * scale}px ${14 * scale}px rgba(0, 0, 0, 0.72)`;
  editor.style.textAlign = alignValue;
  applySlideTextObjectBackground(el, object);
}

function pointerIsNearObjectBorder(event, el, borderPx = 8) {
  const rect = el.getBoundingClientRect();
  return (
    event.clientX - rect.left <= borderPx ||
    rect.right - event.clientX <= borderPx ||
    event.clientY - rect.top <= borderPx ||
    rect.bottom - event.clientY <= borderPx
  );
}

function attachSlideObjectDragResizeRotate(el, object) {
  el.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest?.(".slides-canvas-text-handle, .slides-canvas-rotate-handle")) return;
    const isEditingThis = editingSlideTextObjectId === object.id;
    if (isEditingThis && !pointerIsNearObjectBorder(event, el, 8)) return;
    const canvas = document.getElementById("slidesCanvas");
    if (!canvas) return;
    if (event.shiftKey) {
      selectSlideObject(object.id, { additive: true });
      event.stopPropagation();
      return;
    }
    if (!selectedSlideObjectIds.has(object.id)) {
      selectSlideObject(object.id);
    } else if (activeSlideTextObjectId !== object.id) {
      activeSlideTextObjectId = object.id;
      syncSlideObjectDomClasses();
      syncSlideToolbarState();
      renderSlideInspector();
    }
    if (object.locked === true) return;
    const page = currentPage();
    const movingObjects = selectedSlideObjects(page).filter((obj) => obj && obj.locked !== true);
    if (!movingObjects.length) return;
    const movingIds = new Set(movingObjects.map((obj) => obj.id));
    const otherFrames = orderedSlideObjects(page)
      .filter((obj) => obj && obj.hidden !== true && !movingIds.has(obj.id))
      .map((obj) => normalizeSlideTextObjectFrame(obj.frame));
    const startFrames = new Map(
      movingObjects.map((obj) => [obj.id, normalizeSlideTextObjectFrame(obj.frame)]),
    );
    const primaryStart = startFrames.get(object.id) || normalizeSlideTextObjectFrame(object.frame);
    const canvasRect = canvas.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const w = Math.max(1, canvasRect.width);
    const h = Math.max(1, canvasRect.height);
    const dragThreshold = 4;
    let dragging = false;
    try {
      el.setPointerCapture(event.pointerId);
    } catch {}
    const move = (e) => {
      const pixelDx = e.clientX - startX;
      const pixelDy = e.clientY - startY;
      if (!dragging) {
        if (Math.hypot(pixelDx, pixelDy) < dragThreshold) return;
        dragging = true;
        beginSlideUndoTransaction(movingObjects.length > 1 ? "Move objects" : "Move object");
        el.classList.add("slides-canvas-drag-overlay");
      }
      e.preventDefault();
      let dx = pixelDx / w;
      let dy = pixelDy / h;
      const proposedPrimary = {
        ...primaryStart,
        x: Math.max(0, Math.min(1 - primaryStart.width, primaryStart.x + dx)),
        y: Math.max(0, Math.min(1 - primaryStart.height, primaryStart.y + dy)),
      };
      if (!e.altKey) {
        const snapped = computeSnapGuides({
          movingFrame: proposedPrimary,
          otherFrames,
          canvasWidth: w,
          canvasHeight: h,
          safeMargins: currentDeck?.canvas?.safeMargins || undefined,
          thresholdPx: 6,
        });
        dx = snapped.frame.x - primaryStart.x;
        dy = snapped.frame.y - primaryStart.y;
        renderSlideSnapGuides(snapped.guides);
      } else {
        clearSlideSnapGuides();
      }
      for (const moving of movingObjects) {
        const base = startFrames.get(moving.id);
        if (!base) continue;
        moving.frame = clampFrame({
          ...base,
          x: base.x + dx,
          y: base.y + dy,
        }, 0.01);
        const targetEl = slideTextObjectElementById(moving.id);
        if (targetEl) {
          targetEl.style.left = `${moving.frame.x * 100}%`;
          targetEl.style.top = `${moving.frame.y * 100}%`;
        }
      }
      setDeckDirty(true);
      syncSlideGeometryInputs();
    };
    const up = (e) => {
      clearSlideSnapGuides();
      if (dragging) {
        e.preventDefault();
        e.stopPropagation();
        void syncActiveDeckPresentation().catch(console.error);
      }
      commitSlideUndoTransaction();
      try {
        el.releasePointerCapture(event.pointerId);
      } catch {}
      el.classList.remove("slides-canvas-drag-overlay");
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      updateSlideStatusBar();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  }, true);

  for (const handle of el.querySelectorAll(".slides-canvas-text-handle")) {
    handle.addEventListener("pointerdown", (event) => {
      if (object.locked === true) return;
      event.preventDefault();
      event.stopPropagation();
      const canvas = document.getElementById("slidesCanvas");
      if (!canvas) return;
      selectSlideObject(object.id);
      const which = handle.dataset.handle || "se";
      const canvasRect = canvas.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const startFrame = normalizeSlideTextObjectFrame(object.frame);
      const w = Math.max(1, canvasRect.width);
      const h = Math.max(1, canvasRect.height);
      const scale = w / (currentDeck?.canvas?.width || 1920);
      beginSlideUndoTransaction("Resize object");
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {}
      const move = (e) => {
        const dx = (e.clientX - startX) / w;
        const dy = (e.clientY - startY) / h;
        const nextFrame = computeResizeFrame({
          startFrame,
          handle: which,
          dx,
          dy,
          preserveAspect: e.shiftKey || object.kind === "image" && e.shiftKey,
          minSize: 0.04,
        });
        object.frame = nextFrame;
        el.style.left = `${nextFrame.x * 100}%`;
        el.style.top = `${nextFrame.y * 100}%`;
        el.style.width = `${nextFrame.width * 100}%`;
        el.style.height = `${nextFrame.height * 100}%`;
        if (object.kind === "text") {
          fitSlideTextEditorElement(el, object, scale);
        }
        setDeckDirty(true);
        syncSlideGeometryInputs();
      };
      const up = () => {
        commitSlideUndoTransaction();
        try {
          handle.releasePointerCapture(event.pointerId);
        } catch {}
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", up);
        updateSlideStatusBar();
        void syncActiveDeckPresentation().catch(console.error);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", up);
    });
  }

  const rotateHandle = el.querySelector(".slides-canvas-rotate-handle");
  if (rotateHandle) {
    rotateHandle.addEventListener("pointerdown", (event) => {
      if (object.locked === true) return;
      event.preventDefault();
      event.stopPropagation();
      selectSlideObject(object.id);
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      beginSlideUndoTransaction("Rotate object");
      try {
        rotateHandle.setPointerCapture(event.pointerId);
      } catch {}
      const move = (e) => {
        const angleRad = Math.atan2(e.clientY - cy, e.clientX - cx);
        let deg = (angleRad * 180) / Math.PI + 90;
        if (e.shiftKey) {
          deg = Math.round(deg / 15) * 15;
        } else {
          deg = Math.round(deg);
        }
        if (deg > 180) deg -= 360;
        if (deg < -180) deg += 360;
        if (deg === 0) delete object.rotation;
        else object.rotation = deg;
        el.style.transform = deg !== 0 ? `rotate(${deg}deg)` : "";
        setDeckDirty(true);
        syncSlideGeometryInputs();
      };
      const up = () => {
        commitSlideUndoTransaction();
        try {
          rotateHandle.releasePointerCapture(event.pointerId);
        } catch {}
        rotateHandle.removeEventListener("pointermove", move);
        rotateHandle.removeEventListener("pointerup", up);
        rotateHandle.removeEventListener("pointercancel", up);
        void syncActiveDeckPresentation().catch(console.error);
      };
      rotateHandle.addEventListener("pointermove", move);
      rotateHandle.addEventListener("pointerup", up);
      rotateHandle.addEventListener("pointercancel", up);
    });
  }
}

function bindSlideTextObjectElement(el, editor, object) {
  editor.dataset.suppress = "1";
  renderSlideTextInputFromBlocks(editor, object.blocks);
  delete editor.dataset.suppress;

  el.addEventListener("dblclick", (event) => {
    if (object.locked === true) return;
    event.preventDefault();
    event.stopPropagation();
    enterSlideTextEdit(object.id);
  });

  editor.addEventListener("input", () => {
    // Text input and pointer operations write directly to the model. Rebuilding
    // or saving must never infer content or unrotated frames from the preview.
    if (editor.dataset.suppress === "1" || !editor.isConnected || object.locked) return;
    beginSlideUndoTransaction("Edit text");
    object.blocks = slideTextBlocksFromInput(editor, object.blocks);
    setDeckDirty(true);
    const canvas = document.getElementById("slidesCanvas");
    const scale = canvas ? canvas.getBoundingClientRect().width / (currentDeck?.canvas?.width || 1920) : 1;
    fitSlideTextEditorElement(el, object, scale);
    renderDeckPageStrip();
    void syncActiveDeckPresentation().catch(console.error);
  });
  editor.addEventListener("blur", () => {
    if (editingSlideTextObjectId === object.id) {
      commitSlideUndoTransaction();
    }
  });
  editor.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text/plain") || "";
    if (!text) return;
    event.preventDefault();
    document.execCommand("insertText", false, text);
  });
  editor.addEventListener("keyup", () => {
    captureSlideTextSelection(object.id);
    syncSlideToolbarState();
  });
  editor.addEventListener("mouseup", () => {
    captureSlideTextSelection(object.id);
    syncSlideToolbarState();
  });

  attachSlideObjectDragResizeRotate(el, object);
}

function bindSlideObjectBoxInteractions(el, object) {
  attachSlideObjectDragResizeRotate(el, object);
}

function slideObjectHandles() {
  const handles = ["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((handleName) => {
    const handle = document.createElement("div");
    handle.className = "slides-canvas-text-handle";
    handle.dataset.handle = handleName;
    handle.setAttribute("aria-hidden", "true");
    return handle;
  });
  const stem = document.createElement("div");
  stem.className = "slides-canvas-rotate-stem";
  stem.setAttribute("aria-hidden", "true");
  const rotate = document.createElement("div");
  rotate.className = "slides-canvas-rotate-handle";
  rotate.title = "Drag to rotate (Shift snaps 15°)";
  rotate.setAttribute("aria-hidden", "true");
  return [...handles, stem, rotate];
}

function createSlideTextObjectElement(object, scale) {
  const el = document.createElement("div");
  el.className = "slides-canvas-text-object slides-canvas-object slides-canvas-object--text";
  el.tabIndex = -1;
  el.dataset.objectId = object.id;
  if (selectedSlideObjectIds.has(object.id)) el.classList.add("is-selected");
  if (object.id === activeSlideTextObjectId) el.classList.add("is-active");
  if (object.id === editingSlideTextObjectId) el.classList.add("is-editing");

  const clip = document.createElement("div");
  clip.className = "slides-canvas-object__clip";

  const bgEl = document.createElement("div");
  bgEl.className = "slides-canvas-text-object-bg";
  const viewport = document.createElement("div");
  viewport.className = "slides-canvas-text-viewport";
  const textarea = document.createElement("div");
  textarea.className = "slides-canvas-text-input";
  textarea.contentEditable = object.id === editingSlideTextObjectId ? "true" : "false";
  textarea.dataset.placeholder = "Type slide text...";
  textarea.setAttribute("role", "textbox");
  textarea.setAttribute("aria-multiline", "true");
  textarea.setAttribute("aria-label", object.name || "Slide text");
  viewport.appendChild(textarea);
  clip.append(bgEl, viewport);
  el.append(clip, ...slideObjectHandles());
  applySlideTextObjectElementStyle(el, textarea, object, scale);
  bindSlideTextObjectElement(el, textarea, object);
  return el;
}

function createSlideImageObjectElement(object, scale = 1) {
  const el = document.createElement("div");
  el.className = "slides-canvas-text-object slides-canvas-object slides-canvas-object--image";
  el.tabIndex = -1;
  el.dataset.objectId = object.id;
  if (selectedSlideObjectIds.has(object.id)) el.classList.add("is-selected");
  if (object.id === activeSlideTextObjectId) el.classList.add("is-active");

  const clip = document.createElement("div");
  clip.className = "slides-canvas-object__clip";
  const image = object.image && typeof object.image === "object" ? object.image : {};
  const radius = Number(image.radius);
  if (Number.isFinite(radius) && radius > 0) {
    clip.style.borderRadius = `${radius * scale}px`;
  }
  const img = document.createElement("img");
  img.className = "slides-canvas-object__image";
  if (image.path) img.src = pathToUrlSafe(image.path);
  img.alt = "";
  img.draggable = false;
  const fit = image.fit === "cover" || image.fit === "fill" ? image.fit : "contain";
  img.style.objectFit = fit === "fill" ? "fill" : fit;
  clip.appendChild(img);
  el.append(clip, ...slideObjectHandles());
  applySlideObjectElementBoxStyle(el, object);
  bindSlideObjectBoxInteractions(el, object);
  return el;
}

function createSlideShapeObjectElement(object, scale = 1) {
  const el = document.createElement("div");
  el.className = "slides-canvas-text-object slides-canvas-object slides-canvas-object--shape";
  el.tabIndex = -1;
  el.dataset.objectId = object.id;
  if (selectedSlideObjectIds.has(object.id)) el.classList.add("is-selected");
  if (object.id === activeSlideTextObjectId) el.classList.add("is-active");

  const shape = object.shape && typeof object.shape === "object" ? object.shape : {};
  const shapeEl = document.createElement("div");
  shapeEl.className = "slides-canvas-object__shape";
  shapeEl.style.opacity = `var(--slide-object-opacity, 1)`;
  if (shape.type === "ellipse") {
    shapeEl.style.borderRadius = "999px";
  } else if (shape.type === "line") {
    shapeEl.classList.add("slides-canvas-object__shape--line");
  } else if (Number.isFinite(shape.radius) && shape.radius > 0) {
    shapeEl.style.borderRadius = `${shape.radius * scale}px`;
  }
  shapeEl.style.backgroundColor = shape.type === "line" ? "transparent" : (shape.fill || "#ffffff");
  if (shape.stroke || Number.isFinite(shape.strokeWidth)) {
    const strokeWidth = Number.isFinite(shape.strokeWidth) ? shape.strokeWidth : 1;
    shapeEl.style.border = `${strokeWidth * scale}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
  }
  if (shape.type === "line") {
    const strokeWidth = Number.isFinite(shape.strokeWidth) && shape.strokeWidth > 0 ? shape.strokeWidth : 4;
    shapeEl.style.border = "none";
    shapeEl.style.borderTop = `${strokeWidth * scale}px solid ${shape.stroke || shape.fill || "#ffffff"}`;
  }
  el.append(shapeEl, ...slideObjectHandles());
  applySlideObjectElementBoxStyle(el, object);
  bindSlideObjectBoxInteractions(el, object);
  return el;
}

function createSlideObjectElement(object, scale) {
  if (object?.kind === "image") return createSlideImageObjectElement(object, scale);
  if (object?.kind === "shape") return createSlideShapeObjectElement(object, scale);
  return createSlideTextObjectElement(object, scale);
}

function layoutSlideCanvasFrame() {
  const frame = document.getElementById("slidesCanvasFrame");
  const wrap = document.querySelector(".slides-workspace__canvas-wrap");
  if (!frame || !wrap) return;
  const deckWidth = Number(currentDeck?.canvas?.width) || DEFAULT_CANVAS.width;
  const deckHeight = Number(currentDeck?.canvas?.height) || DEFAULT_CANVAS.height;
  const { width: cw, height: ch } = getElementContentSize(wrap);
  if (!cw || !ch) return;
  const scale = Math.min(cw / deckWidth, ch / deckHeight);
  if (!Number.isFinite(scale) || scale <= 0) return;
  frame.style.width = `${deckWidth * scale}px`;
  frame.style.height = `${deckHeight * scale}px`;
}

function renderSlideCanvas() {
  scheduleSlideReadabilityCheck();
  const canvas = document.getElementById("slidesCanvas");
  const bgEl = document.getElementById("slidesCanvasBackground");
  const textLayer = document.getElementById("slidesTextLayer");
  if (!canvas || !textLayer || !bgEl) return;

  // Fit the slide frame to both dimensions of the available space (same
  // "contain" technique the PPTX preview uses) so tall/short windows never
  // clip the slide vertically the way a pure CSS aspect-ratio box would.
  layoutSlideCanvasFrame();

  const page = currentPage();
  const hasPage = Boolean(page);
  textLayer.style.display = hasPage ? "" : "none";
  bgEl.style.display = hasPage ? "" : "none";

  if (!hasPage) {
    textLayer.innerHTML = "";
    bgEl.style.backgroundColor = "#000";
    bgEl.style.backgroundImage = "";
    return;
  }

  // Background (supports color, image, and muted looping video)
  const bg = page.background || {};
  const existingVideo = bgEl.querySelector("video.slides-canvas-bg-video");
  if (bg.type === "video" && bg.path) {
    bgEl.style.backgroundColor = "#000";
    bgEl.style.backgroundImage = "";
    const src = pathToUrlSafe(bg.path);
    if (!existingVideo || existingVideo.getAttribute("src") !== src) {
      if (existingVideo) {
        existingVideo.pause();
        existingVideo.removeAttribute("src");
        existingVideo.load();
        existingVideo.remove();
      }
      const videoEl = document.createElement("video");
      videoEl.className = "slides-canvas-bg-video";
      videoEl.src = src;
      videoEl.autoplay = true;
      videoEl.loop = true;
      videoEl.muted = true;
      videoEl.defaultMuted = true;
      videoEl.playsInline = true;
      Object.assign(videoEl.style, {
        position: "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        objectFit: "cover",
        pointerEvents: "none",
      });
      bgEl.appendChild(videoEl);
      void videoEl.play().catch(() => {});
    }
  } else {
    if (existingVideo) {
      existingVideo.pause();
      existingVideo.removeAttribute("src");
      existingVideo.load();
      existingVideo.remove();
    }
    if (bg.type === "image" && bg.path) {
      bgEl.style.backgroundColor = "#000";
      bgEl.style.backgroundImage = appCssUrl(pathToUrlSafe(bg.path));
    } else {
      bgEl.style.backgroundColor = bg.color || currentDeck.theme?.backgroundColor || "#000";
      bgEl.style.backgroundImage = "";
    }
  }

  const objects = orderedSlideObjects(page);
  for (const id of Array.from(selectedSlideObjectIds)) {
    if (!slideObjectById(page, id)) selectedSlideObjectIds.delete(id);
  }
  if (!slideObjectById(page, activeSlideTextObjectId)) {
    activeSlideTextObjectId = Array.from(selectedSlideObjectIds).at(-1) || null;
  }
  if (editingSlideTextObjectId && !slideTextObjectById(page, editingSlideTextObjectId)) {
    editingSlideTextObjectId = null;
  }
  const visibleObjects = objects.filter((obj) => obj && obj.hidden !== true);
  const canvasRect = canvas.getBoundingClientRect();
  const scale = canvasRect.width / (currentDeck.canvas?.width || 1920);
  // A resize can rebuild the canvas while typing. Only restore focus when
  // the canvas owned it, so inspector controls keep their own selection.
  const editor = editingSlideTextObjectId && slideTextInputForObject(editingSlideTextObjectId);
  const restoreFocus = editor && document.activeElement === editor;
  const cursor = restoreFocus ? saveSongEditorCursorPosition(editor) : null;
  textLayer.innerHTML = "";
  for (const object of visibleObjects) {
    const objectEl = createSlideObjectElement(object, scale);
    textLayer.appendChild(objectEl);
    if (object?.kind === "text") {
      fitSlideTextEditorElement(objectEl, object, scale);
    }
  }
  if (restoreFocus) {
    const replacement = slideTextInputForObject(editingSlideTextObjectId);
    if (replacement) {
      replacement.focus({ preventScroll: true });
      restoreSongEditorCursorPosition(replacement, cursor);
    }
  }
  clearSlideSnapGuides();
  syncSlideToolbarState();
  renderSlideLayersList();
  syncSlideGeometryInputs();
  updateSlideStatusBar();
  // The audience waits for its requested fonts before final fitting. Mirror
  // that behavior here; otherwise the editor can fit using a fallback font
  // and keep those metrics after the real family finishes loading.
  const fontRequests = [];
  for (const object of objects) {
    if (object?.kind !== "text") continue;
    const style = object.style || {};
    const family = style.fontFamily || currentDeck?.theme?.fontFamily || DEFAULT_DECK_THEME.fontFamily;
    const size = normalizeScriptureFontSize(style.fontSize || currentDeck?.theme?.fontSize, DEFAULT_DECK_THEME.fontSize);
    const weight = style.fontWeight || currentDeck?.theme?.fontWeight || 700;
    const fontStyle = style.fontStyle || currentDeck?.theme?.fontStyle || "normal";
    fontRequests.push(document.fonts?.load?.(`${fontStyle} ${weight} ${size}px ${songFontFamilyCSS(family)}`, slideTextObjectText(object) || "EMS"));
  }
  const renderedDeck = currentDeck;
  const renderedPageId = page.id;
  void Promise.all(fontRequests.filter(Boolean)).then(() => {
    if (currentDeck !== renderedDeck || currentDeckPageId !== renderedPageId) return;
    for (const object of objects) {
      if (object?.kind !== "text") continue;
      const objectEl = slideTextObjectElementById(object.id);
      if (objectEl) fitSlideTextEditorElement(objectEl, object, scale);
    }
  }).catch(() => {});
}

/* ── Text object styling / context menu ───────────────────── */

function populateTemplateGrid(host, { closePopoverId = "" } = {}) {
  if (!host) return;
  host.innerHTML = "";
  for (const template of SLIDE_LAYOUT_TEMPLATES) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "slides-template-card";
    button.disabled = !currentDeck || !currentPage();
    button.dataset.templateId = template.id;
    button.setAttribute("role", "option");
    button.setAttribute("aria-label", template.label);

    const preview = document.createElement("span");
    preview.className = "slides-template-card__preview";
    for (const object of template.objects) {
      const box = document.createElement("span");
      box.className = "slides-template-card__box";
      box.style.left = `${object.frame.x * 100}%`;
      box.style.top = `${object.frame.y * 100}%`;
      box.style.width = `${object.frame.width * 100}%`;
      box.style.height = `${object.frame.height * 100}%`;
      preview.appendChild(box);
    }

    const label = document.createElement("span");
    label.className = "slides-template-card__label";
    label.textContent = template.label;
    button.append(preview, label);
    button.addEventListener("click", () => {
      applySlideTemplate(template.id);
      if (closePopoverId) {
        const pop = document.getElementById(closePopoverId);
        try { pop?.hidePopover?.(); } catch {}
      }
    });
    host.appendChild(button);
  }
}

function renderSlideTemplatePicker() {
  populateTemplateGrid(document.getElementById("slidesTemplateList"));
  populateTemplateGrid(document.getElementById("slidesQuickLayoutGrid"), { closePopoverId: "slidesLayoutPopover" });
}

function slideTemplateBlocksForSlot(textObjects, slotIndex, slotCount) {
  if (!textObjects.length) return textToSegmentsBlocks("");
  if (slotCount === 1) {
    const text = textObjects
      .map((object) => slideTextObjectText(object).trim())
      .filter(Boolean)
      .join("\n\n");
    return text ? textToSegmentsBlocks(text) : blocksClone(textObjects[0]?.blocks, "");
  }
  return blocksClone(textObjects[slotIndex]?.blocks, "");
}

function createSlideTemplateTextObject(spec, slotIndex, slotCount, textObjects, baseZIndex) {
  const fontScale = Number.isFinite(spec.fontScale) ? spec.fontScale : 1;
  const deckFontSize = Number(currentDeck?.theme?.fontSize) || DEFAULT_DECK_THEME.fontSize;
  const obj = createTextObject({
    text: "",
    frame: spec.frame,
    style: {
      fontFamily: currentDeck?.theme?.fontFamily || DEFAULT_DECK_THEME.fontFamily,
      fontSize: Math.max(24, Math.round(deckFontSize * fontScale)),
      color: currentDeck?.theme?.textColor || DEFAULT_DECK_THEME.textColor,
      align: spec.align || "center",
      verticalAlign: spec.verticalAlign || "center",
    },
    zIndex: baseZIndex + slotIndex + 1,
  });
  obj.blocks = slideTemplateBlocksForSlot(textObjects, slotIndex, slotCount);
  return obj;
}

function applySlideTemplate(templateId) {
  const page = currentPage();
  const template = SLIDE_LAYOUT_TEMPLATES.find((candidate) => candidate.id === templateId);
  if (!page || !template) return;
  recordSlideUndoCheckpoint("Apply template");
  if (!Array.isArray(page.objects)) page.objects = [];
  const existingObjects = orderedSlideObjects(page);
  const editableText = (object) => object?.kind === "text" && !object.hidden && !object.locked;
  const textObjects = existingObjects.filter(editableText);
  const preservedObjects = existingObjects.filter((object) => !editableText(object));
  const baseZIndex = preservedObjects.reduce(
    (max, object) => Math.max(max, Number.isFinite(object?.zIndex) ? object.zIndex : 0),
    0,
  );
  const textSlots = template.objects || [];
  const newTextObjects = textSlots.map((spec, index) =>
    createSlideTemplateTextObject(spec, index, textSlots.length, textObjects, baseZIndex),
  );
  page.objects = [...preservedObjects, ...newTextObjects];
  activeSlideTextObjectId = newTextObjects[0]?.id || preservedObjects.find((object) => !object.hidden)?.id || null;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideTemplatePicker();
  if (activeSlideTextObjectId) {
    selectSlideObject(activeSlideTextObjectId, { focus: newTextObjects[0]?.id === activeSlideTextObjectId });
  }
}

function nextSlideTextObjectFrame(page) {
  const count = slideTextObjectsForPage(page).length;
  const offset = Math.min(0.24, count * 0.04);
  return {
    x: Math.min(0.72, DEFAULT_TEXT_FRAME.x + offset),
    y: Math.min(0.72, DEFAULT_TEXT_FRAME.y + offset),
    width: DEFAULT_TEXT_FRAME.width,
    height: DEFAULT_TEXT_FRAME.height,
  };
}

function nextSlideObjectFrame(page, kind = "shape", { clientX = null, clientY = null } = {}) {
  const count = slideObjectsForPage(page).length;
  const offset = Math.min(0.2, count * 0.035);
  const base =
    kind === "line"
      ? { x: 0.18, y: 0.48, width: 0.64, height: 0.06 }
      : kind === "image"
        ? { x: 0.16, y: 0.16, width: 0.68, height: 0.68 }
        : { x: 0.22, y: 0.22, width: 0.56, height: 0.42 };
  const frame = {
    ...base,
    x: Math.min(Math.max(0, 1 - base.width), base.x + offset),
    y: Math.min(Math.max(0, 1 - base.height), base.y + offset),
  };
  return slideObjectFrameAtCanvasPoint(frame, { clientX, clientY });
}

function addSlideTextBox({ clientX = null, clientY = null } = {}) {
  const page = currentPage();
  if (!page) return null;
  recordSlideUndoCheckpoint("Add text box");
  if (!Array.isArray(page.objects)) page.objects = [];
  let clickPoint = null;
  const canvas = document.getElementById("slidesCanvas");
  if (canvas && Number.isFinite(clientX) && Number.isFinite(clientY)) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      clickPoint = {
        x: (clientX - rect.left) / rect.width,
        y: (clientY - rect.top) / rect.height,
      };
    }
  }
  const frame = smartNextTextBoxFrame(page.objects, { clickPoint });
  const obj = createTextObject({
    text: "",
    frame,
    style: {
      fontFamily: currentDeck?.theme?.fontFamily || DEFAULT_DECK_THEME.fontFamily,
      fontSize: Number(currentDeck?.theme?.fontSize) || DEFAULT_DECK_THEME.fontSize,
      color: currentDeck?.theme?.textColor || DEFAULT_DECK_THEME.textColor,
      align: currentDeck?.theme?.align || "center",
      verticalAlign: currentDeck?.theme?.verticalAlign || "center",
    },
    zIndex: maxSlideObjectZIndex(page) + 1,
  });
  page.objects.push(obj);
  activeSlideTextObjectId = obj.id;
  selectedSlideObjectIds = new Set([obj.id]);
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideInspector();
  enterSlideTextEdit(obj.id);
  announceSlideStatus("Added text box");
  return obj;
}

function chooseSlideObjectImage({
  targetId = null, clientX = null, clientY = null, fromLibrary = false, background = false,
} = {}) {
  const page = currentPage();
  if (!page) return;
  const deck = currentDeck;
  const target = targetId ? slideObjectById(page, targetId) : null;
  if (targetId && (!target || target.locked)) return;
  const request = slideObjectMediaGate.begin(page);
  const apply = (filePath) => {
    if (!filePath || currentDeck !== deck || !slideObjectMediaGate.owns(request, currentPage())) return;
    if (target && (target.locked || slideObjectById(page, targetId) !== target)) return;
    if (background) {
      const type = /\.(mp4|webm|mov|m4v)$/i.test(filePath) ? "video" : "image";
      setSlideTextObjectBackground({ type, path: filePath }, targetId);
    } else if (target) {
      replaceSlideImageObject(targetId, filePath);
    } else {
      addSlideImageObject(filePath, { clientX, clientY });
    }
  };
  if (fromLibrary) {
    return openMediaLibraryPicker({ title: target ? "Choose Image" : "Insert Image", kinds: ["image"] })
      .then((item) => apply(item?.localPath))
      .catch((err) => showGnomeToast(`Image selection failed: ${err.message || err}`));
  }
  const input = document.getElementById(background ? "slidesTextObjectBackgroundInput" : "slidesObjectImageInput");
  if (!input) return;
  input.onchange = () => {
    const file = input.files?.[0];
    input.value = "";
    input.onchange = null;
    if (!file) return;
    const filePath = typeof getPathForFile === "function" ? getPathForFile(file) : "";
    if (!filePath) return showGnomeToast("Could not resolve file path");
    apply(filePath);
  };
  input.oncancel = () => { input.onchange = null; };
  input.click();
}

function addSlideImageObject(filePath, { clientX = null, clientY = null } = {}) {
  const page = currentPage();
  if (!page || !filePath) return null;
  recordSlideUndoCheckpoint("Add image");
  if (!Array.isArray(page.objects)) page.objects = [];
  const obj = createImageObject({
    path: filePath,
    fit: "contain",
    frame: nextSlideObjectFrame(page, "image", { clientX, clientY }),
    zIndex: maxSlideObjectZIndex(page) + 1,
  });
  page.objects.push(obj);
  activeSlideTextObjectId = obj.id;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  selectSlideObject(obj.id);
  return obj;
}

function replaceSlideImageObject(objectId, filePath) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj || obj.locked || obj.kind !== "image" || !filePath) return false;
  recordSlideUndoCheckpoint("Replace image");
  obj.image = {
    ...(obj.image && typeof obj.image === "object" ? obj.image : {}),
    path: filePath,
  };
  activeSlideTextObjectId = obj.id;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  selectSlideObject(obj.id);
  return true;
}

function addSlideShapeObject(type = "rect", { clientX = null, clientY = null } = {}) {
  const page = currentPage();
  if (!page) return null;
  const rounded = type === "rounded-rect";
  const shapeType = type === "ellipse" || type === "line" ? type : "rect";
  recordSlideUndoCheckpoint(`Add ${rounded ? "rounded rectangle" : shapeType}`);
  if (!Array.isArray(page.objects)) page.objects = [];
  const obj = createShapeObject({
    type: shapeType,
    fill: shapeType === "line" ? currentDeck?.theme?.textColor || "#ffffff" : "#3584e4",
    stroke: shapeType === "line" ? currentDeck?.theme?.textColor || "#ffffff" : null,
    strokeWidth: shapeType === "line" ? 6 : 0,
    radius: rounded ? 28 : shapeType === "rect" ? 0 : 0,
    frame: nextSlideObjectFrame(page, shapeType, { clientX, clientY }),
    zIndex: maxSlideObjectZIndex(page) + 1,
  });
  page.objects.push(obj);
  activeSlideTextObjectId = obj.id;
  selectedSlideObjectIds = new Set([obj.id]);
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  selectSlideObject(obj.id);
  announceSlideStatus(`Added ${rounded ? "rounded rectangle" : shapeType}`);
  return obj;
}

function duplicateSlideTextObject(objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideTextObjectById(page, objectId);
  if (!page || !obj) return;
  insertSlideObjectCopy(obj);
}

function insertSlideObjectCopy(sourceObject, { clientX = null, clientY = null } = {}) {
  const page = currentPage();
  if (!page || !sourceObject) return null;
  recordSlideUndoCheckpoint("Duplicate object");
  if (!Array.isArray(page.objects)) page.objects = [];
  const copy = cloneSlideObject(sourceObject);
  copy.id = newSlideObjectId();
  copy.frame = offsetSlideObjectFrame(copy.frame, { clientX, clientY });
  copy.zIndex = maxSlideObjectZIndex(page) + 1;
  copy.opacity = clampSlideOpacity(copy.opacity, 1);
  page.objects.push(copy);
  activeSlideTextObjectId = copy.id;
  selectedSlideObjectIds = new Set([copy.id]);
  editingSlideTextObjectId = null;
  slideObjectPasteCount += 1;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  selectSlideObject(copy.id, { focus: false });
  return copy;
}

function canRemoveSlideObject(page, object) {
  return Boolean(page && object);
}

function deleteSlideObject(objectId = activeSlideTextObjectId, { quiet = false } = {}) {
  const page = currentPage();
  if (!page || !Array.isArray(page.objects)) return false;
  const obj = slideObjectById(page, objectId);
  if (!obj) return false;
  if (obj.locked === true) {
    if (!quiet) showGnomeToast("Unlock object before deleting");
    return false;
  }
  if (!canRemoveSlideObject(page, obj)) return false;
  const idx = page.objects.findIndex((candidate) => candidate && candidate.id === objectId);
  if (idx < 0) return false;
  recordSlideUndoCheckpoint("Delete object");
  if (editingSlideTextObjectId === objectId) editingSlideTextObjectId = null;
  page.objects.splice(idx, 1);
  selectedSlideObjectIds.delete(objectId);
  activeSlideTextObjectId = Array.from(selectedSlideObjectIds).at(-1) || null;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideInspector();
  updateSlideStatusBar();
  if (!quiet) announceSlideStatus("Deleted object");
  return true;
}

function deleteSelectedSlideObjects() {
  const page = currentPage();
  if (!page || !Array.isArray(page.objects)) return false;
  const targets = selectedSlideObjects(page).filter((obj) => obj && obj.locked !== true);
  if (!targets.length) return false;
  recordSlideUndoCheckpoint(targets.length > 1 ? "Delete objects" : "Delete object");
  const ids = new Set(targets.map((obj) => obj.id));
  if (editingSlideTextObjectId && ids.has(editingSlideTextObjectId)) editingSlideTextObjectId = null;
  page.objects = page.objects.filter((obj) => obj && !ids.has(obj.id));
  selectedSlideObjectIds.clear();
  activeSlideTextObjectId = null;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideInspector();
  updateSlideStatusBar();
  announceSlideStatus(targets.length > 1 ? `Deleted ${targets.length} objects` : "Deleted object");
  return true;
}

function copySlideObject(objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj) return false;
  slideObjectClipboard = cloneSlideObject(obj);
  slideObjectPasteCount = 0;
  showGnomeToast("Copied slide object");
  return true;
}

function cutSlideObject(objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj) return false;
  if (!copySlideObject(objectId)) return false;
  return deleteSlideObject(objectId, { quiet: true });
}

function pasteSlideObject({ clientX = null, clientY = null } = {}) {
  if (!slideObjectClipboard) {
    showGnomeToast("No slide object copied");
    return null;
  }
  return insertSlideObjectCopy(slideObjectClipboard, { clientX, clientY });
}

function setSlideObjectOpacity(opacity, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj || obj.locked) return;
  recordSlideUndoForMutation("Set object opacity");
  obj.opacity = clampSlideOpacity(opacity, 1);
  setDeckDirty(true);
  const el = slideTextObjectElementById(obj.id);
  if (el) {
    el.style.setProperty("--slide-object-opacity", String(obj.opacity));
  } else {
    renderSlideCanvas();
  }
  renderDeckPageStrip();
}

function setSlideObjectZOrder(action, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!page || !obj) return;
  const ordered = orderedSlideObjects(page);
  const currentIndex = ordered.findIndex((candidate) => candidate?.id === obj.id);
  if (currentIndex < 0) return;
  let nextIndex = currentIndex;
  if (action === "front") nextIndex = ordered.length - 1;
  else if (action === "back") nextIndex = 0;
  else if (action === "forward") nextIndex = Math.min(ordered.length - 1, currentIndex + 1);
  else if (action === "backward") nextIndex = Math.max(0, currentIndex - 1);
  if (nextIndex === currentIndex) return;
  recordSlideUndoCheckpoint("Arrange object");
  const [moved] = ordered.splice(currentIndex, 1);
  ordered.splice(nextIndex, 0, moved);
  ordered.forEach((object, index) => {
    object.zIndex = index + 1;
  });
  page.objects = ordered;
  activeSlideTextObjectId = obj.id;
  selectedSlideObjectIds = new Set([obj.id]);
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideInspector();
}

function deleteSlideTextObject(objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideTextObjectById(page, objectId);
  if (!page || !obj) return;
  deleteSlideObject(objectId);
}

function updateSlideTextObjectStyle(style, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideTextObjectById(page, objectId);
  if (!obj || obj.locked || !style || typeof style !== "object") return;
  recordSlideUndoForMutation("Style text object");
  obj.style = { ...(obj.style || {}), ...style };
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideInspector();
  void syncActiveDeckPresentation().catch(console.error);
}

function setSlideTextObjectBackground(background, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideTextObjectById(page, objectId);
  if (!obj || obj.locked) return;
  recordSlideUndoForMutation("Set text background");
  if (background) {
    obj.background = background;
  } else {
    delete obj.background;
  }
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideInspector();
  void syncActiveDeckPresentation().catch(console.error);
}

function setSlideImageObjectFit(fit, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj || obj.locked || obj.kind !== "image") return;
  const nextFit = fit === "cover" || fit === "fill" ? fit : "contain";
  if ((obj.image?.fit || "contain") === nextFit) return;
  recordSlideUndoForMutation("Set image fit");
  obj.image = {
    ...(obj.image && typeof obj.image === "object" ? obj.image : {}),
    fit: nextFit,
  };
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  selectSlideObject(obj.id);
}

function updateSlideShapeObject(shapePatch, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj || obj.locked || obj.kind !== "shape" || !shapePatch || typeof shapePatch !== "object") return;
  recordSlideUndoForMutation("Style shape");
  const currentShape = obj.shape && typeof obj.shape === "object" ? obj.shape : {};
  const nextShape = { ...currentShape, ...shapePatch };
  if (nextShape.type !== "ellipse" && nextShape.type !== "line") nextShape.type = "rect";
  obj.shape = nextShape;
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  selectSlideObject(obj.id);
}

function getOrCreateCallbackColorInput(id, onColor) {
  let input = document.getElementById(id);
  if (!input) {
    input = document.createElement("input");
    input.type = "color";
    input.id = id;
    input.style.position = "fixed";
    input.style.left = "-100px";
    input.style.top = "-100px";
    input.style.width = "32px";
    input.style.height = "32px";
    input.style.opacity = "0.01";
    input.style.pointerEvents = "none";
    input.style.zIndex = "999999";
    document.body.appendChild(input);
  }
  input.oninput = (event) => onColor(event.target.value);
  input.onchange = (event) => {
    onColor(event.target.value);
    commitSlideUndoTransaction();
  };
  input.onblur = () => commitSlideUndoTransaction();
  return input;
}

function hideSlidesEditorContextMenu() {
  ensureSlideContextMenu().close();
}

function showCallbackColorPicker(event, inputId, color, onColor) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  beginSlideUndoTransaction("Pick color");
  const input = getOrCreateCallbackColorInput(inputId, onColor);
  input.value = color || "#ffffff";
  input.style.left = `${event?.clientX || 40}px`;
  input.style.top = `${event?.clientY || 40}px`;
  hideSlidesEditorContextMenu();
  input.focus({ preventScroll: true });
  try {
    if (typeof input.showPicker === "function") {
      input.showPicker();
      return;
    }
  } catch {}
  input.click();
}

/* ── Formatting, Alignment, Distribution & Layers ─────────── */

function slideRangeStyleValues(obj, range) {
  const blocks = Array.isArray(obj?.blocks) ? obj.blocks : [];
  if (!range || range.start === range.end) return null;
  let offset = 0;
  let bold = true;
  let italic = true;
  let underline = true;
  let sawText = false;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const block = blocks[bi];
    const text = songBlockText(block);
    const blockStart = offset;
    const blockEnd = blockStart + text.length;
    offset = blockEnd + (bi < blocks.length - 1 ? 1 : 0);
    if (range.end <= blockStart || range.start >= blockEnd) continue;
    let segOffset = blockStart;
    for (const seg of block?.primary?.segments || []) {
      const st = typeof seg?.text === "string" ? seg.text : "";
      const sStart = segOffset;
      const sEnd = sStart + st.length;
      segOffset = sEnd;
      if (!st || range.end <= sStart || range.start >= sEnd) continue;
      sawText = true;
      const fw = String(seg.style?.fontWeight || obj.style?.fontWeight || currentDeck?.theme?.fontWeight || "700");
      const fs = seg.style?.fontStyle || obj.style?.fontStyle || currentDeck?.theme?.fontStyle || "normal";
      const td = String(seg.style?.textDecoration || obj.style?.textDecoration || "");
      if (!(fw === "700" || fw === "800" || fw === "bold")) bold = false;
      if (fs !== "italic") italic = false;
      if (!td.includes("underline")) underline = false;
    }
  }
  return sawText ? { bold, italic, underline } : null;
}

function activeTextFormattingState(obj) {
  if (!obj || obj.kind !== "text") return { bold: false, italic: false, underline: false };
  const range = editingSlideTextObjectId === obj.id ? selectedSlideTextRange(obj.id) : null;
  const ranged = slideRangeStyleValues(obj, range);
  if (ranged) return ranged;
  const style = obj.style || {};
  const fw = String(style.fontWeight || currentDeck?.theme?.fontWeight || "700");
  const fs = style.fontStyle || currentDeck?.theme?.fontStyle || "normal";
  const td = String(style.textDecoration || "");
  return {
    bold: fw === "700" || fw === "800" || fw === "bold",
    italic: fs === "italic",
    underline: td.includes("underline"),
  };
}

function toggleSlideTextFormatting(prop, objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideTextObjectById(page, objectId);
  if (!obj || obj.locked === true) return;
  const current = activeTextFormattingState(obj);
  let patch = null;
  if (prop === "bold") patch = { fontWeight: current.bold ? "400" : "700" };
  else if (prop === "italic") patch = { fontStyle: current.italic ? "normal" : "italic" };
  else if (prop === "underline") patch = { textDecoration: current.underline ? "none" : "underline" };
  if (!patch) return;
  const isEditing = editingSlideTextObjectId === obj.id;
  const range = isEditing ? selectedSlideTextRange(obj.id) : null;
  if (isEditing && range && range.start !== range.end) {
    applySlideTextObjectFormatting(patch, obj.id);
  } else {
    updateSlideTextObjectStyle(patch, obj.id);
  }
  syncSlideToolbarState();
  renderSlideInspector();
  announceSlideStatus(`${prop[0].toUpperCase() + prop.slice(1)} ${current[prop] ? "off" : "on"}`);
}

function setSlideTextAlign(align, objectId = activeSlideTextObjectId) {
  if (!["left", "center", "right", "justify"].includes(align)) return;
  const page = currentPage();
  const targets = selectedSlideObjects(page).filter((obj) => obj && obj.kind === "text" && obj.locked !== true);
  if (!targets.length && objectId) {
    const single = slideTextObjectById(page, objectId);
    if (single && single.locked !== true) targets.push(single);
  }
  if (!targets.length) return;
  recordSlideUndoCheckpoint("Align text");
  for (const obj of targets) {
    obj.style = { ...(obj.style || {}), align };
    for (const block of obj.blocks || []) {
      if (block && typeof block === "object") delete block.align;
    }
  }
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  syncSlideToolbarState();
  renderSlideInspector();
  announceSlideStatus(`Text aligned ${align}`);
  void syncActiveDeckPresentation().catch(console.error);
}

function setSlideTextVerticalAlign(verticalAlign, objectId = activeSlideTextObjectId) {
  if (!["top", "center", "bottom"].includes(verticalAlign)) return;
  const page = currentPage();
  const targets = selectedSlideObjects(page).filter((obj) => obj && obj.kind === "text" && obj.locked !== true);
  if (!targets.length && objectId) {
    const single = slideTextObjectById(page, objectId);
    if (single && single.locked !== true) targets.push(single);
  }
  if (!targets.length) return;
  recordSlideUndoCheckpoint("Align text vertically");
  for (const obj of targets) {
    obj.style = { ...(obj.style || {}), verticalAlign };
  }
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  syncSlideToolbarState();
  renderSlideInspector();
  announceSlideStatus(`Text aligned ${verticalAlign === "center" ? "middle" : verticalAlign}`);
  void syncActiveDeckPresentation().catch(console.error);
}

function alignSelectedSlideObjects(alignment) {
  const page = currentPage();
  const targets = selectedSlideObjects(page).filter((obj) => obj && obj.locked !== true);
  if (!targets.length) return;
  recordSlideUndoCheckpoint("Align objects");
  const nextFrames = alignObjectFrames(
    targets.map((obj) => normalizeSlideTextObjectFrame(obj.frame)),
    alignment,
  );
  targets.forEach((obj, i) => {
    obj.frame = nextFrames[i];
  });
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  syncSlideGeometryInputs();
  updateSlideStatusBar();
  const names = {
    left: "left",
    "center-h": "center horizontally",
    right: "right",
    top: "top",
    "center-v": "middle vertically",
    bottom: "bottom",
    "center-both": "center on slide",
  };
  announceSlideStatus(`Aligned ${names[alignment] || alignment}`);
  void syncActiveDeckPresentation().catch(console.error);
}

function distributeSelectedSlideObjects(axis = "x") {
  const page = currentPage();
  const targets = selectedSlideObjects(page).filter((obj) => obj && obj.locked !== true);
  if (targets.length < 3) {
    showGnomeToast("Select at least 3 unlocked objects to distribute");
    return;
  }
  recordSlideUndoCheckpoint(`Distribute ${axis === "y" ? "vertically" : "horizontally"}`);
  const nextFrames = distributeObjectFrames(
    targets.map((obj) => normalizeSlideTextObjectFrame(obj.frame)),
    axis,
  );
  targets.forEach((obj, i) => {
    obj.frame = nextFrames[i];
  });
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  syncSlideGeometryInputs();
  announceSlideStatus(`Distributed ${axis === "y" ? "vertically" : "horizontally"}`);
  void syncActiveDeckPresentation().catch(console.error);
}

function toggleSlideObjectLocked(objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj) return;
  recordSlideUndoCheckpoint(obj.locked ? "Unlock object" : "Lock object");
  if (obj.locked) delete obj.locked;
  else {
    obj.locked = true;
    if (editingSlideTextObjectId === obj.id) exitSlideTextEdit();
  }
  setDeckDirty(true);
  renderSlideCanvas();
  renderSlideInspector();
  announceSlideStatus(obj.locked ? "Object locked" : "Object unlocked");
}

function toggleSlideObjectHidden(objectId = activeSlideTextObjectId) {
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj) return;
  recordSlideUndoCheckpoint(obj.hidden ? "Show object" : "Hide object");
  if (obj.hidden) delete obj.hidden;
  else {
    obj.hidden = true;
    if (editingSlideTextObjectId === obj.id) exitSlideTextEdit();
  }
  setDeckDirty(true);
  renderSlideCanvas();
  renderDeckPageStrip();
  renderSlideInspector();
  announceSlideStatus(obj.hidden ? "Layer hidden" : "Layer shown");
  void syncActiveDeckPresentation().catch(console.error);
}

function slideObjectDisplayName(obj, index = 0) {
  if (obj?.name && obj.name.trim()) return obj.name.trim();
  if (obj?.kind === "image") {
    const file = obj.image?.path ? obj.image.path.split(/[\\/]/).pop() : "";
    return file || `Image ${index + 1}`;
  }
  if (obj?.kind === "shape") {
    const t = obj.shape?.type || "rect";
    return t === "ellipse" ? "Ellipse" : t === "line" ? "Line" : "Rectangle";
  }
  const text = slideTextObjectText(obj).replace(/\s+/g, " ").trim();
  return text ? (text.length > 22 ? `${text.slice(0, 21)}…` : text) : `Text Box ${index + 1}`;
}

function setSlideInspectorTab(tab, { manual = true } = {}) {
  const next = tab === "slide" || tab === "deck" ? tab : "object";
  slideInspectorTab = next;
  if (manual) slideInspectorTabManual = true;
  document.querySelectorAll(".slides-inspector-tab").forEach((btn) => {
    const active = btn.dataset.inspectorTab === next;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".slides-inspector-panel").forEach((panel) => {
    panel.hidden = panel.dataset.inspectorPanel !== next;
  });
}

function renderSlideLayersList() {
  const host = document.getElementById("slidesLayersList");
  if (!host) return;
  host.innerHTML = "";
  const page = currentPage();
  const objects = orderedSlideObjects(page);
  if (!objects.length) {
    const empty = document.createElement("div");
    empty.className = "slides-layers-empty";
    empty.textContent = "No objects on this slide";
    host.appendChild(empty);
    return;
  }
  const topDown = [...objects].reverse();
  topDown.forEach((obj, revIdx) => {
    const row = document.createElement("div");
    row.className = "slides-layer-row";
    row.setAttribute("role", "option");
    const isSelected = selectedSlideObjectIds.has(obj.id) || obj.id === activeSlideTextObjectId;
    row.setAttribute("aria-selected", isSelected ? "true" : "false");
    if (isSelected) row.classList.add("is-selected");
    if (obj.hidden) row.classList.add("is-hidden");

    const label = document.createElement("span");
    label.className = "slides-layer-row__label";
    label.textContent = slideObjectDisplayName(obj, objects.length - 1 - revIdx);
    row.appendChild(label);

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "slides-layer-row__btn";
    upBtn.title = "Bring forward";
    upBtn.setAttribute("aria-label", "Bring layer forward");
    upBtn.textContent = "↑";
    upBtn.disabled = revIdx === 0;
    upBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setSlideObjectZOrder("forward", obj.id);
    });

    const lockBtn = document.createElement("button");
    lockBtn.type = "button";
    lockBtn.className = "slides-layer-row__btn";
    lockBtn.title = obj.locked ? "Unlock layer" : "Lock layer";
    lockBtn.setAttribute("aria-label", obj.locked ? "Unlock layer" : "Lock layer");
    lockBtn.setAttribute("aria-pressed", obj.locked ? "true" : "false");
    lockBtn.textContent = obj.locked ? "🔒" : "○";
    lockBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleSlideObjectLocked(obj.id);
    });

    const eyeBtn = document.createElement("button");
    eyeBtn.type = "button";
    eyeBtn.className = "slides-layer-row__btn";
    eyeBtn.title = obj.hidden ? "Show layer" : "Hide layer";
    eyeBtn.setAttribute("aria-label", obj.hidden ? "Show layer" : "Hide layer");
    eyeBtn.setAttribute("aria-pressed", obj.hidden ? "true" : "false");
    eyeBtn.textContent = obj.hidden ? "✕" : "●";
    eyeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleSlideObjectHidden(obj.id);
    });

    row.append(upBtn, lockBtn, eyeBtn);
    row.addEventListener("click", (e) => {
      selectSlideObject(obj.id, { additive: e.shiftKey });
    });
    host.appendChild(row);
  });
}

function syncSlideGeometryInputs() {
  const page = currentPage();
  const obj = slideObjectById(page, activeSlideTextObjectId);
  if (!obj) return;
  const f = normalizeSlideTextObjectFrame(obj.frame);
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = String(v);
  };
  setVal("slidesInspFrameX", Math.round(f.x * 1000) / 10);
  setVal("slidesInspFrameY", Math.round(f.y * 1000) / 10);
  setVal("slidesInspFrameW", Math.round(f.width * 1000) / 10);
  setVal("slidesInspFrameH", Math.round(f.height * 1000) / 10);
  setVal("slidesInspRotation", Number.isFinite(Number(obj.rotation)) ? Math.round(Number(obj.rotation)) : 0);
  const opacityPct = Math.round(clampSlideOpacity(obj.opacity, 1) * 100);
  setVal("slidesInspOpacity", opacityPct);
  const opLabel = document.getElementById("slidesInspOpacityLabel");
  if (opLabel) opLabel.textContent = `${opacityPct}%`;
  const lockBtn = document.getElementById("slidesInspLockBtn");
  if (lockBtn) {
    lockBtn.setAttribute("aria-pressed", obj.locked ? "true" : "false");
    lockBtn.textContent = obj.locked ? "Unlock" : "Lock";
  }
}

function syncSlideToolbarState() {
  const page = currentPage();
  const obj = slideObjectById(page, activeSlideTextObjectId);
  const selected = selectedSlideObjects(page);
  const hasDeck = Boolean(currentDeck);
  const hasObj = Boolean(obj);
  const isText = obj?.kind === "text";
  const textEditable = isText && obj.locked !== true;
  const theme = currentDeck?.theme || DEFAULT_DECK_THEME;
  const style = isText ? (obj.style || {}) : {};
  const fmt = activeTextFormattingState(obj);

  const setDisabled = (id, disabled) => {
    const el = document.getElementById(id);
    if (el) el.disabled = Boolean(disabled);
  };
  const setPressed = (id, pressed) => {
    const el = document.getElementById(id);
    if (el) el.setAttribute("aria-pressed", pressed ? "true" : "false");
  };

  setDisabled("slidesObjFontFamily", !textEditable);
  setDisabled("slidesObjFontSize", !textEditable);
  setDisabled("slidesObjFontSizeDec", !textEditable);
  setDisabled("slidesObjFontSizeInc", !textEditable);
  setDisabled("slidesObjBoldBtn", !textEditable);
  setDisabled("slidesObjItalicBtn", !textEditable);
  setDisabled("slidesObjUnderlineBtn", !textEditable);
  setDisabled("slidesObjTextColor", !textEditable);
  setDisabled("slidesObjAlignLeftBtn", !textEditable);
  setDisabled("slidesObjAlignCenterBtn", !textEditable);
  setDisabled("slidesObjAlignRightBtn", !textEditable);
  setDisabled("slidesObjVAlignTopBtn", !textEditable);
  setDisabled("slidesObjVAlignMiddleBtn", !textEditable);
  setDisabled("slidesObjVAlignBottomBtn", !textEditable);
  setDisabled("slidesAlignCenterHBtn", !hasObj || !selected.some((o) => !o.locked));
  setDisabled("slidesAlignCenterVBtn", !hasObj || !selected.some((o) => !o.locked));
  setDisabled("slidesAlignCenterBothBtn", !hasObj || !selected.some((o) => !o.locked));
  setDisabled("slidesArrangeMenuBtn", !hasDeck || !hasObj);

  const fontSel = document.getElementById("slidesObjFontFamily");
  if (fontSel && isText) fontSel.value = style.fontFamily || theme.fontFamily || DEFAULT_DECK_THEME.fontFamily;
  const sizeInput = document.getElementById("slidesObjFontSize");
  if (sizeInput && isText && document.activeElement !== sizeInput) {
    sizeInput.value = String(Number(style.fontSize) || Number(theme.fontSize) || DEFAULT_DECK_THEME.fontSize);
  }
  const colorInput = document.getElementById("slidesObjTextColor");
  if (colorInput && isText) {
    colorInput.value = style.color || theme.textColor || DEFAULT_DECK_THEME.textColor;
  }

  setPressed("slidesObjBoldBtn", fmt.bold);
  setPressed("slidesObjItalicBtn", fmt.italic);
  setPressed("slidesObjUnderlineBtn", fmt.underline);

  const align = isText ? (style.align || "center") : "";
  setPressed("slidesObjAlignLeftBtn", isText && align === "left");
  setPressed("slidesObjAlignCenterBtn", isText && align === "center");
  setPressed("slidesObjAlignRightBtn", isText && align === "right");
  const valign = isText ? (style.verticalAlign || "center") : "";
  setPressed("slidesObjVAlignTopBtn", isText && valign === "top");
  setPressed("slidesObjVAlignMiddleBtn", isText && valign === "center");
  setPressed("slidesObjVAlignBottomBtn", isText && valign === "bottom");
}

function renderSlideInspector() {
  renderSlideLayersList();
  syncSlideToolbarState();
  const page = currentPage();
  const obj = slideObjectById(page, activeSlideTextObjectId);
  const empty = document.getElementById("slidesInspectorEmptyObject");
  const textGroup = document.getElementById("slidesInspectorTextGroup");
  const imageGroup = document.getElementById("slidesInspectorImageGroup");
  const shapeGroup = document.getElementById("slidesInspectorShapeGroup");
  const transformGroup = document.getElementById("slidesInspectorTransformGroup");
  const workspace = document.getElementById("slidesWorkspace");
  if (workspace) workspace.dataset.selection = obj?.kind || "";

  if (empty) empty.hidden = Boolean(obj);
  if (textGroup) textGroup.hidden = obj?.kind !== "text";
  if (imageGroup) imageGroup.hidden = obj?.kind !== "image";
  if (shapeGroup) shapeGroup.hidden = obj?.kind !== "shape";
  if (transformGroup) transformGroup.hidden = !obj;

  if (!obj) {
    if (!slideInspectorTabManual && currentDeck) setSlideInspectorTab("slide", { manual: false });
    return;
  }
  if (!slideInspectorTabManual) setSlideInspectorTab("object", { manual: false });
  for (const group of [textGroup, imageGroup, shapeGroup, transformGroup]) {
    if (!group || group.hidden) continue;
    for (const control of group.querySelectorAll("input, select, button")) {
      if (control.id === "slidesInspLockBtn" || control.id === "slidesInspDuplicateObjBtn") continue;
      control.disabled = obj.locked === true;
    }
  }
  syncSlideGeometryInputs();

  const theme = currentDeck?.theme || DEFAULT_DECK_THEME;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = String(val);
  };

  if (obj.kind === "text") {
    const s = obj.style || {};
    const align = s.align || "center";
    const valign = s.verticalAlign || "center";
    document.querySelectorAll("[data-insp-text-align]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.inspTextAlign === align ? "true" : "false");
    });
    document.querySelectorAll("[data-insp-valign]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.inspValign === valign ? "true" : "false");
    });
    setVal("slidesInspFontFamily", s.fontFamily || theme.fontFamily || DEFAULT_DECK_THEME.fontFamily);
    setVal("slidesInspFontSize", Number(s.fontSize) || Number(theme.fontSize) || DEFAULT_DECK_THEME.fontSize);
    setVal("slidesInspMinFontSize", Number(s.minFontSize) || Number(theme.minFontSize) || DEFAULT_DECK_THEME.minFontSize);
    setVal("slidesInspAutofit", obj.autofit || theme.autosizeMode || "fit");
    setVal("slidesInspFontWeight", String(s.fontWeight || theme.fontWeight || "700"));
    setVal("slidesInspLineHeight", Number.isFinite(Number(s.lineHeight)) ? s.lineHeight : (theme.lineHeight || 1.18));
    setVal("slidesInspLetterSpacing", Number.isFinite(Number(s.letterSpacing)) ? s.letterSpacing : 0);
    setVal("slidesInspTextTransform", s.textTransform || "none");
    setVal("slidesInspTextColor", s.color || theme.textColor || "#ffffff");
    const shadow = document.getElementById("slidesInspTextShadow");
    if (shadow) shadow.checked = s.textShadow !== false;
    setVal("slidesInspBoxBgColor", obj.background?.type === "color" ? (obj.background.color || "#000000") : "#000000");
    setVal("slidesInspPadding", Number.isFinite(Number(s.padding)) ? s.padding : 0);
    setVal("slidesInspBorderRadius", Number.isFinite(Number(s.borderRadius)) ? s.borderRadius : 0);
    setVal("slidesInspBorderWidth", Number.isFinite(Number(s.borderWidth)) ? s.borderWidth : 0);
    setVal("slidesInspBorderColor", s.borderColor || "#ffffff");
  } else if (obj.kind === "image") {
    const img = obj.image || {};
    setVal("slidesInspImageFit", img.fit || "contain");
    setVal("slidesInspImageRadius", Number.isFinite(Number(img.radius)) ? img.radius : 0);
  } else if (obj.kind === "shape") {
    const sh = obj.shape || {};
    setVal("slidesInspShapeType", sh.type || "rect");
    setVal("slidesInspShapeFill", sh.fill || "#3584e4");
    setVal("slidesInspShapeStrokeWidth", Number.isFinite(Number(sh.strokeWidth)) ? sh.strokeWidth : 0);
    setVal("slidesInspShapeStrokeColor", sh.stroke || "#ffffff");
    setVal("slidesInspShapeRadius", Number.isFinite(Number(sh.radius)) ? sh.radius : 0);
  }
}

function updateSlideStatusBar() {
  const pageEl = document.getElementById("slidesStatusPage");
  const selEl = document.getElementById("slidesStatusSelection");
  if (pageEl) {
    if (!currentDeck) pageEl.textContent = "No deck open";
    else {
      const ordered = orderedDeckPages(currentDeck);
      const idx = ordered.findIndex((p) => p.id === currentDeckPageId);
      pageEl.textContent = `Slide ${idx >= 0 ? idx + 1 : 0} of ${ordered.length}`;
    }
  }
  if (selEl) {
    const page = currentPage();
    const sel = selectedSlideObjects(page);
    if (!sel.length) selEl.textContent = "";
    else if (sel.length > 1) selEl.textContent = `${sel.length} objects selected`;
    else {
      const o = sel[0];
      const f = normalizeSlideTextObjectFrame(o.frame);
      const kind = o.kind === "image" ? "Image" : o.kind === "shape" ? "Shape" : "Text Box";
      selEl.textContent = `${kind} · ${Math.round(f.width * 100)}% × ${Math.round(f.height * 100)}%${editingSlideTextObjectId === o.id ? " · Editing" : ""}${o.locked ? " · Locked" : ""}`;
    }
  }
}

/* ── GNOME HIG Native Popover Context Menus ───────────────── */

function showSlideObjectContextMenu(event, objectId) {
  event.preventDefault();
  event.stopPropagation();
  const page = currentPage();
  const obj = slideObjectById(page, objectId);
  if (!obj) return;
  if (!selectedSlideObjectIds.has(obj.id)) {
    selectSlideObject(obj.id);
  }
  const menu = ensureSlideContextMenu();
  const selCount = selectedSlideObjects(page).length;
  const items = [];

  if (!obj.locked && obj.kind === "text") {
    const fmt = activeTextFormattingState(obj);
    const align = obj.style?.align || "center";
    const valign = obj.style?.verticalAlign || "center";
    if (editingSlideTextObjectId !== obj.id) {
      items.push({ label: "Edit Text", shortcut: "Enter", onSelect: () => enterSlideTextEdit(obj.id) });
      items.push({ type: "separator" });
    }
    items.push({
      type: "strip",
      label: "Text style",
      buttons: [
        { label: "B", ariaLabel: "Bold", active: fmt.bold, keepOpen: true, onSelect: () => toggleSlideTextFormatting("bold", obj.id) },
        { label: "I", ariaLabel: "Italic", active: fmt.italic, keepOpen: true, onSelect: () => toggleSlideTextFormatting("italic", obj.id) },
        { label: "U", ariaLabel: "Underline", active: fmt.underline, keepOpen: true, onSelect: () => toggleSlideTextFormatting("underline", obj.id) },
        { label: "A", ariaLabel: "Text color", onSelect: (evt) => showCallbackColorPicker(evt, "slidesObjectTextColorInput", obj.style?.color || currentDeck?.theme?.textColor || "#ffffff", (color) => applySlideTextObjectFormatting({ color }, obj.id)) },
      ],
    });
    items.push({
      type: "strip",
      label: "Text alignment",
      buttons: [
        { label: "L", ariaLabel: "Align text left", active: align === "left", keepOpen: true, onSelect: () => setSlideTextAlign("left", obj.id) },
        { label: "C", ariaLabel: "Center text", active: align === "center", keepOpen: true, onSelect: () => setSlideTextAlign("center", obj.id) },
        { label: "R", ariaLabel: "Align text right", active: align === "right", keepOpen: true, onSelect: () => setSlideTextAlign("right", obj.id) },
        { label: "Top", ariaLabel: "Align text top", active: valign === "top", keepOpen: true, onSelect: () => setSlideTextVerticalAlign("top", obj.id) },
        { label: "Mid", ariaLabel: "Center text vertically", active: valign === "center", keepOpen: true, onSelect: () => setSlideTextVerticalAlign("center", obj.id) },
        { label: "Bot", ariaLabel: "Align text bottom", active: valign === "bottom", keepOpen: true, onSelect: () => setSlideTextVerticalAlign("bottom", obj.id) },
      ],
    });
    items.push({ type: "separator" });
    items.push({
      label: "Box Background Color…",
      onSelect: (evt) => showCallbackColorPicker(evt, "slidesObjectBackgroundColorInput", obj.background?.color || "#000000", (color) => setSlideTextObjectBackground({ type: "color", color }, obj.id)),
    });
    items.push({
      label: "Box Background Media…",
      onSelect: () => chooseSlideObjectImage({ targetId: obj.id, background: true }),
    });
    if (obj.background) {
      items.push({ label: "Clear Box Background", onSelect: () => setSlideTextObjectBackground(null, obj.id) });
    }
    items.push({ type: "separator" });
  } else if (!obj.locked && obj.kind === "image") {
    const fit = obj.image?.fit || "contain";
    items.push({ label: "Replace Image from File…", onSelect: () => chooseSlideObjectImage({ targetId: obj.id }) });
    items.push({
      label: "Replace Image from Media…",
      onSelect: () => chooseSlideObjectImage({ targetId: obj.id, fromLibrary: true }),
    });
    items.push({
      type: "strip",
      label: "Image fit",
      buttons: ["contain", "cover", "fill"].map((value) => ({
        label: value[0].toUpperCase() + value.slice(1),
        active: fit === value,
        onSelect: () => setSlideImageObjectFit(value, obj.id),
      })),
    });
    items.push({ type: "separator" });
  } else if (!obj.locked && obj.kind === "shape") {
    const shape = obj.shape || {};
    items.push({
      label: "Fill Color…",
      onSelect: (evt) => showCallbackColorPicker(evt, "slidesShapeFillInput", shape.fill || "#3584e4", (color) => updateSlideShapeObject({ fill: color }, obj.id)),
    });
    items.push({
      label: "Stroke Color…",
      onSelect: (evt) => showCallbackColorPicker(evt, "slidesShapeStrokeInput", shape.stroke || "#ffffff", (color) => updateSlideShapeObject({ stroke: color, strokeWidth: shape.strokeWidth > 0 ? shape.strokeWidth : 4 }, obj.id)),
    });
    items.push({ type: "separator" });
  }

  items.push(
    { label: "Center on Slide", disabled: obj.locked === true, onSelect: () => alignSelectedSlideObjects("center-both") },
    { label: "Center Horizontally", disabled: obj.locked === true, onSelect: () => alignSelectedSlideObjects("center-h") },
    { label: "Center Vertically", disabled: obj.locked === true, onSelect: () => alignSelectedSlideObjects("center-v") },
  );
  if (selCount >= 3) {
    items.push(
      { label: "Distribute Horizontally", onSelect: () => distributeSelectedSlideObjects("x") },
      { label: "Distribute Vertically", onSelect: () => distributeSelectedSlideObjects("y") },
    );
  }
  items.push(
    { type: "separator" },
    { label: "Bring to Front", onSelect: () => setSlideObjectZOrder("front", obj.id) },
    { label: "Send to Back", onSelect: () => setSlideObjectZOrder("back", obj.id) },
    { label: obj.locked ? "Unlock" : "Lock", checked: obj.locked === true, onSelect: () => toggleSlideObjectLocked(obj.id) },
    { type: "separator" },
    { label: "Cut", shortcut: "Ctrl+X", disabled: obj.locked === true, onSelect: () => cutSlideObject(obj.id) },
    { label: "Copy", shortcut: "Ctrl+C", onSelect: () => copySlideObject(obj.id) },
    { label: "Duplicate", shortcut: "Ctrl+D", onSelect: () => insertSlideObjectCopy(obj) },
    { label: "Paste", shortcut: "Ctrl+V", disabled: !slideObjectClipboard, onSelect: () => pasteSlideObject({ clientX: event.clientX, clientY: event.clientY }) },
    { type: "separator" },
    { label: "Delete", shortcut: "Del", destructive: true, disabled: obj.locked === true, onSelect: () => deleteSlideObject(obj.id) },
  );
  menu.open(event.clientX, event.clientY, items, { ariaLabel: `${obj.kind} object menu` });
}

function showSlideTextObjectContextMenu(event, objectId) {
  showSlideObjectContextMenu(event, objectId);
}

function showSlideCanvasContextMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  const objEl = event.target.closest?.(".slides-canvas-text-object");
  if (objEl?.dataset?.objectId) {
    if (editingSlideTextObjectId === objEl.dataset.objectId) {
      captureSlideTextSelection(objEl.dataset.objectId);
    }
    showSlideObjectContextMenu(event, objEl.dataset.objectId);
    return;
  }
  exitSlideTextEdit();
  const menu = ensureSlideContextMenu();
  menu.open(event.clientX, event.clientY, [
    { type: "heading", label: "Insert" },
    { label: "Add Text Box", onSelect: () => addSlideTextBox({ clientX: event.clientX, clientY: event.clientY }) },
    { label: "Add Image from File…", onSelect: () => chooseSlideObjectImage({ clientX: event.clientX, clientY: event.clientY }) },
    {
      label: "Add Image from Media…",
      onSelect: () => chooseSlideObjectImage({ fromLibrary: true, clientX: event.clientX, clientY: event.clientY }),
    },
    { label: "Add Rectangle", onSelect: () => addSlideShapeObject("rect", { clientX: event.clientX, clientY: event.clientY }) },
    { label: "Add Ellipse", onSelect: () => addSlideShapeObject("ellipse", { clientX: event.clientX, clientY: event.clientY }) },
    { label: "Add Line", onSelect: () => addSlideShapeObject("line", { clientX: event.clientX, clientY: event.clientY }) },
    { type: "separator" },
    { label: "Paste Object", shortcut: "Ctrl+V", disabled: !slideObjectClipboard, onSelect: () => pasteSlideObject({ clientX: event.clientX, clientY: event.clientY }) },
    { type: "separator" },
    { label: "Change Background Color…", onSelect: (evt) => showCallbackColorPicker(evt, "slidesPageBgCtxInput", currentPage()?.background?.color || currentDeck?.theme?.backgroundColor || "#000000", (color) => {
      const page = currentPage();
      if (!page) return;
      page.backgroundOverride = true;
      page.background = { type: "color", color };
      setDeckDirty(true);
      renderSlideCanvas();
      renderDeckPageStrip();
    }) },
    { label: "New Slide After", onSelect: () => addDeckPage() },
    { label: "Duplicate Slide", onSelect: () => duplicateDeckPage() },
  ], { ariaLabel: "Slide canvas menu" });
}

function slideEditorShortcutEditableTarget(event) {
  const target = event.target;
  const editable = target?.closest?.("input, textarea, select, [contenteditable='true']");
  if (!editable) return null;
  if (!editable.closest?.("#slidesWorkspace")) return editable;
  return editable;
}

function editableSelectionIsCollapsed(editable) {
  if (
    (editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement) &&
    typeof editable.selectionStart === "number" &&
    typeof editable.selectionEnd === "number"
  ) {
    return editable.selectionStart === editable.selectionEnd;
  }
  const selection = window.getSelection?.();
  return !selection || selection.isCollapsed;
}

function handleSlideEditorClipboardShortcut(event) {
  if (!isSlidesWorkspaceVisible()) return false;
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
  const key = String(event.key || "").toLowerCase();
  if (!["c", "x", "v"].includes(key)) return false;
  const editable = slideEditorShortcutEditableTarget(event);
  if (editable) {
    const isSlideTextBox = Boolean(editable.closest?.(".slides-canvas-text-object"));
    if (key === "v" || !isSlideTextBox || !editableSelectionIsCollapsed(editable)) {
      return false;
    }
  }
  event.preventDefault();
  event.stopPropagation();
  if (key === "c") return copySlideObject(), true;
  if (key === "x") return cutSlideObject(), true;
  pasteSlideObject();
  return true;
}

function handleSlideEditorUndoRedoShortcut(event) {
  if (!isSlidesWorkspaceVisible()) return false;
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
  const key = String(event.key || "").toLowerCase();
  const wantsUndo = key === "z" && !event.shiftKey;
  const wantsRedo = key === "y" || (key === "z" && event.shiftKey);
  if (!wantsUndo && !wantsRedo) return false;
  if (slideEditorShortcutEditableTarget(event)) return false;
  event.preventDefault();
  event.stopPropagation();
  return wantsUndo ? undoSlideEdit() : redoSlideEdit();
}

function handleSlideEditorDeleteShortcut(event) {
  if (!isSlidesWorkspaceVisible()) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key !== "Delete" && event.key !== "Backspace") return false;
  if (slideEditorShortcutEditableTarget(event)) return false;
  if (!selectedSlideObjectIds.size && !activeSlideTextObjectId) return false;
  event.preventDefault();
  event.stopPropagation();
  return deleteSelectedSlideObjects();
}

function handleSlideEditorPowerPointShortcut(event) {
  if (!isSlidesWorkspaceVisible() || !currentDeck) return false;
  const editable = slideEditorShortcutEditableTarget(event);
  const inSlideTextBox = Boolean(editable?.closest?.(".slides-canvas-text-object"));
  const mod = event.ctrlKey || event.metaKey;
  const key = String(event.key || "").toLowerCase();

  if (event.key === "Escape") {
    if (editable && !inSlideTextBox) return false;
    if (editingSlideTextObjectId) {
      exitSlideTextEdit();
      return true;
    }
    if (selectedSlideObjectIds.size || activeSlideTextObjectId) {
      clearSlideObjectSelection();
      return true;
    }
    return false;
  }

  if (mod && !event.altKey) {
    if (key === "b" && (!editable || inSlideTextBox) && activeSlideTextObjectId) {
      event.preventDefault();
      toggleSlideTextFormatting("bold");
      return true;
    }
    if (key === "i" && (!editable || inSlideTextBox) && activeSlideTextObjectId) {
      event.preventDefault();
      toggleSlideTextFormatting("italic");
      return true;
    }
    if (key === "u" && (!editable || inSlideTextBox) && activeSlideTextObjectId) {
      event.preventDefault();
      toggleSlideTextFormatting("underline");
      return true;
    }
    if (key === "e" && (!editable || inSlideTextBox) && activeSlideTextObjectId) {
      event.preventDefault();
      setSlideTextAlign("center");
      return true;
    }
    if (key === "l" && (!editable || inSlideTextBox) && activeSlideTextObjectId) {
      event.preventDefault();
      setSlideTextAlign("left");
      return true;
    }
    if (key === "r" && (!editable || inSlideTextBox) && activeSlideTextObjectId) {
      event.preventDefault();
      setSlideTextAlign("right");
      return true;
    }
    if (key === "d" && !editable && activeSlideTextObjectId) {
      const obj = slideObjectById(currentPage(), activeSlideTextObjectId);
      if (obj) {
        event.preventDefault();
        insertSlideObjectCopy(obj);
        return true;
      }
    }
    if (key === "a" && !editable) {
      const objects = orderedSlideObjects(currentPage()).filter((o) => o && !o.hidden);
      if (objects.length) {
        event.preventDefault();
        selectedSlideObjectIds = new Set(objects.map((o) => o.id));
        activeSlideTextObjectId = objects.at(-1)?.id || null;
        syncSlideObjectDomClasses();
        renderSlideInspector();
        updateSlideStatusBar();
        return true;
      }
    }
  }

  if (editable) return false;

  if ((event.key === "Enter" || event.key === "F2") && activeSlideTextObjectId) {
    // Enter on a locked or non-text object must not fall through to Go Live.
    enterSlideTextEdit(activeSlideTextObjectId);
    return true;
  }

  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    const targets = selectedSlideObjects(currentPage()).filter((o) => o && !o.locked);
    if (!targets.length) return false;
    event.preventDefault();
    const canvas = document.getElementById("slidesCanvas");
    const rect = canvas?.getBoundingClientRect();
    const stepPx = event.shiftKey ? 10 : 1;
    const dx = (event.key === "ArrowRight" ? stepPx : event.key === "ArrowLeft" ? -stepPx : 0) / Math.max(1, rect?.width || 1280);
    const dy = (event.key === "ArrowDown" ? stepPx : event.key === "ArrowUp" ? -stepPx : 0) / Math.max(1, rect?.height || 720);
    recordSlideUndoForMutation("Nudge object");
    for (const obj of targets) {
      obj.frame = nudgeFrame(normalizeSlideTextObjectFrame(obj.frame), dx, dy);
      const el = slideTextObjectElementById(obj.id);
      if (el) {
        el.style.left = `${obj.frame.x * 100}%`;
        el.style.top = `${obj.frame.y * 100}%`;
      }
    }
    setDeckDirty(true);
    syncSlideGeometryInputs();
    return true;
  }

  if (event.key === "Tab") {
    const objects = orderedSlideObjects(currentPage()).filter((o) => o && !o.hidden);
    if (!objects.length) return false;
    const idx = objects.findIndex((o) => o.id === activeSlideTextObjectId);
    const nextIdx = event.shiftKey
      ? (idx <= 0 ? objects.length - 1 : idx - 1)
      : (idx + 1) % objects.length;
    event.preventDefault();
    selectSlideObject(objects[nextIdx].id);
    return true;
  }

  return false;
}

function bindSlideUndoControlTransactions() {
  const controls = [
    ["slidesDeckTitleInput", "Edit deck title"],
    ["slidesDeckFolderSelect", "Move deck"],
    ["slidesDeckFontFamily", "Change deck font"],
    ["slidesDeckFontSize", "Change deck font size"],
    ["slidesDeckTextColor", "Change deck text color"],
    ["slidesDeckBgColor", "Change deck background"],
    ["slidesSongNumber", "Edit song number"],
    ["slidesSongAuthors", "Edit song authors"],
    ["slidesSongCopyright", "Edit song copyright"],
    ["slidesSongCcli", "Edit song CCLI number"],
    ["slidesSongLicense", "Edit song license"],
    ["slidesSongHymnalName", "Edit song hymnal"],
    ["slidesSongHymnalNumber", "Edit song hymnal number"],
    ["slidesSongMeter", "Edit song meter"],
    ["slidesPageLabelInput", "Edit page label"],
    ["slidesPageBackgroundColor", "Change page background"],
    ["slidesPageNotes", "Edit page notes"],
    ["slidesPageTransitionEffect", "Change transition"],
    ["slidesPageTransitionDuration", "Change transition"],
  ];
  for (const [id, label] of controls) {
    const control = document.getElementById(id);
    if (!control || control.dataset.slideUndoBound === "1") continue;
    control.dataset.slideUndoBound = "1";
    control.addEventListener("focus", () => beginSlideUndoTransaction(label));
    control.addEventListener("pointerdown", () => beginSlideUndoTransaction(label));
    control.addEventListener("change", () => commitSlideUndoTransaction());
    control.addEventListener("blur", () => commitSlideUndoTransaction());
  }
}

function bindSlideEditorToolbarAndInspector() {
  const workspace = document.getElementById("slidesWorkspace");
  if (!workspace || workspace.dataset.slideUiBound === "1") return;
  workspace.dataset.slideUiBound = "1";

  // Keep contenteditable focus/selection when clicking toolbar formatting buttons.
  workspace.querySelectorAll(".slides-fmt-keep-focus").forEach((btn) => {
    btn.addEventListener("pointerdown", (event) => event.preventDefault());
  });

  // Library sidebar toggle
  const libToggle = document.getElementById("slidesToggleLibraryBtn");
  libToggle?.addEventListener("click", () => {
    const collapsed = workspace.classList.toggle("is-library-collapsed");
    libToggle.setAttribute("aria-pressed", collapsed ? "false" : "true");
    if (isSlidesWorkspaceVisible()) renderSlideCanvas();
  });

  // Inspector segmented tabs
  document.querySelectorAll(".slides-inspector-tab").forEach((btn) => {
    btn.addEventListener("click", () => setSlideInspectorTab(btn.dataset.inspectorTab, { manual: true }));
  });

  // Toolbar font controls
  document.getElementById("slidesObjFontFamily")?.addEventListener("change", (e) => {
    if (activeSlideTextObjectId) updateSlideTextObjectStyle({ fontFamily: e.target.value }, activeSlideTextObjectId);
  });
  const bumpFontSize = (delta) => {
    const obj = slideTextObjectById(currentPage(), activeSlideTextObjectId);
    if (!obj || obj.locked) return;
    const base = Number(obj.style?.fontSize) || Number(currentDeck?.theme?.fontSize) || DEFAULT_DECK_THEME.fontSize;
    const next = Math.max(8, Math.min(400, Math.round(base + delta)));
    updateSlideTextObjectStyle({ fontSize: next }, obj.id);
    syncSlideToolbarState();
    renderSlideInspector();
  };
  document.getElementById("slidesObjFontSizeDec")?.addEventListener("click", () => bumpFontSize(-4));
  document.getElementById("slidesObjFontSizeInc")?.addEventListener("click", () => bumpFontSize(4));
  document.getElementById("slidesObjFontSize")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 8 && activeSlideTextObjectId) {
      updateSlideTextObjectStyle({ fontSize: n }, activeSlideTextObjectId);
    }
  });
  document.getElementById("slidesObjTextColor")?.addEventListener("input", (e) => {
    if (!activeSlideTextObjectId) return;
    const obj = slideTextObjectById(currentPage(), activeSlideTextObjectId);
    if (!obj || obj.locked) return;
    if (editingSlideTextObjectId === obj.id && selectedSlideTextRange(obj.id)) {
      applySlideTextObjectFormatting({ color: e.target.value }, obj.id);
    } else {
      updateSlideTextObjectStyle({ color: e.target.value }, obj.id);
    }
  });
  document.getElementById("slidesObjBoldBtn")?.addEventListener("click", () => toggleSlideTextFormatting("bold"));
  document.getElementById("slidesObjItalicBtn")?.addEventListener("click", () => toggleSlideTextFormatting("italic"));
  document.getElementById("slidesObjUnderlineBtn")?.addEventListener("click", () => toggleSlideTextFormatting("underline"));
  document.getElementById("slidesObjAlignLeftBtn")?.addEventListener("click", () => setSlideTextAlign("left"));
  document.getElementById("slidesObjAlignCenterBtn")?.addEventListener("click", () => setSlideTextAlign("center"));
  document.getElementById("slidesObjAlignRightBtn")?.addEventListener("click", () => setSlideTextAlign("right"));
  document.getElementById("slidesObjVAlignTopBtn")?.addEventListener("click", () => setSlideTextVerticalAlign("top"));
  document.getElementById("slidesObjVAlignMiddleBtn")?.addEventListener("click", () => setSlideTextVerticalAlign("center"));
  document.getElementById("slidesObjVAlignBottomBtn")?.addEventListener("click", () => setSlideTextVerticalAlign("bottom"));

  // Center & arrange toolbar + popover buttons
  document.getElementById("slidesAlignCenterHBtn")?.addEventListener("click", () => alignSelectedSlideObjects("center-h"));
  document.getElementById("slidesAlignCenterVBtn")?.addEventListener("click", () => alignSelectedSlideObjects("center-v"));
  document.getElementById("slidesAlignCenterBothBtn")?.addEventListener("click", () => alignSelectedSlideObjects("center-both"));
  document.getElementById("slidesInspCenterBothBtn")?.addEventListener("click", () => alignSelectedSlideObjects("center-both"));
  workspace.querySelectorAll("[data-slide-arrange]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setSlideObjectZOrder(btn.dataset.slideArrange);
      try { btn.closest("[popover]")?.hidePopover?.(); } catch {}
    });
  });
  workspace.querySelectorAll("[data-slide-align]").forEach((btn) => {
    btn.addEventListener("click", () => {
      alignSelectedSlideObjects(btn.dataset.slideAlign);
      try { btn.closest("[popover]")?.hidePopover?.(); } catch {}
    });
  });
  workspace.querySelectorAll("[data-slide-distribute]").forEach((btn) => {
    btn.addEventListener("click", () => {
      distributeSelectedSlideObjects(btn.dataset.slideDistribute);
      try { btn.closest("[popover]")?.hidePopover?.(); } catch {}
    });
  });

  // Close shape popover when inserting a shape
  ["slidesAddRectBtn", "slidesAddRoundedRectBtn", "slidesAddEllipseBtn", "slidesAddLineBtn"].forEach((id) => {
    document.getElementById(id)?.addEventListener("click", () => {
      try { document.getElementById("slidesShapePopover")?.hidePopover?.(); } catch {}
    });
  });

  // Sync aria-expanded for toolbar popover triggers
  for (const [btnId, popId] of [
    ["slidesShapeMenuBtn", "slidesShapePopover"],
    ["slidesLayoutMenuBtn", "slidesLayoutPopover"],
    ["slidesArrangeMenuBtn", "slidesArrangePopover"],
  ]) {
    const btn = document.getElementById(btnId);
    const pop = document.getElementById(popId);
    pop?.addEventListener("toggle", (e) => {
      btn?.setAttribute("aria-expanded", e.newState === "open" ? "true" : "false");
    });
  }

  // Empty state quick insert
  document.getElementById("slidesInspectorAddTextBtn")?.addEventListener("click", () => addSlideTextBox());
  document.getElementById("slidesInspectorAddImageBtn")?.addEventListener("click", () => chooseSlideObjectImage());

  // Object Inspector text properties
  workspace.querySelectorAll("[data-insp-text-align]").forEach((btn) => {
    btn.addEventListener("click", () => setSlideTextAlign(btn.dataset.inspTextAlign));
  });
  workspace.querySelectorAll("[data-insp-valign]").forEach((btn) => {
    btn.addEventListener("click", () => setSlideTextVerticalAlign(btn.dataset.inspValign));
  });
  document.getElementById("slidesInspFontFamily")?.addEventListener("change", (e) => updateSlideTextObjectStyle({ fontFamily: e.target.value }));
  document.getElementById("slidesInspFontSize")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 8) updateSlideTextObjectStyle({ fontSize: n });
  });
  document.getElementById("slidesInspMinFontSize")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 8) updateSlideTextObjectStyle({ minFontSize: n });
  });
  document.getElementById("slidesInspAutofit")?.addEventListener("change", (e) => {
    const obj = slideTextObjectById(currentPage(), activeSlideTextObjectId);
    if (!obj || obj.locked) return;
    recordSlideUndoForMutation("Change text fitting");
    obj.autofit = e.target.value;
    setDeckDirty(true);
    renderSlideCanvas();
  });
  document.getElementById("slidesInspFontWeight")?.addEventListener("change", (e) => updateSlideTextObjectStyle({ fontWeight: e.target.value }));
  document.getElementById("slidesInspLineHeight")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 0.5) updateSlideTextObjectStyle({ lineHeight: n });
  });
  document.getElementById("slidesInspLetterSpacing")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n)) updateSlideTextObjectStyle({ letterSpacing: n });
  });
  document.getElementById("slidesInspTextTransform")?.addEventListener("change", (e) => updateSlideTextObjectStyle({ textTransform: e.target.value }));
  document.getElementById("slidesInspTextColor")?.addEventListener("input", (e) => updateSlideTextObjectStyle({ color: e.target.value }));
  document.getElementById("slidesInspTextShadow")?.addEventListener("change", (e) => updateSlideTextObjectStyle({ textShadow: e.target.checked }));
  document.getElementById("slidesInspBoxBgColor")?.addEventListener("input", (e) => setSlideTextObjectBackground({ type: "color", color: e.target.value }));
  document.getElementById("slidesInspBoxBgMediaBtn")?.addEventListener("click", () => {
    if (!activeSlideTextObjectId) return;
    chooseSlideObjectImage({ targetId: activeSlideTextObjectId, background: true });
  });
  document.getElementById("slidesInspBoxBgClearBtn")?.addEventListener("click", () => setSlideTextObjectBackground(null));
  document.getElementById("slidesInspPadding")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 0) updateSlideTextObjectStyle({ padding: n });
  });
  document.getElementById("slidesInspBorderRadius")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 0) updateSlideTextObjectStyle({ borderRadius: n });
  });
  document.getElementById("slidesInspBorderWidth")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    const color = document.getElementById("slidesInspBorderColor")?.value || "#ffffff";
    if (Number.isFinite(n) && n >= 0) updateSlideTextObjectStyle({ borderWidth: n, borderColor: color });
  });
  document.getElementById("slidesInspBorderColor")?.addEventListener("input", (e) => {
    updateSlideTextObjectStyle({ borderColor: e.target.value });
  });

  // Object Inspector image properties
  document.getElementById("slidesInspImageReplaceFileBtn")?.addEventListener("click", () => {
    if (activeSlideTextObjectId) chooseSlideObjectImage({ targetId: activeSlideTextObjectId });
  });
  document.getElementById("slidesInspImageReplaceMediaBtn")?.addEventListener("click", () => {
    if (activeSlideTextObjectId) chooseSlideObjectImage({ targetId: activeSlideTextObjectId, fromLibrary: true });
  });
  document.getElementById("slidesInspImageFit")?.addEventListener("change", (e) => setSlideImageObjectFit(e.target.value));
  document.getElementById("slidesInspImageRadius")?.addEventListener("input", (e) => {
    const obj = slideObjectById(currentPage(), activeSlideTextObjectId);
    const n = Number(e.target.value);
    if (!obj || obj.locked || obj.kind !== "image" || !Number.isFinite(n) || n < 0) return;
    recordSlideUndoForMutation("Set image corner radius");
    obj.image = { ...(obj.image || {}), radius: n };
    setDeckDirty(true);
    renderSlideCanvas();
    renderDeckPageStrip();
  });

  // Object Inspector shape properties
  document.getElementById("slidesInspShapeType")?.addEventListener("change", (e) => updateSlideShapeObject({ type: e.target.value }));
  document.getElementById("slidesInspShapeFill")?.addEventListener("input", (e) => updateSlideShapeObject({ fill: e.target.value }));
  document.getElementById("slidesInspShapeStrokeWidth")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 0) updateSlideShapeObject({ strokeWidth: n });
  });
  document.getElementById("slidesInspShapeStrokeColor")?.addEventListener("input", (e) => updateSlideShapeObject({ stroke: e.target.value }));
  document.getElementById("slidesInspShapeRadius")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 0) updateSlideShapeObject({ radius: n });
  });

  // Geometry inputs
  const updateGeom = (key, value) => {
    const obj = slideObjectById(currentPage(), activeSlideTextObjectId);
    const n = Number(value);
    if (!obj || obj.locked || !Number.isFinite(n)) return;
    recordSlideUndoForMutation("Edit object frame");
    if (key === "rotation") {
      if (n === 0) delete obj.rotation;
      else obj.rotation = n;
    } else {
      const f = normalizeSlideTextObjectFrame(obj.frame);
      f[key] = n / 100;
      obj.frame = clampFrame(f, 0.01);
    }
    setDeckDirty(true);
    renderSlideCanvas();
    renderDeckPageStrip();
  };
  document.getElementById("slidesInspFrameX")?.addEventListener("input", (e) => updateGeom("x", e.target.value));
  document.getElementById("slidesInspFrameY")?.addEventListener("input", (e) => updateGeom("y", e.target.value));
  document.getElementById("slidesInspFrameW")?.addEventListener("input", (e) => updateGeom("width", e.target.value));
  document.getElementById("slidesInspFrameH")?.addEventListener("input", (e) => updateGeom("height", e.target.value));
  document.getElementById("slidesInspRotation")?.addEventListener("input", (e) => updateGeom("rotation", e.target.value));
  document.getElementById("slidesInspOpacity")?.addEventListener("input", (e) => {
    const n = Number(e.target.value);
    if (!Number.isFinite(n)) return;
    const label = document.getElementById("slidesInspOpacityLabel");
    if (label) label.textContent = `${Math.round(n)}%`;
    setSlideObjectOpacity(n / 100);
  });
  document.getElementById("slidesInspLockBtn")?.addEventListener("click", () => toggleSlideObjectLocked());
  document.getElementById("slidesInspDuplicateObjBtn")?.addEventListener("click", () => {
    const obj = slideObjectById(currentPage(), activeSlideTextObjectId);
    if (obj) insertSlideObjectCopy(obj);
  });
  document.getElementById("slidesInspDeleteObjBtn")?.addEventListener("click", () => deleteSelectedSlideObjects());
}

function attachSlideCanvasInteractions() {
  const canvas = document.getElementById("slidesCanvas");
  if (!canvas || canvas.dataset.slideInteractionsInstalled === "1") return;
  canvas.dataset.slideInteractionsInstalled = "1";

  // Single delegated right-click handler on the canvas (never double-fires).
  canvas.addEventListener("contextmenu", showSlideCanvasContextMenu);

  // Empty-canvas click clears selection; drag starts marquee multi-selection.
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest?.(".slides-canvas-text-object")) return;
    if (editingSlideTextObjectId) exitSlideTextEdit();
    const marquee = document.getElementById("slidesCanvasMarquee");
    const rect = canvas.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;
    const move = (e) => {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!active && Math.hypot(dx, dy) < 6) return;
      active = true;
      if (marquee) {
        const left = Math.max(0, Math.min(startX, e.clientX) - rect.left);
        const top = Math.max(0, Math.min(startY, e.clientY) - rect.top);
        const width = Math.min(rect.width - left, Math.abs(dx));
        const height = Math.min(rect.height - top, Math.abs(dy));
        marquee.hidden = false;
        marquee.style.left = `${left}px`;
        marquee.style.top = `${top}px`;
        marquee.style.width = `${width}px`;
        marquee.style.height = `${height}px`;
      }
    };
    const up = (e) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (marquee) marquee.hidden = true;
      if (!active) {
        clearSlideObjectSelection();
        return;
      }
      const x1 = Math.min(startX, e.clientX) - rect.left;
      const y1 = Math.min(startY, e.clientY) - rect.top;
      const x2 = Math.max(startX, e.clientX) - rect.left;
      const y2 = Math.max(startY, e.clientY) - rect.top;
      const page = currentPage();
      const hits = orderedSlideObjects(page).filter((obj) => {
        if (!obj || obj.hidden) return false;
        const f = normalizeSlideTextObjectFrame(obj.frame);
        const ox1 = f.x * rect.width;
        const oy1 = f.y * rect.height;
        const ox2 = (f.x + f.width) * rect.width;
        const oy2 = (f.y + f.height) * rect.height;
        return ox1 < x2 && ox2 > x1 && oy1 < y2 && oy2 > y1;
      });
      selectedSlideObjectIds = new Set(hits.map((obj) => obj.id));
      activeSlideTextObjectId = hits.at(-1)?.id || null;
      syncSlideObjectDomClasses();
      renderSlideInspector();
      updateSlideStatusBar();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });

  // Claim editor commands before the operator's document-level live shortcuts.
  // The canvas can leave focus on body when selection changes or editing ends.
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || !isSlidesWorkspaceVisible()) return;
    if (slideContextMenu?.isOpen()) return;
    const target = event.target;
    if (target !== document.body && !target.closest?.("#slidesWorkspace")) return;
    if (target.closest?.("button, [popover], [role='menu']")) return;
    if (
      handleSlideEditorUndoRedoShortcut(event) ||
      handleSlideEditorClipboardShortcut(event) ||
      handleSlideEditorDeleteShortcut(event) ||
      handleSlideEditorPowerPointShortcut(event)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);

  bindSlideEditorToolbarAndInspector();
}

function updateCurrentSlideTransitionFromControls() {
  const page = currentPage();
  if (!page) return;
  recordSlideUndoForMutation("Change transition");
  const transition = readSlideTransitionControls(
    "slidesPageTransitionEffect",
    "slidesPageTransitionDuration",
    { allowInherit: true },
  );
  const override = normalizeItemSlideTransitionOverride(transition);
  if (override) {
    page.transition = override;
  } else {
    delete page.transition;
  }
  setDeckDirty(true);
  void syncActiveDeckPresentation().catch(console.error);
}

/* ── Show Now / Schedule ──────────────────────────────────── */

function buildDeckQueueEntryFromDeck(
  deck,
  { pageId = null, documentType = "deck" } = {},
) {
  if (!deck) return null;
  const isSongDocument = Boolean(
    documentType === SONG_DECK_DOCUMENT_TYPE ||
      deck.documentType === SONG_DECK_DOCUMENT_TYPE ||
      deck.type === SONG_DECK_DOCUMENT_TYPE,
  );
  if (isSongDocument) {
    return buildSongQueueEntryFromDeck({
      deck,
      render: {
        ...currentSongRenderState,
        ...deckDefaultRender(deck),
      },
      currentSectionId: pageId || deck.pages?.[0]?.id || null,
      sourceKind: "library",
    });
  }
  const transientSong = deckToTransientSong(deck);
  if (!transientSong) return null;
  const targetPageId = pageId || deck.pages?.[0]?.id || transientSong.sections[0]?.id || null;
  const page = findPage(deck, targetPageId);
  const overrides = pageRenderOverrides(page, deck);
  const render = { ...deckDefaultRender(deck), ...overrides };
  const entry = queueEntryFromSong({
    song: transientSong,
    render,
    currentSectionId: targetPageId,
  });
  const transitionOverride = normalizeItemSlideTransitionOverride(page?.transition);
  if (transitionOverride) entry.transition = transitionOverride;
  // Runtime rendering still uses the transient song snapshot, while project
  // identity and editor routing come from type/source/deckSnapshot.
  entry.type = "deck";
  entry.path = deckQueuePath(deck.id, targetPageId);
  entry.name = deck.title || "Slide Deck";
  entry.source = {
    kind: "deck",
    deckId: deck.id,
    pageId: targetPageId,
    songId: transientSong.id,
  };
  entry.deckSnapshot = normalizeSlideDeck(deck);
  return entry;
}

function buildDeckQueueEntry({ pageId = null } = {}) {
  if (!currentDeck) return null;
  return buildDeckQueueEntryFromDeck(currentDeck, {
    pageId: pageId || currentDeckPageId,
    documentType: currentDeckDocumentType,
  });
}

function syncCurrentDeckQueueItemSnapshot() {
  if (!currentDeck || !currentDeckPageId || !queueItemMatchesDeck(currentSongQueueItem, currentDeck)) {
    return null;
  }
  const existingItem = currentSongQueueItem;
  const preserved = {
    autoAdvance: existingItem.autoAdvance,
    cueStartTime: queueItemCueStartTime(existingItem),
    cueVolume: existingItem.cueVolume,
    loop: existingItem.loop,
  };
  const updated = buildDeckQueueEntry({ pageId: currentDeckPageId });
  if (!updated) return null;
  Object.assign(existingItem, updated);
  existingItem.autoAdvance = preserved.autoAdvance;
  existingItem.cueStartTime = queueItemSupportsCueStartTime(existingItem)
    ? preserved.cueStartTime
    : 0;
  if (preserved.cueVolume !== undefined) existingItem.cueVolume = preserved.cueVolume;
  if (preserved.loop !== undefined) existingItem.loop = preserved.loop;
  currentWorkspaceSongDeck = existingItem.deckSnapshot || normalizeSlideDeck(currentDeck);
  currentWorkspaceSong = existingItem.songSnapshot || deckToTransientSong(currentWorkspaceSongDeck);
  currentSongRenderState = mergeSongRenderState(DEFAULT_SONG_RENDER, existingItem.render || {});
  currentSongSectionId = currentDeckPageId;
  currentSongSequenceEntryId = updated.currentSequenceEntryId || updated.sequence?.currentSequenceEntryId || null;
  currentSongSlideId = updated.currentSlideId || updated.render?.currentSlideId || null;
  return existingItem;
}

async function syncActiveDeckPresentation() {
  const item = syncCurrentDeckQueueItemSnapshot();
  if (!item) return false;
  if (!isCurrentWorkspaceSongLive()) return false;
  return syncActiveScheduledSongPresentation();
}

function showCurrentDeckNow() {
  const deckOwner = currentDeck;
  const pageOwner = currentDeckPageId;
  const editRevision = deckEditRevision;
  return audiencePlaybackCoordinator.runShowNow(
    ["deck", deckOwner?.id ?? deckOwner, pageOwner, editRevision],
    ({ isCurrent }) => performShowCurrentDeckNow({ deckOwner, pageOwner, editRevision, isCurrent }),
  );
}

async function performShowCurrentDeckNow({
  deckOwner,
  pageOwner,
  editRevision,
  isCurrent,
}) {
  if (!deckOwner || currentDeck !== deckOwner) {
    showGnomeToast("Select a deck first");
    return false;
  }
  if (
    typeof hasAudienceOutputSelected === "function" &&
    !hasAudienceOutputSelected() &&
    !(await requestAudienceOutputDevice({ invoke }))
  ) {
    return false;
  }
  if (
    !isCurrent() ||
    currentDeck !== deckOwner ||
    currentDeckPageId !== pageOwner ||
    deckEditRevision !== editRevision
  ) {
    return false;
  }
  const entry = buildDeckQueueEntry({});
  if (!entry) return false;
  try {
    const started = await startSongAudienceOutput(entry, isCurrent);
    if (!started) {
      if (isCurrent()) showGnomeToast("No output started");
      return false;
    }
    if (
      isCurrent() &&
      currentDeck === deckOwner &&
      currentDeckPageId === pageOwner &&
      deckEditRevision === editRevision
    ) {
      currentWorkspaceSongDeck = entry.deckSnapshot || normalizeSlideDeck(deckOwner);
      currentWorkspaceSong = entry.songSnapshot;
      currentSongRenderState = mergeSongRenderState(DEFAULT_SONG_RENDER, entry.render || {});
      currentSongSectionId = entry.render?.currentSectionId || null;
      currentSongSequenceEntryId =
        entry.currentSequenceEntryId || entry.sequence?.currentSequenceEntryId || null;
      currentSongSlideId = entry.currentSlideId || entry.render?.currentSlideId || null;
      currentSongQueueItem = entry;
    }
    commitSongAudienceOutput(entry);
    return true;
  } catch (err) {
    if (!isCurrent()) return false;
    console.error("Failed to show deck:", err);
    showGnomeToast(`Failed to show deck: ${err.message || err}`);
    return false;
  }
}

function scheduleCurrentDeck() {
  if (!currentDeck) {
    showGnomeToast("Select a deck first");
    return Promise.resolve(false);
  }
  const deckOwner = currentDeck;
  const insertionKey = `workspace-deck:${deckOwner.id || deckOwner.title || "deck"}`;
  return scheduleInsertionCoalescer.run(insertionKey, async () => {
    if (currentDeck !== deckOwner) return false;
    const entry = buildDeckQueueEntry({});
    if (!entry) return false;
    invalidateQueueUndoToastAfterMutation();
    insertQueueEntriesAfterSelection([entry]);
    renderQueue();
    saveMediaFile();
    showGnomeToast(`Scheduled ${entry.name}`);
    return true;
  });
}

async function openSongEditor(song, opts = {}) {
  const drawer = document.getElementById("songEditorDrawer");
  if (!drawer) return false;
  if (songLyricsEditor?.dirty) closeSongEditor({ preserveDraft: true });
  const originalWorkspace = songLyricsEditorOriginal || {
    song: currentWorkspaceSong,
    deck: currentWorkspaceSongDeck,
    render: structuredClone(currentSongRenderState),
    sectionId: currentSongSectionId,
    sequenceEntryId: currentSongSequenceEntryId,
    slideId: currentSongSlideId,
  };

  const libraryIntentRequest = opts.libraryIntentRequest || null;
  if (libraryIntentRequest && !songLibraryIntentGate.isCurrent(libraryIntentRequest)) {
    return false;
  }
  songEditorSaveGate.invalidate();
  if (!libraryIntentRequest) {
    songLibraryIntentGate.invalidate();
    songWorkspaceLoadGate.invalidate();
  }
  const scheduledQueueItem = opts.resumeDraft ? (opts.draftQueueItem ?? null) : currentSongQueueItem;
  const openRequest = songEditorOpenGate.begin(song?.id || song || null);
  const stillOwnsOpen = () =>
    songEditorOpenGate.isCurrent(openRequest) &&
    currentSongQueueItem === scheduledQueueItem &&
    (!libraryIntentRequest || songLibraryIntentGate.isCurrent(libraryIntentRequest));

  let songToEdit = song || null;
  const scheduledQueueIndex = mediaQueue.indexOf(scheduledQueueItem);
  const scheduledSongId =
    scheduledQueueItem?.deckSnapshot?.id ||
    scheduledQueueItem?.songSnapshot?.id ||
    scheduledQueueItem?.source?.songId ||
    parseSongQueuePath(scheduledQueueItem?.path) ||
    null;
  const editingScheduledSnapshot = Boolean(
    scheduledQueueIndex >= 0 &&
    songToEdit?.id &&
    scheduledSongId === songToEdit.id,
  );
  if (songToEdit?.id && !opts.resumeDraft) {
    const exists = await checkIfSongInLibrary(songToEdit.id);
    if (!stillOwnsOpen()) return false;
    if (exists && !editingScheduledSnapshot) {
      try {
        songToEdit = await songsAPI.get(songToEdit.id);
        if (!stillOwnsOpen()) return false;
        currentWorkspaceSong = songToEdit;
        syncSongsMoveFolderSelect(songToEdit);
      } catch (err) {
        if (!stillOwnsOpen()) return false;
        console.error("Failed to load song for editing:", err);
        showGnomeToast("Failed to load song for editing");
        return false;
      }
    } else if (!exists) {
      console.warn("Song not found in library, editing local/schedule snapshot instead");
      currentWorkspaceSong = songToEdit;
      syncSongsMoveFolderSelect(songToEdit, false);
    } else {
      // A scheduled song owns a project-local deck snapshot and theme
      // overrides. Replacing it with the library row here discards prior
      // WYSIWYG edits every time the editor is reopened.
      currentWorkspaceSongDeck = isSlideDeckDocument(songToEdit)
        ? normalizeSlideDeck(songToEdit)
        : currentWorkspaceSongDeck;
      currentWorkspaceSong = transientSongFromSongDocument(songToEdit);
      syncSongsMoveFolderSelect(songToEdit, true);
    }
  }

  if (!songToEdit) {
    currentSongRenderState = { ...DEFAULT_SONG_RENDER };
    const blankSong = normalizeToSongAST({
      schema: "ems.song.v1",
      id: `song_${crypto.randomUUID()}`,
      title: "Untitled Song",
      metadata: { authors: [], copyright: "", ccliNumber: null, oneLicense: null },
      sections: [
        {
          id: `sec_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
          kind: "verse",
          label: "Verse 1",
          blocks: textToSegmentsBlocks(""),
        },
      ],
      playOrder: [],
    });
    songToEdit = songAstToDeck(blankSong, { documentType: SONG_DECK_DOCUMENT_TYPE });
  }

  // The selected document owns its styles, never the previously previewed song.
  const editorRender = opts.resumeDraft && opts.draftRender
    ? structuredClone(opts.draftRender)
    : songRenderStateFromSongDocument(songToEdit);
  let songDeck = songDeckDocumentFromSongDocument(songToEdit, editorRender);
  if (!songDeck) {
    showGnomeToast("Could not open song editor");
    return false;
  }
  const queueIndex = scheduledQueueIndex;
  const editingScheduledItem = queueIndex >= 0 && (
    currentSongQueueItem?.source?.songId === songDeck.id ||
    currentSongQueueItem?.deckSnapshot?.id === songDeck.id ||
    currentSongQueueItem?.songSnapshot?.id === songDeck.id ||
    parseSongQueuePath(currentSongQueueItem?.path) === songDeck.id
  );
  currentSongThemeEditingContext = null;
  if (editingScheduledItem) {
    const outputSize = selectedBiblePreviewOutputSize("dspSelct");
    const resolvedTheme = resolvedThemeForItem(currentSongQueueItem, "song", "audience", outputSize);
    if (resolvedTheme) {
      const selected = itemThemeForRole(currentSongQueueItem, "audience");
      currentSongThemeEditingContext = {
        queueItem: currentSongQueueItem,
        theme: selected.theme || appliedPresentationTheme,
        baseProfile: resolvedTheme,
      };
    }
  }
  currentEditingSongId = songDeck.id;
  songLyricsEditor?.dispose();
  songLyricsEditor = null;
  songLyricsEditorOriginal = originalWorkspace;
  songLyricsEditorQueueItem = editingScheduledItem ? scheduledQueueItem : null;
  songEditorRevision += 1;
  songEditorSaveGate.invalidate();
  currentWorkspaceSongDeck = songDeck;
  currentWorkspaceSong = deckToTransientSong(songDeck);
  currentSongRenderState = editorRender;
  currentSongSectionId =
    currentSongSectionId && findPage(songDeck, currentSongSectionId)
      ? currentSongSectionId
      : songDeck.pages?.[0]?.id || null;
  // Songs and decks share the slide-document backend, but the operator
  // editors stay separate: songs use the lyric WYSIWYG drawer, decks use
  // the object canvas in the Slides workspace.
  showSongsWorkspace();
  if (typeof closeSongSlidesOverview === "function") closeSongSlidesOverview({ restoreFocus: false });
  const launcher = document.getElementById("songsLauncher");
  const slide = document.getElementById("songsPreviewSlide");
  if (launcher) launcher.hidden = true;
  if (slide) slide.hidden = true;
  drawer.removeAttribute("hidden");
  if (typeof syncSongSlidesOverview === "function") syncSongSlidesOverview();

  const titleInput = document.getElementById("songEditorTitle");
  const authorInput = document.getElementById("songEditorAuthor");
  const folderInput = document.getElementById("songEditorFolder");
  const numberInput = document.getElementById("songEditorNumber");
  const textarea = document.getElementById("songEditorTextarea");

  songEditorInitialFolderId = songToEdit?.folderId || null;
  syncSongEditorFolderOptions(songEditorInitialFolderId || "");

  // Initialize visual editor state
  if (!isSlideDeckDocument(songToEdit)) {
    // Library ASTs can contain translations/annotations absent from deck text objects.
    currentWorkspaceSong = normalizeToSongAST(songToEdit);
  }
  songEditorSections = structuredClone(currentWorkspaceSong?.sections || []);
  if (songEditorSections.length === 0) {
    songEditorSections.push({
      id: `sec_${crypto.randomUUID().slice(0, 8)}`,
      kind: "verse",
      number: 1,
      label: "Verse 1",
      blocks: []
    });
  }
  songEditorActiveIndex = 0;

  // Set default tab to "Slides"
  document.getElementById("songEditorTabSlidesBtn")?.classList.add("active");
  document.getElementById("songEditorTabPropsBtn")?.classList.remove("active");
  document.getElementById("songEditorTabSlides")?.removeAttribute("style");
  document.getElementById("songEditorTabProps")?.setAttribute("style", "display: none;");

  // Set Header Title
  const headerTitle = document.getElementById("songEditorHeaderTitle");
  if (headerTitle) {
    headerTitle.textContent = songToEdit ? `Edit: ${songToEdit.title}` : "New Song";
  }

  if (songToEdit) {
    currentEditingSongId = songToEdit.id;
    titleInput.value = songToEdit.title || "";
    if (numberInput) {
      numberInput.value =
        Number.isFinite(songToEdit.songNumber) && songToEdit.songNumber > 0
          ? String(songToEdit.songNumber)
          : "";
    }
    authorInput.value = currentWorkspaceSong.metadata?.authors?.join(", ") || "";
    if (folderInput) folderInput.value = songToEdit.folderId || "";
    textarea.value = songEditorTextFromSections(songEditorSections);
    syncSongEditorRenderControls(currentSongRenderState);
  } else {
    currentEditingSongId = null;
    titleInput.value = "";
    if (numberInput) numberInput.value = "";
    authorInput.value = "";
    if (folderInput) {
      folderInput.value =
        songFoldersCache.find(folder => !folder.virtual && folder.id === currentSongFolderFilter)?.id ?? "";
    }
    textarea.value = "";
    currentSongRenderState = { ...DEFAULT_SONG_RENDER };
    syncSongEditorRenderControls();
    syncSongEditorWorkspaceStyles();
  }

  const textBox = document.getElementById("songEditorTextBox");
  if (textBox) {
    const pos = currentSongRenderState.textBoxPosition || { left: "10%", top: "10%", width: "80%", height: "80%" };
    textBox.style.left = pos.left;
    textBox.style.top = pos.top;
    textBox.style.width = pos.width;
    textBox.style.height = pos.height;
  }
  syncSongEditorWorkspaceStyles();

  songLyricsEditor = createSongLyricsEditor({
    root: drawer,
    song: { ...currentWorkspaceSong, sections: songEditorSections },
    getRender: () => currentSongRenderState,
    resolvePreviewItem: (item) => {
      item.itemTheme = songLyricsEditorQueueItem?.itemTheme;
      return songItemForAudienceResolution(item);
    },
    onChange: (draft) => {
      Object.assign(currentWorkspaceSong, draft);
      songEditorSections = draft.sections;
      textarea.value = document.getElementById("songLyricsDocument").value;
      markSongEditorChanged();
      syncCurrentWorkspaceSongDefaultRender();
      if (songLyricsEditor) {
        songLyricsEditor.dirty = true;
        if (document.getElementById("immediateLyrics")?.checked) void syncActiveScheduledSongPresentation().catch(console.error);
      }
    },
  });
  return true;
}

async function checkIfSongInLibrary(songId) {
  if (!songId) return false;
  try {
    const results = await songsAPI.search("", { all: true });
    return results.some(song => song.id === songId);
  } catch (err) {
    return false;
  }
}

function reconcileSongQueueEntryInPlace(item, updatedEntry) {
  if (!item || !updatedEntry) return item;
  const preserved = {};
  for (const key of ["id", "autoAdvance", "cueStartTime", "cueVolume", "loop", "itemTheme", ...SCHEDULE_NOTE_FIELDS]) {
    if (Object.prototype.hasOwnProperty.call(item, key)) preserved[key] = item[key];
  }
  for (const key of Object.keys(item)) {
    if (!Object.prototype.hasOwnProperty.call(updatedEntry, key)) delete item[key];
  }
  Object.assign(item, updatedEntry, preserved);
  return item;
}

async function updateScheduleSongsWithUpdatedSong(song, opts = {}) {
  const applyTransitionOverride = opts.applyTransitionOverride === true;
  const render = opts.render
    ? structuredClone(opts.render)
    : structuredClone(currentSongRenderState);
  const currentSectionId = opts.currentSectionId ?? currentSongSectionId;
  const songDeck = songDeckDocumentFromSongDocument(song, render);
  const songId = songDeck?.id || song?.id;
  const previousSongId = opts.previousSongId || null;
  let updatedCount = 0;
  for (let i = 0; i < mediaQueue.length; i++) {
    const item = mediaQueue[i];
    if (
      item.type === "song" &&
      [songId, previousSongId].filter(Boolean).some(
        (candidateId) =>
          item.source?.songId === candidateId ||
          item.deckSnapshot?.id === candidateId ||
          parseSongQueuePath(item.path) === candidateId,
      )
    ) {
      const updatedEntry = buildSongQueueEntryFromDeck({
        deck: songDeck,
        render,
        currentSectionId: item.render?.currentSectionId || currentSectionId,
      });
      if (!updatedEntry) continue;
      updatedEntry.autoAdvance = item.autoAdvance;
      updatedEntry.cueStartTime = queueItemCueStartTime(item);
      if (!applyTransitionOverride && !updatedEntry.transition && item.transition &&
          !findPage(item.deckSnapshot, item.source?.pageId)?.transition) {
        updatedEntry.transition = item.transition;
      }
      // Queue entries are observed by the live-output and editor controllers.
      // Reconcile the saved snapshot in place and retain item-local controls
      // (including theme overrides) so an editor save cannot detach an owner
      // or reset per-schedule settings.
      reconcileSongQueueEntryInPlace(item, updatedEntry);
      updatedCount++;
    }
  }
  if (updatedCount > 0) {
    invalidateQueueUndoToastAfterMutation();
    renderQueue();
    saveMediaFile();
  }
}

function updateScheduleDecksWithUpdatedDeck(deck, opts = {}) {
  const deckId = deck?.id;
  if (!deckId) return 0;
  const matchingDeckIds = new Set(
    [deckId, opts.previousDeckId].filter(Boolean),
  );
  const currentPageId = opts.currentPageId || deck.pages?.[0]?.id || null;
  let updatedCount = 0;
  for (const item of mediaQueue) {
    if (!isQueueItemDeck(item) || !matchingDeckIds.has(queueItemDeckId(item))) continue;
    const updatedEntry = buildDeckQueueEntryFromDeck(deck, {
      pageId: item.source?.pageId || item.render?.currentSectionId || currentPageId,
      documentType: "deck",
    });
    if (!updatedEntry) continue;
    reconcileSongQueueEntryInPlace(item, updatedEntry);
    updatedCount += 1;
  }
  if (updatedCount > 0) {
    invalidateQueueUndoToastAfterMutation();
    renderQueue();
    saveMediaFile();
  }
  return updatedCount;
}

async function saveSongEditor() {
  if (songEditorLibrarySaveInFlight) return false;
  if (songLyricsEditor && !songLyricsEditor.flush()) return false;
  songEditorLibrarySaveInFlight = true;
  try {
  const titleInput = document.getElementById("songEditorTitle");
  const authorInput = document.getElementById("songEditorAuthor");
  const folderInput = document.getElementById("songEditorFolder");
  const numberInput = document.getElementById("songEditorNumber");
  const textarea = document.getElementById("songEditorTextarea");

  const title = titleInput.value.trim() || "Untitled Song";
  const authorText = authorInput.value.trim();
  const folderId = folderInput?.value?.trim() || null;
  const numberRaw = numberInput?.value?.trim() || "";
  const parsedNumber = numberRaw ? Number.parseInt(numberRaw, 10) : null;
  const songNumber = Number.isFinite(parsedNumber) && parsedNumber > 0 ? parsedNumber : null;
  currentSongRenderState = flushSongEditorStateForSave();
  const editorOwner = currentWorkspaceSong;
  const editingSongId = currentEditingSongId;
  const editorRevision = songEditorRevision;
  const folderChanged = folderId !== songEditorInitialFolderId;
  const saveRequest = songEditorSaveGate.begin(editorOwner);
  const renderSnapshot = structuredClone(currentSongRenderState);
  const sectionIdSnapshot = currentSongSectionId;
  const stillOwnsEditor = () =>
    songEditorSaveGate.owns(saveRequest, currentWorkspaceSong) &&
    currentWorkspaceSong === editorOwner &&
    currentEditingSongId === editingSongId &&
    songEditorRevision === editorRevision;
  const sections = normalizeToSongAST({
    id: editingSongId || "editor_song",
    title,
    metadata: {},
    sections: songEditorSections,
  })?.sections || [];

  const song = {
    ...structuredClone(editorOwner || {}),
    schema: "ems.song.v1",
    id: editingSongId || `song_${crypto.randomUUID()}`,
    title,
    folderId,
    songNumber: songNumber || undefined,
    metadata: {
      ...structuredClone(editorOwner?.metadata || {}),
      authors: authorText ? authorText.split(",").map((a) => a.trim()).filter(Boolean) : [],
      copyright: songLyricsEditor ? editorOwner.metadata.copyright : renderSnapshot.copyright || "",
      ccliNumber: songLyricsEditor ? editorOwner.metadata.ccliNumber : renderSnapshot.ccliNumber || null,
      oneLicense: renderSnapshot.oneLicense || null,
      meter: editorOwner?.metadata?.meter || editorOwner?.metadata?.hymnal?.meter || "",
    },
    sections,
    playOrder: songLyricsEditor
      ? structuredClone(editorOwner?.playOrder || [])
      : reconcileSongPlayOrder(editorOwner?.playOrder, sections),
    defaultRender: {
      ...songDefaultRenderFromRender(renderSnapshot),
    },
  };
  const libraryDocument = songLyricsEditor ? song : songDeckDocumentFromSongDocument(song, renderSnapshot);

  try {
    let saved = await songsAPI.save(libraryDocument);
    if (folderChanged && saved?.id && (saved.folderId || null) !== folderId) {
      saved = await songsAPI.moveToFolder(saved.id, folderId);
    }
    const savedDocument = saved || libraryDocument;
    if (stillOwnsEditor()) await syncActiveScheduledSongPresentation();

    const searchInput = document.getElementById("songsSearchInput");
    await refreshSongFolders();
    if (searchInput) await refreshSongsBrowser(searchInput.value);
    if (!stillOwnsEditor()) return true;
    closeSongEditor();
    await loadSongIntoWorkspace(savedDocument, { render: renderSnapshot, isSaveReload: true });
    showGnomeToast(`Saved “${title}” to the song library`);
    return true;
  } catch (err) {
    console.error("Failed to save song:", err);
    if (stillOwnsEditor()) {
      await showRendererAlert("Failed to save song", {
        title: "Save failed",
        detail: err.message || String(err),
        type: "error",
      });
    }
    return false;
  }
  } finally {
    songEditorLibrarySaveInFlight = false;
  }
}

async function saveSongToSchedule() {
  if (songLyricsEditor && !songLyricsEditor.flush()) return false;
  const scheduleTarget = songLyricsEditorQueueItem;
  const titleInput = document.getElementById("songEditorTitle");
  const authorInput = document.getElementById("songEditorAuthor");
  const folderInput = document.getElementById("songEditorFolder");
  const numberInput = document.getElementById("songEditorNumber");
  const textarea = document.getElementById("songEditorTextarea");

  const title = titleInput.value.trim() || "Untitled Song";
  const authorText = authorInput.value.trim();
  const folderId = folderInput?.value?.trim() || null;
  const numberRaw = numberInput?.value?.trim() || "";
  const parsedNumber = numberRaw ? Number.parseInt(numberRaw, 10) : null;
  const songNumber = Number.isFinite(parsedNumber) && parsedNumber > 0 ? parsedNumber : null;
  currentSongRenderState = flushSongEditorStateForSave();
  const editorOwner = currentWorkspaceSong;
  const editingSongId = currentEditingSongId;
  const editorRevision = songEditorRevision;
  const saveRequest = songEditorSaveGate.begin(editorOwner);
  const renderSnapshot = structuredClone(currentSongRenderState);
  const sectionIdSnapshot = currentSongSectionId;
  const editorSectionsSnapshot = structuredClone(songEditorSections);
  const stillOwnsEditor = () =>
    songEditorSaveGate.owns(saveRequest, currentWorkspaceSong) &&
    currentWorkspaceSong === editorOwner &&
    currentEditingSongId === editingSongId &&
    songEditorRevision === editorRevision;

  // Coalesce repeated clicks before either request is allowed to mutate the
  // schedule. The latest gate owner is the only request that proceeds.
  await Promise.resolve();
  if (!stillOwnsEditor()) return false;
  const sections = normalizeToSongAST({
    id: editingSongId || "editor_song",
    title,
    metadata: {},
    sections: editorSectionsSnapshot,
  })?.sections || [];

  const songId = editingSongId || `song_${crypto.randomUUID()}`;
  currentEditingSongId = songId;

  const song = {
    ...structuredClone(editorOwner || {}),
    schema: "ems.song.v1",
    id: songId,
    title,
    folderId,
    songNumber: songNumber || undefined,
    metadata: {
      ...structuredClone(editorOwner?.metadata || {}),
      authors: authorText ? authorText.split(",").map((a) => a.trim()).filter(Boolean) : [],
      copyright: songLyricsEditor ? editorOwner.metadata.copyright : renderSnapshot.copyright || "",
      ccliNumber: songLyricsEditor ? editorOwner.metadata.ccliNumber : renderSnapshot.ccliNumber || null,
      oneLicense: renderSnapshot.oneLicense || null,
      meter: editorOwner?.metadata?.meter || editorOwner?.metadata?.hymnal?.meter || "",
    },
    sections,
    playOrder: songLyricsEditor
      ? structuredClone(editorOwner?.playOrder || [])
      : reconcileSongPlayOrder(editorOwner?.playOrder, sections),
    defaultRender: {
      ...songDefaultRenderFromRender(renderSnapshot),
    },
  };

  const songDeck = songDeckDocumentFromSongDocument(song, renderSnapshot);
  const entry = buildSongQueueEntryFromDeck({
    deck: songDeck,
    render: renderSnapshot,
    currentSectionId: sectionIdSnapshot,
  });
  if (!entry) return false;

  invalidateQueueUndoToastAfterMutation();
  let updatedCount = 0;
  for (let i = 0; i < mediaQueue.length; i++) {
    const item = mediaQueue[i];
    if (
      item.type === "song" && item === scheduleTarget
    ) {
      const updatedEntry = buildSongQueueEntryFromDeck({
        deck: songDeck,
        render: renderSnapshot,
        currentSectionId: item.render?.currentSectionId || sectionIdSnapshot,
      });
      if (!updatedEntry) continue;
      updatedEntry.autoAdvance = item.autoAdvance;
      updatedEntry.cueStartTime = queueItemCueStartTime(item);
      reconcileSongQueueEntryInPlace(item, updatedEntry);
      updatedCount++;
    }
  }

  if (updatedCount > 0) {
    showGnomeToast(`Updated ${entry.name} in schedule`);
  } else {
    insertQueueEntriesAfterSelection([entry]);
    showGnomeToast(`Scheduled ${entry.name}`);
  }

  closeSongEditor();
  currentWorkspaceSongDeck = songDeck;
  currentWorkspaceSong = deckToTransientSong(songDeck);
  await loadSongIntoWorkspace(songDeck, { render: renderSnapshot, isSaveReload: true });

  renderQueue();
  saveMediaFile();
  if (document.getElementById("immediateLyrics")?.checked) await syncActiveScheduledSongPresentation();
  return true;
}

async function deleteSongFromLibrary(songId = currentWorkspaceSong?.id) {
  const id = typeof songId === "string" ? songId.trim() : "";
  if (!id) {
    showGnomeToast("Select a song to delete");
    return false;
  }

  const title = currentWorkspaceSong?.id === id
    ? currentWorkspaceSong.title
    : id;
  const workspaceOwner = currentWorkspaceSong;
  const libraryIntentRevision = songLibraryIntentGate.currentRevision();
  const accepted = await showRendererConfirm(
    `Delete "${title}" from the song library?`,
    {
      title: "Delete song?",
      detail: "Scheduled project copies will not be removed.",
      confirmLabel: "Delete",
      type: "warning",
    },
  );
  if (!accepted) return false;

  try {
    await songsAPI.delete(id);
    if (
      currentWorkspaceSong === workspaceOwner &&
      currentWorkspaceSong?.id === id &&
      songLibraryIntentGate.currentRevision() === libraryIntentRevision
    ) {
      await loadSongIntoWorkspace(null);
      const launcher = document.getElementById("songsLauncher");
      const slide = document.getElementById("songsPreviewSlide");
      if (launcher) launcher.hidden = false;
      if (slide) slide.hidden = true;
    }
    const searchInput = document.getElementById("songsSearchInput");
    await refreshSongFolders();
    await refreshSongsBrowser(searchInput?.value || "");
    showGnomeToast(`Deleted ${title}`);
    return true;
  } catch (err) {
    console.error("Failed to delete song:", err);
    showGnomeToast(`Delete failed: ${err.message}`);
    return false;
  }
}

function renderStateForLibrarySong(song) {
  return mergeSongRenderState(songRenderStateFromSongDocument(song), {
    copyright: song?.metadata?.copyright || "",
    ccliNumber: song?.metadata?.ccliNumber || null,
    oneLicense: song?.metadata?.oneLicense || null,
  });
}

async function loadFullLibrarySong(songSummary) {
  if (songSummary?.sections?.length || isSlideDeckDocument(songSummary)) return songSummary;
  return songsAPI.get(songSummary.id);
}

async function activateSongFromLibrary(songSummary, { openEditor = false } = {}) {
  const request = songLibraryIntentGate.begin(songSummary?.id || songSummary);
  songEditorSaveGate.invalidate();
  songWorkspaceLoadGate.invalidate();
  songEditorOpenGate.invalidate();
  try {
    const fullSong = await loadFullLibrarySong(songSummary);
    if (!songLibraryIntentGate.isCurrent(request)) return null;
    const render = renderStateForLibrarySong(fullSong);
    const loaded = await loadSongIntoWorkspace(fullSong, {
      render,
      queueItem: null,
      libraryIntentRequest: request,
    });
    if (!loaded || !songLibraryIntentGate.isCurrent(request)) return null;
    document.querySelectorAll(".songs-list-item").forEach((el) => {
      el.classList.toggle("is-selected", el.dataset.songId === fullSong.id);
    });
    if (openEditor) {
      await openSongEditor(fullSong, { libraryIntentRequest: request });
    }
    return fullSong;
  } catch (err) {
    if (!songLibraryIntentGate.isCurrent(request)) return null;
    console.error("Failed to load song details:", err);
    showGnomeToast("Failed to load song");
    return null;
  }
}

async function scheduleSongFromLibrary(songSummary) {
  const insertionKey = `library-song:${songSummary?.id || songSummary?.title || "song"}`;
  return scheduleInsertionCoalescer.run(insertionKey, async () => {
    const insertionPoint = captureQueueInsertionPointAfterSelection();
    try {
      const song = await loadFullLibrarySong(songSummary);
      const entry = buildSongQueueEntryFromDeck({
        deck: song,
        render: renderStateForLibrarySong(song),
      });
      if (!entry || insertQueueEntriesAfterSelection([entry], insertionPoint) < 0) return false;
      invalidateQueueUndoToastAfterMutation();
      renderQueue();
      saveMediaFile();
      showGnomeToast(`Scheduled ${entry.name}`);
      return true;
    } catch (err) {
      if (mediaQueue !== insertionPoint.queue) return false;
      console.error("Failed to schedule song:", err);
      showGnomeToast("Failed to schedule song");
      return false;
    }
  });
}

async function showSongFromLibraryNow(songSummary) {
  return audiencePlaybackCoordinator.runShowNow(
    ["library-song", songSummary?.id ?? songSummary],
    ({ isCurrent }) => performShowLibrarySongNow(songSummary, isCurrent),
  );
}

async function performShowLibrarySongNow(songSummary, isCurrent) {
  const request = songLibraryIntentGate.begin(songSummary?.id || songSummary);
  const ownsSelection = () => isCurrent() && songLibraryIntentGate.isCurrent(request);
  songWorkspaceLoadGate.invalidate();
  songEditorOpenGate.invalidate();
  try {
    const song = await loadFullLibrarySong(songSummary);
    if (!ownsSelection()) return false;
    const render = renderStateForLibrarySong(song);
    const loaded = await loadSongIntoWorkspace(song, {
      render,
      queueItem: null,
      libraryIntentRequest: request,
      isCurrent,
    });
    if (!loaded || !ownsSelection()) return false;
    document.querySelectorAll(".songs-list-item").forEach((el) => {
      el.classList.toggle("is-selected", el.dataset.songId === song.id);
    });
    return performShowSongTextNow({
      songOwner: currentWorkspaceSong,
      deckOwner: currentWorkspaceSongDeck,
      isCurrent: ownsSelection,
    });
  } catch (err) {
    if (!ownsSelection()) return false;
    console.error("Failed to show song:", err);
    showGnomeToast("Failed to show song");
    return false;
  }
}

function hideSongContextMenu() {
  document.getElementById("songContextMenu")?.setAttribute("hidden", "");
}

function buildSongContextMenuMarkup() {
  const folderItems = [
    `<button type="button" role="menuitem" data-song-action="move" data-folder-id="${SONG_FOLDER_UNFILED}">Default</button>`,
    ...songFoldersCache.filter(folder => !folder.virtual).map(
      (folder) =>
        `<button type="button" role="menuitem" data-song-action="move" data-folder-id="${escapeHtml(folder.id)}">${escapeHtml(folder.name)}</button>`,
    ),
  ].join("");
  return `
    <button type="button" role="menuitem" data-song-action="edit">Open Editor</button>
    <button type="button" role="menuitem" data-song-action="schedule">Add to Schedule</button>
    <button type="button" role="menuitem" data-song-action="show">Take Live</button>
    <div class="song-context-menu__separator" role="separator"></div>
    <div class="song-context-menu__submenu-host">
      <button type="button" class="song-context-menu__submenu-trigger" aria-haspopup="true" aria-expanded="false">Move to Folder…</button>
      <div class="song-context-menu__submenu" role="menu">${folderItems}</div>
    </div>
    <div class="song-context-menu__separator" role="separator"></div>
    <button type="button" role="menuitem" data-song-action="delete" class="song-context-menu__destructive">Delete</button>
  `;
}

function ensureSongContextMenu() {
  let menu = document.getElementById("songContextMenu");
  if (menu) return menu;

  menu = document.createElement("div");
  menu.id = "songContextMenu";
  menu.className = "song-context-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;

  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const moveBtn = event.target.closest("[data-song-action='move']");
    if (moveBtn) {
      const song = menu._targetSong;
      hideSongContextMenu();
      if (!song?.id) return;
      const folderId =
        moveBtn.getAttribute("data-folder-id") === SONG_FOLDER_UNFILED
          ? null
          : moveBtn.getAttribute("data-folder-id");
      void songsAPI
        .moveToFolder(song.id, folderId)
        .then(async (updated) => {
          if (updated && currentWorkspaceSong?.id === song.id) {
            currentWorkspaceSong = updated;
          } else if (currentWorkspaceSong?.id === song.id) {
            currentWorkspaceSong.folderId = folderId;
          }
          syncSongsMoveFolderSelect(currentWorkspaceSong);
          await refreshSongFolders();
          const searchInput = document.getElementById("songsSearchInput");
          await refreshSongsBrowser(searchInput?.value || "");
          showGnomeToast("Song moved");
        })
        .catch((err) => {
          console.error("Failed to move song:", err);
          showGnomeToast("Failed to move song");
        });
      return;
    }

    const button = event.target.closest("[data-song-action]");
    if (!button) return;
    const song = menu._targetSong;
    const action = button.getAttribute("data-song-action");
    hideSongContextMenu();
    if (!song) return;
    if (action === "edit") {
      void activateSongFromLibrary(song, { openEditor: true }).catch(console.error);
    } else if (action === "schedule") {
      void scheduleSongFromLibrary(song).catch(console.error);
    } else if (action === "show") {
      void showSongFromLibraryNow(song).catch(console.error);
    } else if (action === "delete") {
      void deleteSongFromLibrary(song.id).catch(console.error);
    }
  });

  document.body.appendChild(menu);
  if (document.body.dataset.songContextMenuBound !== "1") {
    document.body.dataset.songContextMenuBound = "1";
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target.closest?.("#songContextMenu")) return;
        hideSongContextMenu();
      },
      true,
    );
    window.addEventListener("resize", hideSongContextMenu);
    window.addEventListener("scroll", hideSongContextMenu, true);
  }
  return menu;
}

function showSongContextMenu(event, song) {
  event.preventDefault();
  event.stopPropagation();
  const menu = ensureSongContextMenu();
  menu.innerHTML = buildSongContextMenuMarkup();
  menu._targetSong = song;
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const menuRect = menu.getBoundingClientRect();
  const left = Math.max(
    8,
    Math.min(event.clientX, window.innerWidth - menuRect.width - 8),
  );
  const top = Math.max(
    8,
    Math.min(event.clientY, window.innerHeight - menuRect.height - 8),
  );
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function songsBrowserIsLoaded() {
  const list = document.getElementById("songsList");
  const folderList = document.getElementById("songsFolderList");
  return Boolean(
    list &&
    loadedSongBrowserLists.has(list) &&
    (!folderList || loadedSongFolderLists.has(folderList)),
  );
}

function syncSelectedSongListItem() {
  const selectedId = currentWorkspaceSong?.id || null;
  document.querySelectorAll("#songsList .songs-list-item").forEach((el) => {
    el.classList.toggle("is-selected", Boolean(selectedId && el.dataset.songId === selectedId));
  });
}

function songLibraryFailure(list, unavailable = false) {
  if (!list) return;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Retry";
  retry.onclick = () => void ensureSongsBrowserLoaded({ force: true });
  list.innerHTML = unavailable ? "Song library unavailable. " : "Could not load songs. ";
  list.appendChild(retry);
  loadedSongBrowserLists.delete(list);
}

async function ensureSongsBrowserLoaded({ force = false } = {}) {
  if (!songsAPI) {
    songLibraryFailure(document.getElementById("songsList"), true);
    return false;
  }
  if (!force && songsBrowserIsLoaded()) {
    syncSelectedSongListItem();
    return true;
  }
  if (!force && songsBrowserLoadPromise) {
    return songsBrowserLoadPromise;
  }
  const loadRequest = songBrowserLoadGate.begin();
  let settled = false;
  const run = (async () => {
    const queryRevisionAtStart = songLibraryQueryGate.currentRevision();
    const list = document.getElementById("songsList");
    const wasLoaded = songsBrowserIsLoaded();
    try {
      if (!wasLoaded && list && !list.querySelector?.(".songs-list-item")) {
        list.innerHTML = '<span class="list-placeholder-title">Loading songs…</span>';
      }
      if (typeof songsAPI.waitForReady === "function") {
        await songsAPI.waitForReady();
      }
      if (!songBrowserLoadGate.isCurrent(loadRequest)) return false;
      const foldersLoaded = await refreshSongFolders();
      if (!songBrowserLoadGate.isCurrent(loadRequest)) return false;
      if (songLibraryQueryGate.currentRevision() !== queryRevisionAtStart) {
        syncSelectedSongListItem();
        return songsBrowserIsLoaded();
      }
      const searchInput = document.getElementById("songsSearchInput");
      const browserLoaded = await refreshSongsBrowser(searchInput?.value || "");
      if (
        songBrowserLoadGate.isCurrent(loadRequest) &&
        !browserLoaded &&
        !songsBrowserIsLoaded() &&
        list &&
        !list.querySelector?.(".songs-list-item")
      ) {
        songLibraryFailure(list);
      }
      return Boolean(foldersLoaded && browserLoaded);
    } catch (err) {
      console.error("Failed to load songs browser:", err);
      const currentList = document.getElementById("songsList");
      if (
        songBrowserLoadGate.isCurrent(loadRequest) &&
        !songsBrowserIsLoaded() &&
        currentList &&
        !currentList.querySelector?.(".songs-list-item")
      ) {
        songLibraryFailure(currentList, true);
      }
      return false;
    } finally {
      settled = true;
      if (songBrowserLoadGate.isCurrent(loadRequest)) {
        songsBrowserLoadPromise = null;
      }
    }
  })();
  songsBrowserLoadPromise = settled ? null : run;
  return run;
}

async function refreshSongsBrowser(query = "", prefetchedResults = null, phase = "") {
  const trimmedQuery = String(query || "").trim();
  const searchOptions = songSearchOptionsForCurrentFolder();
  const interaction = songLibraryInteraction;
  const request = songLibraryQueryGate.begin({ query: trimmedQuery, options: searchOptions });
  if (songLibraryRefineTimer !== null && typeof clearTimeout === "function") {
    clearTimeout(songLibraryRefineTimer);
    songLibraryRefineTimer = null;
  }
  try {
    const results = asSongArray(prefetchedResults ?? await songsAPI.search(trimmedQuery, {
      ...searchOptions,
      lexicalOnly: phase === "typing",
      interactive: phase === "refine",
    }));
    if (!songLibraryQueryGate.isCurrent(request)) return false;
    if (phase === "refine" && interaction !== songLibraryInteraction) return false;
    const list = document.getElementById("songsList");
    if (!list) return false;
    // Show keyword matches as the operator types. Refine only the latest query.
    const refineAfterTyping = phase === "typing" && trimmedQuery.length >= 3 && !/^#?\s*\d+$/.test(trimmedQuery);
    if (refineAfterTyping) {
      songLibraryRefineTimer = setTimeout(() => {
        songLibraryRefineTimer = null;
        if (songLibraryQueryGate.isCurrent(request) && interaction === songLibraryInteraction) {
          void refreshSongsBrowser(trimmedQuery, null, "refine");
        }
      }, 180);
    }

    if (!list._delegationInitialized) {
      list._delegationInitialized = true;

      // Rows are reused by position. Keep a refinement from changing the
      // identity of a row while the operator clicks, focuses or drags it.
      const preserveResult = (event) => {
        if (event.target.closest(".songs-list-item")) songLibraryInteraction++;
      };
      list.addEventListener("pointerdown", preserveResult);
      list.addEventListener("focusin", preserveResult);
      list.addEventListener("click", async (event) => {
        const deleteBtn = event.target.closest(".songs-list-item__delete");
        if (deleteBtn) {
          event.stopPropagation();
          const row = deleteBtn.closest(".songs-list-item");
          if (row) {
            const songId = row.dataset.songId;
            void deleteSongFromLibrary(songId).catch(console.error);
          }
          return;
        }

        const checkbox = event.target.closest(".songs-list-item__checkbox");
        if (checkbox) {
          event.stopPropagation();
          return;
        }

        const label = event.target.closest(".songs-list-item__label");
        if (label) {
          const row = label.closest(".songs-list-item");
          if (row) {
            const songId = row.dataset.songId;
            const songTitle = row.dataset.songTitle;
            const checkboxEl = row.querySelector(".songs-list-item__checkbox");
            if (event.shiftKey || event.ctrlKey || event.metaKey) {
              if (checkboxEl) {
                checkboxEl.checked = !checkboxEl.checked;
                setSongRowSelected(row, songId, checkboxEl.checked);
              }
              return;
            }
            if (event.detail > 1) return;
            if (songLibraryClickTimer !== null) window.clearTimeout(songLibraryClickTimer);
            songLibraryClickTimer = window.setTimeout(() => {
              songLibraryClickTimer = null;
              void activateSongFromLibrary({ id: songId, title: songTitle }).catch(console.error);
            }, 220);
          }
        }
      });

      list.addEventListener("change", (event) => {
        const checkbox = event.target.closest(".songs-list-item__checkbox");
        if (checkbox) {
          const row = checkbox.closest(".songs-list-item");
          if (row) {
            const songId = row.dataset.songId;
            setSongRowSelected(row, songId, checkbox.checked);
          }
        }
      });

      list.addEventListener("dblclick", (event) => {
        const row = event.target.closest(".songs-list-item");
        if (row) {
          if (
            event.target.closest(
              ".songs-list-item__checkbox, .songs-list-item__delete, .songs-list-item__drag-handle",
            )
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          if (songLibraryClickTimer !== null) {
            window.clearTimeout(songLibraryClickTimer);
            songLibraryClickTimer = null;
          }
          const songId = row.dataset.songId;
          const songTitle = row.dataset.songTitle;
          void scheduleSongFromLibrary({ id: songId, title: songTitle }).catch(console.error);
        }
      });

      list.addEventListener("contextmenu", (event) => {
        const row = event.target.closest(".songs-list-item");
        if (row) {
          if (event.target.closest(".songs-list-item__checkbox, .songs-list-item__delete")) {
            return;
          }
          const songId = row.dataset.songId;
          const songTitle = row.dataset.songTitle;
          showSongContextMenu(event, { id: songId, title: songTitle });
        }
      });

      list.addEventListener("dragstart", (event) => {
        const row = event.target.closest(".songs-list-item");
        if (row) {
          if (event.target.closest(".songs-list-item__checkbox, .songs-list-item__delete")) {
            event.preventDefault();
            return;
          }
          const songId = row.dataset.songId;
          const songTitle = row.dataset.songTitle;
          setChromeState({ songDragSongId: songId });
          event.dataTransfer.setData(SONG_DRAG_MIME, songId);
          event.dataTransfer.setData("text/plain", songTitle || "Song");
          event.dataTransfer.effectAllowed = "copyMove";
          row.classList.add("songs-list-item--dragging");
        }
      });

      list.addEventListener("dragend", () => {
        clearSongDragVisualState();
      });
    }

    const existingRows = Array.from(list.children);
    if (
      existingRows.length === 1 &&
      (existingRows[0].classList.contains("list-placeholder-title") ||
        existingRows[0].classList.contains("list-placeholder") ||
        existingRows[0].tagName === "SPAN")
    ) {
      list.innerHTML = "";
      existingRows.length = 0;
    }

    if (results.length === 0) {
      list.innerHTML = refineAfterTyping
        ? '<span class="list-placeholder-title">Searching…</span>'
        : '<span class="list-placeholder-title">No songs found</span>';
      if (!refineAfterTyping) {
        loadedSongBrowserLists.add(list);
      }
      syncSongsBulkActions();
      return true;
    }

    const numResults = results.length;
    for (let i = 0; i < numResults; i++) {
      const song = results[i];
      let row = existingRows[i];
      let dragHandle, checkbox, numberEl, label, titleSpan, subtitleSpan, deleteBtn;

      if (row && row.classList.contains("songs-list-item")) {
        dragHandle = row.querySelector(".songs-list-item__drag-handle");
        checkbox = row.querySelector(".songs-list-item__checkbox");
        numberEl = row.querySelector(".songs-list-item__number");
        label = row.querySelector(".songs-list-item__label");
        titleSpan = row.querySelector(".songs-list-item__title");
        subtitleSpan = row.querySelector(".songs-list-item__subtitle");
        deleteBtn = row.querySelector(".songs-list-item__delete");
      } else {
        row = document.createElement("div");
        row.className = "songs-list-item";
        row.draggable = true;

        dragHandle = document.createElement("span");
        dragHandle.className = "songs-list-item__drag-handle";
        dragHandle.setAttribute("aria-hidden", "true");
        dragHandle.title = "Drag to schedule or folder";
        dragHandle.textContent = "⠿";

        checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "songs-list-item__checkbox";

        numberEl = document.createElement("span");
        numberEl.className = "songs-list-item__number";

        label = document.createElement("div");
        label.className = "songs-list-item__label";

        titleSpan = document.createElement("span");
        titleSpan.className = "songs-list-item__title";
        label.appendChild(titleSpan);

        deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "songs-list-item__delete";
        deleteBtn.textContent = "✕";

        row.appendChild(dragHandle);
        row.appendChild(checkbox);
        row.appendChild(numberEl);
        row.appendChild(label);
        row.appendChild(deleteBtn);
        list.appendChild(row);
      }

      row.dataset.songId = song.id;
      row.dataset.songTitle = song.title || "";

      row.className = "songs-list-item";
      if (currentWorkspaceSong?.id === song.id) {
        row.classList.add("is-selected");
      }
      if (selectedSongIds.has(song.id)) {
        row.classList.add("is-checked");
      }

      checkbox.checked = selectedSongIds.has(song.id);
      checkbox.setAttribute("aria-label", `Select ${song.title || "song"}`);

      numberEl.textContent = formatSongListNumber(song);

      titleSpan.textContent = formatSongListLabel(song);

      const firstLyric = songListExcerpt(song);
      if (firstLyric) {
        if (!subtitleSpan) {
          subtitleSpan = document.createElement("span");
          subtitleSpan.className = "songs-list-item__subtitle";
          label.appendChild(subtitleSpan);
        }
        subtitleSpan.textContent = firstLyric;
        subtitleSpan.style.display = "";
      } else if (subtitleSpan) {
        subtitleSpan.style.display = "none";
        subtitleSpan.textContent = "";
      }

      label.title = `${formatSongListNumber(song) ? `${formatSongListNumber(song)} ` : ""}${titleSpan.textContent}`;

      deleteBtn.title = `Delete ${song.title}`;
      deleteBtn.setAttribute("aria-label", `Delete ${song.title}`);
    }

    while (list.children.length > numResults) {
      list.removeChild(list.lastChild);
    }

    loadedSongBrowserLists.add(list);
    syncSongsBulkActions();
    return true;
  } catch (err) {
    if (!songLibraryQueryGate.isCurrent(request)) return false;
    const list = document.getElementById("songsList");
    if (phase !== "refine") songLibraryFailure(list);
    console.error("Failed to refresh songs browser:", err);
    return false;
  }
}

function setCurrentSongFolderFilter(value) {
  currentSongFolderFilter = value;
}

function setCurrentSongRenderState(value) {
  currentSongRenderState = value;
}

function setCurrentWorkspaceSong(value) {
  currentWorkspaceSong = value;
}

function resolveSongOrDeckSlides(item, { preferLive = false } = {}) {
  const liveSlides = preferLive && Array.isArray(lastAudienceSongTextMessage?.resolvedPresentation?.slides)
    ? lastAudienceSongTextMessage.resolvedPresentation.slides
    : null;
  if (liveSlides && liveSlides.length > 0) {
    return {
      slides: liveSlides,
      activeSlideId:
        lastAudienceSongTextMessage.resolvedUnit?.slideId ||
        lastAudienceSongTextMessage.slideId ||
        lastAudienceSongTextMessage.resolvedPresentation?.navigation?.activeSlideId ||
        liveSlides[0]?.slideId ||
        null,
    };
  }
  const presentation = resolvedSongPresentation(songItemForAudienceResolution(item));
  const slides = Array.isArray(presentation?.resolvedPresentation?.slides)
    ? presentation.resolvedPresentation.slides
    : [];
  const activeSlideId =
    presentation?.activeUnit?.slideId ||
    presentation?.resolvedPresentation?.navigation?.activeSlideId ||
    item?.currentSlideId ||
    item?.render?.currentSlideId ||
    slides[0]?.slideId ||
    null;
  return { slides, activeSlideId };
}

function remoteSongOrDeckListSlides(item, { isLive = false } = {}) {
  if (!item) return null;
  const deck = isQueueItemDeck(item);
  const { slides, activeSlideId } = resolveSongOrDeckSlides(item, { preferLive: isLive });
  const found = activeSlideId ? slides.findIndex((slide) => slide?.slideId === activeSlideId) : -1;
  const activeIndex = found >= 0 ? found : 0;
  const fallbackKind = deck ? "slide" : "verse";
  return {
    kind: deck ? "slides" : "song",
    title: queueItemStageLabel(item) || item.name || "",
    activeIndex,
    count: slides.length,
    unloaded: false,
    slides: slides.map((slide, index) => ({
      index,
      label: slide?.sectionLabel || `Slide ${index + 1}`,
      kind: slide?.sectionKind || fallbackKind,
      text: typeof slide?.bodyText === "string" ? slide.bodyText : "",
    })),
  };
}

function remoteCurrentLiveSongOrDeckSlides(item, itemId) {
  if (!item) return null;
  const deck = isQueueItemDeck(item);
  const { slides, activeSlideId } = resolveSongOrDeckSlides(item, { preferLive: true });
  if (slides.length === 0) return null;
  const found = activeSlideId ? slides.findIndex((slide) => slide?.slideId === activeSlideId) : -1;
  const index = found >= 0 ? found : 0;
  const activeSlide = slides[index] || slides[0];
  return {
    source: "schedule",
    itemId,
    kind: deck ? "slides" : "song",
    title: queueItemStageLabel(item) || item.name || "",
    label: activeSlide?.sectionLabel || `Slide ${index + 1}`,
    text: typeof activeSlide?.bodyText === "string" ? activeSlide.bodyText : "",
    index,
    count: slides.length,
    canPrev: index > 0,
    canNext: index < slides.length - 1,
  };
}

async function remoteSongOrDeckSelectSlide(item, targetIndex, { isLive = false } = {}) {
  if (!item) return { ok: false, code: "not_found" };
  const { slides } = resolveSongOrDeckSlides(item, { preferLive: isLive });
  if (!Number.isSafeInteger(targetIndex) || targetIndex < 0 || targetIndex >= slides.length) {
    return { ok: false, code: "no_more" };
  }
  const target = slides[targetIndex];
  if (!item.render || typeof item.render !== "object") item.render = {};
  item.currentSlideId = target.slideId || null;
  item.currentSequenceEntryId = target.sequenceEntryId || null;
  item.render.currentSlideId = target.slideId || null;
  item.render.currentSectionId = target.sectionId || null;
  item.render.currentSequenceEntryId = target.sequenceEntryId || null;
  if (item.sequence && typeof item.sequence === "object") {
    item.sequence.currentSequenceEntryId = target.sequenceEntryId || null;
  }
  if (isQueueItemDeck(item)) {
    if (!item.source || typeof item.source !== "object") item.source = {};
    item.source.pageId = target.sectionId || null;
  }
  if (!isLive) {
    return { ok: true };
  }
  if (currentSongQueueItem === item && currentWorkspaceSong) {
    const ok = await selectSongSection(target.sectionId, {
      sequenceEntryId: target.sequenceEntryId,
      slideId: target.slideId,
    });
    return ok ? { ok: true } : { ok: false, code: "unavailable" };
  }
  if (isQueueItemDeck(item) && currentDeck && queueItemMatchesDeck(item, currentDeck)) {
    await selectDeckPage(target.sectionId);
    return { ok: true };
  }
  const sent = await sendSongTextToOutput(item);
  return sent ? { ok: true } : { ok: false, code: "unavailable" };
}

async function remoteSongOrDeckStepSlide(item, direction) {
  const current = remoteCurrentLiveSongOrDeckSlides(item, "");
  if (!current) return { ok: false, code: "not_live" };
  const nextIndex = current.index + direction;
  if (nextIndex < 0 || nextIndex >= current.count) {
    return { ok: false, code: "no_more" };
  }
  return remoteSongOrDeckSelectSlide(item, nextIndex, { isLive: true });
}

export {
  SONG_FOLDER_UNFILED, addDeckPage, addSlideShapeObject, addSlideTextBox, applySongEditorTextStyle,
  attachSlideCanvasInteractions, bindSlideUndoControlTransactions, buildSongLowerThirdMessage,
  buildSongQueueEntryFromDeck, bulkDeleteSelectedSongs, bulkMoveSelectedSongs,
  bulkScheduleSelectedSongs, chooseSlideObjectImage, clearLiveSongText, clearSlideUndoHistory,
  clearSongSelection, clearSongShowNowPresentation, closeSongEditor, closeSongFolderPrompt,
  closeSongSlidesOverview, createNewDeck, currentDeck, currentDeckIsSongDocument, currentPage,
  currentResolvedSongPresentation, currentSongActiveSection, currentSongEditorStyleScope,
  currentSongFolderFilter, currentSongPresentationItem, currentSongRenderState, currentSongSectionId,
  currentWorkspaceSong, currentWorkspaceSongDeck, deleteCurrentDeck, deleteDeckPage,
  deleteSongFromLibrary, duplicateCurrentDeck, duplicateDeckPage, ensureSongFolder,
  ensureSongsBrowserLoaded, handleSongEditorAddSection, handleSongEditorCanvasTextInput,
  handleSongEditorDeleteSection, handleSongEditorMoveSectionDown, handleSongEditorMoveSectionUp,
  handleSongEditorSectionMetaChange, handleSongsDatabaseCleared, importSongFromDialog,
  initSongEditorContextMenu, initSongEditorTextBoxDragAndDrop, insertSongInSchedule,
  installSongLowerThirdPreviewScaleObserver, isSongSlidesOverviewOpen, loadDeckQueueItemIntoWorkspace,
  loadSongIntoWorkspace, loadSongItemIntoWorkspace, markSongEditorChanged,
  markSongShowNowPresentation, navigateSongSection, openSlidesWorkspaceFromButton, openSongEditor,
  openSongFolderPrompt, openSongSlidesOverview, openSongsWorkspaceFromButton,
  queueIndexForCurrentDeck, queueIndexForCurrentWorkspaceSong, queueItemMatchesDeck,
  readSongEditorRenderState, recordSlideUndoCheckpoint, recordSlideUndoForMutation, redoSlideEdit,
  refreshSlidesFolderList, refreshSlidesList, refreshSongFolders, refreshSongsBrowser,
  remoteCurrentLiveSongOrDeckSlides, remoteSongOrDeckListSlides, remoteSongOrDeckSelectSlide,
  remoteSongOrDeckStepSlide, renameCurrentDeck, renderDeckPageStrip, renderSlideCanvas,
  renderSlideEditorState, renderSongLowerThirdControls, renderSongSectionPreview,
  renderStateForLibrarySong, resetCurrentSongToThemeDefault, restoreLiveSongText, saveCurrentDeck,
  saveSongEditor, saveSongToSchedule, scheduleCurrentDeck, scheduleSongPreviewRerender,
  selectDeckPage, selectSongSection, sendSongLowerThirdForLiveItem, sendSongTextToOutput,
  setCurrentSongFolderFilter, setCurrentSongRenderState, setCurrentWorkspaceSong, setDeckDirty,
  setSongLowerThirdCue, showCuedSongLowerThird, showCurrentDeckNow, showSongTextNow,
  songDeckDocumentFromSongDocument, songFolderMutationGate, songItemForAudienceResolution,
  songSectionsFromParsedSections, syncActiveScheduledSongPresentation,
  syncCurrentWorkspaceSongDefaultRender, syncSlidesWorkspaceTitle, syncSongBackgroundLabel,
  syncSongEditorWorkspaceStyles, syncSongLowerThirdForSection, syncSongOperatorPreviewState,
  syncSongsMoveFolderSelect, toggleSongSlidesOverview, undoSlideEdit,
  updateCurrentSlideTransitionFromControls, updateScheduleSongsWithUpdatedSong,
};
