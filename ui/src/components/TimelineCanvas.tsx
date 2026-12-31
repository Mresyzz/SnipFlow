import React, { useRef, useEffect, useState, useCallback, useMemo } from "react";
import { snapToKeyframe } from "../hooks/useMagneticSnap";
import { computeRemovedGaps } from "../utils/timeline";
import type { PlayheadStore } from "../utils/playheadStore";
import { useI18n } from "../i18n";

interface TimelineCanvasProps {
  duration: number;
  playhead: PlayheadStore;
  inPoint: number | null;
  outPoint: number | null;
  minTrimBound?: number;
  maxTrimBound?: number;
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
  onRestoreGap?: (start: number, end: number) => void;
  onTrimDragStart?: () => void;
  onWheelZoom?: (direction: "in" | "out") => void;
  onDoubleClickTime?: (time: number) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
}

type DragTarget = "playhead" | "in" | "out" | null;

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

const RULER_STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const MONO_FONT = 'ui-monospace, "Cascadia Mono", Consolas, monospace';

function formatHoverTime(seconds: number, showHours: boolean = false): string {
  const safe = Math.max(0, seconds);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.floor((safe % 1) * 100);
  if (showHours || hours > 0) {
    return `${hours.toString().padStart(2, "0")}:${mins.toString().padStart(2, "0")}:${secs
      .toString()
      .padStart(2, "0")}.${cs.toString().padStart(2, "0")}`;
  }
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}.${cs
    .toString()
    .padStart(2, "0")}`;
}

function formatRulerTick(seconds: number, subSecond: boolean, showHours: boolean = false): string {
  const safe = Math.max(0, seconds);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  if (showHours || hours > 0) {
    const base = `${hours.toString().padStart(2, "0")}:${mins
      .toString()
      .padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
    if (subSecond) {
      const tenths = Math.floor((safe % 1) * 10);
      return `${base}.${tenths}`;
    }
    return base;
  }
  if (subSecond) {
    const tenths = Math.floor((safe % 1) * 10);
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

const TimelineCanvasComponent: React.FC<TimelineCanvasProps> = ({
  duration,
  playhead,
  inPoint,
  outPoint,
  minTrimBound,
  maxTrimBound,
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
  onRestoreGap,
  onTrimDragStart,
  onWheelZoom,
  onDoubleClickTime,
  onDragStart,
  onDragEnd,
}) => {
  const { t: translate } = useI18n();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const silencePatternRef = useRef<CanvasPattern | null>(null);
  const zoomAnchorRef = useRef<{ time: number; viewportOffsetX: number } | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const hoverTimeRef = useRef<number | null>(null);
  const dragTargetRef = useRef<DragTarget>(null);

  const [dragTarget, setDragTarget] = useState<DragTarget>(null);
  const [hoverTarget, setHoverTarget] = useState<"in" | "out" | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverViewportX, setHoverViewportX] = useState<number | null>(null);
  const [hoverClipIndex, setHoverClipIndex] = useState<number | null>(null);
  const [hoverClipDeleteIndex, setHoverClipDeleteIndex] = useState<number | null>(null);
  const [hoverGapIndex, setHoverGapIndex] = useState<number | null>(null);
  const [containerBaseWidth, setContainerBaseWidth] = useState<number>(1000);
  const [scrollLeft, setScrollLeft] = useState<number>(0);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const updateSize = () => {
      if (scrollContainerRef.current) {
        setContainerBaseWidth(Math.max(1, scrollContainerRef.current.clientWidth));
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

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const viewportWidth = Math.max(1, containerBaseWidth);
  const totalWidth = Math.max(viewportWidth, Math.round(viewportWidth * zoomLevel));
  const safeDuration = duration > 0 ? duration : 1;
  const removedGaps = useMemo(
    () => (duration > 0 ? computeRemovedGaps(activeSegments, duration, 0.15) : []),
    [activeSegments, duration]
  );

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollContainerRef.current;
      if (el) {
        setScrollLeft(el.scrollLeft);
      }
    });
  }, []);

  useEffect(() => {
    const anchor = zoomAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!container) return;

    if (anchor && duration > 0) {
      const newAnchorX = (anchor.time / duration) * totalWidth;
      const nextScroll = Math.max(
        0,
        Math.min(totalWidth - viewportWidth, newAnchorX - anchor.viewportOffsetX)
      );
      container.scrollLeft = nextScroll;
      setScrollLeft(container.scrollLeft);
      zoomAnchorRef.current = null;
    } else if (zoomLevel <= 1 && container.scrollLeft !== 0) {
      container.scrollLeft = 0;
      setScrollLeft(0);
    } else {
      setScrollLeft(container.scrollLeft);
    }
  }, [zoomLevel, totalWidth, viewportWidth, duration]);

  // Non-passive wheel listener to prevent browser scroll/zoom conflict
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
        setScrollLeft(container.scrollLeft);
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

  dragTargetRef.current = dragTarget;
  hoverTimeRef.current = hoverTime;

  const drawOverlay = useCallback(
    (timeOverride?: number) => {
      const overlay = overlayCanvasRef.current;
      if (!overlay) return;

      const dpr = window.devicePixelRatio || 1;
      const width = viewportWidth;
      const height = CANVAS_HEIGHT;
      const pixelWidth = Math.round(width * dpr);
      const pixelHeight = Math.round(height * dpr);

      if (overlay.width !== pixelWidth || overlay.height !== pixelHeight) {
        overlay.width = pixelWidth;
        overlay.height = pixelHeight;
        overlay.style.width = `${width}px`;
        overlay.style.height = `${height}px`;
      }

      const ctx = overlay.getContext("2d");
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const viewLeft = Math.max(0, Math.min(totalWidth - width, scrollLeft));
      const timeToX = (t: number) => (t / safeDuration) * totalWidth - viewLeft;

      const ht = hoverTimeRef.current;
      if (ht !== null) {
        const hx = Math.round(timeToX(ht)) + 0.5;
        if (hx >= -2 && hx <= width + 2) {
          ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(hx, 0);
          ctx.lineTo(hx, CLIP_TOP);
          ctx.stroke();
        }
      }

      const activeTime = timeOverride ?? playhead.get();
      const px = timeToX(activeTime);
      if (px >= -8 && px <= width + 8) {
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
      }
    },
    [playhead, viewportWidth, totalWidth, scrollLeft, safeDuration]
  );

  useEffect(() => {
    drawOverlay();
  }, [drawOverlay, hoverTime]);

  useEffect(() => {
    return playhead.subscribe((nextTime) => {
      if (dragTargetRef.current === null && zoomLevel > 1 && scrollContainerRef.current && duration > 0) {
        const container = scrollContainerRef.current;
        const playheadX = (nextTime / duration) * totalWidth;
        const curScroll = container.scrollLeft;
        const visibleW = container.clientWidth;

        if (playheadX < curScroll + 36 || playheadX > curScroll + visibleW - 36) {
          container.scrollLeft = Math.max(
            0,
            Math.min(totalWidth - visibleW, playheadX - visibleW / 2)
          );
          setScrollLeft(container.scrollLeft);
        }
      }
      drawOverlay(nextTime);
    });
  }, [playhead, zoomLevel, duration, totalWidth, drawOverlay]);

  const toContentCoords = useCallback(
    (clientX: number, clientY: number) => {
      const container = scrollContainerRef.current;
      const canvas = canvasRef.current;
      const containerRect = container?.getBoundingClientRect() ?? canvas?.getBoundingClientRect();
      if (!containerRect) {
        return { localX: 0, offsetY: 0, contentX: 0 };
      }
      const localX = Math.max(0, Math.min(clientX - containerRect.left, containerRect.width));
      const offsetY = clientY - containerRect.top;
      const curScroll = container?.scrollLeft ?? 0;
      const contentX = Math.max(0, Math.min(totalWidth, localX + curScroll));
      return { localX, offsetY, contentX };
    },
    [totalWidth]
  );

  const calculateTargetTime = useCallback(
    (contentX: number) => {
      const rawTime = Math.max(0, Math.min(safeDuration, (contentX / totalWidth) * safeDuration));
      return isMagneticSnapEnabled
        ? snapToKeyframe(rawTime, keyframes, 0.25 / zoomLevel)
        : rawTime;
    },
    [safeDuration, totalWidth, isMagneticSnapEnabled, keyframes, zoomLevel]
  );

  const hitTestClipTrack = useCallback(
    (contentX: number, offsetY: number) => {
      if (offsetY < CLIP_TOP || offsetY > CANVAS_HEIGHT) {
        return { clipIndex: null as number | null, isDelete: false, gapIndex: null as number | null };
      }

      for (let idx = 0; idx < activeSegments.length; idx++) {
        const [s, e] = activeSegments[idx];
        const x0 = (s / safeDuration) * totalWidth;
        const x1 = (e / safeDuration) * totalWidth;
        const segW = Math.max(4, x1 - x0 - 1);

        if (contentX >= x0 && contentX <= x0 + segW) {
          const canShowDelete = segW >= 40 && (idx === hoverClipIndex || idx === selectedClipIndex);
          const deleteCenterX = x0 + segW - 10;
          const deleteCenterY = CLIP_TOP + CLIP_HEIGHT / 2;
          const isDelete =
            canShowDelete &&
            Math.abs(contentX - deleteCenterX) <= 8 &&
            Math.abs(offsetY - deleteCenterY) <= 8;
          return { clipIndex: idx, isDelete, gapIndex: null as number | null };
        }
      }

      if (onRestoreGap) {
        for (let idx = 0; idx < removedGaps.length; idx++) {
          const [gs, ge] = removedGaps[idx];
          const x0 = (gs / safeDuration) * totalWidth;
          const x1 = (ge / safeDuration) * totalWidth;
          const gapW = x1 - x0 - 2;
          if (gapW >= 14 && contentX >= x0 + 1 && contentX <= x1 - 1) {
            return { clipIndex: null as number | null, isDelete: false, gapIndex: idx };
          }
        }
      }

      return { clipIndex: null as number | null, isDelete: false, gapIndex: null as number | null };
    },
    [activeSegments, removedGaps, safeDuration, totalWidth, hoverClipIndex, selectedClipIndex, onRestoreGap]
  );

  // Render visible viewport slice only so 16x zoom on HiDPI never hits Canvas pixel caps
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = window.devicePixelRatio || 1;
    const width = viewportWidth;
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

    const viewLeft = Math.max(0, Math.min(totalWidth - width, scrollLeft));
    const timeToX = (t: number) => (t / safeDuration) * totalWidth - viewLeft;

    ctx.fillStyle = "#16171b";
    ctx.fillRect(0, RULER_TOP, width, RULER_HEIGHT);

    ctx.fillStyle = "#121318";
    ctx.fillRect(0, KF_TOP, width, KF_HEIGHT);

    ctx.fillStyle = "#0f1012";
    ctx.fillRect(0, WAVE_TOP, width, WAVE_HEIGHT);

    ctx.fillStyle = "#131418";
    ctx.fillRect(0, CLIP_TOP, width, CLIP_HEIGHT);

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

    ctx.strokeStyle = "rgba(255, 255, 255, 0.04)";
    ctx.beginPath();
    ctx.moveTo(0, WAVE_CENTER_Y + 0.5);
    ctx.lineTo(width, WAVE_CENTER_Y + 0.5);
    ctx.stroke();

    const majorStep =
      RULER_STEPS.find((step) => (step / safeDuration) * totalWidth >= 72) ??
      RULER_STEPS[RULER_STEPS.length - 1];
    const minorStep = majorStep / 4;
    const useSubSecond = majorStep < 1;
    const viewStartTime = Math.max(0, ((viewLeft - 60) / totalWidth) * safeDuration);
    const viewEndTime = Math.min(safeDuration, ((viewLeft + width + 60) / totalWidth) * safeDuration);

    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.lineWidth = 1;
    const firstMinorIdx = Math.max(0, Math.floor(viewStartTime / minorStep));
    for (let idx = firstMinorIdx; ; idx++) {
      const t = idx * minorStep;
      if (t > viewEndTime + 1e-6) break;
      const x = Math.round(timeToX(t)) + 0.5;
      if (x < -2 || x > width + 2) continue;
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

    const firstMajorIdx = Math.max(0, Math.floor(viewStartTime / majorStep));
    for (let idx = firstMajorIdx; ; idx++) {
      const t = idx * majorStep;
      if (t > viewEndTime + 1e-6) break;
      const globalX = (t / safeDuration) * totalWidth;
      const x = Math.round(globalX - viewLeft) + 0.5;
      if (x < -48 || x > width + 2) continue;
      ctx.beginPath();
      ctx.moveTo(x, RULER_HEIGHT - 7);
      ctx.lineTo(x, RULER_HEIGHT);
      ctx.stroke();

      if (globalX < totalWidth - 28 && x + 4 < width - 20) {
        ctx.fillText(formatRulerTick(t, useSubSecond, safeDuration >= 3600), x + 4, 4);
      }
    }

    ctx.fillStyle = "rgba(56, 189, 248, 0.72)";
    let lastKfPx = -10;
    for (const kf of keyframes) {
      const x = timeToX(kf);
      if (x < -4 || x > width + 4) continue;
      if (Math.abs(x - lastKfPx) < 1.8) continue;
      lastKfPx = x;
      ctx.fillRect(Math.round(x), KF_TOP + 2, 1, KF_HEIGHT - 4);
    }

    if (silenceIntervals.length > 0) {
      if (!silencePatternRef.current) {
        silencePatternRef.current = createSilenceHatchPattern(ctx);
      }
      ctx.fillStyle = silencePatternRef.current ?? "rgba(239, 68, 68, 0.16)";
      for (const [start, end] of silenceIntervals) {
        const x0 = timeToX(start);
        const x1 = timeToX(end);
        const w = Math.max(2, x1 - x0);
        if (x0 + w < 0 || x0 > width) continue;
        const drawX0 = Math.max(0, x0);
        const drawX1 = Math.min(width, x0 + w);
        if (drawX1 > drawX0) {
          ctx.fillRect(drawX0, WAVE_TOP + 1, drawX1 - drawX0, WAVE_HEIGHT - 2);
        }
      }
    }

    if (waveformPeaks.length > 0) {
      const binCount = waveformPeaks.length;
      const targetBars = Math.min(binCount, Math.max(260, Math.floor(totalWidth / 2.2)));
      const step = binCount / targetBars;
      const barWidth = totalWidth / targetBars;
      const barRenderW = Math.max(1, barWidth - 0.8);

      const selStart = inPoint !== null && outPoint !== null ? Math.min(inPoint, outPoint) : -1;
      const selEnd = inPoint !== null && outPoint !== null ? Math.max(inPoint, outPoint) : -1;

      const sortedSegs =
        activeSegments.length > 0
          ? [...activeSegments].sort((a, b) => a[0] - b[0])
          : [];
      let segPtr = 0;

      const selGrad = ctx.createLinearGradient(0, WAVE_TOP + 4, 0, WAVE_TOP + WAVE_HEIGHT - 4);
      selGrad.addColorStop(0, "#cbd5e1");
      selGrad.addColorStop(0.5, "#f8fafc");
      selGrad.addColorStop(1, "#cbd5e1");

      const activeGrad = ctx.createLinearGradient(0, WAVE_TOP + 4, 0, WAVE_TOP + WAVE_HEIGHT - 4);
      activeGrad.addColorStop(0, "#3b82f6");
      activeGrad.addColorStop(0.5, "#93c5fd");
      activeGrad.addColorStop(1, "#3b82f6");

      let lastColorMode: "" | "sel" | "active" | "muted" = "";
      const firstBar = Math.max(0, Math.floor(viewLeft / barWidth) - 1);
      const lastBar = Math.min(targetBars - 1, Math.ceil((viewLeft + width) / barWidth) + 1);

      for (let i = firstBar; i <= lastBar; i++) {
        const startBin = Math.floor(i * step);
        const endBin = Math.max(startBin + 1, Math.min(binCount, Math.floor((i + 1) * step)));
        let localPeak = 0;
        for (let b = startBin; b < endBin; b++) {
          if (waveformPeaks[b] > localPeak) localPeak = waveformPeaks[b];
        }

        const barTime = ((i + 0.5) / targetBars) * safeDuration;
        while (segPtr < sortedSegs.length && sortedSegs[segPtr][1] < barTime) {
          segPtr++;
        }

        const inSelection = selStart >= 0 && barTime >= selStart && barTime <= selEnd;
        const inActiveClip =
          segPtr < sortedSegs.length &&
          barTime >= sortedSegs[segPtr][0] &&
          barTime <= sortedSegs[segPtr][1];

        const nextMode: "sel" | "active" | "muted" = inSelection
          ? "sel"
          : inActiveClip
          ? "active"
          : "muted";
        if (nextMode !== lastColorMode) {
          ctx.fillStyle =
            nextMode === "sel" ? selGrad : nextMode === "active" ? activeGrad : "#334155";
          lastColorMode = nextMode;
        }

        const bx = i * barWidth - viewLeft;
        const barHeight = Math.max(2, localPeak * WAVE_MAX_AMP * 2);
        ctx.fillRect(bx, WAVE_CENTER_Y - barHeight / 2, barRenderW, barHeight);
      }
    }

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

    if (peakHighlights.length > 0) {
      for (const peak of peakHighlights) {
        const x = timeToX(peak);
        if (x < -8 || x > width + 8) continue;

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

    if (inPoint !== null && outPoint !== null) {
      const rawInX = timeToX(inPoint);
      const rawOutX = timeToX(outPoint);
      const xIn = Math.min(rawInX, rawOutX);
      const xOut = Math.max(rawInX, rawOutX);
      const selW = Math.max(1, xOut - xIn);

      ctx.fillStyle = "rgba(0, 0, 0, 0.34)";
      if (xIn > 0) ctx.fillRect(0, WAVE_TOP, Math.min(width, xIn), WAVE_HEIGHT);
      if (xOut < width) {
        const maskStart = Math.max(0, xOut);
        ctx.fillRect(maskStart, WAVE_TOP, width - maskStart, WAVE_HEIGHT);
      }

      const barLeft = Math.max(0, xIn);
      const barRight = Math.min(width, xIn + selW);
      if (barRight > barLeft) {
        ctx.fillStyle = "#f59e0b";
        ctx.fillRect(barLeft, WAVE_TOP, barRight - barLeft, 2);
        ctx.fillRect(barLeft, WAVE_TOP + WAVE_HEIGHT - 2, barRight - barLeft, 2);
      }

      if (xIn >= -12 && xIn <= width + 12) {
        const inHot = hoverTarget === "in" || dragTarget === "in";
        ctx.fillStyle = inHot ? "#fbbf24" : "#f59e0b";
        ctx.fillRect(xIn - 1, WAVE_TOP, 3, WAVE_HEIGHT);
        ctx.fillRect(xIn, WAVE_TOP, 8, 2.5);
        ctx.fillRect(xIn, WAVE_TOP + WAVE_HEIGHT - 2.5, 8, 2.5);
        drawRoundedRect(ctx, xIn - 4, WAVE_CENTER_Y - 12, 8, 24, 2.5);
        ctx.fill();
        ctx.fillStyle = "#0f1012";
        ctx.fillRect(xIn - 0.75, WAVE_CENTER_Y - 5, 1.5, 10);
      }

      if (xOut >= -12 && xOut <= width + 12) {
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
    }

    const clipY = CLIP_TOP + 4;
    const clipH = CLIP_HEIGHT - 8;

    for (let idx = 0; idx < activeSegments.length; idx++) {
      const [s, e] = activeSegments[idx];
      const x0 = timeToX(s);
      const x1 = timeToX(e);
      const segW = Math.max(3, x1 - x0 - 1);
      if (x0 + segW < -8 || x0 > width + 8) continue;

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

    if (hoverGapIndex !== null && hoverGapIndex >= 0 && hoverGapIndex < removedGaps.length) {
      const [gs, ge] = removedGaps[hoverGapIndex];
      const gx0 = timeToX(gs) + 1;
      const gx1 = timeToX(ge) - 1;
      const gw = gx1 - gx0;
      if (gw >= 14 && gx1 >= 0 && gx0 <= width) {
        ctx.save();
        drawRoundedRect(ctx, gx0 + 0.5, clipY + 0.5, Math.max(4, gw - 1), clipH - 1, 4);
        ctx.fillStyle = "rgba(16, 185, 129, 0.14)";
        ctx.fill();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = "rgba(52, 211, 153, 0.72)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.setLineDash([]);

        const cx = gx0 + gw / 2;
        const cy = clipY + clipH / 2;
        ctx.strokeStyle = "#6ee7b7";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(cx - 3.5, cy);
        ctx.lineTo(cx + 3.5, cy);
        ctx.moveTo(cx, cy - 3.5);
        ctx.lineTo(cx, cy + 3.5);
        ctx.stroke();
        ctx.restore();
      }
    }
  }, [
    duration,
    safeDuration,
    inPoint,
    outPoint,
    keyframes,
    silenceIntervals,
    activeSegments,
    removedGaps,
    selectedClipIndex,
    peakHighlights,
    waveformPeaks,
    noiseDb,
    hoverTarget,
    hoverClipIndex,
    hoverClipDeleteIndex,
    hoverGapIndex,
    dragTarget,
    zoomLevel,
    viewportWidth,
    totalWidth,
    scrollLeft,
  ]);

  const detectTrimTarget = (contentX: number): "in" | "out" | "playhead" => {
    if (inPoint !== null) {
      const xIn = (inPoint / safeDuration) * totalWidth;
      if (Math.abs(contentX - xIn) <= 8) return "in";
    }
    if (outPoint !== null) {
      const xOut = (outPoint / safeDuration) * totalWidth;
      if (Math.abs(contentX - xOut) <= 8) return "out";
    }
    return "playhead";
  };

  const applyDragAction = (mode: DragTarget, targetTime: number) => {
    const lowBound = minTrimBound ?? 0;
    const highBound = maxTrimBound ?? duration;
    if (mode === "in" && onChangeInPoint) {
      const maxIn =
        outPoint !== null
          ? Math.max(lowBound, Math.min(highBound, outPoint - 0.1))
          : highBound;
      const clamped = Math.max(lowBound, Math.min(targetTime, maxIn));
      onChangeInPoint(clamped);
      onSeek(clamped);
    } else if (mode === "out" && onChangeOutPoint) {
      const minOut =
        inPoint !== null
          ? Math.min(highBound, Math.max(lowBound, inPoint + 0.1))
          : lowBound;
      const clamped = Math.min(highBound, Math.max(targetTime, minOut));
      onChangeOutPoint(clamped);
      onSeek(clamped);
    } else {
      onSeek(targetTime);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;

    const { offsetY, contentX } = toContentCoords(e.clientX, e.clientY);

    if (offsetY >= CLIP_TOP) {
      const hitClip = hitTestClipTrack(contentX, offsetY);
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
      if (hitClip.gapIndex !== null && onRestoreGap) {
        const [gs, ge] = removedGaps[hitClip.gapIndex];
        onRestoreGap(gs, ge);
        return;
      }
    }

    const hit =
      offsetY >= KF_TOP && offsetY < CLIP_TOP
        ? detectTrimTarget(contentX)
        : "playhead";

    setDragTarget(hit);
    if ((hit === "in" || hit === "out") && onTrimDragStart) {
      onTrimDragStart();
    }
    if (onDragStart) onDragStart();

    e.currentTarget.setPointerCapture(e.pointerId);
    const targetTime = calculateTargetTime(contentX);
    applyDragAction(hit, targetTime);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { localX, offsetY, contentX } = toContentCoords(e.clientX, e.clientY);
    const targetTime = calculateTargetTime(contentX);
    setHoverTime(targetTime);
    setHoverViewportX(localX);

    if (dragTarget !== null) {
      applyDragAction(dragTarget, targetTime);
      return;
    }

    if (offsetY >= CLIP_TOP) {
      const hitClip = hitTestClipTrack(contentX, offsetY);
      setHoverClipIndex(hitClip.clipIndex);
      setHoverClipDeleteIndex(hitClip.isDelete ? hitClip.clipIndex : null);
      setHoverGapIndex(hitClip.gapIndex);
      setHoverTarget(null);
    } else {
      setHoverClipIndex(null);
      setHoverClipDeleteIndex(null);
      setHoverGapIndex(null);
      if (offsetY >= KF_TOP) {
        const hit = detectTrimTarget(contentX);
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
    const { offsetY, contentX } = toContentCoords(e.clientX, e.clientY);

    if (offsetY >= CLIP_TOP && onRemoveSegment) {
      const hitClip = hitTestClipTrack(contentX, offsetY);
      if (hitClip.clipIndex !== null) {
        e.preventDefault();
        onRemoveSegment(hitClip.clipIndex);
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onDoubleClickTime) return;
    const { offsetY, contentX } = toContentCoords(e.clientX, e.clientY);
    if (offsetY >= CLIP_TOP) return;
    const targetTime = calculateTargetTime(contentX);
    onDoubleClickTime(targetTime);
  };

  const cursorClass =
    hoverTarget !== null || dragTarget === "in" || dragTarget === "out"
      ? "cursor-ew-resize"
      : hoverClipIndex !== null || hoverGapIndex !== null
      ? "cursor-pointer"
      : "cursor-crosshair";

  const clampedTooltipX =
    hoverViewportX !== null
      ? Math.max(46, Math.min(viewportWidth - 46, hoverViewportX))
      : null;

  return (
    <div className="relative w-full bg-[#0f1012] select-none">
      {waveformPeaks.length > 0 && typeof noiseDb === "number" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-2 top-[35px] z-10 px-1.5 py-0.5 rounded bg-[#0f1012]/80 border border-red-400/20 font-mono text-[9px] text-red-300/80 tabular-nums"
        >
          {noiseDb} dB
        </div>
      )}

      {hoverTime !== null && clampedTooltipX !== null && (
        <div
          aria-hidden="true"
          style={{ left: `${clampedTooltipX}px` }}
          className="pointer-events-none absolute top-[2px] z-20 -translate-x-1/2 px-1.5 py-0.5 rounded bg-[#1e2026]/95 border border-white/[0.14] shadow-md font-mono text-[10px] leading-tight text-[#eceef2] tabular-nums whitespace-nowrap"
        >
          {hoverClipIndex !== null
            ? `#${hoverClipIndex + 1} · `
            : hoverGapIndex !== null
            ? `+ ${translate("timeline.restoreGap")} · `
            : ""}
          {formatHoverTime(hoverTime, duration >= 3600)}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="w-full overflow-x-auto overflow-y-hidden"
        title={translate("timeline.title")}
      >
        <div style={{ width: `${totalWidth}px`, height: `${CANVAS_HEIGHT}px` }} className="relative">
          <div
            style={{ position: "sticky", left: 0, width: `${viewportWidth}px`, height: `${CANVAS_HEIGHT}px` }}
            className="relative"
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
                setHoverGapIndex(null);
              }}
              className={`block ${cursorClass}`}
            />
            <canvas
              ref={overlayCanvasRef}
              aria-hidden="true"
              className="pointer-events-none absolute top-0 left-0 block"
            />
          </div>
        </div>
      </div>
    </div>
  );
};

export const TimelineCanvas = React.memo(TimelineCanvasComponent);
