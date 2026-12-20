use std::path::PathBuf;
use thiserror::Error;

pub type Result<T> = std::result::Result<T, SnipFlowError>;

#[derive(Error, Debug)]
pub enum SnipFlowError {
    #[error("Binary '{binary}' not found")]
    BinaryNotFound { binary: String },

    #[error("File not found: {0}")]
    FileNotFound(PathBuf),

    #[error("Invalid time range: {start:.3}s..{end:.3}s")]
    InvalidTimeRange { start: f64, end: f64 },

    #[error("{command} failed (exit {exit_code:?}):\n{stderr}")]
    CommandExecutionFailed {
        command: String,
        exit_code: Option<i32>,
        stderr: String,
    },

    #[error("Parse error: {0}")]
    ParseError(String),

    #[error("Export cancelled")]
    Cancelled,

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}
