//! Logging to stderr. Under systemd the `<N>` prefix sets the journal
//! priority; in a terminal the level is spelled out. Nothing here ever
//! receives the agent token: callers log errors and versions, not requests.

use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Error,
    Warn,
    Info,
}

fn under_systemd() -> bool {
    static CELL: OnceLock<bool> = OnceLock::new();
    *CELL.get_or_init(|| std::env::var_os("JOURNAL_STREAM").is_some())
}

pub fn write(level: Level, message: &str) {
    let (prefix, name) = match level {
        Level::Error => ("<3>", "error"),
        Level::Warn => ("<4>", "warning"),
        Level::Info => ("<6>", "info"),
    };
    // One line per record: a multi-line message would lose its priority.
    let message = message.replace('\n', " | ");
    if under_systemd() {
        eprintln!("{prefix}{message}");
    } else {
        eprintln!("{name}: {message}");
    }
}

pub fn error(message: &str) {
    write(Level::Error, message);
}
pub fn warn(message: &str) {
    write(Level::Warn, message);
}
pub fn info(message: &str) {
    write(Level::Info, message);
}
