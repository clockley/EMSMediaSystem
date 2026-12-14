export const LIMITS = Object.freeze({
  frame: 65536, message: 16384, messages: 64, probes: 16,
  candidates: 128, signals: 256, queue: 128, outgoing: 64,
  sessionMs: 600000, setupMs: 45000, probeMs: 5000,
});

const encoder = new TextEncoder();
export const bytes = (value) => encoder.encode(value).byteLength;
export const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

export function validateInputs({ token, self, peer, room, relay }) {
  const id = (value) => typeof value === 'string' && /^[!-~]{1,128}$/.test(value);
  requireValid(id(self) && id(peer) && self !== peer, 'Enter distinct own and Go IDs (1-128 non-space ASCII characters).');
  requireValid(id(room) && !/[*?#]/.test(room) && !room.startsWith('_'), 'Enter an exact, non-reserved room name.');
  requireValid(typeof token === 'string' && bytes(token) <= LIMITS.message && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token), 'Enter a short-lived JWT, not a provider key.');
  requireValid(typeof relay === 'boolean', 'Invalid relay policy.');
  return { self, peer, room, relay };
}

export function validateWelcome(welcome, self) {
  requireValid(isRecord(welcome) && welcome.peerId === self && !welcome.isReconnect, 'Welcome identity mismatch or unexpected reconnect.');
  requireValid(Number.isSafeInteger(welcome.serverTime) && welcome.serverTime > 0 &&
    Number.isSafeInteger(welcome.expiresAt) && welcome.expiresAt > welcome.serverTime, 'Welcome expiry is missing or expired.');
  requireValid(Number.isInteger(welcome.maxMessageSize) && welcome.maxMessageSize > 0 &&
    welcome.maxMessageSize <= LIMITS.frame, 'Invalid signaling message limit.');
  requireValid(welcome.iceServers === undefined || Array.isArray(welcome.iceServers), 'Invalid welcome ICE configuration.');
  return {
    ttl: Math.min(LIMITS.sessionMs, (welcome.expiresAt - welcome.serverTime) * 1000),
    frameLimit: welcome.maxMessageSize,
    iceServers: welcome.iceServers ?? [],
  };
}

export function validateSignal(data) {
  requireValid(isRecord(data) && bytes(JSON.stringify(data)) <= LIMITS.frame, 'Invalid or oversized signal.');
  if (data.kind === 'answer') {
    requireValid(typeof data.sdp === 'string' && bytes(data.sdp) > 0 && bytes(data.sdp) <= LIMITS.frame / 2, 'Invalid answer.');
    return { kind: 'answer', sdp: data.sdp };
  }
  requireValid(data.kind === 'ice' && Object.prototype.hasOwnProperty.call(data, 'candidate'), 'Unexpected signal type.');
  if (data.candidate === null) return { kind: 'ice', candidate: null };
  const c = data.candidate;
  requireValid(isRecord(c) && typeof c.candidate === 'string' && bytes(c.candidate) <= LIMITS.frame / 2, 'Invalid ICE candidate.');
  requireValid(c.sdpMid == null || typeof c.sdpMid === 'string', 'Invalid ICE media ID.');
  requireValid(c.sdpMLineIndex == null || (Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 65535), 'Invalid ICE media index.');
  requireValid(c.usernameFragment == null || typeof c.usernameFragment === 'string', 'Invalid ICE username fragment.');
  return { kind: 'ice', candidate: {
    candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex,
    usernameFragment: c.usernameFragment,
  } };
}

export function selectedPair(stats) {
  let pair;
  let referenced = false;
  const fallback = [];
  for (const item of stats.values()) {
    if (item.type === 'transport' && item.selectedCandidatePairId) {
      referenced = true;
      const selected = stats.get(item.selectedCandidatePairId);
      if (selected?.type === 'candidate-pair') pair = selected;
    }
    if (item.type === 'candidate-pair' && item.nominated === true && item.state === 'succeeded') fallback.push(item);
  }
  // Multiple nominated pairs are ambiguous; never guess the active transport.
  if (!referenced && fallback.length === 1) pair = fallback[0];
  if (!pair) return null;
  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  const types = ['host', 'srflx', 'prflx', 'relay'];
  const protocols = ['udp', 'tcp'];
  if (!types.includes(local?.candidateType) || !types.includes(remote?.candidateType) ||
      !protocols.includes(local?.protocol) || !protocols.includes(remote?.protocol)) return null;
  // Only return allowlisted values, never addresses or arbitrary stats strings.
  return {
    localType: local.candidateType, localProtocol: local.protocol,
    remoteType: remote.candidateType, remoteProtocol: remote.protocol,
  };
}

export class Probe {
  constructor({ now, wallNow = now, random, setTimer = setTimeout, clearTimer = clearTimeout, onResult, onFailure }) {
    Object.assign(this, { now, wallNow, random, setTimer, clearTimer, onResult, onFailure });
    this.runs = 0;
    this.messages = 0;
    this.pending = null;
  }

  begin(channel) {
    requireValid(!this.pending && this.runs < LIMITS.probes, 'Probe already pending or run limit reached.');
    requireValid(channel.readyState === 'open', 'DataChannel is not open.');
    const text = JSON.stringify({ kind: 'ping', run: this.runs + 1 });
    const binary = new Uint8Array(LIMITS.message);
    this.random(binary);
    requireValid(this.messages + 4 <= LIMITS.messages &&
      channel.bufferedAmount + bytes(text) + binary.byteLength <= LIMITS.frame, 'DataChannel send budget exceeded.');
    this.runs++;
    this.messages += 2;
    const pending = { text, binary, start: this.now(), wallStart: this.wallNow(), textRtt: null, binaryRtt: null };
    this.pending = pending;
    pending.timer = this.setTimer(() => {
      this.close();
      this.onFailure();
    }, LIMITS.probeMs);
    channel.send(text);
    channel.send(binary.buffer);
  }

  receive(data) {
    const pending = this.pending;
    requireValid(pending && this.now() - pending.start < LIMITS.probeMs &&
      this.wallNow() - pending.wallStart < LIMITS.probeMs, 'Unsolicited or late DataChannel message.');
    requireValid(++this.messages <= LIMITS.messages, 'DataChannel message limit exceeded.');
    const rtt = this.now() - pending.start;
    if (typeof data === 'string') {
      requireValid(bytes(data) <= LIMITS.message && pending.textRtt === null && data === pending.text, 'Text echo mismatch or duplicate.');
      pending.textRtt = rtt;
    } else {
      requireValid(data instanceof ArrayBuffer && data.byteLength === LIMITS.message && pending.binaryRtt === null, 'Binary echo type, size, or sequence mismatch.');
      const received = new Uint8Array(data);
      requireValid(received.every((value, i) => value === pending.binary[i]), 'Binary echo integrity failed.');
      pending.binaryRtt = rtt;
    }
    if (pending.textRtt !== null && pending.binaryRtt !== null) {
      this.close();
      this.onResult({ run: this.runs, textRtt: pending.textRtt, binaryRtt: pending.binaryRtt });
    }
  }

  close() {
    if (this.pending) this.clearTimer(this.pending.timer);
    this.pending = null;
  }
}
