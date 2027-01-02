use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::core::cut::{
    cut_media_with_report, extract_audio_stream_with_options, extract_frame_snapshot,
    invert_silence_with_padding_and_filter, is_audio_only_ext, merge_media_with_report,
    resolve_effective_cut_mode, unique_output_path, CutMode, CutOptions,
};
use crate::core::ffmpeg::{
    get_duration, is_supported_media_file, parse_time_spec, probe_media_summary,
};
use crate::core::keyframe::get_keyframes;
use crate::core::nle::{
    export_cmx3600_edl_with_options, export_fcpxml_with_options,
    generate_youtube_chapters_string, parse_segments_csv_str, EdlOptions, FcpxmlOptions,
};
use crate::core::silence::{detect_silence_track_with_duration, probe_audio_volume};
use crate::core::transcript::{
    format_srt_from_cues, generate_titled_youtube_chapters, load_transcript_file,
    subtract_cut_intervals, transcribe_with_whisper_cancellable, TranscriptCue, WhisperOptions,
};

type CliResult<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliOutcome {
    Handled,
    OpenGui(Option<String>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct InfoArgs {
    pub input_path: PathBuf,
    pub as_json: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CutArgs {
    pub input_path: PathBuf,
    pub start_spec: String,
    pub end_spec: String,
    pub output_path: Option<PathBuf>,
    pub mode: CutMode,
    pub normalize: bool,
    pub track_index: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AudioArgs {
    pub input_path: PathBuf,
    pub output_path: Option<PathBuf>,
    pub normalize: bool,
    pub track_index: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotArgs {
    pub input_path: PathBuf,
    pub time_spec: String,
    pub output_path: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CliTrimArgs {
    pub input_path: PathBuf,
    pub output_path: Option<PathBuf>,
    pub custom_db: Option<f64>,
    pub min_silence: f64,
    pub padding_sec: f64,
    pub mode: CutMode,
    pub export_nle: bool,
    pub export_chapters: bool,
    pub normalize: bool,
    pub segments_csv_path: Option<PathBuf>,
    pub track_index: Option<usize>,
    pub transcript_path: Option<PathBuf>,
    pub remove_fillers: bool,
    pub filler_words: Vec<String>,
    pub whisper_model: Option<PathBuf>,
    pub whisper_bin: Option<PathBuf>,
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TranscribeArgs {
    pub input_path: PathBuf,
    pub output_path: Option<PathBuf>,
    pub whisper_model: PathBuf,
    pub whisper_bin: Option<PathBuf>,
    pub language: Option<String>,
    pub track_index: Option<usize>,
    pub export_chapters: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BatchArgs {
    pub input_targets: Vec<PathBuf>,
    pub out_dir: Option<PathBuf>,
    pub custom_db: Option<f64>,
    pub min_silence: f64,
    pub padding_sec: f64,
    pub mode: CutMode,
    pub export_nle: bool,
    pub export_chapters: bool,
    pub normalize: bool,
    pub track_index: Option<usize>,
}

/// Split `--flag value` or `--flag=value`, allowing negative numbers like `--db -32`.
/// Fails explicitly when a required value is missing or empty.
pub fn split_flag_value(args: &[String], idx: &mut usize, flag_name: &str) -> CliResult<String> {
    let token = args
        .get(*idx)
        .ok_or_else(|| format!("Missing flag token for {flag_name}"))?;
    if let Some((_k, v)) = token.split_once('=') {
        if v.is_empty() {
            return Err(format!("Missing value for {flag_name}").into());
        }
        *idx += 1;
        return Ok(v.to_string());
    }
    let val = args
        .get(*idx + 1)
        .ok_or_else(|| format!("Missing value for {flag_name}"))?;
    if val.is_empty() {
        return Err(format!("Missing value for {flag_name}").into());
    }
    *idx += 2;
    Ok(val.clone())
}

fn flag_key(token: &str) -> &str {
    token.split_once('=').map(|(k, _)| k).unwrap_or(token)
}

fn ensure_no_inline_value(token: &str, flag_name: &str) -> CliResult<()> {
    if token.contains('=') {
        return Err(format!("Option {flag_name} does not accept a value").into());
    }
    Ok(())
}

pub fn parse_cut_mode_arg(raw: &str) -> CliResult<CutMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "copy" | "stream_copy" => Ok(CutMode::StreamCopy),
        "smart" | "smart_copy" => Ok(CutMode::SmartCopy),
        "exact" | "exact_frame" => Ok(CutMode::ExactFrame),
        other => Err(format!("Invalid cut mode '{other}': expected copy, smart, or exact").into()),
    }
}

fn parse_finite_f64(raw: &str, flag_name: &str) -> CliResult<f64> {
    let val = raw
        .parse::<f64>()
        .map_err(|_| format!("Invalid numeric value for {flag_name}: '{raw}'"))?;
    if !val.is_finite() {
        return Err(format!("Non-finite numeric value for {flag_name}: '{raw}'").into());
    }
    Ok(val)
}

fn parse_track_index(raw: &str) -> CliResult<usize> {
    raw.parse::<usize>()
        .map_err(|_| format!("Invalid audio track index for --track: '{raw}'").into())
}

pub fn parse_info_args(args: &[String]) -> CliResult<InfoArgs> {
    let mut input_path: Option<PathBuf> = None;
    let mut as_json = false;
    let mut i = 0;

    while i < args.len() {
        let token = &args[i];
        match flag_key(token) {
            "--json" => {
                ensure_no_inline_value(token, "--json")?;
                as_json = true;
                i += 1;
            }
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown option for --info: {flag}").into());
            }
            _ => {
                if input_path.is_none() {
                    input_path = Some(PathBuf::from(token));
                    i += 1;
                } else {
                    return Err(format!("Unexpected extra argument for --info: {token}").into());
                }
            }
        }
    }

    Ok(InfoArgs {
        input_path: input_path.ok_or("Missing input file path for --info")?,
        as_json,
    })
}

pub fn parse_cut_args(args: &[String]) -> CliResult<CutArgs> {
    let mut positional: Vec<String> = Vec::new();
    let mut mode = CutMode::SmartCopy;
    let mut normalize = false;
    let mut track_index: Option<usize> = None;
    let mut i = 0;

    while i < args.len() {
        let token = &args[i];
        match flag_key(token) {
            "--mode" => {
                let raw = split_flag_value(args, &mut i, "--mode")?;
                mode = parse_cut_mode_arg(&raw)?;
            }
            "--track" => {
                let raw = split_flag_value(args, &mut i, "--track")?;
                track_index = Some(parse_track_index(&raw)?);
            }
            "--normalize" => {
                ensure_no_inline_value(token, "--normalize")?;
                normalize = true;
                i += 1;
            }
            arg if arg.starts_with('-') => {
                return Err(format!("Unknown option for --cut: {arg}").into());
            }
            _ => {
                positional.push(token.clone());
                i += 1;
            }
        }
    }

    if positional.len() < 3 {
        return Err("Usage: snipflow --cut <input> <start> <end> [output] [--mode copy|smart|exact] [--track <index>] [--normalize]".into());
    }

    Ok(CutArgs {
        input_path: PathBuf::from(&positional[0]),
        start_spec: positional[1].clone(),
        end_spec: positional[2].clone(),
        output_path: positional.get(3).map(PathBuf::from),
        mode,
        normalize,
        track_index,
    })
}

pub fn parse_audio_args(args: &[String]) -> CliResult<AudioArgs> {
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut normalize = false;
    let mut track_index: Option<usize> = None;
    let mut i = 0;

    while i < args.len() {
        let token = &args[i];
        match flag_key(token) {
            "--normalize" => {
                ensure_no_inline_value(token, "--normalize")?;
                normalize = true;
                i += 1;
            }
            "--track" => {
                let raw = split_flag_value(args, &mut i, "--track")?;
                track_index = Some(parse_track_index(&raw)?);
            }
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown option for --audio: {flag}").into());
            }
            _ => {
                positional.push(PathBuf::from(token));
                i += 1;
            }
        }
    }

    let input_path = positional.first().cloned().ok_or(
        "Missing arguments for --audio: snipflow --audio <input> [output.m4a/mp3] [--track <index>] [--normalize]",
    )?;

    Ok(AudioArgs {
        input_path,
        output_path: positional.get(1).cloned(),
        normalize,
        track_index,
    })
}

pub fn parse_snapshot_args(args: &[String]) -> CliResult<SnapshotArgs> {
    let mut positional: Vec<String> = Vec::new();
    for token in args {
        if token.starts_with('-') {
            return Err(format!("Unknown option for --snapshot: {token}").into());
        }
        positional.push(token.clone());
    }
    if positional.len() < 2 {
        return Err(
            "Missing arguments for --snapshot: snipflow --snapshot <input> <time> [output]".into(),
        );
    }
    Ok(SnapshotArgs {
        input_path: PathBuf::from(&positional[0]),
        time_spec: positional[1].clone(),
        output_path: positional.get(2).map(PathBuf::from),
    })
}

pub fn parse_cli_trim_args(args: &[String]) -> CliResult<CliTrimArgs> {
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut custom_db: Option<f64> = None;
    let mut min_silence: f64 = 0.5;
    let mut padding_sec: f64 = 0.06;
    let mut mode = CutMode::SmartCopy;
    let mut export_nle = false;
    let mut export_chapters = false;
    let mut normalize = false;
    let mut segments_csv_path: Option<PathBuf> = None;
    let mut track_index: Option<usize> = None;
    let mut transcript_path: Option<PathBuf> = None;
    let mut remove_fillers = false;
    let mut filler_words: Vec<String> = Vec::new();
    let mut whisper_model: Option<PathBuf> = None;
    let mut whisper_bin: Option<PathBuf> = None;
    let mut language: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let token = &args[i];
        match flag_key(token) {
            "--db" => {
                let raw = split_flag_value(args, &mut i, "--db")?;
                custom_db = Some(parse_finite_f64(&raw, "--db")?);
            }
            "--min-silence" => {
                let raw = split_flag_value(args, &mut i, "--min-silence")?;
                let v = parse_finite_f64(&raw, "--min-silence")?;
                if v <= 0.0 {
                    return Err(format!(
                        "Invalid value for --min-silence: {v} (must be greater than 0)"
                    )
                    .into());
                }
                min_silence = v.max(0.1);
            }
            "--padding" => {
                let raw = split_flag_value(args, &mut i, "--padding")?;
                let v = parse_finite_f64(&raw, "--padding")?;
                if v < 0.0 {
                    return Err(
                        format!("Invalid value for --padding: {v} (must be >= 0)").into()
                    );
                }
                padding_sec = v.clamp(0.0, 0.5);
            }
            "--mode" => {
                let raw = split_flag_value(args, &mut i, "--mode")?;
                mode = parse_cut_mode_arg(&raw)?;
            }
            "--track" => {
                let raw = split_flag_value(args, &mut i, "--track")?;
                track_index = Some(parse_track_index(&raw)?);
            }
            "--segments" => {
                let raw = split_flag_value(args, &mut i, "--segments")?;
                segments_csv_path = Some(PathBuf::from(raw));
            }
            "--transcript" => {
                let raw = split_flag_value(args, &mut i, "--transcript")?;
                transcript_path = Some(PathBuf::from(raw));
            }
            "--remove-fillers" => {
                ensure_no_inline_value(token, "--remove-fillers")?;
                remove_fillers = true;
                i += 1;
            }
            "--filler-words" => {
                let raw = split_flag_value(args, &mut i, "--filler-words")?;
                for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    filler_words.push(item.to_string());
                }
            }
            "--whisper-model" => {
                let raw = split_flag_value(args, &mut i, "--whisper-model")?;
                whisper_model = Some(PathBuf::from(raw));
            }
            "--whisper-bin" => {
                let raw = split_flag_value(args, &mut i, "--whisper-bin")?;
                whisper_bin = Some(PathBuf::from(raw));
            }
            "--language" => {
                let raw = split_flag_value(args, &mut i, "--language")?;
                language = Some(raw);
            }
            "--nle" => {
                ensure_no_inline_value(token, "--nle")?;
                export_nle = true;
                i += 1;
            }
            "--chapters" => {
                ensure_no_inline_value(token, "--chapters")?;
                export_chapters = true;
                i += 1;
            }
            "--normalize" => {
                ensure_no_inline_value(token, "--normalize")?;
                normalize = true;
                i += 1;
            }
            arg if !arg.starts_with('-') => {
                positional.push(PathBuf::from(arg));
                i += 1;
            }
            unknown => {
                return Err(format!("Unknown option for --cli: {unknown}").into());
            }
        }
    }

    let input_path = positional
        .first()
        .cloned()
        .ok_or("Missing input file path for --cli")?;

    Ok(CliTrimArgs {
        input_path,
        output_path: positional.get(1).cloned(),
        custom_db,
        min_silence,
        padding_sec,
        mode,
        export_nle,
        export_chapters,
        normalize,
        segments_csv_path,
        track_index,
        transcript_path,
        remove_fillers,
        filler_words,
        whisper_model,
        whisper_bin,
        language,
    })
}

pub fn parse_transcribe_args(args: &[String]) -> CliResult<TranscribeArgs> {
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut whisper_model: Option<PathBuf> = None;
    let mut whisper_bin: Option<PathBuf> = None;
    let mut language: Option<String> = None;
    let mut track_index: Option<usize> = None;
    let mut export_chapters = false;
    let mut i = 0;

    while i < args.len() {
        let token = &args[i];
        match flag_key(token) {
            "--whisper-model" => {
                let raw = split_flag_value(args, &mut i, "--whisper-model")?;
                whisper_model = Some(PathBuf::from(raw));
            }
            "--whisper-bin" => {
                let raw = split_flag_value(args, &mut i, "--whisper-bin")?;
                whisper_bin = Some(PathBuf::from(raw));
            }
            "--language" => {
                let raw = split_flag_value(args, &mut i, "--language")?;
                language = Some(raw);
            }
            "--track" => {
                let raw = split_flag_value(args, &mut i, "--track")?;
                track_index = Some(parse_track_index(&raw)?);
            }
            "--chapters" => {
                ensure_no_inline_value(token, "--chapters")?;
                export_chapters = true;
                i += 1;
            }
            arg if !arg.starts_with('-') => {
                positional.push(PathBuf::from(arg));
                i += 1;
            }
            unknown => {
                return Err(format!("Unknown option for --transcribe: {unknown}").into());
            }
        }
    }

    let input_path = positional
        .first()
        .cloned()
        .ok_or("Missing input file path for --transcribe")?;
    let whisper_model =
        whisper_model.ok_or("Missing required --whisper-model <path> for --transcribe")?;

    Ok(TranscribeArgs {
        input_path,
        output_path: positional.get(1).cloned(),
        whisper_model,
        whisper_bin,
        language,
        track_index,
        export_chapters,
    })
}

pub fn parse_batch_args(args: &[String]) -> CliResult<BatchArgs> {
    let mut input_targets: Vec<PathBuf> = Vec::new();
    let mut out_dir: Option<PathBuf> = None;
    let mut custom_db: Option<f64> = None;
    let mut min_silence: f64 = 0.5;
    let mut padding_sec: f64 = 0.06;
    let mut mode = CutMode::SmartCopy;
    let mut export_nle = false;
    let mut export_chapters = false;
    let mut normalize = false;
    let mut track_index: Option<usize> = None;

    let mut i = 0;
    while i < args.len() {
        let token = &args[i];
        match flag_key(token) {
            "--out-dir" => {
                let raw = split_flag_value(args, &mut i, "--out-dir")?;
                out_dir = Some(PathBuf::from(raw));
            }
            "--db" => {
                let raw = split_flag_value(args, &mut i, "--db")?;
                custom_db = Some(parse_finite_f64(&raw, "--db")?);
            }
            "--min-silence" => {
                let raw = split_flag_value(args, &mut i, "--min-silence")?;
                let v = parse_finite_f64(&raw, "--min-silence")?;
                if v <= 0.0 {
                    return Err(format!(
                        "Invalid value for --min-silence: {v} (must be greater than 0)"
                    )
                    .into());
                }
                min_silence = v.max(0.1);
            }
            "--padding" => {
                let raw = split_flag_value(args, &mut i, "--padding")?;
                let v = parse_finite_f64(&raw, "--padding")?;
                if v < 0.0 {
                    return Err(
                        format!("Invalid value for --padding: {v} (must be >= 0)").into()
                    );
                }
                padding_sec = v.clamp(0.0, 0.5);
            }
            "--mode" => {
                let raw = split_flag_value(args, &mut i, "--mode")?;
                mode = parse_cut_mode_arg(&raw)?;
            }
            "--track" => {
                let raw = split_flag_value(args, &mut i, "--track")?;
                track_index = Some(parse_track_index(&raw)?);
            }
            "--nle" => {
                ensure_no_inline_value(token, "--nle")?;
                export_nle = true;
                i += 1;
            }
            "--chapters" => {
                ensure_no_inline_value(token, "--chapters")?;
                export_chapters = true;
                i += 1;
            }
            "--normalize" => {
                ensure_no_inline_value(token, "--normalize")?;
                normalize = true;
                i += 1;
            }
            arg if !arg.starts_with('-') => {
                let p = PathBuf::from(arg);
                if p.is_dir() {
                    if let Ok(entries) = std::fs::read_dir(&p) {
                        for entry in entries.flatten() {
                            let ep = entry.path();
                            if ep.is_file() && is_supported_media_file(&ep) {
                                input_targets.push(ep);
                            }
                        }
                    }
                } else if p.is_file() {
                    input_targets.push(p);
                }
                i += 1;
            }
            unknown => {
                return Err(format!("Unknown option for --batch: {unknown}").into());
            }
        }
    }

    input_targets.sort();

    if input_targets.is_empty() {
        return Err("No valid video files found for --batch processing.".into());
    }

    Ok(BatchArgs {
        input_targets,
        out_dir,
        custom_db,
        min_silence,
        padding_sec,
        mode,
        export_nle,
        export_chapters,
        normalize,
        track_index,
    })
}

fn export_cli_nle(video_path: &Path, active: &[(f64, f64)], duration: f64, out_dir: &Path) {
    let stem = video_path.file_stem().unwrap_or_default().to_string_lossy();
    let edl_file = out_dir.join(format!("{stem}_timeline.edl"));
    let xml_file = out_dir.join(format!("{stem}_timeline.fcpxml"));
    let meta = probe_media_summary(video_path).ok().map(|(v, _)| v);
    let target_fps = meta
        .as_ref()
        .and_then(|v| v.fps)
        .filter(|f| f.is_finite() && *f > 0.0)
        .unwrap_or(30.0);
    let width = meta.as_ref().and_then(|v| v.width).unwrap_or(1920);
    let height = meta.as_ref().and_then(|v| v.height).unwrap_or(1080);
    let has_video = meta.as_ref().map(|v| v.has_video).unwrap_or(true);
    let has_audio = meta.as_ref().map(|v| v.has_audio).unwrap_or(true);

    let _ = export_cmx3600_edl_with_options(
        video_path,
        active,
        EdlOptions {
            fps: target_fps,
            has_video,
            has_audio,
            drop_frame: None,
        },
        &edl_file,
    );
    let _ = export_fcpxml_with_options(
        video_path,
        active,
        FcpxmlOptions {
            total_duration: duration,
            width,
            height,
            fps: target_fps,
            has_video,
            has_audio,
        },
        &xml_file,
    );
}

fn export_cli_chapters(
    video_path: &Path,
    active: &[(f64, f64)],
    transcript_cues: Option<&[TranscriptCue]>,
    out_dir: &Path,
) {
    let chapters = match transcript_cues {
        Some(cues) if !cues.is_empty() => generate_titled_youtube_chapters(active, cues),
        _ => generate_youtube_chapters_string(active),
    };
    if chapters.is_empty() {
        return;
    }
    let stem = video_path.file_stem().unwrap_or_default().to_string_lossy();
    let chapters_file = out_dir.join(format!("{stem}_chapters.txt"));
    if let Err(e) = std::fs::write(&chapters_file, format!("{chapters}\n")) {
        eprintln!(
            "[!] Failed to write chapters file {}: {e}",
            chapters_file.display()
        );
    } else {
        println!("Saved chapters -> {}", chapters_file.display());
    }
}

pub fn print_cli_help(bin_name: &str) {
    println!(
        "SnipFlow v{} - Media clipper and silence remover",
        env!("CARGO_PKG_VERSION")
    );
    println!();
    println!("USAGE:");
    if bin_name == "snipflow" {
        println!("  {bin_name} [file]                                  Launch desktop GUI (optionally open file)");
        println!("  {bin_name} --open <file>                           Launch desktop GUI with file loaded");
    }
    println!("  {bin_name} --info|info <input> [--json]            Inspect streams, codecs, and keyframes");
    println!("  {bin_name} --cut|cut <input> <start> <end> [out]   Trim a specific time range (sec or HH:MM:SS)");
    println!("  {bin_name} --cli <input> [output] [options]        Trim silences or CSV segments from a file");
    println!("  {bin_name} --batch|batch <dir_or_files...> [opts]  Batch trim silences");
    println!("  {bin_name} --snapshot|snapshot <input> <t> [out]   Extract frame snapshot (sec or HH:MM:SS)");
    println!("  {bin_name} --audio|audio <input> [out] [options]   Extract audio stream");
    println!("  {bin_name} --transcribe|transcribe <in> [out]      Transcribe audio via local whisper.cpp");
    println!("  {bin_name} --version | -V                          Print version");
    println!();
    println!("OPTIONS (--cli / --batch / --cut / --audio / --transcribe):");
    println!("  --out-dir <dir>       Output directory for --batch exports");
    println!("  --segments <csv>      Import cut intervals from CSV (skips silence detection in --cli)");
    println!("  --transcript <file>   Load .srt/.vtt/.json transcript for filler cuts & titled chapters");
    println!("  --remove-fillers      Remove filler-only cues detected from transcript");
    println!("  --filler-words <list> Comma-separated extra filler words/phrases");
    println!("  --whisper-model <p>   Path to local whisper.cpp GGML/GGUF model file");
    println!("  --whisper-bin <p>     Path to whisper-cli binary (optional if in PATH)");
    println!("  --language <code|auto> Language hint for whisper.cpp (e.g. zh, en, auto)");
    println!("  --db <float>          Silence threshold in dB (default: auto via volumedetect)");
    println!("  --min-silence <sec>   Minimum silence duration in seconds (default: 0.5)");
    println!("  --padding <sec>       Speech margin kept around cuts in seconds (default: 0.06)");
    println!("  --mode <mode>         Cut mode: copy | smart | exact (default: smart)");
    println!("  --track <index>       Audio track index (0-based, for silence scan / audio-only exports)");
    println!("  --normalize           Normalize audio to -16 LUFS (Exact mode / Audio export)");
    println!("  --nle                 Also export .edl and .fcpxml timelines");
    println!("  --chapters            Also export _chapters.txt for YouTube chapters");
    println!();
    println!("NOTE: Options accept both '--flag value' and '--flag=value' syntax.");
}

fn run_info_mode(args: &[String]) -> CliResult<()> {
    let parsed = parse_info_args(args)?;
    let path = parsed.input_path;
    let (validation, audio_tracks) = probe_media_summary(&path)?;
    if !validation.is_valid {
        return Err(validation
            .error_message
            .unwrap_or_else(|| "Invalid media container".to_string())
            .into());
    }

    let keyframes_count = if validation.has_video {
        get_keyframes(&path).map(|k| k.len()).unwrap_or(0)
    } else {
        0
    };

    if parsed.as_json {
        let payload = serde_json::json!({
            "path": path.to_string_lossy(),
            "validation": validation,
            "audio_tracks": audio_tracks,
            "keyframes_count": keyframes_count,
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
    } else {
        println!("File: {}", path.display());
        println!(
            "Format: {} | Duration: {:.3}s | Video: {} | Audio tracks: {} | Keyframes: {}",
            validation.format_name,
            validation.duration,
            if validation.has_video {
                let rot_note = validation
                    .rotation
                    .map(|deg| format!(" (rot {deg}°)"))
                    .unwrap_or_default();
                format!(
                    "{} {}x{}{} @ {:.3}fps",
                    validation.video_codec.as_deref().unwrap_or("unknown"),
                    validation.width.unwrap_or(0),
                    validation.height.unwrap_or(0),
                    rot_note,
                    validation.fps.unwrap_or(0.0)
                )
            } else {
                "none (audio-only)".to_string()
            },
            audio_tracks.len(),
            keyframes_count
        );
        if let Some(size) = validation.file_size_bytes {
            print!("Size: {:.2} MB", (size as f64) / (1024.0 * 1024.0));
            if let Some(bps) = validation.bit_rate {
                print!(" | Bitrate: {} kbps", bps / 1000);
            }
            println!();
        }
    }

    Ok(())
}

fn run_cut_mode(args: &[String]) -> CliResult<()> {
    let parsed = parse_cut_args(args)?;
    let input_path = parsed.input_path;
    let start = parse_time_spec(&parsed.start_spec)
        .ok_or_else(|| format!("Invalid start time specification: {}", parsed.start_spec))?;
    let end = parse_time_spec(&parsed.end_spec)
        .ok_or_else(|| format!("Invalid end time specification: {}", parsed.end_spec))?;
    if end <= start {
        return Err(format!(
            "End time ({end:.3}s) must be greater than start time ({start:.3}s)"
        )
        .into());
    }

    let raw_output = parsed.output_path.unwrap_or_else(|| {
        let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
        let stem = input_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("clip");
        let ext = input_path
            .extension()
            .and_then(|e| e.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("mp4");
        unique_output_path(&parent.join(format!("{stem}_cut.{ext}")))
    });

    let (effective_mode, fallback_reason) = if parsed.mode == CutMode::SmartCopy {
        let validation = probe_media_summary(&input_path).ok().map(|(v, _)| v);
        resolve_effective_cut_mode(parsed.mode, validation.as_ref(), &raw_output)
    } else {
        (parsed.mode, None)
    };
    if let Some(reason) = fallback_reason {
        eprintln!("[i] Smart Cut fell back to lossless stream copy ({reason})");
    }

    let t0 = Instant::now();
    let report = cut_media_with_report(
        &input_path,
        start,
        end,
        &raw_output,
        CutOptions {
            mode: effective_mode,
            normalize_audio: parsed.normalize,
            audio_track_index: parsed.track_index,
        },
        None,
        |_, _| {},
    )?;
    for w in &report.warnings {
        log::warn!(target: "cli", "{w}");
        eprintln!("[!] Warning: {w}");
    }
    println!(
        "Exported [{:.3}s -> {:.3}s] ({:?}) -> {} in {:.2}ms",
        start,
        end,
        effective_mode,
        raw_output.display(),
        t0.elapsed().as_secs_f64() * 1000.0
    );
    Ok(())
}

fn run_audio_mode(args: &[String]) -> CliResult<()> {
    let parsed = parse_audio_args(args)?;
    let input_path = parsed.input_path;
    let output_path = parsed.output_path.unwrap_or_else(|| {
        let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
        let stem = input_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("audio");
        parent.join(format!("{stem}_extracted_audio.m4a"))
    });

    extract_audio_stream_with_options(
        &input_path,
        None,
        None,
        &output_path,
        parsed.track_index,
        parsed.normalize,
        None,
    )?;
    log::info!(target: "cli", "Saved audio -> {}", output_path.display());
    println!("Saved audio -> {}", output_path.display());
    Ok(())
}

fn run_snapshot_mode(args: &[String]) -> CliResult<()> {
    let parsed = parse_snapshot_args(args)?;
    let sec = parse_time_spec(&parsed.time_spec)
        .ok_or_else(|| format!("Invalid timestamp specification: {}", parsed.time_spec))?;
    let output_path = parsed.output_path.unwrap_or_else(|| {
        let parent = parsed.input_path.parent().unwrap_or_else(|| Path::new("."));
        let stem = parsed
            .input_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("video");
        let sec_str = format!("{:.2}", sec).replace('.', "_");
        parent.join(format!("{}_snapshot_{}s.jpg", stem, sec_str))
    });
    extract_frame_snapshot(&parsed.input_path, sec, &output_path)?;
    log::info!(
        target: "cli",
        "Saved snapshot at {:.2}s -> {}",
        sec,
        output_path.display()
    );
    println!(
        "Saved snapshot at {:.2}s -> {}",
        sec,
        output_path.display()
    );
    Ok(())
}

fn run_cli_mode(args: &[String]) -> CliResult<()> {
    let parsed = parse_cli_trim_args(args)?;
    let video_path = parsed.input_path;
    let output_path = parsed.output_path.unwrap_or_else(|| {
        let ext = video_path
            .extension()
            .and_then(|e| e.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("mp4");
        if is_audio_only_ext(ext) {
            PathBuf::from(format!("output_cut.{ext}"))
        } else {
            PathBuf::from("output_cut.mp4")
        }
    });

    println!("Input: {}", video_path.display());

    let (validation, _) = probe_media_summary(&video_path)?;
    if !validation.is_valid {
        return Err(validation
            .error_message
            .unwrap_or_else(|| "Invalid media container".to_string())
            .into());
    }

    let duration = if validation.duration > 0.0 {
        validation.duration
    } else {
        get_duration(&video_path)?
    };
    println!("Duration: {:.3}s ({:.2} min)", duration, duration / 60.0);

    let t0 = Instant::now();
    let keyframes = if validation.has_video {
        get_keyframes(&video_path).unwrap_or_default()
    } else {
        Vec::new()
    };
    println!(
        "Keyframes: {} ({:.2}ms)",
        keyframes.len(),
        t0.elapsed().as_secs_f64() * 1000.0
    );

    let transcript_doc = if let Some(ref tr_path) = parsed.transcript_path {
        let doc = load_transcript_file(tr_path, &parsed.filler_words)?;
        println!(
            "Loaded transcript: {} cues ({} filler cues) from {}",
            doc.cues.len(),
            doc.filler_count,
            tr_path.display()
        );
        Some(doc)
    } else if let Some(ref model_path) = parsed.whisper_model {
        let doc = transcribe_with_whisper_cancellable(
            &video_path,
            &WhisperOptions {
                binary_path: parsed.whisper_bin.clone(),
                model_path: model_path.clone(),
                language: parsed.language.clone(),
                track_index: parsed.track_index,
            },
            &parsed.filler_words,
            None,
        )?;
        println!(
            "Transcribed via whisper.cpp: {} cues ({} filler cues)",
            doc.cues.len(),
            doc.filler_count
        );
        Some(doc)
    } else {
        None
    };

    let used_csv_segments = parsed.segments_csv_path.is_some();
    let mut active_segments = if let Some(csv_path) = parsed.segments_csv_path {
        let raw_csv = std::fs::read_to_string(&csv_path)
            .map_err(|e| format!("Failed to read segments CSV '{}': {e}", csv_path.display()))?;
        let parsed_segs = parse_segments_csv_str(&raw_csv, duration);
        if parsed_segs.is_empty() {
            return Err(format!(
                "No valid segment ranges parsed from CSV '{}'",
                csv_path.display()
            )
            .into());
        }
        println!(
            "Loaded {} segments from CSV ({})",
            parsed_segs.len(),
            csv_path.display()
        );
        parsed_segs
    } else {
        let threshold_db = match parsed.custom_db {
            Some(db) => {
                println!("Audio threshold (manual): {:.1}dB", db);
                db
            }
            None => {
                let profile = probe_audio_volume(&video_path, parsed.track_index)?;
                println!(
                    "Audio profile: mean {:.1}dB, max {:.1}dB -> threshold {:.1}dB",
                    profile.mean_volume_db, profile.max_volume_db, profile.recommended_silence_db
                );
                profile.recommended_silence_db
            }
        };

        let t1 = Instant::now();
        let silence_intervals = detect_silence_track_with_duration(
            &video_path,
            threshold_db,
            parsed.min_silence,
            parsed.track_index,
            Some(duration),
        )?;
        println!(
            "Silences: {} ({:.2}ms)",
            silence_intervals.len(),
            t1.elapsed().as_secs_f64() * 1000.0
        );

        if silence_intervals.is_empty() {
            vec![(0.0, duration)]
        } else {
            invert_silence_with_padding_and_filter(
                &silence_intervals,
                duration,
                parsed.padding_sec,
                0.2,
            )
        }
    };
    if parsed.remove_fillers && !used_csv_segments {
        if let Some(ref doc) = transcript_doc {
            let filler_ranges: Vec<(f64, f64)> = doc
                .cues
                .iter()
                .filter(|c| c.is_filler)
                .map(|c| (c.start, c.end))
                .collect();
            if !filler_ranges.is_empty() {
                let before = active_segments.len();
                active_segments = subtract_cut_intervals(&active_segments, &filler_ranges, 0.2);
                println!(
                    "Removed {} filler cue(s) ({} -> {} active segments)",
                    filler_ranges.len(),
                    before,
                    active_segments.len()
                );
            }
        } else {
            eprintln!("[i] --remove-fillers ignored because no --transcript or --whisper-model was provided");
        }
    }

    let t2 = Instant::now();

    let out_dir = output_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if (parsed.export_nle || parsed.export_chapters) && !active_segments.is_empty() {
        std::fs::create_dir_all(out_dir)?;
    }
    if parsed.export_nle && !active_segments.is_empty() {
        export_cli_nle(&video_path, &active_segments, duration, out_dir);
    }
    if parsed.export_chapters && !active_segments.is_empty() {
        export_cli_chapters(
            &video_path,
            &active_segments,
            transcript_doc.as_ref().map(|d| d.cues.as_slice()),
            out_dir,
        );
    }

    let (effective_mode, fallback_reason) =
        resolve_effective_cut_mode(parsed.mode, Some(&validation), &output_path);
    if let Some(reason) = fallback_reason {
        eprintln!("[i] Smart Cut fell back to lossless stream copy ({reason})");
    }

    let options = CutOptions {
        mode: effective_mode,
        normalize_audio: parsed.normalize,
        audio_track_index: parsed.track_index,
    };

    if active_segments.len() > 1 {
        println!(
            "Merging {} segments ({:?}) -> {}",
            active_segments.len(),
            effective_mode,
            output_path.display()
        );
        log::info!(
            target: "cli",
            "CLI merging {} segments ({:?}) -> {}",
            active_segments.len(),
            effective_mode,
            output_path.display()
        );
        let report = merge_media_with_report(
            &video_path,
            &active_segments,
            &output_path,
            options,
            None,
            |_, _| {},
        )?;
        for w in &report.warnings {
            log::warn!(target: "cli", "{w}");
            eprintln!("[!] Warning: {w}");
        }
    } else {
        let (cut_start, cut_end) = active_segments.first().copied().unwrap_or((0.0, duration));
        println!(
            "Exporting [{:.3}s -> {:.3}s] ({:?}) -> {}",
            cut_start,
            cut_end,
            effective_mode,
            output_path.display()
        );
        log::info!(
            target: "cli",
            "CLI exporting [{:.3}s -> {:.3}s] ({:?}) -> {}",
            cut_start,
            cut_end,
            effective_mode,
            output_path.display()
        );
        let report = cut_media_with_report(
            &video_path,
            cut_start,
            cut_end,
            &output_path,
            options,
            None,
            |_, _| {},
        )?;
        for w in &report.warnings {
            log::warn!(target: "cli", "{w}");
            eprintln!("[!] Warning: {w}");
        }
    }

    let total_ms = t2.elapsed().as_secs_f64() * 1000.0;
    log::info!(target: "cli", "CLI finished in {:.2}ms", total_ms);
    println!("Done in {:.2}ms", total_ms);

    Ok(())
}

fn run_batch_mode(args: &[String]) -> CliResult<()> {
    let parsed = parse_batch_args(args)?;
    let input_targets = parsed.input_targets;

    println!("Batch processing {} files", input_targets.len());

    let batch_start = Instant::now();
    let mut processed_count = 0usize;

    for (idx, video_path) in input_targets.iter().enumerate() {
        println!(
            "[{}/{}] Processing: {}",
            idx + 1,
            input_targets.len(),
            video_path.display()
        );

        let duration = match get_duration(video_path) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("  [!] Skipping corrupt file {}: {}", video_path.display(), e);
                continue;
            }
        };

        let threshold_db = match parsed.custom_db {
            Some(db) => db,
            None => probe_audio_volume(video_path, parsed.track_index)
                .map(|p| p.recommended_silence_db)
                .unwrap_or(-30.0),
        };

        let silences = detect_silence_track_with_duration(
            video_path,
            threshold_db,
            parsed.min_silence,
            parsed.track_index,
            Some(duration),
        )
        .unwrap_or_default();
        let active = if silences.is_empty() {
            vec![(0.0, duration)]
        } else {
            invert_silence_with_padding_and_filter(&silences, duration, parsed.padding_sec, 0.2)
        };

        let stem = video_path.file_stem().unwrap_or_default().to_string_lossy();
        let ext = video_path.extension().unwrap_or_default().to_string_lossy();
        let ext_str = if ext.is_empty() { "mp4" } else { &ext };

        let target_dir = match &parsed.out_dir {
            Some(d) => d.clone(),
            None => video_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("snipflow_batch_out"),
        };
        std::fs::create_dir_all(&target_dir)?;
        let out_file = target_dir.join(format!("{stem}_clean.{ext_str}"));

        if active.is_empty() {
            eprintln!("  [!] File is 100% silent, skipping export.");
            continue;
        }

        if parsed.export_nle {
            export_cli_nle(video_path, &active, duration, &target_dir);
        }
        if parsed.export_chapters {
            export_cli_chapters(video_path, &active, None, &target_dir);
        }

        let (effective_mode, fallback_reason) = if parsed.mode == CutMode::SmartCopy {
            let validation = probe_media_summary(video_path).ok().map(|(v, _)| v);
            resolve_effective_cut_mode(parsed.mode, validation.as_ref(), &out_file)
        } else {
            (parsed.mode, None)
        };
        if let Some(reason) = fallback_reason {
            eprintln!("  [i] Smart Cut fell back to lossless stream copy ({reason})");
        }

        let res = merge_media_with_report(
            video_path,
            &active,
            &out_file,
            CutOptions {
                mode: effective_mode,
                normalize_audio: parsed.normalize,
                audio_track_index: parsed.track_index,
            },
            None,
            |_, _| {},
        );
        match res {
            Ok(report) => {
                for w in &report.warnings {
                    log::warn!(target: "cli", "{w}");
                    eprintln!("  [!] Warning: {w}");
                }
                processed_count += 1;
                log::info!(
                    target: "cli",
                    "Batch saved {} ({} active segments)",
                    out_file.display(),
                    active.len()
                );
                println!(
                    "  [OK] Saved {} ({} active segments, threshold {:.1}dB)",
                    out_file.display(),
                    active.len(),
                    threshold_db
                );
            }
            Err(e) => {
                log::error!(
                    target: "cli",
                    "Batch export failed for {}: {}",
                    video_path.display(),
                    e
                );
                eprintln!("  [!] Export failed for {}: {}", video_path.display(), e);
            }
        }
    }

    println!(
        "Batch finished: {}/{} exported in {:.2}s",
        processed_count,
        input_targets.len(),
        batch_start.elapsed().as_secs_f64()
    );
    Ok(())
}

fn run_transcribe_mode(args: &[String]) -> CliResult<()> {
    let parsed = parse_transcribe_args(args)?;
    let t0 = Instant::now();
    let doc = transcribe_with_whisper_cancellable(
        &parsed.input_path,
        &WhisperOptions {
            binary_path: parsed.whisper_bin,
            model_path: parsed.whisper_model,
            language: parsed.language,
            track_index: parsed.track_index,
        },
        &[],
        None,
    )?;

    let out_path = parsed.output_path.unwrap_or_else(|| {
        let parent = parsed.input_path.parent().unwrap_or_else(|| Path::new("."));
        let stem = parsed
            .input_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("transcript");
        parent.join(format!("{stem}.srt"))
    });
    if let Some(parent) = out_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }

    let is_json = out_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("json"));
    let content = if is_json {
        serde_json::to_string_pretty(&doc)?
    } else {
        format_srt_from_cues(&doc.cues)
    };
    std::fs::write(&out_path, content)?;
    println!(
        "Saved transcript ({} cues, {} fillers) -> {} in {:.2}s",
        doc.cues.len(),
        doc.filler_count,
        out_path.display(),
        t0.elapsed().as_secs_f64()
    );

    if parsed.export_chapters && !doc.cues.is_empty() {
        let out_dir = out_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let ranges: Vec<(f64, f64)> = doc.cues.iter().map(|c| (c.start, c.end)).collect();
        export_cli_chapters(&parsed.input_path, &ranges, Some(&doc.cues), out_dir);
    }

    Ok(())
}

/// Dispatch CLI arguments (excluding argv[0]).
pub fn dispatch_cli(args: &[String], bin_name: &str) -> CliResult<CliOutcome> {
    if args.is_empty() {
        return Ok(CliOutcome::OpenGui(None));
    }

    match args[0].as_str() {
        "--help" | "-h" | "help" => {
            print_cli_help(bin_name);
            Ok(CliOutcome::Handled)
        }
        "--version" | "-V" | "version" => {
            println!("snipflow {}", env!("CARGO_PKG_VERSION"));
            Ok(CliOutcome::Handled)
        }
        "--info" | "info" => {
            run_info_mode(&args[1..])?;
            Ok(CliOutcome::Handled)
        }
        "--cut" | "cut" => {
            run_cut_mode(&args[1..])?;
            Ok(CliOutcome::Handled)
        }
        "--open" => {
            let file = args
                .get(1)
                .ok_or("Missing file path for --open")?
                .clone();
            Ok(CliOutcome::OpenGui(Some(file)))
        }
        "--snapshot" | "snapshot" => {
            run_snapshot_mode(&args[1..])?;
            Ok(CliOutcome::Handled)
        }
        "--audio" | "audio" => {
            run_audio_mode(&args[1..])?;
            Ok(CliOutcome::Handled)
        }
        "--batch" | "batch" => {
            run_batch_mode(&args[1..])?;
            Ok(CliOutcome::Handled)
        }
        "--transcribe" | "transcribe" => {
            run_transcribe_mode(&args[1..])?;
            Ok(CliOutcome::Handled)
        }
        "--cli" => {
            if args.len() < 2 {
                return Err("Missing input file path for --cli".into());
            }
            run_cli_mode(&args[1..])?;
            Ok(CliOutcome::Handled)
        }
        first if args.len() == 1 && is_supported_media_file(Path::new(first)) => {
            Ok(CliOutcome::OpenGui(Some(first.to_string())))
        }
        first if is_supported_media_file(Path::new(first)) => {
            run_cli_mode(args)?;
            Ok(CliOutcome::Handled)
        }
        unknown if unknown.starts_with('-') => Err(format!("Unknown option: {unknown}").into()),
        other => Ok(CliOutcome::OpenGui(Some(other.to_string()))),
    }
}

/// Entry point for the headless `snipflow-cli` binary (no GUI dependencies).
pub fn run_headless_cli(args: &[String]) -> i32 {
    if args.is_empty() {
        print_cli_help("snipflow-cli");
        return 0;
    }

    match dispatch_cli(args, "snipflow-cli") {
        Ok(CliOutcome::Handled) => 0,
        Ok(CliOutcome::OpenGui(Some(path))) => {
            eprintln!(
                "[!] GUI is not included in snipflow-cli. Use '--cli \"{path}\"' or '--info \"{path}\"' instead."
            );
            1
        }
        Ok(CliOutcome::OpenGui(None)) => {
            print_cli_help("snipflow-cli");
            0
        }
        Err(e) => {
            log::error!(target: "cli", "CLI failed: {e}");
            eprintln!("[!] {e}");
            1
        }
    }
}
