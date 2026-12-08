//! Links between the server's sections (ТЗ §32, ADR-0030) that need the
//! core: «Терминал здесь» types `cd -- '<dir>'` into the tab's own shell, so
//! the user lands in the folder with their history and scrollback, the same
//! way Docker's «Терминал» types `docker exec` (ADR-0023).
//!
//! Nothing here runs a command on its own channel: the line goes to the
//! interactive shell like a keystroke, and only `cd` with a quoted operand.

use super::shell::{Cmd, check_abs_path};
use crate::{Core, CoreResult};

/// `cd -- '<dir>'` for a POSIX shell (absolute path, quoted, never an option).
pub fn cd_line(dir: &str) -> CoreResult<String> {
    check_abs_path("path", dir)?;
    Ok(Cmd::new("cd").flag("--").arg(dir)?.line())
}

impl Core {
    /// Types `cd -- '<dir>'` and Enter into the SSH session's shell (it must
    /// be at a prompt, as for Docker's terminal).
    pub async fn terminal_cd(&self, session_id: &str, dir: &str) -> CoreResult<()> {
        let mut line = cd_line(dir)?;
        // An SSH session of this app, not a local shell.
        self.remote().target(self.sessions(), session_id).await?;
        line.push('\r');
        self.sessions().write(session_id, line.into_bytes()).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cd_line_quotes_every_path() {
        assert_eq!(cd_line("/var/log").unwrap(), "cd -- /var/log");
        assert_eq!(cd_line("/srv/my app").unwrap(), "cd -- '/srv/my app'");
        assert_eq!(cd_line("/srv/it's").unwrap(), r"cd -- '/srv/it'\''s'");
        assert_eq!(cd_line("/tmp/$(reboot)").unwrap(), "cd -- '/tmp/$(reboot)'");
        assert_eq!(cd_line("/a;b|c&d").unwrap(), "cd -- '/a;b|c&d'");
        // `--` ends the options even for a path that looks like one after `/`.
        assert!(cd_line("/-rf").unwrap().starts_with("cd -- "));
    }

    #[test]
    fn cd_line_refuses_what_a_shell_would_misread() {
        for bad in [
            "relative/dir",
            "",
            "-P",
            "~/x",
            "/a\nreboot",
            "/a\rb",
            "/a\0b",
        ] {
            assert!(cd_line(bad).is_err(), "{bad:?}");
        }
        assert!(cd_line(&format!("/{}", "a".repeat(5000))).is_err());
    }
}
