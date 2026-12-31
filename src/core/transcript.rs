use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::core::ffmpeg::{
    find_binary, get_internal_bin_dir, prepare_ffmpeg_input_path, prepare_ffmpeg_output_path,
    run_command_cancellable, FFMPEG_PROTOCOL_WHITELIST,
};
use crate::error::{Result, SnipFlowError};

const DEFAULT_EN_FILLERS: &[&str] = &[
    "um",
    "uh",
    "uhh",
    "umm",
    "er",
    "erm",
    "ah",
    "ahh",
    "hmm",
    "hm",
    "mm",
    "mhm",
    "you know",
    "i mean",
    "like",
    "basically",
    "actually",
    "sort of",
    "kind of",
    "well",
    "so",
];

const DEFAULT_ZH_FILLERS: &[&str] = &[
    "嗯",
    "啊",
    "呃",
    "额",
    "哦",
    "唉",
    "哎",
    "那个",
    "就是",
    "就是说",
    "然后",
    "然后呢",
    "这个",
    "对吧",
    "对不对",
    "其实吧",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptCue {
    pub index: usize,
    pub start: f64,
    pub end: f64,
    pub text: String,
    pub is_filler: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptDocument {
    pub source_format: String,
    pub cues: Vec<TranscriptCue>,
    pub filler_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WhisperStatus {
    pub available: bool,
    pub binary_path: Option<String>,
    pub default_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WhisperOptions {
    pub binary_path: Option<PathBuf>,
    pub model_path: PathBuf,
    pub language: Option<String>,
    pub track_index: Option<usize>,
}

struct WhisperTempDir(PathBuf);

impl WhisperTempDir {
    fn create() -> Result<Self> {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("snipflow_whisper_{}_{ts}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for WhisperTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn parse_subtitle_timestamp(raw: &str) -> Option<f64> {
    let trimmed = raw.trim().replace(',', ".");
    let parts: Vec<&str> = trimmed.split(':').collect();
    let (hh, mm, ss) = match parts.as_slice() {
        [mm_s, ss_s] => (
            0.0,
            mm_s.trim().parse::<f64>().ok()?,
            ss_s.trim().parse::<f64>().ok()?,
        ),
        [hh_s, mm_s, ss_s] => (
            hh_s.trim().parse::<f64>().ok()?,
            mm_s.trim().parse::<f64>().ok()?,
            ss_s.trim().parse::<f64>().ok()?,
        ),
        _ => return None,
    };
    if !hh.is_finite() || !mm.is_finite() || !ss.is_finite() || hh < 0.0 || mm < 0.0 || ss < 0.0 {
        return None;
    }
    Some(hh * 3600.0 + mm * 60.0 + ss)
}

fn strip_simple_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn parse_timing_line(line: &str) -> Option<(f64, f64)> {
    let (left, right_all) = line.split_once("-->")?;
    let start = parse_subtitle_timestamp(left)?;
    let right_token = right_all.split_whitespace().next()?;
    let end = parse_subtitle_timestamp(right_token)?;
    (end > start).then_some((start, end))
}

pub fn parse_srt_str(content: &str) -> Vec<TranscriptCue> {
    let normalized = content.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut cues = Vec::new();

    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        if lines.is_empty() {
            continue;
        }
        let Some(timing_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start, end)) = parse_timing_line(lines[timing_idx]) else {
            continue;
        };
        let raw_text = lines[timing_idx + 1..].join(" ");
        let text = strip_simple_tags(&raw_text);
        if text.is_empty() {
            continue;
        }
        cues.push(TranscriptCue {
            index: cues.len(),
            start,
            end,
            text,
            is_filler: false,
        });
    }

    cues
}

pub fn parse_vtt_str(content: &str) -> Vec<TranscriptCue> {
    let normalized = content.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut cues = Vec::new();

    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        if lines.is_empty() {
            continue;
        }
        let first = lines[0];
        if first.starts_with("WEBVTT")
            || first.starts_with("NOTE")
            || first.starts_with("STYLE")
            || first.starts_with("REGION")
        {
            continue;
        }
        let Some(timing_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let Some((start, end)) = parse_timing_line(lines[timing_idx]) else {
            continue;
        };
        let raw_text = lines[timing_idx + 1..].join(" ");
        let text = strip_simple_tags(&raw_text);
        if text.is_empty() {
            continue;
        }
        cues.push(TranscriptCue {
            index: cues.len(),
            start,
            end,
            text,
            is_filler: false,
        });
    }

    cues
}

pub fn parse_whisper_json_str(content: &str) -> Result<Vec<TranscriptCue>> {
    let cleaned = content.trim_start_matches('\u{feff}');
    let root: serde_json::Value = serde_json::from_str(cleaned)
        .map_err(|e| SnipFlowError::ParseError(format!("Invalid JSON transcript: {e}")))?;

    let mut cues = Vec::new();

    if let Some(items) = root.get("transcription").and_then(|v| v.as_array()) {
        for item in items {
            let start = item
                .get("offsets")
                .and_then(|o| o.get("from"))
                .and_then(|v| v.as_f64())
                .map(|ms| ms / 1000.0)
                .or_else(|| {
                    item.get("timestamps")
                        .and_then(|t| t.get("from"))
                        .and_then(|v| v.as_str())
                        .and_then(parse_subtitle_timestamp)
                });
            let end = item
                .get("offsets")
                .and_then(|o| o.get("to"))
                .and_then(|v| v.as_f64())
                .map(|ms| ms / 1000.0)
                .or_else(|| {
                    item.get("timestamps")
                        .and_then(|t| t.get("to"))
                        .and_then(|v| v.as_str())
                        .and_then(parse_subtitle_timestamp)
                });
            let text = item
                .get("text")
                .and_then(|v| v.as_str())
                .map(strip_simple_tags)
                .unwrap_or_default();

            if let (Some(s), Some(e)) = (start, end) {
                if s.is_finite() && e.is_finite() && e > s && !text.is_empty() {
                    cues.push(TranscriptCue {
                        index: cues.len(),
                        start: s.max(0.0),
                        end: e,
                        text,
                        is_filler: false,
                    });
                }
            }
        }
        return Ok(cues);
    }

    if let Some(items) = root.get("segments").and_then(|v| v.as_array()) {
        for item in items {
            let start = item.get("start").and_then(|v| v.as_f64());
            let end = item.get("end").and_then(|v| v.as_f64());
            let text = item
                .get("text")
                .and_then(|v| v.as_str())
                .map(strip_simple_tags)
                .unwrap_or_default();
            if let (Some(s), Some(e)) = (start, end) {
                if s.is_finite() && e.is_finite() && e > s && !text.is_empty() {
                    cues.push(TranscriptCue {
                        index: cues.len(),
                        start: s.max(0.0),
                        end: e,
                        text,
                        is_filler: false,
                    });
                }
            }
        }
        return Ok(cues);
    }

    Err(SnipFlowError::ParseError(
        "JSON transcript missing 'transcription' or 'segments' array".to_string(),
    ))
}

fn is_separator_or_punct(ch: char) -> bool {
    ch.is_whitespace()
        || ch.is_ascii_punctuation()
        || matches!(
            ch,
            '，' | '。'
                | '！'
                | '？'
                | '；'
                | '：'
                | '、'
                | '“'
                | '”'
                | '‘'
                | '’'
                | '（'
                | '）'
                | '【'
                | '】'
                | '《'
                | '》'
                | '…'
                | '—'
                | '–'
                | '·'
                | '～'
        )
}

fn normalize_filler_phrase(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        if is_separator_or_punct(ch) {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        }
    }
    out.trim().to_string()
}

fn can_segment_cjk_token(token: &str, filler_set: &HashSet<String>) -> bool {
    if filler_set.contains(token) {
        return true;
    }
    let chars: Vec<char> = token.chars().collect();
    let n = chars.len();
    if n == 0 || n > 64 {
        return false;
    }
    let mut dp = vec![false; n + 1];
    dp[0] = true;
    for i in 0..n {
        if !dp[i] {
            continue;
        }
        let mut buf = String::new();
        for j in i..n.min(i + 8) {
            buf.push(chars[j]);
            if filler_set.contains(&buf) {
                dp[j + 1] = true;
            }
        }
    }
    dp[n]
}

/// Returns true only when the entire normalized cue consists solely of filler words/phrases.
pub fn is_filler_cue_text(text: &str, custom_fillers: &[String]) -> bool {
    let normalized = normalize_filler_phrase(text);
    if normalized.is_empty() {
        return false;
    }

    let mut filler_set: HashSet<String> = HashSet::new();
    for &w in DEFAULT_EN_FILLERS.iter().chain(DEFAULT_ZH_FILLERS.iter()) {
        let norm = normalize_filler_phrase(w);
        if !norm.is_empty() {
            filler_set.insert(norm);
        }
    }
    for custom in custom_fillers {
        let norm = normalize_filler_phrase(custom);
        if !norm.is_empty() {
            filler_set.insert(norm);
        }
    }

    let words: Vec<&str> = normalized.split(' ').filter(|w| !w.is_empty()).collect();
    if words.is_empty() {
        return false;
    }

    let n = words.len();
    let mut dp = vec![false; n + 1];
    dp[0] = true;
    for i in 0..n {
        if !dp[i] {
            continue;
        }
        // Single-word match (including contiguous CJK filler chains like "那个呃")
        if filler_set.contains(words[i]) || can_segment_cjk_token(words[i], &filler_set) {
            dp[i + 1] = true;
        }
        // Multi-word English/spaced phrase match up to 4 tokens
        let mut phrase = words[i].to_string();
        for j in (i + 1)..n.min(i + 4) {
            phrase.push(' ');
            phrase.push_str(words[j]);
            if filler_set.contains(&phrase) {
                dp[j + 1] = true;
            }
        }
    }

    dp[n]
}

pub fn parse_transcript_str(
    content: &str,
    ext_hint: Option<&str>,
    custom_fillers: &[String],
) -> Result<TranscriptDocument> {
    let trimmed = content.trim_start_matches('\u{feff}').trim_start();
    let detected_fmt = match ext_hint
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .as_deref()
    {
        Some("json") => "json",
        Some("vtt") => "vtt",
        Some("srt") => "srt",
        _ => {
            if trimmed.starts_with('{') {
                "json"
            } else if trimmed.starts_with("WEBVTT") {
                "vtt"
            } else {
                "srt"
            }
        }
    };

    let mut cues = match detected_fmt {
        "json" => parse_whisper_json_str(content)?,
        "vtt" => parse_vtt_str(content),
        _ => parse_srt_str(content),
    };

    let mut filler_count = 0usize;
    for (idx, cue) in cues.iter_mut().enumerate() {
        cue.index = idx;
        cue.is_filler = is_filler_cue_text(&cue.text, custom_fillers);
        if cue.is_filler {
            filler_count += 1;
        }
    }

    Ok(TranscriptDocument {
        source_format: detected_fmt.to_string(),
        cues,
        filler_count,
    })
}

pub fn load_transcript_file(path: &Path, custom_fillers: &[String]) -> Result<TranscriptDocument> {
    if !path.exists() {
        return Err(SnipFlowError::FileNotFound(path.to_path_buf()));
    }
    let content = std::fs::read_to_string(path)?;
    let ext_hint = path.extension().and_then(|e| e.to_str());
    parse_transcript_str(&content, ext_hint, custom_fillers)
}

pub fn build_transcript_cut_segments(
    cues: &[TranscriptCue],
    keep_indices: &[usize],
    total_duration: f64,
    padding_sec: f64,
    merge_gap_sec: f64,
) -> Vec<(f64, f64)> {
    let keep_set: HashSet<usize> = keep_indices.iter().copied().collect();
    let pad = padding_sec.max(0.0);
    let merge_gap = merge_gap_sec.max(0.0);
    let has_cap = total_duration.is_finite() && total_duration > 0.0;

    let mut ranges: Vec<(f64, f64)> = cues
        .iter()
        .filter(|c| keep_set.contains(&c.index))
        .filter_map(|c| {
            let start = (c.start - pad).max(0.0);
            let mut end = c.end + pad;
            if has_cap {
                end = end.min(total_duration);
            }
            (end > start).then_some((start, end))
        })
        .collect();

    if ranges.is_empty() {
        return Vec::new();
    }

    ranges.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
    let mut merged: Vec<(f64, f64)> = Vec::with_capacity(ranges.len());
    for (s, e) in ranges {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 + merge_gap {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }

    merged
}

pub fn subtract_cut_intervals(
    active: &[(f64, f64)],
    removals: &[(f64, f64)],
    min_clip_sec: f64,
) -> Vec<(f64, f64)> {
    if active.is_empty() {
        return Vec::new();
    }
    let min_dur = min_clip_sec.max(0.0);
    let mut rem: Vec<(f64, f64)> = removals
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && e > s)
        .collect();
    if rem.is_empty() {
        return active.to_vec();
    }
    rem.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));

    let mut result = Vec::new();
    for &(as_start, as_end) in active {
        if as_end <= as_start {
            continue;
        }
        let mut cursor = as_start;
        for &(rs, re) in &rem {
            if re <= cursor {
                continue;
            }
            if rs >= as_end {
                break;
            }
            if rs > cursor {
                let seg_end = rs.min(as_end);
                if seg_end - cursor >= min_dur {
                    result.push((cursor, seg_end));
                }
            }
            cursor = cursor.max(re);
            if cursor >= as_end {
                break;
            }
        }
        if as_end - cursor >= min_dur {
            result.push((cursor, as_end));
        }
    }

    result
}

pub fn generate_titled_youtube_chapters(segments: &[(f64, f64)], cues: &[TranscriptCue]) -> String {
    let valid: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
        .collect();
    if valid.is_empty() {
        return String::new();
    }

    let total_exported_sec: f64 = valid.iter().map(|&(s, e)| e - s).sum();
    let use_hours = total_exported_sec >= 3600.0;
    let mut lines = Vec::with_capacity(valid.len());
    let mut cursor = 0.0_f64;

    for (idx, (s, e)) in valid.into_iter().enumerate() {
        let total_sec = cursor.round().max(0.0) as u64;
        let hh = total_sec / 3600;
        let mm = (total_sec % 3600) / 60;
        let ss = total_sec % 60;
        let stamp = if use_hours {
            format!("{hh:02}:{mm:02}:{ss:02}")
        } else {
            format!("{mm:02}:{ss:02}")
        };

        let title = cues
            .iter()
            .find(|c| !c.is_filler && c.end > s && c.start < e && !c.text.trim().is_empty())
            .map(|c| {
                let clean = c.text.split_whitespace().collect::<Vec<_>>().join(" ");
                let mut chars = clean.chars();
                let short: String = chars.by_ref().take(48).collect();
                short.trim().to_string()
            })
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| format!("Part {}", idx + 1));

        lines.push(format!("{stamp} {title}"));
        cursor += e - s;
    }

    lines.join("\n")
}

fn format_srt_timestamp(sec: f64) -> String {
    let total_ms = (sec.max(0.0) * 1000.0).round() as u64;
    let ms = total_ms % 1000;
    let total_s = total_ms / 1000;
    let ss = total_s % 60;
    let mm = (total_s / 60) % 60;
    let hh = total_s / 3600;
    format!("{hh:02}:{mm:02}:{ss:02},{ms:03}")
}

pub fn format_srt_from_cues(cues: &[TranscriptCue]) -> String {
    let mut blocks = Vec::with_capacity(cues.len());
    for (idx, cue) in cues.iter().enumerate() {
        blocks.push(format!(
            "{}\n{} --> {}\n{}",
            idx + 1,
            format_srt_timestamp(cue.start),
            format_srt_timestamp(cue.end),
            cue.text.trim()
        ));
    }
    let mut out = blocks.join("\n\n");
    if !out.is_empty() {
        out.push('\n');
    }
    out
}

fn executable_candidates(base_names: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    for &name in base_names {
        #[cfg(target_os = "windows")]
        {
            out.push(format!("{name}.exe"));
            out.push(name.to_string());
        }
        #[cfg(not(target_os = "windows"))]
        {
            out.push(name.to_string());
        }
    }
    out
}

pub fn find_whisper_binary(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }

    if let Ok(env_bin) = std::env::var("SNIPFLOW_WHISPER_BIN") {
        let p = PathBuf::from(env_bin.trim());
        if !env_bin.trim().is_empty() && p.is_file() {
            return Some(p);
        }
    }

    let names = executable_candidates(&["whisper-cli", "whisper-cpp", "whisper"]);
    let internal_dir = get_internal_bin_dir();
    for name in &names {
        let candidate = internal_dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in &names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

pub fn detect_whisper_status() -> WhisperStatus {
    let bin = find_whisper_binary(None);
    let default_model = std::env::var("SNIPFLOW_WHISPER_MODEL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && Path::new(s).is_file());

    WhisperStatus {
        available: bin.is_some(),
        binary_path: bin.map(|p| p.to_string_lossy().to_string()),
        default_model,
    }
}

pub fn transcribe_with_whisper_cancellable(
    media_path: &Path,
    options: &WhisperOptions,
    custom_fillers: &[String],
    cancel_flag: Option<&AtomicBool>,
) -> Result<TranscriptDocument> {
    if !media_path.exists() {
        return Err(SnipFlowError::FileNotFound(media_path.to_path_buf()));
    }
    if !options.model_path.exists() {
        return Err(SnipFlowError::FileNotFound(options.model_path.clone()));
    }
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err(SnipFlowError::Cancelled);
    }

    let Some(whisper_bin) = find_whisper_binary(options.binary_path.as_deref()) else {
        return Err(SnipFlowError::BinaryNotFound {
            binary: "whisper-cli (install in PATH, set SNIPFLOW_WHISPER_BIN, or pass --whisper-bin)".to_string(),
        });
    };

    let tmp = WhisperTempDir::create()?;
    let wav_path = tmp.path().join("audio.wav");
    let out_prefix = tmp.path().join("transcript");
    let out_json = tmp.path().join("transcript.json");

    let safe_input = prepare_ffmpeg_input_path(media_path)?;
    let safe_wav = prepare_ffmpeg_output_path(&wav_path)?;
    let ffmpeg_bin = find_binary("ffmpeg")?;
    let map_arg = format!("0:a:{}?", options.track_index.unwrap_or(0));

    let mut extract_cmd = Command::new(ffmpeg_bin);
    extract_cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-i",
    ]);
    extract_cmd.arg(&safe_input);
    extract_cmd.args([
        "-vn",
        "-map",
        &map_arg,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
    ]);
    extract_cmd.arg(&safe_wav);
    run_command_cancellable(&mut extract_cmd, "ffmpeg extract 16kHz wav for whisper", cancel_flag)?;

    let mut whisper_cmd = Command::new(whisper_bin);
    whisper_cmd.arg("-m").arg(&options.model_path);
    whisper_cmd.arg("-f").arg(&safe_wav);
    if let Some(lang) = options
        .language
        .as_deref()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("auto"))
    {
        whisper_cmd.arg("-l").arg(lang);
    }
    whisper_cmd.arg("-oj").arg("-of").arg(&out_prefix);
    run_command_cancellable(&mut whisper_cmd, "whisper-cli transcribe", cancel_flag)?;

    let raw_json = std::fs::read_to_string(&out_json)?;
    parse_transcript_str(&raw_json, Some("json"), custom_fillers)
}
