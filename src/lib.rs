pub mod cli;
pub mod core;
pub mod error;

pub use crate::cli::{dispatch_cli, run_headless_cli, CliOutcome};
pub use crate::core::cut::{
    batch_export_media, batch_export_media_with_report, batch_export_segments_with_mode,
    batch_export_segments_with_options, batch_export_segments_with_progress,
    build_audio_concat_filter_script, build_audio_concat_filter_script_with_options,
    build_exact_merge_filter_script, build_subtitle_concat_plan, compute_parallel_worker_plan,
    cut_media, cut_media_with_progress, cut_media_with_report,
    extract_audio_stream, extract_audio_stream_cancellable, extract_audio_stream_with_options,
    extract_frame_snapshot, extract_merged_audio_segments,
    extract_merged_audio_segments_with_options, find_aligned_start_keyframe,
    find_next_gop_boundary, format_x264_level, invert_silence, invert_silence_with_padding,
    invert_silence_with_padding_and_filter, is_audio_only_ext, is_smart_cut_pix_fmt_supported,
    lossless_cut, lossless_cut_with_mode, lossless_cut_with_mode_cancellable,
    lossless_cut_with_options, merge_media, merge_media_with_report, parse_non_square_sar,
    resolve_effective_cut_mode, resolve_subtitle_codec_for_output, seamless_merge,
    seamless_merge_with_mode, seamless_merge_with_options, seamless_merge_with_progress,
    unique_output_path, CutMode, CutOptions, ExportReport, StagedOutputFile, SubtitleConcatPlan,
};
pub use crate::core::ffmpeg::{
    extract_stream_rotation, find_binary, get_audio_streams, get_duration, get_internal_bin_dir,
    is_attached_pic_stream, is_supported_media_ext, is_supported_media_file,
    is_supported_snapshot_ext, parse_duration_tag_str, parse_ffmpeg_progress_out_time_sec,
    parse_frame_rate, parse_time_base_den, parse_time_spec, prepare_ffmpeg_input_path,
    prepare_ffmpeg_output_path, probe_media_summary, run_command_cancellable,
    run_command_cancellable_with_stdout_lines, sanitize_extension, summarize_command_stderr,
    validate_media_file, AudioStreamInfo, MediaContainerValidation, SubtitleStreamInfo,
    FFMPEG_PROTOCOL_WHITELIST,
};
pub use crate::core::highlight::{
    build_highlight_segments, detect_peak_highlights, detect_peak_highlights_cancellable,
    detect_visual_scene_highlights, detect_visual_scene_highlights_cancellable,
    merge_and_dedup_peaks, parse_ebur128_peaks, parse_showinfo_scene_peaks,
};
pub use crate::core::keyframe::{
    check_keyframe_alignment, find_nearest_keyframe, get_keyframes, get_keyframes_cancellable,
    parse_keyframe_frames_compact, parse_keyframe_packets_compact, KeyframeAlignment,
};
pub use crate::core::logger::{
    clear_logs, format_utc_timestamp, get_logs_snapshot, init_logging, parse_log_entries_from_str,
    record_log, resolve_log_file_path, LogEntry, LogsSnapshot,
};
pub use crate::core::nle::{
    export_cmx3600_edl, export_cmx3600_edl_with_mode, export_cmx3600_edl_with_options,
    export_fcpxml, export_fcpxml_full, export_fcpxml_with_meta, export_fcpxml_with_options,
    export_segments_csv, generate_cmx3600_edl_string, generate_cmx3600_edl_string_with_mode,
    generate_cmx3600_edl_with_options, generate_fcpxml_string, generate_fcpxml_string_full,
    generate_fcpxml_string_with_meta, generate_fcpxml_with_options,
    generate_segments_csv_string, generate_youtube_chapters_string, parse_segments_csv_str,
    seconds_to_smpte, seconds_to_smpte_drop_frame, EdlOptions, FcpxmlOptions,
};
pub use crate::core::proxy::{
    choose_proxy_strategy, compute_proxy_cache_filename, generate_proxy_preview_cancellable,
    generate_proxy_preview_in_dir_cancellable, prune_proxy_cache, resolve_proxy_cache_dir,
    ProxyPreviewResult, ProxyStrategy, DEFAULT_PROXY_CACHE_MAX_BYTES,
};
pub use crate::core::silence::{
    analyze_audio_track_single_pass, detect_silence, detect_silence_track,
    detect_silence_track_with_duration, detect_silence_track_with_duration_cancellable,
    parse_silencedetect_logs, parse_volumedetect_output, probe_audio_volume,
    probe_audio_volume_cancellable, AudioVolumeProfile, SinglePassAudioAnalysis,
};
pub use crate::core::subtitle::{
    format_ass_document, format_srt_cues, is_text_subtitle_codec, normalize_mov_language_tag,
    normalize_mov_text_cues, parse_ass_document, parse_srt_cues, remap_ass_document,
    remap_srt_cues, AssDialogue, AssDocument, SubtitleRemuxOutcome, TimedTextCue,
};
pub use crate::core::transcript::{
    build_transcript_cut_segments, detect_whisper_status, find_whisper_binary,
    format_srt_from_cues, generate_titled_youtube_chapters, is_filler_cue_text,
    load_transcript_file, parse_srt_str, parse_transcript_str, parse_vtt_str,
    parse_whisper_json_str, subtract_cut_intervals, transcribe_with_whisper_cancellable,
    TranscriptCue, TranscriptDocument, WhisperOptions, WhisperStatus,
};
pub use crate::core::waveform::{
    compute_adaptive_waveform_bins, compute_waveform_peaks_from_pcm_s16le,
    generate_waveform_peaks, generate_waveform_peaks_cancellable,
};
pub use crate::error::{Result, SnipFlowError};
