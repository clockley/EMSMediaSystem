import assert from "node:assert/strict";
import test from "node:test";
import { PptxPlayback } from "../src/shared/pptx-playback.mjs";

function deferred() { return Promise.withResolvers(); }

async function withPlayback(run) {
  const previous = globalThis.document;
  const calls = [];
  const open = deferred();
  const frame = { style: {}, set title(value) {},
    remove() { calls.push("removed"); },
    contentWindow: { openPptxPlayback() { calls.push("open"); return open.promise; } },
  };
  globalThis.document = { createElement: () => frame };
  const viewer = { getSlideCount: () => 3, getCurrentSlide: () => 0,
    goToSlide(index) { calls.push(index); }, destroy() { calls.push("destroyed"); } };
  const playback = new PptxPlayback({ replaceChildren() { queueMicrotask(() => frame.onload?.()); } });
  try { await run({ playback, calls, frame, open, viewer }); }
  finally {
    playback.destroy();
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
  }
}

test("playback reads and frame startup overlap, and failed reads release the frame", () => withPlayback(async h => {
  const read = deferred();
  const opening = h.playback.open(read.promise);
  assert.equal(h.frame.style.visibility, "hidden");
  read.reject(new Error("read failed"));
  await assert.rejects(opening, /read failed/);
  assert.ok(h.calls.includes("removed"));
  assert.equal(h.frame.onload, null);
  assert.equal(h.playback.viewer, null);
}));

test("aborting a playback releases a viewer that finishes parsing late", () => withPlayback(async h => {
  const opening = h.playback.open(new Uint8Array([1]));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.calls.includes("open"));
  h.playback.destroy();
  await assert.rejects(opening, { name: "AbortError" });
  h.open.resolve(h.viewer);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.calls.includes("destroyed"));
  assert.equal(h.playback.viewer, null);
}));

test("an already cancelled playback observes an in-flight failed read", () => withPlayback(async h => {
  h.playback.destroy();
  await assert.rejects(h.playback.open(Promise.reject(new Error("late read failed"))), { name: "AbortError" });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!h.calls.includes("open"));
}));

test("an active parse failure releases its frame without caller cleanup", () => withPlayback(async h => {
  const opening = h.playback.open(new Uint8Array([1]));
  h.open.reject(new Error("parse failed"));
  await assert.rejects(opening, /parse failed/);
  assert.ok(h.calls.includes("removed"));
  assert.equal(h.frame.onload, null);
}));