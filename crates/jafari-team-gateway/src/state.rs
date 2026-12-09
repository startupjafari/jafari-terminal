//! The state directory: the gateway's SSH host key, its Team Server token
//! and where it is enrolled. Secrets are written with mode 0600 into a
//! directory with mode 0700, atomically (temporary file, then rename).

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const HOST_KEY: &str = "host_key";
const TOKEN: &str = "token";
const ENROLLMENT: &str = "enrollment.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Enrollment {
    pub server: String,
    pub gateway_id: String,
    pub enrolled_at: i64,
}

#[derive(Clone, Debug)]
pub struct StateDir {
    root: PathBuf,
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    let _ = fs::remove_file(&tmp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp, path)
}

impl StateDir {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn create(&self) -> std::io::Result<()> {
        fs::create_dir_all(&self.root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    pub fn enrollment(&self) -> Result<Option<Enrollment>, String> {
        match fs::read(self.root.join(ENROLLMENT)) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| format!("{ENROLLMENT}: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{ENROLLMENT}: {e}")),
        }
    }

    pub fn token(&self) -> Result<String, String> {
        fs::read_to_string(self.root.join(TOKEN))
            .map(|t| t.trim().to_owned())
            .map_err(|e| format!("cannot read the gateway token: {e} (not enrolled?)"))
    }

    /// The host key, created on first use.
    pub fn host_key(&self) -> Result<russh::keys::PrivateKey, String> {
        let path = self.root.join(HOST_KEY);
        match fs::read_to_string(&path) {
            Ok(text) => russh::keys::PrivateKey::from_openssh(text.trim())
                .map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let key = jafari_team_ca::generate_ed25519("jafari-team-gateway")
                    .map_err(|e| e.to_string())?;
                let text = key
                    .to_openssh(russh::keys::ssh_key::LineEnding::LF)
                    .map_err(|e| e.to_string())?;
                self.create().map_err(|e| e.to_string())?;
                write_private(&path, text.as_bytes()).map_err(|e| e.to_string())?;
                Ok(key)
            }
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn save(&self, enrollment: &Enrollment, token: &str) -> Result<(), String> {
        self.create().map_err(|e| e.to_string())?;
        write_private(&self.root.join(TOKEN), token.as_bytes()).map_err(|e| e.to_string())?;
        let json = serde_json::to_vec_pretty(enrollment).map_err(|e| e.to_string())?;
        write_private(&self.root.join(ENROLLMENT), &json).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_token_are_private_and_stable() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::new(&dir.path().join("state"));
        assert_eq!(state.enrollment().unwrap(), None);
        assert!(state.token().is_err());
        let key = state.host_key().unwrap();
        assert_eq!(state.host_key().unwrap().public_key(), key.public_key());
        let e = Enrollment {
            server: "https://team.example".into(),
            gateway_id: "g1".into(),
            enrolled_at: 1,
        };
        state.save(&e, "jtg_secret\n").unwrap();
        assert_eq!(state.enrollment().unwrap(), Some(e));
        assert_eq!(state.token().unwrap(), "jtg_secret");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for f in [HOST_KEY, TOKEN, ENROLLMENT] {
                let mode = fs::metadata(state.root().join(f))
                    .unwrap()
                    .permissions()
                    .mode();
                assert_eq!(mode & 0o777, 0o600, "{f}");
            }
            let mode = fs::metadata(state.root()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
    }
}
