//! Operation Queue: every remote command the GUI starts is an operation —
//! listed, counted per server (the tab's spinner, the status bar), cancellable
//! and bounded in parallelism per SSH connection so background work never
//! crowds out the interactive shell's channel.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tokio::sync::{Semaphore, watch};
use ts_rs::TS;

use crate::events::{CoreEvent, EventBus};
use crate::{CoreError, CoreResult};

/// Commands running at once on one SSH connection (OpenSSH's default
/// `MaxSessions` is 10; the shell, SFTP and metrics use some of them).
pub const MAX_PARALLEL_PER_SESSION: usize = 3;
// ── s7d: background lane ──
/// Of those, at most this many may be background polls (metrics, stats,
/// lists refreshed every few seconds): a slot always stays free for what
/// the user just asked for, however many monitors are open (ТЗ §29
/// «разделение интерактивных и фоновых каналов»).
pub const MAX_POLLS_PER_SESSION: usize = 2;
// ── end s7d ──
/// Finished operations kept for the list.
const KEEP_FINISHED: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum OperationState {
    /// Waiting for a free slot on its connection.
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl OperationState {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct OperationInfo {
    pub id: String,
    pub session_id: String,
    /// Registry id of the command (`system.capabilities`, `docker.ps` …).
    pub command: String,
    /// What the user sees («Определение возможностей сервера»).
    pub label: String,
    pub state: OperationState,
    /// Reads (background polls) are not shown as "background operations".
    pub background: bool,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number | null")]
    pub finished_at: Option<i64>,
    /// Error code when it failed.
    pub error: Option<String>,
}

#[derive(Debug)]
struct Entry {
    info: OperationInfo,
    cancel: watch::Sender<bool>,
}

#[derive(Debug, Default)]
struct Inner {
    active: HashMap<String, Entry>,
    finished: VecDeque<OperationInfo>,
    slots: HashMap<String, Arc<Semaphore>>,
    // ── s7d: background lane ──
    poll_slots: HashMap<String, Arc<Semaphore>>,
    // ── end s7d ──
}

#[derive(Clone, Debug)]
pub struct OperationQueue {
    inner: Arc<Mutex<Inner>>,
    events: EventBus,
}

/// A registered operation; finishing it (or dropping it) updates the list.
#[derive(Debug)]
pub struct Ticket {
    queue: OperationQueue,
    pub id: String,
    cancel: watch::Receiver<bool>,
    done: bool,
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

impl OperationQueue {
    pub fn new(events: EventBus) -> Self {
        Self {
            inner: Arc::default(),
            events,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Registers an operation as queued (`quiet`: not listed at all).
    pub fn register(
        &self,
        session_id: &str,
        command: &str,
        label: &str,
        background: bool,
        quiet: bool,
    ) -> Ticket {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = watch::channel(false);
        if quiet {
            // A poll (metrics every few seconds): it takes a slot like any
            // command but stays out of the list and sends no events, so the
            // operations the user started are not pushed out by it.
            drop(tx);
            return Ticket {
                queue: self.clone(),
                id,
                cancel: rx,
                done: true,
            };
        }
        let info = OperationInfo {
            id: id.clone(),
            session_id: session_id.to_owned(),
            command: command.to_owned(),
            label: label.to_owned(),
            state: OperationState::Queued,
            background,
            started_at: now_ms(),
            finished_at: None,
            error: None,
        };
        self.lock().active.insert(
            id.clone(),
            Entry {
                info: info.clone(),
                cancel: tx,
            },
        );
        self.publish(info);
        Ticket {
            queue: self.clone(),
            id,
            cancel: rx,
            done: false,
        }
    }

    /// The parallelism limit of one connection.
    pub fn slots(&self, session_id: &str) -> Arc<Semaphore> {
        self.lock()
            .slots
            .entry(session_id.to_owned())
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_PARALLEL_PER_SESSION)))
            .clone()
    }

    // ── s7d: background lane ──
    /// The background-poll limit of one connection (taken before a slot).
    pub fn poll_slots(&self, session_id: &str) -> Arc<Semaphore> {
        self.lock()
            .poll_slots
            .entry(session_id.to_owned())
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_POLLS_PER_SESSION)))
            .clone()
    }

    /// What the queue still holds for a connection (tests, diagnostics).
    pub fn held(&self, session_id: &str) -> (usize, bool) {
        let inner = self.lock();
        let active = inner
            .active
            .values()
            .filter(|e| e.info.session_id == session_id)
            .count();
        let limits =
            inner.slots.contains_key(session_id) || inner.poll_slots.contains_key(session_id);
        (active, limits)
    }
    // ── end s7d ──

    fn publish(&self, info: OperationInfo) {
        self.events.publish(CoreEvent::OperationChanged {
            operation: Box::new(info),
        });
    }

    fn set_state(&self, id: &str, state: OperationState, error: Option<String>) {
        let info = {
            let mut inner = self.lock();
            if state.is_active() {
                let Some(e) = inner.active.get_mut(id) else {
                    return;
                };
                e.info.state = state;
                e.info.clone()
            } else {
                let Some(mut e) = inner.active.remove(id) else {
                    return;
                };
                e.info.state = state;
                e.info.finished_at = Some(now_ms());
                e.info.error = error;
                inner.finished.push_front(e.info.clone());
                inner.finished.truncate(KEEP_FINISHED);
                e.info
            }
        };
        self.publish(info);
    }

    /// Asks an operation to stop. Unknown or finished ids are an error so the
    /// UI can tell the user it was too late.
    pub fn cancel(&self, id: &str) -> CoreResult<()> {
        let inner = self.lock();
        let e = inner
            .active
            .get(id)
            .ok_or_else(|| CoreError::NotFound(format!("operation {id} is not running")))?;
        let _ = e.cancel.send(true);
        Ok(())
    }

    /// Running ones first, then the most recent finished ones.
    pub fn list(&self) -> Vec<OperationInfo> {
        let inner = self.lock();
        let mut out: Vec<_> = inner.active.values().map(|e| e.info.clone()).collect();
        out.sort_by_key(|i| i.started_at);
        out.extend(inner.finished.iter().cloned());
        out
    }

    /// A connection is gone: its running operations are cancelled and its
    /// slots dropped.
    pub fn forget_session(&self, session_id: &str) {
        let mut inner = self.lock();
        for e in inner
            .active
            .values()
            .filter(|e| e.info.session_id == session_id)
        {
            let _ = e.cancel.send(true);
        }
        inner.slots.remove(session_id);
        // ── s7d ──
        inner.poll_slots.remove(session_id);
    }
}

impl Ticket {
    pub fn running(&self) {
        self.queue
            .set_state(&self.id, OperationState::Running, None);
    }

    /// Resolves when the operation was asked to stop.
    pub fn cancelled(&self) -> impl std::future::Future<Output = ()> + use<> {
        let mut rx = self.cancel.clone();
        async move {
            let _ = rx.wait_for(|c| *c).await;
            // Sender gone without a cancel: never resolve.
            if !*rx.borrow() {
                std::future::pending::<()>().await;
            }
        }
    }

    pub fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    pub fn finish(mut self, result: &CoreResult<()>) {
        self.done = true;
        let (state, error) = match result {
            Ok(()) => (OperationState::Succeeded, None),
            Err(e) if e.code() == "remote.cancelled" => (OperationState::Cancelled, None),
            Err(e) => (OperationState::Failed, Some(e.code().to_owned())),
        };
        self.queue.set_state(&self.id, state, error);
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        // A caller that bailed out early (a panic, a dropped future) must not
        // leave the operation "running" forever.
        if !self.done {
            self.queue
                .set_state(&self.id, OperationState::Cancelled, None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lifecycle_and_events() {
        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        let q = OperationQueue::new(bus);
        let t = q.register("s1", "system.capabilities", "Определение", false, false);
        t.running();
        assert_eq!(q.list()[0].state, OperationState::Running);
        t.finish(&Ok(()));
        let list = q.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].state, OperationState::Succeeded);
        assert!(list[0].finished_at.is_some());
        let mut states = vec![];
        while let Ok(CoreEvent::OperationChanged { operation }) = rx.try_recv() {
            states.push(operation.state);
        }
        assert_eq!(
            states,
            [
                OperationState::Queued,
                OperationState::Running,
                OperationState::Succeeded
            ]
        );
    }

    #[tokio::test]
    async fn cancel_resolves_the_future_and_late_cancel_is_an_error() {
        let q = OperationQueue::new(EventBus::new());
        let t = q.register("s1", "x", "x", false, false);
        let fut = t.cancelled();
        q.cancel(&t.id).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), fut)
            .await
            .expect("cancel seen");
        assert!(t.is_cancelled());
        let id = t.id.clone();
        t.finish(&Err(CoreError::domain("remote.cancelled", "stopped")));
        assert_eq!(q.list()[0].state, OperationState::Cancelled);
        assert!(q.cancel(&id).is_err());
    }

    #[tokio::test]
    async fn a_dropped_ticket_does_not_stay_running() {
        let q = OperationQueue::new(EventBus::new());
        drop(q.register("s1", "x", "x", false, false));
        assert_eq!(q.list()[0].state, OperationState::Cancelled);
    }

    #[tokio::test]
    async fn forgetting_a_session_cancels_its_operations_only() {
        let q = OperationQueue::new(EventBus::new());
        let a = q.register("s1", "x", "x", false, false);
        let b = q.register("s2", "x", "x", false, false);
        q.forget_session("s1");
        assert!(a.is_cancelled());
        assert!(!b.is_cancelled());
    }

    #[tokio::test]
    async fn parallelism_is_bounded_per_session() {
        let q = OperationQueue::new(EventBus::new());
        let s = q.slots("s1");
        let held: Vec<_> = (0..MAX_PARALLEL_PER_SESSION)
            .map(|_| s.clone().try_acquire_owned().unwrap())
            .collect();
        assert!(s.clone().try_acquire_owned().is_err());
        // Another server is not affected.
        assert!(q.slots("s2").try_acquire_owned().is_ok());
        drop(held);
        assert!(s.try_acquire_owned().is_ok());
    }

    // ── s7d: background lane ──
    #[tokio::test]
    async fn polls_never_take_the_last_slot() {
        let q = OperationQueue::new(EventBus::new());
        let polls = q.poll_slots("s1");
        let slots = q.slots("s1");
        // Every poll a monitor could start holds its lane, then a slot.
        let mut held = Vec::new();
        while let Ok(p) = polls.clone().try_acquire_owned() {
            held.push((p, slots.clone().try_acquire_owned().unwrap()));
        }
        assert_eq!(held.len(), MAX_POLLS_PER_SESSION);
        // A user command still gets a slot at once.
        assert!(slots.clone().try_acquire_owned().is_ok());
        q.forget_session("s1");
        assert_eq!(q.held("s1"), (0, false));
    }
    // ── end s7d ──

    #[test]
    fn finished_list_is_bounded() {
        let q = OperationQueue::new(EventBus::new());
        for _ in 0..(KEEP_FINISHED + 10) {
            q.register("s", "x", "x", true, false).finish(&Ok(()));
        }
        assert_eq!(q.list().len(), KEEP_FINISHED);
    }

    #[tokio::test]
    async fn polls_stay_out_of_the_list() {
        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        let q = OperationQueue::new(bus);
        let t = q.register("s1", "system.metrics", "Показатели", true, true);
        t.running();
        assert!(q.list().is_empty());
        t.finish(&Ok(()));
        assert!(q.list().is_empty());
        assert!(rx.try_recv().is_err(), "no events for a poll");
    }
}
