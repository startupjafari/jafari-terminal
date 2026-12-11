//! Team mode of Jafari Terminal (docs/teams/ARCHITECTURE.md §0, §4, §5).
//!
//! One application, two modes. In **personal** mode nothing here runs: no
//! row in `team_space`, no keychain entry, and not a single request to a
//! Team Server. In **team** mode this module is the client of the space's
//! Team Server:
//!
//! * sign-in through the browser ([`TeamService::login_start`] →
//!   [`TeamService::login_wait`]), registration of this device and its key;
//! * short-lived user certificates on the device key — cached, renewed
//!   ahead of time, usable offline until they expire;
//! * the catalog of team servers and what the space trusts (host CAs);
//! * what a session of a team server needs to connect
//!   ([`TeamService::connect_material`]);
//! * client events (`session.open`, `session.close`, `action`) and the
//!   presence heartbeat — for team servers only, never for personal ones
//!   (threat T18);
//! * access on request (phase 2): asking, cancelling, deciding as an
//!   approver, and following a grant without a manual step — the catalog and
//!   the certificate are refreshed when a grant starts or ends;
//! * «Управление командой»: the web admin opened in the system browser,
//!   already signed in, with a one-time pass (TD-029);
//! * sign-out, which removes every trace of the space from this machine.
//!
//! Secrets (device key, session token, certificate) are in the OS keychain
//! (`jafari_security::TeamSecrets`); everything else is in SQLite
//! (`jafari_storage::team`).

pub mod client;
pub(crate) mod gateway;
pub mod prepare;
mod types;

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use jafari_security::{SecretString, SecurityResult, TeamSecrets};
use jafari_storage::team::{parse_team_profile_id, team_profile_id};
use jafari_storage::{SshProfile, Storage, TeamServerRecord, TeamSpace, TeamTrust};
/// The wire contract, for adapters (Tauri commands, CLI) that pass its
/// types through.
pub use jafari_team_proto as proto;
use jafari_team_proto::phase2 as p2;
use tokio::sync::watch;

pub use client::{AccessScope, TeamClient, TeamError, TeamResult};
pub(crate) use types::CertMeta;
pub use types::{
    TeamAccessSummary, TeamAdminOpened, TeamCapabilities, TeamCatalog, TeamCertificateInfo,
    TeamCertificateState, TeamDeviceInfo, TeamLoginInfo, TeamMemberInfo, TeamMode, TeamSpaceInfo,
    TeamState, TeamStatus, TeamVia,
};

use crate::events::{CoreEvent, EventBus};
use crate::remote::audit::AuditEntry;
use crate::{CoreError, CoreResult, ErrorPayload};

/// How often the background task looks at what is due.
const TICK: Duration = Duration::from_secs(20);
/// Catalog and trust are refreshed this often while signed in.
const SYNC_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// A device waiting for approval is checked more often.
const PENDING_SYNC_INTERVAL: Duration = Duration::from_secs(30);
const PRESENCE_INTERVAL: Duration = Duration::from_secs(60);
/// Own access requests are looked at this often while one waits for a
/// decision or a grant is in force: an approval is picked up without a
/// manual step.
const ACCESS_POLL_INTERVAL: Duration = Duration::from_secs(30);
/// Requests awaiting an approver's decision are looked at this many times
/// less often (every 60 s).
const INBOX_POLL_FACTOR: u32 = 2;
/// Events sent per request.
const OUTBOX_BATCH: usize = 100;
/// A batch the server keeps refusing (not an outage) is dropped after this
/// many tries, so one bad event cannot block the queue forever.
const OUTBOX_MAX_REFUSALS: u32 = 5;

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn err(code: &'static str, message: impl Into<String>) -> CoreError {
    CoreError::domain(code, message)
}

fn security(e: jafari_security::SecurityError) -> CoreError {
    CoreError::domain(e.code(), e.to_string())
}

fn wire<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn unwire<T: serde::de::DeserializeOwned>(s: &str) -> Option<T> {
    serde_json::from_value(serde_json::Value::String(s.to_owned())).ok()
}

/// The environment of a team server in the terms of the server tools
/// (confirmations on production, ADR-0014).
pub(crate) fn environment_of(record: &TeamServerRecord) -> jafari_storage::Environment {
    use jafari_storage::Environment as E;
    match unwire::<proto::Environment>(&record.environment) {
        Some(proto::Environment::Production) => E::Production,
        Some(proto::Environment::Staging) => E::Staging,
        Some(proto::Environment::Development) => E::Development,
        Some(proto::Environment::Testing) => E::Test,
        None => E::None,
    }
}

fn record_of(
    s: &proto::AccessibleServer,
    route: Option<&proto::gateway::GatewayRoute>,
) -> TeamServerRecord {
    TeamServerRecord {
        gateway: gateway::CachedGateway::of(s, route).encode(),
        id: s.id.clone(),
        name: s.name.clone(),
        host: s.host.clone(),
        port: s.port,
        environment: wire(&s.environment),
        group: s.group.clone(),
        os_users: s.os_users.clone(),
        notes: s.notes.clone(),
    }
}

fn accessible_of(r: TeamServerRecord) -> proto::AccessibleServer {
    let cached = gateway::CachedGateway::decode(&r.gateway);
    proto::AccessibleServer {
        access: cached.access,
        recorded: cached.recorded,
        environment: unwire(&r.environment).unwrap_or(proto::Environment::Production),
        id: r.id,
        name: r.name,
        host: r.host,
        port: r.port,
        group: r.group,
        os_users: r.os_users,
        notes: r.notes,
    }
}

/// A short machine name for the device (`laptop-1`): what key ids and the
/// admin's device list show. Only `[a-z0-9-]`, as key ids allow.
fn device_name() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .unwrap_or_default();
    let mut name: String = raw
        .trim()
        .split('.')
        .next()
        .unwrap_or_default()
        .chars()
        .map(|c| c.to_ascii_lowercase())
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .take(32)
        .collect();
    name = name.trim_matches('-').to_owned();
    if name.is_empty() {
        name = "terminal".into();
    }
    name
}

/// `name` with a random 4-character suffix, still within the 32 characters
/// the Team Server allows for a device name.
fn suffixed_device_name(name: &str) -> String {
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    let stem: String = name.chars().take(27).collect();
    format!("{}-{}", stem.trim_end_matches('-'), &suffix[..4])
}

/// What the SSH engine needs to reach a team server.
pub(crate) struct TeamConnect {
    pub device_key: SecretString,
    pub certificate: String,
    pub host_cas: Vec<String>,
    /// Phase 3: through this gateway; `None` = directly.
    pub gateway: Option<gateway::GatewayDial>,
    /// TD-042: the one-time connection ticket for the gateway's prompt
    /// (`None` directly, or from a Team Server older than tickets).
    pub gateway_ticket: Option<SecretString>,
}

#[derive(Clone)]
struct PendingLogin {
    client: TeamClient,
    meta: proto::Meta,
    poll_token: SecretString,
    info: TeamLoginInfo,
    cancel: watch::Sender<bool>,
}

/// Access on request as last seen on the Team Server (memory only: the
/// first sync of a run fills it).
#[derive(Clone, Debug, Default)]
struct AccessSnapshot {
    /// `Some(false)`: the Team Server does not offer it (phase 1).
    supported: Option<bool>,
    mine: Vec<p2::AccessRequest>,
    inbox: Vec<p2::AccessRequest>,
    /// Ids of the grants in force at the last look.
    active: BTreeSet<String>,
    /// A request awaited this member's decision during this run: a member
    /// a policy names as an approver.
    approver: bool,
    /// Phase 3: the Team Server's own answer (`None`: an older server, or
    /// not asked yet — then `approver` decides).
    approver_server: Option<bool>,
    last_poll: Option<Instant>,
    checked_at: Option<i64>,
}

impl AccessSnapshot {
    fn is_approver(&self) -> bool {
        match self.approver_server {
            Some(truth) => truth || !self.inbox.is_empty(),
            None => self.approver,
        }
    }
}

/// Ids of the approved requests whose grant is in force at `now`.
fn active_grants(mine: &[p2::AccessRequest], now: i64) -> BTreeSet<String> {
    mine.iter()
        .filter(|r| {
            r.status == p2::AccessRequestStatus::Approved
                && r.grant_expires_at.is_some_and(|end| end > now)
        })
        .map(|r| r.id.clone())
        .collect()
}

/// Where `team_open_admin` / `jafari team admin` send the browser. `url` is
/// a secret while `opened.signed_in` (a one-time pass): open it at once,
/// never show, log or hand it to a web view.
pub struct TeamAdminLink {
    pub url: SecretString,
    pub opened: TeamAdminOpened,
}

impl std::fmt::Debug for TeamAdminLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TeamAdminLink")
            .field("opened", &self.opened)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug)]
struct OpenTeamSession {
    server_id: String,
    os_user: String,
    since: i64,
    opened: Instant,
}

struct Inner {
    storage: Storage,
    events: EventBus,
    keychain_allowed: bool,
    keys_in_memory: bool,
    secrets: OnceLock<Result<Arc<TeamSecrets>, String>>,
    client_kind: Mutex<&'static str>,
    request_timeout: Mutex<Duration>,
    /// [`ACCESS_POLL_INTERVAL`]; shorter in tests.
    access_poll: Mutex<Duration>,
    login: Mutex<Option<PendingLogin>>,
    login_waiting: AtomicBool,
    sessions: Mutex<HashMap<String, OpenTeamSession>>,
    access: Mutex<AccessSnapshot>,
    presence_dirty: AtomicBool,
    online: Mutex<Option<bool>>,
    last_sync_try: Mutex<Option<Instant>>,
    last_presence: Mutex<Option<Instant>>,
    /// One certificate request at a time.
    cert_lock: tokio::sync::Mutex<()>,
    /// Read-modify-write of the space row.
    space_lock: Arc<Mutex<()>>,
    wake: tokio::sync::Notify,
    /// What the UI was last told, so the background speaks only of changes
    /// (including ones made by another process: the CLI signing out).
    last_published: Mutex<Option<TeamStatus>>,
    background: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(task) = self
            .background
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            task.abort();
        }
    }
}

/// The team client. Cheap to clone; one per [`crate::Core`].
#[derive(Clone)]
pub struct TeamService {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for TeamService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TeamService").finish_non_exhaustive()
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl TeamService {
    /// `keychain_allowed`: the core may use the OS keychain (not Portable
    /// Mode). `keys_in_memory`: tests only — keys live in process memory.
    pub(crate) fn new(
        storage: Storage,
        events: EventBus,
        keychain_allowed: bool,
        keys_in_memory: bool,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                storage,
                events,
                keychain_allowed,
                keys_in_memory,
                secrets: OnceLock::new(),
                client_kind: Mutex::new("terminal"),
                request_timeout: Mutex::new(Duration::from_secs(20)),
                access_poll: Mutex::new(ACCESS_POLL_INTERVAL),
                login: Mutex::new(None),
                login_waiting: AtomicBool::new(false),
                sessions: Mutex::default(),
                access: Mutex::default(),
                presence_dirty: AtomicBool::new(false),
                online: Mutex::new(None),
                last_sync_try: Mutex::new(None),
                last_presence: Mutex::new(None),
                cert_lock: tokio::sync::Mutex::new(()),
                space_lock: Arc::default(),
                wake: tokio::sync::Notify::new(),
                last_published: Mutex::new(None),
                background: Mutex::new(None),
            }),
        }
    }

    /// `terminal` (default) or `cli`: what the login start tells the server.
    pub fn set_client_kind(&self, kind: &'static str) {
        *lock(&self.inner.client_kind) = kind;
    }

    /// Timeout of one request to the Team Server (default 20 s).
    pub fn set_request_timeout(&self, timeout: Duration) {
        *lock(&self.inner.request_timeout) = timeout;
    }

    /// How often own access requests are looked at while one is pending or
    /// a grant runs (default 30 s; approvers' inbox: twice that). Tests and
    /// the end-to-end run shorten it.
    pub fn set_access_poll_interval(&self, every: Duration) {
        *lock(&self.inner.access_poll) = every.max(Duration::from_millis(100));
    }

    // ---- plumbing ------------------------------------------------------------

    /// The keychain entries of the team mode, or why there are none here.
    fn secrets(&self) -> CoreResult<Arc<TeamSecrets>> {
        self.inner
            .secrets
            .get_or_init(|| {
                if self.inner.keys_in_memory {
                    Ok(Arc::new(TeamSecrets::in_memory()))
                } else if !self.inner.keychain_allowed {
                    Err("the system keychain is not used by this installation".to_owned())
                } else {
                    TeamSecrets::os_keychain()
                        .map(Arc::new)
                        .map_err(|e| e.to_string())
                }
            })
            .clone()
            .map_err(|reason| {
                err(
                    "team.keychain_unavailable",
                    format!(
                        "team mode keeps the device key in the system keychain, which is not available here: {reason}"
                    ),
                )
            })
    }

    async fn sec<T, F>(&self, f: F) -> CoreResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&TeamSecrets) -> SecurityResult<T> + Send + 'static,
    {
        let secrets = self.secrets()?;
        tokio::task::spawn_blocking(move || f(&secrets))
            .await?
            .map_err(security)
    }

    async fn db<T, F>(&self, f: F) -> CoreResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&Storage) -> jafari_storage::StorageResult<T> + Send + 'static,
    {
        let storage = self.inner.storage.clone();
        Ok(tokio::task::spawn_blocking(move || f(&storage)).await??)
    }

    /// Changes the space row under a lock; `None` when there is no space.
    async fn update_space<F>(&self, f: F) -> CoreResult<Option<TeamSpace>>
    where
        F: FnOnce(&mut TeamSpace) + Send + 'static,
    {
        let guard = self.inner.space_lock.clone();
        self.db(move |s| {
            let _g = guard.lock().unwrap_or_else(|p| p.into_inner());
            let Some(mut space) = s.team_space()? else {
                return Ok(None);
            };
            f(&mut space);
            s.team_space_put(&space)?;
            Ok(Some(space))
        })
        .await
    }

    fn client_for(&self, server_url: &str) -> CoreResult<TeamClient> {
        Ok(TeamClient::new(server_url)?.with_timeout(*lock(&self.inner.request_timeout)))
    }

    /// The space, if this installation is signed in to one right now.
    async fn signed_in_space(&self) -> CoreResult<TeamSpace> {
        match self.db(|s| s.team_space()).await? {
            Some(space) if space.signed_in => Ok(space),
            Some(_) => Err(err(
                "team.signed_out",
                "the team session has ended; sign in again",
            )),
            None => Err(err(
                "team.not_signed_in",
                "this Jafari Terminal is not signed in to a team space",
            )),
        }
    }

    async fn token(&self) -> CoreResult<SecretString> {
        self.sec(|s| s.session_token()).await?.ok_or_else(|| {
            err(
                "team.signed_out",
                "the team session has ended; sign in again",
            )
        })
    }

    /// Bookkeeping around every answer of the Team Server: remembers whether
    /// it is reachable and ends the local session on a 401.
    async fn seen<T>(&self, result: TeamResult<T>) -> TeamResult<T> {
        match &result {
            Ok(_) => *lock(&self.inner.online) = Some(true),
            Err(e @ (TeamError::Unauthorized | TeamError::DeviceMismatch)) => {
                *lock(&self.inner.online) = Some(true);
                self.mark_signed_out(e).await;
            }
            Err(e) if e.is_offline() => *lock(&self.inner.online) = Some(false),
            Err(_) => *lock(&self.inner.online) = Some(true),
        }
        result
    }

    /// The server said the session is over (`401`: expired, revoked, its
    /// device disabled; or `device_mismatch`: it belongs to another device):
    /// the token and the certificate go, the state becomes "sign in again".
    /// Personal data, the space's address and this device's key stay (the
    /// next sign-in reuses the registered device and learns its state).
    async fn mark_signed_out(&self, reason: &TeamError) {
        let last_error = error_json(reason.code(), &reason.to_string());
        *lock(&self.inner.access) = AccessSnapshot::default();
        let changed = self
            .update_space(move |space| {
                space.signed_in = false;
                space.certificate = None;
                space.session_id.clear();
                space.session_expires_at = 0;
                space.last_error = last_error;
            })
            .await;
        if let Ok(secrets) = self.secrets() {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = secrets.clear_session_token();
                let _ = secrets.clear_certificate();
            })
            .await;
        }
        if matches!(changed, Ok(Some(_))) {
            tracing::info!("team session ended: sign-in required");
            self.publish_status().await;
        }
    }

    async fn set_last_error(&self, error: Option<&CoreError>) {
        let json = error.and_then(|e| error_json(e.code(), &e.to_string()));
        let before = self.db(|s| s.team_space()).await.ok().flatten();
        if before.as_ref().map(|s| &s.last_error) == Some(&json) {
            return;
        }
        // A sign-out recorded meanwhile is not overwritten.
        let _ = self
            .update_space(move |space| {
                if space.signed_in {
                    space.last_error = json;
                }
            })
            .await;
    }

    async fn publish_status(&self) {
        if let Ok(status) = self.status().await {
            *lock(&self.inner.last_published) = Some(status.clone());
            self.inner.events.publish(CoreEvent::TeamStatusChanged {
                status: Box::new(status),
            });
        }
    }

    async fn publish_if_changed(&self) {
        if let Ok(status) = self.status().await {
            let changed = {
                let mut last = lock(&self.inner.last_published);
                let first = last.is_none();
                let changed = last.as_ref() != Some(&status);
                if changed {
                    *last = Some(status.clone());
                }
                // The first look of a run is not news.
                changed && !first
            };
            if changed {
                self.inner.events.publish(CoreEvent::TeamStatusChanged {
                    status: Box::new(status),
                });
            }
        }
    }

    // ---- status ---------------------------------------------------------------

    /// The whole picture for the UI. Local only: never touches the network.
    pub async fn status(&self) -> CoreResult<TeamStatus> {
        let (space, pending_events) = self
            .db(|s| Ok((s.team_space()?, s.team_outbox_len()?)))
            .await?;
        let login = lock(&self.inner.login).as_ref().map(|l| l.info.clone());
        let unavailable_reason = self.secrets().err().map(|e| e.to_string());
        let open_sessions = u32::try_from(lock(&self.inner.sessions).len()).unwrap_or(u32::MAX);
        let state = match (&space, &login) {
            (Some(s), _) if s.signed_in => TeamState::SignedIn,
            (_, Some(_)) => TeamState::SigningIn,
            (Some(_), None) => TeamState::NeedsSignIn,
            (None, None) => TeamState::SignedOut,
        };
        let now = now_secs();
        let signed_in = state == TeamState::SignedIn;
        let role = space
            .as_ref()
            .and_then(|s| unwire::<proto::Role>(&s.member_role))
            .unwrap_or(proto::Role::Member);
        let (capabilities, access) = {
            let a = lock(&self.inner.access);
            let ends: Vec<i64> = a
                .mine
                .iter()
                .filter(|r| a.active.contains(&r.id))
                .filter_map(|r| r.grant_expires_at)
                .filter(|end| *end > now)
                .collect();
            let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
            (
                TeamCapabilities {
                    open_admin: signed_in
                        && matches!(
                            role,
                            proto::Role::Owner | proto::Role::Admin | proto::Role::Auditor
                        ),
                    approve_access: signed_in
                        && (matches!(role, proto::Role::Owner | proto::Role::Admin)
                            || a.is_approver()),
                    request_access: signed_in && a.supported != Some(false),
                },
                TeamAccessSummary {
                    pending_mine: count(
                        a.mine
                            .iter()
                            .filter(|r| r.status == p2::AccessRequestStatus::Pending)
                            .count(),
                    ),
                    awaiting_my_decision: count(
                        a.inbox
                            .iter()
                            .filter(|r| r.status == p2::AccessRequestStatus::Pending)
                            .count(),
                    ),
                    active_grants: count(ends.len()),
                    next_grant_end: ends.into_iter().min(),
                    checked_at: a.checked_at,
                },
            )
        };
        Ok(TeamStatus {
            mode: if space.is_some() {
                TeamMode::Team
            } else {
                TeamMode::Personal
            },
            state,
            available: unavailable_reason.is_none(),
            unavailable_reason,
            space: space.as_ref().map(|s| TeamSpaceInfo {
                server_url: s.server_url.clone(),
                space_id: s.space_id.clone(),
                space: s.space.clone(),
                space_name: s.space_name.clone(),
            }),
            member: space
                .as_ref()
                .filter(|s| !s.member_id.is_empty())
                .map(|s| TeamMemberInfo {
                    id: s.member_id.clone(),
                    login: s.member_login.clone(),
                    email: s.member_email.clone(),
                    display_name: s.member_name.clone(),
                    role: unwire(&s.member_role).unwrap_or(proto::Role::Member),
                }),
            device: space
                .as_ref()
                .filter(|s| !s.device_id.is_empty())
                .map(|s| TeamDeviceInfo {
                    id: s.device_id.clone(),
                    name: s.device_name.clone(),
                    status: unwire(&s.device_status).unwrap_or(proto::DeviceStatus::Pending),
                    fingerprint: s.device_fingerprint.clone(),
                }),
            certificate: space
                .as_ref()
                .and_then(|s| s.certificate.as_deref())
                .and_then(|c| serde_json::from_str::<CertMeta>(c).ok())
                .map(|m| m.info(now)),
            session_expires_at: space
                .as_ref()
                .filter(|s| s.signed_in)
                .map(|s| s.session_expires_at),
            personal_servers_allowed: space.as_ref().is_none_or(|s| s.personal_servers_allowed),
            login,
            online: if space.is_some() {
                *lock(&self.inner.online)
            } else {
                None
            },
            last_sync_at: space.as_ref().and_then(|s| s.last_sync_at),
            last_error: space
                .as_ref()
                .and_then(|s| s.last_error.as_deref())
                .and_then(|e| serde_json::from_str::<ErrorPayload>(e).ok()),
            pending_events: u32::try_from(pending_events).unwrap_or(u32::MAX),
            open_sessions,
            capabilities,
            access,
        })
    }

    // ---- sign-in --------------------------------------------------------------

    /// Starts a browser login at `server_url`: checks the server and its API
    /// version, and returns the URL to open and the code to show. The poll
    /// token stays here. A login already in progress is replaced.
    pub async fn login_start(&self, server_url: &str) -> CoreResult<TeamLoginInfo> {
        let client = self.client_for(server_url)?;
        self.secrets()?;
        if let Some(space) = self.db(|s| s.team_space()).await? {
            if space.signed_in {
                return Err(err(
                    "team.already_signed_in",
                    "already signed in to a team space; sign out first",
                ));
            }
            if space.server_url != client.server_url() {
                return Err(err(
                    "team.already_signed_in",
                    "this Jafari Terminal belongs to another team space; sign out of it first",
                ));
            }
        }
        let meta = client.meta().await?;
        let kind = *lock(&self.inner.client_kind);
        let started = client.login_start(kind).await?;
        if !client::browser_url_allowed(&started.verification_url) {
            return Err(
                TeamError::Protocol("the login page address is not acceptable".into()).into(),
            );
        }
        if started.poll_token.is_empty() {
            return Err(TeamError::Protocol("no poll token".into()).into());
        }
        let info = TeamLoginInfo {
            server_url: client.server_url().to_owned(),
            space_name: meta.space_name.clone(),
            verification_url: started.verification_url,
            user_code: started.user_code,
            expires_at: now_secs() + i64::from(started.expires_in_secs.clamp(1, 3600)),
            poll_interval_secs: started.poll_interval_secs.clamp(1, 30),
        };
        let (cancel, _) = watch::channel(false);
        let previous = lock(&self.inner.login).replace(PendingLogin {
            client,
            meta,
            poll_token: SecretString::new(started.poll_token),
            info: info.clone(),
            cancel,
        });
        if let Some(previous) = previous {
            let _ = previous.cancel.send(true);
        }
        self.publish_status().await;
        Ok(info)
    }

    /// Drops the login in progress (the waiter returns `team.login_cancelled`).
    pub async fn login_cancel(&self) {
        let pending = lock(&self.inner.login).take();
        if let Some(pending) = pending {
            let _ = pending.cancel.send(true);
            self.publish_status().await;
        }
    }

    fn clear_login(&self, pending: &PendingLogin) {
        let mut login = lock(&self.inner.login);
        if login
            .as_ref()
            .is_some_and(|l| l.cancel.same_channel(&pending.cancel))
        {
            *login = None;
        }
    }

    /// Polls until the person approves the login in the browser, then
    /// finishes the sign-in (device, catalog, first certificate) and returns
    /// the new status. Fails with `team.login_denied`, `team.login_expired`,
    /// `team.login_cancelled` or `team.login_not_started`.
    pub async fn login_wait(&self) -> CoreResult<TeamStatus> {
        let pending = lock(&self.inner.login).clone().ok_or_else(|| {
            err(
                "team.login_not_started",
                "no login is in progress; start one first",
            )
        })?;
        if self.inner.login_waiting.swap(true, Ordering::SeqCst) {
            return Err(CoreError::Conflict(
                "this login is already being waited for".into(),
            ));
        }
        struct Waiting<'a>(&'a AtomicBool);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _waiting = Waiting(&self.inner.login_waiting);

        let mut cancelled = pending.cancel.subscribe();
        let interval = Duration::from_secs(u64::from(pending.info.poll_interval_secs));
        let session = loop {
            if *cancelled.borrow() {
                return Err(err("team.login_cancelled", "the login was cancelled"));
            }
            if now_secs() >= pending.info.expires_at {
                self.clear_login(&pending);
                self.publish_status().await;
                return Err(err(
                    "team.login_expired",
                    "the login was not approved in time; start again",
                ));
            }
            match pending.client.login_poll(&pending.poll_token).await {
                Ok(answer) => match answer.status {
                    proto::LoginStatus::Pending => {}
                    proto::LoginStatus::Approved => match answer.session {
                        Some(session) => break session,
                        None => {
                            self.clear_login(&pending);
                            self.publish_status().await;
                            return Err(TeamError::Protocol(
                                "an approved login came without a session".into(),
                            )
                            .into());
                        }
                    },
                    proto::LoginStatus::Denied => {
                        self.clear_login(&pending);
                        self.publish_status().await;
                        return Err(err("team.login_denied", "the login was refused"));
                    }
                    proto::LoginStatus::Expired => {
                        self.clear_login(&pending);
                        self.publish_status().await;
                        return Err(err(
                            "team.login_expired",
                            "the login was not approved in time; start again",
                        ));
                    }
                },
                // A hiccup of the network: keep trying until the login expires.
                Err(e) if e.is_offline() => {
                    tracing::debug!(code = e.code(), "login poll failed; retrying");
                }
                Err(e) => {
                    self.clear_login(&pending);
                    self.publish_status().await;
                    return Err(e.into());
                }
            }
            tokio::select! {
                () = tokio::time::sleep(interval) => {}
                _ = cancelled.changed() => {}
            }
        };
        let result = self.complete_sign_in(&pending, session).await;
        self.clear_login(&pending);
        self.publish_status().await;
        result?;
        self.inner.events.publish(CoreEvent::TeamCatalogChanged);
        self.start_background();
        self.status().await
    }

    /// The login was approved: remember the session and who we are, then
    /// bring the device, the trust, the catalog and a certificate. Only the
    /// first part can fail the sign-in; the rest is retried by `refresh`.
    async fn complete_sign_in(
        &self,
        pending: &PendingLogin,
        session: proto::Session,
    ) -> CoreResult<()> {
        let token = SecretString::new(session.token);
        let me = pending.client.me(&token).await?;
        let server_url = pending.client.server_url().to_owned();

        // The same member returning to the same space keeps their device;
        // anything else starts from nothing.
        let previous = self.db(|s| s.team_space()).await?;
        let same = previous.filter(|p| {
            p.server_url == server_url
                && p.space_id == pending.meta.space_id
                && p.member_id == me.member.id
        });
        if same.is_none() {
            self.sec(|s| s.wipe()).await?;
            self.db(|s| s.team_wipe()).await?;
        }
        {
            let token = token.clone();
            self.sec(move |s| {
                s.clear_certificate()?;
                s.set_session_token(&token)
            })
            .await?;
        }
        *lock(&self.inner.access) = AccessSnapshot::default();
        let mut space = same.unwrap_or_default();
        space.server_url = server_url;
        space.space_id = pending.meta.space_id.clone();
        space.space = pending.meta.space.clone();
        space.space_name = pending.meta.space_name.clone();
        space.signed_in = true;
        space.session_id = session.id;
        space.session_expires_at = session.expires_at;
        space.certificate = None;
        space.last_error = None;
        apply_me(&mut space, &me);
        {
            let guard = self.inner.space_lock.clone();
            self.db(move |s| {
                let _g = guard.lock().unwrap_or_else(|p| p.into_inner());
                s.team_space_put(&space)
            })
            .await?;
        }
        *lock(&self.inner.online) = Some(true);
        tracing::info!("signed in to a team space");

        // From here on a failure is not a failed sign-in: it is shown in the
        // status and retried.
        if let Err(e) = self.sync().await {
            tracing::info!(code = e.code(), "first team sync incomplete");
        }
        Ok(())
    }

    // ---- sync: me, device, trust, catalog, certificate --------------------------

    /// Refreshes everything from the Team Server now and returns the status.
    pub async fn refresh(&self) -> CoreResult<TeamStatus> {
        let result = self.sync().await;
        self.publish_status().await;
        result?;
        self.status().await
    }

    async fn sync(&self) -> CoreResult<()> {
        self.sync_with(false).await
    }

    /// `renew`: ask for a new certificate whatever the age of the current one
    /// (a grant started or ended).
    async fn sync_with(&self, renew: bool) -> CoreResult<()> {
        *lock(&self.inner.last_sync_try) = Some(Instant::now());
        let result = self.sync_inner(renew).await;
        match &result {
            Ok(()) => self.set_last_error(None).await,
            Err(e) => self.set_last_error(Some(e)).await,
        }
        result
    }

    async fn sync_inner(&self, renew: bool) -> CoreResult<()> {
        let space = self.signed_in_space().await?;
        let token = self.token().await?;
        let client = self.client_for(&space.server_url)?;

        let me = self.seen(client.me(&token).await).await?;
        // Phase 2: the session is bound to the first device it used. Bound
        // to another one than this machine's, it is of no use here.
        if let Some(bound) = me.device_id.as_deref()
            && !space.device_id.is_empty()
            && bound != space.device_id
        {
            self.mark_signed_out(&TeamError::DeviceMismatch).await;
            return Err(TeamError::DeviceMismatch.into());
        }
        self.update_space(move |s| apply_me(s, &me)).await?;

        self.ensure_device(&client, &token).await?;

        // Before the catalog and the certificate: a grant that started or
        // ended changes both.
        let grants_changed = match self.poll_access(&client, &token, true).await {
            Ok(changed) => changed,
            Err(e) if matches!(e.code(), "team.signed_out" | "team.device_mismatch") => {
                return Err(e);
            }
            Err(e) => {
                tracing::info!(code = e.code(), "access requests not refreshed");
                false
            }
        };

        let trust = self.seen(client.trust(&token).await).await?;
        let servers = self.seen(client.servers(&token).await).await?;
        // Phase 3: the gateway routes; an older Team Server has none.
        let routes = match self.seen(client.gateway_routes(&token).await).await {
            Ok(routes) => routes,
            Err(TeamError::NotFound(_)) => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        let records: Vec<TeamServerRecord> = servers
            .iter()
            .map(|s| record_of(s, routes.iter().find(|r| r.server_id == s.id)))
            .collect();
        let changed = self
            .db(move |s| {
                let trust = TeamTrust {
                    host_cas: trust.host_cas,
                    user_cas: trust.user_cas,
                    krl_version: trust.krl_version,
                };
                let changed =
                    s.team_servers()? != records || s.team_trust()?.as_ref() != Some(&trust);
                s.team_trust_put(&trust)?;
                s.team_servers_replace(&records)?;
                Ok(changed)
            })
            .await?;
        let now = now_secs();
        self.update_space(move |s| s.last_sync_at = Some(now))
            .await?;
        if changed {
            self.inner.events.publish(CoreEvent::TeamCatalogChanged);
        }

        // A device still waiting for approval has no certificate to ask
        // for; a disabled one has none any more.
        let space = self.signed_in_space().await?;
        if space.device_status == wire(&proto::DeviceStatus::Active) {
            self.ensure_certificate(renew || grants_changed).await?;
        } else if space.device_status == wire(&proto::DeviceStatus::Disabled) {
            return Err(TeamError::DeviceDisabled.into());
        }
        Ok(())
    }

    /// Forgets the certificate in hand: the device it certifies was
    /// disabled, so it is not offered for a connection any more, even while
    /// it would still be valid (or the Team Server unreachable).
    async fn drop_certificate(&self) {
        let had = self
            .update_space(|s| s.certificate = None)
            .await
            .ok()
            .flatten()
            .is_some();
        if let Ok(secrets) = self.secrets() {
            let _ = tokio::task::spawn_blocking(move || secrets.clear_certificate()).await;
        }
        if had {
            tracing::info!("the team certificate in hand is dropped");
        }
    }

    /// Makes sure this machine has a device key registered in the space and
    /// records the device's current status.
    async fn ensure_device(&self, client: &TeamClient, token: &SecretString) -> CoreResult<()> {
        let space = self.signed_in_space().await?;
        let public = self.sec(|s| s.device_public_key()).await?;
        let known = match (&public, space.device_id.is_empty()) {
            (Some(public), false) => {
                let devices = self.seen(client.devices(token).await).await?;
                devices
                    .into_iter()
                    .find(|d| d.id == space.device_id && same_key(&d.public_key, public))
            }
            _ => None,
        };
        let device = match known {
            Some(d) => d,
            None => {
                // A new key for a new registration: the old certificate (if
                // any) certifies a key that no longer exists.
                let name = device_name();
                let comment = format!("{}@{} {name}", space.member_login, space.space);
                let public = self
                    .sec(move |s| {
                        s.clear_certificate()?;
                        s.generate_device_key(&comment)
                    })
                    .await?;
                self.update_space(|s| s.certificate = None).await?;
                let mut request = proto::RegisterDeviceRequest {
                    name: name.clone(),
                    platform: std::env::consts::OS.to_owned(),
                    public_key: public,
                };
                match self
                    .seen(client.register_device(token, &request).await)
                    .await
                {
                    // The name is taken (a second machine with this host
                    // name): once more with a suffix.
                    Err(TeamError::Conflict(_)) => {
                        request.name = suffixed_device_name(&name);
                        self.seen(client.register_device(token, &request).await)
                            .await?
                    }
                    other => other?,
                }
            }
        };
        let disabled = device.status == proto::DeviceStatus::Disabled;
        self.update_space(move |s| {
            s.device_id = device.id;
            s.device_name = device.name;
            s.device_status = wire(&device.status);
            s.device_fingerprint = device.fingerprint;
        })
        .await?;
        if disabled {
            self.drop_certificate().await;
        }
        Ok(())
    }

    // ---- certificates -----------------------------------------------------------

    /// Asks for a new certificate now, whatever the current one's age.
    pub async fn renew_certificate(&self) -> CoreResult<TeamStatus> {
        let result = self.ensure_certificate(true).await;
        self.publish_status().await;
        result?;
        self.status().await
    }

    /// A certificate that is valid right now: the cached one while it is
    /// fresh, a new one once `renew_after` has passed (or `force`). When the
    /// Team Server is unavailable the cached one keeps working until it
    /// expires; after that the error says so.
    async fn ensure_certificate(&self, force: bool) -> CoreResult<String> {
        let _one = self.inner.cert_lock.lock().await;
        let space = self.signed_in_space().await?;
        let meta = space
            .certificate
            .as_deref()
            .and_then(|c| serde_json::from_str::<CertMeta>(c).ok());
        let cached = match &meta {
            Some(_) => self.sec(|s| s.certificate()).await?,
            None => None,
        };
        let now = now_secs();
        // A device known to be disabled gets no certificate from the cache:
        // only the Team Server can say it was enabled again.
        let disabled = space.device_status == wire(&proto::DeviceStatus::Disabled);
        // Signed by an authority the space no longer trusts (rotated out, or
        // retired at once after its key leaked, D-46): servers refuse it,
        // so it is replaced now and never offered, not even offline.
        let user_cas = self
            .db(|s| s.team_trust())
            .await?
            .map(|t| t.user_cas)
            .unwrap_or_default();
        let untrusted = !user_cas.is_empty()
            && cached
                .as_deref()
                .and_then(|c| jafari_ssh::certificate_signed_by_any(c, &user_cas))
                == Some(false);
        if untrusted {
            tracing::info!(
                "the authority of the team certificate in hand is no longer trusted; \
                 asking for a new one"
            );
        }
        let usable = match (&meta, &cached) {
            (Some(m), Some(c)) if now < m.valid_before && !disabled && !untrusted => {
                Some((m.clone(), c.clone()))
            }
            _ => None,
        };
        if let Some((m, c)) = &usable
            && !force
            && now < m.renew_after
        {
            return Ok(c.clone());
        }
        match self.issue_certificate(&space).await {
            Ok(certificate) => Ok(certificate),
            Err(e) if e.is_offline() => match usable {
                Some((_, c)) => {
                    tracing::info!(
                        code = e.code(),
                        "Team Server unavailable; the current certificate stays in use"
                    );
                    Ok(c)
                }
                None if disabled => Err(TeamError::DeviceDisabled.into()),
                None if untrusted => Err(err(
                    "team.certificate_unavailable",
                    format!(
                        "the team certificate in hand is from an authority the space no longer \
                         trusts, and a new one cannot be issued: {e}"
                    ),
                )),
                None if meta.is_some() => Err(err(
                    "team.certificate_expired",
                    format!("the team certificate has expired and cannot be renewed: {e}"),
                )),
                None => Err(err(
                    "team.certificate_unavailable",
                    format!("no team certificate yet, and one cannot be issued: {e}"),
                )),
            },
            Err(e @ (TeamError::NoAccess(_) | TeamError::DeviceDisabled)) => {
                // The Team Server refused this member or device a
                // certificate: the one in hand is not offered any more either
                // (a grant revoked early, a policy taken away).
                self.drop_certificate().await;
                Err(e.into())
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Nonce → proof by the device key → certificate; stores the result.
    async fn issue_certificate(&self, space: &TeamSpace) -> TeamResult<String> {
        let local = |e: CoreError| TeamError::Protocol(e.to_string());
        if space.device_id.is_empty() {
            return Err(TeamError::DevicePending);
        }
        let token = match self.token().await {
            Ok(t) => t,
            Err(_) => return Err(TeamError::Unauthorized),
        };
        let client = self.client_for(&space.server_url).map_err(local)?;
        let result = async {
            let nonce = self
                .seen(client.cert_nonce(&token, &space.device_id).await)
                .await?;
            let (session_id, device_id, n) = (
                space.session_id.clone(),
                space.device_id.clone(),
                nonce.nonce.clone(),
            );
            let proof = self
                .sec(move |s| s.sign_proof(&session_id, &device_id, &n))
                .await
                .map_err(local)?;
            self.seen(
                client
                    .certificate(
                        &token,
                        &proto::CertificateRequest {
                            device_id: space.device_id.clone(),
                            nonce: nonce.nonce,
                            proof,
                        },
                    )
                    .await,
            )
            .await
        }
        .await;
        // The answer also tells the device's state.
        let device_status = match &result {
            Ok(_) => Some(proto::DeviceStatus::Active),
            Err(TeamError::DevicePending) => Some(proto::DeviceStatus::Pending),
            Err(TeamError::DeviceDisabled) => Some(proto::DeviceStatus::Disabled),
            Err(_) => None,
        };
        if let Some(status) = device_status {
            let disabled = status == proto::DeviceStatus::Disabled;
            let status = wire(&status);
            let _ = self
                .update_space(move |s| {
                    if s.device_status != status {
                        s.device_status = status;
                    }
                })
                .await;
            if disabled {
                self.drop_certificate().await;
            }
        }
        let issued = result?;
        if issued.valid_before <= now_secs() {
            return Err(TeamError::Protocol(
                "the certificate issued is already expired (check this computer's clock)".into(),
            ));
        }
        let meta = CertMeta {
            serial: issued.serial,
            key_id: issued.key_id,
            principals: issued.principals,
            valid_after: issued.valid_after,
            valid_before: issued.valid_before,
            // Never later than the expiry itself.
            renew_after: issued.renew_after.min(issued.valid_before),
        };
        let certificate = issued.certificate.trim().to_owned();
        {
            let certificate = certificate.clone();
            self.sec(move |s| s.set_certificate(&certificate))
                .await
                .map_err(|e| TeamError::Protocol(e.to_string()))?;
        }
        let json = serde_json::to_string(&meta).map_err(|e| TeamError::Protocol(e.to_string()))?;
        self.update_space(move |s| s.certificate = Some(json))
            .await
            .map_err(local)?;
        tracing::info!(
            serial = meta.serial,
            valid_before = meta.valid_before,
            "team certificate issued"
        );
        Ok(certificate)
    }

    // ---- catalog and connecting ---------------------------------------------------

    /// The cached catalog; `refresh` syncs with the Team Server first (its
    /// failure is an error — the cache is still there for the next call).
    pub async fn servers(&self, refresh: bool) -> CoreResult<TeamCatalog> {
        if refresh {
            let result = self.sync().await;
            self.publish_status().await;
            result?;
        }
        let space = self.signed_in_space().await?;
        let servers = self.db(|s| s.team_servers()).await?;
        let routes = servers
            .iter()
            .filter_map(|r| gateway::CachedGateway::decode(&r.gateway).route)
            .collect();
        Ok(TeamCatalog {
            servers: servers.into_iter().map(accessible_of).collect(),
            synced_at: space.last_sync_at,
            routes,
        })
    }

    async fn catalog_server(&self, server_id: &str) -> CoreResult<TeamServerRecord> {
        let id = server_id.to_owned();
        match self.db(move |s| s.team_server(&id)).await {
            Err(CoreError::NotFound(_)) => Err(err(
                "team.server_not_found",
                "no such server in the team catalog (refresh it, or access was removed)",
            )),
            other => other,
        }
    }

    /// The read-only "profile" of a team server for the session engine. Not
    /// a row of `ssh_profiles`; its id is `team:<server id>:<os user>`.
    pub(crate) async fn server_profile(
        &self,
        server_id: &str,
        os_user: &str,
    ) -> CoreResult<SshProfile> {
        self.signed_in_space().await?;
        let server = self.catalog_server(server_id).await?;
        if !server.os_users.iter().any(|u| u == os_user) {
            return Err(err(
                "team.os_user_not_allowed",
                format!(
                    "your access to {} does not include the OS user {os_user}",
                    server.name
                ),
            ));
        }
        let environment = environment_of(&server);
        Ok(SshProfile {
            id: team_profile_id(&server.id, os_user),
            name: server.name,
            group_id: None,
            host: server.host,
            port: server.port,
            username: os_user.to_owned(),
            auth_method: jafari_storage::AuthMethod::TeamCertificate,
            key_path: String::new(),
            password_saved: false,
            jump_profile_id: None,
            keepalive_secs: 30,
            keepalive_max: 3,
            connect_timeout_secs: 15,
            auto_reconnect: true,
            term_type: "xterm-256color".into(),
            notes: server.notes,
            created_at: 0,
            updated_at: 0,
            last_connected_at: None,
            favorite: false,
            environment,
        })
    }

    /// Phase 3: how to reach `server_id` as `os_user` — through which
    /// gateway, or `None` for directly (`gateway::resolve`).
    pub(crate) async fn dial(
        &self,
        server_id: &str,
        os_user: &str,
        via: TeamVia,
    ) -> CoreResult<Option<gateway::GatewayDial>> {
        let record = self.catalog_server(server_id).await?;
        gateway::resolve(&record, os_user, via)
    }

    /// The environment of the team server behind a session's profile id;
    /// `None` when it is not a team profile (or no longer in the catalog).
    pub(crate) fn profile_environment(
        storage: &Storage,
        profile_id: &str,
    ) -> Option<jafari_storage::Environment> {
        let (server_id, _) = parse_team_profile_id(profile_id)?;
        storage
            .team_server(server_id)
            .ok()
            .map(|s| environment_of(&s))
    }

    /// Device key, a valid certificate and the host CAs for one connection.
    /// Checked again on every (re)connect: access removed in the meantime
    /// ends here, not on the server.
    pub(crate) async fn connect_material(
        &self,
        server_id: &str,
        os_user: &str,
        via: TeamVia,
    ) -> CoreResult<TeamConnect> {
        // Same checks as opening the tab: still signed in, still in the
        // catalog, still allowed as this OS user — and, phase 3, the way in
        // (a gateway-only server is never dialled directly).
        self.server_profile(server_id, os_user).await?;
        let gateway = self.dial(server_id, os_user, via).await?;
        let host_cas = self
            .db(|s| s.team_trust())
            .await?
            .map(|t| t.host_cas)
            .unwrap_or_default();
        if host_cas.is_empty() {
            return Err(err(
                "team.no_host_ca",
                "the team space has not published a host authority, so its servers cannot be verified",
            ));
        }
        let certificate = self.ensure_certificate(false).await?;
        let device_key = self.sec(|s| s.device_key()).await?.ok_or_else(|| {
            err(
                "team.device_key_missing",
                "the device key is gone from the system keychain; sign out and in again",
            )
        })?;
        let gateway_ticket = match &gateway {
            Some(dial) => self.gateway_ticket(server_id, os_user, dial).await?,
            None => None,
        };
        Ok(TeamConnect {
            device_key,
            certificate,
            host_cas,
            gateway,
            gateway_ticket,
        })
    }

    /// TD-042: a one-time ticket for this one connection through `dial`'s
    /// gateway, bound by the Team Server to this member, this device, the
    /// server, the OS user and the gateway. Asked on every (re)connect.
    async fn gateway_ticket(
        &self,
        server_id: &str,
        os_user: &str,
        dial: &gateway::GatewayDial,
    ) -> CoreResult<Option<SecretString>> {
        let space = self.signed_in_space().await?;
        let token = self.token().await?;
        let client = self.client_for(&space.server_url)?;
        let request = proto::gateway::GatewayTicketRequest {
            server_id: server_id.to_owned(),
            os_user: os_user.to_owned(),
            gateway_id: (!dial.gateway_id.is_empty()).then(|| dial.gateway_id.clone()),
        };
        match self
            .seen(client.gateway_ticket(&token, &request).await)
            .await
        {
            Ok(t) => Ok(Some(SecretString::new(t.ticket))),
            // A Team Server older than tickets needs none (TD-042).
            Err(TeamError::NotFound(_)) => Ok(None),
            Err(e @ (TeamError::Unauthorized | TeamError::DeviceMismatch)) => Err(e.into()),
            Err(e) => Err(CoreError::domain_with(
                "team.gateway_ticket_unavailable",
                format!(
                    "a connection through the gateway needs a one-time ticket from the Team Server, \
                     and it could not be had: {e}"
                ),
                serde_json::json!({ "reason": e.code() }),
            )),
        }
    }

    // ---- reporting: events and presence (team servers only) -----------------------

    async fn enqueue(&self, event: proto::ClientEvent) {
        let Ok(payload) = serde_json::to_string(&event) else {
            return;
        };
        let queued = self
            .db(move |s| {
                // Only while this installation belongs to a space.
                if s.team_space()?.is_none() {
                    return Ok(false);
                }
                s.team_outbox_push(&payload)?;
                Ok(true)
            })
            .await;
        if matches!(queued, Ok(true)) {
            self.inner.wake.notify_one();
        }
    }

    fn event(kind: &str, server_id: &str, os_user: &str) -> proto::ClientEvent {
        proto::ClientEvent {
            at: now_secs(),
            kind: kind.to_owned(),
            server_id: server_id.to_owned(),
            os_user: os_user.to_owned(),
            command: String::new(),
            preview: String::new(),
            sudo: false,
            outcome: String::new(),
            exit_code: None,
            duration_ms: 0,
        }
    }

    /// A session of a team server connected. `profile_id` decides: a
    /// personal profile is ignored here, whatever host it points at.
    pub(crate) async fn session_opened(&self, session_id: &str, profile_id: &str) {
        let Some((server_id, os_user)) = parse_team_profile_id(profile_id) else {
            return;
        };
        lock(&self.inner.sessions).insert(
            session_id.to_owned(),
            OpenTeamSession {
                server_id: server_id.to_owned(),
                os_user: os_user.to_owned(),
                since: now_secs(),
                opened: Instant::now(),
            },
        );
        self.inner.presence_dirty.store(true, Ordering::SeqCst);
        self.enqueue(Self::event("session.open", server_id, os_user))
            .await;
    }

    /// The connection of a team session ended (closed, dropped, exited).
    pub(crate) async fn session_closed(&self, session_id: &str) {
        let Some(open) = lock(&self.inner.sessions).remove(session_id) else {
            return;
        };
        self.inner.presence_dirty.store(true, Ordering::SeqCst);
        let mut event = Self::event("session.close", &open.server_id, &open.os_user);
        event.duration_ms = u32::try_from(open.opened.elapsed().as_millis()).unwrap_or(u32::MAX);
        self.enqueue(event).await;
    }

    /// An action of the server tools, as written to the local audit log
    /// (already scrubbed). Reported to the space only when it ran on a team
    /// server; actions on personal servers never leave this machine.
    pub(crate) async fn report_action(&self, profile_id: &str, entry: &AuditEntry) {
        let Some((server_id, os_user)) = parse_team_profile_id(profile_id) else {
            return;
        };
        self.enqueue(proto::ClientEvent {
            at: entry.at / 1000,
            kind: "action".to_owned(),
            server_id: server_id.to_owned(),
            os_user: os_user.to_owned(),
            command: entry.command.clone(),
            preview: entry.preview.clone(),
            sudo: entry.sudo,
            outcome: entry.outcome.clone(),
            exit_code: entry.exit_code,
            duration_ms: entry.duration_ms,
        })
        .await;
    }

    /// Delivers queued events, oldest first. Returns how many were sent.
    pub async fn flush_outbox(&self) -> CoreResult<usize> {
        let space = self.signed_in_space().await?;
        if space.device_id.is_empty() {
            return Ok(0);
        }
        let token = self.token().await?;
        let client = self.client_for(&space.server_url)?;
        let mut sent = 0;
        loop {
            let items = self.db(|s| s.team_outbox_peek(OUTBOX_BATCH)).await?;
            let Some(last) = items.last().map(|i| i.seq) else {
                break;
            };
            let refusals = items.first().map_or(0, |i| i.attempts);
            // A row that does not parse (written by a newer build) is skipped.
            let events: Vec<proto::ClientEvent> = items
                .iter()
                .filter_map(|i| serde_json::from_str(&i.payload).ok())
                .collect();
            let count = events.len();
            let result = if events.is_empty() {
                Ok(())
            } else {
                self.seen(
                    client
                        .events(
                            &token,
                            &proto::ClientEvents {
                                device_id: space.device_id.clone(),
                                events,
                            },
                        )
                        .await,
                )
                .await
            };
            match result {
                Ok(()) => {
                    self.db(move |s| s.team_outbox_delete_through(last)).await?;
                    sent += count;
                }
                Err(e) => {
                    let refused = matches!(e, TeamError::Invalid(_) | TeamError::Forbidden(_));
                    if refused && refusals + 1 >= OUTBOX_MAX_REFUSALS {
                        tracing::warn!(
                            code = e.code(),
                            count,
                            "team events refused repeatedly; dropped"
                        );
                        self.db(move |s| s.team_outbox_delete_through(last)).await?;
                    } else if refused {
                        self.db(move |s| s.team_outbox_failed_through(last)).await?;
                    }
                    return Err(e.into());
                }
            }
        }
        Ok(sent)
    }

    /// Heartbeat: the team sessions open right now (an empty list once the
    /// last one closed).
    pub async fn send_presence(&self) -> CoreResult<()> {
        let space = self.signed_in_space().await?;
        if space.device_id.is_empty() {
            return Ok(());
        }
        let token = self.token().await?;
        let client = self.client_for(&space.server_url)?;
        let mut sessions: Vec<proto::OpenSession> = lock(&self.inner.sessions)
            .values()
            .map(|s| proto::OpenSession {
                server_id: s.server_id.clone(),
                os_user: s.os_user.clone(),
                since: s.since,
            })
            .collect();
        sessions.sort_by(|a, b| (a.since, &a.server_id).cmp(&(b.since, &b.server_id)));
        self.inner.presence_dirty.store(false, Ordering::SeqCst);
        *lock(&self.inner.last_presence) = Some(Instant::now());
        let result = self
            .seen(
                client
                    .presence(
                        &token,
                        &proto::PresenceReport {
                            device_id: space.device_id,
                            sessions,
                        },
                    )
                    .await,
            )
            .await;
        if result.is_err() {
            self.inner.presence_dirty.store(true, Ordering::SeqCst);
        }
        Ok(result?)
    }

    // ---- access on request (phase 2) -------------------------------------------------

    /// The session's client, for calls that need a signed-in member.
    async fn session_client(&self) -> CoreResult<(TeamSpace, SecretString, TeamClient)> {
        let space = self.signed_in_space().await?;
        let token = self.token().await?;
        let client = self.client_for(&space.server_url)?;
        Ok((space, token, client))
    }

    fn access_unsupported() -> CoreError {
        err(
            "team.access_unsupported",
            "this Team Server does not offer access on request",
        )
    }

    /// Owner/admin, or a member a policy names as an approver: the Team
    /// Server's answer (phase 3), else whether a request was addressed to
    /// them in this run.
    fn can_approve(&self, space: &TeamSpace) -> bool {
        matches!(
            unwire::<proto::Role>(&space.member_role),
            Some(proto::Role::Owner | proto::Role::Admin)
        ) || lock(&self.inner.access).is_approver()
    }

    /// Looks at the member's own requests (and, with `inbox`, those awaiting
    /// their decision) and tells the UI when anything changed. Returns
    /// whether the set of grants in force changed: the catalog and the
    /// certificate must then follow.
    async fn poll_access(
        &self,
        client: &TeamClient,
        token: &SecretString,
        inbox: bool,
    ) -> CoreResult<bool> {
        lock(&self.inner.access).last_poll = Some(Instant::now());
        let mine = match self
            .seen(client.access_requests(token, AccessScope::Mine).await)
            .await
        {
            Ok(mine) => mine,
            // A phase 1 Team Server: nothing to ask, nothing to poll.
            Err(TeamError::NotFound(_)) => {
                lock(&self.inner.access).supported = Some(false);
                return Ok(false);
            }
            Err(e) => return Err(e.into()),
        };
        let (inbox, approver_server) = if inbox {
            let list = match self
                .seen(client.access_requests(token, AccessScope::Approve).await)
                .await
            {
                Ok(list) => list,
                Err(TeamError::Forbidden(_) | TeamError::NotFound(_)) => Vec::new(),
                Err(e) => return Err(e.into()),
            };
            // Phase 3: whether this member approves anything at all, before
            // the first request arrives. An older server: unknown.
            let truth = match self.seen(client.access_capabilities(token).await).await {
                Ok(c) => Some(c.approver),
                Err(TeamError::NotFound(_) | TeamError::Forbidden(_)) => None,
                Err(e) => return Err(e.into()),
            };
            (Some(list), truth)
        } else {
            (None, None)
        };
        let now = now_secs();
        let (changed, grants_changed) = {
            let mut a = lock(&self.inner.access);
            a.supported = Some(true);
            a.checked_at = Some(now);
            let active = active_grants(&mine, now);
            let grants_changed = active != a.active;
            let mut changed = grants_changed || a.mine != mine;
            a.mine = mine;
            a.active = active;
            if let Some(inbox) = inbox {
                a.approver |= !inbox.is_empty();
                changed |= a.inbox != inbox;
                a.inbox = inbox;
            }
            if approver_server.is_some() && a.approver_server != approver_server {
                a.approver_server = approver_server;
                changed = true;
            }
            (changed, grants_changed)
        };
        if changed {
            self.inner.events.publish(CoreEvent::TeamAccessChanged);
        }
        Ok(grants_changed)
    }

    /// After a grant started or ended: a fresh catalog and a certificate
    /// with (or without) the granted label, at once.
    async fn follow_grants(&self) {
        if let Err(e) = self.sync_with(true).await {
            tracing::info!(
                code = e.code(),
                "catalog and certificate not refreshed after a grant change"
            );
        }
        self.publish_status().await;
    }

    /// An own request as the server answered it after a change made here.
    async fn merge_own(&self, request: &p2::AccessRequest) {
        let grants_changed = {
            let mut a = lock(&self.inner.access);
            match a.mine.iter_mut().find(|r| r.id == request.id) {
                Some(r) => *r = request.clone(),
                None => a.mine.insert(0, request.clone()),
            }
            a.supported = Some(true);
            let active = active_grants(&a.mine, now_secs());
            let changed = active != a.active;
            a.active = active;
            changed
        };
        self.inner.events.publish(CoreEvent::TeamAccessChanged);
        if grants_changed {
            self.follow_grants().await;
        } else {
            self.publish_status().await;
        }
    }

    /// What the member may ask for (just-in-time policies they match).
    pub async fn access_requestable(&self) -> CoreResult<Vec<p2::RequestableAccess>> {
        let (_, token, client) = self.session_client().await?;
        match self.seen(client.access_requestable(&token).await).await {
            Err(TeamError::NotFound(_)) => {
                lock(&self.inner.access).supported = Some(false);
                Err(Self::access_unsupported())
            }
            other => Ok(other?),
        }
    }

    /// The member's own requests, newest first, fresh from the Team Server.
    /// A grant that started or ended meanwhile is followed at once.
    pub async fn access_requests(&self) -> CoreResult<Vec<p2::AccessRequest>> {
        let (space, token, client) = self.session_client().await?;
        let inbox = self.can_approve(&space);
        let grants_changed = self.poll_access(&client, &token, inbox).await?;
        if lock(&self.inner.access).supported == Some(false) {
            return Err(Self::access_unsupported());
        }
        if grants_changed {
            self.follow_grants().await;
        } else {
            self.publish_if_changed().await;
        }
        Ok(lock(&self.inner.access).mine.clone())
    }

    /// Asks for access: exactly one of `environment` and `group_id`, how
    /// long (5 minutes … the policy's maximum) and why.
    pub async fn access_request(
        &self,
        input: p2::AccessRequestInput,
    ) -> CoreResult<p2::AccessRequest> {
        if input.environment.is_some() == input.group_id.is_some() {
            return Err(CoreError::invalid(
                "environment",
                "ask for exactly one environment or one group",
            ));
        }
        let reason = input.reason.trim();
        if reason.is_empty() || reason.chars().count() > 500 {
            return Err(CoreError::invalid("reason", "say why, in 1–500 characters"));
        }
        if input.group_id.as_deref().is_some_and(|g| g.len() > 128) {
            return Err(CoreError::invalid("groupId", "too long"));
        }
        let input = p2::AccessRequestInput {
            reason: reason.to_owned(),
            ..input
        };
        let (_, token, client) = self.session_client().await?;
        let created = match self
            .seen(client.access_request_create(&token, &input).await)
            .await
        {
            Err(TeamError::NotFound(_)) if lock(&self.inner.access).supported == Some(false) => {
                return Err(Self::access_unsupported());
            }
            other => other?,
        };
        tracing::info!("access requested");
        self.merge_own(&created).await;
        Ok(created)
    }

    /// Withdraws an own request that is still pending.
    pub async fn access_cancel(&self, id: &str) -> CoreResult<p2::AccessRequest> {
        let (_, token, client) = self.session_client().await?;
        let cancelled = self
            .seen(client.access_request_cancel(&token, id).await)
            .await?;
        self.merge_own(&cancelled).await;
        Ok(cancelled)
    }

    /// Pending requests of others that this member may decide, newest first.
    pub async fn access_inbox(&self) -> CoreResult<Vec<p2::AccessRequest>> {
        let (_, token, client) = self.session_client().await?;
        let grants_changed = self.poll_access(&client, &token, true).await?;
        if lock(&self.inner.access).supported == Some(false) {
            return Err(Self::access_unsupported());
        }
        if grants_changed {
            self.follow_grants().await;
        } else {
            self.publish_if_changed().await;
        }
        Ok(lock(&self.inner.access).inbox.clone())
    }

    /// Approves or denies a request awaiting this member. The Team Server
    /// decides who may (never the requester).
    pub async fn access_decide(
        &self,
        id: &str,
        approve: bool,
        comment: String,
    ) -> CoreResult<p2::AccessRequest> {
        let comment = comment.trim().to_owned();
        if comment.chars().count() > 500 {
            return Err(CoreError::invalid("comment", "at most 500 characters"));
        }
        let (_, token, client) = self.session_client().await?;
        let decided = self
            .seen(
                client
                    .access_request_decide(&token, id, &p2::AccessDecision { approve, comment })
                    .await,
            )
            .await?;
        tracing::info!(approve, "access request decided");
        {
            let mut a = lock(&self.inner.access);
            a.inbox.retain(|r| r.id != decided.id);
        }
        self.inner.events.publish(CoreEvent::TeamAccessChanged);
        self.publish_status().await;
        Ok(decided)
    }

    /// Phase 3: running grants of others this member may end early (they
    /// approve under the policy), newest first.
    pub async fn access_granted(&self) -> CoreResult<Vec<p2::AccessRequest>> {
        let (_, token, client) = self.session_client().await?;
        match self
            .seen(client.access_requests(&token, AccessScope::Granted).await)
            .await
        {
            Ok(list) => Ok(list),
            // An older Team Server answers `400` for the unknown scope.
            Err(TeamError::NotFound(_) | TeamError::Invalid(_)) => Err(Self::end_unsupported()),
            Err(e) => Err(e.into()),
        }
    }

    /// Phase 3: ends somebody's running grant early. The Team Server decides
    /// who may (an approver of the policy, an admin; never the requester).
    pub async fn access_end_grant(
        &self,
        id: &str,
        comment: String,
    ) -> CoreResult<p2::AccessRequest> {
        let comment = comment.trim().to_owned();
        if comment.chars().count() > 500 || comment.chars().any(|c| c.is_control()) {
            return Err(CoreError::invalid(
                "comment",
                "at most 500 characters without control characters",
            ));
        }
        let (_, token, client) = self.session_client().await?;
        let ended = match self
            .seen(
                client
                    .access_request_end(&token, id, &p2::CommentRequest { comment })
                    .await,
            )
            .await
        {
            // Phase 2 server: the route does not exist (an unknown request
            // id is `404` too, but then the server also lacks capabilities).
            Err(TeamError::NotFound(m)) if lock(&self.inner.access).approver_server.is_none() => {
                tracing::info!(message = %m, "ending a grant is not offered");
                return Err(Self::end_unsupported());
            }
            other => other?,
        };
        tracing::info!("access grant ended early");
        self.inner.events.publish(CoreEvent::TeamAccessChanged);
        self.publish_status().await;
        Ok(ended)
    }

    // ---- phase 3: «Подготовить сервер» (admin, owner) ------------------------------

    /// Refuses unless this member manages the space (the Team Server checks
    /// again; this only spares a round trip and gives a clear error).
    pub(crate) async fn require_admin(&self) -> CoreResult<()> {
        let space = self.signed_in_space().await?;
        if matches!(
            unwire::<proto::Role>(&space.member_role),
            Some(proto::Role::Owner | proto::Role::Admin)
        ) {
            Ok(())
        } else {
            Err(err(
                "team.forbidden",
                "only an owner or an administrator of the space prepares servers",
            ))
        }
    }

    /// Every server of the space, as an administrator sees it.
    pub async fn admin_servers(&self) -> CoreResult<Vec<proto::TeamServer>> {
        self.require_admin().await?;
        let (_, token, client) = self.session_client().await?;
        Ok(self.seen(client.admin_servers(&token).await).await?)
    }

    /// What a server without the agent needs to accept team certificates
    /// (public material only).
    pub(crate) async fn prepare_material(
        &self,
        server_id: &str,
    ) -> CoreResult<proto::phase3_client::ServerPreparation> {
        self.require_admin().await?;
        let (_, token, client) = self.session_client().await?;
        match self
            .seen(client.server_preparation(&token, server_id).await)
            .await
        {
            Ok(p) => Ok(p),
            Err(TeamError::Conflict(_)) => Err(err(
                "team.prepare_agent_present",
                "this server has an agent: the agent prepares and maintains it by itself",
            )),
            Err(TeamError::NotFound(_)) => Err(err(
                "team.prepare_unsupported",
                "no such server in the space, or this Team Server is older than server preparation",
            )),
            Err(e) => Err(e.into()),
        }
    }

    /// Has the space's host CA sign the host key of a server without the
    /// agent (30 days, for the catalog's address).
    pub(crate) async fn sign_host_key(
        &self,
        server_id: &str,
        host_public_key: &str,
    ) -> CoreResult<proto::gateway::HostCertificateIssued> {
        self.require_admin().await?;
        let (_, token, client) = self.session_client().await?;
        let req = proto::gateway::HostCertificateRequest {
            host_public_key: host_public_key.to_owned(),
        };
        Ok(self
            .seen(client.host_certificate(&token, server_id, &req).await)
            .await?)
    }

    /// The catalog entry of `server_id` as this member sees it, if any.
    pub(crate) async fn catalog_entry(
        &self,
        server_id: &str,
    ) -> CoreResult<Option<proto::AccessibleServer>> {
        match self.catalog_server(server_id).await {
            Ok(r) => Ok(Some(accessible_of(r))),
            Err(e) if e.code() == "team.server_not_found" => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn end_unsupported() -> CoreError {
        err(
            "team.end_grant_unsupported",
            "this Team Server does not let approvers end a grant early",
        )
    }

    /// Whether the background should look at access requests now: an own
    /// request is pending or a grant is in force (every 30 s), or the member
    /// approves (every 60 s); or a grant in force has just run out.
    fn access_due(&self, can_approve: bool) -> bool {
        let a = lock(&self.inner.access);
        if a.supported == Some(false) {
            return false;
        }
        if active_grants(&a.mine, now_secs()) != a.active {
            return true;
        }
        let own_open = !a.active.is_empty()
            || a.mine
                .iter()
                .any(|r| r.status == p2::AccessRequestStatus::Pending);
        let base = *lock(&self.inner.access_poll);
        let every = if own_open {
            base
        } else if can_approve {
            base.saturating_mul(INBOX_POLL_FACTOR)
        } else {
            return false;
        };
        a.last_poll.is_none_or(|t| t.elapsed() >= every)
    }

    // ---- «Управление командой» ------------------------------------------------------

    /// Where to send the browser for the web admin: with a one-time pass
    /// when the member's role has a console and the space allows it, else
    /// the console's plain address (its sign-in page). Fails only when there
    /// is no space, or the Team Server cannot be asked.
    pub async fn admin_link(&self) -> CoreResult<TeamAdminLink> {
        let space = self.db(|s| s.team_space()).await?.ok_or_else(|| {
            err(
                "team.not_signed_in",
                "this Jafari Terminal is not signed in to a team space",
            )
        })?;
        let plain = |reason: &str| TeamAdminLink {
            url: SecretString::new(space.server_url.clone()),
            opened: TeamAdminOpened {
                signed_in: false,
                reason: Some(reason.to_owned()),
            },
        };
        if !space.signed_in {
            return Ok(plain("team.signed_out"));
        }
        let console = matches!(
            unwire::<proto::Role>(&space.member_role),
            Some(proto::Role::Owner | proto::Role::Admin | proto::Role::Auditor)
        );
        if !console {
            return Ok(plain("team.forbidden"));
        }
        let token = match self.token().await {
            Ok(t) => t,
            Err(_) => return Ok(plain("team.signed_out")),
        };
        let client = self.client_for(&space.server_url)?;
        match self.seen(client.handoff_ticket(&token).await).await {
            Ok(ticket) => {
                let redeem = url::Url::parse(&ticket.url).ok().is_some_and(|u| {
                    u.path() == proto::handoff::routes::HANDOFF_REDEEM
                        && u.query_pairs()
                            .any(|(k, _)| k == proto::handoff::TICKET_PARAM)
                });
                if !client::browser_url_allowed(&ticket.url) || !redeem {
                    return Err(TeamError::Protocol(
                        "the console pass is not an acceptable address".into(),
                    )
                    .into());
                }
                tracing::info!("team console opened with a one-time pass");
                Ok(TeamAdminLink {
                    url: SecretString::new(ticket.url),
                    opened: TeamAdminOpened {
                        signed_in: true,
                        reason: None,
                    },
                })
            }
            Err(TeamError::HandoffDisabled) => Ok(plain("team.handoff_disabled")),
            Err(TeamError::Forbidden(_)) => Ok(plain("team.forbidden")),
            // A Team Server older than the hand-off.
            Err(TeamError::NotFound(_)) => Ok(plain("team.handoff_unsupported")),
            Err(TeamError::Unauthorized | TeamError::DeviceMismatch) => {
                Ok(plain("team.signed_out"))
            }
            Err(e) => Err(e.into()),
        }
    }

    // ---- background ---------------------------------------------------------------

    /// One round of what is due: sync, certificate renewal, event delivery,
    /// presence. Does nothing — and contacts nobody — in personal mode.
    pub async fn tick(&self) {
        let space = match self.db(|s| s.team_space()).await {
            Ok(Some(space)) if space.signed_in => space,
            _ => {
                self.publish_if_changed().await;
                return;
            }
        };

        let pending = space.device_status != wire(&proto::DeviceStatus::Active);
        let every = if pending {
            PENDING_SYNC_INTERVAL
        } else {
            SYNC_INTERVAL
        };
        let sync_due = lock(&self.inner.last_sync_try).is_none_or(|t| t.elapsed() >= every);
        if sync_due {
            let _ = self.sync().await;
        } else if self.access_due(self.can_approve(&space))
            && let Ok(token) = self.token().await
            && let Ok(client) = self.client_for(&space.server_url)
        {
            // An approval (or the end of a grant) is followed without a
            // manual step: new catalog, new certificate.
            match self
                .poll_access(&client, &token, self.can_approve(&space))
                .await
            {
                Ok(true) => self.follow_grants().await,
                Ok(false) => {}
                Err(e) => tracing::debug!(code = e.code(), "access requests not refreshed"),
            }
        }
        if !sync_due && !pending {
            // Renewal ahead of expiry, unnoticed by the user.
            let due = space
                .certificate
                .as_deref()
                .and_then(|c| serde_json::from_str::<CertMeta>(c).ok())
                .is_none_or(|m| now_secs() >= m.renew_after);
            if due && let Err(e) = self.ensure_certificate(false).await {
                self.set_last_error(Some(&e)).await;
            }
        }

        if self.db(|s| s.team_outbox_len()).await.unwrap_or(0) > 0 {
            let _ = self.flush_outbox().await;
        }

        let open = !lock(&self.inner.sessions).is_empty();
        let heartbeat_due =
            lock(&self.inner.last_presence).is_none_or(|t| t.elapsed() >= PRESENCE_INTERVAL);
        if self.inner.presence_dirty.load(Ordering::SeqCst) || (open && heartbeat_due) {
            let _ = self.send_presence().await;
        }

        self.publish_if_changed().await;
    }

    /// Starts the background task (idempotent). Safe to call in personal
    /// mode: the task then only looks at the local database.
    pub fn start_background(&self) {
        let mut slot = lock(&self.inner.background);
        if slot.as_ref().is_some_and(|t| !t.is_finished()) {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let weak: Weak<Inner> = Arc::downgrade(&self.inner);
        *slot = Some(runtime.spawn(async move {
            loop {
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                let service = TeamService { inner };
                service.tick().await;
                // A shorter access poll (tests, the end-to-end run) is not
                // held back by the regular round.
                let every = TICK.min(*lock(&service.inner.access_poll));
                tokio::select! {
                    () = tokio::time::sleep(every) => {}
                    () = service.inner.wake.notified() => {
                        // Let a burst of events gather into one request.
                        tokio::time::sleep(Duration::from_millis(300)).await;
                    }
                }
            }
        }));
    }

    // ---- sign-out -------------------------------------------------------------------

    /// Signs out of the space: tells the server (best effort), then removes
    /// the device key, the session token, the certificate, the cached
    /// catalog, the trust and the outbox. Personal data is not touched.
    /// The caller closes the team sessions first ([`crate::Core::team_logout`]).
    pub async fn logout(&self) -> CoreResult<TeamStatus> {
        self.login_cancel().await;
        let space = self.db(|s| s.team_space()).await?;
        // The keychain is shared by every data folder of this OS user: it is
        // touched only when this installation really belongs to a space.
        let had_space = space.is_some();
        if let Some(space) = space.filter(|s| s.signed_in)
            && let Ok(token) = self.token().await
            && let Ok(client) = self.client_for(&space.server_url)
        {
            // Whatever is still queued goes out first: the last
            // `session.close` belongs to the audit log.
            let goodbye = async {
                let _ = self.flush_outbox().await;
                if self.inner.presence_dirty.load(Ordering::SeqCst) {
                    let _ = self.send_presence().await;
                }
                let _ = client.logout(&token).await;
            };
            let _ = tokio::time::timeout(Duration::from_secs(10), goodbye).await;
        }
        lock(&self.inner.sessions).clear();
        *lock(&self.inner.access) = AccessSnapshot::default();
        self.inner.presence_dirty.store(false, Ordering::SeqCst);
        *lock(&self.inner.online) = None;
        *lock(&self.inner.last_sync_try) = None;
        *lock(&self.inner.last_presence) = None;

        // Both stores are wiped even if one fails; the failure is reported.
        let keychain = match self.secrets() {
            Ok(_) if had_space => self.sec(|s| s.wipe()).await,
            Ok(_) => Ok(()),
            // No keychain here: nothing of a team could have been stored.
            Err(_) => Ok(()),
        };
        self.db(|s| s.team_wipe()).await?;
        tracing::info!("signed out of the team space");
        self.publish_status().await;
        self.inner.events.publish(CoreEvent::TeamCatalogChanged);
        keychain?;
        self.status().await
    }
}

fn error_json(code: &str, message: &str) -> Option<String> {
    serde_json::to_string(&ErrorPayload {
        code: code.to_owned(),
        message: message.chars().take(300).collect(),
        details: None,
    })
    .ok()
}

fn apply_me(space: &mut TeamSpace, me: &proto::Me) {
    space.member_id = me.member.id.clone();
    space.member_login = me.member.login.clone();
    space.member_email = me.member.email.clone();
    space.member_name = me.member.display_name.clone();
    space.member_role = wire(&me.member.role);
    space.session_id = me.session_id.clone();
    space.session_expires_at = me.session_expires_at;
    space.personal_servers_allowed = me.personal_servers_allowed;
}

/// Two OpenSSH public key lines name the same key (comments aside).
fn same_key(a: &str, b: &str) -> bool {
    let core = |s: &str| {
        let mut parts = s.split_whitespace();
        (
            parts.next().map(str::to_owned),
            parts.next().map(str::to_owned),
        )
    };
    let (a, b) = (core(a), core(b));
    a.1.is_some() && a == b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_lines_compare_without_comments() {
        assert!(same_key("ssh-ed25519 AAAA alice", "ssh-ed25519 AAAA"));
        assert!(!same_key("ssh-ed25519 AAAA", "ssh-ed25519 BBBB"));
        assert!(!same_key("", ""));
    }

    #[test]
    fn environments_map_to_the_server_tools() {
        let record = |env: &str| TeamServerRecord {
            id: "s".into(),
            name: "n".into(),
            host: "h".into(),
            port: 22,
            environment: env.into(),
            group: None,
            os_users: vec![],
            notes: String::new(),
            gateway: String::new(),
        };
        use jafari_storage::Environment as E;
        assert_eq!(environment_of(&record("production")), E::Production);
        assert_eq!(environment_of(&record("staging")), E::Staging);
        assert_eq!(environment_of(&record("development")), E::Development);
        assert_eq!(environment_of(&record("testing")), E::Test);
        assert_eq!(environment_of(&record("moon")), E::None);
        assert_eq!(wire(&proto::Environment::Testing), "testing");
        assert_eq!(wire(&proto::DeviceStatus::Active), "active");
    }

    #[test]
    fn a_suffixed_device_name_fits_the_server_limit() {
        let long = "a".repeat(32);
        let name = suffixed_device_name(&long);
        assert_eq!(name.len(), 32);
        assert!(name.starts_with(&"a".repeat(27)) && name.as_bytes()[27] == b'-');
        assert_eq!(suffixed_device_name("laptop").len(), "laptop-".len() + 4);
        assert!(!suffixed_device_name("abcdefghijklmnopqrstuvwxyz-xyz").contains("--"));
    }

    #[test]
    fn device_names_are_key_id_safe() {
        let name = device_name();
        assert!(!name.is_empty() && name.len() <= 32);
        assert!(
            name.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        );
    }
}
