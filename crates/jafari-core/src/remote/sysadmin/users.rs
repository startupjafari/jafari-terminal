//! Users and groups (ТЗ §16): the accounts database, who is logged in, the
//! last logins, and the shadow-utils / BusyBox commands that change them.
//!
//! Reads need no root: `/etc/passwd` and `/etc/group` (through `getent`, so
//! LDAP/SSSD accounts show too) are world-readable. Whether a password is
//! locked comes from `passwd -S -a`, which only root may run — without sudo
//! that column is simply unknown. Password hashes are never read.

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{check_account, has_section, section, sections};
use crate::remote::capabilities::ServerCapabilities;
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script, check_abs_path};
use crate::{CoreError, CoreResult};

pub static USERS_OVERVIEW: CommandDef = CommandDef::read("users.overview", "Пользователи и группы")
    .with_timeout(Duration::from_secs(20))
    .with_limit(8 * 1024 * 1024);
pub static USERS_CREATE: CommandDef =
    CommandDef::action("users.create", "Создание пользователя", Danger::Caution);
pub static USERS_MODIFY: CommandDef =
    CommandDef::action("users.modify", "Изменение пользователя", Danger::Caution);
pub static USERS_PASSWORD: CommandDef = CommandDef::action(
    "users.password",
    "Смена пароля пользователя",
    Danger::Caution,
);
pub static USERS_LOCK: CommandDef = CommandDef::action(
    "users.lock",
    "Блокировка входа пользователя",
    Danger::Caution,
);
pub static USERS_UNLOCK: CommandDef = CommandDef::action(
    "users.unlock",
    "Разблокировка входа пользователя",
    Danger::Caution,
);
pub static USERS_DELETE: CommandDef =
    CommandDef::action("users.delete", "Удаление пользователя", Danger::Destructive);
pub static GROUPS_CREATE: CommandDef =
    CommandDef::action("users.group_create", "Создание группы", Danger::Safe);
pub static GROUPS_DELETE: CommandDef =
    CommandDef::action("users.group_delete", "Удаление группы", Danger::Destructive);
pub static GROUPS_ADD_MEMBER: CommandDef = CommandDef::action(
    "users.group_add_member",
    "Добавление в группу",
    Danger::Caution,
);
pub static GROUPS_REMOVE_MEMBER: CommandDef = CommandDef::action(
    "users.group_remove_member",
    "Исключение из группы",
    Danger::Caution,
);

/// How many last logins are shown.
pub const LAST_LOGINS: usize = 50;

/// The read script: constant text, no runtime values.
pub fn overview_script() -> Script {
    Script::new()
        .raw("echo @@jt:passwd; getent passwd 2>/dev/null || cat /etc/passwd;")
        .raw("echo @@jt:group; getent group 2>/dev/null || cat /etc/group;")
        .raw("echo @@jt:shells; cat /etc/shells 2>/dev/null;")
        .raw(
            "echo @@jt:defs; grep -E '^[[:space:]]*(UID_MIN|UID_MAX|SYS_UID_MAX)[[:space:]]' \
/etc/login.defs 2>/dev/null;",
        )
        .raw("echo @@jt:who; who 2>/dev/null;")
        .raw("echo @@jt:last; last -w -n 50 2>/dev/null || last 2>/dev/null | head -n 50;")
        .raw("echo @@jt:lock; passwd -S -a 2>/dev/null;")
        .raw("echo @@jt:end")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PasswordState {
    /// A usable password is set.
    Set,
    /// Locked (`!` in the shadow file): no password login.
    Locked,
    /// No password at all.
    Empty,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UserAccount {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    /// The primary group's name (unknown GID: none).
    pub group: Option<String>,
    /// GECOS: full name and contact fields.
    pub gecos: String,
    pub home: String,
    pub shell: String,
    /// A system account (UID below `UID_MIN` of login.defs, or `nobody`).
    pub system: bool,
    /// The shell lets the user log in (not `nologin`/`false`).
    pub can_login: bool,
    /// Supplementary groups.
    pub groups: Vec<String>,
    /// Only known when the read ran as root (`passwd -S -a`).
    pub password: Option<PasswordState>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GroupEntry {
    pub name: String,
    pub gid: u32,
    /// Listed members (supplementary).
    pub members: Vec<String>,
    /// Users whose primary group this is.
    pub primary_of: Vec<String>,
    pub system: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LoginSession {
    pub user: String,
    pub tty: String,
    /// Remote host or display, when `who` names one.
    pub from: Option<String>,
    /// Login time as `who` prints it.
    pub since: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LastLogin {
    pub user: String,
    pub tty: String,
    pub from: Option<String>,
    /// `Mon Dec  7 10:00 - 12:00 (02:00)` as `last` prints it.
    pub when: String,
    /// Still logged in.
    pub active: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UsersOverview {
    pub users: Vec<UserAccount>,
    pub groups: Vec<GroupEntry>,
    /// Login shells from `/etc/shells`.
    pub shells: Vec<String>,
    pub sessions: Vec<LoginSession>,
    pub last_logins: Vec<LastLogin>,
    /// `last` printed something (wtmp exists and is readable).
    pub last_available: bool,
    /// The first UID of a regular user (login.defs; 1000 by default).
    pub uid_min: u32,
    /// Password states are known (the read ran as root).
    pub password_known: bool,
    /// The output was cut at the engine's limit.
    pub truncated: bool,
}

fn is_nologin(shell: &str) -> bool {
    shell.ends_with("/nologin") || shell.ends_with("/false") || shell.is_empty()
}

fn parse_passwd(lines: &[&str]) -> Vec<(String, u32, u32, String, String, String)> {
    lines
        .iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.split(':').collect();
            if f.len() < 7 || f[0].is_empty() || f[0].starts_with(['+', '-', '#']) {
                return None;
            }
            Some((
                f[0].to_owned(),
                f[2].parse().ok()?,
                f[3].parse().ok()?,
                f[4].to_owned(),
                f[5].to_owned(),
                f[6..].join(":").trim_end().to_owned(),
            ))
        })
        .collect()
}

fn parse_group(lines: &[&str]) -> Vec<(String, u32, Vec<String>)> {
    lines
        .iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.split(':').collect();
            if f.len() < 4 || f[0].is_empty() || f[0].starts_with(['+', '-', '#']) {
                return None;
            }
            let members = f[3]
                .trim_end()
                .split(',')
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(str::to_owned)
                .collect();
            Some((f[0].to_owned(), f[2].parse().ok()?, members))
        })
        .collect()
}

/// `who`: `alice pts/0 2026-12-08 09:12 (10.0.0.5)`; BusyBox prints a
/// header and an idle column — both handled by taking the host from the
/// parentheses or the last field.
fn parse_who(lines: &[&str]) -> Vec<LoginSession> {
    lines
        .iter()
        .filter_map(|l| {
            let t: Vec<&str> = l.split_whitespace().collect();
            if t.len() < 3 || t[0] == "USER" || t[0] == "NAME" {
                return None;
            }
            let (from, rest_end) = match t.last() {
                Some(h) if h.starts_with('(') && h.ends_with(')') => {
                    let h = h.trim_matches(['(', ')']);
                    ((!h.is_empty()).then(|| h.to_owned()), t.len() - 1)
                }
                _ => (None, t.len()),
            };
            Some(LoginSession {
                user: t[0].to_owned(),
                tty: t[1].to_owned(),
                from,
                since: t[2..rest_end].join(" "),
            })
        })
        .collect()
}

const WEEKDAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/// `last -w`: `alice pts/0 10.0.0.5 Mon Dec  7 10:00 - 12:00 (02:00)`;
/// console logins have no host column. Reboots, shutdowns and the
/// `wtmp begins` trailer are left out.
fn parse_last(lines: &[&str]) -> Vec<LastLogin> {
    lines
        .iter()
        .filter_map(|l| {
            let t: Vec<&str> = l.split_whitespace().collect();
            if t.len() < 4
                || matches!(t[0], "reboot" | "shutdown" | "wtmp" | "btmp" | "wtmpdb")
                || l.starts_with("wtmp begins")
            {
                return None;
            }
            let (from, when_at) = if WEEKDAYS.contains(&t[2]) {
                (None, 2)
            } else {
                (Some(t[2].to_owned()), 3)
            };
            let when = t[when_at..].join(" ");
            Some(LastLogin {
                user: t[0].to_owned(),
                tty: t[1].to_owned(),
                from,
                active: when.contains("still logged in"),
                when,
            })
        })
        .take(LAST_LOGINS)
        .collect()
}

/// `passwd -S -a`: `alice P 2026-12-08 0 99999 7 -1`; newer shadow and
/// Fedora's passwd print `PS`/`LK`/`NP`.
fn parse_locks(lines: &[&str]) -> HashMap<String, PasswordState> {
    lines
        .iter()
        .filter_map(|l| {
            let mut t = l.split_whitespace();
            let name = t.next()?;
            let state = match t.next()? {
                "P" | "PS" => PasswordState::Set,
                "L" | "LK" => PasswordState::Locked,
                "NP" => PasswordState::Empty,
                _ => return None,
            };
            Some((name.to_owned(), state))
        })
        .collect()
}

fn login_defs(lines: &[&str], key: &str) -> Option<u32> {
    lines.iter().find_map(|l| {
        let mut t = l.split_whitespace();
        (t.next()? == key).then_some(())?;
        t.next()?.parse().ok()
    })
}

/// Parses what [`overview_script`] printed.
pub fn parse_overview(output: &str, truncated: bool) -> UsersOverview {
    let s = sections(output);
    let uid_min = login_defs(section(&s, "defs"), "UID_MIN").unwrap_or(1000);
    let uid_max = login_defs(section(&s, "defs"), "UID_MAX").unwrap_or(60000);
    let passwd = parse_passwd(section(&s, "passwd"));
    let group = parse_group(section(&s, "group"));
    let locks = parse_locks(section(&s, "lock"));
    let by_gid: HashMap<u32, &str> = group.iter().map(|(n, g, _)| (*g, n.as_str())).collect();
    let mut supplementary: HashMap<&str, Vec<String>> = HashMap::new();
    for (name, _, members) in &group {
        for m in members {
            supplementary
                .entry(m.as_str())
                .or_default()
                .push(name.clone());
        }
    }
    let system_uid = |uid: u32| uid < uid_min || uid > uid_max;
    let users: Vec<UserAccount> = passwd
        .iter()
        .map(|(name, uid, gid, gecos, home, shell)| UserAccount {
            name: name.clone(),
            uid: *uid,
            gid: *gid,
            group: by_gid.get(gid).map(|g| (*g).to_owned()),
            gecos: gecos.clone(),
            home: home.clone(),
            shell: shell.clone(),
            system: system_uid(*uid),
            can_login: !is_nologin(shell),
            groups: supplementary
                .get(name.as_str())
                .cloned()
                .unwrap_or_default(),
            password: locks.get(name).copied(),
        })
        .collect();
    let mut primary: BTreeMap<u32, Vec<String>> = BTreeMap::new();
    for u in &users {
        primary.entry(u.gid).or_default().push(u.name.clone());
    }
    let groups = group
        .into_iter()
        .map(|(name, gid, members)| GroupEntry {
            system: gid < uid_min || gid > uid_max,
            primary_of: primary.get(&gid).cloned().unwrap_or_default(),
            name,
            gid,
            members,
        })
        .collect();
    let last = section(&s, "last");
    UsersOverview {
        users,
        groups,
        shells: section(&s, "shells")
            .iter()
            .map(|l| l.trim())
            .filter(|l| l.starts_with('/'))
            .map(str::to_owned)
            .collect(),
        sessions: parse_who(section(&s, "who")),
        last_logins: parse_last(last),
        last_available: last.iter().any(|l| !l.trim().is_empty()),
        uid_min,
        password_known: !locks.is_empty(),
        truncated: truncated || !has_section(&s, "end"),
    }
}

// ---- actions -------------------------------------------------------------

/// Which account tools the server has: shadow-utils (`useradd` …) on most
/// distributions, BusyBox applets (`adduser -D` …) on Alpine and embedded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Toolset {
    Shadow,
    Busybox,
}

impl Toolset {
    pub fn of(caps: &ServerCapabilities) -> CoreResult<Self> {
        if caps.has_admin("useradd") {
            Ok(Self::Shadow)
        } else if caps.has_admin("adduser") {
            Ok(Self::Busybox)
        } else {
            Err(CoreError::domain(
                "sysadmin.missing_tool",
                "neither useradd nor adduser is installed",
            ))
        }
    }
}

/// A new account, as the form sends it.
#[derive(Clone, Debug, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct NewUser {
    pub name: String,
    pub uid: Option<u32>,
    /// Primary group (an existing one); none: the tool's default.
    pub primary_group: Option<String>,
    pub groups: Vec<String>,
    pub gecos: String,
    pub home: Option<String>,
    pub shell: Option<String>,
    pub create_home: bool,
    pub system: bool,
}

/// What changes on an existing account (only the fields that are set).
#[derive(Clone, Debug, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct UserChanges {
    pub name: String,
    pub gecos: Option<String>,
    pub shell: Option<String>,
    pub home: Option<String>,
    /// Move the old home's contents to the new one.
    pub move_home: bool,
    pub primary_group: Option<String>,
    pub add_groups: Vec<String>,
    pub remove_groups: Vec<String>,
}

fn check_gecos(v: &str) -> CoreResult<()> {
    if v.contains([':', '\n', '\r', '\0']) || v.len() > 256 {
        return Err(CoreError::invalid(
            "gecos",
            "no ':' or line breaks; at most 256",
        ));
    }
    Ok(())
}

fn check_groups(groups: &[String]) -> CoreResult<()> {
    groups.iter().try_for_each(|g| check_account("group", g))
}

/// `useradd …` / `adduser -D …` (+ `addgroup` for each extra group).
pub fn create_script(tools: Toolset, u: &NewUser) -> CoreResult<Script> {
    check_account("name", &u.name)?;
    check_gecos(&u.gecos)?;
    check_groups(&u.groups)?;
    if let Some(g) = &u.primary_group {
        check_account("primaryGroup", g)?;
    }
    if let Some(h) = &u.home {
        check_abs_path("home", h)?;
    }
    if let Some(sh) = &u.shell {
        check_abs_path("shell", sh)?;
    }
    let script = match tools {
        Toolset::Shadow => {
            let mut c = Cmd::new("useradd");
            if u.system {
                c = c.flag("-r");
            }
            c = c.flag(if u.create_home { "-m" } else { "-M" });
            if let Some(uid) = u.uid {
                c = c.flag("-u").arg(uid.to_string())?;
            }
            if let Some(g) = &u.primary_group {
                c = c.flag("-g").arg(g)?;
            }
            if !u.groups.is_empty() {
                c = c.flag("-G").arg(u.groups.join(","))?;
            }
            if !u.gecos.is_empty() {
                c = c.flag("-c").arg(&u.gecos)?;
            }
            if let Some(h) = &u.home {
                c = c.flag("-d").arg(h)?;
            }
            if let Some(sh) = &u.shell {
                c = c.flag("-s").arg(sh)?;
            }
            Script::new().cmd(c.operand(&u.name)?)
        }
        Toolset::Busybox => {
            // -D: no password yet (set one separately).
            let mut c = Cmd::new("adduser").flag("-D");
            if u.system {
                c = c.flag("-S");
            }
            if !u.create_home {
                c = c.flag("-H");
            }
            if let Some(uid) = u.uid {
                c = c.flag("-u").arg(uid.to_string())?;
            }
            if let Some(g) = &u.primary_group {
                c = c.flag("-G").arg(g)?;
            }
            if !u.gecos.is_empty() {
                c = c.flag("-g").arg(&u.gecos)?;
            }
            if let Some(h) = &u.home {
                c = c.flag("-h").arg(h)?;
            }
            if let Some(sh) = &u.shell {
                c = c.flag("-s").arg(sh)?;
            }
            let mut s = Script::new().cmd(c.operand(&u.name)?);
            for g in &u.groups {
                s = s
                    .raw("&&")
                    .cmd(Cmd::new("addgroup").operand(&u.name)?.operand(g)?);
            }
            s
        }
    };
    Ok(script)
}

/// `usermod …` for the fields, `gpasswd -d` per removed group; BusyBox has
/// no usermod: only group membership can change there.
pub fn modify_script(tools: Toolset, c: &UserChanges, has_gpasswd: bool) -> CoreResult<Script> {
    check_account("name", &c.name)?;
    check_groups(&c.add_groups)?;
    check_groups(&c.remove_groups)?;
    let mut steps: Vec<Cmd> = Vec::new();
    let fields =
        c.gecos.is_some() || c.shell.is_some() || c.home.is_some() || c.primary_group.is_some();
    match tools {
        Toolset::Shadow => {
            if fields || !c.add_groups.is_empty() {
                let mut m = Cmd::new("usermod");
                if let Some(g) = &c.gecos {
                    check_gecos(g)?;
                    m = m.flag("-c").arg(g)?;
                }
                if let Some(sh) = &c.shell {
                    check_abs_path("shell", sh)?;
                    m = m.flag("-s").arg(sh)?;
                }
                if let Some(h) = &c.home {
                    check_abs_path("home", h)?;
                    m = m.flag("-d").arg(h)?;
                    if c.move_home {
                        m = m.flag("-m");
                    }
                }
                if let Some(g) = &c.primary_group {
                    check_account("primaryGroup", g)?;
                    m = m.flag("-g").arg(g)?;
                }
                if !c.add_groups.is_empty() {
                    m = m.flag("-a").flag("-G").arg(c.add_groups.join(","))?;
                }
                steps.push(m.operand(&c.name)?);
            }
            for g in &c.remove_groups {
                if !has_gpasswd {
                    return Err(CoreError::domain(
                        "sysadmin.missing_tool",
                        "gpasswd is not installed",
                    ));
                }
                steps.push(
                    Cmd::new("gpasswd")
                        .flag("-d")
                        .operand(&c.name)?
                        .operand(g)?,
                );
            }
        }
        Toolset::Busybox => {
            if fields {
                return Err(CoreError::domain(
                    "sysadmin.missing_tool",
                    "usermod is not installed (BusyBox): only group membership can change",
                ));
            }
            for g in &c.add_groups {
                steps.push(Cmd::new("addgroup").operand(&c.name)?.operand(g)?);
            }
            for g in &c.remove_groups {
                steps.push(Cmd::new("delgroup").operand(&c.name)?.operand(g)?);
            }
        }
    }
    if steps.is_empty() {
        return Err(CoreError::invalid("changes", "nothing to change"));
    }
    Ok(join(steps))
}

/// Commands run one after another, stopping at the first failure.
fn join(steps: Vec<Cmd>) -> Script {
    let mut s = Script::new();
    for (i, c) in steps.into_iter().enumerate() {
        if i > 0 {
            s = s.raw("&&");
        }
        s = s.cmd(c);
    }
    s
}

/// `chpasswd` with `name:password` on stdin (never on the command line).
pub fn password_script(name: &str) -> CoreResult<Script> {
    check_account("name", name)?;
    Ok(Script::new().raw(super::SKIP_TO_INPUT).raw("chpasswd"))
}

/// The stdin line for [`password_script`].
pub fn password_input(name: &str, password: &str) -> CoreResult<String> {
    check_account("name", name)?;
    if password.is_empty() {
        return Err(CoreError::invalid("password", "is empty"));
    }
    if password.contains(['\n', '\r', '\0']) {
        return Err(CoreError::invalid("password", "contains a line break"));
    }
    Ok(format!("{name}:{password}\n"))
}

pub fn lock_script(tools: Toolset, name: &str, lock: bool) -> CoreResult<Script> {
    check_account("name", name)?;
    let c = match (tools, lock) {
        (Toolset::Shadow, true) => Cmd::new("usermod").flag("-L"),
        (Toolset::Shadow, false) => Cmd::new("usermod").flag("-U"),
        (Toolset::Busybox, true) => Cmd::new("passwd").flag("-l"),
        (Toolset::Busybox, false) => Cmd::new("passwd").flag("-u"),
    };
    Ok(Script::new().cmd(c.operand(name)?))
}

pub fn delete_script(tools: Toolset, name: &str, remove_home: bool) -> CoreResult<Script> {
    check_account("name", name)?;
    if name == "root" {
        return Err(CoreError::invalid("name", "root cannot be deleted here"));
    }
    let c = match tools {
        Toolset::Shadow => {
            let c = Cmd::new("userdel");
            if remove_home { c.flag("-r") } else { c }
        }
        Toolset::Busybox => {
            let c = Cmd::new("deluser");
            if remove_home {
                c.flag("--remove-home")
            } else {
                c
            }
        }
    };
    Ok(Script::new().cmd(c.operand(name)?))
}

pub fn group_create_script(
    tools: Toolset,
    name: &str,
    gid: Option<u32>,
    system: bool,
) -> CoreResult<Script> {
    check_account("name", name)?;
    let mut c = match tools {
        Toolset::Shadow => Cmd::new("groupadd"),
        Toolset::Busybox => Cmd::new("addgroup"),
    };
    if system {
        c = c.flag(if tools == Toolset::Shadow { "-r" } else { "-S" });
    }
    if let Some(g) = gid {
        c = c.flag("-g").arg(g.to_string())?;
    }
    Ok(Script::new().cmd(c.operand(name)?))
}

pub fn group_delete_script(tools: Toolset, name: &str) -> CoreResult<Script> {
    check_account("name", name)?;
    if name == "root" {
        return Err(CoreError::invalid("name", "root cannot be deleted here"));
    }
    let c = match tools {
        Toolset::Shadow => Cmd::new("groupdel"),
        Toolset::Busybox => Cmd::new("delgroup"),
    };
    Ok(Script::new().cmd(c.operand(name)?))
}

/// Adds or removes `user` in `group`: `gpasswd -a/-d`, else `usermod -aG`
/// (add only), BusyBox `addgroup`/`delgroup user group`.
pub fn member_script(
    tools: Toolset,
    has_gpasswd: bool,
    user: &str,
    group: &str,
    add: bool,
) -> CoreResult<Script> {
    check_account("user", user)?;
    check_account("group", group)?;
    let c = match (tools, has_gpasswd, add) {
        (Toolset::Shadow, true, true) => Cmd::new("gpasswd")
            .flag("-a")
            .operand(user)?
            .operand(group)?,
        (Toolset::Shadow, true, false) => Cmd::new("gpasswd")
            .flag("-d")
            .operand(user)?
            .operand(group)?,
        (Toolset::Shadow, false, true) => Cmd::new("usermod")
            .flag("-a")
            .flag("-G")
            .arg(group)?
            .operand(user)?,
        (Toolset::Shadow, false, false) => {
            return Err(CoreError::domain(
                "sysadmin.missing_tool",
                "gpasswd is not installed",
            ));
        }
        (Toolset::Busybox, _, true) => Cmd::new("addgroup").operand(user)?.operand(group)?,
        (Toolset::Busybox, _, false) => Cmd::new("delgroup").operand(user)?.operand(group)?,
    };
    Ok(Script::new().cmd(c))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEBIAN: &str = include_str!("testdata/debian12/users_root.txt");
    const UBUNTU_HOST: &str = include_str!("testdata/ubuntu2404/users_host.txt");
    const ALPINE: &str = include_str!("testdata/alpine320/users_tester.txt");
    const FEDORA: &str = include_str!("testdata/fedora41/users_root.txt");

    #[test]
    fn debian_accounts_groups_and_locks() {
        let o = parse_overview(DEBIAN, false);
        assert!(!o.truncated);
        let root = o.users.iter().find(|u| u.name == "root").unwrap();
        assert_eq!((root.uid, root.gid), (0, 0));
        assert_eq!(root.group.as_deref(), Some("root"));
        assert!(root.system && root.can_login);
        let alice = o.users.iter().find(|u| u.name == "alice").unwrap();
        assert!(!alice.system);
        assert_eq!(alice.gecos, "Alice Liddell,,,");
        assert_eq!(alice.shell, "/bin/bash");
        assert_eq!(alice.groups, ["devs"]);
        let bob = o.users.iter().find(|u| u.name == "bob").unwrap();
        assert_eq!(bob.password, Some(PasswordState::Locked));
        let nobody = o.users.iter().find(|u| u.name == "nobody").unwrap();
        assert!(nobody.system && !nobody.can_login);
        let devs = o.groups.iter().find(|g| g.name == "devs").unwrap();
        assert_eq!(devs.members, ["alice", "bob"]);
        assert!(!devs.system);
        let alice_g = o.groups.iter().find(|g| g.name == "alice").unwrap();
        assert_eq!(alice_g.primary_of, ["alice"]);
        assert_eq!(o.uid_min, 1000);
        assert!(o.password_known);
        // An empty wtmp: only the trailer.
        assert!(o.last_logins.is_empty());
    }

    #[test]
    fn a_real_host_with_sessions_and_reboots() {
        let o = parse_overview(UBUNTU_HOST, false);
        assert!(!o.users.is_empty());
        assert!(o.shells.contains(&"/bin/bash".to_owned()));
        // Reboot lines are not logins.
        assert!(o.last_logins.iter().all(|l| l.user != "reboot"));
        assert!(o.last_available);
        // Not root: password states unknown.
        assert!(!o.password_known);
        assert!(o.users.iter().all(|u| u.password.is_none()));
    }

    #[test]
    fn busybox_server_as_a_regular_user() {
        let o = parse_overview(ALPINE, false);
        let tester = o.users.iter().find(|u| u.name == "tester").unwrap();
        assert_eq!(tester.uid, 1000);
        assert!(!tester.system);
        // No login.defs on Alpine: the default boundary.
        assert_eq!(o.uid_min, 1000);
        assert!(!o.password_known);
    }

    #[test]
    fn fedora_accounts() {
        let o = parse_overview(FEDORA, false);
        assert!(o.users.iter().any(|u| u.name == "alice"));
        assert!(o.groups.iter().any(|g| g.name == "wheel"));
    }

    #[test]
    fn who_and_last_lines() {
        let w = parse_who(&[
            "alice    pts/0        2026-12-08 09:12 (10.0.0.5)",
            "root     tty1         2026-12-08 08:00",
            "USER       TTY      IDLE      TIME            HOST",
        ]);
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].from.as_deref(), Some("10.0.0.5"));
        assert_eq!(w[0].since, "2026-12-08 09:12");
        assert_eq!(w[1].from, None);
        let l = parse_last(&[
            "alice    pts/0        10.0.0.5         Mon Dec  7 10:00 - 12:00  (02:00)",
            "root     tty1                          Mon Dec  7 09:00   still logged in",
            "reboot   system boot  6.8.0 Mon Dec  7 08:59   still running",
            "",
            "wtmp begins Mon Dec  7 12:55:19 2026",
        ]);
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].from.as_deref(), Some("10.0.0.5"));
        assert!(!l[0].active);
        assert_eq!(l[1].from, None);
        assert!(l[1].active);
    }

    #[test]
    fn odd_and_broken_lines_are_skipped() {
        let o = parse_overview(
            "@@jt:passwd\n+::::::\nbad\nx:x:notanumber:1::/:/bin/sh\nok:x:5:5::/:/bin/sh\n@@jt:group\n@@jt:end\n",
            false,
        );
        assert_eq!(o.users.len(), 1);
        assert_eq!(o.users[0].group, None);
        // Cut off before the end marker.
        assert!(parse_overview("@@jt:passwd\nroot:x:0:0::/root:/bin/sh\n", false).truncated);
        assert!(parse_overview("", false).users.is_empty());
    }

    fn new_user() -> NewUser {
        NewUser {
            name: "bob".into(),
            groups: vec!["devs".into(), "docker".into()],
            gecos: "Bob O'Neil".into(),
            shell: Some("/bin/bash".into()),
            create_home: true,
            ..Default::default()
        }
    }

    #[test]
    fn create_commands_for_both_toolsets() {
        assert_eq!(
            create_script(Toolset::Shadow, &new_user()).unwrap().body(),
            r"useradd -m -G devs,docker -c 'Bob O'\''Neil' -s /bin/bash bob"
        );
        assert_eq!(
            create_script(Toolset::Busybox, &new_user()).unwrap().body(),
            r"adduser -D -g 'Bob O'\''Neil' -s /bin/bash bob && addgroup bob devs && addgroup bob docker"
        );
        let mut bad = new_user();
        bad.name = "-o".into();
        assert!(create_script(Toolset::Shadow, &bad).is_err());
        let mut bad = new_user();
        bad.gecos = "a:b".into();
        assert!(create_script(Toolset::Shadow, &bad).is_err());
        let mut bad = new_user();
        bad.groups = vec!["$(reboot)".into()];
        assert!(create_script(Toolset::Shadow, &bad).is_err());
        let mut bad = new_user();
        bad.shell = Some("bash".into());
        assert!(create_script(Toolset::Shadow, &bad).is_err());
    }

    #[test]
    fn modify_lock_delete_and_groups() {
        let c = UserChanges {
            name: "bob".into(),
            shell: Some("/usr/sbin/nologin".into()),
            add_groups: vec!["devs".into()],
            remove_groups: vec!["docker".into()],
            ..Default::default()
        };
        assert_eq!(
            modify_script(Toolset::Shadow, &c, true).unwrap().body(),
            "usermod -s /usr/sbin/nologin -a -G devs bob && gpasswd -d bob docker"
        );
        assert!(modify_script(Toolset::Shadow, &c, false).is_err());
        assert!(modify_script(Toolset::Busybox, &c, false).is_err());
        let groups_only = UserChanges {
            name: "bob".into(),
            add_groups: vec!["devs".into()],
            remove_groups: vec!["docker".into()],
            ..Default::default()
        };
        assert_eq!(
            modify_script(Toolset::Busybox, &groups_only, false)
                .unwrap()
                .body(),
            "addgroup bob devs && delgroup bob docker"
        );
        assert!(
            modify_script(
                Toolset::Shadow,
                &UserChanges {
                    name: "bob".into(),
                    ..Default::default()
                },
                true
            )
            .is_err()
        );
        assert_eq!(
            lock_script(Toolset::Shadow, "bob", true).unwrap().body(),
            "usermod -L bob"
        );
        assert_eq!(
            lock_script(Toolset::Busybox, "bob", false).unwrap().body(),
            "passwd -u bob"
        );
        assert_eq!(
            delete_script(Toolset::Shadow, "bob", true).unwrap().body(),
            "userdel -r bob"
        );
        assert_eq!(
            delete_script(Toolset::Busybox, "bob", true).unwrap().body(),
            "deluser --remove-home bob"
        );
        assert!(delete_script(Toolset::Shadow, "root", false).is_err());
        assert_eq!(
            group_create_script(Toolset::Shadow, "devs", Some(2000), true)
                .unwrap()
                .body(),
            "groupadd -r -g 2000 devs"
        );
        assert_eq!(
            group_delete_script(Toolset::Busybox, "devs")
                .unwrap()
                .body(),
            "delgroup devs"
        );
        assert_eq!(
            member_script(Toolset::Shadow, false, "bob", "devs", true)
                .unwrap()
                .body(),
            "usermod -a -G devs bob"
        );
        assert_eq!(
            member_script(Toolset::Shadow, true, "bob", "devs", false)
                .unwrap()
                .body(),
            "gpasswd -d bob devs"
        );
    }

    #[test]
    fn passwords_go_to_stdin_only() {
        let s = password_script("bob").unwrap().body();
        assert!(s.ends_with("chpasswd"));
        assert!(!s.contains("hunter2"));
        assert_eq!(password_input("bob", "a:b c").unwrap(), "bob:a:b c\n");
        assert!(password_input("bob", "").is_err());
        assert!(password_input("bob", "x\nroot:y").is_err());
        assert!(password_input("a b", "x").is_err());
    }
}
