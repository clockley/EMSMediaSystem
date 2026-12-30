# Copyright (C) 2025 Christian Lockley
# Licensed under GNU General Public License v3
#TODO: Add derived file path fixups for css, html, js and mjs files. This is needed to prevent refrencing the derived files in the source code.
.PHONY: all all-paid dev dev-paid app app-dev bible bible-paid check-deps clean help js-minify rebuild status FORCE test test-js test-go test-rust test-dotnet dotnet-sdk test-go-songs test-go-bible test-go-media-library test-go-media-watcher test-go-remote test-songs-import

# If any recipe step fails, remove the target instead of leaving a half-written (or empty) file.
.DELETE_ON_ERROR:

# Tools — use project-installed CLIs so a broken system `/usr/share/nodejs/terser`
# (or `npx` resolving outside this repo) cannot produce empty derived artifacts.
TERSER = $(NODE) node_modules/terser/bin/terser
HTML_MINIFIER = $(NODE) node_modules/html-minifier-terser/cli.js
CSSO = npx csso
ESBUILD = $(NODE) node_modules/esbuild/bin/esbuild
NODE = node
# ICON_SRC = src/icon.png # Covered by general image search

# Output directory for derived files
DERIVED_DIR = derived

# Output directory for dist files
DIST_DIR = dist

# Directories to exclude from JS/MJS search
EXCLUDES = -path "./node_modules/*" -o -path "./fonts/*" -o -path "./dist/*"

# Source and target files
CSS_SRC = src/main.css
CSS_MIN_MAP = $(DERIVED_DIR)/main.min.css.map
HTML_BUILD_SCRIPT = build-scripts/inline-pruned-css.cjs
IMPORT_REWRITE_SCRIPT = build-scripts/rewrite-minified-imports.cjs

# --- Platform Setup and File Finding ---

ifeq ($(OS),Windows_NT)
  WINDOWS = 1
  NO_COLOR = 1
  MKDIR = powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path"
  RMDIR = powershell -NoProfile -c "Remove-Item -Recurse -Force -Path"

  IMAGE_SRC := $(shell powershell -NoProfile -c ' \
  $$files = Get-ChildItem -Recurse -File -Filter "*.svg" -Path src; \
  $$files += Get-ChildItem -Recurse -File -Filter "*.png" -Path src; \
  $$files += Get-ChildItem -Recurse -File -Filter "*.ico" -Path src; \
  $$files = $$files | Where-Object { \
  $$_.FullName -notlike "*node_modules*" -and \
  $$_.FullName -notlike "*\.git*" -and \
  $$_.FullName -notlike "*build*" -and \
  $$_.FullName -notlike "*dist*" \
  }; \
  foreach ($$f in $$files) { "./" + $$f.FullName.Substring((Get-Location).Path.Length + 1).Replace("\\","/") }')

  HTML_FILES := $(shell powershell -NoProfile -c ' \
  $$files = Get-ChildItem -Recurse -File -Filter "*.html" src; \
  $$files = $$files | Where-Object { $$_.Name -notlike "*.prod.html" }; \
  foreach ($$f in $$files) { "./" + $$f.FullName.Substring((Get-Location).Path.Length + 1).Replace("\\","/") }')

  JS_FILES := $(shell powershell -NoProfile -c ' \
  $$files = Get-ChildItem -Recurse -File src | Where-Object { \
  ($$_.Extension -eq ".js" -or $$_.Extension -eq ".mjs") -and \
  $$_.Name -notlike "*.min.*" -and \
  $$_.FullName -notlike "*node_modules*" -and \
  $$_.FullName -notlike "*\.git*" -and \
  $$_.FullName -notlike "*build*" -and \
  $$_.FullName -notlike "*dist*" \
  }; \
  foreach ($$f in $$files) { "./" + $$f.FullName.Substring((Get-Location).Path.Length + 1).Replace("\\","/") }')
else
  WINDOWS = 0
  MKDIR = mkdir -p
  RMDIR = rm -rf

  IMAGE_SRC := $(shell find ./src \( $(EXCLUDES) \) -prune -o -type f \( -name "*.svg" -o -name "*.png" -o -name "*.ico" \) -print)

  HTML_FILES := $(shell find ./src -type f -name "*.html" ! -name "*.prod.html")

  JS_FILES := $(shell find ./src \( $(EXCLUDES) \) -prune -o -type f \( -name "*.js" -o -name "*.mjs" \) ! -name "*.min.*" -print)
endif

JS_FILES := $(patsubst ./%,%,$(JS_FILES))
JS_FILES := $(filter-out src/control-window/app.js src/main-process/main.mjs src/main-process/worker.mjs src/Bible.mjs src/wasm_exec.js,$(JS_FILES))
APP_BUNDLE_SRC = src/control-window/app.js
APP_BUNDLE_OUT = $(DERIVED_DIR)/src/app.min.js
MAIN_BUNDLE_SRC = src/main-process/main.mjs
MAIN_BUNDLE_OUT = $(DERIVED_DIR)/src/main-process/main.min.mjs
WORKER_BUNDLE_SRC = src/main-process/worker.mjs
WORKER_BUNDLE_OUT = $(DERIVED_DIR)/src/main-process/worker.min.mjs
NODE_BUNDLE_SCRIPT = build-scripts/bundle-node-entry.cjs
NODE_BUNDLE_DEPS = $(wildcard src/main-process/*.mjs src/shared/*.mjs src/schemas/*.mjs) $(NODE_BUNDLE_SCRIPT) Makefile
BIBLE_RPC_ROOT = sidecars/bible-rpc
MEDIA_WATCHER_ROOT = sidecars/media-watcher
MEDIA_LIBRARY_RPC_ROOT = sidecars/media-library-rpc
SONGS_RPC_ROOT = sidecars/songs-rpc
REMOTE_RPC_ROOT = sidecars/remote-rpc
PPTX_THUMBNAIL_RPC_ROOT = sidecars/pptx-thumbnail-rpc
WEB_BIBLE_RPC_ROOT = sidecars/web-bible-rpc
AUTH_RPC_ROOT = sidecars/auth-rpc
KEYRING_SOURCES = $(wildcard sidecars/native-keyring/*.cs sidecars/native-keyring/*.csproj)
AUTH_RPC_PROJECT = $(AUTH_RPC_ROOT)/AuthRpc.fsproj
AUTH_RPC_SOURCES = $(AUTH_RPC_PROJECT) $(wildcard $(AUTH_RPC_ROOT)/src/*.fs)
ATEM_RPC_ROOT = sidecars/atem-rpc
ATEM_RPC_SOURCE = $(ATEM_RPC_ROOT)/main.mjs
ATEM_RPC_SHIM = $(ATEM_RPC_ROOT)/freetype2-shim.cjs
ATEM_RPC_OUT = $(DERIVED_DIR)/bin/atem-rpc.cjs
GNOME_VIDEO_POSTER_SRC = sidecars/video-poster/gnome-video-poster.js
GNOME_VIDEO_POSTER_OUT = $(DERIVED_DIR)/bin/gnome-video-poster.js
WINDOWS_VIDEO_POSTER_ROOT = sidecars/video-poster/windows
WINDOWS_VIDEO_POSTER_PROJECT = $(WINDOWS_VIDEO_POSTER_ROOT)/VideoPoster.csproj
WINDOWS_VIDEO_POSTER_SOURCES = $(WINDOWS_VIDEO_POSTER_PROJECT) $(WINDOWS_VIDEO_POSTER_ROOT)/Program.cs $(WINDOWS_VIDEO_POSTER_ROOT)/ILLink.Descriptors.xml
WINDOWS_VIDEO_POSTER_OUT = $(DERIVED_DIR)/bin/video-poster-win32-x64.exe
BIBLE_PRIVATE_ROOT = private-bibles
BIBLE_RPC_ASSET_BUILDER = $(BIBLE_RPC_ROOT)/stage-bible-sources.mjs
BIBLE_RPC_BUNDLE_FINALIZER = $(BIBLE_RPC_ROOT)/finalize-bible-bundle.mjs
BIBLE_RPC_IMPORTER = $(BIBLE_RPC_ROOT)/import-bibles.mjs
BIBLE_PAID_METADATA = $(BIBLE_PRIVATE_ROOT)/bible-imports.json
BIBLE_PAID_JSONS = $(shell find "$(BIBLE_PRIVATE_ROOT)" -maxdepth 1 -type f -name "*.json" -print 2>/dev/null | sed 's/ /\\ /g')
BUILD_ARTIFACTS_DIR = build-artifacts

# --- Go toolchain + Bible sidecar/database targets ---
#
# The Bible database and the Go sidecar are ordinary Make targets keyed off
# real file timestamps. No stamp files: Make rebuilds a target only when one of
# its prerequisites is newer (changed source JSONs, changed Go source, or an
# edition switch tracked by $(BIBLE_EDITION_RECORD)).

# Respect the Go command configured by the user's environment.  `GO` can still
# be supplied through the environment or command line; otherwise the shell's
# PATH selects the matching go/GOROOT installation.
GO ?= go
CARGO ?= cargo
FPC ?= fpc
# Shipped x64 sidecars must run on the original AMD64 baseline. Keep this
# explicit so a developer or CI-level GOAMD64 setting cannot raise it.
override GOAMD64_BASELINE := v1

# .NET 8 SDK. Override with `make DOTNET=/path/to/dotnet`.
# A mixed Microsoft SDK + Ubuntu runtime install leaves /usr/bin/dotnet unable
# to start; fall back to a standalone SDK in $HOME/.dotnet and bootstrap it
# once for all .NET sidecars.
DOTNET_STANDALONE_DIR = $(HOME)/.dotnet
DOTNET_STANDALONE = $(DOTNET_STANDALONE_DIR)/dotnet
ifeq ($(WINDOWS), 1)
  DOTNET ?= dotnet
else ifeq ($(origin DOTNET), undefined)
  DOTNET := $(shell \
    if [ -x "$(DOTNET_STANDALONE)" ] && "$(DOTNET_STANDALONE)" --version >/dev/null 2>&1; then \
      echo "$(DOTNET_STANDALONE)"; \
    elif command -v dotnet >/dev/null 2>&1 && dotnet --version >/dev/null 2>&1; then \
      command -v dotnet; \
    else \
      echo "$(DOTNET_STANDALONE)"; \
    fi)
endif
WINDOWS_VIDEO_POSTER_RID = win-x64

# Go source that produces the sidecar binary (edition independent).
BIBLE_RPC_GO_SOURCES = $(wildcard $(BIBLE_RPC_ROOT)/*.go) $(wildcard $(BIBLE_RPC_ROOT)/internal/*/*.go) $(BIBLE_RPC_ROOT)/go.mod $(BIBLE_RPC_ROOT)/go.sum
MEDIA_WATCHER_GO_SOURCES = $(MEDIA_WATCHER_ROOT)/main.go $(MEDIA_WATCHER_ROOT)/go.mod $(MEDIA_WATCHER_ROOT)/go.sum
MEDIA_LIBRARY_RPC_GO_SOURCES = $(wildcard $(MEDIA_LIBRARY_RPC_ROOT)/*.go) $(MEDIA_LIBRARY_RPC_ROOT)/go.mod $(MEDIA_LIBRARY_RPC_ROOT)/go.sum
SONGS_RPC_GO_SOURCES = $(wildcard $(SONGS_RPC_ROOT)/*.go) $(wildcard $(SONGS_RPC_ROOT)/internal/*/*.go) $(SONG_MODEL_MANIFEST) $(SONGS_RPC_ROOT)/go.mod $(SONGS_RPC_ROOT)/go.sum
REMOTE_RPC_GO_SOURCES = $(wildcard $(REMOTE_RPC_ROOT)/*.go) $(wildcard $(REMOTE_RPC_ROOT)/internal/*/*.go) $(REMOTE_RPC_ROOT)/go.mod $(REMOTE_RPC_ROOT)/go.sum
PPTX_THUMBNAIL_RPC_SOURCES = $(PPTX_THUMBNAIL_RPC_ROOT)/Cargo.toml $(wildcard $(PPTX_THUMBNAIL_RPC_ROOT)/Cargo.lock) $(wildcard $(PPTX_THUMBNAIL_RPC_ROOT)/src/*.rs) $(wildcard $(PPTX_THUMBNAIL_RPC_ROOT)/src/*/*.rs)
WEB_BIBLE_RPC_PROJECT = $(WEB_BIBLE_RPC_ROOT)/WebBibleRpc.csproj
WEB_BIBLE_RPC_SOURCES = $(WEB_BIBLE_RPC_PROJECT) $(wildcard $(WEB_BIBLE_RPC_ROOT)/src/*.cs)
PARADOX_HELPER_ROOT = $(SONGS_RPC_ROOT)/helpers/paradox
PARADOX_HELPER_MAIN = $(PARADOX_HELPER_ROOT)/paradox_probe.pas
PARADOX_HELPER_VENDOR = $(PARADOX_HELPER_ROOT)/vendor
PARADOX_HELPER_SOURCES = $(wildcard $(PARADOX_HELPER_ROOT)/*.pas) $(wildcard $(PARADOX_HELPER_VENDOR)/*.pas)
# Go source for the DB optimizer the asset builder runs via `go run`.
BIBLE_OPTIMIZE_GO_SOURCES = $(BIBLE_RPC_ROOT)/cmd/bible-db-optimize/main.go $(BIBLE_RPC_ROOT)/internal/biblestore/text.go $(BIBLE_RPC_ROOT)/go.mod $(BIBLE_RPC_ROOT)/go.sum

# Final Bible artifacts the app loads at runtime.
BIBLE_DB_OUT = $(DERIVED_DIR)/bible/bundle.manifest.json
BIBLE_CACHE_OUT = $(DERIVED_DIR)/bible/bible-runtime.sqlite
BIBLE_EDITION_RECORD = $(DERIVED_DIR)/.bible-edition

# Pick the edition from the requested goal (free/public by default).
BIBLE_EDITION := public
ifneq (,$(filter all-paid build-paid dist-all-paid dev-paid bible-paid,$(MAKECMDGOALS)))
  BIBLE_EDITION := paid
endif

# Prerequisites that, when changed, must rebuild the database for each edition.
BIBLE_PUBLIC_SOURCES = $(shell find "public-bibles" -maxdepth 1 -type f -name "*.json" -print 2>/dev/null | sed 's/ /\\ /g')
BIBLE_PRIVATE_SOURCES = $(BIBLE_PAID_JSONS)
BIBLE_DB_DEPS_public = $(BIBLE_RPC_ASSET_BUILDER) $(BIBLE_RPC_BUNDLE_FINALIZER) $(BIBLE_PUBLIC_SOURCES)
BIBLE_DB_DEPS_paid = $(BIBLE_DB_DEPS_public) $(BIBLE_PRIVATE_SOURCES)
BIBLE_DB_DEPS = $(BIBLE_DB_DEPS_$(BIBLE_EDITION))

# Sidecar binaries to produce. Cross-compile the shipped x64 targets and, when
# the host differs, also the host-native binary so dev (`yarn start`) can run.
BIBLE_SIDECAR_BINS := $(DERIVED_DIR)/bin/bible-rpc-linux-x64 $(DERIVED_DIR)/bin/bible-rpc-win32-x64.exe
MEDIA_WATCHER_BINS := $(DERIVED_DIR)/bin/media-watcher-linux-x64 $(DERIVED_DIR)/bin/media-watcher-win32-x64.exe
MEDIA_LIBRARY_RPC_BINS := $(DERIVED_DIR)/bin/media-library-rpc-linux-x64 $(DERIVED_DIR)/bin/media-library-rpc-win32-x64.exe
SONGS_SIDECAR_BINS := $(DERIVED_DIR)/bin/songs-rpc-linux-x64 $(DERIVED_DIR)/bin/songs-rpc-win32-x64.exe
REMOTE_RPC_BINS := $(DERIVED_DIR)/bin/remote-rpc-linux-x64 $(DERIVED_DIR)/bin/remote-rpc-win32-x64.exe
PPTX_THUMBNAIL_RPC_BINS := $(DERIVED_DIR)/bin/pptx-thumbnail-rpc-linux-x64 $(DERIVED_DIR)/bin/pptx-thumbnail-rpc-win32-x64.exe
WEB_BIBLE_RPC_BINS := $(DERIVED_DIR)/bin/web-bible-rpc-linux-x64 $(DERIVED_DIR)/bin/web-bible-rpc-win32-x64.exe
PARADOX_HELPER_BINS := $(DERIVED_DIR)/bin/ems-paradox-linux-x64 $(DERIVED_DIR)/bin/ems-paradox-win32-x64.exe
$(DERIVED_DIR)/bin/bible-rpc-linux-x64: GOOS_T := linux
$(DERIVED_DIR)/bin/bible-rpc-linux-x64: GOARCH_T := amd64
$(DERIVED_DIR)/bin/bible-rpc-win32-x64.exe: GOOS_T := windows
$(DERIVED_DIR)/bin/bible-rpc-win32-x64.exe: GOARCH_T := amd64
$(DERIVED_DIR)/bin/media-watcher-linux-x64: GOOS_T := linux
$(DERIVED_DIR)/bin/media-watcher-linux-x64: GOARCH_T := amd64
$(DERIVED_DIR)/bin/media-watcher-win32-x64.exe: GOOS_T := windows
$(DERIVED_DIR)/bin/media-watcher-win32-x64.exe: GOARCH_T := amd64
$(DERIVED_DIR)/bin/media-library-rpc-linux-x64: GOOS_T := linux
$(DERIVED_DIR)/bin/media-library-rpc-linux-x64: GOARCH_T := amd64
$(DERIVED_DIR)/bin/media-library-rpc-win32-x64.exe: GOOS_T := windows
$(DERIVED_DIR)/bin/media-library-rpc-win32-x64.exe: GOARCH_T := amd64
$(DERIVED_DIR)/bin/remote-rpc-linux-x64: GOOS_T := linux
$(DERIVED_DIR)/bin/remote-rpc-linux-x64: GOARCH_T := amd64
$(DERIVED_DIR)/bin/remote-rpc-win32-x64.exe: GOOS_T := windows
$(DERIVED_DIR)/bin/remote-rpc-win32-x64.exe: GOARCH_T := amd64
$(DERIVED_DIR)/bin/songs-rpc-linux-x64: GOOS_T := linux
$(DERIVED_DIR)/bin/songs-rpc-linux-x64: GOARCH_T := amd64
$(DERIVED_DIR)/bin/songs-rpc-win32-x64.exe: GOOS_T := windows
$(DERIVED_DIR)/bin/songs-rpc-win32-x64.exe: GOARCH_T := amd64
$(DERIVED_DIR)/bin/pptx-thumbnail-rpc-linux-x64: RUST_TARGET_T := x86_64-unknown-linux-gnu
$(DERIVED_DIR)/bin/pptx-thumbnail-rpc-linux-x64: RUST_BIN_NAME_T := pptx-thumbnail-rpc
$(DERIVED_DIR)/bin/pptx-thumbnail-rpc-linux-x64: RUST_IS_WIN_T := 0
$(DERIVED_DIR)/bin/pptx-thumbnail-rpc-win32-x64.exe: RUST_TARGET_T := x86_64-pc-windows-gnu
$(DERIVED_DIR)/bin/pptx-thumbnail-rpc-win32-x64.exe: RUST_BIN_NAME_T := pptx-thumbnail-rpc.exe
$(DERIVED_DIR)/bin/pptx-thumbnail-rpc-win32-x64.exe: RUST_IS_WIN_T := 1
$(DERIVED_DIR)/bin/web-bible-rpc-linux-x64 $(DERIVED_DIR)/bin/auth-rpc-linux-x64: SIDECAR_RID := linux-x64
$(DERIVED_DIR)/bin/web-bible-rpc-win32-x64.exe $(DERIVED_DIR)/bin/auth-rpc-win32-x64.exe: SIDECAR_RID := win-x64
$(DERIVED_DIR)/bin/ems-paradox-linux-x64: PARADOX_OS_T := linux
$(DERIVED_DIR)/bin/ems-paradox-linux-x64: PARADOX_CPU_T := x86_64
$(DERIVED_DIR)/bin/ems-paradox-win32-x64.exe: PARADOX_OS_T := win64
$(DERIVED_DIR)/bin/ems-paradox-win32-x64.exe: PARADOX_CPU_T := x86_64

ifneq ($(WINDOWS), 1)
  HOST_GOOS := $(shell $(GO) env GOOS 2>/dev/null)
  HOST_GOARCH := $(shell $(GO) env GOARCH 2>/dev/null)
  HOST_BIN_PLATFORM := $(if $(filter windows,$(HOST_GOOS)),win32,$(HOST_GOOS))
  HOST_BIN_ARCH := $(if $(filter amd64,$(HOST_GOARCH)),x64,$(HOST_GOARCH))
  HOST_BIN := $(DERIVED_DIR)/bin/bible-rpc-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  MEDIA_WATCHER_HOST_BIN := $(DERIVED_DIR)/bin/media-watcher-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  MEDIA_LIBRARY_RPC_HOST_BIN := $(DERIVED_DIR)/bin/media-library-rpc-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  REMOTE_RPC_HOST_BIN := $(DERIVED_DIR)/bin/remote-rpc-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  SONGS_HOST_BIN := $(DERIVED_DIR)/bin/songs-rpc-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  PPTX_THUMBNAIL_RPC_HOST_BIN := $(DERIVED_DIR)/bin/pptx-thumbnail-rpc-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  WEB_BIBLE_RPC_HOST_BIN := $(DERIVED_DIR)/bin/web-bible-rpc-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  PARADOX_HOST_BIN := $(DERIVED_DIR)/bin/ems-paradox-$(HOST_BIN_PLATFORM)-$(HOST_BIN_ARCH)$(if $(filter windows,$(HOST_GOOS)),.exe,)
  ifeq ($(filter $(HOST_BIN),$(BIBLE_SIDECAR_BINS)),)
    BIBLE_SIDECAR_BINS += $(HOST_BIN)
    $(HOST_BIN): GOOS_T := $(HOST_GOOS)
    $(HOST_BIN): GOARCH_T := $(HOST_GOARCH)
  endif
  ifeq ($(filter $(MEDIA_WATCHER_HOST_BIN),$(MEDIA_WATCHER_BINS)),)
    MEDIA_WATCHER_BINS += $(MEDIA_WATCHER_HOST_BIN)
    $(MEDIA_WATCHER_HOST_BIN): GOOS_T := $(HOST_GOOS)
    $(MEDIA_WATCHER_HOST_BIN): GOARCH_T := $(HOST_GOARCH)
  endif
  ifeq ($(filter $(REMOTE_RPC_HOST_BIN),$(REMOTE_RPC_BINS)),)
    REMOTE_RPC_BINS += $(REMOTE_RPC_HOST_BIN)
    $(REMOTE_RPC_HOST_BIN): GOOS_T := $(HOST_GOOS)
    $(REMOTE_RPC_HOST_BIN): GOARCH_T := $(HOST_GOARCH)
  endif
  ifeq ($(filter $(SONGS_HOST_BIN),$(SONGS_SIDECAR_BINS)),)
    SONGS_SIDECAR_BINS += $(SONGS_HOST_BIN)
    $(SONGS_HOST_BIN): GOOS_T := $(HOST_GOOS)
    $(SONGS_HOST_BIN): GOARCH_T := $(HOST_GOARCH)
  endif
  ifeq ($(filter $(PARADOX_HOST_BIN),$(PARADOX_HELPER_BINS)),)
    PARADOX_HELPER_BINS += $(PARADOX_HOST_BIN)
    $(PARADOX_HOST_BIN): PARADOX_OS_T := $(if $(filter windows,$(HOST_GOOS)),win64,$(HOST_GOOS))
    $(PARADOX_HOST_BIN): PARADOX_CPU_T := $(if $(filter amd64,$(HOST_GOARCH)),x86_64,$(if $(filter arm64,$(HOST_GOARCH)),aarch64,$(HOST_GOARCH)))
  endif
  ifeq ($(filter $(MEDIA_LIBRARY_RPC_HOST_BIN),$(MEDIA_LIBRARY_RPC_BINS)),)
    MEDIA_LIBRARY_RPC_BINS += $(MEDIA_LIBRARY_RPC_HOST_BIN)
    $(MEDIA_LIBRARY_RPC_HOST_BIN): GOOS_T := $(HOST_GOOS)
    $(MEDIA_LIBRARY_RPC_HOST_BIN): GOARCH_T := $(HOST_GOARCH)
  endif
  ifeq ($(filter $(PPTX_THUMBNAIL_RPC_HOST_BIN),$(PPTX_THUMBNAIL_RPC_BINS)),)
    PPTX_THUMBNAIL_RPC_BINS += $(PPTX_THUMBNAIL_RPC_HOST_BIN)
    $(PPTX_THUMBNAIL_RPC_HOST_BIN): RUST_TARGET_T := $(if $(filter windows,$(HOST_GOOS)),$(if $(filter arm64,$(HOST_GOARCH)),aarch64-pc-windows-msvc,x86_64-pc-windows-gnu),$(if $(filter arm64,$(HOST_GOARCH)),aarch64-unknown-linux-gnu,x86_64-unknown-linux-gnu))
    $(PPTX_THUMBNAIL_RPC_HOST_BIN): RUST_BIN_NAME_T := pptx-thumbnail-rpc$(if $(filter windows,$(HOST_GOOS)),.exe,)
    $(PPTX_THUMBNAIL_RPC_HOST_BIN): RUST_IS_WIN_T := $(if $(filter windows,$(HOST_GOOS)),1,0)
  endif
  ifeq ($(filter $(WEB_BIBLE_RPC_HOST_BIN),$(WEB_BIBLE_RPC_BINS)),)
    WEB_BIBLE_RPC_BINS += $(WEB_BIBLE_RPC_HOST_BIN)
    $(WEB_BIBLE_RPC_HOST_BIN) $(subst web-bible-rpc,auth-rpc,$(WEB_BIBLE_RPC_HOST_BIN)): SIDECAR_RID := $(subst darwin,osx,$(subst win32,win,$(HOST_BIN_PLATFORM)))-$(HOST_BIN_ARCH)
  endif
endif

ifeq ($(WINDOWS), 1)
  DEV_BIBLE_SIDECAR_BINS := $(DERIVED_DIR)/bin/bible-rpc-win32-x64.exe
  DEV_MEDIA_WATCHER_BINS := $(DERIVED_DIR)/bin/media-watcher-win32-x64.exe
  DEV_MEDIA_LIBRARY_RPC_BINS := $(DERIVED_DIR)/bin/media-library-rpc-win32-x64.exe
  DEV_SONGS_SIDECAR_BINS := $(DERIVED_DIR)/bin/songs-rpc-win32-x64.exe
  DEV_REMOTE_RPC_BINS := $(DERIVED_DIR)/bin/remote-rpc-win32-x64.exe
  DEV_PPTX_THUMBNAIL_RPC_BINS := $(DERIVED_DIR)/bin/pptx-thumbnail-rpc-win32-x64.exe
  DEV_WEB_BIBLE_RPC_BINS := $(DERIVED_DIR)/bin/web-bible-rpc-win32-x64.exe
  DEV_PARADOX_HELPER_BINS := $(DERIVED_DIR)/bin/ems-paradox-win32-x64.exe
else
  DEV_BIBLE_SIDECAR_BINS := $(HOST_BIN)
  DEV_MEDIA_WATCHER_BINS := $(MEDIA_WATCHER_HOST_BIN)
  DEV_MEDIA_LIBRARY_RPC_BINS := $(MEDIA_LIBRARY_RPC_HOST_BIN)
  DEV_SONGS_SIDECAR_BINS := $(SONGS_HOST_BIN)
  DEV_REMOTE_RPC_BINS := $(REMOTE_RPC_HOST_BIN)
  DEV_PPTX_THUMBNAIL_RPC_BINS := $(PPTX_THUMBNAIL_RPC_HOST_BIN)
  DEV_WEB_BIBLE_RPC_BINS := $(WEB_BIBLE_RPC_HOST_BIN)
  DEV_PARADOX_HELPER_BINS := $(PARADOX_HOST_BIN)
endif

AUTH_RPC_BINS := $(subst web-bible-rpc,auth-rpc,$(WEB_BIBLE_RPC_BINS))
DEV_AUTH_RPC_BINS := $(subst web-bible-rpc,auth-rpc,$(DEV_WEB_BIBLE_RPC_BINS))

# Corresponding destination files in derived directory.
# Maps "./src/path/file.ext" to "derived/src/path/file.ext"
IMAGE_DEST := $(patsubst ./%,$(DERIVED_DIR)/%,$(IMAGE_SRC))
DERIVED_RESOURCES = $(IMAGE_DEST) # Includes all copied binary/static resources
SONG_MODEL_MANIFEST = $(SONGS_RPC_ROOT)/internal/embedding/assets.json
SONG_MODEL_FILES = models/model_int8.onnx models/tokenizer.json models/LICENSE
APP_RESOURCES = $(SONG_MODEL_FILES) $(CSS_MIN_MAP) js-minify $(HTML_PROD_FILES) $(DERIVED_RESOURCES) $(BIBLE_SIDECAR_BINS) $(WEB_BIBLE_RPC_BINS) $(AUTH_RPC_BINS) $(MEDIA_WATCHER_BINS) $(MEDIA_LIBRARY_RPC_BINS) $(REMOTE_RPC_BINS) $(SONGS_SIDECAR_BINS) $(PPTX_THUMBNAIL_RPC_BINS) $(PARADOX_HELPER_BINS) $(ATEM_RPC_OUT) $(GNOME_VIDEO_POSTER_OUT) $(WINDOWS_VIDEO_POSTER_OUT)
APP_DEV_RESOURCES = $(SONG_MODEL_FILES) $(CSS_MIN_MAP) js-minify $(HTML_PROD_FILES) $(DERIVED_RESOURCES) $(DEV_BIBLE_SIDECAR_BINS) $(DEV_WEB_BIBLE_RPC_BINS) $(DEV_AUTH_RPC_BINS) $(DEV_MEDIA_WATCHER_BINS) $(DEV_MEDIA_LIBRARY_RPC_BINS) $(DEV_REMOTE_RPC_BINS) $(DEV_SONGS_SIDECAR_BINS) $(DEV_PPTX_THUMBNAIL_RPC_BINS) $(DEV_PARADOX_HELPER_BINS) $(ATEM_RPC_OUT) $(GNOME_VIDEO_POSTER_OUT) $(WINDOWS_VIDEO_POSTER_OUT)
BIBLE_RESOURCES = $(BIBLE_DB_OUT) $(BIBLE_CACHE_OUT)

ifeq ($(NO_COLOR), 1)
  COLOR_GREEN =
  COLOR_BLUE =
  COLOR_YELLOW =
  COLOR_RED =
  COLOR_RESET =
  TICK = [OK]
else
  COLOR_GREEN = \033[0;32m
  COLOR_BLUE = \033[0;34m
  COLOR_YELLOW = \033[1;33m
  COLOR_RED = \033[0;31m
  COLOR_RESET = \033[0m
  TICK = ✓
endif

# Corresponding prod HTML files in derived directory
HTML_PROD_FILES := $(patsubst %.html,$(DERIVED_DIR)/%.prod.html,$(HTML_FILES))

# Corresponding minified files in derived directory
MINIFIED_JS_FILES := $(patsubst %.js,$(DERIVED_DIR)/%.min.js,$(patsubst %.mjs,$(DERIVED_DIR)/%.min.mjs,$(JS_FILES))) $(APP_BUNDLE_OUT) $(MAIN_BUNDLE_OUT) $(WORKER_BUNDLE_OUT)

# Default target
all: app bible
	@echo "$(COLOR_GREEN)$(TICK) Build complete!$(COLOR_RESET)"

all-paid: app bible-paid
	@echo "$(COLOR_GREEN)$(TICK) Paid build complete!$(COLOR_RESET)"

dev: app-dev bible
	@echo "$(COLOR_GREEN)$(TICK) Development build complete!$(COLOR_RESET)"

dev-paid: app-dev bible-paid
	@echo "$(COLOR_GREEN)$(TICK) Paid development build complete!$(COLOR_RESET)"

app: check-deps $(DERIVED_DIR)/windows-installer.json aero-peek-helper $(APP_RESOURCES)
	@echo "$(COLOR_GREEN)$(TICK) Built source artifacts$(COLOR_RESET)"

app-dev: check-deps $(DERIVED_DIR) $(APP_DEV_RESOURCES)
	@echo "$(COLOR_GREEN)$(TICK) Built development source artifacts$(COLOR_RESET)"

bible: check-deps $(DERIVED_DIR) $(BIBLE_RESOURCES)
	@echo "$(COLOR_GREEN)$(TICK) Built public Bible assets$(COLOR_RESET)"

bible-paid: check-deps $(DERIVED_DIR) $(BIBLE_RESOURCES)
	@echo "$(COLOR_GREEN)$(TICK) Built paid Bible assets$(COLOR_RESET)"

# Ensure derived directory exists
$(DERIVED_DIR):
	@$(MKDIR) $(DERIVED_DIR)

# --- Pattern Rules for Copying Images (FIXED) ---

# This rule explicitly handles the copying for SVG, PNG, and ICO files
# by creating a pattern rule for each suffix. This avoids the shell
# complexity of the previous general rule and is more robust.

# Rule for SVG files
$(DERIVED_DIR)/%.svg: %.svg | $(DERIVED_DIR)
	@echo "$(COLOR_BLUE)Preparing directory for $@...$(COLOR_RESET)"
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Copying $< → $@$(COLOR_RESET)"
	@cp "$<" "$@"
	@echo "$(COLOR_GREEN)$(TICK) Copied $@$(COLOR_RESET)"

# Rule for PNG files
$(DERIVED_DIR)/%.png: %.png | $(DERIVED_DIR)
	@echo "$(COLOR_BLUE)Preparing directory for $@...$(COLOR_RESET)"
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Copying $< → $@$(COLOR_RESET)"
	@cp "$<" "$@"
	@echo "$(COLOR_GREEN)$(TICK) Copied $@$(COLOR_RESET)"

# Rule for ICO files
$(DERIVED_DIR)/%.ico: %.ico | $(DERIVED_DIR)
	@echo "$(COLOR_BLUE)Preparing directory for $@...$(COLOR_RESET)"
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Copying $< → $@$(COLOR_RESET)"
	@cp "$<" "$@"
	@echo "$(COLOR_GREEN)$(TICK) Copied $@$(COLOR_RESET)"

# --- Bible RPC Go sidecar (built directly by Make) ---
#
# One recipe builds every requested sidecar binary. Each target carries its own
# GOOS_T/GOARCH_T (set above). The binary depends only on Go source, so an
# edition switch never rebuilds it — only a Go source change does.
$(BIBLE_SIDECAR_BINS): $(BIBLE_RPC_GO_SOURCES) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@echo "$(COLOR_YELLOW)Building Bible RPC sidecar $(GOOS_T)/$(GOARCH_T) -> $@$(COLOR_RESET)"
	@powershell -NoProfile -c "$$env:CGO_ENABLED='0'; $$env:GOOS='$(GOOS_T)'; $$env:GOARCH='$(GOARCH_T)'; $$env:GOAMD64='$(GOAMD64_BASELINE)'; & '$(GO)' build -C '$(BIBLE_RPC_ROOT)' -trimpath -ldflags '-s -w' -o '$(CURDIR)/$@' '.'"
else
	@mkdir -p $(dir $@)
	@echo "$(COLOR_YELLOW)Building Bible RPC sidecar $(GOOS_T)/$(GOARCH_T) -> $@$(COLOR_RESET)"
	@CGO_ENABLED=0 GOOS=$(GOOS_T) GOARCH=$(GOARCH_T) GOAMD64=$(GOAMD64_BASELINE) "$(GO)" build -C "$(BIBLE_RPC_ROOT)" -trimpath -ldflags "-s -w" -o "$(CURDIR)/$@" .
	@[ "$(GOOS_T)" = "windows" ] || chmod 755 "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# --- Media watcher Go sidecar (built directly by Make) ---
$(MEDIA_WATCHER_BINS): $(MEDIA_WATCHER_GO_SOURCES) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@echo "$(COLOR_YELLOW)Building media watcher sidecar $(GOOS_T)/$(GOARCH_T) -> $@$(COLOR_RESET)"
	@powershell -NoProfile -c "$$env:CGO_ENABLED='0'; $$env:GOOS='$(GOOS_T)'; $$env:GOARCH='$(GOARCH_T)'; $$env:GOAMD64='$(GOAMD64_BASELINE)'; & '$(GO)' build -C '$(MEDIA_WATCHER_ROOT)' -trimpath -ldflags '-s -w' -o '$(CURDIR)/$@' '.'"
else
	@mkdir -p $(dir $@)
	@echo "$(COLOR_YELLOW)Building media watcher sidecar $(GOOS_T)/$(GOARCH_T) -> $@$(COLOR_RESET)"
	@CGO_ENABLED=0 GOOS=$(GOOS_T) GOARCH=$(GOARCH_T) GOAMD64=$(GOAMD64_BASELINE) "$(GO)" build -C "$(MEDIA_WATCHER_ROOT)" -trimpath -ldflags "-s -w" -o "$(CURDIR)/$@" .
	@[ "$(GOOS_T)" = "windows" ] || chmod 755 "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# --- Paradox Free Pascal helper (native + cross-compiled on Linux and Windows) ---
#
# First tries precompiled target RTL/FCL units; if missing, falls back to building
# the required FCL (and, when cross-compiling or missing target PPUs, target RTL)
# units directly from FPC sources (FPC_SOURCE_ROOT or standard fpcsrc locations).
$(PARADOX_HELPER_BINS): $(PARADOX_HELPER_SOURCES) | $(DERIVED_DIR)
	@echo "$(COLOR_YELLOW)Building Paradox helper $(PARADOX_OS_T)/$(PARADOX_CPU_T) -> $@$(COLOR_RESET)"
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -Command "$(strip \
		$$ErrorActionPreference = 'Stop'; \
		$$fpcCmd = Get-Command '$(FPC)' -ErrorAction SilentlyContinue; \
		if (-not $$fpcCmd) { throw 'Free Pascal compiler ($(FPC)) is required to build $@' }; \
		$$fpcExe = $$fpcCmd.Source; \
		$$fpcBinDir = Split-Path -Parent $$fpcExe; \
		$$ErrorActionPreference = 'Continue'; \
		$$pb = ([string]::Join([char]10, (& $$fpcExe -PB 2>&1))).Trim(); \
		$$ver = ([string]::Join([char]10, (& $$fpcExe -iV 2>&1))).Trim(); \
		$$hostOs = ([string]::Join([char]10, (& $$fpcExe -iSO 2>&1))).Trim(); \
		$$hostCpu = ([string]::Join([char]10, (& $$fpcExe -iSP 2>&1))).Trim(); \
		$$ErrorActionPreference = 'Stop'; \
		if ($$pb -and (Test-Path $$pb)) { $$fpcBinDir = Split-Path -Parent $$pb }; \
		$$target = '$(PARADOX_OS_T)'; \
		$$cpu = '$(PARADOX_CPU_T)'; \
		$$out = '$@'; \
		$$null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $$out); \
		$$id = [guid]::NewGuid().ToString('N'); \
		$$units = '$(DERIVED_DIR)/.paradox-units-' + $$target + '-' + $$cpu + '-' + $$id; \
		$$staging = (Split-Path -Parent $$out).Replace('\', '/') + '/.ems-paradox-' + $$id; \
		$$null = New-Item -ItemType Directory -Force -Path $$units, $$staging; \
		$$bin = $$staging + '/' + (Split-Path -Leaf $$out); \
		$$base = @('-vw-', '-O2', '-Xs', ('-T' + $$target), ('-P' + $$cpu), ('-FU' + $$units), ('-Fu' + $$units), ('-Fo' + $$units), '-Fu$(PARADOX_HELPER_VENDOR)'); \
		$$extra = @('$(FPCFLAGS)'.Split([char[]]@([char]32, [char]9), [System.StringSplitOptions]::RemoveEmptyEntries)); \
		if ($$extra.Count -gt 0) { $$base += $$extra }; \
		$$linkArgs = @(); \
		$$lld = $$null; \
		if ($$target -eq 'linux') { \
			foreach ($$pfx in @(($$cpu + '-linux-'), ($$cpu + '-linux-gnu-'))) { \
				$$cand = Join-Path $$fpcBinDir ($$pfx + 'ld.exe'); \
				if (Test-Path $$cand) { $$linkArgs = @(('-FD' + $$fpcBinDir), ('-XP' + $$pfx)); break }; \
				$$gc = Get-Command ($$pfx + 'ld') -ErrorAction SilentlyContinue; \
				if ($$gc) { $$linkArgs = @(('-FD' + (Split-Path -Parent $$gc.Source)), ('-XP' + $$pfx)); break }; \
			}; \
			if ($$linkArgs.Count -eq 0) { \
				foreach ($$lc in @($$env:FPC_LINUX_LINKER, (Get-Command 'ld.lld' -ErrorAction SilentlyContinue).Source, ($$env:ProgramFiles + '/LLVM/bin/ld.lld.exe'), ($${env:ProgramFiles(x86)} + '/LLVM/bin/ld.lld.exe'))) { \
					if ($$lc -and (Test-Path $$lc)) { $$lld = $$lc; break }; \
				}; \
				if (-not $$lld -and $$env:ProgramFiles) { \
					$$vs = @(Get-ChildItem -Path ($$env:ProgramFiles + '/Microsoft Visual Studio/*/*/VC/Tools/Llvm/x64/bin/ld.lld.exe') -ErrorAction SilentlyContinue); \
					if ($$vs.Count -gt 0) { $$lld = $$vs[0].FullName }; \
				}; \
			}; \
		}; \
		function Invoke-Fpc([string[]]$$a) { \
			$$prev = $$ErrorActionPreference; \
			$$ErrorActionPreference = 'Continue'; \
			$$script:lastOut = [string]::Join([char]10, (& $$fpcExe @a 2>&1)); \
			$$code = $$LASTEXITCODE; \
			$$ErrorActionPreference = $$prev; \
			return ($$code -eq 0); \
		}; \
		function Invoke-Program([string[]]$$opts) { \
			if ($$target -eq 'linux' -and $$linkArgs.Count -eq 0 -and $$lld) { \
				if (-not (Invoke-Fpc ($$opts + @('-s', ('-FE' + $$units), ('-o' + $$bin), '$(PARADOX_HELPER_MAIN)')))) { return $$false }; \
				$$resFiles = @(Get-ChildItem -Path $$units -Filter 'link*.res'); \
				if ($$resFiles.Count -eq 0) { $$script:lastOut = 'Missing FPC link.res'; return $$false }; \
				$$res = $$resFiles[0].FullName; \
				Set-Content -NoNewline -Path $$res -Value ((Get-Content -Raw $$res).Replace('\', '/')); \
				$$emul = if ($$cpu -eq 'aarch64') { 'aarch64linux' } else { 'elf_x86_64' }; \
				$$prev = $$ErrorActionPreference; \
				$$ErrorActionPreference = 'Continue'; \
				$$script:lastOut = [string]::Join([char]10, (& $$lld -m $$emul -s -o $$bin -T $$res -e _start 2>&1)); \
				$$code = $$LASTEXITCODE; \
				$$ErrorActionPreference = $$prev; \
				return ($$code -eq 0); \
			}; \
			return (Invoke-Fpc ($$opts + $$linkArgs + @(('-o' + $$bin), '$(PARADOX_HELPER_MAIN)'))); \
		}; \
		try { \
			$$ok = Invoke-Program $$base; \
			if (-not $$ok) { \
				$$fpcRoot = Split-Path -Parent (Split-Path -Parent $$fpcBinDir); \
				$$fpcParent = if ($$fpcRoot) { Split-Path -Parent $$fpcRoot } else { '' }; \
				$$root = $$null; \
				foreach ($$c in @('$(FPC_SOURCE_ROOT)', $$env:FPC_SOURCE_ROOT, ($$fpcRoot + '/source'), ($$fpcRoot + '/fpcsrc'), ($$fpcParent + '/fpcsrc'), ('C:/FPC/' + $$ver + '/source'), ('C:/lazarus/fpc/' + $$ver + '/source'), ($$env:LOCALAPPDATA + '/Programs/Lazarus/fpc/' + $$ver + '/source'), ($$env:USERPROFILE + '/fpcupdeluxe/fpcsrc'))) { \
					if ($$c -and (Test-Path ($$c + '/rtl')) -and (Test-Path ($$c + '/packages'))) { $$root = $$c.Replace('\', '/'); break }; \
				}; \
				if (-not $$root) { throw ($$script:lastOut + [char]10 + 'FPC target units or sources (set FPC_SOURCE_ROOT) not found for ' + $$target + '/' + $$cpu) }; \
				$$pkgs = @('fcl-base/src', 'fcl-db/src/base', 'fcl-db/src/dbase', 'rtl-objpas/src/inc', 'rtl-extra/src/inc'); \
				if ($$target -eq $$hostOs -and $$cpu -eq $$hostCpu) { \
					$$sameOpts = @() + $$base; \
					foreach ($$p in $$pkgs) { $$d = $$root + '/packages/' + $$p; $$sameOpts += ('-Fu' + $$d), ('-Fi' + $$d) }; \
					$$ok = Invoke-Program $$sameOpts; \
				}; \
				if (-not $$ok) { \
					Remove-Item -Force -ErrorAction SilentlyContinue ($$units + '/*'); \
					if ($$target -eq 'linux' -and $$linkArgs.Count -eq 0 -and -not $$lld -and $$extra.Count -eq 0) { \
						throw ('Cross-compiling Linux helper on Windows requires ' + $$cpu + '-linux-ld, ' + $$cpu + '-linux-gnu-ld, or ld.lld (e.g. winget install LLVM.LLVM)') \
					}; \
					$$crossOpts = @('-n', '-Sg') + $$base; \
					if ($$target -eq 'win64') { \
						$$rtlDirs = @('win64', 'win', 'inc', $$cpu, 'win/wininc', 'objpas', 'objpas/classes', 'objpas/sysutils', 'charmaps'); \
						$$pkgDirs = $$pkgs + @('rtl-objpas/src/win'); \
					} else { \
						$$rtlDirs = @('linux', 'unix', 'inc', $$cpu, ('linux/' + $$cpu), 'objpas', 'objpas/classes', 'objpas/sysutils', 'charmaps'); \
						$$pkgDirs = $$pkgs + @('rtl-objpas/src/common', 'rtl-extra/src/unix', 'rtl-extra/src/linux'); \
					}; \
					foreach ($$r in $$rtlDirs) { $$d = $$root + '/rtl/' + $$r; $$crossOpts += ('-Fu' + $$d), ('-Fi' + $$d) }; \
					foreach ($$p in $$pkgDirs) { $$d = $$root + '/packages/' + $$p; $$crossOpts += ('-Fu' + $$d), ('-Fi' + $$d) }; \
					if ($$target -eq 'win64') { \
						if (-not (Invoke-Fpc ($$crossOpts + @('-Us', ($$root + '/rtl/win64/system.pp'))))) { throw $$script:lastOut }; \
					} else { \
						if (-not (Invoke-Fpc ($$crossOpts + @('-Us', ($$root + '/rtl/linux/system.pp'))))) { throw $$script:lastOut }; \
						$$abi = $$units + '/abitag.pas'; \
						Set-Content -NoNewline -Path $$abi -Value 'unit abitag; interface const Note: array[0..7] of LongWord = (4, 16, 1, 5590599, 0, 2, 4, 0); public name ''__abitag''; implementation end.'; \
						if (-not (Invoke-Fpc ($$crossOpts + @($$abi)))) { throw $$script:lastOut }; \
						if (-not (Invoke-Fpc ($$crossOpts + @(($$root + '/rtl/linux/si_prc.pp'))))) { throw $$script:lastOut }; \
					}; \
					if (-not (Invoke-Program $$crossOpts)) { throw $$script:lastOut }; \
				}; \
			}; \
			Move-Item -Force $$bin $$out; \
		} finally { \
			Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $$units, $$staging; \
		})"
else
	@set -eu; \
		if ! command -v "$(FPC)" >/dev/null 2>&1 && [ ! -x "$(FPC)" ]; then \
			echo "$(COLOR_RED)Error: Free Pascal compiler '$(FPC)' is required to build $@$(COLOR_RESET)" >&2; \
			exit 1; \
		fi; \
		mkdir -p "$(dir $@)"; \
		target="$(PARADOX_OS_T)"; \
		cpu="$(PARADOX_CPU_T)"; \
		units=$$(mktemp -d "$(DERIVED_DIR)/.paradox-units-$${target}-$${cpu}.XXXXXX"); \
		staging=$$(mktemp -d "$(dir $@).ems-paradox.XXXXXX"); \
		trap 'rm -rf "$$units" "$$staging"' EXIT; \
		bin="$$staging/$(notdir $@)"; \
		err_log="$$units/fpc.log"; \
		host_os=$$("$(FPC)" -iSO 2>/dev/null | tr -d '\r\n'); \
		host_cpu=$$("$(FPC)" -iSP 2>/dev/null | tr -d '\r\n'); \
		base_flags="-vw- -O2 -Xs -T$$target -P$$cpu -FU$$units -Fu$$units -Fo$$units -Fu$(PARADOX_HELPER_VENDOR) $(FPCFLAGS)"; \
		link_flags=""; \
		lld_bin=""; \
		if [ "$$target" = "linux" ] && [ "$$cpu" != "$$host_cpu" ]; then \
			if command -v "$${cpu}-linux-gnu-ld" >/dev/null 2>&1; then \
				link_flags="-XP$${cpu}-linux-gnu-"; \
			elif command -v "$${cpu}-linux-ld" >/dev/null 2>&1; then \
				link_flags="-XP$${cpu}-linux-"; \
			elif command -v ld.lld >/dev/null 2>&1; then \
				lld_bin=$$(command -v ld.lld); \
			fi; \
		fi; \
		build_prog() { \
			if [ -n "$$lld_bin" ]; then \
				"$(FPC)" $$1 -s "-FE$$units" "-o$$bin" "$(PARADOX_HELPER_MAIN)" >"$$err_log" 2>&1 || return 1; \
				res=$$(ls "$$units"/link*.res 2>/dev/null | head -n 1); \
				[ -n "$$res" ] || { echo "Missing FPC link.res" >"$$err_log"; return 1; }; \
				emul="elf_x86_64"; [ "$$cpu" = "aarch64" ] && emul="aarch64linux"; \
				"$$lld_bin" -m "$$emul" -s -o "$$bin" -T "$$res" -e _start >"$$err_log" 2>&1 || return 1; \
			else \
				"$(FPC)" $$1 $$link_flags "-o$$bin" "$(PARADOX_HELPER_MAIN)" >"$$err_log" 2>&1 || return 1; \
			fi; \
		}; \
		if ! build_prog "$$base_flags"; then \
			ver=$$("$(FPC)" -iV 2>/dev/null | tr -d '\r\n'); \
			ppc_bin=$$("$(FPC)" -PB 2>/dev/null | tr -d '\r\n'); \
			ppc_root=""; \
			if [ -n "$$ppc_bin" ] && [ -e "$$ppc_bin" ]; then \
				ppc_root=$$(cd "$$(dirname "$$ppc_bin")/../.." 2>/dev/null && pwd || true); \
			fi; \
			root=""; \
			for cand in "$(FPC_SOURCE_ROOT)" "/usr/share/fpcsrc/$$ver" "/usr/share/fpcsrc" "/usr/lib/fpc/$$ver/source" "$$ppc_root/source" "$$ppc_root/fpcsrc"; do \
				if [ -n "$$cand" ] && [ -d "$$cand/rtl" ] && [ -d "$$cand/packages" ]; then \
					root="$$cand"; \
					break; \
				fi; \
			done; \
			if [ -z "$$root" ]; then \
				cat "$$err_log" >&2; \
				echo "$(COLOR_RED)Error: FPC target units or sources (set FPC_SOURCE_ROOT) not found for $$target/$$cpu$(COLOR_RESET)" >&2; \
				exit 1; \
			fi; \
			pkg_Flags=""; \
			for p in fcl-base/src fcl-db/src/base fcl-db/src/dbase rtl-objpas/src/inc rtl-extra/src/inc; do \
				pkg_Flags="$$pkg_Flags -Fu$$root/packages/$$p -Fi$$root/packages/$$p"; \
			done; \
			built=0; \
			if [ "$$target" = "$$host_os" ] && [ "$$cpu" = "$$host_cpu" ]; then \
				if build_prog "$$base_flags $$pkg_Flags"; then built=1; fi; \
			fi; \
			if [ "$$built" -eq 0 ]; then \
				rm -f "$$units"/*.ppu "$$units"/*.o "$$units"/link*.res; \
				cross_flags="-n -Sg $$base_flags"; \
				if [ "$$target" = "win64" ]; then \
					for r in win64 win inc "$$cpu" win/wininc objpas objpas/classes objpas/sysutils charmaps; do \
						cross_flags="$$cross_flags -Fu$$root/rtl/$$r -Fi$$root/rtl/$$r"; \
					done; \
					cross_flags="$$cross_flags $$pkg_Flags -Fu$$root/packages/rtl-objpas/src/win -Fi$$root/packages/rtl-objpas/src/win"; \
					"$(FPC)" $$cross_flags -Us "$$root/rtl/win64/system.pp" >"$$err_log" 2>&1 || { cat "$$err_log" >&2; exit 1; }; \
				else \
					for r in linux unix inc "$$cpu" "linux/$$cpu" objpas objpas/classes objpas/sysutils charmaps; do \
						cross_flags="$$cross_flags -Fu$$root/rtl/$$r -Fi$$root/rtl/$$r"; \
					done; \
					cross_flags="$$cross_flags $$pkg_Flags -Fu$$root/packages/rtl-objpas/src/common -Fi$$root/packages/rtl-objpas/src/common -Fu$$root/packages/rtl-extra/src/unix -Fi$$root/packages/rtl-extra/src/unix -Fu$$root/packages/rtl-extra/src/linux -Fi$$root/packages/rtl-extra/src/linux"; \
					"$(FPC)" $$cross_flags -Us "$$root/rtl/linux/system.pp" >"$$err_log" 2>&1 || { cat "$$err_log" >&2; exit 1; }; \
					printf '%s\n' "unit abitag; interface const Note: array[0..7] of LongWord = (4, 16, 1, 5590599, 0, 2, 4, 0); public name '__abitag'; implementation end." > "$$units/abitag.pas"; \
					"$(FPC)" $$cross_flags "$$units/abitag.pas" >"$$err_log" 2>&1 || { cat "$$err_log" >&2; exit 1; }; \
					"$(FPC)" $$cross_flags "$$root/rtl/linux/si_prc.pp" >"$$err_log" 2>&1 || { cat "$$err_log" >&2; exit 1; }; \
				fi; \
				build_prog "$$cross_flags" || { cat "$$err_log" >&2; exit 1; }; \
			fi; \
		fi; \
		[ "$$target" = "win64" ] || chmod 755 "$$bin"; \
		mv -f "$$bin" "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

$(foreach bin,$(SONGS_SIDECAR_BINS),$(eval $(bin): | $(subst songs-rpc-,ems-paradox-,$(bin))))

# --- Mobile remote Go sidecar (built directly by Make) ---
$(REMOTE_RPC_BINS): $(REMOTE_RPC_GO_SOURCES) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@powershell -NoProfile -c "$$env:CGO_ENABLED='0'; $$env:GOOS='$(GOOS_T)'; $$env:GOARCH='$(GOARCH_T)'; $$env:GOAMD64='$(GOAMD64_BASELINE)'; & '$(GO)' build -C '$(REMOTE_RPC_ROOT)' -trimpath -ldflags '-s -w' -o '$(CURDIR)/$@' '.'"
else
	@mkdir -p $(dir $@)
	@CGO_ENABLED=0 GOOS=$(GOOS_T) GOARCH=$(GOARCH_T) GOAMD64=$(GOAMD64_BASELINE) "$(GO)" build -C "$(REMOTE_RPC_ROOT)" -trimpath -ldflags "-s -w" -o "$(CURDIR)/$@" .
	@[ "$(GOOS_T)" = "windows" ] || chmod 755 "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# --- Songs RPC Go sidecar (built directly by Make) ---
$(MEDIA_LIBRARY_RPC_BINS): $(MEDIA_LIBRARY_RPC_GO_SOURCES) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@powershell -NoProfile -c "$$env:CGO_ENABLED='0'; $$env:GOOS='$(GOOS_T)'; $$env:GOARCH='$(GOARCH_T)'; $$env:GOAMD64='$(GOAMD64_BASELINE)'; & '$(GO)' build -C '$(MEDIA_LIBRARY_RPC_ROOT)' -trimpath -ldflags '-s -w' -o '$(CURDIR)/$@' '.'"
else
	@mkdir -p $(dir $@)
	@CGO_ENABLED=0 GOOS=$(GOOS_T) GOARCH=$(GOARCH_T) GOAMD64=$(GOAMD64_BASELINE) "$(GO)" build -C "$(MEDIA_LIBRARY_RPC_ROOT)" -trimpath -ldflags "-s -w" -o "$(CURDIR)/$@" .
	@[ "$(GOOS_T)" = "windows" ] || chmod 755 "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# Read the same pins as the Go sidecar. These lookups run only for missing files.
song_model_field = $(shell $(NODE) -p "const m = require('./$(SONG_MODEL_MANIFEST)'); const asset = m.files['$(@F)']; $(1)")
song_model_url = https://huggingface.co/Xenova/multilingual-e5-small/resolve/$(call song_model_field,m.revision + '/' + asset.path)
song_model_curl = --fail --location --silent --show-error --retry 2 --max-time 900 --max-filesize $(call song_model_field,asset.size) $(song_model_url)
song_model_sha256 = $(if $(shell command -v sha256sum),sha256sum,shasum -a 256)

# Publish only verified downloads. Separate temporary files allow concurrent builds.
models/model_int8.onnx models/tokenizer.json:
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -Command "$(strip \
		$$ErrorActionPreference = 'Stop'; \
		$$tmp = '$@.' + [guid]::NewGuid() + '.part'; \
		try { curl.exe $(song_model_curl) --output $$tmp; \
			if ($$LASTEXITCODE -ne 0) { throw 'Download failed for $@' }; \
			if ((Get-FileHash -Algorithm SHA256 $$tmp).Hash -ne '$(call song_model_field,asset.sha256)') { throw 'Invalid checksum for $@' }; \
			Move-Item -Force $$tmp '$@' \
		} finally { Remove-Item -ErrorAction SilentlyContinue $$tmp })"
else
	@set -eu; tmp=$$(mktemp "$@.XXXXXXXX"); trap 'rm -f "$$tmp"' EXIT; \
		curl $(song_model_curl) --output "$$tmp"; \
		printf '%s  %s\n' '$(call song_model_field,asset.sha256)' "$$tmp" | $(song_model_sha256) --check; \
		chmod 644 "$$tmp"; \
		mv -f "$$tmp" "$@"
endif

# --- Songs RPC Go sidecar (built directly by Make) ---
$(SONGS_SIDECAR_BINS): $(SONGS_RPC_GO_SOURCES) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@echo "$(COLOR_YELLOW)Building Songs RPC sidecar $(GOOS_T)/$(GOARCH_T) -> $@$(COLOR_RESET)"
	@powershell -NoProfile -c "$$env:CGO_ENABLED='0'; $$env:GOOS='$(GOOS_T)'; $$env:GOARCH='$(GOARCH_T)'; $$env:GOAMD64='$(GOAMD64_BASELINE)'; & '$(GO)' build -C '$(SONGS_RPC_ROOT)' -trimpath -ldflags '-s -w' -o '$(CURDIR)/$@' '.'"
else
	@mkdir -p $(dir $@)
	@echo "$(COLOR_YELLOW)Building Songs RPC sidecar $(GOOS_T)/$(GOARCH_T) -> $@$(COLOR_RESET)"
	@CGO_ENABLED=0 GOOS=$(GOOS_T) GOARCH=$(GOARCH_T) GOAMD64=$(GOAMD64_BASELINE) "$(GO)" build -C "$(SONGS_RPC_ROOT)" -trimpath -ldflags "-s -w" -o "$(CURDIR)/$@" .
	@[ "$(GOOS_T)" = "windows" ] || chmod 755 "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# --- PPTX thumbnail Rust sidecar (built directly by Make) ---
$(PPTX_THUMBNAIL_RPC_BINS): $(PPTX_THUMBNAIL_RPC_SOURCES) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@echo "$(COLOR_YELLOW)Building PPTX thumbnail RPC sidecar ($(RUST_TARGET_T)) -> $@$(COLOR_RESET)"
	@powershell -NoProfile -c "$$env:RUSTFLAGS='-C target-cpu=x86-64'; & '$(CARGO)' build --release --manifest-path '$(PPTX_THUMBNAIL_RPC_ROOT)/Cargo.toml' --target x86_64-pc-windows-msvc; Copy-Item -Force '$(PPTX_THUMBNAIL_RPC_ROOT)/target/x86_64-pc-windows-msvc/release/pptx-thumbnail-rpc.exe' '$@'"
else
	@mkdir -p $(dir $@)
	@echo "$(COLOR_YELLOW)Building PPTX thumbnail RPC sidecar ($(RUST_TARGET_T)) -> $@$(COLOR_RESET)"
	@if [ "$(RUST_IS_WIN_T)" = "1" ] && ! command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then \
		echo "$(COLOR_RED)Error: x86_64-w64-mingw32-gcc and Rust target $(RUST_TARGET_T) are required to cross-compile $@$(COLOR_RESET)" >&2; \
		exit 1; \
	fi
	@RUSTFLAGS="-C target-cpu=x86-64" "$(CARGO)" build --release --manifest-path "$(PPTX_THUMBNAIL_RPC_ROOT)/Cargo.toml" --target "$(RUST_TARGET_T)"
	@cp "$(PPTX_THUMBNAIL_RPC_ROOT)/target/$(RUST_TARGET_T)/release/$(RUST_BIN_NAME_T)" "$@"
	@[ "$(RUST_IS_WIN_T)" = "1" ] || chmod 755 "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# Publish one self-contained executable per target. Keep restore files separate
# so a parallel Windows and Linux build cannot overwrite project.assets.json.
dotnet-sdk:
ifeq ($(WINDOWS), 1)
	@"$(DOTNET)" --version
else
	@if ! "$(DOTNET)" --version >/dev/null 2>&1; then \
		echo "$(COLOR_YELLOW)Installing .NET 8 SDK to $(DOTNET_STANDALONE_DIR)$(COLOR_RESET)"; \
		curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 8.0 --install-dir "$(DOTNET_STANDALONE_DIR)"; \
		"$(DOTNET)" --version; \
	fi
endif

$(WEB_BIBLE_RPC_BINS): SIDECAR := web-bible-rpc
$(WEB_BIBLE_RPC_BINS): PROJECT := $(WEB_BIBLE_RPC_PROJECT)
$(WEB_BIBLE_RPC_BINS): $(WEB_BIBLE_RPC_SOURCES)
$(AUTH_RPC_BINS): SIDECAR := auth-rpc
$(AUTH_RPC_BINS): PROJECT := $(AUTH_RPC_PROJECT)
$(AUTH_RPC_BINS): $(AUTH_RPC_SOURCES)
SIDECAR_PUBLISH_DIR = sidecars/$(SIDECAR)/bin/publish/$(SIDECAR_RID)
$(WEB_BIBLE_RPC_BINS) $(AUTH_RPC_BINS): $(KEYRING_SOURCES) | $(DERIVED_DIR) dotnet-sdk
	@echo "$(COLOR_YELLOW)Publishing $(SIDECAR) ($(SIDECAR_RID)) -> $@$(COLOR_RESET)"
	@"$(DOTNET)" publish "$(PROJECT)" -c Release -r $(SIDECAR_RID) --self-contained true \
		-p:BaseIntermediateOutputPath=obj/$(SIDECAR)/$(SIDECAR_RID)/ -p:BaseOutputPath=bin/$(SIDECAR)/$(SIDECAR_RID)/ -o "$(SIDECAR_PUBLISH_DIR)"
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "$$ErrorActionPreference='Stop'; New-Item -ItemType Directory -Force -Path '$(dir $@)' | Out-Null; Move-Item -Force '$(SIDECAR_PUBLISH_DIR)/$(SIDECAR)$(suffix $@)' '$@'"
else
	@mkdir -p "$(dir $@)"
	@mv -f "$(SIDECAR_PUBLISH_DIR)/$(SIDECAR)$(suffix $@)" "$@"
endif
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# Bundle the ATEM JSON-RPC service and all npm dependencies into one portable
# Node script. Electron launches it with ELECTRON_RUN_AS_NODE in production.
$(ATEM_RPC_OUT): $(ATEM_RPC_SOURCE) $(ATEM_RPC_SHIM) package.json yarn.lock | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Bundling ATEM RPC sidecar -> $@$(COLOR_RESET)"
	@$(ESBUILD) "$(ATEM_RPC_SOURCE)" --bundle --platform=node --format=cjs --target=node20 --alias:@julusian/freetype2=./$(ATEM_RPC_SHIM) --outfile="$@"
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

$(GNOME_VIDEO_POSTER_OUT): $(GNOME_VIDEO_POSTER_SRC) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@powershell -NoProfile -c "Copy-Item -Force '$(GNOME_VIDEO_POSTER_SRC)' '$@'"
else
	@mkdir -p $(dir $@)
	@cp "$<" "$@"
	@chmod 755 "$@"
endif

$(WINDOWS_VIDEO_POSTER_OUT): $(WINDOWS_VIDEO_POSTER_SOURCES) | $(DERIVED_DIR) dotnet-sdk
	@echo "$(COLOR_YELLOW)Cross-publishing Windows video poster sidecar -> $@$(COLOR_RESET)"
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@"$(DOTNET)" publish "$(WINDOWS_VIDEO_POSTER_PROJECT)" \
		-c Release \
		-r $(WINDOWS_VIDEO_POSTER_RID) \
		--self-contained true \
		-p:EnableWindowsTargeting=true \
		-o "$(CURDIR)/$(DERIVED_DIR)/bin"
	@test -f "$@"
	@echo "$(COLOR_GREEN)$(TICK) Built $@$(COLOR_RESET)"

# JavaScript files and Go modules do not share fixtures, ports, or databases.
# `make -j test` (what `yarn test` runs) overlaps them. `make test` without -j
# still runs the same targets, one after another.
test: test-js test-go test-rust test-dotnet
	@echo "$(COLOR_GREEN)$(TICK) JavaScript, Go, Rust, and .NET tests passed$(COLOR_RESET)"

test-rust:
	@echo "$(COLOR_YELLOW)Running PPTX thumbnail Rust tests$(COLOR_RESET)"
	@"$(CARGO)" test --manifest-path "$(PPTX_THUMBNAIL_RPC_ROOT)/Cargo.toml"
	@echo "$(COLOR_GREEN)$(TICK) PPTX thumbnail Rust tests passed$(COLOR_RESET)"

test-dotnet: $(DEV_WEB_BIBLE_RPC_BINS) $(DEV_AUTH_RPC_BINS) | dotnet-sdk
	@echo "$(COLOR_YELLOW)Running EMS account and Web Bible .NET tests$(COLOR_RESET)"
	@"$(DOTNET)" test "$(AUTH_RPC_ROOT)/tests/AuthRpc.Tests.fsproj"
	@"$(DOTNET)" test "$(WEB_BIBLE_RPC_ROOT)/tests/WebBibleRpc.Tests.csproj"
	@$(NODE) --test $(AUTH_RPC_ROOT)/tests/*.test.mjs $(WEB_BIBLE_RPC_ROOT)/tests/*.test.mjs

# The integration tests import the Worker, which has its own npm lockfile.
cloud/bible-api/node_modules/altcha-lib/package.json:
	@npm --prefix cloud/bible-api ci --no-audit --no-fund --ignore-scripts

test-js: $(DEV_WEB_BIBLE_RPC_BINS) $(DEV_AUTH_RPC_BINS) cloud/bible-api/node_modules/altcha-lib/package.json
	@echo "$(COLOR_YELLOW)Running JavaScript tests$(COLOR_RESET)"
	@$(NODE) --test tests/*.test.mjs
	@echo "$(COLOR_GREEN)$(TICK) JavaScript tests passed$(COLOR_RESET)"

test-go: test-go-songs test-go-bible test-go-media-library test-go-media-watcher test-go-remote

define go-test
@echo "$(COLOR_YELLOW)Running $(1) tests$(COLOR_RESET)"
@CGO_ENABLED=0 "$(GO)" test -C "$(2)" ./... -count=1
@echo "$(COLOR_GREEN)$(TICK) $(1) tests passed$(COLOR_RESET)"
endef

test-go-songs: $(SONG_MODEL_FILES)
	$(call go-test,Songs RPC,$(SONGS_RPC_ROOT))

test-go-bible:
	$(call go-test,Bible RPC,$(BIBLE_RPC_ROOT))

test-go-media-library:
	$(call go-test,media library RPC,$(MEDIA_LIBRARY_RPC_ROOT))

test-go-media-watcher:
	$(call go-test,media watcher,$(MEDIA_WATCHER_ROOT))

test-go-remote:
	$(call go-test,mobile remote RPC,$(REMOTE_RPC_ROOT))

test-songs-import:
	@echo "$(COLOR_YELLOW)Running song import fixture tests$(COLOR_RESET)"
	@CGO_ENABLED=0 "$(GO)" test -C "$(SONGS_RPC_ROOT)" ./internal/songimport/ -count=1
	@echo "$(COLOR_GREEN)$(TICK) Song import tests passed$(COLOR_RESET)"

# --- Bible database ---
#
# The database is rebuilt only when its source inputs change or when the edition
# changes. $(BIBLE_EDITION_RECORD) holds the last-built edition; its mtime moves
# only on an actual public<->paid switch, which is what forces a rebuild then.
# FORCE is an always-out-of-date prerequisite so the record is re-evaluated every
# run, but it is only rewritten (mtime bumped) when the edition actually changes.
FORCE:

$(BIBLE_EDITION_RECORD): FORCE | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@powershell -NoProfile -c "if (-not (Test-Path '$@') -or ((Get-Content -Raw '$@') -ne '$(BIBLE_EDITION)')) { Set-Content -NoNewline -Path '$@' -Value '$(BIBLE_EDITION)' }"
else
	@mkdir -p $(dir $@)
	@printf '%s' "$(BIBLE_EDITION)" | cmp -s - "$@" 2>/dev/null || printf '%s' "$(BIBLE_EDITION)" > "$@"
endif

$(BIBLE_DB_OUT): $(BIBLE_DB_DEPS) $(BIBLE_EDITION_RECORD) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Staging $(BIBLE_EDITION) Bible sources -> $@$(COLOR_RESET)"
	@BIBLE_PRIVATE_ROOT="$(BIBLE_PRIVATE_ROOT)" $(NODE) "$(BIBLE_RPC_ASSET_BUILDER)" $(BIBLE_EDITION) "$(DERIVED_DIR)"
	@echo "$(COLOR_GREEN)$(TICK) Staged $(BIBLE_EDITION) Bible sources$(COLOR_RESET)"

$(BIBLE_CACHE_OUT): $(BIBLE_DB_OUT) $(DEV_BIBLE_SIDECAR_BINS)
	@echo "$(COLOR_YELLOW)Prebuilding $(BIBLE_EDITION) Bible search cache -> $@$(COLOR_RESET)"
	@BIBLE_PRIVATE_ROOT="$(BIBLE_PRIVATE_ROOT)" $(NODE) "$(BIBLE_RPC_ASSET_BUILDER)" $(BIBLE_EDITION) "$(DERIVED_DIR)"
	@"$(firstword $(DEV_BIBLE_SIDECAR_BINS))" --bundle-dir "$(DERIVED_DIR)/bible" --user-sources-dir "$(DERIVED_DIR)/bible/no-user-sources" --cache-dir "$(DERIVED_DIR)/bible" --prepare-only
	@$(NODE) "$(BIBLE_RPC_BUNDLE_FINALIZER)" "$(DERIVED_DIR)/bible"
	@echo "$(COLOR_GREEN)$(TICK) Prebuilt $(BIBLE_EDITION) Bible search cache$(COLOR_RESET)"

# Rule: Check dependencies
check-deps:
	@echo "$(COLOR_BLUE)Checking dependencies...$(COLOR_RESET)"
	@command -v node >/dev/null 2>&1 || { echo "$(COLOR_RED)Error: node is required$(COLOR_RESET)" >&2; exit 1; }
	@test -f node_modules/terser/bin/terser || { echo "$(COLOR_RED)Error: terser not found in node_modules. Run: yarn install$(COLOR_RESET)" >&2; exit 1; }
	@test -f node_modules/esbuild/bin/esbuild || { echo "$(COLOR_RED)Error: esbuild not found in node_modules. Run: yarn install$(COLOR_RESET)" >&2; exit 1; }
	@test -f node_modules/html-minifier-terser/cli.js || { echo "$(COLOR_RED)Error: html-minifier-terser not found in node_modules. Run: yarn install$(COLOR_RESET)" >&2; exit 1; }
	@test -f node_modules/csso/package.json || { echo "$(COLOR_RED)Error: csso module required. Run: yarn install$(COLOR_RESET)" >&2; exit 1; }
	@command -v sqlite3 >/dev/null 2>&1 || { echo "$(COLOR_RED)Error: sqlite3 is required$(COLOR_RESET)" >&2; exit 1; }
	@"$(DOTNET)" --version >/dev/null 2>&1 || test -x "$(DOTNET_STANDALONE)" || command -v curl >/dev/null 2>&1 || { echo "$(COLOR_RED)Error: .NET 8 SDK is required to publish the Web Bible and Windows video poster sidecars$(COLOR_RESET)" >&2; exit 1; }
	@$(NODE) -e "const {spawnSync}=require('node:child_process'); const m=String(spawnSync(process.argv[1]||'go',['version'],{encoding:'utf8'}).stdout||'').match(/go(\\d+)\\.(\\d+)/); process.exit(m&&(Number(m[1])>1||Number(m[2])>=27)?0:1);" "$(GO)" || { echo "$(COLOR_RED)Error: configured Go command '$(GO)' must be version 1.27+$(COLOR_RESET)" >&2; exit 1; }
	@command -v "$(CARGO)" >/dev/null 2>&1 || { echo "$(COLOR_RED)Error: Rust cargo ('$(CARGO)') is required$(COLOR_RESET)" >&2; exit 1; }

# Rule: Generate CSS source map
$(CSS_MIN_MAP): $(CSS_SRC)
	@echo "$(COLOR_BLUE)Generating CSS source map...$(COLOR_RESET)"
	@$(NODE) -e "const csso = require('csso'); const fs = require('fs'); const css = fs.readFileSync('$(CSS_SRC)', 'utf8'); const result = csso.minify(css, { sourceMap: true, filename: '$(CSS_SRC)' }); fs.writeFileSync('$(CSS_MIN_MAP)', result.map.toString());"

# Pattern rule: build .prod.html
ifeq ($(WINDOWS), 1)
  $(DERIVED_DIR)/%.prod.html: %.html $(CSS_SRC) $(CSS_MIN_MAP) $(HTML_BUILD_SCRIPT) package.json
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@echo "$(COLOR_BLUE)Building production HTML for $< with pruned inlined CSS...$(COLOR_RESET)"
	@$(NODE) build-scripts/inline-pruned-css.cjs --html "$<" --css "$(CSS_SRC)" --out "$@"
	@echo "$(COLOR_GREEN)$(TICK) Created $@$(COLOR_RESET)"
else
  $(DERIVED_DIR)/%.prod.html: %.html $(CSS_SRC) $(CSS_MIN_MAP) $(HTML_BUILD_SCRIPT) package.json
	@mkdir -p $(dir $@)
	@echo "$(COLOR_BLUE)Building production HTML for $< with pruned inlined CSS...$(COLOR_RESET)"
	@$(NODE) build-scripts/inline-pruned-css.cjs --html "$<" --css "$(CSS_SRC)" --out "$@"
	@echo "$(COLOR_GREEN)$(TICK) Created $@$(COLOR_RESET)"
endif

# Rule: Minify all JS/MJS files
js-minify: $(MINIFIED_JS_FILES)
	@echo "$(COLOR_GREEN)$(TICK) Minified all JS/MJS files$(COLOR_RESET)"

# Pattern rule to minify .js files
$(APP_BUNDLE_OUT): src/shared/app-local-url.mjs src/shared/install-app-local-url-bridge.mjs
$(APP_BUNDLE_OUT): src/control-window/operator-settings.mjs src/shared/alert-shortcuts.mjs src/shared/alert-state.mjs src/shared/alert-tokens.mjs
$(APP_BUNDLE_OUT): src/shared/slide-editor-geometry.mjs src/control-window/slide-editor-context-menu.mjs src/shared/song-chunking.mjs src/shared/native-slide-renderer.mjs
$(APP_BUNDLE_OUT): src/control-window/song-sidebar-resize.mjs
$(APP_BUNDLE_OUT): src/shared/autosave-stream.mjs src/shared/schedule-item-availability.mjs
$(APP_BUNDLE_OUT): src/control-window/bible-version-picker.mjs src/control-window/bible-passage-versions.mjs src/shared/bible-providers.mjs src/shared/bible-usage.mjs
$(APP_BUNDLE_OUT): src/control-window/app-remote-bridge.mjs src/control-window/remote-stop.mjs src/shared/qr.mjs src/shared/remote-schedule.mjs src/shared/remote-scripture-view.mjs src/shared/remote-scripture-content.mjs src/shared/remote-slides.mjs
$(APP_BUNDLE_OUT): src/shared/pptx-playback.mjs src/shared/pptx-range-reader.mjs src/control-window/app-ccli-report.mjs src/shared/ccli-report.mjs src/shared/media-element-forwarding-suppression.mjs src/control-window/app-background-audio.mjs src/shared/bible-verse-navigation.mjs
$(APP_BUNDLE_OUT): $(APP_BUNDLE_SRC) src/control-window/app-renderer.mjs src/control-window/app-song-slides-workspace.mjs src/control-window/app-bible-workspace.mjs src/control-window/app-confidence-monitor.mjs src/control-window/app-network-preview.mjs src/control-window/app-preview-controller.mjs src/control-window/app-project-session.mjs src/control-window/app-schedule-controller.mjs src/control-window/app-presentation-playback.mjs src/control-window/app-live-outputs.mjs src/control-window/app-logo-hold.mjs src/control-window/app-media-loop.mjs src/control-window/app-preview-surfaces.mjs src/control-window/app-operator-chrome.mjs src/control-window/app-media-runtime.mjs src/control-window/app-workspace-shell.mjs src/control-window/app-media-library-workspace.mjs src/shared/async-operation-ownership.mjs src/shared/app-media-utils.mjs src/shared/media-watch-identity.mjs src/shared/preview-audio-tracks.mjs src/shared/ems-media-url.mjs src/shared/app-bible-reference-utils.mjs src/shared/app-bible-scripture-render.mjs src/shared/scripture-presentation-state.mjs src/shared/lower-third-theme.mjs src/shared/app-countdown.mjs src/shared/app-pptx-utils.mjs src/shared/local-video-relay.mjs src/shared/app-controls-utils.mjs src/shared/app-media-loading-utils.mjs src/shared/app-toasts.mjs src/shared/app-output-hold.mjs src/shared/app-ui-templates.mjs src/shared/app-song-utils.mjs src/shared/app-slide-utils.mjs src/shared/playback-transition-coordinator.mjs src/shared/output-compositor.mjs src/shared/output-roles.mjs src/shared/global-navigation-state.mjs src/shared/schedule-item-notes.mjs src/shared/stage-content.mjs src/schemas/ems-slide.types.mjs Makefile | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
	@powershell -NoProfile -c "if (Test-Path '$(DERIVED_DIR)/src/app-chunks') { Remove-Item -Recurse -Force -Path '$(DERIVED_DIR)/src/app-chunks' }"
else
	@mkdir -p $(dir $@)
	@rm -rf "$(DERIVED_DIR)/src/app-chunks"
endif
	@echo "$(COLOR_YELLOW)Bundling $(APP_BUNDLE_SRC) → $@$(COLOR_RESET)"
	@$(ESBUILD) "$(APP_BUNDLE_SRC)" \
		--bundle \
		--format=esm \
		--splitting \
		--platform=browser \
		--target=chrome120 \
		--tree-shaking=true \
		--minify \
		--legal-comments=none \
		--drop:debugger \
		--outdir="$(DERIVED_DIR)/src" \
		--entry-names=app.min \
		--chunk-names=app-chunks/[name]-[hash]

$(MAIN_BUNDLE_OUT): $(NODE_BUNDLE_DEPS) | $(DERIVED_DIR) $(DERIVED_DIR)/src/main-process/settings.min.mjs $(DERIVED_DIR)/src/main-process/mp4-sync-fix.min.mjs $(DERIVED_DIR)/src/main-process/emproj.min.mjs $(DERIVED_DIR)/src/shared/theme-pack.min.mjs
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Checking $(MAIN_BUNDLE_SRC)$(COLOR_RESET)"
	@$(NODE) --check "$(MAIN_BUNDLE_SRC)"
	@echo "$(COLOR_YELLOW)Bundling $(MAIN_BUNDLE_SRC) → $@$(COLOR_RESET)"
	@$(NODE) "$(NODE_BUNDLE_SCRIPT)" \
		--entry "$(MAIN_BUNDLE_SRC)" \
		--out "$@" \
		--external electron \
		--external electron/main \
		--external youtubei.js \
		--external ./settings.min.mjs \
		--external ./mp4-sync-fix.min.mjs \
		--external ./emproj.min.mjs \
		--external ../shared/theme-pack.min.mjs

$(WORKER_BUNDLE_OUT): $(NODE_BUNDLE_DEPS) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Checking $(WORKER_BUNDLE_SRC)$(COLOR_RESET)"
	@$(NODE) --check "$(WORKER_BUNDLE_SRC)"
	@echo "$(COLOR_YELLOW)Bundling $(WORKER_BUNDLE_SRC) → $@$(COLOR_RESET)"
	@$(NODE) "$(NODE_BUNDLE_SCRIPT)" \
		--entry "$(WORKER_BUNDLE_SRC)" \
		--out "$@"

# Keep optional viewer features out of the audience window's startup imports.
PPTX_VIEWER_FLAGS = --bundle --platform=browser --minify --external:ai --external:y-webrtc --external:y-websocket --external:html2canvas-pro --external:jspdf
# Use the same animation controller module in EMS and the viewer, including under Yarn virtual peers.
$(DERIVED_DIR)/src/shared/pptx-playback-frame.min.js: src/shared/pptx-playback-frame.js src/shared/pptx-slide-worker.mjs src/shared/pptx-range-reader.mjs src/shared/ems-media-url.mjs src/shared/pptx-selected-entry.mjs src/shared/pptx-deck-slides.mjs patches/pptx-vanilla-viewer-stage-cache.patch patches/pptx-vanilla-viewer-hidden-chrome.patch patches/ooxml-ui-interactive-builds.patch patches/ooxml-core-selected-entry.patch patches/jszip-typed-array-reader.patch yarn.lock Makefile | $(DERIVED_DIR)/src/shared/pptx-slide-parser-worker.min.js
	@$(ESBUILD) "$<" $(PPTX_VIEWER_FLAGS) --alias:ooxml-ui=ooxml-ui --format=esm --splitting --outdir="$(@D)" --entry-names=[name].min --chunk-names=pptx-playback-chunks/[name]-[hash]

$(DERIVED_DIR)/src/shared/pptx-metafile-worker.min.js: src/shared/pptx-metafile-worker.js yarn.lock Makefile
	@$(ESBUILD) "$<" $(PPTX_VIEWER_FLAGS) --format=esm --splitting --outdir="$(@D)" --entry-names=[name].min --chunk-names=pptx-metafile-chunks/[name]-[hash]

$(DERIVED_DIR)/src/shared/pptx-slide-parser-worker.min.js: src/shared/pptx-slide-parser-worker.js src/shared/pptx-metafile-pool.mjs src/shared/pptx-slide-parser.mjs src/shared/pptx-range-reader.mjs src/shared/ems-media-url.mjs src/shared/pptx-selected-entry.mjs patches/ooxml-core-selected-entry.patch patches/ooxml-ui-interactive-builds.patch yarn.lock Makefile | $(DERIVED_DIR)/src/shared/pptx-metafile-worker.min.js
	@$(ESBUILD) "$<" $(PPTX_VIEWER_FLAGS) --format=esm --splitting --outdir="$(@D)" --entry-names=[name].min --chunk-names=pptx-parser-chunks/[name]-[hash]

$(DERIVED_DIR)/%.min.js: %.js | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Checking $<$(COLOR_RESET)"
	@$(NODE) --check "$<"
	@echo "$(COLOR_YELLOW)Minifying $< → $@$(COLOR_RESET)"
	@$(TERSER) "$<" \
		--compress \
		--mangle \
		--output "$@"

# Terser's module parser supports the entry points' top-level await.
$(DERIVED_DIR)/src/main-process/bootstrap.min.mjs $(DERIVED_DIR)/src/main-process/worker-bootstrap.min.mjs: private TERSER_MODULE = --module

# Pattern rule to minify .mjs files
$(DERIVED_DIR)/%.min.mjs: %.mjs $(IMPORT_REWRITE_SCRIPT) | $(DERIVED_DIR)
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "New-Item -ItemType Directory -Force -Path '$(dir $@)'" >nul 2>&1
else
	@mkdir -p $(dir $@)
endif
	@echo "$(COLOR_YELLOW)Checking $<$(COLOR_RESET)"
	@$(NODE) --check "$<"
	@echo "$(COLOR_YELLOW)Minifying $< → $@$(COLOR_RESET)"
	@$(TERSER) $(TERSER_MODULE) "$<" \
		--compress \
		--mangle \
		--output "$@"
	@$(NODE) $(IMPORT_REWRITE_SCRIPT) "$@"

# Rule: Clean build artifacts
clean:
	@echo "$(COLOR_BLUE)Cleaning build artifacts...$(COLOR_RESET)"
ifeq ($(WINDOWS), 1)
	@powershell -NoProfile -c "if (Test-Path '$(DERIVED_DIR)') { Remove-Item -Recurse -Force -Path '$(DERIVED_DIR)' }" 2>nul || true
	@powershell -NoProfile -c "if (Test-Path '$(DIST_DIR)') { Remove-Item -Recurse -Force -Path '$(DIST_DIR)' }" 2>nul || true
else
	@rm -rf $(DERIVED_DIR)
	@rm -rf $(DIST_DIR)
	@rm -rf $(BUILD_ARTIFACTS_DIR)
endif
	@echo "$(COLOR_GREEN)$(TICK) Clean complete$(COLOR_RESET)"

# Rule: Force rebuild
rebuild: clean all

# Rule: Show build status
status:
	@echo "$(COLOR_BLUE)Build Status:$(COLOR_RESET)"
	@echo "Source files:"
	@echo "  CSS: $(CSS_SRC) $(if $(wildcard $(CSS_SRC)),$(COLOR_GREEN)[exists]$(COLOR_RESET),$(COLOR_RED)[missing]$(COLOR_RESET))"
	@echo "  HTML files: $(HTML_FILES)"
	@echo "Build artifacts:"
	@echo "  Production HTML files: $(HTML_PROD_FILES) $(if $(wildcard $(HTML_PROD_FILES)),$(COLOR_GREEN)[exists]$(COLOR_RESET),$(COLOR_YELLOW)[not built]$(COLOR_RESET))"
	@echo "  Derived: $(DERIVED_DIR)/ $(if $(wildcard $(DERIVED_DIR)/*),$(COLOR_GREEN)[exists]$(COLOR_RESET),$(COLOR_YELLOW)[empty]$(COLOR_RESET))"

# Rule: Show help
help:
	@echo "$(COLOR_RED)Warning: This Makefile is intended to be run via yarn scripts, not directly.$(COLOR_RESET)"
	@echo ""
	@echo "$(COLOR_BLUE)Available targets:$(COLOR_RESET)"
	@echo "  $(COLOR_GREEN)all$(COLOR_RESET)       - Build all artifacts (default)"
	@echo "  $(COLOR_GREEN)all-paid$(COLOR_RESET)  - Build all artifacts with paid Bible content"
	@echo "  $(COLOR_GREEN)dev$(COLOR_RESET)       - Build development artifacts"
	@echo "  $(COLOR_GREEN)dev-paid$(COLOR_RESET)  - Build development artifacts with paid Bible content"
	@echo "  $(COLOR_GREEN)app$(COLOR_RESET)       - Build source, static, and sidecar artifacts"
	@echo "  $(COLOR_GREEN)app-dev$(COLOR_RESET)   - Build source, static, and host sidecar artifacts"
	@echo "  $(COLOR_GREEN)bible$(COLOR_RESET)     - Build public Bible database artifacts"
	@echo "  $(COLOR_GREEN)bible-paid$(COLOR_RESET) - Build paid Bible database artifacts"
	@echo "  $(COLOR_GREEN)clean$(COLOR_RESET)     - Remove all build artifacts"
	@echo "  $(COLOR_GREEN)rebuild$(COLOR_RESET)   - Clean and build all artifacts"
	@echo "  $(COLOR_GREEN)status$(COLOR_RESET)    - Show build status"
	@echo "  $(COLOR_GREEN)test$(COLOR_RESET)      - Run JavaScript, Go, Rust, and .NET tests"
	@echo "  $(COLOR_GREEN)test-js$(COLOR_RESET)   - Run the JavaScript test suite"
	@echo "  $(COLOR_GREEN)test-dotnet$(COLOR_RESET) - Run account and Web Bible sidecar tests"
	@echo "  $(COLOR_GREEN)test-go$(COLOR_RESET)   - Run every Go sidecar test module"
	@echo "  $(COLOR_GREEN)help$(COLOR_RESET)      - Show this help message"

# Generate the version-specific electron-builder settings from the package version.
INSTALLER_VERSION = $(shell $(NODE) -p "require('./package.json').version")
INSTALLER_ID_VERSION = $(subst +,-,$(INSTALLER_VERSION))
INSTALLER_NAME = EMS Media System $(INSTALLER_VERSION)

define WINDOWS_INSTALLER_CONFIG
{
  "win": {
    "appId": "church.ems.app.$(INSTALLER_ID_VERSION)",
    "executableName": "$(INSTALLER_NAME)",
    "fileAssociations": [{
      "ext": "emproj",
      "name": "EMS.MediaSystem.$(INSTALLER_ID_VERSION).Project",
      "description": "EMS Media System Project",
      "role": "Editor"
    }]
  },
  "nsis": {
    "shortcutName": "$(INSTALLER_NAME)",
    "uninstallDisplayName": "$(INSTALLER_NAME)"
  }
}
endef

$(DERIVED_DIR)/windows-installer.json: package.json Makefile | $(DERIVED_DIR)
	$(file >$@,$(WINDOWS_INSTALLER_CONFIG))
	@echo "Generated $@"

.PHONY: aero-peek-helper
aero-peek-helper:
	"$(DOTNET)" publish sidecars/aero-peek/AeroPeekHelper.csproj -c Release \
		-p:CopyOutputSymbolsToPublishDirectory=false -o "$(CURDIR)/$(DERIVED_DIR)/bin"

ifeq ($(WINDOWS), 1)
app-dev: aero-peek-helper
endif
