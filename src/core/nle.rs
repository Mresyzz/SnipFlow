use std::path::Path;
use crate::core::ffmpeg::parse_time_spec;
use crate::error::{Result, SnipFlowError};

pub fn seconds_to_smpte(sec: f64, fps: u32) -> String {
    let safe_fps = fps.max(1);
    let total_frames = (sec.max(0.0) * (safe_fps as f64)).round() as u64;
    let ff = total_frames % (safe_fps as u64);
    let total_seconds = total_frames / (safe_fps as u64);
    let ss = total_seconds % 60;
    let mm = (total_seconds / 60) % 60;
    let hh = total_seconds / 3600;

    format!("{hh:02}:{mm:02}:{ss:02}:{ff:02}")
}

fn escape_xml_attr(input: &str) -> String {
    let mut escaped = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn percent_encode_uri_path(path_slash: &str) -> String {
    let mut encoded = String::with_capacity(path_slash.len());
    for &b in path_slash.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => {
                encoded.push(b as char);
            }
            _ => {
                use std::fmt::Write;
                let _ = write!(encoded, "%{b:02X}");
            }
        }
    }
    encoded
}

pub fn generate_cmx3600_edl_string_with_mode(
    clip_name: &str,
    segments: &[(f64, f64)],
    fps: u32,
    has_video: bool,
) -> String {
    let safe_fps = fps.max(1);
    let track_col = if has_video { "AA/V" } else { "AA  " };
    let mut lines = Vec::new();
    lines.push(format!("TITLE: SnipFlow_{}", clip_name.replace(' ', "_")));
    lines.push("FCM: NON-DROP FRAME".to_string());
    lines.push(String::new());

    let mut record_timeline_pos = 0.0_f64;
    let mut event_idx = 0usize;

    for &(src_in, src_out) in segments {
        if src_out <= src_in {
            continue;
        }
        event_idx += 1;
        let seg_dur = src_out - src_in;
        let rec_in = record_timeline_pos;
        let rec_out = record_timeline_pos + seg_dur;

        let event_num = format!("{:03}", event_idx.min(999));
        let tc_src_in = seconds_to_smpte(src_in, safe_fps);
        let tc_src_out = seconds_to_smpte(src_out, safe_fps);
        let tc_rec_in = seconds_to_smpte(rec_in, safe_fps);
        let tc_rec_out = seconds_to_smpte(rec_out, safe_fps);

        lines.push(format!(
            "{event_num}  AX       {track_col}  C        {tc_src_in} {tc_src_out} {tc_rec_in} {tc_rec_out}"
        ));
        lines.push(format!("* FROM CLIP NAME: {clip_name}"));
        lines.push(String::new());

        record_timeline_pos = rec_out;
    }

    lines.join("\n")
}

pub fn generate_cmx3600_edl_string(
    clip_name: &str,
    segments: &[(f64, f64)],
    fps: u32,
) -> String {
    generate_cmx3600_edl_string_with_mode(clip_name, segments, fps, true)
}

pub fn export_cmx3600_edl_with_mode(
    video_path: &Path,
    segments: &[(f64, f64)],
    fps: u32,
    has_video: bool,
    output_edl_path: &Path,
) -> Result<()> {
    if segments.is_empty() {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }

    if let Some(parent) = output_edl_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let clip_name = video_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "source.mp4".to_string());

    let content = generate_cmx3600_edl_string_with_mode(&clip_name, segments, fps, has_video);
    std::fs::write(output_edl_path, content)?;
    Ok(())
}

pub fn export_cmx3600_edl(
    video_path: &Path,
    segments: &[(f64, f64)],
    fps: u32,
    output_edl_path: &Path,
) -> Result<()> {
    export_cmx3600_edl_with_mode(video_path, segments, fps, true, output_edl_path)
}

fn format_fcpxml_frame_duration(fps: f64) -> (u64, u64, u32) {
    if (fps - 23.976).abs() < 0.012 {
        (1001, 24000, 24)
    } else if (fps - 29.97).abs() < 0.012 {
        (1001, 30000, 30)
    } else if (fps - 59.94).abs() < 0.012 {
        (1001, 60000, 60)
    } else {
        let safe_fps = if fps.is_finite() && fps > 0.0 {
            fps.round().clamp(1.0, 240.0) as u32
        } else {
            30
        };
        (1, safe_fps as u64, safe_fps)
    }
}

fn quantize_fcpxml_frames(sec: f64, frame_num: u64, frame_den: u64) -> u64 {
    if !sec.is_finite() || sec <= 0.0 {
        return 0;
    }
    ((sec * (frame_den as f64)) / (frame_num as f64))
        .round()
        .max(0.0) as u64
}

fn format_fcpxml_frames_time(frames: u64, frame_num: u64, frame_den: u64) -> String {
    if frames == 0 {
        "0s".to_string()
    } else {
        format!("{}/{frame_den}s", frames * frame_num)
    }
}

pub fn generate_fcpxml_string_full(
    video_path: &Path,
    segments: &[(f64, f64)],
    total_duration: f64,
    width: u32,
    height: u32,
    fps: f64,
    has_video: bool,
) -> String {
    let clip_name = video_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "source.mp4".to_string());

    let raw_path = video_path.to_string_lossy().replace('\\', "/");
    let encoded_path = percent_encode_uri_path(&raw_path);
    let file_uri = if encoded_path.starts_with('/') {
        format!("file://{encoded_path}")
    } else {
        format!("file:///{encoded_path}")
    };

    let escaped_clip_name = escape_xml_attr(&clip_name);
    let escaped_file_uri = escape_xml_attr(&file_uri);

    let safe_width = width.max(1);
    let safe_height = height.max(1);
    let (frame_num, frame_den, fps_label) = format_fcpxml_frame_duration(fps);
    let frame_duration = format!("{frame_num}/{frame_den}s");
    let format_name = format!("FFVideoFormat{safe_height}p{fps_label}");
    let has_video_attr = if has_video { "1" } else { "0" };

    let total_frames = quantize_fcpxml_frames(total_duration.max(1.0), frame_num, frame_den).max(1);
    let asset_duration = format_fcpxml_frames_time(total_frames, frame_num, frame_den);

    let mut spine_items = Vec::new();
    let mut offset_frames: u64 = 0;

    for &(s, e) in segments {
        if !s.is_finite() || !e.is_finite() || e <= s {
            continue;
        }
        let start_frames = quantize_fcpxml_frames(s, frame_num, frame_den);
        let end_frames = quantize_fcpxml_frames(e, frame_num, frame_den);
        let dur_frames = end_frames.saturating_sub(start_frames).max(1);

        let offset_str = format_fcpxml_frames_time(offset_frames, frame_num, frame_den);
        let start_str = format_fcpxml_frames_time(start_frames, frame_num, frame_den);
        let dur_str = format_fcpxml_frames_time(dur_frames, frame_num, frame_den);

        spine_items.push(format!(
            "            <asset-clip name=\"{escaped_clip_name}\" ref=\"r2\" offset=\"{offset_str}\" start=\"{start_str}\" duration=\"{dur_str}\" />"
        ));
        offset_frames += dur_frames;
    }
    let sequence_duration = format_fcpxml_frames_time(offset_frames.max(1), frame_num, frame_den);

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="r1" name="{format_name}" frameDuration="{frame_duration}" width="{safe_width}" height="{safe_height}" />
    <asset id="r2" name="{escaped_clip_name}" src="{escaped_file_uri}" start="0s" duration="{asset_duration}" hasVideo="{has_video_attr}" hasAudio="1" format="r1" />
  </resources>
  <library>
    <event name="SnipFlow Rough Cut">
      <project name="SnipFlow_{escaped_clip_name}">
        <sequence format="r1" duration="{sequence_duration}">
          <spine>
{}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
"#,
        spine_items.join("\n")
    )
}

pub fn generate_fcpxml_string_with_meta(
    video_path: &Path,
    segments: &[(f64, f64)],
    total_duration: f64,
    width: u32,
    height: u32,
    fps: f64,
) -> String {
    generate_fcpxml_string_full(video_path, segments, total_duration, width, height, fps, true)
}

pub fn generate_fcpxml_string(
    video_path: &Path,
    segments: &[(f64, f64)],
    total_duration: f64,
) -> String {
    generate_fcpxml_string_with_meta(video_path, segments, total_duration, 1920, 1080, 30.0)
}

pub fn export_fcpxml_full(
    video_path: &Path,
    segments: &[(f64, f64)],
    total_duration: f64,
    width: u32,
    height: u32,
    fps: f64,
    has_video: bool,
    output_xml_path: &Path,
) -> Result<()> {
    if segments.is_empty() {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }

    if let Some(parent) = output_xml_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let xml = generate_fcpxml_string_full(
        video_path,
        segments,
        total_duration,
        width,
        height,
        fps,
        has_video,
    );
    std::fs::write(output_xml_path, xml)?;
    Ok(())
}

pub fn export_fcpxml_with_meta(
    video_path: &Path,
    segments: &[(f64, f64)],
    total_duration: f64,
    width: u32,
    height: u32,
    fps: f64,
    output_xml_path: &Path,
) -> Result<()> {
    export_fcpxml_full(
        video_path,
        segments,
        total_duration,
        width,
        height,
        fps,
        true,
        output_xml_path,
    )
}

pub fn export_fcpxml(
    video_path: &Path,
    segments: &[(f64, f64)],
    total_duration: f64,
    output_xml_path: &Path,
) -> Result<()> {
    export_fcpxml_with_meta(
        video_path,
        segments,
        total_duration,
        1920,
        1080,
        30.0,
        output_xml_path,
    )
}

pub fn generate_youtube_chapters_string(segments: &[(f64, f64)]) -> String {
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
        lines.push(format!("{stamp} Part {}", idx + 1));
        cursor += e - s;
    }

    lines.join("\n")
}

pub fn generate_segments_csv_string(segments: &[(f64, f64)]) -> String {
    let mut lines = Vec::with_capacity(segments.len() + 1);
    lines.push("start,end,label".to_string());
    let mut clip_idx = 0usize;
    for &(s, e) in segments {
        if !s.is_finite() || !e.is_finite() || s < 0.0 || e <= s {
            continue;
        }
        clip_idx += 1;
        lines.push(format!("{s:.3},{e:.3},Clip {clip_idx}"));
    }
    let mut out = lines.join("\n");
    out.push('\n');
    out
}

pub fn export_segments_csv(segments: &[(f64, f64)], output_csv_path: &Path) -> Result<()> {
    let valid_count = segments
        .iter()
        .filter(|&&(s, e)| s.is_finite() && e.is_finite() && s >= 0.0 && e > s)
        .count();
    if valid_count == 0 {
        return Err(SnipFlowError::InvalidTimeRange { start: 0.0, end: 0.0 });
    }

    if let Some(parent) = output_csv_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let content = generate_segments_csv_string(segments);
    std::fs::write(output_csv_path, content)?;
    Ok(())
}

pub fn parse_segments_csv_str(content: &str, max_duration: f64) -> Vec<(f64, f64)> {
    let has_cap = max_duration.is_finite() && max_duration > 0.0;
    let mut parsed = Vec::new();

    for raw_line in content.trim_start_matches('\u{feff}').lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }

        let cols: Vec<&str> = line
            .split(',')
            .map(|c| c.trim().trim_matches('"').trim())
            .collect();
        if cols.len() < 2 {
            continue;
        }

        let Some(raw_start) = parse_time_spec(cols[0]) else {
            continue;
        };
        let Some(raw_end) = parse_time_spec(cols[1]) else {
            continue;
        };

        let (start, end) = if has_cap {
            (
                raw_start.max(0.0).min(max_duration),
                raw_end.max(0.0).min(max_duration),
            )
        } else {
            (raw_start.max(0.0), raw_end.max(0.0))
        };

        if end > start {
            parsed.push((start, end));
        }
    }

    parsed.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
    parsed
}
