use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use serde::{Deserialize, Serialize};
use crate::error::{Result, SnipFlowError};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// Windows creation flag to prevent child console windows from flashing
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AudioStreamInfo {
    pub stream_index: usize,
    pub track_index: usize,
    pub codec: String,
    pub channels: u32,
    pub title: Option<String>,
}

/// Parses a duration string from either floating-point seconds (`"125.45"`)
/// or Matroska/WebM tag format (`"00:02:05.450000000"`).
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

/// Resolves the absolute path for an FFmpeg multimedia binary.
pub fn find_binary(binary_name: &str) -> Result<PathBuf> {
    // 1. Check custom environment override (e.g. SNIPFLOW_FFMPEG or FFMPEG_PATH)
    let env_key = format!("SNIPFLOW_{}", binary_name.to_uppercase());
    if let Ok(custom_path) = std::env::var(&env_key) {
        let path = PathBuf::from(custom_path);
        if path.is_file() {
            return Ok(path);
        }
    }

    let generic_env = format!("{}_PATH", binary_name.to_uppercase());
    if let Ok(custom_path) = std::env::var(&generic_env) {
        let path = PathBuf::from(custom_path);
        if path.is_file() {
            return Ok(path);
        }
    }

    // 2. Check application directory / sibling bin directory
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

    // 3. Check ~/.snipflow/bin or %APPDATA%/SnipFlow/bin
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

    // 4. Resolve absolute path from system PATH environment variable
    let exe_name = format_exe_name(binary_name);
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(&exe_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    // 5. Final fallback probe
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

/// Formats the binary name based on the host operating system.
pub fn format_exe_name(base: &str) -> String {
    if cfg!(target_os = "windows") && !base.ends_with(".exe") {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

/// Returns the default internal binary directory for auto-provisioning
pub fn get_internal_bin_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("SnipFlow").join("bin");
    }
    if let Ok(user_home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        return PathBuf::from(user_home).join(".snipflow").join("bin");
    }
    PathBuf::from("bin")
}

/// Applies system-specific background process flags.
pub fn apply_platform_flags(command: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Executes a multimedia command and checks for non-zero exit status.
pub fn run_command(command: &mut Command, desc: &str) -> Result<Output> {
    apply_platform_flags(command);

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
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

    if !output.status.success() {
        let stderr_str = String::from_utf8_lossy(&output.stderr).to_string();
        let trimmed = stderr_str.trim();
        let char_count = trimmed.chars().count();
        let snippet: String = if char_count > 800 {
            trimmed.chars().skip(char_count - 800).collect()
        } else {
            trimmed.to_string()
        };
        log::error!(
            target: "ffmpeg",
            "{desc} failed (exit={:?}, {:.1}ms): {}",
            output.status.code(),
            elapsed_ms,
            if snippet.is_empty() {
                "<empty stderr>"
            } else {
                &snippet
            }
        );
        return Err(SnipFlowError::CommandExecutionFailed {
            command: desc.to_string(),
            exit_code: output.status.code(),
            stderr: stderr_str,
        });
    }

    log::info!(target: "ffmpeg", "{desc} ok ({elapsed_ms:.1}ms)");
    Ok(output)
}

/// Queries container or stream duration in seconds using ffprobe with multi-tier fallback
/// (format.duration -> stream.duration -> MKV stream tags.DURATION).
pub fn get_duration(video_path: &Path) -> Result<f64> {
    let validation = validate_media_file(video_path)?;
    if validation.duration > 0.0 {
        return Ok(validation.duration);
    }

    let ffprobe_path = find_binary("ffprobe")?;
    let mut cmd = Command::new(ffprobe_path);
    cmd.args([
        "-v", "error",
        "-show_entries", "format=duration:stream=duration:stream_tags=DURATION,duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
    ]);
    cmd.arg(video_path);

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
    tags: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct FFprobeOutput {
    streams: Option<Vec<FFprobeStream>>,
}

/// Extracts all audio tracks and metadata from the media container
pub fn get_audio_streams(video_path: &Path) -> Result<Vec<AudioStreamInfo>> {
    let ffprobe_path = find_binary("ffprobe")?;
    let mut cmd = Command::new(ffprobe_path);
    cmd.args([
        "-v", "error",
        "-select_streams", "a",
        "-show_entries", "stream=index,codec_name,channels:stream_tags=title",
        "-of", "json",
    ]);
    cmd.arg(video_path);

    let output = run_command(&mut cmd, "ffprobe extract audio tracks")?;
    let json_str = String::from_utf8_lossy(&output.stdout);

    let parsed: FFprobeOutput = serde_json::from_str(&json_str)
        .map_err(|e| SnipFlowError::ParseError(format!("Invalid ffprobe json: {e}")))?;

    let mut tracks = Vec::new();
    if let Some(streams) = parsed.streams {
        for (track_idx, s) in streams.into_iter().enumerate() {
            let title = s.tags.and_then(|t| {
                t.get("title").and_then(|v| v.as_str().map(|s| s.to_string()))
            });

            tracks.push(AudioStreamInfo {
                stream_index: s.index,
                track_index: track_idx,
                codec: s.codec_name.unwrap_or_else(|| "unknown".to_string()),
                channels: s.channels.unwrap_or(2),
                title,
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
    pub video_codec: Option<String>,
    #[serde(default)]
    pub video_profile: Option<String>,
    pub audio_codec: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(default)]
    pub fps: Option<f64>,
    #[serde(default)]
    pub video_time_base: Option<u32>,
    pub error_message: Option<String>,
}

#[derive(Deserialize)]
struct FFprobeFormatSection {
    format_name: Option<String>,
    duration: Option<String>,
}

#[derive(Deserialize)]
struct FFprobeStreamSection {
    index: Option<usize>,
    codec_type: Option<String>,
    codec_name: Option<String>,
    profile: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    channels: Option<u32>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    time_base: Option<String>,
    duration: Option<String>,
    tags: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct FFprobeValidationJson {
    format: Option<FFprobeFormatSection>,
    streams: Option<Vec<FFprobeStreamSection>>,
}

/// Parses an FFprobe frame rate string (e.g. `"30000/1001"` or `"29.97"`) into fps.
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

/// Parses an FFprobe stream time_base string (e.g. `"1/15360"`) into its timescale denominator.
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
        video_codec: None,
        video_profile: None,
        audio_codec: None,
        width: None,
        height: None,
        fps: None,
        video_time_base: None,
        error_message: Some(msg.into()),
    }
}

/// Probes container metadata, video parameters, and all audio streams in a single ffprobe invocation.
pub fn probe_media_summary(video_path: &Path) -> Result<(MediaContainerValidation, Vec<AudioStreamInfo>)> {
    if !video_path.exists() {
        return Ok((
            invalid_validation(format!("File does not exist: {}", video_path.display())),
            Vec::new(),
        ));
    }

    if let Ok(metadata) = std::fs::metadata(video_path) {
        if metadata.len() == 0 {
            return Ok((invalid_validation("File is empty (0 bytes)."), Vec::new()));
        }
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

    let mut cmd = Command::new(ffprobe_path);
    cmd.args([
        "-v", "error",
        "-show_format",
        "-show_streams",
        "-of", "json",
    ]);
    cmd.arg(video_path);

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

    let mut duration = parsed
        .format
        .as_ref()
        .and_then(|f| f.duration.as_deref())
        .and_then(parse_duration_tag_str)
        .unwrap_or(0.0);

    let mut has_video = false;
    let mut has_audio = false;
    let mut video_codec = None;
    let mut video_profile = None;
    let mut audio_codec = None;
    let mut width = None;
    let mut height = None;
    let mut fps = None;
    let mut video_time_base = None;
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
                    has_video = true;
                    video_codec = s.codec_name;
                    video_profile = s.profile;
                    width = s.width;
                    height = s.height;
                    fps = s
                        .avg_frame_rate
                        .as_deref()
                        .and_then(parse_frame_rate)
                        .or_else(|| s.r_frame_rate.as_deref().and_then(parse_frame_rate));
                    video_time_base = s.time_base.as_deref().and_then(parse_time_base_den);
                }
                Some("audio") => {
                    let codec = s.codec_name.clone().unwrap_or_else(|| "unknown".to_string());
                    let title = s.tags.and_then(|t| {
                        t.get("title")
                            .and_then(|v| v.as_str().map(|val| val.to_string()))
                    });

                    if !has_audio {
                        has_audio = true;
                        audio_codec = Some(codec.clone());
                    }

                    audio_tracks.push(AudioStreamInfo {
                        stream_index: s.index.unwrap_or(pos),
                        track_index: audio_tracks.len(),
                        codec,
                        channels: s.channels.unwrap_or(2),
                        title,
                    });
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
        video_codec,
        video_profile,
        audio_codec,
        width,
        height,
        fps,
        video_time_base,
        error_message: if has_video || has_audio {
            None
        } else {
            Some("No valid audio or video tracks detected inside container.".to_string())
        },
    };

    Ok((validation, audio_tracks))
}

/// Validates container readability and reads basic stream metadata via ffprobe.
pub fn validate_media_file(video_path: &Path) -> Result<MediaContainerValidation> {
    Ok(probe_media_summary(video_path)?.0)
}
