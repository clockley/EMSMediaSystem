# Mobile remote implementation progress

Source plan: [ems-mobile-remote-plan-v2.md](ems-mobile-remote-plan-v2.md).
Branch: `feature/mobile-remote`, created from local `master`.

## Domain decision

Use the existing Cloudflare-managed `ems.church` zone. `remote-api.ems.church` is
now deployed as a Worker custom domain. `remote.ems.church` (Pages) is still not
created, and the apex domain is unaffected.

## Phases

| Phase | Status | Exit gate / next work |
| --- | --- | --- |
| 1. Connectivity spike | Harness implemented; live verification pending | Authenticated browser/Pion across LAN, guest Wi-Fi, cellular and forced TURN; confirm provider constraints and supported SDK/native path |
| 2. Pairing | Deployed to remote-api.ems.church; live smoke passed | Metered welcome accepted Worker JWT (5 `iceServers`, `stun`/`turn`/`turns`, TURN auto-inject active); production rate-limit soak remains |
| 3. Desktop integration | Not started | Supervised `remote-rpc` Go sidecar with bidirectional bounded JSON-RPC + Pion (reusing Phase 1 spike), narrow validated IPC, authoritative selection/state and thumbnail handoff |
| 4. Mobile PWA | Not started | QR entry, responsive schedule/live selection, on-demand binary thumbnails, bounded cache and fresh-state reconnect |
| 5. Hardening | Not started | Authorization/revocation, resource cleanup, interruptions, protocol compatibility, concurrency and measured bandwidth |
| 6. Release | Not started | Hosted production deployment, signed/bundled sidecar, dependency notices, platform tests and operator documentation |

## Phase 1 implementation

The isolated [connectivity harness](sidecars/remote-connectivity-spike/README.md)
implements a Go/Pion answerer and a browser-native WebRTC offerer using Metered's
documented `SignallingClient`. It includes explicit expected identities, room
presence checks, bounded reliable ordered text/binary probes, ICE-pair reporting,
relay-only mode, timeouts, and cleanup. It cannot control EMS presentations.

High-level `MeteredPeer` SDP/ICE envelopes differ from the provider's documented
raw guide. They were inspected, not adopted as a supported external contract.
Using the documented lower-level SDK/native WebRTC path is an evaluation of the
plan's fallback, not evidence that the high-level SDK is incompatible. Provider
confirmation or explicit acceptance of the native path is still required.

## Verified locally

- Go tests, including a real local Pion-to-Pion text/16 KiB binary echo, pass with
  the race detector. Invalid configuration, early ICE limits, duplicate offers,
  null end-of-candidates encoding, ICE URL normalization, deferred untrusted
  payload decoding, redirect/media rejection and oversized payloads are covered.
- `go vet` and CGO-free Linux/Windows x64 cross-builds pass.
- Browser immutable Yarn install, 26 focused Node tests and production build pass.
- Local browser rendering and invalid-input handling pass without console errors.
- Editor diagnostics report no errors. Normal EMS code/build/package definitions
  are untouched; the experiment is not included in normal application startup.

These checks do not prove live Metered authentication, browser-to-Pion signaling,
TURN fallback, mobile support, production security, or the five-second setup aim.
The harness runbook includes an explicit pending network/compatibility matrix.

## Phase 2 implementation

- **Cloudflare Worker (`cloud/remote-api/`):**
  - `src/index.js`, `src/router.js`, `src/session-do.js`, `src/session-core.js`, `src/jwt.js`, `src/util.js`, `wrangler.toml`: SQLite-backed `RemoteSession` Durable Object, `/v1` routing, HS256 Metered JWT minting (`kid` header + `["subscribe", "presence", "send"]`), and four Cloudflare Rate Limiting bindings (`SESSION_LIMITER`, `PAIR_LIMITER`, `CRED_LIMITER`, `POLL_LIMITER`).
  - `test/*.test.mjs`, `scripts/smoke.mjs`, `scripts/phone-sim.mjs`, `README.md`: unit/router tests, live end-to-end smoke script, phone simulator, and deployment runbook.
- **Go pairing client (`sidecars/remote-rpc/`):**
  - `internal/pairing/client.go`, `internal/pairing/client_test.go`, `cmd/pairing-demo/main.go`: stdlib-only HTTPS-enforced (loopback HTTP allowed) client with no-redirect HTTP client, 64 KiB response cap, `APIError` + `Retry-After` mapping, redacted `String()`/`GoString()` implementations, and an interactive pairing demo CLI.
- **Security decisions:**
  - Host secrets, device secrets, and pairing tokens are SHA-256 hashed in the Worker before DO storage and never returned after creation.
  - Pairing tokens are single-use (5-minute TTL, cleared after 10 failed attempts) and placed in the `#pair=` URL fragment so they stay out of `Referer` headers and server logs.
  - Minted Metered JWTs expire in 5 minutes because Metered does not provide immediate token revocation; the Go sidecar still enforces local peer-ID binding and authorization.
  - Strict CORS (`https://remote.ems.church`), 4096-byte POST body limits, 40-code-point sanitized device names, and per-IP/per-session rate limits.

### Phase 2 verification

- `cloud/remote-api`: 11 Node tests (`node --test test/*.test.mjs`) pass; `wrangler deploy` succeeded on `remote-api.ems.church` with `METERED_SECRET_KEY_ID` and `METERED_SECRET_KEY` uploaded; `GET /v1/health`, all 11 steps of `scripts/smoke.mjs`, and `scripts/verify-metered.mjs` pass against `https://remote-api.ems.church` (Metered accepted the minted JWT and returned 5 `iceServers` with `stun`, `turn`, `turns` schemes — TURN auto-injection is active). Note: `wrangler.toml` uses `compatibility_date = "2026-07-08"` to match the locally installed Wrangler/workerd runtime.
- `sidecars/remote-rpc`: `go vet ./...`, `go test -race ./... -count=1`, and CGO-free Windows/Linux `amd64` builds pass.
- **Not proven yet:** end-to-end browser-to-Pion WebRTC data channel connection across target networks (Phase 1 live gate) and production Cloudflare rate-limit behavior under load.

## Phase 3 implementation (desktop integration)

Scope for now: the phone browses the schedule, selects any item, and can show songs and scripture only. Thumbnails, slide-level selection, QR rendering (the dialog shows the link with a Copy button) and the PWA are deferred.

- `sidecars/remote-rpc`: bidirectional JSON-RPC over stdio (`internal/rpc`), strict public protocol v1 (`internal/protocol`), Metered signaling (`internal/signaling`), Pion answerer (`internal/peer`), and the orchestrator (`internal/host`). Contract: `sidecars/remote-rpc/CONTRACT.md`.
- Main process: `remote_rpc_client.mjs` (supervised, bounded, sanitized errors) and `remote_service.mjs` (device registry, revision/staleness checks, renderer bridge, restart with backoff), wired in `main.mjs` with control-window sender checks. `EMS_REMOTE_API_URL` overrides the Worker URL for development.
- Renderer: `src/shared/remote-schedule.mjs` (stable item IDs, snapshot, revisions), `app-remote-bridge.mjs` (publishes snapshots, executes select/display through the operator's own code paths), and a Mobile Remote dialog in the hamburger menu with approve/decline/disconnect.
- Remote access defaults to off and remembers the operator’s choice. With an OS credential store available, EMS can recover a recent session after an app or sidecar restart.

### Phase 3 verification

- `make test-go-remote` (`go vet`, `-race`) and `node --test tests/remote_*.test.mjs` pass; `make` builds the CGO-free Linux/Windows `remote-rpc` binaries.
- Full JS suite: only `media_pptx_preview` fails, unrelated and failing before this work.
- **Not verified live:** browser-to-Pion over Metered, TURN, a real phone, the in-app dialog in a running Electron session, and the Phase 1 live gate.

## Phase 4 implementation (phone PWA)

- `cloud/remote-pwa`: plain HTML/JS PWA deployed as static assets on `remote.ems.church` (Worker `ems-remote-pwa`). Pairing, approval wait, reconnect with backoff, schedule list, select, and show-with-confirmation for songs and scripture. Strict CSP and no referrer.
- Verified live end to end in headless Chrome against the production Worker, real Metered signaling and the real `remote-rpc` binary (driven by `cloud/remote-pwa/scripts/host-sim.mjs`): pair, approve, WebRTC data channel open, snapshot rendered, select, confirm dialog, show, LIVE marker, and reconnect after a page reload.
- Bugs found and fixed by that run: sidecar nil dereference when the pairing client came from `NewAPI`, and `setTimeout` called as a method ("Illegal invocation") in the PWA.
- Not verified: a real phone browser (iOS Safari especially), TURN-only networks, installing to the home screen, and the full Electron app driving the sidecar.

## Phase 4b: stop, QR code, cellular hardening

- **Stop:** the phone can stop the item it is showing (`presentation.stop`, only for the currently live song or scripture). The renderer runs the operator's own Stop path (`playMedia`) and confirms the item left the output. Go, main process and PWA all enforce "only the live, displayable item".
- **QR code:** the Mobile Remote dialog draws a QR of the single-use pairing link next to the link field (`src/shared/qr.mjs`, own encoder, byte mode, level M, versions 1 to 10). Output was decoded back to the exact link with OpenCV, both from the matrix and from a Chrome canvas screenshot.
- **Cellular:** relay-only on both ends was tested live against Metered TURN (works), so the relay path is sound. Changes made for hostile networks: a failed direct attempt is followed by a relay-only attempt; a dropped signaling socket no longer aborts a negotiation once the answer is applied; a transient API error (429, 5xx, offline) no longer makes the phone forget its pairing; the page shows a "Connection details" panel (stage, candidate counts by type, path in use) and a specific reason when it cannot connect; the sidecar logs offers, candidate counts and the selected path types (no addresses or secrets) to its stderr.
- **Not verified:** an actual cellular network. If it still fails, the "Connection details" panel on the phone plus the `[remote-rpc]` lines in the desktop terminal show which stage stops.

## Phase 5: thumbnails, every item type, Bible tab, verse stepping

- **Every playable item:** the phone can select, show and stop songs, scripture, audio, video, images and slides (PowerPoint). Sections and unknown items stay read only. Stop uses the operator's own Stop path; it is only accepted for the item that is live.
- **Thumbnails:** images and videos get a 192x108 JPEG (quality 60, at most 24 KiB), generated in the main process (`remote_thumbnails.mjs`, cached by path+mtime+size, two at a time). The renderer sends the media path to main only; the phone sees an opaque 16 hex token and pulls thumbnails lazily with `thumbnail.get`. The phone caches by token, fetches two at a time, and backs off on `rate_limited`. Songs, audio and slides show an icon (PowerPoint thumbnails are not implemented, they need the renderer's pptx pipeline).
- **Scripture rows** show the verse text (up to 160 characters) instead of a thumbnail.
- **Live scripture panel:** while any scripture is live, a panel at the top of the phone shows the reference and text with Previous / Next and "n of N". For a scheduled multi-verse item the steps stay inside that item; the host checks the phone is stepping the passage it was shown and answers `no_more` at either end. A passage presented from the Bible tab continues into the neighbouring verse, like the desktop.
- **Bible tab:** translation, book and chapter pickers, tap verses to select (up to 24, shown as ranges such as "16-18"), Show asks for confirmation, then Previous / Next / Stop in the live panel. Lookups are bounded (3 at a time per phone, 96 KiB answers, 200 verses per chapter), and the last passage is remembered on the phone.
- **Limits changed:** snapshot cap 96 KiB, outgoing data channel buffer 512 KiB, the phone accepts host messages up to 256 KiB.
- **Verified:** Go (`-race`), Node unit tests, and a live run in headless Chrome against the production Worker, Metered and the real sidecar with `host-sim.mjs` standing in for Electron: thumbnails rendered, scripture shown with Previous/Next across 3 verses, video and audio shown and stopped, a Bible-tab passage (John 3:16-18) shown, stepped and stopped.
- **Not verified:** the Electron renderer paths (`remoteBiblePresent`, `remoteScriptureStep`, stopping audio/video/slides through `playMedia`, real thumbnail generation with `nativeImage` and the video poster), because they need the running app. Test them with the app open and a phone paired.

## Speaker workflow redesign (phone UI only)

- **Why:** on stage, moving between scheduled scripture and unscheduled text took too many steps: a row tap jumped to a Monitor tab that was both preview and live, Back/Next existed in three places, the Bible tab needed three native pickers, and there was no way back to the scheduled item.
- **Now:** one page with an always-visible On screen card, two sources (Service order, Bible), and a single Show button plus Back / Next at the bottom. Tapping only chooses; a service order row opens in place with its slides or verses. The Bible tab takes a typed reference (`jn 3 16`) or book then chapter taps, keeps the chosen verses when the translation changes, and remembers recently shown passages. "Return to ..." goes back to the scheduled item at the slide it was left on. A dropped connection leaves the speaker on the tab and chapter they were using.
- **Up next:** a one-tap button above Back / Next shows the item after the one that was on screen last (headings and unavailable items are skipped; before anything is shown it offers the first item; nothing after the last). It works from either tab and from an unscheduled passage, and gives way to Show while something is chosen. An item cleared from the screen stays open but no longer re-arms Show, so Up next is what is offered after Clear.
- **No protocol or desktop change:** only `cloud/remote-pwa` (`index.html`, `app.css`, `app.mjs`, `bible.mjs`, service worker cache `v15`). The phone still sends `schedule.select` when a row is opened; because the desktop runs one action per phone at a time, a Show pressed before that is answered waits for it instead of being refused.
- **Verified:** `node --test test/*.test.mjs` (46 pass, including the reference parser, book matching and the Up next rule), and headless Chrome against `scripts/serve.mjs --demo`, an in-page stand-in for the desktop: open and show scripture, song, PowerPoint and video; choose a slide; Back/Next and arrow keys; go to a passage by typing and by tapping; multi-verse choice; translation switch; recents; Return; Clear; Up next through the whole service order, from an unscheduled passage, after Clear, and double-tapped on a slow link; Show pressed during a slow select; reconnect; phone, small phone, phone landscape and wide layouts.
- **Not verified:** a real desktop (the stand-in only imitates the documented behaviour, in particular that a Bible-tab passage reports `source: "bible"`), a real phone (iOS Safari keyboard and viewport handling, touch swipe on the On screen card), and the deployed site. Not deployed.

## Next operator inputs

Pair a phone over cellular and, if it fails, send the "Connection details" text and the `remote-rpc:` lines from the desktop terminal.
