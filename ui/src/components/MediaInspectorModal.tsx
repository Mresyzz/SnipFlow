import React, { useEffect, useRef, useState } from "react";
import { X, Film, Volume2, Layers, CheckCircle2, Copy, Check } from "lucide-react";
import { MediaInspection, AudioVolumeProfile } from "../types";
import { useI18n } from "../i18n";
import { copyTextToClipboard } from "../utils/clipboard";
import { formatBitrate, formatFileSize } from "../utils/timeline";

interface MediaInspectorModalProps {
  isOpen: boolean;
  onClose: () => void;
  inspection: MediaInspection | null;
  volumeProfile: AudioVolumeProfile | null;
  duration: number;
  silenceCount?: number;
  activeClipCount?: number;
  totalKeptSec: number;
  savedSec: number;
}

export const MediaInspectorModal: React.FC<MediaInspectorModalProps> = ({
  isOpen,
  onClose,
  inspection,
  volumeProfile,
  duration,
  silenceCount,
  activeClipCount,
  totalKeptSec,
  savedSec,
}) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [mounted, setMounted] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen || !inspection) {
      setMounted(false);
      return;
    }

    const raf = requestAnimationFrame(() => setMounted(true));

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, inspection, onClose]);

  if (!isOpen || !inspection) return null;

  const validation = inspection.validation;
  const keyframeCount = inspection.keyframes.length;
  const avgGopSec = keyframeCount > 1 ? (duration / keyframeCount).toFixed(2) : "--";
  const savedPercent = duration > 0 ? ((savedSec / duration) * 100).toFixed(1) : "0";
  const fileSizeLabel = formatFileSize(validation?.file_size_bytes);
  const bitrateLabel = formatBitrate(validation?.bit_rate);
  const isAudioOnly = Boolean(validation && !validation.has_video && validation.has_audio);

  const handleCopyPath = async () => {
    if (!inspection.path) return;
    if (!(await copyTextToClipboard(inspection.path))) return;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    setCopied(true);
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  const formatTime = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const s = (sec % 60).toFixed(1);
    return `${mins}m ${s}s`;
  };

  return (
    <div
      data-open={mounted}
      onClick={onClose}
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
    >
      <div
        data-open={mounted}
        onClick={(e) => e.stopPropagation()}
        className="modal-panel w-full max-w-2xl bg-[#1e2026] border border-white/[0.1] rounded-xl shadow-[0_24px_60px_rgba(0,0,0,0.65)] overflow-hidden flex flex-col max-h-[85vh]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="media-info-title"
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.07]">
          <div className="flex items-center gap-2.5">
            <Film className="w-4 h-4 text-[#a1a6b4]" />
            <h2 id="media-info-title" className="text-[13px] font-semibold text-[#eceef2]">
              {t("inspector.title")}
            </h2>
            {validation?.format_name && (
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#262932] text-[#a1a6b4] border border-white/[0.07]">
                {validation.format_name.split(",")[0].toUpperCase()}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("inspector.closeAria")}
            className="text-[#6e7485] hover:text-[#eceef2] p-1 rounded-md hover:bg-white/[0.07] active:scale-[0.95] transition-[transform,color,background-color] duration-150 cursor-pointer"
            title={t("inspector.closeTitle")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto text-xs text-[#c9cdd8]">
          <div className="p-3 rounded-lg bg-[#16171b] border border-white/[0.06] flex items-center justify-between gap-3">
            <div className="truncate min-w-0">
              <div className="text-[10px] font-medium text-[#6e7485] mb-0.5">
                {t("inspector.sourceFile")}
              </div>
              <div
                className="font-mono text-[#eceef2] text-[11px] truncate"
                title={inspection.path}
              >
                {inspection.path}
              </div>
              {(fileSizeLabel || bitrateLabel) && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 mt-1 text-[10px] text-[#8d94a5] font-mono tabular-nums">
                  {fileSizeLabel && (
                    <span>
                      {t("inspector.fileSize")}: {fileSizeLabel}
                    </span>
                  )}
                  {bitrateLabel && (
                    <span>
                      {t("inspector.bitrate")}: {bitrateLabel}
                    </span>
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={handleCopyPath}
              className="inline-flex items-center gap-1 shrink-0 px-2.5 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[11px] text-[#eceef2] active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer"
              title={t("common.copyPathTitle")}
            >
              {copied ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5 text-[#a1a6b4]" />
              )}
              <span>{copied ? t("common.copied") : t("common.copy")}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {!isAudioOnly && (
              <div className="p-4 rounded-lg bg-[#16171b] border border-white/[0.06] space-y-2.5">
                <div className="flex items-center gap-2 text-[#eceef2] font-medium pb-2 border-b border-white/[0.06]">
                  <Film className="w-3.5 h-3.5 text-[#a1a6b4]" />
                  <span>{t("inspector.videoStream")}</span>
                </div>
                <div className="space-y-2 text-[11px] tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-[#6e7485]">{t("inspector.codec")}</span>
                    <span className="font-mono text-[#eceef2] font-medium">
                      {validation?.video_codec?.toUpperCase() || "N/A"}
                    </span>
                  </div>
                  {validation?.video_profile && (
                    <div className="flex justify-between">
                      <span className="text-[#6e7485]">{t("inspector.profile")}</span>
                      <span className="font-mono text-[#d8dce6]">{validation.video_profile}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-[#6e7485]">{t("inspector.resolution")}</span>
                    <span className="font-mono text-[#d8dce6]">
                      {validation?.width && validation?.height
                        ? `${validation.width} × ${validation.height}${
                            validation.rotation ? ` (${validation.rotation}°)` : ""
                          }`
                        : "N/A"}
                    </span>
                  </div>
                  {typeof validation?.fps === "number" && Number.isFinite(validation.fps) && (
                    <div className="flex justify-between">
                      <span className="text-[#6e7485]">{t("inspector.frameRate")}</span>
                      <span className="font-mono text-[#d8dce6]">{validation.fps} fps</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-[#6e7485]">{t("inspector.duration")}</span>
                    <span className="font-mono text-[#d8dce6]">
                      {duration.toFixed(2)}s ({formatTime(duration)})
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#6e7485]">{t("inspector.keyframes")}</span>
                    <span className="font-mono text-[#d8dce6]">{keyframeCount}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#6e7485]">{t("inspector.avgGop")}</span>
                    <span className="font-mono text-[#d8dce6]">~{avgGopSec}s</span>
                  </div>
                </div>
              </div>
            )}

            <div
              className={`p-4 rounded-lg bg-[#16171b] border border-white/[0.06] space-y-2.5 ${
                isAudioOnly ? "md:col-span-2" : ""
              }`}
            >
              <div className="flex items-center gap-2 text-[#eceef2] font-medium pb-2 border-b border-white/[0.06]">
                <Volume2 className="w-3.5 h-3.5 text-[#a1a6b4]" />
                <span>{t("inspector.audioStream")}</span>
              </div>
              <div className="space-y-2 text-[11px] tabular-nums">
                {isAudioOnly && (
                  <div className="flex justify-between">
                    <span className="text-[#6e7485]">{t("inspector.duration")}</span>
                    <span className="font-mono text-[#d8dce6]">
                      {duration.toFixed(2)}s ({formatTime(duration)})
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-[#6e7485]">{t("inspector.codec")}</span>
                  <span className="font-mono text-[#eceef2] font-medium">
                    {validation?.audio_codec?.toUpperCase() || "N/A"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#6e7485]">{t("inspector.tracks")}</span>
                  <span className="font-mono text-[#d8dce6]">{inspection.audio_tracks.length}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#6e7485]">{t("inspector.meanVolume")}</span>
                  <span className="font-mono text-[#d8dce6]">
                    {volumeProfile ? `${volumeProfile.mean_volume_db} dB` : "--"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#6e7485]">{t("inspector.maxVolume")}</span>
                  <span className="font-mono text-[#d8dce6]">
                    {volumeProfile ? `${volumeProfile.max_volume_db} dB` : "--"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#6e7485]">{t("inspector.recThreshold")}</span>
                  <span className="font-mono text-amber-300 font-medium">
                    {volumeProfile ? `${volumeProfile.recommended_silence_db} dB` : "--"}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="p-4 rounded-lg bg-[#16171b] border border-white/[0.06] space-y-3">
            <div className="flex items-center gap-2 text-[#eceef2] font-medium pb-2 border-b border-white/[0.06]">
              <Layers className="w-3.5 h-3.5 text-[#a1a6b4]" />
              <span>{t("inspector.silenceSummary")}</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
              <div className="p-2.5 rounded-md bg-[#0f1012] border border-white/[0.05]">
                <div className="text-[10px] text-[#6e7485]">{t("inspector.silenceGaps")}</div>
                <div className="text-sm font-semibold font-mono tabular-nums text-[#eceef2] mt-1">
                  {silenceCount ?? inspection.silence_intervals.length}
                </div>
              </div>
              <div className="p-2.5 rounded-md bg-[#0f1012] border border-white/[0.05]">
                <div className="text-[10px] text-[#6e7485]">{t("inspector.activeClips")}</div>
                <div className="text-sm font-semibold font-mono tabular-nums text-[#eceef2] mt-1">
                  {activeClipCount ?? inspection.active_segments.length}
                </div>
              </div>
              <div className="p-2.5 rounded-md bg-[#0f1012] border border-white/[0.05]">
                <div className="text-[10px] text-[#6e7485]">{t("inspector.keptTime")}</div>
                <div className="text-sm font-semibold font-mono tabular-nums text-[#eceef2] mt-1">
                  {formatTime(totalKeptSec)}
                </div>
              </div>
              <div className="p-2.5 rounded-md bg-[#0f1012] border border-white/[0.05]">
                <div className="text-[10px] text-[#6e7485]">
                  {t("inspector.savedPercent", { percent: savedPercent })}
                </div>
                <div className="text-sm font-semibold font-mono tabular-nums text-emerald-400 mt-1">
                  -{formatTime(savedSec)}
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-white/[0.07] bg-[#16171b] flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[#a1a6b4] text-[11px]">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
            <span>{isAudioOnly ? t("inspector.audioReadyHint") : t("inspector.readyHint")}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.09] text-[#eceef2] font-medium text-xs active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer"
          >
            {t("inspector.done")}
          </button>
        </div>
      </div>
    </div>
  );
};
