import React, { useRef, useEffect, useState } from "react";
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize2,
  SkipBack,
  SkipForward,
  FastForward,
  Camera,
  Film,
} from "lucide-react";
import { useI18n } from "../i18n";

interface VideoPlayerProps {
  src: string;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
  frameStepSec?: number;
  skipSilencePreview: boolean;
  silenceIntervals: [number, number][];
  onTimeUpdate: (time: number) => void;
  onDurationDetected?: (duration: number) => void;
  onTogglePlay: () => void;
  onEnded: () => void;
  onCyclePlaybackRate: () => void;
  onToggleSkipSilencePreview: () => void;
  onSnapshot?: () => void;
}

function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.floor((safe % 1) * 1000);
  return `${hrs.toString().padStart(2, "0")}:${mins.toString().padStart(2, "0")}:${secs
    .toString()
    .padStart(2, "0")}.${ms.toString().padStart(3, "0")}`;
}

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  src,
  isPlaying,
  currentTime,
  duration,
  playbackRate,
  frameStepSec = 1 / 30,
  skipSilencePreview,
  silenceIntervals,
  onTimeUpdate,
  onDurationDetected,
  onTogglePlay,
  onEnded,
  onCyclePlaybackRate,
  onToggleSkipSilencePreview,
  onSnapshot,
}) => {
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const lastReportedTimeRef = useRef<number>(currentTime);
  const [isMuted, setIsMuted] = useState(false);
  const [previewError, setPreviewError] = useState(false);

  useEffect(() => {
    setPreviewError(false);
    lastReportedTimeRef.current = 0;
  }, [src]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    if (isPlaying && video.paused) {
      video.play().catch(() => {});
    } else if (!isPlaying && !video.paused) {
      video.pause();
    }
  }, [isPlaying]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = playbackRate;
  }, [playbackRate]);

  // Synchronize external seek with sub-frame precision
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const diff = Math.abs(video.currentTime - currentTime);
    const threshold = isPlaying ? 0.25 : 0.005;

    if (diff > threshold) {
      video.currentTime = currentTime;
      lastReportedTimeRef.current = currentTime;
    }
  }, [currentTime, isPlaying]);

  // 60fps playhead sync + real-time skip-silence loop during playback
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isPlaying || previewError) {
      return;
    }

    let rafId: number;

    const tick = () => {
      if (!video.paused && !video.ended) {
        const now = video.currentTime;
        let jumped = false;

        if (skipSilencePreview && silenceIntervals.length > 0) {
          for (const [s, e] of silenceIntervals) {
            const paddedStart = s + 0.05;
            const paddedEnd = e - 0.05;
            if (paddedEnd > paddedStart && now >= paddedStart && now < paddedEnd) {
              video.currentTime = paddedEnd;
              lastReportedTimeRef.current = paddedEnd;
              onTimeUpdate(paddedEnd);
              jumped = true;
              break;
            }
          }
        }

        if (!jumped && Math.abs(now - lastReportedTimeRef.current) >= 0.015) {
          lastReportedTimeRef.current = now;
          onTimeUpdate(now);
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, previewError, skipSilencePreview, silenceIntervals, onTimeUpdate]);

  const handleTogglePlaySafe = () => {
    if (!isPlaying && duration > 0 && currentTime >= duration - 0.05) {
      if (videoRef.current) {
        videoRef.current.currentTime = 0;
      }
      lastReportedTimeRef.current = 0;
      onTimeUpdate(0);
    }
    onTogglePlay();
  };

  return (
    <div className="relative w-full h-full bg-black overflow-hidden flex flex-col select-none">
      {/* Monitor Canvas */}
      <div className="relative flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden bg-black">
        <video
          ref={videoRef}
          src={src}
          className={`w-full h-full object-contain cursor-pointer ${
            previewError ? "hidden" : ""
          }`}
          onClick={handleTogglePlaySafe}
          onLoadedMetadata={() => {
            const video = videoRef.current;
            if (
              video &&
              onDurationDetected &&
              duration <= 0 &&
              Number.isFinite(video.duration) &&
              video.duration > 0
            ) {
              onDurationDetected(video.duration);
            }
          }}
          onEnded={onEnded}
          onError={() => setPreviewError(true)}
          muted={isMuted}
          playsInline
        />
        {previewError && (
          <div className="flex flex-col items-center justify-center text-center px-6 max-w-md">
            <div className="w-10 h-10 rounded-lg bg-[#16171b] border border-white/[0.08] flex items-center justify-center text-[#6e7485] mb-3">
              <Film className="w-4 h-4" />
            </div>
            <p className="text-xs font-medium text-[#d8dce6]">
              {t("player.previewUnavailable")}
            </p>
            <p className="text-[11px] text-[#6e7485] mt-1 leading-relaxed">
              {t("player.previewUnavailableHint")}
            </p>
          </div>
        )}
      </div>

      {/* Transport Bar */}
      <div className="h-10 px-4 bg-[#16171b] border-t border-white/[0.07] flex items-center justify-between text-xs shrink-0 gap-3">
        {/* Left: Timecode */}
        <div className="flex items-center gap-1.5 font-mono tabular-nums text-[12px] min-w-[196px]">
          <span className="text-[#eceef2] font-medium">{formatTimecode(currentTime)}</span>
          <span className="text-[#4b5060]">/</span>
          <span className="text-[#6e7485]">{formatTimecode(duration)}</span>
        </div>

        {/* Center: Transport Controls */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onTimeUpdate(Math.max(0, currentTime - frameStepSec));
            }}
            aria-label={t("player.prevFrameAria")}
            title={t("player.prevFrameTitle")}
            className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          >
            <SkipBack className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleTogglePlaySafe();
            }}
            aria-label={isPlaying ? t("player.pause") : t("player.play")}
            title={isPlaying ? t("player.pauseTitle") : t("player.playTitle")}
            className="w-7 h-7 rounded-full bg-[#eceef2] hover:bg-white text-[#0f1012] flex items-center justify-center active:scale-[0.95] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 cursor-pointer"
          >
            {isPlaying ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
            )}
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onTimeUpdate(Math.min(duration, currentTime + frameStepSec));
            }}
            aria-label={t("player.nextFrameAria")}
            title={t("player.nextFrameTitle")}
            className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          >
            <SkipForward className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Right: Skip Silence, Speed, Audio, Snapshot, Fullscreen */}
        <div className="flex items-center justify-end gap-1.5 min-w-[196px] shrink-0">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSkipSilencePreview();
            }}
            aria-pressed={skipSilencePreview}
            title={t("player.skipSilenceTitle")}
            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium border whitespace-nowrap active:scale-[0.97] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
              skipSilencePreview
                ? "bg-amber-500/15 border-amber-500/40 text-amber-300"
                : "bg-transparent border-white/[0.08] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932]"
            }`}
          >
            <FastForward className="w-3 h-3" />
            <span>{t("player.skipSilence")}</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onCyclePlaybackRate();
            }}
            aria-label={t("player.speedAria")}
            title={t("player.speedTitle")}
            className={`px-2 py-1 rounded-md font-mono text-[11px] tabular-nums border active:scale-[0.97] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
              playbackRate !== 1
                ? "bg-[#262932] border-white/[0.16] text-[#eceef2] font-medium"
                : "bg-transparent border-white/[0.08] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932]"
            }`}
          >
            {playbackRate.toFixed(1)}x
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setIsMuted(!isMuted);
            }}
            aria-label={isMuted ? t("player.unmute") : t("player.mute")}
            aria-pressed={isMuted}
            title={isMuted ? t("player.unmute") : t("player.mute")}
            className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          >
            {isMuted ? (
              <VolumeX className="w-3.5 h-3.5 text-[#6e7485]" />
            ) : (
              <Volume2 className="w-3.5 h-3.5" />
            )}
          </button>

          {onSnapshot && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSnapshot();
              }}
              aria-label={t("player.snapshot")}
              title={t("player.snapshotTitle")}
              className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (videoRef.current?.requestFullscreen) {
                videoRef.current.requestFullscreen();
              }
            }}
            aria-label={t("player.fullscreen")}
            title={t("player.fullscreen")}
            className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
