# EMS Remote PWA (`remote.ems.church`)

The phone pairs with an EMS computer over WebRTC and is laid out for a speaker on stage. The PWA needs no build step.

One page, top to bottom:

- **On screen**: what the audience sees now (words, a PowerPoint page, or a poster), with Stop. Nothing else on the page doubles as a preview.
- **Service order | Bible**: the two places something can come from. The Bible tab is hidden when the desktop has no Bible.
- **The list**: tap a service order item to open it in place and see its slides or verses; tap one of them to choose it. In the Bible tab, "Go to a passage" takes a typed reference (`jn 3 16`, `1 cor 13 4`, or `3 16` for the open book) or a tap on book then chapter; tap a verse to select it. Tapping another replaces the selection. Recently shown verses are available under Recent.
- **Show** confirms the choice. For a scheduled passage, **Previous verse** and **Next verse** move within the passage. The screen changes on Show, Back, Next, Stop, Up next, and "Return to ...", which appears while an unscheduled passage is up and goes back to the scheduled item at the slide it was left on.
- **Up next**: one tap shows the item after the one that was on screen last, skipping headings and items the phone cannot show (`nextShowable` in `protocol.mjs`, tested). Before anything has been shown it offers the first item. It gives way to Show while something is chosen in the list, and is absent after the last item.

Wide screens put On screen and the controls beside the list. The remote receives WebP thumbnails for images, video posters and PowerPoint pages, plus short text previews for songs and native slide decks. Scheduled Scripture appears by reference. Open it to read the complete slides and credit. Chapters and Scripture slide lists appear only after the entire reply arrives. If a live passage exceeds the display message budget, the reference and controls stay available and the phone explains why the text is missing.

The phone requests up to four thumbnails at once, giving the live slide priority. The desktop sends each thumbnail as one binary WebRTC message with a short JSON header and up to 24 KiB of WebP data. The phone releases each image's object URL when it evicts the thumbnail from memory. See the [public v1 contract](../../sidecars/remote-rpc/CONTRACT.md#public-pwa-protocol-v1-data-channel-ems-remote).

If EMS temporarily cannot supply a PowerPoint thumbnail, the phone retries that page after 0.5, 1.5 and 3.5 seconds while it remains visible or on screen. Other pages continue loading. A busy or rate-limited desktop pauses all thumbnail requests for two seconds.

- `public/protocol.mjs`: pure validation and message building (tested).
- `public/connection.mjs`: signaling and WebRTC negotiation, always the offerer (tested with fakes).
- `public/api.mjs`: pairing Worker client (tested).
- `public/bible.mjs`: the Bible tab: reference parsing and book matching (tested), the passage picker, verse choice, recents.
- `public/app.mjs`, `index.html`, `app.css`: UI. Host-supplied text is only ever set with `textContent`.
- `public/sw.js` serves the installed app files from a versioned cache so reopening can start the connection immediately. The remote still requests fresh credentials and presentation state.
- `public/_headers`: strict CSP (`connect-src` only `remote-api.ems.church` and `rms.metered.ca`), no referrer.

The pairing link is `https://remote.ems.church/#pair=<sid>.<token>`. The fragment is removed from the address bar on load, never sent to a server, and the token is single use. After approval the phone keeps its device secret in `localStorage` (cleared by "Forget this phone", a revoke, or the session ending) so a reload or a dropped connection reconnects without a new link.

The phone waits for approval with an authenticated long poll. The approved response includes fresh signaling credentials. A previously connected phone still requests credentials directly. Older Workers can return status alone and the phone will request credentials separately.

After fresh authorization and a validated signaling welcome, the phone can send the WebRTC offer to the desktop ID from the Worker while it waits for the room roster. It holds ICE candidates until Metered acknowledges that offer or the desktop answers. If Metered reports `peer_not_found` for that offer, the phone waits for the desktop to join and retries the offer once on the same socket.

The phone allows eight seconds for the signaling welcome, 15 seconds for the host to appear, six seconds for an answer, ten seconds for ICE (24 seconds on a relay-only attempt), then five seconds for the data channel. A timeout before the host answers keeps the current route policy.

The phone starts with a two-second idle check and a one-second check after an unanswered request. After two quick replies, `public/link-timing.mjs` shortens those intervals to one second and half a second. A slow reply lengthens the intervals immediately. Repeated requests cannot postpone a check beyond one idle interval from the first unanswered request. A valid reply or state update restarts the idle timer. Foreground checks allow 1.5 seconds for two probes.

When the user switches apps, the phone keeps the channel open and cancels the timeout for a temporary WebRTC disconnect. A failed or closed channel still triggers recovery immediately. While hidden, the phone sends a ping after 20 quiet seconds if the browser allows it to run. On return, it checks the existing channel immediately. After less than 20 seconds away, the phone allows 1.5 seconds for a reply. After longer absences it allows 0.8–1.5 seconds based on recent response times. A reply restores control immediately.

During a network change the remote checks whether the computer still answers over the existing channel. While **Checking…** is shown, presentation commands are paused and queued actions are discarded. If the first check goes unanswered, a second check can run alongside a fresh credential request. A replacement connection starts only after the original channel fails. Thumbnails stay in memory across reconnects only when the desktop confirms the cached schedule.

## Develop and test

```sh
cd cloud/remote-pwa
node --test test/*.test.mjs
```

To check slide loading and recovery in a browser, run the Electron test from the repository root. It uses the demo desktop and simulates failed and delayed replies.

```sh
node node_modules/electron/cli.js --headless --no-sandbox tests/browser/remote-thumbnails.electron.cjs
```

To click through the UI without a desktop or a pairing:

```sh
node scripts/serve.mjs --demo   # http://127.0.0.1:8788/ (add ?welcome for the pairing screens, ?latency=600 for a slow link)
```

Open `http://127.0.0.1:8788/?live=slides-1&slide=2` in a new tab to simulate reopening a paired remote during a presentation. It should open the slide grid with slide 2 highlighted. Choose **Schedule** and refresh the tab to check that it stays on the service order.

`--demo` serves `public/` but swaps `api.mjs` and `connection.mjs` for the stand-ins in `scripts/demo/`, which play the desktop inside the page with a sample service order and Bible (protocol v1 messages, placeholder verse text). It is for layout and flow only: no pairing, WebRTC or host rules are exercised, and the stand-ins are never deployed.

The Worker only accepts the `https://remote.ems.church` origin, so the real page cannot be exercised from `localhost`. To test against the real Worker, Metered and the real `remote-rpc` sidecar without running Electron:

```sh
make derived/bin/remote-rpc-linux-x64 derived/bin/pptx-thumbnail-rpc-linux-x64  # from the repo root
node cloud/remote-pwa/scripts/host-sim.mjs # prints a single-use pairing link
```

Open the link on a phone (or in Chrome with `--host-resolver-rules` if DNS has not propagated yet). `host-sim` auto-approves the phone, publishes a sample schedule (every item kind, two thumbnails, a three verse scripture), answers thumbnail and Bible requests from a tiny built-in Bible, and logs the requests.

## Deploy

When changing files under `public/`, bump the shell version in `public/sw.js`. The new worker installs the updated files together and uses them on the next page load.

```sh
cd cloud/remote-pwa
wrangler deploy
```

Static assets on a Worker with the custom domain `remote.ems.church` (see `wrangler.toml`).
