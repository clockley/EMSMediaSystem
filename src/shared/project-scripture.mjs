import {
  bibleStyleSnapshot,
  normalizeScriptureAutosizeMode,
  normalizeScriptureFontSize,
  normalizeScriptureLook,
  normalizeScriptureMinFontSize,
  SCRIPTURE_FONT_FAMILY,
  SCRIPTURE_MIN_BODY_FONT_SIZE,
} from "./app-bible-scripture-render.mjs";

function text(value) {
  return typeof value === "string" ? value : "";
}

// Both project snapshots and archive records are reference-only. Use the
// renderer's style allowlist so cue styling survives without saving verse text,
// lookup metadata, or asset IDs from another archive.
export function scriptureCueStyle(entry, defaults = {}) {
  const source = entry ?? {};
  const style = {
    fontFamily: SCRIPTURE_FONT_FAMILY,
    autoSplit: true,
    color: "#ffffff",
    backgroundColor: "#000000",
    backgroundPath: "",
    lowerThirdColor: "#ffffff",
    lowerThirdChromaKeyColor: "#00ff00",
    ...bibleStyleSnapshot(defaults),
    ...bibleStyleSnapshot(source),
  };
  return {
    ...style,
    autosizeMode: normalizeScriptureAutosizeMode(source.autosizeMode || defaults.autosizeMode),
    minFontSize: normalizeScriptureMinFontSize(
      Number.isFinite(source.minFontSize) ? source.minFontSize : style.minFontSize ?? SCRIPTURE_MIN_BODY_FONT_SIZE,
      style.fontSize,
    ),
    autosizeGroupFontSize: Number.isFinite(source.autosizeGroupFontSize)
      ? normalizeScriptureFontSize(source.autosizeGroupFontSize)
      : undefined,
    autosizeGroupScope: text(source.autosizeGroupScope),
    look: normalizeScriptureLook(source.look || defaults.look),
  };
}

export function normalizeProjectScriptureOverrides(overrides) {
  const source = overrides && typeof overrides === "object" ? overrides : {};
  const fontSize = Number.isFinite(source.fontSize) ? source.fontSize : undefined;
  return {
    fontFamily: text(source.fontFamily),
    fontSize,
    autosizeMode: text(source.autosizeMode) ? normalizeScriptureAutosizeMode(source.autosizeMode) : "",
    minFontSize: Number.isFinite(source.minFontSize)
      ? normalizeScriptureMinFontSize(source.minFontSize, fontSize)
      : undefined,
    autoSplit: typeof source.autoSplit === "boolean" ? source.autoSplit : undefined,
    color: text(source.color),
    backgroundColor: text(source.backgroundColor),
    backgroundPath: text(source.backgroundPath),
    lowerThirdColor: text(source.lowerThirdColor),
    lowerThirdChromaKeyColor: text(source.lowerThirdChromaKeyColor),
    lowerThirdFontFamily: text(source.lowerThirdFontFamily),
    lowerThirdFontSize: Number.isFinite(source.lowerThirdFontSize) ? source.lowerThirdFontSize : undefined,
    lowerThirdBarBackgroundColor: text(source.lowerThirdBarBackgroundColor),
    lowerThirdBarBackgroundPath: text(source.lowerThirdBarBackgroundPath),
  };
}

// Newer projects store the presentation directly. Fall back to the legacy
// theme per field, without replacing explicit empty strings or false.
export function overridesFromProjectScriptureText(scripture) {
  const presentation = scripture?.presentation ?? {};
  const theme = scripture?.themeOverrides;
  const typography = theme?.textContainer?.typography ?? {};
  return normalizeProjectScriptureOverrides({
    fontFamily: typeof presentation.fontFamily === "string" ? presentation.fontFamily : typography.fontFamily,
    fontSize: Number.isFinite(presentation.fontSize) ? presentation.fontSize : typography.fontSize,
    autosizeMode: typeof presentation.autosizeMode === "string" ? presentation.autosizeMode : typography.autosizeMode,
    minFontSize: Number.isFinite(presentation.minFontSize) ? presentation.minFontSize : typography.minFontSize,
    autoSplit: typeof presentation.autoSplit === "boolean" ? presentation.autoSplit : typography.autoSplit,
    color: typeof presentation.textColor === "string" ? presentation.textColor : typography.fontColor,
    backgroundColor: typeof presentation.backgroundColor === "string"
      ? presentation.backgroundColor
      : theme?.background?.color,
    backgroundPath: presentation.backgroundPath,
    lowerThirdColor: presentation.lowerThirdTextColor,
    lowerThirdChromaKeyColor: presentation.lowerThirdChromaKeyColor,
    lowerThirdFontFamily: presentation.lowerThirdFontFamily,
    lowerThirdFontSize: presentation.lowerThirdFontSize,
    lowerThirdBarBackgroundColor: presentation.lowerThirdBarBackgroundColor,
    lowerThirdBarBackgroundPath: presentation.lowerThirdBarBackgroundPath,
  });
}

export function projectScriptureTextFromOverrides(overrides) {
  const normalized = normalizeProjectScriptureOverrides(overrides);
  if (Object.values(normalized).every(value => value === "" || value === undefined)) {
    return undefined;
  }
  const typography = {
    fontFamily: normalized.fontFamily || undefined,
    fontSize: normalized.fontSize,
    autosizeMode: normalized.autosizeMode || undefined,
    minFontSize: normalized.minFontSize,
    autoSplit: normalized.autoSplit,
  };
  const color = normalized.color || undefined;
  const backgroundColor = normalized.backgroundColor || undefined;
  return {
    appliesTo: "scripture",
    themeOverrides: {
      textContainer: { typography: { ...typography, fontColor: color } },
      background: { color: backgroundColor },
    },
    presentation: {
      ...typography,
      textColor: color,
      backgroundColor,
      backgroundPath: normalized.backgroundPath,
      lowerThirdTextColor: normalized.lowerThirdColor || undefined,
      lowerThirdChromaKeyColor: normalized.lowerThirdChromaKeyColor || undefined,
      lowerThirdFontFamily: normalized.lowerThirdFontFamily || undefined,
      lowerThirdFontSize: normalized.lowerThirdFontSize,
      lowerThirdBarBackgroundColor: normalized.lowerThirdBarBackgroundColor || undefined,
      lowerThirdBarBackgroundPath: normalized.lowerThirdBarBackgroundPath,
      lowerThirdBarBackgroundAssetId: undefined,
    },
  };
}
