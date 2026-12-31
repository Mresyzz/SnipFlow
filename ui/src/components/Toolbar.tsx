import React from "react";
import {
  Magnet,
  Scissors,
  ZoomIn,
  ZoomOut,
  Disc,
  Sparkles,
  Activity,
  Flame,
  Undo2,
  Redo2,
  RotateCcw,
  ArrowLeftRight,
  SlidersHorizontal,
  Link2,
} from "lucide-react";
import { AudioStreamInfo } from "../types";
import { findNearestKeyframe } from "../hooks/useMagneticSnap";
import { useI18n } from "../i18n";

interface ToolbarProps {
  inPoint: number | null;
  outPoint: number | null;
  keyframes: number[];
  isMagneticSnapEnabled: boolean;
  noiseDb: number;
  minSilenceDuration: number;
  silencePaddingSec: number;
  zoomLevel: number;
  isCalibrating: boolean;
  canMergeNext: boolean;
  silenceCount: number;
  audioTracks: AudioStreamInfo[];
  selectedTrackIndex: number;
  highlightCount: number;
  totalKeptSec: number;
  savedSec: number;
  undoCount: number;
  redoCount: number;
  canResetClips: boolean;
  canInvertClips: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onResetToFullClip: () => void;
  onInvertSegments: () => void;
  onAutoCalibrateNoiseFloor: () => void;
  onSelectTrack: (trackIndex: number) => void;
  onToggleMagneticSnap: () => void;
  onNoiseDbChange: (db: number) => void;
  onMinSilenceDurationChange: (minDur: number) => void;
  onSilencePaddingChange: (paddingSec: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onMarkIn: () => void;
  onMarkOut: () => void;
  onSliceAtPlayhead: () => void;
  onMergeWithNext: () => void;
  onSnapInToKeyframe: () => void;
  onStripSilence: () => void;
  onNextHighlight: () => void;
  onBuildHighlightReel: () => void;
}

const ToolbarComponent: React.FC<ToolbarProps> = ({
  inPoint,
  outPoint,
  keyframes,
  isMagneticSnapEnabled,
  noiseDb,
  minSilenceDuration,
  silencePaddingSec,
  zoomLevel,
  isCalibrating,
  canMergeNext,
  silenceCount,
  audioTracks,
  selectedTrackIndex,
  highlightCount,
  totalKeptSec,
  savedSec,
  undoCount,
  redoCount,
  canResetClips,
  canInvertClips,
  onUndo,
  onRedo,
  onResetToFullClip,
  onInvertSegments,
  onAutoCalibrateNoiseFloor,
  onSelectTrack,
  onToggleMagneticSnap,
  onNoiseDbChange,
  onMinSilenceDurationChange,
  onSilencePaddingChange,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onMarkIn,
  onMarkOut,
  onSliceAtPlayhead,
  onMergeWithNext,
  onSnapInToKeyframe,
  onStripSilence,
  onNextHighlight,
  onBuildHighlightReel,
}) => {
  const { t } = useI18n();
  const formatTrackLabel = (track: AudioStreamInfo) => {
    if (track.title) return track.title;
    const base = t("toolbar.trackFallback", { num: track.track_index + 1 });
    return track.language
      ? `${base} · ${track.language.toUpperCase()} (${track.channels}ch)`
      : `${base} (${track.channels}ch)`;
  };
  const selectionDuration =
    inPoint !== null && outPoint !== null ? Math.max(0, outPoint - inPoint) : null;

  const nearestKf =
    inPoint !== null ? findNearestKeyframe(inPoint, keyframes) : null;
  let driftMs: number | null = null;
  let isKeyframeAligned = false;

  if (inPoint !== null && nearestKf !== null) {
    driftMs = (inPoint - nearestKf) * 1000.0;
    isKeyframeAligned = Math.abs(driftMs) < 18.0;
  }

  const formatSec = (s: number | null) => (s !== null ? `${s.toFixed(2)}s` : "--");
  const formattedDrift =
    driftMs !== null ? `${driftMs > 0 ? "+" : ""}${driftMs.toFixed(0)}ms` : "";
  const sliderPct = Math.max(0, Math.min(100, ((noiseDb - -50) / 35) * 100));

  return (
    <div className="min-h-9 px-2 py-1 bg-[#16171b] border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1.5 text-xs select-none">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onUndo();
          }}
          disabled={undoCount === 0}
          aria-label={t("toolbar.undoAria")}
          title={`${t("toolbar.undoTitle")}${undoCount > 0 ? ` · ${undoCount}` : ""}`}
          className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
        >
          <Undo2 className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onRedo();
          }}
          disabled={redoCount === 0}
          aria-label={t("toolbar.redoAria")}
          title={`${t("toolbar.redoTitle")}${redoCount > 0 ? ` · ${redoCount}` : ""}`}
          className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
        >
          <Redo2 className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onResetToFullClip();
          }}
          disabled={!canResetClips}
          aria-label={t("toolbar.resetClipsAria")}
          title={t("toolbar.resetClipsTitle")}
          className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onInvertSegments();
          }}
          disabled={!canInvertClips}
          aria-label={t("toolbar.invertClipsAria")}
          title={t("toolbar.invertClipsTitle")}
          className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
        >
          <ArrowLeftRight className="w-3.5 h-3.5" />
        </button>

        <div className="h-3.5 w-px bg-white/[0.08]" />

        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onSliceAtPlayhead();
          }}
          className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[#d8dce6] hover:text-white hover:bg-[#262932] whitespace-nowrap active:scale-[0.97] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          title={t("toolbar.splitTitle")}
        >
          <Scissors className="w-3.5 h-3.5 text-[#a1a6b4]" />
          <span>{t("toolbar.split")}</span>
        </button>

        <button
          type="button"
          disabled={!canMergeNext}
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onMergeWithNext();
          }}
          aria-label={t("toolbar.mergeNextAria")}
          title={t("toolbar.mergeNextTitle")}
          className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
        >
          <Link2 className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onToggleMagneticSnap();
          }}
          aria-pressed={isMagneticSnapEnabled}
          className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border whitespace-nowrap active:scale-[0.97] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400/70 cursor-pointer ${
            isMagneticSnapEnabled
              ? "bg-sky-500/15 border-sky-400/35 text-sky-300 font-medium"
              : "bg-transparent border-transparent text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932]"
          }`}
          title={t("toolbar.snapTitle")}
        >
          <Magnet className="w-3.5 h-3.5" />
          <span>{t("toolbar.snap")}</span>
        </button>

        <div className="h-3.5 w-px bg-white/[0.08]" />

        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onMarkIn();
          }}
          className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] border border-white/[0.07] font-mono text-[11px] tabular-nums whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          title={t("toolbar.inTitle")}
        >
          <span className="text-amber-400 font-semibold font-sans">{t("toolbar.inLabel")}</span>
          <span className="text-[#eceef2]">{formatSec(inPoint)}</span>
        </button>

        <button
          type="button"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onMarkOut();
          }}
          className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] border border-white/[0.07] font-mono text-[11px] tabular-nums whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          title={t("toolbar.outTitle")}
        >
          <span className="text-amber-400 font-semibold font-sans">{t("toolbar.outLabel")}</span>
          <span className="text-[#eceef2]">{formatSec(outPoint)}</span>
        </button>

        {selectionDuration !== null && (
          <span className="text-[11px] text-[#a1a6b4] font-mono tabular-nums whitespace-nowrap px-1.5 py-0.5 rounded bg-white/[0.04]">
            {selectionDuration.toFixed(2)}s
          </span>
        )}

        {inPoint !== null && keyframes.length > 0 && driftMs !== null && (
          <button
            type="button"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onSnapInToKeyframe();
            }}
            className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md font-mono text-[10px] border whitespace-nowrap active:scale-[0.97] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
              isKeyframeAligned
                ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-300"
                : "bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/15"
            }`}
            title={
              isKeyframeAligned
                ? t("toolbar.iframeAlignedTitle")
                : t("toolbar.alignTitle", { offset: formattedDrift })
            }
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isKeyframeAligned ? "bg-emerald-400" : "bg-amber-400"
              }`}
            />
            <span>
              {isKeyframeAligned
                ? t("toolbar.iframe")
                : t("toolbar.alignLabel", { offset: formattedDrift })}
            </span>
          </button>
        )}
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        {audioTracks.length > 1 && (
          <div className="inline-flex items-center gap-1 bg-[#1e2026] px-1.5 py-1 rounded-md border border-white/[0.07] text-[11px] text-[#d8dce6]">
            <Disc className="w-3 h-3 text-[#6e7485] shrink-0" />
            <select
              id="audio-track-select"
              name="audioTrack"
              aria-label={t("toolbar.audioTrackAria")}
              title={t("toolbar.audioTrackTitle")}
              value={selectedTrackIndex}
              onChange={(e) => {
                onSelectTrack(Number(e.target.value));
                e.currentTarget.blur();
              }}
              className="bg-transparent text-[#eceef2] text-[11px] focus:outline-none cursor-pointer max-w-[120px]"
            >
              {audioTracks.map((track) => (
                <option key={track.track_index} value={track.track_index} className="bg-[#1e2026]">
                  {formatTrackLabel(track)}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="inline-flex items-center gap-1">
          <SlidersHorizontal className="w-3.5 h-3.5 text-[#6e7485]" />
          <input
            id="silence-threshold"
            name="silenceThreshold"
            type="range"
            min="-50"
            max="-15"
            step="1"
            value={noiseDb}
            onChange={(e) => onNoiseDbChange(Number(e.target.value))}
            onPointerUp={(e) => e.currentTarget.blur()}
            style={{ ["--slider-pct" as string]: `${sliderPct}%` }}
            aria-label={t("toolbar.silenceThresholdAria")}
            title={t("toolbar.silenceThresholdTitle", { db: noiseDb })}
            className="nle-slider w-14"
          />
          <span className="font-mono text-[11px] text-[#d8dce6] w-9 text-right tabular-nums">
            {noiseDb}dB
          </span>

          <select
            id="min-silence-select"
            name="minSilenceDuration"
            aria-label={t("toolbar.minSilenceAria")}
            value={minSilenceDuration}
            onChange={(e) => {
              onMinSilenceDurationChange(Number(e.target.value));
              e.currentTarget.blur();
            }}
            className="bg-[#1e2026] hover:bg-[#262932] text-[#d8dce6] border border-white/[0.07] rounded-md px-1 py-1 text-[11px] font-mono focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 transition-colors duration-150 cursor-pointer"
            title={t("toolbar.minSilenceTitle")}
          >
            <option value={0.3} className="bg-[#1e2026]">0.3s</option>
            <option value={0.5} className="bg-[#1e2026]">0.5s</option>
            <option value={0.8} className="bg-[#1e2026]">0.8s</option>
            <option value={1.2} className="bg-[#1e2026]">1.2s</option>
          </select>

          <select
            id="silence-padding-select"
            name="silencePadding"
            aria-label={t("toolbar.paddingAria")}
            value={silencePaddingSec}
            onChange={(e) => {
              onSilencePaddingChange(Number(e.target.value));
              e.currentTarget.blur();
            }}
            className="bg-[#1e2026] hover:bg-[#262932] text-[#d8dce6] border border-white/[0.07] rounded-md px-1 py-1 text-[11px] font-mono focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 transition-colors duration-150 cursor-pointer"
            title={t("toolbar.paddingTitle")}
          >
            <option value={0.03} className="bg-[#1e2026]">±30ms</option>
            <option value={0.06} className="bg-[#1e2026]">±60ms</option>
            <option value={0.12} className="bg-[#1e2026]">±120ms</option>
            <option value={0.2} className="bg-[#1e2026]">±200ms</option>
          </select>

          <button
            type="button"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onAutoCalibrateNoiseFloor();
            }}
            disabled={isCalibrating}
            className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] text-[#d8dce6] border border-white/[0.07] text-[11px] whitespace-nowrap disabled:opacity-40 active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
            title={t("toolbar.autoTitle")}
          >
            <Activity
              className={`w-3 h-3 ${isCalibrating ? "animate-spin text-amber-400" : "text-[#a1a6b4]"}`}
            />
            <span>{isCalibrating ? t("toolbar.autoBusy") : t("toolbar.auto")}</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onStripSilence();
            }}
            className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] text-[#eceef2] border border-white/[0.07] text-[11px] whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
            title={t("toolbar.stripTitle")}
          >
            <Scissors className="w-3 h-3 text-red-400/90" />
            <span>{t("toolbar.strip")}</span>
            <span className="font-mono text-[10px] text-[#a1a6b4] tabular-nums">
              {silenceCount}
            </span>
          </button>
        </div>

        {highlightCount > 0 && (
          <div className="inline-flex items-center gap-1 pl-1 border-l border-white/[0.08]">
            <button
              type="button"
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                onNextHighlight();
              }}
              className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md hover:bg-[#262932] text-[#d8dce6] text-[11px] whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
              title={t("toolbar.nextHighlightTitle")}
            >
              <Sparkles className="w-3 h-3 text-orange-400" />
              <span className="font-mono tabular-nums">{highlightCount}</span>
            </button>
            <button
              type="button"
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                onBuildHighlightReel();
              }}
              className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-orange-500/15 hover:bg-orange-500/25 border border-orange-400/30 text-orange-300 font-medium text-[11px] whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-orange-400/70 cursor-pointer"
              title={t("toolbar.reelTitle")}
            >
              <Flame className="w-3 h-3" />
              <span>{t("toolbar.reel")}</span>
            </button>
          </div>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <div className="flex items-center gap-1.5 text-[11px] whitespace-nowrap">
          <span className="text-[#6e7485]">
            {t("toolbar.kept")}{" "}
            <strong className="text-[#d8dce6] font-medium font-mono tabular-nums">
              {totalKeptSec.toFixed(1)}s
            </strong>
          </span>
          <span className="text-white/[0.15]">·</span>
          <span className="text-[#6e7485]">
            {t("toolbar.saved")}{" "}
            <strong className="text-emerald-400 font-medium font-mono tabular-nums">
              {savedSec.toFixed(1)}s
            </strong>
          </span>
        </div>

        <div className="h-3.5 w-px bg-white/[0.08]" />

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onZoomOut();
            }}
            disabled={zoomLevel <= 1}
            aria-label={t("toolbar.zoomOutAria")}
            className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
            title={t("toolbar.zoomOutTitle")}
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onResetZoom();
            }}
            title={t("toolbar.zoomResetTitle")}
            className="font-mono text-[11px] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] rounded px-1 py-0.5 min-w-8 text-center tabular-nums transition-colors duration-150 cursor-pointer"
          >
            {zoomLevel}x
          </button>
          <button
            type="button"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onZoomIn();
            }}
            disabled={zoomLevel >= 32}
            aria-label={t("toolbar.zoomInAria")}
            className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
            title={t("toolbar.zoomInTitle")}
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};

export const Toolbar = React.memo(ToolbarComponent);
