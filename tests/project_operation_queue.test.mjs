import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { attachElectronBridge } from "../src/control-window/app-renderer-bridge.mjs";
import * as project from "../src/control-window/app-project-session.mjs";

test("public project actions wait for pending edits and startup recovery before saving or closing", async t => {
  const calls = [];
  const edit = Promise.withResolvers();
  const recovery = Promise.withResolvers();
  async function invoke(channel) {
    calls.push(channel);
    if (channel === "show-background-audio-dialog") return edit.promise;
    if (channel === "load-autosave-project-state") return recovery.promise;
    if (channel === "begin-autosave-upload") return "upload";
    if (channel === "save-autosave-project-state") return { ok: true };
    return { canceled: true };
  }
  globalThis.window = { electron: { ipcRenderer: { invoke }, webUtils: {}, attachCubicWaveShaper() {} } };
  globalThis.document = { getElementById: () => null };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.invoke;
  });
  attachElectronBridge();

  const editing = project.editProjectBackgroundAudio(true);
  const restoring = project.restoreAutosavedProjectState();
  const pending = Promise.all([
    project.saveProject(),
    project.saveProjectAsDialog(),
    project.exportPortableProjectDialog(),
    project.saveCurrentProjectInStorageMode({ quiet: true }),
    project.flushAutosaveOnClose(),
  ]);
  await setImmediate();
  const duringEdit = calls.slice();
  edit.resolve({ canceled: true });
  await editing;
  await setImmediate();
  const duringRecovery = calls.slice();
  const timerDuringRecovery = project.autosaveWriteTimer;
  recovery.resolve(null);
  await restoring;
  await pending;

  assert.deepEqual(duringEdit, ["show-background-audio-dialog"]);
  assert.deepEqual(duringRecovery, [...duringEdit, "load-autosave-project-state"]);
  assert.equal(timerDuringRecovery, null);
  assert.deepEqual(calls, [
    ...duringRecovery,
    "show-save-project-dialog", "show-save-project-dialog", "show-export-project-dialog",
    "begin-autosave-upload", "append-autosave-chunk", "save-autosave-project-state",
  ]);
  assert.equal(project.autosaveWriteTimer, null);
});
