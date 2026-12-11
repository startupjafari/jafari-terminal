//! Events waiting for the Team Server, and how far the log has been read —
//! in one file, written atomically.
//!
//! Keeping the read position next to the events it produced makes the step
//! "log → queue" exactly-once: after a crash the agent resumes behind the
//! last line whose events are already queued. (Delivery to the Team Server
//! is at-least-once: a report whose answer was lost is sent again.)
//!
//! The queue is bounded. While the Team Server is unreachable the oldest
//! events are dropped first and counted, and the count is reported.

use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::path::PathBuf;

use jafari_team_proto::SshdEvent;
use serde::{Deserialize, Serialize};

use crate::follow::Cursor;
use crate::fsutil::{self, MODE_PRIVATE_FILE};
use crate::sshlog::OpenSession;

pub const DEFAULT_MAX_EVENTS: usize = 10_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Queued {
    seq: u64,
    event: SshdEvent,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct Data {
    next_seq: u64,
    events: VecDeque<Queued>,
    /// Events dropped because the queue was full, not yet reported.
    dropped: u64,
    cursor: Cursor,
    /// Logins without a seen end: the live-session table. It survives a
    /// restart, so a certificate revoked later still ends its session.
    sessions: Vec<OpenSession>,
    /// Time of the latest accepted certificate login per CA fingerprint:
    /// the evidence that certificate login works on this server.
    cert_logins: BTreeMap<String, i64>,
}

/// CAs remembered in `cert_logins` (two during a rotation; the rest are
/// foreign CAs somebody's `authorized_keys` trusts).
const CERT_LOGIN_CAS_MAX: usize = 16;

#[derive(Debug)]
pub struct Spool {
    path: PathBuf,
    max: usize,
    data: Data,
}

/// Unix milliseconds: far above any count of events a server produces, and
/// increasing from one queue of a server to its next.
fn fresh_seq_base() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(1, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX / 2))
        .max(1)
}

impl Spool {
    /// Opens the spool. A damaged file is set aside (`.corrupt`) and the
    /// spool starts empty; the second value says so.
    pub fn open(path: PathBuf, max: usize) -> io::Result<(Self, bool)> {
        let mut damaged = false;
        let data = match fsutil::read_opt(&path)? {
            None => Data::default(),
            Some(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|_| {
                damaged = true;
                let _ = std::fs::rename(&path, path.with_extension("json.corrupt"));
                Data::default()
            }),
        };
        let mut spool = Self {
            path,
            max: max.max(1),
            data,
        };
        if spool.data.next_seq == 0 {
            // A new (or set-aside) queue starts numbering at the clock, so
            // its numbers stay above everything an earlier queue of this
            // server ever reported: the Team Server skips numbers it has
            // already recorded.
            spool.data.next_seq = fresh_seq_base();
        }
        spool.trim();
        Ok((spool, damaged))
    }

    /// Queue length and drop count of the spool at `path`, without opening
    /// it for writing (for `status`, while the service owns the file).
    pub fn counts(path: &std::path::Path) -> (usize, u64) {
        fsutil::read_opt(path)
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Data>(&bytes).ok())
            .map_or((0, 0), |data| (data.events.len(), data.dropped))
    }

    /// Number of live sessions recorded in the spool at `path` (for
    /// `status`).
    pub fn session_count(path: &std::path::Path) -> usize {
        fsutil::read_opt(path)
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Data>(&bytes).ok())
            .map_or(0, |data| data.sessions.len())
    }

    fn trim(&mut self) {
        while self.data.events.len() > self.max {
            self.data.events.pop_front();
            self.data.dropped += 1;
        }
    }

    fn persist(&self) -> io::Result<()> {
        let json = serde_json::to_vec(&self.data).map_err(io::Error::other)?;
        fsutil::write_atomic(&self.path, &json, MODE_PRIVATE_FILE)
    }

    /// Queues `events` and records the log position behind them, in one
    /// write. On an I/O error the events stay queued in memory.
    pub fn commit(
        &mut self,
        events: Vec<SshdEvent>,
        cursor: Cursor,
        sessions: Vec<OpenSession>,
    ) -> io::Result<()> {
        for event in events {
            let seq = self.data.next_seq;
            self.data.next_seq += 1;
            self.data.events.push_back(Queued { seq, event });
        }
        self.trim();
        self.data.cursor = cursor;
        self.data.sessions = sessions;
        self.persist()
    }

    /// Queues events that did not come from the log (sessions the agent
    /// ended, changes of enforcement), keeping the log position.
    pub fn enqueue(&mut self, events: Vec<SshdEvent>) -> io::Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        for event in events {
            let seq = self.data.next_seq;
            self.data.next_seq += 1;
            self.data.events.push_back(Queued { seq, event });
        }
        self.trim();
        self.persist()
    }

    /// Remembers accepted certificate logins (CA fingerprint, time); saved
    /// with the next [`Spool::commit`].
    pub fn note_cert_logins(&mut self, logins: &[(String, i64)]) {
        for (ca, at) in logins {
            let latest = self.data.cert_logins.entry(ca.clone()).or_insert(*at);
            *latest = (*latest).max(*at);
        }
        while self.data.cert_logins.len() > CERT_LOGIN_CAS_MAX {
            let oldest = self
                .data
                .cert_logins
                .iter()
                .min_by_key(|(_, at)| **at)
                .map(|(ca, _)| ca.clone());
            match oldest {
                Some(ca) => self.data.cert_logins.remove(&ca),
                None => break,
            };
        }
    }

    /// Time of the latest accepted login with a certificate of one of the
    /// CAs in `ca_fingerprints`.
    pub fn last_cert_login(&self, ca_fingerprints: &[String]) -> Option<i64> {
        ca_fingerprints
            .iter()
            .filter_map(|ca| self.data.cert_logins.get(ca))
            .max()
            .copied()
    }

    pub fn cursor(&self) -> &Cursor {
        &self.data.cursor
    }

    pub fn sessions(&self) -> &[OpenSession] {
        &self.data.sessions
    }

    pub fn len(&self) -> usize {
        self.data.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.data.events.is_empty()
    }

    pub fn dropped(&self) -> u64 {
        self.data.dropped
    }

    /// The oldest `n` events and the sequence number to [`Spool::ack`] once
    /// the Team Server has them.
    pub fn peek(&self, n: usize) -> (Vec<SshdEvent>, Option<u64>) {
        let batch: Vec<&Queued> = self.data.events.iter().take(n).collect();
        (
            batch.iter().map(|q| q.event.clone()).collect(),
            batch.last().map(|q| q.seq),
        )
    }

    /// Sequence number of the oldest queued event; the queue is numbered
    /// consecutively from there ([`jafari_team_proto::AgentReport::first_seq`]).
    pub fn first_seq(&self) -> Option<u64> {
        self.data.events.front().map(|q| q.seq)
    }

    /// Removes delivered events (up to `through`) and `dropped_reported`
    /// from the drop count.
    pub fn ack(&mut self, through: Option<u64>, dropped_reported: u64) -> io::Result<()> {
        if let Some(through) = through {
            while self.data.events.front().is_some_and(|q| q.seq <= through) {
                self.data.events.pop_front();
            }
        }
        self.data.dropped = self.data.dropped.saturating_sub(dropped_reported);
        self.persist()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(n: i64) -> SshdEvent {
        SshdEvent {
            at: n,
            kind: "accepted".into(),
            os_user: "deploy".into(),
            key_id: format!("alice@acme/laptop/{n}"),
            serial: Some(n as u64),
            source_ip: "10.0.0.1".into(),
            reason: String::new(),
        }
    }

    fn open(dir: &tempfile::TempDir, max: usize) -> Spool {
        Spool::open(dir.path().join("spool.json"), max).unwrap().0
    }

    #[test]
    fn events_and_cursor_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = open(&dir, 100);
        let cursor = Cursor::Journal {
            cursor: "s=abc;i=1".into(),
        };
        spool
            .commit(vec![event(1), event(2)], cursor.clone(), vec![])
            .unwrap();
        drop(spool);
        let mut spool = open(&dir, 100);
        assert_eq!(spool.len(), 2);
        assert_eq!(spool.cursor(), &cursor);
        let (batch, through) = spool.peek(1);
        assert_eq!(batch, [event(1)]);
        spool.ack(through, 0).unwrap();
        drop(spool);
        let spool = open(&dir, 100);
        assert_eq!(spool.peek(10).0, [event(2)]);
    }

    #[test]
    fn events_queued_during_a_report_are_not_acknowledged_with_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = open(&dir, 100);
        spool.commit(vec![event(1)], Cursor::None, vec![]).unwrap();
        let (_, through) = spool.peek(50);
        spool.commit(vec![event(2)], Cursor::None, vec![]).unwrap();
        spool.ack(through, 0).unwrap();
        assert_eq!(spool.peek(50).0, [event(2)]);
    }

    #[test]
    fn the_queue_is_bounded_and_counts_what_it_drops() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = open(&dir, 3);
        spool
            .commit((1..=5).map(event).collect(), Cursor::None, vec![])
            .unwrap();
        assert_eq!(spool.len(), 3);
        assert_eq!(spool.dropped(), 2);
        assert_eq!(spool.peek(10).0, [event(3), event(4), event(5)]);
        spool.commit(vec![event(6)], Cursor::None, vec![]).unwrap();
        assert_eq!(spool.dropped(), 3);
        drop(spool);
        assert_eq!(Spool::counts(&dir.path().join("spool.json")), (3, 3));
        assert_eq!(Spool::counts(&dir.path().join("missing.json")), (0, 0));
        // A smaller bound after a restart trims too; the count persists.
        let mut spool = open(&dir, 2);
        assert_eq!((spool.len(), spool.dropped()), (2, 4));
        spool.ack(None, 4).unwrap();
        assert_eq!(spool.dropped(), 0);
        assert_eq!(spool.len(), 2);
    }

    #[test]
    fn a_damaged_spool_is_set_aside() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("spool.json"), b"{{{").unwrap();
        let (spool, damaged) = Spool::open(dir.path().join("spool.json"), 10).unwrap();
        assert!(damaged && spool.is_empty());
        assert!(dir.path().join("spool.json.corrupt").exists());
    }

    fn session(pid: u32) -> OpenSession {
        OpenSession {
            ip: "10.0.0.7".into(),
            port: 40_000,
            os_user: "deploy".into(),
            key_id: "alice@acme/laptop/1001".into(),
            serial: Some(1001),
            at: 100,
            pid: Some(pid),
            key_fp: "SHA256:key".into(),
            ca_fp: "SHA256:ca".into(),
            start_ticks: Some(5_000),
            closing: None,
            gone: false,
        }
    }

    #[test]
    fn the_live_session_table_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = open(&dir, 100);
        spool
            .commit(
                vec![event(1)],
                Cursor::None,
                vec![session(812), session(813)],
            )
            .unwrap();
        // The agent's own events do not disturb it.
        spool.enqueue(vec![event(2)]).unwrap();
        spool.enqueue(vec![]).unwrap();
        drop(spool);
        let spool = open(&dir, 100);
        assert_eq!(spool.sessions(), [session(812), session(813)]);
        assert_eq!(spool.sessions()[0].start_ticks, Some(5_000));
        assert_eq!(spool.peek(10).0, [event(1), event(2)]);
        assert_eq!(Spool::session_count(&dir.path().join("spool.json")), 2);
    }

    #[test]
    fn certificate_logins_are_remembered_per_ca_and_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let mut spool = open(&dir, 100);
        assert_eq!(spool.last_cert_login(&["SHA256:a".into()]), None);
        spool.note_cert_logins(&[("SHA256:a".into(), 100), ("SHA256:b".into(), 300)]);
        spool.note_cert_logins(&[("SHA256:a".into(), 50)]);
        spool.commit(vec![event(1)], Cursor::None, vec![]).unwrap();
        drop(spool);
        let mut spool = open(&dir, 100);
        assert_eq!(spool.last_cert_login(&["SHA256:a".into()]), Some(100));
        assert_eq!(
            spool.last_cert_login(&["SHA256:a".into(), "SHA256:b".into()]),
            Some(300)
        );
        assert_eq!(spool.last_cert_login(&["SHA256:other".into()]), None);
        assert_eq!(spool.last_cert_login(&[]), None);
        for i in 0..100 {
            spool.note_cert_logins(&[(format!("SHA256:ca{i}"), 1_000 + i)]);
        }
        // The oldest go first; the newest stay.
        assert_eq!(spool.last_cert_login(&["SHA256:a".into()]), None);
        assert_eq!(spool.last_cert_login(&["SHA256:ca99".into()]), Some(1_099));
        assert!(spool.data.cert_logins.len() <= CERT_LOGIN_CAS_MAX);
    }
}
