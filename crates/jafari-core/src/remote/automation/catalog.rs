//! What a runbook step can be: a curated list of Command Registry commands
//! with typed fields, the typed facts their results carry, and how each one
//! is built — always by the owning module's own script builder and checks
//! (`services::action_script`, `docker::compose_action_script`,
//! `pkg::change_script` …), so a runbook can do nothing a section cannot.
//!
//! Commands that need an object picked on one particular server (a PID, a
//! file in a tree, a Kubernetes pod) are not here: a runbook replays the same
//! step on many servers, and those values do not carry over.

use std::time::Duration;

use serde::Serialize;
use ts_rs::TS;

use super::{BoundStep, Fact, StepStatus, Value};
use crate::remote::CommandOutput;
use crate::remote::capabilities::ServerCapabilities;
use crate::remote::docker::parse::DockerComposeProject;
use crate::remote::docker::{
    self, DockerComposeCommand, DockerComposeTarget, DockerContainerAction,
};
use crate::remote::git::{self, GitSyncAction};
use crate::remote::logs::{self, LineFormat, LogLevel, LogQuery, LogSource, TimeSpec};
use crate::remote::net::NetSource;
use crate::remote::net::diag::{self, DiagRequest, DiagResult};
use crate::remote::registry::{self, CommandDef, CommandKind, Danger};
use crate::remote::shell::Script;
use crate::remote::sysadmin::pkg::{self, PlanKind};
use crate::remote::sysadmin::timers;
use crate::remote::system::services::{self, ServiceAction, ServiceManager};
use crate::remote::system::{ActionOutcome, clip};
use crate::{CoreError, CoreResult};

/// The local pause between steps (not a server command).
pub const WAIT: &str = "automation.wait";

/// The type of a step field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FieldKind {
    Text,
    Number { min: i64, max: i64 },
    Bool,
    List,
    Choice { options: &'static [&'static str] },
}

impl FieldKind {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Number { .. } => "number",
            Self::Bool => "bool",
            Self::List => "list",
            Self::Choice { .. } => "choice",
        }
    }
}

#[derive(Debug)]
pub struct FieldSpec {
    pub name: &'static str,
    pub kind: FieldKind,
    pub required: bool,
    pub default: Option<Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoFactKind")]
pub enum FactKind {
    Bool,
    Number,
    Text,
}

#[derive(Debug)]
pub struct FactSpec {
    pub name: &'static str,
    pub kind: FactKind,
}

/// Facts every step has.
pub static COMMON_FACTS: &[FactSpec] = &[
    FactSpec {
        name: "ok",
        kind: FactKind::Bool,
    },
    FactSpec {
        name: "exitCode",
        kind: FactKind::Number,
    },
];

/// The module a step belongs to (the UI groups the picker by it).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoModule")]
pub enum Module {
    Services,
    Docker,
    Logs,
    Packages,
    Git,
    Scheduler,
    Network,
    Flow,
}

#[derive(Debug)]
pub struct StepSpec {
    pub command: &'static str,
    pub module: Module,
    pub kind: CommandKind,
    /// The registry entry's danger (the plan shows the one actually
    /// resolved: stopping sshd is destructive, stopping nginx is not).
    pub danger: Danger,
    pub fields: Vec<FieldSpec>,
    pub facts: Vec<FactSpec>,
    /// Runs here, not on the server.
    pub local: bool,
}

fn text(name: &'static str) -> FieldSpec {
    FieldSpec {
        name,
        kind: FieldKind::Text,
        required: true,
        default: None,
    }
}

fn opt_text(name: &'static str, default: Option<&str>) -> FieldSpec {
    FieldSpec {
        name,
        kind: FieldKind::Text,
        required: false,
        default: default.map(|d| Value::Text(d.to_owned())),
    }
}

fn list(name: &'static str, required: bool) -> FieldSpec {
    FieldSpec {
        name,
        kind: FieldKind::List,
        required,
        default: None,
    }
}

fn number(name: &'static str, min: i64, max: i64, default: i64) -> FieldSpec {
    FieldSpec {
        name,
        kind: FieldKind::Number { min, max },
        required: false,
        default: Some(Value::Number(default)),
    }
}

fn flag(name: &'static str) -> FieldSpec {
    FieldSpec {
        name,
        kind: FieldKind::Bool,
        required: false,
        default: Some(Value::Bool(false)),
    }
}

fn choice(name: &'static str, options: &'static [&'static str], default: &str) -> FieldSpec {
    FieldSpec {
        name,
        kind: FieldKind::Choice { options },
        required: false,
        default: Some(Value::Text(default.to_owned())),
    }
}

fn fact(name: &'static str, kind: FactKind) -> FactSpec {
    FactSpec { name, kind }
}

const PRIORITIES: &[&str] = &[
    "emerg", "alert", "crit", "err", "warning", "notice", "info", "debug",
];
const PLAN_KINDS: &[&str] = &["install", "upgrade", "remove"];

fn from_def(def: &'static CommandDef, module: Module, fields: Vec<FieldSpec>) -> StepSpec {
    StepSpec {
        command: def.id,
        module,
        kind: def.kind,
        danger: def.danger,
        fields,
        facts: Vec::new(),
        local: false,
    }
}

fn with_facts(mut s: StepSpec, facts: Vec<FactSpec>) -> StepSpec {
    s.facts = facts;
    s
}

fn build_catalog() -> Vec<StepSpec> {
    use crate::remote::system::services as svc;
    let unit = || vec![text("unit")];
    let containers = || vec![list("containers", true)];
    let project = || vec![text("project")];
    let log_facts = || {
        vec![
            fact("lines", FactKind::Number),
            fact("errors", FactKind::Number),
        ]
    };
    vec![
        // ---- services (ТЗ §8)
        from_def(&svc::SVC_START, Module::Services, unit()),
        from_def(&svc::SVC_STOP, Module::Services, unit()),
        from_def(&svc::SVC_RESTART, Module::Services, unit()),
        from_def(&svc::SVC_RELOAD, Module::Services, unit()),
        from_def(&svc::SVC_ENABLE, Module::Services, unit()),
        from_def(&svc::SVC_DISABLE, Module::Services, unit()),
        from_def(&svc::SVC_RESET_FAILED, Module::Services, unit()),
        from_def(&svc::SVC_DAEMON_RELOAD, Module::Services, vec![]),
        with_facts(
            from_def(&svc::SVC_DETAIL, Module::Services, unit()),
            vec![
                fact("activeState", FactKind::Text),
                fact("subState", FactKind::Text),
                fact("unitFileState", FactKind::Text),
                fact("running", FactKind::Bool),
                fact("restarts", FactKind::Number),
            ],
        ),
        // ---- Docker (ТЗ §7)
        from_def(&docker::DOCKER_START, Module::Docker, containers()),
        from_def(&docker::DOCKER_STOP, Module::Docker, containers()),
        from_def(&docker::DOCKER_RESTART, Module::Docker, containers()),
        from_def(
            &docker::DOCKER_IMAGE_PULL,
            Module::Docker,
            vec![text("reference")],
        ),
        from_def(&docker::DOCKER_COMPOSE_PULL, Module::Docker, project()),
        from_def(&docker::DOCKER_COMPOSE_UP, Module::Docker, project()),
        from_def(&docker::DOCKER_COMPOSE_RESTART, Module::Docker, project()),
        from_def(&docker::DOCKER_COMPOSE_START, Module::Docker, project()),
        from_def(&docker::DOCKER_COMPOSE_STOP, Module::Docker, project()),
        from_def(&docker::DOCKER_COMPOSE_BUILD, Module::Docker, project()),
        from_def(
            &docker::DOCKER_COMPOSE_DOWN,
            Module::Docker,
            vec![text("project"), flag("volumes")],
        ),
        with_facts(
            from_def(
                &docker::DOCKER_CONTAINERS,
                Module::Docker,
                vec![text("container")],
            ),
            vec![
                fact("found", FactKind::Bool),
                fact("state", FactKind::Text),
                fact("health", FactKind::Text),
                fact("running", FactKind::Bool),
            ],
        ),
        with_facts(
            from_def(
                &docker::DOCKER_LOGS,
                Module::Docker,
                vec![text("container"), number("minutes", 1, 1440, 15)],
            ),
            log_facts(),
        ),
        // ---- Log Viewer (ТЗ §12)
        with_facts(
            from_def(
                &logs::LOGS_JOURNAL,
                Module::Logs,
                vec![
                    opt_text("unit", None),
                    number("minutes", 1, 1440, 15),
                    choice("priority", PRIORITIES, "err"),
                ],
            ),
            log_facts(),
        ),
        // ---- packages (ТЗ §18): plan → apply
        from_def(&pkg::PKG_REFRESH, Module::Packages, vec![]),
        with_facts(
            from_def(
                &pkg::PKG_PLAN,
                Module::Packages,
                vec![
                    choice("kind", PLAN_KINDS, "upgrade"),
                    list("packages", false),
                ],
            ),
            vec![fact("changes", FactKind::Number)],
        ),
        from_def(
            &pkg::PKG_INSTALL,
            Module::Packages,
            vec![list("packages", true)],
        ),
        from_def(
            &pkg::PKG_UPGRADE,
            Module::Packages,
            vec![list("packages", false)],
        ),
        from_def(
            &pkg::PKG_REMOVE,
            Module::Packages,
            vec![list("packages", true)],
        ),
        // ---- Git (ТЗ §20)
        from_def(&git::GIT_FETCH, Module::Git, vec![text("repo")]),
        from_def(&git::GIT_PULL, Module::Git, vec![text("repo")]),
        // ---- scheduler (ТЗ §17)
        from_def(&timers::TIMER_RUN, Module::Scheduler, unit()),
        // ---- network (ТЗ §10)
        with_facts(
            from_def(
                &crate::remote::net::NET_PORT_CHECK,
                Module::Network,
                vec![
                    opt_text("host", Some("127.0.0.1")),
                    text("ports"),
                    number("timeoutMs", 200, 10_000, 2000),
                ],
            ),
            vec![
                fact("open", FactKind::Number),
                fact("closed", FactKind::Number),
                fact("allOpen", FactKind::Bool),
            ],
        ),
        // ---- flow
        StepSpec {
            command: WAIT,
            module: Module::Flow,
            kind: CommandKind::Read,
            danger: Danger::Safe,
            fields: vec![FieldSpec {
                name: "seconds",
                kind: FieldKind::Number { min: 1, max: 600 },
                required: true,
                default: Some(Value::Number(5)),
            }],
            facts: vec![],
            local: true,
        },
    ]
}

static CATALOG: std::sync::LazyLock<Vec<StepSpec>> = std::sync::LazyLock::new(build_catalog);

pub fn all() -> &'static [StepSpec] {
    &CATALOG
}

pub fn spec(command: &str) -> Option<&'static StepSpec> {
    all().iter().find(|s| s.command == command)
}

// ---- the catalog as the UI sees it ----------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, rename = "AutoFieldKind")]
pub enum FieldKindDto {
    Text,
    Number {
        #[ts(type = "number")]
        min: i64,
        #[ts(type = "number")]
        max: i64,
    },
    Bool,
    List,
    Choice {
        options: Vec<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoField")]
pub struct FieldDto {
    pub name: String,
    pub kind: FieldKindDto,
    pub required: bool,
    pub default: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoFactSpec")]
pub struct FactDto {
    pub name: String,
    pub kind: FactKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "AutoCommand")]
pub struct CommandDto {
    pub command: String,
    pub module: Module,
    pub kind: CommandKind,
    pub danger: Danger,
    /// The registry's label (Russian; the UI has its own strings by id).
    pub label: String,
    pub fields: Vec<FieldDto>,
    /// Own facts first, then `ok` and `exitCode`.
    pub facts: Vec<FactDto>,
    pub local: bool,
}

pub fn describe() -> Vec<CommandDto> {
    all()
        .iter()
        .map(|s| CommandDto {
            command: s.command.to_owned(),
            module: s.module,
            kind: s.kind,
            danger: s.danger,
            label: registry::find(s.command)
                .map(|d| d.label.to_owned())
                .unwrap_or_else(|| "Пауза".to_owned()),
            fields: s
                .fields
                .iter()
                .map(|f| FieldDto {
                    name: f.name.to_owned(),
                    kind: match &f.kind {
                        FieldKind::Text => FieldKindDto::Text,
                        FieldKind::Number { min, max } => FieldKindDto::Number {
                            min: *min,
                            max: *max,
                        },
                        FieldKind::Bool => FieldKindDto::Bool,
                        FieldKind::List => FieldKindDto::List,
                        FieldKind::Choice { options } => FieldKindDto::Choice {
                            options: options.iter().map(|o| (*o).to_owned()).collect(),
                        },
                    },
                    required: f.required,
                    default: f.default.clone(),
                })
                .collect(),
            facts: s
                .facts
                .iter()
                .chain(COMMON_FACTS)
                .map(|f| FactDto {
                    name: f.name.to_owned(),
                    kind: f.kind,
                })
                .collect(),
            local: s.local,
        })
        .collect()
}

// ---- building -------------------------------------------------------------------

/// What planning knows about one server.
#[derive(Debug)]
pub struct PlanCtx<'a> {
    pub caps: &'a ServerCapabilities,
    /// `docker compose ls`, read once when a Compose step needs it.
    pub compose: Option<&'a [DockerComposeProject]>,
}

/// What runs for a step.
#[derive(Clone, Debug)]
pub enum Exec {
    Remote {
        def: &'static CommandDef,
        script: Script,
    },
    Wait(Duration),
}

/// How to read a step's output into a status and facts.
#[derive(Clone, Debug)]
pub enum Interp {
    /// Success = exit code 0.
    Action,
    ServiceDetail {
        manager: ServiceManager,
        unit: String,
    },
    Container {
        name: String,
    },
    LogLines {
        format: LineFormat,
    },
    PkgPlan {
        pm: crate::remote::capabilities::PackageManager,
        kind: PlanKind,
        packages: Vec<String>,
    },
    Ports {
        request: DiagRequest,
    },
    Wait,
}

#[derive(Clone, Debug)]
pub struct Planned {
    pub exec: Exec,
    pub interp: Interp,
}

impl Planned {
    fn remote(def: &'static CommandDef, script: Script, interp: Interp) -> Self {
        Self {
            exec: Exec::Remote { def, script },
            interp,
        }
    }

    pub fn def(&self) -> Option<&'static CommandDef> {
        match &self.exec {
            Exec::Remote { def, .. } => Some(def),
            Exec::Wait(_) => None,
        }
    }
}

fn service_manager(caps: &ServerCapabilities) -> CoreResult<ServiceManager> {
    ServiceManager::of(caps).ok_or_else(|| {
        CoreError::domain(
            "services.no_manager",
            "no supported service manager (systemd, OpenRC, SysV service) on this server",
        )
    })
}

fn package_manager(
    caps: &ServerCapabilities,
) -> CoreResult<crate::remote::capabilities::PackageManager> {
    caps.package_manager.ok_or_else(|| {
        CoreError::domain(
            "sysadmin.missing_tool",
            "no supported package manager (apt, dnf, yum, pacman, apk, zypper)",
        )
    })
}

fn need_docker(caps: &ServerCapabilities) -> CoreResult<()> {
    if caps.docker.installed {
        Ok(())
    } else {
        Err(CoreError::domain(
            "automation.no_docker",
            "Docker is not installed on this server",
        ))
    }
}

fn need_tool(caps: &ServerCapabilities, tool: &'static str) -> CoreResult<()> {
    if caps.has(tool) {
        Ok(())
    } else {
        Err(CoreError::domain(
            "automation.missing_tool",
            format!("{tool} is not installed on this server"),
        ))
    }
}

fn plan_kind(v: &str) -> PlanKind {
    match v {
        "install" => PlanKind::Install,
        "remove" => PlanKind::Remove,
        _ => PlanKind::Upgrade,
    }
}

fn clean_list(v: &[String]) -> Vec<String> {
    v.iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Builds one bound step for one server with the owning module's builder.
pub fn build(step: &BoundStep, ctx: &PlanCtx<'_>) -> CoreResult<Planned> {
    let caps = ctx.caps;
    if !step.spec.local && !caps.posix {
        return Err(CoreError::domain(
            "automation.not_posix",
            "server tools need a POSIX shell on the server",
        ));
    }
    let c = step.spec.command;
    let service = |action: ServiceAction| -> CoreResult<Planned> {
        let manager = service_manager(caps)?;
        let (def, script) = services::action_script(manager, action, step.need_text("unit")?)?;
        Ok(Planned::remote(def, script, Interp::Action))
    };
    let container = |action: DockerContainerAction| -> CoreResult<Planned> {
        need_docker(caps)?;
        let ids = clean_list(step.list("containers"));
        if ids.is_empty() {
            return Err(CoreError::invalid("containers", "required"));
        }
        let (def, script) = docker::container_action_script(action, &ids)?;
        Ok(Planned::remote(def, script, Interp::Action))
    };
    let compose = |command: DockerComposeCommand| -> CoreResult<Planned> {
        need_docker(caps)?;
        let project = step.need_text("project")?;
        let found = ctx
            .compose
            .unwrap_or_default()
            .iter()
            .find(|p| p.name == project)
            .ok_or_else(|| {
                CoreError::domain(
                    "automation.compose_not_found",
                    format!("no Compose project «{project}» on this server"),
                )
            })?;
        let target = DockerComposeTarget {
            project: found.name.clone(),
            files: found.config_files.clone(),
        };
        let (def, script) = docker::compose_action_script(&target, command)?;
        Ok(Planned::remote(def, script, Interp::Action))
    };
    let log_lines = |source: LogSource| -> CoreResult<Planned> {
        let minutes = u32::try_from(step.number("minutes").unwrap_or(15)).unwrap_or(15);
        let req = logs::stream_request(LogQuery {
            source,
            tail: 5000,
            follow: false,
            since: Some(TimeSpec::Ago { minutes }),
            until: None,
            sudo: None,
        })?;
        Ok(Planned::remote(
            req.def,
            req.script,
            Interp::LogLines { format: req.format },
        ))
    };
    let pkg_change = |kind: PlanKind| -> CoreResult<Planned> {
        let pm = package_manager(caps)?;
        let pkgs = clean_list(step.list("packages"));
        Ok(Planned::remote(
            pkg::def_for(kind),
            pkg::change_script(pm, kind, &pkgs)?,
            Interp::Action,
        ))
    };
    let git_sync = |action: GitSyncAction, def: &'static CommandDef| -> CoreResult<Planned> {
        need_tool(caps, "git").or_else(|e| caps.git_version.as_ref().map(|_| ()).ok_or(e))?;
        let repo = step.need_text("repo")?;
        git::check_repo(repo)?;
        Ok(Planned::remote(
            def,
            git::sync_script(repo, action, None)?,
            Interp::Action,
        ))
    };

    match c {
        "services.start" => service(ServiceAction::Start),
        "services.stop" => service(ServiceAction::Stop),
        "services.restart" => service(ServiceAction::Restart),
        "services.reload" => service(ServiceAction::Reload),
        "services.enable" => service(ServiceAction::Enable),
        "services.disable" => service(ServiceAction::Disable),
        "services.reset_failed" => service(ServiceAction::ResetFailed),
        "services.daemon_reload" => {
            if service_manager(caps)? != ServiceManager::Systemd {
                return Err(CoreError::domain(
                    "services.unsupported",
                    "daemon-reload is a systemd command",
                ));
            }
            Ok(Planned::remote(
                &services::SVC_DAEMON_RELOAD,
                services::daemon_reload_script(),
                Interp::Action,
            ))
        }
        "services.detail" => {
            let manager = service_manager(caps)?;
            let unit = step.need_text("unit")?;
            Ok(Planned::remote(
                &services::SVC_DETAIL,
                services::detail_script(manager, unit)?,
                Interp::ServiceDetail {
                    manager,
                    unit: unit.to_owned(),
                },
            ))
        }
        "docker.start" => container(DockerContainerAction::Start),
        "docker.stop" => container(DockerContainerAction::Stop),
        "docker.restart" => container(DockerContainerAction::Restart),
        "docker.image_pull" => {
            need_docker(caps)?;
            let reference = step.need_text("reference")?.to_owned();
            let (def, script) =
                docker::image_action_script(&docker::DockerImageAction::Pull { reference })?;
            Ok(Planned::remote(def, script, Interp::Action))
        }
        "docker.compose_pull" => compose(DockerComposeCommand::Pull),
        "docker.compose_up" => compose(DockerComposeCommand::Up),
        "docker.compose_restart" => compose(DockerComposeCommand::Restart),
        "docker.compose_start" => compose(DockerComposeCommand::Start),
        "docker.compose_stop" => compose(DockerComposeCommand::Stop),
        "docker.compose_build" => compose(DockerComposeCommand::Build),
        "docker.compose_down" => compose(DockerComposeCommand::Down {
            volumes: step.flag("volumes"),
        }),
        "docker.containers" => {
            need_docker(caps)?;
            let name = step.need_text("container")?;
            crate::remote::shell::check_name("container", name)?;
            Ok(Planned::remote(
                &docker::DOCKER_CONTAINERS,
                docker::containers_script(),
                Interp::Container {
                    name: name.to_owned(),
                },
            ))
        }
        "docker.logs" => {
            need_docker(caps)?;
            let id = step.need_text("container")?.to_owned();
            log_lines(LogSource::Container { id })
        }
        "logs.journal" => {
            if !caps.has("journalctl")
                && caps.init != crate::remote::capabilities::InitSystem::Systemd
            {
                return Err(CoreError::domain(
                    "automation.missing_tool",
                    "journalctl is not available on this server",
                ));
            }
            let unit = step
                .text("unit")
                .map(str::trim)
                .filter(|u| !u.is_empty())
                .map(str::to_owned);
            let priority = step
                .text("priority")
                .and_then(|p| PRIORITIES.iter().position(|x| *x == p))
                .and_then(|i| u8::try_from(i).ok())
                .unwrap_or(3);
            log_lines(LogSource::Journal {
                unit,
                priority: Some(priority),
            })
        }
        "pkg.refresh" => {
            let pm = package_manager(caps)?;
            Ok(Planned::remote(
                &pkg::PKG_REFRESH,
                pkg::refresh_script(pm)?,
                Interp::Action,
            ))
        }
        "pkg.plan" => {
            let pm = package_manager(caps)?;
            let kind = plan_kind(step.text("kind").unwrap_or("upgrade"));
            let packages = clean_list(step.list("packages"));
            Ok(Planned::remote(
                &pkg::PKG_PLAN,
                pkg::plan_script(pm, kind, &packages)?,
                Interp::PkgPlan { pm, kind, packages },
            ))
        }
        "pkg.install" => pkg_change(PlanKind::Install),
        "pkg.upgrade" => pkg_change(PlanKind::Upgrade),
        "pkg.remove" => pkg_change(PlanKind::Remove),
        "git.fetch" => git_sync(GitSyncAction::Fetch, &git::GIT_FETCH),
        "git.pull" => git_sync(GitSyncAction::Pull, &git::GIT_PULL),
        "sched.timer_run" => {
            let unit = step.need_text("unit")?;
            if !unit.ends_with(".service") {
                return Err(CoreError::invalid("unit", "must end with .service"));
            }
            Ok(Planned::remote(
                &timers::TIMER_RUN,
                timers::action_script(&timers::TIMER_RUN, unit)?,
                Interp::Action,
            ))
        }
        "net.port_check" => {
            let request = DiagRequest::Ports {
                host: step.text("host").unwrap_or("127.0.0.1").to_owned(),
                ports: step.need_text("ports")?.to_owned(),
                timeout_ms: u32::try_from(step.number("timeoutMs").unwrap_or(2000)).unwrap_or(2000),
            }
            .validated()?;
            let (def, script) = diag::server_script(&request)?;
            Ok(Planned::remote(def, script, Interp::Ports { request }))
        }
        WAIT => {
            let secs = u64::try_from(step.number("seconds").unwrap_or(5)).unwrap_or(5);
            Ok(Planned {
                exec: Exec::Wait(Duration::from_secs(secs.clamp(1, 600))),
                interp: Interp::Wait,
            })
        }
        other => Err(CoreError::invalid(
            "command",
            format!("«{other}» cannot be a runbook step"),
        )),
    }
}

/// Whether any step needs `docker compose ls` read first.
pub fn needs_compose(steps: &[BoundStep]) -> bool {
    steps
        .iter()
        .any(|s| s.spec.command.starts_with("docker.compose_"))
}

// ---- interpreting ---------------------------------------------------------------

/// A step's output read into a status and typed facts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Interpreted {
    pub status: StepStatus,
    pub message: String,
    pub needs_root: bool,
    pub facts: Vec<Fact>,
}

/// Bytes of server text a step result keeps.
pub const MAX_MESSAGE: usize = 2048;

fn failed(out: &CommandOutput) -> Interpreted {
    let o = ActionOutcome::from_output(out);
    Interpreted {
        status: StepStatus::Failed,
        message: clip(&o.message, MAX_MESSAGE),
        needs_root: o.needs_root,
        facts: Vec::new(),
    }
}

/// Reads `out` per `interp`. Facts `ok` and `exitCode` are added by the runner.
pub fn interpret(interp: &Interp, out: &CommandOutput) -> Interpreted {
    match interp {
        Interp::Action | Interp::Wait => {
            let o = ActionOutcome::from_output(out);
            Interpreted {
                status: if o.ok {
                    StepStatus::Ok
                } else {
                    StepStatus::Failed
                },
                message: clip(&o.message, MAX_MESSAGE),
                needs_root: o.needs_root,
                facts: Vec::new(),
            }
        }
        Interp::ServiceDetail { manager, unit } => {
            if !out.success() && out.stdout.trim().is_empty() {
                return failed(out);
            }
            let d = services::parse_detail(*manager, unit, &out.stdout);
            let u = &d.unit;
            Interpreted {
                status: StepStatus::Ok,
                message: format!("{}: {} ({})", unit, u.active_state, u.sub_state),
                needs_root: false,
                facts: vec![
                    Fact::new("activeState", Value::Text(u.active_state.clone())),
                    Fact::new("subState", Value::Text(u.sub_state.clone())),
                    Fact::new("unitFileState", Value::Text(u.unit_file_state.clone())),
                    Fact::new("running", Value::Bool(u.active_state == "active")),
                    Fact::new(
                        "restarts",
                        Value::Number(i64::from(u.restarts.unwrap_or(0))),
                    ),
                ],
            }
        }
        Interp::Container { name } => {
            if !out.success() {
                return failed(out);
            }
            let list = docker::parse::parse_containers(&out.stdout);
            let c = list
                .iter()
                .find(|c| c.name == *name || c.name.trim_start_matches('/') == name)
                .or_else(|| {
                    list.iter()
                        .find(|c| name.len() >= 12 && c.id.starts_with(name.as_str()))
                });
            let (found, state, health) = match c {
                Some(c) => (true, c.state.clone(), c.health.clone().unwrap_or_default()),
                None => (false, String::new(), String::new()),
            };
            Interpreted {
                status: StepStatus::Ok,
                message: if found {
                    format!("{name}: {state}")
                } else {
                    format!("{name}: not found")
                },
                needs_root: false,
                facts: vec![
                    Fact::new("found", Value::Bool(found)),
                    Fact::new("running", Value::Bool(state == "running")),
                    Fact::new("state", Value::Text(state)),
                    Fact::new("health", Value::Text(health)),
                ],
            }
        }
        Interp::LogLines { format } => {
            if !out.success() && out.stdout.trim().is_empty() {
                return failed(out);
            }
            let mut lines = 0i64;
            let mut errors = 0i64;
            let mut last_error = String::new();
            let streams = [(out.stdout.as_str(), false), (out.stderr.as_str(), true)];
            for (text, err) in streams {
                // stderr of journalctl is its own complaints, not log lines.
                if err && *format == LineFormat::JournalJson {
                    continue;
                }
                for raw in text.lines().filter(|l| !l.trim().is_empty()) {
                    let line = logs::parse_line(*format, raw, err);
                    lines += 1;
                    let is_error = match *format {
                        // journalctl -p already kept only that priority and worse.
                        LineFormat::JournalJson => true,
                        _ => matches!(line.level, Some(LogLevel::Error | LogLevel::Fatal)),
                    };
                    if is_error {
                        errors += 1;
                        last_error = line.text;
                    }
                }
            }
            Interpreted {
                status: StepStatus::Ok,
                message: if last_error.is_empty() {
                    format!("{lines}")
                } else {
                    clip(&last_error, MAX_MESSAGE)
                },
                needs_root: false,
                facts: vec![
                    Fact::new("lines", Value::Number(lines)),
                    Fact::new("errors", Value::Number(errors)),
                ],
            }
        }
        Interp::PkgPlan { pm, kind, packages } => {
            let plan = pkg::parse_plan(*pm, *kind, packages, &out.stdout);
            let changes = i64::try_from(plan.items.len()).unwrap_or(i64::MAX);
            let facts = vec![Fact::new("changes", Value::Number(changes))];
            match plan.error {
                Some(e) => Interpreted {
                    status: StepStatus::Failed,
                    message: clip(&e, MAX_MESSAGE),
                    needs_root: crate::remote::system::needs_root(&e),
                    facts,
                },
                None => Interpreted {
                    status: StepStatus::Ok,
                    message: plan
                        .items
                        .iter()
                        .take(20)
                        .map(|i| i.name.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                    needs_root: false,
                    facts,
                },
            }
        }
        Interp::Ports { request } => {
            let mut result = DiagResult::new(request.clone(), NetSource::Server);
            if let Err(e) = diag::parse_server(request, &out.stdout, &mut result) {
                return Interpreted {
                    status: StepStatus::Failed,
                    message: e.to_string(),
                    needs_root: false,
                    facts: Vec::new(),
                };
            }
            let Some(p) = result.ports else {
                return failed(out);
            };
            let open = i64::from(p.open);
            let total = i64::try_from(p.probes.len()).unwrap_or(0);
            Interpreted {
                status: StepStatus::Ok,
                message: p
                    .probes
                    .iter()
                    .map(|x| format!("{} {:?}", x.port, x.state).to_lowercase())
                    .collect::<Vec<_>>()
                    .join(", "),
                needs_root: false,
                facts: vec![
                    Fact::new("open", Value::Number(open)),
                    Fact::new("closed", Value::Number(total - open)),
                    Fact::new("allOpen", Value::Bool(total > 0 && open == total)),
                ],
            }
        }
    }
}
