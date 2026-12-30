/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * Bible workspace: browser, verse selection, scripture editor, lower thirds,
 * and scripture scheduling helpers. Cross-feature playback still lives in the
 * renderer entry point.
 */

import { appCssUrl } from "../shared/app-local-url.mjs";
import { adjacentBibleVerseEntry } from "../shared/bible-verse-navigation.mjs";
import { createBibleVersionPicker } from "./bible-version-picker.mjs";
import { chooseBiblePassageVersion } from "./bible-passage-versions.mjs";
import {
  bibleChapterNumbers,
  bibleTextVerseRows,
  scriptureDisplayReference,
  selectBibleVerseRows,
} from "../shared/app-bible-reference-utils.mjs";
import {
  isWebBibleVersion,
  MAX_WEB_BIBLE_SELECTED_VERSES,
} from "../shared/bible-providers.mjs";
import { requestAudienceOutputDevice } from "../shared/audience-output-device.mjs";
import { activateAudienceSlipstream } from "../shared/audience-playback-activation.mjs";
import { createAsyncActionCoalescer } from "../shared/async-operation-ownership.mjs";
import { audiencePlaybackCoordinator } from "../shared/playback-transition-coordinator.mjs";
import { copyScheduleNoteFields } from "../shared/schedule-item-notes.mjs";

import {
  DEFAULT_ITEM_SLIDE_TRANSITION,
  SCRIPTURE_ABSOLUTE_MIN_BODY_FONT_SIZE,
  SCRIPTURE_AUTOSIZE_FIT,
  SCRIPTURE_AUTOSIZE_NORMALIZE,
  SCRIPTURE_BODY_FONT_SIZE,
  SCRIPTURE_DEFAULT_AUTOSIZE_MODE,
  SCRIPTURE_DEFAULT_LOOK,
  SCRIPTURE_FOLLOW_MODE,
  SCRIPTURE_FONT_FAMILY,
  SCRIPTURE_FONT_WEIGHT,
  SCRIPTURE_HEADING_FONT_SIZE,
  SCRIPTURE_LABEL_FONT_SIZE,
  SCRIPTURE_LINE_HEIGHT,
  SCRIPTURE_LOOK_FULLSCREEN,
  SCRIPTURE_LOOK_LOWER_THIRD,
  SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
  SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR,
  SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE,
  SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
  SCRIPTURE_MIN_BODY_FONT_SIZE,
  SCRIPTURE_REFERENCE_FONT_SIZE,
  MEDIAPLAYER,
  __dirname,
  activeLowerThirdContentType,
  activeMediaWindowContentType,
  appliedPresentationTheme,
  applyOperatorSelectionContrast,
  applyScriptureRenderToPreview,
  audienceTextMessageForSend,
  bibleAPI,
  bibleLowerThirdLiveCueKey,
  bibleLowerThirdOutputActive,
  bibleQueuePath,
  bibleReferenceSuggestionIndex,
  bibleShowNowModeActive,
  bibleStyleSnapshot,
  bibleUiEnabled,
  bibleUriPrefix,
  bibleVersionValue,
  clampLowerThirdSegmentIndex,
  clearPreviewCue,
  clearSongShowNowPresentation,
  clearTextFromPresentationMessage,
  createMediaWindow,
  createScripturePresentationMachine,
  currentBibleBackgroundVideoSync,
  currentLiveQueueItem,
  matchingLiveQueueItem,
  currentMode,
  currentPreviewCue,
  currentQueueIndex,
  dataTransferHasType,
  discardUnclaimedLowerThirdWindow,
  enrichLowerThirdPresentationMessage,
  escapeHtml,
  generateProjectGuid,
  getBibleDesignerStyle,
  hasAudienceOutputSelected,
  hasLiveAudienceTextPresentation,
  hasLiveLowerThirdText,
  hasLowerThirdOutputSelected,
  hideQueueDropIndicator,
  hideScheduleSongContextMenu,
  imageRegex,
  insertQueueEntriesAfterSelection,
  invalidateQueueUndoToastAfterMutation,
  invoke,
  isActiveMediaWindow,
  isActiveMediaWindowCache,
  isBibleLowerThirdFeatureEnabled,
  isBiblePath,
  isCurrentPreviewLoad,
  isLocalAppWindowPresentationActive,
  isPlaying,
  isQueueItemBible,
  isQueuePlaying,
  isQueuePresentationActive,
  lastAudienceBibleTextMessage,
  lastLowerThirdBibleTextMessage,
  liveTextClearActive,
  loadQueueItemIntoControlWindow,
  loadQueueItemIntoPreviewCue,
  lowerThirdKeyOnlyMessage,
  lowerThirdOutputUpdateToken,
  lowerThirdPreferenceChromaKeyColor,
  markAudiencePreviewTextSelection,
  measureBibleEntryAutofit,
  mediaFile,
  mediaPlaybackEndedPending,
  mediaPlayerInputState,
  mediaQueue,
  mergedBibleShowNowStyle,
  nextLowerThirdOutputUpdateToken,
  nextPreviewLoadToken,
  normalizeBiblePreviewOutputSize,
  normalizeItemSlideTransitionOverride,
  normalizeItemTheme,
  normalizeLowerThirdSegments,
  normalizeScriptureAutosizeMode,
  normalizeScriptureFontSize,
  normalizeScriptureLook,
  normalizeScriptureMinFontSize,
  normalizeScriptureReference,
  normalizedBibleVersions,
  openThemeManagerForQueueItem,
  parseScriptureReference,
  pathToMediaUrl,
  pendingQueueSwitchIndex,
  pendingQueueSwitchStartTime,
  populateDisplaySelect,
  previewCueIndex,
  previewLoadToken,
  showRendererConfirm,
  queueBasename,
  queueBiblePreviewMediaWindowSizeRefresh,
  queueIndexInRange,
  queueItemStageLabel,
  readSlideTransitionControls,
  refreshBiblePreviewMediaWindowSize,
  refreshStageNotesForLiveItem,
  renderLowerThirdPreview,
  renderOperatorPreviewState,
  renderQueue,
  clearReportedWebBibleViews,
  reportWebBibleUsage,
  renderScriptureForTarget,
  renderSongLowerThirdControls,
  purgeApiBibleStageContent,
  resolveScriptureSlideForCursor,
  resolvedPreviewMessagesMatch,
  resolveThemeForTarget,
  resolvedThemeForItem,
  saveCurrentProjectInStorageMode,
  saveMediaFile,
  scheduleAutosaveProjectState,
  scriptureCursorForSlide,
  scriptureReferencePresentationForBackground,
  selectedBiblePreviewOutputSize,
  selectedDisplayValueFromSelect,
  selectedQueueItems,
  send,
  sendAudienceTextMessage,
  setLastShownBibleStyleOverrides,
  setSelectedQueueAnchor,
  shiftQueueIndexesForInsertion,
  setSharedRendererState,
  shouldApplyLiveTextClearState,
  showBibleWorkspace,
  showGnomeToast,
  slideTransitionPayloadForQueueItem,
  songLowerThirdState,
  stopLowerThirdRendererPreviewCapture,
  stopStreamRendererPreviewCapture,
  switchQueueItemLive,
  syncBiblePreviewOutputScale,
  syncConfidenceMonitorCarousel,
  syncLowerThirdFeatureAvailability,
  syncLowerThirdRendererPreviewCapture,
  syncStageContentFromQueueItem,
  syncStreamRendererPreviewCapture,
  syncSlideTransitionControls,
  themeLowerThirdMessageIfApplied,
  themedAudienceMessage,
  themedLowerThirdMessage,
  updateClearLiveTextButtonState,
  updateDynUI,
  updatePreviewCueUI,
  updateQueueFileLabel,
  userStopPresentationPending,
  verseNumbersFromSelector,
  verseSelectorFromReference,
  waitForScriptureFonts,
  waitForTextFonts,
} from "./app-renderer.mjs";

let bibleLowerThirdPreviewSourceKey = "";
let biblePurgeGeneration = 0;

let biblePreviewRenderToken = 0;
let bibleLiveSyncPending = 0;
let bibleAudienceOutputUpdateToken = 0;
const bibleScheduleInsertionCoalescer = createAsyncActionCoalescer();
let bibleVerseNavigationTail = Promise.resolve();
let bibleVerseNavigationEpoch = 0;
let bibleVerseNavigationPending = 0;
let bibleVerseNavigationBoundary = null;
const bibleShowNowCoalescer = createAsyncActionCoalescer();

const bibleDesignerState = {
  version: "KJV",
  attribution: null,
  reference: "",
  text: "",
  book: "John",
  bookAbbreviation: "John",
  chapter: 3,
  verse: 0,
  verseEnd: 0,
  fontFamily: SCRIPTURE_FONT_FAMILY,
  fontFamilyOverride: false,
  fontSize: SCRIPTURE_BODY_FONT_SIZE,
  autosizeMode: SCRIPTURE_DEFAULT_AUTOSIZE_MODE,
  minFontSize: SCRIPTURE_MIN_BODY_FONT_SIZE,
  autoSplit: true,
  color: "#ffffff",
  backgroundColor: "#000000",
  backgroundPath: "",
  lowerThirdColor: SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
  lowerThirdChromaKeyColor: SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR,
  lowerThirdFontFamily: "",
  lowerThirdFontFamilyOverride: false,
  lowerThirdFontSize: SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE,
  lowerThirdBarBackgroundColor: SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
  lowerThirdBarBackgroundPath: "",
  look: SCRIPTURE_DEFAULT_LOOK,
  lowerThirdSegmentIndex: 0,
  currentLowerThirdSlideId: null,
  transition: DEFAULT_ITEM_SLIDE_TRANSITION,
};

const scripturePresentation = createScripturePresentationMachine();

function ensureScriptureScheduleItemId(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.presentationId === "string" && item.presentationId.trim()) {
    return item.presentationId;
  }
  item.presentationId = `scripture-${generateProjectGuid()}`;
  return item.presentationId;
}

function scripturePresentationSource(entry, { item = null, scheduleIndex = -1 } = {}) {
  if (item) {
    return {
      id: `schedule:${ensureScriptureScheduleItemId(item)}`,
      origin: "schedule",
      scheduleIndex,
    };
  }
  const version = String(entry?.version || "KJV").trim();
  const reference = normalizeScriptureReference(entry?.reference || "");
  return {
    id: `show-now:${version}:${reference}`,
    origin: "show-now",
  };
}

function scriptureCursorFromPresentation(presentation) {
  const slides = presentation?.slides || [];
  const active = presentation?.activeSlide ||
    slides.find((slide) => slide.slideId === presentation?.navigation?.activeSlideId) ||
    slides[0] ||
    null;
  return scriptureCursorForSlide(active, slides);
}

function beginScriptureTake(entry, options = {}) {
  const audienceMessage = buildBibleTextMessage(entry, { look: SCRIPTURE_LOOK_FULLSCREEN });
  const lowerThirdMessage = buildBibleTextMessage(entry, { look: SCRIPTURE_LOOK_LOWER_THIRD });
  const cursor = scriptureCursorFromPresentation(audienceMessage.resolvedPresentation);
  const lowerThirdSlide = resolveScriptureSlideForCursor(
    lowerThirdMessage.resolvedPresentation?.slides || [],
    cursor,
  );
  const state = scripturePresentation.dispatch({
    type: "TAKE_REQUESTED",
    source: scripturePresentationSource(entry, options),
    cursor,
    lowerThirdSlideId: lowerThirdSlide?.slideId || null,
    outputs: {
      audience: options.audience === true,
      lowerThird: options.lowerThird === true,
    },
  });
  return state.takeRevision;
}

function confirmScriptureTake(revision, outputs) {
  const state = scripturePresentation.dispatch({
    type: "TAKE_CONFIRMED",
    revision,
    outputs,
  });
  if (state.status !== "live" || state.source?.origin !== "schedule") return;
  const scheduleIndex = mediaQueue.findIndex(
    (item) =>
      isQueueItemBible(item) &&
      `schedule:${ensureScriptureScheduleItemId(item)}` === state.source.id,
  );
  if (scheduleIndex >= 0 && currentQueueIndex !== scheduleIndex) {
    setSharedRendererState({ currentQueueIndex: scheduleIndex });
    setSelectedQueueAnchor(scheduleIndex);
  }
}

const bibleVersionMetadataByKey = new Map();
let bibleVersionPicker;

const projectScriptureOverrides = {
  fontFamily: "",
  fontSize: undefined,
  autosizeMode: "",
  minFontSize: undefined,
  autoSplit: undefined,
  color: "",
  backgroundColor: "",
  backgroundPath: "",
  lowerThirdColor: "",
  lowerThirdChromaKeyColor: "",
  lowerThirdFontFamily: "",
  lowerThirdFontSize: undefined,
  lowerThirdBarBackgroundColor: "",
  lowerThirdBarBackgroundPath: "",
};

const bibleStyleDirtyState = {
  fontFamily: false,
  fontSize: false,
  autosizeMode: false,
  minFontSize: false,
  autoSplit: false,
  color: false,
  backgroundColor: false,
  backgroundPath: false,
  lowerThirdColor: false,
  lowerThirdChromaKeyColor: false,
  lowerThirdFontFamily: false,
  lowerThirdFontSize: false,
  lowerThirdBarBackgroundColor: false,
  lowerThirdBarBackgroundPath: false,
};

const bibleVerseSelection = {
  verses: new Set(),
  anchor: 0,
};

let bibleVersePreviewTimer = null;

const bibleSearchState = {
  active: false,
  query: "",
  mode: "all",
  scope: "current",
  results: [],
  requestId: 0,
};

let bibleSearchTimer = null;

let bibleVerseListRequestId = 0;

const BIBLE_RECENT_STORAGE_KEY = "ems.bibleRecentScriptures";

const BIBLE_RECENT_LIMIT = 10;

let bibleRecentScriptures = loadRecentScriptures();

const LAST_BIBLE_VERSION_SETTING_KEY = "lastBibleVersion";

const DEFAULT_BIBLE_VERSION = "KJV";

const BIBLE_REFERENCE_VERSION_SUFFIX_MAX_WORDS = 4;

const BIBLE_ALIAS_STOP_WORDS = new Set(["of", "the", "and"]);

const bibleBookLookupByVersion = new Map();
const bibleBookLookupRequestByVersion = new Map();
let bibleReferenceSuggestionsRequestId = 0;
let bibleReferenceRequestId = 0;

function beginBibleReferenceRequest() {
  const requestId = ++bibleReferenceRequestId;
  const input = document.getElementById("bibleReferenceInput");
  const select = document.getElementById("bibleVersionSelect");
  const reference = input?.value;
  const version = select?.value;
  const editorVersion = bibleDesignerState.version;
  return () => requestId === bibleReferenceRequestId && input?.value === reference &&
    select?.value === version && bibleDesignerState.version === editorVersion;
}

let bibleVerseDragPayload = null;

const BIBLE_VERSE_DRAG_MIME = "application/x-ems-bible-verses";

function normalizeBibleLookupToken(value) {
  return String(value || "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function bibleAliasWords(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function addBibleBookDerivedAliasCandidate(candidateMap, alias, canonicalBookName) {
  const key = normalizeBibleLookupToken(alias);
  if (!key || !canonicalBookName) return;
  if (!candidateMap.has(key)) {
    candidateMap.set(key, new Set());
  }
  candidateMap.get(key).add(canonicalBookName);
}

function collectBibleBookAliasStrings(rawBook = {}, canonicalBookName = "") {
  const aliases = new Set();
  const add = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text) aliases.add(text);
  };

  add(canonicalBookName);
  add(rawBook?.name);
  add(rawBook?.code);
  add(rawBook?.abbreviation);
  add(rawBook?.shortName);
  add(rawBook?.short);
  add(rawBook?.title);
  add(rawBook?.osis);

  if (Array.isArray(rawBook?.aliases)) {
    for (const alias of rawBook.aliases) add(alias);
  }

  return aliases;
}

function buildBibleBookDerivedAliases(canonicalBookName) {
  const words = bibleAliasWords(canonicalBookName);
  if (!words.length) return [];

  const significant = words.filter((word) => !BIBLE_ALIAS_STOP_WORDS.has(word));
  const sourceWords = significant.length ? significant : words;
  const aliases = new Set();

  aliases.add(sourceWords.join(" "));
  aliases.add(sourceWords.join(""));

  if (sourceWords.length >= 2) {
    const first = sourceWords[0];
    const second = sourceWords[1];
    aliases.add(`${first} ${second}`);
    aliases.add(`${first}${second}`);
    if (second.length >= 3) {
      const shortSecond = second.slice(0, 3);
      aliases.add(`${first} ${shortSecond}`);
      aliases.add(`${first}${shortSecond}`);
    }
  }

  const initials = sourceWords.map((word) => word[0]).join("");
  if (initials.length >= 2) aliases.add(initials);

  if (sourceWords.length === 1 && sourceWords[0].length >= 3) {
    aliases.add(sourceWords[0].slice(0, 3));
  }

  return Array.from(aliases);
}

function compactBibleReferenceSpacing(reference) {
  const normalized = normalizeScriptureReference(reference || "");
  if (!normalized) return "";
  const compactMatch = normalized.match(
    /^((?:\d+\s*)?[A-Za-z][A-Za-z\s.'’-]*?)\s*(\d+)(?:(?:\s*:\s*|\s+)([\d,\-\s]+))?$/,
  );
  if (!compactMatch) return normalized;
  const book = String(compactMatch[1] || "").trim();
  const chapter = Number.parseInt(compactMatch[2], 10);
  if (!book || !Number.isFinite(chapter) || chapter <= 0) return normalized;
  const verseSelector = String(compactMatch[3] || "")
    .trim()
    .replace(/\s*,\s*/g, ",")
    .replace(/\s*-\s*/g, "-");
  return verseSelector ? `${book} ${chapter}:${verseSelector}` : `${book} ${chapter}`;
}

function levenshteinDistanceWithin(source, target, maxDistance) {
  if (source === target) return 0;
  const sourceLength = source.length;
  const targetLength = target.length;
  if (Math.abs(sourceLength - targetLength) > maxDistance) {
    return maxDistance + 1;
  }

  const previous = Array.from({ length: targetLength + 1 }, (_unused, index) => index);
  const current = new Array(targetLength + 1);

  for (let i = 1; i <= sourceLength; i += 1) {
    current[0] = i;
    let minInRow = current[0];
    for (let j = 1; j <= targetLength; j += 1) {
      const cost = source[i - 1] === target[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      );
      if (current[j] < minInRow) minInRow = current[j];
    }
    if (minInRow > maxDistance) return maxDistance + 1;
    for (let j = 0; j <= targetLength; j += 1) {
      previous[j] = current[j];
    }
  }

  return previous[targetLength];
}

function firstBibleBookReference(books) {
  for (const book of books) {
    const name = String(book?.name || "").trim();
    if (!name) continue;
    const [chapter] = bibleChapterNumbers(book);
    if (!chapter) continue;
    return {
      reference: `${name} ${chapter}:1`,
      book: name,
      bookAbbreviation: String(book.abbreviation || "").trim(),
      chapter,
      verse: 1,
      verseEnd: 0,
    };
  }
  return null;
}

async function bibleBookLookupForVersion(version) {
  const normalizedVersion = normalizedProjectBibleVersion(version || DEFAULT_BIBLE_VERSION);
  const cached = bibleBookLookupByVersion.get(normalizedVersion);
  if (cached && cached.expiresAt > Date.now()) {
    bibleBookLookupByVersion.delete(normalizedVersion);
    bibleBookLookupByVersion.set(normalizedVersion, cached);
    return cached;
  }
  bibleBookLookupByVersion.delete(normalizedVersion);
  if (bibleBookLookupRequestByVersion.has(normalizedVersion)) {
    return bibleBookLookupRequestByVersion.get(normalizedVersion);
  }

  const request = (async () => {
    try {
      const metadata = await bibleAPI.getBookMetadata(normalizedVersion);
      if (
        metadata?.error || !Array.isArray(metadata?.books) ||
        (metadata.version && metadata.version !== normalizedVersion)
      ) return null;

      const aliasToBook = new Map();
      const aliasCandidates = new Map();
      const canonicalByToken = new Map();
      for (const rawBook of metadata.books) {
        const bookName = String(rawBook?.name || "").trim();
        if (!bookName) continue;
        canonicalByToken.set(normalizeBibleLookupToken(bookName), bookName);

        for (const alias of collectBibleBookAliasStrings(rawBook, bookName)) {
          addBibleBookDerivedAliasCandidate(aliasCandidates, alias, bookName);
        }

        for (const derivedAlias of buildBibleBookDerivedAliases(bookName)) {
          addBibleBookDerivedAliasCandidate(
            aliasCandidates,
            derivedAlias,
            bookName,
          );
        }
      }

      const ambiguousAliases = new Set();
      for (const [aliasKey, matchedBooks] of aliasCandidates) {
        if (matchedBooks.size !== 1) {
          ambiguousAliases.add(aliasKey);
          continue;
        }
        aliasToBook.set(aliasKey, matchedBooks.values().next().value);
      }
      // A full canonical name always outranks another book's shorthand.
      for (const [key, bookName] of canonicalByToken) {
        aliasToBook.set(key, bookName);
        ambiguousAliases.delete(key);
      }
      const lookup = {
        aliasToBook,
        aliasKeys: Array.from(aliasToBook.keys()),
        ambiguousAliases,
        firstReference: firstBibleBookReference(metadata.books),
        expiresAt: isWebBibleVersion(normalizedVersion) ? Date.now() + 5 * 60_000 : Infinity,
      };
      if (bibleBookLookupRequestByVersion.get(normalizedVersion) !== request) return null;
      // Match the sidecar's catalog bound. Keep only aliases and the initial
      // reference here, never chapter text or view receipts.
      if (bibleBookLookupByVersion.size >= 32) {
        bibleBookLookupByVersion.delete(bibleBookLookupByVersion.keys().next().value);
      }
      bibleBookLookupByVersion.set(normalizedVersion, lookup);
      return lookup;
    } catch {
      // Do not permanently cache a transient sidecar/API failure.
      return null;
    }
  })();

  bibleBookLookupRequestByVersion.set(normalizedVersion, request);
  try {
    return await request;
  } finally {
    if (bibleBookLookupRequestByVersion.get(normalizedVersion) === request) {
      bibleBookLookupRequestByVersion.delete(normalizedVersion);
    }
  }
}

function bibleVersionAliasMap() {
  const map = new Map();
  const addVersionAlias = (alias, version) => {
    const key = normalizeBibleLookupToken(alias);
    const normalizedVersion = normalizedProjectBibleVersion(version || DEFAULT_BIBLE_VERSION);
    if (!key || !normalizedVersion || map.has(key)) return;
    map.set(key, normalizedVersion);
  };

  const isWebKey = (val) =>
    typeof isWebBibleVersion === "function" ? isWebBibleVersion(val) : false;
  addVersionAlias(DEFAULT_BIBLE_VERSION, DEFAULT_BIBLE_VERSION);
  const versionSelect = document.getElementById("bibleVersionSelect");
  for (const option of versionSelect ? Array.from(versionSelect.options) : []) {
    if (!isWebKey(option.value)) {
      addVersionAlias(option.value, option.value);
      addVersionAlias(option.textContent || option.value, option.value);
    }
  }
  const orderedMetadata = Array.from(bibleVersionMetadataByKey.values()).sort(
    (a, b) => Number(isWebKey(a?.abbreviation)) - Number(isWebKey(b?.abbreviation)),
  );
  for (const metadata of orderedMetadata) {
    const abbreviation = normalizedProjectBibleVersion(metadata?.abbreviation || DEFAULT_BIBLE_VERSION);
    addVersionAlias(abbreviation, abbreviation);
    addVersionAlias(metadata?.version, abbreviation);
    addVersionAlias(metadata?.name, abbreviation);
    addVersionAlias(metadata?.attribution?.abbreviation, abbreviation);
    addVersionAlias(metadata?.attribution?.version, abbreviation);
    addVersionAlias(metadata?.attribution?.shortText, abbreviation);
    addVersionAlias(metadata?.attribution?.text, abbreviation);
  }
  if (versionSelect) {
    for (const option of Array.from(versionSelect.options)) {
      addVersionAlias(option.value, option.value);
      addVersionAlias(option.textContent || option.value, option.value);
    }
  }
  return map;
}

function splitBibleReferenceVersionSuffix(rawReference, fallbackVersion) {
  const normalizedInput = normalizeScriptureReference(rawReference || "");
  const fallback = normalizedProjectBibleVersion(fallbackVersion || DEFAULT_BIBLE_VERSION);
  if (!normalizedInput) {
    return {
      reference: "",
      version: fallback,
      explicitVersion: false,
    };
  }

  const tokens = normalizedInput.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    return {
      reference: normalizedInput,
      version: fallback,
      explicitVersion: false,
    };
  }

  const aliases = bibleVersionAliasMap();
  const maxWords = Math.min(BIBLE_REFERENCE_VERSION_SUFFIX_MAX_WORDS, tokens.length - 1);
  for (let words = maxWords; words >= 1; words -= 1) {
    const suffix = tokens.slice(tokens.length - words).join(" ");
    const suffixKey = normalizeBibleLookupToken(suffix);
    if (!suffixKey || !aliases.has(suffixKey)) continue;
    const reference = tokens.slice(0, tokens.length - words).join(" ").trim();
    if (!reference) continue;
    return {
      reference,
      version: aliases.get(suffixKey),
      explicitVersion: true,
    };
  }

  return {
    reference: normalizedInput,
    version: fallback,
    explicitVersion: false,
  };
}

async function resolveCanonicalBibleBookName(bookCandidate, version, { suggesting = false } = {}) {
  const candidate = String(bookCandidate || "").trim();
  if (!candidate) return "";
  const candidateKey = normalizeBibleLookupToken(candidate);
  if (!candidateKey) return "";

  const lookup = await bibleBookLookupForVersion(version);
  // A failed web catalog read would be repeated immediately by the next
  // resolve/suggest RPC. Allow a new user action to retry instead.
  if (!lookup) return isWebBibleVersion(version) ? null : "";
  const directMatch = lookup.aliasToBook.get(candidateKey);
  if (directMatch) return directMatch;
  // Offer corrections while typing, but don't silently load Jonah for John
  // when the requested book isn't in this web edition.
  if (isWebBibleVersion(version) && !suggesting) return "";
  if (lookup.ambiguousAliases.has(candidateKey) || candidateKey.length < 3) return "";

  const fuzzyLimit = candidateKey.length >= 8 ? 3 : 2;
  const numberPrefix = candidateKey.match(/^\d+/)?.[0] || "";
  const bestBooks = new Set();
  let bestDistance = fuzzyLimit + 1;
  for (const aliasKey of lookup.aliasKeys) {
    const bookName = lookup.aliasToBook.get(aliasKey);
    // Never turn 2 John into John/1 John, or an unnumbered book into a numbered one.
    if ((aliasKey.match(/^\d+/)?.[0] || "") !== numberPrefix ||
        (normalizeBibleLookupToken(bookName).match(/^\d+/)?.[0] || "") !== numberPrefix) continue;
    const distance = levenshteinDistanceWithin(candidateKey, aliasKey, fuzzyLimit);
    if (distance > fuzzyLimit || distance > bestDistance) continue;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestBooks.clear();
    }
    bestBooks.add(bookName);
  }

  if (bestBooks.size === 1) {
    return bestBooks.values().next().value;
  }

  return "";
}

async function normalizeBibleReferenceQueryForLookup(reference, version, options) {
  const query = compactBibleReferenceSpacing(reference || "");
  if (!query) return "";
  const parsed = parseScriptureReference(query);
  // The display parser uses parseInt. Don't let it turn a malformed chapter
  // or empty selector into a different, valid web request.
  if (isWebBibleVersion(version) && parsed.chapter !== undefined &&
      !/^[^:]+\s\d+(?::[\d,-]+)?$/.test(query)) return query;
  const resolvedBook = await resolveCanonicalBibleBookName(parsed.book, version, options);
  if (resolvedBook === null) return null;
  if (!resolvedBook || !parsed.book) return query;

  if (Number.isFinite(parsed.chapter) && parsed.chapter > 0) {
    const verseSelector = String(parsed.verseSelector || "").trim();
    const suffix = verseSelector ? `:${verseSelector}` : "";
    return normalizeScriptureReference(`${resolvedBook} ${parsed.chapter}${suffix}`);
  }
  return normalizeScriptureReference(resolvedBook);
}

async function parseBibleReferenceLookupInput(rawReference, options = {}) {
  const fallbackVersion = normalizedProjectBibleVersion(
    options?.version || bibleDesignerState.version || DEFAULT_BIBLE_VERSION,
  );
  const withVersion = options?.allowVersionSuffix
    ? splitBibleReferenceVersionSuffix(rawReference, fallbackVersion)
    : {
      reference: normalizeScriptureReference(rawReference || ""),
      version: fallbackVersion,
      explicitVersion: false,
    };
  let version = normalizedProjectBibleVersion(withVersion.version || fallbackVersion);
  if (withVersion.explicitVersion && bibleVersionPicker) {
    version = await bibleVersionPicker.preferredVersion(version);
  }
  if (options.isCurrent && !options.isCurrent()) return { version, reference: "" };
  const reference = await normalizeBibleReferenceQueryForLookup(withVersion.reference, version, options);
  return {
    reference,
    version,
    explicitVersion: Boolean(withVersion.explicitVersion),
  };
}

async function normalizeBibleReferenceInput(
  rawReference,
  version = bibleDesignerState.version || DEFAULT_BIBLE_VERSION,
  options = {},
) {
  const parsedInput = await parseBibleReferenceLookupInput(rawReference, {
    version,
    allowVersionSuffix: options?.allowVersionSuffix === true,
    isCurrent: options.isCurrent,
  });
  if (options.isCurrent && !options.isCurrent()) return null;
  const reportError = options.includeWebError && isWebBibleVersion(parsedInput.version);
  if (parsedInput.reference === null && reportError) return { error: "Could not load this translation." };
  if (!parsedInput.reference) return null;
  try {
    const resolved = await bibleAPI.resolveReference(
      parsedInput.version,
      parsedInput.reference,
    );
    if (options.isCurrent && !options.isCurrent()) return null;
    if (options.switchingVersion && resolved?.error && resolved.version === parsedInput.version) {
      if (!resolved.book || !(resolved.chapter > 0 && resolved.firstAvailableVerse > 0)) return null;
      const { book, chapter, firstAvailableVerse: verse } = resolved;
      return {
        version: parsedInput.version, book, bookAbbreviation: resolved.bookAbbreviation || "",
        chapter, verse, verseEnd: 0, reference: `${book} ${chapter}:${verse}`,
      };
    }
    if (resolved && !resolved.error && resolved.reference &&
        (!resolved.version || resolved.version === parsedInput.version)) {
      return {
        version: parsedInput.version,
        explicitVersion: parsedInput.explicitVersion,
        book: resolved.book,
        bookAbbreviation: resolved.bookAbbreviation || "",
        chapter: resolved.chapter,
        verse: resolved.verse || 0,
        verseEnd: resolved.verseEnd || 0,
        verseSelector: String(resolved.verseSelector || ""),
        selectedVerses: Array.isArray(resolved.selectedVerses)
          ? resolved.selectedVerses.filter(
              (verse) => Number.isFinite(verse) && verse > 0,
            )
          : [],
        reference: resolved.reference,
      };
    }
    if (reportError) {
      return { error: resolved?.error || "Reference unavailable in this translation." };
    }
  } catch {
    if (reportError) return { error: "Could not load this translation." };
  }
  return null;
}

async function bibleReferenceSuggestionsForInput(rawReference, isCurrent = () => true) {
  const sourceVersion = bibleDesignerState.version || DEFAULT_BIBLE_VERSION;
  const parsedInput = await parseBibleReferenceLookupInput(rawReference, {
    version: sourceVersion,
    allowVersionSuffix: true,
    suggesting: true,
    isCurrent,
  });
  if (!isCurrent() || (bibleDesignerState.version || DEFAULT_BIBLE_VERSION) !== sourceVersion) return [];
  const query = String(parsedInput.reference || "").trim();
  if (!query) return [];
  const requestedVersion = parsedInput.version || bibleDesignerState.version || DEFAULT_BIBLE_VERSION;
  try {
    const result = await bibleAPI.suggestReferences(
      requestedVersion,
      query,
    );
    if (
      bibleVersionValue(bibleDesignerState.version || DEFAULT_BIBLE_VERSION) !==
        bibleVersionValue(sourceVersion) ||
      bibleVersionValue(result?.version || "") !== bibleVersionValue(requestedVersion)
    ) {
      return [];
    }
    const seen = new Set();
    return (Array.isArray(result?.suggestions) ? result.suggestions : [])
      .map((suggestion) => {
        const type = suggestion?.type === "book" ? "book" : "reference";
        const reference = String(suggestion?.reference || suggestion?.book || "").trim();
        const book = String(suggestion?.book || reference).trim();
        if (!reference || !book) return null;
        const baseValue = type === "book" && !isWebBibleVersion(requestedVersion) ? `${book} 1:1` : reference;
        const value = parsedInput.explicitVersion
          ? `${baseValue} ${requestedVersion}`
          : baseValue;
        return {
          type,
          label: String(suggestion?.label || reference).trim(),
          value,
          reference,
        };
      })
      .filter(Boolean)
      .filter((suggestion) => {
        const key = suggestion.value;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 8);
  } catch {}
  return [];
}

async function bibleReferenceAllBooks() {
  try {
    const version = bibleDesignerState.version || "KJV";
    const metadata = await bibleAPI.getBookMetadata(version);
    if (metadata?.error || (metadata?.version && metadata.version !== version)) return [];
    return (Array.isArray(metadata?.books) ? metadata.books : [])
      .flatMap(book => {
        const name = String(book?.name || "").trim();
        const [chapter] = bibleChapterNumbers(book);
        if (!name || !chapter) return [];
        const value = `${name} ${chapter}${isWebBibleVersion(version) ? "" : ":1"}`;
        return [{ type: "book", label: name, value, reference: name }];
      });
  } catch {}
  return [];
}

async function firstBibleReferenceForVersion(version, isCurrent = () => true) {
  const lookup = await bibleBookLookupForVersion(version);
  const first = lookup?.firstReference;
  if (!first || !isWebBibleVersion(version)) return first || null;
  if (!isCurrent() || bibleDesignerState.version !== version) return null;
  // Even the first available chapter of a partial translation can omit verse 1.
  const { book, chapter } = first;
  const text = await bibleAPI.getText(version, book, String(chapter)).catch(() => null);
  if (!isCurrent() || text?.error || (text?.version && text.version !== version)) return null;
  const verse = bibleTextVerseRows(text)[0]?.verseNumber;
  return verse ? { ...first, verse, reference: `${book} ${chapter}:${verse}` } : null;
}

async function selectFirstBibleReferenceForVersion(version, isCurrent = beginBibleReferenceRequest()) {
  const firstReference = await firstBibleReferenceForVersion(version, isCurrent);
  if (!isCurrent() || !firstReference) return false;
  return applyBibleVersionReference(version, firstReference);
}

async function selectBibleReferenceForVersion(version, preferredReference) {
  const isCurrent = beginBibleReferenceRequest();
  // An existing book must match the new catalog directly. Typo correction
  // used for typed searches could otherwise turn a missing book into another.
  const reference = compactBibleReferenceSpacing(preferredReference);
  const bookKey = normalizeBibleLookupToken(parseScriptureReference(reference).book);
  const lookup = await bibleBookLookupForVersion(version);
  if (!isCurrent() || (!lookup && isWebBibleVersion(version))) return false;
  const resolvedReference = reference && (!bookKey || !lookup || lookup.aliasToBook.has(bookKey))
    ? await normalizeBibleReferenceInput(preferredReference, version, {
        isCurrent, switchingVersion: true, includeWebError: true,
      })
    : null;
  if (!isCurrent() || resolvedReference?.error) return false;
  if (!resolvedReference) {
    return selectFirstBibleReferenceForVersion(version, isCurrent);
  }
  return applyBibleVersionReference(version, resolvedReference);
}

function applyBibleVersionReference(version, resolvedReference) {
  if (
    normalizedProjectBibleVersion(bibleDesignerState.version) !==
    normalizedProjectBibleVersion(version)
  ) {
    return false;
  }

  const selectedVerses = resolvedReference.selectedVerses?.length > 0
    ? resolvedReference.selectedVerses
    : resolvedReference.verse > 0
      ? [resolvedReference.verse]
      : [];
  Object.assign(bibleDesignerState, resolvedReference, {
    text: "",
    selectedVerses,
    verseRows: [],
    verseSelector:
      resolvedReference.verseSelector || selectedVerses.join(","),
    currentSlideId: null,
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
  });
  bibleVerseSelection.verses.clear();
  for (const verse of selectedVerses) {
    bibleVerseSelection.verses.add(verse);
  }
  bibleVerseSelection.anchor = selectedVerses[0] || 0;
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (referenceInput) referenceInput.value = resolvedReference.reference;
  return true;
}

function positionBibleReferenceSuggestionsOverlay() {
  const suggestionsEl = document.getElementById("bibleReferenceSuggestions");
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (!suggestionsEl || !referenceInput || suggestionsEl.hidden) return;
  const rect = referenceInput.getBoundingClientRect();
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const availableRight = Math.max(0, viewportWidth - rect.left - 12);
  const desiredWidth = Math.max(rect.width, Math.min(320, availableRight));
  suggestionsEl.style.position = "fixed";
  suggestionsEl.style.top = `${Math.round(rect.bottom + 6)}px`;
  suggestionsEl.style.left = `${Math.round(rect.left)}px`;
  suggestionsEl.style.width = `${Math.round(Math.min(desiredWidth, availableRight || rect.width))}px`;
}

function hideBibleReferenceSuggestions() {
  bibleReferenceSuggestionsRequestId += 1;
  const suggestionsEl = document.getElementById("bibleReferenceSuggestions");
  const referenceInput = document.getElementById("bibleReferenceInput");
  const toggleButton = document.getElementById("bibleReferenceToggle");
  if (suggestionsEl) {
    suggestionsEl.hidden = true;
    suggestionsEl.innerHTML = "";
    suggestionsEl.style.top = "";
    suggestionsEl.style.left = "";
    suggestionsEl.style.width = "";
  }
  if (referenceInput) {
    referenceInput.setAttribute("aria-expanded", "false");
    referenceInput.removeAttribute("aria-activedescendant");
  }
  if (toggleButton) {
    toggleButton.setAttribute("aria-expanded", "false");
  }
  setSharedRendererState({ bibleReferenceSuggestionIndex: -1 });
}

async function applyBibleReferenceSuggestion(suggestion) {
  const referenceInput = document.getElementById("bibleReferenceInput");
  const value =
    typeof suggestion === "string"
      ? suggestion
      : String(suggestion?.value || suggestion?.reference || suggestion?.label || "").trim();
  if (!referenceInput || !value) return;
  referenceInput.value = value;
  hideBibleReferenceSuggestions();
  referenceInput.focus();
  referenceInput.setSelectionRange(referenceInput.value.length, referenceInput.value.length);
  await jumpBibleReferenceToBrowser();
}

function updateBibleReferenceSuggestionActiveState() {
  const suggestionsEl = document.getElementById("bibleReferenceSuggestions");
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (!suggestionsEl || !referenceInput) return;
  const buttons = suggestionsEl.querySelectorAll(".bible-reference-suggestion");
  buttons.forEach((button, index) => {
    const active = index === bibleReferenceSuggestionIndex;
    button.classList.toggle("is-active", active);
    if (active) {
      referenceInput.setAttribute("aria-activedescendant", button.id);
      const buttonTop = button.offsetTop;
      const buttonBottom = buttonTop + button.offsetHeight;
      if (buttonTop < suggestionsEl.scrollTop) {
        suggestionsEl.scrollTop = buttonTop;
      } else if (buttonBottom > suggestionsEl.scrollTop + suggestionsEl.clientHeight) {
        suggestionsEl.scrollTop = buttonBottom - suggestionsEl.clientHeight;
      }
    }
  });
  if (bibleReferenceSuggestionIndex < 0) {
    referenceInput.removeAttribute("aria-activedescendant");
  }
}

function centerBibleVerseRowInList(row) {
  const list = document.getElementById("bibleVerseList");
  if (!list || !row) return;
  const target =
    row.offsetTop -
    list.offsetTop -
    Math.max(0, (list.clientHeight - row.offsetHeight) / 2);
  list.scrollTop = Math.max(0, target);
}

async function renderBibleReferenceSuggestions(options = {}) {
  const suggestionsEl = document.getElementById("bibleReferenceSuggestions");
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (!suggestionsEl || !referenceInput) return;

  // Clear selectable old rows immediately, not only after the new RPC completes.
  hideBibleReferenceSuggestions();
  const requestId = ++bibleReferenceSuggestionsRequestId;
  const requestedInput = referenceInput.value;
  const requestedVersion = bibleDesignerState.version;
  const versionSelect = document.getElementById("bibleVersionSelect");
  const requestedControlVersion = versionSelect?.value;
  const suggestions = options.showAll
    ? await bibleReferenceAllBooks()
    : await bibleReferenceSuggestionsForInput(requestedInput, () => requestId === bibleReferenceSuggestionsRequestId);
  if (
    requestId !== bibleReferenceSuggestionsRequestId ||
    referenceInput.value !== requestedInput ||
    bibleDesignerState.version !== requestedVersion ||
    versionSelect?.value !== requestedControlVersion
  ) return;
  if (!suggestions.length) {
    hideBibleReferenceSuggestions();
    return;
  }

  suggestionsEl.innerHTML = "";
  const fragment = document.createDocumentFragment();
  suggestions.forEach((suggestion, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.id = `bibleReferenceSuggestion-${index}`;
    button.className = "bible-reference-suggestion";
    button.setAttribute("role", "option");
    button.dataset.referenceValue = suggestion.value;
    button.textContent = suggestion.label;
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      void applyBibleReferenceSuggestion(suggestion);
    });
    fragment.appendChild(button);
  });
  suggestionsEl.appendChild(fragment);
  suggestionsEl.hidden = false;
  positionBibleReferenceSuggestionsOverlay();
  referenceInput.setAttribute("aria-expanded", "true");
  document.getElementById("bibleReferenceToggle")?.setAttribute("aria-expanded", "true");
  if (bibleReferenceSuggestionIndex >= suggestions.length) {
    setSharedRendererState({ bibleReferenceSuggestionIndex: suggestions.length - 1 });
  }
  if (bibleReferenceSuggestionIndex < 0) {
    setSharedRendererState({ bibleReferenceSuggestionIndex: 0 });
  }
  updateBibleReferenceSuggestionActiveState();
}

function isBibleReferenceSuggestionsOpen() {
  const suggestionsEl = document.getElementById("bibleReferenceSuggestions");
  return Boolean(suggestionsEl && suggestionsEl.hidden === false);
}

function bibleQueueItemDisplayNames(item) {
  const bible = item?.bible || {};
  // item.path is the identity of a scheduled scripture, so the reference it
  // encodes decides the label. Verse metadata stored on the entry can describe a
  // wider passage than this row, which would otherwise label sibling rows alike.
  const pathEntry = parseBibleQueuePath(item?.path);
  const reference = normalizeScriptureReference(pathEntry?.reference || bible.reference);
  const parsedReference = parseScriptureReference(reference);
  const book = String(parsedReference.book || bible.book || "").trim();
  const chapter = Number.isFinite(parsedReference.chapter)
    ? parsedReference.chapter
    : Number.isFinite(bible.chapter)
      ? bible.chapter
      : null;
  let fullReference = reference || "Bible";
  if (book && chapter && !parsedReference.verseSelector) {
    fullReference = referenceForBibleVerseNumbers(book, chapter, bibleSelectedVersesForEntry(bible));
  }
  // Keep short names like John readable and save space for longer books.
  const abbreviation = String(bible.bookAbbreviation || "").trim();
  const shortenBook = book.length > 8 && abbreviation && abbreviation.length < book.length &&
    String(bible.book || "").trim().toLowerCase() === book.toLowerCase();
  const shortReference = shortenBook
    ? abbreviation + fullReference.slice(book.length)
    : fullReference;

  // Reopened projects store the version key only. Fresh entries can also
  // supply their translation directly while the version list is loading.
  const version = String(pathEntry?.version || bible.version || "").trim();
  const metadata = bibleVersionMetadataByKey.get(version);
  const saved = bible.version === version ? bible.attribution : null;
  const official = [metadata?.attribution?.abbreviation, saved?.abbreviation]
    .find(value => value && value !== version);
  const name = [metadata?.version, saved?.version].find(value => value && value !== version);
  const translation = isWebBibleVersion(version)
    ? official || name || metadata?.providerLabel || "API.Bible"
    : scriptureDisplayReference("", version, { abbreviation: official });
  const fullTranslation = name && translation && name !== translation
    ? `${name} (${translation})`
    : translation;
  return {
    label: [shortReference, translation].filter(Boolean).join(" · "),
    title: [fullReference, fullTranslation].filter(Boolean).join(" · "),
  };
}

function isBiblePresentationActive() {
  return isActiveMediaWindow() && activeMediaWindowContentType === "bible";
}

// True when the current live output (audience window, lower third, or the live
// queue item) is already a scripture. Used to decide whether switching the live
// presentation to a different verse needs an interrupt confirmation.
function isScripturePresentationLive() {
  if (isBiblePresentationActive()) return true;
  if (bibleShowNowModeActive) return true;
  if (isBibleLowerThirdFeatureEnabled() && bibleLowerThirdOutputActive) return true;
  const liveItem = matchingLiveQueueItem();
  return Boolean(liveItem && isQueueItemBible(liveItem));
}

// True when the live scripture output is already mirroring the current bible
// selection through one of the preview-sync paths, so editing/selecting it pushes
// straight to the output without a separate show-now. This is only the case for
// show-now mode (audience or lower third) and for editing the live queue
// scripture in place while the selection still resolves to that same queue item.
// Selecting a different verse than the one that is live falls through to false so
// the caller can take the new selection live explicitly.
function biblePreviewMirrorsLiveOutput() {
  if (isBibleShowNowLiveMode()) return true;
  if (
    bibleShowNowModeActive &&
    (bibleLowerThirdOutputActive || hasLowerThirdOutputSelected())
  ) {
    return true;
  }
  if (
    isQueuePlaying &&
    isBibleEditorTargetLiveItem() &&
    bibleEntryMatchesQueueItemShallow(bibleDesignerState, mediaQueue[currentQueueIndex])
  ) {
    return true;
  }
  return false;
}

function clearBibleVerseDragVisualState() {
  bibleVerseDragPayload = null;
  hideQueueDropIndicator();
  document.querySelectorAll(".bible-verse-row--dragging").forEach((el) => {
    el.classList.remove("bible-verse-row--dragging");
  });
}

function bibleVerseDragPayloadFromDataTransfer(dataTransfer) {
  if (bibleVerseDragPayload) return bibleVerseDragPayload;
  if (!dataTransferHasType(dataTransfer, BIBLE_VERSE_DRAG_MIME)) return null;
  try {
    const raw = dataTransfer.getData(BIBLE_VERSE_DRAG_MIME);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function cleanBibleVerseTextForDisplay(value) {
  const text = String(value || "");
  if (!text.includes("{")) return collapseBibleDisplayLineWhitespace(text);
  let result = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char !== "{") {
      result += char;
      index += 1;
      continue;
    }

    let depth = 1;
    let closeIndex = index + 1;
    while (closeIndex < text.length && depth > 0) {
      const closeChar = text[closeIndex];
      if (closeChar === "{") depth += 1;
      if (closeChar === "}") depth -= 1;
      closeIndex += 1;
    }
    if (depth > 0) {
      result += char;
      index += 1;
      continue;
    }
    index = closeIndex;
  }
  return collapseBibleDisplayLineWhitespace(result);
}

function collapseBibleDisplayLineWhitespace(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/[^\S\r\n]+/g, " "))
    .join("\n")
    .trim();
}

function buildBibleTextMessage(entry = bibleDesignerState, opts = {}) {
  const style = {
    fontFamily: entry.fontFamily || bibleDesignerState.fontFamily,
    fontFamilyOverride: entry.fontFamilyOverride === true,
    fontSize: Number.isFinite(entry.fontSize) ? entry.fontSize : bibleDesignerState.fontSize,
    autosizeMode: normalizeScriptureAutosizeMode(
      entry.autosizeMode || bibleDesignerState.autosizeMode,
    ),
    minFontSize: normalizeScriptureMinFontSize(
      Number.isFinite(entry.minFontSize) ? entry.minFontSize : bibleDesignerState.minFontSize,
      Number.isFinite(entry.fontSize) ? entry.fontSize : bibleDesignerState.fontSize,
    ),
    autoSplit:
      typeof entry.autoSplit === "boolean"
        ? entry.autoSplit
        : bibleDesignerState.autoSplit !== false,
    autosizeGroupFontSize: Number.isFinite(entry.autosizeGroupFontSize)
      ? normalizeScriptureFontSize(entry.autosizeGroupFontSize)
      : undefined,
    autosizeGroupScope:
      typeof entry.autosizeGroupScope === "string" ? entry.autosizeGroupScope : "",
    color: entry.color || bibleDesignerState.color,
    backgroundColor: entry.backgroundColor || bibleDesignerState.backgroundColor,
    backgroundPath: entry.backgroundPath || "",
    lowerThirdColor:
      entry.lowerThirdColor ||
      bibleDesignerState.lowerThirdColor ||
      SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
    lowerThirdChromaKeyColor:
      entry.lowerThirdChromaKeyColor ||
      bibleDesignerState.lowerThirdChromaKeyColor ||
      SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR,
    lowerThirdFontFamily:
      entry.lowerThirdFontFamily || bibleDesignerState.lowerThirdFontFamily || "",
    lowerThirdFontFamilyOverride: entry.lowerThirdFontFamilyOverride === true,
    lowerThirdFontSize: Number.isFinite(entry.lowerThirdFontSize)
      ? entry.lowerThirdFontSize
      : bibleDesignerState.lowerThirdFontSize,
    lowerThirdBarBackgroundColor:
      entry.lowerThirdBarBackgroundColor ||
      bibleDesignerState.lowerThirdBarBackgroundColor ||
      SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
    lowerThirdBarBackgroundPath:
      entry.lowerThirdBarBackgroundPath ||
      bibleDesignerState.lowerThirdBarBackgroundPath ||
      "",
  };
  const look = normalizeScriptureLook(opts.look || entry.look || bibleDesignerState.look);
  const isLowerThird = look === SCRIPTURE_LOOK_LOWER_THIRD;
  const backgroundUrl = style.backgroundPath ? pathToMediaUrl(style.backgroundPath) : "";
  const backgroundVideo = !isLowerThird && /\.(mp4|m4v|mov|mkv|webm)$/i.test(style.backgroundPath)
    ? backgroundUrl
    : "";
  const fullBodyText = cleanBibleVerseTextForDisplay(entry.text);
  const attribution = biblePresentationAttribution(entry);
  const requiresAttribution = Boolean(
    attribution?.requiresAttribution ||
      (isWebBibleVersion(entry.version) && attribution?.publicDomain !== true),
  );
  const attributionLine =
    attribution?.publicDomain === true
      ? ""
      : String(attribution?.shortText || attribution?.text || "").trim();
  const referenceText = scriptureDisplayReference(entry.reference, entry.version, attribution);
  const referencePresentation = scriptureReferencePresentationForBackground(
    style.backgroundColor,
    { forceLight: isLowerThird || Boolean(style.backgroundPath) },
  );
  const message = {
    text: `${entry.text || ""}\n\n${referenceText}`.trim(),
    reference: entry.reference || "",
    version: entry.version || "KJV",
    book: entry.book || "",
    chapter: Number.isFinite(entry.chapter) ? entry.chapter : 0,
    verse: Number.isFinite(entry.verse) ? entry.verse : 0,
    verseEnd: Number.isFinite(entry.verseEnd) ? entry.verseEnd : 0,
    ...style,
    color: isLowerThird ? style.lowerThirdColor : style.color,
    backgroundColor: isLowerThird ? style.lowerThirdChromaKeyColor : style.backgroundColor,
    backgroundPath: isLowerThird ? "" : style.backgroundPath,
    backgroundImage: !isLowerThird && imageRegex.test(style.backgroundPath) ? backgroundUrl : "",
    backgroundVideo,
    backgroundVideoSync: backgroundVideo ? currentBibleBackgroundVideoSync() : null,
    chromaKeyColor: style.lowerThirdChromaKeyColor,
    referenceText,
    attribution,
    attributionText: attributionLine,
    requiresAttribution,
    referenceColor: referencePresentation.color,
    referenceTextShadow: referencePresentation.shadow,
    referenceFontSize: SCRIPTURE_REFERENCE_FONT_SIZE,
    labelFontSize: SCRIPTURE_LABEL_FONT_SIZE,
    headingFontSize: SCRIPTURE_HEADING_FONT_SIZE,
    fontWeight: SCRIPTURE_FONT_WEIGHT,
    lineHeight: SCRIPTURE_LINE_HEIGHT,
    look,
    fullBodyText,
    lowerThirdSegments: [],
    lowerThirdSegmentIndex: 0,
    lowerThirdSegmentCount: 0,
    bodyText: fullBodyText,
    position: { vertical: "center", horizontal: "center" },
  };
  if (isLowerThird) {
    const outputSize =
      opts.outputSize || selectedBiblePreviewOutputSize("lowerThirdDspSelct");
    const resolvedTheme = resolvedThemeForItem(entry, "scripture", "lowerThird", outputSize);
    const lowerThirdTypography = {
      fontFamily: style.lowerThirdFontFamily || style.fontFamily,
      fontSize: style.lowerThirdFontSize || SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE,
      minFontSize: SCRIPTURE_ABSOLUTE_MIN_BODY_FONT_SIZE,
      fontWeight: SCRIPTURE_FONT_WEIGHT,
      lineHeight: 1.18,
      autosizeMode: SCRIPTURE_AUTOSIZE_FIT,
      maxLines: 2,
    };
    const resolved = renderScriptureForTarget(
      { ...entry, attribution, text: fullBodyText, ...style },
      {
        outputRole: "lowerThird",
        includeVerseNumbers: false,
        outputSize,
        activeSlideId: opts.activeSlideId || entry.currentLowerThirdSlideId,
        style: lowerThirdTypography,
        typography: {
          ...(resolvedTheme?.typography || lowerThirdTypography),
          ...(style.lowerThirdFontFamilyOverride
            ? { fontFamily: lowerThirdTypography.fontFamily }
            : {}),
          maxLines: 2,
        },
        forceAutoSplit: true,
      },
      resolvedTheme,
    );
    const resolvedSegments = resolved.presentation.slides.map((unit) => ({
      text: unit.bodyText,
      slideId: unit.slideId,
    }));
    const resolvedSegmentIndex = Math.max(
      0,
      resolved.presentation.slides.findIndex(
        (unit) => unit.slideId === resolved.activeUnit?.slideId,
      ),
    );
    const lowerThirdResult = {
      ...enrichLowerThirdPresentationMessage(message, pathToMediaUrl),
      ...resolved.message,
      bodyText: resolved.activeUnit?.bodyText || "",
      text: resolved.activeUnit?.bodyText || "",
      lowerThirdSegments: resolvedSegments,
      lowerThirdSegmentIndex: resolvedSegmentIndex,
      lowerThirdSegmentCount: resolvedSegments.length,
      color: message.color,
      fontFamilyOverride: style.lowerThirdFontFamilyOverride,
      lowerThirdFontFamilyOverride: style.lowerThirdFontFamilyOverride,
      lowerThirdFontFamily: style.lowerThirdFontFamily || style.fontFamily,
      backgroundColor: message.backgroundColor,
      chromaKeyColor: message.chromaKeyColor,
      backgroundPath: "",
      backgroundImage: "",
      backgroundVideo: "",
      resolvedPresentation: resolved.presentation,
      resolvedUnit: resolved.activeUnit,
      slideId: resolved.activeUnit?.slideId || null,
      layoutKey: resolved.presentation.layoutKey,
      resolvedLayout: resolved.activeUnit?.layout || null,
    };
    return resolvedTheme
      ? themedLowerThirdMessage(lowerThirdResult, resolvedTheme)
      : lowerThirdResult;
  }
  const outputSize = opts.outputSize || selectedBiblePreviewOutputSize("dspSelct");
  const resolvedTheme = resolvedThemeForItem(entry, "scripture", "audience", outputSize);
  const resolved = renderScriptureForTarget(
    {
      ...entry,
      attribution,
      text: fullBodyText,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      minFontSize: style.minFontSize,
      autosizeMode: style.autosizeMode,
      autoSplit: style.autoSplit,
      lineHeight: SCRIPTURE_LINE_HEIGHT,
      fontWeight: SCRIPTURE_FONT_WEIGHT,
    },
    {
      outputRole: "audience",
      includeVerseNumbers: false,
      outputSize,
      activeSlideId: opts.activeSlideId || entry.currentSlideId,
      style,
      typography: style.fontFamilyOverride
        ? { ...(resolvedTheme?.typography || style), fontFamily: style.fontFamily }
        : undefined,
    },
    resolvedTheme,
  );
  const audienceResult = {
    ...message,
    ...resolved.message,
    passageReference: entry.reference,
    fontFamilyOverride: style.fontFamilyOverride,
    fontFamily: style.fontFamilyOverride ? style.fontFamily : resolved.message.fontFamily,
    color: message.color,
    backgroundColor: message.backgroundColor,
    backgroundPath: message.backgroundPath,
    backgroundImage: message.backgroundImage,
    backgroundVideo: message.backgroundVideo,
    backgroundVideoSync: message.backgroundVideoSync,
    referenceColor: message.referenceColor,
    referenceTextShadow: message.referenceTextShadow,
    referenceFontSize: message.referenceFontSize,
    transition: entry.transition || message.transition,
  };
  return resolvedTheme
    ? themedAudienceMessage(audienceResult, resolvedTheme)
    : audienceResult;
}

function selectScriptureResolvedSlide(entry, presentation, slideId) {
  const unit = presentation?.slides?.find((slide) => slide.slideId === slideId);
  if (!unit || !entry) return false;
  entry.currentSlideId = unit.slideId;
  const lowerThirdPresentation = buildBibleTextMessage(entry, {
    look: SCRIPTURE_LOOK_LOWER_THIRD,
  }).resolvedPresentation;
  const cursor = scriptureCursorForSlide(unit, presentation?.slides || []);
  const mappedLowerThirdSlide = resolveScriptureSlideForCursor(
    lowerThirdPresentation?.slides || [],
    cursor,
  );
  let lowerThirdIndex = (lowerThirdPresentation?.slides || []).findIndex(
    (slide) => slide.slideId === mappedLowerThirdSlide?.slideId,
  );
  if (lowerThirdIndex < 0) lowerThirdIndex = 0;
  const lowerThirdSlide = lowerThirdPresentation?.slides?.[lowerThirdIndex] || null;
  // Audience navigation is the canonical Scripture cursor. If the operator
  // had manually cued a lower third, choosing an audience slide intentionally
  // resumes linked following from this content unit.
  entry.lowerThirdSegmentIndex = lowerThirdIndex;
  entry.currentLowerThirdSlideId = lowerThirdSlide?.slideId || null;
  if (entry === bibleDesignerState) bibleDesignerState.currentSlideId = unit.slideId;
  for (const index of [previewCueIndex, currentQueueIndex]) {
    const item = Number.isInteger(index) ? mediaQueue[index] : null;
    if (!item || !bibleEntryMatchesQueueItemShallow(entry, item)) continue;
    item.currentSlideId = unit.slideId;
    if (item.bible && typeof item.bible === "object") {
      item.bible.currentSlideId = unit.slideId;
      item.bible.lowerThirdSegmentIndex = lowerThirdIndex;
      item.bible.currentLowerThirdSlideId = lowerThirdSlide?.slideId || null;
    }
  }
  const targetIndex = currentBibleEditorTargetIndex();
  const targetItem = targetIndex >= 0 ? mediaQueue[targetIndex] : null;
  const source = scripturePresentationSource(entry, {
    item: targetItem,
    scheduleIndex: targetIndex,
  });
  if (
    !["live", "taking"].includes(scripturePresentation.state.status) ||
    scripturePresentation.state.source?.id === source.id
  ) {
    if (scripturePresentation.state.source?.id !== source.id) {
      scripturePresentation.dispatch({ type: "SOURCE_PREVIEWED", source, cursor });
    }
    scripturePresentation.dispatch({
      type: "LOWER_THIRD_FOLLOW_SET",
      follow: SCRIPTURE_FOLLOW_MODE.LINKED,
      slideId: lowerThirdSlide?.slideId || null,
    });
    scripturePresentation.dispatch({
      type: "CURSOR_CHANGED",
      sourceId: source.id,
      cursor,
      lowerThirdSlideId: lowerThirdSlide?.slideId || null,
    });
  }
  applyBiblePreview(entry, {
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  saveMediaFile();
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  return true;
}

function hideBibleSlideNavigator() {
  const navigator = document.getElementById("bibleSlideNavigator");
  if (navigator) navigator.hidden = true;
  document.getElementById("bibleSlideThumbnailList")?.replaceChildren();
  const status = document.getElementById("bibleSlideStatus");
  if (status) status.textContent = "";
  const previous = document.getElementById("biblePrevSlideBtn");
  const next = document.getElementById("bibleNextSlideBtn");
  if (previous) previous.disabled = true;
  if (next) next.disabled = true;
}

function renderBibleSlideNavigator(entry, presentation) {
  const navigator = document.getElementById("bibleSlideNavigator");
  const list = document.getElementById("bibleSlideThumbnailList");
  const status = document.getElementById("bibleSlideStatus");
  const previous = document.getElementById("biblePrevSlideBtn");
  const next = document.getElementById("bibleNextSlideBtn");
  if (!navigator || !list || !status || !previous || !next) return;
  const slides = presentation?.slides || [];
  navigator.hidden = slides.length <= 1;
  list.replaceChildren();
  if (slides.length <= 1) {
    status.textContent = "";
    previous.disabled = true;
    next.disabled = true;
    return;
  }
  const foundIndex = slides.findIndex(
    (slide) => slide.slideId === presentation.navigation?.activeSlideId,
  );
  const activeIndex = foundIndex >= 0 ? foundIndex : 0;
  slides.forEach((unit, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bible-slide-thumbnail";
    button.dataset.slideId = unit.slideId;
    button.dataset.layoutKey = presentation.layoutKey;
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", index === activeIndex ? "true" : "false");
    button.classList.toggle("is-active", index === activeIndex);
    button.textContent = unit.bodyText || "";
    button.dir = "auto";
    button.addEventListener("click", () => {
      selectScriptureResolvedSlide(entry, presentation, unit.slideId);
    });
    list.appendChild(button);
  });
  const nextLabel = slides[activeIndex + 1]?.referenceText;
  status.textContent = `Slide ${activeIndex + 1} of ${slides.length}${nextLabel ? ` · Next: ${nextLabel}` : ""}`;
  previous.disabled = activeIndex <= 0;
  next.disabled = activeIndex >= slides.length - 1;
  previous.onclick = () => {
    const unit = slides[activeIndex - 1];
    if (unit) selectScriptureResolvedSlide(entry, presentation, unit.slideId);
  };
  next.onclick = () => {
    const unit = slides[activeIndex + 1];
    if (unit) selectScriptureResolvedSlide(entry, presentation, unit.slideId);
  };
}

function bibleAudiencePreviewIsLive(previewMessage) {
  return Boolean(
    isBiblePresentationActive() &&
      resolvedPreviewMessagesMatch(lastAudienceBibleTextMessage, previewMessage),
  );
}

function liveBibleAudienceVerseNumbers() {
  if (!isBiblePresentationActive() || !lastAudienceBibleTextMessage) return new Set();
  const liveMessage = lastAudienceBibleTextMessage;
  const sameBook =
    String(liveMessage.book || "").trim().toLocaleLowerCase() ===
    String(bibleDesignerState.book || "").trim().toLocaleLowerCase();
  const sameChapter = Number(liveMessage.chapter) === Number(bibleDesignerState.chapter);
  const sameVersion =
    !liveMessage.version ||
    !bibleDesignerState.version ||
    String(liveMessage.version).trim().toLocaleLowerCase() ===
      String(bibleDesignerState.version).trim().toLocaleLowerCase();
  if (!sameBook || !sameChapter || !sameVersion) return new Set();

  const resolvedVerses = lastAudienceBibleTextMessage.resolvedUnit?.verseNumbers;
  if (Array.isArray(resolvedVerses) && resolvedVerses.length > 0) {
    return new Set(resolvedVerses.map(Number).filter((verse) => Number.isFinite(verse)));
  }
  const start = Math.max(0, Math.trunc(Number(liveMessage.verse) || 0));
  const end = Math.max(start, Math.trunc(Number(liveMessage.verseEnd) || start));
  const verses = new Set();
  for (let verse = start; verse <= end && verse > 0; verse += 1) verses.add(verse);
  return verses;
}

function syncBibleShowNowButton(live) {
  const button = document.getElementById("bibleShowNowBtn");
  if (!button) return;
  button.textContent = live ? "Live" : "Take Live";
  button.disabled = live;
  button.classList.toggle("is-live-status", live);
  button.title = live
    ? "This Scripture is live on the audience display"
    : "Present this Scripture on the audience display";
}

function syncBibleOperatorPreviewState(previewMessage = null, { preserveLive = false } = {}) {
  const shell = document.getElementById("bibleAudiencePreviewShell");
  if (!shell) return false;
  const message = previewMessage || buildBibleTextMessage(bibleDesignerState, {
    look: SCRIPTURE_LOOK_FULLSCREEN,
  });
  const hasCue = Boolean(String(message?.bodyText || message?.text || "").trim());
  const wasLive = Boolean(
    document.getElementById("bibleShowNowBtn")?.classList.contains("is-live-status"),
  );
  const live = hasCue && (
    bibleAudiencePreviewIsLive(message) ||
    ((preserveLive || bibleLiveSyncPending > 0) && wasLive && isBiblePresentationActive())
  );
  renderOperatorPreviewState(shell, { live, cued: hasCue });
  syncBibleShowNowButton(live);
  syncBibleVerseListSelection();
  return live;
}

function waitForBiblePreviewFonts(entry = bibleDesignerState) {
  const lowerThirdEnabled = isBibleLowerThirdFeatureEnabled();
  const themeFonts = [];
  if (appliedPresentationTheme) {
    const audienceTheme = resolveThemeForTarget({
      theme: appliedPresentationTheme,
      contentKind: "scripture",
      outputRole: "audience",
      outputSize: selectedBiblePreviewOutputSize("dspSelct"),
    });
    const lowerThirdTheme = lowerThirdEnabled
      ? resolveThemeForTarget({
          theme: appliedPresentationTheme,
          contentKind: "scripture",
          outputRole: "lowerThird",
          outputSize: selectedBiblePreviewOutputSize("lowerThirdDspSelct"),
        })
      : null;
    themeFonts.push(
      audienceTheme.typography?.fontFamily,
      lowerThirdTheme?.typography?.fontFamily,
    );
  }
  return Promise.all([
    waitForScriptureFonts(entry),
    waitForTextFonts(themeFonts.filter(Boolean), {
      documentRef: globalThis.document,
      sample: cleanBibleVerseTextForDisplay(entry.text) || "EMS",
      fontSize: entry.fontSize || SCRIPTURE_BODY_FONT_SIZE,
    }),
  ]);
}

function applyBiblePreview(entry = bibleDesignerState, opts = {}) {
  const renderToken = Number.isFinite(opts.renderToken)
    ? opts.renderToken
    : ++biblePreviewRenderToken;
  if (renderToken !== biblePreviewRenderToken) return;
  const wasHidden = document.getElementById("bibleWorkspace")?.hidden === true;
  if (opts.show !== false) showBibleWorkspace();
  const lowerThirdEnabled = isBibleLowerThirdFeatureEnabled();
  const panel = document.getElementById("biblePreviewPanel");
  const audienceShell = document.getElementById("bibleAudiencePreviewShell");
  const audienceRender = document.getElementById("biblePreviewRender");
  const audienceReference = document.getElementById("biblePreviewReference");
  const audienceText = document.getElementById("biblePreviewText");
  const lowerThirdRender = document.getElementById("bibleLowerThirdPreviewRender");
  const lowerThirdReference = document.getElementById("bibleLowerThirdPreviewReference");
  const lowerThirdText = document.getElementById("bibleLowerThirdPreviewText");
  const title = document.getElementById("bibleWorkspaceTitle");
  const backgroundVideo = document.getElementById("biblePreviewBackgroundVideo");
  if (
    !panel ||
    !audienceShell ||
    !audienceRender ||
    !audienceReference ||
    !audienceText ||
    (lowerThirdEnabled && (!lowerThirdRender || !lowerThirdReference || !lowerThirdText))
  ) {
    return;
  }
  syncLowerThirdFeatureAvailability();
  const previewEntry = entry === bibleDesignerState ? bibleDesignerState : entry;
  const previewSourceKey = [
    previewEntry.version || "",
    normalizeScriptureReference(previewEntry.reference || ""),
    previewEntry.text || "",
  ].join("\u0000");
  const sourceChanged = previewSourceKey !== bibleLowerThirdPreviewSourceKey;
  if (sourceChanged) {
    bibleLowerThirdPreviewSourceKey = previewSourceKey;
    previewEntry.lowerThirdSegmentIndex = 0;
    previewEntry.currentLowerThirdSlideId = null;
    document.getElementById("bibleLowerThirdCueList")?.replaceChildren();
    audienceText
      .querySelectorAll("mark.operator-lower-third-selection")
      .forEach((mark) => mark.replaceWith(document.createTextNode(mark.textContent || "")));
    audienceText.normalize();
  }
  if (!opts.fontsReadyRetry) {
    if (wasHidden && sourceChanged && opts.show !== false) {
      audienceText.textContent = "";
      audienceReference.textContent = "";
      if (title) title.textContent = "";
      if (lowerThirdEnabled) {
        lowerThirdText.textContent = "";
        lowerThirdReference.textContent = "";
      }
      document.getElementById("bibleSlideThumbnailList")?.replaceChildren();
    }
    const themeFonts = [];
    if (appliedPresentationTheme) {
      const audienceTheme = resolveThemeForTarget({
        theme: appliedPresentationTheme,
        contentKind: "scripture",
        outputRole: "audience",
        outputSize: selectedBiblePreviewOutputSize("dspSelct"),
      });
      const lowerThirdTheme = lowerThirdEnabled
        ? resolveThemeForTarget({
            theme: appliedPresentationTheme,
            contentKind: "scripture",
            outputRole: "lowerThird",
            outputSize: selectedBiblePreviewOutputSize("lowerThirdDspSelct"),
          })
        : null;
      themeFonts.push(
        audienceTheme.typography?.fontFamily,
        lowerThirdTheme?.typography?.fontFamily,
      );
    }
    void Promise.all([
      waitForScriptureFonts(previewEntry),
      waitForTextFonts(themeFonts.filter(Boolean), {
        documentRef: globalThis.document,
        sample: cleanBibleVerseTextForDisplay(previewEntry.text) || "EMS",
        fontSize: previewEntry.fontSize || SCRIPTURE_BODY_FONT_SIZE,
      }),
    ]).then(() => {
      if (
        renderToken !== biblePreviewRenderToken ||
        previewSourceKey !== bibleLowerThirdPreviewSourceKey
      ) return;
      applyBiblePreview(previewEntry, {
        ...opts,
        show: false,
        fontsReadyRetry: true,
        renderToken,
      });
    });
    return;
  }
  if (renderToken !== biblePreviewRenderToken) return;
  const audienceMessage = buildBibleTextMessage(previewEntry, {
    look: SCRIPTURE_LOOK_FULLSCREEN,
  });
  const lowerThirdMessage = lowerThirdEnabled
    ? buildBibleTextMessage(previewEntry, {
        look: SCRIPTURE_LOOK_LOWER_THIRD,
      })
    : null;
  renderBibleSlideNavigator(previewEntry, audienceMessage.resolvedPresentation);
  panel.hidden = false;
  audienceShell.style.backgroundColor = audienceMessage.backgroundColor;
  const lowerThirdShell = document.getElementById("bibleLowerThirdPreviewShell");
  queueBiblePreviewMediaWindowSizeRefresh();
  syncBiblePreviewOutputScale();
  if (audienceMessage.backgroundImage) {
    audienceShell.style.backgroundImage = appCssUrl(audienceMessage.backgroundImage);
  } else {
    audienceShell.style.backgroundImage = "";
  }
  if (backgroundVideo) {
    if (audienceMessage.backgroundVideo) {
      if (backgroundVideo.src !== audienceMessage.backgroundVideo) {
        backgroundVideo.src = audienceMessage.backgroundVideo;
      }
      backgroundVideo.hidden = false;
      backgroundVideo.muted = true;
      backgroundVideo.defaultMuted = true;
      backgroundVideo.loop = true;
      void backgroundVideo.play().catch(() => {});
    } else {
      backgroundVideo.pause();
      backgroundVideo.removeAttribute("src");
      backgroundVideo.load();
      backgroundVideo.hidden = true;
    }
  }
  if (title) {
    // Resolved Scripture references already include the version. Appending
    // message.version here produced labels such as “Genesis 1:11 NKJV NKJV”.
    title.textContent = audienceMessage.reference || "Bible";
  }
  applyScriptureRenderToPreview(
    audienceRender,
    audienceText,
    audienceReference,
    audienceMessage,
  );
  applyOperatorSelectionContrast(audienceRender, audienceMessage);
  markAudiencePreviewTextSelection(audienceText, lowerThirdMessage?.bodyText);
  syncBibleOperatorPreviewState(audienceMessage, { preserveLive: Boolean(opts.preserveLive) });
  reportWebBiblePreviewUsage(audienceMessage);
  if (lowerThirdEnabled && lowerThirdMessage) {
    const lowerThirdLive = Boolean(
      bibleLowerThirdOutputActive &&
        activeLowerThirdContentType === "bible" &&
        bibleLowerThirdLiveCueKey ===
          bibleLowerThirdCueKey(lowerThirdMessage.lowerThirdSegmentIndex, previewEntry),
    );
    renderLowerThirdPreview({
      shell: lowerThirdShell,
      render: lowerThirdRender,
      body: lowerThirdText,
      reference: lowerThirdReference,
      message: lowerThirdMessage,
      outputSize: selectedBiblePreviewOutputSize("lowerThirdDspSelct"),
      renderMessage: applyScriptureRenderToPreview,
      live: lowerThirdLive,
      cued:
        Array.isArray(lowerThirdMessage.lowerThirdSegments) &&
        lowerThirdMessage.lowerThirdSegments.length > 0,
    });
  }
  syncBibleBackgroundLabel(audienceMessage.backgroundPath);
  syncBibleLookControls(lowerThirdMessage || audienceMessage);
}

function syncBibleLookControls(message) {
  const lookSelect = document.getElementById("bibleLookSelect");
  const lowerThirdControls = document.getElementById("bibleLowerThirdCuePanel");
  const status = document.getElementById("bibleLowerThirdStatus");
  const prevButton = document.getElementById("bibleLowerThirdPrevBtn");
  const nextButton = document.getElementById("bibleLowerThirdNextBtn");
  if (!isBibleLowerThirdFeatureEnabled()) {
    if (lookSelect) lookSelect.value = SCRIPTURE_LOOK_FULLSCREEN;
    if (lowerThirdControls) lowerThirdControls.hidden = true;
    if (status) status.textContent = "";
    if (prevButton) prevButton.disabled = true;
    if (nextButton) nextButton.disabled = true;
    return;
  }
  const controlMessage =
    message || buildBibleTextMessage(bibleDesignerState, { look: SCRIPTURE_LOOK_LOWER_THIRD });
  const look = normalizeScriptureLook(bibleDesignerState.look || controlMessage.look);
  const count = Number.isFinite(controlMessage.lowerThirdSegmentCount)
    ? controlMessage.lowerThirdSegmentCount
    : 0;
  const segmentCount = Math.max(0, Math.trunc(count));
  const rawIndex = Number.isFinite(controlMessage.lowerThirdSegmentIndex)
    ? Math.trunc(controlMessage.lowerThirdSegmentIndex)
    : 0;
  const index = segmentCount > 0
    ? Math.max(0, Math.min(segmentCount - 1, rawIndex))
    : 0;
  if (lookSelect) lookSelect.value = look;
  if (lowerThirdControls) lowerThirdControls.hidden = false;
  if (status) {
    status.textContent =
      `Cue ${segmentCount > 0 ? index + 1 : 0} of ${segmentCount}`;
    status.hidden = segmentCount <= 1;
  }
  if (prevButton) {
    prevButton.hidden = segmentCount <= 1;
    prevButton.disabled = index <= 0;
  }
  if (nextButton) {
    nextButton.hidden = segmentCount <= 1;
    nextButton.disabled = segmentCount <= 0 || index >= segmentCount - 1;
  }
  const cueList = document.getElementById("bibleLowerThirdCueList");
  if (cueList) cueList.hidden = segmentCount <= 1;
  renderBibleLowerThirdCueList(controlMessage.lowerThirdSegments, index);
}

function bibleLowerThirdCueKey(
  index = bibleDesignerState.lowerThirdSegmentIndex,
  entry = bibleDesignerState,
) {
  return `${entry?.text || ""}\u0000${index}`;
}

function renderBibleLowerThirdCueList(rawSegments, selectedIndex) {
  const list = document.getElementById("bibleLowerThirdCueList");
  if (!list) return;
  const segments = normalizeLowerThirdSegments(rawSegments);
  list.replaceChildren();
  let selectedIsLive = false;
  segments.forEach((segment, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "bible-lower-third-cue-row";
    row.dataset.cueIndex = String(index);
    row.setAttribute("role", "option");
    row.title = "Click to cue; double-click to show live";
    row.setAttribute("aria-selected", index === selectedIndex ? "true" : "false");
    row.classList.toggle("is-cued", index === selectedIndex);
    const isLive = bibleLowerThirdOutputActive && bibleLowerThirdLiveCueKey === bibleLowerThirdCueKey(index);
    if (isLive && index === selectedIndex) selectedIsLive = true;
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
  const selectedRow = list.querySelector(".is-cued");
  selectedRow?.scrollIntoView?.({ block: "nearest" });
  const previewRender = document.getElementById("bibleLowerThirdPreviewRender");
  if (previewRender) {
    previewRender.classList.toggle("is-operator-live", selectedIsLive);
    previewRender.classList.toggle("is-operator-cued", !selectedIsLive && segments.length > 0);
    previewRender.dataset.operatorPreviewState = selectedIsLive
      ? "live"
      : segments.length > 0
        ? "cued"
        : "";
  }
  const showButton = document.getElementById("bibleLowerThirdShowBtn");
  if (showButton) {
    showButton.disabled = segments.length === 0;
    showButton.textContent = bibleLowerThirdOutputActive ? "Update" : "Show";
  }
}

function persistBibleLowerThirdCueState() {
  const targetIndex = currentBibleEditorTargetIndex();
  const indexes = new Set();
  if (
    targetIndex >= 0 &&
    targetIndex < mediaQueue.length &&
    isQueueItemBible(mediaQueue[targetIndex])
  ) {
    indexes.add(targetIndex);
  }
  if (
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    isQueueItemBible(mediaQueue[currentQueueIndex]) &&
    bibleEntryMatchesQueueItemShallow(
      bibleDesignerState,
      mediaQueue[currentQueueIndex],
    )
  ) {
    indexes.add(currentQueueIndex);
  }
  if (indexes.size === 0) return false;
  for (const index of indexes) {
    const item = mediaQueue[index];
    Object.assign(item, {
      currentSlideId: bibleDesignerState.currentSlideId || null,
      bible: {
        ...(item.bible || {}),
        lowerThirdSegmentIndex: bibleDesignerState.lowerThirdSegmentIndex,
        currentSlideId: bibleDesignerState.currentSlideId || null,
        currentLowerThirdSlideId: bibleDesignerState.currentLowerThirdSlideId || null,
      },
    });
  }
  renderQueue();
  saveMediaFile();
  return true;
}

async function commitBibleDesignerRenderState({ rebuildLowerThird = false } = {}) {
  await syncBibleStateFromControls();
  if (rebuildLowerThird) {
    bibleDesignerState.lowerThirdSegmentIndex = 0;
    bibleDesignerState.currentLowerThirdSlideId = null;
  }
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (await syncBibleDesignerStateToPreviewedQueueItem()) {
    saveMediaFile();
  }
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
}

async function syncLiveBibleAudienceForLowerThirdCue(expectedRevision) {
  if (!(isActiveMediaWindow() && activeMediaWindowContentType === "bible")) {
    return false;
  }
  let entry = null;
  if (
    isQueuePlaying &&
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    isQueueItemBible(mediaQueue[currentQueueIndex])
  ) {
    entry = await resolvedBibleEntryForItem(mediaQueue[currentQueueIndex]);
  } else if (bibleShowNowModeActive) {
    const transientEntry = await currentBibleTextOnlyEntry();
    entry = transientEntry ? bibleEntryWithShowNowStyle(transientEntry).bible : null;
  }
  if (!entry || !scripturePresentation.isCurrentRevision(expectedRevision)) {
    return false;
  }
  return sendBibleTextToOutput(entry, expectedRevision);
}

async function setBibleLowerThirdSegmentIndex(index) {
  if (!isBibleLowerThirdFeatureEnabled()) return false;
  await syncBibleStateFromControls();
  const resolvedEntry = await bibleEntryWithLookupText(bibleDesignerState);
  if (resolvedEntry && resolvedEntry !== bibleDesignerState) {
    Object.assign(bibleDesignerState, resolvedEntry);
  }
  const resolvedMessage = buildBibleTextMessage(bibleDesignerState, {
    look: SCRIPTURE_LOOK_LOWER_THIRD,
  });
  const resolvedSlides = resolvedMessage.resolvedPresentation?.slides || [];
  const nextIndex = clampLowerThirdSegmentIndex(
    index,
    resolvedSlides,
  );
  const nextSlideId = resolvedSlides[nextIndex]?.slideId || null;
  const lowerThirdUnchanged =
    nextIndex === bibleDesignerState.lowerThirdSegmentIndex &&
    (!nextSlideId || nextSlideId === bibleDesignerState.currentLowerThirdSlideId);
  const selectedLowerThirdSlide = resolvedSlides[nextIndex] || null;
  const lowerThirdCursor = scriptureCursorForSlide(
    selectedLowerThirdSlide,
    resolvedSlides,
  );
  const audienceMessage = buildBibleTextMessage(bibleDesignerState, {
    look: SCRIPTURE_LOOK_FULLSCREEN,
  });
  const audienceSlides = audienceMessage.resolvedPresentation?.slides || [];
  const containingAudienceSlide = resolveScriptureSlideForCursor(
    audienceSlides,
    lowerThirdCursor,
  );
  const audienceSlideChanged = Boolean(
    containingAudienceSlide?.slideId &&
      containingAudienceSlide.slideId !== bibleDesignerState.currentSlideId,
  );
  if (lowerThirdUnchanged && !audienceSlideChanged) {
    syncBibleLookControls(resolvedMessage);
    return false;
  }
  const showNowTarget = bibleShowNowModeActive && !isQueuePlaying;
  const targetIndex = showNowTarget ? -1 : currentBibleEditorTargetIndex();
  const targetItem = targetIndex >= 0 ? mediaQueue[targetIndex] : null;
  const source = scripturePresentationSource(bibleDesignerState, {
    item: targetItem,
    scheduleIndex: targetIndex,
  });
  const stateOwnsTarget =
    !["live", "taking"].includes(scripturePresentation.state.status) ||
    scripturePresentation.state.source?.id === source.id;
  const targetIsLive = showNowTarget || isBibleEditorTargetLiveItem();
  bibleDesignerState.lowerThirdSegmentIndex = nextIndex;
  if (nextSlideId) bibleDesignerState.currentLowerThirdSlideId = nextSlideId;
  if (stateOwnsTarget) {
    if (scripturePresentation.state.source?.id !== source.id) {
      scripturePresentation.dispatch({
        type: "SOURCE_PREVIEWED",
        source,
        cursor: scriptureCursorFromPresentation(audienceMessage.resolvedPresentation),
      });
    }
    scripturePresentation.dispatch({
      type: "LOWER_THIRD_CUED",
      sourceId: source.id,
      slideId: nextSlideId,
    });
  }
  if (audienceSlideChanged) {
    bibleDesignerState.currentSlideId = containingAudienceSlide.slideId;
    const audienceCursor = scriptureCursorForSlide(
      containingAudienceSlide,
      audienceSlides,
    );
    if (stateOwnsTarget) {
      scripturePresentation.dispatch({
        type: "CURSOR_CHANGED",
        sourceId: source.id,
        cursor: audienceCursor,
        lowerThirdSlideId: nextSlideId,
      });
    }
  }
  const updatedAudienceMessage = buildBibleTextMessage(bibleDesignerState, {
    look: SCRIPTURE_LOOK_FULLSCREEN,
  });
  renderBibleSlideNavigator(
    bibleDesignerState,
    updatedAudienceMessage.resolvedPresentation,
  );
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: Boolean(audienceSlideChanged && targetIsLive && stateOwnsTarget),
  });
  persistBibleLowerThirdCueState();
  if (audienceSlideChanged && targetIsLive && stateOwnsTarget) {
    const expectedRevision = scripturePresentation.state.revision;
    void syncLiveBibleAudienceForLowerThirdCue(expectedRevision).catch((error) =>
      console.error("Failed to align audience Scripture with lower-third cue:", error),
    );
  }
  return true;
}

async function changeBibleLowerThirdSegment(delta) {
  const resolved = buildBibleTextMessage(bibleDesignerState, {
    look: SCRIPTURE_LOOK_LOWER_THIRD,
  });
  const resolvedIndex = resolved.resolvedPresentation?.slides?.findIndex(
    (slide) => slide.slideId === bibleDesignerState.currentLowerThirdSlideId,
  );
  const current = Number.isFinite(resolvedIndex) && resolvedIndex >= 0
    ? resolvedIndex
    : Number.isFinite(bibleDesignerState.lowerThirdSegmentIndex)
      ? bibleDesignerState.lowerThirdSegmentIndex
      : 0;
  return setBibleLowerThirdSegmentIndex(current + delta);
}

function findNextScheduledBibleTextIndex(startIndex = currentQueueIndex) {
  const from = Number.isFinite(startIndex) ? Math.trunc(startIndex) + 1 : 0;
  for (let index = Math.max(0, from); index < mediaQueue.length; index += 1) {
    if (isQueueItemBible(mediaQueue[index])) return index;
  }
  return -1;
}

function isScheduledBiblePresentationActive() {
  return Boolean(
    isQueuePlaying &&
      currentQueueIndex >= 0 &&
      currentQueueIndex < mediaQueue.length &&
      isQueueItemBible(mediaQueue[currentQueueIndex]) &&
      ((isActiveMediaWindow() && activeMediaWindowContentType === "bible") ||
        (isBibleLowerThirdFeatureEnabled() && bibleLowerThirdOutputActive)),
  );
}

function cancelBibleVerseNavigation() {
  bibleVerseNavigationEpoch++;
  bibleVerseNavigationTail = Promise.resolve();
  bibleVerseNavigationPending = 0;
  bibleVerseNavigationBoundary = null;
  updateBibleVerseNavigationControls();
}

function updateBibleVerseNavigationControls() {
  const previous = document.getElementById("biblePreviousVerseBtn");
  const next = document.getElementById("bibleNextVerseBtn");
  if (previous) previous.disabled = bibleVerseNavigationBoundary === -1;
  if (next) next.disabled = bibleVerseNavigationBoundary === 1;
  const follow = document.getElementById("bibleVerseFollowLive")?.checked;
  const mode = document.getElementById("bibleVerseNavigationMode");
  if (mode) mode.textContent = follow ? "Follow Live" : "Preview only";
  document.getElementById("bibleVerseNavigation")?.setAttribute("aria-busy", String(bibleVerseNavigationPending > 0));
}

function installBibleVerseNavigation() {
  const bind = (id, event, callback, capture = false) =>
    document.getElementById(id)?.addEventListener(event, callback, capture);
  bind("biblePreviousVerseBtn", "click", () => void navigateBibleVerse(-1));
  bind("bibleNextVerseBtn", "click", () => void navigateBibleVerse(1));
  bind("bibleVerseFollowLive", "change", cancelBibleVerseNavigation);
  const cancelPendingLookup = () => {
    bibleReferenceRequestId++;
    cancelBibleVersePreviewSync();
    cancelBibleVerseNavigation();
  };
  bind("bibleReferenceInput", "input", cancelPendingLookup);
  bind("bibleVersionSelect", "change", cancelPendingLookup);
  bind("bibleEditionSelect", "change", cancelPendingLookup);
  for (const id of ["bibleVerseList", "bibleSearchResults", "bibleReferenceSuggestions", "bibleRecentList"]) {
    bind(id, "click", id === "bibleReferenceSuggestions" ? cancelBibleVerseNavigation : cancelPendingLookup, true);
  }
  bind("bibleVerseList", "contextmenu", cancelPendingLookup, true);
  bind("bibleVerseList", "dragstart", cancelPendingLookup, true);
  cancelBibleVerseNavigation();
}

function navigateBibleVerse(direction) {
  const epoch = bibleVerseNavigationEpoch;
  bibleVerseNavigationPending++;
  updateBibleVerseNavigationControls();
  const step = async () => {
    if (epoch !== bibleVerseNavigationEpoch || direction === bibleVerseNavigationBoundary) return false;
    const reference = document.getElementById("bibleReferenceInput");
    const version = document.getElementById("bibleVersionSelect");
    const follow = document.getElementById("bibleVerseFollowLive");
    const selectionKey = () => JSON.stringify([reference.value, version.value, follow.checked,
      bibleDesignerState.version, bibleDesignerState.reference, selectedBibleVerseNumbers()]);
    let owner = selectionKey();
    const isCurrent = () => {
      if (epoch !== bibleVerseNavigationEpoch) return false;
      if (owner === selectionKey()) return true;
      cancelBibleVerseNavigation();
      return false;
    };
    cancelBibleVersePreviewSync();
    hideBibleReferenceSuggestions();
    let source = { ...bibleDesignerState, selectedVerses: selectedBibleVerseNumbers() };
    if (reference.value !== source.reference || version.value !== source.version) {
      const parsed = await normalizeBibleReferenceInput(reference.value, version.value, { allowVersionSuffix: true, isCurrent });
      if (!isCurrent()) return false;
      if (!parsed) throw new Error("Choose a valid Bible reference");
      source = { ...source, ...parsed };
    }
    const next = await adjacentBibleVerseEntry(source, direction, bibleAPI, isCurrent);
    if (!isCurrent()) return false;
    if (!next) {
      bibleVerseNavigationBoundary = direction;
      showGnomeToast(direction < 0 ? "Beginning of Bible" : "End of Bible");
      return false;
    }
    bibleVerseNavigationBoundary = null;
    if (next.version !== bibleDesignerState.version) setBibleDesignerVersion(next.version);
    Object.assign(bibleDesignerState, next, getBibleDesignerStyle());
    setBibleVerseSelectionFromEntry(next);
    setBibleNavigatorMode("browse", { runSearch: false });
    syncBibleSelectorsFromState();
    owner = selectionKey();
    await renderBibleVerseList();
    if (!isCurrent()) return false;
    const followLive = Boolean(follow.checked && isScripturePresentationLive());
    applyBiblePreview(
      bibleDesignerState,
      followLive ? { show: false, preserveLive: true } : { show: false },
    );
    scrollBibleViewerToCurrentVerse();
    if (followLive) {
      return performShowBibleTextNow({ isCurrent, followLive: true });
    }
    return true;
  };
  bibleVerseNavigationTail = bibleVerseNavigationTail.then(step).catch(error => {
    if (epoch === bibleVerseNavigationEpoch) showGnomeToast(error.message || "Could not navigate Bible verses");
    return false;
  }).finally(() => {
    if (epoch === bibleVerseNavigationEpoch) {
      bibleVerseNavigationPending--;
      updateBibleVerseNavigationControls();
    }
  });
  return bibleVerseNavigationTail;
}

async function nextBibleVerseEntryFromDesigner() {
  if (!(await syncBibleStateFromControls())) return null;
  const requestedReference = bibleDesignerState.reference;
  const requestedVersion = bibleDesignerState.version;
  const resolvedEntry = await bibleEntryWithLookupText(bibleDesignerState);
  if (
    bibleDesignerState.reference !== requestedReference ||
    bibleDesignerState.version !== requestedVersion
  ) {
    return null;
  }
  if (resolvedEntry && resolvedEntry !== bibleDesignerState) {
    Object.assign(bibleDesignerState, resolvedEntry);
  }

  const parsed = parseScriptureReference(bibleDesignerState.reference || "");
  const book = bibleDesignerState.book || parsed.book;
  const chapter = Number.isFinite(bibleDesignerState.chapter)
    ? bibleDesignerState.chapter
    : parsed.chapter;
  if (!book || !Number.isFinite(chapter) || chapter < 1) return null;
  const selectedVerses = selectedBibleVerseNumbers();
  const selectionRequest = {
    version: bibleDesignerState.version,
    book,
    chapter,
    selectedVerses,
  };
  const sourceEntry = { ...bibleDesignerState };
  const style = getBibleDesignerStyle();

  let textData = null;
  try {
    textData = await bibleAPI.getText(sourceEntry.version, book, String(chapter));
  } catch (err) {
    console.error("Failed to load next Bible verse:", err);
    return null;
  }
  if (!bibleVerseSelectionRequestMatchesCurrent(selectionRequest)) return null;
  const verseRows = bibleTextVerseRows(textData);
  const selectedEnd = selectedVerses.length ? selectedVerses[selectedVerses.length - 1] : 0;
  const entryEnd =
    Number.isFinite(sourceEntry.verseEnd) && sourceEntry.verseEnd > 0
      ? sourceEntry.verseEnd
      : Number.isFinite(sourceEntry.verse) && sourceEntry.verse > 0
        ? sourceEntry.verse
        : 0;
  const currentVerse = Math.max(selectedEnd, entryEnd);
  const nextRow = verseRows.find((row) => row.verseNumber > currentVerse);
  if (!nextRow) return null;
  const nextVerse = nextRow.verseNumber;
  const text = nextRow.text;

  return {
    ...sourceEntry,
    ...style,
    attribution: textData.attribution || bibleAttributionForVersion(sourceEntry.version),
    book,
    chapter,
    reference: `${book} ${chapter}:${nextVerse}`,
    text,
    verse: nextVerse,
    verseEnd: 0,
    selectedVerses: [nextVerse],
    verseRows: [{ verseNumber: nextVerse, text }],
    verseSelector: String(nextVerse),
    currentSlideId: null,
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
  };
}

async function advanceBibleDesignerToNextVerse() {
  const nextEntry = await nextBibleVerseEntryFromDesigner();
  if (!nextEntry) {
    showGnomeToast("End of chapter");
    return false;
  }
  Object.assign(bibleDesignerState, nextEntry);
  bibleVerseSelection.verses.clear();
  bibleVerseSelection.verses.add(nextEntry.verse);
  bibleVerseSelection.anchor = nextEntry.verse;
  syncBibleSelectorsFromState();
  void renderBibleVerseList();
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  window.requestAnimationFrame(scrollBibleViewerToCurrentVerse);
  if (await syncBibleDesignerStateToPreviewedQueueItem()) {
    saveMediaFile();
  }
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  return true;
}

async function advanceToNextScheduledBibleText() {
  const nextIndex = findNextScheduledBibleTextIndex(currentQueueIndex);
  if (nextIndex < 0) {
    showGnomeToast("No next scheduled Bible text");
    return false;
  }
  const sourceItem = queueIndexInRange(currentQueueIndex)
    ? mediaQueue[currentQueueIndex]
    : null;
  const nextItem = mediaQueue[nextIndex];
  let nextEntry = null;
  try {
    nextEntry = await resolvedBibleEntryForItem(nextItem, {
      requireLookup: true,
    });
  } catch (error) {
    console.error("Failed to load the next scheduled Bible text:", error);
    showGnomeToast(error?.message || "Could not load the next scheduled Bible text");
    return false;
  }
  if (!nextEntry) {
    showGnomeToast("Could not load the next scheduled Bible text");
    return false;
  }
  if (
    sourceItem &&
    (!queueIndexInRange(currentQueueIndex) || mediaQueue[currentQueueIndex] !== sourceItem)
  ) {
    return false;
  }
  const currentNextIndex = mediaQueue.indexOf(nextItem);
  if (currentNextIndex < 0 || !isQueueItemBible(nextItem)) {
    showGnomeToast("The next scheduled Bible text is no longer available");
    return false;
  }
  Object.assign(nextItem, {
    path: bibleQueuePath(nextEntry.reference, nextEntry.version),
    name: `${nextEntry.reference} ${nextEntry.version}`.trim(),
    type: "bible",
    bible: {
      ...nextEntry,
      lowerThirdSegmentIndex: 0,
    },
  });
  renderQueue();
  saveMediaFile();
  await switchQueueItemLive(currentNextIndex);
  return true;
}

async function advanceBibleLowerThirdCursor() {
  if (!isBibleLowerThirdFeatureEnabled()) return false;
  await syncBibleStateFromControls();
  const resolvedEntry = await bibleEntryWithLookupText(bibleDesignerState);
  if (resolvedEntry && resolvedEntry !== bibleDesignerState) {
    Object.assign(bibleDesignerState, resolvedEntry);
  }
  const lowerThirdMessage = buildBibleTextMessage(bibleDesignerState, {
    look: SCRIPTURE_LOOK_LOWER_THIRD,
  });
  const slides = lowerThirdMessage.resolvedPresentation?.slides || [];
  if (!slides.length) {
    syncBibleLookControls(lowerThirdMessage);
    return false;
  }
  const activeIndex = Math.max(
    0,
    slides.findIndex(
      (slide) => slide.slideId === bibleDesignerState.currentLowerThirdSlideId,
    ),
  );
  if (activeIndex < slides.length - 1) {
    return changeBibleLowerThirdSegment(1);
  }
  if (isScheduledBiblePresentationActive()) {
    return advanceToNextScheduledBibleText();
  }
  return advanceBibleDesignerToNextVerse();
}

function setBibleStyleEditorVisible(visible) {
  const drawer = document.getElementById("bibleEditorDrawer");
  if (!drawer) return;
  drawer.hidden = !visible;
  document.getElementById("bibleWorkspace")?.classList.toggle(
    "bible-workspace--editing",
    visible,
  );
}

function loadRecentScriptures() {
  try {
    const stored = window.localStorage?.getItem(BIBLE_RECENT_STORAGE_KEY);
    if (stored == null) return [];
    const parsed = JSON.parse(stored);
    const seen = new Set();
    const entries = (Array.isArray(parsed) ? parsed : [])
      .map((item) => ({
        reference: normalizeScriptureReference(item?.reference || ""),
        version: bibleVersionValue(item?.version || "KJV"),
      }))
      .filter((item) => {
        const key = `${item.version}\u0000${item.reference.toLowerCase()}`;
        if (!item.reference || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, BIBLE_RECENT_LIMIT);
    // Strip passage snapshots from older installations on the first read.
    if (stored !== JSON.stringify(entries)) persistRecentScriptures(entries);
    return entries;
  } catch (error) {
    if (error instanceof SyntaxError) persistRecentScriptures([]);
    return [];
  }
}

function persistRecentScriptures(entries = bibleRecentScriptures) {
  try {
    window.localStorage?.setItem(
      BIBLE_RECENT_STORAGE_KEY,
      JSON.stringify(entries, ["reference", "version"]),
    );
  } catch {}
}

function renderRecentScriptures() {
  const section = document.getElementById("bibleRecentSection");
  const list = document.getElementById("bibleRecentList");
  const count = document.getElementById("bibleRecentCount");
  if (!section || !list) return;
  const available = bibleRecentScriptures.filter((item) => bibleVersionMetadataByKey.has(item.version));
  section.hidden = available.length === 0;
  if (count) {
    count.textContent = String(available.length);
    count.setAttribute(
      "aria-label",
      `${available.length} recent Scripture${available.length === 1 ? "" : "s"}`,
    );
  }
  list.replaceChildren();
  available.forEach((item) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "bible-recent-row";
    row.setAttribute("aria-label", `Open ${item.reference} in ${item.version}`);
    row.setAttribute("aria-haspopup", "menu");
    row.setAttribute("aria-expanded", "false");

    const reference = document.createElement("span");
    reference.className = "bible-recent-reference";
    reference.textContent = item.reference;
    const version = document.createElement("span");
    version.className = "bible-recent-version";
    version.textContent = item.version;
    row.append(reference, version);
    row.addEventListener("click", () => {
      hideRecentScriptureContextMenu();
      void openRecentScripture(item).catch(console.error);
    });
    row.addEventListener("contextmenu", (event) => {
      showRecentScriptureContextMenu(event, item);
    });
    list.appendChild(row);
  });
}

function rememberRecentScripture(entry) {
  const reference = normalizeScriptureReference(entry?.reference || "");
  const version = bibleVersionValue(
    entry?.version || bibleDesignerState.version || DEFAULT_BIBLE_VERSION,
  );
  if (!reference) return;
  const key = `${version}\u0000${reference.toLowerCase()}`;
  bibleRecentScriptures = [
    { reference, version },
    ...bibleRecentScriptures.filter(
      (item) => `${item.version}\u0000${item.reference.toLowerCase()}` !== key,
    ),
  ].slice(0, BIBLE_RECENT_LIMIT);
  persistRecentScriptures();
  renderRecentScriptures();
}

async function openRecentScripture(item) {
  const versionSelect = document.getElementById("bibleVersionSelect");
  const versionAvailable = bibleVersionMetadataByKey.has(item.version) ||
    Array.from(versionSelect?.options || []).some(option => option.value === item.version);
  if (!versionAvailable) {
    showGnomeToast(`${item.version} is not installed`);
    return false;
  }
  setBibleDesignerVersion(item.version, { syncControls: true });
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (referenceInput) referenceInput.value = item.reference;
  const opened = await jumpBibleReferenceToBrowser({ previewChapter: true });
  if (
    !opened ||
    bibleDesignerState.version !== item.version ||
    normalizeScriptureReference(referenceInput?.value || "") !==
      normalizeScriptureReference(item.reference)
  ) {
    return false;
  }
  setBibleVerseSelectionFromEntry(bibleDesignerState);
  syncBibleVerseListSelection();
  rememberRecentScripture(item);
  return true;
}

function clearRecentScriptures() {
  bibleRecentScriptures = [];
  persistRecentScriptures();
  renderRecentScriptures();
  showGnomeToast("Recent Scriptures cleared");
}

function hideRecentScriptureContextMenu({ restoreFocus = false } = {}) {
  const menu = document.getElementById("bibleRecentContextMenu");
  const targetRow = menu?._targetRow;
  targetRow?.classList.remove("is-context-target");
  targetRow?.setAttribute("aria-expanded", "false");
  menu?.setAttribute("hidden", "");
  if (menu) {
    menu._targetRow = null;
    menu._recentScripture = null;
  }
  if (restoreFocus && targetRow?.isConnected) targetRow.focus();
}

function ensureRecentScriptureContextMenu() {
  let menu = document.getElementById("bibleRecentContextMenu");
  if (menu) return menu;
  menu = document.createElement("div");
  menu.id = "bibleRecentContextMenu";
  menu.className = "bible-text-context-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `
    <button type="button" role="menuitem" data-recent-scripture-action="show">Take Live</button>
    <button type="button" role="menuitem" data-recent-scripture-action="schedule">Add to Schedule</button>
    <button type="button" role="menuitem" data-bible-change-version aria-haspopup="dialog">Change Version…</button>
  `;
  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = event.target.closest("[data-recent-scripture-action]");
    if (!button || !menu._recentScripture) return;
    const item = menu._recentScripture;
    const action = button.getAttribute("data-recent-scripture-action");
    hideRecentScriptureContextMenu();
    void (async () => {
      if (!(await openRecentScripture(item))) return;
      if (action === "show") await showBibleTextNow();
      else if (action === "schedule") await insertBibleInSchedule();
    })().catch(console.error);
  });
  document.body.appendChild(menu);
  if (document.body.dataset.bibleRecentContextBound !== "1") {
    document.body.dataset.bibleRecentContextBound = "1";
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target.closest?.("#bibleRecentContextMenu")) return;
        hideRecentScriptureContextMenu();
      },
      true,
    );
    window.addEventListener("resize", hideRecentScriptureContextMenu);
    window.addEventListener("scroll", hideRecentScriptureContextMenu, true);
  }
  return menu;
}

function showRecentScriptureContextMenu(event, item) {
  event.preventDefault();
  event.stopPropagation();
  hideRecentScriptureContextMenu();
  const menu = ensureRecentScriptureContextMenu();
  const targetRow = event.currentTarget?.closest?.(".bible-recent-row");
  menu._recentScripture = item;
  menu._targetRow = targetRow || null;
  targetRow?.classList.add("is-context-target");
  targetRow?.setAttribute("aria-expanded", "true");
  openBibleContextMenu(menu, event, item, hideRecentScriptureContextMenu, { recent: true });
}

function isBibleWorkspaceVisible() {
  return document.getElementById("bibleWorkspace")?.hidden === false;
}

function referenceForBibleVerseNumbers(book, chapter, selectedVerses) {
  if (!Array.isArray(selectedVerses) || selectedVerses.length === 0) {
    return `${book} ${chapter}`;
  }
  const ranges = [];
  let start = selectedVerses[0];
  let previous = selectedVerses[0];
  for (let index = 1; index < selectedVerses.length; index += 1) {
    const verse = selectedVerses[index];
    if (verse === previous + 1) {
      previous = verse;
      continue;
    }
    ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
    start = verse;
    previous = verse;
  }
  ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
  return `${book} ${chapter}:${ranges.join(",")}`;
}

async function lookupBibleReference(reference, version) {
  try {
    const passage = await bibleAPI.getPassage(version || "KJV", reference);
    if (passage && !passage.error && passage.reference && passage.text) {
      return {
        version: passage.version || version || "KJV",
        attribution: passage.attribution || bibleAttributionForVersion(passage.version || version || "KJV"),
        reference: passage.reference,
        text: passage.text,
        selectedVerses: Array.isArray(passage.selectedVerses)
          ? passage.selectedVerses
          : [],
        book: passage.book,
        bookAbbreviation: passage.bookAbbreviation || "",
        chapter: passage.chapter,
        verse: passage.verse || 0,
        verseEnd: passage.verseEnd || 0,
        verseSelector: passage.verseSelector || "",
        verseRows: (Array.isArray(passage.verses) ? passage.verses : [])
          .map((row) => ({
            verseNumber: Math.trunc(Number(row?.verseNumber ?? row?.verse)),
            text: String(row?.text || "").trim(),
          }))
          .filter((row) => row.verseNumber > 0 && row.text),
      };
    }
  } catch {}
  return null;
}

async function bibleEntryWithLookupText(entry = bibleDesignerState, opts = {}) {
  const generation = biblePurgeGeneration;
  const web = entry?.version?.startsWith("apibible.");
  // A caller may still have a copy of a queue entry from before removal.
  const fallbackEntry = opts.requireLookup === true ? null : web
    ? { ...projectBibleReferenceOnlyEntry(entry), text: "", verseRows: [], attribution: null }
    : entry;
  if (!entry?.reference) return fallbackEntry;
  try {
    const result = await lookupBibleReference(entry.reference, entry.version);
    if (!result || (web && generation !== biblePurgeGeneration)) return fallbackEntry;
    const selectedVerses = Array.isArray(result.selectedVerses)
      ? result.selectedVerses
      : [];
    const contiguousSelection =
      selectedVerses.length > 1 &&
      selectedVerses.every((verseNumber, index) =>
        index === 0 || verseNumber === selectedVerses[index - 1] + 1,
      );
    return {
      ...entry,
      ...result,
      book: result.book || entry.book || bibleDesignerState.book,
      chapter: Number.isFinite(result.chapter) ? result.chapter : entry.chapter,
      verse: selectedVerses[0] || result.verse || 0,
      verseEnd: contiguousSelection
        ? selectedVerses[selectedVerses.length - 1]
        : result.verseEnd || 0,
      selectedVerses,
    };
  } catch {
    return fallbackEntry;
  }
}

async function syncBibleStateFromControls({ resolved = false } = {}) {
  const versionSelect = document.getElementById("bibleVersionSelect");
  const referenceInput = document.getElementById("bibleReferenceInput");
  const lookSelect = document.getElementById("bibleLookSelect");
  const nextVersion = versionSelect?.value || bibleDesignerState.version;
  const requestedReferenceInput = referenceInput?.value || bibleDesignerState.reference;
  const requestId = bibleReferenceRequestId;
  const controlsStillMatchRequest = () =>
    requestId === bibleReferenceRequestId &&
    (versionSelect?.value || bibleDesignerState.version) === nextVersion &&
    (referenceInput?.value || bibleDesignerState.reference) === requestedReferenceInput;
  const unchanged = nextVersion === bibleDesignerState.version &&
    requestedReferenceInput === bibleDesignerState.reference;
  if (resolved && !unchanged) return false;
  // A browser jump has already verified this reference. Editing a look for
  // the current preview also needs no read. Content reads still check expiry.
  const reuse = unchanged && isWebBibleVersion(nextVersion) && (resolved ||
    (bibleDesignerState.text && bibleDesignerState.attribution?.viewId &&
      bibleDesignerState.attribution.expiresAt > Date.now()));
  const resolvedReference = reuse ? bibleDesignerState : await normalizeBibleReferenceInput(
    requestedReferenceInput, nextVersion,
    { allowVersionSuffix: true, includeWebError: true, isCurrent: controlsStillMatchRequest },
  );
  // Resolving a reference crosses the sidecar boundary. If the operator chose
  // another reference or translation while it was in flight, this result no
  // longer owns the controls and must not put the old reference back into state.
  if (resolvedReference?.error || !controlsStillMatchRequest()) return false;
  const effectiveVersion = normalizedProjectBibleVersion(
    resolvedReference?.version || nextVersion,
  );
  if (versionSelect && versionSelect.value !== effectiveVersion) {
    selectBibleVersion(versionSelect, effectiveVersion);
  }
  if (bibleDesignerState.version !== effectiveVersion) {
    bibleDesignerState.text = "";
    bibleDesignerState.selectedVerses = [];
    bibleDesignerState.verseRows = [];
    bibleDesignerState.verseSelector = "";
    bibleDesignerState.currentSlideId = null;
    bibleDesignerState.lowerThirdSegmentIndex = 0;
    bibleDesignerState.currentLowerThirdSlideId = null;
    persistBibleVersion(effectiveVersion);
  }
  bibleDesignerState.version = effectiveVersion;
  bibleDesignerState.look = normalizeScriptureLook(lookSelect?.value || bibleDesignerState.look);
  if (resolvedReference) {
    bibleDesignerState.book = resolvedReference.book;
    bibleDesignerState.bookAbbreviation = resolvedReference.bookAbbreviation || "";
    bibleDesignerState.chapter = resolvedReference.chapter;
    bibleDesignerState.verse = resolvedReference.verse;
    bibleDesignerState.verseEnd = resolvedReference.verseEnd;
    if (bibleDesignerState.reference !== resolvedReference.reference) {
      bibleDesignerState.text = "";
      bibleDesignerState.selectedVerses = [];
      bibleDesignerState.verseRows = [];
      bibleDesignerState.verseSelector = "";
      bibleDesignerState.currentSlideId = null;
      bibleDesignerState.lowerThirdSegmentIndex = 0;
      bibleDesignerState.currentLowerThirdSlideId = null;
    }
    bibleDesignerState.reference = resolvedReference.reference;
  } else {
    const nextReference = normalizeScriptureReference(
      referenceInput?.value || bibleDesignerState.reference,
    );
    if (bibleDesignerState.reference !== nextReference) {
      bibleDesignerState.text = "";
      bibleDesignerState.bookAbbreviation = "";
      bibleDesignerState.selectedVerses = [];
      bibleDesignerState.verseRows = [];
      bibleDesignerState.verseSelector = "";
      bibleDesignerState.currentSlideId = null;
      bibleDesignerState.lowerThirdSegmentIndex = 0;
      bibleDesignerState.currentLowerThirdSlideId = null;
    }
    bibleDesignerState.reference = normalizeScriptureReference(
      referenceInput?.value || bibleDesignerState.reference,
    );
  }
  if (!reuse) bibleDesignerState.attribution = bibleAttributionForVersion(bibleDesignerState.version);
  bibleDesignerState.transition = readSlideTransitionControls(
    "bibleTransitionEffectInput",
    "bibleTransitionDurationInput",
    { allowInherit: true },
  );
  syncBibleVersionAttributionDisplay();
  Object.assign(bibleDesignerState, getBibleDesignerStyle());
  return true;
}

async function setBiblePreviewText(reference, text, opts = {}) {
  if (!(await syncBibleStateFromControls())) return false;
  if (opts.expectedVersion && bibleDesignerState.version !== opts.expectedVersion) return false;
  if (
    opts.selectionRequest &&
    !bibleVerseSelectionRequestMatchesCurrent(opts.selectionRequest)
  ) {
    return false;
  }
  const requestedReference = normalizeScriptureReference(
    reference || bibleDesignerState.reference,
  );
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (
    reference &&
    normalizeScriptureReference(referenceInput?.value || requestedReference) !== requestedReference
  ) {
    return false;
  }
  const verse = Number.isFinite(opts.verse) ? opts.verse : bibleDesignerState.verse;
  const verseEnd = Number.isFinite(opts.verseEnd) ? opts.verseEnd : bibleDesignerState.verseEnd;
  const selectedVerses = Array.isArray(opts.selectionRequest?.selectedVerses)
    ? [...opts.selectionRequest.selectedVerses]
    : verse > 0
      ? [verse]
      : [];
  Object.assign(bibleDesignerState, {
    reference: requestedReference,
    text: text || "",
    verse,
    verseEnd,
    selectedVerses,
    verseRows: [],
    verseSelector: selectedVerses.join(","),
    currentSlideId: null,
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
    ...getBibleDesignerStyle(),
  });
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  return Boolean(bibleDesignerState.text);
}

async function presentBibleSelectionFromDoubleClick(verseNumber, fallbackText) {
  const selectedVerses = selectedBibleVerseNumbers();
  const selectionRequest = {
    version: bibleDesignerState.version,
    book: bibleDesignerState.book,
    chapter: bibleDesignerState.chapter,
    selectedVerses,
  };
  const isMultiSelection = selectedVerses.length > 1;
  const entry = isMultiSelection ? await bibleEntryFromSelectedVerses() : null;
  if (!bibleVerseSelectionRequestMatchesCurrent(selectionRequest)) return;
  const reference = entry
    ? entry.reference
    : `${bibleDesignerState.book} ${bibleDesignerState.chapter}:${verseNumber}`;
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (referenceInput) referenceInput.value = reference;

  const previewApplied = entry
    ? await setBiblePreviewText(entry.reference, entry.text, {
      verse: entry.verse,
      verseEnd: entry.verseEnd,
      selectionRequest,
    })
    : await setBiblePreviewText(reference, fallbackText, {
      verse: verseNumber,
      verseEnd: 0,
      selectionRequest,
    });
  if (!previewApplied) return;

  if (biblePreviewMirrorsLiveOutput()) return;
  if (!bibleVerseSelectionRequestMatchesCurrent(selectionRequest) ||
      bibleDesignerState.reference !== reference) return;
  await showBibleTextNow();
}

function selectedBibleVerseNumbers() {
  return [...bibleVerseSelection.verses].sort((a, b) => a - b);
}

function bibleVerseNumberIsSelected(verseNumber) {
  const hasMultiSelection = bibleVerseSelection.verses.size > 0;
  if (hasMultiSelection) return bibleVerseSelection.verses.has(verseNumber);
  const selectedStart =
    Number.isFinite(bibleDesignerState.verse) && bibleDesignerState.verse > 0
      ? bibleDesignerState.verse
      : 0;
  const selectedEnd =
    Number.isFinite(bibleDesignerState.verseEnd) && bibleDesignerState.verseEnd > selectedStart
      ? bibleDesignerState.verseEnd
      : selectedStart;
  return verseNumber >= selectedStart && verseNumber <= selectedEnd;
}

function syncBibleVerseListSelection() {
  const list = document.getElementById("bibleVerseList");
  if (!list) return;
  const liveVerses = liveBibleAudienceVerseNumbers();
  list.querySelectorAll(".bible-verse-row").forEach((row) => {
    const verseNumber = Number.parseInt(row.dataset.verse || "", 10);
    if (!Number.isFinite(verseNumber)) return;
    const isSelected = bibleVerseNumberIsSelected(verseNumber);
    const isLive = liveVerses.has(verseNumber);
    row.classList.toggle("is-selected", isSelected);
    row.classList.toggle("is-live", isLive);
    row.setAttribute("aria-selected", isSelected ? "true" : "false");
    let liveBadge = row.querySelector(".bible-verse-live-badge");
    if (isLive && !liveBadge) {
      liveBadge = document.createElement("span");
      liveBadge.className = "bible-verse-live-badge";
      liveBadge.textContent = "Live";
      row.append(liveBadge);
    } else if (!isLive) {
      liveBadge?.remove();
    }
  });
}

function cancelBibleVersePreviewSync() {
  if (!bibleVersePreviewTimer) return;
  window.clearTimeout(bibleVersePreviewTimer);
  bibleVersePreviewTimer = null;
}

function scheduleSelectedBibleVersePreview() {
  cancelBibleVersePreviewSync();
  const requestId = bibleReferenceRequestId;
  bibleVersePreviewTimer = window.setTimeout(() => {
    bibleVersePreviewTimer = null;
    if (requestId !== bibleReferenceRequestId) return;
    void applySelectedBibleVersePreview().catch(console.error);
  }, 140);
}

function referenceForSelectedBibleVerses(selectedVerses) {
  if (!Array.isArray(selectedVerses) || selectedVerses.length === 0) {
    return bibleDesignerState.reference;
  }
  return referenceForBibleVerseNumbers(
    bibleDesignerState.book,
    bibleDesignerState.chapter,
    selectedVerses,
  );
}

async function bibleEntryFromSelectedVerses() {
  const selectedVerses = selectedBibleVerseNumbers();
  if (selectedVerses.length === 0) return null;
  // Keep all fields in the result tied to the same request. Reading the mutable
  // designer state again after getText() can combine a newly selected reference
  // with text returned for the previous chapter or translation.
  const version = bibleDesignerState.version;
  const book = bibleDesignerState.book;
  const chapter = bibleDesignerState.chapter;
  let textData = null;
  try {
    textData = await bibleAPI.getText(
      version,
      book,
      String(chapter),
    );
  } catch (err) {
    console.error("Failed to load selected Bible verses:", err);
    return null;
  }
  const selectedVerseTexts = selectBibleVerseRows(textData, selectedVerses);
  const selectedText = bibleEntryTextForVerseRows(selectedVerseTexts);
  if (!selectedText) return null;
  const reference = referenceForBibleVerseNumbers(book, chapter, selectedVerses);
  const verseStart = selectedVerses[0];
  const verseEnd = selectedVerses[selectedVerses.length - 1];
  // Re-reading the same passage for live output must retain its audience and
  // lower-third positions. A different selection starts at its first slide.
  const samePassage = version === bibleDesignerState.version &&
    reference === bibleDesignerState.reference;
  return {
    ...bibleDesignerState,
    ...getBibleDesignerStyle(),
    version,
    book,
    chapter,
    attribution: textData.attribution || bibleAttributionForVersion(version),
    reference,
    text: selectedText,
    verse: verseStart,
    verseEnd: verseEnd > verseStart ? verseEnd : 0,
    selectedVerses,
    verseRows: selectedVerseTexts,
    verseSelector: selectedVerses.join(","),
    currentSlideId: samePassage ? bibleDesignerState.currentSlideId : null,
    lowerThirdSegmentIndex: samePassage ? bibleDesignerState.lowerThirdSegmentIndex : 0,
    currentLowerThirdSlideId: samePassage ? bibleDesignerState.currentLowerThirdSlideId : null,
  };
}

function bibleVerseSelectionRequestMatchesCurrent(request) {
  if (!request) return false;
  const currentVerses = selectedBibleVerseNumbers();
  const requestedVerses = Array.isArray(request.selectedVerses) ? request.selectedVerses : [];
  return Boolean(
    request.version === bibleDesignerState.version &&
      request.book === bibleDesignerState.book &&
      Number(request.chapter) === Number(bibleDesignerState.chapter) &&
      requestedVerses.length === currentVerses.length &&
      requestedVerses.every((verseNumber, index) => verseNumber === currentVerses[index])
  );
}

function bibleEntryMatchesCurrentVerseSelection(entry) {
  return bibleVerseSelectionRequestMatchesCurrent(entry);
}

async function bibleEntryForSingleVerse(verseNumber) {
  if (!Number.isFinite(verseNumber) || verseNumber < 1) return null;
  const sourceEntry = { ...bibleDesignerState };
  const style = getBibleDesignerStyle();
  let textData = null;
  try {
    textData = await bibleAPI.getText(
      sourceEntry.version,
      sourceEntry.book,
      String(sourceEntry.chapter),
    );
  } catch (err) {
    console.error("Failed to load Bible verse:", err);
    return null;
  }
  const text = selectBibleVerseRows(textData, [verseNumber])[0]?.text;
  if (!text) return null;
  const entry = {
    ...sourceEntry,
    ...style,
    attribution: textData.attribution || bibleAttributionForVersion(sourceEntry.version),
    reference: `${sourceEntry.book} ${sourceEntry.chapter}:${verseNumber}`,
    text,
    verse: verseNumber,
    verseEnd: 0,
    // The designer state describes the whole multi-verse selection this entry is
    // being carved out of, so every verse-scoped field has to be narrowed here or
    // each scheduled verse claims the full passage.
    selectedVerses: [verseNumber],
    verseRows: [{ verseNumber, text }],
    verseSelector: String(verseNumber),
    currentSlideId: null,
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
  };
  delete entry.autosizeGroupFontSize;
  return entry;
}

function buildBibleVerseDragPayload() {
  const selectedVerses = selectedBibleVerseNumbers();
  if (!selectedVerses.length) return null;
  const transition = readSlideTransitionControls(
    "bibleTransitionEffectInput",
    "bibleTransitionDurationInput",
    { allowInherit: true },
  );
  return {
    version: bibleDesignerState.version || DEFAULT_BIBLE_VERSION,
    book: bibleDesignerState.book,
    chapter: bibleDesignerState.chapter,
    verses: selectedVerses,
    style: bibleCurrentStylePayload(),
    look: normalizeScriptureLook(bibleDesignerState.look),
    transition,
  };
}

function normalizeBibleVerseDragPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const version = normalizedProjectBibleVersion(payload.version, DEFAULT_BIBLE_VERSION);
  const book = typeof payload.book === "string" ? payload.book.trim() : "";
  const chapter = Number(payload.chapter);
  const verses = normalizedProjectBibleSelectedVerses(payload.verses);
  if (!book || !Number.isFinite(chapter) || chapter < 1 || !verses.length) {
    return null;
  }
  return {
    version,
    book,
    chapter: Math.trunc(chapter),
    verses,
    style:
      payload.style && typeof payload.style === "object" ? payload.style : {},
    look: normalizeScriptureLook(payload.look || bibleDesignerState.look),
    transition: payload.transition || DEFAULT_ITEM_SLIDE_TRANSITION,
  };
}

async function bibleEntryFromVerseDragPayload(payload) {
  const normalized = normalizeBibleVerseDragPayload(payload);
  if (!normalized) return null;
  let textData = null;
  try {
    textData = await bibleAPI.getText(
      normalized.version,
      normalized.book,
      String(normalized.chapter),
    );
  } catch (err) {
    console.error("Failed to load dragged Bible verses:", err);
    return null;
  }
  const rows = selectBibleVerseRows(textData, normalized.verses);
  if (!rows.length) return null;

  const selectedVerses = rows.map((row) => row.verseNumber);
  const verseStart = selectedVerses[0];
  const verseEnd = selectedVerses[selectedVerses.length - 1];
  const entry = hydrateBibleEntryStyle({
    ...bibleDesignerState,
    ...normalized.style,
    attribution: textData.attribution || bibleAttributionForVersion(normalized.version),
    version: normalized.version,
    book: normalized.book,
    chapter: normalized.chapter,
    reference: referenceForBibleVerseNumbers(
      normalized.book,
      normalized.chapter,
      selectedVerses,
    ),
    text: bibleEntryTextForVerseRows(rows),
    verse: verseStart,
    verseEnd: verseEnd > verseStart ? verseEnd : 0,
    selectedVerses,
    verseRows: rows,
    verseSelector: selectedVerses.join(","),
    look: normalized.look,
    currentSlideId: null,
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
  });
  return {
    ...entry,
    transition: normalized.transition,
  };
}

async function queueEntriesForBibleVerseDragPayload(payload) {
  const entry = await bibleEntryFromVerseDragPayload(payload);
  return entry ? queueEntriesForBibleScheduleEntry(entry) : [];
}

function queueEntryFromBibleEntry(entry) {
  const { transition, ...bible } = entry || {};
  const transitionOverride = normalizeItemSlideTransitionOverride(transition);
  const queueEntry = {
    presentationId: `scripture-${generateProjectGuid()}`,
    path: bibleQueuePath(entry.reference, entry.version),
    name: `${entry.reference} ${entry.version}`.trim(),
    type: "bible",
    autoAdvance: false,
    cueStartTime: 0,
    bible: { ...bible },
  };
  if (transitionOverride) queueEntry.transition = transitionOverride;
  return queueEntry;
}

function bibleEntryTextForVerseRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return "";
  return rows.length === 1
    ? rows[0].text
    : rows.map(({ verseNumber, text }) => `${verseNumber}. ${text}`).join("\n");
}

function bibleSelectedVersesForEntry(entry = {}) {
  const explicit = normalizedProjectBibleSelectedVerses(entry.selectedVerses);
  if (explicit.length > 0) return explicit;
  const start = Number.isFinite(entry.verse) && entry.verse > 0 ? Math.trunc(entry.verse) : 0;
  const end =
    Number.isFinite(entry.verseEnd) && entry.verseEnd > start
      ? Math.trunc(entry.verseEnd)
      : start;
  if (start <= 0) return [];
  const verses = [];
  for (let verseNumber = start; verseNumber <= end; verseNumber += 1) {
    verses.push(verseNumber);
  }
  return verses;
}

async function bibleVerseRowsForEntry(entry = {}) {
  const selectedVerses = bibleSelectedVersesForEntry(entry);
  if (selectedVerses.length <= 1) return [];
  const book = entry.book || parseScriptureReference(entry.reference || "").book;
  const chapter = Number.isFinite(entry.chapter)
    ? entry.chapter
    : parseScriptureReference(entry.reference || "").chapter;
  if (!book || !Number.isFinite(chapter) || chapter < 1) return [];
  let textData = null;
  try {
    textData = await bibleAPI.getText(entry.version || "KJV", book, String(chapter));
  } catch (err) {
    console.error("Failed to load Bible verses for autofit split:", err);
    return [];
  }
  return selectBibleVerseRows(textData, selectedVerses);
}

function bibleEntryForVerseRows(baseEntry, rows) {
  const selectedVerses = rows.map((row) => row.verseNumber);
  const verseStart = selectedVerses[0] || 0;
  const verseEnd = selectedVerses[selectedVerses.length - 1] || 0;
  const book = baseEntry.book || parseScriptureReference(baseEntry.reference || "").book;
  const chapter = Number.isFinite(baseEntry.chapter)
    ? baseEntry.chapter
    : parseScriptureReference(baseEntry.reference || "").chapter;
  const reference =
    book && Number.isFinite(chapter) && chapter > 0
      ? referenceForBibleVerseNumbers(book, chapter, selectedVerses)
      : baseEntry.reference;
  const entry = {
    ...baseEntry,
    reference,
    text: bibleEntryTextForVerseRows(rows),
    verse: verseStart,
    verseEnd: verseEnd > verseStart ? verseEnd : 0,
    selectedVerses,
    // baseEntry carries the rows and slide cursor of the passage being carved up,
    // so they have to be narrowed to these rows or the entry still resolves to the
    // whole passage and keeps its paging.
    verseRows: rows,
    verseSelector: "",
    currentSlideId: null,
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
  };
  delete entry.autosizeGroupFontSize;
  return entry;
}

async function currentBibleScheduleOutputSize() {
  if (isActiveMediaWindow()) {
    const activeWindowSize = await refreshBiblePreviewMediaWindowSize();
    const normalizedActiveSize = normalizeBiblePreviewOutputSize(activeWindowSize);
    if (normalizedActiveSize) return normalizedActiveSize;
  }

  try {
    await populateDisplaySelect();
  } catch (err) {
    console.error("Failed to refresh display list for Bible autofit:", err);
  }
  return selectedBiblePreviewOutputSize("dspSelct");
}

function bibleAutosizeGroupScope(entries) {
  const references = (Array.isArray(entries) ? entries : [])
    .map((entry) => String(entry?.reference || "").trim())
    .filter(Boolean);
  if (references.length === 0) return "";
  if (references.length === 1) return `${references[0]} only`;
  const first = references[0];
  const last = references[references.length - 1];
  return `${first} through ${last} (${references.length} slides)`;
}

function normalizeBibleScheduleEntryGroup(entries, outputSize = null) {
  if (!Array.isArray(entries) || entries.length <= 1) return entries;
  const shouldNormalize = entries.some(
    (entry) => normalizeScriptureAutosizeMode(entry.autosizeMode) === SCRIPTURE_AUTOSIZE_NORMALIZE,
  );
  if (!shouldNormalize) return entries;
  const resolvedSizes = entries
    .map((entry) => {
      const measureEntry = { ...entry };
      delete measureEntry.autosizeGroupFontSize;
      return measureBibleEntryAutofit(measureEntry, outputSize)?.resolvedFontSize;
    })
    .filter((fontSize) => Number.isFinite(fontSize));
  if (!resolvedSizes.length) return entries;
  const groupFontSize = Math.min(...resolvedSizes);
  const autosizeGroupScope = bibleAutosizeGroupScope(entries);
  return entries.map((entry) => ({
    ...entry,
    autosizeMode: SCRIPTURE_AUTOSIZE_NORMALIZE,
    autosizeGroupFontSize: groupFontSize,
    autosizeGroupScope,
  }));
}

async function queueEntriesForBibleScheduleEntry(entry) {
  const outputSize = await currentBibleScheduleOutputSize();
  const hydrated = hydrateBibleEntryStyle(entry);
  const verseRows = await bibleVerseRowsForEntry(hydrated);
  const resolvedEntry = verseRows.length > 0
    ? { ...hydrated, verseRows }
    : hydrated;
  const resolved = renderScriptureForTarget(resolvedEntry, {
    outputRole: "audience",
    outputSize,
    activeSlideId: resolvedEntry.currentSlideId,
    style: resolvedEntry,
  });
  const queueEntry = queueEntryFromBibleEntry(resolvedEntry);
  queueEntry.currentSlideId = resolved.activeUnit?.slideId || null;
  queueEntry.bible.currentSlideId = queueEntry.currentSlideId;
  return [queueEntry];
}

async function applySelectedBibleVersePreview({ liveSync = true } = {}) {
  const requestId = bibleReferenceRequestId;
  const selectedEntry = await bibleEntryFromSelectedVerses();
  // A later click may have changed the selection while getText() was pending.
  // Only the request that still describes the current selection may repaint.
  if (requestId !== bibleReferenceRequestId || !bibleEntryMatchesCurrentVerseSelection(selectedEntry)) return false;
  Object.assign(bibleDesignerState, selectedEntry);
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (referenceInput) referenceInput.value = selectedEntry.reference;
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: Boolean(liveSync) && typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (liveSync) {
    syncActiveScheduledBiblePresentation();
    void syncShowNowBiblePresentation().catch(console.error);
  }
  return true;
}

// Reuse only the chapter returned by this browser action. A later preview
// or live output obtains its own view from the provider.
function previewFromBibleChapter(chapter, reference) {
  if (chapter.error || chapter.version !== reference.version ||
      Number(chapter.chapter) !== reference.chapter ||
      (reference.verse && !reference.selectedVerses?.length)) return null;
  const verseRows = reference.selectedVerses?.length
    ? selectBibleVerseRows(chapter, reference.selectedVerses)
    : bibleTextVerseRows(chapter);
  if (!verseRows.length) return null;
  return {
    ...reference, attribution: chapter.attribution, verseRows,
    selectedVerses: verseRows.map(row => row.verseNumber),
    text: bibleEntryTextForVerseRows(verseRows),
  };
}

async function refreshBibleLookupPreview(opts = {}) {
  const requestId = bibleReferenceRequestId;
  if (!(await syncBibleStateFromControls({ resolved: opts.resolved })) ||
      requestId !== bibleReferenceRequestId) return false;
  const requestedReference = bibleDesignerState.reference;
  const requestedVersion = bibleDesignerState.version;
  const requestedReferenceInput = document.getElementById("bibleReferenceInput")?.value || "";
  const result = opts.chapter
    ? previewFromBibleChapter(opts.chapter, opts.reference)
    : await lookupBibleReference(requestedReference, requestedVersion);
  if (
    requestId !== bibleReferenceRequestId ||
    (opts.reference && (opts.reference.version !== requestedVersion ||
      opts.reference.reference !== requestedReference)) ||
    bibleDesignerState.reference !== requestedReference ||
    bibleDesignerState.version !== requestedVersion ||
    (document.getElementById("bibleReferenceInput")?.value || "") !== requestedReferenceInput
  ) {
    return false;
  }
  if (!result) {
    if (opts.showMissing && await setBiblePreviewText(requestedReference, "Text not found", {
      expectedVersion: requestedVersion,
    })) {
      showGnomeToast("Text not found");
    }
    return false;
  }
  Object.assign(bibleDesignerState, result, {
    book: result.book || bibleDesignerState.book,
    chapter: Number.isFinite(result.chapter) ? result.chapter : bibleDesignerState.chapter,
    verse: result.verse || 0,
    verseEnd: result.verseEnd || 0,
    ...getBibleDesignerStyle(),
  });
  if (opts.chapter && result.verse) {
    // The displayed row can start earlier than the requested verse in a merged passage.
    setBibleVerseSelectionFromEntry(result);
    syncBibleVerseListSelection();
  }
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: opts.liveSync !== false && typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (opts.liveSync !== false) {
    syncActiveScheduledBiblePresentation();
    void syncShowNowBiblePresentation().catch(console.error);
  }
  return true;
}

async function currentBibleQueueEntry() {
  if (!(await syncBibleStateFromControls())) return null;
  const selectedEntry = await bibleEntryFromSelectedVerses();
  if (selectedEntry) {
    if (!bibleEntryMatchesCurrentVerseSelection(selectedEntry)) return null;
    Object.assign(bibleDesignerState, selectedEntry);
    return queueEntryFromBibleEntry(selectedEntry);
  }
  const refreshed = await refreshBibleLookupPreview({ liveSync: false });
  if (!bibleDesignerState.text && !refreshed) {
    return null;
  }
  return queueEntryFromBibleEntry(bibleDesignerState);
}

async function currentBibleTextOnlyEntry() {
  if (!(await syncBibleStateFromControls())) return null;
  const selectedEntry = await bibleEntryFromSelectedVerses();
  if (selectedEntry) {
    if (!bibleEntryMatchesCurrentVerseSelection(selectedEntry)) return null;
    Object.assign(bibleDesignerState, selectedEntry);
  } else {
    const refreshed = await refreshBibleLookupPreview({ liveSync: false });
    if (!bibleDesignerState.text && !refreshed) return null;
  }
  return {
    path: bibleQueuePath(bibleDesignerState.reference, bibleDesignerState.version),
    name: `${bibleDesignerState.reference} ${bibleDesignerState.version}`.trim(),
    type: "bible",
    autoAdvance: false,
    cueStartTime: 0,
    bible: { ...bibleDesignerState },
  };
}

async function sendBibleTextToOutput(
  entry = bibleDesignerState,
  expectedRevision = null,
  options = {},
) {
  const expectedPlaybackId = String(
    options.expectedPlaybackId ?? audiencePlaybackCoordinator.activePlaybackId() ?? "",
  );
  const stillOwnsAudience = () =>
    !expectedPlaybackId ||
    audiencePlaybackCoordinator.matchesActivePlayback({
      playbackId: expectedPlaybackId,
    });
  if (!stillOwnsAudience()) return false;
  const updateToken = ++bibleAudienceOutputUpdateToken;
  // Never put a new reference on screen beside fallback text from an older
  // entry. If the lookup fails, leave the previous complete Scripture live.
  const resolvedEntry = await bibleEntryWithLookupText(entry, { requireLookup: true });
  if (!resolvedEntry || updateToken !== bibleAudienceOutputUpdateToken) return false;
  if (!stillOwnsAudience()) return false;
  if (expectedRevision !== null && !scripturePresentation.isCurrentRevision(expectedRevision)) {
    return false;
  }
  await waitForScriptureFonts(resolvedEntry);
  if (
    updateToken !== bibleAudienceOutputUpdateToken ||
    !stillOwnsAudience() ||
    (expectedRevision !== null && !scripturePresentation.isCurrentRevision(expectedRevision))
  ) {
    return false;
  }
  if (appliedPresentationTheme) {
    const outputSize = selectedBiblePreviewOutputSize("dspSelct");
    const resolvedTheme = resolveThemeForTarget({
      theme: appliedPresentationTheme,
      contentKind: "scripture",
      outputRole: "audience",
      outputSize,
    });
    await waitForTextFonts([resolvedTheme.typography?.fontFamily], {
      documentRef: globalThis.document,
      sample: cleanBibleVerseTextForDisplay(resolvedEntry.text) || "EMS",
      fontSize: resolvedTheme.typography?.fontSize || resolvedEntry.fontSize,
    });
    if (
      updateToken !== bibleAudienceOutputUpdateToken ||
      !stillOwnsAudience() ||
      (expectedRevision !== null && !scripturePresentation.isCurrentRevision(expectedRevision))
    ) {
      return false;
    }
  }
  setLastShownBibleStyleOverrides(bibleStyleSnapshot(resolvedEntry));
  const message = buildBibleTextMessage(resolvedEntry, {
    look: SCRIPTURE_LOOK_FULLSCREEN,
  });
  const liveQueueItem =
    isQueuePlaying &&
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    isQueueItemBible(mediaQueue[currentQueueIndex])
      ? mediaQueue[currentQueueIndex]
      : null;
  message.transition = slideTransitionPayloadForQueueItem(
    liveQueueItem || { type: "bible", transition: resolvedEntry.transition },
  );
  if (!stillOwnsAudience()) return false;
  if (expectedPlaybackId) message.playbackId = expectedPlaybackId;
  sendAudienceTextMessage("bible", message);
  // The earlier updateDynUI() call happens before the first audience payload
  // is committed, so reconcile the operator controls after a successful send.
  syncBibleOperatorPreviewState();
  return true;
}

function isPresentationActiveForBibleLowerThird() {
  return Boolean(
    isQueuePresentationActive() ||
      isActiveMediaWindow() ||
      isLocalAppWindowPresentationActive() ||
      isPlaying ||
      bibleLowerThirdOutputActive,
  );
}

async function waitForBibleLowerThirdFonts(entry = bibleDesignerState) {
  const outputSize = selectedBiblePreviewOutputSize("lowerThirdDspSelct");
  const themedFont = appliedPresentationTheme
    ? resolveThemeForTarget({
        theme: appliedPresentationTheme,
        contentKind: "scripture",
        outputRole: "lowerThird",
        outputSize,
      }).typography?.fontFamily
    : "";
  await waitForTextFonts(
    [themedFont, entry.lowerThirdFontFamily, entry.fontFamily].filter(Boolean),
    {
      documentRef: globalThis.document,
      sample: cleanBibleVerseTextForDisplay(entry.text) || "EMS",
      fontSize: entry.lowerThirdFontSize || entry.fontSize || SCRIPTURE_BODY_FONT_SIZE,
    },
  );
}

function buildBibleLowerThirdOutputMessage(entry = bibleDesignerState) {
  const message = {
    ...buildBibleTextMessage(entry, { look: SCRIPTURE_LOOK_LOWER_THIRD }),
    outputRole: "lower-third",
    backgroundImage: "",
    backgroundVideo: "",
    backgroundPath: "",
  };
  return themeLowerThirdMessageIfApplied(message, "scripture");
}

function sendBibleLowerThirdTextMessage(message, options = {}) {
  const remember = options.remember !== false;
  const clearToggle = options.clearToggle !== false;
  const applyClearState = shouldApplyLiveTextClearState("lower-third", options);
  if (remember) {
    setSharedRendererState({ lastLowerThirdBibleTextMessage: { ...message } });
  }
  const outgoing = { ...message, transition: slideTransitionPayloadForQueueItem(message) };
  send("update-lower-third-text", audienceTextMessageForSend("lower-third", outgoing, options));
  syncConfidenceMonitorCarousel();
  syncLowerThirdRendererPreviewCapture();
  if (clearToggle && !applyClearState) {
    setSharedRendererState({ liveTextClearActive: false });
  }
  updateClearLiveTextButtonState();
}

async function sendBibleLowerThirdTextToOutput(
  entry = bibleDesignerState,
  updateToken,
  expectedRevision = null,
  isCurrent = () => true,
) {
  if (!isBibleLowerThirdFeatureEnabled()) return false;
  const token = updateToken ?? nextLowerThirdOutputUpdateToken();
  await waitForBibleLowerThirdFonts(entry);
  if (!isCurrent() || token !== lowerThirdOutputUpdateToken) return false;
  if (expectedRevision !== null && !scripturePresentation.isCurrentRevision(expectedRevision)) {
    return false;
  }
  const message = buildBibleLowerThirdOutputMessage(entry);
  sendBibleLowerThirdTextMessage(message);
  setSharedRendererState({ activeLowerThirdContentType: "bible" });
  setSharedRendererState({ bibleLowerThirdLiveCueKey: bibleLowerThirdCueKey(message.lowerThirdSegmentIndex, entry) });
  songLowerThirdState.liveKey = "";
  renderSongLowerThirdControls();
  syncBibleLookControls(message);
  return true;
}

async function showCuedBibleLowerThird() {
  if (!hasLowerThirdOutputSelected()) {
    showGnomeToast("Choose a lower-third output display");
    return false;
  }
  if (!isPresentationActiveForBibleLowerThird()) {
    if (
      !hasAudienceOutputSelected() &&
      !(await requestAudienceOutputDevice({ invoke }))
    ) {
      return false;
    }
    const started = await showBibleTextNow();
    if (started) showGnomeToast("Audience and lower third shown");
    return started;
  }
  await syncBibleStateFromControls();
  const resolvedEntry = await bibleEntryWithLookupText(bibleDesignerState);
  if (resolvedEntry && resolvedEntry !== bibleDesignerState) {
    Object.assign(bibleDesignerState, resolvedEntry);
  }
  const wasActive = bibleLowerThirdOutputActive;
  if (wasActive) {
    await sendBibleLowerThirdTextToOutput(bibleDesignerState);
  } else if (!(await ensureBibleLowerThirdOutput(bibleDesignerState))) {
    return false;
  }
  showGnomeToast(wasActive ? "Lower third updated" : "Lower third shown");
  return true;
}

async function liveBibleAudienceTextMessageForClear() {
  const liveItem = currentLiveQueueItem();
  if (isQueueItemBible(liveItem)) {
    const entry = await resolvedBibleEntryForItem(liveItem);
    return buildBibleTextMessage(entry, { look: SCRIPTURE_LOOK_FULLSCREEN });
  }
  if (lastAudienceBibleTextMessage) return lastAudienceBibleTextMessage;
  const entry = await currentBibleTextOnlyEntry();
  return entry
    ? buildBibleTextMessage(bibleEntryWithShowNowStyle(entry).bible, {
        look: SCRIPTURE_LOOK_FULLSCREEN,
      })
    : null;
}

async function clearLiveBibleText({ quiet = false } = {}) {
  const audienceLive = hasLiveAudienceTextPresentation("bible");
  const lowerThirdLive = hasLiveLowerThirdText("bible");
  if (!audienceLive && !lowerThirdLive) {
    if (!quiet) showGnomeToast("No Bible text is live");
    return false;
  }

  let cleared = false;
  if (audienceLive) {
    const message = await liveBibleAudienceTextMessageForClear();
    if (message) {
      const clearedMessage = clearTextFromPresentationMessage(message);
      sendAudienceTextMessage("bible", clearedMessage, {
        remember: false,
        clearToggle: false,
      });
      cleared = true;
    }
  }
  if (lowerThirdLive) {
    const sourceMessage =
      lastLowerThirdBibleTextMessage ||
      (await waitForBibleLowerThirdFonts(bibleDesignerState),
      buildBibleLowerThirdOutputMessage(bibleDesignerState));
    const clearedMessage = clearTextFromPresentationMessage({
      ...sourceMessage,
      outputRole: "lower-third",
    });
    sendBibleLowerThirdTextMessage(clearedMessage, {
      remember: false,
      clearToggle: false,
    });
    cleared = true;
  }

  if (cleared) {
    if (!quiet) showGnomeToast("Bible text cleared");
    return true;
  }
  if (!quiet) showGnomeToast("Could not clear Bible text");
  return false;
}

async function restoreLiveBibleText({ quiet = false } = {}) {
  const audienceLive = hasLiveAudienceTextPresentation("bible");
  const lowerThirdLive = hasLiveLowerThirdText("bible");
  if (!audienceLive && !lowerThirdLive) {
    if (!quiet) showGnomeToast("No Bible text is live");
    return false;
  }

  let restored = false;
  if (audienceLive) {
    const message =
      lastAudienceBibleTextMessage || (await liveBibleAudienceTextMessageForClear());
    if (message) {
      sendAudienceTextMessage("bible", message, { respectLiveTextClearState: false });
      restored = true;
    }
  }
  if (lowerThirdLive) {
    const message = {
      ...(lastLowerThirdBibleTextMessage ||
        (await waitForBibleLowerThirdFonts(bibleDesignerState),
        buildBibleLowerThirdOutputMessage(bibleDesignerState))),
      outputRole: "lower-third",
    };
    sendBibleLowerThirdTextMessage(message, { respectLiveTextClearState: false });
    restored = true;
  }

  if (restored) {
    if (!quiet) showGnomeToast("Bible text restored");
    return true;
  }
  if (!quiet) showGnomeToast("Could not restore Bible text");
  return false;
}

async function closeBibleLowerThirdOutput() {
  scripturePresentation.dispatch({
    type: "OUTPUT_STATUS_CHANGED",
    output: "lowerThird",
    status: "closed",
  });
  nextLowerThirdOutputUpdateToken();
  setSharedRendererState({ bibleLowerThirdOutputActive: false });
  setSharedRendererState({ activeLowerThirdContentType: null });
  setSharedRendererState({ bibleLowerThirdLiveCueKey: "" });
  setSharedRendererState({ lastLowerThirdBibleTextMessage: null });
  songLowerThirdState.liveKey = "";
  stopLowerThirdRendererPreviewCapture();
  syncConfidenceMonitorCarousel();
  renderSongLowerThirdControls();
  updateClearLiveTextButtonState();
  try {
    return await invoke("close-lower-third-window-now");
  } catch (err) {
    console.error("Failed to close lower third output:", err);
    return false;
  }
}

async function ensureBibleLowerThirdOutput(entry = bibleDesignerState, expectedRevision = null, isCurrent = () => true) {
  if (!isBibleLowerThirdFeatureEnabled()) {
    return false;
  }
  const displayValue = selectedDisplayValueFromSelect("lowerThirdDspSelct");
  if (!displayValue) {
    return false;
  }
  const alreadyOpen = bibleLowerThirdOutputActive;
  const updateToken = nextLowerThirdOutputUpdateToken();
  await waitForBibleLowerThirdFonts(entry);
  if (!isCurrent() || updateToken !== lowerThirdOutputUpdateToken) return false;
  if (expectedRevision !== null && !scripturePresentation.isCurrentRevision(expectedRevision)) {
    return false;
  }
  const message = buildBibleLowerThirdOutputMessage(entry);
  const windowOptions = {
    backgroundColor: message.chromaKeyColor || SCRIPTURE_LOWER_THIRD_CHROMA_KEY_COLOR,
    webPreferences: {
      v8CacheOptions: "bypassHeatCheckAndEagerCompile",
      contextIsolation: true,
      sandbox: true,
      enableWebSQL: false,
      webgl: false,
      skipTaskbar: true,
      additionalArguments: [
        "__mediafile-ems=" + encodeURIComponent(bibleQueuePath(entry.reference, entry.version)),
        "__isText",
        "__lowerThirdOutput",
      ],
      devTools: true,
    },
  };
  try {
    const windowId = await invoke("create-lower-third-window", windowOptions, displayValue);
    if (!isCurrent() || updateToken !== lowerThirdOutputUpdateToken) {
      if (!alreadyOpen) await discardUnclaimedLowerThirdWindow(windowId);
      return false;
    }
    setSharedRendererState({ bibleLowerThirdOutputActive: Boolean(windowId) });
    updateClearLiveTextButtonState();
    if (expectedRevision !== null && !scripturePresentation.isCurrentRevision(expectedRevision)) {
      if (!alreadyOpen && bibleLowerThirdOutputActive) {
        await closeBibleLowerThirdOutput();
      }
      return false;
    }
    if (bibleLowerThirdOutputActive) {
      const sent = await sendBibleLowerThirdTextToOutput(entry, updateToken, expectedRevision, isCurrent);
      if (sent === false) {
        if (
          !alreadyOpen &&
          updateToken === lowerThirdOutputUpdateToken &&
          bibleLowerThirdOutputActive
        ) {
          await closeBibleLowerThirdOutput();
        }
        return false;
      }
    }
    return bibleLowerThirdOutputActive;
  } catch (err) {
    console.error("Failed to create lower third output:", err);
    if (updateToken === lowerThirdOutputUpdateToken) {
      showGnomeToast("Failed to open lower third output");
      setSharedRendererState({ bibleLowerThirdOutputActive: false });
    }
    return false;
  }
}

function normalizeProjectScriptureOverrides(overrides = {}) {
  if (!overrides || typeof overrides !== "object") {
    return {
      fontFamily: "",
      fontSize: undefined,
      autosizeMode: "",
      minFontSize: undefined,
      autoSplit: undefined,
      color: "",
      backgroundColor: "",
      backgroundPath: "",
      lowerThirdColor: "",
      lowerThirdChromaKeyColor: "",
      lowerThirdFontFamily: "",
      lowerThirdFontSize: undefined,
      lowerThirdBarBackgroundColor: "",
      lowerThirdBarBackgroundPath: "",
    };
  }
  return {
    fontFamily:
      typeof overrides.fontFamily === "string" ? overrides.fontFamily : "",
    fontSize:
      Number.isFinite(overrides.fontSize) ? overrides.fontSize : undefined,
    autosizeMode:
      typeof overrides.autosizeMode === "string" && overrides.autosizeMode
        ? normalizeScriptureAutosizeMode(overrides.autosizeMode)
        : "",
    minFontSize:
      Number.isFinite(overrides.minFontSize)
        ? normalizeScriptureMinFontSize(overrides.minFontSize, overrides.fontSize)
        : undefined,
    autoSplit:
      typeof overrides.autoSplit === "boolean" ? overrides.autoSplit : undefined,
    color:
      typeof overrides.color === "string" ? overrides.color : "",
    backgroundColor:
      typeof overrides.backgroundColor === "string" ? overrides.backgroundColor : "",
    backgroundPath:
      typeof overrides.backgroundPath === "string" ? overrides.backgroundPath : "",
    lowerThirdColor:
      typeof overrides.lowerThirdColor === "string" ? overrides.lowerThirdColor : "",
    lowerThirdChromaKeyColor:
      typeof overrides.lowerThirdChromaKeyColor === "string"
        ? overrides.lowerThirdChromaKeyColor
        : "",
    lowerThirdFontFamily:
      typeof overrides.lowerThirdFontFamily === "string"
        ? overrides.lowerThirdFontFamily
        : "",
    lowerThirdFontSize:
      Number.isFinite(overrides.lowerThirdFontSize)
        ? overrides.lowerThirdFontSize
        : undefined,
    lowerThirdBarBackgroundColor:
      typeof overrides.lowerThirdBarBackgroundColor === "string"
        ? overrides.lowerThirdBarBackgroundColor
        : "",
    lowerThirdBarBackgroundPath:
      typeof overrides.lowerThirdBarBackgroundPath === "string"
        ? overrides.lowerThirdBarBackgroundPath
        : "",
  };
}

function projectScriptureTextFromOverrides(overrides = projectScriptureOverrides) {
  const normalized = normalizeProjectScriptureOverrides(overrides);
  if (
    !normalized.fontFamily &&
    !Number.isFinite(normalized.fontSize) &&
    !normalized.autosizeMode &&
    !Number.isFinite(normalized.minFontSize) &&
    typeof normalized.autoSplit !== "boolean" &&
    !normalized.color &&
    !normalized.backgroundColor &&
    !normalized.backgroundPath &&
    !normalized.lowerThirdColor &&
    !normalized.lowerThirdChromaKeyColor &&
    !normalized.lowerThirdFontFamily &&
    !Number.isFinite(normalized.lowerThirdFontSize) &&
    !normalized.lowerThirdBarBackgroundColor &&
    !normalized.lowerThirdBarBackgroundPath
  ) {
    return undefined;
  }
  return {
    appliesTo: "scripture",
    themeOverrides: {
      textContainer: {
        typography: {
          fontFamily: normalized.fontFamily || undefined,
          fontSize: Number.isFinite(normalized.fontSize) ? normalized.fontSize : undefined,
          autosizeMode: normalized.autosizeMode || undefined,
          minFontSize: Number.isFinite(normalized.minFontSize)
            ? normalized.minFontSize
            : undefined,
          autoSplit:
            typeof normalized.autoSplit === "boolean" ? normalized.autoSplit : undefined,
          fontColor: normalized.color || undefined,
        },
      },
      background: {
        color: normalized.backgroundColor || undefined,
      },
    },
    presentation: {
      fontFamily: normalized.fontFamily || undefined,
      fontSize: Number.isFinite(normalized.fontSize) ? normalized.fontSize : undefined,
      autosizeMode: normalized.autosizeMode || undefined,
      minFontSize: Number.isFinite(normalized.minFontSize)
        ? normalized.minFontSize
        : undefined,
      autoSplit:
        typeof normalized.autoSplit === "boolean" ? normalized.autoSplit : undefined,
      textColor: normalized.color || undefined,
      backgroundColor: normalized.backgroundColor || undefined,
      backgroundPath: normalized.backgroundPath || "",
      lowerThirdTextColor: normalized.lowerThirdColor || undefined,
      lowerThirdChromaKeyColor: normalized.lowerThirdChromaKeyColor || undefined,
      lowerThirdFontFamily: normalized.lowerThirdFontFamily || undefined,
      lowerThirdFontSize: Number.isFinite(normalized.lowerThirdFontSize)
        ? normalized.lowerThirdFontSize
        : undefined,
      lowerThirdBarBackgroundColor: normalized.lowerThirdBarBackgroundColor || undefined,
      lowerThirdBarBackgroundPath: normalized.lowerThirdBarBackgroundPath || "",
      lowerThirdBarBackgroundAssetId: undefined,
    },
  };
}

function overridesFromProjectScriptureText(projectScriptureText = {}) {
  const presentation =
    projectScriptureText?.presentation && typeof projectScriptureText.presentation === "object"
      ? projectScriptureText.presentation
      : {};
  const typography =
    projectScriptureText?.themeOverrides?.textContainer?.typography &&
    typeof projectScriptureText.themeOverrides.textContainer.typography === "object"
      ? projectScriptureText.themeOverrides.textContainer.typography
      : {};
  const background =
    projectScriptureText?.themeOverrides?.background &&
    typeof projectScriptureText.themeOverrides.background === "object"
      ? projectScriptureText.themeOverrides.background
      : {};
  return normalizeProjectScriptureOverrides({
    fontFamily:
      typeof presentation.fontFamily === "string"
        ? presentation.fontFamily
        : typeof typography.fontFamily === "string"
          ? typography.fontFamily
          : "",
    fontSize:
      Number.isFinite(presentation.fontSize)
        ? presentation.fontSize
        : Number.isFinite(typography.fontSize)
          ? typography.fontSize
          : undefined,
    autosizeMode:
      typeof presentation.autosizeMode === "string"
        ? presentation.autosizeMode
        : typeof typography.autosizeMode === "string"
          ? typography.autosizeMode
          : "",
    minFontSize:
      Number.isFinite(presentation.minFontSize)
        ? presentation.minFontSize
        : Number.isFinite(typography.minFontSize)
          ? typography.minFontSize
          : undefined,
    autoSplit:
      typeof presentation.autoSplit === "boolean"
        ? presentation.autoSplit
        : typeof typography.autoSplit === "boolean"
          ? typography.autoSplit
          : undefined,
    color:
      typeof presentation.textColor === "string"
        ? presentation.textColor
        : typeof typography.fontColor === "string"
          ? typography.fontColor
          : "",
    backgroundColor:
      typeof presentation.backgroundColor === "string"
        ? presentation.backgroundColor
        : typeof background.color === "string"
          ? background.color
          : "",
    backgroundPath:
      typeof presentation.backgroundPath === "string"
        ? presentation.backgroundPath
        : "",
    lowerThirdColor:
      typeof presentation.lowerThirdTextColor === "string"
        ? presentation.lowerThirdTextColor
        : "",
    lowerThirdChromaKeyColor:
      typeof presentation.lowerThirdChromaKeyColor === "string"
        ? presentation.lowerThirdChromaKeyColor
        : "",
    lowerThirdFontFamily:
      typeof presentation.lowerThirdFontFamily === "string"
        ? presentation.lowerThirdFontFamily
        : "",
    lowerThirdFontSize:
      Number.isFinite(presentation.lowerThirdFontSize)
        ? presentation.lowerThirdFontSize
        : undefined,
    lowerThirdBarBackgroundColor:
      typeof presentation.lowerThirdBarBackgroundColor === "string"
        ? presentation.lowerThirdBarBackgroundColor
        : "",
    lowerThirdBarBackgroundPath:
      typeof presentation.lowerThirdBarBackgroundPath === "string"
        ? presentation.lowerThirdBarBackgroundPath
        : "",
  });
}

function bibleBackgroundDisplayName(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return "Choose Background…";
  return queueBasename(filePath) || "Selected Background";
}

function bibleLowerThirdBarBackgroundDisplayName(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return "Choose Bar Graphic…";
  return queueBasename(filePath) || "Selected Bar Graphic";
}

function syncBibleLowerThirdBarBackgroundLabel(filePath = bibleDesignerState.lowerThirdBarBackgroundPath) {
  const label = document.getElementById("bibleLowerThirdBarBackgroundLabel");
  if (label) label.textContent = bibleLowerThirdBarBackgroundDisplayName(filePath);
}

function parseBibleQueuePath(filePath) {
  if (!isBiblePath(filePath)) return null;
  try {
    const payload = decodeURIComponent(filePath.slice(bibleUriPrefix.length));
    const separatorIndex = payload.indexOf(":");
    if (separatorIndex < 0) {
      return {
        version: "KJV",
        reference: payload,
      };
    }
    return {
      version: payload.slice(0, separatorIndex) || "KJV",
      reference: payload.slice(separatorIndex + 1),
    };
  } catch {
    return null;
  }
}

function bibleQueueItemBaseEntry(item) {
  if (!isQueueItemBible(item)) return null;
  const pathEntry = parseBibleQueuePath(item.path);
  return {
    ...(item?.bible && typeof item.bible === "object" ? item.bible : {}),
    ...(pathEntry || {}),
    currentSlideId:
      item?.currentSlideId ||
      item?.bible?.currentSlideId ||
      null,
  };
}

async function resolveBibleQueueItemEntry(item, opts = {}) {
  const baseEntry = bibleQueueItemBaseEntry(item);
  if (!baseEntry) return null;
  const pathEntry = parseBibleQueuePath(item.path);
  const resolvedEntry = await bibleEntryWithLookupText(baseEntry, opts);
  if (!resolvedEntry?.reference) return null;
  return {
    ...resolvedEntry,
    version: resolvedEntry.version || pathEntry?.version || "KJV",
    reference: resolvedEntry.reference || pathEntry?.reference || "",
  };
}

function resolveBibleQueueItemEntryShallow(item) {
  const baseEntry = bibleQueueItemBaseEntry(item);
  if (!baseEntry?.reference) return null;
  const pathEntry = parseBibleQueuePath(item.path);
  return {
    ...baseEntry,
    version: baseEntry.version || pathEntry?.version || "KJV",
    reference: baseEntry.reference || pathEntry?.reference || "",
  };
}

function resolvedBibleStyleDefaults() {
  return {
    fontFamily: projectScriptureOverrides.fontFamily || SCRIPTURE_FONT_FAMILY,
    fontSize: Number.isFinite(projectScriptureOverrides.fontSize)
      ? projectScriptureOverrides.fontSize
      : SCRIPTURE_BODY_FONT_SIZE,
    autosizeMode: normalizeScriptureAutosizeMode(projectScriptureOverrides.autosizeMode),
    minFontSize: Number.isFinite(projectScriptureOverrides.minFontSize)
      ? normalizeScriptureMinFontSize(
          projectScriptureOverrides.minFontSize,
          Number.isFinite(projectScriptureOverrides.fontSize)
            ? projectScriptureOverrides.fontSize
            : SCRIPTURE_BODY_FONT_SIZE,
        )
      : SCRIPTURE_MIN_BODY_FONT_SIZE,
    autoSplit:
      typeof projectScriptureOverrides.autoSplit === "boolean"
        ? projectScriptureOverrides.autoSplit
        : true,
    color: projectScriptureOverrides.color || "#ffffff",
    backgroundColor: projectScriptureOverrides.backgroundColor || "#000000",
    backgroundPath: projectScriptureOverrides.backgroundPath || "",
    lowerThirdColor:
      projectScriptureOverrides.lowerThirdColor || SCRIPTURE_LOWER_THIRD_TEXT_COLOR,
    lowerThirdChromaKeyColor:
      projectScriptureOverrides.lowerThirdChromaKeyColor ||
      lowerThirdPreferenceChromaKeyColor,
    lowerThirdFontFamily:
      projectScriptureOverrides.lowerThirdFontFamily || "",
    lowerThirdFontSize: Number.isFinite(projectScriptureOverrides.lowerThirdFontSize)
      ? projectScriptureOverrides.lowerThirdFontSize
      : SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE,
    lowerThirdBarBackgroundColor:
      projectScriptureOverrides.lowerThirdBarBackgroundColor ||
      SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND,
    lowerThirdBarBackgroundPath:
      projectScriptureOverrides.lowerThirdBarBackgroundPath || "",
    look: SCRIPTURE_DEFAULT_LOOK,
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
  };
}

function normalizedProjectBibleVersion(value, fallback = "KJV") {
  const version = bibleVersionValue(value || fallback || "KJV");
  return typeof version === "string" && version.trim() ? version.trim() : "KJV";
}

function normalizedProjectBibleSelectedVerses(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const result = [];
  values.forEach((value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    const verseNumber = Math.trunc(n);
    if (verseNumber <= 0 || seen.has(verseNumber)) return;
    seen.add(verseNumber);
    result.push(verseNumber);
  });
  return result;
}

function projectBibleReferenceOnlyEntry(entry = {}, opts = {}) {
  const source = entry && typeof entry === "object" ? entry : {};
  const pathEntry = opts?.pathEntry && typeof opts.pathEntry === "object"
    ? opts.pathEntry
    : {};
  const defaults = resolvedBibleStyleDefaults();
  const selectedVerses = normalizedProjectBibleSelectedVerses(source.selectedVerses);
  const reference = normalizeScriptureReference(
    source.reference || pathEntry.reference || "",
  );
  const result = {
    version: normalizedProjectBibleVersion(source.version, pathEntry.version || "KJV"),
    reference,
    book: typeof source.book === "string" ? source.book : "",
    bookAbbreviation:
      typeof source.bookAbbreviation === "string" ? source.bookAbbreviation : "",
    chapter: Number.isFinite(source.chapter) ? source.chapter : 1,
    verse: Number.isFinite(source.verse) ? source.verse : 0,
    verseEnd: Number.isFinite(source.verseEnd) ? source.verseEnd : 0,
    verseSelector: typeof source.verseSelector === "string" ? source.verseSelector : "",
    fontFamily:
      typeof source.fontFamily === "string" && source.fontFamily
        ? source.fontFamily
        : defaults.fontFamily,
    fontSize: Number.isFinite(source.fontSize) ? source.fontSize : defaults.fontSize,
    autosizeMode: normalizeScriptureAutosizeMode(source.autosizeMode || defaults.autosizeMode),
    minFontSize: Number.isFinite(source.minFontSize)
      ? normalizeScriptureMinFontSize(
          source.minFontSize,
          Number.isFinite(source.fontSize) ? source.fontSize : defaults.fontSize,
        )
      : defaults.minFontSize,
    autoSplit:
      typeof source.autoSplit === "boolean" ? source.autoSplit : defaults.autoSplit,
    autosizeGroupFontSize: Number.isFinite(source.autosizeGroupFontSize)
      ? normalizeScriptureFontSize(source.autosizeGroupFontSize)
      : undefined,
    autosizeGroupScope:
      typeof source.autosizeGroupScope === "string" ? source.autosizeGroupScope : "",
    color:
      typeof source.color === "string" && source.color
        ? source.color
        : defaults.color,
    backgroundColor:
      typeof source.backgroundColor === "string" && source.backgroundColor
        ? source.backgroundColor
        : defaults.backgroundColor,
    backgroundPath:
      typeof source.backgroundPath === "string"
        ? source.backgroundPath
        : defaults.backgroundPath,
    lowerThirdColor:
      typeof source.lowerThirdColor === "string" && source.lowerThirdColor
        ? source.lowerThirdColor
        : defaults.lowerThirdColor,
    lowerThirdChromaKeyColor:
      typeof source.lowerThirdChromaKeyColor === "string" && source.lowerThirdChromaKeyColor
        ? source.lowerThirdChromaKeyColor
        : defaults.lowerThirdChromaKeyColor,
    look: normalizeScriptureLook(source.look || defaults.look),
    lowerThirdSegmentIndex: Number.isFinite(source.lowerThirdSegmentIndex)
      ? Math.max(0, Math.trunc(source.lowerThirdSegmentIndex))
      : 0,
    currentSlideId:
      typeof source.currentSlideId === "string" ? source.currentSlideId : null,
    currentLowerThirdSlideId:
      typeof source.currentLowerThirdSlideId === "string"
        ? source.currentLowerThirdSlideId
        : null,
  };
  if (selectedVerses.length > 0) result.selectedVerses = selectedVerses;
  if (source.itemTheme && typeof source.itemTheme === "object") {
    result.itemTheme = opts.deferThemeNormalization ? source.itemTheme : normalizeItemTheme(source.itemTheme);
  }
  return result;
}

function projectBibleReferenceEntryForQueueItem(item, deferThemeNormalization = false) {
  const pathEntry = parseBibleQueuePath(item?.path);
  return projectBibleReferenceOnlyEntry(
    item?.bible && typeof item.bible === "object" ? item.bible : {},
    { pathEntry, deferThemeNormalization },
  );
}

function projectBibleQueueName(entry) {
  return `${entry?.reference || ""} ${entry?.version || "KJV"}`.trim() || "Bible";
}

function hydrateBibleEntryStyle(entry = {}) {
  const defaults = resolvedBibleStyleDefaults();
  return {
    ...defaults,
    ...entry,
    attribution: biblePresentationAttribution(entry),
    fontFamily:
      typeof entry?.fontFamily === "string" && entry.fontFamily.trim()
        ? entry.fontFamily
        : defaults.fontFamily,
    fontSize: Number.isFinite(entry?.fontSize) ? entry.fontSize : defaults.fontSize,
    autosizeMode: normalizeScriptureAutosizeMode(entry?.autosizeMode || defaults.autosizeMode),
    minFontSize: Number.isFinite(entry?.minFontSize)
      ? normalizeScriptureMinFontSize(
          entry.minFontSize,
          Number.isFinite(entry?.fontSize) ? entry.fontSize : defaults.fontSize,
        )
      : defaults.minFontSize,
    autoSplit:
      typeof entry?.autoSplit === "boolean" ? entry.autoSplit : defaults.autoSplit,
    autosizeGroupFontSize: Number.isFinite(entry?.autosizeGroupFontSize)
      ? normalizeScriptureFontSize(entry.autosizeGroupFontSize)
      : undefined,
    autosizeGroupScope:
      typeof entry?.autosizeGroupScope === "string" ? entry.autosizeGroupScope : "",
    color:
      typeof entry?.color === "string" && entry.color
        ? entry.color
        : defaults.color,
    backgroundColor:
      typeof entry?.backgroundColor === "string" && entry.backgroundColor
        ? entry.backgroundColor
        : defaults.backgroundColor,
    backgroundPath:
      typeof entry?.backgroundPath === "string"
        ? entry.backgroundPath
        : defaults.backgroundPath,
    lowerThirdColor:
      typeof entry?.lowerThirdColor === "string" && entry.lowerThirdColor
        ? entry.lowerThirdColor
        : defaults.lowerThirdColor,
    lowerThirdChromaKeyColor:
      typeof entry?.lowerThirdChromaKeyColor === "string" && entry.lowerThirdChromaKeyColor
        ? entry.lowerThirdChromaKeyColor
        : defaults.lowerThirdChromaKeyColor,
    look: normalizeScriptureLook(entry?.look || defaults.look),
    lowerThirdSegmentIndex: Number.isFinite(entry?.lowerThirdSegmentIndex)
      ? Math.max(0, Math.trunc(entry.lowerThirdSegmentIndex))
      : 0,
    currentLowerThirdSlideId:
      typeof entry?.currentLowerThirdSlideId === "string"
        ? entry.currentLowerThirdSlideId
        : null,
  };
}

async function resolvedBibleEntryForItem(item, opts = {}) {
  const resolvedEntry = await resolveBibleQueueItemEntry(item, opts);
  if (resolvedEntry) {
    return {
      ...hydrateBibleEntryStyle(resolvedEntry),
      transition: item?.transition || DEFAULT_ITEM_SLIDE_TRANSITION,
    };
  }
  if (opts.requireLookup === true) return null;
  const pathEntry = parseBibleQueuePath(item?.path);
  const baseEntry = {
    ...(item?.bible && typeof item.bible === "object" ? item.bible : {}),
    ...(pathEntry || {}),
  };
  return {
    ...hydrateBibleEntryStyle(await bibleEntryWithLookupText(baseEntry)),
    transition: item?.transition || DEFAULT_ITEM_SLIDE_TRANSITION,
  };
}

function bibleEntryMatchesQueueItemShallow(entry, item) {
  if (!entry || !isQueueItemBible(item)) return false;
  const itemEntry = resolveBibleQueueItemEntryShallow(item);
  const entryReference = normalizeScriptureReference(entry.reference || "");
  const itemReference = normalizeScriptureReference(itemEntry?.reference || "");
  const entryVersion = entry.version || "KJV";
  const itemVersion = itemEntry?.version || parseBibleQueuePath(item.path)?.version || "KJV";
  return Boolean(
    entryReference &&
      itemReference &&
      entryReference === itemReference &&
      entryVersion === itemVersion,
  );
}

async function bibleEntryMatchesQueueItem(entry, item) {
  if (!entry || !isQueueItemBible(item)) return false;
  const itemEntry = (await resolveBibleQueueItemEntry(item)) || resolveBibleQueueItemEntryShallow(item);
  const entryReference = normalizeScriptureReference(entry.reference || "");
  const itemReference = normalizeScriptureReference(itemEntry?.reference || "");
  const entryVersion = entry.version || "KJV";
  const itemVersion = itemEntry?.version || parseBibleQueuePath(item.path)?.version || "KJV";
  return Boolean(
    entryReference &&
      itemReference &&
      entryReference === itemReference &&
      entryVersion === itemVersion,
  );
}

function currentBibleEditorTargetItem() {
  const targetIndex = currentBibleEditorTargetIndex();
  return targetIndex >= 0 ? mediaQueue[targetIndex] : null;
}

function isBibleEditorShowOnlyTextMode() {
  const targetItem = currentBibleEditorTargetItem();
  return !targetItem || !bibleEntryMatchesQueueItemShallow(bibleDesignerState, targetItem);
}

function setBibleVerseSelectionFromEntry(entry = bibleDesignerState) {
  bibleVerseSelection.verses.clear();
  const explicitVerses = Array.isArray(entry.selectedVerses)
    ? entry.selectedVerses.filter((verseNumber) => Number.isFinite(verseNumber) && verseNumber > 0)
    : verseNumbersFromSelector(verseSelectorFromReference(entry.reference), 500);
  if (explicitVerses.length > 0) {
    explicitVerses.forEach((verseNumber) => bibleVerseSelection.verses.add(verseNumber));
    bibleVerseSelection.anchor = explicitVerses[0];
    return;
  }
  const start = Number.isFinite(entry.verse) && entry.verse > 0 ? entry.verse : 0;
  const end =
    Number.isFinite(entry.verseEnd) && entry.verseEnd > start
      ? entry.verseEnd
      : start;
  if (start > 0) {
    for (let verseNumber = start; verseNumber <= end; verseNumber += 1) {
      bibleVerseSelection.verses.add(verseNumber);
    }
  }
  bibleVerseSelection.anchor = start;
}

function scrollBibleViewerToCurrentVerse() {
  const verse = Number.isFinite(bibleDesignerState.verse) ? bibleDesignerState.verse : 0;
  if (verse <= 0) return;
  const row = document.querySelector(`.bible-verse-row[data-verse="${verse}"]`);
  centerBibleVerseRowInList(row);
}

function syncBibleBackgroundLabel(filePath = bibleDesignerState.backgroundPath) {
  const label = document.getElementById("bibleBackgroundLabel");
  if (!label) return;
  label.textContent = bibleBackgroundDisplayName(filePath);
  label.title = typeof filePath === "string" ? filePath : "";
}

async function loadBibleEntryIntoEditor(entry = bibleDesignerState, opts = {}) {
  const generation = biblePurgeGeneration;
  const resolvedEntry = hydrateBibleEntryStyle(await bibleEntryWithLookupText(entry));
  if (generation !== biblePurgeGeneration && resolvedEntry.version?.startsWith("apibible.")) return false;
  if (
    typeof opts?.previewLoadToken === "number" &&
    !isCurrentPreviewLoad(opts.previewLoadToken)
  ) {
    return false;
  }
  await waitForBiblePreviewFonts(resolvedEntry).catch(() => {});
  if (generation !== biblePurgeGeneration && resolvedEntry.version?.startsWith("apibible.")) return false;
  if (
    typeof opts?.previewLoadToken === "number" &&
    !isCurrentPreviewLoad(opts.previewLoadToken)
  ) {
    return false;
  }
  bibleReferenceRequestId++;
  Object.assign(bibleDesignerState, resolvedEntry);
  // Showing a schedule item must not replace the translation the operator last chose.
  setBibleDesignerVersion(bibleDesignerState.version, { syncControls: false, persist: false });
  setBibleVerseSelectionFromEntry(bibleDesignerState);
  syncBibleSelectorsFromState();
  syncBibleStyleControlsFromState();
  syncBibleBackgroundLabel(bibleDesignerState.backgroundPath);
  void renderBibleVerseList();
  if (opts.scroll !== false) {
    window.requestAnimationFrame(scrollBibleViewerToCurrentVerse);
  }
  applyBiblePreview(bibleDesignerState, { show: opts.show, fontsReadyRetry: true });
  if (!["live", "taking"].includes(scripturePresentation.state.status)) {
    const targetIndex = currentBibleEditorTargetIndex();
    const targetItem = targetIndex >= 0 ? mediaQueue[targetIndex] : null;
    const audienceMessage = buildBibleTextMessage(bibleDesignerState, {
      look: SCRIPTURE_LOOK_FULLSCREEN,
    });
    const cursor = scriptureCursorFromPresentation(audienceMessage.resolvedPresentation);
    scripturePresentation.dispatch({
      type: "SOURCE_PREVIEWED",
      source: scripturePresentationSource(bibleDesignerState, {
        item: targetItem,
        scheduleIndex: targetIndex,
      }),
      cursor,
    });
  }
  return true;
}

function currentBibleEditorTargetIndex() {
  if (
    previewCueIndex >= 0 &&
    previewCueIndex < mediaQueue.length &&
    isQueueItemBible(mediaQueue[previewCueIndex])
  ) {
    return previewCueIndex;
  }
  if (
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    isQueueItemBible(mediaQueue[currentQueueIndex])
  ) {
    return currentQueueIndex;
  }
  return -1;
}

function isBibleEditorTargetLiveItem() {
  const targetIndex = currentBibleEditorTargetIndex();
  return (
    targetIndex >= 0 &&
    targetIndex === currentQueueIndex &&
    currentQueueIndex >= 0 &&
    currentQueueIndex < mediaQueue.length &&
    isQueueItemBible(mediaQueue[currentQueueIndex])
  );
}

async function syncBibleDesignerStateToPreviewedQueueItem() {
  const targetIndex = currentBibleEditorTargetIndex();
  if (targetIndex < 0) return false;
  const targetItem = mediaQueue[targetIndex];
  const entry = await currentBibleQueueEntry();
  if (!entry) return false;
  if (
    mediaQueue.indexOf(targetItem) < 0 ||
    mediaQueue[currentBibleEditorTargetIndex()] !== targetItem
  ) return false;
  if (!(await bibleEntryMatchesQueueItem(entry.bible, targetItem))) return false;
  if (
    mediaQueue.indexOf(targetItem) < 0 ||
    mediaQueue[currentBibleEditorTargetIndex()] !== targetItem
  ) return false;
  // The live queue snapshot and persisted project must describe what actually
  // reached the audience. syncLiveBiblePresentation commits this item only
  // after the audience update succeeds.
  if (
    targetIndex === currentQueueIndex &&
    isQueuePlaying &&
    isActiveMediaWindow() &&
    activeMediaWindowContentType === "bible"
  ) {
    return false;
  }
  const transitionOverride = normalizeItemSlideTransitionOverride(entry.bible.transition);
  const { transition, ...bible } = entry.bible;
  Object.assign(targetItem, {
    path: entry.path,
    name: entry.name,
    type: "bible",
    bible: { ...bible },
  });
  if (transitionOverride) {
    targetItem.transition = transitionOverride;
  } else {
    delete targetItem.transition;
  }
  renderQueue();
  return true;
}

async function applyBibleBackgroundToAllProjectText() {
  await syncBibleStateFromControls();
  const style = getBibleDesignerStyle();
  const commitProjectStyle = isBibleEditorShowOnlyTextMode();
  if (commitProjectStyle) {
    projectScriptureOverrides.backgroundColor = style.backgroundColor;
    projectScriptureOverrides.backgroundPath = style.backgroundPath;
  }
  bibleDesignerState.backgroundColor = style.backgroundColor;
  bibleDesignerState.backgroundPath = style.backgroundPath;
  bibleStyleDirtyState.backgroundColor = false;
  bibleStyleDirtyState.backgroundPath = false;

  let changedCount = 0;
  mediaQueue.forEach((item) => {
    if (!isQueueItemBible(item)) return;
    const entry = resolveBibleQueueItemEntryShallow(item);
    item.bible = {
      ...(entry || item.bible || {}),
      backgroundColor: style.backgroundColor,
      backgroundPath: style.backgroundPath,
    };
    if (entry?.reference) {
      item.path = bibleQueuePath(entry.reference, entry.version);
      item.name = `${entry.reference} ${entry.version}`.trim();
      item.type = "bible";
    }
    changedCount += 1;
  });

  renderQueue();
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (commitProjectStyle || changedCount > 0) {
    void saveCurrentProjectInStorageMode({ quiet: true });
  }
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  showGnomeToast(
    changedCount > 0
      ? `Applied background to ${changedCount} Bible text item${changedCount === 1 ? "" : "s"}`
      : commitProjectStyle
        ? "Background will apply to new Bible text"
        : "No scheduled Bible text to update",
  );
}

async function applyBibleTextColorToAllProjectText() {
  await syncBibleStateFromControls();
  const style = getBibleDesignerStyle();
  const commitProjectStyle = isBibleEditorShowOnlyTextMode();
  if (commitProjectStyle) {
    projectScriptureOverrides.color = style.color;
  }
  bibleDesignerState.color = style.color;
  bibleStyleDirtyState.color = false;

  let changedCount = 0;
  mediaQueue.forEach((item) => {
    if (!isQueueItemBible(item)) return;
    const entry = resolveBibleQueueItemEntryShallow(item);
    item.bible = {
      ...(entry || item.bible || {}),
      color: style.color,
    };
    if (entry?.reference) {
      item.path = bibleQueuePath(entry.reference, entry.version);
      item.name = `${entry.reference} ${entry.version}`.trim();
      item.type = "bible";
    }
    changedCount += 1;
  });

  renderQueue();
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (commitProjectStyle || changedCount > 0) {
    void saveCurrentProjectInStorageMode({ quiet: true });
  }
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  showGnomeToast(
    changedCount > 0
      ? `Applied text color to ${changedCount} Bible text item${changedCount === 1 ? "" : "s"}`
      : commitProjectStyle
        ? "Text color will apply to new Bible text"
        : "No scheduled Bible text to update",
  );
}

async function applyBibleFontToAllProjectText() {
  await syncBibleStateFromControls();
  const style = getBibleDesignerStyle();
  const commitProjectStyle = isBibleEditorShowOnlyTextMode();
  if (commitProjectStyle) {
    projectScriptureOverrides.fontFamily = style.fontFamily;
  }
  bibleDesignerState.fontFamily = style.fontFamily;
  bibleDesignerState.fontFamilyOverride = true;
  bibleStyleDirtyState.fontFamily = false;

  let changedCount = 0;
  mediaQueue.forEach((item) => {
    if (!isQueueItemBible(item)) return;
    const entry = resolveBibleQueueItemEntryShallow(item);
    item.bible = {
      ...(entry || item.bible || {}),
      fontFamily: style.fontFamily,
      fontFamilyOverride: true,
    };
    if (entry?.reference) {
      item.path = bibleQueuePath(entry.reference, entry.version);
      item.name = `${entry.reference} ${entry.version}`.trim();
      item.type = "bible";
    }
    changedCount += 1;
  });

  renderQueue();
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (commitProjectStyle || changedCount > 0) {
    void saveCurrentProjectInStorageMode({ quiet: true });
  }
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  showGnomeToast(
    changedCount > 0
      ? `Applied font to ${changedCount} Bible text item${changedCount === 1 ? "" : "s"}`
      : commitProjectStyle
        ? "Font will apply to new Bible text"
        : "No scheduled Bible text to update",
  );
}

async function applyBibleFontSizeToAllProjectText() {
  await syncBibleStateFromControls();
  const style = getBibleDesignerStyle();
  const commitProjectStyle = isBibleEditorShowOnlyTextMode();
  if (commitProjectStyle) {
    projectScriptureOverrides.fontSize = style.fontSize;
  }
  bibleDesignerState.fontSize = style.fontSize;
  bibleStyleDirtyState.fontSize = false;

  let changedCount = 0;
  mediaQueue.forEach((item) => {
    if (!isQueueItemBible(item)) return;
    const entry = resolveBibleQueueItemEntryShallow(item);
    const nextBible = {
      ...(entry || item.bible || {}),
      fontSize: style.fontSize,
    };
    item.bible = nextBible;
    if (entry?.reference) {
      item.path = bibleQueuePath(entry.reference, entry.version);
      item.name = `${entry.reference} ${entry.version}`.trim();
      item.type = "bible";
    }
    changedCount += 1;
  });

  renderQueue();
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (commitProjectStyle || changedCount > 0) {
    void saveCurrentProjectInStorageMode({ quiet: true });
  }
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  showGnomeToast(
    changedCount > 0
      ? `Applied font size to ${changedCount} Bible text item${changedCount === 1 ? "" : "s"}`
      : commitProjectStyle
        ? "Font size will apply to new Bible text"
        : "No scheduled Bible text to update",
  );
}

function bibleCurrentStylePayload() {
  const style = getBibleDesignerStyle();
  return {
    fontFamily: style.fontFamily,
    fontFamilyOverride: style.fontFamilyOverride === true,
    fontSize: style.fontSize,
    autosizeMode: style.autosizeMode,
    minFontSize: style.minFontSize,
    autoSplit: style.autoSplit,
    color: style.color,
    backgroundColor: style.backgroundColor,
    backgroundPath: style.backgroundPath,
    lowerThirdColor: style.lowerThirdColor,
    lowerThirdChromaKeyColor: style.lowerThirdChromaKeyColor,
    lowerThirdFontFamily: style.lowerThirdFontFamily,
    lowerThirdFontFamilyOverride: style.lowerThirdFontFamilyOverride === true,
    lowerThirdFontSize: style.lowerThirdFontSize,
    lowerThirdBarBackgroundColor: style.lowerThirdBarBackgroundColor,
    lowerThirdBarBackgroundPath: style.lowerThirdBarBackgroundPath,
  };
}

function applyBibleStylePayloadToEntry(entry, style) {
  return {
    ...(entry || {}),
    ...style,
    autosizeGroupFontSize: undefined,
    autosizeGroupScope: "",
    lowerThirdSegmentIndex: 0,
    currentLowerThirdSlideId: null,
  };
}

function clearBibleStyleDirtyState() {
  bibleStyleDirtyState.fontFamily = false;
  bibleStyleDirtyState.fontSize = false;
  bibleStyleDirtyState.autosizeMode = false;
  bibleStyleDirtyState.minFontSize = false;
  bibleStyleDirtyState.autoSplit = false;
  bibleStyleDirtyState.color = false;
  bibleStyleDirtyState.backgroundColor = false;
  bibleStyleDirtyState.backgroundPath = false;
  bibleStyleDirtyState.lowerThirdColor = false;
  bibleStyleDirtyState.lowerThirdChromaKeyColor = false;
  bibleStyleDirtyState.lowerThirdFontFamily = false;
  bibleStyleDirtyState.lowerThirdFontSize = false;
  bibleStyleDirtyState.lowerThirdBarBackgroundColor = false;
  bibleStyleDirtyState.lowerThirdBarBackgroundPath = false;
}

async function applyBibleStyleToCurrentText() {
  await syncBibleStateFromControls();
  const style = bibleCurrentStylePayload();
  Object.assign(bibleDesignerState, applyBibleStylePayloadToEntry(bibleDesignerState, style));
  clearBibleStyleDirtyState();
  await commitBibleDesignerRenderState({ rebuildLowerThird: true });
  showGnomeToast("Applied style to current Bible text");
}

async function applyBibleStyleToScheduledText() {
  await syncBibleStateFromControls();
  const style = bibleCurrentStylePayload();
  const transitionOverride = normalizeItemSlideTransitionOverride(bibleDesignerState.transition);
  Object.assign(bibleDesignerState, applyBibleStylePayloadToEntry(bibleDesignerState, style));
  clearBibleStyleDirtyState();

  let changedCount = 0;
  mediaQueue.forEach((item) => {
    if (!isQueueItemBible(item)) return;
    const entry = resolveBibleQueueItemEntryShallow(item);
    item.bible = applyBibleStylePayloadToEntry(entry || item.bible || {}, style);
    if (entry?.reference) {
      item.path = bibleQueuePath(entry.reference, entry.version);
      item.name = `${entry.reference} ${entry.version}`.trim();
      item.type = "bible";
    }
    if (transitionOverride) {
      item.transition = transitionOverride;
    } else {
      delete item.transition;
    }
    changedCount += 1;
  });

  renderQueue();
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  if (changedCount > 0) {
    void saveCurrentProjectInStorageMode({ quiet: true });
  }
  syncActiveScheduledBiblePresentation();
  void syncShowNowBiblePresentation().catch(console.error);
  showGnomeToast(
    changedCount > 0
      ? `Applied style to ${changedCount} scheduled Bible text item${changedCount === 1 ? "" : "s"}`
      : "No scheduled Bible text to update",
  );
}

async function saveBibleTextLayoutDefaults() {
  await syncBibleStateFromControls();
  const style = bibleCurrentStylePayload();
  Object.assign(projectScriptureOverrides, {
    autosizeMode: style.autosizeMode,
    minFontSize: style.minFontSize,
    autoSplit: style.autoSplit,
  });
  bibleStyleDirtyState.autosizeMode = false;
  bibleStyleDirtyState.minFontSize = false;
  bibleStyleDirtyState.autoSplit = false;
  applyBiblePreview(bibleDesignerState, { show: false });
  void saveCurrentProjectInStorageMode({ quiet: true });
  showGnomeToast("Text layout defaults updated");
}

function bibleEntryWithShowNowStyle(entry) {
  const bible = {
    ...(entry?.bible || {}),
    ...mergedBibleShowNowStyle(),
  };
  return {
    ...entry,
    bible,
  };
}

function isBibleShowNowLiveMode() {
  return Boolean(
    bibleShowNowModeActive &&
      isActiveMediaWindow() &&
      activeMediaWindowContentType === "bible" &&
      !isQueuePlaying,
  );
}

async function syncShowNowBiblePresentation() {
  if (
    !isBibleShowNowLiveMode() &&
    !(bibleShowNowModeActive && (bibleLowerThirdOutputActive || hasLowerThirdOutputSelected()))
  ) {
    return false;
  }
  bibleLiveSyncPending++;
  try {
    const entry = await currentBibleTextOnlyEntry();
    if (
      !isBibleShowNowLiveMode() &&
      !(bibleShowNowModeActive && (bibleLowerThirdOutputActive || hasLowerThirdOutputSelected()))
    ) {
      return false;
    }
    if (!entry) return false;
    const transientEntry = bibleEntryWithShowNowStyle(entry);
    const audienceLive = isBibleShowNowLiveMode();
    const lowerThirdLive = hasLowerThirdOutputSelected();
    const presentationRevision = beginScriptureTake(transientEntry.bible, {
      audience: audienceLive,
      lowerThird: lowerThirdLive,
    });
    let audienceUpdated = false;
    let lowerThirdUpdated = false;
    if (isBibleShowNowLiveMode()) {
      audienceUpdated = await sendBibleTextToOutput(
        transientEntry.bible,
        presentationRevision,
      );
    }
    if (hasLowerThirdOutputSelected()) {
      lowerThirdUpdated = await ensureBibleLowerThirdOutput(
        transientEntry.bible,
        presentationRevision,
      );
    }
    confirmScriptureTake(presentationRevision, {
      audience: audienceUpdated === true,
      lowerThird: lowerThirdUpdated === true,
    });
    if (audienceUpdated || lowerThirdUpdated) {
      setSharedRendererState({ liveTextTitle: entry.name || entry.bible?.reference || "" });
      if (!audienceLive && lowerThirdLive && lowerThirdUpdated) {
        void syncStageContentFromQueueItem(transientEntry).catch(() => {});
      }
      updateDynUI();
    }
    return true;
  } finally {
    bibleLiveSyncPending = Math.max(0, bibleLiveSyncPending - 1);
    if (bibleLiveSyncPending === 0) syncBibleOperatorPreviewState();
  }
}

function syncActiveScheduledBiblePresentation() {
  if (
    !(
      (isActiveMediaWindow() && activeMediaWindowContentType === "bible") ||
      bibleLowerThirdOutputActive ||
      hasLowerThirdOutputSelected()
    ) ||
    !isQueuePlaying ||
    !isBibleEditorTargetLiveItem()
  ) {
    return false;
  }
  void syncLiveBiblePresentation().catch((err) =>
    console.error("Failed to update live Bible presentation:", err),
  );
  return true;
}

function showBibleTextNow() {
  return bibleShowNowCoalescer.run("bible:show-now", performShowBibleTextNow);
}

async function performShowBibleTextNow({ isCurrent = () => true, followLive = false } = {}) {
  const trackLiveSync = Boolean(followLive && typeof bibleLiveSyncPending === "number");
  if (trackLiveSync) bibleLiveSyncPending++;
  try {
    const entry = await currentBibleTextOnlyEntry();
    if (!isCurrent()) return false;
    if (!entry) {
      showGnomeToast("Choose Bible text to show");
      return false;
    }
    const transientEntry = bibleEntryWithShowNowStyle(entry);
    const sourceOwner = scripturePresentationSource(transientEntry.bible).id;
    let wantsAudience = followLive ? isBiblePresentationActive() : hasAudienceOutputSelected();
    const wantsLowerThird = followLive
      ? bibleLowerThirdOutputActive && activeLowerThirdContentType === "bible"
      : hasLowerThirdOutputSelected();
    if (!wantsAudience && !wantsLowerThird) {
      if (followLive) return false;
      wantsAudience = Boolean(await requestAudienceOutputDevice({ invoke }));
      if (!wantsAudience) return false;
    }
    if (!isCurrent() || scripturePresentationSource(bibleDesignerState).id !== sourceOwner) {
      return false;
    }
    if (followLive && !wantsAudience) {
      // A Scripture lower third can accompany unrelated audience content.
      // Updating that layer must preserve the audience queue and playback owner.
      return sendBibleLowerThirdTextToOutput(transientEntry.bible, undefined, null,
        () => isCurrent() && bibleLowerThirdOutputActive && activeLowerThirdContentType === "bible");
    }
    const previousQueueIndex = currentQueueIndex;
    let presentationRevision = null;
    let audienceStarted = false;
    let lowerThirdStarted = false;
    try {
      setSharedRendererState({ mediaPlaybackEndedPending: false });
      setSharedRendererState({ pendingQueueSwitchIndex: null });
      setSharedRendererState({ pendingQueueSwitchStartTime: 0 });
      setSharedRendererState({ userStopPresentationPending: false });
      setSharedRendererState({ currentQueueIndex: -1 });
      presentationRevision = beginScriptureTake(transientEntry.bible, {
        audience: wantsAudience,
        lowerThird: wantsLowerThird,
      });
      lowerThirdStarted = wantsLowerThird
        ? await ensureBibleLowerThirdOutput(transientEntry.bible, presentationRevision, isCurrent)
        : false;
      const shouldSlipstreamAudience = wantsAudience && isCurrent() && isActiveMediaWindow();
      if (shouldSlipstreamAudience) {
        const didSlipstream = await slipstreamBiblePresentation(
          transientEntry.bible,
          presentationRevision,
          {
            isCurrent: () => isCurrent() && (!followLive || isBiblePresentationActive()),
            fallbackTextItem: followLive ? null : transientEntry,
            onAudienceStarted: () => {
              audienceStarted = true;
            },
          },
        );
        if (didSlipstream) {
          audienceStarted = true;
          setSharedRendererState({ isPlaying: true });
          setSharedRendererState({ isQueuePlaying: false });
          setSharedRendererState({ bibleShowNowModeActive: true, liveTextTitle: entry.name || entry.bible?.reference || "" });
          clearSongShowNowPresentation();
          updateDynUI();
          renderQueue();
          syncStreamRendererPreviewCapture();
          rememberRecentScripture(entry.bible);
          confirmScriptureTake(presentationRevision, {
            audience: true,
            lowerThird: lowerThirdStarted,
          });
          return true;
        }
      }
      if (wantsAudience && !followLive && isCurrent() && !shouldSlipstreamAudience) {
        const createdAudience = await createMediaWindow({
          textItem: transientEntry,
          transientText: true,
          presentationRevision,
          onAudienceStarted: () => {
            audienceStarted = true;
          },
        });
        audienceStarted = audienceStarted || createdAudience === true;
      }
      if (
        !isCurrent() ||
        (presentationRevision !== null && !scripturePresentation.isCurrentRevision(presentationRevision))
      ) {
        return false;
      }
      if (!audienceStarted && !lowerThirdStarted) {
        confirmScriptureTake(presentationRevision, {
          audience: false,
          lowerThird: false,
        });
        setSharedRendererState({ currentQueueIndex: previousQueueIndex });
        renderQueue();
        showGnomeToast("No Bible output started");
        return false;
      }
      if (!audienceStarted && lowerThirdStarted) {
        void syncStageContentFromQueueItem(transientEntry).catch(() => {});
      }
      setSharedRendererState({ activeMediaWindowContentType: audienceStarted ? "bible" : null });
      setSharedRendererState({ isPlaying: true });
      setSharedRendererState({ isQueuePlaying: false });
      setSharedRendererState({ bibleShowNowModeActive: true, liveTextTitle: entry.name || entry.bible?.reference || "" });
      clearSongShowNowPresentation();
      setSharedRendererState({ isActiveMediaWindowCache: audienceStarted });
      updateDynUI();
      renderQueue();
      rememberRecentScripture(entry.bible);
      confirmScriptureTake(presentationRevision, {
        audience: audienceStarted,
        lowerThird: lowerThirdStarted,
      });
      return true;
    } catch (err) {
      console.error("Failed to show Bible text:", err);
      showGnomeToast("Failed to show Bible text");
      return false;
    } finally {
      const ownsPresentationTake =
        presentationRevision !== null &&
        scripturePresentation.state.status === "taking" &&
        scripturePresentation.state.takeRevision === presentationRevision;
      if (ownsPresentationTake) {
        confirmScriptureTake(presentationRevision, {
          audience: audienceStarted === true,
          lowerThird: lowerThirdStarted === true,
        });
      }
      if (
        !audienceStarted &&
        !lowerThirdStarted &&
        (ownsPresentationTake || presentationRevision === null) &&
        currentQueueIndex === -1
      ) {
        setSharedRendererState({ currentQueueIndex: previousQueueIndex });
        renderQueue();
      }
    }
  } finally {
    if (trackLiveSync) {
      bibleLiveSyncPending = Math.max(0, bibleLiveSyncPending - 1);
      if (bibleLiveSyncPending === 0 && typeof syncBibleOperatorPreviewState === "function") {
        syncBibleOperatorPreviewState();
      }
    }
  }
}

async function slipstreamBiblePresentation(
  entry,
  expectedRevision = null,
  options = {},
) {
  const resolvedEntry = await bibleEntryWithLookupText(entry, { requireLookup: true });
  if (!resolvedEntry) return false;
  if (options.isCurrent?.() === false) return false;
  if (expectedRevision !== null && !scripturePresentation.isCurrentRevision(expectedRevision)) {
    return false;
  }
  const audienceMessage = buildBibleTextMessage(resolvedEntry, {
    look: SCRIPTURE_LOOK_FULLSCREEN,
  });
  audienceMessage.transition = slideTransitionPayloadForQueueItem({
    type: "bible", transition: resolvedEntry.transition,
  });
  const textPayload = audienceTextMessageForSend("bible", audienceMessage);
  const activation = await activateAudienceSlipstream(
    (activationPayload) => invoke("slipstream-media-window", activationPayload),
    {
      isText: true,
      mediaFile: bibleQueuePath(resolvedEntry.reference, resolvedEntry.version),
      textPayload,
    },
  );
  if (!activation.ok) {
    if (activation.reason !== "rejected" || !options.fallbackTextItem || options.isCurrent?.() === false) return false;
    // Only the request that still owned the failed renderer may replace it.
    // Superseded Scripture takes must not reclaim the window from newer output.
    return createMediaWindow({
      textItem: options.fallbackTextItem,
      transientText: true,
      presentationRevision: expectedRevision,
      onAudienceStarted: options.onAudienceStarted,
    });
  }
  if (
    !audiencePlaybackCoordinator.matchesActivePlayback({
      playbackId: activation.playbackId,
    })
  ) {
    return false;
  }
  options.onAudienceStarted?.({ playbackId: activation.playbackId });
  setSharedRendererState({ activeMediaWindowContentType: "bible" });
  sendAudienceTextMessage("bible", audienceMessage, {
    expectedPlaybackId: activation.playbackId,
    stageItem: null,
  });
  return true;
}

async function syncLiveBiblePresentation() {
  const audienceLive = isActiveMediaWindow() && activeMediaWindowContentType === "bible";
  if (!audienceLive && !bibleLowerThirdOutputActive && !hasLowerThirdOutputSelected()) {
    return false;
  }
  bibleLiveSyncPending++;
  try {
    const expectedRevision = ["live", "taking"].includes(scripturePresentation.state.status)
      ? scripturePresentation.state.revision
      : null;
    const targetIsLiveItem = isBibleEditorTargetLiveItem();
    const liveItemOwner =
      targetIsLiveItem &&
      isQueuePlaying &&
      currentQueueIndex >= 0 &&
      currentQueueIndex < mediaQueue.length &&
      isQueueItemBible(mediaQueue[currentQueueIndex])
        ? mediaQueue[currentQueueIndex]
        : null;
    const entry = targetIsLiveItem ? await currentBibleQueueEntry() : await currentBibleTextOnlyEntry();
    if (!entry) return false;
    if (
      expectedRevision !== null &&
      !scripturePresentation.isCurrentRevision(expectedRevision)
    ) {
      return false;
    }
    if (
      targetIsLiveItem &&
      liveItemOwner
    ) {
      const liveItem = liveItemOwner;
      if (!(await bibleEntryMatchesQueueItem(entry.bible, liveItem))) {
        return false;
      }
      const liveIndex = mediaQueue.indexOf(liveItem);
      if (
        liveIndex < 0 ||
        currentQueueIndex !== liveIndex ||
        mediaQueue[liveIndex] !== liveItem ||
        !isQueuePlaying ||
        !isBibleEditorTargetLiveItem() ||
        (expectedRevision !== null &&
          !scripturePresentation.isCurrentRevision(expectedRevision))
      ) {
        return false;
      }
    }
    if (audienceLive) {
      const audienceUpdated = await sendBibleTextToOutput(entry.bible, expectedRevision);
      if (!audienceUpdated) return false;
    }
    if (targetIsLiveItem && liveItemOwner) {
      const liveItem = liveItemOwner;
      const liveIndex = mediaQueue.indexOf(liveItem);
      if (
        liveIndex < 0 ||
        currentQueueIndex !== liveIndex ||
        mediaQueue[liveIndex] !== liveItem ||
        !isQueuePlaying ||
        !isBibleEditorTargetLiveItem() ||
        (expectedRevision !== null &&
          !scripturePresentation.isCurrentRevision(expectedRevision))
      ) {
        return false;
      }
      const transitionOverride = normalizeItemSlideTransitionOverride(entry.bible.transition);
      const { transition, ...bible } = entry.bible;
      Object.assign(liveItem, {
        path: entry.path,
        name: entry.name,
        type: "bible",
        bible: { ...bible },
      });
      if (transitionOverride) {
        liveItem.transition = transitionOverride;
      } else {
        delete liveItem.transition;
      }
      renderQueue();
      saveMediaFile();
    }
    if (hasLowerThirdOutputSelected()) {
      await ensureBibleLowerThirdOutput(entry.bible, expectedRevision);
    }
    return true;
  } finally {
    bibleLiveSyncPending = Math.max(0, bibleLiveSyncPending - 1);
    if (bibleLiveSyncPending === 0) syncBibleOperatorPreviewState();
  }
}

async function insertBibleInSchedule() {
  return bibleScheduleInsertionCoalescer.run("bible:add", async () => {
    const entry = await currentBibleQueueEntry();
    if (!entry) return false;
    const entries = await queueEntriesForBibleScheduleEntry(entry.bible);
    invalidateQueueUndoToastAfterMutation();
    insertQueueEntriesAfterSelection(entries);
    renderQueue();
    saveMediaFile();
    rememberRecentScripture(entry.bible);
    showGnomeToast(
      entries.length > 1
        ? `Scheduled ${entries.length} Bible slides`
        : `Scheduled ${entries[0]?.name || entry.name}`,
    );
    return true;
  });
}

async function addSelectedBibleVersesToSchedule() {
  return bibleScheduleInsertionCoalescer.run("bible:add-selected", async () => {
    const entry = await currentBibleQueueEntry();
    if (!entry) {
      showGnomeToast("Choose Bible text to schedule");
      return false;
    }
    const entries = await queueEntriesForBibleScheduleEntry(entry.bible);
    invalidateQueueUndoToastAfterMutation();
    insertQueueEntriesAfterSelection(entries);
    renderQueue();
    saveMediaFile();
    rememberRecentScripture(entry.bible);
    showGnomeToast(
      entries.length > 1
        ? `Scheduled ${entries.length} Bible slides`
        : `Scheduled ${entries[0]?.name || entry.name}`,
    );
    return true;
  });
}

async function addEachSelectedBibleVerseToSchedule() {
  return bibleScheduleInsertionCoalescer.run("bible:add-each", async () => {
    const selectedVerses = selectedBibleVerseNumbers();
    const versesToSchedule =
      selectedVerses.length > 0
        ? selectedVerses
        : Number.isFinite(bibleDesignerState.verse) && bibleDesignerState.verse > 0
          ? [bibleDesignerState.verse]
          : [];
    if (!versesToSchedule.length) {
      showGnomeToast("Choose Bible verses to schedule");
      return false;
    }

    const entries = (await Promise.all(
      versesToSchedule.map((verseNumber) => bibleEntryForSingleVerse(verseNumber)),
    ))
      .filter(Boolean);
    const queueEntries = normalizeBibleScheduleEntryGroup(entries).map(queueEntryFromBibleEntry);
    if (!queueEntries.length) {
      showGnomeToast("No Bible verses found");
      return false;
    }

    invalidateQueueUndoToastAfterMutation();
    insertQueueEntriesAfterSelection(queueEntries);
    renderQueue();
    saveMediaFile();
    rememberRecentScripture({
      reference: referenceForBibleVerseNumbers(
        bibleDesignerState.book,
        bibleDesignerState.chapter,
        versesToSchedule,
      ),
      version: bibleDesignerState.version,
    });
    showGnomeToast(
      `Scheduled ${queueEntries.length} Bible verse${queueEntries.length === 1 ? "" : "s"}`,
    );
    return true;
  });
}

function hideBibleTextContextMenu() {
  document.getElementById("bibleTextContextMenu")?.setAttribute("hidden", "");
}

function ensureBibleTextContextMenu() {
  let menu = document.getElementById("bibleTextContextMenu");
  if (menu) return menu;

  menu = document.createElement("div");
  menu.id = "bibleTextContextMenu";
  menu.className = "bible-text-context-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `
    <button type="button" role="menuitem" data-bible-text-action="browse">Browse Chapter</button>
    <button type="button" role="menuitem" data-bible-change-version aria-haspopup="dialog">Change Version…</button>
    <button type="button" role="menuitem" data-bible-text-action="show">Take Live</button>
    <button type="button" role="menuitem" data-bible-text-action="add">Add to Schedule</button>
    <button type="button" role="menuitem" data-bible-text-action="add-selected">Add Selected Verses to Schedule</button>
    <button type="button" role="menuitem" data-bible-text-action="add-each">Add Each Verse Separately</button>
  `;

  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = event.target.closest("[data-bible-text-action]");
    if (!button) return;
    const action = button.getAttribute("data-bible-text-action");
    hideBibleTextContextMenu();
    if (action === "browse") {
      void browseCurrentBibleChapter().catch(console.error);
    } else if (action === "show") {
      void showBibleTextNow().catch(console.error);
    } else if (action === "add") {
      void insertBibleInSchedule().catch(console.error);
    } else if (action === "add-selected") {
      void addSelectedBibleVersesToSchedule().catch(console.error);
    } else if (action === "add-each") {
      void addEachSelectedBibleVerseToSchedule().catch(console.error);
    }
  });

  document.body.appendChild(menu);
  if (document.body.dataset.bibleTextContextMenuBound !== "1") {
    document.body.dataset.bibleTextContextMenuBound = "1";
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target.closest?.("#bibleTextContextMenu")) {
          return;
        }
        hideBibleTextContextMenu();
      },
      true,
    );
    window.addEventListener("resize", hideBibleTextContextMenu);
    window.addEventListener("scroll", hideBibleTextContextMenu, true);
  }
  return menu;
}

function showBibleTextContextMenu(event, entry = bibleDesignerState) {
  event.preventDefault();
  event.stopPropagation();
  openBibleContextMenu(ensureBibleTextContextMenu(), event, entry, hideBibleTextContextMenu);
}

function bibleVersionChangePassage(entry) {
  // The queue path can identify just one verse of a larger saved selection.
  const reference = normalizeScriptureReference(entry?.reference).replace(/[–—]/g, "-");
  const { book, chapter, verseSelector } = parseScriptureReference(reference);
  if (!entry?.version || !book || !chapter) return null;
  if (verseSelector && (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(verseSelector) ||
      verseSelector.split(/[,-]/).some(n => Number(n) < 1 || Number(n) > 500))) return null;
  const selectedVerses = verseSelector
    ? verseNumbersFromSelector(verseSelector, 500)
    : bibleSelectedVersesForEntry(entry);
  if (reference.includes(":") && !selectedVerses.length) return null;
  const exact = referenceForBibleVerseNumbers(book, chapter, selectedVerses);
  return {
    version: entry.version, book, chapter, reference: exact, selectedVerses,
    verseSelector: verseSelectorFromReference(exact),
  };
}

function scheduledVersionChangeBlocked(item) {
  const index = mediaQueue.indexOf(item);
  return index < 0 || index === pendingQueueSwitchIndex ||
    audiencePlaybackCoordinator.isTransitioningItem(item);
}

async function resolveLiveScheduledBibleEntry(item, candidateBible) {
  const resolvedEntry = await bibleEntryWithLookupText(
    {
      ...hydrateBibleEntryStyle(candidateBible),
      transition: item.transition || DEFAULT_ITEM_SLIDE_TRANSITION,
    },
    { requireLookup: true },
  );
  if (!resolvedEntry) return null;
  const audienceSlides = lastAudienceBibleTextMessage?.resolvedPresentation?.slides;
  if (Array.isArray(audienceSlides) && audienceSlides.length > 1) {
    const cursor = scriptureCursorFromPresentation(lastAudienceBibleTextMessage.resolvedPresentation);
    const nextMessage = buildBibleTextMessage(resolvedEntry, { look: SCRIPTURE_LOOK_FULLSCREEN });
    const matched = resolveScriptureSlideForCursor(nextMessage.resolvedPresentation?.slides || [], cursor);
    if (matched?.slideId) {
      resolvedEntry.currentSlideId = matched.slideId;
      candidateBible.currentSlideId = matched.slideId;
    }
  }
  const lowerThirdSlides = lastLowerThirdBibleTextMessage?.resolvedPresentation?.slides;
  if (Array.isArray(lowerThirdSlides) && lowerThirdSlides.length > 1) {
    const ltCursor = scriptureCursorFromPresentation(lastLowerThirdBibleTextMessage.resolvedPresentation);
    const nextLtMessage = buildBibleTextMessage(resolvedEntry, { look: SCRIPTURE_LOOK_LOWER_THIRD });
    const ltSlideList = nextLtMessage.resolvedPresentation?.slides || [];
    const matchedLt = resolveScriptureSlideForCursor(ltSlideList, ltCursor);
    if (matchedLt?.slideId) {
      const ltIndex = ltSlideList.indexOf(matchedLt);
      resolvedEntry.currentLowerThirdSlideId = matchedLt.slideId;
      candidateBible.currentLowerThirdSlideId = matchedLt.slideId;
      if (ltIndex >= 0) {
        resolvedEntry.lowerThirdSegmentIndex = ltIndex;
        candidateBible.lowerThirdSegmentIndex = ltIndex;
      }
    }
  }
  return resolvedEntry;
}

async function pushLiveScheduledBibleVersion(item, resolvedEntry) {
  if (mediaQueue.indexOf(item) !== currentQueueIndex || !isScheduledBiblePresentationActive()) {
    return;
  }
  const expectedRevision = ["live", "taking"].includes(scripturePresentation.state.status)
    ? scripturePresentation.state.revision
    : null;
  const audienceLive = isActiveMediaWindow() && activeMediaWindowContentType === "bible";
  const lowerThirdLive = isBibleLowerThirdFeatureEnabled() && bibleLowerThirdOutputActive;
  if (audienceLive) {
    await sendBibleTextToOutput(resolvedEntry, expectedRevision);
  }
  if (lowerThirdLive) {
    await sendBibleLowerThirdTextToOutput(resolvedEntry, undefined, expectedRevision);
  }
  if (!audienceLive && lowerThirdLive) {
    void syncStageContentFromQueueItem(item).catch(() => {});
  }
  updateDynUI();
}

async function changeScheduledBibleVersion(item, path, chosen) {
  // A row can move, be replaced or start transitioning while the chooser is open.
  const index = mediaQueue.indexOf(item);
  if (item.path !== path || scheduledVersionChangeBlocked(item)) {
    showGnomeToast("This reading is no longer available to edit");
    return;
  }
  const isLive =
    index === currentQueueIndex &&
    typeof isScheduledBiblePresentationActive === "function" &&
    isScheduledBiblePresentationActive();
  const bible = {
    ...item.bible, ...chosen, currentSlideId: null,
    currentLowerThirdSlideId: null, lowerThirdSegmentIndex: 0,
  };
  delete bible.text;
  delete bible.verseRows;
  delete bible.attribution;
  delete bible.autosizeGroupFontSize;
  delete bible.autosizeGroupScope;
  let resolvedEntry = null;
  if (isLive) {
    resolvedEntry = await resolveLiveScheduledBibleEntry(item, bible);
    if (mediaQueue.indexOf(item) < 0 || item.path !== path || scheduledVersionChangeBlocked(item)) {
      showGnomeToast("This reading is no longer available to edit");
      return;
    }
    if (!resolvedEntry) {
      showGnomeToast("Could not load that version");
      return;
    }
  }
  invalidateQueueUndoToastAfterMutation();
  Object.assign(item, {
    bible, path: bibleQueuePath(chosen.reference, chosen.version),
    name: projectBibleQueueName(chosen), currentSlideId: null, missing: false,
  });
  delete item.unavailableTranslation;
  renderQueue();
  scheduleAutosaveProjectState();
  const trackLiveSync = Boolean(resolvedEntry && typeof bibleLiveSyncPending === "number");
  if (trackLiveSync) bibleLiveSyncPending++;
  try {
    if (resolvedEntry) {
      await pushLiveScheduledBibleVersion(item, resolvedEntry);
    }
    const latestIndex = mediaQueue.indexOf(item);
    if (latestIndex === previewCueIndex) {
      await loadQueueItemIntoPreviewCue(latestIndex);
    } else {
      const matchesLiveEditor =
        isLive &&
        previewCueIndex < 0 &&
        isBibleWorkspaceVisible() &&
        (mediaFile === path ||
          (typeof isBibleEditorTargetLiveItem === "function" && isBibleEditorTargetLiveItem()));
      if (matchesLiveEditor) {
        await loadQueueItemIntoControlWindow(item, { previewLoadToken: nextPreviewLoadToken() });
      } else if (latestIndex === currentQueueIndex && previewCueIndex < 0 && mediaFile === path) {
        if (isBibleWorkspaceVisible()) {
          await loadQueueItemIntoControlWindow(item, { previewLoadToken: nextPreviewLoadToken() });
        } else {
          setSharedRendererState({ mediaFile: item.path });
          mediaPlayerInputState.filePaths = [item.path];
          updateQueueFileLabel(item.name);
        }
      } else if (previewCueIndex < 0 && currentQueueIndex < 0 && mediaFile === path) {
        setSharedRendererState({ mediaFile: item.path });
        mediaPlayerInputState.filePaths = [item.path];
        updateQueueFileLabel(item.name);
      }
      void refreshStageNotesForLiveItem().catch(() => {});
    }
  } finally {
    if (trackLiveSync) {
      bibleLiveSyncPending = Math.max(0, bibleLiveSyncPending - 1);
      if (bibleLiveSyncPending === 0 && typeof syncBibleOperatorPreviewState === "function") {
        syncBibleOperatorPreviewState();
      }
    }
  }
}

async function changeScheduledBibleVersions(targets, chosenEntries) {
  const prepared = [];
  let skipped = 0;
  for (let i = 0; i < targets.length; i++) {
    const { item, path } = targets[i];
    const chosen = chosenEntries[i];
    const index = mediaQueue.indexOf(item);
    if (!chosen || index < 0 || item.path !== path || scheduledVersionChangeBlocked(item)) {
      skipped++;
      continue;
    }
    const isLive =
      index === currentQueueIndex &&
      typeof isScheduledBiblePresentationActive === "function" &&
      isScheduledBiblePresentationActive();
    const bible = {
      ...item.bible, ...chosen, currentSlideId: null,
      currentLowerThirdSlideId: null, lowerThirdSegmentIndex: 0,
    };
    delete bible.text;
    delete bible.verseRows;
    delete bible.attribution;
    delete bible.autosizeGroupFontSize;
    delete bible.autosizeGroupScope;
    let resolvedEntry = null;
    if (isLive) {
      resolvedEntry = await resolveLiveScheduledBibleEntry(item, bible);
      if (mediaQueue.indexOf(item) < 0 || item.path !== path || scheduledVersionChangeBlocked(item)) {
        skipped++;
        continue;
      }
      if (!resolvedEntry) {
        skipped++;
        continue;
      }
    }
    prepared.push({ item, oldPath: path, chosen, bible, resolvedEntry, wasLive: isLive });
  }
  const updated = [];
  for (const entry of prepared) {
    const { item, oldPath, chosen, bible, resolvedEntry, wasLive } = entry;
    if (mediaQueue.indexOf(item) < 0 || item.path !== oldPath || scheduledVersionChangeBlocked(item)) {
      skipped++;
      continue;
    }
    Object.assign(item, {
      bible, path: bibleQueuePath(chosen.reference, chosen.version),
      name: projectBibleQueueName(chosen), currentSlideId: null, missing: false,
    });
    delete item.unavailableTranslation;
    updated.push({ item, oldPath, resolvedEntry, wasLive });
  }
  if (!updated.length) {
    showGnomeToast("These readings are no longer available to edit");
    return;
  }
  invalidateQueueUndoToastAfterMutation();
  renderQueue();
  scheduleAutosaveProjectState();
  const trackLiveSync = Boolean(
    updated.some((entry) => entry.resolvedEntry) && typeof bibleLiveSyncPending === "number",
  );
  if (trackLiveSync) bibleLiveSyncPending++;
  let refreshedPreviewCue = false;
  try {
    for (const { item, resolvedEntry } of updated) {
      if (resolvedEntry) {
        await pushLiveScheduledBibleVersion(item, resolvedEntry);
      }
    }
    for (const { item, oldPath, wasLive } of updated) {
      const index = mediaQueue.indexOf(item);
      if (index < 0) continue;
      if (index === previewCueIndex) {
        refreshedPreviewCue = true;
        await loadQueueItemIntoPreviewCue(index);
      } else {
        const matchesLiveEditor =
          wasLive &&
          previewCueIndex < 0 &&
          isBibleWorkspaceVisible() &&
          (mediaFile === oldPath ||
            (typeof isBibleEditorTargetLiveItem === "function" && isBibleEditorTargetLiveItem()));
        if (matchesLiveEditor) {
          await loadQueueItemIntoControlWindow(item, { previewLoadToken: nextPreviewLoadToken() });
        } else if (index === currentQueueIndex && previewCueIndex < 0 && mediaFile === oldPath) {
          if (isBibleWorkspaceVisible()) {
            await loadQueueItemIntoControlWindow(item, { previewLoadToken: nextPreviewLoadToken() });
          } else {
            setSharedRendererState({ mediaFile: item.path });
            mediaPlayerInputState.filePaths = [item.path];
            updateQueueFileLabel(item.name);
          }
        } else if (previewCueIndex < 0 && currentQueueIndex < 0 && mediaFile === oldPath) {
          setSharedRendererState({ mediaFile: item.path });
          mediaPlayerInputState.filePaths = [item.path];
          updateQueueFileLabel(item.name);
        }
      }
    }
  } finally {
    if (trackLiveSync) {
      bibleLiveSyncPending = Math.max(0, bibleLiveSyncPending - 1);
      if (bibleLiveSyncPending === 0 && typeof syncBibleOperatorPreviewState === "function") {
        syncBibleOperatorPreviewState();
      }
    }
  }
  if (!refreshedPreviewCue || updated.length > 1) {
    void refreshStageNotesForLiveItem().catch(() => {});
  }
  if (skipped > 0) {
    showGnomeToast(`Changed ${updated.length} reading${updated.length === 1 ? "" : "s"}; ${skipped} could not be edited`);
  }
}

async function changeBiblePassageVersion(passage, { item, path, targets, recent } = {}) {
  const generation = biblePurgeGeneration;
  const request = bibleReferenceRequestId;
  const token = previewLoadToken;
  if (bibleVersionMetadataByKey.size === 0 && !bibleVersionMetadataLoadPromise) {
    void loadBibleVersionMetadataFromSidecar().catch(() => {});
  }
  const versions = [...bibleVersionMetadataByKey.values()];
  const isMulti = Array.isArray(targets) && targets.length > 1;
  const chosen = await chooseBiblePassageVersion(
    bibleAPI,
    versions,
    passage,
    isMulti
      ? { pendingCatalog: bibleVersionMetadataLoadPromise, label: `${targets.length} readings` }
      : { pendingCatalog: bibleVersionMetadataLoadPromise },
  );
  if (!chosen || generation !== biblePurgeGeneration || !bibleUiEnabled) return;
  if (isMulti) {
    const chosenVersion = chosen[0]?.version;
    if (!chosenVersion || !bibleVersionMetadataByKey.has(chosenVersion)) return;
    return changeScheduledBibleVersions(targets, chosen);
  }
  if (chosen.version === passage.version || !bibleVersionMetadataByKey.has(chosen.version)) return;
  if (item) return changeScheduledBibleVersion(item, path, chosen);
  if (
    isScheduledBiblePresentationActive() &&
    isBibleEditorTargetLiveItem() &&
    bibleEntryMatchesQueueItemShallow(passage, mediaQueue[currentQueueIndex])
  ) {
    const liveItem = mediaQueue[currentQueueIndex];
    return changeScheduledBibleVersion(liveItem, liveItem.path, chosen);
  }

  // Verify the actual rows before changing the controls or remembered version.
  // In particular, never use the toolbar's first-available-verse fallback here.
  const current = () => request === bibleReferenceRequestId && isCurrentPreviewLoad(token) &&
    generation === biblePurgeGeneration && bibleVersionMetadataByKey.has(chosen.version);
  if (!current()) return;
  const chapter = await bibleAPI.getText(chosen.version, chosen.book, String(chosen.chapter));
  if (!current()) return;
  const preview = chapter && previewFromBibleChapter(chapter, chosen);
  if (!preview) {
    showGnomeToast("This passage is no longer available in that version");
    return;
  }
  const nextRequestId = ++bibleReferenceRequestId;
  cancelBibleVerseNavigation();
  setBibleDesignerVersion(chosen.version);
  applyBibleVersionReference(chosen.version, chosen);
  Object.assign(bibleDesignerState, preview, getBibleDesignerStyle());
  if (chosen.verse) setBibleVerseSelectionFromEntry(preview);
  syncBibleSelectorsFromState();
  if (recent) {
    setBibleNavigatorMode("browse", { runSearch: false });
    rememberRecentScripture(chosen);
  }
  await renderBibleVerseList(chapter);
  if (nextRequestId !== bibleReferenceRequestId || generation !== biblePurgeGeneration) return;
  scrollBibleViewerToCurrentVerse();
  applyBiblePreview(bibleDesignerState, {
    show: false,
    preserveLive: typeof biblePreviewMirrorsLiveOutput === "function" && biblePreviewMirrorsLiveOutput(),
  });
  syncBibleSearchResultActiveState();
  if (bibleSearchState.active && bibleSearchState.scope === "current") scheduleBibleSearch(0);
  void syncShowNowBiblePresentation().catch(console.error);
}

function openBibleContextMenu(menu, event, entry, hide, options = {}) {
  const target = event.target.closest("button, [data-queue-index], [tabindex]") || document.activeElement;
  const dismiss = () => {
    hide();
    if (target?.isConnected) target.focus({ preventScroll: true });
  };
  const change = menu.querySelector("[data-bible-change-version]");
  const isMulti = Array.isArray(options.targets) && options.targets.length > 1;
  const passages = isMulti ? options.targets.map(t => t.passage) : null;
  const passage = isMulti ? null : bibleVersionChangePassage(entry);
  const blocked = isMulti
    ? options.targets.some(t => scheduledVersionChangeBlocked(t.item))
    : options.item && scheduledVersionChangeBlocked(options.item);
  change.disabled = isMulti
    ? (!passages.every(Boolean) || !bibleUiEnabled || Boolean(blocked))
    : (!passage || !bibleUiEnabled || Boolean(blocked));
  change.title = blocked
    ? "Wait for the live transition to finish before changing the version"
    : "";
  change.onclick = () => {
    dismiss();
    void changeBiblePassageVersion(isMulti ? passages : passage, options).catch(error => {
      console.error("Could not change Bible version:", error);
      showGnomeToast("Could not change Bible version");
    });
  };
  const buttons = () => [...menu.querySelectorAll("button:not([hidden]):enabled")];
  menu.onkeydown = event => {
    const items = buttons();
    const index = items.indexOf(event.target);
    if (event.key === "Tab") {
      dismiss();
      return;
    }
    if (event.key === "Escape") dismiss();
    else if (event.key === "ArrowDown") items[(index + 1) % items.length]?.focus();
    else if (event.key === "ArrowUp") items[(index + items.length - 1) % items.length]?.focus();
    else if (event.key === "Home") items[0]?.focus();
    else if (event.key === "End") items.at(-1)?.focus();
    else if (event.key.toLowerCase() === "v" && !event.ctrlKey && !event.metaKey) change.click();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const menuRect = menu.getBoundingClientRect();
  const targetRect = event.clientX === 0 && event.clientY === 0 && target?.getBoundingClientRect
    ? target.getBoundingClientRect()
    : null;
  const requestedLeft = targetRect
    ? targetRect.left + Math.min(24, targetRect.width / 2)
    : event.clientX;
  const requestedTop = targetRect ? targetRect.bottom : event.clientY;
  const left = Math.max(
    8,
    Math.min(requestedLeft, window.innerWidth - menuRect.width - 8),
  );
  const top = Math.max(
    8,
    Math.min(requestedTop, window.innerHeight - menuRect.height - 8),
  );
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  buttons()[0]?.focus({ preventScroll: true });
}

function normalizeBibleVersionMetadata(version) {
  if (typeof version === "string") {
    return {
      abbreviation: version,
      version,
      attribution: {
        abbreviation: version,
        version,
        shortText: version,
        text: version,
        publicDomain: false,
      },
    };
  }
  const abbreviation = bibleVersionValue(version);
  const fullName = String(version?.version || version?.name || abbreviation);
  const attribution = version?.attribution && typeof version.attribution === "object"
    ? version.attribution
    : {};
  return {
    ...version,
    abbreviation,
    version: fullName,
    attribution: {
      abbreviation,
      version: fullName,
      shortText: String(attribution.shortText || abbreviation),
      text: String(attribution.text || fullName || abbreviation),
      publicDomain: Boolean(attribution.publicDomain),
      ...attribution,
    },
  };
}

function setBibleVersionMetadata(versions) {
  bibleVersionMetadataByKey.clear();
  normalizedBibleVersions(versions).forEach((version) => {
    const metadata = normalizeBibleVersionMetadata(version);
    bibleVersionMetadataByKey.set(metadata.abbreviation, metadata);
  });
  document.getElementById("biblePassageVersionDialog")?.updateVersions?.([
    ...bibleVersionMetadataByKey.values(),
  ]);
}

let bibleProvidersChangedUnsubscribe = null;
let renderedBibleBrowseView = null;
let renderedBibleSearchViews = [];
let renderedBiblePreviewView = null;

function reportVisibleBibleWorkspaceUsage() {
  if (document.hidden || !isBibleWorkspaceVisible()) return;
  if (renderedBiblePreviewView && document.getElementById("biblePreviewPanel")?.hidden === false) {
    reportWebBibleUsage({ ...renderedBiblePreviewView, displayKind: "preview" });
  }
  if (bibleSearchState.active) {
    const resultsEl = document.getElementById("bibleSearchResults");
    if (resultsEl?.hidden === false) {
      for (const view of renderedBibleSearchViews) {
        reportWebBibleUsage({ ...view, displayKind: "search" });
      }
    }
  } else {
    const verseList = document.getElementById("bibleVerseList");
    if (renderedBibleBrowseView && verseList?.hidden === false) {
      reportWebBibleUsage({ ...renderedBibleBrowseView, displayKind: "browse" });
    }
  }
}

// A normal "clear text" retains the slide for Restore. A removal must also
// discard the original messages, resolved slides, hidden DOM and queue copies.
export async function purgeApiBibleWorkspace({ audience, lowerThird, stage }) {
  const affected = version => String(version || "").startsWith("apibible.");
  const editor = affected(bibleDesignerState.version);
  const preview = affected(renderedBiblePreviewView?.version) ||
    affected(bibleLowerThirdPreviewSourceKey.split("\u0000", 1)[0]);
  const source = scripturePresentation.state.source;
  const taking = source?.id?.startsWith("show-now:apibible.") ||
    affected(mediaQueue[source?.scheduleIndex]?.bible?.version);
  biblePurgeGeneration++;
  document.getElementById("biblePassageVersionDialog")?.close();
  bibleReferenceRequestId++;
  hideBibleReferenceSuggestions();
  bibleAudienceOutputUpdateToken++;
  renderedBibleBrowseView = null;
  renderedBibleSearchViews = [];
  renderedBiblePreviewView = null;
  clearReportedWebBibleViews();
  for (const map of [bibleBookLookupByVersion, bibleBookLookupRequestByVersion, bibleVersionMetadataByKey]) {
    for (const key of map.keys()) if (affected(key)) map.delete(key);
  }
  if (audience || lowerThird || taking) {
    scripturePresentation.dispatch({ type: "STOPPED" });
    audiencePlaybackCoordinator.cancel();
  }
  if (audience || lowerThird || taking || editor || preview) nextLowerThirdOutputUpdateToken();
  if (audience) {
    audiencePlaybackCoordinator.deactivatePlayback();
    stopStreamRendererPreviewCapture({ force: true });
    setSharedRendererState({
      activeMediaWindowContentType: null, isActiveMediaWindowCache: false,
      isQueuePlaying: false, isPlaying: false, bibleShowNowModeActive: false,
      pendingQueueSwitchIndex: null, liveTextClearActive: false,
    });
  }
  if (lowerThird) {
    stopLowerThirdRendererPreviewCapture();
    setSharedRendererState({ activeLowerThirdContentType: null, bibleLowerThirdOutputActive: false });
  }
  if (audience || affected(lastAudienceBibleTextMessage?.version)) {
    setSharedRendererState({ lastAudienceBibleTextMessage: null });
  }
  if (lowerThird || affected(lastLowerThirdBibleTextMessage?.version)) {
    setSharedRendererState({ lastLowerThirdBibleTextMessage: null, bibleLowerThirdLiveCueKey: "" });
  }
  const stageReset = purgeApiBibleStageContent({ stage, audience });
  for (const item of mediaQueue) {
    if (!isQueueItemBible(item)) continue;
    if (affected(item.bible?.version) || affected(parseBibleQueuePath(item.path)?.version)) {
      item.bible = projectBibleReferenceEntryForQueueItem(item);
    }
  }
  const list = document.getElementById("bibleVerseList");
  if (affected(list?.dataset.version)) {
    list.replaceChildren();
    delete list.dataset.version;
    delete list.dataset.book;
    delete list.dataset.chapter;
  }
  if (editor || preview) {
    nextPreviewLoadToken();
    cancelBibleVerseNavigation();
    cancelBibleVersePreviewSync();
    biblePreviewRenderToken++;
    bibleVerseListRequestId++;
    bibleLowerThirdPreviewSourceKey = "";
    bibleVerseDragPayload = null;
    bibleVerseSelection.verses.clear();
    bibleVerseSelection.anchor = 0;
    if (editor) {
      Object.assign(bibleDesignerState, {
        text: "", verseRows: [], selectedVerses: [], attribution: null, reference: "",
        currentSlideId: null, currentLowerThirdSlideId: null, lowerThirdSegmentIndex: 0,
      });
      const input = document.getElementById("bibleReferenceInput");
      if (input) input.value = "";
    }
    hideBibleSlideNavigator();
    for (const id of ["bibleVerseList", "bibleLowerThirdCueList", "bibleVersionAttribution",
      "biblePreviewText", "biblePreviewReference", "biblePreviewAttribution",
      "bibleLowerThirdPreviewText", "bibleLowerThirdPreviewReference", "bibleLowerThirdPreviewAttribution"]) {
      document.getElementById(id)?.replaceChildren();
    }
  }
  document.querySelector(".scripture-render-measure")?.remove();
  document.getElementById("emsSharedTextMeasure")?.remove();
  if (editor || bibleSearchState.results.some(item => affected(item.version))) {
    clearBibleSearchTimer();
    bibleSearchState.requestId++;
    bibleSearchState.results = [];
    bibleSearchState.query = "";
    const input = document.getElementById("bibleSearchInput");
    if (input) input.value = "";
    document.getElementById("bibleSearchResults")?.replaceChildren();
    setBibleSearchStatus("");
  }
  const remaining = [...bibleVersionMetadataByKey.values()];
  if (editor) bibleDesignerState.version = remaining[0]?.abbreviation || DEFAULT_BIBLE_VERSION;
  bibleVersionPicker?.setVersions(remaining, bibleDesignerState.version);
  renderRecentScriptures();
  updateDynUI();
  syncConfidenceMonitorCarousel();
  await stageReset;
}

function reportWebBiblePreviewUsage(message) {
  const viewId = message?.attribution?.viewId;
  if (!viewId || !String(message?.bodyText || message?.text || "").trim()) {
    renderedBiblePreviewView = null;
    return;
  }
  renderedBiblePreviewView = {
    version: String(message.version || ""),
    viewId: String(viewId),
    reference: String(message.reference || message.referenceText || "").trim(),
  };
  reportVisibleBibleWorkspaceUsage();
}

function ensureBibleProvidersChangedSubscription() {
  if (bibleProvidersChangedUnsubscribe || typeof bibleAPI?.onProvidersChanged !== "function") {
    return;
  }
  bibleProvidersChangedUnsubscribe = bibleAPI.onProvidersChanged(() => {
    void loadBibleVersionMetadataFromSidecar().catch((err) => {
      console.warn("Could not refresh Bible providers:", err);
    });
  });
}

async function syncBibleWorkspacePlanDiscoveryBanner(enabledVersions = []) {
  const banner = document.getElementById("biblePlanBanner");
  if (!banner) return;
  let dismissed = false;
  try {
    dismissed = window.localStorage?.getItem("ems.dismissWebBiblePlanBanner") === "1";
  } catch {}

  const manageBtn = document.getElementById("bibleManageTranslationsBtn");
  const updateManageButton = async () => {
    if (!manageBtn || typeof bibleAPI?.listAllVersions !== "function") return;
    try {
      const allPayload = await bibleAPI.listAllVersions();
      const total = Array.isArray(allPayload?.versions) ? allPayload.versions.length : 0;
      const enabled = Array.isArray(allPayload?.versions)
        ? allPayload.versions.filter((v) => v?.enabled !== false).length
        : 0;
      manageBtn.title = total > 0
        ? `Manage Bibles (${enabled} of ${total} enabled)`
        : "Manage Bibles and ems.church plan";
    } catch {}
  };

  let hasConnectedWeb = Array.isArray(enabledVersions) &&
    enabledVersions.some((v) => isWebBibleVersion(v?.abbreviation || v));
  banner.hidden = hasConnectedWeb || dismissed;

  await Promise.all([
    updateManageButton(),
    (async () => {
      if (hasConnectedWeb || typeof bibleAPI?.listProviders !== "function") return;
      try {
        const info = await bibleAPI.listProviders();
        hasConnectedWeb = Boolean(
          info?.providers?.some((p) => p?.providerId === "apibible" && p?.connected),
        );
        banner.hidden = hasConnectedWeb || dismissed;
      } catch {}
    })(),
  ]);
}

let bibleVersionMetadataLoadPromise = null;
let bibleCatalogLoadToken = 0;
let deferredRememberedBibleVersion = "";

function reconcileUnavailableScheduleBibleItems(versions = []) {
  if (!Array.isArray(versions) || versions.length === 0 || !Array.isArray(mediaQueue)) return;
  const availableVersions = new Set(
    versions.map((entry) => normalizedProjectBibleVersion(entry?.abbreviation)),
  );
  let restoredAny = false;
  for (const item of mediaQueue) {
    if (!isQueueItemBible(item) || !item.unavailableTranslation) continue;
    const entry = projectBibleReferenceEntryForQueueItem(item);
    if (!entry?.reference) continue;
    const version = normalizedProjectBibleVersion(entry.version);
    if (!availableVersions.has(version)) continue;
    delete item.unavailableTranslation;
    item.path = bibleQueuePath(entry.reference, version);
    item.name = projectBibleQueueName(entry);
    item.type = "bible";
    item.missing = false;
    item.bible = projectBibleReferenceOnlyEntry({ ...entry, version });
    restoredAny = true;
  }
  if (restoredAny) {
    renderQueue();
    updatePreviewCueUI();
    updateDynUI();
  }
}

async function loadBibleVersionMetadataFromSidecar() {
  ensureBibleProvidersChangedSubscription();
  const generation = biblePurgeGeneration;
  const loadToken = ++bibleCatalogLoadToken;
  const isCurrentLoad = () =>
    generation === biblePurgeGeneration && loadToken === bibleCatalogLoadToken;
  let loadPromise;
  loadPromise = (async () => {
    const rawVersions = await bibleAPI.getVersions();
    if (!isCurrentLoad()) return [];
    const versions = normalizedBibleVersions(rawVersions)
      .map(normalizeBibleVersionMetadata)
      .sort((left, right) => {
        const leftWeb = isWebBibleVersion(left.abbreviation);
        const rightWeb = isWebBibleVersion(right.abbreviation);
        if (leftWeb !== rightWeb) return Number(leftWeb) - Number(rightWeb);
        const leftLabel = String(left.attribution?.abbreviation || left.abbreviation);
        const rightLabel = String(right.attribution?.abbreviation || right.abbreviation);
        return leftLabel.localeCompare(rightLabel);
      });
    setBibleVersionMetadata(versions);
    if (mediaQueue.some(isQueueItemBible)) renderQueue();
    renderRecentScriptures();
    const select = document.getElementById("bibleVersionSelect");
    const editions = document.getElementById("bibleEditionSelect");
    if (select && editions) {
      bibleVersionPicker ??= createBibleVersionPicker(
        select, editions, version => bibleAPI.getBookMetadata(version),
      );
      await bibleVersionPicker.setVersions(
        versions.length ? versions : [normalizeBibleVersionMetadata("KJV")],
        bibleDesignerState.version || select.value,
      );
      if (!isCurrentLoad()) return [];
      const pickedVersion = select.value;
      if (pickedVersion && pickedVersion !== bibleDesignerState.version) {
        setBibleDesignerVersion(pickedVersion, { syncControls: false });
        syncBibleVersionAttributionDisplay();
        if (select.dataset.bibleBound === "1") {
          void refreshBibleBrowser({ resolved: true, preview: false }).catch(() => {});
        }
      }
    }
    if (!isCurrentLoad()) return [];
    reconcileUnavailableScheduleBibleItems(versions);
    if (deferredRememberedBibleVersion && bibleVersionIsInstalled(deferredRememberedBibleVersion, versions)) {
      deferredRememberedBibleVersion = "";
      void applyRememberedBibleVersion(versions).catch(() => {});
    }
    void syncBibleWorkspacePlanDiscoveryBanner(versions);
    return versions;
  })().finally(() => {
    if (bibleVersionMetadataLoadPromise === loadPromise) {
      bibleVersionMetadataLoadPromise = null;
    }
  });
  bibleVersionMetadataLoadPromise = loadPromise;
  return loadPromise;
}

function selectBibleVersion(select, version) {
  if (bibleVersionPicker) bibleVersionPicker.selectVersion(version);
  else select.value = version;
}

function chooseBibleVersion(control) {
  return bibleVersionPicker ? bibleVersionPicker.chooseVersion(control) : control.value;
}

function bibleVersionMetadata(version = bibleDesignerState.version) {
  const key = bibleVersionValue(version || bibleDesignerState.version || "KJV");
  return bibleVersionMetadataByKey.get(key) || normalizeBibleVersionMetadata(key);
}

function bibleAttributionForVersion(version = bibleDesignerState.version) {
  return bibleVersionMetadata(version).attribution || null;
}

function biblePresentationAttribution(entry) {
  const current = bibleAttributionForVersion(entry.version || "KJV");
  const saved = entry.attribution;
  // Older queue entries stored the registry key in their attribution.
  if (saved?.abbreviation === entry.version && current?.abbreviation &&
      entry.version === `${current.abbreviation}-EW`) {
    return {
      ...current,
      ...saved,
      abbreviation: current.abbreviation,
      shortText: saved.shortText === entry.version ? current.shortText : saved.shortText,
    };
  }
  if (saved && typeof saved === "object") {
    return current && typeof current === "object" ? { ...current, ...saved } : saved;
  }
  return current;
}

async function readStoredBibleVersion() {
  try {
    const fromSettings = await invoke("get-setting", LAST_BIBLE_VERSION_SETTING_KEY);
    if (typeof fromSettings === "string" && fromSettings.trim()) {
      return fromSettings.trim();
    }
  } catch (err) {
    console.error("Failed to read last Bible version setting:", err);
  }
  return "";
}

async function resolveStoredBibleVersion(availableVersions = []) {
  const stored = bibleVersionValue(await readStoredBibleVersion());
  if (
    stored &&
    (!Array.isArray(availableVersions) ||
      availableVersions.length === 0 ||
      bibleVersionIsInstalled(stored, availableVersions))
  ) {
    deferredRememberedBibleVersion = "";
    return bibleVersionPicker
      ? bibleVersionPicker.preferredVersion(stored, { preserveDistinct: true })
      : stored;
  }
  if (
    stored &&
    Array.isArray(availableVersions) &&
    availableVersions.length > 0 &&
    isWebBibleVersion(stored)
  ) {
    deferredRememberedBibleVersion = stored;
  }
  return DEFAULT_BIBLE_VERSION;
}

function bibleVersionIsInstalled(version, availableVersions = []) {
  const normalized = normalizedProjectBibleVersion(version);
  if (!Array.isArray(availableVersions) || availableVersions.length === 0) {
    return true;
  }
  const available = new Set(
    availableVersions.map((entry) =>
      normalizedProjectBibleVersion(
        typeof entry === "string" ? entry : entry?.abbreviation,
      ),
    ),
  );
  return available.has(normalized);
}

function persistBibleVersion(version) {
  const normalized = bibleVersionValue(version || "");
  if (!normalized) return;
  invoke("remember-last-bible-version", normalized).catch((err) => {
    console.error("remember-last-bible-version failed:", err);
  });
}

function setBibleDesignerVersion(version, opts = {}) {
  const normalized = normalizedProjectBibleVersion(version || DEFAULT_BIBLE_VERSION);
  if (bibleDesignerState.version !== normalized) {
    hideBibleReferenceSuggestions();
    // Do not expose the previous edition's text or buttons under the new
    // version while its catalog or chapter is loading, even on a failed read.
    if (isWebBibleVersion(normalized) || isWebBibleVersion(bibleDesignerState.version)) {
      bibleVerseListRequestId++;
      cancelBibleVersePreviewSync();
      bibleVerseSelection.verses.clear();
      bibleVerseSelection.anchor = 0;
      renderedBibleBrowseView = null;
      Object.assign(bibleDesignerState, { text: "", selectedVerses: [], verseRows: [], verseSelector: "" });
      document.getElementById("bibleVerseList")?.replaceChildren();
    }
  }
  bibleDesignerState.version = normalized;
  bibleDesignerState.attribution = bibleAttributionForVersion(normalized);
  if (opts.persist !== false) {
    deferredRememberedBibleVersion = "";
    persistBibleVersion(normalized);
  }
  if (opts.syncControls) {
    syncBibleSelectorsFromState();
  }
  return normalized;
}

async function restoreBibleVersionFromSettings(availableVersions = null) {
  const versions =
    availableVersions ??
    (await loadBibleVersionMetadataFromSidecar().catch(() => []));
  setBibleDesignerVersion(await resolveStoredBibleVersion(versions), {
    persist: false,
    syncControls: true,
  });
  return bibleDesignerState.version;
}

// The translation shown at startup is the one the operator last chose, unless a
// restored scheduled Bible reading currently owns the preview. Loading a
// schedule item shows that item's own translation and never replaces the
// remembered one. Startup runs this in parallel with the project restore, so
// both call it when they finish; it is safe to run twice. A passage already in
// the editor may not exist in the remembered translation (a project item can be
// from a different Bible), so it moves to the same reference when the
// translation has it, or to the translation's first passage when it does not.
async function applyRememberedBibleVersion(availableVersions = null) {
  if (!document.getElementById("bibleVersionSelect")) return bibleDesignerState.version;
  const activeScheduledBible = () => {
    const index = previewCueIndex >= 0 ? previewCueIndex : currentQueueIndex;
    const item = index >= 0 && index < mediaQueue.length ? mediaQueue[index] : null;
    return Boolean(item && isQueueItemBible(item) && !item.unavailableTranslation);
  };
  const token = previewLoadToken;
  const superseded = () => activeScheduledBible() || !isCurrentPreviewLoad(token);
  if (superseded()) return bibleDesignerState.version;
  const versions =
    availableVersions ??
    (await loadBibleVersionMetadataFromSidecar().catch(() => []));
  if (superseded()) return bibleDesignerState.version;
  const version = await resolveStoredBibleVersion(versions);
  if (superseded()) return bibleDesignerState.version;
  const held = normalizeScriptureReference(bibleDesignerState.reference || "");
  const preferredReference = bibleDesignerState.reference;
  setBibleDesignerVersion(version, { persist: false, syncControls: true });
  hideBibleReferenceSuggestions();
  if (held && await selectBibleReferenceForVersion(version, preferredReference) === false) return bibleDesignerState.version;
  // The operator chose something else or a scheduled reading loaded while this was looking things up.
  if (superseded() || bibleDesignerState.version !== version) return bibleDesignerState.version;
  syncBibleSelectorsFromState();
  const reference = bibleDesignerState.reference;
  if (held && version.startsWith("apibible.")) {
    await refreshBibleBrowser({ resolved: true, preview: true, liveSync: false });
    return bibleDesignerState.version;
  }
  if (await refreshBibleBrowser() && !superseded() && bibleDesignerState.version === version &&
      bibleDesignerState.reference === reference) {
    // Selecting the translation clears the old body. Resolve the selected
    // passage for the operator previews without sending it to live outputs.
    if (!reference || (!(await refreshBibleLookupPreview({ liveSync: false })) && !superseded())) {
      applyBiblePreview(bibleDesignerState, { show: false });
    }
  }
  return bibleDesignerState.version;
}

function bibleAttributionText(attribution, fallbackVersion = "") {
  if (typeof attribution === "string") return attribution.trim();
  if (attribution && typeof attribution === "object") {
    return String(
      attribution.text ||
        attribution.copyrightInfo ||
        attribution.copyright ||
        attribution.shortText ||
        fallbackVersion ||
        "",
    ).trim();
  }
  return String(fallbackVersion || "").trim();
}

function bibleAttributionFooterText(attribution, fallbackVersion = "") {
  if (attribution && typeof attribution === "object" && attribution.publicDomain === true) {
    return "";
  }
  return bibleAttributionText(attribution, fallbackVersion);
}

function bibleAttributionForResult(result) {
  return result?.attribution || bibleAttributionForVersion(result?.version);
}

function syncBibleVersionAttributionDisplay() {
  const attributionEl = document.getElementById("bibleVersionAttribution");
  if (!attributionEl) return;
  const activeVersion = bibleDesignerState.version;
  const metadata = bibleVersionMetadata(activeVersion);
  const { attribution } = metadata;
  const isPlugin = metadata.source === "ewb";
  const isWeb =
    (typeof isWebBibleVersion === "function" && isWebBibleVersion(activeVersion)) ||
    metadata.source === "api.bible";
  const text = isPlugin
    ? [
        metadata.copyright && `Copyright\n${metadata.copyright}`,
        metadata.license && `License\n${metadata.license}`,
      ].filter(Boolean).join("\n\n")
    : bibleAttributionText(attribution, activeVersion);

  const safeHttpsUrl = (raw) => {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!/^https:\/\/[^\s]+$/i.test(trimmed)) return "";
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "https:" && !parsed.username && !parsed.password ? trimmed : "";
    } catch {
      return "";
    }
  };
  const publisherButtonLabel = (url) => {
    try {
      const host = new URL(url).hostname.replace(/^www\./i, "");
      return host ? `Publisher (${host})` : "Copyright & Publisher";
    } catch {
      return "Copyright & Publisher";
    }
  };

  const links = [];
  const rawInfoUrl = safeHttpsUrl(attribution?.infoUrl) || safeHttpsUrl(metadata?.infoUrl);
  if (rawInfoUrl) {
    links.push({ label: publisherButtonLabel(rawInfoUrl), url: rawInfoUrl });
  }
  const rawApiBibleUrl = isWeb ? safeHttpsUrl(attribution?.apiBibleUrl) : "";
  if (rawApiBibleUrl && rawApiBibleUrl !== rawInfoUrl) {
    links.push({ label: "API.Bible", url: rawApiBibleUrl });
  }
  const canOpenExternal = links.length > 0 && typeof bibleAPI?.openAttributionUrl === "function";
  const canOpenCopyrightPage =
    typeof bibleAPI?.openCopyrightPage === "function" && Boolean(text || links.length > 0 || isWeb);
  const hasActionButtons = canOpenExternal || canOpenCopyrightPage;

  attributionEl.classList.toggle("bible-publisher-notices", isPlugin || isWeb || hasActionButtons);

  if (hasActionButtons && typeof attributionEl.replaceChildren === "function") {
    attributionEl.replaceChildren();
    if (text) {
      const noticeNode = document.createElement("div");
      noticeNode.textContent = text;
      attributionEl.appendChild(noticeNode);
    }
    const linkBar = document.createElement("div");
    linkBar.style.display = "flex";
    linkBar.style.flexWrap = "wrap";
    linkBar.style.gap = "8px";
    linkBar.style.marginTop = "6px";
    if (canOpenExternal) {
      for (const item of links) {
        const linkBtn = document.createElement("button");
        linkBtn.type = "button";
        linkBtn.className = "pill-button";
        linkBtn.style.fontSize = "11px";
        linkBtn.style.padding = "2px 8px";
        linkBtn.style.minHeight = "24px";
        linkBtn.textContent = item.label;
        linkBtn.title = item.url;
        linkBtn.addEventListener("click", () => {
          void bibleAPI.openAttributionUrl(activeVersion, item.url).catch((err) => {
            console.warn("Could not open Bible attribution link:", err);
          });
        });
        linkBar.appendChild(linkBtn);
      }
    }
    if (canOpenCopyrightPage) {
      const pageBtn = document.createElement("button");
      pageBtn.type = "button";
      pageBtn.className = "pill-button";
      pageBtn.style.fontSize = "11px";
      pageBtn.style.padding = "2px 8px";
      pageBtn.style.minHeight = "24px";
      pageBtn.textContent = "Copyright Page";
      pageBtn.title = "Open full Bible copyright and publisher attribution page";
      pageBtn.addEventListener("click", () => {
        void bibleAPI.openCopyrightPage(activeVersion).catch((err) => {
          console.warn("Could not open Bible copyright page:", err);
        });
      });
      linkBar.appendChild(pageBtn);
    }
    attributionEl.appendChild(linkBar);
  } else {
    attributionEl.textContent = text;
  }

  attributionEl.title = isPlugin || isWeb || hasActionButtons ? "" : text;
  attributionEl.hidden = !text && !hasActionButtons;
  const previous = bibleDesignerState.attribution;
  bibleDesignerState.attribution =
    previous?.viewId && previous?.abbreviation === attribution?.abbreviation
      ? { ...attribution, viewId: previous.viewId, expiresAt: previous.expiresAt }
      : attribution;
}

function syncBibleSelectorsFromState() {
  const versionSelect = document.getElementById("bibleVersionSelect");
  const referenceInput = document.getElementById("bibleReferenceInput");
  if (bibleVerseNavigationBoundary !== null && (
    versionSelect?.value !== bibleDesignerState.version || referenceInput?.value !== bibleDesignerState.reference
  )) cancelBibleVerseNavigation();
  if (versionSelect) selectBibleVersion(versionSelect, bibleDesignerState.version);
  if (referenceInput) referenceInput.value = bibleDesignerState.reference;
  syncBibleVersionAttributionDisplay();
}

function syncBibleStyleControlsFromState() {
  const fontInput = document.getElementById("bibleFontInput");
  const fontSizeInput = document.getElementById("bibleFontSizeInput");
  const autosizeModeInput = document.getElementById("bibleAutosizeModeInput");
  const minFontSizeInput = document.getElementById("bibleMinFontSizeInput");
  const textColorInput = document.getElementById("bibleTextColorInput");
  const backgroundColorInput = document.getElementById("bibleBackgroundColorInput");
  const lowerThirdColorInput = document.getElementById("bibleLowerThirdTextColorInput");
  const lowerThirdChromaKeyInput = document.getElementById("bibleLowerThirdChromaKeyInput");
  const lowerThirdFontInput = document.getElementById("bibleLowerThirdFontInput");
  const lowerThirdFontSizeInput = document.getElementById("bibleLowerThirdFontSizeInput");
  const lowerThirdBarBackgroundInput = document.getElementById("bibleLowerThirdBarBackgroundColorInput");
  const lookSelect = document.getElementById("bibleLookSelect");
  if (fontInput) {
    const fontValue = bibleDesignerState.fontFamily || SCRIPTURE_FONT_FAMILY;
    if (
      fontInput instanceof HTMLSelectElement &&
      !Array.from(fontInput.options).some((option) => option.value === fontValue)
    ) {
      const option = document.createElement("option");
      option.value = fontValue;
      option.textContent = fontValue.replace(/^['"]|['"]$/g, "");
      fontInput.appendChild(option);
    }
    fontInput.value = fontValue;
  }
  if (fontSizeInput) fontSizeInput.value = bibleDesignerState.fontSize;
  if (autosizeModeInput) {
    autosizeModeInput.value = normalizeScriptureAutosizeMode(bibleDesignerState.autosizeMode);
  }
  if (minFontSizeInput) {
    minFontSizeInput.value = normalizeScriptureMinFontSize(
      bibleDesignerState.minFontSize,
      bibleDesignerState.fontSize,
    );
  }
  if (textColorInput) textColorInput.value = bibleDesignerState.color;
  if (backgroundColorInput) backgroundColorInput.value = bibleDesignerState.backgroundColor;
  if (lowerThirdColorInput) lowerThirdColorInput.value = bibleDesignerState.lowerThirdColor;
  if (lowerThirdChromaKeyInput) {
    lowerThirdChromaKeyInput.value = bibleDesignerState.lowerThirdChromaKeyColor;
  }
  if (lowerThirdFontInput) {
    const lowerThirdFontValue =
      bibleDesignerState.lowerThirdFontFamily ||
      bibleDesignerState.fontFamily ||
      SCRIPTURE_FONT_FAMILY;
    if (
      lowerThirdFontInput instanceof HTMLSelectElement &&
      !Array.from(lowerThirdFontInput.options).some((option) => option.value === lowerThirdFontValue)
    ) {
      const option = document.createElement("option");
      option.value = lowerThirdFontValue;
      option.textContent = lowerThirdFontValue.replace(/^['"]|['"]$/g, "");
      lowerThirdFontInput.appendChild(option);
    }
    lowerThirdFontInput.value = lowerThirdFontValue;
  }
  if (lowerThirdFontSizeInput) {
    lowerThirdFontSizeInput.value = Number.isFinite(bibleDesignerState.lowerThirdFontSize)
      ? bibleDesignerState.lowerThirdFontSize
      : SCRIPTURE_LOWER_THIRD_DEFAULT_FONT_SIZE;
  }
  if (lowerThirdBarBackgroundInput) {
    lowerThirdBarBackgroundInput.value =
      bibleDesignerState.lowerThirdBarBackgroundColor || SCRIPTURE_LOWER_THIRD_BAR_BACKGROUND;
  }
  syncBibleLowerThirdBarBackgroundLabel();
  if (lookSelect) lookSelect.value = normalizeScriptureLook(bibleDesignerState.look);
  syncSlideTransitionControls(
    "bibleTransitionEffectInput",
    "bibleTransitionDurationInput",
    bibleDesignerState.transition,
    { allowInherit: true },
  );
}

function clearBibleSearchTimer() {
  bibleSearchState.requestId++;
  if (!bibleSearchTimer) return;
  window.clearTimeout(bibleSearchTimer);
  bibleSearchTimer = null;
}

function bibleSearchScopeVersion() {
  return bibleSearchState.scope === "all" ? "*" : bibleDesignerState.version || "KJV";
}

function syncBibleSearchControlsFromState() {
  const searchInput = document.getElementById("bibleSearchInput");
  const scopeSelect = document.getElementById("bibleSearchScopeSelect");
  const browseButton = document.getElementById("bibleBrowseModeBtn");
  const searchButton = document.getElementById("bibleSearchModeBtn");
  const searchPanel = document.getElementById("bibleSearchPanel");
  const verseList = document.getElementById("bibleVerseList");
  const searchResults = document.getElementById("bibleSearchResults");

  if (searchInput && searchInput.value !== bibleSearchState.query) {
    searchInput.value = bibleSearchState.query;
  }
  if (scopeSelect) scopeSelect.value = bibleSearchState.scope;

  browseButton?.classList.toggle("is-active", !bibleSearchState.active);
  searchButton?.classList.toggle("is-active", bibleSearchState.active);
  browseButton?.setAttribute("aria-selected", bibleSearchState.active ? "false" : "true");
  searchButton?.setAttribute("aria-selected", bibleSearchState.active ? "true" : "false");
  if (searchPanel) searchPanel.hidden = !bibleSearchState.active;
  if (verseList) verseList.hidden = bibleSearchState.active;
  if (searchResults) searchResults.hidden = !bibleSearchState.active;

  document.querySelectorAll(".bible-search-mode-button").forEach((button) => {
    const active = button.getAttribute("data-search-mode") === bibleSearchState.mode;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

function renderBibleSearchPlaceholder(title, hint = "") {
  renderedBibleSearchViews = [];
  bibleSearchState.results = [];
  const resultsEl = document.getElementById("bibleSearchResults");
  if (!resultsEl) return;
  resultsEl.innerHTML =
    '<div class="list-placeholder">' +
    `<span class="list-placeholder-title">${escapeHtml(title)}</span>` +
    (hint ? `<span class="list-placeholder-hint">${escapeHtml(hint)}</span>` : "") +
    "</div>";
}

function setBibleSearchStatus(message = "") {
  const status = document.getElementById("bibleSearchStatus");
  if (status) status.textContent = message;
}

function setBibleNavigatorMode(mode, options = {}) {
  const nextActive = mode === "search";
  bibleSearchState.active = nextActive;
  syncBibleSearchControlsFromState();

  if (nextActive) {
    if (!bibleSearchState.query.trim()) {
      renderBibleSearchPlaceholder("Search Bible text", "Choose words or an exact phrase");
      setBibleSearchStatus("");
    } else if (options.runSearch !== false) {
      scheduleBibleSearch(0);
    }
    if (options.focus) {
      document.getElementById("bibleSearchInput")?.focus();
    }
  } else {
    clearBibleSearchTimer();
  }
  reportVisibleBibleWorkspaceUsage();
}

function scheduleBibleSearch(delay = 180) {
  clearBibleSearchTimer();
  if (!bibleSearchState.active) return;
  bibleSearchTimer = window.setTimeout(() => {
    bibleSearchTimer = null;
    void runBibleSearch().catch(console.error);
  }, delay);
}

function bibleSearchResultKey(result) {
  return `${result?.version || ""}:${result?.reference || ""}`;
}

function syncBibleSearchResultActiveState() {
  const resultsEl = document.getElementById("bibleSearchResults");
  if (!resultsEl) return;
  const activeKey = `${bibleDesignerState.version || ""}:${bibleDesignerState.reference || ""}`;
  resultsEl.querySelectorAll(".bible-search-result-row").forEach((row) => {
    const active = row.getAttribute("data-result-key") === activeKey;
    row.classList.toggle("is-active", active);
    row.setAttribute("aria-selected", active ? "true" : "false");
  });
}

function renderBibleSearchResults(response) {
  const resultsEl = document.getElementById("bibleSearchResults");
  if (!resultsEl) return;
  const results = Array.isArray(response?.results) ? response.results : [];

  if (response?.error) {
    renderBibleSearchPlaceholder("Search failed", response.error);
    setBibleSearchStatus("");
    return;
  }
  if (!bibleSearchState.query.trim()) {
    renderBibleSearchPlaceholder("Search Bible text", "Choose words or an exact phrase");
    setBibleSearchStatus("");
    return;
  }
  if (!results.length) {
    renderBibleSearchPlaceholder("No matches", bibleSearchState.query);
    setBibleSearchStatus("0 results");
    return;
  }

  bibleSearchState.results = results;
  const resultLabel = results.length === 1 ? "1 result" : `${results.length} results`;
  const scopeLabel = bibleSearchState.scope === "all" ? "all versions" : bibleDesignerState.version;
  setBibleSearchStatus(`${resultLabel} in ${scopeLabel}`);

  resultsEl.innerHTML = "";
  const fragment = document.createDocumentFragment();
  results.forEach((result, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bible-search-result-row";
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", "false");
    button.dataset.searchIndex = String(index);
    button.setAttribute("data-result-key", bibleSearchResultKey(result));
    const version = String(result?.attribution?.abbreviation || result?.version || "");
    const reference = String(result?.reference || "");
    const text = String(result?.text || "");
    button.title = `${reference} ${version}`.trim();
    for (const [className, value] of [
      ["bible-search-result-reference", reference],
      ["bible-search-result-version", version],
      ["bible-search-result-text", text],
    ]) {
      const span = document.createElement("span");
      span.className = className;
      span.textContent = value;
      button.appendChild(span);
    }
    button.addEventListener("click", () => {
      void applyBibleSearchResult(index).catch(console.error);
    });
    button.addEventListener("dblclick", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void browseFromBibleSearchResult(index).catch(console.error);
    });
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void (async () => {
        const request = ++bibleReferenceRequestId;
        if (await applyBibleSearchResult(index, { liveSync: false }) &&
            request === bibleReferenceRequestId && button.isConnected) {
          showBibleTextContextMenu(event, result);
        }
      })().catch(console.error);
    });
    fragment.appendChild(button);
  });
  resultsEl.appendChild(fragment);
  syncBibleSearchResultActiveState();
  const seenSearchViews = new Set();
  renderedBibleSearchViews = [];
  const searchRef = bibleSearchState.query.trim();
  for (const result of results) {
    const viewId = String(result?.attribution?.viewId || "").trim();
    if (!viewId || !String(result?.text || "").trim() || seenSearchViews.has(viewId)) continue;
    seenSearchViews.add(viewId);
    renderedBibleSearchViews.push({
      version: String(result?.version || ""),
      viewId,
      reference: searchRef,
    });
  }
  reportVisibleBibleWorkspaceUsage();
}

async function runBibleSearch() {
  const query = bibleSearchState.query.trim();
  const requestId = bibleSearchState.requestId + 1;
  bibleSearchState.requestId = requestId;
  if (!query) {
    renderBibleSearchPlaceholder("Search Bible text", "Choose words or an exact phrase");
    setBibleSearchStatus("");
    return;
  }

  setBibleSearchStatus("Searching…");
  const version = bibleSearchScopeVersion();
  const generation = biblePurgeGeneration;
  const response = await bibleAPI.searchText(version, query, {
    mode: bibleSearchState.mode,
    limit: 40,
  });
  if (requestId !== bibleSearchState.requestId) return;
  if (version !== bibleSearchScopeVersion() ||
      (version.startsWith("apibible.") && generation !== biblePurgeGeneration)) {
    setBibleSearchStatus("");
    return;
  }
  renderBibleSearchResults(response);
}

async function applyBibleSearchResult(index, { liveSync = true } = {}) {
  const result = bibleSearchState.results[index];
  if (!result?.reference || !result?.text) return false;
  const version = String(result.version || bibleDesignerState.version || "KJV");
  const reference = String(result.reference || "");
  const verse = Number(result.verse);

  setBibleDesignerVersion(version);
  bibleDesignerState.attribution = bibleAttributionForResult(result);
  bibleDesignerState.book = String(result.book || bibleDesignerState.book || "");
  bibleDesignerState.bookAbbreviation = String(result.bookAbbreviation || "");
  bibleDesignerState.chapter = Number(result.chapter) || bibleDesignerState.chapter;
  bibleDesignerState.verse = Number.isFinite(verse) && verse > 0 ? verse : 0;
  bibleDesignerState.verseEnd = 0;
  bibleDesignerState.reference = reference;
  bibleDesignerState.text = String(result.text || "");
  bibleDesignerState.selectedVerses = bibleDesignerState.verse > 0
    ? [bibleDesignerState.verse]
    : [];
  bibleDesignerState.verseRows = bibleDesignerState.verse > 0
    ? [{ verseNumber: bibleDesignerState.verse, text: bibleDesignerState.text }]
    : [];
  bibleDesignerState.verseSelector = bibleDesignerState.verse > 0
    ? String(bibleDesignerState.verse)
    : "";
  bibleDesignerState.currentSlideId = null;
  bibleDesignerState.lowerThirdSegmentIndex = 0;
  bibleDesignerState.currentLowerThirdSlideId = null;
  bibleVerseSelection.verses.clear();
  if (bibleDesignerState.verse > 0) {
    bibleVerseSelection.verses.add(bibleDesignerState.verse);
    bibleVerseSelection.anchor = bibleDesignerState.verse;
  } else {
    bibleVerseSelection.anchor = 0;
  }

  syncBibleSelectorsFromState();
  await renderBibleVerseList();
  syncBibleVerseListSelection();
  await refreshBibleLookupPreview({ liveSync });
  syncBibleSearchResultActiveState();
  return true;
}

async function reconcileBibleBrowseView(opts = {}) {
  syncBibleSelectorsFromState();
  await renderBibleVerseList();
  syncBibleVerseListSelection();
  if (opts.scroll !== false) {
    scrollBibleViewerToCurrentVerse();
  }
  if (opts.refreshPreview !== false) {
    await refreshBibleLookupPreview({ liveSync: opts.liveSync });
  }
  return true;
}

async function browseCurrentBibleChapter() {
  setBibleNavigatorMode("browse", { runSearch: false });
  await reconcileBibleBrowseView();
  return true;
}

async function browseFromBibleSearchResult(index) {
  if (!(await applyBibleSearchResult(index))) return false;
  await browseCurrentBibleChapter();
  return true;
}

async function renderBibleVerseList(loadedChapter = null) {
  const list = document.getElementById("bibleVerseList");
  if (!list) return;

  if (!list._delegationInitialized) {
    list._delegationInitialized = true;

    const applyVerseSelection = (verseNumber, { toggle = false, extend = false } = {}) => {
      const extendSelection = extend && bibleVerseSelection.anchor > 0;
      const isWeb = isWebBibleVersion(bibleDesignerState.version);
      const maxSelect = isWeb ? MAX_WEB_BIBLE_SELECTED_VERSES : Infinity;
      let cappedSelection = false;
      if (extendSelection) {
        const rangeStart = Math.min(bibleVerseSelection.anchor, verseNumber);
        const rangeEnd = Math.max(bibleVerseSelection.anchor, verseNumber);
        if (!toggle) bibleVerseSelection.verses.clear();
        // Select visible rows only. Some editions omit numbers or combine
        // multiple verses in one row.
        for (const row of list.querySelectorAll(".bible-verse-row")) {
          const v = Number(row.dataset.verse);
          if (v < rangeStart || v > rangeEnd || bibleVerseSelection.verses.has(v)) continue;
          if (bibleVerseSelection.verses.size >= maxSelect) {
            cappedSelection = true;
            break;
          }
          bibleVerseSelection.verses.add(v);
        }
      } else if (toggle) {
        if (bibleVerseSelection.verses.has(verseNumber)) {
          if (bibleVerseSelection.verses.size > 1) {
            bibleVerseSelection.verses.delete(verseNumber);
          }
        } else if (bibleVerseSelection.verses.size >= maxSelect) {
          cappedSelection = true;
        } else {
          bibleVerseSelection.verses.add(verseNumber);
        }
        bibleVerseSelection.anchor = verseNumber;
      } else {
        bibleVerseSelection.verses.clear();
        bibleVerseSelection.verses.add(verseNumber);
        bibleVerseSelection.anchor = verseNumber;
      }
      if (cappedSelection) {
        showGnomeToast(`Web Bibles limit selection to ${MAX_WEB_BIBLE_SELECTED_VERSES} verses`);
      }

      const selectedVerses = selectedBibleVerseNumbers();
      bibleDesignerState.verse = selectedVerses[0] || verseNumber;
      bibleDesignerState.verseEnd =
        selectedVerses.length > 1 ? selectedVerses[selectedVerses.length - 1] : 0;
      syncBibleVerseListSelection();
      scheduleSelectedBibleVersePreview();
    };

    list.addEventListener("click", (event) => {
      const button = event.target.closest(".bible-verse-row");
      if (button) {
        applyVerseSelection(Number(button.dataset.verse), {
          toggle: event.ctrlKey || event.metaKey,
          extend: event.shiftKey,
        });
      }
    });

    list.addEventListener("keydown", (event) => {
      const button = event.target.closest(".bible-verse-row");
      if (!button || event.altKey) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key;
      const rows = [...list.querySelectorAll(".bible-verse-row")];
      if (!rows.length) return;
      const verseNumber = Number(button.dataset.verse);
      if (mod && !event.shiftKey && key.toLowerCase() === "a") {
        event.preventDefault();
        const isWeb = isWebBibleVersion(bibleDesignerState.version);
        const maxSelect = isWeb ? MAX_WEB_BIBLE_SELECTED_VERSES : Infinity;
        let cappedSelection = false;
        bibleVerseSelection.verses.clear();
        for (const row of rows) {
          const v = Number(row.dataset.verse);
          if (!Number.isFinite(v) || bibleVerseSelection.verses.has(v)) continue;
          if (bibleVerseSelection.verses.size >= maxSelect) {
            cappedSelection = true;
            break;
          }
          bibleVerseSelection.verses.add(v);
        }
        if (!bibleVerseSelection.anchor) {
          bibleVerseSelection.anchor = Number(rows[0].dataset.verse) || 0;
        }
        if (cappedSelection) {
          showGnomeToast(`Web Bibles limit selection to ${MAX_WEB_BIBLE_SELECTED_VERSES} verses`);
        }
        const selectedVerses = selectedBibleVerseNumbers();
        bibleDesignerState.verse = selectedVerses[0] || verseNumber;
        bibleDesignerState.verseEnd =
          selectedVerses.length > 1 ? selectedVerses[selectedVerses.length - 1] : 0;
        syncBibleVerseListSelection();
        scheduleSelectedBibleVersePreview();
        return;
      }
      if (key === " " && (mod || event.shiftKey)) {
        event.preventDefault();
        if (event.shiftKey) {
          if (bibleVerseSelection.anchor <= 0) bibleVerseSelection.anchor = verseNumber;
          applyVerseSelection(verseNumber, { toggle: mod, extend: true });
        } else {
          applyVerseSelection(verseNumber, { toggle: true, extend: false });
        }
        return;
      }
      let targetIndex = -1;
      const currentIndex = rows.indexOf(button);
      if (key === "ArrowDown") targetIndex = Math.min(rows.length - 1, currentIndex + 1);
      else if (key === "ArrowUp") targetIndex = Math.max(0, currentIndex - 1);
      else if (key === "Home") targetIndex = 0;
      else if (key === "End") targetIndex = rows.length - 1;
      else return;
      event.preventDefault();
      const next = rows[targetIndex];
      if (!next) return;
      const nextVerse = Number(next.dataset.verse);
      if (event.shiftKey) {
        if (bibleVerseSelection.anchor <= 0) bibleVerseSelection.anchor = verseNumber;
        applyVerseSelection(nextVerse, { toggle: mod, extend: true });
      } else if (!mod) {
        applyVerseSelection(nextVerse, { toggle: false, extend: false });
      }
      next.focus?.();
    });

    list.addEventListener("contextmenu", (event) => {
      const button = event.target.closest(".bible-verse-row");
      if (button) {
        const verseNumber = Number(button.dataset.verse);
        if (!bibleVerseSelection.verses.has(verseNumber)) {
          bibleVerseSelection.verses.clear();
          bibleVerseSelection.verses.add(verseNumber);
          bibleVerseSelection.anchor = verseNumber;
        }
        const selectedVerses = selectedBibleVerseNumbers();
        bibleDesignerState.verse = selectedVerses[0] || verseNumber;
        bibleDesignerState.verseEnd =
          selectedVerses.length > 1 ? selectedVerses[selectedVerses.length - 1] : 0;
        syncBibleVerseListSelection();
        cancelBibleVersePreviewSync();
        void applySelectedBibleVersePreview({ liveSync: false }).catch(console.error);
        // The preview read may still be pending. Snapshot the clicked rows now.
        showBibleTextContextMenu(event, {
          version: bibleDesignerState.version,
          reference: referenceForSelectedBibleVerses(selectedVerses),
        });
      }
    });

    list.addEventListener("dblclick", (event) => {
      const button = event.target.closest(".bible-verse-row");
      if (button) {
        const verseNumber = Number(button.dataset.verse);
        const verseText = button.dataset.text || "";
        cancelBibleVersePreviewSync();
        const keepMultiSelection =
          bibleVerseSelection.verses.size > 1 && bibleVerseSelection.verses.has(verseNumber);
        if (!keepMultiSelection) {
          bibleVerseSelection.verses.clear();
          bibleVerseSelection.verses.add(verseNumber);
          bibleVerseSelection.anchor = verseNumber;
        }
        const selectedVerses = selectedBibleVerseNumbers();
        bibleDesignerState.verse = selectedVerses[0] || verseNumber;
        bibleDesignerState.verseEnd =
          selectedVerses.length > 1 ? selectedVerses[selectedVerses.length - 1] : 0;
        syncBibleVerseListSelection();
        void presentBibleSelectionFromDoubleClick(verseNumber, verseText).catch(console.error);
      }
    });

    list.addEventListener("dragstart", (event) => {
      const button = event.target.closest(".bible-verse-row");
      if (!button || !list.contains(button)) return;
      const verseNumber = Number(button.dataset.verse);
      if (!Number.isFinite(verseNumber) || verseNumber < 1) {
        event.preventDefault();
        return;
      }
      if (!bibleVerseSelection.verses.has(verseNumber)) {
        bibleVerseSelection.verses.clear();
        bibleVerseSelection.verses.add(verseNumber);
        bibleVerseSelection.anchor = verseNumber;
      }
      const selectedVerses = selectedBibleVerseNumbers();
      bibleDesignerState.verse = selectedVerses[0] || verseNumber;
      bibleDesignerState.verseEnd =
        selectedVerses.length > 1 ? selectedVerses[selectedVerses.length - 1] : 0;
      syncBibleVerseListSelection();

      const payload = buildBibleVerseDragPayload();
      if (!payload) {
        event.preventDefault();
        return;
      }
      bibleVerseDragPayload = payload;
      hideBibleTextContextMenu();
      button.classList.add("bible-verse-row--dragging");
      event.dataTransfer.setData(BIBLE_VERSE_DRAG_MIME, JSON.stringify(payload));
      event.dataTransfer.setData(
        "text/plain",
        referenceForBibleVerseNumbers(payload.book, payload.chapter, payload.verses),
      );
      event.dataTransfer.effectAllowed = "copy";
    });

    list.addEventListener("dragend", () => {
      clearBibleVerseDragVisualState();
    });
  }

  const requestId = bibleVerseListRequestId + 1;
  const { version, book, chapter } = bibleDesignerState;
  const referenceRequestId = bibleReferenceRequestId;
  const generation = biblePurgeGeneration;
  bibleVerseListRequestId = requestId;
  cancelBibleVersePreviewSync();
  // A slow chapter load must not leave clickable rows from the previous chapter.
  if (list.dataset.version !== version || list.dataset.book !== book || list.dataset.chapter !== String(chapter)) {
    renderedBibleBrowseView = null;
    list.replaceChildren();
  }

  let textData = null;
  try {
    textData = loadedChapter ?? await bibleAPI.getText(version, book, String(chapter));
  } catch (err) {
    console.error("Failed to load Bible chapter:", err);
  }
  if (requestId !== bibleVerseListRequestId || version !== bibleDesignerState.version ||
      referenceRequestId !== bibleReferenceRequestId ||
      book !== bibleDesignerState.book || chapter !== bibleDesignerState.chapter ||
      (version.startsWith("apibible.") && generation !== biblePurgeGeneration)) return false;
  list.dataset.version = version;
  list.dataset.book = book;
  list.dataset.chapter = String(chapter);
  const verseRows = bibleTextVerseRows(textData);

  const existingButtons = Array.from(list.children);
  if (
    existingButtons.length === 1 &&
    (existingButtons[0].classList.contains("list-placeholder") ||
      existingButtons[0].innerHTML.includes("No verses found"))
  ) {
    list.innerHTML = "";
    existingButtons.length = 0;
  }

  if (!verseRows.length) {
    renderedBibleBrowseView = null;
    list.innerHTML =
      '<div class="list-placeholder"><span class="list-placeholder-title">No verses found</span></div>';
    return;
  }

  list.setAttribute("aria-multiselectable", "true");

  const numVerses = verseRows.length;
  for (let index = 0; index < numVerses; index++) {
    const { verseNumber, text: verseText } = verseRows[index];
    const isSelected = bibleVerseNumberIsSelected(verseNumber);
    let button = existingButtons[index];

    if (!button || !button.classList.contains("bible-verse-row")) {
      button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "option");
      list.appendChild(button);
    }

    button.className = isSelected ? "bible-verse-row is-selected" : "bible-verse-row";
    button.dataset.verse = String(verseNumber);
    button.dataset.text = verseText;
    button.draggable = true;
    button.setAttribute("aria-selected", isSelected ? "true" : "false");
    button.innerHTML = `<span class="bible-verse-number">${verseNumber}</span><span class="bible-verse-row-text">${escapeHtml(verseText)}</span>`;
  }

  while (list.children.length > numVerses) {
    list.removeChild(list.lastChild);
  }
  syncBibleVerseListSelection();
  renderedBibleBrowseView = textData?.attribution?.viewId
    ? {
        version: String(version || ""),
        viewId: String(textData.attribution.viewId),
        reference: `${book} ${chapter}`.trim(),
      }
    : null;
  reportVisibleBibleWorkspaceUsage();
  return textData;
}

async function refreshBibleBrowser({ resolved = false, preview = false, showMissing = false, liveSync } = {}) {
  const requestId = bibleReferenceRequestId;
  if (!(await syncBibleStateFromControls({ resolved })) || requestId !== bibleReferenceRequestId) return false;
  syncBibleSelectorsFromState();
  const { version, reference, book, bookAbbreviation, chapter, verse, verseEnd, verseSelector, selectedVerses } =
    bibleDesignerState;
  const chapterData = await renderBibleVerseList();
  if (chapterData === false || requestId !== bibleReferenceRequestId ||
      version !== bibleDesignerState.version || reference !== bibleDesignerState.reference) return false;
  scrollBibleViewerToCurrentVerse();
  if (!preview) return true;
  const useChapter = resolved && isWebBibleVersion(version);
  if (useChapter && !chapterData) return false;
  return refreshBibleLookupPreview({
    resolved, showMissing, liveSync, chapter: useChapter ? chapterData : null,
    reference: { version, reference, book, bookAbbreviation, chapter, verse, verseEnd, verseSelector, selectedVerses },
  });
}

async function jumpBibleReferenceToBrowser({ previewChapter = false } = {}) {
  const versionSelect = document.getElementById("bibleVersionSelect");
  const referenceInput = document.getElementById("bibleReferenceInput");
  hideBibleReferenceSuggestions();
  setBibleNavigatorMode("browse", { runSearch: false });
  const requestedReferenceInput = referenceInput?.value || "";
  const requestedVersion = versionSelect?.value || bibleDesignerState.version;
  const isCurrent = beginBibleReferenceRequest();
  const resolvedReference = await normalizeBibleReferenceInput(
    requestedReferenceInput,
    requestedVersion,
    { allowVersionSuffix: true, includeWebError: true, isCurrent },
  );
  if (!isCurrent()) return false;
  if (!resolvedReference || resolvedReference.error) {
    showGnomeToast(resolvedReference?.error || "Enter a reference like John 3:16");
    return false;
  }
  const nextReference = resolvedReference;
  const nextVersion = normalizedProjectBibleVersion(nextReference.version || requestedVersion);
  const previousVersion = bibleDesignerState.version;
  const previousReference = bibleDesignerState.reference;
  if (nextVersion !== bibleDesignerState.version) {
    setBibleDesignerVersion(nextVersion, { syncControls: false });
    syncBibleVersionAttributionDisplay();
  }
  if (versionSelect && versionSelect.value !== nextVersion) {
    selectBibleVersion(versionSelect, nextVersion);
  }
  const referenceChanged =
    previousVersion !== nextVersion ||
    previousReference !== nextReference.reference;
  bibleDesignerState.book = nextReference.book;
  bibleDesignerState.bookAbbreviation = nextReference.bookAbbreviation || "";
  bibleDesignerState.chapter = nextReference.chapter;
  bibleDesignerState.verse = nextReference.verse;
  bibleDesignerState.verseEnd = nextReference.verseEnd;
  bibleDesignerState.reference = nextReference.reference;
  if (referenceChanged) {
    bibleDesignerState.attribution = bibleAttributionForVersion(nextVersion);
    bibleDesignerState.text = "";
    bibleDesignerState.selectedVerses = [];
    bibleDesignerState.verseRows = [];
    bibleDesignerState.verseSelector = "";
    bibleDesignerState.currentSlideId = null;
    bibleDesignerState.lowerThirdSegmentIndex = 0;
    bibleDesignerState.currentLowerThirdSlideId = null;
  }
  if (referenceInput) referenceInput.value = nextReference.reference;
  bibleVerseSelection.verses.clear();
  bibleVerseSelection.anchor = 0;
  if (isWebBibleVersion(nextVersion)) {
    bibleDesignerState.selectedVerses = nextReference.selectedVerses;
    bibleDesignerState.verseSelector = nextReference.verseSelector;
  }
  return refreshBibleBrowser({
    resolved: true, preview: nextReference.verse > 0 || previewChapter, showMissing: true,
  });
}

async function openBibleWorkspaceFromButton() {
  if (!bibleUiEnabled) return;
  showBibleWorkspace();
  await bibleAPI.waitForReady();
  await invoke("request-installed-easyworship-bibles").catch((error) => {
    console.error("Failed to load installed EasyWorship Bibles:", error);
  });
  const versions = await loadBibleVersionMetadataFromSidecar().catch(() => []);

  const previewIndex =
    previewCueIndex >= 0 && previewCueIndex < mediaQueue.length ? previewCueIndex : -1;
  if (previewIndex >= 0 && isQueueItemBible(mediaQueue[previewIndex])) {
    await loadQueueItemIntoPreviewCue(previewIndex);
    await jumpBibleReferenceToBrowser();
    return;
  }

  const hasLoadedBibleText = Boolean(
    normalizeScriptureReference(bibleDesignerState.reference || "") || bibleDesignerState.text,
  );

  if (hasLoadedBibleText) {
    syncBibleSelectorsFromState();
    await jumpBibleReferenceToBrowser();
    return;
  }

  await restoreBibleVersionFromSettings(versions);

  const firstBibleIndex = mediaQueue.findIndex((item) => isQueueItemBible(item));
  if (firstBibleIndex >= 0) {
    await loadQueueItemIntoPreviewCue(firstBibleIndex);
    await jumpBibleReferenceToBrowser();
    return;
  }

  if (currentPreviewCue()) {
    clearPreviewCue();
  }

  if (!(await selectFirstBibleReferenceForVersion(bibleDesignerState.version))) return;

  syncBibleSelectorsFromState();
  await jumpBibleReferenceToBrowser();
}

async function fallbackUnavailableBibleTranslationsOnLoad({ interactive = false } = {}) {
  const bibleItems = mediaQueue.filter((item) => isQueueItemBible(item));
  if (bibleItems.length === 0) return false;

  const readVersions = async () => new Set(
    (await loadBibleVersionMetadataFromSidecar()).map((version) =>
      normalizedProjectBibleVersion(version.abbreviation)),
  );
  const isWeb = (v) => typeof isWebBibleVersion === "function" && isWebBibleVersion(v);
  let availableVersions;
  try {
    await bibleAPI.waitForReady();
    availableVersions = await readVersions();
    if (!availableVersions.size) return false;
    const missingLocalVersion = bibleItems.some((item) => {
      const entry = projectBibleReferenceEntryForQueueItem(item);
      const version = normalizedProjectBibleVersion(entry.version);
      return entry.reference && !isWeb(version) && !availableVersions.has(version);
    });
    if (missingLocalVersion) {
      const approved = await invoke("get-setting", "useInstalledEasyWorshipBibles") === true;
      if (approved || (interactive && await bibleAPI.hasEasyWorshipInstallation())) {
        // An installation declined by the operator still leaves the reading unavailable.
        await invoke("request-installed-easyworship-bibles");
        if (await invoke("get-setting", "useInstalledEasyWorshipBibles") === true) {
          availableVersions = await readVersions();
        }
      }
    }
  } catch (err) {
    console.error("Failed to check installed Bible translations:", err);
    return false;
  }

  const unavailableVersions = new Set(bibleItems
    .filter(item => mediaQueue.includes(item))
    .map(item => projectBibleReferenceEntryForQueueItem(item))
    .filter(entry => entry.reference)
    .map(entry => normalizedProjectBibleVersion(entry.version))
    .filter(version => version && !availableVersions.has(version)));
  const hasUnavailableWeb = [...unavailableVersions].some(isWeb);
  const webLoading = hasUnavailableWeb && typeof bibleAPI?.listAllVersions === "function"
    ? Boolean((await bibleAPI.listAllVersions().catch(() => null))?.webLoading)
    : false;
  const promptVersions = new Set(
    [...unavailableVersions].filter((version) => !(webLoading && isWeb(version))),
  );
  const replace = promptVersions.size && availableVersions.has("KJV") && await showRendererConfirm(
    "Replace unavailable translations with KJV in this project?", {
      title: "Unavailable Bible translations",
      detail: [...promptVersions].join(", ") + ". Keep the requested translations to leave these readings disabled until the Bibles are available.",
      cancelLabel: "Keep requested", confirmLabel: "Use KJV",
    });
  let changed = false;
  bibleItems.forEach((item) => {
    if (!mediaQueue.includes(item)) return;
    const entry = projectBibleReferenceEntryForQueueItem(item);
    if (!entry.reference) return;
    const version = normalizedProjectBibleVersion(entry.version);
    delete item.unavailableTranslation;
    if (availableVersions.has(version)) {
      item.path = bibleQueuePath(entry.reference, version);
      item.name = projectBibleQueueName(entry);
      item.type = "bible";
      item.missing = false;
      item.bible = projectBibleReferenceOnlyEntry({ ...entry, version });
      return;
    }

    if (!replace || !promptVersions.has(version)) {
      item.unavailableTranslation = true;
      return;
    }
    const fallbackEntry = projectBibleReferenceOnlyEntry({
      ...entry,
      version: "KJV",
    });
    item.path = bibleQueuePath(fallbackEntry.reference, fallbackEntry.version);
    item.name = projectBibleQueueName(fallbackEntry);
    item.type = "bible";
    item.missing = false;
    item.bible = fallbackEntry;
    changed = true;
  });

  const shouldWarn = promptVersions.size > 0;
  if (changed) {
    renderQueue();
    updatePreviewCueUI();
    updateDynUI();
    scheduleAutosaveProjectState();
    if (currentMode === MEDIAPLAYER && mediaQueue.length > 0) {
      const previewIndex =
        currentQueueIndex >= 0 && currentQueueIndex < mediaQueue.length
          ? currentQueueIndex
          : previewCueIndex >= 0 && previewCueIndex < mediaQueue.length
            ? previewCueIndex
            : 0;
      void loadQueueItemIntoControlWindow(mediaQueue[previewIndex], {
        previewLoadToken: nextPreviewLoadToken(),
      }).catch((err) => console.error(err));
    }
  }
  if (shouldWarn) {
    renderQueue();
    showGnomeToast(changed ? "Selected readings changed to KJV" : "Translation unavailable · requested readings kept and disabled", 5000);
  }
  return shouldWarn;
}

function hideScheduleBibleContextMenu() {
  document.getElementById("scheduleBibleContextMenu")?.setAttribute("hidden", "");
}

function ensureScheduleBibleContextMenu() {
  let menu = document.getElementById("scheduleBibleContextMenu");
  if (menu) return menu;

  menu = document.createElement("div");
  menu.id = "scheduleBibleContextMenu";
  menu.className = "song-context-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  menu.innerHTML = `
    <button type="button" role="menuitem" data-schedule-bible-action="edit">Edit</button>
    <button type="button" role="menuitem" data-bible-change-version aria-haspopup="dialog">Change Version…</button>
    <button type="button" role="menuitem" data-schedule-bible-action="theme">Theme and Style…</button>
    <button type="button" role="menuitem" data-schedule-bible-action="split">Split into Verses</button>
  `;

  menu.addEventListener("pointerdown", (event) => event.stopPropagation());
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = event.target.closest("[data-schedule-bible-action]");
    if (!button) return;
    const menuItem = menu._queueItem;
    const index = menuItem ? mediaQueue.indexOf(menuItem) : menu._queueIndex;
    hideScheduleBibleContextMenu();
    if (index < 0 || index >= mediaQueue.length) return;
    const action = button.getAttribute("data-schedule-bible-action");
    if (action === "edit") {
      void loadQueueItemIntoPreviewCue(index)
        .then(() => setBibleStyleEditorVisible(true))
        .catch((err) => {
          console.error("Failed to open scheduled Bible text for editing:", err);
          showGnomeToast("Failed to open Bible text editor");
        });
    } else if (action === "theme") {
      void openThemeManagerForQueueItem(index, "audience", menuItem);
    } else if (action === "split") {
      void splitScheduledBiblePassageIntoVerses(index).catch(console.error);
    }
  });

  document.body.appendChild(menu);
  if (document.body.dataset.scheduleBibleContextMenuBound !== "1") {
    document.body.dataset.scheduleBibleContextMenuBound = "1";
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target.closest?.("#scheduleBibleContextMenu")) return;
        hideScheduleBibleContextMenu();
      },
      true,
    );
    window.addEventListener("resize", hideScheduleBibleContextMenu);
    window.addEventListener("scroll", hideScheduleBibleContextMenu, true);
  }
  return menu;
}

function scheduledBibleItemHasMultipleVerses(item) {
  const entry = resolveBibleQueueItemEntryShallow(item);
  if (!entry) return false;
  if (bibleSelectedVersesForEntry(entry).length > 1) return true;
  return verseNumbersFromSelector(
    verseSelectorFromReference(entry.reference),
    500,
  ).length > 1;
}

function showScheduleBibleContextMenu(event, index) {
  event.preventDefault();
  event.stopPropagation();
  hideScheduleSongContextMenu();
  document.getElementById("scheduleItemContextMenu")?.setAttribute("hidden", "");
  const menu = ensureScheduleBibleContextMenu();
  const item = mediaQueue[index] || null;
  const inMultiSelection = Boolean(item && selectedQueueItems.size > 1 && selectedQueueItems.has(item));
  const selectedItems = inMultiSelection
    ? mediaQueue.filter((entry) => selectedQueueItems.has(entry))
    : (item ? [item] : []);
  const allBible = selectedItems.length > 0 && selectedItems.every((entry) => isQueueItemBible(entry));
  const selectedBibleItems = allBible ? selectedItems : [];
  const hideSingleActions = selectedItems.length > 1;
  for (const selector of ['[data-schedule-bible-action="edit"]', '[data-schedule-bible-action="theme"]']) {
    const button = menu.querySelector(selector);
    if (!button) continue;
    button.hidden = hideSingleActions;
    button.style.display = hideSingleActions ? "none" : "";
  }
  const splitButton = menu.querySelector('[data-schedule-bible-action="split"]');
  if (splitButton) {
    const canSplit = !hideSingleActions && scheduledBibleItemHasMultipleVerses(item);
    splitButton.hidden = !canSplit;
    splitButton.style.display = canSplit ? "" : "none";
  }
  const changeButton = menu.querySelector("[data-bible-change-version]");
  const hideChangeVersion = selectedItems.length > 1 && !allBible;
  if (changeButton) {
    changeButton.hidden = hideChangeVersion;
    changeButton.style.display = hideChangeVersion ? "none" : "";
  }
  menu._queueIndex = index;
  menu._queueItem = item;
  if (selectedBibleItems.length > 1) {
    const targets = selectedBibleItems.map((entry) => ({
      item: entry,
      path: entry.path,
      passage: bibleVersionChangePassage(resolveBibleQueueItemEntryShallow(entry)),
    }));
    openBibleContextMenu(
      menu,
      event,
      resolveBibleQueueItemEntryShallow(item),
      hideScheduleBibleContextMenu,
      { targets },
    );
  } else {
    openBibleContextMenu(
      menu,
      event,
      resolveBibleQueueItemEntryShallow(item),
      hideScheduleBibleContextMenu,
      { item, path: item?.path },
    );
  }
  if (hideChangeVersion && changeButton) {
    changeButton.disabled = true;
    changeButton.title = "";
  }
}

async function splitScheduledBiblePassageIntoVerses(index) {
  if (!queueIndexInRange(index) || !isQueueItemBible(mediaQueue[index])) return false;
  if (index === currentQueueIndex && isQueuePresentationActive()) {
    showGnomeToast("Stop the presentation to split the current item");
    return false;
  }

  const originalItem = mediaQueue[index];
  const entry = await resolvedBibleEntryForItem(originalItem);
  const rows = await bibleVerseRowsForEntry(entry);
  if (rows.length <= 1) return false;

  const verseEntries = normalizeBibleScheduleEntryGroup(
    rows.map((row) => bibleEntryForVerseRows(entry, [row])),
  );
  const splitEntries = [];
  for (const verseEntry of verseEntries) {
    const [queueEntry] = await queueEntriesForBibleScheduleEntry(verseEntry);
    if (!queueEntry) continue;
    queueEntry.autoAdvance = originalItem.autoAdvance !== false;
    if (originalItem.transition) queueEntry.transition = originalItem.transition;
    splitEntries.push(queueEntry);
  }
  if (splitEntries.length <= 1) return false;
  copyScheduleNoteFields(originalItem, splitEntries[0]);

  const currentIndex = mediaQueue.indexOf(originalItem);
  if (currentIndex < 0) {
    showGnomeToast("The selected Scripture item is no longer available");
    return false;
  }
  if (currentIndex === currentQueueIndex && isQueuePresentationActive()) {
    showGnomeToast("Stop the presentation to split the current item");
    return false;
  }

  const hasExplicitGroupMembership = Object.prototype.hasOwnProperty.call(
    originalItem,
    "groupId",
  );
  if (hasExplicitGroupMembership) {
    for (const splitEntry of splitEntries) {
      splitEntry.groupId = originalItem.groupId;
    }
  }

  invalidateQueueUndoToastAfterMutation();
  mediaQueue.splice(currentIndex, 1, ...splitEntries);
  shiftQueueIndexesForInsertion(currentIndex + 1, splitEntries.length - 1);
  hideBibleSlideNavigator();
  setSelectedQueueAnchor(currentIndex);
  renderQueue();
  saveMediaFile();
  const firstItem = mediaQueue[currentIndex];
  if (firstItem && isQueueItemBible(firstItem)) {
    await loadQueueItemIntoPreviewCue(currentIndex);
  }
  showGnomeToast(`Split into ${splitEntries.length} Bible verses`);
  return true;
}

// ---- Mobile remote support ---------------------------------------------------
//
// The phone's Bible tab and the live-scripture Previous/Next controls. They go
// through the operator's own paths (the designer state, Show Now, and slide
// selection), so the desktop shows exactly what the phone did and the existing
// output, stage and lower-third syncing all keep working. Main validates every
// parameter before the bridge calls these.

async function remoteBibleVersions() {
  const raw = await bibleAPI.getVersions();
  return { versions: normalizedBibleVersions(raw).map(normalizeBibleVersionMetadata) };
}

async function remoteBibleBooks(version) {
  const metadata = await bibleAPI.getBookMetadata(version);
  if (!metadata || metadata.error || !Array.isArray(metadata.books)) {
    throw new Error(metadata?.error || "Could not load Bible books");
  }
  return { books: metadata.books };
}

async function remoteBibleChapter(version, book, chapter) {
  const generation = biblePurgeGeneration;
  const response = await bibleAPI.getText(version, book, String(chapter));
  if (generation !== biblePurgeGeneration) throw new Error("Bible lookup cancelled");
  if (!response || response.error) throw new Error(response?.error || "Could not load Bible chapter");
  const { attribution } = response;
  // Forward the explicit rows intact. Main rejects the entire lookup if a
  // provider row is malformed instead of silently dropping that verse.
  const rows = response.verseRows?.length ? response.verseRows : bibleTextVerseRows(response);
  return {
    verses: rows.map((row) => ({ n: row.verseNumber ?? row.verse, text: row.text })),
    credit: attribution?.shortText || attribution?.text || attribution?.copyright || "",
    requiresAttribution: attribution?.requiresAttribution ||
      (isWebBibleVersion(version) && attribution?.publicDomain !== true),
    ...(attribution?.viewId && rows.length > 0
      ? {
          usage: {
            version: String(version || ""),
            viewId: String(attribution.viewId),
            reference: `${book} ${chapter}`.trim(),
          },
        }
      : {}),
  };
}

/** Load an entry into the Bible workspace the way navigating to a verse does. */
async function applyRemoteBibleEntry(entry, isCurrent = () => true, { preserveLive = false } = {}) {
  const generation = biblePurgeGeneration;
  if (entry.version !== bibleDesignerState.version) setBibleDesignerVersion(entry.version);
  Object.assign(bibleDesignerState, entry, getBibleDesignerStyle());
  setBibleVerseSelectionFromEntry(entry);
  setBibleNavigatorMode("browse", { runSearch: false });
  syncBibleSelectorsFromState();
  await renderBibleVerseList();
  if (generation !== biblePurgeGeneration || !isCurrent()) return;
  applyBiblePreview(bibleDesignerState, preserveLive ? { show: false, preserveLive: true } : { show: false });
  scrollBibleViewerToCurrentVerse();
}

/** Show a passage that is not in the schedule. Resolves true once it is on the output. */
async function remoteBiblePresent({ version, book, chapter, verses }) {
  const generation = biblePurgeGeneration;
  const [text, metadata] = await Promise.all([
    bibleAPI.getText(version, book, String(chapter)),
    bibleAPI.getBookMetadata(version),
  ]);
  if (generation !== biblePurgeGeneration) return false;
  if (!text || text.error) throw new Error(text?.error || "Could not load Bible chapter");
  if (!metadata || metadata.error || !Array.isArray(metadata.books)) {
    throw new Error(metadata?.error || "Could not load Bible books");
  }
  const meta = metadata.books.find((candidate) => candidate?.name === book);
  if (!meta) throw new Error("Unknown book");
  const rows = selectBibleVerseRows(text, verses);
  if (!rows.length) throw new Error("Those verses do not exist");
  const entry = bibleEntryForVerseRows(
    {
      ...bibleDesignerState,
      version,
      book: meta.name,
      bookAbbreviation: meta.abbreviation || "",
      chapter,
      attribution: text.attribution || metadata.attribution || bibleDesignerState.attribution,
    },
    rows,
  );
  await applyRemoteBibleEntry(entry, undefined, { preserveLive: isBiblePresentationActive() });
  if (generation !== biblePurgeGeneration) return false;
  return isScripturePresentationLive()
    ? performShowBibleTextNow({ followLive: true })
    : showBibleTextNow();
}

async function ensureBibleDesignerSyncedToLive() {
  const message = lastAudienceBibleTextMessage;
  if (!isBiblePresentationActive() || !message) return null;
  const scheduled = isScheduledBiblePresentationActive();
  if (scheduled) {
    const item = mediaQueue[currentQueueIndex];
    if (!bibleEntryMatchesQueueItemShallow(bibleDesignerState, item)) {
      if (!(await loadBibleEntryIntoEditor({ ...item.bible }))) return null;
    }
  } else if (
    normalizeScriptureReference(bibleDesignerState.reference) !==
      normalizeScriptureReference(message.passageReference) ||
    bibleDesignerState.version !== message.version
  ) {
    // The projected label may include a translation or just one slide of
    // the passage. Restore the original passage if the editor moved away.
    const entry = await lookupBibleReference(message.passageReference, message.version);
    if (!entry || message !== lastAudienceBibleTextMessage || !isBiblePresentationActive()) return null;
    await applyRemoteBibleEntry(entry);
  }
  if (message !== lastAudienceBibleTextMessage || !isBiblePresentationActive()) return null;
  const presentation = message.resolvedPresentation;
  return { message, scheduled, presentation };
}

/**
 * Move the live scripture one verse (slide) back or forward. A scheduled item
 * stays inside its own passage. A passage shown from the Bible tab continues
 * into the neighbouring verse of the Bible when its own slides run out.
 */
async function remoteScriptureStep(direction) {
  const synced = await ensureBibleDesignerSyncedToLive();
  if (!synced) return false;
  const { message, scheduled, presentation } = synced;
  const slides = presentation?.slides || [];
  const activeId =
    message.resolvedUnit?.slideId || message.slideId || bibleDesignerState.currentSlideId;
  const found = slides.findIndex((slide) => slide.slideId === activeId);
  const target = slides[(found >= 0 ? found : 0) + direction];
  if (target) return selectScriptureResolvedSlide(bibleDesignerState, presentation, target.slideId);
  if (scheduled) return false;
  const generation = biblePurgeGeneration;
  const stillLive = () => generation === biblePurgeGeneration &&
    message === lastAudienceBibleTextMessage && isBiblePresentationActive();
  const next = await adjacentBibleVerseEntry(
    { ...bibleDesignerState, selectedVerses: selectedBibleVerseNumbers() },
    direction,
    bibleAPI,
    stillLive,
  );
  if (!next || !stillLive()) return false;
  await applyRemoteBibleEntry(next, stillLive, { preserveLive: true });
  if (!stillLive()) return false;
  return performShowBibleTextNow({ isCurrent: stillLive, followLive: true });
}

async function remoteScriptureListSlides(item = null) {
  let message;
  let activeSlideId = null;
  let title = "";
  if (item) {
    const stillCurrent = remoteScriptureItemGuard(item);
    const entry = item.bible?.text ? item.bible : await resolvedBibleEntryForItem(item, { requireLookup: true });
    if (!entry?.text || !stillCurrent()) return null;
    message = buildBibleTextMessage(entry, { look: SCRIPTURE_LOOK_FULLSCREEN });
    activeSlideId = entry.currentSlideId || message.resolvedPresentation?.navigation?.activeSlideId || null;
    title = queueItemStageLabel(item) || entry.reference || item.name || "Scripture";
  } else {
    message = lastAudienceBibleTextMessage;
    if (!isBiblePresentationActive() || !message) return null;
    activeSlideId =
      message.resolvedUnit?.slideId ||
      message.slideId ||
      message.resolvedPresentation?.navigation?.activeSlideId ||
      null;
    title = message.reference ? `${message.reference}${message.version ? ` (${message.version})` : ""}` : "Scripture";
  }
  const presentation = message.resolvedPresentation;
  const slides = Array.isArray(presentation?.slides) ? presentation.slides : [];
  const found = activeSlideId ? slides.findIndex((slide) => slide?.slideId === activeSlideId) : -1;
  const activeIndex = found >= 0 ? found : 0;
  return {
    kind: "scripture",
    title,
    credit: message.attributionText,
    requiresAttribution: message.requiresAttribution,
    activeIndex,
    count: slides.length,
    unloaded: false,
    slides: slides.map((slide, index) => ({
      index,
      label: slide?.referenceText || `Verse ${index + 1}`,
      kind: "scripture",
      text: typeof slide?.bodyText === "string" ? slide.bodyText : "",
    })),
    ...(message?.attribution?.viewId && slides.length > 0
      ? {
          usage: {
            version: String(message.version || ""),
            viewId: String(message.attribution.viewId),
            reference: String(message.reference || message.referenceText || title || "").trim(),
          },
        }
      : {}),
  };
}

async function remoteScriptureSelectSlide(targetIndex, { item = null, isLive = false } = {}) {
  if (!Number.isSafeInteger(targetIndex) || targetIndex < 0) {
    return { ok: false, code: "no_more" };
  }
  if (!isLive) {
    if (!item) return { ok: false, code: "not_found" };
    const stillCurrent = remoteScriptureItemGuard(item);
    const entry = item.bible?.text ? item.bible : await resolvedBibleEntryForItem(item, { requireLookup: true });
    if (!entry?.text || !stillCurrent()) return { ok: false, code: "unavailable" };
    const presentation = buildBibleTextMessage(entry, {
      look: SCRIPTURE_LOOK_FULLSCREEN,
    }).resolvedPresentation;
    const slides = presentation?.slides || [];
    if (targetIndex >= slides.length) return { ok: false, code: "no_more" };
    item.bible = { ...entry, currentSlideId: slides[targetIndex].slideId };
    return { ok: true };
  }
  const synced = await ensureBibleDesignerSyncedToLive();
  if (!synced) return { ok: false, code: "not_live" };
  const slides = synced.presentation?.slides || [];
  if (targetIndex >= slides.length) return { ok: false, code: "no_more" };
  const ok = await selectScriptureResolvedSlide(
    bibleDesignerState,
    synced.presentation,
    slides[targetIndex].slideId,
  );
  return ok ? { ok: true } : { ok: false, code: "unavailable" };
}

// A queue item can be moved, edited in place or removed while its text loads.
function remoteScriptureItemGuard(item) {
  const generation = biblePurgeGeneration;
  const { bible, path } = item;
  const { reference, version } = bible || {};
  return () => generation === biblePurgeGeneration && mediaQueue.includes(item) &&
    item.path === path && item.bible === bible && bible?.reference === reference && bible?.version === version;
}

export {
  BIBLE_RECENT_LIMIT,
  BIBLE_RECENT_STORAGE_KEY,
  BIBLE_VERSE_DRAG_MIME,
  DEFAULT_BIBLE_VERSION,
  LAST_BIBLE_VERSION_SETTING_KEY,
  addEachSelectedBibleVerseToSchedule,
  addSelectedBibleVersesToSchedule,
  advanceBibleDesignerToNextVerse,
  advanceBibleLowerThirdCursor,
  advanceToNextScheduledBibleText,
  applyBibleBackgroundToAllProjectText,
  applyBibleFontSizeToAllProjectText,
  applyBibleFontToAllProjectText,
  applyBiblePreview,
  applyBibleReferenceSuggestion,
  applyRememberedBibleVersion,
  applyBibleSearchResult,
  applyBibleStylePayloadToEntry,
  applyBibleStyleToCurrentText,
  applyBibleStyleToScheduledText,
  applyBibleTextColorToAllProjectText,
  applySelectedBibleVersePreview,
  beginScriptureTake,
  bibleAttributionFooterText,
  bibleAttributionForResult,
  bibleAttributionForVersion,
  bibleAttributionText,
  bibleAutosizeGroupScope,
  bibleBackgroundDisplayName,
  bibleCurrentStylePayload,
  bibleDesignerState,
  bibleEntryForSingleVerse,
  bibleEntryForVerseRows,
  bibleEntryFromSelectedVerses,
  bibleEntryFromVerseDragPayload,
  bibleEntryMatchesQueueItem,
  bibleEntryMatchesQueueItemShallow,
  bibleEntryTextForVerseRows,
  bibleEntryWithLookupText,
  bibleEntryWithShowNowStyle,
  bibleLowerThirdBarBackgroundDisplayName,
  bibleLowerThirdCueKey,
  bibleLowerThirdPreviewSourceKey,
  biblePreviewMirrorsLiveOutput,
  biblePreviewRenderToken,
  bibleQueueItemBaseEntry,
  bibleQueueItemDisplayNames,
  bibleRecentScriptures,
  bibleReferenceAllBooks,
  bibleReferenceSuggestionsForInput,
  bibleSearchResultKey,
  bibleSearchScopeVersion,
  bibleSearchState,
  bibleSearchTimer,
  bibleSelectedVersesForEntry,
  bibleStyleDirtyState,
  bibleVerseDragPayload,
  bibleVerseDragPayloadFromDataTransfer,
  bibleVerseListRequestId,
  bibleVerseNumberIsSelected,
  bibleVersePreviewTimer,
  bibleVerseRowsForEntry,
  bibleVerseSelection,
  bibleVersionIsInstalled,
  bibleVersionMetadata,
  bibleVersionMetadataByKey,
  browseCurrentBibleChapter,
  browseFromBibleSearchResult,
  buildBibleLowerThirdOutputMessage,
  buildBibleTextMessage,
  buildBibleVerseDragPayload,
  cancelBibleVersePreviewSync,
  centerBibleVerseRowInList,
  changeBibleLowerThirdSegment,
  cleanBibleVerseTextForDisplay,
  clearBibleSearchTimer,
  clearBibleStyleDirtyState,
  clearBibleVerseDragVisualState,
  clearLiveBibleText,
  clearRecentScriptures,
  closeBibleLowerThirdOutput,
  collapseBibleDisplayLineWhitespace,
  commitBibleDesignerRenderState,
  confirmScriptureTake,
  currentBibleEditorTargetIndex,
  currentBibleEditorTargetItem,
  currentBibleQueueEntry,
  currentBibleScheduleOutputSize,
  currentBibleTextOnlyEntry,
  ensureBibleLowerThirdOutput,
  ensureBibleTextContextMenu,
  ensureRecentScriptureContextMenu,
  ensureScheduleBibleContextMenu,
  ensureScriptureScheduleItemId,
  fallbackUnavailableBibleTranslationsOnLoad,
  findNextScheduledBibleTextIndex,
  firstBibleReferenceForVersion,
  hideBibleReferenceSuggestions,
  hideBibleTextContextMenu,
  hideRecentScriptureContextMenu,
  hideScheduleBibleContextMenu,
  hydrateBibleEntryStyle,
  insertBibleInSchedule,
  isBibleEditorShowOnlyTextMode,
  isBibleEditorTargetLiveItem,
  isBiblePresentationActive,
  isBibleReferenceSuggestionsOpen,
  isBibleShowNowLiveMode,
  isBibleWorkspaceVisible,
  isPresentationActiveForBibleLowerThird,
  isScheduledBiblePresentationActive,
  isScripturePresentationLive,
  jumpBibleReferenceToBrowser,
  liveBibleAudienceTextMessageForClear,
  loadBibleEntryIntoEditor,
  loadBibleVersionMetadataFromSidecar,
  loadRecentScriptures,
  lookupBibleReference,
  nextBibleVerseEntryFromDesigner,
  normalizeBibleReferenceInput,
  normalizeBibleScheduleEntryGroup,
  normalizeBibleVerseDragPayload,
  normalizeBibleVersionMetadata,
  normalizeProjectScriptureOverrides,
  normalizedProjectBibleSelectedVerses,
  normalizedProjectBibleVersion,
  openBibleWorkspaceFromButton,
  openRecentScripture,
  overridesFromProjectScriptureText,
  parseBibleQueuePath,
  persistBibleLowerThirdCueState,
  persistBibleVersion,
  persistRecentScriptures,
  positionBibleReferenceSuggestionsOverlay,
  presentBibleSelectionFromDoubleClick,
  projectBibleQueueName,
  projectBibleReferenceEntryForQueueItem,
  projectBibleReferenceOnlyEntry,
  projectScriptureOverrides,
  projectScriptureTextFromOverrides,
  queueEntriesForBibleScheduleEntry,
  queueEntriesForBibleVerseDragPayload,
  queueEntryFromBibleEntry,
  readStoredBibleVersion,
  reconcileBibleBrowseView,
  referenceForBibleVerseNumbers,
  referenceForSelectedBibleVerses,
  refreshBibleBrowser,
  refreshBibleLookupPreview,
  rememberRecentScripture,
  remoteBibleBooks,
  remoteBibleChapter,
  remoteBiblePresent,
  remoteBibleVersions,
  remoteScriptureListSlides,
  remoteScriptureSelectSlide,
  remoteScriptureStep,
  renderBibleLowerThirdCueList,
  renderBibleReferenceSuggestions,
  renderBibleSearchPlaceholder,
  renderBibleSearchResults,
  renderBibleSlideNavigator,
  renderBibleVerseList,
  renderRecentScriptures,
  reportVisibleBibleWorkspaceUsage,
  chooseBibleVersion,
  resolveBibleQueueItemEntry,
  resolveBibleQueueItemEntryShallow,
  resolveStoredBibleVersion,
  resolvedBibleEntryForItem,
  resolvedBibleStyleDefaults,
  restoreBibleVersionFromSettings,
  restoreLiveBibleText,
  runBibleSearch,
  saveBibleTextLayoutDefaults,
  scheduleBibleSearch,
  scheduleSelectedBibleVersePreview,
  scheduledBibleItemHasMultipleVerses,
  scriptureCursorFromPresentation,
  scripturePresentation,
  scripturePresentationSource,
  scrollBibleViewerToCurrentVerse,
  selectBibleReferenceForVersion,
  selectFirstBibleReferenceForVersion,
  selectScriptureResolvedSlide,
  selectedBibleVerseNumbers,
  sendBibleLowerThirdTextMessage,
  sendBibleLowerThirdTextToOutput,
  sendBibleTextToOutput,
  setBibleDesignerVersion,
  setBibleLowerThirdSegmentIndex,
  setBibleNavigatorMode,
  setBiblePreviewText,
  setBibleSearchStatus,
  setBibleStyleEditorVisible,
  setBibleVerseSelectionFromEntry,
  setBibleVersionMetadata,
  showBibleTextContextMenu,
  installBibleVerseNavigation,
  showBibleTextNow,
  showCuedBibleLowerThird,
  showRecentScriptureContextMenu,
  showScheduleBibleContextMenu,
  slipstreamBiblePresentation,
  splitScheduledBiblePassageIntoVerses,
  syncActiveScheduledBiblePresentation,
  syncBibleBackgroundLabel,
  syncBibleDesignerStateToPreviewedQueueItem,
  syncBibleLookControls,
  syncBibleLowerThirdBarBackgroundLabel,
  syncBibleOperatorPreviewState,
  syncBibleSearchControlsFromState,
  syncBibleSearchResultActiveState,
  syncBibleSelectorsFromState,
  syncBibleStateFromControls,
  syncBibleStyleControlsFromState,
  syncBibleVerseListSelection,
  syncBibleVersionAttributionDisplay,
  syncLiveBibleAudienceForLowerThirdCue,
  syncLiveBiblePresentation,
  syncShowNowBiblePresentation,
  updateBibleReferenceSuggestionActiveState,
  waitForBibleLowerThirdFonts,
};
