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
import { BatchQueueModal } from "./components/BatchQueueModal";
import { TranscriptModal } from "./components/TranscriptModal";
import { ToastContainer } from "./components/ToastContainer";
import { useShortcuts } from "./hooks/useShortcuts";
import { useToastsAndLogs } from "./hooks/useToastsAndLogs";
import { useClipEditor, type StatusParamValue } from "./hooks/useClipEditor";
import { useMediaSession } from "./hooks/useMediaSession";
import { useExportActions } from "./hooks/useExportActions";
import { type TranslationKey, useI18n } from "./i18n";
import { invokeTauri, isTauriRuntime } from "./utils/tauri";
import { copyTextToClipboard } from "./utils/clipboard";
import { createPlayheadStore, type PlayheadStore } from "./utils/playheadStore";
import { areSegmentListsEqual, loadClipDraft } from "./utils/drafts";
import {
  type SavedPrefs,
  isAudioOnlyFileName,
  loadSavedPrefs,
  parseSegmentsCsv,
  savePrefs,
} from "./utils/timeline";
import type { ContainerFormat, CutMode, TranscriptDocument } from "./types";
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

type StatusState =
  | { key: TranslationKey; params?: Record<string, StatusParamValue> }
  | { raw: string };

export const App: React.FC = () => {
  const { t, currentLocaleOption } = useI18n();
  const isTauri = isTauriRuntime();

  const browserFileInputRef = useRef<HTMLInputElement | null>(null);
  const browserBatchInputRef = useRef<HTMLInputElement | null>(null);
  const browserCsvInputRef = useRef<HTMLInputElement | null>(null);
  const exportMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const languageMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  const playheadRef = useRef<PlayheadStore | null>(null);
  if (!playheadRef.current) {
    playheadRef.current = createPlayheadStore(0);
  }
  const playhead = playheadRef.current;

  const initialPrefsRef = useRef<SavedPrefs | null>(null);
  if (!initialPrefsRef.current) {
    initialPrefsRef.current = loadSavedPrefs();
  }

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1.0);
  const [skipSilencePreview, setSkipSilencePreview] = useState<boolean>(false);
  const [loopSelection, setLoopSelection] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [volume, setVolume] = useState<number>(initialPrefsRef.current.volume);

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

  const [isInspectorOpen, setIsInspectorOpen] = useState<boolean>(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState<boolean>(false);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [isLanguageMenuOpen, setIsLanguageMenuOpen] = useState<boolean>(false);
  const [isTranscriptOpen, setIsTranscriptOpen] = useState<boolean>(false);
  const [transcriptDoc, setTranscriptDoc] = useState<TranscriptDocument | null>(null);
  const [status, setStatus] = useState<StatusState>({ key: "status.ready" });
  const [statusTone, setStatusTone] = useState<"idle" | "busy" | "error">("idle");

  const setStatusKey = useCallback(
    (key: TranslationKey, params?: Record<string, StatusParamValue>) => {
      setStatus({ key, params });
    },
    []
  );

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

  const closePopovers = useCallback(() => {
    setIsExportMenuOpen(false);
    setIsLanguageMenuOpen(false);
  }, []);

  const logs = useToastsAndLogs({ t, onBeforeOpenLogs: closePopovers });

  // Refs bridging sibling hooks cleanly without circular initialization
  const isExportingBridgeRef = useRef<boolean>(false);
  const resetMediaClipsBridgeRef = useRef<
    (
      nextPath: string | null,
      nextDuration: number,
      nextSegments: [number, number][],
      checkDraft: boolean
    ) => void
  >(() => {});
  const applyRescannedBridgeRef = useRef<
    (nextSegments: [number, number][], pushUndo?: boolean) => void
  >(() => {});
  const enqueueBatchBridgeRef = useRef<(paths: string[]) => void>(() => {});

  const onResetMediaClipsProxy = useCallback(
    (
      nextPath: string | null,
      nextDuration: number,
      nextSegments: [number, number][],
      checkDraft: boolean
    ) => {
      resetMediaClipsBridgeRef.current(nextPath, nextDuration, nextSegments, checkDraft);
    },
    []
  );

  const onApplyRescannedProxy = useCallback(
    (nextSegments: [number, number][], pushUndo?: boolean) => {
      applyRescannedBridgeRef.current(nextSegments, pushUndo);
    },
    []
  );

  const onEnqueueBatchProxy = useCallback((paths: string[]) => {
    enqueueBatchBridgeRef.current(paths);
  }, []);

  const media = useMediaSession({
    t,
    playhead,
    noiseDb,
    minSilenceDuration,
    silencePaddingSec,
    setNoiseDb,
    setMinSilenceDuration,
    setZoomLevel,
    setIsPlaying,
    isExportingRef: isExportingBridgeRef,
    browserFileInputRef,
    onResetMediaClips: onResetMediaClipsProxy,
    onApplyRescannedSegments: onApplyRescannedProxy,
    onEnqueueBatchFiles: onEnqueueBatchProxy,
    setStatusKey,
    setStatusTone,
    pushToast: logs.pushToast,
    logUiEvent: logs.logUiEvent,
  });

  const clip = useClipEditor({
    playhead,
    filePath: media.filePath,
    duration: media.duration,
    isLoading: media.isLoading,
    keyframes: media.keyframes,
    silenceIntervals: media.silenceIntervals,
    peakHighlights: media.peakHighlights,
    noiseDb,
    minSilenceDuration,
    silencePaddingSec,
    setSilencePaddingSec,
    setStatusKey,
    setStatusTone,
  });

  resetMediaClipsBridgeRef.current = clip.resetForNewMedia;
  applyRescannedBridgeRef.current = clip.applyRescannedSegments;

  const isAudioOnly = media.inspectionData?.validation
    ? !media.inspectionData.validation.has_video && media.inspectionData.validation.has_audio
    : media.filePath
    ? isAudioOnlyFileName(media.filePath)
    : false;
  const effectiveExportFormat: ContainerFormat = isAudioOnly ? "auto" : containerFormat;

  const applyImportedSegments = useCallback(
    (segments: [number, number][]) => {
      if (segments.length === 0) {
        logs.pushToast({
          variant: "warning",
          title: t("toast.csvImportFailed"),
        });
        return;
      }
      clip.pushUndoSnapshot(clip.activeSegments);
      clip.setActiveSegments(segments);
      clip.setSelectedClipIndex(0);
      clip.setInPoint(segments[0][0]);
      clip.setOutPoint(segments[0][1]);
      setStatusKey("status.csvImported", { count: segments.length });
      setStatusTone("idle");
      logs.pushToast({
        variant: "success",
        title: t("toast.csvImported", { count: segments.length }),
      });
    },
    [clip, logs, setStatusKey, t]
  );

  const clearPendingDraft = useCallback(() => {
    clip.setPendingDraft(null);
  }, [clip.setPendingDraft]);

  const exporter = useExportActions({
    t,
    playhead,
    filePath: media.filePath,
    duration: media.duration,
    inspectionData: media.inspectionData,
    isAudioOnly,
    activeSegments: clip.activeSegments,
    inPoint: clip.inPoint,
    outPoint: clip.outPoint,
    selectedTrackIndex: media.selectedTrackIndex,
    cutMode,
    containerFormat,
    effectiveExportFormat,
    normalizeAudio,
    customOutputDir,
    noiseDb,
    minSilenceDuration,
    silencePaddingSec,
    transcriptCues: transcriptDoc?.cues,
    browserCsvInputRef,
    browserBatchInputRef,
    setStatusKey,
    setStatusTone,
    pushToast: logs.pushToast,
    logUiEvent: logs.logUiEvent,
    onApplyImportedSegments: applyImportedSegments,
    onClearPendingDraft: clearPendingDraft,
  });

  isExportingBridgeRef.current = exporter.isExporting || exporter.isBatchQueueRunning;
  enqueueBatchBridgeRef.current = exporter.handleEnqueueBatchFiles;

  const handleRevealPath = useCallback(
    async (targetPath: string) => {
      if (!isTauriRuntime()) return;
      try {
        await invokeTauri("reveal_in_folder_cmd", { targetPath });
      } catch (err) {
        logs.pushToast({
          variant: "error",
          title: t("toast.revealFailed"),
          description: String(err),
        });
      }
    },
    [logs.pushToast, t]
  );

  const handleSelectOutputDir = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        const dir = await invokeTauri<string | null>("select_output_directory_cmd");
        if (dir) {
          setCustomOutputDir(dir);
          setStatusKey("status.outputDirSet", { dir });
          setStatusTone("idle");
          logs.pushToast({
            variant: "info",
            title: t("toast.outputDirUpdated"),
            filePath: dir,
          });
        }
      } catch (e) {
        logs.logUiEvent("ERROR", "ui", `Directory dialog error: ${String(e)}`);
      }
    }
  }, [logs.pushToast, logs.logUiEvent, setStatusKey, t]);

  const handleClearOutputDir = useCallback(() => {
    setCustomOutputDir(null);
    setStatusKey("status.outputDirReset");
    setStatusTone("idle");
    logs.pushToast({
      variant: "info",
      title: t("toast.outputDirReset"),
      description: t("toast.outputDirResetDesc"),
    });
  }, [logs.pushToast, setStatusKey, t]);

  const handleNextHighlight = useCallback(() => {
    if (media.peakHighlights.length === 0) {
      setStatusKey("status.noHighlights");
      setStatusTone("idle");
      return;
    }
    const now = playhead.get();
    const nextPeak = media.peakHighlights.find((p) => p > now + 0.5);
    const target = nextPeak !== undefined ? nextPeak : media.peakHighlights[0];
    playhead.set(target, "seek");
    setStatusKey("status.jumpedHighlight", { time: target.toFixed(2) });
    setStatusTone("idle");
  }, [media.peakHighlights, playhead, setStatusKey]);

  const handleSeekPrevKeyframe = useCallback(() => {
    if (media.keyframes.length === 0) return;
    const now = playhead.get();
    const prev = [...media.keyframes].reverse().find((kf) => kf < now - 0.05);
    const target = prev !== undefined ? prev : media.keyframes[0];
    playhead.set(target, "seek");
    setStatusKey("status.prevKeyframe", { time: target.toFixed(3) });
    setStatusTone("idle");
  }, [media.keyframes, playhead, setStatusKey]);

  const handleSeekNextKeyframe = useCallback(() => {
    if (media.keyframes.length === 0) return;
    const now = playhead.get();
    const next = media.keyframes.find((kf) => kf > now + 0.05);
    const target = next !== undefined ? next : media.keyframes[media.keyframes.length - 1];
    playhead.set(target, "seek");
    setStatusKey("status.nextKeyframe", { time: target.toFixed(3) });
    setStatusTone("idle");
  }, [media.keyframes, playhead, setStatusKey]);

  const handleCyclePlaybackRate = useCallback(() => {
    setPlaybackRate((prev) => {
      const next = prev === 1.0 ? 1.5 : prev === 1.5 ? 2.0 : prev === 2.0 ? 4.0 : 1.0;
      setStatusKey("status.playbackSpeed", { rate: next.toFixed(1) });
      setStatusTone("idle");
      return next;
    });
  }, [setStatusKey]);

  const handleToggleSkipSilencePreview = useCallback(() => {
    setSkipSilencePreview((prev) => {
      const next = !prev;
      setStatusKey(next ? "status.skipSilenceEnabled" : "status.skipSilenceDisabled");
      setStatusTone("idle");
      return next;
    });
  }, [setStatusKey]);

  const handleToggleLoopSelection = useCallback(() => {
    setLoopSelection((prev) => {
      const next = !prev;
      setStatusKey(next ? "status.loopSelectionEnabled" : "status.loopSelectionDisabled");
      setStatusTone("idle");
      return next;
    });
  }, [setStatusKey]);

  const handleToggleMute = useCallback(() => setIsMuted((prev) => !prev), []);
  const handleTogglePlay = useCallback(() => setIsPlaying((prev) => !prev), []);
  const handleEnded = useCallback(() => setIsPlaying(false), []);
  const handlePlayFailed = useCallback(() => setIsPlaying(false), []);
  const handleZoomIn = useCallback(() => setZoomLevel((z) => Math.min(32, z * 2)), []);
  const handleZoomOut = useCallback(() => setZoomLevel((z) => Math.max(1, z / 2)), []);
  const handleResetZoom = useCallback(() => setZoomLevel(1), []);
  const handleToggleMagneticSnap = useCallback(() => setIsMagneticSnapEnabled((p) => !p), []);
  const handleTimelineSeek = useCallback((time: number) => playhead.set(time, "seek"), [playhead]);
  const handleWheelZoom = useCallback(
    (dir: "in" | "out") =>
      setZoomLevel((z) => (dir === "in" ? Math.min(32, z * 2) : Math.max(1, z / 2))),
    []
  );
  const handleDurationDetected = useCallback(
    (detected: number) => {
      if (media.duration <= 0 && detected > 0) {
        media.setDuration(detected);
        clip.setInPoint(0);
        clip.setOutPoint(detected);
        const fallbackSegs: [number, number][] = [[0, detected]];
        if (clip.activeSegments.length === 0) {
          clip.setActiveSegments(fallbackSegs);
          clip.setSelectedClipIndex(0);
        }
        if (media.filePath) {
          const saved = loadClipDraft(media.filePath, detected);
          if (saved && !areSegmentListsEqual(saved.activeSegments, fallbackSegs)) {
            clip.setPendingDraft(saved);
          }
        }
      }
    },
    [media.duration, media.setDuration, media.filePath, clip]
  );

  useEffect(() => {
    setTranscriptDoc(null);
  }, [media.filePath]);

  const validationFps = media.inspectionData?.validation?.fps;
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
      !isTranscriptOpen &&
      !logs.isLogsOpen &&
      !exporter.isBatchQueueOpen,
    togglePlay: handleTogglePlay,
    markIn: clip.handleMarkIn,
    markOut: clip.handleMarkOut,
    triggerExport: () => {
      if (!exporter.isExportingRef.current) void exporter.handleExport();
    },
    onNextHighlight: handleNextHighlight,
    stepFrameForward: () => playhead.set(Math.min(media.duration, playhead.get() + frameStepSec), "seek"),
    stepFrameBackward: () => playhead.set(Math.max(0, playhead.get() - frameStepSec), "seek"),
    seekPrevKeyframe: handleSeekPrevKeyframe,
    seekNextKeyframe: handleSeekNextKeyframe,
    sliceAtPlayhead: clip.handleSliceAtPlayhead,
    mergeWithNext: clip.handleMergeWithNext,
    toggleSkipSilencePreview: handleToggleSkipSilencePreview,
    toggleLoopSelection: handleToggleLoopSelection,
    toggleMute: handleToggleMute,
    cyclePlaybackSpeed: handleCyclePlaybackRate,
    rewindShuttle: () => playhead.set(Math.max(0, playhead.get() - 2.0), "seek"),
    zoomIn: handleZoomIn,
    zoomOut: handleZoomOut,
    resetZoom: handleResetZoom,
    undo: clip.handleUndo,
    redo: clip.handleRedo,
    openFile: media.handleOpenMediaDialog,
    exportSnapshot: () => {
      if (!exporter.isExportingRef.current) void exporter.handleExportFrameSnapshot();
    },
    toggleInspector: () => {
      if (media.filePath) setIsInspectorOpen((prev) => !prev);
    },
    toggleLogs: () => {
      if (logs.isLogsOpenRef.current) {
        logs.setIsLogsOpen(false);
      } else {
        logs.handleOpenLogs();
      }
    },
    deleteCurrentClip: () => {
      if (clip.selectedClipIndex !== null) {
        clip.handleRemoveSegment(clip.selectedClipIndex);
      }
    },
    selectPrevClip: () => clip.handleSelectAdjacentSegment(-1),
    selectNextClip: () => clip.handleSelectAdjacentSegment(1),
    invertSegments: clip.handleInvertSegments,
  });

  const fileNameOnly = media.filePath ? media.filePath.split(/[/\\]/).pop() : null;
  const mediaBadge = (() => {
    const v = media.inspectionData?.validation;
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
      if (v.audio_codec) parts.push(v.audio_codec.toUpperCase());
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  })();

  const activeTrackInfo = media.audioTracks[media.selectedTrackIndex] ?? media.audioTracks[0] ?? null;
  const audioPlayerSummary = activeTrackInfo
    ? `${activeTrackInfo.codec.toUpperCase()} · ${activeTrackInfo.channels}ch`
    : media.inspectionData?.validation?.audio_codec?.toUpperCase();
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
                void media.handleFileSelected(path, blobUrl);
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
                exporter.handleEnqueueBatchFiles(paths);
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
                applyImportedSegments(parseSegmentsCsv(text, media.duration));
                e.target.value = "";
              }
            }}
          />
        </>
      )}

      {media.envStatus && !media.envStatus.ffmpeg_available && (
        <div className="flex items-center justify-between gap-3 px-4 py-1.5 bg-amber-500/10 border-b border-amber-500/25 text-amber-200 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
            <span className="truncate">
              {t("app.ffmpegMissing")}
              {media.envStatus.install_hint && (
                <span className="ml-2 text-amber-100/80">
                  {t("app.ffmpegInstallPrefix")}{" "}
                  <code
                    onClick={() => {
                      void copyTextToClipboard(media.envStatus!.install_hint!).then((ok) => {
                        if (ok) {
                          logs.pushToast({
                            variant: "info",
                            title: t("toast.installCmdCopied"),
                            description: media.envStatus!.install_hint!,
                          });
                        }
                      });
                    }}
                    title={t("app.ffmpegCopyTitle")}
                    className="px-1.5 py-0.5 rounded bg-black/40 border border-amber-400/25 text-amber-100 cursor-pointer hover:border-amber-300/50 transition-colors duration-150"
                  >
                    {media.envStatus.install_hint}
                  </code>
                </span>
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              logs.pushToast({
                variant: "info",
                title: t("toast.ffmpegBinDir"),
                description: t("toast.ffmpegBinDirDesc"),
                filePath: media.envStatus!.internal_bin_dir,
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
              void media.handleOpenMediaDialog();
            }}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-[#262932] text-xs text-[#d8dce6] hover:text-white active:scale-[0.98] transition-[transform,background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 min-w-0 max-w-[230px] cursor-pointer"
            title={
              media.filePath
                ? t("app.switchVideoTitle", { path: media.filePath })
                : t("app.openVideoShortcut")
            }
          >
            <Film className="w-3.5 h-3.5 text-[#6e7485] shrink-0" />
            <span className="truncate">{fileNameOnly || t("app.openVideo")}</span>
          </button>

          {media.filePath && (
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
              onClick={clip.isMultiClip ? exporter.handleSeamlessMerge : exporter.handleExport}
              disabled={!media.filePath || exporter.isExporting}
              className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md bg-amber-500 hover:bg-amber-400 text-[#0f1012] font-semibold text-xs disabled:opacity-40 active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 whitespace-nowrap cursor-pointer disabled:cursor-not-allowed"
              title={
                clip.isMultiClip
                  ? t("app.mergeExportTitle", { count: clip.activeSegments.length })
                  : t("app.exportCutTitle")
              }
            >
              {exporter.isExporting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>
                    {exporter.exportProgress && exporter.exportProgress.total > 0
                      ? `${t("app.exporting")} ${t("app.exportingProgress", {
                          done: exporter.exportProgress.completed,
                          total: exporter.exportProgress.total,
                        })}`
                      : t("app.exporting")}
                  </span>
                </>
              ) : clip.isMultiClip ? (
                <>
                  <Zap className="w-3.5 h-3.5" />
                  <span>{t("app.mergeExport")}</span>
                  <span className="font-mono text-[10px] px-1 rounded bg-black/15 tabular-nums">
                    {clip.activeSegments.length}
                  </span>
                </>
              ) : (
                <>
                  <Download className="w-3.5 h-3.5" />
                  <span>{t("app.exportCut")}</span>
                </>
              )}
            </button>

            {exporter.isExporting && isTauri && (
              <button
                type="button"
                onClick={exporter.handleCancelExport}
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
              disabled={!media.filePath}
              isExporting={exporter.isExporting}
              activeSegmentCount={clip.activeSegments.length}
              selectionDurationSec={clip.selectionDurationSec}
              containerFormat={containerFormat}
              normalizeAudio={normalizeAudio}
              customOutputDir={customOutputDir}
              onExportCut={exporter.handleExport}
              onSeamlessMerge={exporter.handleSeamlessMerge}
              onBatchExport={exporter.handleBatchExport}
              onExportNleTimeline={exporter.handleExportNleTimeline}
              onCopyChapters={exporter.handleCopyChapters}
              onExportSegmentsCsv={exporter.handleExportSegmentsCsv}
              onImportSegmentsCsv={exporter.handleImportSegmentsCsv}
              onExportAudioOnly={exporter.handleExportAudioOnly}
              onOpenBatchQueue={() => exporter.setIsBatchQueueOpen(true)}
              onOpenTranscript={() => setIsTranscriptOpen(true)}
              transcriptCueCount={transcriptDoc?.cues.length ?? 0}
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
          if (!media.filePath || isTauri || exporter.isExportingRef.current) return;
          e.preventDefault();
          if (!media.isWorkspaceDragOver) media.setIsWorkspaceDragOver(true);
        }}
        onDragLeave={(e) => {
          if (!media.filePath || isTauri) return;
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          media.setIsWorkspaceDragOver(false);
        }}
        onDrop={(e) => {
          if (!media.filePath || isTauri) return;
          e.preventDefault();
          media.setIsWorkspaceDragOver(false);
          if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            if (exporter.isExportingRef.current) {
              setStatusKey("status.exportBusySwitchBlocked");
              setStatusTone("idle");
              logs.pushToast({ variant: "info", title: t("status.exportBusySwitchBlocked") });
              return;
            }
            if (e.dataTransfer.files.length > 1) {
              const paths = Array.from(e.dataTransfer.files).map(
                (f) => (f as unknown as { path?: string }).path || f.name
              );
              exporter.handleEnqueueBatchFiles(paths);
              return;
            }
            const file = e.dataTransfer.files[0];
            const blobUrl = URL.createObjectURL(file);
            const path = (file as unknown as { path?: string }).path || file.name;
            void media.handleFileSelected(path, blobUrl);
          }
        }}
        className="relative flex-1 flex flex-col overflow-hidden min-h-0"
      >
        {media.filePath && clip.pendingDraft && !media.isLoading && (
          <div className="shrink-0 px-3.5 py-1.5 bg-amber-500/10 border-b border-amber-500/25 flex items-center justify-between gap-3 text-xs">
            <span className="text-amber-200 truncate">
              {t("app.draftFound", { count: clip.pendingDraft.activeSegments.length })}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={clip.handleRestoreDraft}
                className="px-2 py-0.5 rounded bg-amber-500 hover:bg-amber-400 text-[#0f1012] font-semibold text-[11px] cursor-pointer"
              >
                {t("app.draftRestore")}
              </button>
              <button
                type="button"
                onClick={clip.handleDismissDraft}
                className="px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.14] text-[#eceef2] text-[11px] cursor-pointer"
              >
                {t("app.draftDismiss")}
              </button>
            </div>
          </div>
        )}
        {media.filePath && media.isWorkspaceDragOver && (
          <div className="pointer-events-none absolute inset-3 z-40 rounded-xl border-2 border-dashed border-amber-400/75 bg-[#0f1012]/80 backdrop-blur-[2px] flex items-center justify-center">
            <div className="px-4 py-2.5 rounded-lg bg-[#1e2026] border border-amber-400/35 shadow-xl flex items-center gap-2.5 text-xs font-medium text-[#eceef2]">
              <Film className="w-4 h-4 text-amber-400" />
              <span>{t("app.dropToSwitch")}</span>
            </div>
          </div>
        )}
        {media.filePath && media.isLoading && (
          <div className="absolute inset-0 z-30 bg-[#0f1012]/70 backdrop-blur-[2px] flex items-center justify-center pointer-events-auto">
            <div className="px-4 py-2.5 rounded-lg bg-[#18191e] border border-white/[0.1] shadow-lg flex items-center gap-2.5 text-xs text-[#eceef2]">
              <span className="h-3.5 w-3.5 rounded-full border-2 border-amber-400 border-t-transparent animate-spin" />
              <span>{t("app.analyzingMedia")}</span>
            </div>
          </div>
        )}
        {!media.filePath ? (
          <DropZone
            onFileSelected={media.handleFileSelected}
            onMultiFilesDropped={exporter.handleEnqueueBatchFiles}
            onOpenBatchQueue={() => exporter.setIsBatchQueueOpen(true)}
            recentFiles={media.recentFiles}
            onRemoveRecentFile={media.handleRemoveRecentFile}
            isLoading={media.isLoading}
            onDialogError={(msg) => logs.logUiEvent("ERROR", "ui", msg)}
          />
        ) : (
          <>
            <div className="flex-1 min-h-0 w-full flex items-center justify-center bg-black">
              {media.videoUrl ? (
                <VideoPlayer
                  src={media.videoUrl}
                  isAudioOnly={isAudioOnly}
                  fileName={fileNameOnly ?? undefined}
                  audioSummary={audioPlayerSummary ?? undefined}
                  isPlaying={isPlaying}
                  playhead={playhead}
                  duration={media.duration}
                  playbackRate={playbackRate}
                  frameStepSec={frameStepSec}
                  skipSilencePreview={skipSilencePreview}
                  loopSelection={loopSelection}
                  isMuted={isMuted}
                  volume={volume}
                  inPoint={clip.inPoint}
                  outPoint={clip.outPoint}
                  silenceIntervals={media.silenceIntervals}
                  activeSegments={clip.activeSegments}
                  onDurationDetected={handleDurationDetected}
                  onTogglePlay={handleTogglePlay}
                  onEnded={handleEnded}
                  onCyclePlaybackRate={handleCyclePlaybackRate}
                  onToggleSkipSilencePreview={handleToggleSkipSilencePreview}
                  onToggleLoopSelection={handleToggleLoopSelection}
                  onToggleMute={handleToggleMute}
                  onVolumeChange={setVolume}
                  onPlayFailed={handlePlayFailed}
                  onSnapshot={exporter.handleExportFrameSnapshot}
                  isTauri={isTauri}
                  isUsingProxy={media.isUsingProxy}
                  proxyStatus={media.proxyStatus}
                  proxyError={media.proxyError}
                  onGenerateProxyPreview={() => void media.handleGenerateProxyPreview()}
                  onCancelProxyPreview={() => void media.handleCancelProxyPreview()}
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
                inPoint={clip.inPoint}
                outPoint={clip.outPoint}
                keyframes={media.keyframes}
                isMagneticSnapEnabled={isMagneticSnapEnabled}
                noiseDb={noiseDb}
                minSilenceDuration={minSilenceDuration}
                silencePaddingSec={silencePaddingSec}
                zoomLevel={zoomLevel}
                isCalibrating={media.isCalibrating}
                canMergeNext={clip.canMergeNext}
                silenceCount={media.silenceIntervals.length}
                audioTracks={media.audioTracks}
                selectedTrackIndex={media.selectedTrackIndex}
                highlightCount={media.peakHighlights.length}
                totalKeptSec={clip.totalKeptSec}
                savedSec={clip.savedSec}
                undoCount={clip.undoStack.length}
                redoCount={clip.redoStack.length}
                canResetClips={clip.canResetClips}
                canInvertClips={clip.canInvertClips}
                onUndo={clip.handleUndo}
                onRedo={clip.handleRedo}
                onResetToFullClip={clip.handleResetToFullClip}
                onInvertSegments={clip.handleInvertSegments}
                onAutoCalibrateNoiseFloor={media.handleAutoCalibrateNoiseFloor}
                onSelectTrack={media.handleSelectTrack}
                onToggleMagneticSnap={handleToggleMagneticSnap}
                onNoiseDbChange={media.handleNoiseDbChange}
                onMinSilenceDurationChange={media.handleMinSilenceDurationChange}
                onSilencePaddingChange={clip.handleSilencePaddingChange}
                onZoomIn={handleZoomIn}
                onZoomOut={handleZoomOut}
                onResetZoom={handleResetZoom}
                onMarkIn={clip.handleMarkIn}
                onMarkOut={clip.handleMarkOut}
                onSliceAtPlayhead={clip.handleSliceAtPlayhead}
                onMergeWithNext={clip.handleMergeWithNext}
                onSnapInToKeyframe={clip.handleSnapInToKeyframe}
                onStripSilence={clip.handleStripSilence}
                onNextHighlight={handleNextHighlight}
                onBuildHighlightReel={clip.handleBuildHighlightReel}
              />

              <TimelineCanvas
                duration={media.duration}
                playhead={playhead}
                inPoint={clip.inPoint}
                outPoint={clip.outPoint}
                minTrimBound={clip.minTrimBound}
                maxTrimBound={clip.maxTrimBound}
                keyframes={media.keyframes}
                silenceIntervals={media.silenceIntervals}
                activeSegments={clip.activeSegments}
                selectedClipIndex={clip.selectedClipIndex}
                peakHighlights={media.peakHighlights}
                waveformPeaks={media.waveformPeaks}
                noiseDb={noiseDb}
                isMagneticSnapEnabled={isMagneticSnapEnabled}
                zoomLevel={zoomLevel}
                onSeek={handleTimelineSeek}
                onChangeInPoint={clip.handleUpdateInPoint}
                onChangeOutPoint={clip.handleUpdateOutPoint}
                onSelectSegment={clip.handleSelectSegment}
                onRemoveSegment={clip.handleRemoveSegment}
                onRestoreGap={clip.handleRestoreGap}
                onTrimDragStart={clip.handleTrimDragStart}
                onWheelZoom={handleWheelZoom}
                onDoubleClickTime={clip.handleDoubleClickTimeline}
                onDragStart={handleEnded}
              />
            </section>
          </>
        )}
      </main>

      <footer className="relative h-[26px] px-3.5 bg-[#131418] border-t border-white/[0.07] flex items-center justify-between gap-3 text-[11px] text-[#6e7485] shrink-0">
        {exporter.isExporting && exporter.exportProgress && exporter.exportProgress.total > 0 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 h-[2px] bg-amber-500 transition-[width] duration-200"
            style={{
              width: `${Math.min(
                100,
                Math.round((exporter.exportProgress.completed / exporter.exportProgress.total) * 100)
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
          {media.filePath && (
            <span className="font-mono text-[10px] text-[#6e7485] tabular-nums">
              {t(
                clip.activeSegments.length === 1
                  ? "app.clipCountSingular"
                  : "app.clipCountPlural",
                { count: clip.activeSegments.length }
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
            onClick={logs.handleOpenLogs}
            title={t("app.logsTitle")}
            aria-label={t("app.logsTitle")}
            className="relative inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-white/[0.06] whitespace-nowrap active:scale-[0.97] transition-[transform,color,background-color] duration-150 cursor-pointer"
          >
            <ScrollText className="w-3 h-3" />
            <span>{t("app.logs")}</span>
            {logs.hasUnreadErrors && (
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
        toasts={logs.toasts}
        onDismiss={logs.dismissToast}
        onOpenPath={isTauri ? handleRevealPath : undefined}
      />

      <MediaInspectorModal
        isOpen={isInspectorOpen}
        onClose={() => setIsInspectorOpen(false)}
        inspection={media.inspectionData}
        volumeProfile={media.volumeProfile}
        duration={media.duration}
        silenceCount={media.silenceIntervals.length}
        activeClipCount={clip.activeSegments.length}
        totalKeptSec={clip.totalKeptSec}
        savedSec={clip.savedSec}
      />

      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />

      <LogsModal
        isOpen={logs.isLogsOpen}
        onClose={() => logs.setIsLogsOpen(false)}
        entries={logs.logEntries}
        logFilePath={logs.logFilePath}
        isLoading={logs.isLoadingLogs}
        onRefresh={logs.loadLogs}
        onClear={logs.handleClearLogs}
        onOpenLogFolder={isTauri ? handleRevealPath : undefined}
      />

      <BatchQueueModal
        isOpen={exporter.isBatchQueueOpen}
        onClose={() => exporter.setIsBatchQueueOpen(false)}
        files={exporter.batchQueueFiles}
        isRunning={exporter.isBatchQueueRunning}
        progress={exporter.exportProgress}
        liveItems={exporter.batchLiveItems}
        result={exporter.batchQueueResult}
        cutMode={cutMode}
        containerFormat={containerFormat}
        customOutputDir={customOutputDir}
        noiseDb={noiseDb}
        isTauri={isTauri}
        onAddFiles={exporter.handleBatchQueueAddFiles}
        onRemoveFile={(idx) =>
          exporter.setBatchQueueFiles((prev) => prev.filter((_, i) => i !== idx))
        }
        onClearFiles={() => {
          exporter.setBatchQueueFiles([]);
          exporter.setBatchLiveItems({});
          exporter.setBatchQueueResult(null);
        }}
        onSelectOutputDir={handleSelectOutputDir}
        onClearOutputDir={handleClearOutputDir}
        onStart={exporter.handleStartBatchQueue}
        onRetryFailed={() => {
          if (!exporter.batchQueueResult) return;
          const failedPaths = exporter.batchQueueResult.items
            .filter((item) => item.status === "failed")
            .map((item) => item.input_path);
          if (failedPaths.length > 0) {
            exporter.setBatchQueueFiles(failedPaths);
            exporter.setBatchLiveItems({});
            exporter.setBatchQueueResult(null);
          }
        }}
        onCancel={exporter.handleCancelExport}
        onOpenPath={isTauri ? handleRevealPath : undefined}
      />

      <TranscriptModal
        isOpen={isTranscriptOpen}
        onClose={() => setIsTranscriptOpen(false)}
        filePath={media.filePath}
        duration={media.duration}
        selectedTrackIndex={media.selectedTrackIndex}
        silencePaddingSec={silencePaddingSec}
        isTauri={isTauri}
        transcriptDoc={transcriptDoc}
        onTranscriptChange={setTranscriptDoc}
        onJumpToTime={(time) => playhead.set(time, "seek")}
        onApplySegments={applyImportedSegments}
        onNotify={(variant, title, description) =>
          logs.pushToast({ variant, title, description })
        }
      />
    </div>
  );
};
