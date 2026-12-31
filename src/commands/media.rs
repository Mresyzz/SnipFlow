use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use serde::Serialize;
use tauri::{command, AppHandle, Manager, State};
use snipflow::{
    analyze_audio_track_single_pass, compute_adaptive_waveform_bins,
    detect_peak_highlights_cancellable, detect_silence_track_with_duration_cancellable,
    detect_whisper_status, find_binary, generate_proxy_preview_cancellable,
    generate_waveform_peaks_cancellable, get_audio_streams, get_duration, get_internal_bin_dir,
    get_keyframes_cancellable, invert_silence_with_padding_and_filter, is_supported_media_file,
    load_transcript_file, parse_segments_csv_str, parse_transcript_str,
    probe_audio_volume_cancellable, probe_media_summary, transcribe_with_whisper_cancellable,
    AudioStreamInfo, AudioVolumeProfile, MediaContainerValidation, ProxyPreviewResult,
    SnipFlowError, TranscriptDocument, WhisperOptions, WhisperStatus,
};

const ANALYSIS_CANCELLED_ERR: &str = "ANALYSIS_CANCELLED";

#[derive(Clone, Copy)]
enum AnalysisSlot {
    Inspect,
    Rescan,
    Highlight,
    Calibrate,
    Waveform,
    Proxy,
    Transcribe,
}

#[derive(Default)]
struct AnalysisSlots {
    inspect: Option<Arc<AtomicBool>>,
    rescan: Option<Arc<AtomicBool>>,
    highlight: Option<Arc<AtomicBool>>,
    calibrate: Option<Arc<AtomicBool>>,
    waveform: Option<Arc<AtomicBool>>,
    proxy: Option<Arc<AtomicBool>>,
    transcribe: Option<Arc<AtomicBool>>,
}

impl AnalysisSlots {
    fn slot_mut(&mut self, slot: AnalysisSlot) -> &mut Option<Arc<AtomicBool>> {
        match slot {
            AnalysisSlot::Inspect => &mut self.inspect,
            AnalysisSlot::Rescan => &mut self.rescan,
            AnalysisSlot::Highlight => &mut self.highlight,
            AnalysisSlot::Calibrate => &mut self.calibrate,
            AnalysisSlot::Waveform => &mut self.waveform,
            AnalysisSlot::Proxy => &mut self.proxy,
            AnalysisSlot::Transcribe => &mut self.transcribe,
        }
    }

    fn cancel_slot(&mut self, slot: AnalysisSlot) {
        if let Some(prev) = self.slot_mut(slot).take() {
            prev.store(true, Ordering::SeqCst);
        }
    }
}

static ANALYSIS_SLOTS: OnceLock<Mutex<AnalysisSlots>> = OnceLock::new();

fn analysis_slots() -> &'static Mutex<AnalysisSlots> {
    ANALYSIS_SLOTS.get_or_init(|| Mutex::new(AnalysisSlots::default()))
}

struct AnalysisGuard {
    slot: AnalysisSlot,
    token: Arc<AtomicBool>,
}

impl AnalysisGuard {
    fn token(&self) -> &AtomicBool {
        &self.token
    }
}

impl Drop for AnalysisGuard {
    fn drop(&mut self) {
        let mut guard = analysis_slots().lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.slot_mut(self.slot);
        if entry
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &self.token))
        {
            *entry = None;
        }
    }
}

fn begin_analysis_task(slot: AnalysisSlot) -> AnalysisGuard {
    let mut guard = analysis_slots().lock().unwrap_or_else(|e| e.into_inner());
    guard.cancel_slot(slot);
    let token = Arc::new(AtomicBool::new(false));
    *guard.slot_mut(slot) = Some(Arc::clone(&token));
    AnalysisGuard { slot, token }
}

fn begin_inspect_task() -> AnalysisGuard {
    let mut guard = analysis_slots().lock().unwrap_or_else(|e| e.into_inner());
    for slot in [
        AnalysisSlot::Inspect,
        AnalysisSlot::Rescan,
        AnalysisSlot::Highlight,
        AnalysisSlot::Calibrate,
        AnalysisSlot::Waveform,
        AnalysisSlot::Proxy,
        AnalysisSlot::Transcribe,
    ] {
        guard.cancel_slot(slot);
    }
    let token = Arc::new(AtomicBool::new(false));
    guard.inspect = Some(Arc::clone(&token));
    AnalysisGuard {
        slot: AnalysisSlot::Inspect,
        token,
    }
}

fn format_analysis_error(err: SnipFlowError) -> String {
    if matches!(err, SnipFlowError::Cancelled) {
        ANALYSIS_CANCELLED_ERR.to_string()
    } else {
        err.to_string()
    }
}

pub struct InitialOpenFile(pub Mutex<Option<String>>);

fn allow_asset_file(app: &AppHandle, path: &Path) {
    let scope = app.asset_protocol_scope();
    let _ = scope.allow_file(path);
    if let Ok(canon) = path.canonicalize() {
        let _ = scope.allow_file(&canon);
    }
}

#[command]
pub fn take_initial_file_cmd(app: AppHandle, state: State<'_, InitialOpenFile>) -> Option<String> {
    let picked = state.0.lock().ok().and_then(|mut guard| guard.take());
    if let Some(ref raw) = picked {
        let p = PathBuf::from(raw);
        if p.is_file() && is_supported_media_file(&p) {
            allow_asset_file(&app, &p);
        }
    }
    picked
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume_profile: Option<AudioVolumeProfile>,
    pub validation: MediaContainerValidation,
}

#[command]
pub async fn select_video_file_cmd(app: AppHandle) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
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

        if let Some(ref path) = file {
            if is_supported_media_file(path) {
                allow_asset_file(&app, path);
            }
        }

        Ok(file.map(|p| p.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("Native dialog error: {e}"))?
}

#[command]
pub async fn select_video_files_cmd(app: AppHandle) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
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

        let paths = files.unwrap_or_default();
        for path in &paths {
            if is_supported_media_file(path) {
                allow_asset_file(&app, path);
            }
        }

        Ok(paths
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
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::ptr;

            #[link(name = "ole32")]
            extern "system" {
                fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
                fn CoUninitialize();
            }

            #[link(name = "shell32")]
            extern "system" {
                fn ILCreateFromPathW(psz_path: *const u16) -> *mut c_void;
                fn SHOpenFolderAndSelectItems(
                    pidl_folder: *const c_void,
                    cidl: u32,
                    apidl: *const *const c_void,
                    dw_flags: u32,
                ) -> i32;
                fn ILFree(pidl: *mut c_void);
            }

            const COINIT_APARTMENTTHREADED: u32 = 0x2;
            let raw_str = resolved.to_string_lossy();
            let clean = raw_str.strip_prefix(r"\\?\").unwrap_or(&raw_str);
            let clean_path = Path::new(clean);

            if resolved.is_dir() {
                std::process::Command::new("explorer.exe")
                    .arg(clean_path)
                    .spawn()
                    .map_err(|e| format!("Failed to open Explorer: {e}"))?;
                return Ok(());
            }

            let wide: Vec<u16> = std::ffi::OsStr::new(clean)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            let selected_ok = unsafe {
                let hr_init = CoInitializeEx(ptr::null_mut(), COINIT_APARTMENTTHREADED);
                let should_uninit = hr_init == 0 || hr_init == 1;
                let pidl = ILCreateFromPathW(wide.as_ptr());
                let ok = if !pidl.is_null() {
                    let hr = SHOpenFolderAndSelectItems(pidl, 0, ptr::null(), 0);
                    ILFree(pidl);
                    hr >= 0
                } else {
                    false
                };
                if should_uninit {
                    CoUninitialize();
                }
                ok
            };

            if !selected_ok {
                let fallback_dir = clean_path.parent().unwrap_or_else(|| Path::new("."));
                std::process::Command::new("explorer.exe")
                    .arg(fallback_dir)
                    .spawn()
                    .map_err(|e| format!("Failed to open Explorer: {e}"))?;
            }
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
    app: AppHandle,
    file_path: String,
    noise_db: Option<f64>,
    min_silence_duration: Option<f64>,
    track_index: Option<usize>,
    padding_sec: Option<f64>,
) -> Result<MediaInspection, String> {
    let inspect_guard = begin_inspect_task();

    tokio::task::spawn_blocking(move || {
        let _guard = inspect_guard;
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
        if _guard.token().load(Ordering::Relaxed) {
            return Err(ANALYSIS_CANCELLED_ERR.to_string());
        }
        allow_asset_file(&app, &path);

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
        let cancel = _guard.token();

        // Run keyframe probing and single-pass audio analysis (silence + waveform + volumedetect) concurrently
        let (keyframes_res, audio_analysis_res) = std::thread::scope(|s| {
            let kf_handle = s.spawn(|| {
                if has_video {
                    get_keyframes_cancellable(&path, Some(cancel))
                } else {
                    Ok(Vec::new())
                }
            });
            let audio_handle = s.spawn(|| {
                if has_audio {
                    let bins = compute_adaptive_waveform_bins(probed_duration);
                    analyze_audio_track_single_pass(
                        &path,
                        db,
                        min_dur,
                        bins,
                        effective_track,
                        known_dur_arg,
                        Some(cancel),
                    )
                } else {
                    Ok(snipflow::SinglePassAudioAnalysis {
                        silence_intervals: Vec::new(),
                        waveform_peaks: Vec::new(),
                        volume_profile: None,
                    })
                }
            });

            (
                kf_handle.join().unwrap_or_else(|_| Ok(Vec::new())),
                audio_handle.join().unwrap_or_else(|_| {
                    Ok(snipflow::SinglePassAudioAnalysis {
                        silence_intervals: Vec::new(),
                        waveform_peaks: Vec::new(),
                        volume_profile: None,
                    })
                }),
            )
        });

        if matches!(keyframes_res, Err(SnipFlowError::Cancelled))
            || matches!(audio_analysis_res, Err(SnipFlowError::Cancelled))
            || cancel.load(Ordering::Relaxed)
        {
            return Err(ANALYSIS_CANCELLED_ERR.to_string());
        }

        let keyframes = keyframes_res.unwrap_or_default();
        let (silence_intervals, waveform_peaks, volume_profile) = match audio_analysis_res {
            Ok(a) => (a.silence_intervals, a.waveform_peaks, a.volume_profile),
            Err(e) => {
                log::warn!(target: "media", "Single-pass audio analysis failed for {file_path}: {e}");
                (Vec::new(), Vec::new(), None)
            }
        };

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
            volume_profile,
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
    let cal_guard = begin_analysis_task(AnalysisSlot::Calibrate);

    tokio::task::spawn_blocking(move || {
        let _guard = cal_guard;
        let path = PathBuf::from(&file_path);
        match probe_audio_volume_cancellable(&path, track_index, Some(_guard.token())) {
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
                if !matches!(e, SnipFlowError::Cancelled) {
                    log::error!(target: "media", "Audio calibration failed for {file_path}: {e}");
                }
                Err(format_analysis_error(e))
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
    let rescan_guard = begin_analysis_task(AnalysisSlot::Rescan);

    tokio::task::spawn_blocking(move || {
        let _guard = rescan_guard;
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            return Err(format!("File does not exist: {file_path}"));
        }
        let dur_opt = known_duration.filter(|d| d.is_finite() && *d > 0.0);
        if dur_opt.is_none() {
            let audio_tracks = get_audio_streams(&path).unwrap_or_default();
            if audio_tracks.is_empty() {
                return Ok(Vec::new());
            }
        }
        detect_silence_track_with_duration_cancellable(
            &path,
            noise_db,
            min_silence_duration,
            track_index,
            dur_opt,
            Some(_guard.token()),
        )
        .map_err(format_analysis_error)
    })
    .await
    .map_err(|e| format!("Silence rescan failed: {e}"))?
}

#[command]
pub async fn extract_track_waveform_cmd(
    file_path: String,
    track_index: Option<usize>,
    known_duration: Option<f64>,
) -> Result<Vec<f32>, String> {
    let wave_guard = begin_analysis_task(AnalysisSlot::Waveform);

    tokio::task::spawn_blocking(move || {
        let _guard = wave_guard;
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            return Err(format!("File does not exist: {file_path}"));
        }
        let duration_sec = known_duration
            .filter(|d| d.is_finite() && *d > 0.0)
            .or_else(|| get_duration(&path).ok())
            .unwrap_or(0.0);
        let bins = compute_adaptive_waveform_bins(duration_sec);
        generate_waveform_peaks_cancellable(&path, bins, track_index, Some(_guard.token()))
            .map_err(format_analysis_error)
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
    let hl_guard = begin_analysis_task(AnalysisSlot::Highlight);

    tokio::task::spawn_blocking(move || {
        let _guard = hl_guard;
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            return Err(format!("File does not exist: {file_path}"));
        }
        detect_peak_highlights_cancellable(&path, threshold_lufs.unwrap_or(-14.0), Some(_guard.token()))
            .map_err(format_analysis_error)
    })
    .await
    .map_err(|e| format!("Highlight scan failed: {e}"))?
}

#[command]
pub async fn generate_proxy_preview_cmd(
    app: AppHandle,
    file_path: String,
    track_index: Option<usize>,
) -> Result<ProxyPreviewResult, String> {
    let proxy_guard = begin_analysis_task(AnalysisSlot::Proxy);

    tokio::task::spawn_blocking(move || {
        let _guard = proxy_guard;
        let path = PathBuf::from(&file_path);
        if !path.exists() {
            return Err(format!("File does not exist: {file_path}"));
        }
        let res = generate_proxy_preview_cancellable(&path, track_index, Some(_guard.token()))
            .map_err(format_analysis_error)?;
        allow_asset_file(&app, Path::new(&res.proxy_path));
        log::info!(
            target: "media",
            "Proxy preview ready ({:?}, cache_hit={}, {:.1}ms) -> {}",
            res.strategy,
            res.cache_hit,
            res.elapsed_ms,
            res.proxy_path
        );
        Ok(res)
    })
    .await
    .map_err(|e| format!("Proxy preview failed: {e}"))?
}

#[command]
pub fn cancel_proxy_preview_cmd() {
    let mut guard = analysis_slots().lock().unwrap_or_else(|e| e.into_inner());
    guard.cancel_slot(AnalysisSlot::Proxy);
}

#[command]
pub fn check_whisper_status_cmd() -> WhisperStatus {
    detect_whisper_status()
}

#[command]
pub async fn import_transcript_file_cmd(
    custom_fillers: Option<Vec<String>>,
) -> Result<Option<TranscriptDocument>, String> {
    tokio::task::spawn_blocking(move || {
        let file = rfd::FileDialog::new()
            .add_filter("Transcript / Subtitles", &["srt", "vtt", "json"])
            .set_title("Import Transcript or Subtitle File")
            .pick_file();

        let Some(path) = file else {
            return Ok(None);
        };

        let fillers = custom_fillers.unwrap_or_default();
        let doc = load_transcript_file(&path, &fillers).map_err(|e| e.to_string())?;
        log::info!(
            target: "media",
            "Imported transcript ({}, {} cues, {} fillers): {}",
            doc.source_format,
            doc.cues.len(),
            doc.filler_count,
            path.display()
        );
        Ok(Some(doc))
    })
    .await
    .map_err(|e| format!("Transcript import failed: {e}"))?
}

#[command]
pub fn parse_transcript_text_cmd(
    content: String,
    ext_hint: Option<String>,
    custom_fillers: Option<Vec<String>>,
) -> Result<TranscriptDocument, String> {
    let fillers = custom_fillers.unwrap_or_default();
    parse_transcript_str(&content, ext_hint.as_deref(), &fillers).map_err(|e| e.to_string())
}

#[command]
pub async fn select_whisper_model_cmd() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        let file = rfd::FileDialog::new()
            .add_filter("Whisper Model", &["bin", "gguf"])
            .set_title("Select whisper.cpp Model File")
            .pick_file();
        Ok(file.map(|p| p.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("Native dialog error: {e}"))?
}

#[allow(clippy::too_many_arguments)]
#[command]
pub async fn transcribe_media_whisper_cmd(
    file_path: String,
    model_path: String,
    binary_path: Option<String>,
    language: Option<String>,
    track_index: Option<usize>,
    custom_fillers: Option<Vec<String>>,
) -> Result<TranscriptDocument, String> {
    let tr_guard = begin_analysis_task(AnalysisSlot::Transcribe);

    tokio::task::spawn_blocking(move || {
        let _guard = tr_guard;
        let path = PathBuf::from(&file_path);
        let model = PathBuf::from(&model_path);
        let options = WhisperOptions {
            binary_path: binary_path
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from),
            model_path: model,
            language,
            track_index,
        };
        let fillers = custom_fillers.unwrap_or_default();
        let doc = transcribe_with_whisper_cancellable(&path, &options, &fillers, Some(_guard.token()))
            .map_err(format_analysis_error)?;
        log::info!(
            target: "media",
            "Whisper transcribed {} cues ({} fillers) for {file_path}",
            doc.cues.len(),
            doc.filler_count
        );
        Ok(doc)
    })
    .await
    .map_err(|e| format!("Whisper transcription failed: {e}"))?
}

#[command]
pub fn cancel_transcribe_cmd() {
    let mut guard = analysis_slots().lock().unwrap_or_else(|e| e.into_inner());
    guard.cancel_slot(AnalysisSlot::Transcribe);
}
