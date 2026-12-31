import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  X,
  FileText,
  Upload,
  Search,
  Sparkles,
  CheckSquare,
  ListOrdered,
  Scissors,
  Loader2,
  Cpu,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import type { TranscriptCue, TranscriptDocument, WhisperStatus } from "../types";
import {
  buildTranscriptCutSegments,
  generateTitledChapters,
  parseCustomFillersInput,
  parseTranscriptClient,
  recomputeFillerFlags,
} from "../utils/transcript";
import { invokeTauri } from "../utils/tauri";
import { copyTextToClipboard } from "../utils/clipboard";
import { useI18n } from "../i18n";

interface TranscriptModalProps {
  isOpen: boolean;
  onClose: () => void;
  filePath: string | null;
  duration: number;
  selectedTrackIndex: number;
  silencePaddingSec: number;
  isTauri: boolean;
  transcriptDoc: TranscriptDocument | null;
  onTranscriptChange: (doc: TranscriptDocument | null) => void;
  onJumpToTime: (time: number) => void;
  onApplySegments: (segments: [number, number][]) => void;
  onNotify: (variant: "success" | "info" | "warning" | "error", title: string, description?: string) => void;
}

function formatCueTime(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.floor((safe % 1) * 10);
  const base = `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}.${ms}`;
  return hrs > 0 ? `${hrs.toString().padStart(2, "0")}:${base}` : base;
}

export const TranscriptModal: React.FC<TranscriptModalProps> = ({
  isOpen,
  onClose,
  filePath,
  duration,
  selectedTrackIndex,
  silencePaddingSec,
  isTauri,
  transcriptDoc,
  onTranscriptChange,
  onJumpToTime,
  onApplySegments,
  onNotify,
}) => {
  const { t } = useI18n();
  const browserInputRef = useRef<HTMLInputElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [fillerInput, setFillerInput] = useState("");
  const [keptSet, setKeptSet] = useState<Set<number>>(new Set());
  const [showWhisperPanel, setShowWhisperPanel] = useState(false);
  const [whisperStatus, setWhisperStatus] = useState<WhisperStatus | null>(null);
  const [whisperModelPath, setWhisperModelPath] = useState<string>("");
  const [whisperLang, setWhisperLang] = useState<string>("auto");
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const customFillers = useMemo(() => parseCustomFillersInput(fillerInput), [fillerInput]);

  useEffect(() => {
    if (!isOpen) {
      setMounted(false);
      return;
    }
    const raf = requestAnimationFrame(() => setMounted(true));
    if (isTauri) {
      void invokeTauri<WhisperStatus>("check_whisper_status_cmd")
        .then((status) => {
          setWhisperStatus(status);
          if (status.default_model) {
            setWhisperModelPath((prev) => prev || status.default_model || "");
          }
        })
        .catch(() => {});
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isTranscribing) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, isTauri, isTranscribing, onClose]);

  useEffect(() => {
    if (!transcriptDoc) {
      setKeptSet(new Set());
      return;
    }
    setKeptSet(new Set(transcriptDoc.cues.map((c) => c.index)));
  }, [transcriptDoc?.source_format, transcriptDoc?.cues.length]);

  const cues: TranscriptCue[] = transcriptDoc?.cues ?? [];
  const filteredCues = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return cues;
    return cues.filter((c) => c.text.toLowerCase().includes(q));
  }, [cues, searchQuery]);

  if (!isOpen) return null;

  const handleImportFile = async () => {
    setErrorMsg(null);
    if (isTauri) {
      try {
        const doc = await invokeTauri<TranscriptDocument | null>("import_transcript_file_cmd", {
          customFillers,
        });
        if (doc) {
          onTranscriptChange(doc);
          setKeptSet(new Set(doc.cues.map((c) => c.index)));
          onNotify(
            "success",
            t("transcript.importedToast", { count: doc.cues.length, fillers: doc.filler_count })
          );
        }
      } catch (err) {
        setErrorMsg(String(err));
      }
    } else {
      browserInputRef.current?.click();
    }
  };

  const handleBrowserFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setErrorMsg(null);
    try {
      const content = await file.text();
      const ext = file.name.split(".").pop() ?? "";
      const doc = parseTranscriptClient(content, ext, customFillers);
      onTranscriptChange(doc);
      setKeptSet(new Set(doc.cues.map((c) => c.index)));
      onNotify(
        "success",
        t("transcript.importedToast", { count: doc.cues.length, fillers: doc.filler_count })
      );
    } catch (err) {
      setErrorMsg(String(err));
    }
  };

  const handleRecomputeFillers = (nextRaw: string) => {
    setFillerInput(nextRaw);
    if (!transcriptDoc) return;
    const nextDoc = recomputeFillerFlags(transcriptDoc, parseCustomFillersInput(nextRaw));
    onTranscriptChange(nextDoc);
  };

  const handlePickWhisperModel = async () => {
    try {
      const picked = await invokeTauri<string | null>("select_whisper_model_cmd");
      if (picked) setWhisperModelPath(picked);
    } catch (err) {
      setErrorMsg(String(err));
    }
  };

  const handleRunWhisper = async () => {
    if (!filePath || !whisperModelPath.trim() || isTranscribing) return;
    setErrorMsg(null);
    setIsTranscribing(true);
    try {
      const doc = await invokeTauri<TranscriptDocument>("transcribe_media_whisper_cmd", {
        filePath,
        modelPath: whisperModelPath.trim(),
        binaryPath: whisperStatus?.binary_path ?? null,
        language: whisperLang === "auto" ? null : whisperLang,
        trackIndex: selectedTrackIndex,
        customFillers,
      });
      onTranscriptChange(doc);
      setKeptSet(new Set(doc.cues.map((c) => c.index)));
      onNotify(
        "success",
        t("transcript.importedToast", { count: doc.cues.length, fillers: doc.filler_count })
      );
    } catch (err) {
      if (!String(err).includes("ANALYSIS_CANCELLED")) {
        setErrorMsg(String(err));
      }
    } finally {
      setIsTranscribing(false);
    }
  };

  const handleCancelWhisper = async () => {
    if (isTauri) {
      await invokeTauri("cancel_transcribe_cmd").catch(() => {});
    }
  };

  const handleToggleCue = (idx: number) => {
    setKeptSet((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const handleRemoveFillers = () => {
    if (!transcriptDoc) return;
    const nextKept = transcriptDoc.cues.filter((c) => !c.is_filler).map((c) => c.index);
    setKeptSet(new Set(nextKept));
  };

  const handleSelectAll = () => {
    if (!transcriptDoc) return;
    setKeptSet(new Set(transcriptDoc.cues.map((c) => c.index)));
  };

  const handleApplyToTimeline = () => {
    if (!transcriptDoc) return;
    const segs = buildTranscriptCutSegments(
      transcriptDoc.cues,
      Array.from(keptSet),
      duration,
      silencePaddingSec,
      0.15
    );
    if (segs.length === 0) {
      setErrorMsg(t("transcript.noKeptError"));
      return;
    }
    onApplySegments(segs);
    onClose();
  };

  const handleCopyTitledChapters = async () => {
    if (!transcriptDoc) return;
    const segs = buildTranscriptCutSegments(
      transcriptDoc.cues,
      Array.from(keptSet),
      duration,
      silencePaddingSec,
      0.15
    );
    if (segs.length === 0) return;
    const text = generateTitledChapters(segs, transcriptDoc.cues);
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (ok) {
      onNotify("success", t("toast.chaptersCopied", { count: segs.length }));
    }
  };

  return (
    <div
      data-open={mounted}
      onClick={() => {
        if (!isTranscribing) onClose();
      }}
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
    >
      <div
        data-open={mounted}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="transcript-modal-title"
        className="modal-panel w-full max-w-2xl bg-[#1e2026] border border-white/[0.1] rounded-xl shadow-[0_24px_60px_rgba(0,0,0,0.65)] overflow-hidden flex flex-col max-h-[85vh]"
      >
        {!isTauri && (
          <input
            ref={browserInputRef}
            type="file"
            accept=".srt,.vtt,.json,text/plain,application/json"
            className="hidden"
            onChange={(e) => void handleBrowserFileSelected(e)}
          />
        )}

        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.07]">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="w-4 h-4 text-amber-400 shrink-0" />
            <h2 id="transcript-modal-title" className="text-[13px] font-semibold text-[#eceef2] truncate">
              {t("transcript.title")}
            </h2>
            {transcriptDoc && (
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#262932] text-[#a1a6b4] border border-white/[0.07] tabular-nums shrink-0">
                {transcriptDoc.source_format.toUpperCase()} · {keptSet.size}/{cues.length}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={isTranscribing}
            onClick={onClose}
            aria-label={t("transcript.closeAria")}
            className="p-1 rounded-md text-[#6e7485] hover:text-[#eceef2] hover:bg-white/[0.07] disabled:opacity-30 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-4 py-2.5 bg-[#16171b] border-b border-white/[0.06] space-y-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isTranscribing}
              onClick={() => void handleImportFile()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] font-medium disabled:opacity-40 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 text-amber-400" />
              <span>{t("transcript.importBtn")}</span>
            </button>

            {isTauri && (
              <button
                type="button"
                onClick={() => setShowWhisperPanel((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] border border-white/[0.08] text-[#c9cdd8] cursor-pointer"
              >
                <Cpu className="w-3.5 h-3.5 text-sky-400" />
                <span>{t("transcript.whisperToggle")}</span>
                {showWhisperPanel ? (
                  <ChevronUp className="w-3 h-3" />
                ) : (
                  <ChevronDown className="w-3 h-3" />
                )}
              </button>
            )}

            <div className="flex-1 min-w-[140px] flex items-center gap-1.5 px-2 py-1 rounded-md bg-[#0f1012] border border-white/[0.07]">
              <Search className="w-3 h-3 text-[#6e7485] shrink-0" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("transcript.searchPlaceholder")}
                className="w-full bg-transparent text-[#eceef2] placeholder-[#6e7485] focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[#8d94a5] shrink-0">{t("transcript.customFillersLabel")}</span>
            <input
              type="text"
              value={fillerInput}
              onChange={(e) => handleRecomputeFillers(e.target.value)}
              placeholder={t("transcript.customFillersPlaceholder")}
              className="flex-1 min-w-0 px-2 py-1 rounded-md bg-[#0f1012] border border-white/[0.07] text-[#eceef2] placeholder-[#6e7485] focus:outline-none focus:border-amber-400/50"
            />
          </div>

          {isTauri && showWhisperPanel && (
            <div className="p-2.5 rounded-lg bg-[#0f1012] border border-white/[0.07] space-y-2">
              <div className="flex items-center justify-between gap-2 text-[10px] text-[#8d94a5]">
                <span>
                  {whisperStatus?.available
                    ? t("transcript.whisperReady", {
                        bin: whisperStatus.binary_path?.split(/[/\\]/).pop() ?? "whisper-cli",
                      })
                    : t("transcript.whisperMissing")}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={whisperModelPath}
                  onChange={(e) => setWhisperModelPath(e.target.value)}
                  placeholder={t("transcript.modelPathPlaceholder")}
                  className="flex-1 min-w-[160px] px-2 py-1 rounded bg-[#16171b] border border-white/[0.08] font-mono text-[10px] text-[#eceef2] placeholder-[#6e7485] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handlePickWhisperModel()}
                  className="px-2 py-1 rounded bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] cursor-pointer"
                >
                  {t("export.choose")}
                </button>
                <select
                  value={whisperLang}
                  onChange={(e) => setWhisperLang(e.target.value)}
                  className="px-2 py-1 rounded bg-[#16171b] border border-white/[0.08] text-[#eceef2] focus:outline-none"
                >
                  <option value="auto">Auto</option>
                  <option value="zh">zh</option>
                  <option value="en">en</option>
                  <option value="ja">ja</option>
                  <option value="ko">ko</option>
                  <option value="de">de</option>
                  <option value="es">es</option>
                  <option value="fr">fr</option>
                </select>
                {isTranscribing ? (
                  <button
                    type="button"
                    onClick={() => void handleCancelWhisper()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200 cursor-pointer"
                  >
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>{t("batch.cancel")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!filePath || !whisperStatus?.available || !whisperModelPath.trim()}
                    onClick={() => void handleRunWhisper()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-sky-200 font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Cpu className="w-3 h-3" />
                    <span>{t("transcript.transcribeBtn")}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="px-2.5 py-1.5 rounded bg-red-500/15 border border-red-500/30 text-red-300 text-[10px]">
              {errorMsg}
            </div>
          )}
        </div>

        <div className="flex-1 min-h-[220px] overflow-y-auto bg-[#0f1012] p-3 space-y-1">
          {cues.length === 0 ? (
            <div className="h-full min-h-[190px] flex flex-col items-center justify-center text-center text-xs text-[#6e7485] gap-2 px-6">
              <FileText className="w-6 h-6 text-[#4b5060]" />
              <p>{t("transcript.empty")}</p>
            </div>
          ) : filteredCues.length === 0 ? (
            <div className="h-full min-h-[160px] flex items-center justify-center text-xs text-[#6e7485]">
              {t("transcript.noMatches")}
            </div>
          ) : (
            filteredCues.map((cue) => {
              const checked = keptSet.has(cue.index);
              return (
                <div
                  key={cue.index}
                  className={`flex items-start gap-2.5 px-2.5 py-1.5 rounded-md border text-xs transition-colors duration-100 ${
                    checked
                      ? "bg-[#16171b] border-white/[0.06]"
                      : "bg-[#121316] border-transparent opacity-50"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => handleToggleCue(cue.index)}
                    className="mt-0.5 accent-amber-500 cursor-pointer shrink-0"
                  />
                  <button
                    type="button"
                    onClick={() => onJumpToTime(cue.start)}
                    className="font-mono text-[10px] text-amber-300/90 hover:text-amber-200 tabular-nums shrink-0 mt-0.5 cursor-pointer"
                  >
                    {formatCueTime(cue.start)}
                  </button>
                  <span
                    className={`flex-1 min-w-0 leading-relaxed break-words ${
                      checked ? "text-[#eceef2]" : "text-[#6e7485] line-through"
                    }`}
                  >
                    {cue.text}
                  </span>
                  {cue.is_filler && (
                    <span className="shrink-0 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-[9px] font-medium text-amber-300">
                      {t("transcript.fillerBadge")}
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="px-4 py-2.5 border-t border-white/[0.07] bg-[#16171b] flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!transcriptDoc || transcriptDoc.filler_count === 0}
              onClick={handleRemoveFillers}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <Sparkles className="w-3 h-3 text-amber-400" />
              <span>
                {t("transcript.removeFillersBtn", { count: transcriptDoc?.filler_count ?? 0 })}
              </span>
            </button>
            <button
              type="button"
              disabled={!transcriptDoc}
              onClick={handleSelectAll}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#1e2026] hover:bg-[#262932] border border-white/[0.08] text-[#c9cdd8] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <CheckSquare className="w-3 h-3" />
              <span>{t("transcript.selectAllBtn")}</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!transcriptDoc || keptSet.size === 0}
              onClick={() => void handleCopyTitledChapters()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#262932] hover:bg-[#303440] border border-white/[0.08] text-[#eceef2] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <ListOrdered className="w-3 h-3 text-[#a1a6b4]" />
              <span>{t("export.copyChapters")}</span>
            </button>
            <button
              type="button"
              disabled={!transcriptDoc || keptSet.size === 0}
              onClick={handleApplyToTimeline}
              className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-amber-500 hover:bg-amber-400 text-[#0f1012] font-semibold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <Scissors className="w-3 h-3" />
              <span>{t("transcript.applyBtn")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
