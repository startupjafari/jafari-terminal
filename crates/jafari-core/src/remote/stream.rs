//! Streaming Engine (ТЗ §24, §29 «потоковая обработка логов»): long-running
//! reads — `tail -F`, `journalctl -f`, `docker logs -f` — whose output goes
//! to the UI as it comes, line by line, until the command ends or the user
//! stops it.
//!
//! The rules, in the order the data meets them:
//!
//! 1. **Always drain the channel.** russh hands channel data to its reader
//!    over a bounded queue and blocks the connection's whole event loop when
//!    it is full; a stream that stopped reading would freeze the interactive
//!    shell on the same connection. So backpressure never reaches SSH: the
//!    reader keeps up and limits what it *keeps*.
//! 2. **Rate cap** — a token bucket ([`BURST_BYTES`], refilled at
//!    [`RATE_BYTES_PER_SEC`]): a container printing gigabytes cannot flood the
//!    app; what is skipped is counted and reported ([`StreamEvent::Dropped`]).
//! 3. **Lines** are split on `\n` (never inside a UTF-8 sequence), capped at
//!    [`MAX_LINE_BYTES`], parsed into [`LogLine`]s by the source's format.
//! 4. **Bounded backlog** — lines wait for the UI in a queue capped by count
//!    and bytes; the oldest go first when the UI falls behind (counted too).
//! 5. **Credit-based delivery** (ADR-0007, [`FlowControl`]): a frame is sent
//!    only while the UI has acknowledged enough of the previous ones.
//!
//! Streams are not operations (they are views, open as long as the user
//! looks at them, and would keep the tab's spinner on): they have their own
//! registry, a per-connection limit ([`MAX_STREAMS_PER_SESSION`]) apart from
//! the command slots, and end when the session closes.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::time::Instant;
use ts_rs::TS;

use super::logs::{LineFormat, LogLine, parse_line};
use super::registry::{CommandDef, CommandKind};
use super::shell::{Script, SudoWrap};
use super::{RemoteEngine, Sudo, sudo_refused};
use crate::flow::{FlowControl, FrameSink, StreamRegistry};
use crate::session::SessionManager;
use crate::{CoreError, CoreResult};
use jafari_security::SecretString;

/// Streams open at once on one SSH connection. OpenSSH allows 10 channels
/// (`MaxSessions`): the shell, SFTP and three command slots leave room.
pub const MAX_STREAMS_PER_SESSION: usize = 4;
/// Sustained rate kept per stream; more is skipped and counted.
pub const RATE_BYTES_PER_SEC: u64 = 2 * 1024 * 1024;
/// A burst taken at once (the initial `--tail` of a big log).
pub const BURST_BYTES: u64 = 16 * 1024 * 1024;
/// Longer lines are cut (and marked).
pub const MAX_LINE_BYTES: usize = 16 * 1024;
/// Lines waiting for the UI: the oldest are dropped beyond these.
pub const MAX_PENDING_LINES: usize = 50_000;
pub const MAX_PENDING_BYTES: usize = 16 * 1024 * 1024;
/// Lines per frame sent to the UI.
pub const MAX_FRAME_LINES: usize = 1_000;
/// How often pending lines are sent.
pub const FLUSH_EVERY: Duration = Duration::from_millis(100);
/// A line without its `\n` for this long is shown anyway (a prompt, a
/// progress bar).
pub const PARTIAL_LINE_AFTER: Duration = Duration::from_millis(500);
/// Opening the channel (one round trip, plus queueing on a slow link).
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(20);
/// Unacknowledged bytes the UI may have in flight (ADR-0007 watermarks).
const FLOW_HIGH: u64 = 1024 * 1024;
const FLOW_LOW: u64 = 256 * 1024;
/// Stderr kept to explain a failure (sudo, permission denied).
const ERR_TAIL: usize = 4096;

/// Why lines were skipped.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DropReason {
    /// The source printed faster than [`RATE_BYTES_PER_SEC`].
    Rate,
    /// The UI fell behind and the backlog was full.
    Backlog,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StreamError {
    pub code: String,
    pub message: String,
}

/// One frame of a stream (JSON bytes over the stream's channel).
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum StreamEvent {
    Lines {
        lines: Vec<LogLine>,
    },
    Dropped {
        #[ts(type = "number")]
        lines: u64,
        #[ts(type = "number")]
        bytes: u64,
        reason: DropReason,
    },
    /// The last frame: the command ended, was stopped, or failed.
    #[serde(rename_all = "camelCase")]
    End {
        exit_code: Option<u32>,
        cancelled: bool,
        error: Option<StreamError>,
    },
}

/// How a streamed command gets root (IPC form of [`Sudo`]).
#[derive(Clone, Debug, Default, Deserialize, TS)]
#[serde(tag = "mode", rename_all = "camelCase")]
#[ts(export)]
pub enum SudoInput {
    #[default]
    None,
    /// `sudo -n` (passwordless sudo).
    NonInteractive,
    /// `sudo -S`: the password goes on stdin, never on the command line.
    Password { password: String },
}

impl SudoInput {
    pub fn into_sudo(self) -> Sudo {
        match self {
            Self::None => Sudo::No,
            Self::NonInteractive => Sudo::NonInteractive,
            Self::Password { password } => Sudo::Password(SecretString::new(password)),
        }
    }
}

// ---- the pure part: bytes in, events out --------------------------------

#[derive(Debug, Default)]
struct Side {
    /// Bytes of the current, unfinished line.
    carry: Vec<u8>,
    /// Inside an over-long line (or one torn by the rate cap): skip to `\n`.
    skipping: bool,
    /// When `carry` got its first byte.
    since: Option<Instant>,
}

/// Splits, caps, parses and queues a stream's output. Time is passed in,
/// so the rules are tested apart from any connection.
#[derive(Debug)]
pub struct Feed {
    format: LineFormat,
    out: Side,
    err: Side,
    tokens: u64,
    refilled: Instant,
    pending: VecDeque<LogLine>,
    pending_bytes: usize,
    seq: u64,
    rate_bytes: u64,
    rate_lines: u64,
    backlog_lines: u64,
    backlog_bytes: u64,
    err_tail: String,
}

impl Feed {
    pub fn new(format: LineFormat, now: Instant) -> Self {
        Self {
            format,
            out: Side::default(),
            err: Side::default(),
            tokens: BURST_BYTES,
            refilled: now,
            pending: VecDeque::new(),
            pending_bytes: 0,
            seq: 0,
            rate_bytes: 0,
            rate_lines: 0,
            backlog_lines: 0,
            backlog_bytes: 0,
            err_tail: String::new(),
        }
    }

    /// The end of stderr (to explain a failure).
    pub fn err_tail(&self) -> &str {
        &self.err_tail
    }

    pub fn pending_lines(&self) -> usize {
        self.pending.len()
    }

    /// Takes a chunk of output.
    pub fn push(&mut self, data: &[u8], err: bool, now: Instant) {
        // Token bucket: refill, then take or skip the whole chunk.
        let elapsed = now.saturating_duration_since(self.refilled);
        let refill = (elapsed.as_secs_f64() * RATE_BYTES_PER_SEC as f64) as u64;
        if refill > 0 {
            self.tokens = (self.tokens + refill).min(BURST_BYTES);
            self.refilled = now;
        }
        let len = data.len() as u64;
        if len > self.tokens {
            self.rate_bytes += len;
            self.rate_lines += data.iter().filter(|b| **b == b'\n').count() as u64;
            // The line in progress is torn: drop it and resync at the next `\n`.
            let side = if err { &mut self.err } else { &mut self.out };
            side.carry.clear();
            side.since = None;
            side.skipping = !data.ends_with(b"\n");
            return;
        }
        self.tokens -= len;
        if err {
            let text = String::from_utf8_lossy(data);
            self.err_tail.push_str(&text);
            if self.err_tail.len() > ERR_TAIL {
                let mut cut = self.err_tail.len() - ERR_TAIL;
                while !self.err_tail.is_char_boundary(cut) {
                    cut += 1;
                }
                self.err_tail.drain(..cut);
            }
        }
        let mut rest = data;
        while !rest.is_empty() {
            let nl = rest.iter().position(|b| *b == b'\n');
            let (piece, done) = match nl {
                Some(i) => (&rest[..i], true),
                None => (rest, false),
            };
            rest = match nl {
                Some(i) => &rest[i + 1..],
                None => &[],
            };
            let side = if err { &mut self.err } else { &mut self.out };
            if side.skipping {
                if done {
                    side.skipping = false;
                }
                continue;
            }
            if side.carry.is_empty() && !piece.is_empty() {
                side.since = Some(now);
            }
            let room = MAX_LINE_BYTES.saturating_sub(side.carry.len());
            let over = piece.len() > room;
            side.carry
                .extend_from_slice(&piece[..piece.len().min(room)]);
            if over {
                // Emit the first MAX_LINE_BYTES, skip the rest of this line.
                let bytes = std::mem::take(&mut side.carry);
                side.since = None;
                side.skipping = !done;
                self.emit(&bytes, err, true);
            } else if done {
                let bytes = std::mem::take(&mut side.carry);
                side.since = None;
                self.emit(&bytes, err, false);
            }
        }
    }

    /// Shows lines that waited for their `\n` too long (`force`: all, at
    /// the end of the stream).
    pub fn flush_partial(&mut self, now: Instant, force: bool) {
        for err in [false, true] {
            let side = if err { &mut self.err } else { &mut self.out };
            let stale = side
                .since
                .is_some_and(|t| force || now.saturating_duration_since(t) >= PARTIAL_LINE_AFTER);
            if stale && !side.carry.is_empty() {
                let bytes = std::mem::take(&mut side.carry);
                side.since = None;
                self.emit(&bytes, err, false);
            }
        }
    }

    fn emit(&mut self, bytes: &[u8], err: bool, truncated: bool) {
        let mut bytes = bytes;
        if bytes.last() == Some(&b'\r') {
            bytes = &bytes[..bytes.len() - 1];
        }
        let raw = String::from_utf8_lossy(bytes);
        let mut line = parse_line(self.format, &raw, err);
        line.truncated |= truncated;
        line.seq = self.seq;
        self.seq += 1;
        self.pending_bytes += line.text.len();
        self.pending.push_back(line);
        while self.pending.len() > MAX_PENDING_LINES || self.pending_bytes > MAX_PENDING_BYTES {
            let Some(old) = self.pending.pop_front() else {
                break;
            };
            self.pending_bytes -= old.text.len();
            self.backlog_lines += 1;
            self.backlog_bytes += old.text.len() as u64;
        }
    }

    /// Whether anything (lines or a drop note) waits to be sent.
    pub fn has_events(&self) -> bool {
        !self.pending.is_empty() || self.rate_bytes > 0 || self.backlog_lines > 0
    }

    /// The next frame: a drop note first, then up to `max_lines` lines.
    pub fn next_event(&mut self, max_lines: usize) -> Option<StreamEvent> {
        if self.rate_bytes > 0 {
            let e = StreamEvent::Dropped {
                lines: self.rate_lines,
                bytes: self.rate_bytes,
                reason: DropReason::Rate,
            };
            self.rate_bytes = 0;
            self.rate_lines = 0;
            return Some(e);
        }
        if self.backlog_lines > 0 {
            let e = StreamEvent::Dropped {
                lines: self.backlog_lines,
                bytes: self.backlog_bytes,
                reason: DropReason::Backlog,
            };
            self.backlog_lines = 0;
            self.backlog_bytes = 0;
            return Some(e);
        }
        if self.pending.is_empty() {
            return None;
        }
        let n = self.pending.len().min(max_lines.max(1));
        let lines: Vec<LogLine> = self.pending.drain(..n).collect();
        self.pending_bytes -= lines.iter().map(|l| l.text.len()).sum::<usize>();
        Some(StreamEvent::Lines { lines })
    }
}

// ---- registry of live streams ---------------------------------------------

#[derive(Debug)]
struct Live {
    session_id: String,
    cancel: watch::Sender<bool>,
}

/// Streams running now, by id: stopped from the UI or when their session
/// closes.
#[derive(Clone, Debug, Default)]
pub struct LiveStreams {
    inner: Arc<Mutex<HashMap<String, Live>>>,
}

/// A registered stream; dropping it unregisters.
#[derive(Debug)]
pub struct StreamTicket {
    streams: LiveStreams,
    pub id: String,
    pub session_id: String,
    cancel: watch::Receiver<bool>,
}

impl LiveStreams {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Live>> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Registers a stream on `session_id` unless that connection already
    /// has [`MAX_STREAMS_PER_SESSION`].
    pub fn open(&self, session_id: &str) -> CoreResult<StreamTicket> {
        let mut inner = self.lock();
        let open = inner
            .values()
            .filter(|l| l.session_id == session_id)
            .count();
        if open >= MAX_STREAMS_PER_SESSION {
            return Err(CoreError::domain(
                "remote.too_many_streams",
                format!("at most {MAX_STREAMS_PER_SESSION} live streams per server"),
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = watch::channel(false);
        inner.insert(
            id.clone(),
            Live {
                session_id: session_id.to_owned(),
                cancel: tx,
            },
        );
        Ok(StreamTicket {
            streams: self.clone(),
            id,
            session_id: session_id.to_owned(),
            cancel: rx,
        })
    }

    /// Stops a stream; `false` when it already ended.
    pub fn stop(&self, id: &str) -> bool {
        match self.lock().get(id) {
            Some(l) => {
                let _ = l.cancel.send(true);
                true
            }
            None => false,
        }
    }

    /// Streams open on `session_id`.
    pub fn count(&self, session_id: &str) -> usize {
        self.lock()
            .values()
            .filter(|l| l.session_id == session_id)
            .count()
    }

    /// The connection is gone: its streams stop.
    pub fn forget_session(&self, session_id: &str) {
        for l in self.lock().values().filter(|l| l.session_id == session_id) {
            let _ = l.cancel.send(true);
        }
    }
}

impl StreamTicket {
    fn cancelled(&self) -> impl std::future::Future<Output = ()> + use<> {
        let mut rx = self.cancel.clone();
        async move {
            if rx.wait_for(|c| *c).await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }
}

impl Drop for StreamTicket {
    fn drop(&mut self) {
        self.streams.lock().remove(&self.id);
    }
}

/// What to stream.
#[derive(Debug)]
pub struct StreamRequest {
    pub def: &'static CommandDef,
    pub script: Script,
    pub sudo: Sudo,
    pub format: LineFormat,
    /// Follows the source (no deadline). Otherwise the command must end
    /// within `def.timeout`.
    pub follow: bool,
}

/// How a stream ended (also sent as the last frame).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamOutcome {
    pub exit_code: Option<u32>,
    pub cancelled: bool,
    pub error: Option<StreamError>,
    /// Lines produced (sent or dropped).
    pub lines: u64,
}

fn stream_error(e: &CoreError) -> StreamError {
    StreamError {
        code: e.code().to_owned(),
        message: e.to_string(),
    }
}

/// Sends what fits in the UI's credit; `false` when the UI is gone.
fn deliver(feed: &mut Feed, flow: &FlowControl, sink: &mut dyn FrameSink) -> bool {
    while feed.has_events() && flow.unacked() <= flow.high_watermark() {
        let Some(event) = feed.next_event(MAX_FRAME_LINES) else {
            break;
        };
        let Ok(frame) = serde_json::to_vec(&event) else {
            continue;
        };
        let n = frame.len() as u64;
        if sink.send(frame).is_err() {
            return false;
        }
        flow.on_sent(n);
    }
    true
}

impl RemoteEngine {
    /// The registry of running streams.
    pub fn streams(&self) -> &LiveStreams {
        &self.live_streams
    }

    /// Runs `req` on `ticket`'s session and streams its lines to `sink`
    /// until the command ends, the ticket is stopped, the UI goes away or
    /// the connection drops. Acknowledgements arrive through `flows`
    /// (`stream_ack` with the ticket's id). Never fails: the outcome is also
    /// the stream's last frame.
    pub async fn stream(
        &self,
        sessions: &SessionManager,
        flows: &StreamRegistry,
        ticket: StreamTicket,
        req: StreamRequest,
        sink: &mut dyn FrameSink,
    ) -> StreamOutcome {
        let flow = FlowControl::new(FLOW_HIGH, FLOW_LOW);
        flows.register(&ticket.id, flow.clone());
        let outcome = self.stream_inner(sessions, &ticket, req, &flow, sink).await;
        let end = StreamEvent::End {
            exit_code: outcome.exit_code,
            cancelled: outcome.cancelled,
            error: outcome.error.clone(),
        };
        if let Ok(frame) = serde_json::to_vec(&end) {
            let _ = sink.send(frame);
        }
        flows.remove(&ticket.id);
        drop(ticket);
        outcome
    }

    async fn stream_inner(
        &self,
        sessions: &SessionManager,
        ticket: &StreamTicket,
        req: StreamRequest,
        flow: &FlowControl,
        sink: &mut dyn FrameSink,
    ) -> StreamOutcome {
        let fail = |e: CoreError| StreamOutcome {
            exit_code: None,
            cancelled: false,
            error: Some(stream_error(&e)),
            lines: 0,
        };
        if req.def.kind != CommandKind::Read {
            return fail(CoreError::Internal(format!(
                "{} is not a read: streams never change the server",
                req.def.id
            )));
        }
        let wrap = match &req.sudo {
            Sudo::No => SudoWrap::None,
            Sudo::NonInteractive => SudoWrap::NonInteractive,
            Sudo::Password(_) => SudoWrap::Password,
        };
        let line = match req.script.command_line(wrap) {
            Ok(l) => l,
            Err(e) => return fail(e),
        };
        if let Err(e) = self.target(sessions, &ticket.session_id).await {
            return fail(e);
        }
        let cancel = ticket.cancelled();
        tokio::pin!(cancel);
        let mut exec = tokio::select! {
            r = tokio::time::timeout(OPEN_TIMEOUT, sessions.exec(&ticket.session_id, &line)) => match r {
                Ok(Ok(e)) => e,
                Ok(Err(e)) => return fail(e),
                Err(_) => return fail(CoreError::domain(
                    "remote.timeout",
                    format!("the server did not open a channel in {} s", OPEN_TIMEOUT.as_secs()),
                )),
            },
            () = &mut cancel => return StreamOutcome { exit_code: None, cancelled: true, error: None, lines: 0 },
        };
        let mut stdin: Option<Vec<u8>> = match &req.sudo {
            Sudo::Password(p) => {
                let mut b = Vec::with_capacity(p.expose().len() + 1);
                b.extend_from_slice(p.expose().as_bytes());
                b.push(b'\n');
                Some(b)
            }
            _ => None,
        };
        let sent = exec.send_stdin(stdin.as_deref()).await;
        if let Some(b) = stdin.as_mut() {
            b.fill(0);
        }
        if let Err(e) = sent {
            return fail(CoreError::domain(e.code(), e.to_string()));
        }

        let started = Instant::now();
        let mut feed = Feed::new(req.format, started);
        let mut tick = tokio::time::interval(FLUSH_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let deadline = async {
            if req.follow {
                std::future::pending::<()>().await;
            } else {
                tokio::time::sleep(req.def.timeout).await;
            }
        };
        tokio::pin!(deadline);
        let mut exit_code = None;
        let mut cancelled = false;
        let mut timed_out = false;
        let mut closed = false;
        let mut ui_gone = false;
        loop {
            tokio::select! {
                // Cancellation first: a busy source cannot starve a stop.
                biased;
                () = &mut cancel => {
                    exec.stop().await;
                    cancelled = true;
                    break;
                }
                () = &mut deadline => {
                    exec.stop().await;
                    timed_out = true;
                    break;
                }
                ev = exec.next_event() => match ev {
                    Some(jafari_ssh::ExecEvent::Stdout(d)) => feed.push(&d, false, Instant::now()),
                    Some(jafari_ssh::ExecEvent::Stderr(d)) => feed.push(&d, true, Instant::now()),
                    Some(jafari_ssh::ExecEvent::Exit(c)) => exit_code = Some(c),
                    None => {
                        closed = true;
                        break;
                    }
                },
                _ = tick.tick() => {
                    feed.flush_partial(Instant::now(), false);
                    if !deliver(&mut feed, flow, sink) {
                        exec.stop().await;
                        ui_gone = true;
                        break;
                    }
                }
            }
        }
        let lines = feed.seq;
        feed.flush_partial(Instant::now(), true);
        if !ui_gone {
            // Whatever is left, as far as the UI keeps up (bounded wait).
            let drain = async {
                while feed.has_events() {
                    if !flow.wait_for_capacity().await || !deliver(&mut feed, flow, sink) {
                        break;
                    }
                }
            };
            let _ = tokio::time::timeout(Duration::from_secs(2), drain).await;
        }
        let error = if cancelled || ui_gone {
            None
        } else if timed_out {
            Some(StreamError {
                code: "remote.timeout".into(),
                message: format!(
                    "the server did not finish in {} s",
                    req.def.timeout.as_secs()
                ),
            })
        } else if closed && exit_code.is_none() {
            Some(StreamError {
                code: "remote.stream_lost".into(),
                message: "the connection to the server was lost".into(),
            })
        } else if exit_code.is_some_and(|c| c != 0) {
            Some(classify_failure(&req.sudo, exit_code, feed.err_tail()))
        } else {
            None
        };
        StreamOutcome {
            exit_code,
            cancelled: cancelled || ui_gone,
            error,
            lines,
        }
    }
}

/// Names a failed stream's cause from its stderr.
fn classify_failure(sudo: &Sudo, exit_code: Option<u32>, err_tail: &str) -> StreamError {
    let last = err_tail
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();
    let message = if last.is_empty() {
        format!("exited with code {}", exit_code.unwrap_or_default())
    } else {
        last.chars().take(300).collect()
    };
    let lower = err_tail.to_ascii_lowercase();
    let code = if !matches!(sudo, Sudo::No) && exit_code == Some(1) && sudo_refused(err_tail) {
        "remote.sudo_denied"
    } else if lower.contains("permission denied") || lower.contains("access denied") {
        "remote.permission_denied"
    } else if lower.contains("not found") || lower.contains("no such") {
        "remote.not_found"
    } else {
        "remote.exit_failed"
    };
    StreamError {
        code: code.into(),
        message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::logs::LogLevel;

    fn lines(feed: &mut Feed) -> Vec<LogLine> {
        let mut out = vec![];
        while let Some(e) = feed.next_event(usize::MAX) {
            if let StreamEvent::Lines { lines } = e {
                out.extend(lines);
            }
        }
        out
    }

    #[test]
    fn lines_split_across_chunks_and_keep_order() {
        let t = Instant::now();
        let mut f = Feed::new(LineFormat::Plain, t);
        f.push(b"one\ntw", false, t);
        f.push(b"o\r\nthr", false, t);
        f.push("ée\nпри".as_bytes(), false, t);
        f.push("вет\n".as_bytes(), false, t);
        let got: Vec<String> = lines(&mut f).into_iter().map(|l| l.text).collect();
        assert_eq!(got, ["one", "two", "thrée", "привет"]);
    }

    #[test]
    fn a_multibyte_character_split_between_chunks_survives() {
        let t = Instant::now();
        let mut f = Feed::new(LineFormat::Plain, t);
        let bytes = "ошибка ✓\n".as_bytes();
        f.push(&bytes[..3], false, t);
        f.push(&bytes[3..], false, t);
        assert_eq!(lines(&mut f)[0].text, "ошибка ✓");
    }

    #[test]
    fn stdout_and_stderr_lines_are_kept_apart() {
        let t = Instant::now();
        let mut f = Feed::new(LineFormat::Plain, t);
        f.push(b"out-a", false, t);
        f.push(b"ERROR boom\n", true, t);
        f.push(b"-b\n", false, t);
        let got = lines(&mut f);
        assert_eq!(got[0].text, "ERROR boom");
        assert!(got[0].err);
        assert_eq!(got[0].level, Some(LogLevel::Error));
        assert_eq!(got[1].text, "out-a-b");
        assert!(!got[1].err);
        assert_eq!(got[0].seq + 1, got[1].seq);
        assert!(f.err_tail().contains("boom"));
    }

    #[test]
    fn long_lines_are_cut_and_the_rest_skipped() {
        let t = Instant::now();
        let mut f = Feed::new(LineFormat::Plain, t);
        let long = vec![b'x'; MAX_LINE_BYTES + 100];
        f.push(&long, false, t);
        f.push(b"yyy\nnext\n", false, t);
        let got = lines(&mut f);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].text.len(), MAX_LINE_BYTES);
        assert!(got[0].truncated);
        assert_eq!(got[1].text, "next");
    }

    #[test]
    fn a_partial_line_shows_after_a_while_or_at_the_end() {
        let t = Instant::now();
        let mut f = Feed::new(LineFormat::Plain, t);
        f.push(b"Password: ", false, t);
        f.flush_partial(t + Duration::from_millis(10), false);
        assert!(lines(&mut f).is_empty());
        f.flush_partial(t + PARTIAL_LINE_AFTER, false);
        assert_eq!(lines(&mut f)[0].text, "Password: ");
        f.push(b"tail", false, t);
        f.flush_partial(t, true);
        assert_eq!(lines(&mut f)[0].text, "tail");
    }

    #[test]
    fn the_rate_cap_skips_and_counts_after_the_burst() {
        let t = Instant::now();
        let mut f = Feed::new(LineFormat::Plain, t);
        let mb = {
            let mut v = vec![b'a'; 1023];
            v.push(b'\n');
            v.repeat(1024)
        };
        for _ in 0..(BURST_BYTES / mb.len() as u64) {
            f.push(&mb, false, t);
        }
        // The bucket is empty: the next megabyte is skipped and counted.
        f.push(&mb, false, t);
        assert_eq!(
            f.next_event(10).unwrap(),
            StreamEvent::Dropped {
                lines: 1024,
                bytes: mb.len() as u64,
                reason: DropReason::Rate
            }
        );
        // A second later the bucket has refilled for two more megabytes.
        f.push(&mb, false, t + Duration::from_secs(1));
        assert!(!matches!(
            f.next_event(10),
            Some(StreamEvent::Dropped {
                reason: DropReason::Rate,
                ..
            })
        ));
    }

    #[test]
    fn the_backlog_is_bounded_and_drops_the_oldest() {
        let t = Instant::now();
        let mut f = Feed::new(LineFormat::Plain, t);
        for i in 0..(MAX_PENDING_LINES + 10) {
            f.push(format!("{i}\n").as_bytes(), false, t);
        }
        assert_eq!(f.pending_lines(), MAX_PENDING_LINES);
        match f.next_event(5).unwrap() {
            StreamEvent::Dropped { lines, reason, .. } => {
                assert_eq!(lines, 10);
                assert_eq!(reason, DropReason::Backlog);
            }
            e => panic!("{e:?}"),
        }
        match f.next_event(5).unwrap() {
            StreamEvent::Lines { lines } => {
                assert_eq!(lines.len(), 5);
                assert_eq!(lines[0].text, "10");
            }
            e => panic!("{e:?}"),
        }
    }

    #[test]
    fn live_streams_are_limited_per_session_and_unregister_on_drop() {
        let s = LiveStreams::default();
        let held: Vec<_> = (0..MAX_STREAMS_PER_SESSION)
            .map(|_| s.open("a").unwrap())
            .collect();
        assert_eq!(s.open("a").unwrap_err().code(), "remote.too_many_streams");
        assert!(s.open("b").is_ok(), "another server is not affected");
        let id = held[0].id.clone();
        assert!(s.stop(&id));
        drop(held);
        assert_eq!(s.count("a"), 0);
        assert!(!s.stop(&id), "ended");
    }

    #[tokio::test]
    async fn forgetting_a_session_stops_its_streams() {
        let s = LiveStreams::default();
        let t = s.open("a").unwrap();
        let other = s.open("b").unwrap();
        s.forget_session("a");
        tokio::time::timeout(Duration::from_secs(1), t.cancelled())
            .await
            .expect("stopped");
        assert!(!*other.cancel.borrow());
    }

    #[test]
    fn failures_are_named() {
        let e = classify_failure(
            &Sudo::No,
            Some(1),
            "tail: cannot open '/var/log/secure' for reading: Permission denied\n",
        );
        assert_eq!(e.code, "remote.permission_denied");
        assert!(e.message.contains("/var/log/secure"));
        let e = classify_failure(
            &Sudo::NonInteractive,
            Some(1),
            "sudo: a password is required\n",
        );
        assert_eq!(e.code, "remote.sudo_denied");
        let e = classify_failure(&Sudo::No, Some(1), "Error: No such container: web\n");
        assert_eq!(e.code, "remote.not_found");
        assert_eq!(
            classify_failure(&Sudo::No, Some(2), "").message,
            "exited with code 2"
        );
    }

    #[test]
    fn events_serialize_for_the_ui() {
        let v = serde_json::to_value(StreamEvent::End {
            exit_code: Some(0),
            cancelled: false,
            error: None,
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"type": "end", "exitCode": 0, "cancelled": false, "error": null})
        );
        let s: SudoInput =
            serde_json::from_value(serde_json::json!({"mode": "password", "password": "x"}))
                .unwrap();
        assert!(matches!(s.into_sudo(), Sudo::Password(_)));
        let s: SudoInput = serde_json::from_value(serde_json::json!({"mode": "none"})).unwrap();
        assert!(matches!(s.into_sudo(), Sudo::No));
    }
}
