<p align="center">
  <img src="assets/logo.svg" alt="SnipFlow Logo" width="96" height="96" />
</p>

<h1 align="center">SnipFlow</h1>

<p align="center">
  A local desktop and CLI video trimmer for lossless cutting, silence removal, and NLE timeline export, built with Rust, Tauri, and FFmpeg.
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

## Features

- **Three Cut Modes**:
  - **Smart Cut (`smart_copy`)**: Re-encodes only the partial leading GOP up to the first keyframe when the In point is between keyframes, then stream-copies the remainder.
  - **Lossless (`stream_copy`)**: Direct `-c copy` demux/remux with keyframe snapping and drift indicators.
  - **Exact (`exact_frame`)**: Fast `libx264` (`-preset ultrafast -crf 18`) re-encode for frame-accurate boundaries or damaged VFR streams.
- **Silence Detection & Removal**:
  - Uses FFmpeg `highpass=f=85,lowpass=f=7800` before `silencedetect` and `volumedetect` to reduce low-frequency rumble during detection without altering the exported audio stream.
  - Adds 60ms padding around speech boundaries and filters out sub-0.2s noise bursts.
  - Includes an **Auto** threshold probe (`volumedetect`), live **Skip Silence** playback preview, and multi-track audio selection.
- **Highlight Detection**:
  - Combines band-filtered EBU R128 loudness peaks (`120Hz–6000Hz`) with keyframe scene-change detection (`-skip_frame nokey`) to mark candidate moments and optionally build a highlight clip list.
- **NLE Timeline & Media Export**:
  - Export **CMX 3600 `.edl`** and **FCPXML v1.9 `.fcpxml`** files for DaVinci Resolve, Premiere Pro, or Final Cut Pro.
  - Batch export separate clips, merge kept clips into one file, extract audio tracks (`.m4a`/`.mp3`/`.wav` via CLI or `.m4a` in GUI), and capture frame snapshots (`.jpg`).
  - Preserves video, audio, and subtitle streams (`-map 0:v:0? -map 0:a? -map 0:s?`) while ignoring incompatible camera metadata streams.

---

## Installation

### Pre-built Binaries

Download standalone archives from [Releases](https://github.com/Mresyzz/SnipFlow/releases):

- **Windows**: `snipflow-v*-x86_64-pc-windows-msvc.zip` (bundles `ffmpeg.exe` and `ffprobe.exe`)
- **macOS (Apple Silicon)**: `snipflow-v*-aarch64-apple-darwin.tar.gz`
- **macOS (Intel)**: `snipflow-v*-x86_64-apple-darwin.tar.gz`
- **Linux (`x86_64`)**: `snipflow-v*-x86_64-unknown-linux-gnu.tar.gz`

### Install Script (Linux & macOS)

Installs the release binary into `~/.local/bin` and checks for `ffmpeg`:

```bash
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | bash
```

### Cargo (crates.io)

Requires Rust and runtime `ffmpeg` / `ffprobe` in `PATH`:

```bash
cargo install snipflow
```

---

## CLI Usage

```bash
# Launch desktop GUI
snipflow

# Trim silences from a single video using Smart Cut
snipflow --cli input.mp4 output.mp4

# Batch process a directory or file list with custom silence threshold and NLE export
snipflow --batch ./recordings --out-dir ./cleaned --db -32 --min-silence 0.5 --mode smart --nle

# Extract a frame snapshot at 12.5 seconds
snipflow --snapshot input.mp4 12.5 frame.jpg

# Extract audio stream losslessly (.m4a) or transcode (.mp3 / .wav)
snipflow --audio input.mp4 audio.m4a
```

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Space` / `K` | Play / Pause |
| `J` | Rewind 2 seconds |
| `L` | Cycle playback speed (`1x` / `1.5x` / `2x` / `4x`) |
| `←` / `→` | Step backward / forward 1 frame (`0.04s`) |
| `Shift + ←` / `→` | Jump to previous / next I-frame |
| `S` | Toggle live skip-silence preview |
| `I` / `O` | Set In / Out point at playhead |
| `X` | Split active clip at playhead |
| `Delete` / `Backspace` | Remove selected clip |
| `H` | Jump to next detected highlight peak |
| `+` / `-` | Zoom timeline in / out |
| `Ctrl + Z` / `Ctrl + Y` (or `Ctrl + Shift + Z`) | Undo / Redo clip edit |
| `Ctrl + O` | Open or switch video file |
| `Ctrl + I` | Toggle Media Info modal |
| `P` | Save frame snapshot (`.jpg`) |
| `Enter` | Export selected range |

---

## Building from Source

Prerequisites: Rust toolchain, Node.js 18+, and `ffmpeg` / `ffprobe` available in `PATH` (Linux also requires WebKitGTK / GTK3 development headers for Tauri).

```bash
# Build frontend assets and release binary
npm --prefix ui install
npm --prefix ui run build
cargo build --release
```

For local frontend hot-reload development:

```bash
# Terminal 1: start Vite dev server on http://localhost:5173
npm --prefix ui run dev

# Terminal 2: run Tauri in dev mode (without bundled custom-protocol assets)
cargo run --no-default-features
```

---

## License

Licensed under the [GNU General Public License v3.0 (GPL-3.0-or-later)](LICENSE).

---

## Note

Parts of this project (code and documentation) were written with AI assistance. While core workflows have been tested, edge cases and platform-specific issues may still exist. Please keep backups of important source footage, and feel free to open an issue if you run into any bugs.
