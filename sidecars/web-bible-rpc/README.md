# Web Bible RPC

C# JSON-RPC sidecar targeting .NET 8 for remote Bible providers. Requests and responses are
newline-delimited JSON on stdin/stdout. Diagnostics must never include tokens.
The executable includes its .NET runtime. Electron uses the existing binary
names and JSON-RPC methods. Saved credentials retain their native service,
account, and UTF-8 JSON payload.

The `apibible` provider uses the EMS Worker for enrollment, translation and
book metadata, chapters, search, and usage reports. Version and book metadata
stay in memory for five minutes with a limit of 32 book lists. The process
keeps up to 64 chapters, 256 view receipts and 64 pending reports. View
deduplication keeps up to 1,024 keys with fixed-size hashes of display
kinds and references. Evicting a receipt removes its keys. Reusing
a cached chapter preserves its original expiry. A retry batch gets two
seconds for up to four reports and stops on the first failed delivery.

A successful configuration exposes the Worker’s `purgeRevision` in provider
status. Electron checks health while the cache is active and coordinates
[removal across displays and devices](../../cloud/bible-api/REMOVALS.md).
`webBible.purgeCache` clears version, book and chapter data, view receipts,
deduplication state and pending reports. Renewing the same device ID preserves
pending reports. A `401` on the active connection discards its in-memory
credential, proofs and cached data, including queued reports. A replacement
device cannot submit the old device's receipts.

The sidecar accepts JSON-RPC lines up to 64 KiB. It limits Worker responses
to 8 MiB for translations, 2 MiB for books, chapters and search, and 4 KiB
for enrollment, views and errors. The same limits apply to chunked responses.
Only recognized Worker error messages can reach Electron.

## Reference validation

Every chapter read checks the selected edition's book catalog first. A book's
`numbers` lists its available chapters, including gaps. Older catalogs that
omit this list use `chapters` as the upper bound. A missing book or chapter
returns zero from `bible.getChapterInfo` and an `error` result from reference
and text lookups without calling `/v1/chapter`.

`bible.resolveReference` checks chapter-only references from metadata. For
explicit selections it loads the valid chapter once if needed and checks every
requested verse against the actual rows, including merged verses. An omitted
verse invalidates the entire selection. The error includes `firstAvailableVerse`
so EMS can stay in the same chapter when switching translations. Typed lookups
still report the error. Resolution creates no display view. `bible.getText` and
`bible.getPassage` reuse the cached chapter. For a browser jump, EMS builds the
preview from the same rows and view receipt it just obtained for the verse list.
`bible.suggestReferences` checks verse coverage only when the chapter is
already cached, so typing cannot trigger chapter downloads.

The 100-verse limit applies to explicit selections. Whole chapters remain
available for browsing.

## Native credentials

Set `EMS_BIBLE_PROFILE_DIR` to the **absolute path of an existing profile
directory** before starting the sidecar. Credential operations fail closed if it
is unset, empty, relative, inaccessible, or not a directory. HTTPS requests require this profile and working native key storage.
`webBible.ready` and offline operations can run without a keyring.

The sidecar captures the profile scope at startup. A versioned service name
contains the SHA-256 digest of the canonical directory's native path bytes;
symlink aliases resolve to the same scope. The account is the provider ID plus
the normalized device UUID. Profiles, providers, and devices do not share
entries. Moving a profile changes its scope; remove old credentials before
moving it. This is namespacing, not an access boundary against other programs
running as the same OS user. No credential files are written to the profile.

| Method | Positional params | Result |
| --- | --- | --- |
| `webBible.credentials.get` | `[providerId, deviceId]` | `{ "origin": "...", "token": "..." }`, or `null` if no entry exists |
| `webBible.credentials.set` | `[providerId, deviceId, {origin, token}]` | `{ "saved": true }` |
| `webBible.credentials.delete` | `[providerId, deviceId]` | `{ "deleted": true }`, including when already absent |

`providerId` must identify a registered provider (currently `apibible`).
`deviceId` must be a UUID string; it is normalized to lowercase. The payload
must contain exactly the two string fields `origin` and `token`. The origin
must be nonempty, at most 2048 bytes, and pass the existing EMS HTTPS-origin
policy. `--allow-loopback-http` also permits `http://127.0.0.1[:port]` for local
development. Tokens must be 32-128 ASCII letters, digits, `_`, or `-`, without
whitespace. Extra positional parameters and payload fields are rejected.

Set replaces the complete stored payload. Get revalidates stored data before
returning it. Delete works even if a stored payload is corrupt. These operations
do not connect/configure a provider, perform network requests, or modify its
in-memory configuration/cache. Deleting a saved credential does not disconnect
an already-configured provider; use `webBible.configureProvider` separately.

Example get request (the result contains a secret, so do not log it):

```json
{"jsonrpc":"2.0","id":1,"method":"webBible.credentials.get","params":["apibible","123e4567-e89b-12d3-a456-426614174000"]}
```

## Backends and security

- Linux uses `libsecret-1.so.0` and an encrypted Secret Service session over
  D-Bus. Install `libsecret-1-0` on Debian or Ubuntu and use a desktop keyring
  such as GNOME Keyring.
- macOS: native Keychain.
- Windows: native Credential Manager.
- Unsupported platforms fail closed. There is no plaintext, file, in-memory,
  or mock fallback in production. Headless/locked keyrings can fail or prompt
  according to the OS backend's policy.

Invalid arguments use JSON-RPC error `-32602`. Missing/invalid profile scope,
unavailable/denied native storage, and corrupt stored entries use `-32000` with
fixed messages. Only a native `NoEntry` is treated as missing. Backend error
details, paths, stored values, and tokens are never interpolated into these
errors or logged.

The sidecar clears the input and output buffers, serialized credentials,
enrollment response bytes, and owned token bytes after use. It retains the
active token until disconnect, replacement, or shutdown. Clearing memory is
best effort. Managed HTTP header strings, runtime copies, OS buffers, native
libraries, and caller-owned data can outlive those buffers. Get intentionally
transmits the token to the trusted parent over stdout.

The desktop launcher supplies `EMS_BIBLE_PROFILE_DIR` from Electron's `userData`
directory. The main-process Bible service uses these RPCs to save and restore
credentials, migrating existing Electron `safeStorage` records when readable.
New connections do not depend on Electron's encryption backend.

## EMS account access

The [F# account sidecar](../auth-rpc/README.md) obtains a short-lived Web
Bible grant for eligible subscribers. Before connecting or reading even
cached content, the main process checks the grant and sends it through the
private `webBible.setAccess` method with `["apibible", grant]`. The C# sidecar
keeps it in memory and signs the `X-EMS-Access` header for enrollment, renewal
and content requests. Only the official Bible origin receives production
grants. Signed view reports require no grant. HTTP 402 maps to `-32003` and
does not trigger device re-enrollment. Signing out or losing subscription
access discards the process and clears Web Bible displays.

## Signed requests

The first HTTPS request loads or creates a P-256 signing key under the
profile's native service in the separate account `request-signing-p256-v1`.
The key stays out of Electron, project files and the credential RPCs.
Disconnect removes the token and preserves the installation identity.
A missing key triggers creation of a fresh identity. Corrupt or inaccessible
keys fail closed. The optional `--signing-public-key` command prints only
the public ID for manual provisioning.

Every POST signs its method, absolute URI, exact body digest, timestamp,
request ID and public key ID. Renewal and authenticated operations also sign
both credential headers. The [Worker contract](../../cloud/bible-api/README.md#signing-requests)
describes verification and replay protection. Synchronize the system clock
to within two minutes. The sidecar uses an isolated test key for explicitly
enabled HTTP loopback servers. Only these test requests can use the
`EMS_BIBLE_LOOPBACK_TEST_KEY` fixture.

## Proof of work

Enrollment, renewal and content requests support the Worker's
[probabilistic ALTCHA v2 challenges](../../cloud/bible-api/README.md#altcha-v2-proof-of-work).
The .NET sidecar signs the proof header with the rest of the request.
A `428` permits up to two retries with fresh request IDs. Under upstream
pressure the Worker can request a second proof on a cache miss. It binds
that challenge to the original body digest, so retries use the same body.
HTTP attempts share a 12-second network budget that pauses during local proof solving.
The desktop allows up to 120 seconds for a Web Bible RPC, which may
include multiple Worker operations. Health checks and view reporting
require no CPU work for ALTCHA.

A successful content response can start the next likely proof as soon as
its headers arrive. The solve overlaps downloading and parsing the body.
If the body fails validation or the download is cancelled, the sidecar
discards that prediction. Enrollment waits for the validated device ID.

One dedicated background thread runs a solve at a time. When a request
needs an unfinished proof, the sidecar cancels unrelated unfinished
predictions so the interactive request gets priority. Completed proofs for
other operations remain available until consumed, evicted or expired.

The sidecar requires exactly 32 PBKDF2 iterations per trial and passes
the full signed hex prefix to ALTCHA. Only initial enrollment accepts
`00` with a six-second solve budget. Normal proofs after enrollment
accept `000` with a six-second solve budget. Enrollment under pressure
and extra proofs under upstream pressure use `0000` with a 30-second
budget. The enrollment response prepares a proof for versions. A matching request waits for any remaining work. The solve
timer starts when the job reaches the solver.
Challenge expiry and cancellation still apply while a job is waiting.
The sidecar queues at most three single-use jobs, one per operation,
for up to two minutes. A one-shot timer removes each expired job even
when no further requests arrive. The sidecar validates the
algorithm, bounds, key ID, device and operation before starting work.
It discards outstanding jobs on disconnect or shutdown. There is no
polling, idle replenishment or persistent proof cache.

## Automatic enrollment

`webBible.enrollProvider` takes `[providerId, {origin, token?, deviceId?}]` and
returns `{origin, token, deviceId, tokenType, expiresAt}`. Omit both optional
fields for initial registration; include both for authenticated renewal.
Enrollment validates the origin, disables redirects, caps response bodies at
4 KiB, and never persists credentials by itself. HTTP 401 maps to RPC `-32001`.
A `403` for a removed computer maps to `-32004`. A full plan maps to `-32005`.
Both denials clear cached content and disconnect the provider. The desktop
keeps the saved credential for a full plan so it can reconnect when a seat
opens. Removal deletes the credential and disables automatic reconnection.
Other network failures use sanitized errors without returning upstream bodies.

`webBible.listDevices` takes `[providerId, origin]` and `webBible.removeDevice`
takes `[providerId, origin, deviceId]`. Both sign requests with `X-EMS-Access`
and omit device credentials so an un-enrolled computer blocked by the seat cap
can manage account devices. When `removeDevice` returns `removedCurrent: true`,
the sidecar clears its in-memory connection, proofs, and cache.

After account authorization, the desktop registers automatically when Web Bibles are first loaded, stores
the secret in the native keyring, and keeps only non-secret metadata in settings.
Its stable local installation UUID scopes storage; the server-issued device UUID
identifies requests. Active use renews credentials in their final five minutes.
After a country change the desktop re-enrolls a rejected managed credential
once and retries the read. A rejected view returns `accepted: false` even
when reconnection succeeds. For catalog reads, `bible.getVersions` with a
provider ID propagates that provider's authentication error. The aggregate
call without an ID omits unavailable providers. Invalid request signatures
leave credentials in place.
Disconnect deletes the saved credential and disables automatic connection until
the operator clicks Connect again. No per-user `EMS_DEVICES` setup is required.

## Build and test

Use the .NET 8 SDK and Node.js. From the repository root, run the following
commands to publish the host executable, run the unit and process tests, and
exercise the desktop client against the local Worker test harness.

```sh
yarn test:dotnet
npm --prefix cloud/bible-api ci
npm --prefix cloud/bible-api test
```

To publish both self-contained distribution binaries from the repository root,
run the following command.

```sh
make -j2 derived/bin/web-bible-rpc-linux-x64 derived/bin/web-bible-rpc-win32-x64.exe
```

For development in this directory, `dotnet run` starts the stdio server and
`dotnet test tests/WebBibleRpc.Tests.csproj` runs the .NET unit tests. The test
suite uses an injected keyring or omits the profile. No tests require access to
your desktop credentials. Check native storage and OS prompts on each desktop
platform before release.
