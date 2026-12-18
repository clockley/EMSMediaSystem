import assert from "node:assert/strict";
import test from "node:test";
import { LinkTiming } from "../public/link-timing.mjs";

test("faster foreground probes require two quick samples and back off on jitter", () => {
  const timing = new LinkTiming();
  const delays = () => [timing.idleMs, timing.requestMs, timing.wakeMs];
  assert.deepEqual(delays(), [2000, 1000, 1500]);
  timing.observe(60);
  assert.deepEqual(delays(), [2000, 1000, 800]);
  timing.observe(120);
  assert.deepEqual(delays(), [1000, 500, 800]);
  timing.observe(250);
  assert.deepEqual(delays(), [1500, 750, 1000]);
  timing.observe(900);
  timing.observe(40);
  assert.deepEqual(delays(), [2000, 1000, 1500]);
  for (let i = 0; i < 6; i++) timing.observe(40);
  assert.deepEqual(delays(), [1000, 500, 800]);
  timing.reset();
  assert.deepEqual(delays(), [2000, 1000, 1500]);
});
