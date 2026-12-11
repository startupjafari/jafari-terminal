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

/// Where notifications are posted (`phase2::NotifyWebhook` at rest).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotifyConfig {
    pub url: String,
    /// Sealed bearer token; empty when none.
    pub token_sealed: String,
}

/// The SCIM bearer token of the identity provider: only its hash.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScimConfig {
    pub token_hash: String,
    pub created_at: i64,
    #[serde(default)]
    pub last_used_at: Option<i64>,
}

pub const DEFAULT_PENDING_CHANGE_TTL_SECS: i64 = 7 * 86_400;
pub const DEFAULT_ACCESS_REQUEST_TTL_SECS: i64 = 86_400;
pub const DEFAULT_REVOCATION_LAG_SECS: i64 = 300;
pub const DEFAULT_AGENT_SILENCE_SECS: i64 = 600;
pub const DEFAULT_BREAK_GLASS_TTL_DAYS: i64 = 30;

fn d_change_ttl() -> i64 {
    DEFAULT_PENDING_CHANGE_TTL_SECS
}
fn d_request_ttl() -> i64 {
    DEFAULT_ACCESS_REQUEST_TTL_SECS
}
fn d_lag() -> i64 {
    DEFAULT_REVOCATION_LAG_SECS
}
fn d_silence() -> i64 {
    DEFAULT_AGENT_SILENCE_SECS
}
fn d_break_glass() -> i64 {
    DEFAULT_BREAK_GLASS_TTL_DAYS
}

/// Phase 2 settings and state of the space (column `space.ext`). Everything
/// has a default, so a phase 1 row reads as "all of phase 2 off".
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceExt {
    #[serde(default)]
    pub four_eyes: bool,
    #[serde(default = "d_change_ttl")]
    pub pending_change_ttl_secs: i64,
    #[serde(default = "d_request_ttl")]
    pub access_request_ttl_secs: i64,
    #[serde(default = "d_lag")]
    pub revocation_lag_secs: i64,
    #[serde(default = "d_silence")]
    pub agent_silence_secs: i64,
    #[serde(default = "d_break_glass")]
    pub break_glass_ttl_days: i64,
    #[serde(default)]
    pub notify: Option<NotifyConfig>,
    #[serde(default)]
    pub scim: Option<ScimConfig>,
    /// When `krl_version` moved last: the start of the revocation-lag clock.
    #[serde(default)]
    pub krl_changed_at: i64,
    /// The owner switched off the Terminal → web admin hand-off
    /// (`jafari_team_proto::handoff`). Stored negated so that a row written
    /// before the setting existed reads as "on", its default.
    #[serde(default)]
    pub admin_handoff_disabled: bool,
}

impl Default for SpaceExt {
    fn default() -> Self {
        Self {
            four_eyes: false,
            pending_change_ttl_secs: DEFAULT_PENDING_CHANGE_TTL_SECS,
            access_request_ttl_secs: DEFAULT_ACCESS_REQUEST_TTL_SECS,
            revocation_lag_secs: DEFAULT_REVOCATION_LAG_SECS,
            agent_silence_secs: DEFAULT_AGENT_SILENCE_SECS,
            break_glass_ttl_days: DEFAULT_BREAK_GLASS_TTL_DAYS,
            notify: None,
            scim: None,
            krl_changed_at: 0,
            admin_handoff_disabled: false,
        }
    }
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
    pub ext: SpaceExt,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaRow {
    pub id: String,
    /// `user` or `host`.
    pub kind: String,
    pub public_key: String,
    pub fingerprint: String,
    /// `file` (sealed key in `sealed_key`) or `pkcs11` (key in an HSM,
    /// `signer_ref` says which; `sealed_key` is empty).
    pub signer: String,
    pub sealed_key: String,
    pub created_at: i64,
    /// Trusted. The newest active CA of a kind signs; an older active one is
    /// only trusted (the previous CA during a rotation).
    pub active: bool,
    pub retired_at: Option<i64>,
    /// Phase 3: where an HSM-held key is (JSON of `ca::HsmKeyRef`).
    pub signer_ref: Option<String>,
}

/// Phase 2 state of a member (column `members.ext`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberExt {
    /// Provisioned by the identity provider through SCIM: its groups come
    /// from SCIM, not from the OIDC claim.
    #[serde(default)]
    pub scim: bool,
    #[serde(default)]
    pub scim_external_id: Option<String>,
    /// SCIM `userName` as the provider sent it (the email is derived from it).
    #[serde(default)]
    pub scim_user_name: Option<String>,
    /// Deleted through SCIM: deactivated here, and gone for the provider.
    #[serde(default)]
    pub scim_deleted: bool,
    #[serde(default)]
    pub scim_updated_at: Option<i64>,
    /// An administrator set a new initial password at this time…
    #[serde(default)]
    pub password_reset_at: Option<i64>,
    /// …and cleared the TOTP enrolment at this one.
    #[serde(default)]
    pub totp_reset_at: Option<i64>,
    /// Who reset last (member id): the next sign-in is audited against it.
    #[serde(default)]
    pub reset_by: Option<String>,
    /// The next successful sign-in is the first after a reset.
    #[serde(default)]
    pub first_login_after_reset: bool,
    /// Phase 3: security keys (WebAuthn) of a local account.
    #[serde(default)]
    pub webauthn: Vec<WebauthnCredRow>,
    /// Phase 3: WebAuthn challenges handed out and not yet answered.
    #[serde(default)]
    pub webauthn_challenges: Vec<WebauthnChallengeRow>,
}

/// A registered security key (`MemberExt::webauthn`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebauthnCredRow {
    pub id: String,
    /// base64url.
    pub credential_id: String,
    pub name: String,
    /// COSE algorithm (−7 ES256, −8 EdDSA).
    pub alg: i64,
    /// base64url of the raw key (`x ‖ y`, or the Ed25519 point).
    pub public_key: String,
    pub sign_count: u32,
    pub user_verified: bool,
    pub created_at: i64,
    #[serde(default)]
    pub last_used_at: Option<i64>,
}

/// An issued challenge, stored hashed; usable once until `expires_at`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebauthnChallengeRow {
    pub hash: String,
    /// `login` or `register`.
    pub purpose: String,
    pub expires_at: i64,
    /// For `login`: the pending Terminal/CLI login it was issued for.
    #[serde(default)]
    pub login: Option<String>,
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
    pub ext: MemberExt,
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
    /// The device this session registered or used first; it works with no
    /// other device afterwards.
    pub device_id: Option<String>,
}

/// Phase 2 state of a pending login (column `logins.ext`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginExt {
    /// Hash of the one-time approval token handed to the browser that just
    /// signed in for this login, who that was, and until when it works.
    #[serde(default)]
    pub confirm_hash: Option<String>,
    #[serde(default)]
    pub confirm_member_id: Option<String>,
    #[serde(default)]
    pub confirm_expires_at: i64,
    /// Wrong user codes typed so far.
    #[serde(default)]
    pub code_attempts: u32,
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
    /// Address the login was started from.
    pub requester_ip: String,
    pub ext: LoginExt,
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
    /// The user CA that signed it; `None` on rows older than CA rotation
    /// (they belong to the first user CA).
    pub ca_id: Option<String>,
}

/// Phase 2 state of a catalog server (column `servers.ext`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerExt {
    #[serde(default)]
    pub enforce_certificates_only: bool,
    /// OS users the `break-glass` principal may log in as.
    #[serde(default)]
    pub break_glass_users: Vec<String>,
    /// The host CA that signed `host_certificate` (`None` = the first one).
    #[serde(default)]
    pub host_cert_ca_id: Option<String>,
    /// A lag notification is out for the current episode.
    #[serde(default)]
    pub lag_notified: bool,
    /// The agent's last word on certificates-only enforcement, and when.
    #[serde(default)]
    pub enforcement: String,
    #[serde(default)]
    pub enforcement_at: Option<i64>,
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
    pub ext: ServerExt,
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
    /// Records to skip first (a numbered page of the web admin).
    pub offset: i64,
    /// Oldest first instead of newest first.
    pub ascending: bool,
}
