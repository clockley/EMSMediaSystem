# Media library RPC

Electron starts one self-contained F# service for the local library, queue watches, media checks, staging, file hashes and posters. Main owns the RPC client and supplies it to the queue watcher. The project worker requires a host request handler for hashing, baseline checks and staging. Main supplies the staging directory for each request.

Existing SQLite databases, item IDs and XXH3-64 digests remain compatible. The first rescan refreshes old thumbnail keys. New keys include the file's change time when available so edits that preserve size and modification time can invalidate cached images.

## Build and test

Run these commands from the repository root with the .NET 8 SDK and Node.js installed. The tests exercise the published host executable through the Electron RPC client. Use Node 24 or newer for all SQLite fixtures.

```sh
make derived/bin/media-library-rpc-linux-x64
make derived/bin/media-library-rpc-win32-x64.exe
node --test sidecars/media-library-rpc/tests/*.test.mjs
```

`make test-dotnet` includes the media integration suite. The full application build also installs the platform video poster provider next to the executable. Linux uses GJS and GNOME Desktop. Windows uses the Windows Shell through `video-poster-win32-x64.exe`.

## Media checks

- `media.pathsExist` returns one boolean per local path in input order. It checks live regular files without hashing or opening SQLite. Main handles remote and invalid paths, resolves URLs and sends each local path once. The renderer receives the original paths, including duplicates. Autosave recovery uses the same batch check for extracted media and retains the recovery slot if the service fails.
- `media.baselines` and `media.preflight` take a batch of entries or items and return results in input order. Electron resolves `ems-media://` and `file://` URLs and keeps the original path in the result. These calls work without initializing SQLite. Repeated cues for the same file version share a hash within a batch. The project worker sends distinct originals in one baseline batch and retains protection for pins it cannot verify.
- Hashes used by media checks, relink and `hash.file` require the same file identity before and after reading. Preflight checks the path again once if the read fails or the source changes. With `includeMetadata`, `hash.file` returns the digest and metadata from the same file version.
- `media.relink` checks SQLite for matching filenames when a complete source scan covers the chosen folder. Directory timestamps and watch events guard against missing new duplicates. A partial index, hidden subtree, unsupported extension or name outside SQLite's ASCII case folding triggers a parallel walk. Both routes verify live metadata and any required hash. Ties remain unresolved.
- A caller that sets `reportProgress` receives `media.relink.progress` notifications with the request ID and `scannedFiles`. An indexed search reports zero files walked. The client sends `$/cancelRequest` for the same ID if the requesting window closes.

## Staged media

The project worker owns `staging-index.json`, including project references, protection, autosave identity and recovery holds. The following operations share a single worker slot in the sidecar and work before the library database opens.

- `staging.stat` returns the path, size and modification time of a valid snapshot, or null if absent or mismatched. On first reuse the sidecar checks the staged bytes against the filename. It caches up to 4,096 verified file identities so unchanged snapshots can skip subsequent hashes. This requires no access to the original.
- `staging.ensure` verifies an existing file or copies to a temporary file in the staging directory. It hashes the copy and publishes it only when the digest matches the requested filename. If a competing publisher creates the destination first, its file must also pass verification. The worker registers the pin after success.
- `staging.probe` exercises the same copy operation as staging. Linux tries a reflink, then an in-kernel copy, with a streamed copy as the fallback. Electron retains the platform, filesystem and same-device checks.
- `staging.delete` scans the top level once for all extensions of the supplied snapshot IDs. The worker can also request removal of stale probe files. The sidecar never edits the index or decides which IDs to release.

## Scheduling and overload

Each UTF-8 line on stdin is a JSON-RPC request. A dedicated reader dispatches tasks without waiting for earlier handlers. A single writer batches replies and notifications on stdout. Match replies by ID because they can finish out of order. If 4,096 messages accumulate, the reader pauses intake while workers continue to finish. If the backlog stays above that threshold for 15 seconds the sidecar exits.

- `Program.fs` gives reads, writes, folder scans, hashes, thumbnails, poster requests and watch commands separate concurrency limits. Admission is immediate. Each request has a deadline that includes time spent waiting for a worker. A full queue returns RPC error `-32001` and expired calls return `-32002`. Poster calls return structured `busy` and `timeout` results.
- Up to six standalone file hashes can run at once. Four path batches, two baseline or preflight batches and two relink requests have separate capacity. Each batch checks up to three files concurrently. Watch replacements and staging operations each run in arrival order on independent queues.
- Up to four sources scan at once. Each scan walks sibling folders and reads file metadata in parallel. A second pass reconciles events during a scan. Further scans for the same source share a pending pass. An incomplete walk preserves unseen entries. Added Files keeps unreadable entries, updates healthy files and reports the error.
- SQLite uses WAL and separate read transactions. A single writer publishes each set of index, search and journal updates atomically. Notifications and removal of obsolete cache files follow commit. Rollback removes newly published thumbnails before the next writer starts.
- Queue mutations apply in input order. Checks for separate files run concurrently. Replacing the watch list retains events received during setup, rechecks changed pins and transfers pending checks to current queue IDs. Nested directories share a recursive library watcher while covered. Removing that source restores individual watches. Periodic polling can recover missed events and remounted directories.
- Admission counts distinct poster paths and thumbnail item IDs, with up to 128 callers per key. Waiting for a render or decoder frees the lookup slot. Requests for the same image output share a single decode.
- The library, queue and remote share a poster cache and a pool of four to eight persistent helpers, started on demand. Duplicate requests share work with independent deadlines. A full pool still serves cache hits and joins existing renders. New renders return `busy` immediately.
- Helpers are terminated if the last caller leaves, rendering exceeds ten seconds, or they have been idle for a minute. Closing stdin cancels all active renders together. Linux uses `/usr/bin/setsid` when available to terminate each helper and its children as a group.

Disk access and native codecs can take time to return after cancellation. A deadline bounds the caller's wait. The worker stays accounted for until it exits, so a stuck operation cannot create an unbounded stream of replacement workers.
