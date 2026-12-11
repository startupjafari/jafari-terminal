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
    // ── phase 3 ──
    ca_backend: Option<String>,
    pkcs11_module: Option<String>,
    pkcs11_token_label: Option<String>,
    pkcs11_slot: Option<u64>,
    pkcs11_pin_file: Option<String>,
    pkcs11_key_type: Option<String>,
    pkcs11_user_ca_label: Option<String>,
    pkcs11_host_ca_label: Option<String>,
    ca_issue_limit_per_minute: Option<u32>,
    tls_cert: Option<String>,
    tls_key: Option<String>,
    webauthn_require_uv: Option<bool>,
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
    /// Where new CA keys are made and kept (TD-005).
    pub ca_backend: CaBackend,
    /// Most certificates one CA signs in a minute; 0 = no limit.
    pub ca_issue_limit_per_minute: u32,
    /// Built-in TLS: PEM certificate chain and private key. None = plain
    /// HTTP behind a reverse proxy (the default).
    pub tls: Option<TlsFiles>,
    /// WebAuthn sign-ins and registrations must carry user verification
    /// (PIN or biometrics on the key), not only presence.
    pub webauthn_require_uv: bool,
}

/// Where CA private keys live.
#[derive(Clone, Debug, Default)]
pub enum CaBackend {
    /// Sealed with the server secret in PostgreSQL.
    #[default]
    Sealed,
    /// Inside a PKCS#11 token (HSM).
    Pkcs11(Pkcs11Settings),
}

#[derive(Clone, Debug)]
pub struct Pkcs11Settings {
    /// Module path, token and PIN (the PIN is hidden from `Debug`).
    pub token: jafari_team_ca::pkcs11::TokenConfig,
    /// `None` = the best the token offers (Ed25519, else ECDSA P-256).
    pub key_type: Option<jafari_team_ca::pkcs11::KeyAlg>,
    /// Label of the user / host CA key: used if the token already holds a
    /// key under it at `init`, otherwise generated under it. Keys made by a
    /// rotation get this label plus a suffix.
    pub user_ca_label: String,
    pub host_ca_label: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TlsFiles {
    pub cert: PathBuf,
    pub key: PathBuf,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("listen", &self.listen)
            .field("public_url", &self.public_url)
            .field("admin_dir", &self.admin_dir)
            .field("trusted_proxy_hops", &self.trusted_proxy_hops)
            .field("local_login", &self.local_login)
            .field("ca_backend", &self.ca_backend)
            .field("tls", &self.tls)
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

/// Certificates one CA may sign per minute unless configured: far above a
/// morning sign-in wave of a large team, far below a runaway script.
pub const DEFAULT_CA_ISSUE_LIMIT_PER_MINUTE: u32 = 1000;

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

        let ca_backend = match var("JAFARI_TEAM_CA_BACKEND")
            .or(file.ca_backend)
            .as_deref()
            .unwrap_or("sealed")
        {
            "sealed" | "file" => CaBackend::Sealed,
            "pkcs11" => {
                use jafari_team_ca::pkcs11::{KeyAlg, TokenConfig, TokenRef};
                let module = var("JAFARI_TEAM_PKCS11_MODULE")
                    .or(file.pkcs11_module)
                    .ok_or(ConfigError::Missing(
                        "PKCS#11 module",
                        "JAFARI_TEAM_PKCS11_MODULE",
                    ))?;
                let slot = match var("JAFARI_TEAM_PKCS11_SLOT") {
                    Some(v) => Some(v.parse::<u64>().map_err(|_| {
                        ConfigError::Invalid("PKCS#11 slot", format!("`{v}` is not a number"))
                    })?),
                    None => file.pkcs11_slot,
                };
                let token = match (
                    var("JAFARI_TEAM_PKCS11_TOKEN_LABEL").or(file.pkcs11_token_label),
                    slot,
                ) {
                    (Some(label), None) => TokenRef::Label(label),
                    (None, Some(slot)) => TokenRef::Slot(slot),
                    _ => {
                        return Err(ConfigError::Invalid(
                            "PKCS#11 token",
                            "set exactly one of JAFARI_TEAM_PKCS11_TOKEN_LABEL and \
                             JAFARI_TEAM_PKCS11_SLOT"
                                .into(),
                        ));
                    }
                };
                // Like the server secret: the environment or a file, never
                // the TOML file and never a command-line argument.
                let pin = match (
                    var("JAFARI_TEAM_PKCS11_PIN"),
                    var("JAFARI_TEAM_PKCS11_PIN_FILE").or(file.pkcs11_pin_file),
                ) {
                    (Some(p), None) => p,
                    (None, Some(path)) => std::fs::read_to_string(&path)
                        .map_err(|e| ConfigError::Read(path, e.to_string()))?
                        .trim_end_matches(['\r', '\n'])
                        .to_owned(),
                    (Some(_), Some(_)) => {
                        return Err(ConfigError::Invalid(
                            "PKCS#11 PIN",
                            "set only one of JAFARI_TEAM_PKCS11_PIN and \
                             JAFARI_TEAM_PKCS11_PIN_FILE"
                                .into(),
                        ));
                    }
                    (None, None) => {
                        return Err(ConfigError::Missing(
                            "PKCS#11 PIN",
                            "JAFARI_TEAM_PKCS11_PIN_FILE or JAFARI_TEAM_PKCS11_PIN",
                        ));
                    }
                };
                if pin.is_empty() {
                    return Err(ConfigError::Invalid("PKCS#11 PIN", "is empty".into()));
                }
                let key_type = match var("JAFARI_TEAM_PKCS11_KEY_TYPE")
                    .or(file.pkcs11_key_type)
                    .as_deref()
                    .unwrap_or("auto")
                {
                    "auto" => None,
                    other => Some(KeyAlg::parse(other).ok_or_else(|| {
                        ConfigError::Invalid(
                            "PKCS#11 key type",
                            "must be auto, ed25519, ecdsa-p256 or ecdsa-p384".into(),
                        )
                    })?),
                };
                let label = |v: Option<String>, default: &str| -> Result<String, ConfigError> {
                    let l = v.unwrap_or_else(|| default.to_owned());
                    if l.is_empty() || l.len() > 48 || !l.is_ascii() {
                        return Err(ConfigError::Invalid(
                            "PKCS#11 key label",
                            format!("`{l}` must be 1..48 ASCII characters"),
                        ));
                    }
                    Ok(l)
                };
                let user_ca_label = label(
                    var("JAFARI_TEAM_PKCS11_USER_CA_LABEL").or(file.pkcs11_user_ca_label),
                    "jafari-team-user-ca",
                )?;
                let host_ca_label = label(
                    var("JAFARI_TEAM_PKCS11_HOST_CA_LABEL").or(file.pkcs11_host_ca_label),
                    "jafari-team-host-ca",
                )?;
                if user_ca_label == host_ca_label {
                    return Err(ConfigError::Invalid(
                        "PKCS#11 key label",
                        "the user CA and the host CA need different labels".into(),
                    ));
                }
                CaBackend::Pkcs11(Pkcs11Settings {
                    token: TokenConfig {
                        module: PathBuf::from(module),
                        token,
                        pin: Zeroizing::new(pin),
                    },
                    key_type,
                    user_ca_label,
                    host_ca_label,
                })
            }
            other => {
                return Err(ConfigError::Invalid(
                    "CA backend",
                    format!("`{other}` is not `sealed` or `pkcs11`"),
                ));
            }
        };

        let tls = match (
            var("JAFARI_TEAM_TLS_CERT").or(file.tls_cert),
            var("JAFARI_TEAM_TLS_KEY").or(file.tls_key),
        ) {
            (Some(cert), Some(key)) => Some(TlsFiles {
                cert: PathBuf::from(cert),
                key: PathBuf::from(key),
            }),
            (None, None) => None,
            _ => {
                return Err(ConfigError::Invalid(
                    "TLS",
                    "set both JAFARI_TEAM_TLS_CERT and JAFARI_TEAM_TLS_KEY, or neither".into(),
                ));
            }
        };
        // The server itself speaks TLS: clients must be sent to https://.
        if tls.is_some() && plain_http {
            return Err(ConfigError::Invalid(
                "public URL",
                format!(
                    "`{public_url}` is http:// but built-in TLS is on: use the https:// address \
                     people and agents reach this server at"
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
            ca_backend,
            ca_issue_limit_per_minute: number(
                "CA issuance limit",
                var("JAFARI_TEAM_CA_ISSUE_LIMIT_PER_MINUTE"),
            )?
            .or(file.ca_issue_limit_per_minute)
            .unwrap_or(DEFAULT_CA_ISSUE_LIMIT_PER_MINUTE),
            tls,
            webauthn_require_uv: flag(
                "WebAuthn user verification",
                var("JAFARI_TEAM_WEBAUTHN_REQUIRE_UV"),
            )?
            .or(file.webauthn_require_uv)
            .unwrap_or(false),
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

    fn base_env(extra: &[(&str, &str)]) -> HashMap<String, String> {
        let mut pairs = vec![
            ("JAFARI_TEAM_PUBLIC_URL", "https://team.acme.test"),
            ("JAFARI_TEAM_DATABASE_URL", "postgres://x/y"),
            ("JAFARI_TEAM_SECRET", SECRET),
        ];
        pairs.extend_from_slice(extra);
        env(&pairs)
    }

    #[test]
    fn ca_backend_defaults_to_sealed_and_parses_pkcs11() {
        let c = Config::from_sources(None, &base_env(&[])).unwrap();
        assert!(matches!(c.ca_backend, CaBackend::Sealed));
        assert_eq!(
            c.ca_issue_limit_per_minute,
            DEFAULT_CA_ISSUE_LIMIT_PER_MINUTE
        );

        let dir = tempfile::tempdir().unwrap();
        let pin_file = dir.path().join("pin");
        std::fs::write(&pin_file, "1234-hsm-pin\n").unwrap();
        let pin_path = pin_file.to_str().unwrap();
        let hsm = [
            ("JAFARI_TEAM_CA_BACKEND", "pkcs11"),
            (
                "JAFARI_TEAM_PKCS11_MODULE",
                "/usr/lib/softhsm/libsofthsm2.so",
            ),
            ("JAFARI_TEAM_PKCS11_TOKEN_LABEL", "jafari-ca"),
            ("JAFARI_TEAM_PKCS11_PIN_FILE", pin_path),
            ("JAFARI_TEAM_PKCS11_KEY_TYPE", "ecdsa-p256"),
            ("JAFARI_TEAM_CA_ISSUE_LIMIT_PER_MINUTE", "50"),
        ];
        let c = Config::from_sources(None, &base_env(&hsm)).unwrap();
        let CaBackend::Pkcs11(p) = &c.ca_backend else {
            panic!("pkcs11 expected");
        };
        assert_eq!(p.token.pin.as_str(), "1234-hsm-pin");
        assert_eq!(
            p.token.token,
            jafari_team_ca::pkcs11::TokenRef::Label("jafari-ca".into())
        );
        assert_eq!(p.key_type, Some(jafari_team_ca::pkcs11::KeyAlg::EcdsaP256));
        assert_eq!(p.user_ca_label, "jafari-team-user-ca");
        assert_eq!(p.host_ca_label, "jafari-team-host-ca");
        assert_eq!(c.ca_issue_limit_per_minute, 50);
        // The PIN never shows up in a log line of the configuration.
        assert!(!format!("{c:?}").contains("1234-hsm-pin"));

        let without = |drop: &str| {
            let pairs: Vec<_> = hsm.iter().copied().filter(|(k, _)| *k != drop).collect();
            Config::from_sources(None, &base_env(&pairs))
        };
        assert!(matches!(
            without("JAFARI_TEAM_PKCS11_PIN_FILE"),
            Err(ConfigError::Missing("PKCS#11 PIN", _))
        ));
        assert!(matches!(
            without("JAFARI_TEAM_PKCS11_MODULE"),
            Err(ConfigError::Missing("PKCS#11 module", _))
        ));
        assert!(matches!(
            without("JAFARI_TEAM_PKCS11_TOKEN_LABEL"),
            Err(ConfigError::Invalid("PKCS#11 token", _))
        ));
        let mut both = hsm.to_vec();
        both.push(("JAFARI_TEAM_PKCS11_SLOT", "0"));
        assert!(Config::from_sources(None, &base_env(&both)).is_err());
        let mut same = hsm.to_vec();
        same.push(("JAFARI_TEAM_PKCS11_HOST_CA_LABEL", "jafari-team-user-ca"));
        assert!(Config::from_sources(None, &base_env(&same)).is_err());
        let mut bad = hsm.to_vec();
        bad.push(("JAFARI_TEAM_PKCS11_KEY_TYPE", "rsa"));
        let bad: HashMap<_, _> = base_env(&bad);
        assert!(Config::from_sources(None, &bad).is_err());
        assert!(
            Config::from_sources(None, &base_env(&[("JAFARI_TEAM_CA_BACKEND", "vault")])).is_err()
        );
        // The PIN itself is not a key of the TOML file.
        assert!(Config::from_sources(Some("pkcs11_pin = \"1\""), &base_env(&[])).is_err());
    }

    #[test]
    fn tls_needs_both_files_and_an_https_public_url() {
        let c = Config::from_sources(
            None,
            &base_env(&[
                ("JAFARI_TEAM_TLS_CERT", "/etc/jafari/tls.crt"),
                ("JAFARI_TEAM_TLS_KEY", "/etc/jafari/tls.key"),
            ]),
        )
        .unwrap();
        assert_eq!(
            c.tls,
            Some(TlsFiles {
                cert: "/etc/jafari/tls.crt".into(),
                key: "/etc/jafari/tls.key".into(),
            })
        );
        assert!(c.is_https());
        assert!(matches!(
            Config::from_sources(None, &base_env(&[("JAFARI_TEAM_TLS_CERT", "/x.crt")])),
            Err(ConfigError::Invalid("TLS", _))
        ));
        // A TLS listener with an http:// public URL sends clients to the
        // wrong scheme: refused, even on loopback and with the override.
        for url in ["http://localhost:8443", "http://team.lan"] {
            let e = Config::from_sources(
                None,
                &env(&[
                    ("JAFARI_TEAM_PUBLIC_URL", url),
                    ("JAFARI_TEAM_DATABASE_URL", "postgres://x/y"),
                    ("JAFARI_TEAM_SECRET", SECRET),
                    ("JAFARI_TEAM_TLS_CERT", "/x.crt"),
                    ("JAFARI_TEAM_TLS_KEY", "/x.key"),
                    (PLAIN_HTTP_OVERRIDE, "true"),
                ]),
            )
            .unwrap_err();
            assert!(e.to_string().contains("built-in TLS"), "{e}");
        }
        let c = Config::from_sources(
            Some("tls_cert = \"/a.crt\"\ntls_key = \"/a.key\"\nwebauthn_require_uv = true"),
            &base_env(&[]),
        )
        .unwrap();
        assert!(c.tls.is_some() && c.webauthn_require_uv);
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
