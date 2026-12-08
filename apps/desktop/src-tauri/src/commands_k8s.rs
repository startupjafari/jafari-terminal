//! IPC of the Kubernetes Manager (ТЗ §19, ADR-0028). Typed parameters
//! only: the core builds and validates every kubectl line.

use jafari_core::remote::k8s::{
    K8sExecRequest, K8sItems, K8sKind, K8sLogsRequest, K8sManifest, K8sObjectRef, K8sOverview,
    K8sPortForwardRequest, K8sRolloutRevision, K8sSecretValue, K8sTarget, K8sText, K8sUsageRow,
};

use std::sync::Arc;

use jafari_core::{Core, CoreError, ErrorPayload};
use tauri::State;

use crate::commands::CmdResult;

type CoreState<'a> = State<'a, Arc<Core>>;

fn err(e: CoreError) -> ErrorPayload {
    e.payload()
}

/// Contexts, versions and namespaces of the cluster the server reaches.
#[tauri::command]
pub async fn k8s_overview(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
) -> CmdResult<K8sOverview> {
    core.k8s_overview(&session_id, target).await.map_err(err)
}

/// One resource list; no namespace — all of them.
#[tauri::command]
pub async fn k8s_list(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    kind: K8sKind,
    namespace: Option<String>,
) -> CmdResult<K8sItems> {
    core.k8s_list(&session_id, target, kind, namespace)
        .await
        .map_err(err)
}

/// CPU and memory from the Metrics API.
#[tauri::command]
pub async fn k8s_top(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    nodes: bool,
    namespace: Option<String>,
) -> CmdResult<Vec<K8sUsageRow>> {
    core.k8s_top(&session_id, target, nodes, namespace)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn k8s_describe(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
) -> CmdResult<K8sText> {
    core.k8s_describe(&session_id, target, object)
        .await
        .map_err(err)
}

/// The object's YAML (a Secret: JSON with its values masked).
#[tauri::command]
pub async fn k8s_manifest(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
) -> CmdResult<K8sManifest> {
    core.k8s_manifest(&session_id, target, object)
        .await
        .map_err(err)
}

/// The last lines of a container's log.
#[tauri::command]
pub async fn k8s_logs(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    request: K8sLogsRequest,
) -> CmdResult<K8sText> {
    core.k8s_logs(&session_id, target, request)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn k8s_rollout_history(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
) -> CmdResult<Vec<K8sRolloutRevision>> {
    core.k8s_rollout_history(&session_id, target, object)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn k8s_scale(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
    replicas: u32,
    confirmed: bool,
) -> CmdResult<()> {
    core.k8s_scale(&session_id, target, object, replicas, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn k8s_rollout_restart(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
    confirmed: bool,
) -> CmdResult<()> {
    core.k8s_rollout_restart(&session_id, target, object, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn k8s_rollout_undo(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
    revision: Option<u32>,
    confirmed: bool,
) -> CmdResult<()> {
    core.k8s_rollout_undo(&session_id, target, object, revision, confirmed)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn k8s_delete(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
    confirmed: bool,
) -> CmdResult<()> {
    core.k8s_delete(&session_id, target, object, confirmed)
        .await
        .map_err(err)
}

/// One decoded value of a Secret, shown on request and journaled.
#[tauri::command]
pub async fn k8s_secret_reveal(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    namespace: String,
    name: String,
    key: String,
    confirmed: bool,
) -> CmdResult<K8sSecretValue> {
    core.k8s_secret_reveal(&session_id, target, namespace, name, key, confirmed)
        .await
        .map_err(err)
}

/// A shell in a container, typed into `terminal_id` (a terminal of the
/// same server); without one it only checks and returns the line.
#[tauri::command]
pub async fn k8s_exec(
    core: CoreState<'_>,
    session_id: String,
    terminal_id: Option<String>,
    target: K8sTarget,
    request: K8sExecRequest,
    confirmed: bool,
) -> CmdResult<String> {
    core.k8s_exec(&session_id, terminal_id, target, request, confirmed)
        .await
        .map_err(err)
}

/// `kubectl port-forward` on the server's loopback, typed into
/// `terminal_id` like exec; without one it only checks.
#[tauri::command]
pub async fn k8s_port_forward(
    core: CoreState<'_>,
    session_id: String,
    terminal_id: Option<String>,
    target: K8sTarget,
    request: K8sPortForwardRequest,
    confirmed: bool,
) -> CmdResult<String> {
    core.k8s_port_forward(&session_id, terminal_id, target, request, confirmed)
        .await
        .map_err(err)
}

/// What an edited manifest would change (`kubectl diff`).
#[tauri::command]
pub async fn k8s_diff(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
    yaml: String,
) -> CmdResult<K8sText> {
    core.k8s_diff(&session_id, target, object, yaml)
        .await
        .map_err(err)
}

/// The edited manifest replaces the object (`kubectl replace`).
#[tauri::command]
pub async fn k8s_replace(
    core: CoreState<'_>,
    session_id: String,
    target: K8sTarget,
    object: K8sObjectRef,
    yaml: String,
    confirmed: bool,
) -> CmdResult<()> {
    core.k8s_replace(&session_id, target, object, yaml, confirmed)
        .await
        .map_err(err)
}
