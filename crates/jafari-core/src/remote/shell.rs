//! Building remote command lines without injection.
//!
//! The rule the types enforce: a fixed piece of a command (program names,
//! options, shell glue) is a `&'static str` written in this crate; anything
//! that comes from the UI, a profile or the server (a path, a unit name, a
//! container id) enters only through [`Cmd::arg`] / [`Cmd::operand`] and is
//! single-quoted. There is no way to append a runtime `String` unquoted.
//!
//! Every script runs as `sh -c '<script>'`, so it is POSIX `sh` whatever the
//! user's login shell is (bash, zsh, fish, tcsh all pass a single-quoted word
//! through unchanged), with `LC_ALL=C` so the parsers see stable output.

use crate::{CoreError, CoreResult};

/// Bytes that never need quoting in a POSIX shell word.
fn is_plain(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || matches!(c, '_' | '@' | '%' | '+' | '=' | ':' | ',' | '.' | '/' | '-')
}

/// One shell word for `value`, quoted when needed: `it's` → `'it'\''s'`.
///
/// Refuses NUL (cannot be passed at all) and line breaks (`csh`-family login
/// shells end a command at a newline even inside quotes).
pub fn quote(value: &str) -> CoreResult<String> {
    check_text(value)?;
    if !value.is_empty() && value.chars().all(is_plain) {
        return Ok(value.to_owned());
    }
    Ok(format!("'{}'", value.replace('\'', r"'\''")))
}

fn check_text(value: &str) -> CoreResult<()> {
    if value.contains('\0') {
        return Err(CoreError::invalid("argument", "contains a NUL byte"));
    }
    if value.contains(['\n', '\r']) {
        return Err(CoreError::invalid("argument", "contains a line break"));
    }
    Ok(())
}

/// A single command: a fixed program, then fixed options and quoted values.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cmd {
    words: Vec<String>,
}

impl Cmd {
    /// `program` is a constant: never a value from outside.
    pub fn new(program: &'static str) -> Self {
        Self {
            words: vec![program.to_owned()],
        }
    }

    /// A fixed option or sub-command (`ps`, `--format`, `-a`).
    pub fn flag(mut self, flag: &'static str) -> Self {
        self.words.push(flag.to_owned());
        self
    }

    /// A value, quoted. It may start with `-` only where the previous word
    /// is the option that takes it (`--format <value>`); for a free-standing
    /// operand use [`Cmd::operand`].
    pub fn arg(mut self, value: impl AsRef<str>) -> CoreResult<Self> {
        self.words.push(quote(value.as_ref())?);
        Ok(self)
    }

    /// A free-standing operand (a path, a name): one starting with `-` would
    /// be read as an option, so it is refused — callers pass absolute paths
    /// or validated names.
    pub fn operand(self, value: impl AsRef<str>) -> CoreResult<Self> {
        let v = value.as_ref();
        if v.starts_with('-') {
            return Err(CoreError::invalid("argument", "must not start with '-'"));
        }
        if v.is_empty() {
            return Err(CoreError::invalid("argument", "is empty"));
        }
        self.arg(v)
    }

    /// The command as one line of shell.
    pub fn line(&self) -> String {
        self.words.join(" ")
    }
}

/// A short `sh` script: commands and fixed glue, run as one exec.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Script {
    parts: Vec<String>,
}

impl Script {
    pub fn new() -> Self {
        Self::default()
    }

    /// A fixed piece of shell written in this crate (markers, `2>/dev/null`,
    /// `||`, loops over constant lists).
    pub fn raw(mut self, text: &'static str) -> Self {
        self.parts.push(text.to_owned());
        self
    }

    pub fn cmd(mut self, cmd: Cmd) -> Self {
        self.parts.push(cmd.line());
        self
    }

    // ── st6b: git/db ──
    /// Appends another script (built by the same rules) after this one.
    pub fn append(mut self, other: Script) -> Self {
        self.parts.extend(other.parts);
        self
    }
    // ── end st6b ──

    /// The script body (what `sh -c` runs).
    pub fn body(&self) -> String {
        self.parts.join(" ")
    }

    /// What goes over the exec channel: `sh -c '<LC_ALL=C; body>'`, wrapped
    /// in sudo when asked. `sudo -S -p ''` reads the password from stdin
    /// (never from the command line, never echoed); `sudo -n` fails instead
    /// of prompting.
    pub fn command_line(&self, sudo: SudoWrap) -> CoreResult<String> {
        let body = format!("LC_ALL=C; export LC_ALL; {}", self.body());
        let sh = format!("sh -c {}", quote(&body)?);
        Ok(match sudo {
            SudoWrap::None => sh,
            SudoWrap::NonInteractive => format!("sudo -n -- {sh}"),
            SudoWrap::Password => format!("sudo -S -p '' -- {sh}"),
        })
    }
}

/// How a script is lifted to root.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SudoWrap {
    None,
    /// Passwordless sudo (or fail).
    NonInteractive,
    /// The password follows on stdin.
    Password,
}

/// A name the server defines (systemd unit, container id, user name): a
/// conservative character set and length so it can never act as an option
/// or a pattern.
pub fn check_name(field: &str, value: &str) -> CoreResult<()> {
    let ok = !value.is_empty()
        && value.len() <= 255
        && !value.starts_with('-')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | ':' | '-' | '+'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(field, "unexpected characters"))
    }
}

/// An absolute remote path without NUL or line breaks.
pub fn check_abs_path(field: &str, value: &str) -> CoreResult<()> {
    if !value.starts_with('/') {
        return Err(CoreError::invalid(field, "must be an absolute path"));
    }
    if value.len() > 4096 {
        return Err(CoreError::invalid(field, "is too long"));
    }
    check_text(value).map_err(|_| CoreError::invalid(field, "contains a NUL byte or a line break"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_words_stay_unquoted() {
        assert_eq!(quote("nginx.service").unwrap(), "nginx.service");
        assert_eq!(quote("/var/log/syslog").unwrap(), "/var/log/syslog");
        assert_eq!(quote("a=b,c:d@e%f+g").unwrap(), "a=b,c:d@e%f+g");
    }

    #[test]
    fn everything_else_is_single_quoted() {
        assert_eq!(quote("").unwrap(), "''");
        assert_eq!(quote("my file").unwrap(), "'my file'");
        assert_eq!(quote("it's").unwrap(), r"'it'\''s'");
        assert_eq!(quote("$(reboot)").unwrap(), "'$(reboot)'");
        assert_eq!(quote("`id`").unwrap(), "'`id`'");
        assert_eq!(quote("a;rm -rf /").unwrap(), "'a;rm -rf /'");
        assert_eq!(quote("*").unwrap(), "'*'");
        assert_eq!(quote("~root").unwrap(), "'~root'");
        assert_eq!(quote("привет").unwrap(), "'привет'");
    }

    #[test]
    fn nul_and_line_breaks_are_refused() {
        assert!(quote("a\0b").is_err());
        assert!(quote("a\nb").is_err());
        assert!(quote("a\rb").is_err());
    }

    #[test]
    fn operands_cannot_become_options() {
        assert!(Cmd::new("ls").operand("-la").is_err());
        assert!(Cmd::new("ls").operand("").is_err());
        assert_eq!(
            Cmd::new("ls")
                .flag("-la")
                .operand("/tmp/x y")
                .unwrap()
                .line(),
            "ls -la '/tmp/x y'"
        );
        // A value right after its option may start with '-'.
        assert_eq!(
            Cmd::new("grep").flag("-e").arg("-x").unwrap().line(),
            "grep -e -x"
        );
    }

    #[test]
    fn scripts_run_under_sh_with_a_stable_locale() {
        let s = Script::new()
            .raw("echo @a;")
            .cmd(Cmd::new("stat").operand("/it's").unwrap());
        let line = s.command_line(SudoWrap::None).unwrap();
        assert!(line.starts_with("sh -c '"));
        assert!(line.contains("LC_ALL=C"));
    }

    /// The real proof: hostile values survive two levels of quoting through
    /// a real `sh` byte for byte, and nothing in them runs.
    #[cfg(unix)]
    #[test]
    fn hostile_values_round_trip_through_sh() {
        for value in [
            "plain",
            "it's",
            "'''",
            r"\'\\",
            "$(touch /tmp/jafari-pwned)",
            "`id`; echo $HOME",
            "a\"b\"c",
            "*?[a]{b,c}~",
            "--help",
            "пробел и юникод ✓",
            "!event &bg | pipe > out < in",
        ] {
            let s = Script::new()
                .raw("printf %s")
                .cmd(Cmd::new("").arg(value).unwrap());
            let line = s.command_line(SudoWrap::None).unwrap();
            let out = std::process::Command::new("sh")
                .arg("-c")
                .arg(&line)
                .output()
                .unwrap();
            assert!(out.status.success(), "{line}");
            assert_eq!(String::from_utf8(out.stdout).unwrap(), value, "{line}");
        }
        assert!(!std::path::Path::new("/tmp/jafari-pwned").exists());
    }

    #[test]
    fn sudo_never_puts_a_password_on_the_line() {
        let s = Script::new().raw("id -u");
        assert!(
            s.command_line(SudoWrap::NonInteractive)
                .unwrap()
                .starts_with("sudo -n -- sh -c ")
        );
        let p = s.command_line(SudoWrap::Password).unwrap();
        assert!(p.starts_with("sudo -S -p '' -- sh -c "));
    }

    #[test]
    fn names_and_paths_are_checked() {
        assert!(check_name("unit", "nginx.service").is_ok());
        assert!(check_name("unit", "getty@tty1.service").is_ok());
        assert!(check_name("unit", "-x").is_err());
        assert!(check_name("unit", "a b").is_err());
        assert!(check_name("unit", "a;b").is_err());
        assert!(check_name("unit", "").is_err());
        assert!(check_abs_path("path", "/etc/nginx/nginx.conf").is_ok());
        assert!(check_abs_path("path", "relative").is_err());
        assert!(check_abs_path("path", "/a\nb").is_err());
    }
}
