//! The Core methods of the sysadmin modules (the IPC surface, ADR-0027):
//! each validates its typed input, builds the script next to its parser,
//! runs it through the [`RemoteEngine`](crate::remote::RemoteEngine) and
//! returns a typed result. Nothing here takes a command line.

use std::sync::Arc;

use serde::Deserialize;
use ts_rs::TS;

use super::cron::{self, CronCheck, CronEdit};
use super::keys::{self, AuthorizedKeys};
use super::perms::{self, AclEntry, PathPermissions};
use super::pkg::{
    self, PackageDetails, PackageHistory, PackageOverview, PackagePlan, PlanKind, Repository,
    SearchHit,
};
use super::sched::{self, CalendarRuns, CronSource, SchedulerOverview};
use super::timers;
use super::users::{self, NewUser, Toolset, UserChanges, UsersOverview};
use super::{SudoChoice, check_account, checksum, failure, ok, with_input};
use crate::remote::capabilities::{PackageManager, ServerCapabilities};
use crate::remote::registry::CommandDef;
use crate::remote::shell::{Cmd, Script, check_abs_path};
use crate::remote::{CommandOutput, RunOptions};
use crate::{Core, CoreError, CoreResult};

/// A change to accounts and groups.
#[derive(Clone, Deserialize, TS)]
#[serde(tag = "op", rename_all = "camelCase")]
#[ts(export)]
pub enum UserAction {
    Create(NewUser),
    Modify(UserChanges),
    /// The password goes to `chpasswd` on stdin; never logged.
    #[serde(rename_all = "camelCase")]
    Password {
        name: String,
        password: String,
    },
    #[serde(rename_all = "camelCase")]
    Lock {
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    Unlock {
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    Delete {
        name: String,
        remove_home: bool,
    },
    #[serde(rename_all = "camelCase")]
    GroupCreate {
        name: String,
        gid: Option<u32>,
        system: bool,
    },
    #[serde(rename_all = "camelCase")]
    GroupDelete {
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    GroupMember {
        user: String,
        group: String,
        add: bool,
    },
}

impl std::fmt::Debug for UserAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Password { name, .. } => f
                .debug_struct("Password")
                .field("name", name)
                .field("password", &"***")
                .finish(),
            Self::Create(u) => f.debug_tuple("Create").field(&u.name).finish(),
            Self::Modify(c) => f.debug_tuple("Modify").field(&c.name).finish(),
            Self::Lock { name } | Self::Unlock { name } | Self::GroupDelete { name } => {
                f.debug_tuple("Account").field(name).finish()
            }
            Self::Delete { name, .. } | Self::GroupCreate { name, .. } => {
                f.debug_tuple("Account").field(name).finish()
            }
            Self::GroupMember { user, group, add } => f
                .debug_struct("GroupMember")
                .field("user", user)
                .field("group", group)
                .field("add", add)
                .finish(),
        }
    }
}

/// An authorized_keys change.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct KeyChange {
    pub user: String,
    pub home: String,
    /// A public key line to append …
    pub add: Option<String>,
    /// … or the exact line to remove.
    pub remove: Option<String>,
}

/// A permissions change on one path.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(tag = "op", rename_all = "camelCase")]
#[ts(export)]
pub enum PermChange {
    #[serde(rename_all = "camelCase")]
    Chmod {
        path: String,
        mode: u32,
        recursive: bool,
    },
    #[serde(rename_all = "camelCase")]
    Chown {
        path: String,
        owner: Option<String>,
        group: Option<String>,
        recursive: bool,
    },
    #[serde(rename_all = "camelCase")]
    Acl {
        path: String,
        entries: Vec<AclEntry>,
    },
}

/// Which job to run by hand: where it is, and what the UI saw.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CronRunTarget {
    pub source: CronSource,
    /// The table's checksum (empty for periodic directories).
    pub checksum: String,
    pub line: u32,
    /// The command the UI shows: refused if the job changed meanwhile.
    pub command: String,
}

#[derive(Clone, Copy, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TimerAction {
    /// Start the timer's service now (`unit` is the `.service`).
    Run,
    Enable,
    Disable,
}

fn sudo_on(s: &SudoChoice) -> bool {
    s.is_sudo()
}

fn toolset(caps: &ServerCapabilities) -> CoreResult<Toolset> {
    Toolset::of(caps)
}

fn manager(caps: &ServerCapabilities) -> CoreResult<PackageManager> {
    caps.package_manager.ok_or_else(|| {
        CoreError::domain(
            "sysadmin.missing_tool",
            "no supported package manager (apt, dnf, yum, pacman, apk, zypper)",
        )
    })
}

/// The account the commands run as: root with sudo, else the login user.
fn effective_user(caps: &ServerCapabilities, sudo: &SudoChoice) -> String {
    if sudo_on(sudo) {
        "root".into()
    } else {
        caps.user.clone()
    }
}

impl Core {
    async fn sa_caps(&self, session_id: &str) -> CoreResult<Arc<ServerCapabilities>> {
        self.remote()
            .capabilities(self.sessions(), session_id, false)
            .await
    }

    async fn sa_run(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        opts: RunOptions,
    ) -> CoreResult<CommandOutput> {
        self.remote()
            .run(self.sessions(), session_id, def, script, opts)
            .await
    }

    // ---- users (ТЗ §16) ----------------------------------------------------------

    pub async fn users_overview(
        &self,
        session_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<UsersOverview> {
        let out = self
            .sa_run(
                session_id,
                &users::USERS_OVERVIEW,
                users::overview_script(),
                sudo.options(false)?,
            )
            .await?;
        if !out.success() && out.stdout.trim().is_empty() {
            return Err(failure(&out));
        }
        Ok(users::parse_overview(&out.stdout, out.truncated))
    }

    pub async fn users_action(
        &self,
        session_id: &str,
        action: UserAction,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        let caps = self.sa_caps(session_id).await?;
        let tools = toolset(&caps)?;
        let gpasswd = caps.has_admin("gpasswd");
        let mut opts = sudo.options(confirmed)?;
        let (def, script): (&'static CommandDef, Script) = match &action {
            UserAction::Create(u) => (&users::USERS_CREATE, users::create_script(tools, u)?),
            UserAction::Modify(c) => (
                &users::USERS_MODIFY,
                users::modify_script(tools, c, gpasswd)?,
            ),
            UserAction::Password { name, password } => {
                if !caps.has_admin("chpasswd") {
                    return Err(CoreError::domain(
                        "sysadmin.missing_tool",
                        "chpasswd is not installed",
                    ));
                }
                opts = with_input(opts, users::password_input(name, password)?);
                (&users::USERS_PASSWORD, users::password_script(name)?)
            }
            UserAction::Lock { name } => {
                (&users::USERS_LOCK, users::lock_script(tools, name, true)?)
            }
            UserAction::Unlock { name } => (
                &users::USERS_UNLOCK,
                users::lock_script(tools, name, false)?,
            ),
            UserAction::Delete { name, remove_home } => (
                &users::USERS_DELETE,
                users::delete_script(tools, name, *remove_home)?,
            ),
            UserAction::GroupCreate { name, gid, system } => (
                &users::GROUPS_CREATE,
                users::group_create_script(tools, name, *gid, *system)?,
            ),
            UserAction::GroupDelete { name } => (
                &users::GROUPS_DELETE,
                users::group_delete_script(tools, name)?,
            ),
            UserAction::GroupMember { user, group, add } => (
                if *add {
                    &users::GROUPS_ADD_MEMBER
                } else {
                    &users::GROUPS_REMOVE_MEMBER
                },
                users::member_script(tools, gpasswd, user, group, *add)?,
            ),
        };
        ok(self.sa_run(session_id, def, script, opts).await?).map(|_| ())
    }

    pub async fn users_keys(
        &self,
        session_id: &str,
        home: &str,
        sudo: SudoChoice,
    ) -> CoreResult<AuthorizedKeys> {
        let out = ok(self
            .sa_run(
                session_id,
                &keys::KEYS_READ,
                keys::read_script(home)?,
                sudo.options(false)?,
            )
            .await?)?;
        keys::parse(home, &out.stdout)
    }

    pub async fn users_keys_change(
        &self,
        session_id: &str,
        change: KeyChange,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        let (def, script) = match (&change.add, &change.remove) {
            (Some(k), None) => (
                &keys::KEYS_ADD,
                keys::add_script(&change.user, &change.home, k)?,
            ),
            (None, Some(line)) => (&keys::KEYS_REMOVE, keys::remove_script(&change.home, line)?),
            _ => return Err(CoreError::invalid("change", "either add or remove one key")),
        };
        let out = self
            .sa_run(session_id, def, script, sudo.options(confirmed)?)
            .await?;
        if out.exit_code == Some(3) {
            return Err(CoreError::Conflict("this key is already there".into()));
        }
        ok(out).map(|_| ())
    }

    pub async fn perms_read(
        &self,
        session_id: &str,
        path: &str,
        sudo: SudoChoice,
    ) -> CoreResult<PathPermissions> {
        let out = ok(self
            .sa_run(
                session_id,
                &perms::PERMS_READ,
                perms::read_script(path)?,
                sudo.options(false)?,
            )
            .await?)?;
        perms::parse(path, &out.stdout)
    }

    pub async fn perms_change(
        &self,
        session_id: &str,
        change: PermChange,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        let (def, script) = match &change {
            PermChange::Chmod {
                path,
                mode,
                recursive,
            } => (
                &perms::PERMS_CHMOD,
                perms::chmod_script(path, *mode, *recursive)?,
            ),
            PermChange::Chown {
                path,
                owner,
                group,
                recursive,
            } => (
                &perms::PERMS_CHOWN,
                perms::chown_script(path, owner.as_deref(), group.as_deref(), *recursive)?,
            ),
            PermChange::Acl { path, entries } => {
                let caps = self.sa_caps(session_id).await?;
                if !caps.has_admin("setfacl") {
                    return Err(CoreError::domain(
                        "sysadmin.missing_tool",
                        "setfacl is not installed (the acl package)",
                    ));
                }
                (&perms::PERMS_SETFACL, perms::setfacl_script(path, entries)?)
            }
        };
        ok(self
            .sa_run(session_id, def, script, sudo.options(confirmed)?)
            .await?)
        .map(|_| ())
    }

    // ---- scheduler (ТЗ §17) -------------------------------------------------------

    pub async fn sched_overview(
        &self,
        session_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<SchedulerOverview> {
        let out = self
            .sa_run(
                session_id,
                &sched::SCHED_OVERVIEW,
                sched::overview_script(),
                sudo.options(false)?,
            )
            .await?;
        if out.stdout.trim().is_empty() {
            return Err(failure(&out));
        }
        Ok(sched::parse_overview(&out.stdout, out.truncated))
    }

    /// The cron builder's check: valid or why not, and the next runs in the
    /// server's offset (no server round trip).
    pub fn cron_check(expr: &str, now_ms: i64, offset_minutes: i32) -> CronCheck {
        cron::check(expr, now_ms, offset_minutes.clamp(-14 * 60, 14 * 60), 10)
    }

    /// `-u owner` when needed: always with sudo (root edits anyone's); the
    /// login user's own crontab without; someone else's without sudo is
    /// refused up front.
    async fn crontab_owner(
        &self,
        session_id: &str,
        owner: &str,
        sudo: &SudoChoice,
    ) -> CoreResult<Option<String>> {
        check_account("owner", owner)?;
        if sudo_on(sudo) {
            return Ok(Some(owner.to_owned()));
        }
        let caps = self.sa_caps(session_id).await?;
        if caps.user == owner {
            Ok(None)
        } else {
            Err(CoreError::domain(
                "sysadmin.permission_denied",
                "another user's crontab needs sudo",
            ))
        }
    }

    async fn crontab_text(
        &self,
        session_id: &str,
        owner: Option<&str>,
        sudo: SudoChoice,
    ) -> CoreResult<String> {
        let out = self
            .sa_run(
                session_id,
                &sched::SCHED_CRONTAB_READ,
                sched::crontab_read_script(owner)?,
                sudo.options(false)?,
            )
            .await?;
        sched::parse_crontab_read(&out.stdout)
    }

    pub async fn sched_cron_edit(
        &self,
        session_id: &str,
        owner: &str,
        expected: &str,
        edit: CronEdit,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        let flag = self.crontab_owner(session_id, owner, &sudo).await?;
        let text = self
            .crontab_text(session_id, flag.as_deref(), sudo.clone())
            .await?;
        let (new_text, summary) = cron::apply(&text, expected, &edit)?;
        let def = if matches!(edit, CronEdit::Delete { .. }) {
            &sched::SCHED_CRONTAB_DELETE
        } else {
            &sched::SCHED_CRONTAB_WRITE
        };
        let opts = with_input(sudo.options(confirmed)?, new_text);
        ok(self
            .sa_run(
                session_id,
                def,
                sched::crontab_write_script(flag.as_deref(), &summary)?,
                opts,
            )
            .await?)
        .map(|_| ())
    }

    pub async fn sched_cron_run(
        &self,
        session_id: &str,
        target: CronRunTarget,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<CommandOutput> {
        let caps = self.sa_caps(session_id).await?;
        let me = effective_user(&caps, &sudo);
        let stale = || CoreError::Conflict("the job changed on the server; reload".into());
        let (user, script) = match &target.source {
            CronSource::User { owner } => {
                let flag = self.crontab_owner(session_id, owner, &sudo).await?;
                let text = self
                    .crontab_text(session_id, flag.as_deref(), sudo.clone())
                    .await?;
                let norm = cron::normalize(&text);
                if checksum(&norm) != target.checksum {
                    return Err(stale());
                }
                let e = cron::parse_entries(&norm, owner, false, 0, 0)
                    .into_iter()
                    .find(|e| e.line == target.line && e.command == target.command)
                    .ok_or_else(stale)?;
                (e.user, None::<Script>)
            }
            CronSource::System { path } => {
                check_abs_path("path", path)?;
                if path != "/etc/crontab" && !path.starts_with("/etc/cron.d/") {
                    return Err(CoreError::invalid("path", "not a system crontab"));
                }
                let out = ok(self
                    .sa_run(
                        session_id,
                        &sched::SCHED_CRONTAB_READ,
                        Script::new().cmd(Cmd::new("cat").flag("--").operand(path)?),
                        sudo.clone().options(false)?,
                    )
                    .await?)?;
                let norm = cron::normalize(&out.stdout);
                if checksum(&norm) != target.checksum {
                    return Err(stale());
                }
                let e = cron::parse_entries(&norm, "root", true, 0, 0)
                    .into_iter()
                    .find(|e| e.line == target.line && e.command == target.command)
                    .ok_or_else(stale)?;
                (e.user, None)
            }
            CronSource::Periodic { path } => {
                check_abs_path("path", path)?;
                let dir = path.trim_end_matches('/');
                let script_path = target
                    .command
                    .strip_prefix(dir)
                    .and_then(|r| r.strip_prefix('/'))
                    .filter(|name| !name.is_empty() && !name.contains('/'))
                    .ok_or_else(|| {
                        CoreError::invalid("command", "not a script of that directory")
                    })?;
                let _ = script_path;
                check_abs_path("command", &target.command)?;
                // `sh -c 'exec "$0"' <script>`: the path is never shell text.
                let s = Script::new().cmd(
                    Cmd::new("sh")
                        .flag("-c")
                        .flag("'exec \"$0\"'")
                        .operand(&target.command)?,
                );
                ("root".to_owned(), Some(s))
            }
        };
        if user != me && !sudo_on(&sudo) {
            return Err(CoreError::domain(
                "sysadmin.permission_denied",
                "running a job as another user needs sudo",
            ));
        }
        let script = match script {
            Some(s) => s,
            None => sched::run_script(&target.command, (user != me).then_some(user.as_str()))?,
        };
        self.sa_run(
            session_id,
            &sched::SCHED_CRON_RUN,
            script,
            sudo.options(confirmed)?,
        )
        .await
    }

    pub async fn sched_timer_action(
        &self,
        session_id: &str,
        unit: &str,
        action: TimerAction,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        let (def, suffix) = match action {
            TimerAction::Run => (&timers::TIMER_RUN, ".service"),
            TimerAction::Enable => (&timers::TIMER_ENABLE, ".timer"),
            TimerAction::Disable => (&timers::TIMER_DISABLE, ".timer"),
        };
        if !unit.ends_with(suffix) {
            return Err(CoreError::invalid(
                "unit",
                format!("must end with {suffix}"),
            ));
        }
        ok(self
            .sa_run(
                session_id,
                def,
                timers::action_script(def, unit)?,
                sudo.options(confirmed)?,
            )
            .await?)
        .map(|_| ())
    }

    pub async fn sched_calendar(
        &self,
        session_id: &str,
        expressions: Vec<String>,
    ) -> CoreResult<Vec<CalendarRuns>> {
        let out = ok(self
            .sa_run(
                session_id,
                &sched::SCHED_CALENDAR,
                sched::calendar_script(&expressions)?,
                RunOptions::default(),
            )
            .await?)?;
        Ok(sched::parse_calendar(&out.stdout, &expressions))
    }

    // ---- packages (ТЗ §18) --------------------------------------------------------

    async fn pkg_manager(&self, session_id: &str) -> CoreResult<PackageManager> {
        manager(&*self.sa_caps(session_id).await?)
    }

    pub async fn pkg_overview(
        &self,
        session_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<PackageOverview> {
        let pm = self.pkg_manager(session_id).await?;
        let out = self
            .sa_run(
                session_id,
                &pkg::PKG_OVERVIEW,
                pkg::overview_script(pm),
                sudo.options(false)?,
            )
            .await?;
        if out.stdout.trim().is_empty() {
            return Err(failure(&out));
        }
        Ok(pkg::parse_overview(pm, &out.stdout, out.truncated))
    }

    pub async fn pkg_search(
        &self,
        session_id: &str,
        query: &str,
        sudo: SudoChoice,
    ) -> CoreResult<Vec<SearchHit>> {
        let pm = self.pkg_manager(session_id).await?;
        let out = self
            .sa_run(
                session_id,
                &pkg::PKG_SEARCH,
                pkg::search_script(pm, query)?,
                sudo.options(false)?,
            )
            .await?;
        pkg::parse_search(pm, &out.stdout)
    }

    pub async fn pkg_details(
        &self,
        session_id: &str,
        name: &str,
        sudo: SudoChoice,
    ) -> CoreResult<PackageDetails> {
        let pm = self.pkg_manager(session_id).await?;
        let out = self
            .sa_run(
                session_id,
                &pkg::PKG_DETAILS,
                pkg::details_script(pm, name)?,
                sudo.options(false)?,
            )
            .await?;
        pkg::parse_details(pm, name, &out.stdout)
    }

    pub async fn pkg_repos(
        &self,
        session_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<Vec<Repository>> {
        let pm = self.pkg_manager(session_id).await?;
        let out = self
            .sa_run(
                session_id,
                &pkg::PKG_REPOS,
                pkg::repos_script(pm),
                sudo.options(false)?,
            )
            .await?;
        Ok(pkg::parse_repos(pm, &out.stdout))
    }

    pub async fn pkg_history(
        &self,
        session_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<PackageHistory> {
        let pm = self.pkg_manager(session_id).await?;
        let out = self
            .sa_run(
                session_id,
                &pkg::PKG_HISTORY,
                pkg::history_script(pm),
                sudo.options(false)?,
            )
            .await?;
        pkg::parse_history(pm, &out.stdout)
    }

    pub async fn pkg_plan(
        &self,
        session_id: &str,
        kind: PlanKind,
        packages: Vec<String>,
        sudo: SudoChoice,
    ) -> CoreResult<PackagePlan> {
        let pm = self.pkg_manager(session_id).await?;
        let out = self
            .sa_run(
                session_id,
                &pkg::PKG_PLAN,
                pkg::plan_script(pm, kind, &packages)?,
                sudo.options(false)?,
            )
            .await?;
        Ok(pkg::parse_plan(pm, kind, &packages, &out.stdout))
    }

    pub async fn pkg_change(
        &self,
        session_id: &str,
        kind: PlanKind,
        packages: Vec<String>,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<CommandOutput> {
        let pm = self.pkg_manager(session_id).await?;
        ok(self
            .sa_run(
                session_id,
                pkg::def_for(kind),
                pkg::change_script(pm, kind, &packages)?,
                sudo.options(confirmed)?,
            )
            .await?)
    }

    pub async fn pkg_refresh(
        &self,
        session_id: &str,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<CommandOutput> {
        let pm = self.pkg_manager(session_id).await?;
        ok(self
            .sa_run(
                session_id,
                &pkg::PKG_REFRESH,
                pkg::refresh_script(pm)?,
                sudo.options(confirmed)?,
            )
            .await?)
    }
}
