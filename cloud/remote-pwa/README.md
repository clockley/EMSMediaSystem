# EMS Remote PWA (`remote.ems.church`)

The phone pairs with an EMS computer over WebRTC and is laid out for a speaker on stage. The PWA needs no build step.

One page, top to bottom:

- **On screen**: what the audience sees now (words, a PowerPoint page, or a poster), with Stop. Nothing else on the page doubles as a preview.
- **Service order | Bible**: the two places something can come from. The Bible tab is hidden when the desktop has no Bible.
- **The list**: tap a service order item to open it in place and see its slides or verses; tap one of them to choose it. In the Bible tab, "Go to a passage" takes a typed reference (`jn 3 16`, `1 cor 13 4`, or `3 16` for the open book) or a tap on book then chapter; tap a verse to select it. Tapping another replaces the selection. Recently shown verses are available under Recent.
- **Show** confirms the choice. For a scheduled passage, **Previous verse** and **Next verse** move within the passage. The screen changes on Show, Back, Next, Stop, Up next, and "Return to ...", which appears while an unscheduled passage is up and goes back to the scheduled item at the slide it was left on.
- **Up next**: one tap shows the item after the one that was on screen last, skipping headings and items the phone cannot show (`nextShowable` in `protocol.mjs`, tested). Before anything has been shown it offers the first item. It gives way to Show while something is chosen in the list, and is absent after the last item.

Wide screens put On screen and the controls beside the list. The remote receives still JPEGs for images, video posters and PowerPoint pages, plus short text previews for songs, scripture and native slide decks.

- `public/protocol.mjs`: pure validation and message building (tested).
- `public/connection.mjs`: signaling and WebRTC negotiation, always the offerer (tested with fakes).
- `public/api.mjs`: pairing Worker client (tested).
- `public/bible.mjs`: the Bible tab: reference parsing and book matching (tested), the passage picker, verse choice, recents.
- `public/app.mjs`, `index.html`, `app.css`: UI. Host-supplied text is only ever set with `textContent`.
- `public/sw.js`, `manifest.webmanifest`, icons: installable app shell, network first.
- `public/_headers`: strict CSP (`connect-src` only `remote-api.ems.church` and `rms.metered.ca`), no referrer.

The pairing link is `https://remote.ems.church/#pair=<sid>.<token>`. The fragment is removed from the address bar on load, never sent to a server, and the token is single use. After approval the phone keeps its device secret in `localStorage` (cleared by "Forget this phone", a revoke, or the session ending) so a reload or a dropped connection reconnects without a new link.

## Develop and test

```sh
cd cloud/remote-pwa
node --test test/*.test.mjs
```

To click through the UI without a desktop or a pairing:

```sh
node scripts/serve.mjs --demo   # http://127.0.0.1:8788/ (add ?welcome for the pairing screens, ?latency=600 for a slow link)
```

Open `http://127.0.0.1:8788/?live=slides-1&slide=2` in a new tab to simulate reopening a paired remote during a presentation. It should open the slide grid with slide 2 highlighted. Choose **Schedule** and refresh the tab to check that it stays on the service order.

`--demo` serves `public/` but swaps `api.mjs` and `connection.mjs` for the stand-ins in `scripts/demo/`, which play the desktop inside the page with a sample service order and Bible (protocol v1 messages, placeholder verse text). It is for layout and flow only: no pairing, WebRTC or host rules are exercised, and the stand-ins are never deployed.

The Worker only accepts the `https://remote.ems.church` origin, so the real page cannot be exercised from `localhost`. To test against the real Worker, Metered and the real `remote-rpc` sidecar without running Electron:

```sh
make derived/bin/remote-rpc-linux-x64      # from the repo root
node cloud/remote-pwa/scripts/host-sim.mjs # prints a single-use pairing link
```

Open the link on a phone (or in Chrome with `--host-resolver-rules` if DNS has not propagated yet). `host-sim` auto-approves the phone, publishes a sample schedule (every item kind, two thumbnails, a three verse scripture), answers thumbnail and Bible requests from a tiny built-in Bible, and logs the requests.

## Deploy

```sh
cd cloud/remote-pwa
wrangler deploy
```

Static assets on a Worker with the custom domain `remote.ems.church` (see `wrangler.toml`).
