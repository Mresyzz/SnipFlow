import React, { useEffect, useState } from "react";
import { X, Keyboard } from "lucide-react";
import { TranslationKey, useI18n } from "../i18n";
import { isTauriRuntime } from "../utils/tauri";

const BUILD_APP_VERSION =
  typeof __APP_VERSION__ === "string" && __APP_VERSION__.length > 0 ? __APP_VERSION__ : "dev";

interface ShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface ShortcutRow {
  keys: string[];
  labelKey: TranslationKey;
}

interface ShortcutGroup {
  titleKey: TranslationKey;
  items: ShortcutRow[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    titleKey: "shortcuts.group.playback",
    items: [
      { keys: ["Space", "K"], labelKey: "shortcuts.item.playPause" },
      { keys: ["J"], labelKey: "shortcuts.item.rewind" },
      { keys: ["L"], labelKey: "shortcuts.item.speed" },
      { keys: ["←", "→"], labelKey: "shortcuts.item.stepFrame" },
      { keys: ["Shift", "← / →"], labelKey: "shortcuts.item.jumpKeyframe" },
      { keys: ["S"], labelKey: "shortcuts.item.skipSilence" },
      { keys: ["R"], labelKey: "shortcuts.item.loopSelection" },
      { keys: ["M"], labelKey: "shortcuts.item.mute" },
    ],
  },
  {
    titleKey: "shortcuts.group.timeline",
    items: [
      { keys: ["I"], labelKey: "shortcuts.item.markIn" },
      { keys: ["O"], labelKey: "shortcuts.item.markOut" },
      { keys: ["X"], labelKey: "shortcuts.item.split" },
      { keys: ["G"], labelKey: "shortcuts.item.mergeNext" },
      { keys: ["Shift", "I"], labelKey: "shortcuts.item.invertClips" },
      { keys: ["Del", "⌫"], labelKey: "shortcuts.item.removeClip" },
      { keys: ["[", "]"], labelKey: "shortcuts.item.jumpClip" },
      { keys: ["H"], labelKey: "shortcuts.item.nextHighlight" },
      { keys: ["+", "-"], labelKey: "shortcuts.item.zoom" },
      { keys: ["0"], labelKey: "shortcuts.item.resetZoom" },
      { keys: ["Ctrl+Z", "Ctrl+Y"], labelKey: "shortcuts.item.undoRedo" },
    ],
  },
  {
    titleKey: "shortcuts.group.file",
    items: [
      { keys: ["Ctrl+O"], labelKey: "shortcuts.item.open" },
      { keys: ["Ctrl+I"], labelKey: "shortcuts.item.info" },
      { keys: ["Ctrl+Shift+L"], labelKey: "shortcuts.item.logs" },
      { keys: ["P"], labelKey: "shortcuts.item.snapshot" },
      { keys: ["Enter"], labelKey: "shortcuts.item.exportRange" },
    ],
  },
];

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ isOpen, onClose }) => {
  const { t } = useI18n();
  const [mounted, setMounted] = useState(false);
  const [appVersion, setAppVersion] = useState<string>(BUILD_APP_VERSION);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    void import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then((ver) => {
        if (active && ver) setAppVersion(ver);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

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
              {t("shortcuts.title")}
            </h2>
          </div>
          <button
            onClick={onClose}
            aria-label={t("shortcuts.closeAria")}
            className="p-1 rounded-md text-[#6e7485] hover:text-[#eceef2] hover:bg-white/[0.07] active:scale-[0.95] transition-[transform,color,background-color] duration-150 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.titleKey}>
              <h3 className="text-[11px] font-medium text-[#6e7485] mb-2">{t(group.titleKey)}</h3>
              <div className="divide-y divide-white/[0.05] rounded-lg bg-[#16171b] border border-white/[0.06]">
                {group.items.map((item) => (
                  <div
                    key={item.labelKey}
                    className="flex items-center justify-between px-3 py-2 text-xs gap-4"
                  >
                    <span className="text-[#c9cdd8]">{t(item.labelKey)}</span>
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
          <span className="font-mono">SnipFlow v{appVersion}</span>
          <span>{t("shortcuts.footerHint")}</span>
        </div>
      </div>
    </div>
  );
};
