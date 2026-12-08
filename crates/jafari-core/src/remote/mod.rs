//! Unified Command & Action Engine (ТЗ §24): the one way GUI modules run
//! anything on a connected server.
//!
//! - **SSH Connection Manager** — the existing [`SessionManager`]: commands
//!   ride on new exec channels of the tab's connection (no second login,
//!   the interactive shell untouched, ТЗ §29 «разделение каналов»).
//! - **Command Registry** — [`registry`]: every command has a static id,
//!   kind (read or action), danger, timeout and output limit. The UI names
//!   an id and typed parameters; it never sends a command line.
//! - **Remote Execution Engine** — [`RemoteEngine::run`]: `sh -c` with a
//!   stable locale ([`shell`]), deadline, output cap, cancellation, sudo
//!   through stdin.
//! - **Capability Detector** — [`capabilities`], cached per connection.
//! - **Operation Queue** — [`ops`]: listing, cancelling, bounded
//!   parallelism per connection, `operationChanged` events.
//! - **Permission Manager** — actions need confirmation by danger and by
//!   the server's environment; sudo only when asked for, never assumed.
//! - **Audit Logger** — [`audit`]: every action, with its outcome.
//!
//! Data Collectors and Parsers live next to their module (`capabilities`
//! here; Docker, services … in later stages) and return typed structs.

pub mod audit;
pub mod capabilities;
// ── st6a: kubernetes ──
pub mod k8s;
// ── end st6a ──
pub mod metrics;
// ── st4a: net/http ──
pub mod net;
// ── end st4a ──
pub mod ops;
// ── s7d: performance (housekeeping on session events) ──
pub mod housekeeping;
// ── end s7d ──
pub mod registry;
pub mod shell;
// ── st3a: Docker + Log Viewer + streaming engine ──
pub mod docker;
pub mod logs;
pub mod stream;
// ── end st3a ──
// ── st3b: services, processes, storage, archives ──
pub mod system;
// ── end st3b ──
// ── st4b: certificates, firewall, tunnels ──
pub mod certs;
pub mod firewall;
pub mod sudo_choice;
// ── end st4b ──
// ── st5: sysadmin (users/permissions, scheduler, packages) ──
pub mod sysadmin;
// ── end st5 ──
// ── st6b: git/db ──
pub mod db;
pub mod git;
pub mod jsonstore;
// ── end st6b ──
// ── s7a: links between modules ──
pub mod links;
// ── end s7a ──

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use jafari_security::SecretString;
use jafari_storage::{Environment, Storage};
use serde::Serialize;
use ts_rs::TS;

use crate::session::{SessionKind, SessionManager};
use crate::{CoreError, CoreResult};
use audit::{AuditEntry, AuditLog};
use capabilities::ServerCapabilities;
use ops::{OperationQueue, now_ms};
use registry::{CommandDef, CommandKind, Danger};
use shell::{Script, SudoWrap};

/// How a command gets root.
#[derive(Debug, Default)]
pub enum Sudo {
    /// As the login user (the default: no root for what a user can do).
    #[default]
    No,
    /// `sudo -n` (passwordless sudo or root).
    NonInteractive,
    /// `sudo -S` with this password on stdin; never stored, never logged.
    Password(SecretString),
}

/// Per-call options.
#[derive(Debug, Default)]
pub struct RunOptions {
    pub sudo: Sudo,
    /// The user saw the preview and confirmed (actions only).
    pub confirmed: bool,
    // ── st4a: net/http (also st6b: git/db) ──
    /// Bytes for the command's stdin (after the sudo password, if any):
    /// secrets a tool reads from stdin (`curl --config -`) instead of its
    /// command line, so they never show in `ps`, the preview or the audit.
    pub input: Option<SecretString>,
    // ── end st4a ──
    // ── st5: stdin payload ──
    /// Data for the script's stdin (a new password for `chpasswd`, a
    /// crontab, authorized_keys). Sent after [`INPUT_MARKER`]; a script that
    /// takes input starts with [`sysadmin::SKIP_TO_INPUT`]. Never part of the
    /// command line, the preview or the audit.
    pub marked_input: Option<SecretString>,
    // ── end st5 ──
}

// ── st5: stdin payload ──
/// The line that separates the sudo password (when sudo asks for one) from
/// the script's own input: whatever sudo did not read is skipped up to it,
/// so a cached sudo ticket or a NOPASSWD rule never lets the password leak
/// into a crontab or `chpasswd`.
pub const INPUT_MARKER: &str = "@@jafari-terminal-input@@";
// ── end st5 ──

/// What a command produced.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<u32>,
    pub truncated: bool,
    pub duration_ms: u32,
}

impl CommandOutput {
    pub fn success(&self) -> bool {
        self.exit_code == Some(0)
    }
}

/// Where a command runs, for confirmations and the audit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TargetInfo {
    pub session_id: String,
    pub profile_id: String,
    pub profile_name: String,
    /// `user@host:port`.
    pub address: String,
    pub environment: Environment,
}

/// What the confirmation dialog shows (sent as the error details of
/// `remote.confirmation_required`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ActionPreview {
    pub command: String,
    pub label: String,
    pub danger: Danger,
    /// The exact command line that will run (secrets never appear in it).
    pub preview: String,
    pub sudo: bool,
    pub targets: Vec<TargetInfo>,
}

#[derive(Debug)]
pub struct RemoteEngine {
    sessions_ops: OperationQueue,
    audit: AuditLog,
    storage: Storage,
    caps: Mutex<HashMap<String, Arc<ServerCapabilities>>>,
    // ── st3a: live streams (follow/tail) ──
    live_streams: stream::LiveStreams,
    // ── end st3a ──
}

impl RemoteEngine {
    pub fn new(ops: OperationQueue, audit: AuditLog, storage: Storage) -> Self {
        Self {
            sessions_ops: ops,
            audit,
            storage,
            caps: Mutex::default(),
            // ── st3a ──
            live_streams: stream::LiveStreams::default(),
        }
    }

    pub fn operations(&self) -> &OperationQueue {
        &self.sessions_ops
    }

    pub fn audit(&self) -> &AuditLog {
        &self.audit
    }

    /// The SSH connection behind `session_id`, with its profile's environment.
    pub async fn target(
        &self,
        sessions: &SessionManager,
        session_id: &str,
    ) -> CoreResult<TargetInfo> {
        let info = sessions.get(session_id)?;
        let SessionKind::Ssh {
            profile_id,
            profile_name,
            host,
            port,
            username,
            ..
        } = info.kind
        else {
            return Err(CoreError::domain(
                "remote.not_ssh",
                "server tools need an SSH session",
            ));
        };
        let storage = self.storage.clone();
        let pid = profile_id.clone();
        // A profile deleted while connected: no environment, not an error.
        let environment = tokio::task::spawn_blocking(move || storage.get_profile(&pid))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .map(|p| p.environment)
            .unwrap_or_default();
        Ok(TargetInfo {
            session_id: session_id.to_owned(),
            profile_id,
            profile_name,
            address: format!("{username}@{host}:{port}"),
            environment,
        })
    }

    /// Whether an action must be confirmed first: anything not safe, and
    /// every action on a production server.
    pub fn needs_confirmation(def: &CommandDef, env: Environment) -> bool {
        def.kind == CommandKind::Action
            && (def.danger != Danger::Safe || env == Environment::Production)
    }

    /// Runs `script` as registry command `def` on `session_id`.
    pub async fn run(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        opts: RunOptions,
    ) -> CoreResult<CommandOutput> {
        self.run_with_input(sessions, session_id, def, script, opts, &[])
            .await
    }

    // ── st4b: secret input on stdin ──
    /// [`RemoteEngine::run`] with secrets for the command itself (a keystore
    /// password …): each one a line on stdin after the sudo password, read
    /// by the script with `read -r` — never on the command line, never in
    /// the preview or the audit.
    pub async fn run_with_input(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        opts: RunOptions,
        input: &[&SecretString],
    ) -> CoreResult<CommandOutput> {
        for s in input {
            if s.expose().contains(['\n', '\r', '\0']) {
                return Err(CoreError::invalid("password", "contains a line break"));
            }
        }
        // ── end st4b ──
        let sudo_wrap = match &opts.sudo {
            Sudo::No => SudoWrap::None,
            Sudo::NonInteractive => SudoWrap::NonInteractive,
            Sudo::Password(_) => SudoWrap::Password,
        };
        let line = script.command_line(sudo_wrap)?;
        let target = self.target(sessions, session_id).await?;
        if Self::needs_confirmation(def, target.environment) && !opts.confirmed {
            let preview = ActionPreview {
                command: def.id.to_owned(),
                label: def.label.to_owned(),
                danger: def.danger,
                preview: script.body(),
                sudo: sudo_wrap != SudoWrap::None,
                targets: vec![target],
            };
            return Err(CoreError::domain_with(
                "remote.confirmation_required",
                "this action must be confirmed",
                serde_json::to_value(&preview).map_err(|e| CoreError::Internal(e.to_string()))?,
            ));
        }

        let ticket = self.sessions_ops.register(
            session_id,
            def.id,
            def.label,
            def.kind == CommandKind::Read,
            def.polled && def.kind == CommandKind::Read,
        );
        let started = Instant::now();
        let result = async {
            // ── s7d: background lane ──
            // Both limits are taken up front: a command still queued when its
            // session closes must not bring them back for a closed session.
            let slots = self.sessions_ops.slots(session_id);
            // A poll first waits for the background lane, so polls never
            // hold every slot (a user command always finds one free).
            let _lane = if def.polled && def.kind == CommandKind::Read {
                let lane = self.sessions_ops.poll_slots(session_id);
                Some(tokio::select! {
                    p = lane.acquire_owned() => p.map_err(|_| CoreError::Conflict("session is closing".into()))?,
                    () = ticket.cancelled() => return Err(cancelled()),
                })
            } else {
                None
            };
            // ── end s7d ──
            // Wait for a slot (or a cancel while queued).
            let _permit = tokio::select! {
                p = slots.acquire_owned() => p.map_err(|_| CoreError::Conflict("session is closing".into()))?,
                () = ticket.cancelled() => return Err(cancelled()),
            };
            ticket.running();
            let mut stdin: Option<Vec<u8>> = match &opts.sudo {
                Sudo::Password(p) => {
                    let mut b = Vec::with_capacity(p.expose().len() + 1);
                    b.extend_from_slice(p.expose().as_bytes());
                    b.push(b'\n');
                    Some(b)
                }
                _ => None,
            };
            // ── st4a: net/http ──
            if let Some(input) = &opts.input {
                stdin
                    .get_or_insert_with(Vec::new)
                    .extend_from_slice(input.expose().as_bytes());
            }
            // ── end st4a ──
            // ── st4b: secret input on stdin ──
            if !input.is_empty() {
                // Sized once: a reallocation would leave a copy behind.
                let extra: usize = input.iter().map(|s| s.expose().len() + 1).sum();
                let mut b = Vec::with_capacity(stdin.as_ref().map_or(0, Vec::len) + extra);
                if let Some(mut old) = stdin.take() {
                    b.extend_from_slice(&old);
                    old.fill(0);
                }
                for s in input {
                    b.extend_from_slice(s.expose().as_bytes());
                    b.push(b'\n');
                }
                stdin = Some(b);
            }
            // ── end st4b ──
            // ── st5: stdin payload ──
            if let Some(input) = &opts.marked_input {
                let b = stdin.get_or_insert_with(Vec::new);
                b.extend_from_slice(INPUT_MARKER.as_bytes());
                b.push(b'\n');
                b.extend_from_slice(input.expose().as_bytes());
            }
            // ── end st5 ──
            let deadline = def.timeout;
            let exec = tokio::time::timeout(deadline, sessions.exec(session_id, &line))
                .await
                .map_err(|_| timeout(deadline))??;
            let timer = tokio::time::sleep(deadline.saturating_sub(started.elapsed()));
            let cancel = ticket.cancelled();
            let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<bool>();
            let stop = async move {
                let timed_out = tokio::select! {
                    () = timer => true,
                    () = cancel => false,
                };
                let _ = stop_tx.send(timed_out);
            };
            let out = exec.run(stdin.as_deref(), def.output_limit, stop).await;
            // The password copy does not outlive the call.
            if let Some(b) = stdin.as_mut() {
                b.fill(0);
            }
            let out = out.map_err(|e| CoreError::domain(e.code(), e.to_string()))?;
            if out.cancelled {
                return Err(match stop_rx.await {
                    Ok(true) => timeout(deadline),
                    _ => cancelled(),
                });
            }
            if matches!(opts.sudo, Sudo::Password(_) | Sudo::NonInteractive)
                && out.exit_code == Some(1)
                && sudo_refused(&out.stderr)
            {
                return Err(CoreError::domain(
                    "remote.sudo_denied",
                    "sudo refused: wrong password or no sudo rights",
                ));
            }
            Ok(CommandOutput {
                stdout: out.stdout,
                stderr: out.stderr,
                exit_code: out.exit_code,
                truncated: out.truncated,
                duration_ms: u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX),
            })
        }
        .await;

        ticket.finish(&result.as_ref().map(|_| ()).map_err(clone_err));
        if def.kind == CommandKind::Action {
            let target = self.target(sessions, session_id).await.ok();
            let entry = AuditEntry {
                at: now_ms(),
                target: target
                    .as_ref()
                    .map(|t| t.address.clone())
                    .unwrap_or_default(),
                environment: target
                    .map(|t| t.environment.as_str().to_owned())
                    .unwrap_or_default(),
                command: def.id.to_owned(),
                preview: script.body(),
                sudo: sudo_wrap != SudoWrap::None,
                outcome: match &result {
                    Ok(o) if o.success() => "ok",
                    Ok(_) => "failed",
                    Err(e) if e.code() == "remote.cancelled" => "cancelled",
                    Err(_) => "failed",
                }
                .to_owned(),
                exit_code: result.as_ref().ok().and_then(|o| o.exit_code),
                duration_ms: u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX),
            };
            if let Err(e) = self.audit.append(entry).await {
                tracing::warn!(error = %e, "audit entry not written");
            }
        }
        result
    }

    /// The server's capabilities: cached per connection, probed on first
    /// use or when `refresh` is set.
    pub async fn capabilities(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        refresh: bool,
    ) -> CoreResult<Arc<ServerCapabilities>> {
        self.prune(sessions);
        if !refresh && let Some(c) = self.lock_caps().get(session_id) {
            return Ok(c.clone());
        }
        let started = Instant::now();
        let probe = self.run(
            sessions,
            session_id,
            &registry::SYSTEM_CAPABILITIES,
            capabilities::script(),
            RunOptions::default(),
        );
        // SFTP is a subsystem, not a command: try to open it alongside.
        let sftp = async {
            tokio::time::timeout(Duration::from_secs(10), sessions.open_sftp(session_id))
                .await
                .is_ok_and(|r| r.is_ok())
        };
        let (out, sftp) = tokio::join!(probe, sftp);
        let out = out?;
        let caps = Arc::new(capabilities::parse(
            &out.stdout,
            sftp,
            now_ms(),
            u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX),
        ));
        self.lock_caps().insert(session_id.to_owned(), caps.clone());
        Ok(caps)
    }

    fn lock_caps(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<ServerCapabilities>>> {
        self.caps.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// One Overview poll (ТЗ §4): counters the UI turns into rates.
    pub async fn metrics(
        &self,
        sessions: &SessionManager,
        session_id: &str,
    ) -> CoreResult<metrics::MetricsSample> {
        let out = self
            .run(
                sessions,
                session_id,
                &registry::SYSTEM_METRICS,
                metrics::sample_script(),
                RunOptions::default(),
            )
            .await?;
        Ok(metrics::parse_sample(&out.stdout, now_ms()))
    }

    /// Mounts, logged-in users, services and containers (ТЗ §4).
    pub async fn inventory(
        &self,
        sessions: &SessionManager,
        session_id: &str,
    ) -> CoreResult<metrics::ServerInventory> {
        let out = self
            .run(
                sessions,
                session_id,
                &registry::SYSTEM_INVENTORY,
                metrics::inventory_script(),
                RunOptions::default(),
            )
            .await?;
        Ok(metrics::parse_inventory(&out.stdout, now_ms()))
    }

    /// Drops what belongs to connections that are gone (ТЗ §29: resources
    /// freed after a session closes).
    pub fn prune(&self, sessions: &SessionManager) {
        let live: std::collections::HashSet<String> =
            sessions.list().into_iter().map(|s| s.id).collect();
        let gone: Vec<String> = self
            .lock_caps()
            .keys()
            .filter(|id| !live.contains(*id))
            .cloned()
            .collect();
        for id in gone {
            self.forget(&id);
        }
    }

    // ── s7d: session lifecycle ──
    /// The connection dropped (it may come back): what was detected on it
    /// is no longer trusted. The next request probes again; the UI keeps
    /// showing the old answer meanwhile.
    pub fn invalidate(&self, session_id: &str) {
        self.lock_caps().remove(session_id);
    }

    /// Whether anything is still kept for `session_id`: cached capabilities,
    /// operations, parallelism limits, live streams (ТЗ §29: nothing may
    /// outlive a closed session).
    pub fn holds(&self, session_id: &str) -> bool {
        let (ops, limits) = self.sessions_ops.held(session_id);
        self.lock_caps().contains_key(session_id)
            || ops > 0
            || limits
            || self.live_streams.count(session_id) > 0
    }

    /// Whether capabilities are cached for `session_id`.
    pub fn has_cached_capabilities(&self, session_id: &str) -> bool {
        self.lock_caps().contains_key(session_id)
    }
    // ── end s7d ──

    /// A session closed: cancel its operations, forget its cache.
    pub fn forget(&self, session_id: &str) {
        self.lock_caps().remove(session_id);
        self.sessions_ops.forget_session(session_id);
        // ── st3a: its streams stop too ──
        self.live_streams.forget_session(session_id);
    }
}

fn cancelled() -> CoreError {
    CoreError::domain("remote.cancelled", "the operation was cancelled")
}

fn timeout(after: Duration) -> CoreError {
    CoreError::domain(
        "remote.timeout",
        format!("the server did not finish in {} s", after.as_secs()),
    )
}

fn clone_err(e: &CoreError) -> CoreError {
    CoreError::domain(e.code(), e.to_string())
}

/// sudo's own refusals (English; LC_ALL=C applies inside, sudo itself runs
/// under the login locale — also match the common localized prefix).
fn sudo_refused(stderr: &str) -> bool {
    let s = stderr.to_ascii_lowercase();
    s.contains("incorrect password")
        || s.contains("a password is required")
        || s.contains("is not in the sudoers file")
        || s.contains("may not run sudo")
        || s.contains("no tty present")
        || s.starts_with("sudo:")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmation_policy() {
        use registry::{CommandDef, Danger};
        static READ: CommandDef = CommandDef::read("t.read", "Чтение");
        static SAFE: CommandDef = CommandDef::action("t.safe", "Безопасно", Danger::Safe);
        static RISKY: CommandDef = CommandDef::action("t.risky", "Опасно", Danger::Destructive);
        assert!(!RemoteEngine::needs_confirmation(
            &READ,
            Environment::Production
        ));
        assert!(!RemoteEngine::needs_confirmation(
            &SAFE,
            Environment::Development
        ));
        assert!(RemoteEngine::needs_confirmation(
            &SAFE,
            Environment::Production
        ));
        assert!(RemoteEngine::needs_confirmation(&RISKY, Environment::None));
    }

    #[test]
    fn sudo_refusals_are_recognised() {
        assert!(sudo_refused("sudo: 1 incorrect password attempt\n"));
        assert!(sudo_refused(
            "deploy is not in the sudoers file.  This incident will be reported.\n"
        ));
        assert!(sudo_refused("sudo: a password is required\n"));
        assert!(!sudo_refused("systemctl: unit not found\n"));
    }
}
