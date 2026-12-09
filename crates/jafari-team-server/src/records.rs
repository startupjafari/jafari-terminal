//! Phase 2 objects kept as JSON documents in the `records` table: access
//! requests, pending (four-eyes) changes, notifications, break-glass
//! certificates and SCIM groups. They are read by kind and id only, in lists
//! that stay small, so one generic table serves them all; the types here are
//! what the rest of the server sees.

use jafari_team_proto::phase2::{
    AccessRequest, BreakGlassCertificate, Notification, PendingChange,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::store::{StoreError, StoreResult, Tx};

pub const KIND_ACCESS_REQUEST: &str = "access_request";
pub const KIND_PENDING_CHANGE: &str = "pending_change";
pub const KIND_NOTIFICATION: &str = "notification";
pub const KIND_BREAK_GLASS: &str = "break_glass";
pub const KIND_SCIM_GROUP: &str = "scim_group";
pub const KIND_HANDOFF: &str = "handoff_ticket";

/// Lists are read whole; nothing here is expected to come near this.
pub const LIST_LIMIT: i64 = 5000;

/// A pending change at rest: what the API shows plus what applying it needs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeRow {
    pub public: PendingChange,
    /// The proposed action with everything needed to run it later (may hold
    /// a password hash; never answered by the API).
    pub action: serde_json::Value,
}

/// A notification at rest: the public part plus webhook delivery state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationRow {
    pub public: Notification,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default)]
    pub next_attempt_at: i64,
    #[serde(default)]
    pub last_error: String,
}

/// What is remembered about an emergency certificate, plus which CA signed
/// it (a CA is needed until its last certificate has expired).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BreakGlassRow {
    pub public: BreakGlassCertificate,
    pub ca_id: String,
}

/// A group pushed by the identity provider through SCIM. Its `display_name`
/// is what policies name in `subjects.idpGroups`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScimGroupRow {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub external_id: Option<String>,
    /// Member ids.
    pub members: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

pub type AccessRequestRow = AccessRequest;

fn decode<T: DeserializeOwned>(data: &str) -> StoreResult<T> {
    serde_json::from_str(data).map_err(|e| StoreError::Db(format!("stored record: {e}")))
}

pub async fn put<T: Serialize>(
    tx: &mut dyn Tx,
    kind: &str,
    id: &str,
    row: &T,
    sort_at: i64,
) -> StoreResult<()> {
    let data = serde_json::to_string(row).map_err(|e| StoreError::Db(format!("encode: {e}")))?;
    tx.record_put(kind, id, &data, sort_at).await
}

/// The record under its row lock.
pub async fn get<T: DeserializeOwned>(
    tx: &mut dyn Tx,
    kind: &str,
    id: &str,
) -> StoreResult<Option<T>> {
    tx.record_get(kind, id)
        .await?
        .as_deref()
        .map(decode)
        .transpose()
}

/// Every record of a kind, newest first.
pub async fn list<T: DeserializeOwned>(tx: &mut dyn Tx, kind: &str) -> StoreResult<Vec<T>> {
    tx.records(kind, LIST_LIMIT)
        .await?
        .iter()
        .map(|d| decode(d))
        .collect()
}
