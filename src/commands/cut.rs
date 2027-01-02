use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use serde::Serialize;
use tauri::{command, AppHandle, Emitter};
use snipflow::{
    batch_export_media_with_report, cut_media_with_report, detect_silence_track_with_duration,
    export_cmx3600_edl_with_options, export_fcpxml_with_options, export_segments_csv,
    extract_audio_stream_with_options, extract_frame_snapshot,
    extract_merged_audio_segments_with_options, invert_silence_with_padding_and_filter,
    is_audio_only_ext, is_supported_media_ext, is_supported_snapshot_ext,
    merge_media_with_report, probe_audio_volume, probe_media_summary, resolve_effective_cut_mode,
    sanitize_extension, unique_output_path, CutMode, CutOptions, EdlOptions, FcpxmlOptions,
    SnipFlowError,
};

static ACTIVE_EXPORT_SLOT: OnceLock<Mutex<Option<Arc<AtomicBool>>>> = OnceLock::new();
const EXPORT_PROGRESS_EVENT: &str = "snipflow://export-progress";
const BATCH_ITEM_EVENT: &str = "snipflow://batch-item";

fn export_slot() -> &'static Mutex<Option<Arc<AtomicBool>>> {
    ACTIVE_EXPORT_SLOT.get_or_init(|| Mutex::new(None))
}

struct ActiveExportGuard {
    token: Arc<AtomicBool>,
}

impl ActiveExportGuard {
    fn token(&self) -> &AtomicBool {
        &self.token
    }
}

impl Drop for ActiveExportGuard {
    fn drop(&mut self) {
        let mut guard = export_slot().lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &self.token))
        {
            *guard = None;
        }
    }
}

fn acquire_export_token() -> Result<ActiveExportGuard, String> {
    let mut guard = export_slot().lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_some() {
        return Err("EXPORT_BUSY: Another export is already running".to_string());
    }
    let token = Arc::new(AtomicBool::new(false));
    *guard = Some(Arc::clone(&token));
    Ok(ActiveExportGuard { token })
}

fn validate_media_output_ext(path: &Path) -> Result<(), String> {
    let Some(ext) = path
        .extension()
        .and_then(|e| e.to_str())
        .and_then(sanitize_extension)
    else {
        return Err(format!(
            "Unsupported or missing output media extension: {}",
            path.display()
        ));
    };
    if !is_supported_media_ext(&ext) {
        return Err(format!("Unsupported output media extension: .{ext}"));
    }
    Ok(())
}

fn validate_audio_output_ext(path: &Path) -> Result<(), String> {
    let Some(ext) = path
        .extension()
        .and_then(|e| e.to_str())
        .and_then(sanitize_extension)
    else {
        return Err(format!(
            "Unsupported or missing output audio extension: {}",
            path.display()
        ));
    };
    if !is_audio_only_ext(&ext) {
        return Err(format!("Unsupported output audio extension: .{ext}"));
    }
    Ok(())
}

fn validate_snapshot_output_ext(path: &Path) -> Result<(), String> {
    let Some(ext) = path
        .extension()
        .and_then(|e| e.to_str())
        .and_then(sanitize_extension)
    else {
        return Err(format!(
            "Unsupported or missing snapshot image extension: {}",
            path.display()
        ));
    };
    if !is_supported_snapshot_ext(&ext) {
        return Err(format!("Unsupported snapshot image extension: .{ext}"));
    }
    Ok(())
}

#[derive(Serialize, Clone, Debug)]
pub struct ExportProgressPayload {
    pub kind: String,
    pub completed: usize,
    pub total: usize,
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_path: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct BatchQueueItemResult {
    pub input_path: String,
    pub output_path: Option<String>,
    pub status: String,
    pub segments_count: usize,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct BatchQueueResult {
    pub total: usize,
    pub succeeded: usize,
    pub skipped: usize,
    pub failed: usize,
    pub cancelled: bool,
    pub total_elapsed_ms: f64,
    pub output_dir: String,
    pub items: Vec<BatchQueueItemResult>,
}

fn emit_progress(
    app: &AppHandle,
    kind: &str,
    completed: usize,
    total: usize,
    label: Option<String>,
    current_path: Option<String>,
) {
    let _ = app.emit(
        EXPORT_PROGRESS_EVENT,
        ExportProgressPayload {
            kind: kind.to_string(),
            completed,
            total,
            label,
            current_path,
        },
    );
}

fn push_batch_item(
    app: &AppHandle,
    items: &mut Vec<BatchQueueItemResult>,
    item: BatchQueueItemResult,
) {
    let _ = app.emit(BATCH_ITEM_EVENT, item.clone());
    items.push(item);
}

fn resolve_container_ext(src: &Path, fmt: Option<&str>) -> String {
    let src_ext = src
        .extension()
        .and_then(|e| e.to_str())
        .and_then(sanitize_extension)
        .filter(|ext| is_supported_media_ext(ext));
    if let Some(ref ext) = src_ext {
        if is_audio_only_ext(ext) {
            return ext.clone();
        }
    }
    match fmt.and_then(sanitize_extension).as_deref() {
        Some(ext @ ("mp4" | "mkv" | "mov")) => ext.to_string(),
        _ => src_ext.unwrap_or_else(|| "mp4".to_string()),
    }
}

fn format_cut_error(err: &SnipFlowError) -> String {
    if matches!(err, SnipFlowError::Cancelled) {
        "EXPORT_CANCELLED".to_string()
    } else {
        err.to_string()
    }
}

#[command]
pub fn cancel_export_cmd() {
    let guard = export_slot().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref token) = *guard {
        token.store(true, Ordering::SeqCst);
        log::info!(target: "cut", "Export cancellation requested");
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct AudioExportResult {
    pub output_path: String,
    pub elapsed_ms: f64,
    pub duration: Option<f64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SnapshotResult {
    pub output_path: String,
    pub timestamp_sec: f64,
    pub elapsed_ms: f64,
}

#[derive(Serialize, Clone, Debug)]
pub struct CutResult {
    pub output_path: String,
    pub elapsed_ms: f64,
    pub start: f64,
    pub end: f64,
    pub duration: f64,
    pub mode: CutMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct BatchExportResult {
    pub exported_count: usize,
    pub total_elapsed_ms: f64,
    pub output_dir: String,
    pub clips: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_mode: Option<CutMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct NleExportResult {
    pub edl_path: String,
    pub fcpxml_path: String,
    pub events_count: usize,
}

#[command]
pub async fn lossless_cut_cmd(
    app: AppHandle,
    source_path: String,
    start: f64,
    end: f64,
    output_path: String,
    cut_mode: Option<CutMode>,
    normalize_audio: Option<bool>,
    track_index: Option<usize>,
) -> Result<CutResult, String> {
    let export_guard = acquire_export_token()?;

    tokio::task::spawn_blocking(move || {
        let _guard = export_guard;
        let src = PathBuf::from(&source_path);
        let raw_dst = PathBuf::from(&output_path);
        validate_media_output_ext(&raw_dst)?;
        let dst = if raw_dst == src {
            raw_dst
        } else {
            unique_output_path(&raw_dst)
        };
        let requested_mode = cut_mode.unwrap_or_default();
        let norm_audio = normalize_audio.unwrap_or(false);
        let (effective_mode, fallback_reason) = if requested_mode == CutMode::SmartCopy {
            let validation = probe_media_summary(&src).ok().map(|(v, _)| v);
            let (m, r) = resolve_effective_cut_mode(requested_mode, validation.as_ref(), &dst);
            if let Some(reason) = r {
                log::info!(
                    target: "cut",
                    "Smart Cut downgraded to lossless stream copy ({reason}) for {source_path}"
                );
            }
            (m, r.map(str::to_string))
        } else {
            (requested_mode, None)
        };

        let is_exact_video = effective_mode == CutMode::ExactFrame
            && !is_audio_only_ext(&resolve_container_ext(&dst, None));
        let t0 = std::time::Instant::now();
        let opts = CutOptions {
            mode: effective_mode,
            normalize_audio: norm_audio,
            audio_track_index: track_index,
        };
        let report = if is_exact_video {
            emit_progress(&app, "cut", 0, 100, None, None);
            let app_clone = app.clone();
            cut_media_with_report(
                &src,
                start,
                end,
                &dst,
                opts,
                Some(_guard.token()),
                move |done, total| emit_progress(&app_clone, "cut", done, total, None, None),
            )
        } else {
            cut_media_with_report(&src, start, end, &dst, opts, Some(_guard.token()), |_, _| {})
        }
        .map_err(|e| {
            log::error!(target: "cut", "Cut failed ({effective_mode:?}) for {source_path}: {e}");
            format_cut_error(&e)
        })?;
        for w in &report.warnings {
            log::warn!(target: "cut", "{w}");
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Exported cut ({effective_mode:?}) [{start:.2}s..{end:.2}s] -> {} ({elapsed_ms:.1}ms)",
            dst.display()
        );

        Ok(CutResult {
            output_path: dst.to_string_lossy().to_string(),
            elapsed_ms,
            start,
            end,
            duration: end - start,
            mode: effective_mode,
            fallback_reason,
            warnings: report.warnings,
        })
    })
    .await
    .map_err(|e| format!("Cut execution failed: {e}"))?
}

#[command]
pub async fn batch_export_segments_cmd(
    app: AppHandle,
    source_path: String,
    segments: Vec<(f64, f64)>,
    output_dir_override: Option<String>,
    cut_mode: Option<CutMode>,
    container_format: Option<String>,
    normalize_audio: Option<bool>,
    track_index: Option<usize>,
) -> Result<BatchExportResult, String> {
    let export_guard = acquire_export_token()?;

    tokio::task::spawn_blocking(move || {
        let _guard = export_guard;
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let requested_mode = cut_mode.unwrap_or_default();
        let norm_audio = normalize_audio.unwrap_or(false);
        let out_dir = match output_dir_override {
            Some(d) => PathBuf::from(d),
            None => {
                let stem = src.file_stem().unwrap_or_default().to_string_lossy();
                src.parent().unwrap_or(PathBuf::from(".").as_path()).join(format!("{stem}_cuts"))
            }
        };

        std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
        let ext_str = resolve_container_ext(&src, container_format.as_deref());
        let probe_out = out_dir.join(format!("clip_001.{ext_str}"));
        let (effective_mode, fallback_reason) = if requested_mode == CutMode::SmartCopy {
            let validation = probe_media_summary(&src).ok().map(|(v, _)| v);
            let (m, r) =
                resolve_effective_cut_mode(requested_mode, validation.as_ref(), &probe_out);
            if let Some(reason) = r {
                log::info!(
                    target: "cut",
                    "Smart Cut downgraded to lossless stream copy ({reason}) for batch {source_path}"
                );
            }
            (m, r.map(str::to_string))
        } else {
            (requested_mode, None)
        };
        let valid_total = segments.iter().filter(|&&(s, e)| e > s).count();
        emit_progress(&app, "batch", 0, valid_total, None, None);

        let t0 = std::time::Instant::now();
        let app_clone = app.clone();
        let (clip_paths, report) = batch_export_media_with_report(
            &src,
            &segments,
            &out_dir,
            "clip",
            &ext_str,
            CutOptions {
                mode: effective_mode,
                normalize_audio: norm_audio,
                audio_track_index: track_index,
            },
            Some(_guard.token()),
            move |done, total| emit_progress(&app_clone, "batch", done, total, None, None),
        )
        .map_err(|e| {
            log::error!(target: "cut", "Batch export failed ({effective_mode:?}) for {source_path}: {e}");
            format_cut_error(&e)
        })?;
        for w in &report.warnings {
            log::warn!(target: "cut", "{w}");
        }

        let created_clips: Vec<String> = clip_paths
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();

        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Batch exported {} clips ({effective_mode:?}) -> {} ({total_ms:.1}ms)",
            created_clips.len(),
            out_dir.display()
        );

        Ok(BatchExportResult {
            exported_count: created_clips.len(),
            total_elapsed_ms: total_ms,
            output_dir: out_dir.to_string_lossy().to_string(),
            clips: created_clips,
            effective_mode: Some(effective_mode),
            fallback_reason,
            warnings: report.warnings,
        })
    })
    .await
    .map_err(|e| format!("Batch cut failed: {e}"))?
}

#[derive(Serialize, Clone, Debug)]
pub struct SeamlessMergeResult {
    pub output_path: String,
    pub total_elapsed_ms: f64,
    pub merged_segments_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_mode: Option<CutMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[command]
pub async fn export_seamless_merge_cmd(
    app: AppHandle,
    source_path: String,
    segments: Vec<(f64, f64)>,
    output_path_override: Option<String>,
    cut_mode: Option<CutMode>,
    normalize_audio: Option<bool>,
    track_index: Option<usize>,
) -> Result<SeamlessMergeResult, String> {
    let export_guard = acquire_export_token()?;

    tokio::task::spawn_blocking(move || {
        let _guard = export_guard;
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let requested_mode = cut_mode.unwrap_or_default();
        let norm_audio = normalize_audio.unwrap_or(false);
        let raw_dst = match output_path_override {
            Some(p) => PathBuf::from(p),
            None => {
                let stem = src.file_stem().unwrap_or_default().to_string_lossy();
                let ext_str = resolve_container_ext(&src, None);
                src.parent()
                    .unwrap_or(PathBuf::from(".").as_path())
                    .join(format!("{stem}_seamless_cut.{ext_str}"))
            }
        };
        validate_media_output_ext(&raw_dst)?;
        let dst = if raw_dst == src {
            raw_dst
        } else {
            unique_output_path(&raw_dst)
        };
        let (effective_mode, fallback_reason) = if requested_mode == CutMode::SmartCopy {
            let validation = probe_media_summary(&src).ok().map(|(v, _)| v);
            let (m, r) = resolve_effective_cut_mode(requested_mode, validation.as_ref(), &dst);
            if let Some(reason) = r {
                log::info!(
                    target: "cut",
                    "Smart Cut downgraded to lossless stream copy ({reason}) for merge {source_path}"
                );
            }
            (m, r.map(str::to_string))
        } else {
            (requested_mode, None)
        };

        let valid_total = segments.iter().filter(|&&(s, e)| e > s).count().max(1);
        let is_audio_out = is_audio_only_ext(&resolve_container_ext(&dst, None));
        let initial_total = if effective_mode == CutMode::ExactFrame && !is_audio_out {
            100
        } else {
            valid_total
        };
        emit_progress(&app, "merge", 0, initial_total, None, None);

        let t0 = std::time::Instant::now();
        let app_clone = app.clone();
        let report = merge_media_with_report(
            &src,
            &segments,
            &dst,
            CutOptions {
                mode: effective_mode,
                normalize_audio: norm_audio,
                audio_track_index: track_index,
            },
            Some(_guard.token()),
            move |done, total| emit_progress(&app_clone, "merge", done, total, None, None),
        )
        .map_err(|e| {
            log::error!(target: "cut", "Seamless merge failed ({effective_mode:?}) for {source_path}: {e}");
            format_cut_error(&e)
        })?;
        for w in &report.warnings {
            log::warn!(target: "cut", "{w}");
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Merged {} clips ({effective_mode:?}) -> {} ({elapsed_ms:.1}ms)",
            segments.len(),
            dst.display()
        );

        Ok(SeamlessMergeResult {
            output_path: dst.to_string_lossy().to_string(),
            total_elapsed_ms: elapsed_ms,
            merged_segments_count: segments.len(),
            effective_mode: Some(effective_mode),
            fallback_reason,
            warnings: report.warnings,
        })
    })
    .await
    .map_err(|e| format!("Seamless merge failed: {e}"))?
}

#[allow(clippy::too_many_arguments)]
#[command]
pub async fn batch_queue_files_cmd(
    app: AppHandle,
    file_paths: Vec<String>,
    output_dir_override: Option<String>,
    noise_db: Option<f64>,
    min_silence_duration: f64,
    padding_sec: Option<f64>,
    cut_mode: Option<CutMode>,
    container_format: Option<String>,
    export_nle: bool,
    normalize_audio: Option<bool>,
) -> Result<BatchQueueResult, String> {
    if file_paths.is_empty() {
        return Err("No files provided in batch queue".to_string());
    }
    let export_guard = acquire_export_token()?;

    tokio::task::spawn_blocking(move || {
        let _guard = export_guard;
        let t0 = std::time::Instant::now();
        let mode = cut_mode.unwrap_or_default();
        let norm_audio = normalize_audio.unwrap_or(false);
        let pad_sec = padding_sec
            .filter(|p| p.is_finite())
            .unwrap_or(0.06)
            .clamp(0.0, 0.5);
        let min_sil = min_silence_duration.max(0.1);

        let first_src = PathBuf::from(&file_paths[0]);
        let target_dir = match output_dir_override {
            Some(d) => PathBuf::from(d),
            None => first_src
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("snipflow_batch_out"),
        };
        std::fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;

        let total = file_paths.len();
        let mut succeeded = 0usize;
        let mut skipped = 0usize;
        let mut failed = 0usize;
        let mut cancelled = false;
        let mut items = Vec::with_capacity(total);

        for (idx, raw_path) in file_paths.iter().enumerate() {
            if _guard.token().load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }

            let src = PathBuf::from(raw_path);
            let file_label = src
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| raw_path.clone());
            emit_progress(
                &app,
                "queue",
                idx,
                total,
                Some(file_label.clone()),
                Some(raw_path.clone()),
            );

            if !src.exists() {
                failed += 1;
                push_batch_item(
                    &app,
                    &mut items,
                    BatchQueueItemResult {
                        input_path: raw_path.clone(),
                        output_path: None,
                        status: "failed".to_string(),
                        segments_count: 0,
                        error: Some(format!("File not found: {raw_path}")),
                        warnings: Vec::new(),
                    },
                );
                continue;
            }

            let (validation, audio_tracks) = match probe_media_summary(&src) {
                Ok(pair) if pair.0.is_valid => pair,
                Ok((v, _)) => {
                    failed += 1;
                    push_batch_item(
                        &app,
                        &mut items,
                        BatchQueueItemResult {
                            input_path: raw_path.clone(),
                            output_path: None,
                            status: "failed".to_string(),
                            segments_count: 0,
                            error: Some(
                                v.error_message
                                    .unwrap_or_else(|| "Invalid container format".to_string()),
                            ),
                            warnings: Vec::new(),
                        },
                    );
                    continue;
                }
                Err(e) => {
                    failed += 1;
                    push_batch_item(
                        &app,
                        &mut items,
                        BatchQueueItemResult {
                            input_path: raw_path.clone(),
                            output_path: None,
                            status: "failed".to_string(),
                            segments_count: 0,
                            error: Some(e.to_string()),
                            warnings: Vec::new(),
                        },
                    );
                    continue;
                }
            };

            let duration = validation.duration;
            if !duration.is_finite() || duration <= 0.0 {
                failed += 1;
                push_batch_item(
                    &app,
                    &mut items,
                    BatchQueueItemResult {
                        input_path: raw_path.clone(),
                        output_path: None,
                        status: "failed".to_string(),
                        segments_count: 0,
                        error: Some("Unable to determine media duration".to_string()),
                        warnings: Vec::new(),
                    },
                );
                continue;
            }

            let active = if audio_tracks.is_empty() {
                vec![(0.0, duration)]
            } else {
                let threshold_db = match noise_db {
                    Some(db) => db,
                    None => probe_audio_volume(&src, Some(0))
                        .map(|p| p.recommended_silence_db)
                        .unwrap_or(-30.0),
                };
                let silences = detect_silence_track_with_duration(
                    &src,
                    threshold_db,
                    min_sil,
                    Some(0),
                    Some(duration),
                )
                .unwrap_or_default();
                if silences.is_empty() {
                    vec![(0.0, duration)]
                } else {
                    invert_silence_with_padding_and_filter(&silences, duration, pad_sec, 0.2)
                }
            };

            if active.is_empty() {
                skipped += 1;
                push_batch_item(
                    &app,
                    &mut items,
                    BatchQueueItemResult {
                        input_path: raw_path.clone(),
                        output_path: None,
                        status: "skipped".to_string(),
                        segments_count: 0,
                        error: None,
                        warnings: Vec::new(),
                    },
                );
                continue;
            }

            let stem = src.file_stem().unwrap_or_default().to_string_lossy();
            let ext_str = resolve_container_ext(&src, container_format.as_deref());
            let dst = unique_output_path(&target_dir.join(format!("{stem}_clean.{ext_str}")));

            if export_nle {
                let edl_path = unique_output_path(&target_dir.join(format!("{stem}_timeline.edl")));
                let fcpxml_path =
                    unique_output_path(&target_dir.join(format!("{stem}_timeline.fcpxml")));
                let target_fps = validation
                    .fps
                    .filter(|f| f.is_finite() && *f > 0.0)
                    .unwrap_or(30.0);
                let width = validation.width.unwrap_or(1920);
                let height = validation.height.unwrap_or(1080);
                let _ = export_cmx3600_edl_with_options(
                    &src,
                    &active,
                    EdlOptions {
                        fps: target_fps,
                        has_video: validation.has_video,
                        has_audio: validation.has_audio,
                        drop_frame: None,
                    },
                    &edl_path,
                );
                let _ = export_fcpxml_with_options(
                    &src,
                    &active,
                    FcpxmlOptions {
                        total_duration: duration,
                        width,
                        height,
                        fps: target_fps,
                        has_video: validation.has_video,
                        has_audio: validation.has_audio,
                    },
                    &fcpxml_path,
                );
            }

            let (effective_mode, fallback_reason) =
                resolve_effective_cut_mode(mode, Some(&validation), &dst);
            if let Some(reason) = fallback_reason {
                log::info!(
                    target: "cut",
                    "Queue item Smart Cut downgraded to stream copy ({reason}) for {raw_path}"
                );
            }

            match merge_media_with_report(
                &src,
                &active,
                &dst,
                CutOptions {
                    mode: effective_mode,
                    normalize_audio: norm_audio,
                    audio_track_index: None,
                },
                Some(_guard.token()),
                |_, _| {},
            ) {
                Ok(report) => {
                    for w in &report.warnings {
                        log::warn!(target: "cut", "{w}");
                    }
                    succeeded += 1;
                    push_batch_item(
                        &app,
                        &mut items,
                        BatchQueueItemResult {
                            input_path: raw_path.clone(),
                            output_path: Some(dst.to_string_lossy().to_string()),
                            status: "done".to_string(),
                            segments_count: active.len(),
                            error: None,
                            warnings: report.warnings,
                        },
                    );
                }
                Err(SnipFlowError::Cancelled) => {
                    cancelled = true;
                    break;
                }
                Err(e) => {
                    failed += 1;
                    log::error!(target: "cut", "Queue export failed for {raw_path}: {e}");
                    push_batch_item(
                        &app,
                        &mut items,
                        BatchQueueItemResult {
                            input_path: raw_path.clone(),
                            output_path: None,
                            status: "failed".to_string(),
                            segments_count: active.len(),
                            error: Some(e.to_string()),
                            warnings: Vec::new(),
                        },
                    );
                }
            }

            emit_progress(
                &app,
                "queue",
                idx + 1,
                total,
                Some(file_label),
                Some(raw_path.clone()),
            );
        }

        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Queue finished: ok={succeeded} skip={skipped} fail={failed} cancelled={cancelled} ({elapsed_ms:.1}ms)"
        );

        Ok(BatchQueueResult {
            total,
            succeeded,
            skipped,
            failed,
            cancelled,
            total_elapsed_ms: elapsed_ms,
            output_dir: target_dir.to_string_lossy().to_string(),
            items,
        })
    })
    .await
    .map_err(|e| format!("Batch queue failed: {e}"))?
}

#[command]
pub async fn export_nle_timeline_cmd(
    source_path: String,
    segments: Vec<(f64, f64)>,
    total_duration: f64,
    output_dir_override: Option<String>,
    fps: Option<f64>,
    width: Option<u32>,
    height: Option<u32>,
    has_video: Option<bool>,
    has_audio: Option<bool>,
) -> Result<NleExportResult, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let stem = src.file_stem().unwrap_or_default().to_string_lossy();
        let out_dir = match output_dir_override {
            Some(d) => PathBuf::from(d),
            None => src.parent().unwrap_or(PathBuf::from(".").as_path()).to_path_buf(),
        };

        std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

        let edl_path = unique_output_path(&out_dir.join(format!("{stem}_timeline.edl")));
        let fcpxml_path = unique_output_path(&out_dir.join(format!("{stem}_timeline.fcpxml")));

        let target_fps = fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(30.0);
        let target_width = width.unwrap_or(1920);
        let target_height = height.unwrap_or(1080);
        let include_video = has_video.unwrap_or(true);
        let include_audio = has_audio.unwrap_or(true);

        export_cmx3600_edl_with_options(
            &src,
            &segments,
            EdlOptions {
                fps: target_fps,
                has_video: include_video,
                has_audio: include_audio,
                drop_frame: None,
            },
            &edl_path,
        )
        .map_err(|e| {
            log::error!(target: "cut", "EDL export failed for {source_path}: {e}");
            e.to_string()
        })?;
        export_fcpxml_with_options(
            &src,
            &segments,
            FcpxmlOptions {
                total_duration,
                width: target_width,
                height: target_height,
                fps: target_fps,
                has_video: include_video,
                has_audio: include_audio,
            },
            &fcpxml_path,
        )
        .map_err(|e| {
            log::error!(target: "cut", "FCPXML export failed for {source_path}: {e}");
            e.to_string()
        })?;

        log::info!(
            target: "cut",
            "Exported NLE timeline ({} events, {}x{}@{:.3}fps, video={}) -> {}",
            segments.len(),
            target_width,
            target_height,
            target_fps,
            include_video,
            fcpxml_path.display()
        );

        Ok(NleExportResult {
            edl_path: edl_path.to_string_lossy().to_string(),
            fcpxml_path: fcpxml_path.to_string_lossy().to_string(),
            events_count: segments.len(),
        })
    })
    .await
    .map_err(|e| format!("NLE timeline export failed: {e}"))?
}

#[command]
pub async fn export_segments_csv_cmd(
    source_path: String,
    segments: Vec<(f64, f64)>,
    output_dir_override: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let stem = src.file_stem().unwrap_or_default().to_string_lossy();
        let out_dir = match output_dir_override {
            Some(d) => PathBuf::from(d),
            None => src.parent().unwrap_or(PathBuf::from(".").as_path()).to_path_buf(),
        };
        std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

        let csv_path = unique_output_path(&out_dir.join(format!("{stem}_segments.csv")));
        export_segments_csv(&segments, &csv_path).map_err(|e| {
            log::error!(target: "cut", "CSV segments export failed for {source_path}: {e}");
            e.to_string()
        })?;

        log::info!(
            target: "cut",
            "Exported {} segments CSV -> {}",
            segments.len(),
            csv_path.display()
        );
        Ok(csv_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Segments CSV export failed: {e}"))?
}

#[command]
pub async fn export_frame_snapshot_cmd(
    source_path: String,
    timestamp_sec: f64,
    output_path_override: Option<String>,
) -> Result<SnapshotResult, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&source_path);
        let raw_dst = if let Some(out) = output_path_override {
            PathBuf::from(out)
        } else {
            let parent = src.parent().unwrap_or_else(|| Path::new("."));
            let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
            let sec_str = format!("{:.2}", timestamp_sec).replace('.', "_");
            parent.join(format!("{}_snapshot_{}s.jpg", stem, sec_str))
        };
        validate_snapshot_output_ext(&raw_dst)?;
        let dst = if raw_dst == src {
            raw_dst
        } else {
            unique_output_path(&raw_dst)
        };

        let t0 = std::time::Instant::now();
        if let Err(e) = extract_frame_snapshot(&src, timestamp_sec, &dst) {
            log::error!(target: "cut", "Snapshot failed at {timestamp_sec:.2}s for {source_path}: {e}");
            return Err(e.to_string());
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Saved snapshot at {timestamp_sec:.2}s -> {} ({elapsed_ms:.1}ms)",
            dst.display()
        );

        Ok(SnapshotResult {
            output_path: dst.to_string_lossy().to_string(),
            timestamp_sec,
            elapsed_ms,
        })
    })
    .await
    .map_err(|e| format!("Snapshot export failed: {e}"))?
}

#[command]
pub async fn export_audio_only_cmd(
    source_path: String,
    start: Option<f64>,
    end: Option<f64>,
    segments: Option<Vec<(f64, f64)>>,
    output_path_override: Option<String>,
    track_index: Option<usize>,
    format_override: Option<String>,
    normalize_audio: Option<bool>,
) -> Result<AudioExportResult, String> {
    let export_guard = acquire_export_token()?;

    tokio::task::spawn_blocking(move || {
        let _guard = export_guard;
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let norm_audio = normalize_audio.unwrap_or(false);
        let valid_segments: Vec<(f64, f64)> = segments
            .unwrap_or_default()
            .into_iter()
            .filter(|&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
            .collect();

        let stem = src.file_stem().unwrap_or_default().to_string_lossy();
        let ext = match format_override {
            Some(ref raw) => {
                let clean = sanitize_extension(raw)
                    .filter(|e| is_audio_only_ext(e))
                    .ok_or_else(|| format!("Unsupported audio export format: {raw}"))?;
                clean
            }
            None => "m4a".to_string(),
        };

        let raw_dst = match output_path_override {
            Some(p) => PathBuf::from(p),
            None => {
                let parent = src.parent().unwrap_or_else(|| Path::new("."));
                if valid_segments.len() > 1 {
                    parent.join(format!("{stem}_clean_audio.{ext}"))
                } else {
                    let range_suffix = match (start, end) {
                        (Some(s), Some(e)) => format!("_{:.1}s_{:.1}s", s, e),
                        _ => "".to_string(),
                    };
                    parent.join(format!("{stem}{range_suffix}_audio.{ext}"))
                }
            }
        };
        validate_audio_output_ext(&raw_dst)?;
        let dst = if raw_dst == src {
            raw_dst
        } else {
            unique_output_path(&raw_dst)
        };

        let t0 = std::time::Instant::now();
        let res = if valid_segments.len() > 1 {
            extract_merged_audio_segments_with_options(
                &src,
                &valid_segments,
                &dst,
                track_index,
                norm_audio,
                Some(_guard.token()),
            )
        } else if valid_segments.len() == 1 {
            let (s, e) = valid_segments[0];
            extract_audio_stream_with_options(
                &src,
                Some(s),
                Some(e),
                &dst,
                track_index,
                norm_audio,
                Some(_guard.token()),
            )
        } else {
            extract_audio_stream_with_options(
                &src,
                start,
                end,
                &dst,
                track_index,
                norm_audio,
                Some(_guard.token()),
            )
        };

        if let Err(e) = res {
            log::error!(target: "cut", "Audio extraction failed for {source_path}: {e}");
            return Err(format_cut_error(&e));
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Extracted audio (.{ext}) -> {} ({elapsed_ms:.1}ms)",
            dst.display()
        );

        let duration = if valid_segments.len() > 1 {
            Some(valid_segments.iter().map(|&(s, e)| e - s).sum())
        } else {
            match (start, end) {
                (Some(s), Some(e)) => Some(e - s),
                _ => None,
            }
        };

        Ok(AudioExportResult {
            output_path: dst.to_string_lossy().to_string(),
            elapsed_ms,
            duration,
        })
    })
    .await
    .map_err(|e| format!("Audio export failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_active_export_guard_mutex_and_token_isolation() {
        let g1 = acquire_export_token().expect("first guard should acquire");
        let second = acquire_export_token();
        assert!(second.is_err(), "concurrent export must be rejected");

        let t1 = Arc::clone(&g1.token);
        assert!(!t1.load(Ordering::Relaxed));
        cancel_export_cmd();
        assert!(t1.load(Ordering::Relaxed), "cancel must flip active task token");

        drop(g1);

        let g2 = acquire_export_token().expect("slot should release after drop");
        assert!(
            !g2.token().load(Ordering::Relaxed),
            "new task must receive a fresh uncancelled token"
        );
        assert!(
            t1.load(Ordering::Relaxed),
            "starting new task must not reset previous task token"
        );
        drop(g2);
    }

    #[test]
    fn test_output_ext_validators() {
        assert!(validate_media_output_ext(Path::new("clip.mp4")).is_ok());
        assert!(validate_media_output_ext(Path::new("clip.m4a")).is_ok());
        assert!(validate_media_output_ext(Path::new("clip.exe")).is_err());
        assert!(validate_media_output_ext(Path::new("clip")).is_err());

        assert!(validate_audio_output_ext(Path::new("out.mp3")).is_ok());
        assert!(validate_audio_output_ext(Path::new("out.mp4")).is_err());

        assert!(validate_snapshot_output_ext(Path::new("frame.jpg")).is_ok());
        assert!(validate_snapshot_output_ext(Path::new("frame.png")).is_ok());
        assert!(validate_snapshot_output_ext(Path::new("frame.sh")).is_err());
    }
}
