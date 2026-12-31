use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use regex::Regex;
use crate::core::ffmpeg::{
    find_binary, get_audio_streams, prepare_ffmpeg_input_path, run_command_cancellable,
    FFMPEG_PROTOCOL_WHITELIST,
};
use crate::error::{Result, SnipFlowError};

static RE_EBUR128_PEAK: OnceLock<Regex> = OnceLock::new();
static RE_SHOWINFO_PTS: OnceLock<Regex> = OnceLock::new();

pub fn detect_peak_highlights_cancellable(
    video_path: &Path,
    peak_threshold_lufs: f64,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<f64>> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    let has_audio = get_audio_streams(video_path)
        .map(|tracks| !tracks.is_empty())
        .unwrap_or(false);

    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    // Run audio EBU R128 and visual I-frame scene-change scans in parallel threads
    let (audio_res, visual_res) = std::thread::scope(|s| {
        let audio_handle = s.spawn(|| {
            if has_audio {
                detect_audio_ebur128_peaks(video_path, peak_threshold_lufs, cancel_flag)
            } else {
                Ok(Vec::new())
            }
        });
        let visual_handle = s.spawn(|| {
            detect_visual_scene_highlights_cancellable(video_path, 0.32, cancel_flag)
        });

        (
            audio_handle.join().unwrap_or_else(|_| Ok(Vec::new())),
            visual_handle.join().unwrap_or_else(|_| Ok(Vec::new())),
        )
    });

    if matches!(audio_res, Err(SnipFlowError::Cancelled))
        || matches!(visual_res, Err(SnipFlowError::Cancelled))
        || cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed))
    {
        return Err(SnipFlowError::Cancelled);
    }

    let audio_peaks = audio_res.unwrap_or_default();
    let visual_peaks = visual_res.unwrap_or_default();
    let mut combined_peaks = Vec::with_capacity(audio_peaks.len() + visual_peaks.len());
    combined_peaks.extend(audio_peaks);
    combined_peaks.extend(visual_peaks);

    Ok(merge_and_dedup_peaks(&mut combined_peaks, 3.0))
}

pub fn detect_peak_highlights(
    video_path: &Path,
    peak_threshold_lufs: f64,
) -> Result<Vec<f64>> {
    detect_peak_highlights_cancellable(video_path, peak_threshold_lufs, None)
}

// Bandpass 120Hz-6kHz suppresses desk thumps and keyboard clicks before EBU R128 scan.
fn detect_audio_ebur128_peaks(
    video_path: &Path,
    peak_threshold_lufs: f64,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<f64>> {
    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);

    cmd.args([
        "-nostats",
        "-hide_banner",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-vn",
        "-i",
    ]);
    cmd.arg(&safe_path);
    cmd.args([
        "-af",
        "highpass=f=120,lowpass=f=6000,ebur128=framelog=info",
        "-f",
        "null",
        "-",
    ]);

    let output = run_command_cancellable(&mut cmd, "ffmpeg detect audio peak highlights", cancel_flag)?;
    let stderr = String::from_utf8_lossy(&output.stderr);

    parse_ebur128_peaks(&stderr, peak_threshold_lufs)
}

pub fn detect_visual_scene_highlights_cancellable(
    video_path: &Path,
    scene_threshold: f64,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<f64>> {
    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);

    let vf_expr = format!("select='gt(scene,{:.2})',showinfo", scene_threshold.clamp(0.1, 0.9));

    cmd.args([
        "-nostats",
        "-hide_banner",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-skip_frame", "nokey",
        "-an",
        "-i",
    ]);
    cmd.arg(&safe_path);
    cmd.args([
        "-vf",
        &vf_expr,
        "-f",
        "null",
        "-",
    ]);

    let output = run_command_cancellable(&mut cmd, "ffmpeg detect visual scene highlights", cancel_flag)?;
    let stderr = String::from_utf8_lossy(&output.stderr);

    parse_showinfo_scene_peaks(&stderr)
}

pub fn detect_visual_scene_highlights(video_path: &Path, scene_threshold: f64) -> Result<Vec<f64>> {
    detect_visual_scene_highlights_cancellable(video_path, scene_threshold, None)
}

pub fn parse_ebur128_peaks(stderr: &str, threshold_lufs: f64) -> Result<Vec<f64>> {
    let re_record = RE_EBUR128_PEAK.get_or_init(|| {
        Regex::new(r"t:\s*([0-9.]+)\s+TARGET:.*M:\s*([-\w.]+)").expect("valid ebur128 regex")
    });

    let mut peaks = Vec::new();
    let mut last_peak_time: f64 = -10.0;

    for line in stderr.lines() {
        if let Some(caps) = re_record.captures(line) {
            let t_str = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let m_str = caps.get(2).map(|m| m.as_str()).unwrap_or("");

            if let (Ok(t), Ok(m)) = (t_str.parse::<f64>(), m_str.parse::<f64>()) {
                if m >= threshold_lufs && (t - last_peak_time) > 3.0 {
                    peaks.push(t);
                    last_peak_time = t;
                }
            }
        }
    }

    Ok(peaks)
}

pub fn parse_showinfo_scene_peaks(stderr: &str) -> Result<Vec<f64>> {
    let re_pts = RE_SHOWINFO_PTS.get_or_init(|| {
        Regex::new(r"pts_time:\s*([0-9]+(?:\.[0-9]+)?)").expect("valid showinfo regex")
    });

    let mut peaks = Vec::new();
    for line in stderr.lines() {
        if let Some(caps) = re_pts.captures(line) {
            if let Some(m) = caps.get(1) {
                if let Ok(t) = m.as_str().parse::<f64>() {
                    if t > 0.1 {
                        peaks.push(t);
                    }
                }
            }
        }
    }

    Ok(peaks)
}

pub fn merge_and_dedup_peaks(peaks: &mut [f64], min_cooldown_sec: f64) -> Vec<f64> {
    peaks.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

    let mut result = Vec::new();
    let mut last_ts = -min_cooldown_sec * 2.0;

    for &t in peaks.iter() {
        if t >= 0.0 && (t - last_ts) >= min_cooldown_sec {
            result.push((t * 100.0).round() / 100.0);
            last_ts = t;
        }
    }

    result
}

pub fn build_highlight_segments(
    peaks: &[f64],
    total_duration: f64,
    pre_roll: f64,
    post_roll: f64,
) -> Vec<(f64, f64)> {
    if peaks.is_empty() || total_duration <= 0.0 {
        return Vec::new();
    }

    let pre = pre_roll.max(0.5);
    let post = post_roll.max(0.5);

    let mut sorted = peaks.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

    let mut merged: Vec<(f64, f64)> = Vec::new();

    for p in sorted {
        let start = (p - pre).max(0.0);
        let end = (p + post).min(total_duration);
        if end <= start {
            continue;
        }

        if let Some(last) = merged.last_mut() {
            if start <= last.1 + 0.25 {
                last.1 = last.1.max(end);
                continue;
            }
        }
        merged.push((
            (start * 100.0).round() / 100.0,
            (end * 100.0).round() / 100.0,
        ));
    }

    merged
}
