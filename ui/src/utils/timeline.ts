import { TranslationKey } from "../i18n";
import { ContainerFormat, CutMode, MediaInspection } from "../types";

const PREFS_STORAGE_KEY = "snipflow.prefs";
const ALLOWED_MIN_SILENCES = [0.3, 0.5, 0.8, 1.2] as const;

export interface SavedPrefs {
  cutMode: CutMode;
  noiseDb: number;
  minSilenceDuration: number;
  isMagneticSnapEnabled: boolean;
  containerFormat: ContainerFormat;
}

export function utcNowString(): string {
  return new Date().toISOString().replace("T", " ");
}

export function loadSavedPrefs(): SavedPrefs {
  const defaults: SavedPrefs = {
    cutMode: "smart_copy",
    noiseDb: -30,
    minSilenceDuration: 0.5,
    isMagneticSnapEnabled: true,
    containerFormat: "auto",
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
    return { cutMode, noiseDb, minSilenceDuration, isMagneticSnapEnabled, containerFormat };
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
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function cutModeLabelKey(mode: CutMode): TranslationKey {
  if (mode === "stream_copy") return "app.mode.streamCopy";
  if (mode === "smart_copy") return "app.mode.smartCopy";
  return "app.mode.exactFrame";
}
