# FrameForge

Everyday video converter for Windows.

Built on FFmpeg, with NVIDIA (NVENC/CUDA) and Intel (Quick Sync) hardware encoding and a CPU fallback.

![Basic mode](docs/basic.png)

## What it does

- **Basic and Advanced modes.** Basic: drop files, pick one of four goals, press Start. Advanced: a queue table with every setting, presets, the exact ffmpeg command lines and extra arguments.
- **Convert** to H.264, HEVC or AV1 in MP4, MKV, MOV or WebM; **remux** without re-encoding; **extract audio** (MP3, M4A, Opus, FLAC, WAV).
- **Hardware first, with fallback.** At startup each graphics encoder is test-encoded. Each file tries NVIDIA, then Intel, then AMD, then the CPU, and moves on automatically when a step fails.
- **Portable.** Settings, presets, log, undo list, ffmpeg upgrades, browser cache and temporary files all live in a `data` folder next to `FrameForge.exe`; nothing is written to `%APPDATA%`, `%LOCALAPPDATA%` or `%TEMP%`. Only if that folder cannot be written (for example under Program Files) does it fall back to the usual Windows folders. Settings from an older install are copied over once.
- **Preview before you convert.** "Preview" on any row encodes a 4-second sample with the current settings and shows original and result under a slider (three stills, fit or 100%), with the estimated final size and a quality score for the sample.
- **HDR and Dolby Vision.** HDR (HDR10, HLG) is kept with its colour tags when the output is 10-bit HEVC/AV1, including HDR10 mastering metadata on the CPU encoders. Any 8-bit output, or "HDR sources: Convert to SDR", is tone mapped so it does not look washed out. Dolby Vision clips keep their HDR10/HLG picture; the Dolby Vision layer itself is not carried over. Profile 5 is flagged instead of converted wrongly.
- **Quality score.** Optionally measures each result against its source (VMAF, or SSIM when the ffmpeg build has no VMAF). "Match quality by testing samples" finds the encoder setting that reaches a target score for each file.
- **Skips files that do not shrink,** and never converts its own output a second time with the same codec.
- **Overwrite originals safely.** Results are verified, originals go to the Recycle Bin (or a `FrameForge originals` folder on drives without one), and **Undo overwrite** brings them back.
- **Watch folder,** trim, target file size, fixed bitrate, 10-bit and HDR transfer kept for HEVC/AV1, deinterlacing, phone metadata (location, camera, dates) kept.
- **In-app ffmpeg download & upgrade.** ffmpeg is not shipped in the release zip: on the first start FrameForge downloads and installs it automatically. By default it installs the **full** build (every encoder and filter, ~260 MB) from the `GyanD/codexffmpeg` GitHub releases; the smaller essentials build (`gyan.dev`, GitHub fallback) can be chosen under "ffmpeg build". It checks for newer releases and lets you download or upgrade in one click right inside the app — with **mandatory SHA-256 checksum verification**, staged `-version` self-testing, atomic rollback on error, and hot-reload without restarting. Automatic background updates are opt-in (off by default, under Advanced → *Command and ffmpeg*). You can also drop your own `ffmpeg` build into the `ffmpeg` folder and FrameForge adapts.

![Advanced mode](docs/advanced.png)

## Run from source

Requires Node.js 20+ and `ffmpeg` / `ffprobe` (on `PATH`, or point `FRAMEFORGE_BIN` at a folder containing them).

```sh
npm install
npm start
```

## Tests

```sh
sh tests/make-samples.sh          # generates small test videos into tests/samples
npm test                          # builder, probe and real CPU conversions
python3 tests/overwrite_e2e.py    # overwrite / undo / watch scenarios in real Electron (Linux, needs xvfb)
python3 tests/preview_e2e.py      # before/after preview dialog in real Electron (Linux, needs xvfb)
python3 tests/portable_e2e.py     # portable mode: nothing written outside the data folder (12 checks)
python3 tests/quit_e2e.py         # closing the app mid-conversion leaves no partial files, originals untouched (10 checks)
python3 tests/integrity_e2e.py    # faults: full disk, locked/read-only files, hard crashes mid-overwrite, lost sound/subtitles (31 checks, needs root)
# On Windows: put tests/windows next to FrameForge.exe as "qualify" and run qualify.cmd (NVIDIA, Intel, HDR, Recycle Bin, portable, Dropbox)
sh tests/get-real-hdr.sh           # optional: real HDR10 / Dolby Vision clips from the FFmpeg test suite for 6 more unit tests
LIBRARY=/path/to/videos python3 tests/library_e2e.py   # overwrite + undo over a copy of your own folder
```

The end-to-end scripts drive the real window through `src/selftest.js` (`FRAMEFORGE_SELFTEST=<config.json>`).

## Packaging for Windows

FrameForge is a plain Electron app with no bundler:

1. Unzip `electron-v45.x-win32-x64.zip`, rename `electron.exe` to `FrameForge.exe`, remove `resources/default_app.asar`.
2. Copy `src/` and `package.json` to `resources/app/`.
3. Leave the `ffmpeg/` folder without `ffmpeg.exe`: FrameForge installs it on first start (for local testing you can put a Windows `ffmpeg.exe` and `ffprobe.exe` there).
4. `node setres.mjs FrameForge.exe build-icon.ico 1.0.0` sets the icon and version.

## Layout

| File | Role |
|---|---|
| `src/builder.js` | Pure function: probed file + settings + detected hardware → ffmpeg command lines |
| `src/main.js` | Runs jobs, hardware detection, quality search, overwrite/undo, watch folder |
| `src/renderer.js`, `index.html`, `styles.css` | The window |
| `src/probe.js`, `src/recycle.js`, `src/updater.js` | ffprobe parsing; Windows Recycle Bin lookup for Undo; automatic ffmpeg download & upgrade |

## Status

Version 1.0.0. Developed and tested on one Windows laptop (NVIDIA + Intel) and in CI-style Linux runs with CPU encoders. AMD support is untested.

FFmpeg is not included in this repository or in the release zip. FrameForge downloads it on first start from the Gyan.dev builds (`GyanD/codexffmpeg` on GitHub), which are distributed by their author under FFmpeg's licence (GPL v3).
