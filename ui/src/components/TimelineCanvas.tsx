import React, { useRef, useEffect, useState, useCallback } from "react";
import { snapToKeyframe } from "../hooks/useMagneticSnap";
import { useI18n } from "../i18n";

interface TimelineCanvasProps {
  duration: number;
  currentTime: number;
  inPoint: number | null;
  outPoint: number | null;
  keyframes: number[];
  silenceIntervals: [number, number][];
  activeSegments?: [number, number][];
  selectedClipIndex?: number | null;
  peakHighlights: number[];
  waveformPeaks: number[];
  noiseDb?: number;
  isMagneticSnapEnabled: boolean;
  zoomLevel: number;
  onSeek: (time: number) => void;
  onChangeInPoint?: (time: number) => void;
  onChangeOutPoint?: (time: number) => void;
  onSelectSegment?: (index: number, start: number, end: number) => void;
  onRemoveSegment?: (index: number) => void;
  onTrimDragStart?: () => void;
  onWheelZoom?: (direction: "in" | "out") => void;
  onDoubleClickTime?: (time: number) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
}

type DragTarget = "playhead" | "in" | "out" | null;

// Four non-overlapping horizontal tracks (total height: 140px)
const RULER_TOP = 0;
const RULER_HEIGHT = 22;
const KF_TOP = RULER_TOP + RULER_HEIGHT;
const KF_HEIGHT = 10;
const WAVE_TOP = KF_TOP + KF_HEIGHT;
const WAVE_HEIGHT = 80;
const WAVE_CENTER_Y = WAVE_TOP + WAVE_HEIGHT / 2;
const WAVE_MAX_AMP = 32;
const CLIP_TOP = WAVE_TOP + WAVE_HEIGHT;
const CLIP_HEIGHT = 28;
const CANVAS_HEIGHT = CLIP_TOP + CLIP_HEIGHT;

const RULER_STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
const MONO_FONT = 'ui-monospace, "Cascadia Mono", Consolas, monospace';

function formatHoverTime(seconds: number): string {
  const safe = Math.max(0, seconds);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.floor((safe % 1) * 100);
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}.${cs
    .toString()
    .padStart(2, "0")}`;
}

function formatRulerTick(seconds: number, subSecond: boolean): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  if (subSecond) {
    const tenths = Math.floor((seconds % 1) * 10);
    return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}.${tenths}`;
  }
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function createSilenceHatchPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  const tile = document.createElement("canvas");
  tile.width = 8;
  tile.height = 8;
  const tctx = tile.getContext("2d");
  if (!tctx) return null;

  tctx.fillStyle = "rgba(239, 68, 68, 0.14)";
  tctx.fillRect(0, 0, 8, 8);

  tctx.strokeStyle = "rgba(239, 68, 68, 0.24)";
  tctx.lineWidth = 1;
  tctx.beginPath();
  tctx.moveTo(-2, 8);
  tctx.lineTo(8, -2);
  tctx.moveTo(2, 12);
  tctx.lineTo(12, 2);
  tctx.stroke();

  return ctx.createPattern(tile, "repeat");
}

export const TimelineCanvas: React.FC<TimelineCanvasProps> = ({
  duration,
  currentTime,
  inPoint,
  outPoint,
  keyframes,
  silenceIntervals,
  activeSegments = [],
  selectedClipIndex = null,
  peakHighlights,
  waveformPeaks,
  noiseDb,
  isMagneticSnapEnabled,
  zoomLevel,
  onSeek,
  onChangeInPoint,
  onChangeOutPoint,
  onSelectSegment,
  onRemoveSegment,
  onTrimDragStart,
  onWheelZoom,
  onDoubleClickTime,
  onDragStart,
  onDragEnd,
}) => {
  const { t: translate } = useI18n();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const silencePatternRef = useRef<CanvasPattern | null>(null);
  const zoomAnchorRef = useRef<{ time: number; viewportOffsetX: number } | null>(null);

  const [dragTarget, setDragTarget] = useState<DragTarget>(null);
  const [hoverTarget, setHoverTarget] = useState<"in" | "out" | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverViewportX, setHoverViewportX] = useState<number | null>(null);
  const [hoverClipIndex, setHoverClipIndex] = useState<number | null>(null);
  const [hoverClipDeleteIndex, setHoverClipDeleteIndex] = useState<number | null>(null);
  const [containerBaseWidth, setContainerBaseWidth] = useState<number>(1000);

  // Observe container width changes accurately
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const updateSize = () => {
      if (scrollContainerRef.current) {
        setContainerBaseWidth(scrollContainerRef.current.clientWidth);
      }
    };
    updateSize();

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateSize);
      observer.observe(container);
      return () => observer.disconnect();
    }

    window.addEventListener("resize", updateSize);
    return () => window.removeEventListener("resize", updateSize);
  }, []);

  const totalWidth = Math.max(containerBaseWidth, Math.round(containerBaseWidth * zoomLevel));
  const safeDuration = duration > 0 ? duration : 1;

  // Keep cursor time anchored horizontally after wheel zoom
  useEffect(() => {
    const anchor = zoomAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!anchor || !container || duration <= 0) return;

    const newAnchorX = (anchor.time / duration) * totalWidth;
    container.scrollLeft = Math.max(0, newAnchorX - anchor.viewportOffsetX);
    zoomAnchorRef.current = null;
  }, [zoomLevel, totalWidth, duration]);

  // Native non-passive wheel listener for smooth zoom & horizontal scroll
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleNativeWheel = (e: WheelEvent) => {
      if (!onWheelZoom) return;

      const isPinchOrCtrl = e.ctrlKey || e.metaKey;
      const isVerticalDominant = Math.abs(e.deltaY) >= Math.abs(e.deltaX);

      if (e.shiftKey && !isPinchOrCtrl && Math.abs(e.deltaY) > 0) {
        e.preventDefault();
        container.scrollLeft += e.deltaY;
        return;
      }

      if (isPinchOrCtrl || isVerticalDominant) {
        if (Math.abs(e.deltaY) < 1) return;
        e.preventDefault();

        const rect = container.getBoundingClientRect();
        const viewportOffsetX = e.clientX - rect.left;
        const contentX = viewportOffsetX + container.scrollLeft;
        const anchorTime = Math.max(
          0,
          Math.min(safeDuration, (contentX / totalWidth) * safeDuration)
        );
        zoomAnchorRef.current = { time: anchorTime, viewportOffsetX };

        onWheelZoom(e.deltaY < 0 ? "in" : "out");
      }
    };

    container.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => container.removeEventListener("wheel", handleNativeWheel);
  }, [onWheelZoom, safeDuration, totalWidth]);

  // Auto-scroll viewport to follow playhead when zoomed in
  useEffect(() => {
    if (zoomLevel > 1 && scrollContainerRef.current && duration > 0) {
      const container = scrollContainerRef.current;
      const playheadX = (currentTime / duration) * totalWidth;
      const scrollLeft = container.scrollLeft;
      const visibleWidth = container.clientWidth;

      if (playheadX < scrollLeft + 36 || playheadX > scrollLeft + visibleWidth - 36) {
        container.scrollTo({
          left: Math.max(0, playheadX - visibleWidth / 2),
          behavior: dragTarget !== null ? "auto" : "smooth",
        });
      }
    }
  }, [currentTime, zoomLevel, duration, totalWidth, dragTarget]);

  const calculateTargetTime = useCallback(
    (clientX: number, rect: DOMRect) => {
      const offsetX = Math.max(0, Math.min(clientX - rect.left, rect.width));
      const rawTime = (offsetX / rect.width) * safeDuration;
      return isMagneticSnapEnabled ? snapToKeyframe(rawTime, keyframes, 0.25 / zoomLevel) : rawTime;
    },
    [safeDuration, isMagneticSnapEnabled, keyframes, zoomLevel]
  );

  // Hit-test clips in the bottom clip track
  const hitTestClipTrack = useCallback(
    (offsetX: number, offsetY: number, width: number) => {
      if (offsetY < CLIP_TOP || offsetY > CANVAS_HEIGHT) {
        return { clipIndex: null as number | null, isDelete: false };
      }

      for (let idx = 0; idx < activeSegments.length; idx++) {
        const [s, e] = activeSegments[idx];
        const x0 = (s / safeDuration) * width;
        const x1 = (e / safeDuration) * width;
        const segW = Math.max(4, x1 - x0 - 1);

        if (offsetX >= x0 && offsetX <= x0 + segW) {
          const canShowDelete = segW >= 40 && (idx === hoverClipIndex || idx === selectedClipIndex);
          const deleteCenterX = x0 + segW - 10;
          const deleteCenterY = CLIP_TOP + CLIP_HEIGHT / 2;
          const isDelete =
            canShowDelete &&
            Math.abs(offsetX - deleteCenterX) <= 8 &&
            Math.abs(offsetY - deleteCenterY) <= 8;
          return { clipIndex: idx, isDelete };
        }
      }

      return { clipIndex: null as number | null, isDelete: false };
    },
    [activeSegments, safeDuration, hoverClipIndex, selectedClipIndex]
  );

  // Main 4-track Canvas renderer
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = window.devicePixelRatio || 1;
    const width = totalWidth;
    const height = CANVAS_HEIGHT;
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);

    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const timeToX = (t: number) => (t / safeDuration) * width;

    // ------------------------------------------------------------------
    // Track backgrounds
    // ------------------------------------------------------------------
    ctx.fillStyle = "#16171b";
    ctx.fillRect(0, RULER_TOP, width, RULER_HEIGHT);

    ctx.fillStyle = "#121318";
    ctx.fillRect(0, KF_TOP, width, KF_HEIGHT);

    ctx.fillStyle = "#0f1012";
    ctx.fillRect(0, WAVE_TOP, width, WAVE_HEIGHT);

    ctx.fillStyle = "#131418";
    ctx.fillRect(0, CLIP_TOP, width, CLIP_HEIGHT);

    // Subtle track dividers
    ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, KF_TOP + 0.5);
    ctx.lineTo(width, KF_TOP + 0.5);
    ctx.moveTo(0, WAVE_TOP + 0.5);
    ctx.lineTo(width, WAVE_TOP + 0.5);
    ctx.moveTo(0, CLIP_TOP + 0.5);
    ctx.lineTo(width, CLIP_TOP + 0.5);
    ctx.stroke();

    // Center axis hairline inside waveform track
    ctx.strokeStyle = "rgba(255, 255, 255, 0.04)";
    ctx.beginPath();
    ctx.moveTo(0, WAVE_CENTER_Y + 0.5);
    ctx.lineTo(width, WAVE_CENTER_Y + 0.5);
    ctx.stroke();

    // ------------------------------------------------------------------
    // Layer 1: Timecode Ruler (0..22px)
    // ------------------------------------------------------------------
    const majorStep =
      RULER_STEPS.find((step) => (step / safeDuration) * width >= 72) ??
      RULER_STEPS[RULER_STEPS.length - 1];
    const minorStep = majorStep / 4;
    const useSubSecond = majorStep < 1;

    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.lineWidth = 1;
    for (let t = 0; t <= safeDuration + minorStep * 0.5; t += minorStep) {
      const x = Math.round(timeToX(t)) + 0.5;
      if (x > width) break;
      ctx.beginPath();
      ctx.moveTo(x, RULER_HEIGHT - 3);
      ctx.lineTo(x, RULER_HEIGHT);
      ctx.stroke();
    }

    ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
    ctx.fillStyle = "#7a8091";
    ctx.font = `500 9px ${MONO_FONT}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";

    for (let t = 0; t <= safeDuration + 1e-6; t += majorStep) {
      const x = Math.round(timeToX(t)) + 0.5;
      if (x > width) break;
      ctx.beginPath();
      ctx.moveTo(x, RULER_HEIGHT - 7);
      ctx.lineTo(x, RULER_HEIGHT);
      ctx.stroke();

      if (x < width - 28) {
        ctx.fillText(formatRulerTick(t, useSubSecond), x + 4, 4);
      }
    }

    // ------------------------------------------------------------------
    // Layer 2: Dedicated I-Frame Keyframe Track (22..32px)
    // ------------------------------------------------------------------
    ctx.fillStyle = "rgba(56, 189, 248, 0.72)";
    let lastKfPx = -10;
    for (const kf of keyframes) {
      const x = timeToX(kf);
      if (Math.abs(x - lastKfPx) < 1.8) continue;
      lastKfPx = x;
      ctx.fillRect(Math.round(x), KF_TOP + 2, 1, KF_HEIGHT - 4);
    }

    // ------------------------------------------------------------------
    // Layer 3: Waveform & Trim Track (32..112px)
    // ------------------------------------------------------------------
    // 3a. Silence intervals with translucent crimson fill + 45deg hatch
    if (silenceIntervals.length > 0) {
      if (!silencePatternRef.current) {
        silencePatternRef.current = createSilenceHatchPattern(ctx);
      }
      ctx.fillStyle = silencePatternRef.current ?? "rgba(239, 68, 68, 0.16)";
      for (const [start, end] of silenceIntervals) {
        const x0 = timeToX(start);
        const x1 = timeToX(end);
        const w = Math.max(2, x1 - x0);
        ctx.fillRect(x0, WAVE_TOP + 1, w, WAVE_HEIGHT - 2);
      }
    }

    // 3b. High-density waveform bars with semantic color hierarchy
    if (waveformPeaks.length > 0) {
      const binCount = waveformPeaks.length;
      const targetBars = Math.min(binCount, Math.max(260, Math.floor(width / 2.2)));
      const step = binCount / targetBars;
      const barWidth = width / targetBars;

      const selStart = inPoint !== null && outPoint !== null ? Math.min(inPoint, outPoint) : -1;
      const selEnd = inPoint !== null && outPoint !== null ? Math.max(inPoint, outPoint) : -1;

      for (let i = 0; i < targetBars; i++) {
        const startBin = Math.floor(i * step);
        const endBin = Math.max(startBin + 1, Math.min(binCount, Math.floor((i + 1) * step)));
        let localPeak = 0;
        for (let b = startBin; b < endBin; b++) {
          if (waveformPeaks[b] > localPeak) localPeak = waveformPeaks[b];
        }

        const barTime = ((i + 0.5) / targetBars) * safeDuration;
        const inSelection = selStart >= 0 && barTime >= selStart && barTime <= selEnd;
        const inActiveClip = activeSegments.some(([s, e]) => barTime >= s && barTime <= e);

        ctx.fillStyle = inSelection
          ? "#e2e8f0"
          : inActiveClip
          ? "#60a5fa"
          : "#334155";

        const bx = i * barWidth;
        const barHeight = Math.max(2, localPeak * WAVE_MAX_AMP * 2);
        ctx.fillRect(
          bx,
          WAVE_CENTER_Y - barHeight / 2,
          Math.max(1, barWidth - 0.8),
          barHeight
        );
      }
    }

    // 3c. Silence threshold reference dashed lines (tracks noiseDb live)
    if (waveformPeaks.length > 0 && typeof noiseDb === "number") {
      const dbClamped = Math.max(-60, Math.min(-10, noiseDb));
      const thresholdNorm = Math.pow(10, (dbClamped + 45) / 35);
      const threshYOffset = Math.min(WAVE_MAX_AMP - 3, Math.max(4, thresholdNorm * WAVE_MAX_AMP));

      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = "rgba(248, 113, 113, 0.42)";
      ctx.lineWidth = 1;

      const topY = Math.round(WAVE_CENTER_Y - threshYOffset) + 0.5;
      const botY = Math.round(WAVE_CENTER_Y + threshYOffset) + 0.5;

      ctx.beginPath();
      ctx.moveTo(0, topY);
      ctx.lineTo(width, topY);
      ctx.moveTo(0, botY);
      ctx.lineTo(width, botY);
      ctx.stroke();
      ctx.restore();
    }

    // 3d. Peak highlight diamond markers
    if (peakHighlights.length > 0) {
      for (const peak of peakHighlights) {
        const x = timeToX(peak);

        ctx.strokeStyle = "rgba(251, 146, 60, 0.32)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP + 10);
        ctx.lineTo(x, WAVE_TOP + WAVE_HEIGHT - 2);
        ctx.stroke();

        ctx.fillStyle = "#fb923c";
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP + 3);
        ctx.lineTo(x + 3.5, WAVE_TOP + 7);
        ctx.lineTo(x, WAVE_TOP + 11);
        ctx.lineTo(x - 3.5, WAVE_TOP + 7);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 3e. Amber In/Out Trim Selection Box & [ ] Handles (waveform track only)
    if (inPoint !== null && outPoint !== null) {
      const rawInX = timeToX(inPoint);
      const rawOutX = timeToX(outPoint);
      const xIn = Math.min(rawInX, rawOutX);
      const xOut = Math.max(rawInX, rawOutX);
      const selW = Math.max(1, xOut - xIn);

      // Subtle dimming outside active trim selection
      ctx.fillStyle = "rgba(0, 0, 0, 0.34)";
      if (xIn > 0) ctx.fillRect(0, WAVE_TOP, xIn, WAVE_HEIGHT);
      if (xOut < width) ctx.fillRect(xOut, WAVE_TOP, width - xOut, WAVE_HEIGHT);

      // Amber top & bottom selection rails
      ctx.fillStyle = "#f59e0b";
      ctx.fillRect(xIn, WAVE_TOP, selW, 2);
      ctx.fillRect(xIn, WAVE_TOP + WAVE_HEIGHT - 2, selW, 2);

      // Left [ handle
      const inHot = hoverTarget === "in" || dragTarget === "in";
      ctx.fillStyle = inHot ? "#fbbf24" : "#f59e0b";
      ctx.fillRect(xIn - 1, WAVE_TOP, 3, WAVE_HEIGHT);
      ctx.fillRect(xIn, WAVE_TOP, 8, 2.5);
      ctx.fillRect(xIn, WAVE_TOP + WAVE_HEIGHT - 2.5, 8, 2.5);
      drawRoundedRect(ctx, xIn - 4, WAVE_CENTER_Y - 12, 8, 24, 2.5);
      ctx.fill();
      ctx.fillStyle = "#0f1012";
      ctx.fillRect(xIn - 0.75, WAVE_CENTER_Y - 5, 1.5, 10);

      // Right ] handle
      const outHot = hoverTarget === "out" || dragTarget === "out";
      ctx.fillStyle = outHot ? "#fbbf24" : "#f59e0b";
      ctx.fillRect(xOut - 2, WAVE_TOP, 3, WAVE_HEIGHT);
      ctx.fillRect(xOut - 8, WAVE_TOP, 8, 2.5);
      ctx.fillRect(xOut - 8, WAVE_TOP + WAVE_HEIGHT - 2.5, 8, 2.5);
      drawRoundedRect(ctx, xOut - 4, WAVE_CENTER_Y - 12, 8, 24, 2.5);
      ctx.fill();
      ctx.fillStyle = "#0f1012";
      ctx.fillRect(xOut - 0.75, WAVE_CENTER_Y - 5, 1.5, 10);
    }

    // ------------------------------------------------------------------
    // Layer 4: Dedicated Clip Track (112..140px)
    // ------------------------------------------------------------------
    const clipY = CLIP_TOP + 4;
    const clipH = CLIP_HEIGHT - 8;

    for (let idx = 0; idx < activeSegments.length; idx++) {
      const [s, e] = activeSegments[idx];
      const x0 = timeToX(s);
      const x1 = timeToX(e);
      const segW = Math.max(3, x1 - x0 - 1);
      const isSelected = selectedClipIndex === idx;
      const isHovered = hoverClipIndex === idx;

      drawRoundedRect(ctx, x0 + 0.5, clipY + 0.5, Math.max(2, segW - 1), clipH - 1, 4);
      ctx.fillStyle = isSelected
        ? "rgba(245, 158, 11, 0.22)"
        : isHovered
        ? "rgba(96, 165, 250, 0.22)"
        : "rgba(96, 165, 250, 0.12)";
      ctx.fill();

      ctx.strokeStyle = isSelected
        ? "#f59e0b"
        : isHovered
        ? "rgba(147, 197, 253, 0.6)"
        : "rgba(96, 165, 250, 0.3)";
      ctx.lineWidth = 1;
      ctx.stroke();

      // Label inside clip block
      const showDeleteBtn = segW >= 40 && (isSelected || isHovered);
      const textRightPad = showDeleteBtn ? 22 : 5;

      if (segW >= 22) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 + 3, clipY, Math.max(0, segW - textRightPad - 3), clipH);
        ctx.clip();

        ctx.fillStyle = isSelected ? "#fef3c7" : "#d8dce6";
        ctx.font = `${isSelected ? "600" : "500"} 10px ${MONO_FONT}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";

        const dur = Math.max(0, e - s);
        const label = segW >= 82 ? `#${idx + 1} · ${dur.toFixed(1)}s` : `#${idx + 1}`;
        ctx.fillText(label, x0 + 6, clipY + clipH / 2 + 0.5);
        ctx.restore();
      }

      // Close (x) hotspot on right side of selected/hovered clip
      if (showDeleteBtn) {
        const cx = x0 + segW - 10;
        const cy = clipY + clipH / 2;
        const deleteHot = hoverClipDeleteIndex === idx;

        if (deleteHot) {
          ctx.fillStyle = "rgba(239, 68, 68, 0.28)";
          ctx.beginPath();
          ctx.arc(cx, cy, 6.5, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.strokeStyle = deleteHot
          ? "#fca5a5"
          : isSelected
          ? "rgba(254, 243, 199, 0.8)"
          : "rgba(216, 220, 230, 0.7)";
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(cx - 2.6, cy - 2.6);
        ctx.lineTo(cx + 2.6, cy + 2.6);
        ctx.moveTo(cx + 2.6, cy - 2.6);
        ctx.lineTo(cx - 2.6, cy + 2.6);
        ctx.stroke();
      }
    }

    // ------------------------------------------------------------------
    // Hover crosshair guide
    // ------------------------------------------------------------------
    if (hoverTime !== null) {
      const hx = Math.round(timeToX(hoverTime)) + 0.5;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, CLIP_TOP);
      ctx.stroke();
    }

    // ------------------------------------------------------------------
    // High-contrast Playhead Needle & Top Handle
    // ------------------------------------------------------------------
    const px = timeToX(currentTime);

    ctx.save();
    ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(px, 8);
    ctx.lineTo(px, height);
    ctx.stroke();

    ctx.strokeStyle = "#fafafa";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 8);
    ctx.lineTo(px, height);
    ctx.stroke();

    // Pentagon top grip cap
    ctx.fillStyle = "#fafafa";
    ctx.beginPath();
    ctx.moveTo(px - 5, 0);
    ctx.lineTo(px + 5, 0);
    ctx.lineTo(px + 5, 6);
    ctx.lineTo(px, 11);
    ctx.lineTo(px - 5, 6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }, [
    duration,
    safeDuration,
    currentTime,
    inPoint,
    outPoint,
    keyframes,
    silenceIntervals,
    activeSegments,
    selectedClipIndex,
    peakHighlights,
    waveformPeaks,
    noiseDb,
    hoverTime,
    hoverTarget,
    hoverClipIndex,
    hoverClipDeleteIndex,
    dragTarget,
    zoomLevel,
    totalWidth,
  ]);

  const detectTrimTarget = (clientX: number, rect: DOMRect): "in" | "out" | "playhead" => {
    const offsetX = clientX - rect.left;
    if (inPoint !== null) {
      const xIn = (inPoint / safeDuration) * rect.width;
      if (Math.abs(offsetX - xIn) <= 8) return "in";
    }
    if (outPoint !== null) {
      const xOut = (outPoint / safeDuration) * rect.width;
      if (Math.abs(offsetX - xOut) <= 8) return "out";
    }
    return "playhead";
  };

  const applyDragAction = (mode: DragTarget, targetTime: number) => {
    if (mode === "in" && onChangeInPoint) {
      const maxIn = outPoint !== null ? Math.max(0, outPoint - 0.1) : duration;
      const clamped = Math.min(targetTime, maxIn);
      onChangeInPoint(clamped);
      onSeek(clamped);
    } else if (mode === "out" && onChangeOutPoint) {
      const minOut = inPoint !== null ? Math.min(duration, inPoint + 0.1) : 0;
      const clamped = Math.max(targetTime, minOut);
      onChangeOutPoint(clamped);
      onSeek(clamped);
    } else {
      onSeek(targetTime);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;

    // Single-click clip track interaction
    if (offsetY >= CLIP_TOP) {
      const hitClip = hitTestClipTrack(offsetX, offsetY, rect.width);
      if (hitClip.clipIndex !== null) {
        if (hitClip.isDelete && onRemoveSegment) {
          onRemoveSegment(hitClip.clipIndex);
          return;
        }
        if (onSelectSegment) {
          const [s, end] = activeSegments[hitClip.clipIndex];
          onSelectSegment(hitClip.clipIndex, s, end);
          return;
        }
      }
    }

    const hit =
      offsetY >= KF_TOP && offsetY < CLIP_TOP
        ? detectTrimTarget(e.clientX, rect)
        : "playhead";

    setDragTarget(hit);
    if ((hit === "in" || hit === "out") && onTrimDragStart) {
      onTrimDragStart();
    }
    if (onDragStart) onDragStart();

    e.currentTarget.setPointerCapture(e.pointerId);
    const targetTime = calculateTargetTime(e.clientX, rect);
    applyDragAction(hit, targetTime);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;
    const targetTime = calculateTargetTime(e.clientX, rect);
    setHoverTime(targetTime);

    const containerRect = scrollContainerRef.current?.getBoundingClientRect();
    if (containerRect) {
      setHoverViewportX(e.clientX - containerRect.left);
    }

    if (dragTarget !== null) {
      applyDragAction(dragTarget, targetTime);
      return;
    }

    if (offsetY >= CLIP_TOP) {
      const hitClip = hitTestClipTrack(offsetX, offsetY, rect.width);
      setHoverClipIndex(hitClip.clipIndex);
      setHoverClipDeleteIndex(hitClip.isDelete ? hitClip.clipIndex : null);
      setHoverTarget(null);
    } else {
      setHoverClipIndex(null);
      setHoverClipDeleteIndex(null);
      if (offsetY >= KF_TOP) {
        const hit = detectTrimTarget(e.clientX, rect);
        setHoverTarget(hit === "in" || hit === "out" ? hit : null);
      } else {
        setHoverTarget(null);
      }
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragTarget !== null) {
      setDragTarget(null);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (onDragEnd) onDragEnd();
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;

    if (offsetY >= CLIP_TOP && onRemoveSegment) {
      const hitClip = hitTestClipTrack(offsetX, offsetY, rect.width);
      if (hitClip.clipIndex !== null) {
        e.preventDefault();
        onRemoveSegment(hitClip.clipIndex);
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onDoubleClickTime) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const offsetY = e.clientY - rect.top;
    if (offsetY >= CLIP_TOP) return;
    const targetTime = calculateTargetTime(e.clientX, rect);
    onDoubleClickTime(targetTime);
  };

  const cursorClass =
    hoverTarget !== null || dragTarget === "in" || dragTarget === "out"
      ? "cursor-ew-resize"
      : hoverClipIndex !== null
      ? "cursor-pointer"
      : "cursor-crosshair";

  const clampedTooltipX =
    hoverViewportX !== null
      ? Math.max(46, Math.min(containerBaseWidth - 46, hoverViewportX))
      : null;

  return (
    <div className="relative w-full bg-[#0f1012] select-none">
      {/* Sticky threshold dB badge on visible right edge of waveform track */}
      {waveformPeaks.length > 0 && typeof noiseDb === "number" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-2 top-[35px] z-10 px-1.5 py-0.5 rounded bg-[#0f1012]/80 border border-red-400/20 font-mono text-[9px] text-red-300/80 tabular-nums"
        >
          {noiseDb} dB
        </div>
      )}

      {/* Floating hover time tooltip aligned inside the top ruler */}
      {hoverTime !== null && clampedTooltipX !== null && (
        <div
          aria-hidden="true"
          style={{ left: `${clampedTooltipX}px` }}
          className="pointer-events-none absolute top-[2px] z-20 -translate-x-1/2 px-1.5 py-0.5 rounded bg-[#1e2026]/95 border border-white/[0.14] shadow-md font-mono text-[10px] leading-tight text-[#eceef2] tabular-nums whitespace-nowrap"
        >
          {hoverClipIndex !== null ? `#${hoverClipIndex + 1} · ` : ""}
          {formatHoverTime(hoverTime)}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="w-full overflow-x-auto overflow-y-hidden"
        title={translate("timeline.title")}
      >
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onContextMenu={handleContextMenu}
          onDoubleClick={handleDoubleClick}
          onPointerLeave={() => {
            setHoverTime(null);
            setHoverViewportX(null);
            setHoverTarget(null);
            setHoverClipIndex(null);
            setHoverClipDeleteIndex(null);
          }}
          className={`block ${cursorClass}`}
        />
      </div>
    </div>
  );
};
