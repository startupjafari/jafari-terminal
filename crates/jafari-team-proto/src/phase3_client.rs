//! Phase 3, client side: what Terminal and the web admin need beyond the
//! gateway contract ([`crate::gateway`]). Everything here is additive: older
//! clients never call these routes, and older servers answer `404`, which
//! clients treat as "not supported".
//!
//! - [`routes::ACCESS_CAPABILITIES`]: whether the caller decides access
//!   requests (server truth for the «Запросы на одобрение» button) and may
//!   end a grant early.
//! - [`routes::ACCESS_REQUEST_END`]: an approver ends an approved grant
//!   early (TD-020: the same people who may decide a request under the
//!   policy; never the requester through this route).
//! - [`routes::ADMIN_COUNTS`]: one cheap call for the admin badges.
//! - [`routes::ADMIN_SERVER_PREPARE`]: everything an administrator's Terminal
//!   needs to prepare a server **without the agent** for team access (user
//!   CAs, principals files, the KRL); the host certificate comes from
//!   [`crate::gateway::routes::ADMIN_SERVER_HOST_CERTIFICATE`].
//! - [`GatewayRefusal`]: logins the gateway refused before asking the Team
//!   Server (no certificate, not a user certificate, a foreign CA, …),
//!   batched in [`crate::gateway::GatewayHeartbeat::refusals`] and audited as
//!   `gateway.login.refused`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::OsUser;
use crate::gateway::ServerAccess;

/// Most refusals one heartbeat may carry; the gateway folds the rest into
/// the `count` of the entries it keeps, and the server ignores what is over.
pub const MAX_REFUSALS_PER_HEARTBEAT: usize = 50;
/// Most `gateway.login.refused` audit records the server writes for one
/// gateway in [`REFUSAL_WINDOW_SECS`]; beyond that it writes a single
/// `gateway.login.refused.suppressed` record per window with the count.
pub const MAX_REFUSAL_RECORDS_PER_WINDOW: u32 = 200;
pub const REFUSAL_WINDOW_SECS: i64 = 600;

pub mod routes {
    // ── member ──
    /// `GET` → [`super::AccessCapabilities`].
    pub const ACCESS_CAPABILITIES: &str = "/api/v1/access/capabilities";
    /// `GET` `crate::phase2::routes::ACCESS_REQUESTS` with `?scope=granted`
    /// lists them: approved, still running grants of others under policies
    /// the caller decides.
    ///
    /// `POST` [`crate::phase2::CommentRequest`] →
    /// [`crate::phase2::AccessRequest`] (status `revoked`): ends an approved,
    /// still running grant. Admin, owner, or a member named in the policy's
    /// `approverMemberIds`; never the requester (`403`). Not running any
    /// more → `409`. Audit `access.request.revoked` with `details.via =
    /// "approver"`.
    pub const ACCESS_REQUEST_END: &str = "/api/v1/access/requests/{id}/end";

    // ── admin ──
    /// `GET` → [`super::AdminCounts`]. Admin, owner, auditor.
    pub const ADMIN_COUNTS: &str = "/api/v1/admin/counts";
    /// `GET` → [`super::ServerPreparation`]. Admin, owner. `409` when the
    /// server has an agent (the agent prepares it).
    pub const ADMIN_SERVER_PREPARE: &str = "/api/v1/admin/servers/{id}/prepare";
}

/// What the caller may do with access requests, from the server's truth.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AccessCapabilities {
    /// Admin or owner, or named as an approver in an enabled policy that
    /// requires approval.
    pub approver: bool,
}

/// Counters for the admin badges, in one call.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct AdminCounts {
    /// Four-eyes changes waiting for a decision (all of them).
    pub pending_changes: u32,
    /// Of those, the ones the caller may decide (admin/owner, not the author).
    pub changes_awaiting_me: u32,
    /// Notifications nobody has marked read.
    pub unread_notifications: u32,
    /// Access requests waiting for the caller's decision.
    pub approval_inbox: u32,
}

/// What a server without the agent needs to accept team certificates
/// (ADMIN_GUIDE §9.2, §25.4). Public material only: CA public keys, the
/// principals per OS user and the revocation list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerPreparation {
    pub server_id: String,
    pub server_name: String,
    /// The catalog address: what the host certificate is issued for.
    pub host: String,
    pub port: u16,
    pub access: ServerAccess,
    /// OpenSSH public key lines of the user CAs (`TrustedUserCAKeys`).
    pub user_cas: Vec<String>,
    /// One `AuthorizedPrincipalsFile` per OS user, exactly as the agent would
    /// write them for the server's access mode.
    pub principals: Vec<OsUser>,
    /// OpenSSH KRL, base64 (`RevokedKeys`).
    pub krl: String,
    #[ts(type = "number")]
    pub krl_version: u64,
}

/// A login the gateway refused before asking the Team Server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct GatewayRefusal {
    /// First time this (address, username, reason, key) was refused in the
    /// batch.
    #[ts(type = "number")]
    pub at: i64,
    pub client_address: String,
    /// The SSH username as sent (at most 200 characters).
    pub username: String,
    /// `password`, `keyboard-interactive`, `none`, `plain key`, `not a user
    /// certificate`, `not signed by a user CA of this space, or not valid
    /// now`, `too many attempts`, `gateway disabled`.
    pub reason: String,
    /// `SHA256:…` of the offered key, if any.
    #[serde(default)]
    pub fingerprint: String,
    /// Key id of the offered certificate, if any (at most 200 characters).
    #[serde(default)]
    pub key_id: String,
    /// How many times in the batch (≥ 1).
    pub count: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn additive_fields_default_when_absent() {
        // Bodies of phase 2/3 programs without the new fields still parse.
        let s: crate::AccessibleServer = serde_json::from_str(
            r#"{"id":"s","name":"n","host":"h","port":22,"environment":"testing",
                "group":null,"osUsers":["deploy"],"notes":""}"#,
        )
        .unwrap();
        assert_eq!(s.access, ServerAccess::Direct);
        assert!(!s.recorded);
        let hb: crate::gateway::GatewayHeartbeat =
            serde_json::from_str(r#"{"sessions":[],"version":"0.1"}"#).unwrap();
        assert!(hb.refusals.is_empty());
        let r: crate::gateway::GatewayRoute = serde_json::from_str(
            r#"{"serverId":"s","serverName":"n","environment":"testing","access":"gateway",
                "recorded":true,"osUsers":["deploy"],"usernames":["deploy%n"],"gateways":[]}"#,
        )
        .unwrap();
        assert!(!r.allow_sftp);
        let b: crate::phase2::BreakGlassInput =
            serde_json::from_str(r#"{"publicKey":"k","label":"l","ttlDays":null}"#).unwrap();
        assert!(b.justification.is_empty());
        let refusal: GatewayRefusal = serde_json::from_str(
            r#"{"at":1,"clientAddress":"10.0.0.1","username":"x","reason":"password","count":2}"#,
        )
        .unwrap();
        assert!(refusal.fingerprint.is_empty() && refusal.key_id.is_empty());
    }
}
