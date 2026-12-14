# Phase 1 connectivity harness contract

Experimental only. No EMS presentation actions, pairing backend, or persistent credentials.

## Browser and Go

- Browser: pinned `@metered-ca/realtime` 1.2.1 `SignallingClient` plus native `RTCPeerConnection`. Use documented APIs only. High-level `MeteredPeer` interoperability is NOT established; its internal envelopes are not this contract.
- Signaling endpoint: `wss://rms.metered.ca/v1` (SDK default). No custom endpoint input.
- Both endpoints require distinct, expected JWT subject/peer IDs, an exact shared room, and short-lived JWTs with `subscribe`, `presence`, `send` permissions. Provider secrets never enter either client. ICE servers come from the authenticated welcome (`metadata.iceServers` in Go, `connected.iceServers` in SDK).
- Go environment: `EMS_REMOTE_TOKEN`, `EMS_REMOTE_ROOM`, `EMS_REMOTE_SELF_ID`, `EMS_REMOTE_PEER_ID`. Optional `EMS_REMOTE_RELAY_ONLY=1` forces relay candidates. Run ends within ten minutes, token expiry, disconnect, or failure. No automatic reconnect in this spike.
- Browser runtime form: password JWT input, expected own ID, expected Go ID, room, relay-only checkbox. Never persist inputs, log tokens/SDP/IP addresses, put credentials in page/QR URLs, or use build-time secrets. Metered's documented WSS handshake requires a short-lived JWT query parameter; allow it ONLY on `wss://rms.metered.ca/v1`, never log/capture the handshake URL. This exception does not permit provider keys or long-lived credentials. Clear token field after connect. Close resources on stop/pagehide, disconnect, error, and timeout. Session at most ten minutes or token expiry; connection setup timeout 45 seconds.
- Browser is always offerer, after seeing the expected Go peer in room presence. Go is answerer. Reject own-ID mismatch, missing/expired welcome expiry, unexpected SDP types, duplicate offers, unbounded candidates, oversized messages. Ignore messages from other server-stamped peer IDs. End the run if expected peer leaves.
- `SignallingClient.send(expectedGoID, data)` transports SDP/ICE ONLY. Go uses outer `{type:"send",to:expectedBrowserID,data}`. Incoming Go outer envelope is `{type:"direct",from:expectedBrowserID,data}`. Both require presence of expected peer in exact room before processing signals.
- SDP payload: `{kind:"offer",sdp:"..."}` / `{kind:"answer",sdp:"..."}`. ICE payload: `{kind:"ice",candidate:RTCIceCandidateInit|null}`. Matches Metered's documented raw WebRTC signaling guide. Queue up to 128 incoming candidates until remote SDP set; null means end-of-candidates. Serialized signal handling, bounded queue. Outgoing WSS frames <= 65536 bytes; Go outbound queue <= 64.
- Browser creates ONE reliable ordered DataChannel labelled `ems-spike`, no retransmit/lifetime limits. No media tracks. Go accepts only this channel and echoes each received string or binary message unchanged using actual DataChannel send, never signaling. Maximum message 16384 bytes, at most 64 messages per session, maximum buffered send bytes 65536. Invalid channels/messages end the run.
- Browser probes: explicit button sends a short JSON ping string and a 16384-byte random binary buffer, verifies exact returned contents/types, uses a five-second response deadline, permits one probe at a time and at most 16 probe runs. Report RTT and binary integrity only after verified responses. Clear pending probe on close. No arbitrary user text or presentation data.
- Report elapsed connection time on DataChannel open. Read actual selected ICE pair from `getStats()` transport `selectedCandidatePairId` (fallback only nominated succeeded pair); show local/remote candidate type and protocol, never addresses. In relay-only mode require actual local candidate type `relay` before reporting pass. If statistics unavailable, report unverified, not passed.

## Browser build

Independent `web/` package and Yarn lockfile (root project uses Yarn). Pin dependencies exactly. Plain HTML/CSS/ES modules, mobile-accessible labelled form and log/status area. No images needed. Bundle SDK locally (no runtime CDN). Build to `web/dist/`, include Cloudflare Pages `_headers` with restrictive CSP, no-referrer and no-store for this diagnostic app. No service worker or install promise yet. Add focused Node unit tests for protocol/probe validation if useful. No root app/package/build modifications.

## Gate

Offline tests and builds do not prove Metered service connectivity, TURN fallback, mobile browser support, quotas or service licensing. Record those separately as pending. Proposed hosted address is `https://remote.ems.church`; production Worker address is `https://remote-api.ems.church` in Phase 2. Do not deploy or change DNS automatically.
