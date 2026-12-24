import assert from "node:assert/strict";
import test from "node:test";
import {
  alignObjectFrames,
  clampFrame,
  computeResizeFrame,
  computeSnapGuides,
  distributeObjectFrames,
  nudgeFrame,
  selectionBounds,
  smartNextTextBoxFrame,
} from "../src/shared/slide-editor-geometry.mjs";

const approx = (actual, expected, eps = 0.001) => {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `expected ${actual} to be within ${eps} of ${expected}`,
  );
};

test("clampFrame keeps frames inside normalized [0..1] slide bounds", () => {
  assert.deepEqual(clampFrame({ x: -0.2, y: 0.9, width: 0.4, height: 0.3 }), {
    x: 0,
    y: 0.7,
    width: 0.4,
    height: 0.3,
  });
  const tiny = clampFrame({ x: 0.5, y: 0.5, width: 0.001, height: 0.001 }, 0.04);
  approx(tiny.width, 0.04);
  approx(tiny.height, 0.04);
});

test("selectionBounds computes union rectangle across multiple frames", () => {
  const bounds = selectionBounds([
    { frame: { x: 0.1, y: 0.2, width: 0.2, height: 0.2 } },
    { x: 0.5, y: 0.1, width: 0.3, height: 0.5 },
  ]);
  approx(bounds.x, 0.1);
  approx(bounds.y, 0.1);
  approx(bounds.width, 0.7);
  approx(bounds.height, 0.5);
});

test("computeSnapGuides snaps to slide center, safe margins, and other objects", () => {
  // Snap moving frame center to slide center (0.5, 0.5)
  const centered = computeSnapGuides({
    movingFrame: { x: 0.299, y: 0.402, width: 0.4, height: 0.2 },
    otherFrames: [],
    canvasWidth: 1920,
    canvasHeight: 1080,
    thresholdPx: 8,
  });
  approx(centered.frame.x, 0.3);
  approx(centered.frame.y, 0.4);
  assert.ok(centered.guides.some((g) => g.axis === "x" && g.kind === "center" && g.position === 0.5));
  assert.ok(centered.guides.some((g) => g.axis === "y" && g.kind === "center" && g.position === 0.5));

  // Snap left edge to safe margin (0.05)
  const margin = computeSnapGuides({
    movingFrame: { x: 0.052, y: 0.2, width: 0.3, height: 0.2 },
    otherFrames: [],
    safeMargins: { top: 0.05, right: 0.05, bottom: 0.05, left: 0.05 },
    canvasWidth: 1920,
    canvasHeight: 1080,
    thresholdPx: 8,
  });
  approx(margin.frame.x, 0.05);
  assert.ok(margin.guides.some((g) => g.axis === "x" && g.kind === "margin"));

  // Snap to another object's right edge
  const objSnap = computeSnapGuides({
    movingFrame: { x: 0.401, y: 0.2, width: 0.2, height: 0.2 },
    otherFrames: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.2 }],
    canvasWidth: 1920,
    canvasHeight: 1080,
    thresholdPx: 8,
  });
  approx(objSnap.frame.x, 0.4);
  assert.ok(objSnap.guides.some((g) => g.axis === "x" && g.kind === "object"));
});

test("computeResizeFrame supports all 8 handles, aspect lock, and min size", () => {
  const start = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };
  for (const [handle, dx, dy, check] of [
    ["se", 0.1, 0.1, (f) => { approx(f.width, 0.5); approx(f.height, 0.5); }],
    ["nw", -0.1, -0.1, (f) => { approx(f.x, 0.1); approx(f.y, 0.1); approx(f.width, 0.5); approx(f.height, 0.5); }],
    ["ne", 0.1, -0.1, (f) => { approx(f.x, 0.2); approx(f.y, 0.1); approx(f.width, 0.5); approx(f.height, 0.5); }],
    ["sw", -0.1, 0.1, (f) => { approx(f.x, 0.1); approx(f.y, 0.2); approx(f.width, 0.5); approx(f.height, 0.5); }],
    ["n", 0, -0.1, (f) => { approx(f.y, 0.1); approx(f.height, 0.5); approx(f.width, 0.4); }],
    ["s", 0, 0.1, (f) => { approx(f.y, 0.2); approx(f.height, 0.5); approx(f.width, 0.4); }],
    ["e", 0.1, 0, (f) => { approx(f.x, 0.2); approx(f.width, 0.5); approx(f.height, 0.4); }],
    ["w", -0.1, 0, (f) => { approx(f.x, 0.1); approx(f.width, 0.5); approx(f.height, 0.4); }],
  ]) {
    check(computeResizeFrame({ startFrame: start, handle, dx, dy }));
  }

  // Aspect lock preserves 2:1 ratio on corner drag
  const locked = computeResizeFrame({
    startFrame: { x: 0.2, y: 0.2, width: 0.4, height: 0.2 },
    handle: "se",
    dx: 0.2,
    dy: 0.02,
    preserveAspect: true,
  });
  approx(locked.width / locked.height, 2, 0.01);

  // Never shrinks below minSize
  const min = computeResizeFrame({ startFrame: start, handle: "se", dx: -0.9, dy: -0.9, minSize: 0.05 });
  approx(min.width, 0.05);
  approx(min.height, 0.05);
});

test("alignObjectFrames aligns single object to slide and multi-objects to selection", () => {
  const [centered] = alignObjectFrames([{ x: 0.05, y: 0.1, width: 0.3, height: 0.2 }], "center-both");
  approx(centered.x, 0.35);
  approx(centered.y, 0.4);

  const [left] = alignObjectFrames([{ x: 0.4, y: 0.1, width: 0.2, height: 0.2 }], "left");
  approx(left.x, 0);

  const multi = alignObjectFrames([
    { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
    { x: 0.5, y: 0.4, width: 0.2, height: 0.1 },
  ], "left");
  approx(multi[0].x, 0.1);
  approx(multi[1].x, 0.1);

  const multiCenter = alignObjectFrames([
    { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
    { x: 0.5, y: 0.4, width: 0.4, height: 0.1 },
  ], "center-h");
  approx(multiCenter[0].x + multiCenter[0].width / 2, 0.5);
  approx(multiCenter[1].x + multiCenter[1].width / 2, 0.5);
});

test("distributeObjectFrames spaces 3+ frames evenly", () => {
  const dist = distributeObjectFrames([
    { x: 0.0, y: 0.2, width: 0.1, height: 0.1 },
    { x: 0.2, y: 0.2, width: 0.1, height: 0.1 },
    { x: 0.8, y: 0.2, width: 0.1, height: 0.1 },
  ], "x");
  approx(dist[0].x, 0.0);
  approx(dist[1].x, 0.4);
  approx(dist[2].x, 0.8);
});

test("nudgeFrame clamps movement inside canvas bounds", () => {
  const nudged = nudgeFrame({ x: 0.9, y: 0.0, width: 0.1, height: 0.1 }, 0.2, -0.1);
  approx(nudged.x, 0.9);
  approx(nudged.y, 0.0);
});

test("smartNextTextBoxFrame places primary box centered, secondary staggered, and respects clickPoint", () => {
  const first = smartNextTextBoxFrame([]);
  approx(first.x + first.width / 2, 0.5);
  approx(first.y + first.height / 2, 0.5);

  const second = smartNextTextBoxFrame([{ kind: "text", frame: first }]);
  assert.notEqual(second.y, first.y);
  assert.ok(second.x >= 0 && second.x + second.width <= 1);
  assert.ok(second.y >= 0 && second.y + second.height <= 1);

  const atClick = smartNextTextBoxFrame([], { clickPoint: { x: 0.8, y: 0.9 } });
  assert.ok(atClick.x + atClick.width <= 0.98 + 0.001);
  assert.ok(atClick.y + atClick.height <= 0.98 + 0.001);
});
