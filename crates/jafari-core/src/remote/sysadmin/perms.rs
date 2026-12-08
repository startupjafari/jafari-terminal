//! File permissions and POSIX ACLs (ТЗ §16: «Управление правами файлов и
//! директорий», «Визуальное редактирование ACL»): `stat` for the mode and
//! owner, `getfacl`/`setfacl` for the ACL, `chmod`/`chown` for changes. Root
//! only when the user asks for sudo (someone else's file).

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{section, sections};
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script, check_abs_path};
use crate::{CoreError, CoreResult};

pub static PERMS_READ: CommandDef = CommandDef::read("users.perms", "Права доступа к файлу")
    .with_timeout(Duration::from_secs(15))
    .with_limit(256 * 1024);
pub static PERMS_CHMOD: CommandDef =
    CommandDef::action("users.chmod", "Изменение прав доступа", Danger::Caution)
        .with_timeout(Duration::from_secs(300));
pub static PERMS_CHOWN: CommandDef =
    CommandDef::action("users.chown", "Смена владельца", Danger::Caution)
        .with_timeout(Duration::from_secs(300));
pub static PERMS_SETFACL: CommandDef =
    CommandDef::action("users.acl_set", "Изменение ACL", Danger::Caution);

pub fn read_script(path: &str) -> CoreResult<Script> {
    check_abs_path("path", path)?;
    Ok(Script::new()
        .cmd(Cmd::new("set").flag("--").arg(path)?)
        .raw(";")
        .raw("echo @@jt:stat; stat -L -c '%a|%A|%u|%g|%U|%G|%F' -- \"$1\" || exit 1;")
        .raw("echo @@jt:acl; if command -v getfacl >/dev/null 2>&1; then getfacl -p -- \"$1\" 2>/dev/null; else echo @@jt:noacl; fi;")
        .raw("echo @@jt:end"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum AclTag {
    /// `user::` (owner) or `user:<name>:`.
    User,
    /// `group::` (owning group) or `group:<name>:`.
    Group,
    Mask,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AclEntry {
    /// A default entry (inherited by new files in a directory).
    pub default: bool,
    pub tag: AclTag,
    /// User or group name (or numeric id); none for the owner, owning
    /// group, mask and other.
    pub qualifier: Option<String>,
    pub read: bool,
    pub write: bool,
    pub execute: bool,
    /// What the mask leaves of it (`#effective:r--`), when it differs.
    pub effective: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PathPermissions {
    pub path: String,
    /// Mode bits with setuid/setgid/sticky (`0o2775` → 1533).
    pub mode: u32,
    /// `drwxrwsr-x`.
    pub mode_text: String,
    pub uid: u32,
    pub gid: u32,
    pub owner: String,
    pub group: String,
    /// `directory`, `regular file` … as `stat` names it.
    pub kind: String,
    pub is_dir: bool,
    /// `getfacl` is installed (the `acl` package).
    pub acl_tools: bool,
    /// Every ACL entry, base entries included.
    pub acl: Vec<AclEntry>,
    /// Extended entries beyond owner/group/other exist.
    pub has_extended_acl: bool,
}

fn rwx(p: &str) -> Option<(bool, bool, bool)> {
    let b = p.as_bytes();
    if b.len() != 3 {
        return None;
    }
    Some((b[0] == b'r', b[1] == b'w', b[2] == b'x' || b[2] == b'X'))
}

/// One `getfacl` line: `default:user:bob:r-x\t#effective:r--`.
fn parse_acl_line(line: &str) -> Option<AclEntry> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let (spec, effective) = match line.split_once('#') {
        Some((s, e)) => (
            s.trim(),
            e.trim().strip_prefix("effective:").map(str::to_owned),
        ),
        None => (line, None),
    };
    let (default, spec) = match spec.strip_prefix("default:") {
        Some(rest) => (true, rest),
        None => (false, spec),
    };
    let mut parts = spec.splitn(3, ':');
    let tag = match parts.next()? {
        "user" | "u" => AclTag::User,
        "group" | "g" => AclTag::Group,
        "mask" | "m" => AclTag::Mask,
        "other" | "o" => AclTag::Other,
        _ => return None,
    };
    let qualifier = parts.next()?;
    let (read, write, execute) = rwx(parts.next()?)?;
    Some(AclEntry {
        default,
        tag,
        qualifier: (!qualifier.is_empty()).then(|| qualifier.to_owned()),
        read,
        write,
        execute,
        effective,
    })
}

/// Parses what [`read_script`] printed.
pub fn parse(path: &str, output: &str) -> CoreResult<PathPermissions> {
    let s = sections(output);
    let stat = section(&s, "stat")
        .first()
        .ok_or_else(|| CoreError::domain("sysadmin.failed", "stat printed nothing"))?;
    let f: Vec<&str> = stat.splitn(7, '|').collect();
    if f.len() < 7 {
        return Err(CoreError::domain(
            "sysadmin.failed",
            format!("unexpected stat output: {stat}"),
        ));
    }
    let bad = || CoreError::domain("sysadmin.failed", format!("unexpected stat output: {stat}"));
    let acl_lines = section(&s, "acl");
    let acl_tools = !acl_lines.iter().any(|l| l.trim() == "@@jt:noacl")
        && !s.iter().any(|(n, _)| *n == "noacl");
    let acl: Vec<AclEntry> = acl_lines.iter().filter_map(|l| parse_acl_line(l)).collect();
    let has_extended_acl = acl
        .iter()
        .any(|e| e.default || e.qualifier.is_some() || e.tag == AclTag::Mask);
    let kind = f[6].trim().to_owned();
    Ok(PathPermissions {
        path: path.to_owned(),
        mode: u32::from_str_radix(f[0].trim(), 8).map_err(|_| bad())?,
        mode_text: f[1].to_owned(),
        uid: f[2].parse().map_err(|_| bad())?,
        gid: f[3].parse().map_err(|_| bad())?,
        owner: f[4].to_owned(),
        group: f[5].to_owned(),
        is_dir: kind == "directory",
        kind,
        acl_tools,
        acl,
        has_extended_acl,
    })
}

// ---- changes -------------------------------------------------------------

/// `chmod [-R] <octal> -- <path>`.
pub fn chmod_script(path: &str, mode: u32, recursive: bool) -> CoreResult<Script> {
    check_abs_path("path", path)?;
    if mode > 0o7777 {
        return Err(CoreError::invalid("mode", "beyond 7777"));
    }
    let mut c = Cmd::new("chmod");
    if recursive {
        c = c.flag("-R");
    }
    let c = c.arg(format!("{mode:04o}"))?.flag("--").operand(path)?;
    Ok(Script::new().cmd(c))
}

/// A user or group for chown: a name or a numeric id.
fn check_owner(field: &str, v: &str) -> CoreResult<()> {
    if !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()) && v.len() <= 10 {
        return Ok(());
    }
    super::check_account(field, v)
}

/// `chown [-R] <owner>[:<group>] -- <path>` (`:<group>` alone changes the
/// group only).
pub fn chown_script(
    path: &str,
    owner: Option<&str>,
    group: Option<&str>,
    recursive: bool,
) -> CoreResult<Script> {
    check_abs_path("path", path)?;
    let spec = match (owner, group) {
        (Some(o), Some(g)) => {
            check_owner("owner", o)?;
            check_owner("group", g)?;
            format!("{o}:{g}")
        }
        (Some(o), None) => {
            check_owner("owner", o)?;
            o.to_owned()
        }
        (None, Some(g)) => {
            check_owner("group", g)?;
            format!(":{g}")
        }
        (None, None) => return Err(CoreError::invalid("owner", "nothing to change")),
    };
    let mut c = Cmd::new("chown");
    if recursive {
        c = c.flag("-R");
    }
    Ok(Script::new().cmd(c.arg(spec)?.flag("--").operand(path)?))
}

fn entry_spec(e: &AclEntry) -> CoreResult<String> {
    let tag = match e.tag {
        AclTag::User => "u",
        AclTag::Group => "g",
        AclTag::Mask => "m",
        AclTag::Other => "o",
    };
    let q = match (&e.qualifier, e.tag) {
        (Some(q), AclTag::User | AclTag::Group) => {
            check_owner("qualifier", q)?;
            q.as_str()
        }
        (Some(_), _) => {
            return Err(CoreError::invalid(
                "qualifier",
                "mask and other have no name",
            ));
        }
        (None, _) => "",
    };
    let p = format!(
        "{}{}{}",
        if e.read { 'r' } else { '-' },
        if e.write { 'w' } else { '-' },
        if e.execute { 'x' } else { '-' }
    );
    Ok(format!(
        "{}{tag}:{q}:{p}",
        if e.default { "d:" } else { "" }
    ))
}

/// Replaces the whole ACL with `entries`: `setfacl --set <spec> -- <path>`;
/// without default entries the directory's default ACL is dropped (`-k`),
/// so what the editor shows is exactly what the file gets.
pub fn setfacl_script(path: &str, entries: &[AclEntry]) -> CoreResult<Script> {
    check_abs_path("path", path)?;
    let base = |tag: AclTag| {
        entries
            .iter()
            .any(|e| !e.default && e.tag == tag && e.qualifier.is_none())
    };
    if !(base(AclTag::User) && base(AclTag::Group) && base(AclTag::Other)) {
        return Err(CoreError::invalid(
            "acl",
            "owner, owning group and other entries are required",
        ));
    }
    if entries.len() > 512 {
        return Err(CoreError::invalid("acl", "too many entries"));
    }
    let spec = entries
        .iter()
        .map(entry_spec)
        .collect::<CoreResult<Vec<_>>>()?
        .join(",");
    let mut c = Cmd::new("setfacl");
    if !entries.iter().any(|e| e.default) {
        c = c.flag("-k");
    }
    Ok(Script::new().cmd(c.flag("--set").arg(spec)?.flag("--").operand(path)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debian_dir_with_acl() {
        let p = parse("/srv/shared", include_str!("testdata/debian12/perms.txt")).unwrap();
        assert_eq!(p.mode, 0o2775);
        assert_eq!(p.mode_text, "drwxrwsr-x");
        assert_eq!((p.owner.as_str(), p.group.as_str()), ("alice", "devs"));
        assert!(p.is_dir && p.acl_tools && p.has_extended_acl);
        let bob = p
            .acl
            .iter()
            .find(|e| e.qualifier.as_deref() == Some("bob"))
            .unwrap();
        assert!(bob.read && !bob.write && bob.execute && !bob.default);
        assert_eq!(p.acl.iter().filter(|e| e.default).count(), 5);
        assert!(p.acl.iter().any(|e| e.tag == AclTag::Mask && !e.default));
    }

    #[test]
    fn busybox_without_acl_tools() {
        let p = parse(
            "/srv/shared",
            include_str!("testdata/alpine320/perms_tester.txt"),
        )
        .unwrap();
        assert!(!p.acl_tools);
        assert!(p.acl.is_empty() && !p.has_extended_acl);
        assert_eq!(p.owner, "alice");
    }

    #[test]
    fn effective_rights_and_garbage() {
        let e = parse_acl_line("user:bob:rwx\t\t\t#effective:r-x").unwrap();
        assert_eq!(e.effective.as_deref(), Some("r-x"));
        assert!(parse_acl_line("# owner: x").is_none());
        assert!(parse_acl_line("weird:bob:rwx").is_none());
        assert!(parse_acl_line("user:bob:rw").is_none());
        assert!(parse("/x", "@@jt:stat\n@@jt:end\n").is_err());
        assert!(parse("/x", "@@jt:stat\nnot|enough\n").is_err());
    }

    #[test]
    fn changes_are_quoted_and_checked() {
        assert_eq!(
            chmod_script("/srv/a b", 0o2775, true).unwrap().body(),
            "chmod -R 2775 -- '/srv/a b'"
        );
        assert!(chmod_script("rel", 0o644, false).is_err());
        assert!(chmod_script("/x", 0o17777, false).is_err());
        assert_eq!(
            chown_script("/srv/x", Some("alice"), Some("devs"), false)
                .unwrap()
                .body(),
            "chown alice:devs -- /srv/x"
        );
        assert_eq!(
            chown_script("/srv/x", None, Some("1001"), true)
                .unwrap()
                .body(),
            "chown -R :1001 -- /srv/x"
        );
        assert!(chown_script("/srv/x", Some("a;b"), None, false).is_err());
        assert!(chown_script("/srv/x", None, None, false).is_err());
    }

    fn e(default: bool, tag: AclTag, q: Option<&str>, p: &str) -> AclEntry {
        let (read, write, execute) = rwx(p).unwrap();
        AclEntry {
            default,
            tag,
            qualifier: q.map(str::to_owned),
            read,
            write,
            execute,
            effective: None,
        }
    }

    #[test]
    fn acl_replacement() {
        let base = vec![
            e(false, AclTag::User, None, "rwx"),
            e(false, AclTag::Group, None, "r-x"),
            e(false, AclTag::Other, None, "---"),
            e(false, AclTag::User, Some("bob"), "r--"),
            e(false, AclTag::Mask, None, "r-x"),
        ];
        assert_eq!(
            setfacl_script("/srv/x", &base).unwrap().body(),
            "setfacl -k --set u::rwx,g::r-x,o::---,u:bob:r--,m::r-x -- /srv/x"
        );
        let mut with_default = base.clone();
        with_default.push(e(true, AclTag::Group, Some("devs"), "rwx"));
        assert_eq!(
            setfacl_script("/srv/x", &with_default).unwrap().body(),
            "setfacl --set u::rwx,g::r-x,o::---,u:bob:r--,m::r-x,d:g:devs:rwx -- /srv/x"
        );
        assert!(setfacl_script("/srv/x", &base[1..]).is_err());
        let mut hostile = base.clone();
        hostile.push(e(false, AclTag::User, Some("x,o::rwx"), "rwx"));
        assert!(setfacl_script("/srv/x", &hostile).is_err());
        let mut named_mask = base;
        named_mask.push(e(false, AclTag::Mask, Some("bob"), "rwx"));
        assert!(setfacl_script("/srv/x", &named_mask).is_err());
    }
}
