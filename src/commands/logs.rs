use snipflow::{clear_logs, get_logs_snapshot, record_log, LogsSnapshot};
use tauri::command;

const MAX_FRONTEND_LOG_LEN: usize = 2000;

#[command]
pub async fn get_logs_cmd() -> Result<LogsSnapshot, String> {
    tokio::task::spawn_blocking(get_logs_snapshot)
        .await
        .map_err(|e| format!("Failed to read logs: {e}"))
}

#[command]
pub async fn clear_logs_cmd() -> Result<(), String> {
    tokio::task::spawn_blocking(clear_logs)
        .await
        .map_err(|e| format!("Failed to clear logs task: {e}"))?
        .map_err(|e| format!("Failed to clear logs: {e}"))
}

#[command]
pub async fn append_frontend_log_cmd(
    level: String,
    target: String,
    message: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return;
        }
        let truncated: String = if trimmed.chars().count() > MAX_FRONTEND_LOG_LEN {
            let mut s: String = trimmed.chars().take(MAX_FRONTEND_LOG_LEN).collect();
            s.push_str("...");
            s
        } else {
            trimmed.to_string()
        };
        let target_clean = target.trim();
        record_log(
            &level,
            if target_clean.is_empty() {
                "ui"
            } else {
                target_clean
            },
            &truncated,
        );
    })
    .await
    .map_err(|e| format!("Failed to append frontend log: {e}"))
}
