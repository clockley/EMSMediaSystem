import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "./helpers/owner-vm.mjs";

import {
  AUDIENCE_TRANSITION_EFFECT_INDEX,
  createAudienceTransitions,
} from "../src/media-window/audience-transitions.mjs";
import {
  normalizeSlideTransition,
  OPTIONS_SLIDE_TRANSITION,
  SLIDE_TRANSITION_EFFECT_LABELS,
  SLIDE_TRANSITION_FADE,
  SLIDE_TRANSITION_INHERIT,
  SLIDE_TRANSITION_NONE,
} from "../src/shared/app-media-utils.mjs";
import { createSerializedAsyncQueue } from "../src/shared/async-operation-ownership.mjs";
import { PlaybackTransitionCoordinator } from "../src/shared/playback-transition-coordinator.mjs";
import { appCssUrl } from "../src/shared/app-local-url.mjs";
import {
  configureOutputHold,
  resetAudienceOutputHold,
  setAudienceHoldMode,
  toggleLogoHold,
  applyOutputHoldPreferences,
} from "../src/shared/app-output-hold.mjs";

const [mediaSource, mainSource, logoHoldSource] = await Promise.all([
  readFile(new URL("../src/media-window/media.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/main-process/main.mjs", import.meta.url), "utf8"),
  readFile(new URL("../src/control-window/app-logo-hold.mjs", import.meta.url), "utf8"),
]);

function extractFunction(source, name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"));
  assert.ok(match, `Expected function ${name}`);
  return match[0];
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function createMockWebGLTransitionEnv() {
  let now = 100;
  let nextRafId = 1;
  const rafs = new Map();
  const uploads = [];
  const renders = [];
  const passes = [];
  const captures = [];
  const textures = new Set();
  const framebuffers = new Set();
  const listeners = new Map();
  let paintQueued = false;

  const makePlane = (id) => ({
    id,
    attributes: new Map(),
    setAttribute(k, v) {
      this.attributes.set(k, v);
    },
    removeAttribute(k) {
      this.attributes.delete(k);
    },
  });
  const background = makePlane("audienceBackground");
  const foreground = makePlane("audienceForeground");
  const hold = makePlane("audienceHold");

  let uniformCounter = 1;
  const uniformValues = new Map();
  const uniformNames = new Map();
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    BLEND: 0x0be2,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    TRIANGLES: 0x0004,
    activeUnit: 0,
    boundTextures: new Map(),
    boundFramebuffer: null,
    currentProgram: null,
    createShader: (type) => ({ type, source: "" }),
    shaderSource: (shader, src) => {
      shader.source = src;
    },
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    createProgram: () => ({ shaders: [] }),
    attachShader: (prog, shader) => prog.shaders.push(shader),
    linkProgram(prog) {
      prog.isBlend = prog.shaders.some((s) => s.source.includes("incomingWeight"));
    },
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    getAttribLocation: () => 0,
    getUniformLocation: (_prog, name) => {
      const loc = uniformCounter++;
      uniformNames.set(loc, name);
      return loc;
    },
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    disable() {},
    createTexture() {
      const texture = { id: Symbol("tex") };
      textures.add(texture);
      return texture;
    },
    deleteTexture(texture) { textures.delete(texture); },
    activeTexture(unit) {
      this.activeUnit = unit - this.TEXTURE0;
    },
    bindTexture(_target, tex) {
      this.boundTextures.set(this.activeUnit, tex);
    },
    texParameteri() {},
    texImage2D() {},
    texSubImage2D() {},
    texElementSubImage2D(_target, _level, _x, _y, layer) {
      uploads.push(layer.id);
    },
    createFramebuffer() {
      const framebuffer = { targetTex: null };
      framebuffers.add(framebuffer);
      return framebuffer;
    },
    deleteFramebuffer(framebuffer) { framebuffers.delete(framebuffer); },
    bindFramebuffer(_target, fb) {
      this.boundFramebuffer = fb;
    },
    framebufferTexture2D(_target, _attachment, _texTarget, tex) {
      if (this.boundFramebuffer) this.boundFramebuffer.targetTex = tex;
    },
    checkFramebufferStatus: () => 0x8cd5,
    viewport() {},
    useProgram(prog) {
      this.currentProgram = prog;
    },
    uniform1f(loc, val) {
      uniformValues.set(uniformNames.get(loc), val);
    },
    uniform1i(loc, val) { uniformValues.set(uniformNames.get(loc), val); },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    drawArrays() {
      passes.push({ offscreen: Boolean(this.boundFramebuffer), blend: this.currentProgram.isBlend });
      if (this.currentProgram?.isBlend) {
        renders.push({
          incomingWeight: uniformValues.get("incomingWeight"),
          outgoingWeight: uniformValues.get("outgoingWeight"),
          bgProgress: uniformValues.get("bgProgress"),
          effect: uniformValues.get("effect"),
          lockBackground: uniformValues.get("lockBackground"),
        });
      } else if (this.boundFramebuffer) {
        captures.push({
          premultiplySource: uniformValues.get("premultiplySource"),
        });
      }
    },
    readPixels() {},
    getError: () => 0,
    isContextLost: () => false,
  };

  const canvas = {
    id: "",
    width: 0,
    height: 0,
    clientWidth: 1920,
    clientHeight: 1080,
    onpaint: null,
    children: [],
    setAttribute() {},
    moveBefore(layer) {
      this.children.push(layer);
    },
    requestPaint() {
      paintQueued = true;
    },
    updateElementGeometry() {},
    getContext: (kind) => (kind === "webgl2" ? gl : null),
    addEventListener(type, cb) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
  };
  background.before = () => {};

  const savedGlobals = {
    document: globalThis.document,
    devicePixelRatio: globalThis.devicePixelRatio,
    DOMMatrix: globalThis.DOMMatrix,
    performance: globalThis.performance,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  function installGlobals() {
    globalThis.document = {
      getElementById: (id) =>
        id === "audienceBackground"
          ? background
          : id === "audienceForeground"
            ? foreground
            : id === "audienceHold"
              ? hold
              : null,
      createElement: (tag) => {
        assert.equal(tag, "canvas");
        return canvas;
      },
    };
    globalThis.devicePixelRatio = 1;
    globalThis.DOMMatrix = class {};
    globalThis.performance = { now: () => now };
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafs.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      rafs.delete(id);
    };
  }

  function restoreGlobals() {
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }

  function flushPaint(changedElements = null) {
    paintQueued = false;
    canvas.onpaint?.(changedElements ? { changedElements } : {});
  }

  function stepFrame(deltaMs, timestampLag = 0) {
    now += deltaMs;
    const pending = [...rafs.entries()];
    rafs.clear();
    for (const [, cb] of pending) cb(now - timestampLag);
  }

  return {
    background,
    foreground,
    hold,
    canvas,
    uploads,
    uniformValues,
    renders,
    passes,
    captures,
    textures,
    framebuffers,
    rafs,
    isPaintQueued: () => paintQueued,
    setNow: (v) => {
      now = v;
    },
    installGlobals,
    restoreGlobals,
    flushPaint,
    stepFrame,
  };
}

test("every UI transition effect maps to a WebGL shader effect and runs a timed blend", async () => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  try {
    const p = createAudienceTransitions((err) => {
      throw err;
    });
    env.flushPaint();
    const transitions = await p;

    for (const effect of Object.keys(SLIDE_TRANSITION_EFFECT_LABELS)) {
      if (effect === SLIDE_TRANSITION_INHERIT || effect === SLIDE_TRANSITION_NONE) continue;
      assert.ok(
        Object.hasOwn(AUDIENCE_TRANSITION_EFFECT_INDEX, effect),
        `Effect "${effect}" must be supported by WebGL transitions`,
      );
      env.renders.length = 0;
      const reveal = transitions.begin({ effect, durationMs: 400 }, false);
      assert.equal(typeof reveal, "function");
      reveal();
      env.flushPaint([env.foreground]);
      env.passes.length = 0;
      env.flushPaint([]);
      assert.deepEqual(env.passes, [], `${effect} waits for the animation frame when its inputs are unchanged`);
      env.stepFrame(200);
      assert.deepEqual(env.passes, [{offscreen: false, blend: true}], `${effect} presents in one pass`);
      const mid = env.renders.at(-1);
      assert.equal(mid.effect, AUDIENCE_TRANSITION_EFFECT_INDEX[effect]);
      assert.ok(mid.incomingWeight > 0 && mid.incomingWeight < 1, `${effect} should blend mid-transition`);
      env.stepFrame(250);
      assert.deepEqual(env.passes.at(-1), { offscreen: false, blend: false }, "finish on the live planes");
    }
  } finally {
    env.restoreGlobals();
  }
});

test("live animation frames draw once and superseded takes retain the last visible blend", async () => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  try {
    const init = createAudienceTransitions(assert.fail);
    env.flushPaint();
    const transitions = await init;
    env.passes.length = 0;
    env.flushPaint([env.foreground]);
    assert.deepEqual(env.passes, [{ offscreen: false, blend: false }]);

    transitions.begin({ effect: "fade", durationMs: 400 })();
    env.flushPaint([env.foreground]);
    env.passes.length = 0;
    env.stepFrame(200);
    assert.deepEqual(env.passes, [{ offscreen: false, blend: true }]);
    env.passes.length = 0;
    transitions.begin({ effect: "zoom", durationMs: 400 });
    assert.deepEqual(env.passes, [{ offscreen: true, blend: true }]);
    env.passes.length = 0;
    transitions.begin({ effect: "fade", durationMs: 400 }, true)();
    assert.deepEqual(env.passes, [], "reuse the frozen frame until reveal");
    env.flushPaint([env.foreground]);
    assert.equal(env.renders.at(-1).lockBackground, 0);
  } finally {
    env.restoreGlobals();
  }
});

test("shared-background takes capture only the foreground and upload pending changes once", async t => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const init = createAudienceTransitions(assert.fail);
  env.flushPaint();
  const transitions = await init;
  env.passes.length = 0;
  env.uploads.length = 0;

  const reveal = transitions.begin({ effect: "luminance-dissolve", durationMs: 400 }, true);
  assert.deepEqual(env.passes, [{ offscreen: true, blend: false }]);
  env.flushPaint([env.foreground]);
  env.flushPaint([env.foreground]);
  assert.deepEqual(env.uploads, []);
  reveal();
  env.flushPaint([]);
  assert.deepEqual(env.uploads, ["audienceForeground"]);

  env.flushPaint([env.background]);
  assert.deepEqual(env.uploads, ["audienceForeground", "audienceBackground"]);
  env.stepFrame(400);
  env.passes.length = 0;
  transitions.begin({ effect: "fade", durationMs: 400 }, {lockBackground: true});
  assert.equal(env.passes.length, 2, "changing backgrounds still need both outgoing planes");
});

test("a delayed animation frame cannot rewind a blend after a paint", async t => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const init = createAudienceTransitions(assert.fail);
  env.flushPaint();
  const transitions = await init;
  transitions.begin({ effect: "luminance-dissolve", durationMs: 400 })();
  assert.equal(transitions.hasUnpaintedBackground, true);
  env.flushPaint([env.foreground]);
  assert.equal(transitions.hasUnpaintedBackground, false);
  env.setNow(200);
  env.flushPaint([env.background]);
  const painted = env.renders.at(-1).incomingWeight;
  env.stepFrame(5, 20);
  assert.ok(env.renders.at(-1).incomingWeight >= painted);
});

async function createPptxRasterTestEnv(t, { pptxAtStartup = false } = {}) {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const pptx = {style: {display: "none"}, firstElementChild: {}};
  const getPlane = document.getElementById;
  document.getElementById = id => id === "pptxCanvas" ? pptx : getPlane(id);
  env.canvas.captureElementImage = () => {};
  env.foreground.before = () => {};
  const sources = [];
  let staged;
  const originalImage = globalThis.Image;
  t.after(() => {
    if (originalImage === undefined) delete globalThis.Image;
    else globalThis.Image = originalImage;
  });
  globalThis.Image = class {
    style = {};
    setAttribute() {}
    removeAttribute() {}
    remove() { staged = undefined; }
  };
  const makeSource = () => ({
    before() {},
    append(image) { staged = image; },
    style: {}, setAttribute() {}, moveBefore() {}, requestPaint() {},
    transferControlToOffscreen: () => ({}),
    captureElementImage: () => ({}),
    remove() { this.removed = true; },
  });
  const workers = [];
  const originalWorker = globalThis.Worker;
  t.after(() => {
    if (originalWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = originalWorker;
  });
  globalThis.Worker = class {
    snapshots = 0;
    constructor() { workers.push(this); }
    postMessage(msg) {
      if (msg?.snapshot) {
        this.snapshots++;
        this.lastId = msg.id;
      }
    }
    terminate() { this.terminated = true; }
  };
  const init = createAudienceTransitions(assert.fail);
  if (!pptxAtStartup) env.flushPaint();
  pptx.style.display = "flex";
  document.createElement = () => {
    const source = makeSource();
    sources.push(source);
    return source;
  };
  env.flushPaint();
  return {env, init, transitions: pptxAtStartup ? undefined : await init, pptx, sources, workers, getStaged: () => staged};
}

test("handoff retries release stale paint timers and pending raster bitmaps", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {env, transitions, sources, workers} = await createPptxRasterTestEnv(t);
  env.canvas.style = {};
  env.canvas.after = () => {};
  env.canvas.moveBefore = layer => { layer.parentNode = env.canvas; };
  const makeSource = document.createElement;
  let bridge;
  let scene;
  document.createElement = tag => {
    const node = makeSource();
    node.moveBefore = layer => { layer.parentNode = node; };
    node.after = next => { bridge = next; };
    node.getContext = () => ({drawElementImage() {}});
    if (tag === "div") scene = node;
    return node;
  };
  // Discard a handoff after drawing but before the deferred completion runs.
  transitions.showDirectPptx();
  const obsolete = transitions.leaveDirectPptx();
  bridge.onpaint();
  env.flushPaint();
  sources.at(-1).onpaint({});
  workers.at(-1).onmessage({data: {bitmap: {close() {}}}});
  env.flushPaint();
  transitions.discardDirectPptx();
  await obsolete;
  transitions.showDirectPptx();
  const handoff = transitions.leaveDirectPptx();
  assert.equal(transitions.leaveDirectPptx(), handoff);
  bridge.onpaint();
  env.flushPaint();
  const raster = sources.at(-1);
  raster.onpaint({});
  let closed = 0;
  workers.at(-1).onmessage({data: {bitmap: {close() { closed++; }}}});
  t.mock.timers.tick(0);
  assert.equal(bridge.removed, undefined, "the obsolete completion cannot remove the current bridge");
  const rejected = assert.rejects(handoff, /outgoing frame timed out/);
  t.mock.timers.tick(30000);
  await rejected;
  assert.ok(bridge.removed && raster.removed && workers.at(-1).terminated);
  assert.equal(closed, 1);
  for (const plane of [env.foreground, env.background, env.hold]) assert.equal(plane.parentNode, scene);
  transitions.discardDirectPptx();
  assert.ok(scene.removed);
});

test("a late first worker reply cannot prevent startup fallback or overwrite its frame", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {env, init, sources, workers} = await createPptxRasterTestEnv(t, {pptxAtStartup: true});
  sources[0].onpaint({});
  t.mock.timers.tick(1500);
  assert.ok(workers[0].terminated);
  let closed = 0;
  workers[0].onmessage({data: {bitmap: {close() { closed++; }}}});
  env.flushPaint();
  await init;
  assert.equal(closed, 1);
  assert.ok(env.uploads.includes("audienceForeground"));
});

test("collapsing the viewport releases the queued bitmap and resumes at the restored size", async t => {
  const {env, transitions, pptx, sources, workers} = await createPptxRasterTestEnv(t);
  sources[0].onpaint({});
  let closed = 0;
  workers[0].onmessage({data: {bitmap: {close() { closed++; }}}});
  env.canvas.clientWidth = 0;
  env.flushPaint();
  assert.equal(closed, 1);
  assert.ok(workers[0].terminated && sources[0].removed);
  env.canvas.clientWidth = 1920;
  env.flushPaint([]);
  assert.equal(workers.length, 2);
  transitions.releasePptxHost(pptx.firstElementChild);
});

test("live frames are submitted and displayed while the warmup worker is busy", async t => {
  const {env, transitions, pptx, sources, workers, getStaged} = await createPptxRasterTestEnv(t);
  transitions.preparePptxPictures(pptx.firstElementChild, ["blob:next", "blob:later"]);
  const [live, warm] = sources;
  const [liveWorker, warmWorker] = workers;
  getStaged().onload();
  env.stepFrame(50);
  warm.onpaint();
  assert.equal(warmWorker.snapshots, 1);
  assert.equal(getStaged(), undefined);
  transitions.preparePptxPictures(pptx.firstElementChild, ["blob:new-neighbor"]);
  assert.equal(getStaged(), undefined, "only one warmup runs at a time");
  let uploads = 0, closed = 0;
  env.canvas.getContext("webgl2").texSubImage2D = () => uploads++;
  const reply = () => liveWorker.onmessage({data: {bitmap: {close() { closed++; }}}});
  live.onpaint({});
  live.onpaint({changedElements: [env.foreground]});
  assert.equal(liveWorker.snapshots, 1);
  reply();
  env.flushPaint([]);
  live.onpaint({changedElements: []});
  assert.equal(liveWorker.snapshots, 2);
  reply();
  assert.equal(uploads, 2);
  warmWorker.onmessage({data: {warmed: true}});
  assert.equal(getStaged().src, "blob:new-neighbor");
  assert.equal(uploads, 2);
  transitions.releasePptxHost(pptx.firstElementChild);
  reply();
  assert.equal(closed, 3);
  assert.equal(uploads, 2);
  assert.ok(workers.every(worker => worker.terminated));
  assert.ok(sources.every(source => source.removed && source.onpaint === null));
});

test("rapid background cuts reuse persistent raster workers and discard pre-cut bitmaps", async t => {
  const {env, transitions, pptx, sources, workers} = await createPptxRasterTestEnv(t);
  transitions.preparePptxPictures(pptx.firstElementChild, ["blob:next"]);
  assert.equal(workers.length, 2);
  const [liveSource] = sources;
  const [liveWorker] = workers;
  let closed = 0;
  for (let i = 0; i < 20; i++) {
    liveSource.onpaint({});
    const staleId = liveWorker.lastId;
    transitions.cut();
    assert.equal(workers.length, 2, "cuts must reuse persistent same-resolution workers");
    assert.ok(workers.every(worker => !worker.terminated));
    assert.ok(sources.every(source => !source.removed));
    liveWorker.onmessage({data: {id: staleId, bitmap: {close() { closed++; }}}});
    assert.equal(transitions.hasUnpaintedBackground, true, "stale pre-cut bitmap must not satisfy new take");
    liveSource.onpaint({});
    liveWorker.onmessage({data: {id: liveWorker.lastId, bitmap: {close() { closed++; }}}});
    env.flushPaint([]);
    assert.equal(transitions.hasUnpaintedBackground, false);
  }
  transitions.releasePptxHost(pptx.firstElementChild);
  assert.equal(closed, 40);
  assert.equal(workers.length, 2);
  assert.ok(workers.every(worker => worker.terminated));
  assert.ok(sources.every(source => source.removed && source.onpaint === null));
});

test("PowerPoint takes commit the incoming planes only after their worker bitmap is ready", async t => {
  const {env, transitions, pptx, sources, workers} = await createPptxRasterTestEnv(t);
  let closed = 0;
  const deliver = () => workers.at(-1).onmessage({data: {bitmap: {close() { closed++; }}}});
  for (const reveal of [() => transitions.cut(), () => transitions.begin({effect: "fade", durationMs: 300})()]) {
    reveal();
    const uploads = env.uploads.length;
    const draws = env.passes.length;
    env.flushPaint();
    sources.at(-1).onpaint({});
    deliver();
    assert.equal(env.passes.length, draws);
    assert.equal(env.uploads.length, uploads);
    env.flushPaint([]);
    assert.ok(env.passes.length > draws);
    assert.ok(!env.uploads.slice(uploads).includes("audienceForeground"));
  }
  transitions.cut();
  env.flushPaint();
  sources.at(-1).onpaint({});
  deliver();
  transitions.releasePptxHost(pptx.firstElementChild);
  assert.equal(closed, 3, "teardown closes even a bitmap queued for program paint");
  assert.ok(workers.every(worker => worker.terminated));
});

test("a rejected first bitmap closes once and retries the reveal on the main canvas", async t => {
  const {env, transitions, sources, workers} = await createPptxRasterTestEnv(t);
  transitions.cut();
  env.flushPaint();
  sources.at(-1).onpaint({});
  let closed = 0;
  workers.at(-1).onmessage({data: {bitmap: {close() { closed++; }}}});
  env.canvas.getContext("webgl2").texSubImage2D = () => { throw new Error("upload failed"); };
  const uploads = env.uploads.length;
  env.flushPaint([]);
  assert.equal(closed, 1);
  assert.ok(workers.at(-1).terminated);
  assert.ok(env.isPaintQueued());
  env.flushPaint([]);
  assert.ok(env.uploads.slice(uploads).includes("audienceForeground"));
  assert.equal(transitions.hasUnpaintedBackground, false);
});

test("a late warmup reply cannot request another picture for a replaced deck", async t => {
  const {env, transitions, pptx, sources, workers, getStaged} = await createPptxRasterTestEnv(t);
  const old = pptx.firstElementChild;
  transitions.preparePptxPictures(old, ["blob:old-1", "blob:old-2"]);
  getStaged().onload();
  env.stepFrame(50);
  sources[1].onpaint();
  pptx.firstElementChild = {};
  transitions.preparePptxPictures(pptx.firstElementChild, ["blob:new"]);
  workers[1].onmessage({data: {warmed: true}});
  assert.ok(workers[0].terminated && workers[1].terminated);
  env.flushPaint();
  transitions.releasePptxHost(old);
  assert.equal(getStaged().src, "blob:new");
  assert.equal(workers[2].terminated, undefined);
  transitions.releasePptxHost(pptx.firstElementChild);
  assert.ok(workers.every(worker => worker.terminated));
  assert.equal(getStaged(), undefined);
});

test("clearing neighbor pictures during deferDecode keeps the persistent warmup worker and host cache", async t => {
  const originalCreateObjectURL = URL.createObjectURL;
  let blobUrlCalls = 0;
  URL.createObjectURL = (...args) => {
    blobUrlCalls++;
    return originalCreateObjectURL.apply(URL, args);
  };
  t.after(() => {
    URL.createObjectURL = originalCreateObjectURL;
  });
  const {env, transitions, pptx, sources, workers, getStaged} = await createPptxRasterTestEnv(t);
  assert.equal(blobUrlCalls, 0, "plane/warmup workers must use static module URLs instead of BlobRegistry createObjectURL");
  const host = pptx.firstElementChild;
  transitions.preparePptxPictures(host, ["blob:old", "blob:pending"]);
  getStaged().onload();
  env.stepFrame(50);
  sources[1].onpaint();
  assert.equal(workers[1].snapshots, 1);
  // While blob:old is warming in the worker, deferDecode temporarily clears urls:
  transitions.preparePptxPictures(host, []);
  assert.equal(workers[1].terminated, undefined, "deferDecode must not terminate the warmup worker");
  assert.equal(sources[1].removed, undefined, "deferDecode must not remove the warmup canvas");
  assert.equal(getStaged(), undefined, "pending unstaged image load is cancelled during deferDecode");
  workers[1].onmessage({data: {warmed: true}});
  assert.equal(getStaged(), undefined, "no next image is staged while urls is empty");

  // Re-requesting an already-warmed URL on the same host skips re-fetching/re-warming it,
  // while a new URL reuses the same persistent warmup worker:
  transitions.preparePptxPictures(host, ["blob:old", "blob:new"]);
  assert.equal(workers.length, 2, "must reuse existing warmup worker instead of spawning a new one");
  assert.equal(getStaged().src, "blob:new", "already-warmed blob:old must not be re-rasterized");
  // Clearing urls while an image load is staged cancels that pending image without killing the worker:
  const cancelledImage = getStaged();
  const staleOnload = cancelledImage.onload;
  transitions.preparePptxPictures(host, []);
  assert.equal(getStaged(), undefined);
  assert.equal(workers[1].terminated, undefined);
  transitions.preparePptxPictures(host, ["blob:old", "blob:latest"]);
  assert.equal(getStaged().src, "blob:latest");
  // Even if a stale onload callback from the cancelled image were invoked late,
  // it must not prematurely mark the newly staged image ready for capture:
  staleOnload?.();
  env.stepFrame(50);
  sources[1].onpaint();
  assert.equal(workers[1].snapshots, 1, "stale onload from cancelled image must not trigger warmup capture");
  assert.equal(workers.length, 2);
  transitions.releasePptxHost(host);
  assert.ok(workers[1].terminated && sources[1].removed);
});

test("a live raster failure falls back for this deck and retries for a replacement deck", async t => {
  const {env, transitions, pptx, sources, workers} = await createPptxRasterTestEnv(t);
  const old = pptx.firstElementChild;
  sources[0].onpaint({});
  workers[0].onmessage({data: {error: "failed live draw"}});
  assert.ok(workers[0].terminated);
  env.flushPaint();
  assert.equal(workers.length, 1);
  transitions.releasePptxHost(old);
  pptx.firstElementChild = {};
  env.flushPaint([env.foreground]);
  assert.equal(workers.length, 2);
  sources[1].onpaint({});
  assert.equal(workers[1].snapshots, 1);
  transitions.releasePptxHost(pptx.firstElementChild);
});

test("a failed warmup leaves the same live worker rendering", async t => {
  const {env, transitions, pptx, sources, workers, getStaged} = await createPptxRasterTestEnv(t);
  transitions.preparePptxPictures(pptx.firstElementChild, ["blob:failed"]);
  getStaged().onload();
  env.stepFrame(50);
  sources[1].onpaint();
  workers[1].onerror({message: "failed warmup", preventDefault() {}});
  assert.ok(workers[1].terminated && sources[1].removed);
  transitions.preparePptxPictures(pptx.firstElementChild, ["blob:failed"]);
  assert.equal(getStaged(), undefined);
  sources[0].onpaint({});
  assert.equal(workers[0].snapshots, 1);
  const draws = env.passes.length;
  workers[0].onmessage({data: {bitmap: {close() {}}}});
  env.flushPaint([]);
  assert.ok(env.passes.length > draws);
  transitions.releasePptxHost(pptx.firstElementChild);
});

test("a take captures the last uploaded hold when visibility changes before paint", async t => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const overlay = { hidden: false };
  env.hold.firstElementChild = overlay;
  env.hold.childElementCount = 1;
  const init = createAudienceTransitions(assert.fail);
  env.flushPaint();
  const transitions = await init;
  for (const hidden of [true, false]) {
    overlay.hidden = hidden;
    const reveal = transitions.begin({ effect: "fade", durationMs: 300 });
    assert.equal(env.uniformValues.get("showHold"), Number(hidden), "outgoing capture uses the previous hold");
    reveal.cancel();
    env.flushPaint([env.hold]);
    assert.equal(env.uniformValues.get("showHold"), Number(!hidden), "live picture uses the newly uploaded hold");
  }
});

test("forced paints reuse an empty hold texture and clear a released hold once", async t => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const overlay = { hidden: true };
  env.hold.firstElementChild = overlay;
  env.hold.childElementCount = 1;
  const init = createAudienceTransitions(assert.fail);
  env.flushPaint();
  const transitions = await init;
  const holdUploads = () => env.uploads.filter(id => id === "audienceHold").length;
  for (let i = 0; i < 3; i++) {
    transitions.cut();
    env.flushPaint();
  }
  assert.equal(holdUploads(), 0);
  overlay.hidden = false;
  env.flushPaint([env.hold]);
  env.flushPaint([env.hold]); // A visible logo can change on every paint.
  assert.equal(holdUploads(), 2);
  overlay.hidden = true;
  env.flushPaint([env.hold]);
  env.flushPaint([env.hold]);
  assert.equal(holdUploads(), 3);

  overlay.hidden = false;
  env.flushPaint([env.hold]);
  overlay.hidden = true;
  env.canvas.clientWidth = 1280;
  env.flushPaint();
  assert.equal(holdUploads(), 4, "the resized texture is already clear");
  assert.equal(env.uniformValues.get("showHold"), 0);
});

test("resizing live output releases superseded GPU textures and framebuffers", async () => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  try {
    const init = createAudienceTransitions(assert.fail);
    env.flushPaint();
    await init;
    const [textureCount, framebufferCount] = [env.textures.size, env.framebuffers.size];
    assert.ok(textureCount && framebufferCount);
    for (const width of [960, 1920, 1280]) {
      const previous = [...env.textures, ...env.framebuffers];
      env.canvas.clientWidth = width;
      env.flushPaint();
      assert.equal(env.textures.size, textureCount);
      assert.equal(env.framebuffers.size, framebufferCount);
      assert.ok(previous.every(resource => !env.textures.has(resource) && !env.framebuffers.has(resource)));
    }
  } finally {
    env.restoreGlobals();
  }
});

test("dirty planes recorded while take is unready still upload after cancel, and unrevealed takes preserve lockBackground", async () => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  try {
    const init = createAudienceTransitions((err) => {
      throw err;
    });
    env.flushPaint();
    const transitions = await init;
    env.uploads.length = 0;

    // Begin an unready take; while unready, Chromium reports a change on #audienceHold.
    const firstReveal = transitions.begin({ effect: "fade", durationMs: 300 }, false);
    env.flushPaint([env.hold]);
    assert.deepEqual(env.uploads, [], "paints are held while take is unready");

    // Cancelling the unready take re-uploads the dirtied hold plane instead of losing changedElements.
    firstReveal.cancel();
    assert.equal(env.isPaintQueued(), true);
    env.flushPaint([]);
    assert.ok(env.uploads.includes("audienceHold"));

    // Starting an unready take and superseding it before it ever paints preserves lockBackground.
    env.renders.length = 0;
    transitions.begin({ effect: "fade", durationMs: 300 }, false);
    const secondReveal = transitions.begin(
      { effect: "fade", durationMs: 300 },
      { lockBackground: true, sharedLiveBackground: true },
    );
    secondReveal();
    env.flushPaint([env.foreground]);
    env.stepFrame(150);
    assert.equal(env.renders.at(-1).lockBackground, 1);
    assert.equal(env.renders.at(-1).bgProgress, 1);
  } finally {
    env.restoreGlobals();
  }
});

test("reapplyOutputHoldIfActive during logo decode does not orphan take, and redundant mode=none does not cut active blends", async () => {
  const logoDecode = deferred();
  const reveals = [];
  const cuts = [];
  let activeUnreadyTake = false;
  const overlay = {
    hidden: true,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {} },
    setAttribute() {},
  };
  const logoImage = {
    hidden: true,
    src: "",
    style: {},
    removeAttribute() {
      this.src = "";
    },
    decode: () => logoDecode.promise,
  };
  const logoVideo = {
    hidden: true,
    style: {},
    pause() {},
    removeAttribute() {},
    load() {},
    getAttribute: () => "",
  };
  const context = vm.createContext({
    OUTPUT_HOLD_NONE: "none",
    OUTPUT_HOLD_BLACK: "black",
    OUTPUT_HOLD_LOGO: "logo",
    DEFAULT_OUTPUT_HOLD_BLACK: "#000000",
    DEFAULT_OUTPUT_HOLD_TRANSITION_MS: 350,
    SLIDE_TRANSITION_FADE,
    SLIDE_TRANSITION_NONE,
    normalizeSlideTransition,
    outputHoldState: {
      mode: "none",
      blackColor: "#000000",
      logoBackground: "#000000",
      logoUrl: "",
      logoFit: "contain",
    },
    outputHoldHideTimer: null,
    outputHoldGeneration: 0,
    outputHoldPendingReveal: null,
    isPptx: false,
    liveStreamMode: false,
    textPresentationState: { lastMessage: null },
    observeProjectedSong() {},
    waitForMediaElementVideoFrame: async () => {},
    window: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
    },
    document: {
      getElementById: (id) =>
        id === "outputHoldOverlay"
          ? overlay
          : id === "outputHoldLogoImage"
            ? logoImage
            : id === "outputHoldLogoVideo"
              ? logoVideo
              : null,
    },
    audienceTransitions: {
      cut() {
        activeUnreadyTake = false;
        cuts.push("cut");
      },
      begin() {
        activeUnreadyTake = true;
        const handle = () => {
          activeUnreadyTake = false;
          reveals.push("reveal");
        };
        handle.cancel = () => {
          activeUnreadyTake = false;
          reveals.push("cancel");
        };
        return handle;
      },
    },
  });
  for (const name of [
    "normalizeOutputHoldColor",
    "outputHoldTransitionMs",
    "outputHoldTransitionSpec",
    "isVideoLogoUrl",
    "hideOutputHoldLogoElements",
    "awaitProjectionImageReady",
    "applyOutputHold",
    "reapplyOutputHoldIfActive",
  ]) {
    vm.runInContext(extractFunction(mediaSource, name), context);
  }

  // Redundant mode="none" while already hidden/none must not cut an in-flight item blend.
  cuts.length = 0;
  context.applyOutputHold({ mode: "none", transitionDurationMs: 350 });
  assert.deepEqual(cuts, []);

  // Activate logo hold; while logoImage.decode() is still pending, reapplyOutputHoldIfActive runs.
  context.applyOutputHold({ mode: "logo", logoUrl: "file:///logo.png" });
  assert.equal(activeUnreadyTake, true);
  context.reapplyOutputHoldIfActive();
  logoDecode.resolve();
  await logoDecode.promise;
  await new Promise((r) => setImmediate(r));

  assert.equal(activeUnreadyTake, false, "logo reveal must fire even after preserveHold");
  assert.deepEqual(reveals, ["reveal"]);

  // Without the compositor the reveal is deferred to the next animation frame.
  context.audienceTransitions = null;
  let revealFrame;
  context.requestAnimationFrame = callback => { revealFrame = callback; };
  const classes = new Set();
  overlay.classList = { add: name => classes.add(name), remove: name => classes.delete(name) };
  context.applyOutputHold({ mode: "black" });
  context.applyOutputHold({ mode: "none" });
  revealFrame();
  assert.equal(classes.has("is-output-hold-visible"), false);
  clearTimeout(context.outputHoldHideTimer);
});

test("queued slipstreams capture outgoing state at turn execution and use the incoming item transition across PPTX boundaries", async () => {
  const imageGate = deferred();
  const pptxGate = deferred();
  const events = [];

  function makeSlipstreamContext(initialPptx) {
    const ctx = vm.createContext({
      SLIPSTREAM_TARGET_TEXT: "text",
      SLIPSTREAM_TARGET_PPTX: "pptx",
      SLIPSTREAM_TARGET_IMAGE: "image",
      SLIPSTREAM_TARGET_VIDEO: "video",
      OUTPUT_HOLD_NONE: "none",
      normalizeSlideTransition,
      slipstreamActivationQueue: createSerializedAsyncQueue(),
      slipstreamActivationGeneration: 0,
      audiencePlaybackId: "init",
      pendingSlipstream: null,
      mediaFile: "",
      isText: !initialPptx,
      isPptx: initialPptx,
      isImg: false,
      streamActsAsLiveEdge: false,
      liveStreamMode: false,
      pptxMediaLoad: null,
      outputHoldState: { mode: "none" },
      window: { _emsCommittedIsPptx: initialPptx },
      document: { body: { classList: { remove: () => events.push("clear-transparent") } } },
      audienceTransitions: {
        cut: () => events.push("cut"),
        hold: () => {
          events.push("hold-begin");
          const h = () => events.push("hold-reveal");
          h.cancel = () => events.push("hold-cancel");
          return h;
        },
        begin: (transition) => {
          events.push(`begin:${transition.effect}`);
          const h = () => events.push(`reveal:${transition.effect}`);
          h.cancel = () => events.push(`cancel:${transition.effect}`);
          return h;
        },
      },
      tracePlayback() {},
      installICPHandlers() {},
      publishStageLocalMedia() {},
      hideStreamStatus() {},
      applyOutputHold() {},
      setLoopEnabled() {},
      teardownTextPresentation() {},
      teardownPptxViewer() {},
      teardownImageElement() {},
      teardownVideoElement() {},
      reapplyOutputHoldIfActive() {},
      textLockOptionsForMessage: () => ({ lockBackground: false, sharedLiveBackground: false }),
      awaitTextBackgroundMediaReady: async () => {},
      activateTextTarget: () => events.push("activate:text"),
      activatePptxTarget: async () => {
        events.push("activate:pptx-start");
        await pptxGate.promise;
      },
      activateImageTarget: async () => {
        events.push("activate:img-start");
        await imageGate.promise;
      },
      activateVideoTarget: async () => {},
    });
    for (const name of [
      "resolveSlipstreamTargetType",
      "applySlipstream",
      "applySlipstreamActivation",
    ]) {
      vm.runInContext(extractFunction(mediaSource, name), ctx);
    }
    return ctx;
  }

  // Case 1: PPTX is committed on screen; S1 (Image) starts and is superseded by S2 (Text).
  // S2 captures only once its turn starts.
  const fromPptx = makeSlipstreamContext(true);
  const s1 = fromPptx.applySlipstream({
    isImg: true,
    mediaFile: "/slow.png",
    playbackId: "p1",
    transition: { effect: "fade", durationMs: 350 },
  });
  await new Promise((r) => setImmediate(r));
  const s2 = fromPptx.applySlipstream({
    isText: true,
    mediaFile: "ems-song://1",
    playbackId: "p2",
    transition: { effect: "fade", durationMs: 350 },
  });
  assert.equal(events.filter(e => e === "begin:fade").length, 1);
  imageGate.resolve();
  await Promise.all([s1, s2]);
  assert.equal(events.filter(e => e === "begin:fade").length, 2);
  assert.equal(events.filter(e => e === "reveal:fade").length, 1);
  assert.equal(fromPptx.window._emsCommittedIsPptx, false);

  // Case 2: Song is committed on screen; S1 (PPTX) is superseded mid-open by S2 (Song zoom).
  // S2 must still run its zoom transition because PPTX never committed to the screen.
  events.length = 0;
  const fromText = makeSlipstreamContext(false);
  const p1 = fromText.applySlipstream({
    isPptx: true,
    mediaFile: "/deck.pptx",
    playbackId: "p3",
    transition: { effect: "wipe-left", durationMs: 500 },
  });
  await new Promise((r) => setImmediate(r));
  assert.ok(events.includes("begin:wipe-left"));
  assert.ok(!events.includes("reveal:wipe-left"));
  const p2 = fromText.applySlipstream({
    isText: true,
    mediaFile: "ems-song://2",
    playbackId: "p4",
    transition: { effect: "zoom", durationMs: 400 },
  });
  pptxGate.resolve();
  await Promise.all([p1, p2]);
  assert.ok(events.includes("begin:zoom"));
  assert.ok(events.includes("reveal:zoom"));
  assert.ok(!events.includes("reveal:wipe-left"), "an obsolete deck must never be revealed");
  events.length = 0;
  await fromText.applySlipstream({
    isPptx: true, mediaFile: "/deck.pptx", playbackId: "p5",
    transition: { effect: "wipe-right", durationMs: 500 },
  });
  assert.ok(events.indexOf("begin:wipe-right") < events.indexOf("activate:pptx-start"));
  assert.ok(events.indexOf("reveal:wipe-right") > events.indexOf("activate:pptx-start"));
});

test("waitForMediaElementVideoFrame waits for decoded frame data instead of resolving on loadedmetadata", async () => {
  const listeners = new Map();
  let frameCb = null;
  const mediaEl = {
    HAVE_CURRENT_DATA: 2,
    readyState: 0,
    videoWidth: 0,
    videoHeight: 0,
    paused: true,
    addEventListener(type, cb) {
      listeners.set(type, cb);
    },
    removeEventListener(type, cb) {
      if (listeners.get(type) === cb) listeners.delete(type);
    },
    requestVideoFrameCallback(cb) {
      frameCb = cb;
      return 1;
    },
    cancelVideoFrameCallback() {
      frameCb = null;
    },
  };
  const context = vm.createContext({
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    PREVIEW_RTC_CAPTURE_RETRY_DELAY_MS: 250,
    window: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
    },
  });
  vm.runInContext(extractFunction(mediaSource, "mediaElementHasVideoFrame"), context);
  vm.runInContext(extractFunction(mediaSource, "waitForMediaElementVideoFrame"), context);

  // Paused element (underLogoHold): loadedmetadata (readyState=1) must NOT settle.
  let settled = false;
  const pausedWait = context.waitForMediaElementVideoFrame(mediaEl, 2000).then(() => {
    settled = true;
  });
  mediaEl.readyState = 1;
  mediaEl.videoWidth = 1920;
  mediaEl.videoHeight = 1080;
  listeners.get("loadedmetadata")?.();
  await Promise.resolve();
  assert.equal(settled, false, "loadedmetadata does not guarantee a decoded frame");

  // Once HAVE_CURRENT_DATA is reached on loadeddata, paused wait settles immediately.
  mediaEl.readyState = 2;
  listeners.get("loadeddata")?.();
  await pausedWait;
  assert.equal(settled, true);

  // Playing element with requestVideoFrameCallback waits for the compositor frame callback.
  listeners.clear();
  mediaEl.paused = false;
  mediaEl.readyState = 2;
  let playingSettled = false;
  const playingWait = context.waitForMediaElementVideoFrame(mediaEl, 2000).then(() => {
    playingSettled = true;
  });
  listeners.get("playing")?.();
  await Promise.resolve();
  assert.equal(playingSettled, false, "waits for requestVideoFrameCallback while playing");
  assert.equal(typeof frameCb, "function");
  frameCb();
  await playingWait;
  assert.equal(playingSettled, true);
});

test("base transparency exit invalidates WebGL planes and main update-text clears transparent output first", () => {
  const events = [];
  const classSet = new Set(["is-transparent-output"]);
  const context = vm.createContext({
    audienceCompositorState: { layers: { base: { transparent: false } } },
    document: {
      body: {
        classList: {
          contains: (c) => classSet.has(c),
          toggle: (c, force) => {
            events.push(`toggle:${force}`);
            if (force) classSet.add(c);
            else classSet.delete(c);
          },
        },
      },
    },
    audienceTransitions: {
      cut: () => events.push("cut"),
      invalidate: () => events.push("invalidate"),
    },
    renderLiveBackground() {},
    renderAudienceAlert() {},
    applyOutputHold() {},
    observeProjectedSong() {},
    textPresentationState: { lastMessage: null },
  });
  vm.runInContext(extractFunction(mediaSource, "renderAudienceLayer"), context);

  context.renderAudienceLayer("base");
  assert.deepEqual(events, ["toggle:false", "invalidate"]);

  const updateTextStart = mainSource.indexOf('ipcMain.on("update-text"');
  const updateTextEnd = mainSource.indexOf('\n  ipcMain.on("set-output-hold"', updateTextStart);
  const updateTextHandler = mainSource.slice(updateTextStart, updateTextEnd);
  const clearIdx = updateTextHandler.indexOf("setAudienceWindowTransparent(");
  const sendIdx = updateTextHandler.indexOf('mediaWindow.webContents.send("update-text"');
  assert.ok(clearIdx > 0 && clearIdx < sendIdx, "clear transparent mode before sending update-text");
});

test("text background media waits for decode on new background URLs while shared backgrounds reveal synchronously", async () => {
  const imgDecode = deferred();
  const events = [];
  class MockImage {
    src = "";
    decode() {
      events.push(`probe:${this.src}`);
      return imgDecode.promise;
    }
  }
  const textCanvas = { style: {}, querySelector: () => null };
  const bodyEl = { style: {}, textContent: "", innerHTML: "" };
  const refEl = { style: {}, textContent: "", hidden: true };
  const attrEl = { style: {}, textContent: "", hidden: true };
  const boxEl = { style: {} };
  const textContent = {
    style: {},
    dataset: {},
    classList: { toggle() {}, remove() {}, add() {} },
    replaceChildren() {},
  };
  const backgroundSurface = { hidden: true, style: {} };
  const context = vm.createContext({
    DEFAULT_TEXT_PRESENTATION: {
      fontSize: 64,
      minFontSize: 28,
      fontWeight: 700,
      lineHeight: 1.18,
      referenceFontSize: 38,
      autoSplit: true,
      position: { vertical: "center", horizontal: "center" },
    },
    SCRIPTURE_LOOK_FULLSCREEN: "fullscreen",
    SCRIPTURE_LOOK_LOWER_THIRD: "lower-third",
    OUTPUT_HOLD_NONE: "none",
    OPTIONS_SLIDE_TRANSITION,
    normalizeSlideTransition,
    isLowerThirdOutput: false,
    isText: true,
    outputHoldState: { mode: "none" },
    textPresentationState: {
      signature: "",
      contentSignature: "",
      lastMessage: null,
      backgroundVideo: "",
    },
    Image: MockImage,
    window: {
      innerWidth: 1920,
      innerHeight: 1080,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
    },
    document: {
      body: { classList: { contains: () => false } },
      getElementById: (id) =>
        id === "textCanvas"
          ? textCanvas
          : id === "textContent"
            ? textContent
            : id === "textBackgroundSurface"
              ? backgroundSurface
              : null,
    },
    audienceTransitions: {
      cut: () => events.push("cut"),
      invalidate: () => events.push("invalidate"),
      begin: (_t, lockOpts) => {
        events.push(`begin:lock=${Boolean(lockOpts?.lockBackground)}`);
        return () => events.push("reveal");
      },
    },
    publishStageLocalMedia() {},
    applyLowerThirdChromaPolicy() {},
    normalizeScriptureLook: (v) => v || "fullscreen",
    normalizeScriptureAutosizeMode: (v) => v || "fit",
    ensureScriptureTextShell: () => ({ box: boxEl, body: bodyEl, reference: refEl, attribution: attrEl }),
    applyScriptureRenderVariables() {},
    applyLowerThirdBarBackground() {},
    renderSongSectionHTML: () => "",
    renderTextCopyrightOverlay() {},
    refitCurrentTextPresentation() {},
    scheduleStableTextPresentationRefit() {},
    applyTextPresentationTransition() {},
    resetTextBackgroundVideo() {},
    appCssUrl,
  });
  for (const name of [
    "awaitProjectionImageReady",
    "textPresentationSignature",
    "textPresentationContentSignature",
    "applyTextCanvasBackground",
    "applyTextBackgroundVideoState",
    "sharesTextBackground",
    "awaitTextBackgroundMediaReady",
    "textLockOptionsForMessage",
    "applyTextMessage",
  ]) {
    vm.runInContext(extractFunction(mediaSource, name), context);
  }

  // Slide 1 introduces a new background image -> reveal waits until decode settles.
  context.applyTextMessage({
    type: "song",
    bodyText: "Verse 1",
    currentSlideId: "s1",
    backgroundImage: "file:///bg.jpg",
    transition: { effect: "fade", durationMs: 350 },
  });
  assert.deepEqual(events, ["begin:lock=false", "probe:file:///bg.jpg"]);
  // A second slide can request that same URL before it has ever appeared.
  context.audienceTransitions.hasUnpaintedBackground = true;
  context.applyTextMessage({
    type: "song", bodyText: "Replacement verse", currentSlideId: "replacement",
    backgroundImage: "file:///bg.jpg", transition: { effect: "fade", durationMs: 350 },
  });
  assert.deepEqual(events.slice(2), ["begin:lock=false", "probe:file:///bg.jpg"]);
  imgDecode.resolve();
  await imgDecode.promise;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events.slice(4), ["reveal", "reveal"]);
  context.audienceTransitions.hasUnpaintedBackground = false;

  // Slide 2 shares the same background image -> locks background and reveals synchronously!
  events.length = 0;
  context.applyTextMessage({
    type: "song",
    bodyText: "Verse 2",
    currentSlideId: "s2",
    backgroundImage: "file:///bg.jpg",
    transition: { effect: "fade", durationMs: 350 },
  });
  assert.deepEqual(events, ["begin:lock=true", "reveal"]);
});

function logoStagingHarness() {
  const switches = [];
  const context = vm.createContext({
    audiencePlaybackCoordinator: new PlaybackTransitionCoordinator(),
    mediaQueue: [{ path: "first.mp4" }, { path: "second.mp4" }],
    outputHoldRecoveryGeneration: 0, logoHoldOnlyPresentation: false, logoHoldStagedPlayback: false,
    logoHoldStagingPromise: null, activeMediaWindowContentType: "video", hold: true,
    isActiveMediaWindow: () => true, getAudienceHoldRevision: () => Number(context.hold),
    isAudienceLogoHoldActive: () => context.hold, ensurePendingMediaUpdateApproved: async () => true,
    setSharedRendererState: patch => Object.assign(context, patch), setSelectedQueueAnchor() {},
    isLiveStream: () => false, isQueueItemAudio: () => false, classifyQueueMediaType: () => "video",
    queueItemCueStartTime: () => 0, loadQueueItemIntoPreviewCue: async () => {},
    slipstreamQueueItemAtIndex: async index => { switches.push(index); return true; },
    syncAudienceOutputHoldAfterPresentationStart() {}, updateDynUI() {}, showGnomeToast: assert.fail,
    document: { getElementById: () => null }, send: () => switches.push("play"),
    playLivePreviewMirrorSafely: async () => {},
  });
  for (const name of ["prepareQueueItemUnderLogoHold", "handleLogoHoldDeactivated", "resumeStagedPresentationAfterLogoHold"]) {
    vm.runInContext(extractFunction(logoHoldSource, name), context);
  }
  return { context, switches };
}

for (const action of ["release", "new selection", "Stop"]) {
  test("a delayed logo-hold preview cannot stage after " + action, async () => {
    const { context, switches } = logoStagingHarness();
    const first = deferred();
    context.loadQueueItemIntoPreviewCue = index => index === 0 ? first.promise : Promise.resolve();
    const old = context.prepareQueueItemUnderLogoHold(0);
    await new Promise(setImmediate);
    if (action === "release") context.hold = false;
    if (action === "new selection") await context.prepareQueueItemUnderLogoHold(1);
    if (action === "Stop") context.audiencePlaybackCoordinator.beginStop();
    first.resolve();
    await old;
    assert.deepEqual(switches, action === "new selection" ? [1] : []);
  });
}

test("releasing a logo waits for an already dispatched switch and resumes it exactly once", async () => {
  const { context, switches } = logoStagingHarness();
  const pending = deferred();
  context.slipstreamQueueItemAtIndex = () => pending.promise;
  const staging = context.prepareQueueItemUnderLogoHold(0);
  await new Promise(setImmediate);
  const releasing = context.handleLogoHoldDeactivated();
  pending.resolve(true);
  await Promise.all([staging, releasing]);
  assert.deepEqual(switches, ["play"]);
  assert.equal(context.logoHoldStagedPlayback, false);
});

for (const phase of ["display", "clock"]) {
  test("a logo hold waiting for the " + phase + " cannot replace newer audience output", async () => {
    const pending = deferred();
    const entered = deferred();
    const coordinator = new PlaybackTransitionCoordinator();
    const creates = [];
    const context = vm.createContext({
      audiencePlaybackCoordinator: coordinator, outputHoldRecoveryGeneration: 0,
      currentMode: 0, STREAMPLAYER: 1, performance, itc: 0,
      document: { getElementById: () => phase === "display" ? null : { value: "display" } },
      isQueuePlaying: false, logoHoldOnlyPresentation: false, isActiveMediaWindowCache: false,
      isActiveMediaWindow: () => context.isActiveMediaWindowCache,
      requestAudienceOutputDevice: () => { entered.resolve(); return pending.promise; },
      invoke: async channel => {
        if (channel === "get-system-time") {
          entered.resolve();
          await pending.promise;
          return { systemTime: 1, ipcTimestamp: Date.now() };
        }
        creates.push(channel);
        return 17;
      },
      setSharedRendererState: patch => Object.assign(context, patch),
    });
    vm.runInContext(extractFunction(logoHoldSource, "performStartLogoHoldOnlyPresentation"), context);
    const starting = context.performStartLogoHoldOnlyPresentation();
    await entered.promise;
    coordinator.begin({ path: "/new.mp4" });
    coordinator.activatePlayback("new");
    Object.assign(context, { activeMediaWindowContentType: "video", isQueuePlaying: true, isActiveMediaWindowCache: true });
    pending.resolve("display");
    assert.equal(await starting, false);
    assert.deepEqual(creates, []);
    assert.equal(context.activeMediaWindowContentType, "video");
    assert.equal(context.isQueuePlaying, true);
    assert.equal(context.logoHoldOnlyPresentation, false);
  });
}

test("hold recovery defers releasing audience hold until takeQueueItemLive completes, and concurrent take supersedes logo hold startup", async () => {
  const prevDocument = globalThis.document;
  globalThis.document = { getElementById: () => null };
  try {
    const ipcEvents = [];
    configureOutputHold({
      send: (channel, payload) => ipcEvents.push({ channel, mode: payload?.mode }),
      getTransition: () => ({ effect: "fade", durationMs: 350 }),
      isActiveMediaWindow: () => true,
      showGnomeToast: () => {},
      pathToMediaUrl: (p) => `file://${p}`,
    });
    applyOutputHoldPreferences({ logoPath: "/logo.png" });
    setAudienceHoldMode("logo", { quiet: true });
    ipcEvents.length = 0;

    let holdSentBeforeTakeFinished = false;
    const item = { path: "/clip.mp4" };
    const context = vm.createContext({
      mediaQueue: [item],
      outputHoldRecoveryGeneration: 0,
      liveTextClearActive: false,
      backgroundOnlyReleaseForTake: () => taken => taken,
      logoHoldStagedPlayback: false,
      logoHoldOnlyPresentation: false,
      isQueuePlaying: false,
      activeMediaWindowContentType: "video",
      isActiveMediaWindowCache: true,
      isActiveMediaWindow: () => context.isActiveMediaWindowCache,
      isPlaying: true,
      currentMode: 0,
      STREAMPLAYER: 1,
      document: { getElementById: () => null },
      itc: 0,
      audiencePlaybackCoordinator: {
        beginTakeRequest: () => () => true,
        activePlaybackId: () => "",
        stagedPlaybackId: () => "",
      },
      requestAudienceOutputDevice: async () => ({ selectedDisplay: "display:0" }),
      ensurePendingMediaUpdateApproved: async () => true,
      queueIndexIsCurrentLivePresentation: () => false,
      queueIndexMatchesCurrentLiveOutput: () => false,
      confirmLiveSwitchAccepted: async () => true,
      isAnyAudienceHoldActive: () => true,
      setSelectedQueueAnchor() {},
      queueItemSupportsCueStartTime: () => false,
      queueItemCueStartTime: () => 0,
      setSharedRendererState(patch) {
        Object.assign(context, patch);
      },
      send: (channel) => ipcEvents.push({ channel }),
      updateClearLiveTextButtonState() {},
      updateOutputHoldButtonStates() {},
      updateDynUI() {},
      showGnomeToast() {},
      resetAudienceOutputHold,
      takeQueueItemLive: async (_idx, _start, opts) => {
        assert.equal(opts.clearOutputHold, true);
        holdSentBeforeTakeFinished = ipcEvents.some((e) => e.channel === "set-output-hold");
        return true;
      },
      invoke: async () => 1,
      performance: { now: () => 0 },
      Date,
      Number,
      Boolean,
    });
    for (const name of [
      "performStartLogoHoldOnlyPresentation",
      "releaseOutputHoldsForRecovery",
      "releaseOutputHoldsAndGoLiveQueueIndex",
    ]) {
      vm.runInContext(extractFunction(logoHoldSource, name), context);
    }

    await context.releaseOutputHoldsAndGoLiveQueueIndex(0, 0);
    assert.equal(
      holdSentBeforeTakeFinished,
      false,
      "audience hold must stay active until clearOutputHold slipstream runs",
    );
    assert.deepEqual(ipcEvents, [{ channel: "set-output-hold", mode: "none" }]);

    // Concurrent queue take while logo-hold window creation is still pending:
    const createGate = deferred();
    let activeId = "";
    context.audiencePlaybackCoordinator = {
      activePlaybackId: () => activeId,
      stagedPlaybackId: () => "",
    };
    context.isActiveMediaWindowCache = false;
    context.activeMediaWindowContentType = null;
    context.invoke = async (channel) => {
      if (channel === "get-system-time") return { systemTime: 1, ipcTimestamp: Date.now() };
      assert.equal(channel, "create-media-window");
      assert.equal(
        context.activeMediaWindowContentType,
        null,
        "must not expose activeMediaWindowContentType='logo-hold' before window finishes bootstrapping",
      );
      return createGate.promise;
    };
    configureOutputHold({
      send: (channel, payload) => ipcEvents.push({ channel, mode: payload?.mode }),
      getTransition: () => ({ effect: "fade", durationMs: 350 }),
      isActiveMediaWindow: () => context.isActiveMediaWindowCache,
      showGnomeToast: () => {},
      pathToMediaUrl: (p) => `file://${p}`,
      startLogoHoldPresentation: () => context.performStartLogoHoldOnlyPresentation(),
    });
    ipcEvents.length = 0;
    const togglePromise = toggleLogoHold();
    await new Promise((r) => setImmediate(r));
    // Simulate a queue take superseding logo-hold startup before create-media-window resolves:
    activeId = "playback-queue-1";
    context.logoHoldOnlyPresentation = false;
    context.isQueuePlaying = true;
    context.activeMediaWindowContentType = "video";
    createGate.resolve(42);
    assert.equal(await togglePromise, false);
    assert.deepEqual(
      ipcEvents.filter((e) => e.channel === "set-output-hold" && e.mode === "logo"),
      [],
      "superseded logo-hold startup must not clobber the active queue take with logo hold",
    );
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test("textCanvas and static planes rasterize via persistent plane workers unless an active video is present", async t => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const textCanvas = { style: { display: "flex" } };
  const pptx = { style: { display: "none" }, firstElementChild: null };
  const activeVideos = {
    audienceBackground: [],
    audienceForeground: [],
    audienceHold: [],
  };
  for (const plane of [env.background, env.foreground, env.hold]) {
    plane.before = () => {};
    plane.querySelectorAll = (sel) => (sel === "video" ? activeVideos[plane.id] : []);
  }
  env.hold.childElementCount = 1;
  env.hold.firstElementChild = { hidden: true };
  const getPlane = document.getElementById;
  document.getElementById = (id) => {
    if (id === "textCanvas") return textCanvas;
    if (id === "pptxCanvas") return pptx;
    return getPlane(id);
  };
  env.canvas.captureElementImage = () => ({});
  const sources = [];
  const workers = [];
  const originalWorker = globalThis.Worker;
  t.after(() => {
    if (originalWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = originalWorker;
  });
  globalThis.Worker = class {
    constructor(_url, opts) {
      this.name = opts?.name;
      workers.push(this);
    }
    postMessage(msg) {
      this.lastId = msg?.id;
    }
    terminate() {
      this.terminated = true;
    }
  };
  let bitmapUploads = 0;
  env.canvas.getContext("webgl2").texSubImage2D = () => {
    bitmapUploads++;
  };

  const init = createAudienceTransitions(assert.fail, { offscreen: false });
  document.createElement = () => {
    const source = {
      before() {},
      style: {},
      setAttribute() {},
      moveBefore() {},
      requestPaint() {},
      transferControlToOffscreen: () => ({}),
      captureElementImage: () => ({}),
      remove() {
        this.removed = true;
      },
    };
    sources.push(source);
    return source;
  };
  env.flushPaint();
  // Static background and foreground (#textCanvas) spawn persistent plane raster workers;
  // empty hold skips worker startup while hidden.
  assert.equal(workers.length, 2);
  for (let i = 0; i < sources.length; i++) {
    sources[i].onpaint({});
    workers[i].onmessage({ data: { id: workers[i].lastId, bitmap: { close() {} } } });
  }
  env.flushPaint([]);
  const transitions = await init;
  assert.equal(bitmapUploads, 2);
  assert.deepEqual(env.uploads, [], "static text/background planes must avoid main-thread texElementSubImage2D");

  // Transition between two text slides reuses the exact same 2 workers:
  const reveal = transitions.begin({ effect: "fade", durationMs: 300 });
  reveal();
  env.flushPaint();
  assert.equal(workers.length, 2);
  for (let i = 0; i < 2; i++) {
    sources[i].onpaint({});
    workers[i].onmessage({ data: { id: workers[i].lastId, bitmap: { close() {} } } });
  }
  env.flushPaint([]);
  assert.equal(bitmapUploads, 4);
  assert.deepEqual(env.uploads, []);

  // Adding a playing <video> to audienceBackground releases only the background raster worker
  // and switches audienceBackground to zero-copy texElementSubImage2D while keeping foreground off-thread:
  activeVideos.audienceBackground = [{ hidden: false, style: {}, src: "ems-media://clip.mp4" }];
  const videoReveal = transitions.begin({ effect: "fade", durationMs: 300 });
  videoReveal();
  env.flushPaint(); // releases background plane worker & schedules repaint
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[1].terminated, undefined);
  env.flushPaint();
  sources[1].onpaint({});
  workers[1].onmessage({ data: { id: workers[1].lastId, bitmap: { close() {} } } });
  env.flushPaint([]);
  assert.deepEqual(env.uploads, ["audienceBackground"]);
  env.stepFrame(300);
});

test("OffscreenCanvas WebGL compositor mode delegates rendering, transitions and context recovery to worker", async t => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  let transferred = 0;
  const dispatched = [];
  env.canvas.transferControlToOffscreen = () => {
    transferred++;
    return { isOffscreen: true };
  };
  env.canvas.captureElementImage = (layer) => ({ layerId: layer.id, close() {} });
  env.canvas.dispatchEvent = (evt) => {
    dispatched.push(evt.type);
    return true;
  };

  const workerMessages = [];
  let compositorWorker = null;
  const originalWorker = globalThis.Worker;
  t.after(() => {
    if (originalWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = originalWorker;
  });
  globalThis.Worker = class {
    constructor(url, opts) {
      this.url = String(url);
      this.opts = opts;
      compositorWorker = this;
    }
    postMessage(msg) {
      workerMessages.push(msg);
    }
    terminate() {
      this.terminated = true;
    }
  };

  let reportedError = null;
  const init = createAudienceTransitions((err) => {
    reportedError = err;
  });
  assert.equal(transferred, 1);
  assert.equal(env.canvas._emsOffscreenWorker, true);
  assert.equal(workerMessages[0].type, "init");

  env.flushPaint();
  const firstPaint = workerMessages.find((m) => m.type === "paint");
  assert.ok(firstPaint, "main thread must send ElementImage snapshots to WebGL worker");
  assert.deepEqual(env.uploads, [], "main thread must not execute WebGL uploads");

  compositorWorker.onmessage({ data: { type: "firstFrame" } });
  const transitions = await init;

  const reveal = transitions.begin({ effect: "fade", durationMs: 500 });
  assert.equal(transitions.hasUnpaintedBackground, true);
  const beginMsg = workerMessages.find((m) => m.type === "begin");
  assert.ok(beginMsg, "begin must trigger outgoing capture in worker");
  reveal();
  env.flushPaint([env.foreground]);
  const blendPaint = workerMessages.at(-1);
  assert.equal(blendPaint.type, "paint");
  assert.equal(blendPaint.take.effect, "fade");
  assert.equal(blendPaint.take.durationMs, 500);
  assert.equal(transitions.hasUnpaintedBackground, false);
  compositorWorker.onmessage({ data: { type: "settled", id: blendPaint.take.id } });

  // Cancelling an unrevealed take clears worker blend state instead of leaving a paused blend frozen:
  const unrevealed = transitions.begin({ effect: "fade", durationMs: 500 });
  unrevealed.cancel();
  const cancelMsg = workerMessages.at(-1);
  assert.deepEqual(cancelMsg, { type: "pause", clearTake: true });

  // Context loss & restore bridged cleanly from worker:
  compositorWorker.onmessage({ data: { type: "contextlost" } });
  assert.ok(dispatched.includes("webglcontextlost"));
  assert.match(reportedError?.message || "", /WebGL context lost/);
  compositorWorker.onmessage({ data: { type: "contextrestored" } });
  assert.ok(dispatched.includes("webglcontextrestored"));
  assert.equal(env.isPaintQueued(), true);
});

function createStalledStartupEnv(t, { offscreen }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const workers = [];
  if (offscreen) {
    env.canvas.transferControlToOffscreen = () => ({ isOffscreen: true });
    env.canvas.captureElementImage = (layer) => ({ layerId: layer.id, close() {} });
    const originalWorker = globalThis.Worker;
    t.after(() => {
      if (originalWorker === undefined) delete globalThis.Worker;
      else globalThis.Worker = originalWorker;
    });
    globalThis.Worker = class {
      constructor() { workers.push(this); }
      postMessage() {}
      terminate() { this.terminated = true; }
    };
  }
  return { env, workers };
}

// The GPU process and deck loading both stall for seconds at a time while the
// compositor is healthy, so a late first frame must not fail audience output.
test("OffscreenCanvas startup waits through a multi-second stall for its first frame", async t => {
  const { env, workers } = createStalledStartupEnv(t, { offscreen: true });
  const init = createAudienceTransitions(assert.fail);
  env.flushPaint();
  t.mock.timers.tick(5000);
  assert.equal(workers[0].terminated, undefined, "a slow worker must be left running");
  workers[0].onmessage({ data: { type: "firstFrame" } });
  const transitions = await init;
  assert.equal(typeof transitions.begin, "function");
});

test("main-thread startup waits through a multi-second stall for its first paint", async t => {
  const { env } = createStalledStartupEnv(t, { offscreen: false });
  const init = createAudienceTransitions(assert.fail);
  t.mock.timers.tick(5000);
  env.flushPaint();
  const transitions = await init;
  assert.equal(typeof transitions.begin, "function");
});

for (const offscreen of [true, false]) {
  test(`a stalled ${offscreen ? "worker" : "main-thread"} first frame can recover to direct output`, async t => {
    const { env, workers } = createStalledStartupEnv(t, { offscreen });
    const restored = [];
    env.canvas.parentElement = {
      moveBefore(layer, reference) {
        assert.equal(reference, env.canvas);
        restored.push(layer);
      },
    };
    env.canvas.remove = () => { env.canvas.removed = true; };
    const init = createAudienceTransitions(assert.fail, { allowDirectFallback: true });
    if (offscreen) env.flushPaint();
    t.mock.timers.tick(1500);
    t.mock.timers.tick(28500);
    assert.equal(await init, null);
    assert.deepEqual(restored, [env.background, env.foreground, env.hold]);
    assert.ok(restored.every(layer => !layer.attributes.has("drawable")));
    assert.equal(env.canvas.removed, true);
    assert.equal(env.canvas.onpaint, null);
    if (offscreen) assert.equal(workers[0].terminated, true);
  });

  test(`a ${offscreen ? "worker" : "main-thread"} compositor that never renders still fails startup`, async t => {
    const { env, workers } = createStalledStartupEnv(t, { offscreen });
    const init = createAudienceTransitions(assert.fail);
    if (offscreen) env.flushPaint();
    // The main-thread path re-arms after its raster fallback stage.
    t.mock.timers.tick(1500);
    t.mock.timers.tick(28499);
    assert.equal(workers[0]?.terminated, undefined);
    t.mock.timers.tick(1);
    await assert.rejects(init, /did not render its first frame/);
    if (offscreen) assert.equal(workers[0].terminated, true);
  });
}

test("explicit renderer failures still reject startup with direct fallback enabled", async t => {
  const { workers } = createStalledStartupEnv(t, { offscreen: true });
  const init = createAudienceTransitions(assert.fail, { allowDirectFallback: true });
  workers[0].onerror({ message: "worker failed" });
  await assert.rejects(init, /worker failed/);
});

test("startup requests a new paint after the fullscreen window gets its first usable size", async t => {
  const { env } = createStalledStartupEnv(t, { offscreen: false });
  const saved = globalThis.ResizeObserver;
  t.after(() => {
    if (saved === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = saved;
  });
  let resize;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe(canvas) { assert.equal(canvas, env.canvas); }
    disconnect() { resize = null; }
  };
  env.canvas.clientWidth = 0;
  const init = createAudienceTransitions(assert.fail);
  env.flushPaint();
  assert.equal(env.isPaintQueued(), false);
  env.canvas.clientWidth = 1280;
  resize();
  assert.equal(env.isPaintQueued(), true);
  env.flushPaint();
  await init;
  assert.equal(resize, null);
});

test("OffscreenCanvas WebGL mode coalesces live paints to single-in-flight, passes barriers through, and skips redundant warmup workers", async t => {
  const env = createMockWebGLTransitionEnv();
  env.installGlobals();
  t.after(env.restoreGlobals);
  const pptx = { style: { display: "flex" }, firstElementChild: {} };
  const getPlane = document.getElementById;
  document.getElementById = (id) => (id === "pptxCanvas" ? pptx : getPlane(id));

  let captureCalls = 0;
  env.canvas.transferControlToOffscreen = () => ({ isOffscreen: true });
  env.canvas.captureElementImage = (layer) => {
    captureCalls++;
    return { layerId: layer.id, close() {} };
  };

  const workers = [];
  const workerMessages = [];
  const originalWorker = globalThis.Worker;
  t.after(() => {
    if (originalWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = originalWorker;
  });
  globalThis.Worker = class {
    constructor(url, opts) {
      this.url = String(url);
      this.opts = opts;
      workers.push(this);
    }
    postMessage(msg) {
      workerMessages.push(msg);
    }
    terminate() {
      this.terminated = true;
    }
  };

  const init = createAudienceTransitions(assert.fail);
  assert.equal(workers.length, 1);
  const compositorWorker = workers[0];

  // Initial startup paint (paintId = 1):
  env.flushPaint();
  const paints = () => workerMessages.filter((m) => m.type === "paint");
  assert.equal(paints().length, 1);
  assert.equal(paints()[0].paintId, 1);
  compositorWorker.onmessage({ data: { type: "firstFrame" } });
  compositorWorker.onmessage({ data: { type: "paintAck", id: 1 } });
  const transitions = await init;

  // OffscreenCanvas mode must not allocate redundant 2D warmup workers/canvases:
  transitions.preparePptxPictures(pptx.firstElementChild, ["blob:slide-1", "blob:slide-2"]);
  assert.equal(workers.length, 1, "OffscreenCanvas WebGL mode must not spawn redundant 2D warmup workers");

  // Send one live paint (paintId = 2) and keep it in flight on the worker:
  captureCalls = 0;
  env.flushPaint([env.foreground]);
  assert.equal(paints().length, 2);
  assert.equal(paints()[1].paintId, 2);
  assert.equal(captureCalls, 1);

  // Simulate 15 rapid 60Hz Morph/animation paints while paintId=2 is still in flight:
  for (let i = 0; i < 15; i++) {
    env.flushPaint([env.foreground]);
  }
  env.flushPaint([env.background]);
  assert.equal(paints().length, 2, "must not queue additional paint messages while a live paint is in flight");
  assert.equal(captureCalls, 1, "must not call captureElementImage for coalesced intermediate frames");

  // Once the worker acknowledges paintId=2, exactly one repaint is requested and uploads both dirty planes:
  assert.equal(env.isPaintQueued(), false);
  compositorWorker.onmessage({ data: { type: "paintAck", id: 2 } });
  assert.equal(env.isPaintQueued(), true, "paintAck schedules a single coalesced repaint for accumulated dirty planes");
  env.flushPaint([]);
  assert.equal(paints().length, 3);
  assert.equal(paints()[2].paintId, 3);
  assert.deepEqual(
    paints()[2].planes.map((p) => p.name).sort(),
    ["background", "foreground"],
  );

  // While paintId=3 is still in flight, a state barrier (begin + reveal) passes straight through:
  const reveal = transitions.begin({ effect: "fade", durationMs: 300 });
  reveal();
  env.flushPaint([env.foreground]);
  assert.equal(paints().length, 4, "take reveal barrier must not wait behind an older live paint");
  assert.equal(paints()[3].paintId, 4);
  assert.equal(paints()[3].take.effect, "fade");

  // Stale ack for paintId=3 keeps paintId=4 in flight so subsequent live frames still coalesce:
  env.flushPaint([env.foreground]);
  assert.equal(paints().length, 4);
  compositorWorker.onmessage({ data: { type: "paintAck", id: 3 } });
  assert.equal(env.isPaintQueued(), false, "must wait for latest sentPaintId (4) before scheduling coalesced live paint");
  compositorWorker.onmessage({ data: { type: "paintAck", id: 4 } });
  assert.equal(env.isPaintQueued(), true);
  env.flushPaint([]);
  assert.equal(paints().length, 5);
  compositorWorker.onmessage({ data: { type: "paintAck", id: 5 } });
  assert.equal(env.isPaintQueued(), false, "idle once latest paint is acknowledged with no new dirty planes");

  // Calling invalidate() mid-blend must re-upload dirty planes WITHOUT re-sending takePayload
  // (which would reset take.start and clobber lockBackground):
  const activeBlendId = paints()[3].take.id;
  transitions.invalidate();
  env.flushPaint([]);
  assert.equal(paints().length, 6);
  assert.equal(paints()[5].take, null, "invalidate() mid-blend must not restart the active take");
  compositorWorker.onmessage({ data: { type: "paintAck", id: 6 } });

  // If the worker settles the previous blend while a new take is still unrevealed,
  // displayedBlend clears so a superseding locked take preserves lockBackground:
  transitions.begin({ effect: "fade", durationMs: 300 }, false);
  compositorWorker.onmessage({ data: { type: "settled", id: activeBlendId } });
  const lockedReveal = transitions.begin(
    { effect: "fade", durationMs: 300 },
    { lockBackground: true, sharedLiveBackground: true },
  );
  lockedReveal();
  env.flushPaint([env.foreground]);
  assert.equal(paints().at(-1).take.lock, true);
  assert.equal(paints().at(-1).take.sharedLiveBackground, true);
});

test("audience-plane-raster-worker and audience-transitions-worker close resources and emit paintAck without leaks", async () => {
  const rasterWorkerSource = await readFile(
    new URL("../src/media-window/audience-plane-raster-worker.mjs", import.meta.url),
    "utf8",
  );
  const posted = [];
  let drawn = 0;
  let bitmapClosed = 0;
  let snapshotClosed = 0;
  const rasterSelf = {
    onmessage: null,
    postMessage(msg, transfer) {
      posted.push({ msg, transfer });
    },
  };
  vm.runInNewContext(rasterWorkerSource, { self: rasterSelf });
  const mockSurface = {
    width: 1680,
    height: 1050,
    getContext: () => ({
      drawElementImage() {
        drawn++;
      },
    }),
    transferToImageBitmap: () => ({
      close() {
        bitmapClosed++;
      },
    }),
  };
  rasterSelf.onmessage({ data: { canvas: mockSurface } });
  rasterSelf.onmessage({
    data: {
      id: 7,
      warm: true,
      snapshot: {
        close() {
          snapshotClosed++;
        },
      },
    },
  });
  assert.equal(drawn, 1);
  assert.equal(bitmapClosed, 1, "warmup bitmap is closed immediately");
  assert.equal(snapshotClosed, 1, "warmup ElementImage snapshot is closed in finally");
  assert.equal(posted.at(-1).msg.id, 7);
  assert.equal(posted.at(-1).msg.warmed, true);

  // Also test audience-transitions-worker.mjs directly for paintAck & snapshot cleanup:
  const env = createMockWebGLTransitionEnv();
  const prevSelf = globalThis.self;
  const workerOut = [];
  const surfaceListeners = new Map();
  const offscreenSurface = {
    width: 320,
    height: 180,
    getContext: (kind) => (kind === "webgl2" ? env.canvas.getContext("webgl2") : null),
    addEventListener(type, fn) {
      surfaceListeners.set(type, fn);
    },
  };
  globalThis.self = {
    performance: { now: () => 100 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    postMessage(msg) {
      workerOut.push(msg);
    },
    onmessage: null,
  };
  try {
    await import(`../src/media-window/audience-transitions-worker.mjs?audit=${Date.now()}`);
    globalThis.self.onmessage({ data: { type: "init", canvas: offscreenSurface } });
    let closedCount = 0;
    const snap = (id) => ({
      id,
      close() {
        closedCount++;
      },
    });
    // Paint before sized (!sized, no resize) closes snapshots and still emits paintAck:
    globalThis.self.onmessage({
      data: {
        type: "paint",
        paintId: 10,
        resize: null,
        planes: [{ name: "foreground", snapshot: snap("audienceForeground"), emptyHold: false }],
      },
    });
    assert.equal(closedCount, 1);
    assert.deepEqual(workerOut.at(-1), { type: "paintAck", id: 10 });

    // Sized paint uploads, emits firstFrame, closes snapshots, and emits paintAck:
    globalThis.self.onmessage({
      data: {
        type: "paint",
        paintId: 11,
        resize: { width: 320, height: 180 },
        planes: [{ name: "foreground", snapshot: snap("audienceForeground"), emptyHold: false }],
      },
    });
    assert.equal(closedCount, 2);
    assert.ok(workerOut.some((m) => m.type === "firstFrame"));
    assert.deepEqual(workerOut.at(-1), { type: "paintAck", id: 11 });

    // Paint during contextlost closes snapshots and still emits paintAck:
    surfaceListeners.get("webglcontextlost")?.({ preventDefault() {} });
    globalThis.self.onmessage({
      data: {
        type: "paint",
        paintId: 12,
        resize: null,
        planes: [{ name: "foreground", snapshot: snap("audienceForeground"), emptyHold: false }],
      },
    });
    assert.equal(closedCount, 3);
    assert.deepEqual(workerOut.at(-1), { type: "paintAck", id: 12 });
  } finally {
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
  }
});

test("sendRemainingTime halts requestAnimationFrame when paused, ended, slipstreamed, or torn down", () => {
  const rafCallbacks = new Map();
  let nextId = 1;
  let now = 100;
  const listeners = new Map();
  const ticks = [];
  const video = {
    paused: false,
    ended: false,
    duration: 120,
    currentTime: 10,
    pause() {
      this.paused = true;
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  Object.preventExtensions(video); // Match contextBridge-wrapped window.api.video in media_preload.js
  const emit = (type) => {
    for (const fn of listeners.get(type) ?? []) fn();
  };
  const context = vm.createContext({
    video,
    streamActsAsLiveEdge: false,
    isText: false,
    isImg: false,
    isPptx: false,
    isLowerThirdOutput: false,
    mediaFile: "/clip.mp4",
    playbackSyncPhase: "stable",
    audiencePlaybackId: "play-1",
    pendingSlipstream: null,
    audienceSessionId: "sess-1",
    videoSourceGeneration: 1,
    performance: { now: () => now },
    Date: { now: () => 1000 + now },
    requestAnimationFrame(fn) {
      const id = nextId++;
      rafCallbacks.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafCallbacks.delete(id);
    },
    sendTimeRemainingTick: (duration, current) => ticks.push({ duration, current }),
    ipcRenderer: { send() {} },
    teardownStreamingPlayers() {},
    setProjectionVideoSource() {},
    setProjectionVideoVisible() {},
  });
  vm.runInContext(
    `${extractFunction(mediaSource, "teardownVideoElement")}\n${extractFunction(mediaSource, "sendRemainingTime")}`,
    context,
  );

  context.sendRemainingTime(video);
  assert.equal(rafCallbacks.size, 1, "active video schedules one animation frame");
  const step = () => {
    const [[id, fn]] = [...rafCallbacks.entries()];
    rafCallbacks.delete(id);
    fn();
  };
  step();
  assert.equal(ticks.length, 1);
  assert.equal(rafCallbacks.size, 1);

  // Pausing immediately cancels the pending rAF loop:
  video.paused = true;
  emit("pause");
  assert.equal(rafCallbacks.size, 0, "paused video must not leave an idle rAF loop running");

  // Playing resumes the loop:
  video.paused = false;
  now += 50;
  emit("play");
  assert.equal(rafCallbacks.size, 1);
  step();
  assert.equal(ticks.length, 2);

  // Slipstreaming to text/PPTX stops the loop on the very next frame or teardownVideoElement():
  context.teardownVideoElement();
  assert.equal(rafCallbacks.size, 0, "teardownVideoElement must cancel remaining-time rAF immediately");
});
