use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use crate::core::ffmpeg::{
    find_binary, parse_ffmpeg_progress_out_time_sec, prepare_ffmpeg_input_path,
    prepare_ffmpeg_output_path, probe_media_summary, run_command, run_command_cancellable,
    run_command_cancellable_with_stdout_lines, sanitize_extension, AudioStreamInfo,
    MediaContainerValidation, FFMPEG_PROTOCOL_WHITELIST,
};
use crate::core::keyframe::get_keyframes;
use crate::error::{Result, SnipFlowError};

static TEMP_DIR_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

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

fn is_cancelled(cancel_flag: Option<&AtomicBool>) -> bool {
    cancel_flag
        .map(|f| f.load(Ordering::Relaxed))
        .unwrap_or(false)
}

pub fn compute_parallel_worker_plan(job_count: usize) -> (usize, Option<usize>) {
    if job_count <= 1 {
        return (job_count.max(1), None);
    }
    let total_cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let max_workers = (total_cores / 2).clamp(1, 4).min(job_count);
    let threads_per_worker = if max_workers > 1 {
        Some((total_cores / max_workers).max(1))
    } else {
        None
    };
    (max_workers, threads_per_worker)
}

fn run_parallel_jobs_controlled<T, F, P>(
    jobs: &[T],
    cancel_flag: Option<&AtomicBool>,
    worker_fn: F,
    on_done: P,
) -> Result<()>
where
    T: Sync,
    F: Fn(&T) -> Result<()> + Sync,
    P: Fn(usize, usize) + Sync,
{
    if jobs.is_empty() {
        return Ok(());
    }
    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }
    if jobs.len() == 1 {
        worker_fn(&jobs[0])?;
        if is_cancelled(cancel_flag) {
            return Err(SnipFlowError::Cancelled);
        }
        on_done(1, 1);
        return Ok(());
    }

    let (max_workers, _) = compute_parallel_worker_plan(jobs.len());

    let next_idx = AtomicUsize::new(0);
    let completed_count = AtomicUsize::new(0);
    let stopped = AtomicBool::new(false);
    let first_err: Mutex<Option<SnipFlowError>> = Mutex::new(None);
    let total = jobs.len();

    std::thread::scope(|s| {
        for _ in 0..max_workers {
            s.spawn(|| {
                while !stopped.load(Ordering::Relaxed) && !is_cancelled(cancel_flag) {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= jobs.len() {
                        break;
                    }
                    if let Err(err) = worker_fn(&jobs[idx]) {
                        stopped.store(true, Ordering::Relaxed);
                        let mut guard = first_err.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.is_none() {
                            *guard = Some(err);
                        }
                        break;
                    }
                    let done = completed_count.fetch_add(1, Ordering::Relaxed) + 1;
                    if !is_cancelled(cancel_flag) {
                        on_done(done, total);
                    }
                }
            });
        }
    });

    if let Some(err) = first_err.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return Err(err);
    }
    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }
    Ok(())
}

const LOUDNORM_FILTER: &str = "loudnorm=I=-16:TP=-1.5:LRA=11";

fn export_single_segment_with_mode(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    mode: CutMode,
    cached_keyframes: &[f64],
    meta: CutMediaMeta<'_>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    match mode {
        CutMode::StreamCopy => execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            false,
            meta,
            cancel_flag,
        ),
        CutMode::SmartCopy => execute_hybrid_smart_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            cached_keyframes,
            meta,
            cancel_flag,
        ),
        CutMode::ExactFrame => execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            true,
            meta,
            cancel_flag,
        ),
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CutOptions {
    pub mode: CutMode,
    pub normalize_audio: bool,
    pub audio_track_index: Option<usize>,
}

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

fn is_mp4_family_container(path: &Path) -> bool {
    matches!(output_ext_lower(path).as_str(), "mp4" | "mov" | "m4v")
}

fn is_webm_container(path: &Path) -> bool {
    output_ext_lower(path) == "webm"
}

pub fn is_audio_only_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "mp3" | "wav" | "m4a" | "flac" | "ogg" | "aac"
    )
}

fn push_audio_encoder_args(
    cmd: &mut Command,
    ext: &str,
    source_codec: Option<&str>,
    allow_copy: bool,
) {
    match ext.to_ascii_lowercase().as_str() {
        "mp3" => {
            cmd.args(["-c:a", "libmp3lame", "-q:a", "2"]);
        }
        "wav" => {
            cmd.args(["-c:a", "pcm_s16le"]);
        }
        "flac" => {
            cmd.args(["-c:a", "flac"]);
        }
        "ogg" => {
            cmd.args(["-c:a", "libvorbis", "-q:a", "4"]);
        }
        "m4a" | "aac" => {
            if allow_copy && is_m4a_audio_copy_compatible(source_codec) {
                cmd.args(["-c:a", "copy"]);
            } else {
                cmd.args(["-c:a", "aac", "-b:a", "128k"]);
            }
        }
        _ => {
            if allow_copy {
                cmd.args(["-c:a", "copy"]);
            } else {
                cmd.args(["-c:a", "aac", "-b:a", "128k"]);
            }
        }
    }
}

fn supports_subtitle_copy(path: &Path) -> bool {
    matches!(output_ext_lower(path).as_str(), "mkv" | "mov")
}

fn is_text_subtitle_codec(codec: &str) -> bool {
    matches!(
        codec,
        "subrip" | "srt" | "ass" | "ssa" | "webvtt" | "mov_text" | "tx3g" | "text" | "utf8"
    )
}

fn is_mkv_copyable_subtitle_codec(codec: &str) -> bool {
    !codec.is_empty() && !matches!(codec, "mov_text" | "tx3g" | "eia_608" | "cea_708" | "unknown")
}

pub fn resolve_subtitle_codec_for_output(
    output_ext: &str,
    subtitle_codecs: &[String],
) -> Option<&'static str> {
    if subtitle_codecs.is_empty() {
        return None;
    }
    let ext = output_ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let normalized: Vec<String> = subtitle_codecs
        .iter()
        .map(|c| c.trim().to_ascii_lowercase())
        .collect();
    match ext.as_str() {
        "mkv" => {
            if normalized.iter().all(|c| is_mkv_copyable_subtitle_codec(c)) {
                Some("copy")
            } else if normalized.iter().all(|c| is_text_subtitle_codec(c)) {
                Some("srt")
            } else {
                None
            }
        }
        "mov" => {
            if normalized.iter().all(|c| is_text_subtitle_codec(c)) {
                Some("mov_text")
            } else {
                None
            }
        }
        _ => None,
    }
}

#[derive(Default, Clone, Copy)]
struct CutMediaMeta<'a> {
    video_codec: Option<&'a str>,
    video_profile: Option<&'a str>,
    video_level: Option<i32>,
    video_pix_fmt: Option<&'a str>,
    color_space: Option<&'a str>,
    color_primaries: Option<&'a str>,
    color_transfer: Option<&'a str>,
    color_range: Option<&'a str>,
    sample_aspect_ratio: Option<&'a str>,
    audio_codec: Option<&'a str>,
    audio_sample_rate: Option<u32>,
    audio_channels: Option<u32>,
    audio_bit_rate: Option<u64>,
    subtitle_codecs: &'a [String],
    video_time_base: Option<u32>,
    rotation: Option<i32>,
    normalize_audio: bool,
    encoder_threads: Option<usize>,
    audio_track_index: Option<usize>,
    audio_track_count: usize,
    audio_tracks: &'a [AudioStreamInfo],
}

impl<'a> CutMediaMeta<'a> {
    fn from_validation(validation: Option<&'a MediaContainerValidation>) -> Self {
        match validation {
            Some(v) => Self {
                video_codec: v.video_codec.as_deref(),
                video_profile: v.video_profile.as_deref(),
                video_level: v.video_level,
                video_pix_fmt: v.video_pix_fmt.as_deref(),
                color_space: v.color_space.as_deref(),
                color_primaries: v.color_primaries.as_deref(),
                color_transfer: v.color_transfer.as_deref(),
                color_range: v.color_range.as_deref(),
                sample_aspect_ratio: v.sample_aspect_ratio.as_deref(),
                audio_codec: v.audio_codec.as_deref(),
                audio_sample_rate: v.audio_sample_rate,
                audio_channels: v.audio_channels,
                audio_bit_rate: v.audio_bit_rate,
                subtitle_codecs: v.subtitle_codecs.as_slice(),
                video_time_base: v.video_time_base,
                rotation: v.rotation,
                normalize_audio: false,
                encoder_threads: None,
                audio_track_index: None,
                audio_track_count: 0,
                audio_tracks: &[],
            },
            None => Self::default(),
        }
    }

    fn with_normalize(mut self, normalize_audio: bool) -> Self {
        self.normalize_audio = normalize_audio;
        self
    }

    fn with_encoder_threads(mut self, encoder_threads: Option<usize>) -> Self {
        self.encoder_threads = encoder_threads;
        self
    }

    fn with_audio_track(mut self, audio_track_index: Option<usize>) -> Self {
        self.audio_track_index = audio_track_index;
        self
    }

    fn with_selected_audio_track(
        mut self,
        track_index: Option<usize>,
        audio_tracks: &'a [AudioStreamInfo],
    ) -> Self {
        self.audio_tracks = audio_tracks;
        self.audio_track_count = audio_tracks.len();
        if let Some(idx) = track_index {
            let effective_idx = if !audio_tracks.is_empty() && idx >= audio_tracks.len() {
                0
            } else {
                idx
            };
            self.audio_track_index = Some(effective_idx);
            if let Some(track) = audio_tracks
                .iter()
                .find(|t| t.track_index == effective_idx)
                .or_else(|| audio_tracks.get(effective_idx))
            {
                self.audio_codec = Some(track.codec.as_str());
                self.audio_channels = (track.channels > 0).then_some(track.channels);
                self.audio_sample_rate = track.sample_rate;
                self.audio_bit_rate = track.bit_rate;
            }
        } else {
            self.audio_track_index = None;
        }
        self
    }
}

fn push_aac_audio_encoder_args(
    cmd: &mut Command,
    meta: CutMediaMeta<'_>,
    selected_track_indices: &[usize],
) {
    if selected_track_indices.len() == 1
        || meta.audio_track_index.is_some()
        || meta.audio_track_count <= 1
    {
        let aac_bitrate = resolve_aac_bitrate_arg(meta.audio_bit_rate, meta.audio_channels);
        cmd.args(["-c:a", "aac", "-b:a", &aac_bitrate]);
        if let Some(sr) = meta
            .audio_sample_rate
            .or(meta.normalize_audio.then_some(48000))
        {
            cmd.args(["-ar", &sr.to_string()]);
        }
        if let Some(ch) = meta.audio_channels.filter(|&c| (1..=8).contains(&c)) {
            cmd.args(["-ac", &ch.to_string()]);
        }
    } else if selected_track_indices.len() > 1 && !meta.audio_tracks.is_empty() {
        cmd.args(["-c:a", "aac"]);
        for (a_pos, &track_idx) in selected_track_indices.iter().enumerate() {
            if let Some(track) = meta
                .audio_tracks
                .iter()
                .find(|t| t.track_index == track_idx)
                .or_else(|| meta.audio_tracks.get(track_idx))
            {
                let bitrate = resolve_aac_bitrate_arg(track.bit_rate, Some(track.channels));
                cmd.args([format!("-b:a:{a_pos}"), bitrate]);
                if let Some(sr) = track
                    .sample_rate
                    .or(meta.normalize_audio.then_some(48000))
                {
                    cmd.args([format!("-ar:a:{a_pos}"), sr.to_string()]);
                }
                if (1..=8).contains(&track.channels) {
                    cmd.args([format!("-ac:a:{a_pos}"), track.channels.to_string()]);
                }
            } else {
                cmd.args([format!("-b:a:{a_pos}"), "128k".to_string()]);
                if meta.normalize_audio {
                    cmd.args([format!("-ar:a:{a_pos}"), "48000".to_string()]);
                }
            }
        }
    } else {
        cmd.args(["-c:a", "aac", "-b:a", "128k"]);
        if meta.normalize_audio {
            cmd.args(["-ar", "48000"]);
        }
    }
}

pub fn is_smart_cut_pix_fmt_supported(pix_fmt: Option<&str>) -> bool {
    match pix_fmt {
        None => true,
        Some(p) => matches!(p.trim().to_ascii_lowercase().as_str(), "yuv420p" | "yuvj420p"),
    }
}

pub fn format_x264_level(level: i32) -> Option<String> {
    if (10..=62).contains(&level) {
        Some(format!("{}.{}", level / 10, level % 10))
    } else {
        None
    }
}

pub fn parse_non_square_sar(sar: &str) -> Option<(u32, u32)> {
    let (num_str, den_str) = sar.trim().split_once(':')?;
    let num = num_str.trim().parse::<u32>().ok()?;
    let den = den_str.trim().parse::<u32>().ok()?;
    (num > 0 && den > 0 && num != den).then_some((num, den))
}

fn resolve_aac_bitrate_arg(audio_bit_rate: Option<u64>, audio_channels: Option<u32>) -> String {
    let max_kbps = if audio_channels == Some(1) { 128 } else { 320 };
    match audio_bit_rate {
        Some(bps) if bps > 0 => {
            let kbps = (bps / 1000).clamp(64, max_kbps);
            format!("{kbps}k")
        }
        _ => "128k".to_string(),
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

fn format_concat_entry(file_name: &str) -> Result<String> {
    if file_name.is_empty()
        || file_name.contains('\'')
        || file_name.contains('\r')
        || file_name.contains('\n')
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains('\0')
    {
        return Err(SnipFlowError::ParseError(format!(
            "Unsafe concat entry file name: {file_name}"
        )));
    }
    Ok(format!("file '{file_name}'"))
}

fn sanitize_temp_ext(path: &Path, fallback: Option<&Path>) -> String {
    path.extension()
        .or_else(|| fallback.and_then(|p| p.extension()))
        .and_then(|e| e.to_str())
        .and_then(sanitize_extension)
        .unwrap_or_else(|| "mp4".to_string())
}

pub fn find_aligned_start_keyframe(
    keyframes: &[f64],
    start_sec: f64,
    end_sec: f64,
) -> Option<f64> {
    if !start_sec.is_finite() || !end_sec.is_finite() || end_sec <= start_sec + 0.05 {
        return None;
    }
    keyframes
        .iter()
        .copied()
        .filter(|&kf| kf.is_finite() && (kf - start_sec).abs() < 0.018 && kf < end_sec - 0.05)
        .min_by(|a, b| (a - start_sec).abs().total_cmp(&(b - start_sec).abs()))
}

pub fn resolve_effective_cut_mode(
    requested: CutMode,
    validation: Option<&MediaContainerValidation>,
    output_path: &Path,
) -> (CutMode, Option<&'static str>) {
    if requested != CutMode::SmartCopy {
        return (requested, None);
    }
    if is_audio_only_ext(&output_ext_lower(output_path))
        || validation.is_some_and(|v| !v.has_video)
    {
        return (CutMode::StreamCopy, Some("audio_only"));
    }
    if is_webm_container(output_path) {
        return (CutMode::StreamCopy, Some("webm_container"));
    }
    if validation.and_then(|v| v.rotation).is_some() {
        return (CutMode::StreamCopy, Some("rotated"));
    }
    let is_h264 = validation
        .and_then(|v| v.video_codec.as_deref())
        .is_some_and(|c| c.eq_ignore_ascii_case("h264"));
    if !is_h264 {
        return (CutMode::StreamCopy, Some("non_h264"));
    }
    if !is_smart_cut_pix_fmt_supported(validation.and_then(|v| v.video_pix_fmt.as_deref())) {
        return (CutMode::StreamCopy, Some("unsupported_pix_fmt"));
    }
    let has_non_aac_audio = validation
        .and_then(|v| v.audio_codec.as_deref())
        .is_some_and(|c| !c.eq_ignore_ascii_case("aac"));
    if has_non_aac_audio {
        return (CutMode::StreamCopy, Some("non_aac_audio"));
    }
    (CutMode::SmartCopy, None)
}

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

fn execute_single_cut_with_meta(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    exact_reencode: bool,
    meta: CutMediaMeta<'_>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    execute_single_cut_with_meta_progress(
        video_path,
        start,
        end,
        output_path,
        exact_reencode,
        meta,
        cancel_flag,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn execute_single_cut_with_meta_progress(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    exact_reencode: bool,
    meta: CutMediaMeta<'_>,
    cancel_flag: Option<&AtomicBool>,
    on_progress: Option<&(dyn Fn(usize, usize) + Sync)>,
) -> Result<()> {
    let safe_input = prepare_ffmpeg_input_path(video_path)?;
    let safe_output = prepare_ffmpeg_output_path(output_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);
    cmd.args(["-hide_banner", "-loglevel", "error"]);

    let start_str = format!("{:.6}", start);
    let total_target_sec = (end - start).max(0.0);
    let duration_str = format!("{:.6}", end - start);
    let ext = output_ext_lower(&safe_output);
    let is_audio_out = is_audio_only_ext(&ext);
    let is_mp4_family = is_mp4_family_container(&safe_output);
    let is_webm = is_webm_container(&safe_output);
    let copy_subs = supports_subtitle_copy(&safe_output);
    let progress_cb = if exact_reencode && !is_audio_out && meta.video_codec.is_some() {
        on_progress
    } else {
        None
    };

    if !exact_reencode {
        // Stream copy with PTS regeneration and container-safe track mapping
        cmd.args([
            "-y",
            "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
            "-fflags", "+genpts+discardcorrupt",
            "-ss", &start_str,
            "-i",
        ]);
        cmd.arg(&safe_input);
        cmd.args(["-t", &duration_str]);
        if is_audio_out {
            let audio_map = format!("0:a:{}?", meta.audio_track_index.unwrap_or(0));
            cmd.args(["-map", &audio_map, "-vn", "-c", "copy"]);
        } else {
            cmd.args(["-map", "0:v:0?"]);
            if let Some(track_idx) = meta.audio_track_index {
                cmd.args(["-map", &format!("0:a:{track_idx}?")]);
            } else {
                cmd.args(["-map", "0:a?"]);
            }
            let resolved_sub_codec: Option<&'static str> = if !copy_subs {
                None
            } else if !meta.subtitle_codecs.is_empty() {
                resolve_subtitle_codec_for_output(&ext, meta.subtitle_codecs)
            } else if output_ext_lower(video_path) == ext {
                Some("copy")
            } else {
                probe_media_summary(video_path)
                    .ok()
                    .and_then(|(v, _)| resolve_subtitle_codec_for_output(&ext, &v.subtitle_codecs))
            };
            match resolved_sub_codec {
                Some("copy") => {
                    cmd.args(["-map", "0:s?", "-c", "copy"]);
                }
                Some(sub_codec) => {
                    cmd.args([
                        "-map", "0:s?", "-c:v", "copy", "-c:a", "copy", "-c:s", sub_codec,
                    ]);
                }
                None => {
                    cmd.args(["-c", "copy"]);
                }
            }
        }
        cmd.args([
            "-avoid_negative_ts", "make_zero",
            "-max_interleave_delta", "0",
        ]);
        if is_mp4_family {
            cmd.args(["-movflags", "+faststart"]);
        }
        cmd.arg(&safe_output);
    } else if is_audio_out || meta.video_codec.is_none() {
        cmd.args([
            "-y",
            "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
            "-ss", &start_str,
            "-i",
        ]);
        cmd.arg(&safe_input);
        let audio_map = format!("0:a:{}?", meta.audio_track_index.unwrap_or(0));
        cmd.args(["-t", &duration_str, "-map", &audio_map, "-vn"]);
        if meta.normalize_audio {
            cmd.args(["-af", LOUDNORM_FILTER]);
        }
        push_audio_encoder_args(&mut cmd, &ext, meta.audio_codec, false);
        cmd.args(["-avoid_negative_ts", "make_zero"]);
        cmd.arg(&safe_output);
    } else {
        // Re-encode video and audio to guarantee sample-accurate boundaries without A/V drift
        cmd.args([
            "-y",
            "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
            "-ss", &start_str,
            "-i",
        ]);
        cmd.arg(&safe_input);
        cmd.args(["-t", &duration_str, "-map", "0:v:0?"]);
        if let Some(track_idx) = meta.audio_track_index {
            cmd.args(["-map", &format!("0:a:{track_idx}?")]);
        } else {
            cmd.args(["-map", "0:a?"]);
        }

        if is_webm {
            if let Some(threads) = meta.encoder_threads {
                cmd.args(["-threads", &threads.to_string()]);
            }
            cmd.args([
                "-c:v", "libvpx-vp9",
                "-crf", "30",
                "-b:v", "0",
                "-deadline", "realtime",
                "-cpu-used", "4",
                "-pix_fmt", "yuv420p",
            ]);
            if meta.normalize_audio && meta.audio_codec.is_some() {
                cmd.args(["-af", LOUDNORM_FILTER]);
            }
            cmd.args([
                "-c:a", "libopus",
                "-avoid_negative_ts", "make_zero",
            ]);
        } else {
            if let Some(sub_codec) = resolve_subtitle_codec_for_output(&ext, meta.subtitle_codecs) {
                cmd.args(["-map", "0:s?", "-c:s", sub_codec]);
            }
            if let Some(threads) = meta.encoder_threads {
                cmd.args(["-threads", &threads.to_string()]);
            }
            let (preset, x264_profile) = resolve_x264_preset_and_profile(meta.video_profile);
            cmd.args(["-c:v", "libx264", "-preset", preset]);
            if let Some(profile) = x264_profile {
                cmd.args(["-profile:v", profile]);
            }
            if let Some(level_str) = meta.video_level.and_then(format_x264_level) {
                cmd.args(["-level:v", &level_str]);
            }
            if let Some(cp) = meta.color_primaries {
                cmd.args(["-color_primaries", cp]);
            }
            if let Some(ct) = meta.color_transfer {
                cmd.args(["-color_trc", ct]);
            }
            if let Some(cs) = meta.color_space {
                cmd.args(["-colorspace", cs]);
            }
            if let Some(cr) = meta.color_range {
                cmd.args(["-color_range", cr]);
            }
            if let Some((num, den)) = meta.sample_aspect_ratio.and_then(parse_non_square_sar) {
                cmd.args(["-vf", &format!("setsar={num}/{den}")]);
            }
            cmd.args(["-crf", "18", "-pix_fmt", "yuv420p"]);
            if is_mp4_family {
                if let Some(tb) = meta.video_time_base {
                    cmd.args(["-video_track_timescale", &tb.to_string()]);
                }
            }
            if meta.audio_codec.is_some() {
                if meta.normalize_audio {
                    cmd.args(["-af", LOUDNORM_FILTER]);
                }
                let selected_indices: Vec<usize> = if let Some(idx) = meta.audio_track_index {
                    vec![idx]
                } else if !meta.audio_tracks.is_empty() {
                    (0..meta.audio_tracks.len()).collect()
                } else {
                    vec![0]
                };
                push_aac_audio_encoder_args(&mut cmd, meta, &selected_indices);
            }
            cmd.args(["-avoid_negative_ts", "make_zero"]);
            if is_mp4_family {
                cmd.args(["-movflags", "+faststart"]);
            }
        }
        if progress_cb.is_some() {
            cmd.args(["-progress", "pipe:1", "-nostats"]);
        }
        cmd.arg(&safe_output);
    }

    let res = if let Some(cb) = progress_cb {
        let last_pct = AtomicUsize::new(0);
        run_command_cancellable_with_stdout_lines(
            &mut cmd,
            "ffmpeg media cut",
            cancel_flag,
            |line| {
                if total_target_sec <= 0.0 {
                    return;
                }
                if let Some(out_sec) = parse_ffmpeg_progress_out_time_sec(line) {
                    let pct = ((out_sec / total_target_sec).clamp(0.0, 1.0) * 99.0)
                        .round()
                        .clamp(0.0, 99.0) as usize;
                    let prev = last_pct.load(Ordering::Relaxed);
                    if pct > prev
                        && last_pct
                            .compare_exchange(prev, pct, Ordering::Relaxed, Ordering::Relaxed)
                            .is_ok()
                    {
                        cb(pct, 100);
                    }
                }
            },
        )
    } else {
        run_command_cancellable(&mut cmd, "ffmpeg media cut", cancel_flag)
    };
    if matches!(res, Err(SnipFlowError::Cancelled)) {
        let _ = std::fs::remove_file(&safe_output);
    }
    res?;
    if let Some(cb) = progress_cb {
        cb(100, 100);
    }
    Ok(())
}

// Smart-GOP head re-encode is H.264+AAC only (outside WebM) and skips rotated streams to prevent concat mismatch.
fn execute_hybrid_smart_cut_with_meta(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    keyframes: &[f64],
    meta: CutMediaMeta<'_>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    let is_h264 = meta
        .video_codec
        .map(|c| c.eq_ignore_ascii_case("h264"))
        .unwrap_or(false);
    let has_non_aac_audio = meta
        .audio_codec
        .is_some_and(|c| !c.eq_ignore_ascii_case("aac"));

    if !is_h264
        || !is_smart_cut_pix_fmt_supported(meta.video_pix_fmt)
        || has_non_aac_audio
        || meta.rotation.is_some()
        || is_webm_container(output_path)
        || is_audio_only_ext(&output_ext_lower(output_path))
    {
        return execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            false,
            meta,
            cancel_flag,
        );
    }

    // Never apply half-clip loudness normalization on partial-head Smart-GOP cuts
    let meta = meta.with_normalize(false);

    // Check if `start` is already aligned to a keyframe within 18ms; seek to `aligned_kf` directly so FFmpeg won't snap back a whole GOP
    if let Some(aligned_kf) = find_aligned_start_keyframe(keyframes, start, end) {
        return execute_single_cut_with_meta(
            video_path,
            aligned_kf,
            end,
            output_path,
            false,
            meta,
            cancel_flag,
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
            cancel_flag,
        );
    };

    let tmp_guard = TempDirGuard::create("snipflow_smartgop")?;
    let tmp_dir = tmp_guard.path();

    let ext_str = sanitize_temp_ext(output_path, None);

    let head_name = format!("gop_head.{ext_str}");
    let body_name = format!("gop_body.{ext_str}");
    let head_path = tmp_dir.join(&head_name);
    let body_path = tmp_dir.join(&body_name);
    let concat_list_path = tmp_dir.join("concat_list.txt");
    let abs_output_path = prepare_ffmpeg_output_path(output_path)?;
    let is_mp4_family = is_mp4_family_container(&abs_output_path);
    let copy_subs = supports_subtitle_copy(&abs_output_path);

    let step_result = (|| -> Result<()> {
        // Re-encode boundary head only [start -> next_kf], then stream-copy the body
        execute_single_cut_with_meta(
            video_path,
            start,
            next_kf,
            &head_path,
            true,
            meta,
            cancel_flag,
        )?;

        execute_single_cut_with_meta(
            video_path,
            next_kf,
            end,
            &body_path,
            false,
            meta,
            cancel_flag,
        )?;

        if is_cancelled(cancel_flag) {
            return Err(SnipFlowError::Cancelled);
        }

        let concat_list = format!(
            "{}\n{}\n",
            format_concat_entry(&head_name)?,
            format_concat_entry(&body_name)?
        );
        std::fs::write(&concat_list_path, concat_list)?;

        let ffmpeg_path = find_binary("ffmpeg")?;
        let mut cmd = Command::new(ffmpeg_path);
        cmd.current_dir(&tmp_dir);
        cmd.args([
            "-hide_banner", "-loglevel", "error",
            "-y",
            "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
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

        run_command_cancellable(&mut cmd, "ffmpeg smart-gop concat", cancel_flag)?;
        Ok(())
    })();

    drop(tmp_guard);

    if matches!(step_result, Err(SnipFlowError::Cancelled)) || is_cancelled(cancel_flag) {
        let _ = std::fs::remove_file(&abs_output_path);
        return Err(SnipFlowError::Cancelled);
    }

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
            cancel_flag,
        );
    }

    Ok(())
}

pub fn cut_media_with_progress<F>(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    options: CutOptions,
    cancel_flag: Option<&AtomicBool>,
    on_progress: F,
) -> Result<()>
where
    F: Fn(usize, usize) + Sync,
{
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    if start < 0.0 || end <= start {
        return Err(SnipFlowError::InvalidTimeRange { start, end });
    }

    ensure_distinct_paths(video_path, output_path)?;

    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }

    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    if is_audio_only_ext(&output_ext_lower(output_path)) && options.normalize_audio {
        let (validation, audio_tracks) = match probe_media_summary(video_path) {
            Ok((v, tracks)) => (Some(v), tracks),
            Err(_) => (None, Vec::new()),
        };
        let meta = CutMediaMeta::from_validation(validation.as_ref())
            .with_normalize(true)
            .with_selected_audio_track(options.audio_track_index, &audio_tracks);
        return execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            true,
            meta,
            cancel_flag,
        );
    }

    match options.mode {
        CutMode::StreamCopy => execute_single_cut_with_meta(
            video_path,
            start,
            end,
            output_path,
            false,
            CutMediaMeta::default().with_audio_track(options.audio_track_index),
            cancel_flag,
        ),
        CutMode::SmartCopy => {
            let keyframes = get_keyframes(video_path).unwrap_or_default();
            let (validation, audio_tracks) = match probe_media_summary(video_path) {
                Ok((v, tracks)) => (Some(v), tracks),
                Err(_) => (None, Vec::new()),
            };
            let meta = CutMediaMeta::from_validation(validation.as_ref())
                .with_selected_audio_track(options.audio_track_index, &audio_tracks);
            execute_hybrid_smart_cut_with_meta(
                video_path,
                start,
                end,
                output_path,
                &keyframes,
                meta,
                cancel_flag,
            )
        }
        CutMode::ExactFrame => {
            let (validation, audio_tracks) = match probe_media_summary(video_path) {
                Ok((v, tracks)) => (Some(v), tracks),
                Err(_) => (None, Vec::new()),
            };
            let meta = CutMediaMeta::from_validation(validation.as_ref())
                .with_normalize(options.normalize_audio)
                .with_selected_audio_track(options.audio_track_index, &audio_tracks);
            execute_single_cut_with_meta_progress(
                video_path,
                start,
                end,
                output_path,
                true,
                meta,
                cancel_flag,
                Some(&on_progress),
            )
        }
    }
}

pub fn cut_media(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    options: CutOptions,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    cut_media_with_progress(
        video_path,
        start,
        end,
        output_path,
        options,
        cancel_flag,
        |_, _| {},
    )
}

pub fn lossless_cut_with_options(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    mode: CutMode,
    normalize_audio: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    cut_media(
        video_path,
        start,
        end,
        output_path,
        CutOptions {
            mode,
            normalize_audio,
            audio_track_index: None,
        },
        cancel_flag,
    )
}

pub fn lossless_cut_with_mode_cancellable(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    mode: CutMode,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    lossless_cut_with_options(video_path, start, end, output_path, mode, false, cancel_flag)
}

pub fn lossless_cut_with_mode(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
    mode: CutMode,
) -> Result<()> {
    lossless_cut_with_mode_cancellable(video_path, start, end, output_path, mode, None)
}

pub fn lossless_cut(
    video_path: &Path,
    start: f64,
    end: f64,
    output_path: &Path,
) -> Result<()> {
    lossless_cut_with_mode(video_path, start, end, output_path, CutMode::StreamCopy)
}

pub fn invert_silence(silence_intervals: &[(f64, f64)], total_duration: f64) -> Vec<(f64, f64)> {
    invert_silence_with_padding(silence_intervals, total_duration, 0.0)
}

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

pub fn invert_silence_with_padding(
    silence_intervals: &[(f64, f64)],
    total_duration: f64,
    padding_sec: f64,
) -> Vec<(f64, f64)> {
    invert_silence_with_padding_and_filter(silence_intervals, total_duration, padding_sec, 0.0)
}

pub fn build_exact_merge_filter_script(
    segments: &[(f64, f64)],
    has_video: bool,
    audio_track_indices: &[usize],
    normalize_audio: bool,
    non_square_sar: Option<(u32, u32)>,
) -> Option<String> {
    let valid: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
        .collect();
    if valid.is_empty() || (!has_video && audio_track_indices.is_empty()) {
        return None;
    }

    let mut parts = Vec::with_capacity(
        valid.len() * (usize::from(has_video) + audio_track_indices.len())
            + 2
            + audio_track_indices.len(),
    );
    let mut concat_inputs = String::new();

    for (idx, &(s, e)) in valid.iter().enumerate() {
        if has_video {
            parts.push(format!(
                "[0:v:0]trim=start={s:.6}:end={e:.6},setpts=PTS-STARTPTS[v{idx}]"
            ));
            concat_inputs.push_str(&format!("[v{idx}]"));
        }
        let dur = e - s;
        for (a_pos, &track_idx) in audio_track_indices.iter().enumerate() {
            if dur >= 0.08 {
                let fade_out_start = (dur - 0.010).max(0.0);
                parts.push(format!(
                    "[0:a:{track_idx}]atrim=start={s:.6}:end={e:.6},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.010,afade=t=out:st={fade_out_start:.6}:d=0.010[a{idx}_{a_pos}]"
                ));
            } else {
                parts.push(format!(
                    "[0:a:{track_idx}]atrim=start={s:.6}:end={e:.6},asetpts=PTS-STARTPTS[a{idx}_{a_pos}]"
                ));
            }
            concat_inputs.push_str(&format!("[a{idx}_{a_pos}]"));
        }
    }

    let mut concat_outputs = String::new();
    if has_video {
        if non_square_sar.is_some() {
            concat_outputs.push_str("[vcat]");
        } else {
            concat_outputs.push_str("[vout]");
        }
    }
    for a_pos in 0..audio_track_indices.len() {
        if normalize_audio {
            concat_outputs.push_str(&format!("[acat{a_pos}]"));
        } else {
            concat_outputs.push_str(&format!("[aout{a_pos}]"));
        }
    }

    parts.push(format!(
        "{concat_inputs}concat=n={}:v={}:a={}{concat_outputs}",
        valid.len(),
        usize::from(has_video),
        audio_track_indices.len(),
    ));

    if has_video {
        if let Some((num, den)) = non_square_sar {
            parts.push(format!("[vcat]setsar={num}/{den}[vout]"));
        }
    }
    if normalize_audio {
        for a_pos in 0..audio_track_indices.len() {
            parts.push(format!("[acat{a_pos}]{LOUDNORM_FILTER}[aout{a_pos}]"));
        }
    }

    Some(parts.join(";"))
}

#[derive(Debug, Clone, PartialEq)]
pub struct SubtitleConcatPlan {
    pub leading_offset_sec: f64,
    pub entries: Vec<(usize, f64)>,
}

pub fn build_subtitle_concat_plan(segment_durations: &[(f64, bool)]) -> Option<SubtitleConcatPlan> {
    let mut leading_offset_sec = 0.0_f64;
    let mut entries: Vec<(usize, f64)> = Vec::new();

    for (idx, &(dur, has_packets)) in segment_durations.iter().enumerate() {
        if !dur.is_finite() || dur <= 0.0 {
            continue;
        }
        if has_packets {
            entries.push((idx, dur));
        } else if let Some(last) = entries.last_mut() {
            last.1 += dur;
        } else {
            leading_offset_sec += dur;
        }
    }

    if entries.is_empty() {
        None
    } else {
        Some(SubtitleConcatPlan {
            leading_offset_sec,
            entries,
        })
    }
}

fn subtitle_file_has_packets(path: &Path, ext_str: &str) -> bool {
    let Ok(ffprobe_path) = find_binary("ffprobe") else {
        return false;
    };
    let mut cmd = Command::new(ffprobe_path);
    let entries = if ext_str == "mov" {
        "packet=pts_time,size"
    } else {
        "packet=pts_time"
    };
    cmd.args([
        "-v",
        "error",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-select_streams",
        "s",
        "-show_entries",
        entries,
        "-of",
        "csv=p=0",
    ]);
    cmd.arg(path);
    run_command(&mut cmd, "ffprobe check subtitle packets")
        .map(|out| {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if ext_str == "mov" {
                stdout.lines().any(|line| {
                    line.split(',')
                        .nth(1)
                        .and_then(|sz| sz.trim().parse::<usize>().ok())
                        .is_some_and(|sz| sz > 2)
                })
            } else {
                stdout.lines().any(|l| !l.trim().is_empty())
            }
        })
        .unwrap_or(false)
}

fn move_or_copy_file(src: &Path, dst: &Path) -> Result<()> {
    if std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    std::fs::copy(src, dst)?;
    let _ = std::fs::remove_file(src);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn remux_exact_subtitles(
    video_path: &Path,
    valid_segments: &[(f64, f64)],
    av_merged_path: &Path,
    final_output_path: &Path,
    ext_str: &str,
    extract_sub_codec: &str,
    sub_tmp_dir: &Path,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    let safe_input = prepare_ffmpeg_input_path(video_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mux_sub_codec = if ext_str == "mov" { "mov_text" } else { "copy" };

    let mut seg_flags: Vec<(f64, bool)> = Vec::with_capacity(valid_segments.len());
    for (idx, &(s, e)) in valid_segments.iter().enumerate() {
        if is_cancelled(cancel_flag) {
            return Err(SnipFlowError::Cancelled);
        }
        let dur = e - s;
        let sub_name = format!("sub_{idx:03}.{ext_str}");
        let sub_path = sub_tmp_dir.join(&sub_name);

        let mut cmd = Command::new(&ffmpeg_path);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            FFMPEG_PROTOCOL_WHITELIST,
            "-discard:v",
            "all",
            "-discard:a",
            "all",
            "-i",
        ]);
        cmd.arg(&safe_input);
        cmd.args([
            "-ss",
            &format!("{s:.6}"),
            "-t",
            &format!("{dur:.6}"),
            "-vn",
            "-an",
            "-map",
            "0:s?",
            "-c:s",
            extract_sub_codec,
        ]);
        cmd.arg(&sub_path);

        run_command_cancellable(&mut cmd, "ffmpeg extract exact subtitle segment", cancel_flag)?;
        let has_packets = sub_path.is_file() && subtitle_file_has_packets(&sub_path, ext_str);
        seg_flags.push((dur, has_packets));
    }

    let Some(plan) = build_subtitle_concat_plan(&seg_flags) else {
        return move_or_copy_file(av_merged_path, final_output_path);
    };

    let mut concat_lines = Vec::with_capacity(plan.entries.len() * 2);
    for (idx, dur) in plan.entries {
        let sub_name = format!("sub_{idx:03}.{ext_str}");
        concat_lines.push(format_concat_entry(&sub_name)?);
        concat_lines.push(format!("duration {dur:.6}"));
    }
    let concat_list_path = sub_tmp_dir.join("sub_concat.txt");
    std::fs::write(&concat_list_path, format!("{}\n", concat_lines.join("\n")))?;

    let mut cmd = Command::new(&ffmpeg_path);
    cmd.current_dir(sub_tmp_dir);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-i",
    ]);
    cmd.arg(av_merged_path);
    if plan.leading_offset_sec > 1e-4 {
        cmd.args(["-itsoffset", &format!("{:.6}", plan.leading_offset_sec)]);
    }
    cmd.args(["-f", "concat", "-safe", "0", "-i"]);
    cmd.arg(&concat_list_path);
    cmd.args([
        "-map", "0:v?", "-map", "0:a?", "-map", "1:s?",
        "-c:v", "copy", "-c:a", "copy", "-c:s", mux_sub_codec,
    ]);
    if ext_str == "mov" {
        cmd.args(["-movflags", "+faststart"]);
    }
    cmd.arg(final_output_path);

    let res = run_command_cancellable(&mut cmd, "ffmpeg remux exact subtitles", cancel_flag);
    if matches!(res, Err(SnipFlowError::Cancelled)) {
        let _ = std::fs::remove_file(final_output_path);
    }
    res?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn execute_exact_merge_filtergraph<F>(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    meta: CutMediaMeta<'_>,
    has_video: bool,
    audio_track_indices: &[usize],
    cancel_flag: Option<&AtomicBool>,
    on_progress: &F,
) -> Result<()>
where
    F: Fn(usize, usize) + Sync,
{
    let valid_segments: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
        .collect();
    let total_target_sec: f64 = valid_segments.iter().map(|&(s, e)| e - s).sum();

    let non_square_sar = meta.sample_aspect_ratio.and_then(parse_non_square_sar);
    let Some(script) = build_exact_merge_filter_script(
        &valid_segments,
        has_video,
        audio_track_indices,
        meta.normalize_audio,
        non_square_sar,
    ) else {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    };

    let safe_input = prepare_ffmpeg_input_path(video_path)?;
    let safe_output = prepare_ffmpeg_output_path(output_path)?;
    if let Some(parent) = safe_output.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let is_mp4_family = is_mp4_family_container(&safe_output);
    let is_webm = is_webm_container(&safe_output);
    let ext_str = sanitize_temp_ext(&safe_output, Some(video_path));
    let exact_sub_codec = resolve_subtitle_codec_for_output(&ext_str, meta.subtitle_codecs);
    let preserve_subs = exact_sub_codec.is_some();
    let sub_tmp_guard = if preserve_subs {
        Some(TempDirGuard::create("snipflow_exact_sub")?)
    } else {
        None
    };
    let av_output_path = match sub_tmp_guard.as_ref() {
        Some(guard) => guard.path().join(format!("av_merged.{ext_str}")),
        None => safe_output.clone(),
    };

    let ffmpeg_path = find_binary("ffmpeg")?;

    let build_cmd = |filter_flag: &str, filter_arg: &std::ffi::OsStr| -> Command {
        let mut cmd = Command::new(&ffmpeg_path);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            FFMPEG_PROTOCOL_WHITELIST,
            "-i",
        ]);
        cmd.arg(&safe_input);
        cmd.arg(filter_flag).arg(filter_arg);

        if has_video {
            cmd.args(["-map", "[vout]"]);
        }
        for a_pos in 0..audio_track_indices.len() {
            cmd.args(["-map", &format!("[aout{a_pos}]")]);
        }

        if is_webm {
            if has_video {
                cmd.args([
                    "-c:v", "libvpx-vp9",
                    "-crf", "30",
                    "-b:v", "0",
                    "-deadline", "realtime",
                    "-cpu-used", "4",
                    "-pix_fmt", "yuv420p",
                ]);
            }
            if !audio_track_indices.is_empty() {
                cmd.args(["-c:a", "libopus"]);
                if meta.normalize_audio {
                    cmd.args(["-ar", "48000"]);
                }
            }
            cmd.args(["-avoid_negative_ts", "make_zero"]);
        } else {
            if has_video {
                let (preset, x264_profile) = resolve_x264_preset_and_profile(meta.video_profile);
                cmd.args(["-c:v", "libx264", "-preset", preset]);
                if let Some(profile) = x264_profile {
                    cmd.args(["-profile:v", profile]);
                }
                if let Some(level_str) = meta.video_level.and_then(format_x264_level) {
                    cmd.args(["-level:v", &level_str]);
                }
                if let Some(cp) = meta.color_primaries {
                    cmd.args(["-color_primaries", cp]);
                }
                if let Some(ct) = meta.color_transfer {
                    cmd.args(["-color_trc", ct]);
                }
                if let Some(cs) = meta.color_space {
                    cmd.args(["-colorspace", cs]);
                }
                if let Some(cr) = meta.color_range {
                    cmd.args(["-color_range", cr]);
                }
                cmd.args(["-crf", "18", "-pix_fmt", "yuv420p"]);
                if is_mp4_family {
                    if let Some(tb) = meta.video_time_base {
                        cmd.args(["-video_track_timescale", &tb.to_string()]);
                    }
                }
            }

            if !audio_track_indices.is_empty() {
                push_aac_audio_encoder_args(&mut cmd, meta, audio_track_indices);
            }

            cmd.args(["-avoid_negative_ts", "make_zero"]);
            if is_mp4_family {
                cmd.args(["-movflags", "+faststart"]);
            }
        }

        cmd.args(["-progress", "pipe:1", "-nostats"]);
        cmd.arg(&av_output_path);
        cmd
    };

    let last_pct = AtomicUsize::new(0);
    let max_encode_pct = if preserve_subs { 95 } else { 99 };
    let handle_progress_line = |line: &str| {
        if total_target_sec <= 0.0 {
            return;
        }
        if let Some(out_sec) = parse_ffmpeg_progress_out_time_sec(line) {
            let pct = ((out_sec / total_target_sec).clamp(0.0, 1.0) * (max_encode_pct as f64))
                .round()
                .clamp(0.0, max_encode_pct as f64) as usize;
            let prev = last_pct.load(Ordering::Relaxed);
            if pct > prev
                && last_pct
                    .compare_exchange(prev, pct, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
            {
                on_progress(pct, 100);
            }
        }
    };

    let res = if script.len() <= 12_000 {
        let mut cmd = build_cmd("-filter_complex", std::ffi::OsStr::new(&script));
        run_command_cancellable_with_stdout_lines(
            &mut cmd,
            "ffmpeg exact merge",
            cancel_flag,
            &handle_progress_line,
        )
    } else {
        let tmp_guard = TempDirGuard::create("snipflow_exact_fg")?;
        let script_path = tmp_guard.path().join("exact_filter.txt");
        std::fs::write(&script_path, &script)?;

        let mut cmd = build_cmd("-/filter_complex", script_path.as_os_str());
        let first_res = run_command_cancellable_with_stdout_lines(
            &mut cmd,
            "ffmpeg exact merge (filter script)",
            cancel_flag,
            &handle_progress_line,
        );
        let merged_res = match first_res {
            Err(err) if !matches!(err, SnipFlowError::Cancelled) && {
                let msg = err.to_string();
                msg.contains("Unrecognized option") || msg.contains("Option not found")
            } => {
                let mut fallback_cmd =
                    build_cmd("-filter_complex_script", script_path.as_os_str());
                run_command_cancellable_with_stdout_lines(
                    &mut fallback_cmd,
                    "ffmpeg exact merge (legacy filter script)",
                    cancel_flag,
                    &handle_progress_line,
                )
            }
            other => other,
        };
        drop(tmp_guard);
        merged_res
    };

    if matches!(res, Err(SnipFlowError::Cancelled)) {
        let _ = std::fs::remove_file(&av_output_path);
        if preserve_subs {
            let _ = std::fs::remove_file(&safe_output);
        }
    }
    res?;

    if let (Some(guard), Some(sub_codec)) = (sub_tmp_guard, exact_sub_codec) {
        match remux_exact_subtitles(
            video_path,
            &valid_segments,
            &av_output_path,
            &safe_output,
            &ext_str,
            sub_codec,
            guard.path(),
            cancel_flag,
        ) {
            Ok(()) => {}
            Err(SnipFlowError::Cancelled) => {
                drop(guard);
                return Err(SnipFlowError::Cancelled);
            }
            Err(err) => {
                log::warn!(
                    target: "cut",
                    "Exact subtitle remux failed ({err}); falling back to video+audio output"
                );
                move_or_copy_file(&av_output_path, &safe_output)?;
            }
        }
        drop(guard);
    }

    if !safe_output.is_file() {
        return Err(SnipFlowError::FileNotFound(safe_output));
    }

    on_progress(100, 100);
    Ok(())
}

pub fn merge_media<F>(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    options: CutOptions,
    cancel_flag: Option<&AtomicBool>,
    on_progress: F,
) -> Result<()>
where
    F: Fn(usize, usize) + Sync,
{
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    if segments.is_empty() {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }

    ensure_distinct_paths(video_path, output_path)?;

    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }

    if segments.len() == 1 {
        let (s, e) = segments[0];
        if options.mode == CutMode::ExactFrame && !is_audio_only_ext(&output_ext_lower(output_path))
        {
            cut_media_with_progress(
                video_path,
                s,
                e,
                output_path,
                options,
                cancel_flag,
                &on_progress,
            )?;
            return Ok(());
        }
        cut_media(video_path, s, e, output_path, options, cancel_flag)?;
        if is_cancelled(cancel_flag) {
            return Err(SnipFlowError::Cancelled);
        }
        on_progress(1, 1);
        return Ok(());
    }

    let ext_str = sanitize_temp_ext(output_path, Some(video_path));
    let needs_cross_container_sub_probe = options.mode == CutMode::StreamCopy
        && supports_subtitle_copy(output_path)
        && output_ext_lower(video_path) != ext_str;

    let (validation, audio_tracks) =
        if options.mode != CutMode::StreamCopy
            || is_audio_only_ext(&ext_str)
            || needs_cross_container_sub_probe
        {
            match probe_media_summary(video_path) {
                Ok((v, tracks)) => (Some(v), tracks),
                Err(_) => (None, Vec::new()),
            }
        } else {
            (None, Vec::new())
        };

    if is_audio_only_ext(&ext_str)
        && (options.normalize_audio
            || options.mode == CutMode::ExactFrame
            || validation.as_ref().is_some_and(|v| !v.has_video))
    {
        let valid_total = segments.iter().filter(|&&(s, e)| e > s).count().max(1);
        extract_merged_audio_segments_with_options(
            video_path,
            segments,
            output_path,
            options.audio_track_index.or(Some(0)),
            options.normalize_audio,
            cancel_flag,
        )?;
        on_progress(valid_total, valid_total);
        return Ok(());
    }

    if options.mode == CutMode::ExactFrame {
        let has_video = validation.as_ref().is_none_or(|v| v.has_video);
        let audio_track_indices: Vec<usize> = if validation.as_ref().is_some_and(|v| !v.has_audio) {
            Vec::new()
        } else if let Some(idx) = options.audio_track_index {
            vec![if !audio_tracks.is_empty() && idx < audio_tracks.len() {
                idx
            } else {
                0
            }]
        } else if !audio_tracks.is_empty() {
            (0..audio_tracks.len()).collect()
        } else {
            vec![0]
        };
        let meta = CutMediaMeta::from_validation(validation.as_ref())
            .with_normalize(options.normalize_audio)
            .with_selected_audio_track(options.audio_track_index, &audio_tracks);
        execute_exact_merge_filtergraph(
            video_path,
            segments,
            output_path,
            meta,
            has_video,
            &audio_track_indices,
            cancel_flag,
            &on_progress,
        )?;
        return Ok(());
    }

    let cached_keyframes = if options.mode == CutMode::SmartCopy {
        get_keyframes(video_path).unwrap_or_default()
    } else {
        Vec::new()
    };
    let chunk_meta = CutMediaMeta::from_validation(validation.as_ref())
        .with_normalize(false)
        .with_selected_audio_track(options.audio_track_index, &audio_tracks);

    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }

    let tmp_guard = TempDirGuard::create("snipflow_concat")?;
    let tmp_dir = tmp_guard.path();

    let mut jobs: Vec<(f64, f64, PathBuf)> = Vec::new();
    let mut concat_entries: Vec<String> = Vec::new();

    for (idx, &(s, e)) in segments.iter().enumerate() {
        if e <= s {
            continue;
        }
        let clip_file_name = format!("chunk_{:03}.{}", idx, ext_str);
        let clip_path = tmp_dir.join(&clip_file_name);
        jobs.push((s, e, clip_path));
        concat_entries.push(format_concat_entry(&clip_file_name)?);
    }

    if jobs.is_empty() {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }

    let (_, encoder_threads) = compute_parallel_worker_plan(jobs.len());
    let job_meta = chunk_meta.with_encoder_threads(encoder_threads);

    run_parallel_jobs_controlled(
        &jobs,
        cancel_flag,
        |&(s, e, ref clip_path)| {
            export_single_segment_with_mode(
                video_path,
                s,
                e,
                clip_path,
                options.mode,
                &cached_keyframes,
                job_meta,
                cancel_flag,
            )
        },
        &on_progress,
    )?;

    if is_cancelled(cancel_flag) {
        drop(tmp_guard);
        return Err(SnipFlowError::Cancelled);
    }

    let concat_list_path = tmp_dir.join("concat_list.txt");
    std::fs::write(&concat_list_path, concat_entries.join("\n"))?;

    let abs_output_path = prepare_ffmpeg_output_path(output_path)?;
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
        "-hide_banner", "-loglevel", "error",
        "-y",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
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

    let res = run_command_cancellable(&mut cmd, "ffmpeg seamless concat", cancel_flag);
    drop(tmp_guard);
    if matches!(res, Err(SnipFlowError::Cancelled)) {
        let _ = std::fs::remove_file(&abs_output_path);
    }

    res?;
    Ok(())
}

pub fn seamless_merge_with_options<F>(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    mode: CutMode,
    normalize_audio: bool,
    cancel_flag: Option<&AtomicBool>,
    on_progress: F,
) -> Result<()>
where
    F: Fn(usize, usize) + Sync,
{
    merge_media(
        video_path,
        segments,
        output_path,
        CutOptions {
            mode,
            normalize_audio,
            audio_track_index: None,
        },
        cancel_flag,
        on_progress,
    )
}

pub fn seamless_merge_with_progress<F>(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    mode: CutMode,
    cancel_flag: Option<&AtomicBool>,
    on_progress: F,
) -> Result<()>
where
    F: Fn(usize, usize) + Sync,
{
    seamless_merge_with_options(
        video_path,
        segments,
        output_path,
        mode,
        false,
        cancel_flag,
        on_progress,
    )
}

pub fn seamless_merge_with_mode(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    mode: CutMode,
) -> Result<()> {
    seamless_merge_with_progress(video_path, segments, output_path, mode, None, |_, _| {})
}

pub fn seamless_merge(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
) -> Result<()> {
    seamless_merge_with_mode(video_path, segments, output_path, CutMode::StreamCopy)
}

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
    let abs_source = prepare_ffmpeg_input_path(video_path)?;
    let abs_output = prepare_ffmpeg_output_path(output_path)?;

    if let Some(parent) = abs_output.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-ss",
        &format!("{:.6}", timestamp_sec.max(0.0)),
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

pub fn batch_export_media<F>(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_dir: &Path,
    prefix: &str,
    container_ext: &str,
    options: CutOptions,
    cancel_flag: Option<&AtomicBool>,
    on_progress: F,
) -> Result<Vec<PathBuf>>
where
    F: Fn(usize, usize) + Sync,
{
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }

    if segments.is_empty() {
        return Ok(Vec::new());
    }

    std::fs::create_dir_all(output_dir)?;

    let effective_mode = if is_audio_only_ext(container_ext) && options.normalize_audio {
        CutMode::ExactFrame
    } else {
        options.mode
    };

    let cached_keyframes = if effective_mode == CutMode::SmartCopy {
        get_keyframes(video_path).unwrap_or_default()
    } else {
        Vec::new()
    };
    let (validation, audio_tracks) = if effective_mode != CutMode::StreamCopy {
        match probe_media_summary(video_path) {
            Ok((v, tracks)) => (Some(v), tracks),
            Err(_) => (None, Vec::new()),
        }
    } else {
        (None, Vec::new())
    };
    let meta = CutMediaMeta::from_validation(validation.as_ref())
        .with_normalize(options.normalize_audio)
        .with_selected_audio_track(options.audio_track_index, &audio_tracks);

    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }

    let mut reserved = std::collections::HashSet::with_capacity(segments.len());
    let mut jobs: Vec<(f64, f64, PathBuf)> = Vec::with_capacity(segments.len());
    for &(start, end) in segments {
        if end <= start {
            continue;
        }
        let clip_no = jobs.len() + 1;
        let raw_path = output_dir.join(format!("{}_{:03}.{}", prefix, clip_no, container_ext));
        let mut candidate = unique_output_path(&raw_path);
        let mut bump = 2usize;
        while reserved.contains(&candidate) {
            candidate = output_dir.join(format!(
                "{}_{:03}_{}.{}",
                prefix, clip_no, bump, container_ext
            ));
            bump += 1;
        }
        reserved.insert(candidate.clone());
        jobs.push((start, end, candidate));
    }

    if jobs.is_empty() {
        return Ok(Vec::new());
    }

    let (_, encoder_threads) = compute_parallel_worker_plan(jobs.len());
    let job_meta = meta.with_encoder_threads(encoder_threads);

    run_parallel_jobs_controlled(
        &jobs,
        cancel_flag,
        |&(start, end, ref clip_path)| {
            export_single_segment_with_mode(
                video_path,
                start,
                end,
                clip_path,
                effective_mode,
                &cached_keyframes,
                job_meta,
                cancel_flag,
            )
        },
        &on_progress,
    )?;

    Ok(jobs.into_iter().map(|(_, _, path)| path).collect())
}

pub fn batch_export_segments_with_options<F>(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_dir: &Path,
    prefix: &str,
    container_ext: &str,
    mode: CutMode,
    normalize_audio: bool,
    cancel_flag: Option<&AtomicBool>,
    on_progress: F,
) -> Result<Vec<PathBuf>>
where
    F: Fn(usize, usize) + Sync,
{
    batch_export_media(
        video_path,
        segments,
        output_dir,
        prefix,
        container_ext,
        CutOptions {
            mode,
            normalize_audio,
            audio_track_index: None,
        },
        cancel_flag,
        on_progress,
    )
}

pub fn batch_export_segments_with_progress<F>(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_dir: &Path,
    prefix: &str,
    container_ext: &str,
    mode: CutMode,
    cancel_flag: Option<&AtomicBool>,
    on_progress: F,
) -> Result<Vec<PathBuf>>
where
    F: Fn(usize, usize) + Sync,
{
    batch_export_segments_with_options(
        video_path,
        segments,
        output_dir,
        prefix,
        container_ext,
        mode,
        false,
        cancel_flag,
        on_progress,
    )
}

pub fn batch_export_segments_with_mode(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_dir: &Path,
    prefix: &str,
    container_ext: &str,
    mode: CutMode,
) -> Result<Vec<PathBuf>> {
    batch_export_segments_with_progress(
        video_path,
        segments,
        output_dir,
        prefix,
        container_ext,
        mode,
        None,
        |_, _| {},
    )
}

pub fn build_audio_concat_filter_script_with_options(
    segments: &[(f64, f64)],
    track_index: usize,
    normalize_audio: bool,
) -> Option<String> {
    let valid: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
        .collect();
    if valid.is_empty() {
        return None;
    }

    let mut parts = Vec::with_capacity(valid.len() + 1);
    let mut labels = String::new();
    for (idx, &(s, e)) in valid.iter().enumerate() {
        let dur = e - s;
        if dur >= 0.08 {
            let fade_out_start = (dur - 0.010).max(0.0);
            parts.push(format!(
                "[0:a:{track_index}]atrim=start={s:.3}:end={e:.3},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.010,afade=t=out:st={fade_out_start:.3}:d=0.010[a{idx}]"
            ));
        } else {
            parts.push(format!(
                "[0:a:{track_index}]atrim=start={s:.3}:end={e:.3},asetpts=PTS-STARTPTS[a{idx}]"
            ));
        }
        labels.push_str(&format!("[a{idx}]"));
    }
    if normalize_audio {
        parts.push(format!(
            "{labels}concat=n={}:v=0:a=1,{LOUDNORM_FILTER}[aout]",
            valid.len()
        ));
    } else {
        parts.push(format!("{labels}concat=n={}:v=0:a=1[aout]", valid.len()));
    }
    Some(parts.join(";"))
}

pub fn build_audio_concat_filter_script(
    segments: &[(f64, f64)],
    track_index: usize,
) -> Option<String> {
    build_audio_concat_filter_script_with_options(segments, track_index, false)
}

pub fn extract_audio_stream_with_options(
    video_path: &Path,
    start: Option<f64>,
    end: Option<f64>,
    output_path: &Path,
    track_index: Option<usize>,
    normalize_audio: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }

    ensure_distinct_paths(video_path, output_path)?;

    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }

    if let Some(parent) = output_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let safe_input = prepare_ffmpeg_input_path(video_path)?;
    let safe_output = prepare_ffmpeg_output_path(output_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);

    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
    ]);

    if let Some(s) = start {
        cmd.args(["-ss", &format!("{:.6}", s.max(0.0))]);
    }

    cmd.args(["-i"]);
    cmd.arg(&safe_input);

    if let (Some(s), Some(e)) = (start, end) {
        if e > s {
            cmd.args(["-t", &format!("{:.6}", e - s)]);
        }
    }

    let map_arg = format!("0:a:{}", track_index.unwrap_or(0));
    cmd.args(["-map", &map_arg, "-vn"]);

    let ext = output_ext_lower(&safe_output);
    if normalize_audio {
        cmd.args(["-af", LOUDNORM_FILTER]);
    }
    let source_codec = if !normalize_audio && (ext == "m4a" || ext == "aac") {
        probe_media_summary(video_path).ok().and_then(|(_, tracks)| {
            let target_idx = track_index.unwrap_or(0);
            tracks
                .iter()
                .find(|t| t.track_index == target_idx)
                .or_else(|| tracks.first())
                .map(|t| t.codec.clone())
        })
    } else {
        None
    };
    push_audio_encoder_args(&mut cmd, &ext, source_codec.as_deref(), !normalize_audio);

    cmd.arg(&safe_output);

    let res = run_command_cancellable(&mut cmd, "ffmpeg extract audio", cancel_flag);
    if matches!(res, Err(SnipFlowError::Cancelled)) {
        let _ = std::fs::remove_file(&safe_output);
    }
    res?;

    if !safe_output.is_file() {
        return Err(SnipFlowError::FileNotFound(safe_output));
    }

    Ok(())
}

pub fn extract_audio_stream_cancellable(
    video_path: &Path,
    start: Option<f64>,
    end: Option<f64>,
    output_path: &Path,
    track_index: Option<usize>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    extract_audio_stream_with_options(
        video_path,
        start,
        end,
        output_path,
        track_index,
        false,
        cancel_flag,
    )
}

pub fn extract_merged_audio_segments_with_options(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    track_index: Option<usize>,
    normalize_audio: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    ensure_distinct_paths(video_path, output_path)?;

    if is_cancelled(cancel_flag) {
        return Err(SnipFlowError::Cancelled);
    }

    let valid: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
        .collect();
    if valid.is_empty() {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }
    if valid.len() == 1 {
        let (s, e) = valid[0];
        return extract_audio_stream_with_options(
            video_path,
            Some(s),
            Some(e),
            output_path,
            track_index,
            normalize_audio,
            cancel_flag,
        );
    }

    let Some(script) =
        build_audio_concat_filter_script_with_options(&valid, track_index.unwrap_or(0), normalize_audio)
    else {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    };

    let abs_src = prepare_ffmpeg_input_path(video_path)?;
    let abs_out = prepare_ffmpeg_output_path(output_path)?;
    if let Some(parent) = abs_out.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let ext = output_ext_lower(&abs_out);
    let ffmpeg_path = find_binary("ffmpeg")?;

    if script.len() <= 12_000 {
        let mut cmd = Command::new(&ffmpeg_path);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            FFMPEG_PROTOCOL_WHITELIST,
        ])
        .arg("-i")
        .arg(&abs_src);
        cmd.args(["-filter_complex", &script, "-map", "[aout]", "-vn"]);
        push_audio_encoder_args(&mut cmd, &ext, None, false);
        cmd.arg(&abs_out);

        let res = run_command_cancellable(&mut cmd, "ffmpeg merge audio segments", cancel_flag);
        if matches!(res, Err(SnipFlowError::Cancelled)) {
            let _ = std::fs::remove_file(&abs_out);
        }
        res?;
    } else {
        let tmp_guard = TempDirGuard::create("snipflow_audio_merge")?;
        let tmp_dir = tmp_guard.path();

        let mut jobs: Vec<(f64, f64, PathBuf)> = Vec::with_capacity(valid.len());
        let mut concat_entries: Vec<String> = Vec::with_capacity(valid.len());
        for (idx, &(s, e)) in valid.iter().enumerate() {
            let chunk_name = format!("chunk_{idx:03}.wav");
            let chunk_path = tmp_dir.join(&chunk_name);
            jobs.push((s, e, chunk_path));
            concat_entries.push(format_concat_entry(&chunk_name)?);
        }

        let job_res = run_parallel_jobs_controlled(
            &jobs,
            cancel_flag,
            |&(s, e, ref chunk_path)| {
                extract_audio_stream_cancellable(
                    &abs_src,
                    Some(s),
                    Some(e),
                    chunk_path,
                    track_index,
                    cancel_flag,
                )
            },
            |_, _| {},
        );
        if let Err(err) = job_res {
            drop(tmp_guard);
            if matches!(err, SnipFlowError::Cancelled) {
                let _ = std::fs::remove_file(&abs_out);
            }
            return Err(err);
        }

        let concat_list_path = tmp_dir.join("concat_list.txt");
        std::fs::write(&concat_list_path, concat_entries.join("\n"))?;

        let mut cmd = Command::new(&ffmpeg_path);
        cmd.current_dir(tmp_dir);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            FFMPEG_PROTOCOL_WHITELIST,
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
        ]);
        cmd.arg(&concat_list_path);
        cmd.arg("-vn");
        if normalize_audio {
            cmd.args(["-af", LOUDNORM_FILTER]);
        }
        push_audio_encoder_args(&mut cmd, &ext, None, false);
        cmd.arg(&abs_out);

        let res = run_command_cancellable(&mut cmd, "ffmpeg merge audio concat", cancel_flag);
        drop(tmp_guard);
        if matches!(res, Err(SnipFlowError::Cancelled)) {
            let _ = std::fs::remove_file(&abs_out);
        }
        res?;
    }

    if !abs_out.is_file() {
        return Err(SnipFlowError::FileNotFound(abs_out));
    }

    Ok(())
}

pub fn extract_merged_audio_segments(
    video_path: &Path,
    segments: &[(f64, f64)],
    output_path: &Path,
    track_index: Option<usize>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<()> {
    extract_merged_audio_segments_with_options(
        video_path,
        segments,
        output_path,
        track_index,
        false,
        cancel_flag,
    )
}

pub fn extract_audio_stream(
    video_path: &Path,
    start: Option<f64>,
    end: Option<f64>,
    output_path: &Path,
    track_index: Option<usize>,
) -> Result<()> {
    extract_audio_stream_cancellable(video_path, start, end, output_path, track_index, None)
}
