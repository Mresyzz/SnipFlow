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

## Cut Modes

| Mode | Speed | Accuracy | Re-encoding | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Smart Cut** (`smart_copy`) | Fast | Frame-accurate In (H.264 + AAC) | Only partial leading GOP up to next I-frame; auto-falls back to lossless stream copy with notice on non-H.264, non-AAC, rotated, or WebM streams | Default daily workflow |
| **Lossless** (`stream_copy`) | Instant (`-c copy`) | Keyframe-snapped | None | Long recordings cut on I-frames |
| **Exact** (`exact_frame`) | Moderate | Frame-accurate | Full re-encode (`libx264` CRF 18 / `libvpx-vp9`) | VFR sources or tight cuts |

## What It Does

- **Silence Removal & Editing**:
  - Runs `silencedetect` and `volumedetect` through an `85Hz–7800Hz` voice bandpass without altering exported audio. Supports video containers and audio formats (`mp3`, `wav`, `m4a`, `flac`, `ogg`, `aac`), including audio files with embedded cover art.
  - Configurable speech padding (`±30ms` to `±200ms`), auto threshold calibration, rough-cut preview (`S` skips both silent and deleted gaps), selection loop (`R`), adjacent clip merge (`G`), click-gap restore, recent file list, and per-file draft auto-save.
  - Multi-file batch silence removal queue directly in the desktop UI with live per-item status and immediate subprocess cancellation.
  - Optional on-demand **FFmpeg lightweight proxy preview** when the system WebView cannot decode a codec/container (e.g. MKV/HEVC/AC3), with local LRU cache; all exports always run against the original source file.
- **Highlights, Transcripts, Chapters & NLE Interchange**:
  - Combines EBU R128 loudness peaks (`120Hz–6000Hz`) and keyframe scene cuts (`-skip_frame nokey`) to jump or build highlight reels.
  - Imports `.srt`, `.vtt`, and Whisper `.json` transcripts (with optional local `whisper.cpp` CLI bridging) to cut by sentence, drop filler-only cues, and generate **titled YouTube chapters**.
  - Exports frame-accurate **FCPXML v1.9** (23.976 / 29.97 / 59.94 / integer fps, plus `hasVideo="0"` for audio-only media) and **CMX 3600 `.edl`** (with SMPTE drop-frame timecode for 29.97 / 59.94).
  - Copies formatted **YouTube chapters** to the clipboard, exports/imports LosslessCut-compatible **CSV cut segments**, inverts active/deleted clips (`Shift + I`), optionally normalizes loudness (`-16 LUFS` in Exact/Audio export), and saves frame snapshots (`.jpg`).

## Install

### Pre-built Binaries

Download from [Releases](https://github.com/Mresyzz/SnipFlow/releases):

- **Windows**: `snipflow-v*-x86_64-pc-windows-msvc.zip` (bundles `ffmpeg.exe` and `ffprobe.exe`)
- **macOS (Apple Silicon / Intel)**: `snipflow-v*-{aarch64,x86_64}-apple-darwin.tar.gz`
- **Linux (`x86_64`)**: `snipflow-v*-x86_64-unknown-linux-gnu.tar.gz`

### Install Script (Linux & macOS)

```bash
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | bash
# Headless CLI only (static musl build on Linux x86_64, no GTK/WebKit needed):
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | SNIPFLOW_VARIANT=cli bash
```

### Cargo

Requires Rust and `ffmpeg` / `ffprobe` in `PATH`:

```bash
cargo install snipflow
```

## CLI Usage

Release packages also include a standalone headless binary (`snipflow-cli` / `snipflow-cli.exe`, zero GTK/WebKit dependencies on Linux):

```bash
snipflow                                                          # Launch GUI
snipflow video.mp4                                                # Open file in GUI (also works via "Open With")
snipflow-cli --info input.mp4 --json                              # Inspect streams, codecs, and keyframes
snipflow-cli --cut input.mp4 00:12.5 01:05.0 out.mp4 --mode smart --track 0
snipflow-cli --cli input.mp4 output.mp4 --padding 0.12 --mode smart
snipflow-cli --cli input.mp4 output.mp4 --transcript talk.srt --remove-fillers --chapters
snipflow-cli transcribe input.mp4 --whisper-model ggml-base.bin talk.srt --language en --chapters
snipflow-cli --cli input.mp4 output.mp4 --segments cuts.csv --chapters --mode exact --normalize
snipflow-cli --batch ./raw --out-dir ./out --db -32 --padding 0.06 --mode smart --nle --chapters
snipflow-cli --snapshot input.mp4 00:12.5 frame.jpg
snipflow-cli --audio input.mp4 audio.m4a --track 1 --normalize
snipflow-cli --version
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
| `Shift + I` | Invert kept and deleted segments |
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
cargo build --release --no-default-features --bin snipflow-cli   # Headless CLI (no GUI deps)
```

Dev hot-reload:

```bash
npm --prefix ui run dev
cargo run --no-default-features --features gui
```

## License

[GNU General Public License v3.0 (GPL-3.0-or-later)](LICENSE).

## Note

Parts of the code and docs were written with AI assistance. Back up important footage before editing, and open an issue if you hit a bug.
