# EMS mobile remote: Phase 1

An isolated connectivity experiment for `ems-mobile-remote-plan-v2.md`. This is
not a usable presentation remote, production sidecar, or completed connectivity
gate. Nothing starts with EMS, changes presentations, or ships in normal builds.

## What is implemented

- Go/Pion answerer using Metered's documented JSON-over-WSS protocol.
- Browser offerer using pinned Metered `SignallingClient` and native WebRTC.
- Exact expected peer IDs and room presence checks at both endpoints.
- Reliable ordered DataChannel text echo and 16 KiB binary integrity probes.
- Bounded signaling, candidates, messages, buffering, setup and session lifetime.
- Selected ICE candidate type reporting, with explicit relay-only verification.
- Stop/expiry/disconnect cleanup and sanitized diagnostics. Reconnect deliberately
  means a fresh run; no replay of old messages.

See [CONTRACT.md](CONTRACT.md) for the shared protocol and [web/README.md](web/README.md)
for the browser implementation. Stdout is unused by the Go CLI; diagnostics go to
stderr. Production bidirectional JSON-RPC is a later phase.

## Interoperability decision

Metered's documented raw signaling guide uses `kind: offer/answer/ice`. Inspection
of SDK 1.2.1 shows that high-level `MeteredPeer` uses different internal envelopes,
`rtc-description` and `rtc-ice`. The reviewed public docs do not specify their
complete stability contract. Do not silently depend on those internals.

This implementation evaluates the plan's native-browser WebRTC option using the
SDK's documented lower-level `SignallingClient`. It does NOT establish that
`MeteredPeer` cannot interoperate with Pion, nor claim high-level SDK compatibility.
Obtain provider confirmation of a supported high-level contract or explicitly
accept the documented native-WebRTC path before closing Phase 1. No PeerJS,
custom signaling server, or hidden Electron networking renderer is introduced.

References:

- https://www.metered.ca/docs/realtime-messaging/protocol/wire-format/
- https://www.metered.ca/docs/realtime-messaging/protocol/authentication/
- https://www.metered.ca/docs/realtime-messaging/guides/integrations/webrtc-signalling/
- https://www.metered.ca/docs/realtime-messaging/sdk-javascript/api-reference/signalling-client/
- https://www.metered.ca/docs/realtime-messaging/sdk-javascript/guides/data-channel-low-latency/

## Dependencies and offline checks

Requires Go 1.26+ and Node.js 22+ with Yarn 4.18.1. Tested locally using Go 1.27.3
and Node.js 26.4.0. Exact direct versions: Pion v4.2.30, coder/websocket v1.8.16,
Metered SDK 1.2.1, esbuild 0.25.12. Go and Yarn lockfiles pin the dependency graphs.
The SDK package declares MIT; this is not confirmation of Metered service terms,
TURN billing, redistribution notices, or quotas. Review these before release.

From this directory:

```sh
go test -race ./... -count=1
go vet ./...
CGO_ENABLED=0 go test ./... -count=1
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o ../../build-artifacts/remote-connectivity-spike/remote-spike-linux-x64 .
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o ../../build-artifacts/remote-connectivity-spike/remote-spike-win32-x64.exe .
```

From `web/`:

```sh
yarn install --immutable
yarn test
yarn build
```

The root `yarn test` does not include this opt-in experiment. Output stays in
ignored `build-artifacts/` and `web/dist/`, never the packaged `derived/bin/`.
Cross-compilation is not Windows runtime verification.

## Credentials for a live run

You need a Metered Realtime account and temporary TURN credentials. No credentials
are configured by this repository. Mint two short-lived JWTs (suggested lifetime
five minutes) through Metered's documented trusted-backend token flow. Never put
the provider signing key in this CLI, the browser, a file in this repo, or chat.
The Phase 2 Worker (`cloud/remote-api/`) now replaces manual diagnostic token
minting once deployed: use `POST /v1/sessions` and `POST /v1/sessions/:sid/credentials`
(or `sidecars/remote-rpc/cmd/pairing-demo` together with `cloud/remote-api/scripts/phone-sim.mjs`)
to mint matching host and phone JWTs.

Use distinct subjects, for example `desktop-spike-123` and `phone-spike-123`, and
one fresh, exact room, for example `ems/spike-123`. Both JWTs need:

```json
{
  "sub": "desktop-spike-123",
  "channels": ["ems/spike-123"],
  "permissions": ["subscribe", "presence", "send"]
}
```

This is only the scope fragment, not a complete signed JWT. Include the required
`exp`, appropriate `iat`, signing header `kid`, and `metadata.iceServers` using
current STUN/TURN credentials from your trusted provisioning process. Mint the
second token with the phone subject. The signing key must authorize that room and
those actions. Direct sends are not room-scoped by Metered, so both clients also
check the server-stamped sender against the explicitly configured expected ID.

Set these Go process environment variables using your preferred secret-aware
launcher. Do not put token values into shell command history or command arguments.

| Variable | Value |
| --- | --- |
| `EMS_REMOTE_TOKEN` | Desktop's short-lived JWT |
| `EMS_REMOTE_SELF_ID` | `desktop-spike-123` |
| `EMS_REMOTE_PEER_ID` | `phone-spike-123` |
| `EMS_REMOTE_ROOM` | `ems/spike-123` |
| `EMS_REMOTE_RELAY_ONLY` | `0` for ordinary ICE, `1` for forced TURN |

Run `go run .` from this directory, or the built executable. In the browser, enter
the phone JWT, own ID `phone-spike-123`, expected Go ID `desktop-spike-123`, and
the same room. Enable relay-only on BOTH endpoints for forced-TURN runs.
Start both endpoints within 45 seconds. Once connected, run the text/binary probe.
The Go session is capped at ten minutes and provider-relative token expiry;
Ctrl+C ends it. Clear the token environment variable after use.

The browser uses the documented `?token=` WSS handshake ONLY at
`wss://rms.metered.ca/v1`. This short-lived credential is necessarily visible to
browser network tooling and Metered. Do not collect HAR files or handshake URLs.
Tokens never belong in page/QR URLs, logs, analytics, or persisted form storage.
Browser extensions/password managers and the host environment are outside the
harness's security boundary.

## Cloudflare and ems.church

Proposed addresses, not provisioned resources:

| Address | Responsibility | Phase |
| --- | --- | --- |
| `https://remote.ems.church` | Cloudflare Pages mobile interface | Diagnostic harness now; production PWA in Phase 4 |
| `https://remote-api.ems.church` | Cloudflare Worker pairing and short-lived credentials | Phase 2 |

For an optional HTTPS diagnostic deployment, create a separate Pages project and
set its root directory to `sidecars/remote-connectivity-spike/web`, build command
to `yarn install --immutable && yarn build`, and output directory to `dist`.
Use the pinned Yarn version with Corepack and Node 22+ in the build environment.
Alternatively, build locally and upload only `web/dist/` through Pages Direct
Upload. No environment secrets are required for the static build.

Associate `remote.ems.church` in that Pages project's **Custom domains** settings
and let Cloudflare create/verify the DNS record and HTTPS certificate. Do not
replace the apex `ems.church` record or create Worker routes yet. Check the Pages
response headers against `web/public/_headers`; an ordinary local static server
does not apply them. The harness deliberately uses no-store and no service worker.
There is no account-free pairing yet; only testers with manually provisioned
short-lived credentials should use it.

No Cloudflare deployment, DNS change, or Metered account operation has been run.

## Connectivity gate checklist

For each run record OS/browser versions, network category, ordinary/relay mode,
setup milliseconds, text/binary RTT, binary integrity, selected candidate types,
cleanup result and provider usage delta. Never record SDP, addresses, credentials,
or presentation contents. Passing an echo without a verified selected pair is
not a complete pass.

| Check | Current evidence |
| --- | --- |
| Go configuration, early ICE bounds, invalid/duplicate signaling | Offline tests pass |
| Actual local Pion text and binary DataChannels, oversized rejection | Offline integration test passes |
| Go race detector and vet | Pass |
| CGO-free Linux and Windows x64 builds | Pass; not installed/running Windows packages |
| Browser protocol, probes, cleanup and SDK handshake seam | 26 Node tests pass; network/session APIs simulated |
| Browser production bundle and desktop rendering | Build and local DOM/invalid-input smoke check pass |
| Metered authenticated browser-to-Pion | Not tested; credentials needed |
| Same LAN and guest Wi-Fi | Not tested |
| Cellular and forced TURN | Not tested |
| iOS Safari and Android Chrome | Not tested |
| Screen lock/network-change behavior | Not tested; this spike stops and requires a fresh run |
| Provider quotas, service licensing, browser support guarantees | Not verified |
| High-level MeteredPeer protocol support or native-path approval | Pending |

Do not start production pairing/presentation integration on the assumption that
the network gate passed. Resolve the pending items, then proceed through the
remaining phases tracked in `../../ems-mobile-remote-progress.md`.
