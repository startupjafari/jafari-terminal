//! Wire contract of Jafari Terminal Teams (API v1).
//!
//! One source of truth for four programs: the Team Server implements these
//! routes, the Terminal client, the web admin and the agent call them. JSON,
//! camelCase, Unix seconds for time, opaque string ids. Every type derives
//! `TS`: `cargo test -p jafari-team-proto` regenerates the TypeScript DTOs in
//! `packages/shared-types/src/generated` (ADR-0007).
//!
//! Authentication (docs/teams/ARCHITECTURE.md §4):
//! - people: `Authorization: Bearer <session token>` from the login flow
//!   ([`routes::LOGIN_START`] → browser → [`routes::LOGIN_POLL`]); the web
//!   admin uses the same session in an HttpOnly cookie;
//! - agents: `Authorization: Bearer <agent token>` from [`routes::AGENT_ENROLL`].
//!
//! Errors: non-2xx with an [`ApiError`] body.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub mod gateway;
pub mod handoff;
pub mod listing;
pub mod phase2;
pub mod phase3_client;
pub mod server_ext;
pub mod webauthn;

pub const API_VERSION: u32 = 1;

/// Route paths with their HTTP methods — the one authoritative list; the
/// Team Server's router follows it. `{id}` segments are filled by the caller.
///
/// Conventions:
/// - bodies and answers are JSON; `→ 204` means no body;
/// - "session" = `Authorization: Bearer <session token>` (Terminal, CLI) or
///   the session cookie (web admin). A cookie-authenticated request with any
///   method other than `GET`/`HEAD` must also carry the
///   [`server_ext::CSRF_HEADER`] header; bearer requests need none;
/// - lists are plain JSON arrays; only the audit log is a [`Page`];
/// - where the server accepts a second method for the same handler it is
///   named as "also"; clients use the first.
pub mod routes {
    /// `GET` → [`super::Meta`]. No authentication.
    pub const META: &str = "/api/v1/meta";

    // ── login (Terminal / CLI start it, a browser finishes it) ──
    /// `POST` [`super::LoginStartRequest`] → [`super::LoginStartResponse`].
    /// No authentication.
    pub const LOGIN_START: &str = "/api/v1/auth/login/start";
    /// `POST` [`super::LoginPollRequest`] → [`super::LoginPollResponse`]. No
    /// authentication: the poll token is the secret.
    pub const LOGIN_POLL: &str = "/api/v1/auth/login/poll";
    /// `GET` → HTML. The one browser page that completes a login:
    /// `?login=<loginId>` (this is where `verification_url` points). It signs
    /// the person in, then shows a separate confirmation screen that names
    /// the requesting client and asks the person to type the user code their
    /// Terminal shows (phase 2: the code is never printed on the page and a
    /// sign-in alone approves nothing).
    pub const LOGIN_PAGE: &str = "/login";
    /// `POST` [`super::LocalLoginRequest`] →
    /// [`super::server_ext::LocalLoginResponse`]. No session needed.
    pub const LOGIN_LOCAL: &str = "/api/v1/auth/local";
    /// `GET` `?login=<loginId>` (optional) → 303 to the identity provider.
    pub const OIDC_START: &str = "/auth/oidc/start";
    /// `GET` (the identity provider's redirect) → HTML or 303.
    pub const OIDC_CALLBACK: &str = "/auth/oidc/callback";
    /// `POST` (no body) → 204. Session; ends it.
    pub const LOGOUT: &str = "/api/v1/auth/logout";
    /// `GET` → [`super::Me`]. Session.
    pub const ME: &str = "/api/v1/me";

    // ── member (any signed-in member) ──
    /// `GET` → `[`[`super::Device`]`]` (the caller's own devices);
    /// `POST` [`super::RegisterDeviceRequest`] → [`super::Device`]
    /// (registering the same key again answers the existing device; a name
    /// already used by the member is `conflict`).
    pub const DEVICES: &str = "/api/v1/devices";
    /// `POST` (body ignored; clients send `{"deviceId": …}`) →
    /// [`super::CertNonce`]. Also `GET`.
    pub const CERT_NONCE: &str = "/api/v1/certificates/nonce";
    /// `POST` [`super::CertificateRequest`] → [`super::IssuedCertificate`].
    pub const CERTIFICATES: &str = "/api/v1/certificates";
    /// `GET` → `[`[`super::AccessibleServer`]`]`.
    pub const SERVERS: &str = "/api/v1/servers";
    /// `GET` → [`super::Trust`].
    pub const TRUST: &str = "/api/v1/trust";
    /// `POST` [`super::ClientEvents`] → 204.
    pub const EVENTS: &str = "/api/v1/events";
    /// `POST` [`super::PresenceReport`] → 204. Also `PUT`. A heartbeat is
    /// expected at least every 60 s; the server forgets one after 150 s.
    pub const PRESENCE: &str = "/api/v1/presence";

    // ── admin (role admin/owner; audit and presence also for auditor) ──
    /// `GET` → `[`[`super::Member`]`]`; `POST` [`super::MemberInput`] →
    /// [`super::Member`].
    pub const ADMIN_MEMBERS: &str = "/api/v1/admin/members";
    /// `GET` → [`super::Member`]; `PATCH` [`super::MemberPatch`] →
    /// [`super::Member`] (also `PUT`).
    pub const ADMIN_MEMBER: &str = "/api/v1/admin/members/{id}";
    /// `GET` → `[`[`super::Device`]`]` (every member's).
    pub const ADMIN_DEVICES: &str = "/api/v1/admin/devices";
    /// `POST` (no body) → [`super::Device`].
    pub const ADMIN_DEVICE_APPROVE: &str = "/api/v1/admin/devices/{id}/approve";
    /// `POST` (no body) → [`super::Device`].
    pub const ADMIN_DEVICE_DISABLE: &str = "/api/v1/admin/devices/{id}/disable";
    /// `GET` → `[`[`super::ServerGroup`]`]`; `POST`
    /// [`super::server_ext::ServerGroupInput`] → [`super::ServerGroup`].
    pub const ADMIN_GROUPS: &str = "/api/v1/admin/groups";
    /// `GET` → [`super::ServerGroup`]; `PUT`
    /// [`super::server_ext::ServerGroupInput`] → [`super::ServerGroup`] (also
    /// `PATCH`); `DELETE` → 204.
    pub const ADMIN_GROUP: &str = "/api/v1/admin/groups/{id}";
    /// `GET` → `[`[`super::TeamServer`]`]`; `POST` [`super::TeamServerInput`]
    /// → [`super::TeamServer`].
    pub const ADMIN_SERVERS: &str = "/api/v1/admin/servers";
    /// `GET` → [`super::TeamServer`]; `PUT` [`super::TeamServerInput`] →
    /// [`super::TeamServer`] (also `PATCH`); `DELETE` → 204.
    pub const ADMIN_SERVER: &str = "/api/v1/admin/servers/{id}";
    /// `POST` (no body) → [`super::EnrollmentToken`].
    pub const ADMIN_SERVER_ENROLL: &str = "/api/v1/admin/servers/{id}/enroll";
    /// `GET` → `[`[`super::Policy`]`]`; `POST` [`super::PolicyInput`] →
    /// [`super::Policy`].
    pub const ADMIN_POLICIES: &str = "/api/v1/admin/policies";
    /// `GET` → [`super::Policy`]; `PUT` [`super::PolicyInput`] →
    /// [`super::Policy`] (also `PATCH`); `DELETE` → 204.
    pub const ADMIN_POLICY: &str = "/api/v1/admin/policies/{id}";
    /// `GET` → `[`[`super::Revocation`]`]`; `POST`
    /// [`super::RevocationRequest`] → [`super::Revocation`].
    pub const ADMIN_REVOCATIONS: &str = "/api/v1/admin/revocations";
    /// `GET` with [`super::AuditQuery`] as the query string →
    /// [`super::Page`]`<`[`super::AuditRecord`]`>`, newest first; `limit` is
    /// 100 by default and at most 500; `kind` matches exactly, or by prefix
    /// when it ends with `*`. Admin, owner, auditor.
    pub const ADMIN_AUDIT: &str = "/api/v1/admin/audit";
    /// `GET` → [`super::AuditVerification`] (also `POST`). Admin, owner,
    /// auditor.
    pub const ADMIN_AUDIT_VERIFY: &str = "/api/v1/admin/audit/verify";
    /// `GET` → `[`[`super::PresenceEntry`]`]`. Admin, owner, auditor.
    pub const ADMIN_PRESENCE: &str = "/api/v1/admin/presence";
    /// `GET` → `[`[`super::CaInfo`]`]`.
    pub const ADMIN_CAS: &str = "/api/v1/admin/cas";
    /// `GET` → [`super::SpaceSettings`] (admin, owner); `PUT`
    /// [`super::SpaceSettings`] → [`super::SpaceSettings`] (owner only; also
    /// `PATCH`, with the same whole-object body).
    pub const ADMIN_SETTINGS: &str = "/api/v1/admin/settings";

    // ── agent on a target server (`Authorization: Bearer <agent token>`) ──
    /// `POST` [`super::AgentEnrollRequest`] → [`super::AgentEnrollResponse`].
    /// Authenticated by the one-time enrolment token in the body.
    pub const AGENT_ENROLL: &str = "/api/v1/agent/enroll";
    /// `GET` `?configVersion=&krlVersion=` → [`super::AgentBundle`], or 304
    /// when both versions are the current ones.
    pub const AGENT_BUNDLE: &str = "/api/v1/agent/bundle";
    /// `POST` [`super::AgentReport`] → 204.
    pub const AGENT_EVENTS: &str = "/api/v1/agent/events";
}

// ───────────────────────── common ─────────────────────────

/// Body of every non-2xx answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ApiError {
    /// Stable machine code: `unauthorized`, `forbidden`, `not_found`,
    /// `invalid`, `conflict`, `device_pending`, `device_disabled`,
    /// `no_access`, `proof_rejected`, `rate_limited`, `internal`; since
    /// phase 2 also `device_mismatch` (the session is bound to another device)
    /// and `not_ready`; with the hand-off (`handoff`) `handoff_disabled`.
    pub code: String,
    /// Human text in English; clients show their own translation by `code`.
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum Role {
    Owner,
    Admin,
    Member,
    /// Reads the audit log and presence; changes nothing.
    Auditor,
}

/// Same values as Terminal's profile environment (ADR-0014).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum Environment {
    Production,
    Staging,
    Development,
    Testing,
}

impl Environment {
    /// The certificate principal that grants this environment (`env-prod` …).
    pub fn principal(self) -> &'static str {
        match self {
            Self::Production => "env-prod",
            Self::Staging => "env-staging",
            Self::Development => "env-dev",
            Self::Testing => "env-test",
        }
    }
}

/// A page of a list: pass `next` back as `?cursor=` for the following page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next: Option<String>,
}

// ───────────────────────── meta, login, me ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Meta {
    pub api_version: u32,
    pub server_version: String,
    pub space_id: String,
    /// Short name used in key ids (`alice@<space>/…`).
    pub space: String,
    pub space_name: String,
    pub oidc_enabled: bool,
    pub local_login_enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LoginStartRequest {
    /// `terminal`, `cli` or `web`.
    pub client: String,
    pub client_version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LoginStartResponse {
    /// Secret kept by the client; never shown in the browser.
    pub poll_token: String,
    /// Open this in the system browser.
    pub verification_url: String,
    /// Short code shown in the client only; the person types it on the
    /// browser's confirmation screen to approve this very login.
    pub user_code: String,
    pub expires_in_secs: u32,
    pub poll_interval_secs: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LoginPollRequest {
    pub poll_token: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum LoginStatus {
    Pending,
    Approved,
    Denied,
    Expired,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LoginPollResponse {
    pub status: LoginStatus,
    /// Present once, when `status` is `approved`.
    pub session: Option<Session>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Session {
    /// Not secret: names the session in device proofs and the audit log.
    pub id: String,
    /// Bearer token; the client keeps it in the OS keychain.
    pub token: String,
    #[ts(type = "number")]
    pub expires_at: i64,
}

/// Local (non-OIDC) login, posted by the browser page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LocalLoginRequest {
    pub email: String,
    pub password: String,
    /// TOTP code; required once the member has enrolled a second factor.
    pub totp: Option<String>,
    /// The pending Terminal/CLI login this browser login approves, if any.
    pub login: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Member {
    pub id: String,
    /// Short login used in key ids (`alice`).
    pub login: String,
    pub email: String,
    pub display_name: String,
    pub role: Role,
    pub active: bool,
    /// Groups from the identity provider (policies may target them).
    pub idp_groups: Vec<String>,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number | null")]
    pub last_seen_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Me {
    pub member: Member,
    pub session_id: String,
    #[ts(type = "number")]
    pub session_expires_at: i64,
    /// Whether this space lets members keep personal (non-team) servers.
    pub personal_servers_allowed: bool,
    /// The device this session is bound to, once it has registered or used
    /// one (phase 2). A bound session is refused with any other device id.
    #[serde(default)]
    #[ts(optional)]
    pub device_id: Option<String>,
}

// ───────────────────────── devices and certificates ─────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum DeviceStatus {
    /// Waiting for an admin (when the space requires approval).
    Pending,
    Active,
    Disabled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Device {
    pub id: String,
    pub member_id: String,
    /// Short name used in key ids (`laptop-1`).
    pub name: String,
    /// `windows`, `macos`, `linux`.
    pub platform: String,
    /// OpenSSH public key line of the device key.
    pub public_key: String,
    /// `SHA256:…`
    pub fingerprint: String,
    pub status: DeviceStatus,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number | null")]
    pub last_certificate_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct RegisterDeviceRequest {
    pub name: String,
    pub platform: String,
    pub public_key: String,
}

/// Single-use value the device signs in its certificate request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CertNonce {
    pub nonce: String,
    pub expires_in_secs: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CertificateRequest {
    pub device_id: String,
    pub nonce: String,
    /// PEM `SSH SIGNATURE` by the device key over
    /// `jafari_team_ca::proof_message(session id, device id, nonce)`.
    pub proof: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct IssuedCertificate {
    /// OpenSSH certificate line (`ssh-ed25519-cert-v01@openssh.com AAAA…`).
    pub certificate: String,
    #[ts(type = "number")]
    pub serial: u64,
    pub key_id: String,
    pub principals: Vec<String>,
    #[ts(type = "number")]
    pub valid_after: i64,
    #[ts(type = "number")]
    pub valid_before: i64,
    /// When the client should ask for the next one (before expiry).
    #[ts(type = "number")]
    pub renew_after: i64,
}

// ───────────────────────── catalog ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerGroup {
    pub id: String,
    pub name: String,
    /// Principal granting this group (`grp-billing`).
    pub principal: String,
}

/// Which certificate principals may log in as one OS user of a server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct OsUser {
    pub user: String,
    pub principals: Vec<String>,
}

/// A server of the team, as an admin sees it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct TeamServer {
    pub id: String,
    pub name: String,
    /// What clients dial; also a principal of the host certificate.
    pub host: String,
    pub port: u16,
    pub environment: Environment,
    pub group_id: Option<String>,
    pub os_users: Vec<OsUser>,
    pub notes: String,
    pub agent: AgentState,
    #[ts(type = "number")]
    pub created_at: i64,
    /// The agent turns password and `authorized_keys` logins off on this
    /// server: only certificates of the space get in (phase 2).
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub enforce_certificates_only: bool,
    /// OS users the emergency principal `break-glass` may log in as; empty =
    /// break-glass is off for this server (phase 2, TD-014).
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub break_glass_users: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct TeamServerInput {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub environment: Environment,
    pub group_id: Option<String>,
    pub os_users: Vec<OsUser>,
    pub notes: String,
    /// See [`TeamServer::enforce_certificates_only`]. Absent = `false`.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub enforce_certificates_only: bool,
    /// See [`TeamServer::break_glass_users`]. Absent = none.
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub break_glass_users: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AgentState {
    pub enrolled: bool,
    #[ts(type = "number | null")]
    pub last_seen_at: Option<i64>,
    /// KRL version the server has applied; behind the space's = revocation lag.
    #[ts(type = "number | null")]
    pub krl_version: Option<u64>,
    pub sshd_version: Option<String>,
    pub host_certificate: bool,
    /// Last error the agent reported applying a bundle; empty when fine
    /// (phase 2, D-26).
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub last_error: String,
    /// Configuration version the agent has applied.
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub applied_config_version: Option<u64>,
    /// Configuration version the agent should have applied by now.
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub expected_config_version: Option<u64>,
    /// KRL version of the space right now.
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub expected_krl_version: Option<u64>,
    /// `sshd -t` passed after the agent's last write.
    #[serde(default)]
    #[ts(optional)]
    pub sshd_ok: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub agent_version: Option<String>,
    /// The server has not applied the current KRL within the space's
    /// `revocationLagSecs`, or its agent has been silent for longer than
    /// `agentSilenceSecs` (threat T10).
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub lagging: bool,
    /// `krl` (stale revocation list), `silent` (agent not seen) or empty.
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub lag_reason: String,
    /// What the agent last said about certificates-only enforcement
    /// (`TeamServer::enforce_certificates_only` is what is wanted): `on`,
    /// `off`, `on, with exceptions: …`, `pending: …`, `not in effect: …`;
    /// empty when it has never said.
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub enforcement: String,
    /// When it said so.
    #[serde(default)]
    #[ts(optional, type = "number")]
    pub enforcement_at: Option<i64>,
}

/// A server as a member sees it: only what they may use.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AccessibleServer {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub environment: Environment,
    pub group: Option<String>,
    /// OS users this member's current policies let them log in as.
    pub os_users: Vec<String>,
    pub notes: String,
    /// Phase 3: how the server is reached (`direct`, `gateway`, `both`).
    /// Absent from older servers: `direct`. A client never dials a
    /// `gateway` server directly.
    #[serde(default)]
    #[ts(optional, as = "Option<gateway::ServerAccess>")]
    pub access: gateway::ServerAccess,
    /// Phase 3: sessions through the gateway are recorded.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub recorded: bool,
}

/// What a client trusts in this space.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Trust {
    /// OpenSSH public key lines of the host CAs (two during a rotation).
    pub host_cas: Vec<String>,
    /// OpenSSH public key lines of the user CAs.
    pub user_cas: Vec<String>,
    #[ts(type = "number")]
    pub krl_version: u64,
}

/// Who gets which principals, for how long.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Policy {
    pub id: String,
    pub name: String,
    pub subjects: PolicySubjects,
    pub environments: Vec<Environment>,
    /// Server group ids; empty = no group principals.
    pub group_ids: Vec<String>,
    pub ttl_secs: u32,
    pub permit_port_forwarding: bool,
    pub permit_agent_forwarding: bool,
    /// CIDRs for the `source-address` option; empty = anywhere.
    pub source_addresses: Vec<String>,
    pub enabled: bool,
    /// Just-in-time policy (phase 2): it grants nothing by itself. A member
    /// it matches asks for one of its environments or groups for a limited
    /// time (`phase2::routes::ACCESS_REQUESTS`) and an approver decides.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub requires_approval: bool,
    /// Members who may decide requests under this policy besides admins and
    /// the owner. Nobody ever decides their own request.
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub approver_member_ids: Vec<String>,
    /// Longest grant a request under this policy may ask for; 0 = the
    /// server's default (8 hours).
    #[serde(default)]
    #[ts(optional, as = "Option<u32>")]
    pub max_request_secs: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct PolicyInput {
    pub name: String,
    pub subjects: PolicySubjects,
    pub environments: Vec<Environment>,
    pub group_ids: Vec<String>,
    pub ttl_secs: u32,
    pub permit_port_forwarding: bool,
    pub permit_agent_forwarding: bool,
    pub source_addresses: Vec<String>,
    pub enabled: bool,
    /// Just-in-time policy (phase 2): it grants nothing by itself. A member
    /// it matches asks for one of its environments or groups for a limited
    /// time (`phase2::routes::ACCESS_REQUESTS`) and an approver decides.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub requires_approval: bool,
    /// Members who may decide requests under this policy besides admins and
    /// the owner. Nobody ever decides their own request.
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub approver_member_ids: Vec<String>,
    /// Longest grant a request under this policy may ask for; 0 = the
    /// server's default (8 hours).
    #[serde(default)]
    #[ts(optional, as = "Option<u32>")]
    pub max_request_secs: u32,
}

/// A member matches when listed by id, by role, or by one of their IdP groups.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct PolicySubjects {
    pub member_ids: Vec<String>,
    pub roles: Vec<Role>,
    pub idp_groups: Vec<String>,
}

// ───────────────────────── admin: members, devices, revocation ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct MemberInput {
    pub login: String,
    pub email: String,
    pub display_name: String,
    pub role: Role,
    /// Local accounts only: initial password (the member must change it).
    pub initial_password: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct MemberPatch {
    pub display_name: Option<String>,
    pub role: Option<Role>,
    /// `false` offboards: sessions end, devices and certificates are revoked.
    pub active: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum RevocationKind {
    /// One certificate, by serial.
    Certificate,
    /// A device key: every certificate ever issued to it.
    Device,
    /// A member: all their devices.
    Member,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct RevocationRequest {
    pub kind: RevocationKind,
    /// Serial (decimal), device id or member id, by `kind`.
    pub target: String,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Revocation {
    pub id: String,
    pub kind: RevocationKind,
    pub target: String,
    pub reason: String,
    pub by_member_id: Option<String>,
    #[ts(type = "number")]
    pub at: i64,
    /// KRL version that first contained it.
    #[ts(type = "number")]
    pub krl_version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CaInfo {
    /// `user` or `host`.
    pub kind: String,
    pub public_key: String,
    pub fingerprint: String,
    /// `file` (the historical name: the key is sealed with the server
    /// secret in the database, there is no key file) or `pkcs11` (in an HSM).
    pub signer: String,
    #[ts(type = "number")]
    pub created_at: i64,
    pub active: bool,
    /// Phase 2 (CA rotation). Id for `phase2::routes::ADMIN_CA_RETIRE`.
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub id: String,
    /// `signing` (signs new certificates), `trust-only` (still trusted, signs
    /// nothing: the previous CA during a rotation) or `retired`.
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub state: String,
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub retired_at: Option<i64>,
    /// `trust-only` only: when the last certificate it signed expires.
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub needed_until: Option<i64>,
    /// `trust-only` only: why it cannot be retired yet, in English; empty =
    /// it can.
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub blockers: Vec<String>,
}

/// One-time secret an admin gives to the agent installer on a server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct EnrollmentToken {
    pub token: String,
    #[ts(type = "number")]
    pub expires_at: i64,
    /// Ready-to-paste command for the server's root shell.
    pub install_command: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct SpaceSettings {
    pub space_name: String,
    pub require_device_approval: bool,
    pub personal_servers_allowed: bool,
    #[ts(type = "number")]
    pub session_ttl_secs: u32,
    pub oidc: Option<OidcSettings>,
    pub siem: Option<SiemSettings>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct OidcSettings {
    pub issuer: String,
    pub client_id: String,
    /// Write-only: empty in answers, kept when empty in a request.
    pub client_secret: String,
    /// ID-token claim with the member's groups (`groups`).
    pub groups_claim: String,
    /// Create a member on first login (role member) or require an invite.
    pub auto_provision: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct SiemSettings {
    /// `syslog` (RFC 5424 over TCP/TLS) or `webhook` (JSON POST).
    pub kind: String,
    /// `host:port` for syslog, URL for webhook.
    pub target: String,
    pub tls: bool,
    /// Write-only bearer token for webhook.
    pub token: String,
}

// ───────────────────────── audit and presence ─────────────────────────

/// What a Terminal reports about itself. Marked `client` in the audit log:
/// it is the client's word, unlike the agent's sshd events (threat T12).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ClientEvent {
    #[ts(type = "number")]
    pub at: i64,
    /// `session.open`, `session.close`, `action` (a registry command).
    pub kind: String,
    pub server_id: String,
    pub os_user: String,
    /// Registry id (`service.restart` …) for `action`.
    pub command: String,
    /// Scrubbed preview of the command line, as in Terminal's own audit log.
    pub preview: String,
    pub sudo: bool,
    /// `ok`, `failed`, `cancelled`, `refused`; empty for session events.
    pub outcome: String,
    pub exit_code: Option<u32>,
    pub duration_ms: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ClientEvents {
    pub device_id: String,
    pub events: Vec<ClientEvent>,
}

/// Heartbeat: the sessions this Terminal has open right now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct PresenceReport {
    pub device_id: String,
    pub sessions: Vec<OpenSession>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct OpenSession {
    pub server_id: String,
    pub os_user: String,
    #[ts(type = "number")]
    pub since: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct PresenceEntry {
    pub member_id: String,
    pub member_login: String,
    pub device_name: String,
    pub server_id: String,
    pub server_name: String,
    pub environment: Environment,
    pub os_user: String,
    #[ts(type = "number")]
    pub since: i64,
    #[ts(type = "number")]
    pub last_heartbeat_at: i64,
}

/// One record of the append-only, hash-chained audit log (TD-008).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AuditRecord {
    #[ts(type = "number")]
    pub seq: u64,
    #[ts(type = "number")]
    pub at: i64,
    /// `server` (the Team Server did it), `agent` (sshd on a target said so)
    /// or `client` (a Terminal reported it).
    pub source: String,
    /// `member.login`, `device.register`, `certificate.issue`,
    /// `certificate.revoke`, `policy.update`, `sshd.accepted` (a login with a
    /// certificate of this space), `sshd.accepted.bypass` (a login sshd
    /// accepted without one), `sshd.rejected`, `sshd.closed`,
    /// `session.open`, `action` …
    pub kind: String,
    pub member_id: Option<String>,
    pub member_login: Option<String>,
    pub device_id: Option<String>,
    pub server_id: Option<String>,
    pub server_name: Option<String>,
    pub environment: Option<Environment>,
    /// Kind-specific details as a JSON object.
    #[ts(type = "Record<string, unknown>")]
    pub details: serde_json_value::Value,
    /// Hex SHA-256 over the previous record's hash and this record's content.
    pub hash: String,
}

/// Filters of `GET /api/v1/admin/audit` (query string).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AuditQuery {
    pub member_id: Option<String>,
    pub server_id: Option<String>,
    pub kind: Option<String>,
    pub source: Option<String>,
    pub environment: Option<Environment>,
    #[ts(type = "number | null")]
    pub from: Option<i64>,
    #[ts(type = "number | null")]
    pub to: Option<i64>,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AuditVerification {
    pub ok: bool,
    #[ts(type = "number")]
    pub records: u64,
    /// First sequence number whose hash does not match, if any.
    #[ts(type = "number | null")]
    pub broken_at: Option<u64>,
    pub head_hash: String,
}

// ───────────────────────── agent ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AgentEnrollRequest {
    pub token: String,
    pub hostname: String,
    /// OpenSSH public key line of the server's ed25519 host key.
    pub host_public_key: String,
    pub sshd_version: String,
    pub agent_version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AgentEnrollResponse {
    pub server_id: String,
    /// Bearer token of this agent; valid for this server only.
    pub agent_token: String,
}

/// Everything an agent writes on its server. `GET /api/v1/agent/bundle`
/// answers 304 when `?configVersion=&krlVersion=` are both current.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AgentBundle {
    #[ts(type = "number")]
    pub config_version: u64,
    /// Lines of `TrustedUserCAKeys`.
    pub user_cas: Vec<String>,
    /// `AuthorizedPrincipalsFile` content per OS user.
    pub os_users: Vec<OsUser>,
    /// OpenSSH host certificate line, when the host key is known.
    pub host_certificate: Option<String>,
    #[ts(type = "number")]
    pub krl_version: u64,
    /// Base64 of the binary KRL for `RevokedKeys`.
    pub krl: String,
    pub poll_interval_secs: u32,
    /// The server entry says only certificates of the space may log in: the
    /// agent disables password and `authorized_keys` logins (phase 2).
    #[serde(default)]
    pub enforce_certificates_only: bool,
}

/// What sshd logged, parsed by the agent. The authoritative access trail.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct SshdEvent {
    #[ts(type = "number")]
    pub at: i64,
    /// `accepted`, `rejected`, `closed`.
    pub kind: String,
    pub os_user: String,
    /// Certificate key id (`alice@acme/laptop-1/1001`); empty if not a team cert.
    pub key_id: String,
    #[ts(type = "number | null")]
    pub serial: Option<u64>,
    pub source_ip: String,
    /// `rejected`: sshd's reason, when it gave one. `accepted` without a team
    /// certificate (a password, a key in `authorized_keys`):
    /// `no certificate: <method>` — a login that went around the team, which
    /// the Team Server records as `sshd.accepted.bypass`. Empty otherwise.
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AgentReport {
    pub events: Vec<SshdEvent>,
    /// Sequence number of `events[0]`; the following events are numbered
    /// consecutively. Delivery is at-least-once (a report whose answer was
    /// lost is sent again): the Team Server skips numbers it has already
    /// recorded for this server. Absent from agents that do not number
    /// their events; those are recorded as they come.
    #[serde(default)]
    #[ts(type = "number | null")]
    pub first_seq: Option<u64>,
    #[ts(type = "number")]
    pub config_version: u64,
    #[ts(type = "number")]
    pub krl_version: u64,
    /// `sshd -t` passed after the last write.
    pub sshd_ok: bool,
    pub sshd_version: String,
    pub agent_version: String,
    /// Last error applying a bundle, empty when fine.
    pub error: String,
}

/// Re-export so `AuditRecord::details` has one JSON value type everywhere.
pub mod serde_json_value {
    pub use serde_json::Value;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_is_camel_case_with_lowercase_enums() {
        let p = Policy {
            id: "p1".into(),
            name: "DevOps".into(),
            subjects: PolicySubjects {
                roles: vec![Role::Admin],
                ..Default::default()
            },
            environments: vec![Environment::Production],
            group_ids: vec![],
            ttl_secs: 3600,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: vec![],
            enabled: true,
            requires_approval: false,
            approver_member_ids: vec![],
            max_request_secs: 0,
        };
        let j = serde_json::to_value(&p).unwrap();
        assert_eq!(j["ttlSecs"], 3600);
        assert_eq!(j["environments"][0], "production");
        assert_eq!(j["subjects"]["roles"][0], "admin");
        assert_eq!(serde_json::from_value::<Policy>(j).unwrap(), p);
    }

    #[test]
    fn environment_principals() {
        assert_eq!(Environment::Production.principal(), "env-prod");
        assert_eq!(Environment::Testing.principal(), "env-test");
    }
}
