import React, { useEffect, useRef, useState } from "react";
import { Loader2, FolderOpen, Film, Clock, X } from "lucide-react";
import { useI18n } from "../i18n";
import { RecentFileEntry, hasSavedDraft } from "../utils/drafts";
import { invokeTauri, isTauriRuntime } from "../utils/tauri";

interface DropZoneProps {
  onFileSelected: (filePath: string, fileBlobUrl?: string) => void;
  onMultiFilesDropped?: (paths: string[]) => void;
  onOpenBatchQueue?: () => void;
  recentFiles?: RecentFileEntry[];
  onRemoveRecentFile?: (path: string) => void;
  isLoading: boolean;
  onDialogError?: (message: string) => void;
}

export const DropZone: React.FC<DropZoneProps> = ({
  onFileSelected,
  onMultiFilesDropped,
  onOpenBatchQueue,
  recentFiles = [],
  onRemoveRecentFile,
  isLoading,
  onDialogError,
}) => {
  const { t } = useI18n();
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isTauri = isTauriRuntime();

  useEffect(() => {
    if (!isTauri) return;

    let active = true;
    const unlisteners: Array<() => void> = [];

    import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        if (!active) return;
        const uEnter = await listen("tauri://drag-enter", () => setIsDragOver(true));
        const uLeave = await listen("tauri://drag-leave", () => setIsDragOver(false));
        const uDrop = await listen("tauri://drag-drop", () => setIsDragOver(false));
        if (active) {
          unlisteners.push(uEnter, uLeave, uDrop);
        } else {
          uEnter();
          uLeave();
          uDrop();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [isTauri]);

  const handleOpenPicker = async () => {
    if (isLoading) return;

    if (isTauri) {
      try {
        const selected = await invokeTauri<string | null>("select_video_file_cmd");
        if (selected) {
          onFileSelected(selected);
        }
      } catch (err) {
        onDialogError?.(`Native file dialog failed: ${String(err)}`);
      }
      return;
    }

    fileInputRef.current?.click();
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);

    if (isTauri) {
      return;
    }

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      if (e.dataTransfer.files.length > 1 && onMultiFilesDropped) {
        const paths = Array.from(e.dataTransfer.files).map(
          (f) => (f as unknown as { path?: string }).path || f.name
        );
        onMultiFilesDropped(paths);
        return;
      }
      const file = e.dataTransfer.files[0];
      const blobUrl = URL.createObjectURL(file);
      const filePath = (file as unknown as { path?: string }).path || file.name;
      onFileSelected(filePath, blobUrl);
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const file = e.target.files[0];
      const blobUrl = URL.createObjectURL(file);
      const filePath = (file as unknown as { path?: string }).path || file.name;
      onFileSelected(filePath, blobUrl);
      e.target.value = "";
    }
  };

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative flex-1 w-full h-full flex flex-col items-center justify-center bg-[#0f1012] select-none overflow-hidden"
    >
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-4 rounded-xl border transition-[border-color,background-color] duration-150 ${
          isDragOver
            ? "border-dashed border-amber-400/70 bg-amber-500/[0.04]"
            : "border-transparent bg-transparent"
        }`}
      />

      {!isTauri && (
        <input
          id="dropzone-video-input"
          name="videoFile"
          ref={fileInputRef}
          type="file"
          accept="video/mp4,video/x-matroska,video/quicktime,video/webm,audio/*,.mp3,.wav,.m4a,.flac,.ogg,.aac"
          className="hidden"
          onChange={handleFileInputChange}
          disabled={isLoading}
        />
      )}

      {isLoading ? (
        <div className="relative z-10 flex flex-col items-center gap-3 text-center px-6">
          <Loader2 className="w-7 h-7 text-amber-400 animate-spin" />
          <div>
            <p className="text-sm font-medium text-[#eceef2]">{t("drop.analyzingTitle")}</p>
            <p className="text-xs text-[#6e7485] mt-1">{t("drop.analyzingDesc")}</p>
          </div>
        </div>
      ) : (
        <div
          className={`relative z-10 flex flex-col items-center text-center max-w-md w-full mx-4 px-9 py-8 rounded-2xl border bg-[#14151a]/75 shadow-[0_16px_48px_rgba(0,0,0,0.35)] transition-colors duration-150 ${
            isDragOver ? "border-amber-400/45" : "border-white/[0.06]"
          }`}
        >
          <div
            className={`w-12 h-12 rounded-xl flex items-center justify-center mb-5 border transition-[background-color,border-color,color] duration-150 ${
              isDragOver
                ? "bg-amber-500/15 border-amber-400/40 text-amber-300"
                : "bg-[#16171b] border-white/[0.08] text-[#a1a6b4]"
            }`}
          >
            <Film className="w-5 h-5" />
          </div>

          <h1 className="text-[15px] font-medium text-[#eceef2] tracking-[-0.01em]">
            {isDragOver ? t("drop.releaseToOpen") : t("drop.dropHere")}
          </h1>

          <p className="text-xs text-[#6e7485] mt-1.5 leading-relaxed">
            {t("drop.subtitle")}
          </p>

          <button
            type="button"
            onClick={handleOpenPicker}
            className="mt-5 inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#0f1012] text-xs font-semibold shadow-sm active:scale-[0.97] transition-[transform,background-color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f1012] cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>{t("drop.openButton")}</span>
          </button>

          <div className="mt-6 flex items-center gap-2.5 text-[11px] font-mono text-[#6e7485]">
            <span>MP4 · MOV · MKV · WebM · MP3 · WAV</span>
            <span className="text-white/[0.12]">|</span>
            <span>Ctrl+O</span>
          </div>

          {onOpenBatchQueue && (
            <button
              type="button"
              onClick={onOpenBatchQueue}
              className="mt-3 text-[11px] text-[#8d94a5] hover:text-[#eceef2] underline-offset-4 hover:underline transition-colors duration-150 cursor-pointer"
            >
              {t("app.batchQueueButton")}
            </button>
          )}

          {recentFiles.length > 0 && (
            <div className="mt-5 w-full pt-4 border-t border-white/[0.06] text-left">
              <div className="flex items-center gap-1.5 text-[10px] font-medium text-[#6e7485] mb-1.5 px-1">
                <Clock className="w-3 h-3" />
                <span>{t("drop.recentHeading")}</span>
              </div>
              <div className="space-y-1">
                {recentFiles.slice(0, 5).map((item) => {
                  const hasDraft = hasSavedDraft(item.path);
                  return (
                    <div
                      key={item.path}
                      className="group flex items-center justify-between gap-2 px-2 py-1 rounded-md hover:bg-[#1e2026] transition-colors duration-150"
                    >
                      <button
                        type="button"
                        onClick={() => onFileSelected(item.path)}
                        title={item.path}
                        className="flex items-center gap-2 min-w-0 flex-1 text-left text-[11px] text-[#c9cdd8] hover:text-[#eceef2] cursor-pointer"
                      >
                        <span className="truncate">{item.name}</span>
                        {hasDraft && (
                          <span
                            title={t("drop.recentDraftBadge")}
                            className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[9px] font-medium border border-amber-500/25 leading-none"
                          >
                            {t("drop.recentDraftBadge")}
                          </span>
                        )}
                      </button>
                      {onRemoveRecentFile && (
                        <button
                          type="button"
                          onClick={() => onRemoveRecentFile(item.path)}
                          aria-label={t("drop.removeRecentAria")}
                          className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded text-[#6e7485] hover:text-[#eceef2] hover:bg-white/[0.07] transition-opacity duration-150 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
