#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use std::env;
use std::path::{Path, PathBuf};
use std::time::Instant;
use snipflow::{
    detect_silence, export_cmx3600_edl, export_fcpxml_with_meta, get_duration, get_keyframes,
    invert_silence_with_padding_and_filter, lossless_cut_with_mode, probe_audio_volume,
    probe_media_summary, seamless_merge_with_mode, CutMode,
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

    let _ = export_cmx3600_edl(video_path, active, edl_fps, &edl_file);
    let _ = export_fcpxml_with_meta(
        video_path,
        active,
        duration,
        width,
        height,
        target_fps,
        &xml_file,
    );
}

fn print_cli_help() {
    println!("SnipFlow v{} - Media clipper and silence remover", env!("CARGO_PKG_VERSION"));
    println!();
    println!("USAGE:");
    println!("  snipflow                                         Launch desktop GUI");
    println!("  snipflow --cli <input> [output] [options]        Trim silences from a single file");
    println!("  snipflow --batch <dir_or_files...> [options]     Batch trim silences");
    println!("  snipflow --snapshot <input> <sec> [output]       Extract frame snapshot");
    println!("  snipflow --audio <input> [output.m4a/mp3]        Extract audio stream");
    println!();
    println!("OPTIONS (--cli / --batch):");
    println!("  --out-dir <dir>       Output directory for --batch exports");
    println!("  --db <float>          Silence threshold in dB (default: auto via volumedetect)");
    println!("  --min-silence <sec>   Minimum silence duration in seconds (default: 0.5)");
    println!("  --padding <sec>       Speech margin kept around cuts in seconds (default: 0.06)");
    println!("  --mode <mode>         Cut mode: copy | smart | exact (default: smart)");
    println!("  --nle                 Also export .edl and .fcpxml timelines");
}

fn run_cli_mode(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut custom_db: Option<f64> = None;
    let mut min_silence: f64 = 0.5;
    let mut padding_sec: f64 = 0.06;
    let mut mode = CutMode::SmartCopy;
    let mut export_nle = false;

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
            "--nle" => {
                export_nle = true;
                i += 1;
            }
            arg if !arg.starts_with("--") => {
                positional.push(PathBuf::from(arg));
                i += 1;
            }
            _ => {
                i += 1;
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

    let active_segments = if silence_intervals.is_empty() {
        vec![(0.0, duration)]
    } else {
        invert_silence_with_padding_and_filter(&silence_intervals, duration, padding_sec, 0.2)
    };
    let t2 = Instant::now();

    if export_nle && !active_segments.is_empty() {
        let out_dir = output_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        export_cli_nle(&video_path, &active_segments, duration, out_dir);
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
        seamless_merge_with_mode(&video_path, &active_segments, &output_path, mode)?;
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
        lossless_cut_with_mode(&video_path, cut_start, cut_end, &output_path, mode)?;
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
            arg if !arg.starts_with("--") => {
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
            _ => {
                i += 1;
            }
        }
    }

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

        let res = seamless_merge_with_mode(video_path, &active, &out_file, mode);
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

    if args.len() > 1 {
        #[cfg(target_os = "windows")]
        attach_parent_console();

        match args[1].as_str() {
            "--help" | "-h" => {
                print_cli_help();
                return;
            }
            "--snapshot" => {
                if args.len() < 4 {
                    eprintln!("[!] Missing arguments for --snapshot: snipflow --snapshot <input> <sec> [output]");
                    std::process::exit(1);
                }
                let input_path = PathBuf::from(&args[2]);
                let sec = match args[3].parse::<f64>() {
                    Ok(s) => s,
                    Err(e) => {
                        eprintln!("[!] Invalid timestamp seconds: {e}");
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
                if args.len() < 3 {
                    eprintln!("[!] Missing arguments for --audio: snipflow --audio <input> [output.m4a/mp3]");
                    std::process::exit(1);
                }
                let input_path = PathBuf::from(&args[2]);
                let output_path = if args.len() > 3 {
                    PathBuf::from(&args[3])
                } else {
                    let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
                    let stem = input_path.file_stem().and_then(|s| s.to_str()).unwrap_or("audio");
                    parent.join(format!("{}_extracted_audio.m4a", stem))
                };
                if let Err(e) = snipflow::extract_audio_stream(&input_path, None, None, &output_path, None) {
                    log::error!(target: "cli", "Audio extraction failed: {e}");
                    eprintln!("[!] Audio extraction failed: {e}");
                    std::process::exit(1);
                }
                log::info!(target: "cli", "Saved audio -> {}", output_path.display());
                println!("Saved audio -> {}", output_path.display());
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
            first if is_supported_media_file(Path::new(first)) => {
                if let Err(e) = run_cli_mode(&args[1..]) {
                    log::error!(target: "cli", "Direct file execution failed: {e}");
                    eprintln!("[!] Execution failed: {e}");
                    std::process::exit(1);
                }
                return;
            }
            _ => {}
        }
    }

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::media::check_environment_cmd,
            commands::media::select_video_file_cmd,
            commands::media::select_video_files_cmd,
            commands::media::select_output_directory_cmd,
            commands::media::reveal_in_folder_cmd,
            commands::media::inspect_media_cmd,
            commands::media::calibrate_silence_threshold_cmd,
            commands::media::rescan_silence_cmd,
            commands::media::extract_track_waveform_cmd,
            commands::media::scan_peak_highlights_cmd,
            commands::cut::lossless_cut_cmd,
            commands::cut::batch_export_segments_cmd,
            commands::cut::export_seamless_merge_cmd,
            commands::cut::batch_queue_files_cmd,
            commands::cut::cancel_export_cmd,
            commands::cut::export_nle_timeline_cmd,
            commands::cut::export_frame_snapshot_cmd,
            commands::cut::export_audio_only_cmd,
            commands::logs::get_logs_cmd,
            commands::logs::clear_logs_cmd,
            commands::logs::append_frontend_log_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("Error while running SnipFlow desktop application");
}
