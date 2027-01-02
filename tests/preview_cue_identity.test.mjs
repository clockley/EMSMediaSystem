import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";
import { normalizeSnapshotId } from "../src/main-process/staging-index.mjs";
import { baselineFileHashFields } from "../src/shared/media-file-hash.mjs";
import { mediaSourceAsLocalPath, pathToMediaUrl } from "../src/shared/app-media-utils.mjs";

const presentationPlayback = await readFile(
  new URL("../src/control-window/app-presentation-playback.mjs", import.meta.url),
  "utf8",
);
const operatorChrome = await readFile(
  new URL("../src/control-window/app-operator-chrome.mjs", import.meta.url),
  "utf8",
);
const bibleWorkspace = await readFile(
  new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url),
  "utf8",
);
const songWorkspace = await readFile(
  new URL("../src/control-window/app-song-slides-workspace.mjs", import.meta.url),
  "utf8",
);
const mediaLoop = await readFile(
  new URL("../src/control-window/app-media-loop.mjs", import.meta.url),
  "utf8",
);
const mediaRuntime = await readFile(
  new URL("../src/control-window/app-media-runtime.mjs", import.meta.url),
  "utf8",
);
const previewSurfaces = await readFile(
  new URL("../src/control-window/app-preview-surfaces.mjs", import.meta.url),
  "utf8",
);
const logoHold = await readFile(
  new URL("../src/control-window/app-logo-hold.mjs", import.meta.url),
  "utf8",
);
const undoSource = await readFile(new URL("../src/control-window/app-queue-undo.mjs", import.meta.url), "utf8");
const queueItems = await readFile(new URL("../src/control-window/app-queue-items.mjs", import.meta.url), "utf8");
const renderer = await readFile(
  new URL("../src/control-window/app-queue-playback.mjs", import.meta.url),
  "utf8",
);
const projectSession = await readFile(
  new URL("../src/control-window/app-project-session.mjs", import.meta.url),
  "utf8",
);
const scheduleController = await readFile(
  new URL("../src/control-window/app-schedule-controller.mjs", import.meta.url),
  "utf8",
);
const previewController = await readFile(
  new URL("../src/control-window/app-preview-controller.mjs", import.meta.url),
  "utf8",
);
const liveOutputs = await readFile(
  new URL("../src/control-window/app-live-outputs.mjs", import.meta.url),
  "utf8",
);
const mediaWindow = await readFile(
  new URL("../src/media-window/media.mjs", import.meta.url),
  "utf8",
);
const mainProcess = await readFile(
  new URL("../src/main-process/main.mjs", import.meta.url),
  "utf8",
);

const mediaSources = await readFile(new URL("../src/control-window/app-media-sources.mjs", import.meta.url), "utf8");
const projectMedia = await readFile(new URL("../src/control-window/app-project-media.mjs", import.meta.url), "utf8");
const queueQueries = await readFile(new URL("../src/control-window/app-queue-queries.mjs", import.meta.url), "utf8");
const scheduleView = await readFile(new URL("../src/control-window/app-schedule-view.mjs", import.meta.url), "utf8");
function functionSource(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0, `missing ${startMarker}`);
  assert.ok(end > start, `missing ${endMarker}`);
  return source.slice(start, end);
}

test("preview cue ownership follows the selected item through reordering", () => {
  const helperMatch = presentationPlayback.match(
    /^function previewCueIndexForItem\([^]*?^\}/m,
  );
  assert.ok(helperMatch, "preview cue ownership helper exists");

  const before = { id: "before" };
  const target = { id: "target" };
  const context = vm.createContext({
    mediaQueue: [before, target],
    previewCueIndex: 1,
    isCurrentPreviewLoad: (token) => token === 7,
    target,
  });
  vm.runInContext(helperMatch[0], context);

  assert.equal(vm.runInContext("previewCueIndexForItem(target, 7)", context), 1);
  vm.runInContext("mediaQueue.splice(0, 2, target, mediaQueue[0]); previewCueIndex = 0", context);
  assert.equal(
    vm.runInContext("previewCueIndexForItem(target, 7)", context),
    0,
    "the same cue remains current at its new index",
  );
  assert.equal(
    vm.runInContext("previewCueIndexForItem(target, 6)", context),
    -1,
    "an obsolete load token cannot reclaim the cue",
  );
});

test("all asynchronous cue loaders validate item identity instead of the original index", () => {
  const cueLoader = functionSource(
    presentationPlayback,
    "async function loadQueueItemIntoPreviewCue(",
    "async function takeQueueItemLive(",
  );
  const videoLoader = functionSource(
    presentationPlayback,
    "async function loadVideoQueueItemIntoPreviewCueOverlay(",
    "function installPreviewCueVideoHandlers(",
  );
  const audioLoader = functionSource(
    presentationPlayback,
    "async function loadAudioQueueItemIntoPreviewCue(",
    "function clearVideoPreviewCueOverlay(",
  );

  assert.doesNotMatch(cueLoader, /previewCueIndex !== index/);
  assert.doesNotMatch(videoLoader, /previewCueIndex !== index/);
  assert.doesNotMatch(audioLoader, /previewCueIndex !== index/);
  assert.match(cueLoader, /previewCueIndexForItem\(item, token\)/);
  assert.match(videoLoader, /previewCueIndexForItem\(item, token\)/);
  assert.match(audioLoader, /previewCueIndexForItem\(item, token\)/);
  assert.match(videoLoader, /setCueStartTime\(committedIndex, actualStart\)/);
  assert.match(audioLoader, /setCueStartTime\(committedIndex, actualStart\)/);
});

test("item theme changes reload the surface that owns the item", () => {
  const ipcHandlers = functionSource(
    operatorChrome,
    "function installIPCHandler(",
    "async function populateDisplaySelect(",
  );
  const refreshStart = ipcHandlers.indexOf("const refreshThemedQueueItemPreview");
  const refreshEnd = ipcHandlers.indexOf('on("theme-applied-to-item"', refreshStart);
  const refresh = ipcHandlers.slice(refreshStart, refreshEnd);
  const clearStart = ipcHandlers.indexOf('on("theme-cleared-from-item"');
  const clearEnd = ipcHandlers.indexOf('on("songs-database-cleared"', clearStart);
  const clearHandler = ipcHandlers.slice(clearStart, clearEnd);

  assert.match(refresh, /index === previewCueIndex[\s\S]*?loadQueueItemIntoPreviewCue\(index\)/);
  assert.match(refresh, /index === currentQueueIndex[\s\S]*?loadQueueItemIntoControlWindow\(item/);
  assert.match(clearHandler, /refreshThemedQueueItemPreview\(index, mediaQueue\[index\]\)/);
});

test("standalone Scripture, song, and deck slipstreams use managed playback activation", () => {
  const bibleSlipstream = functionSource(
    bibleWorkspace,
    "async function slipstreamBiblePresentation(",
    "async function syncLiveBiblePresentation(",
  );
  const songSlipstream = functionSource(
    songWorkspace,
    "async function slipstreamSongTextToOutput(",
    "function liveSongAudienceTextMessageForClear(",
  );

  assert.match(bibleSlipstream, /activateAudienceSlipstream\(/);
  assert.match(songSlipstream, /activateAudienceSlipstream\(/);
  assert.doesNotMatch(bibleSlipstream, /await invoke\("slipstream-media-window"/);
  assert.doesNotMatch(songSlipstream, /await invoke\("slipstream-media-window"/);
});

test("Scripture splitting re-resolves item identity after its asynchronous work", () => {
  const split = functionSource(
    bibleWorkspace,
    "async function splitScheduledBiblePassageIntoVerses(",
    "\nexport {",
  );
  const finalLookup = split.lastIndexOf("mediaQueue.indexOf(originalItem)");
  const membershipCopy = split.indexOf("splitEntry.groupId = originalItem.groupId");
  const splice = split.indexOf("splitScheduleItem(currentIndex");

  assert.ok(finalLookup > split.indexOf("await queueEntriesForBibleScheduleEntry"));
  assert.ok(membershipCopy > finalLookup);
  assert.ok(splice > membershipCopy);
  assert.ok(splice > finalLookup);
  assert.match(split, /hasOwnProperty\.call\(\s*originalItem,\s*"groupId"/);
  assert.match(split, /currentIndex === currentQueueIndex && isQueuePresentationActive\(\)/);
  assert.doesNotMatch(split, /mediaQueue\.splice\(index,/);
});

test("deferred schedule insertion follows its captured after-anchor", () => {
  const capture = functionSource(
    scheduleView,
    "function captureQueueInsertionPoint(",
    "function captureQueueInsertionPointAfterSelection(",
  );
  const resolve = functionSource(
    scheduleView,
    "function resolveQueueInsertionPoint(",
    "function revealNewQueueEntries(",
  );
  const section = { id: "section" };
  const child = { id: "child" };
  const next = { id: "next" };
  const context = vm.createContext({
    mediaQueue: [section, child, next],
    section,
    child,
    next,
    Number,
    Math,
    Object,
  });
  vm.runInContext(`${capture}\n${resolve}`, context);
  vm.runInContext(
    'point = captureQueueInsertionPoint(2, { preference: "after" })',
    context,
  );
  vm.runInContext("mediaQueue.splice(0, 3, next, section, child)", context);

  assert.equal(vm.runInContext("resolveQueueInsertionPoint(point)", context), 3);
});

test("deferred schedule membership follows a captured section id", () => {
  const resolveGroup = functionSource(
    scheduleController,
    "function scheduleGroupIdForDropPlacement(",
    "function queueDropPlacementWithStableContext(",
  );
  const target = { id: "target", type: "section" };
  const other = { id: "other", type: "section" };
  const context = vm.createContext({
    mediaQueue: [other, target],
    isQueueItemSection: (item) => item?.type === "section",
    placement: { destinationGroupId: "target", sectionIndex: 0 },
  });
  vm.runInContext(resolveGroup, context);

  assert.equal(
    vm.runInContext("scheduleGroupIdForDropPlacement(placement)", context),
    "target",
  );
  vm.runInContext("mediaQueue.splice(1, 1)", context);
  assert.equal(
    vm.runInContext("scheduleGroupIdForDropPlacement(placement)", context),
    null,
  );
});

test("pending media refresh follows the item and reloads the surface that owns it", () => {
  const approve = functionSource(
    mediaLoop,
    "async function approvePendingMediaUpdate(",
    "function keepPendingMediaUpdate(",
  );
  const approval = approve.indexOf('await invoke("approve-media-refresh"');
  const currentLookup = approve.indexOf("mediaQueue.indexOf(item)", approval);

  assert.ok(currentLookup > approval);
  assert.match(approve, /slipstreamQueueItemAtIndex\(currentIndex/);
  assert.match(approve, /loadQueueItemIntoPreviewCue\(currentIndex\)/);
  assert.match(approve, /previewLoadToken: nextPreviewLoadToken\(\)/);
  assert.doesNotMatch(approve, /slipstreamQueueItemAtIndex\(index/);

  const ensureApproval = functionSource(
    mediaLoop,
    "async function ensurePendingMediaUpdateApproved(",
    "async function refreshMissingFlagsAndWarn(",
  );
  assert.match(ensureApproval, /mediaQueue\.indexOf\(item\)/);
  assert.match(ensureApproval, /approvePendingMediaUpdate\(currentIndex, item\)/);

  const takeLive = functionSource(
    presentationPlayback,
    "async function takeQueueItemLive(",
    "async function stopQueuePresentationUserClosed(",
  );
  assert.match(takeLive, /ensurePendingMediaUpdateApproved\(index, requestedItem\)/);
  assert.match(takeLive, /index = mediaQueue\.indexOf\(requestedItem\)/);

  const stageUnderHold = functionSource(
    logoHold,
    "async function prepareQueueItemUnderLogoHold(",
    "function hasActiveOutputRecoveryState(",
  );
  assert.match(stageUnderHold, /ensurePendingMediaUpdateApproved\(index, item\)/);
  assert.match(stageUnderHold, /index = mediaQueue\.indexOf\(item\)/);

  const switchLive = functionSource(
    renderer,
    "async function switchQueueItemLive(",
    "async function onQueueItemActivate(",
  );
  assert.match(switchLive, /ensurePendingMediaUpdateApproved\(index, item\)/);
  assert.match(switchLive, /index = mediaQueue\.indexOf\(item\)/);
});

test("preview image cleanup is scoped to the preview stack", () => {
  assert.doesNotMatch(mediaRuntime, /document\.querySelector\("img"\)/);
  assert.doesNotMatch(operatorChrome, /document\.querySelector\("img"\)/);
  assert.match(mediaRuntime, /document\.querySelector\("\.video-wrapper img#preview"\)/);
  assert.match(operatorChrome, /document\.querySelector\("\.video-wrapper img#preview"\)/);
});

test("staged preview restore cannot overwrite a newer selected item", () => {
  const restore = functionSource(
    previewSurfaces,
    "async function restoreStagedPreviewPlayback(",
    "function updatePreviewEmptyState(",
  );
  const resolve = restore.indexOf("await resolveQueueItemMediaPath(previewItem)");
  const ownershipCheck = restore.indexOf("if (!requestStillOwnsPreview())", resolve);
  const commit = restore.indexOf("activePreviewResolvedMediaFile: resolvedPath");

  assert.match(restore, /nextPreviewLoadToken\(\)/);
  assert.match(restore, /currentQueuePreviewItem\(\) === previewItem/);
  assert.ok(resolve >= 0 && ownershipCheck > resolve && commit > ownershipCheck);

  const sync = functionSource(
    previewSurfaces,
    "async function syncQueuePreviewMediaElements(",
    "async function restoreStagedPreviewPlayback(",
  );
  assert.match(sync, /mediaQueue\.indexOf\(previewItem\)/);
  assert.match(sync, /previewItem,/);
});

test("missing-media relinking follows each original item through queue edits", () => {
  const relink = functionSource(
    projectSession,
    "async function relinkMissingFilesDialog(",
    "async function openProjectDialog(",
  );

  assert.match(relink, /missingItemTargets = new Map/);
  assert.match(relink, /const target = missingItemTargets\.get\(match\.index\)/);
  assert.match(relink, /const currentIndex = mediaQueue\.indexOf\(item\)/);
  assert.match(relink, /pinQueueMediaSources\(relinkedItems/);
  assert.doesNotMatch(relink, /mediaQueue\[match\.index\]/);
});

test("scheduled song saves retain the edited queue item instead of its old index", () => {
  const save = functionSource(
    songWorkspace,
    "async function saveCurrentDeck(",
    "function resetCurrentSongToThemeDefault(",
  );

  assert.match(save, /const previous = currentSongThemeEditingContext\.queueItem/);
  assert.match(save, /const index = mediaQueue\.indexOf\(previous\)/);
  assert.match(save, /Object\.assign\(previous, updated\)/);
  assert.match(save, /currentSongThemeEditingContext\.queueItem = previous/);
  assert.doesNotMatch(save, /currentSongThemeEditingContext\.queueIndex/);
  assert.match(songWorkspace, /queueItem: currentSongQueueItem/);
});

test("next scheduled Scripture resolves and takes the same item after reordering", () => {
  const advance = functionSource(
    bibleWorkspace,
    "async function advanceToNextScheduledBibleText(",
    "async function advanceBibleLowerThirdCursor(",
  );

  const lookup = advance.indexOf("await resolvedBibleEntryForItem(nextItem");
  const currentLookup = advance.indexOf("mediaQueue.indexOf(nextItem)", lookup);
  assert.ok(lookup >= 0 && currentLookup > lookup);
  assert.match(advance, /Object\.assign\(nextItem/);
  assert.match(advance, /switchQueueItemLive\(currentNextIndex\)/);
  assert.doesNotMatch(advance, /mediaQueue\[nextIndex\] =/);
});

test("every deferred main-preview load has token and item ownership", () => {
  const loader = functionSource(
    presentationPlayback,
    "async function loadQueueItemIntoControlWindow(",
    "async function playCurrentQueueItem(",
  );
  const remove = functionSource(
    scheduleController,
    "function removeFromQueue(",
    "function setQueueItemAutoAdvance(",
  );
  const undo = functionSource(
    undoSource,
    "async function restoreQueueClearUndoSnapshot(",
    "export {",
  );
  const boundary = functionSource(
    renderer,
    "async function pauseQueuePresentationAtBoundary(",
    "export {",
  );

  assert.match(loader, /if \(!previewRequestStillOwnsMainSurface\(\)\) return false;/);
  assert.match(loader, /mediaQueue\[previewCueIndex\] === item/);
  assert.doesNotMatch(loader, /!activePresentationOwnsPreviewAudio\(\)\) return true/);
  assert.match(remove, /previewLoadToken: loadToken/);
  assert.match(remove, /const previewAudioItem = queueIndexInRange\(previewAudioCueIndex\)/);
  assert.match(remove, /previewAudioCueIndex: mediaQueue\.indexOf\(previewAudioItem\)/);
  assert.match(remove, /const liveAudioItem = queueIndexInRange\(liveAudioQueueIndex\)/);
  assert.match(remove, /liveAudioItem === removedItem \? -1 : mediaQueue\.indexOf\(liveAudioItem\)/);
  assert.match(undo, /previewLoadToken,\s*\}/);
  assert.match(boundary, /isCurrentPreviewLoad\(previewLoadToken\)/);
  assert.match(boundary, /mediaQueue\[currentQueueIndex\] !== item/);
});

for (const cancellationStage of ["resolution", "metadata", "rejected seek"]) {
  test(`cancelled slipstream cannot overwrite a newer preview after ${cancellationStage}`, async () => {
    const loader = functionSource(
      presentationPlayback,
      "async function loadQueueItemIntoControlWindow(",
      "async function playCurrentQueueItem(",
    );
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    let ownsTransition = true;
    const mutations = [];
    const noop = () => {};
    const item = { path: "/old.mp4", name: "Old preview" };
    const video = {
      pause: noop, removeAttribute: noop, load: noop,
      currentTime: 0, duration: 60,
    };
    const context = {
      video, mediaQueue: [item], currentQueueIndex: 0, previewCueIndex: -1,
      mediaPlayerInputState: {}, audioOnlyFile: false, playingMediaAudioOnly: false,
      queueIndexInRange: index => index === 0,
      activePresentationOwnsPreviewAudio: () => false,
      isQueueItemBible: () => false, isQueueItemPptx: () => false, isQueueItemImage: () => false,
      isQueueItemDeck: () => false, isQueueItemSong: () => false,
      queueItemIsLiveEdgeStream: () => false, isQueueItemAudio: () => false,
      isImg: () => false, isNetworkStreamSource: () => false,
      selectNavigationForQueueItem: noop, resolveQueuePresentationVideo: noop,
      updateQueueFileLabel: noop, syncMediaLoopState: noop,
      hideBiblePreview: noop, hideSongsWorkspace: noop, hideSlidesWorkspace: noop,
      restoreNonPptxPreviewSurface: noop, stopNetworkPreviewRtcCapture: noop,
      teardownNetworkPreviewStreamingPlayers: noop, resetNetworkPreviewStatus: noop,
      clearVideoPoster: noop, queueItemMediaCacheBust: () => "",
      document: { querySelector: () => null, getElementById: () => null },
      setSharedRendererState: state => mutations.push(state),
      handleMediaPlayback: (...args) => mutations.push(args),
      handleImageDisplay: noop, refreshPreviewControlsForCurrentMedia: noop,
      mediaElementLoadedAudioOnly: () => { mutations.push("audio detection"); return false; },
      resolveQueueItemMediaPath: () => cancellationStage === "resolution" ? pending : "/resolved-old.mp4",
      waitForMetadata: () => cancellationStage === "metadata" ? pending : undefined,
      seekMedia: async () => {
        await pending;
        throw new Error("obsolete seek failed");
      },
      console: { error: noop },
    };
    const load = vm.runInNewContext(`${loader}\nloadQueueItemIntoControlWindow`, context);
    const loading = load(item, {
      presentationTakeover: true,
      preservePreviewSeek: false,
      startTime: cancellationStage === "rejected seek" ? 5 : undefined,
      isCurrent: () => ownsTransition,
    });
    // Allow resolved media and metadata to reach the deferred seek.
    await Promise.resolve();
    await Promise.resolve();
    ownsTransition = false;
    context.currentQueueIndex = -1;
    mutations.length = 0;
    release("/resolved-old.mp4");
    assert.equal(await loading, false);
    assert.deepEqual(mutations, [], "obsolete loader does not mutate the newer preview");
  });
}

test("slipstream preview takeover is scoped to its transition ownership", () => {
  const slipstream = functionSource(
    presentationPlayback,
    "async function slipstreamQueueItemAtIndex(",
    "async function trySlipstreamNextQueueItem(",
  );
  assert.match(slipstream, /presentationTakeover: true,\s*isCurrent: \(\) => audiencePlaybackCoordinator\.owns\(transitionToken\)/);
});

test("cue restoration cannot commit after a newer cue selection", () => {
  const restore = functionSource(
    presentationPlayback,
    "async function restorePreviewCueAfterPresentationStopped(",
    "async function loadAudioQueueItemIntoPreviewCue(",
  );

  assert.match(restore, /const token = nextPreviewLoadToken\(\)/);
  assert.match(restore, /previewCueIndexForItem\(cue\.item, token\)/);
  assert.match(restore, /previewLoadToken: token/);
  assert.match(restore, /const posterUrl = await stagedMediaUrlForItem/);
  assert.ok(
    restore.indexOf("if (currentCueIndex() < 0)", restore.indexOf("const posterUrl")) <
      restore.indexOf("cueEl.poster = posterUrl"),
  );
});

test("deferred audience commands are scoped to their playback identity", () => {
  const createWindow = functionSource(
    mediaRuntime,
    "async function createMediaWindow(",
    "\nexport {",
  );
  const songSend = functionSource(
    songWorkspace,
    "async function sendSongTextToOutput(",
    "async function slipstreamSongTextToOutput(",
  );
  const pptxSend = functionSource(
    previewController,
    "function sendPptxSlideToMediaWindow(",
    "function pptxStartSlideForItem(",
  );

  assert.match(createWindow, /matchesActivePlayback\(\{ playbackId \}\)/);
  assert.match(createWindow, /sendPptxSlideToMediaWindow\(position.slideIndex, playbackId, position.clickCount, false, position.triggers\)/);
  assert.match(songSend, /expectedPlaybackId/);
  assert.match(songSend, /matchesActivePlayback/);
  assert.match(liveOutputs, /playbackId: String\(options\.expectedPlaybackId\)/);
  assert.match(pptxSend, /playbackId: String\(playbackId \|\| ""\)/);
  assert.match(pptxSend, /normalizeMediaPathForCompare\(pptxFilePath\)/);
  assert.match(pptxSend, /filePath: activeResolvedMediaFile \|\| livePptxPath/);
  assert.match(mediaWindow, /message\.playbackId !== audiencePlaybackId/);
  assert.match(mediaWindow, /data\.playbackId === projectionTargetPlaybackId\(\)/);
  assert.match(mediaWindow, /data\.filePath === mediaFile/);
});

test("Bible editor commits retain the previewed queue item across awaits", () => {
  const sync = functionSource(
    bibleWorkspace,
    "async function syncBibleDesignerStateToPreviewedQueueItem(",
    "async function applyBibleBackgroundToAllProjectText(",
  );

  assert.match(sync, /const targetItem = mediaQueue\[targetIndex\]/);
  assert.match(sync, /mediaQueue\.indexOf\(targetItem\)/);
  assert.match(sync, /bibleEntryMatchesQueueItem\(entry\.bible, targetItem\)/);
  assert.match(sync, /Object\.assign\(targetItem/);
  assert.doesNotMatch(sync, /mediaQueue\[targetIndex\] =/);
});

test("PPTX preview cue and live-restore resolve staged path before loadPptxPreview", () => {
  const cueLoader = functionSource(
    presentationPlayback,
    "async function loadQueueItemIntoPreviewCue(",
    "async function takeQueueItemLive(",
  );
  const cueRestore = functionSource(
    presentationPlayback,
    "async function restorePreviewCueAfterPresentationStopped(",
    "async function loadAudioQueueItemIntoPreviewCue(",
  );
  const liveRestore = functionSource(
    previewSurfaces,
    "async function restorePreviewToLiveOutput(",
    "\nexport {",
  );
  const tabRestore = functionSource(
    previewController,
    "async function restorePptxPreviewForMediaTab(",
    "function isNonPptxPreviewCueActive(",
  );

  assert.match(
    cueLoader,
    /if \(isQueueItemPptx\(item\)\) \{[\s\S]*?const resolvedPath = await resolveQueueItemMediaPath\(item\);[\s\S]*?if \(previewCueIndexForItem\(item, token\) < 0\) return;[\s\S]*?await loadPptxPreview\(item\.path, \{[\s\S]*?resolvedPath,/,
  );
  assert.match(
    cueRestore,
    /if \(isQueueItemPptx\(cue\.item\)\) \{[\s\S]*?const resolvedPath = await resolveQueueItemMediaPath\(cue\.item\);[\s\S]*?if \(currentCueIndex\(\) < 0\) return true;[\s\S]*?await loadPptxPreview\(cue\.item\.path, \{[\s\S]*?resolvedPath,/,
  );
  assert.match(
    liveRestore,
    /if \(isQueueItemPptx\(item\)\) \{[\s\S]*?resolveQueueItemMediaPath\(item\)[\s\S]*?if \(!isCurrentPreviewLoad\(token\)\) return;[\s\S]*?await loadPptxPreview\(item\.path, \{ startSlide, resolvedPath, queueItem: item \}\);/,
  );
  assert.match(
    tabRestore,
    /await resolveQueueItemMediaPath\(queueItem\)[\s\S]*?await loadPptxPreview\(pptxPath, \{[\s\S]*?resolvedPath,/,
  );
});

test("resolveQueueItemMediaPath and mediaReadPayloadForPath avoid full-file re-pinning for warn-only and staged items", async () => {
  const resolveFn = functionSource(
    mediaSources,
    "async function resolveQueueItemMediaPath(",
    "async function resolveQueueMediaPathByPath(",
  );
  const readPayloadFn = functionSource(
    mediaSources,
    "async function mediaReadPayloadForPath(",
    "export {",
  );
  const needsDefaultPinFn = functionSource(
    projectMedia,
    "function queueItemNeedsDefaultSnapshotPin(",
    "function queueItemHasSafeSnapshotPin(",
  );
  const queueItemLiveSourceFn = "function queueItemLiveSource(item) { return item?.liveSource; }";
  const queueItemHasSafeSnapshotPinFn = functionSource(
    projectMedia,
    "function queueItemHasSafeSnapshotPin(",
    "function queueItemCanKeepOldMediaVersion(",
  );
  const resolveByPathFn = functionSource(
    mediaSources,
    "async function resolveQueueMediaPathByPath(",
    "function queueItemMediaCacheBust(",
  );

  const invoked = [];
  const context = vm.createContext({
    isQueueItemBible: () => false,
    isQueueItemSong: () => false,
    queueItemForPath: (filePath) => itemsByPath.get(filePath) || null,
    mediaPinPayloadForItem: (item) => ({ path: item.path, liveSource: item.liveSource }),
    applyPinnedMediaSource() {},
    invoke: async (channel, payload) => {
      invoked.push({ channel, payload });
      if (channel === "resolve-staged-media-path") {
        return payload.liveSource?.snapshotId ? `/staged/${payload.liveSource.snapshotId}` : payload.path;
      }
      return { resolvedPath: payload.path, liveSource: { mode: "linked", strategy: "reference", stagingTier: "warn-only", reason: "unsupported-filesystem" } };
    },
    console,
  });
  vm.runInContext(
    [
      queueItemLiveSourceFn,
      needsDefaultPinFn,
      queueItemHasSafeSnapshotPinFn,
      resolveFn,
      resolveByPathFn,
      readPayloadFn,
    ].join("\n"),
    context,
  );

  const warnOnlyItem = {
    path: "/decks/big.pptx",
    liveSource: {
      mode: "linked",
      strategy: "reference",
      stagingTier: "warn-only",
      snapshotId: null,
      reason: "unsupported-filesystem",
    },
  };
  const stagedItem = {
    path: "/decks/staged.pptx",
    liveSource: {
      mode: "linked",
      strategy: "snapshot",
      stagingTier: "full",
      snapshotId: "deadbeef",
    },
  };
  const itemsByPath = new Map([
    [warnOnlyItem.path, warnOnlyItem],
    [stagedItem.path, stagedItem],
  ]);

  assert.equal(await context.resolveQueueItemMediaPath(warnOnlyItem), "/decks/big.pptx");
  assert.equal(await context.mediaReadPayloadForPath(stagedItem.path), "/staged/deadbeef");
  assert.deepEqual(
    invoked.map((call) => call.channel),
    ["resolve-staged-media-path", "resolve-staged-media-path"],
  );
});

function pinFixture(overrides) {
  const pinFn = functionSource(
    mainProcess,
    "function activePinnedSnapshotId(",
    "async function resolveStagedMediaPath(",
  );
  const full = { tier: "full", reason: null, filesystem: "btrfs", stagingDir: "/staging" };
  return vm.runInNewContext(`${pinFn}\npinMediaSource`, {
    activeProjectPath: "/proj/show.emproj",
    activeProjectGuid: "guid-1",
    startMediaStagingMaintenanceOnStartup: () => Promise.resolve(),
    isRemoteMediaPath: () => false,
    isVirtualMediaPath: () => false,
    localFileSystemPathFromMediaPath: (p) => p,
    normalizeProjectGuid: (g) => g || "",
    normalizeSnapshotId,
    baselineFileHashFields,
    getSessionMediaStagingCapability: async () => full,
    getItemMediaStagingCapability: async () => full,
    ...overrides,
  });
}

test("pinMediaSource reuses intact staged snapshot before hashing the full source file", async () => {
  const registered = [];
  const pinMediaSource = pinFixture({
    verifyAndRegisterStagedSnapshot: async (guid, path, _src, snapshotId) => {
      registered.push({ guid, path, id: snapshotId });
      return {
        stagedPath: `/staging/${snapshotId}.pptx`,
        info: { mtimeMs: 4321, size: 999999999 },
      };
    },
    mediaLibrary: { computeMediaVersion() { assert.fail("original is offline"); } },
  });
  const result = await pinMediaSource({
    path: "/decks/huge.pptx",
    type: "pptx",
    verifyStagedPin: true,
    liveSource: {
      mode: "linked",
      strategy: "snapshot",
      stagingTier: "full",
      snapshotId: "abcdef0123456789",
      pinnedMtimeMs: 1234,
    },
  });
  assert.equal(result.resolvedPath, "/staging/abcdef0123456789.pptx");
  assert.equal(result.sizeBytes, 999999999);
  assert.equal(result.modifiedTime, new Date(1234).toISOString());
  assert.deepEqual(registered, [{ guid: "guid-1", path: "/proj/show.emproj", id: "abcdef0123456789" }]);
});

test("a missing pin is checked once, then restaged from the current file version", async () => {
  const snapshotId = "abcdef0123456789";
  const previousSnapshotId = "1234567890abcdef";
  const liveSource = { stagingTier: "full", snapshotId, previousSnapshotId };
  for (const fileHash of [snapshotId, "aaaaaaaaaaaaaaaa"]) {
    const calls = [];
    const pin = pinFixture({
      verifyAndRegisterStagedSnapshot: async () => { calls.push("verify"); return null; },
      mediaLibrary: {
        async computeMediaVersion() {
          calls.push("hash");
          return { fileHash, sizeBytes: 42, mtimeMs: 1234, modifiedTime: new Date(1234).toISOString() };
        },
      },
      async ensureStagedMediaFile(_path, id) {
        calls.push("stage:" + id);
        return "/staging/" + id + ".mp4";
      },
    });
    const result = await pin({ path: "/clip.mp4", liveSource, verifyStagedPin: true });
    assert.deepEqual(calls, ["verify", "hash", "stage:" + fileHash]);
    assert.equal(result.liveSource.snapshotId, fileHash);
    assert.equal(result.liveSource.previousSnapshotId, fileHash === snapshotId ? previousSnapshotId : null);
    assert.equal(result.resolvedPath, "/staging/" + fileHash + ".mp4");
  }
});

test("a failed restage leaves the cue linked without claiming a snapshot", async () => {
  const snapshotId = "abcdef0123456789";
  const pin = pinFixture({
    verifyAndRegisterStagedSnapshot: async () => null,
    mediaLibrary: { computeMediaVersion: async () => ({ fileHash: snapshotId, sizeBytes: 123, mtimeMs: 42 }) },
    ensureStagedMediaFile: async () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); },
  });
  const result = await pin({ path: "/clip.mp4", liveSource: { stagingTier: "full", snapshotId } });
  assert.equal(result.resolvedPath, "/clip.mp4");
  assert.equal(result.liveSource.strategy, "reference");
  assert.equal(result.liveSource.stagingTier, "warn-only");
  assert.equal(result.liveSource.reason, "ENOSPC");
  assert.equal(result.liveSource.snapshotId, null);
});

test("live detection distinguishes YouTube videos and duplicate PowerPoint cues", () => {
  const mediaQueue = ["AAAAAAAAAAA", "BBBBBBBBBBB"].map(id => ({
    path: "https://www.youtube.com/watch?v=" + id, networkSource: { isLive: false }, cueStartTime: 35,
  }));
  const context = vm.createContext({
    mediaQueue, mediaFile: mediaQueue[0].path, currentQueueIndex: 0, mediaSourceAsLocalPath,
    isQueuePresentationActive: () => true, isQueueItemPptx: item => item.type === "pptx",
    renderQueue() {}, updatePreviewCueUI() {}, scheduleAutosaveProjectState() {},
    clearUnsupportedQueueItemCueStartTime(item) { item.cueStartTime = 0; return true; },
  });
  vm.runInContext([
    functionSource(queueItems, "function normalizeMediaPathForCompare(", "function mediaPathMatchesCurrentLiveMedia("),
    functionSource(queueQueries, "function mediaSourcesMatch(", "function queueIndexIsCurrentLivePresentation("),
    functionSource(renderer, "function normalizeLiveEdgeQueueItemsForSources(", "function setCueStartTime("),
    functionSource(queueQueries, "function queueIndexMatchesCurrentLiveOutput(", "function matchingLiveQueueItem("),
  ].join("\n"), context);
  assert.equal(context.queueIndexMatchesCurrentLiveOutput(1), false);
  context.normalizeLiveEdgeQueueItemsForSources(mediaQueue[0].path);
  assert.equal(mediaQueue[0].networkSource.isLive, true);
  assert.equal(mediaQueue[0].cueStartTime, 0);
  assert.equal(mediaQueue[1].networkSource.isLive, false);
  assert.equal(mediaQueue[1].cueStartTime, 35);
  const image = "/tmp/slide 1.png";
  assert.equal(context.mediaSourcesMatch(image, pathToMediaUrl(image, "version")), true);
  const literal = "/tmp/slide%201.png";
  assert.equal(context.mediaSourcesMatch(literal, image), false);
  assert.equal(context.mediaSourcesMatch(literal, pathToMediaUrl(literal, "version")), true);
  assert.equal(context.mediaSourcesMatch("C:/Media/Clip.mp4", "file:///c:/media/clip.mp4"), true);
  assert.equal(context.mediaSourcesMatch("/tmp/Clip.mp4", "/tmp/clip.mp4"), false);
  context.mediaFile = "/tmp/same.pptx";
  context.mediaQueue = [1, 2].map(() => ({ type: "pptx", path: context.mediaFile }));
  assert.equal(context.queueIndexMatchesCurrentLiveOutput(0), true);
  assert.equal(context.queueIndexMatchesCurrentLiveOutput(1), false);
});

test("relink discards stale paths and stops follow-up work when another project opens", async () => {
  const relink = functionSource(
    projectSession, "async function relinkMissingFilesDialog(", "export function newProject(",
  );
  for (const scenario of ["path", "project", "during pin", "reorder"]) {
    const item = { missing: true, path: "/old/a.mp4", pendingMediaUpdate: { status: "missing" } };
    const calls = [];
    const context = vm.createContext({
      projectSessionRevision: 1,
      mediaQueue: [item],
      invoke(method) {
        calls.push(method);
        if (method === "show-relink-folder-dialog") return { filePath: "/new" };
        if (method === "relink-missing-media") {
          if (scenario === "project") context.projectSessionRevision++;
          if (scenario === "path") item.path = "/changed/a.mp4";
          if (scenario === "reorder") context.mediaQueue.unshift({ path: "other" });
          return { matches: [{ index: 0, path: "/new/a.mp4" }] };
        }
      },
      queueBasename: path => path.split("/").pop(),
      classifyQueueMediaType: () => "video",
      invalidateQueueMediaChecks() {},
      acknowledgePreflightWarningForItem(item) { delete item.pendingMediaUpdate; },
      pinQueueMediaSources() {
        calls.push("pin");
        if (scenario === "during pin") context.projectSessionRevision++;
      },
      renderQueue: () => calls.push("render"),
      previewCueIndex: -1, currentQueueIndex: -1, queueIndexInRange: () => false,
      refreshMissingFlagsAndWarn: () => calls.push("preflight"),
      scheduleAutosaveProjectState: () => calls.push("autosave"),
      showGnomeToast: () => calls.push("toast"),
    });
    vm.runInContext(relink, context);
    const result = await context.relinkMissingFilesDialog();
    assert.equal(result, scenario === "reorder", scenario);
    if (scenario === "reorder") {
      assert.equal(context.mediaQueue[0].path, "other");
      assert.equal(item.path, "/new/a.mp4");
      assert.equal(item.pendingMediaUpdate, undefined);
      assert.ok(calls.includes("autosave"));
    } else if (scenario === "path") {
      assert.equal(item.path, "/changed/a.mp4");
      assert.ok(!calls.includes("pin"));
    } else {
      if (scenario === "project") assert.equal(item.path, "/old/a.mp4");
      assert.equal(calls.at(-1), scenario === "project" ? "relink-missing-media" : "pin");
    }
  }
});


test("preflight checks the bytes again for a pending media warning", () => {
  const context = vm.createContext({ queueItemLiveSource: item => item.liveSource, liveSourcePinnedModifiedTime: () => undefined });
  vm.runInContext(functionSource(projectMedia, "function queueItemPreflightCheckPayload(", "function queueItemNeedsDefaultSnapshotPin("), context);
  const item = { path: "/clip.mp4", fileHash: "9555e8555c62dcfd", fileHashAlg: "xxh3-64" };
  assert.equal(context.queueItemPreflightCheckPayload(item).verifyHash, false);
  item.pendingMediaUpdate = { status: "ready" };
  assert.equal(context.queueItemPreflightCheckPayload(item).verifyHash, true);
});
