<p align="center">
  <img src="assets/logo.svg" alt="SnipFlow Logo" width="96" height="96" />
</p>

<h1 align="center">SnipFlow</h1>

<p align="center">
  基于 Rust、Tauri 与 FFmpeg 的本地视频剪辑工具，支持无损直切、自动去静音与 NLE 时间线导出。
  <br />
  <a href="README.md">English</a>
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

## 主要功能

- **三种导出模式**：
  - **智能剪辑（`smart_copy`）**：入点落在关键帧之间时，只重编码开头到下一个关键帧的半截 GOP，其余主体走流拷贝拼接。
  - **无损直切（`stream_copy`）**：直接 `-c copy` 截取封装，带关键帧对齐提示与磁吸吸附。
  - **逐帧精确（`exact_frame`）**：使用 `libx264`（`-crf 18`，WebM 下为 `libvpx-vp9`）快速重编码，适合必须卡死单帧或异常 VFR 视频。
- **静音检测与剪辑体验**：
  - 检测阶段挂载 `85Hz–7800Hz` 语音频段滤波，降低低频底噪误判；导出成品不改原音轨。同时支持视频与常见纯音频格式（`mp3`、`wav`、`m4a`、`flac`、`ogg`、`aac`）。
  - 支持多档语音前后留白（`±30ms`–`±200ms`）、一键测算阈值、成片效果预览（`S` 跳过静音与已删片段）、选区循环预览（`R`）、相邻片段合并（`G`）、时间轴空隙点击恢复、最近文件列表与剪辑草稿本地自动保存。
  - 支持桌面端一次性拖入多个音视频开启批量队列处理，带逐文件实时状态及运行中随时秒级取消。
- **高光标记与 NLE 工程**：
  - 结合频段响度峰值（`120Hz–6000Hz`）和关键帧画面突变（`-skip_frame nokey`）标记候选高光并生成集锦片段。
  - 导出 **CMX 3600 `.edl`** 与 **FCPXML v1.9 `.fcpxml`**；支持多线程并发批切/合并、保留片段无缝提取干净音轨（`.m4a`/`.mp3`/`.wav`）及单帧截图（`.jpg`）。

## 安装方式

### 预编译安装包

在 [Releases](https://github.com/Mresyzz/SnipFlow/releases) 下载：

- **Windows**：`snipflow-v*-x86_64-pc-windows-msvc.zip`（内置 `ffmpeg.exe` 与 `ffprobe.exe`）
- **macOS (Apple Silicon / Intel)**：`snipflow-v*-{aarch64,x86_64}-apple-darwin.tar.gz`
- **Linux (`x86_64`)**：`snipflow-v*-x86_64-unknown-linux-gnu.tar.gz`

### 一键脚本（Linux & macOS）

```bash
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | bash
```

### Cargo

需提前安装 Rust 且 `PATH` 中包含 `ffmpeg` 与 `ffprobe`：

```bash
cargo install snipflow
```

## 命令行用法

```bash
snipflow                                                          # 启动桌面端
snipflow --cli input.mp4 output.mp4 --padding 0.12 --mode smart
snipflow --batch ./raw --out-dir ./out --db -32 --padding 0.06 --mode smart --nle
snipflow --snapshot input.mp4 12.5 frame.jpg
snipflow --audio input.mp4 audio.m4a
```

## 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `J` | 后退 2 秒 |
| `L` | 倍速切换（`1x` / `1.5x` / `2x` / `4x`） |
| `←` / `→` | 后退 / 前进 1 帧 |
| `Shift + ←` / `→` | 跳至上一 / 下一 I-frame 关键帧 |
| `S` | 开关跳过静音预览 |
| `R` | 开关入出点选区循环播放 |
| `M` | 静音 / 取消静音 |
| `I` / `O` | 设入点 / 出点 |
| `X` | 在指针处切分片段 |
| `G` | 与下一片段合并 |
| `Delete` / `Backspace` | 移除选中片段 |
| `[` / `]` | 切换上一个 / 下一个有效片段 |
| `H` | 跳到下一高光时刻 |
| `+` / `-` / `0` | 缩放时间轴 / 重置缩放 (`1x`) |
| `Ctrl + Z` / `Ctrl + Y` | 撤销 / 重做片段编辑 |
| `Ctrl + O` | 打开或切换视频 |
| `Ctrl + I` | 开关媒体信息面板 |
| `Ctrl + Shift + L` | 开关应用日志面板 |
| `P` | 保存当前帧截图 |
| `Enter` | 导出当前选区 |

## 日志说明

日志默认按 2 MiB 自动轮转（`snipflow.log` 与 `snipflow.log.1`），默认位置为 Windows `%LOCALAPPDATA%\SnipFlow\logs\snipflow.log`、macOS `~/Library/Logs/SnipFlow/snipflow.log` 或 Linux `~/.local/share/snipflow/logs/snipflow.log`（遵循 `$XDG_STATE_HOME`）。可通过 `SNIPFLOW_LOG_DIR` 指定目录，设 `SNIPFLOW_LOG=debug` 开启详细命令日志。

## 源码编译

需安装 Rust、Node.js 18+ 以及 `PATH` 中的 `ffmpeg` / `ffprobe`（Linux 另需 WebKitGTK / GTK3 开发库）。

```bash
npm --prefix ui install
npm --prefix ui run build
cargo build --release
```

本地热更新开发：

```bash
npm --prefix ui run dev
cargo run --no-default-features
```

## 开源协议

基于 [GNU General Public License v3.0 (GPL-3.0-or-later)](LICENSE) 协议开源。

## 说明

部分代码和文档在编写时用到了 AI 辅助。剪辑重要素材前建议留好备份，遇到问题直接提 Issue 就行。
