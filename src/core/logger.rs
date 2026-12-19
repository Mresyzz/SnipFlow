use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use log::{Level, LevelFilter, Log, Metadata, Record};
use serde::{Deserialize, Serialize};

const MAX_MEMORY_LOGS: usize = 500;
const MAX_LOG_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_COLD_LOAD_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntry {
    pub id: u64,
    pub timestamp: String,
    pub level: String,
    pub target: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogsSnapshot {
    pub log_file_path: String,
    pub entries: Vec<LogEntry>,
}

struct LogStore {
    next_id: u64,
    entries: VecDeque<LogEntry>,
}

impl LogStore {
    fn new() -> Self {
        Self {
            next_id: 1,
            entries: VecDeque::with_capacity(MAX_MEMORY_LOGS),
        }
    }
}

static LOG_STORE: OnceLock<Mutex<LogStore>> = OnceLock::new();
static LOGGER_INIT: OnceLock<()> = OnceLock::new();

fn store() -> &'static Mutex<LogStore> {
    LOG_STORE.get_or_init(|| Mutex::new(LogStore::new()))
}

/// Converts a `SystemTime` into an ISO-8601-like UTC timestamp string (`YYYY-MM-DD HH:MM:SS.mmmZ`).
pub fn format_utc_timestamp(time: SystemTime) -> String {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();

    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02} {hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Resolves the platform-specific persistent log file path (`snipflow.log`).
pub fn resolve_log_file_path() -> PathBuf {
    if let Ok(custom_dir) = std::env::var("SNIPFLOW_LOG_DIR") {
        let trimmed = custom_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("snipflow.log");
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local_app_data)
                .join("SnipFlow")
                .join("logs")
                .join("snipflow.log");
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            return PathBuf::from(app_data)
                .join("SnipFlow")
                .join("logs")
                .join("snipflow.log");
        }
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            return PathBuf::from(home)
                .join(".snipflow")
                .join("logs")
                .join("snipflow.log");
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Logs")
                .join("SnipFlow")
                .join("snipflow.log");
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg_state) = std::env::var("XDG_STATE_HOME") {
            let trimmed = xdg_state.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join("snipflow")
                    .join("logs")
                    .join("snipflow.log");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("snipflow")
                .join("logs")
                .join("snipflow.log");
        }
    }

    std::env::temp_dir().join("snipflow").join("snipflow.log")
}

fn normalize_level(level: &str) -> &'static str {
    match level.trim().to_ascii_uppercase().as_str() {
        "ERROR" | "ERR" => "ERROR",
        "WARN" | "WARNING" => "WARN",
        "DEBUG" | "TRACE" => "DEBUG",
        _ => "INFO",
    }
}

fn rotated_backup_path(path: &Path) -> PathBuf {
    let mut backup_os = path.as_os_str().to_os_string();
    backup_os.push(".1");
    PathBuf::from(backup_os)
}

fn rotate_if_needed(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() >= MAX_LOG_FILE_BYTES {
            let backup_path = rotated_backup_path(path);
            let _ = fs::remove_file(&backup_path);
            let _ = fs::rename(path, &backup_path);
        }
    }
}

fn parse_standard_log_line(line: &str) -> Option<(String, String, String, String)> {
    let trimmed = line.strip_prefix('[')?;
    let ts_end = trimmed.find(']')?;
    let timestamp = &trimmed[..ts_end];
    if timestamp.len() != 24
        || !timestamp.ends_with('Z')
        || timestamp.as_bytes().get(4) != Some(&b'-')
        || timestamp.as_bytes().get(10) != Some(&b' ')
    {
        return None;
    }

    let rest = trimmed[ts_end + 1..].strip_prefix(" [")?;
    let lvl_end = rest.find(']')?;
    let level = normalize_level(&rest[..lvl_end]).to_string();

    let rest = rest[lvl_end + 1..].strip_prefix(" [")?;
    let tgt_end = rest.find(']')?;
    let raw_target = rest[..tgt_end].trim();
    let target = if raw_target.is_empty() {
        "app".to_string()
    } else {
        raw_target.to_string()
    };

    let msg_part = &rest[tgt_end + 1..];
    let message = msg_part.strip_prefix(' ').unwrap_or(msg_part).to_string();
    Some((timestamp.to_string(), level, target, message))
}

/// Parses formatted log lines (including multiline continuations) into bounded `LogEntry` items.
pub fn parse_log_entries_from_str(content: &str, max_entries: usize) -> Vec<LogEntry> {
    if max_entries == 0 {
        return Vec::new();
    }

    let mut parsed: VecDeque<LogEntry> = VecDeque::with_capacity(max_entries.min(MAX_MEMORY_LOGS));
    for raw_line in content.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some((timestamp, level, target, message)) = parse_standard_log_line(line) {
            if parsed.len() >= max_entries {
                parsed.pop_front();
            }
            parsed.push_back(LogEntry {
                id: 0,
                timestamp,
                level,
                target,
                message,
            });
        } else if !line.trim().is_empty() {
            if let Some(last) = parsed.back_mut() {
                if !last.message.is_empty() {
                    last.message.push('\n');
                }
                last.message.push_str(line);
            }
        }
    }

    let mut out: Vec<LogEntry> = parsed.into_iter().collect();
    for (idx, entry) in out.iter_mut().enumerate() {
        entry.id = (idx as u64) + 1;
    }
    out
}

fn read_log_tail(path: &Path, max_bytes: usize) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len() as usize;
    if len == 0 {
        return None;
    }
    if len > max_bytes {
        let _ = file.seek(SeekFrom::Start((len - max_bytes) as u64));
    }

    let mut buf = Vec::with_capacity(len.min(max_bytes));
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    if len > max_bytes {
        if let Some(nl) = text.find('\n') {
            return Some(text[nl + 1..].to_string());
        }
    }
    Some(text.into_owned())
}

fn is_debug_enabled() -> bool {
    std::env::var("SNIPFLOW_LOG")
        .map(|v| v.eq_ignore_ascii_case("debug"))
        .unwrap_or(false)
}

fn is_allowed_target(target: &str) -> bool {
    target.starts_with("snipflow")
        || matches!(
            target,
            "app" | "ffmpeg" | "media" | "cut" | "ui" | "cli" | "panic" | "test"
        )
}

struct SnipFlowLogger;

static LOGGER: SnipFlowLogger = SnipFlowLogger;

impl Log for SnipFlowLogger {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        if metadata.level() <= Level::Warn {
            return true;
        }
        if !is_allowed_target(metadata.target()) {
            return false;
        }
        if metadata.level() == Level::Info {
            return true;
        }
        metadata.level() == Level::Debug && is_debug_enabled()
    }

    fn log(&self, record: &Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let level_str = match record.level() {
            Level::Error => "ERROR",
            Level::Warn => "WARN",
            Level::Info => "INFO",
            Level::Debug | Level::Trace => "DEBUG",
        };
        record_log(level_str, record.target(), &record.args().to_string());
    }

    fn flush(&self) {}
}

/// Initializes global logging (in-memory ring buffer + rotating file sink) and panic capture.
pub fn init_logging() {
    let log_path = resolve_log_file_path();
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    LOGGER_INIT.get_or_init(|| {
        if let Some(tail) = read_log_tail(&log_path, MAX_COLD_LOAD_BYTES) {
            let history = parse_log_entries_from_str(&tail, MAX_MEMORY_LOGS);
            if !history.is_empty() {
                let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
                if guard.entries.is_empty() {
                    let next_id = (history.len() as u64) + 1;
                    guard.entries.extend(history);
                    guard.next_id = guard.next_id.max(next_id);
                }
            }
        }

        let _ = log::set_logger(&LOGGER);
        log::set_max_level(if is_debug_enabled() {
            LevelFilter::Debug
        } else {
            LevelFilter::Info
        });

        let prev_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let location = info
                .location()
                .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
                .unwrap_or_else(|| "unknown".to_string());

            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "non-string panic payload".to_string()
            };

            record_log("ERROR", "panic", &format!("Panic at {location}: {payload}"));
            prev_hook(info);
        }));
    });
}

/// Appends a single log entry to both the in-memory ring buffer and the persistent log file.
pub fn record_log(level: &str, target: &str, message: &str) {
    let norm_level = normalize_level(level);
    let clean_target = target.trim();
    let target_label = if clean_target.is_empty() {
        "app"
    } else {
        clean_target
    };
    let clean_message = message.replace("\r\n", "\n").trim_end().to_string();
    let timestamp = format_utc_timestamp(SystemTime::now());

    let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
    let id = guard.next_id;
    guard.next_id += 1;

    let entry = LogEntry {
        id,
        timestamp: timestamp.clone(),
        level: norm_level.to_string(),
        target: target_label.to_string(),
        message: clean_message.clone(),
    };

    if guard.entries.len() >= MAX_MEMORY_LOGS {
        guard.entries.pop_front();
    }
    guard.entries.push_back(entry);

    let log_path = resolve_log_file_path();
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    rotate_if_needed(&log_path);

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = writeln!(file, "[{timestamp}] [{norm_level}] [{target_label}] {clean_message}");
    }
}

/// Returns the current log file path and buffered entries.
pub fn get_logs_snapshot() -> LogsSnapshot {
    let log_path = resolve_log_file_path();
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    LogsSnapshot {
        log_file_path: log_path.to_string_lossy().to_string(),
        entries: guard.entries.iter().cloned().collect(),
    }
}

/// Clears buffered log entries and truncates the active log file.
pub fn clear_logs() -> std::io::Result<()> {
    let log_path = resolve_log_file_path();
    let backup_path = rotated_backup_path(&log_path);
    let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
    guard.entries.clear();
    if log_path.exists() {
        OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&log_path)?;
    }
    if backup_path.exists() {
        let _ = fs::remove_file(&backup_path);
    }
    Ok(())
}
