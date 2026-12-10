//! Event system: rare state notifications fanned out to every subscriber
//! (Desktop window, CLI bridge, tests). Hot data (terminal output) never goes
//! through here — it uses per-session channels (ADR-0007).

use serde::Serialize;
use tokio::sync::broadcast;
use ts_rs::TS;

use crate::session::SessionInfo;

/// Every event the core publishes.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum CoreEvent {
    /// Connection groups were created, edited, deleted or reordered.
    GroupsChanged,
    /// Settings were saved.
    SettingsChanged,
    /// A session was opened or changed state (connected, exited, …).
    SessionChanged { session: Box<SessionInfo> },
    /// A session finished its close procedure and is gone.
    SessionClosed { id: String },
    /// SSH profiles were created, edited, deleted, or a password was saved.
    ProfilesChanged,
    /// Trusted host keys changed (trust, delete, import).
    KnownHostsChanged,
    /// Vault created / locked / unlocked.
    SecretsChanged,
    /// Named workspaces were saved or deleted.
    WorkspacesChanged,
    /// A file transfer was queued, progressed or finished (throttled).
    TransferChanged {
        transfer: Box<jafari_sftp::TransferInfo>,
    },
    /// A tunnel started, stopped, failed or its counters changed.
    TunnelChanged {
        status: Box<crate::tunnels::TunnelStatus>,
    },
    /// Tunnel profiles were created, edited or deleted.
    TunnelsChanged,
    /// Snippets were created, edited, deleted or imported.
    SnippetsChanged,
    /// Jafari Terminal CLI asked the Desktop window to open a saved workspace
    /// (`jafari workspace open`, ADR-0010).
    WorkspaceOpenRequested { id: String },
    /// A remote operation (server tools) was queued, started or finished.
    OperationChanged {
        operation: Box<crate::remote::ops::OperationInfo>,
    },
    // ── s7c: automation (runbooks) ──
    /// A runbook run started, progressed (a step on a server) or ended.
    AutomationRunChanged {
        run: Box<crate::remote::automation::RunInfo>,
    },
    // ── end s7c ──
    /// Team mode: sign-in, sign-out, device approval, a new certificate, the
    /// Team Server going away or coming back (docs/teams/CLIENT_IPC.md).
    TeamStatusChanged {
        status: Box<crate::team::TeamStatus>,
    },
    /// The cached catalog of team servers (or what the space trusts)
    /// changed: read it again with `team_servers`.
    TeamCatalogChanged,
    /// Access on request changed: an own request was created, decided,
    /// cancelled or expired, a grant started or ended, or the requests
    /// awaiting this member's decision changed. Read them again with
    /// `team_access_requests` / `team_access_inbox`.
    TeamAccessChanged,
    /// «Подготовить сервер» moved to its next step (phase 3).
    TeamPrepareProgress {
        progress: Box<crate::team::prepare::TeamPrepareProgress>,
    },
}

/// Broadcast bus. A slow subscriber loses old events (and is told how many)
/// instead of making the core buffer without bound.
#[derive(Clone, Debug)]
pub struct EventBus {
    tx: broadcast::Sender<CoreEvent>,
}

impl EventBus {
    pub const CAPACITY: usize = 256;

    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(Self::CAPACITY);
        Self { tx }
    }

    pub fn publish(&self, event: CoreEvent) {
        tracing::debug!(?event, "event");
        // No subscribers is fine (e.g. headless tests).
        let _ = self.tx.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.tx.subscribe()
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn every_subscriber_gets_every_event() {
        let bus = EventBus::new();
        let mut a = bus.subscribe();
        let mut b = bus.subscribe();
        bus.publish(CoreEvent::GroupsChanged);
        bus.publish(CoreEvent::SettingsChanged);
        for rx in [&mut a, &mut b] {
            assert_eq!(rx.recv().await.unwrap(), CoreEvent::GroupsChanged);
            assert_eq!(rx.recv().await.unwrap(), CoreEvent::SettingsChanged);
        }
    }

    #[tokio::test]
    async fn slow_subscriber_lags_instead_of_growing_memory() {
        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        for _ in 0..EventBus::CAPACITY + 10 {
            bus.publish(CoreEvent::GroupsChanged);
        }
        assert!(matches!(
            rx.recv().await,
            Err(broadcast::error::RecvError::Lagged(10))
        ));
    }

    #[test]
    fn serialises_with_a_type_tag() {
        let json = serde_json::to_value(CoreEvent::GroupsChanged).unwrap();
        assert_eq!(json, serde_json::json!({"type": "groupsChanged"}));
    }
}
