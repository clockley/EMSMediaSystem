/*
Copyright (C) 2026 Christian Lockley

Pure geometry, snapping, alignment, and distribution helpers for the
slide deck editor. Coordinates are normalized to [0..1] of the slide canvas.
*/

const DEFAULT_SAFE_MARGINS = Object.freeze({ top: 0.05, right: 0.05, bottom: 0.05, left: 0.05 });
const FULL_SLIDE = Object.freeze({ x: 0, y: 0, width: 1, height: 1 });

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function clampFrame(frame, minSize = 0.03) {
  const f = frame && typeof frame === "object" ? frame : {};
  const min = Math.max(0.005, Math.min(1, num(minSize, 0.03)));
  let width = Math.max(min, Math.min(1, num(f.width, 0.5)));
  let height = Math.max(min, Math.min(1, num(f.height, 0.2)));
  let x = Math.max(0, Math.min(1 - width, num(f.x, 0)));
  let y = Math.max(0, Math.min(1 - height, num(f.y, 0)));
  if (x + width > 1) width = Math.max(min, 1 - x);
  if (y + height > 1) height = Math.max(min, 1 - y);
  return { x, y, width, height };
}

export function selectionBounds(objects) {
  const frames = (Array.isArray(objects) ? objects : [])
    .map((item) => (item?.frame && typeof item.frame === "object" ? item.frame : item))
    .filter((f) => f && typeof f === "object" && Number.isFinite(Number(f.x)) && Number.isFinite(Number(f.y)));
  if (!frames.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const raw of frames) {
    const x = num(raw.x, 0);
    const y = num(raw.y, 0);
    const w = Math.max(0, num(raw.width, 0));
    const h = Math.max(0, num(raw.height, 0));
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);
  }
  return { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
}

function collectSnapTargets(otherFrames, safeMargins) {
  const xs = [
    { pos: 0, kind: "margin" },
    { pos: 1, kind: "margin" },
    { pos: 0.5, kind: "center" },
  ];
  const ys = [
    { pos: 0, kind: "margin" },
    { pos: 1, kind: "margin" },
    { pos: 0.5, kind: "center" },
  ];
  if (safeMargins && typeof safeMargins === "object") {
    if (Number.isFinite(Number(safeMargins.left))) xs.push({ pos: Number(safeMargins.left), kind: "margin" });
    if (Number.isFinite(Number(safeMargins.right))) xs.push({ pos: 1 - Number(safeMargins.right), kind: "margin" });
    if (Number.isFinite(Number(safeMargins.top))) ys.push({ pos: Number(safeMargins.top), kind: "margin" });
    if (Number.isFinite(Number(safeMargins.bottom))) ys.push({ pos: 1 - Number(safeMargins.bottom), kind: "margin" });
  }
  for (const frame of Array.isArray(otherFrames) ? otherFrames : []) {
    if (!frame || typeof frame !== "object") continue;
    const x = num(frame.x, NaN);
    const y = num(frame.y, NaN);
    const w = num(frame.width, NaN);
    const h = num(frame.height, NaN);
    if (![x, y, w, h].every(Number.isFinite)) continue;
    xs.push({ pos: x, kind: "object" }, { pos: x + w / 2, kind: "object" }, { pos: x + w, kind: "object" });
    ys.push({ pos: y, kind: "object" }, { pos: y + h / 2, kind: "object" }, { pos: y + h, kind: "object" });
  }
  return { xs, ys };
}

function bestAxisSnap(anchors, targets, threshold) {
  let best = null;
  for (const anchor of anchors) {
    for (const target of targets) {
      const delta = target.pos - anchor;
      const dist = Math.abs(delta);
      if (dist <= threshold && (!best || dist < best.dist)) {
        best = { delta, dist, position: target.pos, kind: target.kind };
      }
    }
  }
  return best;
}

export function computeSnapGuides({
  movingFrame,
  otherFrames = [],
  canvasWidth = 1920,
  canvasHeight = 1080,
  safeMargins = DEFAULT_SAFE_MARGINS,
  thresholdPx = 6,
} = {}) {
  const frame = clampFrame(movingFrame);
  const w = Math.max(1, num(canvasWidth, 1920));
  const h = Math.max(1, num(canvasHeight, 1080));
  const tolX = Math.max(0.001, num(thresholdPx, 6) / w);
  const tolY = Math.max(0.001, num(thresholdPx, 6) / h);
  const { xs, ys } = collectSnapTargets(otherFrames, safeMargins);

  const snapX = bestAxisSnap([frame.x, frame.x + frame.width / 2, frame.x + frame.width], xs, tolX);
  const snapY = bestAxisSnap([frame.y, frame.y + frame.height / 2, frame.y + frame.height], ys, tolY);

  const guides = [];
  let nextX = frame.x;
  let nextY = frame.y;

  if (snapX) {
    nextX = Math.max(0, Math.min(1 - frame.width, frame.x + snapX.delta));
    guides.push({ axis: "x", position: snapX.position, kind: snapX.kind });
  }
  if (snapY) {
    nextY = Math.max(0, Math.min(1 - frame.height, frame.y + snapY.delta));
    guides.push({ axis: "y", position: snapY.position, kind: snapY.kind });
  }

  return {
    frame: { ...frame, x: nextX, y: nextY },
    guides,
  };
}

export function computeResizeFrame({
  startFrame,
  handle = "se",
  dx = 0,
  dy = 0,
  preserveAspect = false,
  minSize = 0.04,
} = {}) {
  const start = clampFrame(startFrame, minSize);
  const min = Math.max(0.01, Math.min(0.5, num(minSize, 0.04)));
  const h = String(handle || "se").toLowerCase();
  const moveE = h.includes("e");
  const moveW = h.includes("w");
  const moveS = h.includes("s");
  const moveN = h.includes("n");

  let left = start.x;
  let top = start.y;
  let right = start.x + start.width;
  let bottom = start.y + start.height;

  const deltaX = num(dx, 0);
  const deltaY = num(dy, 0);

  if (moveE) right = Math.min(1, Math.max(left + min, right + deltaX));
  if (moveW) left = Math.max(0, Math.min(right - min, left + deltaX));
  if (moveS) bottom = Math.min(1, Math.max(top + min, bottom + deltaY));
  if (moveN) top = Math.max(0, Math.min(bottom - min, top + deltaY));

  let width = right - left;
  let height = bottom - top;

  if (preserveAspect && start.height > 0 && start.width > 0) {
    const aspect = start.width / start.height;
    const isCorner = (moveE || moveW) && (moveN || moveS);
    if (isCorner) {
      const widthRatio = Math.abs(width - start.width) / Math.max(0.0001, start.width);
      const heightRatio = Math.abs(height - start.height) / Math.max(0.0001, start.height);
      if (widthRatio >= heightRatio) {
        height = width / aspect;
      } else {
        width = height * aspect;
      }
    } else if (moveE || moveW) {
      height = width / aspect;
    } else if (moveN || moveS) {
      width = height * aspect;
    }
    if (width < min) {
      width = min;
      height = width / aspect;
    }
    if (height < min) {
      height = min;
      width = height * aspect;
    }
    if (moveW) left = right - width;
    else right = left + width;
    if (moveN) top = bottom - height;
    else bottom = top + height;

    // Clamp back within slide bounds while preserving aspect ratio.
    if (left < 0) {
      left = 0;
      width = Math.min(width, right);
      height = width / aspect;
    }
    if (right > 1) {
      right = 1;
      width = Math.min(width, right - left);
      height = width / aspect;
    }
    if (top < 0) {
      top = 0;
      height = Math.min(height, bottom);
      width = height * aspect;
    }
    if (bottom > 1) {
      bottom = 1;
      height = Math.min(height, bottom - top);
      width = height * aspect;
    }
    if (moveW) left = Math.max(0, right - width);
    if (moveN) top = Math.max(0, bottom - height);
  }

  return clampFrame({ x: left, y: top, width, height }, min);
}

export function alignObjectFrames(frames, alignment, container = FULL_SLIDE) {
  const list = Array.isArray(frames) ? frames.map((f) => clampFrame(f, 0.01)) : [];
  if (!list.length) return [];
  const slide = {
    x: num(container?.x, 0),
    y: num(container?.y, 0),
    width: Math.max(0.01, num(container?.width, 1)),
    height: Math.max(0.01, num(container?.height, 1)),
  };

  if (alignment === "center-both") {
    const ref = list.length === 1 ? list[0] : selectionBounds(list);
    const dx = slide.x + (slide.width - ref.width) / 2 - ref.x;
    const dy = slide.y + (slide.height - ref.height) / 2 - ref.y;
    return list.map((f) => clampFrame({ ...f, x: f.x + dx, y: f.y + dy }, 0.01));
  }

  const ref = list.length === 1 ? slide : selectionBounds(list);
  return list.map((f) => {
    switch (alignment) {
      case "left":
        return clampFrame({ ...f, x: ref.x }, 0.01);
      case "center-h":
        return clampFrame({ ...f, x: ref.x + (ref.width - f.width) / 2 }, 0.01);
      case "right":
        return clampFrame({ ...f, x: ref.x + ref.width - f.width }, 0.01);
      case "top":
        return clampFrame({ ...f, y: ref.y }, 0.01);
      case "center-v":
        return clampFrame({ ...f, y: ref.y + (ref.height - f.height) / 2 }, 0.01);
      case "bottom":
        return clampFrame({ ...f, y: ref.y + ref.height - f.height }, 0.01);
      default:
        return f;
    }
  });
}

export function distributeObjectFrames(frames, axis = "x") {
  const list = Array.isArray(frames) ? frames.map((f) => clampFrame(f, 0.01)) : [];
  if (list.length < 3) return list;
  const isX = axis !== "y";
  const posKey = isX ? "x" : "y";
  const sizeKey = isX ? "width" : "height";

  const indexed = list.map((frame, index) => ({ frame, index }));
  indexed.sort((a, b) => a.frame[posKey] - b.frame[posKey]);
  const first = indexed[0].frame;
  const last = indexed[indexed.length - 1].frame;
  const span = last[posKey] + last[sizeKey] - first[posKey];
  const totalSize = indexed.reduce((sum, entry) => sum + entry.frame[sizeKey], 0);
  const gap = (span - totalSize) / (indexed.length - 1);

  const result = new Array(list.length);
  let cursor = first[posKey];
  for (const entry of indexed) {
    result[entry.index] = clampFrame({ ...entry.frame, [posKey]: cursor }, 0.01);
    cursor += entry.frame[sizeKey] + gap;
  }
  return result;
}

export function nudgeFrame(frame, dx = 0, dy = 0) {
  const f = clampFrame(frame, 0.01);
  return clampFrame({
    ...f,
    x: f.x + num(dx, 0),
    y: f.y + num(dy, 0),
  }, 0.01);
}

export function smartNextTextBoxFrame(existingObjects = [], { clickPoint = null } = {}) {
  if (clickPoint && Number.isFinite(Number(clickPoint.x)) && Number.isFinite(Number(clickPoint.y))) {
    const width = 0.48;
    const height = 0.18;
    return {
      x: Math.max(0.02, Math.min(0.98 - width, Number(clickPoint.x) - width / 2)),
      y: Math.max(0.02, Math.min(0.98 - height, Number(clickPoint.y) - height / 2)),
      width,
      height,
    };
  }
  const textObjects = (Array.isArray(existingObjects) ? existingObjects : []).filter(
    (obj) => obj && obj.kind === "text" && obj.hidden !== true,
  );
  if (textObjects.length === 0) {
    return { x: 0.1, y: 0.25, width: 0.8, height: 0.5 };
  }
  const width = 0.48;
  const height = 0.18;
  const candidates = [
    { x: 0.26, y: 0.72 },
    { x: 0.26, y: 0.08 },
    { x: 0.06, y: 0.41 },
    { x: 0.46, y: 0.41 },
    { x: 0.06, y: 0.08 },
    { x: 0.46, y: 0.72 },
  ];
  const overlapsSignificantly = (x, y) =>
    textObjects.some((obj) => {
      const f = obj?.frame;
      if (!f) return false;
      const dist = Math.hypot(x - num(f.x, 0), y - num(f.y, 0));
      return dist < 0.05;
    });
  for (const pos of candidates) {
    if (!overlapsSignificantly(pos.x, pos.y)) {
      return { x: pos.x, y: pos.y, width, height };
    }
  }
  const step = Math.min(0.28, textObjects.length * 0.045);
  return {
    x: Math.max(0.02, Math.min(0.98 - width, 0.26 + (step - 0.14))),
    y: Math.max(0.02, Math.min(0.98 - height, 0.12 + step)),
    width,
    height,
  };
}
