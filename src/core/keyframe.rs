use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use serde::{Deserialize, Serialize};
use crate::core::ffmpeg::{
    find_binary, prepare_ffmpeg_input_path, run_command_cancellable, FFMPEG_PROTOCOL_WHITELIST,
};
use crate::error::{Result, SnipFlowError};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KeyframeAlignment {
    pub target_sec: f64,
    pub nearest_pts: f64,
    pub diff_ms: f64,
    pub is_aligned: bool,
}

pub fn find_nearest_keyframe(keyframes: &[f64], target_sec: f64) -> Option<f64> {
    if keyframes.is_empty() {
        return None;
    }

    match keyframes.binary_search_by(|k| k.partial_cmp(&target_sec).unwrap_or(std::cmp::Ordering::Equal)) {
        Ok(idx) => Some(keyframes[idx]),
        Err(idx) => {
            if idx == 0 {
                Some(keyframes[0])
            } else if idx >= keyframes.len() {
                Some(keyframes[keyframes.len() - 1])
            } else {
                let prev = keyframes[idx - 1];
                let next = keyframes[idx];
                if (target_sec - prev).abs() <= (next - target_sec).abs() {
                    Some(prev)
                } else {
                    Some(next)
                }
            }
        }
    }
}

pub fn check_keyframe_alignment(keyframes: &[f64], target_sec: f64) -> Option<KeyframeAlignment> {
    let nearest = find_nearest_keyframe(keyframes, target_sec)?;
    let diff_ms = (target_sec - nearest) * 1000.0;
    let is_aligned = diff_ms.abs() < 18.0;

    Some(KeyframeAlignment {
        target_sec,
        nearest_pts: nearest,
        diff_ms: (diff_ms * 10.0).round() / 10.0,
        is_aligned,
    })
}

fn parse_compact_kv_fields(line: &str) -> Vec<(&str, &str)> {
    line.trim()
        .split('|')
        .filter_map(|part| part.split_once('='))
        .map(|(k, v)| (k.trim(), v.trim()))
        .collect()
}

fn finalize_keyframe_timestamps(mut timestamps: Vec<f64>) -> Vec<f64> {
    timestamps.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    timestamps.dedup_by(|a, b| (*a - *b).abs() < 1e-4);
    timestamps
}

pub fn parse_keyframe_packets_compact(stdout: &str) -> Vec<f64> {
    let mut timestamps = Vec::new();
    for line in stdout.lines() {
        let fields = parse_compact_kv_fields(line);
        if fields.is_empty() {
            continue;
        }

        let is_key = fields
            .iter()
            .any(|(k, v)| *k == "flags" && v.contains('K'));
        if !is_key {
            continue;
        }

        let pts = fields
            .iter()
            .find(|(k, _)| *k == "pts_time")
            .and_then(|(_, v)| v.parse::<f64>().ok())
            .filter(|t| t.is_finite() && *t >= 0.0);

        let ts = pts.or_else(|| {
            fields
                .iter()
                .find(|(k, _)| *k == "dts_time")
                .and_then(|(_, v)| v.parse::<f64>().ok())
                .filter(|t| t.is_finite() && *t >= 0.0)
        });

        if let Some(val) = ts {
            timestamps.push(val);
        }
    }

    finalize_keyframe_timestamps(timestamps)
}

pub fn parse_keyframe_frames_compact(stdout: &str) -> Vec<f64> {
    let mut timestamps = Vec::new();
    for line in stdout.lines() {
        let fields = parse_compact_kv_fields(line);
        if fields.is_empty() {
            continue;
        }

        let is_key = fields
            .iter()
            .any(|(k, v)| *k == "key_frame" && *v == "1");
        if !is_key {
            continue;
        }

        let best_effort = fields
            .iter()
            .find(|(k, _)| *k == "best_effort_timestamp_time")
            .and_then(|(_, v)| v.parse::<f64>().ok())
            .filter(|t| t.is_finite() && *t >= 0.0);

        let ts = best_effort.or_else(|| {
            fields
                .iter()
                .find(|(k, _)| *k == "pts_time")
                .and_then(|(_, v)| v.parse::<f64>().ok())
                .filter(|t| t.is_finite() && *t >= 0.0)
        });

        if let Some(val) = ts {
            timestamps.push(val);
        }
    }

    finalize_keyframe_timestamps(timestamps)
}

// Probe packet keyframes first without decoding; fall back to frame-level scan for raw streams.
pub fn get_keyframes_cancellable(
    video_path: &Path,
    cancel_flag: Option<&AtomicBool>,
) -> Result<Vec<f64>> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    let safe_path = prepare_ffmpeg_input_path(video_path)?;
    let ffprobe_path = find_binary("ffprobe")?;
    let mut cmd = Command::new(&ffprobe_path);

    cmd.args([
        "-v", "error",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-select_streams", "v:0",
        "-show_entries", "packet=pts_time,dts_time,flags",
        "-of", "compact=p=0",
    ]);
    cmd.arg(&safe_path);

    let output = run_command_cancellable(&mut cmd, "ffprobe extract packet keyframes", cancel_flag)?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let packet_keyframes = parse_keyframe_packets_compact(&stdout);
    if !packet_keyframes.is_empty() {
        return Ok(packet_keyframes);
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    let mut fallback_cmd = Command::new(ffprobe_path);
    fallback_cmd.args([
        "-v", "error",
        "-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST,
        "-select_streams", "v:0",
        "-skip_frame", "nokey",
        "-show_entries", "frame=pts_time,best_effort_timestamp_time,key_frame",
        "-of", "compact=p=0",
    ]);
    fallback_cmd.arg(&safe_path);

    let fallback_out =
        run_command_cancellable(&mut fallback_cmd, "ffprobe extract frame keyframes", cancel_flag)?;
    let fallback_stdout = String::from_utf8_lossy(&fallback_out.stdout);
    Ok(parse_keyframe_frames_compact(&fallback_stdout))
}

pub fn get_keyframes(video_path: &Path) -> Result<Vec<f64>> {
    get_keyframes_cancellable(video_path, None)
}
