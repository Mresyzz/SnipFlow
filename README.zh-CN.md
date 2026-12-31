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

## 剪辑模式对比

| 模式 | 速度 | 精度 | 重编码范围 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **智能剪辑** (`smart_copy`) | 快 | 入点精确到帧（H.264 + AAC） | 仅重编码开头到下一 I-frame 的半截 GOP；非 H.264、非 AAC 音频、旋转流或 WebM 自动安全降级为无损直切并提示 | 日常剪辑默认推荐 |
| **无损直切** (`stream_copy`) | 秒级 (`-c copy`) | 对齐关键帧 | 不重编码 | 录播按关键帧快速裁切 |
| **逐帧精确** (`exact_frame`) | 适中 | 逐帧精确 | 全程重编码 (`libx264` CRF 18 / `libvpx-vp9`) | VFR 异常源或卡死单帧 |

## 主要功能

- **静音检测与剪辑体验**：
  - 检测阶段挂载 `85Hz–7800Hz` 语音频段滤波，降低低频底噪误判；导出成品不改原音轨。兼容常见视频容器及纯音频格式（`mp3`、`wav`、`m4a`、`flac`、`ogg`、`aac`），并自动跳过音频内嵌封面图（`attached_pic`）。
  - 支持多档语音前后留白（`±30ms`–`±200ms`）、一键测算阈值、成片效果预览（`S` 跳过静音与已删片段）、选区循环预览（`R`）、相邻片段合并（`G`）、时间轴空隙点击恢复、最近文件列表与剪辑草稿本地自动保存。
  - 支持桌面端一次性拖入多个音视频开启批量队列处理，带逐文件实时状态及运行中随时秒级取消。
  - 当系统 WebView 无法解码当前编码/容器（如 MKV/HEVC/AC3）时，支持一键按需生成 **FFmpeg 轻量代理预览**（本地 LRU 缓存，所有导出始终基于原片）。
- **高光、字幕粗剪、章节与专业工程互通**：
  - 结合频段响度峰值（`120Hz–6000Hz`）和关键帧画面突变（`-skip_frame nokey`）标记候选高光并生成集锦片段。
  - 支持导入 `.srt`、`.vtt` 与 Whisper `.json` 字幕（可选桥接本地 `whisper.cpp` CLI 离线转写），按文字删句、一键剔除口癖词并生成**带语义标题的 YouTube/B站 章节**。
  - 导出按真实帧率量化对齐的 **FCPXML v1.9**（23.976 / 29.97 / 59.94 及整数帧率，纯音频自动标记 `hasVideo="0"`）与 **CMX 3600 `.edl`**（支持 29.97 / 59.94 SMPTE Drop-Frame 时间码）。
  - 支持一键复制 **YouTube/B站 章节时间戳**、导出/导入兼容 LosslessCut 的 **CSV 切点标记**（支持 `Ctrl+Z` 撤销）、一键反选保留/删掉片段（`Shift + I`），支持在精确模式/纯音频导出时启用 `-16 LUFS` 响度均衡与 10ms 消爆音微淡入淡出，并支持单帧截图（`.jpg`）。

## 安装方式

### 预编译安装包

在 [Releases](https://github.com/Mresyzz/SnipFlow/releases) 下载：

- **Windows**：`snipflow-v*-x86_64-pc-windows-msvc.zip`（内置 `ffmpeg.exe` 与 `ffprobe.exe`）
- **macOS (Apple Silicon / Intel)**：`snipflow-v*-{aarch64,x86_64}-apple-darwin.tar.gz`
- **Linux (`x86_64`)**：`snipflow-v*-x86_64-unknown-linux-gnu.tar.gz`

### 一键脚本（Linux & macOS）

```bash
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | bash
# 仅安装无头 CLI（Linux x86_64 为静态 musl 构建，零 GTK/WebKit 依赖）：
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | SNIPFLOW_VARIANT=cli bash
```

### Cargo

需提前安装 Rust 且 `PATH` 中包含 `ffmpeg` 与 `ffprobe`：

```bash
cargo install snipflow
```

## 命令行用法

Release 包同时附带独立无头二进制 `snipflow-cli` / `snipflow-cli.exe`（Linux 下零 GTK/WebKit 依赖，适合服务器/Docker/CI）：

```bash
snipflow                                                          # 启动桌面端
snipflow video.mp4                                                # 直接在桌面端打开文件（支持系统“打开方式”）
snipflow-cli --info input.mp4 --json                              # 检查编码流、时长与关键帧信息
snipflow-cli --cut input.mp4 00:12.5 01:05.0 out.mp4 --mode smart --track 0
snipflow-cli --cli input.mp4 output.mp4 --padding 0.12 --mode smart
snipflow-cli --cli input.mp4 output.mp4 --transcript talk.srt --remove-fillers --chapters
snipflow-cli transcribe input.mp4 --whisper-model ggml-base.bin talk.srt --language zh --chapters
snipflow-cli --cli input.mp4 output.mp4 --segments cuts.csv --chapters --mode exact --normalize
snipflow-cli --batch ./raw --out-dir ./out --db -32 --padding 0.06 --mode smart --nle --chapters
snipflow-cli --snapshot input.mp4 00:12.5 frame.jpg
snipflow-cli --audio input.mp4 audio.m4a --track 1 --normalize
snipflow-cli --version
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
| `Shift + I` | 反选保留与删除片段 |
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
cargo build --release --no-default-features --bin snipflow-cli   # 独立无头 CLI（无 GUI 依赖）
```

本地热更新开发：

```bash
npm --prefix ui run dev
cargo run --no-default-features --features gui
```

## 开源协议

基于 [GNU General Public License v3.0 (GPL-3.0-or-later)](LICENSE) 协议开源。

## 说明

部分代码和文档在编写时用到了 AI 辅助。剪辑重要素材前建议留好备份，遇到问题直接提 Issue 就行。
