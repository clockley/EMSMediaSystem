import { Session } from '../src/session.mjs';

export const input = () => ({ token: 'header.payload.signature', self: 'browser', peer: 'go', room: 'ems-test', relay: false });
export const welcome = () => ({ peerId: 'browser', serverTime: 1000, expiresAt: 1600, maxMessageSize: 65536,
  iceServers: [{ urls: 'stun:example.invalid' }], isReconnect: false });

export function pairStats(localType = 'host') {
  return new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'remote', nominated: true, state: 'succeeded' }],
    ['local', { type: 'local-candidate', candidateType: localType, protocol: 'udp', address: 'secret-address' }],
    ['remote', { type: 'remote-candidate', candidateType: 'host', protocol: 'tcp', address: 'secret-address' }],
  ]);
}

export function clock() {
  let time = 0;
  const timers = new Map();
  let id = 0;
  return {
    now: () => time, wallNow: () => time,
    setTimer: (fn, delay) => { timers.set(++id, { fn, at: time + delay }); return id; },
    clearTimer: (timer) => timers.delete(timer),
    timers,
    advance(ms, fire = true) {
      time += ms;
      if (fire) {
        for (const [key, timer] of [...timers]) {
          if (timer.at <= time && timers.has(key)) { timers.delete(key); timer.fn(); }
        }
      }
    },
  };
}

export const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

export function harness({ greeting = welcome(), stats = pairStats(), deferOffer = false } = {}) {
  const time = clock();
  const reports = [];
  const states = [];
  let client;
  let resolveOffer;
  const channel = {
    label: 'ems-spike', ordered: true, maxRetransmits: null, maxPacketLifeTime: null,
    negotiated: false, readyState: 'connecting', bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(data); },
    close() { this.readyState = 'closed'; },
    open() { this.readyState = 'open'; this.onopen?.(); },
    echo(data) { this.onmessage?.({ data }); },
  };
  const pc = {
    candidates: [], remoteDescriptions: [], created: [], connectionState: 'new', iceConnectionState: 'new',
    createDataChannel(...args) { this.created.push(args); return channel; },
    async createOffer() {
      if (deferOffer) await new Promise((resolve) => { resolveOffer = resolve; });
      return { type: 'offer', sdp: 'test offer' };
    },
    async setLocalDescription(value) { this.localDescription = value; },
    async setRemoteDescription(value) { this.remoteDescriptions.push(value); },
    async addIceCandidate(value) { this.candidates.push(value); },
    async getStats() { return stats; },
    close() { this.connectionState = 'closed'; },
  };
  class Client {
    constructor(options) { this.options = options; this.events = new Map(); this.sent = []; client = this; }
    on(event, handler) { this.events.set(event, handler); }
    off(event) { this.events.delete(event); }
    emit(event, value) { this.events.get(event)?.(value); }
    async connect() { await this.options.tokenProvider(); this.emit('connected', greeting); }
    async subscribe(room) { this.room = room; }
    async send(to, data) { this.sent.push({ to, data }); }
    async close() { this.closed = true; }
  }
  const session = new Session({
    SignallingClient: Client, createPeer: (options) => { pc.options = options; return pc; },
    ...time, random: (buffer) => buffer.fill(73),
    report: (message) => reports.push(message), state: (value) => states.push(value),
  });
  return {
    session, pc, channel, reports, states, time,
    get client() { return client; },
    releaseOffer: () => resolveOffer(),
    join: () => client.emit('presence', { channel: 'ems-test', joined: [{ peerId: 'go' }], left: [] }),
    signal: (data, from = 'go') => client.emit('direct', { from, data }),
  };
}
