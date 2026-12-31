import { useEffect, useRef } from "react";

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
  mergeWithNext?: () => void;
  toggleSkipSilencePreview?: () => void;
  toggleLoopSelection?: () => void;
  toggleMute?: () => void;
  cyclePlaybackSpeed?: () => void;
  rewindShuttle?: () => void;
  zoomIn?: () => void;
  zoomOut?: () => void;
  resetZoom?: () => void;
  undo?: () => void;
  redo?: () => void;
  openFile?: () => void;
  exportSnapshot?: () => void;
  toggleInspector?: () => void;
  toggleLogs?: () => void;
  deleteCurrentClip?: () => void;
  selectPrevClip?: () => void;
  selectNextClip?: () => void;
  invertSegments?: () => void;
}

export function useShortcuts(actions: ShortcutActions) {
  const { enabled = true } = actions;
  const actionsRef = useRef<ShortcutActions>(actions);
  actionsRef.current = actions;

  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const a = actionsRef.current;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable || target.tagName === "TEXTAREA" || target.tagName === "SELECT") {
          return;
        }
        if (target.tagName === "INPUT") {
          const inputType = ((target as HTMLInputElement).type || "text").toLowerCase();
          const nonTextTypes = new Set([
            "range",
            "checkbox",
            "radio",
            "button",
            "submit",
            "reset",
            "file",
          ]);
          if (!nonTextTypes.has(inputType)) {
            return;
          }
          if (
            inputType === "range" &&
            ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.code)
          ) {
            return;
          }
        }
      }

      if ((e.ctrlKey || e.metaKey) && e.code === "KeyZ") {
        e.preventDefault();
        if (e.shiftKey && a.redo) {
          a.redo();
        } else if (a.undo) {
          a.undo();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.code === "KeyY") {
        if (a.redo) {
          e.preventDefault();
          a.redo();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.code === "KeyI") {
        if (a.toggleInspector) {
          e.preventDefault();
          a.toggleInspector();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "KeyL") {
        if (a.toggleLogs) {
          e.preventDefault();
          a.toggleLogs();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.code === "KeyO") {
        if (a.openFile) {
          e.preventDefault();
          a.openFile();
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }

      switch (e.code) {
        case "Space":
          e.preventDefault();
          a.togglePlay();
          break;
        case "KeyK":
          if (e.shiftKey) return;
          e.preventDefault();
          a.togglePlay();
          break;
        case "KeyJ":
          if (e.shiftKey) return;
          if (a.rewindShuttle) {
            e.preventDefault();
            a.rewindShuttle();
          }
          break;
        case "KeyL":
          if (e.shiftKey) return;
          if (a.cyclePlaybackSpeed) {
            e.preventDefault();
            a.cyclePlaybackSpeed();
          }
          break;
        case "KeyI":
          e.preventDefault();
          if (e.shiftKey && a.invertSegments) {
            a.invertSegments();
          } else if (!e.shiftKey) {
            a.markIn();
          }
          break;
        case "KeyO":
          if (e.shiftKey) return;
          e.preventDefault();
          a.markOut();
          break;
        case "KeyX":
          if (e.shiftKey) return;
          if (a.sliceAtPlayhead) {
            e.preventDefault();
            a.sliceAtPlayhead();
          }
          break;
        case "KeyG":
          if (e.shiftKey) return;
          if (a.mergeWithNext) {
            e.preventDefault();
            a.mergeWithNext();
          }
          break;
        case "KeyS":
          if (e.shiftKey) return;
          if (a.toggleSkipSilencePreview) {
            e.preventDefault();
            a.toggleSkipSilencePreview();
          }
          break;
        case "KeyR":
          if (e.shiftKey) return;
          if (a.toggleLoopSelection) {
            e.preventDefault();
            a.toggleLoopSelection();
          }
          break;
        case "KeyM":
          if (e.shiftKey) return;
          if (a.toggleMute) {
            e.preventDefault();
            a.toggleMute();
          }
          break;
        case "KeyH":
          if (e.shiftKey) return;
          if (a.onNextHighlight) {
            e.preventDefault();
            a.onNextHighlight();
          }
          break;
        case "KeyP":
          if (e.shiftKey) return;
          if (a.exportSnapshot) {
            e.preventDefault();
            a.exportSnapshot();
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
          a.triggerExport();
          break;
        case "Delete":
        case "Backspace":
          if (a.deleteCurrentClip) {
            e.preventDefault();
            a.deleteCurrentClip();
          }
          break;
        case "BracketLeft":
          if (a.selectPrevClip) {
            e.preventDefault();
            a.selectPrevClip();
          }
          break;
        case "BracketRight":
          if (a.selectNextClip) {
            e.preventDefault();
            a.selectNextClip();
          }
          break;
        case "ArrowRight":
          e.preventDefault();
          if (e.shiftKey && a.seekNextKeyframe) {
            a.seekNextKeyframe();
          } else if (a.stepFrameForward) {
            a.stepFrameForward();
          }
          break;
        case "ArrowLeft":
          e.preventDefault();
          if (e.shiftKey && a.seekPrevKeyframe) {
            a.seekPrevKeyframe();
          } else if (a.stepFrameBackward) {
            a.stepFrameBackward();
          }
          break;
        case "Equal":
        case "NumpadAdd":
          if (a.zoomIn) {
            e.preventDefault();
            a.zoomIn();
          }
          break;
        case "Minus":
        case "NumpadSubtract":
          if (a.zoomOut) {
            e.preventDefault();
            a.zoomOut();
          }
          break;
        case "Digit0":
        case "Numpad0":
          if (a.resetZoom) {
            e.preventDefault();
            a.resetZoom();
          }
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled]);
}
