# EMS Remote API (`remote-api.ems.church`)

Cloudflare Worker + Durable Object pairing and short-lived Metered credential service for EMS Mobile Remote.

## API endpoints (`/v1`)

| Method & path | Caller | Purpose |
| --- | --- | --- |
| `GET /v1/health` | Any allowed origin / native | Service health & protocol version (`{ok: true, protocol: 1}`) |
| `POST /v1/sessions` | Desktop sidecar | Create pairing session, host secret, room, and first single-use pairing token |
| `GET /v1/sessions/:sid` | Desktop (`Bearer hostSecret`) | Fetch session expiry, active pairing state, devices, and revision |
| `DELETE /v1/sessions/:sid` | Desktop (`Bearer hostSecret`) | Close session and delete Durable Object state |
| `POST /v1/sessions/:sid/pairing-token` | Desktop (`Bearer hostSecret`) | Rotate single-use QR pairing token |
| `POST /v1/sessions/:sid/devices/:did/(approve\|reject\|revoke)` | Desktop (`Bearer hostSecret`) | Approve, reject, or revoke a device |
| `POST /v1/pair` | Phone PWA (`Origin: https://remote.ems.church`) | Exchange single-use `<sid>.<token>` for a pending device credential |
| `GET /v1/sessions/:sid/devices/:did` | Phone (`Bearer deviceSecret`) | Poll approval status (`pending`, `approved`, `rejected`, `revoked`, `expired`) |
| `POST /v1/sessions/:sid/credentials` | Desktop or approved phone | Mint a 5-minute HS256 Metered Realtime JWT (`{deviceId}` for phone, `{}` for host) |

### Waiting for pairing and approval

The desktop reads its roster once. When the response includes `longPoll: true`, the next GET can include `?since=<revision>`. A matching revision waits up to four seconds for a change, within the desktop's seven-second HTTP attempt timeout. A changed revision returns immediately. A pairing link or pending device reaching its expiry also ends the wait.

The phone requests `GET /v1/sessions/:sid/devices/:did?wait=1` during approval. A pending request waits up to ten seconds. A successful approval includes `credentials` in the same format as the credentials POST. The Worker rechecks authorization and applies the same credential rate limit before issuing the token. A plain status GET never issues credentials.

Each session allows up to four concurrent waits per caller. Closing the session releases all readers. The clients fall back to periodic status checks when the Worker omits `longPoll`.

## Security model

- **Hashed secrets:** Host secrets, device secrets, and pairing tokens are SHA-256 hashed in the Worker before entering Durable Object storage; raw credentials are never stored and never returned again after creation.
- **Single-use 5-minute pairing tokens:** `POST /v1/pair` consumes the pairing token atomically on success and clears it after 10 failed pairing attempts.
- **Fragment URL:** `pairUrl` places `<sid>.<token>` in `#pair=...` so the pairing token is excluded from HTTP `Referer` headers and server access logs.
- **Local peer binding:** The desktop Go sidecar must still enforce local peer-ID binding and authorization rules because Metered does not provide immediate token revocation; Worker-minted Metered JWTs expire in 5 minutes.
- **Fail-closed CORS and rate limits:** Only `https://remote.ems.church` (or `ALLOWED_ORIGINS`) is accepted when an `Origin` header is sent. Per-IP and per-session Cloudflare Rate Limiting bindings throttle session creation, pairing, polling, and credential minting.

## Session limits

- Session absolute lifetime: 12 hours (`sessionMaxMs`)
- Session idle timeout (refreshed on host calls): 30 minutes (`sessionIdleMs`)
- Pairing token lifetime: 5 minutes (`pairingTtlMs`)
- Pending device approval window: 2 minutes (`pendingTtlMs`)
- Max approved devices: 3; max pending devices: 5; max total tracked devices: 20
- Max failed pairing attempts before token invalidation: 10
- Max POST body: 4096 bytes; max device name: 40 code points

## Local development and tests

```sh
cd cloud/remote-api
node --test test/*.test.mjs
```

To run locally with Wrangler using dummy Metered credentials in `.dev.vars` (gitignored):

```sh
WRANGLER_SEND_METRICS=false wrangler dev --local --ip 127.0.0.1 --port 8787
node scripts/smoke.mjs http://127.0.0.1:8787
```

## Production deployment runbook

Run these commands locally with your own Cloudflare and Metered accounts (never put secrets into Git or chat):

1. Authenticate Wrangler with Cloudflare:
   ```sh
   wrangler login
   ```
2. From `cloud/remote-api`, store your Metered Realtime signing key ID and secret:
   ```sh
   wrangler secret put METERED_SECRET_KEY_ID
   wrangler secret put METERED_SECRET_KEY
   ```
3. In the Metered dashboard, verify **TURN credential auto-injection** is enabled on that Realtime signalling key (so Metered injects `metadata.iceServers` in the welcome frame).
4. Deploy the Worker and bind `remote-api.ems.church` (custom domain route in `wrangler.toml`):
   ```sh
   wrangler deploy
   ```
5. Verify the live deployment:
   ```sh
   curl https://remote-api.ems.church/v1/health
   node scripts/smoke.mjs https://remote-api.ems.church
   node scripts/verify-metered.mjs https://remote-api.ems.church
   ```
