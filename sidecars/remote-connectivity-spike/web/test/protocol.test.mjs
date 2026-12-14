import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, Probe, bytes, selectedPair, validateInputs, validateSignal, validateWelcome } from '../src/protocol.mjs';
import { guardedSocket } from '../src/transport.mjs';
import { clock, input, pairStats, welcome } from './helpers.mjs';

test('runtime validation rejects provider keys, ambiguous rooms, and non-distinct IDs', () => {
  assert.deepEqual(validateInputs(input()), { self: 'browser', peer: 'go', room: 'ems-test', relay: false });
  for (const changes of [
    { token: 'sk_secret' }, { token: 'a..b' }, { token: 'a.b.c\n' }, { token: `${'a'.repeat(16384)}.b.c` },
    { self: 'go' }, { peer: 'has space' }, { self: 'x'.repeat(129) },
    ...['room*', 'room?', 'room#', '_reserved', '', 'room name'].map((room) => ({ room })),
  ]) assert.throws(() => validateInputs({ ...input(), ...changes }));
});

test('welcome binds identity and uses server-relative expiry with a ten-minute cap', () => {
  assert.equal(validateWelcome(welcome(), 'browser').ttl, LIMITS.sessionMs);
  assert.equal(validateWelcome({ ...welcome(), expiresAt: 1002 }, 'browser').ttl, 2000);
  assert.equal(validateWelcome({ ...welcome(), expiresAt: 99999 }, 'browser').ttl, LIMITS.sessionMs);
  for (const changes of [
    { peerId: 'wrong' }, { isReconnect: true }, { expiresAt: null }, { expiresAt: undefined },
    { expiresAt: 1000 }, { expiresAt: 999 }, { serverTime: 0 }, { serverTime: NaN },
    { maxMessageSize: 0 }, { maxMessageSize: 65537 }, { iceServers: {} },
  ]) assert.throws(() => validateWelcome({ ...welcome(), ...changes }, 'browser'));
});

test('signals accept only answers and RTCIceCandidateInit/null, with byte limits', () => {
  assert.deepEqual(validateSignal({ kind: 'ice', candidate: null }), { kind: 'ice', candidate: null });
  assert.equal(validateSignal({ kind: 'answer', sdp: 'answer' }).sdp, 'answer');
  assert.equal(validateSignal({ kind: 'ice', candidate: { candidate: '', sdpMid: null } }).candidate.candidate, '');
  for (const data of [
    { kind: 'offer', sdp: 'offer' }, { kind: 'answer', sdp: '' },
    { kind: 'answer', sdp: '\u00e9'.repeat(16385) }, { kind: 'ice' },
    { kind: 'ice', candidate: 'candidate' }, { kind: 'ice', candidate: { candidate: '', sdpMLineIndex: -1 } },
    { kind: 'ice', candidate: null, extra: 'x'.repeat(65536) },
  ]) assert.throws(() => validateSignal(data));
});

test('ICE reporting uses the transport-selected pair, not just any successful pair', () => {
  const stats = pairStats('relay');
  stats.set('other', { type: 'candidate-pair', state: 'succeeded', nominated: false });
  assert.deepEqual(selectedPair(stats), { localType: 'relay', localProtocol: 'udp', remoteType: 'host', remoteProtocol: 'tcp' });
  assert.ok(!JSON.stringify(selectedPair(stats)).includes('secret-address'));
  stats.delete('transport');
  assert.equal(selectedPair(stats).localType, 'relay');
  stats.get('pair').nominated = false;
  assert.equal(selectedPair(stats), null);
  stats.get('pair').nominated = true;
  stats.get('other').nominated = true;
  assert.equal(selectedPair(stats), null);
});

test('missing selected stats or untrusted candidate values are unverified', () => {
  const stats = pairStats();
  stats.get('transport').selectedCandidatePairId = 'missing';
  assert.equal(selectedPair(stats), null);
  stats.get('transport').selectedCandidatePairId = 'pair';
  stats.get('local').candidateType = 'sensitive arbitrary text';
  assert.equal(selectedPair(stats), null);
  assert.equal(selectedPair(new Map()), null);
});

function probeHarness() {
  const time = clock();
  const results = [];
  let failures = 0;
  const probe = new Probe({ ...time, random: (buffer) => buffer.fill(42),
    onResult: (value) => results.push(value), onFailure: () => { failures++; } });
  const channel = { readyState: 'open', bufferedAmount: 0, sent: [], send(value) { this.sent.push(value); } };
  return { time, results, probe, channel, failures: () => failures };
}

test('probes require exact text and random 16384-byte binary echoes before reporting RTT', () => {
  const { probe, channel, results, time } = probeHarness();
  probe.begin(channel);
  assert.equal(typeof channel.sent[0], 'string');
  assert.equal(channel.sent[1].byteLength, 16384);
  assert.throws(() => probe.begin(channel));
  time.advance(12);
  probe.receive(channel.sent[0]);
  assert.equal(results.length, 0);
  time.advance(4);
  probe.receive(channel.sent[1].slice(0));
  assert.deepEqual(results, [{ run: 1, textRtt: 12, binaryRtt: 16 }]);
  assert.equal(time.timers.size, 0);
  assert.equal(probe.pending, null);
});

test('echo validation rejects corruption, oversized payloads, wrong types, and duplicates', () => {
  for (const reply of [() => 'wrong', () => 'x'.repeat(16385), () => new Uint8Array(16384),
    () => new ArrayBuffer(16385), () => new ArrayBuffer(16384), () => new Blob(['bad'])]) {
    const { probe, channel, results } = probeHarness();
    probe.begin(channel);
    assert.throws(() => probe.receive(reply()));
    assert.equal(results.length, 0);
    probe.close();
  }
  const { probe, channel } = probeHarness();
  probe.begin(channel);
  probe.receive(channel.sent[0]);
  assert.throws(() => probe.receive(channel.sent[0]));
  probe.close();
  assert.throws(() => probe.receive(channel.sent[1]));
});

test('probe deadlines still reject late responses when timer dispatch is delayed', () => {
  const h = probeHarness();
  h.probe.begin(h.channel);
  h.time.advance(5000, false);
  assert.throws(() => h.probe.receive(h.channel.sent[0]));
  h.time.advance(0);
  assert.equal(h.failures(), 1);
  assert.equal(h.probe.pending, null);
});

test('probe deadline also covers platforms whose monotonic clock pauses during sleep', () => {
  const h = probeHarness();
  let wall = 0;
  h.probe.wallNow = () => wall;
  h.probe.begin(h.channel);
  wall = LIMITS.probeMs;
  assert.throws(() => h.probe.receive(h.channel.sent[0]));
  h.probe.close();
});

test('probe send backpressure and combined 64-message/16-run limits are enforced', () => {
  const h = probeHarness();
  h.channel.bufferedAmount = 65536 - 16384;
  assert.throws(() => h.probe.begin(h.channel));
  assert.equal(h.channel.sent.length, 0);
  h.channel.bufferedAmount = 0;
  for (let i = 0; i < 16; i++) {
    h.probe.begin(h.channel);
    h.probe.receive(h.channel.sent.at(-2));
    h.probe.receive(h.channel.sent.at(-1));
  }
  assert.equal(h.probe.messages, 64);
  assert.throws(() => h.probe.begin(h.channel));
});

test('only the exact Metered WSS endpoint with one bounded JWT query can create a socket', () => {
  let created = 0;
  const options = { create: () => { created++; return {}; }, frameLimit: () => 65536, fail: () => {} };
  const token = input().token;
  const valid = `wss://rms.metered.ca/v1?token=${token}`;
  guardedSocket(valid, options);
  assert.equal(created, 1);
  const invalid = [
    'not a URL', null, undefined,
    'wss://rms.metered.ca/v1', 'wss://rms.metered.ca/v1?token=',
    ...['ws://rms.metered.ca/v1', 'https://rms.metered.ca/v1', 'wss://other.invalid/v1',
      'wss://rms.metered.ca.evil.invalid/v1', 'wss://rms.metered.ca@evil.invalid/v1',
      'wss://user:password@rms.metered.ca/v1', 'wss://rms.metered.ca:444/v1',
      'wss://rms.metered.ca:443/v1', 'wss://rms.metered.ca/v1/', 'wss://rms.metered.ca/v2',
      'wss://rms.metered.ca/other/../v1', 'wss://rms.metered.ca/%76%31',
      'wss://rms.metered.ca./v1'].map((endpoint) => `${endpoint}?token=${token}`),
    `${valid}&token=${token}`, `${valid}&extra=value`, `${valid}&key=pk_key`,
    `${valid}#fragment`, `${valid}#`, `${valid}&`, `${valid}\n`, `${valid}\r`, ` ${valid}`,
    ...['sk_secret', 'pk_key', 'a..c', 'a.b.', 'a.b.c.d', 'a.b.c%0A', 'a.b.c+']
      .map((credential) => `wss://rms.metered.ca/v1?token=${credential}`),
    `wss://rms.metered.ca/v1?key=${token}`,
    `wss://rms.metered.ca/v1?%74oken=${token}`,
    `wss://rms.metered.ca/v1?token=${'a'.repeat(LIMITS.message)}.b.c`,
  ];
  for (const url of invalid) {
    assert.throws(() => guardedSocket(url, options), { message: 'Invalid signaling endpoint or JWT query.' });
  }
  assert.equal(created, 1);
});

test('socket guard checks actual encoded frames, SDK overhead, and buffered bytes', () => {
  const events = new Map();
  const failures = [];
  const raw = { readyState: 1, bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(data); }, close() { this.closed = true; },
    addEventListener(type, listener) { events.set(type, listener); }, removeEventListener(type) { events.delete(type); } };
  let limit = 65536;
  const socket = guardedSocket(`wss://rms.metered.ca/v1?token=${input().token}`, {
    create: () => raw, frameLimit: () => limit, fail: (message) => failures.push(message),
  });
  socket.send('x'.repeat(65536));
  assert.equal(raw.sent.length, 1);
  assert.throws(() => socket.send('\u00e9'.repeat(32769)));
  limit = 100;
  const frame = JSON.stringify({ type: 'send', to: 'go', data: 'x'.repeat(50), requestId: '1234567890' });
  assert.ok(bytes(frame) > limit);
  assert.throws(() => socket.send(frame));
  raw.bufferedAmount = 65536;
  assert.throws(() => socket.send('x'));
  let delivered = 0;
  const handler = () => { delivered++; };
  socket.addEventListener('message', handler);
  events.get('message')({ data: 'x'.repeat(65537) });
  assert.equal(delivered, 0);
  assert.equal(raw.closed, true);
  socket.removeEventListener('message', handler);
  assert.equal(events.size, 0);
  assert.equal(failures.length, 4);
  socket.addEventListener('error', handler);
  events.get('error')({ message: 'private details' });
  assert.equal(failures.at(-1), 'WebSocket transport failed.');
  assert.equal(delivered, 0);
});
