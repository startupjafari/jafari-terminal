//! Session Manager: one lifecycle for every terminal session (spec §2, item 6).
//!
//! Each session is an actor (a Tokio task) that owns its backend — a local
//! PTY now, an SSH channel from Phase 3. The outside world talks to it with
//! messages; only the actor changes the session's state (OVERVIEW §6).
//!
//! Output path (ADR-0007): backend → actor → batches of up to 64 KiB or 16 ms
//! → [`FrameSink`] → UI → `ack`. Above the high watermark the actor stops
//! reading the backend, so backpressure reaches the shell / server.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use jafari_pty::{CloseReport, ExitInfo, ShellSpec};
use serde::Serialize;
use tokio::sync::{mpsc, oneshot, watch};
use ts_rs::TS;

use crate::events::{CoreEvent, EventBus};
use crate::flow::{FrameSink, StreamRegistry};
use crate::{CoreError, CoreResult, ErrorPayload};

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BroadcastResult {
    pub id: String,
    pub error: Option<ErrorPayload>,
}

mod local;
pub mod log;
mod pump;
pub(crate) mod ssh;

pub use local::LocalSpawn;
pub use ssh::{SshCredentials, SshSpawn, TeamSpawn};

/// Secret-store key of a profile's saved password.
pub fn secret_key_for(profile_id: &str) -> String {
    ssh::secret_key(profile_id)
}

/// Largest single input write accepted from the UI (it splits bigger pastes).
pub const MAX_INPUT_BYTES: usize = 1 << 20;
/// Output batching (ADR-0007).
pub const BATCH_BYTES: usize = 64 * 1024;
pub const BATCH_DELAY: std::time::Duration = std::time::Duration::from_millis(16);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SessionState {
    Idle,
    Connecting,
    Connected,
    Reconnecting,
    Disconnected,
    Error,
    Closing,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum SessionKind {
    #[serde(rename_all = "camelCase")]
    Local {
        shell_id: String,
        shell_name: String,
    },
    #[serde(rename_all = "camelCase")]
    Ssh {
        profile_id: String,
        profile_name: String,
        host: String,
        port: u16,
        username: String,
        via_jump: bool,
        /// Set for a server of the team catalog (then `profile_id` is
        /// `team:<server id>:<os user>`, not a saved profile).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        team_server_id: Option<String>,
        /// Phase 3: the team's gateway this session goes through (its name);
        /// absent for a direct connection.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        team_gateway: Option<String>,
        /// Phase 3: the gateway records this session — show «сессия
        /// записывается». Absent when not recorded.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(optional, as = "Option<bool>")]
        team_recorded: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SessionInfo {
    pub id: String,
    pub kind: SessionKind,
    pub title: String,
    pub state: SessionState,
    /// How the shell ended, once it has.
    pub exit: Option<ExitInfo>,
    pub error: Option<ErrorPayload>,
    #[ts(type = "number")]
    pub created_at: i64,
    /// Increases with every change. Consumers drop snapshots older than what
    /// they already have (an event and a list response can cross in flight).
    pub revision: u32,
    /// File name of the session log while logging is on.
    pub logging: Option<String>,
}

/// What a started actor hands back to the manager.
pub(crate) struct Started {
    pub commands: mpsc::Sender<Command>,
    pub input: mpsc::Sender<Vec<u8>>,
    pub info: watch::Receiver<SessionInfo>,
    pub finished: oneshot::Receiver<()>,
}

pub(crate) enum Command {
    Resize {
        cols: u16,
        rows: u16,
        reply: oneshot::Sender<CoreResult<()>>,
    },
    Attach(Box<dyn FrameSink>),
    /// Retry after an error or disconnect (SSH), with new credentials if any.
    Reconnect {
        creds: SshCredentials,
        reply: oneshot::Sender<CoreResult<()>>,
    },
    /// Turns the session log on or off; replies with the file name.
    Logging {
        enable: bool,
        reply: oneshot::Sender<CoreResult<Option<String>>>,
    },
    /// Opens an SFTP session on the live SSH connection.
    Sftp(oneshot::Sender<CoreResult<jafari_sftp::RemoteFs>>),
    /// Starts a command on its own channel of the live SSH connection.
    Exec {
        command: String,
        reply: oneshot::Sender<CoreResult<jafari_ssh::Exec>>,
    },
    Close(oneshot::Sender<CloseReport>),
}

/// Handle the manager keeps for a running session.
struct Entry {
    commands: mpsc::Sender<Command>,
    input: mpsc::Sender<Vec<u8>>,
    info: watch::Receiver<SessionInfo>,
}

/// Shared context every actor needs.
#[derive(Clone, Debug)]
pub(crate) struct Ctx {
    pub events: EventBus,
    pub streams: StreamRegistry,
    pub storage: jafari_storage::Storage,
    pub secrets: Arc<jafari_security::SecretStore>,
    pub host_keys: crate::hostkeys::HostKeys,
    pub team: crate::team::TeamService,
    /// Where session logs are written.
    pub log_dir: std::path::PathBuf,
}

type SessionMap = Mutex<HashMap<String, EntryRef>>;

#[derive(Debug)]
pub struct SessionManager {
    ctx: Ctx,
    sessions: Arc<SessionMap>,
}

/// `Entry` is not `Debug` (it holds channels); wrap it for the manager.
struct EntryRef(Arc<Entry>);

impl std::fmt::Debug for EntryRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("info", &*self.0.info.borrow())
            .finish()
    }
}

impl SessionManager {
    pub(crate) fn new(ctx: Ctx) -> Self {
        Self {
            ctx,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, EntryRef>> {
        self.sessions.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn entry(&self, id: &str) -> CoreResult<Arc<Entry>> {
        self.lock()
            .get(id)
            .map(|e| e.0.clone())
            .ok_or_else(|| CoreError::NotFound(format!("session not found: {id}")))
    }

    pub fn shells(&self) -> Vec<ShellSpec> {
        jafari_pty::discover_shells()
    }

    /// Opens a local terminal with `shell_id` (or the default shell).
    pub async fn open_local(
        &self,
        spawn: LocalSpawn,
        sink: Box<dyn FrameSink>,
    ) -> CoreResult<SessionInfo> {
        let id = uuid::Uuid::new_v4().to_string();
        let started = local::start(id.clone(), spawn, sink, self.ctx.clone())?;
        Ok(self.register(id, started))
    }

    /// Opens an SSH terminal for a saved profile. Returns at once in state
    /// `Connecting`; progress arrives as `SessionChanged` events.
    pub async fn open_ssh(
        &self,
        spawn: SshSpawn,
        sink: Box<dyn FrameSink>,
    ) -> CoreResult<SessionInfo> {
        let id = uuid::Uuid::new_v4().to_string();
        let started = ssh::start(id.clone(), spawn, sink, self.ctx.clone()).await?;
        Ok(self.register(id, started))
    }

    /// Opens an SSH terminal on a server of the team catalog as one of the
    /// OS users the member may use. Same lifecycle as [`Self::open_ssh`].
    pub async fn open_team(
        &self,
        spawn: TeamSpawn,
        sink: Box<dyn FrameSink>,
    ) -> CoreResult<SessionInfo> {
        let id = uuid::Uuid::new_v4().to_string();
        let started = ssh::start_team(id.clone(), spawn, sink, self.ctx.clone()).await?;
        Ok(self.register(id, started))
    }

    /// Phase 3: a one-off test login to a team server on a new connection
    /// (`ssh::team_probe`). No session is registered.
    pub(crate) async fn team_probe(
        &self,
        server_id: &str,
        os_user: &str,
    ) -> CoreResult<Option<String>> {
        ssh::team_probe(&self.ctx, server_id, os_user).await
    }

    /// Starts or stops logging this session's output.
    pub async fn set_logging(&self, id: &str, enable: bool) -> CoreResult<Option<String>> {
        let (reply, rx) = oneshot::channel();
        self.send(id, Command::Logging { enable, reply }).await?;
        rx.await
            .map_err(|_| CoreError::Conflict("session is closing".into()))?
    }

    pub(crate) fn log_dir(&self) -> &std::path::Path {
        &self.ctx.log_dir
    }

    /// SFTP over a connected SSH session (no second login).
    pub async fn open_sftp(&self, id: &str) -> CoreResult<jafari_sftp::RemoteFs> {
        let (reply, rx) = oneshot::channel();
        self.send(id, Command::Sftp(reply)).await?;
        rx.await
            .map_err(|_| CoreError::Conflict("session is closing".into()))?
    }

    /// Starts `command` on a new channel of a connected SSH session (no
    /// second login, the shell is untouched); the caller collects the output.
    pub async fn exec(&self, id: &str, command: &str) -> CoreResult<jafari_ssh::Exec> {
        let (reply, rx) = oneshot::channel();
        self.send(
            id,
            Command::Exec {
                command: command.to_owned(),
                reply,
            },
        )
        .await?;
        rx.await
            .map_err(|_| CoreError::Conflict("session is closing".into()))?
    }

    /// Retries a disconnected or failed SSH session.
    pub async fn reconnect(&self, id: &str, creds: SshCredentials) -> CoreResult<()> {
        let (reply, rx) = oneshot::channel();
        self.send(id, Command::Reconnect { creds, reply }).await?;
        rx.await
            .map_err(|_| CoreError::Conflict("session is closing".into()))?
    }

    fn register(&self, id: String, started: Started) -> SessionInfo {
        let info = started.info.borrow().clone();
        self.lock().insert(
            id.clone(),
            EntryRef(Arc::new(Entry {
                commands: started.commands,
                input: started.input,
                info: started.info,
            })),
        );
        // Forget the session once its actor has finished (closed).
        let finished = started.finished;
        let sessions: Weak<SessionMap> = Arc::downgrade(&self.sessions);
        let ctx = self.ctx.clone();
        tokio::spawn(async move {
            let _ = finished.await;
            ctx.streams.remove(&id);
            if let Some(map) = sessions.upgrade() {
                map.lock().unwrap_or_else(|p| p.into_inner()).remove(&id);
            }
            ctx.events.publish(CoreEvent::SessionClosed { id });
        });
        info
    }

    pub fn list(&self) -> Vec<SessionInfo> {
        let mut all: Vec<_> = self
            .lock()
            .values()
            .map(|e| e.0.info.borrow().clone())
            .collect();
        all.sort_by_key(|s| s.created_at);
        all
    }

    pub fn get(&self, id: &str) -> CoreResult<SessionInfo> {
        Ok(self.entry(id)?.info.borrow().clone())
    }

    /// User input. Queued to the session's writer, so a full PTY input
    /// buffer never blocks output processing.
    pub async fn write(&self, id: &str, data: Vec<u8>) -> CoreResult<()> {
        if data.len() > MAX_INPUT_BYTES {
            return Err(CoreError::invalid(
                "data",
                format!("at most {MAX_INPUT_BYTES} bytes per write"),
            ));
        }
        let entry = self.entry(id)?;
        entry
            .input
            .send(data)
            .await
            .map_err(|_| CoreError::Conflict("session is closing".into()))
    }

    /// Broadcast mode: the same input to every listed session. Each session
    /// gets it or reports why not; one failure never stops the others.
    pub async fn broadcast(
        &self,
        ids: &[String],
        data: Vec<u8>,
    ) -> CoreResult<Vec<BroadcastResult>> {
        if ids.is_empty() || ids.len() > 64 {
            return Err(CoreError::invalid("ids", "1..=64 sessions"));
        }
        let mut seen = std::collections::HashSet::new();
        if !ids.iter().all(|i| seen.insert(i)) {
            return Err(CoreError::invalid("ids", "duplicate session"));
        }
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            let error = self
                .write(id, data.clone())
                .await
                .err()
                .map(|e| e.payload());
            out.push(BroadcastResult {
                id: id.clone(),
                error,
            });
        }
        Ok(out)
    }

    /// Resizes the terminal (local PTY, SSH `window-change`). The size is
    /// checked here for every backend: an SSH session that is (re)connecting
    /// stores it for its next PTY request without passing it through the PTY.
    pub async fn resize(&self, id: &str, cols: u16, rows: u16) -> CoreResult<()> {
        jafari_pty::validate_size(cols, rows).map_err(local::pty_error)?;
        let (reply, rx) = oneshot::channel();
        self.send(id, Command::Resize { cols, rows, reply }).await?;
        rx.await
            .map_err(|_| CoreError::Conflict("session is closing".into()))?
    }

    /// Points the session's output at a new consumer (e.g. after the UI reloaded).
    pub async fn attach(&self, id: &str, sink: Box<dyn FrameSink>) -> CoreResult<()> {
        self.send(id, Command::Attach(sink)).await
    }

    /// Closes the session and waits for the close procedure to finish.
    pub async fn close(&self, id: &str) -> CoreResult<CloseReport> {
        let (reply, rx) = oneshot::channel();
        self.send(id, Command::Close(reply)).await?;
        rx.await
            .map_err(|_| CoreError::Internal("session ended without a close report".into()))
    }

    /// Closes every session concurrently (application exit).
    pub async fn shutdown(&self) -> Vec<CloseReport> {
        let ids: Vec<String> = self.lock().keys().cloned().collect();
        let mut tasks = tokio::task::JoinSet::new();
        for id in ids {
            if let Ok(entry) = self.entry(&id) {
                tasks.spawn(async move {
                    let (reply, rx) = oneshot::channel();
                    entry.commands.send(Command::Close(reply)).await.ok()?;
                    rx.await.ok()
                });
            }
        }
        let mut reports = Vec::new();
        while let Some(r) = tasks.join_next().await {
            if let Ok(Some(report)) = r {
                reports.push(report);
            }
        }
        reports
    }

    async fn send(&self, id: &str, cmd: Command) -> CoreResult<()> {
        self.entry(id)?
            .commands
            .send(cmd)
            .await
            .map_err(|_| CoreError::Conflict("session is closing".into()))
    }
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}
