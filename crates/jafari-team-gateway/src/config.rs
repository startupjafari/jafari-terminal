//! Configuration: a TOML file (default
//! `/etc/jafari-team-gateway/gateway.toml`, optional) and `JAFARI_GATEWAY_*`
//! environment variables, which win over the file.
//!
//! ```toml
//! server = "https://team.example.com"   # also saved at enrolment
//! listen = "0.0.0.0:2222"
//! state_dir = "/var/lib/jafari-team-gateway"
//! ca_file = "/etc/jafari-team-gateway/team-ca.pem"   # pin a private CA
//! max_sessions = 200
//! connect_timeout_secs = 10
//! ```

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

pub const DEFAULT_CONFIG: &str = "/etc/jafari-team-gateway/gateway.toml";
pub const DEFAULT_STATE_DIR: &str = "/var/lib/jafari-team-gateway";
pub const DEFAULT_LISTEN: &str = "0.0.0.0:2222";

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    server: Option<String>,
    listen: Option<String>,
    state_dir: Option<PathBuf>,
    ca_file: Option<PathBuf>,
    insecure_http: Option<bool>,
    max_sessions: Option<u32>,
    connect_timeout_secs: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    /// Team Server address; `None` means "the one saved at enrolment".
    pub server: Option<String>,
    pub listen: SocketAddr,
    pub state_dir: PathBuf,
    /// Trust only this CA (PEM) for the Team Server's TLS certificate.
    pub ca_file: Option<PathBuf>,
    /// `http://` to a loopback Team Server (tests only).
    pub insecure_http: bool,
    pub max_sessions: usize,
    pub connect_timeout: Duration,
}

fn truthy(v: &str) -> Result<bool, String> {
    match v.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" | "" => Ok(false),
        other => Err(format!("not a yes/no value: {other:?}")),
    }
}

impl Config {
    /// `path`: an explicit file must exist; the default one may be absent.
    pub fn load(path: Option<&Path>, env: &HashMap<String, String>) -> Result<Self, String> {
        let explicit = path
            .map(Path::to_path_buf)
            .or_else(|| env.get("JAFARI_GATEWAY_CONFIG").map(PathBuf::from));
        let file_path = explicit
            .clone()
            .unwrap_or_else(|| PathBuf::from(DEFAULT_CONFIG));
        let file: FileConfig = match std::fs::read_to_string(&file_path) {
            Ok(text) => {
                toml::from_str(&text).map_err(|e| format!("{}: {e}", file_path.display()))?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && explicit.is_none() => {
                FileConfig::default()
            }
            Err(e) => return Err(format!("cannot read {}: {e}", file_path.display())),
        };
        Self::from_parts(file, env)
    }

    /// Parses a TOML text (tests and `status`).
    pub fn from_toml(text: &str, env: &HashMap<String, String>) -> Result<Self, String> {
        let file: FileConfig = toml::from_str(text).map_err(|e| e.to_string())?;
        Self::from_parts(file, env)
    }

    fn from_parts(file: FileConfig, env: &HashMap<String, String>) -> Result<Self, String> {
        let var = |k: &str| env.get(&format!("JAFARI_GATEWAY_{k}")).cloned();
        let listen = var("LISTEN")
            .or(file.listen)
            .unwrap_or_else(|| DEFAULT_LISTEN.to_owned());
        let listen: SocketAddr = listen
            .parse()
            .map_err(|_| format!("listen: {listen:?} is not an address:port"))?;
        let insecure_http = match var("INSECURE_HTTP") {
            Some(v) => truthy(&v).map_err(|e| format!("JAFARI_GATEWAY_INSECURE_HTTP: {e}"))?,
            None => file.insecure_http.unwrap_or(false),
        };
        let max_sessions = match var("MAX_SESSIONS") {
            Some(v) => v
                .parse::<u32>()
                .map_err(|_| "JAFARI_GATEWAY_MAX_SESSIONS: not a number".to_owned())?,
            None => file.max_sessions.unwrap_or(200),
        };
        if !(1..=10_000).contains(&max_sessions) {
            return Err("max_sessions must be 1–10000".into());
        }
        let connect_timeout = match var("CONNECT_TIMEOUT_SECS") {
            Some(v) => v
                .parse::<u64>()
                .map_err(|_| "JAFARI_GATEWAY_CONNECT_TIMEOUT_SECS: not a number".to_owned())?,
            None => file.connect_timeout_secs.unwrap_or(10),
        };
        if !(1..=120).contains(&connect_timeout) {
            return Err("connect_timeout_secs must be 1–120".into());
        }
        Ok(Self {
            server: var("SERVER").or(file.server),
            listen,
            state_dir: var("STATE_DIR")
                .map(PathBuf::from)
                .or(file.state_dir)
                .unwrap_or_else(|| PathBuf::from(DEFAULT_STATE_DIR)),
            ca_file: var("CA_FILE").map(PathBuf::from).or(file.ca_file),
            insecure_http,
            max_sessions: max_sessions as usize,
            connect_timeout: Duration::from_secs(connect_timeout),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_then_environment() {
        let none = HashMap::new();
        let c = Config::from_toml("", &none).unwrap();
        assert_eq!(c.listen, DEFAULT_LISTEN.parse().unwrap());
        assert_eq!(c.state_dir, PathBuf::from(DEFAULT_STATE_DIR));
        assert!(!c.insecure_http && c.server.is_none() && c.max_sessions == 200);

        let file = "server = \"https://team.example\"\nlisten = \"127.0.0.1:2200\"\n";
        let env = HashMap::from([
            ("JAFARI_GATEWAY_LISTEN".to_owned(), "[::1]:2201".to_owned()),
            ("JAFARI_GATEWAY_INSECURE_HTTP".to_owned(), "1".to_owned()),
        ]);
        let c = Config::from_toml(file, &env).unwrap();
        assert_eq!(c.server.as_deref(), Some("https://team.example"));
        assert_eq!(c.listen, "[::1]:2201".parse().unwrap());
        assert!(c.insecure_http);

        assert!(Config::from_toml("listne = \"x\"", &none).is_err());
        assert!(Config::from_toml("listen = \"nowhere\"", &none).is_err());
        assert!(Config::from_toml("max_sessions = 0", &none).is_err());
    }

    #[test]
    fn an_explicit_file_must_exist() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("gateway.toml");
        assert!(Config::load(Some(&missing), &HashMap::new()).is_err());
        std::fs::write(&missing, "max_sessions = 3\n").unwrap();
        assert_eq!(
            Config::load(Some(&missing), &HashMap::new())
                .unwrap()
                .max_sessions,
            3
        );
    }
}
