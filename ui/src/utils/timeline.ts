import type { TranslationKey } from "../i18n";
import type { ContainerFormat, CutMode, MediaInspection } from "../types";

const PREFS_STORAGE_KEY = "snipflow.prefs";
const ALLOWED_MIN_SILENCES = [0.3, 0.5, 0.8, 1.2] as const;
const ALLOWED_PADDING_SECS = [0.03, 0.06, 0.12, 0.2] as const;

export interface SavedPrefs {
  cutMode: CutMode;
  noiseDb: number;
  minSilenceDuration: number;
  silencePaddingSec: number;
  isMagneticSnapEnabled: boolean;
  containerFormat: ContainerFormat;
  normalizeAudio: boolean;
  volume: number;
}

export function utcNowString(): string {
  return new Date().toISOString().replace("T", " ");
}

export function loadSavedPrefs(): SavedPrefs {
  const defaults: SavedPrefs = {
    cutMode: "smart_copy",
    noiseDb: -30,
    minSilenceDuration: 0.5,
    silencePaddingSec: 0.06,
    isMagneticSnapEnabled: true,
    containerFormat: "auto",
    normalizeAudio: false,
    volume: 1.0,
  };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<SavedPrefs>;
    const cutMode: CutMode =
      parsed.cutMode === "stream_copy" ||
      parsed.cutMode === "smart_copy" ||
      parsed.cutMode === "exact_frame"
        ? parsed.cutMode
        : defaults.cutMode;
    const noiseDb =
      typeof parsed.noiseDb === "number" && Number.isFinite(parsed.noiseDb)
        ? Math.max(-50, Math.min(-15, Math.round(parsed.noiseDb)))
        : defaults.noiseDb;
    const minSilenceDuration = ALLOWED_MIN_SILENCES.includes(
      parsed.minSilenceDuration as (typeof ALLOWED_MIN_SILENCES)[number]
    )
      ? (parsed.minSilenceDuration as number)
      : defaults.minSilenceDuration;
    const silencePaddingSec = ALLOWED_PADDING_SECS.includes(
      parsed.silencePaddingSec as (typeof ALLOWED_PADDING_SECS)[number]
    )
      ? (parsed.silencePaddingSec as number)
      : defaults.silencePaddingSec;
    const isMagneticSnapEnabled =
      typeof parsed.isMagneticSnapEnabled === "boolean"
        ? parsed.isMagneticSnapEnabled
        : defaults.isMagneticSnapEnabled;
    const containerFormat: ContainerFormat =
      parsed.containerFormat === "auto" ||
      parsed.containerFormat === "mp4" ||
      parsed.containerFormat === "mkv" ||
      parsed.containerFormat === "mov"
        ? parsed.containerFormat
        : defaults.containerFormat;
    const volume =
      typeof parsed.volume === "number" && Number.isFinite(parsed.volume)
        ? Math.max(0, Math.min(1, parsed.volume))
        : defaults.volume;
    const normalizeAudio =
      typeof parsed.normalizeAudio === "boolean"
        ? parsed.normalizeAudio
        : defaults.normalizeAudio;
    return {
      cutMode,
      noiseDb,
      minSilenceDuration,
      silencePaddingSec,
      isMagneticSnapEnabled,
      containerFormat,
      normalizeAudio,
      volume,
    };
  } catch {
    return defaults;
  }
}

export function savePrefs(prefs: SavedPrefs): void {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage access errors in restricted webviews.
  }
}

export function computeActiveSegmentsWithPadding(
  silenceIntervals: [number, number][],
  totalDuration: number,
  paddingSec: number = 0.06,
  minClipDurationSec: number = 0.2
): [number, number][] {
  if (totalDuration <= 0) return [];
  if (silenceIntervals.length === 0) return [[0, totalDuration]];

  const pad = Math.max(0, paddingSec);
  const active: [number, number][] = [];
  let currentPos = 0.0;

  for (const [silenceStart, silenceEnd] of silenceIntervals) {
    const effStart = silenceStart <= 0.001 ? 0.0 : silenceStart + pad;
    const effEnd =
      Math.abs(totalDuration - silenceEnd) <= 0.001 ? totalDuration : silenceEnd - pad;

    if (effEnd <= effStart) {
      continue;
    }

    if (effStart > currentPos) {
      active.push([currentPos, Math.min(totalDuration, effStart)]);
    }
    currentPos = Math.max(currentPos, effEnd);
  }

  if (currentPos < totalDuration) {
    active.push([currentPos, totalDuration]);
  }

  return minClipDurationSec > 0
    ? active.filter(([s, e]) => e - s >= minClipDurationSec)
    : active;
}

export function buildHighlightSegmentsFromPeaks(
  peaks: number[],
  totalDuration: number,
  preRoll: number = 2.5,
  postRoll: number = 4.5
): [number, number][] {
  if (peaks.length === 0 || totalDuration <= 0) return [];
  const sorted = [...peaks].sort((a, b) => a - b);
  const merged: [number, number][] = [];

  for (const p of sorted) {
    const start = Math.max(0, Number((p - preRoll).toFixed(2)));
    const end = Math.min(totalDuration, Number((p + postRoll).toFixed(2)));
    if (end <= start) continue;

    if (merged.length > 0 && start <= merged[merged.length - 1][1] + 0.25) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function buildExportFilePath(
  sourcePath: string,
  customDir: string | null,
  suffix: string,
  containerFormat: ContainerFormat,
  explicitExt?: string
): string {
  const sep = sourcePath.includes("\\") ? "\\" : "/";
  const parts = sourcePath.split(/[/\\]/);
  const fileName = parts.pop() || "video.mp4";
  const dir = customDir ? customDir.replace(/[/\\]+$/, "") : parts.join(sep);

  const dotIdx = fileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const origExt = dotIdx > 0 ? fileName.slice(dotIdx + 1) : "mp4";
  const targetExt = explicitExt ?? (containerFormat === "auto" ? origExt : containerFormat);

  const outFileName = `${stem}${suffix}.${targetExt}`;
  return dir ? `${dir}${sep}${outFileName}` : outFileName;
}

export function formatMediaBadge(inspection: MediaInspection | null): string | null {
  const v = inspection?.validation;
  if (!v) return null;

  const parts: string[] = [];
  if (v.height) {
    if (v.height >= 2160) parts.push("4K");
    else if (v.height >= 1440) parts.push("1440p");
    else parts.push(`${v.height}p`);
  }
  if (v.video_codec) {
    parts.push(v.video_codec.toUpperCase());
  } else if (v.has_audio && !v.has_video) {
    parts.push("AUDIO");
    if (v.audio_codec) {
      parts.push(v.audio_codec.toUpperCase());
    }
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function cutModeLabelKey(mode: CutMode): TranslationKey {
  if (mode === "stream_copy") return "app.mode.streamCopy";
  if (mode === "smart_copy") return "app.mode.smartCopy";
  return "app.mode.exactFrame";
}

export function mergeAdjacentSegments(
  segments: [number, number][],
  index: number
): [number, number][] | null {
  if (index < 0 || index >= segments.length - 1) {
    return null;
  }
  const [s1, e1] = segments[index];
  const [s2, e2] = segments[index + 1];
  const merged: [number, number] = [Math.min(s1, s2), Math.max(e1, e2)];
  return [
    ...segments.slice(0, index),
    merged,
    ...segments.slice(index + 2),
  ];
}

export function clampSegmentBounds(
  segments: [number, number][],
  index: number,
  nextStart: number,
  nextEnd: number,
  duration: number
): [number, number] {
  const safeDur =
    Number.isFinite(duration) && duration > 0 ? duration : Math.max(nextEnd, nextStart, 0);
  const prevEnd = index > 0 && index - 1 < segments.length ? segments[index - 1][1] : 0;
  const nextSegStart =
    index >= 0 && index < segments.length - 1 ? segments[index + 1][0] : safeDur;
  const minBound = Math.max(0, prevEnd);
  const maxBound = Math.max(minBound, Math.min(safeDur, nextSegStart));
  const clampedStart = Math.max(minBound, Math.min(nextStart, maxBound));
  const clampedEnd = Math.max(clampedStart, Math.min(nextEnd, maxBound));

  if (clampedEnd - clampedStart >= 0.1) {
    return [clampedStart, clampedEnd];
  }
  if (maxBound - clampedStart >= 0.1) {
    return [clampedStart, clampedStart + 0.1];
  }
  if (clampedEnd - minBound >= 0.1) {
    return [clampedEnd - 0.1, clampedEnd];
  }
  return [minBound, maxBound];
}

export function computeRemovedGaps(
  segments: [number, number][],
  duration: number,
  minGapSec: number = 0.15
): [number, number][] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  if (segments.length === 0) return [[0, duration]];

  const sorted = [...segments]
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);

  const gaps: [number, number][] = [];
  let cursor = 0;
  for (const [s, e] of sorted) {
    if (s - cursor >= minGapSec) {
      gaps.push([cursor, Math.min(duration, s)]);
    }
    cursor = Math.max(cursor, e);
  }
  if (duration - cursor >= minGapSec) {
    gaps.push([cursor, duration]);
  }
  return gaps;
}

export function invertActiveSegments(
  segments: [number, number][],
  duration: number,
  minDurationSec: number = 0.15
): [number, number][] {
  return computeRemovedGaps(segments, duration, minDurationSec);
}

export function insertSegmentSorted(
  segments: [number, number][],
  start: number,
  end: number
): { segments: [number, number][]; insertedIndex: number } {
  const pair: [number, number] = [Math.min(start, end), Math.max(start, end)];
  const next = [...segments, pair].sort((a, b) => a[0] - b[0]);
  const insertedIndex = next.findIndex(
    ([s, e]) => Math.abs(s - pair[0]) < 1e-6 && Math.abs(e - pair[1]) < 1e-6
  );
  return {
    segments: next,
    insertedIndex: insertedIndex >= 0 ? insertedIndex : 0,
  };
}

export function isAudioOnlyFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.trim().toLowerCase();
  return /\.(mp3|wav|m4a|flac|ogg|aac)$/.test(clean);
}

export function isSupportedVideoFileName(nameOrPath: string): boolean {
  const clean = nameOrPath.trim().toLowerCase();
  return /\.(mp4|mkv|mov|webm|avi|flv|ts|m4v|mp3|wav|m4a|flac|ogg|aac)$/.test(clean);
}

export const isSupportedMediaFileName = isSupportedVideoFileName;

export function parseTimecodeInput(raw: string, maxDuration: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("-")) return null;
  const parts = trimmed.split(":");
  if (parts.length > 3) return null;

  const nums: number[] = [];
  for (const p of parts) {
    if (!p.trim() || !/^\d+(?:\.\d+)?$/.test(p.trim())) return null;
    const val = Number(p.trim());
    if (!Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }

  let totalSec = 0;
  if (nums.length === 1) {
    totalSec = nums[0];
  } else if (nums.length === 2) {
    if (nums[1] >= 60) return null;
    totalSec = nums[0] * 60 + nums[1];
  } else {
    if (nums[1] >= 60 || nums[2] >= 60) return null;
    totalSec = nums[0] * 3600 + nums[1] * 60 + nums[2];
  }

  if (!Number.isFinite(totalSec)) return null;
  const safeMax = Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : totalSec;
  return Math.max(0, Math.min(safeMax, totalSec));
}

export function formatFileSize(bytes?: number | null): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatBitrate(bps?: number | null): string | null {
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps <= 0) return null;
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  return `${Math.round(bps / 1_000)} kbps`;
}

export function formatYouTubeChapters(segments: [number, number][]): string {
  const valid = segments.filter(
    ([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e > s
  );
  if (valid.length === 0) return "";

  const totalSec = valid.reduce((acc, [s, e]) => acc + (e - s), 0);
  const useHours = totalSec >= 3600;
  let cursor = 0;

  return valid
    .map(([s, e], idx) => {
      const rounded = Math.max(0, Math.round(cursor));
      const hh = Math.floor(rounded / 3600);
      const mm = Math.floor((rounded % 3600) / 60);
      const ss = rounded % 60;
      const stamp = useHours
        ? `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
        : `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
      cursor += e - s;
      return `${stamp} Part ${idx + 1}`;
    })
    .join("\n");
}

export function formatSegmentsCsv(segments: [number, number][]): string {
  const lines = ["start,end,label"];
  let clipIdx = 0;
  for (const [s, e] of segments) {
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) continue;
    clipIdx += 1;
    lines.push(`${s.toFixed(3)},${e.toFixed(3)},Clip ${clipIdx}`);
  }
  return `${lines.join("\n")}\n`;
}

export function parseSegmentsCsv(content: string, maxDuration: number): [number, number][] {
  const clean = content.replace(/^\uFEFF/, "");
  const hasCap = Number.isFinite(maxDuration) && maxDuration > 0;
  const parseCap = hasCap ? maxDuration : Number.MAX_SAFE_INTEGER;
  const parsed: [number, number][] = [];

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line
      .split(",")
      .map((c) => c.trim().replace(/^"(.*)"$/, "$1").trim());
    if (cols.length < 2) continue;

    const start = parseTimecodeInput(cols[0], parseCap);
    const end = parseTimecodeInput(cols[1], parseCap);
    if (start === null || end === null || end <= start) continue;
    parsed.push([start, end]);
  }

  return parsed.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}
