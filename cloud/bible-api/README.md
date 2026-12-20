# EMS Bible API Worker (`bible-api.ems.church`)

Cloudflare Worker + Cloudflare Queues proxy for commercial API.Bible access in EMS Media System.

## Responsibilities

- **Credential isolation:** Holds `API_BIBLE_KEY` as a Cloudflare Worker secret so no desktop binary, IPC message, log, or project file ever touches the API.Bible key.
- **Automatic enrollment** issues a 24-hour credential bound to a P-256 public key. Every POST requires proof of possession, including first enrollment and renewal. No user account or shared desktop secret is needed.
- **Probabilistic ALTCHA v2** requires a fresh proof for enrollment, renewal and content access. The Worker raises the cost for busy installations and bursts of new installations behind one IP.
- **Layered abuse throttling:** Checks a shared IP allowance before authentication, a separate IP enrollment allowance, and authenticated device/search allowances before content/cache work.
- **Automatic catalog discovery:** Fetches all Bibles authorized for `API_BIBLE_KEY` with `GET /v1/bibles?include-full-details=true`; no manual translation list is required. The encrypted upstream catalog is cached for 30 minutes per Cloudflare data center, shared across devices and countries. Availability and attribution are applied per request.
- **Encrypted content cache:** Book, chapter, and search payloads retain their separate 6-hour cache. Catalog and content are encrypted with AES-256-GCM, scoped to `CACHE_REVISION` and `API_BIBLE_KEY`. Current catalog permissions are checked before serving cached content.
- **Territorial & commercial enforcement:** Uses `request.cf.country` at the Cloudflare edge to enforce per-translation `countries` allowlists and Crown Copyright restrictions on the King James / Authorized Version (`GB`, `IM`, `JE`, `GG`, and UK Overseas Territories).
- **FUMS v3 reporting:** Issues short-lived device-bound AES-GCM view receipts for every returned Scripture/search response and delivers actual view reports (`t`, `dId`, `sId`) asynchronously to `https://fums.api.bible/f3` via the `ems-bible-views` Cloudflare Queue with subrequest URL tracing disabled.

## Endpoints

| Method & path | Purpose |
| --- | --- |
| `GET /v1/health` | Health, domain, protocol, `purgeRevision` and `disabled` |
| `POST /v1/enroll` | Public enrollment or authenticated renewal; returns a device ID and expiring access token |
| `POST /v1/versions` | Authorized & territory-filtered translations for the requesting device |
| `POST /v1/books` | Book & chapter metadata for an authorized `id` |
| `POST /v1/chapter` | Verbatim verse rows + encrypted FUMS view receipt for `GEN.1` etc. |
| `POST /v1/search` | Text search results + encrypted FUMS view receipt |
| `POST /v1/view` | Enqueue an actual FUMS v3 view report (`receipt` + `sessionId`) |

## Desktop Endpoint Contract

Base URL: `https://bible-api.ems.church`. Protocol remains `1`; existing content request/response shapes do not change. EMS calls enrollment through the .NET sidecar automatically when Web Bibles are first loaded; users do not enter a token or run provisioning commands.

### Signing requests

The sidecar implements a fixed [HTTP Message Signatures profile](https://www.rfc-editor.org/rfc/rfc9421.html). Only `GET /v1/health` is unsigned. The following header templates show an authenticated request before the first challenge.

```http
Content-Digest: sha-256=:<standard base64 SHA-256 of exact JSON body bytes>:
Signature-Input: ems=("@method" "@target-uri" "content-digest" "x-ems-device" "authorization");created=<unix-seconds>;nonce="<uuid>";keyid="<keyId>";alg="ecdsa-p256-sha256"
Signature: ems=:<standard base64 signature>:
```

For initial enrollment omit both credential components from the list and both credential headers from the request. All other POSTs include both. Serialize the JSON once. The signature base joins the following lines with LF, without a final newline.

```text
"@method": POST
"@target-uri": https://bible-api.ems.church/v1/versions
"content-digest": <Content-Digest value>
"x-ems-device": <X-EMS-Device value>
"authorization": Bearer <accessToken>
"@signature-params": <Signature-Input value after ems=>
```

Sign the UTF-8 bytes with ECDSA P-256 and SHA-256. The signature is the fixed 64-byte IEEE P1363 form. The key ID is the unpadded base64url encoding of the 65-byte uncompressed public point. Keep the private key in the sidecar's native keyring. Do not log headers or signature bases.

Use a new lowercase UUID for each attempt. The Worker allows 120 seconds of clock skew in either direction. Initial enrollment challenges are stateless. Before issuing credentials or serving an authenticated operation, the Worker atomically claims the signed request nonce in the installation's `RequestNonces` Durable Object. If replay storage fails, the operation fails closed. Keep clocks synchronized and preserve the original URI when proxying requests.

Anyone can generate their own key and enroll. Signatures address stolen tokens, request modification and replay. They provide no attestation of the executable or the operator's identity.

### ALTCHA v2 proof of work

Every enrollment, renewal, versions, books, chapter and search operation needs a single-use proof. Health checks and view reporting are exempt. A view report still needs its signature, credentials and receipt.

1. If no matching proof is ready, send a signed POST. HTTP `428` includes `X-EMS-Altcha-Challenge` containing standard Base64 of the JSON challenge. This response occurs before issuing a credential, checking the content cache or contacting API.Bible.
2. Use the [ALTCHA v2](https://altcha.org/docs/integration/proof-of-work-captcha/) probabilistic solver. The Worker issues PBKDF2/SHA-256 challenges with a 32-byte key, prefix `00` and no predetermined counter. A signed challenge lasts 120 seconds and binds the installation key, operation and normalized device UUID. Initial enrollment uses an empty device ID. Renewal has its own `renew` scope.
3. Send `X-EMS-Altcha` containing standard Base64 of UTF-8 JSON `{"challenge": <original challenge>, "solution": {"counter": <integer>, "derivedKey": "<hex>"}}`. Append `"x-ems-altcha"` to the signed component list and put `"x-ems-altcha": <header value>` immediately before the signature parameters in the signature base. Use a fresh request nonce and signature for every attempt. Never put proofs in URLs or logs.
4. Successful responses include the next likely challenge. Enrollment and renewal prepare versions, versions prepares books, and books prepares a chapter. Chapter and search responses each prepare another operation of the same kind. A missing, expired or mismatched proof triggers a new challenge without changing the stored credentials.

The minimum cost depends on the number of valid proofs spent by the same installation key in the preceding 60 seconds, across devices, operations and renewals. The first enrollment challenge uses the base cost or the IP pressure cost without reading this count. At redemption, the SQLite Durable Object checks the current minimum and requests a harder challenge if needed. Unused challenges and views do not raise this count. Once traffic subsides the minimum returns to its base value.

| Operation | 0–14 proofs | 15–29 | 30–59 | 60 or more |
| --- | ---: | ---: | ---: | ---: |
| Initial enrollment | 4,000 | 8,000 | 8,000 | 8,000 |
| Renewal or chapter | 400 | 800 | 1,600 | 3,200 |
| Versions or books | 150 | 300 | 600 | 1,200 |
| Search | 800 | 1,600 | 3,200 | 6,400 |

Costs are PBKDF2 iterations per trial. Solve times vary by challenge and hardware. The fourth and subsequent initial enrollment challenges from an IP in a minute use the maximum cost of 8,000, even across different installation keys. A proof increases the cost of automation. It cannot establish whether the client is an official build.

### Initial Enrollment

Send `POST /v1/enroll`, `Content-Type: application/json`, body `{}`, with **neither** `Authorization` nor `X-EMS-Device`. No API.Bible key or client bootstrap secret is required. The Worker assigns a cryptographically random UUID; clients cannot claim a pre-existing ID by supplying it in the body.

After rate limiting and signature verification, a missing or invalid enrollment solution gets a signed `428` challenge without contacting a Durable Object. Repeating this request can only obtain another challenge. The challenge includes the original request nonce in its signed metadata. Echo the challenge intact and sign the solution with a different nonce. Only a verified solution reaches replay storage, where the retry nonce and proof are checked together before credentials can be issued. Authenticated renewals keep their existing replay checks.

Success is HTTP `200`, JSON, `Cache-Control: no-store`:

```json
{
  "deviceId": "6df0bf45-83d3-4d96-a969-6f34f791b044",
  "accessToken": "ems3_<75 base64url characters>",
  "tokenType": "Bearer",
  "expiresAt": 1700086400000
}
```

`expiresAt` is an absolute Unix timestamp in **milliseconds**, exactly 24 hours after issuance rounded down to the second. The token notation above is schematic; actual tokens are exactly **80 ASCII characters** and match the desktop keyring validator `^[A-Za-z0-9_-]{32,128}$`. Never log tokens or put them in URLs. EMS stores `{origin, token}` in the OS keyring and non-secret device ID/expiry metadata in settings. It can decode signed metadata to recover storage state and schedule renewal, but only Worker verification grants access. The server-generated Bible device ID need not equal the desktop's existing installation UUID.

### Exact Signed Token Format

```text
accessToken = "ems3_" || BASE64URL_NO_PADDING(payload || tag)
payload     = UUID_BYTES_16 || EXPIRY_UINT64_BE_8
tag         = HMAC-SHA-256(UTF8(DEVICE_TOKEN_SECRET),
                          UTF8("EMS:ems-bible-api:device:ems3:" || keyId) || payload)
```

`||` denotes byte/string concatenation as appropriate. The UUID bytes are the 16 bytes obtained by removing the UUID's hyphens and decoding its 32 hexadecimal digits left-to-right (not Windows GUID mixed-endian order). Expiry is an unsigned 64-bit big-endian integer containing Unix **seconds**; the response's `expiresAt` is this value multiplied by 1,000. The 24-byte payload and full 32-byte HMAC form a 56-byte record, encoded once as 75 unpadded base64url characters. The five-character literal prefix makes 80 characters total, with no dots or `=` padding.

The tag covers the exact 87-character public key ID from the verified request, the device UUID and expiry. Verification rejects invalid or noncanonical encodings, future issuance, expiration and a mismatch with the normalized `X-EMS-Device`. The issuance time is the expiry minus 86,400 seconds.

Both `ems3_` and the obsolete `ems2_` prefixes are reserved. Neither falls back to the static registry. An updated desktop automatically replaces rejected `ems2_` credentials by enrolling with its signing key. The new device ID invalidates old device-specific receipts.

### Authenticated Operations And Renewal

Include these headers in addition to the signature headers on all authenticated operations and renewals.

```http
Authorization: Bearer <accessToken>
X-EMS-Device: <deviceId>
Content-Type: application/json
```

Device IDs are case-insensitive for authorization. Sign the exact header value sent. Every signed request must use the key that enrolled the token or was explicitly pinned for that static credential.

Renew using `POST /v1/enroll` with `{}` and **both valid credential headers** before expiry (for example, within the final hour, with jitter). This preserves `deviceId` and existing device-bound view receipts and returns the same response shape with a fresh expiry. The old token remains valid until its original expiry. Valid key-pinned static credentials can use this same call to migrate without changing device identity.

If either credential header is present, authentication is required; missing, invalid, or expired credentials return `401`, never a silent new enrollment. At or after `expiresAt`, an expired signed credential is rejected. After expiry, lost credentials, or signing-key rotation, clear the credential pair and enroll once without either header to get a **new device ID**. Old device-bound receipts cannot be submitted under the new ID; refetch content to obtain new receipts. Prefer pre-expiry renewal when preserving pending receipts matters. Do not automatically replace user-configured legacy credentials on arbitrary errors.

Existing operation bodies:

| Path | JSON body | Success |
| --- | --- | --- |
| `/v1/versions` | `{}` | `200 { versions, planKind, purgeRevision }` |
| `/v1/books` | `{ "id": "<bible-id>" }` | `200 { books }` |
| `/v1/chapter` | `{ "id": "<bible-id>", "chapter": "JHN.3" }` | `200 { rows, receipt, copyright, maxAgeMs }` |
| `/v1/search` | `{ "id": "<bible-id>", "query": "love", "limit": 25, "offset": 0 }` | `200 { results, total, receipt, maxAgeMs }` |
| `/v1/view` | `{ "receipt": "<receipt>", "sessionId": "<uuid>" }` | `202 { accepted: true }` |

### Errors And Retry Behavior

Errors are JSON `{ "error": "<message>" }` with `Cache-Control: no-store`. Branch on HTTP status, not message text.

- `400`: Invalid JSON/body or view receipt. Enrollment requires exactly `{}` and limits the streamed body to 1,024 bytes, even without `Content-Length`; other bodies remain limited to 8,192 bytes.
- `401`: Missing, mismatched, forged, future-issued, expired, or signing-key-invalidated credentials. Re-enroll at most once automatically for managed public credentials, not in an unbounded retry loop.
- `403` covers missing, invalid or stale signatures and unavailable or restricted content. Check the application version and system clock before retrying. Preserve credentials.
- `404`: Unknown path, wrong method, or query string on an API endpoint.
- `409` means a duplicate or expired request or a previously spent proof. Never resend the same signature. Check whether a side effect already took place before issuing a fresh request.
- `428` requests a fresh proof. Check the challenge header and retry at most twice with fresh signatures within the original timeout.
- `429` means throttling. Honor `Retry-After` with jitter or use bounded exponential backoff. Keep the current identity.
- `503`: Missing/malformed configuration, unavailable limiter or unavailable replay storage. Retain existing credentials and retry later with backoff; an operator may need to repair configuration.
- `502`: Upstream/service failure. Retain credentials and use bounded backoff.

### Throttling And Security Boundaries

Default bindings in `wrangler.jsonc` use separate namespaces, each with a 60-second period:

| Binding | Key | Limit |
| --- | --- | --- |
| `IP_LIMITER` | SHA-256 of edge `CF-Connecting-IP`, shared across all recognized POST routes and all device IDs | 300 |
| `ENROLLMENT_LIMITER` | Same IP key; initial enrollment and renewal, including invalid attempts | 10 |
| `ENROLLMENT_PRESSURE` | Same IP key, new enrollment challenges only | 3 before difficulty increases |
| `LIMITER` | Authenticated normalized device UUID; content/view operations and authenticated renewals | 120 |
| `SEARCH_LIMITER` | Authenticated normalized device UUID; searches only | 30 |

The IP check runs before authentication/body parsing; enrollment limits run before body parsing or minting. `X-Forwarded-For` is never trusted. Missing `CF-Connecting-IP` shares an `unknown` bucket instead of bypassing limits. Deploy directly behind Cloudflare, which supplies this header; do not expose an untrusted proxy that can forge it. IP sharing/NAT can affect multiple installations, and rotating IPs can evade IP throttling. Health checks are exempt. Configure WAF/edge protections for malformed routes and distributed abuse if needed.

The four hard limits count HTTP attempts, including a challenge and its signed retry. A cold enrollment normally consumes two of the ten enrollment requests. A prepared proof lets an operation complete in one request. `ENROLLMENT_PRESSURE` adjusts difficulty without issuing a `429`.

With `DEVICE_TOKEN_SECRET` configured, all five limiter bindings are required. Every deployment needs the `REQUEST_NONCES` binding and its SQLite class migration. Registry-only deployments require a pinned key for each static token and an `ALTCHA_SECRET`. They cannot issue fresh credentials.

Cloudflare rate limits are **approximate and per location**, not exact global quotas. They reduce abuse, but are not a global API.Bible cost ceiling; enforce strict contractual budgets separately if required. Public enrollment is intentionally available to any caller, not proof of a licensed desktop install or a paid account. Translation licensing and territory checks still apply on every content request.

Each signing key has its own replay storage. Every fresh nonce claimed by the Worker resets that key's 24-hour inactivity timer, including authenticated challenge requests and view reports. Stateless enrollment challenges, repeated or expired nonces and public health checks do not reset it. An alarm prunes expired nonces and spent challenge IDs. Once both tables are empty, the alarm waits until the inactivity deadline and calls `deleteAll()` to release the object's storage. A returning key automatically recreates its tables.

After an upgrade, objects with a pending alarm and no recorded deadline start a full 24-hour window at the next pruning run. Older objects that already stopped scheduling alarms pick up the new cleanup policy on their next fresh request.

Credential verification is independent of replay storage. Issued credentials still expire after 24 hours. Rotating `DEVICE_TOKEN_SECRET` invalidates all issued tokens while retaining the separate cache and receipt keys. Removing a static registry entry revokes that static token. Credentials already issued during migration remain valid until expiration or rotation.

## Automatic Translations And Caching

Deploy with `API_BIBLE_KEY`; there is no translation provisioning step. The
Worker discovers the key's authorized catalog without an `ids` filter and
returns eligible text Bibles. It uses upstream copyright text for attribution
and links to API.Bible when no publisher override exists. Public-domain status
is never inferred from API access; attribution remains enabled by default.

The API specification describes `countries` as availability countries. The
Worker matches their two-letter `id` values against Cloudflare's request
country, then applies the existing KJV territorial exclusions. Audio Bibles,
invalid IDs, missing names, missing attribution, and unknown/missing country
metadata are excluded rather than assumed unrestricted. Country codes that
cannot be matched are not automatically converted or treated as worldwide.

The first authorized content request in a data center fetches the catalog.
The Worker keeps only the text translation fields needed for display,
attribution and access checks, including country grants, KJV classification
and the upstream revision. Every request still checks its own country and
operator policy. The catalog expires after 30 minutes. Expired permissions
are never used when a refresh fails. Eviction and concurrent cache misses
can trigger additional upstream calls.

The `ems-bible-v2` cache holds binary AES-256-GCM records with a fresh
12-byte IV and a 16-byte authentication tag. The cache key hash is
authenticated as additional data so records cannot move between slots.
The Worker caps catalog data at 8 MiB and other payloads at 2 MiB, with
28 extra bytes for each encrypted record. It checks actual streamed bytes
even if the length is missing. An invalid entry is discarded and fetched
again. Upgrading to this format starts with a cold cache. Previously issued
device-bound view receipts keep their existing format.

New permissions take effect when the catalog refreshes. Changing a
translation's `updatedAt` invalidates its content cache keys. Existing
desktop caches have their own lifetimes.

### Optional Operator Restrictions

`BIBLES` is omitted from the default configuration. Omitted or empty `BIBLES`
enables automatic discovery. An existing non-empty array remains an optional
allowlist: each entry requires `id`, `notice`, `shortText`, HTTPS `infoUrl`, and
`countries` (two-letter codes or `"*"`), with optional `excludedCountries` and
`publicDomain`. These entries can narrow API availability and customize
attribution, but cannot grant a Bible or country missing from the API catalog.
Malformed policy configuration fails closed. No override is needed for normal
automatic operation; remove old allowlists to discover all eligible Bibles.

## Production Deployment & Secret Upload Commands

Run `npm ci` from `cloud/bible-api` before the following steps.

1. **Authenticate Wrangler with your `ems.church` Cloudflare account:**
   ```sh
   npx wrangler login
   ```

2. **Create the FUMS view reporting queue (one-time setup):**
   ```sh
   npx wrangler queues create ems-bible-views
   ```

3. **Upload your Commercial API.Bible key (interactive prompt — never pass the key on the CLI):**
   ```sh
   npx wrangler secret put API_BIBLE_KEY
   ```

4. **Enable public automatic enrollment with a dedicated signing secret:**
   Generate at least 32 random bytes using a password manager or `openssl rand -base64 32`, then paste the result into the interactive secret prompt. The Worker rejects secrets shorter than 32 characters; randomness is the operator's responsibility. Never commit the secret or reuse the upstream API key.
   ```sh
   npx wrangler secret put DEVICE_TOKEN_SECRET
   ```
   By default the Worker derives a separate challenge signing key from `DEVICE_TOKEN_SECRET` using an ALTCHA-specific HMAC context. To rotate challenges separately, set `ALTCHA_SECRET` with `npx wrangler secret put ALTCHA_SECRET` using the same randomness and length requirements. No challenge secret goes in the desktop app.

   The checked-in configuration includes all required rate limit bindings. Ensure namespace IDs `4301` through `4305` are unique for their intended purpose in your Cloudflare account. `EMS_DEVICES` is no longer required for public clients.

   Standard installations need no provisioning. For manually provisioned devices, replace old hash-only `EMS_DEVICES` entries before rollout. Run the sidecar with `--signing-public-key` under the EMS user with `EMS_BIBLE_PROFILE_DIR` set to the existing absolute profile directory. Use that public value with `node scripts/provision-device.mjs <public-key> [device-uuid]`. Store the returned `{tokenHash, publicKey}` mapping in the secret and protect the token. Only pinned static entries work.

5. **(Optional) Upload a dedicated receipt-encryption secret so `API_BIBLE_KEY` rotations keep active view receipts valid:**
   ```sh
   npx wrangler secret put RECEIPT_SECRET
   ```

6. **Distribute the updated desktop before enforcing signatures and ALTCHA.** The sidecar can sign requests and accept responses without challenges from the previous Worker. After cutover, clients without signing or ALTCHA support lose access to Web Bibles. The deployment applies the `RequestNonces` SQLite migration from `wrangler.jsonc`. Deploy from this directory with the configured entry point.
   ```sh
   npx wrangler deploy
   ```

7. **Verify the live custom domain:**
   ```sh
   curl https://bible-api.ems.church/v1/health
   ```

8. **Check an updated desktop.** From the repository root, use
   `make dev` for a local build, or your normal release packaging workflow.
   The .NET sidecar and desktop code must both be updated; deploying the Worker
   alone cannot update installed apps. Open Web Bible preferences to verify
   automatic connection, then restart EMS and check that it restores access.
   The health endpoint alone does not verify enrollment, API-key validity, or
   translation availability. Test native keyring access on each supported OS.

### Takedown and termination

Follow the [removal runbook and dated drill log](REMOVALS.md) for the 24-hour takedown and 72-hour termination deadlines, global cache eviction, client and output checks, and case journal.

Set `REMOVED_BIBLES` to an array of exact upstream IDs to exclude from discovery and block on books, chapters and searches. The default is `[]`. The string `"*"` disables all POST operations. Health stays available to signal removal even after the upstream key is revoked. Invalid removal settings return 503. The opaque `purgeRevision` in health and versions scopes cache entries. It changes with `REMOVED_BIBLES`, `CACHE_REVISION`, `BIBLES` or the plan. Increment `CACHE_REVISION` to rotate the cache encryption key too.

## Verification

From the repository root, build the host sidecar first. On Linux x64 run
`make derived/bin/web-bible-rpc-linux-x64`. Then run these checks from
`cloud/bible-api`.

```sh
npm ci
npm test
npm run check
```

The suite exercises commercial review drafts, NC restrictions, upstream
metadata changes, territory, attribution, direct requests, cache revocation
and desktop cleanup. It also covers signed enrollment, ALTCHA, replay
protection, throttling, encrypted caching and FUMS reporting. Desktop
tests use the real .NET sidecar with mocked credentials and Worker bindings.
Run `node --test ../../tests/api_bible_worker.test.mjs` for focused Worker tests.

The Wrangler dry run checks packaging and configuration locally. These
checks leave production untouched. Verify actual license grants, production
secrets and live Cloudflare limits separately.
