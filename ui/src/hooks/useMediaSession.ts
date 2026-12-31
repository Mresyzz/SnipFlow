import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AudioStreamInfo,
  AudioVolumeProfile,
  EnvironmentStatus,
  MediaInspection,
  ProxyPreviewResult,
  ProxyStrategy,
} from "../types";
import type { TranslationKey } from "../i18n";
import type { ToastVariant } from "../components/ToastContainer";
import type { PlayheadStore } from "../utils/playheadStore";
import type { StatusParamValue } from "./useClipEditor";
import { convertTauriFileSrc, invokeTauri, isTauriRuntime } from "../utils/tauri";
import {
  loadRecentFiles,
  RecentFileEntry,
  recordRecentFile,
  removeRecentFile,
} from "../utils/drafts";
import {
  computeActiveSegmentsWithPadding,
  isSupportedVideoFileName,
} from "../utils/timeline";

interface UseMediaSessionOptions {
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  playhead: PlayheadStore;
  noiseDb: number;
  minSilenceDuration: number;
  silencePaddingSec: number;
  setNoiseDb: (db: number) => void;
  setMinSilenceDuration: (sec: number) => void;
  setZoomLevel: (z: number) => void;
  setIsPlaying: (playing: boolean) => void;
  isExportingRef: React.RefObject<boolean>;
  browserFileInputRef: React.RefObject<HTMLInputElement | null>;
  onResetMediaClips: (
    nextPath: string | null,
    nextDuration: number,
    nextSegments: [number, number][],
    checkDraft: boolean
  ) => void;
  onApplyRescannedSegments: (nextSegments: [number, number][], pushUndo?: boolean) => void;
  onEnqueueBatchFiles: (paths: string[]) => void;
  setStatusKey: (key: TranslationKey, params?: Record<string, StatusParamValue>) => void;
  setStatusTone: (tone: "idle" | "busy" | "error") => void;
  pushToast: (payload: {
    variant: ToastVariant;
    title: string;
    description?: string;
    elapsedMs?: number;
    filePath?: string;
    durationMs?: number;
  }) => void;
  logUiEvent: (level: "INFO" | "WARN" | "ERROR", target: string, message: string) => void;
}

export function useMediaSession({
  t,
  playhead,
  noiseDb,
  minSilenceDuration,
  silencePaddingSec,
  setNoiseDb,
  setMinSilenceDuration,
  setZoomLevel,
  setIsPlaying,
  isExportingRef,
  browserFileInputRef,
  onResetMediaClips,
  onApplyRescannedSegments,
  onEnqueueBatchFiles,
  setStatusKey,
  setStatusTone,
  pushToast,
  logUiEvent,
}: UseMediaSessionOptions) {
  const [filePath, setFilePath] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [envStatus, setEnvStatus] = useState<EnvironmentStatus | null>(null);
  const [duration, setDuration] = useState<number>(0);
  const [keyframes, setKeyframes] = useState<number[]>([]);
  const [silenceIntervals, setSilenceIntervals] = useState<[number, number][]>([]);
  const [audioTracks, setAudioTracks] = useState<AudioStreamInfo[]>([]);
  const [selectedTrackIndex, setSelectedTrackIndex] = useState<number>(0);
  const [peakHighlights, setPeakHighlights] = useState<number[]>([]);
  const [waveformPeaks, setWaveformPeaks] = useState<number[]>([]);
  const [inspectionData, setInspectionData] = useState<MediaInspection | null>(null);
  const [volumeProfile, setVolumeProfile] = useState<AudioVolumeProfile | null>(null);
  const [isCalibrating, setIsCalibrating] = useState<boolean>(false);
  const [recentFiles, setRecentFiles] = useState<RecentFileEntry[]>(() => loadRecentFiles());
  const [isWorkspaceDragOver, setIsWorkspaceDragOver] = useState<boolean>(false);
  const [proxyStatus, setProxyStatus] = useState<"idle" | "generating" | "ready" | "failed">("idle");
  const [proxyStrategy, setProxyStrategy] = useState<ProxyStrategy | null>(null);
  const [isUsingProxy, setIsUsingProxy] = useState<boolean>(false);
  const [proxyError, setProxyError] = useState<string | null>(null);

  const initialFileCheckedRef = useRef<boolean>(false);
  const loadReqIdRef = useRef<number>(0);
  const rescanReqIdRef = useRef<number>(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  const replaceActiveBlobUrl = useCallback((nextBlob?: string | null) => {
    if (blobUrlRef.current && blobUrlRef.current !== nextBlob) {
      URL.revokeObjectURL(blobUrlRef.current);
    }
    blobUrlRef.current = nextBlob && nextBlob.startsWith("blob:") ? nextBlob : null;
  }, []);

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
    void checkEnv();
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
      setIsLoading(true);
      setIsPlaying(false);
      setProxyStatus("idle");
      setProxyStrategy(null);
      setIsUsingProxy(false);
      setProxyError(null);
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
          setVolumeProfile(res.volume_profile ?? null);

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
          playhead.set(0, "reset");
          setKeyframes(res.keyframes);
          setSilenceIntervals(res.silence_intervals);
          setAudioTracks(res.audio_tracks);
          setPeakHighlights(res.peak_highlights);
          setWaveformPeaks(res.waveform_peaks || []);
          onResetMediaClips(selectedPath, res.duration, res.active_segments, true);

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
          playhead.set(0, "reset");
          setKeyframes([]);
          setSilenceIntervals([]);
          setAudioTracks([]);
          setWaveformPeaks([]);
          setVolumeProfile(null);
          setPeakHighlights([]);
          onResetMediaClips(selectedPath, 0, [], false);
          replaceActiveBlobUrl(blobUrl ?? null);
          setVideoUrl(blobUrl ?? null);
          setStatusKey("status.browserPreviewMode");
          setStatusTone("idle");
        }
      } catch (err) {
        if (reqId !== loadReqIdRef.current || String(err).includes("ANALYSIS_CANCELLED")) {
          return;
        }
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
    [
      noiseDb,
      minSilenceDuration,
      silencePaddingSec,
      playhead,
      setZoomLevel,
      setIsPlaying,
      onResetMediaClips,
      replaceActiveBlobUrl,
      pushToast,
      setStatusKey,
      setStatusTone,
      t,
    ]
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
          void handleFileSelected(selected);
        }
      } catch (e) {
        logUiEvent("ERROR", "ui", `Open file dialog error: ${String(e)}`);
      }
    } else {
      browserFileInputRef.current?.click();
    }
  }, [
    isExportingRef,
    handleFileSelected,
    browserFileInputRef,
    logUiEvent,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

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
              onEnqueueBatchFiles(videoPaths);
              return;
            }
          }
          if (droppedPaths.length > 0) {
            void handleFileSelected(droppedPaths[0]);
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
  }, [
    isExportingRef,
    handleFileSelected,
    onEnqueueBatchFiles,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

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
                knownDuration: duration > 0 ? duration : null,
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
            onApplyRescannedSegments(updatedActive, false);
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
            onApplyRescannedSegments(updatedActive, false);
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
        if (
          reqId !== rescanReqIdRef.current ||
          activeLoadReqId !== loadReqIdRef.current ||
          String(e).includes("ANALYSIS_CANCELLED")
        ) {
          return;
        }
        logUiEvent("ERROR", "ui", `Silence rescan failed: ${String(e)}`);
        setStatusTone("error");
        setStatusKey("status.rescanFailed");
      }
    },
    [
      filePath,
      duration,
      audioTracks.length,
      silencePaddingSec,
      onApplyRescannedSegments,
      setStatusKey,
      setStatusTone,
      logUiEvent,
    ]
  );

  const handleSelectTrack = useCallback(
    async (trackIdx: number) => {
      setSelectedTrackIndex(trackIdx);
      setVolumeProfile(null);
      if (!filePath) return;
      setStatusKey("status.scanningTrack", { track: trackIdx + 1 });
      setStatusTone("busy");
      await executeSilenceRescan(noiseDb, minSilenceDuration, trackIdx, true);
    },
    [filePath, noiseDb, minSilenceDuration, executeSilenceRescan, setStatusKey, setStatusTone]
  );

  const handleNoiseDbChange = useCallback(
    (newDb: number) => {
      setNoiseDb(newDb);
      if (!filePath) return;

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        void executeSilenceRescan(newDb, minSilenceDuration, selectedTrackIndex, false);
      }, 180);
    },
    [filePath, minSilenceDuration, selectedTrackIndex, setNoiseDb, executeSilenceRescan]
  );

  const handleMinSilenceDurationChange = useCallback(
    (newMinDur: number) => {
      setMinSilenceDuration(newMinDur);
      if (!filePath) return;
      void executeSilenceRescan(noiseDb, newMinDur, selectedTrackIndex, false);
    },
    [filePath, noiseDb, selectedTrackIndex, setMinSilenceDuration, executeSilenceRescan]
  );

  const handleAutoCalibrateNoiseFloor = useCallback(async () => {
    if (!filePath) return;
    const activeLoadReqId = loadReqIdRef.current;
    setIsCalibrating(true);
    setStatusKey("status.measuringLoudness");
    setStatusTone("busy");

    try {
      if (isTauriRuntime()) {
        // Reuse volumeProfile captured during single-pass inspect when still on the same track
        const profile =
          volumeProfile ??
          (await invokeTauri<AudioVolumeProfile>("calibrate_silence_threshold_cmd", {
            filePath,
            trackIndex: selectedTrackIndex,
          }));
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

        setSilenceIntervals(silences);
        const updatedActive = computeActiveSegmentsWithPadding(
          silences,
          duration,
          silencePaddingSec
        );
        onApplyRescannedSegments(updatedActive, true);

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
      if (activeLoadReqId !== loadReqIdRef.current || String(e).includes("ANALYSIS_CANCELLED")) {
        return;
      }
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
    volumeProfile,
    selectedTrackIndex,
    minSilenceDuration,
    silencePaddingSec,
    duration,
    audioTracks.length,
    setNoiseDb,
    onApplyRescannedSegments,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

  const handleRemoveRecentFile = useCallback((path: string) => {
    setRecentFiles(removeRecentFile(path));
  }, []);

  const handleGenerateProxyPreview = useCallback(async () => {
    if (!filePath || !isTauriRuntime() || proxyStatus === "generating") return;
    const reqId = loadReqIdRef.current;
    setProxyStatus("generating");
    setProxyError(null);
    setStatusKey("proxy.generating");
    setStatusTone("busy");

    try {
      const res = await invokeTauri<ProxyPreviewResult>("generate_proxy_preview_cmd", {
        filePath,
        trackIndex: selectedTrackIndex,
      });
      if (reqId !== loadReqIdRef.current) return;
      const converted = await convertTauriFileSrc(res.proxy_path);
      if (reqId !== loadReqIdRef.current) return;

      replaceActiveBlobUrl(null);
      setVideoUrl(converted);
      setProxyStrategy(res.strategy);
      setIsUsingProxy(true);
      setProxyStatus("ready");
      setStatusKey("proxy.readyStatus");
      setStatusTone("idle");
      pushToast({
        variant: "success",
        title: t("proxy.readyToast"),
        description: res.cache_hit ? t("proxy.cacheHitNote") : t("proxy.exportUsesOriginal"),
        elapsedMs: res.elapsed_ms,
      });
    } catch (err) {
      if (reqId !== loadReqIdRef.current || String(err).includes("ANALYSIS_CANCELLED")) {
        if (reqId === loadReqIdRef.current) {
          setProxyStatus("idle");
          setStatusTone("idle");
        }
        return;
      }
      const message = String(err);
      setProxyStatus("failed");
      setProxyError(message);
      setStatusKey("proxy.failedToast");
      setStatusTone("error");
      pushToast({
        variant: "error",
        title: t("proxy.failedToast"),
        description: message,
      });
    }
  }, [
    filePath,
    proxyStatus,
    selectedTrackIndex,
    replaceActiveBlobUrl,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

  const handleCancelProxyPreview = useCallback(async () => {
    if (!isTauriRuntime()) return;
    await invokeTauri("cancel_proxy_preview_cmd").catch(() => {});
    setProxyStatus("idle");
    setProxyError(null);
    setStatusTone("idle");
  }, [setStatusTone]);

  return {
    filePath,
    videoUrl,
    isLoading,
    envStatus,
    duration,
    setDuration,
    keyframes,
    silenceIntervals,
    audioTracks,
    selectedTrackIndex,
    peakHighlights,
    waveformPeaks,
    inspectionData,
    volumeProfile,
    isCalibrating,
    recentFiles,
    isWorkspaceDragOver,
    setIsWorkspaceDragOver,
    proxyStatus,
    proxyStrategy,
    isUsingProxy,
    proxyError,
    handleGenerateProxyPreview,
    handleCancelProxyPreview,
    handleFileSelected,
    handleOpenMediaDialog,
    handleSelectTrack,
    handleNoiseDbChange,
    handleMinSilenceDurationChange,
    handleAutoCalibrateNoiseFloor,
    handleRemoveRecentFile,
  };
}
