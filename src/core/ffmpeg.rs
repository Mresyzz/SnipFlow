use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use serde::{Deserialize, Serialize};
use crate::error::{Result, SnipFlowError};

const MAX_CAPTURED_STDOUT_BYTES: usize = 64 * 1024 * 1024;
const MAX_CAPTURED_STDERR_BYTES: usize = 8 * 1024 * 1024;

type BinaryCacheKey = (String, String, String, String);
static BINARY_CACHE: OnceLock<Mutex<HashMap<BinaryCacheKey, PathBuf>>> = OnceLock::new();

fn binary_cache() -> &'static Mutex<HashMap<BinaryCacheKey, PathBuf>> {
    BINARY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_stream_capped<R: Read>(mut reader: R, max_bytes: usize, keep_tail: bool) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() < max_bytes {
                    let take = n.min(max_bytes - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                    if keep_tail && n > take {
                        let overflow = n - take;
                        if overflow >= max_bytes {
                            buf.clear();
                            buf.extend_from_slice(&chunk[n - max_bytes..n]);
                        } else {
                            buf.drain(..overflow);
                            buf.extend_from_slice(&chunk[take..n]);
                        }
                    }
                } else if keep_tail && max_bytes > 0 {
                    if n >= max_bytes {
                        buf.clear();
                        buf.extend_from_slice(&chunk[n - max_bytes..n]);
                    } else {
                        buf.drain(..n);
                        buf.extend_from_slice(&chunk[..n]);
                    }
                }
            }
            Err(_) => break,
        }
    }
    buf
}

fn sanitize_color_tag(raw: Option<String>) -> Option<String> {
    let val = raw?;
    let trimmed = val.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("unknown")
        || trimmed.eq_ignore_ascii_case("unspecified")
        || trimmed.eq_ignore_ascii_case("reserved")
    {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

fn sanitize_sample_aspect_ratio(raw: Option<String>) -> Option<String> {
    let val = raw?;
    let trimmed = val.trim();
    let (num_str, den_str) = trimmed.split_once(':')?;
    let num = num_str.trim().parse::<u32>().ok()?;
    let den = den_str.trim().parse::<u32>().ok()?;
    (num > 0 && den > 0).then(|| format!("{num}:{den}"))
}

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000; // Suppress child console flash on Windows GUI launches

pub const FFMPEG_PROTOCOL_WHITELIST: &str = "file,pipe";

pub fn is_supported_media_ext(ext: &str) -> bool {
    matches!(
        ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str(),
        "mp4"
            | "mkv"
            | "mov"
            | "webm"
            | "avi"
            | "flv"
            | "ts"
            | "m4v"
            | "mp3"
            | "wav"
            | "m4a"
            | "flac"
            | "ogg"
            | "aac"
    )
}

pub fn is_supported_media_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(is_supported_media_ext)
        .unwrap_or(false)
}

pub fn is_supported_snapshot_ext(ext: &str) -> bool {
    matches!(
        ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str(),
        "jpg" | "jpeg" | "png" | "webp"
    )
}

pub fn sanitize_extension(ext: &str) -> Option<String> {
    let clean = ext.trim().trim_start_matches('.');
    if clean.is_empty() || clean.len() > 10 {
        return None;
    }
    if clean.chars().all(|c| c.is_ascii_alphanumeric()) {
        Some(clean.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn prepare_ffmpeg_input_path(path: &Path) -> Result<PathBuf> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() {
        return Err(SnipFlowError::ParseError(
            "Input media path cannot be empty".to_string(),
        ));
    }
    if raw.contains('\0') || raw.contains('\r') || raw.contains('\n') {
        return Err(SnipFlowError::ParseError(
            "Input media path contains invalid control characters".to_string(),
        ));
    }
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path))
    }
}

pub fn prepare_ffmpeg_output_path(path: &Path) -> Result<PathBuf> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() {
        return Err(SnipFlowError::ParseError(
            "Output media path cannot be empty".to_string(),
        ));
    }
    if raw.contains('\0') || raw.contains('\r') || raw.contains('\n') {
        return Err(SnipFlowError::ParseError(
            "Output media path contains invalid control characters".to_string(),
        ));
    }
    if raw.contains("://") {
        return Err(SnipFlowError::ParseError(
            "Output media path cannot use URI protocol schemes".to_string(),
        ));
    }
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path))
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct AudioStreamInfo {
    pub stream_index: usize,
    pub track_index: usize,
    pub codec: String,
    pub channels: u32,
    #[serde(default)]
    pub sample_rate: Option<u32>,
    #[serde(default)]
    pub bit_rate: Option<u64>,
    pub title: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleStreamInfo {
    pub stream_index: usize,
    pub track_index: usize,
    pub codec: String,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub is_forced: bool,
}

fn is_generic_subtitle_handler(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "subtitlehandler"
            | "texthandler"
            | "core media closed caption"
            | "closed caption handler"
            | "subtitle"
    )
}

fn extract_stream_disposition_flag(disposition: Option<&serde_json::Value>, key: &str) -> bool {
    disposition
        .and_then(|d| d.get(key))
        .and_then(|v| v.as_i64())
        .is_some_and(|n| n == 1)
}

fn extract_stream_tag(tags: Option<&serde_json::Value>, key: &str) -> Option<String> {
    let tags_obj = tags?.as_object()?;
    let direct = tags_obj
        .get(key)
        .or_else(|| {
            tags_obj
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
                .map(|(_, v)| v)
        })
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(direct.to_string())
}

fn extract_language_tag(tags: Option<&serde_json::Value>) -> Option<String> {
    let lang = extract_stream_tag(tags, "language")?;
    if lang.eq_ignore_ascii_case("und") || lang.eq_ignore_ascii_case("unknown") {
        None
    } else {
        Some(lang)
    }
}

fn parse_rotation_value(val: &serde_json::Value) -> Option<i32> {
    if let Some(n) = val.as_i64() {
        return i32::try_from(n).ok();
    }
    if let Some(f) = val.as_f64() {
        if f.is_finite() {
            return Some(f.round() as i32);
        }
    }
    if let Some(s) = val.as_str() {
        if let Ok(f) = s.trim().parse::<f64>() {
            if f.is_finite() {
                return Some(f.round() as i32);
            }
        }
    }
    None
}

pub fn extract_stream_rotation(
    side_data_list: Option<&[serde_json::Value]>,
    tags: Option<&serde_json::Value>,
) -> Option<i32> {
    if let Some(items) = side_data_list {
        for item in items {
            if let Some(rot_val) = item.get("rotation") {
                if let Some(deg) = parse_rotation_value(rot_val) {
                    let norm = deg.rem_euclid(360);
                    if norm != 0 {
                        return Some(norm);
                    }
                }
            }
        }
    }

    if let Some(raw_tag) = extract_stream_tag(tags, "rotate") {
        if let Ok(f) = raw_tag.parse::<f64>() {
            if f.is_finite() {
                let norm = (f.round() as i32).rem_euclid(360);
                if norm != 0 {
                    return Some(norm);
                }
            }
        }
    }

    None
}

pub fn parse_time_spec(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.starts_with('+') {
        return None;
    }

    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() > 3 {
        return None;
    }

    let parse_non_neg_decimal = |s: &str, allow_fraction: bool| -> Option<f64> {
        let p = s.trim();
        if p.is_empty() {
            return None;
        }
        let mut dot_seen = false;
        let mut digit_seen = false;
        for ch in p.chars() {
            if ch.is_ascii_digit() {
                digit_seen = true;
            } else if ch == '.' && allow_fraction && !dot_seen {
                dot_seen = true;
            } else {
                return None;
            }
        }
        if !digit_seen {
            return None;
        }
        let v = p.parse::<f64>().ok()?;
        (v.is_finite() && v >= 0.0).then_some(v)
    };

    let total = match parts.as_slice() {
        [sec_str] => parse_non_neg_decimal(sec_str, true)?,
        [min_str, sec_str] => {
            let mm = parse_non_neg_decimal(min_str, false)?;
            let ss = parse_non_neg_decimal(sec_str, true)?;
            if ss >= 60.0 {
                return None;
            }
            mm * 60.0 + ss
        }
        [hr_str, min_str, sec_str] => {
            let hh = parse_non_neg_decimal(hr_str, false)?;
            let mm = parse_non_neg_decimal(min_str, false)?;
            let ss = parse_non_neg_decimal(sec_str, true)?;
            if mm >= 60.0 || ss >= 60.0 {
                return None;
            }
            hh * 3600.0 + mm * 60.0 + ss
        }
        _ => return None,
    };

    total.is_finite().then_some(total)
}

pub fn is_attached_pic_stream(disposition: Option<&serde_json::Value>) -> bool {
    let Some(val) = disposition.and_then(|d| d.get("attached_pic")) else {
        return false;
    };
    val.as_i64() == Some(1) || val.as_u64() == Some(1) || val.as_bool() == Some(true)
}

pub fn parse_duration_tag_str(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("n/a") {
        return None;
    }

    if let Ok(sec) = trimmed.parse::<f64>() {
        if sec.is_finite() && sec > 0.0 {
            return Some(sec);
        }
    }

    // Parse HH:MM:SS.mmmmmm format (used in MKV/WebM stream tags)
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() == 3 {
        let hh = parts[0].trim().parse::<f64>().ok()?;
        let mm = parts[1].trim().parse::<f64>().ok()?;
        let ss = parts[2].trim().parse::<f64>().ok()?;
        let total = hh * 3600.0 + mm * 60.0 + ss;
        if total.is_finite() && total > 0.0 {
            return Some(total);
        }
    }

    None
}

pub fn find_binary(binary_name: &str) -> Result<PathBuf> {
    let env_key = format!("SNIPFLOW_{}", binary_name.to_uppercase());
    let generic_env = format!("{}_PATH", binary_name.to_uppercase());
    let env_custom = std::env::var(&env_key).unwrap_or_default();
    let env_generic = std::env::var(&generic_env).unwrap_or_default();
    let env_path = std::env::var("PATH").unwrap_or_default();
    let cache_key = (
        binary_name.to_ascii_lowercase(),
        env_custom.clone(),
        env_generic.clone(),
        env_path.clone(),
    );

    {
        let guard = binary_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.get(&cache_key) {
            if !cached.is_absolute() || cached.is_file() {
                return Ok(cached.clone());
            }
        }
    }

    let resolved = find_binary_uncached(binary_name, &env_custom, &env_generic, &env_path)?;
    {
        let mut guard = binary_cache().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(cache_key, resolved.clone());
    }
    Ok(resolved)
}

fn find_binary_uncached(
    binary_name: &str,
    env_custom: &str,
    env_generic: &str,
    env_path: &str,
) -> Result<PathBuf> {
    if !env_custom.is_empty() {
        let path = PathBuf::from(env_custom);
        if path.is_file() {
            return Ok(path);
        }
    }

    if !env_generic.is_empty() {
        let path = PathBuf::from(env_generic);
        if path.is_file() {
            return Ok(path);
        }
    }

    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(parent) = current_exe.parent() {
            let direct_candidate = parent.join(format_exe_name(binary_name));
            if direct_candidate.is_file() {
                return Ok(direct_candidate);
            }
            let bin_candidate = parent.join("bin").join(format_exe_name(binary_name));
            if bin_candidate.is_file() {
                return Ok(bin_candidate);
            }
        }
    }

    if let Ok(user_home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let home_bin = PathBuf::from(user_home)
            .join(".snipflow")
            .join("bin")
            .join(format_exe_name(binary_name));
        if home_bin.is_file() {
            return Ok(home_bin);
        }
    }

    if let Ok(appdata) = std::env::var("APPDATA") {
        let appdata_bin = PathBuf::from(appdata)
            .join("SnipFlow")
            .join("bin")
            .join(format_exe_name(binary_name));
        if appdata_bin.is_file() {
            return Ok(appdata_bin);
        }
    }

    let exe_name = format_exe_name(binary_name);
    if !env_path.is_empty() {
        for dir in std::env::split_paths(env_path) {
            let candidate = dir.join(&exe_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    let mut probe_cmd = Command::new(&exe_name);
    probe_cmd.arg("-version");
    apply_platform_flags(&mut probe_cmd);

    match probe_cmd.output() {
        Ok(out) if out.status.success() => Ok(PathBuf::from(exe_name)),
        _ => Err(SnipFlowError::BinaryNotFound {
            binary: binary_name.to_string(),
        }),
    }
}

pub fn format_exe_name(base: &str) -> String {
    if cfg!(target_os = "windows") && !base.ends_with(".exe") {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

pub fn get_internal_bin_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("SnipFlow").join("bin");
    }
    if let Ok(user_home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        return PathBuf::from(user_home).join(".snipflow").join("bin");
    }
    PathBuf::from("bin")
}

pub fn apply_platform_flags(command: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

pub fn summarize_command_stderr(stderr: &str) -> String {
    let filtered: Vec<&str> = stderr
        .lines()
        .map(str::trim_end)
        .filter(|line| {
            let trimmed = line.trim_start();
            !trimmed.is_empty()
                && !trimmed.starts_with("ffmpeg version ")
                && !trimmed.starts_with("ffprobe version ")
                && !trimmed.starts_with("built with ")
                && !trimmed.starts_with("configuration:")
                && !trimmed.starts_with("Copyright (c)")
                && !trimmed.starts_with("libav")
                && !trimmed.starts_with("libsw")
                && !trimmed.starts_with("libpostproc")
        })
        .collect();

    let source = if filtered.is_empty() {
        stderr.trim().to_string()
    } else {
        let skip = filtered.len().saturating_sub(6);
        filtered[skip..].join("\n")
    };

    let char_count = source.chars().count();
    if char_count > 500 {
        source.chars().skip(char_count - 500).collect()
    } else {
        source
    }
}

fn finish_command_output(desc: &str, elapsed_ms: f64, output: Output) -> Result<Output> {
    if !output.status.success() {
        let stderr_str = String::from_utf8_lossy(&output.stderr).to_string();
        let summary = summarize_command_stderr(&stderr_str);
        log::error!(
            target: "ffmpeg",
            "{desc} failed (exit={:?}, {:.1}ms): {}",
            output.status.code(),
            elapsed_ms,
            if summary.is_empty() {
                "<empty stderr>"
            } else {
                &summary
            }
        );
        return Err(SnipFlowError::CommandExecutionFailed {
            command: desc.to_string(),
            exit_code: output.status.code(),
            stderr: summary,
        });
    }

    log::info!(target: "ffmpeg", "{desc} ok ({elapsed_ms:.1}ms)");
    Ok(output)
}

pub fn run_command(command: &mut Command, desc: &str) -> Result<Output> {
    apply_platform_flags(command);
    command.stdin(Stdio::null());

    let program = command.get_program().to_string_lossy().to_string();
    log::debug!(target: "ffmpeg", "Running {desc} via {program}");

    let t0 = std::time::Instant::now();
    let output = match command.output() {
        Ok(out) => out,
        Err(err) => {
            log::error!(target: "ffmpeg", "{desc} spawn failed: {err}");
            return Err(err.into());
        }
    };
    finish_command_output(desc, t0.elapsed().as_secs_f64() * 1000.0, output)
}

pub fn run_command_cancellable(
    command: &mut Command,
    desc: &str,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Output> {
    let Some(flag) = cancel_flag else {
        return run_command(command, desc);
    };
    if flag.load(Ordering::Relaxed) {
        return Err(SnipFlowError::Cancelled);
    }

    apply_platform_flags(command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let program = command.get_program().to_string_lossy().to_string();
    log::debug!(target: "ffmpeg", "Running cancellable {desc} via {program}");

    let t0 = std::time::Instant::now();
    let mut child = match command.spawn() {
        Ok(c) => c,
        Err(err) => {
            log::error!(target: "ffmpeg", "{desc} spawn failed: {err}");
            return Err(err.into());
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || -> Vec<u8> {
        stdout_pipe
            .map(|r| read_stream_capped(r, MAX_CAPTURED_STDOUT_BYTES, false))
            .unwrap_or_default()
    });
    let err_handle = std::thread::spawn(move || -> Vec<u8> {
        stderr_pipe
            .map(|r| read_stream_capped(r, MAX_CAPTURED_STDERR_BYTES, true))
            .unwrap_or_default()
    });

    let status = loop {
        if flag.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = out_handle.join();
            let _ = err_handle.join();
            log::info!(target: "ffmpeg", "{desc} cancelled");
            return Err(SnipFlowError::Cancelled);
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(40)),
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                log::error!(target: "ffmpeg", "{desc} wait failed: {err}");
                return Err(err.into());
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    finish_command_output(
        desc,
        t0.elapsed().as_secs_f64() * 1000.0,
        Output {
            status,
            stdout,
            stderr,
        },
    )
}

pub fn parse_ffmpeg_progress_out_time_sec(line: &str) -> Option<f64> {
    let trimmed = line.trim();
    let (key, val) = trimmed.split_once('=')?;
    let key = key.trim();
    let val = val.trim();
    if val.is_empty() || val.eq_ignore_ascii_case("n/a") {
        return None;
    }

    match key {
        "out_time_us" | "out_time_ms" => {
            let us = val.parse::<i64>().ok()?;
            if us >= 0 {
                Some((us as f64) / 1_000_000.0)
            } else {
                None
            }
        }
        "out_time" => {
            if val.starts_with('-') {
                return None;
            }
            if val == "00:00:00.000000" || val == "00:00:00" {
                return Some(0.0);
            }
            parse_duration_tag_str(val)
        }
        _ => None,
    }
}

pub fn run_command_cancellable_with_stdout_lines<F>(
    command: &mut Command,
    desc: &str,
    cancel_flag: Option<&AtomicBool>,
    on_line: F,
) -> Result<Output>
where
    F: Fn(&str) + Sync,
{
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    apply_platform_flags(command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let program = command.get_program().to_string_lossy().to_string();
    log::debug!(target: "ffmpeg", "Running streaming {desc} via {program}");

    let t0 = std::time::Instant::now();
    let mut child = match command.spawn() {
        Ok(c) => c,
        Err(err) => {
            log::error!(target: "ffmpeg", "{desc} spawn failed: {err}");
            return Err(err.into());
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let mut cancelled = false;
    let mut wait_result: Option<std::io::Result<std::process::ExitStatus>> = None;
    let mut stderr = Vec::new();

    std::thread::scope(|scope| {
        let out_handle = scope.spawn(|| {
            if let Some(r) = stdout_pipe {
                let mut reader = BufReader::new(r);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            let clean = line.trim_end_matches(['\r', '\n']);
                            if !clean.is_empty() {
                                on_line(clean);
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
        });
        let err_handle = scope.spawn(|| -> Vec<u8> {
            stderr_pipe
                .map(|r| read_stream_capped(r, MAX_CAPTURED_STDERR_BYTES, true))
                .unwrap_or_default()
        });

        let status_res = loop {
            if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                cancelled = true;
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            match child.try_wait() {
                Ok(Some(s)) => break Some(Ok(s)),
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(40)),
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Some(Err(err));
                }
            }
        };

        wait_result = status_res;
        let _ = out_handle.join();
        stderr = err_handle.join().unwrap_or_default();
    });

    if cancelled {
        log::info!(target: "ffmpeg", "{desc} cancelled");
        return Err(SnipFlowError::Cancelled);
    }

    let status = match wait_result {
        Some(Ok(s)) => s,
        Some(Err(err)) => {
            log::error!(target: "ffmpeg", "{desc} wait failed: {err}");
            return Err(err.into());
        }
        None => {
            return Err(SnipFlowError::Cancelled);
        }
    };

    finish_command_output(
        desc,
        t0.elapsed().as_secs_f64() * 1000.0,
        Output {
            status,
            stdout: Vec::new(),
            stderr,
        },
    )
}

pub fn get_duration(video_path: &Path) -> Result<f64> {
    let validation = validate_media_file(video_path)?;
    if validation.duration > 0.0 {
        return Ok(validation.duration);
    }

    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let ffprobe_path = find_binary("ffprobe")?;
    let mut cmd = Command::new(ffprobe_path);
    cmd.args([
        "-v", "error",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-show_entries", "format=duration:stream=duration:stream_tags=DURATION,duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
    ]);
    cmd.arg(&safe_path);

    let output = run_command(&mut cmd, "ffprobe probe duration")?;
    let stdout_str = String::from_utf8_lossy(&output.stdout);

    for line in stdout_str.lines() {
        if let Some(sec) = parse_duration_tag_str(line) {
            return Ok(sec);
        }
    }

    Err(SnipFlowError::ParseError(format!(
        "Unable to determine media duration for '{}'",
        video_path.display()
    )))
}

#[derive(Deserialize)]
struct FFprobeStream {
    index: usize,
    codec_name: Option<String>,
    channels: Option<u32>,
    sample_rate: Option<String>,
    bit_rate: Option<String>,
    tags: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct FFprobeOutput {
    streams: Option<Vec<FFprobeStream>>,
}

pub fn get_audio_streams(video_path: &Path) -> Result<Vec<AudioStreamInfo>> {
    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let ffprobe_path = find_binary("ffprobe")?;
    let mut cmd = Command::new(ffprobe_path);
    cmd.args([
        "-v", "error",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-select_streams", "a",
        "-show_entries", "stream=index,codec_name,channels,sample_rate,bit_rate:stream_tags=title,language",
        "-of", "json",
    ]);
    cmd.arg(&safe_path);

    let output = run_command(&mut cmd, "ffprobe extract audio tracks")?;
    let json_str = String::from_utf8_lossy(&output.stdout);

    let parsed: FFprobeOutput = serde_json::from_str(&json_str)
        .map_err(|e| SnipFlowError::ParseError(format!("Invalid ffprobe json: {e}")))?;

    let mut tracks = Vec::new();
    if let Some(streams) = parsed.streams {
        for (track_idx, s) in streams.into_iter().enumerate() {
            let title = extract_stream_tag(s.tags.as_ref(), "title");
            let language = extract_language_tag(s.tags.as_ref());
            let sample_rate = s
                .sample_rate
                .as_deref()
                .and_then(|v| v.trim().parse::<u32>().ok())
                .filter(|&r| r > 0);
            let bit_rate = s
                .bit_rate
                .as_deref()
                .and_then(|v| v.trim().parse::<u64>().ok())
                .filter(|&b| b > 0);

            tracks.push(AudioStreamInfo {
                stream_index: s.index,
                track_index: track_idx,
                codec: s.codec_name.unwrap_or_else(|| "unknown".to_string()),
                channels: s.channels.unwrap_or(2),
                sample_rate,
                bit_rate,
                title,
                language,
            });
        }
    }

    Ok(tracks)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaContainerValidation {
    pub is_valid: bool,
    pub format_name: String,
    pub duration: f64,
    pub has_video: bool,
    pub has_audio: bool,
    #[serde(default)]
    pub has_subtitles: bool,
    #[serde(default)]
    pub subtitle_codecs: Vec<String>,
    #[serde(default)]
    pub subtitle_tracks: Vec<SubtitleStreamInfo>,
    pub video_codec: Option<String>,
    #[serde(default)]
    pub video_profile: Option<String>,
    #[serde(default)]
    pub video_level: Option<i32>,
    #[serde(default)]
    pub video_pix_fmt: Option<String>,
    #[serde(default)]
    pub color_space: Option<String>,
    #[serde(default)]
    pub color_primaries: Option<String>,
    #[serde(default)]
    pub color_transfer: Option<String>,
    #[serde(default)]
    pub color_range: Option<String>,
    #[serde(default)]
    pub sample_aspect_ratio: Option<String>,
    pub audio_codec: Option<String>,
    #[serde(default)]
    pub audio_sample_rate: Option<u32>,
    #[serde(default)]
    pub audio_channels: Option<u32>,
    #[serde(default)]
    pub audio_bit_rate: Option<u64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(default)]
    pub fps: Option<f64>,
    #[serde(default)]
    pub video_time_base: Option<u32>,
    #[serde(default)]
    pub file_size_bytes: Option<u64>,
    #[serde(default)]
    pub bit_rate: Option<u64>,
    #[serde(default)]
    pub rotation: Option<i32>,
    pub error_message: Option<String>,
}

#[derive(Deserialize)]
struct FFprobeFormatSection {
    format_name: Option<String>,
    duration: Option<String>,
    size: Option<String>,
    bit_rate: Option<String>,
}

#[derive(Deserialize)]
struct FFprobeStreamSection {
    index: Option<usize>,
    codec_type: Option<String>,
    codec_name: Option<String>,
    profile: Option<String>,
    level: Option<i32>,
    pix_fmt: Option<String>,
    color_space: Option<String>,
    color_primaries: Option<String>,
    color_transfer: Option<String>,
    color_range: Option<String>,
    sample_aspect_ratio: Option<String>,
    sample_rate: Option<String>,
    bit_rate: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    channels: Option<u32>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    time_base: Option<String>,
    duration: Option<String>,
    disposition: Option<serde_json::Value>,
    tags: Option<serde_json::Value>,
    side_data_list: Option<Vec<serde_json::Value>>,
}

#[derive(Deserialize)]
struct FFprobeValidationJson {
    format: Option<FFprobeFormatSection>,
    streams: Option<Vec<FFprobeStreamSection>>,
}

pub fn parse_frame_rate(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("n/a") {
        return None;
    }

    let fps = if let Some((num_str, den_str)) = trimmed.split_once('/') {
        let num = num_str.trim().parse::<f64>().ok()?;
        let den = den_str.trim().parse::<f64>().ok()?;
        if den <= 0.0 || num <= 0.0 {
            return None;
        }
        num / den
    } else {
        trimmed.parse::<f64>().ok()?
    };

    if fps.is_finite() && fps > 0.0 && fps <= 240.0 {
        Some((fps * 1000.0).round() / 1000.0)
    } else {
        None
    }
}

pub fn parse_time_base_den(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    let (num_str, den_str) = trimmed.split_once('/')?;
    let num = num_str.trim().parse::<u32>().ok()?;
    let den = den_str.trim().parse::<u32>().ok()?;
    if num == 1 && den > 0 && den <= 10_000_000 {
        Some(den)
    } else {
        None
    }
}

fn invalid_validation(msg: impl Into<String>) -> MediaContainerValidation {
    MediaContainerValidation {
        is_valid: false,
        format_name: String::new(),
        duration: 0.0,
        has_video: false,
        has_audio: false,
        has_subtitles: false,
        subtitle_codecs: Vec::new(),
        subtitle_tracks: Vec::new(),
        video_codec: None,
        video_profile: None,
        video_level: None,
        video_pix_fmt: None,
        color_space: None,
        color_primaries: None,
        color_transfer: None,
        color_range: None,
        sample_aspect_ratio: None,
        audio_codec: None,
        audio_sample_rate: None,
        audio_channels: None,
        audio_bit_rate: None,
        width: None,
        height: None,
        fps: None,
        video_time_base: None,
        file_size_bytes: None,
        bit_rate: None,
        rotation: None,
        error_message: Some(msg.into()),
    }
}

pub fn probe_media_summary(video_path: &Path) -> Result<(MediaContainerValidation, Vec<AudioStreamInfo>)> {
    if !video_path.exists() {
        return Ok((
            invalid_validation(format!("File does not exist: {}", video_path.display())),
            Vec::new(),
        ));
    }

    let disk_file_size = std::fs::metadata(video_path).ok().map(|m| m.len());
    if disk_file_size == Some(0) {
        return Ok((invalid_validation("File is empty (0 bytes)."), Vec::new()));
    }

    let ffprobe_path = match find_binary("ffprobe") {
        Ok(p) => p,
        Err(e) => {
            return Ok((
                invalid_validation(format!("ffprobe binary not available: {e}")),
                Vec::new(),
            ));
        }
    };

    let safe_path = match prepare_ffmpeg_input_path(video_path) {
        Ok(p) => p,
        Err(e) => return Ok((invalid_validation(e.to_string()), Vec::new())),
    };

    let mut cmd = Command::new(ffprobe_path);
    cmd.args([
        "-v", "error",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-show_format",
        "-show_streams",
        "-of", "json",
    ]);
    cmd.arg(&safe_path);

    let output = match run_command(&mut cmd, "ffprobe preflight validation") {
        Ok(o) => o,
        Err(e) => {
            return Ok((
                invalid_validation(format!("Corrupt or unsupported container format: {e}")),
                Vec::new(),
            ));
        }
    };

    let json_str = String::from_utf8_lossy(&output.stdout);
    let parsed: FFprobeValidationJson = match serde_json::from_str(&json_str) {
        Ok(p) => p,
        Err(e) => {
            return Ok((
                invalid_validation(format!("Malformed metadata stream: {e}")),
                Vec::new(),
            ));
        }
    };

    let format_name = parsed
        .format
        .as_ref()
        .and_then(|f| f.format_name.clone())
        .unwrap_or_else(|| "unknown".to_string());

    let file_size_bytes = parsed
        .format
        .as_ref()
        .and_then(|f| f.size.as_deref())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&n| n > 0)
        .or(disk_file_size);

    let bit_rate = parsed
        .format
        .as_ref()
        .and_then(|f| f.bit_rate.as_deref())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&n| n > 0);

    let mut duration = parsed
        .format
        .as_ref()
        .and_then(|f| f.duration.as_deref())
        .and_then(parse_duration_tag_str)
        .unwrap_or(0.0);

    let mut has_video = false;
    let mut has_audio = false;
    let mut has_subtitles = false;
    let mut subtitle_codecs = Vec::new();
    let mut subtitle_tracks = Vec::new();
    let mut video_codec = None;
    let mut video_profile = None;
    let mut video_level = None;
    let mut video_pix_fmt = None;
    let mut color_space = None;
    let mut color_primaries = None;
    let mut color_transfer = None;
    let mut color_range = None;
    let mut sample_aspect_ratio = None;
    let mut audio_codec = None;
    let mut audio_sample_rate = None;
    let mut audio_channels = None;
    let mut audio_bit_rate = None;
    let mut width = None;
    let mut height = None;
    let mut fps = None;
    let mut video_time_base = None;
    let mut rotation = None;
    let mut audio_tracks = Vec::new();

    if let Some(streams) = parsed.streams {
        for (pos, s) in streams.into_iter().enumerate() {
            if duration <= 0.0 {
                if let Some(d_str) = s.duration.as_deref() {
                    if let Some(d) = parse_duration_tag_str(d_str) {
                        duration = duration.max(d);
                    }
                }
                if let Some(tags) = s.tags.as_ref() {
                    let tag_dur = tags
                        .get("DURATION")
                        .or_else(|| tags.get("duration"))
                        .and_then(|v| v.as_str())
                        .and_then(parse_duration_tag_str);
                    if let Some(d) = tag_dur {
                        duration = duration.max(d);
                    }
                }
            }

            match s.codec_type.as_deref() {
                Some("video") if !has_video => {
                    if is_attached_pic_stream(s.disposition.as_ref()) {
                        continue;
                    }
                    has_video = true;
                    video_codec = s.codec_name;
                    video_profile = s.profile;
                    video_level = s.level.filter(|&l| l > 0);
                    video_pix_fmt = s
                        .pix_fmt
                        .map(|p| p.trim().to_ascii_lowercase())
                        .filter(|p| !p.is_empty());
                    color_space = sanitize_color_tag(s.color_space);
                    color_primaries = sanitize_color_tag(s.color_primaries);
                    color_transfer = sanitize_color_tag(s.color_transfer);
                    color_range = sanitize_color_tag(s.color_range);
                    sample_aspect_ratio = sanitize_sample_aspect_ratio(s.sample_aspect_ratio);
                    width = s.width;
                    height = s.height;
                    fps = s
                        .avg_frame_rate
                        .as_deref()
                        .and_then(parse_frame_rate)
                        .or_else(|| s.r_frame_rate.as_deref().and_then(parse_frame_rate));
                    video_time_base = s.time_base.as_deref().and_then(parse_time_base_den);
                    rotation = extract_stream_rotation(s.side_data_list.as_deref(), s.tags.as_ref());
                }
                Some("audio") => {
                    let codec = s.codec_name.clone().unwrap_or_else(|| "unknown".to_string());
                    let title = extract_stream_tag(s.tags.as_ref(), "title");
                    let language = extract_language_tag(s.tags.as_ref());
                    let sample_rate = s
                        .sample_rate
                        .as_deref()
                        .and_then(|v| v.trim().parse::<u32>().ok())
                        .filter(|&r| r > 0);
                    let bit_rate = s
                        .bit_rate
                        .as_deref()
                        .and_then(|v| v.trim().parse::<u64>().ok())
                        .filter(|&b| b > 0);

                    if !has_audio {
                        has_audio = true;
                        audio_codec = Some(codec.clone());
                        audio_sample_rate = sample_rate;
                        audio_channels = s.channels.filter(|&c| c > 0);
                        audio_bit_rate = bit_rate;
                    }

                    audio_tracks.push(AudioStreamInfo {
                        stream_index: s.index.unwrap_or(pos),
                        track_index: audio_tracks.len(),
                        codec,
                        channels: s.channels.unwrap_or(2),
                        sample_rate,
                        bit_rate,
                        title,
                        language,
                    });
                }
                Some("subtitle") => {
                    has_subtitles = true;
                    let codec = s
                        .codec_name
                        .as_deref()
                        .map(|c| c.trim().to_ascii_lowercase())
                        .filter(|c| !c.is_empty())
                        .unwrap_or_else(|| "unknown".to_string());
                    let language = extract_language_tag(s.tags.as_ref());
                    let title = extract_stream_tag(s.tags.as_ref(), "title").or_else(|| {
                        extract_stream_tag(s.tags.as_ref(), "handler_name")
                            .filter(|h| !is_generic_subtitle_handler(h))
                    });
                    let is_default =
                        extract_stream_disposition_flag(s.disposition.as_ref(), "default");
                    let is_forced =
                        extract_stream_disposition_flag(s.disposition.as_ref(), "forced");
                    subtitle_tracks.push(SubtitleStreamInfo {
                        stream_index: s.index.unwrap_or(pos),
                        track_index: subtitle_tracks.len(),
                        codec: codec.clone(),
                        language,
                        title,
                        is_default,
                        is_forced,
                    });
                    subtitle_codecs.push(codec);
                }
                _ => {}
            }
        }
    }

    let validation = MediaContainerValidation {
        is_valid: has_video || has_audio,
        format_name,
        duration,
        has_video,
        has_audio,
        has_subtitles,
        subtitle_codecs,
        subtitle_tracks,
        video_codec,
        video_profile,
        video_level,
        video_pix_fmt,
        color_space,
        color_primaries,
        color_transfer,
        color_range,
        sample_aspect_ratio,
        audio_codec,
        audio_sample_rate,
        audio_channels,
        audio_bit_rate,
        width,
        height,
        fps,
        video_time_base,
        file_size_bytes,
        bit_rate,
        rotation,
        error_message: if has_video || has_audio {
            None
        } else {
            Some("No valid audio or video tracks detected inside container.".to_string())
        },
    };

    Ok((validation, audio_tracks))
}

pub fn validate_media_file(video_path: &Path) -> Result<MediaContainerValidation> {
    Ok(probe_media_summary(video_path)?.0)
}
