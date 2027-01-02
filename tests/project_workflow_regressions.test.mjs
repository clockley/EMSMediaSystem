import { normalizedProjectBibleSelectedVerses } from "../src/control-window/app-bible-queue.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";
import { writeAutosaveChunks } from "../src/shared/autosave-stream.mjs";
import { bibleQueuePath, queueBasename } from "../src/shared/app-media-utils.mjs";
import * as scriptureRender from "../src/shared/app-bible-scripture-render.mjs";
import { overridesFromProjectScriptureText, scriptureCueStyle } from "../src/shared/project-scripture.mjs";

const source = await readFile(new URL("../src/control-window/app-project-session.mjs", import.meta.url), "utf8");
const queueSource = await readFile(new URL("../src/control-window/app-schedule-view.mjs", import.meta.url), "utf8");

function slice(first, next) {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

function sessionHarness() {
  const importedNames = [...source.matchAll(/import\s*\{([^}]+)\}\s*from/g)]
    .flatMap(([, names]) => names.split(","))
    .map(name => name.trim().split(/\s+as\s+/).at(-1))
    .filter(Boolean);
  const context = Object.fromEntries(importedNames.map(name => [name, () => {}]));
  const calls = [];
  const header = { textContent: "old.emproj" };
  Object.assign(context, {
    normalizedProjectBibleSelectedVerses, updatePreviewCueUI() {},
    setCurrentProjectGuid(value) { context.currentProjectGuid = value; },
    setCurrentProjectPath(value) { context.currentProjectPath = value; },
    setCurrentProjectStorageMode(value) { context.currentProjectStorageMode = value; },
    console: { error() {} }, structuredClone,
    currentProjectPath: "/projects/old.emproj", currentProjectGuid: "old-guid",
    currentProjectCreated: "old-created", currentProjectStorageMode: "working",
    currentProjectNeedsSaveAs: false, projectSessionRevision: 0,
    mediaQueue: [{ id: "old-cue", path: "/old.png", type: "image", notes: "before" }],
    currentMode: 0, MEDIAPLAYER: 1, currentQueueIndex: -1, previewCueIndex: -1,
    projectBackgroundAudio: null, projectScriptureOverrides: {}, bibleDesignerState: {},
    bibleStyleDirtyState: {}, stageContentCache: {}, projectStageConfig: {},
    selectedQueueItems: new Set(), selectedQueueAnchorIndex: -1,
    queueIndexInRange: index => index >= 0 && index < context.mediaQueue.length,
    projectThemeDefaults: { old: true }, appliedPresentationTheme: { id: "old-theme" },
    hold: { logoPath: "/old-logo.png" }, live: false,
    queueBasename,
    document: { body: { inert: false }, title: header.textContent, getElementById: id => id === "WindowTitle" ? header : null },
    queueClearBlockedByLivePresentation: () => context.live,
    isActiveMediaWindow: () => false, isLocalAppWindowPresentationActive: () => false,
    bibleLowerThirdOutputActive: false, activeLowerThirdContentType: null,
    projectGuidFromSnapshot: state => state.projectGuid || "incoming-guid",
    generateProjectGuid: () => "new-guid", normalizeProjectGuid: value => value,
    ensureProjectQueueIdentityAndGroups() {}, clearBackgroundAudio() {}, restoreOperatingMode() {},
    overridesFromProjectScriptureText: () => ({}), resolvedBibleStyleDefaults: () => ({}),
    prewarmScheduleMediaPaths: async () => [], pinQueueMediaSources: async () => false,
    resetStageContentForProjectChange: async () => {},
    setSharedRendererState: patch => Object.assign(context, patch),
    setPresentationThemeState: patch => Object.assign(context, patch),
    setScheduleState: patch => Object.assign(context, patch),
    setOutputState: patch => Object.assign(context, patch),
    setPreviewState: patch => Object.assign(context, patch),
    setPlaybackState: patch => Object.assign(context, patch),
    setStageDisplay: display => { context.projectStageConfig.display = display; },
    setStageProfile: profile => {
      context.stageContentCache.profile = profile;
      context.projectStageConfig.profile = profile;
    },
    normalizeOutputHoldPreferences: prefs => ({ logoPath: "", ...prefs }),
    applyOutputHoldPreferences: prefs => { context.hold = prefs; },
    buildProjectStateSnapshot: (options = {}) => structuredClone({
      projectPath: context.currentProjectPath, projectGuid: context.currentProjectGuid, projectCreated: context.currentProjectCreated,
      backgroundAudio: context.projectBackgroundAudio, projectThemes: context.projectThemeDefaults,
      projectScriptureText: {}, projectOutputs: {}, projectOutputHold: context.hold,
      mediaQueue: context.mediaQueue, ...options,
    }),
    buildProjectQueueSnapshot: () => context.mediaQueue,
    preserveCurrentProjectBeforeSwitch: async () => { calls.push("preserve"); },
    invoke: async (channel, payload) => {
      calls.push(channel);
      if (channel === "read-project-file") return {
        snapshot: { mediaQueue: [], currentMode: 0 }, openToken: "pending",
      };
      return { ok: true };
    },
    fallbackUnavailableBibleTranslationsOnLoad: async () => false,
    refreshMissingFlagsAndWarn: async () => {}, scheduleAutosaveProjectState() {},
    syncCurrentPptxSlideForProjectSnapshot: async () => {}, refreshBaselinesAfterSave() {},
    applyRememberedBibleVersion: async () => {},
    navigator: { platform: "Linux" },
  });
  vm.createContext(context);
  vm.runInContext(queueSource.slice(queueSource.indexOf("function setSelectedQueueAnchor("),
    queueSource.indexOf("function insertQueueEntriesAfterSelection(")), context);
  vm.runInContext([
    slice("function restoredQueueMediaType(", "function liveSourceSnapshotFields("),
    slice("function queueItemFingerprintSnapshotFields(", "function ensureProjectQueueItemId("),
    slice("async function saveCurrentProjectInStorageMode(", "function queueItemHasStoredFileHash("),
    slice("let savedContent =", "async function preserveCurrentProjectBeforeSwitch(").replace("export function", "function"),
    slice("async function cleanupStagingForCurrentProjectBeforeSwitch(", "function scheduleAutosaveProjectState("),
    slice("async function openProjectByPathSerialized(", "function firstDroppedProjectPath("),
  ].join("\n"), context);
  function assertTitle(title) {
    assert.equal(context.document.title, title);
    assert.equal(header.textContent, title);
  }
  return { context, calls, assertTitle };
}

test("the window identifies a project only after the open commits", async () => {
  const { context, assertTitle } = sessionHarness();
  const invoke = context.invoke;
  context.invoke = async (channel, payload) => {
    if (channel === "commit-project-file-open") {
      assertTitle("old.emproj");
      assert.equal(context.document.body.inert, true);
    }
    return invoke(channel, payload);
  };
  await context.openProjectByPathSerialized("C:\\Services\\Live Service.emproj");
  assertTitle("Live Service.emproj");
});

test("a project saved with no stage output clears both selectors and the previous binding", async () => {
  const { context } = sessionHarness();
  const stage = { value: "old" };
  const settings = { value: "old" };
  const sent = [];
  const elements = { stageDisplaySelect: stage, settingsStageDisplay: settings };
  context.document.getElementById = id => elements[id] ?? null;
  context.setStageDisplay("old");
  context.send = (channel, value) => sent.push([channel, value]);
  vm.runInContext(slice("function buildProjectOutputsSnapshot(", "function buildProjectStateSnapshot("), context);
  await context.applyProjectStateSnapshot({
    mediaQueue: [], projectOutputs: { stage: { display: "", profile: "notes" } },
  }, { skipStagingCleanup: true });
  assert.equal(stage.value, "");
  assert.equal(settings.value, "");
  assert.deepEqual(sent.filter(([channel]) => channel === "set-stage-display-index"), [["set-stage-display-index", ""]]);
  assert.deepEqual({ ...context.buildProjectOutputsSnapshot().stage }, { display: "", profile: "notes" });
});

for (const phase of ["apply", "commit"]) {
  test(`a failed ${phase} preserves the outgoing project and its save destination`, async () => {
    const { context, calls, assertTitle } = sessionHarness();
    const invoke = context.invoke;
    if (phase === "apply") {
      context.pinQueueMediaSources = async () => { throw new Error("staging failed"); };
    } else {
      context.invoke = async (channel, payload) => {
        if (channel === "commit-project-file-open") throw new Error("expired open");
        return invoke(channel, payload);
      };
    }
    await assert.rejects(context.openProjectByPathSerialized("/projects/failed.emproj"));
    assertTitle("old.emproj");
    assert.ok(calls.includes("discard-project-file-open"));
    assert.equal(context.currentProjectNeedsSaveAs, false);
    assert.equal(context.currentProjectPath, "/projects/old.emproj");
    assert.equal(context.currentProjectGuid, "old-guid");
    assert.equal(context.mediaQueue[0].id, "old-cue");
    assert.equal(context.projectThemeDefaults.old, true);
    assert.equal(context.hold.logoPath, "/old-logo.png");
    assert.equal(context.projectSessionRevision, 0);
    assert.equal(context.document.body.inert, false);
    context.invoke = async (channel, payload) => {
      assert.equal(channel, "write-project-file");
      assert.equal(payload.filePath, "/projects/old.emproj");
      assert.equal(payload.snapshot.mediaQueue[0].id, "old-cue");
      return { ok: true };
    };
    assert.equal(await context.saveCurrentProjectInStorageMode({ quiet: true }), true);
  });
}

test("only edits left by an interrupted session trigger recovery", async () => {
  const main = await readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8");
  const restore = vm.runInNewContext(main.slice(main.indexOf("async function restoredSession("),
    main.indexOf("async function handleLoadAutosaveProjectState(")) + "\nrestoredSession", {
    projectGuidFromSnapshot: state => state.projectGuid,
    projectFileVersion: async () => "original",
    readEmprojProjectGuid: async () => "service",
  });
  const projectPath = "/projects/Sunday.emproj";
  const prefs = {
    lastOpenedProjectPath: projectPath, lastOpenedProjectGuid: "service",
    lastOpenedProjectVersion: "original", lastClosedAutosaveId: "closed",
  };
  const saved = { id: "closed", projectPath, modified: false, needsSaveAs: false };
  const load = async (session, settings = prefs) => ({ ...await restore({
    projectPath: "/data/autosave.emproj", projectGuid: "service", mediaQueue: [{}], session,
  }, settings) });
  const normal = { projectPath, modified: false, recovered: false, needsSaveAs: false };
  assert.deepEqual(await load(saved), normal);
  assert.deepEqual(await load({ ...saved, id: "interrupted" }), normal);
  assert.deepEqual(await load({ ...saved, modified: true }), { ...normal, modified: true });
  assert.deepEqual(await load({ ...saved, id: "interrupted", modified: true }),
    { projectPath, modified: true, recovered: true, needsSaveAs: true });
  const protectedCopy = { ...normal, modified: true, needsSaveAs: true };
  assert.deepEqual(await load(saved, { ...prefs, lastOpenedProjectVersion: "different" }), protectedCopy);
  assert.deepEqual(await load({ ...saved, projectPath: "/different.emproj" }), { ...protectedCopy, projectPath: "" });
  assert.deepEqual(await load(undefined), protectedCopy);
  assert.deepEqual(await load({ ...saved, projectPath: "" }), { ...normal, projectPath: "", needsSaveAs: true });
});

for (const recovered of [false, true]) {
  test(`restored edits ${recovered ? "show recovery until Save As succeeds" : "resume silently and save in place"}`, async () => {
    const { context, assertTitle } = sessionHarness();
    const banner = { hidden: true };
    const get = context.document.getElementById;
    context.document.getElementById = id => id === "recoveryBanner" ? banner :
      ["autosaveStatus", "retryAutosave"].includes(id) ? {} : get(id);
    const projectPath = "/projects/Sunday.emproj";
    const session = { projectPath, modified: true, recovered, needsSaveAs: recovered };
    context.invoke = async channel => channel === "load-autosave-project-state" ? { session, mediaQueue: [] } : {};
    await context.restoreAutosavedProjectState();
    assertTitle("• Sunday.emproj");
    assert.equal(banner.hidden, !recovered);
    const destination = recovered ? "/projects/Copy.emproj" : projectPath;
    if (recovered) {
      context.invoke = async () => ({ canceled: true });
      assert.equal(await context.saveProject(), false);
      assertTitle("• Sunday.emproj");
      assert.equal(banner.hidden, false);
    }
    const calls = [];
    context.invoke = async (channel, payload) => {
      calls.push(channel);
      if (channel === "show-save-project-dialog") return { filePath: destination };
      assert.equal(payload.filePath, destination);
      return { ok: true };
    };
    assert.equal(await context.saveProject(), true);
    assert.deepEqual(calls, recovered ? ["show-save-project-dialog", "write-project-file"] : ["write-project-file"]);
    assertTitle(queueBasename(destination));
    assert.equal(banner.hidden, true);
  });
}

test("startup silently reopens the last file when the autosave is missing", async () => {
  const { context, calls, assertTitle } = sessionHarness();
  const invoke = context.invoke;
  context.invoke = async (channel, payload) => channel === "load-autosave-project-state" ?
    { reopenPath: "/projects/Sunday.emproj" } : invoke(channel, payload);
  context.showGnomeToast = assert.fail;
  await context.restoreAutosavedProjectState();
  assertTitle("Sunday.emproj");
  assert.ok(calls.includes("commit-project-file-open"));
  assert.equal(context.currentProjectNeedsSaveAs, false);
});

test("legacy autosaves without an original path stay untitled until Save As succeeds", async () => {
  const { context, assertTitle } = sessionHarness();
  context.invoke = async channel => channel === "load-autosave-project-state"
    ? { projectPath: "/userData/autosave.emproj", mediaQueue: [] } : {};
  await context.restoreAutosavedProjectState();
  assert.equal(context.currentProjectNeedsSaveAs, true);
  assertTitle("Untitled Project");
  context.invoke = async () => ({ canceled: true });
  assert.equal(await context.saveProject(), false);
  assertTitle("Untitled Project");
  context.invoke = async () => ({ filePath: "/projects/Evening.emproj" });
  assert.equal(await context.saveProject(), true);
  assertTitle("Evening.emproj");
});

for (const action of ["saveProject", "saveProjectAsDialog"]) {
  test(`${action} keeps edits to nested cue data during the file write unsaved`, async () => {
    const { context } = sessionHarness();
    const page = { text: "before" };
    context.mediaQueue = [{ id: "cue", deckSnapshot: { pages: [page] } }];
    context.writeAutosaveChunks = writeAutosaveChunks;
    // Deferred normalization retains the editable deck reference.
    context.buildProjectStateSnapshot = () => ({
      backgroundAudio: context.projectBackgroundAudio,
      mediaQueue: context.mediaQueue.map(item => ({ ...item })),
    });
    const write = Promise.withResolvers();
    const started = Promise.withResolvers();
    context.invoke = async (channel, payload) => {
      if (channel === "show-save-project-dialog") return { filePath: "/projects/copy.emproj" };
      assert.equal(channel, "write-project-file");
      started.resolve(structuredClone(payload.snapshot));
      return write.promise;
    };
    const saving = context[action]();
    const sent = await started.promise;
    page.text = "after";
    write.resolve({ ok: true });
    assert.equal(await saving, true);
    assert.equal(await context.projectHasChanges(context.buildProjectStateSnapshot(), () => {}), true);
    assert.equal(await context.projectHasChanges(sent, () => {}), false);
  });
}

test("Save As keeps the active title while writing and after a failed write", async () => {
  const { context, assertTitle } = sessionHarness();
  const write = Promise.withResolvers();
  const started = Promise.withResolvers();
  context.invoke = async channel => {
    if (channel === "show-save-project-dialog") return { filePath: "/projects/copy.emproj" };
    started.resolve();
    return write.promise;
  };
  const save = context.saveProjectAsDialog();
  await started.promise;
  assertTitle("old.emproj");
  write.reject(new Error("disk full"));
  assert.equal(await save, false);
  assertTitle("old.emproj");
});

for (const phase of ["preservation", "archive read", "pinning", "stage reset"]) {
  test(`project edits during ${phase} cancel replacement and discard pending media`, async () => {
    const { context, calls, assertTitle } = sessionHarness();
    if (phase === "preservation") {
      context.preserveCurrentProjectBeforeSwitch = async () => { context.mediaQueue[0].notes = "edited"; };
    } else if (phase === "archive read") {
      const invoke = context.invoke;
      context.invoke = async (...args) => {
        const result = await invoke(...args);
        if (args[0] === "read-project-file") context.mediaQueue[0].notes = "edited";
        return result;
      };
    } else if (phase === "pinning") {
      context.pinQueueMediaSources = async () => { context.mediaQueue[0].notes = "edited"; };
    } else {
      context.resetStageContentForProjectChange = async () => { context.mediaQueue[0].notes = "edited"; };
    }
    await assert.rejects(context.openProjectByPathSerialized("/projects/incoming.emproj"),
      error => error.code === "EMS_PROJECT_SWITCH_BLOCKED");
    assert.equal(context.currentProjectPath, "/projects/old.emproj");
    assertTitle("old.emproj");
    assert.equal(context.mediaQueue[0].notes, "edited");
    assert.ok(calls.includes("discard-project-file-open"));
    assert.ok(!calls.includes("commit-project-file-open"));
  });
}

test("live output starting during stage reset blocks identity and schedule replacement", async () => {
  const { context, calls } = sessionHarness();
  context.resetStageContentForProjectChange = async () => { context.live = true; };
  await assert.rejects(context.openProjectByPathSerialized("/projects/incoming.emproj"),
    error => error.code === "EMS_PROJECT_SWITCH_BLOCKED");
  assert.equal(context.currentProjectPath, "/projects/old.emproj");
  assert.equal(context.mediaQueue[0].id, "old-cue");
  assert.ok(calls.includes("discard-project-file-open"));
});

test("baseline and navigation refreshes do not cancel an otherwise unchanged open", async () => {
  const { context } = sessionHarness();
  context.preserveCurrentProjectBeforeSwitch = async () => {
    Object.assign(context.mediaQueue[0], { fileHash: "refreshed", modifiedTime: "now", liveSource: { snapshotId: "pin" } });
    context.currentQueueIndex = 0;
  };
  assert.equal(await context.openProjectByPathSerialized("/projects/incoming.emproj"), true);
});

for (const projectThemes of [undefined, {}, { bindings: { song: "missing" }, snapshots: {} }]) {
  test(`opening a project clears absent theme bindings and output-hold settings (${JSON.stringify(projectThemes)})`, async () => {
    const { context } = sessionHarness();
    assert.equal(await context.applyProjectStateSnapshot({ mediaQueue: [], projectThemes }, { deferMainActivation: true }), true);
    assert.equal(context.appliedPresentationTheme, null);
    assert.equal(context.hold.logoPath, "");
    assert.equal(JSON.stringify(context.projectThemeDefaults), JSON.stringify(projectThemes || null));
  });
}

test("opening a project applies its own bound theme and logo", async () => {
  const { context } = sessionHarness();
  const theme = { id: "incoming-theme" };
  assert.equal(await context.applyProjectStateSnapshot({
    mediaQueue: [], projectThemes: { bindings: { song: "theme" }, snapshots: { theme: { theme } } },
    projectOutputHold: { logoPath: "/incoming-logo.png" },
  }, { deferMainActivation: true }), true);
  assert.equal(context.appliedPresentationTheme.id, theme.id);
  assert.equal(context.hold.logoPath, "/incoming-logo.png");
});

for (const destination of ["/projects/old.emproj", "/projects/./old.emproj", "/projects/sub/../old.emproj"]) {
  test(`portable export refuses the active destination ${destination}`, async () => {
    const { context, calls } = sessionHarness();
    context.invoke = async (channel, payload) => {
      calls.push(channel);
      assert.equal(payload.defaultPath, "/projects/old-Portable.emproj");
      return { filePath: destination };
    };
    assert.equal(await context.exportPortableProjectDialog(), false);
    assert.deepEqual(calls, ["show-export-project-dialog"]);
    assert.equal(context.currentProjectGuid, "old-guid");
  });
}

test("portable export writes a separate packed copy without activating it", async () => {
  const { context, assertTitle } = sessionHarness();
  let write;
  context.invoke = async (channel, payload) => {
    if (channel === "show-export-project-dialog") return { filePath: payload.defaultPath };
    assert.equal(channel, "write-project-file");
    write = payload;
  };
  assert.equal(await context.exportPortableProjectDialog(), true);
  assert.equal(write.filePath, "/projects/old-Portable.emproj");
  assert.equal(write.mode, "packed");
  assert.equal(write.activateProject, false);
  assert.equal(write.snapshot.projectGuid, "new-guid");
  assert.equal(context.currentProjectPath, "/projects/old.emproj");
  assert.equal(context.currentProjectGuid, "old-guid");
  assertTitle("old.emproj");
});

test("Save As to the same destination preserves identity and creation time", async () => {
  const { context } = sessionHarness();
  context.invoke = async (channel, payload) => {
    if (channel === "show-save-project-dialog") return { filePath: "/projects/./old.emproj" };
    assert.equal(payload.snapshot.projectGuid, "old-guid");
    assert.equal(payload.snapshot.projectCreated, "old-created");
    return { ok: true };
  };
  assert.equal(await context.saveProjectAsDialog(), true);
  assert.equal(context.currentProjectGuid, "old-guid");
  assert.equal(context.currentProjectCreated, "old-created");
});

test("detached Scripture cues inherit only the incoming project's defaults, even before commit", async () => {
  const { context } = sessionHarness();
  const workspace = await readFile(new URL("../src/control-window/app-bible-workspace.mjs", import.meta.url), "utf8");
  Object.assign(context, {
    ...scriptureRender, scriptureCueStyle, overridesFromProjectScriptureText, bibleQueuePath,
    bibleVersionValue: value => value, normalizeScriptureReference: value => value,
    lowerThirdPreferenceChromaKeyColor: "#00ff00", scheduleNoteFields: () => ({}),
    projectScriptureOverrides: { lowerThirdBarBackgroundPath: "/old.png", lowerThirdFontSize: 54 },
    bibleDesignerState: { fontFamilyOverride: true, lowerThirdFontFamilyOverride: true },
    bibleStyleDirtyState: { lowerThirdFontFamily: true, lowerThirdBarBackgroundPath: true },
  });
  vm.runInContext(workspace.slice(workspace.indexOf("function resolvedBibleStyleDefaults("),
    workspace.indexOf("function hydrateBibleEntryStyle(")) +
    workspace.slice(workspace.indexOf("function clearBibleStyleDirtyState("),
      workspace.indexOf("async function applyBibleStyleToCurrentText(")), context);
  const state = {
    projectScriptureText: { presentation: { lowerThirdBarBackgroundPath: "/new.png", lowerThirdFontSize: 42 } },
    mediaQueue: [{}, { lowerThirdBarBackgroundPath: "", autoSplit: false }].map(bible => ({
      type: "bible", bible: { reference: "John 3:16", ...bible },
    })),
  };
  let prepared;
  context.prewarmScheduleMediaPaths = queue => { prepared = queue; };
  await assert.rejects(context.applyProjectStateSnapshot(state, {
    skipStagingCleanup: true, commitOpen: async () => { throw new Error("rejected"); },
  }), /rejected/);
  assert.equal(context.projectScriptureOverrides.lowerThirdBarBackgroundPath, "/old.png");
  assert.equal(context.bibleStyleDirtyState.lowerThirdFontFamily, true);
  assert.equal(prepared[0].bible.lowerThirdBarBackgroundPath, "/new.png");
  assert.equal(await context.applyProjectStateSnapshot(state, { skipStagingCleanup: true }), true);
  const [inherited, explicit] = context.mediaQueue;
  assert.equal(inherited.bible.lowerThirdFontSize, 42);
  assert.equal(inherited.bible.lowerThirdBarBackgroundPath, "/new.png");
  assert.equal(explicit.bible.lowerThirdBarBackgroundPath, "");
  assert.equal(explicit.bible.autoSplit, false);
  assert.equal(context.bibleDesignerState.fontFamilyOverride, false);
  assert.equal(context.bibleDesignerState.lowerThirdFontFamilyOverride, false);
  assert.ok(Object.values(context.bibleStyleDirtyState).every(flag => !flag));
});

test("the project path and queue change together while main-process activation is pending", async () => {
  const { context } = sessionHarness();
  const activation = Promise.withResolvers();
  const entered = Promise.withResolvers();
  context.invoke = channel => {
    assert.equal(channel, "set-active-project-path");
    entered.resolve();
    return activation.promise;
  };
  const applying = context.applyProjectStateSnapshot({
    projectPath: "/projects/incoming.emproj", mediaQueue: [],
  }, { skipStagingCleanup: true });
  await entered.promise;
  assert.equal(context.currentProjectPath, "/projects/incoming.emproj");
  assert.equal(context.mediaQueue.length, 0);
  activation.resolve();
  assert.equal(await applying, true);
});

test("autosave restores the separate preview cue while retaining the current selection", async () => {
  const { context } = sessionHarness();
  const previews = [];
  Object.assign(context, {
    currentMode: context.MEDIAPLAYER,
    queueSelectionRangeAnchorIndex: 0, queueInsertionSelectionExplicit: true,
    manualBoundaryPauseIndex: 1, pendingCueVolume: 0.3, cueVolumeDirty: true,
    isScheduleItemCurrentlyPlayable: () => true,
    scheduleNoteFields: () => ({}),
    loadQueueItemIntoPreviewCue: async index => previews.push(index),
    loadQueueItemIntoControlWindow: async () => previews.push("current"),
    resetPreviewSurfaceToEmptyState: () => previews.push("empty"),
  });
  const state = {
    mediaQueue: [0, 1, 2].map(index => ({ id: String(index), type: "image", path: "/slide-" + index + ".png" })),
    currentMode: context.MEDIAPLAYER, currentQueueIndex: 1, previewCueIndex: 2,
  };
  assert.equal(await context.applyProjectStateSnapshot(state, { skipStagingCleanup: true }), true);
  assert.equal(context.currentQueueIndex, 1);
  assert.equal(context.previewCueIndex, 2);
  assert.equal(context.selectedQueueAnchorIndex, 2);
  assert.equal(context.queueSelectionRangeAnchorIndex, 2);
  assert.equal(context.queueInsertionSelectionExplicit, false);
  assert.equal(context.manualBoundaryPauseIndex, -1);
  assert.equal(context.pendingCueVolume, null);
  assert.equal(context.cueVolumeDirty, false);
  assert.deepEqual(previews, [2]);
  assert.equal(await context.applyProjectStateSnapshot({ mediaQueue: [] }, { skipStagingCleanup: true }), true);
  assert.deepEqual(previews, [2, "empty"]);
});

test("opening a project syncs PPTX preview slide before capturing outgoing fingerprint", async () => {
  const { context } = sessionHarness();
  context.mediaQueue = [{ id: "deck-1", type: "pptx", path: "/deck.pptx", pptxSlideIndex: 0 }];
  context.syncCurrentPptxSlideForProjectSnapshot = async () => {
    context.mediaQueue[0].pptxSlideIndex = 3;
  };
  assert.equal(await context.openProjectByPathSerialized("/projects/incoming.emproj"), true);
  assert.equal(context.currentProjectPath, "/projects/incoming.emproj");
});

test("saveCurrentProjectInStorageMode and buildProjectStateSnapshot use deferred normalization consistently", async () => {
  const { context } = sessionHarness();
  const seen = [];
  Object.assign(context, {
    PROJECT_SCHEMA_VERSION: 2,
    projectScriptureTextFromOverrides: () => ({}),
    buildProjectOutputHoldSnapshot: () => ({}),
    buildProjectOutputsSnapshot: () => ({}),
    buildProjectQueueSnapshot: () => context.mediaQueue.map(item => context.buildProjectQueueItemSnapshot(item, false)),
    buildProjectQueueItemSnapshot: (item, defer) => {
      seen.push(defer);
      return defer ? { ...item, raw: true } : { ...item, normalized: true };
    },
  });
  vm.runInContext(slice("function buildProjectStateSnapshot(", "let savedContent ="), context);
  const snap = context.buildProjectStateSnapshot({ deferNormalization: true });
  assert.equal(snap.mediaQueue[0].raw, true);
  assert.equal(seen.at(-1), true);
  seen.length = 0;
  await context.saveCurrentProjectInStorageMode({ quiet: true });
  assert.deepEqual(seen, [false, true], "saved write normalizes while savedContent fingerprint defers normalization to match autosave");
});
