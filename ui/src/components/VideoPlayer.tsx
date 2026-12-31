import React, { useRef, useEffect, useState, useMemo } from "react";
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
  Music,
  Repeat,
  Loader2,
  Sparkles,
  X,
} from "lucide-react";
import { parseTimecodeInput } from "../utils/timeline";
import type { PlayheadStore } from "../utils/playheadStore";
import { useI18n } from "../i18n";

interface VideoPlayerProps {
  src: string;
  isAudioOnly?: boolean;
  fileName?: string;
  audioSummary?: string;
  isPlaying: boolean;
  playhead: PlayheadStore;
  duration: number;
  playbackRate: number;
  frameStepSec?: number;
  skipSilencePreview: boolean;
  loopSelection: boolean;
  isMuted: boolean;
  volume: number;
  inPoint: number | null;
  outPoint: number | null;
  silenceIntervals: [number, number][];
  activeSegments: [number, number][];
  onDurationDetected?: (duration: number) => void;
  onTogglePlay: () => void;
  onEnded: () => void;
  onCyclePlaybackRate: () => void;
  onToggleSkipSilencePreview: () => void;
  onToggleLoopSelection: () => void;
  onToggleMute: () => void;
  onVolumeChange: (volume: number) => void;
  onPlayFailed?: () => void;
  onSnapshot?: () => void;
  isTauri?: boolean;
  isUsingProxy?: boolean;
  proxyStatus?: "idle" | "generating" | "ready" | "failed";
  proxyError?: string | null;
  onGenerateProxyPreview?: () => void;
  onCancelProxyPreview?: () => void;
}

function formatTimecode(seconds: number, showHours: boolean): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.floor((safe % 1) * 1000);
  const base = `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}.${ms
    .toString()
    .padStart(3, "0")}`;
  return showHours ? `${hrs.toString().padStart(2, "0")}:${base}` : base;
}

const TimecodeReadout: React.FC<{
  playhead: PlayheadStore;
  duration: number;
  src: string;
}> = React.memo(({ playhead, duration, src }) => {
  const { t } = useI18n();
  const [displayTime, setDisplayTime] = useState(() => playhead.get());
  const [isEditingTimecode, setIsEditingTimecode] = useState(false);
  const [timecodeInput, setTimecodeInput] = useState("");
  const timecodeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setIsEditingTimecode(false);
    setDisplayTime(playhead.get());
  }, [src, playhead]);

  useEffect(() => {
    return playhead.subscribe((time) => {
      setDisplayTime(time);
    });
  }, [playhead]);

  if (isEditingTimecode) {
    return (
      <input
        id="player-timecode-input"
        name="playerTimecode"
        ref={timecodeInputRef}
        autoFocus
        type="text"
        value={timecodeInput}
        onChange={(e) => setTimecodeInput(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            const parsed = parseTimecodeInput(timecodeInput, duration);
            if (parsed !== null) {
              playhead.set(parsed, "seek");
            }
            setIsEditingTimecode(false);
          } else if (e.key === "Escape") {
            setIsEditingTimecode(false);
          }
        }}
        onBlur={() => {
          const parsed = parseTimecodeInput(timecodeInput, duration);
          if (parsed !== null) {
            playhead.set(parsed, "seek");
          }
          setIsEditingTimecode(false);
        }}
        aria-label={t("player.jumpTimecodeAria")}
        className="w-[74px] px-1 py-0.5 rounded bg-[#0f1012] border border-amber-400/55 text-[#eceef2] text-[11px] font-mono tabular-nums focus:outline-none"
      />
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setTimecodeInput(formatTimecode(playhead.get(), duration >= 3600));
        setIsEditingTimecode(true);
        requestAnimationFrame(() => {
          timecodeInputRef.current?.focus();
          timecodeInputRef.current?.select();
        });
      }}
      aria-label={t("player.jumpTimecodeAria")}
      title={t("player.jumpTimecodeTitle")}
      className="text-[#eceef2] hover:text-amber-300 font-medium px-1 py-0.5 -mx-1 rounded hover:bg-white/[0.06] transition-colors duration-150 cursor-pointer"
    >
      {formatTimecode(displayTime, duration >= 3600)}
    </button>
  );
});

const VideoPlayerComponent: React.FC<VideoPlayerProps> = ({
  src,
  isAudioOnly = false,
  fileName,
  audioSummary,
  isPlaying,
  playhead,
  duration,
  playbackRate,
  frameStepSec = 1 / 30,
  skipSilencePreview,
  loopSelection,
  isMuted,
  volume,
  inPoint,
  outPoint,
  silenceIntervals,
  activeSegments,
  onDurationDetected,
  onTogglePlay,
  onEnded,
  onCyclePlaybackRate,
  onToggleSkipSilencePreview,
  onToggleLoopSelection,
  onToggleMute,
  onVolumeChange,
  onPlayFailed,
  onSnapshot,
  isTauri = false,
  isUsingProxy = false,
  proxyStatus = "idle",
  proxyError = null,
  onGenerateProxyPreview,
  onCancelProxyPreview,
}) => {
  const { t } = useI18n();
  const sortedActive = useMemo(
    () =>
      [...activeSegments]
        .filter(([s, e]) => e > s + 0.02)
        .sort((a, b) => a[0] - b[0]),
    [activeSegments]
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const lastReportedTimeRef = useRef<number>(playhead.get());
  const isPlayingRef = useRef<boolean>(isPlaying);
  isPlayingRef.current = isPlaying;
  const playbackBoundsRef = useRef({
    loopSelection,
    skipSilencePreview,
    inPoint,
    outPoint,
    duration,
    sortedActive,
    onEnded,
  });
  playbackBoundsRef.current = {
    loopSelection,
    skipSilencePreview,
    inPoint,
    outPoint,
    duration,
    sortedActive,
    onEnded,
  };
  const [previewError, setPreviewError] = useState(false);
  const [isVolumeOpen, setIsVolumeOpen] = useState(false);
  const [feedbackState, setFeedbackState] = useState<{ kind: "play" | "pause"; seq: number } | null>(null);
  const prevPlayingRef = useRef<boolean>(isPlaying);
  const srcReadyFeedbackRef = useRef<boolean>(false);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setPreviewError(false);
    lastReportedTimeRef.current = 0;
    prevPlayingRef.current = false;
    srcReadyFeedbackRef.current = false;
    setFeedbackState(null);
  }, [src]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!srcReadyFeedbackRef.current) {
      if (isPlaying) {
        srcReadyFeedbackRef.current = true;
      } else {
        prevPlayingRef.current = false;
        return;
      }
    }
    if (prevPlayingRef.current !== isPlaying) {
      prevPlayingRef.current = isPlaying;
      if (feedbackTimerRef.current) {
        clearTimeout(feedbackTimerRef.current);
      }
      setFeedbackState((prev) => ({
        kind: isPlaying ? "play" : "pause",
        seq: (prev?.seq ?? 0) + 1,
      }));
      feedbackTimerRef.current = setTimeout(() => {
        setFeedbackState(null);
        feedbackTimerRef.current = null;
      }, 260);
    }
  }, [isPlaying]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = isMuted;
  }, [isMuted]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = Math.max(0, Math.min(1, volume));
  }, [volume, src]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    if (isPlaying && video.paused) {
      const {
        loopSelection: loop,
        skipSilencePreview: skipPreview,
        inPoint: inp,
        outPoint: outp,
        duration: dur,
        sortedActive: activeList,
      } = playbackBoundsRef.current;
      const hasValidRange = inp !== null && outp !== null && outp > inp + 0.05;

      if (loop && hasValidRange && inp !== null && outp !== null) {
        if (video.currentTime < inp - 0.02 || video.currentTime >= outp - 0.05) {
          video.currentTime = inp;
          lastReportedTimeRef.current = inp;
          playhead.set(inp, "video");
        }
      } else if (dur > 0 && video.currentTime >= dur - 0.05) {
        const restartPos = skipPreview && activeList.length > 0 ? activeList[0][0] : 0;
        video.currentTime = restartPos;
        lastReportedTimeRef.current = restartPos;
        playhead.set(restartPos, "video");
      } else if (skipPreview && activeList.length > 0) {
        const now = video.currentTime;
        const inSeg = activeList.some(([s, e]) => now >= s - 0.02 && now < e - 0.02);
        if (!inSeg) {
          const nextSeg = activeList.find(([s, e]) => e > now + 0.02 && s >= now - 0.02) ?? activeList[0];
          video.currentTime = nextSeg[0];
          lastReportedTimeRef.current = nextSeg[0];
          playhead.set(nextSeg[0], "video");
        }
      }

      video.play().catch(() => {
        onPlayFailed?.();
      });
    } else if (!isPlaying && !video.paused) {
      video.pause();
    }
  }, [isPlaying, onPlayFailed, playhead]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    return playhead.subscribe((time, source) => {
      if (source === "video") return;
      const video = videoRef.current;
      if (!video) return;
      const diff = Math.abs(video.currentTime - time);
      const threshold = isPlayingRef.current ? 0.25 : 0.005;
      if (diff > threshold) {
        video.currentTime = time;
        lastReportedTimeRef.current = time;
      }
    });
  }, [playhead]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isPlaying || previewError) {
      return;
    }

    let rafId: number;

    const tick = () => {
      if (!video.paused && !video.ended) {
        let now = video.currentTime;
        let jumped = false;

        if (skipSilencePreview) {
          if (sortedActive.length > 0) {
            const nextSeg = sortedActive.find(([, e]) => e > now + 0.02);
            if (!nextSeg) {
              const lastEnd = sortedActive[sortedActive.length - 1][1];
              if (
                loopSelection &&
                inPoint !== null &&
                outPoint !== null &&
                outPoint > inPoint + 0.05
              ) {
                video.currentTime = inPoint;
                lastReportedTimeRef.current = inPoint;
                playhead.set(inPoint, "video");
              } else {
                video.currentTime = lastEnd;
                lastReportedTimeRef.current = lastEnd;
                playhead.set(lastEnd, "video");
                video.pause();
                onEnded();
              }
              rafId = requestAnimationFrame(tick);
              return;
            }
            if (now < nextSeg[0] - 0.02) {
              video.currentTime = nextSeg[0];
              now = nextSeg[0];
              lastReportedTimeRef.current = nextSeg[0];
              playhead.set(nextSeg[0], "video");
              jumped = true;
            }
          } else if (silenceIntervals.length > 0) {
            for (const [s, e] of silenceIntervals) {
              const paddedStart = s + 0.05;
              const paddedEnd = e - 0.05;
              if (paddedEnd > paddedStart && now >= paddedStart && now < paddedEnd) {
                video.currentTime = paddedEnd;
                now = paddedEnd;
                lastReportedTimeRef.current = paddedEnd;
                playhead.set(paddedEnd, "video");
                jumped = true;
                break;
              }
            }
          }
        }

        if (
          loopSelection &&
          inPoint !== null &&
          outPoint !== null &&
          outPoint > inPoint + 0.05 &&
          now >= outPoint - 0.02
        ) {
          video.currentTime = inPoint;
          lastReportedTimeRef.current = inPoint;
          playhead.set(inPoint, "video");
          jumped = true;
        }

        if (!jumped && Math.abs(now - lastReportedTimeRef.current) >= 0.015) {
          lastReportedTimeRef.current = now;
          playhead.set(now, "video");
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    previewError,
    skipSilencePreview,
    loopSelection,
    inPoint,
    outPoint,
    silenceIntervals,
    sortedActive,
    playhead,
    onEnded,
  ]);

  const effectiveVolume = isMuted ? 0 : Math.max(0, Math.min(1, volume));
  const volPct = Math.round(effectiveVolume * 100);

  return (
    <div className="relative w-full h-full bg-black overflow-hidden flex flex-col select-none">
      <div className="relative flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden bg-black">
        <video
          ref={videoRef}
          src={src}
          className={
            isAudioOnly
              ? "sr-only"
              : `w-full h-full object-contain cursor-pointer ${previewError ? "hidden" : ""}`
          }
          onClick={onTogglePlay}
          onLoadedMetadata={() => {
            const video = videoRef.current;
            if (!video) return;
            const savedPos = playhead.get();
            if (isUsingProxy && savedPos > 0 && Math.abs(video.currentTime - savedPos) > 0.05) {
              video.currentTime = savedPos;
              lastReportedTimeRef.current = savedPos;
            }
            if (
              onDurationDetected &&
              duration <= 0 &&
              Number.isFinite(video.duration) &&
              video.duration > 0
            ) {
              onDurationDetected(video.duration);
            }
          }}
          onEnded={() => {
            const {
              loopSelection: loop,
              inPoint: inp,
              outPoint: outp,
            } = playbackBoundsRef.current;
            const video = videoRef.current;
            if (video && loop && inp !== null && outp !== null && outp > inp + 0.05) {
              video.currentTime = inp;
              lastReportedTimeRef.current = inp;
              playhead.set(inp, "video");
              video.play().catch(() => {
                onPlayFailed?.();
              });
            } else {
              onEnded();
            }
          }}
          onError={() => setPreviewError(true)}
          muted={isMuted}
          playsInline
        />
        {isAudioOnly && !previewError && (
          <div
            onClick={onTogglePlay}
            className="w-full h-full bg-[#0f1012] flex flex-col items-center justify-center px-6 cursor-pointer"
          >
            <div className="flex flex-col items-center text-center max-w-md px-8 py-6 rounded-2xl bg-[#16171b] border border-white/[0.07] shadow-[0_14px_40px_rgba(0,0,0,0.45)]">
              <div
                className={`w-12 h-12 rounded-xl flex items-center justify-center mb-3.5 border transition-colors duration-150 ${
                  isPlaying
                    ? "bg-amber-500/15 border-amber-400/40 text-amber-300"
                    : "bg-[#1e2026] border-white/[0.08] text-[#a1a6b4]"
                }`}
              >
                <Music className="w-5 h-5" />
              </div>
              <span className="text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-white/[0.05] text-[#8d94a5] border border-white/[0.06] mb-2">
                {t("player.audioOnlyBadge")}
              </span>
              {fileName && (
                <p className="text-[13px] font-medium text-[#eceef2] truncate max-w-[320px]">
                  {fileName}
                </p>
              )}
              {audioSummary && (
                <p className="text-[11px] font-mono text-[#6e7485] mt-1">{audioSummary}</p>
              )}
            </div>
          </div>
        )}
        {feedbackState && !previewError && !isAudioOnly && (
          <div
            key={feedbackState.seq}
            aria-hidden="true"
            className="play-feedback-badge pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <div className="w-11 h-11 rounded-full bg-black/55 border border-white/[0.14] flex items-center justify-center text-white">
              {feedbackState.kind === "play" ? (
                <Play className="w-5 h-5 fill-current ml-0.5" />
              ) : (
                <Pause className="w-5 h-5 fill-current" />
              )}
            </div>
          </div>
        )}
        {isUsingProxy && !previewError && !isAudioOnly && (
          <div
            title={t("proxy.exportUsesOriginal")}
            className="pointer-events-none absolute top-2.5 right-2.5 px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/45 text-amber-200 font-mono text-[10px] font-semibold tracking-wider backdrop-blur-sm"
          >
            PROXY
          </div>
        )}
        {previewError && (
          <div className="flex flex-col items-center justify-center text-center px-6 max-w-md gap-2">
            <div className="w-10 h-10 rounded-lg bg-[#16171b] border border-white/[0.08] flex items-center justify-center text-[#6e7485]">
              <Film className="w-4 h-4" />
            </div>
            <p className="text-xs font-medium text-[#d8dce6]">
              {t("player.previewUnavailable")}
            </p>
            <p className="text-[11px] text-[#6e7485] leading-relaxed">
              {t("player.previewUnavailableHint")}
            </p>
            {isTauri && onGenerateProxyPreview && (
              <div className="mt-1.5 flex flex-col items-center gap-2">
                {proxyStatus === "generating" ? (
                  <div className="inline-flex items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#262932] border border-white/[0.09] text-[11px] text-[#eceef2]">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                      <span>{t("proxy.generating")}</span>
                    </span>
                    {onCancelProxyPreview && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCancelProxyPreview();
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-[11px] text-red-200 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                        <span>{t("batch.cancel")}</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onGenerateProxyPreview();
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-amber-500 hover:bg-amber-400 text-[#0f1012] font-semibold text-[11px] active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{t("proxy.generateBtn")}</span>
                  </button>
                )}
                {proxyError && (
                  <p className="text-[10px] text-red-400 max-w-sm break-words">{proxyError}</p>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="h-10 px-4 bg-[#16171b] border-t border-white/[0.07] flex items-center justify-between text-xs shrink-0 gap-3">
        <div className="flex items-center gap-1.5 font-mono tabular-nums text-[12px] min-w-[164px]">
          <TimecodeReadout playhead={playhead} duration={duration} src={src} />
          <span className="text-[#4b5060]">/</span>
          <span className="text-[#6e7485]">
            {formatTimecode(duration, duration >= 3600)}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (e.detail > 0) e.currentTarget.blur();
              playhead.set(Math.max(0, playhead.get() - frameStepSec), "seek");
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
              if (e.detail > 0) e.currentTarget.blur();
              onTogglePlay();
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
              if (e.detail > 0) e.currentTarget.blur();
              playhead.set(Math.min(duration, playhead.get() + frameStepSec), "seek");
            }}
            aria-label={t("player.nextFrameAria")}
            title={t("player.nextFrameTitle")}
            className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
          >
            <SkipForward className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center justify-end gap-1.5 min-w-[164px] shrink-0">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (e.detail > 0) e.currentTarget.blur();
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
              if (e.detail > 0) e.currentTarget.blur();
              onToggleLoopSelection();
            }}
            aria-label={t("player.loopSelection")}
            aria-pressed={loopSelection}
            title={t("player.loopSelectionTitle")}
            className={`p-1.5 rounded-md border active:scale-[0.95] transition-[transform,background-color,border-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer ${
              loopSelection
                ? "bg-amber-500/15 border-amber-500/40 text-amber-300"
                : "bg-transparent border-white/[0.08] text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932]"
            }`}
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (e.detail > 0) e.currentTarget.blur();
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

          <div
            className="relative flex items-center"
            onMouseEnter={() => setIsVolumeOpen(true)}
            onMouseLeave={() => setIsVolumeOpen(false)}
            onFocus={() => setIsVolumeOpen(true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsVolumeOpen(false);
              }
            }}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail > 0) e.currentTarget.blur();
                onToggleMute();
              }}
              aria-label={isMuted ? t("player.unmute") : t("player.mute")}
              aria-pressed={isMuted}
              title={`${isMuted ? t("player.unmute") : t("player.mute")} (M)`}
              className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
            >
              {isMuted || effectiveVolume === 0 ? (
                <VolumeX className="w-3.5 h-3.5 text-[#6e7485]" />
              ) : (
                <Volume2 className="w-3.5 h-3.5" />
              )}
            </button>

            {isVolumeOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute bottom-full left-1/2 -translate-x-1/2 pb-2 z-30"
              >
                <div className="px-2.5 py-2 rounded-lg bg-[#1e2026] border border-white/[0.11] shadow-[0_12px_32px_rgba(0,0,0,0.65)] flex items-center gap-2">
                  <input
                    id="player-volume-slider"
                    name="playerVolume"
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={effectiveVolume}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      onVolumeChange(next);
                      if (isMuted && next > 0) {
                        onToggleMute();
                      }
                    }}
                    onPointerUp={(e) => e.currentTarget.blur()}
                    style={{ ["--slider-pct" as string]: `${volPct}%` }}
                    aria-label={t("player.volumeAria")}
                    className="nle-slider w-20"
                  />
                  <span className="font-mono text-[10px] text-[#c9cdd8] w-7 text-right tabular-nums">
                    {volPct}%
                  </span>
                </div>
              </div>
            )}
          </div>

          {!isAudioOnly && onSnapshot && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail > 0) e.currentTarget.blur();
                onSnapshot();
              }}
              aria-label={t("player.snapshot")}
              title={t("player.snapshotTitle")}
              className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-[#262932] active:scale-[0.95] transition-[transform,color,background-color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400/70 cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5" />
            </button>
          )}

          {!isAudioOnly && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail > 0) e.currentTarget.blur();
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
          )}
        </div>
      </div>
    </div>
  );
};

export const VideoPlayer = React.memo(VideoPlayerComponent);
