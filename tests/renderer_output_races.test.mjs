import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { attachElectronBridge } from "../src/control-window/app-renderer-bridge.mjs";
import { configureConfidenceMonitor, installDisplayChangeHandler } from "../src/control-window/app-confidence-monitor.mjs";
import { populateDisplaySelect } from "../src/control-window/app-operator-chrome.mjs";
import { populateStageDisplaySelect } from "../src/control-window/app-live-outputs-helpers.mjs";
import { setStageDisplay, latestOutputStatus } from "../src/control-window/app-output-state.mjs";
import { navigationState } from "../src/control-window/app-navigation-state.mjs";
import * as outputs from "../src/control-window/app-live-outputs.mjs";
import {
  configureBibleScriptureRender, refreshBiblePreviewMediaWindowSize,
  resetBiblePreviewMediaWindowSize, selectedBiblePreviewOutputSize,
} from "../src/shared/app-bible-scripture-render.mjs";

function renderer(t, elements, invoke, on = () => {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const toast = {
    classList: { add() {}, remove() {}, contains: () => false },
    style: {}, setAttribute() {}, replaceChildren(text) { this.text = text; },
  };
  globalThis.window = {
    electron: { ipcRenderer: { invoke, on, send() {} }, webUtils: {}, attachCubicWaveShaper() {} },
    setTimeout() {},
  };
  globalThis.document = {
    getElementById: id => id === "gnomeToast" ? toast : elements[id] ?? null,
    createTextNode: text => text,
    querySelector: () => null,
    querySelectorAll: selector => selector === "#dspSelct, #dspSelctStreams" ? [elements.dspSelct] : [],
    createElement: () => ({ dataset: {} }),
    createDocumentFragment: () => ({ children: [], appendChild(option) { this.children.push(option); } }),
  };
  attachElectronBridge();
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.invoke;
  });
  return toast;
}

function displaySelect(id) {
  return {
    id, value: "", options: [{ value: "" }],
    appendChild(child) { this.options.push(...(child.children ?? [child])); },
  };
}

function displays(value) {
  return {
    displays: [value, "other"].map(value => ({ value, label: value })),
    defaultDisplayIndex: value, defaultLowerThirdDisplayIndex: value, defaultStageDisplayIndex: value,
  };
}

for (const [id, refresh] of [["dspSelct", populateDisplaySelect], ["stageDisplaySelect", populateStageDisplaySelect]]) {
  test(`late display enumeration cannot revert newer ${id} options`, async t => {
    const select = displaySelect(id);
    const pending = Promise.withResolvers();
    const responses = [pending.promise, Promise.resolve(displays("new"))];
    renderer(t, { [id]: select }, () => responses.shift());
    const older = refresh({ force: true });
    await refresh({ force: true });
    pending.resolve(displays("old"));
    await older;
    assert.deepEqual(select.options.map(o => o.value), ["", "new", "other"]);
    assert.equal(select.value, "new");
  });
}

test("display detection preserves an operator selection made while waiting for the result", async t => {
  const select = displaySelect("dspSelct");
  const pending = Promise.withResolvers();
  renderer(t, { dspSelct: select }, () => pending.promise);
  const refresh = populateDisplaySelect({ force: true });
  select.value = "other";
  select.onchange({ target: select });
  pending.resolve(displays("default"));
  await refresh;
  assert.equal(select.value, "other");
});

test("clearing the stage display wins over a pending saved default", async t => {
  const select = displaySelect("stageDisplaySelect");
  const pending = Promise.withResolvers();
  renderer(t, { stageDisplaySelect: select }, () => pending.promise);
  setStageDisplay("previous");
  const refresh = populateStageDisplaySelect();
  setStageDisplay("");
  pending.resolve(displays("previous"));
  await refresh;
  assert.equal(select.value, "");
});

test("a failed stage refresh during hotplug leaves the audience settings usable", async t => {
  const handlers = {};
  const log = t.mock.method(console, "error", () => {});
  const elements = { stageDisplaySelect: displaySelect("stageDisplaySelect") };
  renderer(t, elements, async () => { throw new Error("unavailable"); },
    (channel, handler) => { handlers[channel] = handler; });
  const events = [];
  configureConfidenceMonitor({
    populateDisplaySelect: async () => { events.push("audience"); },
    reportDisplayConflicts: () => events.push("conflicts"),
  });
  installDisplayChangeHandler();
  await handlers["display-changed"]();
  assert.deepEqual(events, ["audience", "conflicts"]);
  assert.equal(log.mock.callCount(), 1);
});

test("closing stage controls while status loads keeps them closed and preserves a newer status", async t => {
  const pending = Promise.withResolvers();
  const panel = {
    hidden: true,
    removeAttribute() { this.hidden = false; },
    setAttribute() { this.hidden = true; },
  };
  renderer(t, { stageControlsBackdrop: panel, settingsControlsBackdrop: { hidden: true } }, () => pending.promise);
  const opening = outputs.openStageControls();
  await setImmediate();
  outputs.closeStageControls();
  const current = { sessionId: "new" };
  outputs.updateStageStatusUi(current);
  pending.resolve({ sessionId: "old" });
  await opening;
  assert.equal(panel.hidden, true);
  assert.equal(navigationState.state, "media");
  assert.equal(latestOutputStatus, current);
});

test("changing the stage display during setup cancels a private message for the original display", async t => {
  const opening = Promise.withResolvers();
  const calls = [];
  const select = { value: "original" };
  renderer(t, { stageDisplaySelect: select, stageMessageText: { value: "Private" } }, async channel => {
    calls.push(channel);
    if (channel === "create-stage-window") return opening.promise;
    return { delivered: true };
  });
  const showing = outputs.showPrivateStageMessage();
  select.value = "replacement";
  opening.resolve({ sessionId: "original-session" });
  assert.equal(await showing, false);
  assert.deepEqual(calls, ["create-stage-window"]);
});

test("a closed audience window cannot supply the next window's Bible preview dimensions", async t => {
  renderer(t, {}, async () => null);
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  const results = [old.promise, next.promise];
  configureBibleScriptureRender({ invoke: () => results.shift() });
  t.after(resetBiblePreviewMediaWindowSize);
  const first = refreshBiblePreviewMediaWindowSize();
  resetBiblePreviewMediaWindowSize();
  const second = refreshBiblePreviewMediaWindowSize();
  old.resolve({ width: 640, height: 480 });
  assert.equal(await first, null);
  const joined = refreshBiblePreviewMediaWindowSize();
  const bounds = { width: 1280, height: 720 };
  next.resolve(bounds);
  assert.deepEqual(await second, bounds);
  assert.deepEqual(await joined, bounds);
  assert.deepEqual(selectedBiblePreviewOutputSize(), bounds);
});

test("a late alert dialog load cannot move focus back or replace newer messages and status", async t => {
  const reads = Promise.withResolvers();
  const history = Promise.withResolvers();
  const focus = [];
  const elements = {
    nurseryAlertIdentifier: { value: "", focus: () => focus.push("nursery") },
    alertMessageText: { value: "", focus: () => focus.push("message") },
  };
  renderer(t, elements, async channel => {
    if (channel === "alerts:get") return reads.promise;
    if (channel === "get-setting") return history.promise;
    assert.equal(channel, "set-setting");
  });
  const opening = outputs.openLiveLayers("nursery");
  outputs.selectLiveLayersPage("message", { focus: true });
  const status = { sessionId: "current" };
  outputs.updateAlertsSnapshot({ status });
  await outputs.rememberRecentAlertMessage("Latest");
  reads.resolve({ status: { sessionId: "obsolete" } });
  history.resolve(["Older"]);
  await opening;
  assert.equal(outputs.activeLiveLayersPage, "message");
  assert.equal(focus.at(-1), "message");
  assert.equal(latestOutputStatus, status);
  assert.equal(outputs.recentAlertMessages[0].message, "Latest");
});

test("nursery submissions preserve the next draft while an overlay opens", async t => {
  const pending = Promise.withResolvers();
  const input = { value: "123" };
  const sent = [];
  renderer(t, { nurseryAlertIdentifier: input }, async (channel, alert) => {
    assert.equal(channel, "alerts:show");
    sent.push(alert.identifier);
    return pending.promise;
  });
  const first = outputs.addNurseryAlertFromDraft();
  const repeat = outputs.addNurseryAlertFromDraft();
  input.value = "456";
  pending.resolve({});
  await Promise.all([first, repeat]);
  assert.equal(input.value, "456");
  assert.deepEqual(sent, ["123"]);
});

test("Clear cannot overtake a Show awaiting the audience overlay", async t => {
  const firstShow = Promise.withResolvers();
  const writingHistory = Promise.withResolvers();
  const events = [];
  const toast = renderer(t, { alertMessageText: { value: "Starting soon" } }, async channel => {
    if (channel === "set-setting") return writingHistory.promise;
    events.push(channel);
    if (channel === "alerts:show") {
      await firstShow.promise;
      events.push("shown");
    }
    return {};
  });
  const show = outputs.showAudienceAlert("immediate");
  const clear = outputs.clearAudienceAlert();
  firstShow.resolve();
  await clear;
  writingHistory.resolve();
  await show;
  assert.deepEqual(events, ["alerts:show", "shown", "alerts:clear"]);
  assert.equal(toast.text, "Alert cleared");
});
