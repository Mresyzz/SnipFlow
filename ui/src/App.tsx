import React, { useState, useCallback, useEffect, useRef } from "react";
import { DropZone } from "./components/DropZone";
import { VideoPlayer } from "./components/VideoPlayer";
import { TimelineCanvas } from "./components/TimelineCanvas";
import { Toolbar } from "./components/Toolbar";
import { MediaInspectorModal } from "./components/MediaInspectorModal";
import { ExportPopover } from "./components/ExportPopover";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { ToastContainer, ToastMessage, ToastVariant } from "./components/ToastContainer";
import { useShortcuts } from "./hooks/useShortcuts";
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
} from "./types";
import {
  AlertTriangle,
  FolderOpen,
  Film,
  Download,
  Zap,
  ChevronDown,
  Loader2,
  HelpCircle,
  Info,
} from "lucide-react";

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

function cutModeDisplayName(mode: CutMode): string {
  if (mode === "stream_copy") return "Lossless";
  if (mode === "smart_copy") return "Smart Cut";
  return "Exact";
}

export const App: React.FC = () => {
  const isTauri = isTauriRuntime();
  const browserFileInputRef = useRef<HTMLInputElement | null>(null);
  const exportMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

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
  const [isMagneticSnapEnabled, setIsMagneticSnapEnabled] = useState<boolean>(true);
  const [noiseDb, setNoiseDb] = useState<number>(-30);
  const [minSilenceDuration, setMinSilenceDuration] = useState<number>(0.5);
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [customOutputDir, setCustomOutputDir] = useState<string | null>(null);

  const [cutMode, setCutMode] = useState<CutMode>("smart_copy");
  const [containerFormat, setContainerFormat] = useState<ContainerFormat>("auto");
  const [isCalibrating, setIsCalibrating] = useState<boolean>(false);
  const [inspectionData, setInspectionData] = useState<MediaInspection | null>(null);
  const [isInspectorOpen, setIsInspectorOpen] = useState<boolean>(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState<boolean>(false);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [volumeProfile, setVolumeProfile] = useState<AudioVolumeProfile | null>(null);

  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>("Ready");
  const [statusTone, setStatusTone] = useState<"idle" | "busy" | "error">("idle");
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const rescanReqIdRef = useRef<number>(0);
  const loadReqIdRef = useRef<number>(0);
  const selectedClipIndexRef = useRef<number | null>(selectedClipIndex);
  selectedClipIndexRef.current = selectedClipIndex;
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastSeqRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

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
    },
    []
  );

  const pushUndoSnapshot = useCallback((snapshot: [number, number][]) => {
    setUndoStack((prev) => [...prev.slice(-29), snapshot]);
    setRedoStack([]);
  }, []);

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) {
      setStatusMessage("Nothing to undo");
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
    setStatusMessage(`Undid edit (${previousState.length} clips)`);
    setStatusTone("idle");
  }, [undoStack, activeSegments, selectedClipIndex]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) {
      setStatusMessage("Nothing to redo");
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
    setStatusMessage(`Redid edit (${nextState.length} clips)`);
    setStatusTone("idle");
  }, [redoStack, activeSegments, selectedClipIndex]);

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
          console.error("Environment check error:", e);
        }
      }
    }
    checkEnv();
  }, []);

  // Load and inspect media file via Tauri IPC
  const handleFileSelected = useCallback(
    async (selectedPath: string, blobUrl?: string) => {
      const reqId = ++loadReqIdRef.current;
      setIsLoading(true);
      setIsPlaying(false);
      setStatusMessage("Analyzing media...");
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
            setVideoUrl(convertFileSrc(selectedPath));
          } catch {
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

          const trackNote =
            res.audio_tracks.length === 0
              ? "no audio track"
              : `${res.audio_tracks.length} audio ${res.audio_tracks.length === 1 ? "track" : "tracks"}`;

          setStatusMessage(
            `Ready · ${res.keyframes.length} I-frames · ${res.silence_intervals.length} silences · ${trackNote}`
          );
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
          setVideoUrl(blobUrl ?? null);
          setStatusMessage("Browser preview mode (Tauri runtime required for media processing)");
          setStatusTone("idle");
        }
      } catch (err) {
        if (reqId !== loadReqIdRef.current) return;
        console.error("Failed to inspect media:", err);
        const message = String(err);
        setStatusMessage("Failed to analyze media");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: "Could not open media",
          description: message,
        });
      } finally {
        if (reqId === loadReqIdRef.current) {
          setIsLoading(false);
        }
      }
    },
    [noiseDb, minSilenceDuration, selectedTrackIndex, pushToast]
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
        console.error("Open file dialog error:", e);
      }
    } else {
      browserFileInputRef.current?.click();
    }
  }, [handleFileSelected]);

  // Listen for native OS window drag-drop events
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    if (isTauriRuntime()) {
      import("@tauri-apps/api/event").then(({ listen }) => {
        listen<{ paths: string[] }>("tauri://drag-drop", (event) => {
          if (event.payload?.paths?.length > 0) {
            handleFileSelected(event.payload.paths[0]);
          }
        }).then((u) => {
          unlisten = u;
        });
      });
    }
    return () => {
      if (unlisten) unlisten();
    };
  }, [handleFileSelected]);

  // Pick custom output directory
  const handleSelectOutputDir = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const dir = await invoke<string | null>("select_output_directory_cmd");
        if (dir) {
          setCustomOutputDir(dir);
          setStatusMessage(`Output folder set to ${dir}`);
          setStatusTone("idle");
          pushToast({
            variant: "info",
            title: "Output folder updated",
            filePath: dir,
          });
        }
      } catch (e) {
        console.error("Directory dialog error:", e);
      }
    }
  }, [pushToast]);

  const handleClearOutputDir = useCallback(() => {
    setCustomOutputDir(null);
    setStatusMessage("Output folder reset to source directory");
    setStatusTone("idle");
    pushToast({
      variant: "info",
      title: "Output folder reset",
      description: "Exports will be saved next to the source video.",
    });
  }, [pushToast]);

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
            setStatusMessage(
              `Track A${targetTrack + 1} · ${silences.length} silences · ${updatedActive.length} clips`
            );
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
            setStatusMessage(
              `Threshold ${targetDb} dB (${targetMinDur}s) · ${silences.length} silences · ${updatedActive.length} clips`
            );
            setStatusTone("idle");
          }
        }
      } catch (e) {
        console.error("Rescan failed", e);
        setStatusTone("error");
        setStatusMessage("Silence rescan failed");
      }
    },
    [filePath, duration]
  );

  const handleSelectTrack = async (trackIdx: number) => {
    setSelectedTrackIndex(trackIdx);
    if (!filePath) return;
    setStatusMessage(`Scanning audio track A${trackIdx + 1}...`);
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
      setStatusMessage("No peak highlights detected");
      setStatusTone("idle");
      return;
    }
    const nextPeak = peakHighlights.find((p) => p > currentTime + 0.5);
    const target = nextPeak !== undefined ? nextPeak : peakHighlights[0];
    setCurrentTime(target);
    setStatusMessage(`Jumped to highlight peak at ${target.toFixed(2)}s`);
    setStatusTone("idle");
  }, [peakHighlights, currentTime]);

  const handleBuildHighlightReel = useCallback(() => {
    if (peakHighlights.length === 0) {
      setStatusMessage("No highlight peaks available");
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
    setStatusMessage(`Created ${reelSegments.length} highlight clips (Ctrl+Z to undo)`);
    setStatusTone("idle");
  }, [peakHighlights, duration, activeSegments, pushUndoSnapshot]);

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
    setStatusMessage(`Snapped In point to I-frame at ${closest.toFixed(3)}s`);
    setStatusTone("idle");
  }, [keyframes, inPoint, activeSegments, pushUndoSnapshot, handleUpdateInPoint]);

  const handleSeekPrevKeyframe = useCallback(() => {
    if (keyframes.length === 0) return;
    const prev = [...keyframes].reverse().find((kf) => kf < currentTime - 0.05);
    const target = prev !== undefined ? prev : keyframes[0];
    setCurrentTime(target);
    setStatusMessage(`Previous I-frame: ${target.toFixed(3)}s`);
    setStatusTone("idle");
  }, [keyframes, currentTime]);

  const handleSeekNextKeyframe = useCallback(() => {
    if (keyframes.length === 0) return;
    const next = keyframes.find((kf) => kf > currentTime + 0.05);
    const target = next !== undefined ? next : keyframes[keyframes.length - 1];
    setCurrentTime(target);
    setStatusMessage(`Next I-frame: ${target.toFixed(3)}s`);
    setStatusTone("idle");
  }, [keyframes, currentTime]);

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
      setStatusMessage(`Split clip at ${currentTime.toFixed(2)}s (${nextSegments.length} clips)`);
      setStatusTone("idle");
    } else {
      setStatusMessage("Move playhead inside an active clip to split");
      setStatusTone("idle");
    }
  }, [activeSegments, currentTime, selectedClipIndex, pushUndoSnapshot]);

  const handleCyclePlaybackRate = useCallback(() => {
    setPlaybackRate((prev) => {
      const next = prev === 1.0 ? 1.5 : prev === 1.5 ? 2.0 : prev === 2.0 ? 4.0 : 1.0;
      setStatusMessage(`Playback speed: ${next.toFixed(1)}x`);
      setStatusTone("idle");
      return next;
    });
  }, []);

  const handleToggleSkipSilencePreview = useCallback(() => {
    setSkipSilencePreview((prev) => {
      const next = !prev;
      setStatusMessage(
        next ? "Skip-silence preview enabled" : "Skip-silence preview disabled"
      );
      setStatusTone("idle");
      return next;
    });
  }, []);

  const handleAutoCalibrateNoiseFloor = useCallback(async () => {
    if (!filePath) return;
    setIsCalibrating(true);
    setStatusMessage("Measuring audio loudness...");
    setStatusTone("busy");

    try {
      if (isTauriRuntime()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const profile = await invoke<AudioVolumeProfile>("calibrate_silence_threshold_cmd", {
          filePath,
          trackIndex: selectedTrackIndex,
        });

        setVolumeProfile(profile);
        setNoiseDb(profile.recommended_silence_db);

        const reqId = ++rescanReqIdRef.current;
        const silences = await invoke<[number, number][]>("rescan_silence_cmd", {
          filePath,
          noiseDb: profile.recommended_silence_db,
          minSilenceDuration,
          trackIndex: selectedTrackIndex,
        });
        if (reqId !== rescanReqIdRef.current) return;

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

        setStatusMessage(
          `Calibrated threshold to ${profile.recommended_silence_db} dB (${updatedActive.length} clips)`
        );
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: `Threshold calibrated to ${profile.recommended_silence_db} dB`,
          description: `Mean ${profile.mean_volume_db} dB · Max ${profile.max_volume_db} dB · ${updatedActive.length} active clips`,
        });
      }
    } catch (e) {
      console.error("Auto calibration failed", e);
      setStatusMessage("Threshold calibration failed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: "Calibration failed",
        description: String(e),
      });
    } finally {
      setIsCalibrating(false);
    }
  }, [
    filePath,
    selectedTrackIndex,
    minSilenceDuration,
    duration,
    activeSegments,
    pushUndoSnapshot,
    pushToast,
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
      setStatusMessage(
        `Applied silence removal: ${restoredSegments.length} active clips kept`
      );
      setStatusTone("idle");
    } else {
      setStatusMessage("No silent intervals detected");
      setStatusTone("idle");
    }
  }, [silenceIntervals, duration, activeSegments, pushUndoSnapshot]);

  const handleSelectSegment = useCallback((idx: number, start: number, end: number) => {
    setSelectedClipIndex(idx);
    setInPoint(start);
    setOutPoint(end);
    setCurrentTime(start);
    setStatusMessage(`Clip #${idx + 1} selected (${start.toFixed(2)}s – ${end.toFixed(2)}s)`);
    setStatusTone("idle");
  }, []);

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
      setActiveSegments((prev) => {
        const next = prev.filter((_, idx) => idx !== indexToRemove);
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
        return next;
      });
      setStatusMessage(`Removed clip #${indexToRemove + 1} (Ctrl+Z to undo)`);
      setStatusTone("idle");
    },
    [activeSegments, selectedClipIndex, pushUndoSnapshot]
  );

  // Single range cut export
  const handleExport = useCallback(async () => {
    if (!filePath) return;
    const start = inPoint ?? 0;
    const end = outPoint ?? duration;

    if (start >= end) {
      setStatusMessage("In point must be before Out point");
      setStatusTone("error");
      pushToast({
        variant: "warning",
        title: "Invalid range",
        description: "Set the In point before the Out point to export.",
      });
      return;
    }

    setIsExporting(true);
    setStatusMessage(`Exporting range (${cutModeDisplayName(cutMode)})...`);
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

        setStatusMessage(`Exported cut in ${res.elapsed_ms.toFixed(0)}ms`);
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: `Exported (${cutModeDisplayName(cutMode)})`,
          elapsedMs: res.elapsed_ms,
          filePath: res.output_path,
        });
      } else {
        setStatusMessage("Tauri desktop runtime required for export");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusMessage("Export failed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: "Export failed",
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [filePath, inPoint, outPoint, duration, customOutputDir, cutMode, containerFormat, pushToast]);

  // Batch separate clips export
  const handleBatchExport = useCallback(async () => {
    if (!filePath || activeSegments.length === 0) return;

    setIsExporting(true);
    setStatusMessage(
      `Batch exporting ${activeSegments.length} clips (${cutModeDisplayName(cutMode)})...`
    );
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

        setStatusMessage(
          `Batch exported ${res.exported_count} clips in ${res.total_elapsed_ms.toFixed(0)}ms`
        );
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: `Exported ${res.exported_count} clips`,
          elapsedMs: res.total_elapsed_ms,
          filePath: res.output_dir,
        });
      } else {
        setStatusMessage("Tauri desktop runtime required for batch export");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusMessage("Batch export failed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: "Batch export failed",
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [filePath, activeSegments, customOutputDir, cutMode, containerFormat, pushToast]);

  // Seamless merge export
  const handleSeamlessMerge = useCallback(async () => {
    if (!filePath || activeSegments.length === 0) return;

    setIsExporting(true);
    setStatusMessage(
      `Merging ${activeSegments.length} clips (${cutModeDisplayName(cutMode)})...`
    );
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

        setStatusMessage(
          `Merged ${res.merged_segments_count} clips in ${res.total_elapsed_ms.toFixed(0)}ms`
        );
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: `Merged ${res.merged_segments_count} clips (${cutModeDisplayName(cutMode)})`,
          elapsedMs: res.total_elapsed_ms,
          filePath: res.output_path,
        });
      } else {
        setStatusMessage("Tauri desktop runtime required for merge export");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusMessage("Merge export failed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: "Merge export failed",
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [filePath, activeSegments, customOutputDir, cutMode, containerFormat, pushToast]);

  // Export NLE timeline (.edl + .fcpxml)
  const handleExportNleTimeline = useCallback(async () => {
    if (!filePath) return;
    const segmentsToExport: [number, number][] =
      activeSegments.length > 0
        ? activeSegments
        : [[inPoint ?? 0, outPoint ?? duration]];

    setIsExporting(true);
    setStatusMessage("Exporting NLE timeline (.edl & .fcpxml)...");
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

        setStatusMessage(`Exported NLE timeline (${res.events_count} events)`);
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: `NLE timeline exported (${res.events_count} events)`,
          description: "Saved both .edl and .fcpxml files.",
          filePath: res.fcpxml_path,
        });
      } else {
        setStatusMessage("Tauri desktop runtime required for NLE export");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusMessage("NLE timeline export failed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: "NLE export failed",
        description: String(err),
      });
    } finally {
      setIsExporting(false);
    }
  }, [filePath, activeSegments, inPoint, outPoint, duration, customOutputDir, inspectionData, pushToast]);

  // Save full-resolution video frame snapshot
  const handleExportFrameSnapshot = useCallback(async () => {
    if (!filePath) return;
    setStatusMessage(`Saving frame snapshot at ${currentTime.toFixed(2)}s...`);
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

        setStatusMessage(`Snapshot saved in ${res.elapsed_ms.toFixed(0)}ms`);
        setStatusTone("idle");
        pushToast({
          variant: "success",
          title: "Frame snapshot saved",
          elapsedMs: res.elapsed_ms,
          filePath: res.output_path,
        });
      } else {
        setStatusMessage("Tauri desktop runtime required for snapshots");
        setStatusTone("idle");
      }
    } catch (err) {
      setStatusMessage("Snapshot failed");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: "Snapshot failed",
        description: String(err),
      });
    }
  }, [filePath, currentTime, customOutputDir, pushToast]);

  // Extract audio stream
  const handleExportAudioOnly = useCallback(
    async (format: string = "m4a") => {
      if (!filePath) return;
      setIsExporting(true);
      setStatusMessage(`Extracting audio track (.${format})...`);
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

          setStatusMessage(`Audio extracted in ${res.elapsed_ms.toFixed(0)}ms`);
          setStatusTone("idle");
          pushToast({
            variant: "success",
            title: `Audio extracted (.${format})`,
            elapsedMs: res.elapsed_ms,
            filePath: res.output_path,
          });
        } else {
          setStatusMessage("Tauri desktop runtime required for audio extraction");
          setStatusTone("idle");
        }
      } catch (err) {
        setStatusMessage("Audio extraction failed");
        setStatusTone("error");
        pushToast({
          variant: "error",
          title: "Audio extraction failed",
          description: String(err),
        });
      } finally {
        setIsExporting(false);
      }
    },
    [filePath, inPoint, outPoint, selectedTrackIndex, customOutputDir, pushToast]
  );

  // Global keyboard shortcuts (paused while modals are open)
  useShortcuts({
    enabled: !isInspectorOpen && !isShortcutsOpen,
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

  return (
    <div className="flex flex-col h-screen w-screen bg-[#0f1012] text-[#eceef2] select-none overflow-hidden font-sans antialiased">
      {/* Browser-preview fallback file picker (never rendered in Tauri desktop runtime) */}
      {!isTauri && (
        <input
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
              FFmpeg was not found.
              {envStatus.install_hint && (
                <span className="ml-2 text-amber-100/80">
                  Install:{" "}
                  <code
                    onClick={() => {
                      navigator.clipboard.writeText(envStatus.install_hint!).catch(() => {});
                      pushToast({
                        variant: "info",
                        title: "Install command copied",
                        description: envStatus.install_hint!,
                      });
                    }}
                    title="Click to copy install command"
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
                title: "FFmpeg binary directory",
                description: "Place ffmpeg and ffprobe binaries inside this folder and restart.",
                filePath: envStatus.internal_bin_dir,
                durationMs: 8000,
              });
            }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 text-amber-100 text-[11px] font-medium shrink-0 active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer"
          >
            <FolderOpen className="w-3 h-3" />
            <span>Binary Folder</span>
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
            title={filePath ? `${filePath} (Click to switch · Ctrl+O)` : "Open video (Ctrl+O)"}
          >
            <Film className="w-3.5 h-3.5 text-[#6e7485] shrink-0" />
            <span className="truncate">{fileNameOnly || "Open Video"}</span>
          </button>

          {filePath && (
            <button
              type="button"
              onClick={() => setIsInspectorOpen(true)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#1e2026] hover:bg-[#262932] border border-white/[0.07] font-mono text-[10px] text-[#a1a6b4] hover:text-[#eceef2] active:scale-[0.97] transition-[transform,background-color,color] duration-150 shrink-0 cursor-pointer"
              title="Media Info (Ctrl+I)"
            >
              {mediaBadge ? (
                <span>{mediaBadge}</span>
              ) : (
                <>
                  <Info className="w-3 h-3" />
                  <span>Info</span>
                </>
              )}
            </button>
          )}
        </div>

        {/* Center: Tri-State Cut Mode Segmented Control */}
        <div
          role="radiogroup"
          aria-label="Cut mode"
          className="inline-flex items-center p-0.5 rounded-lg bg-[#0f1012] border border-white/[0.07] text-[11px] shrink-0"
        >
          {(
            [
              {
                id: "smart_copy",
                label: "Smart Cut",
                desc: "Re-encode only the partial leading GOP, stream-copy the rest",
              },
              {
                id: "stream_copy",
                label: "Lossless",
                desc: "Instant stream copy snapped to keyframes",
              },
              {
                id: "exact_frame",
                label: "Exact",
                desc: "Frame-accurate fast re-encode",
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
                  setStatusMessage(`Cut mode: ${item.label}`);
                  setStatusTone("idle");
                }}
                title={item.desc}
                className={`px-2.5 py-1 rounded-md font-medium whitespace-nowrap active:scale-[0.98] transition-[transform,background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
                  active
                    ? "bg-[#262932] text-[#eceef2] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                    : "text-[#6e7485] hover:text-[#c9cdd8]"
                }`}
              >
                {item.label}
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
                  ? `Merge and export ${activeSegments.length} active clips`
                  : "Export selected range (Enter)"
              }
            >
              {isExporting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Exporting...</span>
                </>
              ) : isMultiClip ? (
                <>
                  <Zap className="w-3.5 h-3.5" />
                  <span>Merge &amp; Export</span>
                  <span className="font-mono text-[10px] px-1 rounded bg-black/15 tabular-nums">
                    {activeSegments.length}
                  </span>
                </>
              ) : (
                <>
                  <Download className="w-3.5 h-3.5" />
                  <span>Export Cut</span>
                </>
              )}
            </button>

            <button
              ref={exportMenuTriggerRef}
              type="button"
              onClick={() => setIsExportMenuOpen((prev) => !prev)}
              aria-haspopup="menu"
              aria-expanded={isExportMenuOpen}
              aria-label="Export options and more actions"
              title="More export actions & output settings"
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
                setStatusMessage(
                  fmt === "auto"
                    ? "Container format: Original"
                    : `Container format: .${fmt.toUpperCase()}`
                );
                setStatusTone("idle");
              }}
              onSelectOutputDir={handleSelectOutputDir}
              onClearOutputDir={handleClearOutputDir}
            />
          </div>
        </div>
      </header>

      {/* Main Workspace */}
      <main className="relative flex-1 flex flex-col overflow-hidden min-h-0">
        {filePath && isLoading && (
          <div className="absolute inset-0 z-30 bg-[#0f1012]/70 backdrop-blur-[2px] flex items-center justify-center pointer-events-auto">
            <div className="px-4 py-2.5 rounded-lg bg-[#18191e] border border-white/[0.1] shadow-lg flex items-center gap-2.5 text-xs text-[#eceef2]">
              <span className="h-3.5 w-3.5 rounded-full border-2 border-[#3b82f6] border-t-transparent animate-spin" />
              <span>Analyzing media...</span>
            </div>
          </div>
        )}
        {!filePath ? (
          <DropZone onFileSelected={handleFileSelected} isLoading={isLoading} />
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
                  onTogglePlay={() => setIsPlaying((prev) => !prev)}
                  onEnded={() => setIsPlaying(false)}
                  onCyclePlaybackRate={handleCyclePlaybackRate}
                  onToggleSkipSilencePreview={handleToggleSkipSilencePreview}
                  onSnapshot={handleExportFrameSnapshot}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-black text-xs text-[#6e7485]">
                  No video preview available
                </div>
              )}
            </div>

            {/* Editing Toolbar & 4-Track Timeline Dock */}
            <section
              aria-label="Timeline workspace"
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
              {activeSegments.length} {activeSegments.length === 1 ? "clip" : "clips"}
            </span>
          )}
          <button
            type="button"
            onClick={() => setIsShortcutsOpen(true)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-white/[0.06] active:scale-[0.97] transition-[transform,color,background-color] duration-150 cursor-pointer"
          >
            <HelpCircle className="w-3 h-3" />
            <span>Shortcuts</span>
          </button>
        </div>
      </footer>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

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
    </div>
  );
};
