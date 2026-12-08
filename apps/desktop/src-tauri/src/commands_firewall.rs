//! Firewall Manager IPC (ТЗ §15, ADR-0026): typed changes only; the core
//! plans the tool commands, lints them against the SSH connection and makes
//! every change with an automatic rollback unless confirmed.

use std::sync::Arc;

use jafari_core::remote::firewall::{
    ChangeOutcome, ChangeReview, FirewallBackend, FirewallChange, FirewallOverview, FirewallRules,
    ReachState,
};
use jafari_core::remote::sudo_choice::SudoChoice;
use jafari_core::{Core, ErrorPayload};
use tauri::State;

type CmdResult<T> = Result<T, ErrorPayload>;
type CoreState<'a> = State<'a, Arc<Core>>;

fn err(e: jafari_core::CoreError) -> ErrorPayload {
    e.payload()
}

#[tauri::command]
pub async fn firewall_overview(
    core: CoreState<'_>,
    session_id: String,
) -> CmdResult<FirewallOverview> {
    core.firewall_overview(&session_id).await.map_err(err)
}

#[tauri::command]
pub async fn firewall_rules(
    core: CoreState<'_>,
    session_id: String,
    backend: FirewallBackend,
    sudo: Option<SudoChoice>,
) -> CmdResult<FirewallRules> {
    core.firewall_rules(&session_id, backend, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn firewall_review(
    core: CoreState<'_>,
    session_id: String,
    backend: FirewallBackend,
    change: FirewallChange,
    sudo: Option<SudoChoice>,
) -> CmdResult<ChangeReview> {
    core.firewall_review(&session_id, backend, change, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn firewall_apply(
    core: CoreState<'_>,
    session_id: String,
    backend: FirewallBackend,
    change: FirewallChange,
    seconds: u32,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ChangeOutcome> {
    core.firewall_apply(
        &session_id,
        backend,
        change,
        seconds,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn firewall_confirm(
    core: CoreState<'_>,
    session_id: String,
    token: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<ChangeOutcome> {
    core.firewall_confirm(&session_id, &token, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn firewall_rollback(
    core: CoreState<'_>,
    session_id: String,
    token: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<ChangeOutcome> {
    core.firewall_rollback(&session_id, &token, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn firewall_probe_ssh(core: CoreState<'_>, session_id: String) -> CmdResult<ReachState> {
    core.firewall_probe_ssh(&session_id).await.map_err(err)
}

#[tauri::command]
pub async fn firewall_export_local(
    core: CoreState<'_>,
    text: String,
    path: String,
) -> CmdResult<()> {
    core.firewall_export_local(text, path.into())
        .await
        .map_err(err)
}
