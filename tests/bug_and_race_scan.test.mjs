import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";

import { MediaLibraryRpcClient } from "../src/main-process/media-library-rpc-client.mjs";
import { MediaWatcher } from "../src/main-process/media-watcher.mjs";
import { createMediaWatchIdentityRegistry } from "../src/shared/media-watch-identity.mjs";
import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";
import { setItemThemeRole } from "../src/shared/theme-item-overrides.mjs";

const [bridgeSource, themeSource, operatorChromeSource, mediaLoopSource, playbackSource, mainSource, themeManagerSource] =
  await Promise.all([
    readFile(new URL("../src/control-window/app-renderer-bridge.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-presentation-theme.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-operator-chrome.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-media-loop.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/control-window/app-presentation-playback.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/dialogs/theme_manager.mjs", import.meta.url), "utf8"),
  ]);

function functionSource(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not find ${startMarker}`);
  return source.slice(start, end);
}

test("renderer waits when the preload IPC bridge appears before window controls", async () => {
  const code = functionSource(bridgeSource, "async function waitForPreloadBridge(", "export function attachElectronBridge(");
  const window = { electron: { ipcRenderer: {} } };
  const wait = vm.runInNewContext(`${code}\nwaitForPreloadBridge`, {
    window, setTimeout(callback) { window.windowControls = {}; callback(); },
  });
  await wait();
  assert.ok(window.windowControls);
});

test("MediaWatcher notifies renderer when stabilizing check settles unchanged and clears Updating state", () => {
  const sent = [];
  const watcher = new MediaWatcher({
    client: new MediaLibraryRpcClient(),
    sendToRenderer: (channel, payload) => sent.push([channel, payload]),
  });
  const registry = createMediaWatchIdentityRegistry();
  const item = {
    path: "/media/deck.pptx",
    liveSource: { mode: "linked", originalPath: "/media/deck.pptx" },
    fileHash: "0123456789abcdef",
    sizeBytes: 1024,
  };
  const queueItemId = registry.idFor(item);
  watcher.addItem(
    watcher.normalizeWatchItem({
      queueItemId,
      originalPath: item.path,
      pinnedFileHash: item.fileHash,
      pinnedSizeBytes: item.sizeBytes,
      pinnedMtimeMs: 5000,
    }),
  );

  const context = {
    mediaQueue: [item],
    mediaWatchIdentity: registry,
    latestPreflightByItem: new WeakMap(),
    selectedQueueAnchorIndex: -1,
    mediaUpdatePayloadQueueItemIds: (payload) =>
      payload.queueItemIds ? new Set(payload.queueItemIds) : null,
    normalizeMediaPathForCompare: (p) => p,
    queueItemLiveSource: (entry) => entry.liveSource,
    queueItemCanKeepOldMediaVersion: () => false,
    mediaUpdateWarningFingerprint: (u) => u.fileHash || "",
    pendingMediaUpdateStatus: (u) => u?.status || "ready",
    shouldPreserveReadyMediaUpdate: (existing, next) =>
      Boolean(existing) && (existing.status || "ready") === "ready" && (next.status || "ready") !== "ready",
    pendingMediaUpdateMatches: () => false,
    applyMediaUpdateMissingFlag: () => false,
    queueIndexInRange: () => false,
    setSharedRendererState() {},
    renderQueue() {},
    showGnomeToast() {},
    scheduleAutosaveProjectState() {},
    Date,
  };
  const code = functionSource(
    mediaLoopSource,
    "function markQueueItemMediaUpdate(",
    "async function approvePendingMediaUpdate(",
  );
  const markQueueItemMediaUpdate = vm.runInNewContext(
    `${code}\nmarkQueueItemMediaUpdate`,
    context,
  );

  watcher.handleSidecarChanged({
    originalPath: item.path,
    queueItemIds: [queueItemId],
    status: "stabilizing",
  });
  assert.equal(sent.at(-1)?.[0], "media-source-stabilizing");
  markQueueItemMediaUpdate({ ...sent.at(-1)[1], status: "stabilizing" });
  assert.equal(item.pendingMediaUpdate?.status, "stabilizing");

  // Unchanged settlement from sidecar clears the stabilizing badge.
  watcher.handleSidecarChanged({
    originalPath: item.path,
    queueItemIds: [queueItemId],
    status: "unchanged",
  });
  assert.equal(sent.at(-1)?.[0], "media-source-changed");
  assert.equal(sent.at(-1)?.[1]?.status, "unchanged");
  markQueueItemMediaUpdate(sent.at(-1)[1]);
  assert.equal(item.pendingMediaUpdate, undefined);

  // A confirmed pin match also settles a stale change found by preflight.
  item.pendingMediaUpdate = { status: "ready" };
  item.changedSinceSave = true;
  watcher.handleSidecarChanged({
    originalPath: item.path,
    queueItemIds: [queueItemId],
    status: "unchanged",
    matchesPinned: true,
  });
  markQueueItemMediaUpdate(sent.at(-1)[1]);
  assert.equal(item.pendingMediaUpdate, undefined);
  assert.equal(item.changedSinceSave, false);

  // Ready notification whose digest matches the item's pinned hash also clears stabilizing.
  watcher.handleSidecarChanged({
    originalPath: item.path,
    queueItemIds: [queueItemId],
    status: "stabilizing",
  });
  markQueueItemMediaUpdate({ ...sent.at(-1)[1], status: "stabilizing" });
  assert.equal(item.pendingMediaUpdate?.status, "stabilizing");

  watcher.handleSidecarChanged({
    originalPath: item.path,
    queueItemIds: [queueItemId],
    status: "ready",
    fileHash: item.fileHash,
    sizeBytes: 1024,
    mtimeMs: 6000,
  });
  markQueueItemMediaUpdate(sent.at(-1)[1]);
  assert.equal(item.pendingMediaUpdate, undefined);
});

test("MediaWatcher truncates fractional fs.stat mtimeMs values for sidecar watch.set and metadata comparison", async () => {
  const sent = [];
  const watcher = new MediaWatcher({
    client: new MediaLibraryRpcClient(),
    sendToRenderer: (channel, payload) => sent.push([channel, payload]),
  });
  let recordedCalls = [];
  watcher.sidecar.ensureStarted = async () => {};
  watcher.sidecar.watchReadyInfo = { ok: true };
  watcher.sidecar.request = async (method, params) => {
    recordedCalls.push({ method, params });
    return { watchedDirectories: 1, pollIntervalMs: 5000 };
  };

  await watcher.sync([
    {
      queueItemId: "q-float",
      originalPath: "/media/clip.mp4",
      pinnedSizeBytes: 2048,
      pinnedMtimeMs: 1796082875223.623,
    },
  ]);

  assert.equal(recordedCalls.length, 1);
  assert.equal(recordedCalls[0].method, "watch.set");
  assert.equal(recordedCalls[0].params[0].items[0].pinnedMtimeMs, 1796082875223);
  assert.equal(recordedCalls[0].params[0].items[0].pinnedSizeBytes, 2048);

  // Sidecar reports integer millisecond mtime; metadata-only pinned item must match as unchanged.
  watcher.handleSidecarChanged({
    originalPath: "/media/clip.mp4",
    queueItemIds: ["q-float"],
    status: "ready",
    sizeBytes: 2048,
    mtimeMs: 1796082875223,
  });
  assert.equal(sent.at(-1)?.[0], "media-source-changed");
  assert.equal(sent.at(-1)?.[1]?.status, "unchanged");
  assert.equal(sent.at(-1)?.[1]?.matchesPinned, true);
});

test("Theme Manager item operations follow the item object across schedule reorder and deletion", async () => {
  const firstSong = { name: "Opening Hymn", type: "song", path: "ems-song://1" };
  const secondSong = { name: "Closing Hymn", type: "song", path: "ems-song://2" };
  let openedContext = null;
  const toasts = [];
  const listeners = new Map();

  const context = vm.createContext({
    mediaQueue: [firstSong, secondSong],
    previewCueIndex: -1,
    currentQueueIndex: -1,
    scheduleItemThemeIdentity: createMediaWatchIdentityRegistry(),
    queueIndexInRange(idx) {
      return Number.isInteger(idx) && idx >= 0 && idx < context.mediaQueue.length;
    },
    isQueueItemBible: (item) => item?.type === "bible",
    invoke: async (_channel, payload) => {
      openedContext = payload;
    },
    on: (channel, handler) => {
      listeners.set(channel, handler);
    },
    setItemThemeRole,
    renderQueue() {},
    scheduleAutosaveProjectState() {},
    loadQueueItemIntoPreviewCue: async () => {},
    loadQueueItemIntoControlWindow: async () => {},
    nextPreviewLoadToken: () => 1,
    showGnomeToast: (msg) => toasts.push(msg),
    Number,
    Promise,
    console,
  });

  const openFn = functionSource(
    themeSource,
    "async function openThemeManagerForQueueItem(",
    "const GLOBAL_SLIDE_TRANSITION_STORAGE_KEY",
  );
  const ipcHandlers = functionSource(
    operatorChromeSource,
    "const refreshThemedQueueItemPreview",
    'on("song-projection-error"',
  );
  const normalizeContextFn = functionSource(
    mainSource,
    "function normalizeThemeManagerContext(",
    "function createThemeManagerWindow(",
  );
  vm.runInContext(`${openFn}\n${normalizeContextFn}\n${ipcHandlers}`, context);

  // Open Theme Manager for firstSong at slot 0.
  await vm.runInContext('openThemeManagerForQueueItem(0, "audience")', context);
  assert.ok(openedContext?.queueItemId, "item open context carries a stable queueItemId");
  const normalized = vm.runInContext(
    `normalizeThemeManagerContext(${JSON.stringify(openedContext)})`,
    context,
  );
  assert.equal(normalized.queueItemId, openedContext.queueItemId);
  assert.match(themeManagerSource, /queueItemId/);

  // Reorder the schedule while Theme Manager remains open: secondSong now occupies slot 0.
  context.mediaQueue = [secondSong, firstSong];
  const sampleTheme = {
    schema: "ems.theme.v1",
    id: "theme_warm",
    name: "Warm Sanctuary",
    tokens: {},
    profiles: {
      song: { audience: { typography: { fontSize: 70 } } },
      scripture: {},
      text: {},
    },
    assets: [],
  };
  listeners.get("theme-applied-to-item")(null, {
    queueItemId: normalized.queueItemId,
    queueIndex: normalized.queueIndex, // stale index 0
    outputRole: "audience",
    theme: sampleTheme,
    profile: { typography: { fontSize: 70 } },
  });

  assert.equal(secondSong.itemTheme, undefined, "row now occupying old index 0 must not be themed");
  assert.ok(firstSong.itemTheme, "original item at its new index receives the theme");

  // Clear theme after another insertion shifts firstSong to index 2.
  context.mediaQueue = [{ name: "Announcement", type: "deck" }, secondSong, firstSong];
  listeners.get("theme-cleared-from-item")(null, {
    queueItemId: normalized.queueItemId,
    queueIndex: 0,
  });
  assert.equal(firstSong.itemTheme, undefined, "original item theme cleared at new index");

  // Removing firstSong before Apply must not fall back to theming slot 0.
  context.mediaQueue = [secondSong];
  listeners.get("theme-applied-to-item")(null, {
    queueItemId: normalized.queueItemId,
    queueIndex: 0,
    outputRole: "audience",
    theme: sampleTheme,
  });
  assert.equal(secondSong.itemTheme, undefined);
  assert.equal(toasts.at(-1), "The scheduled item is no longer available");
});

test("media-playback-ended overlapping a failed slipstream still closes or advances the finished clip", async () => {
  const coordinator = new PlaybackTransitionCoordinator();
  coordinator.activatePlayback("playback-live-1");

  let resolveInFlightSlipstream;
  const inFlightPromise = new Promise((resolve) => {
    resolveInFlightSlipstream = resolve;
  });

  const sent = [];
  let trySlipstreamCalls = 0;
  let nextAutoAdvanceResult = false;
  const handlers = new Map();

  const context = vm.createContext({
    audiencePlaybackCoordinator: coordinator,
    consumedMediaWindowEndEpoch: -1,
    liveMediaWindowEpoch: 3,
    mediaPlaybackEndedPending: false,
    userStopPresentationPending: false,
    queueSlipstreamTransitionInProgress: true,
    activeQueueSlipstreamPromise: inFlightPromise,
    isActiveMediaWindowCache: true,
    isActiveMediaWindow: () => context.isActiveMediaWindowCache,
    mediaFile: "/media/live.mp4",
    currentQueueIndex: 0,
    mediaQueue: [{ path: "/media/live.mp4" }],
    mediaPathMatchesCurrentLiveMedia: (p) => p === context.mediaFile,
    normalizeMediaPathForCompare: (p) => p,
    loopEnabledForLiveMedia: () => false,
    syncMediaLoopState() {},
    tracePlayback() {},
    setSharedRendererState(patch) {
      Object.assign(context, patch);
    },
    trySlipstreamNextQueueItem: async () => {
      trySlipstreamCalls += 1;
      if (context.queueSlipstreamTransitionInProgress) return false;
      return nextAutoAdvanceResult;
    },
    send: (...args) => sent.push(args),
    on: (channel, fn) => handlers.set(channel, fn),
    Promise,
    String,
    console,
  });

  const claimSource = functionSource(
    playbackSource,
    "function claimMediaWindowEnd(",
    "async function loadQueueItemIntoControlWindow(",
  );
  const endedStart = operatorChromeSource.indexOf('on("media-playback-ended"');
  const endedEnd = operatorChromeSource.indexOf('on("window-maximized"', endedStart);
  assert.ok(endedStart >= 0 && endedEnd > endedStart);
  vm.runInContext(`${claimSource}\n${operatorChromeSource.slice(endedStart, endedEnd)}`, context);

  // Natural end arrives while an operator slipstream is already in flight.
  const endedPromise = handlers.get("media-playback-ended")(null, {
    mediaFile: "/media/live.mp4",
    playbackId: "playback-live-1",
  });

  // The in-flight slipstream fails without replacing playback-live-1.
  context.queueSlipstreamTransitionInProgress = false;
  context.activeQueueSlipstreamPromise = null;
  resolveInFlightSlipstream(false);
  await endedPromise;

  assert.equal(trySlipstreamCalls, 1);
  assert.deepEqual(sent, [["close-media-window", 0]]);

  // Also verify that if queueSlipstreamTransitionInProgress is set without a tracked promise,
  // the claim is released so a second end event for the same epoch is not ignored.
  sent.length = 0;
  coordinator.activatePlayback("playback-live-2");
  context.liveMediaWindowEpoch = 4;
  context.consumedMediaWindowEndEpoch = -1;
  context.queueSlipstreamTransitionInProgress = true;
  context.activeQueueSlipstreamPromise = null;

  await handlers.get("media-playback-ended")(null, {
    mediaFile: "/media/live.mp4",
    playbackId: "playback-live-2",
  });
  assert.deepEqual(sent, [], "deferred while slipstream flag is set");

  // Slipstream fails; a subsequent end for epoch 4 must still be accepted and advance.
  context.queueSlipstreamTransitionInProgress = false;
  nextAutoAdvanceResult = true;
  await handlers.get("media-playback-ended")(null, {
    mediaFile: "/media/live.mp4",
    playbackId: "playback-live-2",
  });
  assert.deepEqual(sent, [], "slipstream auto-advance succeeded without closing window");
  assert.equal(context.consumedMediaWindowEndEpoch, 4);

  // A replacement can commit while a failing automatic transition unwinds.
  // Its window must survive the old clip's fallback close.
  context.trySlipstreamNextQueueItem = async () => {
    coordinator.activatePlayback("replacement");
    context.liveMediaWindowEpoch++;
    return false;
  };
  coordinator.activatePlayback("outgoing");
  context.liveMediaWindowEpoch++;
  await handlers.get("media-playback-ended")(null, {
    mediaFile: context.mediaFile, playbackId: "outgoing",
  });
  assert.deepEqual(sent, []);
  assert.equal(coordinator.activePlaybackId(), "replacement");
});

test("watcher ready waits for the first handshake even after the child is assigned", async () => {
  const client = new MediaLibraryRpcClient();
  const gate = Promise.withResolvers();
  client.start = async () => {
    client.child = { exitCode: null };
    client.watchReadyInfo = await gate.promise;
  };
  client.request = async (method) => {
    assert.equal(method, "watch.ready");
    return { version: 1 };
  };
  const first = client.watchReady();
  const second = client.watchReady();
  await new Promise(setImmediate);
  gate.resolve({ version: 1 });
  assert.deepEqual(await Promise.all([first, second]), [{ version: 1 }, { version: 1 }]);
});

test("a superseded RTC answer leaves the replacement peer's candidates queued", async () => {
  const source = await readFile(new URL("../src/control-window/app-network-preview.mjs", import.meta.url), "utf8");
  const code = source.match(/^async function handleMediaPreviewRtcSignal\([\s\S]*?^}/m)[0];
  const gate = Promise.withResolvers();
  const candidates = [];
  const context = {
    networkPreviewRtcSessionId: "old", networkPreviewRtcPendingCandidates: [],
    networkPreviewRtcPeer: { setRemoteDescription: () => gate.promise, addIceCandidate: async c => candidates.push(c) },
    console,
  };
  const handle = vm.runInNewContext(code + "\nhandleMediaPreviewRtcSignal", context);
  const pending = handle(null, { type: "answer", sdp: "old answer", sessionId: "old" });
  context.networkPreviewRtcSessionId = "new";
  context.networkPreviewRtcPeer = {};
  context.networkPreviewRtcPendingCandidates = ["new candidate"];
  gate.resolve();
  await pending;
  assert.deepEqual(context.networkPreviewRtcPendingCandidates, ["new candidate"]);
  assert.deepEqual(candidates, []);
});

test("queued project saves cannot overlap an open or target the incoming project", async () => {
  const source = await readFile(new URL("../src/control-window/app-project-session.mjs", import.meta.url), "utf8");
  const { createSerializedAsyncQueue } = await import("../src/shared/async-operation-ownership.mjs");
  const queue = createSerializedAsyncQueue();
  const context = vm.createContext({ projectOpenQueue: queue, projectSessionRevision: 0 });
  const code = source.match(/^function forCurrentProject\([\s\S]*?^}/m)[0];
  vm.runInContext(code, context);
  const gate = Promise.withResolvers();
  const events = [];
  const save = context.forCurrentProject(async label => {
    events.push(label);
    await gate.promise;
    return true;
  });
  const original = save("outgoing");
  const open = queue.run(() => { events.push("open"); context.projectSessionRevision++; });
  const obsolete = save("obsolete");
  await new Promise(setImmediate);
  assert.deepEqual(events, ["outgoing"]);
  gate.resolve();
  assert.equal(await original, true);
  await open;
  assert.equal(await obsolete, false);
  assert.equal(await save("incoming"), true);
  assert.deepEqual(events, ["outgoing", "open", "incoming"]);
});

test("a theme reload preserves edits made while the library list was pending", async () => {
  const gate = Promise.withResolvers();
  const context = {
    api: { list: () => gate.promise }, selectedId: "new", applyRevision: 0, reloadRevision: 0,
    records: [], activeThemeId: "", renderList() {}, updateDirtyState() {},
    selectTheme() { assert.fail("stale reload replaced the edited selection"); },
  };
  const load = vm.runInNewContext(functionSource(themeManagerSource, "async function reload(", "async function refreshRecordsPreservingEditor(") + "\nreload", context);
  const old = load("old", { discardCurrent: true });
  context.applyRevision++;
  gate.resolve({ themes: [{ id: "old" }, { id: "new" }], activeThemeId: "old" });
  assert.equal(await old, false);
  assert.equal(context.records.length, 2);
});
