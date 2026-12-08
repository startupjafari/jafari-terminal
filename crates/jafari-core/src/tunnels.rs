//! Tunnel Manager: each running tunnel has its own SSH connection and a
//! supervisor task (connect → listen → watch → reconnect). When the SSH
//! connection drops, the listener is closed at once (no dead port that
//! accepts and hangs) and reopened after a successful reconnect.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jafari_ssh::Connection;
use jafari_storage::{SshProfile, TunnelProfile, TunnelType};
use jafari_tunnels::{StatsSnapshot, Tunnel, TunnelKind, TunnelSpec};

pub use jafari_tunnels::port_available;
use serde::Serialize;
use tokio::sync::watch;
use ts_rs::TS;

use crate::events::CoreEvent;
use crate::hostkeys::StorageVerifier;
use crate::session::Ctx;
use crate::session::ssh::{BACKOFF, ConnectFailure, SshCredentials, failure_error, plan_for};
use crate::{CoreError, CoreResult, ErrorPayload};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TunnelState {
    Stopped,
    Starting,
    Running,
    Reconnecting,
    Error,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TunnelStatus {
    pub id: String,
    pub state: TunnelState,
    /// Where it listens while running (e.g. `127.0.0.1:15432`).
    pub listening: Option<String>,
    pub error: Option<ErrorPayload>,
    pub stats: StatsSnapshot,
    pub revision: u32,
    // ── st4b: tunnel manager (ТЗ §22) ──
    /// When the current connection came up (ms since the epoch): the uptime.
    #[ts(type = "number | null")]
    pub running_since: Option<i64>,
    /// Reconnections since the tunnel was started.
    pub reconnects: u32,
    // ── end st4b ──
}

fn stopped(id: &str) -> TunnelStatus {
    TunnelStatus {
        id: id.to_owned(),
        state: TunnelState::Stopped,
        listening: None,
        error: None,
        stats: jafari_tunnels::Stats::default().snapshot(),
        revision: 0,
        running_since: None,
        reconnects: 0,
    }
}

struct Running {
    stop: watch::Sender<bool>,
    status: watch::Receiver<TunnelStatus>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Debug)]
pub struct TunnelManager {
    ctx: Ctx,
    running: Mutex<HashMap<String, RunningRef>>,
}

struct RunningRef(Running);
impl std::fmt::Debug for RunningRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Tunnel")
            .field("status", &*self.0.status.borrow())
            .finish()
    }
}

fn spec_of(t: &TunnelProfile) -> TunnelSpec {
    TunnelSpec {
        kind: match t.kind {
            TunnelType::Local => TunnelKind::Local,
            TunnelType::Remote => TunnelKind::Remote,
            TunnelType::Dynamic => TunnelKind::Dynamic,
        },
        bind_host: t.bind_host.clone(),
        bind_port: t.bind_port,
        target_host: t.target_host.clone(),
        target_port: t.target_port,
    }
}

impl TunnelManager {
    pub(crate) fn new(ctx: Ctx) -> Self {
        Self {
            ctx,
            running: Mutex::new(HashMap::new()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, RunningRef>> {
        self.running.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn status(&self, id: &str) -> TunnelStatus {
        self.lock()
            .get(id)
            .map(|r| r.0.status.borrow().clone())
            .unwrap_or_else(|| stopped(id))
    }

    pub fn statuses(&self) -> Vec<TunnelStatus> {
        self.lock()
            .values()
            .map(|r| r.0.status.borrow().clone())
            .collect()
    }

    /// Starts a saved tunnel. Returns at once; progress arrives as events.
    pub async fn start(&self, id: &str, creds: SshCredentials) -> CoreResult<TunnelStatus> {
        {
            let mut map = self.lock();
            if let Some(r) = map.get(id) {
                if !r.0.task.is_finished() {
                    return Err(CoreError::Conflict("the tunnel is already running".into()));
                }
                map.remove(id);
            }
        }
        let storage = self.ctx.storage.clone();
        let tid = id.to_owned();
        let (tunnel, profile, jump) = tokio::task::spawn_blocking(move || -> CoreResult<_> {
            let t = storage.get_tunnel(&tid)?;
            let p = storage.get_profile(&t.profile_id)?;
            let j = match &p.jump_profile_id {
                Some(j) => Some(storage.get_profile(j)?),
                None => None,
            };
            Ok((t, p, j))
        })
        .await??;
        let (status_tx, status_rx) = watch::channel(TunnelStatus {
            state: TunnelState::Starting,
            ..stopped(id)
        });
        let (stop_tx, stop_rx) = watch::channel(false);
        let sup = Supervisor {
            tunnel,
            profile,
            jump,
            creds,
            status: status_tx,
            stop: stop_rx,
            ctx: self.ctx.clone(),
        };
        let status = status_rx.borrow().clone();
        // Checked again under the same lock as the insert: two starts racing
        // (double click, a prompt's retry) must not leave an orphan supervisor
        // holding the port behind the one in the map.
        let mut map = self.lock();
        if map.get(id).is_some_and(|r| !r.0.task.is_finished()) {
            return Err(CoreError::Conflict("the tunnel is already running".into()));
        }
        sup.publish();
        let task = tokio::spawn(sup.run());
        map.insert(
            id.to_owned(),
            RunningRef(Running {
                stop: stop_tx,
                status: status_rx,
                task,
            }),
        );
        Ok(status)
    }

    /// Stops a tunnel; when this returns its port is closed.
    pub async fn stop(&self, id: &str) -> CoreResult<TunnelStatus> {
        let running = self.lock().remove(id);
        if let Some(r) = running {
            let _ = r.0.stop.send(true);
            let mut task = r.0.task;
            // A supervisor stuck in a slow goodbye is cancelled: dropping its
            // tunnel closes the port (jafari_tunnels::Tunnel aborts on drop),
            // so "stopped" is true when this returns.
            if tokio::time::timeout(Duration::from_secs(5), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
        let s = stopped(id);
        self.ctx.events.publish(CoreEvent::TunnelChanged {
            status: Box::new(s.clone()),
        });
        Ok(s)
    }

    pub async fn stop_all(&self) {
        let ids: Vec<String> = self.lock().keys().cloned().collect();
        for id in ids {
            let _ = self.stop(&id).await;
        }
    }

    /// Starts every tunnel marked auto-start (with stored credentials only).
    pub async fn autostart(&self) {
        let storage = self.ctx.storage.clone();
        let Ok(Ok(all)) = tokio::task::spawn_blocking(move || storage.list_tunnels()).await else {
            return;
        };
        for t in all.into_iter().filter(|t| t.auto_start) {
            if let Err(e) = self.start(&t.id, SshCredentials::default()).await {
                tracing::warn!(tunnel = %t.id, error = %e, "auto-start failed");
            }
        }
    }
}

struct Supervisor {
    tunnel: TunnelProfile,
    profile: SshProfile,
    jump: Option<SshProfile>,
    creds: SshCredentials,
    status: watch::Sender<TunnelStatus>,
    stop: watch::Receiver<bool>,
    ctx: Ctx,
}

enum Phase {
    Stop,
    Retry,
    Fail(CoreError),
}

impl Supervisor {
    fn publish(&self) {
        let status = self.status.borrow().clone();
        self.ctx.events.publish(CoreEvent::TunnelChanged {
            status: Box::new(status),
        });
    }

    fn set(&self, f: impl FnOnce(&mut TunnelStatus)) {
        self.status.send_modify(|s| {
            f(s);
            s.revision += 1;
        });
        self.publish();
    }

    async fn stopped(&mut self) -> bool {
        *self.stop.borrow()
    }

    async fn run(mut self) {
        let mut attempt = 0usize;
        loop {
            if self.stopped().await {
                break;
            }
            self.set(|s| {
                s.state = if attempt == 0 {
                    TunnelState::Starting
                } else {
                    s.reconnects += 1;
                    TunnelState::Reconnecting
                };
                s.listening = None;
                s.running_since = None;
            });
            match self.once(attempt).await {
                Phase::Stop => break,
                Phase::Retry => {
                    // A drop after a successful run starts a fresh series.
                    if self.status.borrow().state == TunnelState::Running {
                        attempt = 0;
                    }
                    attempt += 1;
                    if attempt > BACKOFF.len() {
                        self.set(|s| {
                            s.state = TunnelState::Error;
                            s.running_since = None;
                            s.error = Some(
                                CoreError::domain("tunnel.reconnect_failed", "could not reconnect")
                                    .payload(),
                            );
                        });
                        return;
                    }
                    let delay = BACKOFF[attempt - 1];
                    tokio::select! {
                        () = tokio::time::sleep(delay) => {}
                        _ = self.stop.wait_for(|s| *s) => break,
                    }
                }
                Phase::Fail(e) => {
                    tracing::info!(tunnel = %self.tunnel.id, code = e.code(), "tunnel error");
                    self.set(|s| {
                        s.state = TunnelState::Error;
                        s.listening = None;
                        s.running_since = None;
                        s.error = Some(e.payload());
                    });
                    return;
                }
            }
        }
        self.set(|s| {
            s.state = TunnelState::Stopped;
            s.listening = None;
            s.error = None;
            s.running_since = None;
        });
    }

    /// One connection lifetime. Returns what to do next.
    async fn once(&mut self, attempt: usize) -> Phase {
        let plan = match plan_for(
            self.ctx.secrets.clone(),
            self.profile.clone(),
            self.jump.clone(),
            self.creds.clone(),
        )
        .await
        {
            Ok(p) => p,
            Err(f) => {
                return Phase::Fail(failure_error(
                    f,
                    &self.profile,
                    self.jump.as_ref(),
                    &self.ctx.host_keys,
                ));
            }
        };
        let verifier = Arc::new(StorageVerifier(self.ctx.storage.clone()));
        let remote = self.tunnel.kind == TunnelType::Remote;
        let connect = async {
            if remote {
                Connection::open_with_forwarding(
                    &plan.target,
                    plan.jump.as_ref(),
                    &plan.options,
                    verifier,
                )
                .await
                .map(|(c, rx)| (c, Some(rx)))
            } else {
                Connection::open(&plan.target, plan.jump.as_ref(), &plan.options, verifier)
                    .await
                    .map(|c| (c, None))
            }
        };
        let (conn, rx) = tokio::select! {
            r = connect => match r {
                Ok(c) => c,
                Err(e) if attempt > 0 && e.is_transient() => return Phase::Retry,
                Err(e) => return Phase::Fail(failure_error(ConnectFailure::Ssh(e), &self.profile, self.jump.as_ref(), &self.ctx.host_keys)),
            },
            _ = self.stop.wait_for(|s| *s) => return Phase::Stop,
        };
        let conn = Arc::new(conn);
        let tunnel = match Tunnel::start(conn.clone(), rx, &spec_of(&self.tunnel)).await {
            Ok(t) => t,
            Err(e) => {
                close(conn).await;
                return Phase::Fail(CoreError::domain(e.code(), e.to_string()));
            }
        };
        tracing::info!(tunnel = %self.tunnel.id, listening = %tunnel.listening, "tunnel running");
        let listening = tunnel.listening.clone();
        let stats = tunnel.stats.clone();
        self.set(|s| {
            s.state = TunnelState::Running;
            s.listening = Some(listening);
            s.error = None;
            s.stats = stats.snapshot();
            s.running_since = Some(crate::remote::ops::now_ms());
        });
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut stop = self.stop.clone();
        let outcome = loop {
            tokio::select! {
                _ = stop.wait_for(|s| *s) => break Phase::Stop,
                () = conn.closed() => break Phase::Retry,
                _ = tick.tick() => {
                    let snap = stats.snapshot();
                    if snap != self.status.borrow().stats {
                        self.set(|s| s.stats = snap);
                    }
                }
            }
        };
        // Close the port first: nothing may connect to a dead tunnel.
        tunnel.stop().await;
        close(conn).await;
        if matches!(outcome, Phase::Retry) {
            tracing::info!(tunnel = %self.tunnel.id, "SSH connection lost; tunnel will reconnect");
        }
        outcome
    }
}

async fn close(conn: Arc<Connection>) {
    if let Ok(c) = Arc::try_unwrap(conn) {
        c.close().await;
    }
}
