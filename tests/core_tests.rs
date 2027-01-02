use snipflow::{
    batch_export_segments_with_progress, build_audio_concat_filter_script,
    build_audio_concat_filter_script_with_options, build_exact_merge_filter_script,
    build_highlight_segments, build_subtitle_concat_plan,
    check_keyframe_alignment, clear_logs, compute_adaptive_waveform_bins,
    compute_parallel_worker_plan, compute_waveform_peaks_from_pcm_s16le,
    export_cmx3600_edl_with_mode, export_fcpxml_full, export_segments_csv,
    extract_merged_audio_segments, extract_stream_rotation, find_aligned_start_keyframe,
    find_nearest_keyframe, find_next_gop_boundary, format_ass_document, format_srt_cues,
    format_utc_timestamp, format_x264_level,
    generate_cmx3600_edl_string, generate_cmx3600_edl_string_with_mode,
    generate_cmx3600_edl_with_options, generate_fcpxml_string, generate_fcpxml_string_full,
    generate_fcpxml_string_with_meta, generate_fcpxml_with_options, generate_segments_csv_string,
    generate_youtube_chapters_string, get_logs_snapshot, init_logging, invert_silence,
    invert_silence_with_padding, invert_silence_with_padding_and_filter, is_attached_pic_stream,
    is_smart_cut_pix_fmt_supported, is_supported_media_ext, is_supported_media_file,
    is_supported_snapshot_ext, lossless_cut_with_mode, merge_and_dedup_peaks,
    normalize_mov_language_tag, normalize_mov_text_cues, parse_ass_document,
    parse_duration_tag_str, parse_ebur128_peaks, parse_ffmpeg_progress_out_time_sec,
    parse_frame_rate, parse_keyframe_frames_compact,
    parse_keyframe_packets_compact, parse_non_square_sar, parse_segments_csv_str,
    parse_showinfo_scene_peaks, parse_silencedetect_logs, parse_srt_cues, parse_time_base_den,
    parse_time_spec, parse_volumedetect_output, prepare_ffmpeg_input_path,
    prepare_ffmpeg_output_path, record_log, remap_ass_document, remap_srt_cues,
    resolve_effective_cut_mode, resolve_log_file_path, resolve_subtitle_codec_for_output,
    run_command_cancellable, sanitize_extension,
    seamless_merge_with_progress, seconds_to_smpte, seconds_to_smpte_drop_frame,
    summarize_command_stderr, unique_output_path, AudioStreamInfo, CutMode, EdlOptions,
    FcpxmlOptions, MediaContainerValidation, SnipFlowError, StagedOutputFile,
};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

#[test]
fn test_invert_silence_with_padding_and_filter() {
    // Silence at [2.0, 4.0], then silence at [4.1, 8.0]
    // Between 4.0 and 4.1 is only 0.1s, should be filtered out by min_duration=0.2
    let silence = vec![(2.0, 4.0), (4.1, 8.0)];
    let active = invert_silence_with_padding_and_filter(&silence, 10.0, 0.0, 0.2);
    assert_eq!(active.len(), 2);
    assert_eq!(active[0], (0.0, 2.0));
    assert_eq!(active[1], (8.0, 10.0));
}

#[test]
fn test_invert_silence_with_padding() {
    let silence = vec![(2.0, 4.0), (6.0, 6.1)];
    let active = invert_silence_with_padding(&silence, 10.0, 0.1);
    assert_eq!(active.len(), 2);
    assert!((active[0].0 - 0.0).abs() < 1e-4 && (active[0].1 - 2.1).abs() < 1e-4);
    assert!((active[1].0 - 3.9).abs() < 1e-4 && (active[1].1 - 10.0).abs() < 1e-4);
}

#[test]
fn test_invert_silence_all_silence() {
    let silence = vec![(0.0, 10.0)];
    let active = invert_silence(&silence, 10.0);
    assert!(active.is_empty(), "Entirely silent stream should have 0 active speech segments");
}

#[test]
fn test_invert_silence_no_silence() {
    let silence = vec![];
    let active = invert_silence(&silence, 12.5);
    assert_eq!(active, vec![(0.0, 12.5)], "Clean audio without silence should retain full span");
}

#[test]
fn test_invert_silence_interleaved() {
    let silence = vec![(0.0, 2.0), (5.0, 7.0), (9.0, 10.0)];
    let active = invert_silence(&silence, 10.0);
    assert_eq!(
        active,
        vec![(2.0, 5.0), (7.0, 9.0)],
        "Interleaved silences should produce clean non-silent intervals"
    );
}

#[test]
fn test_invert_silence_overlapping_intervals() {
    let silence = vec![(2.0, 4.5), (4.0, 6.0)];
    let active = invert_silence(&silence, 10.0);
    assert_eq!(
        active,
        vec![(0.0, 2.0), (6.0, 10.0)],
        "Overlapping silence segments should be handled monotonically"
    );
}

#[test]
fn test_parse_volumedetect_output() {
    let sample_stderr = r#"
[Parsed_volumedetect_0 @ 0000021c3d0b2f00] n_samples: 2880000
[Parsed_volumedetect_0 @ 0000021c3d0b2f00] mean_volume: -28.4 dB
[Parsed_volumedetect_0 @ 0000021c3d0b2f00] max_volume: -0.2 dB
[Parsed_volumedetect_0 @ 0000021c3d0b2f00] histogram_0db: 15
"#;

    let profile = parse_volumedetect_output(sample_stderr).expect("Volumedetect parse failed");
    assert_eq!(profile.mean_volume_db, -28.4);
    assert_eq!(profile.max_volume_db, -0.2);
    assert_eq!(profile.recommended_silence_db, -34.9);
}

#[test]
fn test_parse_silencedetect_logs_with_trailing_open_silence() {
    let sample_stderr = r#"
[silencedetect @ 000001] silence_start: 1.500
[silencedetect @ 000001] silence_end: 3.250 | silence_duration: 1.750
[silencedetect @ 000001] silence_start: 8.400
"#;

    let intervals = parse_silencedetect_logs(sample_stderr, Some(10.0)).expect("Parse failed");
    assert_eq!(intervals, vec![(1.5, 3.25), (8.4, 10.0)]);
}

#[test]
fn test_find_nearest_keyframe() {
    let keyframes = vec![0.0, 2.5, 5.0, 7.5, 10.0];

    assert_eq!(find_nearest_keyframe(&[], 3.0), None);
    assert_eq!(find_nearest_keyframe(&keyframes, 0.1), Some(0.0));
    assert_eq!(find_nearest_keyframe(&keyframes, 2.4), Some(2.5));
    assert_eq!(find_nearest_keyframe(&keyframes, 3.8), Some(5.0));
    assert_eq!(find_nearest_keyframe(&keyframes, 11.2), Some(10.0));
}

#[test]
fn test_find_next_gop_boundary() {
    let keyframes = vec![0.0, 2.0, 4.0, 6.0, 8.0, 10.0];

    assert_eq!(find_next_gop_boundary(&keyframes, 2.5, 9.5), Some(4.0));
    assert_eq!(find_next_gop_boundary(&keyframes, 2.2, 3.8), None);
}

#[test]
fn test_check_keyframe_alignment() {
    let keyframes = vec![0.0, 2.0, 4.0, 6.0];

    let aligned = check_keyframe_alignment(&keyframes, 2.008).expect("Should find keyframe");
    assert!(aligned.is_aligned);
    assert_eq!(aligned.nearest_pts, 2.0);
    assert_eq!(aligned.diff_ms, 8.0);

    let unaligned = check_keyframe_alignment(&keyframes, 3.100).expect("Should find keyframe");
    assert!(!unaligned.is_aligned);
    assert_eq!(unaligned.nearest_pts, 4.0);
    assert_eq!(unaligned.diff_ms, -900.0);
}

#[test]
fn test_multimodal_highlights_parsing_and_dedup() {
    let ebu_stderr = r#"
[Parsed_ebur128_0 @ 001] t: 1.200  TARGET:-23 LUFS    M: -18.5 S: -20.1
[Parsed_ebur128_0 @ 001] t: 4.500  TARGET:-23 LUFS    M: -11.2 S: -14.0
[Parsed_ebur128_0 @ 001] t: 5.100  TARGET:-23 LUFS    M: -10.8 S: -13.2
[Parsed_ebur128_0 @ 001] t: 12.800 TARGET:-23 LUFS    M: -9.5  S: -12.1
"#;
    let audio_peaks = parse_ebur128_peaks(ebu_stderr, -14.0).expect("EBU parse failed");
    assert_eq!(audio_peaks, vec![4.5, 12.8]);

    let scene_stderr = r#"
[Parsed_showinfo_1 @ 002] n:   12 pts:  12400 pts_time:5.200   pos: 192000
[Parsed_showinfo_1 @ 002] n:   45 pts:  48000 pts_time:20.000  pos: 892000
"#;
    let visual_peaks = parse_showinfo_scene_peaks(scene_stderr).expect("Scene parse failed");
    assert_eq!(visual_peaks, vec![5.2, 20.0]);

    let mut combined = [audio_peaks, visual_peaks].concat();
    let merged = merge_and_dedup_peaks(&mut combined, 3.0);
    assert_eq!(merged, vec![4.5, 12.8, 20.0]);
}

#[test]
fn test_cut_mode_serde() {
    let mode_copy: CutMode = serde_json::from_str("\"stream_copy\"").unwrap();
    assert_eq!(mode_copy, CutMode::StreamCopy);

    let mode_smart: CutMode = serde_json::from_str("\"smart_copy\"").unwrap();
    assert_eq!(mode_smart, CutMode::SmartCopy);

    let mode_exact: CutMode = serde_json::from_str("\"exact_frame\"").unwrap();
    assert_eq!(mode_exact, CutMode::ExactFrame);
}

#[test]
fn test_nle_edl_and_fcpxml_generation() {
    assert_eq!(seconds_to_smpte(0.0, 30), "00:00:00:00");
    assert_eq!(seconds_to_smpte(65.5, 30), "00:01:05:15");

    let segments = vec![(1.0, 3.5), (5.0, 8.0)];
    let edl = generate_cmx3600_edl_string("demo_lecture.mp4", &segments, 30);
    assert!(edl.contains("TITLE: SnipFlow_demo_lecture.mp4"));
    assert!(edl.contains("001  AX       AA/V  C"));
    assert!(edl.contains("* FROM CLIP NAME: demo_lecture.mp4"));

    let xml = generate_fcpxml_string(Path::new("demo_lecture.mp4"), &segments, 12.0);
    assert!(xml.contains("<fcpxml version=\"1.9\">"));
    assert!(xml.contains("demo_lecture.mp4"));
    assert!(xml.contains("<asset-clip name=\"demo_lecture.mp4\""));
    assert!(xml.contains("offset=\"0s\" start=\"30/30s\" duration=\"75/30s\""));
}

#[test]
fn test_same_path_overwrite_protection() {
    let existing = Path::new("Cargo.toml");
    let res = lossless_cut_with_mode(existing, 0.0, 5.0, existing, CutMode::StreamCopy);
    assert!(res.is_err(), "Exporting to the exact same path as source must be rejected");

    let case_variant = Path::new("cargo.TOML");
    let res_case = lossless_cut_with_mode(existing, 0.0, 5.0, case_variant, CutMode::StreamCopy);
    assert!(res_case.is_err(), "Exporting with different case on same file must be rejected");
}

#[test]
fn test_audio_extraction_same_path_protection() {
    let existing = Path::new("Cargo.toml");
    let res = snipflow::extract_audio_stream(existing, None, None, existing, None);
    assert!(res.is_err(), "Audio extraction to same path must be rejected");
}

#[test]
fn test_batch_export_empty_segments() {
    let non_existent = Path::new("non_existent.mp4");
    let out_dir = Path::new("test_out");
    let res = snipflow::batch_export_segments_with_mode(
        non_existent,
        &[],
        out_dir,
        "clip",
        "mp4",
        CutMode::StreamCopy,
    );
    assert!(res.is_err(), "Non-existent source media should fail");
}

#[test]
fn test_parse_duration_tag_str() {
    assert_eq!(parse_duration_tag_str("N/A"), None);
    assert_eq!(parse_duration_tag_str(""), None);
    assert_eq!(parse_duration_tag_str("125.5"), Some(125.5));
    assert_eq!(parse_duration_tag_str("00:02:05.500000000"), Some(125.5));
    assert_eq!(parse_duration_tag_str("01:00:00.00"), Some(3600.0));
}

#[test]
fn test_build_highlight_segments() {
    // Two close peaks at 10.0s and 14.0s (with pre=2.5, post=4.5 -> [7.5, 14.5] and [11.5, 18.5] merge into [7.5, 18.5])
    // Third peak at 30.0s -> [27.5, 34.5]
    let peaks = vec![10.0, 14.0, 30.0];
    let segments = build_highlight_segments(&peaks, 40.0, 2.5, 4.5);
    assert_eq!(segments, vec![(7.5, 18.5), (27.5, 34.5)]);
}

#[test]
fn test_snapshot_same_path_protection() {
    let existing = Path::new("Cargo.toml");
    let res = snipflow::extract_frame_snapshot(existing, 1.0, existing);
    assert!(res.is_err(), "Snapshot export to the exact same file path as source must be rejected");
}

#[test]
fn test_snapshot_nonexistent_file() {
    let non_existent = Path::new("non_existent_video_path.mp4");
    let out = Path::new("snapshot.jpg");
    let res = snipflow::extract_frame_snapshot(non_existent, 1.0, out);
    assert!(res.is_err(), "Snapshot of nonexistent media should fail with FileNotFound error");
}

#[test]
fn test_nle_fcpxml_escapes_xml_special_chars() {
    let path = Path::new(r#"C:\Videos\Q&A <session> "1".mp4"#);
    let xml = generate_fcpxml_string(path, &[(0.0, 2.0)], 5.0);
    assert!(xml.contains("Q&amp;A &lt;session&gt; &quot;1&quot;.mp4"));
    assert!(!xml.contains("Q&A <session>"));
}

#[test]
fn test_parse_frame_rate_and_time_base_den() {
    assert_eq!(parse_frame_rate("30/1"), Some(30.0));
    assert_eq!(parse_frame_rate("30000/1001"), Some(29.97));
    assert_eq!(parse_frame_rate("0/0"), None);
    assert_eq!(parse_frame_rate("N/A"), None);

    assert_eq!(parse_time_base_den("1/15360"), Some(15360));
    assert_eq!(parse_time_base_den("1/90000"), Some(90000));
    assert_eq!(parse_time_base_den("1/0"), None);
}

#[test]
fn test_unique_output_path() {
    let existing = Path::new("Cargo.toml");
    let unique = unique_output_path(existing);
    assert_ne!(unique, existing);
    assert_eq!(
        unique.file_name().and_then(|s| s.to_str()),
        Some("Cargo_2.toml")
    );

    let non_existent = Path::new("non_existent_unique_test_output_12345.mp4");
    assert_eq!(unique_output_path(non_existent), non_existent);
}

#[test]
fn test_nle_fcpxml_with_meta() {
    let xml = generate_fcpxml_string_with_meta(
        Path::new("clip.mp4"),
        &[(0.0, 2.0)],
        10.0,
        3840,
        2160,
        59.94,
    );
    assert!(xml.contains(r#"width="3840" height="2160""#));
    assert!(xml.contains(r#"frameDuration="1001/60000s""#));
    assert!(xml.contains(r#"name="FFVideoFormat2160p5994""#));
}

#[test]
fn test_parse_keyframe_packets_and_frames_compact() {
    let packet_sample = "\
pts_time=4.000000|dts_time=4.000000|flags=K__
pts_time=0.033333|dts_time=0.033333|flags=___
packet|pts_time=N/A|dts_time=2.000000|flags=K_D
pts_time=0.000000|dts_time=0.000000|flags=K__
pts_time=2.000050|dts_time=2.000000|flags=K__
";
    let kfs = parse_keyframe_packets_compact(packet_sample);
    assert_eq!(kfs, vec![0.0, 2.0, 4.0]);

    let frame_sample = "\
key_frame=0|pts_time=0.033333|best_effort_timestamp_time=0.033333
frame|key_frame=1|pts_time=N/A|best_effort_timestamp_time=2.500000
key_frame=1|pts_time=0.000000|best_effort_timestamp_time=N/A
pts_time=1.000000|best_effort_timestamp_time=1.000000
";
    let frame_kfs = parse_keyframe_frames_compact(frame_sample);
    assert_eq!(frame_kfs, vec![0.0, 2.5]);
}

#[test]
fn test_parse_log_entries_from_str() {
    let raw = "\
[2026-12-19 10:00:00.001Z] [INFO] [app] Line one
[2026-12-19 10:00:01.002Z] [ERROR] [panic] Panic at src/main.rs:10:5: oops
backtrace line 1
backtrace line 2
[2026-12-19 10:00:02.003Z] [WARN] [ffmpeg] [h264] slow decode
[2026-12-19 10:00:03.004Z] [INFO] [cli] Finished";

    let all = snipflow::parse_log_entries_from_str(raw, 10);
    assert_eq!(all.len(), 4);
    assert_eq!(all[1].level, "ERROR");
    assert_eq!(all[1].target, "panic");
    assert_eq!(
        all[1].message,
        "Panic at src/main.rs:10:5: oops\nbacktrace line 1\nbacktrace line 2"
    );
    assert_eq!(all[2].message, "[h264] slow decode");

    let tail = snipflow::parse_log_entries_from_str(raw, 2);
    assert_eq!(tail.len(), 2);
    assert_eq!(tail[0].id, 1);
    assert_eq!(tail[0].target, "ffmpeg");
    assert_eq!(tail[1].id, 2);
    assert_eq!(tail[1].message, "Finished");
}

#[test]
fn test_logger_timestamp_and_file_ops() {
    assert_eq!(format_utc_timestamp(UNIX_EPOCH), "1970-01-01 00:00:00.000Z");
    let leap_day = UNIX_EPOCH + Duration::from_secs(1_709_164_800) + Duration::from_millis(42);
    assert_eq!(format_utc_timestamp(leap_day), "2024-02-29 00:00:00.042Z");

    let unique_suffix = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_log_dir = std::env::temp_dir().join(format!("snipflow_log_test_{unique_suffix}"));

    std::env::set_var("SNIPFLOW_LOG_DIR", &tmp_log_dir);
    let expected_path = tmp_log_dir.join("snipflow.log");
    assert_eq!(resolve_log_file_path(), expected_path);

    init_logging();
    record_log("INFO", "test", "hello log");
    log::warn!(target: "test", "warn log line");

    let snap = get_logs_snapshot();
    assert_eq!(snap.log_file_path, expected_path.to_string_lossy());
    assert!(snap.entries.iter().any(|e| e.message == "hello log" && e.level == "INFO"));
    assert!(snap.entries.iter().any(|e| e.message == "warn log line" && e.level == "WARN"));

    let disk_content = std::fs::read_to_string(&expected_path).expect("log file should exist");
    assert!(disk_content.contains("[INFO] [test] hello log"));
    assert!(disk_content.contains("[WARN] [test] warn log line"));

    let backup_path = tmp_log_dir.join("snipflow.log.1");
    std::fs::write(&backup_path, "old rotated logs\n").expect("backup file should write");
    assert!(backup_path.exists());

    clear_logs().expect("clear_logs should succeed");
    assert!(!backup_path.exists(), "clear_logs should remove rotated backup");
    let snap_after = get_logs_snapshot();
    assert!(snap_after.entries.is_empty());
    let disk_after = std::fs::read_to_string(&expected_path).expect("log file should stay");
    assert!(disk_after.is_empty());

    std::env::remove_var("SNIPFLOW_LOG_DIR");
    let _ = std::fs::remove_dir_all(&tmp_log_dir);
}

#[test]
fn test_audio_stream_info_language_serde_compat() {
    let legacy_json = r#"{"stream_index":1,"track_index":0,"codec":"aac","channels":2,"title":null}"#;
    let legacy: AudioStreamInfo = serde_json::from_str(legacy_json).expect("legacy json should parse");
    assert_eq!(legacy.language, None);

    let full = AudioStreamInfo {
        stream_index: 2,
        track_index: 1,
        codec: "opus".to_string(),
        channels: 2,
        sample_rate: Some(48000),
        bit_rate: Some(128000),
        title: Some("Commentary".to_string()),
        language: Some("chi".to_string()),
    };
    let roundtrip: AudioStreamInfo = serde_json::from_str(
        &serde_json::to_string(&full).expect("serialize should succeed"),
    )
    .expect("deserialize should succeed");
    assert_eq!(roundtrip, full);
}

#[test]
fn test_unique_output_path_and_nle_non_overwrite() {
    let unique_suffix = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("snipflow_unique_test_{unique_suffix}"));
    std::fs::create_dir_all(&tmp_dir).expect("create temp test dir");

    let base_edl = tmp_dir.join("demo_timeline.edl");
    assert_eq!(unique_output_path(&base_edl), base_edl);

    std::fs::write(&base_edl, "TITLE: FIRST\n").expect("write base edl");
    let second_edl = unique_output_path(&base_edl);
    assert_eq!(second_edl, tmp_dir.join("demo_timeline_2.edl"));

    std::fs::write(&second_edl, "TITLE: SECOND\n").expect("write second edl");
    let third_edl = unique_output_path(&base_edl);
    assert_eq!(third_edl, tmp_dir.join("demo_timeline_3.edl"));

    let base_clip = tmp_dir.join("clip_001.mp4");
    std::fs::write(&base_clip, b"fake").expect("write base clip");
    assert_eq!(unique_output_path(&base_clip), tmp_dir.join("clip_001_2.mp4"));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_waveform_short_audio_fills_full_timeline() {
    let mut raw = Vec::with_capacity(20);
    for _ in 0..10 {
        raw.extend_from_slice(&16384i16.to_le_bytes());
    }
    let peaks = compute_waveform_peaks_from_pcm_s16le(&raw, 50);
    assert_eq!(peaks.len(), 50);
    assert!(peaks[0] > 0.9, "first bucket should be active, got {}", peaks[0]);
    assert!(peaks[49] > 0.9, "last bucket should not be zeroed, got {}", peaks[49]);
}

#[test]
fn test_nle_fcpxml_uri_encoding_and_sequence_duration() {
    #[cfg(windows)]
    let (path, expected_uri) = (
        Path::new(r#"D:\测试 目录\my clip #1.mp4"#),
        "file:///D:/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/my%20clip%20%231.mp4",
    );
    #[cfg(not(windows))]
    let (path, expected_uri) = (
        Path::new("/tmp/测试 目录/my clip #1.mp4"),
        "file:///tmp/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/my%20clip%20%231.mp4",
    );
    let segments = vec![(0.0, 1.3334), (2.0, 3.3334), (4.5, 5.8334)];
    let xml = generate_fcpxml_string_with_meta(path, &segments, 10.0, 1920, 1080, 30.0);

    assert!(
        xml.contains(expected_uri),
        "expected URI {expected_uri} in XML:\n{xml}"
    );
    assert!(xml.contains("<sequence format=\"r1\" duration=\"120/30s\">"));
    assert!(xml.contains("offset=\"80/30s\" start=\"135/30s\" duration=\"40/30s\""));
}

#[test]
fn test_nle_fcpxml_uri_chinese_spaces_and_unc() {
    #[cfg(windows)]
    {
        let drive_xml = generate_fcpxml_string_with_meta(
            Path::new(r#"D:\测试 目录\clip 100% #2.mp4"#),
            &[(0.0, 1.0)],
            5.0,
            1920,
            1080,
            30.0,
        );
        assert!(drive_xml.contains(
            "file:///D:/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/clip%20100%25%20%232.mp4"
        ));

        let verbatim_xml = generate_fcpxml_string_with_meta(
            Path::new(r#"\\?\D:\测试 目录\clip #1.mp4"#),
            &[(0.0, 1.0)],
            5.0,
            1920,
            1080,
            30.0,
        );
        assert!(verbatim_xml.contains(
            "file:///D:/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/clip%20%231.mp4"
        ));
        assert!(!verbatim_xml.contains("\\\\?\\"));

        let unc_xml = generate_fcpxml_string_with_meta(
            Path::new(r#"\\nas-01\媒体 共享\中文 目录\clip #1.mp4"#),
            &[(0.0, 1.0)],
            5.0,
            1920,
            1080,
            30.0,
        );
        assert!(unc_xml.contains(
            "src=\"file://nas-01/%E5%AA%92%E4%BD%93%20%E5%85%B1%E4%BA%AB/%E4%B8%AD%E6%96%87%20%E7%9B%AE%E5%BD%95/clip%20%231.mp4\""
        ));

        let verbatim_unc_xml = generate_fcpxml_string_with_meta(
            Path::new(r#"\\?\UNC\nas-01\媒体 共享\clip 2.mp4"#),
            &[(0.0, 1.0)],
            5.0,
            1920,
            1080,
            30.0,
        );
        assert!(verbatim_unc_xml.contains(
            "src=\"file://nas-01/%E5%AA%92%E4%BD%93%20%E5%85%B1%E4%BA%AB/clip%202.mp4\""
        ));
    }

    #[cfg(not(windows))]
    {
        let posix_xml = generate_fcpxml_string_with_meta(
            Path::new("/mnt/媒体 共享/中文 目录/clip 100% & #2.mp4"),
            &[(0.0, 1.0)],
            5.0,
            1920,
            1080,
            30.0,
        );
        assert!(posix_xml.contains(
            "src=\"file:///mnt/%E5%AA%92%E4%BD%93%20%E5%85%B1%E4%BA%AB/%E4%B8%AD%E6%96%87%20%E7%9B%AE%E5%BD%95/clip%20100%25%20%26%20%232.mp4\""
        ));
        assert!(posix_xml.contains("clip 100% &amp; #2.mp4"));
    }
}

#[test]
fn test_edl_skips_invalid_segments_without_numbering_gap() {
    let segments = vec![(0.0, 1.0), (5.0, 5.0), (6.0, 7.0)];
    let edl = generate_cmx3600_edl_string("demo.mp4", &segments, 30);
    assert!(edl.contains("001  AX"));
    assert!(edl.contains("002  AX"));
    assert!(!edl.contains("003  AX"));
}

#[test]
fn test_batch_export_progress_and_cancel_flag() {
    let existing = Path::new("Cargo.toml");
    let cancel = AtomicBool::new(true);
    let tmp_dir = std::env::temp_dir().join("snipflow_cancel_test_unused");

    let batch_res = batch_export_segments_with_progress(
        existing,
        &[(0.0, 1.0), (2.0, 3.0)],
        &tmp_dir,
        "clip",
        "mp4",
        CutMode::StreamCopy,
        Some(&cancel),
        |_, _| {},
    );
    assert!(matches!(batch_res, Err(SnipFlowError::Cancelled)));
    assert!(!tmp_dir.exists());

    let merge_out = std::env::temp_dir().join("snipflow_cancel_merge_unused.mp4");
    let merge_res = seamless_merge_with_progress(
        existing,
        &[(0.0, 1.0), (2.0, 3.0)],
        &merge_out,
        CutMode::StreamCopy,
        Some(&cancel),
        |_, _| {},
    );
    assert!(matches!(merge_res, Err(SnipFlowError::Cancelled)));
    assert!(!merge_out.exists());
}

#[test]
fn test_invert_silence_custom_padding_tiers() {
    let silence = vec![(2.0, 5.0)];
    let p30 = invert_silence_with_padding_and_filter(&silence, 10.0, 0.03, 0.2);
    let p120 = invert_silence_with_padding_and_filter(&silence, 10.0, 0.12, 0.2);
    let p200 = invert_silence_with_padding_and_filter(&silence, 10.0, 0.20, 0.2);

    assert!((p30[0].1 - 2.03).abs() < 1e-6);
    assert!((p30[1].0 - 4.97).abs() < 1e-6);
    assert!((p120[0].1 - 2.12).abs() < 1e-6);
    assert!((p120[1].0 - 4.88).abs() < 1e-6);
    assert!((p200[0].1 - 2.20).abs() < 1e-6);
    assert!((p200[1].0 - 4.80).abs() < 1e-6);
}

#[test]
fn test_cancelled_error_display() {
    assert_eq!(SnipFlowError::Cancelled.to_string(), "Export cancelled");
}

#[test]
fn test_run_command_cancellable_kills_running_child() {
    let pre_cancelled = AtomicBool::new(true);
    let mut noop_cmd = if cfg!(target_os = "windows") {
        let mut c = Command::new("cmd");
        c.args(["/C", "echo", "hi"]);
        c
    } else {
        let mut c = Command::new("echo");
        c.arg("hi");
        c
    };
    let pre_res = run_command_cancellable(&mut noop_cmd, "pre-cancel", Some(&pre_cancelled));
    assert!(matches!(pre_res, Err(SnipFlowError::Cancelled)));

    let flag = Arc::new(AtomicBool::new(false));
    let flag_bg = Arc::clone(&flag);
    let trigger = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        flag_bg.store(true, Ordering::SeqCst);
    });

    let mut slow_cmd = if cfg!(target_os = "windows") {
        let mut c = Command::new("ping");
        c.args(["-n", "6", "127.0.0.1"]);
        c
    } else {
        let mut c = Command::new("sleep");
        c.arg("5");
        c
    };

    let t0 = Instant::now();
    let res = run_command_cancellable(&mut slow_cmd, "slow child", Some(&flag));
    let _ = trigger.join();

    assert!(matches!(res, Err(SnipFlowError::Cancelled)));
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "child cancellation took too long: {:?}",
        t0.elapsed()
    );
}

#[test]
fn test_build_audio_concat_filter_script_and_validation() {
    assert!(build_audio_concat_filter_script(&[], 0).is_none());
    assert!(build_audio_concat_filter_script(&[(2.0, 2.0), (5.0, 3.0)], 0).is_none());

    let script = build_audio_concat_filter_script(
        &[(0.5, 1.5), (4.0, 4.0), (2.25, 3.75), (5.0, 6.5), (7.0, 7.05)],
        1,
    )
    .expect("valid segments should build filter script");

    assert!(script.contains("[0:a:1]atrim=start=0.500:end=1.500,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.010,afade=t=out:st=0.990:d=0.010[a0]"));
    assert!(script.contains("[0:a:1]atrim=start=2.250:end=3.750,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.010,afade=t=out:st=1.490:d=0.010[a1]"));
    assert!(script.contains("[0:a:1]atrim=start=5.000:end=6.500,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.010,afade=t=out:st=1.490:d=0.010[a2]"));
    assert!(script.contains("[0:a:1]atrim=start=7.000:end=7.050,asetpts=PTS-STARTPTS[a3]"));
    assert!(script.ends_with("[a0][a1][a2][a3]concat=n=4:v=0:a=1[aout]"));

    let existing = Path::new("Cargo.toml");
    let same_res = extract_merged_audio_segments(existing, &[(0.0, 1.0)], existing, None, None);
    assert!(same_res.is_err());

    let cancel = AtomicBool::new(true);
    let cancel_out = std::env::temp_dir().join("snipflow_audio_cancel_unused.m4a");
    let cancel_res = extract_merged_audio_segments(
        existing,
        &[(0.0, 1.0), (2.0, 3.0)],
        &cancel_out,
        Some(0),
        Some(&cancel),
    );
    assert!(matches!(cancel_res, Err(SnipFlowError::Cancelled)));
    assert!(!cancel_out.exists());
}

#[test]
fn test_summarize_command_stderr_strips_ffmpeg_banner() {
    let raw = "\
ffmpeg version 9.1-full_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers
  built with gcc 16.2.0 (Rev6, Built by MSYS2 project)
  configuration: --enable-gpl --enable-version3 --enable-libx264
  libavutil      61. 19.100 / 61. 19.100
  libavcodec     63. 24.100 / 63. 24.100

[mp3 @ 000001] Header missing
Unknown encoder 'libfoo'
Error initializing output stream
";
    let summarized = summarize_command_stderr(raw);
    assert!(!summarized.contains("configuration:"));
    assert!(!summarized.contains("libavutil"));
    assert!(summarized.contains("Header missing"));
    assert!(summarized.contains("Unknown encoder 'libfoo'"));
    assert!(summarized.contains("Error initializing output stream"));

    assert_eq!(summarize_command_stderr(""), "");
    assert_eq!(summarize_command_stderr("plain failure line\n"), "plain failure line");
}

#[test]
fn test_validation_new_fields_serde_compat() {
    let legacy_json = r#"{
        "is_valid": true,
        "format_name": "mov,mp4,m4a",
        "duration": 12.5,
        "has_video": true,
        "has_audio": true,
        "video_codec": "h264",
        "audio_codec": "aac",
        "width": 1920,
        "height": 1080
    }"#;
    let v: MediaContainerValidation =
        serde_json::from_str(legacy_json).expect("legacy validation json should parse");
    assert_eq!(v.file_size_bytes, None);
    assert_eq!(v.bit_rate, None);
}

#[test]
fn test_is_attached_pic_stream() {
    let cover: serde_json::Value = serde_json::json!({ "default": 0, "attached_pic": 1 });
    let normal_video: serde_json::Value = serde_json::json!({ "default": 1, "attached_pic": 0 });
    let bool_cover: serde_json::Value = serde_json::json!({ "attached_pic": true });

    assert!(is_attached_pic_stream(Some(&cover)));
    assert!(is_attached_pic_stream(Some(&bool_cover)));
    assert!(!is_attached_pic_stream(Some(&normal_video)));
    assert!(!is_attached_pic_stream(None));
}

#[test]
fn test_parse_time_spec() {
    assert_eq!(parse_time_spec("0"), Some(0.0));
    assert_eq!(parse_time_spec(" 12.5 "), Some(12.5));
    assert_eq!(parse_time_spec("01:23.5"), Some(83.5));
    assert_eq!(parse_time_spec("01:02:03.25"), Some(3723.25));

    assert_eq!(parse_time_spec(""), None);
    assert_eq!(parse_time_spec("-1.5"), None);
    assert_eq!(parse_time_spec("+2.0"), None);
    assert_eq!(parse_time_spec("NaN"), None);
    assert_eq!(parse_time_spec("inf"), None);
    assert_eq!(parse_time_spec("01:60"), None);
    assert_eq!(parse_time_spec("01:60:00"), None);
    assert_eq!(parse_time_spec("01:02:03:04"), None);
    assert_eq!(parse_time_spec("1.5:00"), None);
}

#[test]
fn test_fcpxml_frame_alignment_and_audio_only() {
    let audio_path = Path::new("podcast.mp3");
    let segs = vec![(0.0, 2.0), (5.0, 7.5)];
    let xml = generate_fcpxml_string_full(audio_path, &segs, 10.0, 1920, 1080, 29.97, false);
    assert!(xml.contains("frameDuration=\"1001/30000s\""));
    assert!(xml.contains("hasVideo=\"0\" hasAudio=\"1\""));

    let xml_23976 = generate_fcpxml_string_full(
        Path::new("film.mov"),
        &[(1.0, 2.0)],
        10.0,
        1920,
        1080,
        23.976,
        true,
    );
    assert!(xml_23976.contains("frameDuration=\"1001/24000s\""));
    assert!(xml_23976.contains("offset=\"0s\" start=\"24024/24000s\" duration=\"24024/24000s\""));
    assert!(xml_23976.contains("hasVideo=\"1\" hasAudio=\"1\""));

    let xml_true_24 = generate_fcpxml_string_full(
        Path::new("film24.mov"),
        &[(1.0, 2.0)],
        10.0,
        1920,
        1080,
        24.0,
        true,
    );
    assert!(xml_true_24.contains("frameDuration=\"1/24s\""));

    let edl_audio = generate_cmx3600_edl_string_with_mode("podcast.mp3", &segs, 30, false);
    assert!(edl_audio.contains("001  AX       AA    C"));
    assert!(!edl_audio.contains("AA/V"));

    let stamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("snipflow_nle_test_{stamp}"));
    let out_edl = tmp_dir.join("out.edl");
    let out_xml = tmp_dir.join("out.fcpxml");
    export_cmx3600_edl_with_mode(audio_path, &segs, 30, false, &out_edl).unwrap();
    export_fcpxml_full(audio_path, &segs, 10.0, 1920, 1080, 60.0, false, &out_xml).unwrap();
    assert!(std::fs::read_to_string(&out_edl).unwrap().contains("AA  "));
    assert!(std::fs::read_to_string(&out_xml).unwrap().contains("frameDuration=\"1/60s\""));
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_youtube_chapters_and_segments_csv_roundtrip() {
    let short_segs = vec![(1.0, 4.0), (10.0, 22.0), (30.0, 35.0)];
    let chapters_short = generate_youtube_chapters_string(&short_segs);
    assert_eq!(chapters_short, "00:00 Part 1\n00:03 Part 2\n00:15 Part 3");

    let long_segs = vec![(0.0, 3600.0), (3610.0, 3675.0)];
    let chapters_long = generate_youtube_chapters_string(&long_segs);
    assert_eq!(chapters_long, "00:00:00 Part 1\n01:00:00 Part 2");

    let csv = generate_segments_csv_string(&short_segs);
    assert!(csv.starts_with("start,end,label\n"));
    assert!(csv.contains("1.000,4.000,Clip 1"));
    assert!(csv.contains("10.000,22.000,Clip 2"));

    let mixed_csv = "\u{feff}# LosslessCut style CSV\nstart,end,name\n00:10.0,00:22.0,\"Intro\"\n1.0,4.0,Hook\nbad,row\n30.0,99.0,Trailing\n5.0,5.0,Empty\n";
    let parsed = parse_segments_csv_str(mixed_csv, 40.0);
    assert_eq!(parsed, vec![(1.0, 4.0), (10.0, 22.0), (30.0, 40.0)]);

    let stamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("snipflow_csv_test_{stamp}"));
    let csv_path = tmp_dir.join("nested").join("cuts.csv");
    export_segments_csv(&short_segs, &csv_path).unwrap();
    let disk_parsed = parse_segments_csv_str(&std::fs::read_to_string(&csv_path).unwrap(), 0.0);
    assert_eq!(disk_parsed, short_segs);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_extract_stream_rotation_side_data_and_tags() {
    let side_neg90 = vec![serde_json::json!({
        "side_data_type": "Display Matrix",
        "rotation": -90
    })];
    assert_eq!(extract_stream_rotation(Some(&side_neg90), None), Some(270));

    let side_pos90_float = vec![serde_json::json!({
        "side_data_type": "Display Matrix",
        "rotation": 90.0
    })];
    assert_eq!(
        extract_stream_rotation(Some(&side_pos90_float), None),
        Some(90)
    );

    let side_str_180 = vec![serde_json::json!({ "rotation": "-180" })];
    assert_eq!(extract_stream_rotation(Some(&side_str_180), None), Some(180));

    let side_zero = vec![serde_json::json!({ "rotation": 360 })];
    assert_eq!(extract_stream_rotation(Some(&side_zero), None), None);

    let tag_rotate = serde_json::json!({ "rotate": "90" });
    assert_eq!(extract_stream_rotation(None, Some(&tag_rotate)), Some(90));

    let tag_zero = serde_json::json!({ "ROTATE": "0" });
    assert_eq!(extract_stream_rotation(None, Some(&tag_zero)), None);
    assert_eq!(extract_stream_rotation(None, None), None);
}

#[test]
fn test_audio_concat_filter_script_normalize_option() {
    let segs = vec![(0.5, 2.0), (4.0, 6.5)];
    let plain = build_audio_concat_filter_script_with_options(&segs, 0, false).unwrap();
    assert!(!plain.contains("loudnorm"));
    assert!(plain.ends_with("concat=n=2:v=0:a=1[aout]"));

    let norm = build_audio_concat_filter_script_with_options(&segs, 0, true).unwrap();
    assert!(norm.contains("afade=t=in:st=0:d=0.010"));
    assert!(norm.ends_with("concat=n=2:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=11[aout]"));
}

#[test]
fn test_media_container_validation_rotation_serde_compat() {
    let legacy_json = r#"{
        "is_valid": true,
        "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
        "duration": 12.5,
        "has_video": true,
        "has_audio": true,
        "video_codec": "h264",
        "audio_codec": "aac",
        "width": 1920,
        "height": 1080,
        "error_message": null
    }"#;
    let parsed: MediaContainerValidation =
        serde_json::from_str(legacy_json).expect("legacy MediaContainerValidation JSON must parse");
    assert_eq!(parsed.rotation, None);
    assert_eq!(parsed.width, Some(1920));
}

#[test]
fn test_sanitize_extension_and_whitelists() {
    assert_eq!(sanitize_extension("MP4"), Some("mp4".to_string()));
    assert_eq!(sanitize_extension(" .Mkv "), Some("mkv".to_string()));
    assert_eq!(sanitize_extension("mp4'\nfile 'evil"), None);
    assert_eq!(sanitize_extension("../mp4"), None);
    assert_eq!(sanitize_extension(""), None);
    assert_eq!(sanitize_extension("abcdefghijk"), None);

    assert!(is_supported_media_ext("mp4"));
    assert!(is_supported_media_ext(".MKV"));
    assert!(is_supported_media_ext("m4a"));
    assert!(!is_supported_media_ext("exe"));
    assert!(!is_supported_media_ext("sh"));

    assert!(is_supported_media_file(Path::new("demo.mov")));
    assert!(!is_supported_media_file(Path::new("script.ps1")));

    assert!(is_supported_snapshot_ext("jpg"));
    assert!(is_supported_snapshot_ext(".PNG"));
    assert!(is_supported_snapshot_ext("webp"));
    assert!(!is_supported_snapshot_ext("svg"));
}

#[test]
fn test_prepare_ffmpeg_paths_safety() {
    let dash_in = prepare_ffmpeg_input_path(Path::new("-evil.mp4")).expect("dash file should normalize");
    assert!(dash_in.is_absolute(), "relative input must become absolute");
    assert!(dash_in.ends_with("-evil.mp4"));

    assert!(prepare_ffmpeg_input_path(Path::new("")).is_err());
    assert!(prepare_ffmpeg_input_path(Path::new("a\0b.mp4")).is_err());
    assert!(prepare_ffmpeg_input_path(Path::new("a\nb.mp4")).is_err());
    assert!(prepare_ffmpeg_input_path(Path::new("a\rb.mp4")).is_err());

    let dash_out = prepare_ffmpeg_output_path(Path::new("-out.mp4")).expect("dash output should normalize");
    assert!(dash_out.is_absolute());
    assert!(prepare_ffmpeg_output_path(Path::new("http://example.com/out.mp4")).is_err());
    assert!(prepare_ffmpeg_output_path(Path::new("concat://a|b")).is_err());
    assert!(prepare_ffmpeg_output_path(Path::new("out\n.mp4")).is_err());
}

#[test]
fn test_find_aligned_start_keyframe_avoids_backward_seek() {
    let keyframes = vec![0.0, 2.0, 4.0, 6.0];

    // 1.990 is within 18ms of kf=2.0 -> must snap forward to 2.0 so FFmpeg -ss won't jump back to 0.0
    assert_eq!(find_aligned_start_keyframe(&keyframes, 1.990, 5.0), Some(2.0));
    assert_eq!(find_aligned_start_keyframe(&keyframes, 2.012, 5.0), Some(2.0));
    assert_eq!(find_aligned_start_keyframe(&keyframes, 2.050, 5.0), None);
    // Too close to end must not align
    assert_eq!(find_aligned_start_keyframe(&keyframes, 1.990, 2.020), None);
}

#[test]
fn test_resolve_effective_cut_mode_fallbacks() {
    let base = MediaContainerValidation {
        is_valid: true,
        format_name: "mp4".to_string(),
        duration: 10.0,
        has_video: true,
        has_audio: true,
        has_subtitles: false,
        subtitle_codecs: Vec::new(),
        subtitle_tracks: Vec::new(),
        video_codec: Some("h264".to_string()),
        video_profile: Some("High".to_string()),
        video_level: Some(40),
        video_pix_fmt: Some("yuv420p".to_string()),
        color_space: Some("bt709".to_string()),
        color_primaries: Some("bt709".to_string()),
        color_transfer: Some("bt709".to_string()),
        color_range: Some("tv".to_string()),
        sample_aspect_ratio: Some("1:1".to_string()),
        audio_codec: Some("aac".to_string()),
        audio_sample_rate: Some(48000),
        audio_channels: Some(2),
        audio_bit_rate: Some(192000),
        width: Some(1920),
        height: Some(1080),
        fps: Some(30.0),
        video_time_base: Some(30000),
        file_size_bytes: Some(1024),
        bit_rate: Some(1000),
        rotation: None,
        error_message: None,
    };

    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&base), Path::new("out.mp4")),
        (CutMode::SmartCopy, None)
    );
    assert_eq!(
        resolve_effective_cut_mode(CutMode::ExactFrame, Some(&base), Path::new("out.mp4")),
        (CutMode::ExactFrame, None)
    );

    let mut hevc = base.clone();
    hevc.video_codec = Some("hevc".to_string());
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&hevc), Path::new("out.mp4")),
        (CutMode::StreamCopy, Some("non_h264"))
    );

    let mut rotated = base.clone();
    rotated.rotation = Some(90);
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&rotated), Path::new("out.mp4")),
        (CutMode::StreamCopy, Some("rotated"))
    );

    let mut opus = base.clone();
    opus.audio_codec = Some("opus".to_string());
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&opus), Path::new("out.mp4")),
        (CutMode::StreamCopy, Some("non_aac_audio"))
    );

    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&base), Path::new("out.webm")),
        (CutMode::StreamCopy, Some("webm_container"))
    );

    let mut audio_only = base.clone();
    audio_only.has_video = false;
    audio_only.video_codec = None;
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&audio_only), Path::new("out.m4a")),
        (CutMode::StreamCopy, Some("audio_only"))
    );

    let mut ten_bit = base.clone();
    ten_bit.video_pix_fmt = Some("yuv420p10le".to_string());
    assert_eq!(
        resolve_effective_cut_mode(CutMode::SmartCopy, Some(&ten_bit), Path::new("out.mp4")),
        (CutMode::StreamCopy, Some("unsupported_pix_fmt"))
    );
}

#[test]
fn test_smart_cut_encoding_helpers_and_worker_plan() {
    assert!(is_smart_cut_pix_fmt_supported(None));
    assert!(is_smart_cut_pix_fmt_supported(Some("yuv420p")));
    assert!(is_smart_cut_pix_fmt_supported(Some("YUVJ420P")));
    assert!(!is_smart_cut_pix_fmt_supported(Some("yuv420p10le")));
    assert!(!is_smart_cut_pix_fmt_supported(Some("yuv422p")));

    assert_eq!(format_x264_level(40), Some("4.0".to_string()));
    assert_eq!(format_x264_level(51), Some("5.1".to_string()));
    assert_eq!(format_x264_level(-99), None);
    assert_eq!(format_x264_level(9), None);

    assert_eq!(parse_non_square_sar("1:1"), None);
    assert_eq!(parse_non_square_sar("4:3"), Some((4, 3)));
    assert_eq!(parse_non_square_sar("0:1"), None);

    let (w1, t1) = compute_parallel_worker_plan(1);
    assert_eq!((w1, t1), (1, None));
    let (w4, t4) = compute_parallel_worker_plan(8);
    assert!((1..=4).contains(&w4));
    if w4 > 1 {
        assert!(t4.is_some_and(|t| t >= 1));
    }
}

#[test]
fn test_version_consistency_across_manifests() {
    let cargo_ver = env!("CARGO_PKG_VERSION");

    let tauri_raw = std::fs::read_to_string("tauri.conf.json").expect("read tauri.conf.json");
    let tauri_json: serde_json::Value =
        serde_json::from_str(&tauri_raw).expect("parse tauri.conf.json");
    assert_eq!(tauri_json["version"].as_str(), Some(cargo_ver));

    let pkg_raw = std::fs::read_to_string("ui/package.json").expect("read ui/package.json");
    let pkg_json: serde_json::Value =
        serde_json::from_str(&pkg_raw).expect("parse ui/package.json");
    assert_eq!(pkg_json["version"].as_str(), Some(cargo_ver));

    let install_raw = std::fs::read_to_string("install.sh").expect("read install.sh");
    assert!(
        install_raw.contains(&format!("FALLBACK_VERSION=\"v{cargo_ver}\"")),
        "install.sh FALLBACK_VERSION must match v{cargo_ver}"
    );
}

#[test]
fn test_fcpxml_options_abs_uri_vertical_and_no_audio() {
    let xml = generate_fcpxml_with_options(
        Path::new("relative_clip.mp4"),
        &[(0.0, 2.0)],
        FcpxmlOptions {
            total_duration: 10.0,
            width: 1080,
            height: 1920,
            fps: 30.0,
            has_video: true,
            has_audio: false,
        },
    );
    assert!(xml.contains(r#"name="FFVideoFormatRateUndefined""#));
    assert!(xml.contains(r#"hasVideo="1" hasAudio="0""#));
    assert!(
        xml.contains("src=\"file:///") && !xml.contains("src=\"file:///relative_clip.mp4\""),
        "relative path must be resolved to absolute file:// URI: {xml}"
    );
    assert!(!xml.contains("\\\\?\\"), "Windows verbatim prefix must be stripped");

    let xml_2398 = generate_fcpxml_with_options(
        Path::new("film.mov"),
        &[(0.0, 1.0)],
        FcpxmlOptions {
            total_duration: 5.0,
            width: 1920,
            height: 1080,
            fps: 23.976,
            has_video: true,
            has_audio: true,
        },
    );
    assert!(xml_2398.contains(r#"name="FFVideoFormat1080p2398""#));
    assert!(xml_2398.contains(r#"frameDuration="1001/24000s""#));
}

#[test]
fn test_edl_drop_frame_smpte_and_over_999_events() {
    let fps_2997 = 30000.0 / 1001.0;
    assert_eq!(seconds_to_smpte_drop_frame(1799.0 / fps_2997, fps_2997), "00:00:59;29");
    assert_eq!(seconds_to_smpte_drop_frame(1800.0 / fps_2997, fps_2997), "00:01:00;02");
    assert_eq!(seconds_to_smpte_drop_frame(17982.0 / fps_2997, fps_2997), "00:10:00;00");
    assert_eq!(seconds_to_smpte_drop_frame(107892.0 / fps_2997, fps_2997), "01:00:00;00");

    let fps_5994 = 60000.0 / 1001.0;
    assert_eq!(seconds_to_smpte_drop_frame(3599.0 / fps_5994, fps_5994), "00:00:59;59");
    assert_eq!(seconds_to_smpte_drop_frame(3600.0 / fps_5994, fps_5994), "00:01:00;04");
    assert_eq!(seconds_to_smpte_drop_frame(35964.0 / fps_5994, fps_5994), "00:10:00;00");
    assert_eq!(seconds_to_smpte_drop_frame(215784.0 / fps_5994, fps_5994), "01:00:00;00");

    assert_eq!(seconds_to_smpte_drop_frame(65.5, 30.0), "00:01:05:15");

    let edl_df = generate_cmx3600_edl_with_options(
        "silent.mp4",
        &[(0.0, 2.0)],
        EdlOptions {
            fps: 29.97,
            has_video: true,
            has_audio: false,
            drop_frame: None,
        },
    );
    assert!(edl_df.contains("FCM: DROP FRAME"));
    assert!(edl_df.contains("001  AX       V     C"));
    assert!(edl_df.contains("00:00:00;00"));

    let many_segs: Vec<(f64, f64)> = (0..1005).map(|i| (i as f64, i as f64 + 0.5)).collect();
    let edl_many = generate_cmx3600_edl_with_options(
        "long.mp4",
        &many_segs,
        EdlOptions {
            fps: 30.0,
            has_video: true,
            has_audio: true,
            drop_frame: Some(false),
        },
    );
    assert!(edl_many.contains("FCM: NON-DROP FRAME"));
    assert!(edl_many.contains("1000  AX"));
    assert!(edl_many.contains("1005  AX"));
}

#[test]
fn test_adaptive_waveform_bins_scaling() {
    assert_eq!(compute_adaptive_waveform_bins(0.0), 1200);
    assert_eq!(compute_adaptive_waveform_bins(-5.0), 1200);
    assert_eq!(compute_adaptive_waveform_bins(f64::NAN), 1200);
    assert_eq!(compute_adaptive_waveform_bins(120.0), 1200);
    assert_eq!(compute_adaptive_waveform_bins(600.0), 2400);
    assert_eq!(compute_adaptive_waveform_bins(1200.0), 4800);
    assert_eq!(compute_adaptive_waveform_bins(3600.0), 9600);
    assert_eq!(compute_adaptive_waveform_bins(99999.0), 12000);
}

#[test]
fn test_cli_parser_validation_and_equals_syntax() {
    use snipflow::cli::{
        dispatch_cli, parse_cli_trim_args, parse_cut_args, parse_info_args, CliOutcome,
    };
    let s = |vals: &[&str]| vals.iter().map(|v| (*v).to_string()).collect::<Vec<_>>();

    assert_eq!(dispatch_cli(&[], "snipflow").unwrap(), CliOutcome::OpenGui(None));

    let parsed = parse_cli_trim_args(&s(&[
        "input.mp4",
        "out.mp4",
        "--db",
        "-32",
        "--min-silence=0.8",
        "--padding=0.1",
        "--mode=exact",
        "--track=2",
    ]))
    .expect("valid cli args");
    assert_eq!(parsed.custom_db, Some(-32.0));
    assert_eq!(parsed.min_silence, 0.8);
    assert_eq!(parsed.padding_sec, 0.1);
    assert_eq!(parsed.mode, CutMode::ExactFrame);
    assert_eq!(parsed.track_index, Some(2));

    let parsed_eq_db =
        parse_cli_trim_args(&s(&["input.mp4", "--db=-28.5", "--track", "1"])).expect("eq db");
    assert_eq!(parsed_eq_db.custom_db, Some(-28.5));
    assert_eq!(parsed_eq_db.track_index, Some(1));

    let cut = parse_cut_args(&s(&["in.mp4", "1", "5", "--mode=copy", "--track=1"]))
        .expect("cut args");
    assert_eq!(cut.mode, CutMode::StreamCopy);
    assert_eq!(cut.track_index, Some(1));

    assert!(parse_cli_trim_args(&s(&["in.mp4", "--track=abc"])).is_err());
    assert!(parse_cli_trim_args(&s(&["in.mp4", "--mode=bogus"])).is_err());
    assert!(parse_cli_trim_args(&s(&["in.mp4", "--min-silence=nan"])).is_err());
    assert!(parse_cli_trim_args(&s(&["in.mp4", "--min-silence=0"])).is_err());
    assert!(parse_cli_trim_args(&s(&["in.mp4", "--padding=-0.1"])).is_err());
    assert!(parse_cli_trim_args(&s(&["in.mp4", "--segments"])).is_err());
    assert!(parse_cli_trim_args(&s(&["in.mp4", "--db"])).is_err());
    assert!(parse_info_args(&s(&["in.mp4", "--json=true"])).is_err());
}

#[test]
fn test_proxy_strategy_and_cache_lru() {
    use snipflow::{
        choose_proxy_strategy, compute_proxy_cache_filename, prune_proxy_cache, ProxyStrategy,
    };

    let h264_aac = MediaContainerValidation {
        is_valid: true,
        format_name: "matroska,webm".to_string(),
        duration: 10.0,
        has_video: true,
        has_audio: true,
        has_subtitles: false,
        subtitle_codecs: Vec::new(),
        subtitle_tracks: Vec::new(),
        video_codec: Some("h264".to_string()),
        video_profile: None,
        video_level: None,
        video_pix_fmt: Some("yuv420p".to_string()),
        color_space: None,
        color_primaries: None,
        color_transfer: None,
        color_range: None,
        sample_aspect_ratio: None,
        audio_codec: Some("aac".to_string()),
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
        error_message: None,
    };
    assert_eq!(choose_proxy_strategy(Some(&h264_aac)), ProxyStrategy::RemuxFast);

    let mut h264_ac3 = h264_aac.clone();
    h264_ac3.audio_codec = Some("ac3".to_string());
    assert_eq!(
        choose_proxy_strategy(Some(&h264_ac3)),
        ProxyStrategy::RemuxVideoTranscodeAudio
    );

    let mut hevc = h264_aac.clone();
    hevc.video_codec = Some("hevc".to_string());
    assert_eq!(
        choose_proxy_strategy(Some(&hevc)),
        ProxyStrategy::TranscodeLightProxy
    );

    let mut rotated = h264_aac.clone();
    rotated.rotation = Some(90);
    assert_eq!(
        choose_proxy_strategy(Some(&rotated)),
        ProxyStrategy::TranscodeLightProxy
    );

    let audio_only = MediaContainerValidation {
        is_valid: true,
        format_name: "flac".to_string(),
        duration: 10.0,
        has_video: false,
        has_audio: true,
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
        audio_codec: Some("flac".to_string()),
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
        error_message: None,
    };
    assert_eq!(
        choose_proxy_strategy(Some(&audio_only)),
        ProxyStrategy::TranscodeAudioOnlyProxy
    );

    let n1 = compute_proxy_cache_filename(Path::new("a.mkv"), 100, 10, Some(0), ProxyStrategy::RemuxFast);
    let n2 = compute_proxy_cache_filename(Path::new("a.mkv"), 100, 10, Some(1), ProxyStrategy::RemuxFast);
    let n3 = compute_proxy_cache_filename(Path::new("a.flac"), 100, 10, Some(0), ProxyStrategy::TranscodeAudioOnlyProxy);
    assert_ne!(n1, n2);
    assert!(n1.ends_with(".mp4"));
    assert!(n3.ends_with(".m4a"));

    let stamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("snipflow_proxy_lru_{stamp}"));
    std::fs::create_dir_all(&dir).unwrap();
    let old_file = dir.join("proxy_0000000000000001.mp4");
    let new_file = dir.join("proxy_0000000000000002.mp4");
    let tmp_file = dir.join("proxy_0000000000000003.1.0.tmp.mp4");
    std::fs::write(&old_file, vec![1u8; 60]).unwrap();
    std::thread::sleep(Duration::from_millis(20));
    std::fs::write(&new_file, vec![2u8; 60]).unwrap();
    std::fs::write(&tmp_file, vec![3u8; 60]).unwrap();

    let removed = prune_proxy_cache(&dir, 80).expect("prune cache");
    assert_eq!(removed, 1);
    assert!(!old_file.exists());
    assert!(new_file.exists());
    assert!(tmp_file.exists(), ".tmp files must be ignored by LRU prune");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_transcript_parse_srt_vtt_whisper_json() {
    use snipflow::parse_transcript_str;

    let srt = "\u{feff}1\r\n00:00:00,000 --> 00:00:01,500\r\n<i>Intro</i> text\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\n嗯...\r\n";
    let doc_srt = parse_transcript_str(srt, Some("srt"), &[]).expect("parse srt");
    assert_eq!(doc_srt.source_format, "srt");
    assert_eq!(doc_srt.cues.len(), 2);
    assert_eq!(doc_srt.cues[0].text, "Intro text");
    assert!(doc_srt.cues[1].is_filler);
    assert_eq!(doc_srt.filler_count, 1);

    let vtt = "WEBVTT\n\nNOTE ignore\n\n00:03.500 --> 00:06.000 line:10%\nMain section\n";
    let doc_vtt = parse_transcript_str(vtt, None, &[]).expect("parse vtt");
    assert_eq!(doc_vtt.source_format, "vtt");
    assert_eq!(doc_vtt.cues.len(), 1);
    assert_eq!(doc_vtt.cues[0].start, 3.5);
    assert_eq!(doc_vtt.cues[0].end, 6.0);

    let cpp_json = r#"{"transcription":[{"offsets":{"from":0,"to":2000},"text":"Opening"},{"offsets":{"from":2100,"to":2700},"text":"um uh"}]}"#;
    let doc_cpp = parse_transcript_str(cpp_json, Some("json"), &[]).expect("parse whisper.cpp json");
    assert_eq!(doc_cpp.cues.len(), 2);
    assert_eq!(doc_cpp.filler_count, 1);

    let oai_json = r#"{"segments":[{"start":1.0,"end":4.0,"text":"那个方案非常好"}]}"#;
    let doc_oai = parse_transcript_str(oai_json, None, &[]).expect("parse openai whisper json");
    assert_eq!(doc_oai.cues.len(), 1);
    assert!(!doc_oai.cues[0].is_filler);
}

#[test]
fn test_transcript_filler_removal_and_titled_chapters() {
    use snipflow::{
        build_transcript_cut_segments, generate_titled_youtube_chapters, is_filler_cue_text,
        parse_transcript_str, subtract_cut_intervals,
    };

    assert!(is_filler_cue_text("um, you know", &[]));
    assert!(is_filler_cue_text("那个呃", &[]));
    assert!(is_filler_cue_text("口头禅", &["口头禅".to_string()]));
    assert!(!is_filler_cue_text("um we ship this today", &[]));
    assert!(!is_filler_cue_text("其实这个想法非常可行", &[]));

    let srt = "1\n00:00:00,000 --> 00:00:04,000\nWelcome to SnipFlow\n\n2\n00:00:04,200 --> 00:00:05,000\nuh\n\n3\n00:00:05,200 --> 00:00:09,000\nSmart Cut Demo\n";
    let doc = parse_transcript_str(srt, Some("srt"), &[]).expect("parse doc");
    let segs = build_transcript_cut_segments(&doc.cues, &[0, 2], 10.0, 0.05, 0.1);
    assert_eq!(segs.len(), 2);

    let chapters = generate_titled_youtube_chapters(&segs, &doc.cues);
    assert_eq!(chapters, "00:00 Welcome to SnipFlow\n00:04 Smart Cut Demo");

    let after_sub = subtract_cut_intervals(&[(0.0, 10.0)], &[(4.2, 5.0)], 0.2);
    assert_eq!(after_sub, vec![(0.0, 4.2), (5.0, 10.0)]);
}

#[test]
fn test_cli_transcript_and_transcribe_parser() {
    use snipflow::cli::{parse_cli_trim_args, parse_transcribe_args};
    let s = |vals: &[&str]| vals.iter().map(|v| (*v).to_string()).collect::<Vec<_>>();

    let trim = parse_cli_trim_args(&s(&[
        "talk.mp4",
        "--transcript=talk.srt",
        "--remove-fillers",
        "--filler-words=foo, bar",
        "--whisper-model=ggml-base.bin",
        "--language=zh",
    ]))
    .expect("parse cli transcript flags");
    assert_eq!(trim.transcript_path.unwrap().to_str(), Some("talk.srt"));
    assert!(trim.remove_fillers);
    assert_eq!(trim.filler_words, vec!["foo".to_string(), "bar".to_string()]);
    assert_eq!(trim.language.as_deref(), Some("zh"));

    let tr = parse_transcribe_args(&s(&[
        "talk.mp4",
        "out.srt",
        "--whisper-model",
        "ggml-base.bin",
        "--track=1",
        "--chapters",
    ]))
    .expect("parse transcribe args");
    assert_eq!(tr.track_index, Some(1));
    assert!(tr.export_chapters);

    assert!(parse_transcribe_args(&s(&["talk.mp4"])).is_err());
    assert!(parse_cli_trim_args(&s(&["talk.mp4", "--remove-fillers=true"])).is_err());
}

#[test]
fn test_build_exact_merge_filter_script_variants() {
    assert_eq!(
        build_exact_merge_filter_script(&[], true, &[0], false, None),
        None
    );
    assert_eq!(
        build_exact_merge_filter_script(&[(0.0, 1.0)], false, &[], false, None),
        None
    );

    let plain =
        build_exact_merge_filter_script(&[(0.5, 1.8), (3.0, 4.6)], true, &[0], false, None)
            .expect("plain script");
    assert!(plain.contains("[0:v:0]trim=start=0.500000:end=1.800000,setpts=PTS-STARTPTS[v0]"));
    assert!(plain.contains("afade=t=in:st=0:d=0.010,afade=t=out:st=1.290000:d=0.010[a0_0]"));
    assert!(plain.contains("[v0][a0_0][v1][a1_0]concat=n=2:v=1:a=1[vout][aout0]"));
    assert!(!plain.contains("loudnorm"));
    assert!(!plain.contains("setsar"));

    let norm_sar = build_exact_merge_filter_script(
        &[(0.5, 1.8), (3.0, 4.6)],
        true,
        &[0],
        true,
        Some((4, 3)),
    )
    .expect("norm + sar script");
    assert!(norm_sar.contains("concat=n=2:v=1:a=1[vcat][acat0]"));
    assert!(norm_sar.contains("[vcat]setsar=4/3[vout]"));
    assert!(norm_sar.contains("[acat0]loudnorm=I=-16:TP=-1.5:LRA=11[aout0]"));

    let dual =
        build_exact_merge_filter_script(&[(0.0, 0.05), (1.0, 2.0)], true, &[0, 1], true, None)
            .expect("dual audio script");
    assert!(dual.contains("[0:a:0]atrim=start=0.000000:end=0.050000,asetpts=PTS-STARTPTS[a0_0]"));
    assert!(dual.contains("[0:a:1]atrim=start=0.000000:end=0.050000,asetpts=PTS-STARTPTS[a0_1]"));
    assert!(dual.contains("concat=n=2:v=1:a=2[vout][acat0][acat1]"));
    assert!(dual.contains("[acat0]loudnorm=I=-16:TP=-1.5:LRA=11[aout0]"));
    assert!(dual.contains("[acat1]loudnorm=I=-16:TP=-1.5:LRA=11[aout1]"));

    let video_only =
        build_exact_merge_filter_script(&[(0.5, 1.5), (2.0, 3.0)], true, &[], true, None)
            .expect("video only script");
    assert!(video_only.contains("concat=n=2:v=1:a=0[vout]"));
    assert!(!video_only.contains("loudnorm"));
}

#[test]
fn test_build_subtitle_concat_plan() {
    assert_eq!(build_subtitle_concat_plan(&[]), None);
    assert_eq!(
        build_subtitle_concat_plan(&[(1.0, false), (2.0, false)]),
        None
    );

    let plan = build_subtitle_concat_plan(&[
        (1.0, false),
        (1.6, true),
        (0.5, false),
        (1.3, true),
        (0.4, false),
    ])
    .expect("subtitle concat plan");
    assert!((plan.leading_offset_sec - 1.0).abs() < 1e-6);
    assert_eq!(plan.entries.len(), 2);
    assert_eq!(plan.entries[0].0, 1);
    assert!((plan.entries[0].1 - 2.1).abs() < 1e-6);
    assert_eq!(plan.entries[1].0, 3);
    assert!((plan.entries[1].1 - 1.7).abs() < 1e-6);

    let dense = build_subtitle_concat_plan(&[(1.3, true), (1.6, true)]).expect("dense plan");
    assert!((dense.leading_offset_sec - 0.0).abs() < 1e-6);
    assert_eq!(dense.entries, vec![(0, 1.3), (1, 1.6)]);
}

#[test]
fn test_parse_ffmpeg_progress_out_time_sec() {
    assert_eq!(
        parse_ffmpeg_progress_out_time_sec("out_time_us=1500000"),
        Some(1.5)
    );
    assert_eq!(
        parse_ffmpeg_progress_out_time_sec("out_time_ms=2500000"),
        Some(2.5)
    );
    assert_eq!(
        parse_ffmpeg_progress_out_time_sec("out_time=00:01:02.500000"),
        Some(62.5)
    );
    assert_eq!(
        parse_ffmpeg_progress_out_time_sec("out_time=00:00:00.000000"),
        Some(0.0)
    );
    assert_eq!(parse_ffmpeg_progress_out_time_sec("out_time_us=N/A"), None);
    assert_eq!(parse_ffmpeg_progress_out_time_sec("out_time_us=-500"), None);
    assert_eq!(parse_ffmpeg_progress_out_time_sec("out_time=-00:00:01.000000"), None);
    assert_eq!(parse_ffmpeg_progress_out_time_sec("frame=42"), None);
}

#[test]
fn test_audio_stream_info_and_validation_new_fields_serde_compat() {
    let legacy_track =
        r#"{"stream_index":1,"track_index":0,"codec":"aac","channels":2,"title":null}"#;
    let track: AudioStreamInfo =
        serde_json::from_str(legacy_track).expect("legacy AudioStreamInfo parses");
    assert_eq!(track.sample_rate, None);
    assert_eq!(track.bit_rate, None);

    let legacy_val = r#"{
        "is_valid": true,
        "format_name": "matroska,webm",
        "duration": 10.0,
        "has_video": true,
        "has_audio": true,
        "video_codec": "h264",
        "audio_codec": "aac",
        "width": 1280,
        "height": 720,
        "error_message": null
    }"#;
    let val: MediaContainerValidation =
        serde_json::from_str(legacy_val).expect("legacy MediaContainerValidation parses");
    assert!(!val.has_subtitles);
    assert!(val.subtitle_codecs.is_empty());
    assert!(val.subtitle_tracks.is_empty());
}

#[test]
fn test_resolve_subtitle_codec_for_output_matrix() {
    let subs = |items: &[&str]| items.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();

    assert_eq!(resolve_subtitle_codec_for_output("mkv", &[]), None);
    assert_eq!(resolve_subtitle_codec_for_output("mov", &[]), None);

    assert_eq!(
        resolve_subtitle_codec_for_output("mkv", &subs(&["subrip", "ass", "hdmv_pgs_subtitle"])),
        Some("copy")
    );
    assert_eq!(
        resolve_subtitle_codec_for_output("mkv", &subs(&["mov_text"])),
        Some("srt")
    );
    assert_eq!(
        resolve_subtitle_codec_for_output("mkv", &subs(&["mov_text", "unknown"])),
        None
    );

    assert_eq!(
        resolve_subtitle_codec_for_output("mov", &subs(&["subrip", "ass", "webvtt", "mov_text"])),
        Some("mov_text")
    );
    assert_eq!(
        resolve_subtitle_codec_for_output("mov", &subs(&["subrip", "hdmv_pgs_subtitle"])),
        None
    );

    assert_eq!(
        resolve_subtitle_codec_for_output("mp4", &subs(&["subrip"])),
        None
    );
    assert_eq!(
        resolve_subtitle_codec_for_output("webm", &subs(&["webvtt"])),
        None
    );
}

#[test]
fn test_subtitle_timeline_remap_srt_and_ass_edges() {
    assert_eq!(normalize_mov_language_tag("zho"), "chi");
    assert_eq!(normalize_mov_language_tag("ENG"), "eng");

    let raw_srt = "\u{feff}1\r\n00:00:00,100 --> 00:00:00,400\r\nOutside\r\n\r\n2\r\n00:00:00,300 --> 00:00:00,900\r\n<i>Cross Left</i>\r\n\r\n3\r\n00:00:01,100 --> 00:00:01,550\r\nCross Right\r\n\r\n4\r\n00:00:02,800 --> 00:00:03,700\r\nSeg1 Left\r\n\r\n5\r\n00:00:03,900 --> 00:00:04,900\r\nSeg1 Right\r\n\r\n6\r\n00:00:04,000 --> 00:00:04,000\r\nZeroDur\r\n";
    let parsed = parse_srt_cues(raw_srt);
    assert_eq!(parsed.len(), 5, "zero-duration cue must be filtered");

    // Leading empty [1.6, 2.2], out-of-order [3.0, 4.6], middle empty [2.2, 2.7], [0.5, 1.5]
    let remapped = remap_srt_cues(
        &parsed,
        &[(1.6, 2.2), (3.0, 4.6), (2.2, 2.7), (0.5, 1.5)],
    );
    assert_eq!(remapped.len(), 4);
    assert_eq!((remapped[0].start_ms, remapped[0].end_ms), (600, 1300));
    assert_eq!(remapped[0].text, "Seg1 Left");
    assert_eq!((remapped[1].start_ms, remapped[1].end_ms), (1500, 2200));
    assert_eq!(remapped[1].text, "Seg1 Right");
    assert_eq!((remapped[2].start_ms, remapped[2].end_ms), (2700, 3100));
    assert_eq!(remapped[2].text, "<i>Cross Left</i>");
    assert_eq!((remapped[3].start_ms, remapped[3].end_ms), (3300, 3700));
    assert_eq!(remapped[3].text, "Cross Right");

    let formatted = format_srt_cues(&remapped);
    assert!(formatted.contains("00:00:00,600 --> 00:00:01,300\nSeg1 Left"));
    assert!(formatted.contains("<i>Cross Left</i>"));

    // Overlapping & same-start normalization for MOV mov_text
    let overlap_input = vec![
        snipflow::TimedTextCue {
            start_ms: 1000,
            end_ms: 2500,
            text: "A".to_string(),
        },
        snipflow::TimedTextCue {
            start_ms: 1000,
            end_ms: 2000,
            text: "B".to_string(),
        },
        snipflow::TimedTextCue {
            start_ms: 1800,
            end_ms: 3000,
            text: "C".to_string(),
        },
    ];
    let mov_norm = normalize_mov_text_cues(&overlap_input);
    assert_eq!(mov_norm.len(), 2);
    assert_eq!((mov_norm[0].start_ms, mov_norm[0].end_ms), (1000, 1800));
    assert_eq!(mov_norm[0].text, "A\nB");
    assert_eq!((mov_norm[1].start_ms, mov_norm[1].end_ms), (1800, 3000));
    assert!(mov_norm.iter().all(|c| c.end_ms > c.start_ms));

    // ASS preserves styles, inline tags, and commas in text
    let raw_ass = "[Script Info]\nTitle: Test\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Highlight,Arial,24\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.60,0:00:01.40,Highlight,,0,0,0,,Hello, Seg3\nDialogue: 0,0:00:03.20,0:00:04.20,Highlight,,0,0,0,,{\\b1}Styled Seg1{\\b0}\n";
    let doc = parse_ass_document(raw_ass).expect("parse ass document");
    let ass_remapped = remap_ass_document(&doc, &[(1.6, 2.2), (3.0, 4.6), (2.2, 2.7), (0.5, 1.5)]);
    assert_eq!(ass_remapped.dialogues.len(), 2);
    assert_eq!(
        (ass_remapped.dialogues[0].start_cs, ass_remapped.dialogues[0].end_cs),
        (80, 180)
    );
    assert_eq!(
        (ass_remapped.dialogues[1].start_cs, ass_remapped.dialogues[1].end_cs),
        (280, 360)
    );
    let ass_out = format_ass_document(&ass_remapped);
    assert!(ass_out.contains("Style: Highlight,Arial,24"));
    assert!(ass_out.contains("Dialogue: 0,0:00:00.80,0:00:01.80,Highlight,,0,0,0,,{\\b1}Styled Seg1{\\b0}"));
    assert!(ass_out.contains("Dialogue: 0,0:00:02.80,0:00:03.60,Highlight,,0,0,0,,Hello, Seg3"));
}

#[test]
fn test_staged_output_preserves_existing_file_on_cancel_or_error() {
    let stamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("snipflow_staged_test_{stamp}"));
    std::fs::create_dir_all(&dir).expect("create test dir");
    let target = dir.join("out.mkv");
    std::fs::write(&target, b"KEEP_EXISTING_TARGET").expect("seed target");

    // Dropped without commit (simulates cancel/failure)
    {
        let staged = StagedOutputFile::create(&target).expect("create staged");
        std::fs::write(staged.path(), b"PARTIAL_BAD_DATA").expect("write partial");
    }
    assert_eq!(
        std::fs::read(&target).expect("read target after drop"),
        b"KEEP_EXISTING_TARGET"
    );

    // Empty output refused by commit
    let empty_staged = StagedOutputFile::create(&target).expect("create empty staged");
    std::fs::write(empty_staged.path(), b"").expect("write empty");
    assert!(empty_staged.commit().is_err());
    assert_eq!(
        std::fs::read(&target).expect("read target after empty commit"),
        b"KEEP_EXISTING_TARGET"
    );

    // Successful atomic replace
    let good_staged = StagedOutputFile::create(&target).expect("create good staged");
    std::fs::write(good_staged.path(), b"NEW_VALID_CONTENT").expect("write valid");
    good_staged.commit().expect("commit valid");
    assert_eq!(
        std::fs::read(&target).expect("read target after commit"),
        b"NEW_VALID_CONTENT"
    );

    for entry in std::fs::read_dir(&dir).expect("read dir").flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        assert!(
            !name.starts_with(".snipflow_tmp_") && !name.starts_with(".snipflow_bak_"),
            "unexpected leftover staged file: {name}"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}
