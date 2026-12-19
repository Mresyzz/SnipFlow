import React, { useEffect, useState } from "react";
import { X, Keyboard } from "lucide-react";

interface ShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface ShortcutRow {
  keys: string[];
  label: string;
}

interface ShortcutGroup {
  title: string;
  items: ShortcutRow[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "Playback",
    items: [
      { keys: ["Space", "K"], label: "Play / Pause" },
      { keys: ["J"], label: "Rewind 2 seconds" },
      { keys: ["L"], label: "Cycle playback speed (1x – 4x)" },
      { keys: ["←", "→"], label: "Step backward / forward 1 frame" },
      { keys: ["Shift", "← / →"], label: "Jump to previous / next I-frame" },
      { keys: ["S"], label: "Toggle skip-silence preview" },
    ],
  },
  {
    title: "Timeline & Editing",
    items: [
      { keys: ["I"], label: "Set In point at playhead" },
      { keys: ["O"], label: "Set Out point at playhead" },
      { keys: ["X"], label: "Split active clip at playhead" },
      { keys: ["Del", "⌫"], label: "Remove selected clip" },
      { keys: ["H"], label: "Jump to next peak highlight" },
      { keys: ["+", "-"], label: "Zoom timeline in / out" },
      { keys: ["Ctrl+Z", "Ctrl+Y"], label: "Undo / Redo clip edit" },
    ],
  },
  {
    title: "File & Export",
    items: [
      { keys: ["Ctrl+O"], label: "Open or switch video" },
      { keys: ["Ctrl+I"], label: "Toggle Media Info" },
      { keys: ["P"], label: "Save frame snapshot" },
      { keys: ["Enter"], label: "Export selected range" },
    ],
  },
];

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ isOpen, onClose }) => {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    if (!isOpen) {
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
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      data-open={mounted}
      onClick={onClose}
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
    >
      <div
        data-open={mounted}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-modal-title"
        className="modal-panel w-full max-w-lg rounded-xl bg-[#1e2026] border border-white/[0.1] shadow-[0_24px_60px_rgba(0,0,0,0.65)] overflow-hidden flex flex-col max-h-[82vh]"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.07]">
          <div className="flex items-center gap-2">
            <Keyboard className="w-4 h-4 text-[#a1a6b4]" />
            <h2 id="shortcuts-modal-title" className="text-[13px] font-semibold text-[#eceef2]">
              Keyboard Shortcuts
            </h2>
          </div>
          <button
            onClick={onClose}
            aria-label="Close shortcuts"
            className="p-1 rounded-md text-[#6e7485] hover:text-[#eceef2] hover:bg-white/[0.07] active:scale-[0.95] transition-[transform,color,background-color] duration-150 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.title}>
              <h3 className="text-[11px] font-medium text-[#6e7485] mb-2">{group.title}</h3>
              <div className="divide-y divide-white/[0.05] rounded-lg bg-[#16171b] border border-white/[0.06]">
                {group.items.map((item) => (
                  <div
                    key={item.label}
                    className="flex items-center justify-between px-3 py-2 text-xs gap-4"
                  >
                    <span className="text-[#c9cdd8]">{item.label}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {item.keys.map((keyLabel, i) => (
                        <React.Fragment key={keyLabel}>
                          {i > 0 && <span className="text-[10px] text-[#6e7485]">/</span>}
                          <kbd className="px-1.5 py-0.5 rounded bg-[#262932] border border-white/[0.09] font-mono text-[10px] text-[#eceef2] leading-none">
                            {keyLabel}
                          </kbd>
                        </React.Fragment>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>

        <div className="px-4 py-2.5 border-t border-white/[0.07] bg-[#16171b] flex items-center justify-between text-[11px] text-[#6e7485]">
          <span className="font-mono">SnipFlow v0.7.5</span>
          <span>Press Esc to close</span>
        </div>
      </div>
    </div>
  );
};
