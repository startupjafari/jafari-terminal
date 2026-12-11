//! SSH terminal sessions: an actor that connects, pumps the remote shell,
//! detects drops and reconnects (OVERVIEW §6).
//!
//! States: Connecting → Connected → (Disconnected | Reconnecting → Connected
//! | Error). A changed host key or a credential problem never retries
//! automatically; the user decides (trust dialog, password prompt).

use std::sync::Arc;
use std::time::{Duration, Instant};

use jafari_pty::{CloseMethod, CloseReport, ExitInfo};
use jafari_security::{SecretString, SecurityError};
use jafari_ssh::{
    Auth, Connection, Options, PtyRequest, Shell, ShellEvent, ShellWriter, SshError, Target,
};
use jafari_storage::{AuthMethod, SshProfile};
use serde_json::json;
use tokio::sync::{mpsc, oneshot, watch};

use super::pump::Pump;
use super::{Command, Ctx, SessionInfo, SessionKind, SessionState, Started, now_ms};
use crate::events::CoreEvent;
use crate::flow::FrameSink;
use crate::hostkeys::StorageVerifier;
use crate::{CoreError, CoreResult};

/// Delays between automatic reconnect attempts.
pub(crate) const BACKOFF: &[Duration] = &[
    Duration::from_millis(500),
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
    Duration::from_secs(15),
    Duration::from_secs(15),
    Duration::from_secs(15),
];

/// Secrets the user typed for this session. Kept in memory (zeroed on drop)
/// so automatic reconnects do not ask again; saved only if requested.
#[derive(Clone, Debug, Default)]
pub struct SshCredentials {
    pub password: Option<SecretString>,
    pub passphrase: Option<SecretString>,
    pub jump_password: Option<SecretString>,
    pub jump_passphrase: Option<SecretString>,
    /// Save `password` (and `jump_password`) in the keychain/vault after a
    /// successful login.
    pub save_password: bool,
}

impl SshCredentials {
    fn merge(&mut self, newer: SshCredentials) {
        if newer.password.is_some() {
            self.password = newer.password;
        }
        if newer.passphrase.is_some() {
            self.passphrase = newer.passphrase;
        }
        if newer.jump_password.is_some() {
            self.jump_password = newer.jump_password;
        }
        if newer.jump_passphrase.is_some() {
            self.jump_passphrase = newer.jump_passphrase;
        }
        self.save_password |= newer.save_password;
    }
}

#[derive(Clone, Debug)]
pub struct SshSpawn {
    pub profile_id: String,
    pub cols: u16,
    pub rows: u16,
    pub creds: SshCredentials,
}

/// A terminal on a server of the team catalog (docs/teams/ARCHITECTURE.md
/// §4): no saved profile, no password — the team certificate.
#[derive(Clone, Debug)]
pub struct TeamSpawn {
    pub server_id: String,
    /// One of the OS users the catalog allows this member.
    pub os_user: String,
    pub cols: u16,
    pub rows: u16,
    /// Phase 3: directly or through the team's gateway (the catalog
    /// decides with `Auto`; a gateway-only server is never dialled directly).
    pub via: crate::team::TeamVia,
}

/// What ties a session to a server of the team catalog.
#[derive(Clone, Debug)]
struct TeamRef {
    server_id: String,
    os_user: String,
    via: crate::team::TeamVia,
    /// Phase 3: the gateway of the current connection, if any.
    gateway: Option<crate::team::gateway::GatewayDial>,
}

pub(crate) fn secret_key(profile_id: &str) -> String {
    format!("ssh-password:{profile_id}")
}

pub(crate) async fn start(
    id: String,
    spawn: SshSpawn,
    sink: Box<dyn FrameSink>,
    ctx: Ctx,
) -> CoreResult<Started> {
    jafari_pty::validate_size(spawn.cols, spawn.rows)
        .map_err(|e| CoreError::invalid("size", e.to_string()))?;
    let storage = ctx.storage.clone();
    let pid = spawn.profile_id.clone();
    let (profile, jump) = tokio::task::spawn_blocking(move || -> CoreResult<_> {
        let profile = storage.get_profile(&pid)?;
        let jump = match &profile.jump_profile_id {
            Some(j) => Some(storage.get_profile(j)?),
            None => None,
        };
        Ok((profile, jump))
    })
    .await??;
    launch(
        id,
        profile,
        jump,
        None,
        spawn.creds,
        (spawn.cols, spawn.rows),
        sink,
        ctx,
    )
}

/// Like [`start`] for a server of the team catalog: the "profile" is built
/// from the catalog entry and exists only for this session.
pub(crate) async fn start_team(
    id: String,
    spawn: TeamSpawn,
    sink: Box<dyn FrameSink>,
    ctx: Ctx,
) -> CoreResult<Started> {
    jafari_pty::validate_size(spawn.cols, spawn.rows)
        .map_err(|e| CoreError::invalid("size", e.to_string()))?;
    let profile = ctx
        .team
        .server_profile(&spawn.server_id, &spawn.os_user)
        .await?;
    // Decided before anything is dialled, so that the tab says from the
    // start whether it goes through the gateway and is recorded.
    let gateway = ctx
        .team
        .dial(&spawn.server_id, &spawn.os_user, spawn.via)
        .await?;
    launch(
        id,
        profile,
        None,
        Some(TeamRef {
            server_id: spawn.server_id,
            os_user: spawn.os_user,
            via: spawn.via,
            gateway,
        }),
        SshCredentials::default(),
        (spawn.cols, spawn.rows),
        sink,
        ctx,
    )
}

#[allow(clippy::too_many_arguments)]
fn launch(
    id: String,
    profile: SshProfile,
    jump: Option<SshProfile>,
    team: Option<TeamRef>,
    creds: SshCredentials,
    size: (u16, u16),
    sink: Box<dyn FrameSink>,
    ctx: Ctx,
) -> CoreResult<Started> {
    let info = SessionInfo {
        id: id.clone(),
        kind: SessionKind::Ssh {
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            host: profile.host.clone(),
            port: profile.port,
            username: profile.username.clone(),
            via_jump: jump.is_some(),
            team_server_id: team.as_ref().map(|t| t.server_id.clone()),
            team_gateway: team
                .as_ref()
                .and_then(|t| t.gateway.as_ref())
                .map(|g| g.gateway.clone()),
            team_recorded: team
                .as_ref()
                .and_then(|t| t.gateway.as_ref())
                .is_some_and(|g| g.recorded),
        },
        title: profile.name.clone(),
        state: SessionState::Connecting,
        exit: None,
        error: None,
        created_at: now_ms(),
        revision: 0,
        logging: None,
    };
    let (info_tx, info_rx) = watch::channel(info.clone());
    ctx.events.publish(CoreEvent::SessionChanged {
        session: Box::new(info),
    });

    let (writer_tx, writer_rx) = watch::channel(None);
    let (input_tx, input_rx) = mpsc::channel(256);
    let input_task = tokio::spawn(pump_input(input_rx, writer_rx));
    let (cmd_tx, cmd_rx) = mpsc::channel(32);
    let (done_tx, done_rx) = oneshot::channel();
    let pump = Pump::new(&id, sink, ctx.clone());
    tokio::spawn(
        Actor {
            id,
            profile,
            jump,
            team,
            creds,
            size,
            commands: cmd_rx,
            pump,
            info: info_tx,
            writer: writer_tx,
            input_task,
            ctx,
        }
        .run(done_tx),
    );
    Ok(Started {
        commands: cmd_tx,
        input: input_tx,
        info: info_rx,
        finished: done_rx,
    })
}

/// Input goes to whatever shell is current; while disconnected it is dropped.
async fn pump_input(
    mut input: mpsc::Receiver<Vec<u8>>,
    writer: watch::Receiver<Option<ShellWriter>>,
) {
    while let Some(data) = input.recv().await {
        let current = writer.borrow().clone();
        if let Some(w) = current {
            let _ = w.write_all(&data).await;
        }
    }
}

enum Outcome {
    Close(Option<oneshot::Sender<CloseReport>>),
    Reconnect,
}

enum Ended {
    Close(Option<oneshot::Sender<CloseReport>>),
    /// The remote shell exited (user typed `exit`, server ended it).
    Exited(ExitInfo),
    /// The connection dropped (network, server down, keep-alive timeout).
    Dropped,
}

struct Actor {
    id: String,
    profile: SshProfile,
    jump: Option<SshProfile>,
    /// Set when the session is a server of the team catalog.
    team: Option<TeamRef>,
    creds: SshCredentials,
    size: (u16, u16),
    commands: mpsc::Receiver<Command>,
    pump: Pump,
    info: watch::Sender<SessionInfo>,
    writer: watch::Sender<Option<ShellWriter>>,
    input_task: tokio::task::JoinHandle<()>,
    ctx: Ctx,
}

impl Actor {
    fn update(&self, f: impl FnOnce(&mut SessionInfo)) {
        self.info.send_modify(|i| {
            f(i);
            i.revision += 1;
        });
        let session = self.info.borrow().clone();
        self.ctx.events.publish(CoreEvent::SessionChanged {
            session: Box::new(session),
        });
    }

    fn set_state(&self, state: SessionState) {
        self.update(|i| {
            i.state = state;
            if state != SessionState::Error {
                i.error = None;
            }
        });
    }

    async fn run(mut self, done: oneshot::Sender<()>) {
        let started = Instant::now();
        let mut attempt = 0usize;
        if self.pump.auto_log() {
            let title = self.info.borrow().title.clone();
            if let Ok(name) = self.pump.set_logging(&title, true) {
                self.update(|i| i.logging = name);
            }
        }
        let reply = 'session: loop {
            self.set_state(if attempt == 0 {
                SessionState::Connecting
            } else {
                SessionState::Reconnecting
            });
            // The PTY is requested at this size; a resize during the
            // handshake is applied once connected (run_connected).
            let requested = self.size;
            let result = match self.connect_interruptible().await {
                Err(close) => break 'session close,
                Ok(r) => r,
            };
            match result {
                Ok((conn, shell)) => {
                    // Accept input before telling the user we are back.
                    self.writer.send_replace(Some(shell.writer()));
                    if attempt > 0 {
                        self.pump
                            .notice("переподключено — это новая сессия shell на сервере");
                    }
                    self.on_connected().await;
                    // The local connection history is personal: a team
                    // server leaves no row there (the space has its own log).
                    let row = match self.team {
                        Some(_) => None,
                        None => {
                            history_start(
                                self.ctx.storage.clone(),
                                self.profile.clone(),
                                jafari_storage::HistoryStatus::Connected,
                                None,
                            )
                            .await
                        }
                    };
                    let ended = self.run_connected(conn, shell, requested).await;
                    history_end(self.ctx.storage.clone(), row).await;
                    if self.team.is_some() {
                        self.ctx.team.session_closed(&self.id).await;
                    }
                    match ended {
                        Ended::Close(reply) => break 'session reply,
                        Ended::Exited(exit) => {
                            self.update(|i| {
                                i.state = SessionState::Disconnected;
                                i.exit = Some(exit);
                            });
                        }
                        Ended::Dropped if self.profile.auto_reconnect => {
                            self.pump.notice("соединение потеряно — переподключение…");
                            attempt = 1;
                            if let Err(close) = self.backoff(attempt).await {
                                break 'session close;
                            }
                            continue 'session;
                        }
                        Ended::Dropped => {
                            self.pump.notice("соединение потеряно");
                            self.fail(CoreError::domain("ssh.disconnected", "connection lost"));
                        }
                    }
                }
                Err(e) => {
                    let transient = matches!(&e, ConnectFailure::Ssh(s) if s.is_transient());
                    if attempt > 0 && transient && attempt < BACKOFF.len() {
                        attempt += 1;
                        if let Err(close) = self.backoff(attempt).await {
                            break 'session close;
                        }
                        continue 'session;
                    }
                    if attempt > 0 && transient {
                        self.pump.notice("переподключиться не удалось");
                    }
                    let err = self.error_payload(e);
                    // A prompt (password, passphrase, unknown host key) is not
                    // a failed connection: the user answers and it goes on.
                    if !WAITS_FOR_USER.contains(&err.code()) && self.team.is_none() {
                        history_start(
                            self.ctx.storage.clone(),
                            self.profile.clone(),
                            jafari_storage::HistoryStatus::Failed,
                            Some(err.code().to_owned()),
                        )
                        .await;
                    }
                    self.fail(err);
                }
            }
            // Disconnected or Error: wait for the user.
            match self.idle().await {
                Outcome::Close(reply) => break 'session reply,
                Outcome::Reconnect => attempt = 0,
            }
        };

        self.set_state(SessionState::Closing);
        self.writer.send_replace(None);
        self.input_task.abort();
        self.pump.close();
        tracing::info!(session = %self.id, "ssh session closed");
        if let Some(reply) = reply {
            let _ = reply.send(CloseReport {
                method: CloseMethod::Hangup,
                elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                exit: self.info.borrow().exit.clone(),
                confirmed: true,
            });
        }
        let _ = done.send(());
    }

    fn fail(&self, err: CoreError) {
        tracing::info!(session = %self.id, code = err.code(), "ssh session error");
        let payload = err.payload();
        self.update(|i| {
            i.state = SessionState::Error;
            i.error = Some(payload);
        });
    }

    /// Waits between reconnect attempts; still obeys Close/Resize/Attach.
    async fn backoff(
        &mut self,
        attempt: usize,
    ) -> Result<(), Option<oneshot::Sender<CloseReport>>> {
        let delay = BACKOFF[(attempt - 1).min(BACKOFF.len() - 1)];
        self.set_state(SessionState::Reconnecting);
        let sleep = tokio::time::sleep(delay);
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                () = &mut sleep => return Ok(()),
                cmd = self.commands.recv() => match self.common(cmd) {
                    Some(Outcome::Close(reply)) => return Err(reply),
                    Some(Outcome::Reconnect) => return Ok(()),
                    None => {}
                },
                () = self.pump.flush_timer() => self.pump.flush(),
            }
        }
    }

    /// Commands valid in every state. Returns Some for those that end the wait.
    fn common(&mut self, cmd: Option<Command>) -> Option<Outcome> {
        match cmd {
            None => Some(Outcome::Close(None)),
            Some(Command::Close(reply)) => Some(Outcome::Close(Some(reply))),
            Some(Command::Resize { cols, rows, reply }) => {
                self.size = (cols, rows);
                let _ = reply.send(Ok(()));
                None
            }
            Some(Command::Attach(sink)) => {
                self.pump.attach(sink);
                None
            }
            Some(Command::Reconnect { creds, reply }) => {
                self.creds.merge(creds);
                let _ = reply.send(Ok(()));
                Some(Outcome::Reconnect)
            }
            Some(Command::Sftp(reply)) => {
                let _ = reply.send(Err(CoreError::domain(
                    "sftp.not_connected",
                    "the SSH session is not connected",
                )));
                None
            }
            Some(Command::Exec { reply, .. }) => {
                let _ = reply.send(Err(CoreError::domain(
                    "exec.not_connected",
                    "the SSH session is not connected",
                )));
                None
            }
            Some(Command::Logging { enable, reply }) => {
                let title = self.info.borrow().title.clone();
                let r = self.pump.set_logging(&title, enable);
                if let Ok(name) = &r {
                    let name = name.clone();
                    self.update(|i| i.logging = name);
                }
                let _ = reply.send(r);
                None
            }
        }
    }

    async fn idle(&mut self) -> Outcome {
        loop {
            tokio::select! {
                cmd = self.commands.recv() => if let Some(o) = self.common(cmd) { return o; },
                () = self.pump.flush_timer() => self.pump.flush(),
                () = self.pump.resume() => self.pump.on_resume(),
            }
        }
    }

    /// Connects while still answering commands. `Err` = closed meanwhile.
    async fn connect_interruptible(
        &mut self,
    ) -> Result<Result<(Connection, Shell), ConnectFailure>, Option<oneshot::Sender<CloseReport>>>
    {
        let plan = match self.plan().await {
            Ok(p) => p,
            Err(e) => return Ok(Err(e)),
        };
        self.note_gateway(plan.gateway.clone());
        let ctx = self.ctx.clone();
        let size = self.size;
        let term = self.profile.term_type.clone();
        let connect = async move {
            let verifier = Arc::new(StorageVerifier(ctx.storage.clone()));
            let conn =
                Connection::open(&plan.target, plan.jump.as_ref(), &plan.options, verifier).await?;
            let shell = conn
                .shell(&PtyRequest {
                    term,
                    cols: size.0,
                    rows: size.1,
                })
                .await?;
            Ok::<_, SshError>((conn, shell))
        };
        tokio::pin!(connect);
        loop {
            tokio::select! {
                r = &mut connect => return Ok(r.map_err(ConnectFailure::Ssh)),
                cmd = self.commands.recv() => match cmd {
                    // Already (re)connecting: a manual reconnect just updates credentials.
                    Some(Command::Reconnect { creds, reply }) => {
                        self.creds.merge(creds);
                        let _ = reply.send(Ok(()));
                    }
                    other => if let Some(Outcome::Close(reply)) = self.common(other) {
                        return Err(reply);
                    },
                },
            }
        }
    }

    /// Resolves credentials (memory → keychain/vault) into a connect plan.
    /// Takes owned data: nothing borrowed from the actor crosses an await.
    fn plan(
        &self,
    ) -> impl std::future::Future<Output = Result<Plan, ConnectFailure>> + Send + use<> {
        let secrets = self.ctx.secrets.clone();
        let profile = self.profile.clone();
        let jump = self.jump.clone();
        let creds = self.creds.clone();
        let team = self.team.clone();
        let service = self.ctx.team.clone();
        async move {
            match team {
                Some(team) => team_plan(service, profile, team).await,
                None => plan_for(secrets, profile, jump, creds).await,
            }
        }
    }

    /// Phase 3: the way in can change between reconnects (an administrator
    /// switched the server to the gateway): the tab says it at once.
    fn note_gateway(&mut self, gateway: Option<crate::team::gateway::GatewayDial>) {
        let Some(team) = self.team.as_mut() else {
            return;
        };
        if team.gateway == gateway {
            return;
        }
        let name = gateway.as_ref().map(|g| g.gateway.clone());
        let recorded = gateway.as_ref().is_some_and(|g| g.recorded);
        team.gateway = gateway;
        self.update(|i| {
            if let SessionKind::Ssh {
                team_gateway,
                team_recorded,
                ..
            } = &mut i.kind
            {
                *team_gateway = name;
                *team_recorded = recorded;
            }
        });
    }

    /// Phase 3: SFTP through the gateway only where the route allows it
    /// (the gateway refuses it too; this says why, before trying).
    fn sftp_refused(&self) -> Option<CoreError> {
        let gateway = self.team.as_ref()?.gateway.as_ref()?;
        (!gateway.allow_sftp).then(|| {
            CoreError::domain(
                "team.sftp_not_allowed",
                format!(
                    "file transfer through the gateway {} is not allowed for this server",
                    gateway.gateway
                ),
            )
        })
    }

    async fn on_connected(&mut self) {
        self.set_state(SessionState::Connected);
        if self.team.is_some() {
            // Reported to the space; nothing is written to personal data.
            self.ctx
                .team
                .session_opened(&self.id, &self.profile.id)
                .await;
            return;
        }
        let storage = self.ctx.storage.clone();
        let pid = self.profile.id.clone();
        let _ = tokio::task::spawn_blocking(move || storage.touch_profile_connected(&pid)).await;
        if self.creds.save_password {
            self.save_passwords().await;
            self.creds.save_password = false;
        }
    }

    /// Saves typed passwords after they proved correct.
    async fn save_passwords(&mut self) {
        let mut todo = Vec::new();
        if self.profile.auth_method == AuthMethod::Password
            && let Some(p) = &self.creds.password
        {
            todo.push((self.profile.id.clone(), p.clone()));
        }
        if let (Some(j), Some(p)) = (&self.jump, &self.creds.jump_password)
            && j.auth_method == AuthMethod::Password
        {
            todo.push((j.id.clone(), p.clone()));
        }
        for (pid, secret) in todo {
            let secrets = self.ctx.secrets.clone();
            let storage = self.ctx.storage.clone();
            let id = pid.clone();
            let result = tokio::task::spawn_blocking(move || -> Result<(), String> {
                secrets
                    .set(&secret_key(&id), &secret)
                    .map_err(|e| e.to_string())?;
                storage
                    .set_password_saved(&id, true)
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap_or_else(|e| Err(e.to_string()));
            match result {
                Ok(()) => {
                    if pid == self.profile.id {
                        self.profile.password_saved = true;
                    }
                    self.ctx.events.publish(CoreEvent::ProfilesChanged);
                }
                Err(e) => {
                    tracing::warn!(profile = %pid, error = %e, "password not saved");
                    self.pump.notice(&format!("пароль не сохранён: {e}"));
                }
            }
        }
    }

    async fn run_connected(
        &mut self,
        conn: Connection,
        mut shell: Shell,
        requested: (u16, u16),
    ) -> Ended {
        self.writer.send_replace(Some(shell.writer()));
        let writer = shell.writer();
        // The pane was resized while connecting: the PTY still has the old size.
        if self.size != requested {
            let _ = writer.resize(self.size.0, self.size.1).await;
        }
        let mut exit: Option<ExitInfo> = None;
        let ended = loop {
            let can_read = self.pump.can_read();
            tokio::select! {
                biased;
                cmd = self.commands.recv() => match cmd {
                    Some(Command::Resize { cols, rows, reply }) => {
                        self.size = (cols, rows);
                        let r = writer.resize(cols, rows).await.map_err(|e| CoreError::domain(e.code(), e.to_string()));
                        let _ = reply.send(r);
                    }
                    Some(Command::Reconnect { reply, .. }) => {
                        let _ = reply.send(Err(CoreError::Conflict("already connected".into())));
                    }
                    Some(Command::Sftp(reply)) if self.sftp_refused().is_some() => {
                        if let Some(e) = self.sftp_refused() {
                            let _ = reply.send(Err(e));
                        }
                    }
                    Some(Command::Sftp(reply)) => {
                        // Opening the channel is quick; done inline so the
                        // connection is guaranteed alive while it happens.
                        let open = async {
                            match conn.sftp_stream().await {
                                Ok(stream) => jafari_sftp::RemoteFs::connect(stream)
                                    .await
                                    .map_err(|e| CoreError::domain(e.code(), e.to_string())),
                                Err(e) => Err(CoreError::domain(e.code(), e.to_string())),
                            }
                        };
                        let r = tokio::time::timeout(CHANNEL_OPEN_TIMEOUT, open)
                            .await
                            .unwrap_or_else(|_| Err(channel_timeout("SFTP")));
                        let _ = reply.send(r);
                    }
                    Some(Command::Exec { command, reply }) => {
                        // Like SFTP: only the channel is opened here; the
                        // caller waits for the output outside this loop.
                        let r = tokio::time::timeout(CHANNEL_OPEN_TIMEOUT, conn.exec_start(&command))
                            .await
                            .unwrap_or_else(|_| Err(SshError::Timeout(CHANNEL_OPEN_TIMEOUT)))
                            .map_err(|e| CoreError::domain(e.code(), e.to_string()));
                        let _ = reply.send(r);
                    }
                    other => if let Some(Outcome::Close(reply)) = self.common(other) {
                        writer.close().await;
                        break Ended::Close(reply);
                    },
                },
                () = self.pump.flush_timer() => self.pump.flush(),
                () = self.pump.resume() => self.pump.on_resume(),
                ev = shell.next(), if can_read => match ev {
                    ShellEvent::Data(d) => self.pump.push(&d),
                    ShellEvent::Exit { code, signal } => exit = Some(ExitInfo { code, signal }),
                    ShellEvent::Closed => {
                        self.pump.flush();
                        break match exit.take() {
                            Some(e) => Ended::Exited(e),
                            None if connection_gone(&conn).await => Ended::Dropped,
                            // Channel closed without a status while the
                            // connection lives: the server ended the shell.
                            None => Ended::Exited(ExitInfo { code: 0, signal: None }),
                        };
                    }
                },
            }
        };
        self.writer.send_replace(None);
        conn.close().await;
        ended
    }

    fn error_payload(&self, failure: ConnectFailure) -> CoreError {
        failure_error(
            failure,
            &self.profile,
            self.jump.as_ref(),
            &self.ctx.host_keys,
        )
    }
}

/// Longest wait for the server to open an SFTP or exec channel. These are
/// awaited inside the session actor, so a server that never answers must not
/// freeze the terminal's output for longer than this.
const CHANNEL_OPEN_TIMEOUT: Duration = Duration::from_secs(10);

fn channel_timeout(what: &str) -> CoreError {
    CoreError::domain(
        "ssh.timeout",
        format!("the server did not open the {what} channel in {CHANNEL_OPEN_TIMEOUT:?}"),
    )
}

/// Whether the shell channel closed because the whole connection died. The
/// channel's end can be seen a moment before the connection reports itself
/// closed; a short grace keeps a network drop from passing for a normal
/// end of the shell (which would skip the automatic reconnect).
async fn connection_gone(conn: &Connection) -> bool {
    let deadline = Instant::now() + Duration::from_millis(300);
    loop {
        if conn.is_closed() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Errors that only mean "ask the user", kept out of the connection history.
const WAITS_FOR_USER: [&str; 3] = [
    "ssh.password_required",
    "ssh.passphrase_required",
    "ssh.hostkey_unknown",
];

/// Connection history row (never secrets): starts a row, returns its id.
async fn history_start(
    storage: jafari_storage::Storage,
    profile: SshProfile,
    status: jafari_storage::HistoryStatus,
    code: Option<String>,
) -> Option<String> {
    tokio::task::spawn_blocking(move || {
        storage
            .history_start(&profile, status, code.as_deref())
            .ok()
    })
    .await
    .ok()
    .flatten()
}

async fn history_end(storage: jafari_storage::Storage, id: Option<String>) {
    if let Some(id) = id {
        let _ = tokio::task::spawn_blocking(move || storage.history_end(&id)).await;
    }
}

/// Connect plan for a profile (and its jump host) with the given credentials.
pub(crate) async fn plan_for(
    secrets: Arc<jafari_security::SecretStore>,
    profile: SshProfile,
    jump: Option<SshProfile>,
    creds: SshCredentials,
) -> Result<Plan, ConnectFailure> {
    let target = target_for(
        &secrets,
        &profile,
        creds.password.clone(),
        creds.passphrase.clone(),
    )
    .await?;
    let jump = match &jump {
        Some(j) => Some(
            target_for(
                &secrets,
                j,
                creds.jump_password.clone(),
                creds.jump_passphrase.clone(),
            )
            .await?,
        ),
        None => None,
    };
    Ok(Plan {
        gateway: None,
        target,
        jump,
        options: Options {
            connect_timeout: Duration::from_secs(u64::from(profile.connect_timeout_secs)),
            keepalive_interval: (profile.keepalive_secs > 0)
                .then(|| Duration::from_secs(u64::from(profile.keepalive_secs))),
            keepalive_max: profile.keepalive_max as usize,
        },
    })
}

/// Connect plan for a server of the team catalog: the device key with a
/// valid certificate (renewed on demand) and the space's host CAs. Asked
/// again on every reconnect, so access removed meanwhile ends here.
async fn team_plan(
    team: crate::team::TeamService,
    profile: SshProfile,
    target: TeamRef,
) -> Result<Plan, ConnectFailure> {
    let material = team
        .connect_material(&target.server_id, &target.os_user, target.via)
        .await
        .map_err(ConnectFailure::Team)?;
    // Phase 3: through the gateway, the SSH peer is the gateway (its host
    // certificate is checked against the space's host CA for its own
    // address) and the username names the server: `<os user>%<server>`.
    let (host, port, username) = match &material.gateway {
        Some(g) => (g.host.clone(), g.port, g.username.clone()),
        None => (profile.host.clone(), profile.port, profile.username.clone()),
    };
    Ok(Plan {
        gateway: material.gateway,
        target: Target {
            host,
            port,
            username,
            auth: Auth::TeamCertificate {
                device_key: material.device_key,
                certificate: material.certificate,
                host_cas: material.host_cas,
                gateway_ticket: material.gateway_ticket,
            },
        },
        jump: None,
        options: Options {
            connect_timeout: Duration::from_secs(u64::from(profile.connect_timeout_secs)),
            keepalive_interval: (profile.keepalive_secs > 0)
                .then(|| Duration::from_secs(u64::from(profile.keepalive_secs))),
            keepalive_max: profile.keepalive_max as usize,
        },
    })
}

/// Phase 3 («Подготовить сервер»): one login to a team server on its own
/// connection — the team certificate, the host certificate checked against
/// the space's host CA, one `true`, then closed. Returns the gateway it went
/// through, if any.
pub(crate) async fn team_probe(
    ctx: &Ctx,
    server_id: &str,
    os_user: &str,
) -> CoreResult<Option<String>> {
    let profile = ctx.team.server_profile(server_id, os_user).await?;
    let target = TeamRef {
        server_id: server_id.to_owned(),
        os_user: os_user.to_owned(),
        via: crate::team::TeamVia::Auto,
        gateway: None,
    };
    let fail = |f: ConnectFailure| failure_error(f, &profile, None, &ctx.host_keys);
    let plan = team_plan(ctx.team.clone(), profile.clone(), target)
        .await
        .map_err(fail)?;
    let gateway = plan.gateway.as_ref().map(|g| g.gateway.clone());
    let verifier = Arc::new(StorageVerifier(ctx.storage.clone()));
    let conn = Connection::open(&plan.target, None, &plan.options, verifier)
        .await
        .map_err(|e| fail(ConnectFailure::Ssh(e)))?;
    let ran = conn.exec("true").await;
    conn.close().await;
    match ran.map_err(|e| fail(ConnectFailure::Ssh(e)))? {
        (_, Some(0)) => Ok(gateway),
        (_, code) => Err(CoreError::domain(
            "team.prepare_verify_failed",
            format!("the test login got in, but a command ended with {code:?}"),
        )),
    }
}

/// Error for the UI, with details for host key and credential prompts.
pub(crate) fn failure_error(
    failure: ConnectFailure,
    profile: &SshProfile,
    jump: Option<&SshProfile>,
    host_keys: &crate::hostkeys::HostKeys,
) -> CoreError {
    match failure {
        ConnectFailure::Secrets(e) => CoreError::domain(e.code(), e.to_string()),
        ConnectFailure::Team(e) => e,
        ConnectFailure::Ssh(e) => {
            let via_jump = e.via_jump();
            let hop = if via_jump {
                jump.unwrap_or(profile)
            } else {
                profile
            };
            let mut details = json!({
                "viaJump": via_jump,
                "profileId": hop.id,
                "host": hop.host,
                "port": hop.port,
                "username": hop.username,
            });
            if let SshError::HostKey(problem) = e.root() {
                let token = host_keys.park((**problem).clone());
                details["token"] = json!(token);
                details["host"] = json!(problem.host);
                details["port"] = json!(problem.port);
                details["algorithm"] = json!(problem.key.algorithm);
                details["fingerprint"] = json!(problem.key.fingerprint);
                details["verification"] =
                    serde_json::to_value(&problem.verification).unwrap_or_default();
            }
            if let SshError::TeamHost { reason, .. } = e.root() {
                details["reason"] = serde_json::to_value(reason).unwrap_or_default();
            }
            CoreError::domain_with(e.code(), e.to_string(), details)
        }
    }
}

async fn target_for(
    secrets: &Arc<jafari_security::SecretStore>,
    profile: &SshProfile,
    password: Option<SecretString>,
    passphrase: Option<SecretString>,
) -> Result<Target, ConnectFailure> {
    let auth = match profile.auth_method {
        AuthMethod::Agent => Auth::Agent,
        // Only a session opened from the team catalog carries a team
        // certificate (`team_plan`); a saved profile never does.
        AuthMethod::TeamCertificate => {
            return Err(ConnectFailure::Team(CoreError::domain(
                "team.not_a_team_session",
                "team servers are opened from the team catalog",
            )));
        }
        AuthMethod::Key => Auth::Key {
            path: profile.key_path.clone().into(),
            passphrase,
        },
        AuthMethod::Password => {
            let password = match password {
                Some(p) => Some(p),
                None if profile.password_saved => {
                    let secrets = secrets.clone();
                    let key = secret_key(&profile.id);
                    tokio::task::spawn_blocking(move || secrets.get(&key))
                        .await
                        .map_err(|_| {
                            ConnectFailure::Secrets(SecurityError::Invalid(
                                "secret lookup failed".into(),
                            ))
                        })?
                        .map_err(ConnectFailure::Secrets)?
                }
                None => None,
            };
            Auth::Password(password)
        }
    };
    Ok(Target {
        host: profile.host.clone(),
        port: profile.port,
        username: profile.username.clone(),
        auth,
    })
}

pub(crate) struct Plan {
    pub target: Target,
    pub jump: Option<Target>,
    pub options: Options,
    /// Phase 3: a team session through this gateway.
    pub gateway: Option<crate::team::gateway::GatewayDial>,
}

pub(crate) enum ConnectFailure {
    Ssh(SshError),
    Secrets(SecurityError),
    /// The team client could not provide what the connection needs.
    Team(CoreError),
}
