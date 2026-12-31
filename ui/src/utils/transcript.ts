import type { TranscriptCue, TranscriptDocument } from "../types";

const DEFAULT_EN_FILLERS = [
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

const DEFAULT_ZH_FILLERS = [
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

const PUNCT_RE = /[\s.,!?;:'"()[\]{}<>…—–\-，。！？；：、“”‘’（）【】《》、·～~]+/g;

function normalizeFillerPhrase(raw: string): string {
  return raw.toLowerCase().replace(PUNCT_RE, " ").trim();
}

function stripSimpleTags(raw: string): string {
  return raw.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

function parseSubtitleTimestamp(raw: string): number | null {
  const cleaned = raw.trim().replace(",", ".");
  const parts = cleaned.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const nums = parts.map((p) => Number(p.trim()));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (nums.length === 2) {
    return nums[0] * 60 + nums[1];
  }
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
}

function parseTimingLine(line: string): [number, number] | null {
  const idx = line.indexOf("-->");
  if (idx < 0) return null;
  const left = line.slice(0, idx);
  const rightToken = line.slice(idx + 3).trim().split(/\s+/)[0] ?? "";
  const start = parseSubtitleTimestamp(left);
  const end = parseSubtitleTimestamp(rightToken);
  if (start === null || end === null || end <= start) return null;
  return [start, end];
}

function buildFillerSet(customFillers: string[]): Set<string> {
  const set = new Set<string>();
  for (const w of [...DEFAULT_EN_FILLERS, ...DEFAULT_ZH_FILLERS, ...customFillers]) {
    const norm = normalizeFillerPhrase(w);
    if (norm) set.add(norm);
  }
  return set;
}

function canSegmentCjkToken(token: string, fillerSet: Set<string>): boolean {
  if (fillerSet.has(token)) return true;
  const chars = Array.from(token);
  const n = chars.length;
  if (n === 0 || n > 64) return false;
  const dp = new Array<boolean>(n + 1).fill(false);
  dp[0] = true;
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue;
    let buf = "";
    for (let j = i; j < Math.min(n, i + 8); j++) {
      buf += chars[j];
      if (fillerSet.has(buf)) {
        dp[j + 1] = true;
      }
    }
  }
  return dp[n];
}

export function isFillerCueText(text: string, customFillers: string[] = []): boolean {
  const normalized = normalizeFillerPhrase(text);
  if (!normalized) return false;
  const fillerSet = buildFillerSet(customFillers);
  const words = normalized.split(" ").filter(Boolean);
  if (words.length === 0) return false;

  const n = words.length;
  const dp = new Array<boolean>(n + 1).fill(false);
  dp[0] = true;
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue;
    if (fillerSet.has(words[i]) || canSegmentCjkToken(words[i], fillerSet)) {
      dp[i + 1] = true;
    }
    let phrase = words[i];
    for (let j = i + 1; j < Math.min(n, i + 4); j++) {
      phrase += ` ${words[j]}`;
      if (fillerSet.has(phrase)) {
        dp[j + 1] = true;
      }
    }
  }
  return dp[n];
}

export function parseCustomFillersInput(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function recomputeFillerFlags(
  doc: TranscriptDocument,
  customFillers: string[]
): TranscriptDocument {
  let fillerCount = 0;
  const cues = doc.cues.map((cue, idx) => {
    const isFiller = isFillerCueText(cue.text, customFillers);
    if (isFiller) fillerCount += 1;
    return { ...cue, index: idx, is_filler: isFiller };
  });
  return {
    ...doc,
    cues,
    filler_count: fillerCount,
  };
}

function parseSrtOrVtt(content: string, isVtt: boolean): TranscriptCue[] {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const cues: TranscriptCue[] = [];
  for (const block of normalized.split("\n\n")) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    if (
      isVtt &&
      (lines[0].startsWith("WEBVTT") ||
        lines[0].startsWith("NOTE") ||
        lines[0].startsWith("STYLE") ||
        lines[0].startsWith("REGION"))
    ) {
      continue;
    }
    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx < 0) continue;
    const timing = parseTimingLine(lines[timingIdx]);
    if (!timing) continue;
    const text = stripSimpleTags(lines.slice(timingIdx + 1).join(" "));
    if (!text) continue;
    cues.push({
      index: cues.length,
      start: timing[0],
      end: timing[1],
      text,
      is_filler: false,
    });
  }
  return cues;
}

function parseWhisperJson(content: string): TranscriptCue[] {
  const root = JSON.parse(content.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  const cues: TranscriptCue[] = [];

  if (Array.isArray(root.transcription)) {
    for (const rawItem of root.transcription) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const offsets = item.offsets as Record<string, unknown> | undefined;
      const timestamps = item.timestamps as Record<string, unknown> | undefined;

      const start =
        typeof offsets?.from === "number"
          ? offsets.from / 1000
          : typeof timestamps?.from === "string"
          ? parseSubtitleTimestamp(timestamps.from)
          : null;
      const end =
        typeof offsets?.to === "number"
          ? offsets.to / 1000
          : typeof timestamps?.to === "string"
          ? parseSubtitleTimestamp(timestamps.to)
          : null;
      const text = typeof item.text === "string" ? stripSimpleTags(item.text) : "";
      if (start !== null && end !== null && Number.isFinite(start) && Number.isFinite(end) && end > start && text) {
        cues.push({
          index: cues.length,
          start: Math.max(0, start),
          end,
          text,
          is_filler: false,
        });
      }
    }
    return cues;
  }

  if (Array.isArray(root.segments)) {
    for (const rawItem of root.segments) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const start = typeof item.start === "number" ? item.start : null;
      const end = typeof item.end === "number" ? item.end : null;
      const text = typeof item.text === "string" ? stripSimpleTags(item.text) : "";
      if (start !== null && end !== null && Number.isFinite(start) && Number.isFinite(end) && end > start && text) {
        cues.push({
          index: cues.length,
          start: Math.max(0, start),
          end,
          text,
          is_filler: false,
        });
      }
    }
    return cues;
  }

  throw new Error("JSON transcript missing 'transcription' or 'segments' array");
}

export function parseTranscriptClient(
  content: string,
  extHint?: string | null,
  customFillers: string[] = []
): TranscriptDocument {
  const trimmed = content.replace(/^\uFEFF/, "").trimStart();
  const ext = (extHint ?? "").trim().replace(/^\./, "").toLowerCase();
  const fmt =
    ext === "json" || ext === "vtt" || ext === "srt"
      ? ext
      : trimmed.startsWith("{")
      ? "json"
      : trimmed.startsWith("WEBVTT")
      ? "vtt"
      : "srt";

  const rawCues =
    fmt === "json"
      ? parseWhisperJson(content)
      : parseSrtOrVtt(content, fmt === "vtt");

  return recomputeFillerFlags(
    {
      source_format: fmt,
      cues: rawCues,
      filler_count: 0,
    },
    customFillers
  );
}

export function buildTranscriptCutSegments(
  cues: TranscriptCue[],
  keepIndices: number[],
  totalDuration: number,
  paddingSec: number = 0.06,
  mergeGapSec: number = 0.15
): [number, number][] {
  const keepSet = new Set(keepIndices);
  const pad = Math.max(0, paddingSec);
  const mergeGap = Math.max(0, mergeGapSec);
  const hasCap = Number.isFinite(totalDuration) && totalDuration > 0;

  const ranges: [number, number][] = [];
  for (const cue of cues) {
    if (!keepSet.has(cue.index)) continue;
    const start = Math.max(0, cue.start - pad);
    const end = hasCap ? Math.min(totalDuration, cue.end + pad) : cue.end + pad;
    if (end > start) {
      ranges.push([start, end]);
    }
  }
  if (ranges.length === 0) return [];

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [s, e] of ranges) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1] + mergeGap) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

export function generateTitledChapters(
  segments: [number, number][],
  cues: TranscriptCue[]
): string {
  const valid = segments.filter(
    ([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e > s
  );
  if (valid.length === 0) return "";

  const totalExportedSec = valid.reduce((sum, [s, e]) => sum + (e - s), 0);
  const useHours = totalExportedSec >= 3600;
  const lines: string[] = [];
  let cursor = 0;

  valid.forEach(([s, e], idx) => {
    const totalSec = Math.max(0, Math.round(cursor));
    const hh = Math.floor(totalSec / 3600);
    const mm = Math.floor((totalSec % 3600) / 60);
    const ss = totalSec % 60;
    const stamp = useHours
      ? `${hh.toString().padStart(2, "0")}:${mm.toString().padStart(2, "0")}:${ss
          .toString()
          .padStart(2, "0")}`
      : `${mm.toString().padStart(2, "0")}:${ss.toString().padStart(2, "0")}`;

    const matchCue = cues.find(
      (c) => !c.is_filler && c.end > s && c.start < e && c.text.trim().length > 0
    );
    const title = matchCue
      ? Array.from(matchCue.text.replace(/\s+/g, " ").trim())
          .slice(0, 48)
          .join("")
          .trim() || `Part ${idx + 1}`
      : `Part ${idx + 1}`;

    lines.push(`${stamp} ${title}`);
    cursor += e - s;
  });

  return lines.join("\n");
}
