import { useEffect } from "react";

interface ShortcutActions {
  enabled?: boolean;
  togglePlay: () => void;
  markIn: () => void;
  markOut: () => void;
  triggerExport: () => void;
  onNextHighlight?: () => void;
  stepFrameForward?: () => void;
  stepFrameBackward?: () => void;
  seekPrevKeyframe?: () => void;
  seekNextKeyframe?: () => void;
  sliceAtPlayhead?: () => void;
  toggleSkipSilencePreview?: () => void;
  cyclePlaybackSpeed?: () => void;
  rewindShuttle?: () => void;
  zoomIn?: () => void;
  zoomOut?: () => void;
  undo?: () => void;
  redo?: () => void;
  openFile?: () => void;
  exportSnapshot?: () => void;
  toggleInspector?: () => void;
  toggleLogs?: () => void;
  deleteCurrentClip?: () => void;
}

export function useShortcuts({
  enabled = true,
  togglePlay,
  markIn,
  markOut,
  triggerExport,
  onNextHighlight,
  stepFrameForward,
  stepFrameBackward,
  seekPrevKeyframe,
  seekNextKeyframe,
  sliceAtPlayhead,
  toggleSkipSilencePreview,
  cyclePlaybackSpeed,
  rewindShuttle,
  zoomIn,
  zoomOut,
  undo,
  redo,
  openFile,
  exportSnapshot,
  toggleInspector,
  toggleLogs,
  deleteCurrentClip,
}: ShortcutActions) {
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
          target.isContentEditable)
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.code === "KeyZ") {
        e.preventDefault();
        if (e.shiftKey && redo) {
          redo();
        } else if (undo) {
          undo();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.code === "KeyY") {
        if (redo) {
          e.preventDefault();
          redo();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.code === "KeyI") {
        if (toggleInspector) {
          e.preventDefault();
          toggleInspector();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "KeyL") {
        if (toggleLogs) {
          e.preventDefault();
          toggleLogs();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.code === "KeyO") {
        if (openFile) {
          e.preventDefault();
          openFile();
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }

      switch (e.code) {
        case "Space":
        case "KeyK":
          e.preventDefault();
          togglePlay();
          break;
        case "KeyJ":
          if (rewindShuttle) {
            e.preventDefault();
            rewindShuttle();
          }
          break;
        case "KeyL":
          if (cyclePlaybackSpeed) {
            e.preventDefault();
            cyclePlaybackSpeed();
          }
          break;
        case "KeyI":
          e.preventDefault();
          markIn();
          break;
        case "KeyO":
          e.preventDefault();
          markOut();
          break;
        case "KeyX":
          if (sliceAtPlayhead) {
            e.preventDefault();
            sliceAtPlayhead();
          }
          break;
        case "KeyS":
          if (toggleSkipSilencePreview) {
            e.preventDefault();
            toggleSkipSilencePreview();
          }
          break;
        case "KeyH":
          if (onNextHighlight) {
            e.preventDefault();
            onNextHighlight();
          }
          break;
        case "KeyP":
          if (exportSnapshot) {
            e.preventDefault();
            exportSnapshot();
          }
          break;
        case "Enter":
          if (
            target?.closest(
              'button, a, [role="menuitem"], [role="menuitemradio"], [role="radio"]'
            )
          ) {
            return;
          }
          e.preventDefault();
          triggerExport();
          break;
        case "Delete":
        case "Backspace":
          if (deleteCurrentClip) {
            e.preventDefault();
            deleteCurrentClip();
          }
          break;
        case "ArrowRight":
          e.preventDefault();
          if (e.shiftKey && seekNextKeyframe) {
            seekNextKeyframe();
          } else if (stepFrameForward) {
            stepFrameForward();
          }
          break;
        case "ArrowLeft":
          e.preventDefault();
          if (e.shiftKey && seekPrevKeyframe) {
            seekPrevKeyframe();
          } else if (stepFrameBackward) {
            stepFrameBackward();
          }
          break;
        case "Equal":
        case "NumpadAdd":
          if (zoomIn) {
            e.preventDefault();
            zoomIn();
          }
          break;
        case "Minus":
        case "NumpadSubtract":
          if (zoomOut) {
            e.preventDefault();
            zoomOut();
          }
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    enabled,
    togglePlay,
    markIn,
    markOut,
    triggerExport,
    onNextHighlight,
    stepFrameForward,
    stepFrameBackward,
    seekPrevKeyframe,
    seekNextKeyframe,
    sliceAtPlayhead,
    toggleSkipSilencePreview,
    cyclePlaybackSpeed,
    rewindShuttle,
    zoomIn,
    zoomOut,
    undo,
    redo,
    openFile,
    exportSnapshot,
    toggleInspector,
    toggleLogs,
    deleteCurrentClip,
  ]);
}
