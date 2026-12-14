import { LIMITS, Probe, bytes, requireValid, selectedPair, validateInputs, validateSignal, validateWelcome } from './protocol.mjs';
import { guardedSocket } from './transport.mjs';

export class Session {
  constructor({ SignallingClient, createPeer = (options) => new RTCPeerConnection(options),
    createSocket = (url) => new WebSocket(url), now = () => performance.now(),
    wallNow = () => Date.now(), random = (buffer) => crypto.getRandomValues(buffer),
    setTimer = setTimeout, clearTimer = clearTimeout, report = () => {}, state = () => {} }) {
    Object.assign(this, { SignallingClient, createPeer, createSocket, now, wallNow, random, setTimer, clearTimer, report, state });
    this.closed = false;
    this.started = false;
    this.incoming = [];
    this.outgoing = [];
    this.candidates = [];
    this.handlers = [];
    this.signalCount = 0;
    this.candidateCount = 0;
    this.outgoingCount = 0;
    this.frameLimit = LIMITS.frame;
  }

  async start(inputs) {
    requireValid(!this.started, 'Start a fresh session.');
    this.started = true;
    this.config = validateInputs(inputs);
    let token = inputs.token;
    inputs.token = '';
    this.forgetToken = () => { token = ''; };
    this.startTime = this.now();
    this.deadline = this.startTime + LIMITS.sessionMs;
    this.wallDeadline = this.wallNow() + LIMITS.sessionMs;
    this.setupWallDeadline = this.wallNow() + LIMITS.setupMs;
    this.setupTimer = this.setTimer(() => this.stop('Connection setup timed out (45 seconds).'), LIMITS.setupMs);
    this.sessionTimer = this.setTimer(() => this.stop('Session time limit reached.'), LIMITS.sessionMs);
    this.state({ active: true, probe: false });
    try {
      this.client = new this.SignallingClient({
        tokenProvider: async () => {
          requireValid(!this.closed && token, 'No reusable credential. Start a fresh run.');
          const value = token;
          token = '';
          return value;
        },
        reconnect: false,
        autoResubscribe: false,
        webSocketFactory: (url) => {
          try {
            requireValid(this.alive(), 'Session ended.');
            return guardedSocket(url, {
              create: this.createSocket, frameLimit: () => this.frameLimit,
              fail: (message) => this.stop(message),
            });
          } catch {
            this.stop('Signaling transport rejected.');
            throw new Error('Signaling transport rejected.');
          }
        },
      });
      this.on('connected', (welcome) => this.welcome(welcome));
      this.on('presence', (event) => this.presence(event));
      this.on('direct', (event) => this.direct(event));
      for (const event of ['disconnected', 'server-error', 'going-away', 'token-provider-error']) {
        this.on(event, () => this.stop('Signaling ended or failed. Start a fresh run.'));
      }
      await this.client.connect();
      if (!this.alive()) return;
      requireValid(this.pc, 'Authenticated welcome missing.');
      await this.client.subscribe(this.config.room);
      if (!this.alive()) return;
      this.subscribed = true;
      this.report('Authenticated; waiting for the expected Go peer in the exact room.');
      this.maybeOffer();
    } catch {
      this.stop('Connection failed. Check JWT permissions, expiry, quota, and network.');
    } finally {
      this.forgetToken();
    }
  }

  on(event, handler) {
    const safe = (value) => {
      if (!this.alive()) return;
      try { handler(value); } catch { this.stop('Signaling validation failed.'); }
    };
    this.handlers.push([event, safe]);
    this.client.on(event, safe);
  }

  alive() {
    if (this.closed) return false;
    if (this.now() >= this.deadline || this.wallNow() >= this.wallDeadline) {
      this.stop('Session expired.');
      return false;
    }
    if (!this.opened && (this.now() - this.startTime >= LIMITS.setupMs || this.wallNow() >= this.setupWallDeadline)) {
      this.stop('Connection setup timed out (45 seconds).');
      return false;
    }
    return true;
  }

  welcome(welcome) {
    requireValid(!this.pc, 'Duplicate welcome.');
    const validated = validateWelcome(welcome, this.config.self);
    this.frameLimit = validated.frameLimit;
    this.deadline = Math.min(this.deadline, this.now() + validated.ttl);
    this.wallDeadline = Math.min(this.wallDeadline, this.wallNow() + validated.ttl);
    this.clearTimer(this.sessionTimer);
    this.sessionTimer = this.setTimer(() => this.stop('Session expired.'), Math.max(0, this.deadline - this.now()));
    this.pc = this.createPeer({ iceServers: validated.iceServers, iceTransportPolicy: this.config.relay ? 'relay' : 'all' });
    this.pc.onicecandidate = (event) => {
      if (!this.alive()) return;
      try { this.sendSignal({ kind: 'ice', candidate: event.candidate?.toJSON() ?? null }); }
      catch { this.stop('Outgoing ICE signaling failed.'); }
    };
    const checkConnection = () => {
      if (['failed', 'disconnected', 'closed'].includes(this.pc?.connectionState) ||
          ['failed', 'disconnected', 'closed'].includes(this.pc?.iceConnectionState)) {
        this.stop('Peer connection lost. Start a fresh run.');
      }
    };
    this.pc.onconnectionstatechange = checkConnection;
    this.pc.oniceconnectionstatechange = checkConnection;
    this.pc.ondatachannel = (event) => {
      event.channel.close();
      this.stop('Unexpected additional DataChannel.');
    };
  }

  presence(event) {
    if (event.channel !== this.config.room) return;
    requireValid(Array.isArray(event.joined) && Array.isArray(event.left), 'Invalid room presence.');
    if (event.left.some((p) => p?.peerId === this.config.peer)) {
      this.stop('Expected Go peer left the room.');
      return;
    }
    if (event.joined.some((p) => p?.peerId === this.config.peer)) this.peerPresent = true;
    this.maybeOffer();
  }

  maybeOffer() {
    if (!this.subscribed || !this.peerPresent || this.offered || !this.alive()) return;
    this.offered = true;
    this.enqueue(async () => {
      this.channel = this.pc.createDataChannel('ems-spike', { ordered: true });
      const channel = this.channel;
      requireValid(channel.label === 'ems-spike' && channel.ordered && channel.maxRetransmits == null &&
        channel.maxPacketLifeTime == null && !channel.negotiated, 'Invalid DataChannel configuration.');
      channel.binaryType = 'arraybuffer';
      this.probe = new Probe({
        now: this.now, wallNow: this.wallNow, random: this.random, setTimer: this.setTimer, clearTimer: this.clearTimer,
        onFailure: () => this.stop('Probe response timed out (5 seconds).'),
        onResult: (result) => { void this.probeResult(result); },
      });
      channel.onopen = () => { void this.channelOpen(); };
      channel.onmessage = (event) => {
        if (!this.alive()) return;
        try { this.probe.receive(event.data); }
        catch { this.stop('DataChannel echo rejected: invalid type, contents, size, sequence, or budget.'); }
      };
      channel.onerror = () => this.stop('DataChannel failed.');
      channel.onclose = () => this.stop('DataChannel closed. Start a fresh run.');
      const offer = await this.pc.createOffer();
      if (!this.alive()) return;
      requireValid(offer.type === 'offer' && typeof offer.sdp === 'string' && bytes(offer.sdp) > 0 &&
        bytes(offer.sdp) <= LIMITS.frame / 2, 'Invalid local offer.');
      await this.pc.setLocalDescription(offer);
      if (this.alive()) this.sendSignal({ kind: 'offer', sdp: offer.sdp });
    });
  }

  direct(event) {
    if (event.from !== this.config.peer || !this.peerPresent) return;
    requireValid(++this.signalCount <= LIMITS.signals, 'Incoming signal limit exceeded.');
    const data = validateSignal(event.data);
    this.enqueue(async () => {
      if (data.kind === 'answer') {
        requireValid(this.offered && !this.answered, 'Unexpected or duplicate answer.');
        this.answered = true;
        await this.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
        if (!this.alive()) return;
        this.remoteSet = true;
        while (this.candidates.length && this.alive()) {
          await this.pc.addIceCandidate(this.candidates.shift());
        }
      } else {
        requireValid(++this.candidateCount <= LIMITS.candidates, 'Incoming candidate limit exceeded.');
        if (!this.remoteSet) this.candidates.push(data.candidate);
        else await this.pc.addIceCandidate(data.candidate);
      }
    });
  }

  enqueue(task) {
    requireValid(this.incoming.length < LIMITS.queue, 'Incoming signaling queue full.');
    this.incoming.push(task);
    void this.drainIncoming();
  }

  async drainIncoming() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.incoming.length && this.alive()) await this.incoming.shift()();
    } catch { this.stop('Peer negotiation rejected: invalid SDP, ICE, sequence, or queue limit.'); }
    finally { this.processing = false; }
  }

  sendSignal(data) {
    if (!this.alive()) return;
    requireValid(this.peerPresent && this.subscribed && this.outgoing.length < LIMITS.outgoing &&
      ++this.outgoingCount <= LIMITS.signals, 'Outgoing signaling budget exceeded.');
    this.outgoing.push(data);
    void this.drainOutgoing();
  }

  async drainOutgoing() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.outgoing.length && this.alive()) {
        const data = this.outgoing.shift();
        // The socket adapter checks the actual SDK frame, including requestId.
        requireValid(bytes(JSON.stringify({ type: 'send', to: this.config.peer, data })) <= this.frameLimit, 'Signal too large.');
        await this.client.send(this.config.peer, data);
      }
    } catch { this.stop('Signaling send failed or exceeded its limit.'); }
    finally { this.sending = false; }
  }

  async inspectPair() {
    let pair = null;
    try { pair = selectedPair(await this.pc.getStats()); } catch { /* Unavailable is not a pass. */ }
    if (!this.alive()) return null;
    if (!pair) {
      this.report('Selected ICE pair unavailable: UNVERIFIED, not passed.');
      return null;
    }
    this.report(`Selected ICE: local ${pair.localType}/${pair.localProtocol}; remote ${pair.remoteType}/${pair.remoteProtocol}.`);
    if (this.config.relay && pair.localType !== 'relay') {
      this.stop('Relay-only verification failed: selected local candidate is not relay.');
      return null;
    }
    return pair;
  }

  async channelOpen() {
    if (!this.alive() || this.opened) return;
    this.opened = true;
    this.clearTimer(this.setupTimer);
    this.report(`DataChannel open; connection time ${Math.round(this.now() - this.startTime)} ms.`);
    await this.inspectPair();
    if (this.alive()) this.state({ active: true, probe: true });
  }

  runProbe() {
    if (!this.alive()) return;
    this.state({ active: true, probe: false });
    try { this.probe.begin(this.channel); }
    catch { this.stop('Probe cannot start: channel, concurrency, or send budget limit.'); }
  }

  async probeResult(result) {
    if (!this.alive()) return;
    this.report(`Probe ${result.run}: exact text echo ${result.textRtt.toFixed(1)} ms RTT; 16384-byte binary integrity verified, ${result.binaryRtt.toFixed(1)} ms RTT.`);
    const pair = await this.inspectPair();
    if (!this.alive()) return;
    this.report(pair ? 'Probe PASSED: echoes and selected ICE pair verified.' : 'Echoes verified; connectivity result UNVERIFIED without selected ICE statistics.');
    this.state({ active: true, probe: this.probe.runs < LIMITS.probes });
    if (this.probe.runs === LIMITS.probes) this.report('16-probe limit reached. Stop or wait for session expiry.');
  }

  stop(message = 'Stopped. Start a fresh run to connect again.') {
    if (this.closed) return;
    this.closed = true;
    this.forgetToken?.();
    this.clearTimer(this.setupTimer);
    this.clearTimer(this.sessionTimer);
    this.probe?.close();
    this.incoming.length = this.outgoing.length = this.candidates.length = 0;
    for (const [event, handler] of this.handlers) this.client?.off(event, handler);
    this.handlers.length = 0;
    if (this.channel) {
      this.channel.onopen = this.channel.onmessage = this.channel.onerror = this.channel.onclose = null;
      try { this.channel.close(); } catch { /* Continue cleanup. */ }
    }
    if (this.pc) {
      this.pc.onicecandidate = this.pc.onconnectionstatechange = this.pc.oniceconnectionstatechange = this.pc.ondatachannel = null;
      try { this.pc.close(); } catch { /* Continue cleanup. */ }
    }
    try { Promise.resolve(this.client?.close()).catch(() => {}); } catch { /* Already closed. */ }
    this.report(message);
    this.state({ active: false, probe: false });
  }
}
