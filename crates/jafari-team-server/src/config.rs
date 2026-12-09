//! Configuration: an optional TOML file, overridden by `JAFARI_TEAM_*`
//! environment variables. The server secret is never part of `Debug` output.

use std::collections::HashMap;
use std::fmt;
use std::net::SocketAddr;
use std::path::PathBuf;

use serde::Deserialize;
use zeroize::Zeroizing;

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("cannot read {0}: {1}")]
    Read(String, String),
    #[error("{0}: {1}")]
    Invalid(&'static str, String),
    #[error("{0} is required (set {1})")]
    Missing(&'static str, &'static str),
}

/// Keys of the TOML file; every one has an environment twin.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    listen: Option<String>,
    public_url: Option<String>,
    database_url: Option<String>,
    secret_file: Option<String>,
    admin_dir: Option<String>,
    db_max_connections: Option<u32>,
    trusted_proxy_hops: Option<u8>,
    local_login: Option<bool>,
    dangerously_allow_plain_http_public_url: Option<bool>,
    agent_poll_interval_secs: Option<u32>,
    agent_install_command: Option<String>,
    oidc_extra_scopes: Option<String>,
    log_format: Option<String>,
}

#[derive(Clone)]
pub struct Config {
    pub listen: SocketAddr,
    /// Origin people and agents reach the server at, no trailing slash.
    pub public_url: String,
    pub database_url: String,
    /// Seals CA keys and other secrets in the database (crypto::SecretBox).
    pub secret: Zeroizing<String>,
    /// Built web admin (SPA) to serve at `/`; none = API only.
    pub admin_dir: Option<PathBuf>,
    pub db_max_connections: u32,
    /// Reverse proxies in front that append to `X-Forwarded-For`; 0 = use the
    /// socket address (the header is then ignored: clients can forge it).
    pub trusted_proxy_hops: u8,
    pub local_login: bool,
    /// The operator insisted on a plain-HTTP public URL that is not a
    /// loopback address. Shown to admins for as long as it is set.
    pub insecure_http_override: bool,
    pub agent_poll_interval_secs: u32,
    /// `{server}` and `{token}` are replaced. A custom command decides for
    /// itself where the token goes; the default keeps it off every command
    /// line.
    pub agent_install_command: String,
    pub oidc_extra_scopes: String,
    /// `text` or `json`.
    pub log_format: String,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("listen", &self.listen)
            .field("public_url", &self.public_url)
            .field("admin_dir", &self.admin_dir)
            .field("trusted_proxy_hops", &self.trusted_proxy_hops)
            .field("local_login", &self.local_login)
            .finish_non_exhaustive()
    }
}

/// Enrols the server and starts the service: after `enroll` alone nothing
/// would poll (the package enables the unit but starts it only once the
/// server is enrolled).
///
/// The one-time token is not an argument of any program: the shell feeds it
/// to the agent on standard input (a here-document read by `--token-stdin`),
/// so it never shows up in `ps`, `/proc/<pid>/cmdline` or process accounting.
pub const DEFAULT_INSTALL_COMMAND: &str = "sudo jafari-team-agent enroll --server {server} --token-stdin <<'JAFARI_TEAM_ENROLL_TOKEN' \
     && sudo systemctl enable --now jafari-team-agent\n{token}\nJAFARI_TEAM_ENROLL_TOKEN";

/// Environment variable (or `dangerously_allow_plain_http_public_url` in the
/// file) without which a plain-HTTP public URL on a non-loopback address is
/// refused: session tokens, passwords and enrolment tokens would cross the
/// network unencrypted.
pub const PLAIN_HTTP_OVERRIDE: &str = "JAFARI_TEAM_DANGEROUSLY_ALLOW_PLAIN_HTTP_PUBLIC_URL";

fn is_loopback_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

impl Config {
    /// Reads the process environment; `config_path` (or `JAFARI_TEAM_CONFIG`)
    /// names the optional TOML file.
    pub fn load(config_path: Option<&str>) -> Result<Self, ConfigError> {
        let env: HashMap<String, String> = std::env::vars()
            .filter(|(k, _)| k.starts_with("JAFARI_TEAM_"))
            .collect();
        let path = config_path
            .map(str::to_owned)
            .or_else(|| env.get("JAFARI_TEAM_CONFIG").cloned());
        let file = match path {
            Some(p) => {
                Some(std::fs::read_to_string(&p).map_err(|e| ConfigError::Read(p, e.to_string()))?)
            }
            None => None,
        };
        Self::from_sources(file.as_deref(), &env)
    }

    pub fn from_sources(
        file: Option<&str>,
        env: &HashMap<String, String>,
    ) -> Result<Self, ConfigError> {
        let file: FileConfig = match file {
            Some(text) => toml::from_str(text)
                .map_err(|e| ConfigError::Invalid("configuration file", e.to_string()))?,
            None => FileConfig::default(),
        };
        let var = |name: &str| env.get(name).filter(|v| !v.is_empty()).cloned();

        let listen = var("JAFARI_TEAM_LISTEN")
            .or(file.listen)
            .unwrap_or_else(|| "127.0.0.1:8080".into());
        let listen = listen
            .parse()
            .map_err(|_| ConfigError::Invalid("listen", format!("`{listen}` is not addr:port")))?;

        let public_url = var("JAFARI_TEAM_PUBLIC_URL")
            .or(file.public_url)
            .ok_or(ConfigError::Missing("public URL", "JAFARI_TEAM_PUBLIC_URL"))?;
        let parsed = url::Url::parse(&public_url)
            .map_err(|e| ConfigError::Invalid("public URL", e.to_string()))?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err(ConfigError::Invalid(
                "public URL",
                "must be http(s)://host[:port]".into(),
            ));
        }
        let plain_http = parsed.scheme() == "http";
        let loopback = parsed.host_str().is_some_and(is_loopback_host);
        let public_url = public_url.trim_end_matches('/').to_owned();

        let database_url = var("JAFARI_TEAM_DATABASE_URL")
            .or(file.database_url)
            .ok_or(ConfigError::Missing(
                "database URL",
                "JAFARI_TEAM_DATABASE_URL",
            ))?;

        // The secret itself is accepted from the environment or a file only,
        // never from the TOML file, which tends to end up in backups and VCS.
        let secret = match (
            var("JAFARI_TEAM_SECRET"),
            var("JAFARI_TEAM_SECRET_FILE").or(file.secret_file),
        ) {
            (Some(s), _) => s,
            (None, Some(path)) => std::fs::read_to_string(&path)
                .map_err(|e| ConfigError::Read(path, e.to_string()))?
                .trim()
                .to_owned(),
            (None, None) => {
                return Err(ConfigError::Missing(
                    "server secret",
                    "JAFARI_TEAM_SECRET or JAFARI_TEAM_SECRET_FILE",
                ));
            }
        };
        if secret.len() < crate::crypto::MIN_SECRET_LEN {
            return Err(ConfigError::Invalid(
                "server secret",
                format!(
                    "must be at least {} characters of random data",
                    crate::crypto::MIN_SECRET_LEN
                ),
            ));
        }

        let number = |name: &'static str, v: Option<String>| -> Result<Option<u32>, ConfigError> {
            v.map(|s| {
                s.parse::<u32>()
                    .map_err(|_| ConfigError::Invalid(name, format!("`{s}` is not a number")))
            })
            .transpose()
        };
        let flag = |name: &'static str, v: Option<String>| -> Result<Option<bool>, ConfigError> {
            v.map(|s| match s.to_ascii_lowercase().as_str() {
                "1" | "true" | "yes" | "on" => Ok(true),
                "0" | "false" | "no" | "off" => Ok(false),
                _ => Err(ConfigError::Invalid(
                    name,
                    format!("`{s}` is not true/false"),
                )),
            })
            .transpose()
        };

        let log_format = var("JAFARI_TEAM_LOG_FORMAT")
            .or(file.log_format)
            .unwrap_or_else(|| "text".into());
        if !matches!(log_format.as_str(), "text" | "json") {
            return Err(ConfigError::Invalid(
                "log format",
                "must be `text` or `json`".into(),
            ));
        }

        let insecure_http_override = flag("plain-HTTP override", var(PLAIN_HTTP_OVERRIDE))?
            .or(file.dangerously_allow_plain_http_public_url)
            .unwrap_or(false);
        if plain_http && !loopback && !insecure_http_override {
            return Err(ConfigError::Invalid(
                "public URL",
                format!(
                    "`{public_url}` is plain http on a non-loopback address: passwords, session \
                     tokens and enrolment tokens would travel unencrypted. Put TLS in front and \
                     use https://, or, for a closed test network only, set {PLAIN_HTTP_OVERRIDE}=true"
                ),
            ));
        }

        Ok(Self {
            listen,
            public_url,
            database_url,
            secret: Zeroizing::new(secret),
            admin_dir: var("JAFARI_TEAM_ADMIN_DIR")
                .or(file.admin_dir)
                .map(PathBuf::from),
            db_max_connections: number(
                "database connections",
                var("JAFARI_TEAM_DB_MAX_CONNECTIONS"),
            )?
            .or(file.db_max_connections)
            .unwrap_or(10)
            .clamp(2, 200),
            trusted_proxy_hops: number(
                "trusted proxy hops",
                var("JAFARI_TEAM_TRUSTED_PROXY_HOPS"),
            )?
            .map(|n| n.min(8) as u8)
            .or(file.trusted_proxy_hops)
            .unwrap_or(0),
            local_login: flag("local login", var("JAFARI_TEAM_LOCAL_LOGIN"))?
                .or(file.local_login)
                .unwrap_or(true),
            insecure_http_override: insecure_http_override && plain_http && !loopback,
            agent_poll_interval_secs: number(
                "agent poll interval",
                var("JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS"),
            )?
            .or(file.agent_poll_interval_secs)
            .unwrap_or(30)
            .clamp(5, 3600),
            agent_install_command: var("JAFARI_TEAM_AGENT_INSTALL_COMMAND")
                .or(file.agent_install_command)
                .unwrap_or_else(|| DEFAULT_INSTALL_COMMAND.into()),
            oidc_extra_scopes: var("JAFARI_TEAM_OIDC_EXTRA_SCOPES")
                .or(file.oidc_extra_scopes)
                .unwrap_or_default(),
            log_format,
        })
    }

    pub fn is_https(&self) -> bool {
        self.public_url.starts_with("https://")
    }

    /// Host part of the public URL (syslog HOSTNAME, TOTP issuer fallback).
    pub fn public_host(&self) -> String {
        url::Url::parse(&self.public_url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
            .unwrap_or_else(|| "localhost".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn environment_overrides_file() {
        let file = r#"
            listen = "0.0.0.0:9000"
            public_url = "https://team.acme.test/"
            database_url = "postgres://file/db"
            trusted_proxy_hops = 1
        "#;
        let c = Config::from_sources(
            Some(file),
            &env(&[
                ("JAFARI_TEAM_SECRET", SECRET),
                ("JAFARI_TEAM_DATABASE_URL", "postgres://env/db"),
                ("JAFARI_TEAM_LOCAL_LOGIN", "false"),
            ]),
        )
        .unwrap();
        assert_eq!(c.listen.port(), 9000);
        assert_eq!(c.public_url, "https://team.acme.test");
        assert_eq!(c.database_url, "postgres://env/db");
        assert_eq!(c.trusted_proxy_hops, 1);
        assert!(!c.local_login && c.is_https());
        assert_eq!(c.public_host(), "team.acme.test");
        assert!(!format!("{c:?}").contains(SECRET));
        assert!(!format!("{c:?}").contains("postgres://"));
    }

    #[test]
    fn missing_and_invalid_values() {
        let base = [
            ("JAFARI_TEAM_PUBLIC_URL", "http://localhost:8080"),
            ("JAFARI_TEAM_DATABASE_URL", "postgres://x/y"),
        ];
        assert!(matches!(
            Config::from_sources(None, &env(&base)),
            Err(ConfigError::Missing("server secret", _))
        ));
        let mut short = base.to_vec();
        short.push(("JAFARI_TEAM_SECRET", "short"));
        assert!(matches!(
            Config::from_sources(None, &env(&short)),
            Err(ConfigError::Invalid("server secret", _))
        ));
        assert!(matches!(
            Config::from_sources(Some("secret = \"x\""), &env(&base)),
            Err(ConfigError::Invalid("configuration file", _))
        ));
        assert!(matches!(
            Config::from_sources(
                None,
                &env(&[
                    ("JAFARI_TEAM_PUBLIC_URL", "ftp://x"),
                    ("JAFARI_TEAM_DATABASE_URL", "postgres://x/y"),
                    ("JAFARI_TEAM_SECRET", SECRET),
                ])
            ),
            Err(ConfigError::Invalid("public URL", _))
        ));
    }

    #[test]
    fn plain_http_needs_a_loopback_address_or_the_loud_override() {
        let with = |url: &str, extra: &[(&str, &str)]| {
            let mut pairs = vec![
                ("JAFARI_TEAM_PUBLIC_URL", url),
                ("JAFARI_TEAM_DATABASE_URL", "postgres://x/y"),
                ("JAFARI_TEAM_SECRET", SECRET),
            ];
            pairs.extend_from_slice(extra);
            Config::from_sources(None, &env(&pairs))
        };
        for ok in [
            "http://localhost:8080",
            "http://127.0.0.1:8080",
            "http://[::1]:8080",
            "https://team.acme.test",
        ] {
            let c = with(ok, &[]).unwrap();
            assert!(!c.insecure_http_override, "{ok}");
        }
        for refused in [
            "http://team.acme.test",
            "http://10.0.0.5:8080",
            "http://localhost.evil.test",
        ] {
            let e = with(refused, &[]).unwrap_err();
            assert!(
                matches!(e, ConfigError::Invalid("public URL", _)),
                "{refused}"
            );
            assert!(e.to_string().contains(PLAIN_HTTP_OVERRIDE));
            let c = with(refused, &[(PLAIN_HTTP_OVERRIDE, "true")]).unwrap();
            assert!(c.insecure_http_override && !c.is_https());
        }
        // The override means nothing where it is not needed.
        let c = with("https://team.acme.test", &[(PLAIN_HTTP_OVERRIDE, "true")]).unwrap();
        assert!(!c.insecure_http_override);
        let file = "public_url = \"http://team.lan\"\ndatabase_url = \"postgres://x/y\"\n\
                    dangerously_allow_plain_http_public_url = true";
        let c = Config::from_sources(Some(file), &env(&[("JAFARI_TEAM_SECRET", SECRET)])).unwrap();
        assert!(c.insecure_http_override);
    }

    #[test]
    fn the_default_install_command_keeps_the_token_off_every_command_line() {
        let token = "jte_SECRET";
        let command = DEFAULT_INSTALL_COMMAND
            .replace("{server}", "https://team.acme.test")
            .replace("{token}", token);
        let mut lines = command.lines();
        let first = lines.next().unwrap();
        assert!(!first.contains(token), "{first}");
        assert!(first.contains("--token-stdin <<'JAFARI_TEAM_ENROLL_TOKEN'"));
        assert!(!command.contains("--token "));
        assert_eq!(lines.next(), Some(token));
        assert_eq!(lines.next(), Some("JAFARI_TEAM_ENROLL_TOKEN"));
        assert_eq!(lines.next(), None);
    }

    #[test]
    fn secret_from_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("secret");
        std::fs::write(&path, format!("{SECRET}\n")).unwrap();
        let c = Config::from_sources(
            None,
            &env(&[
                ("JAFARI_TEAM_PUBLIC_URL", "http://localhost:8080"),
                ("JAFARI_TEAM_DATABASE_URL", "postgres://x/y"),
                ("JAFARI_TEAM_SECRET_FILE", path.to_str().unwrap()),
            ]),
        )
        .unwrap();
        assert_eq!(c.secret.as_str(), SECRET);
    }
}
