//! System Service Manager (ТЗ §8): systemd in full, OpenRC and SysV
//! `service` in part — systemd is never assumed (the init system comes from
//! Capability Detection).
//!
//! | | systemd | OpenRC | SysV `service` |
//! |---|---|---|---|
//! | list, state | ✓ (`systemctl show` of every unit) | ✓ (`rc-status`, `rc-update`) | ✓ (`service --status-all`) |
//! | start/stop/restart | ✓ | ✓ | ✓ |
//! | reload | ✓ | ✓ (if the script has it) | ✓ (if the script has it) |
//! | enable/disable | ✓ | ✓ (runlevel `default`) | — |
//! | PID, uptime, CPU, RAM, restarts | ✓ | — | — |
//! | dependencies, unit file, daemon-reload, reset-failed | ✓ | init script | init script |
//!
//! Logs of a unit belong to the Log Viewer (Stage 3a); the details carry the
//! last lines of the journal the way `systemctl status` shows them.

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{ActionOutcome, SudoChoice, act, clip, read};
use crate::remote::capabilities::{InitSystem, ServerCapabilities};
use crate::remote::metrics::{section, sections};
use crate::remote::ops::now_ms;
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script};
use crate::{Core, CoreError, CoreResult};

// ---- registry -------------------------------------------------------------------

pub static SVC_LIST: CommandDef = CommandDef::read("services.list", "Список служб")
    .with_timeout(Duration::from_secs(40))
    .with_limit(8 * 1024 * 1024)
    .polled();
pub static SVC_DETAIL: CommandDef = CommandDef::read("services.detail", "Сведения о службе")
    .with_timeout(Duration::from_secs(20))
    .with_limit(2 * 1024 * 1024);
pub static SVC_START: CommandDef =
    CommandDef::action("services.start", "Запустить службу", Danger::Safe)
        .with_timeout(Duration::from_secs(120));
pub static SVC_STOP: CommandDef =
    CommandDef::action("services.stop", "Остановить службу", Danger::Caution)
        .with_timeout(Duration::from_secs(120));
pub static SVC_STOP_ACCESS: CommandDef = CommandDef::action(
    "services.stop_access",
    "Остановить службу, через которую идёт доступ к серверу",
    Danger::Destructive,
)
.with_timeout(Duration::from_secs(120));
pub static SVC_RESTART: CommandDef =
    CommandDef::action("services.restart", "Перезапустить службу", Danger::Caution)
        .with_timeout(Duration::from_secs(180));
pub static SVC_RELOAD: CommandDef = CommandDef::action(
    "services.reload",
    "Перечитать конфигурацию службы",
    Danger::Caution,
)
.with_timeout(Duration::from_secs(120));
pub static SVC_ENABLE: CommandDef = CommandDef::action(
    "services.enable",
    "Включить автозапуск службы",
    Danger::Safe,
);
pub static SVC_DISABLE: CommandDef = CommandDef::action(
    "services.disable",
    "Выключить автозапуск службы",
    Danger::Caution,
);
pub static SVC_DISABLE_ACCESS: CommandDef = CommandDef::action(
    "services.disable_access",
    "Выключить автозапуск службы, через которую идёт доступ к серверу",
    Danger::Destructive,
);
pub static SVC_RESET_FAILED: CommandDef = CommandDef::action(
    "services.reset_failed",
    "Сбросить состояние ошибки службы",
    Danger::Safe,
);
pub static SVC_DAEMON_RELOAD: CommandDef = CommandDef::action(
    "services.daemon_reload",
    "Перечитать файлы юнитов systemd (daemon-reload)",
    Danger::Caution,
)
.with_timeout(Duration::from_secs(60));

// ---- types ----------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ServiceManager {
    Systemd,
    Openrc,
    Sysv,
}

/// What the server's service manager lets the UI do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServiceSupport {
    pub enable: bool,
    pub reload: bool,
    pub daemon_reload: bool,
    pub reset_failed: bool,
    /// PID, uptime, CPU, memory, restarts.
    pub resources: bool,
    pub dependencies: bool,
}

impl ServiceManager {
    pub fn support(self) -> ServiceSupport {
        let systemd = self == Self::Systemd;
        ServiceSupport {
            enable: self != Self::Sysv,
            reload: true,
            daemon_reload: systemd,
            reset_failed: systemd,
            resources: systemd,
            dependencies: systemd,
        }
    }

    /// The manager Capability Detection found, if any we can drive.
    pub fn of(caps: &ServerCapabilities) -> Option<Self> {
        match caps.init {
            InitSystem::Systemd if caps.has("systemctl") => Some(Self::Systemd),
            InitSystem::Openrc if caps.has("rc-service") => Some(Self::Openrc),
            _ if caps.has("rc-service") && caps.init != InitSystem::Systemd => Some(Self::Openrc),
            _ if caps.has("service") && caps.init != InitSystem::Systemd => Some(Self::Sysv),
            // `rc-service`/`service` live in /sbin, often off a login user's
            // PATH; the scripts add /sbin and /usr/sbin themselves.
            InitSystem::Openrc => Some(Self::Openrc),
            InitSystem::Sysvinit => Some(Self::Sysv),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServiceUnit {
    /// `nginx.service` (systemd) or the init script's name.
    pub name: String,
    pub description: String,
    /// systemd LoadState (`loaded`, `not-found`, `masked`); empty when the
    /// unit file exists but systemd has not loaded it.
    pub load_state: String,
    /// `active`, `inactive`, `failed`, `activating`, `deactivating`,
    /// `reloading` (OpenRC/SysV states mapped onto these).
    pub active_state: String,
    /// `running`, `exited`, `dead` … (OpenRC: its own word, `started`).
    pub sub_state: String,
    /// `enabled`, `disabled`, `static`, `masked` … (OpenRC: the runlevels).
    pub unit_file_state: String,
    pub main_pid: Option<u32>,
    /// Seconds since it became active.
    pub active_for_secs: Option<f64>,
    #[ts(type = "number | null")]
    pub memory_bytes: Option<u64>,
    /// Cumulative CPU time; the UI turns two lists into a percentage.
    #[ts(type = "number | null")]
    pub cpu_nsec: Option<u64>,
    pub restarts: Option<u32>,
    pub fragment_path: Option<String>,
    /// systemd `Result` (`success`, `exit-code`, `timeout` …).
    pub result: Option<String>,
    /// Stopping or disabling it may cut the way into the server.
    pub access_critical: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServiceList {
    pub manager: ServiceManager,
    pub support: ServiceSupport,
    /// `systemd 255 (255.4-1ubuntu8)`.
    pub version: Option<String>,
    pub units: Vec<ServiceUnit>,
    /// Server uptime when listed (for the UI's CPU rate).
    pub uptime_secs: Option<f64>,
    #[ts(type = "number")]
    pub at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServiceDeps {
    pub requires: Vec<String>,
    pub wants: Vec<String>,
    pub binds_to: Vec<String>,
    pub part_of: Vec<String>,
    pub after: Vec<String>,
    pub before: Vec<String>,
    pub required_by: Vec<String>,
    pub wanted_by: Vec<String>,
    pub conflicts: Vec<String>,
    pub triggered_by: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServiceDetail {
    pub unit: ServiceUnit,
    /// `notify`, `simple`, `forking` …
    pub service_type: Option<String>,
    /// `always`, `on-failure`, `no` …
    pub restart_policy: Option<String>,
    pub user: Option<String>,
    pub tasks: Option<u32>,
    pub status_text: Option<String>,
    pub exec_main_status: Option<i32>,
    pub drop_in_paths: Vec<String>,
    pub can_reload: Option<bool>,
    pub deps: ServiceDeps,
    /// `systemctl cat` (unit file and drop-ins) or the init script.
    pub unit_file: String,
    pub unit_file_truncated: bool,
    /// `rc-service … status` / `service … status` output.
    pub status_output: Option<String>,
    /// The last journal lines (empty without access to the journal).
    pub journal: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ServiceAction {
    Start,
    Stop,
    Restart,
    Reload,
    Enable,
    Disable,
    ResetFailed,
}

// ---- names ----------------------------------------------------------------------

/// Most lines of a unit file shown.
const MAX_UNIT_FILE_LINES: usize = 600;
const JOURNAL_LINES: usize = 30;

/// A unit or init-script name: what systemd and OpenRC accept, nothing that
/// can act as an option, a path or a glob. Backslashes stay (systemd
/// escapes: `systemd-fsck@dev-disk-by\x2duuid-….service`).
pub fn check_unit(manager: ServiceManager, name: &str) -> CoreResult<()> {
    let charset = |c: char| {
        c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | ':' | '-' | '+' | '\\')
    };
    let ok = !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('-')
        && !name.starts_with('.')
        && name.chars().all(charset)
        && match manager {
            ServiceManager::Systemd => {
                name.ends_with(".service") && name.len() > ".service".len() && !name.contains("@.")
            }
            _ => !name.contains('\\'),
        };
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid("unit", "not a service name"))
    }
}

/// Units through which the user reaches the server: stopping or disabling
/// them is destructive, not just disruptive.
pub fn access_critical(name: &str) -> bool {
    let base = name.strip_suffix(".service").unwrap_or(name);
    matches!(
        base,
        "ssh"
            | "sshd"
            | "openssh"
            | "dropbear"
            | "NetworkManager"
            | "systemd-networkd"
            | "networking"
            | "network"
            | "wicked"
            | "dbus"
            | "dbus-broker"
            | "systemd-logind"
    ) || base.starts_with("net.")
}

// ---- scripts --------------------------------------------------------------------

pub fn list_script(manager: ServiceManager) -> Script {
    match manager {
        // Every loaded service (inactive ones too) in one `systemctl show`;
        // names go through NUL so xargs keeps systemd's `\x2d` escapes.
        ServiceManager::Systemd => Script::new().raw(
            "echo @uptime; cat /proc/uptime 2>/dev/null; \
             echo @version; systemctl --version 2>/dev/null | head -n 1; \
             echo @files; systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null; \
             echo @show; systemctl list-units --type=service --all --no-legend --plain --no-pager 2>/dev/null \
               | awk '{print $1}' | tr '\\n' '\\000' | xargs -0 -r systemctl show --no-pager \
               -p Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ActiveEnterTimestampMonotonic,MemoryCurrent,CPUUsageNSec,NRestarts,FragmentPath,Result \
               2>/dev/null; \
             echo @end",
        ),
        ServiceManager::Openrc => Script::new().raw(
            "PATH=\"$PATH:/sbin:/usr/sbin\"; \
             echo @version; rc-status --version 2>/dev/null | head -n 1; \
             echo @list; rc-service --list 2>/dev/null; \
             echo @status; rc-status --all --nocolor 2>/dev/null; \
             echo @runlevels; rc-update show -v 2>/dev/null; \
             echo @end",
        ),
        ServiceManager::Sysv => Script::new().raw(
            "PATH=\"$PATH:/sbin:/usr/sbin\"; \
             echo @status; service --status-all 2>&1 | head -n 2000; \
             echo @end",
        ),
    }
}

const DETAIL_PROPS: &str = "Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ActiveEnterTimestampMonotonic,MemoryCurrent,CPUUsageNSec,NRestarts,FragmentPath,Result,Type,Restart,User,TasksCurrent,StatusText,ExecMainStatus,DropInPaths,CanReload,Requires,Wants,BindsTo,PartOf,After,Before,RequiredBy,WantedBy,Conflicts,TriggeredBy";

pub fn detail_script(manager: ServiceManager, unit: &str) -> CoreResult<Script> {
    check_unit(manager, unit)?;
    Ok(match manager {
        ServiceManager::Systemd => Script::new()
            .raw("echo @uptime; cat /proc/uptime 2>/dev/null; echo @show;")
            .cmd(
                Cmd::new("systemctl")
                    .flag("show")
                    .flag("--no-pager")
                    .flag("-p")
                    .flag(DETAIL_PROPS)
                    .operand(unit)?,
            )
            .raw("2>/dev/null; echo @cat;")
            .cmd(
                Cmd::new("systemctl")
                    .flag("cat")
                    .flag("--no-pager")
                    .operand(unit)?,
            )
            .raw("2>&1 | head -n 601; echo @journal;")
            .cmd(
                Cmd::new("journalctl")
                    .flag("-q")
                    .flag("--no-pager")
                    .flag("-o")
                    .flag("short-iso")
                    .flag("-n")
                    .flag("30")
                    .flag("-u")
                    .arg(unit)?,
            )
            .raw("2>/dev/null | tail -n 30; echo @end"),
        ServiceManager::Openrc | ServiceManager::Sysv => {
            let script_path = format!("/etc/init.d/{unit}");
            let s = Script::new().raw("PATH=\"$PATH:/sbin:/usr/sbin\"; echo @state;");
            let s = if manager == ServiceManager::Openrc {
                s.cmd(Cmd::new("rc-service").operand(unit)?.flag("status"))
                    .raw("2>&1 | head -n 50; echo @runlevels; rc-update show -v 2>/dev/null; echo @cat;")
            } else {
                s.cmd(Cmd::new("service").operand(unit)?.flag("status"))
                    .raw("2>&1 | head -n 50; echo @cat;")
            };
            s.cmd(
                Cmd::new("head")
                    .flag("-n")
                    .flag("601")
                    .operand(&script_path)?,
            )
            .raw("2>&1; echo @end")
        }
    })
}

/// The command for `action` on `unit` and the registry entry it runs as.
pub fn action_script(
    manager: ServiceManager,
    action: ServiceAction,
    unit: &str,
) -> CoreResult<(&'static CommandDef, Script)> {
    check_unit(manager, unit)?;
    let critical = access_critical(unit);
    let def: &'static CommandDef = match action {
        ServiceAction::Start => &SVC_START,
        ServiceAction::Stop if critical => &SVC_STOP_ACCESS,
        ServiceAction::Stop => &SVC_STOP,
        ServiceAction::Restart => &SVC_RESTART,
        ServiceAction::Reload => &SVC_RELOAD,
        ServiceAction::Enable => &SVC_ENABLE,
        ServiceAction::Disable if critical => &SVC_DISABLE_ACCESS,
        ServiceAction::Disable => &SVC_DISABLE,
        ServiceAction::ResetFailed => &SVC_RESET_FAILED,
    };
    let unsupported = || {
        CoreError::domain(
            "services.unsupported",
            "this service manager cannot do that",
        )
    };
    let cmd = match manager {
        ServiceManager::Systemd => {
            let verb = match action {
                ServiceAction::Start => "start",
                ServiceAction::Stop => "stop",
                ServiceAction::Restart => "restart",
                ServiceAction::Reload => "reload",
                ServiceAction::Enable => "enable",
                ServiceAction::Disable => "disable",
                ServiceAction::ResetFailed => "reset-failed",
            };
            // Never wait for a polkit password prompt nobody can answer.
            Cmd::new("systemctl")
                .flag("--no-ask-password")
                .flag(verb)
                .operand(unit)?
        }
        ServiceManager::Openrc => match action {
            ServiceAction::Start
            | ServiceAction::Stop
            | ServiceAction::Restart
            | ServiceAction::Reload => {
                let verb = match action {
                    ServiceAction::Start => "start",
                    ServiceAction::Stop => "stop",
                    ServiceAction::Restart => "restart",
                    _ => "reload",
                };
                Cmd::new("rc-service").operand(unit)?.flag(verb)
            }
            ServiceAction::Enable => Cmd::new("rc-update")
                .flag("add")
                .operand(unit)?
                .flag("default"),
            ServiceAction::Disable => Cmd::new("rc-update")
                .flag("del")
                .operand(unit)?
                .flag("default"),
            ServiceAction::ResetFailed => return Err(unsupported()),
        },
        ServiceManager::Sysv => {
            let verb = match action {
                ServiceAction::Start => "start",
                ServiceAction::Stop => "stop",
                ServiceAction::Restart => "restart",
                ServiceAction::Reload => "reload",
                _ => return Err(unsupported()),
            };
            Cmd::new("service").operand(unit)?.flag(verb)
        }
    };
    let script = Script::new()
        .raw("PATH=\"$PATH:/sbin:/usr/sbin\";")
        .cmd(cmd)
        .raw("2>&1 </dev/null");
    Ok((def, script))
}

pub fn daemon_reload_script() -> Script {
    Script::new().raw("systemctl --no-ask-password daemon-reload 2>&1 </dev/null")
}

// ---- parsing --------------------------------------------------------------------

/// `systemctl show` output: blocks of `Key=Value` separated by blank lines.
fn show_blocks<'a>(lines: &[&'a str]) -> Vec<HashMap<&'a str, &'a str>> {
    let mut out = Vec::new();
    let mut cur: HashMap<&str, &str> = HashMap::new();
    for line in lines {
        if line.trim().is_empty() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            cur.insert(k, v);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn some(v: Option<&&str>) -> Option<String> {
    v.map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// systemd prints `[not set]`, or u64::MAX on older versions, for unknowns.
fn num(v: Option<&&str>) -> Option<u64> {
    v.and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|n| *n != u64::MAX)
}

fn uptime(lines: &[&str]) -> Option<f64> {
    lines
        .first()
        .and_then(|l| l.split_whitespace().next())
        .and_then(|v| v.parse().ok())
}

fn unit_from(p: &HashMap<&str, &str>, uptime: Option<f64>) -> Option<ServiceUnit> {
    let name = p.get("Id")?.trim();
    if name.is_empty() {
        return None;
    }
    let active = p.get("ActiveState").copied().unwrap_or("").trim();
    let mono = num(p.get("ActiveEnterTimestampMonotonic")).filter(|m| *m > 0);
    let active_for_secs = match (uptime, mono) {
        (Some(up), Some(m)) if matches!(active, "active" | "reloading" | "deactivating") => {
            Some((up - m as f64 / 1e6).max(0.0))
        }
        _ => None,
    };
    Some(ServiceUnit {
        name: name.to_owned(),
        description: p
            .get("Description")
            .copied()
            .unwrap_or("")
            .trim()
            .to_owned(),
        load_state: p.get("LoadState").copied().unwrap_or("").trim().to_owned(),
        active_state: active.to_owned(),
        sub_state: p.get("SubState").copied().unwrap_or("").trim().to_owned(),
        unit_file_state: p
            .get("UnitFileState")
            .copied()
            .unwrap_or("")
            .trim()
            .to_owned(),
        main_pid: num(p.get("MainPID"))
            .filter(|n| *n > 0)
            .and_then(|n| u32::try_from(n).ok()),
        active_for_secs,
        memory_bytes: num(p.get("MemoryCurrent")),
        cpu_nsec: num(p.get("CPUUsageNSec")),
        restarts: num(p.get("NRestarts")).and_then(|n| u32::try_from(n).ok()),
        fragment_path: some(p.get("FragmentPath")),
        result: some(p.get("Result")),
        access_critical: access_critical(name),
    })
}

pub fn parse_list(manager: ServiceManager, output: &str, at: i64) -> ServiceList {
    let all = sections(output);
    let mut list = ServiceList {
        manager,
        support: manager.support(),
        version: section(&all, "version")
            .first()
            .map(|l| l.trim().to_owned())
            .filter(|l| !l.is_empty()),
        units: Vec::new(),
        uptime_secs: uptime(section(&all, "uptime")),
        at,
    };
    match manager {
        ServiceManager::Systemd => {
            let mut seen = std::collections::HashSet::new();
            for block in show_blocks(section(&all, "show")) {
                if let Some(u) = unit_from(&block, list.uptime_secs)
                    && seen.insert(u.name.clone())
                {
                    list.units.push(u);
                }
            }
            // Unit files systemd has not loaded (disabled, never started):
            // listed so they can be enabled or started. Templates are not
            // units; their instances are.
            for line in section(&all, "files") {
                let f: Vec<&str> = line.split_whitespace().collect();
                let Some(name) = f.first() else { continue };
                if !name.ends_with(".service") || name.contains("@.") || seen.contains(*name) {
                    continue;
                }
                seen.insert((*name).to_owned());
                list.units.push(ServiceUnit {
                    name: (*name).to_owned(),
                    active_state: "inactive".into(),
                    sub_state: "dead".into(),
                    unit_file_state: f.get(1).copied().unwrap_or("").to_owned(),
                    access_critical: access_critical(name),
                    ..ServiceUnit::default()
                });
            }
        }
        ServiceManager::Openrc => {
            let states = openrc_states(section(&all, "status"));
            let levels = openrc_runlevels(section(&all, "runlevels"));
            let mut names: Vec<&str> = section(&all, "list")
                .iter()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty() && check_unit(manager, l).is_ok())
                .collect();
            for n in states.keys().chain(levels.keys()) {
                if !names.contains(n) {
                    names.push(n);
                }
            }
            names.sort_unstable();
            names.dedup();
            for name in names {
                let raw = states.get(name).copied().unwrap_or("stopped");
                let runlevels = levels.get(name).cloned().unwrap_or_default();
                list.units.push(ServiceUnit {
                    name: name.to_owned(),
                    load_state: "loaded".into(),
                    active_state: openrc_active(raw).into(),
                    sub_state: raw.to_owned(),
                    unit_file_state: if runlevels.is_empty() {
                        "disabled".into()
                    } else {
                        runlevels.join(" ")
                    },
                    access_critical: access_critical(name),
                    ..ServiceUnit::default()
                });
            }
        }
        ServiceManager::Sysv => {
            for line in section(&all, "status") {
                if let Some(u) = sysv_line(line) {
                    list.units.push(u);
                }
            }
        }
    }
    list.units.sort_by(|a, b| a.name.cmp(&b.name));
    list
}

/// ` sshd     [  started  ]` lines of `rc-status --all`; headers and
/// ` * Caching service dependencies` notes are skipped.
fn openrc_states<'a>(lines: &[&'a str]) -> HashMap<&'a str, &'a str> {
    let mut out = HashMap::new();
    for line in lines {
        let t = line.trim();
        if t.is_empty() || t.starts_with('*') || t.contains("Runlevel:") {
            continue;
        }
        let (Some(open), Some(close)) = (t.rfind('['), t.rfind(']')) else {
            continue;
        };
        if close < open {
            continue;
        }
        let name = t[..open].trim();
        let state = t[open + 1..close].trim();
        if !name.is_empty() && !name.contains(' ') && !state.is_empty() {
            out.insert(name, state);
        }
    }
    out
}

/// `rc-update show -v`: `name | boot default` (empty after `|` = none).
fn openrc_runlevels<'a>(lines: &[&'a str]) -> HashMap<&'a str, Vec<String>> {
    let mut out = HashMap::new();
    for line in lines {
        let Some((name, levels)) = line.split_once('|') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let levels: Vec<String> = levels.split_whitespace().map(str::to_owned).collect();
        out.insert(name, levels);
    }
    out
}

fn openrc_active(state: &str) -> &'static str {
    match state {
        "started" => "active",
        "starting" => "activating",
        "stopping" => "deactivating",
        "crashed" | "failed" => "failed",
        _ => "inactive",
    }
}

/// Debian: ` [ + ]  cron`; RHEL: `crond (pid  812) is running...`,
/// `atd is stopped`.
fn sysv_line(line: &str) -> Option<ServiceUnit> {
    let t = line.trim();
    let (name, active, sub) = if let Some(rest) = t.strip_prefix('[') {
        let (mark, name) = rest.split_once(']')?;
        let name = name.trim();
        let (active, sub) = match mark.trim() {
            "+" => ("active", "running"),
            "-" => ("inactive", "stopped"),
            _ => ("unknown", "unknown"),
        };
        (name, active, sub)
    } else {
        let name = t.split_whitespace().next()?;
        if t.contains("is running") {
            (name, "active", "running")
        } else if t.contains("is stopped") || t.contains("not running") {
            (name, "inactive", "stopped")
        } else if t.contains("dead but") {
            (name, "failed", "dead")
        } else {
            return None;
        }
    };
    if check_unit(ServiceManager::Sysv, name).is_err() {
        return None;
    }
    Some(ServiceUnit {
        name: name.to_owned(),
        load_state: "loaded".into(),
        active_state: active.into(),
        sub_state: sub.into(),
        access_critical: access_critical(name),
        ..ServiceUnit::default()
    })
}

fn words(v: Option<&&str>) -> Vec<String> {
    v.map(|s| s.split_whitespace().map(str::to_owned).collect())
        .unwrap_or_default()
}

pub fn parse_detail(manager: ServiceManager, unit: &str, output: &str) -> ServiceDetail {
    let all = sections(output);
    let cat = section(&all, "cat");
    let unit_file_truncated = cat.len() > MAX_UNIT_FILE_LINES;
    let unit_file = clip(
        &cat.iter()
            .take(MAX_UNIT_FILE_LINES)
            .copied()
            .collect::<Vec<_>>()
            .join("\n"),
        512 * 1024,
    );
    if manager != ServiceManager::Systemd {
        let state = section(&all, "state").join("\n");
        let levels = openrc_runlevels(section(&all, "runlevels"));
        let lower = state.to_ascii_lowercase();
        let raw = if lower.contains("started") || lower.contains("is running") {
            "started"
        } else if lower.contains("crashed") || lower.contains("dead but") {
            "crashed"
        } else {
            "stopped"
        };
        let runlevels = levels.get(unit).cloned().unwrap_or_default();
        return ServiceDetail {
            unit: ServiceUnit {
                name: unit.to_owned(),
                load_state: "loaded".into(),
                active_state: openrc_active(raw).into(),
                sub_state: raw.into(),
                unit_file_state: if manager == ServiceManager::Sysv {
                    String::new()
                } else if runlevels.is_empty() {
                    "disabled".into()
                } else {
                    runlevels.join(" ")
                },
                fragment_path: Some(format!("/etc/init.d/{unit}")),
                access_critical: access_critical(unit),
                ..ServiceUnit::default()
            },
            service_type: None,
            restart_policy: None,
            user: None,
            tasks: None,
            status_text: None,
            exec_main_status: None,
            drop_in_paths: Vec::new(),
            can_reload: None,
            deps: ServiceDeps::default(),
            unit_file,
            unit_file_truncated,
            status_output: Some(clip(state.trim(), 8192)),
            journal: Vec::new(),
        };
    }
    let up = uptime(section(&all, "uptime"));
    let blocks = show_blocks(section(&all, "show"));
    let empty = HashMap::new();
    let p = blocks.first().unwrap_or(&empty);
    let unit_info = unit_from(p, up).unwrap_or_else(|| ServiceUnit {
        name: unit.to_owned(),
        load_state: "not-found".into(),
        access_critical: access_critical(unit),
        ..ServiceUnit::default()
    });
    ServiceDetail {
        unit: unit_info,
        service_type: some(p.get("Type")),
        restart_policy: some(p.get("Restart")),
        user: some(p.get("User")),
        tasks: num(p.get("TasksCurrent")).and_then(|n| u32::try_from(n).ok()),
        status_text: some(p.get("StatusText")),
        exec_main_status: p.get("ExecMainStatus").and_then(|v| v.trim().parse().ok()),
        drop_in_paths: words(p.get("DropInPaths")),
        can_reload: p.get("CanReload").map(|v| v.trim() == "yes"),
        deps: ServiceDeps {
            requires: words(p.get("Requires")),
            wants: words(p.get("Wants")),
            binds_to: words(p.get("BindsTo")),
            part_of: words(p.get("PartOf")),
            after: words(p.get("After")),
            before: words(p.get("Before")),
            required_by: words(p.get("RequiredBy")),
            wanted_by: words(p.get("WantedBy")),
            conflicts: words(p.get("Conflicts")),
            triggered_by: words(p.get("TriggeredBy")),
        },
        unit_file,
        unit_file_truncated,
        status_output: None,
        journal: section(&all, "journal")
            .iter()
            .filter(|l| !l.trim().is_empty() && l.trim() != "-- No entries --")
            .take(JOURNAL_LINES)
            .map(|l| clip(l, 2000))
            .collect(),
    }
}

// ---- Core API -------------------------------------------------------------------

async fn manager_of(core: &Core, session_id: &str) -> CoreResult<ServiceManager> {
    let caps = core
        .remote()
        .capabilities(core.sessions(), session_id, false)
        .await?;
    ServiceManager::of(&caps).ok_or_else(|| {
        CoreError::domain(
            "services.no_manager",
            "no supported service manager (systemd, OpenRC, SysV service) on this server",
        )
    })
}

impl Core {
    /// Every service of the server with its state (ТЗ §8).
    pub async fn services_list(&self, session_id: &str) -> CoreResult<ServiceList> {
        let manager = manager_of(self, session_id).await?;
        let out = read(
            self,
            session_id,
            &SVC_LIST,
            list_script(manager),
            SudoChoice::None,
        )
        .await?;
        Ok(parse_list(manager, &out.stdout, now_ms()))
    }

    /// One service: properties, dependencies, unit file, last journal lines.
    pub async fn service_detail(&self, session_id: &str, unit: &str) -> CoreResult<ServiceDetail> {
        let manager = manager_of(self, session_id).await?;
        let out = read(
            self,
            session_id,
            &SVC_DETAIL,
            detail_script(manager, unit)?,
            SudoChoice::None,
        )
        .await?;
        Ok(parse_detail(manager, unit, &out.stdout))
    }

    pub async fn service_action(
        &self,
        session_id: &str,
        unit: &str,
        action: ServiceAction,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ActionOutcome> {
        let manager = manager_of(self, session_id).await?;
        let (def, script) = action_script(manager, action, unit)?;
        act(self, session_id, def, script, sudo, confirmed).await
    }

    pub async fn services_daemon_reload(
        &self,
        session_id: &str,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ActionOutcome> {
        if manager_of(self, session_id).await? != ServiceManager::Systemd {
            return Err(CoreError::domain(
                "services.unsupported",
                "daemon-reload is a systemd command",
            ));
        }
        act(
            self,
            session_id,
            &SVC_DAEMON_RELOAD,
            daemon_reload_script(),
            sudo,
            confirmed,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the list reads of every unit (kept in step with [`list_script`]).
    const LIST_PROPS: &str = "Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ActiveEnterTimestampMonotonic,MemoryCurrent,CPUUsageNSec,NRestarts,FragmentPath,Result";

    /// Ubuntu 24.04, systemd 255 (WSL2), recorded with [`list_script`];
    /// one `failed` block added from a real `systemctl show` of a unit
    /// whose ExecStart exited 1 (the format is the same).
    const UBUNTU_2404: &str = include_str!("fixtures/svc_list_ubuntu2404.txt");
    const DETAIL_DOCKER: &str = include_str!("fixtures/svc_detail_docker_ubuntu2404.txt");
    /// Alpine 3.20 with OpenRC installed in a container.
    const OPENRC: &str = include_str!("fixtures/svc_list_openrc_alpine320.txt");

    #[test]
    fn systemd_list_from_ubuntu() {
        let l = parse_list(ServiceManager::Systemd, UBUNTU_2404, 1);
        assert_eq!(
            l.version.as_deref(),
            Some("systemd 255 (255.4-1ubuntu8.18)")
        );
        assert!(l.units.len() >= 118, "{}", l.units.len());
        let journald = l
            .units
            .iter()
            .find(|u| u.name == "systemd-journald.service")
            .unwrap();
        assert_eq!(journald.active_state, "active");
        assert_eq!(journald.sub_state, "running");
        assert_eq!(journald.unit_file_state, "static");
        // systemctl prints the Service properties before the Unit ones.
        assert_eq!(journald.main_pid, Some(55));
        assert_eq!(journald.memory_bytes, Some(13_627_392));
        assert_eq!(journald.cpu_nsec, Some(345_095_000));
        assert_eq!(journald.restarts, Some(0));
        assert!(journald.active_for_secs.unwrap() > 0.0);
        // not-found units are listed as systemd lists them.
        let auditd = l.units.iter().find(|u| u.name == "auditd.service").unwrap();
        assert_eq!(auditd.load_state, "not-found");
        assert_eq!(auditd.fragment_path, None);
        assert_eq!(auditd.main_pid, None);
        assert_eq!(auditd.cpu_nsec, None, "[not set]");
        assert_eq!(auditd.memory_bytes, None, "[not set]");
        // A disabled unit file systemd never loaded is still offered.
        assert!(l.units.iter().any(|u| u.load_state.is_empty()));
        // No templates.
        assert!(!l.units.iter().any(|u| u.name.contains("@.")));
        let failed: Vec<_> = l
            .units
            .iter()
            .filter(|u| u.active_state == "failed")
            .collect();
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0].result.as_deref(), Some("exit-code"));
        // Sorted, unique.
        let names: Vec<_> = l.units.iter().map(|u| u.name.as_str()).collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(names, sorted);
    }

    #[test]
    fn systemd_detail_from_ubuntu() {
        let d = parse_detail(ServiceManager::Systemd, "docker.service", DETAIL_DOCKER);
        assert_eq!(d.unit.name, "docker.service");
        assert_eq!(d.unit.main_pid, Some(2202));
        assert_eq!(d.unit.memory_bytes, Some(920_064_000));
        assert_eq!(d.unit.cpu_nsec, Some(196_801_824_000));
        assert_eq!(d.service_type.as_deref(), Some("notify"));
        assert_eq!(d.restart_policy.as_deref(), Some("always"));
        assert_eq!(d.tasks, Some(91));
        assert_eq!(d.can_reload, Some(true));
        assert_eq!(d.user, None);
        assert_eq!(
            d.deps.requires,
            ["docker.socket", "sysinit.target", "system.slice"]
        );
        assert_eq!(d.deps.wanted_by, ["multi-user.target"]);
        assert_eq!(d.deps.triggered_by, ["docker.socket"]);
        assert!(
            d.unit_file
                .starts_with("# /usr/lib/systemd/system/docker.service")
        );
        assert!(d.unit_file.contains("ExecStart=/usr/bin/dockerd"));
        assert!(!d.unit_file_truncated);
        assert!(
            d.journal.is_empty(),
            "no access to the journal: nothing, not an error"
        );
        let up = d.unit.active_for_secs.unwrap();
        assert!((up - (9906.69 - 132.514645)).abs() < 0.01, "{up}");
    }

    #[test]
    fn openrc_list_from_alpine() {
        let l = parse_list(ServiceManager::Openrc, OPENRC, 1);
        assert!(!l.support.resources && l.support.enable && !l.support.daemon_reload);
        let sshd = l.units.iter().find(|u| u.name == "sshd").unwrap();
        assert_eq!(sshd.active_state, "inactive");
        assert_eq!(sshd.sub_state, "stopped");
        assert_eq!(sshd.unit_file_state, "default");
        assert!(sshd.access_critical);
        let hostname = l.units.iter().find(|u| u.name == "hostname").unwrap();
        assert_eq!(hostname.unit_file_state, "boot");
        let binfmt = l.units.iter().find(|u| u.name == "binfmt").unwrap();
        assert_eq!(binfmt.unit_file_state, "disabled");
        // Notes and headers are not services.
        assert!(
            !l.units
                .iter()
                .any(|u| u.name.contains('*') || u.name.contains("Runlevel"))
        );
    }

    #[test]
    fn openrc_states_map_to_systemd_words() {
        let lines = [
            "Runlevel: default",
            " nginx                       [  started  ]",
            " php-fpm81                   [  crashed  ]",
            " crond                       [  stopped  ]",
            "Dynamic Runlevel: manual",
            " docker                      [  started 3 day(s) 02:01:00 (0) ]",
        ];
        let s = openrc_states(&lines);
        assert_eq!(s["nginx"], "started");
        assert_eq!(openrc_active(s["php-fpm81"]), "failed");
        assert_eq!(openrc_active(s["crond"]), "inactive");
        assert!(s["docker"].starts_with("started"));
    }

    #[test]
    fn sysv_status_all_debian_and_rhel() {
        // Ubuntu 24.04 container (recorded) and RHEL 6 style lines.
        let u = sysv_line(" [ - ]  procps").unwrap();
        assert_eq!(
            (u.name.as_str(), u.active_state.as_str()),
            ("procps", "inactive")
        );
        let u = sysv_line(" [ + ]  ssh").unwrap();
        assert_eq!(u.active_state, "active");
        assert!(u.access_critical);
        assert_eq!(
            sysv_line(" [ ? ]  hwclock.sh").unwrap().active_state,
            "unknown"
        );
        assert_eq!(
            sysv_line("crond (pid  812) is running...")
                .unwrap()
                .active_state,
            "active"
        );
        assert_eq!(
            sysv_line("atd is stopped").unwrap().active_state,
            "inactive"
        );
        assert!(sysv_line("").is_none());
        assert!(sysv_line("garbage line").is_none());
    }

    #[test]
    fn unit_names_are_checked() {
        let sd = ServiceManager::Systemd;
        assert!(check_unit(sd, "nginx.service").is_ok());
        assert!(check_unit(sd, "getty@tty1.service").is_ok());
        assert!(check_unit(sd, "systemd-fsck@dev-disk-by\\x2duuid-1234.service").is_ok());
        assert!(check_unit(sd, "getty@.service").is_err(), "a template");
        assert!(check_unit(sd, "nginx").is_err());
        assert!(check_unit(sd, "-x.service").is_err());
        assert!(check_unit(sd, "a b.service").is_err());
        assert!(check_unit(sd, "*.service").is_err());
        assert!(check_unit(sd, "../x.service").is_err());
        assert!(check_unit(sd, "a;reboot.service").is_err());
        assert!(check_unit(ServiceManager::Openrc, "sshd").is_ok());
        assert!(check_unit(ServiceManager::Openrc, "../../bin/sh").is_err());
        assert!(check_unit(ServiceManager::Openrc, "a\\b").is_err());
    }

    #[test]
    fn actions_have_honest_danger_and_fixed_verbs() {
        let sd = ServiceManager::Systemd;
        let (d, s) = action_script(sd, ServiceAction::Start, "nginx.service").unwrap();
        assert_eq!(d.danger, Danger::Safe);
        assert!(
            s.body()
                .contains("systemctl --no-ask-password start nginx.service")
        );
        let (d, _) = action_script(sd, ServiceAction::Stop, "nginx.service").unwrap();
        assert_eq!(d.danger, Danger::Caution);
        let (d, _) = action_script(sd, ServiceAction::Stop, "ssh.service").unwrap();
        assert_eq!(d.danger, Danger::Destructive);
        let (d, _) = action_script(sd, ServiceAction::Disable, "sshd.service").unwrap();
        assert_eq!(d.danger, Danger::Destructive);
        let (d, s) = action_script(sd, ServiceAction::Restart, "ssh.service").unwrap();
        assert_eq!(d.danger, Danger::Caution);
        assert!(s.body().contains("restart ssh.service"));
        // Escapes survive as one quoted word.
        let (_, s) = action_script(sd, ServiceAction::Start, "a\\x2db.service").unwrap();
        assert!(s.body().contains("'a\\x2db.service'"));
        let (_, s) = action_script(ServiceManager::Openrc, ServiceAction::Enable, "nginx").unwrap();
        assert!(s.body().contains("rc-update add nginx default"));
        assert!(action_script(ServiceManager::Sysv, ServiceAction::Enable, "cron").is_err());
        assert!(action_script(ServiceManager::Openrc, ServiceAction::ResetFailed, "x").is_err());
        assert!(action_script(sd, ServiceAction::Start, "$(reboot).service").is_err());
    }

    #[test]
    fn detail_scripts_quote_the_unit() {
        let s = detail_script(ServiceManager::Systemd, "a\\x2db.service").unwrap();
        let body = s.body();
        assert!(body.contains("systemctl show --no-pager -p "));
        assert!(body.contains("'a\\x2db.service'"));
        let s = detail_script(ServiceManager::Openrc, "nginx").unwrap();
        assert!(s.body().contains("rc-service nginx status"));
        assert!(s.body().contains("head -n 601 /etc/init.d/nginx"));
    }

    #[test]
    fn openrc_detail() {
        let out = "@state\n * status: started\n@runlevels\n                 sshd |      default    \n@cat\n#!/sbin/openrc-run\ncommand=/usr/sbin/sshd\n@end\n";
        let d = parse_detail(ServiceManager::Openrc, "sshd", out);
        assert_eq!(d.unit.active_state, "active");
        assert_eq!(d.unit.unit_file_state, "default");
        assert!(d.unit_file.starts_with("#!/sbin/openrc-run"));
        assert_eq!(d.unit.fragment_path.as_deref(), Some("/etc/init.d/sshd"));
    }

    #[test]
    fn manager_follows_capabilities() {
        let mut caps = crate::remote::capabilities::parse("", false, 0, 0);
        assert_eq!(ServiceManager::of(&caps), None);
        caps.init = InitSystem::Systemd;
        caps.tools = vec!["systemctl".into()];
        assert_eq!(ServiceManager::of(&caps), Some(ServiceManager::Systemd));
        caps.init = InitSystem::Openrc;
        caps.tools = vec!["rc-service".into()];
        assert_eq!(ServiceManager::of(&caps), Some(ServiceManager::Openrc));
        caps.init = InitSystem::Sysvinit;
        caps.tools = vec!["service".into()];
        assert_eq!(ServiceManager::of(&caps), Some(ServiceManager::Sysv));
        // OpenRC or SysV init without the tool on PATH (it is in /sbin).
        caps.init = InitSystem::Openrc;
        caps.tools = vec![];
        assert_eq!(ServiceManager::of(&caps), Some(ServiceManager::Openrc));
        caps.init = InitSystem::Sysvinit;
        assert_eq!(ServiceManager::of(&caps), Some(ServiceManager::Sysv));
        caps.init = InitSystem::Runit;
        assert_eq!(ServiceManager::of(&caps), None);
        // systemd running but no systemctl on PATH: nothing to drive.
        caps.init = InitSystem::Systemd;
        caps.tools = vec!["service".into()];
        assert_eq!(ServiceManager::of(&caps), None);
    }

    #[test]
    fn list_scripts_are_fixed_text() {
        for m in [
            ServiceManager::Systemd,
            ServiceManager::Openrc,
            ServiceManager::Sysv,
        ] {
            let b = list_script(m).body();
            for bad in [" rm ", "kill", " start ", " stop ", " restart "] {
                assert!(!b.contains(bad), "{m:?}: {bad}");
            }
        }
        assert!(
            LIST_PROPS
                .split(',')
                .all(|p| list_script(ServiceManager::Systemd).body().contains(p))
        );
    }
}
