use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::core::cut::is_smart_cut_pix_fmt_supported;
use crate::core::ffmpeg::{
    find_binary, prepare_ffmpeg_input_path, prepare_ffmpeg_output_path, probe_media_summary,
    run_command_cancellable, MediaContainerValidation, FFMPEG_PROTOCOL_WHITELIST,
};
use crate::error::{Result, SnipFlowError};

pub const DEFAULT_PROXY_CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;
static PROXY_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProxyStrategy {
    RemuxFast,
    RemuxVideoTranscodeAudio,
    TranscodeLightProxy,
    TranscodeAudioOnlyProxy,
}

impl ProxyStrategy {
    fn tag_byte(self) -> u8 {
        match self {
            Self::RemuxFast => 1,
            Self::RemuxVideoTranscodeAudio => 2,
            Self::TranscodeLightProxy => 3,
            Self::TranscodeAudioOnlyProxy => 4,
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::TranscodeAudioOnlyProxy => "m4a",
            _ => "mp4",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProxyPreviewResult {
    pub proxy_path: String,
    pub strategy: ProxyStrategy,
    pub cache_hit: bool,
    pub elapsed_ms: f64,
    pub file_size_bytes: u64,
}

pub fn choose_proxy_strategy(validation: Option<&MediaContainerValidation>) -> ProxyStrategy {
    let Some(v) = validation else {
        return ProxyStrategy::TranscodeLightProxy;
    };

    if !v.has_video && v.has_audio {
        return ProxyStrategy::TranscodeAudioOnlyProxy;
    }

    let is_h264 = v
        .video_codec
        .as_deref()
        .is_some_and(|c| c.eq_ignore_ascii_case("h264"));
    let pix_ok = is_smart_cut_pix_fmt_supported(v.video_pix_fmt.as_deref());
    let no_rotation = v.rotation.is_none();

    if v.has_video && is_h264 && pix_ok && no_rotation {
        let is_aac = v
            .audio_codec
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("aac"));
        if !v.has_audio || is_aac {
            ProxyStrategy::RemuxFast
        } else {
            ProxyStrategy::RemuxVideoTranscodeAudio
        }
    } else {
        ProxyStrategy::TranscodeLightProxy
    }
}

pub fn resolve_proxy_cache_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("SNIPFLOW_PROXY_CACHE_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local_app_data)
                .join("SnipFlow")
                .join("proxy_cache");
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            return PathBuf::from(app_data)
                .join("SnipFlow")
                .join("proxy_cache");
        }
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            return PathBuf::from(home).join(".snipflow").join("proxy_cache");
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Caches")
                .join("SnipFlow")
                .join("proxy_cache");
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg_cache) = std::env::var("XDG_CACHE_HOME") {
            let trimmed = xdg_cache.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("snipflow").join("proxy_cache");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join(".cache")
                .join("snipflow")
                .join("proxy_cache");
        }
    }

    std::env::temp_dir().join("snipflow_proxy_cache")
}

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= b as u64;
        *hash = hash.wrapping_mul(0x1000_0000_01b3);
    }
}

pub fn compute_proxy_cache_filename(
    video_path: &Path,
    file_size: u64,
    mtime_secs: u64,
    track_index: Option<usize>,
    strategy: ProxyStrategy,
) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let normalized_path = video_path
        .canonicalize()
        .unwrap_or_else(|_| video_path.to_path_buf())
        .to_string_lossy()
        .replace('\\', "/");
    #[cfg(target_os = "windows")]
    let path_key = normalized_path.to_ascii_lowercase();
    #[cfg(not(target_os = "windows"))]
    let path_key = normalized_path;

    fnv1a_update(&mut hash, path_key.as_bytes());
    fnv1a_update(&mut hash, &[0xff]);
    fnv1a_update(&mut hash, &file_size.to_le_bytes());
    fnv1a_update(&mut hash, &mtime_secs.to_le_bytes());
    let track_val = track_index.map(|i| i as u64).unwrap_or(u64::MAX);
    fnv1a_update(&mut hash, &track_val.to_le_bytes());
    fnv1a_update(&mut hash, &[strategy.tag_byte()]);

    format!("proxy_{hash:016x}.{}", strategy.extension())
}

fn is_final_proxy_file_name(name: &str) -> bool {
    name.starts_with("proxy_")
        && !name.contains(".tmp.")
        && (name.ends_with(".mp4") || name.ends_with(".m4a"))
}

pub fn prune_proxy_cache(cache_dir: &Path, max_bytes: u64) -> Result<usize> {
    if !cache_dir.exists() {
        return Ok(0);
    }

    let mut entries: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for entry in std::fs::read_dir(cache_dir)? {
        let Ok(entry) = entry else {
            continue;
        };
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_final_proxy_file_name(name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let len = meta.len();
        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
        total_bytes = total_bytes.saturating_add(len);
        entries.push((path, len, mtime));
    }

    if total_bytes <= max_bytes {
        return Ok(0);
    }

    entries.sort_by_key(|(_, _, mtime)| *mtime);
    let mut removed = 0usize;

    for (path, len, _) in entries {
        if total_bytes <= max_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(len);
            removed += 1;
        }
    }

    Ok(removed)
}

fn build_proxy_ffmpeg_command(
    ffmpeg_path: &Path,
    safe_input: &Path,
    safe_tmp_output: &Path,
    strategy: ProxyStrategy,
    has_audio: bool,
    track_index: Option<usize>,
) -> Command {
    let mut cmd = Command::new(ffmpeg_path);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-i",
    ]);
    cmd.arg(safe_input);

    let audio_map = format!("0:a:{}?", track_index.unwrap_or(0));

    match strategy {
        ProxyStrategy::RemuxFast => {
            cmd.args(["-map", "0:v:0?"]);
            if has_audio {
                cmd.args(["-map", &audio_map]);
            }
            cmd.args(["-c", "copy", "-movflags", "+faststart"]);
        }
        ProxyStrategy::RemuxVideoTranscodeAudio => {
            cmd.args(["-map", "0:v:0?", "-map", &audio_map]);
            cmd.args([
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-ac",
                "2",
                "-movflags",
                "+faststart",
            ]);
        }
        ProxyStrategy::TranscodeLightProxy => {
            cmd.args(["-map", "0:v:0?"]);
            if has_audio {
                cmd.args(["-map", &audio_map]);
            }
            cmd.args([
                "-vf",
                "scale=-2:'min(ih,720)',pad=ceil(iw/2)*2:ceil(ih/2)*2",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-crf",
                "28",
                "-pix_fmt",
                "yuv420p",
            ]);
            if has_audio {
                cmd.args(["-c:a", "aac", "-b:a", "96k", "-ac", "2"]);
            }
            cmd.args(["-movflags", "+faststart"]);
        }
        ProxyStrategy::TranscodeAudioOnlyProxy => {
            cmd.args([
                "-vn",
                "-map",
                &audio_map,
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
            ]);
        }
    }

    cmd.arg(safe_tmp_output);
    cmd
}

fn run_proxy_build_attempt(
    ffmpeg_path: &Path,
    safe_input: &Path,
    cache_dir: &Path,
    final_name: &str,
    strategy: ProxyStrategy,
    has_audio: bool,
    track_index: Option<usize>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(PathBuf, u64)> {
    let final_path = cache_dir.join(final_name);
    let seq = PROXY_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        "{}.{}.{}.tmp.{}",
        final_name
            .strip_suffix(&format!(".{}", strategy.extension()))
            .unwrap_or(final_name),
        std::process::id(),
        seq,
        strategy.extension()
    );
    let tmp_path = cache_dir.join(tmp_name);
    let safe_tmp = prepare_ffmpeg_output_path(&tmp_path)?;

    let mut cmd = build_proxy_ffmpeg_command(
        ffmpeg_path,
        safe_input,
        &safe_tmp,
        strategy,
        has_audio,
        track_index,
    );

    let res = run_command_cancellable(&mut cmd, "ffmpeg generate proxy preview", cancel_flag);
    if let Err(err) = res {
        let _ = std::fs::remove_file(&safe_tmp);
        return Err(err);
    }

    let tmp_size = std::fs::metadata(&safe_tmp).map(|m| m.len()).unwrap_or(0);
    if tmp_size == 0 {
        let _ = std::fs::remove_file(&safe_tmp);
        return Err(SnipFlowError::CommandExecutionFailed {
            command: "ffmpeg generate proxy preview".to_string(),
            exit_code: None,
            stderr: "Generated proxy preview file is empty".to_string(),
        });
    }

    if final_path.exists() {
        let _ = std::fs::remove_file(&final_path);
    }
    if let Err(e) = std::fs::rename(&safe_tmp, &final_path) {
        let _ = std::fs::remove_file(&safe_tmp);
        return Err(e.into());
    }

    let _ = prune_proxy_cache(cache_dir, DEFAULT_PROXY_CACHE_MAX_BYTES);
    Ok((final_path, tmp_size))
}

pub fn generate_proxy_preview_in_dir_cancellable(
    video_path: &Path,
    cache_dir: &Path,
    track_index: Option<usize>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<ProxyPreviewResult> {
    if !video_path.exists() {
        return Err(SnipFlowError::FileNotFound(video_path.to_path_buf()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    let t0 = Instant::now();
    let meta = std::fs::metadata(video_path)?;
    let file_size = meta.len();
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let validation = probe_media_summary(video_path).ok().map(|(v, _)| v);
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    let has_audio = validation.as_ref().is_none_or(|v| v.has_audio);
    let initial_strategy = choose_proxy_strategy(validation.as_ref());
    let initial_name =
        compute_proxy_cache_filename(video_path, file_size, mtime_secs, track_index, initial_strategy);
    let initial_path = cache_dir.join(&initial_name);

    if let Ok(existing) = std::fs::metadata(&initial_path) {
        if existing.is_file() && existing.len() > 0 {
            return Ok(ProxyPreviewResult {
                proxy_path: initial_path.to_string_lossy().to_string(),
                strategy: initial_strategy,
                cache_hit: true,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                file_size_bytes: existing.len(),
            });
        }
    }

    std::fs::create_dir_all(cache_dir)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let safe_input = prepare_ffmpeg_input_path(video_path)?;

    match run_proxy_build_attempt(
        &ffmpeg_path,
        &safe_input,
        cache_dir,
        &initial_name,
        initial_strategy,
        has_audio,
        track_index,
        cancel_flag,
    ) {
        Ok((path, size)) => Ok(ProxyPreviewResult {
            proxy_path: path.to_string_lossy().to_string(),
            strategy: initial_strategy,
            cache_hit: false,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            file_size_bytes: size,
        }),
        Err(SnipFlowError::Cancelled) => Err(SnipFlowError::Cancelled),
        Err(err)
            if matches!(
                initial_strategy,
                ProxyStrategy::RemuxFast | ProxyStrategy::RemuxVideoTranscodeAudio
            ) =>
        {
            log::warn!(
                target: "proxy",
                "Proxy strategy {initial_strategy:?} failed for {}, falling back to TranscodeLightProxy: {err}",
                video_path.display()
            );
            let fallback_strategy = ProxyStrategy::TranscodeLightProxy;
            let fallback_name = compute_proxy_cache_filename(
                video_path,
                file_size,
                mtime_secs,
                track_index,
                fallback_strategy,
            );
            let fallback_path = cache_dir.join(&fallback_name);
            if let Ok(existing) = std::fs::metadata(&fallback_path) {
                if existing.is_file() && existing.len() > 0 {
                    return Ok(ProxyPreviewResult {
                        proxy_path: fallback_path.to_string_lossy().to_string(),
                        strategy: fallback_strategy,
                        cache_hit: true,
                        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                        file_size_bytes: existing.len(),
                    });
                }
            }
            let (path, size) = run_proxy_build_attempt(
                &ffmpeg_path,
                &safe_input,
                cache_dir,
                &fallback_name,
                fallback_strategy,
                has_audio,
                track_index,
                cancel_flag,
            )?;
            Ok(ProxyPreviewResult {
                proxy_path: path.to_string_lossy().to_string(),
                strategy: fallback_strategy,
                cache_hit: false,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                file_size_bytes: size,
            })
        }
        Err(err) => Err(err),
    }
}

pub fn generate_proxy_preview_cancellable(
    video_path: &Path,
    track_index: Option<usize>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<ProxyPreviewResult> {
    let cache_dir = resolve_proxy_cache_dir();
    generate_proxy_preview_in_dir_cancellable(video_path, &cache_dir, track_index, cancel_flag)
}
