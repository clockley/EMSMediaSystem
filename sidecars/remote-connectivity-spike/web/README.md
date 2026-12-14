# Browser connectivity spike

Independent, plain HTML/CSS/ES-module harness for `../CONTRACT.md`, scoped to
Phase 1 of `../../../ems-mobile-remote-plan-v2.md`. All implementation and package
files stay in this directory. No EMS application integration or Go changes.

## Metered handshake security

The revised contract permits short-lived JWT query authentication **only** at
`wss://rms.metered.ca/v1`. The pinned `@metered-ca/realtime` 1.2.1
`SignallingClient` constructs this documented handshake from a one-shot
`tokenProvider`; the previous unconditional URL-auth rejection is removed.

The documented `webSocketFactory` guard accepts only the exact canonical URL
shape `wss://rms.metered.ca/v1?token=<JWT>` before constructing a native WebSocket.
It requires one nonempty, three-segment base64url JWT bounded to 16,384 bytes.
Other schemes, hosts, ports, paths, userinfo, fragments, extra/duplicate query
parameters, provider keys, and malformed credentials are rejected. Endpoint
aliases and URL normalization are deliberately not supported. There is no
custom endpoint input or bypass switch.

Use freshly issued short-lived JWTs, never provider keys or long-lived
credentials. JWT shape checks are not signature or authorization verification:
Metered authenticates the token; the browser validates own identity and
server-relative expiry from the authenticated welcome and limits each run to
ten minutes or expiry, whichever comes first. No secrets are built into the app.

Never put credentials in page or QR URLs, persist them, or log/capture the
handshake URL (including network traces and HAR files). Transport errors are
sanitized instead of displaying native errors that might contain a URL. The
application does not retain a separate handshake URL or enable SDK logging.

Go now emits the required `{ "kind": "ice", "candidate": null }` for
end-of-candidates. The browser preserves null candidates both before and after
the remote description is set, and still rejects a missing candidate field.
Go was not edited or tested as part of this browser update. These resolved
source-level issues do not establish live provider interoperability.

References checked:

- https://www.metered.ca/docs/realtime-messaging/sdk-javascript/api-reference/signalling-client/
- https://www.metered.ca/docs/realtime-messaging/guides/integrations/webrtc-signalling/
- https://www.metered.ca/docs/realtime-messaging/protocol/wire-format/
- Installed SDK 1.2.1 URL builder and public TypeScript declarations.

## Install and verify

Use Node.js 22 or newer and the pinned Yarn 4.18.1 from `packageManager`. From
this `web/` directory, not the root application:

```sh
yarn install --immutable
yarn test
yarn build
```

Exact direct dependency versions: `@metered-ca/realtime` 1.2.1 and `esbuild`
0.25.12. The independent `yarn.lock` pins the resolved dependency graph. Local
Yarn state, dependencies, and build output are ignored. No runtime CDN, remote
fonts, images, build-time credentials, service worker, or install/PWA promise.

Build output is `dist/index.html`, `dist/app.js`, `dist/app.css`, and
`dist/_headers`. The SDK is bundled locally. Serve `dist/` via HTTP for a local
UI check or HTTPS on a host configured with equivalent security headers.
Cloudflare Pages interprets `_headers`; an ordinary static file server does
not. The CSP forbids inline scripts/styles, framing, forms navigating, workers,
media, and all connections except Metered WSS. Every route receives no-store
and no-referrer headers on Pages.

No deployment or DNS action is included. `https://remote.ems.church` is only
the proposed Pages address; `https://remote-api.ems.church` is reserved for
the Phase 2 Worker, not contacted by this harness.

## Implemented session behavior

- Password JWT input, distinct expected own/Go IDs, exact room, relay-only
  checkbox, labelled touch-sized controls, status and a bounded sanitized log.
  There is no custom endpoint input. No local/session storage, IndexedDB,
  cookies, URL input parsing, analytics, or SDK console logger.
- Token field clears at connect attempt; the one-shot token provider discards
  its copy after use. Form inputs clear on stop/pagehide. Credentials are never
  embedded in the build or displayed in diagnostics. Browser password-manager
  policy is outside application control despite `autocomplete="off"`.
- Welcome identity and server-relative expiry validation. ICE configuration
  comes only from `connected.iceServers`. Reconnect and resubscribe are disabled.
- Exact-room expected-peer presence gates offers and incoming direct signals.
  Other server-stamped senders are ignored. Browser offers once; unexpected SDP,
  duplicate answers, expected peer departure, disconnects, and errors terminate.
- Serialized incoming processing, 128 queued tasks/candidates, 256 signals per
  direction, 64 queued outgoing signals, actual UTF-8 WSS frame checks including
  SDK request IDs, and a 65,536-byte transport buffer cap. Null ICE candidates
  are preserved. Candidate count is conservatively capped across the full run.
- Exactly one reliable ordered `ems-spike` DataChannel with no retransmit or
  lifetime limit, no media tracks, and no provider-message application traffic.
  Extra channels and invalid/unsolicited echoes terminate the session.
- Explicit one-at-a-time probes: short JSON ping plus 16,384 cryptographically
  random binary bytes, exact type/content checking, five-second response limit,
  at most 16 runs and 64 combined sent/received DataChannel messages. Buffered
  sends cannot exceed 65,536 bytes. Both replies must verify before RTT and
  integrity results appear.
- Connection elapsed time on channel open. Selected ICE pair comes from
  transport `selectedCandidatePairId`, or a unique nominated/succeeded pair
  only. Output includes allowlisted candidate types/protocols, never addresses.
  Relay-only requires local `relay`; unavailable stats never yield a pass.
- Stop, pagehide, errors, expiry, and disconnects close channel/peer/signaling,
  remove SDK handlers, empty queues, cancel timers, and clear pending probes.
  Setup is limited to 45 seconds; session lifetime to ten minutes or welcome
  expiry. Async continuations check cancellation before further work.

## Verification and limitations

Verified locally with Node.js 26.4.0 and Yarn 4.18.1:

- Immutable install succeeds with the independent lockfile.
- Focused Node tests pass for validation, bounds, deadlines, exact probe
  integrity/types, stats selection, relay checks, cancellation/cleanup, and the
  exact-endpoint JWT guard. The real pinned SDK completes a simulated welcome
  and subscription through a fake socket; no provider connection is made.
  Tests also reject endpoint/query variations and verify sanitized transport
  failures. Session/network/browser APIs otherwise use fakes.
- Production bundle builds with copied CSP/no-referrer/no-store headers.
- Editor diagnostics report no issues in the added files.

The built harness also passes a local desktop-browser rendering and invalid-input
smoke check without console errors. This does not exercise an authenticated session.

Not verified: Cloudflare header enforcement, authenticated browser execution,
Metered-to-Pion interoperability, same-LAN/guest-Wi-Fi/cellular paths, forced
TURN and relay stats on those networks, iOS/Android browser behavior, SDK
support guarantees, provider quotas, service licensing, or billing. Only dummy
token strings were used in tests, not real JWTs or provider secrets. There is no
live connectivity pass.

Browsers can suspend JavaScript and delay timers or page lifecycle events.
Deadlines are rechecked on activity/resume using monotonic and wall clocks, but
the page cannot guarantee immediate cleanup while the browser process is
suspended or killed. Password manager storage and browser network diagnostics
are not controlled by this app. No claim of memory zeroization is made.

For live verification, use fresh short-lived JWTs with distinct subjects, the
same exact room, `subscribe`, `presence`, and
`send` permissions, and welcome ICE servers. Start Go with the corresponding
expected browser ID. Run the text/binary probe on each target network and then
with relay-only enabled at both endpoints. Record only sanitized timings,
candidate types/protocols, integrity outcomes, and browser/network labels;
never capture tokens, SDP, candidate addresses, or credential-bearing URLs.
