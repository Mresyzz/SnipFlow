import React, { useEffect, useRef, useState } from "react";
import { CheckCircle2, AlertCircle, Info, AlertTriangle, X, Copy, Check, FolderOpen } from "lucide-react";
import { useI18n } from "../i18n";
import { copyTextToClipboard } from "../utils/clipboard";

export type ToastVariant = "success" | "error" | "info" | "warning";

export interface ToastMessage {
  id: string;
  variant: ToastVariant;
  title: string;
  description?: string;
  elapsedMs?: number;
  filePath?: string;
  durationMs?: number;
}

interface ToastContainerProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
  onOpenPath?: (path: string) => void;
}

const ToastItem: React.FC<{
  toast: ToastMessage;
  onDismiss: (id: string) => void;
  onOpenPath?: (path: string) => void;
}> = ({ toast, onDismiss, onOpenPath }) => {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const [paused, setPaused] = useState(false);

  const defaultDuration =
    toast.durationMs ?? (toast.variant === "error" ? 7000 : toast.filePath ? 6500 : 4200);
  const remainingRef = useRef<number>(defaultDuration);
  const startedAtRef = useRef<number>(Date.now());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    if (paused) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(400, remainingRef.current - elapsed);
      return;
    }

    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(() => {
      onDismiss(toast.id);
    }, remainingRef.current);

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [paused, toast.id, onDismiss]);

  const handleCopyPath = async () => {
    if (!toast.filePath) return;
    if (!(await copyTextToClipboard(toast.filePath))) return;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    setCopied(true);
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  const icon =
    toast.variant === "success" ? (
      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
    ) : toast.variant === "error" ? (
      <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
    ) : toast.variant === "warning" ? (
      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
    ) : (
      <Info className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
    );

  const borderTint =
    toast.variant === "error"
      ? "border-red-500/30"
      : toast.variant === "warning"
      ? "border-amber-500/30"
      : "border-white/[0.1]";

  const formatElapsed = (ms: number) =>
    ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;

  return (
    <div
      data-visible={visible}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      role={toast.variant === "error" ? "alert" : "status"}
      className={`toast-item pointer-events-auto w-[340px] max-w-[calc(100vw-2rem)] rounded-lg bg-[#1e2026]/95 backdrop-blur-md border ${borderTint} shadow-[0_12px_32px_rgba(0,0,0,0.48)] px-3.5 py-2.5 text-xs text-[#eceef2]`}
    >
      <div className="flex items-start gap-2.5">
        {icon}
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-[#eceef2] leading-snug">{toast.title}</span>
            {typeof toast.elapsedMs === "number" && (
              <span className="font-mono text-[10px] tabular-nums text-[#a1a6b4] bg-white/[0.05] px-1.5 py-0.5 rounded shrink-0">
                {formatElapsed(toast.elapsedMs)}
              </span>
            )}
          </div>

          {toast.description && (
            <p className="text-[11px] text-[#a1a6b4] mt-0.5 leading-relaxed break-words max-h-24 overflow-y-auto">
              {toast.description}
            </p>
          )}

          {toast.filePath && (
            <div className="mt-2 flex items-center gap-1.5 bg-[#0f1012]/80 border border-white/[0.06] rounded px-2 py-1">
              <span
                className="font-mono text-[10px] text-[#a1a6b4] truncate flex-1"
                title={toast.filePath}
              >
                {toast.filePath}
              </span>
              {onOpenPath && (
                <button
                  type="button"
                  onClick={() => onOpenPath(toast.filePath!)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-[#eceef2] bg-white/[0.07] hover:bg-white/[0.13] active:scale-[0.97] transition-[transform,background-color] duration-150 shrink-0 cursor-pointer"
                  title={t("common.openFolderTitle")}
                >
                  <FolderOpen className="w-3 h-3 text-amber-400" />
                  <span>{t("common.open")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleCopyPath}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-[#eceef2] bg-white/[0.07] hover:bg-white/[0.13] active:scale-[0.97] transition-[transform,background-color] duration-150 shrink-0 cursor-pointer"
                title={t("common.copyPathTitle")}
              >
                {copied ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span>{t("common.copied")}</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3 text-[#a1a6b4]" />
                    <span>{t("common.copy")}</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>

        <button
          onClick={() => onDismiss(toast.id)}
          aria-label={t("toast.dismissAria")}
          className="text-[#6e7485] hover:text-[#eceef2] p-0.5 rounded hover:bg-white/[0.06] active:scale-[0.95] transition-[transform,color,background-color] duration-150 shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};

export const ToastContainer: React.FC<ToastContainerProps> = ({ toasts, onDismiss, onOpenPath }) => {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed bottom-9 right-4 z-50 flex flex-col gap-2 pointer-events-none"
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} onOpenPath={onOpenPath} />
      ))}
    </div>
  );
};
