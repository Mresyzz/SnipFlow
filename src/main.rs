#![cfg_attr(all(not(debug_assertions), feature = "gui"), windows_subsystem = "windows")]

#[cfg(feature = "gui")]
mod commands;

use std::env;
#[cfg(feature = "gui")]
use std::sync::Mutex;
use snipflow::cli::{dispatch_cli, CliOutcome};
#[cfg(not(feature = "gui"))]
use snipflow::cli::print_cli_help;

#[cfg(all(target_os = "windows", feature = "gui"))]
fn attach_parent_console() {
    extern "system" {
        fn AttachConsole(dwProcessId: u32) -> i32;
    }
    unsafe {
        let _ = AttachConsole(0xFFFF_FFFF);
    }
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

    let initial_gui_file: Option<String> = if args.len() > 1 {
        #[cfg(all(target_os = "windows", feature = "gui"))]
        attach_parent_console();

        match dispatch_cli(&args[1..], "snipflow") {
            Ok(CliOutcome::Handled) => return,
            Ok(CliOutcome::OpenGui(file)) => file,
            Err(e) => {
                log::error!(target: "cli", "CLI execution failed: {e}");
                eprintln!("[!] {e}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };

    #[cfg(feature = "gui")]
    {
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
                commands::media::generate_proxy_preview_cmd,
                commands::media::cancel_proxy_preview_cmd,
                commands::media::check_whisper_status_cmd,
                commands::media::import_transcript_file_cmd,
                commands::media::parse_transcript_text_cmd,
                commands::media::select_whisper_model_cmd,
                commands::media::transcribe_media_whisper_cmd,
                commands::media::cancel_transcribe_cmd,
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

    #[cfg(not(feature = "gui"))]
    {
        if let Some(path) = initial_gui_file {
            eprintln!(
                "[!] This build has GUI support disabled. Use '--cli \"{path}\"' or rebuild with --features gui."
            );
            std::process::exit(1);
        }
        print_cli_help("snipflow");
    }
}
