use snipflow::{
    analyze_audio_track_single_pass, detect_peak_highlights_cancellable, extract_frame_snapshot,
    extract_merged_audio_segments_with_options, find_binary,
    generate_proxy_preview_in_dir_cancellable, get_keyframes, lossless_cut_with_options,
    merge_media, probe_media_summary, resolve_effective_cut_mode, seamless_merge_with_options,
    CutMode, CutOptions, ProxyStrategy, SnipFlowError,
};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

static E2E_SEQ: AtomicU64 = AtomicU64::new(0);

struct E2eTempDir(PathBuf);

impl E2eTempDir {
    fn new(label: &str) -> Self {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = E2E_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "snipflow_e2e_{label}_{}_{ts}_{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create e2e temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for E2eTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn require_ffmpeg_and_ffprobe() -> Option<(PathBuf, PathBuf)> {
    let required = std::env::var("SNIPFLOW_REQUIRE_FFMPEG_TESTS")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    match (find_binary("ffmpeg"), find_binary("ffprobe")) {
        (Ok(ffmpeg), Ok(ffprobe)) => Some((ffmpeg, ffprobe)),
        _ if required => panic!(
            "SNIPFLOW_REQUIRE_FFMPEG_TESTS=1 is set, but ffmpeg/ffprobe are missing from PATH"
        ),
        _ => {
            eprintln!("Skipping FFmpeg E2E test: ffmpeg/ffprobe not found");
            None
        }
    }
}

fn run_ffmpeg(ffmpeg: &Path, args: &[&str]) {
    let out = Command::new(ffmpeg)
        .args(args)
        .output()
        .expect("spawn ffmpeg");
    assert!(
        out.status.success(),
        "ffmpeg failed {:?}:\n{}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn run_ffprobe_duration(ffprobe: &Path, path: &Path) -> f64 {
    let out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(path)
        .output()
        .expect("spawn ffprobe duration");
    assert!(
        out.status.success(),
        "ffprobe duration failed:\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<f64>()
        .expect("parse duration float")
}

fn verify_full_decode_ok(ffmpeg: &Path, path: &Path) {
    let out = Command::new(ffmpeg)
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-f", "null", "-"])
        .output()
        .expect("spawn decode check");
    assert!(
        out.status.success(),
        "full decode check failed for {}:\n{}",
        path.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.trim().is_empty(),
        "decode check produced errors for {}:\n{}",
        path.display(),
        stderr
    );
}

fn verify_video_timestamps_continuous(
    ffprobe: &Path,
    path: &Path,
    expected_fps: f64,
    expected_frames_range: std::ops::RangeInclusive<usize>,
) {
    let dts_out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "packet=dts",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .expect("spawn ffprobe packet dts");
    assert!(
        dts_out.status.success(),
        "ffprobe packet dts failed for {}:\n{}",
        path.display(),
        String::from_utf8_lossy(&dts_out.stderr)
    );
    let dts_vals: Vec<i64> = String::from_utf8_lossy(&dts_out.stdout)
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim().trim_end_matches(',');
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("n/a") {
                None
            } else {
                Some(
                    trimmed
                        .parse::<i64>()
                        .unwrap_or_else(|e| panic!("invalid dts '{trimmed}': {e}")),
                )
            }
        })
        .collect();
    assert!(
        !dts_vals.is_empty(),
        "expected non-empty video packet DTS list for {}",
        path.display()
    );
    for w in dts_vals.windows(2) {
        assert!(
            w[1] > w[0],
            "non-monotonic video packet DTS in {}: {} -> {}",
            path.display(),
            w[0],
            w[1]
        );
    }

    let pts_out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "frame=pts_time",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .expect("spawn ffprobe frame pts_time");
    assert!(
        pts_out.status.success(),
        "ffprobe frame pts_time failed for {}:\n{}",
        path.display(),
        String::from_utf8_lossy(&pts_out.stderr)
    );
    let pts_vals: Vec<f64> = String::from_utf8_lossy(&pts_out.stdout)
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim().trim_end_matches(',');
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("n/a") {
                None
            } else {
                Some(
                    trimmed
                        .parse::<f64>()
                        .unwrap_or_else(|e| panic!("invalid pts_time '{trimmed}': {e}")),
                )
            }
        })
        .collect();
    assert!(
        expected_frames_range.contains(&pts_vals.len()),
        "unexpected decoded frame count in {}: got {}, expected {:?}",
        path.display(),
        pts_vals.len(),
        expected_frames_range
    );

    let frame_period = 1.0 / expected_fps;
    let min_gap = frame_period * 0.75;
    let max_gap = frame_period * 1.25;
    for (idx, w) in pts_vals.windows(2).enumerate() {
        let gap = w[1] - w[0];
        assert!(
            gap > 0.0 && gap >= min_gap && gap <= max_gap,
            "irregular frame interval in {} at frame {idx}->{}: {:.4}s (expected [{:.4}s, {:.4}s])",
            path.display(),
            idx + 1,
            gap,
            min_gap,
            max_gap
        );
    }
}

fn count_audio_streams(ffprobe: &Path, path: &Path) -> usize {
    let out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "a",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .expect("spawn ffprobe audio stream count");
    assert!(
        out.status.success(),
        "ffprobe audio stream count failed for {}:\n{}",
        path.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count()
}

fn measure_integrated_lufs(ffmpeg: &Path, path: &Path) -> f64 {
    let out = Command::new(ffmpeg)
        .args(["-hide_banner", "-nostats", "-i"])
        .arg(path)
        .args(["-af", "ebur128", "-f", "null", "-"])
        .output()
        .expect("spawn ebur128");
    assert!(out.status.success(), "ebur128 probe failed");
    let stderr = String::from_utf8_lossy(&out.stderr);
    let mut last_i: Option<f64> = None;
    for line in stderr.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("I:") {
            if let Some(val_str) = rest.split("LUFS").next() {
                if let Ok(v) = val_str.trim().parse::<f64>() {
                    last_i = Some(v);
                }
            }
        }
    }
    last_i.expect("integrated LUFS summary line must exist")
}

#[test]
fn test_e2e_single_pass_audio_analysis_and_cancel() {
    let Some((ffmpeg, _)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("single_pass");
    let src = tmp.path().join("with_silence.mp4");
    let src_str = src.to_string_lossy().to_string();

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=4:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1.5,apad=whole_dur=2.5[a1];sine=frequency=520:duration=1.5[a2];[a1][a2]concat=n=2:v=0:a=1",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-ac",
            "2",
            &src_str,
        ],
    );

    let analysis =
        analyze_audio_track_single_pass(&src, -30.0, 0.5, 200, Some(0), Some(4.0), None)
            .expect("single-pass analysis should succeed");
    assert!(
        !analysis.silence_intervals.is_empty(),
        "expected detected silence gap"
    );
    let (sil_s, sil_e) = analysis.silence_intervals[0];
    assert!(sil_s > 1.3 && sil_s < 1.7, "unexpected silence start: {sil_s}");
    assert!(sil_e > 2.3 && sil_e < 2.7, "unexpected silence end: {sil_e}");
    assert_eq!(analysis.waveform_peaks.len(), 200);
    assert!(analysis.waveform_peaks.iter().any(|&p| p > 0.5));
    let prof = analysis
        .volume_profile
        .expect("single-pass analysis should return volume_profile");
    assert!(prof.mean_volume_db.is_finite());
    assert!(prof.max_volume_db.is_finite());

    let cancel = Arc::new(AtomicBool::new(true));
    let cancelled =
        analyze_audio_track_single_pass(&src, -30.0, 0.5, 200, Some(0), Some(4.0), Some(&cancel));
    assert!(matches!(cancelled, Err(SnipFlowError::Cancelled)));
}

#[test]
fn test_e2e_smart_cut_partial_gop_and_near_keyframe() {
    let Some((ffmpeg, ffprobe)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("smart_cut");
    let src = tmp.path().join("h264_bt709.mp4");
    let src_str = src.to_string_lossy().to_string();

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=6:size=320x240:rate=30000/1001",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=6",
            "-c:v",
            "libx264",
            "-profile:v",
            "high",
            "-level:v",
            "4.0",
            "-pix_fmt",
            "yuv420p",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-color_range",
            "tv",
            "-g",
            "60",
            "-keyint_min",
            "60",
            "-sc_threshold",
            "0",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-b:a",
            "192k",
            &src_str,
        ],
    );

    let (validation, _) = probe_media_summary(&src).expect("probe should succeed");
    assert_eq!(validation.video_codec.as_deref(), Some("h264"));
    assert_eq!(validation.video_pix_fmt.as_deref(), Some("yuv420p"));
    assert_eq!(validation.video_level, Some(40));
    assert_eq!(validation.color_space.as_deref(), Some("bt709"));
    assert_eq!(validation.audio_sample_rate, Some(48000));
    assert_eq!(validation.audio_channels, Some(2));
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&validation), Path::new("out.mp4")),
        (CutMode::SmartCopy, None)
    );

    // Partial leading GOP cut (mid-GOP start)
    let partial_out = tmp.path().join("partial_smart.mp4");
    lossless_cut_with_options(&src, 1.0, 3.5, &partial_out, CutMode::SmartCopy, false, None)
        .expect("smart cut partial GOP should succeed");
    let partial_dur = run_ffprobe_duration(&ffprobe, &partial_out);
    assert!(
        partial_dur > 2.2 && partial_dur < 3.0,
        "unexpected partial smart cut duration: {partial_dur}"
    );
    verify_full_decode_ok(&ffmpeg, &partial_out);

    // 10ms before keyframe must snap forward to kf (no backward snap to 0.0s)
    let kfs = get_keyframes(&src).expect("keyframes should parse");
    let kf_two = kfs
        .iter()
        .copied()
        .find(|&t| (t - 2.0).abs() < 0.05)
        .expect("expected keyframe near 2.0s");
    let near_out = tmp.path().join("near_kf.mp4");
    lossless_cut_with_options(
        &src,
        kf_two - 0.010,
        4.5,
        &near_out,
        CutMode::SmartCopy,
        false,
        None,
    )
    .expect("smart cut near keyframe should succeed");
    let near_dur = run_ffprobe_duration(&ffprobe, &near_out);
    assert!(
        near_dur > 2.3 && near_dur < 2.9,
        "near-keyframe cut snapped backwards: duration={near_dur}"
    );
    verify_full_decode_ok(&ffmpeg, &near_out);
}

#[test]
fn test_e2e_exact_merge_unified_loudnorm_and_no_audio() {
    let Some((ffmpeg, ffprobe)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("exact_norm");
    let src = tmp.path().join("av.mp4");
    let src_str = src.to_string_lossy().to_string();

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=5:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=5",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-ac",
            "2",
            &src_str,
        ],
    );

    let merged_plain = tmp.path().join("merged_plain.mp4");
    seamless_merge_with_options(
        &src,
        &[(0.5, 1.8), (3.0, 4.6)],
        &merged_plain,
        CutMode::ExactFrame,
        false,
        None,
        |_, _| {},
    )
    .expect("exact merge without normalize should succeed");
    let plain_dur = run_ffprobe_duration(&ffprobe, &merged_plain);
    assert!(
        plain_dur > 2.6 && plain_dur < 3.2,
        "unexpected plain merged duration: {plain_dur}"
    );
    verify_full_decode_ok(&ffmpeg, &merged_plain);
    verify_video_timestamps_continuous(&ffprobe, &merged_plain, 30.0, 85..=89);

    let merged_out = tmp.path().join("merged_norm.mp4");
    seamless_merge_with_options(
        &src,
        &[(0.5, 1.8), (3.0, 4.6)],
        &merged_out,
        CutMode::ExactFrame,
        true,
        None,
        |_, _| {},
    )
    .expect("exact merge with normalize should succeed");
    let dur = run_ffprobe_duration(&ffprobe, &merged_out);
    assert!(dur > 2.6 && dur < 3.2, "unexpected merged duration: {dur}");
    let lufs = measure_integrated_lufs(&ffmpeg, &merged_out);
    assert!(
        (-18.5..=-13.5).contains(&lufs),
        "unexpected integrated loudness after normalize: {lufs} LUFS"
    );
    verify_full_decode_ok(&ffmpeg, &merged_out);
    verify_video_timestamps_continuous(&ffprobe, &merged_out, 30.0, 85..=89);

    let no_audio = tmp.path().join("video_only.mp4");
    let no_audio_str = no_audio.to_string_lossy().to_string();
    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=4:size=320x240:rate=30",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-an",
            &no_audio_str,
        ],
    );
    let no_audio_out = tmp.path().join("video_only_norm.mp4");
    seamless_merge_with_options(
        &no_audio,
        &[(0.5, 1.5), (2.0, 3.0)],
        &no_audio_out,
        CutMode::ExactFrame,
        true,
        None,
        |_, _| {},
    )
    .expect("video-only merge with normalize=true must succeed without audio errors");
    verify_full_decode_ok(&ffmpeg, &no_audio_out);
    verify_video_timestamps_continuous(&ffprobe, &no_audio_out, 30.0, 58..=62);

    // Mono AAC + high input bitrate must cap at 128k to avoid FFmpeg 9.1 mono deadlock
    let mono_src = tmp.path().join("mono_av.mp4");
    let mono_src_str = mono_src.to_string_lossy().to_string();
    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=5:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=5",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-b:a",
            "128k",
            &mono_src_str,
        ],
    );
    let mono_out = tmp.path().join("mono_merged_norm.mp4");
    seamless_merge_with_options(
        &mono_src,
        &[(0.5, 1.8), (3.0, 4.6)],
        &mono_out,
        CutMode::ExactFrame,
        true,
        None,
        |_, _| {},
    )
    .expect("mono exact merge with normalize should succeed");
    verify_full_decode_ok(&ffmpeg, &mono_out);
    verify_video_timestamps_continuous(&ffprobe, &mono_out, 30.0, 85..=89);

    // Multi-track video exact merge should preserve both audio streams cleanly
    let dual_src = tmp.path().join("dual_av.mkv");
    let dual_src_str = dual_src.to_string_lossy().to_string();
    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=5:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=880:duration=5",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:a",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-b:a",
            "128k",
            &dual_src_str,
        ],
    );
    let dual_out = tmp.path().join("dual_merged.mp4");
    seamless_merge_with_options(
        &dual_src,
        &[(0.5, 1.8), (3.0, 4.6)],
        &dual_out,
        CutMode::ExactFrame,
        false,
        None,
        |_, _| {},
    )
    .expect("dual-track exact merge should succeed");
    assert_eq!(
        count_audio_streams(&ffprobe, &dual_out),
        2,
        "exact merge should preserve both audio streams"
    );
    verify_full_decode_ok(&ffmpeg, &dual_out);
    verify_video_timestamps_continuous(&ffprobe, &dual_out, 30.0, 85..=89);
}

#[test]
fn test_e2e_smart_cut_fallbacks_10bit_and_non_aac() {
    let Some((ffmpeg, _)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("fallbacks");

    // 10-bit H.264 should probe yuv420p10le and downgrade Smart Cut
    let ten_bit = tmp.path().join("ten_bit.mp4");
    let ten_bit_str = ten_bit.to_string_lossy().to_string();
    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=3:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=3",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p10le",
            "-c:a",
            "aac",
            &ten_bit_str,
        ],
    );
    let (v10, _) = probe_media_summary(&ten_bit).expect("probe 10-bit");
    assert_eq!(v10.video_pix_fmt.as_deref(), Some("yuv420p10le"));
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&v10), Path::new("out.mp4")),
        (CutMode::StreamCopy, Some("unsupported_pix_fmt"))
    );

    // H.264 + MP3 audio should downgrade Smart Cut to non_aac_audio
    let mp3_mkv = tmp.path().join("h264_mp3.mkv");
    let mp3_mkv_str = mp3_mkv.to_string_lossy().to_string();
    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=3:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=3",
            "-c:v",
            "libx264",
            "-c:a",
            "libmp3lame",
            &mp3_mkv_str,
        ],
    );
    let (v_mp3, _) = probe_media_summary(&mp3_mkv).expect("probe mp3 mkv");
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&v_mp3), Path::new("out.mkv")),
        (CutMode::StreamCopy, Some("non_aac_audio"))
    );
}

#[test]
fn test_e2e_dash_filename_snapshot_and_audio_merge() {
    let Some((ffmpeg, _)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("dash_snap_aud");
    let dash_file = tmp.path().join("-dash.mp4");
    let dash_str = dash_file.to_string_lossy().to_string();

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=4:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=4",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            &dash_str,
        ],
    );

    let (v, _) = probe_media_summary(&dash_file).expect("dash probe");
    assert!(v.is_valid && v.has_video && v.has_audio);

    let snap = tmp.path().join("frame.jpg");
    extract_frame_snapshot(&dash_file, 1.0, &snap).expect("snapshot from dash file");
    assert!(std::fs::metadata(&snap).expect("snap meta").len() > 0);

    let audio_out = tmp.path().join("merged_audio.m4a");
    extract_merged_audio_segments_with_options(
        &dash_file,
        &[(0.2, 1.2), (2.0, 3.2)],
        &audio_out,
        Some(0),
        true,
        None,
    )
    .expect("audio merge from dash file");
    assert!(std::fs::metadata(&audio_out).expect("audio meta").len() > 0);
}

#[test]
fn test_e2e_highlight_cancel_and_detect() {
    let Some((ffmpeg, _)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("highlights");
    let src = tmp.path().join("hl.mp4");
    let src_str = src.to_string_lossy().to_string();

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=3:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=660:duration=3",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-c:a",
            "aac",
            &src_str,
        ],
    );

    let cancelled = AtomicBool::new(true);
    let cancel_res = detect_peak_highlights_cancellable(&src, -14.0, Some(&cancelled));
    assert!(matches!(cancel_res, Err(SnipFlowError::Cancelled)));

    let peaks = detect_peak_highlights_cancellable(&src, -25.0, None)
        .expect("highlight scan should succeed");
    assert!(peaks.iter().all(|p| p.is_finite() && *p >= 0.0));
}

#[test]
fn test_e2e_multitrack_audio_merge_selects_track() {
    let Some((ffmpeg, _)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("multitrack_merge");
    let src = tmp.path().join("dual_track.mkv");
    let out_m4a = tmp.path().join("merged_track1.m4a");
    let src_str = src.to_string_lossy().to_string();

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=4:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=880:duration=4",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:a",
            "-c:v",
            "libx264",
            "-g",
            "30",
            "-c:a",
            "aac",
            &src_str,
        ],
    );

    merge_media(
        &src,
        &[(0.2, 1.2), (2.0, 3.0)],
        &out_m4a,
        CutOptions {
            mode: CutMode::ExactFrame,
            normalize_audio: false,
            audio_track_index: Some(1),
        },
        None,
        |_, _| {},
    )
    .expect("multitrack audio merge should select track 1");

    assert!(std::fs::metadata(&out_m4a).expect("out meta").len() > 0);
    let sample_rate = 8000.0_f64;
    let output = Command::new(&ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            &out_m4a.to_string_lossy(),
            "-ac",
            "1",
            "-ar",
            "8000",
            "-f",
            "s16le",
            "pipe:1",
        ])
        .output()
        .expect("decode merged m4a to pcm");
    assert!(output.status.success(), "pcm decode failed");

    let samples: Vec<i16> = output
        .stdout
        .chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]))
        .collect();
    assert!(samples.len() > 8000, "expected >= 1s decoded audio");

    // Estimate dominant tone via zero-crossing rate: 440Hz -> ~440Hz, 880Hz -> ~880Hz.
    let zero_crossings = samples
        .windows(2)
        .filter(|w| (w[0] < 0 && w[1] >= 0) || (w[0] >= 0 && w[1] < 0))
        .count();
    let est_freq_hz = (zero_crossings as f64) * sample_rate / (2.0 * samples.len() as f64);
    assert!(
        est_freq_hz > 700.0 && est_freq_hz < 1050.0,
        "expected ~880Hz from audio track 1, got {est_freq_hz:.1}Hz"
    );
}

#[test]
fn test_e2e_proxy_preview_remux_and_transcode_cache() {
    let Some((ffmpeg, _)) = require_ffmpeg_and_ffprobe() else {
        return;
    };
    let tmp = E2eTempDir::new("proxy_preview");
    let cache_dir = tmp.path().join("cache");
    let h264_mkv = tmp.path().join("sample_h264.mkv");
    let mpeg4_avi = tmp.path().join("sample_mpeg4.avi");

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=2:size=320x240:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-g",
            "30",
            "-c:a",
            "aac",
            &h264_mkv.to_string_lossy(),
        ],
    );

    let r1 = generate_proxy_preview_in_dir_cancellable(&h264_mkv, &cache_dir, Some(0), None)
        .expect("remux fast proxy should succeed");
    assert_eq!(r1.strategy, ProxyStrategy::RemuxFast);
    assert!(!r1.cache_hit);
    assert!(r1.file_size_bytes > 0);
    verify_full_decode_ok(&ffmpeg, Path::new(&r1.proxy_path));

    let r2 = generate_proxy_preview_in_dir_cancellable(&h264_mkv, &cache_dir, Some(0), None)
        .expect("second call should hit cache");
    assert!(r2.cache_hit);
    assert_eq!(r1.proxy_path, r2.proxy_path);

    run_ffmpeg(
        &ffmpeg,
        &[
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=2:size=640x360:rate=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=520:duration=2",
            "-c:v",
            "mpeg4",
            "-c:a",
            "libmp3lame",
            &mpeg4_avi.to_string_lossy(),
        ],
    );

    let cancelled = AtomicBool::new(true);
    let cancel_res =
        generate_proxy_preview_in_dir_cancellable(&mpeg4_avi, &cache_dir, Some(0), Some(&cancelled));
    assert!(matches!(cancel_res, Err(SnipFlowError::Cancelled)));

    let r3 = generate_proxy_preview_in_dir_cancellable(&mpeg4_avi, &cache_dir, Some(0), None)
        .expect("light proxy transcode should succeed");
    assert_eq!(r3.strategy, ProxyStrategy::TranscodeLightProxy);
    assert!(r3.file_size_bytes > 0);
    verify_full_decode_ok(&ffmpeg, Path::new(&r3.proxy_path));

    for entry in std::fs::read_dir(&cache_dir).expect("read cache dir").flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        assert!(!name.contains(".tmp."), "leftover temp file found: {name}");
    }
}
