/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/
import {
  createEmsMediaLruCache,
  isEmsMediaEligiblePath,
  isEmsMediaUrl,
  localPathFromFileUrl,
} from "./ems-media-url.mjs";

export const imageRegex = /\.(bmp|gif|jpe?g|png|webp|svg|ico)$/i;
export const pptxRegex = /\.pptx?$/i;
export const bibleUriPrefix = "bible://";
export const QUEUE_START_END_GUARD_SECONDS = 0.25;
export const SLIDE_TRANSITION_INHERIT = "inherit";
export const SLIDE_TRANSITION_NONE = "none";
export const SLIDE_TRANSITION_FADE = "fade";
export const SLIDE_TRANSITION_SLIDE_LEFT = "slide-left";
export const SLIDE_TRANSITION_SLIDE_RIGHT = "slide-right";
export const SLIDE_TRANSITION_ZOOM = "zoom";
export const SLIDE_TRANSITION_EASING_LINEAR = "linear";
export const SLIDE_TRANSITION_EASING_IN = "ease-in";
export const SLIDE_TRANSITION_EASING_OUT = "ease-out";
export const SLIDE_TRANSITION_EASING_IN_OUT = "ease-in-out";
export const DEFAULT_SLIDE_TRANSITION_EASING = SLIDE_TRANSITION_EASING_IN_OUT;
export const DEFAULT_SLIDE_TRANSITION_RAMP = 0.5;
export const DEFAULT_SLIDE_TRANSITION_DURATION_MS = 350;
export const OPTIONS_SLIDE_TRANSITION_DURATION_MS = 500;
export const TRANSITION_GROUP_IN = "in";
export const TRANSITION_GROUP_BLACK = "black";
export const TRANSITION_GROUP_LOGO = "logo";
export const TRANSITION_GROUP_CLEAR = "clear";
export const DEFAULT_SLIDE_TRANSITION = Object.freeze({
  effect: SLIDE_TRANSITION_FADE,
  durationMs: DEFAULT_SLIDE_TRANSITION_DURATION_MS,
});
// Keep live appearance edits on a consistent half-second fade.
export const OPTIONS_SLIDE_TRANSITION = Object.freeze({
  effect: SLIDE_TRANSITION_FADE,
  durationMs: OPTIONS_SLIDE_TRANSITION_DURATION_MS,
});
export const DEFAULT_ITEM_SLIDE_TRANSITION = Object.freeze({
  effect: SLIDE_TRANSITION_INHERIT,
  durationMs: DEFAULT_SLIDE_TRANSITION_DURATION_MS,
});

/** Keep a lower-third output window keyed while removing every visible layer. */
export function lowerThirdKeyOnlyMessage(message = {}, fallbackKeyColor = "#00ff00") {
  const chromaKeyColor = message.chromaKeyColor || message.backgroundColor || fallbackKeyColor;
  return {
    ...message,
    clearLowerThird: true,
    blocks: [],
    slideObjects: [],
    slideTextObjects: [],
    text: "",
    bodyText: "",
    fullBodyText: "",
    referenceText: "",
    attributionText: "",
    copyrightText: "",
    lowerThirdSegments: [],
    lowerThirdSegmentIndex: 0,
    lowerThirdSegmentCount: 0,
    lowerThirdBarBackgroundColor: "transparent",
    lowerThirdBarBackgroundPath: "",
    lowerThirdBarBackgroundImage: "",
    lowerThirdBarBackgroundVideo: "",
    backgroundColor: chromaKeyColor,
    chromaKeyColor,
    backgroundImage: "",
    backgroundVideo: "",
    backgroundPath: "",
    outputRole: "lower-third",
    transition: { effect: "none", durationMs: 0 },
  };
}
export const SLIDE_TRANSITION_EFFECT_LABELS = Object.freeze({
  [SLIDE_TRANSITION_INHERIT]: "Use Global",
  [SLIDE_TRANSITION_NONE]: "Off",
  [SLIDE_TRANSITION_FADE]: "Fade",
  "motion-blur": "Motion Blur",
  "glass-shatter": "Glass Shatter",
  "water-ripple": "Water Ripple",
  [SLIDE_TRANSITION_SLIDE_LEFT]: "Push Left",
  [SLIDE_TRANSITION_SLIDE_RIGHT]: "Push Right",
  "slide-up": "Push Up",
  "slide-down": "Push Down",
  "wipe-left": "Wipe Left",
  "wipe-right": "Wipe Right",
  "wipe-up": "Wipe Up",
  "wipe-down": "Wipe Down",
  "fade-through-black": "Fade Through Black",
  dissolve: "Dissolve",
  "luminance-dissolve": "Luminance Dissolve",
  [SLIDE_TRANSITION_ZOOM]: "Zoom",
});
const slideTransitionEasings = new Set([
  SLIDE_TRANSITION_EASING_LINEAR,
  SLIDE_TRANSITION_EASING_IN,
  SLIDE_TRANSITION_EASING_OUT,
  SLIDE_TRANSITION_EASING_IN_OUT,
]);

function clampSlideTransitionDuration(value, fallback = DEFAULT_SLIDE_TRANSITION_DURATION_MS) {
  const numeric = Number(value);
  const resolved = Number.isFinite(numeric) ? numeric : fallback;
  return Math.max(0, Math.min(3000, Math.round(resolved)));
}

function normalizeSlideTransitionEffectName(raw) {
  const token = String(raw || "").trim().toLowerCase();
  if (token === "global") return SLIDE_TRANSITION_INHERIT;
  if (token === "crossfade") return SLIDE_TRANSITION_FADE;
  if (token === "cut") return SLIDE_TRANSITION_NONE;
  return token;
}

function normalizeSlideTransitionEasing(value) {
  const token = String(value || "").trim().toLowerCase();
  if (token === "easein" || token === "in") return SLIDE_TRANSITION_EASING_IN;
  if (token === "easeout" || token === "out") return SLIDE_TRANSITION_EASING_OUT;
  if (token === "easeinout" || token === "in-out" || token === "smooth") {
    return SLIDE_TRANSITION_EASING_IN_OUT;
  }
  return slideTransitionEasings.has(token) ? token : undefined;
}

function normalizeSlideTransitionRamp(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  return Math.max(0, Math.min(1, numeric));
}

function formatNormalizedSlideTransition({
  effect,
  durationMs,
  easing,
  ramp,
  mirrorEasing,
  lockBackground,
}) {
  const result = { effect, durationMs };
  if (easing && easing !== DEFAULT_SLIDE_TRANSITION_EASING) result.easing = easing;
  if (ramp !== undefined && ramp !== DEFAULT_SLIDE_TRANSITION_RAMP) result.ramp = ramp;
  if (mirrorEasing === true) result.mirrorEasing = true;
  if (lockBackground === true) result.lockBackground = true;
  return result;
}

export function normalizeSlideTransition(transition = {}, opts = {}) {
  const allowInherit = opts.allowInherit === true;
  const source =
    typeof transition === "string"
      ? { effect: transition }
      : transition && typeof transition === "object"
        ? transition
        : {};
  let effect = normalizeSlideTransitionEffectName(source.effect ?? source.type);
  if (allowInherit && (!effect || effect === SLIDE_TRANSITION_INHERIT)) {
    effect = SLIDE_TRANSITION_INHERIT;
  } else if (effect === SLIDE_TRANSITION_INHERIT || !Object.hasOwn(SLIDE_TRANSITION_EFFECT_LABELS, effect)) {
    effect = SLIDE_TRANSITION_NONE;
  }
  const fallbackDuration = Number.isFinite(opts.fallbackDurationMs)
    ? opts.fallbackDurationMs
    : DEFAULT_SLIDE_TRANSITION_DURATION_MS;
  const easing = normalizeSlideTransitionEasing(source.easing);
  const ramp = normalizeSlideTransitionRamp(source.ramp);
  return formatNormalizedSlideTransition({
    effect,
    durationMs: clampSlideTransitionDuration(
      source.durationMs ?? source.duration,
      fallbackDuration,
    ),
    easing,
    ramp,
    mirrorEasing: source.mirrorEasing === true,
    lockBackground: source.lockBackground === true,
  });
}

export function slideTransitionOverridesGlobal(transition) {
  return slideTransitionOverrideSnapshot(transition) !== undefined;
}

/** Only persist properties the item supplies. "Use Global" controls also send
 * their displayed duration, which belongs to the global setting. */
export function slideTransitionOverrideSnapshot(transition) {
  const source = typeof transition === "string" ? { effect: transition } : transition;
  if (!source || typeof source !== "object") return undefined;
  const normalized = normalizeSlideTransition(source, { allowInherit: true });
  const override = {};
  if (normalized.effect !== SLIDE_TRANSITION_INHERIT) override.effect = normalized.effect;
  const duration = source.durationMs ?? source.duration;
  if (duration != null && (override.effect || (source.effect ?? source.type) == null)) {
    override.durationMs = normalized.durationMs;
  }
  const easing = normalizeSlideTransitionEasing(source.easing);
  const ramp = normalizeSlideTransitionRamp(source.ramp);
  if (easing !== undefined) override.easing = easing;
  if (ramp !== undefined) override.ramp = ramp;
  if (typeof source.mirrorEasing === "boolean") override.mirrorEasing = source.mirrorEasing;
  if (typeof source.lockBackground === "boolean") override.lockBackground = source.lockBackground;
  return Object.keys(override).length ? override : undefined;
}

export function slideTransitionForPlayback(itemTransition, globalTransition) {
  return normalizeSlideTransition({
    ...normalizeSlideTransition(globalTransition || DEFAULT_SLIDE_TRANSITION),
    ...slideTransitionOverrideSnapshot(itemTransition),
  });
}

export function normalizeTransitionGroupName(group) {
  const token = String(group || "").trim().toLowerCase();
  if (token === "black" || token === "transitionblack") {
    return TRANSITION_GROUP_BLACK;
  }
  if (token === "logo" || token === "transitionlogo") {
    return TRANSITION_GROUP_LOGO;
  }
  if (token === "clear" || token === "transitionclear") {
    return TRANSITION_GROUP_CLEAR;
  }
  return TRANSITION_GROUP_IN;
}

function readGroupOverrideFromContainer(container, normalizedGroup) {
  if (!container || typeof container !== "object") return undefined;
  switch (normalizedGroup) {
    case TRANSITION_GROUP_BLACK:
      return container.transitionBlack ?? container.black;
    case TRANSITION_GROUP_LOGO:
      return container.transitionLogo ?? container.logo;
    case TRANSITION_GROUP_CLEAR:
      return container.transitionClear ?? container.clear;
    default:
      return container.transition ?? container.in;
  }
}

/** Resolve an item or hold transition against EMS output defaults. */
export function resolveTransitionGroupForPlayback(
  group,
  { item = null, globalTransitions = null } = {},
) {
  const normalizedGroup = normalizeTransitionGroupName(group);
  const itemGroup =
    normalizedGroup === TRANSITION_GROUP_IN && item && !("transition" in item) && ("effect" in item || "type" in item)
      ? item
      : readGroupOverrideFromContainer(item, normalizedGroup);
  let globalGroup = DEFAULT_SLIDE_TRANSITION;
  if (globalTransitions && typeof globalTransitions === "object") {
    const candidate = readGroupOverrideFromContainer(globalTransitions, normalizedGroup);
    if (candidate && typeof candidate === "object") {
      globalGroup = candidate;
    } else if ("effect" in globalTransitions || "type" in globalTransitions) {
      globalGroup = globalTransitions;
    } else if (globalTransitions.in && typeof globalTransitions.in === "object") {
      globalGroup = globalTransitions.in;
    }
  }
  const resolved = slideTransitionForPlayback(itemGroup, globalGroup);
  if (normalizedGroup === TRANSITION_GROUP_CLEAR) {
    const explicitUnlock =
      (itemGroup?.lockBackground ?? globalGroup.lockBackground) === false;
    if (!explicitUnlock && !resolved.lockBackground) {
      return { ...resolved, lockBackground: true };
    }
  }
  return resolved;
}

function evaluateTransitionCurve(t, easing, power) {
  switch (easing) {
    case SLIDE_TRANSITION_EASING_LINEAR:
      return t;
    case SLIDE_TRANSITION_EASING_IN:
      return t ** power;
    case SLIDE_TRANSITION_EASING_OUT:
      return 1 - (1 - t) ** power;
    default:
      return t < 0.5
        ? 0.5 * (2 * t) ** power
        : 1 - 0.5 * (2 * (1 - t)) ** power;
  }
}

/** Compute the incoming and outgoing image weights for the current frame. */
export function evaluateTransitionWeights(progress, transition = {}) {
  const numeric = Number(progress);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return { incoming: 0, outgoing: 1 };
  }
  if (numeric >= 1) {
    return { incoming: 1, outgoing: 0 };
  }
  const easing =
    normalizeSlideTransitionEasing(transition?.easing) ??
    DEFAULT_SLIDE_TRANSITION_EASING;
  const ramp =
    normalizeSlideTransitionRamp(transition?.ramp) ??
    DEFAULT_SLIDE_TRANSITION_RAMP;
  const power = 1 + ramp * 2;
  const incoming = evaluateTransitionCurve(numeric, easing, power);
  const mirror = Boolean(transition?.mirrorEasing);
  const outgoing = mirror
    ? evaluateTransitionCurve(1 - numeric, easing, power)
    : 1 - incoming;
  return { incoming, outgoing };
}

export function slideTransitionIsCut(transition) {
  const normalized = normalizeSlideTransition(transition);
  return normalized.effect === SLIDE_TRANSITION_NONE || normalized.durationMs <= 0;
}

export function slideTransitionLabel(transition) {
  const normalized = normalizeSlideTransition(transition, { allowInherit: true });
  return SLIDE_TRANSITION_EFFECT_LABELS[normalized.effect] || "Off";
}

export function isBiblePath(filePath) {
  return typeof filePath === "string" && filePath.startsWith(bibleUriPrefix);
}

export const songUriPrefix = "song://";

export function isSongPath(filePath) {
  return typeof filePath === "string" && filePath.startsWith(songUriPrefix);
}

export function isNonVideoPresentationPath(filePath, isImagePath) {
  return (
    isVirtualMediaPath(filePath) ||
    classifyQueueMediaType(filePath) === "pptx" ||
    isImagePath(filePath)
  );
}

export function isPlayInterruptedError(error) {
  if (!error) return false;
  const msg = typeof error.message === "string" ? error.message : "";
  return (
    error.name === "AbortError" ||
    msg.includes("interrupted by a call to pause()")
  );
}

function encodeLocalPath(pathname) {
  return pathname
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Convert a native local path to a file URL without allowing URL-reserved
 * filename characters (notably # and ?) to become a fragment or query.
 *
 * This intentionally does not resolve relative paths against the current
 * working directory: callers historically pass application-selected paths and
 * expect their spelling to be preserved. Windows drive paths and UNC shares
 * are handled explicitly so the result is stable on every host platform.
 */
export function localPathToFileUrl(filePath) {
  if (!filePath || typeof filePath !== "string") return "";

  const normalized = filePath.replace(/\\/g, "/");
  const uncMatch = normalized.match(/^\/\/([^/]+)(\/.*)?$/);
  if (uncMatch) {
    const host = uncMatch[1];
    const pathname = encodeLocalPath(uncMatch[2] || "/");
    return `file://${host}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  }

  const driveMatch = normalized.match(/^([a-z]):(\/.*)?$/i);
  if (driveMatch) {
    const pathname = encodeLocalPath(driveMatch[2] || "/");
    return `file:///${driveMatch[1].toUpperCase()}:${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  }

  const encoded = encodeLocalPath(normalized);
  return normalized.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

// Slide and theme assets may already carry a registered or remote URL.
// Only encode native paths, including literal #, ? and % in filenames.
export function mediaAssetUrl(value) {
  if (typeof value !== "string" || !value) return "";
  return /^(?:[a-z][a-z\d+.-]*:\/\/|blob:|data:)/i.test(value) ? value : localPathToFileUrl(value);
}

/**
 * Synchronous bridge to the main-process opaque media registry. Until a
 * renderer configures it, every local path keeps mapping to file://.
 *
 * Both forward and reverse caches are bounded O(1) LRUs kept in lockstep MRU
 * order so repeated schedule switches and staged snapshot paths cannot leak.
 */
const MAX_RENDERER_EMS_MEDIA_URL_CACHE = 4096;
let registerEmsMediaPath = null;
const localPathByEmsMediaUrl = createEmsMediaLruCache(MAX_RENDERER_EMS_MEDIA_URL_CACHE);
const emsMediaUrlByLocalPath = createEmsMediaLruCache(MAX_RENDERER_EMS_MEDIA_URL_CACHE);

function rememberRendererEmsMediaUrl(localPath, registered) {
  const canonicalUrl = registered.replace(/[?#].*$/, "");
  emsMediaUrlByLocalPath.set(localPath, registered);
  localPathByEmsMediaUrl.set(canonicalUrl, localPath);
}

/**
 * Enable `ems-media://` URLs for local MP4/M4V/MOV video and PowerPoint files in this renderer.
 * `registerPath` must synchronously return the opaque URL registered by the
 * main process. Pass null to disable.
 */
export function configureEmsMediaUrls(registerPath) {
  const next = typeof registerPath === "function" ? registerPath : null;
  if (next !== registerEmsMediaPath) {
    localPathByEmsMediaUrl.clear();
    emsMediaUrlByLocalPath.clear();
  }
  registerEmsMediaPath = next;
  return registerEmsMediaPath !== null;
}

export function emsMediaUrlsEnabled() {
  return registerEmsMediaPath !== null;
}

/**
 * Seed the renderer-side ems-media URL map from `[filePath, emsMediaUrl]` pairs
 * returned by batch prewarming so {@link pathToMediaUrl} and reverse lookups
 * resolve in memory without crossing the preload bridge.
 */
export function seedEmsMediaUrls(entries) {
  if (!emsMediaUrlsEnabled() || !Array.isArray(entries)) return 0;
  let seeded = 0;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [rawPath, registered] = entry;
    if (typeof rawPath !== "string" || rawPath.length === 0 || !isEmsMediaUrl(registered)) continue;
    const localPath = /^file:\/\//i.test(rawPath) ? localPathFromFileUrl(rawPath) : rawPath;
    if (!localPath || !isEmsMediaEligiblePath(localPath)) continue;
    rememberRendererEmsMediaUrl(localPath, registered);
    seeded += 1;
  }
  return seeded;
}

/**
 * Collect unique `ems-media://`-eligible local file paths referenced by a
 * schedule/queue (direct clips/decks, staged paths, embedded song/deck/Bible
 * background videos, and item/project theme assets).
 */
export function collectScheduleEmsMediaPaths(items, options = {}) {
  const out = [];
  const seen = new Set();

  const addCandidate = (raw) => {
    if (!isFileBackedMediaPath(raw) || isEmsMediaUrl(raw)) return;
    const localPath = /^file:\/\//i.test(raw) ? localPathFromFileUrl(raw) : raw;
    if (!localPath || !isEmsMediaEligiblePath(localPath) || seen.has(localPath)) return;
    seen.add(localPath);
    out.push(localPath);
  };

  const addProfilePaths = (profile) => {
    if (!profile || typeof profile !== "object") return;
    addCandidate(profile.canvas?.background?.path);
    addCandidate(profile.canvas?.background?.assetUrl);
    addCandidate(profile.background?.path);
    addCandidate(profile.backgroundPath);
    addCandidate(profile.lowerThird?.bar?.backgroundPath);
    addCandidate(profile.lowerThird?.bar?.mediaPath);
  };

  const addThemePaths = (theme) => {
    if (!theme || typeof theme !== "object") return;
    if (Array.isArray(theme.assets)) {
      for (const asset of theme.assets) {
        addCandidate(asset?.path);
        addCandidate(asset?.url);
        addCandidate(asset?.assetUrl);
      }
    }
    if (theme.profiles && typeof theme.profiles === "object") {
      for (const kindProfiles of Object.values(theme.profiles)) {
        if (!kindProfiles || typeof kindProfiles !== "object") continue;
        for (const roleProfile of Object.values(kindProfiles)) {
          addProfilePaths(roleProfile);
        }
      }
    }
    addProfilePaths(theme);
  };

  const addSlideObjectPaths = (objects) => {
    if (!Array.isArray(objects)) return;
    for (const object of objects) {
      if (!object || typeof object !== "object") continue;
      addCandidate(object.background?.path);
      addCandidate(object.image?.path);
      addCandidate(object.video?.path);
      addCandidate(object.media?.path);
      addCandidate(object.path);
    }
  };

  if (Array.isArray(items)) {
    for (const item of items) {
      if (!item || typeof item !== "object" || item.type === "section") continue;
      addCandidate(item.path);
      addCandidate(item.originalPath);
      addCandidate(item.resolvedPath);
      addCandidate(item.liveSource?.originalPath);
      addCandidate(item.bible?.backgroundPath);
      addCandidate(item.bible?.lowerThirdBarBackgroundPath);
      addCandidate(item.bible?.style?.backgroundPath);

      const itemTheme = item.itemTheme || item.bible?.itemTheme;
      if (itemTheme && typeof itemTheme === "object") {
        addThemePaths(itemTheme.snapshot);
        if (itemTheme.overrides && typeof itemTheme.overrides === "object") {
          for (const profile of Object.values(itemTheme.overrides)) {
            addProfilePaths(profile);
          }
        }
      }

      const song = item.songSnapshot;
      if (song && typeof song === "object") {
        addCandidate(song.style?.backgroundPath);
        if (Array.isArray(song.sections)) {
          for (const section of song.sections) {
            addCandidate(section?.background?.path);
            addCandidate(section?.backgroundPath);
            addSlideObjectPaths(section?.slideObjects);
          }
        }
        if (song.pageOverrides && typeof song.pageOverrides === "object") {
          for (const override of Object.values(song.pageOverrides)) {
            addCandidate(override?.background?.path);
          }
        }
      }

      const deck = item.deckSnapshot;
      if (deck && typeof deck === "object") {
        addCandidate(deck.style?.backgroundPath);
        addCandidate(deck.theme?.background?.path);
        addCandidate(deck.theme?.backgroundPath);
        if (Array.isArray(deck.pages)) {
          for (const page of deck.pages) {
            addCandidate(page?.background?.path);
            addCandidate(page?.backgroundPath);
            addSlideObjectPaths(page?.objects);
            addSlideObjectPaths(page?.slideObjects);
          }
        }
      }
    }
  }

  if (Array.isArray(options?.extraPaths)) {
    for (const extraPath of options.extraPaths) {
      addCandidate(extraPath);
    }
  }

  const snapshots = options?.projectThemes?.snapshots;
  if (snapshots && typeof snapshots === "object") {
    for (const entry of Object.values(snapshots)) {
      addThemePaths(entry?.theme || entry);
    }
  }

  return out;
}

export function pathToMediaUrl(filePath, cacheBust) {
  if (!filePath || typeof filePath !== "string") return "";
  if (isVirtualMediaPath(filePath)) return "";
  if (isRemoteMediaPath(filePath) || isEmsMediaUrl(filePath)) return filePath;

  let url = "";
  const localPath = /^file:\/\//i.test(filePath) ? localPathFromFileUrl(filePath) : filePath;
  if (registerEmsMediaPath && isEmsMediaEligiblePath(localPath)) {
    const registered = emsMediaUrlByLocalPath.get(localPath) || registerEmsMediaPath(localPath);
    if (isEmsMediaUrl(registered)) {
      url = registered;
      rememberRendererEmsMediaUrl(localPath, registered);
    }
  }
  url ||= /^file:\/\//i.test(filePath) ? filePath : localPathToFileUrl(filePath);
  if (typeof cacheBust === "string" && cacheBust.length > 0) {
    url += `${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(cacheBust)}`;
  }
  return url;
}

/**
 * Rewrite an `ems-media://` element source into the file:// URL that
 * {@link pathToMediaUrl} would have produced for the same path (keeping any
 * query/fragment), so code that strips "file://" or compares against file
 * URLs behaves exactly as before. Other values are returned unchanged.
 */
export function mediaSourceAsFileUrl(source) {
  if (typeof source !== "string" || !isEmsMediaUrl(source)) return source;
  const localPath = localPathByEmsMediaUrl.get(source.replace(/[?#].*$/, ""));
  if (!localPath) return source;
  const suffix = source.match(/[?#].*$/)?.[0] || "";
  return `${localPathToFileUrl(localPath)}${suffix}`;
}

/** Return the native path represented by a local file/ems-media source. */
export function mediaSourceAsLocalPath(source) {
  if (typeof source !== "string") return source;
  if (isEmsMediaUrl(source)) {
    return localPathByEmsMediaUrl.get(source.replace(/[?#].*$/, "")) || source;
  }
  if (!/^file:\/\//i.test(source)) return source;
  return localPathFromFileUrl(source) || source;
}

export function clampMediaTime(time, duration) {
  if (!Number.isFinite(time) || time < 0) return 0;
  if (Number.isFinite(duration) && duration > 0) {
    return Math.min(time, Math.max(0, duration - 0.05));
  }
  return time;
}

export function clampQueueStartTime(time, duration) {
  if (!Number.isFinite(time) || time < 0) return 0;
  if (Number.isFinite(duration) && duration > 0) {
    return Math.min(time, Math.max(0, duration - QUEUE_START_END_GUARD_SECONDS));
  }
  return time;
}

/** Read the position before a take replaces the preview source. */
export function previewPlayheadTime(mediaEl, seekTarget) {
  if (!mediaEl || mediaEl.readyState === 0 || mediaEl.error) return undefined;
  if (mediaEl.seeking && Number.isFinite(seekTarget)) return seekTarget;
  const time = mediaEl.currentTime;
  if (!Number.isFinite(time) || time < 0) return undefined;
  // Chromium can report ended for a paused audio cue well before its end.
  if (mediaEl.ended && time >= mediaEl.duration) return undefined;
  return time;
}

export function classifyQueueMediaType(filePath) {
  const virtualType = virtualMediaType(filePath);
  if (virtualType) return virtualType;
  const inspectPath = mediaTypeInspectionPath(filePath);
  if (imageRegex.test(inspectPath)) return "image";
  if (pptxRegex.test(inspectPath)) return "pptx";
  if (/\.(mp4|m4v|mov|mkv|webm|avi|wmv|m3u8|mpd)$/i.test(inspectPath)) return "video";
  if (/\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|wma)$/i.test(inspectPath)) return "audio";
  if (isRemoteMediaPath(filePath) && /(?:youtube\.com|youtu\.be|videoplayback)/i.test(filePath)) {
    return "video";
  }
  if (/^(rtsp|rtmp|m3u8|mpd):/i.test(String(filePath || "").trim())) return "video";
  return "file";
}

export function queueBasename(filePath) {
  if (isRemoteMediaPath(filePath)) {
    const networkName = remoteMediaDisplayName(filePath);
    if (networkName) return networkName;
  }
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

function mediaTypeInspectionPath(filePath) {
  if (typeof filePath !== "string") return "";
  if (isEmsMediaUrl(filePath.trim())) {
    return localPathByEmsMediaUrl.get(filePath.trim().replace(/[?#].*$/, "")) || filePath;
  }
  if (!/^file:/i.test(filePath.trim()) && !isRemoteMediaPath(filePath)) return filePath;
  try {
    const url = new URL(filePath.trim());
    return decodeURIComponent(url.pathname || filePath);
  } catch {
    return filePath;
  }
}

function remoteMediaDisplayName(filePath) {
  try {
    const url = new URL(String(filePath).trim());
    const pathname = decodeURIComponent(url.pathname || "");
    const lastPathPart = pathname.split("/").filter(Boolean).pop();
    if (lastPathPart) return lastPathPart;
    if (url.hostname) return url.hostname.replace(/^www\./i, "");
  } catch {
    /* Fall through to an empty name. */
  }
  return "";
}

// These sources bypass filesystem probing, project packing and media staging.
// A local playlist with a .m3u8 or .mpd extension is still a file.
export function isRemoteMediaPath(filePath) {
  return typeof filePath === "string" && /^(https?|m3u8|mpd|rtsp|rtmp|blob):/i.test(filePath.trim());
}

function virtualMediaType(filePath) {
  if (typeof filePath !== "string") return undefined;
  return /^(bible|song|deck):\/\//i.exec(filePath.trim())?.[1].toLowerCase();
}

export function isVirtualMediaPath(filePath) {
  return Boolean(virtualMediaType(filePath));
}

export function isFileBackedMediaPath(filePath) {
  return (
    typeof filePath === "string" &&
    filePath.trim().length > 0 &&
    !isVirtualMediaPath(filePath) &&
    !isRemoteMediaPath(filePath)
  );
}

export function defaultLiveSourceStrategy(filePath, _type = classifyQueueMediaType(filePath)) {
  return isFileBackedMediaPath(filePath) ? "snapshot" : "reference";
}

export function createLiveSource(filePath, opts = {}) {
  if (!isFileBackedMediaPath(filePath)) return undefined;
  const type = opts.type || classifyQueueMediaType(filePath);
  return {
    mode: opts.mode === "packaged" ? "packaged" : "linked",
    strategy: opts.strategy || defaultLiveSourceStrategy(filePath, type),
    stagingTier: opts.stagingTier === "full" ? "full" : "warn-only",
    originalPath:
      typeof opts.originalPath === "string" && opts.originalPath.length > 0
        ? opts.originalPath
        : filePath,
    snapshotId: typeof opts.snapshotId === "string" ? opts.snapshotId : null,
    pinnedMtimeMs: Number.isFinite(opts.pinnedMtimeMs) ? opts.pinnedMtimeMs : null,
    pinnedSizeBytes: Number.isFinite(opts.pinnedSizeBytes) ? opts.pinnedSizeBytes : null,
    pinnedFileHash:
      typeof opts.pinnedFileHash === "string" ? opts.pinnedFileHash : null,
    previousSnapshotId:
      typeof opts.previousSnapshotId === "string" ? opts.previousSnapshotId : null,
    reason: typeof opts.reason === "string" ? opts.reason : null,
  };
}

export function normalizeLiveSource(filePath, liveSource, opts = {}) {
  if (!isFileBackedMediaPath(filePath)) return undefined;
  const type = opts.type || classifyQueueMediaType(filePath);
  const source = liveSource && typeof liveSource === "object" ? liveSource : {};
  return createLiveSource(filePath, {
    type,
    mode: source.mode || opts.mode,
    strategy: source.strategy,
    stagingTier: source.stagingTier,
    originalPath: source.originalPath || opts.originalPath || filePath,
    snapshotId: source.snapshotId,
    pinnedMtimeMs: source.pinnedMtimeMs,
    pinnedSizeBytes: source.pinnedSizeBytes,
    pinnedFileHash: source.pinnedFileHash,
    previousSnapshotId: source.previousSnapshotId,
    reason: source.reason,
  });
}

export function createQueueEntry(filePath, opts = {}) {
  const type = opts.type || classifyQueueMediaType(filePath);
  const displayName =
    typeof opts.name === "string" && opts.name.trim().length > 0
      ? opts.name.trim()
      : queueBasename(filePath);
  return {
    path: filePath,
    name: displayName,
    type,
    missing: false,
    originalPath: filePath,
    originalName: displayName,
    autoAdvance: false,
    cueStartTime: 0,
    loop: false,
    pptxSlideIndex: type === "pptx" ? -1 : undefined,
    liveSource: createLiveSource(filePath, { type }),
  };
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatCueTime(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalSeconds = Math.floor(safe);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  const millis = Math.floor((safe - totalSeconds) * 1000);
  return `${mins}:${secs.toString().padStart(2, "0")}.${millis.toString().padStart(3, "0")}`;
}

export function bibleQueuePath(reference, version) {
  return `${bibleUriPrefix}${encodeURIComponent(`${version || "KJV"}:${reference || ""}`)}`;
}

export function normalizedBibleVersions(rawVersions) {
  if (Array.isArray(rawVersions)) return rawVersions;
  if (rawVersions && typeof rawVersions === "object") return Object.values(rawVersions);
  return ["KJV"];
}

export function bibleVersionValue(version) {
  if (typeof version === "string") return version;
  return version?.abbreviation || version?.name || version?.version || "KJV";
}
