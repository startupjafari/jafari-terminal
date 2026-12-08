//! IPC of the automation (ТЗ §30 «Этап 7», ADR-0032): runbooks, plans,
//! runs. Thin wrappers: every rule lives in `jafari_core::remote::automation`.

use std::collections::BTreeMap;
use std::sync::Arc;

use jafari_core::remote::automation::catalog::CommandDto;
use jafari_core::remote::automation::{PlanTarget, RunInfo, RunPlan, Runbook, RunbookInput, Value};
use jafari_core::{Core, CoreError, ErrorPayload};
use tauri::State;

type CmdResult<T> = Result<T, ErrorPayload>;
type CoreState<'a> = State<'a, Arc<Core>>;

fn err(e: CoreError) -> ErrorPayload {
    e.payload()
}

#[tauri::command]
pub fn automation_catalog(core: CoreState<'_>) -> Vec<CommandDto> {
    core.automation_catalog()
}

#[tauri::command]
pub async fn automation_runbooks(core: CoreState<'_>) -> CmdResult<Vec<Runbook>> {
    core.automation_runbooks().await.map_err(err)
}

#[tauri::command]
pub async fn automation_runbook_save(
    core: CoreState<'_>,
    id: Option<String>,
    input: RunbookInput,
) -> CmdResult<Runbook> {
    core.automation_runbook_save(id, input).await.map_err(err)
}

#[tauri::command]
pub async fn automation_runbook_delete(core: CoreState<'_>, id: String) -> CmdResult<bool> {
    core.automation_runbook_delete(id).await.map_err(err)
}

#[tauri::command]
pub async fn automation_plan(
    core: CoreState<'_>,
    runbook_id: String,
    params: BTreeMap<String, Value>,
    targets: Vec<PlanTarget>,
) -> CmdResult<RunPlan> {
    core.automation_plan(runbook_id, params, targets)
        .await
        .map_err(err)
}

#[tauri::command]
pub fn automation_plan_discard(core: CoreState<'_>, plan_id: String) {
    core.automation_plan_discard(&plan_id);
}

/// Async: the run is spawned on the runtime this command runs on.
#[tauri::command]
pub async fn automation_start(
    core: CoreState<'_>,
    plan_id: String,
    confirmed: bool,
    typed: Option<String>,
) -> CmdResult<RunInfo> {
    core.inner()
        .automation_start(&plan_id, confirmed, typed)
        .map_err(err)
}

#[tauri::command]
pub fn automation_cancel(core: CoreState<'_>, run_id: String) -> CmdResult<()> {
    core.automation_cancel(&run_id).map_err(err)
}

#[tauri::command]
pub async fn automation_runs(core: CoreState<'_>) -> CmdResult<Vec<RunInfo>> {
    core.automation_runs().await.map_err(err)
}

#[tauri::command]
pub async fn automation_runs_clear(core: CoreState<'_>) -> CmdResult<()> {
    core.automation_runs_clear().await.map_err(err)
}
