import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  X,
  ScrollText,
  RefreshCw,
  Copy,
  Check,
  Trash2,
  FolderOpen,
  Search,
} from "lucide-react";
import { LogEntry } from "../types";
import { useI18n } from "../i18n";

interface LogsModalProps {
  isOpen: boolean;
  onClose: () => void;
  entries: LogEntry[];
  logFilePath: string | null;
  isLoading: boolean;
  onRefresh: () => void;
  onClear: () => void;
  onOpenLogFolder?: (path: string) => void;
}

type LogFilterLevel = "ALL" | "INFO" | "WARN" | "ERROR";

function formatShortTime(utcTs: string): string {
  const spaceIdx = utcTs.indexOf(" ");
  if (spaceIdx === -1) return utcTs;
  return utcTs.slice(spaceIdx + 1).replace(/Z$/i, "");
}

function levelBadgeStyle(level: string): string {
  switch (level.toUpperCase()) {
    case "ERROR":
      return "bg-red-500/15 text-red-300 border-red-500/30";
    case "WARN":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "INFO":
      return "bg-sky-500/10 text-sky-300 border-sky-500/25";
    default:
      return "bg-white/[0.06] text-[#9aa0ae] border-white/[0.09]";
  }
}

export const LogsModal: React.FC<LogsModalProps> = ({
  isOpen,
  onClose,
  entries,
  logFilePath,
  isLoading,
  onRefresh,
  onClear,
  onOpenLogFolder,
}) => {
  const { t } = useI18n();
  const [mounted, setMounted] = useState(false);
  const [filter, setFilter] = useState<LogFilterLevel>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedAll, setCopiedAll] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchQueryRef = useRef("");
  searchQueryRef.current = searchQuery;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setMounted(false);
      setSearchQuery("");
      setCopiedAll(false);
      return;
    }

    const raf = requestAnimationFrame(() => setMounted(true));
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (searchQueryRef.current.trim().length > 0) {
          setSearchQuery("");
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, onClose]);

  const levelCounts = useMemo(() => {
    let warn = 0;
    let error = 0;
    for (const entry of entries) {
      const upper = entry.level.toUpperCase();
      if (upper === "WARN") warn += 1;
      else if (upper === "ERROR") error += 1;
    }
    return { WARN: warn, ERROR: error };
  }, [entries]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (filter !== "ALL" && entry.level.toUpperCase() !== filter) {
        return false;
      }
      if (!q) return true;
      return (
        entry.message.toLowerCase().includes(q) ||
        entry.target.toLowerCase().includes(q) ||
        entry.timestamp.toLowerCase().includes(q) ||
        entry.level.toLowerCase().includes(q)
      );
    });
  }, [entries, filter, searchQuery]);

  useEffect(() => {
    if (isOpen && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [isOpen, filteredEntries.length]);

  if (!isOpen) return null;

  const markCopied = () => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    setCopiedAll(true);
    copyTimerRef.current = setTimeout(() => {
      setCopiedAll(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  const handleCopyAll = async () => {
    const text = filteredEntries
      .map((e) => `[${e.timestamp}] [${e.level}] [${e.target}] ${e.message}`)
      .join("\n");
    if (!text) return;

    try {
      await navigator.clipboard.writeText(text);
      markCopied();
      return;
    } catch {
      // Fallback for restricted clipboard contexts
    }

    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;opacity:0;pointer-events:none;";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) {
        markCopied();
      }
    } catch {
      // Clipboard unavailable
    }
  };

  const filterOptions: { value: LogFilterLevel; label: string }[] = [
    { value: "ALL", label: t("logs.filter.all") },
    { value: "INFO", label: t("logs.filter.info") },
    { value: "WARN", label: t("logs.filter.warn") },
    { value: "ERROR", label: t("logs.filter.error") },
  ];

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
        aria-labelledby="logs-modal-title"
        className="modal-panel w-full max-w-3xl bg-[#1e2026] border border-white/[0.1] rounded-xl shadow-[0_24px_60px_rgba(0,0,0,0.65)] overflow-hidden flex flex-col max-h-[84vh]"
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-white/[0.07]">
          <div className="flex items-center gap-2">
            <ScrollText className="w-4 h-4 text-[#a1a6b4]" />
            <h2 id="logs-modal-title" className="text-[13px] font-semibold text-[#eceef2]">
              {t("logs.title")}
            </h2>
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#262932] text-[#a1a6b4] border border-white/[0.07] tabular-nums">
              {t("logs.entryCount", { count: filteredEntries.length })}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex items-center p-0.5 rounded-lg bg-[#0f1012] border border-white/[0.07] text-[11px]">
              {filterOptions.map((opt) => {
                const active = filter === opt.value;
                const countBadge =
                  opt.value === "WARN" && levelCounts.WARN > 0
                    ? levelCounts.WARN
                    : opt.value === "ERROR" && levelCounts.ERROR > 0
                    ? levelCounts.ERROR
                    : 0;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setFilter(opt.value)}
                    className={`px-2 py-0.5 rounded-md font-medium whitespace-nowrap active:scale-[0.98] transition-[transform,background-color,color] duration-150 cursor-pointer ${
                      active
                        ? "bg-[#262932] text-[#eceef2]"
                        : "text-[#6e7485] hover:text-[#c9cdd8]"
                    }`}
                  >
                    <span className="inline-flex items-center gap-1">
                      <span>{opt.label}</span>
                      {countBadge > 0 && (
                        <span
                          className={`tabular-nums text-[10px] font-semibold ${
                            opt.value === "ERROR" ? "text-red-400" : "text-amber-400"
                          }`}
                        >
                          {countBadge}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              aria-label={t("logs.refresh")}
              title={t("logs.refresh")}
              className="p-1.5 rounded-md text-[#a1a6b4] hover:text-[#eceef2] hover:bg-white/[0.07] disabled:opacity-40 active:scale-[0.95] transition-[transform,color,background-color] duration-150 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label={t("logs.closeAria")}
              title={t("inspector.closeTitle")}
              className="p-1 rounded-md text-[#6e7485] hover:text-[#eceef2] hover:bg-white/[0.07] active:scale-[0.95] transition-[transform,color,background-color] duration-150 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Search Bar */}
        <div className="px-4 py-1.5 bg-[#16171b] border-b border-white/[0.06] flex items-center gap-2 shrink-0">
          <Search className="w-3.5 h-3.5 text-[#6e7485] shrink-0" />
          <input
            id="logs-search-input"
            name="logsSearch"
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t("logs.searchPlaceholder")}
            aria-label={t("logs.searchPlaceholder")}
            className="flex-1 min-w-0 bg-transparent text-[11px] text-[#eceef2] placeholder:text-[#6e7485] focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              aria-label={t("logs.clear")}
              className="p-0.5 rounded text-[#6e7485] hover:text-[#eceef2] hover:bg-white/[0.07] transition-colors duration-100 cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Log Content */}
        <div
          ref={listRef}
          className="flex-1 min-h-[260px] overflow-y-auto bg-[#0f1012] p-3 font-mono text-[11px] leading-relaxed select-text space-y-1"
        >
          {filteredEntries.length === 0 ? (
            <div className="h-full min-h-[220px] flex items-center justify-center text-xs font-sans text-[#6e7485]">
              {entries.length === 0 ? t("logs.empty") : t("logs.emptyFiltered")}
            </div>
          ) : (
            filteredEntries.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start gap-2 px-2 py-1 rounded hover:bg-white/[0.03] transition-colors duration-100"
              >
                <span
                  className="text-[10px] text-[#6e7485] tabular-nums shrink-0 pt-[1px]"
                  title={entry.timestamp}
                >
                  {formatShortTime(entry.timestamp)}
                </span>
                <span
                  className={`inline-flex items-center justify-center min-w-[44px] px-1 py-[1px] rounded border text-[9px] font-semibold uppercase tracking-wide shrink-0 ${levelBadgeStyle(
                    entry.level
                  )}`}
                >
                  {entry.level}
                </span>
                <span className="text-[10px] text-[#8d94a5] shrink-0 pt-[1px]">
                  [{entry.target}]
                </span>
                <span className="text-[#d8dce6] break-words whitespace-pre-wrap flex-1 min-w-0">
                  {entry.message}
                </span>
              </div>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 border-t border-white/[0.07] bg-[#16171b] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span className="text-[11px] text-[#6e7485] shrink-0">{t("logs.logFile")}:</span>
            <span
              className="font-mono text-[10px] text-[#a1a6b4] truncate"
              title={logFilePath ?? t("logs.browserOnlyPath")}
            >
              {logFilePath ?? t("logs.browserOnlyPath")}
            </span>
            {logFilePath && onOpenLogFolder && (
              <button
                type="button"
                onClick={() => onOpenLogFolder(logFilePath)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[10px] text-[#eceef2] whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 shrink-0 cursor-pointer"
              >
                <FolderOpen className="w-3 h-3 text-amber-400" />
                <span>{t("logs.openFolder")}</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleCopyAll}
              disabled={filteredEntries.length === 0}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] text-[11px] font-medium disabled:opacity-40 whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer disabled:cursor-not-allowed"
            >
              {copiedAll ? (
                <Check className="w-3 h-3 text-emerald-400" />
              ) : (
                <Copy className="w-3 h-3 text-[#a1a6b4]" />
              )}
              <span>{copiedAll ? t("logs.copied") : t("logs.copyAll")}</span>
            </button>

            <button
              type="button"
              onClick={onClear}
              disabled={entries.length === 0}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#262932] hover:bg-red-500/15 hover:border-red-500/30 border border-white/[0.08] text-[#eceef2] hover:text-red-200 text-[11px] font-medium disabled:opacity-40 whitespace-nowrap active:scale-[0.97] transition-[transform,background-color,border-color,color] duration-150 cursor-pointer disabled:cursor-not-allowed"
            >
              <Trash2 className="w-3 h-3" />
              <span>{t("logs.clear")}</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.09] text-[#eceef2] text-[11px] font-medium whitespace-nowrap active:scale-[0.97] transition-[transform,background-color] duration-150 cursor-pointer"
            >
              {t("inspector.done")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
