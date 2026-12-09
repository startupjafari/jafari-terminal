//! Following sshd's log: journald (`journalctl -f -o json`) or a syslog
//! file (`/var/log/auth.log`, `/var/log/secure`), with a persisted position
//! so a restart neither loses nor repeats lines.
//!
//! Trust: with journald only records written by a root process (`_UID=0`,
//! a field journald sets itself and `journalctl` is asked to match) whose
//! executable is sshd (`_COMM`, when journald could still read it) are
//! parsed, so a local user cannot forge a login with `logger -t sshd`, and
//! neither can `sudo logger`. sshd's logins, refusals and PAM's session
//! close all come from its root process; the unit is not used, because
//! logind moves that process into the user's session scope at login.
//!
//! A syslog file carries no such proof: any local user can write lines
//! into it. There the agent asks the process table instead
//! ([`crate::sshlog::Witness`]): a login is tied to a live root sshd
//! process of that user or its event is marked
//! ([`crate::sshlog::UNVERIFIED`]) and its session is never ended by the
//! agent; a close is believed only once the process is gone. That is best
//! effort — a session shorter than the one-second read interval is
//! indistinguishable from a forged line, and a forged line that names a
//! real session's process before sshd's own line arrives wins. journald is
//! the source to prefer, and the one `auto` picks when it is there.

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::log;
use crate::paths::Paths;
use crate::proc::ProcTable;
use crate::spool::Spool;
use crate::sshlog::{self, Correlator, LogLine, Witness};
use crate::system::{self, System};
use crate::timeutil;

/// How far the log has been read.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Cursor {
    /// Nothing read yet: start at the end of the log.
    #[default]
    None,
    Journal {
        cursor: String,
    },
    File {
        path: String,
        inode: u64,
        offset: u64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LogSource {
    Journald,
    File(PathBuf),
    /// No sshd log to read: logins are not reported.
    None,
}

impl LogSource {
    /// journald when it runs here, else the first syslog file that exists.
    pub fn detect(paths: &Paths) -> Self {
        if paths.journal_dir().is_dir() && system::find_program("journalctl").is_some() {
            return Self::Journald;
        }
        paths
            .auth_logs()
            .into_iter()
            .find(|p| p.is_file())
            .map_or(Self::None, Self::File)
    }

    /// `auto`, `journald`, `none` or `file:/path`.
    pub fn parse(arg: &str, paths: &Paths) -> Result<Self, String> {
        match arg {
            "auto" => Ok(Self::detect(paths)),
            "journald" => Ok(Self::Journald),
            "none" => Ok(Self::None),
            other => match other.strip_prefix("file:") {
                Some(path) if path.starts_with('/') => Ok(Self::File(PathBuf::from(path))),
                _ => Err(format!(
                    "--log-source must be auto, journald, none or file:/absolute/path, not {other:?}"
                )),
            },
        }
    }
}

// ───────────────────────── journald ─────────────────────────

/// One record of `journalctl -o json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JournalEntry {
    pub cursor: String,
    pub at: i64,
    pub pid: Option<u32>,
    pub message: String,
    /// Tagged sshd and written by a root sshd process, as journald itself
    /// saw it.
    pub from_sshd: bool,
}

pub fn decode_journal(line: &str) -> Option<JournalEntry> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let field = |name: &str| value.get(name).and_then(serde_json::Value::as_str);
    let cursor = field("__CURSOR")?.to_owned();
    let micros: i64 = field("__REALTIME_TIMESTAMP")?.parse().ok()?;
    let tag_ok = field("SYSLOG_IDENTIFIER").is_some_and(sshlog::is_sshd_tag);
    // journald reads `_COMM` from /proc when the record arrives; for the
    // last line of a process that is already gone the field is missing.
    let comm_ok = field("_COMM").is_none_or(sshlog::is_sshd_tag);
    Some(JournalEntry {
        cursor,
        at: micros / 1_000_000,
        pid: field("_PID").and_then(|p| p.parse().ok()),
        // A message with bytes that are not UTF-8 arrives as an array of
        // numbers; no sshd line the agent reports looks like that.
        message: field("MESSAGE").unwrap_or_default().to_owned(),
        from_sshd: tag_ok && comm_ok && field("_UID") == Some("0"),
    })
}

/// Arguments of the `journalctl` the follower runs.
pub fn journalctl_args(cursor: &Cursor) -> Vec<String> {
    let mut args: Vec<String> = ["-f", "-q", "--no-pager", "-o", "json"]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    for tag in ["sshd", "sshd-session", "sshd-auth"] {
        args.push("-t".into());
        args.push(tag.into());
    }
    // Trusted field, set by journald from the sender's credentials. Matches
    // on different fields are ANDed with the tags above.
    args.push("_UID=0".into());
    match cursor {
        Cursor::Journal { cursor } => {
            args.push("--after-cursor".into());
            args.push(cursor.clone());
        }
        _ => {
            args.push("-n".into());
            args.push("0".into());
        }
    }
    args
}

// ───────────────────────── syslog file ─────────────────────────

const READ_MAX: u64 = 8 * 1024 * 1024;
const LINE_MAX: usize = 8 * 1024;

/// Reads the lines appended to a log file, across rotation and truncation.
#[derive(Debug)]
pub struct FileTail {
    path: PathBuf,
    inode: u64,
    offset: u64,
}

/// Complete lines of `file` from `offset`; returns the offset behind them.
fn read_lines(file: &mut File, offset: u64, out: &mut Vec<String>) -> io::Result<u64> {
    file.seek(SeekFrom::Start(offset))?;
    let mut buf = Vec::new();
    file.take(READ_MAX).read_to_end(&mut buf)?;
    let consumed = match buf.iter().rposition(|b| *b == b'\n') {
        Some(last) => last + 1,
        // One "line" longer than the read window is not a log line.
        None if buf.len() as u64 == READ_MAX => buf.len(),
        None => 0,
    };
    for line in buf[..consumed].split(|b| *b == b'\n') {
        if !line.is_empty() && line.len() <= LINE_MAX {
            out.push(String::from_utf8_lossy(line).into_owned());
        }
    }
    Ok(offset + consumed as u64)
}

impl FileTail {
    /// Continues at `cursor` when it is for this file; otherwise starts at
    /// the current end (history from before the agent is not reported).
    pub fn resume(path: PathBuf, cursor: &Cursor) -> Self {
        if let Cursor::File {
            path: saved,
            inode,
            offset,
        } = cursor
            && Path::new(saved) == path
        {
            return Self {
                path,
                inode: *inode,
                offset: *offset,
            };
        }
        let (inode, offset) = fs::metadata(&path).map_or((0, 0), |m| (m.ino(), m.len()));
        Self {
            path,
            inode,
            offset,
        }
    }

    pub fn cursor(&self) -> Cursor {
        Cursor::File {
            path: self.path.to_string_lossy().into_owned(),
            inode: self.inode,
            offset: self.offset,
        }
    }

    /// The rotated file that still has our inode (`auth.log.1`,
    /// `secure-20261209` …), to read what was appended before the rotation.
    fn rotated(&self) -> Option<PathBuf> {
        let name = self.path.file_name()?.to_string_lossy().into_owned();
        fs::read_dir(self.path.parent()?)
            .ok()?
            .flatten()
            .map(|e| e.path())
            .find(|p| {
                p != &self.path
                    && p.file_name()
                        .is_some_and(|n| n.to_string_lossy().starts_with(&name))
                    && fs::metadata(p).is_ok_and(|m| m.ino() == self.inode)
            })
    }

    /// New complete lines since the last call.
    pub fn poll(&mut self) -> io::Result<Vec<String>> {
        let mut lines = Vec::new();
        let mut file = match File::open(&self.path) {
            Ok(file) => file,
            // Between rotation and the first new line the file may be gone.
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(lines),
            Err(e) => return Err(e),
        };
        let meta = file.metadata()?;
        if self.inode == 0 {
            self.inode = meta.ino();
            self.offset = 0;
        } else if meta.ino() != self.inode {
            if let Some(old) = self.rotated()
                && let Ok(mut old) = File::open(old)
            {
                let _ = read_lines(&mut old, self.offset, &mut lines);
            }
            self.inode = meta.ino();
            self.offset = 0;
        } else if meta.len() < self.offset {
            // Truncated in place (logrotate copytruncate).
            self.offset = 0;
        }
        self.offset = read_lines(&mut file, self.offset, &mut lines)?;
        Ok(lines)
    }
}

// ───────────────────────── pipeline ─────────────────────────

/// One parsed-enough log record, whatever its source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub at: i64,
    pub pid: Option<u32>,
    pub message: String,
}

/// A position alone (no new events) is saved at most this often; replaying
/// lines that gave no events is harmless.
const CURSOR_SAVE_SECS: u64 = 15;
/// The session table is compared with the process table this often.
const SETTLE_SECS: u64 = 5;

/// Records → events → spool, with the read position in the same write.
#[derive(Debug)]
pub struct Pipeline {
    spool: Arc<Mutex<Spool>>,
    correlator: Correlator,
    saved: Cursor,
    saved_at: Instant,
    /// Last comparison of the session table with the process table.
    settled_at: Option<Instant>,
}

impl Pipeline {
    pub fn new(spool: Arc<Mutex<Spool>>) -> Self {
        Self::build(spool, None)
    }

    /// A pipeline that ties logins to their sshd processes.
    pub fn with_witness(spool: Arc<Mutex<Spool>>, witness: Witness) -> Self {
        Self::build(spool, Some(witness))
    }

    fn build(spool: Arc<Mutex<Spool>>, witness: Option<Witness>) -> Self {
        let (saved, sessions) = spool
            .lock()
            .map(|s| (s.cursor().clone(), s.sessions().to_vec()))
            .unwrap_or_default();
        let correlator = Correlator::new(sessions);
        Self {
            spool,
            correlator: match witness {
                Some(witness) => correlator.with_witness(witness),
                None => correlator,
            },
            saved,
            saved_at: Instant::now(),
            settled_at: None,
        }
    }

    pub fn cursor(&self) -> &Cursor {
        &self.saved
    }

    /// Forgets the read position (the log no longer has it).
    pub fn reset_cursor(&mut self) -> io::Result<()> {
        self.saved = Cursor::None;
        self.saved_at = Instant::now();
        let sessions = self.correlator.sessions().to_vec();
        self.spool
            .lock()
            .map_err(|_| io::Error::other("spool lock poisoned"))?
            .commit(Vec::new(), Cursor::None, sessions)
    }

    /// Feeds `records`, then stores the events together with `cursor` (the
    /// position behind the last record). Returns the number of new events.
    pub fn ingest(&mut self, records: &[Record], cursor: Cursor, now: i64) -> io::Result<usize> {
        let mut events = Vec::new();
        for r in records {
            events.extend(self.correlator.feed(&LogLine {
                at: r.at,
                pid: r.pid,
                message: &r.message,
            }));
        }
        events.extend(self.correlator.flush_stale(now));
        // Sessions against the process table: every few seconds, and at
        // once while a close line waits for its process to go.
        let closing = self
            .correlator
            .sessions()
            .iter()
            .any(|s| s.closing.is_some());
        if closing
            || self
                .settled_at
                .is_none_or(|at| at.elapsed().as_secs() >= SETTLE_SECS)
        {
            events.extend(self.correlator.settle(now));
            self.settled_at = Some(Instant::now());
        }
        let cert_logins = self.correlator.take_cert_logins();
        let count = events.len();
        let moved = cursor != self.saved;
        if count == 0 && !(moved && self.saved_at.elapsed().as_secs() >= CURSOR_SAVE_SECS) {
            return Ok(0);
        }
        let sessions = self.correlator.sessions().to_vec();
        let mut spool = self
            .spool
            .lock()
            .map_err(|_| io::Error::other("spool lock poisoned"))?;
        self.saved = cursor.clone();
        self.saved_at = Instant::now();
        spool.note_cert_logins(&cert_logins);
        spool.commit(events, cursor, sessions)?;
        Ok(count)
    }
}

// ───────────────────────── follower thread ─────────────────────────

/// What the follower needs from the daemon.
pub struct Follower {
    pub paths: Paths,
    pub source: LogSource,
    pub sys: Arc<dyn System>,
    pub spool: Arc<Mutex<Spool>>,
    /// The process table logins are tied to.
    pub procs: Arc<dyn ProcTable>,
    /// Told (without blocking) that new events are queued.
    pub wake: SyncSender<()>,
    /// Last problem reading the log; empty when fine. Reported to the Team
    /// Server with the agent's status.
    pub error: Arc<Mutex<String>>,
}

impl std::fmt::Debug for Follower {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Follower")
            .field("source", &self.source)
            .finish_non_exhaustive()
    }
}

impl Follower {
    fn set_error(&self, message: &str) {
        if let Ok(mut error) = self.error.lock()
            && *error != message
        {
            if !message.is_empty() {
                log::warn(message);
            }
            message.clone_into(&mut error);
        }
    }

    fn store(&self, pipeline: &mut Pipeline, records: &[Record], cursor: Cursor) {
        match pipeline.ingest(records, cursor, timeutil::now()) {
            Ok(0) => {}
            Ok(_) => {
                let _ = self.wake.try_send(());
            }
            Err(e) => self.set_error(&format!("cannot store sshd events: {e}")),
        }
    }

    /// Runs until the process ends.
    pub fn run(self) {
        match self.source.clone() {
            LogSource::None => {}
            LogSource::Journald => self.run_journald(),
            LogSource::File(path) => self.run_file(path),
        }
    }

    fn utc_offset(&self) -> i64 {
        self.sys
            .run("date", &["+%z"])
            .ok()
            .and_then(|o| timeutil::parse_utc_offset(&o.stdout))
            .unwrap_or(0)
    }

    fn run_file(&self, path: PathBuf) {
        let mut pipeline = Pipeline::with_witness(
            self.spool.clone(),
            Witness {
                table: self.procs.clone(),
                forgeable_log: true,
            },
        );
        let mut tail = FileTail::resume(path.clone(), pipeline.cursor());
        let mut offset = self.utc_offset();
        let mut offset_at = Instant::now();
        loop {
            // Daylight saving changes the zone under a long-running agent.
            if offset_at.elapsed() > Duration::from_secs(900) {
                offset = self.utc_offset();
                offset_at = Instant::now();
            }
            match tail.poll() {
                Ok(lines) => {
                    let now = timeutil::now();
                    let records: Vec<Record> = lines
                        .iter()
                        .filter_map(|l| sshlog::parse_syslog_line(l, now, offset))
                        .map(|l| Record {
                            at: l.at,
                            pid: l.pid,
                            message: l.message.to_owned(),
                        })
                        .collect();
                    self.store(&mut pipeline, &records, tail.cursor());
                    self.set_error("");
                }
                Err(e) => self.set_error(&format!("cannot read {}: {e}", path.display())),
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }

    fn run_journald(&self) {
        let mut pipeline = Pipeline::with_witness(
            self.spool.clone(),
            Witness {
                table: self.procs.clone(),
                forgeable_log: false,
            },
        );
        let mut delay = Duration::from_secs(2);
        loop {
            let started = Instant::now();
            let resumed = matches!(pipeline.cursor(), Cursor::Journal { .. });
            let outcome = self.journal_session(&mut pipeline);
            let quick = started.elapsed() < Duration::from_secs(5);
            match outcome {
                Err(e) => self.set_error(&format!("cannot run journalctl: {e}")),
                Ok(()) if quick && resumed => {
                    // journalctl refuses a position that was rotated away.
                    self.set_error(
                        "journalctl did not accept the saved position; continuing from now, \
                         sshd events in between are missing",
                    );
                    let _ = pipeline.reset_cursor();
                }
                Ok(()) => self.set_error("journalctl stopped; restarting it"),
            }
            delay = if quick {
                (delay * 2).min(Duration::from_secs(60))
            } else {
                Duration::from_secs(2)
            };
            std::thread::sleep(delay);
        }
    }

    /// One `journalctl -f` process, until it ends.
    fn journal_session(&self, pipeline: &mut Pipeline) -> io::Result<()> {
        let program = system::find_program("journalctl").ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, "journalctl is not installed")
        })?;
        let mut child = Command::new(program)
            .args(journalctl_args(pipeline.cursor()))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("journalctl has no stdout"))?;
        let (tx, rx) = mpsc::sync_channel::<String>(4096);
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut cursor = pipeline.cursor().clone();
        loop {
            let mut lines = Vec::new();
            match rx.recv_timeout(Duration::from_secs(1)) {
                Ok(line) => {
                    lines.push(line);
                    while lines.len() < 4096 {
                        match rx.try_recv() {
                            Ok(line) => lines.push(line),
                            Err(_) => break,
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            let mut records = Vec::new();
            for entry in lines.iter().filter_map(|l| decode_journal(l)) {
                cursor = Cursor::Journal {
                    cursor: entry.cursor,
                };
                if entry.from_sshd {
                    records.push(Record {
                        at: entry.at,
                        pid: entry.pid,
                        message: entry.message,
                    });
                }
            }
            if !lines.is_empty() {
                self.set_error("");
            }
            self.store(pipeline, &records, cursor.clone());
        }
        let _ = child.wait();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const ACCEPTED: &str = "Accepted publickey for deploy from 172.17.0.1 port 41464 ssh2: ED25519-CERT SHA256:XKTik ID alice@acme/laptop-1/1001 (serial 1001) CA ED25519 SHA256:yEEv8";

    fn journal(uid: &str, tag: &str, cursor: &str, message: &str) -> String {
        serde_json::json!({
            "__CURSOR": cursor,
            "__REALTIME_TIMESTAMP": "1796811072123456",
            "_PID": "812",
            "_UID": uid,
            "_SYSTEMD_UNIT": "session-4.scope",
            "SYSLOG_IDENTIFIER": tag,
            "MESSAGE": message,
        })
        .to_string()
    }

    #[test]
    fn journal_records_are_decoded_and_only_root_written_ones_are_trusted() {
        let e = decode_journal(&journal("0", "sshd", "s=1;i=a", ACCEPTED)).unwrap();
        assert_eq!((e.at, e.pid, e.from_sshd), (1_796_811_072, Some(812), true));
        assert_eq!(e.cursor, "s=1;i=a");
        assert_eq!(e.message, ACCEPTED);
        for (uid, tag, trusted) in [
            ("0", "sshd-session", true),
            ("0", "sshd-auth", true),
            // `logger -t sshd` by a local user.
            ("1000", "sshd", false),
            ("00", "sshd", false),
            ("", "sshd", false),
            ("0", "sudo", false),
        ] {
            let e = decode_journal(&journal(uid, tag, "c", ACCEPTED)).unwrap();
            assert_eq!(e.from_sshd, trusted, "{uid} {tag}");
        }
        // journald's own view of the executable: `sudo logger -t sshd` is
        // root, but it is not sshd. A record without `_COMM` (the process
        // was gone before journald looked) is judged by its uid alone.
        let with_comm = |comm: &str| {
            let mut value: serde_json::Value =
                serde_json::from_str(&journal("0", "sshd", "c", ACCEPTED)).unwrap();
            value["_COMM"] = comm.into();
            decode_journal(&value.to_string()).unwrap().from_sshd
        };
        assert!(with_comm("sshd") && with_comm("sshd-session"));
        assert!(!with_comm("logger") && !with_comm("bash"));
        // Binary message, missing fields, garbage.
        let binary = r#"{"__CURSOR":"c","__REALTIME_TIMESTAMP":"1","MESSAGE":[1,2,3],"_UID":"0","SYSLOG_IDENTIFIER":"sshd"}"#;
        assert_eq!(decode_journal(binary).unwrap().message, "");
        assert_eq!(decode_journal(r#"{"MESSAGE":"x"}"#), None);
        assert_eq!(decode_journal("not json"), None);
        assert_eq!(decode_journal(""), None);
    }

    #[test]
    fn journalctl_resumes_after_the_saved_cursor() {
        let fresh = journalctl_args(&Cursor::None);
        assert!(fresh.ends_with(&["-n".to_owned(), "0".to_owned()]));
        assert!(fresh.contains(&"sshd-session".to_owned()));
        // journald itself filters on the trusted uid of the sender.
        assert!(fresh.contains(&"_UID=0".to_owned()));
        let resumed = journalctl_args(&Cursor::Journal {
            cursor: "s=1;i=a".into(),
        });
        assert!(resumed.ends_with(&["--after-cursor".to_owned(), "s=1;i=a".to_owned()]));
    }

    fn append(path: &Path, text: &str) {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }

    #[test]
    fn tail_starts_at_the_end_and_reads_only_complete_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.log");
        append(&path, "old line\n");
        let mut tail = FileTail::resume(path.clone(), &Cursor::None);
        assert_eq!(tail.poll().unwrap(), Vec::<String>::new());
        append(&path, "one\ntwo\npart");
        assert_eq!(tail.poll().unwrap(), ["one", "two"]);
        append(&path, "ial\n");
        assert_eq!(tail.poll().unwrap(), ["partial"]);
        assert_eq!(tail.poll().unwrap(), Vec::<String>::new());
    }

    #[test]
    fn tail_resumes_from_its_cursor_without_loss_or_repeat() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.log");
        append(&path, "a\n");
        let mut tail = FileTail::resume(path.clone(), &Cursor::None);
        append(&path, "b\n");
        assert_eq!(tail.poll().unwrap(), ["b"]);
        let cursor = tail.cursor();
        drop(tail);
        append(&path, "c\nd\n"); // written while the agent was down
        let mut tail = FileTail::resume(path.clone(), &cursor);
        assert_eq!(tail.poll().unwrap(), ["c", "d"]);
        // A cursor of another file is not used.
        let other = FileTail::resume(dir.path().join("secure"), &cursor);
        assert_eq!(
            other.cursor(),
            Cursor::File {
                path: dir.path().join("secure").to_string_lossy().into_owned(),
                inode: 0,
                offset: 0
            }
        );
    }

    #[test]
    fn tail_follows_rotation_and_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.log");
        append(&path, "a\n");
        let mut tail = FileTail::resume(path.clone(), &Cursor::None);
        append(&path, "before rotation\n");
        fs::rename(&path, dir.path().join("auth.log.1")).unwrap();
        // Nothing at the path yet.
        assert_eq!(tail.poll().unwrap(), Vec::<String>::new());
        append(&path, "after rotation\n");
        assert_eq!(tail.poll().unwrap(), ["before rotation", "after rotation"]);
        append(&path, "more\n");
        assert_eq!(tail.poll().unwrap(), ["more"]);
        // copytruncate
        fs::write(&path, "fresh\n").unwrap();
        assert_eq!(tail.poll().unwrap(), ["fresh"]);
    }

    #[test]
    fn a_file_that_appears_later_is_read_from_its_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("secure");
        let mut tail = FileTail::resume(path.clone(), &Cursor::None);
        assert_eq!(tail.poll().unwrap(), Vec::<String>::new());
        append(&path, "first\n");
        assert_eq!(tail.poll().unwrap(), ["first"]);
    }

    #[test]
    fn pipeline_stores_events_with_the_cursor_and_resumes_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let open = || {
            Arc::new(Mutex::new(
                Spool::open(dir.path().join("spool.json"), 100).unwrap().0,
            ))
        };
        let record = |m: &str| Record {
            at: 100,
            pid: Some(1),
            message: m.to_owned(),
        };
        let at = |n: &str| Cursor::Journal { cursor: n.into() };

        let spool = open();
        let mut pipeline = Pipeline::new(spool.clone());
        assert_eq!(pipeline.cursor(), &Cursor::None);
        // Lines without events do not rewrite the spool at once.
        assert_eq!(
            pipeline
                .ingest(&[record("Server listening")], at("1"), 100)
                .unwrap(),
            0
        );
        assert_eq!(spool.lock().unwrap().cursor(), &Cursor::None);
        assert_eq!(
            pipeline.ingest(&[record(ACCEPTED)], at("2"), 100).unwrap(),
            1
        );
        assert_eq!(spool.lock().unwrap().cursor(), &at("2"));
        drop((pipeline, spool));

        // After a restart: same position, and the open session is known.
        let spool = open();
        let mut pipeline = Pipeline::new(spool.clone());
        assert_eq!(pipeline.cursor(), &at("2"));
        let closed = record("Disconnected from user deploy 172.17.0.1 port 41464");
        assert_eq!(pipeline.ingest(&[closed], at("3"), 100).unwrap(), 1);
        let spool = spool.lock().unwrap();
        let (events, _) = spool.peek(10);
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].kind, "closed");
        assert_eq!(events[1].key_id, "alice@acme/laptop-1/1001");
        assert!(spool.sessions().is_empty());
    }

    #[test]
    fn a_pipeline_with_a_witness_saves_identity_and_the_certificate_login() {
        let dir = tempfile::tempdir().unwrap();
        let proc_dir = dir.path().join("proc");
        crate::proc::fake::write(&proc_dir, 812, 1, "sshd", 0, 5_000, "sshd: deploy [priv]");
        let spool = Arc::new(Mutex::new(
            Spool::open(dir.path().join("spool.json"), 100).unwrap().0,
        ));
        let witness = Witness {
            table: Arc::new(crate::proc::ProcFs::new(proc_dir.clone())),
            forgeable_log: true,
        };
        let mut pipeline = Pipeline::with_witness(spool.clone(), witness.clone());
        let full = "Accepted publickey for deploy from 172.17.0.1 port 41464 ssh2: ED25519-CERT SHA256:XKTik/e2sPlp6nW819DV4pATVPj0gXuTPxMbLcsqi8s ID alice@acme/laptop-1/1001 (serial 1001) CA ED25519 SHA256:yEEv8PEONh6QWxojWI2JYH2gf6ZXXRsX176B1rks16s";
        let record = Record {
            at: 100,
            pid: Some(812),
            message: full.to_owned(),
        };
        assert_eq!(pipeline.ingest(&[record], Cursor::None, 100).unwrap(), 1);
        let ca = "SHA256:yEEv8PEONh6QWxojWI2JYH2gf6ZXXRsX176B1rks16s".to_owned();
        {
            let spool = spool.lock().unwrap();
            assert_eq!(spool.sessions()[0].start_ticks, Some(5_000));
            assert_eq!(spool.sessions()[0].ca_fp, ca);
            assert_eq!(spool.last_cert_login(std::slice::from_ref(&ca)), Some(100));
        }
        drop(pipeline);

        // After a restart the table is back; the process has gone meanwhile
        // and no line said so: the session is closed by the process table.
        crate::proc::fake::remove(&proc_dir, 812);
        let mut pipeline = Pipeline::with_witness(spool.clone(), witness);
        assert_eq!(pipeline.ingest(&[], Cursor::None, 200).unwrap(), 0);
        pipeline.settled_at = None;
        assert_eq!(pipeline.ingest(&[], Cursor::None, 205).unwrap(), 1);
        let spool = spool.lock().unwrap();
        assert!(spool.sessions().is_empty());
        let (events, _) = spool.peek(10);
        assert_eq!(events[1].kind, "closed");
        assert_eq!(events[1].reason, sshlog::CLOSED_UNSEEN);
    }

    #[test]
    fn log_source_argument() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path()).unwrap();
        assert_eq!(LogSource::detect(&paths), LogSource::None);
        fs::create_dir_all(paths.at("/var/log")).unwrap();
        fs::write(paths.at("/var/log/secure"), "").unwrap();
        assert_eq!(
            LogSource::parse("auto", &paths).unwrap(),
            LogSource::File(paths.at("/var/log/secure"))
        );
        assert_eq!(LogSource::parse("none", &paths).unwrap(), LogSource::None);
        assert_eq!(
            LogSource::parse("journald", &paths).unwrap(),
            LogSource::Journald
        );
        assert_eq!(
            LogSource::parse("file:/x/y.log", &paths).unwrap(),
            LogSource::File("/x/y.log".into())
        );
        assert!(LogSource::parse("file:relative", &paths).is_err());
        assert!(LogSource::parse("syslog", &paths).is_err());
    }
}
