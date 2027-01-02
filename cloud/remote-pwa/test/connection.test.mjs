import assert from "node:assert/strict";
import test from "node:test";
import { RemoteConnection } from "../public/connection.mjs";

const creds = { token: "aaa.bbb.ccc", room: "ems/s1", selfId: "d-phone", hostPeerId: "host-1" };

class FakeSocket {
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; this.closed = false; }
  send(t) { this.sent.push(JSON.parse(t)); }
  close() { this.closed = true; }
  emit(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
class FakeChannel {
  constructor(label, opts) { this.label = label; this.opts = opts; this.readyState = "connecting"; this.out = []; }
  send(t) { this.out.push(t); }
  close() { this.readyState = "closed"; }
}
class FakePeer {
  constructor(config) { this.config = config; this.added = []; this.closed = false; }
  createDataChannel(label, opts) { this.channel = new FakeChannel(label, opts); return this.channel; }
  async createOffer() { return { type: "offer", sdp: "v=0 offer" }; }
  async setLocalDescription(d) { this.local = d; }
  async setRemoteDescription(d) { this.remote = d; }
  async addIceCandidate(c) { this.added.push(c); }
  close() { this.closed = true; }
}
const tick = () => new Promise((r) => setImmediate(r));
const welcome = { type: "welcome", peerId: "d-phone", serverTime: 100, expiresAt: 400, maxMessageSize: 65536,
  metadata: { iceServers: [{ urls: ["stun:s.example:3478"] }] } };

function rig(options = {}) {
  const r = { events: [], timers: [] };
  r.conn = new RemoteConnection({
    creds,
    ...options,
    createSocket: (url) => (r.ws = new FakeSocket(url)),
    createPeer: (config) => (r.pc = new FakePeer(config)),
    setTimer: (fn, ms) => { r.timers.push({ fn, ms }); return r.timers.length; },
    clearTimer: () => {},
    onStatus: (s) => r.events.push(["status", s]),
    onOpen: () => r.events.push(["open"]),
    onMessage: (t) => r.events.push(["message", t]),
    onClose: (reason) => r.events.push(["close", reason]),
  });
  return r;
}

test("negotiates as the offerer once the host is present and opens the channel", async () => {
  const r = rig();
  r.conn.start();
  assert.match(r.ws.url, /^wss:\/\/rms\.metered\.ca\/v1\?token=aaa\.bbb\.ccc$/);
  r.ws.emit(welcome);
  assert.deepEqual(r.ws.sent[0], { type: "subscribe", channel: "ems/s1", requestId: "subscribe-1" });
  assert.deepEqual(r.pc.config.iceServers, [{ urls: ["stun:s.example:3478"] }]);

  // Ignore other peers and other rooms.
  r.ws.emit({ type: "presence", channel: "other", joined: [{ peerId: "host-1" }], left: [] });
  r.ws.emit({ type: "presence", channel: "ems/s1", joined: [{ peerId: "stranger" }], left: [] });
  await tick();
  assert.equal(r.pc.local.type, "offer");
  r.pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: "early" }) } });
  assert.equal(r.ws.sent.length, 1, "only the room subscription leaves before host presence");

  r.ws.emit({ type: "presence", channel: "ems/s1", joined: [{ peerId: "host-1" }], left: [] });
  await tick(); await tick();
  assert.equal(r.pc.channel.label, "ems-remote");
  assert.equal(r.pc.channel.opts.ordered, true);
  assert.equal(r.pc.channel.binaryType, "arraybuffer");
  const offer = r.ws.sent.find((f) => f.data?.kind === "offer");
  assert.equal(offer.type, "send");
  assert.equal(offer.to, "host-1");

  assert.deepEqual(r.ws.sent.slice(1).map((f) => f.data.kind), ["offer", "ice"]);
  r.ws.emit({ type: "presence", channel: "ems/s1", joined: [{ peerId: "host-1" }] });
  assert.equal(r.ws.sent.length, 3, "duplicate presence does not resend the offer");
  r.pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host", sdpMid: "0", sdpMLineIndex: 0 }) } });
  r.pc.onicecandidate({ candidate: null });
  assert.equal(r.ws.sent.filter((f) => f.data?.kind === "ice").length, 3);

  // Remote ICE is queued until the answer arrives; unknown senders are ignored.
  r.ws.emit({ type: "direct", from: "host-1", data: { kind: "ice", candidate: { candidate: "candidate:9 1 udp 1 5.6.7.8 9 typ host", sdpMid: "0", sdpMLineIndex: 0 } } });
  r.ws.emit({ type: "direct", from: "stranger", data: { kind: "answer", sdp: "evil" } });
  await tick();
  assert.equal(r.pc.remote, undefined);
  assert.equal(r.pc.added.length, 0);
  r.ws.emit({ type: "direct", from: "host-1", data: { kind: "answer", sdp: "v=0 answer" } });
  await tick(); await tick();
  assert.deepEqual(r.pc.remote, { type: "answer", sdp: "v=0 answer" });
  assert.equal(r.pc.added.length, 1);

  // Opening the channel ends signaling and reports open.
  r.pc.channel.readyState = "open";
  r.pc.channel.onopen();
  assert.equal(r.ws.closed, true);
  assert.equal(r.conn.creds, null);
  assert.equal(r.conn.localOffer, null);
  assert.deepEqual(r.events.at(-1), ["open"]);
  assert.equal(r.conn.send("hi"), true);
  assert.deepEqual(r.pc.channel.out, ["hi"]);
  r.pc.channel.onmessage({ data: "payload" });
  const binary = new ArrayBuffer(4);
  r.pc.channel.onmessage({ data: binary });
  r.pc.channel.onmessage({ data: {} });
  assert.deepEqual(r.events.filter((e) => e[0] === "message"), [["message", "payload"], ["message", binary]]);
});

test("the offer overlaps presence, but candidates wait for confirmed delivery", async () => {
  const r = rig();
  r.conn.start();
  assert.deepEqual(r.ws.sent, []);
  r.ws.emit(welcome);
  await tick();
  const [subscription, offer] = r.ws.sent;
  assert.equal(subscription.type, "subscribe");
  assert.equal(offer.data.kind, "offer");
  assert.equal(offer.to, creds.hostPeerId);
  assert.ok(offer.requestId && offer.requestId !== subscription.requestId);
  r.pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: "early" }) } });
  r.ws.emit({ type: "ack", requestId: subscription.requestId, ok: true });
  r.ws.emit({ type: "direct", from: "stranger", data: { kind: "answer", sdp: "wrong" } });
  assert.equal(r.pc.remote, undefined);
  assert.equal(r.conn.shouldSwitchRoute("connection_failed"), false);
  assert.equal(r.ws.sent.length, 2);
  r.ws.emit({ type: "ack", requestId: offer.requestId, ok: true });
  r.ws.emit({ type: "presence", channel: creds.room, joined: [{ peerId: creds.hostPeerId }] });
  r.ws.emit({ type: "ack", requestId: offer.requestId, ok: true });
  r.pc.onicecandidate({ candidate: null });
  assert.equal(r.conn.shouldSwitchRoute("connection_failed"), true);
  assert.deepEqual(r.ws.sent.slice(1).map(f => f.data.kind), ["offer", "ice", "ice"]);
  assert.equal(r.ws.sent[2].data.candidate.candidate, "early");
  assert.equal(r.ws.sent[3].data.candidate, null);
  r.conn.close();
});

test("the desktop answer can confirm delivery before the signaling ack", async () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  await tick();
  r.pc.onicecandidate({ candidate: null });
  r.ws.emit({ type: "direct", from: creds.hostPeerId, data: { kind: "answer", sdp: "answer" } });
  r.ws.emit({ type: "ack", requestId: r.ws.sent[1].requestId, ok: true });
  await tick();
  assert.equal(r.pc.remote.sdp, "answer");
  assert.deepEqual(r.ws.sent.slice(1).map(f => f.data.kind), ["offer", "ice"]);
  r.conn.close();
});

test("an undelivered offer waits for EMS, even when its arrival races the rejection", async () => {
  for (const joinedFirst of [false, true]) {
    const r = rig();
    r.conn.start();
    r.ws.emit(welcome);
    await tick();
    const offer = r.ws.sent[1];
    const joined = { type: "presence", channel: creds.room, joined: [{ peerId: creds.hostPeerId }] };
    r.pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: "early" }) } });
    r.ws.emit({ type: "presence", channel: creds.room, joined: [] });
    if (joinedFirst) r.ws.emit(joined);
    assert.equal(r.ws.sent.length, 2);
    r.ws.emit({ type: "error", requestId: offer.requestId, code: "peer_not_found" });
    if (!joinedFirst) {
      r.ws.emit({ ...joined, channel: "other" });
      r.ws.emit({ ...joined, joined: [{ peerId: "other" }] });
      assert.equal(r.ws.sent.length, 2);
      assert.equal(r.conn.shouldSwitchRoute("setup_timeout"), false);
      r.ws.emit(joined);
    }
    r.ws.emit(joined);
    assert.equal(r.conn.closed, false);
    assert.deepEqual(r.ws.sent.slice(1).map(f => f.data.kind), ["offer", "offer", "ice"]);
    assert.equal(r.ws.sent[2].to, creds.hostPeerId);
    assert.deepEqual(r.ws.sent[2].data, offer.data);
    assert.equal(r.ws.sent[3].data.candidate.candidate, "early");
    r.conn.close();
  }
});

test("unrelated and permission errors cannot cause a second offer", async () => {
  for (const code of ["channel_not_authorized", "peer_not_found"]) {
    const r = rig();
    r.conn.start();
    r.ws.emit(welcome);
    await tick();
    const requestId = r.ws.sent[code === "peer_not_found" ? 0 : 1].requestId;
    r.ws.emit({ type: "error", requestId, code });
    assert.deepEqual(r.events.at(-1), ["close", "signaling_failed"]);
    assert.equal(r.ws.sent.length, 2);
  }
});

test("an invalid desktop identity cannot receive an offer", () => {
  for (const hostPeerId of ["", null, creds.selfId]) {
    const r = rig({ creds: { ...creds, hostPeerId } });
    r.conn.start();
    r.ws.emit(welcome);
    assert.deepEqual(r.events.at(-1), ["close", "negotiation_failed"]);
    assert.deepEqual(r.ws.sent, []);
  }
});

test("a bad welcome ends the attempt", () => {
  const r = rig();
  r.conn.start();
  r.ws.emit({ ...welcome, peerId: "someone-else" });
  assert.deepEqual(r.events.at(-1), ["close", "negotiation_failed"]);
  assert.equal(r.ws.closed, true);
});

test("setup times out and the channel closing reports a lost connection", async () => {
  const r = rig();
  r.conn.start();
  r.timers[0].fn();
  assert.deepEqual(r.events.at(-1), ["close", "setup_timeout"]);

  const r2 = rig();
  r2.conn.start();
  r2.ws.emit(welcome);
  r2.ws.emit({ type: "presence", channel: "ems/s1", joined: [{ peerId: "host-1" }], left: [] });
  await tick(); await tick();
  r2.pc.channel.readyState = "open";
  r2.pc.channel.onopen();
  r2.pc.channel.onclose();
  assert.deepEqual(r2.events.at(-1), ["close", "connection_lost"]);
  assert.equal(r2.pc.closed, true);
  assert.equal(r2.conn.send("x"), false);
});

test("reports when the host never shows up", () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.timers.at(-1).fn();
  assert.deepEqual(r.events.at(-1), ["status", "waiting_host"]);
});

test("too many remote candidates ends the attempt", async () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.ws.emit({ type: "presence", channel: "ems/s1", joined: [{ peerId: "host-1" }], left: [] });
  await tick(); await tick();
  for (let i = 0; i < 130; i++) {
    r.ws.emit({ type: "direct", from: "host-1", data: { kind: "ice", candidate: { candidate: `candidate:${i}`, sdpMid: "0", sdpMLineIndex: 0 } } });
    await tick();
  }
  assert.deepEqual(r.events.at(-1), ["close", "negotiation_failed"]);
});

test("the default timers work when called as methods", () => {
  // Real browsers throw "Illegal invocation" for setTimeout called as a method.
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = function (fn, ms) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return real.setTimeout(fn, ms);
  };
  globalThis.clearTimeout = function (h) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return real.clearTimeout(h);
  };
  try {
    const sockets = [];
    const conn = new RemoteConnection({ creds, createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; } });
    conn.start();
    assert.equal(conn.closed, false);
    conn.close();
  } finally {
    Object.assign(globalThis, real);
  }
});

test("a relay-only attempt asks the browser for relay candidates only", () => {
  const r = rig({ relayOnly: true });
  r.conn.start();
  r.ws.emit(welcome);
  assert.equal(r.pc.config.iceTransportPolicy, "relay");
  const direct = rig();
  direct.conn.start();
  direct.ws.emit(welcome);
  assert.equal(direct.pc.config.iceTransportPolicy, undefined);
});

test("each negotiation stage gets its own deadline and late callbacks are harmless", async () => {
  for (const relayOnly of [false, true]) {
    const r = rig({ relayOnly });
    r.conn.start();
    const socket = r.timers[0];
    assert.equal(socket.ms, 8000);
    r.ws.emit(welcome);
    const host = r.timers[r.conn.setupTimer - 1];
    assert.equal(host.ms, 15000);
    await tick();
    const answer = r.timers.at(-1);
    assert.equal(answer.ms, 6000);
    r.ws.emit({ type: "direct", from: creds.hostPeerId, data: { kind: "answer", sdp: "answer" } });
    const path = r.timers.at(-1);
    assert.equal(path.ms, relayOnly ? 24000 : 10000);
    r.pc.iceConnectionState = "connected";
    r.pc.oniceconnectionstatechange();
    const channel = r.timers.at(-1);
    assert.equal(channel.ms, 5000);
    r.pc.iceConnectionState = "completed";
    r.pc.oniceconnectionstatechange();
    assert.equal(r.timers.at(-1), channel);
    for (const stale of [socket, host, answer, path]) stale.fn();
    assert.equal(r.conn.closed, false);
    channel.fn();
    assert.deepEqual(r.events.at(-1), ["close", "setup_timeout"]);
  }
});

test("an unanswered offer times out without forcing the relay", async () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  await tick();
  r.ws.emit({ type: "ack", requestId: r.ws.sent[1].requestId, ok: true });
  r.timers.at(-1).fn();
  assert.deepEqual(r.events.at(-1), ["close", "setup_timeout"]);
  assert.equal(r.conn.shouldSwitchRoute("setup_timeout"), false);
});

test("losing signaling before the answer fails, but after the answer it does not", async () => {
  const early = rig();
  early.conn.start();
  early.ws.emit(welcome);
  early.ws.onclose();
  assert.deepEqual(early.events.at(-1).slice(0, 2), ["close", "signaling_closed"]);

  const late = rig();
  late.conn.start();
  late.ws.emit(welcome);
  late.ws.emit({ type: "presence", channel: "ems/s1", joined: [{ peerId: "host-1" }], left: [] });
  await tick(); await tick();
  late.ws.emit({ type: "direct", from: "host-1", data: { kind: "answer", sdp: "v=0 answer" } });
  await tick(); await tick();
  late.ws.onclose(); // a mobile network dropping the idle socket
  assert.equal(late.conn.closed, false, "negotiation continues over the existing candidates");
  late.pc.channel.readyState = "open";
  late.pc.channel.onopen();
  assert.deepEqual(late.events.at(-1), ["open"]);
});

test("diagnostics count candidate types and never include addresses", async () => {
  const diags = [];
  const r = rig({ onDiag: (d) => diags.push(d) });
  r.conn.start();
  r.ws.emit(welcome);
  r.ws.emit({ type: "presence", channel: "ems/s1", joined: [{ peerId: "host-1" }], left: [] });
  await tick(); await tick();
  for (const typ of ["host", "srflx", "relay", "relay"]) {
    r.pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: `candidate:1 1 udp 1 203.0.113.9 5 typ ${typ}`, sdpMid: "0", sdpMLineIndex: 0 }) } });
  }
  r.pc.iceConnectionState = "checking";
  r.pc.oniceconnectionstatechange();
  const last = diags.at(-1);
  assert.deepEqual(last.gathered, { host: 1, srflx: 1, relay: 2 });
  assert.equal(last.ice, "checking");
  assert.equal(last.host, "present");
  assert.ok(!JSON.stringify(last).includes("203.0.113.9"));
  r.timers.at(-1).fn();
  const closed = r.events.at(-1);
  assert.equal(closed[0], "close");
});

test("ICE arriving during answer setup drains in order after setup finishes", async () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  const applied = Promise.withResolvers();
  r.pc.setRemoteDescription = () => applied.promise;
  const candidate = (id) => ({ kind: "ice", candidate: { candidate: id } });
  await r.conn.direct(candidate("first"));
  const answer = r.conn.direct({ kind: "answer", sdp: "v=0 answer" });
  await r.conn.direct(candidate("second"));
  assert.deepEqual(r.pc.added, []);
  applied.resolve();
  await answer;
  assert.deepEqual(r.pc.added.map((entry) => entry.candidate), ["first", "second"]);
  r.conn.close();
});

test("a connected phone survives a brief network interruption and retries a sustained one", () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.conn.channelOpen();
  const change = (state) => {
    r.pc.connectionState = state;
    r.pc.onconnectionstatechange();
  };
  change("disconnected");
  const first = r.timers.at(-1);
  change("disconnected");
  assert.equal(r.timers.at(-1), first);
  change("connected");
  first.fn();
  assert.equal(r.conn.closed, false);
  change("disconnected");
  const second = r.timers.at(-1);
  assert.notEqual(second, first);
  assert.equal(second.ms, 1500);
  second.fn();
  assert.deepEqual(r.events.at(-1), ["close", "connection_lost"]);
});

test("switching apps cancels the disconnect deadline until the phone is visible again", () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.conn.channelOpen();
  r.pc.iceConnectionState = "disconnected";
  r.pc.oniceconnectionstatechange();
  const beforeHide = r.timers.at(-1);
  r.conn.setBackgrounded(true);
  const beforeDisconnect = r.events.length;
  r.pc.connectionState = "disconnected";
  r.pc.onconnectionstatechange();
  assert.equal(r.timers.at(-1), beforeHide, "no new deadline while hidden");
  assert.deepEqual(r.events.slice(beforeDisconnect), [["status", "disconnected"]], "still pause commands");
  r.conn.setBackgrounded(false);
  beforeHide.fn(); // A suspended browser may deliver an expired timer on wake.
  assert.equal(r.conn.closed, false);
  r.pc.channel.onmessage({ data: '{"v":1,"type":"pong"}' });
  assert.equal(r.events.at(-1)[0], "message");

  r.pc.oniceconnectionstatechange();
  const afterWake = r.timers.at(-1);
  assert.notEqual(afterWake, beforeHide);
  assert.equal(afterWake.ms, 1500);
  afterWake.fn();
  assert.deepEqual(r.events.at(-1), ["close", "connection_lost"]);
});

test("a failed peer still closes immediately in the background", () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.conn.channelOpen();
  r.conn.setBackgrounded(true);
  r.pc.iceConnectionState = "failed";
  r.pc.oniceconnectionstatechange();
  assert.deepEqual(r.events.at(-1), ["close", "connection_lost"]);
});

test("an ICE-only handoff recovers briefly or reconnects after the grace period", () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.conn.channelOpen();
  r.pc.connectionState = "connected";
  r.pc.iceConnectionState = "disconnected";
  r.pc.oniceconnectionstatechange();
  const grace = r.timers.at(-1);
  r.pc.iceConnectionState = "completed";
  r.pc.oniceconnectionstatechange();
  grace.fn();
  assert.equal(r.conn.closed, false);
  r.pc.iceConnectionState = "disconnected";
  r.pc.oniceconnectionstatechange();
  r.timers.at(-1).fn();
  assert.deepEqual(r.events.at(-1), ["close", "connection_lost"]);
});

test("a responding data channel survives a stale ICE disconnect indication", () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.conn.channelOpen();
  r.pc.iceConnectionState = "disconnected";
  r.pc.oniceconnectionstatechange();
  assert.deepEqual(r.events.at(-1), ["status", "disconnected"]);
  const first = r.timers.at(-1);
  r.pc.channel.onmessage({ data: '{"v":1,"type":"pong"}' });
  first.fn();
  assert.equal(r.conn.closed, false);

  // A timer left over from the first interruption cannot end a later one.
  r.pc.iceConnectionState = "connected";
  r.pc.oniceconnectionstatechange();
  r.pc.iceConnectionState = "disconnected";
  r.pc.oniceconnectionstatechange();
  const second = r.timers.at(-1);
  first.fn();
  assert.equal(r.conn.closed, false);
  second.fn();
  assert.deepEqual(r.events.at(-1), ["close", "connection_lost"]);
});

test("host departure with an unanswered offer ends the attempt immediately", async () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.ws.emit({ type: "presence", channel: creds.room, joined: [{ peerId: creds.hostPeerId }] });
  await tick();
  r.ws.emit({ type: "presence", channel: creds.room, left: [{ peerId: creds.hostPeerId }] });
  assert.deepEqual(r.events.at(-1), ["close", "signaling_closed"]);
});

test("retry switches ICE policy only after a path attempt", async () => {
  for (const relayOnly of [false, true]) {
    const r = rig({ relayOnly });
    r.conn.start();
    r.ws.emit(welcome);
    assert.equal(r.conn.shouldSwitchRoute("setup_timeout"), false);
    r.ws.emit({ type: "presence", channel: creds.room, joined: [{ peerId: creds.hostPeerId }] });
    await tick();
    assert.equal(r.conn.shouldSwitchRoute("signaling_closed"), false);
    assert.equal(r.conn.shouldSwitchRoute("setup_timeout"), false);
    r.ws.emit({ type: "direct", from: creds.hostPeerId, data: { kind: "answer", sdp: "answer" } });
    assert.equal(r.conn.shouldSwitchRoute("setup_timeout"), true);
    assert.equal(r.conn.shouldSwitchRoute("connection_failed"), true);
    r.conn.channelOpen();
    assert.equal(r.conn.shouldSwitchRoute("connection_lost"), false);
    r.conn.close();
  }
});

test("host leaving signaling while the answer is being applied keeps negotiation active", async () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  r.ws.emit({ type: "presence", channel: creds.room, joined: [{ peerId: creds.hostPeerId }] });
  await tick();
  const applied = Promise.withResolvers();
  r.pc.setRemoteDescription = () => applied.promise;
  r.ws.emit({ type: "direct", from: creds.hostPeerId, data: { kind: "answer", sdp: "answer" } });
  r.ws.emit({ type: "presence", channel: creds.room, left: [{ peerId: creds.hostPeerId }] });
  assert.equal(r.conn.closed, false);
  r.timers[r.conn.hostTimer - 1].fn();
  assert.equal(r.conn.hostPresent, false);
  assert.deepEqual(r.events.at(-1), ["status", "connecting"]);
  assert.equal(r.conn.shouldSwitchRoute("setup_timeout"), true);
  applied.resolve();
  await tick();
  r.conn.close();
});

test("closing during offer preparation suppresses late signaling", async () => {
  const r = rig();
  r.conn.start();
  r.ws.emit(welcome);
  const applied = Promise.withResolvers();
  r.pc.setLocalDescription = () => applied.promise;
  r.ws.emit({ type: "presence", channel: creds.room, joined: [{ peerId: creds.hostPeerId }] });
  await tick();
  r.conn.close();
  applied.resolve();
  await tick();
  assert.deepEqual(r.ws.sent.map((f) => f.type), ["subscribe"]);
});

test("synchronous channel creation failure cancels every setup timer", () => {
  const active = new Set();
  const r = rig();
  r.conn.setTimer = (fn) => { active.add(fn); return fn; };
  r.conn.clearTimer = (fn) => active.delete(fn);
  r.conn.createPeer = () => ({
    createDataChannel() { throw new Error("channel unavailable"); },
    close() {},
  });
  r.conn.start();
  r.ws.emit(welcome);
  assert.deepEqual(r.events.at(-1), ["close", "negotiation_failed"]);
  assert.equal(r.ws.closed, true);
  assert.equal(active.size, 0);
});
