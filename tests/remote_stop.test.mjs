import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getEventListeners } from "node:events";
import vm from "node:vm";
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

test("waitForScheduledItemLive waits through close-and-reopen audio transitions and resolves promptly on cancel", async () => {
  const bridge = await readFile(
    new URL("../src/control-window/app-remote-bridge.mjs", import.meta.url),
    "utf8",
  );
  const playback = await readFile(
    new URL("../src/control-window/app-media-runtime.mjs", import.meta.url),
    "utf8",
  );
  const helperSource = bridge.slice(
    bridge.indexOf("async function waitForScheduledItemLive("),
    bridge.indexOf("async function handleRequest("),
  );
  assert.ok(helperSource.includes("waitForPresentation"), "expected waitForScheduledItemLive helper");
  assert.equal(
    (bridge.match(/await waitForScheduledItemLive\(item\)/g) || []).length,
    2,
    "both display and non-live slides.select should wait for pending transitions",
  );
  assert.match(playback, /setPlaybackState\(\{[^}]*playingMediaAudioOnly[^}]*\}\);\s*notifyPresentationChanged\(\)/);

  const run = async ({ initialLive, initialPending, finish }) => {
    const events = new EventTarget();
    const audioItem = { id: "audio" };
    const state = {
      live: initialLive,
      pendingQueueSwitchIndex: initialPending ? 0 : null,
      transitioning: initialPending,
    };
    const context = vm.createContext({
      mediaQueue: [audioItem],
      PRESENTATION_WAIT_MS: 2000,
      queueIndexIsLiveForDisplay: (index) => index === 0 && state.live,
      get pendingQueueSwitchIndex() { return state.pendingQueueSwitchIndex; },
      audiencePlaybackCoordinator: {
        isTransitioningItem: (item) => item === audioItem && state.transitioning,
      },
      waitForPresentation: (predicate, timeoutMs) => waitForPresentation(predicate, timeoutMs, events),
    });
    vm.runInContext(`${helperSource}\nglobalThis.waitLive = waitForScheduledItemLive;`, context);
    const pending = context.waitLive(audioItem);
    if (finish) {
      setImmediate(() => {
        finish(state);
        events.dispatchEvent(new Event("ems-presentation-changed"));
      });
    }
    return pending;
  };

  // Already live and settled returns immediately.
  assert.equal(await run({ initialLive: true, initialPending: false }), true);

  // Close-window -> local audio play -> complete() settles true.
  assert.equal(
    await run({
      initialLive: false,
      initialPending: true,
      finish(state) {
        state.pendingQueueSwitchIndex = null;
        state.live = true;
        state.transitioning = false;
      },
    }),
    true,
  );

  // Cancelled/failed transition settles false as soon as pending clears.
  assert.equal(
    await run({
      initialLive: false,
      initialPending: true,
      finish(state) {
        state.pendingQueueSwitchIndex = null;
        state.live = false;
        state.transitioning = false;
      },
    }),
    false,
  );
});
