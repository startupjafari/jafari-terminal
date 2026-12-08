//! PTY engine of Jafari Terminal (ADR-0004).
//!
//! `portable-pty` opens the pseudo-terminal and spawns the shell; none of its
//! types leak out of this crate. On top of it:
//!
//! * **Unix:** reads and writes go through a non-blocking duplicate of the
//!   master fd registered with Tokio (`AsyncFd`, i.e. epoll/kqueue). There is
//!   no blocking reader thread, so closing can never hang on a read — even if
//!   a `nohup`/`setsid` process keeps the slave side open.
//! * **Windows:** ConPTY pipes are blocking; one reader and one writer thread
//!   per terminal, connected through bounded channels.
//! * **Close procedure** (mandatory, see [`Pty::close`]): release the PTY (a
//!   real tty hangup), give the shell time to exit, then one SIGHUP, then kill
//!   its process group, and report what happened. Signals are not repeated:
//!   a second SIGHUP made bash exit before hanging up its jobs (ADR-0004,
//!   Phase 2 revision). Dropping a [`Pty`] without closing it also kills the
//!   shell, so a forgotten handle cannot leak processes.

#![deny(unsafe_code)]

use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::watch;
use ts_rs::TS;

mod shells;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as sys;
#[cfg(windows)]
use windows as sys;

pub use shells::{ShellSpec, discover_shells};

/// Size of one read from the PTY (ADR-0004: fixed buffer, no unbounded growth).
pub const READ_CHUNK: usize = 64 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum PtyError {
    #[error("cannot open a pseudo-terminal: {0}")]
    Open(String),
    #[error("cannot start {program}: {reason}")]
    Spawn { program: String, reason: String },
    #[error("terminal size {cols}x{rows} is out of range")]
    InvalidSize { cols: u16, rows: u16 },
    #[error("terminal i/o failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("terminal is closed")]
    Closed,
}

pub type PtyResult<T> = Result<T, PtyError>;

#[derive(Clone, Debug)]
pub struct SpawnOptions {
    pub shell: ShellSpec,
    pub cols: u16,
    pub rows: u16,
    /// Working directory; the user's home directory when `None`.
    pub cwd: Option<PathBuf>,
    /// Extra environment on top of the inherited one and the terminal defaults.
    pub env: Vec<(String, String)>,
}

/// How the shell process ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ExitInfo {
    pub code: u32,
    /// Terminating signal name on Unix, if any.
    pub signal: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CloseMethod {
    /// The shell had already exited.
    AlreadyExited,
    /// It exited on hangup (SIGHUP on Unix).
    Hangup,
    /// It had to be killed (process group SIGKILL / TerminateProcess).
    Killed,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CloseReport {
    pub method: CloseMethod,
    pub elapsed_ms: f64,
    pub exit: Option<ExitInfo>,
    /// False if the shell could not be confirmed dead — a defect to report.
    pub confirmed: bool,
}

/// Valid terminal sizes. Zero is rejected (it breaks full-screen programs);
/// the upper bound guards against absurd values from a broken UI.
pub fn validate_size(cols: u16, rows: u16) -> PtyResult<()> {
    if (2..=1000).contains(&cols) && (1..=500).contains(&rows) {
        Ok(())
    } else {
        Err(PtyError::InvalidSize { cols, rows })
    }
}

/// A running shell on a pseudo-terminal.
pub struct Pty {
    inner: sys::PtyImpl,
    exit: watch::Receiver<Option<ExitInfo>>,
    pid: Option<u32>,
    closed: bool,
}

impl std::fmt::Debug for Pty {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pty")
            .field("pid", &self.pid)
            .field("exit", &*self.exit.borrow())
            .finish_non_exhaustive()
    }
}

/// Read half: owned by whoever pumps output (the session actor).
pub struct PtyReader(sys::ReaderImpl);

/// Write half: user input to the shell.
#[derive(Clone)]
pub struct PtyWriter(sys::WriterImpl);

impl std::fmt::Debug for PtyReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PtyReader")
    }
}

impl std::fmt::Debug for PtyWriter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PtyWriter")
    }
}

impl Pty {
    /// Starts the shell. Must be called inside a Tokio runtime.
    pub fn spawn(opts: SpawnOptions) -> PtyResult<(Self, PtyReader, PtyWriter)> {
        validate_size(opts.cols, opts.rows)?;
        let (exit_tx, exit_rx) = watch::channel(None);
        let (inner, reader, writer, pid) = sys::spawn(&opts, exit_tx)?;
        tracing::debug!(pid, shell = %opts.shell.program.display(), "pty spawned");
        Ok((
            Self {
                inner,
                exit: exit_rx,
                pid,
                closed: false,
            },
            PtyReader(reader),
            PtyWriter(writer),
        ))
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn resize(&self, cols: u16, rows: u16) -> PtyResult<()> {
        validate_size(cols, rows)?;
        self.inner.resize(cols, rows)
    }

    /// `Some` once the shell has exited.
    pub fn exit_status(&self) -> Option<ExitInfo> {
        self.exit.borrow().clone()
    }

    /// Resolves when the shell exits (immediately if it already has).
    pub async fn wait_exit(&mut self) -> ExitInfo {
        let mut rx = self.exit.clone();
        loop {
            if let Some(info) = rx.borrow_and_update().clone() {
                return info;
            }
            if rx.changed().await.is_err() {
                // The waiter thread is gone without a status: treat as killed.
                return ExitInfo {
                    code: 1,
                    signal: None,
                };
            }
        }
    }

    /// The close procedure (ADR-0004, revised in Phase 2):
    ///
    /// 1. **real hangup** — release our side of the PTY. The kernel sends
    ///    SIGHUP to the shell and its foreground job and wakes a shell
    ///    blocked in `poll()`, so bash handles the hangup properly and
    ///    forwards it to its background jobs. (Phase 2 stress test: signalling
    ///    while the master stays open loses the first SIGHUP now and then, and
    ///    a repeated SIGHUP then kills bash *before* it hangs up its jobs —
    ///    background processes leaked in ~1 of 30–100 closes.);
    /// 2. wait up to 2 s for the shell to exit on its own (normally ~10–20 ms;
    ///    no extra signal in between — see above). Then SIGHUP whatever is
    ///    left in its session (Linux): bash now and then exits without
    ///    hanging up its background jobs (~1 of 100 closes);
    /// 3. then SIGHUP it directly once (Windows: no-op), wait 0.5 s;
    /// 4. then kill its whole process group (Windows: terminate).
    ///
    /// The caller must not keep a read or write in flight during `close`
    /// (the session actor stops pumping first); otherwise the fd only closes
    /// when that operation finishes.
    ///
    /// Processes the user detached on purpose (`nohup`, `setsid`) are left
    /// alone, as in any terminal; they no longer block the close. A job only
    /// `disown`ed stays in the shell's session and gets the SIGHUP on Linux
    /// (step 2); detach it with `nohup` or `setsid` instead.
    pub async fn close(mut self) -> CloseReport {
        let started = Instant::now();
        let report = self.close_inner(started).await;
        self.closed = true;
        tracing::debug!(pid = self.pid, ?report, "pty closed");
        report
    }

    async fn close_inner(&mut self, started: Instant) -> CloseReport {
        let elapsed = |s: Instant| s.elapsed().as_secs_f64() * 1000.0;
        if let Some(exit) = self.exit_status() {
            self.inner.release();
            return CloseReport {
                method: CloseMethod::AlreadyExited,
                elapsed_ms: elapsed(started),
                exit: Some(exit),
                confirmed: true,
            };
        }
        self.inner.release();
        // Give the shell time to handle the hangup itself: an extra SIGHUP
        // that arrives before it has processed the first makes bash die at
        // once *without* hanging up its background jobs.
        if let Ok(exit) = tokio::time::timeout(HANGUP_WINDOW, self.wait_exit()).await {
            // bash does not always hang up its jobs (see step 2 above).
            self.inner.hangup_session_leftovers();
            return CloseReport {
                method: CloseMethod::Hangup,
                elapsed_ms: elapsed(started),
                exit: Some(exit),
                confirmed: true,
            };
        }
        // Not the controlling process, or ignores the tty hangup: signal it.
        self.inner.hangup();
        if let Ok(exit) = tokio::time::timeout(SIGNAL_WAIT, self.wait_exit()).await {
            return CloseReport {
                method: CloseMethod::Hangup,
                elapsed_ms: elapsed(started),
                exit: Some(exit),
                confirmed: true,
            };
        }
        tracing::warn!(
            pid = self.pid,
            "shell ignored hangup; killing its process group"
        );
        self.inner.kill();
        let exit = tokio::time::timeout(KILL_WAIT, self.wait_exit()).await.ok();
        if exit.is_none() {
            tracing::error!(pid = self.pid, "shell still alive after kill");
        }
        CloseReport {
            method: CloseMethod::Killed,
            elapsed_ms: elapsed(started),
            confirmed: exit.is_some(),
            exit,
        }
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        if !self.closed && self.exit.borrow().is_none() {
            // Last resort: never leave a shell behind a dropped handle.
            tracing::warn!(
                pid = self.pid,
                "pty dropped without close(); killing the shell"
            );
            self.inner.kill();
        }
        self.inner.release();
    }
}

impl PtyReader {
    /// Reads the next chunk of output. `Ok(0)` means end of output: the
    /// slave side is gone (or the PTY was released).
    pub async fn read(&mut self, buf: &mut [u8]) -> PtyResult<usize> {
        self.0.read(buf).await
    }
}

impl PtyWriter {
    /// Writes all bytes; waits (asynchronously) while the PTY input buffer is full.
    pub async fn write_all(&self, data: &[u8]) -> PtyResult<()> {
        self.0.write_all(data).await
    }
}

/// How long the shell gets to exit after the tty hangup before we signal it.
const HANGUP_WINDOW: Duration = Duration::from_secs(2);
const SIGNAL_WAIT: Duration = Duration::from_millis(500);
const KILL_WAIT: Duration = Duration::from_secs(2);

/// Environment every Jafari Terminal terminal gets.
pub(crate) fn terminal_env() -> Vec<(String, String)> {
    let mut env = vec![
        ("TERM".to_owned(), "xterm-256color".to_owned()),
        ("COLORTERM".to_owned(), "truecolor".to_owned()),
        ("TERM_PROGRAM".to_owned(), "JafariTerminal".to_owned()),
        (
            "TERM_PROGRAM_VERSION".to_owned(),
            env!("CARGO_PKG_VERSION").to_owned(),
        ),
    ];
    // A GUI app may start without a locale; shells then mangle UTF-8.
    if cfg!(unix)
        && std::env::var_os("LANG").is_none_or(|v| v.is_empty())
        && std::env::var_os("LC_ALL").is_none_or(|v| v.is_empty())
    {
        env.push(("LANG".to_owned(), "C.UTF-8".to_owned()));
    }
    env
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    #[cfg(unix)]
    let var = "HOME";
    #[cfg(windows)]
    let var = "USERPROFILE";
    std::env::var_os(var)
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_are_bounded() {
        assert!(validate_size(80, 24).is_ok());
        assert!(validate_size(0, 24).is_err());
        assert!(validate_size(80, 0).is_err());
        assert!(validate_size(1001, 24).is_err());
        assert!(validate_size(80, 501).is_err());
    }

    #[test]
    fn terminal_env_advertises_capabilities() {
        let env = terminal_env();
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("TERM"), Some("xterm-256color"));
        assert_eq!(get("COLORTERM"), Some("truecolor"));
    }
}
