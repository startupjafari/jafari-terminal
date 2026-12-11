//! Team mode over IPC (docs/teams/CLIENT_IPC.md): sign-in to a team space,
//! its catalog of servers, connecting with the team certificate, sign-out;
//! since phase 2 access on request and «Управление командой». The rules
//! live in `jafari_core::team`; these commands only pass through. Status,
//! catalog and access changes reach the UI as core events
//! (`teamStatusChanged`, `teamCatalogChanged`, `teamAccessChanged`); since
//! phase 3 servers behind the gateway, ending a grant early and
//! «Подготовить сервер» (`teamPrepareProgress`).

use jafari_core::remote::sudo_choice::SudoChoice;
use jafari_core::team::prepare::{TeamPrepareOutcome, TeamPreparePlan};
use jafari_core::team::proto::phase2::{AccessRequest, AccessRequestInput, RequestableAccess};
use jafari_core::team::{TeamAdminOpened, TeamCatalog, TeamLoginInfo, TeamStatus, TeamVia};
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
/// command works with its id. `via` (phase 3) picks the way in for a server
/// reachable both ways; a gateway-only server always goes through the
/// gateway. The session says so in `kind.teamGateway` / `kind.teamRecorded`.
#[tauri::command]
pub async fn team_connect(
    core: CoreState<'_>,
    server_id: String,
    os_user: String,
    via: Option<TeamVia>,
    cols: u16,
    rows: u16,
    on_output: Channel<InvokeResponseBody>,
) -> CmdResult<SessionInfo> {
    if server_id.len() > 128 || os_user.len() > 64 {
        return Err(err(CoreError::invalid("serverId", "too long")));
    }
    core.team_connect_via(
        server_id,
        os_user,
        via.unwrap_or_default(),
        cols,
        rows,
        Box::new(ChannelSink(on_output)),
    )
    .await
    .map_err(err)
}

// ---- phase 2: access on request ------------------------------------------------

/// Longest request id accepted from the UI (ids are UUIDs).
const MAX_ID: usize = 128;

fn check_id(id: &str) -> CmdResult<()> {
    if id.is_empty() || id.len() > MAX_ID {
        return Err(err(CoreError::invalid("id", "not a request id")));
    }
    Ok(())
}

/// What the member may ask for: the just-in-time policies they match.
#[tauri::command]
pub async fn team_access_requestable(core: CoreState<'_>) -> CmdResult<Vec<RequestableAccess>> {
    core.team().access_requestable().await.map_err(err)
}

/// The member's own requests, newest first (fresh from the Team Server).
#[tauri::command]
pub async fn team_access_requests(core: CoreState<'_>) -> CmdResult<Vec<AccessRequest>> {
    core.team().access_requests().await.map_err(err)
}

/// Asks for access to one environment or one group for a while, with a
/// reason. Once approved, the catalog and the certificate follow by
/// themselves (`teamAccessChanged`, `teamCatalogChanged`).
#[tauri::command]
pub async fn team_access_request(
    core: CoreState<'_>,
    input: AccessRequestInput,
) -> CmdResult<AccessRequest> {
    core.team().access_request(input).await.map_err(err)
}

/// Withdraws an own pending request.
#[tauri::command]
pub async fn team_access_cancel(core: CoreState<'_>, id: String) -> CmdResult<AccessRequest> {
    check_id(&id)?;
    core.team().access_cancel(&id).await.map_err(err)
}

/// Pending requests of others awaiting this member's decision.
#[tauri::command]
pub async fn team_access_inbox(core: CoreState<'_>) -> CmdResult<Vec<AccessRequest>> {
    core.team().access_inbox().await.map_err(err)
}

/// Approves or denies a request awaiting this member (never their own).
#[tauri::command]
pub async fn team_access_decide(
    core: CoreState<'_>,
    id: String,
    approve: bool,
    comment: Option<String>,
) -> CmdResult<AccessRequest> {
    check_id(&id)?;
    let comment = comment.unwrap_or_default();
    if comment.len() > 4000 {
        return Err(err(CoreError::invalid("comment", "too long")));
    }
    core.team()
        .access_decide(&id, approve, comment)
        .await
        .map_err(err)
}

/// Running grants of others this member may end early (they approve under
/// the policy, or manage the space).
#[tauri::command]
pub async fn team_access_granted(core: CoreState<'_>) -> CmdResult<Vec<AccessRequest>> {
    core.team().access_granted().await.map_err(err)
}

/// Ends somebody's running grant early (never the member's own: that is
/// `team_access_cancel`). The Team Server decides who may.
#[tauri::command]
pub async fn team_access_end_grant(
    core: CoreState<'_>,
    id: String,
    comment: Option<String>,
) -> CmdResult<AccessRequest> {
    check_id(&id)?;
    let comment = comment.unwrap_or_default();
    if comment.len() > 4000 {
        return Err(err(CoreError::invalid("comment", "too long")));
    }
    core.team()
        .access_end_grant(&id, comment)
        .await
        .map_err(err)
}

// ---- phase 3: «Подготовить сервер» ---------------------------------------------

fn check_prepare(session_id: &str, server_id: &str) -> CmdResult<()> {
    if session_id.is_empty() || session_id.len() > MAX_ID {
        return Err(err(CoreError::invalid("sessionId", "not a session id")));
    }
    if server_id.is_empty() || server_id.len() > MAX_ID {
        return Err(err(CoreError::invalid("serverId", "not a server id")));
    }
    Ok(())
}

/// What preparing the server behind `session_id` (an SSH session of a
/// personal profile) for team access would write and do, and what stands in
/// the way. Owner and administrators only. Changes nothing.
#[tauri::command]
pub async fn team_prepare_plan(
    core: CoreState<'_>,
    session_id: String,
    server_id: String,
) -> CmdResult<TeamPreparePlan> {
    check_prepare(&session_id, &server_id)?;
    core.team_prepare_plan(&session_id, &server_id)
        .await
        .map_err(err)
}

/// Applies the plan: writes the team files, validates and reloads sshd,
/// logs in with the team certificate on a second connection, and restores
/// the previous files when anything fails. Progress: `teamPrepareProgress`.
#[tauri::command]
pub async fn team_prepare_apply(
    core: CoreState<'_>,
    session_id: String,
    server_id: String,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<TeamPrepareOutcome> {
    check_prepare(&session_id, &server_id)?;
    core.team_prepare_apply(&session_id, &server_id, sudo.unwrap_or_default(), confirmed)
        .await
        .map_err(err)
}

// ---- «Управление командой» ------------------------------------------------------

/// Opens the team's web admin in the system browser: signed in with a
/// one-time pass when the role has a console and the space allows it,
/// otherwise its sign-in page. The address never comes back to the UI.
#[tauri::command]
pub async fn team_open_admin<R: Runtime>(
    app: AppHandle<R>,
    core: CoreState<'_>,
) -> CmdResult<TeamAdminOpened> {
    // Checked before a pass is minted: none is wasted on a build that
    // cannot open the browser (the IPC tests build without the opener).
    if app.try_state::<UpdaterReady>().is_none() {
        return Err(err(CoreError::domain(
            "team.browser_unavailable",
            "this build cannot open the browser",
        )));
    }
    let link = core.team().admin_link().await.map_err(err)?;
    app.opener()
        .open_url(link.url.expose(), None::<&str>)
        .map_err(|_| {
            // The opener's message could carry the address.
            err(CoreError::domain(
                "team.browser_unavailable",
                "the system browser could not be opened",
            ))
        })?;
    Ok(link.opened)
}
