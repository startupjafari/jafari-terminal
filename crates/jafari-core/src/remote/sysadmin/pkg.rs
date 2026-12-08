//! Packages (ТЗ §18) over the server's own manager: APT, DNF, YUM, Pacman,
//! APK, Zypper (detected by the capability probe).
//!
//! Every change is planned first: the manager's own dry run (`apt-get -s`,
//! `dnf --assumeno`, `pacman -p`, `apk --simulate`, `zypper --dry-run`) lists
//! what would be installed, upgraded and removed, and the UI shows that
//! before the action's confirmation. The action itself is non-interactive
//! (`-y`, `--noconfirm` …) because nobody can answer a prompt over exec.

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{has_section, section, sections};
use crate::remote::capabilities::PackageManager;
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script};
use crate::{CoreError, CoreResult};

pub static PKG_OVERVIEW: CommandDef =
    CommandDef::read("pkg.overview", "Установленные пакеты и обновления")
        .with_timeout(Duration::from_secs(180))
        .with_limit(32 * 1024 * 1024);
pub static PKG_SEARCH: CommandDef = CommandDef::read("pkg.search", "Поиск пакетов")
    .with_timeout(Duration::from_secs(120))
    .with_limit(8 * 1024 * 1024);
pub static PKG_DETAILS: CommandDef = CommandDef::read("pkg.details", "Сведения о пакете")
    .with_timeout(Duration::from_secs(120))
    .with_limit(2 * 1024 * 1024);
pub static PKG_REPOS: CommandDef = CommandDef::read("pkg.repos", "Репозитории пакетов")
    .with_timeout(Duration::from_secs(60))
    .with_limit(1024 * 1024);
pub static PKG_HISTORY: CommandDef = CommandDef::read("pkg.history", "История операций с пакетами")
    .with_timeout(Duration::from_secs(60))
    .with_limit(8 * 1024 * 1024);
/// The manager's dry run: changes nothing.
pub static PKG_PLAN: CommandDef = CommandDef::read("pkg.plan", "План изменений пакетов")
    .with_timeout(Duration::from_secs(300))
    .with_limit(4 * 1024 * 1024);
pub static PKG_REFRESH: CommandDef =
    CommandDef::action("pkg.refresh", "Обновление списков пакетов", Danger::Safe)
        .with_timeout(Duration::from_secs(600))
        .with_limit(2 * 1024 * 1024);
pub static PKG_INSTALL: CommandDef =
    CommandDef::action("pkg.install", "Установка пакетов", Danger::Caution)
        .with_timeout(Duration::from_secs(600))
        .with_limit(4 * 1024 * 1024);
pub static PKG_UPGRADE: CommandDef =
    CommandDef::action("pkg.upgrade", "Обновление пакетов", Danger::Destructive)
        .with_timeout(Duration::from_secs(600))
        .with_limit(4 * 1024 * 1024);
pub static PKG_REMOVE: CommandDef =
    CommandDef::action("pkg.remove", "Удаление пакетов", Danger::Destructive)
        .with_timeout(Duration::from_secs(600))
        .with_limit(4 * 1024 * 1024);

/// At most this many packages in one change.
pub const MAX_TARGETS: usize = 200;
/// Search hits and history entries kept.
pub const MAX_HITS: usize = 500;
pub const MAX_HISTORY: usize = 200;

// ---- names ---------------------------------------------------------------------

/// A package name as the managers accept it (`libc6:amd64`, `g++`,
/// `python3.12-venv`, `perl-Foo@x`): starts alphanumeric, no shell or
/// pattern characters.
pub fn check_package(v: &str) -> CoreResult<()> {
    let ok = !v.is_empty()
        && v.len() <= 200
        && v.starts_with(|c: char| c.is_ascii_alphanumeric())
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '_' | '-' | ':' | '@'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid("package", "unexpected characters"))
    }
}

fn check_targets(pkgs: &[String]) -> CoreResult<()> {
    if pkgs.len() > MAX_TARGETS {
        return Err(CoreError::invalid("packages", "too many at once"));
    }
    pkgs.iter().try_for_each(|p| check_package(p))
}

/// A search text: one line, printable, not an option.
pub fn check_query(q: &str) -> CoreResult<()> {
    let q = q.trim();
    if q.is_empty() || q.len() > 100 || q.starts_with('-') || q.chars().any(char::is_control) {
        return Err(CoreError::invalid(
            "query",
            "1–100 printable characters, not starting with '-'",
        ));
    }
    Ok(())
}

// ---- types ---------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackageInfo {
    pub name: String,
    pub version: String,
    pub arch: String,
    pub summary: String,
    /// Installed size in KiB, when the manager says.
    #[ts(type = "number | null")]
    pub size_kib: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackageUpdate {
    pub name: String,
    /// The installed version, when the listing gives it.
    pub current: Option<String>,
    pub available: String,
    pub arch: String,
    pub repo: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackageOverview {
    pub manager: PackageManager,
    pub installed: Vec<PackageInfo>,
    pub updates: Vec<PackageUpdate>,
    /// Why updates are unknown (no metadata yet, no network …).
    pub updates_error: Option<String>,
    /// The manager can refresh its lists without upgrading (not pacman).
    pub can_refresh: bool,
    /// Selected packages can be upgraded alone (not pacman: partial
    /// upgrades are unsupported there).
    pub can_upgrade_selected: bool,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchHit {
    pub name: String,
    pub version: Option<String>,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackageField {
    pub key: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackageDetails {
    pub name: String,
    /// What the manager prints about it (version, size, URL …), in order.
    pub fields: Vec<PackageField>,
    pub depends: Vec<String>,
    /// Installed packages that need it, when the manager can say.
    pub required_by: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Repository {
    pub id: String,
    pub name: String,
    pub url: String,
    pub enabled: bool,
    /// The file it is defined in, when known.
    pub source: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackageHistoryEntry {
    /// As the log writes it.
    pub when: String,
    /// `install`, `upgrade`, `remove` … (several joined by `, `).
    pub action: String,
    pub packages: Vec<String>,
    pub command: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackageHistory {
    /// The manager keeps a readable history.
    pub available: bool,
    /// Newest first.
    pub entries: Vec<PackageHistoryEntry>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PlanKind {
    Install,
    Remove,
    /// The given packages, or everything when none are given.
    Upgrade,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PlanAction {
    Install,
    Upgrade,
    Downgrade,
    Reinstall,
    Remove,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PlanItem {
    pub name: String,
    pub action: PlanAction,
    pub version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PackagePlan {
    pub kind: PlanKind,
    /// What the user asked for.
    pub targets: Vec<String>,
    /// Everything the change touches, dependencies included.
    pub items: Vec<PlanItem>,
    /// The dry run failed (a package not found, conflicts …): why.
    pub error: Option<String>,
    /// The end of the dry run's output, for «показать подробности».
    pub output: String,
}

// ---- read scripts ------------------------------------------------------------------

const RPM_QA: &str = "rpm -qa --qf '%{NAME}\\t%|EPOCH?{%{EPOCH}:}:{}|%{VERSION}-%{RELEASE}\\t%{ARCH}\\t%{SIZE}\\t%{SUMMARY}\\n' 2>/dev/null;";

/// Installed packages and available updates (constant text per manager).
pub fn overview_script(pm: PackageManager) -> Script {
    let (installed, updates) = match pm {
        PackageManager::Apt => (
            "dpkg-query -W -f='${db:Status-Abbrev}\\t${Package}\\t${Version}\\t${Architecture}\\t${Installed-Size}\\t${binary:Summary}\\n' 2>/dev/null;",
            "jt_o=$(apt list --upgradable 2>&1); jt_r=$?;",
        ),
        PackageManager::Dnf => (RPM_QA, "jt_o=$(dnf -q check-update 2>&1); jt_r=$?;"),
        PackageManager::Yum => (RPM_QA, "jt_o=$(yum -q check-update 2>&1); jt_r=$?;"),
        PackageManager::Zypper => (
            RPM_QA,
            "jt_o=$(zypper -q --no-refresh list-updates 2>&1); jt_r=$?;",
        ),
        PackageManager::Pacman => (
            "pacman -Qi 2>/dev/null;",
            "if command -v checkupdates >/dev/null 2>&1; then jt_o=$(checkupdates 2>&1); jt_r=$?; \
[ $jt_r = 2 ] && jt_r=0; else jt_o=$(pacman -Qu 2>&1); jt_r=$?; [ $jt_r = 1 ] && [ -z \"$jt_o\" ] && jt_r=0; fi;",
        ),
        PackageManager::Apk => (
            "apk list -I 2>/dev/null;",
            "jt_o=$(apk list -u 2>&1); jt_r=$?;",
        ),
    };
    Script::new()
        .raw("echo @@jt:installed;")
        .raw(installed)
        .raw(updates)
        .raw("echo \"@@jt:updates $jt_r\"; printf '%s\\n' \"$jt_o\"; echo @@jt:end")
}

pub fn search_script(pm: PackageManager, query: &str) -> CoreResult<Script> {
    check_query(query)?;
    let q = query.trim();
    let c = match pm {
        PackageManager::Apt => Cmd::new("apt-cache").flag("search").flag("--names-only"),
        PackageManager::Dnf => Cmd::new("dnf").flag("-q").flag("search"),
        PackageManager::Yum => Cmd::new("yum").flag("-q").flag("search"),
        PackageManager::Pacman => Cmd::new("pacman").flag("-Ss"),
        PackageManager::Apk => Cmd::new("apk").flag("search").flag("-v"),
        PackageManager::Zypper => Cmd::new("zypper")
            .flag("-q")
            .flag("--no-refresh")
            .flag("search"),
    };
    Ok(Script::new()
        .raw("echo @@jt:hits;")
        .cmd(c.operand(q)?)
        .raw("2>&1; echo @@jt:end"))
}

pub fn details_script(pm: PackageManager, name: &str) -> CoreResult<Script> {
    check_package(name)?;
    let s = Script::new().raw("echo @@jt:info;");
    Ok(match pm {
        PackageManager::Apt => s
            .cmd(
                Cmd::new("apt-cache")
                    .flag("show")
                    .flag("--no-all-versions")
                    .operand(name)?,
            )
            .raw("2>&1; echo @@jt:rdeps;")
            .cmd(
                Cmd::new("apt-cache")
                    .flag("rdepends")
                    .flag("--installed")
                    .operand(name)?,
            )
            .raw("2>/dev/null; echo @@jt:end"),
        PackageManager::Dnf => s
            .cmd(Cmd::new("dnf").flag("-q").flag("info").operand(name)?)
            .raw("2>&1; echo @@jt:deps;")
            .cmd(
                Cmd::new("dnf")
                    .flag("-q")
                    .flag("repoquery")
                    .flag("--requires")
                    .operand(name)?,
            )
            .raw("2>/dev/null; echo @@jt:rdeps;")
            .cmd(
                Cmd::new("rpm")
                    .flag("-q")
                    .flag("--whatrequires")
                    .operand(name)?,
            )
            .raw("2>/dev/null; echo @@jt:end"),
        PackageManager::Yum | PackageManager::Zypper => {
            let info = if pm == PackageManager::Yum {
                Cmd::new("yum").flag("-q").flag("info")
            } else {
                Cmd::new("zypper")
                    .flag("-q")
                    .flag("--no-refresh")
                    .flag("info")
            };
            s.cmd(info.operand(name)?)
                .raw("2>&1; echo @@jt:deps;")
                .cmd(Cmd::new("rpm").flag("-qR").operand(name)?)
                .raw("2>/dev/null; echo @@jt:rdeps;")
                .cmd(
                    Cmd::new("rpm")
                        .flag("-q")
                        .flag("--whatrequires")
                        .operand(name)?,
                )
                .raw("2>/dev/null; echo @@jt:end")
        }
        PackageManager::Pacman => s
            .cmd(Cmd::new("pacman").flag("-Qi").operand(name)?)
            .raw("2>/dev/null ||")
            .cmd(Cmd::new("pacman").flag("-Si").operand(name)?)
            .raw("2>&1; echo @@jt:end"),
        PackageManager::Apk => s
            .cmd(
                Cmd::new("apk")
                    .flag("info")
                    .flag("-d")
                    .flag("-w")
                    .flag("-s")
                    .flag("-R")
                    .flag("-r")
                    .operand(name)?,
            )
            .raw("2>&1; echo @@jt:end"),
    })
}

pub fn repos_script(pm: PackageManager) -> Script {
    let body = match pm {
        PackageManager::Apt => {
            "for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do \
[ -f \"$f\" ] && { echo \"@@jt:file $f\"; cat -- \"$f\"; }; done;"
        }
        PackageManager::Dnf => "echo @@jt:table; dnf -q repolist --all 2>&1;",
        PackageManager::Yum => "echo @@jt:table; yum -q repolist all 2>&1;",
        PackageManager::Zypper => "echo @@jt:table; zypper -q lr -u 2>&1;",
        PackageManager::Pacman => {
            "for r in $(pacman-conf --repo-list 2>/dev/null); do echo \"@@jt:repo $r\"; \
pacman-conf --repo=\"$r\" Server 2>/dev/null | head -n 1; done;"
        }
        PackageManager::Apk => {
            "echo @@jt:file /etc/apk/repositories; cat /etc/apk/repositories 2>/dev/null;"
        }
    };
    Script::new().raw(body).raw("echo @@jt:end")
}

pub fn history_script(pm: PackageManager) -> Script {
    let body = match pm {
        PackageManager::Apt => {
            "if [ -r /var/log/apt/history.log ]; then echo @@jt:log; tail -n 20000 /var/log/apt/history.log; \
elif [ -e /var/log/apt/history.log ]; then echo @@jt:denied; fi;"
        }
        PackageManager::Dnf => "echo @@jt:table; dnf -q history list 2>&1;",
        PackageManager::Yum => "echo @@jt:table; yum -q history list 2>&1;",
        PackageManager::Pacman => {
            "if [ -r /var/log/pacman.log ]; then echo @@jt:log; tail -n 20000 /var/log/pacman.log; fi;"
        }
        PackageManager::Zypper => {
            "if [ -r /var/log/zypp/history ]; then echo @@jt:log; tail -n 20000 /var/log/zypp/history; \
elif [ -e /var/log/zypp/history ]; then echo @@jt:denied; fi;"
        }
        PackageManager::Apk => "",
    };
    Script::new().raw(body).raw("echo @@jt:end")
}

// ---- changes -------------------------------------------------------------------

fn with_targets(mut c: Cmd, pkgs: &[String]) -> CoreResult<Cmd> {
    for p in pkgs {
        c = c.operand(p)?;
    }
    Ok(c)
}

fn need_targets(kind: PlanKind, pkgs: &[String]) -> CoreResult<()> {
    check_targets(pkgs)?;
    if kind != PlanKind::Upgrade && pkgs.is_empty() {
        return Err(CoreError::invalid("packages", "none given"));
    }
    Ok(())
}

fn pacman_partial(pm: PackageManager, kind: PlanKind, pkgs: &[String]) -> CoreResult<()> {
    if pm == PackageManager::Pacman && kind == PlanKind::Upgrade && !pkgs.is_empty() {
        return Err(CoreError::domain(
            "pkg.partial_upgrade",
            "pacman does not support upgrading single packages; upgrade everything",
        ));
    }
    Ok(())
}

/// The dry run of a change.
pub fn plan_script(pm: PackageManager, kind: PlanKind, pkgs: &[String]) -> CoreResult<Script> {
    need_targets(kind, pkgs)?;
    pacman_partial(pm, kind, pkgs)?;
    let all = pkgs.is_empty();
    let c = match (pm, kind) {
        (PackageManager::Apt, PlanKind::Install) => Cmd::new("apt-get").flag("-s").flag("install"),
        (PackageManager::Apt, PlanKind::Remove) => Cmd::new("apt-get").flag("-s").flag("remove"),
        (PackageManager::Apt, PlanKind::Upgrade) if all => {
            Cmd::new("apt-get").flag("-s").flag("upgrade")
        }
        (PackageManager::Apt, PlanKind::Upgrade) => Cmd::new("apt-get")
            .flag("-s")
            .flag("install")
            .flag("--only-upgrade"),
        (PackageManager::Dnf | PackageManager::Yum, k) => {
            let prog = if pm == PackageManager::Yum {
                "yum"
            } else {
                "dnf"
            };
            Cmd::new(prog).flag("--assumeno").flag(match k {
                PlanKind::Install => "install",
                PlanKind::Remove => "remove",
                PlanKind::Upgrade => "upgrade",
            })
        }
        (PackageManager::Pacman, PlanKind::Install) => Cmd::new("pacman")
            .flag("-Sp")
            .flag("--print-format")
            .flag("'%n %v'"),
        (PackageManager::Pacman, PlanKind::Remove) => Cmd::new("pacman")
            .flag("-Rp")
            .flag("--print-format")
            .flag("'%n %v'"),
        (PackageManager::Pacman, PlanKind::Upgrade) => Cmd::new("pacman")
            .flag("-Sup")
            .flag("--print-format")
            .flag("'%n %v'"),
        (PackageManager::Apk, k) => Cmd::new("apk")
            .flag(match k {
                PlanKind::Install => "add",
                PlanKind::Remove => "del",
                PlanKind::Upgrade => "upgrade",
            })
            .flag("--simulate"),
        (PackageManager::Zypper, k) => Cmd::new("zypper")
            .flag("-n")
            .flag("--no-refresh")
            .flag(match k {
                PlanKind::Install => "install",
                PlanKind::Remove => "remove",
                PlanKind::Upgrade => "update",
            })
            .flag("--dry-run"),
    };
    Ok(Script::new()
        .raw("echo @@jt:plan;")
        .cmd(with_targets(c, pkgs)?)
        .raw("2>&1; echo \"@@jt:rc $?\"; echo @@jt:end"))
}

/// The change itself, non-interactive.
pub fn change_script(pm: PackageManager, kind: PlanKind, pkgs: &[String]) -> CoreResult<Script> {
    need_targets(kind, pkgs)?;
    pacman_partial(pm, kind, pkgs)?;
    let all = pkgs.is_empty();
    let mut s = Script::new();
    let c = match (pm, kind) {
        (PackageManager::Apt, k) => {
            s = s.raw("DEBIAN_FRONTEND=noninteractive; export DEBIAN_FRONTEND;");
            let c = Cmd::new("apt-get").flag("-y");
            match k {
                PlanKind::Install => c.flag("install"),
                PlanKind::Remove => c.flag("remove"),
                PlanKind::Upgrade if all => c.flag("upgrade"),
                PlanKind::Upgrade => c.flag("install").flag("--only-upgrade"),
            }
        }
        (PackageManager::Dnf | PackageManager::Yum, k) => {
            let prog = if pm == PackageManager::Yum {
                "yum"
            } else {
                "dnf"
            };
            Cmd::new(prog).flag("-y").flag(match k {
                PlanKind::Install => "install",
                PlanKind::Remove => "remove",
                PlanKind::Upgrade => "upgrade",
            })
        }
        (PackageManager::Pacman, PlanKind::Install) => Cmd::new("pacman")
            .flag("-S")
            .flag("--noconfirm")
            .flag("--needed"),
        (PackageManager::Pacman, PlanKind::Remove) => {
            Cmd::new("pacman").flag("-R").flag("--noconfirm")
        }
        (PackageManager::Pacman, PlanKind::Upgrade) => {
            Cmd::new("pacman").flag("-Syu").flag("--noconfirm")
        }
        (PackageManager::Apk, k) => Cmd::new("apk").flag(match k {
            PlanKind::Install => "add",
            PlanKind::Remove => "del",
            PlanKind::Upgrade => "upgrade",
        }),
        (PackageManager::Zypper, k) => Cmd::new("zypper").flag("-n").flag(match k {
            PlanKind::Install => "install",
            PlanKind::Remove => "remove",
            PlanKind::Upgrade => "update",
        }),
    };
    Ok(s.cmd(with_targets(c, pkgs)?))
}

pub fn refresh_script(pm: PackageManager) -> CoreResult<Script> {
    let c = match pm {
        PackageManager::Apt => Cmd::new("apt-get").flag("update"),
        PackageManager::Dnf => Cmd::new("dnf").flag("makecache"),
        PackageManager::Yum => Cmd::new("yum").flag("makecache"),
        PackageManager::Apk => Cmd::new("apk").flag("update"),
        PackageManager::Zypper => Cmd::new("zypper").flag("-n").flag("refresh"),
        PackageManager::Pacman => {
            return Err(CoreError::domain(
                "pkg.partial_upgrade",
                "pacman: refreshing without upgrading leads to partial upgrades; upgrade everything instead",
            ));
        }
    };
    Ok(Script::new().cmd(c))
}

pub fn def_for(kind: PlanKind) -> &'static CommandDef {
    match kind {
        PlanKind::Install => &PKG_INSTALL,
        PlanKind::Remove => &PKG_REMOVE,
        PlanKind::Upgrade => &PKG_UPGRADE,
    }
}

// ---- parsers: overview -------------------------------------------------------------

fn kib_from_bytes(b: &str) -> Option<u64> {
    b.trim().parse::<u64>().ok().map(|b| b.div_ceil(1024))
}

/// `12.34 MiB`, `512.00 KiB`, `1308 KiB`, `1.5 GiB` → KiB.
fn kib_from_human(v: &str) -> Option<u64> {
    let mut t = v.split_whitespace();
    let n: f64 = t.next()?.replace(',', ".").parse().ok()?;
    let mult = match t.next().unwrap_or("B") {
        "B" => 1.0 / 1024.0,
        "KiB" | "kB" | "KB" | "k" => 1.0,
        "MiB" | "MB" | "M" => 1024.0,
        "GiB" | "GB" | "G" => 1024.0 * 1024.0,
        _ => return None,
    };
    let kib = (n * mult).ceil();
    // Sizes are far below u64::MAX; the cast saturates anyway.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Some(kib.max(0.0) as u64)
}

fn parse_dpkg(lines: &[&str]) -> Vec<PackageInfo> {
    lines
        .iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.splitn(6, '\t').collect();
            if f.len() < 5 || f[0].as_bytes().get(1) != Some(&b'i') {
                return None;
            }
            Some(PackageInfo {
                name: f[1].to_owned(),
                version: f[2].to_owned(),
                arch: f[3].to_owned(),
                size_kib: f[4].trim().parse().ok(),
                summary: f.get(5).map(|s| s.trim().to_owned()).unwrap_or_default(),
            })
        })
        .collect()
}

fn parse_rpm(lines: &[&str]) -> Vec<PackageInfo> {
    lines
        .iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.splitn(5, '\t').collect();
            if f.len() < 4 || f[0] == "gpg-pubkey" || f[0].is_empty() {
                return None;
            }
            Some(PackageInfo {
                name: f[0].to_owned(),
                version: f[1].to_owned(),
                arch: f[2].to_owned(),
                size_kib: kib_from_bytes(f[3]),
                summary: f.get(4).map(|s| s.trim().to_owned()).unwrap_or_default(),
            })
        })
        .collect()
}

/// `Key : Value` blocks (pacman -Qi/-Si, dnf/yum/zypper info); a value
/// continues on lines that start with spaces.
fn kv_blocks(lines: &[&str]) -> Vec<Vec<(String, String)>> {
    let mut out: Vec<Vec<(String, String)>> = Vec::new();
    let mut cur: Vec<(String, String)> = Vec::new();
    for l in lines {
        if l.trim().is_empty() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            continue;
        }
        let cont = l.starts_with(' ') || l.starts_with('\t');
        match l.split_once(':') {
            Some((k, v)) if !cont && !k.trim().is_empty() && k.len() < 40 => {
                cur.push((k.trim().to_owned(), v.trim().to_owned()));
            }
            _ => {
                if let Some((_, v)) = cur.last_mut() {
                    if !v.is_empty() {
                        v.push('\n');
                    }
                    v.push_str(l.trim());
                }
            }
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn kv_get<'a>(b: &'a [(String, String)], key: &str) -> &'a str {
    b.iter()
        .find(|(k, _)| k == key)
        .map_or("", |(_, v)| v.as_str())
}

fn parse_pacman_qi(lines: &[&str]) -> Vec<PackageInfo> {
    kv_blocks(lines)
        .into_iter()
        .filter_map(|b| {
            let name = kv_get(&b, "Name");
            if name.is_empty() {
                return None;
            }
            Some(PackageInfo {
                name: name.to_owned(),
                version: kv_get(&b, "Version").to_owned(),
                arch: kv_get(&b, "Architecture").to_owned(),
                summary: kv_get(&b, "Description").to_owned(),
                size_kib: kib_from_human(kv_get(&b, "Installed Size")),
            })
        })
        .collect()
}

/// `musl-1.2.5-r0` → (`musl`, `1.2.5-r0`): apk versions always end in
/// `-r<n>`, so the name is everything before the last two dashes.
fn split_apk(nv: &str) -> Option<(&str, &str)> {
    let mut it = nv.rmatch_indices('-');
    let _rel = it.next()?;
    let (i, _) = it.next()?;
    let (name, ver) = (&nv[..i], &nv[i + 1..]);
    (!name.is_empty() && ver.starts_with(|c: char| c.is_ascii_digit())).then_some((name, ver))
}

/// `apk list -I`: `musl-1.2.5-r0 x86_64 {musl} (MIT) [installed]`.
fn parse_apk_list(lines: &[&str]) -> Vec<PackageInfo> {
    lines
        .iter()
        .filter_map(|l| {
            let mut t = l.split_whitespace();
            let (name, version) = split_apk(t.next()?)?;
            let arch = t.next().unwrap_or_default();
            Some(PackageInfo {
                name: name.to_owned(),
                version: version.to_owned(),
                arch: arch.to_owned(),
                summary: String::new(),
                size_kib: None,
            })
        })
        .collect()
}

fn noise(l: &str) -> bool {
    let t = l.trim();
    t.is_empty()
        || t.starts_with("WARNING:")
        || t.starts_with("Listing...")
        || t.starts_with("Last metadata expiration")
        || t.starts_with("Updating and loading repositories")
        || t.starts_with("Repositories loaded")
        || t.starts_with("Loading repository data")
        || t.starts_with("Reading installed packages")
        || t.starts_with("Obsoleting Packages")
        || t.starts_with("Security:")
}

/// `bash/stable 5.2.15-2+b8 amd64 [upgradable from: 5.2.15-2+b7]`.
fn parse_apt_updates(lines: &[&str]) -> Vec<PackageUpdate> {
    lines
        .iter()
        .filter(|l| !noise(l))
        .filter_map(|l| {
            let t: Vec<&str> = l.split_whitespace().collect();
            let (name, repo) = t.first()?.split_once('/')?;
            let current = l
                .split_once("upgradable from: ")
                .map(|(_, v)| v.trim_end_matches(']').trim().to_owned());
            Some(PackageUpdate {
                name: name.to_owned(),
                current,
                available: (*t.get(1)?).to_owned(),
                arch: t.get(2).copied().unwrap_or_default().to_owned(),
                repo: repo.to_owned(),
            })
        })
        .collect()
}

/// `name.arch  version  repo` (dnf/yum check-update, dnf5 too).
fn parse_dnf_updates(lines: &[&str]) -> Vec<PackageUpdate> {
    let mut out = Vec::new();
    for l in lines {
        // Everything after «Obsoleting Packages» is not an update line.
        if l.trim_start().starts_with("Obsoleting") {
            break;
        }
        if noise(l) {
            continue;
        }
        let t: Vec<&str> = l.split_whitespace().collect();
        if t.len() < 3 || l.starts_with(' ') {
            continue;
        }
        let Some((name, arch)) = t[0].rsplit_once('.') else {
            continue;
        };
        out.push(PackageUpdate {
            name: name.to_owned(),
            current: None,
            available: t[1].to_owned(),
            arch: arch.to_owned(),
            repo: t[2].to_owned(),
        });
    }
    out
}

/// `name old -> new` (pacman -Qu, checkupdates).
fn parse_pacman_updates(lines: &[&str]) -> Vec<PackageUpdate> {
    lines
        .iter()
        .filter_map(|l| {
            let t: Vec<&str> = l.split_whitespace().collect();
            if t.len() < 4 || t[2] != "->" {
                return None;
            }
            Some(PackageUpdate {
                name: t[0].to_owned(),
                current: Some(t[1].to_owned()),
                available: t[3].to_owned(),
                arch: String::new(),
                repo: String::new(),
            })
        })
        .collect()
}

/// `apk list -u`: `name-new arch {origin} (lic) [upgradable from: name-old]`.
fn parse_apk_updates(lines: &[&str]) -> Vec<PackageUpdate> {
    lines
        .iter()
        .filter_map(|l| {
            let mut t = l.split_whitespace();
            let (name, ver) = split_apk(t.next()?)?;
            let arch = t.next().unwrap_or_default();
            let current = l
                .split_once("upgradable from: ")
                .and_then(|(_, v)| split_apk(v.trim_end_matches(']').trim()))
                .map(|(_, v)| v.to_owned());
            Some(PackageUpdate {
                name: name.to_owned(),
                current,
                available: ver.to_owned(),
                arch: arch.to_owned(),
                repo: String::new(),
            })
        })
        .collect()
}

/// A `|` table with a header row (zypper): rows as maps by header name.
fn pipe_table(lines: &[&str]) -> Vec<HashMap<String, String>> {
    let mut header: Option<Vec<String>> = None;
    let mut out = Vec::new();
    for l in lines {
        if !l.contains('|') {
            continue;
        }
        let cells: Vec<String> = l.split('|').map(|c| c.trim().to_owned()).collect();
        if cells
            .iter()
            .all(|c| c.chars().all(|ch| ch == '-' || ch == '+'))
        {
            continue;
        }
        match &header {
            None => header = Some(cells),
            Some(h) => out.push(h.iter().cloned().zip(cells).collect()),
        }
    }
    out
}

fn cell<'a>(row: &'a HashMap<String, String>, keys: &[&str]) -> &'a str {
    keys.iter()
        .find_map(|k| row.get(*k))
        .map_or("", String::as_str)
}

fn parse_zypper_updates(lines: &[&str]) -> Vec<PackageUpdate> {
    pipe_table(lines)
        .iter()
        .filter_map(|r| {
            let name = cell(r, &["Name"]);
            if name.is_empty() {
                return None;
            }
            Some(PackageUpdate {
                name: name.to_owned(),
                current: Some(cell(r, &["Current Version"]).to_owned()).filter(|v| !v.is_empty()),
                available: cell(r, &["Available Version"]).to_owned(),
                arch: cell(r, &["Arch"]).to_owned(),
                repo: cell(r, &["Repository"]).to_owned(),
            })
        })
        .collect()
}

/// Exit codes that mean the update listing worked.
fn updates_ok(pm: PackageManager, rc: i32) -> bool {
    match pm {
        // 100: updates are available.
        PackageManager::Dnf | PackageManager::Yum => rc == 0 || rc == 100,
        // 100–106: informational (updates or patches pending).
        PackageManager::Zypper => rc == 0 || (100..=106).contains(&rc),
        _ => rc == 0,
    }
}

pub fn parse_overview(pm: PackageManager, output: &str, truncated: bool) -> PackageOverview {
    let s = sections(output);
    let inst = section(&s, "installed");
    let mut installed = match pm {
        PackageManager::Apt => parse_dpkg(inst),
        PackageManager::Dnf | PackageManager::Yum | PackageManager::Zypper => parse_rpm(inst),
        PackageManager::Pacman => parse_pacman_qi(inst),
        PackageManager::Apk => parse_apk_list(inst),
    };
    installed.sort_by(|a, b| a.name.cmp(&b.name).then(a.arch.cmp(&b.arch)));
    let mut updates = Vec::new();
    let mut updates_error = None;
    for (name, lines) in &s {
        let Some(rc) = name.strip_prefix("updates ") else {
            continue;
        };
        let rc: i32 = rc.trim().parse().unwrap_or(1);
        if updates_ok(pm, rc) {
            updates = match pm {
                PackageManager::Apt => parse_apt_updates(lines),
                PackageManager::Dnf | PackageManager::Yum => parse_dnf_updates(lines),
                PackageManager::Pacman => parse_pacman_updates(lines),
                PackageManager::Apk => parse_apk_updates(lines),
                PackageManager::Zypper => parse_zypper_updates(lines),
            };
        } else {
            let said: Vec<&str> = lines
                .iter()
                .map(|l| l.trim())
                .filter(|l| !noise(l))
                .collect();
            let start = said.len().saturating_sub(4);
            updates_error = Some(said[start..].join("\n"))
                .filter(|e| !e.is_empty())
                .or_else(|| Some(format!("exit code {rc}")));
        }
    }
    // Fill the installed version where the listing does not give it.
    let by_name: HashMap<&str, &str> = installed
        .iter()
        .map(|p| (p.name.as_str(), p.version.as_str()))
        .collect();
    for u in &mut updates {
        if u.current.is_none() {
            u.current = by_name.get(u.name.as_str()).map(|v| (*v).to_owned());
        }
    }
    PackageOverview {
        manager: pm,
        installed,
        updates,
        updates_error,
        can_refresh: pm != PackageManager::Pacman,
        can_upgrade_selected: pm != PackageManager::Pacman,
        truncated: truncated || !has_section(&s, "end"),
    }
}

// ---- parsers: search, details ----------------------------------------------------------

pub fn parse_search(pm: PackageManager, output: &str) -> CoreResult<Vec<SearchHit>> {
    let s = sections(output);
    let lines = section(&s, "hits");
    let mut hits: Vec<SearchHit> = Vec::new();
    match pm {
        // `name - summary`
        PackageManager::Apt => {
            for l in lines {
                if let Some((n, d)) = l.split_once(" - ") {
                    hits.push(SearchHit {
                        name: n.trim().to_owned(),
                        version: None,
                        summary: d.trim().to_owned(),
                    });
                }
            }
        }
        // `name-ver - summary`
        PackageManager::Apk => {
            for l in lines {
                let (nv, d) = l.split_once(" - ").unwrap_or((l, ""));
                if let Some((n, v)) = split_apk(nv.trim()) {
                    hits.push(SearchHit {
                        name: n.to_owned(),
                        version: Some(v.to_owned()),
                        summary: d.trim().to_owned(),
                    });
                }
            }
        }
        // dnf4/yum `name.arch : summary`; dnf5 ` name.arch\tsummary`.
        PackageManager::Dnf | PackageManager::Yum => {
            for l in lines {
                let t = l.trim();
                if t.is_empty() || t.starts_with('=') || t.starts_with("Matched fields") || noise(l)
                {
                    continue;
                }
                let (na, d) = match t.split_once(" : ") {
                    Some(x) => x,
                    None => match t.split_once('\t') {
                        Some(x) => x,
                        None => continue,
                    },
                };
                let na = na.trim();
                let name = na.rsplit_once('.').map_or(na, |(n, _)| n);
                hits.push(SearchHit {
                    name: name.to_owned(),
                    version: None,
                    summary: d.trim().to_owned(),
                });
            }
        }
        // `core/bash 5.2.037-1 [installed]` then an indented summary.
        PackageManager::Pacman => {
            for l in lines {
                if l.starts_with(' ') {
                    if let Some(h) = hits.last_mut() {
                        h.summary = l.trim().to_owned();
                    }
                    continue;
                }
                let t: Vec<&str> = l.split_whitespace().collect();
                if let Some((_, name)) = t.first().and_then(|x| x.split_once('/')) {
                    hits.push(SearchHit {
                        name: name.to_owned(),
                        version: t.get(1).map(|v| (*v).to_owned()),
                        summary: String::new(),
                    });
                }
            }
        }
        PackageManager::Zypper => {
            for r in pipe_table(lines) {
                let name = cell(&r, &["Name"]);
                if name.is_empty() || cell(&r, &["Type"]) != "package" {
                    continue;
                }
                hits.push(SearchHit {
                    name: name.to_owned(),
                    version: None,
                    summary: cell(&r, &["Summary"]).to_owned(),
                });
            }
        }
    }
    // dnf lists name.arch once per arch; keep one.
    let mut seen = std::collections::HashSet::new();
    hits.retain(|h| seen.insert(h.name.clone()));
    hits.truncate(MAX_HITS);
    if hits.is_empty() {
        let text = lines.join("\n").to_ascii_lowercase();
        if text.contains("permission denied")
            || text.contains("error") && !text.contains("no match")
        {
            return Err(CoreError::domain(
                "sysadmin.failed",
                lines.join("\n").trim().to_owned(),
            ));
        }
    }
    Ok(hits)
}

/// Splits a dependency list: `libc6 (>= 2.34), libtinfo6 (>= 6) | x` →
/// `["libc6 (>= 2.34)", "libtinfo6 (>= 6) | x"]`; pacman's two-space lists.
fn dep_list(v: &str, sep: char) -> Vec<String> {
    v.split(sep)
        .flat_map(|x| x.split('\n'))
        .map(str::trim)
        .filter(|x| !x.is_empty() && *x != "None")
        .map(str::to_owned)
        .collect()
}

fn lines_list(lines: &[&str]) -> Vec<String> {
    let mut v: Vec<String> = lines
        .iter()
        .map(|l| l.trim())
        .filter(|l| {
            !l.is_empty() && !l.starts_with("no package") && !l.contains(" is not installed")
        })
        .map(str::to_owned)
        .collect();
    v.dedup();
    v
}

pub fn parse_details(pm: PackageManager, name: &str, output: &str) -> CoreResult<PackageDetails> {
    let s = sections(output);
    let info = section(&s, "info");
    let not_found = || {
        CoreError::domain(
            "pkg.not_found",
            info.iter()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty())
                .take(4)
                .collect::<Vec<_>>()
                .join("\n"),
        )
    };
    let (fields, depends, required_by): (Vec<(String, String)>, Vec<String>, Vec<String>) = match pm
    {
        PackageManager::Apk => {
            // `bash-5.2.26-r0 description:` headers, values until a blank line.
            let mut fields: Vec<(String, String)> = Vec::new();
            let mut key: Option<String> = None;
            for l in info {
                if let Some(h) = l
                    .strip_suffix(':')
                    .filter(|h| h.contains(' ') && !l.starts_with(' '))
                {
                    let (nv, k) = h.split_once(' ').unwrap_or((h, ""));
                    if fields.is_empty() {
                        fields.push((
                            "version".into(),
                            split_apk(nv).map_or(nv, |(_, v)| v).to_owned(),
                        ));
                    }
                    key = Some(k.to_owned());
                    fields.push((k.to_owned(), String::new()));
                } else if !l.trim().is_empty()
                    && key.is_some()
                    && let Some((_, v)) = fields.last_mut()
                {
                    if !v.is_empty() {
                        v.push('\n');
                    }
                    v.push_str(l.trim());
                }
            }
            let take = |k: &str| {
                fields
                    .iter()
                    .find(|(f, _)| f == k)
                    .map(|(_, v)| dep_list(v, '\n'))
                    .unwrap_or_default()
            };
            let deps = take("depends on");
            let rdeps = take("is required by");
            let rest = fields
                .iter()
                .filter(|(k, _)| k != "depends on" && k != "is required by")
                .cloned()
                .collect();
            (rest, deps, rdeps)
        }
        _ => {
            // Warnings and headings come before the package's own block.
            let blocks = kv_blocks(info);
            let b = blocks
                .iter()
                .position(|b| {
                    b.iter()
                        .any(|(k, _)| k == "Name" || k == "Package" || k == "Version")
                })
                .map(|i| blocks[i].clone())
                .unwrap_or_default();
            let b: Vec<(String, String)> = b
                .into_iter()
                .filter(|(k, _)| k != "Warning" && !k.starts_with("Information for"))
                .collect();
            let (dep_keys, rdep_keys): (&[&str], &[&str]) = match pm {
                PackageManager::Apt => (&["Pre-Depends", "Depends"], &[]),
                PackageManager::Pacman => (&["Depends On"], &["Required By"]),
                PackageManager::Zypper => (&["Requires"], &[]),
                _ => (&[], &[]),
            };
            let sep = if pm == PackageManager::Pacman {
                ' '
            } else {
                ','
            };
            let mut deps = Vec::new();
            for k in dep_keys {
                let v = kv_get(&b, k);
                if pm == PackageManager::Pacman {
                    // `glibc  readline>=7.0  ncurses`
                    deps.extend(
                        v.split_whitespace()
                            .filter(|x| *x != "None")
                            .map(str::to_owned),
                    );
                } else if pm == PackageManager::Zypper {
                    deps.extend(dep_list(
                        v.trim_start_matches(|c: char| c == '[' || c.is_ascii_digit() || c == ']'),
                        '\n',
                    ));
                } else {
                    deps.extend(dep_list(v, sep));
                }
            }
            let mut rdeps = Vec::new();
            for k in rdep_keys {
                rdeps.extend(
                    kv_get(&b, k)
                        .split_whitespace()
                        .filter(|x| *x != "None")
                        .map(str::to_owned),
                );
            }
            if deps.is_empty() {
                deps = lines_list(section(&s, "deps"));
            }
            if rdeps.is_empty() {
                let r = section(&s, "rdeps");
                rdeps = if pm == PackageManager::Apt {
                    // `name`, `Reverse Depends:`, then `  pkg` lines.
                    r.iter()
                        .skip_while(|l| !l.starts_with("Reverse Depends"))
                        .skip(1)
                        .map(|l| l.trim().trim_start_matches('|').to_owned())
                        .filter(|l| !l.is_empty())
                        .collect()
                } else {
                    lines_list(r)
                };
                rdeps.sort();
                rdeps.dedup();
            }
            let rest = b
                .into_iter()
                .filter(|(k, _)| {
                    !dep_keys.contains(&k.as_str()) && !rdep_keys.contains(&k.as_str())
                })
                .collect();
            (rest, deps, rdeps)
        }
    };
    if fields.is_empty() {
        return Err(not_found());
    }
    Ok(PackageDetails {
        name: name.to_owned(),
        fields: fields
            .into_iter()
            .filter(|(k, v)| !v.is_empty() && !k.is_empty())
            .map(|(key, value)| PackageField { key, value })
            .collect(),
        depends,
        required_by,
    })
}

// ---- parsers: repositories, history ----------------------------------------------------

/// One-line `deb [opts] uri suite comp…` and deb822 `.sources` stanzas.
fn parse_apt_sources(file: &str, lines: &[&str]) -> Vec<Repository> {
    let mut out = Vec::new();
    if file.ends_with(".sources") {
        let mut b: Vec<(String, String)> = Vec::new();
        let flush = |b: &mut Vec<(String, String)>, out: &mut Vec<Repository>| {
            if b.is_empty() {
                return;
            }
            let get = |k: &str| kv_get(b, k).to_owned();
            let uris = get("URIs");
            if !uris.is_empty() {
                let suites = get("Suites");
                out.push(Repository {
                    id: format!("{} {suites}", get("Types")),
                    name: format!("{suites} {}", get("Components")).trim().to_owned(),
                    url: uris,
                    enabled: !get("Enabled").eq_ignore_ascii_case("no"),
                    source: file.to_owned(),
                });
            }
            b.clear();
        };
        for l in lines {
            if l.trim().is_empty() {
                flush(&mut b, &mut out);
            } else if !l.trim_start().starts_with('#')
                && !l.starts_with(' ')
                && let Some((k, v)) = l.split_once(':')
            {
                b.push((k.trim().to_owned(), v.trim().to_owned()));
            }
        }
        flush(&mut b, &mut out);
        return out;
    }
    for l in lines {
        let t = l.trim();
        let (enabled, t) = match t.strip_prefix('#') {
            Some(rest) => (false, rest.trim()),
            None => (true, t),
        };
        if !(t.starts_with("deb ") || t.starts_with("deb-src ")) {
            continue;
        }
        // Drop `[arch=amd64 signed-by=…]`.
        let plain = match (t.find('['), t.find(']')) {
            (Some(a), Some(b)) if a < b => format!("{}{}", &t[..a], &t[b + 1..]),
            _ => t.to_owned(),
        };
        let w: Vec<&str> = plain.split_whitespace().collect();
        if w.len() < 3 {
            continue;
        }
        out.push(Repository {
            id: format!("{} {}", w[0], w[2]),
            name: w[2..].join(" "),
            url: w[1].to_owned(),
            enabled,
            source: file.to_owned(),
        });
    }
    out
}

/// `repo id   repo name   status` columns (dnf4, dnf5, yum).
fn parse_repolist(lines: &[&str]) -> Vec<Repository> {
    lines
        .iter()
        .filter(|l| {
            !noise(l) && !l.trim_start().starts_with("repo id") && !l.starts_with("repolist")
        })
        .filter_map(|l| {
            let cols: Vec<&str> = l
                .split("  ")
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .collect();
            let id = cols.first()?;
            let last = cols
                .last()
                .copied()
                .unwrap_or_default()
                .to_ascii_lowercase();
            let (enabled, name_end) = if last.starts_with("enabled") {
                (true, cols.len() - 1)
            } else if last.starts_with("disabled") {
                (false, cols.len() - 1)
            } else {
                (true, cols.len())
            };
            Some(Repository {
                id: id.trim_start_matches(['!', '*']).to_owned(),
                name: cols
                    .get(1..name_end)
                    .map(|c| c.join(" "))
                    .unwrap_or_default(),
                url: String::new(),
                enabled,
                source: String::new(),
            })
        })
        .collect()
}

pub fn parse_repos(pm: PackageManager, output: &str) -> Vec<Repository> {
    let s = sections(output);
    let mut out = Vec::new();
    match pm {
        PackageManager::Apt => {
            for (name, lines) in &s {
                if let Some(f) = name.strip_prefix("file ") {
                    out.extend(parse_apt_sources(f, lines));
                }
            }
        }
        PackageManager::Apk => {
            for l in section(&s, "file /etc/apk/repositories") {
                let t = l.trim();
                if t.is_empty() {
                    continue;
                }
                let (enabled, url) = match t.strip_prefix('#') {
                    Some(r) => (false, r.trim()),
                    None => (true, t),
                };
                if !url.contains('/') {
                    continue;
                }
                out.push(Repository {
                    id: url
                        .rsplit('/')
                        .take(2)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect::<Vec<_>>()
                        .join("/"),
                    name: String::new(),
                    url: url.to_owned(),
                    enabled,
                    source: "/etc/apk/repositories".into(),
                });
            }
        }
        PackageManager::Pacman => {
            for (name, lines) in &s {
                if let Some(r) = name.strip_prefix("repo ") {
                    out.push(Repository {
                        id: r.to_owned(),
                        name: r.to_owned(),
                        url: lines
                            .first()
                            .map(|l| l.trim().to_owned())
                            .unwrap_or_default(),
                        enabled: true,
                        source: "/etc/pacman.conf".into(),
                    });
                }
            }
        }
        PackageManager::Zypper => {
            for r in pipe_table(section(&s, "table")) {
                let alias = cell(&r, &["Alias"]);
                if alias.is_empty() {
                    continue;
                }
                out.push(Repository {
                    id: alias.to_owned(),
                    name: cell(&r, &["Name"]).to_owned(),
                    url: cell(&r, &["URI"]).to_owned(),
                    enabled: cell(&r, &["Enabled"]).starts_with("Yes"),
                    source: String::new(),
                });
            }
        }
        PackageManager::Dnf | PackageManager::Yum => out = parse_repolist(section(&s, "table")),
    }
    out
}

/// apt's history.log: `Start-Date:` … `End-Date:` blocks.
fn parse_apt_history(lines: &[&str]) -> Vec<PackageHistoryEntry> {
    const ACTIONS: [(&str, &str); 6] = [
        ("Install", "install"),
        ("Upgrade", "upgrade"),
        ("Downgrade", "downgrade"),
        ("Reinstall", "reinstall"),
        ("Remove", "remove"),
        ("Purge", "purge"),
    ];
    let mut out = Vec::new();
    let mut cur: Option<PackageHistoryEntry> = None;
    for l in lines {
        let Some((k, v)) = l.split_once(": ") else {
            continue;
        };
        match k {
            "Start-Date" => {
                out.extend(cur.take());
                cur = Some(PackageHistoryEntry {
                    when: v.split_whitespace().collect::<Vec<_>>().join(" "),
                    action: String::new(),
                    packages: Vec::new(),
                    command: None,
                });
            }
            "Commandline" => {
                if let Some(c) = cur.as_mut() {
                    c.command = Some(v.trim().to_owned());
                }
            }
            _ => {
                if let (Some(c), Some((_, a))) =
                    (cur.as_mut(), ACTIONS.iter().find(|(n, _)| *n == k))
                {
                    if !c.action.is_empty() {
                        c.action.push_str(", ");
                    }
                    c.action.push_str(a);
                    // `bash:amd64 (5.2-1, 5.2-2), libc6:amd64 (2.36, automatic)`
                    c.packages.extend(v.split("), ").filter_map(|p| {
                        let n = p.split([' ', '(']).next()?.trim();
                        (!n.is_empty()).then(|| n.to_owned())
                    }));
                }
            }
        }
    }
    out.extend(cur);
    out.retain(|e| !e.action.is_empty());
    out.reverse();
    out
}

/// pacman.log: `[ts] [PACMAN] Running '…'`, `[ts] [ALPM] transaction
/// started`, `[ts] [ALPM] installed x (1.0)` …
fn parse_pacman_history(lines: &[&str]) -> Vec<PackageHistoryEntry> {
    let mut out: Vec<PackageHistoryEntry> = Vec::new();
    let mut last_cmd: Option<String> = None;
    let mut cur: Option<PackageHistoryEntry> = None;
    for l in lines {
        let Some(rest) = l.strip_prefix('[') else {
            continue;
        };
        let Some((ts, rest)) = rest.split_once("] [") else {
            continue;
        };
        let Some((src, msg)) = rest.split_once("] ") else {
            continue;
        };
        match (src, msg.trim()) {
            ("PACMAN", m) if m.starts_with("Running '") => {
                last_cmd = Some(
                    m.trim_start_matches("Running '")
                        .trim_end_matches('\'')
                        .to_owned(),
                );
            }
            ("ALPM", "transaction started") => {
                out.extend(cur.take());
                cur = Some(PackageHistoryEntry {
                    when: ts.to_owned(),
                    action: String::new(),
                    packages: Vec::new(),
                    command: last_cmd.take(),
                });
            }
            ("ALPM", "transaction completed") => out.extend(cur.take()),
            ("ALPM", m) => {
                let mut w = m.splitn(3, ' ');
                let (Some(verb), Some(pkg)) = (w.next(), w.next()) else {
                    continue;
                };
                let action = match verb {
                    "installed" => "install",
                    "upgraded" => "upgrade",
                    "downgraded" => "downgrade",
                    "reinstalled" => "reinstall",
                    "removed" => "remove",
                    _ => continue,
                };
                let e = cur.get_or_insert_with(|| PackageHistoryEntry {
                    when: ts.to_owned(),
                    action: String::new(),
                    packages: Vec::new(),
                    command: None,
                });
                if !e.action.split(", ").any(|a| a == action) {
                    if !e.action.is_empty() {
                        e.action.push_str(", ");
                    }
                    e.action.push_str(action);
                }
                e.packages.push(pkg.to_owned());
            }
            _ => {}
        }
    }
    out.extend(cur);
    out.retain(|e| !e.packages.is_empty());
    out.reverse();
    out
}

/// /var/log/zypp/history: `date|install|name|ver|arch|user|repo|…`,
/// `# date command` comments; one entry per date.
fn parse_zypper_history(lines: &[&str]) -> Vec<PackageHistoryEntry> {
    let mut out: Vec<PackageHistoryEntry> = Vec::new();
    let mut cmd: Option<String> = None;
    for l in lines {
        if let Some(c) = l.strip_prefix("# ") {
            // `# 2026-12-08 10:00:00 zypper -n install x` … the command line
            // follows the timestamp.
            let w: Vec<&str> = c.splitn(3, ' ').collect();
            if w.len() == 3 && w[0].len() == 10 && w[0].as_bytes()[4] == b'-' {
                cmd = Some(w[2].trim().to_owned());
            }
            continue;
        }
        let f: Vec<&str> = l.split('|').collect();
        if f.len() < 4 {
            continue;
        }
        if f[1] == "command" {
            // `'zypper' '-n' 'install' 'nano'`
            cmd = Some(f[3].replace('\'', ""));
            continue;
        }
        let action = match f[1].trim() {
            "install" => "install",
            "remove" => "remove",
            _ => continue,
        };
        let when = f[0].to_owned();
        let same = out.last().is_some_and(|e| e.when == when);
        if !same {
            out.push(PackageHistoryEntry {
                when,
                action: String::new(),
                packages: Vec::new(),
                command: cmd.take(),
            });
        }
        if let Some(e) = out.last_mut() {
            if !e.action.split(", ").any(|a| a == action) {
                if !e.action.is_empty() {
                    e.action.push_str(", ");
                }
                e.action.push_str(action);
            }
            e.packages.push(f[2].to_owned());
        }
    }
    out.reverse();
    out
}

/// `dnf history list`: dnf4/yum `ID | Command line | Date and time |
/// Action(s) | Altered`; dnf5 prints fixed-width columns under a header
/// (`ID Command line Date and time Action(s) Altered`), cut at its offsets.
fn parse_dnf_history(lines: &[&str]) -> Vec<PackageHistoryEntry> {
    let mut out = Vec::new();
    let mut offsets: Option<[usize; 4]> = None;
    for l in lines {
        let t = l.trim();
        if t.starts_with("ID") {
            if !t.contains('|') {
                let at = |h: &str| l.find(h);
                if let (Some(c), Some(d), Some(a), Some(n)) = (
                    at("Command line"),
                    at("Date and time"),
                    at("Action(s)"),
                    at("Altered"),
                ) {
                    offsets = Some([c, d, a, n]);
                }
            }
            continue;
        }
        if t.is_empty() || t.starts_with('-') || noise(l) {
            continue;
        }
        let cols: Vec<String> = if t.contains('|') {
            t.split('|').map(|c| c.trim().to_owned()).collect()
        } else if let Some([c, d, a, n]) = offsets {
            let cut = |from: usize, to: usize| {
                l.get(from.min(l.len())..to.min(l.len()))
                    .unwrap_or_default()
                    .trim()
                    .to_owned()
            };
            vec![cut(0, c), cut(c, d), cut(d, a), cut(a, n), cut(n, l.len())]
        } else {
            continue;
        };
        if cols.len() < 4 || cols[0].is_empty() || !cols[0].chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        out.push(PackageHistoryEntry {
            when: cols[2].clone(),
            action: cols[3].clone(),
            packages: Vec::new(),
            command: Some(cols[1].clone()).filter(|c| !c.is_empty()),
        });
    }
    out
}

pub fn parse_history(pm: PackageManager, output: &str) -> CoreResult<PackageHistory> {
    let s = sections(output);
    if has_section(&s, "denied") {
        return Err(CoreError::domain(
            "sysadmin.permission_denied",
            "the package log is readable by root only",
        ));
    }
    let available = has_section(&s, "log") || has_section(&s, "table");
    let mut entries = match pm {
        PackageManager::Apt => parse_apt_history(section(&s, "log")),
        PackageManager::Pacman => parse_pacman_history(section(&s, "log")),
        PackageManager::Zypper => parse_zypper_history(section(&s, "log")),
        PackageManager::Dnf | PackageManager::Yum => parse_dnf_history(section(&s, "table")),
        PackageManager::Apk => Vec::new(),
    };
    entries.truncate(MAX_HISTORY);
    Ok(PackageHistory {
        available: available && pm != PackageManager::Apk,
        entries,
    })
}

// ---- parsers: the plan -----------------------------------------------------------------

fn item(name: &str, action: PlanAction, version: Option<&str>) -> PlanItem {
    PlanItem {
        name: name.to_owned(),
        action,
        version: version.map(str::to_owned).filter(|v| !v.is_empty()),
    }
}

/// `Inst bash [5.2-1] (5.2-2 Debian:12/stable [amd64])`, `Remv x [1.0]`.
fn plan_apt(lines: &[&str]) -> Vec<PlanItem> {
    lines
        .iter()
        .filter_map(|l| {
            let mut w = l.split_whitespace();
            let verb = w.next()?;
            let name = w.next()?;
            let rest: Vec<&str> = w.collect();
            let rest = rest.join(" ");
            let new_ver = rest
                .split_once('(')
                .and_then(|(_, r)| r.split_whitespace().next());
            match verb {
                "Inst" if rest.starts_with('[') => Some(item(name, PlanAction::Upgrade, new_ver)),
                "Inst" => Some(item(name, PlanAction::Install, new_ver)),
                "Remv" | "Purg" => Some(item(
                    name,
                    PlanAction::Remove,
                    rest.strip_prefix('[').and_then(|r| r.split(']').next()),
                )),
                _ => None,
            }
        })
        .collect()
}

/// dnf/yum `--assumeno`: section headings, then ` name arch version repo size`.
fn plan_dnf(lines: &[&str]) -> Vec<PlanItem> {
    let mut out = Vec::new();
    let mut action: Option<PlanAction> = None;
    for l in lines {
        let t = l.trim();
        if t.is_empty()
            || t.starts_with("Transaction Summary")
            || t.starts_with("Transaction Summary:")
        {
            if t.starts_with("Transaction Summary") {
                break;
            }
            continue;
        }
        if !l.starts_with(' ') && t.ends_with(':') {
            let h = t.to_ascii_lowercase();
            action = if h.starts_with("installing") {
                Some(PlanAction::Install)
            } else if h.starts_with("upgrading") || h.starts_with("updating") {
                Some(PlanAction::Upgrade)
            } else if h.starts_with("downgrading") {
                Some(PlanAction::Downgrade)
            } else if h.starts_with("reinstalling") {
                Some(PlanAction::Reinstall)
            } else if h.starts_with("removing") || h.starts_with("erasing") {
                Some(PlanAction::Remove)
            } else {
                None
            };
            continue;
        }
        let Some(a) = action else { continue };
        if !l.starts_with(' ') {
            continue;
        }
        let w: Vec<&str> = t.split_whitespace().collect();
        if w.len() < 3 || w[0] == "replacing" || w[0] == "Package" {
            continue;
        }
        out.push(item(w[0], a, Some(w[2])));
    }
    out
}

/// pacman `--print-format '%n %v'`: `name version`.
fn plan_pacman(lines: &[&str], remove: bool) -> Vec<PlanItem> {
    lines
        .iter()
        .filter_map(|l| {
            let w: Vec<&str> = l.split_whitespace().collect();
            if w.len() != 2 || l.starts_with(':') || w[0].ends_with(':') {
                return None;
            }
            Some(item(
                w[0],
                if remove {
                    PlanAction::Remove
                } else {
                    PlanAction::Install
                },
                Some(w[1]),
            ))
        })
        .collect()
}

/// apk `--simulate`: `(1/3) Installing x (1.0-r0)`, `Upgrading x (1 -> 2)`,
/// `Purging x (1.0-r0)`.
fn plan_apk(lines: &[&str]) -> Vec<PlanItem> {
    lines
        .iter()
        .filter_map(|l| {
            let t = l.trim();
            let rest = t.strip_prefix('(')?.split_once(") ")?.1;
            let mut w = rest.splitn(3, ' ');
            let verb = w.next()?;
            let name = w.next()?;
            let ver = w.next().map(|v| v.trim_matches(['(', ')']));
            let ver = ver.map(|v| v.rsplit(" -> ").next().unwrap_or(v));
            let action = match verb {
                "Installing" => PlanAction::Install,
                "Upgrading" => PlanAction::Upgrade,
                "Downgrading" => PlanAction::Downgrade,
                "Replacing" | "Reinstalling" => PlanAction::Reinstall,
                "Purging" | "Deleting" => PlanAction::Remove,
                _ => return None,
            };
            Some(item(name, action, ver))
        })
        .collect()
}

/// zypper `--dry-run`: `The following 2 NEW packages are going to be
/// installed:` then indented names.
fn plan_zypper(lines: &[&str]) -> Vec<PlanItem> {
    let mut out = Vec::new();
    let mut action: Option<PlanAction> = None;
    for l in lines {
        let t = l.trim();
        if t.starts_with("The following") {
            let h = t.to_ascii_lowercase();
            action = if h.contains("going to be installed") {
                Some(PlanAction::Install)
            } else if h.contains("going to be upgraded") {
                Some(PlanAction::Upgrade)
            } else if h.contains("going to be downgraded") {
                Some(PlanAction::Downgrade)
            } else if h.contains("going to be reinstalled") {
                Some(PlanAction::Reinstall)
            } else if h.contains("going to be removed") {
                Some(PlanAction::Remove)
            } else {
                None
            };
            continue;
        }
        if t.is_empty() {
            action = None;
            continue;
        }
        if let Some(a) = action
            && l.starts_with(' ')
        {
            out.extend(t.split_whitespace().map(|n| item(n, a, None)));
        }
    }
    out
}

pub fn parse_plan(
    pm: PackageManager,
    kind: PlanKind,
    targets: &[String],
    output: &str,
) -> PackagePlan {
    let s = sections(output);
    let lines = section(&s, "plan");
    let rc: Option<i32> = s
        .iter()
        .find_map(|(n, _)| n.strip_prefix("rc ").and_then(|r| r.trim().parse().ok()));
    let items = match pm {
        PackageManager::Apt => plan_apt(lines),
        PackageManager::Dnf | PackageManager::Yum => plan_dnf(lines),
        PackageManager::Pacman => plan_pacman(lines, kind == PlanKind::Remove),
        PackageManager::Apk => plan_apk(lines),
        PackageManager::Zypper => plan_zypper(lines),
    };
    // A dry run that ends in «no» exits non-zero by design (dnf --assumeno:
    // 1, zypper --dry-run: 0); it failed only if it said so.
    let errors: Vec<&str> = lines
        .iter()
        .map(|l| l.trim())
        .filter(|l| {
            let low = l.to_ascii_lowercase();
            low.starts_with("e: ")
                || low.starts_with("error")
                || low.starts_with("no match for argument")
                || low.starts_with("no package")
                || low.contains("unable to locate package")
                || low.contains("target not found")
                || low.contains("unable to select packages")
                || low.contains("permission denied")
                || low.contains("superuser privileges")
                || low.contains("root privileges")
        })
        .collect();
    let failed = !errors.is_empty()
        || (items.is_empty()
            && rc
                .is_some_and(|r| r != 0 && pm != PackageManager::Dnf && pm != PackageManager::Yum));
    let start = lines.len().saturating_sub(60);
    PackagePlan {
        kind,
        targets: targets.to_vec(),
        items,
        error: failed.then(|| {
            if errors.is_empty() {
                format!("exit code {}", rc.unwrap_or(-1))
            } else {
                errors.join("\n")
            }
        }),
        output: lines[start..].join("\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PMS: [PackageManager; 6] = [
        PackageManager::Apt,
        PackageManager::Dnf,
        PackageManager::Yum,
        PackageManager::Pacman,
        PackageManager::Apk,
        PackageManager::Zypper,
    ];

    #[test]
    fn names_and_queries() {
        for ok in ["bash", "libc6:amd64", "g++", "python3.12-venv", "0ad"] {
            assert!(check_package(ok).is_ok(), "{ok}");
        }
        for bad in ["", "-y", "a b", "a;b", "$(x)", "*", "a/b", "пакет"] {
            assert!(check_package(bad).is_err(), "{bad}");
        }
        assert!(check_query("nginx").is_ok());
        assert!(check_query("-x").is_err());
        assert!(check_query("a\nb").is_err());
    }

    #[test]
    fn every_script_quotes_its_values() {
        let pk = vec!["nginx".to_owned(), "g++".to_owned()];
        for pm in PMS {
            for kind in [PlanKind::Install, PlanKind::Remove] {
                assert!(
                    plan_script(pm, kind, &pk)
                        .unwrap()
                        .body()
                        .contains("nginx g++")
                );
                assert!(
                    change_script(pm, kind, &pk)
                        .unwrap()
                        .body()
                        .contains("nginx g++")
                );
                assert!(plan_script(pm, kind, &[]).is_err());
            }
            assert!(change_script(pm, PlanKind::Upgrade, &[]).is_ok());
            assert!(change_script(pm, PlanKind::Install, &["$(reboot)".into()]).is_err());
            assert!(
                search_script(pm, "a b'c")
                    .unwrap()
                    .body()
                    .contains(r"'a b'\''c'")
            );
            assert!(details_script(pm, "x;y").is_err());
            // Reads stay reads.
            for s in [overview_script(pm), repos_script(pm), history_script(pm)] {
                let b = s.body();
                for bad in [" install", " remove", "upgrade ", " -y", "--noconfirm"] {
                    assert!(!b.contains(bad), "{pm:?}: {bad}");
                }
            }
        }
        assert_eq!(
            change_script(PackageManager::Apt, PlanKind::Upgrade, &["bash".into()])
                .unwrap()
                .body(),
            "DEBIAN_FRONTEND=noninteractive; export DEBIAN_FRONTEND; apt-get -y install --only-upgrade bash"
        );
        assert_eq!(
            change_script(PackageManager::Pacman, PlanKind::Upgrade, &["bash".into()])
                .unwrap_err()
                .code(),
            "pkg.partial_upgrade"
        );
        assert!(refresh_script(PackageManager::Pacman).is_err());
        assert_eq!(
            plan_script(PackageManager::Pacman, PlanKind::Install, &["vim".into()])
                .unwrap()
                .body(),
            "echo @@jt:plan; pacman -Sp --print-format '%n %v' vim 2>&1; echo \"@@jt:rc $?\"; echo @@jt:end"
        );
    }

    #[test]
    fn debian_overview() {
        let o = parse_overview(
            PackageManager::Apt,
            include_str!("testdata/debian12/pkg_overview.txt"),
            false,
        );
        assert!(!o.truncated);
        assert!(o.installed.len() > 50);
        let bash = o.installed.iter().find(|p| p.name == "bash").unwrap();
        assert!(!bash.version.is_empty() && bash.size_kib.is_some());
        assert!(!bash.summary.is_empty());
        assert!(o.updates_error.is_none());
        for u in &o.updates {
            assert!(!u.available.is_empty() && u.current.is_some(), "{u:?}");
        }
    }

    #[test]
    fn fedora_overview() {
        let o = parse_overview(
            PackageManager::Dnf,
            include_str!("testdata/fedora41/pkg_overview.txt"),
            false,
        );
        assert!(o.installed.len() > 50);
        assert!(o.installed.iter().all(|p| p.name != "gpg-pubkey"));
        assert!(o.updates_error.is_none(), "{:?}", o.updates_error);
        assert!(o.updates.iter().all(|u| !u.arch.is_empty()));
    }

    #[test]
    fn arch_overview() {
        let o = parse_overview(
            PackageManager::Pacman,
            include_str!("testdata/arch/pkg_overview.txt"),
            false,
        );
        assert!(o.installed.len() > 50);
        let p = o.installed.iter().find(|p| p.name == "pacman").unwrap();
        assert!(p.size_kib.unwrap() > 0 && !p.summary.is_empty());
        assert!(!o.can_refresh && !o.can_upgrade_selected);
    }

    #[test]
    fn alpine_overview() {
        let o = parse_overview(
            PackageManager::Apk,
            include_str!("testdata/alpine320/pkg_overview.txt"),
            false,
        );
        let musl = o.installed.iter().find(|p| p.name == "musl").unwrap();
        assert!(musl.version.contains("-r"));
        assert!(o.installed.iter().any(|p| p.name == "busybox-binsh"));
    }

    #[test]
    fn opensuse_overview() {
        let o = parse_overview(
            PackageManager::Zypper,
            include_str!("testdata/leap156/pkg_overview.txt"),
            false,
        );
        assert!(o.installed.len() > 50);
        assert!(o.updates_error.is_none(), "{:?}", o.updates_error);
    }

    #[test]
    fn update_lines() {
        let u = parse_apt_updates(&[
            "WARNING: apt does not have a stable CLI interface. Use with caution in scripts.",
            "Listing...",
            "libc6/stable-security 2.36-9+deb12u9 amd64 [upgradable from: 2.36-9+deb12u8]",
        ]);
        assert_eq!(u.len(), 1);
        assert_eq!(u[0].current.as_deref(), Some("2.36-9+deb12u8"));
        assert_eq!(u[0].repo, "stable-security");
        let d = parse_dnf_updates(&[
            "",
            "kernel.x86_64    6.11.4-301.fc41    updates",
            "Obsoleting Packages",
            "grub2-tools.x86_64  1:2.12-10.fc41  updates",
        ]);
        assert_eq!(d.len(), 1);
        assert_eq!(
            (d[0].name.as_str(), d[0].arch.as_str()),
            ("kernel", "x86_64")
        );
        let p = parse_pacman_updates(&["linux 6.12.1.arch1-1 -> 6.12.3.arch1-1", "junk"]);
        assert_eq!(p[0].available, "6.12.3.arch1-1");
        let a = parse_apk_updates(&[
            "musl-1.2.5-r1 x86_64 {musl} (MIT) [upgradable from: musl-1.2.5-r0]",
        ]);
        assert_eq!(a[0].current.as_deref(), Some("1.2.5-r0"));
        let z = parse_zypper_updates(&[
            "S | Repository | Name | Current Version | Available Version | Arch",
            "--+------------+------+-----------------+-------------------+-------",
            "v | Update     | curl | 8.6.0-1.1       | 8.6.0-4.1         | x86_64",
        ]);
        assert_eq!(z[0].current.as_deref(), Some("8.6.0-1.1"));
        // A failed listing explains itself.
        let o = parse_overview(
            PackageManager::Dnf,
            "@@jt:installed\n@@jt:updates 1\nError: Failed to download metadata for repo 'fedora'\n@@jt:end\n",
            false,
        );
        assert!(o.updates_error.unwrap().contains("Failed to download"));
    }

    #[test]
    fn apk_names() {
        assert_eq!(split_apk("musl-1.2.5-r0"), Some(("musl", "1.2.5-r0")));
        assert_eq!(
            split_apk("py3-foo-bar-2.0-r3"),
            Some(("py3-foo-bar", "2.0-r3"))
        );
        assert_eq!(split_apk("nodash"), None);
    }

    #[test]
    fn recorded_searches() {
        let h = parse_search(
            PackageManager::Apt,
            include_str!("testdata/debian12/pkg_search.txt"),
        )
        .unwrap();
        assert!(h.iter().any(|x| x.name == "nginx"));
        let h = parse_search(
            PackageManager::Dnf,
            include_str!("testdata/fedora41/pkg_search.txt"),
        )
        .unwrap();
        assert!(h.iter().any(|x| x.name == "nginx"), "{h:?}");
        let h = parse_search(
            PackageManager::Pacman,
            include_str!("testdata/arch/pkg_search.txt"),
        )
        .unwrap();
        let n = h.iter().find(|x| x.name == "nginx").unwrap();
        assert!(n.version.is_some() && !n.summary.is_empty());
        let h = parse_search(
            PackageManager::Apk,
            include_str!("testdata/alpine320/pkg_search.txt"),
        )
        .unwrap();
        assert!(h.iter().any(|x| x.name == "nginx"));
        let h = parse_search(
            PackageManager::Zypper,
            include_str!("testdata/leap156/pkg_search.txt"),
        )
        .unwrap();
        assert!(h.iter().any(|x| x.name == "nginx"), "{h:?}");
        assert!(
            parse_search(PackageManager::Apt, "@@jt:hits\n@@jt:end\n")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn recorded_details() {
        let d = parse_details(
            PackageManager::Apt,
            "bash",
            include_str!("testdata/debian12/pkg_details.txt"),
        )
        .unwrap();
        assert!(d.fields.iter().any(|f| f.key == "Version"));
        assert!(
            d.depends.iter().any(|x| x.starts_with("libtinfo6")),
            "{:?}",
            d.depends
        );
        let d = parse_details(
            PackageManager::Pacman,
            "bash",
            include_str!("testdata/arch/pkg_details.txt"),
        )
        .unwrap();
        assert!(d.depends.iter().any(|x| x.starts_with("glibc")));
        assert!(!d.required_by.is_empty());
        let d = parse_details(
            PackageManager::Apk,
            "musl",
            include_str!("testdata/alpine320/pkg_details.txt"),
        )
        .unwrap();
        assert!(d.fields.iter().any(|f| f.key == "description"));
        assert!(!d.required_by.is_empty(), "{d:?}");
        let d = parse_details(
            PackageManager::Dnf,
            "bash",
            include_str!("testdata/fedora41/pkg_details.txt"),
        )
        .unwrap();
        assert!(d.fields.iter().any(|f| f.key == "Version"), "{d:?}");
        assert!(!d.depends.is_empty());
        let d = parse_details(
            PackageManager::Zypper,
            "bash",
            include_str!("testdata/leap156/pkg_details.txt"),
        )
        .unwrap();
        assert!(d.fields.iter().any(|f| f.key == "Version"), "{d:?}");
        assert_eq!(
            parse_details(
                PackageManager::Apt,
                "nope",
                "@@jt:info\nE: No packages found\n@@jt:rdeps\n@@jt:end\n"
            )
            .unwrap_err()
            .code(),
            "pkg.not_found"
        );
    }

    #[test]
    fn recorded_repos() {
        let r = parse_repos(
            PackageManager::Apt,
            include_str!("testdata/debian12/pkg_repos.txt"),
        );
        assert!(
            r.iter()
                .any(|x| x.url.contains("deb.debian.org") && x.enabled),
            "{r:?}"
        );
        let r = parse_repos(
            PackageManager::Dnf,
            include_str!("testdata/fedora41/pkg_repos.txt"),
        );
        assert!(r.iter().any(|x| x.id == "fedora" && x.enabled), "{r:?}");
        assert!(r.iter().any(|x| !x.enabled));
        let r = parse_repos(
            PackageManager::Pacman,
            include_str!("testdata/arch/pkg_repos.txt"),
        );
        assert!(r.iter().any(|x| x.id == "core"), "{r:?}");
        let r = parse_repos(
            PackageManager::Apk,
            include_str!("testdata/alpine320/pkg_repos.txt"),
        );
        assert!(r.iter().any(|x| x.url.contains("alpine")), "{r:?}");
        let r = parse_repos(
            PackageManager::Zypper,
            include_str!("testdata/leap156/pkg_repos.txt"),
        );
        assert!(
            r.iter().any(|x| x.enabled && x.url.starts_with("http")),
            "{r:?}"
        );
        let one_line = parse_apt_sources(
            "/etc/apt/sources.list",
            &[
                "deb [arch=amd64 signed-by=/k.gpg] https://download.docker.com/linux/ubuntu noble stable",
                "# deb-src http://archive.ubuntu.com/ubuntu noble main",
            ],
        );
        assert_eq!(one_line.len(), 2);
        assert_eq!(one_line[0].url, "https://download.docker.com/linux/ubuntu");
        assert!(!one_line[1].enabled);
    }

    #[test]
    fn recorded_histories() {
        let h = parse_history(
            PackageManager::Apt,
            include_str!("testdata/debian12/pkg_history.txt"),
        )
        .unwrap();
        assert!(h.available);
        assert!(
            h.entries[0].packages.iter().any(|p| p.starts_with("nano")),
            "{:?}",
            h.entries[0]
        );
        assert!(h.entries[0].command.as_deref().unwrap().contains("install"));
        let h = parse_history(
            PackageManager::Pacman,
            include_str!("testdata/arch/pkg_history.txt"),
        )
        .unwrap();
        assert!(
            h.entries
                .iter()
                .any(|e| e.packages.iter().any(|p| p == "nano")),
            "{:?}",
            h.entries.first()
        );
        let h = parse_history(
            PackageManager::Dnf,
            include_str!("testdata/fedora41/pkg_history.txt"),
        )
        .unwrap();
        assert_eq!(h.entries.len(), 2);
        assert_eq!(h.entries[0].when, "2026-12-08 05:02:36");
        assert_eq!(
            h.entries[0].command.as_deref(),
            Some("dnf -q -y install cronie nano")
        );
        let dnf4 = parse_dnf_history(&[
            "ID     | Command line             | Date and time    | Action(s)      | Altered",
            "-------------------------------------------------------------------------------",
            "     3 | install nginx            | 2026-12-08 10:00 | Install        |    5   ",
        ]);
        assert_eq!(dnf4[0].action, "Install");
        let h = parse_history(
            PackageManager::Zypper,
            include_str!("testdata/leap156/pkg_history.txt"),
        )
        .unwrap();
        assert!(
            h.entries
                .iter()
                .any(|e| e.packages.iter().any(|p| p == "nano")),
            "{:?}",
            h.entries.first()
        );
        assert_eq!(
            h.entries[0].command.as_deref(),
            Some("zypper -n -q install nano")
        );
        let h = parse_history(PackageManager::Apk, "@@jt:end\n").unwrap();
        assert!(!h.available);
        assert_eq!(
            parse_history(PackageManager::Apt, "@@jt:denied\n@@jt:end\n")
                .unwrap_err()
                .code(),
            "sysadmin.permission_denied"
        );
    }

    #[test]
    fn recorded_plans() {
        let t = vec!["nginx".to_owned()];
        let p = parse_plan(
            PackageManager::Apt,
            PlanKind::Install,
            &t,
            include_str!("testdata/debian12/pkg_plan_install.txt"),
        );
        assert!(p.error.is_none(), "{:?}", p.error);
        assert!(
            p.items
                .iter()
                .any(|i| i.name == "nginx" && i.action == PlanAction::Install)
        );
        assert!(p.items.len() > 1, "dependencies come along");
        let p = parse_plan(
            PackageManager::Dnf,
            PlanKind::Install,
            &t,
            include_str!("testdata/fedora41/pkg_plan_install.txt"),
        );
        assert!(p.error.is_none(), "{:?}", p.error);
        assert!(
            p.items
                .iter()
                .any(|i| i.name == "nginx" && i.action == PlanAction::Install),
            "{:?}",
            p.items
        );
        let p = parse_plan(
            PackageManager::Pacman,
            PlanKind::Install,
            &t,
            include_str!("testdata/arch/pkg_plan_install.txt"),
        );
        assert!(p.items.iter().any(|i| i.name == "nginx"), "{p:?}");
        let p = parse_plan(
            PackageManager::Apk,
            PlanKind::Install,
            &t,
            include_str!("testdata/alpine320/pkg_plan_install.txt"),
        );
        assert!(
            p.items
                .iter()
                .any(|i| i.name == "nginx" && i.action == PlanAction::Install),
            "{p:?}"
        );
        let p = parse_plan(
            PackageManager::Zypper,
            PlanKind::Install,
            &t,
            include_str!("testdata/leap156/pkg_plan_install.txt"),
        );
        assert!(
            p.items
                .iter()
                .any(|i| i.name == "nginx" && i.action == PlanAction::Install),
            "{p:?}"
        );
        let rm = vec!["bash".to_owned()];
        let p = parse_plan(
            PackageManager::Apt,
            PlanKind::Remove,
            &rm,
            include_str!("testdata/debian12/pkg_plan_remove.txt"),
        );
        // Removing an essential package is refused by apt itself.
        assert!(p.error.is_some() || p.items.iter().all(|i| i.action == PlanAction::Remove));
        let p = parse_plan(
            PackageManager::Apt,
            PlanKind::Install,
            &["nope-x".into()],
            "@@jt:plan\nE: Unable to locate package nope-x\n@@jt:rc 100\n@@jt:end\n",
        );
        assert!(p.error.unwrap().contains("Unable to locate"));
        let p = parse_plan(
            PackageManager::Apk,
            PlanKind::Upgrade,
            &[],
            "@@jt:plan\n(1/2) Upgrading musl (1.2.5-r0 -> 1.2.5-r1)\n(2/2) Purging old (1.0-r0)\nOK: 8 MiB in 20 packages\n@@jt:rc 0\n@@jt:end\n",
        );
        assert_eq!(p.items[0].version.as_deref(), Some("1.2.5-r1"));
        assert_eq!(p.items[1].action, PlanAction::Remove);
    }
}
