import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { AUTOSAVE_CHUNK_LENGTH, writeAutosaveChunks } from "../src/shared/autosave-stream.mjs";

test("autosave splits a large single cue, preserves JSON data and yields to other tasks", async () => {
  const snapshot = {
    name: "a".repeat(4095) + "🎵",
    mediaQueue: [{ deckSnapshot: { pages: Array.from({ length: 4000 }, (_, index) => ({
      id: index, text: 'a"\n\\\u0000'.repeat(30), optional: undefined,
    })) } }],
    sparse: [NaN, undefined, null],
  };
  let turns = 0;
  const timer = setInterval(() => { turns++; }, 0);
  const chunks = [];
  try {
    await writeAutosaveChunks(snapshot, async chunk => chunks.push(chunk), () => {});
  } finally {
    clearInterval(timer);
  }
  assert.ok(turns > 0);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= AUTOSAVE_CHUNK_LENGTH));
  assert.equal(chunks.join(""), JSON.stringify(snapshot));
});

const session = await readFile(new URL("../src/control-window/app-project-session.mjs", import.meta.url), "utf8");
function section(start, end) {
  return session.slice(session.indexOf(start), session.indexOf(end, session.indexOf(start)));
}

test("the unsaved marker tracks content edits and undo across streamed chunks", async () => {
  const context = vm.createContext({ writeAutosaveChunks, savedContent: null });
  vm.runInContext(section("function projectContent(", "function assertProjectSwitchContentUnchanged("), context);
  const mediaQueue = [
    { id: "a", notes: "x".repeat(4095) + "🎵" + "z".repeat(AUTOSAVE_CHUNK_LENGTH) },
    { id: "b", notes: "Verse 2" },
  ];
  context.savedContent = context.projectSwitchContentFingerprint({ mediaQueue });
  const changed = () => context.projectHasChanges({
    mediaQueue: mediaQueue.values(), currentQueueIndex: 1, previewCueIndex: 0,
  }, () => {});
  Object.assign(mediaQueue[0], { missing: true, fileHash: "updated", liveSource: {}, sizeBytes: 12 });
  assert.equal(await changed(), false);
  mediaQueue[1].notes = "Chorus";
  assert.equal(await changed(), true);
  mediaQueue[1].notes = "Verse 2";
  assert.equal(await changed(), false);
  mediaQueue.pop();
  assert.equal(await changed(), true);
});

for (const phase of ["upload", "commit"]) {
  test(`edit and close during autosave ${phase} acknowledge the most recent durable snapshot`, async () => {
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const chunks = new Map();
    const saved = [];
    const discarded = [];
    let count = 0;
    const context = vm.createContext({
      paintProjectStatus() {},
      console, performance, setTimeout, clearTimeout, writeAutosaveChunks,
      autosaveRevision: 0, committedAutosaveRevision: -1, autosaveInFlight: null,
      projectHasChanges: async () => false, projectModified: false, currentProjectNeedsSaveAs: false,
      autosaveWriteWaiters: [], autosaveWriteTimer: null, AUTOSAVE_WRITE_DEBOUNCE_MS: 0,
      projectSessionRevision: 1, mediaQueue: [{ name: "first" }],
      projectQueueIdentitySteps: function* () {}, buildProjectQueueItemSnapshot: item => item,
      buildProjectStateSnapshot: ({ queue }) => ({ mediaQueue: queue }),
      async invoke(channel, token, chunk) {
        if (channel === "begin-autosave-upload") {
          chunks.set(++count, []);
          return count;
        }
        if (channel === "discard-autosave-upload") {
          discarded.push(token);
          chunks.delete(token);
          return;
        }
        if (token === 1 && channel === (phase === "upload" ? "append-autosave-chunk" : "save-autosave-project-state")) {
          entered.resolve();
          await proceed.promise;
        }
        if (channel === "append-autosave-chunk") chunks.get(token).push(chunk);
        else if (channel === "save-autosave-project-state") {
          saved.push(JSON.parse(chunks.get(token).join("")).mediaQueue[0].name);
          chunks.delete(token);
          return { ok: true };
        }
      },
    });
    vm.runInContext(section("async function persistAutosave()", "async function stampBaseline") +
      section("async function flushAutosaveOnClose(", "/** Re-stamp"), context);
    const first = context.scheduleAutosaveProjectState();
    await entered.promise;
    context.mediaQueue[0].name = "latest";
    const edit = context.scheduleAutosaveProjectState();
    const close = context.flushAutosaveOnClose();
    proceed.resolve();
    assert.deepEqual(await Promise.all([first, edit, close]), [true, true, undefined]);
    assert.deepEqual(saved, phase === "upload" ? ["latest"] : ["first", "latest"]);
    assert.deepEqual(discarded, phase === "upload" ? [1] : []);
    assert.equal(chunks.size, 0);
  });
}

test("a new project can flush while the previous project is discarding an upload", async () => {
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const commits = [];
  let uploads = 0;
  const context = vm.createContext({
    performance, writeAutosaveChunks,
    autosaveRevision: 1, committedAutosaveRevision: -1, autosaveInFlight: null,
    projectHasChanges: async () => false, projectModified: false, currentProjectNeedsSaveAs: false,
    projectSessionRevision: 1, mediaQueue: [],
    projectQueueIdentitySteps: function* () {},
    buildProjectStateSnapshot: ({ queue }) => ({ mediaQueue: queue }),
    async invoke(channel, token) {
      if (channel === "begin-autosave-upload") return ++uploads;
      if (channel === "append-autosave-chunk" && token === 1) {
        entered.resolve();
        await proceed.promise;
      }
      if (channel === "save-autosave-project-state") {
        commits.push(token);
        return { ok: true };
      }
    },
  });
  vm.runInContext(section("async function persistAutosave()", "function scheduleAutosaveProjectState"), context);
  const oldSave = assert.rejects(context.commitLatestAutosave(), /Project changed/);
  await entered.promise;
  context.projectSessionRevision++;
  context.autosaveRevision++;
  const newSave = context.commitLatestAutosave();
  proceed.resolve();
  await Promise.all([oldSave, newSave]);
  assert.deepEqual(commits, [2]);
  assert.equal(context.committedAutosaveRevision, context.autosaveRevision);
});

test("flushAutosaveOnClose reuses an identical in-flight or committed save and flushes navigation changes", async () => {
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const commits = [];
  let uploads = 0;
  const context = vm.createContext({
    paintProjectStatus() {},
    console, performance, setTimeout, clearTimeout, writeAutosaveChunks,
    autosaveRevision: 0, committedAutosaveRevision: -1, autosaveInFlight: null,
    projectHasChanges: async () => false, projectModified: false, currentProjectNeedsSaveAs: false,
    autosaveWriteWaiters: [], autosaveWriteTimer: null, AUTOSAVE_WRITE_DEBOUNCE_MS: 0,
    projectSessionRevision: 1, currentMode: 0, currentQueueIndex: 0, previewCueIndex: -1,
    mediaQueue: [{ id: "cue-1", name: "first" }, { id: "cue-2", name: "second" }],
    projectQueueIdentitySteps: function* () {}, buildProjectQueueItemSnapshot: item => item,
    buildProjectStateSnapshot: ({ queue }) => ({ currentQueueIndex: context.currentQueueIndex, mediaQueue: queue }),
    async invoke(channel, token) {
      if (channel === "begin-autosave-upload") return ++uploads;
      if (channel === "save-autosave-project-state") {
        commits.push(token);
        if (token === 1) {
          entered.resolve();
          await proceed.promise;
        }
        return { ok: true };
      }
    },
  });
  vm.runInContext(section("async function persistAutosave()", "async function stampBaseline") +
    section("async function flushAutosaveOnClose(", "/** Re-stamp"), context);

  const scheduled = context.scheduleAutosaveProjectState();
  await entered.promise;
  const closeDuringFlight = context.flushAutosaveOnClose();
  proceed.resolve();
  await Promise.all([scheduled, closeDuringFlight]);
  assert.deepEqual(commits, [1], "must not write a duplicate snapshot while the identical save is in flight");

  await context.flushAutosaveOnClose();
  assert.deepEqual(commits, [1], "must not rewrite when nothing changed since the last commit");

  context.currentQueueIndex = 1;
  await context.flushAutosaveOnClose();
  assert.deepEqual(commits, [1, 2], "must flush when navigation state changed after the last commit");
});

test("flushAutosaveOnClose flushes untracked edits made during an in-flight save", async () => {
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const chunks = new Map();
  const saved = [];
  let uploads = 0;
  const context = vm.createContext({
    paintProjectStatus() {},
    console, performance, setTimeout, clearTimeout, writeAutosaveChunks,
    autosaveRevision: 0, committedAutosaveRevision: -1, autosaveInFlight: null,
    projectHasChanges: async () => false, projectModified: false, currentProjectNeedsSaveAs: false,
    autosaveWriteWaiters: [], autosaveWriteTimer: null, AUTOSAVE_WRITE_DEBOUNCE_MS: 0,
    projectSessionRevision: 1, currentQueueIndex: 0,
    mediaQueue: [{ id: "cue-1", cueVolume: 1 }],
    projectQueueIdentitySteps: function* () {}, buildProjectQueueItemSnapshot: item => ({ ...item }),
    buildProjectStateSnapshot: ({ queue }) => ({ currentQueueIndex: context.currentQueueIndex, mediaQueue: queue }),
    async invoke(channel, token, chunk) {
      if (channel === "begin-autosave-upload") {
        chunks.set(++uploads, []);
        return uploads;
      }
      if (channel === "append-autosave-chunk") {
        chunks.get(token).push(chunk);
      } else if (channel === "save-autosave-project-state") {
        const parsed = JSON.parse(chunks.get(token).join(""));
        saved.push({ idx: parsed.currentQueueIndex, vol: parsed.mediaQueue[0].cueVolume });
        chunks.delete(token);
        if (token === 1) {
          entered.resolve();
          await proceed.promise;
        }
        return { ok: true };
      }
    },
  });
  vm.runInContext(section("async function persistAutosave()", "async function stampBaseline") +
    section("async function flushAutosaveOnClose(", "/** Re-stamp"), context);

  const scheduled = context.scheduleAutosaveProjectState();
  await entered.promise;
  // Mutate both navigation and cueVolume without calling scheduleAutosaveProjectState.
  context.currentQueueIndex = 1;
  context.mediaQueue[0].cueVolume = 0.25;
  const close = context.flushAutosaveOnClose();
  proceed.resolve();
  await Promise.all([scheduled, close]);
  assert.deepEqual(saved, [
    { idx: 0, vol: 1 },
    { idx: 1, vol: 0.25 },
  ], "must persist untracked mutations made while an earlier autosave was in flight");
});

test("flushAutosaveOnClose flushes a new project session even when revisions match", async () => {
  const commits = [];
  let uploads = 0;
  const context = vm.createContext({
    paintProjectStatus() {},
    console, performance, setTimeout, clearTimeout, writeAutosaveChunks,
    autosaveRevision: 1, committedAutosaveRevision: 1, autosaveInFlight: null,
    projectHasChanges: async () => false, projectModified: false, currentProjectNeedsSaveAs: false,
    autosaveWriteWaiters: [], autosaveWriteTimer: null, AUTOSAVE_WRITE_DEBOUNCE_MS: 0,
    projectSessionRevision: 1,
    mediaQueue: [{ id: "cue-1" }],
    projectQueueIdentitySteps: function* () {}, buildProjectQueueItemSnapshot: item => item,
    buildProjectStateSnapshot: ({ queue }) => ({ mediaQueue: queue }),
    async invoke(channel, token) {
      if (channel === "begin-autosave-upload") return ++uploads;
      if (channel === "save-autosave-project-state") {
        commits.push({ session: context.projectSessionRevision, token });
        return { ok: true };
      }
    },
  });
  vm.runInContext(section("async function persistAutosave()", "async function stampBaseline") +
    section("async function flushAutosaveOnClose(", "/** Re-stamp"), context);

  await context.flushAutosaveOnClose();
  assert.deepEqual(commits, [{ session: 1, token: 1 }]);

  context.projectSessionRevision = 2;
  await context.flushAutosaveOnClose();
  assert.deepEqual(commits, [
    { session: 1, token: 1 },
    { session: 2, token: 2 },
  ], "switching projectSessionRevision must flush even when autosaveRevision matches");
});
