use std::path::PathBuf;
use std::sync::Mutex;
use serde::Serialize;
use tauri::{command, State};
use snipflow::{
    detect_peak_highlights, detect_silence_track, detect_silence_track_with_duration,
    find_binary, generate_waveform_peaks, get_audio_streams, get_internal_bin_dir, get_keyframes,
    invert_silence_with_padding_and_filter, parse_segments_csv_str, probe_audio_volume,
    probe_media_summary, AudioStreamInfo, AudioVolumeProfile, MediaContainerValidation,
};

pub struct InitialOpenFile(pub Mutex<Option<String>>);

#[command]
pub fn take_initial_file_cmd(state: State<'_, InitialOpenFile>) -> Option<String> {
    state.0.lock().ok().and_then(|mut guard| guard.take())
}

#[derive(Serialize, Clone, Debug)]
pub struct EnvironmentStatus {
    pub ffmpeg_available: bool,
    pub ffprobe_available: bool,
    pub ffmpeg_path: Option<String>,
    pub ffprobe_path: Option<String>,
    pub internal_bin_dir: String,
    pub install_hint: Option<String>,
}

fn detect_ffmpeg_install_hint() -> String {
    #[cfg(target_os = "windows")]
    {
        "winget install Gyan.FFmpeg".to_string()
    }
    #[cfg(target_os = "macos")]
    {
        "brew install ffmpeg".to_string()
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(content) = std::fs::read_to_string("/etc/os-release") {
            for line in content.lines() {
                if let Some(val) = line.strip_prefix("ID=") {
                    let id = val.trim_matches('"').trim_matches('\'').to_ascii_lowercase();
                    match id.as_str() {
                        "alpine" => return "apk add ffmpeg".to_string(),
                        "debian" | "ubuntu" | "linuxmint" | "pop" => {
                            return "sudo apt-get install -y ffmpeg".to_string()
                        }
                        "arch" | "manjaro" => return "sudo pacman -S ffmpeg".to_string(),
                        "fedora" | "rhel" | "centos" => return "sudo dnf install -y ffmpeg".to_string(),
                        _ => {}
                    }
                }
            }
        }
        "sudo apt-get install -y ffmpeg".to_string()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        "Install ffmpeg via system package manager".to_string()
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct MediaInspection {
    pub path: String,
    pub duration: f64,
    pub keyframes: Vec<f64>,
    pub silence_intervals: Vec<(f64, f64)>,
    pub active_segments: Vec<(f64, f64)>,
    pub audio_tracks: Vec<AudioStreamInfo>,
    pub peak_highlights: Vec<f64>,
    pub waveform_peaks: Vec<f32>,
    pub validation: MediaContainerValidation,
}

#[command]
pub async fn select_video_file_cmd() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        let file = rfd::FileDialog::new()
            .add_filter(
                "Media Files",
                &[
                    "mp4", "mkv", "mov", "webm", "avi", "flv", "ts", "m4v", "mp3", "wav", "m4a",
                    "flac", "ogg", "aac",
                ],
            )
            .set_title("Select Media File")
            .pick_file();

        Ok(file.map(|p| p.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("Native dialog error: {e}"))?
}

#[command]
pub async fn select_video_files_cmd() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(|| {
        let files = rfd::FileDialog::new()
            .add_filter(
                "Media Files",
                &[
                    "mp4", "mkv", "mov", "webm", "avi", "flv", "ts", "m4v", "mp3", "wav", "m4a",
                    "flac", "ogg", "aac",
                ],
            )
            .set_title("Select Media Files")
            .pick_files();

        Ok(files
            .unwrap_or_default()
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect())
    })
    .await
    .map_err(|e| format!("Native dialog error: {e}"))?
}

#[command]
pub async fn select_output_directory_cmd() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        let dir = rfd::FileDialog::new()
            .set_title("Select Output Folder")
            .pick_folder();

        Ok(dir.map(|p| p.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("Native dialog error: {e}"))?
}

#[command]
pub async fn reveal_in_folder_cmd(target_path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let raw_path = PathBuf::from(&target_path);
        let resolved = if raw_path.exists() {
            raw_path
        } else if let Some(parent) = raw_path.parent().filter(|p| p.exists()) {
            parent.to_path_buf()
        } else {
            log::warn!(target: "media", "Reveal path missing: {target_path}");
            return Err(format!("Path does not exist: {target_path}"));
        };
        log::info!(target: "media", "Revealing path in folder: {}", resolved.display());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let raw_str = resolved.to_string_lossy();
            let clean = raw_str.strip_prefix(r"\\?\").unwrap_or(&raw_str);
            let mut cmd = std::process::Command::new("explorer.exe");
            if resolved.is_dir() {
                cmd.arg(clean);
            } else {
                let sanitized = clean.replace('"', "");
                cmd.raw_arg(format!("/select,\"{sanitized}\""));
            }
            cmd.spawn()
                .map_err(|e| format!("Failed to open Explorer: {e}"))?;
            Ok(())
        }

        #[cfg(target_os = "macos")]
        {
            let mut cmd = std::process::Command::new("open");
            if !resolved.is_dir() {
                cmd.arg("-R");
            }
            cmd.arg(&resolved);
            cmd.spawn()
                .map_err(|e| format!("Failed to open Finder: {e}"))?;
            Ok(())
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let folder = if resolved.is_dir() {
                resolved
            } else {
                resolved
                    .parent()
                    .unwrap_or_else(|| std::path::Path::new("."))
                    .to_path_buf()
            };
            std::process::Command::new("xdg-open")
                .arg(&folder)
                .spawn()
                .map_err(|e| format!("Failed to open file manager: {e}"))?;
            Ok(())
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
        {
            let _ = resolved;
            Err("Revealing folders is not supported on this platform".to_string())
        }
    })
    .await
    .map_err(|e| format!("Reveal folder task failed: {e}"))?
}

#[command]
pub fn check_environment_cmd() -> EnvironmentStatus {
    let ffmpeg = find_binary("ffmpeg").ok();
    let ffprobe = find_binary("ffprobe").ok();
    let internal_bin = get_internal_bin_dir();

    let missing = ffmpeg.is_none() || ffprobe.is_none();
    if missing {
        log::warn!(
            target: "media",
            "Environment check: ffmpeg_available={}, ffprobe_available={}",
            ffmpeg.is_some(),
            ffprobe.is_some()
        );
    } else {
        log::info!(
            target: "media",
            "Environment ready: ffmpeg={}, ffprobe={}",
            ffmpeg.as_ref().map(|p| p.display().to_string()).unwrap_or_default(),
            ffprobe.as_ref().map(|p| p.display().to_string()).unwrap_or_default()
        );
    }
    let install_hint = if missing {
        Some(detect_ffmpeg_install_hint())
    } else {
        None
    };

    EnvironmentStatus {
        ffmpeg_available: ffmpeg.is_some(),
        ffprobe_available: ffprobe.is_some(),
        ffmpeg_path: ffmpeg.map(|p| p.to_string_lossy().to_string()),
        ffprobe_path: ffprobe.map(|p| p.to_string_lossy().to_string()),
        internal_bin_dir: internal_bin.to_string_lossy().to_string(),
        install_hint,
    }
}

#[command]
pub async fn inspect_media_cmd(
    file_path: String,
    noise_db: Option<f64>,
    min_silence_duration: Option<f64>,
    track_index: Option<usize>,
    padding_sec: Option<f64>,
) -> Result<MediaInspection, String> {
    tokio::task::spawn_blocking(move || {
        let t0 = std::time::Instant::now();
        log::info!(target: "media", "Inspecting media: {file_path}");
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            log::error!(target: "media", "File does not exist: {file_path}");
            return Err(format!("File does not exist: {file_path}"));
        }

        // Single-pass ffprobe validation and audio track discovery
        let (validation, audio_tracks) = probe_media_summary(&path).map_err(|e| {
            log::error!(target: "media", "Probe failed for {file_path}: {e}");
            e.to_string()
        })?;
        if !validation.is_valid {
            let msg = validation.error_message.unwrap_or_else(|| "Invalid media container".to_string());
            log::error!(target: "media", "Invalid container {file_path}: {msg}");
            return Err(msg);
        }

        let probed_duration = validation.duration;
        let has_video = validation.has_video;
        let has_audio = !audio_tracks.is_empty();
        let effective_track = if has_audio {
            Some(track_index.filter(|&i| i < audio_tracks.len()).unwrap_or(0))
        } else {
            None
        };
        let known_dur_arg = (probed_duration.is_finite() && probed_duration > 0.0)
            .then_some(probed_duration);
        let db = noise_db.unwrap_or(-30.0);
        let min_dur = min_silence_duration.unwrap_or(0.5);

        // Run fast read-only analysis passes concurrently; heavy highlight decoding runs asynchronously afterwards
        let (keyframes, silence_intervals, waveform_peaks) = std::thread::scope(|s| {
            let kf_handle = s.spawn(|| {
                if has_video {
                    get_keyframes(&path).unwrap_or_default()
                } else {
                    Vec::new()
                }
            });
            let sil_handle = s.spawn(|| {
                if has_audio {
                    detect_silence_track_with_duration(
                        &path,
                        db,
                        min_dur,
                        effective_track,
                        known_dur_arg,
                    )
                    .unwrap_or_default()
                } else {
                    Vec::new()
                }
            });
            let wave_handle = s.spawn(|| {
                if has_audio {
                    generate_waveform_peaks(&path, 1200, effective_track).unwrap_or_default()
                } else {
                    Vec::new()
                }
            });

            (
                kf_handle.join().unwrap_or_default(),
                sil_handle.join().unwrap_or_default(),
                wave_handle.join().unwrap_or_default(),
            )
        });

        let peak_highlights = Vec::new();

        // Fallback duration if MKV/TS header lacked format/stream duration
        let duration = if probed_duration > 0.0 {
            probed_duration
        } else {
            keyframes.last().copied().unwrap_or(60.0) + 1.0
        };

        let pad_sec = padding_sec
            .filter(|p| p.is_finite())
            .unwrap_or(0.06)
            .clamp(0.0, 0.5);

        let active_segments = if !silence_intervals.is_empty() {
            invert_silence_with_padding_and_filter(&silence_intervals, duration, pad_sec, 0.2)
        } else {
            vec![(0.0, duration)]
        };

        log::info!(
            target: "media",
            "Inspected {file_path} in {:.1}ms (dur={:.2}s, keyframes={}, silences={}, tracks={})",
            t0.elapsed().as_secs_f64() * 1000.0,
            duration,
            keyframes.len(),
            silence_intervals.len(),
            audio_tracks.len()
        );

        Ok(MediaInspection {
            path: file_path,
            duration,
            keyframes,
            silence_intervals,
            active_segments,
            audio_tracks,
            peak_highlights,
            waveform_peaks,
            validation,
        })
    })
    .await
    .map_err(|e| format!("Task execution failed: {e}"))?
}

#[command]
pub async fn calibrate_silence_threshold_cmd(
    file_path: String,
    track_index: Option<usize>,
) -> Result<AudioVolumeProfile, String> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(&file_path);
        match probe_audio_volume(&path, track_index) {
            Ok(profile) => {
                log::info!(
                    target: "media",
                    "Calibrated noise floor: mean={:.1}dB max={:.1}dB recommended={:.1}dB",
                    profile.mean_volume_db,
                    profile.max_volume_db,
                    profile.recommended_silence_db
                );
                Ok(profile)
            }
            Err(e) => {
                log::error!(target: "media", "Audio calibration failed for {file_path}: {e}");
                Err(e.to_string())
            }
        }
    })
    .await
    .map_err(|e| format!("Audio calibration failed: {e}"))?
}

#[command]
pub async fn rescan_silence_cmd(
    file_path: String,
    noise_db: f64,
    min_silence_duration: f64,
    track_index: Option<usize>,
    known_duration: Option<f64>,
) -> Result<Vec<(f64, f64)>, String> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            return Err(format!("File does not exist: {file_path}"));
        }
        if let Some(dur) = known_duration.filter(|d| d.is_finite() && *d > 0.0) {
            return detect_silence_track_with_duration(
                &path,
                noise_db,
                min_silence_duration,
                track_index,
                Some(dur),
            )
            .map_err(|e| e.to_string());
        }
        let audio_tracks = get_audio_streams(&path).unwrap_or_default();
        if audio_tracks.is_empty() {
            return Ok(Vec::new());
        }
        detect_silence_track(&path, noise_db, min_silence_duration, track_index).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Silence rescan failed: {e}"))?
}

#[command]
pub async fn extract_track_waveform_cmd(
    file_path: String,
    track_index: Option<usize>,
) -> Result<Vec<f32>, String> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            return Err(format!("File does not exist: {file_path}"));
        }
        generate_waveform_peaks(&path, 1200, track_index).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Waveform extraction failed: {e}"))?
}

#[command]
pub async fn import_segments_csv_cmd(
    max_duration: f64,
) -> Result<Option<Vec<(f64, f64)>>, String> {
    tokio::task::spawn_blocking(move || {
        let file = rfd::FileDialog::new()
            .add_filter("Segment CSV", &["csv", "txt"])
            .set_title("Import Cut Segments CSV")
            .pick_file();

        let Some(path) = file else {
            return Ok(None);
        };

        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read CSV file: {e}"))?;
        let segments = parse_segments_csv_str(&content, max_duration);
        if segments.is_empty() {
            return Err("No valid segments found in selected CSV file.".to_string());
        }
        log::info!(
            target: "media",
            "Imported {} segments from CSV: {}",
            segments.len(),
            path.display()
        );
        Ok(Some(segments))
    })
    .await
    .map_err(|e| format!("CSV import failed: {e}"))?
}

#[command]
pub async fn scan_peak_highlights_cmd(
    file_path: String,
    threshold_lufs: Option<f64>,
) -> Result<Vec<f64>, String> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            return Err(format!("File does not exist: {file_path}"));
        }
        detect_peak_highlights(&path, threshold_lufs.unwrap_or(-14.0)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Highlight scan failed: {e}"))?
}
