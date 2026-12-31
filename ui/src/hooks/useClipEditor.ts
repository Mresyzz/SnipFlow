import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipDraft } from "../types";
import type { TranslationKey } from "../i18n";
import type { PlayheadStore } from "../utils/playheadStore";
import {
  areSegmentListsEqual,
  deleteClipDraft,
  loadClipDraft,
  saveClipDraft,
} from "../utils/drafts";
import {
  buildHighlightSegmentsFromPeaks,
  clampSegmentBounds,
  computeActiveSegmentsWithPadding,
  insertSegmentSorted,
  invertActiveSegments,
  mergeAdjacentSegments,
} from "../utils/timeline";

export type StatusParamValue =
  | string
  | number
  | { key: TranslationKey; params?: Record<string, string | number> };

interface UseClipEditorOptions {
  playhead: PlayheadStore;
  filePath: string | null;
  duration: number;
  isLoading: boolean;
  keyframes: number[];
  silenceIntervals: [number, number][];
  peakHighlights: number[];
  noiseDb: number;
  minSilenceDuration: number;
  silencePaddingSec: number;
  setSilencePaddingSec: (sec: number) => void;
  setStatusKey: (key: TranslationKey, params?: Record<string, StatusParamValue>) => void;
  setStatusTone: (tone: "idle" | "busy" | "error") => void;
}

export function useClipEditor({
  playhead,
  filePath,
  duration,
  isLoading,
  keyframes,
  silenceIntervals,
  peakHighlights,
  noiseDb,
  minSilenceDuration,
  silencePaddingSec,
  setSilencePaddingSec,
  setStatusKey,
  setStatusTone,
}: UseClipEditorOptions) {
  const [activeSegments, setActiveSegments] = useState<[number, number][]>([]);
  const [selectedClipIndex, setSelectedClipIndex] = useState<number | null>(null);
  const [inPoint, setInPoint] = useState<number | null>(null);
  const [outPoint, setOutPoint] = useState<number | null>(null);
  const [undoStack, setUndoStack] = useState<[number, number][][]>([]);
  const [redoStack, setRedoStack] = useState<[number, number][][]>([]);
  const [pendingDraft, setPendingDraft] = useState<ClipDraft | null>(null);

  const selectedClipIndexRef = useRef<number | null>(selectedClipIndex);
  selectedClipIndexRef.current = selectedClipIndex;
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (
      !filePath ||
      duration <= 0 ||
      isLoading ||
      activeSegments.length === 0 ||
      pendingDraft ||
      (undoStack.length === 0 && redoStack.length === 0)
    ) {
      return;
    }
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
    }
    draftSaveTimerRef.current = setTimeout(() => {
      saveClipDraft({
        path: filePath,
        duration,
        activeSegments,
        selectedClipIndex,
        noiseDb,
        minSilenceDuration,
        silencePaddingSec,
        updatedAt: Date.now(),
      });
    }, 500);
  }, [
    filePath,
    duration,
    isLoading,
    activeSegments,
    selectedClipIndex,
    noiseDb,
    minSilenceDuration,
    silencePaddingSec,
    pendingDraft,
    undoStack.length,
    redoStack.length,
  ]);

  const pushUndoSnapshot = useCallback((snapshot: [number, number][]) => {
    setUndoStack((prev) => [...prev.slice(-29), snapshot]);
    setRedoStack([]);
    setPendingDraft(null);
  }, []);

  const resetForNewMedia = useCallback(
    (
      nextPath: string | null,
      nextDuration: number,
      nextSegments: [number, number][],
      checkDraft: boolean
    ) => {
      setUndoStack([]);
      setRedoStack([]);
      setPendingDraft(null);
      setActiveSegments(nextSegments);
      if (nextSegments.length > 0) {
        setSelectedClipIndex(0);
        setInPoint(nextSegments[0][0]);
        setOutPoint(nextSegments[0][1]);
      } else if (nextDuration > 0) {
        setSelectedClipIndex(null);
        setInPoint(0);
        setOutPoint(Math.min(nextDuration, 10));
      } else {
        setSelectedClipIndex(null);
        setInPoint(null);
        setOutPoint(null);
      }
      if (checkDraft && nextPath && nextDuration > 0) {
        const saved = loadClipDraft(nextPath, nextDuration);
        if (saved && !areSegmentListsEqual(saved.activeSegments, nextSegments)) {
          setPendingDraft(saved);
        }
      }
    },
    []
  );

  const applyRescannedSegments = useCallback(
    (updatedActive: [number, number][], pushUndo: boolean = false) => {
      if (pushUndo) {
        setActiveSegments((prev) => {
          pushUndoSnapshot(prev);
          return updatedActive;
        });
      } else {
        setActiveSegments(updatedActive);
      }
      if (updatedActive.length > 0) {
        const idx = pushUndo
          ? 0
          : Math.min(selectedClipIndexRef.current ?? 0, updatedActive.length - 1);
        setSelectedClipIndex(idx);
        setInPoint(updatedActive[idx][0]);
        setOutPoint(updatedActive[idx][1]);
      } else {
        setSelectedClipIndex(null);
      }
    },
    [pushUndoSnapshot]
  );

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) {
      setStatusKey("status.nothingToUndo");
      setStatusTone("idle");
      return;
    }
    const previousState = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, activeSegments]);
    setActiveSegments(previousState);
    if (previousState.length > 0) {
      const idx = Math.min(selectedClipIndex ?? 0, previousState.length - 1);
      setSelectedClipIndex(idx);
      setInPoint(previousState[idx][0]);
      setOutPoint(previousState[idx][1]);
    } else {
      setSelectedClipIndex(null);
    }
    setStatusKey("status.undidEdit", { count: previousState.length });
    setStatusTone("idle");
  }, [undoStack, activeSegments, selectedClipIndex, setStatusKey, setStatusTone]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) {
      setStatusKey("status.nothingToRedo");
      setStatusTone("idle");
      return;
    }
    const nextState = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, activeSegments]);
    setActiveSegments(nextState);
    if (nextState.length > 0) {
      const idx = Math.min(selectedClipIndex ?? 0, nextState.length - 1);
      setSelectedClipIndex(idx);
      setInPoint(nextState[idx][0]);
      setOutPoint(nextState[idx][1]);
    } else {
      setSelectedClipIndex(null);
    }
    setStatusKey("status.redidEdit", { count: nextState.length });
    setStatusTone("idle");
  }, [redoStack, activeSegments, selectedClipIndex, setStatusKey, setStatusTone]);

  const handleUpdateInPoint = useCallback(
    (newIn: number) => {
      if (
        selectedClipIndex !== null &&
        selectedClipIndex >= 0 &&
        selectedClipIndex < activeSegments.length
      ) {
        const currentOut = activeSegments[selectedClipIndex][1];
        const [clampedIn] = clampSegmentBounds(
          activeSegments,
          selectedClipIndex,
          newIn,
          currentOut,
          duration
        );
        setInPoint(clampedIn);
        setActiveSegments((prev) => {
          if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
          const next = [...prev];
          const [s, e] = clampSegmentBounds(
            prev,
            selectedClipIndex,
            newIn,
            prev[selectedClipIndex][1],
            duration
          );
          next[selectedClipIndex] = [s, e];
          return next;
        });
      } else {
        setInPoint(newIn);
      }
    },
    [selectedClipIndex, activeSegments, duration]
  );

  const handleUpdateOutPoint = useCallback(
    (newOut: number) => {
      if (
        selectedClipIndex !== null &&
        selectedClipIndex >= 0 &&
        selectedClipIndex < activeSegments.length
      ) {
        const currentIn = activeSegments[selectedClipIndex][0];
        const [, clampedOut] = clampSegmentBounds(
          activeSegments,
          selectedClipIndex,
          currentIn,
          newOut,
          duration
        );
        setOutPoint(clampedOut);
        setActiveSegments((prev) => {
          if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
          const next = [...prev];
          const [s, e] = clampSegmentBounds(
            prev,
            selectedClipIndex,
            prev[selectedClipIndex][0],
            newOut,
            duration
          );
          next[selectedClipIndex] = [s, e];
          return next;
        });
      } else {
        setOutPoint(newOut);
      }
    },
    [selectedClipIndex, activeSegments, duration]
  );

  const handleSilencePaddingChange = useCallback(
    (newPad: number) => {
      setSilencePaddingSec(newPad);
      if (!filePath || duration <= 0 || silenceIntervals.length === 0) return;
      const nextSegs = computeActiveSegmentsWithPadding(silenceIntervals, duration, newPad);
      if (nextSegs.length > 0) {
        pushUndoSnapshot(activeSegments);
        setActiveSegments(nextSegs);
        const idx = Math.min(selectedClipIndexRef.current ?? 0, nextSegs.length - 1);
        setSelectedClipIndex(idx);
        setInPoint(nextSegs[idx][0]);
        setOutPoint(nextSegs[idx][1]);
      }
      setStatusKey("status.paddingUpdated", {
        ms: Math.round(newPad * 1000),
        count: nextSegs.length,
      });
      setStatusTone("idle");
    },
    [
      filePath,
      duration,
      silenceIntervals,
      activeSegments,
      pushUndoSnapshot,
      setSilencePaddingSec,
      setStatusKey,
      setStatusTone,
    ]
  );

  const handleBuildHighlightReel = useCallback(() => {
    if (peakHighlights.length === 0) {
      setStatusKey("status.noHighlightPeaks");
      setStatusTone("idle");
      return;
    }
    const reelSegments = buildHighlightSegmentsFromPeaks(peakHighlights, duration, 2.5, 4.5);
    if (reelSegments.length === 0) return;

    pushUndoSnapshot(activeSegments);
    setActiveSegments(reelSegments);
    setSelectedClipIndex(0);
    setInPoint(reelSegments[0][0]);
    setOutPoint(reelSegments[0][1]);
    playhead.set(reelSegments[0][0], "seek");
    setStatusKey("status.createdHighlights", { count: reelSegments.length });
    setStatusTone("idle");
  }, [peakHighlights, duration, activeSegments, pushUndoSnapshot, playhead, setStatusKey, setStatusTone]);

  const handleSnapInToKeyframe = useCallback(() => {
    if (keyframes.length === 0 || inPoint === null) return;
    let closest = keyframes[0];
    let minDiff = Math.abs(keyframes[0] - inPoint);
    for (const kf of keyframes) {
      const diff = Math.abs(kf - inPoint);
      if (diff < minDiff) {
        minDiff = diff;
        closest = kf;
      }
    }
    pushUndoSnapshot(activeSegments);
    handleUpdateInPoint(closest);
    playhead.set(closest, "seek");
    setStatusKey("status.snappedInKeyframe", { time: closest.toFixed(3) });
    setStatusTone("idle");
  }, [
    keyframes,
    inPoint,
    activeSegments,
    pushUndoSnapshot,
    handleUpdateInPoint,
    playhead,
    setStatusKey,
    setStatusTone,
  ]);

  const handleSliceAtPlayhead = useCallback(() => {
    if (activeSegments.length === 0) return;
    const now = playhead.get();
    const nextSegments: [number, number][] = [];
    let sliced = false;
    let newSelectedIdx = selectedClipIndex;

    for (let i = 0; i < activeSegments.length; i++) {
      const [s, e] = activeSegments[i];
      if (!sliced && now > s + 0.15 && now < e - 0.15) {
        nextSegments.push([s, now]);
        nextSegments.push([now, e]);
        newSelectedIdx = nextSegments.length - 1;
        sliced = true;
      } else {
        nextSegments.push([s, e]);
      }
    }

    if (sliced) {
      pushUndoSnapshot(activeSegments);
      setActiveSegments(nextSegments);
      if (newSelectedIdx !== null && nextSegments[newSelectedIdx]) {
        setSelectedClipIndex(newSelectedIdx);
        setInPoint(nextSegments[newSelectedIdx][0]);
        setOutPoint(nextSegments[newSelectedIdx][1]);
      }
      setStatusKey("status.splitClipAt", {
        time: now.toFixed(2),
        count: nextSegments.length,
      });
      setStatusTone("idle");
    } else {
      setStatusKey("status.movePlayheadInside");
      setStatusTone("idle");
    }
  }, [activeSegments, playhead, selectedClipIndex, pushUndoSnapshot, setStatusKey, setStatusTone]);

  const handleStripSilence = useCallback(() => {
    if (duration <= 0) return;
    const restoredSegments = computeActiveSegmentsWithPadding(
      silenceIntervals,
      duration,
      silencePaddingSec
    );
    if (restoredSegments.length > 0) {
      pushUndoSnapshot(activeSegments);
      setActiveSegments(restoredSegments);
      setSelectedClipIndex(0);
      setInPoint(restoredSegments[0][0]);
      setOutPoint(restoredSegments[0][1]);
      playhead.set(restoredSegments[0][0], "seek");
      setStatusKey("status.appliedSilenceRemoval", { count: restoredSegments.length });
      setStatusTone("idle");
    } else {
      setStatusKey("status.noSilencesDetected");
      setStatusTone("idle");
    }
  }, [
    silenceIntervals,
    duration,
    silencePaddingSec,
    activeSegments,
    pushUndoSnapshot,
    playhead,
    setStatusKey,
    setStatusTone,
  ]);

  const handleRestoreDraft = useCallback(() => {
    if (!pendingDraft) return;
    pushUndoSnapshot(activeSegments);
    setActiveSegments(pendingDraft.activeSegments);
    const idx = Math.min(
      pendingDraft.selectedClipIndex ?? 0,
      pendingDraft.activeSegments.length - 1
    );
    setSelectedClipIndex(idx);
    setInPoint(pendingDraft.activeSegments[idx][0]);
    setOutPoint(pendingDraft.activeSegments[idx][1]);
    playhead.set(pendingDraft.activeSegments[idx][0], "seek");
    setSilencePaddingSec(pendingDraft.silencePaddingSec);
    setPendingDraft(null);
    setStatusKey("status.draftRestored", { count: pendingDraft.activeSegments.length });
    setStatusTone("idle");
  }, [
    pendingDraft,
    activeSegments,
    pushUndoSnapshot,
    playhead,
    setSilencePaddingSec,
    setStatusKey,
    setStatusTone,
  ]);

  const handleDismissDraft = useCallback(() => {
    if (filePath) deleteClipDraft(filePath);
    setPendingDraft(null);
  }, [filePath]);

  const handleMergeWithNext = useCallback(() => {
    if (
      selectedClipIndex === null ||
      selectedClipIndex < 0 ||
      selectedClipIndex >= activeSegments.length - 1
    ) {
      setStatusKey("status.cannotMergeNext");
      setStatusTone("idle");
      return;
    }
    const merged = mergeAdjacentSegments(activeSegments, selectedClipIndex);
    if (!merged) return;

    pushUndoSnapshot(activeSegments);
    setActiveSegments(merged);
    const [s, e] = merged[selectedClipIndex];
    setInPoint(s);
    setOutPoint(e);
    setStatusKey("status.mergedNextClip", {
      index: selectedClipIndex + 1,
      count: merged.length,
    });
    setStatusTone("idle");
  }, [activeSegments, selectedClipIndex, pushUndoSnapshot, setStatusKey, setStatusTone]);

  const handleSelectSegment = useCallback(
    (idx: number, start: number, end: number) => {
      setSelectedClipIndex(idx);
      setInPoint(start);
      setOutPoint(end);
      playhead.set(start, "seek");
      setStatusKey("status.clipSelected", {
        index: idx + 1,
        start: start.toFixed(2),
        end: end.toFixed(2),
      });
      setStatusTone("idle");
    },
    [playhead, setStatusKey, setStatusTone]
  );

  const handleDoubleClickTimeline = useCallback(
    (time: number) => {
      const idx = activeSegments.findIndex(([s, e]) => time >= s && time <= e);
      if (idx !== -1) {
        const [s, e] = activeSegments[idx];
        handleSelectSegment(idx, s, e);
      }
    },
    [activeSegments, handleSelectSegment]
  );

  const handleRemoveSegment = useCallback(
    (indexToRemove: number) => {
      pushUndoSnapshot(activeSegments);
      const next = activeSegments.filter((_, idx) => idx !== indexToRemove);
      setActiveSegments(next);
      if (next.length === 0) {
        setSelectedClipIndex(null);
      } else if (selectedClipIndex !== null) {
        if (selectedClipIndex === indexToRemove) {
          const nextIdx = Math.min(indexToRemove, next.length - 1);
          setSelectedClipIndex(nextIdx);
          setInPoint(next[nextIdx][0]);
          setOutPoint(next[nextIdx][1]);
        } else if (selectedClipIndex > indexToRemove) {
          setSelectedClipIndex(selectedClipIndex - 1);
        }
      }
      setStatusKey("status.removedClip", { index: indexToRemove + 1 });
      setStatusTone("idle");
    },
    [activeSegments, selectedClipIndex, pushUndoSnapshot, setStatusKey, setStatusTone]
  );

  const handleRestoreGap = useCallback(
    (start: number, end: number) => {
      if (end - start < 0.05) return;
      pushUndoSnapshot(activeSegments);
      const { segments: next, insertedIndex } = insertSegmentSorted(activeSegments, start, end);
      setActiveSegments(next);
      setSelectedClipIndex(insertedIndex);
      setInPoint(start);
      setOutPoint(end);
      playhead.set(start, "seek");
      setStatusKey("status.restoredGap", {
        start: start.toFixed(2),
        end: end.toFixed(2),
        count: next.length,
      });
      setStatusTone("idle");
    },
    [activeSegments, pushUndoSnapshot, playhead, setStatusKey, setStatusTone]
  );

  const canResetClips = duration > 0 && !areSegmentListsEqual(activeSegments, [[0, duration]]);

  const invertedPreviewSegments = useMemo(
    () => (duration > 0 ? invertActiveSegments(activeSegments, duration, 0.15) : []),
    [activeSegments, duration]
  );
  const canInvertClips =
    duration > 0 && activeSegments.length > 0 && invertedPreviewSegments.length > 0;

  const handleInvertSegments = useCallback(() => {
    if (duration <= 0 || !canInvertClips) return;
    pushUndoSnapshot(activeSegments);
    setActiveSegments(invertedPreviewSegments);
    setSelectedClipIndex(0);
    setInPoint(invertedPreviewSegments[0][0]);
    setOutPoint(invertedPreviewSegments[0][1]);
    playhead.set(invertedPreviewSegments[0][0], "seek");
    setStatusKey("status.invertedClips", { count: invertedPreviewSegments.length });
    setStatusTone("idle");
  }, [
    duration,
    canInvertClips,
    activeSegments,
    invertedPreviewSegments,
    pushUndoSnapshot,
    playhead,
    setStatusKey,
    setStatusTone,
  ]);

  const handleResetToFullClip = useCallback(() => {
    if (duration <= 0 || !canResetClips) return;
    pushUndoSnapshot(activeSegments);
    const full: [number, number][] = [[0, duration]];
    setActiveSegments(full);
    setSelectedClipIndex(0);
    setInPoint(0);
    setOutPoint(duration);
    playhead.set(0, "seek");
    setStatusKey("status.resetToFullClip");
    setStatusTone("idle");
  }, [duration, canResetClips, activeSegments, pushUndoSnapshot, playhead, setStatusKey, setStatusTone]);

  const handleMarkIn = useCallback(() => {
    if (duration <= 0) return;
    let nextIn = Math.max(0, Math.min(playhead.get(), duration));
    const curOut = outPoint ?? duration;
    let nextOut = nextIn >= curOut - 0.05 ? Math.min(duration, nextIn + 5.0) : curOut;

    if (
      selectedClipIndex !== null &&
      selectedClipIndex >= 0 &&
      selectedClipIndex < activeSegments.length
    ) {
      [nextIn, nextOut] = clampSegmentBounds(
        activeSegments,
        selectedClipIndex,
        nextIn,
        nextOut,
        duration
      );
    }

    pushUndoSnapshot(activeSegments);
    setInPoint(nextIn);
    setOutPoint(nextOut);
    if (selectedClipIndex !== null) {
      setActiveSegments((prev) => {
        if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
        if (nextOut <= nextIn + 0.05) return prev;
        const next = [...prev];
        next[selectedClipIndex] = [nextIn, nextOut];
        return next;
      });
    }
  }, [duration, playhead, outPoint, activeSegments, selectedClipIndex, pushUndoSnapshot]);

  const handleMarkOut = useCallback(() => {
    if (duration <= 0) return;
    let nextOut = Math.max(0, Math.min(playhead.get(), duration));
    const curIn = inPoint ?? 0;
    let nextIn = nextOut <= curIn + 0.05 ? Math.max(0, nextOut - 5.0) : curIn;

    if (
      selectedClipIndex !== null &&
      selectedClipIndex >= 0 &&
      selectedClipIndex < activeSegments.length
    ) {
      [nextIn, nextOut] = clampSegmentBounds(
        activeSegments,
        selectedClipIndex,
        nextIn,
        nextOut,
        duration
      );
    }

    pushUndoSnapshot(activeSegments);
    setInPoint(nextIn);
    setOutPoint(nextOut);
    if (selectedClipIndex !== null) {
      setActiveSegments((prev) => {
        if (selectedClipIndex < 0 || selectedClipIndex >= prev.length) return prev;
        if (nextOut <= nextIn + 0.05) return prev;
        const next = [...prev];
        next[selectedClipIndex] = [nextIn, nextOut];
        return next;
      });
    }
  }, [duration, playhead, inPoint, activeSegments, selectedClipIndex, pushUndoSnapshot]);

  const handleSelectAdjacentSegment = useCallback(
    (direction: -1 | 1) => {
      if (activeSegments.length === 0) return;
      const now = playhead.get();
      let nextIdx: number;
      if (
        selectedClipIndex !== null &&
        selectedClipIndex >= 0 &&
        selectedClipIndex < activeSegments.length
      ) {
        nextIdx =
          (selectedClipIndex + direction + activeSegments.length) % activeSegments.length;
      } else if (direction > 0) {
        const found = activeSegments.findIndex(([s]) => s > now + 0.05);
        nextIdx = found !== -1 ? found : 0;
      } else {
        let found = -1;
        for (let i = activeSegments.length - 1; i >= 0; i--) {
          if (activeSegments[i][0] < now - 0.05) {
            found = i;
            break;
          }
        }
        nextIdx = found !== -1 ? found : activeSegments.length - 1;
      }
      const [start, end] = activeSegments[nextIdx];
      handleSelectSegment(nextIdx, start, end);
    },
    [activeSegments, selectedClipIndex, playhead, handleSelectSegment]
  );

  const handleTrimDragStart = useCallback(() => {
    pushUndoSnapshot(activeSegments);
  }, [pushUndoSnapshot, activeSegments]);

  const totalKeptSec = useMemo(
    () => activeSegments.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0),
    [activeSegments]
  );
  const savedSec = Math.max(0, duration - totalKeptSec);
  const selectionDurationSec =
    inPoint !== null && outPoint !== null ? Math.max(0, outPoint - inPoint) : null;
  const isMultiClip = activeSegments.length > 1;
  const canMergeNext =
    selectedClipIndex !== null &&
    selectedClipIndex >= 0 &&
    selectedClipIndex < activeSegments.length - 1;
  const minTrimBound =
    selectedClipIndex !== null && selectedClipIndex > 0
      ? activeSegments[selectedClipIndex - 1]?.[1] ?? 0
      : 0;
  const maxTrimBound =
    selectedClipIndex !== null && selectedClipIndex < activeSegments.length - 1
      ? activeSegments[selectedClipIndex + 1]?.[0] ?? duration
      : duration;

  return {
    activeSegments,
    selectedClipIndex,
    inPoint,
    outPoint,
    undoStack,
    redoStack,
    pendingDraft,
    setPendingDraft,
    totalKeptSec,
    savedSec,
    selectionDurationSec,
    isMultiClip,
    canMergeNext,
    canResetClips,
    canInvertClips,
    minTrimBound,
    maxTrimBound,
    pushUndoSnapshot,
    resetForNewMedia,
    applyRescannedSegments,
    handleUndo,
    handleRedo,
    handleUpdateInPoint,
    handleUpdateOutPoint,
    handleSilencePaddingChange,
    handleBuildHighlightReel,
    handleSnapInToKeyframe,
    handleSliceAtPlayhead,
    handleStripSilence,
    handleRestoreDraft,
    handleDismissDraft,
    handleMergeWithNext,
    handleSelectSegment,
    handleDoubleClickTimeline,
    handleRemoveSegment,
    handleRestoreGap,
    handleInvertSegments,
    handleResetToFullClip,
    handleMarkIn,
    handleMarkOut,
    handleSelectAdjacentSegment,
    handleTrimDragStart,
    setActiveSegments,
    setSelectedClipIndex,
    setInPoint,
    setOutPoint,
  };
}
