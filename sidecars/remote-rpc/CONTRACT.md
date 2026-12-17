# remote-rpc contract

`remote-rpc` is the Pion WebRTC host for the mobile remote. The Electron main
process supervises it and talks to it over newline-delimited JSON-RPC 2.0 on
stdio (bidirectional, one message per line, bounded message size). stderr is
diagnostics only and never carries tokens or SDP.

Main is the trust boundary. The sidecar never touches presentation state: it
asks main to act, and main asks the control renderer. The phone is authorized
only by the Worker's device status (approved and not locally revoked); peer IDs
are server-stamped in signaling.

The host can start signaling from a successful Worker approval response that
matches the pending device and peer IDs. It refreshes any status poll that
started before that approval. Local revocation always wins.

While phones are approved, the host keeps one signaling socket open and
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
| `remote.listDevices` | none | `{devices:[{deviceId,name,status,connected}]}` |
| `remote.approveDevice` / `rejectDevice` / `revokeDevice` | `{deviceId}` | `{ok}` |
| `remote.updateState` (notification) | `{scheduleRevision,stateRevision,items?,stateOnly?,selectedItemId,liveItemId,scripture,slides}` | none |

A presentation or selection update can send `stateOnly: true` and omit `items` for an already published schedule revision. Initial publication, schedule changes and resync send the complete item list.

The control window keeps a non-secret enable-cycle ID in local storage. The sidecar scopes its OS vault entry to that ID, the desktop profile and the API endpoint. A recent signed checkpoint (under ten minutes since host contact) permits server-validated session recovery. EOF preserves a resumable session. Explicit stop forgets it and requests server closure. Without a usable vault, a new pairing is required after restart.

`revokeDevice` acknowledges the local block immediately. Device lists report `revoking` while the Worker still lists the phone as pending or approved. The host retries revocation during session polling until the Worker confirms the phone no longer has access.

`items` are `{id, kind: song|scripture|audio|video|image|slides|section|other,
name, displayable, thumb?, text?}`. `thumb` is a 16 hex digit token for an image, video poster, or PowerPoint cover.
`text` carries up to 160 preview characters for a song, scripture passage, or slide deck.
`scripture` is `null` or the live passage: `{source: schedule|bible, itemId,
reference, version, text, index, count, canPrev, canNext}`.
`slides` is `null` or the live slide-capable item: `{source: schedule|bible, itemId,
kind: song|slides|scripture, title, label, text, index, count, canPrev, canNext}`.
Snapshots are capped at 300 items / 96 KiB; extra items are dropped and flagged
`truncated`.

## Sidecar -> main

Requests (main must answer, or the phone gets `unavailable`):

| Method | Params | Result |
| --- | --- | --- |
| `schedule.selectItem` | `{deviceId,itemId,scheduleRevision}` | `{stateRevision,selectedItemId,liveItemId}` |
| `presentation.displayItem` | same | same |
| `presentation.stopItem` | same | same |
| `schedule.thumbnail` | `{deviceId,itemId,index?,mode?,directSlides?}` | `{thumb,sourcePath?,version?,imagePath?,slideSource?}` or `{thumb,sourcePath?,version?,mime:"image/jpeg",data:<base64>}` |
| `bible.query` | `{deviceId,op:versions\|books\|chapter,version?,book?,chapter?}` | `{op,data}` |
| `bible.act` | `{deviceId,op:present\|step\|stop,version?,book?,chapter?,verses?,direction?,itemId?}` | same as `presentation.displayItem` |
| `slides.query` | `{deviceId,op:list,itemId?}` | `{op,data}` |
| `slides.act` | `{deviceId,op:step\|select,itemId?,direction?,index?,scheduleRevision?}` | same as `presentation.displayItem` |

On a thumbnail cache miss the sidecar asks main with `mode: "source"`.
Main resolves the scheduled file and returns its absolute path and version
(`mtimeNs:size` in decimal). Images and generated video posters also carry
the image path to decode. With `directSlides: true`, main can return
`slideSource: true` for a PowerPoint file. Go then requests a bounded JPEG
over a private stdio pipe to the bundled PowerPoint renderer. If rendering or
image decoding fails, `mode: "render"` requests a finished JPEG from main.
Older clients receive finished PowerPoint JPEGs directly from main.
Omitting the mode retains the original JPEG response. Source paths and file
versions stay in the private host RPC. The phone receives only the token,
item ID, MIME type, JPEG and request ID.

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

Stable action codes: `bad_request`, `stale_schedule`, `not_found`,
`not_displayable`, `not_live`, `rate_limited`, `busy`, `unavailable`,
`unauthorized`, `confirmation_pending`, `no_more`.

## Main <-> renderer (private IPC, control window only)

- `remote:publish-state` (renderer -> main): schedule snapshot with stable item
  IDs, kind, name, displayable, selected and live item.
- `remote:request` (main -> renderer): `{requestId, action: select|display|stop|bible.versions|bible.books|bible.chapter|bible.present|bible.step|bible.stop|slides.list|slides.step|slides.select, ...}`.
- `remote:response` (renderer -> main): `{requestId, ok, code?, snapshot, data?}`.
- `remote:status` (main -> renderer): service state, pairing link, devices.

Any playable item (song, scripture, audio, video, image, slides) can be shown or
stopped; sections and unknown items cannot. `display` goes through the
same path as an operator double-click, including the replace-live confirmation;
main times out unanswered requests and reports `confirmation_pending`. `stop`
uses the operator's own Stop button path and is only accepted for the item that
is currently live (`not_live` otherwise), so an out-of-date phone can never end
something else.

## Public PWA protocol v1 (data channel `ems-remote`)

Messages use JSON text with `v:1` and `type`, except for opt-in binary thumbnail
replies. Phones send only text. Inbound requests are capped at 2 KiB and unknown
fields are rejected.

Phone -> desktop: `hello`, `ping`, `schedule.select`, `presentation.display`,
`presentation.stop` (each action carries `requestId`, `itemId`,
`scheduleRevision`), `thumbnail.get {requestId,itemId,index?,binary?}`, `bible {requestId,
op, ...}` with `op` one of `versions`, `books {version}`, `chapter {version,
book, chapter}`, `present {version, book, chapter, verses[<=24]}`, `step
{direction:-1|1, itemId?}`, `stop`, and `slides {requestId, op, ...}` with `op`
one of `list {itemId?}`, `step {direction:-1|1, itemId?}`, `select {index,
itemId?, scheduleRevision?}`. The `hello` reply lists capabilities
(`schedule.select`, `presentation.display`, `presentation.stop`, `thumbnails`,
`slideThumbnails`, `binaryThumbnails`, `bible`, `slides`). The phone only offers what the desktop advertises.

Desktop -> phone: `hello` (capabilities), `pong`, `schedule.snapshot`
(`revision`, `items`, `truncated?`), `presentation.state` (`revision`,
`scheduleRevision`, `selectedItemId`, `liveItemId`, `scripture?`, `slides?`), `ack
{requestId, ok}`, `thumbnail {requestId,itemId,thumb,mime,data}` (base64 JPEG,
at most 24 KiB), `bible.result {requestId,op,data}` (at most 96 KiB),
`slides.result {requestId,op,data}` (at most 96 KiB), `error
{requestId, code, message}`.

A full `schedule.snapshot` may include a 32-character hexadecimal `snapshotToken`.
An approved phone holding that snapshot in memory may include its token in the
next `hello`. A match replaces the full snapshot with `schedule.current
{snapshotToken}`. Both paths send fresh presentation state. A missing or stale
token gets the full schedule. When an older host rejects the extended hello,
the phone retries once with a plain hello.

The optional thumbnail index selects a zero-based PowerPoint page (0–199) and defaults to the first page. Clients request additional pages when the desktop advertises `slideThumbnails`.

When the desktop advertises `binaryThumbnails`, the phone can set `binary: true`
on each `thumbnail.get`. A successful reply is one WebRTC binary message containing
a UTF-8 JSON header (up to 256 bytes), one LF byte and the original JPEG (up to
24 KiB). The header is a v1 `thumbnail` with `requestId`, `itemId`, `thumb` and
`mime: "image/jpeg"`. It omits `data`. Only the first LF separates the header
from the image. The request ID identifies the requested page. Errors always
use JSON text. Phones omit `binary` on older desktops, and requests without
`binary: true` receive the existing base64 JSON reply.

The sidecar caches up to 120 thumbnails per session by opaque token and page.
It checks the source file version on reuse and verifies current peer access and
the scheduled item’s token before delivery. Local paths stay on the desktop. Thumbnail requests have their own rate limit (an excess answers
`rate_limited` without counting as a violation; a phone that keeps ignoring it
is disconnected). At most three Bible lookups run at once per phone.

Actions are rejected if `scheduleRevision` is stale, are rate limited per
device, and only one action per device is in flight.
