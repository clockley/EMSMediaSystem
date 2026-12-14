import test from 'node:test';
import assert from 'node:assert/strict';
import { SignallingClient } from '@metered-ca/realtime';
import { Session } from '../src/session.mjs';
import { LIMITS } from '../src/protocol.mjs';
import { clock, flush, harness, input, pairStats, welcome } from './helpers.mjs';

test('real pinned SDK authenticates through the guarded socket and subscribes without real network', async (t) => {
  let sockets = 0;
  let allowedHandshake = false;
  const reports = [];
  const sent = [];
  const listeners = new Map();
  const emit = (type, event) => {
    for (const handler of listeners.get(type) ?? []) handler(event);
  };
  const receive = (frame) => emit('message', { data: JSON.stringify(frame) });
  const socket = {
    readyState: 0, bufferedAmount: 0,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) { listeners.get(type)?.delete(handler); },
    send(data) {
      const frame = JSON.parse(data);
      sent.push(frame);
      queueMicrotask(() => receive({ type: 'ack', requestId: frame.requestId, ok: true }));
    },
    close() {
      this.readyState = 3;
      queueMicrotask(() => emit('close', { code: 1000, reason: '' }));
    },
  };
  const pc = { close() { this.closed = true; } };
  const session = new Session({ SignallingClient, ...clock(),
    createSocket: (url) => {
      sockets++;
      allowedHandshake = url === `wss://rms.metered.ca/v1?token=${input().token}`;
      queueMicrotask(() => {
        socket.readyState = 1;
        emit('open', {});
        const greeting = welcome();
        receive({ type: 'welcome', ...greeting, metadata: { iceServers: greeting.iceServers } });
      });
      return socket;
    },
    createPeer: () => pc, report: (message) => reports.push(message) });
  t.after(async () => { session.stop(); await session.client?.close(); });
  const values = input();
  await session.start(values);
  assert.equal(session.closed, false);
  assert.equal(sockets, 1);
  assert.equal(allowedHandshake, true);
  assert.equal(session.subscribed, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'subscribe');
  assert.equal(sent[0].channel, 'ems-test');
  assert.equal(values.token, '');
  assert.deepEqual(reports, ['Authenticated; waiting for the expected Go peer in the exact room.']);
  session.stop();
  await session.client.close();
  assert.equal(socket.readyState, 3);
  assert.equal(pc.closed, true);
});

test('native socket construction errors cannot expose the credential-bearing URL in diagnostics', async () => {
  const reports = [];
  const session = new Session({ SignallingClient, ...clock(),
    createSocket: (url) => { throw new Error(url); }, report: (message) => reports.push(message) });
  await session.start(input());
  assert.equal(session.closed, true);
  assert.deepEqual(reports, ['Signaling transport rejected.']);
});

test('only expected peer presence in the exact room starts one reliable ordered channel', async () => {
  const h = harness();
  await h.session.start(input());
  assert.equal(h.client.options.reconnect, false);
  assert.equal(h.client.options.autoResubscribe, false);
  assert.equal(h.client.options.url, undefined);
  assert.equal(h.client.room, 'ems-test');
  assert.deepEqual(h.pc.options.iceServers, welcome().iceServers);
  h.signal({ kind: 'answer', sdp: 'before presence' });
  h.client.emit('presence', { channel: 'other', joined: [{ peerId: 'go' }], left: [] });
  h.client.emit('presence', { channel: 'ems-test', joined: [{ peerId: 'stranger' }], left: [] });
  await flush();
  assert.equal(h.pc.created.length, 0);
  h.join(); h.join();
  await flush();
  assert.deepEqual(h.pc.created, [['ems-spike', { ordered: true }]]);
  assert.deepEqual(h.client.sent, [{ to: 'go', data: { kind: 'offer', sdp: 'test offer' } }]);
  assert.equal(h.channel.binaryType, 'arraybuffer');
  h.signal({ kind: 'offer', sdp: 'malicious' }, 'stranger');
  assert.equal(h.session.closed, false);
  h.session.stop();
});

test('ICE including null is queued before the answer and preserved in both directions afterward', async () => {
  const h = harness();
  await h.session.start(input()); h.join(); await flush();
  h.signal({ kind: 'ice', candidate: { candidate: 'test candidate', sdpMid: '0' } });
  h.signal({ kind: 'ice', candidate: null });
  await flush();
  assert.equal(h.pc.candidates.length, 0);
  h.signal({ kind: 'answer', sdp: 'test answer' });
  await flush();
  assert.deepEqual(h.pc.remoteDescriptions, [{ type: 'answer', sdp: 'test answer' }]);
  assert.equal(h.pc.candidates[0].candidate, 'test candidate');
  assert.equal(h.pc.candidates[1], null);
  h.signal({ kind: 'ice', candidate: null });
  h.pc.onicecandidate({ candidate: null });
  await flush();
  assert.equal(h.pc.candidates.length, 3);
  assert.equal(h.pc.candidates[2], null);
  assert.deepEqual(h.client.sent.at(-1), { to: 'go', data: { kind: 'ice', candidate: null } });
  h.signal({ kind: 'answer', sdp: 'duplicate' }); await flush();
  assert.equal(h.session.closed, true);
});

test('offers and unsupported signals from the expected peer terminate the run', async () => {
  for (const data of [{ kind: 'offer', sdp: 'offer' }, { kind: 'rollback' }, { kind: 'ice' }]) {
    const h = harness();
    await h.session.start(input()); h.join(); await flush(); h.signal(data);
    assert.equal(h.session.closed, true);
    assert.equal(h.pc.connectionState, 'closed');
  }
});

test('candidate and serialized queue floods are bounded', async () => {
  const h = harness();
  await h.session.start(input()); h.join(); await flush();
  for (let i = 0; i < 128; i++) { h.signal({ kind: 'ice', candidate: null }); await flush(); }
  assert.equal(h.session.candidates.length, 128);
  h.signal({ kind: 'ice', candidate: null }); await flush();
  assert.equal(h.session.closed, true);
  assert.equal(h.session.candidates.length, 0);
  const blocked = harness({ deferOffer: true });
  await blocked.session.start(input()); blocked.join();
  for (let i = 0; i < 129; i++) blocked.signal({ kind: 'ice', candidate: null });
  assert.equal(blocked.session.closed, true);
  blocked.releaseOffer(); await flush();
  assert.equal(blocked.client.sent.length, 0);
});

test('outgoing signaling is bounded while waiting for server acknowledgment', async () => {
  const h = harness();
  await h.session.start(input()); h.join(); await flush();
  let release;
  h.client.send = () => new Promise((resolve) => { release = resolve; });
  const emitIce = h.pc.onicecandidate;
  for (let i = 0; i < 66; i++) emitIce({ candidate: null });
  assert.equal(h.session.closed, true);
  assert.equal(h.session.outgoing.length, 0);
  release(); await flush();
});

test('probe traffic uses only DataChannel send and reports pass after verified echoes and stats', async () => {
  const h = harness({ stats: pairStats('relay') });
  await h.session.start({ ...input(), relay: true }); h.join(); await flush();
  assert.equal(h.pc.options.iceTransportPolicy, 'relay');
  h.time.advance(20); h.channel.open(); await flush();
  assert.ok(h.reports.some((message) => message.includes('connection time 20 ms')));
  assert.equal(h.states.at(-1).probe, true);
  h.session.runProbe();
  assert.equal(h.states.at(-1).probe, false);
  h.time.advance(10); h.channel.echo(h.channel.sent[0]);
  assert.ok(!h.reports.some((message) => message.includes('PASSED')));
  h.time.advance(4); h.channel.echo(h.channel.sent[1].slice(0)); await flush();
  assert.ok(h.reports.some((message) => message.includes('PASSED')));
  assert.ok(h.reports.some((message) => message.includes('binary integrity verified')));
  assert.equal(h.client.sent.length, 1);
  assert.ok(!h.reports.join(' ').includes('secret-address'));
  h.session.stop();
});

test('missing stats never pass, and relay-only rejects a selected non-relay candidate', async () => {
  const h = harness({ stats: new Map() });
  await h.session.start({ ...input(), relay: true }); h.join(); await flush();
  h.channel.open(); await flush(); h.session.runProbe();
  h.channel.echo(h.channel.sent[0]); h.channel.echo(h.channel.sent[1]); await flush();
  assert.ok(h.reports.some((message) => message.includes('UNVERIFIED')));
  assert.ok(!h.reports.some((message) => message.includes('PASSED')));
  h.session.stop();
  const direct = harness();
  await direct.session.start({ ...input(), relay: true }); direct.join(); await flush();
  direct.channel.open(); await flush();
  assert.equal(direct.session.closed, true);
  assert.ok(direct.reports.at(-1).includes('not relay'));
});

test('stop during pending offer prevents sends or resource resurrection', async () => {
  const h = harness({ deferOffer: true });
  await h.session.start(input()); h.join();
  h.session.stop(); h.releaseOffer(); await flush();
  assert.equal(h.pc.localDescription, undefined);
  assert.equal(h.client.sent.length, 0);
  assert.equal(h.client.closed, true);
  assert.equal(h.time.timers.size, 0);
  assert.equal(h.channel.readyState, 'closed');
});

test('stop clears pending probes, timers, listeners, channels and peers exactly once', async () => {
  const h = harness();
  await h.session.start(input()); h.join(); await flush(); h.channel.open(); await flush();
  h.session.runProbe();
  assert.ok(h.session.probe.pending);
  h.session.stop('Stopped.'); h.session.stop('Should not appear.');
  assert.equal(h.session.probe.pending, null);
  assert.equal(h.time.timers.size, 0);
  assert.equal(h.client.events.size, 0);
  assert.equal(h.channel.readyState, 'closed');
  assert.equal(h.pc.connectionState, 'closed');
  assert.equal(h.reports.at(-1), 'Stopped.');
});

test('expected peer departure, disconnects, errors, and extra channels are terminal', async () => {
  const triggers = [
    (h) => h.client.emit('presence', { channel: 'ems-test', joined: [{ peerId: 'go' }], left: [{ peerId: 'go' }] }),
    ...['disconnected', 'server-error', 'going-away', 'token-provider-error'].map((event) => (h) => h.client.emit(event, { message: 'SECRET' })),
    (h) => { h.pc.connectionState = 'disconnected'; h.pc.onconnectionstatechange(); },
    (h) => { h.pc.iceConnectionState = 'failed'; h.pc.oniceconnectionstatechange(); },
    (h) => h.pc.ondatachannel({ channel: { close() {} } }),
    (h) => h.channel.onerror({ message: 'SECRET' }),
    (h) => h.channel.onclose(),
  ];
  for (const trigger of triggers) {
    const h = harness();
    await h.session.start(input()); h.join(); await flush(); trigger(h);
    assert.equal(h.session.closed, true);
    assert.ok(!h.reports.join(' ').includes('SECRET'));
  }
});

test('setup, session expiry, and probe timers enforce their deadlines', async () => {
  const setup = harness();
  await setup.session.start(input()); setup.time.advance(LIMITS.setupMs);
  assert.equal(setup.session.closed, true);
  const short = harness({ greeting: { ...welcome(), expiresAt: 1001 } });
  await short.session.start(input()); short.time.advance(1000);
  assert.equal(short.session.closed, true);
  const h = harness();
  await h.session.start(input()); h.join(); await flush(); h.channel.open(); await flush();
  h.session.runProbe(); h.time.advance(LIMITS.probeMs);
  assert.equal(h.session.closed, true);
  assert.equal(h.session.probe.pending, null);
  const session = harness();
  await session.session.start(input()); session.join(); await flush(); session.channel.open(); await flush();
  session.time.advance(LIMITS.sessionMs, false);
  assert.equal(session.session.alive(), false);
});

test('invalid welcome never creates a peer connection or subscribes', async () => {
  for (const changes of [{ peerId: 'wrong' }, { expiresAt: null }, { expiresAt: 999 }]) {
    const h = harness({ greeting: { ...welcome(), ...changes } });
    await h.session.start(input());
    assert.equal(h.session.closed, true);
    assert.equal(h.pc.options, undefined);
    assert.equal(h.client.room, undefined);
  }
});
