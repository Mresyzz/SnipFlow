import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AudioExportResult,
  BatchExportResult,
  BatchQueueItemResult,
  BatchQueueResult,
  ContainerFormat,
  CutMode,
  CutResult,
  ExportProgressPayload,
  MediaInspection,
  NleExportResult,
  SeamlessMergeResult,
  SnapshotResult,
  TranscriptCue,
} from "../types";
import type { TranslationKey } from "../i18n";
import type { ToastVariant } from "../components/ToastContainer";
import type { PlayheadStore } from "../utils/playheadStore";
import type { StatusParamValue } from "./useClipEditor";
import { invokeTauri, isTauriRuntime, listenTauriEvent } from "../utils/tauri";
import { copyTextToClipboard } from "../utils/clipboard";
import { deleteClipDraft } from "../utils/drafts";
import {
  buildExportFilePath,
  cutModeLabelKey,
  formatSegmentsCsv,
  formatYouTubeChapters,
  isSupportedVideoFileName,
} from "../utils/timeline";
import { generateTitledChapters } from "../utils/transcript";

interface UseExportActionsOptions {
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  playhead: PlayheadStore;
  filePath: string | null;
  duration: number;
  inspectionData: MediaInspection | null;
  isAudioOnly: boolean;
  activeSegments: [number, number][];
  inPoint: number | null;
  outPoint: number | null;
  selectedTrackIndex: number;
  cutMode: CutMode;
  containerFormat: ContainerFormat;
  effectiveExportFormat: ContainerFormat;
  normalizeAudio: boolean;
  customOutputDir: string | null;
  noiseDb: number;
  minSilenceDuration: number;
  silencePaddingSec: number;
  transcriptCues?: TranscriptCue[];
  browserCsvInputRef: React.RefObject<HTMLInputElement | null>;
  browserBatchInputRef: React.RefObject<HTMLInputElement | null>;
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
  onApplyImportedSegments: (segments: [number, number][]) => void;
  onClearPendingDraft: () => void;
}

export function useExportActions({
  t,
  playhead,
  filePath,
  duration,
  isAudioOnly,
  inspectionData,
  activeSegments,
  inPoint,
  outPoint,
  selectedTrackIndex,
  cutMode,
  containerFormat,
  effectiveExportFormat,
  normalizeAudio,
  customOutputDir,
  noiseDb,
  minSilenceDuration,
  silencePaddingSec,
  transcriptCues,
  browserCsvInputRef,
  browserBatchInputRef,
  setStatusKey,
  setStatusTone,
  pushToast,
  logUiEvent,
  onApplyImportedSegments,
  onClearPendingDraft,
}: UseExportActionsOptions) {
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<ExportProgressPayload | null>(null);
  const [isBatchQueueOpen, setIsBatchQueueOpen] = useState<boolean>(false);
  const [batchQueueFiles, setBatchQueueFiles] = useState<string[]>([]);
  const [isBatchQueueRunning, setIsBatchQueueRunning] = useState<boolean>(false);
  const [batchLiveItems, setBatchLiveItems] = useState<Record<string, BatchQueueItemResult>>({});
  const [batchQueueResult, setBatchQueueResult] = useState<BatchQueueResult | null>(null);

  const isExportingRef = useRef<boolean>(false);
  isExportingRef.current = isExporting || isBatchQueueRunning;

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
      if (active) setExportProgress(payload);
    })
      .then((fn) => {
        if (active) unlistenProgress = fn;
        else fn();
      })
      .catch(() => {});

    void listenTauriEvent<BatchQueueItemResult>("snipflow://batch-item", (item) => {
      if (active && item?.input_path) {
        setBatchLiveItems((prev) => ({ ...prev, [item.input_path]: item }));
      }
    })
      .then((fn) => {
        if (active) unlistenBatchItem = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      active = false;
      if (unlistenProgress) unlistenProgress();
      if (unlistenBatchItem) unlistenBatchItem();
    };
  }, []);

  const formatSmartFallbackReason = useCallback(
    (reason?: string | null): string | undefined => {
      switch (reason) {
        case "non_h264":
          return t("toast.smartFallback.nonH264");
        case "unsupported_pix_fmt":
          return t("toast.smartFallback.unsupportedPixFmt");
        case "rotated":
          return t("toast.smartFallback.rotated");
        case "non_aac_audio":
          return t("toast.smartFallback.nonAacAudio");
        case "webm_container":
          return t("toast.smartFallback.webmContainer");
        case "audio_only":
          return t("toast.smartFallback.audioOnly");
        default:
          return undefined;
      }
    },
    [t]
  );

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

  const handleCancelExport = useCallback(async () => {
    if (isTauriRuntime()) {
      await invokeTauri("cancel_export_cmd").catch(() => {});
    }
  }, []);

  const handleExport = useCallback(async () => {
    if (!filePath || isExportingRef.current) return;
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
    isExportingRef.current = true;
    setIsExporting(true);
    if (cutMode === "exact_frame") {
      setExportProgress({ kind: "cut", completed: 0, total: 100 });
    }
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
          trackIndex: selectedTrackIndex,
        });

        const actualModeKey = cutModeLabelKey(res.mode ?? cutMode);
        const fallbackNote = formatSmartFallbackReason(res.fallback_reason);
        const warningItems = res.warnings ?? [];
        const notes = [fallbackNote, ...warningItems].filter(Boolean).join(" · ");
        setStatusKey("status.exportedCutIn", { ms: res.elapsed_ms.toFixed(0) });
        setStatusTone("idle");
        pushToast({
          variant: warningItems.length > 0 ? "warning" : "success",
          title: t("toast.exportedMode", { mode: t(actualModeKey) }),
          description: notes || undefined,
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
      isExportingRef.current = false;
      setIsExporting(false);
      setExportProgress(null);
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
    selectedTrackIndex,
    formatSmartFallbackReason,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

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
  }, [handleEnqueueBatchFiles, logUiEvent, browserBatchInputRef]);

  const handleStartBatchQueue = useCallback(
    async ({ useAutoThreshold, exportNle }: { useAutoThreshold: boolean; exportNle: boolean }) => {
      if (batchQueueFiles.length === 0 || isExportingRef.current) return;
      if (!isTauriRuntime()) {
        setStatusKey("status.tauriRequiredBatch");
        setStatusTone("idle");
        pushToast({
          variant: "info",
          title: t("status.tauriRequiredBatch"),
        });
        return;
      }

      isExportingRef.current = true;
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
        const queueWarnings = Array.from(
          new Set(res.items.flatMap((item) => item.warnings ?? []))
        );
        const summary = t("batch.summary", {
          ok: res.succeeded,
          skipped: res.skipped,
          failed: res.failed,
        });
        pushToast({
          variant: res.cancelled ? "info" : queueWarnings.length > 0 ? "warning" : "success",
          title: res.cancelled
            ? t("toast.exportCancelled")
            : t("toast.exportedClipsCount", { count: res.succeeded }),
          description: [summary, ...queueWarnings].filter(Boolean).join(" · "),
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
        isExportingRef.current = false;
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
      setStatusTone,
      t,
    ]
  );

  const handleBatchExport = useCallback(async () => {
    if (!filePath || activeSegments.length === 0 || isExportingRef.current) return;

    const modeKey = cutModeLabelKey(cutMode);
    isExportingRef.current = true;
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
          trackIndex: selectedTrackIndex,
        });

        deleteClipDraft(filePath);
        onClearPendingDraft();
        setStatusKey("status.batchExported", {
          count: res.exported_count,
          ms: res.total_elapsed_ms.toFixed(0),
        });
        setStatusTone("idle");
        const batchWarnings = res.warnings ?? [];
        const notes = [formatSmartFallbackReason(res.fallback_reason), ...batchWarnings]
          .filter(Boolean)
          .join(" · ");
        pushToast({
          variant: batchWarnings.length > 0 ? "warning" : "success",
          title: t("toast.exportedClipsCount", { count: res.exported_count }),
          description: notes || undefined,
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
      isExportingRef.current = false;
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
    selectedTrackIndex,
    formatSmartFallbackReason,
    onClearPendingDraft,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

  const handleSeamlessMerge = useCallback(async () => {
    if (!filePath || activeSegments.length === 0 || isExportingRef.current) return;

    const modeKey = cutModeLabelKey(cutMode);
    isExportingRef.current = true;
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
          trackIndex: selectedTrackIndex,
        });

        deleteClipDraft(filePath);
        onClearPendingDraft();
        const actualModeKey = cutModeLabelKey(res.effective_mode ?? cutMode);
        const mergeWarnings = res.warnings ?? [];
        const notes = [formatSmartFallbackReason(res.fallback_reason), ...mergeWarnings]
          .filter(Boolean)
          .join(" · ");
        setStatusKey("status.mergedClipsIn", {
          count: res.merged_segments_count,
          ms: res.total_elapsed_ms.toFixed(0),
        });
        setStatusTone("idle");
        pushToast({
          variant: mergeWarnings.length > 0 ? "warning" : "success",
          title: t("toast.mergedClipsMode", {
            count: res.merged_segments_count,
            mode: t(actualModeKey),
          }),
          description: notes || undefined,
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
      isExportingRef.current = false;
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
    selectedTrackIndex,
    formatSmartFallbackReason,
    onClearPendingDraft,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

  const handleExportNleTimeline = useCallback(async () => {
    if (!filePath || isExportingRef.current) return;
    const segmentsToExport: [number, number][] =
      activeSegments.length > 0 ? activeSegments : [[inPoint ?? 0, outPoint ?? duration]];

    isExportingRef.current = true;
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
          hasAudio: inspectionData?.validation?.has_audio ?? true,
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
      isExportingRef.current = false;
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
    isAudioOnly,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

  const handleCopyChapters = useCallback(async () => {
    const segmentsToUse: [number, number][] =
      activeSegments.length > 0
        ? activeSegments
        : duration > 0
        ? [[inPoint ?? 0, outPoint ?? duration]]
        : [];
    const text =
      transcriptCues && transcriptCues.length > 0
        ? generateTitledChapters(segmentsToUse, transcriptCues)
        : formatYouTubeChapters(segmentsToUse);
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
  }, [
    activeSegments,
    duration,
    inPoint,
    outPoint,
    transcriptCues,
    pushToast,
    setStatusKey,
    setStatusTone,
    t,
  ]);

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
    setStatusTone,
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
          onApplyImportedSegments(imported);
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
  }, [filePath, duration, onApplyImportedSegments, browserCsvInputRef, pushToast, t]);

  const handleExportFrameSnapshot = useCallback(async () => {
    if (!filePath || isExportingRef.current) return;
    const now = playhead.get();
    setStatusKey("status.savingSnapshot", { time: now.toFixed(2) });
    setStatusTone("busy");

    const outputPathOverride = customOutputDir
      ? buildExportFilePath(
          filePath,
          customOutputDir,
          `_snapshot_${now.toFixed(2).replace(".", "_")}s`,
          "auto",
          "jpg"
        )
      : null;

    try {
      if (isTauriRuntime()) {
        const res = await invokeTauri<SnapshotResult>("export_frame_snapshot_cmd", {
          sourcePath: filePath,
          timestampSec: now,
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
  }, [filePath, playhead, customOutputDir, pushToast, setStatusKey, setStatusTone, t]);

  const handleExportAudioOnly = useCallback(
    async (format: string = "m4a") => {
      if (!filePath || isExportingRef.current) return;
      isExportingRef.current = true;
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
        isExportingRef.current = false;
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
      setStatusTone,
      t,
    ]
  );

  return {
    isExporting,
    isExportingRef,
    exportProgress,
    isBatchQueueOpen,
    setIsBatchQueueOpen,
    batchQueueFiles,
    setBatchQueueFiles,
    isBatchQueueRunning,
    batchLiveItems,
    setBatchLiveItems,
    batchQueueResult,
    setBatchQueueResult,
    handleEnqueueBatchFiles,
    handleCancelExport,
    handleExport,
    handleBatchQueueAddFiles,
    handleStartBatchQueue,
    handleBatchExport,
    handleSeamlessMerge,
    handleExportNleTimeline,
    handleCopyChapters,
    handleExportSegmentsCsv,
    handleImportSegmentsCsv,
    handleExportFrameSnapshot,
    handleExportAudioOnly,
  };
}
