import { createHash, randomUUID } from "crypto";
import { constants, createReadStream, createWriteStream } from "fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
} from "fs/promises";
import os from "os";
import path from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { fileURLToPath, pathToFileURL } from "url";
import {
  baselineFileHashFields,
  hashMediaFile,
  storedFileHashFromRecord,
} from "../shared/media-file-hash.mjs";
import { fileIdentityMatches } from "./mp4-sync-fix.mjs";
import { normalizeSnapshotId, stagedMediaPathForSnapshot } from "./staging-index.mjs";
import { normalizeToSongAST } from "../shared/app-song-utils.mjs";
import { DEFAULT_SCHEDULE_GROUP_NAME } from "../shared/schedule-item-availability.mjs";
import { scheduleNoteFields } from "../shared/schedule-item-notes.mjs";
import { classifyQueueMediaType, slideTransitionOverrideSnapshot } from "../shared/app-media-utils.mjs";
import yauzl from "yauzl";
import yazl from "yazl";

const MIME_TYPE = "application/vnd.ems.project+zip";
const ARCHIVE_COMMENT_FORMAT = "application/vnd.ems.project.comment+json";
const ARCHIVE_COMMENT_VERSION = 1;
const PROJECT_FILE_SCHEMA_VERSION = 2;
const PROJECT_DOCUMENTS_INDEX_PATH = "documents.json";
const PROJECT_DOCUMENT_DIR_PREFIX = "documents/";
const BIBLE_URI_PREFIX = "bible://";
const SONG_URI_PREFIX = "song://";
const LEGACY_SLIDE_URI_PREFIX = "slide://";
const IMAGE_EXT = new Set([".bmp", ".gif", ".jpg", ".jpeg", ".png", ".webp", ".svg", ".ico"]);
const VIDEO_EXT = new Set([".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".wmv"]);
const AUDIO_EXT = new Set([".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".oga", ".opus", ".wma"]);
const PRESENTATION_EXT = new Set([".pptx", ".ppt"]);
const SCRIPTURE_FONT_FAMILY = "'CMG Sans'";
const SCRIPTURE_BODY_FONT_SIZE = 66;
const SCRIPTURE_MIN_BODY_FONT_SIZE = 38;
const SCRIPTURE_AUTOSIZE_NONE = "none";
const SCRIPTURE_AUTOSIZE_FIT = "fit";
const SCRIPTURE_AUTOSIZE_NORMALIZE = "normalize";
const SCRIPTURE_DEFAULT_AUTOSIZE_MODE = SCRIPTURE_AUTOSIZE_FIT;
const MAX_PROJECT_ARCHIVE_ENTRIES = 10_000;
const MAX_PROJECT_METADATA_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_PROJECT_ARCHIVE_ENTRY_BYTES = 128 * 1024 * 1024 * 1024;
const MAX_PROJECT_ARCHIVE_TOTAL_BYTES = 256 * 1024 * 1024 * 1024;
const activeExtractedProjectRoots = new Set();
const extractedProjectRootBySnapshot = new WeakMap();
// Extraction roots carry the PID of the app session that owns them, so a
// later session can tell abandoned workspaces from ones still in use. The
// owner is the Electron main process: renderers keep extracted paths across
// worker restarts, and a replacement worker adopts the same root.
const EXTRACTED_ROOT_PREFIX = "ems-emproj-";
const OWNED_EXTRACTED_ROOT_RE = /^ems-emproj-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/;
const LEGACY_EXTRACTED_ROOT_RE = /^ems-emproj-[A-Za-z0-9]{6}$/;
const LEGACY_EXTRACTED_ROOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// os.uptime() has second resolution and clocks drift; only treat a root as
// predating the boot when it is clearly older.
const BOOT_TIME_SLACK_MS = 5 * 60 * 1000;
const DEFAULT_QUEUE_SECTION_LABEL = DEFAULT_SCHEDULE_GROUP_NAME;
const SHA256_HASH_ALG = "sha256";
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const PROJECT_GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isLegacyDocumentArchivePath(archivePath) {
  return (
    typeof archivePath === "string" &&
    archivePath.startsWith(PROJECT_DOCUMENT_DIR_PREFIX) &&
    archivePath.endsWith(".json")
  );
}

function normalizeProjectGuid(value) {
  const guid = typeof value === "string" ? value.trim().toLowerCase() : "";
  return PROJECT_GUID_RE.test(guid) ? guid : "";
}

function generatedProjectId() {
  return `proj_${randomUUID().replace(/-/g, "")}`;
}

function projectMetadataFromSnapshot(snapshot, nowIso) {
  const project = snapshot?.project && typeof snapshot.project === "object"
    ? snapshot.project
    : {};
  const guid =
    normalizeProjectGuid(snapshot?.projectGuid) ||
    normalizeProjectGuid(project.guid) ||
    randomUUID();
  const created =
    typeof snapshot?.projectCreated === "string" && snapshot.projectCreated.length > 0
      ? snapshot.projectCreated
      : typeof project.created === "string" && project.created.length > 0
        ? project.created
        : nowIso;
  return {
    id: generatedProjectId(),
    guid,
    name: typeof project.name === "string" && project.name.length > 0
      ? project.name
      : "EMS Project",
    created,
    modified: nowIso,
  };
}

function canonicalJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function asciiJson(value) {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (char) => {
    const code = char.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${code}`;
  });
}

function normalizeArchivePath(p) {
  return String(p || "").replace(/\\/g, "/");
}

function basenameAny(p) {
  const parts = String(p || "").split(/[/\\]/);
  return parts[parts.length - 1] || String(p || "");
}

function stableBundledBaseName(normalizedPath, preferredName = "") {
  const sourceBase = path.basename(normalizedPath);
  const sourceExt = path.extname(sourceBase);
  let preferredBase = basenameAny(preferredName).trim();
  if (preferredBase && sourceExt) {
    const preferredExt = path.extname(preferredBase);
    if (preferredExt.toLowerCase() !== sourceExt.toLowerCase()) {
      preferredBase += sourceExt;
    }
  }
  const rawBase = preferredBase || sourceBase || `asset${sourceExt}`;
  return rawBase.replace(/[^A-Za-z0-9._-]/g, "_");
}

function bibleArchivePath(reference, version) {
  const safeVersion =
    typeof version === "string" && version.trim() ? version.trim() : "KJV";
  const safeReference = typeof reference === "string" ? reference.trim() : "";
  return `${BIBLE_URI_PREFIX}${encodeURIComponent(`${safeVersion}:${safeReference}`)}`;
}

function parseBibleArchivePath(filePath) {
  if (typeof filePath !== "string" || !filePath.startsWith(BIBLE_URI_PREFIX)) {
    return null;
  }
  try {
    const payload = decodeURIComponent(filePath.slice(BIBLE_URI_PREFIX.length));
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

function songArchivePath(songId) {
  const safeId = typeof songId === "string" ? songId.trim() : "";
  return `${SONG_URI_PREFIX}${encodeURIComponent(safeId)}`;
}

function parseSongArchivePath(filePath) {
  if (typeof filePath !== "string" || !filePath.startsWith(SONG_URI_PREFIX)) {
    return null;
  }
  try {
    return decodeURIComponent(filePath.slice(SONG_URI_PREFIX.length));
  } catch {
    return filePath.slice(SONG_URI_PREFIX.length);
  }
}

function isLegacySlideQueueItem(item) {
  return (
    item?.type === "slide" ||
    (typeof item?.path === "string" && item.path.startsWith(LEGACY_SLIDE_URI_PREFIX)) ||
    (typeof item?.source?.path === "string" && item.source.path.startsWith(LEGACY_SLIDE_URI_PREFIX))
  );
}

function normalizedBibleVersion(value, fallback = "KJV") {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function normalizedBibleReference(value, fallback = "") {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function normalizedPositiveIntArray(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const result = [];
  values.forEach((value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    const verse = Math.trunc(n);
    if (verse <= 0 || seen.has(verse)) return;
    seen.add(verse);
    result.push(verse);
  });
  return result;
}

function normalizeScriptureAutosizeMode(value) {
  if (value === SCRIPTURE_AUTOSIZE_NONE) return SCRIPTURE_AUTOSIZE_NONE;
  if (value === SCRIPTURE_AUTOSIZE_NORMALIZE) return SCRIPTURE_AUTOSIZE_NORMALIZE;
  return SCRIPTURE_AUTOSIZE_FIT;
}

function normalizeScriptureMinFontSize(value, preferredFontSize = SCRIPTURE_BODY_FONT_SIZE) {
  const preferred = Number.isFinite(preferredFontSize)
    ? Math.max(20, Math.min(160, Math.round(preferredFontSize)))
    : SCRIPTURE_BODY_FONT_SIZE;
  const numeric = Number(value);
  const resolved = Number.isFinite(numeric) ? numeric : SCRIPTURE_MIN_BODY_FONT_SIZE;
  return Math.max(20, Math.min(preferred, Math.round(resolved)));
}

function bibleProjectReferenceOnly(scripture = {}, opts = {}) {
  const source = scripture && typeof scripture === "object" ? scripture : {};
  const pathEntry = opts?.pathEntry && typeof opts.pathEntry === "object"
    ? opts.pathEntry
    : {};
  const selectedVerses = normalizedPositiveIntArray(source.selectedVerses);
  const result = {
    version: normalizedBibleVersion(source.version, normalizedBibleVersion(pathEntry.version)),
    reference: normalizedBibleReference(
      source.reference,
      normalizedBibleReference(pathEntry.reference),
    ),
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
        : SCRIPTURE_FONT_FAMILY,
    fontSize: Number.isFinite(source.fontSize) ? source.fontSize : undefined,
    autosizeMode: normalizeScriptureAutosizeMode(source.autosizeMode),
    minFontSize: Number.isFinite(source.minFontSize)
      ? normalizeScriptureMinFontSize(source.minFontSize, source.fontSize)
      : SCRIPTURE_MIN_BODY_FONT_SIZE,
    autoSplit: typeof source.autoSplit === "boolean" ? source.autoSplit : true,
    autosizeGroupFontSize: Number.isFinite(source.autosizeGroupFontSize)
      ? Math.max(20, Math.min(160, Math.round(source.autosizeGroupFontSize)))
      : undefined,
    autosizeGroupScope:
      typeof source.autosizeGroupScope === "string" ? source.autosizeGroupScope : "",
    color: typeof source.color === "string" && source.color ? source.color : "#ffffff",
    lowerThirdColor:
      typeof source.lowerThirdColor === "string" && source.lowerThirdColor
        ? source.lowerThirdColor
        : "#ffffff",
    lowerThirdChromaKeyColor:
      typeof source.lowerThirdChromaKeyColor === "string" && source.lowerThirdChromaKeyColor
        ? source.lowerThirdChromaKeyColor
        : "#00ff00",
    backgroundColor:
      typeof source.backgroundColor === "string" && source.backgroundColor
        ? source.backgroundColor
        : "#000000",
    backgroundPath:
      typeof opts.backgroundPath === "string"
        ? opts.backgroundPath
        : typeof source.backgroundPath === "string"
          ? source.backgroundPath
          : "",
    look:
      source.look === "lower-third" || source.look === "fullscreen"
        ? source.look
        : "fullscreen",
    lowerThirdSegmentIndex: Number.isFinite(source.lowerThirdSegmentIndex)
      ? Math.max(0, Math.trunc(source.lowerThirdSegmentIndex))
      : 0,
    currentSlideId:
      typeof source.currentSlideId === "string" && source.currentSlideId
        ? source.currentSlideId
        : undefined,
    currentLowerThirdSlideId:
      typeof source.currentLowerThirdSlideId === "string" && source.currentLowerThirdSlideId
        ? source.currentLowerThirdSlideId
        : undefined,
  };
  if (selectedVerses.length > 0) result.selectedVerses = selectedVerses;
  if (source.itemTheme && typeof source.itemTheme === "object") result.itemTheme = source.itemTheme;
  if (typeof opts.backgroundAssetId === "string" && opts.backgroundAssetId) {
    result.backgroundAssetId = opts.backgroundAssetId;
  }
  return result;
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

function projectScriptureTextFromOverrides(overrides = {}) {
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

function fileUrlToPath(p) {
  return fileURLToPath(p);
}

function assertSafeArchivePath(p) {
  const normalized = normalizeArchivePath(p);
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.includes("\0") ||
    normalized === ".." ||
    normalized.includes("../") ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new Error(`Unsafe archive path: ${p}`);
  }
  return normalized;
}

function classifyKindFromPath(p) {
  const ext = path.extname(p).toLowerCase();
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (IMAGE_EXT.has(ext)) return "image";
  if (PRESENTATION_EXT.has(ext)) return "presentation";
  return "other";
}

function isRemoteMediaPath(filePath) {
  return typeof filePath === "string" && /^(https?|m3u8|mpd|rtsp|rtmp):/i.test(filePath);
}

function sequenceItemPlaybackStartTime(item, kind) {
  if (item?.type === "scripture" || kind === "image" || kind === "presentation") {
    return 0;
  }
  return Number.isFinite(item?.playback?.startTime) && item.playback.startTime > 0
    ? item.playback.startTime
    : 0;
}

function queueItemSupportsPlaybackStart(item) {
  const type = item?.type || classifyKindFromPath(item?.path || "");
  return type === "audio" || type === "video" || type === "file" || type === "other";
}

function queueItemPlaybackStartTime(item) {
  return queueItemSupportsPlaybackStart(item) &&
    Number.isFinite(item?.cueStartTime) &&
    item.cueStartTime > 0
    ? item.cueStartTime
    : 0;
}

function normalizeQueueSectionLabel(value) {
  return typeof value === "string" && value.trim()
    ? value.trim()
    : DEFAULT_QUEUE_SECTION_LABEL;
}

function normalizedScheduleIdentity(value) {
  return typeof value === "string" ? value.trim() : "";
}

function hasExplicitTopLevelScheduleMembership(item) {
  return Boolean(
    item &&
      Object.prototype.hasOwnProperty.call(item, "groupId") &&
      item.groupId === null,
  );
}

function uniqueScheduleIdentity(item, prefix, usedIds) {
  let id = normalizedScheduleIdentity(item?.id);
  if (!id || usedIds.has(id)) {
    do {
      id = `${prefix}-${randomUUID()}`;
    } while (usedIds.has(id));
  }
  usedIds.add(id);
  return id;
}

function normalizeSequenceServiceGroups(rawSequence) {
  const sequence = (Array.isArray(rawSequence) ? rawSequence : []).map((item) =>
    item && typeof item === "object" ? { ...item } : item,
  );
  const usedIds = new Set();
  for (const item of sequence) {
    if (!item || typeof item !== "object") continue;
    item.id = uniqueScheduleIdentity(
      item,
      item.type === "section" ? "section" : "cue",
      usedIds,
    );
    if (item.type === "section") {
      item.parentId = normalizedScheduleIdentity(item.parentId) || null;
    }
  }

  const sectionIds = new Set(
    sequence
      .filter((item) => item?.type === "section")
      .map((item) => item.id),
  );
  let activeGroupId = "";
  for (const item of sequence) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "section") {
      activeGroupId = item.id;
      continue;
    }
    const explicitGroupId = normalizedScheduleIdentity(item.groupId);
    item.groupId = sectionIds.has(explicitGroupId)
      ? explicitGroupId
      : hasExplicitTopLevelScheduleMembership(item)
        ? null
        : activeGroupId || null;
  }
  return sequence;
}

function prepareRuntimeQueueServiceGroups(queue) {
  const usedIds = new Set();
  for (const item of queue) {
    if (!item || typeof item !== "object") continue;
    item.id = uniqueScheduleIdentity(
      item,
      item.type === "section" ? "section" : "cue",
      usedIds,
    );
    if (item.type === "section") {
      item.parentId = normalizedScheduleIdentity(item.parentId) || null;
    }
  }

  const sectionIds = new Set(
    queue
      .filter((item) => item?.type === "section")
      .map((item) => item.id),
  );
  let activeGroupId = "";
  for (const item of queue) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "section") {
      activeGroupId = item.id;
      continue;
    }
    const explicitGroupId = normalizedScheduleIdentity(item.groupId);
    item.groupId = sectionIds.has(explicitGroupId)
      ? explicitGroupId
      : hasExplicitTopLevelScheduleMembership(item)
        ? null
        : activeGroupId || null;
  }
  return queue;
}

function sequenceQueueIdentityFields(item) {
  const id = normalizedScheduleIdentity(item?.id);
  const groupId = normalizedScheduleIdentity(item?.groupId);
  return {
    id: id || `cue-${randomUUID()}`,
    groupId: groupId || (item?.groupId === null ? null : undefined),
  };
}

function queueSectionFromSequenceItem(item) {
  if (!item || typeof item !== "object" || item.type !== "section") return null;
  const result = {
    type: "section",
    name: normalizeQueueSectionLabel(item.label || item.name),
    collapsed: item.collapsed === true,
  };
  if (typeof item.id === "string" && item.id.length > 0) result.id = item.id;
  result.parentId = normalizedScheduleIdentity(item.parentId) || null;
  return result;
}

function contentLocationForKind(kind) {
  return kind === "presentation" ? "presentations" : "media";
}

function cloneJsonValue(value) {
  if (value == null) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function resolveAssetPath(asset, extractedMediaPaths) {
  if (!asset || typeof asset.path !== "string") return "";
  return extractedMediaPaths.get(asset.path) || asset.path;
}

function resolveDeckSnapshotAssetPaths(deck, assetById, extractedMediaPaths) {
  const copy = cloneJsonValue(deck);
  if (!copy || typeof copy !== "object") return copy;
  const resolveBackground = (bg) => {
    if (!bg || typeof bg !== "object") return;
    if (typeof bg.assetId === "string") {
      const resolved = resolveAssetPath(assetById.get(bg.assetId), extractedMediaPaths);
      if (resolved) bg.path = resolved;
    } else if (typeof bg.path === "string" && extractedMediaPaths.has(bg.path)) {
      bg.path = extractedMediaPaths.get(bg.path);
    }
  };
  const resolveImageObject = (obj) => {
    if (!obj?.image || typeof obj.image !== "object") return;
    if (typeof obj.image.assetId === "string") {
      const resolved = resolveAssetPath(assetById.get(obj.image.assetId), extractedMediaPaths);
      if (resolved) obj.image.path = resolved;
    } else if (typeof obj.image.path === "string" && extractedMediaPaths.has(obj.image.path)) {
      obj.image.path = extractedMediaPaths.get(obj.image.path);
    }
  };
  if (copy.theme && typeof copy.theme === "object" && typeof copy.theme.backgroundAssetId === "string") {
    const resolved = resolveAssetPath(assetById.get(copy.theme.backgroundAssetId), extractedMediaPaths);
    if (resolved) copy.theme.backgroundPath = resolved;
  }
  for (const page of Array.isArray(copy.pages) ? copy.pages : []) {
    resolveBackground(page?.background);
    for (const obj of Array.isArray(page?.objects) ? page.objects : []) {
      resolveBackground(obj?.background);
      resolveImageObject(obj);
    }
  }
  return copy;
}

async function sha256Buffer(buf) {
  const hash = createHash(SHA256_HASH_ALG);
  hash.update(buf);
  return hash.digest("hex");
}

async function sha256File(filePath, onProgress = null) {
  const hash = createHash(SHA256_HASH_ALG);
  const input = createReadStream(filePath);
  input.on("data", (chunk) => {
    hash.update(chunk);
    onProgress?.();
  });
  await new Promise((resolve, reject) => {
    input.on("end", resolve);
    input.on("error", reject);
  });
  return hash.digest("hex");
}

function sha256Transform(onProgress = null) {
  const hash = createHash(SHA256_HASH_ALG);
  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      onProgress?.();
      callback(null, chunk);
    },
  });
  return {
    stream,
    digest: () => hash.digest("hex"),
  };
}

function normalizeSha256Hex(value) {
  const hash = typeof value === "string" ? value.toLowerCase() : "";
  return SHA256_HEX_RE.test(hash) ? hash : "";
}

function packedIntegrityFields(digestHex) {
  const integrityHash = normalizeSha256Hex(digestHex);
  return integrityHash
    ? {
        integrityHash,
        integrityHashAlg: SHA256_HASH_ALG,
      }
    : {};
}

function normalizeApplicationInfo(appInfo) {
  const source = appInfo && typeof appInfo === "object" ? appInfo : {};
  const legacyVersion = typeof appInfo === "string" ? appInfo.trim() : "";
  const name =
    typeof source.name === "string" && source.name.trim()
      ? source.name.trim()
      : "unknown";
  const version =
    typeof source.version === "string" && source.version.trim()
      ? source.version.trim()
      : legacyVersion || "unknown";
  return { name, version };
}

function buildProjectArchiveComment({
  application,
  manifestHash,
  projectGuid,
  savedAt,
}) {
  const comment = {
    format: ARCHIVE_COMMENT_FORMAT,
    version: ARCHIVE_COMMENT_VERSION,
    guid: normalizeProjectGuid(projectGuid),
    savedBy: `${application.name}/${application.version}`,
    appName: application.name,
    appVersion: application.version,
    savedAt,
    manifestHashAlg: SHA256_HASH_ALG,
    manifestHash: normalizeSha256Hex(manifestHash),
  };
  return asciiJson(comment);
}

function parseProjectArchiveComment(rawComment) {
  const text = Buffer.isBuffer(rawComment)
    ? rawComment.toString("utf8")
    : typeof rawComment === "string"
      ? rawComment
      : "";
  if (!text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.format !== ARCHIVE_COMMENT_FORMAT) return null;
  if (parsed.version !== ARCHIVE_COMMENT_VERSION) {
    throw new Error("Unsupported EMS project archive comment version");
  }
  const guid = normalizeProjectGuid(parsed.guid);
  const manifestHash = normalizeSha256Hex(parsed.manifestHash);
  if (!guid || parsed.manifestHashAlg !== SHA256_HASH_ALG || !manifestHash) {
    throw new Error("Invalid EMS project archive comment");
  }
  return {
    guid,
    manifestHash,
    savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
    savedBy: typeof parsed.savedBy === "string" ? parsed.savedBy : "",
  };
}

async function verifyProjectArchiveComment(comment, manifestJson, manifestBuffer) {
  if (!comment) return;
  const manifestGuid = normalizeProjectGuid(manifestJson?.project?.guid);
  if (!manifestGuid || comment.guid !== manifestGuid) {
    throw new Error("Project archive comment GUID does not match manifest");
  }
  const actualManifestHash = await sha256Buffer(manifestBuffer);
  if (comment.manifestHash !== actualManifestHash) {
    throw new Error("Project archive comment manifest hash does not match manifest.json");
  }
}

function assetFingerprintFields(fallback = {}, digestHex) {
  if (typeof digestHex === "string" && digestHex.length > 0) {
    return baselineFileHashFields(digestHex);
  }
  const stored = storedFileHashFromRecord(fallback);
  if (stored) {
    return baselineFileHashFields(stored);
  }
  return {};
}

function statModifiedTime(info) {
  return info?.mtime instanceof Date && Number.isFinite(info.mtime.getTime())
    ? info.mtime.toISOString()
    : undefined;
}

function openZip(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(
      zipPath,
      { lazyEntries: true, autoClose: true, validateEntrySizes: true },
      (err, zipfile) => {
      if (err) return reject(err);
      resolve(zipfile);
      },
    );
  });
}

function createProjectArchiveBudget() {
  return { entries: 0, totalBytes: 0 };
}

function isBufferedProjectArchivePath(inZipPath) {
  return (
    inZipPath === "mimetype" ||
    inZipPath === "manifest.json" ||
    inZipPath === "queue.json" ||
    inZipPath === "assets.json" ||
    inZipPath === "outputs.json" ||
    inZipPath === "diagnostics.json" ||
    inZipPath === PROJECT_DOCUMENTS_INDEX_PATH ||
    (inZipPath.startsWith("songs/") && inZipPath.endsWith(".json")) ||
    (inZipPath.startsWith("slides/") && inZipPath.endsWith(".json"))
  );
}

function accountProjectArchiveEntry(budget, entry, inZipPath) {
  budget.entries += 1;
  if (budget.entries > MAX_PROJECT_ARCHIVE_ENTRIES) {
    throw new Error("Project archive contains too many entries");
  }
  const size = Number(entry?.uncompressedSize);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Project archive entry has an invalid size: ${inZipPath}`);
  }
  if (size > MAX_PROJECT_ARCHIVE_ENTRY_BYTES) {
    throw new Error(`Project archive entry is too large: ${inZipPath}`);
  }
  if (isBufferedProjectArchivePath(inZipPath) && size > MAX_PROJECT_METADATA_ENTRY_BYTES) {
    throw new Error(`Project metadata entry is too large: ${inZipPath}`);
  }
  budget.totalBytes += size;
  if (budget.totalBytes > MAX_PROJECT_ARCHIVE_TOTAL_BYTES) {
    throw new Error("Project archive expands beyond the supported size limit");
  }
}

function openZipReadStream(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err) return reject(err);
      resolve(stream);
    });
  });
}

async function readEntryBuffer(zipfile, entry, maxBytes = MAX_PROJECT_METADATA_ENTRY_BYTES) {
  const rs = await openZipReadStream(zipfile, entry);
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of rs) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      rs.destroy(new Error("Project metadata entry exceeded its size limit"));
      throw new Error("Project metadata entry exceeded its size limit");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function hashZipEntry(zipfile, entry) {
  const rs = await openZipReadStream(zipfile, entry);
  const hash = createHash(SHA256_HASH_ALG);
  for await (const chunk of rs) hash.update(chunk);
  return hash.digest("hex");
}

// All readers enforce the same path, entry count, and size limits. Only a
// normal open needs a workspace or the contents of embedded songs and decks.
async function readProjectArchive(projectPath, { extractRoot, guidOnly = false } = {}) {
  const zipfile = await openZip(projectPath);
  let archiveComment = null;
  try {
    archiveComment = parseProjectArchiveComment(zipfile.comment);
  } catch (err) {
    zipfile.close();
    throw err;
  }
  const rootFiles = new Map();
  const songFiles = new Map();
  const deckFiles = new Map();
  const extractedMediaPaths = new Map();
  const skippedEntries = new Map();
  const entryHashes = new Map();
  const archiveBudget = createProjectArchiveBudget();
  await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { zipfile.close(); } catch {}
      reject(err);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    zipfile.on("entry", async (entry) => {
      try {
        const inZipPath = assertSafeArchivePath(entry.fileName);
        accountProjectArchiveEntry(archiveBudget, entry, inZipPath);
        if (inZipPath.endsWith("/")) {
          zipfile.readEntry();
          return;
        }
        const packed = isPackedArchiveMediaPath(inZipPath);
        const legacy = isLegacyDocumentArchivePath(inZipPath);
        const song = inZipPath.startsWith("songs/") && inZipPath.endsWith(".json");
        const deck = inZipPath.startsWith("slides/") && inZipPath.endsWith(".json");
        if (!extractRoot && (packed || legacy || song || deck)) {
          // A verified archive comment binds the manifest to the GUID. Check
          // the metadata hashes and member inventory without reading payloads.
          // Older archives lack that binding and still require a streaming hash.
          if (archiveComment) skippedEntries.set(inZipPath, entry.uncompressedSize);
          else entryHashes.set(inZipPath, await hashZipEntry(zipfile, entry));
        } else if (packed) {
          // Flatten member names so long paths from older autosaves don't
          // exceed filesystem component limits or become extraction paths.
          const outPath = extractedArchiveEntryPath(extractRoot, inZipPath);
          entryHashes.set(inZipPath, await extractEntryToFile(zipfile, entry, outPath));
          extractedMediaPaths.set(inZipPath, outPath);
        } else if (legacy) {
          entryHashes.set(inZipPath, await hashZipEntry(zipfile, entry));
        } else if (isBufferedProjectArchivePath(inZipPath)) {
          const buffer = await readEntryBuffer(zipfile, entry);
          const files = song ? songFiles : deck ? deckFiles : rootFiles;
          files.set(inZipPath, buffer);
          entryHashes.set(inZipPath, await sha256Buffer(buffer));
        }
        zipfile.readEntry();
      } catch (err) {
        fail(err);
      }
    });
    zipfile.once("error", fail);
    zipfile.once("end", finish);
    zipfile.readEntry();
  });

  const mimetype = rootFiles.get("mimetype")?.toString("utf8").trim();
  if (mimetype !== MIME_TYPE) {
    throw new Error("Invalid project mimetype");
  }
  const manifestJsonRaw = rootFiles.get("manifest.json");
  if (!manifestJsonRaw) throw new Error("Project missing manifest.json");
  const manifestJson = parseProjectJson(rootFiles, "manifest.json");
  await verifyProjectArchiveComment(archiveComment, manifestJson, manifestJsonRaw);
  if (!guidOnly || !archiveComment) verifyManifestIntegrity(manifestJson, entryHashes, skippedEntries);
  return { manifestJson, rootFiles, songFiles, deckFiles, extractedMediaPaths, skippedEntries };
}

function parseProjectJson(rootFiles, name) {
  const buffer = rootFiles.get(name);
  if (!buffer) throw new Error(`Project missing ${name}`);
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch (err) {
    throw new Error(`Project ${name} is corrupt: ${err.message}`);
  }
}

export async function readEmprojProjectGuid(projectPath) {
  const { manifestJson } = await readProjectArchive(projectPath, { guidOnly: true });
  return normalizeProjectGuid(manifestJson?.project?.guid);
}

export async function readEmprojStagingMetadata(projectPath) {
  const { manifestJson, rootFiles, skippedEntries } = await readProjectArchive(projectPath);
  const projectGuid = normalizeProjectGuid(manifestJson?.project?.guid);
  if (!projectGuid) throw new Error("Project missing staging identity");
  const { sequence } = parseProjectJson(rootFiles, "queue.json");
  if (!Array.isArray(sequence)) throw new Error("Invalid project staging queue");
  const { assets } = parseProjectJson(rootFiles, "assets.json");
  verifyAssetIntegrityHashes(assets, manifestJson);
  for (const asset of Array.isArray(assets) ? assets : []) {
    if (skippedEntries.has(asset?.path) && Number.isSafeInteger(asset.sizeBytes) &&
        skippedEntries.get(asset.path) !== asset.sizeBytes) {
      throw new Error(`Packed asset size mismatch for ${asset.path}`);
    }
  }
  const mediaQueue = [];
  for (const item of sequence) {
    if (!item?.liveSource || isLegacySlideQueueItem(item) || item.type === "section" ||
        item.type === "scripture" || item.scripture || item.type === "song" ||
        item.type === "deck" || item.songSnapshot || item.deckSnapshot) continue;
    const filePath = sequenceMediaPath(item);
    if (!filePath) continue;
    const liveSource = sequenceLiveSource(item, filePath);
    if (liveSource?.mode === "linked") mediaQueue.push({ path: filePath, liveSource });
  }
  return { projectGuid, mediaQueue };
}

async function extractEntryToFile(zipfile, entry, outPath) {
  await mkdir(path.dirname(outPath), { recursive: true });
  const rs = await openZipReadStream(zipfile, entry);
  const hasher = sha256Transform();
  await pipeline(rs, hasher.stream, createWriteStream(outPath));
  return hasher.digest();
}

function extractedArchiveEntryPath(extractRoot, archivePath) {
  const archiveExtension = path.posix.extname(archivePath).toLowerCase();
  const safeExtension = /^\.[a-z0-9]{1,15}$/.test(archiveExtension)
    ? archiveExtension
    : "";
  const digest = createHash(SHA256_HASH_ALG).update(archivePath).digest("hex");
  const folder = archivePath.startsWith("presentations/") ? "presentations" : "media";
  return path.join(extractRoot, folder, `${digest}${safeExtension}`);
}

function manifestIntegrityHashes(manifestJson) {
  const hashes = manifestJson?.integrity?.hashes;
  if (!hashes || typeof hashes !== "object") return null;
  return hashes;
}

function isPackedArchiveMediaPath(archivePath) {
  return (
    typeof archivePath === "string" &&
    (archivePath.startsWith("media/") || archivePath.startsWith("presentations/"))
  );
}

function verifyManifestIntegrity(manifestJson, entryHashes, skippedEntries) {
  const hashes = manifestIntegrityHashes(manifestJson);
  if (!hashes) {
    throw new Error("Project missing integrity hashes");
  }
  for (const requiredPath of ["queue.json", "assets.json", "outputs.json", "diagnostics.json"]) {
    if (!normalizeSha256Hex(hashes[requiredPath])) {
      throw new Error(`Project integrity missing hash for ${requiredPath}`);
    }
  }
  for (const [rawPath, rawExpected] of Object.entries(hashes)) {
    const archivePath = assertSafeArchivePath(rawPath);
    const expected = normalizeSha256Hex(rawExpected);
    if (!expected) {
      throw new Error(`Project integrity hash is invalid for ${archivePath}`);
    }
    if (archivePath === "mimetype" || archivePath === "manifest.json") {
      throw new Error(`Project integrity must not hash ${archivePath}`);
    }
    if (skippedEntries.has(archivePath)) continue;
    const actual = entryHashes.get(archivePath);
    if (!actual) {
      throw new Error(`Project integrity references missing archive member ${archivePath}`);
    }
    if (actual !== expected) {
      throw new Error(`Project integrity mismatch for ${archivePath}`);
    }
  }
}

function verifyAssetIntegrityHashes(assets, manifestJson) {
  const hashes = manifestIntegrityHashes(manifestJson) || {};
  for (const asset of Array.isArray(assets) ? assets : []) {
    if (!asset || typeof asset !== "object") continue;
    const archivePath = typeof asset.path === "string" ? asset.path : "";
    if (!isPackedArchiveMediaPath(archivePath)) continue;
    const integrityHash = normalizeSha256Hex(asset.integrityHash);
    if (asset.integrityHashAlg !== SHA256_HASH_ALG || !integrityHash) {
      throw new Error(`Packed asset missing SHA-256 integrity hash for ${archivePath}`);
    }
    if (normalizeSha256Hex(hashes[archivePath]) !== integrityHash) {
      throw new Error(`Packed asset integrity does not match manifest for ${archivePath}`);
    }
  }
}

function makeId(prefix, n) {
  return `${prefix}_${String(n).padStart(4, "0")}`;
}

function defaultLiveSourceStrategyForPath(filePath) {
  return filePath ? "snapshot" : "reference";
}

function liveSourceFields(liveSource, filePath, opts = {}) {
  const source = liveSource && typeof liveSource === "object" ? liveSource : {};
  const mode =
    opts.mode ||
    (source.mode === "packaged" ? "packaged" : "linked");
  return {
    mode,
    strategy:
      source.strategy === "snapshot" || source.strategy === "reference"
        ? source.strategy
        : defaultLiveSourceStrategyForPath(filePath),
    stagingTier: source.stagingTier === "full" ? "full" : "warn-only",
    originalPath:
      typeof source.originalPath === "string" && source.originalPath.length > 0
        ? source.originalPath
        : filePath,
    snapshotId:
      typeof source.snapshotId === "string" && source.snapshotId.length > 0
        ? source.snapshotId
        : undefined,
    pinnedMtimeMs: Number.isFinite(source.pinnedMtimeMs)
      ? source.pinnedMtimeMs
      : undefined,
    pinnedSizeBytes: Number.isFinite(source.pinnedSizeBytes)
      ? source.pinnedSizeBytes
      : undefined,
    pinnedFileHash:
      typeof source.pinnedFileHash === "string" && source.pinnedFileHash.length > 0
        ? source.pinnedFileHash
        : undefined,
    previousSnapshotId:
      typeof source.previousSnapshotId === "string" &&
      source.previousSnapshotId.length > 0
        ? source.previousSnapshotId
        : undefined,
    reason:
      typeof source.reason === "string" && source.reason.length > 0
        ? source.reason
        : undefined,
  };
}

function sequenceMediaPath(item) {
  if (typeof item?.source?.path === "string") return item.source.path;
  if (typeof item?.presentationPath === "string") return item.presentationPath;
  return typeof item?.path === "string" ? item.path : "";
}

function sequenceLiveSource(item, resolvedPath) {
  const bundled = item?.source?.kind === "bundled";
  if (!bundled && (!item?.liveSource || typeof item.liveSource !== "object")) return undefined;
  return liveSourceFields(item.liveSource, resolvedPath, {
    mode: bundled || item.liveSource?.mode === "packaged" ? "packaged" : "linked",
  });
}

function queueItemFromSequenceItem(item, resolvedPath, asset = null) {
  const networkSource = item?.networkSource && typeof item.networkSource === "object"
    ? cloneJsonValue(item.networkSource)
    : undefined;
  const networkKind = networkSource?.kind;
  const kind = networkKind === "audio"
    ? "audio"
    : networkKind === "video" || networkKind === "stream" || networkSource?.isLive === true
      ? "video"
      : isRemoteMediaPath(resolvedPath)
        ? classifyQueueMediaType(resolvedPath)
        : classifyKindFromPath(resolvedPath);
  const originalPath =
    typeof asset?.originalPath === "string" && asset.originalPath.length > 0
      ? asset.originalPath
      : typeof item?.source?.path === "string"
        ? item.source.path
        : undefined;
  const originalName =
    typeof asset?.originalName === "string" && asset.originalName.length > 0
      ? asset.originalName
      : originalPath
        ? basenameAny(originalPath)
        : basenameAny(resolvedPath);
  return {
    ...sequenceQueueIdentityFields(item),
    path: resolvedPath,
    name: item?.label || basenameAny(resolvedPath),
    type: kind === "presentation" ? "pptx" : kind,
    missing: !isRemoteMediaPath(resolvedPath) && item?.source?.kind === "missing",
    networkSource,
    originalPath,
    originalName,
    fileHash: typeof asset?.fileHash === "string" ? asset.fileHash : undefined,
    fileHashAlg:
      typeof asset?.fileHashAlg === "string" ? asset.fileHashAlg : undefined,
    sizeBytes: Number.isFinite(asset?.sizeBytes) ? asset.sizeBytes : undefined,
    modifiedTime:
      typeof asset?.modifiedTime === "string" ? asset.modifiedTime : undefined,
    autoAdvance: item?.playback?.autoAdvance !== false,
    cueStartTime: sequenceItemPlaybackStartTime(item, kind),
    cueVolume: Number.isFinite(item?.playback?.volume) ? item.playback.volume : undefined,
    loop: item?.playback?.loop === true && kind !== "presentation",
    pptxSlideIndex: Number.isFinite(item?.startSlide) ? item.startSlide - 1 : -1,
    transition: ["presentation", "image", "video"].includes(kind) ? slideTransitionOverrideSnapshot(item?.transition) : undefined,
    liveSource: sequenceLiveSource(item, resolvedPath),
  };
}

function buildBibleQueueItemFromSequenceItem(item, assetById, extractedMediaPaths) {
  const scripture = item?.scripture;
  if (!scripture || typeof scripture !== "object") return null;
  const backgroundAsset =
    typeof scripture.backgroundAssetId === "string"
      ? assetById.get(scripture.backgroundAssetId) || null
      : null;
  const backgroundPath =
    typeof backgroundAsset?.path === "string"
      ? extractedMediaPaths.get(backgroundAsset.path) || backgroundAsset.path
      : typeof scripture.backgroundPath === "string"
        ? scripture.backgroundPath
        : "";
  const scriptureReference = bibleProjectReferenceOnly(scripture, {
    pathEntry: parseBibleArchivePath(item?.source?.path),
    backgroundPath,
  });
  const reference = scriptureReference.reference;
  const version = scriptureReference.version;
  return {
    ...sequenceQueueIdentityFields(item),
    path: bibleArchivePath(reference, version),
    name: `${reference} ${version}`.trim() || "Bible",
    type: "bible",
    missing: false,
    originalPath: undefined,
    originalName: undefined,
    autoAdvance: item?.playback?.autoAdvance !== false,
    cueStartTime: 0,
    cueVolume: Number.isFinite(item?.playback?.volume) ? item.playback.volume : undefined,
    transition: slideTransitionOverrideSnapshot(item?.transition),
    bible: scriptureReference,
    itemTheme: item?.itemTheme && typeof item.itemTheme === "object" ? item.itemTheme : undefined,
    currentSlideId: scriptureReference.currentSlideId,
  };
}

function buildSongQueueItemFromSequenceItem(item, assetById, extractedMediaPaths, songFiles) {
  let snapshot = item?.songSnapshot;
  const deckSnapshot = item?.deckSnapshot && typeof item.deckSnapshot === "object"
    ? item.deckSnapshot
    : null;
  const songId =
    typeof snapshot?.id === "string"
      ? snapshot.id
      : typeof deckSnapshot?.id === "string"
        ? deckSnapshot.id
      : typeof item?.source?.songId === "string"
        ? item.source.songId
        : typeof item?.source?.deckId === "string"
          ? item.source.deckId
        : "";
  if (!songId) return null;

  if (!snapshot && songFiles) {
    const rawSong = songFiles.get(`songs/${songId}.json`);
    if (rawSong) {
      try {
        snapshot = JSON.parse(rawSong.toString("utf8"));
      } catch (err) {
        console.error(`Failed to parse embedded song ${songId}:`, err);
      }
    }
  }

  if (snapshot) {
    snapshot = normalizeToSongAST(snapshot);
  }

  if ((!snapshot || typeof snapshot !== "object") && !deckSnapshot) return null;
  const backgroundAsset =
    typeof item?.render?.backgroundAssetId === "string"
      ? assetById.get(item.render.backgroundAssetId) || null
      : null;
  const backgroundPath =
    typeof backgroundAsset?.path === "string"
      ? extractedMediaPaths.get(backgroundAsset.path) || backgroundAsset.path
      : typeof item?.render?.backgroundPath === "string"
        ? item.render.backgroundPath
        : "";
  return {
    ...sequenceQueueIdentityFields(item),
    path: item?.type === "deck" ? `deck://${encodeURIComponent(songId)}` : songArchivePath(songId),
    name: item?.label || snapshot?.title || deckSnapshot?.title || "Song",
    type: item?.type === "deck" ? "deck" : "song",
    missing: false,
    originalPath: undefined,
    originalName: undefined,
    autoAdvance: item?.playback?.autoAdvance !== false,
    cueStartTime: 0,
    cueVolume: Number.isFinite(item?.playback?.volume) ? item.playback.volume : undefined,
    transition: slideTransitionOverrideSnapshot(item?.transition),
    source: item?.source,
    songSnapshot: deckSnapshot ? undefined : snapshot,
    sequence: item?.sequence,
    itemTheme: item?.itemTheme && typeof item.itemTheme === "object" ? item.itemTheme : undefined,
    currentSlideId:
      typeof item?.currentSlideId === "string"
        ? item.currentSlideId
        : typeof item?.render?.currentSlideId === "string"
          ? item.render.currentSlideId
          : undefined,
    currentSequenceEntryId:
      typeof item?.currentSequenceEntryId === "string"
        ? item.currentSequenceEntryId
        : typeof item?.sequence?.currentSequenceEntryId === "string"
          ? item.sequence.currentSequenceEntryId
          : undefined,
    render: {
      ...(item?.render && typeof item.render === "object" ? item.render : {}),
      backgroundPath,
    },
    ...(deckSnapshot ? { deckSnapshot } : {}),
  };
}

export function extractedProjectRootForSnapshot(snapshot) {
  return snapshot && typeof snapshot === "object"
    ? extractedProjectRootBySnapshot.get(snapshot) || ""
    : "";
}

export async function adoptRecoveredExtractedProjectRoot(extractedRoot) {
  if (typeof extractedRoot !== "string" || extractedRoot.length === 0) return null;
  const resolved = path.resolve(extractedRoot);
  const tmpRoot = path.resolve(os.tmpdir());
  if (
    path.dirname(resolved) !== tmpRoot ||
    !path.basename(resolved).startsWith(EXTRACTED_ROOT_PREFIX)
  ) {
    return null;
  }
  try {
    const info = await stat(resolved);
    if (!info.isDirectory()) return null;
  } catch {
    return null;
  }
  activeExtractedProjectRoots.add(resolved);
  const handle = {};
  extractedProjectRootBySnapshot.set(handle, resolved);
  return handle;
}

function extractedRootOwnerPid() {
  const pid = Number(process.env.EMS_EXTRACT_OWNER_PID);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : process.pid;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the PID exists but belongs to another user.
    return err?.code === "EPERM";
  }
}

/**
 * Remove extraction workspaces abandoned by crashed or killed sessions.
 * A root is removed only when it is provably stale: it predates the current
 * boot, its owning process no longer exists, or (for unowned roots from older
 * releases) it has not changed for a day. Roots owned by this session, by a
 * live process, or by another user are left alone. A reused PID only delays
 * cleanup until the PID exits or the machine reboots.
 */
export async function sweepStaleExtractedProjectRoots({
  tmpDir = os.tmpdir(),
  now = Date.now(),
  bootTimeMs = now - os.uptime() * 1000,
  isProcessAlive = processIsAlive,
} = {}) {
  const removed = [];
  let entries;
  try {
    entries = await readdir(tmpDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return { removed };
    throw err;
  }
  const ownerPid = extractedRootOwnerPid();
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  for (const entry of entries) {
    // Dirent types come from lstat semantics, so symlinks are never followed.
    if (!entry.isDirectory() || !entry.name.startsWith(EXTRACTED_ROOT_PREFIX)) continue;
    const owned = OWNED_EXTRACTED_ROOT_RE.exec(entry.name);
    if (!owned && !LEGACY_EXTRACTED_ROOT_RE.test(entry.name)) continue;
    const root = path.resolve(tmpDir, entry.name);
    if (activeExtractedProjectRoots.has(root)) continue;
    let info;
    try {
      info = await lstat(root);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    if (uid !== null && info.uid !== uid) continue;
    const predatesBoot = info.mtimeMs < bootTimeMs - BOOT_TIME_SLACK_MS;
    let stale = predatesBoot;
    if (!stale && owned) {
      const pid = Number(owned[1]);
      stale = pid !== ownerPid && !isProcessAlive(pid);
    } else if (!stale) {
      stale = now - info.mtimeMs > LEGACY_EXTRACTED_ROOT_MAX_AGE_MS;
    }
    if (!stale) continue;
    try {
      await rm(root, { recursive: true, force: true });
      removed.push(root);
    } catch (err) {
      console.error("Failed to remove stale project extraction root:", root, err);
    }
  }
  return { removed };
}

export async function loadEmprojSnapshot(projectPath) {
  const extractRoot = await mkdtemp(
    path.join(os.tmpdir(), `${EXTRACTED_ROOT_PREFIX}${extractedRootOwnerPid()}-`),
  );
  activeExtractedProjectRoots.add(path.resolve(extractRoot));
  try {
    const snapshot = await readEmprojSnapshotInto(projectPath, extractRoot);
    if (snapshot && typeof snapshot === "object") {
      extractedProjectRootBySnapshot.set(snapshot, path.resolve(extractRoot));
    }
    return snapshot;
  } catch (err) {
    activeExtractedProjectRoots.delete(path.resolve(extractRoot));
    await rm(extractRoot, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function copyStableMedia(source, destination, info) {
  // A non-CoW filesystem can copy while another process rewrites the source.
  for (let attempt = 0; ; attempt++) {
    await copyFile(source, destination, constants.COPYFILE_FICLONE);
    const after = await stat(source);
    if (fileIdentityMatches(after, info)) return after;
    if (attempt > 0) throw new Error(`Media changed while saving: ${source}`);
    info = after;
  }
}

async function copyStableMediaWithSha256(source, destination, info, onProgress = null) {
  // Prefer an O(1) CoW clone when supported; otherwise compute SHA-256 while
  // streaming the copy so non-CoW filesystems avoid an extra full read pass.
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) await rm(destination, { force: true }).catch(() => {});
    let sha256 = null;
    let cloned = false;
    if (typeof constants.COPYFILE_FICLONE_FORCE === "number") {
      try {
        await copyFile(source, destination, constants.COPYFILE_FICLONE_FORCE);
        cloned = true;
      } catch (err) {
        if (err?.code === "ENOENT") throw err;
      }
    }
    if (!cloned) {
      const hasher = sha256Transform(onProgress);
      try {
        await pipeline(createReadStream(source), hasher.stream, createWriteStream(destination));
      } catch (err) {
        await rm(destination, { force: true }).catch(() => {});
        throw err;
      }
      sha256 = hasher.digest();
    }
    onProgress?.();
    let after;
    try {
      after = await stat(source);
    } catch (err) {
      await rm(destination, { force: true }).catch(() => {});
      throw err;
    }
    if (fileIdentityMatches(after, info)) return { info: after, sha256 };
    if (attempt > 0) {
      await rm(destination, { force: true }).catch(() => {});
      throw new Error(`Media changed while saving: ${source}`);
    }
    info = after;
  }
}

export async function importProjectBackgroundAudio(snapshot, source) {
  const root = extractedProjectRootBySnapshot.get(snapshot);
  if (!activeExtractedProjectRoots.has(root)) throw new Error("Project media directory is unavailable");
  const destination = path.join(root, randomUUID() + path.extname(source));
  try {
    await copyStableMedia(source, destination, await stat(source));
    return destination;
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  }
}

async function readEmprojSnapshotInto(projectPath, extractRoot) {
  const { manifestJson, rootFiles, songFiles, deckFiles, extractedMediaPaths } =
    await readProjectArchive(projectPath, { extractRoot });
  const queueJson = parseProjectJson(rootFiles, "queue.json");
  const sequence = normalizeSequenceServiceGroups(queueJson.sequence);
  const assetsJson = parseProjectJson(rootFiles, "assets.json");
  const assets = Array.isArray(assetsJson.assets) ? assetsJson.assets : [];
  verifyAssetIntegrityHashes(assets, manifestJson);
  const assetById = new Map();
  const assetByPath = new Map();
  for (const asset of assets) {
    if (!asset || typeof asset !== "object") continue;
    if (typeof asset.id === "string") assetById.set(asset.id, asset);
    if (typeof asset.path === "string") assetByPath.set(asset.path, asset);
  }

  function extractedProjectAssetPath(projectAssetId) {
    if (typeof projectAssetId !== "string" || !projectAssetId) return "";
    const projectAsset = assetById.get(projectAssetId);
    return projectAsset ? resolveAssetPath(projectAsset, extractedMediaPaths) : "";
  }

  const audioAsset = assetById.get(queueJson.backgroundAudioAssetId);
  const backgroundAudioPath = resolveAssetPath(audioAsset, extractedMediaPaths);

  function hydrateProjectBackground(background) {
    if (!background || typeof background !== "object") return;
    const extractedPath = extractedProjectAssetPath(background.projectAssetId);
    if (!extractedPath) return;
    background.path = extractedPath;
    background.assetUrl = pathToFileURL(extractedPath).href;
  }

  function hydrateProjectTheme(theme) {
    const copy = cloneJsonValue(theme);
    if (!copy || typeof copy !== "object") return copy;
    for (const asset of Array.isArray(copy.assets) ? copy.assets : []) {
      if (!asset || typeof asset !== "object") continue;
      const extractedPath = extractedProjectAssetPath(asset.projectAssetId);
      if (extractedPath) asset.assetUrl = pathToFileURL(extractedPath).href;
    }
    for (const profileSet of Object.values(copy.profiles || {})) {
      for (const profile of Object.values(profileSet || {})) {
        hydrateProjectBackground(profile?.canvas?.background);
        hydrateProjectBackground(profile?.backdrop?.background);
      }
    }
    return copy;
  }

  function hydrateProjectItemTheme(itemTheme) {
    const copy = cloneJsonValue(itemTheme);
    if (!copy || typeof copy !== "object") return copy;
    if (copy.snapshot && typeof copy.snapshot === "object") {
      copy.snapshot = hydrateProjectTheme(copy.snapshot);
    }
    for (const profile of Object.values(copy.overrides || {})) {
      hydrateProjectBackground(profile?.canvas?.background);
      hydrateProjectBackground(profile?.backdrop?.background);
    }
    return copy;
  }

  const projectThemes = cloneJsonValue(queueJson.projectThemes);
  if (projectThemes && typeof projectThemes === "object") {
    for (const snapshot of Object.values(projectThemes.snapshots || {})) {
      if (snapshot?.theme && typeof snapshot.theme === "object") {
        snapshot.theme = hydrateProjectTheme(snapshot.theme);
      }
    }
  }

  const outputsJson = parseProjectJson(rootFiles, "outputs.json");
  const outputHoldConfig =
    outputsJson.outputHold && typeof outputsJson.outputHold === "object"
      ? outputsJson.outputHold
      : null;
  const projectOutputs =
    outputsJson.configuration && typeof outputsJson.configuration === "object"
      ? outputsJson.configuration
      : undefined;
  let projectOutputHold = null;
  if (outputHoldConfig) {
    const logoAssetId =
      typeof outputHoldConfig.logoAssetId === "string" ? outputHoldConfig.logoAssetId : "";
    const logoAsset = logoAssetId ? assetById.get(logoAssetId) || null : null;
    const logoPath = logoAsset ? resolveAssetPath(logoAsset, extractedMediaPaths) : "";
    projectOutputHold = {
      logoPath,
      logoFit: outputHoldConfig.logoFit === "cover" ? "cover" : "contain",
      logoBackground:
        typeof outputHoldConfig.logoBackground === "string" &&
        outputHoldConfig.logoBackground.length > 0
          ? outputHoldConfig.logoBackground
          : "#000000",
      holdTransitionDurationMs:
        Number.isFinite(outputHoldConfig.holdTransitionDurationMs) &&
        outputHoldConfig.holdTransitionDurationMs >= 0
          ? outputHoldConfig.holdTransitionDurationMs
          : 350,
    };
  }

  const projectScriptureText =
    queueJson.projectScriptureText && typeof queueJson.projectScriptureText === "object"
      ? queueJson.projectScriptureText
      : {};
  const projectScripturePresentation =
    projectScriptureText.presentation && typeof projectScriptureText.presentation === "object"
      ? projectScriptureText.presentation
      : {};
  const projectScriptureBackgroundAssetId =
    typeof projectScripturePresentation.backgroundAssetId === "string"
      ? projectScripturePresentation.backgroundAssetId
      : typeof projectScriptureText.themeOverrides?.background?.assetId === "string"
        ? projectScriptureText.themeOverrides.background.assetId
        : "";
  const projectScriptureBackgroundAsset = projectScriptureBackgroundAssetId
    ? assetById.get(projectScriptureBackgroundAssetId) || null
    : null;
  const projectScriptureLowerThirdBarBackgroundAssetId =
    typeof projectScripturePresentation.lowerThirdBarBackgroundAssetId === "string"
      ? projectScripturePresentation.lowerThirdBarBackgroundAssetId
      : "";
  const projectScriptureLowerThirdBarBackgroundAsset =
    projectScriptureLowerThirdBarBackgroundAssetId
      ? assetById.get(projectScriptureLowerThirdBarBackgroundAssetId) || null
      : null;
  const projectScriptureOverrides = normalizeProjectScriptureOverrides({
    fontFamily:
      typeof projectScripturePresentation.fontFamily === "string"
        ? projectScripturePresentation.fontFamily
        : typeof projectScriptureText.themeOverrides?.textContainer?.typography?.fontFamily ===
            "string"
          ? projectScriptureText.themeOverrides.textContainer.typography.fontFamily
          : "",
    fontSize:
      Number.isFinite(projectScripturePresentation.fontSize)
        ? projectScripturePresentation.fontSize
        : Number.isFinite(projectScriptureText.themeOverrides?.textContainer?.typography?.fontSize)
          ? projectScriptureText.themeOverrides.textContainer.typography.fontSize
          : undefined,
    autosizeMode:
      typeof projectScripturePresentation.autosizeMode === "string"
        ? projectScripturePresentation.autosizeMode
        : typeof projectScriptureText.themeOverrides?.textContainer?.typography?.autosizeMode ===
            "string"
          ? projectScriptureText.themeOverrides.textContainer.typography.autosizeMode
          : "",
    minFontSize:
      Number.isFinite(projectScripturePresentation.minFontSize)
        ? projectScripturePresentation.minFontSize
        : Number.isFinite(projectScriptureText.themeOverrides?.textContainer?.typography?.minFontSize)
          ? projectScriptureText.themeOverrides.textContainer.typography.minFontSize
          : undefined,
    autoSplit:
      typeof projectScripturePresentation.autoSplit === "boolean"
        ? projectScripturePresentation.autoSplit
        : typeof projectScriptureText.themeOverrides?.textContainer?.typography?.autoSplit ===
            "boolean"
          ? projectScriptureText.themeOverrides.textContainer.typography.autoSplit
          : undefined,
    color:
      typeof projectScripturePresentation.textColor === "string"
        ? projectScripturePresentation.textColor
        : typeof projectScriptureText.themeOverrides?.textContainer?.typography?.fontColor ===
            "string"
          ? projectScriptureText.themeOverrides.textContainer.typography.fontColor
          : "",
    backgroundColor:
      typeof projectScripturePresentation.backgroundColor === "string"
        ? projectScripturePresentation.backgroundColor
        : typeof projectScriptureText.themeOverrides?.background?.color === "string"
          ? projectScriptureText.themeOverrides.background.color
          : "",
    backgroundPath:
      typeof projectScriptureBackgroundAsset?.path === "string"
        ? extractedMediaPaths.get(projectScriptureBackgroundAsset.path) ||
          projectScriptureBackgroundAsset.path
        : typeof projectScripturePresentation.backgroundPath === "string"
          ? projectScripturePresentation.backgroundPath
          : "",
    lowerThirdColor:
      typeof projectScripturePresentation.lowerThirdTextColor === "string"
        ? projectScripturePresentation.lowerThirdTextColor
        : "",
    lowerThirdChromaKeyColor:
      typeof projectScripturePresentation.lowerThirdChromaKeyColor === "string"
        ? projectScripturePresentation.lowerThirdChromaKeyColor
        : "",
    lowerThirdFontFamily:
      typeof projectScripturePresentation.lowerThirdFontFamily === "string"
        ? projectScripturePresentation.lowerThirdFontFamily
        : "",
    lowerThirdFontSize:
      Number.isFinite(projectScripturePresentation.lowerThirdFontSize)
        ? projectScripturePresentation.lowerThirdFontSize
        : undefined,
    lowerThirdBarBackgroundColor:
      typeof projectScripturePresentation.lowerThirdBarBackgroundColor === "string"
        ? projectScripturePresentation.lowerThirdBarBackgroundColor
        : "",
    lowerThirdBarBackgroundPath:
      typeof projectScriptureLowerThirdBarBackgroundAsset?.path === "string"
        ? extractedMediaPaths.get(projectScriptureLowerThirdBarBackgroundAsset.path) ||
          projectScriptureLowerThirdBarBackgroundAsset.path
        : typeof projectScripturePresentation.lowerThirdBarBackgroundPath === "string"
          ? projectScripturePresentation.lowerThirdBarBackgroundPath
          : "",
  });

  const mediaQueue = (
    await Promise.all(sequence.map(async (item) => {
      if (!item || typeof item !== "object" || isLegacySlideQueueItem(item)) return null;
      if (item.type === "section") {
        return queueSectionFromSequenceItem(item);
      }
      if (item.type === "scripture" || item.scripture) {
        return buildBibleQueueItemFromSequenceItem(item, assetById, extractedMediaPaths);
      }
      if (item.type === "song" || item.type === "deck" || item.songSnapshot || item.deckSnapshot) {
        const built = buildSongQueueItemFromSequenceItem(item, assetById, extractedMediaPaths, songFiles);
        if (built) {
          // If the source is actually a deck, attach the embedded deck snapshot so
          // the renderer can reconstruct the deck-specific editor on demand.
          if (item?.source?.kind === "deck" || item?.source?.deckId || item?.deckSnapshot) {
            const deckId = item.source?.deckId || item.deckSnapshot?.id || built.songSnapshot?.id;
            const rawDeck = deckId ? deckFiles.get(`slides/${deckId}.json`) : null;
            if (item.deckSnapshot && typeof item.deckSnapshot === "object") {
              built.deckSnapshot = resolveDeckSnapshotAssetPaths(
                item.deckSnapshot,
                assetById,
                extractedMediaPaths,
              );
              built.source = item.source;
            } else if (rawDeck) {
              try {
                built.deckSnapshot = resolveDeckSnapshotAssetPaths(
                  JSON.parse(rawDeck.toString("utf8")),
                  assetById,
                  extractedMediaPaths,
                );
                built.source = item.source;
              } catch (err) {
                console.error(`Failed to parse embedded deck ${deckId}:`, err);
              }
            }
          }
        }
        return built;
      }
      const relPath = sequenceMediaPath(item);
      if (!relPath) return null;
      const extractedPath = extractedMediaPaths.get(relPath);
      const resolvedPath = extractedPath || relPath;
      const asset =
        (typeof item.assetId === "string" && assetById.get(item.assetId)) ||
        assetByPath.get(relPath) ||
        null;
      const queueItem = queueItemFromSequenceItem(item, resolvedPath, asset);
      if (!extractedPath && item?.source?.kind !== "bundled" && !isRemoteMediaPath(resolvedPath)) {
        try {
          const fsPath = /^file:\/\//i.test(resolvedPath)
            ? fileUrlToPath(resolvedPath)
            : resolvedPath;
          const info = await stat(fsPath);
          queueItem.missing = !info.isFile();
        } catch {
          queueItem.missing = true;
        }
      }
      return queueItem;
    }))
  )
    // Operator notes are common to every cue type and to groups, so they are
    // restored here once instead of in each type-specific builder.
    .map((queueItem, index) =>
      queueItem ? Object.assign(queueItem, scheduleNoteFields(sequence[index])) : queueItem,
    )
    .filter(Boolean);
  for (const item of mediaQueue) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "section") continue;
    const hydratedItemTheme = hydrateProjectItemTheme(item.itemTheme);
    if (hydratedItemTheme) item.itemTheme = hydratedItemTheme;
    if (item.bible && typeof item.bible === "object") {
      item.bible.itemTheme = item.itemTheme;
    }
  }
  const manifestProjectGuid = normalizeProjectGuid(manifestJson?.project?.guid) || randomUUID();
  const manifestProjectCreated =
    typeof manifestJson?.project?.created === "string" &&
    manifestJson.project.created.length > 0
      ? manifestJson.project.created
      : new Date().toISOString();

  return {
    schemaVersion: PROJECT_FILE_SCHEMA_VERSION,
    projectPath,
    projectGuid: manifestProjectGuid,
    projectCreated: manifestProjectCreated,
    project: {
      id:
        typeof manifestJson?.project?.id === "string"
          ? manifestJson.project.id
          : undefined,
      guid: manifestProjectGuid,
      name:
        typeof manifestJson?.project?.name === "string"
          ? manifestJson.project.name
          : "EMS Project",
      created: manifestProjectCreated,
      modified:
        typeof manifestJson?.project?.modified === "string"
          ? manifestJson.project.modified
          : undefined,
    },
    backgroundAudio: backgroundAudioPath
      ? { path: backgroundAudioPath, name: audioAsset.originalName || basenameAny(backgroundAudioPath) }
      : null,
    currentMode: Number.isInteger(queueJson.autosave?.currentMode) ? queueJson.autosave.currentMode : 0,
    session: typeof queueJson.autosave?.id === "string" ? {
      id: queueJson.autosave.id,
      projectPath: typeof queueJson.autosave.projectPath === "string" ? queueJson.autosave.projectPath : "",
      modified: queueJson.autosave.modified !== false,
      needsSaveAs: queueJson.autosave.needsSaveAs !== false,
    } : undefined,
    currentQueueIndex: mediaQueue.findIndex(item => item.id === queueJson.autosave?.currentCueId),
    previewCueIndex: mediaQueue.findIndex(item => item.id === queueJson.autosave?.previewCueId),
    projectStorageMode: manifestJson?.storage?.mode === "packed" ? "packed" : "working",
    projectScriptureText: projectScriptureTextFromOverrides(projectScriptureOverrides),
    projectThemes:
      projectThemes && typeof projectThemes === "object"
        ? projectThemes
        : undefined,
    projectOutputHold: projectOutputHold || undefined,
    projectOutputs,
    mediaQueue,
  };
}

async function addZipFromBuffersAndFiles(targetZipPath, buffers, files, comment = "", onProgress = null) {
  await mkdir(path.dirname(targetZipPath), { recursive: true });
  const zipFile = new yazl.ZipFile();
  if (onProgress) zipFile.outputStream.on("data", () => onProgress());
  const done = pipeline(zipFile.outputStream, createWriteStream(targetZipPath));
  zipFile.on("error", error => zipFile.outputStream.destroy(error));
  try {
    for (const item of buffers) {
      zipFile.addBuffer(item.buffer, item.path, { compress: item.compress !== false });
    }
    for (const item of files) {
      zipFile.addFile(item.realPath, item.path, { compress: item.compress !== false });
    }
    zipFile.end(comment ? { comment } : undefined);
  } catch (error) {
    zipFile.outputStream.destroy(error);
  }
  await done;
}

async function saveEmprojSnapshotUnlocked(
  projectPath,
  snapshot,
  appInfo,
  opts,
  captureDir,
) {
  const packMedia = opts?.packMedia === true;
  const rawOnProgress = typeof opts?.onProgress === "function" ? opts.onProgress : null;
  let lastProgressAt = 0;
  const reportProgress = rawOnProgress
    ? () => {
        const now = Date.now();
        if (now - lastProgressAt < 1000) return;
        lastProgressAt = now;
        try { rawOnProgress(); } catch {}
      }
    : null;
  const applicationInfo = normalizeApplicationInfo(appInfo);
  const queue = Array.isArray(snapshot?.mediaQueue) ? snapshot.mediaQueue : [];
  prepareRuntimeQueueServiceGroups(queue);
  const projectScriptureOverrides = normalizeProjectScriptureOverrides(
    snapshot?.projectScriptureText?.presentation && typeof snapshot.projectScriptureText.presentation === "object"
      ? {
          fontFamily: snapshot.projectScriptureText.presentation.fontFamily,
          fontSize: snapshot.projectScriptureText.presentation.fontSize,
          autosizeMode: snapshot.projectScriptureText.presentation.autosizeMode,
          minFontSize: snapshot.projectScriptureText.presentation.minFontSize,
          autoSplit: snapshot.projectScriptureText.presentation.autoSplit,
          color: snapshot.projectScriptureText.presentation.textColor,
          backgroundColor: snapshot.projectScriptureText.presentation.backgroundColor,
          backgroundPath: snapshot.projectScriptureText.presentation.backgroundPath,
          lowerThirdColor: snapshot.projectScriptureText.presentation.lowerThirdTextColor,
          lowerThirdChromaKeyColor:
            snapshot.projectScriptureText.presentation.lowerThirdChromaKeyColor,
          lowerThirdFontFamily: snapshot.projectScriptureText.presentation.lowerThirdFontFamily,
          lowerThirdFontSize: snapshot.projectScriptureText.presentation.lowerThirdFontSize,
          lowerThirdBarBackgroundColor:
            snapshot.projectScriptureText.presentation.lowerThirdBarBackgroundColor,
          lowerThirdBarBackgroundPath:
            snapshot.projectScriptureText.presentation.lowerThirdBarBackgroundPath,
        }
      : {},
  );
  const nowIso = new Date().toISOString();
  const projectMetadata = projectMetadataFromSnapshot(snapshot, nowIso);
  const fileIndex = new Map();
  const queueSequence = [];
  const assets = [];
  const online = new Set();
  const fileEntries = [];
  let itemCounter = 0;

  function bundledArchivePathForFile(
    normalizedPath,
    kind,
    assetIndex,
    preferredName = "",
  ) {
    const folder = contentLocationForKind(kind);
    const prefix = `${String(assetIndex).padStart(4, "0")}_`;
    const safeBase = stableBundledBaseName(normalizedPath, preferredName);
    const bundledName = `${prefix}${safeBase}`;
    return `${folder}/${bundledName}`;
  }

  async function regularFileStat(filePath) {
    try {
      const info = await stat(filePath);
      return info.isFile() ? info : null;
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  }

  async function registerAssetForPath(filePath, fallback = {}, { cue = false } = {}) {
    reportProgress?.();
    if (!filePath || typeof filePath !== "string" || isRemoteMediaPath(filePath)) return null;
    const normalizedPath = /^file:\/\//i.test(filePath) ? fileUrlToPath(filePath) : filePath;
    const bundle = packMedia || fallback.forcePack === true;
    const live = fallback.liveSource;
    let pin = "";
    if (bundle && live?.mode === "linked" && live.strategy === "snapshot" && live.stagingTier === "full") {
      const requested = live.snapshotId || live.pinnedFileHash;
      if (requested) {
        pin = normalizeSnapshotId(requested);
        if (!pin) throw new Error(`Invalid media pin for ${filePath}`);
      }
    }
    // Cues can pin different versions. A working cue can also link to a file
    // that a theme embeds, so its storage mode is part of the asset identity.
    const key = JSON.stringify([normalizedPath, pin, bundle]);
    const existing = fileIndex.get(key);
    if (existing) return existing;

    const ext = path.extname(normalizedPath).toLowerCase();
    let source = normalizedPath;
    let info;
    if (pin && opts?.stagingDir) {
      const staged = stagedMediaPathForSnapshot(opts.stagingDir, normalizedPath, pin);
      info = await regularFileStat(staged);
      if (info) source = staged;
    }
    info ??= await regularFileStat(source);
    if (!info && pin) throw new Error(`Pinned media is unavailable: ${filePath}`);
    if (!info && bundle && fallback.missing !== true) {
      throw new Error(`Cannot bundle missing media: ${filePath}`);
    }
    if (!info && !cue) return null;
    const kind = classifyKindFromPath(normalizedPath);
    const index = fileIndex.size + 1;
    const assetId = makeId("asset", index);
    const modifiedTime = info ? statModifiedTime(info) : fallback.modifiedTime;
    const record = {
      id: assetId,
      kind,
      path: normalizedPath,
      originalPath: fallback.originalPath || normalizedPath,
      originalName: fallback.originalName || basenameAny(normalizedPath),
      mimeType: kind === "presentation"
        ? (ext === ".ppt" ? "application/vnd.ms-powerpoint" : "application/vnd.openxmlformats-officedocument.presentationml.presentation")
        : undefined,
      sizeBytes: info?.size ?? fallback.sizeBytes,
      modifiedTime,
      missingBehavior: "showPlaceholder",
      compatibilityWarnings: info ? [] : ["missing"],
    };
    if (!bundle || !info) {
      let fingerprint = assetFingerprintFields(fallback);
      if (info && opts?.autosave !== true && (!storedFileHashFromRecord(fingerprint) ||
          fallback.sizeBytes !== info.size || fallback.modifiedTime !== modifiedTime)) {
        try {
          fingerprint = baselineFileHashFields(await hashMediaFile(source));
        } catch {
          fingerprint = {};
        }
      }
      Object.assign(record, fingerprint);
    }
    const entry = { assetId, bundledPath: normalizedPath, missing: !info, bundled: false };
    assets.push(record);
    fileIndex.set(key, entry);
    if (bundle && info) {
      const captured = path.join(captureDir, assetId);
      const copied = await copyStableMediaWithSha256(source, captured, info, reportProgress);
      info = copied.info;
      record.modifiedTime = statModifiedTime(info);
      const storedFallbackHash = storedFileHashFromRecord(fallback);
      const reuseAutosaveHash =
        opts?.autosave === true &&
        !pin &&
        storedFallbackHash &&
        fallback.sizeBytes === info.size &&
        fallback.modifiedTime === record.modifiedTime;
      const hashTask = reuseAutosaveHash
        ? Promise.resolve(storedFallbackHash)
        : hashMediaFile(captured).catch((error) => {
            if (pin) throw new Error(`Cannot verify pinned media: ${filePath}`, { cause: error });
            return undefined;
          });
      const shaTask = copied.sha256 ? Promise.resolve(copied.sha256) : sha256File(captured, reportProgress);
      const [hashResult, shaResult] = await Promise.allSettled([hashTask, shaTask]);
      if (hashResult.status === "rejected") throw hashResult.reason;
      if (shaResult.status === "rejected") throw shaResult.reason;
      const fingerprint = hashResult.value;
      const integritySha256 = shaResult.value;
      if (pin && fingerprint !== pin) throw new Error(`Pinned media does not match: ${filePath}`);
      const archivePath = bundledArchivePathForFile(normalizedPath, kind, index, record.originalName);
      entry.bundled = true;
      entry.bundledPath = archivePath;
      record.path = archivePath;
      record.sizeBytes = (await stat(captured)).size;
      if (fingerprint) Object.assign(record, baselineFileHashFields(fingerprint));
      Object.assign(record, packedIntegrityFields(integritySha256));
      fileEntries.push({ realPath: captured, path: archivePath, uncompressedSize: record.sizeBytes, compress: false });
    }
    return entry;
  }

  async function themeForProjectArchive(theme) {
    const copy = cloneJsonValue(theme);
    if (!copy || typeof copy !== "object") return copy;

    for (const asset of Array.isArray(copy.assets) ? copy.assets : []) {
      if (!asset || typeof asset !== "object") continue;
      const sourcePath = [
        asset.managedPath,
        asset.sourcePath,
        asset.assetUrl,
        path.isAbsolute(asset.path || "") ? asset.path : "",
      ].find(value => typeof value === "string" && value.length > 0);
      delete asset.projectAssetId;
      const projectAsset = await registerAssetForPath(sourcePath, {
        originalPath: sourcePath,
        originalName: asset.name || basenameAny(sourcePath || asset.path || ""),
        forcePack: true,
      });
      if (projectAsset?.assetId) asset.projectAssetId = projectAsset.assetId;
      delete asset.assetUrl;
      delete asset.managedPath;
      delete asset.sourcePath;
    }

    for (const profileSet of Object.values(copy.profiles || {})) {
      for (const profile of Object.values(profileSet || {})) {
        for (const background of [profile?.canvas?.background, profile?.backdrop?.background]) {
          if (!background || typeof background !== "object" || background.assetId) continue;
          if (background.type !== "image" && background.type !== "video") continue;
          const sourcePath = background.assetUrl || background.url || background.path || "";
          delete background.projectAssetId;
          const projectAsset = await registerAssetForPath(sourcePath, {
            originalPath: sourcePath,
            originalName: background.name || basenameAny(sourcePath),
            forcePack: true,
          });
          if (projectAsset?.assetId) {
            background.projectAssetId = projectAsset.assetId;
            background.path = projectAsset.bundledPath;
            delete background.url;
          }
          delete background.assetUrl;
        }
      }
    }
    return copy;
  }

  async function itemThemeForProjectArchive(itemTheme) {
    const copy = cloneJsonValue(itemTheme);
    if (!copy || typeof copy !== "object") return copy;
    if (copy.snapshot && typeof copy.snapshot === "object") {
      copy.snapshot = await themeForProjectArchive(copy.snapshot);
    }
    for (const profile of Object.values(copy.overrides || {})) {
      for (const background of [profile?.canvas?.background, profile?.backdrop?.background]) {
        if (!background || typeof background !== "object" || background.assetId) continue;
        if (background.type !== "image" && background.type !== "video") continue;
        const sourcePath = background.assetUrl || background.url || background.path || "";
        delete background.projectAssetId;
        const projectAsset = await registerAssetForPath(sourcePath, {
          originalPath: sourcePath,
          originalName: background.name || basenameAny(sourcePath),
          forcePack: true,
        });
        if (projectAsset?.assetId) {
          background.projectAssetId = projectAsset.assetId;
          background.path = projectAsset.bundledPath;
          delete background.url;
        }
        delete background.assetUrl;
      }
    }
    return copy;
  }

  async function projectThemesForProjectArchive(projectThemes) {
    const copy = cloneJsonValue(projectThemes);
    if (!copy || typeof copy !== "object") return copy;
    for (const snapshot of Object.values(copy.snapshots || {})) {
      if (snapshot?.theme && typeof snapshot.theme === "object") {
        snapshot.theme = await themeForProjectArchive(snapshot.theme);
      }
    }
    return copy;
  }

  const projectThemesForArchive = await projectThemesForProjectArchive(
    snapshot?.projectThemes,
  );

  const deckSnapshotsForExport = new WeakMap();

  async function registerDeckMediaRef(holder, key = "path", idKey = "assetId") {
    if (!holder || typeof holder !== "object") return;
    // IDs are local to one archive. A missing link must not alias a new asset.
    delete holder[idKey];
    if (typeof holder[key] !== "string") return;
    const originalPath = holder[key];
    const asset = await registerAssetForPath(originalPath, {
      originalPath,
      originalName: basenameAny(originalPath),
    });
    if (!asset?.assetId) return;
    holder[idKey] = asset.assetId;
    if (packMedia && asset.bundledPath) holder[key] = asset.bundledPath;
  }

  async function deckSnapshotForArchive(item) {
    const deck = item?.deckSnapshot;
    if (!deck || typeof deck !== "object") return null;
    // Same-id cues may contain independently edited documents.
    if (deckSnapshotsForExport.has(item)) {
      return deckSnapshotsForExport.get(item);
    }
    const copy = cloneJsonValue(deck);
    await registerDeckMediaRef(copy?.theme, "backgroundPath", "backgroundAssetId");
    for (const page of Array.isArray(copy?.pages) ? copy.pages : []) {
      await registerDeckMediaRef(page?.background);
      for (const obj of Array.isArray(page?.objects) ? page.objects : []) {
        await registerDeckMediaRef(obj?.background);
        await registerDeckMediaRef(obj?.image);
      }
    }
    deckSnapshotsForExport.set(item, copy);
    return copy;
  }

  for (const item of queue) {
    if (!item || isLegacySlideQueueItem(item)) {
      continue;
    }
    if (item.type === "section") {
      itemCounter += 1;
      queueSequence.push({
        id: item.id,
        label: normalizeQueueSectionLabel(item.name || item.label),
        type: "section",
        collapsed: item.collapsed === true,
        parentId: normalizedScheduleIdentity(item.parentId) || null,
        ...scheduleNoteFields(item),
      });
      continue;
    }
    if (typeof item.path !== "string" || item.path.length === 0) {
      continue;
    }
    if (
      item.type === "bible" ||
      (typeof item.path === "string" && item.path.startsWith(BIBLE_URI_PREFIX))
    ) {
      itemCounter += 1;
      const scripture = bibleProjectReferenceOnly({
        ...(item.bible || {}),
        currentSlideId:
          item.currentSlideId || item.bible?.currentSlideId || undefined,
        currentLowerThirdSlideId:
          item.bible?.currentLowerThirdSlideId || undefined,
      }, {
        pathEntry: parseBibleArchivePath(item.path),
      });
      const backgroundAsset = await registerAssetForPath(scripture.backgroundPath, {
        originalPath: scripture.backgroundPath,
        originalName: basenameAny(scripture.backgroundPath || ""),
      });
      const scripturePath = bibleArchivePath(scripture.reference, scripture.version);
      const projectScripture = {
        ...scripture,
        backgroundAssetId: backgroundAsset?.assetId,
      };
      const itemTheme = await itemThemeForProjectArchive(item.itemTheme);
      if (itemTheme) projectScripture.itemTheme = itemTheme;
      queueSequence.push({
        ...sequenceQueueIdentityFields(item),
        ...scheduleNoteFields(item),
        label: `${scripture.reference || ""} ${scripture.version || "KJV"}`.trim() || "Bible",
        type: "scripture",
        source: {
          kind: "generated",
          path: scripturePath,
        },
        scripture: projectScripture,
        itemTheme,
        currentSlideId: scripture.currentSlideId,
        transition: slideTransitionOverrideSnapshot(item.transition),
        playback: {
          startTime: 0,
          volume: Number.isFinite(item.cueVolume) ? item.cueVolume : undefined,
          loop: false,
          autoAdvance: item.autoAdvance !== false,
        },
        routing: {
          main: true,
          stage: false,
          stream: true,
          ndi: false,
          alpha: "none",
        },
      });
      continue;
    }
    if (
      item.type === "song" ||
      item.type === "deck" ||
      (typeof item.path === "string" && item.path.startsWith(SONG_URI_PREFIX)) ||
      item.songSnapshot ||
      item.deckSnapshot
    ) {
      itemCounter += 1;
      const snapshot = item.songSnapshot && typeof item.songSnapshot === "object"
        ? item.songSnapshot
        : null;
      const songId =
        snapshot?.id ||
        item.deckSnapshot?.id ||
        parseSongArchivePath(item.path) ||
        item.source?.songId ||
        item.source?.deckId ||
        makeId("song", itemCounter);
      const render = item.render && typeof item.render === "object" ? { ...item.render } : {};
      const backgroundAsset = await registerAssetForPath(render.backgroundPath, {
        originalPath: render.backgroundPath,
        originalName: basenameAny(render.backgroundPath || ""),
      });
      if (backgroundAsset?.assetId) {
        render.backgroundAssetId = backgroundAsset.assetId;
      }
      const deckSnapshot = await deckSnapshotForArchive(item);
      const itemTheme = await itemThemeForProjectArchive(item.itemTheme);
      const source = {
        kind: item.source?.kind || (item.type === "deck" ? "deck" : "library"),
        songId,
        path: item.type === "deck" ? `deck://${encodeURIComponent(songId)}` : songArchivePath(songId),
      };
      if (item.type === "deck" && (item.source?.deckId || deckSnapshot?.id)) {
        source.kind = "deck";
        source.deckId = item.source?.deckId || deckSnapshot.id;
      }
      if (item.source?.pageId || item.render?.currentSectionId) {
        source.pageId = item.source?.pageId || item.render.currentSectionId;
      }
      queueSequence.push({
        ...sequenceQueueIdentityFields(item),
        ...scheduleNoteFields(item),
        label: item.name || snapshot?.title || "Song",
        type: item.type === "deck" ? "deck" : "song",
        source,
        songSnapshot: deckSnapshot ? undefined : snapshot,
        deckSnapshot: deckSnapshot || undefined,
        sequence: item.sequence,
        currentSlideId:
          typeof item.currentSlideId === "string"
            ? item.currentSlideId
            : typeof render.currentSlideId === "string"
              ? render.currentSlideId
              : undefined,
        currentSequenceEntryId:
          typeof item.currentSequenceEntryId === "string"
            ? item.currentSequenceEntryId
            : typeof item.sequence?.currentSequenceEntryId === "string"
              ? item.sequence.currentSequenceEntryId
              : undefined,
        render,
        itemTheme,
        transition: slideTransitionOverrideSnapshot(item.transition),
        playback: {
          startTime: 0,
          volume: Number.isFinite(item.cueVolume) ? item.cueVolume : undefined,
          loop: false,
          autoAdvance: item.autoAdvance !== false,
        },
        routing: {
          main: true,
          stage: false,
          stream: true,
          ndi: false,
          alpha: "none",
        },
      });
      continue;
    }
    const sourcePath = item.path;
    const isFileUrl = /^file:\/\//i.test(sourcePath);
    const normalizedPath = isFileUrl ? fileUrlToPath(sourcePath) : sourcePath;
    const isExternalUrl = isRemoteMediaPath(sourcePath);
    if (isExternalUrl) online.add(item.name || sourcePath);
    const asset = await registerAssetForPath(sourcePath, item, { cue: true });
    const assetId = asset?.assetId;
    const bundledPath = asset?.bundledPath || normalizedPath;
    const sourceKind = asset?.missing ? "missing" : asset?.bundled ? "bundled" : "external";
    itemCounter += 1;
    const kind = classifyKindFromPath(sourcePath);
    const isPresentation = kind === "presentation";
    const queueLiveSource = !isExternalUrl
      ? liveSourceFields(item.liveSource, normalizedPath, {
          mode: packMedia ? "packaged" : "linked",
        })
      : undefined;
    queueSequence.push({
      ...sequenceQueueIdentityFields(item),
      ...scheduleNoteFields(item),
      label: item.name || basenameAny(sourcePath),
      type: isPresentation ? "presentation" : "media",
      assetId: assetId || undefined,
      source: {
        kind: sourceKind,
        path: bundledPath,
        mediaId: assetId || undefined,
        missingBehavior: sourceKind === "missing" ? "showPlaceholder" : undefined,
      },
      presentationPath: isPresentation ? bundledPath : undefined,
      transition: ["presentation", "image", "video"].includes(kind) ? slideTransitionOverrideSnapshot(item.transition) : undefined,
      liveSource: queueLiveSource,
      networkSource: item.networkSource && typeof item.networkSource === "object"
        ? cloneJsonValue(item.networkSource)
        : undefined,
      startSlide:
        Number.isFinite(item.pptxSlideIndex) && item.pptxSlideIndex >= 0
          ? item.pptxSlideIndex + 1
          : undefined,
      playback: {
        startTime: queueItemPlaybackStartTime(item),
        volume: Number.isFinite(item.cueVolume) ? item.cueVolume : undefined,
        loop: item.loop === true,
        autoAdvance: item.autoAdvance !== false,
      },
      routing: {
        main: true,
        stage: false,
        stream: true,
        ndi: false,
        alpha: "none",
      },
    });
  }

  const projectScriptureBackgroundAsset = await registerAssetForPath(
    projectScriptureOverrides.backgroundPath,
    {
      originalPath: projectScriptureOverrides.backgroundPath,
      originalName: basenameAny(projectScriptureOverrides.backgroundPath || ""),
    },
  );
  const projectScriptureLowerThirdBarBackgroundAsset = await registerAssetForPath(
    projectScriptureOverrides.lowerThirdBarBackgroundPath,
    {
      originalPath: projectScriptureOverrides.lowerThirdBarBackgroundPath,
      originalName: basenameAny(projectScriptureOverrides.lowerThirdBarBackgroundPath || ""),
    },
  );

  const audio = snapshot?.backgroundAudio;
  const backgroundAudioAsset = await registerAssetForPath(audio?.path, {
    originalName: audio?.name,
  }, { cue: true });
  if (packMedia && audio?.path && !backgroundAudioAsset?.bundled) {
    throw new Error("Cannot bundle missing background audio");
  }
  const queueJson = {
    // Only recovery snapshots retain navigation. Cue IDs survive filtered entries.
    autosave: opts.autosave === true ? {
      id: opts.autosaveId,
      projectPath: snapshot.projectPath || "",
      modified: snapshot.modified,
      needsSaveAs: snapshot.needsSaveAs,
      currentMode: snapshot.currentMode,
      currentCueId: queue[snapshot.currentQueueIndex]?.id,
      previewCueId: queue[snapshot.previewCueIndex]?.id,
    } : undefined,
    backgroundAudioAssetId: backgroundAudioAsset?.assetId,
    id: "queue_main",
    name: "EMS Project",
    loopQueue: false,
    created: nowIso,
    modified: nowIso,
    projectThemes:
      projectThemesForArchive && typeof projectThemesForArchive === "object"
        ? projectThemesForArchive
        : undefined,
    projectScriptureText: (() => {
      const scriptureText = projectScriptureTextFromOverrides(projectScriptureOverrides);
      if (!scriptureText) return undefined;
      if (scriptureText.themeOverrides?.background) {
        scriptureText.themeOverrides.background.assetId = projectScriptureBackgroundAsset?.assetId;
      }
      if (scriptureText.presentation) {
        scriptureText.presentation.backgroundAssetId = projectScriptureBackgroundAsset?.assetId;
        scriptureText.presentation.lowerThirdBarBackgroundAssetId =
          projectScriptureLowerThirdBarBackgroundAsset?.assetId;
      }
      return scriptureText;
    })(),
    sequence: queueSequence,
  };
  const assetsJson = { assets };
  const projectOutputHold =
    snapshot?.projectOutputHold && typeof snapshot.projectOutputHold === "object"
      ? snapshot.projectOutputHold
      : null;
  let outputHoldExport = null;
  if (typeof projectOutputHold?.logoPath === "string" && projectOutputHold.logoPath.length > 0) {
    const logoAsset = await registerAssetForPath(projectOutputHold.logoPath, {
      originalPath: projectOutputHold.logoPath,
      originalName: basenameAny(projectOutputHold.logoPath),
      forcePack: true,
    });
    if (logoAsset?.assetId) {
      outputHoldExport = {
        logoFit: projectOutputHold.logoFit === "cover" ? "cover" : "contain",
        logoBackground:
          typeof projectOutputHold.logoBackground === "string" &&
          projectOutputHold.logoBackground.length > 0
            ? projectOutputHold.logoBackground
            : "#000000",
        logoAssetId: logoAsset.assetId,
        holdTransitionDurationMs:
          Number.isFinite(projectOutputHold.holdTransitionDurationMs) &&
          projectOutputHold.holdTransitionDurationMs >= 0
            ? Math.min(3000, Math.round(projectOutputHold.holdTransitionDurationMs))
            : 350,
      };
    }
  }
  const outputsJson = {
    outputs: [],
    ...(snapshot?.projectOutputs && typeof snapshot.projectOutputs === "object"
      ? { configuration: snapshot.projectOutputs }
      : {}),
    ...(outputHoldExport ? { outputHold: outputHoldExport } : {}),
  };
  const diagnosticsJson = {
    lastValidated: nowIso,
    status: "clean",
    warnings: [],
    errors: [],
  };

  const queueBuf = Buffer.from(canonicalJson(queueJson), "utf8");
  const assetsBuf = Buffer.from(canonicalJson(assetsJson), "utf8");
  const outputsBuf = Buffer.from(canonicalJson(outputsJson), "utf8");
  const diagnosticsBuf = Buffer.from(canonicalJson(diagnosticsJson), "utf8");

  const songBuffers = [];
  const processedSongs = new Set();
  const deckBuffers = [];
  const processedDecks = new Set();
  for (const item of queue) {
    if (!item) continue;
    if (item.type === "song" || item.songSnapshot) {
      const songSnap = item.songSnapshot;
      const songId = songSnap?.id || parseSongArchivePath(item.path) || item.source?.songId;
      if (songId && !processedSongs.has(songId) && songSnap) {
        processedSongs.add(songId);
        const normalized = normalizeToSongAST(songSnap);
        songBuffers.push({
          path: `songs/${songId}.json`,
          buffer: Buffer.from(canonicalJson(normalized), "utf8"),
        });
      }
    }
    const deckSnap = await deckSnapshotForArchive(item);
    if (deckSnap && deckSnap.id && !processedDecks.has(deckSnap.id)) {
      processedDecks.add(deckSnap.id);
      deckBuffers.push({
        path: `slides/${deckSnap.id}.json`,
        buffer: Buffer.from(canonicalJson(deckSnap), "utf8"),
      });
    }
  }

  const hashes = {
    "queue.json": await sha256Buffer(queueBuf),
    "assets.json": await sha256Buffer(assetsBuf),
    "outputs.json": await sha256Buffer(outputsBuf),
    "diagnostics.json": await sha256Buffer(diagnosticsBuf),
  };
  for (const entry of songBuffers) {
    hashes[entry.path] = await sha256Buffer(entry.buffer);
  }
  for (const entry of deckBuffers) {
    hashes[entry.path] = await sha256Buffer(entry.buffer);
  }
  for (const entry of assets) {
    const archivePath = typeof entry?.path === "string" ? entry.path : "";
    const integrityHash = normalizeSha256Hex(entry?.integrityHash);
    if (isPackedArchiveMediaPath(archivePath) && integrityHash) {
      hashes[archivePath] = integrityHash;
    }
  }

  const manifestJson = {
    schemaVersion: PROJECT_FILE_SCHEMA_VERSION,
    format: "EMS Project",
    formatExtension: "emproj",
    application: {
      name: applicationInfo.name,
      version: applicationInfo.version,
      platform: process.platform,
    },
    project: projectMetadata,
    storage: packMedia
      ? { mode: "packed", mediaPolicy: "bundled", pathMode: "relative" }
      : { mode: "working", mediaPolicy: "external", pathMode: "mixed" },
    features: {
      media: true,
      presentations: true,
      themes: Boolean(snapshot?.projectThemes) || queue.some(item => item?.itemTheme),
      scriptures: true,
      ccli: false,
    },
    integrity: {
      algorithm: "sha256",
      generatedAt: nowIso,
      hashes,
    },
    compatibility: {
      minimumReaderSchemaVersion: PROJECT_FILE_SCHEMA_VERSION,
      unknownFields: "preserve",
      unknownCueTypes: "showPlaceholder",
    },
  };
  const manifestBuf = Buffer.from(canonicalJson(manifestJson), "utf8");
  const manifestHash = await sha256Buffer(manifestBuf);
  const archiveComment = buildProjectArchiveComment({
    application: applicationInfo,
    manifestHash,
    projectGuid: projectMetadata.guid,
    savedAt: nowIso,
  });
  const mimeBuf = Buffer.from(`${MIME_TYPE}\n`, "utf8");

  // Use a per-save temp path so overlapping saves do not race on the same file.
  const tmpPath = path.join(captureDir, "project.zip");
  const bakPath = `${projectPath}.bak`;
  const zipBuffers = [
    { path: "mimetype", buffer: mimeBuf, compress: false },
    { path: "manifest.json", buffer: manifestBuf, compress: true },
    { path: "queue.json", buffer: queueBuf, compress: true },
    { path: "assets.json", buffer: assetsBuf, compress: true },
    { path: "outputs.json", buffer: outputsBuf, compress: true },
    { path: "diagnostics.json", buffer: diagnosticsBuf, compress: true },
    ...songBuffers.map((entry) => ({
      path: entry.path,
      buffer: entry.buffer,
      compress: true,
    })),
    ...deckBuffers.map((entry) => ({
      path: entry.path,
      buffer: entry.buffer,
      compress: true,
    })),
  ];

  // Apply the reader's limits before replacing an existing project.
  const budget = createProjectArchiveBudget();
  for (const { path, buffer } of zipBuffers) {
    accountProjectArchiveEntry(budget, { uncompressedSize: buffer.length }, path);
  }
  for (const file of fileEntries) accountProjectArchiveEntry(budget, file, file.path);
  await addZipFromBuffersAndFiles(tmpPath, zipBuffers, fileEntries, archiveComment, reportProgress);
  if (opts?.autosave !== true) {
    const backup = path.join(captureDir, "previous.zip");
    let hasPrevious = true;
    try {
      await copyFile(projectPath, backup, constants.COPYFILE_FICLONE);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      hasPrevious = false;
    }
    if (hasPrevious) await rename(backup, bakPath);
  }
  await rename(tmpPath, projectPath);
  return {
    ok: true,
    filePath: projectPath,
    projectGuid: projectMetadata.guid,
    projectCreated: projectMetadata.created,
    ...(packMedia ? { summary: {
      packaged: assets.filter(asset => asset.compatibilityWarnings.length === 0).map(asset => asset.originalName),
      missing: assets.filter(asset => asset.compatibilityWarnings.includes("missing")).map(asset => asset.originalPath),
      online: [...online],
    } } : {}),
  };
}

// Serialize writes to the same archive. Atomic rename prevents partial files,
// but without ordering an older, slower save can still replace a newer one.
const projectSaveQueues = new Map();

export function saveEmprojSnapshot(projectPath, snapshot, appInfo = {}, opts = {}) {
  const queueKey = path.resolve(projectPath);
  const previous = projectSaveQueues.get(queueKey) || Promise.resolve();
  const save = previous
    .catch(() => {})
    .then(async () => {
      const parent = path.dirname(queueKey);
      await mkdir(parent, { recursive: true });
      const captureDir = await mkdtemp(path.join(parent, ".ems-save-"));
      try {
        return await saveEmprojSnapshotUnlocked(projectPath, snapshot, appInfo, opts, captureDir);
      } finally {
        await rm(captureDir, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
          console.error("Failed to remove project save workspace:", captureDir, error);
        });
      }
    });
  projectSaveQueues.set(queueKey, save);
  return save.finally(() => {
    if (projectSaveQueues.get(queueKey) === save) {
      projectSaveQueues.delete(queueKey);
    }
  });
}

export async function cleanupExtractedProjectMedia(snapshot) {
  const queue = Array.isArray(snapshot?.mediaQueue) ? snapshot.mediaQueue : [];
  const candidates = [];
  const addCandidate = value => {
    if (typeof value !== "string" || !value) return;
    if (/^file:\/\//i.test(value)) {
      try { candidates.push(fileUrlToPath(value)); } catch {}
      return;
    }
    candidates.push(value);
  };
  const collectTheme = theme => {
    for (const asset of Array.isArray(theme?.assets) ? theme.assets : []) {
      addCandidate(asset?.assetUrl);
      addCandidate(asset?.managedPath);
      addCandidate(asset?.sourcePath);
    }
    for (const profileSet of Object.values(theme?.profiles || {})) {
      for (const profile of Object.values(profileSet || {})) {
        for (const background of [profile?.canvas?.background, profile?.backdrop?.background]) {
          addCandidate(background?.assetUrl);
          addCandidate(background?.path);
        }
      }
    }
  };
  const collectItemTheme = itemTheme => {
    collectTheme(itemTheme?.snapshot);
    for (const profile of Object.values(itemTheme?.overrides || {})) {
      for (const background of [profile?.canvas?.background, profile?.backdrop?.background]) {
        addCandidate(background?.assetUrl);
        addCandidate(background?.path);
      }
    }
  };
  for (const entry of queue) {
    addCandidate(entry?.path);
    addCandidate(entry?.render?.backgroundPath);
    addCandidate(entry?.bible?.backgroundPath);
    collectItemTheme(entry?.itemTheme);
  }
  for (const themeSnapshot of Object.values(snapshot?.projectThemes?.snapshots || {})) {
    collectTheme(themeSnapshot?.theme);
  }
  const roots = new Set();
  const snapshotRoot =
    snapshot && typeof snapshot === "object"
      ? extractedProjectRootBySnapshot.get(snapshot)
      : "";
  if (snapshotRoot && activeExtractedProjectRoots.has(snapshotRoot)) {
    roots.add(snapshotRoot);
  }
  for (const entryPath of candidates) {
    const resolvedEntryPath = path.resolve(entryPath);
    for (const activeRoot of activeExtractedProjectRoots) {
      if (
        resolvedEntryPath === activeRoot ||
        resolvedEntryPath.startsWith(`${activeRoot}${path.sep}`)
      ) {
        roots.add(activeRoot);
      }
    }
  }
  for (const root of roots) {
    try {
      await rm(root, { recursive: true, force: true });
      activeExtractedProjectRoots.delete(root);
    } catch {
      // best-effort temp cleanup
    }
  }
}
