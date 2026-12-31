import { useCallback, useEffect, useRef, useState } from "react";
import type { ToastMessage, ToastVariant } from "../components/ToastContainer";
import type { LogEntry, LogsSnapshot } from "../types";
import type { TranslationKey } from "../i18n";
import { invokeTauri, isTauriRuntime } from "../utils/tauri";
import { utcNowString } from "../utils/timeline";

interface UseToastsAndLogsOptions {
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  onBeforeOpenLogs?: () => void;
}

export function useToastsAndLogs({ t, onBeforeOpenLogs }: UseToastsAndLogsOptions) {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [logFilePath, setLogFilePath] = useState<string | null>(null);
  const [isLoadingLogs, setIsLoadingLogs] = useState<boolean>(false);
  const [hasUnreadErrors, setHasUnreadErrors] = useState<boolean>(false);
  const [isLogsOpen, setIsLogsOpen] = useState<boolean>(false);

  const toastSeqRef = useRef<number>(0);
  const isLogsOpenRef = useRef<boolean>(isLogsOpen);
  isLogsOpenRef.current = isLogsOpen;
  const localLogSeqRef = useRef<number>(1);
  const localLogsRef = useRef<LogEntry[]>([
    {
      id: 1,
      timestamp: utcNowString(),
      level: "INFO",
      target: "ui",
      message: "SnipFlow UI initialized",
    },
  ]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const logUiEvent = useCallback(
    (level: "INFO" | "WARN" | "ERROR", target: string, message: string) => {
      const clean = message.trim();
      if (!clean) return;

      if (!isLogsOpenRef.current && level === "ERROR") {
        setHasUnreadErrors(true);
      }

      const nextEntry: LogEntry = {
        id: ++localLogSeqRef.current,
        timestamp: utcNowString(),
        level,
        target,
        message: clean,
      };
      localLogsRef.current = [...localLogsRef.current.slice(-499), nextEntry];

      if (isTauriRuntime()) {
        if (isLogsOpenRef.current) {
          setLogEntries((prev) => [...prev.slice(-499), nextEntry]);
        }
        void invokeTauri("append_frontend_log_cmd", { level, target, message: clean })
          .then(async () => {
            if (isLogsOpenRef.current) {
              const snap = await invokeTauri<LogsSnapshot>("get_logs_cmd");
              if (isLogsOpenRef.current) {
                setLogEntries(snap.entries);
                setLogFilePath(snap.log_file_path);
              }
            }
          })
          .catch(() => {});
      } else if (isLogsOpenRef.current) {
        setLogEntries([...localLogsRef.current]);
      }
    },
    []
  );

  useEffect(() => {
    const onWindowError = (event: ErrorEvent) => {
      logUiEvent("ERROR", "ui", event.message || "Unhandled window error");
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason =
        event.reason instanceof Error ? event.reason.message : String(event.reason);
      logUiEvent("ERROR", "ui", `Unhandled promise rejection: ${reason}`);
    };
    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    return () => {
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    };
  }, [logUiEvent]);

  const loadLogs = useCallback(async () => {
    setIsLoadingLogs(true);
    try {
      if (isTauriRuntime()) {
        const snap = await invokeTauri<LogsSnapshot>("get_logs_cmd");
        setLogEntries(snap.entries);
        setLogFilePath(snap.log_file_path);
      } else {
        setLogEntries([...localLogsRef.current]);
        setLogFilePath(null);
      }
    } catch (err) {
      logUiEvent("ERROR", "ui", `Failed to load logs: ${String(err)}`);
    } finally {
      setIsLoadingLogs(false);
    }
  }, [logUiEvent]);

  const handleOpenLogs = useCallback(() => {
    onBeforeOpenLogs?.();
    setHasUnreadErrors(false);
    setIsLogsOpen(true);
    void loadLogs();
  }, [loadLogs, onBeforeOpenLogs]);

  const pushToast = useCallback(
    (payload: {
      variant: ToastVariant;
      title: string;
      description?: string;
      elapsedMs?: number;
      filePath?: string;
      durationMs?: number;
    }) => {
      const id = `toast-${++toastSeqRef.current}`;
      setToasts((prev) => [...prev.slice(-3), { id, ...payload }]);
      if (payload.variant === "error" || payload.variant === "warning") {
        const summary = payload.description
          ? `${payload.title}: ${payload.description}`
          : payload.title;
        logUiEvent(payload.variant === "error" ? "ERROR" : "WARN", "ui", summary);
      }
    },
    [logUiEvent]
  );

  const handleClearLogs = useCallback(async () => {
    try {
      if (isTauriRuntime()) {
        await invokeTauri("clear_logs_cmd");
      }
      localLogsRef.current = [];
      setLogEntries([]);
      setHasUnreadErrors(false);
      pushToast({
        variant: "info",
        title: t("logs.cleared"),
      });
    } catch (err) {
      pushToast({
        variant: "error",
        title: t("logs.title"),
        description: String(err),
      });
    }
  }, [pushToast, t]);

  return {
    toasts,
    dismissToast,
    pushToast,
    logEntries,
    logFilePath,
    isLoadingLogs,
    hasUnreadErrors,
    isLogsOpen,
    setIsLogsOpen,
    isLogsOpenRef,
    loadLogs,
    handleOpenLogs,
    handleClearLogs,
    logUiEvent,
  };
}
