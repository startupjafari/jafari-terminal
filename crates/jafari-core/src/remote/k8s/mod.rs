//! Kubernetes Manager (ТЗ §19, ADR-0028): the clusters the connected server
//! can reach, through the server's own `kubectl` (and `helm`) over the
//! remote engine — no agent, no API port opened to the desktop, the
//! server's kubeconfig, credentials plugins and RBAC exactly as the user has
//! them on the server.
//!
//! - Reads: `kubectl … -o json` parsed here into typed rows ([`parse`]);
//!   `top` and `rollout history` are the only text outputs read.
//! - Actions: scale, rollout restart/undo, delete, reveal one secret
//!   value; each a registry command with its danger, confirmed and audited
//!   by the engine.
//! - Shell in a container: the line is built here and typed into a terminal
//!   of the same server ([`Core::k8s_exec`]).
//!
//! Every value from the UI (context, namespace, names) is validated and
//! enters the command line only through [`Cmd::arg`] (quoted). kubectl runs
//! as the login user; `sudo -n` only when the user turns it on (a root-only
//! kubeconfig such as k3s's).

mod parse;
mod util;

pub use parse::*;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use super::audit::AuditEntry;
use super::ops::now_ms;
use super::registry::{CommandDef, Danger};
use super::shell::{Cmd, Script};
use super::{ActionPreview, CommandOutput, RemoteEngine, RunOptions, Sudo};
use crate::{Core, CoreError, CoreResult};

// ---- registry ----------------------------------------------------------------------

/// Contexts, versions and namespaces in one round trip.
pub static K8S_OVERVIEW: CommandDef = CommandDef::read("kube.overview", "Kubernetes: кластер")
    .with_timeout(Duration::from_secs(40))
    .with_limit(4 * 1024 * 1024);
/// One resource list. Big clusters give big JSON: a namespace narrows it.
pub static K8S_LIST: CommandDef = CommandDef::read("kube.list", "Kubernetes: ресурсы")
    .with_timeout(Duration::from_secs(60))
    .with_limit(48 * 1024 * 1024);
pub static K8S_TOP: CommandDef = CommandDef::read("kube.top", "Kubernetes: CPU и память")
    .with_timeout(Duration::from_secs(30))
    .with_limit(4 * 1024 * 1024);
pub static K8S_HELM: CommandDef = CommandDef::read("kube.helm_list", "Kubernetes: релизы Helm")
    .with_timeout(Duration::from_secs(40))
    .with_limit(8 * 1024 * 1024);
pub static K8S_DESCRIBE: CommandDef = CommandDef::read("kube.describe", "Kubernetes: describe")
    .with_timeout(Duration::from_secs(40))
    .with_limit(4 * 1024 * 1024);
pub static K8S_MANIFEST: CommandDef = CommandDef::read("kube.manifest", "Kubernetes: манифест")
    .with_timeout(Duration::from_secs(40))
    .with_limit(8 * 1024 * 1024);
pub static K8S_LOGS: CommandDef = CommandDef::read("kube.logs", "Kubernetes: логи пода")
    .with_timeout(Duration::from_secs(60))
    .with_limit(16 * 1024 * 1024);
pub static K8S_HISTORY: CommandDef =
    CommandDef::read("kube.rollout_history", "Kubernetes: история выкатки")
        .with_timeout(Duration::from_secs(40))
        .with_limit(1024 * 1024);
pub static K8S_SCALE: CommandDef = CommandDef::action(
    "kube.scale",
    "Kubernetes: изменение числа реплик",
    Danger::Caution,
);
pub static K8S_RESTART: CommandDef = CommandDef::action(
    "kube.rollout_restart",
    "Kubernetes: перезапуск подов (rollout restart)",
    Danger::Caution,
);
pub static K8S_UNDO: CommandDef = CommandDef::action(
    "kube.rollout_undo",
    "Kubernetes: откат выкатки (rollout undo)",
    Danger::Caution,
);
pub static K8S_DELETE: CommandDef = CommandDef::action(
    "kube.delete",
    "Kubernetes: удаление объекта",
    Danger::Destructive,
);
/// Reading one secret value: changes nothing, but is confirmed on
/// production and journaled like an action (who saw which secret).
pub static K8S_SECRET_REVEAL: CommandDef = CommandDef::action(
    "kube.secret_reveal",
    "Kubernetes: показ значения секрета",
    Danger::Safe,
)
.with_limit(4 * 1024 * 1024);
/// A shell in a container, typed into a terminal tab (not run by the engine).
pub static K8S_EXEC: CommandDef =
    CommandDef::action("kube.exec", "Kubernetes: shell в контейнере", Danger::Safe);
/// `kubectl port-forward` on the server, typed into a terminal tab like
/// exec (it runs until the tab stops it).
pub static K8S_PORT_FORWARD: CommandDef = CommandDef::action(
    "kube.port_forward",
    "Kubernetes: проброс порта (port-forward)",
    Danger::Safe,
);
/// What an edited manifest would change (`kubectl diff`: a server-side dry
/// run, admission and RBAC included). Changes nothing.
pub static K8S_DIFF: CommandDef = CommandDef::read("kube.diff", "Kubernetes: изменения манифеста")
    .with_timeout(Duration::from_secs(60))
    .with_limit(4 * 1024 * 1024);
/// The edited manifest replaces the object (`kubectl replace`: refused when
/// the object changed since it was read — its resourceVersion).
pub static K8S_REPLACE: CommandDef = CommandDef::action(
    "kube.replace",
    "Kubernetes: применение отредактированного YAML",
    Danger::Caution,
)
.with_timeout(Duration::from_secs(70));

// ---- typed parameters ----------------------------------------------------------------

/// Which cluster and how kubectl is run.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sTarget {
    /// A kubeconfig context; none — the current one.
    #[serde(default)]
    pub context: Option<String>,
    /// kubectl through `sudo -n` (a root-only kubeconfig, k3s by default).
    #[serde(default)]
    pub sudo: bool,
}

/// Resource kinds the section lists (a fixed set: the kubectl resource name
/// is a constant per kind, never text from the UI).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum K8sKind {
    Namespaces,
    Nodes,
    Pods,
    Deployments,
    StatefulSets,
    DaemonSets,
    Jobs,
    CronJobs,
    Services,
    Ingresses,
    ConfigMaps,
    Secrets,
    PersistentVolumes,
    PersistentVolumeClaims,
    Events,
    /// Listed by `helm`, not kubectl.
    HelmReleases,
}

impl K8sKind {
    /// The fully qualified kubectl resource (no ambiguity with CRDs).
    pub fn resource(self) -> &'static str {
        match self {
            Self::Namespaces => "namespaces",
            Self::Nodes => "nodes",
            Self::Pods => "pods",
            Self::Deployments => "deployments.apps",
            Self::StatefulSets => "statefulsets.apps",
            Self::DaemonSets => "daemonsets.apps",
            Self::Jobs => "jobs.batch",
            Self::CronJobs => "cronjobs.batch",
            Self::Services => "services",
            Self::Ingresses => "ingresses.networking.k8s.io",
            Self::ConfigMaps => "configmaps",
            Self::Secrets => "secrets",
            Self::PersistentVolumes => "persistentvolumes",
            Self::PersistentVolumeClaims => "persistentvolumeclaims",
            Self::Events => "events",
            Self::HelmReleases => "helmreleases",
        }
    }

    pub fn namespaced(self) -> bool {
        !matches!(
            self,
            Self::Namespaces | Self::Nodes | Self::PersistentVolumes
        )
    }

    /// Kinds the section lets the user delete. Namespaces, nodes and
    /// persistent volumes are cluster plumbing (one click would take a
    /// whole namespace or a disk with it): kubectl in a terminal for those.
    pub fn deletable(self) -> bool {
        matches!(
            self,
            Self::Pods
                | Self::Deployments
                | Self::StatefulSets
                | Self::DaemonSets
                | Self::Jobs
                | Self::CronJobs
                | Self::Services
                | Self::Ingresses
                | Self::ConfigMaps
                | Self::Secrets
                | Self::PersistentVolumeClaims
        )
    }

    /// Kinds whose pods a rollout manages.
    fn rollout(self) -> Option<&'static str> {
        match self {
            Self::Deployments => Some("deployment"),
            Self::StatefulSets => Some("statefulset"),
            Self::DaemonSets => Some("daemonset"),
            _ => None,
        }
    }
}

/// One object.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sObjectRef {
    pub kind: K8sKind,
    /// Required for namespaced kinds.
    #[serde(default)]
    pub namespace: Option<String>,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sLogsRequest {
    pub namespace: String,
    pub pod: String,
    #[serde(default)]
    pub container: Option<String>,
    /// Lines from the end (1..=50 000).
    pub tail: u32,
    /// The previous instance of a restarted container.
    #[serde(default)]
    pub previous: bool,
    #[serde(default)]
    pub timestamps: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sExecRequest {
    pub namespace: String,
    pub pod: String,
    #[serde(default)]
    pub container: Option<String>,
}

/// `kubectl port-forward` to a pod, a service or a workload's pod.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sPortForwardRequest {
    /// Pods, Services, Deployments or StatefulSets.
    pub kind: K8sKind,
    pub namespace: String,
    pub name: String,
    /// The port opened on the server's loopback (1024..=65535: no root).
    pub local_port: u16,
    /// The port of the pod or service.
    pub remote_port: u16,
}

// ---- results -----------------------------------------------------------------------

/// Why the cluster (or a part of it) cannot be shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum K8sProblemKind {
    /// kubectl is not on the server's PATH.
    NoKubectl,
    /// No kubeconfig (or one without contexts).
    NoConfig,
    /// The kubeconfig exists but the login user cannot read it.
    KubeconfigDenied,
    /// The asked-for context is not in the kubeconfig.
    NoContext,
    /// The API server did not answer (down, firewalled, wrong address).
    Unreachable,
    /// The credentials were refused.
    Unauthorized,
    /// RBAC does not allow this to the user.
    Forbidden,
    NotFound,
    /// No Metrics API (metrics-server) in the cluster.
    NoMetrics,
    /// `helm` is not installed.
    NoHelm,
    /// The object changed since it was read (an edit on a stale copy).
    Conflict,
    /// The manifest was refused before it reached the cluster (YAML
    /// syntax, another namespace or object than the one edited).
    Invalid,
    /// Anything else kubectl reported.
    Failed,
}

impl K8sProblemKind {
    pub fn code(self) -> &'static str {
        match self {
            Self::NoKubectl => "k8s.no_kubectl",
            Self::NoConfig => "k8s.no_config",
            Self::KubeconfigDenied => "k8s.kubeconfig_denied",
            Self::NoContext => "k8s.no_context",
            Self::Unreachable => "k8s.unreachable",
            Self::Unauthorized => "k8s.unauthorized",
            Self::Forbidden => "k8s.forbidden",
            Self::NotFound => "k8s.not_found",
            Self::NoMetrics => "k8s.no_metrics",
            Self::NoHelm => "k8s.no_helm",
            Self::Conflict => "k8s.conflict",
            Self::Invalid => "k8s.invalid",
            Self::Failed => "k8s.failed",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sProblem {
    pub kind: K8sProblemKind,
    /// kubectl's own words (one line, bounded).
    pub message: String,
}

impl K8sProblem {
    fn into_error(self) -> CoreError {
        CoreError::domain(self.kind.code(), self.message)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sContext {
    pub name: String,
    pub cluster: String,
    pub user: String,
    pub namespace: Option<String>,
    /// The API server URL of its cluster.
    pub server: Option<String>,
}

/// What the section shows first: can kubectl reach a cluster, which
/// contexts there are, which namespaces the user may list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sOverview {
    pub kubectl_path: Option<String>,
    pub contexts: Vec<K8sContext>,
    pub current_context: Option<String>,
    /// The context in use: the asked-for one, else the current one.
    pub context: Option<String>,
    /// The context's default namespace.
    pub default_namespace: Option<String>,
    pub client_version: Option<String>,
    pub server_version: Option<String>,
    /// Set when the cluster cannot be used at all.
    pub problem: Option<K8sProblem>,
    /// Empty when listing namespaces is not allowed (see `namespaces_problem`).
    pub namespaces: Vec<String>,
    pub namespaces_problem: Option<K8sProblem>,
    /// `helm` is on the server's PATH.
    pub helm: bool,
    #[ts(type = "number")]
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sText {
    pub text: String,
    /// Cut at the command's output limit.
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sManifest {
    /// `yaml`, or `json` for a Secret (values masked).
    pub format: String,
    pub text: String,
    /// Secret values were replaced with `***`.
    pub masked: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct K8sSecretValue {
    /// UTF-8 text, or null when the value is binary.
    pub text: Option<String>,
    #[ts(type = "number")]
    pub size: u64,
}

// ---- validation and command lines ---------------------------------------------------------

/// Object names (DNS subdomains in practice; uppercase and `_` tolerated).
pub fn check_object_name(field: &str, v: &str) -> CoreResult<()> {
    let ok = !v.is_empty()
        && v.len() <= 253
        && !v.starts_with(['-', '.'])
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(field, "not a Kubernetes object name"))
    }
}

/// Contexts come from the kubeconfig and may hold `:`, `/`, `@`
/// (`arn:aws:eks:…:cluster/x`, `admin@kubernetes`): printable, bounded,
/// never an option.
pub fn check_context(v: &str) -> CoreResult<()> {
    let ok =
        !v.is_empty() && v.len() <= 512 && !v.starts_with('-') && !v.chars().any(char::is_control);
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(
            "context",
            "not a kubeconfig context name",
        ))
    }
}

fn check_namespace(v: &str) -> CoreResult<()> {
    let ok = !v.is_empty()
        && v.len() <= 63
        && !v.starts_with('-')
        && v.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid("namespace", "not a namespace name"))
    }
}

/// `kubectl [--context X] [--request-timeout=…]`.
fn kubectl(t: &K8sTarget, request_timeout: Option<&'static str>) -> CoreResult<Cmd> {
    let mut c = Cmd::new("kubectl");
    if let Some(ctx) = &t.context {
        check_context(ctx)?;
        c = c.flag("--context").arg(ctx)?;
    }
    if let Some(rt) = request_timeout {
        c = c.flag(rt);
    }
    Ok(c)
}

/// `-n ns`, or `-A` when listing everything.
fn scope(c: Cmd, namespace: Option<&str>, all_allowed: bool) -> CoreResult<Cmd> {
    match namespace {
        Some(n) => {
            check_namespace(n)?;
            c.flag("-n").arg(n)
        }
        None if all_allowed => Ok(c.flag("-A")),
        None => Err(CoreError::invalid("namespace", "is required")),
    }
}

fn opts(t: &K8sTarget, confirmed: bool) -> RunOptions {
    RunOptions {
        sudo: if t.sudo {
            Sudo::NonInteractive
        } else {
            Sudo::No
        },
        confirmed,
        ..RunOptions::default()
    }
}

pub fn list_script(t: &K8sTarget, kind: K8sKind, namespace: Option<&str>) -> CoreResult<Script> {
    if kind == K8sKind::HelmReleases {
        let mut c = Cmd::new("helm").flag("list");
        if let Some(ctx) = &t.context {
            check_context(ctx)?;
            c = c.flag("--kube-context").arg(ctx)?;
        }
        c = scope(c, namespace, true)?;
        return Ok(Script::new().cmd(
            c.flag("-o")
                .flag("json")
                .flag("--time-format")
                .flag("2006-01-02T15:04:05Z07:00"),
        ));
    }
    let mut c = kubectl(t, Some("--request-timeout=50s"))?
        .flag("get")
        .flag(kind.resource());
    if kind.namespaced() {
        c = scope(c, namespace, true)?;
    }
    Ok(Script::new().cmd(c.flag("-o").flag("json")))
}

pub fn top_script(t: &K8sTarget, nodes: bool, namespace: Option<&str>) -> CoreResult<Script> {
    let c = kubectl(t, Some("--request-timeout=25s"))?.flag("top");
    let c = if nodes {
        c.flag("nodes")
    } else {
        scope(c.flag("pods"), namespace, true)?
    };
    Ok(Script::new().cmd(c.flag("--no-headers")))
}

fn object(c: Cmd, obj: &K8sObjectRef) -> CoreResult<Cmd> {
    if obj.kind == K8sKind::HelmReleases {
        return Err(CoreError::invalid("kind", "not a kubectl resource"));
    }
    check_object_name("name", &obj.name)?;
    let c = if obj.kind.namespaced() {
        scope(c, obj.namespace.as_deref(), false)?
    } else {
        c
    };
    c.flag(obj.kind.resource()).operand(&obj.name)
}

pub fn describe_script(t: &K8sTarget, obj: &K8sObjectRef) -> CoreResult<Script> {
    let c = kubectl(t, Some("--request-timeout=30s"))?.flag("describe");
    Ok(Script::new().cmd(object(c, obj)?))
}

/// YAML of an object; a Secret is read as JSON so its values can be masked
/// here before anything reaches the UI.
pub fn manifest_script(t: &K8sTarget, obj: &K8sObjectRef) -> CoreResult<Script> {
    let c = object(kubectl(t, Some("--request-timeout=30s"))?.flag("get"), obj)?;
    let format = if obj.kind == K8sKind::Secrets {
        "json"
    } else {
        "yaml"
    };
    Ok(Script::new().cmd(c.flag("-o").flag(format)))
}

pub fn logs_script(t: &K8sTarget, r: &K8sLogsRequest) -> CoreResult<Script> {
    check_object_name("pod", &r.pod)?;
    if !(1..=50_000).contains(&r.tail) {
        return Err(CoreError::invalid("tail", "1..=50000"));
    }
    let mut c = scope(
        kubectl(t, Some("--request-timeout=50s"))?.flag("logs"),
        Some(&r.namespace),
        false,
    )?
    .operand(&r.pod)?;
    if let Some(cn) = &r.container {
        check_object_name("container", cn)?;
        c = c.flag("-c").arg(cn)?;
    }
    c = c.arg(format!("--tail={}", r.tail))?;
    if r.previous {
        c = c.flag("--previous");
    }
    if r.timestamps {
        c = c.flag("--timestamps");
    }
    Ok(Script::new().cmd(c))
}

// ── s7a: links (pod → Log Viewer, ADR-0030) ──
/// Which pod (and container) a log stream follows.
#[derive(Debug, Clone, Copy)]
pub struct PodLogTarget<'a> {
    pub context: Option<&'a str>,
    pub namespace: &'a str,
    pub pod: &'a str,
    pub container: Option<&'a str>,
}

/// The live log of one pod for the shared Log Viewer (`LogSource::Pod`):
/// `exec kubectl [--context X] logs -n ns pod [-c c] --timestamps
/// --tail=N [-f] [--since=Nm]`. Lines are `<RFC3339> <text>`, the Docker
/// form. kubectl has no `--until`, and `--since-time` needs a zone the UI
/// does not know: both are refused rather than silently ignored.
pub fn pod_logs_stream_script(
    target: &PodLogTarget<'_>,
    tail: u32,
    follow: bool,
    since: Option<&super::logs::TimeSpec>,
    until: Option<&super::logs::TimeSpec>,
) -> CoreResult<Script> {
    let PodLogTarget {
        context,
        namespace,
        pod,
        container,
    } = *target;
    check_object_name("pod", pod)?;
    if until.is_some() {
        return Err(CoreError::invalid("until", "kubectl logs has no end time"));
    }
    let k8s = K8sTarget {
        context: context.map(str::to_owned),
        sudo: false,
    };
    let mut c = scope(kubectl(&k8s, None)?.flag("logs"), Some(namespace), false)?.operand(pod)?;
    if let Some(cn) = container.filter(|c| !c.is_empty()) {
        check_object_name("container", cn)?;
        c = c.flag("-c").arg(cn)?;
    }
    c = c.flag("--timestamps").arg(format!("--tail={tail}"))?;
    if follow {
        c = c.flag("-f");
    }
    match since {
        None => {}
        Some(super::logs::TimeSpec::Ago { minutes }) => c = c.arg(format!("--since={minutes}m"))?,
        Some(super::logs::TimeSpec::At { .. }) => {
            return Err(CoreError::invalid(
                "since",
                "a pod log takes a relative start (minutes ago)",
            ));
        }
    }
    Ok(Script::new().raw("exec").cmd(c))
}
// ── end s7a ──

fn rollout_target(obj: &K8sObjectRef) -> CoreResult<(String, String)> {
    let kind = obj
        .kind
        .rollout()
        .ok_or_else(|| CoreError::invalid("kind", "has no rollouts"))?;
    check_object_name("name", &obj.name)?;
    let ns = obj
        .namespace
        .clone()
        .ok_or_else(|| CoreError::invalid("namespace", "is required"))?;
    Ok((ns, format!("{kind}/{}", obj.name)))
}

pub fn history_script(t: &K8sTarget, obj: &K8sObjectRef) -> CoreResult<Script> {
    let (ns, target) = rollout_target(obj)?;
    let c = scope(
        kubectl(t, Some("--request-timeout=30s"))?
            .flag("rollout")
            .flag("history"),
        Some(&ns),
        false,
    )?;
    Ok(Script::new().cmd(c.operand(target)?))
}

pub fn scale_script(t: &K8sTarget, obj: &K8sObjectRef, replicas: u32) -> CoreResult<Script> {
    if !matches!(obj.kind, K8sKind::Deployments | K8sKind::StatefulSets) {
        return Err(CoreError::invalid("kind", "cannot be scaled"));
    }
    if replicas > 1000 {
        return Err(CoreError::invalid("replicas", "0..=1000"));
    }
    let (ns, target) = rollout_target(obj)?;
    let c = scope(
        kubectl(t, Some("--request-timeout=30s"))?.flag("scale"),
        Some(&ns),
        false,
    )?
    .operand(target)?
    .arg(format!("--replicas={replicas}"))?;
    Ok(Script::new().cmd(c))
}

pub fn restart_script(t: &K8sTarget, obj: &K8sObjectRef) -> CoreResult<Script> {
    let (ns, target) = rollout_target(obj)?;
    let c = scope(
        kubectl(t, Some("--request-timeout=30s"))?
            .flag("rollout")
            .flag("restart"),
        Some(&ns),
        false,
    )?;
    Ok(Script::new().cmd(c.operand(target)?))
}

pub fn undo_script(t: &K8sTarget, obj: &K8sObjectRef, revision: Option<u32>) -> CoreResult<Script> {
    let (ns, target) = rollout_target(obj)?;
    let mut c = scope(
        kubectl(t, Some("--request-timeout=30s"))?
            .flag("rollout")
            .flag("undo"),
        Some(&ns),
        false,
    )?
    .operand(target)?;
    if let Some(r) = revision {
        if r == 0 {
            return Err(CoreError::invalid("revision", "starts at 1"));
        }
        c = c.arg(format!("--to-revision={r}"))?;
    }
    Ok(Script::new().cmd(c))
}

/// `kubectl delete` of one object; returns as soon as the API accepted it
/// (finalizers and graceful termination go on in the cluster).
pub fn delete_script(t: &K8sTarget, obj: &K8sObjectRef) -> CoreResult<Script> {
    if !obj.kind.deletable() {
        return Err(CoreError::invalid("kind", "cannot be deleted from here"));
    }
    let c = object(
        kubectl(t, Some("--request-timeout=30s"))?.flag("delete"),
        obj,
    )?;
    Ok(Script::new().cmd(c.flag("--wait=false")))
}

/// The interactive line typed into a terminal: `[sudo] kubectl … exec -it`
/// with a shell picked inside the container (bash when it has one).
pub fn exec_line(t: &K8sTarget, r: &K8sExecRequest) -> CoreResult<String> {
    check_object_name("pod", &r.pod)?;
    let mut c = scope(
        kubectl(t, None)?.flag("exec").flag("-it"),
        Some(&r.namespace),
        false,
    )?
    .operand(&r.pod)?;
    if let Some(cn) = &r.container {
        check_object_name("container", cn)?;
        c = c.flag("-c").arg(cn)?;
    }
    let script = Script::new()
        .raw(if t.sudo { "sudo" } else { "" })
        .cmd(c)
        .raw("-- sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'");
    Ok(script.body().trim_start().to_owned())
}

/// The `kubectl port-forward` line typed into a terminal: bound to the
/// server's loopback only (reach it from the desktop with an SSH tunnel).
pub fn port_forward_line(t: &K8sTarget, r: &K8sPortForwardRequest) -> CoreResult<String> {
    let prefix = match r.kind {
        K8sKind::Pods => "pod/",
        K8sKind::Services => "service/",
        K8sKind::Deployments => "deployment/",
        K8sKind::StatefulSets => "statefulset/",
        _ => return Err(CoreError::invalid("kind", "cannot be port-forwarded")),
    };
    check_object_name("name", &r.name)?;
    if r.local_port < 1024 {
        return Err(CoreError::invalid("localPort", "1024..=65535"));
    }
    if r.remote_port == 0 {
        return Err(CoreError::invalid("remotePort", "1..=65535"));
    }
    let c = scope(
        kubectl(t, None)?.flag("port-forward"),
        Some(&r.namespace),
        false,
    )?
    .flag("--address")
    .flag("127.0.0.1")
    .operand(format!("{prefix}{}", r.name))?
    .arg(format!("{}:{}", r.local_port, r.remote_port))?;
    let script = Script::new().raw(if t.sudo { "sudo" } else { "" }).cmd(c);
    Ok(script.body().trim_start().to_owned())
}

/// How `kubectl get -f <file> -o name` names an object of `kind`; None —
/// the kind is not edited from the section (secrets: their values never
/// reach the UI; events and Helm releases are not objects to edit).
pub fn edit_name(kind: K8sKind) -> Option<&'static str> {
    Some(match kind {
        K8sKind::Namespaces => "namespace",
        K8sKind::Nodes => "node",
        K8sKind::Pods => "pod",
        K8sKind::Deployments => "deployment.apps",
        K8sKind::StatefulSets => "statefulset.apps",
        K8sKind::DaemonSets => "daemonset.apps",
        K8sKind::Jobs => "job.batch",
        K8sKind::CronJobs => "cronjob.batch",
        K8sKind::Services => "service",
        K8sKind::Ingresses => "ingress.networking.k8s.io",
        K8sKind::ConfigMaps => "configmap",
        K8sKind::PersistentVolumes => "persistentvolume",
        K8sKind::PersistentVolumeClaims => "persistentvolumeclaim",
        K8sKind::Secrets | K8sKind::Events | K8sKind::HelmReleases => return None,
    })
}

/// `kubectl [-n ns] <verb> -f <file>` after a guard: the file must name
/// exactly the edited object (one document, same kind and name; kubectl
/// itself refuses another namespace than `-n`).
fn edited(t: &K8sTarget, obj: &K8sObjectRef, file: &str, verb: &'static str) -> CoreResult<Script> {
    let singular =
        edit_name(obj.kind).ok_or_else(|| CoreError::invalid("kind", "is not edited here"))?;
    check_object_name("name", &obj.name)?;
    super::shell::check_abs_path("file", file)?;
    let ns = |c: Cmd| -> CoreResult<Cmd> {
        if obj.kind.namespaced() {
            scope(c, obj.namespace.as_deref(), false)
        } else {
            Ok(c)
        }
    };
    let get = ns(kubectl(t, Some("--request-timeout=30s"))?.flag("get"))?
        .flag("-f")
        .operand(file)?
        .flag("-o")
        .flag("name");
    let guard = Cmd::new("test")
        .flag("\"$id\"")
        .flag("=")
        .arg(format!("{singular}/{}", obj.name))?;
    let run = ns(kubectl(t, Some("--request-timeout=30s"))?.flag(verb))?
        .flag("-f")
        .operand(file)?;
    Ok(Script::new()
        .raw("id=$(")
        .cmd(get)
        .raw(") || exit $?;")
        .cmd(guard)
        .raw("|| { echo 'error: the manifest names another object' >&2; exit 3; };")
        .cmd(run))
}

/// What the edited manifest in `file` would change (unified diff, empty
/// when nothing). `kubectl diff` exits 1 when there are differences.
pub fn diff_script(t: &K8sTarget, obj: &K8sObjectRef, file: &str) -> CoreResult<Script> {
    Ok(edited(t, obj, file, "diff")?.raw("; rc=$?; test \"$rc\" -le 1 || exit \"$rc\""))
}

/// The edited manifest in `file` replaces the object.
pub fn replace_script(t: &K8sTarget, obj: &K8sObjectRef, file: &str) -> CoreResult<Script> {
    edited(t, obj, file, "replace")
}

/// Largest manifest the editor sends back.
pub const MAX_MANIFEST: usize = 1024 * 1024;

/// Where an edited manifest waits on the server for kubectl to read it: a
/// private folder of the login user, a name from the content (the same
/// text gives the same line in the confirmation and in the audit).
pub fn staging_path(home: &str, yaml: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    yaml.hash(&mut h);
    let home = home.trim_end_matches('/');
    format!("{home}/{STAGING_DIR}/edit-{:016x}.yaml", h.finish())
}

/// Relative to the home folder.
pub const STAGING_DIR: &str = ".cache/jafari-terminal/k8s";

// ---- the overview probe --------------------------------------------------------------

/// stdout and stderr of each kubectl apart, with its exit status: the
/// command's stdout passes through, its stderr is captured into `$err`.
/// Markers are fixed text.
pub fn overview_script(t: &K8sTarget) -> CoreResult<Script> {
    let config = kubectl(t, None)?
        .flag("config")
        .flag("view")
        .flag("-o")
        .flag("json");
    let version = kubectl(t, Some("--request-timeout=10s"))?
        .flag("version")
        .flag("-o")
        .flag("json");
    let namespaces = kubectl(t, Some("--request-timeout=10s"))?
        .flag("get")
        .flag("namespaces")
        .flag("-o")
        .flag("json");
    Ok(Script::new()
        .raw("echo @kubectl; command -v kubectl 2>/dev/null; echo @helm; command -v helm 2>/dev/null;")
        .raw("echo @config; { err=$(")
        .cmd(config)
        .raw("2>&1 >&3 3>&-); rc=$?; } 3>&1; echo; echo @config_err; printf '%s\\n' \"$err\"; echo @config_rc; echo \"$rc\";")
        .raw("echo @version; { err=$(")
        .cmd(version)
        .raw("2>&1 >&3 3>&-); rc=$?; } 3>&1; echo; echo @version_err; printf '%s\\n' \"$err\"; echo @version_rc; echo \"$rc\";")
        .raw("echo @namespaces; { err=$(")
        .cmd(namespaces)
        .raw("2>&1 >&3 3>&-); rc=$?; } 3>&1; echo; echo @namespaces_err; printf '%s\\n' \"$err\"; echo @namespaces_rc; echo \"$rc\";")
        .raw("echo @end"))
}

fn sections(output: &str) -> std::collections::HashMap<&str, String> {
    let mut map: std::collections::HashMap<&str, String> = std::collections::HashMap::new();
    let mut current: Option<&str> = None;
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(name) = line
            .strip_prefix('@')
            .filter(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_lowercase() || c == '_'))
        {
            current = Some(name);
            map.entry(name).or_default();
            continue;
        }
        if let Some(name) = current {
            let s = map.entry(name).or_default();
            s.push_str(line);
            s.push('\n');
        }
    }
    map
}

/// What went wrong, from kubectl's (or the shell's) stderr.
pub fn classify(stderr: &str, exit_code: Option<u32>) -> K8sProblem {
    let lower = stderr.to_ascii_lowercase();
    let has = |s: &str| lower.contains(s);
    let kind =
        if exit_code == Some(127) || has("kubectl: not found") || has("kubectl: command not found")
        {
            K8sProblemKind::NoKubectl
        } else if has("helm: not found") || has("helm: command not found") {
            K8sProblemKind::NoHelm
        } else if has("error loading config file") && has("permission denied") {
            K8sProblemKind::KubeconfigDenied
        } else if has("context was not found") || has("no context exists") {
            K8sProblemKind::NoContext
        } else if has("(conflict)") || has("the object has been modified") {
            K8sProblemKind::Conflict
        } else if has("error parsing")
            || has("error converting yaml")
            || has("does not match the namespace")
            || has("the manifest names another object")
            || has("\" is invalid: ")
        {
            K8sProblemKind::Invalid
        } else if has("(forbidden)") || has(" is forbidden: ") {
            K8sProblemKind::Forbidden
        } else if has("(unauthorized)") || has("you must be logged in") {
            K8sProblemKind::Unauthorized
        } else if has("localhost:8080 was refused")
            || has("no configuration has been provided")
            || has("invalid configuration")
            || has("current-context is not set")
        {
            K8sProblemKind::NoConfig
        } else if has("metrics api not available") || has("metrics not available yet") {
            K8sProblemKind::NoMetrics
        } else if has("(notfound)") || has("not found") {
            K8sProblemKind::NotFound
        } else if has("unable to connect to the server")
            || has("kubernetes cluster unreachable")
            || has("connection refused")
            || has("i/o timeout")
            || has("no such host")
            || has("no route to host")
            || has("tls handshake timeout")
            || has("context deadline exceeded")
            || has("client.timeout exceeded")
        {
            K8sProblemKind::Unreachable
        } else {
            K8sProblemKind::Failed
        };
    K8sProblem {
        kind,
        message: headline(stderr),
    }
}

/// The line that says what failed: the first `error…` one, else the first
/// non-empty one (k3s prints a logrus warning first), bounded.
fn headline(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let line = lines
        .iter()
        .find(|l| {
            let l = l.to_ascii_lowercase();
            l.starts_with("error") || l.starts_with("unable to") || l.starts_with("the connection")
        })
        .or_else(|| lines.first())
        .copied()
        .unwrap_or("kubectl failed");
    line.chars().take(400).collect()
}

/// Parses what [`overview_script`] printed.
pub fn parse_overview(output: &str, asked: Option<&str>, at: i64) -> K8sOverview {
    let sec = sections(output);
    let get = |k: &str| sec.get(k).map(String::as_str).unwrap_or("");
    let rc = |k: &str| get(k).trim().parse::<u32>().ok();
    let first_line = |k: &str| {
        get(k)
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(str::to_owned)
    };
    let kubectl_path = first_line("kubectl");
    let helm = first_line("helm").is_some();
    let mut out = K8sOverview {
        kubectl_path: kubectl_path.clone(),
        contexts: Vec::new(),
        current_context: None,
        context: None,
        default_namespace: None,
        client_version: None,
        server_version: None,
        problem: None,
        namespaces: Vec::new(),
        namespaces_problem: None,
        helm,
        at,
    };
    if kubectl_path.is_none() {
        out.problem = Some(K8sProblem {
            kind: K8sProblemKind::NoKubectl,
            message: "kubectl not found on PATH".into(),
        });
        return out;
    }
    if rc("config_rc") != Some(0) {
        out.problem = Some(classify(get("config_err"), rc("config_rc")));
        return out;
    }
    if let Ok(cfg) = serde_json::from_str::<Value>(get("config").trim()) {
        let server_of = |cluster: &str| {
            util::arr(&cfg, "/clusters")
                .iter()
                .find(|c| c.get("name").and_then(Value::as_str) == Some(cluster))
                .and_then(|c| util::s(c, "/cluster/server"))
        };
        out.contexts = util::arr(&cfg, "/contexts")
            .iter()
            .map(|c| {
                let cluster = util::str_or(c, "/context/cluster", "");
                K8sContext {
                    name: util::str_or(c, "/name", ""),
                    server: server_of(&cluster),
                    cluster,
                    user: util::str_or(c, "/context/user", ""),
                    namespace: util::s(c, "/context/namespace"),
                }
            })
            .filter(|c| !c.name.is_empty())
            .collect();
        out.current_context = util::s(&cfg, "/current-context");
    }
    out.context = asked
        .map(str::to_owned)
        .or_else(|| out.current_context.clone());
    out.default_namespace = out
        .context
        .as_deref()
        .and_then(|n| out.contexts.iter().find(|c| c.name == n))
        .and_then(|c| c.namespace.clone());

    // `kubectl version` prints the client part even when the server is away.
    if let Ok(v) = serde_json::from_str::<Value>(get("version").trim()) {
        out.client_version = util::s(&v, "/clientVersion/gitVersion");
        out.server_version = util::s(&v, "/serverVersion/gitVersion");
    }
    if out.contexts.is_empty() {
        out.problem = Some(K8sProblem {
            kind: K8sProblemKind::NoConfig,
            message: "the kubeconfig has no contexts".into(),
        });
        return out;
    }
    if let Some(ctx) = asked.filter(|a| !out.contexts.iter().any(|c| c.name == *a)) {
        out.problem = Some(K8sProblem {
            kind: K8sProblemKind::NoContext,
            message: format!("context {ctx} is not in the kubeconfig"),
        });
        return out;
    }
    if rc("version_rc") != Some(0) || out.server_version.is_none() {
        let mut p = classify(get("version_err"), rc("version_rc"));
        // `version` with no answer from the server: whatever it said, the
        // cluster is not usable.
        if matches!(p.kind, K8sProblemKind::Failed | K8sProblemKind::NotFound) {
            p.kind = K8sProblemKind::Unreachable;
        }
        out.problem = Some(p);
        return out;
    }
    if rc("namespaces_rc") == Some(0) {
        match parse::namespaces(get("namespaces").trim()) {
            Ok(list) => {
                out.namespaces = list.into_iter().map(|n| n.name).collect();
                out.namespaces.sort();
            }
            Err(e) => {
                out.namespaces_problem = Some(K8sProblem {
                    kind: K8sProblemKind::Failed,
                    message: e.to_string(),
                });
            }
        }
    } else {
        out.namespaces_problem = Some(classify(get("namespaces_err"), rc("namespaces_rc")));
    }
    out
}

// ---- secrets -----------------------------------------------------------------------

const MASK: &str = "***";

/// A Secret object with every value replaced (data, stringData, and the
/// `last-applied-configuration` annotation, which holds them in clear).
pub fn mask_secret(mut v: Value) -> Value {
    for field in ["data", "stringData"] {
        if let Some(Value::Object(m)) = v.get_mut(field) {
            for val in m.values_mut() {
                *val = Value::String(MASK.into());
            }
        }
    }
    if let Some(Value::Object(a)) = v.pointer_mut("/metadata/annotations") {
        for (k, val) in a.iter_mut() {
            if k == "kubectl.kubernetes.io/last-applied-configuration" {
                *val = Value::String(MASK.into());
            }
        }
    }
    v
}

/// One decoded value of a Secret's JSON.
pub fn secret_value(json: &str, key: &str) -> CoreResult<K8sSecretValue> {
    let v: Value = serde_json::from_str(json)
        .map_err(|e| CoreError::domain("k8s.bad_output", e.to_string()))?;
    let raw = v
        .get("data")
        .and_then(|d| d.get(key))
        .and_then(Value::as_str)
        .ok_or_else(|| CoreError::domain("k8s.not_found", "the secret has no such key"))?;
    let bytes = util::base64_decode(raw)
        .ok_or_else(|| CoreError::domain("k8s.bad_output", "the value is not base64"))?;
    let size = bytes.len() as u64;
    Ok(K8sSecretValue {
        text: String::from_utf8(bytes).ok(),
        size,
    })
}

fn check_key(key: &str) -> CoreResult<()> {
    let ok = !key.is_empty()
        && key.len() <= 253
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid("key", "not a secret key"))
    }
}

// ---- Core ----------------------------------------------------------------------------

/// A failed kubectl becomes a typed `k8s.*` error.
fn checked(out: CommandOutput) -> CoreResult<CommandOutput> {
    if out.success() {
        Ok(out)
    } else {
        Err(classify(&out.stderr, out.exit_code).into_error())
    }
}

fn whole(out: &CommandOutput) -> CoreResult<()> {
    if out.truncated {
        Err(CoreError::domain(
            "k8s.too_large",
            "the list is larger than the output limit: choose a namespace",
        ))
    } else {
        Ok(())
    }
}

impl Core {
    async fn k8s_run(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        t: &K8sTarget,
        confirmed: bool,
    ) -> CoreResult<CommandOutput> {
        let out = self
            .remote()
            .run(self.sessions(), session_id, def, script, opts(t, confirmed))
            .await?;
        checked(out)
    }

    /// Contexts, cluster versions and namespaces (ТЗ §19 «Clusters»).
    pub async fn k8s_overview(&self, session_id: &str, t: K8sTarget) -> CoreResult<K8sOverview> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &K8S_OVERVIEW,
                overview_script(&t)?,
                opts(&t, false),
            )
            .await?;
        Ok(parse_overview(&out.stdout, t.context.as_deref(), now_ms()))
    }

    /// One resource list; `namespace` none — all namespaces.
    pub async fn k8s_list(
        &self,
        session_id: &str,
        t: K8sTarget,
        kind: K8sKind,
        namespace: Option<String>,
    ) -> CoreResult<K8sItems> {
        let script = list_script(&t, kind, namespace.as_deref())?;
        let out = self
            .k8s_run(session_id, list_def(kind), script, &t, false)
            .await?;
        whole(&out)?;
        let j = out.stdout.as_str();
        Ok(match kind {
            K8sKind::Namespaces => K8sItems::Namespaces(namespaces(j)?),
            K8sKind::Nodes => K8sItems::Nodes(nodes(j)?),
            K8sKind::Pods => K8sItems::Pods(pods(j)?),
            K8sKind::Deployments => K8sItems::Deployments(workloads(j, false)?),
            K8sKind::StatefulSets => K8sItems::StatefulSets(workloads(j, false)?),
            K8sKind::DaemonSets => K8sItems::DaemonSets(workloads(j, true)?),
            K8sKind::Jobs => K8sItems::Jobs(jobs(j)?),
            K8sKind::CronJobs => K8sItems::CronJobs(cronjobs(j)?),
            K8sKind::Services => K8sItems::Services(services(j)?),
            K8sKind::Ingresses => K8sItems::Ingresses(ingresses(j)?),
            K8sKind::ConfigMaps => K8sItems::ConfigMaps(configmaps(j)?),
            K8sKind::Secrets => K8sItems::Secrets(secrets(j)?),
            K8sKind::PersistentVolumes => K8sItems::PersistentVolumes(pvs(j)?),
            K8sKind::PersistentVolumeClaims => K8sItems::PersistentVolumeClaims(pvcs(j)?),
            K8sKind::Events => K8sItems::Events(events(j)?),
            K8sKind::HelmReleases => K8sItems::HelmReleases(helm_releases(j)?),
        })
    }

    /// CPU and memory from the Metrics API (`kubectl top`), when present.
    pub async fn k8s_top(
        &self,
        session_id: &str,
        t: K8sTarget,
        nodes: bool,
        namespace: Option<String>,
    ) -> CoreResult<Vec<K8sUsageRow>> {
        let script = top_script(&t, nodes, namespace.as_deref())?;
        let out = self
            .k8s_run(session_id, &K8S_TOP, script, &t, false)
            .await?;
        Ok(top(&out.stdout, nodes, !nodes && namespace.is_none()))
    }

    pub async fn k8s_describe(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
    ) -> CoreResult<K8sText> {
        let script = describe_script(&t, &obj)?;
        let out = self
            .k8s_run(session_id, &K8S_DESCRIBE, script, &t, false)
            .await?;
        Ok(K8sText {
            text: out.stdout,
            truncated: out.truncated,
        })
    }

    pub async fn k8s_manifest(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
    ) -> CoreResult<K8sManifest> {
        let script = manifest_script(&t, &obj)?;
        let out = self
            .k8s_run(session_id, &K8S_MANIFEST, script, &t, false)
            .await?;
        whole(&out)?;
        if obj.kind == K8sKind::Secrets {
            let v: Value = serde_json::from_str(&out.stdout)
                .map_err(|e| CoreError::domain("k8s.bad_output", e.to_string()))?;
            let text = serde_json::to_string_pretty(&mask_secret(v))
                .map_err(|e| CoreError::Internal(e.to_string()))?;
            return Ok(K8sManifest {
                format: "json".into(),
                text,
                masked: true,
            });
        }
        Ok(K8sManifest {
            format: "yaml".into(),
            text: out.stdout,
            masked: false,
        })
    }

    pub async fn k8s_logs(
        &self,
        session_id: &str,
        t: K8sTarget,
        req: K8sLogsRequest,
    ) -> CoreResult<K8sText> {
        let script = logs_script(&t, &req)?;
        let out = self
            .k8s_run(session_id, &K8S_LOGS, script, &t, false)
            .await?;
        Ok(K8sText {
            text: out.stdout,
            truncated: out.truncated,
        })
    }

    pub async fn k8s_rollout_history(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
    ) -> CoreResult<Vec<K8sRolloutRevision>> {
        let script = history_script(&t, &obj)?;
        let out = self
            .k8s_run(session_id, &K8S_HISTORY, script, &t, false)
            .await?;
        Ok(rollout_history(&out.stdout))
    }

    pub async fn k8s_scale(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
        replicas: u32,
        confirmed: bool,
    ) -> CoreResult<()> {
        let script = scale_script(&t, &obj, replicas)?;
        self.k8s_run(session_id, &K8S_SCALE, script, &t, confirmed)
            .await
            .map(drop)
    }

    pub async fn k8s_rollout_restart(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
        confirmed: bool,
    ) -> CoreResult<()> {
        let script = restart_script(&t, &obj)?;
        self.k8s_run(session_id, &K8S_RESTART, script, &t, confirmed)
            .await
            .map(drop)
    }

    pub async fn k8s_rollout_undo(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
        revision: Option<u32>,
        confirmed: bool,
    ) -> CoreResult<()> {
        let script = undo_script(&t, &obj, revision)?;
        self.k8s_run(session_id, &K8S_UNDO, script, &t, confirmed)
            .await
            .map(drop)
    }

    pub async fn k8s_delete(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
        confirmed: bool,
    ) -> CoreResult<()> {
        let script = delete_script(&t, &obj)?;
        self.k8s_run(session_id, &K8S_DELETE, script, &t, confirmed)
            .await
            .map(drop)
    }

    /// One value of a Secret, decoded (ТЗ §26: shown only when asked).
    pub async fn k8s_secret_reveal(
        &self,
        session_id: &str,
        t: K8sTarget,
        namespace: String,
        name: String,
        key: String,
        confirmed: bool,
    ) -> CoreResult<K8sSecretValue> {
        check_key(&key)?;
        let obj = K8sObjectRef {
            kind: K8sKind::Secrets,
            namespace: Some(namespace),
            name,
        };
        let script = manifest_script(&t, &obj)?;
        let out = self
            .k8s_run(session_id, &K8S_SECRET_REVEAL, script, &t, confirmed)
            .await?;
        whole(&out)?;
        secret_value(&out.stdout, &key)
    }

    /// A shell in a container (ТЗ §19 «Exec»), typed into `terminal_id`: a
    /// terminal of the same server as `session_id`. Without a terminal it
    /// only checks (and asks for confirmation on production), so the UI can
    /// ask before it opens a tab. Journaled when typed.
    pub async fn k8s_exec(
        &self,
        session_id: &str,
        terminal_id: Option<String>,
        t: K8sTarget,
        req: K8sExecRequest,
        confirmed: bool,
    ) -> CoreResult<String> {
        let line = exec_line(&t, &req)?;
        self.k8s_type_line(&K8S_EXEC, session_id, terminal_id, line, t.sudo, confirmed)
            .await
    }

    /// `kubectl port-forward` (ТЗ §19 «Port Forwarding») on the server's
    /// loopback, typed into a terminal like [`Core::k8s_exec`]: it runs
    /// while the tab runs it, Ctrl+C stops it.
    pub async fn k8s_port_forward(
        &self,
        session_id: &str,
        terminal_id: Option<String>,
        t: K8sTarget,
        req: K8sPortForwardRequest,
        confirmed: bool,
    ) -> CoreResult<String> {
        let line = port_forward_line(&t, &req)?;
        self.k8s_type_line(
            &K8S_PORT_FORWARD,
            session_id,
            terminal_id,
            line,
            t.sudo,
            confirmed,
        )
        .await
    }

    /// An interactive line for a terminal tab: confirmation like an engine
    /// action, then typed into `terminal_id` and journaled.
    async fn k8s_type_line(
        &self,
        def: &'static CommandDef,
        session_id: &str,
        terminal_id: Option<String>,
        line: String,
        sudo: bool,
        confirmed: bool,
    ) -> CoreResult<String> {
        let engine = self.remote();
        let target = engine.target(self.sessions(), session_id).await?;
        if RemoteEngine::needs_confirmation(def, target.environment) && !confirmed {
            let preview = ActionPreview {
                command: def.id.to_owned(),
                label: def.label.to_owned(),
                danger: def.danger,
                preview: line.clone(),
                sudo,
                targets: vec![target],
            };
            return Err(CoreError::domain_with(
                "remote.confirmation_required",
                "this action must be confirmed",
                serde_json::to_value(&preview).map_err(|e| CoreError::Internal(e.to_string()))?,
            ));
        }
        let Some(terminal) = terminal_id else {
            return Ok(line);
        };
        let term = engine.target(self.sessions(), &terminal).await?;
        if term.profile_id != target.profile_id {
            return Err(CoreError::invalid(
                "terminalId",
                "is not a terminal of the same server",
            ));
        }
        let mut data = line.clone().into_bytes();
        data.push(b'\r');
        let result = self.sessions().write(&terminal, data).await;
        let entry = AuditEntry {
            at: now_ms(),
            target: target.address.clone(),
            environment: target.environment.as_str().to_owned(),
            command: def.id.to_owned(),
            preview: line.clone(),
            sudo,
            outcome: if result.is_ok() { "ok" } else { "failed" }.to_owned(),
            exit_code: None,
            duration_ms: 0,
        };
        if let Err(e) = engine.audit().record(&target.profile_id, entry).await {
            tracing::warn!(error = %e, "audit entry not written");
        }
        result.map(|()| line)
    }

    /// What an edited manifest would change (ТЗ §19 «редактирование
    /// YAML»): `kubectl diff`, a server-side dry run. Empty — no change.
    pub async fn k8s_diff(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
        yaml: String,
    ) -> CoreResult<K8sText> {
        // Checked before anything is written to the server.
        diff_script(&t, &obj, "/x")?;
        let (fs, file) = self.k8s_stage(session_id, &yaml).await?;
        let result = match diff_script(&t, &obj, &file) {
            Ok(script) => self.k8s_run(session_id, &K8S_DIFF, script, &t, false).await,
            Err(e) => Err(e),
        };
        unstage(&fs, &file).await;
        let out = result?;
        Ok(K8sText {
            text: out.stdout,
            truncated: out.truncated,
        })
    }

    /// The edited manifest replaces the object: confirmed (Caution) and
    /// journaled by the engine; refused by the API server when the object
    /// changed since it was read.
    pub async fn k8s_replace(
        &self,
        session_id: &str,
        t: K8sTarget,
        obj: K8sObjectRef,
        yaml: String,
        confirmed: bool,
    ) -> CoreResult<()> {
        replace_script(&t, &obj, "/x")?;
        let (fs, file) = self.k8s_stage(session_id, &yaml).await?;
        let result = match replace_script(&t, &obj, &file) {
            Ok(script) => {
                self.k8s_run(session_id, &K8S_REPLACE, script, &t, confirmed)
                    .await
            }
            Err(e) => Err(e),
        };
        unstage(&fs, &file).await;
        result.map(drop)
    }

    /// Writes `yaml` over SFTP into the login user's private staging
    /// folder (0700) for kubectl to read with `-f`.
    async fn k8s_stage(
        &self,
        session_id: &str,
        yaml: &str,
    ) -> CoreResult<(jafari_sftp::RemoteFs, String)> {
        if yaml.trim().is_empty() {
            return Err(CoreError::invalid("yaml", "is empty"));
        }
        if yaml.len() > MAX_MANIFEST {
            return Err(CoreError::invalid("yaml", "is larger than 1 MiB"));
        }
        let fs = self.sessions().open_sftp(session_id).await?;
        let file = staging_path(fs.home(), yaml);
        let dir = format!("{}/{STAGING_DIR}", fs.home().trim_end_matches('/'));
        let sftp = |e: jafari_sftp::SftpError| CoreError::domain(e.code(), e.to_string());
        fs.mkdir_all(&dir).await.map_err(sftp)?;
        fs.chmod(&dir, 0o700).await.map_err(sftp)?;
        jafari_sftp::ops::write_text(
            &jafari_sftp::ops::Fs::Remote(fs.clone()),
            &file,
            yaml,
            None,
            None,
        )
        .await
        .map_err(sftp)?;
        Ok((fs, file))
    }
}

/// Removes a staged manifest; a leftover (the connection dropped) stays in
/// the private folder and is overwritten by the same text next time.
async fn unstage(fs: &jafari_sftp::RemoteFs, file: &str) {
    if let Err(e) = fs.remove(file).await {
        tracing::warn!(error = %e, "staged manifest not removed");
    }
}

/// Helm releases are listed by `helm`, under their own registry id.
fn list_def(kind: K8sKind) -> &'static CommandDef {
    if kind == K8sKind::HelmReleases {
        &K8S_HELM
    } else {
        &K8S_LIST
    }
}

#[cfg(test)]
mod tests;
