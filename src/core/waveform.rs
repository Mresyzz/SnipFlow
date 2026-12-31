use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use crate::core::ffmpeg::{
    find_binary, prepare_ffmpeg_input_path, run_command_cancellable, FFMPEG_PROTOCOL_WHITELIST,
};
use crate::error::{Result, SnipFlowError};

/// Compute adaptive waveform bin count based on media duration.
pub fn compute_adaptive_waveform_bins(duration_sec: f64) -> usize {
    if !duration_sec.is_finite() || duration_sec <= 120.0 {
        return 1200;
    }
    if duration_sec <= 1200.0 {
        ((duration_sec * 4.0).round() as usize).clamp(1200, 4800)
    } else {
        let extra = ((duration_sec - 1200.0) * 2.0).round() as usize;
        (4800 + extra).clamp(4800, 12000)
    }
}

pub fn compute_waveform_peaks_from_pcm_s16le(raw_bytes: &[u8], samples_count: usize) -> Vec<f32> {
    if samples_count == 0 {
        return Vec::new();
    }

    let sample_count = raw_bytes.len() / 2;
    if sample_count == 0 {
        return vec![0.0; samples_count];
    }

    let ratio = sample_count as f64 / samples_count as f64;
    let mut peaks = Vec::with_capacity(samples_count);
    let mut max_rms: f64 = 0.001;

    for i in 0..samples_count {
        let start_idx = (((i as f64) * ratio).floor() as usize).min(sample_count - 1);
        let mut end_idx = (((i + 1) as f64) * ratio).ceil() as usize;
        if end_idx <= start_idx {
            end_idx = start_idx + 1;
        }
        end_idx = end_idx.min(sample_count);

        let slice_bytes = &raw_bytes[start_idx * 2..end_idx * 2];
        let len = slice_bytes.len() / 2;
        let mut sum_sq: f64 = 0.0;
        for chunk in slice_bytes.chunks_exact(2) {
            let norm = (i16::from_le_bytes([chunk[0], chunk[1]]) as f64) / 32768.0;
            sum_sq += norm * norm;
        }
        let rms = (sum_sq / len as f64).sqrt();
        if rms > max_rms {
            max_rms = rms;
        }
        peaks.push(rms as f32);
    }

    if max_rms > 0.0 {
        for p in &mut peaks {
            *p = (*p / max_rms as f32).min(1.0);
        }
    }

    peaks
}

pub fn generate_waveform_peaks_cancellable(
    video_path: &Path,
    samples_count: usize,
    track_index: Option<usize>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<f32>> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    if samples_count == 0 {
        return Ok(Vec::new());
    }

    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut cmd = Command::new(ffmpeg_path);

    let map_arg = format!("0:a:{}", track_index.unwrap_or(0));

    // Downsample to 1000Hz mono signed 16-bit little-endian PCM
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
        "-ac",
        "1",
        "-ar",
        "1000",
        "-f",
        "s16le",
        "-",
    ]);

    let output = run_command_cancellable(&mut cmd, "ffmpeg generate waveform", cancel_flag)?;
    Ok(compute_waveform_peaks_from_pcm_s16le(&output.stdout, samples_count))
}

pub fn generate_waveform_peaks(
    video_path: &Path,
    samples_count: usize,
    track_index: Option<usize>,
) -> Result<Vec<f32>> {
    generate_waveform_peaks_cancellable(video_path, samples_count, track_index, None)
}
