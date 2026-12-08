//! IPC of the system tools (Stage 3b, ADR-0024): services (ТЗ §8),
//! processes (§9), storage and the disk analyzer (§13), archives (§5).
//! Thin wrappers: every rule lives in `jafari_core::remote::system`.

use std::sync::Arc;

use jafari_core::remote::system::archive::{ArchiveFormat, ArchiveListing};
use jafari_core::remote::system::processes::{ProcessDetail, ProcessTable, Signal};
use jafari_core::remote::system::services::{ServiceAction, ServiceDetail, ServiceList};
use jafari_core::remote::system::storage::{
    DirUsage, DockerUsage, ScanKind, ScanResult, StorageOverview,
};
use jafari_core::remote::system::{ActionOutcome, SudoChoice};
use jafari_core::{Core, CoreError, ErrorPayload};
use tauri::State;

type CmdResult<T> = Result<T, ErrorPayload>;
type CoreState<'a> = State<'a, Arc<Core>>;

fn err(e: CoreError) -> ErrorPayload {
    e.payload()
}

// ---- services (ТЗ §8) ---------------------------------------------------------------

#[tauri::command]
pub async fn services_list(core: CoreState<'_>, session_id: String) -> CmdResult<ServiceList> {
    core.services_list(&session_id).await.map_err(err)
}

#[tauri::command]
pub async fn service_detail(
    core: CoreState<'_>,
    session_id: String,
    unit: String,
) -> CmdResult<ServiceDetail> {
    core.service_detail(&session_id, &unit).await.map_err(err)
}

#[tauri::command]
pub async fn service_action(
    core: CoreState<'_>,
    session_id: String,
    unit: String,
    action: ServiceAction,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ActionOutcome> {
    core.service_action(
        &session_id,
        &unit,
        action,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn services_daemon_reload(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ActionOutcome> {
    core.services_daemon_reload(&session_id, sudo.unwrap_or_default(), confirmed)
        .await
        .map_err(err)
}

// ---- processes (ТЗ §9) --------------------------------------------------------------

#[tauri::command]
pub async fn processes_list(core: CoreState<'_>, session_id: String) -> CmdResult<ProcessTable> {
    core.processes_list(&session_id).await.map_err(err)
}

#[tauri::command]
pub async fn process_detail(
    core: CoreState<'_>,
    session_id: String,
    pid: u32,
    sudo: Option<SudoChoice>,
) -> CmdResult<ProcessDetail> {
    core.process_detail(&session_id, pid, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn process_signal(
    core: CoreState<'_>,
    session_id: String,
    pids: Vec<u32>,
    signal: Signal,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ActionOutcome> {
    core.process_signal(
        &session_id,
        &pids,
        signal,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn process_renice(
    core: CoreState<'_>,
    session_id: String,
    pid: u32,
    nice: i32,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ActionOutcome> {
    core.process_renice(&session_id, pid, nice, sudo.unwrap_or_default(), confirmed)
        .await
        .map_err(err)
}

// ---- storage (ТЗ §13) ---------------------------------------------------------------

#[tauri::command]
pub async fn storage_overview(
    core: CoreState<'_>,
    session_id: String,
) -> CmdResult<StorageOverview> {
    core.storage_overview(&session_id).await.map_err(err)
}

#[tauri::command]
pub async fn storage_usage(
    core: CoreState<'_>,
    session_id: String,
    path: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<DirUsage> {
    core.storage_usage(&session_id, &path, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn storage_scan(
    core: CoreState<'_>,
    session_id: String,
    kind: ScanKind,
    path: Option<String>,
    min_mb: Option<u32>,
    sudo: Option<SudoChoice>,
) -> CmdResult<ScanResult> {
    core.storage_scan(&session_id, kind, path, min_mb, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn storage_docker(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerUsage>> {
    core.storage_docker(&session_id, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn storage_remove_files(
    core: CoreState<'_>,
    session_id: String,
    paths: Vec<String>,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ActionOutcome> {
    core.storage_remove_files(&session_id, &paths, sudo.unwrap_or_default(), confirmed)
        .await
        .map_err(err)
}

// ---- archives (ТЗ §5) ---------------------------------------------------------------

#[tauri::command]
pub async fn archive_list(
    core: CoreState<'_>,
    session_id: String,
    path: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<ArchiveListing> {
    core.archive_list(&session_id, &path, sudo.unwrap_or_default())
        .await
        .map_err(err)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn archive_create(
    core: CoreState<'_>,
    session_id: String,
    dir: String,
    names: Vec<String>,
    dest: String,
    format: ArchiveFormat,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ActionOutcome> {
    core.archive_create(
        &session_id,
        &dir,
        &names,
        &dest,
        format,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn archive_extract(
    core: CoreState<'_>,
    session_id: String,
    path: String,
    dest: String,
    overwrite: bool,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<ActionOutcome> {
    core.archive_extract(
        &session_id,
        &path,
        &dest,
        overwrite,
        sudo.unwrap_or_default(),
        confirmed,
    )
    .await
    .map_err(err)
}
