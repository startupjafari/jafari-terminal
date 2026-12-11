//! Exit codes of `jafari` (documented in docs/user/CLI.md). Scripts may rely
//! on them; they only ever get new values, never change meaning.

use jafari_core::control::ControlError;
use jafari_core::{CoreError, ErrorPayload};

pub const OK: u8 = 0;
/// Unexpected failure (I/O, database, internal).
pub const FAILURE: u8 = 1;
/// Wrong arguments or usage (clap uses 2 as well).
pub const USAGE: u8 = 2;
/// Profile, workspace, tunnel or snippet not found.
pub const NOT_FOUND: u8 = 3;
/// Network or SSH connection failure (DNS, refused, timeout, dropped).
pub const CONNECTION: u8 = 4;
/// Authentication failed, or credentials are needed and cannot be asked.
pub const AUTH: u8 = 5;
/// Host key unknown (not confirmed) or changed.
pub const HOST_KEY: u8 = 6;
/// The command needs a running Jafari Terminal Desktop.
pub const DESKTOP: u8 = 7;
/// Interrupted with Ctrl+C.
pub const INTERRUPTED: u8 = 130;

/// Exit code for a stable core error code.
pub fn for_code(code: &str) -> u8 {
    match code {
        "not_found" => NOT_FOUND,
        "validation.invalid" => USAGE,
        "ssh.auth_failed"
        | "ssh.password_required"
        | "ssh.passphrase_required"
        | "ssh.wrong_passphrase"
        | "ssh.key_unreadable"
        | "ssh.agent_unavailable"
        // The saved password cannot be read: credentials are needed.
        | "secrets.vault_locked"
        | "secrets.vault_missing"
        | "secrets.wrong_master_password"
        | "secrets.no_storage" => AUTH,
        // Team mode: who you are and what this device may do.
        "team.not_signed_in"
        | "team.signed_out"
        | "team.login_denied"
        | "team.login_expired"
        | "team.device_pending"
        | "team.device_disabled"
        | "team.device_mismatch"
        | "team.device_key_missing"
        | "team.no_access"
        | "team.forbidden"
        | "team.proof_rejected"
        | "team.os_user_not_allowed"
        | "team.certificate_expired"
        | "team.keychain_unavailable"
        | "ssh.team_credential_invalid"
        // The gateway took the certificate but not the connection ticket.
        | "ssh.gateway_ticket_refused" => AUTH,
        "team.server_not_found" | "team.not_found" => NOT_FOUND,
        "team.invalid_url" | "team.insecure_url" | "team.already_signed_in" => USAGE,
        "team.login_cancelled" => INTERRUPTED,
        "team.unreachable"
        | "team.tls"
        | "team.server_error"
        | "team.rate_limited"
        | "team.protocol"
        | "team.api_version"
        | "team.certificate_unavailable"
        | "team.gateway_ticket_unavailable" => CONNECTION,
        // A team server that cannot prove it belongs to the space.
        "ssh.team_host_untrusted" | "team.no_host_ca" => HOST_KEY,
        c if c.starts_with("ssh.hostkey") => HOST_KEY,
        c if c.starts_with("ssh.") || c.starts_with("tunnel.") => CONNECTION,
        _ => FAILURE,
    }
}

/// An error on its way to the user: message on stderr, then exit.
#[derive(Debug)]
pub struct CliError {
    pub code: u8,
    pub message: String,
}

impl CliError {
    pub fn new(code: u8, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn payload(p: &ErrorPayload) -> Self {
        Self::new(for_code(&p.code), format!("{} [{}]", p.message, p.code))
    }
}

impl From<CoreError> for CliError {
    fn from(e: CoreError) -> Self {
        Self::payload(&e.payload())
    }
}

impl From<ControlError> for CliError {
    fn from(e: ControlError) -> Self {
        match e {
            ControlError::NotRunning => Self::new(
                DESKTOP,
                "Jafari Terminal Desktop is not running (this command needs it; start Jafari Terminal Desktop first)",
            ),
            ControlError::Remote(p) => Self::payload(&p),
            ControlError::Io(m) => Self::new(
                FAILURE,
                format!("cannot talk to Jafari Terminal Desktop: {m}"),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes() {
        assert_eq!(for_code("not_found"), NOT_FOUND);
        assert_eq!(for_code("ssh.hostkey_unknown"), HOST_KEY);
        assert_eq!(for_code("ssh.hostkey_changed"), HOST_KEY);
        assert_eq!(for_code("ssh.auth_failed"), AUTH);
        assert_eq!(for_code("ssh.password_required"), AUTH);
        assert_eq!(for_code("secrets.vault_locked"), AUTH);
        assert_eq!(for_code("secrets.wrong_master_password"), AUTH);
        assert_eq!(for_code("ssh.disconnected"), CONNECTION);
        assert_eq!(for_code("ssh.refused"), CONNECTION);
        assert_eq!(for_code("ssh.timeout"), CONNECTION);
        assert_eq!(for_code("validation.invalid"), USAGE);
        assert_eq!(for_code("storage.failure"), FAILURE);
        assert_eq!(for_code("team.not_signed_in"), AUTH);
        assert_eq!(for_code("team.device_pending"), AUTH);
        assert_eq!(for_code("team.certificate_expired"), AUTH);
        assert_eq!(for_code("team.unreachable"), CONNECTION);
        assert_eq!(for_code("team.gateway_ticket_unavailable"), CONNECTION);
        assert_eq!(for_code("ssh.gateway_ticket_refused"), AUTH);
        assert_eq!(for_code("team.server_not_found"), NOT_FOUND);
        assert_eq!(for_code("team.insecure_url"), USAGE);
        assert_eq!(for_code("team.login_cancelled"), INTERRUPTED);
        assert_eq!(for_code("ssh.team_host_untrusted"), HOST_KEY);
        let e: CliError = ControlError::NotRunning.into();
        assert_eq!(e.code, DESKTOP);
    }
}
