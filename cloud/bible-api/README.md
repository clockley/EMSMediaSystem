# EMS Bible API Worker (`bible-api.ems.church`)

Cloudflare Worker + Cloudflare Queues proxy for commercial API.Bible access in EMS Media System.

## Responsibilities

- **Credential isolation:** Holds `API_BIBLE_KEY` as a Cloudflare Worker secret so no desktop binary, IPC message, log, or project file ever touches the API.Bible key.
- **Public automatic enrollment:** Issues device-bound, HMAC-SHA-256 signed bearer credentials lasting 24 hours, with no account, shared client secret, registry write, or operator provisioning. Existing `EMS_DEVICES` tokens remain supported.
- **Layered abuse throttling:** Checks a shared IP allowance before authentication, a separate IP enrollment allowance, and authenticated device/search allowances before content/cache work.
- **Automatic catalog discovery:** Fetches all Bibles authorized for `API_BIBLE_KEY` with `GET /v1/bibles?include-full-details=true`; no manual translation list is required. The encrypted upstream catalog is cached for 30 minutes per Cloudflare data center, shared across devices and countries. Availability and attribution are applied per request.
- **Encrypted content cache:** Book, chapter, and search payloads retain their separate 6-hour cache. Catalog and content are encrypted with AES-256-GCM, scoped to `CACHE_REVISION` and `API_BIBLE_KEY`. Current catalog permissions are checked before serving cached content.
- **Territorial & commercial enforcement:** Uses `request.cf.country` at the Cloudflare edge to enforce per-translation `countries` allowlists and Crown Copyright restrictions on the King James / Authorized Version (`GB`, `IM`, `JE`, `GG`, and UK Overseas Territories).
- **FUMS v3 reporting:** Issues short-lived device-bound AES-GCM view receipts for every returned Scripture/search response and delivers actual view reports (`t`, `dId`, `sId`) asynchronously to `https://fums.api.bible/f3` via the `ems-bible-views` Cloudflare Queue with subrequest URL tracing disabled.

## Endpoints

| Method & path | Purpose |
| --- | --- |
| `GET /v1/health` | Health, domain (`bible-api.ems.church`), and protocol check |
| `POST /v1/enroll` | Public enrollment or authenticated renewal; returns a device ID and expiring access token |
| `POST /v1/versions` | Authorized & territory-filtered translations for the requesting device |
| `POST /v1/books` | Book & chapter metadata for an authorized `id` |
| `POST /v1/chapter` | Verbatim verse rows + encrypted FUMS view receipt for `GEN.1` etc. |
| `POST /v1/search` | Text search results + encrypted FUMS view receipt |
| `POST /v1/view` | Enqueue an actual FUMS v3 view report (`receipt` + `sessionId`) |

## Desktop Endpoint Contract

Base URL: `https://bible-api.ems.church`. Protocol remains `1`; existing content request/response shapes do not change. EMS calls enrollment through the .NET sidecar automatically when Web Bibles are first loaded; users do not enter a token or run provisioning commands.

### Initial Enrollment

Send `POST /v1/enroll`, `Content-Type: application/json`, body `{}`, with **neither** `Authorization` nor `X-EMS-Device`. No API.Bible key or client bootstrap secret is required. The Worker assigns a cryptographically random UUID; clients cannot claim a pre-existing ID by supplying it in the body.

Success is HTTP `200`, JSON, `Cache-Control: no-store`:

```json
{
  "deviceId": "6df0bf45-83d3-4d96-a969-6f34f791b044",
  "accessToken": "ems2_<75 base64url characters>",
  "tokenType": "Bearer",
  "expiresAt": 1700086400000
}
```

`expiresAt` is an absolute Unix timestamp in **milliseconds**, exactly 24 hours after issuance rounded down to the second. The token notation above is schematic; actual tokens are exactly **80 ASCII characters** and match the desktop keyring validator `^[A-Za-z0-9_-]{32,128}$`. Never log tokens or put them in URLs. EMS stores `{origin, token}` in the OS keyring and non-secret device ID/expiry metadata in settings. It can decode signed metadata to recover storage state and schedule renewal, but only Worker verification grants access. The server-generated Bible device ID need not equal the desktop's existing installation UUID.

### Exact Signed Token Format

```text
accessToken = "ems2_" || BASE64URL_NO_PADDING(payload || tag)
payload     = UUID_BYTES_16 || EXPIRY_UINT64_BE_8
tag         = HMAC-SHA-256(UTF8(DEVICE_TOKEN_SECRET),
                          UTF8("EMS:ems-bible-api:device:ems2:") || payload)
```

`||` denotes byte/string concatenation as appropriate. The UUID bytes are the 16 bytes obtained by removing the UUID's hyphens and decoding its 32 hexadecimal digits left-to-right (not Windows GUID mixed-endian order). Expiry is an unsigned 64-bit big-endian integer containing Unix **seconds**; the response's `expiresAt` is this value multiplied by 1,000. The 24-byte payload and full 32-byte HMAC form a 56-byte record, encoded once as 75 unpadded base64url characters. The five-character literal prefix makes 80 characters total, with no dots or `=` padding.

The domain-separation string binds the service, device-credential purpose, and format version into the HMAC. The UUID and expiry are both signed. Issuance time is implied as `expiry - 86400`; verification rejects future issuance, expiry at or before the current second, expiry below 86400, unsafe millisecond timestamps, noncanonical base64url, and wrong lengths. The decoded UUID must match normalized `X-EMS-Device`.

`ems2_` is reserved for signed credentials: failed signed verification never falls back to `EMS_DEVICES`. Other legacy static tokens remain supported. The earlier dotted `ems1.<payload>.<signature>` prototype is no longer accepted; any prototype clients must re-enroll without credential headers. Endpoint response fields and renewal behavior are unchanged. No desktop validator changes are required for this format.

### Authenticated Operations And Renewal

Send the following headers on all five existing content/view operations:

```http
Authorization: Bearer <accessToken>
X-EMS-Device: <deviceId>
Content-Type: application/json
```

Device IDs are case-insensitive. Tokens bind the normalized ID, service audience, issue time, expiry, and version via HMAC-SHA-256 using the independent `DEVICE_TOKEN_SECRET`. Verification precedes all content cache access, upstream calls, and view enqueueing. Tokens are bearer credentials, not hardware attestation: anyone holding both fields can use them.

Renew using `POST /v1/enroll` with `{}` and **both valid credential headers** before expiry (for example, within the final hour, with jitter). This preserves `deviceId` and existing device-bound view receipts and returns the same response shape with a fresh expiry. The old token remains valid until its original expiry. Valid legacy static credentials can use this same call to migrate without changing device identity.

If either credential header is present, authentication is required; missing, invalid, or expired credentials return `401`, never a silent new enrollment. At or after `expiresAt`, an expired signed credential is rejected. After expiry, lost credentials, or signing-key rotation, clear the credential pair and enroll once without either header to get a **new device ID**. Old device-bound receipts cannot be submitted under the new ID; refetch content to obtain new receipts. Prefer pre-expiry renewal when preserving pending receipts matters. Do not automatically replace user-configured legacy credentials on arbitrary errors.

Existing operation bodies:

| Path | JSON body | Success |
| --- | --- | --- |
| `/v1/versions` | `{}` | `200 { versions, planKind }` |
| `/v1/books` | `{ "id": "<bible-id>" }` | `200 { books }` |
| `/v1/chapter` | `{ "id": "<bible-id>", "chapter": "JHN.3" }` | `200 { rows, receipt, copyright, maxAgeMs }` |
| `/v1/search` | `{ "id": "<bible-id>", "query": "love", "limit": 25, "offset": 0 }` | `200 { results, total, receipt, maxAgeMs }` |
| `/v1/view` | `{ "receipt": "<receipt>", "sessionId": "<uuid>" }` | `202 { accepted: true }` |

### Errors And Retry Behavior

Errors are JSON `{ "error": "<message>" }` with `Cache-Control: no-store`. Branch on HTTP status, not message text.

- `400`: Invalid JSON/body or view receipt. Enrollment requires exactly `{}` and limits the streamed body to 1,024 bytes, even without `Content-Length`; other bodies remain limited to 8,192 bytes.
- `401`: Missing, mismatched, forged, future-issued, expired, or signing-key-invalidated credentials. Re-enroll at most once automatically for managed public credentials, not in an unbounded retry loop.
- `403`: Translation/content unavailable or territory restricted. Do not re-enroll to bypass policy.
- `404`: Unknown path, wrong method, or query string on an API endpoint.
- `429`: Throttled. Worker limit rejections include `Retry-After: 60` (seconds); wait at least this long plus jitter. Upstream API.Bible `429` may omit that header; use bounded exponential backoff. Do not rotate IDs or re-enroll in response to throttling.
- `503`: Missing/malformed configuration or unavailable limiter. Retain existing credentials and retry later with backoff; an operator may need to repair configuration.
- `502`: Upstream/service failure. Retain credentials and use bounded backoff.

### Throttling And Security Boundaries

Default bindings in `wrangler.jsonc` use separate namespaces, each with a 60-second period:

| Binding | Key | Limit |
| --- | --- | --- |
| `IP_LIMITER` | SHA-256 of edge `CF-Connecting-IP`, shared across all recognized POST routes and all device IDs | 300 |
| `ENROLLMENT_LIMITER` | Same IP key; initial enrollment and renewal, including invalid attempts | 10 |
| `LIMITER` | Authenticated normalized device UUID; content/view operations and authenticated renewals | 120 |
| `SEARCH_LIMITER` | Authenticated normalized device UUID; searches only | 30 |

The IP check runs before authentication/body parsing; enrollment limits run before body parsing or minting. `X-Forwarded-For` is never trusted. Missing `CF-Connecting-IP` shares an `unknown` bucket instead of bypassing limits. Deploy directly behind Cloudflare, which supplies this header; do not expose an untrusted proxy that can forge it. IP sharing/NAT can affect multiple installations, and rotating IPs can evade IP throttling. Health checks are exempt. Configure WAF/edge protections for malformed routes and distributed abuse if needed.

With `DEVICE_TOKEN_SECRET` configured, all four limiter bindings are required: missing bindings or limiter errors fail closed. Legacy-only deployments without the new signing secret can continue using their old bindings. Public enrollment is unavailable until the signing secret is installed.

Cloudflare rate limits are **approximate and per location**, not exact global quotas. They reduce abuse, but are not a global API.Bible cost ceiling; enforce strict contractual budgets separately if required. Public enrollment is intentionally available to any caller, not proof of a licensed desktop install or a paid account. Translation licensing and territory checks still apply on every content request.

Credentials are stateless and are not written to `EMS_DEVICES`, KV, cache, or logs. There is no individual signed-token revocation list. Rotating `DEVICE_TOKEN_SECRET` immediately invalidates all signed credentials, but not legacy tokens, cache encryption, or receipt encryption. Removing an `EMS_DEVICES` entry revokes that legacy token only; signed credentials already issued through migration remain valid until expiry or signing-secret rotation. No signing secret falls back to `API_BIBLE_KEY` or `RECEIPT_SECRET`.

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

The first authorized request in a data center fetches and caches the full
catalog. Requests reuse it until 30 minutes have elapsed, then the next request
refreshes it. No Cron trigger, database, or additional binding is needed. The
Cloudflare Cache API is per data center, not globally replicated: cold data
centers, eviction, and simultaneous cache misses can cause additional upstream
calls. Expired catalogs are not served when a refresh fails. Cache entries are
isolated by API key and revision, and contain encrypted data only.

Country filtering and optional policy restrictions run after each catalog read,
before any cached content is served. New permissions take effect when the
catalog refreshes; changing a translation's `updatedAt` invalidates its content
cache keys. Existing desktop-side caches have their own lifetimes.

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

From `cloud/bible-api`:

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
   The checked-in configuration includes all required rate limit bindings. Ensure namespace IDs `4301` through `4304` are unique for their intended purpose in your Cloudflare account. `EMS_DEVICES` is no longer required for public clients.

   Preserve any existing `EMS_DEVICES` secret only if older desktops still use it. There is no per-installation deployment or provisioning step for updated desktops.

5. **(Optional) Upload a dedicated receipt-encryption secret so `API_BIBLE_KEY` rotations keep active view receipts valid:**
   ```sh
   npx wrangler secret put RECEIPT_SECRET
   ```

6. **Deploy to `https://bible-api.ems.church`:**
   ```sh
   npx wrangler deploy
   ```

7. **Verify the live custom domain:**
   ```sh
   curl https://bible-api.ems.church/v1/health
   ```

8. **Rebuild and distribute the updated desktop:** From the repository root, use
   `make dev` for a local build, or your normal release packaging workflow.
   The .NET sidecar and desktop code must both be updated; deploying the Worker
   alone cannot update installed apps. Open Web Bible preferences to verify
   automatic connection, then restart EMS and check that it restores access.
   The health endpoint alone does not verify enrollment, API-key validity, or
   translation availability. Test native keyring access on each supported OS.

### Emergency Cache Purge (< 24h Takedown Compliance)

Increment `"CACHE_REVISION"` in `wrangler.jsonc` and run `npx wrangler deploy` to bypass existing catalog/content cache entries at every data center. The revision also changes their encryption key. Removing upstream permission takes effect on the next catalog refresh; changing an optional allowlist takes effect on the next request without waiting for catalog expiry. Do not empty an allowlist to disable all Bibles: empty means automatic discovery. Worker invalidation does not erase already-delivered desktop content.

## Verification

From the repository root, build the host sidecar first (on Linux x64: `make derived/bin/web-bible-rpc-linux-x64`). Then, from `cloud/bible-api`, run `npm test` for the Bible tests and `npm run check` for a Wrangler dry-run bundle/config check. Focused Worker tests: `node --test ../../tests/api_bible_worker.test.mjs`. Tests cover automatic discovery, exact 30-minute catalog expiry, cross-country/device sharing, separate data-center caches, upstream revocations, key/revision isolation, optional restrictions, and attribution, alongside enrollment, throttling, encrypted content caching, and FUMS reporting. Desktop integration tests exercise the real .NET sidecar and Worker handler with mocked credential storage and bindings; they never touch the developer's keyring. A dry-run does not validate live Cloudflare limiter accuracy or production secrets. None of these checks deploys to production.
