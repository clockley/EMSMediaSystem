# Media library RPC

Electron starts one self-contained F# service for the local library, queue watches, file hashes and posters. The project worker delegates hashes through the main process. Existing SQLite databases, thumbnail keys and XXH3-64 digests work with this service.

## Build and test

Run these commands from the repository root with the .NET 8 SDK and Node.js installed. The tests exercise the published host executable through the Electron RPC client. Use Node 24 or newer for all SQLite fixtures.

```sh
make derived/bin/media-library-rpc-linux-x64
make derived/bin/media-library-rpc-win32-x64.exe
node --test sidecars/media-library-rpc/tests/*.test.mjs
```

`make test-dotnet` includes the media integration suite. The full application build also installs the platform video poster provider next to the executable. Linux uses GJS and GNOME Desktop. Windows uses the Windows Shell through `video-poster-win32-x64.exe`.

## Scheduling and overload

Each UTF-8 line on stdin is a JSON-RPC request. A dedicated reader dispatches tasks without waiting for earlier handlers. A single writer batches replies and notifications on stdout. Match replies by ID because they can finish out of order. If 4,096 messages accumulate, the reader pauses intake while workers continue to finish. If the backlog stays above that threshold for 15 seconds the sidecar exits.

- `Program.fs` gives reads, writes, folder scans, hashes, thumbnails, poster requests and watch commands separate concurrency limits. Admission is immediate. Each request has a deadline that includes time spent waiting for a worker. A full queue returns RPC error `-32001` and expired calls return `-32002`. Poster calls return structured `busy` and `timeout` results.
- Up to four sources scan at once. Each scan walks sibling folders and reads file metadata in parallel. A second pass reconciles events during a scan. Further scans for the same source share a pending pass. An incomplete walk preserves unseen entries.
- SQLite uses WAL and separate read transactions. A single writer publishes each set of index, search and journal updates atomically. Notifications and removal of obsolete cache files follow commit.
- Queue mutations apply in input order. Checks for separate files run concurrently. Replacing the watch list cancels the old generation and transfers pending checks to current queue IDs. Periodic polling can recover missed events and remounted directories.
- The library, queue and remote share a poster cache and a pool of four to eight persistent helpers, started on demand. Duplicate requests share work with independent deadlines. Helpers are terminated if the last caller leaves, rendering exceeds ten seconds, or they have been idle for a minute. A full pool still serves cache hits and joins existing renders. New renders return `busy` immediately.

Disk access and native codecs can take time to return after cancellation. A deadline bounds the caller's wait. The worker stays accounted for until it exits, so a stuck operation cannot create an unbounded stream of replacement workers.
