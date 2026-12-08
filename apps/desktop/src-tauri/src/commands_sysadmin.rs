//! IPC commands of the sysadmin modules (ADR-0027): users and permissions
//! (ТЗ §16), the scheduler (ТЗ §17), packages (ТЗ §18). Typed input only —
//! the core builds every command line (`jafari_core::remote::sysadmin`).

use jafari_core::Core;
use jafari_core::remote::CommandOutput;
use jafari_core::remote::sysadmin::SudoChoice;
use jafari_core::remote::sysadmin::api::{
    CronRunTarget, KeyChange, PermChange, TimerAction, UserAction,
};
use jafari_core::remote::sysadmin::cron::{CronCheck, CronEdit};
use jafari_core::remote::sysadmin::keys::AuthorizedKeys;
use jafari_core::remote::sysadmin::perms::PathPermissions;
use jafari_core::remote::sysadmin::pkg::{
    PackageDetails, PackageHistory, PackageOverview, PackagePlan, PlanKind, Repository, SearchHit,
};
use jafari_core::remote::sysadmin::sched::{CalendarRuns, SchedulerOverview};
use jafari_core::remote::sysadmin::users::UsersOverview;

use crate::commands::{CmdResult, CoreState, err};

fn sudo(s: Option<SudoChoice>) -> SudoChoice {
    s.unwrap_or_default()
}

// ---- users & permissions ----------------------------------------------------------

#[tauri::command]
pub async fn users_overview(
    core: CoreState<'_>,
    session_id: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<UsersOverview> {
    core.users_overview(&session_id, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn users_action(
    core: CoreState<'_>,
    session_id: String,
    action: UserAction,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.users_action(&session_id, action, sudo(sudo_input), confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn users_keys(
    core: CoreState<'_>,
    session_id: String,
    home: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<AuthorizedKeys> {
    core.users_keys(&session_id, &home, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn users_keys_change(
    core: CoreState<'_>,
    session_id: String,
    change: KeyChange,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.users_keys_change(&session_id, change, sudo(sudo_input), confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn users_perms(
    core: CoreState<'_>,
    session_id: String,
    path: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<PathPermissions> {
    core.perms_read(&session_id, &path, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn users_perms_change(
    core: CoreState<'_>,
    session_id: String,
    change: PermChange,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.perms_change(&session_id, change, sudo(sudo_input), confirmed)
        .await
        .map_err(err)
}

// ---- scheduler ---------------------------------------------------------------------

#[tauri::command]
pub async fn sched_overview(
    core: CoreState<'_>,
    session_id: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<SchedulerOverview> {
    core.sched_overview(&session_id, sudo(sudo_input))
        .await
        .map_err(err)
}

/// The cron builder's live check (no server round trip).
#[tauri::command]
pub fn sched_cron_check(expression: String, now_ms: i64, offset_minutes: i32) -> CronCheck {
    Core::cron_check(&expression, now_ms, offset_minutes)
}

#[tauri::command]
pub async fn sched_cron_edit(
    core: CoreState<'_>,
    session_id: String,
    owner: String,
    checksum: String,
    edit: CronEdit,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.sched_cron_edit(
        &session_id,
        &owner,
        &checksum,
        edit,
        sudo(sudo_input),
        confirmed,
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn sched_cron_run(
    core: CoreState<'_>,
    session_id: String,
    target: CronRunTarget,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<CommandOutput> {
    core.sched_cron_run(&session_id, target, sudo(sudo_input), confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn sched_timer_action(
    core: CoreState<'_>,
    session_id: String,
    unit: String,
    action: TimerAction,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<()> {
    core.sched_timer_action(&session_id, &unit, action, sudo(sudo_input), confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn sched_calendar(
    core: CoreState<'_>,
    session_id: String,
    expressions: Vec<String>,
) -> CmdResult<Vec<CalendarRuns>> {
    core.sched_calendar(&session_id, expressions)
        .await
        .map_err(err)
}

// ---- packages ----------------------------------------------------------------------

#[tauri::command]
pub async fn pkg_overview(
    core: CoreState<'_>,
    session_id: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<PackageOverview> {
    core.pkg_overview(&session_id, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pkg_search(
    core: CoreState<'_>,
    session_id: String,
    query: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<Vec<SearchHit>> {
    core.pkg_search(&session_id, &query, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pkg_details(
    core: CoreState<'_>,
    session_id: String,
    name: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<PackageDetails> {
    core.pkg_details(&session_id, &name, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pkg_repos(
    core: CoreState<'_>,
    session_id: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<Vec<Repository>> {
    core.pkg_repos(&session_id, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pkg_history(
    core: CoreState<'_>,
    session_id: String,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<PackageHistory> {
    core.pkg_history(&session_id, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pkg_plan(
    core: CoreState<'_>,
    session_id: String,
    kind: PlanKind,
    packages: Vec<String>,
    sudo_input: Option<SudoChoice>,
) -> CmdResult<PackagePlan> {
    core.pkg_plan(&session_id, kind, packages, sudo(sudo_input))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pkg_change(
    core: CoreState<'_>,
    session_id: String,
    kind: PlanKind,
    packages: Vec<String>,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<CommandOutput> {
    core.pkg_change(&session_id, kind, packages, sudo(sudo_input), confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn pkg_refresh(
    core: CoreState<'_>,
    session_id: String,
    sudo_input: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<CommandOutput> {
    core.pkg_refresh(&session_id, sudo(sudo_input), confirmed)
        .await
        .map_err(err)
}
