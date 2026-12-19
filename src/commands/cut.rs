use std::path::{Path, PathBuf};
use serde::Serialize;
use tauri::command;
use snipflow::{
    batch_export_segments_with_mode, export_cmx3600_edl, export_fcpxml_with_meta,
    extract_audio_stream, extract_frame_snapshot, lossless_cut_with_mode,
    seamless_merge_with_mode, unique_output_path, CutMode,
};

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
}

#[derive(Serialize, Clone, Debug)]
pub struct BatchExportResult {
    pub exported_count: usize,
    pub total_elapsed_ms: f64,
    pub output_dir: String,
    pub clips: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct NleExportResult {
    pub edl_path: String,
    pub fcpxml_path: String,
    pub events_count: usize,
}

#[command]
pub async fn lossless_cut_cmd(
    source_path: String,
    start: f64,
    end: f64,
    output_path: String,
    cut_mode: Option<CutMode>,
) -> Result<CutResult, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&source_path);
        let raw_dst = PathBuf::from(&output_path);
        let dst = if raw_dst == src {
            raw_dst
        } else {
            unique_output_path(&raw_dst)
        };
        let mode = cut_mode.unwrap_or_default();

        let t0 = std::time::Instant::now();
        if let Err(e) = lossless_cut_with_mode(&src, start, end, &dst, mode) {
            log::error!(target: "cut", "Cut failed ({mode:?}) for {source_path}: {e}");
            return Err(e.to_string());
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Exported cut ({mode:?}) [{start:.2}s..{end:.2}s] -> {} ({elapsed_ms:.1}ms)",
            dst.display()
        );

        Ok(CutResult {
            output_path: dst.to_string_lossy().to_string(),
            elapsed_ms,
            start,
            end,
            duration: end - start,
            mode,
        })
    })
    .await
    .map_err(|e| format!("Cut execution failed: {e}"))?
}

#[command]
pub async fn batch_export_segments_cmd(
    source_path: String,
    segments: Vec<(f64, f64)>,
    output_dir_override: Option<String>,
    cut_mode: Option<CutMode>,
    container_format: Option<String>,
) -> Result<BatchExportResult, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let mode = cut_mode.unwrap_or_default();
        let out_dir = match output_dir_override {
            Some(d) => PathBuf::from(d),
            None => {
                let stem = src.file_stem().unwrap_or_default().to_string_lossy();
                src.parent().unwrap_or(PathBuf::from(".").as_path()).join(format!("{stem}_cuts"))
            }
        };

        std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

        let src_ext = src.extension().unwrap_or_default().to_string_lossy().to_string();
        let ext_str = match container_format.as_deref() {
            Some(ext @ ("mp4" | "mkv" | "mov")) => ext.to_string(),
            _ if !src_ext.is_empty() => src_ext,
            _ => "mp4".to_string(),
        };

        let t0 = std::time::Instant::now();
        let clip_paths = batch_export_segments_with_mode(
            &src,
            &segments,
            &out_dir,
            "clip",
            &ext_str,
            mode,
        )
        .map_err(|e| {
            log::error!(target: "cut", "Batch export failed ({mode:?}) for {source_path}: {e}");
            e.to_string()
        })?;

        let created_clips: Vec<String> = clip_paths
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect();

        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Batch exported {} clips ({mode:?}) -> {} ({total_ms:.1}ms)",
            created_clips.len(),
            out_dir.display()
        );

        Ok(BatchExportResult {
            exported_count: created_clips.len(),
            total_elapsed_ms: total_ms,
            output_dir: out_dir.to_string_lossy().to_string(),
            clips: created_clips,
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
}

#[command]
pub async fn export_seamless_merge_cmd(
    source_path: String,
    segments: Vec<(f64, f64)>,
    output_path_override: Option<String>,
    cut_mode: Option<CutMode>,
) -> Result<SeamlessMergeResult, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let mode = cut_mode.unwrap_or_default();
        let raw_dst = match output_path_override {
            Some(p) => PathBuf::from(p),
            None => {
                let stem = src.file_stem().unwrap_or_default().to_string_lossy();
                let ext = src.extension().unwrap_or_default().to_string_lossy();
                let ext_str = if ext.is_empty() { "mp4" } else { &ext };
                src.parent()
                    .unwrap_or(PathBuf::from(".").as_path())
                    .join(format!("{stem}_seamless_cut.{ext_str}"))
            }
        };
        let dst = if raw_dst == src {
            raw_dst
        } else {
            unique_output_path(&raw_dst)
        };

        let t0 = std::time::Instant::now();
        if let Err(e) = seamless_merge_with_mode(&src, &segments, &dst, mode) {
            log::error!(target: "cut", "Seamless merge failed ({mode:?}) for {source_path}: {e}");
            return Err(e.to_string());
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Merged {} clips ({mode:?}) -> {} ({elapsed_ms:.1}ms)",
            segments.len(),
            dst.display()
        );

        Ok(SeamlessMergeResult {
            output_path: dst.to_string_lossy().to_string(),
            total_elapsed_ms: elapsed_ms,
            merged_segments_count: segments.len(),
        })
    })
    .await
    .map_err(|e| format!("Seamless merge failed: {e}"))?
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
        let edl_fps = target_fps.round().clamp(1.0, 240.0) as u32;
        let target_width = width.unwrap_or(1920);
        let target_height = height.unwrap_or(1080);

        export_cmx3600_edl(&src, &segments, edl_fps, &edl_path).map_err(|e| {
            log::error!(target: "cut", "EDL export failed for {source_path}: {e}");
            e.to_string()
        })?;
        export_fcpxml_with_meta(
            &src,
            &segments,
            total_duration,
            target_width,
            target_height,
            target_fps,
            &fcpxml_path,
        )
        .map_err(|e| {
            log::error!(target: "cut", "FCPXML export failed for {source_path}: {e}");
            e.to_string()
        })?;

        log::info!(
            target: "cut",
            "Exported NLE timeline ({} events, {}x{}@{:.3}fps) -> {}",
            segments.len(),
            target_width,
            target_height,
            target_fps,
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
    output_path_override: Option<String>,
    track_index: Option<usize>,
    format_override: Option<String>,
) -> Result<AudioExportResult, String> {
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&source_path);
        if !src.exists() {
            return Err(format!("Source media not found: {source_path}"));
        }

        let stem = src.file_stem().unwrap_or_default().to_string_lossy();
        let ext = format_override.unwrap_or_else(|| "m4a".to_string());

        let raw_dst = match output_path_override {
            Some(p) => PathBuf::from(p),
            None => {
                let parent = src.parent().unwrap_or_else(|| Path::new("."));
                let range_suffix = match (start, end) {
                    (Some(s), Some(e)) => format!("_{:.1}s_{:.1}s", s, e),
                    _ => "".to_string(),
                };
                parent.join(format!("{stem}{range_suffix}_audio.{ext}"))
            }
        };
        let dst = if raw_dst == src {
            raw_dst
        } else {
            unique_output_path(&raw_dst)
        };

        let t0 = std::time::Instant::now();
        if let Err(e) = extract_audio_stream(&src, start, end, &dst, track_index) {
            log::error!(target: "cut", "Audio extraction failed for {source_path}: {e}");
            return Err(e.to_string());
        }
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            target: "cut",
            "Extracted audio (.{ext}) -> {} ({elapsed_ms:.1}ms)",
            dst.display()
        );

        let duration = match (start, end) {
            (Some(s), Some(e)) => Some(e - s),
            _ => None,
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
