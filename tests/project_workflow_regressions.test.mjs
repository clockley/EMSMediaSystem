import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../src/control-window/app-project-session.mjs", import.meta.url), "utf8");

function slice(first, next) {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

function sessionHarness() {
  const importedNames = source.slice(source.indexOf("import {"), source.indexOf('} from "./app-renderer.mjs"'))
    .match(/^  (\w+),?$/gm).map(name => name.trim().replace(",", ""));
  const context = Object.fromEntries(importedNames.map(name => [name, () => {}]));
  const calls = [];
  Object.assign(context, {
    console: { error() {} }, structuredClone,
    currentProjectPath: "/projects/old.emproj", currentProjectGuid: "old-guid",
    currentProjectCreated: "old-created", currentProjectStorageMode: "working",
    currentProjectNeedsSaveAs: false, projectSessionRevision: 0,
    mediaQueue: [{ id: "old-cue", path: "/old.png", type: "image", notes: "before" }],
    currentMode: 0, MEDIAPLAYER: 1, currentQueueIndex: -1, previewCueIndex: -1,
    projectBackgroundAudio: null, projectScriptureOverrides: {}, bibleDesignerState: {},
    bibleStyleDirtyState: {}, stageContentCache: {}, projectStageConfig: {},
    projectThemeDefaults: { old: true }, appliedPresentationTheme: { id: "old-theme" },
    hold: { logoPath: "/old-logo.png" }, live: false,
    document: { getElementById: () => null },
    queueClearBlockedByLivePresentation: () => context.live,
    isActiveMediaWindow: () => false, isLocalAppWindowPresentationActive: () => false,
    bibleLowerThirdOutputActive: false, activeLowerThirdContentType: null,
    projectGuidFromState: state => state.projectGuid || "incoming-guid",
    generateProjectGuid: () => "new-guid", normalizeProjectGuid: value => value,
    ensureProjectQueueIdentityAndGroups() {}, clearBackgroundAudio() {},
    overridesFromProjectScriptureText: () => ({}), resolvedBibleStyleDefaults: () => ({}),
    prewarmScheduleMediaPaths: async () => [], pinQueueMediaSources: async () => false,
    resetStageContentForProjectChange: async () => {},
    setSharedRendererState: patch => Object.assign(context, patch),
    normalizeOutputHoldPreferences: prefs => ({ logoPath: "", ...prefs }),
    applyOutputHoldPreferences: prefs => { context.hold = prefs; },
    buildProjectStateSnapshot: (options = {}) => structuredClone({
      projectPath: context.currentProjectPath, projectGuid: context.currentProjectGuid,
      backgroundAudio: context.projectBackgroundAudio, projectThemes: context.projectThemeDefaults,
      projectScriptureText: {}, projectOutputs: {}, projectOutputHold: context.hold,
      mediaQueue: context.mediaQueue, ...options,
    }),
    buildProjectQueueSnapshot: () => context.mediaQueue,
    preserveCurrentProjectBeforeSwitch: async () => { calls.push("preserve"); },
    invoke: async (channel, payload) => {
      calls.push(channel);
      if (channel === "read-project-file") return {
        data: JSON.stringify({ mediaQueue: [], currentMode: 0 }), openToken: "pending",
      };
      return { ok: true };
    },
    fallbackUnavailableBibleTranslationsOnLoad: async () => false,
    refreshMissingFlagsAndWarn: async () => {}, scheduleAutosaveProjectState() {},
    syncCurrentPptxSlideForProjectSnapshot: async () => {},
    navigator: { platform: "Linux" },
  });
  vm.createContext(context);
  vm.runInContext([
    slice("function projectSessionIsActive(", "async function preserveCurrentProjectBeforeSwitch("),
    slice("async function cleanupStagingForCurrentProjectBeforeSwitch(", "function scheduleAutosaveProjectState("),
    slice("async function openProjectByPathSerialized(", "async function saveProjectAsDialog("),
    slice("async function exportPortableProjectDialog(", "async function restoreAutosavedProjectState("),
  ].join("\n"), context);
  return { context, calls };
}

for (const phase of ["preservation", "archive read", "stage reset"]) {
  test(`project edits during ${phase} cancel replacement and discard pending media`, async () => {
    const { context, calls } = sessionHarness();
    if (phase === "preservation") {
      context.preserveCurrentProjectBeforeSwitch = async () => { context.mediaQueue[0].notes = "edited"; };
    } else if (phase === "archive read") {
      const invoke = context.invoke;
      context.invoke = async (...args) => {
        const result = await invoke(...args);
        if (args[0] === "read-project-file") context.mediaQueue[0].notes = "edited";
        return result;
      };
    } else {
      context.resetStageContentForProjectChange = async () => { context.mediaQueue[0].notes = "edited"; };
    }
    await assert.rejects(context.openProjectByPathSerialized("/projects/incoming.emproj"),
      error => error.code === "EMS_PROJECT_SWITCH_BLOCKED");
    assert.equal(context.currentProjectPath, "/projects/old.emproj");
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
  const { context } = sessionHarness();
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
  assert.equal(JSON.parse(write.data).projectGuid, "new-guid");
  assert.equal(context.currentProjectPath, "/projects/old.emproj");
  assert.equal(context.currentProjectGuid, "old-guid");
});
