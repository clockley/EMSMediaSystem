# API.Bible takedown and termination

Use this procedure for every route, installation, profile, paired remote and display that could hold the affected content. Assign one incident owner. Work on Worker blocking and device cleanup in parallel, then recheck every surface after the Worker cutover.

| Event | Clock starts at | Finish all four checks by | Escalate any remaining work by |
| --- | --- | --- | --- |
| Takedown | Receipt of the notice | +24 elapsed hours | +12 hours |
| Termination | Effective termination | +72 elapsed hours | +48 hours |

Start immediately. Use UTC and the earlier applicable deadline if events overlap. If notice arrives early, prepare the inventory and cutover ahead of time. Escalate missing access, failed checks, unknown installations and unreachable owners immediately to the service owner and licensing contact. Reserve time for offline follow-up. The six-hour client cutoff cannot establish that a suspended device or an external display was cleared.

## Open a dated record

Keep one private JSONL file per case outside the repository. Store the original notice, inventory, owners, deployment and purge references, per-device confirmations, exceptions and final sign-off in a restricted incident ticket. Use only IDs in the journal. Exclude passages, search terms, screenshots of text, tokens, receipts and request bodies.

From `cloud/bible-api`, substitute the actual trigger time, ticket, operator and comma-separated upstream IDs. These are examples.

```sh
mkdir -p -m 700 "$HOME/ems-removals"
file="$HOME/ems-removals/INC-123.jsonl"
node scripts/removal-log.mjs open "$file" INC-123 takedown 2026-12-19T10:00:00Z ops a556c5305ee15c3f-01
node scripts/removal-log.mjs record "$file" worker started ops CHANGE-1
node scripts/removal-log.mjs status "$file"
```

For termination, open a separate case with scope `all`.

```sh
node scripts/removal-log.mjs open "$HOME/ems-removals/INC-124.jsonl" INC-124 termination 2026-12-19T10:00:00Z ops all
```

The examples are due at 10:00 UTC on December 20 and 22 respectively. Use the actual event time even if the case is already late. Set reminders in the incident system for escalation and completion. The CLI only checks the clock when invoked. It creates the file exclusively and appends UTC events. Protect it with access controls and retain a copy with the ticket. The file is editable by its owner.

## 1. Worker

1. Inventory all Worker routes and old deployments. In each environment's `wrangler.jsonc` variables, **retain earlier blocks** and add all affected editions to `"REMOVED_BIBLES": ["a556c5305ee15c3f-01"]`. For termination or an uncertain scope use `"REMOVED_BIBLES": "*"`. **Empty `BIBLES` enables automatic catalog discovery.** Always use `REMOVED_BIBLES` for takedowns. For a license withdrawal, also remove the affected edition from any [optional allowlist](README.md#optional-operator-restrictions). Assign a fresh `CACHE_REVISION` on each change and preserve the block on rollback.
2. Run `npm run check`. An authorized operator deploys with `npx wrangler deploy` from this directory and confirms all traffic serves the new policy. Record the deployment ID and UTC cutover time. Check `curl --fail https://bible-api.ems.church/v1/health` for a changed `purgeRevision` and the expected `disabled` flag. The fresh revision isolates both edge entries and the breaker's in-memory encrypted records. Never reuse the prior revision. The breaker holds no content in durable storage. A zone purge only clears the edge tier. Physical cache eviction is a separate step.
3. Once the old version has stopped writing, issue a **zone-wide purge by cache tag** for `ems-bible` in Cloudflare for each affected zone. Save the purge result and time. Repeat after any old in-flight writes. Escalate missing permissions or untagged legacy entries to the zone owner for a purge covering them. Cloudflare documents [global Cache API invalidation and the local scope of cache.delete](https://developers.cloudflare.com/workers/reference/how-the-cache-works/#purge-assets-stored-with-the-cache-api) and [purge by tag](https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-tags/). Normal catalog and content TTLs are 30 minutes and six hours.
4. Verify with a valid signed client including any required challenge. The translation must disappear from versions (403 if no editions remain) and receive HTTP 403 on books, chapter and search, including a previously cached chapter. Confirm an unaffected translation still works. On termination verify `disabled: true` and 403 for **all** POST routes, including enrollment and view. Check every route and record status codes only. A successful health check alone proves no removal.
5. For termination, keep the block deployed and revoke the upstream credential and remove `API_BIBLE_KEY` from serving environments. Check alternate routes, exports, backups and manually copied material with their owners. Review outstanding usage reports with the licensing contact. The Worker view queue contains reporting identifiers, outside the content cache.

## 2. Desktop memory

- Ensure the desktop, .NET Web Bible sidecar, Go remote host and remote web app all include this change. Inventory older builds separately. On **each** profile use **Preferences → Web Bible (API.Bible) → Clear Cache**. For termination also disconnect Web Bibles. Close and restart EMS if necessary and verify the old sidecar exited.
- Clear Cache removes all API.Bible versions, books, chapters, pending local reports, view receipts, attribution links, search results and resolved preview and queue text. Local Bible files and reference-only schedule entries remain. Reopen the Bible workspace to reload authorized translations. Verify the old selection, an already queued item, Undo, reopening the project and a fresh lookup cannot reproduce the removed text.
- While a Web Bible session has cached data, the desktop compares the Worker revision every five minutes and checks on resume. A changed revision or disabled provider triggers cleanup. A fixed six-hour window also triggers cleanup offline. Reads check expiry and cache hits cannot extend it. Failed cleanup blocks web reads and schedules a retry after one minute.
- Check `bible-purge.jsonl` in Electron's user data directory for UTC start, finish, reason and `sidecar`, `operator`, `remote`, `live` results. These report local actions including the operator window acknowledgement. Missing records or false results require investigation. A successful dispatch cannot confirm delivery to a phone or a projector.

## 3. Remote

- Update or fully close and reopen every paired browser and installed PWA, including background tabs. Check the current service worker (v33 or later). The host sends `bible.purge` followed by a fresh snapshot and presentation state. Because some frames lack provider IDs, the remote clears Scripture previews across providers. It discards pending Bible replies, chapter text, attribution, slide and reconnect caches. A separate six-hour timer checks expiry again when the tab becomes visible.
- Verify on each phone that the picker, chapter, schedule previews and Now Playing are clear. Reconnect, open the same item and retry the lookup. Obtain confirmation from each owner. For an old or unreachable client, revoke pairing, arrange to close the app and clear site data, then verify before reuse. Revocation alone cannot erase an offline screen.

## 4. Live output

- Blank the physical feed immediately. Check audience, lower third, stream preview, stage and confidence monitors, including hidden or held content. The desktop closes affected audience and lower-third windows and resets affected stage content. Try Restore, navigation, re-opening the output and replaying the queued reference. Check the downstream switcher, capture software, frozen frames, recordings and any independent copies with their owners.
- If any output persists, disconnect or blank the feed at the hardware, stop EMS and the sidecars, and escalate. Keep an unverified or sleeping device pending until its owner has checked the actual screen and followed up after resume.

## Record evidence and close

Record `started`, `failed`, `escalated` or `verified` for each area with the operator ID and evidence reference. Use short IDs of up to 31 letters, digits, dots, underscores or hyphens, starting with a letter or digit. Mark an area verified only after **every** item on its inventory passes. For an unused area include evidence of the empty inventory.

```sh
node scripts/removal-log.mjs record "$file" worker verified ops CHANGE-1
node scripts/removal-log.mjs record "$file" desktop verified ops INVENTORY-2
node scripts/removal-log.mjs record "$file" remote verified ops PHONES-3
node scripts/removal-log.mjs record "$file" live verified ops OUTPUTS-4
node scripts/removal-log.mjs status "$file"
```

The latest result for each area controls status. Record a new failure immediately if text returns. A case with any pending area stays open. Overdue and verified-late cases return exit code 2. Preserve late results and document remediation. Close the ticket with UTC completion time, reviewer and any required notification references.

## Local drill log

**2026-12-19 UTC** · Local Linux x64 test fixtures · No production deployment, live zone purge or physical device sign-off.

| Check | Result | Evidence |
| --- | --- | --- |
| Worker | Pass | Warm-cache takedown, catalog filtering, termination POST denial and malformed policy tests in `tests/api_bible_worker.test.mjs` |
| Desktop | Pass | Native .NET stdio cache, receipt and pending report tests, local Worker policy changes, offline expiry and delayed replies in `tests/api_bible_multi_provider.test.mjs` |
| Remote | Pass | Go notification and replacement state, desktop snapshot scrubbing and Electron phone fixture clearing chapter, credit and live text, including a simulated six-hour resume |
| Live | Pass locally | Electron audience and lower-third windows closed, renderer Restore state cleared. Stage renderer cleared current and next text over simulated IPC. Physical feeds require a field drill. |
| Timing | Pass | Synthetic 24-hour and 72-hour elapsed deadlines across a clock change, overdue, reopening and late verification in `tests/api_bible_removal_log.test.mjs` |

Reproduce from the repository root with dependencies installed. Use the host-specific .NET build target on other platforms.

```sh
make derived/bin/web-bible-rpc-linux-x64
npm --prefix cloud/bible-api run check
npm --prefix cloud/bible-api test
make test-dotnet
node --test tests/remote_service.test.mjs cloud/remote-pwa/test/*.test.mjs
(cd sidecars/remote-rpc && go test ./...)
env -u ELECTRON_RUN_AS_NODE node node_modules/electron/cli.js --headless --no-sandbox tests/browser/api-bible-purge.electron.cjs
```

Repeat after changes to storage, caching or presentation. For a field drill, preload a permitted test translation on every surface in staging, keep one phone offline and one output held, exercise each policy separately, and record real times and confirmations in separate drill journals.
