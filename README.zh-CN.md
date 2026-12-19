<p align="center">
  <img src="assets/logo.svg" alt="SnipFlow Logo" width="96" height="96" />
</p>

<h1 align="center">SnipFlow</h1>

<p align="center">
  基于 Rust、Tauri 与 FFmpeg 的本地视频剪辑工具，支持无损流拷贝、智能跳过静音与 NLE 时间线导出。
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

## 功能特性

- **三种剪辑导出模式**：
  - **Smart Cut（`smart_copy`）**：当入点位于两个关键帧之间时，仅重新编码入点到首个关键帧之间的局部片段，其余主体部分走流拷贝并无缝拼接。
  - **Lossless（`stream_copy`）**：纯 `-c copy` 直接截取/封装，带关键帧对齐提示与磁吸对齐。
  - **Exact（`exact_frame`）**：使用 `libx264`（`-preset ultrafast -crf 18`）快速重编码，用于需要严格帧精确边界或异常 VFR 视频源。
- **静音检测与剔除**：
  - 检测阶段通过 FFmpeg `highpass=f=85,lowpass=f=7800` 音频滤镜接入 `silencedetect` 与 `volumedetect`，减弱低频底噪对静音判断的干扰；导出视频时保持原始音频流不变。
  - 语音片段前后默认保留 60ms 呼吸余量，并过滤短于 0.2s 的零星杂音片段。
  - 支持一键自动测算阈值（`volumedetect`）、播放时实时跳过静音预览，以及多音轨切换。
- **高光时刻标记**：
  - 结合频段过滤后的 EBU R128 响度峰值（`120Hz–6000Hz`）与关键帧场景变化检测（`-skip_frame nokey`），标记高光位置并支持一键生成高光片段列表。
- **NLE 时间线与媒体工具**：
  - 导出 **CMX 3600 `.edl`** 与 **FCPXML v1.9 `.fcpxml`**，可导入 DaVinci Resolve、Premiere Pro 或 Final Cut Pro 继续精剪。
  - 支持保留全部音轨与字幕流（`-map 0:v:0? -map 0:a? -map 0:s?`），支持合并导出、分片批量导出、音频流提取（GUI 默认 `.m4a`，CLI 支持 `.m4a`/`.mp3`/`.wav`）及单帧截图（`.jpg`）。

---

## 安装方式

### 预编译安装包

在 [Releases](https://github.com/Mresyzz/SnipFlow/releases) 页面下载对应平台的归档包：

- **Windows**: `snipflow-v*-x86_64-pc-windows-msvc.zip`（内置 `ffmpeg.exe` 与 `ffprobe.exe`）
- **macOS (Apple Silicon)**: `snipflow-v*-aarch64-apple-darwin.tar.gz`
- **macOS (Intel)**: `snipflow-v*-x86_64-apple-darwin.tar.gz`
- **Linux (`x86_64`)**: `snipflow-v*-x86_64-unknown-linux-gnu.tar.gz`

### 一键安装脚本（Linux & macOS）

将可执行文件安装到 `~/.local/bin`，并检测本地 `ffmpeg` 依赖：

```bash
curl -fsSL https://raw.githubusercontent.com/Mresyzz/SnipFlow/main/install.sh | bash
```

### 通过 Cargo (crates.io) 安装

需已安装 Rust 工具链，且系统 `PATH` 中包含 `ffmpeg` 与 `ffprobe`：

```bash
cargo install snipflow
```

---

## 命令行（CLI）用法

```bash
# 启动桌面图形界面
snipflow

# 单文件自动剔除静音并使用 Smart Cut 导出
snipflow --cli input.mp4 output.mp4

# 批量处理整个目录或指定文件，自定义静音阈值并同步生成 EDL/FCPXML
snipflow --batch ./recordings --out-dir ./cleaned --db -32 --min-silence 0.5 --mode smart --nle

# 提取第 12.5 秒的原始视频帧截图
snipflow --snapshot input.mp4 12.5 frame.jpg

# 提取音频流（.m4a 无损拷贝，或导出为 .mp3 / .wav）
snipflow --audio input.mp4 audio.m4a
```

---

## 快捷键列表

| 快捷键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `J` | 后退 2 秒 |
| `L` | 循环切换播放速度（`1x` / `1.5x` / `2x` / `4x`） |
| `←` / `→` | 后退 / 前进 1 帧（`0.04s`） |
| `Shift + ←` / `→` | 跳转至上一个 / 下一个 I-frame 关键帧 |
| `S` | 开关“跳过静音”实时预览 |
| `I` / `O` | 在播放头位置设置入点 / 出点 |
| `X` | 在播放头位置切分当前片段 |
| `Delete` / `Backspace` | 移除当前选中的片段 |
| `+` / `-` | 放大 / 缩小时间轴 |
| `Ctrl + Z` / `Ctrl + Y`（或 `Ctrl + Shift + Z`） | 撤销 / 重做片段编辑 |
| `Ctrl + O` | 打开或切换视频文件 |
| `Ctrl + I` | 打开 / 关闭媒体信息弹窗 |
| `P` | 保存当前帧截图（`.jpg`） |
| `Enter` | 导出当前选区 |

---

## 从源码构建与本地开发

前置依赖：Rust 工具链、Node.js 18+，以及 `PATH` 中的 `ffmpeg` / `ffprobe`（Linux 还需安装 Tauri 所需的 WebKitGTK / GTK3 开发库）。

```bash
# 构建前端产物并编译 Release 二进制
npm --prefix ui install
npm --prefix ui run build
cargo build --release
```

如需启用前端热更新进行本地开发：

```bash
# 终端 1：启动 Vite 开发服务器（http://localhost:5173）
npm --prefix ui run dev

# 终端 2：以开发模式运行 Tauri（禁用内嵌前端资源）
cargo run --no-default-features
```

---

## 开源协议

基于 [GNU General Public License v3.0 (GPL-3.0-or-later)](LICENSE) 协议开源。

---

## 说明

本项目在开发过程中使用了 AI 辅助编写部分代码与文档。虽然核心功能已经过测试，但仍可能存在边界情况或平台兼容问题。处理重要视频素材前建议保留原文件备份，如遇到问题欢迎提交 Issue 反馈。
