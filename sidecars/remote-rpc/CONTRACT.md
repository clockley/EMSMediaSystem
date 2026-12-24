# remote-rpc contract

`remote-rpc` is the Pion WebRTC host for the mobile remote. The Electron main
process supervises it and talks to it over newline-delimited JSON-RPC 2.0 on
stdio (bidirectional, one message per line, bounded message size). stderr is
diagnostics only and never carries tokens or SDP.

Main is the trust boundary. The sidecar never touches presentation state: it
asks main to act, and main asks the control renderer. The phone is authorized
only by the Worker's device status (approved and not locally revoked); peer IDs
are server-stamped in signaling.

The desktop keeps an authenticated roster request open with the last known
revision on Workers that advertise long polling. A pending device warms the
host signaling socket. Peer negotiation requires confirmed approval and a
matching peer ID. If an offer races the local approval request, the host buffers
one offer and up to 128 ICE candidates (128 KiB total) for that approval on the
current socket. It rechecks authorization before delivery. Local revocation
always wins. Other phones can negotiate while the decision is pending.

While phones are pending or approved, the host keeps one signaling socket open and
requests its next token five seconds before expiry. An established WebRTC
connection survives socket replacement. The host checks the socket after
five quiet seconds and allows three seconds for a pong. Only messages from
the signaling service reset this idle timer. Phone commands and their
replies travel over WebRTC, which the phone checks independently.

## Main -> sidecar

| Method | Params | Result |
| --- | --- | --- |
| `remote.ping` | none | `{ok}` |
| `remote.start` | `{apiUrl?, resumeSlot?}` | `{sessionId, pairUrl, pairingExpiresAt, expiresAt, resumed, remembered, devices}` |
| `remote.stop` | `{apiUrl?, resumeSlot?}` | `{ok}` |
| `remote.createPairing` | `{pairingExpiresAt?}` | current link if the supplied expiry has already been replaced, otherwise newly rotated pairing info |
| `remote.listDevices` | none | `{devices:[{deviceId,name,status,connected,ready}]}` |
| `remote.approveDevice` / `rejectDevice` / `revokeDevice` | `{deviceId}` | `{ok}` |
| `remote.updateState` (notification) | `{scheduleRevision,stateRevision,items?,stateOnly?,purgeBible?,selectedItemId,liveItemId,scripture,slides}` | none |

A presentation or selection update can send `stateOnly: true` and omit `items` for an already published schedule revision. Initial publication, schedule changes and resync send the complete item list.

The control window keeps a non-secret enable-cycle ID in local storage. The sidecar scopes its OS vault entry to that ID, the desktop profile and the API endpoint. A recent signed checkpoint (under ten minutes since host contact) permits server-validated session recovery. EOF preserves a resumable session. Explicit stop forgets it and requests server closure. Without a usable vault, a new pairing is required after restart.

`revokeDevice` acknowledges the local block immediately. Device lists report `revoking` while the Worker still lists the phone as pending or approved. The host retries revocation during session polling until the Worker confirms the phone no longer has access.

`items` are `{id, kind: song|scripture|audio|video|image|slides|section|other,
name, displayable, thumb?, text?}`. `thumb` is a 16 hex digit token for an image, video poster, or PowerPoint cover.
`text` carries up to 160 preview characters for a song or slide deck. Scripture
items use the reference and translation in `name`. The phone requests their
full text and credit when opened. Snapshots are capped at 300 items / 96 KiB.
Extra schedule items are dropped and flagged `truncated`.

`scripture` is `null` or the live passage `{source: schedule|bible, itemId,
reference, version, text, credit?, textUnavailable?, index, count, canPrev, canNext}`.
`slides` is `null` or the live slide-capable item `{source: schedule|bible, itemId,
kind: song|slides|scripture, title, label, text, credit?, textUnavailable?,
index, count, canPrev, canNext}`. Both live Scripture copies preserve the
audience slide body and publisher notice together. Each has 44 KiB for that
content after JSON encoding. If it is too large or unsafe, the phone receives
`textUnavailable: true`, empty text and no credit. Navigation still works.

## Sidecar -> main

Requests (main must answer, or the phone gets `unavailable`):

| Method | Params | Result |
| --- | --- | --- |
| `schedule.selectItem` | `{deviceId,itemId,scheduleRevision}` | `{stateRevision,selectedItemId,liveItemId}` |
| `presentation.displayItem` | same | same |
| `presentation.stopItem` | same | same |
| `schedule.thumbnail` | `{deviceId,itemId,index?}` | `{thumb,sourcePath,version,imagePath?,slideSource?}` |
| `bible.query` | `{deviceId,op:versions\|books\|chapter,version?,book?,chapter?}` | `{op,data}` |
| `bible.act` | `{deviceId,op:present\|step\|stop,version?,book?,chapter?,verses?,direction?,itemId?}` | same as `presentation.displayItem` |
| `slides.query` | `{deviceId,op:list,itemId?}` | `{op,data}` |
| `slides.act` | `{deviceId,op:step\|select,itemId?,direction?,index?,scheduleRevision?}` | same as `presentation.displayItem` |

On a thumbnail cache miss, main authorizes the request and resolves the
scheduled file to its absolute path and version (`mtimeNs:size` in decimal).
It returns `imagePath` for an image or generated video poster, or
`slideSource: true` for a PowerPoint file. Paths and versions stay on the
desktop. The main process never passes thumbnail bytes over JSON-RPC.

Go calls `image.encode` or `slide.render` over a private stdio pipe to the
bundled Rust renderer. The renderer produces WebP within 384 × 216 pixels
and 24 KiB. For slides it tries lossless WebP first to preserve text edges.
If the slide exceeds the limit, it tries lossy WebP at the same resolution
before reducing the dimensions. Images and posters start with lossy WebP.
If page zero cannot be rendered, the renderer can use an embedded Office
cover. Go validates and caches the encoded bytes.

Thumbnails and Bible lookups are idempotent and may run concurrently (bounded);
`bible.act` goes through the same one-at-a-time action path as the others.
`stop` for a Bible-tab passage is only accepted while that passage is live, and
`step` only for the passage the phone was shown (`itemId`, or none for a Bible
tab passage); at either end it answers `no_more`.

Errors use JSON-RPC `error.data.code` from the stable set below.

Notifications: `remote.statusChanged {state,message?}`,
`remote.pairingChanged {pairUrl,pairingExpiresAt}` (empty URL on expiry or use, refreshed URL on successful rotation),
`remote.pairingRequested {deviceId,name,expiresAt}`,
`remote.devicesChanged`, `remote.deviceConnected`, `remote.deviceDisconnected`.

`remote.deviceConnected` signals an open transport. The host sends
`remote.devicesChanged` with `ready: true` after sending the initial schedule
and presentation state in response to the phone's first successful `hello`.

Stable action codes: `bad_request`, `stale_schedule`, `not_found`,
`not_displayable`, `not_live`, `rate_limited`, `busy`, `unavailable`,
`unauthorized`, `confirmation_pending`, `no_more`.

## Main <-> renderer (private IPC, control window only)

- `remote:publish-state` (renderer -> main): schedule snapshot with stable item
  IDs, kind, name, displayable, selected and live item.
- `remote:request` (main -> renderer): `{requestId, action: select|display|stop|bible.versions|bible.books|bible.chapter|bible.present|bible.step|bible.stop|slides.list|slides.step|slides.select, ...}`.
- `remote:response` (renderer -> main): `{requestId, ok, code?, snapshot, data?}`.
- `remote:status` (main -> renderer): service state, pairing link, devices.

Successful commands can return a `snapshot` with `stateOnly: true`, selection,
live item, scripture and slides when the schedule is unchanged. Main reuses
its validated items and private thumbnail sources. Slide and verse steps
can also return just `slideState` when the selected and live items are unchanged.
Schedule edits trigger a full snapshot. Main rejects compact replies when the
schedule revision has changed since dispatch, and requires a valid command
state before acknowledging success. An unchanged state is a valid result.

Any playable item (song, scripture, audio, video, image, slides) can be shown or
stopped; sections and unknown items cannot. `display` goes through the
same path as an operator double-click, including the replace-live confirmation;
main times out unanswered requests and reports `confirmation_pending`. `stop`
uses the operator's own Stop button path and is only accepted for the item that
is currently live (`not_live` otherwise), so an out-of-date phone can never end
something else.

## Public PWA protocol v1 (data channel `ems-remote`)

Messages use JSON text with `v:1` and `type`, except for successful thumbnail
replies. Phones send only text. Inbound requests are capped at 2 KiB and unknown
fields are rejected.

Phone -> desktop: `hello`, `ping`, `schedule.select`, `presentation.display`,
`presentation.stop` (each action carries `requestId`, `itemId`,
`scheduleRevision`), `thumbnail.get {requestId,itemId,index?}`, `bible {requestId,
op, ...}` with `op` one of `versions`, `books {version}`, `chapter {version,
book, chapter}`, `present {version, book, chapter, verses[<=24]}`, `step
{direction:-1|1, itemId?}`, `stop`, and `slides {requestId, op, ...}` with `op`
one of `list {itemId?}`, `step {direction:-1|1, itemId?}`, `select {index,
itemId?, scheduleRevision?}`. The `hello` reply lists capabilities
(`schedule.select`, `presentation.display`, `presentation.stop`, `thumbnails`,
`slideThumbnails`, `bible`, `slides`). The phone only offers what the desktop advertises.

Desktop -> phone: `hello` (capabilities), `pong`, `schedule.snapshot`
(`revision`, `items`, `truncated?`), `presentation.state` (`revision`,
`scheduleRevision`, `selectedItemId`, `liveItemId`, `scripture?`, `slides?`), `ack
{requestId, ok}`, binary `thumbnail` (described below),
`bible.result {requestId,op,data}` (at most 96 KiB),
`slides.result {requestId,op,data}` (at most 96 KiB), `error
{requestId, code, message}`.

A chapter or Scripture slide list contains the complete ordered rows and
`credit`. The desktop rejects invalid content, missing required credit, more
than 200 rows or more than 256 KiB of serialized UTF-8 data with
`scripture_unavailable`. A reply that exceeds 96 KiB including the envelope
travels as `scripture.part {requestId, op, index, count, data}` messages.
`op` is `chapter` or `list`. Each `data` holds a base64-encoded slice of the
original JSON data bytes, 48 KiB before encoding except for the final part.
The reliable ordered channel delivers zero-based indices under one pending
request ID. The phone decodes UTF-8 and validates the entire reply only after
the last part. A missing or invalid part, timeout, disconnect or purge cannot
publish a partial result. A new lookup in the same view releases the previous
reply buffer. Closing a scheduled passage releases its Scripture slide list.
Update the remote web app and desktop together.

For a [Web Bible removal](../../cloud/bible-api/REMOVALS.md), main sends a
full `remote.updateState` with `purgeBible: true`, Scripture text removed and
the live Scripture state cleared. The host rejects a state-only purge. Even
with unchanged revisions it broadcasts `{"v":1,"type":"bible.purge"}`, the
replacement snapshot and the current presentation state in order. A lookup
admitted before the purge either finishes sending before this sequence or
is discarded. Main pauses remote renderer requests until the control window
acknowledges the purge. The phone forgets pending Bible and slide replies,
Scripture displays, chapter data
and its cached snapshot. This notification carries no passage or credentials.
There is no per-phone acknowledgement. Verify each paired device separately.

A full `schedule.snapshot` may include a 32-character hexadecimal `snapshotToken`.
An approved phone holding that snapshot in memory may include its token in the
next `hello`. A match replaces the full snapshot with `schedule.current
{snapshotToken}`. Both paths send fresh presentation state. A missing or stale
token gets the full schedule. When an older host rejects the extended hello,
the phone retries once with a plain hello.

The optional thumbnail index selects a zero-based PowerPoint page (0–199) and defaults to the first page. Clients request additional pages when the desktop advertises `slideThumbnails`.

Each successful `thumbnail.get` reply is one WebRTC binary message containing
a UTF-8 JSON header (up to 256 bytes), one LF byte and the WebP image (up to
24 KiB). The header contains `v: 1`, `type: "thumbnail"`, `requestId`, `itemId`,
`thumb` and `mime: "image/webp"`. Only the first LF separates the header from
the image. The request ID identifies the requested page. Errors use JSON text.

The phone can request four thumbnails at once. The host can render four
cache misses concurrently across all phones. One Rust process shares the
deck cache, and replies can arrive out of order. Bible and slide list
queries have a separate limit of three per phone.

The sidecar caches up to 120 thumbnails per session by opaque token and page.
It checks the source file version on reuse and verifies current peer access and
the scheduled item’s token before delivery. Local paths stay on the desktop. Thumbnail requests have their own rate limit (an excess answers
`rate_limited` without counting as a violation; a phone that keeps ignoring it
is disconnected).

Actions are rejected if `scheduleRevision` is stale, are rate limited per
device, and only one action per device is in flight.
