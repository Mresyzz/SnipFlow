use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;

use crate::core::ffmpeg::{
    find_binary, prepare_ffmpeg_input_path, run_command_cancellable, SubtitleStreamInfo,
    FFMPEG_PROTOCOL_WHITELIST,
};
use crate::error::{Result, SnipFlowError};

pub fn is_text_subtitle_codec(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_lowercase().as_str(),
        "subrip" | "srt" | "ass" | "ssa" | "webvtt" | "mov_text" | "tx3g" | "text" | "utf8"
    )
}

pub fn normalize_mov_language_tag(lang: &str) -> String {
    let lower = lang.trim().to_ascii_lowercase();
    match lower.as_str() {
        "zho" => "chi".to_string(),
        "ces" => "cze".to_string(),
        "deu" => "ger".to_string(),
        "ell" => "gre".to_string(),
        "eus" => "baq".to_string(),
        "fas" => "per".to_string(),
        "fra" => "fre".to_string(),
        "hye" => "arm".to_string(),
        "isl" => "ice".to_string(),
        "kat" => "geo".to_string(),
        "mkd" => "mac".to_string(),
        "mri" => "mao".to_string(),
        "msa" => "may".to_string(),
        "mya" => "bur".to_string(),
        "nld" => "dut".to_string(),
        "ron" => "rum".to_string(),
        "slk" => "slo".to_string(),
        "sqi" => "alb".to_string(),
        "bod" => "tib".to_string(),
        "cym" => "wel".to_string(),
        _ => lower,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimedTextCue {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssDialogue {
    pub start_cs: i64,
    pub end_cs: i64,
    pub fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssDocument {
    pub prefix_lines: Vec<String>,
    pub event_header_lines: Vec<String>,
    pub suffix_lines: Vec<String>,
    pub start_idx: usize,
    pub end_idx: usize,
    pub field_count: usize,
    pub dialogues: Vec<AssDialogue>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SubtitleRemuxOutcome {
    pub remuxed: bool,
    pub warnings: Vec<String>,
}

fn valid_segments(segments: &[(f64, f64)]) -> Vec<(f64, f64)> {
    segments
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
        .collect()
}

fn parse_srt_timestamp_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim().replace(',', ".");
    let parts: Vec<&str> = trimmed.split(':').collect();
    let (hh, mm, ss) = match parts.as_slice() {
        [mm_s, ss_s] => (
            0_i64,
            mm_s.trim().parse::<i64>().ok()?,
            ss_s.trim().parse::<f64>().ok()?,
        ),
        [hh_s, mm_s, ss_s] => (
            hh_s.trim().parse::<i64>().ok()?,
            mm_s.trim().parse::<i64>().ok()?,
            ss_s.trim().parse::<f64>().ok()?,
        ),
        _ => return None,
    };
    if hh < 0 || mm < 0 || !ss.is_finite() || ss < 0.0 {
        return None;
    }
    let total_ms = (hh as f64 * 3600.0 + mm as f64 * 60.0 + ss) * 1000.0;
    if !total_ms.is_finite() || total_ms < 0.0 {
        return None;
    }
    Some(total_ms.round() as i64)
}

fn format_srt_timestamp_ms(ms: i64) -> String {
    let clamped = ms.max(0);
    let hours = clamped / 3_600_000;
    let rem = clamped % 3_600_000;
    let minutes = rem / 60_000;
    let rem = rem % 60_000;
    let seconds = rem / 1_000;
    let millis = rem % 1_000;
    format!("{hours:02}:{minutes:02}:{seconds:02},{millis:03}")
}

pub fn parse_srt_cues(raw: &str) -> Vec<TimedTextCue> {
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut cues = Vec::new();

    for block in normalized.split("\n\n") {
        let raw_lines: Vec<&str> = block.lines().collect();
        let Some(timing_idx) = raw_lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let timing_line = raw_lines[timing_idx];
        let Some((left, right_all)) = timing_line.split_once("-->") else {
            continue;
        };
        let Some(start_ms) = parse_srt_timestamp_ms(left) else {
            continue;
        };
        let Some(right_token) = right_all.split_whitespace().next() else {
            continue;
        };
        let Some(end_ms) = parse_srt_timestamp_ms(right_token) else {
            continue;
        };
        if end_ms <= start_ms {
            continue;
        }
        let body = raw_lines[timing_idx + 1..]
            .iter()
            .map(|l| l.trim_end())
            .collect::<Vec<_>>()
            .join("\n");
        let text = body.trim().to_string();
        if text.is_empty() {
            continue;
        }
        cues.push(TimedTextCue {
            start_ms,
            end_ms,
            text,
        });
    }

    cues
}

pub fn remap_srt_cues(cues: &[TimedTextCue], segments: &[(f64, f64)]) -> Vec<TimedTextCue> {
    let segs = valid_segments(segments);
    if cues.is_empty() || segs.is_empty() {
        return Vec::new();
    }

    let mut mapped: Vec<(i64, i64, usize, usize, String)> = Vec::new();
    let mut out_offset_sec = 0.0_f64;

    for (seg_idx, &(s, e)) in segs.iter().enumerate() {
        let seg_start_ms = s * 1000.0;
        let seg_end_ms = e * 1000.0;
        let offset_ms = out_offset_sec * 1000.0;

        for (orig_idx, cue) in cues.iter().enumerate() {
            if cue.end_ms <= cue.start_ms || cue.text.trim().is_empty() {
                continue;
            }
            let clip_start = (cue.start_ms as f64).max(seg_start_ms);
            let clip_end = (cue.end_ms as f64).min(seg_end_ms);
            if clip_end <= clip_start {
                continue;
            }
            let new_start_ms = (offset_ms + (clip_start - seg_start_ms)).round() as i64;
            let new_end_ms = (offset_ms + (clip_end - seg_start_ms)).round() as i64;
            if new_end_ms <= new_start_ms {
                continue;
            }
            mapped.push((
                new_start_ms,
                new_end_ms,
                seg_idx,
                orig_idx,
                cue.text.clone(),
            ));
        }

        out_offset_sec += e - s;
    }

    mapped.sort_by_key(|(start_ms, end_ms, seg_idx, orig_idx, _)| {
        (*start_ms, *end_ms, *seg_idx, *orig_idx)
    });

    mapped
        .into_iter()
        .map(|(start_ms, end_ms, _, _, text)| TimedTextCue {
            start_ms,
            end_ms,
            text,
        })
        .collect()
}

pub fn normalize_mov_text_cues(cues: &[TimedTextCue]) -> Vec<TimedTextCue> {
    let mut sorted: Vec<TimedTextCue> = cues
        .iter()
        .filter(|c| c.end_ms > c.start_ms && !c.text.trim().is_empty())
        .cloned()
        .collect();
    sorted.sort_by_key(|c| c.start_ms);

    let mut out: Vec<TimedTextCue> = Vec::with_capacity(sorted.len());
    for cue in sorted {
        if let Some(prev) = out.last_mut() {
            if cue.start_ms == prev.start_ms {
                if prev.text != cue.text {
                    prev.text.push('\n');
                    prev.text.push_str(&cue.text);
                }
                prev.end_ms = prev.end_ms.max(cue.end_ms);
                continue;
            }
            if cue.start_ms < prev.end_ms {
                prev.end_ms = cue.start_ms;
            }
        }
        out.push(cue);
    }
    out
}

pub fn format_srt_cues(cues: &[TimedTextCue]) -> String {
    let mut out = String::new();
    let mut index = 1usize;
    for cue in cues {
        if cue.end_ms <= cue.start_ms || cue.text.trim().is_empty() {
            continue;
        }
        if index > 1 {
            out.push('\n');
        }
        out.push_str(&format!(
            "{index}\n{} --> {}\n{}\n",
            format_srt_timestamp_ms(cue.start_ms),
            format_srt_timestamp_ms(cue.end_ms),
            cue.text.trim()
        ));
        index += 1;
    }
    out
}

fn parse_ass_timestamp_cs(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let parts: Vec<&str> = trimmed.split(':').collect();
    let [hh_s, mm_s, ss_s] = parts.as_slice() else {
        return None;
    };
    let hh = hh_s.trim().parse::<i64>().ok()?;
    let mm = mm_s.trim().parse::<i64>().ok()?;
    let ss = ss_s.trim().parse::<f64>().ok()?;
    if hh < 0 || mm < 0 || !ss.is_finite() || ss < 0.0 {
        return None;
    }
    let total_cs = (hh as f64 * 3600.0 + mm as f64 * 60.0 + ss) * 100.0;
    if !total_cs.is_finite() || total_cs < 0.0 {
        return None;
    }
    Some(total_cs.round() as i64)
}

fn format_ass_timestamp_cs(cs: i64) -> String {
    let clamped = cs.max(0);
    let hours = clamped / 360_000;
    let rem = clamped % 360_000;
    let minutes = rem / 6_000;
    let rem = rem % 6_000;
    let seconds = rem / 100;
    let centis = rem % 100;
    format!("{hours}:{minutes:02}:{seconds:02}.{centis:02}")
}

pub fn parse_ass_document(raw: &str) -> Option<AssDocument> {
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");

    let mut prefix_lines = Vec::new();
    let mut event_header_lines = Vec::new();
    let mut suffix_lines = Vec::new();
    let mut dialogues = Vec::new();

    let mut section = String::new();
    let mut seen_events = false;
    let mut after_events = false;
    let mut start_idx: Option<usize> = None;
    let mut end_idx: Option<usize> = None;
    let mut field_count: Option<usize> = None;

    for line in normalized.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let name = trimmed[1..trimmed.len() - 1].trim().to_ascii_lowercase();
            if name == "events" {
                seen_events = true;
                after_events = false;
            } else if seen_events {
                after_events = true;
            }
            section = name;
            if section == "events" {
                event_header_lines.push(line.to_string());
            } else if after_events {
                suffix_lines.push(line.to_string());
            } else {
                prefix_lines.push(line.to_string());
            }
            continue;
        }

        if section != "events" {
            if after_events {
                suffix_lines.push(line.to_string());
            } else {
                prefix_lines.push(line.to_string());
            }
            continue;
        }

        if let Some(rest) = trimmed
            .strip_prefix("Format:")
            .or_else(|| trimmed.strip_prefix("format:"))
        {
            let cols: Vec<String> = rest
                .split(',')
                .map(|c| c.trim().to_ascii_lowercase())
                .collect();
            start_idx = cols.iter().position(|c| c == "start");
            end_idx = cols.iter().position(|c| c == "end");
            field_count = Some(cols.len());
            event_header_lines.push(line.to_string());
            continue;
        }

        if let Some(rest) = trimmed
            .strip_prefix("Dialogue:")
            .or_else(|| trimmed.strip_prefix("dialogue:"))
        {
            let (Some(s_i), Some(e_i), Some(count)) = (start_idx, end_idx, field_count) else {
                continue;
            };
            if count == 0 || s_i >= count || e_i >= count {
                continue;
            }
            let raw_fields: Vec<String> = rest
                .trim_start()
                .splitn(count, ',')
                .map(|s| s.to_string())
                .collect();
            if raw_fields.len() != count {
                continue;
            }
            let (Some(start_cs), Some(end_cs)) = (
                parse_ass_timestamp_cs(&raw_fields[s_i]),
                parse_ass_timestamp_cs(&raw_fields[e_i]),
            ) else {
                continue;
            };
            if end_cs <= start_cs {
                continue;
            }
            dialogues.push(AssDialogue {
                start_cs,
                end_cs,
                fields: raw_fields,
            });
            continue;
        }

        if !trimmed.is_empty() {
            event_header_lines.push(line.to_string());
        }
    }

    if !seen_events {
        return None;
    }

    Some(AssDocument {
        prefix_lines,
        event_header_lines,
        suffix_lines,
        start_idx: start_idx?,
        end_idx: end_idx?,
        field_count: field_count?,
        dialogues,
    })
}

pub fn remap_ass_document(doc: &AssDocument, segments: &[(f64, f64)]) -> AssDocument {
    let segs = valid_segments(segments);
    let mut mapped: Vec<(i64, i64, usize, usize, Vec<String>)> = Vec::new();
    let mut out_offset_sec = 0.0_f64;

    for (seg_idx, &(s, e)) in segs.iter().enumerate() {
        let seg_start_cs = s * 100.0;
        let seg_end_cs = e * 100.0;
        let offset_cs = out_offset_sec * 100.0;

        for (orig_idx, dlg) in doc.dialogues.iter().enumerate() {
            if dlg.end_cs <= dlg.start_cs {
                continue;
            }
            let clip_start = (dlg.start_cs as f64).max(seg_start_cs);
            let clip_end = (dlg.end_cs as f64).min(seg_end_cs);
            if clip_end <= clip_start {
                continue;
            }
            let new_start_cs = (offset_cs + (clip_start - seg_start_cs)).round() as i64;
            let new_end_cs = (offset_cs + (clip_end - seg_start_cs)).round() as i64;
            if new_end_cs <= new_start_cs {
                continue;
            }
            let mut fields = dlg.fields.clone();
            fields[doc.start_idx] = format_ass_timestamp_cs(new_start_cs);
            fields[doc.end_idx] = format_ass_timestamp_cs(new_end_cs);
            mapped.push((new_start_cs, new_end_cs, seg_idx, orig_idx, fields));
        }

        out_offset_sec += e - s;
    }

    mapped.sort_by_key(|(start_cs, end_cs, seg_idx, orig_idx, _)| {
        (*start_cs, *end_cs, *seg_idx, *orig_idx)
    });

    AssDocument {
        prefix_lines: doc.prefix_lines.clone(),
        event_header_lines: doc.event_header_lines.clone(),
        suffix_lines: doc.suffix_lines.clone(),
        start_idx: doc.start_idx,
        end_idx: doc.end_idx,
        field_count: doc.field_count,
        dialogues: mapped
            .into_iter()
            .map(|(start_cs, end_cs, _, _, fields)| AssDialogue {
                start_cs,
                end_cs,
                fields,
            })
            .collect(),
    }
}

pub fn format_ass_document(doc: &AssDocument) -> String {
    let mut lines: Vec<String> = Vec::with_capacity(
        doc.prefix_lines.len()
            + doc.event_header_lines.len()
            + doc.dialogues.len()
            + doc.suffix_lines.len(),
    );
    lines.extend(doc.prefix_lines.iter().cloned());
    lines.extend(doc.event_header_lines.iter().cloned());
    for dlg in &doc.dialogues {
        if dlg.end_cs <= dlg.start_cs || dlg.fields.len() != doc.field_count {
            continue;
        }
        lines.push(format!("Dialogue: {}", dlg.fields.join(",")));
    }
    lines.extend(doc.suffix_lines.iter().cloned());
    format!("{}\n", lines.join("\n"))
}

struct PreparedSubtitleInput {
    path: PathBuf,
    codec: &'static str,
    language: Option<String>,
    title: Option<String>,
    is_default: bool,
    is_forced: bool,
}

fn extract_subtitle_track_text(
    ffmpeg_path: &Path,
    safe_input: &Path,
    track_index: usize,
    format: &str,
    cancel_flag: Option<&AtomicBool>,
) -> Result<String> {
    let mut cmd = Command::new(ffmpeg_path);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-discard:v",
        "all",
        "-discard:a",
        "all",
        "-i",
    ]);
    cmd.arg(safe_input);
    cmd.args([
        "-map",
        &format!("0:s:{track_index}"),
        "-vn",
        "-an",
        "-f",
        format,
        "pipe:1",
    ]);
    let output = run_command_cancellable(&mut cmd, "ffmpeg extract subtitle track", cancel_flag)?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn remux_exact_subtitles_timeline(
    video_path: &Path,
    segments: &[(f64, f64)],
    av_merged_path: &Path,
    staged_final_path: &Path,
    ext_str: &str,
    subtitle_tracks: &[SubtitleStreamInfo],
    sub_tmp_dir: &Path,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SubtitleRemuxOutcome> {
    if subtitle_tracks.is_empty() {
        return Ok(SubtitleRemuxOutcome::default());
    }

    let mut warnings = Vec::new();
    let target_ext = ext_str.trim().trim_start_matches('.').to_ascii_lowercase();
    if !matches!(target_ext.as_str(), "mkv" | "mov") {
        warnings.push(format!(
            "Skipped {} subtitle track(s): .{target_ext} container does not support remuxing source subtitles",
            subtitle_tracks.len()
        ));
        return Ok(SubtitleRemuxOutcome {
            remuxed: false,
            warnings,
        });
    }

    let safe_input = prepare_ffmpeg_input_path(video_path)?;
    let ffmpeg_path = find_binary("ffmpeg")?;
    let mut prepared: Vec<PreparedSubtitleInput> = Vec::with_capacity(subtitle_tracks.len());

    for track in subtitle_tracks {
        let codec_lower = track.codec.trim().to_ascii_lowercase();
        if !is_text_subtitle_codec(&codec_lower) {
            warnings.push(format!(
                "Skipped subtitle track #{} ({codec_lower}): non-text subtitle format is not supported in exact timeline mode",
                track.track_index + 1
            ));
            continue;
        }

        let is_ass_source = matches!(codec_lower.as_str(), "ass" | "ssa");
        let want_ass_out = target_ext == "mkv" && is_ass_source;
        let mut wrote_track = false;

        if want_ass_out {
            match extract_subtitle_track_text(
                &ffmpeg_path,
                &safe_input,
                track.track_index,
                "ass",
                cancel_flag,
            ) {
                Ok(raw_ass) => {
                    if let Some(doc) = parse_ass_document(&raw_ass) {
                        let remapped = remap_ass_document(&doc, segments);
                        if !remapped.dialogues.is_empty() {
                            let sub_path =
                                sub_tmp_dir.join(format!("sub_track_{:03}.ass", track.track_index));
                            std::fs::write(&sub_path, format_ass_document(&remapped))?;
                            prepared.push(PreparedSubtitleInput {
                                path: sub_path,
                                codec: "ass",
                                language: track.language.clone(),
                                title: track.title.clone(),
                                is_default: track.is_default,
                                is_forced: track.is_forced,
                            });
                        }
                        wrote_track = true;
                    } else {
                        warnings.push(format!(
                            "Subtitle track #{} ({codec_lower}): failed to parse ASS script header; falling back to plain SRT text",
                            track.track_index + 1
                        ));
                    }
                }
                Err(SnipFlowError::Cancelled) => return Err(SnipFlowError::Cancelled),
                Err(err) => {
                    warnings.push(format!(
                        "Subtitle track #{} ({codec_lower}): ASS extraction failed ({err}); falling back to plain SRT text",
                        track.track_index + 1
                    ));
                }
            }
        }

        if !wrote_track {
            if target_ext == "mov" && is_ass_source {
                warnings.push(format!(
                    "Subtitle track #{} ({codec_lower}): converted to plain mov_text for .mov container; advanced ASS styling may be simplified",
                    track.track_index + 1
                ));
            }
            match extract_subtitle_track_text(
                &ffmpeg_path,
                &safe_input,
                track.track_index,
                "srt",
                cancel_flag,
            ) {
                Ok(raw_srt) => {
                    let parsed = parse_srt_cues(&raw_srt);
                    let mut remapped = remap_srt_cues(&parsed, segments);
                    if target_ext == "mov" {
                        remapped = normalize_mov_text_cues(&remapped);
                    }
                    if !remapped.is_empty() {
                        let sub_path =
                            sub_tmp_dir.join(format!("sub_track_{:03}.srt", track.track_index));
                        std::fs::write(&sub_path, format_srt_cues(&remapped))?;
                        prepared.push(PreparedSubtitleInput {
                            path: sub_path,
                            codec: if target_ext == "mov" {
                                "mov_text"
                            } else {
                                "srt"
                            },
                            language: track.language.clone(),
                            title: track.title.clone(),
                            is_default: track.is_default,
                            is_forced: track.is_forced,
                        });
                    }
                }
                Err(SnipFlowError::Cancelled) => return Err(SnipFlowError::Cancelled),
                Err(err) => {
                    warnings.push(format!(
                        "Skipped subtitle track #{} ({codec_lower}): extraction failed ({err})",
                        track.track_index + 1
                    ));
                }
            }
        }
    }

    if prepared.is_empty() {
        return Ok(SubtitleRemuxOutcome {
            remuxed: false,
            warnings,
        });
    }

    let mut cmd = Command::new(&ffmpeg_path);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        FFMPEG_PROTOCOL_WHITELIST,
        "-i",
    ]);
    cmd.arg(av_merged_path);
    for sub in &prepared {
        cmd.arg("-i").arg(&sub.path);
    }

    cmd.args(["-map", "0:v?", "-map", "0:a?"]);
    for idx in 0..prepared.len() {
        cmd.args(["-map", &format!("{}:0", idx + 1)]);
    }
    cmd.args(["-c:v", "copy", "-c:a", "copy"]);

    for (idx, sub) in prepared.iter().enumerate() {
        cmd.args([format!("-c:s:{idx}"), sub.codec.to_string()]);
        if let Some(ref lang) = sub.language {
            let normalized = if target_ext == "mov" {
                normalize_mov_language_tag(lang)
            } else {
                lang.trim().to_string()
            };
            if !normalized.is_empty() {
                cmd.args([
                    format!("-metadata:s:s:{idx}"),
                    format!("language={normalized}"),
                ]);
            }
        }
        if let Some(ref title) = sub.title {
            let trimmed = title.trim();
            if !trimmed.is_empty() {
                cmd.args([format!("-metadata:s:s:{idx}"), format!("title={trimmed}")]);
                if target_ext == "mov" {
                    cmd.args([
                        format!("-metadata:s:s:{idx}"),
                        format!("handler_name={trimmed}"),
                    ]);
                }
            }
        }
        let disp = match (sub.is_default, sub.is_forced) {
            (true, true) => "default+forced",
            (true, false) => "default",
            (false, true) => "forced",
            (false, false) => "0",
        };
        cmd.args([format!("-disposition:s:{idx}"), disp.to_string()]);
    }

    if target_ext == "mov" {
        cmd.args(["-movflags", "+faststart"]);
    }
    cmd.arg(staged_final_path);

    match run_command_cancellable(&mut cmd, "ffmpeg mux remapped subtitles", cancel_flag) {
        Ok(_) => Ok(SubtitleRemuxOutcome {
            remuxed: true,
            warnings,
        }),
        Err(SnipFlowError::Cancelled) => {
            let _ = std::fs::remove_file(staged_final_path);
            Err(SnipFlowError::Cancelled)
        }
        Err(err) => {
            let _ = std::fs::remove_file(staged_final_path);
            warnings.push(format!(
                "Failed to mux remapped subtitles ({err}); exported video and audio only"
            ));
            Ok(SubtitleRemuxOutcome {
                remuxed: false,
                warnings,
            })
        }
    }
}
