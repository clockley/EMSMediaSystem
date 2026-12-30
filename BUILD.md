# Building EMS Media System

This guide explains how to build the EMS Media System from source code on different platforms.

## Prerequisites

### All Platforms

- **Go 1.27 or newer** builds the songs sidecar with its pure-Go embedding runtime.
- Make uses `curl` to download missing multilingual E5-small weights and tokenizer files into `models/` and verifies their SHA-256 checksums against `sidecars/songs-rpc/internal/embedding/assets.json`. Both files are Git-ignored. The installer includes them for offline search. [Model source](https://huggingface.co/Xenova/multilingual-e5-small/tree/761b726dd34fb83930e26aab4e9ac3899aa1fa78)
- **.NET 8 SDK** builds the F# account and [media library](sidecars/media-library-rpc/README.md) sidecars, the C# Web Bible sidecar and the Windows video poster. The published sidecars include their runtimes. Set `DOTNET` to override the SDK path.
- **Rust and Cargo** build the PPTX thumbnail sidecar.
- **Free Pascal (`fpc`)** builds the `ems-paradox` helper for legacy EasyWorship Paradox song databases.
- **Python 3** with `python3-gi` (`Rsvg 2.0`), `cairo`, and `Pillow` is used only when regenerating brand icons with `scripts/generate-brand-assets.py`.
- **Node.js** (v20 or higher) - [Download from nodejs.org](https://nodejs.org/)
- **Yarn** package manager - [Install instructions](https://yarnpkg.com/getting-started/install)

### Windows-Specific Prerequisites
- **Make** - Install using Windows Package Manager:
  ```cmd
  winget install GnuWin32.Make
  ```
  
  **Alternative installation methods:**
  - Download from [GnuWin32 project page](http://gnuwin32.sourceforge.net/packages/make.htm)

### Linux
- Account and Web Bible credentials require `libsecret-1.so.0` (Ubuntu/Debian package `libsecret-1-0`) and a Secret Service session such as GNOME Keyring.
- **Make** - Usually pre-installed. If not:
  - **Ubuntu/Debian**: `sudo apt install build-essential`
  - **CentOS/RHEL**: `sudo yum groupinstall "Development Tools"`

## Building Instructions

### 1. Clone the Repository
```
git clone <repository-url>
cd emsmediasystem
```

### 2. Install Dependencies
```
yarn install
```

This will install all required build tools and dependencies including:
- `csso` - CSS minification
- `html-minifier-terser` - HTML minification
- `terser` - JavaScript minification
- `electron` - Application runtime
- `electron-builder` - Distribution packaging

### 3. Build the Project
```
yarn build
```

This command:
- Minifies CSS files with source maps
- Processes HTML files for production
- Minifies JavaScript/ES modules
- Creates optimized files in the `derived/` directory

### 4. Run the Application
```
yarn start
```

This will build the development artifacts and launch the Electron application.
For faster local startup, this path builds only the sidecar binaries needed for
the current platform. Distribution builds still build the full packaged set.

## Distribution Building

### Create Distributable Packages

**For current platform:**
```
yarn dist
```

**For specific platforms:**
```
# Windows NSIS installer
yarn dist-win

# Windows Store AppX / MSIX package (run on Windows 10/11)
yarn dist-win-appx

# Linux AppImage
yarn dist-linux

# Build for all platforms (requires platform-specific tools)
yarn dist-all
```

### Brand Assets (GNOME, Windows ICO, Windows Store AppX, PWA & `ems.church`)

Regenerate all raster icons, multi-resolution ICOs, qualified AppX/MSIX tile assets (`build/appx/`), PWA icons, and OpenGraph artwork from the master SVGs in `branding/`:

```bash
python3 scripts/generate-brand-assets.py
```

### Distribution Outputs
- **Windows**: NSIS installer (`.exe`), or AppX/MSIX (`.appx`) when running `yarn dist-win-appx`
- **Linux**: AppImage (`.AppImage`) with hicolor icons (`build/icons/`) and AppStream metadata (`build/linux/church.ems.app.metainfo.xml`)

Built distributions will be created in the `dist/` directory.

Windows installations are versioned. For example, 6.5.8 and 6.5.9 use
separate program directories, executables, shortcuts, application identities,
and uninstall entries. Installing a new release therefore does not uninstall
or overwrite an older release. User settings and libraries remain shared
between releases. The assisted Windows installer also lets the user choose a
different installation directory.

### Azure code signing for Windows releases

Windows signing is a separate local release pipeline. It uses Jsign with Azure
Artifact Signing and does not require GitHub Actions. Install Jsign and the
Azure CLI, then sign in to the Azure subscription that owns the profile:

```bash
az login
# Free edition
yarn dist-win-signed
# Paid edition
yarn dist-win-paid-signed
```

`yarn dist-win-signed` builds the free edition; `yarn dist-win-paid-signed`
builds the paid edition. Each pipeline asks electron-builder for an unpacked
Windows app, signs the packaged EMS executable and sidecar `.exe` and `.dll`
files, then asks electron-builder to build the NSIS installer from that signed
app directory. Finally, it signs the installer. Signed outputs are written to
`dist/`.

The pipeline defaults to the account and profile created for this project:

- `AZURE_SIGNING_ENDPOINT`: `https://cus.codesigning.azure.net/`
- `AZURE_SIGNING_ACCOUNT_NAME`: `EMSMedia`
- `AZURE_SIGNING_CERTIFICATE_PROFILE_NAME`: `emskey`

Override these values with environment variables if needed. The Azure user
used by `az login` needs the **Artifact Signing Certificate Profile Signer**
role on the `emskey` certificate profile. The Azure CLI token is obtained only
at runtime and is not written to the repository or build files. Jsign applies
RFC 3161 timestamping so signatures remain valid after the short-lived signing
certificate expires.

## Build System Details

The project uses a custom Makefile-based build system accessed through Yarn scripts. **Always use Yarn commands instead of calling Make directly.**

### Cross-Platform Compatibility
- **Windows**: Uses PowerShell for file operations
- **Linux**: Uses standard Unix tools
- Automatically detects the operating system

### Build Process
1. **CSS Processing**: Minifies `src/main.css` and generates source maps
2. **HTML Processing**: Creates production HTML files with inlined CSS
3. **JavaScript Processing**: Minifies `.js` and `.mjs` files with source maps
4. **Sidecar Processing**: Builds host sidecars for `yarn start` and packaged sidecars for distribution
5. **Electron Packaging**: Uses `electron-builder` for distribution

### EMS account and Web Bible sidecars

Run `yarn test:dotnet` to publish both host executables and run the account, credential, reference, and JSON-RPC tests. See the [account sidecar](sidecars/auth-rpc/README.md) and [Clerk setup guide](cloud/auth-api/README.md) for sign-in, subscriptions, and account Worker tests. See the [sidecar guide](sidecars/web-bible-rpc/README.md) for the runtime dependencies and individual build targets.

The JavaScript integration tests import the Bible Worker. `yarn test:js` installs its locked dependencies if ALTCHA is missing. To run the Worker tests separately after building the sidecar, use `npm --prefix cloud/bible-api ci` followed by `npm --prefix cloud/bible-api test`.

### Build Artifacts
- `derived/` - Minified and processed files
- `dist/` - Final distribution packages
- Source maps for debugging

## Troubleshooting

### Windows Issues

**Make not found:**
```cmd
# Verify make is installed
make --version

# If not found, ensure it's in PATH or reinstall
winget install GnuWin32.Make
```

**PowerShell execution policy:**
```powershell
# If you get execution policy errors
Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser
```

### General Issues

**Node.js version:**
```bash
# Check Node.js version (should be v20+)
node --version

# Check Yarn version
yarn --version
```

**Clean build:**
```bash
# Clean all build artifacts
yarn clean

# Force rebuild
make rebuild
```

**Dependencies:**
```bash
# Reinstall all dependencies
rm -rf node_modules
yarn install
```

### Build Status
Check the current build status by examining the `derived/` directory for build artifacts.

## Development Workflow

1. **Make changes** to source files in `src/`
2. **Build** with `yarn build`
3. **Test** with `yarn start`
4. **Package** with `yarn dist`

### Cloudflare Services (`cloud/`)

| Directory | Domain | Purpose |
| --- | --- | --- |
| [`cloud/site/`](cloud/site/README.md) | `ems.church` (`www` → apex 301) | Public product site (Workers + Static Assets) |
| [`cloud/remote-pwa/`](cloud/remote-pwa/README.md) | `remote.ems.church` | Installable WebRTC Mobile Remote web app |
| [`cloud/remote-api/`](cloud/remote-api/README.md) | `remote-api.ems.church` | Pairing & signaling Durable Object Worker |
| [`cloud/auth-api/`](cloud/auth-api/README.md) | `auth-api.ems.church` | Clerk OAuth verification, billing grants & `/plans` UI |
| [`cloud/bible-api/`](cloud/bible-api/README.md) | `bible-api.ems.church` | Commercial API.Bible proxy, cache & FUMS reporting |

### File Structure
```
emsmediasystem/
├── src/                    # Application source
│   ├── control-window/    # Operator window UI & workspace controllers
│   ├── media-window/      # Audience & lower-third presentation renderer
│   ├── stage-window/      # Experimental stage output renderer
│   ├── dialogs/           # About, Help, Preferences, Copyright, Theme Manager
│   ├── main-process/      # Electron main process, IPC, .emproj & sidecar clients
│   ├── shared/            # Pure domain logic, compositor, themes & utilities
│   ├── schemas/           # Versioned JSON schemas (songs, slides, themes)
│   └── main.css           # Main stylesheet
├── sidecars/              # Native helpers (Go, Rust, .NET 8, Node, Free Pascal)
├── cloud/                 # Cloudflare Workers & static sites for ems.church
├── branding/              # Master brand SVGs & Microsoft Store listing graphics
├── build/                 # Packaging icons, AppX tiles & Linux AppStream XML
├── build-scripts/         # CSS pruning, import rewriting, launcher & signing
├── scripts/               # Asset generator & packaging verification scripts
├── docs/                  # User guide, architecture, behavior & project spec
├── derived/               # Minified build artifacts & compiled sidecars (generated)
├── dist/                  # Final distribution packages (generated)
├── Makefile               # Build orchestration graph
└── package.json           # Dependencies, scripts & electron-builder config
```

## License

This project is licensed under GPL-3.0-or-later. See the license header in the Makefile and source files for details.

## Support & Documentation

- [User Guide (`docs/user-guide.md`)](docs/user-guide.md) — complete operator manual
- [Architecture (`docs/ems_architecture.md`)](docs/ems_architecture.md) — sidecars, schemas, and cloud services
- [Program Behavior (`docs/ems_behavior.md`)](docs/ems_behavior.md) — `.emproj` save/open, autosave, and staging rules
- Website: [ems.church](https://ems.church)

If you encounter build issues:
1. Check this guide's troubleshooting section
2. Verify all prerequisites are installed
3. Try a clean build with `yarn clean && yarn build`
4. Check the project's issue tracker for known problems
