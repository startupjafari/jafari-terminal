//! Parsers of `kubectl … -o json` (and the few text outputs kubectl has no
//! JSON for: `top`, `rollout history`) into the typed rows the UI shows.
//!
//! Every field is optional on the wire: a parser reads what is there and
//! never fails on a missing field (old clusters, CRD-backed fields, a
//! controller that has not reported yet). Secret values never leave this
//! module: a Secret row carries key names and sizes only.

use serde::Serialize;
use serde_json::Value;
use ts_rs::TS;

use super::util::{arr, b, base64_len, bytes, map_text, millicores, s, str_or, time, u, u32_at};
use crate::{CoreError, CoreResult};

/// Most events kept (newest first): a busy namespace has thousands.
pub const MAX_EVENTS: usize = 2000;

/// A traffic-light summary of a row, so the UI colours it the same way
/// everywhere.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum K8sHealth {
    /// Running as desired.
    Ok,
    /// Being created, scheduled, rolled out or terminated.
    Pending,
    /// Works partly (not every replica ready, restarts).
    Warning,
    /// Failed, crash-looping, cannot pull its image.
    Failed,
    /// Finished (a completed pod or job), or nothing asked for (0 replicas).
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sNamespaceRow {
    pub name: String,
    pub phase: String,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sNodeRow {
    pub name: String,
    pub ready: bool,
    /// `Ready`, `NotReady`, `Unknown`, with `,SchedulingDisabled` when cordoned.
    pub status: String,
    pub roles: Vec<String>,
    pub version: String,
    pub internal_ip: Option<String>,
    pub os_image: String,
    pub kernel: String,
    pub runtime: String,
    pub arch: String,
    /// Allocatable CPU, millicores.
    #[ts(type = "number | null")]
    pub cpu_millis: Option<u64>,
    /// Allocatable memory, bytes.
    #[ts(type = "number | null")]
    pub memory_bytes: Option<u64>,
    pub pods: Option<u32>,
    pub taints: u32,
    pub unschedulable: bool,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
    pub health: K8sHealth,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sPodRow {
    pub name: String,
    pub namespace: String,
    pub phase: String,
    /// What `kubectl get pods` shows in STATUS (CrashLoopBackOff, Init:0/1,
    /// Terminating …).
    pub status: String,
    pub ready: u32,
    pub total: u32,
    pub restarts: u32,
    pub node: Option<String>,
    pub ip: Option<String>,
    pub containers: Vec<String>,
    pub init_containers: Vec<String>,
    /// `ReplicaSet/web-5cd8d4fcd6`, `Job/migrate` …
    pub owner: Option<String>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
    pub health: K8sHealth,
}

/// Deployments, StatefulSets and DaemonSets: desired against ready.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sWorkloadRow {
    pub name: String,
    pub namespace: String,
    pub desired: u32,
    pub ready: u32,
    pub updated: u32,
    pub available: u32,
    pub images: Vec<String>,
    pub selector: String,
    pub paused: bool,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
    pub health: K8sHealth,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sJobRow {
    pub name: String,
    pub namespace: String,
    pub completions: u32,
    pub succeeded: u32,
    pub failed: u32,
    pub active: u32,
    /// `Complete`, `Failed`, `Suspended`, `Running`.
    pub status: String,
    /// The CronJob that created it.
    pub owner: Option<String>,
    #[ts(type = "number | null")]
    pub started: Option<i64>,
    #[ts(type = "number | null")]
    pub duration_ms: Option<i64>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
    pub health: K8sHealth,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sCronJobRow {
    pub name: String,
    pub namespace: String,
    pub schedule: String,
    pub time_zone: Option<String>,
    pub suspend: bool,
    pub active: u32,
    #[ts(type = "number | null")]
    pub last_schedule: Option<i64>,
    #[ts(type = "number | null")]
    pub last_success: Option<i64>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sServiceRow {
    pub name: String,
    pub namespace: String,
    /// ClusterIP, NodePort, LoadBalancer, ExternalName.
    pub service_type: String,
    pub cluster_ip: Option<String>,
    /// External IPs and load-balancer addresses.
    pub external: Vec<String>,
    /// `80/TCP`, `8080:30080/TCP` (port:nodePort).
    pub ports: Vec<String>,
    pub selector: String,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sIngressRule {
    pub host: String,
    pub path: String,
    /// `service:port`.
    pub backend: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sIngressRow {
    pub name: String,
    pub namespace: String,
    pub class: Option<String>,
    pub hosts: Vec<String>,
    pub addresses: Vec<String>,
    pub tls: bool,
    pub rules: Vec<K8sIngressRule>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sDataKey {
    pub name: String,
    /// Bytes of the (decoded) value.
    #[ts(type = "number")]
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sConfigMapRow {
    pub name: String,
    pub namespace: String,
    pub keys: Vec<K8sDataKey>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
}

/// A Secret without its values (ТЗ §26: secrets masked).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sSecretRow {
    pub name: String,
    pub namespace: String,
    pub secret_type: String,
    pub keys: Vec<K8sDataKey>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sPvRow {
    pub name: String,
    #[ts(type = "number | null")]
    pub capacity: Option<u64>,
    pub access_modes: Vec<String>,
    pub reclaim_policy: String,
    pub status: String,
    /// `namespace/name` of the claim bound to it.
    pub claim: Option<String>,
    pub storage_class: Option<String>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
    pub health: K8sHealth,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sPvcRow {
    pub name: String,
    pub namespace: String,
    pub status: String,
    pub volume: Option<String>,
    #[ts(type = "number | null")]
    pub capacity: Option<u64>,
    /// Requested size (before it is bound).
    #[ts(type = "number | null")]
    pub requested: Option<u64>,
    pub access_modes: Vec<String>,
    pub storage_class: Option<String>,
    #[ts(type = "number | null")]
    pub created: Option<i64>,
    pub health: K8sHealth,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sEventRow {
    /// Unique within the list (namespace/name of the Event object).
    pub id: String,
    pub namespace: String,
    /// `Normal` or `Warning`.
    pub event_type: String,
    pub reason: String,
    pub message: String,
    pub object_kind: String,
    pub object_name: String,
    pub count: u32,
    pub source: String,
    #[ts(type = "number | null")]
    pub last_seen: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sHelmRelease {
    pub name: String,
    pub namespace: String,
    pub revision: u32,
    #[ts(type = "number | null")]
    pub updated: Option<i64>,
    pub status: String,
    pub chart: String,
    pub app_version: String,
}

/// A resource list as the UI asked for it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", content = "items", rename_all = "camelCase")]
#[ts(export)]
pub enum K8sItems {
    Namespaces(Vec<K8sNamespaceRow>),
    Nodes(Vec<K8sNodeRow>),
    Pods(Vec<K8sPodRow>),
    Deployments(Vec<K8sWorkloadRow>),
    StatefulSets(Vec<K8sWorkloadRow>),
    DaemonSets(Vec<K8sWorkloadRow>),
    Jobs(Vec<K8sJobRow>),
    CronJobs(Vec<K8sCronJobRow>),
    Services(Vec<K8sServiceRow>),
    Ingresses(Vec<K8sIngressRow>),
    ConfigMaps(Vec<K8sConfigMapRow>),
    Secrets(Vec<K8sSecretRow>),
    PersistentVolumes(Vec<K8sPvRow>),
    PersistentVolumeClaims(Vec<K8sPvcRow>),
    Events(Vec<K8sEventRow>),
    HelmReleases(Vec<K8sHelmRelease>),
}

/// CPU and memory of a pod or node from the Metrics API (`kubectl top`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sUsageRow {
    /// Empty for nodes.
    pub namespace: String,
    pub name: String,
    #[ts(type = "number | null")]
    pub cpu_millis: Option<u64>,
    #[ts(type = "number | null")]
    pub memory_bytes: Option<u64>,
    /// Nodes: percent of allocatable.
    pub cpu_percent: Option<u32>,
    pub memory_percent: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sRolloutRevision {
    pub revision: u32,
    pub change_cause: Option<String>,
}

// ---- parsing ---------------------------------------------------------------------

fn bad_output(what: &str, e: impl std::fmt::Display) -> CoreError {
    CoreError::domain(
        "k8s.bad_output",
        format!("kubectl output for {what} is not what was expected: {e}"),
    )
}

/// The `items` of a `kubectl get … -o json` list.
pub fn items(json: &str, what: &str) -> CoreResult<Vec<Value>> {
    let v: Value = serde_json::from_str(json).map_err(|e| bad_output(what, e))?;
    match v.get("items") {
        Some(Value::Array(a)) => Ok(a.clone()),
        Some(Value::Null) | None if v.get("kind").and_then(Value::as_str) == Some("List") => {
            Ok(Vec::new())
        }
        _ => Err(bad_output(what, "no items")),
    }
}

fn name(v: &Value) -> String {
    str_or(v, "/metadata/name", "")
}

fn ns(v: &Value) -> String {
    str_or(v, "/metadata/namespace", "")
}

fn created(v: &Value) -> Option<i64> {
    time(v, "/metadata/creationTimestamp")
}

fn strings(v: &Value, ptr: &str) -> Vec<String> {
    arr(v, ptr)
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

pub fn namespaces(json: &str) -> CoreResult<Vec<K8sNamespaceRow>> {
    Ok(items(json, "namespaces")?
        .iter()
        .map(|v| K8sNamespaceRow {
            name: name(v),
            phase: str_or(v, "/status/phase", ""),
            created: created(v),
        })
        .collect())
}

pub fn nodes(json: &str) -> CoreResult<Vec<K8sNodeRow>> {
    Ok(items(json, "nodes")?
        .iter()
        .map(|v| {
            let ready_cond = arr(v, "/status/conditions")
                .iter()
                .find(|c| c.get("type").and_then(Value::as_str) == Some("Ready"))
                .and_then(|c| c.get("status").and_then(Value::as_str))
                .unwrap_or("Unknown");
            let ready = ready_cond == "True";
            let unschedulable = b(v, "/spec/unschedulable");
            let mut status = match ready_cond {
                "True" => "Ready",
                "False" => "NotReady",
                _ => "Unknown",
            }
            .to_owned();
            if unschedulable {
                status.push_str(",SchedulingDisabled");
            }
            let mut roles: Vec<String> = v
                .pointer("/metadata/labels")
                .and_then(Value::as_object)
                .map(|m| {
                    m.keys()
                        .filter_map(|k| k.strip_prefix("node-role.kubernetes.io/"))
                        .filter(|r| !r.is_empty())
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            roles.sort();
            let internal_ip = arr(v, "/status/addresses")
                .iter()
                .find(|a| a.get("type").and_then(Value::as_str) == Some("InternalIP"))
                .and_then(|a| s(a, "/address"));
            let alloc = |k: &str| {
                s(v, &format!("/status/allocatable/{k}"))
                    .or_else(|| s(v, &format!("/status/capacity/{k}")))
            };
            K8sNodeRow {
                name: name(v),
                ready,
                status,
                roles,
                version: str_or(v, "/status/nodeInfo/kubeletVersion", ""),
                internal_ip,
                os_image: str_or(v, "/status/nodeInfo/osImage", ""),
                kernel: str_or(v, "/status/nodeInfo/kernelVersion", ""),
                runtime: str_or(v, "/status/nodeInfo/containerRuntimeVersion", ""),
                arch: str_or(v, "/status/nodeInfo/architecture", ""),
                cpu_millis: alloc("cpu").as_deref().and_then(millicores),
                memory_bytes: alloc("memory").as_deref().and_then(bytes),
                pods: alloc("pods").and_then(|p| p.parse().ok()),
                taints: u32::try_from(arr(v, "/spec/taints").len()).unwrap_or(u32::MAX),
                unschedulable,
                created: created(v),
                health: match (ready, unschedulable) {
                    (true, false) => K8sHealth::Ok,
                    (true, true) => K8sHealth::Warning,
                    _ => K8sHealth::Failed,
                },
            }
        })
        .collect())
}

/// The STATUS column of `kubectl get pods` (kubectl's own printer logic:
/// init containers first, then the last container with a reason).
fn pod_status(v: &Value) -> (String, u32, u32) {
    let phase = str_or(v, "/status/phase", "Unknown");
    let mut reason = s(v, "/status/reason").unwrap_or_else(|| phase.clone());
    let mut restarts = 0u32;
    let mut ready = 0u32;
    let mut initializing = false;
    let init_specs = arr(v, "/spec/initContainers");
    for (i, c) in arr(v, "/status/initContainerStatuses").iter().enumerate() {
        restarts = restarts.saturating_add(u32_at(c, "/restartCount"));
        // A restartable init container (sidecar) that started counts as running.
        let sidecar = init_specs
            .iter()
            .find(|sp| sp.get("name") == c.get("name"))
            .and_then(|sp| sp.get("restartPolicy").and_then(Value::as_str))
            == Some("Always");
        if sidecar && b(c, "/started") {
            continue;
        }
        if let Some(t) = c.pointer("/state/terminated") {
            if u(t, "/exitCode") == Some(0) {
                continue;
            }
            reason = match s(t, "/reason") {
                Some(r) => format!("Init:{r}"),
                None => match u(t, "/signal").filter(|n| *n != 0) {
                    Some(sig) => format!("Init:Signal:{sig}"),
                    None => format!("Init:ExitCode:{}", u(t, "/exitCode").unwrap_or(0)),
                },
            };
        } else if let Some(r) = s(c, "/state/waiting/reason").filter(|r| r != "PodInitializing") {
            reason = format!("Init:{r}");
        } else {
            reason = format!("Init:{i}/{}", init_specs.len());
        }
        initializing = true;
        break;
    }
    if !initializing {
        let mut has_running = false;
        for c in arr(v, "/status/containerStatuses").iter().rev() {
            restarts = restarts.saturating_add(u32_at(c, "/restartCount"));
            if let Some(r) = s(c, "/state/waiting/reason") {
                reason = r;
            } else if let Some(t) = c.pointer("/state/terminated") {
                reason = match s(t, "/reason") {
                    Some(r) => r,
                    None => match u(t, "/signal").filter(|n| *n != 0) {
                        Some(sig) => format!("Signal:{sig}"),
                        None => format!("ExitCode:{}", u(t, "/exitCode").unwrap_or(0)),
                    },
                };
            } else if b(c, "/ready") && c.pointer("/state/running").is_some() {
                has_running = true;
            }
            if b(c, "/ready") {
                ready += 1;
            }
        }
        if reason == "Completed" && has_running {
            let pod_ready = arr(v, "/status/conditions").iter().any(|c| {
                c.get("type").and_then(Value::as_str) == Some("Ready")
                    && c.get("status").and_then(Value::as_str) == Some("True")
            });
            reason = if pod_ready { "Running" } else { "NotReady" }.to_owned();
        }
    } else {
        ready = arr(v, "/status/containerStatuses")
            .iter()
            .filter(|c| b(c, "/ready"))
            .count() as u32;
    }
    if v.pointer("/metadata/deletionTimestamp")
        .is_some_and(|d| !d.is_null())
    {
        if s(v, "/status/reason").as_deref() == Some("NodeLost") {
            reason = "Unknown".to_owned();
        } else if phase != "Succeeded" && phase != "Failed" {
            reason = "Terminating".to_owned();
        }
    }
    (reason, ready, restarts)
}

fn pod_health(status: &str, ready: u32, total: u32, restarts: u32) -> K8sHealth {
    const FAILED: &[&str] = &[
        "Error",
        "Failed",
        "BackOff",
        "CrashLoopBackOff",
        "ErrImagePull",
        "ImagePullBackOff",
        "InvalidImageName",
        "CreateContainerConfigError",
        "CreateContainerError",
        "RunContainerError",
        "OOMKilled",
        "Evicted",
        "ContainerStatusUnknown",
        "Unknown",
        "NodeLost",
    ];
    if FAILED.contains(&status)
        || status.starts_with("ExitCode:")
        || status.starts_with("Signal:")
        || status.starts_with("Init:")
            && !status
                .trim_start_matches("Init:")
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit())
    {
        return K8sHealth::Failed;
    }
    match status {
        "Completed" | "Succeeded" => K8sHealth::Done,
        "Running" if ready == total && restarts == 0 => K8sHealth::Ok,
        "Running" if ready == total => K8sHealth::Warning,
        "Running" | "NotReady" => K8sHealth::Warning,
        _ => K8sHealth::Pending,
    }
}

pub fn pods(json: &str) -> CoreResult<Vec<K8sPodRow>> {
    Ok(items(json, "pods")?
        .iter()
        .map(|v| {
            let (status, ready, restarts) = pod_status(v);
            let containers: Vec<String> = arr(v, "/spec/containers")
                .iter()
                .filter_map(|c| s(c, "/name"))
                .collect();
            let total = u32::try_from(containers.len()).unwrap_or(u32::MAX);
            let owner = arr(v, "/metadata/ownerReferences")
                .iter()
                .find(|o| b(o, "/controller"))
                .or_else(|| arr(v, "/metadata/ownerReferences").first())
                .map(|o| format!("{}/{}", str_or(o, "/kind", "?"), str_or(o, "/name", "?")));
            K8sPodRow {
                name: name(v),
                namespace: ns(v),
                phase: str_or(v, "/status/phase", "Unknown"),
                health: pod_health(&status, ready, total, restarts),
                status,
                ready,
                total,
                restarts,
                node: s(v, "/spec/nodeName"),
                ip: s(v, "/status/podIP"),
                containers,
                init_containers: arr(v, "/spec/initContainers")
                    .iter()
                    .filter_map(|c| s(c, "/name"))
                    .collect(),
                owner,
                created: created(v),
            }
        })
        .collect())
}

fn workload_health(desired: u32, ready: u32, updated: u32) -> K8sHealth {
    if desired == 0 {
        K8sHealth::Done
    } else if ready >= desired && updated >= desired {
        K8sHealth::Ok
    } else if ready == 0 {
        K8sHealth::Failed
    } else {
        K8sHealth::Warning
    }
}

fn images(v: &Value) -> Vec<String> {
    arr(v, "/spec/template/spec/containers")
        .iter()
        .filter_map(|c| s(c, "/image"))
        .collect()
}

/// `kind`: `deployments`, `statefulSets` or `daemonSets` (field names differ).
pub fn workloads(json: &str, daemon: bool) -> CoreResult<Vec<K8sWorkloadRow>> {
    Ok(items(json, "workloads")?
        .iter()
        .map(|v| {
            let (desired, ready, updated, available) = if daemon {
                (
                    u32_at(v, "/status/desiredNumberScheduled"),
                    u32_at(v, "/status/numberReady"),
                    u32_at(v, "/status/updatedNumberScheduled"),
                    u32_at(v, "/status/numberAvailable"),
                )
            } else {
                // `spec.replicas` defaults to 1 when unset.
                let desired = u(v, "/spec/replicas").map_or(1, |n| u32::try_from(n).unwrap_or(0));
                (
                    desired,
                    u32_at(v, "/status/readyReplicas"),
                    u32_at(v, "/status/updatedReplicas"),
                    u32_at(v, "/status/availableReplicas"),
                )
            };
            K8sWorkloadRow {
                name: name(v),
                namespace: ns(v),
                desired,
                ready,
                updated,
                available,
                images: images(v),
                selector: map_text(v, "/spec/selector/matchLabels"),
                paused: b(v, "/spec/paused"),
                created: created(v),
                health: workload_health(desired, ready, updated),
            }
        })
        .collect())
}

fn condition_true(v: &Value, kind: &str) -> bool {
    arr(v, "/status/conditions").iter().any(|c| {
        c.get("type").and_then(Value::as_str) == Some(kind)
            && c.get("status").and_then(Value::as_str) == Some("True")
    })
}

pub fn jobs(json: &str) -> CoreResult<Vec<K8sJobRow>> {
    Ok(items(json, "jobs")?
        .iter()
        .map(|v| {
            let (status, health) = if condition_true(v, "Complete") {
                ("Complete", K8sHealth::Done)
            } else if condition_true(v, "Failed") {
                ("Failed", K8sHealth::Failed)
            } else if b(v, "/spec/suspend") || condition_true(v, "Suspended") {
                ("Suspended", K8sHealth::Done)
            } else {
                ("Running", K8sHealth::Pending)
            };
            let started = time(v, "/status/startTime");
            let finished = time(v, "/status/completionTime").or_else(|| {
                // A failed job has no completion time: its Failed condition.
                arr(v, "/status/conditions")
                    .iter()
                    .find(|c| c.get("type").and_then(Value::as_str) == Some("Failed"))
                    .and_then(|c| time(c, "/lastTransitionTime"))
            });
            K8sJobRow {
                name: name(v),
                namespace: ns(v),
                completions: u(v, "/spec/completions")
                    .map_or(1, |n| u32::try_from(n).unwrap_or(u32::MAX)),
                succeeded: u32_at(v, "/status/succeeded"),
                failed: u32_at(v, "/status/failed"),
                active: u32_at(v, "/status/active"),
                status: status.to_owned(),
                owner: arr(v, "/metadata/ownerReferences")
                    .iter()
                    .find(|o| o.get("kind").and_then(Value::as_str) == Some("CronJob"))
                    .and_then(|o| s(o, "/name")),
                duration_ms: started.zip(finished).map(|(a, b)| b - a),
                started,
                created: created(v),
                health,
            }
        })
        .collect())
}

pub fn cronjobs(json: &str) -> CoreResult<Vec<K8sCronJobRow>> {
    Ok(items(json, "cronjobs")?
        .iter()
        .map(|v| K8sCronJobRow {
            name: name(v),
            namespace: ns(v),
            schedule: str_or(v, "/spec/schedule", ""),
            time_zone: s(v, "/spec/timeZone"),
            suspend: b(v, "/spec/suspend"),
            active: u32::try_from(arr(v, "/status/active").len()).unwrap_or(u32::MAX),
            last_schedule: time(v, "/status/lastScheduleTime"),
            last_success: time(v, "/status/lastSuccessfulTime"),
            created: created(v),
        })
        .collect())
}

fn lb_addresses(v: &Value) -> Vec<String> {
    arr(v, "/status/loadBalancer/ingress")
        .iter()
        .filter_map(|i| s(i, "/ip").or_else(|| s(i, "/hostname")))
        .collect()
}

pub fn services(json: &str) -> CoreResult<Vec<K8sServiceRow>> {
    Ok(items(json, "services")?
        .iter()
        .map(|v| {
            let mut external = strings(v, "/spec/externalIPs");
            external.extend(lb_addresses(v));
            if let Some(n) = s(v, "/spec/externalName") {
                external.push(n);
            }
            let ports = arr(v, "/spec/ports")
                .iter()
                .map(|p| {
                    let port = u(p, "/port").unwrap_or(0);
                    let proto = str_or(p, "/protocol", "TCP");
                    match u(p, "/nodePort") {
                        Some(np) => format!("{port}:{np}/{proto}"),
                        None => format!("{port}/{proto}"),
                    }
                })
                .collect();
            K8sServiceRow {
                name: name(v),
                namespace: ns(v),
                service_type: str_or(v, "/spec/type", "ClusterIP"),
                cluster_ip: s(v, "/spec/clusterIP"),
                external,
                ports,
                selector: map_text(v, "/spec/selector"),
                created: created(v),
            }
        })
        .collect())
}

pub fn ingresses(json: &str) -> CoreResult<Vec<K8sIngressRow>> {
    Ok(items(json, "ingresses")?
        .iter()
        .map(|v| {
            let mut hosts = Vec::new();
            let mut rules = Vec::new();
            for r in arr(v, "/spec/rules") {
                let host = str_or(r, "/host", "*");
                if !hosts.contains(&host) {
                    hosts.push(host.clone());
                }
                for p in arr(r, "/http/paths") {
                    let svc = str_or(p, "/backend/service/name", "");
                    let port = u(p, "/backend/service/port/number")
                        .map(|n| n.to_string())
                        .or_else(|| s(p, "/backend/service/port/name"))
                        .unwrap_or_default();
                    let backend = if svc.is_empty() {
                        s(p, "/backend/resource/name")
                            .map(|n| format!("{}/{n}", str_or(p, "/backend/resource/kind", "?")))
                            .unwrap_or_default()
                    } else {
                        format!("{svc}:{port}")
                    };
                    rules.push(K8sIngressRule {
                        host: host.clone(),
                        path: str_or(p, "/path", "/"),
                        backend,
                    });
                }
            }
            K8sIngressRow {
                name: name(v),
                namespace: ns(v),
                class: s(v, "/spec/ingressClassName").or_else(|| {
                    v.pointer("/metadata/annotations/kubernetes.io~1ingress.class")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                }),
                hosts,
                addresses: lb_addresses(v),
                tls: !arr(v, "/spec/tls").is_empty(),
                rules,
                created: created(v),
            }
        })
        .collect())
}

fn keys_of(v: &Value, ptr: &str, base64: bool) -> Vec<K8sDataKey> {
    v.pointer(ptr)
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .map(|(k, val)| {
                    let text = val.as_str().unwrap_or_default();
                    K8sDataKey {
                        name: k.clone(),
                        size: if base64 {
                            base64_len(text)
                        } else {
                            text.len() as u64
                        },
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn configmaps(json: &str) -> CoreResult<Vec<K8sConfigMapRow>> {
    Ok(items(json, "configmaps")?
        .iter()
        .map(|v| {
            let mut keys = keys_of(v, "/data", false);
            keys.extend(keys_of(v, "/binaryData", true));
            keys.sort_by(|a, b| a.name.cmp(&b.name));
            K8sConfigMapRow {
                name: name(v),
                namespace: ns(v),
                keys,
                created: created(v),
            }
        })
        .collect())
}

pub fn secrets(json: &str) -> CoreResult<Vec<K8sSecretRow>> {
    Ok(items(json, "secrets")?
        .iter()
        .map(|v| {
            let mut keys = keys_of(v, "/data", true);
            keys.sort_by(|a, b| a.name.cmp(&b.name));
            K8sSecretRow {
                name: name(v),
                namespace: ns(v),
                secret_type: str_or(v, "/type", "Opaque"),
                keys,
                created: created(v),
            }
        })
        .collect())
}

fn volume_health(status: &str) -> K8sHealth {
    match status {
        "Bound" => K8sHealth::Ok,
        "Available" | "Released" => K8sHealth::Done,
        "Pending" => K8sHealth::Pending,
        "Lost" | "Failed" => K8sHealth::Failed,
        _ => K8sHealth::Warning,
    }
}

pub fn pvs(json: &str) -> CoreResult<Vec<K8sPvRow>> {
    Ok(items(json, "persistentvolumes")?
        .iter()
        .map(|v| {
            let status = str_or(v, "/status/phase", "");
            K8sPvRow {
                name: name(v),
                capacity: s(v, "/spec/capacity/storage").as_deref().and_then(bytes),
                access_modes: strings(v, "/spec/accessModes"),
                reclaim_policy: str_or(v, "/spec/persistentVolumeReclaimPolicy", ""),
                claim: s(v, "/spec/claimRef/name")
                    .map(|n| format!("{}/{n}", str_or(v, "/spec/claimRef/namespace", ""))),
                storage_class: s(v, "/spec/storageClassName"),
                created: created(v),
                health: volume_health(&status),
                status,
            }
        })
        .collect())
}

pub fn pvcs(json: &str) -> CoreResult<Vec<K8sPvcRow>> {
    Ok(items(json, "persistentvolumeclaims")?
        .iter()
        .map(|v| {
            let status = str_or(v, "/status/phase", "");
            K8sPvcRow {
                name: name(v),
                namespace: ns(v),
                volume: s(v, "/spec/volumeName"),
                capacity: s(v, "/status/capacity/storage").as_deref().and_then(bytes),
                requested: s(v, "/spec/resources/requests/storage")
                    .as_deref()
                    .and_then(bytes),
                access_modes: strings(v, "/status/accessModes"),
                storage_class: s(v, "/spec/storageClassName"),
                created: created(v),
                health: volume_health(&status),
                status,
            }
        })
        .collect())
}

pub fn events(json: &str) -> CoreResult<Vec<K8sEventRow>> {
    let mut rows: Vec<K8sEventRow> = items(json, "events")?
        .iter()
        .map(|v| K8sEventRow {
            id: format!("{}/{}", ns(v), name(v)),
            namespace: ns(v),
            event_type: str_or(v, "/type", "Normal"),
            reason: str_or(v, "/reason", ""),
            message: str_or(v, "/message", "").trim_end().to_owned(),
            object_kind: str_or(v, "/involvedObject/kind", ""),
            object_name: str_or(v, "/involvedObject/name", ""),
            // `count` is unset for events.k8s.io-style events: once.
            count: u(v, "/count")
                .or_else(|| u(v, "/series/count"))
                .map_or(1, |n| u32::try_from(n).unwrap_or(u32::MAX)),
            source: s(v, "/source/component")
                .or_else(|| s(v, "/reportingComponent"))
                .unwrap_or_default(),
            last_seen: time(v, "/lastTimestamp")
                .or_else(|| time(v, "/series/lastObservedTime"))
                .or_else(|| time(v, "/eventTime"))
                .or_else(|| time(v, "/firstTimestamp"))
                .or_else(|| created(v)),
        })
        .collect();
    rows.sort_by_key(|r| std::cmp::Reverse(r.last_seen));
    rows.truncate(MAX_EVENTS);
    Ok(rows)
}

/// `helm list -o json`: an array (not a List object).
pub fn helm_releases(json: &str) -> CoreResult<Vec<K8sHelmRelease>> {
    let trimmed = json.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let v: Value = serde_json::from_str(trimmed).map_err(|e| bad_output("helm", e))?;
    let list = v
        .as_array()
        .ok_or_else(|| bad_output("helm", "not an array"))?;
    Ok(list
        .iter()
        .map(|r| K8sHelmRelease {
            name: str_or(r, "/name", ""),
            namespace: str_or(r, "/namespace", ""),
            // A string in Helm 3's JSON; tolerate a number too.
            revision: r
                .get("revision")
                .and_then(|x| x.as_u64().or_else(|| x.as_str()?.parse().ok()))
                .map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX)),
            updated: time(r, "/updated"),
            status: str_or(r, "/status", ""),
            chart: str_or(r, "/chart", ""),
            app_version: str_or(r, "/app_version", ""),
        })
        .collect())
}

/// `kubectl top pods [-A] --no-headers` / `kubectl top nodes --no-headers`.
/// Pods: `[NAMESPACE] NAME CPU MEMORY`; nodes: `NAME CPU CPU% MEMORY MEMORY%`
/// (`<unknown>` for a node the Metrics API has not sampled yet).
pub fn top(text: &str, nodes: bool, all_namespaces: bool) -> Vec<K8sUsageRow> {
    let pct = |s: &str| s.strip_suffix('%').and_then(|n| n.parse().ok());
    text.lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.split_whitespace().collect();
            if nodes {
                let [name, cpu, cpu_pct, mem, mem_pct] = f.as_slice() else {
                    return None;
                };
                Some(K8sUsageRow {
                    namespace: String::new(),
                    name: (*name).to_owned(),
                    cpu_millis: millicores(cpu),
                    memory_bytes: bytes(mem),
                    cpu_percent: pct(cpu_pct),
                    memory_percent: pct(mem_pct),
                })
            } else {
                let (namespace, rest) = if all_namespaces {
                    let (n, r) = f.split_first()?;
                    ((*n).to_owned(), r)
                } else {
                    (String::new(), f.as_slice())
                };
                let [name, cpu, mem] = rest else {
                    return None;
                };
                Some(K8sUsageRow {
                    namespace,
                    name: (*name).to_owned(),
                    cpu_millis: millicores(cpu),
                    memory_bytes: bytes(mem),
                    cpu_percent: None,
                    memory_percent: None,
                })
            }
        })
        // Header lines or warnings that slipped through are not rows.
        .filter(|r| r.cpu_millis.is_some() || r.memory_bytes.is_some() || r.cpu_percent.is_some())
        .collect()
}

/// `kubectl rollout history <kind>/<name>`:
/// ```text
/// deployment.apps/web
/// REVISION  CHANGE-CAUSE
/// 1         initial nginx
/// 2         <none>
/// ```
pub fn rollout_history(text: &str) -> Vec<K8sRolloutRevision> {
    let mut out: Vec<K8sRolloutRevision> = text
        .lines()
        .skip_while(|l| !l.trim_start().starts_with("REVISION"))
        .skip(1)
        .filter_map(|l| {
            let l = l.trim();
            let (rev, cause) = l.split_once(char::is_whitespace).unwrap_or((l, ""));
            let revision = rev.parse().ok()?;
            let cause = cause.trim();
            Some(K8sRolloutRevision {
                revision,
                change_cause: (!cause.is_empty() && cause != "<none>").then(|| cause.to_owned()),
            })
        })
        .collect();
    out.sort_by_key(|r| std::cmp::Reverse(r.revision));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const PODS_DEMO: &str = include_str!("testdata/pods_k3s_demo.json");
    const PODS_ALL: &str = include_str!("testdata/pods_k3s_all.json");

    fn pod<'a>(rows: &'a [K8sPodRow], prefix: &str) -> &'a K8sPodRow {
        rows.iter()
            .find(|p| p.name.starts_with(prefix))
            .unwrap_or_else(|| panic!("{prefix}"))
    }

    #[test]
    fn pods_get_kubectls_status_column() {
        let rows = pods(PODS_DEMO).unwrap();
        assert_eq!(rows.len(), 11);
        let crasher = pod(&rows, "crasher");
        assert!(
            ["CrashLoopBackOff", "Error"].contains(&crasher.status.as_str()),
            "{}",
            crasher.status
        );
        assert!(crasher.restarts >= 1);
        assert_eq!(crasher.health, K8sHealth::Failed);
        let bad = pod(&rows, "badimage");
        assert!(
            ["ErrImagePull", "ImagePullBackOff"].contains(&bad.status.as_str()),
            "{}",
            bad.status
        );
        assert_eq!(bad.health, K8sHealth::Failed);
        let init = pod(&rows, "initwait");
        assert_eq!(init.status, "Init:0/1");
        assert_eq!(init.health, K8sHealth::Pending);
        assert_eq!(init.init_containers, ["wait"]);
        assert_eq!(init.containers, ["app"]);
        let done = pod(&rows, "migrate-");
        assert_eq!(done.status, "Completed");
        assert_eq!(done.health, K8sHealth::Done);
        assert_eq!(
            done.owner.as_deref().map(|o| o.starts_with("Job/")),
            Some(true)
        );
        let broken = pod(&rows, "broken-");
        assert_eq!(broken.status, "Error");
        // The old replica being rolled away.
        let old = rows
            .iter()
            .find(|p| p.name.starts_with("web-5cd8d4fcd6"))
            .unwrap();
        assert_eq!(old.status, "Terminating");
        let web: Vec<_> = rows
            .iter()
            .filter(|p| p.name.starts_with("web-6688695c"))
            .collect();
        assert_eq!(web.len(), 2);
        for w in web {
            assert_eq!((w.status.as_str(), w.ready, w.total), ("Running", 2, 2));
            assert_eq!(w.health, K8sHealth::Ok);
            assert_eq!(w.containers, ["nginx", "sidecar"]);
            assert!(w.owner.as_deref().unwrap().starts_with("ReplicaSet/web-"));
            assert!(w.ip.is_some() && w.node.is_some() && w.created.is_some());
            assert_eq!(w.namespace, "demo");
        }
    }

    #[test]
    fn pods_of_all_namespaces() {
        let rows = pods(PODS_ALL).unwrap();
        assert!(rows.iter().any(|p| p.namespace == "kube-system"
            && p.name.starts_with("coredns-")
            && p.status == "Running"));
        assert!(rows.iter().any(|p| p.namespace == "demo"));
    }

    #[test]
    fn empty_and_broken_lists() {
        assert!(
            pods(include_str!("testdata/pods_empty_k3s.json"))
                .unwrap()
                .is_empty()
        );
        assert!(
            pods("{\"kind\":\"List\",\"items\":null}")
                .unwrap()
                .is_empty()
        );
        assert_eq!(pods("").unwrap_err().code(), "k8s.bad_output");
        // Cut off by the output limit.
        let cut = &PODS_DEMO[..PODS_DEMO.len() / 2];
        assert_eq!(pods(cut).unwrap_err().code(), "k8s.bad_output");
        assert_eq!(pods("[1,2]").unwrap_err().code(), "k8s.bad_output");
    }

    #[test]
    fn hand_built_pod_states() {
        let p = |status: &str| {
            format!(
                r#"{{"items":[{{"metadata":{{"name":"p","namespace":"n"}},
                "spec":{{"containers":[{{"name":"a"}}],"initContainers":[{{"name":"i"}},{{"name":"side","restartPolicy":"Always"}}]}},
                "status":{status}}}]}}"#
            )
        };
        let one = |status: &str| pods(&p(status)).unwrap().remove(0);
        // Init container failed.
        let r = one(
            r#"{"phase":"Pending","initContainerStatuses":[{"name":"i","restartCount":2,"state":{"terminated":{"exitCode":1,"reason":"Error"}}}]}"#,
        );
        assert_eq!((r.status.as_str(), r.restarts), ("Init:Error", 2));
        assert_eq!(r.health, K8sHealth::Failed);
        // Init crash-looping.
        let r = one(
            r#"{"phase":"Pending","initContainerStatuses":[{"name":"i","state":{"waiting":{"reason":"CrashLoopBackOff"}}}]}"#,
        );
        assert_eq!(r.status, "Init:CrashLoopBackOff");
        // Killed by a signal, no reason.
        let r = one(
            r#"{"phase":"Running","initContainerStatuses":[{"name":"i","state":{"terminated":{"exitCode":0}}},{"name":"side","started":true,"state":{"running":{}}}],
               "containerStatuses":[{"name":"a","ready":false,"restartCount":5,"state":{"terminated":{"exitCode":137,"signal":9}}}]}"#,
        );
        assert_eq!((r.status.as_str(), r.restarts), ("Signal:9", 5));
        // Evicted.
        let r = one(r#"{"phase":"Failed","reason":"Evicted"}"#);
        assert_eq!(r.status, "Evicted");
        assert_eq!(r.health, K8sHealth::Failed);
        // No status at all yet.
        let r = one("{}");
        assert_eq!(
            (r.status.as_str(), r.health),
            ("Unknown", K8sHealth::Failed)
        );
        let r = one(r#"{"phase":"Pending"}"#);
        assert_eq!(
            (r.status.as_str(), r.health),
            ("Pending", K8sHealth::Pending)
        );
        // Running with restarts: works, but worth a look.
        let r = one(
            r#"{"phase":"Running","initContainerStatuses":[{"name":"i","state":{"terminated":{"exitCode":0}}}],
               "containerStatuses":[{"name":"a","ready":true,"restartCount":3,"state":{"running":{}}}]}"#,
        );
        assert_eq!(
            (r.status.as_str(), r.health),
            ("Running", K8sHealth::Warning)
        );
    }

    #[test]
    fn workloads_report_desired_and_ready() {
        let d = workloads(include_str!("testdata/deployments_k3s.json"), false).unwrap();
        let web = d.iter().find(|w| w.name == "web").unwrap();
        assert_eq!(web.namespace, "demo");
        assert_eq!(web.desired, 2);
        assert_eq!(web.images, ["nginx:1.27.3-alpine", "busybox:1.36"]);
        assert_eq!(web.selector, "app=web");
        assert!(
            d.iter()
                .any(|w| w.name == "coredns" && w.namespace == "kube-system")
        );
        let s = workloads(include_str!("testdata/statefulsets_k3s.json"), false).unwrap();
        assert_eq!((s[0].name.as_str(), s[0].desired, s[0].ready), ("db", 1, 1));
        assert_eq!(s[0].health, K8sHealth::Ok);
        let ds = workloads(include_str!("testdata/daemonsets_k3s.json"), true).unwrap();
        let agent = ds.iter().find(|w| w.name == "agent").unwrap();
        assert_eq!((agent.desired, agent.ready), (1, 1));
        assert_eq!(workload_health(0, 0, 0), K8sHealth::Done);
        assert_eq!(workload_health(3, 1, 3), K8sHealth::Warning);
        assert_eq!(workload_health(3, 0, 0), K8sHealth::Failed);
    }

    #[test]
    fn jobs_and_cronjobs() {
        let j = jobs(include_str!("testdata/jobs_k3s.json")).unwrap();
        let migrate = j.iter().find(|x| x.name == "migrate").unwrap();
        assert_eq!(
            (migrate.status.as_str(), migrate.succeeded),
            ("Complete", 1)
        );
        assert!(migrate.duration_ms.unwrap() > 0);
        assert_eq!(migrate.health, K8sHealth::Done);
        let broken = j.iter().find(|x| x.name == "broken").unwrap();
        assert_eq!((broken.status.as_str(), broken.failed), ("Failed", 1));
        assert_eq!(broken.health, K8sHealth::Failed);
        assert!(broken.duration_ms.is_some());
        let child = j.iter().find(|x| x.name.starts_with("report-")).unwrap();
        assert_eq!(child.owner.as_deref(), Some("report"));
        let c = cronjobs(include_str!("testdata/cronjobs_k3s.json")).unwrap();
        let nightly = c.iter().find(|x| x.name == "nightly").unwrap();
        assert!(nightly.suspend);
        assert_eq!(nightly.schedule, "0 3 * * *");
        assert_eq!(nightly.last_schedule, None);
        let report = c.iter().find(|x| x.name == "report").unwrap();
        assert!(!report.suspend);
        assert!(report.last_schedule.is_some() && report.last_success.is_some());
    }

    #[test]
    fn services_and_ingresses() {
        let s = services(include_str!("testdata/services_k3s.json")).unwrap();
        let public = s.iter().find(|x| x.name == "web-public").unwrap();
        assert_eq!(public.service_type, "NodePort");
        assert_eq!(public.ports[0], "8080:30080/TCP");
        assert!(public.ports[1].starts_with("53:") && public.ports[1].ends_with("/UDP"));
        assert_eq!(public.selector, "app=web");
        let headless = s.iter().find(|x| x.name == "db").unwrap();
        assert_eq!(headless.cluster_ip.as_deref(), Some("None"));
        assert!(
            s.iter()
                .any(|x| x.name == "kubernetes" && x.namespace == "default")
        );
        let i = ingresses(include_str!("testdata/ingresses_k3s.json")).unwrap();
        assert_eq!(i[0].hosts, ["shop.example.com"]);
        assert!(i[0].tls);
        assert_eq!(i[0].rules.len(), 2);
        assert_eq!(i[0].rules[0].backend, "web:80");
        assert_eq!(i[0].rules[1].path, "/api");
        assert_eq!(i[0].rules[1].backend, "web-public:http");
    }

    #[test]
    fn secrets_never_carry_values() {
        let raw = include_str!("testdata/secrets_k3s.json");
        assert!(raw.contains("czNjcjN0LVBAc3M=") && raw.contains("s3cr3t-P@ss"));
        let rows = secrets(raw).unwrap();
        let json = serde_json::to_string(&rows).unwrap();
        for leaked in [
            "czNjcjN0LVBAc3M=",
            "s3cr3t-P@ss",
            "YWRtaW4=",
            "admin\"",
            "tok-123",
        ] {
            assert!(!json.contains(leaked), "{leaked}");
        }
        let creds = rows.iter().find(|r| r.name == "db-credentials").unwrap();
        assert_eq!(creds.secret_type, "Opaque");
        let keys: Vec<_> = creds
            .keys
            .iter()
            .map(|k| (k.name.as_str(), k.size))
            .collect();
        assert_eq!(keys, [("api.token", 7), ("password", 11), ("username", 5)]);
    }

    #[test]
    fn configmaps_list_keys_and_sizes() {
        let rows = configmaps(include_str!("testdata/configmaps_k3s.json")).unwrap();
        let cm = rows.iter().find(|r| r.name == "web-config").unwrap();
        let keys: Vec<_> = cm.keys.iter().map(|k| (k.name.as_str(), k.size)).collect();
        assert_eq!(
            keys,
            [("LOG_LEVEL", 5), ("logo.png", 8), ("nginx.conf", 22)]
        );
        assert!(rows.iter().any(|r| r.name == "kube-root-ca.crt"));
    }

    #[test]
    fn volumes() {
        let pv = pvs(include_str!("testdata/pv_k3s.json")).unwrap();
        assert_eq!(pv[0].status, "Bound");
        assert_eq!(pv[0].capacity, Some(64 * 1024 * 1024));
        assert_eq!(pv[0].claim.as_deref(), Some("demo/data-db-0"));
        assert_eq!(pv[0].reclaim_policy, "Delete");
        assert_eq!(pv[0].storage_class.as_deref(), Some("local-path"));
        let pvc = pvcs(include_str!("testdata/pvc_k3s.json")).unwrap();
        assert_eq!(pvc[0].name, "data-db-0");
        assert_eq!(pvc[0].volume.as_deref(), Some(pv[0].name.as_str()));
        assert_eq!(pvc[0].health, K8sHealth::Ok);
        assert_eq!(pvc[0].access_modes, ["ReadWriteOnce"]);
    }

    #[test]
    fn nodes_namespaces_events() {
        let n = nodes(include_str!("testdata/nodes_k3s.json")).unwrap();
        assert_eq!(n.len(), 1);
        assert!(n[0].ready);
        assert_eq!(n[0].status, "Ready");
        assert_eq!(n[0].roles, ["control-plane", "master"]);
        assert_eq!(n[0].version, "v1.31.4+k3s1");
        assert_eq!(n[0].cpu_millis, Some(4000));
        assert_eq!(n[0].pods, Some(110));
        assert!(n[0].memory_bytes.unwrap() > 1 << 30);
        assert_eq!(n[0].internal_ip.as_deref(), Some("172.17.0.6"));
        let ns = namespaces(include_str!("testdata/namespaces_k3s.json")).unwrap();
        let names: Vec<_> = ns.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"demo") && names.contains(&"kube-system"));
        assert!(ns.iter().all(|n| n.phase == "Active"));
        let ev = events(include_str!("testdata/events_k3s.json")).unwrap();
        assert!(ev.len() > 10);
        // Newest first, even for events with only `eventTime`.
        assert!(ev.windows(2).all(|w| w[0].last_seen >= w[1].last_seen));
        assert!(ev.iter().all(|e| e.last_seen.is_some()));
        assert!(
            ev.iter()
                .any(|e| e.event_type == "Warning" && e.object_name == "crasher")
        );
        let ids: std::collections::HashSet<_> = ev.iter().map(|e| &e.id).collect();
        assert_eq!(ids.len(), ev.len());
    }

    #[test]
    fn many_events_are_capped() {
        let one = r#"{"metadata":{"name":"e","namespace":"n","creationTimestamp":"2026-01-01T00:00:00Z"},"type":"Normal","reason":"R","message":"m"}"#;
        let json = format!(
            "{{\"items\":[{}]}}",
            std::iter::repeat_n(one, MAX_EVENTS + 500)
                .collect::<Vec<_>>()
                .join(",")
        );
        assert_eq!(events(&json).unwrap().len(), MAX_EVENTS);
    }

    #[test]
    fn top_output() {
        let p = top(include_str!("testdata/top_pods_k3s.txt"), false, true);
        let core_dns = p.iter().find(|r| r.name.starts_with("coredns-")).unwrap();
        assert_eq!(core_dns.namespace, "kube-system");
        assert_eq!(core_dns.cpu_millis, Some(3));
        assert_eq!(core_dns.memory_bytes, Some(43 * 1024 * 1024));
        let n = top(include_str!("testdata/top_nodes_k3s.txt"), true, false);
        assert_eq!(n.len(), 1);
        assert_eq!(
            (n[0].cpu_millis, n[0].cpu_percent, n[0].memory_percent),
            (Some(583), Some(14), Some(5))
        );
        // A node not sampled yet, a header that slipped in, garbage.
        let n = top(
            "NAME CPU(cores) CPU% MEMORY(bytes) MEMORY%\nn1 <unknown> <unknown> <unknown> <unknown>\nn2 10m 1% 5Mi 1%\n",
            true,
            false,
        );
        assert_eq!(n.len(), 1);
        assert_eq!(n[0].name, "n2");
        let p = top("web-1   12m   30Mi\n", false, false);
        assert_eq!((p[0].namespace.as_str(), p[0].cpu_millis), ("", Some(12)));
    }

    #[test]
    fn rollout_history_text() {
        let h = rollout_history(include_str!("testdata/rollout_history_k3s.txt"));
        assert_eq!(h.len(), 3);
        assert_eq!(h[0].revision, 3);
        assert_eq!(h[2].change_cause.as_deref(), Some("initial nginx"));
        let h = rollout_history(
            "deployment.apps/x \nREVISION  CHANGE-CAUSE\n1         <none>\n2         <none>\n\n",
        );
        assert_eq!(h.len(), 2);
        assert_eq!(h[0].change_cause, None);
        assert!(rollout_history("").is_empty());
    }

    #[test]
    fn helm_list() {
        let json = r#"[{"name":"ingress-nginx","namespace":"ingress","revision":"3","updated":"2026-11-30 09:12:44.123456789 +0000 UTC","status":"deployed","chart":"ingress-nginx-4.11.3","app_version":"1.11.3"},
                      {"name":"broken","namespace":"default","revision":1,"updated":"","status":"failed","chart":"x-0.1.0","app_version":""}]"#;
        let r = helm_releases(json).unwrap();
        assert_eq!(r[0].revision, 3);
        assert!(r[0].updated.is_some());
        assert_eq!(r[0].chart, "ingress-nginx-4.11.3");
        assert_eq!((r[1].revision, r[1].updated), (1, None));
        assert!(helm_releases("").unwrap().is_empty());
        assert!(helm_releases("[]").unwrap().is_empty());
        assert!(helm_releases("{}").is_err());
    }
}
