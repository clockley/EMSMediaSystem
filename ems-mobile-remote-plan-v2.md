# EMS / Illuminated Worship — Mobile Remote Implementation Plan

## 1. Objective

Provide an account-free, installation-free mobile remote for EMS. A pastor or guest speaker scans a QR code, receives desktop operator approval, and can browse presentation thumbnails and select items or slides over Wi-Fi or cellular data. Keep the initial release focused on low-bandwidth control, not live video or audio.

**User-facing promise:** Your phone is your remote. Scan, connect, present.

## 2. Architecture

| Component | Technology / responsibility |
|---|---|
| Mobile interface | Hosted PWA on Cloudflare Pages (e.g. `remote.illuminatedworship.com`) |
| Trusted backend | Cloudflare Worker for pairing, authorization and short-lived Metered credentials; transactional session storage as needed |
| Signaling and peer discovery | Metered Realtime |
| NAT traversal and relay | Metered STUN/TURN |
| Desktop networking | Go sidecar using Pion WebRTC and Metered’s documented JSON-over-WebSocket signaling protocol |
| Application transport | Reliable WebRTC DataChannels for commands, state and binary thumbnails |
| Desktop integration | Bidirectional JSON-RPC over stdio to the main process; existing Electron IPC to the control renderer |

```mermaid
flowchart TD
    PWA[Phone PWA: Metered JS SDK] -->|HTTPS| Pages[Cloudflare Pages]
    PWA -->|Pairing| Worker[Cloudflare Worker]
    Go[Go remote sidecar: Pion] -->|Registration and authorization| Worker
    PWA <-->|Signaling| Metered[Metered Realtime]
    Go <-->|JSON over WSS| Metered
    PWA <-->|Encrypted WebRTC DataChannels| Go
    PWA <-->|Relay if needed| TURN[Metered TURN]
    TURN <-->|Relay if needed| Go
    Go <-->|Bidirectional JSON-RPC over stdio| Main[Electron main process]
    Main <-->|Existing Electron IPC| Control[Control renderer]
```

Only the phone loads the hosted PWA. EMS provides a small visible pairing and device-management dialog in its existing control renderer. Do not add a dedicated Electron networking renderer, PeerJS, PeerServer, or a self-hosted signaling server. Use Metered for signaling and STUN/TURN initially.

### 2.1 Dependencies and responsibilities

| Dependency | Purpose |
|---|---|
| `@metered-ca/realtime` (PWA only) | Managed signaling, peer discovery and browser WebRTC integration |
| `github.com/pion/webrtc/v4` | Native Go WebRTC, ICE, DTLS and DataChannels |
| `github.com/coder/websocket` | Metered WSS signaling adapter |
| Go standard library | JSON, contexts, cryptographic randomness, file I/O and concurrency |

The Go sidecar owns signaling, peer negotiation, session management, reconnects, remote authorization enforcement, rate limits, thumbnail transfers and caching. The main process and existing control renderer retain authoritative presentation state and action execution. The main process supervises the sidecar and routes its requests via existing Electron IPC. Do not simulate UI clicks or expose arbitrary renderer methods.

### 2.2 Metered interoperability gate

Prototype the raw Go signaling client against the Metered browser SDK before building the full feature. Confirm the current wire format, authentication and ICE configuration, peer identifiers, signaling envelopes, offer/answer roles, trickle ICE, DataChannel negotiation and binary framing. Use documented APIs only; pin tested SDK and Go dependency versions. Avoid assuming that the SDK’s default message-send API uses WebRTC. Confirm actual DataChannel traffic and selected ICE candidate pairs. If the SDK cannot interoperate with Pion, evaluate using browser-native RTCPeerConnection with Metered's documented signaling protocol rather than introducing PeerJS or a hidden renderer. Verify provider licensing, quotas and browser support. This architecture has not yet been tested in EMS.

## 3. Pairing workflow

1. Operator enables remote access in EMS and opens its remote management dialog.
2. EMS registers an expiring session with the trusted backend and displays a QR code containing an opaque, high-entropy pairing token.
3. The phone opens the hosted HTTPS PWA and exchanges the token for a pending pairing request.
4. EMS displays the request and the operator approves or rejects it.
5. The backend issues scoped, short-lived Metered credentials to authorized endpoints; the PWA SDK and Go signaling adapter negotiate the WebRTC connection.
6. EMS sends a current schedule snapshot, live selection and thumbnail metadata. The phone requests thumbnails as needed.
7. The phone can select items/slides within its granted permissions. The desktop remains authoritative.
8. The operator can disconnect individual devices or disable all remote access immediately.

Pairing tokens must be single-use, short-lived and rate-limited. Do not put long-lived credentials in QR codes, URLs or the PWA bundle. Use a secure session identifier and verify that the connected peer belongs to the approved session. Avoid requiring church guests to register accounts or install apps.

## 4. MVP features

- QR pairing and explicit desktop approval.
- Schedule browsing with item and slide thumbnails.
- Select an item or slide using stable identifiers.
- Display the actual current live item/slide, including changes made locally.
- Connection status, automatic recovery and fresh state synchronization.
- Desktop device list, revoke access, and enable/disable remote control.
- Responsive mobile layout and optional home-screen installation.

Out of scope: live audience video, audio, editing presentations, remote file uploads, arbitrary desktop commands, stage-display features and offline pairing. Multiple concurrent remotes may be enabled after authorization and conflict-handling tests.

## 5. Protocol and IPC

Define a versioned, transport-independent protocol shared between the PWA and the Go sidecar. The main process must expose only approved presentation operations through a narrow bidirectional JSON-RPC interface. Reuse EMS's existing presentation action API and thumbnail generation rather than creating a second presentation engine.

Suggested messages (names are illustrative):

| Message | Direction | Purpose |
|---|---|---|
| `hello` | Both | Negotiate protocol version and capabilities |
| `schedule.snapshot` | Desktop → phone | Items, slide IDs, labels, thumbnail hashes and revision |
| `schedule.changed` | Desktop → phone | Schedule update or snapshot invalidation |
| `presentation.select` | Phone → desktop | Select an authorized item or slide |
| `presentation.state` | Desktop → phone | Authoritative live selection and revision |
| `thumbnail.request` | Phone → desktop | Request missing thumbnail by hash |
| `thumbnail.data` | Desktop → phone | Binary thumbnail response with transfer metadata |
| `ack` / `error` | Both | Request correlation and validation result |

Example command:

```json
{"v":1,"type":"presentation.select","requestId":"req-42","itemId":"item-17","slideId":"slide-3","scheduleRevision":12}
```

Use reliable ordered delivery for control and state. Separate thumbnail traffic into another channel if supported, with bounded chunks, backpressure, cancellation and prioritization of commands. Separate channels still share connection congestion. Use request IDs to deduplicate retried commands, validate revisions and permissions, and avoid automatically replaying stale selection commands after reconnecting. Return an authoritative state update after successful selection.

Explicitly use WebRTC DataChannels, not a provider messaging API that may relay application messages through its signaling service. Verify actual ICE candidate selection in tests.

### 5.1 Internal JSON-RPC contract

Use newline-delimited UTF-8 JSON-RPC 2.0 over stdio (or EMS’s existing framing convention). Both processes may initiate requests; correlate responses by ID, use one serialized writer per stream, and dispatch requests without blocking the read loop. Keep stdout exclusively for protocol messages and stderr for sanitized diagnostics. Bound message sizes, queue lengths and request deadlines. Propagate cancellation and reject pending requests on process exit.

| Main → Go | Go → main |
|---|---|
| `remote.start`, `remote.stop` | `remote.pairingRequested` |
| `remote.createPairing`, `remote.approveDevice` | `remote.deviceConnected`, `remote.deviceDisconnected` |
| `remote.revokeDevice`, `remote.listDevices` | `presentation.getState` |
| `remote.updateState` | `presentation.selectItem`, `presentation.selectSlide` |
| `remote.invalidateThumbnail` | `presentation.getThumbnail` |

Main validates every request, including authorized device identity, current schedule revision and stable item/slide IDs, then forwards permitted actions to the control renderer. The renderer returns confirmed state via existing IPC. Acknowledge successful execution rather than mere receipt. Keep the public PWA protocol separate from the private JSON-RPC contract.

### 5.2 Thumbnail handoff

Do not Base64-encode images in JSON-RPC. If a thumbnail already exists as an approved file, return a bounded descriptor (path, hash, MIME type, length and expiry). Go reads only files within an explicitly authorized directory, verifies containment and content hash, and transmits binary chunks directly. Never accept paths from the phone. If existing thumbnails are memory-only, use a bounded binary IPC stream or session-scoped temporary files with restrictive permissions and deterministic cleanup; do not reintroduce persistent desktop disk caching. Start with the simpler measured approach. Keep any temporary files alive until transfer completion and clean them up on cancellation or sidecar exit.

## 6. Thumbnail bandwidth strategy

- Reuse existing EMS thumbnails; generate remote variants only as required.
- Start with approximately 320 × 180 pixel bounding dimensions, preserving aspect ratio, and WebP compression. Tune for text legibility; use a fallback format if necessary.
- Identify encoded thumbnail variants using content hashes and cache them on the phone, preferably in IndexedDB with bounded storage and eviction.
- Send metadata first; fetch visible thumbnails on demand, with limited prefetch and deduplication.
- Send binary payloads rather than Base64; chunk larger images within negotiated message-size limits.
- Enforce image size, transfer concurrency, queue and memory limits. Cancel obsolete requests when the schedule changes or the phone disconnects.
- Clear session-specific cached content on unpairing where possible and respect media licensing restrictions. Do not expose source Bible databases or original media files.

Illustrative per-service estimate: 100 thumbnails × 15 KB = 1,500 KB; 300 commands × 200 bytes = 60 KB; state updates = 40 KB; total ≈ 1.6 MB before overhead. Actual usage depends on content, cache hits, protocol overhead, and remote count.

At four services per week, 1,000 churches would transfer about 27.7 GB/month of application data. If 10% required TURN, approximately 2.77 GB/month would be relayed, before overhead and provider-specific billing rules. These are planning assumptions, not measured results or pricing guarantees. Metered signaling quotas, concurrent connections and credential limits may become bottlenecks before relay bandwidth.

## 7. Security and reliability

- Use HTTPS/WSS for hosting and signaling and WebRTC's encrypted transport for peer traffic. Encryption is not a substitute for peer authorization.
- Keep provider secrets in Cloudflare Worker secrets. Use short-lived, scoped credentials and deny access by default.
- Run the Go sidecar with the desktop user’s privileges, no unnecessary listeners, no shell execution and a minimal RPC surface. Process separation is not an OS security sandbox. Preserve existing Electron context isolation and validate every RPC command and renderer IPC sender in the main process.
- Bind approved sessions to peer identities; reject unknown peers and enforce permissions locally even if backend credentials have not expired.
- Limit pairing attempts, connection counts, message sizes and request rates. Revoke locally immediately, close channels, and invalidate backend credentials/session access where supported.
- Avoid recording tokens, SDP contents, thumbnail content or sensitive presentation data in logs. Collect only necessary operational metrics.
- Implement heartbeat/connection status, bounded exponential reconnect backoff and ICE recovery as appropriate. Reauthorize on reconnect when required, then request a fresh snapshot.
- Treat mobile background suspension, screen lock and Wi-Fi/cellular changes as expected failures. Do not depend on continuous background execution of a PWA.
- Remote failures must never interrupt local EMS operation or audience playback. Cancel Go contexts and close peer connections, sockets, goroutines, timers, temporary files and pending requests when remote access is disabled or EMS exits.
- Internet access is normally required for loading the PWA and establishing a new signaled session. A cached PWA alone does not provide offline signaling. Consider a local fallback in a later release.

## 8. Deployment and compatibility

Host static PWA assets on Cloudflare Pages with a dedicated HTTPS domain. Use a service worker for app-shell caching, with controlled updates that do not interrupt an active service. Keep the protocol backward compatible across supported EMS desktop releases; negotiate capabilities and show a clear upgrade message when incompatible. Deploy backend secrets and configuration separately from public assets.

Bundle a platform-specific Go executable with EMS using the existing sidecar build and packaging system. Target Windows and Linux initially; test CGO_ENABLED=0 builds and include dependency licenses and Windows code signing. Start the sidecar only when remote access is enabled, supervise it, and use bounded restart backoff. On shutdown request graceful termination, then kill after a bounded timeout. No additional user-installed runtime or networking dependency. Keep provider integration behind a transport interface. If Metered becomes expensive or restrictive, evaluate Cloudflare TURN with Metered signaling (subject to verified custom ICE configuration), or replace signaling with a custom backend. Do not implement these alternatives for MVP.

## 9. Implementation milestones

1. **Connectivity spike:** establish authenticated browser-to-Go/Pion DataChannel connections using Metered; test same LAN, guest Wi-Fi, cellular and forced TURN; verify binary transfer, quotas, licensing and SDK support.
2. **Pairing:** implement Worker session registration, expiry, single-use QR tokens, desktop approval, peer binding and revocation.
3. **Desktop integration:** implement the Go sidecar, bidirectional JSON-RPC, restricted main-to-control-renderer IPC, authoritative state snapshots and validated selection actions.
4. **Mobile PWA:** implement responsive schedule browsing, live selection indicator, thumbnail caching and reconnect behavior.
5. **Hardening:** test resource cleanup, interrupted transfers, protocol compatibility, unauthorized access and multiple sessions; measure relay ratio and actual bandwidth.
6. **Release:** publish hosted PWA, package the Go sidecar executable, document remote pairing and monitor connection success without collecting presentation contents.

## 10. Acceptance criteria

- A guest can pair without installing an app, registering an account, entering an IP address or configuring a router.
- Pairing works on supported Android/iOS browsers and Windows/Linux desktop builds over ordinary LAN and cellular connections; restrictive networks are tested with TURN fallback.
- Aim for connection setup within five seconds under normal conditions, excluding human approval; measure rather than guarantee it.
- Selecting an item/slide updates EMS and all connected authorized remotes; stale or duplicate commands do not cause unintended selections.
- Cached thumbnails are not retransmitted unnecessarily; large transfers do not starve controls or stall audience playback.
- Unauthorized, expired and revoked sessions cannot control EMS.
- Reconnect after screen lock, network change or temporary outage restores the authoritative state without replaying stale commands.
- Closing the remote feature releases resources and does not disrupt the presentation.
- Killing or restarting the Go sidecar leaves local presentation playback intact; no orphan processes, goroutines or temporary thumbnail files remain.
- Browser-to-Pion interoperability passes direct and forced-TURN tests without PeerJS or an additional Electron renderer.
- Windows and Linux packages work without separately installed Go or networking runtimes.
- The hosted PWA can be updated independently while remaining compatible with supported desktop versions.

## 11. Competitive positioning

The differentiation is ease of use rather than WebRTC itself: account-free guest pairing, no app-store installation or IP configuration, support across different networks, and direct peer-to-peer communication with relay fallback. Some competitors already offer browser remotes or cloud connectivity; avoid claiming that EMS is uniquely capable without current comparative testing. Proclaim is a particularly relevant cloud-remote comparison, while FreeShow, EasyWorship and ProPresenter are important workflow comparisons.

Consider including basic remote control in the free edition. It complements EMS's PowerPoint playback and EasyWorship compatibility, with the goal of making adoption easier for churches. Pricing and edition placement remain product decisions.

## 12. References for implementation verification

- Metered Realtime JavaScript SDK: https://www.metered.ca/docs/realtime-messaging/sdk-javascript/
- Metered DataChannels: https://www.metered.ca/docs/realtime-messaging/sdk-javascript/guides/data-channel-low-latency/
- Metered STUN/TURN: https://www.metered.ca/stun-turn
- Cloudflare Pages: https://developers.cloudflare.com/pages/
- Cloudflare Workers: https://developers.cloudflare.com/workers/
- Electron security: https://www.electronjs.org/docs/latest/tutorial/security
- WebRTC DataChannels: https://developer.mozilla.org/en-US/docs/Web/API/RTCDataChannel

- Metered wire protocol: https://www.metered.ca/docs/realtime-messaging/protocol/wire-format/
- Metered WebRTC signaling: https://www.metered.ca/docs/realtime-messaging/guides/integrations/webrtc-signalling/
- Pion WebRTC: https://github.com/pion/webrtc
- Go WebSocket library: https://github.com/coder/websocket
- JSON-RPC 2.0: https://www.jsonrpc.org/specification

## 13. Revision decisions

This revision replaces the hidden Electron networking renderer with a native Go sidecar. It retains the hosted PWA and Metered-managed signaling/STUN/TURN, excludes live audio/video, and avoids PeerJS. Provider interoperability is a release gate, not an established test result. The main process remains the trusted boundary for presentation operations.
