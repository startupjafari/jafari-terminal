//! Session recording: asciicast v2, uploaded in chunks while the session
//! runs.
//!
//! Memory is bounded: events wait in a queue of [`QUEUE`] entries and the
//! cast in a buffer that is uploaded once it reaches [`FLUSH_BYTES`] (or
//! every [`FLUSH_EVERY`]). While an upload is in progress — or retried
//! because the Team Server is unreachable — the queue fills up and the
//! session's output waits: a recording is never dropped to keep a session
//! going. When the Team Server stays unreachable longer than the grace
//! period, or refuses a chunk, the recorder gives up and the session is
//! ended (`recording_unavailable`, `recording_limit`, `recording_rejected`).
//!
//! What is recorded: everything the target sends to a terminal or a command
//! (`"o"`), terminal size changes (`"r"`), markers (`"m"`) for commands
//! (`exec`) and SFTP, whose content is not recorded — only that it ran and
//! how many bytes went each way. Keystrokes (`"i"`) only when the space
//! setting `recordInput` is on: they include passwords typed at prompts
//! that do not echo (sudo, su, ssh), which output-only recording never
//! sees.
//!
//! The chain (proto `gateway.rs`): `chain(0) = hex(SHA-256("jafari-recording-v1\n" ‖ id))`,
//! `chain(n) = hex(SHA-256(chain(n-1) ‖ "\n" ‖ chunk n))`.

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use jafari_team_proto::gateway::CHAIN_SEED_PREFIX;
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot};

use crate::api::{Api, ApiError};

/// Events waiting for the recorder.
pub const QUEUE: usize = 256;
/// The buffer is uploaded once it holds this much.
pub const FLUSH_BYTES: usize = 64 * 1024;
/// …or this often when there is anything at all.
pub const FLUSH_EVERY: Duration = Duration::from_secs(2);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(5);

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(char::from(DIGITS[usize::from(b >> 4)]));
        s.push(char::from(DIGITS[usize::from(b & 15)]));
    }
    s
}

pub fn chain_seed(session_id: &str) -> String {
    hex(&Sha256::digest(format!("{CHAIN_SEED_PREFIX}{session_id}")))
}

pub fn chain_next(prev: &str, chunk: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(prev.as_bytes());
    h.update(b"\n");
    h.update(chunk);
    hex(&h.finalize())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// What the target sent (stdout and stderr) on a channel.
    Output {
        channel: u32,
        data: Bytes,
    },
    /// What the person typed (only with `recordInput`).
    Input {
        channel: u32,
        data: Bytes,
    },
    /// The size of the first terminal (before anything was written).
    Size {
        cols: u32,
        rows: u32,
        term: String,
    },
    Resize {
        cols: u32,
        rows: u32,
    },
    Marker(String),
}

/// Bytes → text for a JSON string, keeping a split UTF-8 sequence for the
/// next piece and replacing invalid bytes with U+FFFD.
fn decode(carry: &mut Vec<u8>, data: &[u8]) -> String {
    let mut bytes = std::mem::take(carry);
    bytes.extend_from_slice(data);
    let mut out = String::with_capacity(bytes.len());
    let mut rest = &bytes[..];
    loop {
        match std::str::from_utf8(rest) {
            Ok(s) => {
                out.push_str(s);
                break;
            }
            Err(e) => {
                let (valid, after) = rest.split_at(e.valid_up_to());
                out.push_str(std::str::from_utf8(valid).unwrap_or_default());
                match e.error_len() {
                    Some(n) => {
                        out.push('\u{FFFD}');
                        rest = after.get(n..).unwrap_or_default();
                    }
                    None => {
                        *carry = after.to_vec();
                        break;
                    }
                }
            }
        }
    }
    out
}

/// asciicast v2 text, built in memory piece by piece.
#[derive(Debug)]
pub struct Cast {
    timestamp: i64,
    title: String,
    cols: u32,
    rows: u32,
    term: String,
    header_written: bool,
    buf: Vec<u8>,
    carry: HashMap<(u32, bool), Vec<u8>>,
}

fn time(at: f64) -> f64 {
    (at * 1_000_000.0).round() / 1_000_000.0
}

impl Cast {
    pub fn new(timestamp: i64, title: &str) -> Self {
        Self {
            timestamp,
            title: title.to_owned(),
            cols: 80,
            rows: 24,
            term: String::new(),
            header_written: false,
            buf: Vec::new(),
            carry: HashMap::new(),
        }
    }

    fn header(&mut self) {
        if self.header_written {
            return;
        }
        self.header_written = true;
        let mut header = serde_json::json!({
            "version": 2,
            "width": self.cols,
            "height": self.rows,
            "timestamp": self.timestamp,
            "title": self.title,
        });
        if !self.term.is_empty() {
            header["env"] = serde_json::json!({ "TERM": self.term });
        }
        self.line(&header);
    }

    fn line(&mut self, value: &serde_json::Value) {
        if let Ok(mut text) = serde_json::to_vec(value) {
            text.push(b'\n');
            self.buf.extend_from_slice(&text);
        }
    }

    fn data(&mut self, at: f64, code: &str, channel: u32, input: bool, data: &[u8]) {
        let carry = self.carry.entry((channel, input)).or_default();
        let text = decode(carry, data);
        if text.is_empty() {
            return;
        }
        self.header();
        self.line(&serde_json::json!([time(at), code, text]));
    }

    pub fn event(&mut self, at: f64, event: Event) {
        match event {
            Event::Size { cols, rows, term } if !self.header_written => {
                self.cols = cols.clamp(1, 10_000);
                self.rows = rows.clamp(1, 10_000);
                self.term = term.chars().filter(|c| !c.is_control()).take(64).collect();
            }
            Event::Size { cols, rows, .. } | Event::Resize { cols, rows } => {
                self.header();
                self.line(&serde_json::json!([
                    time(at),
                    "r",
                    format!("{cols}x{rows}")
                ]));
            }
            Event::Output { channel, data } => self.data(at, "o", channel, false, &data),
            Event::Input { channel, data } => self.data(at, "i", channel, true, &data),
            Event::Marker(text) => {
                self.header();
                let text: String = text
                    .chars()
                    .map(|c| if c.is_control() { ' ' } else { c })
                    .take(1024)
                    .collect();
                self.line(&serde_json::json!([time(at), "m", text]));
            }
        }
    }

    /// The end: the header even for an empty session, and what is left of
    /// split UTF-8 sequences.
    pub fn finish(&mut self, at: f64) {
        self.header();
        let mut carries: Vec<_> = self.carry.drain().filter(|(_, v)| !v.is_empty()).collect();
        carries.sort_by_key(|(k, _)| *k);
        for ((_, input), bytes) in carries {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            let code = if input { "i" } else { "o" };
            self.line(&serde_json::json!([time(at), code, text]));
        }
    }

    pub fn pending(&self) -> usize {
        self.buf.len()
    }

    pub fn take(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.buf)
    }
}

/// Where chunks go: the Team Server, or a test double.
pub trait ChunkSink: Send + Sync + 'static {
    fn put(
        &self,
        seq: u64,
        data: Vec<u8>,
        chain: String,
    ) -> impl Future<Output = Result<(), ApiError>> + Send;
}

#[derive(Debug)]
pub struct ApiSink {
    pub api: Api,
    pub session_id: String,
}

impl ChunkSink for ApiSink {
    async fn put(&self, seq: u64, data: Vec<u8>, chain: String) -> Result<(), ApiError> {
        let ack = self.api.chunk(&self.session_id, seq, data, &chain).await?;
        if ack.chain != chain {
            return Err(ApiError::Decode("the server's chain differs".into()));
        }
        Ok(())
    }
}

/// What was uploaded, for `…/end` and the audit record.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Summary {
    pub chunks: u64,
    pub bytes: u64,
    pub chain: String,
    pub sha256: String,
    /// Why the recorder gave up, if it did.
    pub failed: Option<String>,
}

enum Msg {
    Event(Event),
    Finish(oneshot::Sender<Summary>),
}

/// The session's side of a recorder.
#[derive(Clone, Debug)]
pub struct Recorder {
    tx: mpsc::Sender<Msg>,
}

impl std::fmt::Debug for Msg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Event(_) => "Event",
            Self::Finish(_) => "Finish",
        })
    }
}

pub type OnFail = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone, Debug)]
pub struct Settings {
    pub session_id: String,
    pub title: String,
    pub timestamp: i64,
    /// How long uploads may fail before the session is ended.
    pub grace: Duration,
    pub max_chunk: usize,
}

struct Uploader<S> {
    sink: S,
    seq: u64,
    chain: String,
    bytes: u64,
    hasher: Sha256,
    grace: Duration,
    max_chunk: usize,
}

impl<S: ChunkSink> Uploader<S> {
    async fn upload(&mut self, data: &[u8]) -> Result<(), &'static str> {
        for piece in data.chunks(self.max_chunk.max(1)) {
            self.upload_one(piece).await?;
        }
        Ok(())
    }

    async fn upload_one(&mut self, data: &[u8]) -> Result<(), &'static str> {
        let seq = self.seq + 1;
        let chain = chain_next(&self.chain, data);
        let mut failing_since: Option<Instant> = None;
        let mut delay = Duration::from_millis(500);
        loop {
            match self.sink.put(seq, data.to_vec(), chain.clone()).await {
                Ok(()) => break,
                Err(e) if e.status() == Some(413) => return Err("recording_limit"),
                Err(e) if e.is_temporary() => {
                    let since = *failing_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= self.grace {
                        tracing::warn!(error = %e, "recording upload failed for too long");
                        return Err("recording_unavailable");
                    }
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(MAX_RETRY_DELAY);
                }
                Err(e) => {
                    tracing::warn!(error = %e, "recording chunk refused");
                    return Err("recording_rejected");
                }
            }
        }
        self.seq = seq;
        self.chain = chain;
        self.bytes += data.len() as u64;
        self.hasher.update(data);
        Ok(())
    }

    fn summary(&self, failed: Option<&str>) -> Summary {
        Summary {
            chunks: self.seq,
            bytes: self.bytes,
            chain: self.chain.clone(),
            sha256: hex(&self.hasher.clone().finalize()),
            failed: failed.map(str::to_owned),
        }
    }
}

impl Recorder {
    /// Starts the recorder task. `on_fail` is called once when it gives up.
    pub fn spawn<S: ChunkSink>(sink: S, settings: Settings, on_fail: OnFail) -> Self {
        let (tx, rx) = mpsc::channel(QUEUE);
        tokio::spawn(run(sink, settings, on_fail, rx));
        Self { tx }
    }

    /// Waits for room in the queue: a slow upload slows the session down.
    pub async fn send(&self, event: Event) {
        let _ = self.tx.send(Msg::Event(event)).await;
    }

    /// Uploads what is left and reports what was recorded.
    pub async fn finish(&self) -> Option<Summary> {
        let (tx, rx) = oneshot::channel();
        self.tx.send(Msg::Finish(tx)).await.ok()?;
        rx.await.ok()
    }
}

async fn run<S: ChunkSink>(
    sink: S,
    settings: Settings,
    on_fail: OnFail,
    mut rx: mpsc::Receiver<Msg>,
) {
    let started = Instant::now();
    let mut cast = Cast::new(settings.timestamp, &settings.title);
    let mut up = Uploader {
        sink,
        seq: 0,
        chain: chain_seed(&settings.session_id),
        bytes: 0,
        hasher: Sha256::new(),
        grace: settings.grace,
        max_chunk: settings.max_chunk,
    };
    let mut failed: Option<&'static str> = None;
    let mut tick = tokio::time::interval(FLUSH_EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let flush = tokio::select! {
            msg = rx.recv() => match msg {
                Some(Msg::Event(event)) => {
                    if failed.is_none() {
                        cast.event(started.elapsed().as_secs_f64(), event);
                    }
                    cast.pending() >= FLUSH_BYTES
                }
                Some(Msg::Finish(reply)) => {
                    if failed.is_none() {
                        cast.finish(started.elapsed().as_secs_f64());
                        let data = cast.take();
                        if let Err(reason) = up.upload(&data).await {
                            failed = Some(reason);
                        }
                    }
                    let _ = reply.send(up.summary(failed));
                    return;
                }
                None => return,
            },
            _ = tick.tick() => cast.pending() > 0,
        };
        if flush && failed.is_none() {
            let data = cast.take();
            if let Err(reason) = up.upload(&data).await {
                failed = Some(reason);
                on_fail(reason);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;

    #[test]
    fn utf8_split_across_packets_and_invalid_bytes() {
        let mut carry = Vec::new();
        let snow = "☃".as_bytes();
        assert_eq!(decode(&mut carry, &snow[..2]), "");
        assert_eq!(decode(&mut carry, &[snow[2], b'!']), "☃!");
        assert_eq!(decode(&mut carry, b"a\xffb"), "a\u{FFFD}b");
        assert!(carry.is_empty());
    }

    #[test]
    fn asciicast_v2_lines() {
        let mut cast = Cast::new(1_700_000_000, "alice → deploy@web");
        cast.event(
            0.0,
            Event::Size {
                cols: 120,
                rows: 40,
                term: "xterm-256color".into(),
            },
        );
        cast.event(
            0.25,
            Event::Output {
                channel: 0,
                data: Bytes::from_static(b"hi\r\n"),
            },
        );
        cast.event(
            0.5,
            Event::Resize {
                cols: 100,
                rows: 30,
            },
        );
        cast.event(0.75, Event::Marker("exec: uname -a\n".into()));
        cast.event(
            1.0,
            Event::Output {
                channel: 0,
                data: Bytes::from_static(&[0xe2, 0x98]),
            },
        );
        cast.finish(2.0);
        let text = String::from_utf8(cast.take()).unwrap();
        let lines: Vec<serde_json::Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines[0]["version"], 2);
        assert_eq!(lines[0]["width"], 120);
        assert_eq!(lines[0]["env"]["TERM"], "xterm-256color");
        assert_eq!(lines[1], serde_json::json!([0.25, "o", "hi\r\n"]));
        assert_eq!(lines[2], serde_json::json!([0.5, "r", "100x30"]));
        assert_eq!(lines[3], serde_json::json!([0.75, "m", "exec: uname -a "]));
        assert_eq!(lines[4], serde_json::json!([2.0, "o", "\u{FFFD}"]));
        assert_eq!(cast.pending(), 0);
    }

    type Stored = (u64, Vec<u8>, String);

    #[derive(Clone, Default)]
    struct FakeSink {
        chunks: Arc<Mutex<Vec<Stored>>>,
        fail_first: Arc<AtomicU32>,
        status: Option<u16>,
    }

    impl ChunkSink for FakeSink {
        async fn put(&self, seq: u64, data: Vec<u8>, chain: String) -> Result<(), ApiError> {
            if self.fail_first.load(Ordering::SeqCst) > 0 {
                self.fail_first.fetch_sub(1, Ordering::SeqCst);
                return Err(match self.status {
                    Some(status) => ApiError::Status {
                        status,
                        code: String::new(),
                        message: String::new(),
                    },
                    None => ApiError::Unreachable("down".into()),
                });
            }
            self.chunks.lock().unwrap().push((seq, data, chain));
            Ok(())
        }
    }

    fn settings(grace: Duration) -> Settings {
        Settings {
            session_id: "s1".into(),
            title: "t".into(),
            timestamp: 1,
            grace,
            max_chunk: 4096,
        }
    }

    #[tokio::test]
    async fn chunks_form_the_chain_the_server_checks() {
        let sink = FakeSink {
            fail_first: Arc::new(AtomicU32::new(1)),
            ..Default::default()
        };
        let failures = Arc::new(AtomicU32::new(0));
        let f = failures.clone();
        let rec = Recorder::spawn(
            sink.clone(),
            settings(Duration::from_secs(30)),
            Arc::new(move |_| {
                f.fetch_add(1, Ordering::SeqCst);
            }),
        );
        // More than one buffer's worth, so it is uploaded in pieces.
        for _ in 0..40 {
            rec.send(Event::Output {
                channel: 0,
                data: Bytes::from(vec![b'x'; 4000]),
            })
            .await;
        }
        let summary = rec.finish().await.unwrap();
        assert_eq!(failures.load(Ordering::SeqCst), 0);
        assert_eq!(summary.failed, None);
        let chunks = sink.chunks.lock().unwrap().clone();
        assert!(chunks.len() > 2);
        let mut chain = chain_seed("s1");
        let mut whole = Vec::new();
        for (i, (seq, data, claimed)) in chunks.iter().enumerate() {
            assert_eq!(*seq, i as u64 + 1);
            assert!(data.len() <= 4096);
            chain = chain_next(&chain, data);
            assert_eq!(&chain, claimed);
            whole.extend_from_slice(data);
        }
        assert_eq!(summary.chain, chain);
        assert_eq!(summary.chunks, chunks.len() as u64);
        assert_eq!(summary.bytes, whole.len() as u64);
        assert_eq!(summary.sha256, hex(&Sha256::digest(&whole)));
        let text = String::from_utf8(whole).unwrap();
        let header: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        assert_eq!(header["version"], 2);
    }

    #[tokio::test]
    async fn an_unreachable_server_ends_the_recording_after_the_grace() {
        let sink = FakeSink {
            fail_first: Arc::new(AtomicU32::new(u32::MAX)),
            ..Default::default()
        };
        let reason = Arc::new(Mutex::new(String::new()));
        let r = reason.clone();
        let rec = Recorder::spawn(
            sink,
            settings(Duration::from_millis(300)),
            Arc::new(move |why| {
                *r.lock().unwrap() = why.to_owned();
            }),
        );
        rec.send(Event::Output {
            channel: 0,
            data: Bytes::from(vec![b'y'; FLUSH_BYTES]),
        })
        .await;
        let summary = rec.finish().await.unwrap();
        assert_eq!(summary.failed.as_deref(), Some("recording_unavailable"));
        assert_eq!(*reason.lock().unwrap(), "recording_unavailable");
        assert_eq!(summary.chunks, 0);
    }

    #[tokio::test]
    async fn the_size_limit_ends_the_recording_at_once() {
        let sink = FakeSink {
            fail_first: Arc::new(AtomicU32::new(1)),
            status: Some(413),
            ..Default::default()
        };
        let rec = Recorder::spawn(sink, settings(Duration::from_secs(60)), Arc::new(|_| {}));
        rec.send(Event::Output {
            channel: 0,
            data: Bytes::from(vec![b'y'; FLUSH_BYTES]),
        })
        .await;
        let summary = rec.finish().await.unwrap();
        assert_eq!(summary.failed.as_deref(), Some("recording_limit"));
    }
}
