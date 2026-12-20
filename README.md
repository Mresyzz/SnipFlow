<p align="center">
  <img src="assets/logo.svg" alt="SnipFlow Logo" width="96" height="96" />
</p>

<h1 align="center">SnipFlow</h1>

<p align="center">
  Local video trimmer for lossless cuts, silence removal, and NLE timeline export. Built with Rust, Tauri, and FFmpeg.
  <br />
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Mresyzz/SnipFlow/releases"><img src="https://img.shields.io/github/v/release/Mresyzz/SnipFlow?style=flat-square&label=Release" alt="Latest Release" /></a>
  <a href="https://crates.io/crates/snipflow"><img src="https://img.shields.io/crates/v/snipflow?style=flat-square&label=Crates.io" alt="Crates.io" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-blue.svg?style=flat-square" alt="License: GPL-3.0" /></a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey?style=flat-square" alt="Platform Support" />
</p>

<p align="center">
  <img src="assets/demo.gif" alt="SnipFlow Screenshot" width="90%" />
</p>

## What It Does

- **Cut Modes**:
  - **Smart Cut (`smart_copy`)**: Re-encodes only the leading partial GOP up to the next keyframe, then stream-copies the rest.
  - **Lossless (`stream_copy`)**: Direct `-c copy` cut with keyframe snapping.
  - **Exact (`exact_frame`)**: Fast `libx264` (`-crf 18`) or `libvpx-vp9` (WebM) re-encode for frame-exact cuts or quirky VFR files.
- **Silence Removal & Editing**:
  - Runs `silencedetect` and `volumedetect` through an `85Hz–7800Hz` voice bandpass without touching the exported audio. Supports both video files and standalone audio formats (`mp3`, `wav`, `m4a`, `flac`, `ogg`, `aac`).
  - Configurable speech padding (`±30ms` to `±200ms`), auto threshold calibration, rough-cut preview (`S` skips both silent and deleted gaps), selection loop (`R`), adjacent clip merge (`G`), click-gap restore on the timeline, recent file list, and per-file draft auto-save.
  - Supports multi-file batch silence removal directly from the desktop queue (drop multiple files at once) with real-time per-item status and immediate export cancellation.
- **Highlight Detection & NLE Export**:
  - Combines EBU R128 loudness peaks (`120Hz–6000Hz`) and keyframe scene cuts (`-skip_frame nokey`) to jump or generate highlight clips.
  - Exports **CMX 3600 `.edl`** and **FCPXML v1.9 `.fcpxml`** timelines, merges or batch-exports segments in parallel, exports gap-free clean audio (`.m4a`/`.mp3`/`.wav`) across kept clips, and saves frame snapshots (`.jpg`).

## Install

### Pre-built Binaries

Download from [Releases](https://github.com/Mresyzz/SnipFlow/releases):

- **Windows**: `snipflow-v*-x86_64-pc-windows-msvc.zip` (bundles `ffmpeg.exe` and `ffprobe.exe`)
- **macOS (Apple Silicon / Intel)**: `snipflow-v*-{aarch64,x86_64}-apple-darwin.tar.gz`
- **Linux (`x86_64`)**: `snipflow-v*-x86_64-unknown-linux-gnu.tar.gz`

### Install Script (Linux & macOS)

```bash
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | bash
```

### Cargo

Requires Rust and `ffmpeg` / `ffprobe` in `PATH`:

```bash
cargo install snipflow
```

## CLI Usage

```bash
snipflow                                                          # Launch GUI
snipflow --cli input.mp4 output.mp4 --padding 0.12 --mode smart
snipflow --batch ./raw --out-dir ./out --db -32 --padding 0.06 --mode smart --nle
snipflow --snapshot input.mp4 12.5 frame.jpg
snipflow --audio input.mp4 audio.m4a
```

## Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Space` / `K` | Play / Pause |
| `J` | Rewind 2s |
| `L` | Playback speed (`1x` / `1.5x` / `2x` / `4x`) |
| `←` / `→` | Step 1 frame back / forward |
| `Shift + ←` / `→` | Jump to previous / next I-frame |
| `S` | Toggle skip-silence preview |
| `R` | Toggle In/Out selection loop |
| `M` | Mute / Unmute |
| `I` / `O` | Set In / Out point |
| `X` | Split active clip at playhead |
| `G` | Merge selected clip with next |
| `Delete` / `Backspace` | Remove selected clip |
| `[` / `]` | Select previous / next active clip |
| `H` | Next highlight peak |
| `+` / `-` / `0` | Zoom timeline / reset zoom (`1x`) |
| `Ctrl + Z` / `Ctrl + Y` | Undo / Redo clip edit |
| `Ctrl + O` | Open video |
| `Ctrl + I` | Toggle Media Info |
| `Ctrl + Shift + L` | Toggle Application Logs |
| `P` | Save frame snapshot |
| `Enter` | Export selection |

## Logs

Persistent logs rotate at 2 MiB (`snipflow.log` and `snipflow.log.1`), stored at `%LOCALAPPDATA%\SnipFlow\logs\snipflow.log` (Windows), `~/Library/Logs/SnipFlow/snipflow.log` (macOS), or `~/.local/share/snipflow/logs/snipflow.log` (Linux; respects `$XDG_STATE_HOME`). Override directory with `SNIPFLOW_LOG_DIR`; set `SNIPFLOW_LOG=debug` for verbose command tracing.

## Build from Source

Requires Rust, Node.js 18+, and `ffmpeg` / `ffprobe` in `PATH` (plus WebKitGTK / GTK3 dev headers on Linux).

```bash
npm --prefix ui install
npm --prefix ui run build
cargo build --release
```

Dev hot-reload:

```bash
npm --prefix ui run dev
cargo run --no-default-features
```

## License

[GNU General Public License v3.0 (GPL-3.0-or-later)](LICENSE).

## Note

Parts of the code and docs were written with AI assistance. Back up important footage before editing, and open an issue if you hit a bug.
