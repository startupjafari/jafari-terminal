//! What the UI and the CLI see of the team mode (IPC DTOs, ADR-0007).
//! Documented for the UI in docs/teams/CLIENT_IPC.md.

use jafari_team_proto as proto;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ErrorPayload;

/// The two modes of one application (docs/teams/ARCHITECTURE.md §0).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TeamMode {
    /// No account: everything is local, no Team Server is ever contacted.
    Personal,
    /// This installation belongs to a team space (signed in, or it was and
    /// must sign in again).
    Team,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TeamState {
    SignedOut,
    /// A browser login is waiting to be approved.
    SigningIn,
    SignedIn,
    /// The session ended (expired, revoked): team servers are unavailable
    /// until the next sign-in. Personal data is untouched.
    NeedsSignIn,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamSpaceInfo {
    pub server_url: String,
    pub space_id: String,
    /// Short name used in key ids (`alice@<space>/…`).
    pub space: String,
    pub space_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamMemberInfo {
    pub id: String,
    pub login: String,
    pub email: String,
    pub display_name: String,
    pub role: proto::Role,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamDeviceInfo {
    pub id: String,
    pub name: String,
    /// `pending`: an administrator must approve this device first.
    pub status: proto::DeviceStatus,
    /// `SHA256:…` of the device key.
    pub fingerprint: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TeamCertificateState {
    Valid,
    Expired,
}

/// The current user certificate (never its key).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamCertificateInfo {
    #[ts(type = "number")]
    pub serial: u64,
    pub key_id: String,
    /// Access labels (`env-prod`, `grp-billing` …).
    pub principals: Vec<String>,
    /// Unix seconds.
    #[ts(type = "number")]
    pub valid_after: i64,
    #[ts(type = "number")]
    pub valid_before: i64,
    /// When the client asks for the next one.
    #[ts(type = "number")]
    pub renew_after: i64,
    pub state: TeamCertificateState,
}

/// A browser login in progress: open `verification_url`, show `user_code`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamLoginInfo {
    pub server_url: String,
    pub space_name: String,
    pub verification_url: String,
    /// Shown here and on the browser page: the person checks they match.
    pub user_code: String,
    /// Unix seconds.
    #[ts(type = "number")]
    pub expires_at: i64,
    pub poll_interval_secs: u32,
}

/// Everything the UI needs to draw the account and the «Команда» section.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamStatus {
    pub mode: TeamMode,
    pub state: TeamState,
    /// Team mode can be used on this machine (it has an OS keychain).
    pub available: bool,
    /// Why not, when `available` is false.
    pub unavailable_reason: Option<String>,
    pub space: Option<TeamSpaceInfo>,
    pub member: Option<TeamMemberInfo>,
    pub device: Option<TeamDeviceInfo>,
    pub certificate: Option<TeamCertificateInfo>,
    /// Unix seconds.
    #[ts(type = "number | null")]
    pub session_expires_at: Option<i64>,
    /// Whether the space lets members keep personal servers (enforced by
    /// the UI; always `true` in personal mode).
    pub personal_servers_allowed: bool,
    pub login: Option<TeamLoginInfo>,
    /// The last request to the Team Server got an answer; `null` before
    /// the first request of this run.
    pub online: Option<bool>,
    /// Unix seconds of the last successful catalog and trust sync.
    #[ts(type = "number | null")]
    pub last_sync_at: Option<i64>,
    pub last_error: Option<ErrorPayload>,
    /// Client events waiting to be delivered to the space's audit log.
    pub pending_events: u32,
    /// Team sessions open in this process.
    pub open_sessions: u32,
    /// What this member may do from the app (buttons to show).
    pub capabilities: TeamCapabilities,
    /// Access on request, as of the last look at the Team Server.
    pub access: TeamAccessSummary,
}

/// What the member may do, derived from the role (and, for approving, from
/// requests that were addressed to them). All `false` when not signed in.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamCapabilities {
    /// «Управление командой»: owner, admin or auditor. `team_open_admin`
    /// opens the web admin already signed in (or its sign-in page when the
    /// space switched the hand-off off).
    pub open_admin: bool,
    /// Owner or admin, or a member a policy names as an approver (known once
    /// a request awaited them).
    pub approve_access: bool,
    /// The Team Server offers access on request (phase 2).
    pub request_access: bool,
}

/// Counts for badges; the lists come from `team_access_requests` and
/// `team_access_inbox`. Zero until the first look of this run.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamAccessSummary {
    /// Own requests waiting for a decision.
    pub pending_mine: u32,
    /// Requests of others waiting for this member's decision.
    pub awaiting_my_decision: u32,
    /// Approved grants in force right now.
    pub active_grants: u32,
    /// Unix seconds when the first of them ends.
    #[ts(type = "number | null")]
    pub next_grant_end: Option<i64>,
    /// Unix seconds of the last successful look; `null` = not yet.
    #[ts(type = "number | null")]
    pub checked_at: Option<i64>,
}

/// What `team_open_admin` did. The address itself never reaches the UI:
/// with a hand-off it is a secret for its few seconds of life.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamAdminOpened {
    /// The browser was opened with a one-time pass: the console opens
    /// signed in. `false`: it opened the console's sign-in page.
    pub signed_in: bool,
    /// Why not signed in: `team.handoff_disabled` (switched off in the
    /// space), `team.forbidden` (the role has no console), `team.signed_out`
    /// (the app's session has ended), `team.handoff_unsupported` (an older
    /// Team Server). `null` when signed in.
    pub reason: Option<String>,
}

/// The cached catalog of team servers the member may use.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TeamCatalog {
    /// Phase 3: `access` says how each server is reached (`gateway` — only
    /// through the gateway) and `recorded` whether gateway sessions are
    /// recorded.
    pub servers: Vec<proto::AccessibleServer>,
    /// Unix seconds of the sync this list comes from; `null` = never synced.
    #[ts(type = "number | null")]
    pub synced_at: Option<i64>,
    /// Phase 3: the member's gateway routes (servers with `access` `gateway`
    /// or `both`), joined to `servers` by `serverId`. Empty with an older
    /// Team Server.
    pub routes: Vec<proto::gateway::GatewayRoute>,
}

/// How `team_connect` reaches a team server (phase 3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TeamVia {
    /// The catalog decides: `gateway` servers through the gateway, `both`
    /// and `direct` servers directly.
    #[default]
    Auto,
    /// Directly; refused for a gateway-only server (`team.gateway_only`).
    Direct,
    /// Through the gateway; refused for a direct-only server
    /// (`team.gateway_unavailable`).
    Gateway,
}

/// Description of a certificate kept next to the space (SQLite): what the
/// status shows and what decides renewal. No key material.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertMeta {
    pub serial: u64,
    pub key_id: String,
    pub principals: Vec<String>,
    pub valid_after: i64,
    pub valid_before: i64,
    pub renew_after: i64,
}

impl CertMeta {
    pub fn info(&self, now: i64) -> TeamCertificateInfo {
        TeamCertificateInfo {
            serial: self.serial,
            key_id: self.key_id.clone(),
            principals: self.principals.clone(),
            valid_after: self.valid_after,
            valid_before: self.valid_before,
            renew_after: self.renew_after,
            state: if now < self.valid_before {
                TeamCertificateState::Valid
            } else {
                TeamCertificateState::Expired
            },
        }
    }
}
