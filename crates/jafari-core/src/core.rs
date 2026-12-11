//! The application core object: owns storage, the event bus and live streams.

use std::sync::Arc;

use jafari_security::{KdfParams, SecretStatus, SecretStore, SecretString};
use jafari_ssh::known_hosts::ImportStats;
use jafari_storage::{
    ConnectionGroup, GroupInput, KnownHost, Settings, SshProfile, SshProfileInput, Storage,
    Workspace, WorkspaceLayout,
};
use serde::Serialize;
use ts_rs::TS;

use crate::bench::{self, BenchReport, BenchRequest, FrameSink};
use crate::events::{CoreEvent, EventBus};
use crate::files::{Files, SharedFiles};
use crate::flow::StreamRegistry;
use crate::hostkeys::{HostKeys, presented};
use crate::session::{Ctx, SessionManager};
use crate::{CoreError, CoreResult, Paths};

/// Static facts about this build and installation (shown in Diagnostics).
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub debug_build: bool,
    pub data_dir: String,
    pub log_dir: String,
    pub database: String,
    pub schema_version: u32,
    pub sqlite_version: String,
    /// The UI should avoid GPU-heavy rendering ([`crate::platform`]).
    pub software_gl: bool,
    /// Portable Mode (data next to the executable, vault only).
    pub portable: bool,
}

/// Options for opening the core.
#[derive(Clone, Copy, Debug)]
pub struct CoreOptions {
    /// Use the OS keychain when available (tests turn it off).
    pub use_keychain: bool,
    pub vault_kdf: KdfParams,
    /// Mark history rows still "connected" as ended (a crash left them).
    /// Only the Desktop does this: for the CLI they may be live sessions.
    pub recover_history: bool,
    /// Tests only: keep the team device key in process memory instead of
    /// the OS keychain (there is none on CI). Never set by the applications.
    pub team_keys_in_memory: bool,
}

impl Default for CoreOptions {
    fn default() -> Self {
        Self {
            use_keychain: std::env::var_os("JAFARI_TERMINAL_NO_KEYCHAIN").is_none(),
            vault_kdf: KdfParams::default(),
            recover_history: true,
            team_keys_in_memory: false,
        }
    }
}

impl CoreOptions {
    /// Defaults for a data location: Portable Mode never touches the OS
    /// keychain — secrets go only to the vault next to the data (T23).
    pub fn for_paths(paths: &Paths) -> Self {
        let mut o = Self::default();
        if paths.portable {
            o.use_keychain = false;
        }
        o
    }
}

#[derive(Debug)]
pub struct Core {
    paths: Paths,
    storage: Storage,
    events: EventBus,
    streams: StreamRegistry,
    sessions: SessionManager,
    secrets: Arc<SecretStore>,
    host_keys: HostKeys,
    files: SharedFiles,
    tunnels: crate::tunnels::TunnelManager,
    remote: crate::remote::RemoteEngine,
    // ── s7c: automation (runbooks) ──
    automation: crate::remote::automation::AutomationState,
    // ── end s7c ──
    team: crate::team::TeamService,
}

impl Core {
    /// Opens the database under `paths` (creating directories as needed).
    pub fn open(paths: Paths) -> CoreResult<Arc<Self>> {
        let options = CoreOptions::for_paths(&paths);
        Self::open_with(paths, options)
    }

    pub fn open_with(paths: Paths, options: CoreOptions) -> CoreResult<Arc<Self>> {
        paths.ensure()?;
        let (storage, report) = Storage::open(&paths.database())?;
        // Rows left "connected" by a crash are closed.
        if options.recover_history {
            let _ = storage.history_close_dangling();
        }
        tracing::info!(
            db = %paths.database().display(),
            schema = report.schema_version,
            "core opened"
        );
        Ok(Arc::new(Self::with_storage(paths, storage, options)))
    }

    /// Core over an existing storage handle (tests, in-memory diagnostics).
    pub fn with_storage(paths: Paths, storage: Storage, options: CoreOptions) -> Self {
        let events = EventBus::new();
        let streams = StreamRegistry::default();
        let secrets = Arc::new(SecretStore::with_kdf(
            paths.data_dir.join("vault.json"),
            options.use_keychain,
            options.vault_kdf,
        ));
        let host_keys = HostKeys::default();
        let team = crate::team::TeamService::new(
            storage.clone(),
            events.clone(),
            options.use_keychain,
            options.team_keys_in_memory,
        );
        let ctx = Ctx {
            team: team.clone(),
            events: events.clone(),
            streams: streams.clone(),
            storage: storage.clone(),
            secrets: secrets.clone(),
            host_keys: host_keys.clone(),
            log_dir: paths.data_dir.join("session-logs"),
        };
        let tunnels = crate::tunnels::TunnelManager::new(ctx.clone());
        let sessions = SessionManager::new(ctx);
        let remote = crate::remote::RemoteEngine::new(
            crate::remote::ops::OperationQueue::new(events.clone()),
            crate::remote::audit::AuditLog::new(paths.data_dir.join("audit").join("audit.log"))
                .with_team(team.clone()),
            storage.clone(),
        );
        let files = Arc::new(Files::new(
            events.clone(),
            Some(paths.data_dir.join("backups").join("editor")),
        ));
        Self {
            team,
            remote,
            // ── s7c: automation ──
            automation: Default::default(),
            // ── end s7c ──
            paths,
            storage,
            sessions,
            files,
            tunnels,
            events,
            streams,
            secrets,
            host_keys,
        }
    }

    pub fn events(&self) -> &EventBus {
        &self.events
    }

    pub fn streams(&self) -> &StreamRegistry {
        &self.streams
    }

    pub fn sessions(&self) -> &SessionManager {
        &self.sessions
    }

    /// SFTP browsers, the local side and the transfer queue.
    pub fn files(&self) -> &Files {
        &self.files
    }

    pub async fn sftp_open(&self, session_id: &str) -> CoreResult<crate::files::SftpBrowser> {
        self.files.open(&self.sessions, session_id).await
    }

    pub async fn sftp_reopen(&self, browser: &str) -> CoreResult<crate::files::SftpBrowser> {
        self.files.reopen(&self.sessions, browser).await
    }

    /// Host metrics of a connected SSH session (`crate::hostprobe`).
    pub async fn host_probe(
        &self,
        session_id: &str,
        kind: &str,
    ) -> CoreResult<crate::hostprobe::HostProbe> {
        crate::hostprobe::run(&self.sessions, session_id, kind).await
    }

    /// Server tools' engine (ТЗ §24): capabilities, operations, audit.
    pub fn remote(&self) -> &crate::remote::RemoteEngine {
        &self.remote
    }

    // ── s7c: automation (runbooks) ──
    /// Runbook plans and runs in progress (ADR-0032).
    pub(crate) fn automation(&self) -> &crate::remote::automation::AutomationState {
        &self.automation
    }
    // ── end s7c ──

    /// What the server behind SSH session `session_id` can do (cached per
    /// connection; `refresh` probes again).
    pub async fn server_capabilities(
        &self,
        session_id: &str,
        refresh: bool,
    ) -> CoreResult<crate::remote::capabilities::ServerCapabilities> {
        Ok((*self
            .remote
            .capabilities(&self.sessions, session_id, refresh)
            .await?)
            .clone())
    }

    /// One Overview poll of the server (ТЗ §4).
    pub async fn server_metrics(
        &self,
        session_id: &str,
    ) -> CoreResult<crate::remote::metrics::MetricsSample> {
        self.remote.metrics(&self.sessions, session_id).await
    }

    /// Mounts, users, services and containers of the server (ТЗ §4).
    pub async fn server_inventory(
        &self,
        session_id: &str,
    ) -> CoreResult<crate::remote::metrics::ServerInventory> {
        self.remote.inventory(&self.sessions, session_id).await
    }

    pub fn operations(&self) -> Vec<crate::remote::ops::OperationInfo> {
        self.remote.operations().list()
    }

    pub fn cancel_operation(&self, id: &str) -> CoreResult<()> {
        self.remote.operations().cancel(id)
    }

    pub async fn audit_recent(
        &self,
        limit: usize,
    ) -> CoreResult<Vec<crate::remote::audit::AuditEntry>> {
        self.remote.audit().recent(limit.clamp(1, 1000)).await
    }

    // ── st6b: git/db (also st4a: net/http) ──
    /// The secret store, for modules that keep their own secrets under their
    /// own key prefix (database passwords, CI tokens, HTTP client auth).
    pub(crate) fn secret_store(&self) -> Arc<SecretStore> {
        self.secrets.clone()
    }
    // ── end st6b ──

    // ---- team mode ---------------------------------------------------------

    /// The team client (docs/teams/ARCHITECTURE.md §0). Idle in personal mode.
    pub fn team(&self) -> &crate::team::TeamService {
        &self.team
    }

    /// Opens a terminal on a server of the team catalog as `os_user`: the
    /// same session engine as a profile connect, with the team certificate
    /// and host-certificate trust.
    pub async fn team_connect(
        &self,
        server_id: String,
        os_user: String,
        cols: u16,
        rows: u16,
        sink: Box<dyn crate::flow::FrameSink>,
    ) -> CoreResult<crate::SessionInfo> {
        self.team_connect_via(
            server_id,
            os_user,
            crate::team::TeamVia::Auto,
            cols,
            rows,
            sink,
        )
        .await
    }

    /// [`Self::team_connect`] with the way in picked (phase 3): directly or
    /// through the team's gateway. A gateway-only server is never dialled
    /// directly, whatever `via` says (`team.gateway_only`).
    pub async fn team_connect_via(
        &self,
        server_id: String,
        os_user: String,
        via: crate::team::TeamVia,
        cols: u16,
        rows: u16,
        sink: Box<dyn crate::flow::FrameSink>,
    ) -> CoreResult<crate::SessionInfo> {
        self.sessions
            .open_team(
                crate::session::TeamSpawn {
                    server_id,
                    os_user,
                    cols,
                    rows,
                    via,
                },
                sink,
            )
            .await
    }

    /// Signs out of the team space: closes the sessions of team servers,
    /// then removes the device key, the certificate, the session and the
    /// cached catalog. Personal profiles and sessions are not touched.
    pub async fn team_logout(&self) -> CoreResult<crate::team::TeamStatus> {
        for s in self.sessions.list() {
            if matches!(
                &s.kind,
                crate::SessionKind::Ssh {
                    team_server_id: Some(_),
                    ..
                }
            ) {
                let _ = self.sessions.close(&s.id).await;
            }
        }
        self.team.logout().await
    }

    pub fn paths(&self) -> &Paths {
        &self.paths
    }

    pub(crate) fn storage(&self) -> &Storage {
        &self.storage
    }

    /// Runs blocking storage work off the async workers (ADR-0005).
    async fn db<T, F>(&self, f: F) -> CoreResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&Storage) -> jafari_storage::StorageResult<T> + Send + 'static,
    {
        let storage = self.storage.clone();
        Ok(tokio::task::spawn_blocking(move || f(&storage)).await??)
    }

    pub async fn app_info(&self) -> CoreResult<AppInfo> {
        let schema_version = self.db(|s| s.schema_version()).await?;
        Ok(AppInfo {
            name: "Jafari Terminal".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            debug_build: cfg!(debug_assertions),
            data_dir: self.paths.data_dir.display().to_string(),
            log_dir: self.paths.log_dir.display().to_string(),
            database: self
                .storage
                .path()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| ":memory:".into()),
            schema_version,
            sqlite_version: Storage::sqlite_version().into(),
            software_gl: crate::platform::software_gl_likely(),
            portable: self.paths.portable,
        })
    }

    // ---- settings ----------------------------------------------------------

    pub async fn settings(&self) -> CoreResult<Settings> {
        self.db(|s| s.load_settings()).await
    }

    pub async fn save_settings(&self, settings: Settings) -> CoreResult<Settings> {
        let saved = self.db(move |s| s.save_settings(&settings)).await?;
        self.events.publish(CoreEvent::SettingsChanged);
        Ok(saved)
    }

    // ---- connection groups -------------------------------------------------

    pub async fn list_groups(&self) -> CoreResult<Vec<ConnectionGroup>> {
        self.db(|s| s.list_groups()).await
    }

    pub async fn create_group(&self, input: GroupInput) -> CoreResult<ConnectionGroup> {
        let g = self.db(move |s| s.create_group(input)).await?;
        self.events.publish(CoreEvent::GroupsChanged);
        Ok(g)
    }

    pub async fn update_group(&self, id: String, input: GroupInput) -> CoreResult<ConnectionGroup> {
        let g = self.db(move |s| s.update_group(&id, input)).await?;
        self.events.publish(CoreEvent::GroupsChanged);
        Ok(g)
    }

    pub async fn delete_group(&self, id: String) -> CoreResult<()> {
        self.db(move |s| s.delete_group(&id)).await?;
        self.events.publish(CoreEvent::GroupsChanged);
        Ok(())
    }

    pub async fn reorder_groups(&self, ids: Vec<String>) -> CoreResult<Vec<ConnectionGroup>> {
        let groups = self.db(move |s| s.reorder_groups(&ids)).await?;
        self.events.publish(CoreEvent::GroupsChanged);
        Ok(groups)
    }

    // ---- SSH profiles ------------------------------------------------------

    pub async fn list_profiles(&self) -> CoreResult<Vec<SshProfile>> {
        self.db(|s| s.list_profiles()).await
    }

    pub async fn create_profile(&self, input: SshProfileInput) -> CoreResult<SshProfile> {
        let p = self.db(move |s| s.create_profile(input)).await?;
        self.events.publish(CoreEvent::ProfilesChanged);
        Ok(p)
    }

    pub async fn update_profile(
        &self,
        id: String,
        input: SshProfileInput,
    ) -> CoreResult<SshProfile> {
        let p = self.db(move |s| s.update_profile(&id, input)).await?;
        self.events.publish(CoreEvent::ProfilesChanged);
        Ok(p)
    }

    /// Deletes the profile and its saved password.
    pub async fn delete_profile(&self, id: String) -> CoreResult<()> {
        let key = crate::session::secret_key_for(&id);
        let secrets = self.secrets.clone();
        // Its tunnels go with it (ON DELETE CASCADE): stop the running ones
        // first, or they would keep their port and SSH connection unseen.
        let pid = id.clone();
        let tunnels: Vec<String> = self
            .db(move |s| s.list_tunnels())
            .await?
            .into_iter()
            .filter(|t| t.profile_id == pid)
            .map(|t| t.id)
            .collect();
        for t in &tunnels {
            self.tunnels.stop(t).await?;
        }
        self.db(move |s| s.delete_profile(&id)).await?;
        // Best effort: a locked vault keeps the orphan entry until unlocked.
        let _ = tokio::task::spawn_blocking(move || secrets.delete(&key)).await;
        self.events.publish(CoreEvent::ProfilesChanged);
        if !tunnels.is_empty() {
            self.events.publish(CoreEvent::TunnelsChanged);
        }
        Ok(())
    }

    pub async fn set_favorite(&self, id: String, favorite: bool) -> CoreResult<SshProfile> {
        let p = self
            .db(move |s| s.set_profile_favorite(&id, favorite))
            .await?;
        self.events.publish(CoreEvent::ProfilesChanged);
        Ok(p)
    }

    /// Removes a saved password ("forget password").
    pub async fn forget_password(&self, id: String) -> CoreResult<()> {
        let key = crate::session::secret_key_for(&id);
        let secrets = self.secrets.clone();
        tokio::task::spawn_blocking(move || secrets.delete(&key))
            .await?
            .map_err(security_error)?;
        self.db(move |s| s.set_password_saved(&id, false)).await?;
        self.events.publish(CoreEvent::ProfilesChanged);
        Ok(())
    }

    // ---- workspaces --------------------------------------------------------

    pub async fn list_workspaces(&self) -> CoreResult<Vec<Workspace>> {
        self.db(|s| s.list_workspaces()).await
    }

    pub async fn save_workspace(
        &self,
        name: String,
        layout: WorkspaceLayout,
        auto_connect: bool,
    ) -> CoreResult<Workspace> {
        let w = self
            .db(move |s| s.save_workspace(&name, &layout, auto_connect))
            .await?;
        self.events.publish(CoreEvent::WorkspacesChanged);
        Ok(w)
    }

    /// Returns a workspace to open and records that it was opened.
    pub async fn open_workspace(&self, id: String) -> CoreResult<Workspace> {
        self.db(move |s| {
            s.touch_workspace_opened(&id)?;
            s.get_workspace(&id)
        })
        .await
    }

    pub async fn delete_workspace(&self, id: String) -> CoreResult<()> {
        self.db(move |s| s.delete_workspace(&id)).await?;
        self.events.publish(CoreEvent::WorkspacesChanged);
        Ok(())
    }

    /// Saves the current tabs/panes; restored on the next start.
    pub async fn put_autosave(&self, layout: WorkspaceLayout) -> CoreResult<()> {
        self.db(move |s| s.put_autosave(&layout)).await
    }

    pub async fn get_autosave(&self) -> CoreResult<Option<Workspace>> {
        self.db(|s| s.get_autosave()).await
    }

    // ---- tunnels -----------------------------------------------------------

    pub fn tunnels(&self) -> &crate::tunnels::TunnelManager {
        &self.tunnels
    }

    pub async fn list_tunnels(&self) -> CoreResult<Vec<jafari_storage::TunnelProfile>> {
        self.db(|s| s.list_tunnels()).await
    }

    pub async fn create_tunnel(
        &self,
        input: jafari_storage::TunnelInput,
    ) -> CoreResult<jafari_storage::TunnelProfile> {
        let t = self.db(move |s| s.create_tunnel(input)).await?;
        self.events.publish(CoreEvent::TunnelsChanged);
        Ok(t)
    }

    /// Editing a running tunnel requires stopping it first.
    pub async fn update_tunnel(
        &self,
        id: String,
        input: jafari_storage::TunnelInput,
    ) -> CoreResult<jafari_storage::TunnelProfile> {
        if self.tunnels.status(&id).state != crate::tunnels::TunnelState::Stopped
            && self.tunnels.status(&id).state != crate::tunnels::TunnelState::Error
        {
            return Err(CoreError::Conflict(
                "stop the tunnel before editing it".into(),
            ));
        }
        let t = self.db(move |s| s.update_tunnel(&id, input)).await?;
        self.events.publish(CoreEvent::TunnelsChanged);
        Ok(t)
    }

    pub async fn delete_tunnel(&self, id: String) -> CoreResult<()> {
        self.tunnels.stop(&id).await?;
        self.db(move |s| s.delete_tunnel(&id)).await?;
        self.events.publish(CoreEvent::TunnelsChanged);
        Ok(())
    }

    // ---- snippets, history, session logs -------------------------------------

    pub async fn list_snippets(&self) -> CoreResult<Vec<jafari_storage::Snippet>> {
        self.db(|s| s.list_snippets()).await
    }

    pub async fn create_snippet(
        &self,
        input: jafari_storage::SnippetInput,
    ) -> CoreResult<jafari_storage::Snippet> {
        let s = self.db(move |s| s.create_snippet(input)).await?;
        self.events.publish(CoreEvent::SnippetsChanged);
        Ok(s)
    }

    pub async fn update_snippet(
        &self,
        id: String,
        input: jafari_storage::SnippetInput,
    ) -> CoreResult<jafari_storage::Snippet> {
        let s = self.db(move |s| s.update_snippet(&id, input)).await?;
        self.events.publish(CoreEvent::SnippetsChanged);
        Ok(s)
    }

    pub async fn delete_snippet(&self, id: String) -> CoreResult<()> {
        self.db(move |s| s.delete_snippet(&id)).await?;
        self.events.publish(CoreEvent::SnippetsChanged);
        Ok(())
    }

    /// Writes all snippets to `path` (JSON). Refuses to overwrite.
    pub async fn export_snippets(&self, path: std::path::PathBuf) -> CoreResult<usize> {
        if !path.is_absolute() {
            return Err(CoreError::invalid("path", "must be an absolute path"));
        }
        if path.exists() {
            return Err(CoreError::Conflict(format!(
                "{} already exists",
                path.display()
            )));
        }
        let (json, n) = self
            .db(|s| Ok((s.export_snippets()?, s.list_snippets()?.len())))
            .await?;
        tokio::fs::write(&path, json).await.map_err(|e| {
            CoreError::domain(
                "snippets.io",
                format!("cannot write {}: {e}", path.display()),
            )
        })?;
        Ok(n)
    }

    pub async fn import_snippets(&self, path: std::path::PathBuf) -> CoreResult<usize> {
        if !path.is_absolute() {
            return Err(CoreError::invalid("path", "must be an absolute path"));
        }
        let meta = tokio::fs::metadata(&path).await.map_err(|e| {
            CoreError::domain(
                "snippets.io",
                format!("cannot read {}: {e}", path.display()),
            )
        })?;
        if meta.len() > 8 * 1024 * 1024 {
            return Err(CoreError::invalid("path", "file too large"));
        }
        let json = tokio::fs::read_to_string(&path).await.map_err(|e| {
            CoreError::domain(
                "snippets.io",
                format!("cannot read {}: {e}", path.display()),
            )
        })?;
        let n = self.db(move |s| s.import_snippets(&json)).await?;
        self.events.publish(CoreEvent::SnippetsChanged);
        Ok(n)
    }

    pub async fn list_history(
        &self,
        limit: usize,
    ) -> CoreResult<Vec<jafari_storage::HistoryEntry>> {
        self.db(move |s| s.list_history(limit)).await
    }

    pub async fn clear_history(&self) -> CoreResult<()> {
        self.db(|s| s.clear_history()).await
    }

    pub fn session_logs(&self) -> Vec<crate::session::log::LogFileInfo> {
        crate::session::log::list(self.sessions.log_dir())
    }

    /// Copies a session log into `dest_dir` (user's export).
    pub async fn export_session_log(
        &self,
        name: &str,
        dest_dir: std::path::PathBuf,
    ) -> CoreResult<String> {
        let src = crate::session::log::resolve(self.sessions.log_dir(), name)?;
        if !dest_dir.is_absolute() || !dest_dir.is_dir() {
            return Err(CoreError::invalid(
                "destDir",
                "must be an existing absolute directory",
            ));
        }
        let dest = dest_dir.join(name);
        if dest.exists() {
            return Err(CoreError::Conflict(format!(
                "{} already exists",
                dest.display()
            )));
        }
        tokio::fs::copy(&src, &dest)
            .await
            .map_err(|e| CoreError::domain("logs.io", format!("cannot copy: {e}")))?;
        Ok(dest.display().to_string())
    }

    pub async fn delete_session_log(&self, name: &str) -> CoreResult<()> {
        let p = crate::session::log::resolve(self.sessions.log_dir(), name)?;
        tokio::fs::remove_file(p)
            .await
            .map_err(|e| CoreError::domain("logs.io", e.to_string()))
    }

    // ---- known hosts -------------------------------------------------------

    pub async fn list_known_hosts(&self) -> CoreResult<Vec<KnownHost>> {
        self.db(|s| s.list_known_hosts()).await
    }

    pub async fn delete_known_host(&self, id: String) -> CoreResult<()> {
        self.db(move |s| s.delete_known_host(&id)).await?;
        self.events.publish(CoreEvent::KnownHostsChanged);
        Ok(())
    }

    /// Trusts the key a server presented (by the token from the error details).
    pub async fn trust_host_key(&self, token: &str) -> CoreResult<KnownHost> {
        let problem = self.host_keys.take(token).ok_or_else(|| {
            CoreError::domain(
                "ssh.hostkey_token_expired",
                "the host key request expired; connect again",
            )
        })?;
        if matches!(
            problem.verification,
            jafari_ssh::Verification::Changed { .. }
        ) {
            // ADR-0003: a changed key is never accepted from the dialog.
            return Err(CoreError::domain(
                "ssh.hostkey_changed",
                "the host key changed: remove the old key in Known Hosts first",
            ));
        }
        let key = presented(&problem.key);
        let k = self
            .db(move |s| s.trust_host_key(&problem.host, problem.port, &key, "user"))
            .await?;
        self.events.publish(CoreEvent::KnownHostsChanged);
        Ok(k)
    }

    /// Imports an OpenSSH known_hosts file (default `~/.ssh/known_hosts`).
    pub async fn import_known_hosts(
        &self,
        path: Option<std::path::PathBuf>,
    ) -> CoreResult<ImportReport> {
        let path = match path {
            Some(p) => p,
            None => home_dir()
                .ok_or_else(|| CoreError::Internal("no home directory".into()))?
                .join(".ssh")
                .join("known_hosts"),
        };
        let text = tokio::fs::read_to_string(&path).await.map_err(|e| {
            CoreError::domain(
                "known_hosts.unreadable",
                format!("cannot read {}: {e}", path.display()),
            )
        })?;
        let (entries, stats) = jafari_ssh::known_hosts::parse(&text);
        let rows: Vec<_> = entries
            .iter()
            .map(|(h, p, k)| (h.clone(), *p, presented(k)))
            .collect();
        let (added, existing) = self.db(move |s| s.import_known_hosts(&rows)).await?;
        if added > 0 {
            self.events.publish(CoreEvent::KnownHostsChanged);
        }
        Ok(ImportReport {
            path: path.display().to_string(),
            added: added as u32,
            already_known: existing as u32,
            stats,
        })
    }

    /// Imports the hosts of an OpenSSH client config (default `~/.ssh/config`)
    /// as profiles. A host already saved (same name, or same address, port
    /// and user) or one the profile rules reject is skipped, not an error.
    pub async fn import_ssh_config(
        &self,
        path: Option<std::path::PathBuf>,
    ) -> CoreResult<crate::sshconfig::SshConfigImport> {
        let home = home_dir();
        let path = match path {
            Some(p) => p,
            None => home
                .clone()
                .ok_or_else(|| CoreError::Internal("no home directory".into()))?
                .join(".ssh")
                .join("config"),
        };
        let text = tokio::fs::read_to_string(&path).await.map_err(|e| {
            CoreError::domain(
                "ssh_config.unreadable",
                format!("cannot read {}: {e}", path.display()),
            )
        })?;
        let mut hosts = crate::sshconfig::parse(&text, home.as_deref());
        // Bastions first, so a `ProxyJump` alias defined later still links.
        hosts.sort_by_key(|h| h.proxy_jump.is_some());
        let me = std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .ok()
            .filter(|u| !u.trim().is_empty());
        let (added, skipped) = self
            .db(move |s| {
                let mut known = s.list_profiles()?;
                let (mut added, mut skipped) = (0u32, 0u32);
                for h in hosts {
                    let Some(user) = h.user.clone().or_else(|| me.clone()) else {
                        skipped += 1;
                        continue;
                    };
                    let saved = known.iter().any(|p| {
                        p.name.eq_ignore_ascii_case(&h.alias)
                            || (p.host.eq_ignore_ascii_case(&h.host)
                                && p.port == h.port
                                && p.username == user)
                    });
                    if saved {
                        skipped += 1;
                        continue;
                    }
                    let mut input = SshProfileInput::new(&h.alias, &h.host, &user);
                    input.port = h.port;
                    if let Some(key) = h.identity {
                        input.auth_method = jafari_storage::AuthMethod::Key;
                        input.key_path = key;
                    }
                    if let Some(jump) = h.proxy_jump {
                        input.notes = format!("ProxyJump {jump} (из ~/.ssh/config)");
                        // One alias naming a direct profile becomes its jump
                        // host; `user@host:port` or a chain stays a note.
                        input.jump_profile_id = known
                            .iter()
                            .find(|p| {
                                p.name.eq_ignore_ascii_case(&jump) && p.jump_profile_id.is_none()
                            })
                            .filter(|_| !jump.contains([',', '@', ':']))
                            .map(|p| p.id.clone());
                    }
                    match s.create_profile(input) {
                        Ok(p) => {
                            known.push(p);
                            added += 1;
                        }
                        Err(_) => skipped += 1,
                    }
                }
                Ok((added, skipped))
            })
            .await?;
        if added > 0 {
            self.events.publish(CoreEvent::ProfilesChanged);
        }
        Ok(crate::sshconfig::SshConfigImport {
            path: path.display().to_string(),
            added,
            skipped,
        })
    }

    // ---- secrets -----------------------------------------------------------

    pub fn secret_status(&self) -> SecretStatus {
        self.secrets.status()
    }

    pub async fn create_vault(&self, master: SecretString) -> CoreResult<SecretStatus> {
        let secrets = self.secrets.clone();
        tokio::task::spawn_blocking(move || secrets.create_vault(&master))
            .await?
            .map_err(security_error)?;
        self.events.publish(CoreEvent::SecretsChanged);
        Ok(self.secrets.status())
    }

    /// Argon2id is deliberately slow (~0.3 s): runs off the async workers.
    pub async fn unlock_vault(&self, master: SecretString) -> CoreResult<SecretStatus> {
        let secrets = self.secrets.clone();
        tokio::task::spawn_blocking(move || secrets.unlock_vault(&master))
            .await?
            .map_err(security_error)?;
        self.events.publish(CoreEvent::SecretsChanged);
        Ok(self.secrets.status())
    }

    pub fn lock_vault(&self) -> SecretStatus {
        self.secrets.lock_vault();
        self.events.publish(CoreEvent::SecretsChanged);
        self.secrets.status()
    }

    // ---- streams / diagnostics ---------------------------------------------

    /// Acknowledges `bytes` processed by the UI on stream `id`.
    pub fn ack(&self, id: &str, bytes: u64) -> bool {
        self.streams.ack(id, bytes)
    }

    pub async fn ipc_benchmark(
        &self,
        req: BenchRequest,
        stream_id: &str,
        sink: impl FrameSink,
    ) -> CoreResult<BenchReport> {
        if stream_id.is_empty() || stream_id.len() > 64 {
            return Err(CoreError::invalid("streamId", "must be 1..=64 characters"));
        }
        bench::run(req, stream_id, &self.streams, sink).await
    }
}

/// Result of importing a known_hosts file.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ImportReport {
    pub path: String,
    pub added: u32,
    pub already_known: u32,
    pub stats: ImportStats,
}

fn security_error(e: jafari_security::SecurityError) -> CoreError {
    CoreError::domain(e.code(), e.to_string())
}

fn home_dir() -> Option<std::path::PathBuf> {
    directories::BaseDirs::new().map(|d| d.home_dir().to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn core() -> (tempfile::TempDir, Arc<Core>) {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(Paths::under(dir.path())).unwrap();
        (dir, core)
    }

    #[tokio::test]
    async fn app_info_reports_the_installation() {
        let (dir, core) = core();
        let info = core.app_info().await.unwrap();
        assert_eq!(info.name, "Jafari Terminal");
        assert!(info.schema_version >= 1);
        assert!(info.database.starts_with(&dir.path().display().to_string()));
        assert!(!info.sqlite_version.is_empty());
    }

    #[tokio::test]
    async fn group_mutations_publish_events() {
        let (_dir, core) = core();
        let mut rx = core.events().subscribe();
        let g = core
            .create_group(GroupInput {
                name: "Edge".into(),
                color: "#38bdf8".into(),
                icon: "globe".into(),
                description: String::new(),
            })
            .await
            .unwrap();
        assert_eq!(rx.recv().await.unwrap(), CoreEvent::GroupsChanged);
        core.delete_group(g.id.clone()).await.unwrap();
        assert_eq!(rx.recv().await.unwrap(), CoreEvent::GroupsChanged);
        let err = core.delete_group(g.id).await.unwrap_err();
        assert_eq!(err.code(), "not_found");
    }

    #[tokio::test]
    async fn failed_mutation_publishes_nothing() {
        let (_dir, core) = core();
        let mut rx = core.events().subscribe();
        let err = core
            .create_group(GroupInput {
                name: "Production".into(),
                color: "#38bdf8".into(),
                icon: "globe".into(),
                description: String::new(),
            })
            .await
            .unwrap_err();
        assert_eq!(err.code(), "conflict");
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn settings_round_trip_through_core() {
        let (_dir, core) = core();
        let mut s = core.settings().await.unwrap();
        s.theme = jafari_storage::Theme::Light;
        core.save_settings(s.clone()).await.unwrap();
        assert_eq!(core.settings().await.unwrap(), s);
    }

    #[test]
    fn portable_mode_never_uses_the_os_keychain() {
        let tmp = tempfile::tempdir().unwrap();
        let o = CoreOptions::for_paths(&Paths::portable(tmp.path()));
        assert!(!o.use_keychain);
        assert!(o.recover_history);
    }

    #[tokio::test]
    async fn portable_core_reports_itself_and_keeps_secrets_in_the_vault() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths::portable(tmp.path());
        let core = Core::open(paths).unwrap();
        assert!(core.app_info().await.unwrap().portable);
        let st = core.secret_status();
        assert!(!st.keychain_available, "no keychain in Portable Mode");
        core.create_vault(SecretString::new("portable-master-1"))
            .await
            .unwrap();
        assert!(tmp.path().join("data/vault.json").is_file());
    }
}
