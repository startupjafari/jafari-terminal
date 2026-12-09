//! Rows as the store keeps them. Times are Unix seconds, counters are `i64`
//! (PostgreSQL has no unsigned 64-bit integer); the HTTP layer converts to the
//! contract types of `jafari-team-proto`.

use jafari_team_proto::{
    DeviceStatus, Environment, LoginStatus, OsUser, Policy, Revocation, Role, ServerGroup,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Wire name of a contract enum (`Role::Admin` → `admin`), for text columns.
pub fn enum_str<T: Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

pub fn enum_parse<T: DeserializeOwned>(s: &str) -> Option<T> {
    serde_json::from_value(serde_json::Value::String(s.to_owned())).ok()
}

/// OIDC settings at rest: the client secret is sealed (`crypto::SecretBox`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OidcConfig {
    pub issuer: String,
    pub client_id: String,
    /// Sealed client secret; empty for a public client.
    pub client_secret_sealed: String,
    pub groups_claim: String,
    pub auto_provision: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiemConfig {
    pub kind: String,
    pub target: String,
    pub tls: bool,
    /// Sealed bearer token; empty when none.
    pub token_sealed: String,
}

/// The single space of this installation, with its counters.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceRow {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub require_device_approval: bool,
    pub personal_servers_allowed: bool,
    pub session_ttl_secs: i64,
    pub oidc: Option<OidcConfig>,
    pub siem: Option<SiemConfig>,
    /// Next certificate serial (user and host certificates share it).
    pub next_serial: i64,
    pub krl_version: i64,
    /// Source of agent configuration versions; only ever grows.
    pub config_version: i64,
    /// `config_version` at the last change of the CA set.
    pub ca_version: i64,
    pub created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaRow {
    pub id: String,
    /// `user` or `host`.
    pub kind: String,
    pub public_key: String,
    pub fingerprint: String,
    /// `file` (sealed key in `sealed_key`) or, later, `pkcs11`.
    pub signer: String,
    pub sealed_key: String,
    pub created_at: i64,
    pub active: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemberRow {
    pub id: String,
    pub login: String,
    pub email: String,
    pub display_name: String,
    pub role: Role,
    pub active: bool,
    pub idp_groups: Vec<String>,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub password_hash: Option<String>,
    pub must_change_password: bool,
    pub totp_secret_sealed: Option<String>,
    pub totp_confirmed: bool,
    /// Last accepted TOTP time step: a code is never accepted twice.
    pub totp_last_step: i64,
    pub oidc_subject: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRow {
    pub id: String,
    pub member_id: String,
    pub token_hash: String,
    pub client: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
}

/// A login started by a Terminal/CLI and finished in a browser.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoginRow {
    pub id: String,
    pub poll_hash: String,
    pub user_code: String,
    pub client: String,
    pub client_version: String,
    pub status: LoginStatus,
    pub member_id: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    /// The session was handed out by a poll already.
    pub consumed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OidcStateRow {
    pub state_hash: String,
    pub nonce: String,
    pub verifier: String,
    pub login_id: Option<String>,
    pub expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThrottleRow {
    pub key: String,
    pub failures: i64,
    pub last_failure_at: i64,
    pub locked_until: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceRow {
    pub id: String,
    pub member_id: String,
    pub name: String,
    pub platform: String,
    pub public_key: String,
    pub fingerprint: String,
    pub status: DeviceStatus,
    pub created_at: i64,
    pub last_certificate_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NonceRow {
    pub nonce_hash: String,
    pub session_id: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CertificateRow {
    pub serial: i64,
    pub member_id: String,
    pub device_id: String,
    pub key_id: String,
    pub principals: Vec<String>,
    pub valid_after: i64,
    pub valid_before: i64,
    pub issued_at: i64,
}

pub type GroupRow = ServerGroup;
pub type PolicyRow = Policy;
pub type RevocationRow = Revocation;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerRow {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub environment: Environment,
    pub group_id: Option<String>,
    pub os_users: Vec<OsUser>,
    pub notes: String,
    pub created_at: i64,
    /// Space `config_version` at the last change the agent must apply.
    pub config_version: i64,
    pub agent_token_hash: Option<String>,
    pub host_public_key: Option<String>,
    pub host_certificate: Option<String>,
    pub host_cert_expires_at: Option<i64>,
    pub agent_last_seen_at: Option<i64>,
    pub agent_krl_version: Option<i64>,
    pub agent_config_version: Option<i64>,
    pub sshd_version: Option<String>,
    pub agent_version: Option<String>,
    pub agent_error: String,
    pub sshd_ok: Option<bool>,
    /// Sequence number of the last sshd event recorded from this agent
    /// (`AgentReport::first_seq`): a report sent twice is not recorded twice.
    pub agent_event_seq: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnrollTokenRow {
    pub token_hash: String,
    pub server_id: String,
    pub expires_at: i64,
    pub used_at: Option<i64>,
}

/// One thing the KRL must contain until `expires_at`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KrlEntryRow {
    pub id: String,
    pub revocation_id: String,
    /// A certificate serial, or
    pub serial: Option<i64>,
    /// the OpenSSH line of a device key revoked outright.
    pub public_key: Option<String>,
    pub expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresenceRow {
    pub member_id: String,
    pub device_id: String,
    pub server_id: String,
    pub os_user: String,
    pub since: i64,
    pub last_heartbeat_at: i64,
}

/// Filters of an audit listing; newest first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuditFilter {
    pub member_id: Option<String>,
    pub server_id: Option<String>,
    /// Exact kind, or a prefix when it ends with `*` (`certificate.*`).
    pub kind: Option<String>,
    pub source: Option<String>,
    pub environment: Option<Environment>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    /// Only records with a smaller sequence number (the page cursor).
    pub before_seq: Option<i64>,
    pub limit: i64,
}
