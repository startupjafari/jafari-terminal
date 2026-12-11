//! The agent's own state: where the Team Server is, the agent token and the
//! versions last applied. One JSON file, readable by root only.

use std::fmt;
use std::io;

use serde::{Deserialize, Serialize};

use crate::fsutil::{self, MODE_PRIVATE_DIR, MODE_PRIVATE_FILE};
use crate::paths::Paths;

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    /// Base URL of the Team Server, as given to `enroll`.
    pub server_url: String,
    pub server_id: String,
    /// Bearer token of this agent. Never printed, never logged.
    pub agent_token: String,
    /// Plain HTTP to a loopback address (tests, local development).
    pub insecure_http: bool,
    /// The Team Server certificate must chain to `server-ca.pem` in the
    /// state directory instead of the system roots.
    pub pinned_ca: bool,
    pub enrolled_at: i64,
    /// `unenroll` has started: the service must not write anything again.
    pub unenrolling: bool,

    /// Versions of the last bundle that is fully in effect.
    pub config_version: u64,
    pub krl_version: u64,
    /// `sshd -t` passed after the last write.
    pub sshd_ok: bool,
    pub sshd_version: String,
    /// sshd configuration is written and valid but sshd has not reloaded it.
    pub reload_pending: bool,
    /// The host certificate file was written by the agent (so it may remove it).
    pub host_cert_managed: bool,
    pub poll_interval_secs: u32,

    /// The Team Server asks for certificates-only logins
    /// (`enforceCertificatesOnly`).
    pub enforce_wanted: bool,
    /// The certificates-only settings are in the drop-in and in effect.
    pub enforcing: bool,
    /// Wanted but not in effect: `pending: …` or `not in effect: …`. In
    /// effect: the exceptions that remain. Empty when there is nothing to
    /// say. See [`crate::enforce::describe`].
    pub enforce_note: String,
    /// Not before this time is a conflicting sshd configuration tried again.
    pub enforce_retry_at: Option<i64>,
    /// When the CA keys or principals files last changed.
    pub trust_changed_at: Option<i64>,
    /// `SHA256:…` of the user CA keys in effect.
    pub user_ca_fingerprints: Vec<String>,

    /// What has been done about live sessions with a revoked credential.
    pub terminations: Vec<crate::terminate::Mark>,
    /// Version of the revocation list the live sessions were last checked
    /// against.
    pub sessions_checked_krl: u64,

    /// Last time the Team Server answered the bundle request (200 or 304):
    /// the moment this server's revocation list was last known current.
    pub last_poll_at: Option<i64>,
    /// When the revocation list in effect was written.
    pub krl_applied_at: Option<i64>,

    /// Last error applying a bundle; empty when fine.
    pub last_error: String,
    /// Last error talking to the Team Server; empty when fine.
    pub last_server_error: String,
    pub last_contact_at: Option<i64>,
    pub last_applied_at: Option<i64>,
}

impl fmt::Debug for State {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("State")
            .field("server_url", &self.server_url)
            .field("server_id", &self.server_id)
            .field("agent_token", &"<redacted>")
            .field("config_version", &self.config_version)
            .field("krl_version", &self.krl_version)
            .field("sshd_ok", &self.sshd_ok)
            .field("reload_pending", &self.reload_pending)
            .field("last_error", &self.last_error)
            .finish_non_exhaustive()
    }
}

impl State {
    pub fn is_enrolled(&self) -> bool {
        !self.unenrolling && !self.server_id.is_empty() && !self.agent_token.is_empty()
    }

    /// `None` when the agent has never been enrolled.
    pub fn load(paths: &Paths) -> io::Result<Option<Self>> {
        let Some(bytes) = fsutil::read_opt(&paths.state_file())? else {
            return Ok(None);
        };
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("state file: {e}")))
    }

    pub fn save(&self, paths: &Paths) -> io::Result<()> {
        fsutil::ensure_dir(&paths.state_dir(), MODE_PRIVATE_DIR)?;
        let json = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        fsutil::write_atomic(&paths.state_file(), &json, MODE_PRIVATE_FILE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn round_trip_is_private_and_debug_hides_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path()).unwrap();
        assert_eq!(State::load(&paths).unwrap(), None);
        let state = State {
            server_url: "https://team.example".into(),
            server_id: "srv-1".into(),
            agent_token: "s3cret-token".into(),
            krl_version: 4,
            ..Default::default()
        };
        state.save(&paths).unwrap();
        assert_eq!(State::load(&paths).unwrap(), Some(state.clone()));
        let mode = |p| std::fs::metadata(p).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode(paths.state_file()), 0o600);
        assert_eq!(mode(paths.state_dir()), 0o700);
        assert!(!format!("{state:?}").contains("s3cret-token"));
        assert!(state.is_enrolled());
        assert!(!State::default().is_enrolled());
    }

    #[test]
    fn a_damaged_state_file_is_an_error_not_a_silent_reset() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path()).unwrap();
        std::fs::create_dir_all(paths.state_dir()).unwrap();
        std::fs::write(paths.state_file(), b"{ nope").unwrap();
        assert!(State::load(&paths).is_err());
    }
}
