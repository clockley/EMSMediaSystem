# EMS Project Architecture

This document outlines the EMS Media System project file format, the slides AST, the native sidecar services, database schemas, reflink staging index, and Cloudflare services. For the operator manual, see [`user-guide.md`](./user-guide.md).

## 1. EMS Project File Format

The authoritative layout and open/save rules are in [`spec.md`](./spec.md). Summary:

- **MIME Type**: `application/vnd.ems.project+zip`
- **Implementation**: `src/main-process/emproj.mjs`
- **Archive Comment**: ZIP trailer JSON (`application/vnd.ems.project.comment+json`) with project GUID, app version, save timestamp, and SHA-256 of `manifest.json`.
- **Members**: `mimetype`, `manifest.json`, `queue.json`, `assets.json`, `outputs.json`, `diagnostics.json`, optional `songs/`, `slides/`, `media/`, `presentations/`. `documents.json` is legacy read-only.
- **Modes**: Working projects keep cue media as external paths; packed/portable projects embed those files (including background audio). Theme assets and the output-hold logo are embedded in both modes.
- **Schedule groups**: Every newly saved content cue includes `groupId`. A section id means the cue belongs to that service group; `null` means the cue is explicitly top-level. An omitted `groupId` is accepted only when opening legacy projects and is migrated from the cue's position.


## 2. Slides AST (Abstract Syntax Tree)
The slides AST is defined by the `ems.slideDeck.v1` schema (`https://ems.church/schemas/ems-slide.v1.json`). It serves as a unified JSON format to represent any presentation document, including songs and standard slide decks.
- **Root Element**: Contains metadata (`id`, `title`), `canvas` dimensions, and the global `theme` (font family, colors, backgrounds).
- **Page Sequence**: `pageSequence` is the ordered list of page ids used for display, playback, thumbnails, search indexing, and drag/drop reordering.
- **Pages**: An array of `Page` records keyed by `id`, each representing a single slide. A page specifies its transition, duration, background, and objects.
- **Objects**: The visual elements on a slide, which can be of kind `text`, `image`, or `shape`.
  - **Text Objects**: Use a block/segment grammar (shared with `ems.song.v1`) to represent lyric lines, spacers, and formatting. They include properties for `autofit`, alignment, and opacity.
  - **Image Objects**: Define how an image asset fits its bounding box (cover, contain, fill).

## 3. Sidecar Services
EMS isolates database, media indexing, rendering, credential storage, and remote signaling in dedicated helper processes under `sidecars/` so heavy work never blocks the Electron operator UI.

### Go Sidecars
- **`bible-rpc`**: Connects to the bundled SQLite Bible database and optional EasyWorship Bibles, handling reference lookup and FTS5 search. Includes `bible-db-optimize` to compress chapters into LZFSE BLOBs.
- **`songs-rpc`**: Manages `songs-sqlite.db`, imports hymnal and EasyWorship libraries into canonical `ems.song.v1` ASTs, tracks CCLI projections, and runs on-device multilingual E5-small ONNX semantic lyric search.
- **`media-library-rpc`**: Indexes the local media library, tracks availability, and coordinates cached posters/metadata.
- **`media-watcher`**: Monitors watched media folders for additions, renames, replacements, and deletions.
- **`remote-rpc`**: Hosts the desktop side of the WebRTC Mobile Remote protocol, QR pairing tokens, approval state, and thumbnail/Bible forwarding.

### Rust Sidecar
- **`pptx-thumbnail-rpc`**: Renders high-quality thumbnails for `.pptx` and legacy `.ppt` decks out of process for reuse across the library, sidebar, stage, and Mobile Remote.

### .NET 8 Sidecars & Helpers
- **`auth-rpc`** (F#): Performs Clerk device authorization and manages short-lived `ems.church` access grants.
- **`web-bible-rpc`** (C#): Communicates with `bible-api.ems.church` using ECDSA P-256 HTTP Message Signatures, ALTCHA v2 proofs, and FUMS v3 view reporting.
- **`native-keyring`** (C#): Shared OS credential storage backed by GNOME Keyring / Secret Service (`libsecret-1.so.0`) on Linux and Credential Manager on Windows.
- **`aero-peek`** (Windows): Requests Aero Peek exclusion on the Windows audience output window.
- **`video-poster/windows`**: Generates video poster frames on Windows.

### Node.js & Free Pascal Helpers
- **`atem-rpc`** (Node CJS): Controls configured Blackmagic ATEM switchers.
- **`video-poster/gnome-video-poster.js`**: Generates video poster frames on Linux/GNOME.
- **`ems-paradox`** (Free Pascal, inside `sidecars/songs-rpc/helpers/paradox/`): Reads legacy EasyWorship Paradox `Songs.db` / `SongWords.db` libraries read-only.

## 4. Database Schemas
The sidecars manage the following SQLite databases:

### Songs Database (`songs-sqlite.db`)
Managed by `songs-rpc`.
- **`songs` table**: Contains searchable song columns plus authoritative `canonical_json` (`ems.song.v1`). `derived_deck_json` and `derived_deck_version` form a disposable, rebuildable visual cache. `song_json` and `ast_json` remain compatibility copies of the canonical AST during the legacy migration window; raw imported source is retained in `original_import_json`.
- **`song_folders` table**: Defines hierarchical folders (`id`, `name`, `parent_id`, `sort_order`).
- **`song_fts`**: A virtual table using FTS5 for full-text searching across song titles, authors, and lyrics.

### Bible Database
Managed by `bible-rpc`.
- **`bible_version_key` table**: Lists available Bible translations (e.g., BSB, KJV, WEB).
- **`bible_verse_lookup`**: An index table storing rowid, version, book, chapter, and verse references.
- **`bible_chapter_text`**: Stores chapters as LZFSE-compressed JSON BLOBs to save space.
- **`bible_verse_fts`**: A virtual table using FTS5 to enable fast keyword searches across scriptures.

## 5. Reflink Index File (`staging-index.json`)
The `staging-index.json` file is a registry that tracks media assets staged in a centralized cache directory.
- **Purpose**: It avoids duplicating large media files (like 4K videos) when they are used in multiple projects.
- **Structure**:
  - `projects`: Maps project GUIDs to an array of snapshot IDs (hashes of the media files they use).
  - `snapshots`: Maps each snapshot ID (XXH3 hash) to a reference count (`refCount`) and the projects protecting it.
- When an asset's reference count drops to zero, the staging index marks it as an orphan, and it is safely deleted from disk to reclaim space.

## 6. Cloud Services (`cloud/`)
Cloudflare Workers and static sites supporting the `ems.church` ecosystem:
- **`cloud/site/`** (`ems.church`, `www.ems.church` → apex 301): Unified public product landing page.
- **`cloud/remote-pwa/`** (`remote.ems.church`): Installable Mobile Remote web companion (WebRTC offerer, zero build step).
- **`cloud/remote-api/`** (`remote-api.ems.church`): Pairing, approval, and signaling relay backed by Durable Objects.
- **`cloud/auth-api/`** (`auth-api.ems.church`): Clerk OAuth verification, billing entitlement grants, and the `/plans` pricing page.
- **`cloud/bible-api/`** (`bible-api.ems.church`): Commercial API.Bible proxy with territory checks, encrypted caching, rate limiting, and FUMS v3 queue reporting.
