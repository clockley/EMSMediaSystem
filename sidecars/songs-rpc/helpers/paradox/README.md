# EasyWorship 2009 Paradox reader

This compatibility probe reads a closed EasyWorship 2009 song table using the vendored TParadoxDataSet Pascal unit. It writes one JSON object per song in table order. Each object carries the integer `RecID`, original title bytes in `TitleBase64` and original lyric memo bytes in `WordsBase64`. A read error produces a diagnostic on stderr and a nonzero exit status. Treat any partial output from a failed run as incomplete.

Build with Free Pascal 3.2.2 and its base and FCL database units (or `fpc-source` / `FPC_SOURCE_ROOT`). From the repository root run:

```sh
make derived/bin/ems-paradox-linux-x64 derived/bin/ems-paradox-win32-x64.exe
python3 sidecars/songs-rpc/helpers/paradox/test_installed.py derived/bin/ems-paradox-linux-x64 "/path/to/copied/Databases/Data/Songs.DB"
```

Keep the matching `Songs.MB` beside the table. The test compares each result with a separate Python reader, then exercises an inline memo, accented title bytes and a missing memo companion on a temporary modified copy. The compatibility test targets the installed 2009 demo library. The root `Makefile` supports native and cross-compiled Linux and Windows x64 builds on both platforms.

## Component

`vendor/paradoxds.pas` is adapted from Lazarus CCR TParadoxDataSet 0.2.1. The upstream ZIP SHA-256 is `adcb66095005d9c9ef59091fa40852f123df1c742ec88ee1546d3677d526f608`. The vendor directory contains the upstream attribution and LGPL terms. EMS uses raw text and memo bytes, omits the Lazarus encoding dependency, bounds record and memo reads and handles FPC's raw bookmark pointer on Win64. [Upstream release](https://sourceforge.net/projects/lazarus-ccr/files/Paradox%20DataSet/)

## Verified fixture

The Wine-installed 2009 demo in `Default_1/Databases/Data` contained 223 songs with 45 fields. Its field count is at offset 33 and its field descriptors start at 120. All 223 titles, IDs and lyric payloads matched the separate decoder. Of those lyrics, 219 used type 2 external blocks and four used type 3 slots. Inline lyrics were tested on a modified copy.

The Linux x64 build ran in a read-only root containing only the probe and the two database files. Its ELF has no dynamic section or interpreter and its linker map showed no libc archive. The Windows x64 build produced identical records under Wine. This probe exercises source reading. Production RPC, EMS import and rendering remain separate milestones.
