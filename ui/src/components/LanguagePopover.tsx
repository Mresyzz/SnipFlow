import React, { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { SUPPORTED_LOCALES, useI18n } from "../i18n";

interface LanguagePopoverProps {
  isOpen: boolean;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
}

export const LanguagePopover: React.FC<LanguagePopoverProps> = ({
  isOpen,
  onClose,
  triggerRef,
}) => {
  const { locale, setLocale, t } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setMounted(false);
      return;
    }

    const raf = requestAnimationFrame(() => setMounted(true));

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        panelRef.current &&
        !panelRef.current.contains(target) &&
        (!triggerRef.current || !triggerRef.current.contains(target))
      ) {
        onClose();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, onClose, triggerRef]);

  if (!isOpen) return null;

  return (
    <div
      ref={panelRef}
      data-open={mounted}
      role="menu"
      aria-label={t("app.languageMenuAria")}
      className="popover-surface-up absolute right-0 bottom-[calc(100%+6px)] z-50 w-[212px] rounded-xl bg-[#1e2026] border border-white/[0.11] shadow-[0_18px_44px_rgba(0,0,0,0.65)] overflow-hidden text-xs"
    >
      <div className="px-3 pt-2.5 pb-1.5 text-[10px] font-medium text-[#6e7485] border-b border-white/[0.06]">
        {t("app.languageMenuHeading")}
      </div>
      <div className="p-1.5 space-y-0.5 max-h-[280px] overflow-y-auto">
        {SUPPORTED_LOCALES.map((item) => {
          const selected = locale === item.code;
          return (
            <button
              key={item.code}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              onClick={() => {
                setLocale(item.code);
                onClose();
              }}
              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left active:scale-[0.99] transition-[transform,background-color,color] duration-150 cursor-pointer ${
                selected
                  ? "bg-[#262932] text-[#eceef2] font-medium"
                  : "text-[#c9cdd8] hover:bg-[#262932]/70 hover:text-white"
              }`}
            >
              <span className="truncate">{item.nativeLabel}</span>
              <span className="flex items-center gap-1.5 shrink-0">
                <span className="font-mono text-[10px] text-[#6e7485]">
                  {item.shortTag}
                </span>
                {selected ? (
                  <Check className="w-3.5 h-3.5 text-amber-400" />
                ) : (
                  <span className="w-3.5 h-3.5" aria-hidden="true" />
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
