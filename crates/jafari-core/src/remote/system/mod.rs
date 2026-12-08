//! System tools of the Server Workspace (Stage 3b, ADR-0024): services
//! (ТЗ §8), processes (§9), storage and the disk analyzer (§13), archives in
//! the file manager (§5).
//!
//! Every module here follows the engine's rules (ADR-0021): a static
//! [`CommandDef`](super::registry::CommandDef) per command, scripts built
//! from fixed text and quoted values only ([`super::shell`]), output parsed
//! into typed structs in Rust. The UI names a method and typed parameters.
//!
//! The `impl Core` block at the bottom is the module's public API; the
//! Tauri commands in `commands_system.rs` are thin wrappers over it.

pub mod archive;
pub mod processes;
pub mod services;
pub mod storage;

use std::fmt;

use jafari_security::SecretString;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::registry::CommandDef;
use super::shell::Script;
use super::{CommandOutput, RunOptions, Sudo};
use crate::{Core, CoreResult};

/// How the UI asks for root on one call (ТЗ §26 «безопасная работа с sudo»):
/// never assumed, never stored. The password goes to `sudo -S` on stdin.
#[derive(Clone, Default, Deserialize, TS)]
#[serde(tag = "mode", rename_all = "camelCase")]
#[ts(export, rename = "SystemSudo")]
pub enum SudoParam {
    /// As the login user.
    #[default]
    None,
    /// `sudo -n`: passwordless sudo (or root).
    NonInteractive,
    /// `sudo -S` with this password.
    Password { password: String },
}

impl fmt::Debug for SudoParam {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::None => "SudoParam::None",
            Self::NonInteractive => "SudoParam::NonInteractive",
            Self::Password { .. } => "SudoParam::Password(***)",
        })
    }
}

impl SudoParam {
    pub fn into_sudo(self) -> Sudo {
        match self {
            Self::None => Sudo::No,
            Self::NonInteractive => Sudo::NonInteractive,
            Self::Password { password } => Sudo::Password(SecretString::from(password)),
        }
    }
}

/// What an action did, for the UI to report (the audit log has it too).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "SystemActionOutcome")]
pub struct ActionOutcome {
    pub ok: bool,
    pub exit_code: Option<u32>,
    /// The server's own words: stderr (stdout when stderr is empty),
    /// trimmed, at most [`MAX_MESSAGE`] bytes.
    pub message: String,
    /// Refused for lack of rights: running it again with sudo may help.
    pub needs_root: bool,
    pub duration_ms: u32,
}

/// Bytes of server output an [`ActionOutcome`] carries.
pub const MAX_MESSAGE: usize = 4096;

impl ActionOutcome {
    pub fn from_output(out: &CommandOutput) -> Self {
        let text = if out.stderr.trim().is_empty() {
            out.stdout.trim()
        } else {
            out.stderr.trim()
        };
        Self {
            ok: out.success(),
            exit_code: out.exit_code,
            message: clip(text, MAX_MESSAGE),
            // Most action scripts send stderr to stdout (`2>&1`).
            needs_root: !out.success() && (needs_root(&out.stderr) || needs_root(&out.stdout)),
            duration_ms: out.duration_ms,
        }
    }
}

/// The first `max` bytes of `s` on a char boundary.
pub(crate) fn clip(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

/// Whether a failure reads like missing rights (systemd/polkit, kill,
/// renice, file access). English only: scripts run under `LC_ALL=C`.
pub fn needs_root(stderr: &str) -> bool {
    let s = stderr.to_ascii_lowercase();
    [
        "permission denied",
        "operation not permitted",
        "access denied",
        "interactive authentication required",
        "authentication is required",
        "must be root",
        "must be superuser",
        "are not permitted",
        "not authorized",
        "insufficient privileges",
    ]
    .iter()
    .any(|p| s.contains(p))
}

/// Runs a read with the caller's sudo choice.
pub(crate) async fn read(
    core: &Core,
    session_id: &str,
    def: &'static CommandDef,
    script: Script,
    sudo: SudoParam,
) -> CoreResult<CommandOutput> {
    core.remote()
        .run(
            core.sessions(),
            session_id,
            def,
            script,
            RunOptions {
                sudo: sudo.into_sudo(),
                confirmed: false,
                ..RunOptions::default()
            },
        )
        .await
}

/// Runs an action; the engine asks for confirmation and writes the audit.
pub(crate) async fn act(
    core: &Core,
    session_id: &str,
    def: &'static CommandDef,
    script: Script,
    sudo: SudoParam,
    confirmed: bool,
) -> CoreResult<ActionOutcome> {
    let out = core
        .remote()
        .run(
            core.sessions(),
            session_id,
            def,
            script,
            RunOptions {
                sudo: sudo.into_sudo(),
                confirmed,
                ..RunOptions::default()
            },
        )
        .await?;
    Ok(ActionOutcome::from_output(&out))
}

/// Parses a human size as `docker system df` prints it (`1.5GB`, `512kB`,
/// `0B`, `12.3 MiB`): decimal units, binary ones when spelled `KiB`.
pub(crate) fn parse_human_size(v: &str) -> Option<u64> {
    let v = v.trim();
    let split = v
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(v.len());
    let (num, unit) = v.split_at(split);
    let n: f64 = num.parse().ok()?;
    let mult: f64 = match unit.trim().to_ascii_lowercase().as_str() {
        "" | "b" => 1.0,
        "k" | "kb" => 1e3,
        "m" | "mb" => 1e6,
        "g" | "gb" => 1e9,
        "t" | "tb" => 1e12,
        "kib" => 1024.0,
        "mib" => 1024.0 * 1024.0,
        "gib" => 1024.0 * 1024.0 * 1024.0,
        "tib" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some((n * mult) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sudo_param_never_prints_the_password() {
        let p = SudoParam::Password {
            password: "hunter2".into(),
        };
        assert!(!format!("{p:?}").contains("hunter2"));
        let json = r#"{"mode":"password","password":"x"}"#;
        assert!(matches!(
            serde_json::from_str::<SudoParam>(json).unwrap(),
            SudoParam::Password { .. }
        ));
        assert!(matches!(
            serde_json::from_str::<SudoParam>(r#"{"mode":"none"}"#).unwrap(),
            SudoParam::None
        ));
        assert!(matches!(
            serde_json::from_str::<SudoParam>(r#"{"mode":"nonInteractive"}"#).unwrap(),
            SudoParam::NonInteractive
        ));
    }

    #[test]
    fn refusals_for_lack_of_rights_are_recognised() {
        assert!(needs_root(
            "Failed to start nginx.service: Interactive authentication required.\nSee system logs and 'systemctl status nginx.service' for details.\n"
        ));
        assert!(needs_root("Failed to stop cron.service: Access denied\n"));
        assert!(needs_root("sh: kill: (1234) - Operation not permitted\n"));
        assert!(needs_root(
            "renice: failed to set priority for 812 (process ID): Permission denied\n"
        ));
        assert!(needs_root(
            "smartctl open device: /dev/sda failed: Permission denied\n"
        ));
        assert!(!needs_root(
            "Failed to start foo.service: Unit foo.service not found.\n"
        ));
    }

    #[test]
    fn outcome_prefers_stderr_and_clips() {
        let out = CommandOutput {
            stdout: "out".into(),
            stderr: "x".repeat(10_000),
            exit_code: Some(1),
            truncated: false,
            duration_ms: 5,
        };
        let o = ActionOutcome::from_output(&out);
        assert!(!o.ok);
        assert!(o.message.len() <= MAX_MESSAGE + '…'.len_utf8());
        let ok = CommandOutput {
            stdout: " done\n".into(),
            stderr: String::new(),
            exit_code: Some(0),
            truncated: false,
            duration_ms: 1,
        };
        let o = ActionOutcome::from_output(&ok);
        assert!(o.ok && o.message == "done" && !o.needs_root);
        // `2>&1`: the refusal arrives on stdout.
        let merged = CommandOutput {
            stdout: "renice: setpriority: Permission denied\n".into(),
            stderr: String::new(),
            exit_code: Some(1),
            truncated: false,
            duration_ms: 1,
        };
        assert!(ActionOutcome::from_output(&merged).needs_root);
    }

    #[test]
    fn human_sizes() {
        assert_eq!(parse_human_size("0B"), Some(0));
        assert_eq!(parse_human_size("1.5GB"), Some(1_500_000_000));
        assert_eq!(parse_human_size("512kB"), Some(512_000));
        assert_eq!(parse_human_size("12 MiB"), Some(12 * 1024 * 1024));
        assert_eq!(parse_human_size("abc"), None);
        assert_eq!(parse_human_size("3XB"), None);
    }
}
