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
The slides AST is defined by the `ems.slideDeck.v1` schema (`https://ems.church/schemas/ems-slide.v1.json`, types in `src/schemas/ems-slide.types.mjs`). It serves as a unified JSON format to represent any presentation document, including songs and standard slide decks.
- **Root Element**: Contains metadata (`id`, `title`), `canvas` dimensions (with optional `safeMargins`), and the global `theme` (font family, colors, backgrounds).
- **Page Sequence**: `pageSequence` is the ordered list of page ids used for display, playback, thumbnails, search indexing, and drag/drop reordering via `reorderDeckPage()`.
- **Pages**: An array of `Page` records keyed by `id`, each representing a single slide. A page specifies its transition, duration, background (`color`, `image`, or `video`), notes, and `objects`.
- **Objects**: The visual elements on a slide, of kind `text`, `image`, or `shape`.
  - **Common Properties**: Normalized `frame` (`x`, `y`, `width`, `height` in `0..1`), `zIndex`, `opacity`, and optional `name` (layer label), `rotation` (degrees), `locked` (prevents move/resize/delete in the editor), and `hidden` (preserved in the AST and layers panel, excluded from `deckPagesToSongSections()` and output renderers).
  - **Text Objects**: Reuse the `ems.song.v1` block/segment grammar for lyric lines, spacers, per-paragraph `align`, and inline segment styles. Optional `style` fields include `align` (`left`, `center`, `right`, `justify`), `verticalAlign` (`top`, `center`, `bottom`), `fontFamily`, `fontSize`, `minFontSize`, `fontWeight`, `fontStyle`, `textDecoration`, `lineHeight`, `letterSpacing`, `textTransform` (`none`, `uppercase`, `lowercase`, `capitalize`), `padding`, `borderRadius`, `borderColor`, `borderWidth`, and `textShadow` (defaults to `true` when omitted), plus `autofit` and optional box `background` (`color`, `image`, or `video`).
  - **Image Objects**: Define source `path` / `assetId`, fit mode (`cover`, `contain`, `fill`), and optional corner `radius`.
  - **Shape Objects**: Define `type` (`rect`, `ellipse`, `line`), `fill`, `stroke`, `strokeWidth`, and corner `radius`.
- **Editor & Renderer Architecture**: Opening the Slides workspace initializes an editable, clean starter first slide (`createStarterDeck()` / `createStarterSlidePage()`). Geometry, smart snap guides, 8-handle resizing, alignment, and distribution live in pure helpers (`src/shared/slide-editor-geometry.mjs`). Context menus use the native HTML Popover API (`src/control-window/slide-editor-context-menu.mjs`). Object rendering and `hidden` filtering stay consistent across the editor preview, `src/shared/native-slide-renderer.mjs` (stage/thumbnails), and `src/media-window/media.mjs` (audience output).

## 3. Sidecar Services
EMS isolates database, media indexing, rendering, credential storage, and remote signaling in dedicated helper processes under `sidecars/` so heavy work never blocks the Electron operator UI.

### Electron utility processes

The project worker imports and exports theme packs, reads project archives and collects queue pins. It requests project hashes and staging operations through the main process. Main sends path checks, baseline, preflight and relink batches directly to the shared media library sidecar.

The YouTube worker owns network requests. It runs each extracted player script in a fresh QuickJS WebAssembly runtime without host bindings. Main validates playback URLs and reconstructs segment redirects from the original Google Video URL and the returned token.

### Go Sidecars
- **`bible-rpc`**: Connects to the bundled SQLite Bible database and optional EasyWorship Bibles, handling reference lookup and FTS5 search. Includes `bible-db-optimize` to compress chapters into LZFSE BLOBs.
- **`songs-rpc`**: Manages `songs-sqlite.db` (including slide decks in `decks`, `deck_folders`, and `deck_fts`), imports hymnal and EasyWorship libraries into canonical `ems.song.v1` ASTs, tracks CCLI projections, and runs on-device multilingual E5-small ONNX semantic lyric search.
- **`remote-rpc`**: Hosts the desktop side of the WebRTC Mobile Remote protocol, QR pairing tokens, approval state, and thumbnail/Bible forwarding.

### Rust Sidecar
- **`pptx-thumbnail-rpc`**: Renders high-quality thumbnails for `.pptx` and legacy `.ppt` decks out of process for reuse across the library, sidebar, stage, and Mobile Remote.

### .NET 8 Sidecars & Helpers
- **[`media-library-rpc`](../sidecars/media-library-rpc/README.md)** (F#) indexes local media in SQLite with FTS5 search. Queue and library watches share `FileSystemWatcher` subscriptions. Relink looks up filenames in SQLite when a current scan covers the selected folder and walks the folder in parallel otherwise. Folder scans, XXH3-64 hashing, queries and thumbnail generation run concurrently. A pool of persistent video poster helpers serves the library, queue and remote through one cache.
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
- **`decks`, `deck_folders`, `deck_fts`, `deck_meta`**: Slide deck storage, folder organization, and FTS5 full-text search across deck titles and non-hidden slide text objects (preserved across song database resets, with one-time migration from `<userData>/decks/`). Partial imports record the remaining filenames in `deck_meta`. The Slides workspace reports failed imports and the next startup retries only those files. A damaged `.folders.json` is preserved with a `.corrupt-` suffix. Restore a repaired version under the original name before restarting.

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
- The worker supplies a separate owner GUID for the autosave slot. On startup it checks the queues in indexed archives, the autosave and the last opened project so replacement archives can claim existing pins before cleanup.
- The F# media sidecar verifies each staged copy and registers its owner in the same request. It protects pins whose originals changed or became unreadable and holds snapshots found during index recovery. At quit it records all verified queues and releases unsaved owners in one atomic index update before deleting files.

## 6. Cloud Services (`cloud/`)
Cloudflare Workers and static sites supporting the `ems.church` ecosystem:
- **`cloud/site/`** (`ems.church`, `www.ems.church` → apex 301): Unified public product landing page.
- **`cloud/remote-pwa/`** (`remote.ems.church`): Installable Mobile Remote web companion (WebRTC offerer, zero build step).
- **`cloud/remote-api/`** (`remote-api.ems.church`): Pairing, approval, and signaling relay backed by Durable Objects.
- **`cloud/auth-api/`** (`auth-api.ems.church`): Clerk OAuth verification, billing entitlement grants, and the `/plans` pricing page.
- **`cloud/bible-api/`** (`bible-api.ems.church`): Commercial API.Bible proxy with territory checks, encrypted caching, rate limiting, and FUMS v3 queue reporting.
