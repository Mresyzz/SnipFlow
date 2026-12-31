import React, { useEffect, useRef, useState } from "react";
import {
  Scissors,
  Layers,
  Zap,
  FileCode,
  ListOrdered,
  Music,
  FolderOpen,
  RotateCcw,
  FileText,
} from "lucide-react";
import { ContainerFormat } from "../types";
import { useI18n } from "../i18n";

interface ExportPopoverProps {
  isOpen: boolean;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  isExporting: boolean;
  activeSegmentCount: number;
  selectionDurationSec: number | null;
  containerFormat: ContainerFormat;
  normalizeAudio: boolean;
  customOutputDir: string | null;
  onExportCut: () => void;
  onSeamlessMerge: () => void;
  onBatchExport: () => void;
  onExportNleTimeline: () => void;
  onCopyChapters: () => void;
  onExportSegmentsCsv: () => void;
  onImportSegmentsCsv: () => void;
  onExportAudioOnly: (format?: string) => void;
  onOpenBatchQueue: () => void;
  onOpenTranscript: () => void;
  transcriptCueCount?: number;
  onChangeContainerFormat: (format: ContainerFormat) => void;
  onToggleNormalizeAudio: () => void;
  onSelectOutputDir: () => void;
  onClearOutputDir: () => void;
}

export const ExportPopover: React.FC<ExportPopoverProps> = ({
  isOpen,
  onClose,
  triggerRef,
  disabled,
  isExporting,
  activeSegmentCount,
  selectionDurationSec,
  containerFormat,
  normalizeAudio,
  customOutputDir,
  onExportCut,
  onSeamlessMerge,
  onBatchExport,
  onExportNleTimeline,
  onCopyChapters,
  onExportSegmentsCsv,
  onImportSegmentsCsv,
  onExportAudioOnly,
  onOpenBatchQueue,
  onOpenTranscript,
  transcriptCueCount = 0,
  onChangeContainerFormat,
  onToggleNormalizeAudio,
  onSelectOutputDir,
  onClearOutputDir,
}) => {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);

  const containerOptions: { value: ContainerFormat; label: string }[] = [
    { value: "auto", label: t("export.original") },
    { value: "mp4", label: "MP4" },
    { value: "mkv", label: "MKV" },
    { value: "mov", label: "MOV" },
  ];

  useEffect(() => {
    if (!isOpen) {
      setMounted(false);
      return;
    }

    const raf = requestAnimationFrame(() => setMounted(true));

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        panelRef.current &&
        !panelRef.current.contains(target) &&
        (!triggerRef.current || !triggerRef.current.contains(target))
      ) {
        onClose();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, onClose, triggerRef]);

  if (!isOpen) return null;

  const runAndClose = (fn: () => void) => {
    onClose();
    fn();
  };

  const actionDisabled = disabled || isExporting;

  return (
    <div
      ref={panelRef}
      data-open={mounted}
      role="menu"
      aria-label={t("export.menuAria")}
      className="popover-surface absolute right-0 top-[calc(100%+6px)] z-40 w-[310px] max-h-[calc(100vh-64px)] overflow-y-auto rounded-xl bg-[#1e2026] border border-white/[0.11] shadow-[0_18px_44px_rgba(0,0,0,0.6)] text-xs"
    >
      <div className="p-1.5 space-y-0.5">
        <div className="px-2.5 pt-1 pb-1 text-[10px] font-medium text-[#6e7485]">
          {t("export.actionsHeading")}
        </div>

        <button
          type="button"
          role="menuitem"
          disabled={actionDisabled}
          onClick={() => runAndClose(onExportCut)}
          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-[#eceef2] hover:bg-[#262932] disabled:opacity-40 active:scale-[0.99] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Scissors className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="truncate">{t("export.selectedRange")}</span>
          </span>
          <span className="font-mono text-[10px] text-[#6e7485] tabular-nums shrink-0">
            {selectionDurationSec !== null ? `${selectionDurationSec.toFixed(1)}s` : "Enter"}
          </span>
        </button>

        <button
          type="button"
          role="menuitem"
          disabled={actionDisabled || activeSegmentCount === 0}
          onClick={() => runAndClose(onSeamlessMerge)}
          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-[#eceef2] hover:bg-[#262932] disabled:opacity-40 active:scale-[0.99] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Zap className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            <span className="truncate">{t("export.mergeClips")}</span>
          </span>
          <span className="text-[10px] text-[#6e7485] tabular-nums shrink-0">
            {t("export.clipsSuffix", { count: activeSegmentCount })}
          </span>
        </button>

        <button
          type="button"
          role="menuitem"
          disabled={actionDisabled || activeSegmentCount === 0}
          onClick={() => runAndClose(onBatchExport)}
          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-[#eceef2] hover:bg-[#262932] disabled:opacity-40 active:scale-[0.99] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Layers className="w-3.5 h-3.5 text-[#a1a6b4] shrink-0" />
            <span className="truncate">{t("export.batchClips")}</span>
          </span>
          <span className="text-[10px] text-[#6e7485] shrink-0">{t("export.separate")}</span>
        </button>

        <button
          type="button"
          role="menuitem"
          disabled={isExporting}
          onClick={() => runAndClose(onOpenBatchQueue)}
          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-[#eceef2] hover:bg-[#262932] disabled:opacity-40 active:scale-[0.99] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <span className="flex items-center gap-2 min-w-0">
            <FolderOpen className="w-3.5 h-3.5 text-[#a1a6b4] shrink-0" />
            <span className="truncate">{t("export.batchQueue")}</span>
          </span>
          <span className="text-[10px] text-[#6e7485] shrink-0">{t("export.queueSuffix")}</span>
        </button>

        <button
          type="button"
          role="menuitem"
          disabled={actionDisabled}
          onClick={() => runAndClose(onOpenTranscript)}
          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-[#eceef2] hover:bg-[#262932] disabled:opacity-40 active:scale-[0.99] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <span className="flex items-center gap-2 min-w-0">
            <FileText className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            <span className="truncate">{t("transcript.menuItem")}</span>
          </span>
          <span className="font-mono text-[10px] text-[#6e7485] shrink-0">
            {transcriptCueCount > 0 ? `${transcriptCueCount}` : "SRT/VTT"}
          </span>
        </button>

        <button
          type="button"
          role="menuitem"
          disabled={actionDisabled}
          onClick={() => runAndClose(onExportNleTimeline)}
          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-[#eceef2] hover:bg-[#262932] disabled:opacity-40 active:scale-[0.99] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <span className="flex items-center gap-2 min-w-0">
            <FileCode className="w-3.5 h-3.5 text-[#a1a6b4] shrink-0" />
            <span className="truncate">{t("export.nleTimeline")}</span>
          </span>
          <span className="font-mono text-[10px] text-[#6e7485] shrink-0">.edl / .fcpxml</span>
        </button>

        <div className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[#eceef2]">
          <span className="flex items-center gap-2 min-w-0">
            <ListOrdered className="w-3.5 h-3.5 text-[#a1a6b4] shrink-0" />
            <span className="truncate">{t("export.chaptersAndCsv")}</span>
          </span>
          <div className="inline-flex items-center gap-1 shrink-0">
            <button
              type="button"
              role="menuitem"
              disabled={actionDisabled || activeSegmentCount === 0}
              onClick={() => runAndClose(onCopyChapters)}
              className="px-1.5 py-0.5 rounded bg-[#262932] hover:bg-[#323642] border border-white/[0.08] text-[10px] text-[#d8dce6] hover:text-white disabled:opacity-40 active:scale-[0.96] transition-[transform,background-color,color] duration-150 cursor-pointer disabled:cursor-not-allowed"
            >
              {t("export.copyChapters")}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={actionDisabled || activeSegmentCount === 0}
              onClick={() => runAndClose(onExportSegmentsCsv)}
              className="px-1.5 py-0.5 rounded bg-[#262932] hover:bg-[#323642] border border-white/[0.08] font-mono text-[10px] text-[#d8dce6] hover:text-white disabled:opacity-40 active:scale-[0.96] transition-[transform,background-color,color] duration-150 cursor-pointer disabled:cursor-not-allowed"
            >
              {t("export.exportCsv")}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={actionDisabled}
              onClick={() => runAndClose(onImportSegmentsCsv)}
              className="px-1.5 py-0.5 rounded bg-[#262932] hover:bg-[#323642] border border-white/[0.08] text-[10px] text-[#d8dce6] hover:text-white disabled:opacity-40 active:scale-[0.96] transition-[transform,background-color,color] duration-150 cursor-pointer disabled:cursor-not-allowed"
            >
              {t("export.importCsv")}
            </button>
          </div>
        </div>

        <div className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[#eceef2]">
          <span className="flex items-center gap-2 min-w-0">
            <Music className="w-3.5 h-3.5 text-[#a1a6b4] shrink-0" />
            <span className="truncate">
              {activeSegmentCount > 1
                ? t("export.extractMergedAudio")
                : t("export.extractAudio")}
            </span>
          </span>
          <div className="inline-flex items-center gap-1 shrink-0">
            {(["m4a", "mp3", "wav"] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                role="menuitem"
                disabled={actionDisabled}
                onClick={() => runAndClose(() => onExportAudioOnly(fmt))}
                className="px-1.5 py-0.5 rounded bg-[#262932] hover:bg-[#323642] border border-white/[0.08] font-mono text-[10px] text-[#d8dce6] hover:text-white disabled:opacity-40 active:scale-[0.96] transition-[transform,background-color,color] duration-150 cursor-pointer disabled:cursor-not-allowed"
              >
                .{fmt}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="border-t border-white/[0.07] bg-[#16171b] p-3 space-y-3">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[#a1a6b4]">
              {t("export.containerFormat")}
            </span>
            <span className="text-[10px] text-[#6e7485]">
              {containerFormat === "auto" ? t("export.keepSource") : `.${containerFormat}`}
            </span>
          </div>
          <div className="grid grid-cols-4 gap-1 p-0.5 rounded-lg bg-[#0f1012] border border-white/[0.06]">
            {containerOptions.map((opt) => {
              const selected = containerFormat === opt.value;
              return (
                <button
                  type="button"
                  key={opt.value}
                  onClick={() => onChangeContainerFormat(opt.value)}
                  className={`py-1 rounded-md text-[11px] font-medium active:scale-[0.97] transition-[transform,background-color,color] duration-150 cursor-pointer ${
                    selected
                      ? "bg-[#262932] text-[#eceef2] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                      : "text-[#6e7485] hover:text-[#c9cdd8]"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-[#a1a6b4] truncate">
              {t("export.normalizeAudio")}
            </div>
            <div className="text-[10px] text-[#6e7485] truncate">
              {t("export.normalizeHint")}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={normalizeAudio}
            aria-label={t("export.normalizeAudio")}
            title={t("export.normalizeTitle")}
            onClick={onToggleNormalizeAudio}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
              normalizeAudio
                ? "bg-amber-500 border-amber-400/60"
                : "bg-[#0f1012] border-white/[0.12]"
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full transition-transform duration-150 ${
                normalizeAudio ? "translate-x-4 bg-[#0f1012]" : "translate-x-0.5 bg-[#8d94a5]"
              }`}
            />
          </button>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[#a1a6b4]">
              {t("export.outputFolder")}
            </span>
            {customOutputDir && (
              <button
                type="button"
                onClick={onClearOutputDir}
                className="inline-flex items-center gap-1 text-[10px] text-[#a1a6b4] hover:text-[#eceef2] transition-colors duration-150 cursor-pointer"
                title={t("export.resetTitle")}
              >
                <RotateCcw className="w-2.5 h-2.5" />
                <span>{t("export.reset")}</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <div
              className="flex-1 min-w-0 px-2 py-1 rounded-md bg-[#0f1012] border border-white/[0.06] font-mono text-[10px] text-[#a1a6b4] truncate"
              title={customOutputDir ?? t("export.sameAsSourceTitle")}
            >
              {customOutputDir ?? t("export.sameAsSource")}
            </div>
            <button
              type="button"
              onClick={onSelectOutputDir}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#262932] hover:bg-[#303440] text-[#eceef2] text-[11px] font-medium border border-white/[0.08] active:scale-[0.97] transition-[transform,background-color] duration-150 shrink-0 cursor-pointer"
            >
              <FolderOpen className="w-3 h-3 text-[#a1a6b4]" />
              <span>{t("export.choose")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
