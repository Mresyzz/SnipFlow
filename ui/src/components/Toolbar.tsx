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
  SlidersHorizontal,
} from "lucide-react";
import { AudioStreamInfo } from "../types";

interface ToolbarProps {
  inPoint: number | null;
  outPoint: number | null;
  currentTime: number;
  keyframes: number[];
  isMagneticSnapEnabled: boolean;
  noiseDb: number;
  minSilenceDuration: number;
  zoomLevel: number;
  isCalibrating: boolean;
  silenceCount: number;
  audioTracks: AudioStreamInfo[];
  selectedTrackIndex: number;
  highlightCount: number;
  totalKeptSec: number;
  savedSec: number;
  undoCount: number;
  redoCount: number;
  onUndo: () => void;
  onRedo: () => void;
  onAutoCalibrateNoiseFloor: () => void;
  onSelectTrack: (trackIndex: number) => void;
  onToggleMagneticSnap: () => void;
  onNoiseDbChange: (db: number) => void;
  onMinSilenceDurationChange: (minDur: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onMarkIn: () => void;
  onMarkOut: () => void;
  onSliceAtPlayhead: () => void;
  onSnapInToKeyframe: () => void;
  onStripSilence: () => void;
  onNextHighlight: () => void;
  onBuildHighlightReel: () => void;
}

export const Toolbar: React.FC<ToolbarProps> = ({
  inPoint,
  outPoint,
  keyframes,
  isMagneticSnapEnabled,
  noiseDb,
  minSilenceDuration,
  zoomLevel,
  isCalibrating,
  silenceCount,
  audioTracks,
  selectedTrackIndex,
  highlightCount,
  totalKeptSec,
  savedSec,
  undoCount,
  redoCount,
  onUndo,
  onRedo,
  onAutoCalibrateNoiseFloor,
  onSelectTrack,
  onToggleMagneticSnap,
  onNoiseDbChange,
  onMinSilenceDurationChange,
  onZoomIn,
  onZoomOut,
  onMarkIn,
  onMarkOut,
  onSliceAtPlayhead,
  onSnapInToKeyframe,
  onStripSilence,
  onNextHighlight,
  onBuildHighlightReel,
}) => {
  const selectionDuration =
    inPoint !== null && outPoint !== null ? Math.max(0, outPoint - inPoint) : null;

  let nearestKf: number | null = null;
  let driftMs: number | null = null;
  let isKeyframeAligned = false;

  if (inPoint !== null && keyframes.length > 0) {
    let minDiff = Infinity;
    for (const kf of keyframes) {
      const diff = Math.abs(kf - inPoint);
      if (diff < minDiff) {
        minDiff = diff;
        nearestKf = kf;
      }
    }
    if (nearestKf !== null) {
      driftMs = (inPoint - nearestKf) * 1000.0;
      isKeyframeAligned = Math.abs(driftMs) < 18.0;
    }
  }

  const formatSec = (s: number | null) => (s !== null ? `${s.toFixed(2)}s` : "--");

  return (
    <div className="min-h-9 px-2 py-1 bg-[#16171b] border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1.5 text-xs select-none">
      {/* Left Group: History, Split, Snap, In/Out & I-Frame Alignment */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={onUndo}
          disabled={undoCount === 0}
          aria-label="Undo"
          title={`Undo (Ctrl+Z)${undoCount > 0 ? ` · ${undoCount}` : ""}`}
          className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
        >
          <Undo2 className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={onRedo}
          disabled={redoCount === 0}
          aria-label="Redo"
          title={`Redo (Ctrl+Y)${redoCount > 0 ? ` · ${redoCount}` : ""}`}
          className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
        >
          <Redo2 className="w-3.5 h-3.5" />
        </button>

        <div className="h-3.5 w-px bg-white/[0.08]" />

        <button
          type="button"
          onClick={onSliceAtPlayhead}
          className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[#d8dce6] hover:text-white hover:bg-[#262932] active:scale-[0.97] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          title="Split active clip at playhead (X)"
        >
          <Scissors className="w-3.5 h-3.5 text-[#a1a6b4]" />
          <span>Split</span>
        </button>

        <button
          type="button"
          onClick={onToggleMagneticSnap}
          aria-pressed={isMagneticSnapEnabled}
          className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border active:scale-[0.97] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400/70 cursor-pointer ${
            isMagneticSnapEnabled
              ? "bg-sky-500/15 border-sky-400/35 text-sky-300 font-medium"
              : "bg-transparent border-transparent text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932]"
          }`}
          title="Snap scrubbing and trim handles to I-frames"
        >
          <Magnet className="w-3.5 h-3.5" />
          <span>Snap</span>
        </button>

        <div className="h-3.5 w-px bg-white/[0.08]" />

        <button
          type="button"
          onClick={onMarkIn}
          className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] border border-white/[0.07] font-mono text-[11px] tabular-nums active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          title="Set In point at playhead (I)"
        >
          <span className="text-amber-400 font-semibold">IN</span>
          <span className="text-[#eceef2]">{formatSec(inPoint)}</span>
        </button>

        <button
          type="button"
          onClick={onMarkOut}
          className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] border border-white/[0.07] font-mono text-[11px] tabular-nums active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          title="Set Out point at playhead (O)"
        >
          <span className="text-amber-400 font-semibold">OUT</span>
          <span className="text-[#eceef2]">{formatSec(outPoint)}</span>
        </button>

        {selectionDuration !== null && (
          <span className="text-[11px] text-[#6e7485] font-mono tabular-nums">
            {selectionDuration.toFixed(2)}s
          </span>
        )}

        {inPoint !== null && keyframes.length > 0 && driftMs !== null && (
          <button
            type="button"
            onClick={onSnapInToKeyframe}
            className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md font-mono text-[10px] border active:scale-[0.97] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
              isKeyframeAligned
                ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-300"
                : "bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/15"
            }`}
            title={
              isKeyframeAligned
                ? "In point is aligned to a keyframe"
                : `Offset from nearest I-frame: ${driftMs > 0 ? "+" : ""}${driftMs.toFixed(0)}ms. Click to snap`
            }
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isKeyframeAligned ? "bg-emerald-400" : "bg-amber-400"
              }`}
            />
            <span>
              {isKeyframeAligned
                ? "I-FRAME"
                : `ALIGN (${driftMs > 0 ? "+" : ""}${driftMs.toFixed(0)}ms)`}
            </span>
          </button>
        )}
      </div>

      {/* Center Group: Audio Track, Silence Controls & Highlights */}
      <div className="flex items-center gap-1.5 flex-wrap">
        {audioTracks.length > 1 && (
          <div className="inline-flex items-center gap-1 bg-[#1e2026] px-1.5 py-1 rounded-md border border-white/[0.07] text-[11px] text-[#d8dce6]">
            <Disc className="w-3 h-3 text-[#6e7485] shrink-0" />
            <select
              aria-label="Audio track"
              title="Select audio track"
              value={selectedTrackIndex}
              onChange={(e) => onSelectTrack(Number(e.target.value))}
              className="bg-transparent text-[#eceef2] text-[11px] focus:outline-none cursor-pointer max-w-[84px]"
            >
              {audioTracks.map((t) => (
                <option key={t.track_index} value={t.track_index} className="bg-[#1e2026]">
                  {t.title ? t.title : `Track A${t.track_index + 1}`}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="inline-flex items-center gap-1">
          <SlidersHorizontal className="w-3.5 h-3.5 text-[#6e7485]" />
          <input
            id="silence-threshold"
            type="range"
            min="-50"
            max="-15"
            step="1"
            value={noiseDb}
            onChange={(e) => onNoiseDbChange(Number(e.target.value))}
            aria-label="Silence threshold in dB"
            title={`Silence threshold: ${noiseDb} dB`}
            className="nle-slider w-14"
          />
          <span className="font-mono text-[11px] text-[#d8dce6] w-9 text-right tabular-nums">
            {noiseDb}dB
          </span>

          <select
            aria-label="Minimum silence duration"
            value={minSilenceDuration}
            onChange={(e) => onMinSilenceDurationChange(Number(e.target.value))}
            className="bg-[#1e2026] hover:bg-[#262932] text-[#d8dce6] border border-white/[0.07] rounded-md px-1 py-1 text-[11px] font-mono focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 transition-colors duration-150 cursor-pointer"
            title="Minimum pause duration to treat as silence"
          >
            <option value={0.3} className="bg-[#1e2026]">0.3s</option>
            <option value={0.5} className="bg-[#1e2026]">0.5s</option>
            <option value={0.8} className="bg-[#1e2026]">0.8s</option>
            <option value={1.2} className="bg-[#1e2026]">1.2s</option>
          </select>

          <button
            type="button"
            onClick={onAutoCalibrateNoiseFloor}
            disabled={isCalibrating}
            className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] text-[#d8dce6] border border-white/[0.07] text-[11px] disabled:opacity-40 active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
            title="Measure track loudness and suggest silence threshold"
          >
            <Activity
              className={`w-3 h-3 ${isCalibrating ? "animate-spin text-amber-400" : "text-[#a1a6b4]"}`}
            />
            <span>{isCalibrating ? "Auto..." : "Auto"}</span>
          </button>

          <button
            type="button"
            onClick={onStripSilence}
            className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] text-[#eceef2] border border-white/[0.07] text-[11px] active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
            title="Rebuild active clips from detected silence intervals"
          >
            <Scissors className="w-3 h-3 text-red-400/90" />
            <span>Strip</span>
            <span className="font-mono text-[10px] text-[#a1a6b4] tabular-nums">
              {silenceCount}
            </span>
          </button>
        </div>

        {highlightCount > 0 && (
          <div className="inline-flex items-center gap-1 pl-1 border-l border-white/[0.08]">
            <button
              type="button"
              onClick={onNextHighlight}
              className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md hover:bg-[#262932] text-[#d8dce6] text-[11px] active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
              title="Jump to next highlight peak (H)"
            >
              <Sparkles className="w-3 h-3 text-orange-400" />
              <span className="font-mono tabular-nums">{highlightCount}</span>
            </button>
            <button
              type="button"
              onClick={onBuildHighlightReel}
              className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-orange-500/15 hover:bg-orange-500/25 border border-orange-400/30 text-orange-300 font-medium text-[11px] active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-orange-400/70 cursor-pointer"
              title="Create highlight clips around detected peaks (Ctrl+Z to undo)"
            >
              <Flame className="w-3 h-3" />
              <span>Reel</span>
            </button>
          </div>
        )}
      </div>

      {/* Right Group: Duration Summary & Timeline Zoom */}
      <div className="flex items-center gap-1.5">
        <div className="flex items-center gap-1.5 text-[11px]">
          <span className="text-[#6e7485]">
            Kept{" "}
            <strong className="text-[#d8dce6] font-medium font-mono tabular-nums">
              {totalKeptSec.toFixed(1)}s
            </strong>
          </span>
          <span className="text-white/[0.15]">·</span>
          <span className="text-[#6e7485]">
            Saved{" "}
            <strong className="text-emerald-400 font-medium font-mono tabular-nums">
              {savedSec.toFixed(1)}s
            </strong>
          </span>
        </div>

        <div className="h-3.5 w-px bg-white/[0.08]" />

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onZoomOut}
            disabled={zoomLevel <= 1}
            aria-label="Zoom out timeline"
            className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
            title="Zoom out (-)"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="font-mono text-[11px] text-[#a1a6b4] w-7 text-center tabular-nums">
            {zoomLevel}x
          </span>
          <button
            type="button"
            onClick={onZoomIn}
            disabled={zoomLevel >= 16}
            aria-label="Zoom in timeline"
            className="p-1 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] disabled:opacity-30 active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer disabled:cursor-default"
            title="Zoom in (+)"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
