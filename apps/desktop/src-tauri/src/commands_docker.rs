//! IPC commands of the Docker Manager (ТЗ §7). The UI sends typed
//! parameters; scripts are built and checked in `jafari_core::remote::docker`.

use std::sync::Arc;

use jafari_core::remote::docker::parse::{
    DockerActionResult, DockerCleanupPlan, DockerComposeConfig, DockerComposeProject,
    DockerComposeService, DockerContainer, DockerDiskUsage, DockerEnvVar, DockerFileText,
    DockerFsEntry, DockerImage, DockerInfo, DockerNetwork, DockerStats, DockerVolume,
};
use jafari_core::remote::docker::{
    DockerComposeCommand, DockerComposeTarget, DockerContainerAction, DockerImageAction,
    DockerNetworkAction, DockerObjectKind, DockerPruneTarget, DockerVolumeAction,
};
use jafari_core::remote::sudo_choice::SudoChoice;
use jafari_core::{Core, CoreError, ErrorPayload};
use tauri::State;

type CmdResult<T> = Result<T, ErrorPayload>;
type CoreState<'a> = State<'a, Arc<Core>>;

fn err(e: CoreError) -> ErrorPayload {
    e.payload()
}

#[tauri::command]
pub async fn docker_info(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<DockerInfo> {
    core.docker_info(&session_id, sudo).await.map_err(err)
}

#[tauri::command]
pub async fn docker_containers(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerContainer>> {
    core.docker_containers(&session_id, sudo).await.map_err(err)
}

#[tauri::command]
pub async fn docker_stats(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerStats>> {
    core.docker_stats(&session_id, sudo).await.map_err(err)
}

#[tauri::command]
pub async fn docker_images(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerImage>> {
    core.docker_images(&session_id, sudo).await.map_err(err)
}

#[tauri::command]
pub async fn docker_volumes(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerVolume>> {
    core.docker_volumes(&session_id, sudo).await.map_err(err)
}

#[tauri::command]
pub async fn docker_networks(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerNetwork>> {
    core.docker_networks(&session_id, sudo).await.map_err(err)
}

#[tauri::command]
pub async fn docker_disk_usage(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<DockerDiskUsage> {
    core.docker_disk_usage(&session_id, sudo).await.map_err(err)
}

#[tauri::command]
pub async fn docker_inspect(
    core: CoreState<'_>,
    session_id: String,
    kind: DockerObjectKind,
    name: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<String> {
    core.docker_inspect(&session_id, kind, &name, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_container_env(
    core: CoreState<'_>,
    session_id: String,
    container: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerEnvVar>> {
    core.docker_container_env(&session_id, &container, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_container_ls(
    core: CoreState<'_>,
    session_id: String,
    container: String,
    path: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerFsEntry>> {
    core.docker_container_ls(&session_id, &container, &path, sudo)
        .await
        .map_err(err)
}

/// A directory of a volume (read-only, from a throwaway container).
#[tauri::command]
pub async fn docker_volume_ls(
    core: CoreState<'_>,
    session_id: String,
    volume: String,
    path: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerFsEntry>> {
    core.docker_volume_ls(&session_id, &volume, &path, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_container_cat(
    core: CoreState<'_>,
    session_id: String,
    container: String,
    path: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<DockerFileText> {
    core.docker_container_cat(&session_id, &container, &path, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_container_action(
    core: CoreState<'_>,
    session_id: String,
    action: DockerContainerAction,
    ids: Vec<String>,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<DockerActionResult> {
    core.docker_container_action(&session_id, action, &ids, sudo, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_image_action(
    core: CoreState<'_>,
    session_id: String,
    action: DockerImageAction,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<DockerActionResult> {
    core.docker_image_action(&session_id, &action, sudo, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_volume_action(
    core: CoreState<'_>,
    session_id: String,
    action: DockerVolumeAction,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<DockerActionResult> {
    core.docker_volume_action(&session_id, &action, sudo, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_network_action(
    core: CoreState<'_>,
    session_id: String,
    action: DockerNetworkAction,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<DockerActionResult> {
    core.docker_network_action(&session_id, &action, sudo, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_compose_projects(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerComposeProject>> {
    core.docker_compose_projects(&session_id, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_compose_services(
    core: CoreState<'_>,
    session_id: String,
    project: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<Vec<DockerComposeService>> {
    core.docker_compose_services(&session_id, &project, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_compose_config(
    core: CoreState<'_>,
    session_id: String,
    target: DockerComposeTarget,
    sudo: Option<SudoChoice>,
) -> CmdResult<DockerComposeConfig> {
    core.docker_compose_config(&session_id, &target, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_compose_action(
    core: CoreState<'_>,
    session_id: String,
    target: DockerComposeTarget,
    command: DockerComposeCommand,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<DockerActionResult> {
    core.docker_compose_action(&session_id, &target, command, sudo, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_cleanup_plan(
    core: CoreState<'_>,
    session_id: String,
    sudo: Option<SudoChoice>,
) -> CmdResult<DockerCleanupPlan> {
    core.docker_cleanup_plan(&session_id, sudo)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn docker_prune(
    core: CoreState<'_>,
    session_id: String,
    target: DockerPruneTarget,
    sudo: Option<SudoChoice>,
    confirmed: bool,
) -> CmdResult<DockerActionResult> {
    core.docker_prune(&session_id, target, sudo, confirmed)
        .await
        .map_err(err)
}

/// Types `docker exec -it … sh` into the tab's own shell.
#[tauri::command]
pub async fn docker_open_terminal(
    core: CoreState<'_>,
    session_id: String,
    container: String,
    sudo: bool,
) -> CmdResult<()> {
    core.docker_open_terminal(&session_id, &container, sudo)
        .await
        .map_err(err)
}
