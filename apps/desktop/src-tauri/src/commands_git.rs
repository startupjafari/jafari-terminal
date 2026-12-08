//! IPC commands of the Git manager (ТЗ §20): typed parameters in, typed
//! results out; the scripts and their checks live in `jafari_core::remote::git`.

use jafari_core::remote::git::ci::{CiConfig, CiConfigInput, CiJob, CiLog, CiPipeline, CiSettings};
use jafari_core::remote::git::{
    GitActionResult, GitDiff, GitDiffTarget, GitDiscovery, GitFilesAction, GitLogPage, GitOverview,
    GitStashAction, GitSyncAction,
};

use crate::commands::{CmdResult, CoreState, err};

#[tauri::command]
pub async fn git_discover(
    core: CoreState<'_>,
    session_id: String,
    extra_roots: Vec<String>,
) -> CmdResult<GitDiscovery> {
    core.git_discover(&session_id, extra_roots)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_repo_add(
    core: CoreState<'_>,
    session_id: String,
    path: String,
) -> CmdResult<Vec<String>> {
    core.git_add_repo(&session_id, path).await.map_err(err)
}

#[tauri::command]
pub async fn git_repo_remove(
    core: CoreState<'_>,
    session_id: String,
    path: String,
) -> CmdResult<Vec<String>> {
    core.git_remove_repo(&session_id, path).await.map_err(err)
}

#[tauri::command]
pub async fn git_overview(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
) -> CmdResult<GitOverview> {
    core.git_overview(&session_id, &repo).await.map_err(err)
}

#[tauri::command]
pub async fn git_log(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    skip: u32,
    limit: u32,
    all: bool,
) -> CmdResult<GitLogPage> {
    core.git_log(&session_id, &repo, skip, limit, all)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_diff(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    target: GitDiffTarget,
) -> CmdResult<GitDiff> {
    core.git_diff(&session_id, &repo, target).await.map_err(err)
}

#[tauri::command]
pub async fn git_files(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    action: GitFilesAction,
    paths: Vec<String>,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_files(&session_id, &repo, action, paths, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_commit(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    message: String,
    amend: bool,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_commit(&session_id, &repo, message, amend, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_sync(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    action: GitSyncAction,
    set_upstream: Option<(String, String)>,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_sync(&session_id, &repo, action, set_upstream, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_checkout(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    branch: String,
    track: Option<String>,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_checkout(&session_id, &repo, branch, track, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_branch_create(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    name: String,
    start: Option<String>,
    checkout: bool,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_branch_create(&session_id, &repo, name, start, checkout, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_branch_delete(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    name: String,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_branch_delete(&session_id, &repo, name, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_stash_push(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    message: String,
    untracked: bool,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_stash_push(&session_id, &repo, message, untracked, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn git_stash(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    action: GitStashAction,
    index: u32,
    confirmed: bool,
) -> CmdResult<GitActionResult> {
    core.git_stash(&session_id, &repo, action, index, confirmed)
        .await
        .map_err(err)
}

// ---- CI/CD ----------------------------------------------------------------------------

#[tauri::command]
pub async fn ci_settings(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    remote_url: Option<String>,
) -> CmdResult<CiSettings> {
    core.ci_settings(&session_id, &repo, remote_url)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn ci_config_save(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    input: CiConfigInput,
) -> CmdResult<CiConfig> {
    core.ci_config_save(&session_id, repo, input)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn ci_config_delete(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
) -> CmdResult<()> {
    core.ci_config_delete(&session_id, repo).await.map_err(err)
}

#[tauri::command]
pub async fn ci_pipelines(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
) -> CmdResult<Vec<CiPipeline>> {
    core.ci_pipelines(&session_id, &repo).await.map_err(err)
}

#[tauri::command]
pub async fn ci_jobs(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    pipeline: String,
) -> CmdResult<Vec<CiJob>> {
    core.ci_jobs(&session_id, &repo, &pipeline)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn ci_log(
    core: CoreState<'_>,
    session_id: String,
    repo: String,
    pipeline: String,
    job: String,
) -> CmdResult<CiLog> {
    core.ci_log(&session_id, &repo, &pipeline, &job)
        .await
        .map_err(err)
}
