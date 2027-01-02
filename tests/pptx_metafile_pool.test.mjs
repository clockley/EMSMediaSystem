import assert from "node:assert/strict";
import nodeTest from "node:test";
import {MetafilePool} from "../src/shared/pptx-metafile-pool.mjs";

// TestContext.waitFor only exists on newer Node releases; polyfill it.
async function waitFor(condition, {interval = 50, timeout = 1000} = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await condition();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}

function test(name, options, fn) {
  const run = typeof options === "function" ? options : fn;
  const wrapped = t => {
    t.waitFor ??= waitFor;
    return run(t);
  };
  return typeof options === "function" ? nodeTest(name, wrapped) : nodeTest(name, options, wrapped);
}

test("replay slots isolate deck cancellation, ignore late replies and honor promotion", async t => {
  const workers = [];
  const pool = new MetafilePool(2, () => {
    const worker = {
      postMessage(message, transfer) { this.message = structuredClone(message, {transfer}); },
      terminate() { this.terminated = true; },
    };
    workers.push(worker);
    return worker;
  });
  const closing = new AbortController();
  const keep = {signal: new AbortController().signal, priority: 0};
  const cancel = {signal: closing.signal, priority: 0};
  const promoted = {...keep};
  const bytes = Uint8Array.of(42).buffer;
  const submit = (width, owner) => pool.render(bytes, width, 156, owner);
  assert.equal(workers.length, 0);
  const a = submit(1, cancel);
  const b = submit(2, keep);
  const c = submit(3, cancel);
  const d = submit(4, keep);
  const e = submit(5, promoted);
  await t.waitFor(() => assert.ok(workers.length === 2), {interval: 1});
  const obsolete = workers.find(worker => worker.message.width === 1);
  const survivor = workers.find(worker => worker.message.width === 2);
  const late = obsolete.onmessage;
  promoted.priority = 2;
  closing.abort();
  await Promise.all([a,c].map(p => assert.rejects(p, {name: "AbortError"})));
  assert.equal(obsolete.terminated, true);
  await t.waitFor(() => assert.ok(workers[2]?.message.width === 5), {interval: 1});
  late({data: {url: "stale"}});
  workers[2].onmessage({data: {url: "five"}});
  assert.equal(await e, "five");
  await t.waitFor(() => assert.ok(workers[2].message.width === 4), {interval: 1});
  workers[2].onmessage({data: {url: "four"}});
  survivor.onmessage({data: {url: "two"}});
  assert.deepEqual(await Promise.all([b,d]), ["two","four"]);
  assert.deepEqual([...new Uint8Array(bytes)], [42]);
  assert.equal(pool.queue.length, 0);
  assert.ok(pool.slots.every(slot => !slot.job && !slot.worker.onmessage));
});

test("a raster worker crash is consumed locally and its slot can be reused", async t => {
  const workers = [];
  const pool = new MetafilePool(1, () => {
    const worker = {postMessage() {}, terminate() { this.terminated = true; }};
    workers.push(worker);
    return worker;
  });
  const owner = {signal: new AbortController().signal, priority: 0};
  const failed = pool.render(new ArrayBuffer(1), 208, 156, owner);
  const queued = pool.render(new ArrayBuffer(1), 208, 156, owner);
  const event = new Event("error", {cancelable: true});
  await t.waitFor(() => assert.ok(workers.length === 1), {interval: 1});
  workers[0].onerror(event);
  assert.equal(event.defaultPrevented, true);
  await assert.rejects(failed, /worker failed/);
  assert.ok(workers[0].terminated);
  await t.waitFor(() => assert.ok(workers.length === 2), {interval: 1});
  workers[1].onmessage({data: {url: "recovered"}});
  assert.equal(await queued, "recovered");
});

test("a null abort reason still terminates a running replay before reusing its slot", async t => {
  const workers = [];
  const pool = new MetafilePool(1, () => {
    const worker = {postMessage() {}, terminate() { this.terminated = true; }};
    workers.push(worker);
    return worker;
  });
  const controller = new AbortController();
  const cancelled = pool.render(new ArrayBuffer(1), 208, 156, {signal: controller.signal});
  const next = pool.render(new ArrayBuffer(1), 208, 156, {signal: new AbortController().signal});
  await t.waitFor(() => assert.ok(workers.length === 1), {interval: 1});
  controller.abort(null);
  await cancelled.then(() => assert.fail("cancelled replay resolved"), reason => assert.equal(reason, null));
  assert.equal(workers[0].terminated, true);
  await t.waitFor(() => assert.ok(workers.length === 2), {interval: 1});
  workers[1].onmessage({data: {url: null}});
  assert.equal(await next, null);
});

function renderingPool(replay, limit = 2) {
  return new MetafilePool(limit, () => ({
    async postMessage(message, transfer) {
      const owned = structuredClone(message, {transfer});
      const reply = this.onmessage;
      reply({data: {url: await replay(owned)}});
    },
    terminate() {},
  }));
}

test("completed PNGs are reused across owners only for identical bytes and dimensions", async () => {
  const url = "data:image/png;base64,image";
  const owner = () => ({signal: new AbortController().signal});
  let calls = 0;
  const pool = renderingPool(() => { calls++; return url; });
  const image = Uint8Array.of(1, 2, 3);
  await pool.render(image, 64, 32, owner());
  assert.equal(await pool.render(image.slice(), 64, 32, owner()), url);
  assert.equal(calls, 1);
  await pool.render(image.subarray(1), 64, 32, owner());
  await pool.render(image, 64, 48, owner());
  await pool.render(image, 128, 32, owner());
  assert.equal(calls, 4);
});

test("cancelled and failed replays do not populate the cache or cancel another owner", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const bytes = Uint8Array.of(1);
  const url = "data:image/png;base64,image";
  let replay = () => { started.resolve(); return result.promise; };
  const pool = renderingPool(() => replay());
  const obsolete = pool.render(bytes, 10, 10, {signal: controller.signal});
  await started.promise;
  controller.abort();
  result.resolve(url);
  await assert.rejects(obsolete, {name: "AbortError"});
  assert.equal(pool.cacheBytes, 0);
  const owner = {signal: new AbortController().signal};
  replay = () => null;
  assert.equal(await pool.render(bytes, 10, 10, owner), null);
  replay = () => url;
  await Promise.all([pool.render(bytes, 10, 10, owner), pool.render(bytes, 10, 10, owner)]);
  assert.equal(pool.cacheBytes, url.length * 2);
});

test("the replay cache evicts the least recently used PNG within its byte budget", async () => {
  const owner = {signal: new AbortController().signal};
  const bytes = Uint8Array.of(7);
  const url = "data:image/png;base64," + "a".repeat(3 * 1024 * 1024);
  const calls = [];
  const pool = renderingPool(({width}) => { calls.push(width); return url; });
  for (const width of [1, 2, 1, 3, 1, 2]) await pool.render(bytes, width, 10, owner);
  assert.deepEqual(calls, [1, 2, 3, 2]);
  assert.equal(pool.cacheBytes, 4 * url.length);
});

test("mutating or detaching a hashing input cannot publish another image under its key", async () => {
  let draws = 0;
  const pool = renderingPool(({bytes}) => {
    draws++;
    return "data:image/png;base64," + new Uint8Array(bytes)[0];
  });
  const owner = {signal: new AbortController().signal};
  const input = Uint8Array.of(10, 20, 30);
  const pending = pool.render(input.subarray(1, 2), 8, 8, owner);
  input[1] = 42;
  structuredClone(input, {transfer: [input.buffer]});
  assert.equal(await pending, "data:image/png;base64,20");
  assert.equal(await pool.render(Uint8Array.of(20), 8, 8, owner), "data:image/png;base64,20");
  assert.equal(draws, 1);
});

test("cancelling during hashing releases callers and bounds outstanding digests", async t => {
  const hash = Promise.withResolvers();
  const digest = t.mock.method(crypto.subtle, "digest", () => hash.promise);
  const pool = renderingPool(() => "data:image/png;base64,live", 1);
  const controller = new AbortController();
  const bytes = Uint8Array.of(1);
  const renders = Array.from({length: 100}, () => pool.render(bytes, 8, 8, {signal: controller.signal}));
  controller.abort();
  await Promise.all(renders.map(p => assert.rejects(p, {name: "AbortError"})));
  assert.equal(pool.queue.length, 0);
  const live = pool.render(bytes, 8, 8, {signal: new AbortController().signal});
  assert.equal(digest.mock.callCount(), 1);
  hash.resolve(new ArrayBuffer(32));
  assert.equal(await live, "data:image/png;base64,live");
  assert.equal(digest.mock.callCount(), 2);
  assert.equal(pool.completed.size, 1);
  assert.ok(pool.slots.every(slot => !slot.job));
});

test("a late reply from a cancelled cache miss cannot replace an identical surviving request", async () => {
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  const replies = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const pool = renderingPool(() => {
    const i = calls++;
    started[i].resolve();
    return replies[i].promise;
  });
  const controller = new AbortController();
  const owner = {signal: new AbortController().signal};
  const bytes = Uint8Array.of(42);
  const obsolete = pool.render(bytes, 7, 8, {signal: controller.signal});
  await started[0].promise;
  const surviving = pool.render(bytes, 7, 8, owner);
  await started[1].promise;
  controller.abort();
  await assert.rejects(obsolete, {name: "AbortError"});
  const png = "data:image/png;base64,current";
  replies[1].resolve(png);
  assert.equal(await surviving, png);
  replies[0].resolve("data:image/png;base64,obsolete");
  assert.equal(await pool.render(bytes, 7, 8, owner), png);
  assert.equal(pool.cacheBytes, png.length * 2);
  assert.equal(calls, 2);
});

test("many small renders and oversized PNGs respect both cache limits", async () => {
  const prefix = "data:image/png;base64,";
  const oversized = prefix + "x".repeat(8 * 1024 * 1024);
  const pool = renderingPool(({width}) => width === 100 ? oversized : prefix + width);
  const owner = {signal: new AbortController().signal};
  const bytes = Uint8Array.of(1);
  for (let i = 1; i <= 100; i++) await pool.render(bytes, i, 8, owner);
  assert.equal(pool.completed.size, 64);
  assert.deepEqual([...pool.completed.values()], Array.from({length: 64}, (_, i) => prefix + (36 + i)));
  assert.equal(pool.cacheBytes, [...pool.completed.values()].reduce((sum, url) => sum + url.length * 2, 0));
});

test("binary metafile worker transfers cache compact PNG bytes and mint per-owner blob URLs without base64", async () => {
  let renders = 0;
  const pool = new MetafilePool(2, () => ({
    async postMessage(message, transfer) {
      const owned = structuredClone(message, { transfer });
      renders++;
      const pngBytes = Uint8Array.of(137, 80, 78, 71, owned.width).buffer;
      this.onmessage({ data: { bytes: pngBytes, mimeType: "image/png" } });
    },
    terminate() {},
  }));
  const minted = [];
  const makeOwner = (tag) => ({
    signal: new AbortController().signal,
    createUrl(bytes, mime) {
      const url = `blob:${tag}:${mime}:${bytes.byteLength}:${bytes[4]}`;
      minted.push(url);
      return url;
    },
  });
  const u1 = await pool.render(Uint8Array.of(1, 2, 3), 64, 48, makeOwner("deckA"));
  const u2 = await pool.render(Uint8Array.of(1, 2, 3), 64, 48, makeOwner("deckB"));
  assert.equal(renders, 1, "second owner must hit binary PNG cache without re-rendering");
  assert.equal(u1, "blob:deckA:image/png:5:64");
  assert.equal(u2, "blob:deckB:image/png:5:64");
  assert.equal(pool.cacheBytes, 5, "cache must store raw binary PNG bytes rather than UTF-16 base64");
});

test("URL creation failures reject both worker and cache results without stranding queued replays", { timeout: 2000 }, async () => {
  let replays = 0;
  const pool = new MetafilePool(1, () => ({
    postMessage() {
      replays++;
      this.onmessage({ data: { bytes: Uint8Array.of(12) } });
    },
    terminate() {},
  }));
  const owner = { signal: new AbortController().signal, createUrl() { throw new Error("URL unavailable"); } };
  const draw = target => pool.render(Uint8Array.of(1), 10, 10, target);
  const miss = assert.rejects(draw(owner), /URL unavailable/);
  const hit = assert.rejects(draw(owner), /URL unavailable/);
  const live = draw({ ...owner, createUrl: () => "blob:live" });
  await Promise.all([miss, hit]);
  assert.equal(await live, "blob:live");
  assert.equal(replays, 1);
  assert.equal(pool.queue.length, 0);
});
