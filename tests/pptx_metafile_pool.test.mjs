import assert from "node:assert/strict";
import test from "node:test";
import {MetafilePool} from "../src/shared/pptx-metafile-pool.mjs";

test("replay slots isolate deck cancellation, ignore late replies and honor promotion", async () => {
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
  assert.equal(workers.length, 2);
  const late = workers[0].onmessage;
  promoted.priority = 2;
  closing.abort();
  await Promise.all([a,c].map(p => assert.rejects(p, {name: "AbortError"})));
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[2].message.width, 5);
  late({data: {url: "stale"}});
  workers[2].onmessage({data: {url: "five"}});
  assert.equal(await e, "five");
  await Promise.resolve();
  assert.equal(workers[2].message.width, 4);
  workers[2].onmessage({data: {url: "four"}});
  workers[1].onmessage({data: {url: "two"}});
  assert.deepEqual(await Promise.all([b,d]), ["two","four"]);
  assert.deepEqual([...new Uint8Array(bytes)], [42]);
  assert.equal(pool.queue.length, 0);
  assert.ok(pool.slots.every(slot => !slot.job && !slot.worker.onmessage));
});

test("a raster worker crash is consumed locally and its slot can be reused", async () => {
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
  workers[0].onerror(event);
  assert.equal(event.defaultPrevented, true);
  await assert.rejects(failed, /worker failed/);
  assert.ok(workers[0].terminated);
  workers[1].onmessage({data: {url: "recovered"}});
  assert.equal(await queued, "recovered");
});

test("a null abort reason still terminates a running replay before reusing its slot", async () => {
  const workers = [];
  const pool = new MetafilePool(1, () => {
    const worker = {postMessage() {}, terminate() { this.terminated = true; }};
    workers.push(worker);
    return worker;
  });
  const controller = new AbortController();
  const cancelled = pool.render(new ArrayBuffer(1), 208, 156, {signal: controller.signal});
  const next = pool.render(new ArrayBuffer(1), 208, 156, {signal: new AbortController().signal});
  controller.abort(null);
  await cancelled.then(() => assert.fail("cancelled replay resolved"), reason => assert.equal(reason, null));
  assert.equal(workers[0].terminated, true);
  workers[1].onmessage({data: {url: null}});
  assert.equal(await next, null);
});
