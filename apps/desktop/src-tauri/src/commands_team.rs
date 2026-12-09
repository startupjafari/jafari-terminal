//! Team mode over IPC (docs/teams/CLIENT_IPC.md): sign-in to a team space,
//! its catalog of servers, connecting with the team certificate, sign-out.
//! The rules live in `jafari_core::team`; these commands only pass through.
//! Status and catalog changes reach the UI as core events
//! (`teamStatusChanged`, `teamCatalogChanged`).

use jafari_core::team::{TeamCatalog, TeamLoginInfo, TeamStatus};
use jafari_core::{CoreError, SessionInfo};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;

use crate::commands::{ChannelSink, CmdResult, CoreState, err};
use crate::commands_update::UpdaterReady;

/// The whole team state for the UI. Local: never calls the Team Server.
#[tauri::command]
pub async fn team_status(core: CoreState<'_>) -> CmdResult<TeamStatus> {
    core.team().status().await.map_err(err)
}

/// Starts a browser login at a Team Server: returns the page to open and
/// the code to show. Follow with `team_login_wait`.
#[tauri::command]
pub async fn team_login_start(core: CoreState<'_>, server_url: String) -> CmdResult<TeamLoginInfo> {
    if server_url.len() > 2048 {
        return Err(err(CoreError::invalid(
            "serverUrl",
            "the address is too long",
        )));
    }
    core.team().login_start(&server_url).await.map_err(err)
}

/// Opens the login page of the login in progress in the system browser.
/// The address comes from the core, never from the caller.
#[tauri::command]
pub async fn team_login_open_browser<R: Runtime>(
    app: AppHandle<R>,
    core: CoreState<'_>,
) -> CmdResult<()> {
    let login = core
        .team()
        .status()
        .await
        .map_err(err)?
        .login
        .ok_or_else(|| {
            err(CoreError::domain(
                "team.login_not_started",
                "no login is in progress; start one first",
            ))
        })?;
    // The opener plugin is added by `run` (the IPC tests build without it).
    if app.try_state::<UpdaterReady>().is_none() {
        return Err(err(CoreError::domain(
            "team.browser_unavailable",
            "this build cannot open the browser; open the address by hand",
        )));
    }
    app.opener()
        .open_url(login.verification_url, None::<&str>)
        .map_err(|e| err(CoreError::domain("team.browser_unavailable", e.to_string())))
}

/// Waits until the login is approved in the browser and finishes the
/// sign-in. Resolves with the new status; rejects with `team.login_denied`,
/// `team.login_expired` or `team.login_cancelled`.
#[tauri::command]
pub async fn team_login_wait(core: CoreState<'_>) -> CmdResult<TeamStatus> {
    core.team().login_wait().await.map_err(err)
}

#[tauri::command]
pub async fn team_login_cancel(core: CoreState<'_>) -> CmdResult<()> {
    core.team().login_cancel().await;
    Ok(())
}

/// Signs out: closes team sessions and removes the device key, the
/// certificate, the session and the cached catalog from this machine.
#[tauri::command]
pub async fn team_logout(core: CoreState<'_>) -> CmdResult<TeamStatus> {
    core.team_logout().await.map_err(err)
}

/// The catalog of team servers; `refresh` asks the Team Server first.
#[tauri::command]
pub async fn team_servers(core: CoreState<'_>, refresh: Option<bool>) -> CmdResult<TeamCatalog> {
    core.team()
        .servers(refresh.unwrap_or(false))
        .await
        .map_err(err)
}

/// Syncs the member, the device, the trust, the catalog and the certificate.
#[tauri::command]
pub async fn team_refresh(core: CoreState<'_>) -> CmdResult<TeamStatus> {
    core.team().refresh().await.map_err(err)
}

/// Asks for a new certificate now.
#[tauri::command]
pub async fn team_renew_certificate(core: CoreState<'_>) -> CmdResult<TeamStatus> {
    core.team().renew_certificate().await.map_err(err)
}

/// Opens a terminal on a team server as one of the allowed OS users. The
/// result is an ordinary session: every `session_*`, SFTP and server-tool
/// command works with its id.
#[tauri::command]
pub async fn team_connect(
    core: CoreState<'_>,
    server_id: String,
    os_user: String,
    cols: u16,
    rows: u16,
    on_output: Channel<InvokeResponseBody>,
) -> CmdResult<SessionInfo> {
    if server_id.len() > 128 || os_user.len() > 64 {
        return Err(err(CoreError::invalid("serverId", "too long")));
    }
    core.team_connect(
        server_id,
        os_user,
        cols,
        rows,
        Box::new(ChannelSink(on_output)),
    )
    .await
    .map_err(err)
}
