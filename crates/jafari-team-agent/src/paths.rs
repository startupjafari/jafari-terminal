//! Every file the agent touches, derived from one root prefix.

use std::path::{Path, PathBuf};

/// Name of the sshd drop-in. `50-` sorts it before distribution files that
/// are meant to be overridable (`60-cloudimg-settings.conf` …): sshd keeps
/// the first value it reads for a keyword.
pub const DROPIN_NAME: &str = "50-jafari-team.conf";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Paths {
    root: PathBuf,
}

impl Paths {
    /// `root` is `/` on a real server and a temporary directory in tests.
    ///
    /// The paths are written into sshd's configuration unquoted, so a root
    /// with white space, quotes or `#` is refused.
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, String> {
        let root = root.into();
        if !root.is_absolute() {
            return Err(format!(
                "--root must be an absolute path: {}",
                root.display()
            ));
        }
        let Some(text) = root.to_str() else {
            return Err("--root must be valid UTF-8".into());
        };
        if text.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '#' | '%' | '\\')
        }) {
            return Err(format!(
                "--root must not contain white space, quotes, '#', '%' or '\\': {text}"
            ));
        }
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// True on a real server (root prefix `/`).
    pub fn is_system_root(&self) -> bool {
        self.root == Path::new("/")
    }

    /// `abs` as seen under the root prefix.
    pub fn at(&self, abs: &str) -> PathBuf {
        self.root.join(abs.trim_start_matches('/'))
    }

    pub fn ssh_dir(&self) -> PathBuf {
        self.at("/etc/ssh")
    }
    pub fn sshd_config(&self) -> PathBuf {
        self.at("/etc/ssh/sshd_config")
    }
    pub fn dropin_dir(&self) -> PathBuf {
        self.at("/etc/ssh/sshd_config.d")
    }
    pub fn dropin(&self) -> PathBuf {
        self.dropin_dir().join(DROPIN_NAME)
    }
    pub fn team_dir(&self) -> PathBuf {
        self.at("/etc/ssh/jafari-team")
    }
    pub fn user_ca(&self) -> PathBuf {
        self.team_dir().join("user_ca.pub")
    }
    pub fn krl(&self) -> PathBuf {
        self.team_dir().join("revoked.krl")
    }
    pub fn principals_dir(&self) -> PathBuf {
        self.team_dir().join("principals")
    }
    pub fn host_key_pub(&self) -> PathBuf {
        self.at("/etc/ssh/ssh_host_ed25519_key.pub")
    }
    pub fn host_cert(&self) -> PathBuf {
        self.at("/etc/ssh/ssh_host_ed25519_key-cert.pub")
    }

    pub fn state_dir(&self) -> PathBuf {
        self.at("/var/lib/jafari-team-agent")
    }
    pub fn state_file(&self) -> PathBuf {
        self.state_dir().join("state.json")
    }
    pub fn spool_file(&self) -> PathBuf {
        self.state_dir().join("spool.json")
    }
    /// Copy of the CA bundle the Team Server's certificate is pinned to.
    pub fn server_ca_file(&self) -> PathBuf {
        self.state_dir().join("server-ca.pem")
    }

    pub fn sshd_pid_files(&self) -> [PathBuf; 2] {
        [self.at("/run/sshd.pid"), self.at("/var/run/sshd.pid")]
    }
    pub fn journal_dir(&self) -> PathBuf {
        self.at("/run/systemd/journal")
    }
    pub fn auth_logs(&self) -> [PathBuf; 2] {
        [self.at("/var/log/auth.log"), self.at("/var/log/secure")]
    }
}

/// `path` as text for sshd's configuration and for messages.
pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_root_gives_the_documented_paths() {
        let p = Paths::new("/").unwrap();
        assert!(p.is_system_root());
        assert_eq!(text(&p.user_ca()), "/etc/ssh/jafari-team/user_ca.pub");
        assert_eq!(text(&p.krl()), "/etc/ssh/jafari-team/revoked.krl");
        assert_eq!(
            text(&p.dropin()),
            "/etc/ssh/sshd_config.d/50-jafari-team.conf"
        );
        assert_eq!(
            text(&p.host_cert()),
            "/etc/ssh/ssh_host_ed25519_key-cert.pub"
        );
        assert_eq!(
            text(&p.state_file()),
            "/var/lib/jafari-team-agent/state.json"
        );
    }

    #[test]
    fn everything_stays_under_a_test_root() {
        let p = Paths::new("/tmp/x").unwrap();
        assert!(!p.is_system_root());
        assert_eq!(text(&p.krl()), "/tmp/x/etc/ssh/jafari-team/revoked.krl");
    }

    #[test]
    fn roots_that_cannot_be_written_into_sshd_config_are_refused() {
        assert!(Paths::new("relative").is_err());
        assert!(Paths::new("/tmp/a b").is_err());
        assert!(Paths::new("/tmp/a#b").is_err());
        assert!(Paths::new("/tmp/a\"b").is_err());
    }
}
