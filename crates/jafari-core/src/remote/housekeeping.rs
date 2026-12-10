//! Session lifecycle for the engine (ТЗ §29 «освобождение ресурсов после
//! закрытия сессии», «корректная обработка разрыва и восстановления»).
//!
//! The engine keeps per-connection state: cached capabilities, parallelism
//! limits, running operations, live streams. This task follows the session
//! events and releases it the moment the session closes, instead of waiting
//! for the next capabilities request to prune it. A dropped connection (it
//! may come back with `reconnect`) invalidates the capabilities cache: what
//! was detected before the drop is probed again on the next request.

use std::future::Future;
use std::sync::Arc;

use tokio::sync::broadcast::error::RecvError;

use crate::Core;
use crate::events::CoreEvent;
use crate::session::SessionState;

use super::RemoteEngine;

impl RemoteEngine {
    /// Applies one core event to the engine's per-session state.
    pub fn on_session_event(&self, event: &CoreEvent) {
        match event {
            CoreEvent::SessionClosed { id } => self.forget(id),
            CoreEvent::SessionChanged { session } => {
                if matches!(
                    session.state,
                    SessionState::Reconnecting | SessionState::Disconnected | SessionState::Error
                ) {
                    self.invalidate(&session.id);
                }
            }
            _ => {}
        }
    }
}

impl Core {
    /// The engine's housekeeping loop: run it once per process on the async
    /// runtime (the desktop app spawns it at start). It holds the core only
    /// weakly and ends when the core is gone.
    pub fn housekeeping(self: &Arc<Self>) -> impl Future<Output = ()> + Send + 'static {
        let weak = Arc::downgrade(self);
        let mut rx = self.events().subscribe();
        async move {
            loop {
                let event = rx.recv().await;
                let Some(core) = weak.upgrade() else { break };
                match event {
                    Ok(event) => core.remote().on_session_event(&event),
                    // Missed events: compare with the live sessions instead.
                    Err(RecvError::Lagged(_)) => core.remote().prune(core.sessions()),
                    Err(RecvError::Closed) => break,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::EventBus;
    use crate::remote::audit::AuditLog;
    use crate::remote::capabilities;
    use crate::remote::ops::OperationQueue;
    use crate::session::{SessionInfo, SessionKind};
    use jafari_storage::Storage;

    fn engine(dir: &std::path::Path) -> RemoteEngine {
        RemoteEngine::new(
            OperationQueue::new(EventBus::new()),
            AuditLog::new(dir.join("audit.log")),
            Storage::open_in_memory().unwrap(),
        )
    }

    fn info(id: &str, state: SessionState) -> CoreEvent {
        CoreEvent::SessionChanged {
            session: Box::new(SessionInfo {
                id: id.into(),
                kind: SessionKind::Ssh {
                    profile_id: "p".into(),
                    profile_name: "p".into(),
                    host: "h".into(),
                    port: 22,
                    username: "u".into(),
                    via_jump: false,
                    team_server_id: None,
                    team_gateway: None,
                    team_recorded: false,
                },
                title: String::new(),
                state,
                exit: None,
                error: None,
                created_at: 0,
                revision: 1,
                logging: None,
            }),
        }
    }

    fn cache(e: &RemoteEngine, id: &str) {
        e.lock_caps()
            .insert(id.into(), Arc::new(capabilities::parse("", false, 0, 0)));
    }

    #[test]
    fn a_dropped_connection_invalidates_its_capabilities_only() {
        let dir = tempfile::tempdir().unwrap();
        let e = engine(dir.path());
        cache(&e, "a");
        cache(&e, "b");
        e.on_session_event(&info("a", SessionState::Connected));
        assert!(e.has_cached_capabilities("a"));
        e.on_session_event(&info("a", SessionState::Reconnecting));
        assert!(!e.has_cached_capabilities("a"));
        assert!(e.has_cached_capabilities("b"));
        cache(&e, "a");
        e.on_session_event(&info("a", SessionState::Error));
        assert!(!e.has_cached_capabilities("a"));
    }

    #[tokio::test]
    async fn a_closed_session_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let e = engine(dir.path());
        cache(&e, "a");
        let op = e.operations().register("a", "x.y", "x", false, false);
        let _slot = e.operations().slots("a").try_acquire_owned().unwrap();
        let _lane = e.operations().poll_slots("a").try_acquire_owned().unwrap();
        let other = e.operations().register("b", "x.y", "x", false, false);
        assert!(e.holds("a"));
        e.on_session_event(&CoreEvent::SessionClosed { id: "a".into() });
        assert!(op.is_cancelled(), "its running operation is told to stop");
        assert!(!other.is_cancelled());
        op.finish(&Err(crate::CoreError::domain("remote.cancelled", "stop")));
        assert!(!e.holds("a"));
        assert!(e.holds("b"));
    }
}
