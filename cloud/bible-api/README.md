# EMS Bible API Worker (`bible-api.ems.church`)

Cloudflare Worker + Cloudflare Queues proxy for commercial API.Bible access in EMS Media System.

## Responsibilities

- **Credential isolation:** Holds `API_BIBLE_KEY` as a Cloudflare Worker secret so no desktop binary, IPC message, log, or project file ever touches the API.Bible key.
- **Automatic enrollment** issues a 24-hour credential bound to a P-256 public key and the country of enrollment. Every POST requires proof of possession, including first enrollment and renewal. Enrollment, renewal and content access also require a short-lived grant from the [EMS account Worker](../auth-api/README.md).
- **Probabilistic ALTCHA v2** requires a fresh proof for enrollment, renewal and content access. Initial enrollment normally uses `00`, normal authenticated and device operations use `000`, and pressure escalations require `0000`.
- **Layered abuse throttling** applies IP and device limits at the edge. Global and per-installation budgets protect catalog refreshes, book lists and chapters when cache misses spike.
- **Automatic catalog discovery:** Fetches all Bibles authorized for `API_BIBLE_KEY` with `GET /v1/bibles?include-full-details=true`; no manual translation list is required. The encrypted upstream catalog is cached for 30 minutes per Cloudflare data center, shared across devices and countries. Availability and attribution are applied per request.
- **Encrypted content cache** keeps book, chapter and search records for up to six hours. An edge miss can reuse an encrypted record from another data center. Current catalog permissions are checked before serving cached content.
- **Territorial & commercial enforcement:** Uses `request.cf.country` at the Cloudflare edge to enforce per-translation `countries` allowlists and Crown Copyright restrictions on the King James / Authorized Version (`GB`, `IM`, `JE`, `GG`, and UK Overseas Territories).
- **FUMS v3 reporting** uses short-lived device-bound AES-GCM receipts for Scripture and search responses. Each receipt contains the FUMS token and a SHA-256 hash of the authenticated user ID (`uId`). The `ems-bible-views` Cloudflare Queue delivers view reports (`t`, `dId`, `sId`, `uId`) to `https://fums.api.bible/f3` with subrequest URL tracing disabled. Legacy receipts without `uId` remain valid until they expire.

## Endpoints

| Method & path | Purpose |
| --- | --- |
| `GET /v1/health` | Health, domain, protocol, `purgeRevision` and `disabled` |
| `POST /v1/enroll` | Subscriber enrollment or authenticated renewal; returns a device ID and expiring access token |
| `POST /v1/devices` | List enrolled computers and removal allowance for the signed-in account (no device credentials) |
| `POST /v1/devices/remove` | Remove an enrolled computer (`{ deviceId }`) within the rolling 30-day removal cap |
| `POST /v1/versions` | Authorized & territory-filtered translations for the requesting device |
| `POST /v1/books` | Book & chapter metadata for an authorized `id` |
| `POST /v1/chapter` | Verbatim verse rows + encrypted FUMS view receipt for `GEN.1` etc. |
| `POST /v1/search` | Text search results + encrypted FUMS view receipt |
| `POST /v1/view` | Enqueue an actual FUMS v3 view report (`receipt` + `sessionId`) |

## Desktop Endpoint Contract

Base URL: `https://bible-api.ems.church`. Protocol remains `1`; existing content request/response shapes do not change. After sign-in, EMS calls enrollment through the .NET sidecar automatically when Web Bibles are first loaded. Users do not enter a token or run provisioning commands.

### Paid access

The [account Worker](../auth-api/README.md) must be deployed in the same Cloudflare account. Its private `Access` entrypoint is bound as `AUTH`. Supply the `licensed_bible_translations` grant in `X-EMS-Access` for enrollment, renewal, versions, books, chapters and search. The Worker verifies it after request proof redemption and before issuing device credentials or opening any cache. This applies to static devices too. Public health checks and signed, receipt-bound view reports need no account grant. A missing or invalid grant returns HTTP 402. An unavailable authorization service fails closed with 503.

### Signing requests

The sidecar implements a fixed [HTTP Message Signatures profile](https://www.rfc-editor.org/rfc/rfc9421.html). Only `GET /v1/health` is unsigned. The following header templates show an authenticated request before the first challenge.

```http
Content-Digest: sha-256=:<standard base64 SHA-256 of exact JSON body bytes>:
Signature-Input: ems=("@method" "@target-uri" "content-digest" "x-ems-device" "authorization" "x-ems-access");created=<unix-seconds>;nonce="<uuid>";keyid="<keyId>";alg="ecdsa-p256-sha256"
Signature: ems=:<standard base64 signature>:
```

For initial enrollment omit the device and Authorization components and headers. Keep X-EMS-Access. For view reports include both device credentials and omit X-EMS-Access. Serialize the JSON once. The signature base joins the following lines with LF, without a final newline.

```text
"@method": POST
"@target-uri": https://bible-api.ems.church/v1/versions
"content-digest": <Content-Digest value>
"x-ems-device": <X-EMS-Device value>
"authorization": Bearer <accessToken>
"x-ems-access": <licensed_bible_translations grant>
"@signature-params": <Signature-Input value after ems=>
```

Sign the UTF-8 bytes with ECDSA P-256 and SHA-256. The signature is the fixed 64-byte IEEE P1363 form. The key ID is the unpadded base64url encoding of the 65-byte uncompressed public point. Keep the private key in the sidecar's native keyring. Do not log headers or signature bases.

Use a new lowercase UUID for each attempt. The Worker allows 120 seconds of clock skew in either direction. Initial enrollment challenges are stateless. Before issuing credentials or serving an authenticated operation, the Worker atomically claims the signed request nonce in the installation's `RequestNonces` Durable Object. If replay storage fails, the operation fails closed. Keep clocks synchronized and preserve the original URI when proxying requests.

Any subscriber with Web Bible access can generate a key and enroll. Signatures address stolen tokens, request modification and replay. They provide no attestation of the executable or the operator's identity.

### ALTCHA v2 proof of work

Every enrollment, renewal, versions, books, chapter and search operation needs a single-use proof. Health checks and view reporting are exempt. A view report still needs its signature, credentials and receipt.

1. If no matching proof is ready, send a signed POST. HTTP `428` includes `X-EMS-Altcha-Challenge` containing standard Base64 of the JSON challenge. This first challenge precedes credential issuance, cache lookup and any API.Bible call.
2. Use the [ALTCHA v2](https://altcha.org/docs/integration/proof-of-work-captcha/) probabilistic solver. The Worker issues PBKDF2/SHA-256 challenges with a 32-byte key, a signed hexadecimal `keyPrefix` and no predetermined counter. A signed challenge lasts 120 seconds and binds the installation key, operation and normalized device UUID. Initial enrollment uses an empty device ID. Renewal has its own `renew` scope.
3. Send `X-EMS-Altcha` containing standard Base64 of UTF-8 JSON `{"challenge": <original challenge>, "solution": {"counter": <integer>, "derivedKey": "<hex>"}}`. Append `"x-ems-altcha"` to the signed component list and put `"x-ems-altcha": <header value>` immediately before the signature parameters in the signature base. Use a fresh request nonce and signature for every attempt. Never put proofs in URLs or logs.
4. Under pressure, a book, chapter or search cache miss can return a second `428` after the first proof was spent. This challenge includes the original `Content-Digest` as signed `data.extraDigest`. Keep the request body unchanged and sign the retry with the new solution and a fresh nonce. Limit retries to two per operation.
5. Successful responses include the next likely challenge. Enrollment and renewal prepare versions, versions prepares books, and books prepares a chapter. Chapter and search responses each prepare another operation of the same kind. A missing, expired or mismatched proof triggers a new challenge without changing the stored credentials.

The Worker sets `cost` to **32 PBKDF2 iterations per trial**. A signed `keyPrefix` of `00` requires 8 zero bits and averages 256 trials. The `000` prefix requires 12 zero bits and averages 4,096 trials. The `0000` prefix requires 16 zero bits and averages 65,536 trials. The Worker verifies the signature and performs at most one PBKDF2 derivation for any prefix.

| Operation | Required prefix |
| --- | --- |
| Initial enrollment without credentials | `00` normally, `0000` under enrollment pressure |
| Renewal, versions, books, chapter, search, devices and device removal | `000` normally, including the first prepared challenge sent with the credential |
| Extra proof under [upstream pressure](#global-upstream-circuit-breaker) | `0000` |

The fourth and subsequent initial enrollment challenges from one IPv4 address or IPv6 /64 in a minute require `0000`, even across different installation keys. When a solution arrives, the Durable Object also requires `0000` for enrollment if the signing key has spent at least 15 work units in the preceding 60 seconds. Each redeemed search proof counts as four units, including on a cache hit. Every other redeemed proof counts as one. Unused challenges, replays and views contribute zero. A weaker proof receives a fresh `428` challenge. Stronger valid prefixes remain accepted for rolling compatibility.

This enrollment burst threshold affects initial enrollment only. Normal authenticated and device operations use `000`, while the additional proof under [upstream pressure](#global-upstream-circuit-breaker) requires `0000`. A proof increases the cost of automation. It cannot establish whether the client is an official build.

The sidecar starts solving the next likely challenge on a background thread as soon as successful content headers arrive. Enrollment waits for the validated device ID. A requested proof takes priority over unfinished predictions. An immediate request, a different operation or an expired proof can still require waiting for a solve. Solve times vary by hardware and challenge.

### Initial Enrollment

Send `POST /v1/enroll`, `Content-Type: application/json`, body `{}`, with **neither** `Authorization` nor `X-EMS-Device`. Include the signed `X-EMS-Access` grant. No API.Bible key or client bootstrap secret is required. The Worker assigns a cryptographically random UUID; clients cannot claim a pre-existing ID by supplying it in the body.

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
                          UTF8("EMS:ems-bible-api:device:ems3:" || keyId || ":" || country) || payload)
```

`||` denotes byte/string concatenation as appropriate. The UUID bytes are the 16 bytes obtained by removing the UUID's hyphens and decoding its 32 hexadecimal digits left-to-right (not Windows GUID mixed-endian order). Expiry is an unsigned 64-bit big-endian integer containing Unix **seconds**; the response's `expiresAt` is this value multiplied by 1,000. The 24-byte payload and full 32-byte HMAC form a 56-byte record, encoded once as 75 unpadded base64url characters. The five-character literal prefix makes 80 characters total, with no dots or `=` padding.

The tag covers the exact 87-character public key ID from the verified request, the enrollment country, the device UUID and expiry. The Worker derives `country` from [Cloudflare's `request.cf.country`](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties) on each request. It trims and uppercases the two-letter code and ignores client headers. Missing or invalid codes, including `XX` and `T1`, prevent initial enrollment (`403`). For local testing only, `DEV_COUNTRY` supplies a fallback when edge metadata is unavailable.

All signed-token operations, including renewal and view reporting, return `401` if the country changes or cannot be resolved. Changing networks within a country preserves the credential. Verification also rejects invalid or noncanonical encodings, future issuance, expiration and a mismatch with the normalized `X-EMS-Device`. The issuance time is the expiry minus 86,400 seconds.

Both `ems3_` and the obsolete `ems2_` prefixes are reserved. Neither falls back to the static registry. Earlier `ems3_` tokens without a country in their tags are invalid. The desktop replaces rejected managed credentials once and retries the read. Re-enrollment with the same registered installation key keeps its device ID.

### Authenticated Operations And Renewal

Include these headers in addition to the signature headers on all authenticated operations and renewals.

```http
Authorization: Bearer <accessToken>
X-EMS-Device: <deviceId>
Content-Type: application/json
```

Device IDs are case-insensitive for authorization. Sign the exact header value sent. Every signed request must use the key that enrolled the token or was explicitly pinned for that static credential.

Renew using `POST /v1/enroll` with `{}` and **both valid credential headers** before expiry (for example, within the final hour, with jitter). This preserves `deviceId` and existing device-bound view receipts and returns the same response shape with a fresh expiry. The old token remains valid until its original expiry. Valid key-pinned static credentials can use this same call to migrate without changing device identity.

If either credential header is present, authentication is required. Missing, invalid, or expired credentials return `401`. After expiry, lost credentials, or Worker signing-secret rotation, clear the credential pair and enroll once without either header. A different installation key consumes a separate seat and receives a new device ID. Old device-bound receipts cannot be submitted under a different ID. Do not automatically replace user-configured legacy credentials on arbitrary errors.

Existing operation bodies:

| Path | JSON body | Success |
| --- | --- | --- |
| `/v1/versions` | `{}` | `200 { versions, planKind, purgeRevision }` |
| `/v1/books` | `{ "id": "<bible-id>" }` | `200 { books }` |
| `/v1/chapter` | `{ "id": "<bible-id>", "chapter": "JHN.3" }` | `200 { rows, receipt, copyright, maxAgeMs }` |
| `/v1/search` | `{ "id": "<bible-id>", "query": "love", "limit": 25, "offset": 0 }` | `200 { results, total, receipt, maxAgeMs }` |
| `/v1/view` | `{ "receipt": "<receipt>", "sessionId": "<uuid>" }` | `202 { accepted: true }` |

The Worker trims search text and accepts up to 200 UTF-16 code units. A query must include a Unicode letter or number. If it contains a Latin letter, it needs at least three letters or numbers in total. Punctuation, spaces and combining marks add no length toward that minimum. Short queries such as `愛` remain valid. The Worker clamps `limit` to 1–50 and `offset` to 0–500.

### Errors And Retry Behavior

Errors are JSON `{ "error": "<message>" }` with `Cache-Control: no-store`. Branch on HTTP status, not message text.

- `400` indicates an invalid request or view receipt. Enrollment and device listing require exactly `{}`. Enrollment and device management accept up to 1,024 bytes, even without `Content-Length`. Other bodies remain limited to 8,192 bytes.
- `401` indicates missing, mismatched, forged, future-issued, expired or revoked credentials, including a country mismatch. Automatically re-enroll at most once for managed public credentials.
- `402` requires a fresh account grant or subscription. Never replace the device credential for this response.
- `403` covers invalid signatures, unknown enrollment country, restricted content, seat limits and device removal. Discard credentials only for an explicit device removal. A full plan can regain access when a seat opens.
- `404` indicates an unknown path, wrong method, query string on an API endpoint or a device missing from the account.
- `409` means a duplicate or expired request or a previously spent proof. Never resend the same signature. Check whether a side effect already took place before issuing a fresh request.
- `428` requests a fresh proof. Check the challenge header and retry at most twice with fresh signatures within the original timeout.
- `429` means throttling. Honor `Retry-After` with jitter or use bounded exponential backoff. Keep the current identity.
- `503`: Missing/malformed configuration, unavailable limiter or unavailable replay storage. Retain existing credentials and retry later with backoff; an operator may need to repair configuration.
- `502`: Upstream/service failure. Retain credentials and use bounded backoff.

### Throttling And Security Boundaries

Default bindings in `wrangler.jsonc` use separate namespaces, each with a 60-second period:

| Binding | Key | Limit |
| --- | --- | --- |
| `IP_LIMITER` | SHA-256 of the IPv4 address or normalized IPv6 /64 from `CF-Connecting-IP`, shared across all recognized POST routes and device IDs | 300 |
| `ENROLLMENT_LIMITER` | Same IP key for initial enrollment and renewal, including invalid attempts | 10 |
| `ENROLLMENT_PRESSURE` | Same IP key, new enrollment challenges only | 3 before difficulty increases |
| `LIMITER` | Authenticated normalized device UUID; content/view operations and authenticated renewals | 120 |
| `SEARCH_LIMITER` | Authenticated normalized device UUID; searches only | 30 |

The IP check runs before authentication and body parsing. Enrollment limits run before body parsing or minting. IPv4-mapped IPv6 addresses use the corresponding IPv4 bucket. When Cloudflare [overwrites the address with Pseudo IPv4](https://developers.cloudflare.com/network/pseudo-ipv4/), the Worker recognizes the Class E address and uses the /64 from `CF-Connecting-IPv6`. It ignores that secondary header for all other addresses and always ignores `X-Forwarded-For`. Missing or malformed addresses share the `unknown` bucket.

Deploy directly behind Cloudflare, which supplies the address. Shared networks can affect multiple installations, and changing IPv4 addresses or IPv6 prefixes can evade IP throttling. Health checks are exempt. Configure WAF/edge protections for malformed routes and distributed abuse if needed.

The four hard limits count HTTP attempts, including a challenge and its signed retry. A cold enrollment normally consumes two of the ten enrollment requests. A prepared proof lets an operation complete in one request. `ENROLLMENT_PRESSURE` adjusts difficulty without issuing a `429`.

With `DEVICE_TOKEN_SECRET` configured, all five limiter bindings are required. Every deployment needs the `REQUEST_NONCES` and `UPSTREAM_BREAKER` bindings and their SQLite class migrations. Registry-only deployments require a pinned key for each static token and an `ALTCHA_SECRET`. They cannot issue fresh credentials.

The five Cloudflare rate limits are **approximate and per location**. A token can still reach multiple locations within the same country, and callers can enroll separately in each country. Translation licensing and territory checks still apply on every content request.

### Global upstream circuit breaker

All locations share one `UpstreamBreaker` Durable Object named `api.bible`. It decides whether to admit each call to `rest.api.bible` in a rolling 60-second window. Local hits bypass this object. On an edge miss the same RPC checks for a shared encrypted copy before reserving upstream capacity. Only the caller leading an upstream fetch spends capacity. A cold search can use two slots for a catalog refresh and a search. Only the latter counts against the search limits. An attempt still counts if the upstream call fails.

| Setting in `wrangler.jsonc` | Default | Scope |
| --- | ---: | --- |
| `UPSTREAM_MISSES_PER_MINUTE` | 300 | All API.Bible calls combined |
| `SEARCH_MISSES_PER_MINUTE` | 60 | Searches within the shared pool |
| `CATALOG_RESERVE_PER_MINUTE` | 30 | Protected catalog refreshes |
| `BOOKS_RESERVE_PER_MINUTE` | 30 | Protected book lists |
| `CHAPTER_RESERVE_PER_MINUTE` | 150 | Protected chapters |
| `INSTALLATION_MISSES_PER_MINUTE` | 24 | All calls by one signing key |
| `INSTALLATION_SEARCHES_PER_MINUTE` | 6 | Searches within that key's allowance |

Each route uses its own reserve first. All routes can use the remaining **90 shared slots**, including up to 60 searches. Unused reserves stay available to their own route. Set limits to positive integers and reserves to nonnegative integers. The total minus the three reserves must accommodate the search limit.

The installation allowance follows the verified signing key across connections, locations, credential renewals and re-enrollment. Pressure is the highest utilization of the global budget, the shared pool when needed, and the search budget for searches. Once a key has spent three slots in the window, book, chapter and search misses require one extra proof at 75% pressure. At 90% those misses receive `429`, leaving room for lighter callers. Catalog refreshes remain subject to the hard limits. Many independent keys can still exhaust a route.

Denials and challenges consume no slots. A `429` includes `Retry-After` in seconds based on current admissions. Invalid configuration or unavailable protection returns `503` on a miss. The initial quota decision has a two-second timeout. A late admission can still cost one slot but cannot start an upstream fetch. Waiting for an already admitted [shared cache fill](#shared-encrypted-cache) has a separate ten-second limit. Valid cache hits remain available while catalog permissions are current. Enrollment, health checks and FUMS reporting bypass the breaker.

The breaker keeps admission times, routes and a truncated hash of each signing key for the rolling window. An alarm clears expired records during idle periods. Older admissions without route data use shared capacity until they expire.

#### Sizing and monitoring

With 5,000 active installations each requesting one chapter per minute, at most 240 chapter calls fit if chapters use every shared slot. At least 95.2% of chapter requests must then avoid an upstream call through cache reuse or coalescing. If other routes consume the shared pool, 150 protected chapter calls require 97% reuse. These figures assume the requests fit per-key limits and catalog permissions are current. [Cloudflare caches are local to each data center](https://developers.cloudflare.com/workers/runtime-apis/cache/), so measure peak demand across locations.

Look for `bible_upstream_budget` in Workers Logs about once per active minute. Compare `peak`, `peakShared` and `peakSearches` with their corresponding limits. Check admissions and rejections per route (`byRoute`, `rejectedByRoute`), extra proofs requested (`challenged`) and rejections by cause (`denials`). The interval's `rejectionRate` is rejected decisions divided by admitted plus rejected decisions. It excludes cache hits and proof challenges. These aggregate events contain no identifiers or request content. Check the API.Bible plan before raising the ceiling and enforce longer-term quotas separately.

`sharedCacheHits` counts encrypted records returned by the breaker per route. Compare it with `byRoute` to estimate how often edge misses find a shared copy. Local edge and desktop hits bypass the breaker, so this comparison covers only the shared cache. A rejected ciphertext can count as a shared lookup hit followed by a separate miss decision.

### Replay storage

Each signing key has its own replay storage. Every fresh nonce claimed by the Worker resets that key's 24-hour inactivity timer, including authenticated challenge requests and view reports. Stateless enrollment challenges, repeated or expired nonces and public health checks do not reset it. An alarm prunes expired nonces and spent challenge IDs. Once both tables are empty, the alarm waits until the inactivity deadline and calls `deleteAll()` to release the object's storage. A returning key automatically recreates its tables.

### Account device registry

The `AccountDevices` Durable Object (SQLite migration `v3`) keeps one device registry per Clerk `userId`. Distinct P-256 installation keys (`key_id`) count toward the account's seat cap, read from the `seats` claim in the `X-EMS-Access` grant (defaulting to `DEFAULT_ACCOUNT_SEATS`, `3`; canonical integer strings are also accepted for dashboard overrides). Re-enrolling the same signing key reuses its existing `deviceId` instead of minting a new UUID. New enrollments above the seat cap return `403`. On a seat downgrade, the most recently active `seats` computers retain access and renewal while excess computers receive `403` on both renewal and content routes. Content routes (`/v1/versions`, `/v1/books`, `/v1/chapter`, `/v1/search`) verify registration and refresh `last_seen` and `country`; `/v1/view` stays exempt so queued FUMS reports can finish.

`POST /v1/devices` (`{}`) and `POST /v1/devices/remove` (`{ "deviceId": "<uuid>" }`) accept `X-EMS-Access`, an RFC 9421 signature, and an ALTCHA `000` proof, and reject `Authorization`/`X-EMS-Device` so an un-enrolled computer blocked by the seat cap can still manage devices. Responses omit `key_id` and return `{ seats, removalsUsed, removalsLimit, removalWindowDays, nextRemovalAt, devices: [{ deviceId, firstSeen, lastSeen, country, current }] }`. Removals are capped per rolling 30-day window (`DEVICE_REMOVALS_PER_30_DAYS`, default `2`), returning `429` with `Retry-After` when exhausted; removals while over the seat cap are exempted from the cap so downgraded accounts can always remove excess devices. Removed keys receive `403` on both content routes and `/v1/enroll` until the 30-day removal window expires.

After an upgrade, objects with a pending alarm and no recorded deadline start a full 24-hour window at the next pruning run. Older objects that already stopped scheduling alarms pick up the new cleanup policy on their next fresh request.

Credential verification is independent of replay storage. Issued credentials still expire after 24 hours. Rotating `DEVICE_TOKEN_SECRET` invalidates all issued tokens while retaining the separate cache and receipt keys. Removing a static registry entry revokes that static token. Credentials already issued during migration remain valid until expiration or rotation.

## Automatic Translations And Caching

Deploy with `API_BIBLE_KEY`; there is no translation provisioning step. The
Worker discovers the key's authorized catalog without an `ids` filter and
returns eligible text Bibles. It uses upstream copyright text for attribution
and extracts or matches the IP holder's HTTPS website from upstream copyright
and publisher `info` metadata, leaving `infoUrl` empty when unknown rather than
fabricating an `api.bible` link (`BIBLES` policy entries can override it, and
Starter plans still populate `apiBibleUrl`). Public-domain status
is never inferred from API access; attribution remains enabled by default.

The API specification describes `countries` as availability countries. The
Worker matches their two-letter `id` values against Cloudflare's request
country, then applies the existing KJV territorial exclusions. Audio Bibles,
invalid IDs, missing names, missing attribution, and unknown/missing country
metadata are excluded rather than assumed unrestricted. Country codes that
cannot be matched are not automatically converted or treated as worldwide.

The first authorized content request in a data center looks up the catalog.
The Worker keeps only the text translation fields needed for display,
attribution and access checks, including country grants, KJV classification
and the upstream revision. Every request still checks its own country and
operator policy. The catalog expires after 30 minutes. Expired permissions
are never used when a refresh fails. Concurrent requests for the same cache
key within one Worker isolate share a cache read and decryption. On a miss
they can also share the upstream reservation, fetch and cache write. Each
caller still receives its own receipt and challenge where applicable. A
caller-specific throttle lets another waiter try under its own allowance.
New requests stop joining a pending load after ten seconds. Individual
cache operations time out after two seconds and a stalled cache stream is
cancelled. If catalog permissions expire while the Worker is waiting for
content, it refreshes the catalog before returning that content. Revoked
access returns `403`. A changed edition returns `503` so the next request
can read the new revision.

### Shared encrypted cache

`SHARED_CACHE` in `wrangler.jsonc` enables a second lookup on local misses. The global breaker holds up to 8 MiB of ciphertext in volatile memory. It keeps a separate least-recently-used pool for each operation. A successful upstream fetch can populate both caches. A shared hit repopulates the local cache with the original remaining lifetime. Hits never extend the 30-minute catalog or six-hour content deadline.

When several locations miss the same shared key at once, the first admitted request fetches the data. Other locations can wait for that encrypted result without spending additional slots. Each waiting request still checks the record's authenticity, age and permissions. An oversized or unavailable copy requires an independent quota decision before fetching. The first caller's admission still counts if the fetch fails.

An unfinished fill expires after ten seconds. A replacement fill has a new identifier so a late completion cannot overwrite it. The breaker limits outstanding waits to 128 units. Catalog waits use four units each because catalogs are larger. Each other wait uses one. Excess waits and failed fills can return `503`. Waits and fill identifiers stay in memory and are never returned to desktop clients or included in usage logs.

| Operation | Ciphertext budget | Maximum records | Maximum record |
| --- | ---: | ---: | ---: |
| Catalog | 2 MiB | 2 | 2 MiB |
| Books | 1 MiB | 64 | 256 KiB |
| Chapters | 4 MiB | 512 | 256 KiB |
| Searches | 1 MiB | 128 | 256 KiB |

Larger records still use the edge cache within its existing limits. Shared records use the same authenticated slots as edge records. Catalog keys include the API key and removal revision. Content keys also include country, plan, policy, translation revision and the exact upstream path, including search pagination. Authorization, attribution and receipt issuance remain per request. Invalid or expired shared data requires a fresh quota decision before any upstream fetch.

The breaker stores no content in SQLite. Restart or eviction discards its in-memory copies and preserves rolling quota history. Set `SHARED_CACHE` to `false` to use only edge caching. For takedowns, follow [the removal procedure](REMOVALS.md). A zone cache purge alone cannot invalidate the breaker's memory.

### Edge cache format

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
allowlist. Each entry requires a unique `id`, `notice`, `shortText`, a public
HTTPS `infoUrl` without embedded credentials, and a nonempty `countries`
array of uppercase two-letter codes or `"*"`. Optional `excludedCountries`
must be an array of uppercase two-letter codes. Optional `publicDomain`
must be a boolean. These entries can narrow API availability and customize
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

4. **Enable automatic device enrollment with a dedicated signing secret:**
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

6. **Coordinate the desktop and Worker rollout.** Deploy the [account Worker](../auth-api/README.md) first. Existing desktops without the new account sidecar will lose access when the Bible Worker begins requiring a signed account grant. The sidecar rejects `00` everywhere and rejects `000` after enrollment. Legacy clients that only support `00` cannot use the updated Worker. The deployment applies the `RequestNonces` (v1) and `UpstreamBreaker` (v2) SQLite migrations from `wrangler.jsonc`. Existing proof records retain their replay protection and count as one unit each until they expire. Deploy from this directory with the configured entry point.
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
   alone cannot update installed apps. Sign in to ems.church with an eligible subscription and verify
   automatic connection in Web Bible preferences, then restart EMS and check that it restores access.
   The health endpoint alone does not verify enrollment, API-key validity, or
   translation availability. Test native keyring access on each supported OS.

### Takedown and termination

Follow the [removal runbook and dated drill log](REMOVALS.md) for the 24-hour takedown and 72-hour termination deadlines, global cache eviction, client and output checks, and case journal.

Set `REMOVED_BIBLES` to an array of exact upstream IDs to exclude from discovery and block on books, chapters and searches. The default is `[]`. The string `"*"` disables all POST operations. Health stays available to signal removal even after the upstream key is revoked. Invalid removal settings return 503. The opaque `purgeRevision` in health and versions tells desktops to clear cached content when `REMOVED_BIBLES`, `CACHE_REVISION`, `BIBLES` or the plan changes. The Worker can reuse the upstream catalog across plans and policies while applying the current restrictions on every request. Increment `CACHE_REVISION` to rotate the cache encryption key too.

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
