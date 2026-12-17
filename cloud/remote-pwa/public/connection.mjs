// One phone-to-EMS WebRTC connection. The phone always offers; the desktop
// answers. Signaling (Metered Realtime) carries only SDP and ICE and is closed
// as soon as the data channel opens. Browser APIs are injected so the whole
// negotiation is testable without a browser.

import {
  CHANNEL_LABEL,
  LIMITS,
  parseSignalData,
  parseSignalFrame,
  signalingUrl,
  validateWelcome,
} from "./protocol.mjs";

// A direct attempt that has not produced a path by now is unlikely to; the next
// attempt goes through the relay instead. Relay setup over TLS can be slow.
const DIRECT_SETUP_MS = 25_000;
const RELAY_SETUP_MS = 45_000;
const HOST_WAIT_MS = 15_000;
const DISCONNECTED_GRACE_MS = 1_500;
const EARLY_OFFER_ID = "offer-1";

export class RemoteConnection {
  /**
   * creds: { token, room, selfId, hostPeerId } from the Worker.
   * Events: onStatus(code), onOpen(), onMessage(string | ArrayBuffer), onClose(reason).
   */
  constructor({
    creds,
    createSocket = (url) => new WebSocket(url),
    createPeer = (config) => new RTCPeerConnection(config),
    // Wrapped: browsers throw "Illegal invocation" if these are called as methods.
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (handle) => clearTimeout(handle),
    onStatus = () => {},
    onOpen = () => {},
    onMessage = () => {},
    onClose = () => {},
    onDiag = () => {},
    relayOnly = false,
  }) {
    Object.assign(this, { creds, createSocket, createPeer, setTimer, clearTimer, onStatus, onOpen, onMessage, onClose, onDiag, relayOnly });
    // Secret-free facts for the "Connection details" panel: stages and
    // candidate types only, never addresses, SDP or credentials.
    this.diag = { relayOnly, signaling: "connecting", host: "unknown", ice: "new", gathered: { host: 0, srflx: 0, relay: 0 }, path: "" };
    this.closed = false;
    this.opened = false;
    this.disconnectTimer = null;
    this.hostPresent = null; // unknown until the first room roster
    this.awaitingDelivery = false;
    this.localOffer = null;
    this.answerReceived = false;
    this.remoteSet = false;
    this.pendingIce = [];
    this.outIce = [];
    this.offerSent = false;
    this.candidateCount = 0;
    this.frameLimit = LIMITS.frame;
    this.welcomed = false;
  }

  note(patch) {
    Object.assign(this.diag, patch);
    this.onDiag({ ...this.diag, gathered: { ...this.diag.gathered } });
  }

  start() {
    const { token, room, selfId } = this.creds;
    this.setupTimer = this.setTimer(() => this.fail("setup_timeout"), this.relayOnly ? RELAY_SETUP_MS : DIRECT_SETUP_MS);
    this.onStatus("signaling");
    try {
      this.ws = this.createSocket(signalingUrl(token));
    } catch {
      this.fail("signaling_failed");
      return;
    }
    this.ws.onmessage = (event) => {
      if (this.closed) return;
      try {
        this.signal(parseSignalFrame(event.data), room, selfId);
      } catch {
        this.fail("negotiation_failed");
      }
    };
    // Once the answer is applied the data channel can finish opening without
    // signaling, and mobile networks often drop idle sockets mid-negotiation.
    this.ws.onerror = () => this.opened || this.answerReceived || this.fail("signaling_failed");
    this.ws.onclose = () => {
      this.note({ signaling: "closed" });
      if (!this.opened && !this.answerReceived) this.fail("signaling_closed");
    };
  }

  signal(frame, room, selfId) {
    if (!frame) throw new Error("bad frame");
    if (!this.welcomed) {
      const welcome = validateWelcome(frame, selfId);
      if (typeof this.creds.hostPeerId !== "string" || !this.creds.hostPeerId || this.creds.hostPeerId === selfId) {
        throw new Error("invalid host identity");
      }
      this.welcomed = true;
      this.frameLimit = welcome.frameLimit;
      this.note({ signaling: "ready", iceServers: welcome.iceServers.length });
      this.sendFrame({ type: "subscribe", channel: room, requestId: "subscribe-1" });
      this.pc = this.createPeer({
        iceServers: welcome.iceServers,
        ...(this.relayOnly ? { iceTransportPolicy: "relay" } : {}),
      });
      this.wirePeer();
      void this.prepareOffer();
      this.hostTimer = this.setTimer(() => {
        if (!this.hostPresent && !this.answerReceived) this.onStatus("waiting_host");
      }, HOST_WAIT_MS);
      return;
    }
    switch (frame.type) {
      case "presence":
        if (frame.channel !== room) return;
        this.hostPresent ??= false;
        if (Array.isArray(frame.left) && frame.left.some((p) => p?.peerId === this.creds.hostPeerId)) {
          if (!this.opened) {
            if (this.offerSent && !this.answerReceived) {
              this.fail("signaling_closed");
              return;
            }
            this.hostPresent = false;
            this.note({ host: "absent" });
            if (!this.answerReceived) this.onStatus("waiting_host");
          }
        }
        if (Array.isArray(frame.joined) && frame.joined.some((p) => p?.peerId === this.creds.hostPeerId)) {
          this.hostPresent = true;
          this.note({ host: "present" });
          this.sendOfferWhenReady();
        }
        return;
      case "direct":
        if (frame.from !== this.creds.hostPeerId || !this.offerSent) return;
        this.direct(parseSignalData(frame.data));
        return;
      case "ack":
        if (this.awaitingDelivery && frame.requestId === EARLY_OFFER_ID && frame.ok === true) this.confirmDelivery();
        return;
      case "error":
        // Only a definite rejection permits retrying the offer. The host may
        // have joined in the meantime, or may still be starting up.
        if (this.awaitingDelivery && frame.requestId === EARLY_OFFER_ID && frame.code === "peer_not_found") {
          this.awaitingDelivery = false;
          this.offerSent = false;
          this.hostPresent ??= false;
          this.sendOfferWhenReady();
          return;
        }
        this.fail("signaling_failed");
        return;
      case "going_away":
        this.fail("signaling_failed");
        return;
      default:
        return; // pong and anything else are ignored
    }
  }

  wirePeer() {
    const pc = this.pc;
    pc.onicecandidate = (event) => {
      const candidate = event.candidate ? event.candidate.toJSON() : null;
      const type = /\btyp (host|srflx|relay)\b/.exec(candidate?.candidate || "")?.[1];
      if (type) {
        this.diag.gathered[type] += 1;
        this.note({});
      }
      if (!this.offerSent || this.awaitingDelivery) this.outIce.push(candidate);
      else this.sendSignal({ kind: "ice", candidate });
    };
    const checkPath = () => {
      const states = [pc.iceConnectionState, pc.connectionState];
      if (states.includes("failed") || states.includes("closed")) {
        this.fail(this.opened ? "connection_lost" : "connection_failed");
      } else if (this.opened && states.includes("disconnected")) {
        if (this.disconnectTimer === null) {
          const timer = this.setTimer(() => {
            if (this.disconnectTimer !== timer) return;
            if ([pc.iceConnectionState, pc.connectionState].includes("disconnected")) this.fail("connection_lost");
          }, DISCONNECTED_GRACE_MS);
          this.disconnectTimer = timer;
          this.onStatus("disconnected");
        }
      } else {
        this.clearTimer(this.disconnectTimer);
        this.disconnectTimer = null;
      }
    };
    pc.oniceconnectionstatechange = () => {
      this.note({ ice: pc.iceConnectionState });
      checkPath();
    };
    pc.onconnectionstatechange = checkPath;
    pc.ondatachannel = (event) => {
      try { event.channel.close(); } catch { /* ignore */ }
    };
  }

  async prepareOffer() {
    try {
      const channel = this.pc.createDataChannel(CHANNEL_LABEL, { ordered: true });
      this.channel = channel;
      channel.binaryType = "arraybuffer";
      channel.onopen = () => this.channelOpen();
      channel.onmessage = (event) => {
        if (this.closed || (typeof event.data !== "string" && !(event.data instanceof ArrayBuffer))) return;
        // ICE state can lag behind a recovered data channel after a handoff.
        if (this.disconnectTimer !== null) {
          this.clearTimer(this.disconnectTimer);
          this.disconnectTimer = null;
        }
        this.onMessage(event.data);
      };
      channel.onclose = () => this.fail("connection_lost");
      channel.onerror = () => this.fail("connection_lost");
      const offer = await this.pc.createOffer();
      if (this.closed) return;
      if (typeof offer.sdp !== "string" || offer.sdp.length === 0 || offer.sdp.length > LIMITS.sdp) throw new Error("bad offer");
      await this.pc.setLocalDescription(offer);
      if (this.closed) return;
      this.localOffer = offer.sdp;
      this.sendOfferWhenReady();
    } catch {
      this.fail("negotiation_failed");
    }
  }

  sendOfferWhenReady() {
    if (!this.localOffer || this.hostPresent === false || this.offerSent || this.closed) return;
    this.onStatus("connecting");
    // Metered can deliver directly to the Worker-provided peer ID while
    // subscribe is in flight. Keep ICE queued until delivery is confirmed.
    this.awaitingDelivery = this.hostPresent === null;
    this.sendSignal({ kind: "offer", sdp: this.localOffer }, this.awaitingDelivery ? EARLY_OFFER_ID : undefined);
    this.offerSent = true;
    if (!this.awaitingDelivery) this.confirmDelivery();
  }

  confirmDelivery() {
    this.awaitingDelivery = false;
    for (const candidate of this.outIce.splice(0)) this.sendSignal({ kind: "ice", candidate });
  }

  async direct(data) {
    if (!data) return;
    try {
      if (data.kind === "answer") {
        if (this.answerReceived) return;
        if (this.awaitingDelivery) this.confirmDelivery();
        this.answerReceived = true;
        await this.pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
        while (!this.closed && this.pendingIce.length) await this.pc.addIceCandidate(this.pendingIce.shift());
        this.remoteSet = true;
      } else if (data.kind === "ice") {
        if (++this.candidateCount > LIMITS.candidates) throw new Error("too many candidates");
        if (!this.remoteSet) this.pendingIce.push(data.candidate);
        else await this.pc.addIceCandidate(data.candidate);
      }
    } catch {
      this.fail("negotiation_failed");
    }
  }

  // Only switch ICE policy when a host was available to try the current one.
  shouldSwitchRoute(reason) {
    if (this.opened || !this.offerSent || this.awaitingDelivery) return false;
    return reason === "connection_failed" || reason === "connection_lost" ||
      (reason === "setup_timeout" && (this.hostPresent || this.answerReceived));
  }

  channelOpen() {
    if (this.closed || this.opened) return;
    this.opened = true;
    this.clearTimer(this.setupTimer);
    this.clearTimer(this.hostTimer);
    this.closeSignaling(); // the data channel is up; signaling is no longer needed
    this.onOpen();
    void this.inspectPath();
  }

  /** Reports the kind of path in use (direct, via NAT discovery, or relayed). */
  async inspectPath() {
    try {
      const stats = await this.pc.getStats();
      let pairId = null;
      stats.forEach((r) => { if (r.type === "transport" && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId; });
      let pair = pairId ? stats.get(pairId) : null;
      if (!pair) stats.forEach((r) => { if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r; });
      if (!pair) return;
      const local = stats.get(pair.localCandidateId);
      const remote = stats.get(pair.remoteCandidateId);
      this.note({ path: `${local?.candidateType ?? "?"}/${local?.protocol ?? "?"} to ${remote?.candidateType ?? "?"}` });
    } catch {
      /* statistics are optional */
    }
  }

  sendSignal(data, requestId) {
    this.sendFrame({ type: "send", to: this.creds.hostPeerId, data, requestId });
  }

  sendFrame(frame) {
    const text = JSON.stringify(frame);
    if (text.length > this.frameLimit) throw new Error("frame too large");
    if (this.ws && this.ws.readyState === 1) this.ws.send(text);
  }

  /** Sends a text message on the data channel. Returns false if not open. */
  send(text) {
    if (!this.opened || this.closed || this.channel?.readyState !== "open") return false;
    try {
      this.channel.send(text);
      return true;
    } catch {
      return false;
    }
  }

  closeSignaling() {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.onmessage = ws.onerror = ws.onclose = null;
    try { ws.close(); } catch { /* ignore */ }
  }

  fail(reason) {
    if (this.closed) return;
    this.close();
    this.onClose(reason, { ...this.diag, gathered: { ...this.diag.gathered } });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer(this.disconnectTimer);
    this.clearTimer(this.setupTimer);
    this.clearTimer(this.hostTimer);
    this.closeSignaling();
    this.pendingIce.length = this.outIce.length = 0;
    if (this.channel) {
      this.channel.onopen = this.channel.onmessage = this.channel.onclose = this.channel.onerror = null;
      try { this.channel.close(); } catch { /* ignore */ }
    }
    if (this.pc) {
      this.pc.onicecandidate = this.pc.onconnectionstatechange = this.pc.oniceconnectionstatechange = this.pc.ondatachannel = null;
      try { this.pc.close(); } catch { /* ignore */ }
    }
  }
}
