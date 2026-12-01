#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { skipBalanced, skipValue } from "./extract-renderer-names.mjs";

const RENDERER_PATH = new URL("../src/control-window/app-renderer.mjs", import.meta.url);

const JS_WORDS = new Set(
  `
  abstract arguments await break case catch class const continue debugger default
  delete do else enum eval export extends false finally for function if implements
  import in instanceof interface let new null of package private protected public
  return static super switch this throw true try typeof undefined var void while
  with yield async from as
  Array Boolean Date Error JSON Map Math Number Object Promise RegExp Set String
  Symbol WeakMap WeakSet parseInt parseFloat isNaN isFinite NaN Infinity
  console window document localStorage sessionStorage navigator location history
  setTimeout clearTimeout setInterval clearInterval requestAnimationFrame
  cancelAnimationFrame queueMicrotask structuredClone fetch URL URLSearchParams
  Blob File FileReader FormData Headers Request Response AbortController
  MutationObserver ResizeObserver IntersectionObserver HTMLSelectElement HTMLElement
  Element Node NodeList DocumentFragment Event KeyboardEvent MouseEvent PointerEvent
  DragEvent CustomEvent Map WeakMap Set WeakSet Promise Intl crypto performance
  true false null undefined NaN Infinity globalThis
  `.trim().split(/\s+/),
);

const FEATURE_IMPORT_FILES = [
  "app-song-slides-workspace.mjs",
  "app-confidence-monitor.mjs",
  "app-bible-workspace.mjs",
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

function findDeclaration(src, name) {
  const re = new RegExp(
    `(?:^|\\n)((?:async\\s+function|function|let|const|var)\\s+${name}\\b)`,
  );
  const match = src.match(re);
  if (!match) return null;
  const keywordIndex = match.index + (match[0].startsWith("\n") ? 1 : 0);
  const keyword = match[1].split(/\s+/)[0] === "async" ? "function" : match[1].split(/\s+/)[0];
  let end;
  if (keyword === "function") {
    let scan = keywordIndex + match[1].length;
    while (scan < src.length && /\s/.test(src[scan])) scan += 1;
    if (src[scan] === "(") scan = skipBalanced(src, scan + 1, "(", ")");
    const bodyStart = src.indexOf("{", scan);
    if (bodyStart < 0) throw new Error(`No body for ${name}`);
    end = skipBalanced(src, bodyStart + 1, "{", "}");
  } else {
    const eq = src.indexOf("=", keywordIndex);
    end = skipValue(src, eq < 0 ? keywordIndex + match[1].length : eq + 1);
  }
  let start = keywordIndex;
  while (start > 0) {
    const before = src.slice(0, start).replace(/\s+$/, "");
    const lastNl = before.lastIndexOf("\n");
    const line = before.slice(lastNl + 1);
    if (line.startsWith("//") || line.startsWith("/*") || line.startsWith("*") || line.startsWith("*/")) {
      start = lastNl + 1;
      continue;
    }
    break;
  }
  if (start > 0 && src[start - 1] === "\n") start -= 1;
  return { name, kind: keyword, start, end, text: src.slice(start, end).replace(/^\n/, "") };
}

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
    if (c === "'" || c === '"' || c === "`") {
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === c) {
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
      names.add(src.slice(i, j));
      i = j;
      continue;
    }
    i += 1;
  }
  return names;
}

function isStatementAssignment(src, index) {
  let i = index - 1;
  while (i >= 0 && /[ \t]/.test(src[i])) i -= 1;
  if (i < 0) return true;
  return src[i] === ";" || src[i] === "{" || src[i] === "}" || src[i] === "\n" || src[i] === ")";
}

function remainingAssigns(src, name) {
  const plusPlus = new RegExp(`(?<![\\w$.])(?:\\+\\+|--)${name}\\b|(?<![\\w$.])${name}(?:\\+\\+|--)`);
  if (plusPlus.test(src)) return true;
  const assignRe = new RegExp(
    `(?<!(?:[\\w$.]|\\b(?:let|const|var)\\s))${name}\\s*(?:[+\\-*/]=|=(?!=))`,
    "g",
  );
  let match;
  while ((match = assignRe.exec(src))) {
    if (isStatementAssignment(src, match.index)) return true;
  }
  return false;
}

function rewriteRendererAssignments(src, rendererLets) {
  const names = [...rendererLets].sort((a, b) => b.length - a.length);
  let out = src;
  for (const name of names) {
    let passes = 0;
    while (passes < 8) {
      passes += 1;
      const replacements = [];
      const assignRe = new RegExp(
        `(?<!(?:[\\w$.]|\\b(?:let|const|var)\\s))${name}\\s*=(?!=)`,
        "g",
      );
      let match;
      while ((match = assignRe.exec(out))) {
        if (!isStatementAssignment(out, match.index)) continue;
        const exprStart = match.index + match[0].length;
        const end = skipValue(out, exprStart);
        let expr = out.slice(exprStart, end);
        const hadSemi = /;\s*$/.test(expr);
        expr = expr.replace(/;\s*$/, "").trim();
        replacements.push({
          start: match.index,
          end,
          text: `setSharedRendererState({ ${name}: ${expr} })${hadSemi ? ";" : ""}`,
        });
      }
      const plusPlusRe = new RegExp(`(?<![\\w$.])\\+\\+${name}\\b`, "g");
      while ((match = plusPlusRe.exec(out))) {
        replacements.push({
          start: match.index,
          end: match.index + match[0].length,
          text: `(setSharedRendererState({ ${name}: ${name} + 1 }), ${name})`,
        });
      }
      const postfixRe = new RegExp(`(?<![\\w$.])${name}(\\+\\+|--)`, "g");
      while ((match = postfixRe.exec(out))) {
        if (!isStatementAssignment(out, match.index)) continue;
        const op = match[1] === "++" ? "+" : "-";
        replacements.push({
          start: match.index,
          end: match.index + match[0].length,
          text: `setSharedRendererState({ ${name}: ${name} ${op} 1 })`,
        });
      }
      const plusEqRe = new RegExp(
        `(?<!(?:[\\w$.]|\\b(?:let|const|var)\\s))${name}\\s*\\+=`,
        "g",
      );
      while ((match = plusEqRe.exec(out))) {
        if (!isStatementAssignment(out, match.index)) continue;
        const exprStart = match.index + match[0].length;
        const end = skipValue(out, exprStart);
        let expr = out.slice(exprStart, end);
        const hadSemi = /;\s*$/.test(expr);
        expr = expr.replace(/;\s*$/, "").trim();
        replacements.push({
          start: match.index,
          end,
          text: `setSharedRendererState({ ${name}: ${name} + (${expr}) })${hadSemi ? ";" : ""}`,
        });
      }
      if (!replacements.length) break;
      replacements.sort((a, b) => a.start - b.start || b.end - a.end);
      const collapsed = [];
      for (const replacement of replacements) {
        if (collapsed.some((kept) => replacement.start >= kept.start && replacement.end <= kept.end)) {
          continue;
        }
        collapsed.push(replacement);
      }
      collapsed.sort((a, b) => b.start - a.start);
      for (const replacement of collapsed) {
        out = out.slice(0, replacement.start) + replacement.text + out.slice(replacement.end);
      }
    }
  }
  return out;
}

function existingImportNames(src) {
  const names = new Set();
  const importRe = /import\s+\{([\s\S]*?)\}\s+from\s+["'][^"']+["']/g;
  let match;
  while ((match = importRe.exec(src))) {
    for (const part of match[1].split(",")) {
      const ident = part.trim();
      if (!ident) continue;
      const [imported, alias] = ident.split(/\s+as\s+/);
      names.add(imported.trim());
      if (alias) names.add(alias.trim());
    }
  }
  return names;
}

function existingExportNames(src) {
  const block = src.match(/export \{\n([\s\S]*?)\n\};/);
  if (!block) return new Set();
  return new Set(block[1].split(",").map((part) => part.trim()).filter(Boolean));
}

function formatList(names, indent = "  ") {
  return names.map((name) => `${indent}${name},`).join("\n");
}

function insertFeatureImport(src, importText) {
  let lastEnd = -1;
  for (const file of FEATURE_IMPORT_FILES) {
    const needle = `} from "./${file}";`;
    const idx = src.indexOf(needle);
    if (idx >= 0) lastEnd = Math.max(lastEnd, idx + needle.length);
  }
  if (lastEnd < 0) throw new Error("Could not find a feature-module import to insert after");
  const nl = src[lastEnd] === "\n" ? lastEnd + 1 : lastEnd;
  return src.slice(0, nl) + importText + src.slice(nl);
}

function extractFeature({
  outputUrl,
  headerComment,
  namePattern,
  extraNames = [],
  keepNames = new Set(),
}) {
  const src = readFileSync(RENDERER_PATH, "utf8");
  const discovered = new Set(extraNames.filter((name) => !keepNames.has(name)));
  for (const match of src.matchAll(/^(?:async function|function|let|const) (\w+)/gm)) {
    const name = match[1];
    if (namePattern.test(name) && !keepNames.has(name)) discovered.add(name);
  }

  const decls = [];
  const missing = [];
  for (const name of [...discovered].sort()) {
    const decl = findDeclaration(src, name);
    if (!decl) missing.push(name);
    else decls.push(decl);
  }
  if (missing.length) throw new Error(`Could not find declarations: ${missing.join(", ")}`);

  const functionDecls = decls.filter((d) => d.kind === "function");
  const remainingWithoutFns = (() => {
    let next = src;
    for (const decl of [...functionDecls].sort((a, b) => b.start - a.start)) {
      next = next.slice(0, decl.start) + next.slice(decl.end);
    }
    return next;
  })();

  const keptLets = [];
  const extractDecls = decls.filter((decl) => {
    if (decl.kind === "function" || decl.kind === "const") return true;
    if (remainingAssigns(remainingWithoutFns, decl.name)) {
      keptLets.push(decl.name);
      return false;
    }
    return true;
  });

  extractDecls.sort((a, b) => a.start - b.start);
  const extractedNames = new Set(extractDecls.map((d) => d.name));
  let extractedBody = extractDecls.map((d) => d.text.trimEnd()).join("\n\n") + "\n";

  let remainingSrc = src;
  for (const decl of [...extractDecls].sort((a, b) => b.start - a.start)) {
    remainingSrc = remainingSrc.slice(0, decl.start) + remainingSrc.slice(decl.end);
  }
  remainingSrc = remainingSrc.replace(/\n{3,}/g, "\n\n");

  const remainingLets = new Set(
    [...remainingSrc.matchAll(/^(?:let|var) (\w+)/gm)].map((m) => m[1]),
  );
  extractedBody = rewriteRendererAssignments(extractedBody, remainingLets);

  const remainingDeclNames = new Set(
    [...remainingSrc.matchAll(/^(?:async function|function|let|const|var) (\w+)/gm)].map((m) => m[1]),
  );
  const rendererImported = existingImportNames(remainingSrc);
  const rendererAvailable = new Set([...remainingDeclNames, ...rendererImported]);

  const used = collectIdentifiers(extractedBody);
  const featureImports = new Set(
    [...used].filter(
      (name) =>
        rendererAvailable.has(name) && !extractedNames.has(name) && !JS_WORDS.has(name),
    ),
  );
  for (const name of rendererAvailable) {
    if (extractedNames.has(name) || JS_WORDS.has(name) || featureImports.has(name)) continue;
    if (new RegExp(`(?<![.\\w])${name}\\s*\\(`).test(extractedBody)) featureImports.add(name);
  }
  const importList = [...featureImports].sort();

  const header = `/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

/*
 * ${headerComment}
 */

`;
  const importBlock = `import {\n${formatList(importList)}\n} from "./app-renderer.mjs";\n\n`;
  const exportNames = [...extractedNames].sort();
  writeFileSync(
    outputUrl,
    `${header}${importBlock}${extractedBody}\nexport {\n${formatList(exportNames)}\n};\n`,
  );

  const stillNeeded = [...extractedNames]
    .filter((name) => new RegExp(`\\b${name}\\b`).test(remainingSrc))
    .sort();
  const featureFile = outputUrl.pathname.split("/").pop();
  let patched = insertFeatureImport(
    remainingSrc,
    `import {\n${formatList(stillNeeded)}\n} from "./${featureFile}";\n`,
  );

  const extraState = [...remainingLets].filter(
    (name) =>
      extractedBody.includes(`setSharedRendererState({ ${name}:`) &&
      !patched.includes(`if (Object.hasOwn(patch, "${name}"))`),
  );
  if (extraState.length) {
    patched = patched.replace(
      "function setSharedRendererState(patch) {\n",
      `function setSharedRendererState(patch) {\n${extraState
        .map((name) => `  if (Object.hasOwn(patch, "${name}")) ${name} = patch.${name};\n`)
        .join("")}`,
    );
  }

  const exportNamesExisting = existingExportNames(patched);
  const exportAdditions = [...new Set([...stillNeeded, ...importList])].filter(
    (name) => !exportNamesExisting.has(name),
  );
  if (exportAdditions.length) {
    patched = patched.replace("export {\n", `export {\n${formatList(exportAdditions)}\n`);
  }

  writeFileSync(RENDERER_PATH, patched);
  return {
    extracted: extractDecls.length,
    lines: extractedBody.split("\n").length,
    rendererLines: patched.split("\n").length,
    keptLets,
    extraState,
    stillNeeded: stillNeeded.length,
  };
}

const FEATURES = {
  network: {
    outputUrl: new URL("../src/control-window/app-network-preview.mjs", import.meta.url),
    headerComment:
      "Network preview: HLS, DASH, WebRTC, transport state, and schedule-item dialogs.",
    namePattern: /network|HlsNetwork|DashNetwork|YouTubeNetwork|MediaPreviewRtc/i,
    extraNames: ["handleMediaPreviewRtcSignal"],
    keepNames: new Set(),
  },
  preview: {
    outputUrl: new URL("../src/control-window/app-preview-controller.mjs", import.meta.url),
    headerComment:
      "PPTX preview, slide navigation, and PowerPoint thumbnail chrome.",
    namePattern: /pptx|Pptx/,
    extraNames: [],
    keepNames: new Set([
      "isQueueItemPptx",
      "PREVIEW_SURFACE_PPTX",
    ]),
  },
  project: {
    outputUrl: new URL("../src/control-window/app-project-session.mjs", import.meta.url),
    headerComment:
      "Project save/load/autosave, snapshots, relinking, and preflight checks.",
    namePattern:
      /Project(?!ion)|Autosave|preflight|Preflight|relink|Relink|Packed|portableProject|projectGuid|projectPath|projectStorage|projectCreated|projectSession|projectStage/i,
    extraNames: [
      "stampBaselineForQueueItems",
      "pinQueueMediaSources",
      "queueItemFingerprintSnapshotFields",
      "queueItemHasStoredFileHash",
      "queueItemHasSafeSnapshotPin",
      "queueItemNeedsDefaultSnapshotPin",
      "queueItemPreflightCheckPayload",
      "queueItemCanKeepOldMediaVersion",
      "liveSourceSnapshotFields",
      "refreshBaselinesAfterSave",
      "restoredQueueMediaType",
    ],
    keepNames: new Set([
      "generateProjectGuid",
      "normalizeProjectGuid",
      "beginProjectionPlaybackStartupSync",
      "finishProjectionPlaybackStartupSync",
      "pauseLivePreviewMirrorFromProjection",
      "previewMediaControlsLiveProjection",
      "updateAlertsSnapshot",
      "projectStageConfig",
    ]),
  },
  schedule: {
    outputUrl: new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url),
    headerComment:
      "Schedule queue rendering, selection, drag/drop, and insertion/removal.",
    namePattern:
      /renderQueue|insertQueueEntriesAt|removeFromQueue|reorderMediaQueue|enqueuePaths|clearMediaQueue|QueueSelection|queueDrop|selectedQueueItems|selectedQueueAnchor|selectedQueueIndex|ScheduleSong|onClearMediaQueue|toggleQueueItemAutoAdvance|queueInsertion|revealNewQueue|updateClearQueue|fallbackSelectedQueue|ensureScheduleSong|hideScheduleSong|showScheduleSong|installMediaQueue|nextPlayableQueueItemStageText/i,
    extraNames: [
      "selectedQueueItems",
      "selectedQueueAnchorIndex",
      "queueSelectionRangeAnchorIndex",
      "queueDragFromIndex",
      "queueDropIndicator",
      "queueDropIndicatorIndex",
      "queueInsertionSelectionExplicit",
      "recentlyAddedQueueItems",
      "recentlyAddedQueueItemsTimer",
      "ignoreNextQueueItemClick",
      "ignoreQueueItemClicksUntil",
      "queueItemClickTimer",
      "installMediaQueueListDelegation",
      "applyDroppedMediaPaths",
      "extractAndFilterDroppedMediaPaths",
      "reorderSelectedMediaQueue",
      "resumeQueueFromManualBoundaryIfReady",
    ],
    keepNames: new Set([
      "isQueueItemBible",
      "isQueueItemSong",
      "isQueueItemDeck",
      "isQueueItemAudio",
      "isQueueItemImage",
      "isQueueItemPptx",
      "isQueueItemVideo",
      "currentQueueIndex",
      "mediaQueue",
      "queueIndexInRange",
      "shiftQueueIndexesForInsertion",
      "insertQueueEntriesAfterSelection",
      "setSelectedQueueAnchor",
      "hideQueueDropIndicator",
      "nextPlayableQueueIndexAfter",
      "previousPlayableQueueIndexBefore",
      "firstPlayableQueueIndex",
      "isScheduleItemCurrentlyVisible",
      "isScheduleItemCurrentlyPlayable",
      "queueItemStageLabel",
    ]),
  },
  playback: {
    outputUrl: new URL("../src/control-window/app-presentation-playback.mjs", import.meta.url),
    headerComment:
      "Preview cue loading and the take-live / advance / slipstream playback state machine.",
    namePattern:
      /takeQueueItemLive|playCurrentQueueItem|advanceQueueAfterMediaWindowClosed|slipstreamQueueItem|trySlipstream|stopQueuePresentationUserClosed|loadQueueItemIntoPreviewCue|loadQueueItemIntoControlWindow|loadAudioQueueItemIntoPreviewCue|loadVideoQueueItemIntoPreviewCueOverlay|clearVideoPreviewCueOverlay|restorePreviewCueAfterPresentationStopped|handleMediaWindowClosed|beginLiveMediaWindowEpoch|claimMediaWindowEnd|closeActiveMediaWindowNow|handleRemoteMediaWindowTimeTick|updatePlayButtonOnMediaWindow/,
    extraNames: [
      "currentPreviewCue",
      "updatePreviewCueUI",
      "clearPreviewCue",
      "ensurePreviewCueVideoElement",
      "installPreviewCueVideoHandlers",
      "setPreviewCueVideoLocalAudio",
      "isAudioPreviewCueActive",
      "isVideoPreviewCueActive",
      "isPreviewCueVolumeActive",
      "getPreviewCueDisplayVolume",
      "clearCueAfterTake",
      "stopPreviewAudioCue",
    ],
    keepNames: new Set([
      "createMediaWindow",
      "nextPreviewLoadToken",
      "isCurrentPreviewLoad",
    ]),
  },
  outputs: {
    outputUrl: new URL("../src/control-window/app-live-outputs.mjs", import.meta.url),
    headerComment:
      "Live outputs: stage, alerts, live layers, audience text, and lower-third routing.",
    namePattern:
      /Alert|LiveLayers|AudienceText|LiveText|liveText|LowerThirdFor|sendAudience|rememberAudience|clearLiveText|hasLiveAudience|hasLiveLowerThird|canClearLiveText|updateClearLiveText|mediaSourceSupportsLowerThird|sendCachedStage|sendStageLayer|nextStageRevision|openStageControls|closeStageControls|ensureStageOutput|populateStageDisplay|showPrivateStage|clearPrivateStage|livePresentationForStage|syncStageContent|updateStageStatus|liveTheme|themedAudience|themedLowerThird|themeLowerThird|applyThemeToLive|applyLowerThirdOutput|syncLowerThirdFeature|audienceAlertDraft|READY_ALERT|LIVE_LAYER_PAGE/,
    extraNames: [
      "stageLayerRevisions",
      "stageContentCache",
      "currentAlertsSnapshot",
      "activeLiveLayersPage",
      "recentAlertMessages",
      "alertTokenDefinitionsDraft",
      "lastStageCountdownSecond",
      "nonTextPresentationObjects",
      "clearTextFromPresentationMessage",
      "shouldApplyLiveTextClearState",
      "hasAudienceOutputSelected",
      "hasLowerThirdOutputSelected",
      "selectedDisplayValueFromSelect",
    ],
    keepNames: new Set([
      "projectStageConfig",
      "navigationStateBeforeStage",
      "isBibleLowerThirdFeatureEnabled",
      "nextLowerThirdOutputUpdateToken",
      "lastLowerThirdBibleTextMessage",
      "lastAudienceBibleTextMessage",
      "lastAudienceSongTextMessage",
      "bibleLowerThirdOutputActive",
      "activeLowerThirdContentType",
      "queueItemStageLabel",
    ]),
  },
  hold: {
    outputUrl: new URL("../src/control-window/app-logo-hold.mjs", import.meta.url),
    headerComment:
      "Logo hold, output-hold recovery, and staged playback under hold.",
    namePattern: /LogoHold|OutputHold|OutputRecovery/,
    extraNames: [],
    keepNames: new Set(),
  },
  loop: {
    outputUrl: new URL("../src/control-window/app-media-loop.mjs", import.meta.url),
    headerComment:
      "Media loop controls, file-watch pinning, and pending media-update approval.",
    namePattern:
      /^(?:mediaLoop|loopEnabled|loopControl|loopTarget|loopCtl|setLoop|toggleLoop|applyLoop|updateLoop|syncMediaLoop|notifyMediaWindowLoop|activeMediaWindowSupportsLoop|queueLoop|pathLoop|liveLoop|queueItemSupportsLoop|mediaPathSupportsLoop|MediaWatch|PinnedMedia|MediaUpdate|mediaPin|applyPinned|scheduleMediaWatch|syncMediaWatches|queueItemUsesPackaged|resolveQueueItemMediaPath|resolveQueueMediaPath|queueItemMediaCacheBust|stagedMediaUrl|mediaReadPayload|refreshMissingFlags|liveSourcePinned|mediaUpdate)/,
    extraNames: [
      "applyPinnedMediaSource",
      "mediaPinPayloadForItem",
      "scheduleMediaWatchSync",
      "syncMediaWatches",
      "liveSourcePinnedModifiedTime",
      "queueItemUsesPackagedMedia",
      "resolveQueueItemMediaPath",
      "resolveQueueMediaPathByPath",
      "queueItemMediaCacheBust",
      "stagedMediaUrlForItem",
      "mediaReadPayloadForPath",
      "refreshMissingFlagsAndWarn",
      "mediaUpdateWarningFingerprint",
      "pendingMediaUpdateStatus",
      "pendingMediaUpdateMatches",
      "shouldPreserveReadyMediaUpdate",
      "applyMediaUpdateMissingFlag",
      "mediaUpdatePayloadQueueItemIds",
      "markQueueItemMediaUpdate",
      "approvePendingMediaUpdate",
      "keepPendingMediaUpdate",
      "queueItemNeedsPendingUpdateApproval",
      "ensurePendingMediaUpdateApproved",
    ],
    keepNames: new Set(),
  },
  surfaces: {
    outputUrl: new URL("../src/control-window/app-preview-surfaces.mjs", import.meta.url),
    headerComment:
      "Preview stack surfaces, video posters, empty-state, and restore-to-live helpers.",
    namePattern:
      /PreviewStack|previewStack|VideoPoster|videoPoster|PreviewEmpty|previewEmpty|restorePreviewToLive|restoreWorkspacePreview|queueItemUsesWorkspacePreview|resetPreviewSurface|clearVideoPoster|applyVideoPoster|installPreviewEmptyState|updatePreviewEmptyState|previewMediaSourcePath|currentPreviewSourcePath|previewElementSourceMatches|queueItemOwnsControlPreview|currentQueuePreviewItem|syncQueuePreviewMediaElements|restoreStagedPreviewPlayback/,
    extraNames: [
      "videoPosterRequestIds",
      "videoPosterSourcePaths",
      "nextVideoPosterRequestId",
    ],
    keepNames: new Set([
      "PREVIEW_SURFACE_LIVE",
      "PREVIEW_SURFACE_CUE_VIDEO",
      "PREVIEW_SURFACE_CUE_IMAGE",
      "PREVIEW_SURFACE_CUE_AUDIO",
      "PREVIEW_SURFACE_PPTX",
      "PREVIEW_SURFACE_BIBLE",
      "PREVIEW_SURFACE_SONGS",
      "PREVIEW_SURFACE_SLIDES",
      "hideBiblePreview",
      "isCurrentPreviewLoad",
      "nextPreviewLoadToken",
    ]),
  },
  chrome: {
    outputUrl: new URL("../src/control-window/app-operator-chrome.mjs", import.meta.url),
    headerComment:
      "Operator chrome: custom transport controls, volume, IPC, shortcuts, and operating-mode UI.",
    namePattern:
      /setupCustomMediaControls|setupGtkVolume|closeVolumePopup|syncGtkSlider|loadOpMode|installIPCHandler|installEvents|shortcutHandler|executeLiveCommand|modeSwitchHandler|populateDisplaySelect|setSBForm|updateDynUI|openSettingsControls|closeSettingsControls|openPreferencesWindow|renderGlobalNavigation|selectNavigation|installAdaptiveHeader|getFocusableControls|disableTabFocus|enableTabFocus|modeChangeFixups|preModeChangeFixups|addFilenameToTitlebar|removeFilenameFromTitlebar|changeAudioOutput|getAudioDevices|handleVolumeChange|installPreviewEventHandlers|consumePendingCueVolume|handleWindowMax|openMediaFilesDialog|installMediaOpenButton|updateHeaderAddMediaButton/,
    extraNames: [
      "gtkUpdateVolIcon",
      "audioOutputs",
      "audioContext",
      "audioSource",
      "cachedGetPlatformPromise",
      "getCachedPlatformOS",
      "navigationState",
      "navigationStateBeforeStage",
      "navigationStateBeforeSettings",
    ],
    keepNames: new Set(),
  },
  runtime: {
    outputUrl: new URL("../src/control-window/app-media-runtime.mjs", import.meta.url),
    headerComment:
      "Live media runtime: play/pause, local media handlers, countdown overlay, and audience media window.",
    namePattern:
      /playMedia|pauseMedia|unPauseMedia|createMediaWindow|playLocalMedia|loadLocalMedia|endLocalMedia|pauseLocalMedia|seekLocalMedia|seekingLocalMedia|handlePlaybackState|handlePlayPause|handleMediaseek|handleMediaPlayback|handleImageDisplay|handleCanPlayThrough|playAudioOnlyLocally|endLiveAudioPresentation|saveMediaFile|restoreMediaFile|resetVideoState|runPresentationStart|resetPIDOnSeek|hybridSync|timelineSync|waitForMetadata|vlCtl|isLiveStream|cleanRefs|loadedmetadataHandler|beginPidSeek|MediaCountdown|toggleLocalAudioOnly|isAudioOnlyQueuePresentationActive|isLocalAppWindowPresentationActive|syncPlayPauseIcon|refreshPreviewControlsForCurrentMedia|previewMediaControlsLiveProjection|waitForMediaElement|ensureLiveAudioElement|stopLiveAudioPresentation|ensurePreviewAudioElement|syncPreviewAudioTrackState|syncPreviewAudioCueAudibility|syncPreviewMediaAfterPresentationStateChange/,
    extraNames: [
      "isImg",
      "pidController",
      "pidSeeking",
      "pidSeekingResetTimer",
      "MEDIA_COUNTDOWN_DIGIT_COUNT",
      "countdownDigitNodes",
      "countdownDigitLastCode",
      "countdownHasDisplayedDigits",
      "mediaCountdownElement",
      "countdownDigitParent",
      "MEDIA_COUNTDOWN_CHAR_BY_CODE",
    ],
    keepNames: new Set(),
  },
  workspace: {
    outputUrl: new URL("../src/control-window/app-workspace-shell.mjs", import.meta.url),
    headerComment:
      "Workspace shell: show/hide Bible/songs/slides, sidebar resize, and Bible media-control wiring.",
    namePattern:
      /showBibleWorkspace|hideBibleWorkspace|showSongsWorkspace|hideSongsWorkspace|showSlidesWorkspace|hideSlidesWorkspace|showMediaWorkspace|isSlidesWorkspaceVisible|isSongsWorkspaceVisible|hideBiblePreview|installPreviewWorkspace|installBibleWorkspace|installSongsWorkspace|installSlidesWorkspace|isPreviewWorkspaceOverlay|pauseInactivePreviewBehindWorkspace|installBibleMediaControls|SongSidebar|DeckPages|verseNumbersFromSelector|verseSelectorFromReference|markAudiencePreviewTextSelection|markSongAudiencePreviewSelection/,
    extraNames: [
      "SONG_SIDEBAR_STORAGE_KEY",
      "DECK_PAGES_WIDTH_STORAGE_KEY",
      "SONG_SIDEBAR_DEFAULT_WIDTH",
      "SONG_SIDEBAR_MIN_WIDTH",
      "SONG_SIDEBAR_MAX_WIDTH",
      "DECK_PAGES_DEFAULT_WIDTH",
      "DECK_PAGES_MIN_WIDTH",
      "DECK_PAGES_MAX_WIDTH",
    ],
    keepNames: new Set(),
  },
};

const featureName = process.argv[2];
const config = FEATURES[featureName];
if (!config) {
  console.error(`Usage: extract-renderer-feature.mjs <${Object.keys(FEATURES).join("|")}>`);
  process.exit(1);
}

const result = extractFeature(config);
console.log(JSON.stringify({ feature: featureName, ...result }, null, 2));
