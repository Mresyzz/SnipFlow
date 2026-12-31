import type { ClipDraft } from "../types";

const DRAFTS_STORAGE_KEY = "snipflow.drafts.v1";
const RECENT_STORAGE_KEY = "snipflow.recent.v1";
const MAX_STORED_DRAFTS = 10;
const MAX_RECENT_FILES = 5;

export interface RecentFileEntry {
  path: string;
  name: string;
  openedAt: number;
}

function readAllDrafts(): ClipDraft[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ClipDraft[]) : [];
  } catch {
    return [];
  }
}

function writeAllDrafts(drafts: ClipDraft[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DRAFTS_STORAGE_KEY,
      JSON.stringify(drafts.slice(0, MAX_STORED_DRAFTS))
    );
  } catch {
    // Ignore storage write errors in restricted webviews.
  }
}

export function areSegmentListsEqual(
  a: [number, number][],
  b: [number, number][]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i][0] - b[i][0]) > 0.02 || Math.abs(a[i][1] - b[i][1]) > 0.02) {
      return false;
    }
  }
  return true;
}

export function loadClipDraft(path: string, duration: number): ClipDraft | null {
  if (!path || !Number.isFinite(duration) || duration <= 0) return null;
  const match = readAllDrafts().find((d) => d && d.path === path);
  if (!match || !Number.isFinite(match.duration) || Math.abs(match.duration - duration) > 1.0) {
    return null;
  }
  if (!Array.isArray(match.activeSegments) || match.activeSegments.length === 0) {
    return null;
  }

  const normalized: [number, number][] = [];
  for (const seg of match.activeSegments) {
    if (!Array.isArray(seg) || seg.length < 2) continue;
    const s = Number(seg[0]);
    const e = Number(seg[1]);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    const cs = Math.max(0, Math.min(duration, s));
    const ce = Math.max(0, Math.min(duration, e));
    if (ce > cs + 0.05) {
      normalized.push([cs, ce]);
    }
  }

  if (normalized.length === 0) return null;
  return {
    ...match,
    activeSegments: normalized,
    selectedClipIndex:
      typeof match.selectedClipIndex === "number" &&
      match.selectedClipIndex >= 0 &&
      match.selectedClipIndex < normalized.length
        ? match.selectedClipIndex
        : 0,
  };
}

export function saveClipDraft(draft: ClipDraft): void {
  if (!draft.path || !Number.isFinite(draft.duration) || draft.duration <= 0) return;
  if (!Array.isArray(draft.activeSegments) || draft.activeSegments.length === 0) return;

  const existing = readAllDrafts().filter((d) => d && d.path !== draft.path);
  const next = [draft, ...existing].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  writeAllDrafts(next);
}

export function deleteClipDraft(path: string): void {
  if (!path) return;
  const remaining = readAllDrafts().filter((d) => d && d.path !== path);
  writeAllDrafts(remaining);
}

export function hasSavedDraft(path: string): boolean {
  if (!path) return false;
  return readAllDrafts().some(
    (d) => d && d.path === path && Array.isArray(d.activeSegments) && d.activeSegments.length > 0
  );
}

export function loadRecentFiles(): RecentFileEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is RecentFileEntry => Boolean(item && typeof item.path === "string" && item.path))
      .slice(0, MAX_RECENT_FILES);
  } catch {
    return [];
  }
}

function writeRecentFiles(items: RecentFileEntry[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_RECENT_FILES)));
  } catch {
    // Ignore storage write errors in restricted webviews.
  }
}

export function recordRecentFile(path: string): RecentFileEntry[] {
  if (!path) return loadRecentFiles();
  const parts = path.split(/[/\\]/);
  const name = parts[parts.length - 1] || path;
  const next: RecentFileEntry[] = [
    { path, name, openedAt: Date.now() },
    ...loadRecentFiles().filter((item) => item.path !== path),
  ].slice(0, MAX_RECENT_FILES);
  writeRecentFiles(next);
  return next;
}

export function removeRecentFile(path: string): RecentFileEntry[] {
  const next = loadRecentFiles().filter((item) => item.path !== path);
  writeRecentFiles(next);
  return next;
}
