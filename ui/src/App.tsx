import React, { useState, useCallback, useEffect, useRef } from "react";
import { DropZone } from "./components/DropZone";
import { VideoPlayer } from "./components/VideoPlayer";
import { TimelineCanvas } from "./components/TimelineCanvas";
import { Toolbar } from "./components/Toolbar";
import { MediaInspectorModal } from "./components/MediaInspectorModal";
import { ExportPopover } from "./components/ExportPopover";
import { LanguagePopover } from "./components/LanguagePopover";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { LogsModal } from "./components/LogsModal";
import { ToastContainer, ToastMessage, ToastVariant } from "./components/ToastContainer";
import { useShortcuts } from "./hooks/useShortcuts";
import { TranslationKey, useI18n } from "./i18n";
import {
  MediaInspection,
  CutResult,
  BatchExportResult,
  SeamlessMergeResult,
  NleExportResult,
  SnapshotResult,
  AudioExportResult,
  EnvironmentStatus,
  AudioStreamInfo,
  AudioVolumeProfile,
  ContainerFormat,
  CutMode,
  LogEntry,
  LogsSnapshot,
} from "./types";
import {
  AlertTriangle,
  FolderOpen,
  Film,
  Download,
  Zap,
  ChevronDown,
  ChevronUp,
  Loader2,
  HelpCircle,
  Info,
  Languages,
  ScrollText,
} from "lucide-react";

function utcNowString(): string {
  return new Date().toISOString().replace("T", " ");
}

const PREFS_STORAGE_KEY = "snipflow.prefs";
const ALLOWED_MIN_SILENCES = [0.3, 0.5, 0.8, 1.2] as const;

interface SavedPrefs {
  cutMode: CutMode;
  noiseDb: number;
  minSilenceDuration: number;
  isMagneticSnapEnabled: boolean;
}

function loadSavedPrefs(): SavedPrefs {
  const defaults: SavedPrefs = {
    cutMode: "smart_copy",
    noiseDb: -30,
    minSilenceDuration: 0.5,
    isMagneticSnapEnabled: true,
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
    return { cutMode, noiseDb, minSilenceDuration, isMagneticSnapEnabled };
  } catch {
    return defaults;
  }
}

type StatusParamValue =
  | string
  | number
  | { key: TranslationKey; params?: Record<string, string | number> };

type StatusState =
  | { key: TranslationKey; params?: Record<string, StatusParamValue> }
  | { raw: string };

const isTauriRuntime = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * Computes active speech intervals by inverting silent intervals with breath padding.
 * Mirrors backend `invert_silence_with_padding`.
 */
function computeActiveSegmentsWithPadding(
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

/**
 * Converts detected highlight peaks into merged, non-overlapping clip intervals.
 */
function buildHighlightSegmentsFromPeaks(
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

/**
 * Builds an export file path across Windows and Unix while honoring optional
 * custom output directories and container format overrides.
 */
function buildExportFilePath(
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

function formatMediaBadge(inspection: MediaInspection | null): string | null {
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

function cutModeLabelKey(mode: CutMode): TranslationKey {
  if (mode === "stream_copy") return "app.mode.streamCopy";
  if (mode === "smart_copy") return "app.mode.smartCopy";
  return "app.mode.exactFrame";
}

export const App: React.FC = () => {
  const { t, currentLocaleOption } = useI18n();
  const isTauri = isTauriRuntime();
  const browserFileInputRef = useRef<HTMLInputElement | null>(null);
  const exportMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const languageMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const initialPrefsRef = useRef<SavedPrefs | null>(null);
  if (!initialPrefsRef.current) {
    initialPrefsRef.current = loadSavedPrefs();
  }

  const [filePath, setFilePath] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  const [envStatus, setEnvStatus] = useState<EnvironmentStatus | null>(null);

  const [duration, setDuration] = useState<number>(0);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1.0);
  const [skipSilencePreview, setSkipSilencePreview] = useState<boolean>(false);

  const [keyframes, setKeyframes] = useState<number[]>([]);
  const [silenceIntervals, setSilenceIntervals] = useState<[number, number][]>([]);
  const [activeSegments, setActiveSegments] = useState<[number, number][]>([]);
  const [selectedClipIndex, setSelectedClipIndex] = useState<number | null>(null);
  const [audioTracks, setAudioTracks] = useState<AudioStreamInfo[]>([]);
  const [selectedTrackIndex, setSelectedTrackIndex] = useState<number>(0);
  const [peakHighlights, setPeakHighlights] = useState<number[]>([]);
  const [waveformPeaks, setWaveformPeaks] = useState<number[]>([]);

  // Undo / Redo stacks for activeSegments edits
  const [undoStack, setUndoStack] = useState<[number, number][][]>([]);
  const [redoStack, setRedoStack] = useState<[number, number][][]>([]);

  const [inPoint, setInPoint] = useState<number | null>(null);
  const [outPoint, setOutPoint] = useState<number | null>(null);
  const [isMagneticSnapEnabled, setIsMagneticSnapEnabled] = useState<boolean>(
    initialPrefsRef.current.isMagneticSnapEnabled
  );
  const [noiseDb, setNoiseDb] = useState<number>(initialPrefsRef.current.noiseDb);
  const [minSilenceDuration, setMinSilenceDuration] = useState<number>(
    initialPrefsRef.current.minSilenceDuration
  );
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [customOutputDir, setCustomOutputDir] = useState<string | null>(null);

  const [cutMode, setCutMode] = useState<CutMode>(initialPrefsRef.current.cutMode);
  const [containerFormat, setContainerFormat] = useState<ContainerFormat>("auto");
  const [isCalibrating, setIsCalibrating] = useState<boolean>(false);
  const [inspectionData, setInspectionData] = useState<MediaInspection | null>(null);
  const [isInspectorOpen, setIsInspectorOpen] = useState<boolean>(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState<boolean>(false);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [isLanguageMenuOpen, setIsLanguageMenuOpen] = useState<boolean>(false);
  const [isLogsOpen, setIsLogsOpen] = useState<boolean>(false);
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [logFilePath, setLogFilePath] = useState<string | null>(null);
  const [isLoadingLogs, setIsLoadingLogs] = useState<boolean>(false);
  const [hasUnreadErrors, setHasUnreadErrors] = useState<boolean>(false);
  const [volumeProfile, setVolumeProfile] = useState<AudioVolumeProfile | null>(null);

  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [status, setStatus] = useState<StatusState>({ key: "status.ready" });
  const [statusTone, setStatusTone] = useState<"idle" | "busy" | "error">("idle");
  const [isWorkspaceDragOver, setIsWorkspaceDragOver] = useState<boolean>(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const rescanReqIdRef = useRef<number>(0);
  const loadReqIdRef = useRef<number>(0);
  const selectedClipIndexRef = useRef<number | null>(selectedClipIndex);
  selectedClipIndexRef.current = selectedClipIndex;
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastSeqRef = useRef<number>(0);
  const blobUrlRef = useRef<string | null>(null);
  const isLogsOpenRef = useRef<boolean>(isLogsOpen);
  isLogsOpenRef.current = isLogsOpen;
  const localLogSeqRef = useRef<number>(1);
  const localLogsRef = useRef<LogEntry[]>([
    {
      id: 1,
      timestamp: utcNowString(),
      level: "INFO",
      target: "ui",
      message: "SnipFlow UI initialized",
    },
  ]);

  const replaceActiveBlobUrl = useCallback((nextBlob?: string | null) => {
    if (blobUrlRef.current && blobUrlRef.current !== nextBlob) {
      URL.revokeObjectURL(blobUrlRef.current);
    }
    blobUrlRef.current = nextBlob && nextBlob.startsWith("blob:") ? nextBlob : null;
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        PREFS_STORAGE_KEY,
        JSON.stringify({
          cutMode,
          noiseDb,
          minSilenceDuration,
          isMagneticSnapEnabled,
        })
      );
    } catch {
      // Ignore storage access restrictions
    }
  }, [cutMode, noiseDb, minSilenceDuration, isMagneticSnapEnabled]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const logUiEvent = useCallback(
    (level: "INFO" | "WARN" | "ERROR", target: string, message: string) => {
      const clean = message.trim();
      if (!clean) return;

      if (!isLogsOpenRef.current && level === "ERROR") {
        setHasUnreadErrors(true);
      }

      const nextEntry: LogEntry = {
        id: ++localLogSeqRef.current,
        timestamp: utcNowString(),
        level,
        target,
        message: clean,
      };
      localLogsRef.current = [...localLogsRef.current.slice(-499), nextEntry];

      if (isTauriRuntime()) {
        if (isLogsOpenRef.current) {
          setLogEntries((prev) => [...prev.slice(-499), nextEntry]);
        }
        void import("@tauri-apps/api/core")
          .then(async ({ invoke }) => {
            await invoke("append_frontend_log_cmd", { level, target, message: clean });
            if (isLogsOpenRef.current) {
              const snap = await invoke<LogsSnapshot>("get_logs_cmd");
              if (isLogsOpenRef.current) {
                setLogEntries(snap.entries);
                setLogFilePath(snap.log_file_path);
              }
            }
          })
          .catch(() => {});
      } else if (isLogsOpenRef.current) {
        setLogEntries([...localLogsRef.current]);
      }
    },
    []
  );

  useEffect(() => {
    const onWindowError = (event: ErrorEvent) => {
      logUiEvent("ERROR", "ui", event.message || "Unhandled window error");
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason =
        event.reason instanceof Error ? event.reason.message : String(event.reason);
      logUiEvent("ERROR", "ui", `Unhandled promise rejection: ${reason}`);
    };
    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    return () => {
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    };
  }, [logUiEvent]);

  const loadLogs = useCallback(async () => {
    setIsLoadingLogs(true);
    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const snap = await invoke<LogsSnapshot>("get_logs_cmd");
        setLogEntries(snap.entries);
        setLogFilePath(snap.log_file_path);
      } else {
        setLogEntries([...localLogsRef.current]);
        setLogFilePath(null);
      }
    } catch (err) {
      logUiEvent("ERROR", "ui", `Failed to load logs: ${String(err)}`);
    } finally {
      setIsLoadingLogs(false);
    }
  }, [logUiEvent]);

  const handleOpenLogs = useCallback(() => {
    setIsExportMenuOpen(false);
    setIsLanguageMenuOpen(false);
    setHasUnreadErrors(false);
    setIsLogsOpen(true);
    void loadLogs();
  }, [loadLogs]);

  const pushToast = useCallback(
    (payload: {
      variant: ToastVariant;
      title: string;
      description?: string;
      elapsedMs?: number;
      filePath?: string;
      durationMs?: number;
    }) => {
      const id = `toast-${++toastSeqRef.current}`;
      setToasts((prev) => [...prev.slice(-3), { id, ...payload }]);
      if (payload.variant === "error" || payload.variant === "warning") {
        const summary = payload.description
          ? `${payload.title}: ${payload.description}`
          : payload.title;
        logUiEvent(payload.variant === "error" ? "ERROR" : "WARN", "ui", summary);
      }
    },
    [logUiEvent]
  );

  const handleClearLogs = useCallback(async () => {
    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("clear_logs_cmd");
      }
      localLogsRef.current = [];
      setLogEntries([]);
      setHasUnreadErrors(false);
      pushToast({
        variant: "info",
        title: t("logs.cleared"),
      });
    } catch (err) {
      pushToast({
        variant: "error",
        title: t("logs.title"),
        description: String(err),
      });
    }
  }, [pushToast, t]);

  const setStatusKey = useCallback(
    (key: TranslationKey, params?: Record<string, StatusParamValue>) => {
      setStatus({ key, params });
    },
    []
  );

  const pushUndoSnapshot = useCallback((snapshot: [number, number][]) => {
    setUndoStack((prev) => [...prev.slice(-29), snapshot]);
    setRedoStack([]);
  }, []);

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) {
      setStatusKey("status.nothingToUndo");
      setStatusTone("idle");
      return;
    }
    const previousState = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, activeSegments]);
    setActiveSegments(previousState);
    if (previousState.length > 0) {
      const idx = Math.min(selectedClipIndex ?? 0, previousState.length - 1);
      setSelectedClipIndex(idx);
      setInPoint(previousState[idx][0]);
      setOutPoint(previousState[idx][1]);
    } else {
      setSelectedClipIndex(null);
    }
    setStatusKey("status.undidEdit", { count: previousState.length });
    setStatusTone("idle");
  }, [undoStack, activeSegments, selectedClipIndex, setStatusKey]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) {
      setStatusKey("status.nothingToRedo");
      setStatusTone("idle");
      return;
    }
    const nextState = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, activeSegments]);
    setActiveSegments(nextState);
    if (nextState.length > 0) {
      const idx = Math.min(selectedClipIndex ?? 0, nextState.length - 1);
      setSelectedClipIndex(idx);
      setInPoint(nextState[idx][0]);
      setOutPoint(nextState[idx][1]);
    } else {
      setSelectedClipIndex(null);
    }
    setStatusKey("status.redidEdit", { count: nextState.length });
    setStatusTone("idle");
  }, [redoStack, activeSegments, selectedClipIndex, setStatusKey]);

  const handleUpdateInPoint = useCallback(
    (newIn: number) => {
      setInPoint(newIn);
      if (selectedClipIndex !== null) {
        setActiveSegments((prev) => {
          if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
          const next = [...prev];
          const currentOut = next[selectedClipIndex][1];
          if (newIn < currentOut - 0.05) {
            next[selectedClipIndex] = [newIn, currentOut];
          }
          return next;
        });
      }
    },
    [selectedClipIndex]
  );

  const handleUpdateOutPoint = useCallback(
    (newOut: number) => {
      setOutPoint(newOut);
      if (selectedClipIndex !== null) {
        setActiveSegments((prev) => {
          if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
          const next = [...prev];
          const currentIn = next[selectedClipIndex][0];
          if (newOut > currentIn + 0.05) {
            next[selectedClipIndex] = [currentIn, newOut];
          }
          return next;
        });
      }
    },
    [selectedClipIndex]
  );

  // Check FFmpeg availability on startup
  useEffect(() => {
    async function checkEnv() {
      if (isTauriRuntime()) {
        try {
          const { invoke } = await import("@tauri-apps/api/core");
          const status = await invoke<EnvironmentStatus>("check_environment_cmd");
          setEnvStatus(status);
        } catch (e) {
          logUiEvent("ERROR", "ui", `Environment check error: ${String(e)}`);
        }
      }
    }
    checkEnv();
  }, [logUiEvent]);

  // Load and inspect media file via Tauri IPC
  const handleFileSelected = useCallback(
    async (selectedPath: string, blobUrl?: string) => {
      const reqId = ++loadReqIdRef.current;
      setIsLoading(true);
      setIsPlaying(false);
      setStatusKey("status.analyzingMedia");
      setStatusTone("busy");

      try {
        if (isTauriRuntime()) {
          const { invoke, convertFileSrc } = await import("@tauri-apps/api/core");

          const res = await invoke<MediaInspection>("inspect_media_cmd", {
            filePath: selectedPath,
            noiseDb,
            minSilenceDuration,
            trackIndex: selectedTrackIndex,
          });
          if (reqId !== loadReqIdRef.current) return;

          setFilePath(selectedPath);
          setUndoStack([]);
          setRedoStack([]);
          setVolumeProfile(null);

          try {
            const converted = convertFileSrc(selectedPath);
            replaceActiveBlobUrl(null);
            setVideoUrl(converted);
          } catch {
            replaceActiveBlobUrl(blobUrl ?? null);
            setVideoUrl(blobUrl ?? null);
          }

          setInspectionData(res);
          setDuration(res.duration);
          setCurrentTime(0);
          setKeyframes(res.keyframes);
          setSilenceIntervals(res.silence_intervals);
          setActiveSegments(res.active_segments);
          setAudioTracks(res.audio_tracks);
          setPeakHighlights(res.peak_highlights);
          setWaveformPeaks(res.waveform_peaks || []);

          if (res.active_segments.length > 0) {
            setSelectedClipIndex(0);
            setInPoint(res.active_segments[0][0]);
            setOutPoint(res.active_segments[0][1]);
          } else {
            setSelectedClipIndex(null);
            setInPoint(0);
            setOutPoint(Math.min(res.duration, 10));
          }

          const tracksNoteParam: StatusParamValue =
            res.audio_tracks.length === 0
              ? { key: "status.noAudioTrack" }
              : res.audio_tracks.length === 1
              ? { key: "status.oneAudioTrack" }
              : {
                  key: "status.multiAudioTracks",
                  params: { count: res.audio_tracks.length },
                };

          setStatusKey("status.readySummary", {
            keyframes: res.keyframes.length,
            silences: res.silence_intervals.length,
            tracksNote: tracksNoteParam,
          });
          setStatusTone("idle");

          if (res.audio_tracks.length > 0) {
            void invoke<number[]>("scan_peak_highlights_cmd", {
              filePath: selectedPath,
              thresholdLufs: -14.0,
            })
              .then((highlights) => {
                if (reqId === loadReqIdRef.current && Array.isArray(highlights)) {
                  setPeakHighlights(highlights);
                }
              })
              .catch(() => {
                // Highlight detection is optional; keep base inspection responsive
              });
          }
        } else {
          setFilePath(selectedPath);
          setUndoStack([]);
          setRedoStack([]);
          setVolumeProfile(null);
          setPeakHighlights([]);
          replaceActiveBlobUrl(blobUrl ?? null);
          setVideoUrl(blobUrl ?? null);
          setStatusKey("status.browserPreviewMode");
          setStatusTone("idle");
        }
      } catch (err) {
        if (reqId !== loadReqIdRef.current) return;
        const message = String(err);
        setStatusKey("status.analyzeFailed");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: t("toast.openMediaFailed"),
          description: message,
        });
      } finally {
        if (reqId === loadReqIdRef.current) {
          setIsLoading(false);
        }
      }
    },
    [noiseDb, minSilenceDuration, selectedTrackIndex, pushToast, setStatusKey, replaceActiveBlobUrl, t]
  );

  // Open native file dialog (Ctrl+O)
  const handleOpenMediaDialog = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const selected = await invoke<string | null>("select_video_file_cmd");
        if (selected) {
          handleFileSelected(selected);
        }
      } catch (e) {
        logUiEvent("ERROR", "ui", `Open file dialog error: ${String(e)}`);
      }
    } else {
      browserFileInputRef.current?.click();
    }
  }, [handleFileSelected, logUiEvent]);

  // Listen for native OS window drag-drop events
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        if (!active) return;
        const uEnter = await listen("tauri://drag-enter", () => setIsWorkspaceDragOver(true));
        const uLeave = await listen("tauri://drag-leave", () => setIsWorkspaceDragOver(false));
        const uDrop = await listen<{ paths: string[] }>("tauri://drag-drop", (event) => {
          setIsWorkspaceDragOver(false);
          if (event.payload?.paths?.length > 0) {
            handleFileSelected(event.payload.paths[0]);
          }
        });
        if (active) {
          unlisteners.push(uEnter, uLeave, uDrop);
        } else {
          uEnter();
          uLeave();
          uDrop();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [handleFileSelected]);

  const handleRevealPath = useCallback(
    async (targetPath: string) => {
      if (!isTauriRuntime()) return;
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("reveal_in_folder_cmd", { targetPath });
      } catch (err) {
        pushToast({
          variant: "error",
          title: t("toast.revealFailed"),
          description: String(err),
        });
      }
    },
    [pushToast, t]
  );

  // Pick custom output directory
  const handleSelectOutputDir = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const dir = await invoke<string | null>("select_output_directory_cmd");
        if (dir) {
          setCustomOutputDir(dir);
          setStatusKey("status.outputDirSet", { dir });
          setStatusTone("idle");
          pushToast({
            variant: "info",
            title: t("toast.outputDirUpdated"),
            filePath: dir,
          });
        }
      } catch (e) {
        logUiEvent("ERROR", "ui", `Directory dialog error: ${String(e)}`);
      }
    }
  }, [pushToast, setStatusKey, logUiEvent, t]);

  const handleClearOutputDir = useCallback(() => {
    setCustomOutputDir(null);
    setStatusKey("status.outputDirReset");
    setStatusTone("idle");
    pushToast({
      variant: "info",
      title: t("toast.outputDirReset"),
      description: t("toast.outputDirResetDesc"),
    });
  }, [pushToast, setStatusKey, t]);

  // Race-condition-safe silence rescan helper
  const executeSilenceRescan = useCallback(
    async (
      targetDb: number,
      targetMinDur: number,
      targetTrack: number,
      refreshWaveform: boolean = false
    ) => {
      if (!filePath) return;
      const reqId = ++rescanReqIdRef.current;

      try {
        if (isTauriRuntime()) {
          const { invoke } = await import("@tauri-apps/api/core");

          if (refreshWaveform) {
            const [silences, waves] = await Promise.all([
              invoke<[number, number][]>("rescan_silence_cmd", {
                filePath,
                noiseDb: targetDb,
                minSilenceDuration: targetMinDur,
                trackIndex: targetTrack,
              }),
              invoke<number[]>("extract_track_waveform_cmd", {
                filePath,
                trackIndex: targetTrack,
              }),
            ]);

            if (reqId !== rescanReqIdRef.current) return;
            setSilenceIntervals(silences);
            setWaveformPeaks(waves);
            const updatedActive = computeActiveSegmentsWithPadding(silences, duration, 0.06);
            setActiveSegments(updatedActive);
            if (updatedActive.length > 0) {
              const idx = Math.min(selectedClipIndexRef.current ?? 0, updatedActive.length - 1);
              setSelectedClipIndex(idx);
              setInPoint(updatedActive[idx][0]);
              setOutPoint(updatedActive[idx][1]);
            } else {
              setSelectedClipIndex(null);
            }
            setStatusKey("status.trackScanSummary", {
              track: targetTrack + 1,
              silences: silences.length,
              clips: updatedActive.length,
            });
            setStatusTone("idle");
          } else {
            const silences = await invoke<[number, number][]>("rescan_silence_cmd", {
              filePath,
              noiseDb: targetDb,
              minSilenceDuration: targetMinDur,
              trackIndex: targetTrack,
            });

            if (reqId !== rescanReqIdRef.current) return;
            setSilenceIntervals(silences);
            const updatedActive = computeActiveSegmentsWithPadding(silences, duration, 0.06);
            setActiveSegments(updatedActive);
            if (updatedActive.length > 0) {
              const idx = Math.min(selectedClipIndexRef.current ?? 0, updatedActive.length - 1);
              setSelectedClipIndex(idx);
              setInPoint(updatedActive[idx][0]);
              setOutPoint(updatedActive[idx][1]);
            } else {
              setSelectedClipIndex(null);
            }
            setStatusKey("status.thresholdRescanSummary", {
              db: targetDb,
              minDur: targetMinDur,
              silences: silences.length,
              clips: updatedActive.length,
            });
            setStatusTone("idle");
          }
        }
      } catch (e) {
        logUiEvent("ERROR", "ui", `Silence rescan failed: ${String(e)}`);
        setStatusTone("error");
        setStatusKey("status.rescanFailed");
      }
    },
    [filePath, duration, setStatusKey, logUiEvent]
  );

  const handleSelectTrack = async (trackIdx: number) => {
    setSelectedTrackIndex(trackIdx);
    if (!filePath) return;
    setStatusKey("status.scanningTrack", { track: trackIdx + 1 });
    setStatusTone("busy");
    await executeSilenceRescan(noiseDb, minSilenceDuration, trackIdx, true);
  };

  const handleNoiseDbChange = useCallback(
    (newDb: number) => {
      setNoiseDb(newDb);
      if (!filePath) return;

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        executeSilenceRescan(newDb, minSilenceDuration, selectedTrackIndex, false);
      }, 180);
    },
    [filePath, minSilenceDuration, selectedTrackIndex, executeSilenceRescan]
  );

  const handleMinSilenceDurationChange = useCallback(
    (newMinDur: number) => {
      setMinSilenceDuration(newMinDur);
      if (!filePath) return;
      executeSilenceRescan(noiseDb, newMinDur, selectedTrackIndex, false);
    },
    [filePath, noiseDb, selectedTrackIndex, executeSilenceRescan]
  );

  const handleNextHighlight = useCallback(() => {
    if (peakHighlights.length === 0) {
      setStatusKey("status.noHighlights");
      setStatusTone("idle");
      return;
    }
    const nextPeak = peakHighlights.find((p) => p > currentTime + 0.5);
    const target = nextPeak !== undefined ? nextPeak : peakHighlights[0];
    setCurrentTime(target);
    setStatusKey("status.jumpedHighlight", { time: target.toFixed(2) });
    setStatusTone("idle");
  }, [peakHighlights, currentTime, setStatusKey]);

  const handleBuildHighlightReel = useCallback(() => {
    if (peakHighlights.length === 0) {
      setStatusKey("status.noHighlightPeaks");
      setStatusTone("idle");
      return;
    }
    const reelSegments = buildHighlightSegmentsFromPeaks(peakHighlights, duration, 2.5, 4.5);
    if (reelSegments.length === 0) return;

    pushUndoSnapshot(activeSegments);
    setActiveSegments(reelSegments);
    setSelectedClipIndex(0);
    setInPoint(reelSegments[0][0]);
    setOutPoint(reelSegments[0][1]);
    setCurrentTime(reelSegments[0][0]);
    setStatusKey("status.createdHighlights", { count: reelSegments.length });
    setStatusTone("idle");
  }, [peakHighlights, duration, activeSegments, pushUndoSnapshot, setStatusKey]);

  const handleSnapInToKeyframe = useCallback(() => {
    if (keyframes.length === 0 || inPoint === null) return;
    let closest = keyframes[0];
    let minDiff = Math.abs(keyframes[0] - inPoint);
    for (const kf of keyframes) {
      const diff = Math.abs(kf - inPoint);
      if (diff < minDiff) {
        minDiff = diff;
        closest = kf;
      }
    }
    pushUndoSnapshot(activeSegments);
    handleUpdateInPoint(closest);
    setCurrentTime(closest);
    setStatusKey("status.snappedInKeyframe", { time: closest.toFixed(3) });
    setStatusTone("idle");
  }, [keyframes, inPoint, activeSegments, pushUndoSnapshot, handleUpdateInPoint, setStatusKey]);

  const handleSeekPrevKeyframe = useCallback(() => {
    if (keyframes.length === 0) return;
    const prev = [...keyframes].reverse().find((kf) => kf < currentTime - 0.05);
    const target = prev !== undefined ? prev : keyframes[0];
    setCurrentTime(target);
    setStatusKey("status.prevKeyframe", { time: target.toFixed(3) });
    setStatusTone("idle");
  }, [keyframes, currentTime, setStatusKey]);

  const handleSeekNextKeyframe = useCallback(() => {
    if (keyframes.length === 0) return;
    const next = keyframes.find((kf) => kf > currentTime + 0.05);
    const target = next !== undefined ? next : keyframes[keyframes.length - 1];
    setCurrentTime(target);
    setStatusKey("status.nextKeyframe", { time: target.toFixed(3) });
    setStatusTone("idle");
  }, [keyframes, currentTime, setStatusKey]);

  const handleSliceAtPlayhead = useCallback(() => {
    if (activeSegments.length === 0) return;
    const nextSegments: [number, number][] = [];
    let sliced = false;
    let newSelectedIdx = selectedClipIndex;

    for (let i = 0; i < activeSegments.length; i++) {
      const [s, e] = activeSegments[i];
      if (!sliced && currentTime > s + 0.15 && currentTime < e - 0.15) {
        nextSegments.push([s, currentTime]);
        nextSegments.push([currentTime, e]);
        newSelectedIdx = nextSegments.length - 1;
        sliced = true;
      } else {
        nextSegments.push([s, e]);
      }
    }

    if (sliced) {
      pushUndoSnapshot(activeSegments);
      setActiveSegments(nextSegments);
      if (newSelectedIdx !== null && nextSegments[newSelectedIdx]) {
        setSelectedClipIndex(newSelectedIdx);
        setInPoint(nextSegments[newSelectedIdx][0]);
        setOutPoint(nextSegments[newSelectedIdx][1]);
      }
      setStatusKey("status.splitClipAt", {
        time: currentTime.toFixed(2),
        count: nextSegments.length,
      });
      setStatusTone("idle");
    } else {
      setStatusKey("status.movePlayheadInside");
      setStatusTone("idle");
    }
  }, [activeSegments, currentTime, selectedClipIndex, pushUndoSnapshot, setStatusKey]);

  const handleCyclePlaybackRate = useCallback(() => {
    const next =
      playbackRate === 1.0
        ? 1.5
        : playbackRate === 1.5
        ? 2.0
        : playbackRate === 2.0
        ? 4.0
        : 1.0;
    setPlaybackRate(next);
    setStatusKey("status.playbackSpeed", { rate: next.toFixed(1) });
    setStatusTone("idle");
  }, [playbackRate, setStatusKey]);

  const handleToggleSkipSilencePreview = useCallback(() => {
    const next = !skipSilencePreview;
    setSkipSilencePreview(next);
    setStatusKey(next ? "status.skipSilenceEnabled" : "status.skipSilenceDisabled");
    setStatusTone("idle");
  }, [skipSilencePreview, setStatusKey]);

  const handleAutoCalibrateNoiseFloor = useCallback(async () => {
    if (!filePath) return;
    const activeLoadReqId = loadReqIdRef.current;
    setIsCalibrating(true);
    setStatusKey("status.measuringLoudness");
    setStatusTone("busy");

    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const profile = await invoke<AudioVolumeProfile>("calibrate_silence_threshold_cmd", {
          filePath,
          trackIndex: selectedTrackIndex,
        });
        if (activeLoadReqId !== loadReqIdRef.current) return;

        setVolumeProfile(profile);
        setNoiseDb(profile.recommended_silence_db);

        const reqId = ++rescanReqIdRef.current;
        const silences = await invoke<[number, number][]>("rescan_silence_cmd", {
          filePath,
          noiseDb: profile.recommended_silence_db,
          minSilenceDuration,
          trackIndex: selectedTrackIndex,
        });
        if (activeLoadReqId !== loadReqIdRef.current || reqId !== rescanReqIdRef.current) return;

        pushUndoSnapshot(activeSegments);
        setSilenceIntervals(silences);
        const updatedActive = computeActiveSegmentsWithPadding(silences, duration, 0.06);
        setActiveSegments(updatedActive);
        if (updatedActive.length > 0) {
          setSelectedClipIndex(0);
          setInPoint(updatedActive[0][0]);
          setOutPoint(updatedActive[0][1]);
        } else {
          setSelectedClipIndex(null);
        }

        setStatusKey("status.calibratedThreshold", {
          db: profile.recommended_silence_db,
          count: updatedActive.length,
        });
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.calibratedTitle", { db: profile.recommended_silence_db }),
          description: t("toast.calibratedDesc", {
            mean: profile.mean_volume_db,
            max: profile.max_volume_db,
            count: updatedActive.length,
          }),
        });
      }
    } catch (e) {
      if (activeLoadReqId !== loadReqIdRef.current) return;
      setStatusKey("status.calibrationFailed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: t("toast.calibrationFailed"),
        description: String(e),
      });
    } finally {
      if (activeLoadReqId === loadReqIdRef.current) {
        setIsCalibrating(false);
      }
    }
  }, [
    filePath,
    selectedTrackIndex,
    minSilenceDuration,
    duration,
    activeSegments,
    pushUndoSnapshot,
    pushToast,
    setStatusKey,
    t,
  ]);

  const handleStripSilence = useCallback(() => {
    if (duration <= 0) return;
    const restoredSegments = computeActiveSegmentsWithPadding(silenceIntervals, duration, 0.06);
    if (restoredSegments.length > 0) {
      pushUndoSnapshot(activeSegments);
      setActiveSegments(restoredSegments);
      setSelectedClipIndex(0);
      setInPoint(restoredSegments[0][0]);
      setOutPoint(restoredSegments[0][1]);
      setCurrentTime(restoredSegments[0][0]);
      setStatusKey("status.appliedSilenceRemoval", { count: restoredSegments.length });
      setStatusTone("idle");
    } else {
      setStatusKey("status.noSilencesDetected");
      setStatusTone("idle");
    }
  }, [silenceIntervals, duration, activeSegments, pushUndoSnapshot, setStatusKey]);

  const handleSelectSegment = useCallback(
    (idx: number, start: number, end: number) => {
      setSelectedClipIndex(idx);
      setInPoint(start);
      setOutPoint(end);
      setCurrentTime(start);
      setStatusKey("status.clipSelected", {
        index: idx + 1,
        start: start.toFixed(2),
        end: end.toFixed(2),
      });
      setStatusTone("idle");
    },
    [setStatusKey]
  );

  const handleDoubleClickTimeline = useCallback(
    (time: number) => {
      const idx = activeSegments.findIndex(([s, e]) => time >= s && time <= e);
      if (idx !== -1) {
        const [s, e] = activeSegments[idx];
        handleSelectSegment(idx, s, e);
      }
    },
    [activeSegments, handleSelectSegment]
  );

  const handleRemoveSegment = useCallback(
    (indexToRemove: number) => {
      pushUndoSnapshot(activeSegments);
      const next = activeSegments.filter((_, idx) => idx !== indexToRemove);
      setActiveSegments(next);
      if (next.length === 0) {
        setSelectedClipIndex(null);
      } else if (selectedClipIndex !== null) {
        if (selectedClipIndex === indexToRemove) {
          const nextIdx = Math.min(indexToRemove, next.length - 1);
          setSelectedClipIndex(nextIdx);
          setInPoint(next[nextIdx][0]);
          setOutPoint(next[nextIdx][1]);
        } else if (selectedClipIndex > indexToRemove) {
          setSelectedClipIndex(selectedClipIndex - 1);
        }
      }
      setStatusKey("status.removedClip", { index: indexToRemove + 1 });
      setStatusTone("idle");
    },
    [activeSegments, selectedClipIndex, pushUndoSnapshot, setStatusKey]
  );

  // Single range cut export
  const handleExport = useCallback(async () => {
    if (!filePath) return;
    const start = inPoint ?? 0;
    const end = outPoint ?? duration;

    if (start >= end) {
      setStatusKey("status.invalidRange");
      setStatusTone("error");
      pushToast({
        variant: "warning",
        title: t("toast.invalidRangeTitle"),
        description: t("toast.invalidRangeDesc"),
      });
      return;
    }

    const modeKey = cutModeLabelKey(cutMode);
    setIsExporting(true);
    setStatusKey("status.exportingRange", { mode: { key: modeKey } });
    setStatusTone("busy");

    const defaultOutput = buildExportFilePath(
      filePath,
      customOutputDir,
      "_cut",
      containerFormat
    );

    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const res = await invoke<CutResult>("lossless_cut_cmd", {
          sourcePath: filePath,
          start,
          end,
          outputPath: defaultOutput,
          cutMode,
        });

        setStatusKey("status.exportedCutIn", { ms: res.elapsed_ms.toFixed(0) });
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.exportedMode", { mode: t(modeKey) }),
          elapsedMs: res.elapsed_ms,
          filePath: res.output_path,
        });
      } else {
        setStatusKey("status.tauriRequiredExport");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusKey("status.exportFailed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: t("status.exportFailed"),
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [
    filePath,
    inPoint,
    outPoint,
    duration,
    customOutputDir,
    cutMode,
    containerFormat,
    pushToast,
    setStatusKey,
    t,
  ]);

  // Batch separate clips export
  const handleBatchExport = useCallback(async () => {
    if (!filePath || activeSegments.length === 0) return;

    const modeKey = cutModeLabelKey(cutMode);
    setIsExporting(true);
    setStatusKey("status.batchExporting", {
      count: activeSegments.length,
      mode: { key: modeKey },
    });
    setStatusTone("busy");

    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const res = await invoke<BatchExportResult>("batch_export_segments_cmd", {
          sourcePath: filePath,
          segments: activeSegments,
          outputDirOverride: customOutputDir,
          cutMode,
          containerFormat: containerFormat === "auto" ? null : containerFormat,
        });

        setStatusKey("status.batchExported", {
          count: res.exported_count,
          ms: res.total_elapsed_ms.toFixed(0),
        });
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.exportedClipsCount", { count: res.exported_count }),
          elapsedMs: res.total_elapsed_ms,
          filePath: res.output_dir,
        });
      } else {
        setStatusKey("status.tauriRequiredBatch");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusKey("status.batchExportFailed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: t("status.batchExportFailed"),
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [
    filePath,
    activeSegments,
    customOutputDir,
    cutMode,
    containerFormat,
    pushToast,
    setStatusKey,
    t,
  ]);

  // Seamless merge export
  const handleSeamlessMerge = useCallback(async () => {
    if (!filePath || activeSegments.length === 0) return;

    const modeKey = cutModeLabelKey(cutMode);
    setIsExporting(true);
    setStatusKey("status.mergingClips", {
      count: activeSegments.length,
      mode: { key: modeKey },
    });
    setStatusTone("busy");

    const outputPathOverride = buildExportFilePath(
      filePath,
      customOutputDir,
      "_seamless_clean",
      containerFormat
    );

    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const res = await invoke<SeamlessMergeResult>("export_seamless_merge_cmd", {
          sourcePath: filePath,
          segments: activeSegments,
          outputPathOverride,
          cutMode,
        });

        setStatusKey("status.mergedClipsIn", {
          count: res.merged_segments_count,
          ms: res.total_elapsed_ms.toFixed(0),
        });
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.mergedClipsMode", {
            count: res.merged_segments_count,
            mode: t(modeKey),
          }),
          elapsedMs: res.total_elapsed_ms,
          filePath: res.output_path,
        });
      } else {
        setStatusKey("status.tauriRequiredMerge");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusKey("status.mergeExportFailed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: t("status.mergeExportFailed"),
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [
    filePath,
    activeSegments,
    customOutputDir,
    cutMode,
    containerFormat,
    pushToast,
    setStatusKey,
    t,
  ]);

  // Export NLE timeline (.edl + .fcpxml)
  const handleExportNleTimeline = useCallback(async () => {
    if (!filePath) return;
    const segmentsToExport: [number, number][] =
      activeSegments.length > 0
        ? activeSegments
        : [[inPoint ?? 0, outPoint ?? duration]];

    setIsExporting(true);
    setStatusKey("status.exportingNle");
    setStatusTone("busy");

    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const res = await invoke<NleExportResult>("export_nle_timeline_cmd", {
          sourcePath: filePath,
          segments: segmentsToExport,
          totalDuration: duration,
          outputDirOverride: customOutputDir,
          fps: inspectionData?.validation?.fps ?? null,
          width: inspectionData?.validation?.width ?? null,
          height: inspectionData?.validation?.height ?? null,
        });

        setStatusKey("status.exportedNle", { count: res.events_count });
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.exportedNleTitle", { count: res.events_count }),
          description: t("toast.exportedNleDesc"),
          filePath: res.fcpxml_path,
        });
      } else {
        setStatusKey("status.tauriRequiredNle");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusKey("status.nleExportFailed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: t("toast.nleExportFailed"),
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [
    filePath,
    activeSegments,
    inPoint,
    outPoint,
    duration,
    customOutputDir,
    inspectionData,
    pushToast,
    setStatusKey,
    t,
  ]);

  // Save full-resolution video frame snapshot
  const handleExportFrameSnapshot = useCallback(async () => {
    if (!filePath) return;
    setStatusKey("status.savingSnapshot", { time: currentTime.toFixed(2) });
    setStatusTone("busy");

    const outputPathOverride = customOutputDir
      ? buildExportFilePath(
          filePath,
          customOutputDir,
          `_snapshot_${currentTime.toFixed(2).replace(".", "_")}s`,
          "auto",
          "jpg"
        )
      : null;

    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const res = await invoke<SnapshotResult>("export_frame_snapshot_cmd", {
          sourcePath: filePath,
          timestampSec: currentTime,
          outputPathOverride,
        });

        setStatusKey("status.snapshotSaved", { ms: res.elapsed_ms.toFixed(0) });
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.snapshotSaved"),
          elapsedMs: res.elapsed_ms,
          filePath: res.output_path,
        });
      } else {
        setStatusKey("status.tauriRequiredSnapshot");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusKey("status.snapshotFailed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: t("status.snapshotFailed"),
        description: String(err),
      });
    }
  }, [filePath, currentTime, customOutputDir, pushToast, setStatusKey, t]);

  // Extract audio stream
  const handleExportAudioOnly = useCallback(
    async (format: string = "m4a") => {
      if (!filePath) return;
      setIsExporting(true);
      setStatusKey("status.extractingAudio", { fmt: format });
      setStatusTone("busy");

      const rangeSuffix =
        inPoint !== null && outPoint !== null
          ? `_${inPoint.toFixed(1)}s_${outPoint.toFixed(1)}s`
          : "";
      const outputPathOverride = customOutputDir
        ? buildExportFilePath(filePath, customOutputDir, `${rangeSuffix}_audio`, "auto", format)
        : null;

      try {
        if (isTauriRuntime()) {
          const { invoke } = await import("@tauri-apps/api/core");
          const res = await invoke<AudioExportResult>("export_audio_only_cmd", {
            sourcePath: filePath,
            start: inPoint,
            end: outPoint,
            outputPathOverride,
            trackIndex: selectedTrackIndex,
            formatOverride: format,
          });

          setStatusKey("status.audioExtracted", { ms: res.elapsed_ms.toFixed(0) });
          setStatusTone("idle");
          pushToast({
            variant: "success",
            title: t("toast.audioExtracted", { fmt: format }),
            elapsedMs: res.elapsed_ms,
            filePath: res.output_path,
          });
        } else {
          setStatusKey("status.tauriRequiredAudio");
          setStatusTone("idle");
        }
      } catch (err) {
        setStatusKey("status.audioFailed");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: t("status.audioFailed"),
          description: String(err),
        });
      } finally {
        setIsExporting(false);
      }
    },
    [filePath, inPoint, outPoint, selectedTrackIndex, customOutputDir, pushToast, setStatusKey, t]
  );

  // Global keyboard shortcuts (paused while modals or menus are open)
  useShortcuts({
    enabled:
      !isInspectorOpen &&
      !isShortcutsOpen &&
      !isExportMenuOpen &&
      !isLanguageMenuOpen &&
      !isLogsOpen,
    togglePlay: () => setIsPlaying((prev) => !prev),
    markIn: () => {
      pushUndoSnapshot(activeSegments);
      handleUpdateInPoint(currentTime);
      if (outPoint !== null && currentTime >= outPoint) {
        handleUpdateOutPoint(Math.min(duration, currentTime + 5.0));
      }
    },
    markOut: () => {
      pushUndoSnapshot(activeSegments);
      handleUpdateOutPoint(currentTime);
      if (inPoint !== null && currentTime <= inPoint) {
        handleUpdateInPoint(Math.max(0, currentTime - 5.0));
      }
    },
    triggerExport: handleExport,
    onNextHighlight: handleNextHighlight,
    stepFrameForward: () => setCurrentTime((t) => Math.min(duration, t + frameStepSec)),
    stepFrameBackward: () => setCurrentTime((t) => Math.max(0, t - frameStepSec)),
    seekPrevKeyframe: handleSeekPrevKeyframe,
    seekNextKeyframe: handleSeekNextKeyframe,
    sliceAtPlayhead: handleSliceAtPlayhead,
    toggleSkipSilencePreview: handleToggleSkipSilencePreview,
    cyclePlaybackSpeed: handleCyclePlaybackRate,
    rewindShuttle: () => setCurrentTime((t) => Math.max(0, t - 2.0)),
    zoomIn: () => setZoomLevel((z) => Math.min(16, z * 2)),
    zoomOut: () => setZoomLevel((z) => Math.max(1, z / 2)),
    undo: handleUndo,
    redo: handleRedo,
    openFile: handleOpenMediaDialog,
    exportSnapshot: handleExportFrameSnapshot,
    toggleInspector: () => {
      if (filePath) setIsInspectorOpen((prev) => !prev);
    },
    toggleLogs: () => {
      if (isLogsOpenRef.current) {
        setIsLogsOpen(false);
      } else {
        handleOpenLogs();
      }
    },
    deleteCurrentClip: () => {
      if (selectedClipIndex !== null) {
        handleRemoveSegment(selectedClipIndex);
      }
    },
  });

  const fileNameOnly = filePath ? filePath.split(/[/\\]/).pop() : null;
  const mediaBadge = formatMediaBadge(inspectionData);
  const validationFps = inspectionData?.validation?.fps;
  const frameStepSec =
    typeof validationFps === "number" && Number.isFinite(validationFps) && validationFps > 0
      ? 1 / validationFps
      : 1 / 30;
  const totalKeptSec = activeSegments.reduce(
    (acc, [s, e]) => acc + Math.max(0, e - s),
    0
  );
  const savedSec = Math.max(0, duration - totalKeptSec);
  const selectionDurationSec =
    inPoint !== null && outPoint !== null ? Math.max(0, outPoint - inPoint) : null;
  const isMultiClip = activeSegments.length > 1;
  const hasCustomExportOptions = containerFormat !== "auto" || customOutputDir !== null;
  const statusMessage = (() => {
    if ("raw" in status) return status.raw;
    if (!status.params) return t(status.key);
    const resolved: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(status.params)) {
      resolved[k] = typeof v === "object" ? t(v.key, v.params) : v;
    }
    return t(status.key, resolved);
  })();

  return (
    <div className="flex flex-col h-screen w-screen bg-[#0f1012] text-[#eceef2] select-none overflow-hidden font-sans antialiased">
      {/* Browser-preview fallback file picker (never rendered in Tauri desktop runtime) */}
      {!isTauri && (
        <input
          id="app-video-input"
          name="videoFile"
          ref={browserFileInputRef}
          type="file"
          accept="video/mp4,video/x-matroska,video/quicktime,video/webm"
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              const file = e.target.files[0];
              const blobUrl = URL.createObjectURL(file);
              const path = (file as unknown as { path?: string }).path || file.name;
              handleFileSelected(path, blobUrl);
              e.target.value = "";
            }
          }}
        />
      )}

      {/* FFmpeg Missing Banner */}
      {envStatus && !envStatus.ffmpeg_available && (
        <div className="flex items-center justify-between gap-3 px-4 py-1.5 bg-amber-500/10 border-b border-amber-500/25 text-amber-200 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
            <span className="truncate">
              {t("app.ffmpegMissing")}
              {envStatus.install_hint && (
                <span className="ml-2 text-amber-100/80">
                  {t("app.ffmpegInstallPrefix")}{" "}
                  <code
                    onClick={() => {
                      navigator.clipboard.writeText(envStatus.install_hint!).catch(() => {});
                      pushToast({
                        variant: "info",
                        title: t("toast.installCmdCopied"),
                        description: envStatus.install_hint!,
                      });
                    }}
                    title={t("app.ffmpegCopyTitle")}
                    className="px-1.5 py-0.5 rounded bg-black/40 border border-amber-400/25 text-amber-100 cursor-pointer hover:border-amber-300/50 transition-colors duration-150"
                  >
                    {envStatus.install_hint}
                  </code>
                </span>
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              pushToast({
                variant: "info",
                title: t("toast.ffmpegBinDir"),
                description: t("toast.ffmpegBinDirDesc"),
                filePath: envStatus.internal_bin_dir,
                durationMs: 8000,
              });
            }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 text-amber-100 text-[11px] font-medium shrink-0 whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer"
          >
            <FolderOpen className="w-3 h-3" />
            <span>{t("app.ffmpegBinaryFolder")}</span>
          </button>
        </div>
      )}

      {/* Top Navigation Bar (44px, 3-column desktop layout safe at 960px+) */}
      <header className="h-11 px-3.5 bg-[#16171b] border-b border-white/[0.07] flex items-center justify-between gap-3 shrink-0">
        {/* Left: Brand, Active File Switcher & Compact Media Badge */}
        <div className="flex items-center gap-2.5 flex-1 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <img src="/logo.svg" alt="SnipFlow" className="w-5 h-5 rounded" />
            <span className="font-semibold text-[13px] text-[#eceef2] tracking-[-0.015em]">
              SnipFlow
            </span>
          </div>

          <div className="h-4 w-px bg-white/[0.08] shrink-0" />

          <button
            type="button"
            onClick={handleOpenMediaDialog}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-[#262932] text-xs text-[#d8dce6] hover:text-white active:scale-[0.98] transition-[transform,background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 min-w-0 max-w-[230px] cursor-pointer"
            title={
              filePath
                ? t("app.switchVideoTitle", { path: filePath })
                : t("app.openVideoShortcut")
            }
          >
            <Film className="w-3.5 h-3.5 text-[#6e7485] shrink-0" />
            <span className="truncate">{fileNameOnly || t("app.openVideo")}</span>
          </button>

          {filePath && (
            <button
              type="button"
              onClick={() => setIsInspectorOpen(true)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#1e2026] hover:bg-[#262932] border border-white/[0.07] font-mono text-[10px] text-[#a1a6b4] hover:text-[#eceef2] whitespace-nowrap active:scale-[0.97] transition-[transform,background-color,color] duration-150 shrink-0 cursor-pointer"
              title={t("app.mediaInfoShortcut")}
            >
              {mediaBadge ? (
                <span>{mediaBadge}</span>
              ) : (
                <>
                  <Info className="w-3 h-3" />
                  <span>{t("app.info")}</span>
                </>
              )}
            </button>
          )}
        </div>

        {/* Center: Tri-State Cut Mode Segmented Control */}
        <div
          role="radiogroup"
          aria-label={t("app.cutModeLabel")}
          className="inline-flex items-center p-0.5 rounded-lg bg-[#0f1012] border border-white/[0.07] text-[11px] shrink-0"
        >
          {(
            [
              {
                id: "smart_copy",
                labelKey: "app.mode.smartCopy",
                descKey: "app.mode.smartCopyDesc",
              },
              {
                id: "stream_copy",
                labelKey: "app.mode.streamCopy",
                descKey: "app.mode.streamCopyDesc",
              },
              {
                id: "exact_frame",
                labelKey: "app.mode.exactFrame",
                descKey: "app.mode.exactFrameDesc",
              },
            ] as const
          ).map((item) => {
            const active = cutMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => {
                  setCutMode(item.id);
                  setStatusKey("status.cutModeUpdated", {
                    mode: { key: item.labelKey },
                  });
                  setStatusTone("idle");
                }}
                title={t(item.descKey)}
                className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap active:scale-[0.98] transition-[transform,background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
                  active
                    ? "bg-[#262932] text-[#eceef2] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                    : "text-[#6e7485] hover:text-[#c9cdd8]"
                }`}
              >
                {t(item.labelKey)}
              </button>
            );
          })}
        </div>

        {/* Right: Primary Export Button + Export Options Popover */}
        <div className="flex items-center justify-end flex-1 shrink-0">
          <div className="relative inline-flex items-center gap-1">
            <button
              type="button"
              onClick={isMultiClip ? handleSeamlessMerge : handleExport}
              disabled={!filePath || isExporting}
              className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md bg-amber-500 hover:bg-amber-400 text-[#0f1012] font-semibold text-xs disabled:opacity-40 active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 whitespace-nowrap cursor-pointer disabled:cursor-not-allowed"
              title={
                isMultiClip
                  ? t("app.mergeExportTitle", { count: activeSegments.length })
                  : t("app.exportCutTitle")
              }
            >
              {isExporting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{t("app.exporting")}</span>
                </>
              ) : isMultiClip ? (
                <>
                  <Zap className="w-3.5 h-3.5" />
                  <span>{t("app.mergeExport")}</span>
                  <span className="font-mono text-[10px] px-1 rounded bg-black/15 tabular-nums">
                    {activeSegments.length}
                  </span>
                </>
              ) : (
                <>
                  <Download className="w-3.5 h-3.5" />
                  <span>{t("app.exportCut")}</span>
                </>
              )}
            </button>

            <button
              ref={exportMenuTriggerRef}
              type="button"
              onClick={() => setIsExportMenuOpen((prev) => !prev)}
              aria-haspopup="menu"
              aria-expanded={isExportMenuOpen}
              aria-label={t("app.exportOptionsAria")}
              title={t("app.exportOptionsTitle")}
              className={`relative inline-flex items-center justify-center h-7 w-7 rounded-md border active:scale-[0.96] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
                isExportMenuOpen
                  ? "bg-[#262932] border-white/[0.16] text-[#eceef2]"
                  : "bg-[#1e2026] hover:bg-[#262932] border-white/[0.08] text-[#a1a6b4] hover:text-[#eceef2]"
              }`}
            >
              <ChevronDown
                className={`w-3.5 h-3.5 transition-transform duration-150 ${
                  isExportMenuOpen ? "rotate-180" : ""
                }`}
              />
              {hasCustomExportOptions && (
                <span
                  aria-hidden="true"
                  className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400"
                />
              )}
            </button>

            <ExportPopover
              isOpen={isExportMenuOpen}
              onClose={() => setIsExportMenuOpen(false)}
              triggerRef={exportMenuTriggerRef}
              disabled={!filePath}
              isExporting={isExporting}
              activeSegmentCount={activeSegments.length}
              selectionDurationSec={selectionDurationSec}
              containerFormat={containerFormat}
              customOutputDir={customOutputDir}
              onExportCut={handleExport}
              onSeamlessMerge={handleSeamlessMerge}
              onBatchExport={handleBatchExport}
              onExportNleTimeline={handleExportNleTimeline}
              onExportAudioOnly={handleExportAudioOnly}
              onChangeContainerFormat={(fmt) => {
                setContainerFormat(fmt);
                setStatusKey("status.containerUpdated", {
                  fmt: fmt === "auto" ? { key: "export.original" } : `.${fmt.toUpperCase()}`,
                });
                setStatusTone("idle");
              }}
              onSelectOutputDir={handleSelectOutputDir}
              onClearOutputDir={handleClearOutputDir}
            />
          </div>
        </div>
      </header>

      {/* Main Workspace */}
      <main
        onDragOver={(e) => {
          if (!filePath || isTauri) return;
          e.preventDefault();
          if (!isWorkspaceDragOver) setIsWorkspaceDragOver(true);
        }}
        onDragLeave={(e) => {
          if (!filePath || isTauri) return;
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setIsWorkspaceDragOver(false);
        }}
        onDrop={(e) => {
          if (!filePath || isTauri) return;
          e.preventDefault();
          setIsWorkspaceDragOver(false);
          if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            const file = e.dataTransfer.files[0];
            const blobUrl = URL.createObjectURL(file);
            const path = (file as unknown as { path?: string }).path || file.name;
            handleFileSelected(path, blobUrl);
          }
        }}
        className="relative flex-1 flex flex-col overflow-hidden min-h-0"
      >
        {filePath && isWorkspaceDragOver && (
          <div className="pointer-events-none absolute inset-3 z-40 rounded-xl border-2 border-dashed border-amber-400/75 bg-[#0f1012]/80 backdrop-blur-[2px] flex items-center justify-center">
            <div className="px-4 py-2.5 rounded-lg bg-[#1e2026] border border-amber-400/35 shadow-xl flex items-center gap-2.5 text-xs font-medium text-[#eceef2]">
              <Film className="w-4 h-4 text-amber-400" />
              <span>{t("app.dropToSwitch")}</span>
            </div>
          </div>
        )}
        {filePath && isLoading && (
          <div className="absolute inset-0 z-30 bg-[#0f1012]/70 backdrop-blur-[2px] flex items-center justify-center pointer-events-auto">
            <div className="px-4 py-2.5 rounded-lg bg-[#18191e] border border-white/[0.1] shadow-lg flex items-center gap-2.5 text-xs text-[#eceef2]">
              <span className="h-3.5 w-3.5 rounded-full border-2 border-amber-400 border-t-transparent animate-spin" />
              <span>{t("app.analyzingMedia")}</span>
            </div>
          </div>
        )}
        {!filePath ? (
          <DropZone
            onFileSelected={handleFileSelected}
            isLoading={isLoading}
            onDialogError={(msg) => logUiEvent("ERROR", "ui", msg)}
          />
        ) : (
          <>
            {/* Video Monitor */}
            <div className="flex-1 min-h-0 w-full flex items-center justify-center bg-black">
              {videoUrl ? (
                <VideoPlayer
                  src={videoUrl}
                  isPlaying={isPlaying}
                  currentTime={currentTime}
                  duration={duration}
                  playbackRate={playbackRate}
                  frameStepSec={frameStepSec}
                  skipSilencePreview={skipSilencePreview}
                  silenceIntervals={silenceIntervals}
                  onTimeUpdate={setCurrentTime}
                  onDurationDetected={(detected) => {
                    if (duration <= 0 && detected > 0) {
                      setDuration(detected);
                      setInPoint(0);
                      setOutPoint(detected);
                    }
                  }}
                  onTogglePlay={() => setIsPlaying((prev) => !prev)}
                  onEnded={() => setIsPlaying(false)}
                  onCyclePlaybackRate={handleCyclePlaybackRate}
                  onToggleSkipSilencePreview={handleToggleSkipSilencePreview}
                  onSnapshot={handleExportFrameSnapshot}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-black text-xs text-[#6e7485]">
                  {t("app.noPreviewAvailable")}
                </div>
              )}
            </div>

            {/* Editing Toolbar & 4-Track Timeline Dock */}
            <section
              aria-label={t("app.timelineWorkspaceAria")}
              className="bg-[#16171b] border-t border-white/[0.07] flex flex-col shrink-0"
            >
              <Toolbar
                inPoint={inPoint}
                outPoint={outPoint}
                currentTime={currentTime}
                keyframes={keyframes}
                isMagneticSnapEnabled={isMagneticSnapEnabled}
                noiseDb={noiseDb}
                minSilenceDuration={minSilenceDuration}
                zoomLevel={zoomLevel}
                isCalibrating={isCalibrating}
                silenceCount={silenceIntervals.length}
                audioTracks={audioTracks}
                selectedTrackIndex={selectedTrackIndex}
                highlightCount={peakHighlights.length}
                totalKeptSec={totalKeptSec}
                savedSec={savedSec}
                undoCount={undoStack.length}
                redoCount={redoStack.length}
                onUndo={handleUndo}
                onRedo={handleRedo}
                onAutoCalibrateNoiseFloor={handleAutoCalibrateNoiseFloor}
                onSelectTrack={handleSelectTrack}
                onToggleMagneticSnap={() => setIsMagneticSnapEnabled((prev) => !prev)}
                onNoiseDbChange={handleNoiseDbChange}
                onMinSilenceDurationChange={handleMinSilenceDurationChange}
                onZoomIn={() => setZoomLevel((z) => Math.min(16, z * 2))}
                onZoomOut={() => setZoomLevel((z) => Math.max(1, z / 2))}
                onMarkIn={() => {
                  pushUndoSnapshot(activeSegments);
                  handleUpdateInPoint(currentTime);
                  if (outPoint !== null && currentTime >= outPoint) {
                    handleUpdateOutPoint(Math.min(duration, currentTime + 5.0));
                  }
                }}
                onMarkOut={() => {
                  pushUndoSnapshot(activeSegments);
                  handleUpdateOutPoint(currentTime);
                  if (inPoint !== null && currentTime <= inPoint) {
                    handleUpdateInPoint(Math.max(0, currentTime - 5.0));
                  }
                }}
                onSliceAtPlayhead={handleSliceAtPlayhead}
                onSnapInToKeyframe={handleSnapInToKeyframe}
                onStripSilence={handleStripSilence}
                onNextHighlight={handleNextHighlight}
                onBuildHighlightReel={handleBuildHighlightReel}
              />

              <TimelineCanvas
                duration={duration}
                currentTime={currentTime}
                inPoint={inPoint}
                outPoint={outPoint}
                keyframes={keyframes}
                silenceIntervals={silenceIntervals}
                activeSegments={activeSegments}
                selectedClipIndex={selectedClipIndex}
                peakHighlights={peakHighlights}
                waveformPeaks={waveformPeaks}
                noiseDb={noiseDb}
                isMagneticSnapEnabled={isMagneticSnapEnabled}
                zoomLevel={zoomLevel}
                onSeek={(t) => setCurrentTime(t)}
                onChangeInPoint={handleUpdateInPoint}
                onChangeOutPoint={handleUpdateOutPoint}
                onSelectSegment={handleSelectSegment}
                onRemoveSegment={handleRemoveSegment}
                onTrimDragStart={() => pushUndoSnapshot(activeSegments)}
                onWheelZoom={(dir) =>
                  setZoomLevel((z) => (dir === "in" ? Math.min(16, z * 2) : Math.max(1, z / 2)))
                }
                onDoubleClickTime={handleDoubleClickTimeline}
                onDragStart={() => setIsPlaying(false)}
              />
            </section>
          </>
        )}
      </main>

      {/* Minimal 26px Status Bar */}
      <footer className="h-[26px] px-3.5 bg-[#131418] border-t border-white/[0.07] flex items-center justify-between gap-3 text-[11px] text-[#6e7485] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span
            aria-hidden="true"
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              statusTone === "busy"
                ? "bg-amber-400 animate-pulse"
                : statusTone === "error"
                ? "bg-red-400"
                : "bg-[#4b5060]"
            }`}
          />
          <span className="truncate text-[#a1a6b4]">{statusMessage}</span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {filePath && (
            <span className="font-mono text-[10px] text-[#6e7485] tabular-nums">
              {t(
                activeSegments.length === 1
                  ? "app.clipCountSingular"
                  : "app.clipCountPlural",
                { count: activeSegments.length }
              )}
            </span>
          )}
          <div className="relative">
            <button
              ref={languageMenuTriggerRef}
              type="button"
              onClick={() => {
                setIsExportMenuOpen(false);
                setIsLanguageMenuOpen((prev) => !prev);
              }}
              aria-haspopup="menu"
              aria-expanded={isLanguageMenuOpen}
              title={t("app.switchLanguageTitle")}
              aria-label={t("app.switchLanguageTitle")}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] whitespace-nowrap active:scale-[0.97] transition-[transform,color,background-color] duration-150 cursor-pointer ${
                isLanguageMenuOpen
                  ? "bg-white/[0.1] text-[#eceef2]"
                  : "text-[#a1a6b4] hover:text-[#eceef2] hover:bg-white/[0.06]"
              }`}
            >
              <Languages className="w-3 h-3" />
              <span>{currentLocaleOption.nativeLabel}</span>
              <ChevronUp
                className={`w-2.5 h-2.5 transition-transform duration-150 ${
                  isLanguageMenuOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            <LanguagePopover
              isOpen={isLanguageMenuOpen}
              onClose={() => setIsLanguageMenuOpen(false)}
              triggerRef={languageMenuTriggerRef}
            />
          </div>
          <button
            type="button"
            onClick={handleOpenLogs}
            title={t("app.logsTitle")}
            aria-label={t("app.logsTitle")}
            className="relative inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-white/[0.06] whitespace-nowrap active:scale-[0.97] transition-[transform,color,background-color] duration-150 cursor-pointer"
          >
            <ScrollText className="w-3 h-3" />
            <span>{t("app.logs")}</span>
            {hasUnreadErrors && (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-red-400"
              />
            )}
          </button>
          <button
            type="button"
            onClick={() => setIsShortcutsOpen(true)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-white/[0.06] whitespace-nowrap active:scale-[0.97] transition-[transform,color,background-color] duration-150 cursor-pointer"
          >
            <HelpCircle className="w-3 h-3" />
            <span>{t("app.shortcuts")}</span>
          </button>
        </div>
      </footer>

      <ToastContainer
        toasts={toasts}
        onDismiss={dismissToast}
        onOpenPath={isTauri ? handleRevealPath : undefined}
      />

      <MediaInspectorModal
        isOpen={isInspectorOpen}
        onClose={() => setIsInspectorOpen(false)}
        inspection={inspectionData}
        volumeProfile={volumeProfile}
        duration={duration}
        silenceCount={silenceIntervals.length}
        activeClipCount={activeSegments.length}
        totalKeptSec={totalKeptSec}
        savedSec={savedSec}
      />

      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />

      <LogsModal
        isOpen={isLogsOpen}
        onClose={() => setIsLogsOpen(false)}
        entries={logEntries}
        logFilePath={logFilePath}
        isLoading={isLoadingLogs}
        onRefresh={loadLogs}
        onClear={handleClearLogs}
        onOpenLogFolder={isTauri ? handleRevealPath : undefined}
      />
    </div>
  );
};
