//! IPC of the Network Manager (ТЗ §10) and the HTTP / API client (ТЗ §11),
//! ADR-0025. Typed requests only: the UI never sends a command line.

use jafari_core::remote::net::{
    NetSource, curl::CurlImport, diag::DiagRequest, diag::DiagResult, http::HttpResponse,
    http::HttpSendRequest, http::HttpSpec, overview::NetOverview, overview::NetTraffic,
    ports::NetPorts, ports::PortScope, store::HttpHistoryEntry, store::SaveRequestInput,
    store::SavedRequest,
};

use crate::commands::CmdResult;

type CoreState<'a> = tauri::State<'a, std::sync::Arc<jafari_core::Core>>;

fn err(e: jafari_core::CoreError) -> jafari_core::ErrorPayload {
    e.payload()
}

/// Interfaces, addresses, routes and DNS of the server.
#[tauri::command]
pub async fn net_overview(core: CoreState<'_>, session_id: String) -> CmdResult<NetOverview> {
    core.net_overview(&session_id).await.map_err(err)
}

/// Interface counters (polled while the overview is open).
#[tauri::command]
pub async fn net_traffic(core: CoreState<'_>, session_id: String) -> CmdResult<NetTraffic> {
    core.net_traffic(&session_id).await.map_err(err)
}

/// Ports and connections with their processes; `sudo`: the shared sudo
/// choice (ADR-0034), to see every process's sockets.
#[tauri::command]
pub async fn net_ports(
    core: CoreState<'_>,
    session_id: String,
    scope: PortScope,
    sudo: Option<jafari_core::remote::sudo_choice::SudoChoice>,
) -> CmdResult<NetPorts> {
    core.net_ports(&session_id, scope, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

/// One diagnostic from this computer or from the server.
#[tauri::command]
pub async fn net_diagnose(
    core: CoreState<'_>,
    source: NetSource,
    session_id: Option<String>,
    request: DiagRequest,
) -> CmdResult<DiagResult> {
    core.net_diagnose(source, session_id.as_deref(), request)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn net_diag_history(core: CoreState<'_>) -> CmdResult<Vec<DiagResult>> {
    core.net_diag_history().await.map_err(err)
}

#[tauri::command]
pub async fn net_diag_history_clear(core: CoreState<'_>) -> CmdResult<()> {
    core.net_diag_history_clear().await.map_err(err)
}

/// Sends an HTTP request from this computer or from the server.
#[tauri::command]
pub async fn http_send(core: CoreState<'_>, request: HttpSendRequest) -> CmdResult<HttpResponse> {
    core.http_send(request).await.map_err(err)
}

#[tauri::command]
pub async fn http_history(core: CoreState<'_>) -> CmdResult<Vec<HttpHistoryEntry>> {
    core.http_history().await.map_err(err)
}

/// Removes one history entry, or all of them without `id`.
#[tauri::command]
pub async fn http_history_delete(core: CoreState<'_>, id: Option<String>) -> CmdResult<()> {
    core.http_history_delete(id).await.map_err(err)
}

#[tauri::command]
pub async fn http_saved(core: CoreState<'_>) -> CmdResult<Vec<SavedRequest>> {
    core.http_saved().await.map_err(err)
}

#[tauri::command]
pub async fn http_save(core: CoreState<'_>, input: SaveRequestInput) -> CmdResult<SavedRequest> {
    core.http_save(input).await.map_err(err)
}

#[tauri::command]
pub async fn http_saved_delete(core: CoreState<'_>, id: String) -> CmdResult<()> {
    core.http_saved_delete(id).await.map_err(err)
}

/// Reads a pasted `curl …` command.
#[tauri::command]
pub fn http_import_curl(text: String) -> CmdResult<CurlImport> {
    jafari_core::remote::net::curl::import(&text).map_err(err)
}

/// A `curl` command for the request; secrets are placeholders unless asked.
#[tauri::command]
pub async fn http_export_curl(
    core: CoreState<'_>,
    spec: HttpSpec,
    include_secrets: bool,
    saved_id: Option<String>,
) -> CmdResult<String> {
    core.http_export_curl(spec, include_secrets, saved_id)
        .await
        .map_err(err)
}
