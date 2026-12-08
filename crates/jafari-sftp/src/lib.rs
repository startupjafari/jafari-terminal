//! Jafari Terminal Transfer: SFTP (via `russh-sftp`) and the local file system behind
//! one file model, plus a streaming transfer queue.
//!
//! Safety rules:
//! * a name from a listing or the user is a single path component — never
//!   `..`, `.`, empty, or containing a separator (a hostile server cannot make
//!   a download escape its target directory);
//! * recursive operations never follow symbolic links;
//! * transfers write to a temporary `*.jafari-terminal-part` file and rename it into
//!   place only when complete, so a failed or cancelled transfer never leaves
//!   a truncated file under the real name;
//! * file contents are streamed in bounded chunks, never loaded whole.

#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub mod local;
pub mod ops;
pub mod paths;
pub mod queue;
pub mod remote;
pub mod same_side;

pub use local::LocalFs;
pub use queue::{ConflictPolicy, Direction, TransferInfo, TransferQueue, TransferState};
pub use remote::RemoteFs;

/// Streaming chunk size for transfers.
pub const CHUNK: usize = 256 * 1024;
/// Most entries returned for one directory (guards the UI and memory).
pub const MAX_LIST: usize = 20_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FileEntry {
    pub name: String,
    /// Full path in the side's own syntax (POSIX for remote).
    pub path: String,
    pub kind: EntryKind,
    #[ts(type = "number")]
    pub size: u64,
    /// Modification time, seconds since the Unix epoch.
    #[ts(type = "number | null")]
    pub modified: Option<i64>,
    /// Unix mode bits (`0o755`), when known.
    pub permissions: Option<u32>,
    /// Where a symbolic link points (not followed).
    pub link_target: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum SftpError {
    #[error("no such file or directory: {0}")]
    NotFound(String),
    #[error("permission denied: {0}")]
    PermissionDenied(String),
    #[error("already exists: {0}")]
    Exists(String),
    #[error("invalid path or name: {0}")]
    InvalidPath(String),
    #[error("directory is not empty: {0}")]
    NotEmpty(String),
    #[error("the SFTP connection is closed")]
    Disconnected,
    #[error("transfer cancelled")]
    Cancelled,
    #[error("file is too large to open in the editor: {0}")]
    TooLarge(String),
    #[error("not a text file (binary or not UTF-8): {0}")]
    NotText(String),
    #[error("the file changed since it was opened: {0}")]
    Changed(String),
    /// A copy would be too big to do at once (files, folders or bytes).
    #[error("too much to copy at once: {0}")]
    Limit(String),
    #[error("{0}")]
    Other(String),
}

impl SftpError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "sftp.not_found",
            Self::PermissionDenied(_) => "sftp.permission_denied",
            Self::Exists(_) => "sftp.exists",
            Self::InvalidPath(_) => "sftp.invalid_path",
            Self::NotEmpty(_) => "sftp.not_empty",
            Self::Disconnected => "sftp.disconnected",
            Self::Cancelled => "sftp.cancelled",
            Self::TooLarge(_) => "sftp.too_large",
            Self::NotText(_) => "sftp.not_text",
            Self::Changed(_) => "sftp.changed",
            Self::Limit(_) => "sftp.limit",
            Self::Other(_) => "sftp.failure",
        }
    }

    pub(crate) fn from_io(path: &str, e: std::io::Error) -> Self {
        use std::io::ErrorKind as K;
        match e.kind() {
            K::NotFound => Self::NotFound(path.into()),
            K::PermissionDenied => Self::PermissionDenied(path.into()),
            K::AlreadyExists => Self::Exists(path.into()),
            K::DirectoryNotEmpty => Self::NotEmpty(path.into()),
            K::BrokenPipe | K::ConnectionAborted | K::ConnectionReset | K::UnexpectedEof => {
                Self::Disconnected
            }
            _ if lost_connection(&e.to_string()) => Self::Disconnected,
            _ => Self::Other(format!("{path}: {e}")),
        }
    }

    pub(crate) fn from_sftp(path: &str, e: russh_sftp::client::error::Error) -> Self {
        use russh_sftp::client::error::Error as E;
        use russh_sftp::protocol::StatusCode as S;
        match e {
            E::Status(st) => match st.status_code {
                S::NoSuchFile => Self::NotFound(path.into()),
                S::PermissionDenied => Self::PermissionDenied(path.into()),
                S::ConnectionLost | S::NoConnection => Self::Disconnected,
                _ => Self::Other(format!("{path}: {}", st.error_message)),
            },
            E::Timeout | E::IO(_) => Self::Disconnected,
            other => {
                let text = other.to_string();
                // The channel or SSH connection went away under us.
                if lost_connection(&text) {
                    Self::Disconnected
                } else {
                    Self::Other(format!("{path}: {text}"))
                }
            }
        }
    }
}

pub type SftpResult<T> = Result<T, SftpError>;

/// How russh-sftp words a request whose channel or SSH connection went away
/// under it ("sender dropped": the reply's channel died with the session).
fn lost_connection(text: &str) -> bool {
    ["session closed", "channel closed", "sender dropped"]
        .iter()
        .any(|m| text.contains(m))
}
