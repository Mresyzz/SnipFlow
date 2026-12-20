import React, { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { DropZone } from "./components/DropZone";
import { VideoPlayer } from "./components/VideoPlayer";
import { TimelineCanvas } from "./components/TimelineCanvas";
import { Toolbar } from "./components/Toolbar";
import { MediaInspectorModal } from "./components/MediaInspectorModal";
import { ExportPopover } from "./components/ExportPopover";
import { LanguagePopover } from "./components/LanguagePopover";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { LogsModal } from "./components/LogsModal";
import { BatchQueueModal } from "./components/BatchQueueModal";
import { ToastContainer, ToastMessage, ToastVariant } from "./components/ToastContainer";
import { useShortcuts } from "./hooks/useShortcuts";
import { TranslationKey, useI18n } from "./i18n";
import { convertTauriFileSrc, invokeTauri, isTauriRuntime, listenTauriEvent } from "./utils/tauri";
import { copyTextToClipboard } from "./utils/clipboard";
import {
  areSegmentListsEqual,
  deleteClipDraft,
  loadClipDraft,
  loadRecentFiles,
  RecentFileEntry,
  recordRecentFile,
  removeRecentFile,
  saveClipDraft,
} from "./utils/drafts";
import {
  SavedPrefs,
  buildExportFilePath,
  buildHighlightSegmentsFromPeaks,
  clampSegmentBounds,
  computeActiveSegmentsWithPadding,
  cutModeLabelKey,
  formatMediaBadge,
  formatSegmentsCsv,
  formatYouTubeChapters,
  insertSegmentSorted,
  invertActiveSegments,
  isAudioOnlyFileName,
  isSupportedVideoFileName,
  loadSavedPrefs,
  mergeAdjacentSegments,
  parseSegmentsCsv,
  savePrefs,
  utcNowString,
} from "./utils/timeline";
import {
  MediaInspection,
  CutResult,
  BatchExportResult,
  BatchQueueItemResult,
  BatchQueueResult,
  SeamlessMergeResult,
  NleExportResult,
  SnapshotResult,
  AudioExportResult,
  EnvironmentStatus,
  AudioStreamInfo,
  AudioVolumeProfile,
  ClipDraft,
  ContainerFormat,
  CutMode,
  ExportProgressPayload,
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
  X,
} from "lucide-react";

type StatusParamValue =
  | string
  | number
  | { key: TranslationKey; params?: Record<string, string | number> };

type StatusState =
  | { key: TranslationKey; params?: Record<string, StatusParamValue> }
  | { raw: string };

export const App: React.FC = () => {
  const { t, currentLocaleOption } = useI18n();
  const isTauri = isTauriRuntime();
  const browserFileInputRef = useRef<HTMLInputElement | null>(null);
  const browserBatchInputRef = useRef<HTMLInputElement | null>(null);
  const browserCsvInputRef = useRef<HTMLInputElement | null>(null);
  const initialFileCheckedRef = useRef<boolean>(false);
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
  const [loopSelection, setLoopSelection] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [volume, setVolume] = useState<number>(initialPrefsRef.current.volume);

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
  const [silencePaddingSec, setSilencePaddingSec] = useState<number>(
    initialPrefsRef.current.silencePaddingSec
  );
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [customOutputDir, setCustomOutputDir] = useState<string | null>(null);

  const [cutMode, setCutMode] = useState<CutMode>(initialPrefsRef.current.cutMode);
  const [containerFormat, setContainerFormat] = useState<ContainerFormat>(
    initialPrefsRef.current.containerFormat
  );
  const [normalizeAudio, setNormalizeAudio] = useState<boolean>(
    initialPrefsRef.current.normalizeAudio
  );
  const [isCalibrating, setIsCalibrating] = useState<boolean>(false);
  const [inspectionData, setInspectionData] = useState<MediaInspection | null>(null);
  const [isInspectorOpen, setIsInspectorOpen] = useState<boolean>(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState<boolean>(false);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [isLanguageMenuOpen, setIsLanguageMenuOpen] = useState<boolean>(false);
  const [isLogsOpen, setIsLogsOpen] = useState<boolean>(false);
  const [isBatchQueueOpen, setIsBatchQueueOpen] = useState<boolean>(false);
  const [batchQueueFiles, setBatchQueueFiles] = useState<string[]>([]);
  const [isBatchQueueRunning, setIsBatchQueueRunning] = useState<boolean>(false);
  const [batchLiveItems, setBatchLiveItems] = useState<Record<string, BatchQueueItemResult>>({});
  const [batchQueueResult, setBatchQueueResult] = useState<BatchQueueResult | null>(null);
  const [pendingDraft, setPendingDraft] = useState<ClipDraft | null>(null);
  const [recentFiles, setRecentFiles] = useState<RecentFileEntry[]>(() => loadRecentFiles());
  const [exportProgress, setExportProgress] = useState<ExportProgressPayload | null>(null);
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
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastSeqRef = useRef<number>(0);
  const blobUrlRef = useRef<string | null>(null);
  const isExportingRef = useRef<boolean>(false);
  isExportingRef.current = isExporting || isBatchQueueRunning;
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
    savePrefs({
      cutMode,
      noiseDb,
      minSilenceDuration,
      silencePaddingSec,
      isMagneticSnapEnabled,
      containerFormat,
      normalizeAudio,
      volume,
    });
  }, [
    cutMode,
    noiseDb,
    minSilenceDuration,
    silencePaddingSec,
    isMagneticSnapEnabled,
    containerFormat,
    normalizeAudio,
    volume,
  ]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
      }
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const fileLabel = filePath ? filePath.split(/[/\\]/).pop() : null;
    if (!fileLabel) {
      document.title = "SnipFlow";
      return;
    }
    if (isExporting && exportProgress && exportProgress.total > 0) {
      const pct = Math.min(100, Math.round((exportProgress.completed / exportProgress.total) * 100));
      document.title = `[${pct}%] ${fileLabel} — SnipFlow`;
      return;
    }
    document.title = `${fileLabel} — SnipFlow`;
  }, [filePath, isExporting, exportProgress]);

  useEffect(() => {
    if (!isExporting && !isBatchQueueRunning) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isExporting, isBatchQueueRunning]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlistenProgress: (() => void) | null = null;
    let unlistenBatchItem: (() => void) | null = null;
    void listenTauriEvent<ExportProgressPayload>("snipflow://export-progress", (payload) => {
      if (active) {
        setExportProgress(payload);
      }
    })
      .then((fn) => {
        if (active) {
          unlistenProgress = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    void listenTauriEvent<BatchQueueItemResult>("snipflow://batch-item", (item) => {
      if (active && item?.input_path) {
        setBatchLiveItems((prev) => ({ ...prev, [item.input_path]: item }));
      }
    })
      .then((fn) => {
        if (active) {
          unlistenBatchItem = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      if (unlistenProgress) unlistenProgress();
      if (unlistenBatchItem) unlistenBatchItem();
    };
  }, []);

  useEffect(() => {
    if (
      !filePath ||
      duration <= 0 ||
      isLoading ||
      activeSegments.length === 0 ||
      pendingDraft ||
      (undoStack.length === 0 && redoStack.length === 0)
    ) {
      return;
    }
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
    }
    draftSaveTimerRef.current = setTimeout(() => {
      saveClipDraft({
        path: filePath,
        duration,
        activeSegments,
        selectedClipIndex,
        noiseDb,
        minSilenceDuration,
        silencePaddingSec,
        updatedAt: Date.now(),
      });
    }, 500);
  }, [
    filePath,
    duration,
    isLoading,
    activeSegments,
    selectedClipIndex,
    noiseDb,
    minSilenceDuration,
    silencePaddingSec,
    pendingDraft,
    undoStack.length,
    redoStack.length,
  ]);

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
        void invokeTauri("append_frontend_log_cmd", { level, target, message: clean })
          .then(async () => {
            if (isLogsOpenRef.current) {
              const snap = await invokeTauri<LogsSnapshot>("get_logs_cmd");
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
        const snap = await invokeTauri<LogsSnapshot>("get_logs_cmd");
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
        await invokeTauri("clear_logs_cmd");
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
    setPendingDraft(null);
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
      if (selectedClipIndex !== null && selectedClipIndex >= 0 && selectedClipIndex < activeSegments.length) {
        const currentOut = activeSegments[selectedClipIndex][1];
        const [clampedIn] = clampSegmentBounds(
          activeSegments,
          selectedClipIndex,
          newIn,
          currentOut,
          duration
        );
        setInPoint(clampedIn);
        setActiveSegments((prev) => {
          if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
          const next = [...prev];
          const [s, e] = clampSegmentBounds(prev, selectedClipIndex, newIn, prev[selectedClipIndex][1], duration);
          next[selectedClipIndex] = [s, e];
          return next;
        });
      } else {
        setInPoint(newIn);
      }
    },
    [selectedClipIndex, activeSegments, duration]
  );

  const handleUpdateOutPoint = useCallback(
    (newOut: number) => {
      if (selectedClipIndex !== null && selectedClipIndex >= 0 && selectedClipIndex < activeSegments.length) {
        const currentIn = activeSegments[selectedClipIndex][0];
        const [, clampedOut] = clampSegmentBounds(
          activeSegments,
          selectedClipIndex,
          currentIn,
          newOut,
          duration
        );
        setOutPoint(clampedOut);
        setActiveSegments((prev) => {
          if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
          const next = [...prev];
          const [s, e] = clampSegmentBounds(prev, selectedClipIndex, prev[selectedClipIndex][0], newOut, duration);
          next[selectedClipIndex] = [s, e];
          return next;
        });
      } else {
        setOutPoint(newOut);
      }
    },
    [selectedClipIndex, activeSegments, duration]
  );

  useEffect(() => {
    async function checkEnv() {
      if (isTauriRuntime()) {
        try {
          const status = await invokeTauri<EnvironmentStatus>("check_environment_cmd");
          setEnvStatus(status);
        } catch (e) {
          logUiEvent("ERROR", "ui", `Environment check error: ${String(e)}`);
        }
      }
    }
    checkEnv();
  }, [logUiEvent]);

  const handleFileSelected = useCallback(
    async (selectedPath: string, blobUrl?: string) => {
      const reqId = ++loadReqIdRef.current;
      ++rescanReqIdRef.current;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      setSelectedTrackIndex(0);
      setZoomLevel(1);
      setPendingDraft(null);
      setIsLoading(true);
      setIsPlaying(false);
      setStatusKey("status.analyzingMedia");
      setStatusTone("busy");

      try {
        if (isTauriRuntime()) {
          const res = await invokeTauri<MediaInspection>("inspect_media_cmd", {
            filePath: selectedPath,
            noiseDb,
            minSilenceDuration,
            trackIndex: 0,
            paddingSec: silencePaddingSec,
          });
          if (reqId !== loadReqIdRef.current) return;

          setFilePath(selectedPath);
          setRecentFiles(recordRecentFile(selectedPath));
          setUndoStack([]);
          setRedoStack([]);
          setVolumeProfile(null);

          try {
            const converted = await convertTauriFileSrc(selectedPath);
            if (reqId !== loadReqIdRef.current) return;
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

          if (res.duration > 0) {
            const saved = loadClipDraft(selectedPath, res.duration);
            if (saved && !areSegmentListsEqual(saved.activeSegments, res.active_segments)) {
              setPendingDraft(saved);
            }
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

          if (res.audio_tracks.length > 0 || res.validation?.has_video) {
            void invokeTauri<number[]>("scan_peak_highlights_cmd", {
              filePath: selectedPath,
              thresholdLufs: -14.0,
            })
              .then((highlights) => {
                if (reqId === loadReqIdRef.current && Array.isArray(highlights)) {
                  setPeakHighlights(highlights);
                }
              })
              .catch(() => {});
          }
        } else {
          setFilePath(selectedPath);
          setInspectionData(null);
          setDuration(0);
          setCurrentTime(0);
          setKeyframes([]);
          setSilenceIntervals([]);
          setActiveSegments([]);
          setSelectedClipIndex(null);
          setAudioTracks([]);
          setWaveformPeaks([]);
          setInPoint(null);
          setOutPoint(null);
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
    [noiseDb, minSilenceDuration, silencePaddingSec, pushToast, setStatusKey, replaceActiveBlobUrl, t]
  );

  useEffect(() => {
    if (initialFileCheckedRef.current || !isTauriRuntime()) return;
    initialFileCheckedRef.current = true;
    void invokeTauri<string | null>("take_initial_file_cmd")
      .then((initialPath) => {
        if (initialPath) {
          void handleFileSelected(initialPath);
        }
      })
      .catch(() => {});
  }, [handleFileSelected]);

  const handleEnqueueBatchFiles = useCallback((paths: string[]) => {
    const valid = paths.filter(isSupportedVideoFileName);
    if (valid.length === 0) return;
    setBatchQueueFiles((prev) => {
      const seen = new Set(prev);
      const next = [...prev];
      for (const p of valid) {
        if (!seen.has(p)) {
          seen.add(p);
          next.push(p);
        }
      }
      return next;
    });
    setBatchQueueResult(null);
    setIsBatchQueueOpen(true);
  }, []);

  const handleOpenMediaDialog = useCallback(async () => {
    if (isExportingRef.current) {
      setStatusKey("status.exportBusySwitchBlocked");
      setStatusTone("idle");
      pushToast({ variant: "info", title: t("status.exportBusySwitchBlocked") });
      return;
    }
    if (isTauriRuntime()) {
      try {
        const selected = await invokeTauri<string | null>("select_video_file_cmd");
        if (selected) {
          handleFileSelected(selected);
        }
      } catch (e) {
        logUiEvent("ERROR", "ui", `Open file dialog error: ${String(e)}`);
      }
    } else {
      browserFileInputRef.current?.click();
    }
  }, [handleFileSelected, logUiEvent, pushToast, setStatusKey, t]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        if (!active) return;
        const uEnter = await listen("tauri://drag-enter", () => {
          if (!isExportingRef.current) setIsWorkspaceDragOver(true);
        });
        const uLeave = await listen("tauri://drag-leave", () => setIsWorkspaceDragOver(false));
        const uDrop = await listen<{ paths: string[] }>("tauri://drag-drop", (event) => {
          setIsWorkspaceDragOver(false);
          const droppedPaths = event.payload?.paths ?? [];
          if (droppedPaths.length > 0 && isExportingRef.current) {
            setStatusKey("status.exportBusySwitchBlocked");
            setStatusTone("idle");
            pushToast({ variant: "info", title: t("status.exportBusySwitchBlocked") });
            return;
          }
          if (droppedPaths.length > 1) {
            const videoPaths = droppedPaths.filter(isSupportedVideoFileName);
            if (videoPaths.length > 1) {
              handleEnqueueBatchFiles(videoPaths);
              return;
            }
          }
          if (droppedPaths.length > 0) {
            handleFileSelected(droppedPaths[0]);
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
  }, [handleFileSelected, handleEnqueueBatchFiles, pushToast, setStatusKey, t]);

  const handleRevealPath = useCallback(
    async (targetPath: string) => {
      if (!isTauriRuntime()) return;
      try {
        await invokeTauri("reveal_in_folder_cmd", { targetPath });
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

  const handleSelectOutputDir = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        const dir = await invokeTauri<string | null>("select_output_directory_cmd");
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

  const executeSilenceRescan = useCallback(
    async (
      targetDb: number,
      targetMinDur: number,
      targetTrack: number,
      refreshWaveform: boolean = false
    ) => {
      if (!filePath) return;
      const activeLoadReqId = loadReqIdRef.current;
      const reqId = ++rescanReqIdRef.current;

      try {
        if (isTauriRuntime()) {
          if (refreshWaveform) {
            const [silences, waves] = await Promise.all([
              invokeTauri<[number, number][]>("rescan_silence_cmd", {
                filePath,
                noiseDb: targetDb,
                minSilenceDuration: targetMinDur,
                trackIndex: targetTrack,
                knownDuration: audioTracks.length > 0 && duration > 0 ? duration : null,
              }),
              invokeTauri<number[]>("extract_track_waveform_cmd", {
                filePath,
                trackIndex: targetTrack,
              }),
            ]);

            if (reqId !== rescanReqIdRef.current || activeLoadReqId !== loadReqIdRef.current) return;
            setSilenceIntervals(silences);
            setWaveformPeaks(waves);
            const updatedActive = computeActiveSegmentsWithPadding(
              silences,
              duration,
              silencePaddingSec
            );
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
            const silences = await invokeTauri<[number, number][]>("rescan_silence_cmd", {
              filePath,
              noiseDb: targetDb,
              minSilenceDuration: targetMinDur,
              trackIndex: targetTrack,
              knownDuration: audioTracks.length > 0 && duration > 0 ? duration : null,
            });

            if (reqId !== rescanReqIdRef.current || activeLoadReqId !== loadReqIdRef.current) return;
            setSilenceIntervals(silences);
            const updatedActive = computeActiveSegmentsWithPadding(
              silences,
              duration,
              silencePaddingSec
            );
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
    [filePath, duration, audioTracks.length, silencePaddingSec, setStatusKey, logUiEvent]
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

  const handleSilencePaddingChange = useCallback(
    (newPad: number) => {
      setSilencePaddingSec(newPad);
      if (!filePath || duration <= 0 || silenceIntervals.length === 0) return;
      const nextSegs = computeActiveSegmentsWithPadding(silenceIntervals, duration, newPad);
      if (nextSegs.length > 0) {
        pushUndoSnapshot(activeSegments);
        setActiveSegments(nextSegs);
        const idx = Math.min(selectedClipIndexRef.current ?? 0, nextSegs.length - 1);
        setSelectedClipIndex(idx);
        setInPoint(nextSegs[idx][0]);
        setOutPoint(nextSegs[idx][1]);
      }
      setStatusKey("status.paddingUpdated", {
        ms: Math.round(newPad * 1000),
        count: nextSegs.length,
      });
      setStatusTone("idle");
    },
    [filePath, duration, silenceIntervals, activeSegments, pushUndoSnapshot, setStatusKey]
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

  const handleToggleLoopSelection = useCallback(() => {
    const next = !loopSelection;
    setLoopSelection(next);
    setStatusKey(next ? "status.loopSelectionEnabled" : "status.loopSelectionDisabled");
    setStatusTone("idle");
  }, [loopSelection, setStatusKey]);

  const handleToggleMute = useCallback(() => {
    setIsMuted((prev) => !prev);
  }, []);

  const handleAutoCalibrateNoiseFloor = useCallback(async () => {
    if (!filePath) return;
    const activeLoadReqId = loadReqIdRef.current;
    setIsCalibrating(true);
    setStatusKey("status.measuringLoudness");
    setStatusTone("busy");

    try {
      if (isTauriRuntime()) {
        const profile = await invokeTauri<AudioVolumeProfile>("calibrate_silence_threshold_cmd", {
          filePath,
          trackIndex: selectedTrackIndex,
        });
        if (activeLoadReqId !== loadReqIdRef.current) return;

        setVolumeProfile(profile);
        setNoiseDb(profile.recommended_silence_db);

        const reqId = ++rescanReqIdRef.current;
        const silences = await invokeTauri<[number, number][]>("rescan_silence_cmd", {
          filePath,
          noiseDb: profile.recommended_silence_db,
          minSilenceDuration,
          trackIndex: selectedTrackIndex,
          knownDuration: audioTracks.length > 0 && duration > 0 ? duration : null,
        });
        if (activeLoadReqId !== loadReqIdRef.current || reqId !== rescanReqIdRef.current) return;

        pushUndoSnapshot(activeSegments);
        setSilenceIntervals(silences);
        const updatedActive = computeActiveSegmentsWithPadding(
          silences,
          duration,
          silencePaddingSec
        );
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
    silencePaddingSec,
    duration,
    audioTracks.length,
    activeSegments,
    pushUndoSnapshot,
    pushToast,
    setStatusKey,
    t,
  ]);

  const handleStripSilence = useCallback(() => {
    if (duration <= 0) return;
    const restoredSegments = computeActiveSegmentsWithPadding(
      silenceIntervals,
      duration,
      silencePaddingSec
    );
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
  }, [silenceIntervals, duration, silencePaddingSec, activeSegments, pushUndoSnapshot, setStatusKey]);

  const handleRestoreDraft = useCallback(() => {
    if (!pendingDraft) return;
    pushUndoSnapshot(activeSegments);
    setActiveSegments(pendingDraft.activeSegments);
    const idx = Math.min(
      pendingDraft.selectedClipIndex ?? 0,
      pendingDraft.activeSegments.length - 1
    );
    setSelectedClipIndex(idx);
    setInPoint(pendingDraft.activeSegments[idx][0]);
    setOutPoint(pendingDraft.activeSegments[idx][1]);
    setCurrentTime(pendingDraft.activeSegments[idx][0]);
    setSilencePaddingSec(pendingDraft.silencePaddingSec);
    setPendingDraft(null);
    setStatusKey("status.draftRestored", { count: pendingDraft.activeSegments.length });
    setStatusTone("idle");
  }, [pendingDraft, activeSegments, pushUndoSnapshot, setStatusKey]);

  const handleMergeWithNext = useCallback(() => {
    if (
      selectedClipIndex === null ||
      selectedClipIndex < 0 ||
      selectedClipIndex >= activeSegments.length - 1
    ) {
      setStatusKey("status.cannotMergeNext");
      setStatusTone("idle");
      return;
    }
    const merged = mergeAdjacentSegments(activeSegments, selectedClipIndex);
    if (!merged) return;

    pushUndoSnapshot(activeSegments);
    setActiveSegments(merged);
    const [s, e] = merged[selectedClipIndex];
    setInPoint(s);
    setOutPoint(e);
    setStatusKey("status.mergedNextClip", {
      index: selectedClipIndex + 1,
      count: merged.length,
    });
    setStatusTone("idle");
  }, [activeSegments, selectedClipIndex, pushUndoSnapshot, setStatusKey]);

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

  const handleRestoreGap = useCallback(
    (start: number, end: number) => {
      if (end - start < 0.05) return;
      pushUndoSnapshot(activeSegments);
      const { segments: next, insertedIndex } = insertSegmentSorted(activeSegments, start, end);
      setActiveSegments(next);
      setSelectedClipIndex(insertedIndex);
      setInPoint(start);
      setOutPoint(end);
      setCurrentTime(start);
      setStatusKey("status.restoredGap", {
        start: start.toFixed(2),
        end: end.toFixed(2),
        count: next.length,
      });
      setStatusTone("idle");
    },
    [activeSegments, pushUndoSnapshot, setStatusKey]
  );

  const canResetClips = duration > 0 && !areSegmentListsEqual(activeSegments, [[0, duration]]);

  const invertedPreviewSegments = useMemo(
    () => (duration > 0 ? invertActiveSegments(activeSegments, duration, 0.15) : []),
    [activeSegments, duration]
  );
  const canInvertClips =
    duration > 0 && activeSegments.length > 0 && invertedPreviewSegments.length > 0;

  const handleInvertSegments = useCallback(() => {
    if (duration <= 0 || !canInvertClips) return;
    pushUndoSnapshot(activeSegments);
    setActiveSegments(invertedPreviewSegments);
    setSelectedClipIndex(0);
    setInPoint(invertedPreviewSegments[0][0]);
    setOutPoint(invertedPreviewSegments[0][1]);
    setCurrentTime(invertedPreviewSegments[0][0]);
    setStatusKey("status.invertedClips", { count: invertedPreviewSegments.length });
    setStatusTone("idle");
  }, [
    duration,
    canInvertClips,
    activeSegments,
    invertedPreviewSegments,
    pushUndoSnapshot,
    setStatusKey,
  ]);

  const handleResetToFullClip = useCallback(() => {
    if (duration <= 0 || !canResetClips) return;
    pushUndoSnapshot(activeSegments);
    const full: [number, number][] = [[0, duration]];
    setActiveSegments(full);
    setSelectedClipIndex(0);
    setInPoint(0);
    setOutPoint(duration);
    setCurrentTime(0);
    setStatusKey("status.resetToFullClip");
    setStatusTone("idle");
  }, [duration, canResetClips, activeSegments, pushUndoSnapshot, setStatusKey]);

  const isAudioOnly = inspectionData?.validation
    ? !inspectionData.validation.has_video && inspectionData.validation.has_audio
    : filePath
    ? isAudioOnlyFileName(filePath)
    : false;
  const effectiveExportFormat: ContainerFormat = isAudioOnly ? "auto" : containerFormat;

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
      effectiveExportFormat
    );

    try {
      if (isTauriRuntime()) {
        const res = await invokeTauri<CutResult>("lossless_cut_cmd", {
          sourcePath: filePath,
          start,
          end,
          outputPath: defaultOutput,
          cutMode,
          normalizeAudio,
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
      if (String(err).includes("EXPORT_CANCELLED")) {
        setStatusKey("status.exportCancelled");
        setStatusTone("idle");
        pushToast({ variant: "info", title: t("toast.exportCancelled") });
      } else {
        setStatusKey("status.exportFailed");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: t("status.exportFailed"),
          description: String(err),
        });
      }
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
    effectiveExportFormat,
    normalizeAudio,
    pushToast,
    setStatusKey,
    t,
  ]);

  const handleCancelExport = useCallback(async () => {
    if (isTauriRuntime()) {
      await invokeTauri("cancel_export_cmd").catch(() => {});
    }
  }, []);

  const handleBatchQueueAddFiles = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        const picked = await invokeTauri<string[]>("select_video_files_cmd");
        if (picked && picked.length > 0) {
          handleEnqueueBatchFiles(picked);
        }
      } catch (e) {
        logUiEvent("ERROR", "ui", `Select files error: ${String(e)}`);
      }
    } else {
      browserBatchInputRef.current?.click();
    }
  }, [handleEnqueueBatchFiles, logUiEvent]);

  const handleStartBatchQueue = useCallback(
    async ({ useAutoThreshold, exportNle }: { useAutoThreshold: boolean; exportNle: boolean }) => {
      if (batchQueueFiles.length === 0) return;
      if (!isTauriRuntime()) {
        setStatusKey("status.tauriRequiredBatch");
        setStatusTone("idle");
        pushToast({
          variant: "info",
          title: t("status.tauriRequiredBatch"),
        });
        return;
      }

      setIsBatchQueueRunning(true);
      setBatchLiveItems({});
      setBatchQueueResult(null);
      setExportProgress({ kind: "queue", completed: 0, total: batchQueueFiles.length });
      setStatusKey("status.batchExporting", {
        count: batchQueueFiles.length,
        mode: { key: cutModeLabelKey(cutMode) },
      });
      setStatusTone("busy");

      try {
        const res = await invokeTauri<BatchQueueResult>("batch_queue_files_cmd", {
          filePaths: batchQueueFiles,
          outputDirOverride: customOutputDir,
          noiseDb: useAutoThreshold ? null : noiseDb,
          minSilenceDuration,
          paddingSec: silencePaddingSec,
          cutMode,
          containerFormat: containerFormat === "auto" ? null : containerFormat,
          exportNle,
          normalizeAudio,
        });
        setBatchQueueResult(res);
        setStatusKey(res.cancelled ? "status.exportCancelled" : "status.batchExported", {
          count: res.succeeded,
          ms: res.total_elapsed_ms.toFixed(0),
        });
        setStatusTone("idle");
        pushToast({
          variant: res.cancelled ? "info" : "success",
          title: res.cancelled
            ? t("toast.exportCancelled")
            : t("toast.exportedClipsCount", { count: res.succeeded }),
          description: t("batch.summary", {
            ok: res.succeeded,
            skipped: res.skipped,
            failed: res.failed,
          }),
          elapsedMs: res.total_elapsed_ms,
          filePath: res.output_dir,
        });
      } catch (err) {
        setStatusKey("status.batchExportFailed");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: t("status.batchExportFailed"),
          description: String(err),
        });
      } finally {
        setIsBatchQueueRunning(false);
        setExportProgress(null);
      }
    },
    [
      batchQueueFiles,
      customOutputDir,
      noiseDb,
      minSilenceDuration,
      silencePaddingSec,
      cutMode,
      containerFormat,
      normalizeAudio,
      pushToast,
      setStatusKey,
      t,
    ]
  );

  const handleBatchExport = useCallback(async () => {
    if (!filePath || activeSegments.length === 0) return;

    const modeKey = cutModeLabelKey(cutMode);
    setIsExporting(true);
    setExportProgress({ kind: "batch", completed: 0, total: activeSegments.length });
    setStatusKey("status.batchExporting", {
      count: activeSegments.length,
      mode: { key: modeKey },
    });
    setStatusTone("busy");

    try {
      if (isTauriRuntime()) {
        const res = await invokeTauri<BatchExportResult>("batch_export_segments_cmd", {
          sourcePath: filePath,
          segments: activeSegments,
          outputDirOverride: customOutputDir,
          cutMode,
          containerFormat: effectiveExportFormat === "auto" ? null : effectiveExportFormat,
          normalizeAudio,
        });

        deleteClipDraft(filePath);
        setPendingDraft(null);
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
      if (String(err).includes("EXPORT_CANCELLED")) {
        setStatusKey("status.exportCancelled");
        setStatusTone("idle");
        pushToast({ variant: "info", title: t("toast.exportCancelled") });
      } else {
        setStatusKey("status.batchExportFailed");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: t("status.batchExportFailed"),
          description: String(err),
        });
      }
    } finally {
      setIsExporting(false);
      setExportProgress(null);
    }
  }, [
    filePath,
    activeSegments,
    customOutputDir,
    cutMode,
    effectiveExportFormat,
    normalizeAudio,
    pushToast,
    setStatusKey,
    t,
  ]);

  const handleSeamlessMerge = useCallback(async () => {
    if (!filePath || activeSegments.length === 0) return;

    const modeKey = cutModeLabelKey(cutMode);
    setIsExporting(true);
    setExportProgress({ kind: "merge", completed: 0, total: activeSegments.length });
    setStatusKey("status.mergingClips", {
      count: activeSegments.length,
      mode: { key: modeKey },
    });
    setStatusTone("busy");

    const outputPathOverride = buildExportFilePath(
      filePath,
      customOutputDir,
      "_seamless_clean",
      effectiveExportFormat
    );

    try {
      if (isTauriRuntime()) {
        const res = await invokeTauri<SeamlessMergeResult>("export_seamless_merge_cmd", {
          sourcePath: filePath,
          segments: activeSegments,
          outputPathOverride,
          cutMode,
          normalizeAudio,
        });

        deleteClipDraft(filePath);
        setPendingDraft(null);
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
      if (String(err).includes("EXPORT_CANCELLED")) {
        setStatusKey("status.exportCancelled");
        setStatusTone("idle");
        pushToast({ variant: "info", title: t("toast.exportCancelled") });
      } else {
        setStatusKey("status.mergeExportFailed");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: t("status.mergeExportFailed"),
          description: String(err),
        });
      }
    } finally {
      setIsExporting(false);
      setExportProgress(null);
    }
  }, [
    filePath,
    activeSegments,
    customOutputDir,
    cutMode,
    effectiveExportFormat,
    normalizeAudio,
    pushToast,
    setStatusKey,
    t,
  ]);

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
        const res = await invokeTauri<NleExportResult>("export_nle_timeline_cmd", {
          sourcePath: filePath,
          segments: segmentsToExport,
          totalDuration: duration,
          outputDirOverride: customOutputDir,
          fps: inspectionData?.validation?.fps ?? null,
          width: inspectionData?.validation?.width ?? null,
          height: inspectionData?.validation?.height ?? null,
          hasVideo: !isAudioOnly,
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

  const applyImportedSegments = useCallback(
    (segments: [number, number][]) => {
      if (segments.length === 0) {
        pushToast({
          variant: "warning",
          title: t("toast.csvImportFailed"),
        });
        return;
      }
      pushUndoSnapshot(activeSegments);
      setActiveSegments(segments);
      setSelectedClipIndex(0);
      setInPoint(segments[0][0]);
      setOutPoint(segments[0][1]);
      setStatusKey("status.csvImported", { count: segments.length });
      setStatusTone("idle");
      pushToast({
        variant: "success",
        title: t("toast.csvImported", { count: segments.length }),
      });
    },
    [activeSegments, pushUndoSnapshot, pushToast, setStatusKey, t]
  );

  const handleCopyChapters = useCallback(async () => {
    const segmentsToUse: [number, number][] =
      activeSegments.length > 0
        ? activeSegments
        : duration > 0
        ? [[inPoint ?? 0, outPoint ?? duration]]
        : [];
    const text = formatYouTubeChapters(segmentsToUse);
    if (!text) return;

    const ok = await copyTextToClipboard(text);
    if (ok) {
      setStatusKey("status.chaptersCopied", { count: segmentsToUse.length });
      setStatusTone("idle");
      pushToast({
        variant: "success",
        title: t("toast.chaptersCopied", { count: segmentsToUse.length }),
      });
    }
  }, [activeSegments, duration, inPoint, outPoint, pushToast, setStatusKey, t]);

  const handleExportSegmentsCsv = useCallback(async () => {
    if (!filePath) return;
    const segmentsToExport: [number, number][] =
      activeSegments.length > 0
        ? activeSegments
        : duration > 0
        ? [[inPoint ?? 0, outPoint ?? duration]]
        : [];
    if (segmentsToExport.length === 0) return;

    try {
      if (isTauriRuntime()) {
        const csvPath = await invokeTauri<string>("export_segments_csv_cmd", {
          sourcePath: filePath,
          segments: segmentsToExport,
          outputDirOverride: customOutputDir,
        });
        setStatusKey("status.csvExported");
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.csvExported"),
          filePath: csvPath,
        });
      } else {
        const csvText = formatSegmentsCsv(segmentsToExport);
        const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const baseName = filePath.split(/[/\\]/).pop()?.replace(/\.[^.]+$/, "") || "segments";
        const a = document.createElement("a");
        a.href = url;
        a.download = `${baseName}_segments.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        setStatusKey("status.csvExported");
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: t("toast.csvExported"),
        });
      }
    } catch (err) {
      pushToast({
        variant: "error",
        title: t("status.nleExportFailed"),
        description: String(err),
      });
    }
  }, [
    filePath,
    activeSegments,
    duration,
    inPoint,
    outPoint,
    customOutputDir,
    pushToast,
    setStatusKey,
    t,
  ]);

  const handleImportSegmentsCsv = useCallback(async () => {
    if (!filePath) return;
    if (isTauriRuntime()) {
      try {
        const imported = await invokeTauri<[number, number][] | null>("import_segments_csv_cmd", {
          maxDuration: duration,
        });
        if (imported) {
          applyImportedSegments(imported);
        }
      } catch (err) {
        pushToast({
          variant: "error",
          title: t("toast.csvImportFailed"),
          description: String(err),
        });
      }
    } else {
      browserCsvInputRef.current?.click();
    }
  }, [filePath, duration, applyImportedSegments, pushToast, t]);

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
        const res = await invokeTauri<SnapshotResult>("export_frame_snapshot_cmd", {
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

  const handleExportAudioOnly = useCallback(
    async (format: string = "m4a") => {
      if (!filePath) return;
      setIsExporting(true);
      setStatusKey("status.extractingAudio", { fmt: format });
      setStatusTone("busy");

      const exportMergedActive = activeSegments.length > 1;
      const rangeSuffix =
        inPoint !== null && outPoint !== null
          ? `_${inPoint.toFixed(1)}s_${outPoint.toFixed(1)}s`
          : "";
      const outputPathOverride = customOutputDir
        ? buildExportFilePath(
            filePath,
            customOutputDir,
            exportMergedActive ? "_clean_audio" : `${rangeSuffix}_audio`,
            "auto",
            format
          )
        : null;

      try {
        if (isTauriRuntime()) {
          const res = await invokeTauri<AudioExportResult>("export_audio_only_cmd", {
            sourcePath: filePath,
            start: exportMergedActive ? null : inPoint,
            end: exportMergedActive ? null : outPoint,
            segments: exportMergedActive ? activeSegments : null,
            outputPathOverride,
            trackIndex: selectedTrackIndex,
            formatOverride: format,
            normalizeAudio,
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
        if (String(err).includes("EXPORT_CANCELLED")) {
          setStatusKey("status.exportCancelled");
          setStatusTone("idle");
          pushToast({ variant: "info", title: t("toast.exportCancelled") });
        } else {
          setStatusKey("status.audioFailed");
          setStatusTone("error");
          pushToast({
            variant: "error",
            title: t("status.audioFailed"),
            description: String(err),
          });
        }
      } finally {
        setIsExporting(false);
      }
    },
    [
      filePath,
      activeSegments,
      inPoint,
      outPoint,
      selectedTrackIndex,
      customOutputDir,
      normalizeAudio,
      pushToast,
      setStatusKey,
      t,
    ]
  );

  const handleMarkIn = useCallback(() => {
    if (duration <= 0) return;
    let nextIn = Math.max(0, Math.min(currentTime, duration));
    const curOut = outPoint ?? duration;
    let nextOut = nextIn >= curOut - 0.05 ? Math.min(duration, nextIn + 5.0) : curOut;

    if (selectedClipIndex !== null && selectedClipIndex >= 0 && selectedClipIndex < activeSegments.length) {
      [nextIn, nextOut] = clampSegmentBounds(
        activeSegments,
        selectedClipIndex,
        nextIn,
        nextOut,
        duration
      );
    }

    pushUndoSnapshot(activeSegments);
    setInPoint(nextIn);
    setOutPoint(nextOut);
    if (selectedClipIndex !== null) {
      setActiveSegments((prev) => {
        if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
        if (nextOut <= nextIn + 0.05) return prev;
        const next = [...prev];
        next[selectedClipIndex] = [nextIn, nextOut];
        return next;
      });
    }
  }, [duration, currentTime, outPoint, activeSegments, selectedClipIndex, pushUndoSnapshot]);

  const handleMarkOut = useCallback(() => {
    if (duration <= 0) return;
    let nextOut = Math.max(0, Math.min(currentTime, duration));
    const curIn = inPoint ?? 0;
    let nextIn = nextOut <= curIn + 0.05 ? Math.max(0, nextOut - 5.0) : curIn;

    if (selectedClipIndex !== null && selectedClipIndex >= 0 && selectedClipIndex < activeSegments.length) {
      [nextIn, nextOut] = clampSegmentBounds(
        activeSegments,
        selectedClipIndex,
        nextIn,
        nextOut,
        duration
      );
    }

    pushUndoSnapshot(activeSegments);
    setInPoint(nextIn);
    setOutPoint(nextOut);
    if (selectedClipIndex !== null) {
      setActiveSegments((prev) => {
        if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
        if (nextOut <= nextIn + 0.05) return prev;
        const next = [...prev];
        next[selectedClipIndex] = [nextIn, nextOut];
        return next;
      });
    }
  }, [duration, currentTime, inPoint, activeSegments, selectedClipIndex, pushUndoSnapshot]);

  const handleSelectAdjacentSegment = useCallback(
    (direction: -1 | 1) => {
      if (activeSegments.length === 0) return;
      let nextIdx: number;
      if (
        selectedClipIndex !== null &&
        selectedClipIndex >= 0 &&
        selectedClipIndex < activeSegments.length
      ) {
        nextIdx =
          (selectedClipIndex + direction + activeSegments.length) %
          activeSegments.length;
      } else if (direction > 0) {
        const found = activeSegments.findIndex(([s]) => s > currentTime + 0.05);
        nextIdx = found !== -1 ? found : 0;
      } else {
        let found = -1;
        for (let i = activeSegments.length - 1; i >= 0; i--) {
          if (activeSegments[i][0] < currentTime - 0.05) {
            found = i;
            break;
          }
        }
        nextIdx = found !== -1 ? found : activeSegments.length - 1;
      }
      const [start, end] = activeSegments[nextIdx];
      handleSelectSegment(nextIdx, start, end);
    },
    [activeSegments, selectedClipIndex, currentTime, handleSelectSegment]
  );

  const validationFps = inspectionData?.validation?.fps;
  const frameStepSec =
    typeof validationFps === "number" && Number.isFinite(validationFps) && validationFps > 0
      ? 1 / validationFps
      : 1 / 30;

  useShortcuts({
    enabled:
      !isInspectorOpen &&
      !isShortcutsOpen &&
      !isExportMenuOpen &&
      !isLanguageMenuOpen &&
      !isLogsOpen &&
      !isBatchQueueOpen,
    togglePlay: () => setIsPlaying((prev) => !prev),
    markIn: handleMarkIn,
    markOut: handleMarkOut,
    triggerExport: handleExport,
    onNextHighlight: handleNextHighlight,
    stepFrameForward: () => setCurrentTime((t) => Math.min(duration, t + frameStepSec)),
    stepFrameBackward: () => setCurrentTime((t) => Math.max(0, t - frameStepSec)),
    seekPrevKeyframe: handleSeekPrevKeyframe,
    seekNextKeyframe: handleSeekNextKeyframe,
    sliceAtPlayhead: handleSliceAtPlayhead,
    mergeWithNext: handleMergeWithNext,
    toggleSkipSilencePreview: handleToggleSkipSilencePreview,
    toggleLoopSelection: handleToggleLoopSelection,
    toggleMute: handleToggleMute,
    cyclePlaybackSpeed: handleCyclePlaybackRate,
    rewindShuttle: () => setCurrentTime((t) => Math.max(0, t - 2.0)),
    zoomIn: () => setZoomLevel((z) => Math.min(32, z * 2)),
    zoomOut: () => setZoomLevel((z) => Math.max(1, z / 2)),
    resetZoom: () => setZoomLevel(1),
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
    selectPrevClip: () => handleSelectAdjacentSegment(-1),
    selectNextClip: () => handleSelectAdjacentSegment(1),
    invertSegments: handleInvertSegments,
  });

  const fileNameOnly = filePath ? filePath.split(/[/\\]/).pop() : null;
  const mediaBadge = formatMediaBadge(inspectionData);
  const totalKeptSec = activeSegments.reduce(
    (acc, [s, e]) => acc + Math.max(0, e - s),
    0
  );
  const savedSec = Math.max(0, duration - totalKeptSec);
  const selectionDurationSec =
    inPoint !== null && outPoint !== null ? Math.max(0, outPoint - inPoint) : null;
  const isMultiClip = activeSegments.length > 1;
  const canMergeNext =
    selectedClipIndex !== null &&
    selectedClipIndex >= 0 &&
    selectedClipIndex < activeSegments.length - 1;
  const minTrimBound =
    selectedClipIndex !== null && selectedClipIndex > 0
      ? activeSegments[selectedClipIndex - 1]?.[1] ?? 0
      : 0;
  const maxTrimBound =
    selectedClipIndex !== null && selectedClipIndex < activeSegments.length - 1
      ? activeSegments[selectedClipIndex + 1]?.[0] ?? duration
      : duration;
  const activeTrackInfo = audioTracks[selectedTrackIndex] ?? audioTracks[0] ?? null;
  const audioPlayerSummary = activeTrackInfo
    ? `${activeTrackInfo.codec.toUpperCase()} · ${activeTrackInfo.channels}ch`
    : inspectionData?.validation?.audio_codec?.toUpperCase();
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
      {!isTauri && (
        <>
          <input
            id="app-video-input"
            name="videoFile"
            ref={browserFileInputRef}
            type="file"
            accept="video/mp4,video/x-matroska,video/quicktime,video/webm,audio/*,.mp3,.wav,.m4a,.flac,.ogg,.aac"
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
          <input
            id="app-batch-input"
            name="batchVideoFiles"
            ref={browserBatchInputRef}
            type="file"
            multiple
            accept="video/mp4,video/x-matroska,video/quicktime,video/webm,audio/*,.mp3,.wav,.m4a,.flac,.ogg,.aac"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                const paths = Array.from(e.target.files).map(
                  (f) => (f as unknown as { path?: string }).path || f.name
                );
                handleEnqueueBatchFiles(paths);
                e.target.value = "";
              }
            }}
          />
          <input
            id="app-csv-input"
            name="segmentsCsv"
            ref={browserCsvInputRef}
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) {
                const text = await file.text();
                applyImportedSegments(parseSegmentsCsv(text, duration));
                e.target.value = "";
              }
            }}
          />
        </>
      )}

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
                      void copyTextToClipboard(envStatus.install_hint!).then((ok) => {
                        if (ok) {
                          pushToast({
                            variant: "info",
                            title: t("toast.installCmdCopied"),
                            description: envStatus.install_hint!,
                          });
                        }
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

      <header className="h-11 px-3.5 bg-[#16171b] border-b border-white/[0.07] flex items-center justify-between gap-3 shrink-0">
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
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              void handleOpenMediaDialog();
            }}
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
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                setIsInspectorOpen(true);
              }}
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
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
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
                  <span>
                    {exportProgress && exportProgress.total > 0
                      ? `${t("app.exporting")} ${t("app.exportingProgress", {
                          done: exportProgress.completed,
                          total: exportProgress.total,
                        })}`
                      : t("app.exporting")}
                  </span>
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

            {isExporting && isTauri && (
              <button
                type="button"
                onClick={handleCancelExport}
                title={t("app.cancelExportTitle")}
                aria-label={t("app.cancelExportTitle")}
                className="inline-flex items-center justify-center h-7 w-7 rounded-md bg-red-500/20 hover:bg-red-500/35 border border-red-500/40 text-red-200 active:scale-[0.96] transition-[transform,background-color] duration-150 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}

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
              normalizeAudio={normalizeAudio}
              customOutputDir={customOutputDir}
              onExportCut={handleExport}
              onSeamlessMerge={handleSeamlessMerge}
              onBatchExport={handleBatchExport}
              onExportNleTimeline={handleExportNleTimeline}
              onCopyChapters={handleCopyChapters}
              onExportSegmentsCsv={handleExportSegmentsCsv}
              onImportSegmentsCsv={handleImportSegmentsCsv}
              onExportAudioOnly={handleExportAudioOnly}
              onOpenBatchQueue={() => setIsBatchQueueOpen(true)}
              onChangeContainerFormat={(fmt) => {
                setContainerFormat(fmt);
                setStatusKey("status.containerUpdated", {
                  fmt: fmt === "auto" ? { key: "export.original" } : `.${fmt.toUpperCase()}`,
                });
                setStatusTone("idle");
              }}
              onToggleNormalizeAudio={() => setNormalizeAudio((prev) => !prev)}
              onSelectOutputDir={handleSelectOutputDir}
              onClearOutputDir={handleClearOutputDir}
            />
          </div>
        </div>
      </header>

      <main
        onDragOver={(e) => {
          if (!filePath || isTauri || isExportingRef.current) return;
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
            if (isExportingRef.current) {
              setStatusKey("status.exportBusySwitchBlocked");
              setStatusTone("idle");
              pushToast({ variant: "info", title: t("status.exportBusySwitchBlocked") });
              return;
            }
            if (e.dataTransfer.files.length > 1) {
              const paths = Array.from(e.dataTransfer.files).map(
                (f) => (f as unknown as { path?: string }).path || f.name
              );
              handleEnqueueBatchFiles(paths);
              return;
            }
            const file = e.dataTransfer.files[0];
            const blobUrl = URL.createObjectURL(file);
            const path = (file as unknown as { path?: string }).path || file.name;
            handleFileSelected(path, blobUrl);
          }
        }}
        className="relative flex-1 flex flex-col overflow-hidden min-h-0"
      >
        {filePath && pendingDraft && !isLoading && (
          <div className="shrink-0 px-3.5 py-1.5 bg-amber-500/10 border-b border-amber-500/25 flex items-center justify-between gap-3 text-xs">
            <span className="text-amber-200 truncate">
              {t("app.draftFound", { count: pendingDraft.activeSegments.length })}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleRestoreDraft}
                className="px-2 py-0.5 rounded bg-amber-500 hover:bg-amber-400 text-[#0f1012] font-semibold text-[11px] cursor-pointer"
              >
                {t("app.draftRestore")}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (filePath) deleteClipDraft(filePath);
                  setPendingDraft(null);
                }}
                className="px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.14] text-[#eceef2] text-[11px] cursor-pointer"
              >
                {t("app.draftDismiss")}
              </button>
            </div>
          </div>
        )}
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
            onMultiFilesDropped={handleEnqueueBatchFiles}
            onOpenBatchQueue={() => setIsBatchQueueOpen(true)}
            recentFiles={recentFiles}
            onRemoveRecentFile={(path) => setRecentFiles(removeRecentFile(path))}
            isLoading={isLoading}
            onDialogError={(msg) => logUiEvent("ERROR", "ui", msg)}
          />
        ) : (
          <>
            <div className="flex-1 min-h-0 w-full flex items-center justify-center bg-black">
              {videoUrl ? (
                <VideoPlayer
                  src={videoUrl}
                  isAudioOnly={isAudioOnly}
                  fileName={fileNameOnly ?? undefined}
                  audioSummary={audioPlayerSummary ?? undefined}
                  isPlaying={isPlaying}
                  currentTime={currentTime}
                  duration={duration}
                  playbackRate={playbackRate}
                  frameStepSec={frameStepSec}
                  skipSilencePreview={skipSilencePreview}
                  loopSelection={loopSelection}
                  isMuted={isMuted}
                  volume={volume}
                  inPoint={inPoint}
                  outPoint={outPoint}
                  silenceIntervals={silenceIntervals}
                  activeSegments={activeSegments}
                  onTimeUpdate={setCurrentTime}
                  onDurationDetected={(detected) => {
                    if (duration <= 0 && detected > 0) {
                      setDuration(detected);
                      setInPoint(0);
                      setOutPoint(detected);
                      const fallbackSegs: [number, number][] = [[0, detected]];
                      if (activeSegments.length === 0) {
                        setActiveSegments(fallbackSegs);
                        setSelectedClipIndex(0);
                      }
                      if (filePath) {
                        const saved = loadClipDraft(filePath, detected);
                        if (saved && !areSegmentListsEqual(saved.activeSegments, fallbackSegs)) {
                          setPendingDraft(saved);
                        }
                      }
                    }
                  }}
                  onTogglePlay={() => setIsPlaying((prev) => !prev)}
                  onEnded={() => setIsPlaying(false)}
                  onCyclePlaybackRate={handleCyclePlaybackRate}
                  onToggleSkipSilencePreview={handleToggleSkipSilencePreview}
                  onToggleLoopSelection={handleToggleLoopSelection}
                  onToggleMute={handleToggleMute}
                  onVolumeChange={setVolume}
                  onPlayFailed={() => setIsPlaying(false)}
                  onSnapshot={handleExportFrameSnapshot}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-black text-xs text-[#6e7485]">
                  {t("app.noPreviewAvailable")}
                </div>
              )}
            </div>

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
                silencePaddingSec={silencePaddingSec}
                zoomLevel={zoomLevel}
                isCalibrating={isCalibrating}
                canMergeNext={canMergeNext}
                silenceCount={silenceIntervals.length}
                audioTracks={audioTracks}
                selectedTrackIndex={selectedTrackIndex}
                highlightCount={peakHighlights.length}
                totalKeptSec={totalKeptSec}
                savedSec={savedSec}
                undoCount={undoStack.length}
                redoCount={redoStack.length}
                canResetClips={canResetClips}
                canInvertClips={canInvertClips}
                onUndo={handleUndo}
                onRedo={handleRedo}
                onResetToFullClip={handleResetToFullClip}
                onInvertSegments={handleInvertSegments}
                onAutoCalibrateNoiseFloor={handleAutoCalibrateNoiseFloor}
                onSelectTrack={handleSelectTrack}
                onToggleMagneticSnap={() => setIsMagneticSnapEnabled((prev) => !prev)}
                onNoiseDbChange={handleNoiseDbChange}
                onMinSilenceDurationChange={handleMinSilenceDurationChange}
                onSilencePaddingChange={handleSilencePaddingChange}
                onZoomIn={() => setZoomLevel((z) => Math.min(32, z * 2))}
                onZoomOut={() => setZoomLevel((z) => Math.max(1, z / 2))}
                onResetZoom={() => setZoomLevel(1)}
                onMarkIn={handleMarkIn}
                onMarkOut={handleMarkOut}
                onSliceAtPlayhead={handleSliceAtPlayhead}
                onMergeWithNext={handleMergeWithNext}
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
                minTrimBound={minTrimBound}
                maxTrimBound={maxTrimBound}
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
                onRestoreGap={handleRestoreGap}
                onTrimDragStart={() => pushUndoSnapshot(activeSegments)}
                onWheelZoom={(dir) =>
                  setZoomLevel((z) => (dir === "in" ? Math.min(32, z * 2) : Math.max(1, z / 2)))
                }
                onDoubleClickTime={handleDoubleClickTimeline}
                onDragStart={() => setIsPlaying(false)}
              />
            </section>
          </>
        )}
      </main>

      <footer className="relative h-[26px] px-3.5 bg-[#131418] border-t border-white/[0.07] flex items-center justify-between gap-3 text-[11px] text-[#6e7485] shrink-0">
        {isExporting && exportProgress && exportProgress.total > 0 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 h-[2px] bg-amber-500 transition-[width] duration-200"
            style={{
              width: `${Math.min(
                100,
                Math.round((exportProgress.completed / exportProgress.total) * 100)
              )}%`,
            }}
          />
        )}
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

      <BatchQueueModal
        isOpen={isBatchQueueOpen}
        onClose={() => setIsBatchQueueOpen(false)}
        files={batchQueueFiles}
        isRunning={isBatchQueueRunning}
        progress={exportProgress}
        liveItems={batchLiveItems}
        result={batchQueueResult}
        cutMode={cutMode}
        containerFormat={containerFormat}
        customOutputDir={customOutputDir}
        noiseDb={noiseDb}
        isTauri={isTauri}
        onAddFiles={handleBatchQueueAddFiles}
        onRemoveFile={(idx) =>
          setBatchQueueFiles((prev) => prev.filter((_, i) => i !== idx))
        }
        onClearFiles={() => {
          setBatchQueueFiles([]);
          setBatchLiveItems({});
          setBatchQueueResult(null);
        }}
        onSelectOutputDir={handleSelectOutputDir}
        onClearOutputDir={handleClearOutputDir}
        onStart={handleStartBatchQueue}
        onRetryFailed={() => {
          if (!batchQueueResult) return;
          const failedPaths = batchQueueResult.items
            .filter((item) => item.status === "failed")
            .map((item) => item.input_path);
          if (failedPaths.length > 0) {
            setBatchQueueFiles(failedPaths);
            setBatchLiveItems({});
            setBatchQueueResult(null);
          }
        }}
        onCancel={handleCancelExport}
        onOpenPath={isTauri ? handleRevealPath : undefined}
      />
    </div>
  );
};
