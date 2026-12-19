pub mod core;
pub mod error;

pub use crate::core::cut::{
    batch_export_segments_with_mode, extract_audio_stream, extract_frame_snapshot,
    find_next_gop_boundary, invert_silence, invert_silence_with_padding,
    invert_silence_with_padding_and_filter, lossless_cut, lossless_cut_with_mode,
    seamless_merge, seamless_merge_with_mode, unique_output_path, CutMode,
};
pub use crate::core::ffmpeg::{
    find_binary, get_audio_streams, get_duration, get_internal_bin_dir, parse_duration_tag_str,
    parse_frame_rate, parse_time_base_den, probe_media_summary, validate_media_file,
    AudioStreamInfo, MediaContainerValidation,
};
pub use crate::core::highlight::{
    build_highlight_segments, detect_peak_highlights, detect_visual_scene_highlights,
    merge_and_dedup_peaks, parse_ebur128_peaks, parse_showinfo_scene_peaks,
};
pub use crate::core::keyframe::{
    check_keyframe_alignment, find_nearest_keyframe, get_keyframes, parse_keyframe_frames_compact,
    parse_keyframe_packets_compact, KeyframeAlignment,
};
pub use crate::core::logger::{
    clear_logs, format_utc_timestamp, get_logs_snapshot, init_logging, parse_log_entries_from_str,
    record_log, resolve_log_file_path, LogEntry, LogsSnapshot,
};
pub use crate::core::nle::{
    export_cmx3600_edl, export_fcpxml, export_fcpxml_with_meta, generate_cmx3600_edl_string,
    generate_fcpxml_string, generate_fcpxml_string_with_meta, seconds_to_smpte,
};
pub use crate::core::silence::{
    detect_silence, detect_silence_track, detect_silence_track_with_duration,
    parse_silencedetect_logs, parse_volumedetect_output, probe_audio_volume, AudioVolumeProfile,
};
pub use crate::core::waveform::{
    compute_waveform_peaks_from_pcm_s16le, generate_waveform_peaks,
};
pub use crate::error::{Result, SnipFlowError};
