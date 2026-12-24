import assert from "node:assert/strict";
import test from "node:test";
import { RemoteRpcError } from "../src/main-process/remote_rpc_client.mjs";
import { RemoteService } from "../src/main-process/remote_service.mjs";

class FakeClient {
  constructor() {
    this.requestHandlers = new Map();
    this.notificationHandlers = new Map();
    this.exitListeners = [];
    this.calls = [];
    this.notifications = [];
    this.stopped = 0;
    this.closed = false;
    this.startResult = { pairUrl: "https://remote.ems.church/#pair=s.t", pairingExpiresAt: Date.now() + 60000, expiresAt: 999 };
    this.failStart = null;
  }
  setRequestHandler(method, fn) { this.requestHandlers.set(method, fn); }
  setNotificationHandler(method, fn) { this.notificationHandlers.set(method, fn); }
  onExit(fn) { this.exitListeners.push(fn); }
  async call(method, params = {}) {
    this.calls.push({ method, params });
    if (method === "remote.start") {
      if (this.failStart) throw this.failStart;
      return this.startResult;
    }
    if (method === "remote.createPairing") return { pairUrl: "https://remote.ems.church/#pair=s.t2", pairingExpiresAt: Date.now() + 60000 };
    return { ok: true };
  }
  notify(method, params) { this.notifications.push({ method, params }); return true; }
  async stop() { this.stopped += 1; }
  close() { this.closed = true; }
  // Test helpers.
  async fromSidecar(method, params) { return this.requestHandlers.get(method)(params); }
  note(method, params) { return this.notificationHandlers.get(method)(params); }
}

function rig(overrides = {}) {
  const client = new FakeClient();
  const sent = [];
  const timers = [];
  const service = new RemoteService({
    client,
    sendToRenderer: (channel, payload) => sent.push({ channel, payload }),
    getApiUrl: () => overrides.apiUrl ?? "",
    actionTimeoutMs: 50,
    restartBaseMs: 5,
    setTimer: overrides.fakeTimers ? (fn, ms) => { timers.push({ fn, ms }); return timers.length; } : setTimeout,
    clearTimer: overrides.fakeTimers ? () => {} : clearTimeout,
    ...overrides.options,
  });
  return { client, service, sent, timers };
}

const snapshot = (extra = {}) => ({
  items: [
    { id: "sec", kind: "section", name: "Worship", displayable: false },
    { id: "song1", kind: "song", name: "Amazing Grace", displayable: true },
    { id: "vid", kind: "other", name: "Video", displayable: false },
    { id: "verse", kind: "scripture", name: "John 3:16", displayable: true },
  ],
  selectedItemId: "song1",
  liveItemId: "",
  ...extra,
});

async function connectedRig(overrides) {
  const r = rig(overrides);
  await r.service.enable();
  r.service.publishState(snapshot());
  r.client.note("remote.pairingRequested", { deviceId: "dev1", name: "Pastor's phone", expiresAt: 1 });
  r.client.note("remote.devicesChanged", { devices: [{ deviceId: "dev1", name: "Pastor's phone", status: "approved", connected: false }] });
  r.client.note("remote.deviceConnected", { deviceId: "dev1", name: "Pastor's phone" });
  return r;
}

/** Auto-answers renderer requests like the real control window would. */
function answerRenderer(r, reply) {
  const original = r.service.sendToRenderer;
  r.service.sendToRenderer = (channel, payload) => {
    original(channel, payload);
    if (channel === "remote:request") queueMicrotask(() => r.service.handleRendererResponse({ requestId: payload.requestId, ...reply(payload) }));
  };
}

const rejects = (promise, remoteCode) => assert.rejects(promise, (error) => error instanceof RemoteRpcError && error.data?.remoteCode === remoteCode);

test("enable starts the sidecar session and exposes the pairing link only while on", async () => {
  const r = rig({ apiUrl: "https://example.test" });
  assert.equal(r.service.status().pairUrl, "");
  const status = await r.service.enable();
  assert.equal(status.state, "on");
  assert.match(status.pairUrl, /#pair=/);
  assert.deepEqual(r.client.calls[0], { method: "remote.start", params: { apiUrl: "https://example.test" } });
  await r.service.disable();
  assert.equal(r.service.status().pairUrl, "");
  assert.equal(r.service.status().state, "off");
  assert.equal(r.client.stopped >= 1, true);
  assert.deepEqual(r.client.calls.map((c) => c.method), ["remote.start", "remote.stop"]);
});

test("a resumed phone can reconnect before Electron receives its initial roster", async () => {
  const r = rig();
  const slot = "24ce90ab-b950-4264-8f12-e7ad65e007bb";
  r.client.call = async (method, params) => {
    assert.equal(method, "remote.start");
    assert.equal(params.resumeSlot, slot);
    r.client.note("remote.deviceConnected", { deviceId: "dev1" });
    return { ...r.client.startResult, resumed: true, remembered: true,
      devices: [{ deviceId: "dev1", status: "approved", connected: false }] };
  };
  const status = await r.service.enable(slot);
  assert.equal(status.devices[0].connected, true);
  r.service.close();
});

test("a failed start leaves remote access off with an operator-safe message", async () => {
  const r = rig();
  r.client.failStart = new RemoteRpcError(-32001, "could not create a pairing session: network error");
  const status = await r.service.enable();
  assert.equal(status.state, "error");
  assert.match(status.message, /pairing session/);
  assert.equal(r.client.stopped, 1, "the sidecar is released after a failed start");
  assert.equal(status.pairUrl, "");
});

test("pairing requests surface as pending devices and approval goes through the sidecar", async () => {
  const r = rig();
  await r.service.enable();
  r.client.note("remote.pairingRequested", { deviceId: "dev1", name: "Pastor's phone\u202e", expiresAt: 1 });
  const pending = r.service.status().devices;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, "pending");
  assert.equal(pending[0].name, "Pastor's phone");
  await r.service.approve("dev1");
  assert.deepEqual(r.client.calls.at(-1), { method: "remote.approveDevice", params: { deviceId: "dev1" } });
  await assert.rejects(r.service.approve("ghost"), /Unknown device/);
});

test("renderer snapshots are validated, versioned and forwarded to the sidecar", async () => {
  const r = rig();
  await r.service.enable();
  assert.equal(r.service.publishState({ items: [{ id: "../x", kind: "song", name: "n" }] }), false);
  assert.equal(r.client.notifications.length, 0);
  assert.equal(r.service.publishState(snapshot()), true);
  assert.equal(r.client.notifications.length, 1);
  assert.equal(r.client.notifications[0].method, "remote.updateState");
  assert.equal(r.client.notifications[0].params.scheduleRevision, 1);
  assert.equal(r.service.publishState(snapshot()), false, "identical snapshots are not re-sent");
  assert.equal(r.service.publishState(snapshot({ liveItemId: "song1" })), true);
  assert.equal(r.client.notifications.at(-1).params.stateRevision, 2);
  assert.equal(r.client.notifications.at(-1).params.scheduleRevision, 1);
});

test("snapshots are ignored while remote access is off", async () => {
  const r = rig();
  assert.equal(r.service.publishState(snapshot()), false);
  assert.equal(r.client.notifications.length, 0);
});

test("displaying a song asks the control renderer and returns confirmed state", async () => {
  const r = await connectedRig();
  answerRenderer(r, ({ action, itemId }) => {
    assert.equal(action, "display");
    assert.equal(itemId, "song1");
    return { ok: true, snapshot: snapshot({ liveItemId: "song1" }) };
  });
  const result = await r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 });
  assert.equal(result.liveItemId, "song1");
  assert.equal(result.selectedItemId, "song1");
  assert.ok(result.stateRevision >= 2);
});

test("selecting works for any item but display is refused for non song/scripture items", async () => {
  const r = await connectedRig();
  const requests = [];
  answerRenderer(r, (payload) => { requests.push(payload); return { ok: true, snapshot: snapshot({ selectedItemId: payload.itemId }) }; });
  const selected = await r.client.fromSidecar("schedule.selectItem", { deviceId: "dev1", itemId: "vid", scheduleRevision: 1 });
  assert.equal(selected.selectedItemId, "vid");
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "vid", scheduleRevision: 1 }), "not_displayable");
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "sec", scheduleRevision: 1 }), "not_displayable");
  assert.deepEqual(requests.map((q) => q.action), ["select"], "refused display requests never reach the renderer");
});

test("unauthorized, stale and unknown requests never reach the renderer", async () => {
  const r = await connectedRig();
  const seen = [];
  answerRenderer(r, (payload) => { seen.push(payload); return { ok: true }; });
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "stranger", itemId: "song1", scheduleRevision: 1 }), "unauthorized");
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 0 }), "stale_schedule");
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "ghost", scheduleRevision: 1 }), "not_found");
  await assert.rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "../..", scheduleRevision: 1 }), /invalid params/);
  await assert.rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: "1" }), /invalid params/);
  assert.equal(seen.length, 0);
});

test("a pending or disconnected device cannot act, and revocation takes effect immediately", async () => {
  const r = await connectedRig();
  answerRenderer(r, () => ({ ok: true, snapshot: snapshot({ liveItemId: "song1" }) }));
  r.client.note("remote.deviceDisconnected", { deviceId: "dev1" });
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 }), "unauthorized");
  r.client.note("remote.deviceConnected", { deviceId: "dev1" });
  await r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 });
  await r.service.revoke("dev1");
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 }), "unauthorized");
  assert.deepEqual(r.client.calls.at(-1), { method: "remote.revokeDevice", params: { deviceId: "dev1" } });
});

test("a delayed device snapshot cannot undo a local revoke awaiting its RPC reply", async () => {
  const r = await connectedRig();
  const reply = Promise.withResolvers();
  r.client.call = () => reply.promise;
  const revoking = r.service.revoke("dev1");
  try {
    r.client.note("remote.devicesChanged", { devices: [] });
    r.client.note("remote.devicesChanged", { devices: [{ deviceId: "dev1", status: "approved", connected: true }] });
    r.client.note("remote.deviceConnected", { deviceId: "dev1" });
    const [phone] = r.service.status().devices;
    assert.equal(phone.status, "revoking");
    assert.equal(phone.connected, false);
  } finally {
    reply.resolve({ ok: true });
    await revoking;
  }
});

test("a renderer failure is mapped to a stable remote code", async () => {
  const r = await connectedRig();
  answerRenderer(r, () => ({ ok: false, code: "something-weird" }));
  await rejects(r.client.fromSidecar("schedule.selectItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 }), "unavailable");
  const r2 = await connectedRig();
  answerRenderer(r2, () => ({ ok: false, code: "not_found" }));
  await rejects(r2.client.fromSidecar("schedule.selectItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 }), "not_found");
});

test("an unanswered display request reports a pending operator confirmation and frees the lock", async () => {
  const r = await connectedRig();
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 }), "confirmation_pending");
  answerRenderer(r, () => ({ ok: true, snapshot: snapshot({ liveItemId: "song1" }) }));
  const result = await r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 });
  assert.equal(result.liveItemId, "song1");
});

test("only one remote action runs at a time", async () => {
  const r = await connectedRig();
  const first = r.client.fromSidecar("schedule.selectItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 });
  await rejects(r.client.fromSidecar("schedule.selectItem", { deviceId: "dev1", itemId: "vid", scheduleRevision: 1 }), "busy");
  await rejects(first, "unavailable"); // times out with no renderer
});

test("late or forged renderer responses are ignored", async () => {
  const r = await connectedRig();
  assert.equal(r.service.handleRendererResponse({ requestId: 999, ok: true }), false);
  assert.equal(r.service.handleRendererResponse(null), false);
  assert.equal(r.service.handleRendererResponse({ requestId: "1", ok: true }), false);
});

test("requests are refused when remote access is off", async () => {
  const r = rig();
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "a", scheduleRevision: 1 }), "unavailable");
});

test("disable fails any in-flight renderer request and clears devices", async () => {
  const r = await connectedRig();
  const pending = r.client.fromSidecar("schedule.selectItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 });
  await r.service.disable();
  await rejects(pending, "unavailable");
  assert.equal(r.service.status().devices.length, 0);
});

test("a sidecar crash restarts with a fresh pairing session and bounded attempts", async () => {
  const r = rig({ options: { maxRestarts: 2 } });
  await r.service.enable();
  r.client.note("remote.pairingRequested", { deviceId: "dev1", name: "P", expiresAt: 1 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    r.client.exitListeners[0]({ expected: false });
    assert.equal(r.service.status().devices.length, 0, "devices must re-pair after a restart");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(r.service.status().state, "on");
  }
  assert.equal(r.client.calls.filter((c) => c.method === "remote.start").length, 3);
  r.client.exitListeners[0]({ expected: false });
  assert.equal(r.service.status().state, "error");
  assert.match(r.service.status().message, /Turn it on again/);
});

test("a restart that crashes during startup cannot reuse the previous session's healthy uptime", async () => {
  let now = 1;
  const r = rig({ fakeTimers: true, options: { maxRestarts: 1, now: () => now } });
  await r.service.enable();
  now += 61000;
  const crash = () => r.client.exitListeners[0]({ expected: false });
  crash();
  const call = r.client.call.bind(r.client);
  r.client.call = async () => { crash(); throw new Error("sidecar exited during startup"); };
  r.timers[0].fn();
  await r.service.operation;
  assert.equal(r.service.status().state, "error");
  assert.equal(r.timers.length, 1);

  r.client.call = call;
  await r.service.enable();
  crash();
  assert.equal(r.service.status().state, "starting");
  assert.equal(r.timers.length, 2);
  r.service.close();
});

test("an expected exit does not trigger a restart", async () => {
  const r = rig();
  await r.service.enable();
  r.client.exitListeners[0]({ expected: true });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(r.client.calls.filter((c) => c.method === "remote.start").length, 1);
});

test("the sidecar reporting an ended session moves the service to an error state", async () => {
  const r = rig();
  await r.service.enable();
  r.client.note("remote.statusChanged", { state: "error", message: "The remote session ended. Turn remote access on again." });
  assert.equal(r.service.status().state, "error");
  r.client.note("remote.statusChanged", { state: "stopped" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.client.stopped >= 1, true);
  assert.equal((await r.service.enable()).state, "on", "the operator can turn it back on");
});

test("an immediate retry waits for the expired sidecar to finish stopping", async () => {
  const r = rig();
  await r.service.enable();
  const stopped = Promise.withResolvers();
  r.client.stop = () => stopped.promise;
  r.client.note("remote.statusChanged", { state: "error" });
  r.client.note("remote.statusChanged", { state: "stopped" });
  const retry = r.service.enable();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.client.calls.length, 1);
  stopped.resolve();
  assert.equal((await retry).state, "on");
  assert.equal(r.client.calls.length, 2);
});

test("close releases the sidecar permanently and stops UI updates", async () => {
  const r = rig();
  await r.service.enable();
  const before = r.sent.length;
  r.service.close();
  assert.equal(r.client.closed, true);
  r.service.emitStatus();
  assert.equal(r.sent.length, before);
});

test("enable and disable are serialized", async () => {
  const r = rig();
  const results = await Promise.all([r.service.enable(), r.service.disable(), r.service.enable()]);
  assert.deepEqual(results.map((s) => s.state), ["on", "off", "on"]);
  assert.deepEqual(r.client.calls.filter((c) => c.method === "remote.start").length, 2);
});

test("stopping only ends the item that is live, and only songs and scripture", async () => {
  const r = await connectedRig();
  const requests = [];
  answerRenderer(r, (payload) => {
    requests.push(payload);
    return { ok: true, snapshot: snapshot({ liveItemId: payload.action === "stop" ? "" : payload.itemId }) };
  });
  // Nothing live: refused without bothering the renderer.
  await rejects(r.client.fromSidecar("presentation.stopItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 }), "not_live");
  assert.equal(requests.length, 0);

  await r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 });
  // A different item is not the live one.
  await rejects(r.client.fromSidecar("presentation.stopItem", { deviceId: "dev1", itemId: "verse", scheduleRevision: 1 }), "not_live");
  await rejects(r.client.fromSidecar("presentation.stopItem", { deviceId: "dev1", itemId: "vid", scheduleRevision: 1 }), "not_displayable");
  const stopped = await r.client.fromSidecar("presentation.stopItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 });
  assert.equal(stopped.liveItemId, "");
  assert.deepEqual(requests.map((q) => q.action), ["display", "stop"]);
});

test("a stop from an unknown or stale device is refused", async () => {
  const r = await connectedRig();
  await rejects(r.client.fromSidecar("presentation.stopItem", { deviceId: "stranger", itemId: "song1", scheduleRevision: 1 }), "unauthorized");
  await rejects(r.client.fromSidecar("presentation.stopItem", { deviceId: "dev1", itemId: "song1", scheduleRevision: 0 }), "stale_schedule");
});

// ---- Any playable item, thumbnails and the Bible tab ----------------------

const richSnapshot = (extra = {}) => ({
  items: [
    { id: "aud", kind: "audio", name: "Prelude", displayable: true },
    { id: "vid", kind: "video", name: "Welcome", displayable: true, source: "/media/welcome.mp4" },
    { id: "img", kind: "image", name: "Logo", displayable: true, source: "/media/logo.png" },
    { id: "ppt", kind: "slides", name: "Announcements", displayable: true },
    { id: "sec", kind: "section", name: "Worship", displayable: false },
    { id: "odd", kind: "other", name: "Mystery", displayable: true },
  ],
  selectedItemId: "",
  liveItemId: "",
  ...extra,
});

test("audio, video, image and slides can be shown and stopped; sections and unknown items cannot", async () => {
  const r = await connectedRig();
  r.service.publishState(richSnapshot());
  const rev = r.service.tracker.scheduleRevision;
  answerRenderer(r, (p) => ({ ok: true, snapshot: richSnapshot({ liveItemId: p.action === "display" ? p.itemId : "" }) }));
  for (const itemId of ["aud", "vid", "img", "ppt"]) {
    const shown = await r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId, scheduleRevision: rev });
    assert.equal(shown.liveItemId, itemId);
  }
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "sec", scheduleRevision: rev }), "not_displayable");
  await rejects(r.client.fromSidecar("presentation.displayItem", { deviceId: "dev1", itemId: "odd", scheduleRevision: rev }), "not_displayable");
  r.service.publishState(richSnapshot({ liveItemId: "aud" }));
  const stopped = await r.client.fromSidecar("presentation.stopItem", { deviceId: "dev1", itemId: "aud", scheduleRevision: rev });
  assert.equal(stopped.liveItemId, "");
});

test("main supplies a private poster source only for approved scheduled items", async () => {
  const requested = [];
  const poster = { sourcePath: "/media/welcome.mp4", imagePath: "/poster.png", version: "10:20" };
  const r = await connectedRig({
    options: { thumbnails: { get: async (source) => { requested.push(source); return poster; } } },
  });
  r.service.publishState(richSnapshot());
  const item = r.service.tracker.item("vid");
  assert.match(item.thumb, /^[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(r.service.tracker.toRpc()).includes("/media"), false, "paths stay out of the public schedule");
  const out = await r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "vid" });
  assert.deepEqual(requested, [{ kind: "video", path: "/media/welcome.mp4" }]);
  assert.deepEqual(out, { thumb: item.thumb, ...poster });
  await rejects(r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "aud" }), "not_found");
  await rejects(r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "gone" }), "not_found");
  await rejects(r.client.fromSidecar("schedule.thumbnail", { deviceId: "nobody", itemId: "vid" }), "unauthorized");
  await assert.rejects(r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "../x" }), (e) => e.code === -32602);
});

test("a failed or missing source or inline image data is rejected", async () => {
  for (const get of [async () => null, async () => { throw new Error("ffmpeg"); }, async () => ({ data: Buffer.alloc(30 * 1024, 1) })]) {
    const r = await connectedRig({ options: { thumbnails: { get } } });
    r.service.publishState(richSnapshot());
    await rejects(r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "img" }), "not_found");
  }
});

test("four thumbnail sources can be resolved at once and a fifth is busy", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const r = await connectedRig({ options: { thumbnails: { get: async () => { await gate; return { sourcePath: "/a", imagePath: "/b", version: "1:2" }; } } } });
  r.service.publishState(richSnapshot());
  const reads = ["vid", "img", "vid", "img"].map(itemId =>
    r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId }));
  await rejects(r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "vid" }), "busy");
  release();
  await Promise.all(reads);
});

test("Bible lookups are validated, forwarded to the renderer and the answers sanitized", async () => {
  const r = await connectedRig();
  const seen = [];
  answerRenderer(r, (p) => {
    seen.push(p);
    if (p.action === "bible.versions") return { ok: true, data: { versions: [{ abbreviation: "KJV", version: "King James" }] } };
    if (p.action === "bible.books") return { ok: true, data: { books: [{ name: "John", chapters: 21 }, { name: "<b>", chapters: 3 }] } };
    return { ok: true, data: { verses: [{ n: 16, text: "For God so loved the world" }], credit: "PD" } };
  });
  const versions = await r.client.fromSidecar("bible.query", { deviceId: "dev1", op: "versions" });
  assert.deepEqual(versions, { op: "versions", data: { versions: [{ id: "KJV", name: "King James" }] } });
  const books = await r.client.fromSidecar("bible.query", { deviceId: "dev1", op: "books", version: "KJV" });
  assert.deepEqual(books.data.books, [{ name: "John", abbreviation: "", chapters: 21 }]);
  const chapter = await r.client.fromSidecar("bible.query", { deviceId: "dev1", op: "chapter", version: "KJV", book: "John", chapter: 3 });
  assert.equal(chapter.data.verses[0].n, 16);
  assert.deepEqual(seen.map((p) => p.action), ["bible.versions", "bible.books", "bible.chapter"]);
  assert.equal(seen[2].book, "John");
  assert.equal("deviceId" in seen[2], false, "the renderer is not told which phone asked");

  for (const bad of [
    { op: "present", version: "KJV", book: "John", chapter: 3, verses: [16] },
    { op: "books", version: "../x" },
    { op: "chapter", version: "KJV", book: "John", chapter: 999 },
    { op: "nope" },
  ]) {
    await assert.rejects(r.client.fromSidecar("bible.query", { deviceId: "dev1", ...bad }), (e) => e.code === -32602);
  }
  await rejects(r.client.fromSidecar("bible.query", { deviceId: "nobody", op: "versions" }), "unauthorized");
});

test("Bible purge cancels pending queries and replaces cached remote snapshots and live slides", async () => {
  const r = await connectedRig();
  const scripture = { source: "schedule", itemId: "verse", reference: "John 3:16", version: "TEST",
    text: "private fixture", index: 0, count: 1, canPrev: false, canNext: false };
  const items = snapshot().items;
  items.at(-1).text = scripture.text;
  r.service.publishState(snapshot({ items, liveItemId: "verse", scripture, slides: { ...scripture, kind: "scripture" } }));
  assert.match(JSON.stringify(r.service.tracker), /private fixture/);
  const pending = r.client.fromSidecar("bible.query", { deviceId: "dev1", op: "versions" });
  const requestId = r.sent.at(-1).payload.requestId;
  r.service.purgeBible();
  await rejects(pending, "unavailable");
  assert.equal(r.service.handleRendererResponse({ requestId, ok: true, data: { text: scripture.text } }), false);
  assert.doesNotMatch(JSON.stringify(r.service.tracker), /private fixture/);
  const update = r.client.notifications.at(-1).params;
  assert.equal(update.purgeBible, true);
  assert.equal(update.items.at(-1).name, scripture.reference);
  assert.equal(update.scripture, null);
  assert.equal(update.slides, null);
  assert.equal(update.liveItemId, "");
  assert.equal(update.items[1].name, "Amazing Grace");
});

test("a renderer reply cannot outlive a purge or device disconnection before RPC delivery", async () => {
  for (const [method, request, data] of [
    ["bible.query", { op: "chapter", version: "KJV", book: "John", chapter: 3 },
      { verses: [{ n: 16, text: "fixture" }] }],
    ["slides.query", { op: "list", itemId: "verse" },
      { kind: "scripture", itemId: "verse", count: 1, slides: [{ index: 0, text: "fixture" }] }],
  ]) {
    for (const purge of [true, false]) {
      const r = await connectedRig();
      const pending = r.client.fromSidecar(method, { deviceId: "dev1", ...request });
      const requestId = r.sent.at(-1).payload.requestId;
      assert.ok(r.service.handleRendererResponse({ requestId, ok: true, data }));
      if (purge) r.service.purgeBible();
      else r.client.note("remote.deviceDisconnected", { deviceId: "dev1" });
      await rejects(pending, purge ? "unavailable" : "unauthorized");
    }
  }
});

test("a slide list read cannot cross a schedule revision", async () => {
  const r = await connectedRig();
  const pending = r.client.fromSidecar("slides.query", { deviceId: "dev1", op: "list", itemId: "verse" });
  const requestId = r.sent.at(-1).payload.requestId;
  const replacement = snapshot();
  replacement.items.at(-1).name = "Genesis 1:1";
  r.service.publishState(replacement);
  assert.ok(r.service.handleRendererResponse({ requestId, ok: true, data: {
    kind: "scripture", itemId: "verse", count: 1, slides: [{ index: 0, text: "old passage" }],
  } }));
  await rejects(pending, "stale_schedule");
});

test("Bible lookups the renderer cannot answer surface as unavailable or not found", async () => {
  const r = await connectedRig();
  answerRenderer(r, () => ({ ok: false, code: "unavailable" }));
  await rejects(r.client.fromSidecar("bible.query", { deviceId: "dev1", op: "versions" }), "unavailable");
  const empty = await connectedRig();
  answerRenderer(empty, () => ({ ok: true, data: { books: [] } }));
  await rejects(empty.client.fromSidecar("bible.query", { deviceId: "dev1", op: "books", version: "KJV" }), "not_found");
});

test("presenting a passage asks the renderer and returns the confirmed state", async () => {
  const r = await connectedRig();
  const live = { source: "bible", itemId: "", reference: "John 3:16", version: "KJV", text: "For God", index: 0, count: 1, canPrev: true, canNext: true };
  let asked;
  answerRenderer(r, (p) => { asked = p; return { ok: true, snapshot: snapshot({ scripture: live }) }; });
  const out = await r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "present", version: "KJV", book: "John", chapter: 3, verses: [17, 16] });
  assert.equal(asked.action, "bible.present");
  assert.deepEqual(asked.verses, [16, 17]);
  assert.equal(out.stateRevision, r.service.tracker.stateRevision);
  assert.equal(r.service.tracker.scripture.reference, "John 3:16");
  const rpc = r.client.notifications.filter((n) => n.method === "remote.updateState").pop().params;
  assert.equal(rpc.scripture.text, "For God");
});

test("stepping only works on the scripture the phone saw, within its limits", async () => {
  const r = await connectedRig();
  const schedule = { source: "schedule", itemId: "verse", reference: "John 3:16", version: "KJV", text: "t", index: 1, count: 3, canPrev: true, canNext: false };
  r.service.publishState(snapshot({ liveItemId: "verse", scripture: schedule }));
  let asked;
  answerRenderer(r, (p) => { asked = p; return { ok: true, snapshot: snapshot({ liveItemId: "verse", scripture: { ...schedule, index: 0, canPrev: false, canNext: true } }) }; });
  await rejects(r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "step", direction: 1, itemId: "verse" }), "no_more");
  await rejects(r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "step", direction: -1, itemId: "other" }), "not_live");
  await rejects(r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "step", direction: -1 }), "not_live");
  await rejects(r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "stop" }), "not_live");
  assert.equal(asked, undefined, "none of the refused requests reached the renderer");
  await r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "step", direction: -1, itemId: "verse" });
  assert.deepEqual([asked.action, asked.direction, asked.itemId], ["bible.step", -1, "verse"]);

  const none = await connectedRig();
  await rejects(none.client.fromSidecar("bible.act", { deviceId: "dev1", op: "step", direction: 1 }), "not_live");
});

test("a Bible-tab passage can be stopped, and only one change runs at a time", async () => {
  const r = await connectedRig();
  const live = { source: "bible", itemId: "", reference: "John 3:16", version: "KJV", text: "t", index: 0, count: 1, canPrev: true, canNext: true };
  r.service.publishState(snapshot({ scripture: live }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const original = r.service.sendToRenderer;
  r.service.sendToRenderer = (channel, payload) => {
    original(channel, payload);
    if (channel === "remote:request") gate.then(() => r.service.handleRendererResponse({ requestId: payload.requestId, ok: true, snapshot: snapshot() }));
  };
  const stop = r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "stop" });
  await rejects(r.client.fromSidecar("bible.act", { deviceId: "dev1", op: "step", direction: 1 }), "busy");
  release();
  await stop;
  assert.equal(r.service.tracker.scripture, null);
});

test("slides.query lists slides for a schedule or live item and sanitizes them", async () => {
  const r = await connectedRig();
  let asked;
  answerRenderer(r, (p) => {
    asked = p;
    return {
      ok: true,
      data: {
        itemId: "song1",
        kind: "song",
        title: "Grace\u0007",
        activeIndex: 1,
        slides: [
          { index: 0, label: "Verse 1", kind: "verse", text: "Amazing grace" },
          { index: 1, label: "Chorus", kind: "chorus", text: "My chains\r\nare gone" },
        ],
      },
    };
  });
  const res = await r.client.fromSidecar("slides.query", { deviceId: "dev1", op: "list", itemId: "song1" });
  assert.equal(asked.action, "slides.list");
  assert.equal(asked.itemId, "song1");
  assert.equal(res.op, "list");
  assert.equal(res.data.title, "Grace");
  assert.equal(res.data.slides[1].text, "My chains\nare gone");

  await rejects(r.client.fromSidecar("slides.query", { deviceId: "dev1", op: "list", itemId: "ghost" }), "not_found");
  await assert.rejects(r.client.fromSidecar("slides.query", { deviceId: "dev1", op: "drop" }), /invalid params/);
});

test("slides.act steps live slides and selects slides on live or scheduled items", async () => {
  const r = await connectedRig();
  const liveSlides = {
    source: "schedule",
    itemId: "song1",
    kind: "song",
    title: "Grace",
    label: "Verse 1",
    text: "Amazing grace",
    index: 0,
    count: 3,
    canPrev: false,
    canNext: true,
  };
  r.service.publishState(snapshot({ liveItemId: "song1", slides: liveSlides }));
  const requests = [];
  answerRenderer(r, (p) => {
    requests.push(p);
    if (p.action === "slides.step") {
      return { ok: true, slideState: { slides: { ...liveSlides, index: 1, canPrev: true }, scripture: null } };
    }
    return {
      ok: true,
      snapshot: snapshot({
        liveItemId: "song1",
        slides: { ...liveSlides, index: p.index ?? 1, canPrev: true, canNext: true },
      }),
    };
  });

  // Bounds / mismatch checks before hitting renderer:
  await rejects(r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "step", direction: -1, itemId: "song1" }), "no_more");
  await rejects(r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "step", direction: 1, itemId: "verse" }), "not_live");
  await rejects(r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "select", index: 5, itemId: "song1" }), "no_more");
  assert.equal(requests.length, 0);

  // Step forward & select slide on live item:
  const scheduleRevision = r.service.tracker.scheduleRevision;
  await r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "step", direction: 1, itemId: "song1" });
  assert.equal(r.service.tracker.slides.index, 1);
  const update = r.client.notifications.at(-1).params;
  assert.equal(update.stateOnly, true);
  assert.equal(Object.hasOwn(update, "items"), false);
  assert.equal(update.stateRevision, r.service.tracker.stateRevision);
  assert.equal(r.service.tracker.scheduleRevision, scheduleRevision);
  assert.equal(r.service.tracker.item("song1").name, "Amazing Grace");
  await r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "select", index: 2, itemId: "song1" });
  assert.deepEqual(requests.map((q) => [q.action, q.direction ?? q.index, q.isLive ?? null]), [
    ["slides.step", 1, null],
    ["slides.select", 2, true],
  ]);

  // Select slide on a non-live scheduled item (validates scheduleRevision & displayable):
  const rev = r.service.tracker.scheduleRevision;
  await rejects(r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "select", index: 0, itemId: "verse", scheduleRevision: rev - 1 }), "stale_schedule");
  await rejects(r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "select", index: 0, itemId: "sec", scheduleRevision: rev }), "not_displayable");
  await r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "select", index: 1, itemId: "verse", scheduleRevision: rev });
  assert.deepEqual(requests.at(-1), {
    requestId: requests.at(-1).requestId,
    action: "slides.select",
    itemId: "verse",
    index: 1,
    isLive: false,
  });
});

test("thumbnail timeouts retain capacity limits until the renders finish", async () => {
  const render = Promise.withResolvers();
  const r = await connectedRig({ fakeTimers: true, options: { thumbnails: { get: () => render.promise } } });
  r.service.publishState(richSnapshot());
  const get = () => r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "img" });
  const reads = Array.from({ length: 4 }, () => rejects(get(), "busy"));
  for (const timer of r.timers) timer.fn();
  await Promise.all(reads);
  await rejects(get(), "busy");
  render.resolve({ sourcePath: "/a", imagePath: "/b", version: "1:2" });
  await new Promise(setImmediate);
  assert.equal((await get()).imagePath, "/b");
});

test("an in-flight thumbnail cannot return an item that was replaced", async () => {
  const render = Promise.withResolvers();
  const r = await connectedRig({ options: { thumbnails: { get: () => render.promise } } });
  r.service.publishState(richSnapshot());
  const reply = r.client.fromSidecar("schedule.thumbnail", { deviceId: "dev1", itemId: "img" });
  const replacement = richSnapshot();
  replacement.items.find((item) => item.id === "img").source = "/media/new.png";
  r.service.publishState(replacement);
  render.resolve({ sourcePath: "/a", imagePath: "/b", version: "1:2" });
  await rejects(reply, "not_found");
});

test("sidecar pairing changes clear and update the displayed link", async () => {
  const r = rig({ fakeTimers: true });
  await r.service.enable();
  assert.equal(r.timers.length, 0);
  r.client.note("remote.pairingChanged", { pairUrl: "", pairingExpiresAt: r.client.startResult.pairingExpiresAt });
  assert.equal(r.sent.at(-1).payload.pairUrl, "");
  assert.equal(r.sent.at(-1).payload.pairingExpiresAt, 0);
  const fresh = { pairUrl: "fresh", pairingExpiresAt: Date.now() + 60000 };
  r.client.note("remote.pairingChanged", fresh);
  assert.equal(r.sent.at(-1).payload.pairUrl, "fresh");
  await r.service.newPairing();
  assert.deepEqual(r.client.calls.at(-1).params, { pairingExpiresAt: fresh.pairingExpiresAt });
  await r.service.disable();
  r.client.note("remote.pairingChanged", fresh);
  assert.equal(r.service.status().pairUrl, "");
});

test("a renewal received during startup supersedes the initial QR link", async () => {
  const r = rig();
  const fresh = { pairUrl: "fresh", pairingExpiresAt: Date.now() + 60000 };
  r.client.call = async () => {
    r.client.note("remote.pairingChanged", fresh);
    return r.client.startResult;
  };
  assert.equal((await r.service.enable()).pairUrl, "fresh");
  r.service.close();
});

test("a rotation finishing after disable cannot replace the next session's link", async () => {
  const r = rig();
  await r.service.enable();
  const response = Promise.withResolvers();
  const original = r.client.call.bind(r.client);
  r.client.call = (method, ...args) => method === "remote.createPairing" ? response.promise : original(method, ...args);
  const rotation = r.service.newPairing();
  await r.service.disable();
  const current = await r.service.enable();
  response.resolve({ pairUrl: "stale", pairingExpiresAt: Date.now() + 60000 });
  await rotation;
  assert.equal(r.service.status().pairUrl, current.pairUrl);
  r.service.close();
});

test("quit during startup discards the late pairing link and refresh timer", async () => {
  const r = rig({ fakeTimers: true });
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  r.client.call = () => { started.resolve(); return reply.promise; };
  const enabling = r.service.enable();
  await started.promise;
  r.service.close();
  reply.resolve(r.client.startResult);
  const status = await enabling;
  assert.equal(status.state, "off");
  assert.equal(status.pairUrl, "");
  assert.equal(r.timers.length, 0);
});

test("a failed start from an exited sidecar leaves its scheduled restart intact", async () => {
  const r = rig({ fakeTimers: true });
  const reply = Promise.withResolvers();
  const started = Promise.withResolvers();
  const call = r.client.call.bind(r.client);
  r.client.call = () => { started.resolve(); return reply.promise; };
  const enabling = r.service.enable();
  await started.promise;
  r.client.exitListeners[0]({ expected: false });
  reply.reject(new Error("sidecar exited"));
  assert.equal((await enabling).state, "starting");
  r.client.call = call;
  r.timers[0].fn();
  await r.service.operation;
  assert.equal(r.service.status().state, "on");
  r.service.close();
});

test("a session ending before its start reply leaves no pairing refresh running", async () => {
  const r = rig({ fakeTimers: true });
  r.client.call = async () => {
    r.client.note("remote.statusChanged", { state: "error", message: "Session expired." });
    r.client.note("remote.statusChanged", { state: "stopped" });
    return r.client.startResult;
  };
  const status = await r.service.enable();
  assert.equal(status.state, "error");
  assert.equal(status.pairUrl, "");
  assert.equal(r.timers.length, 0);
  await r.service.operation;
  assert.equal(r.client.stopped, 1);
});

test("presentation-only publications preserve schedule items, sources and revision across selection and Stop", async () => {
  const r = await connectedRig();
  const { tracker } = r.service;
  const { items, sources, scheduleRevision, stateRevision } = tracker;
  const state = { stateOnly: true, selectedItemId: "verse", liveItemId: "verse", slides: null, scripture: null };
  assert.equal(r.service.publishState(state), true);
  assert.equal(r.service.publishState(state), false);
  assert.equal(r.service.publishState({ ...state, liveItemId: "" }), true);
  assert.equal(tracker.items, items);
  assert.equal(tracker.sources, sources);
  assert.equal(tracker.scheduleRevision, scheduleRevision);
  assert.equal(tracker.stateRevision, stateRevision + 2);
  assert.equal(tracker.selectedItemId, "verse");
  assert.equal(tracker.liveItemId, "");
  assert.equal(Object.hasOwn(r.client.notifications.at(-1).params, "items"), false);
});

test("compact action replies apply before acknowledgement and keep private thumbnail sources", async () => {
  const r = await connectedRig();
  r.service.publishState(richSnapshot());
  const tracker = r.service.tracker;
  const { scheduleRevision, items, sources } = tracker;
  const request = { deviceId: "dev1", itemId: "aud", scheduleRevision };
  answerRenderer(r, ({ action }) => ({
    ok: true,
    snapshot: {
      stateOnly: true, selectedItemId: "aud", liveItemId: action === "display" ? "aud" : "",
      slides: null, scripture: null,
    },
  }));
  for (const method of ["schedule.selectItem", "presentation.displayItem", "presentation.stopItem"]) {
    const before = tracker.stateRevision;
    const result = await r.client.fromSidecar(method, request);
    assert.equal(result.selectedItemId, "aud");
    assert.equal(result.liveItemId, method === "presentation.displayItem" ? "aud" : "");
    assert.equal(result.stateRevision, before + 1);
    const { params } = r.client.notifications.at(-1);
    assert.equal(params.stateOnly, true);
    assert.equal(params.scheduleRevision, scheduleRevision);
    assert.equal(Object.hasOwn(params, "items"), false);
    assert.equal(tracker.items, items);
    assert.equal(tracker.sources, sources);
  }
});

test("an expired slide reply cannot overwrite a newer presentation", async () => {
  const r = await connectedRig({ fakeTimers: true });
  const slides = {
    source: "schedule", kind: "song", itemId: "song1", title: "Grace",
    index: 0, count: 4, canPrev: false, canNext: true,
  };
  r.service.publishState(snapshot({ liveItemId: "song1", slides }));
  const action = r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "step", direction: 1, itemId: "song1" });
  const { requestId } = r.sent.at(-1).payload;
  r.timers.at(-1).fn();
  await rejects(action, "unavailable");
  r.service.publishState(snapshot({ liveItemId: "song1", slides: { ...slides, index: 2 } }));
  const revision = r.service.tracker.stateRevision;
  assert.equal(r.service.handleRendererResponse({
    requestId, ok: true, slideState: { slides: { ...slides, index: 1 }, scripture: null },
  }), false);
  assert.equal(r.service.tracker.slides.index, 2);
  assert.equal(r.service.tracker.stateRevision, revision);
});

test("disable releases the cached schedule and its private thumbnail sources", async () => {
  const r = await connectedRig();
  r.service.publishState(richSnapshot());
  await r.service.disable();
  assert.equal(r.service.tracker.hasState, false);
  assert.equal(r.service.tracker.sources.size, 0);
});

test("a sidecar thumbnail miss resolves only the scheduled source and returns its version", async () => {
  const calls = [];
  const r = await connectedRig({ options: { thumbnails: {
    async get(source) {
      calls.push(source.path);
      return {
        sourcePath: source.path, version: "123:456",
        imagePath: "/posters/generated.png",
      };
    },
  } } });
  r.service.publishState(richSnapshot());
  const params = { deviceId: "dev1", itemId: "vid", sourcePath: "/unrelated-file.png" };
  const token = r.service.tracker.item("vid").thumb;
  assert.deepEqual(await r.client.fromSidecar("schedule.thumbnail", params), {
    thumb: token, imagePath: "/posters/generated.png", sourcePath: "/media/welcome.mp4", version: "123:456",
  });
  assert.deepEqual(calls, ["/media/welcome.mp4"]);
});

test("supervised restart waits for the failed process even after backoff expires", async () => {
  const r = await connectedRig({ fakeTimers: true });
  const child = Promise.withResolvers();
  r.client.exitListeners[0]({ expected: false, exited: child.promise });
  r.timers.at(-1).fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.client.calls.length, 1);
  child.resolve();
  await r.service.operation;
  assert.equal(r.client.calls.length, 2);
  assert.equal(r.service.status().state, "on");
  r.service.close();
});

test("recovering from degraded status clears the unreachable message and notifies the renderer", async () => {
  const r = rig();
  await r.service.enable();
  const sentBefore = r.sent.length;
  r.client.note("remote.statusChanged", { state: "degraded", message: "Cannot reach the remote service. Retrying." });
  assert.equal(r.service.status().message, "Cannot reach the remote service. Retrying.");
  assert.equal(r.sent.length, sentBefore + 1);
  assert.equal(r.sent.at(-1).payload.message, "Cannot reach the remote service. Retrying.");

  r.client.note("remote.statusChanged", { state: "running" });
  assert.equal(r.service.status().state, "on");
  assert.equal(r.service.status().message, "");
  assert.equal(r.sent.length, sentBefore + 2);
  assert.equal(r.sent.at(-1).payload.message, "");

  // Steady-state running notification without a prior degraded state does not emit noise.
  r.client.note("remote.statusChanged", { state: "running" });
  assert.equal(r.sent.length, sentBefore + 2);
  r.service.close();
});

test("running status preserves secure storage warning across startup and outage recovery", async () => {
  const r = rig();
  const slot = "24ce90ab-b950-4264-8f12-e7ad65e007bb";
  r.client.call = async (method) => {
    assert.equal(method, "remote.start");
    r.client.note("remote.statusChanged", { state: "running" });
    return { ...r.client.startResult, remembered: false, devices: [] };
  };
  const status = await r.service.enable(slot);
  const warning = "Remote access is on. Secure storage is unavailable. Phones will need to pair again after restart.";
  assert.equal(status.message, warning);

  r.client.note("remote.statusChanged", { state: "degraded", message: "Cannot reach the remote service. Retrying." });
  assert.equal(r.service.status().message, "Cannot reach the remote service. Retrying.");

  r.client.note("remote.statusChanged", { state: "running" });
  assert.equal(r.service.status().message, warning);
  r.service.close();
});

test("PowerPoint requests return approved metadata without inline bytes", async () => {
  const { createRemoteThumbnailService } = await import("../src/main-process/remote_thumbnails.mjs");
  const thumbnails = createRemoteThumbnailService({
    resolveLocalPath: path => path,
    stat: async () => ({ isFile: () => true, size: 20n, mtimeNs: 10n }),
  });
  const r = await connectedRig({ options: { thumbnails } });
  const deck = { id: "deck", kind: "slides", source: "/media/show.pptx", name: "Show", displayable: true };
  r.service.publishState(snapshot({ items: [deck], selectedItemId: "deck" }));
  const req = { deviceId: "dev1", itemId: "deck", index: 1, sourcePath: "/other.pptx" };
  const result = await r.client.fromSidecar("schedule.thumbnail", req);
  assert.deepEqual(result, {
    thumb: r.service.tracker.item("deck").thumb, slideSource: true, sourcePath: deck.source, version: "10:20",
  });
  await assert.rejects(r.client.fromSidecar("schedule.thumbnail", { ...req, index: 200 }),
    (err) => err.code === -32602);
});

test("a stale compact reply cannot acknowledge a command or overwrite a newer schedule", async () => {
  const r = await connectedRig();
  const request = { deviceId: "dev1", itemId: "song1", scheduleRevision: 1 };
  const command = r.client.fromSidecar("schedule.selectItem", request);
  const { requestId } = r.sent.at(-1).payload;
  const next = snapshot({ selectedItemId: "verse" });
  next.items = next.items.filter(item => item.id !== request.itemId);
  r.service.publishState(next);
  const revision = r.service.tracker.stateRevision;
  const state = { stateOnly: true, selectedItemId: "song1", liveItemId: "", slides: null, scripture: null };
  r.service.handleRendererResponse({ requestId, ok: true, snapshot: state });
  await rejects(command, "stale_schedule");
  assert.equal(r.service.tracker.stateRevision, revision);
  assert.equal(r.service.tracker.selectedItemId, "verse");

  // An already-applied, valid selection still succeeds without a new revision.
  answerRenderer(r, () => ({ ok: true, snapshot: { ...state, selectedItemId: "verse" } }));
  const reply = await r.client.fromSidecar("schedule.selectItem", { ...request, itemId: "verse", scheduleRevision: 2 });
  assert.equal(reply.stateRevision, revision);
});

test("invalid compact responses cannot clear live state or acknowledge commands", async () => {
  const r = await connectedRig();
  r.service.publishState(snapshot({ liveItemId: "song1" }));
  const revision = r.service.tracker.stateRevision;
  const state = { stateOnly: true, selectedItemId: "verse", liveItemId: "song1", slides: null, scripture: null };
  let reply;
  answerRenderer(r, () => ({ ok: true, snapshot: reply }));
  for (reply of [null, { stateOnly: true }, { ...state, liveItemId: "missing" },
      { ...state, scripture: { source: "schedule", itemId: "missing", text: "wrong" } }]) {
    await rejects(r.client.fromSidecar("schedule.selectItem", {
      deviceId: "dev1", itemId: "verse", scheduleRevision: 1,
    }), "unavailable");
    assert.equal(r.service.tracker.stateRevision, revision);
    assert.equal(r.service.tracker.liveItemId, "song1");
  }
});

test("incomplete Scripture reads fail explicitly across the remote RPC boundary", async () => {
  const r = await connectedRig();
  answerRenderer(r, ({ action }) => ({ ok: true, data: action === "bible.chapter"
    ? { verses: [{ n: 1, text: "words" }, { n: 2, text: "語".repeat(100000) }] }
    : { kind: "scripture", count: 2, slides: [{ index: 0, text: "words" }] },
  }));
  await rejects(r.client.fromSidecar("bible.query", {
    deviceId: "dev1", op: "chapter", version: "KJV", book: "John", chapter: 3,
  }), "scripture_unavailable");
  await rejects(r.client.fromSidecar("slides.query", { deviceId: "dev1", op: "list", itemId: "verse" }), "scripture_unavailable");
});

test("remote Scripture browsing, slide lists, and live views report FUMS usage without exposing metadata", async () => {
  const usage = [];
  const r = await connectedRig({ options: { onBibleUsage: (event) => usage.push(event) } });
  const version = "apibible.a556c5305ee15c3f-01";
  const chapterUsage = { version, viewId: "view-chapter-1", reference: "John 3" };
  const slidesUsage = { version, viewId: "view-slides-1", reference: "John 3:16" };
  const liveUsage = { version, viewId: "view-live-1", reference: "John 3:16" };

  let onRequest = ({ action }) => {
    if (action === "bible.chapter") {
      return {
        ok: true,
        data: { verses: [{ n: 16, text: "For God so loved the world" }], credit: "CSB © Holman", usage: chapterUsage },
      };
    }
    if (action === "slides.list") {
      return {
        ok: true,
        data: {
          kind: "scripture",
          title: "John 3:16",
          credit: "CSB © Holman",
          count: 1,
          slides: [{ index: 0, label: "John 3:16", text: "For God so loved the world" }],
          usage: slidesUsage,
        },
      };
    }
    return { ok: true };
  };
  answerRenderer(r, (payload) => onRequest(payload));

  // remote-browse reports usage and strips internal usage metadata from the response.
  const chapter = await r.client.fromSidecar("bible.query", {
    deviceId: "dev1", op: "chapter", version, book: "John", chapter: 3,
  });
  assert.equal("usage" in chapter.data, false);
  assert.deepEqual(usage.at(-1), {
    version, viewId: "view-chapter-1", displayKind: "remote-browse", reference: "dev1:John 3",
  });

  // remote-slides reports usage and strips internal usage metadata from the response.
  const slides = await r.client.fromSidecar("slides.query", { deviceId: "dev1", op: "list", itemId: "verse" });
  assert.equal("usage" in slides.data, false);
  assert.deepEqual(usage.at(-1), {
    version, viewId: "view-slides-1", displayKind: "remote-slides", reference: "dev1:John 3:16",
  });

  // remote-live reports once per connected approved phone and strips usage from toRpc().
  const scripture = {
    source: "schedule",
    itemId: "verse",
    reference: "John 3:16",
    version: "CSB",
    text: "For God so loved the world",
    credit: "CSB © Holman",
    index: 0,
    count: 1,
    canPrev: false,
    canNext: false,
    usage: liveUsage,
  };
  r.service.publishState(snapshot({ liveItemId: "verse", scripture }));
  assert.equal("usage" in r.client.notifications.at(-1).params.scripture, false);
  assert.deepEqual(usage.at(-1), {
    version, viewId: "view-live-1", displayKind: "remote-live", reference: "dev1:John 3:16",
  });
  const countAfterFirst = usage.length;
  // Repeat publish for same device/view does not double count.
  r.service.publishState(snapshot({ liveItemId: "verse", scripture }));
  assert.equal(usage.length, countAfterFirst);

  // Late-connecting second approved device receives its own remote-live report.
  r.client.note("remote.devicesChanged", {
    devices: [
      { deviceId: "dev1", name: "Phone 1", status: "approved", connected: true },
      { deviceId: "dev2", name: "Phone 2", status: "approved", connected: false },
    ],
  });
  assert.equal(usage.length, countAfterFirst);
  r.client.note("remote.deviceConnected", { deviceId: "dev2", ready: false });
  assert.equal(usage.length, countAfterFirst, "opening a channel does not send Scripture until hello");
  r.client.note("remote.devicesChanged", {
    devices: [
      { deviceId: "dev1", status: "approved", connected: true, ready: true },
      { deviceId: "dev2", status: "approved", connected: true, ready: true },
    ],
  });
  assert.deepEqual(usage.at(-1), {
    version, viewId: "view-live-1", displayKind: "remote-live", reference: "dev2:John 3:16",
  });

  // textUnavailable does not report live usage.
  const countBeforeUnavailable = usage.length;
  r.service.publishState(snapshot({
    liveItemId: "verse",
    scripture: { ...scripture, text: "", textUnavailable: true },
  }));
  assert.equal(usage.length, countBeforeUnavailable);

  // Compact slide step updates liveScriptureUsage and reports new viewId.
  const steppedUsage = { version, viewId: "view-live-2", reference: "John 3:17" };
  r.service.publishState(snapshot({
    liveItemId: "verse",
    scripture: { ...scripture, count: 2, canNext: true },
    slides: { ...scripture, kind: "scripture", title: "John 3:16", label: "John 3:16", count: 2, canNext: true },
  }));
  const countBeforeStep = usage.length;
  onRequest = () => ({
    ok: true,
    slideState: {
      slides: {
        source: "schedule", itemId: "verse", kind: "scripture", title: "John 3:17", label: "John 3:17",
        text: "For God did not send", credit: "CSB © Holman", index: 1, count: 2, canPrev: true, canNext: false,
      },
      scripture: {
        source: "schedule", itemId: "verse", reference: "John 3:17", version: "CSB",
        text: "For God did not send", credit: "CSB © Holman", index: 1, count: 2, canPrev: true, canNext: false,
        usage: steppedUsage,
      },
    },
  });
  await r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "step", direction: 1, itemId: "verse" });
  assert.deepEqual(usage.slice(countBeforeStep), [
    { version, viewId: "view-live-2", displayKind: "remote-live", reference: "dev1:John 3:17" },
    { version, viewId: "view-live-2", displayKind: "remote-live", reference: "dev2:John 3:17" },
  ]);

  // purgeBible clears pending liveScriptureUsage so later connections cannot report purged views.
  const countBeforePurge = usage.length;
  r.service.purgeBible();
  r.client.note("remote.deviceConnected", { deviceId: "dev2" });
  assert.equal(usage.length, countBeforePurge);
});

test("duplicate snapshots and compact steps remove obsolete usage data for late connections", async () => {
  for (const step of [false, true]) {
    const usage = [];
    const r = await connectedRig({ options: { onBibleUsage: event => usage.push(event) } });
    const scripture = {
      source: "schedule", itemId: "verse", text: "Test verse", reference: "John 3:16", count: 2, canNext: true,
    };
    const slides = { ...scripture, kind: "scripture" };
    r.service.publishState(snapshot({
      liveItemId: "verse", slides, scripture: { ...scripture,
        usage: { version: "apibible.test", viewId: "old", reference: scripture.reference } },
    }));
    assert.equal(usage.length, 1);
    if (step) {
      answerRenderer(r, () => ({ ok: true, slideState: { slides, scripture } }));
      await r.client.fromSidecar("slides.act", { deviceId: "dev1", op: "step", direction: 1, itemId: "verse" });
    } else {
      assert.equal(r.service.publishState(snapshot({ liveItemId: "verse", slides, scripture })), false);
    }
    r.client.note("remote.devicesChanged", {
      devices: [{ deviceId: "dev2", status: "approved", connected: true }],
    });
    assert.equal(usage.length, 1);
  }
});

test("a dropped remote publication waits for a successful full snapshot before reporting", async () => {
  const usage = [];
  const r = await connectedRig({ options: { onBibleUsage: event => usage.push(event) } });
  const notify = r.client.notify;
  r.client.notify = () => false;
  const state = { stateOnly: true, scripture: {
    source: "bible", text: "Test verse", usage: { version: "apibible.test", viewId: "view" },
  } };
  r.service.publishState(state);
  r.client.note("remote.deviceConnected", { deviceId: "dev1" });
  assert.equal(usage.length, 0);
  r.client.notify = notify;
  r.service.publishState(state);
  assert.ok(r.client.notifications.at(-1).params.items);
  assert.equal(usage.length, 1);
});

test("a reporting failure cannot fail a remote request or suppress the next attempt", async () => {
  let attempts = 0;
  const r = await connectedRig({ options: { onBibleUsage() {
    attempts++;
    if (attempts === 1) throw new Error("offline");
    if (attempts === 2) return Promise.reject(new Error("disconnected"));
    return { accepted: true };
  } } });
  const version = "apibible.test";
  answerRenderer(r, () => ({ ok: true, data: {
    verses: [{ n: 1, text: "Test verse" }], usage: { version, viewId: "view" },
  } }));
  for (let i = 0; i < 4; i++) {
    const result = await r.client.fromSidecar("bible.query", {
      deviceId: "dev1", op: "chapter", version, book: "John", chapter: 3,
    });
    assert.equal(result.data.verses[0].text, "Test verse");
  }
  assert.equal(attempts, 3);
});

test("only the requesting connection can finish a remote Scripture lookup", async () => {
  const version = "apibible.test";
  for (const [method, request, data] of [
    ["bible.query", { op: "chapter", version, book: "John", chapter: 3 }, { verses: [{ n: 1, text: "Verse" }] }],
    ["slides.query", { op: "list", itemId: "verse" }, { kind: "scripture", slides: [{ index: 0, text: "Verse" }] }],
  ]) {
    for (const change of ["disconnect", "reconnect", "replace", "refresh"]) {
      const usage = [];
      const r = await connectedRig({ options: { onBibleUsage: event => usage.push(event) } });
      const deviceId = "dev1";
      const pending = r.client.fromSidecar(method, { deviceId, ...request });
      const requestId = r.sent.at(-1).payload.requestId;
      r.service.handleRendererResponse({ requestId, ok: true, data: { ...data, usage: { version, viewId: "view" } } });
      if (change === "disconnect" || change === "reconnect") r.client.note("remote.deviceDisconnected", { deviceId });
      if (change === "reconnect" || change === "replace") r.client.note("remote.deviceConnected", { deviceId });
      if (change === "refresh") {
        r.client.note("remote.devicesChanged", { devices: [{ deviceId, name: "Renamed", status: "approved", connected: true }] });
        await pending;
        assert.equal(usage.length, 1);
      } else {
        await rejects(pending, "unauthorized");
        assert.equal(usage.length, 0);
      }
    }
  }
});

test("failed or purged remote Scripture queries do not report FUMS usage", async () => {
  const usage = [];
  const r = await connectedRig({ options: { onBibleUsage: (event) => usage.push(event) } });
  const version = "apibible.a556c5305ee15c3f-01";
  const chapterUsage = { version, viewId: "view-fail", reference: "John 3" };

  // Validation failure (incomplete chapter) must not report usage.
  answerRenderer(r, () => ({
    ok: true,
    data: { verses: [{ n: 1, text: "words" }, { n: 2, text: "語".repeat(100000) }], usage: chapterUsage },
  }));
  await rejects(r.client.fromSidecar("bible.query", {
    deviceId: "dev1", op: "chapter", version, book: "John", chapter: 3,
  }), "scripture_unavailable");
  assert.equal(usage.length, 0);

  // Purge during query must not report usage.
  const pending = r.client.fromSidecar("bible.query", {
    deviceId: "dev1", op: "chapter", version, book: "John", chapter: 3,
  });
  const reqId = r.sent.at(-1).payload.requestId;
  r.service.handleRendererResponse({
    requestId: reqId,
    ok: true,
    data: { verses: [{ n: 1, text: "words" }], credit: "CSB", usage: chapterUsage },
  });
  r.service.purgeBible();
  await rejects(pending, "unavailable");
  assert.equal(usage.length, 0);
});
