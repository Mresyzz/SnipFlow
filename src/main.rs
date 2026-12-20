#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use std::env;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;
use snipflow::{
    detect_silence, export_cmx3600_edl_with_mode, export_fcpxml_full,
    extract_audio_stream_with_options, generate_youtube_chapters_string, get_duration,
    get_keyframes, invert_silence_with_padding_and_filter, lossless_cut_with_options,
    parse_segments_csv_str, parse_time_spec, probe_audio_volume, probe_media_summary,
    seamless_merge_with_options, unique_output_path, CutMode,
};

#[cfg(target_os = "windows")]
fn attach_parent_console() {
    extern "system" {
        fn AttachConsole(dwProcessId: u32) -> i32;
    }
    unsafe {
        let _ = AttachConsole(0xFFFF_FFFF);
    }
}

fn is_supported_media_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "mp4"
                    | "mkv"
                    | "mov"
                    | "webm"
                    | "avi"
                    | "flv"
                    | "ts"
                    | "m4v"
                    | "mp3"
                    | "wav"
                    | "m4a"
                    | "flac"
                    | "ogg"
                    | "aac"
            )
        })
        .unwrap_or(false)
}

fn parse_cut_mode_arg(raw: &str) -> CutMode {
    match raw {
        "copy" | "stream_copy" => CutMode::StreamCopy,
        "exact" | "exact_frame" => CutMode::ExactFrame,
        _ => CutMode::SmartCopy,
    }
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
    let edl_fps = target_fps.round().clamp(1.0, 240.0) as u32;
    let width = meta.as_ref().and_then(|v| v.width).unwrap_or(1920);
    let height = meta.as_ref().and_then(|v| v.height).unwrap_or(1080);
    let has_video = meta.as_ref().map(|v| v.has_video).unwrap_or(true);

    let _ = export_cmx3600_edl_with_mode(video_path, active, edl_fps, has_video, &edl_file);
    let _ = export_fcpxml_full(
        video_path,
        active,
        duration,
        width,
        height,
        target_fps,
        has_video,
        &xml_file,
    );
}

fn export_cli_chapters(video_path: &Path, active: &[(f64, f64)], out_dir: &Path) {
    let chapters = generate_youtube_chapters_string(active);
    if chapters.is_empty() {
        return;
    }
    let stem = video_path.file_stem().unwrap_or_default().to_string_lossy();
    let chapters_file = out_dir.join(format!("{stem}_chapters.txt"));
    if let Err(e) = std::fs::write(&chapters_file, format!("{chapters}\n")) {
        eprintln!("[!] Failed to write chapters file {}: {e}", chapters_file.display());
    } else {
        println!("Saved chapters -> {}", chapters_file.display());
    }
}

fn print_cli_help() {
    println!("SnipFlow v{} - Media clipper and silence remover", env!("CARGO_PKG_VERSION"));
    println!();
    println!("USAGE:");
    println!("  snipflow [file]                                  Launch desktop GUI (optionally open file)");
    println!("  snipflow --open <file>                           Launch desktop GUI with file loaded");
    println!("  snipflow --info <input> [--json]                 Inspect streams, codecs, and keyframes");
    println!("  snipflow --cut <input> <start> <end> [output]    Trim a specific time range (sec or HH:MM:SS)");
    println!("  snipflow --cli <input> [output] [options]        Trim silences or CSV segments from a file");
    println!("  snipflow --batch <dir_or_files...> [options]     Batch trim silences");
    println!("  snipflow --snapshot <input> <time> [output]      Extract frame snapshot (sec or HH:MM:SS)");
    println!("  snipflow --audio <input> [output] [--normalize]  Extract audio stream");
    println!("  snipflow --version | -V                          Print version");
    println!();
    println!("OPTIONS (--cli / --batch / --cut):");
    println!("  --out-dir <dir>       Output directory for --batch exports");
    println!("  --segments <csv>      Import cut intervals from CSV (skips silence detection in --cli)");
    println!("  --db <float>          Silence threshold in dB (default: auto via volumedetect)");
    println!("  --min-silence <sec>   Minimum silence duration in seconds (default: 0.5)");
    println!("  --padding <sec>       Speech margin kept around cuts in seconds (default: 0.06)");
    println!("  --mode <mode>         Cut mode: copy | smart | exact (default: smart)");
    println!("  --normalize           Normalize audio to -16 LUFS (Exact mode / Audio export)");
    println!("  --nle                 Also export .edl and .fcpxml timelines");
    println!("  --chapters            Also export _chapters.txt for YouTube chapters");
}

fn run_info_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mut input_path: Option<PathBuf> = None;
    let mut as_json = false;

    for arg in args {
        match arg.as_str() {
            "--json" => as_json = true,
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown option for --info: {flag}").into());
            }
            path_arg => {
                if input_path.is_none() {
                    input_path = Some(PathBuf::from(path_arg));
                }
            }
        }
    }

    let path = input_path.ok_or("Missing input file path for --info")?;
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

    if as_json {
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

fn run_cut_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mut positional: Vec<String> = Vec::new();
    let mut mode = CutMode::SmartCopy;
    let mut normalize = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--mode" if i + 1 < args.len() => {
                mode = parse_cut_mode_arg(&args[i + 1]);
                i += 2;
            }
            "--normalize" => {
                normalize = true;
                i += 1;
            }
            arg if arg.starts_with('-') => {
                return Err(format!("Unknown option for --cut: {arg}").into());
            }
            val => {
                positional.push(val.to_string());
                i += 1;
            }
        }
    }

    if positional.len() < 3 {
        return Err("Usage: snipflow --cut <input> <start> <end> [output] [--mode copy|smart|exact] [--normalize]".into());
    }

    let input_path = PathBuf::from(&positional[0]);
    let start = parse_time_spec(&positional[1])
        .ok_or_else(|| format!("Invalid start time specification: {}", positional[1]))?;
    let end = parse_time_spec(&positional[2])
        .ok_or_else(|| format!("Invalid end time specification: {}", positional[2]))?;
    if end <= start {
        return Err(format!("End time ({end:.3}s) must be greater than start time ({start:.3}s)").into());
    }

    let raw_output = if positional.len() > 3 {
        PathBuf::from(&positional[3])
    } else {
        let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
        let stem = input_path.file_stem().and_then(|s| s.to_str()).unwrap_or("clip");
        let ext = input_path
            .extension()
            .and_then(|e| e.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("mp4");
        unique_output_path(&parent.join(format!("{stem}_cut.{ext}")))
    };

    let t0 = Instant::now();
    lossless_cut_with_options(&input_path, start, end, &raw_output, mode, normalize, None)?;
    println!(
        "Exported [{:.3}s -> {:.3}s] ({:?}) -> {} in {:.2}ms",
        start,
        end,
        mode,
        raw_output.display(),
        t0.elapsed().as_secs_f64() * 1000.0
    );
    Ok(())
}

fn run_audio_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut normalize = false;

    for arg in args {
        match arg.as_str() {
            "--normalize" => normalize = true,
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown option for --audio: {flag}").into());
            }
            path_arg => positional.push(PathBuf::from(path_arg)),
        }
    }

    let input_path = positional
        .first()
        .cloned()
        .ok_or("Missing arguments for --audio: snipflow --audio <input> [output.m4a/mp3] [--normalize]")?;
    let output_path = positional.get(1).cloned().unwrap_or_else(|| {
        let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
        let stem = input_path.file_stem().and_then(|s| s.to_str()).unwrap_or("audio");
        parent.join(format!("{stem}_extracted_audio.m4a"))
    });

    extract_audio_stream_with_options(&input_path, None, None, &output_path, None, normalize, None)?;
    log::info!(target: "cli", "Saved audio -> {}", output_path.display());
    println!("Saved audio -> {}", output_path.display());
    Ok(())
}

fn run_cli_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut custom_db: Option<f64> = None;
    let mut min_silence: f64 = 0.5;
    let mut padding_sec: f64 = 0.06;
    let mut mode = CutMode::SmartCopy;
    let mut export_nle = false;
    let mut export_chapters = false;
    let mut normalize = false;
    let mut segments_csv_path: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--db" if i + 1 < args.len() => {
                custom_db = args[i + 1].parse::<f64>().ok();
                i += 2;
            }
            "--min-silence" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<f64>() {
                    if v.is_finite() {
                        min_silence = v.max(0.1);
                    }
                }
                i += 2;
            }
            "--padding" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<f64>() {
                    if v.is_finite() {
                        padding_sec = v.clamp(0.0, 0.5);
                    }
                }
                i += 2;
            }
            "--mode" if i + 1 < args.len() => {
                mode = parse_cut_mode_arg(&args[i + 1]);
                i += 2;
            }
            "--segments" => {
                if i + 1 >= args.len() {
                    return Err("Missing CSV file path for --segments".into());
                }
                segments_csv_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--nle" => {
                export_nle = true;
                i += 1;
            }
            "--chapters" => {
                export_chapters = true;
                i += 1;
            }
            "--normalize" => {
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

    let video_path = positional
        .first()
        .cloned()
        .ok_or("Missing input file path for --cli")?;
    let output_path = positional.get(1).cloned().unwrap_or_else(|| {
        let ext = video_path
            .extension()
            .and_then(|e| e.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("mp4");
        if snipflow::is_audio_only_ext(ext) {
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

    let active_segments = if let Some(csv_path) = segments_csv_path {
        let raw_csv = std::fs::read_to_string(&csv_path).map_err(|e| {
            format!("Failed to read segments CSV '{}': {e}", csv_path.display())
        })?;
        let parsed = parse_segments_csv_str(&raw_csv, duration);
        if parsed.is_empty() {
            return Err(format!(
                "No valid segment ranges parsed from CSV '{}'",
                csv_path.display()
            )
            .into());
        }
        println!(
            "Loaded {} segments from CSV ({})",
            parsed.len(),
            csv_path.display()
        );
        parsed
    } else {
        let threshold_db = match custom_db {
            Some(db) => {
                println!("Audio threshold (manual): {:.1}dB", db);
                db
            }
            None => {
                let profile = probe_audio_volume(&video_path, None)?;
                println!(
                    "Audio profile: mean {:.1}dB, max {:.1}dB -> threshold {:.1}dB",
                    profile.mean_volume_db, profile.max_volume_db, profile.recommended_silence_db
                );
                profile.recommended_silence_db
            }
        };

        let t1 = Instant::now();
        let silence_intervals = detect_silence(&video_path, threshold_db, min_silence)?;
        println!(
            "Silences: {} ({:.2}ms)",
            silence_intervals.len(),
            t1.elapsed().as_secs_f64() * 1000.0
        );

        if silence_intervals.is_empty() {
            vec![(0.0, duration)]
        } else {
            invert_silence_with_padding_and_filter(&silence_intervals, duration, padding_sec, 0.2)
        }
    };
    let t2 = Instant::now();

    let out_dir = output_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if (export_nle || export_chapters) && !active_segments.is_empty() {
        std::fs::create_dir_all(out_dir)?;
    }
    if export_nle && !active_segments.is_empty() {
        export_cli_nle(&video_path, &active_segments, duration, out_dir);
    }
    if export_chapters && !active_segments.is_empty() {
        export_cli_chapters(&video_path, &active_segments, out_dir);
    }

    if active_segments.len() > 1 {
        println!(
            "Merging {} segments ({:?}) -> {}",
            active_segments.len(),
            mode,
            output_path.display()
        );
        log::info!(
            target: "cli",
            "CLI merging {} segments ({:?}) -> {}",
            active_segments.len(),
            mode,
            output_path.display()
        );
        seamless_merge_with_options(
            &video_path,
            &active_segments,
            &output_path,
            mode,
            normalize,
            None,
            |_, _| {},
        )?;
    } else {
        let (cut_start, cut_end) = active_segments
            .first()
            .copied()
            .unwrap_or((0.0, duration));
        println!(
            "Exporting [{:.3}s -> {:.3}s] ({:?}) -> {}",
            cut_start,
            cut_end,
            mode,
            output_path.display()
        );
        log::info!(
            target: "cli",
            "CLI exporting [{:.3}s -> {:.3}s] ({:?}) -> {}",
            cut_start,
            cut_end,
            mode,
            output_path.display()
        );
        lossless_cut_with_options(
            &video_path,
            cut_start,
            cut_end,
            &output_path,
            mode,
            normalize,
            None,
        )?;
    }

    let total_ms = t2.elapsed().as_secs_f64() * 1000.0;
    log::info!(target: "cli", "CLI finished in {:.2}ms", total_ms);
    println!("Done in {:.2}ms", total_ms);

    Ok(())
}

fn run_batch_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mut input_targets: Vec<PathBuf> = Vec::new();
    let mut out_dir: Option<PathBuf> = None;
    let mut custom_db: Option<f64> = None;
    let mut min_silence: f64 = 0.5;
    let mut padding_sec: f64 = 0.06;
    let mut mode = CutMode::SmartCopy;
    let mut export_nle = false;
    let mut export_chapters = false;
    let mut normalize = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--out-dir" if i + 1 < args.len() => {
                out_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--db" if i + 1 < args.len() => {
                custom_db = args[i + 1].parse::<f64>().ok();
                i += 2;
            }
            "--min-silence" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<f64>() {
                    if v.is_finite() {
                        min_silence = v.max(0.1);
                    }
                }
                i += 2;
            }
            "--padding" if i + 1 < args.len() => {
                if let Ok(v) = args[i + 1].parse::<f64>() {
                    if v.is_finite() {
                        padding_sec = v.clamp(0.0, 0.5);
                    }
                }
                i += 2;
            }
            "--mode" if i + 1 < args.len() => {
                mode = parse_cut_mode_arg(&args[i + 1]);
                i += 2;
            }
            "--nle" => {
                export_nle = true;
                i += 1;
            }
            "--chapters" => {
                export_chapters = true;
                i += 1;
            }
            "--normalize" => {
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

        let threshold_db = match custom_db {
            Some(db) => db,
            None => probe_audio_volume(video_path, None)
                .map(|p| p.recommended_silence_db)
                .unwrap_or(-30.0),
        };

        let silences = detect_silence(video_path, threshold_db, min_silence).unwrap_or_default();
        let active = if silences.is_empty() {
            vec![(0.0, duration)]
        } else {
            invert_silence_with_padding_and_filter(&silences, duration, padding_sec, 0.2)
        };

        let stem = video_path.file_stem().unwrap_or_default().to_string_lossy();
        let ext = video_path.extension().unwrap_or_default().to_string_lossy();
        let ext_str = if ext.is_empty() { "mp4" } else { &ext };

        let target_dir = match &out_dir {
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

        if export_nle {
            export_cli_nle(video_path, &active, duration, &target_dir);
        }
        if export_chapters {
            export_cli_chapters(video_path, &active, &target_dir);
        }

        let res = seamless_merge_with_options(
            video_path,
            &active,
            &out_file,
            mode,
            normalize,
            None,
            |_, _| {},
        );
        match res {
            Ok(()) => {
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

fn main() {
    snipflow::init_logging();
    let args: Vec<String> = env::args().collect();

    log::info!(
        target: "app",
        "SnipFlow v{} started ({}, {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        if args.len() > 1 { "cli" } else { "gui" }
    );

    let mut initial_gui_file: Option<String> = None;

    if args.len() > 1 {
        #[cfg(target_os = "windows")]
        attach_parent_console();

        match args[1].as_str() {
            "--help" | "-h" => {
                print_cli_help();
                return;
            }
            "--version" | "-V" => {
                println!("snipflow {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "--info" => {
                if let Err(e) = run_info_mode(&args[2..]) {
                    log::error!(target: "cli", "Info inspection failed: {e}");
                    eprintln!("[!] Info failed: {e}");
                    std::process::exit(1);
                }
                return;
            }
            "--cut" => {
                if let Err(e) = run_cut_mode(&args[2..]) {
                    log::error!(target: "cli", "Cut execution failed: {e}");
                    eprintln!("[!] Cut failed: {e}");
                    std::process::exit(1);
                }
                return;
            }
            "--open" => {
                if args.len() < 3 {
                    eprintln!("[!] Missing file path for --open");
                    std::process::exit(1);
                }
                initial_gui_file = Some(args[2].clone());
            }
            "--snapshot" => {
                if args.len() < 4 {
                    eprintln!("[!] Missing arguments for --snapshot: snipflow --snapshot <input> <time> [output]");
                    std::process::exit(1);
                }
                let input_path = PathBuf::from(&args[2]);
                let sec = match parse_time_spec(&args[3]) {
                    Some(s) => s,
                    None => {
                        eprintln!("[!] Invalid timestamp specification: {}", args[3]);
                        std::process::exit(1);
                    }
                };
                let output_path = if args.len() > 4 {
                    PathBuf::from(&args[4])
                } else {
                    let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
                    let stem = input_path.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
                    let sec_str = format!("{:.2}", sec).replace('.', "_");
                    parent.join(format!("{}_snapshot_{}s.jpg", stem, sec_str))
                };
                if let Err(e) = snipflow::extract_frame_snapshot(&input_path, sec, &output_path) {
                    log::error!(target: "cli", "Snapshot failed: {e}");
                    eprintln!("[!] Snapshot extraction failed: {e}");
                    std::process::exit(1);
                }
                log::info!(target: "cli", "Saved snapshot at {:.2}s -> {}", sec, output_path.display());
                println!("Saved snapshot at {:.2}s -> {}", sec, output_path.display());
                return;
            }
            "--audio" => {
                if let Err(e) = run_audio_mode(&args[2..]) {
                    log::error!(target: "cli", "Audio extraction failed: {e}");
                    eprintln!("[!] Audio extraction failed: {e}");
                    std::process::exit(1);
                }
                return;
            }
            "--batch" => {
                if let Err(e) = run_batch_mode(&args[2..]) {
                    log::error!(target: "cli", "Batch execution failed: {e}");
                    eprintln!("[!] Batch execution failed: {e}");
                    std::process::exit(1);
                }
                return;
            }
            "--cli" => {
                if args.len() < 3 {
                    eprintln!("[!] Missing input file path for --cli");
                    print_cli_help();
                    std::process::exit(1);
                }
                if let Err(e) = run_cli_mode(&args[2..]) {
                    log::error!(target: "cli", "CLI execution failed: {e}");
                    eprintln!("[!] Execution failed: {e}");
                    std::process::exit(1);
                }
                return;
            }
            first if args.len() == 2 && is_supported_media_file(Path::new(first)) => {
                initial_gui_file = Some(first.to_string());
            }
            first if is_supported_media_file(Path::new(first)) => {
                if let Err(e) = run_cli_mode(&args[1..]) {
                    log::error!(target: "cli", "Direct file execution failed: {e}");
                    eprintln!("[!] Execution failed: {e}");
                    std::process::exit(1);
                }
                return;
            }
            unknown if unknown.starts_with("--") => {
                eprintln!("[!] Unknown option: {unknown}");
                print_cli_help();
                std::process::exit(1);
            }
            _ => {}
        }
    }

    tauri::Builder::default()
        .manage(commands::media::InitialOpenFile(Mutex::new(initial_gui_file)))
        .invoke_handler(tauri::generate_handler![
            commands::media::check_environment_cmd,
            commands::media::take_initial_file_cmd,
            commands::media::select_video_file_cmd,
            commands::media::select_video_files_cmd,
            commands::media::select_output_directory_cmd,
            commands::media::reveal_in_folder_cmd,
            commands::media::inspect_media_cmd,
            commands::media::calibrate_silence_threshold_cmd,
            commands::media::rescan_silence_cmd,
            commands::media::extract_track_waveform_cmd,
            commands::media::import_segments_csv_cmd,
            commands::media::scan_peak_highlights_cmd,
            commands::cut::lossless_cut_cmd,
            commands::cut::batch_export_segments_cmd,
            commands::cut::export_seamless_merge_cmd,
            commands::cut::batch_queue_files_cmd,
            commands::cut::cancel_export_cmd,
            commands::cut::export_nle_timeline_cmd,
            commands::cut::export_segments_csv_cmd,
            commands::cut::export_frame_snapshot_cmd,
            commands::cut::export_audio_only_cmd,
            commands::logs::get_logs_cmd,
            commands::logs::clear_logs_cmd,
            commands::logs::append_frontend_log_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("Error while running SnipFlow desktop application");
}
