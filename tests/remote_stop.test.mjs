import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { waitForPresentation } from "../src/control-window/remote-stop.mjs";

test("Stop confirms an already cleared output immediately", async () => {
  assert.equal(await waitForPresentation(() => true, 4000, new EventTarget()), true);
});

test("Stop rechecks live state on playback events and releases listeners", async () => {
  const events = new EventTarget();
  let stopped = false;
  const confirmation = waitForPresentation(() => stopped, 4000, events);
  events.dispatchEvent(new Event("ems-schedule-rendered"));
  assert.equal(getEventListeners(events, "ems-schedule-rendered").length, 1);
  stopped = true;
  events.dispatchEvent(new Event("ems-presentation-changed"));
  assert.equal(getEventListeners(events, "ems-presentation-changed").length, 0);
  assert.equal(getEventListeners(events, "ems-schedule-rendered").length, 0);
  assert.equal(await confirmation, true);
});

test("Stop times out if the output stays live", async () => {
  const events = new EventTarget();
  assert.equal(await waitForPresentation(() => false, 1, events), false);
  assert.equal(getEventListeners(events, "ems-presentation-changed").length, 0);
});

test("a presentation read failure rejects the wait and removes both listeners", async () => {
  const events = new EventTarget();
  let failed = false;
  const confirmation = waitForPresentation(() => {
    if (failed) throw new Error("output closed");
    return false;
  }, 4000, events);
  failed = true;
  events.dispatchEvent(new Event("ems-presentation-changed"));
  await assert.rejects(confirmation, /output closed/);
  assert.equal(getEventListeners(events, "ems-presentation-changed").length, 0);
  assert.equal(getEventListeners(events, "ems-schedule-rendered").length, 0);
});
