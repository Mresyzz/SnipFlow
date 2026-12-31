use std::path::Path;
use crate::core::ffmpeg::parse_time_spec;
use crate::error::{Result, SnipFlowError};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EdlOptions {
    pub fps: f64,
    pub has_video: bool,
    pub has_audio: bool,
    /// `None` enables SMPTE drop-frame automatically for 29.97/59.94 fps.
    pub drop_frame: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FcpxmlOptions {
    pub total_duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub has_video: bool,
    pub has_audio: bool,
}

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

fn drop_frame_nominal_fps(fps: f64) -> Option<(u64, u64)> {
    if !fps.is_finite() || fps <= 0.0 {
        return None;
    }
    if (fps - 29.97).abs() < 0.02 {
        Some((30, 2))
    } else if (fps - 59.94).abs() < 0.02 {
        Some((60, 4))
    } else {
        None
    }
}

/// Convert seconds to SMPTE drop-frame timecode (`HH:MM:SS;FF`) for 29.97/59.94 fps.
/// Falls back to colon-separated non-drop timecode for other frame rates.
pub fn seconds_to_smpte_drop_frame(sec: f64, fps: f64) -> String {
    let Some((nominal_fps, drop_frames)) = drop_frame_nominal_fps(fps) else {
        let safe_fps = if fps.is_finite() && fps > 0.0 {
            fps.round().clamp(1.0, 240.0) as u32
        } else {
            30
        };
        return seconds_to_smpte(sec, safe_fps);
    };

    let exact_fps = (nominal_fps as f64) * 1000.0 / 1001.0;
    let frame_number = (sec.max(0.0) * exact_fps).round() as u64;

    let frames_per_min = nominal_fps * 60 - drop_frames;
    let frames_per_10min = nominal_fps * 600 - drop_frames * 9;

    let d = frame_number / frames_per_10min;
    let m = frame_number % frames_per_10min;
    let adjusted = if m >= drop_frames {
        frame_number + drop_frames * 9 * d + drop_frames * ((m - drop_frames) / frames_per_min)
    } else {
        frame_number + drop_frames * 9 * d
    };

    let ff = adjusted % nominal_fps;
    let total_seconds = adjusted / nominal_fps;
    let ss = total_seconds % 60;
    let mm = (total_seconds / 60) % 60;
    let hh = total_seconds / 3600;

    format!("{hh:02}:{mm:02}:{ss:02};{ff:02}")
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

fn format_fcpxml_uri_from_str(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        let normalized = rest.replace('\\', "/");
        let trimmed = normalized.trim_start_matches('/');
        return format!("file://{}", percent_encode_uri_path(trimmed));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        let normalized = rest.replace('\\', "/");
        let encoded = percent_encode_uri_path(&normalized);
        return if encoded.starts_with('/') {
            format!("file://{encoded}")
        } else {
            format!("file:///{encoded}")
        };
    }
    if (raw.starts_with(r"\\") && !raw.starts_with(r"\\.\")) || raw.starts_with("//") {
        let normalized = raw.replace('\\', "/");
        let trimmed = normalized.trim_start_matches('/');
        return format!("file://{}", percent_encode_uri_path(trimmed));
    }
    let normalized = raw.replace('\\', "/");
    let encoded = percent_encode_uri_path(&normalized);
    if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

fn resolve_fcpxml_file_uri(video_path: &Path) -> String {
    let abs_path = if video_path.is_absolute() {
        video_path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(video_path))
            .unwrap_or_else(|_| video_path.to_path_buf())
    };
    let raw_lossy = abs_path.to_string_lossy();
    format_fcpxml_uri_from_str(&raw_lossy)
}

pub fn generate_cmx3600_edl_with_options(
    clip_name: &str,
    segments: &[(f64, f64)],
    options: EdlOptions,
) -> String {
    let safe_fps = if options.fps.is_finite() && options.fps > 0.0 {
        options.fps
    } else {
        30.0
    };
    let ndf_fps = safe_fps.round().clamp(1.0, 240.0) as u32;
    let is_df_rate = drop_frame_nominal_fps(safe_fps).is_some();
    let use_drop_frame = options.drop_frame.unwrap_or(is_df_rate) && is_df_rate;
    let track_col = match (options.has_video, options.has_audio) {
        (true, true) => "AA/V",
        (true, false) => "V   ",
        (false, true) => "AA  ",
        (false, false) => "V   ",
    };

    let mut lines = Vec::new();
    lines.push(format!("TITLE: SnipFlow_{}", clip_name.replace(' ', "_")));
    lines.push(
        if use_drop_frame {
            "FCM: DROP FRAME"
        } else {
            "FCM: NON-DROP FRAME"
        }
        .to_string(),
    );
    lines.push(String::new());

    let fmt_tc = |sec: f64| {
        if use_drop_frame {
            seconds_to_smpte_drop_frame(sec, safe_fps)
        } else {
            seconds_to_smpte(sec, ndf_fps)
        }
    };

    let mut record_timeline_pos = 0.0_f64;
    let mut event_idx = 0usize;

    for &(src_in, src_out) in segments {
        if !src_in.is_finite() || !src_out.is_finite() || src_out <= src_in {
            continue;
        }
        event_idx += 1;
        let seg_dur = src_out - src_in;
        let rec_in = record_timeline_pos;
        let rec_out = record_timeline_pos + seg_dur;

        let event_num = format!("{event_idx:03}");
        let tc_src_in = fmt_tc(src_in);
        let tc_src_out = fmt_tc(src_out);
        let tc_rec_in = fmt_tc(rec_in);
        let tc_rec_out = fmt_tc(rec_out);

        lines.push(format!(
            "{event_num}  AX       {track_col}  C        {tc_src_in} {tc_src_out} {tc_rec_in} {tc_rec_out}"
        ));
        lines.push(format!("* FROM CLIP NAME: {clip_name}"));
        lines.push(String::new());

        record_timeline_pos = rec_out;
    }

    lines.join("\n")
}

pub fn generate_cmx3600_edl_string_with_mode(
    clip_name: &str,
    segments: &[(f64, f64)],
    fps: u32,
    has_video: bool,
) -> String {
    generate_cmx3600_edl_with_options(
        clip_name,
        segments,
        EdlOptions {
            fps: fps.max(1) as f64,
            has_video,
            has_audio: true,
            drop_frame: Some(false),
        },
    )
}

pub fn generate_cmx3600_edl_string(
    clip_name: &str,
    segments: &[(f64, f64)],
    fps: u32,
) -> String {
    generate_cmx3600_edl_string_with_mode(clip_name, segments, fps, true)
}

pub fn export_cmx3600_edl_with_options(
    video_path: &Path,
    segments: &[(f64, f64)],
    options: EdlOptions,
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

    let content = generate_cmx3600_edl_with_options(&clip_name, segments, options);
    std::fs::write(output_edl_path, content)?;
    Ok(())
}

pub fn export_cmx3600_edl_with_mode(
    video_path: &Path,
    segments: &[(f64, f64)],
    fps: u32,
    has_video: bool,
    output_edl_path: &Path,
) -> Result<()> {
    export_cmx3600_edl_with_options(
        video_path,
        segments,
        EdlOptions {
            fps: fps.max(1) as f64,
            has_video,
            has_audio: true,
            drop_frame: Some(false),
        },
        output_edl_path,
    )
}

pub fn export_cmx3600_edl(
    video_path: &Path,
    segments: &[(f64, f64)],
    fps: u32,
    output_edl_path: &Path,
) -> Result<()> {
    export_cmx3600_edl_with_mode(video_path, segments, fps, true, output_edl_path)
}

fn format_fcpxml_frame_duration(fps: f64) -> (u64, u64, Option<&'static str>) {
    if (fps - 23.976).abs() < 0.012 {
        (1001, 24000, Some("2398"))
    } else if (fps - 24.0).abs() < 0.012 {
        (1, 24, Some("24"))
    } else if (fps - 25.0).abs() < 0.012 {
        (1, 25, Some("25"))
    } else if (fps - 29.97).abs() < 0.012 {
        (1001, 30000, Some("2997"))
    } else if (fps - 30.0).abs() < 0.012 {
        (1, 30, Some("30"))
    } else if (fps - 50.0).abs() < 0.012 {
        (1, 50, Some("50"))
    } else if (fps - 59.94).abs() < 0.012 {
        (1001, 60000, Some("5994"))
    } else if (fps - 60.0).abs() < 0.012 {
        (1, 60, Some("60"))
    } else {
        let safe_fps = if fps.is_finite() && fps > 0.0 {
            fps.round().clamp(1.0, 240.0) as u32
        } else {
            30
        };
        (1, safe_fps as u64, None)
    }
}

fn format_fcpxml_format_name(width: u32, height: u32, fps_tag: Option<&str>) -> String {
    let is_standard_16_9 = matches!((width, height), (1280, 720) | (1920, 1080) | (3840, 2160));
    match (is_standard_16_9, fps_tag) {
        (true, Some(tag)) => format!("FFVideoFormat{height}p{tag}"),
        _ => "FFVideoFormatRateUndefined".to_string(),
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

pub fn generate_fcpxml_with_options(
    video_path: &Path,
    segments: &[(f64, f64)],
    options: FcpxmlOptions,
) -> String {
    let clip_name = video_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "source.mp4".to_string());

    let file_uri = resolve_fcpxml_file_uri(video_path);
    let escaped_clip_name = escape_xml_attr(&clip_name);
    let escaped_file_uri = escape_xml_attr(&file_uri);

    let safe_width = options.width.max(1);
    let safe_height = options.height.max(1);
    let (frame_num, frame_den, fps_tag) = format_fcpxml_frame_duration(options.fps);
    let frame_duration = format!("{frame_num}/{frame_den}s");
    let format_name = format_fcpxml_format_name(safe_width, safe_height, fps_tag);
    let has_video_attr = if options.has_video { "1" } else { "0" };
    let has_audio_attr = if options.has_audio { "1" } else { "0" };

    let total_frames =
        quantize_fcpxml_frames(options.total_duration.max(1.0), frame_num, frame_den).max(1);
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
    <asset id="r2" name="{escaped_clip_name}" src="{escaped_file_uri}" start="0s" duration="{asset_duration}" hasVideo="{has_video_attr}" hasAudio="{has_audio_attr}" format="r1" />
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

#[allow(clippy::too_many_arguments)]
pub fn generate_fcpxml_string_full(
    video_path: &Path,
    segments: &[(f64, f64)],
    total_duration: f64,
    width: u32,
    height: u32,
    fps: f64,
    has_video: bool,
) -> String {
    generate_fcpxml_with_options(
        video_path,
        segments,
        FcpxmlOptions {
            total_duration,
            width,
            height,
            fps,
            has_video,
            has_audio: true,
        },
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

pub fn export_fcpxml_with_options(
    video_path: &Path,
    segments: &[(f64, f64)],
    options: FcpxmlOptions,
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

    let xml = generate_fcpxml_with_options(video_path, segments, options);
    std::fs::write(output_xml_path, xml)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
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
    export_fcpxml_with_options(
        video_path,
        segments,
        FcpxmlOptions {
            total_duration,
            width,
            height,
            fps,
            has_video,
            has_audio: true,
        },
        output_xml_path,
    )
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

#[cfg(test)]
mod tests {
    use super::format_fcpxml_uri_from_str;

    #[test]
    fn test_format_fcpxml_uri_cross_platform() {
        assert_eq!(
            format_fcpxml_uri_from_str(r#"D:\测试 目录\my clip #1 100%.mp4"#),
            "file:///D:/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/my%20clip%20%231%20100%25.mp4"
        );
        assert_eq!(
            format_fcpxml_uri_from_str(r#"\\?\D:\测试 目录\clip #1.mp4"#),
            "file:///D:/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/clip%20%231.mp4"
        );
        assert_eq!(
            format_fcpxml_uri_from_str(r#"\\nas-01\媒体 共享\中文 目录\clip #1.mp4"#),
            "file://nas-01/%E5%AA%92%E4%BD%93%20%E5%85%B1%E4%BA%AB/%E4%B8%AD%E6%96%87%20%E7%9B%AE%E5%BD%95/clip%20%231.mp4"
        );
        assert_eq!(
            format_fcpxml_uri_from_str(r#"\\?\UNC\nas-01\媒体 共享\clip 2.mp4"#),
            "file://nas-01/%E5%AA%92%E4%BD%93%20%E5%85%B1%E4%BA%AB/clip%202.mp4"
        );
        assert_eq!(
            format_fcpxml_uri_from_str("/tmp/测试 目录/my clip #1 100%.mp4"),
            "file:///tmp/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/my%20clip%20%231%20100%25.mp4"
        );
    }
}
