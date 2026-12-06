import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { documentSlideAssets, openSlideWorker } from "../src/shared/pptx-slide-worker.mjs";

function workers(t, attach) {
  const instances = [];
  const ports = [];
  const original = globalThis.Worker;
  globalThis.Worker = class extends EventTarget {
    constructor() { super(); instances.push(this); }
    postMessage({port}) { ports.push(port); attach(port, instances.length); }
    terminate() { this.terminated = true; }
  };
  t.after(() => {
    for (const port of ports) port.close();
    if (original) globalThis.Worker = original;
    else delete globalThis.Worker;
    delete globalThis[Symbol.for("ems.pptx.slideWorker")];
  });
  return instances;
}

test("a failed channel handoff releases the listener and a fresh worker can open", t => {
  const instances = workers(t, (port, instance) => {
    if (instance === 1) throw new Error("worker unavailable");
    port.onmessage = ({data}) => port.postMessage({id: data.id, ready: true});
  });
  assert.throws(() => openSlideWorker(new Uint8Array(4), null, "thumbnail"), /worker unavailable/);
  assert.equal(getEventListeners(instances[0], "error").length, 0);
  assert.equal(instances[0].terminated, true);
  const replacement = openSlideWorker(new Uint8Array(4), null, "thumbnail");
  return replacement.ready.finally(() => replacement.dispose());
});

test("a lost session port immediately releases its reader and preserves the other deck", {timeout: 2000}, async t => {
  let connections = 0;
  const instances = workers(t, port => {
    const first = ++connections === 1;
    port.onmessage = ({data}) => {
      if (data.type === "open") port.postMessage({id: data.id, ready: true});
      if (data.type === "parse" && first) port.close();
      if (data.type === "parse" && !first) port.postMessage({id: data.id, loaded: {slide: {name: "live"}}});
    };
  });
  const first = openSlideWorker(new Uint8Array(4), null, "thumbnail");
  const second = openSlideWorker(new Uint8Array(4), null, "thumbnail");
  try {
    await Promise.all([first.ready, second.ready]);
    await assert.rejects(first.parse(0, 208), /closed/i);
    assert.equal((await second.parse(0, 208)).slide.name, "live");
    assert.equal(instances.length, 1);
    assert.equal(instances[0].terminated, undefined);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("disposing a document during an image request cancels its local fallback", async t => {
  const sent = Promise.withResolvers();
  workers(t, port => { port.onmessage = () => sent.resolve(); });
  const assets = documentSlideAssets();
  const read = assets.options.renderPicture(new Uint8Array(4), "image/png");
  await sent.promise;
  assets.dispose();
  await assert.rejects(read, {name: "AbortError"});
  await assert.rejects(assets.options.loadFontFields({}, ""), {name: "AbortError"});
});

test("a timeout wakes sibling requests and an old deck cannot retire the replacement worker", {timeout: 2000}, async t => {
  const sent = [Promise.withResolvers(), Promise.withResolvers()];
  let hung = 0;
  const instances = workers(t, (port, instance) => {
    port.onmessage = ({data}) => {
      if (data.type === "open") port.postMessage({id: data.id, ready: true});
      if (data.type === "parse") {
        if (instance === 1 && data.index === 1) sent[hung++].resolve();
        else port.postMessage({id: data.id, loaded: {slide: {instance}}});
      }
    };
  });
  t.mock.timers.enable({apis: ["setTimeout"]});
  const deck = () => openSlideWorker(new Uint8Array(4), null, "thumbnail");
  const first = deck(), second = deck();
  let next;
  try {
    await Promise.all([first.ready, second.ready]);
    await second.parse(0, 208);
    const stalled = assert.rejects(first.parse(1, 208), {name: "TimeoutError"});
    await sent[0].promise;
    t.mock.timers.tick(10_000);
    const sibling = assert.rejects(second.parse(1, 208), {name: "TimeoutError"});
    await sent[1].promise;
    t.mock.timers.tick(20_000);
    await Promise.all([stalled, sibling]);
    next = deck();
    await next.ready;
    first.dispose();
    second.retire();
    assert.equal(instances[0].terminated, undefined, "Previously published slides still have a lease");
    second.dispose();
    assert.equal(instances[0].terminated, true);
    assert.equal((await next.parse(0, 208)).slide.instance, 2);
  } finally {
    first.dispose(); second.dispose(); next?.dispose();
  }
});

test("concurrent range reads leave the archive's cached ArrayBuffer intact", async t => {
  const cached = Uint8Array.of(17, 42).buffer;
  const received = [];
  workers(t, port => {
    port.onmessage = ({data}) => {
      if (data.type !== "open") return;
      const range = data.port;
      range.onmessage = ({data: part}) => {
        received.push(part.bytes && [...part.bytes]);
        if (received.length === 2) {
          range.close();
          port.postMessage({id: data.id, ready: true});
        }
      };
      for (const id of [1, 2]) range.postMessage({id, name: "shared.emf"});
    };
  });
  const worker = openSlideWorker(undefined, {read: () => cached, parts: [], byteLength: 2}, "thumbnail");
  try {
    await worker.ready;
    assert.deepEqual(received, [[17, 42], [17, 42]]);
    assert.equal(cached.byteLength, 2);
  } finally {
    worker.dispose();
  }
});

test("archive read cancellation crosses the worker port distinctly from an I/O error", async t => {
  const replies = [];
  workers(t, port => {
    port.onmessage = ({data}) => {
      if (data.type !== "open") return;
      const range = data.port;
      range.onmessage = ({data: reply}) => {
        replies.push(reply);
        if (replies.length === 2) {
          range.close();
          port.postMessage({id: data.id, ready: true});
        }
      };
      range.postMessage({id: 1, name: "cancelled"});
      range.postMessage({id: 2, name: "failed"});
    };
  });
  const worker = openSlideWorker(undefined, {
    byteLength: 2, parts: [],
    read(name) {
      if (name === "cancelled") throw new DOMException("Cancelled", "AbortError");
      throw new Error("Read failed");
    },
  }, "playback");
  try {
    await worker.ready;
    assert.deepEqual(replies.map(({id, aborted}) => [id, aborted]), [[1, true], [2, false]]);
    assert.match(replies[1].error, /Read failed/);
  } finally {
    worker.dispose();
  }
});

for (const teardown of ["dispose", "lost session port"]) {
  test(`${teardown} cancels an active range transfer after worker startup`, {timeout: 2000}, async t => {
    const started = Promise.withResolvers();
    let session;
    workers(t, port => {
      session = port;
      port.onmessage = ({data}) => {
        if (data.type !== "open") return;
        port.postMessage({id: data.id, ready: true});
        data.port.postMessage({id: 1, name: "picture"});
        t.after(() => data.port.close());
      };
    });
    const deck = openSlideWorker(undefined, {
      byteLength: 1, parts: [],
      readForTransfer(_name, signal) {
        started.resolve(signal);
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
      },
    }, "playback");
    try {
      await deck.ready;
      const signal = await started.promise;
      const cancelled = new Promise(resolve => signal.addEventListener("abort", resolve, {once: true}));
      if (teardown === "dispose") deck.dispose();
      else session.close();
      await cancelled;
    } finally {
      deck.dispose();
    }
  });
}
