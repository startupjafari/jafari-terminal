//! Phase 2 ("control") of the v1 contract: access on request, four-eyes
//! changes, CA rotation, notifications, break-glass certificates, SCIM
//! provisioning and the health routes. Everything here is additive: a phase 1
//! client keeps working against a phase 2 server.
//!
//! # Changes of phase 1 routes
//!
//! - With four-eyes on ([`SecuritySettings::four_eyes`]) some admin calls do
//!   not take effect at once. They answer **`202 Accepted`** with a
//!   [`PendingChange`] instead of their usual `200` body, and a second
//!   admin/owner approves it ([`routes::ADMIN_PENDING_CHANGE_APPROVE`]):
//!   - `POST ADMIN_POLICIES`, `PUT ADMIN_POLICY` when the resulting policy is
//!     enabled and grants `production`;
//!   - `PUT ADMIN_SERVER` when a production server's OS users, break-glass
//!     users or environment change;
//!   - `PATCH ADMIN_MEMBER` when the role becomes `admin` or `owner`;
//!   - `POST ADMIN_MEMBER_RESET` for an admin/owner, or a full reset;
//!   - `PUT ADMIN_SECURITY_SETTINGS`;
//!   - `POST ADMIN_CA_EMERGENCY_RETIRE` (1.0.0).
//! - `POST ADMIN_SERVER_ENROLL`: the default `installCommand` no longer has
//!   the token on a command line (it is fed to the agent on standard input).
//! - `POST DEVICES`, `CERTIFICATES`, `EVENTS`, `PRESENCE`: a bearer session is
//!   bound to the first device it registers or uses; another `deviceId` is
//!   refused with `403 device_mismatch`.
//! - `POST LOGIN_LOCAL` with `login` set answers `confirm_required` and the
//!   pending login is approved only by `LOGIN_APPROVE` with the typed code.
//!   The login page no longer shows the user code: the person types the code
//!   their own app shows.
//! - `POST ADMIN_DEVICE_DISABLE` and a device revocation end the sessions
//!   bound to that device; lowering `sessionTtlSecs` ends sessions older
//!   than the new lifetime.
//! - `POST ADMIN_MEMBER_RESET`: an empty `initialPassword` keeps the
//!   password, `resetTotp` (default `false`) clears the second factor; the
//!   second factor is no longer cleared implicitly.
//! - Agent events (`AgentReport::events`): the kinds `terminated`,
//!   `revoked-active` and `enforcement` are recorded (audit kinds
//!   `sshd.terminated`, `sshd.revoked_active`, `agent.enforcement`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Environment, ServerGroup};

/// The certificate principal of emergency access (TD-014). Reserved: no
/// policy grants it and no admin can list it in a server's OS users; servers
/// accept it only for [`crate::TeamServer::break_glass_users`].
pub const BREAK_GLASS_PRINCIPAL: &str = "break-glass";

pub mod routes {
    // ── health (no authentication, no details) ──
    /// `GET` → 200 `ok` (text). The process is up.
    pub const HEALTHZ: &str = "/healthz";
    /// `GET` → 200 [`super::Health`] when the database answers and its schema
    /// is exactly the one this binary knows; 503 [`super::Health`] otherwise.
    pub const READYZ: &str = "/readyz";

    // ── access on request (any signed-in member) ──
    /// `GET` → `[`[`super::RequestableAccess`]`]`: what the caller may ask for.
    pub const ACCESS_REQUESTABLE: &str = "/api/v1/access/requestable";
    /// `GET` `?scope=mine` (default: the caller's own requests) or
    /// `?scope=approve` (pending requests the caller may decide) →
    /// `[`[`super::AccessRequest`]`]`, newest first;
    /// `POST` [`super::AccessRequestInput`] → [`super::AccessRequest`].
    pub const ACCESS_REQUESTS: &str = "/api/v1/access/requests";
    /// `POST` (no body) → [`super::AccessRequest`]. The requester only, while
    /// it is pending.
    pub const ACCESS_REQUEST_CANCEL: &str = "/api/v1/access/requests/{id}/cancel";
    /// `POST` [`super::AccessDecision`] → [`super::AccessRequest`]. An admin,
    /// the owner, or a member named in the policy's `approverMemberIds`;
    /// never the requester (`403`).
    pub const ACCESS_REQUEST_DECIDE: &str = "/api/v1/access/requests/{id}/decide";

    // ── admin ──
    /// `GET` with [`super::AccessRequestQuery`] as the query string →
    /// `[`[`super::AccessRequest`]`]`, newest first. Admin, owner, auditor.
    pub const ADMIN_ACCESS_REQUESTS: &str = "/api/v1/admin/access-requests";
    /// `POST` [`super::CommentRequest`] → [`super::AccessRequest`]: ends an
    /// approved grant early. Admin, owner. Certificates already issued live
    /// until their own expiry (at most the grant's end) unless revoked.
    pub const ADMIN_ACCESS_REQUEST_REVOKE: &str = "/api/v1/admin/access-requests/{id}/revoke";

    /// `GET` `?status=` → `[`[`super::PendingChange`]`]`, newest first. Admin,
    /// owner, auditor.
    pub const ADMIN_PENDING_CHANGES: &str = "/api/v1/admin/pending-changes";
    /// `POST` [`super::CommentRequest`] → [`super::PendingChange`] (applied).
    /// An admin or the owner who is not the author.
    pub const ADMIN_PENDING_CHANGE_APPROVE: &str = "/api/v1/admin/pending-changes/{id}/approve";
    /// `POST` [`super::CommentRequest`] → [`super::PendingChange`]. An admin
    /// or the owner who is not the author.
    pub const ADMIN_PENDING_CHANGE_REJECT: &str = "/api/v1/admin/pending-changes/{id}/reject";
    /// `POST` (no body) → [`super::PendingChange`]. The author only.
    pub const ADMIN_PENDING_CHANGE_CANCEL: &str = "/api/v1/admin/pending-changes/{id}/cancel";

    /// `GET` → [`super::SecuritySettings`] (admin, owner); `PUT`
    /// [`super::SecuritySettings`] → [`super::SecuritySettings`], or `202`
    /// [`super::PendingChange`] while four-eyes is on (owner only).
    pub const ADMIN_SECURITY_SETTINGS: &str = "/api/v1/admin/settings/security";
    /// `GET` → [`super::ServerDiagnostics`]. Admin, owner.
    pub const ADMIN_DIAGNOSTICS: &str = "/api/v1/admin/diagnostics";

    /// `POST` [`super::CaRotateRequest`] → `[`[`crate::CaInfo`]`]`. Owner only.
    /// Generates a new CA of that kind and switches signing to it; the
    /// previous one stays trusted (`trust-only`). `409` while a rotation of
    /// that kind is still open.
    pub const ADMIN_CA_ROTATE: &str = "/api/v1/admin/cas/rotate";
    /// `POST` (no body) → `[`[`crate::CaInfo`]`]`. Owner only. `409` with the
    /// reason while a certificate signed by it can still be valid or (host
    /// CA) a server has not applied its new host certificate.
    pub const ADMIN_CA_RETIRE: &str = "/api/v1/admin/cas/{id}/retire";
    /// `POST` [`super::CaEmergencyRetireRequest`] →
    /// [`super::CaEmergencyRetired`], or `202` [`super::PendingChange`] while
    /// four-eyes is on. Owner only. Retires a `trust-only` CA at once, even
    /// while certificates it signed are still valid: after its key leaked
    /// (D-46). `400` when `fingerprint` does not name that CA or the reason
    /// is empty, `409` for a signing or retired CA. Audited as
    /// `ca.retire.emergency` (critical), notified as `ca.retired.emergency`.
    pub const ADMIN_CA_EMERGENCY_RETIRE: &str = "/api/v1/admin/cas/{id}/emergency-retire";

    /// `GET` with [`super::NotificationQuery`] as the query string →
    /// `[`[`super::Notification`]`]`, newest first. Admin, owner, auditor.
    pub const ADMIN_NOTIFICATIONS: &str = "/api/v1/admin/notifications";
    /// `POST` (no body) → [`super::Notification`]. Admin, owner.
    pub const ADMIN_NOTIFICATION_READ: &str = "/api/v1/admin/notifications/{id}/read";
    /// `POST` (no body) → 204: marks every notification read. Admin, owner.
    pub const ADMIN_NOTIFICATIONS_READ_ALL: &str = "/api/v1/admin/notifications/read-all";

    /// `GET` → `[`[`super::BreakGlassCertificate`]`]` (admin, owner, auditor);
    /// `POST` [`super::BreakGlassInput`] → [`super::BreakGlassIssued`] (owner
    /// only; the certificate is shown once and stored nowhere).
    pub const ADMIN_BREAK_GLASS: &str = "/api/v1/admin/break-glass";
    /// `POST` [`super::CommentRequest`] → [`super::BreakGlassCertificate`].
    /// Owner only.
    pub const ADMIN_BREAK_GLASS_REVOKE: &str = "/api/v1/admin/break-glass/{id}/revoke";

    /// `GET` → [`super::ScimStatus`]. Admin, owner.
    pub const ADMIN_SCIM: &str = "/api/v1/admin/scim";
    /// `POST` (no body) → [`super::ScimTokenIssued`]: creates the SCIM bearer
    /// token or replaces the current one (shown once). `DELETE` → 204: turns
    /// SCIM off. Owner only.
    pub const ADMIN_SCIM_TOKEN: &str = "/api/v1/admin/scim/token";

    // ── SCIM 2.0 (RFC 7643/7644; `Authorization: Bearer <SCIM token>`) ──
    // Bodies are `application/scim+json`; errors are SCIM error objects.
    pub const SCIM_BASE: &str = "/scim/v2";
    /// `GET`.
    pub const SCIM_SERVICE_PROVIDER_CONFIG: &str = "/scim/v2/ServiceProviderConfig";
    /// `GET` (also `/scim/v2/Schemas/{id}`).
    pub const SCIM_SCHEMAS: &str = "/scim/v2/Schemas";
    /// `GET` (also `/scim/v2/ResourceTypes/{id}`).
    pub const SCIM_RESOURCE_TYPES: &str = "/scim/v2/ResourceTypes";
    /// `GET` `?filter=userName eq "…"&startIndex=&count=` → ListResponse;
    /// `POST` → 201 User.
    pub const SCIM_USERS: &str = "/scim/v2/Users";
    /// `GET`, `PUT`, `PATCH` → User; `DELETE` → 204 (the member is
    /// deactivated and offboarded, never erased).
    pub const SCIM_USER: &str = "/scim/v2/Users/{id}";
    /// `GET` `?filter=displayName eq "…"` → ListResponse; `POST` → 201 Group.
    pub const SCIM_GROUPS: &str = "/scim/v2/Groups";
    /// `GET`, `PUT`, `PATCH` → Group (or 204 for `PATCH`); `DELETE` → 204.
    pub const SCIM_GROUP: &str = "/scim/v2/Groups/{id}";
}

// ───────────────────────── health ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Health {
    /// `ok` or `unavailable`. Nothing else is told to an anonymous caller.
    pub status: String,
}

// ───────────────────────── access on request ─────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum AccessRequestStatus {
    Pending,
    /// The grant runs until `grant_expires_at`; after that the request stays
    /// `approved` and simply grants nothing.
    Approved,
    Denied,
    /// Withdrawn by the requester.
    Cancelled,
    /// Nobody decided in time.
    Expired,
    /// An approved grant ended early by an admin.
    Revoked,
}

/// One just-in-time policy the caller matches, and what it offers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct RequestableAccess {
    pub policy_id: String,
    pub policy_name: String,
    pub environments: Vec<Environment>,
    pub groups: Vec<ServerGroup>,
    pub max_duration_secs: u32,
}

/// Exactly one of `environment` and `group_id` is set.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AccessRequestInput {
    pub environment: Option<Environment>,
    pub group_id: Option<String>,
    /// How long the access is needed: 5 minutes … the policy's maximum.
    pub duration_secs: u32,
    /// Why (a ticket, an incident): 1–500 characters.
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AccessRequest {
    pub id: String,
    pub member_id: String,
    pub member_login: String,
    pub policy_id: String,
    pub policy_name: String,
    pub environment: Option<Environment>,
    pub group_id: Option<String>,
    /// The certificate principal the grant adds (`env-prod`, `grp-billing`).
    pub principal: String,
    pub duration_secs: u32,
    pub reason: String,
    pub status: AccessRequestStatus,
    #[ts(type = "number")]
    pub created_at: i64,
    /// Undecided by then, the request expires.
    #[ts(type = "number")]
    pub expires_at: i64,
    pub decided_by_member_id: Option<String>,
    pub decided_by_login: Option<String>,
    #[ts(type = "number | null")]
    pub decided_at: Option<i64>,
    /// The approver's (or revoker's) comment.
    pub comment: String,
    /// End of the grant (`decided_at + duration_secs`). No certificate issued
    /// under the grant is valid after it.
    #[ts(type = "number | null")]
    pub grant_expires_at: Option<i64>,
    /// Name of the group asked for (`groupId`), as it was when the request
    /// was made; `null` for an environment.
    #[serde(default)]
    #[ts(optional)]
    pub group_name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AccessDecision {
    pub approve: bool,
    /// Up to 500 characters; may be empty.
    pub comment: String,
}

/// Filters of `GET /api/v1/admin/access-requests` and of the member route.
///
/// Paged (`?page=`, [`crate::listing`]), both routes also filter by `status`,
/// `memberId` and `id` (one request: the admin opened it from a
/// notification). Sort: `requested`, `member`, `status`, `expires`,
/// `decided`, `until` (end of the grant). Search: requester login (and
/// display name for an administrator), principal, group, policy, reason,
/// comment, decider login. Tags: one per status (`pending`, `approved`…) and
/// `running` (approved, grant not over yet).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AccessRequestQuery {
    pub status: Option<AccessRequestStatus>,
    pub member_id: Option<String>,
    /// Member route only: `mine` (default), `approve` (pending requests the
    /// caller decides) or, phase 3, `granted` (running grants of others the
    /// caller may end early, `phase3_client::routes::ACCESS_REQUEST_END`).
    pub scope: Option<String>,
    /// Paged only: the one request with this id.
    #[serde(default)]
    #[ts(optional)]
    pub id: Option<String>,
}

/// Body of the calls that take only a free-text comment (may be empty).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CommentRequest {
    #[serde(default)]
    pub comment: String,
}

// ───────────────────────── four-eyes ─────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "team/")]
pub enum PendingChangeStatus {
    Pending,
    /// Approved by a second person and applied.
    Approved,
    Rejected,
    /// Withdrawn by its author.
    Cancelled,
    Expired,
}

/// A production-affecting change that waits for a second admin/owner
/// (threat T3). Answered with `202` by the call that proposed it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct PendingChange {
    pub id: String,
    /// `policy.create`, `policy.update`, `server.update`, `member.role`,
    /// `member.credentials.reset`, `settings.security`, `ca.emergency_retire`.
    pub kind: String,
    /// One line in English for lists (`policy "Prod SRE": create`).
    pub summary: String,
    /// The policy, server or member the change is about, if it exists yet.
    pub target_id: Option<String>,
    pub author_member_id: String,
    pub author_login: String,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub expires_at: i64,
    pub status: PendingChangeStatus,
    pub decided_by_member_id: Option<String>,
    pub decided_by_login: Option<String>,
    #[ts(type = "number | null")]
    pub decided_at: Option<i64>,
    pub comment: String,
    /// What was proposed, as the body of the original call (secrets and
    /// password hashes removed).
    #[ts(type = "Record<string, unknown>")]
    pub change: serde_json::Value,
    /// The target as it was when the change was proposed (same shape as the
    /// answer of the target's `GET`, secrets removed); `null` for a creation
    /// or a change proposed by an older server.
    #[serde(default)]
    #[ts(optional, type = "Record<string, unknown> | null")]
    pub before: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct PendingChangeQuery {
    pub status: Option<PendingChangeStatus>,
}

// ───────────────────────── security settings, diagnostics ─────────────────────────

/// Settings of phase 2, apart from `SpaceSettings` so that an older admin UI
/// saving the whole `SpaceSettings` object cannot switch them off.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct SecuritySettings {
    /// Production-affecting changes need a second admin/owner. Off by default.
    pub four_eyes: bool,
    /// An unanswered pending change expires after this (1 hour … 30 days;
    /// default 7 days).
    pub pending_change_ttl_secs: u32,
    /// An undecided access request expires after this (5 minutes … 7 days;
    /// default 24 hours).
    pub access_request_ttl_secs: u32,
    /// A server that has not applied the current KRL this long after it
    /// changed is lagging (1 minute … 1 day; default 5 minutes).
    pub revocation_lag_secs: u32,
    /// An enrolled server whose agent has been silent this long is lagging
    /// (1 minute … 7 days; default 10 minutes).
    pub agent_silence_secs: u32,
    /// Lifetime of a break-glass certificate when the request names none
    /// (1 … 90 days; default 30).
    pub break_glass_ttl_days: u32,
    /// Where notifications are posted; none = they are only listed.
    pub notify_webhook: Option<NotifyWebhook>,
    /// Terminal may open the web admin already signed in with a one-time
    /// ticket (`crate::handoff`). Always present in answers (on by default);
    /// absent in a request = keep the current value, so an admin UI that does
    /// not know the setting cannot switch it back on.
    #[serde(default)]
    #[ts(optional)]
    pub admin_handoff: Option<bool>,
}

/// `POST <url>` with `Authorization: Bearer <token>` and the JSON body
/// `{"space": "<slug>", "notification": `[`Notification`]`}`. Retried with
/// growing pauses for about a day, then marked `failed`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct NotifyWebhook {
    /// `https://…` (plain `http://` only for a loopback address).
    pub url: String,
    /// Write-only: empty in answers, kept when empty in a request to the
    /// same URL.
    pub token: String,
}

/// What an admin should know about how this server runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerDiagnostics {
    pub server_version: String,
    /// Newest database migration applied.
    #[ts(type = "number")]
    pub schema_version: i64,
    pub public_url_https: bool,
    /// The server was started with the override that allows a plain-HTTP
    /// public URL on a non-loopback address.
    pub insecure_http_override: bool,
    pub trusted_proxy_hops: u8,
    /// Signs that `JAFARI_TEAM_TRUSTED_PROXY_HOPS` does not match the
    /// deployment (English text); empty = nothing noticed.
    pub proxy_warnings: Vec<String>,
    pub local_login_enabled: bool,
    pub scim_enabled: bool,
    pub four_eyes: bool,
    pub lagging_servers: u32,
    pub unread_notifications: u32,
    pub pending_changes: u32,
    pub pending_access_requests: u32,
}

// ───────────────────────── CA rotation ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CaRotateRequest {
    /// `user` or `host`.
    pub kind: String,
}

/// Body of [`routes::ADMIN_CA_EMERGENCY_RETIRE`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CaEmergencyRetireRequest {
    /// Why (the leak, the incident number): 1–500 characters, required.
    /// Stored in the audit record and the notification.
    pub reason: String,
    /// The SHA-256 fingerprint of the CA being retired, exactly as
    /// [`crate::CaInfo::fingerprint`] has it: the caller names what it cuts
    /// off, not only an id.
    pub fingerprint: String,
}

/// Answer of [`routes::ADMIN_CA_EMERGENCY_RETIRE`] once it took effect.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CaEmergencyRetired {
    /// Every authority, as `GET ADMIN_CAS` lists them now.
    pub cas: Vec<crate::CaInfo>,
    /// What a normal retirement would have waited for, in English (the
    /// blockers that were overridden): those certificates stop working now.
    pub overridden: Vec<String>,
    /// Servers without the agent (prepared by hand, D-20) that still trust
    /// the retired CA, or still present a host certificate from it, until
    /// they are prepared again. Names.
    pub manual_servers: Vec<String>,
    /// Host CA only: servers and gateways given a host certificate of the
    /// signing CA by this call (agents and gateways fetch it themselves).
    pub resigned: Vec<String>,
}

// ───────────────────────── notifications ─────────────────────────

/// Something an administrator should look at. Kinds: `revocation.lag`,
/// `sshd.bypass`, `access.production_granted`, `login.lockout`,
/// `approval.pending`, `ca.rotation.started`, `ca.rotation.retirable`,
/// `ca.retired`, `ca.retired.emergency` (critical), `agent.error`, `breakglass.issued`, `breakglass.used`,
/// `breakglass.revoked`, `member.credentials.reset`,
/// `member.login.after_reset`, `settings.four_eyes`, `sshd.revoked_active`
/// (a session of a revoked credential the agent could not end),
/// `agent.enforcement` (certificates-only is not in effect on a server).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct Notification {
    pub id: String,
    #[ts(type = "number")]
    pub at: i64,
    pub kind: String,
    /// `info`, `warning` or `critical`.
    pub severity: String,
    /// One line in English; clients may show their own text by `kind`.
    pub title: String,
    pub member_id: Option<String>,
    pub server_id: Option<String>,
    /// Kind-specific details as a JSON object.
    #[ts(type = "Record<string, unknown>")]
    pub details: serde_json::Value,
    /// Read state is shared by all administrators.
    pub read: bool,
    pub read_by_login: Option<String>,
    #[ts(type = "number | null")]
    pub read_at: Option<i64>,
    /// Webhook delivery: `none` (no webhook configured), `pending`,
    /// `delivered` or `failed`.
    pub delivery: String,
    /// `seq` of the audit record of the event this notification reports;
    /// `null` for states the server noticed itself (e.g. a lagging server).
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub audit_seq: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct NotificationQuery {
    /// `true`: unread only.
    pub unread: Option<bool>,
    /// Exact kind, or a prefix when it ends with `*`.
    pub kind: Option<String>,
    /// 100 by default, at most 500.
    pub limit: Option<u32>,
}

// ───────────────────────── break-glass ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct BreakGlassInput {
    /// OpenSSH ed25519 public key line. The private key never leaves the
    /// owner's safe; the server never sees it.
    pub public_key: String,
    /// Short name for lists and the key id (`safe-1`): letters, digits,
    /// `-`, `_`, `.`, at most 32.
    pub label: String,
    /// 1 … 90; absent = the space's `breakGlassTtlDays`.
    pub ttl_days: Option<u32>,
    /// Why the emergency certificate is needed: 1–500 characters, required
    /// (an empty one is `400`). Stored, audited, shown in the list.
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub justification: String,
}

/// What the server remembers about an emergency certificate (never the
/// certificate itself).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct BreakGlassCertificate {
    pub id: String,
    #[ts(type = "number")]
    pub serial: u64,
    /// `break-glass@<space>/<label>/<serial>`: what sshd logs when it is used.
    pub key_id: String,
    pub label: String,
    /// `SHA256:…` of the public key it is bound to.
    pub fingerprint: String,
    pub issued_by_member_id: String,
    pub issued_by_login: String,
    #[ts(type = "number")]
    pub issued_at: i64,
    #[ts(type = "number")]
    pub valid_before: i64,
    #[ts(type = "number | null")]
    pub revoked_at: Option<i64>,
    pub revoked_by_login: Option<String>,
    /// Last `sshd.accepted` an agent reported for it.
    #[ts(type = "number | null")]
    pub last_used_at: Option<i64>,
    /// The owner's reason given when it was issued (empty for certificates
    /// issued before it was asked).
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub justification: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct BreakGlassIssued {
    /// OpenSSH certificate line. Shown once: store it next to the private
    /// key, the server keeps no copy.
    pub certificate: String,
    pub info: BreakGlassCertificate,
}

// ───────────────────────── SCIM ─────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ScimStatus {
    pub enabled: bool,
    /// `<public URL>/scim/v2`: the tenant URL for Entra ID / Okta.
    pub base_url: String,
    #[ts(type = "number | null")]
    pub token_created_at: Option<i64>,
    #[ts(type = "number | null")]
    pub token_last_used_at: Option<i64>,
    /// Members provisioned through SCIM.
    pub users: u32,
    pub groups: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ScimTokenIssued {
    /// The bearer token for the identity provider. Shown once; the server
    /// stores only its hash.
    pub token: String,
    pub base_url: String,
    #[ts(type = "number")]
    pub created_at: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase1_bodies_still_parse() {
        // A phase 1 client knows none of the new fields.
        let input: crate::TeamServerInput = serde_json::from_str(
            r#"{"name":"a","host":"h","port":22,"environment":"testing","groupId":null,
                "osUsers":[],"notes":""}"#,
        )
        .unwrap();
        assert!(!input.enforce_certificates_only && input.break_glass_users.is_empty());
        let policy: crate::PolicyInput = serde_json::from_str(
            r#"{"name":"p","subjects":{"memberIds":[],"roles":[],"idpGroups":[]},
                "environments":[],"groupIds":[],"ttlSecs":900,"permitPortForwarding":false,
                "permitAgentForwarding":false,"sourceAddresses":[],"enabled":true}"#,
        )
        .unwrap();
        assert!(!policy.requires_approval && policy.max_request_secs == 0);
        let bundle: crate::AgentBundle = serde_json::from_str(
            r#"{"configVersion":1,"userCas":[],"osUsers":[],"hostCertificate":null,
                "krlVersion":1,"krl":"","pollIntervalSecs":30}"#,
        )
        .unwrap();
        assert!(!bundle.enforce_certificates_only);
        let j = serde_json::to_value(&bundle).unwrap();
        assert_eq!(j["enforceCertificatesOnly"], false);
        let approve: crate::server_ext::LoginApproveRequest =
            serde_json::from_str(r#"{"login":"x","approve":false}"#).unwrap();
        assert!(approve.user_code.is_none() && approve.approval_token.is_none());
    }

    #[test]
    fn statuses_are_lowercase() {
        assert_eq!(
            serde_json::to_value(AccessRequestStatus::Approved).unwrap(),
            "approved"
        );
        assert_eq!(
            serde_json::to_value(PendingChangeStatus::Rejected).unwrap(),
            "rejected"
        );
    }
}
