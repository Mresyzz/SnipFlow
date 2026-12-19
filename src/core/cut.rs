use std::path::{Path, PathBuf};
use std::process::Command;
use serde::{Deserialize, Serialize};
use crate::core::ffmpeg::{find_binary, probe_media_summary, run_command, MediaContainerValidation};
use crate::core::keyframe::get_keyframes;
use crate::error::{Result, SnipFlowError};

static TEMP_DIR_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// RAII guard that removes a temporary scratch workspace on scope exit.
struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn create(prefix: &str) -> std::io::Result<Self> {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let pid = std::process::id();
        let seq = TEMP_DIR_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}_{pid}_{ts}_{seq}"));
        std::fs::create_dir_all(&path)?;
        Ok(Self(path))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CutMode {
    #[serde(rename = "stream_copy")]
    StreamCopy,
    #[serde(rename = "smart_copy")]
    SmartCopy,
    #[serde(rename = "exact_frame")]
    ExactFrame,
}

impl Default for CutMode {
    fn default() -> Self {
        Self::StreamCopy
    }
}

/// Checks if output path points to the exact same file as input path to prevent source truncation.
fn ensure_distinct_paths(video_path: &Path, output_path: &Path) -> Result<()> {
    if video_path == output_path {
        return Err(SnipFlowError::ParseError(
            "Output path cannot be identical to source media path".to_string(),
        ));
    }

    let src_str = video_path.to_string_lossy();
    let dst_str = output_path.to_string_lossy();
    if src_str.eq_ignore_ascii_case(&dst_str) {
        return Err(SnipFlowError::ParseError(
            "Output path cannot resolve to the same file as source media path".to_string(),
        ));
    }

    if let (Ok(canon_src), Ok(canon_dst)) = (video_path.canonicalize(), output_path.canonicalize()) {
        if canon_src == canon_dst {
            return Err(SnipFlowError::ParseError(
                "Output path resolves to the same file as source media path".to_string(),
            ));
        }
    }
    Ok(())
}

/// Resolves a potentially relative path against the process current working directory.
fn resolve_abs_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

/// Returns `path` if it does not exist, or `<stem>_2.<ext>`, `<stem>_3.<ext>`, etc.
pub fn unique_output_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }

    let parent = path.parent().unwrap_or_else(|| Path::new(""));
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("output");
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");

    for idx in 2..=10_000 {
        let candidate_name = if ext.is_empty() {
            format!("{stem}_{idx}")
        } else {
            format!("{stem}_{idx}.{ext}")
        };
        let candidate = parent.join(candidate_name);
        if !candidate.exists() {
            return candidate;
        }
    }

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let fallback_name = if ext.is_empty() {
        format!("{stem}_{ts}")
    } else {
        format!("{stem}_{ts}.{ext}")
    };
    parent.join(fallback_name)
}

fn output_ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "mp4".to_string())
}

/// Checks whether the target container extension belongs to the MP4/MOV family supporting `+faststart`.
fn is_mp4_family_container(path: &Path) -> bool {
    matches!(output_ext_lower(path).as_str(), "mp4" | "mov" | "m4v")
}

fn is_webm_container(path: &Path) -> bool {
    output_ext_lower(path) == "webm"
}

fn supports_subtitle_copy(path: &Path) -> bool {
    matches!(output_ext_lower(path).as_str(), "mkv" | "mov")
}

#[derive(Default, Clone, Copy)]
struct CutMediaMeta<'a> {
    video_codec: Option<&'a str>,
    video_profile: Option<&'a str>,
    audio_codec: Option<&'a str>,
    video_time_base: Option<u32>,
}

impl<'a> CutMediaMeta<'a> {
    fn from_validation(validation: Option<&'a MediaContainerValidation>) -> Self {
        match validation {
            Some(v) => Self {
                video_codec: v.video_codec.as_deref(),
                video_profile: v.video_profile.as_deref(),
                audio_codec: v.audio_codec.as_deref(),
                video_time_base: v.video_time_base,
            },
            None => Self::default(),
        }
    }
}

fn resolve_x264_preset_and_profile(
    video_profile: Option<&str>,
) -> (&'static str, Option<&'static str>) {
    let Some(raw) = video_profile else {
        return ("veryfast", None);
    };
    let lower = raw.to_ascii_lowercase();
    if lower.contains("baseline") {
        ("ultrafast", Some("baseline"))
    } else if lower.contains("main") && !lower.contains("10") {
        ("veryfast", Some("main"))
    } else if lower.contains("high")
        && !lower.contains("10")
        && !lower.contains("422")
        && !lower.contains("444")
    {
        ("veryfast", Some("high"))
    } else {
        ("veryfast", None)
    }
}

fn is_m4a_audio_copy_compatible(codec: Option<&str>) -> bool {
    match codec {
        Some(c) => matches!(c.to_ascii_lowercase().as_str(), "aac" | "alac" | "mp3"),
        None => true,
    }
}

/// Finds the first keyframe strictly after `start_sec` (beyond 1 frame margin) and before `end_sec`.
pub fn find_next_gop_boundary(keyframes: &[f64], start_sec: f64, end_sec: f64) -> Option<f64> {
    let min_head = start_sec + 0.025;
    let max_head = end_sec - 0.100;
    if min_head >= max_head {
        return None;
    }

    keyframes
        .iter()
        .copied()
        .find(|&kf| kf >= min_head && kf <= max_head)
}

/// Executes a single-pass stream copy or exact re-encode segment export with container-aware codecs.
fn execute_single_cut_with_meta(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    exact_reencode: bool,
    meta: CutMediaMeta<'_>,
) -> Result<()> {
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);

    let start_str = format!("{:.3}", start);
    let duration_str = format!("{:.3}", end - start);
    let is_mp4_family = is_mp4_family_container(output_path);
    let is_webm = is_webm_container(output_path);
    let copy_subs = supports_subtitle_copy(output_path);

    if !exact_reencode {
        // Stream copy with PTS regeneration and container-safe track mapping
        cmd.args([
            "-y",
            "-fflags", "+genpts+discardcorrupt",
            "-ss", &start_str,
            "-t", &duration_str,
            "-i",
        ]);
        cmd.arg(video_path);
        cmd.args(["-map", "0:v:0?", "-map", "0:a?"]);
        if copy_subs {
            cmd.args(["-map", "0:s?"]);
        }
        cmd.args([
            "-c", "copy",
            "-avoid_negative_ts", "make_zero",
            "-max_interleave_delta", "0",
        ]);
        if is_mp4_family {
            cmd.args(["-movflags", "+faststart"]);
        }
        cmd.arg(output_path);
    } else {
        // Re-encode video and audio to guarantee sample-accurate boundaries without A/V drift
        cmd.args([
            "-y",
            "-ss", &start_str,
            "-i",
        ]);
        cmd.arg(video_path);
        cmd.args(["-t", &duration_str, "-map", "0:v:0?", "-map", "0:a?"]);

        if is_webm {
            cmd.args([
                "-c:v", "libvpx-vp9",
                "-crf", "30",
                "-b:v", "0",
                "-deadline", "realtime",
                "-cpu-used", "4",
                "-pix_fmt", "yuv420p",
                "-c:a", "libopus",
                "-avoid_negative_ts", "make_zero",
            ]);
        } else {
            if copy_subs {
                cmd.args(["-map", "0:s?", "-c:s", "copy"]);
            }
            let (preset, x264_profile) = resolve_x264_preset_and_profile(meta.video_profile);
            cmd.args(["-c:v", "libx264", "-preset", preset]);
            if let Some(profile) = x264_profile {
                cmd.args(["-profile:v", profile]);
            }
            cmd.args(["-crf", "18", "-pix_fmt", "yuv420p"]);
            if is_mp4_family {
                if let Some(tb) = meta.video_time_base {
                    cmd.args(["-video_track_timescale", &tb.to_string()]);
                }
            }
            if meta.audio_codec.is_some() {
                cmd.args(["-c:a", "aac", "-b:a", "192k"]);
            }
            cmd.args(["-avoid_negative_ts", "make_zero"]);
            if is_mp4_family {
                cmd.args(["-movflags", "+faststart"]);
            }
        }
        cmd.arg(output_path);
    }

    run_command(&mut cmd, "ffmpeg media cut")?;
    Ok(())
}

/// Executes GOP smart cutting for H.264 streams (outside WebM) and falls back to stream copy
/// for non-H.264 codecs where libx264 head concatenation would mismatch the stream codec.
fn execute_hybrid_smart_cut_with_meta(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    keyframes: &[f64],
    meta: CutMediaMeta<'_>,
) -> Result<()> {
    let is_h264 = meta
        .video_codec
        .map(|c| c.eq_ignore_ascii_case("h264"))
        .unwrap_or(false);

    if !is_h264 || is_webm_container(output_path) {
        return execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            false,
            meta,
        );
    }

    // Check if `start` is already aligned to a keyframe within 18ms
    let is_start_aligned = keyframes.iter().any(|&kf| (kf - start).abs() < 0.018);
    if is_start_aligned {
        return execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            false,
            meta,
        );
    }

    // Find next keyframe boundary inside [start, end]
    let Some(next_kf) = find_next_gop_boundary(keyframes, start, end) else {
        return execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            true,
            meta,
        );
    };

    let tmp_guard = TempDirGuard::create("snipflow_smartgop")?;
    let tmp_dir = tmp_guard.path();

    let extension = output_path.extension().unwrap_or_default().to_string_lossy();
    let ext_str = if extension.is_empty() { "mp4" } else { &extension };

    let head_name = format!("gop_head.{ext_str}");
    let body_name = format!("gop_body.{ext_str}");
    let head_path = tmp_dir.join(&head_name);
    let body_path = tmp_dir.join(&body_name);
    let concat_list_path = tmp_dir.join("concat_list.txt");
    let abs_output_path = resolve_abs_path(output_path);
    let is_mp4_family = is_mp4_family_container(&abs_output_path);
    let copy_subs = supports_subtitle_copy(&abs_output_path);

    let step_result = (|| -> Result<()> {
        // 1. Micro-render the partial leading GOP [start -> next_kf]
        execute_single_cut_with_meta(
            video_path,
            start,
            next_kf,
            &head_path,
            true,
            meta,
        )?;

        // 2. Stream copy the remaining body [next_kf -> end]
        execute_single_cut_with_meta(
            video_path,
            next_kf,
            end,
            &body_path,
            false,
            meta,
        )?;

        // 3. Stitch head and body via concat demuxer
        let concat_list = format!("file '{head_name}'\nfile '{body_name}'\n");
        std::fs::write(&concat_list_path, concat_list)?;

        let ffmpeg_path = find_binary("ffmpeg")?;
        let mut cmd = Command::new(ffmpeg_path);
        cmd.current_dir(&tmp_dir);
        cmd.args([
            "-y",
            "-f", "concat",
            "-safe", "0",
            "-i",
        ]);
        cmd.arg(&concat_list_path);
        cmd.args(["-map", "0:v:0?", "-map", "0:a?"]);
        if copy_subs {
            cmd.args(["-map", "0:s?"]);
        }
        cmd.args(["-c", "copy"]);
        if is_mp4_family {
            cmd.args(["-movflags", "+faststart"]);
        }
        cmd.arg(&abs_output_path);

        run_command(&mut cmd, "ffmpeg smart-gop concat")?;
        Ok(())
    })();

    drop(tmp_guard);

    let valid_output = step_result.is_ok()
        && abs_output_path.is_file()
        && std::fs::metadata(&abs_output_path)
            .map(|m| m.len() > 0)
            .unwrap_or(false);

    if !valid_output {
        let _ = std::fs::remove_file(&abs_output_path);
        return execute_single_cut_with_meta(
            video_path,
            start,
            end,
            &abs_output_path,
            true,
            meta,
        );
    }

    Ok(())
}

/// Executes a media stream cut with StreamCopy, SmartCopy, or ExactFrame.
pub fn lossless_cut_with_mode(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    mode: CutMode,
) -> Result<()> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    if start < 0.0 || end <= start {
        return Err(SnipFlowError::InvalidTimeRange { start, end });
    }

    ensure_distinct_paths(video_path, output_path)?;

    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    match mode {
        CutMode::StreamCopy => {
            execute_single_cut_with_meta(video_path, start, end, output_path, false, CutMediaMeta::default())
        }
        CutMode::SmartCopy => {
            let keyframes = get_keyframes(video_path).unwrap_or_default();
            let validation = probe_media_summary(video_path).ok().map(|(v, _)| v);
            let meta = CutMediaMeta::from_validation(validation.as_ref());
            execute_hybrid_smart_cut_with_meta(
                video_path,
                start,
                end,
                output_path,
                &keyframes,
                meta,
            )
        }
        CutMode::ExactFrame => {
            let validation = probe_media_summary(video_path).ok().map(|(v, _)| v);
            let meta = CutMediaMeta::from_validation(validation.as_ref());
            execute_single_cut_with_meta(
                video_path,
                start,
                end,
                output_path,
                true,
                meta,
            )
        }
    }
}

/// Exports a segment using stream copy without re-encoding.
pub fn lossless_cut(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
) -> Result<()> {
    lossless_cut_with_mode(video_path, start, end, output_path, CutMode::StreamCopy)
}

/// Computes active segments by inverting silence intervals over total duration.
pub fn invert_silence(silence_intervals: &[(f64, f64)], total_duration: f64) -> Vec<(f64, f64)> {
    invert_silence_with_padding(silence_intervals, total_duration, 0.0)
}

/// Computes active speech spans while retaining natural breath padding (`padding_sec`) and
/// filtering out micro-noise pops and breath spikes shorter than `min_clip_duration_sec`.
pub fn invert_silence_with_padding_and_filter(
    silence_intervals: &[(f64, f64)],
    total_duration: f64,
    padding_sec: f64,
    min_clip_duration_sec: f64,
) -> Vec<(f64, f64)> {
    let pad = padding_sec.max(0.0);
    let min_dur = min_clip_duration_sec.max(0.0);
    let mut raw_active = Vec::new();
    let mut current_pos = 0.0;

    for &(silence_start, silence_end) in silence_intervals {
        let eff_start = if silence_start <= 0.001 {
            0.0
        } else {
            silence_start + pad
        };
        let eff_end = if (total_duration - silence_end).abs() <= 0.001 {
            total_duration
        } else {
            silence_end - pad
        };

        if eff_end <= eff_start {
            // Pause is narrower than 2 * padding_sec; bridge speech seamlessly
            continue;
        }

        if eff_start > current_pos {
            raw_active.push((current_pos, eff_start.min(total_duration)));
        }
        current_pos = current_pos.max(eff_end);
    }

    if current_pos < total_duration {
        raw_active.push((current_pos, total_duration));
    }

    if min_dur <= 0.0 {
        return raw_active;
    }

    raw_active
        .into_iter()
        .filter(|&(s, e)| (e - s) >= min_dur)
        .collect()
}

/// Computes active speech spans while retaining a natural breath padding (`padding_sec`) around
/// vocal boundaries to prevent abrupt consonant clipping.
pub fn invert_silence_with_padding(
    silence_intervals: &[(f64, f64)],
    total_duration: f64,
    padding_sec: f64,
) -> Vec<(f64, f64)> {
    invert_silence_with_padding_and_filter(silence_intervals, total_duration, padding_sec, 0.0)
}

/// Merges multiple time intervals from source media into a single continuous file with specified cut mode.
pub fn seamless_merge_with_mode(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    mode: CutMode,
) -> Result<()> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    if segments.is_empty() {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }

    ensure_distinct_paths(video_path, output_path)?;

    if segments.len() == 1 {
        let (s, e) = segments[0];
        return lossless_cut_with_mode(video_path, s, e, output_path, mode);
    }

    // Pre-extract keyframes and container metadata once to avoid per-segment ffprobe scans
    let cached_keyframes = if mode == CutMode::SmartCopy {
        get_keyframes(video_path).unwrap_or_default()
    } else {
        Vec::new()
    };
    let validation = if mode != CutMode::StreamCopy {
        probe_media_summary(video_path).ok().map(|(v, _)| v)
    } else {
        None
    };
    let meta = CutMediaMeta::from_validation(validation.as_ref());

    let tmp_guard = TempDirGuard::create("snipflow_concat")?;
    let tmp_dir = tmp_guard.path();

    let extension = output_path
        .extension()
        .or_else(|| video_path.extension())
        .unwrap_or_default()
        .to_string_lossy();
    let ext_str = if extension.is_empty() { "mp4" } else { &extension };

    let mut tmp_clips = Vec::new();
    let mut concat_entries = Vec::new();

    for (idx, &(s, e)) in segments.iter().enumerate() {
        if e <= s {
            continue;
        }
        let clip_file_name = format!("chunk_{:03}.{}", idx, ext_str);
        let clip_path = tmp_dir.join(&clip_file_name);

        let cut_res = match mode {
            CutMode::StreamCopy => {
                execute_single_cut_with_meta(video_path, s, e, &clip_path, false, CutMediaMeta::default())
            }
            CutMode::SmartCopy => execute_hybrid_smart_cut_with_meta(
                video_path,
                s,
                e,
                &clip_path,
                &cached_keyframes,
                meta,
            ),
            CutMode::ExactFrame => execute_single_cut_with_meta(
                video_path,
                s,
                e,
                &clip_path,
                true,
                meta,
            ),
        };

        if let Err(err) = cut_res {
            return Err(err);
        }

        tmp_clips.push(clip_path);
        concat_entries.push(format!("file '{clip_file_name}'"));
    }

    if tmp_clips.is_empty() {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }

    let concat_list_path = tmp_dir.join("concat_list.txt");
    std::fs::write(&concat_list_path, concat_entries.join("\n"))?;

    let abs_output_path = resolve_abs_path(output_path);
    if let Some(parent) = abs_output_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let is_mp4_family = is_mp4_family_container(&abs_output_path);
    let copy_subs = supports_subtitle_copy(&abs_output_path);
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);
    cmd.current_dir(&tmp_dir);

    cmd.args([
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i",
    ]);
    cmd.arg(&concat_list_path);
    cmd.args(["-map", "0:v:0?", "-map", "0:a?"]);
    if copy_subs {
        cmd.args(["-map", "0:s?"]);
    }
    cmd.args(["-c", "copy"]);
    if is_mp4_family {
        cmd.args(["-movflags", "+faststart"]);
    }
    cmd.arg(&abs_output_path);

    let res = run_command(&mut cmd, "ffmpeg seamless concat");
    drop(tmp_guard);

    res?;
    Ok(())
}

/// Merges multiple time intervals from source media into a single continuous file with zero re-encoding.
pub fn seamless_merge(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
) -> Result<()> {
    seamless_merge_with_mode(video_path, segments, output_path, CutMode::StreamCopy)
}

/// Extracts a single full-resolution video frame at `timestamp_sec` to an image file (PNG or JPEG).
pub fn extract_frame_snapshot(
    video_path: &Path,
    timestamp_sec: f64,
    output_path: &Path,
) -> Result<()> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    ensure_distinct_paths(video_path, output_path)?;

    let ffmpeg = find_binary("ffmpeg")?;
    let abs_source = resolve_abs_path(video_path);
    let abs_output = resolve_abs_path(output_path);

    if let Some(parent) = abs_output.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-ss",
        &format!("{:.4}", timestamp_sec.max(0.0)),
        "-i",
    ]);
    cmd.arg(&abs_source);
    cmd.args([
        "-frames:v",
        "1",
        "-q:v",
        "2",
        "-y",
    ]);
    cmd.arg(&abs_output);

    run_command(&mut cmd, "ffmpeg frame snapshot")?;

    if !abs_output.is_file() {
        return Err(SnipFlowError::FileNotFound(abs_output));
    }

    Ok(())
}

/// Exports multiple distinct time intervals from source media into separate files in target directory.
/// Pre-extracts keyframe metadata once when using SmartCopy to avoid redundant ffprobe invocations.
pub fn batch_export_segments_with_mode(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_dir: &Path,
    prefix: &str,
    container_ext: &str,
    mode: CutMode,
) -> Result<Vec<PathBuf>> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    if segments.is_empty() {
        return Ok(Vec::new());
    }

    std::fs::create_dir_all(output_dir)?;

    let cached_keyframes = if mode == CutMode::SmartCopy {
        get_keyframes(video_path).unwrap_or_default()
    } else {
        Vec::new()
    };
    let validation = if mode != CutMode::StreamCopy {
        probe_media_summary(video_path).ok().map(|(v, _)| v)
    } else {
        None
    };
    let meta = CutMediaMeta::from_validation(validation.as_ref());

    let mut created_paths = Vec::with_capacity(segments.len());

    for (idx, &(start, end)) in segments.iter().enumerate() {
        if end <= start {
            continue;
        }

        let clip_filename = format!("{}_{:03}.{}", prefix, idx + 1, container_ext);
        let clip_path = output_dir.join(clip_filename);

        match mode {
            CutMode::StreamCopy => execute_single_cut_with_meta(
                video_path,
                start,
                end,
                &clip_path,
                false,
                CutMediaMeta::default(),
            )?,
            CutMode::SmartCopy => execute_hybrid_smart_cut_with_meta(
                video_path,
                start,
                end,
                &clip_path,
                &cached_keyframes,
                meta,
            )?,
            CutMode::ExactFrame => execute_single_cut_with_meta(
                video_path,
                start,
                end,
                &clip_path,
                true,
                meta,
            )?,
        }

        created_paths.push(clip_path);
    }

    Ok(created_paths)
}

/// Extracts audio stream from video file with optional time range and track selection.
/// Copies the audio stream for compatible containers or transcodes for .mp3/.wav.
pub fn extract_audio_stream(
    video_path: &Path,
    start: Option<f64>,
    end: Option<f64>,
    output_path: &Path,
    track_index: Option<usize>,
) -> Result<()> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    ensure_distinct_paths(video_path, output_path)?;

    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);

    cmd.arg("-y");

    if let Some(s) = start {
        cmd.args(["-ss", &format!("{:.3}", s.max(0.0))]);
    }

    cmd.args(["-i"]);
    cmd.arg(video_path);

    if let (Some(s), Some(e)) = (start, end) {
        if e > s {
            cmd.args(["-t", &format!("{:.3}", e - s)]);
        }
    }

    let map_arg = format!("0:a:{}", track_index.unwrap_or(0));
    cmd.args([
        "-map",
        &map_arg,
        "-vn",
    ]);

    let ext = output_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("m4a")
        .to_ascii_lowercase();

    match ext.as_str() {
        "mp3" => {
            cmd.args(["-c:a", "libmp3lame", "-q:a", "2"]);
        }
        "wav" => {
            cmd.args(["-c:a", "pcm_s16le"]);
        }
        "m4a" => {
            let source_codec = probe_media_summary(video_path)
                .ok()
                .and_then(|(_, tracks)| {
                    let target_idx = track_index.unwrap_or(0);
                    tracks
                        .iter()
                        .find(|t| t.track_index == target_idx)
                        .or_else(|| tracks.first())
                        .map(|t| t.codec.clone())
                });
            if is_m4a_audio_copy_compatible(source_codec.as_deref()) {
                cmd.args(["-c:a", "copy"]);
            } else {
                cmd.args(["-c:a", "aac", "-b:a", "192k"]);
            }
        }
        _ => {
            cmd.args(["-c:a", "copy"]);
        }
    }

    cmd.arg(output_path);

    run_command(&mut cmd, "ffmpeg extract audio")?;

    if !output_path.is_file() {
        return Err(SnipFlowError::FileNotFound(output_path.to_path_buf()));
    }

    Ok(())
}
