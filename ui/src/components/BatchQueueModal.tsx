import React, { useEffect, useState } from "react";
import {
  X,
  FolderPlus,
  Trash2,
  Play,
  FolderOpen,
  CheckCircle2,
  AlertCircle,
  SkipForward,
  Layers,
  Loader2,
  RotateCcw,
} from "lucide-react";
import {
  BatchQueueItemResult,
  BatchQueueResult,
  ContainerFormat,
  CutMode,
  ExportProgressPayload,
} from "../types";
import { cutModeLabelKey } from "../utils/timeline";
import { useI18n } from "../i18n";

interface BatchQueueModalProps {
  isOpen: boolean;
  onClose: () => void;
  files: string[];
  isRunning: boolean;
  progress: ExportProgressPayload | null;
  liveItems?: Record<string, BatchQueueItemResult>;
  result: BatchQueueResult | null;
  cutMode: CutMode;
  containerFormat: ContainerFormat;
  customOutputDir: string | null;
  noiseDb: number;
  isTauri: boolean;
  onAddFiles: () => void;
  onRemoveFile: (idx: number) => void;
  onClearFiles: () => void;
  onSelectOutputDir: () => void;
  onClearOutputDir: () => void;
  onStart: (opts: { useAutoThreshold: boolean; exportNle: boolean }) => void;
  onRetryFailed?: () => void;
  onCancel: () => void;
  onOpenPath?: (path: string) => void;
}

function baseFileName(p: string): string {
  const parts = p.split(/[/\\]/);
  return parts[parts.length - 1] || p;
}

export const BatchQueueModal: React.FC<BatchQueueModalProps> = ({
  isOpen,
  onClose,
  files,
  isRunning,
  progress,
  liveItems = {},
  result,
  cutMode,
  containerFormat,
  customOutputDir,
  noiseDb,
  isTauri,
  onAddFiles,
  onRemoveFile,
  onClearFiles,
  onSelectOutputDir,
  onClearOutputDir,
  onStart,
  onRetryFailed,
  onCancel,
  onOpenPath,
}) => {
  const { t } = useI18n();
  const [mounted, setMounted] = useState(false);
  const [useAutoThreshold, setUseAutoThreshold] = useState(true);
  const [exportNle, setExportNle] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setMounted(false);
      return;
    }

    const raf = requestAnimationFrame(() => setMounted(true));
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isRunning) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, isRunning, onClose]);

  if (!isOpen) return null;

  const resultMap = new Map<string, BatchQueueItemResult>(Object.entries(liveItems));
  for (const item of result?.items ?? []) {
    resultMap.set(item.input_path, item);
  }
  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
      : 0;

  return (
    <div
      data-open={mounted}
      onClick={() => {
        if (!isRunning) onClose();
      }}
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
    >
      <div
        data-open={mounted}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="batch-queue-title"
        className="modal-panel w-full max-w-2xl bg-[#1e2026] border border-white/[0.1] rounded-xl shadow-[0_24px_60px_rgba(0,0,0,0.65)] overflow-hidden flex flex-col max-h-[84vh]"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.07]">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-amber-400" />
            <h2 id="batch-queue-title" className="text-[13px] font-semibold text-[#eceef2]">
              {t("batch.title")}
            </h2>
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#262932] text-[#a1a6b4] border border-white/[0.07] tabular-nums">
              {files.length}
            </span>
          </div>
          <button
            type="button"
            disabled={isRunning}
            onClick={onClose}
            aria-label={t("batch.closeAria")}
            className="p-1 rounded-md text-[#6e7485] hover:text-[#eceef2] hover:bg-white/[0.07] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-4 py-2.5 bg-[#16171b] border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-3 flex-wrap">
            <label
              htmlFor="batch-threshold-mode"
              className="inline-flex items-center gap-1.5 text-[#c9cdd8] cursor-pointer"
            >
              <input
                id="batch-threshold-mode"
                name="batchThresholdMode"
                type="checkbox"
                disabled={isRunning}
                checked={useAutoThreshold}
                onChange={(e) => setUseAutoThreshold(e.target.checked)}
                className="accent-amber-500 cursor-pointer"
              />
              <span>
                {useAutoThreshold
                  ? t("batch.autoThreshold")
                  : t("batch.fixedThreshold", { db: noiseDb })}
              </span>
            </label>

            <label
              htmlFor="batch-nle-checkbox"
              className="inline-flex items-center gap-1.5 text-[#c9cdd8] cursor-pointer"
            >
              <input
                id="batch-nle-checkbox"
                name="batchExportNle"
                type="checkbox"
                disabled={isRunning}
                checked={exportNle}
                onChange={(e) => setExportNle(e.target.checked)}
                className="accent-amber-500 cursor-pointer"
              />
              <span>{t("batch.exportNle")}</span>
            </label>
          </div>

          <div className="flex items-center gap-1.5 text-[10px] font-mono text-[#8d94a5]">
            <span className="px-1.5 py-0.5 rounded bg-[#1e2026] border border-white/[0.07]">
              {t(cutModeLabelKey(cutMode))}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-[#1e2026] border border-white/[0.07]">
              {containerFormat === "auto" ? t("export.original") : `.${containerFormat}`}
            </span>
          </div>
        </div>

        <div className="flex-1 min-h-[210px] overflow-y-auto bg-[#0f1012] p-3 space-y-1.5">
          {files.length === 0 ? (
            <div className="h-full min-h-[180px] flex flex-col items-center justify-center text-center text-xs text-[#6e7485] gap-3">
              <p>{t("batch.empty")}</p>
              <button
                type="button"
                onClick={onAddFiles}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] font-medium text-xs active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
                <span>{t("batch.addFiles")}</span>
              </button>
            </div>
          ) : (
            files.map((file, idx) => {
              const itemRes = resultMap.get(file);
              const name = baseFileName(file);
              const isCurrent =
                isRunning &&
                progress?.kind === "queue" &&
                (progress.current_path
                  ? progress.current_path === file
                  : progress.label === name) &&
                progress.completed <= idx;

              return (
                <div
                  key={`${file}-${idx}`}
                  className="flex items-center justify-between gap-2.5 px-3 py-2 rounded-lg bg-[#16171b] border border-white/[0.06] text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="font-mono text-[10px] text-[#6e7485] w-5 shrink-0 tabular-nums">
                      {idx + 1}.
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[#eceef2] truncate font-medium" title={file}>
                        {name}
                      </div>
                      {itemRes?.error && (
                        <div className="text-[10px] text-red-400 truncate mt-0.5">
                          {itemRes.error}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {isCurrent ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-amber-300">
                        <Loader2 className="w-3 h-3 animate-spin" />
                      </span>
                    ) : itemRes?.status === "done" ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400 tabular-nums">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{t("batch.statusDone", { count: itemRes.segments_count })}</span>
                      </span>
                    ) : itemRes?.status === "skipped" ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-[#a1a6b4]">
                        <SkipForward className="w-3.5 h-3.5" />
                        <span>{t("batch.statusSkipped")}</span>
                      </span>
                    ) : itemRes?.status === "failed" ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-red-400">
                        <AlertCircle className="w-3.5 h-3.5" />
                        <span>{t("batch.statusFailed")}</span>
                      </span>
                    ) : (
                      <span className="text-[11px] text-[#6e7485]">
                        {t("batch.statusPending")}
                      </span>
                    )}

                    {itemRes?.output_path && onOpenPath && (
                      <button
                        type="button"
                        onClick={() => onOpenPath(itemRes.output_path!)}
                        title={t("common.openFolderTitle")}
                        className="p-1 rounded hover:bg-white/[0.08] text-[#a1a6b4] hover:text-[#eceef2] cursor-pointer"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                      </button>
                    )}

                    {!isRunning && (
                      <button
                        type="button"
                        onClick={() => onRemoveFile(idx)}
                        aria-label={t("batch.removeItemAria")}
                        className="p-1 rounded text-[#6e7485] hover:text-red-300 hover:bg-red-500/10 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {(isRunning && progress) && (
          <div className="px-4 py-2 bg-[#16171b] border-t border-white/[0.06] space-y-1">
            <div className="flex items-center justify-between text-[11px] text-[#c9cdd8] tabular-nums">
              <span className="truncate">
                {t("batch.runningProgress", {
                  done: progress.completed,
                  total: progress.total,
                })}
                {progress.label ? ` · ${progress.label}` : ""}
              </span>
              <span className="font-mono text-amber-300">{pct}%</span>
            </div>
            <div className="h-1 w-full rounded-full bg-white/[0.08] overflow-hidden">
              <div
                className="h-full bg-amber-500 transition-[width] duration-200"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )}

        {result && !isRunning && (
          <div className="px-4 py-2 bg-[#16171b] border-t border-white/[0.06] flex items-center justify-between gap-2 text-[11px] text-[#c9cdd8]">
            <span>
              {t("batch.summary", {
                ok: result.succeeded,
                skipped: result.skipped,
                failed: result.failed,
              })}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {result.failed > 0 && onRetryFailed && (
                <button
                  type="button"
                  onClick={onRetryFailed}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-[10px] text-amber-200 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>{t("batch.retryFailed")}</span>
                </button>
              )}
              {result.output_dir && onOpenPath && (
                <button
                  type="button"
                  onClick={() => onOpenPath(result.output_dir)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[10px] text-[#eceef2] cursor-pointer"
                >
                  <FolderOpen className="w-3 h-3 text-amber-400" />
                  <span>{t("common.open")}</span>
                </button>
              )}
            </div>
          </div>
        )}

        <div className="px-4 py-2.5 border-t border-white/[0.07] bg-[#16171b] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              disabled={isRunning}
              onClick={onAddFiles}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] text-[11px] font-medium disabled:opacity-40 active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
            >
              <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
              <span>{t("batch.addFiles")}</span>
            </button>
            {isTauri && (
              <button
                type="button"
                disabled={isRunning}
                onClick={onSelectOutputDir}
                title={customOutputDir ?? t("export.sameAsSourceTitle")}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] border border-white/[0.07] text-[#c9cdd8] text-[11px] max-w-[160px] truncate disabled:opacity-40 cursor-pointer"
              >
                <FolderOpen className="w-3 h-3 shrink-0 text-[#a1a6b4]" />
                <span className="truncate">
                  {customOutputDir ? baseFileName(customOutputDir) : t("export.outputFolder")}
                </span>
              </button>
            )}
            {customOutputDir && !isRunning && (
              <button
                type="button"
                onClick={onClearOutputDir}
                title={t("export.resetTitle")}
                className="px-1.5 py-1 rounded text-[10px] text-[#8d94a5] hover:text-[#eceef2] cursor-pointer"
              >
                {t("export.reset")}
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={isRunning || files.length === 0}
              onClick={onClearFiles}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] text-[11px] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <Trash2 className="w-3 h-3" />
              <span>{t("batch.clear")}</span>
            </button>

            {isRunning ? (
              <button
                type="button"
                onClick={onCancel}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 font-medium text-[11px] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                <span>{t("batch.cancel")}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={files.length === 0}
                onClick={() => onStart({ useAutoThreshold, exportNle })}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-amber-500 hover:bg-amber-400 text-[#0f1012] font-semibold text-[11px] disabled:opacity-40 active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
              >
                <Play className="w-3 h-3 fill-current" />
                <span>{t("batch.start")}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
