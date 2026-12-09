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

use std::collections::VecDeque;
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
    sessions: Vec<OpenSession>,
}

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
}
