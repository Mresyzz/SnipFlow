use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use regex::Regex;
use serde::{Deserialize, Serialize};
use crate::core::ffmpeg::{
    find_binary, get_audio_streams, get_duration, prepare_ffmpeg_input_path,
    run_command_cancellable, FFMPEG_PROTOCOL_WHITELIST,
};
use crate::core::waveform::compute_waveform_peaks_from_pcm_s16le;
use crate::error::{Result, SnipFlowError};

static RE_MEAN_VOLUME: OnceLock<Regex> = OnceLock::new();
static RE_MAX_VOLUME: OnceLock<Regex> = OnceLock::new();
static RE_SILENCE_START: OnceLock<Regex> = OnceLock::new();
static RE_SILENCE_END: OnceLock<Regex> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AudioVolumeProfile {
    pub mean_volume_db: f64,
    pub max_volume_db: f64,
    pub recommended_silence_db: f64,
}

#[derive(Debug, Clone)]
pub struct SinglePassAudioAnalysis {
    pub silence_intervals: Vec<(f64, f64)>,
    pub waveform_peaks: Vec<f32>,
    pub volume_profile: Option<AudioVolumeProfile>,
}

pub fn parse_volumedetect_output(stderr: &str) -> Result<AudioVolumeProfile> {
    let re_mean = RE_MEAN_VOLUME.get_or_init(|| {
        Regex::new(r"mean_volume:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dB").expect("valid mean_volume regex")
    });
    let re_max = RE_MAX_VOLUME.get_or_init(|| {
        Regex::new(r"max_volume:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dB").expect("valid max_volume regex")
    });

    let mean_db = re_mean
        .captures(stderr)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(-35.0);

    let max_db = re_max
        .captures(stderr)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .unwrap_or(-3.0);

    // Adaptive noise floor calibration formula:
    // After 85Hz-7800Hz voice bandpass filtering, continuous AC/fan hum is attenuated.
    // Setting threshold at mean_db - 6.5dB reliably catches pauses without cutting off quiet syllables.
    let rec_db = (mean_db - 6.5).clamp(-50.0, -18.0);
    let rounded_rec = (rec_db * 10.0).round() / 10.0;

    Ok(AudioVolumeProfile {
        mean_volume_db: (mean_db * 10.0).round() / 10.0,
        max_volume_db: (max_db * 10.0).round() / 10.0,
        recommended_silence_db: rounded_rec,
    })
}

pub fn probe_audio_volume_cancellable(
    video_path: &Path,
    track_index: Option<usize>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<AudioVolumeProfile> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    let tracks = get_audio_streams(video_path)?;
    if tracks.is_empty() {
        return Ok(AudioVolumeProfile {
            mean_volume_db: -90.0,
            max_volume_db: -90.0,
            recommended_silence_db: -30.0,
        });
    }

    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);
    let map_arg = format!("0:a:{}", track_index.unwrap_or(0));

    cmd.args([
        "-nostats",
        "-hide_banner",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-vn",
        "-i",
    ]);
    cmd.arg(&safe_path);
    cmd.args([
        "-map",
        &map_arg,
        "-af",
        "highpass=f=85,lowpass=f=7800,volumedetect",
        "-f",
        "null",
        "-",
    ]);

    let output = run_command_cancellable(&mut cmd, "ffmpeg volumedetect probe", cancel_flag)?;
    let stderr = String::from_utf8_lossy(&output.stderr);

    parse_volumedetect_output(&stderr)
}

pub fn probe_audio_volume(
    video_path: &Path,
    track_index: Option<usize>,
) -> Result<AudioVolumeProfile> {
    probe_audio_volume_cancellable(video_path, track_index, None)
}

pub fn detect_silence_track_with_duration_cancellable(
    video_path: &Path,
    noise_db: f64,
    min_duration: f64,
    track_index: Option<usize>,
    known_duration: Option<f64>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<(f64, f64)>> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    if min_duration <= 0.0 {
        return Err(SnipFlowError::InvalidTimeRange {
            start: 0.0,
            end: min_duration,
        });
    }

    let total_duration = if let Some(d) = known_duration.filter(|d| d.is_finite() && *d > 0.0) {
        Some(d)
    } else {
        let tracks = get_audio_streams(video_path)?;
        if tracks.is_empty() {
            return Ok(Vec::new());
        }
        get_duration(video_path).ok()
    };

    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let normalized_db = if noise_db > 0.0 { -noise_db } else { noise_db };
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);

    let filter_arg = format!(
        "highpass=f=85,lowpass=f=7800,silencedetect=noise={}dB:d={}",
        normalized_db, min_duration
    );

    cmd.args([
        "-nostats",
        "-hide_banner",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-vn",
        "-i",
    ]);
    cmd.arg(&safe_path);

    let map_arg = format!("0:a:{}", track_index.unwrap_or(0));
    cmd.args([
        "-map",
        &map_arg,
        "-af",
        &filter_arg,
        "-f",
        "null",
        "-",
    ]);

    let output = run_command_cancellable(&mut cmd, "ffmpeg detect silence", cancel_flag)?;
    let stderr = String::from_utf8_lossy(&output.stderr);

    parse_silencedetect_logs(&stderr, total_duration)
}

pub fn analyze_audio_track_single_pass(
    video_path: &Path,
    noise_db: f64,
    min_duration: f64,
    waveform_bins: usize,
    track_index: Option<usize>,
    known_duration: Option<f64>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SinglePassAudioAnalysis> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }
    if min_duration <= 0.0 {
        return Err(SnipFlowError::InvalidTimeRange {
            start: 0.0,
            end: min_duration,
        });
    }

    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let normalized_db = if noise_db > 0.0 { -noise_db } else { noise_db };
    let idx = track_index.unwrap_or(0);
    let filter_complex = format!(
        "[0:a:{idx}]asplit=2[a_sil][a_wav];[a_sil]highpass=f=85,lowpass=f=7800,silencedetect=noise={normalized_db}dB:d={min_duration},volumedetect[a_s]"
    );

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
        "-filter_complex",
        &filter_complex,
        "-map",
        "[a_s]",
        "-f",
        "null",
        "-",
        "-map",
        "[a_wav]",
        "-ac",
        "1",
        "-ar",
        "1000",
        "-c:a",
        "pcm_s16le",
        "-f",
        "s16le",
        "pipe:1",
    ]);

    let output = run_command_cancellable(&mut cmd, "ffmpeg single-pass audio analysis", cancel_flag)?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    let silence_intervals = parse_silencedetect_logs(&stderr, known_duration)?;
    let volume_profile = if stderr.contains("mean_volume:") {
        parse_volumedetect_output(&stderr).ok()
    } else {
        None
    };
    let waveform_peaks = if waveform_bins > 0 {
        compute_waveform_peaks_from_pcm_s16le(&output.stdout, waveform_bins)
    } else {
        Vec::new()
    };

    Ok(SinglePassAudioAnalysis {
        silence_intervals,
        waveform_peaks,
        volume_profile,
    })
}

pub fn detect_silence_track_with_duration(
    video_path: &Path,
    noise_db: f64,
    min_duration: f64,
    track_index: Option<usize>,
    known_duration: Option<f64>,
) -> Result<Vec<(f64, f64)>> {
    detect_silence_track_with_duration_cancellable(
        video_path,
        noise_db,
        min_duration,
        track_index,
        known_duration,
        None,
    )
}

pub fn detect_silence_track(
    video_path: &Path,
    noise_db: f64,
    min_duration: f64,
    track_index: Option<usize>,
) -> Result<Vec<(f64, f64)>> {
    detect_silence_track_with_duration(video_path, noise_db, min_duration, track_index, None)
}

pub fn detect_silence(
    video_path: &Path,
    noise_db: f64,
    min_duration: f64,
) -> Result<Vec<(f64, f64)>> {
    detect_silence_track(video_path, noise_db, min_duration, None)
}

pub fn parse_silencedetect_logs(
    stderr: &str,
    fallback_duration: Option<f64>,
) -> Result<Vec<(f64, f64)>> {
    let re_start = RE_SILENCE_START.get_or_init(|| {
        Regex::new(r"silence_start:\s*([0-9]+(?:\.[0-9]+)?)").expect("valid silence_start regex")
    });
    let re_end = RE_SILENCE_END.get_or_init(|| {
        Regex::new(r"silence_end:\s*([0-9]+(?:\.[0-9]+)?)").expect("valid silence_end regex")
    });

    let mut intervals = Vec::new();
    let mut pending_start: Option<f64> = None;

    for line in stderr.lines() {
        if let Some(caps) = re_start.captures(line) {
            if let Some(m) = caps.get(1) {
                if let Ok(val) = m.as_str().parse::<f64>() {
                    pending_start = Some(val);
                }
            }
        } else if let Some(caps) = re_end.captures(line) {
            if let Some(m) = caps.get(1) {
                if let Ok(end_val) = m.as_str().parse::<f64>() {
                    if let Some(start_val) = pending_start.take() {
                        if end_val > start_val {
                            intervals.push((start_val, end_val));
                        }
                    }
                }
            }
        }
    }

    // If media concludes with ongoing silence, cap interval to video duration
    if let Some(start_val) = pending_start {
        if let Some(total_duration) = fallback_duration {
            if total_duration > start_val {
                intervals.push((start_val, total_duration));
            }
        }
    }

    Ok(intervals)
}
