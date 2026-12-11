//! IPC commands: validate the shape, call the core, map errors to payloads.
//! Business rules live in `jafari-core`, never here.

use std::sync::Arc;

use jafari_core::bench::{BenchReport, BenchRequest, FrameSink};
use jafari_core::storage::{ConnectionGroup, GroupInput, Settings};
use jafari_core::{AppInfo, Core, CoreError, ErrorPayload};
use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

pub type CmdResult<T> = Result<T, ErrorPayload>;

pub(crate) fn err(e: CoreError) -> ErrorPayload {
    e.payload()
}

pub(crate) type CoreState<'a> = State<'a, Arc<Core>>;

// ── st5: sysadmin (users/permissions, scheduler, packages) ──
pub use crate::commands_sysadmin::*;
// ── end st5 ──

// ── st3b: services, processes, storage, archives ──
pub use crate::commands_system::*;
// ── end st3b ──
// ── st4a: net/http ──
pub use crate::commands_net::*;
// ── end st4a ──

// ── st6a: kubernetes ──
pub use crate::commands_k8s::*;
// ── end st6a ──
// ── st6b: git/db ──
pub use crate::commands_db::*;
pub use crate::commands_git::*;
// ── end st6b ──
// ── s7a: links between modules ──
pub use crate::commands_links::*;
// ── end s7a ──
// ── s7c: automation (runbooks) ──
pub use crate::commands_automation::*;
// ── end s7c ──
pub use crate::commands_team::*;
pub use crate::commands_update::*;

#[tauri::command]
pub async fn app_info(core: CoreState<'_>) -> CmdResult<AppInfo> {
    core.app_info().await.map_err(err)
}

#[tauri::command]
pub async fn settings_get(core: CoreState<'_>) -> CmdResult<Settings> {
    core.settings().await.map_err(err)
}

#[tauri::command]
pub async fn settings_save(core: CoreState<'_>, settings: Settings) -> CmdResult<Settings> {
    core.save_settings(settings).await.map_err(err)
}

#[tauri::command]
pub async fn groups_list(core: CoreState<'_>) -> CmdResult<Vec<ConnectionGroup>> {
    core.list_groups().await.map_err(err)
}

#[tauri::command]
pub async fn group_create(core: CoreState<'_>, input: GroupInput) -> CmdResult<ConnectionGroup> {
    core.create_group(input).await.map_err(err)
}

#[tauri::command]
pub async fn group_update(
    core: CoreState<'_>,
    id: String,
    input: GroupInput,
) -> CmdResult<ConnectionGroup> {
    core.update_group(id, input).await.map_err(err)
}

#[tauri::command]
pub async fn group_delete(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.delete_group(id).await.map_err(err)
}

#[tauri::command]
pub async fn groups_reorder(
    core: CoreState<'_>,
    ids: Vec<String>,
) -> CmdResult<Vec<ConnectionGroup>> {
    core.reorder_groups(ids).await.map_err(err)
}

/// Cheapest possible round trip, for measuring IPC latency.
#[tauri::command]
pub fn ipc_ping(seq: u32) -> u32 {
    seq
}

/// Binary frames over a Channel: they reach JS as `ArrayBuffer`, not JSON arrays.
pub(crate) struct ChannelSink(pub(crate) Channel<InvokeResponseBody>);

impl FrameSink for ChannelSink {
    fn send(&mut self, frame: Vec<u8>) -> Result<(), String> {
        self.0
            .send(InvokeResponseBody::Raw(frame))
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn ipc_benchmark(
    core: CoreState<'_>,
    request: BenchRequest,
    stream_id: String,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<BenchReport> {
    core.ipc_benchmark(request, &stream_id, ChannelSink(on_frame))
        .await
        .map_err(err)
}

/// The UI processed `bytes` of stream `stream_id`. Returns whether the stream
/// was still live (late acks after the stream ended are harmless).
#[tauri::command]
pub fn stream_ack(core: CoreState<'_>, stream_id: String, bytes: u64) -> bool {
    core.ack(&stream_id, bytes)
}

// ---- terminal sessions -----------------------------------------------------

use jafari_core::SessionInfo;
use jafari_core::pty::{CloseReport, ShellSpec};
use jafari_core::session::LocalSpawn;

#[tauri::command]
pub fn shells_list(core: CoreState<'_>) -> Vec<ShellSpec> {
    core.sessions().shells()
}

#[tauri::command]
pub fn sessions_list(core: CoreState<'_>) -> Vec<SessionInfo> {
    core.sessions().list()
}

/// Opens a local terminal; its output streams to `on_output` as binary frames.
#[tauri::command]
pub async fn session_open_local(
    core: CoreState<'_>,
    shell_id: Option<String>,
    cols: u16,
    rows: u16,
    on_output: Channel<InvokeResponseBody>,
) -> CmdResult<SessionInfo> {
    core.sessions()
        .open_local(
            LocalSpawn {
                shell_id: shell_id.filter(|s| !s.is_empty()),
                cols,
                rows,
                cwd: None,
            },
            Box::new(ChannelSink(on_output)),
        )
        .await
        .map_err(err)
}

/// Re-attaches a running session's output to a new channel (UI reload).
#[tauri::command]
pub async fn session_attach(
    core: CoreState<'_>,
    id: String,
    on_output: Channel<InvokeResponseBody>,
) -> CmdResult<()> {
    core.sessions()
        .attach(&id, Box::new(ChannelSink(on_output)))
        .await
        .map_err(err)
}

/// Keyboard input / paste. Text from xterm.js is UTF-8; `binary` input
/// (xterm `onBinary`, e.g. X10 mouse reports) carries one byte per char.
#[tauri::command]
pub async fn session_write(
    core: CoreState<'_>,
    id: String,
    data: String,
    binary: Option<bool>,
) -> CmdResult<()> {
    let bytes = if binary.unwrap_or(false) {
        binary_string_to_bytes(&data).map_err(err)?
    } else {
        data.into_bytes()
    };
    core.sessions().write(&id, bytes).await.map_err(err)
}

fn binary_string_to_bytes(data: &str) -> Result<Vec<u8>, CoreError> {
    data.chars()
        .map(|c| u8::try_from(u32::from(c)))
        .collect::<Result<_, _>>()
        .map_err(|_| CoreError::invalid("data", "binary input must be 8-bit"))
}

#[tauri::command]
pub async fn session_resize(
    core: CoreState<'_>,
    id: String,
    cols: u16,
    rows: u16,
) -> CmdResult<()> {
    core.sessions().resize(&id, cols, rows).await.map_err(err)
}

#[tauri::command]
pub async fn session_close(core: CoreState<'_>, id: String) -> CmdResult<CloseReport> {
    core.sessions().close(&id).await.map_err(err)
}

// ---- diagnostics -----------------------------------------------------------

/// Longest UI log message kept (the UI could otherwise flood the log).
const UI_LOG_MAX: usize = 4000;

/// Frontend errors and warnings go to the application log, so a broken
/// WebView leaves a trace (there is no console in release builds).
#[tauri::command]
pub fn ui_log(level: String, message: String) -> CmdResult<()> {
    let text: String = message.chars().take(UI_LOG_MAX).collect();
    match level.as_str() {
        "error" => tracing::error!(target: "ui", message = ?text),
        "warn" => tracing::warn!(target: "ui", message = ?text),
        "info" => tracing::info!(target: "ui", message = ?text),
        _ => return Err(CoreError::invalid("level", "error | warn | info").payload()),
    }
    Ok(())
}

// ---- SSH profiles, known hosts, secrets ------------------------------------

use jafari_core::ImportReport;
use jafari_core::security::{SecretStatus, SecretString};
use jafari_core::session::{SshCredentials, SshSpawn};
use jafari_core::storage::{KnownHost, SshProfile, SshProfileInput};

#[tauri::command]
pub async fn profiles_list(core: CoreState<'_>) -> CmdResult<Vec<SshProfile>> {
    core.list_profiles().await.map_err(err)
}

#[tauri::command]
pub async fn profile_create(core: CoreState<'_>, input: SshProfileInput) -> CmdResult<SshProfile> {
    core.create_profile(input).await.map_err(err)
}

#[tauri::command]
pub async fn profile_update(
    core: CoreState<'_>,
    id: String,
    input: SshProfileInput,
) -> CmdResult<SshProfile> {
    core.update_profile(id, input).await.map_err(err)
}

#[tauri::command]
pub async fn profile_delete(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.delete_profile(id).await.map_err(err)
}

#[tauri::command]
pub async fn profile_forget_password(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.forget_password(id).await.map_err(err)
}

#[tauri::command]
pub async fn known_hosts_list(core: CoreState<'_>) -> CmdResult<Vec<KnownHost>> {
    core.list_known_hosts().await.map_err(err)
}

#[tauri::command]
pub async fn known_host_delete(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.delete_known_host(id).await.map_err(err)
}

/// Trusts the key the server actually presented, identified by the token from
/// the error details. The UI cannot submit a key of its own.
#[tauri::command]
pub async fn known_host_trust(core: CoreState<'_>, token: String) -> CmdResult<KnownHost> {
    core.trust_host_key(&token).await.map_err(err)
}

/// Imports `~/.ssh/known_hosts` (or an absolute path). Returns counts only.
#[tauri::command]
pub async fn known_hosts_import(
    core: CoreState<'_>,
    path: Option<String>,
) -> CmdResult<ImportReport> {
    let path = match path.filter(|p| !p.trim().is_empty()) {
        None => None,
        Some(p) => {
            let p = std::path::PathBuf::from(p.trim());
            if !p.is_absolute() {
                return Err(CoreError::invalid("path", "must be an absolute path").payload());
            }
            Some(p)
        }
    };
    core.import_known_hosts(path).await.map_err(err)
}

/// Imports the hosts of `~/.ssh/config` (or `path`, absolute) as profiles.
#[tauri::command]
pub async fn profiles_import_ssh_config(
    core: CoreState<'_>,
    path: Option<String>,
) -> CmdResult<jafari_core::sshconfig::SshConfigImport> {
    let path = match path.filter(|p| !p.trim().is_empty()) {
        None => None,
        Some(p) => {
            let p = std::path::PathBuf::from(p.trim());
            if !p.is_absolute() {
                return Err(CoreError::invalid("path", "must be an absolute path").payload());
            }
            Some(p)
        }
    };
    core.import_ssh_config(path).await.map_err(err)
}

/// Host metrics of a connected SSH session: `kind` is `metrics`, `top` or
/// `info` — fixed commands (jafari_core::hostprobe), never one from the UI.
#[tauri::command]
pub async fn session_host_probe(
    core: CoreState<'_>,
    session_id: String,
    kind: String,
) -> CmdResult<jafari_core::hostprobe::HostProbe> {
    core.host_probe(&session_id, &kind).await.map_err(err)
}

/// What the server behind an SSH session can do (Server Workspace, ТЗ §25):
/// cached per connection, `refresh` probes again.
#[tauri::command]
pub async fn server_capabilities(
    core: CoreState<'_>,
    session_id: String,
    refresh: bool,
) -> CmdResult<jafari_core::remote::capabilities::ServerCapabilities> {
    core.server_capabilities(&session_id, refresh)
        .await
        .map_err(err)
}

/// One Overview poll of the server (ТЗ §4): counters, top processes.
#[tauri::command]
pub async fn server_metrics(
    core: CoreState<'_>,
    session_id: String,
) -> CmdResult<jafari_core::remote::metrics::MetricsSample> {
    core.server_metrics(&session_id).await.map_err(err)
}

/// Mounts, logged-in users, services and containers of the server (ТЗ §4).
#[tauri::command]
pub async fn server_inventory(
    core: CoreState<'_>,
    session_id: String,
) -> CmdResult<jafari_core::remote::metrics::ServerInventory> {
    core.server_inventory(&session_id).await.map_err(err)
}

/// Running and recently finished server operations.
#[tauri::command]
pub fn operations_list(core: CoreState<'_>) -> Vec<jafari_core::remote::ops::OperationInfo> {
    core.operations()
}

#[tauri::command]
pub fn operation_cancel(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.cancel_operation(&id).map_err(err)
}

/// The newest entries of the action journal.
#[tauri::command]
pub async fn audit_list(
    core: CoreState<'_>,
    limit: u32,
) -> CmdResult<Vec<jafari_core::remote::audit::AuditEntry>> {
    core.audit_recent(limit as usize).await.map_err(err)
}

#[tauri::command]
pub fn secrets_status(core: CoreState<'_>) -> SecretStatus {
    core.secret_status()
}

#[tauri::command]
pub async fn vault_create(core: CoreState<'_>, master: String) -> CmdResult<SecretStatus> {
    core.create_vault(SecretString::new(master))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn vault_unlock(core: CoreState<'_>, master: String) -> CmdResult<SecretStatus> {
    core.unlock_vault(SecretString::new(master))
        .await
        .map_err(err)
}

#[tauri::command]
pub fn vault_lock(core: CoreState<'_>) -> SecretStatus {
    core.lock_vault()
}

/// Secrets typed by the user for one connection attempt. They travel only
/// UI → core and are wrapped at once; nothing returns them to the UI.
#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CredentialsInput {
    password: Option<String>,
    passphrase: Option<String>,
    jump_password: Option<String>,
    jump_passphrase: Option<String>,
    save_password: bool,
}

/// Redacted: says which secrets are present, never their values (T7).
impl std::fmt::Debug for CredentialsInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let set = |s: &Option<String>| if s.is_some() { "***" } else { "None" };
        f.debug_struct("CredentialsInput")
            .field("password", &set(&self.password))
            .field("passphrase", &set(&self.passphrase))
            .field("jump_password", &set(&self.jump_password))
            .field("jump_passphrase", &set(&self.jump_passphrase))
            .field("save_password", &self.save_password)
            .finish()
    }
}

impl From<CredentialsInput> for SshCredentials {
    fn from(c: CredentialsInput) -> Self {
        let wrap = |s: Option<String>| s.filter(|v| !v.is_empty()).map(SecretString::new);
        SshCredentials {
            password: wrap(c.password),
            passphrase: wrap(c.passphrase),
            jump_password: wrap(c.jump_password),
            jump_passphrase: wrap(c.jump_passphrase),
            save_password: c.save_password,
        }
    }
}

#[tauri::command]
pub async fn session_open_ssh(
    core: CoreState<'_>,
    profile_id: String,
    cols: u16,
    rows: u16,
    credentials: Option<CredentialsInput>,
    on_output: Channel<InvokeResponseBody>,
) -> CmdResult<SessionInfo> {
    core.sessions()
        .open_ssh(
            SshSpawn {
                profile_id,
                cols,
                rows,
                creds: credentials.unwrap_or_default().into(),
            },
            Box::new(ChannelSink(on_output)),
        )
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn session_reconnect(
    core: CoreState<'_>,
    id: String,
    credentials: Option<CredentialsInput>,
) -> CmdResult<()> {
    core.sessions()
        .reconnect(&id, credentials.unwrap_or_default().into())
        .await
        .map_err(err)
}

// ---- workspaces and favourites ---------------------------------------------

use jafari_core::storage::{Workspace, WorkspaceLayout};

#[tauri::command]
pub async fn workspaces_list(core: CoreState<'_>) -> CmdResult<Vec<Workspace>> {
    core.list_workspaces().await.map_err(err)
}

#[tauri::command]
pub async fn workspace_save(
    core: CoreState<'_>,
    name: String,
    layout: WorkspaceLayout,
    auto_connect: bool,
) -> CmdResult<Workspace> {
    core.save_workspace(name, layout, auto_connect)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn workspace_open(core: CoreState<'_>, id: String) -> CmdResult<Workspace> {
    core.open_workspace(id).await.map_err(err)
}

#[tauri::command]
pub async fn workspace_delete(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.delete_workspace(id).await.map_err(err)
}

#[tauri::command]
pub async fn workspace_autosave_put(core: CoreState<'_>, layout: WorkspaceLayout) -> CmdResult<()> {
    core.put_autosave(layout).await.map_err(err)
}

#[tauri::command]
pub async fn workspace_autosave_get(core: CoreState<'_>) -> CmdResult<Option<Workspace>> {
    core.get_autosave().await.map_err(err)
}

#[tauri::command]
pub async fn profile_set_favorite(
    core: CoreState<'_>,
    id: String,
    favorite: bool,
) -> CmdResult<SshProfile> {
    core.set_favorite(id, favorite).await.map_err(err)
}

// ---- files (SFTP + local) and transfers -------------------------------------

use jafari_core::files::SftpBrowser;
use jafari_core::sftp::{ConflictPolicy, FileEntry, TransferInfo};

#[tauri::command]
pub async fn sftp_open(core: CoreState<'_>, session_id: String) -> CmdResult<SftpBrowser> {
    core.sftp_open(&session_id).await.map_err(err)
}
#[tauri::command]
pub async fn sftp_reopen(core: CoreState<'_>, browser_id: String) -> CmdResult<SftpBrowser> {
    core.sftp_reopen(&browser_id).await.map_err(err)
}
#[tauri::command]
pub fn sftp_close(core: CoreState<'_>, browser_id: String) {
    core.files().close(&browser_id);
}
#[tauri::command]
pub async fn sftp_list(
    core: CoreState<'_>,
    browser_id: String,
    path: String,
) -> CmdResult<Vec<FileEntry>> {
    core.files().list(&browser_id, &path).await.map_err(err)
}
#[tauri::command]
pub async fn sftp_mkdir(
    core: CoreState<'_>,
    browser_id: String,
    dir: String,
    name: String,
) -> CmdResult<String> {
    core.files()
        .mkdir(&browser_id, &dir, &name)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn sftp_rename(
    core: CoreState<'_>,
    browser_id: String,
    path: String,
    name: String,
) -> CmdResult<String> {
    core.files()
        .rename(&browser_id, &path, &name)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn sftp_remove(core: CoreState<'_>, browser_id: String, path: String) -> CmdResult<()> {
    core.files().remove(&browser_id, &path).await.map_err(err)
}
#[tauri::command]
pub async fn sftp_chmod(
    core: CoreState<'_>,
    browser_id: String,
    path: String,
    mode: u32,
) -> CmdResult<()> {
    core.files()
        .chmod(&browser_id, &path, mode)
        .await
        .map_err(err)
}
#[tauri::command]
pub fn local_home(core: CoreState<'_>) -> String {
    core.files().local_home()
}
#[tauri::command]
pub async fn local_list(core: CoreState<'_>, path: String) -> CmdResult<Vec<FileEntry>> {
    core.files().local_list(&path).await.map_err(err)
}
#[tauri::command]
pub async fn local_mkdir(core: CoreState<'_>, dir: String, name: String) -> CmdResult<String> {
    core.files().local_mkdir(&dir, &name).await.map_err(err)
}
#[tauri::command]
pub async fn local_rename(core: CoreState<'_>, path: String, name: String) -> CmdResult<String> {
    core.files().local_rename(&path, &name).await.map_err(err)
}
#[tauri::command]
pub async fn local_remove(core: CoreState<'_>, path: String) -> CmdResult<()> {
    core.files().local_remove(&path).await.map_err(err)
}
#[tauri::command]
pub async fn local_chmod(core: CoreState<'_>, path: String, mode: u32) -> CmdResult<()> {
    core.files().local_chmod(&path, mode).await.map_err(err)
}
#[tauri::command]
pub async fn transfer_upload(
    core: CoreState<'_>,
    browser_id: String,
    local_paths: Vec<String>,
    remote_dir: String,
    policy: ConflictPolicy,
) -> CmdResult<Vec<TransferInfo>> {
    core.files()
        .upload(&browser_id, &local_paths, &remote_dir, policy)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn transfer_download(
    core: CoreState<'_>,
    browser_id: String,
    remote_paths: Vec<String>,
    local_dir: String,
    policy: ConflictPolicy,
) -> CmdResult<Vec<TransferInfo>> {
    core.files()
        .download(&browser_id, &remote_paths, &local_dir, policy)
        .await
        .map_err(err)
}
#[tauri::command]
pub fn transfers_list(core: CoreState<'_>) -> Vec<TransferInfo> {
    core.files().transfers()
}
#[tauri::command]
pub fn transfer_cancel(core: CoreState<'_>, id: String) -> bool {
    core.files().cancel(&id)
}
// Async: a retry and a clear start tasks on the core's runtime.
#[tauri::command]
pub async fn transfer_retry(core: CoreState<'_>, id: String) -> CmdResult<TransferInfo> {
    core.files().retry(&id).map_err(err)
}
#[tauri::command]
pub fn transfer_resolve(core: CoreState<'_>, id: String, policy: ConflictPolicy) -> bool {
    core.files().resolve(&id, policy)
}
#[tauri::command]
pub async fn transfers_clear(core: CoreState<'_>) -> CmdResult<()> {
    core.files().clear_finished();
    Ok(())
}

// ---- file manager: search, compare/sync, recursive chmod, editor ------------------

use jafari_core::files::{FileSide, SyncReport};
use jafari_core::sftp::ops::{
    ChmodReport, ChmodScope, CompareResult, SearchResult, SyncDirection, SyncItem, TextFile,
};

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn files_search(
    core: CoreState<'_>,
    request_id: String,
    side: FileSide,
    browser_id: Option<String>,
    root: String,
    pattern: String,
    include_hidden: bool,
) -> CmdResult<SearchResult> {
    core.files()
        .search(
            &request_id,
            side,
            browser_id.as_deref(),
            &root,
            &pattern,
            include_hidden,
        )
        .await
        .map_err(err)
}
#[tauri::command]
pub fn files_cancel(core: CoreState<'_>, request_id: String) -> bool {
    core.files().cancel_operation(&request_id)
}
#[tauri::command]
pub async fn files_compare(
    core: CoreState<'_>,
    request_id: String,
    browser_id: String,
    local_root: String,
    remote_root: String,
    include_hidden: bool,
) -> CmdResult<CompareResult> {
    core.files()
        .compare(
            &request_id,
            &browser_id,
            &local_root,
            &remote_root,
            include_hidden,
        )
        .await
        .map_err(err)
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn files_sync(
    core: CoreState<'_>,
    browser_id: String,
    local_root: String,
    remote_root: String,
    direction: SyncDirection,
    items: Vec<SyncItem>,
    policy: ConflictPolicy,
    allow_delete: bool,
) -> CmdResult<SyncReport> {
    core.files()
        .sync_apply(
            &browser_id,
            &local_root,
            &remote_root,
            direction,
            &items,
            policy,
            allow_delete,
        )
        .await
        .map_err(err)
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn files_chmod_recursive(
    core: CoreState<'_>,
    request_id: String,
    side: FileSide,
    browser_id: Option<String>,
    path: String,
    mode: u32,
    scope: ChmodScope,
) -> CmdResult<ChmodReport> {
    core.files()
        .chmod_recursive(&request_id, side, browser_id.as_deref(), &path, mode, scope)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn files_read_text(
    core: CoreState<'_>,
    side: FileSide,
    browser_id: Option<String>,
    path: String,
) -> CmdResult<TextFile> {
    core.files()
        .read_text(side, browser_id.as_deref(), &path)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn files_write_text(
    core: CoreState<'_>,
    side: FileSide,
    browser_id: Option<String>,
    path: String,
    content: String,
    expected_version: Option<String>,
) -> CmdResult<TextFile> {
    core.files()
        .write_text(
            side,
            browser_id.as_deref(),
            &path,
            &content,
            expected_version.as_deref(),
        )
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn files_create_file(
    core: CoreState<'_>,
    side: FileSide,
    browser_id: Option<String>,
    dir: String,
    name: String,
) -> CmdResult<String> {
    core.files()
        .create_file(side, browser_id.as_deref(), &dir, &name)
        .await
        .map_err(err)
}

use jafari_core::sftp::ops::{CopyProgress, CopyReport};

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn files_copy(
    core: CoreState<'_>,
    request_id: String,
    side: FileSide,
    browser_id: Option<String>,
    sources: Vec<String>,
    dest_dir: String,
    new_name: Option<String>,
    policy: ConflictPolicy,
    on_progress: Channel<CopyProgress>,
) -> CmdResult<CopyReport> {
    // A closed window only stops the reports, not the copy.
    let report = move |p: &CopyProgress| {
        let _ = on_progress.send(p.clone());
    };
    core.files()
        .copy_entries(
            &request_id,
            side,
            browser_id.as_deref(),
            &sources,
            &dest_dir,
            new_name.as_deref(),
            policy,
            &report,
        )
        .await
        .map_err(err)
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn files_move(
    core: CoreState<'_>,
    request_id: String,
    side: FileSide,
    browser_id: Option<String>,
    sources: Vec<String>,
    dest_dir: String,
    new_name: Option<String>,
    policy: ConflictPolicy,
    on_progress: Channel<CopyProgress>,
) -> CmdResult<CopyReport> {
    let report = move |p: &CopyProgress| {
        let _ = on_progress.send(p.clone());
    };
    core.files()
        .move_entries(
            &request_id,
            side,
            browser_id.as_deref(),
            &sources,
            &dest_dir,
            new_name.as_deref(),
            policy,
            &report,
        )
        .await
        .map_err(err)
}

// ---- tunnels -----------------------------------------------------------------

use jafari_core::storage::{TunnelInput, TunnelProfile};
use jafari_core::tunnels::TunnelStatus;

#[tauri::command]
pub async fn tunnels_list(core: CoreState<'_>) -> CmdResult<Vec<TunnelProfile>> {
    core.list_tunnels().await.map_err(err)
}
#[tauri::command]
pub fn tunnel_statuses(core: CoreState<'_>) -> Vec<TunnelStatus> {
    core.tunnels().statuses()
}
#[tauri::command]
pub async fn tunnel_create(core: CoreState<'_>, input: TunnelInput) -> CmdResult<TunnelProfile> {
    core.create_tunnel(input).await.map_err(err)
}
#[tauri::command]
pub async fn tunnel_update(
    core: CoreState<'_>,
    id: String,
    input: TunnelInput,
) -> CmdResult<TunnelProfile> {
    core.update_tunnel(id, input).await.map_err(err)
}
#[tauri::command]
pub async fn tunnel_delete(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.delete_tunnel(id).await.map_err(err)
}
#[tauri::command]
pub async fn tunnel_start(
    core: CoreState<'_>,
    id: String,
    credentials: Option<CredentialsInput>,
) -> CmdResult<TunnelStatus> {
    core.tunnels()
        .start(&id, credentials.unwrap_or_default().into())
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn tunnel_stop(core: CoreState<'_>, id: String) -> CmdResult<TunnelStatus> {
    core.tunnels().stop(&id).await.map_err(err)
}
/// Whether `host:port` can be listened on right now ("проверка порта").
#[tauri::command]
pub async fn tunnel_check_port(host: String, port: u16) -> CmdResult<bool> {
    let host = jafari_core::storage::profiles::validate_host(&host)
        .map_err(|_| CoreError::invalid("host", "not a valid address").payload())?;
    Ok(jafari_core::tunnels::port_available(&host, port).await)
}

// ---- productivity (Phase 7) --------------------------------------------------

use jafari_core::danger::DangerReport;
use jafari_core::session::BroadcastResult;
use jafari_core::session::log::LogFileInfo;
use jafari_core::storage::{HistoryEntry, Snippet, SnippetInput};

#[tauri::command]
pub async fn snippets_list(core: CoreState<'_>) -> CmdResult<Vec<Snippet>> {
    core.list_snippets().await.map_err(err)
}
#[tauri::command]
pub async fn snippet_create(core: CoreState<'_>, input: SnippetInput) -> CmdResult<Snippet> {
    core.create_snippet(input).await.map_err(err)
}
#[tauri::command]
pub async fn snippet_update(
    core: CoreState<'_>,
    id: String,
    input: SnippetInput,
) -> CmdResult<Snippet> {
    core.update_snippet(id, input).await.map_err(err)
}
#[tauri::command]
pub async fn snippet_delete(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.delete_snippet(id).await.map_err(err)
}
#[tauri::command]
pub async fn snippets_export(core: CoreState<'_>, path: String) -> CmdResult<usize> {
    core.export_snippets(path.into()).await.map_err(err)
}
#[tauri::command]
pub async fn snippets_import(core: CoreState<'_>, path: String) -> CmdResult<usize> {
    core.import_snippets(path.into()).await.map_err(err)
}
/// Is this command destructive? (snippets and broadcast ask first)
#[tauri::command]
pub fn command_assess(command: String) -> DangerReport {
    jafari_core::danger::assess(&command)
}
/// Broadcast mode: same input to the selected sessions.
#[tauri::command]
pub async fn session_broadcast(
    core: CoreState<'_>,
    ids: Vec<String>,
    data: String,
) -> CmdResult<Vec<BroadcastResult>> {
    core.sessions()
        .broadcast(&ids, data.into_bytes())
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn session_set_logging(
    core: CoreState<'_>,
    id: String,
    enable: bool,
) -> CmdResult<Option<String>> {
    core.sessions().set_logging(&id, enable).await.map_err(err)
}
#[tauri::command]
pub fn session_logs(core: CoreState<'_>) -> Vec<LogFileInfo> {
    core.session_logs()
}
#[tauri::command]
pub async fn session_log_export(
    core: CoreState<'_>,
    name: String,
    dest_dir: String,
) -> CmdResult<String> {
    core.export_session_log(&name, dest_dir.into())
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn session_log_delete(core: CoreState<'_>, name: String) -> CmdResult<()> {
    core.delete_session_log(&name).await.map_err(err)
}
#[tauri::command]
pub async fn history_list(
    core: CoreState<'_>,
    limit: Option<usize>,
) -> CmdResult<Vec<HistoryEntry>> {
    core.list_history(limit.unwrap_or(100)).await.map_err(err)
}
#[tauri::command]
pub async fn history_clear(core: CoreState<'_>) -> CmdResult<()> {
    core.clear_history().await.map_err(err)
}

// ---- connection diagnostics and report -------------------------------------

use jafari_core::diagnostics::{ProfileProbe, ReportOptions};

#[tauri::command]
pub async fn profile_probe(core: CoreState<'_>, id: String) -> CmdResult<ProfileProbe> {
    core.probe_profile(id).await.map_err(err)
}
#[tauri::command]
pub async fn diagnostic_report(core: CoreState<'_>, options: ReportOptions) -> CmdResult<String> {
    core.diagnostic_report(options).await.map_err(err)
}
#[tauri::command]
pub async fn diagnostic_report_export(
    core: CoreState<'_>,
    dest_dir: String,
    options: ReportOptions,
) -> CmdResult<String> {
    core.export_diagnostic_report(dest_dir.into(), options)
        .await
        .map_err(err)
}

/// The workspace the app was started with (`--workspace <id>`) or asked for
/// before the UI was up, once; later requests arrive as core events.
#[tauri::command]
pub fn app_take_startup_workspace(
    startup: tauri::State<'_, crate::StartupWorkspace>,
) -> Option<String> {
    startup.take()
}

// ---- windows -----------------------------------------------------------------

use crate::window::AuxWindow;

/// Opens Settings or Diagnostics, or brings the open one forward. `pane`:
/// the Settings pane to show; `dark`: the theme the caller shows now (the
/// new window's background until its page paints).
#[tauri::command]
pub async fn app_open_window<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    kind: AuxWindow,
    pane: Option<String>,
    dark: Option<bool>,
) -> CmdResult<()> {
    let pane = pane.filter(|p| !p.is_empty());
    if let Some(p) = &pane
        && !crate::window::valid_pane(p)
    {
        return Err(CoreError::invalid("pane", "lowercase letters and dashes").payload());
    }
    crate::window::open_aux(&app, kind, pane.as_deref(), dark.unwrap_or(true))
        .map_err(|e| CoreError::Internal(format!("cannot open the window: {e}")).payload())
}

// ---- main windows (several; tabs moving between them) ------------------------

use crate::main_windows::{self, DetachRequest, MainWindowInfo, MainWindows, TabHandoff};

/// «Новое окно», or `tab` moved out of the calling window into a new one
/// (placed under the pointer with `atCursor`). Returns the new label.
#[tauri::command]
pub async fn app_new_window<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    window: tauri::WebviewWindow<R>,
    tab: Option<TabHandoff>,
    at_cursor: Option<bool>,
    dark: Option<bool>,
) -> CmdResult<String> {
    main_windows::new_window(
        &app,
        &window,
        tab,
        at_cursor.unwrap_or(false),
        dark.unwrap_or(true),
    )
    .map_err(err)
}

/// The tab this window was opened for, once (`null` for «Новое окно»).
#[tauri::command]
pub fn app_take_window_payload<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    windows: tauri::State<'_, MainWindows>,
) -> Option<String> {
    windows.take_payload(window.label())
}

/// The sessions this window shows now (closing it ends those).
#[tauri::command]
pub fn app_window_sessions<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    windows: tauri::State<'_, MainWindows>,
    ids: Vec<String>,
) -> CmdResult<()> {
    main_windows::report_command(&windows, window.label(), &ids).map_err(err)
}

/// Holds the output of a tab's sessions before the tab moves (its screens
/// are copied after this returns).
#[tauri::command]
pub async fn app_tab_detach(
    core: CoreState<'_>,
    windows: tauri::State<'_, MainWindows>,
    sessions: Vec<DetachRequest>,
) -> CmdResult<()> {
    main_windows::detach(&core, &windows, &sessions)
        .await
        .map_err(err)
}

/// Attaches this window to a session that moved here (held output first).
#[tauri::command]
pub async fn app_session_adopt<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    core: CoreState<'_>,
    id: String,
    on_output: Channel<InvokeResponseBody>,
) -> CmdResult<()> {
    main_windows::adopt_command(&window, &core, &id, on_output)
        .await
        .map_err(err)
}

/// Moves `tab` from the calling window into the open main window `to`.
#[tauri::command]
pub async fn app_send_tab<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    window: tauri::WebviewWindow<R>,
    to: String,
    tab: TabHandoff,
) -> CmdResult<()> {
    main_windows::send_tab(&app, window.label(), &to, tab).map_err(err)
}

/// The main windows with their titles («Переместить в окно»).
#[tauri::command]
pub async fn app_main_windows<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    window: tauri::WebviewWindow<R>,
) -> Vec<MainWindowInfo> {
    main_windows::list(&app, window.label())
}

/// «Выход» after the one question for every window's sessions (or with none
/// live): the app ends, the core closes every session on exit. `confirmed`
/// must be `true` — a stray call does not quit.
#[tauri::command]
pub fn app_quit<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    windows: tauri::State<'_, MainWindows>,
    confirmed: bool,
) -> CmdResult<()> {
    if !confirmed {
        return Err(CoreError::invalid("confirmed", "true").payload());
    }
    tracing::info!("quit requested");
    windows.set_quitting();
    app.exit(0);
    Ok(())
}

// ---- appearance ----------------------------------------------------------------

/// The accent colour picked in the OS (Windows, macOS, GNOME 47+), or `null`
/// where there is none to follow — the UI then keeps the brand blue. Asked by
/// every window at start and on focus when «Акцентный цвет системы» is on;
/// the OS tools run on a blocking thread, answers are reused for a moment.
#[tauri::command]
pub async fn system_accent() -> Option<jafari_core::platform::SystemAccent> {
    tauri::async_runtime::spawn_blocking(jafari_core::platform::system_accent)
        .await
        .ok()
        .flatten()
}

// ---- title bar (ADR-0019) ------------------------------------------------------

/// The main windows' title bar now, and whether a change of the setting
/// applies at once (Windows, Linux) or on the next start (macOS). Main
/// windows lay out for it; Settings says when a change waits for a restart.
#[tauri::command]
pub fn app_window_chrome(
    state: tauri::State<'_, crate::chrome::ChromeState>,
) -> crate::chrome::ChromeInfo {
    state.info()
}

/// The window buttons the integrated title bar draws: fixed on Windows, none
/// on macOS (the traffic lights are the system's), the desktop's
/// `button-layout` on Linux. Asked at start and when a window gets focus;
/// `gsettings` runs on a blocking thread, answers are reused for a moment.
#[tauri::command]
pub async fn window_controls() -> jafari_core::platform::WindowControls {
    tauri::async_runtime::spawn_blocking(jafari_core::platform::window_controls)
        .await
        .unwrap_or_default()
}

// ── st3a: Docker + Log Viewer (their own files; re-exported for the handler) ──
pub use crate::commands_docker::*;
pub use crate::commands_logs::*;
// ── end st3a ──
// ── st4b: certificates, firewall, tunnels (own files) ──
pub use crate::commands_certs::*;
pub use crate::commands_firewall::*;
// ── end st4b ──
