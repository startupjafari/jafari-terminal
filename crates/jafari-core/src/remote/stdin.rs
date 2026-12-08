//! The one way a remote command gets data on stdin (ADR-0034).
//!
//! What goes down the exec channel's stdin is, in this order:
//!
//! 1. the sudo password line, when the call runs `sudo -S`;
//! 2. the [`INPUT_MARKER`] line;
//! 3. the payload ([`StdinInput`]): a curl config, SQL, a crontab, secrets
//!    one per line.
//!
//! The script the engine sends starts with [`SKIP_TO_INPUT`], which drops
//! every line up to the marker. So whether sudo read its line (it asked) or
//! not (a cached ticket, a `NOPASSWD` rule, a root login), the command sees
//! exactly the payload — never the sudo password. Without a payload the
//! command sees an empty stdin.
//!
//! Callers never write the marker or the skip loop themselves: they put a
//! [`StdinInput`] into [`super::RunOptions::stdin`] and the engine does the
//! rest. Every buffer that holds a secret is a [`SecretString`] (zeroized on
//! drop) and is sized once, so no reallocation leaves a copy behind.

use jafari_security::SecretString;

use super::Sudo;
use super::shell::Script;
use crate::{CoreError, CoreResult};

/// The line that separates the sudo password from the script's input.
pub const INPUT_MARKER: &str = "@@jafari-terminal-input@@";

/// The stdin skip loop: drops what sudo left unread, up to the marker line.
/// `read` takes one byte at a time from a pipe (POSIX), so the rest of stdin
/// is left intact for the command after it.
pub const SKIP_TO_INPUT: &str = "while IFS= read -r jt_l; do \
[ \"$jt_l\" = '@@jafari-terminal-input@@' ] && break; done;";

/// Data for a command's stdin. Never part of the command line, the preview
/// or the audit.
pub struct StdinInput(SecretString);

impl std::fmt::Debug for StdinInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StdinInput(***)")
    }
}

impl StdinInput {
    /// Bytes the command reads as they are (`curl --config -`, SQL for a
    /// database client, a crontab, `chpasswd` lines).
    pub fn text(text: impl Into<String>) -> Self {
        Self(SecretString::new(text))
    }

    /// Secrets the script reads with `IFS= read -r VAR`, one per line in
    /// this order. A secret with a line break or NUL would shift the others,
    /// so it is refused.
    pub fn lines(secrets: &[&SecretString]) -> CoreResult<Self> {
        for s in secrets {
            if s.expose().contains(['\n', '\r', '\0']) {
                return Err(CoreError::invalid("password", "contains a line break"));
            }
        }
        let len: usize = secrets.iter().map(|s| s.expose().len() + 1).sum();
        let mut b = String::with_capacity(len);
        for s in secrets {
            b.push_str(s.expose());
            b.push('\n');
        }
        Ok(Self(SecretString::new(b)))
    }

    pub fn expose(&self) -> &str {
        self.0.expose()
    }
}

/// What the engine sends for one call: the script as it goes over the wire
/// (with the skip loop when there is any stdin) and the stdin bytes.
#[derive(Debug)]
pub(crate) struct Prepared {
    pub script: Script,
    pub stdin: Option<SecretString>,
}

/// Checks a sudo password before it goes anywhere: not empty, one line, and
/// never the marker itself (which would end the skip loop too early).
pub(crate) fn check_sudo(sudo: &Sudo) -> CoreResult<()> {
    if let Sudo::Password(p) = sudo {
        let p = p.expose();
        if p.is_empty() {
            return Err(CoreError::invalid("sudo", "the password is empty"));
        }
        if p.contains(['\n', '\r', '\0']) {
            return Err(CoreError::invalid("sudo", "line break in the password"));
        }
        if p == INPUT_MARKER {
            return Err(CoreError::invalid("sudo", "unusable password"));
        }
    }
    Ok(())
}

/// Builds the wire script and stdin for `script` run with `sudo` and `input`.
/// The preview and the audit keep using `script` itself (no skip loop).
pub(crate) fn prepare(
    script: &Script,
    sudo: &Sudo,
    input: Option<&StdinInput>,
) -> CoreResult<Prepared> {
    check_sudo(sudo)?;
    let password = match sudo {
        Sudo::Password(p) => Some(p.expose()),
        _ => None,
    };
    if password.is_none() && input.is_none() {
        return Ok(Prepared {
            script: script.clone(),
            stdin: None,
        });
    }
    let payload = input.map_or("", StdinInput::expose);
    let len = password.map_or(0, |p| p.len() + 1) + INPUT_MARKER.len() + 1 + payload.len();
    let mut b = String::with_capacity(len);
    if let Some(p) = password {
        b.push_str(p);
        b.push('\n');
    }
    b.push_str(INPUT_MARKER);
    b.push('\n');
    b.push_str(payload);
    debug_assert_eq!(b.len(), len);
    Ok(Prepared {
        script: Script::new().raw(SKIP_TO_INPUT).append(script.clone()),
        stdin: Some(SecretString::new(b)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::remote::shell::{Cmd, SudoWrap};

    fn pw(p: &str) -> Sudo {
        Sudo::Password(SecretString::new(p))
    }

    #[test]
    fn the_skip_loop_names_the_marker() {
        assert!(SKIP_TO_INPUT.contains(INPUT_MARKER));
    }

    #[test]
    fn nothing_to_send_leaves_the_script_alone() {
        let s = Script::new().raw("true");
        for sudo in [Sudo::No, Sudo::NonInteractive] {
            let p = prepare(&s, &sudo, None).unwrap();
            assert!(p.stdin.is_none());
            assert_eq!(p.script, s);
        }
    }

    #[test]
    fn stdin_layout_for_every_sudo_and_input_combination() {
        let s = Script::new().raw("cat");
        let input = StdinInput::text("payload\n");
        let cases: [(Sudo, Option<&StdinInput>, &str); 5] = [
            (pw("pw"), None, "pw\n@@jafari-terminal-input@@\n"),
            (
                pw("pw"),
                Some(&input),
                "pw\n@@jafari-terminal-input@@\npayload\n",
            ),
            (
                Sudo::No,
                Some(&input),
                "@@jafari-terminal-input@@\npayload\n",
            ),
            (
                Sudo::NonInteractive,
                Some(&input),
                "@@jafari-terminal-input@@\npayload\n",
            ),
            (
                Sudo::No,
                Some(&StdinInput::text("")),
                "@@jafari-terminal-input@@\n",
            ),
        ];
        for (sudo, input, want) in cases {
            let p = prepare(&s, &sudo, input).unwrap();
            assert_eq!(p.stdin.unwrap().expose(), want);
            assert!(p.script.body().starts_with(SKIP_TO_INPUT));
            assert!(p.script.body().ends_with(" cat"));
        }
    }

    #[test]
    fn bad_sudo_passwords_are_refused_before_anything_runs() {
        let s = Script::new().raw("true");
        for bad in ["", "a\nb", "a\rb", "a\0b", INPUT_MARKER] {
            let e = prepare(&s, &pw(bad), None).unwrap_err();
            assert_eq!(e.code(), "validation.invalid", "{bad:?}");
        }
    }

    #[test]
    fn secret_lines_refuse_line_breaks() {
        let a = SecretString::new("one");
        let b = SecretString::new("two");
        assert_eq!(StdinInput::lines(&[&a, &b]).unwrap().expose(), "one\ntwo\n");
        assert_eq!(StdinInput::lines(&[]).unwrap().expose(), "");
        let bad = SecretString::new("x\ny");
        assert!(StdinInput::lines(&[&a, &bad]).is_err());
        assert!(!format!("{:?}", StdinInput::text("hunter2")).contains("hunter2"));
    }

    /// Runs `sh -c <script>` with `stdin`, as sshd would after sudo; `eat`
    /// plays sudo: it consumes the password line (sudo asked for it) or not
    /// (cached ticket, NOPASSWD, root).
    #[cfg(unix)]
    fn run_sh(script: &Script, stdin: &str, eat_password: bool) -> String {
        use std::io::Write;
        let stdin = if eat_password {
            stdin.split_once('\n').map_or("", |(_, rest)| rest)
        } else {
            stdin
        };
        let line = script.command_line(SudoWrap::None).unwrap();
        let mut child = std::process::Command::new("sh")
            .arg("-c")
            .arg(&line)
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
        String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
    }

    /// The real proof, through a real `sh`: whether sudo read its line or
    /// not, the command sees exactly the payload — and never the password.
    #[cfg(unix)]
    #[test]
    fn the_command_sees_only_the_payload_whatever_sudo_did() {
        let cat = Script::new().raw("cat");
        let payload = StdinInput::text("line 1\nline 2\n");
        for eat in [true, false] {
            let p = prepare(&cat, &pw("secret-sudo-pw"), Some(&payload)).unwrap();
            let out = run_sh(&p.script, p.stdin.as_ref().unwrap().expose(), eat);
            assert_eq!(out, "line 1\nline 2\n", "sudo ate the password: {eat}");
            // Sudo with a password and no payload: stdin is empty, not the password.
            let p = prepare(&cat, &pw("secret-sudo-pw"), None).unwrap();
            let out = run_sh(&p.script, p.stdin.as_ref().unwrap().expose(), eat);
            assert_eq!(out, "", "sudo ate the password: {eat}");
        }
        for sudo in [Sudo::No, Sudo::NonInteractive] {
            let p = prepare(&cat, &sudo, Some(&payload)).unwrap();
            let out = run_sh(&p.script, p.stdin.as_ref().unwrap().expose(), false);
            assert_eq!(out, "line 1\nline 2\n");
        }
    }

    /// Secrets read with `read -r` land in the right variables with sudo
    /// asking for its password or not (the certificate tools' pattern).
    #[cfg(unix)]
    #[test]
    fn read_r_gets_the_secret_lines_in_order() {
        let script = Script::new()
            .raw("IFS= read -r A || A=; IFS= read -r B || B=;")
            .cmd(Cmd::new("printf").arg("%s|%s").unwrap())
            .raw("\"$A\" \"$B\"");
        let a = SecretString::new("store pass");
        let b = SecretString::new("");
        let input = StdinInput::lines(&[&a, &b]).unwrap();
        for eat in [true, false] {
            let p = prepare(&script, &pw("sudo-pw"), Some(&input)).unwrap();
            let out = run_sh(&p.script, p.stdin.as_ref().unwrap().expose(), eat);
            assert_eq!(out, "store pass|", "sudo ate the password: {eat}");
        }
    }

    /// Why the raw layout (password, then data, no marker) was not safe: a
    /// sudo that does not ask leaves its line for the command.
    #[cfg(unix)]
    #[test]
    fn without_the_marker_the_password_would_leak() {
        let cat = Script::new().raw("cat");
        let out = run_sh(&cat, "secret-sudo-pw\ndata\n", false);
        assert!(out.contains("secret-sudo-pw"));
    }
}
