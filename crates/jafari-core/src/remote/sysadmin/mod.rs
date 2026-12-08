//! System administration modules of the Server Workspace (ADR-0027):
//!
//! - [`users`] — users, groups, sessions, SSH authorized keys (ТЗ §16);
//! - [`perms`] — file permissions and POSIX ACLs (ТЗ §16);
//! - [`cron`] and [`timers`], put together by [`sched`] — the scheduler (ТЗ §17);
//! - [`pkg`] — packages over the server's own manager (ТЗ §18).
//!
//! This file is what they share: how the UI asks for sudo, the section
//! markers of their read scripts, and turning a failed command into an error
//! the UI can explain («нужны права root», «нет утилиты»). Their Core methods
//! (the IPC surface) are in [`api`].

pub mod api;
pub mod cron;
pub mod keys;
pub mod perms;
pub mod pkg;
pub mod sched;
pub mod timers;
pub mod users;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{CommandOutput, RunOptions, Sudo};
use crate::security::SecretString;
use crate::{CoreError, CoreResult};

/// The stdin skip loop (see [`super::INPUT_MARKER`]): a script that reads
/// input starts with this, so whatever sudo left unread is dropped up to the
/// marker line. `read` takes one byte at a time from a pipe, so the rest of
/// stdin is left for the command after it.
pub const SKIP_TO_INPUT: &str = "while IFS= read -r jt_l; do \
[ \"$jt_l\" = '@@jafari-terminal-input@@' ] && break; done;";

/// How an action gets root, as the UI asks for it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SudoMode {
    /// As the login user.
    #[default]
    None,
    /// `sudo -n`: passwordless sudo.
    NonInteractive,
    /// `sudo -S` with the password the user typed for this one call.
    Password,
}

/// The UI's sudo choice for one call. The password is wrapped at once and
/// never comes back.
#[derive(Clone, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export, rename = "SysadminSudoInput")]
pub struct SudoInput {
    pub mode: SudoMode,
    pub password: Option<String>,
}

impl std::fmt::Debug for SudoInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SudoInput")
            .field("mode", &self.mode)
            .field("password", &self.password.as_ref().map(|_| "***"))
            .finish()
    }
}

impl SudoInput {
    pub fn into_sudo(self) -> CoreResult<Sudo> {
        Ok(match self.mode {
            SudoMode::None => Sudo::No,
            SudoMode::NonInteractive => Sudo::NonInteractive,
            SudoMode::Password => match self.password.filter(|p| !p.is_empty()) {
                Some(p) => {
                    if p.contains(['\n', '\r', '\0']) {
                        return Err(CoreError::invalid("sudo", "line break in the password"));
                    }
                    Sudo::Password(SecretString::new(p))
                }
                None => return Err(CoreError::invalid("sudo", "the password is empty")),
            },
        })
    }

    /// Options for one run.
    pub fn options(self, confirmed: bool) -> CoreResult<RunOptions> {
        Ok(RunOptions {
            sudo: self.into_sudo()?,
            confirmed,
            ..RunOptions::default()
        })
    }
}

/// Options for one run that feeds `input` to the script's stdin (after the
/// marker, see [`SKIP_TO_INPUT`]).
pub fn with_input(mut opts: RunOptions, input: String) -> RunOptions {
    opts.marked_input = Some(SecretString::new(input));
    opts
}

/// A short stable fingerprint of a text (FNV-1a, 64 bit): what the UI saw,
/// so an edit made from a stale view is refused instead of overwriting.
pub fn checksum(text: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in text.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Splits a script's output on `@@jt:<name>` marker lines.
pub fn sections(output: &str) -> Vec<(&str, Vec<&str>)> {
    let mut out: Vec<(&str, Vec<&str>)> = Vec::new();
    for line in output.lines() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(name) = line.strip_prefix("@@jt:") {
            out.push((name.trim(), Vec::new()));
        } else if let Some((_, lines)) = out.last_mut() {
            lines.push(line);
        }
    }
    out
}

/// The lines of section `name` (the first one of that name), empty if absent.
pub fn section<'a>(all: &'a [(&str, Vec<&'a str>)], name: &str) -> &'a [&'a str] {
    all.iter()
        .find(|(n, _)| *n == name)
        .map(|(_, l)| l.as_slice())
        .unwrap_or(&[])
}

pub fn has_section(all: &[(&str, Vec<&str>)], name: &str) -> bool {
    all.iter().any(|(n, _)| *n == name)
}

/// The last few lines of what a failed command said (stderr, else stdout),
/// for the error message.
pub fn tail(out: &CommandOutput) -> String {
    let text = if out.stderr.trim().is_empty() {
        &out.stdout
    } else {
        &out.stderr
    };
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.is_empty())
        .collect();
    let start = lines.len().saturating_sub(6);
    lines[start..].join("\n")
}

/// Whether a command's complaint means "only root may do this".
pub fn needs_root(text: &str) -> bool {
    let s = text.to_ascii_lowercase();
    s.contains("permission denied")
        || s.contains("operation not permitted")
        || s.contains("are you root")
        || s.contains("must be root")
        || s.contains("only root")
        || s.contains("superuser privileges")
        || s.contains("run under the root user")
        || s.contains("you cannot perform this operation unless you are root")
        || s.contains("root privileges")
        || s.contains("cannot lock /etc/")
        || s.contains("cannot open /etc/shadow")
        || s.contains("insufficient privileges")
        || s.contains("must be run as root")
        || s.contains("requires root")
}

/// The error for a command that ran but failed: root needed, a tool
/// missing, or what it said.
pub fn failure(out: &CommandOutput) -> CoreError {
    let said = tail(out);
    if out.exit_code == Some(127) || said.contains("not found") && said.contains("command") {
        return CoreError::domain("sysadmin.missing_tool", said);
    }
    if needs_root(&said) {
        return CoreError::domain("sysadmin.permission_denied", said);
    }
    if said.is_empty() {
        return CoreError::domain(
            "sysadmin.failed",
            format!("exit code {}", out.exit_code.map_or(-1, i64::from)),
        );
    }
    CoreError::domain("sysadmin.failed", said)
}

/// `Ok(out)` when the command succeeded, else the classified error.
pub fn ok(out: CommandOutput) -> CoreResult<CommandOutput> {
    if out.success() {
        Ok(out)
    } else {
        Err(failure(&out))
    }
}

/// A login, group or package-safe name: letters, digits, `_ . -`, a
/// trailing `$` (Samba machine accounts); not starting with `-`; ≤ 32.
pub fn check_account(field: &str, value: &str) -> CoreResult<()> {
    let body = value.strip_suffix('$').unwrap_or(value);
    let ok = !body.is_empty()
        && value.len() <= 32
        && body
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && body
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(
            field,
            "letters, digits, _ . - only; starts with a letter or _; at most 32",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn out(code: u32, stderr: &str) -> CommandOutput {
        CommandOutput {
            stdout: String::new(),
            stderr: stderr.into(),
            exit_code: Some(code),
            truncated: false,
            duration_ms: 1,
        }
    }

    #[test]
    fn the_skip_loop_names_the_engine_marker() {
        assert!(SKIP_TO_INPUT.contains(crate::remote::INPUT_MARKER));
    }

    #[test]
    fn checksums_are_stable_and_differ() {
        assert_eq!(checksum(""), "cbf29ce484222325");
        assert_ne!(checksum("a\n"), checksum("b\n"));
        assert_eq!(checksum("x"), checksum("x"));
    }

    #[test]
    fn sections_split_on_markers_only() {
        let s = sections("junk\n@@jt:a\n1\n@reboot x\n@@jt:b\r\n\n@@jt:c\n3\n");
        assert_eq!(section(&s, "a"), &["1", "@reboot x"]);
        assert_eq!(section(&s, "b"), &[""]);
        assert_eq!(section(&s, "c"), &["3"]);
        assert!(section(&s, "d").is_empty());
        assert!(has_section(&s, "b"));
    }

    #[test]
    fn failures_are_classified() {
        assert_eq!(
            failure(&out(
                1,
                "useradd: Permission denied.\nuseradd: cannot lock /etc/passwd; try again later.\n"
            ))
            .code(),
            "sysadmin.permission_denied"
        );
        assert_eq!(
            failure(&out(127, "sh: 1: useradd: not found\n")).code(),
            "sysadmin.missing_tool"
        );
        assert_eq!(
            failure(&out(100, "E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?\n")).code(),
            "sysadmin.permission_denied"
        );
        let e = failure(&out(9, "useradd: user 'bob' already exists\n"));
        assert_eq!(e.code(), "sysadmin.failed");
        assert!(e.to_string().contains("already exists"));
        assert_eq!(failure(&out(3, "")).code(), "sysadmin.failed");
    }

    #[test]
    fn account_names() {
        for good in [
            "bob",
            "_apt",
            "www-data",
            "systemd-network",
            "a.b",
            "host$",
            "Bob1",
        ] {
            assert!(check_account("name", good).is_ok(), "{good}");
        }
        for bad in [
            "",
            "-x",
            "1bob",
            "a b",
            "a;b",
            "a:b",
            "$",
            "bob$$",
            "аня",
            "a/b",
            "abcdefghijklmnopqrstuvwxyz0123456789",
        ] {
            assert!(check_account("name", bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn sudo_input_never_shows_the_password() {
        let s = SudoInput {
            mode: SudoMode::Password,
            password: Some("hunter2".into()),
        };
        assert!(!format!("{s:?}").contains("hunter2"));
        assert!(matches!(s.into_sudo().unwrap(), Sudo::Password(_)));
        let empty = SudoInput {
            mode: SudoMode::Password,
            password: Some(String::new()),
        };
        assert!(empty.into_sudo().is_err());
    }

    /// The skip loop drops a sudo password line that sudo did not read
    /// (cached ticket, NOPASSWD) and leaves the input intact for the command.
    #[cfg(unix)]
    #[test]
    fn skip_to_input_drops_what_sudo_left() {
        use std::io::Write;
        for stdin in [
            "secret-sudo-password\n@@jafari-terminal-input@@\nline 1\nline 2\n",
            "@@jafari-terminal-input@@\nline 1\nline 2\n",
        ] {
            let script = format!("{SKIP_TO_INPUT} cat");
            let mut child = std::process::Command::new("sh")
                .arg("-c")
                .arg(&script)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(stdin.as_bytes())
                .unwrap();
            let out = child.wait_with_output().unwrap();
            assert_eq!(String::from_utf8(out.stdout).unwrap(), "line 1\nline 2\n");
        }
    }
}

/// Writes every read script as the engine sends it (`sh -c '…'`) to
/// `$JT_DUMP_DIR`, to record the fixtures in `testdata/` on real systems:
/// `JT_DUMP_DIR=/tmp/s cargo test -p jafari-core dump_read_scripts -- --ignored`.
#[cfg(test)]
mod dump {
    use crate::remote::capabilities::PackageManager;
    use crate::remote::shell::{Script, SudoWrap};

    #[test]
    #[ignore = "records fixtures; run by hand"]
    fn dump_read_scripts() {
        let dir = std::env::var("JT_DUMP_DIR").expect("JT_DUMP_DIR");
        let write = |name: &str, s: Script| {
            std::fs::write(
                format!("{dir}/{name}.sh"),
                s.command_line(SudoWrap::None).unwrap(),
            )
            .unwrap();
        };
        write("users", super::users::overview_script());
        write("perms", super::perms::read_script("/srv/shared").unwrap());
        write("keys", super::keys::read_script("/home/alice").unwrap());
        write("sched", super::sched::overview_script());
        write(
            "calendar",
            super::sched::calendar_script(&["daily".into(), "Mon *-*-* 06:00:00".into()]).unwrap(),
        );
        for (id, pm) in [
            ("apt", PackageManager::Apt),
            ("dnf", PackageManager::Dnf),
            ("pacman", PackageManager::Pacman),
            ("apk", PackageManager::Apk),
            ("zypper", PackageManager::Zypper),
        ] {
            use super::pkg::{self, PlanKind};
            write(&format!("pkg_overview_{id}"), pkg::overview_script(pm));
            write(
                &format!("pkg_search_{id}"),
                pkg::search_script(pm, "nginx").unwrap(),
            );
            let det = if pm == PackageManager::Apk {
                "musl"
            } else {
                "bash"
            };
            write(
                &format!("pkg_details_{id}"),
                pkg::details_script(pm, det).unwrap(),
            );
            write(&format!("pkg_repos_{id}"), pkg::repos_script(pm));
            write(&format!("pkg_history_{id}"), pkg::history_script(pm));
            write(
                &format!("pkg_plan_install_{id}"),
                pkg::plan_script(pm, PlanKind::Install, &["nginx".into()]).unwrap(),
            );
            write(
                &format!("pkg_plan_remove_{id}"),
                pkg::plan_script(pm, PlanKind::Remove, &["bash".into()]).unwrap(),
            );
        }
    }
}
