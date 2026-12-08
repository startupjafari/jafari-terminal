//! Command Registry: the static list of everything the GUI may run on a
//! server. A module adds its commands here (one `static` each) and builds
//! their [`Script`](super::shell::Script)s from typed parameters next to its
//! parser; the engine refuses nothing else because nothing else can be named.

use std::time::Duration;

use serde::Serialize;
use ts_rs::TS;

/// Reads collect data and never change the server; actions change it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CommandKind {
    Read,
    Action,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Danger {
    /// Reversible and harmless (start a service, create a folder).
    Safe,
    /// Interrupts something (stop/restart a service, kill a process).
    Caution,
    /// Loses data or access (delete files, remove a container, firewall).
    Destructive,
}

#[derive(Debug)]
pub struct CommandDef {
    /// Stable dotted id: `<module>.<command>`.
    pub id: &'static str,
    /// What the user sees in the operations list and the confirmation.
    pub label: &'static str,
    pub kind: CommandKind,
    pub danger: Danger,
    /// Whole-command deadline, channel opening included.
    pub timeout: Duration,
    /// Bytes kept of stdout and of stderr each.
    pub output_limit: usize,
    /// Run every few seconds while a view is open (metrics): not listed
    /// among the operations, no events.
    pub polled: bool,
}

impl CommandDef {
    pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
    pub const DEFAULT_LIMIT: usize = 4 * 1024 * 1024;

    pub const fn read(id: &'static str, label: &'static str) -> Self {
        Self {
            id,
            label,
            kind: CommandKind::Read,
            danger: Danger::Safe,
            timeout: Self::DEFAULT_TIMEOUT,
            output_limit: Self::DEFAULT_LIMIT,
            polled: false,
        }
    }

    pub const fn action(id: &'static str, label: &'static str, danger: Danger) -> Self {
        Self {
            id,
            label,
            kind: CommandKind::Action,
            danger,
            timeout: Self::DEFAULT_TIMEOUT,
            output_limit: Self::DEFAULT_LIMIT,
            polled: false,
        }
    }

    pub const fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub const fn with_limit(mut self, limit: usize) -> Self {
        self.output_limit = limit;
        self
    }

    /// A read polled while a view is open (see `polled`).
    pub const fn polled(mut self) -> Self {
        self.polled = true;
        self
    }
}

/// Capability detection right after connecting (and on «Обновить»).
pub static SYSTEM_CAPABILITIES: CommandDef =
    CommandDef::read("system.capabilities", "Определение возможностей сервера")
        .with_timeout(Duration::from_secs(20))
        .with_limit(64 * 1024);

/// Every registered command (for the contract test and diagnostics).
/// The Overview's counters, polled every few seconds while it is open.
pub static SYSTEM_METRICS: CommandDef = CommandDef::read("system.metrics", "Показатели сервера")
    .with_timeout(Duration::from_secs(10))
    .with_limit(512 * 1024)
    .polled();

/// Mounts, users, service and container counts: twice a minute.
pub static SYSTEM_INVENTORY: CommandDef =
    CommandDef::read("system.inventory", "Диски, пользователи, службы")
        .with_timeout(Duration::from_secs(15))
        .with_limit(1024 * 1024)
        .polled();

static ALL: &[&CommandDef] = &[
    &SYSTEM_CAPABILITIES,
    &SYSTEM_METRICS,
    &SYSTEM_INVENTORY,
    // ── st3a: Docker + Log Viewer ──
    &super::docker::DOCKER_INFO,
    &super::docker::DOCKER_CONTAINERS,
    &super::docker::DOCKER_STATS,
    &super::docker::DOCKER_IMAGES,
    &super::docker::DOCKER_VOLUMES,
    &super::docker::DOCKER_NETWORKS,
    &super::docker::DOCKER_DISK_USAGE,
    &super::docker::DOCKER_INSPECT,
    &super::docker::DOCKER_ENV,
    &super::docker::DOCKER_FS_LIST,
    &super::docker::DOCKER_FS_READ,
    &super::docker::DOCKER_VOLUME_LS,
    &super::docker::DOCKER_COMPOSE_PROJECTS,
    &super::docker::DOCKER_COMPOSE_SERVICES,
    &super::docker::DOCKER_COMPOSE_CONFIG,
    &super::docker::DOCKER_CLEANUP_PLAN,
    &super::docker::DOCKER_LOGS,
    &super::docker::DOCKER_COMPOSE_LOGS,
    &super::docker::DOCKER_START,
    &super::docker::DOCKER_STOP,
    &super::docker::DOCKER_RESTART,
    &super::docker::DOCKER_PAUSE,
    &super::docker::DOCKER_UNPAUSE,
    &super::docker::DOCKER_KILL,
    &super::docker::DOCKER_RM,
    &super::docker::DOCKER_IMAGE_PULL,
    &super::docker::DOCKER_IMAGE_PUSH,
    &super::docker::DOCKER_IMAGE_TAG,
    &super::docker::DOCKER_IMAGE_RM,
    &super::docker::DOCKER_VOLUME_CREATE,
    &super::docker::DOCKER_VOLUME_RM,
    &super::docker::DOCKER_VOLUME_BACKUP,
    &super::docker::DOCKER_NETWORK_CREATE,
    &super::docker::DOCKER_NETWORK_RM,
    &super::docker::DOCKER_NETWORK_CONNECT,
    &super::docker::DOCKER_NETWORK_DISCONNECT,
    &super::docker::DOCKER_COMPOSE_UP,
    &super::docker::DOCKER_COMPOSE_DOWN,
    &super::docker::DOCKER_COMPOSE_RESTART,
    &super::docker::DOCKER_COMPOSE_STOP,
    &super::docker::DOCKER_COMPOSE_START,
    &super::docker::DOCKER_COMPOSE_PULL,
    &super::docker::DOCKER_COMPOSE_BUILD,
    &super::docker::DOCKER_PRUNE_CONTAINERS,
    &super::docker::DOCKER_PRUNE_IMAGES,
    &super::docker::DOCKER_PRUNE_BUILD_CACHE,
    &super::docker::DOCKER_PRUNE_NETWORKS,
    &super::docker::DOCKER_PRUNE_VOLUMES,
    &super::logs::LOGS_SOURCES,
    &super::logs::LOGS_JOURNAL_UNITS,
    &super::logs::LOGS_JOURNAL,
    &super::logs::LOGS_FILE,
    // ── end st3a ──
    // ── s7a: links ──
    &super::logs::LOGS_POD,
    // ── end s7a ──
    // ── st3b: services, processes, storage, archives ──
    &super::system::services::SVC_LIST,
    &super::system::services::SVC_DETAIL,
    &super::system::services::SVC_START,
    &super::system::services::SVC_STOP,
    &super::system::services::SVC_STOP_ACCESS,
    &super::system::services::SVC_RESTART,
    &super::system::services::SVC_RELOAD,
    &super::system::services::SVC_ENABLE,
    &super::system::services::SVC_DISABLE,
    &super::system::services::SVC_DISABLE_ACCESS,
    &super::system::services::SVC_RESET_FAILED,
    &super::system::services::SVC_DAEMON_RELOAD,
    &super::system::processes::PROC_LIST,
    &super::system::processes::PROC_DETAIL,
    &super::system::processes::PROC_TERM,
    &super::system::processes::PROC_KILL,
    &super::system::processes::PROC_SIGNAL,
    &super::system::processes::PROC_STOP,
    &super::system::processes::PROC_CONT,
    &super::system::processes::PROC_RENICE,
    &super::system::storage::STORAGE_OVERVIEW,
    &super::system::storage::STORAGE_USAGE,
    &super::system::storage::STORAGE_SCAN,
    &super::system::storage::STORAGE_DOCKER,
    &super::system::storage::STORAGE_REMOVE,
    &super::system::archive::ARCHIVE_LIST,
    &super::system::archive::ARCHIVE_CREATE,
    &super::system::archive::ARCHIVE_EXTRACT,
    &super::system::archive::ARCHIVE_EXTRACT_OVERWRITE,
    // ── end st3b ──
    // ── st4a: net/http ──
    &super::net::NET_OVERVIEW,
    &super::net::NET_TRAFFIC,
    &super::net::NET_PORTS,
    &super::net::NET_PING,
    &super::net::NET_TRACE,
    &super::net::NET_DNS,
    &super::net::NET_PORT_CHECK,
    &super::net::NET_ROUTE,
    &super::net::NET_TLS,
    &super::net::NET_HTTP,
    // ── end st4a ──
    // ── st4b: certificates, firewall ──
    &super::certs::CERT_SCAN,
    &super::certs::CERT_INSPECT,
    &super::certs::CERT_KEYSTORE,
    &super::certs::CERT_VERIFY,
    &super::certs::CERT_TLS,
    &super::certs::CERT_KEY_MATCH,
    &super::certs::CERT_ENV,
    &super::certs::CERT_CONVERT,
    &super::certs::CERT_KEYSTORE_IMPORT,
    &super::certs::CERT_KEYSTORE_DELETE,
    &super::firewall::FIREWALL_DETECT,
    &super::firewall::FIREWALL_RULES,
    &super::firewall::FIREWALL_APPLY,
    &super::firewall::FIREWALL_CONFIRM,
    &super::firewall::FIREWALL_ROLLBACK,
    // ── end st4b ──
    // ── st5: sysadmin (users/permissions, scheduler, packages) ──
    &super::sysadmin::users::USERS_OVERVIEW,
    &super::sysadmin::users::USERS_CREATE,
    &super::sysadmin::users::USERS_MODIFY,
    &super::sysadmin::users::USERS_PASSWORD,
    &super::sysadmin::users::USERS_LOCK,
    &super::sysadmin::users::USERS_UNLOCK,
    &super::sysadmin::users::USERS_DELETE,
    &super::sysadmin::users::GROUPS_CREATE,
    &super::sysadmin::users::GROUPS_DELETE,
    &super::sysadmin::users::GROUPS_ADD_MEMBER,
    &super::sysadmin::users::GROUPS_REMOVE_MEMBER,
    &super::sysadmin::keys::KEYS_READ,
    &super::sysadmin::keys::KEYS_ADD,
    &super::sysadmin::keys::KEYS_REMOVE,
    &super::sysadmin::perms::PERMS_READ,
    &super::sysadmin::perms::PERMS_CHMOD,
    &super::sysadmin::perms::PERMS_CHOWN,
    &super::sysadmin::perms::PERMS_SETFACL,
    &super::sysadmin::sched::SCHED_OVERVIEW,
    &super::sysadmin::sched::SCHED_CRONTAB_READ,
    &super::sysadmin::sched::SCHED_CRONTAB_WRITE,
    &super::sysadmin::sched::SCHED_CRONTAB_DELETE,
    &super::sysadmin::sched::SCHED_CRON_RUN,
    &super::sysadmin::sched::SCHED_CALENDAR,
    &super::sysadmin::timers::TIMER_RUN,
    &super::sysadmin::timers::TIMER_ENABLE,
    &super::sysadmin::timers::TIMER_DISABLE,
    &super::sysadmin::pkg::PKG_OVERVIEW,
    &super::sysadmin::pkg::PKG_SEARCH,
    &super::sysadmin::pkg::PKG_DETAILS,
    &super::sysadmin::pkg::PKG_REPOS,
    &super::sysadmin::pkg::PKG_HISTORY,
    &super::sysadmin::pkg::PKG_PLAN,
    &super::sysadmin::pkg::PKG_REFRESH,
    &super::sysadmin::pkg::PKG_INSTALL,
    &super::sysadmin::pkg::PKG_UPGRADE,
    &super::sysadmin::pkg::PKG_REMOVE,
    // ── end st5 ──
    // ── st6a: kubernetes ──
    &super::k8s::K8S_OVERVIEW,
    &super::k8s::K8S_LIST,
    &super::k8s::K8S_TOP,
    &super::k8s::K8S_HELM,
    &super::k8s::K8S_DESCRIBE,
    &super::k8s::K8S_MANIFEST,
    &super::k8s::K8S_LOGS,
    &super::k8s::K8S_HISTORY,
    &super::k8s::K8S_SCALE,
    &super::k8s::K8S_RESTART,
    &super::k8s::K8S_UNDO,
    &super::k8s::K8S_DELETE,
    &super::k8s::K8S_SECRET_REVEAL,
    &super::k8s::K8S_EXEC,
    &super::k8s::K8S_PORT_FORWARD,
    &super::k8s::K8S_DIFF,
    &super::k8s::K8S_REPLACE,
    // ── end st6a ──
    // ── st6b: git/db ──
    &super::git::GIT_DISCOVER,
    &super::git::GIT_OVERVIEW,
    &super::git::GIT_LOG,
    &super::git::GIT_DIFF,
    &super::git::GIT_STAGE,
    &super::git::GIT_UNSTAGE,
    &super::git::GIT_DISCARD,
    &super::git::GIT_CLEAN,
    &super::git::GIT_COMMIT,
    &super::git::GIT_FETCH,
    &super::git::GIT_PULL,
    &super::git::GIT_PUSH,
    &super::git::GIT_CHECKOUT,
    &super::git::GIT_BRANCH_CREATE,
    &super::git::GIT_BRANCH_DELETE,
    &super::git::GIT_STASH_PUSH,
    &super::git::GIT_STASH_APPLY,
    &super::git::GIT_STASH_POP,
    &super::git::GIT_STASH_DROP,
    &super::git::ci::CI_PIPELINES,
    &super::git::ci::CI_JOBS,
    &super::git::ci::CI_LOG,
    &super::db::DB_PING,
    &super::db::DB_SCHEMA,
    &super::db::DB_TABLE,
    &super::db::DB_BROWSE,
    &super::db::DB_QUERY,
    &super::db::DB_ACTIVITY,
    &super::db::DB_DIAGNOSTICS,
    &super::db::DB_REDIS_KEYS,
    &super::db::DB_REDIS_KEY,
    &super::db::DB_WRITE,
    &super::db::DB_WRITE_DESTRUCTIVE,
    // ── end st6b ──
];

pub fn all() -> &'static [&'static CommandDef] {
    ALL
}

pub fn find(id: &str) -> Option<&'static CommandDef> {
    all().iter().copied().find(|d| d.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_unique_dotted_and_bounded() {
        let mut seen = std::collections::HashSet::new();
        for d in all() {
            assert!(seen.insert(d.id), "duplicate {}", d.id);
            assert!(
                d.id.contains('.')
                    && d.id
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c == '.' || c == '_')
            );
            assert!(!d.label.is_empty());
            assert!(d.timeout <= Duration::from_secs(600));
            assert!(d.output_limit <= 64 * 1024 * 1024);
            // Reads are never dangerous.
            assert!(d.kind == CommandKind::Action || d.danger == Danger::Safe);
        }
        assert!(find("system.capabilities").is_some());
        assert!(find("rm -rf /").is_none());
    }

    // ── s7d: background polls stay light (ТЗ §29) ──
    #[test]
    fn polls_are_bounded_reads() {
        let polls: Vec<_> = all().iter().filter(|d| d.polled).collect();
        assert!(polls.len() >= 8, "every monitor's command is a poll");
        for d in polls {
            assert_eq!(
                d.kind,
                CommandKind::Read,
                "{} polled but changes the server",
                d.id
            );
            // A poll never waits long: the next one is due.
            assert!(
                d.timeout > Duration::ZERO && d.timeout <= Duration::from_secs(60),
                "{}",
                d.id
            );
            assert!(d.output_limit <= 16 * 1024 * 1024, "{}", d.id);
        }
    }
    // ── end s7d ──
}
