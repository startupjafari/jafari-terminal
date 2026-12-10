//! Storage of phase 3: sessions through a gateway and their recordings
//! (migration `0005_gateway.sql`). A separate trait so the phase 1–2 `Tx`
//! stays as it was; every transaction implements both.

use async_trait::async_trait;
use jafari_team_proto::Environment;
use jafari_team_proto::gateway::GatewaySessionStatus;
use serde::{Deserialize, Serialize};

use super::StoreResult;

/// One session through a gateway, as stored (column `data` holds it whole).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GwSessionRow {
    pub id: String,
    pub gateway_id: String,
    pub member_id: String,
    pub member_login: String,
    pub device_id: String,
    pub device_name: String,
    pub server_id: String,
    pub server_name: String,
    pub environment: Environment,
    pub os_user: String,
    pub client_address: String,
    pub user_cert_serial: i64,
    pub user_key_id: String,
    pub session_cert_serial: i64,
    pub started_at: i64,
    pub deadline: i64,
    #[serde(default)]
    pub ended_at: Option<i64>,
    pub status: GatewaySessionStatus,
    #[serde(default)]
    pub end_reason: String,
    pub recorded: bool,
    pub record_input: bool,
    /// Chunks and bytes stored so far, and the chain value after the last.
    #[serde(default)]
    pub chunks: i64,
    #[serde(default)]
    pub bytes: i64,
    #[serde(default)]
    pub chain: String,
    /// SHA-256 of the whole cast, written when the session ends.
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub purged_at: Option<i64>,
    /// Why an admin asked for it to end, until the gateway has done it.
    #[serde(default)]
    pub terminate_requested: Option<String>,
    /// Requests refused inside the session, as reported by the gateway.
    #[serde(default)]
    pub denied: i64,
}

/// Filters of a session listing; newest first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GwSessionFilter {
    pub member_id: Option<String>,
    pub server_id: Option<String>,
    pub gateway_id: Option<String>,
    pub status: Option<GatewaySessionStatus>,
    pub recorded: Option<bool>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    /// Only sessions before this `(started_at, id)` (the page cursor).
    pub before: Option<(i64, String)>,
    pub limit: i64,
    /// Sessions to skip first (a numbered page of the web admin).
    pub offset: i64,
    /// Oldest first instead of newest first.
    pub ascending: bool,
}

impl GwSessionFilter {
    pub fn matches(&self, r: &GwSessionRow) -> bool {
        self.member_id.as_ref().is_none_or(|m| &r.member_id == m)
            && self.server_id.as_ref().is_none_or(|s| &r.server_id == s)
            && self.gateway_id.as_ref().is_none_or(|g| &r.gateway_id == g)
            && self.status.is_none_or(|s| r.status == s)
            && self.recorded.is_none_or(|x| r.recorded == x)
            && self.from.is_none_or(|t| r.started_at >= t)
            && self.to.is_none_or(|t| r.started_at < t)
            && self
                .before
                .as_ref()
                .is_none_or(|(t, id)| (r.started_at, &r.id) < (*t, id))
    }
}

/// One stored chunk of a recording.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChunkRow {
    pub seq: i64,
    pub data: Vec<u8>,
    pub chain: String,
}

pub fn status_str(s: GatewaySessionStatus) -> &'static str {
    match s {
        GatewaySessionStatus::Live => "live",
        GatewaySessionStatus::Ended => "ended",
        GatewaySessionStatus::Terminated => "terminated",
    }
}

#[async_trait]
pub trait GatewayTx: Send {
    /// Inserts or replaces.
    async fn gw_session_put(&mut self, row: &GwSessionRow) -> StoreResult<()>;
    /// Locks the row: ending, chunk uploads and termination race.
    async fn gw_session_get(&mut self, id: &str) -> StoreResult<Option<GwSessionRow>>;
    async fn gw_sessions(&mut self, filter: &GwSessionFilter) -> StoreResult<Vec<GwSessionRow>>;
    /// Sessions `gw_sessions` would match, ignoring `limit`, `offset` and the order.
    async fn gw_sessions_count(&mut self, filter: &GwSessionFilter) -> StoreResult<u64>;
    /// Recorded sessions that ended before `ended_before` and still have
    /// their recording, oldest first.
    async fn gw_sessions_to_purge(
        &mut self,
        ended_before: i64,
        limit: i64,
    ) -> StoreResult<Vec<GwSessionRow>>;

    async fn gw_chunk_insert(
        &mut self,
        session_id: &str,
        chunk: &ChunkRow,
        at: i64,
    ) -> StoreResult<()>;
    async fn gw_chunk_get(&mut self, session_id: &str, seq: i64) -> StoreResult<Option<ChunkRow>>;
    /// Chunks with `seq > after`, in order, at most `limit`.
    async fn gw_chunks(
        &mut self,
        session_id: &str,
        after: i64,
        limit: i64,
    ) -> StoreResult<Vec<ChunkRow>>;
    async fn gw_chunks_delete(&mut self, session_id: &str) -> StoreResult<()>;
}
