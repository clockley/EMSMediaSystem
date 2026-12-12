import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../src/media-window/media.mjs", import.meta.url), "utf8");

function harness() {
  const timers = [];
  const handlers = new Map();
  const overlay = { hidden: true, dataset: {}, setAttribute() {} };
  const title = { textContent: "" };
  const s = {
    time: 1000, streamStatusShownAt: 0, streamStatusState: "", streamStatusRevision: 0,
    liveStreamMode: true, liveStreamStatusListeners: null, STREAM_MIN_LOADING_STATUS_MS: 500,
    Date: { now: () => s.time },
    document: { getElementById: (id) => ({ streamStatusOverlay: overlay, streamStatusTitle: title })[id] || null },
    window: { setTimeout: (callback, delay) => timers.push({ callback, delay }) },
    HTMLMediaElement: { HAVE_FUTURE_DATA: 3 },
    reportProjectionError() {},
  };
  const video = {
    readyState: 0,
    addEventListener: (event, callback) => handlers.set(event, callback),
    removeEventListener: (event, callback) => { if (handlers.get(event) === callback) handlers.delete(event); },
  };
  vm.createContext(s);
  for (const name of ["showStreamStatus", "hideStreamStatus", "showStreamError", "showStreamLoading",
    "clearLiveStreamStatusHandlers", "installLiveStreamStatusHandlers"]) {
    const match = source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"));
    assert.ok(match, name);
    vm.runInContext(match[0], s);
  }
  s.installLiveStreamStatusHandlers(video);
  s.showStreamLoading();
  s.showStreamError("OLD ERROR");
  assert.equal(timers[0].delay, 500);
  return { s, timers, handlers, overlay, title };
}

for (const readiness of ["canplay", "playing"]) {
  test(`${readiness} prevents a deferred stream error from resurfacing`, () => {
    const { s, timers, handlers, overlay } = harness();
    handlers.get(readiness)();
    s.time += 500;
    timers[0].callback();
    assert.equal(overlay.hidden, true);
    assert.equal(overlay.dataset.state, "");
  });
}

test("stream teardown invalidates a delayed error before replacement loading", () => {
  const { s, timers, overlay, title } = harness();
  s.clearLiveStreamStatusHandlers();
  s.showStreamLoading("NEW STREAM");
  s.time += 500;
  timers[0].callback();
  assert.equal(overlay.hidden, false);
  assert.equal(overlay.dataset.state, "loading");
  assert.notEqual(title.textContent, "OLD ERROR");
});

test("a newer loading status supersedes the previous delayed error", () => {
  const { s, timers, overlay } = harness();
  s.showStreamLoading("Buffering again");
  s.time += 500;
  timers[0].callback();
  assert.equal(overlay.dataset.state, "loading");
});

test("an unsuperseded stream error still appears after minimum loading time", () => {
  const { s, timers, overlay, title } = harness();
  s.time += 500;
  timers[0].callback();
  assert.equal(overlay.hidden, false);
  assert.equal(overlay.dataset.state, "error");
  assert.equal(title.textContent, "OLD ERROR");
});
