import {
  createResolvedPresentation,
  resolvedLayoutKey,
  stableValueHash,
} from "./resolved-presentation.mjs";
import { resolveSongArrangement } from "./song-arrangement.mjs";
import { chunkSongSection } from "./song-chunking.mjs";
import {
  domTextMeasurement,
  themeTextSafeMargins,
  waitForTextFonts,
} from "./text-measure.mjs";

export const SONG_SLIDE_RESOLVER_VERSION = 4;
const resolvedSongCache = new Map();
const MAX_CACHE_ENTRIES = 100;

function clone(value) {
  if (value == null) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function cacheSet(key, value) {
  if (resolvedSongCache.has(key)) resolvedSongCache.delete(key);
  resolvedSongCache.set(key, clone(value));
  while (resolvedSongCache.size > MAX_CACHE_ENTRIES) {
    resolvedSongCache.delete(resolvedSongCache.keys().next().value);
  }
}

export function clearResolvedSongCache() {
  resolvedSongCache.clear();
}

function isEasyWorshipImportedSong(song) {
  const extra = song?.metadata?.extra;
  return Boolean(extra && typeof extra === "object" && extra.easyworship && typeof extra.easyworship === "object");
}

function segmentUsingSongTheme(segment) {
  if (!segment || typeof segment !== "object" || !segment.style || typeof segment.style !== "object") return segment;
  if (Object.prototype.hasOwnProperty.call(segment.style, "fontSizePt")) {
    const next = { ...segment };
    delete next.style;
    return next;
  }
  const style = { ...segment.style };
  delete style.fontFamily;
  delete style.color;
  delete style.backgroundColor;
  if (Object.keys(style).length === 0) {
    const next = { ...segment };
    delete next.style;
    return next;
  }
  return { ...segment, style };
}

function lyricBlocksUsingSongTheme(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((block) => {
    if (!block || typeof block !== "object") return block;
    const next = { ...block };
    delete next.align;
    delete next.paragraphStyle;
    if (next.primary && Array.isArray(next.primary.segments)) {
      next.primary = {
        ...next.primary,
        segments: next.primary.segments.map(segmentUsingSongTheme),
      };
    }
    if (Array.isArray(next.translations)) {
      next.translations = next.translations.map((run) => (
        run && Array.isArray(run.segments)
          ? { ...run, segments: run.segments.map(segmentUsingSongTheme) }
          : run
      ));
    }
    return next;
  });
}

function slideObjectsUsingSongTheme(objects) {
  return objects.map((object) => {
    if (!object || typeof object !== "object" || !Array.isArray(object.blocks)) return object;
    return { ...object, blocks: lyricBlocksUsingSongTheme(object.blocks) };
  });
}

// EasyWorship's RTF is a document layout: point size, font, paragraph
// metrics, and authored slide breaks. An EMS theme is a presentation:
// one font, one frame, and slides that fit that font. Painting the
// document metrics on the theme, or shrinking the theme font to preserve
// an EasyWorship slide, uses both models on the same output. The saved
// song keeps the RTF and explicitPageBoundaries. Presentation uses the theme.
function emsThemePresentation(song, options, typography) {
  if (!isEasyWorshipImportedSong(song) || options.chunking) {
    return { options, typography };
  }
  return {
    options: {
      ...options,
      chunking: { mode: "autoFit", avoidOrphans: true, spacerBreaks: true },
    },
    // Split when the theme font does not fit. Do not shrink it to the
    // minimum just to keep a source slide on one screen.
    typography: { ...typography, autosizeMode: "none" },
  };
}

/** EasyWorship RTF metrics stay stored on the song. Presentation uses the EMS theme. */
export function themeLyricBlocks(song, blocks) {
  if (!isEasyWorshipImportedSong(song)) return Array.isArray(blocks) ? blocks : [];
  return lyricBlocksUsingSongTheme(blocks);
}

export function themeSlideObjects(song, objects) {
  if (!isEasyWorshipImportedSong(song) || !Array.isArray(objects)) return Array.isArray(objects) ? objects : [];
  return slideObjectsUsingSongTheme(objects);
}

function sectionUsingSongTheme(song, section) {
  if (!isEasyWorshipImportedSong(song) || !section || typeof section !== "object") return section;
  const next = { ...section, blocks: lyricBlocksUsingSongTheme(section.blocks) };
  if (Array.isArray(section.slideObjects)) next.slideObjects = slideObjectsUsingSongTheme(section.slideObjects);
  if (Array.isArray(section.slideTextObjects)) next.slideTextObjects = slideObjectsUsingSongTheme(section.slideTextObjects);
  return next;
}

export function resolvedSongCacheStats() {
  return { entries: resolvedSongCache.size, maxEntries: MAX_CACHE_ENTRIES };
}

function selectedActiveSlideId(slides, options = {}) {
  if (options.activeSlideId && slides.some((slide) => slide.slideId === options.activeSlideId)) {
    return options.activeSlideId;
  }
  const sequenceEntryId =
    options.sequenceEntryId ||
    options.currentSequenceEntryId ||
    options.render?.currentSequenceEntryId;
  if (sequenceEntryId) {
    const slide = slides.find((entry) => entry.sequenceEntryId === sequenceEntryId);
    if (slide) return slide.slideId;
  }
  const sectionId =
    options.sectionId ||
    options.currentSectionId ||
    options.render?.currentSectionId;
  if (sectionId) {
    const slide = slides.find((entry) => entry.sectionId === sectionId);
    if (slide) return slide.slideId;
  }
  return slides[0]?.slideId || null;
}

function slideObjectsForChunk(slideObjects, chunkBlocks) {
  const blockIds = new Set(
    (Array.isArray(chunkBlocks) ? chunkBlocks : [])
      .map((block) => block?.id)
      .filter((id) => typeof id === "string" && id.length > 0),
  );
  return (Array.isArray(slideObjects) ? slideObjects : []).flatMap((object) => {
    if (!object || object.kind === "image" || object.kind === "shape") {
      return object ? [clone(object)] : [];
    }
    if (!Array.isArray(object.blocks)) return [clone(object)];
    const blocks = object.blocks.filter((block) => blockIds.has(block?.id));
    return blocks.length > 0 ? [{ ...clone(object), blocks: clone(blocks) }] : [];
  });
}

function copyrightForSlide(song, options, index) {
  const placement = options.copyrightPlacement || options.render?.copyrightPlacement || "firstSlide";
  if (placement === "none") return "";
  if (placement === "firstSlide" && index !== 0) return "";
  if (typeof options.copyrightText === "string") return options.copyrightText;
  const metadata = song?.metadata || {};
  const parts = [];
  if (Array.isArray(metadata.authors) && metadata.authors.length > 0) {
    parts.push(metadata.authors.join(", "));
  }
  if (metadata.copyright) parts.push(String(metadata.copyright));
  if (metadata.ccliNumber) parts.push(`CCLI #${metadata.ccliNumber}`);
  if (metadata.oneLicense) parts.push(`OneLicense #${metadata.oneLicense}`);
  return parts.join("\n");
}

export function resolveSongSlides(song, options = {}) {
  if (
    !options.measure &&
    !options.measureAt &&
    options.documentRef !== null &&
    (options.documentRef || globalThis.document)?.body &&
    (options.documentRef || globalThis.document)?.fonts?.status === "loaded"
  ) {
    const documentRef = options.documentRef || globalThis.document;
    options = {
      ...options,
      measurementMode: "dom",
      measureAt: (text, fontSize, bounds, style) =>
        domTextMeasurement(text, fontSize, bounds, style, { documentRef }),
    };
  }
  const arrangement = resolveSongArrangement(song, {
    arrangementId: options.arrangementId,
    sequence: options.sequenceEntries,
  });
  const target = {
    outputRole: options.outputRole || options.target?.outputRole || "audience",
    outputSize: options.outputSize || options.target?.outputSize,
  };
  const typographySource =
    options.typography ||
    options.resolvedTheme?.textContainer?.typography ||
    options.render ||
    song?.defaultRender ||
    {};
  const typography = {
    fontFamily: typographySource.fontFamily,
    fontWeight: typographySource.fontWeight,
    fontStyle: typographySource.fontStyle,
    fontSize: typographySource.fontSize,
    minFontSize: typographySource.minFontSize,
    lineHeight: typographySource.lineHeight,
    letterSpacing: typographySource.letterSpacing,
    autosizeMode: typographySource.autosizeMode,
    direction: typographySource.direction,
    maxLines: typographySource.maxLines,
  };
  const themePresentation = emsThemePresentation(song, options, typography);
  options = themePresentation.options;
  const presentationTypography = themePresentation.typography;
  const sourceRevision = options.sourceRevision || stableValueHash({
    resolverVersion: SONG_SLIDE_RESOLVER_VERSION,
    song,
    arrangementId: arrangement.arrangementId,
    sequenceEntries: options.sequenceEntries || null,
  });
  const layoutKey = resolvedLayoutKey({
    content: { sourceRevision, arrangementId: arrangement.arrangementId },
    target,
    resolvedTheme: options.resolvedTheme,
    typography: presentationTypography,
    presentation: {
      defaultChunking: song?.presentation?.defaultChunking,
      manualBreaks: song?.presentation?.manualBreaks,
      overrides: options.chunking,
      safeMargins: options.safeMargins || null,
      extraHeight: options.extraHeight ?? null,
      optionManualBreaks: options.manualBreaks || null,
      copyrightPlacement: options.copyrightPlacement || null,
      copyrightText: options.copyrightText || null,
      sequenceEntries: options.sequenceEntries || null,
      measurementMode:
        options.measurementMode ||
        options.measurementKey ||
        (options.measureAt ? "injected" : options.measure ? "custom" : "heuristic"),
      resolverVersion: SONG_SLIDE_RESOLVER_VERSION,
    },
  });
  const cached = options.cache !== false ? resolvedSongCache.get(layoutKey) : null;
  let slides;
  if (cached) {
    slides = clone(cached);
  } else {
    slides = [];
    for (const occurrence of arrangement.enabledEntries) {
      const section = sectionUsingSongTheme(song, occurrence.section);
      const chunks = chunkSongSection(song, section, {
        ...options,
        typography: presentationTypography,
        outputSize: target.outputSize,
        safeMargins:
          options.safeMargins ||
          themeTextSafeMargins(
            options.resolvedTheme,
            options.outputSize || options.target?.outputSize,
          ),
      });
      chunks.forEach((chunk, chunkIndex) => {
        slides.push({
          slideId: `${occurrence.sequenceEntryId}:${chunkIndex}`,
          sequenceEntryId: occurrence.sequenceEntryId,
          sectionId: occurrence.sectionId,
          sequenceIndex: occurrence.sequenceIndex,
          occurrenceIndex: occurrence.occurrenceIndex,
          chunkIndex,
          sectionLabel: occurrence.section?.label || "",
          sectionKind: occurrence.section?.kind || "verse",
          blocks: clone(chunk.blocks),
          bodyText: chunk.bodyText,
          referenceText: "",
          attributionText: "",
          manualBreak: chunk.manualBreak === true,
          sourceBlockStart: chunk.sourceBlockStart,
          sourceBlockEnd: chunk.sourceBlockEnd,
          layout: chunk.layout,
          ...(Array.isArray(section?.slideObjects)
            ? {
                slideObjects: slideObjectsForChunk(
                  section.slideObjects,
                  chunk.blocks,
                ),
              }
            : {}),
        });
      });
    }
    slides = slides.map((slide, index) => ({
      ...slide,
      copyrightText: copyrightForSlide(song, options, index),
    }));
    if (options.cache !== false) cacheSet(layoutKey, slides);
  }
  const activeSlideId = selectedActiveSlideId(slides, options);
  return createResolvedPresentation({
    contentKind: "song",
    source: {
      id: String(song?.id || "song"),
      revision: sourceRevision,
      arrangementId: arrangement.arrangementId,
    },
    slides,
    target,
    resolvedTheme: options.resolvedTheme,
    layoutKey,
    activeSlideId,
    warnings: slides.some((slide) => slide.layout?.overflow)
      ? ["One or more song slides overflow at minimum font size"]
      : [],
  });
}

export async function resolveSongSlidesAfterFonts(song, options = {}) {
  const typography =
    options.typography ||
    options.resolvedTheme?.textContainer?.typography ||
    options.render ||
    song?.defaultRender ||
    {};
  await waitForTextFonts([typography.fontFamily], {
    documentRef: options.documentRef || globalThis.document,
    sample: song?.title || "EMS",
    fontSize: typography.fontSize,
  });
  return resolveSongSlides(song, {
    ...options,
    measurementMode: "dom",
    measureAt:
      options.measureAt ||
      ((text, fontSize, bounds, style) =>
        domTextMeasurement(text, fontSize, bounds, style, {
          documentRef: options.documentRef || globalThis.document,
        })),
  });
}
