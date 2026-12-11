//! Storage boundary. Everything the server knows lives behind [`Store`], so
//! nodes hold no state of their own (TD-011) and handlers can be exercised
//! in-process against the in-memory implementation.
//!
//! A unit of work is a [`Tx`]: reads and writes are atomic, and an audit
//! record appended in the transaction commits or disappears together with the
//! action it describes. Dropping a `Tx` without `commit` rolls it back.

pub mod gateway;
#[cfg(test)]
pub mod mem;
pub mod pg;

use async_trait::async_trait;
use jafari_team_proto::AuditRecord;

use crate::model::*;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// A uniqueness rule of the schema was violated.
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("database: {0}")]
    Db(String),
}

pub type StoreResult<T> = Result<T, StoreError>;

#[async_trait]
pub trait Store: Send + Sync + 'static {
    async fn begin(&self) -> StoreResult<Box<dyn Tx>>;
    /// Newest schema migration applied, when the database answers and its
    /// schema is exactly the one this binary was built for; an error
    /// otherwise (readiness probe, diagnostics).
    async fn schema_version(&self) -> StoreResult<i64>;
}

#[async_trait]
pub trait Tx: Send + gateway::GatewayTx {
    async fn commit(self: Box<Self>) -> StoreResult<()>;

    // ── space ──
    async fn space(&mut self) -> StoreResult<Option<SpaceRow>>;
    /// Same, holding the row until the transaction ends: serialises every
    /// change of the counters (serials, KRL and configuration versions).
    async fn space_lock(&mut self) -> StoreResult<Option<SpaceRow>>;
    async fn space_insert(&mut self, row: &SpaceRow) -> StoreResult<()>;
    async fn space_update(&mut self, row: &SpaceRow) -> StoreResult<()>;

    // ── certificate authorities ──
    async fn ca_insert(&mut self, row: &CaRow) -> StoreResult<()>;
    /// Oldest first.
    async fn cas(&mut self) -> StoreResult<Vec<CaRow>>;
    /// `active`, `retired_at` and the sealed key (re-sealing) only.
    async fn ca_update(&mut self, row: &CaRow) -> StoreResult<()>;

    // ── members ──
    async fn member_insert(&mut self, row: &MemberRow) -> StoreResult<()>;
    async fn member_update(&mut self, row: &MemberRow) -> StoreResult<()>;
    async fn member_get(&mut self, id: &str) -> StoreResult<Option<MemberRow>>;
    /// Same, holding the row: for every read-modify-write of a member.
    async fn member_lock(&mut self, id: &str) -> StoreResult<Option<MemberRow>>;
    /// Sets `last_seen_at` only, so a request in flight never writes back a
    /// stale copy of the row (its role, its `active` flag).
    async fn member_touch(&mut self, id: &str, now: i64) -> StoreResult<()>;
    /// Case-insensitive; locks the row (login mutates throttling and TOTP state).
    async fn member_by_email(&mut self, email: &str) -> StoreResult<Option<MemberRow>>;
    async fn member_by_login(&mut self, login: &str) -> StoreResult<Option<MemberRow>>;
    async fn member_by_oidc_subject(&mut self, subject: &str) -> StoreResult<Option<MemberRow>>;
    async fn members(&mut self) -> StoreResult<Vec<MemberRow>>;

    // ── sessions ──
    async fn session_insert(&mut self, row: &SessionRow) -> StoreResult<()>;
    async fn session_by_token_hash(&mut self, hash: &str) -> StoreResult<Option<SessionRow>>;
    async fn session_revoke(&mut self, id: &str, now: i64) -> StoreResult<()>;
    async fn sessions_revoke_for_member(&mut self, member_id: &str, now: i64) -> StoreResult<()>;
    /// Ends the sessions bound to a device (it was disabled or revoked).
    async fn sessions_revoke_for_device(&mut self, device_id: &str, now: i64) -> StoreResult<()>;
    /// Binds a session to its device, unless it is bound already.
    async fn session_bind_device(&mut self, id: &str, device_id: &str) -> StoreResult<()>;
    /// No session outlives `created_at + ttl_secs` (the owner lowered the
    /// session lifetime).
    async fn sessions_clamp_ttl(&mut self, ttl_secs: i64) -> StoreResult<()>;

    // ── pending logins ──
    async fn login_insert(&mut self, row: &LoginRow) -> StoreResult<()>;
    /// Both getters lock the row: approval and the poll that consumes it race.
    async fn login_get(&mut self, id: &str) -> StoreResult<Option<LoginRow>>;
    async fn login_by_poll_hash(&mut self, hash: &str) -> StoreResult<Option<LoginRow>>;
    async fn login_update(&mut self, row: &LoginRow) -> StoreResult<()>;
    /// Pending, unexpired logins started from one address, oldest first.
    async fn logins_pending_for_ip(&mut self, ip: &str, now: i64) -> StoreResult<Vec<LoginRow>>;

    // ── OIDC round trips ──
    async fn oidc_state_insert(&mut self, row: &OidcStateRow) -> StoreResult<()>;
    /// Removes and returns: a state value works once.
    async fn oidc_state_take(&mut self, state_hash: &str) -> StoreResult<Option<OidcStateRow>>;

    // ── throttling ──
    async fn throttle_get(&mut self, key: &str) -> StoreResult<Option<ThrottleRow>>;
    async fn throttle_put(&mut self, row: &ThrottleRow) -> StoreResult<()>;
    async fn throttle_delete(&mut self, key: &str) -> StoreResult<()>;

    // ── devices ──
    async fn device_insert(&mut self, row: &DeviceRow) -> StoreResult<()>;
    async fn device_update(&mut self, row: &DeviceRow) -> StoreResult<()>;
    /// Locks the row: issuing a certificate and disabling the device race.
    async fn device_get(&mut self, id: &str) -> StoreResult<Option<DeviceRow>>;
    async fn device_by_fingerprint(&mut self, fingerprint: &str) -> StoreResult<Option<DeviceRow>>;
    async fn devices(&mut self) -> StoreResult<Vec<DeviceRow>>;
    async fn devices_for_member(&mut self, member_id: &str) -> StoreResult<Vec<DeviceRow>>;

    // ── certificate requests ──
    async fn nonce_insert(&mut self, row: &NonceRow) -> StoreResult<()>;
    /// Removes and returns: a nonce works once.
    async fn nonce_take(&mut self, nonce_hash: &str) -> StoreResult<Option<NonceRow>>;
    async fn certificate_insert(&mut self, row: &CertificateRow) -> StoreResult<()>;
    async fn certificate_get(&mut self, serial: i64) -> StoreResult<Option<CertificateRow>>;
    /// Latest `valid_before` among the certificates of a device.
    async fn certificates_latest_expiry(&mut self, device_id: &str) -> StoreResult<Option<i64>>;
    /// Latest `valid_before` among the user certificates one CA signed that
    /// can still log in: revoked ones (their serial, or their device key, in
    /// a KRL entry active at `now`) are left out, the KRL stops them already
    /// (D-46). `with_unattributed` also counts rows that name no CA (the
    /// first one's).
    async fn certificates_latest_expiry_for_ca(
        &mut self,
        ca_id: &str,
        with_unattributed: bool,
        now: i64,
    ) -> StoreResult<Option<i64>>;

    // ── catalog ──
    async fn group_insert(&mut self, row: &GroupRow) -> StoreResult<()>;
    async fn group_update(&mut self, row: &GroupRow) -> StoreResult<()>;
    async fn group_delete(&mut self, id: &str) -> StoreResult<()>;
    async fn group_get(&mut self, id: &str) -> StoreResult<Option<GroupRow>>;
    async fn groups(&mut self) -> StoreResult<Vec<GroupRow>>;

    async fn server_insert(&mut self, row: &ServerRow) -> StoreResult<()>;
    async fn server_update(&mut self, row: &ServerRow) -> StoreResult<()>;
    async fn server_delete(&mut self, id: &str) -> StoreResult<()>;
    /// Both single-row getters lock: admins and the agent update the same row.
    async fn server_get(&mut self, id: &str) -> StoreResult<Option<ServerRow>>;
    async fn server_by_agent_token_hash(&mut self, hash: &str) -> StoreResult<Option<ServerRow>>;
    async fn servers(&mut self) -> StoreResult<Vec<ServerRow>>;

    async fn enroll_token_insert(&mut self, row: &EnrollTokenRow) -> StoreResult<()>;
    /// Marks an unused, unexpired token used and returns it; `None` otherwise.
    async fn enroll_token_take(
        &mut self,
        token_hash: &str,
        now: i64,
    ) -> StoreResult<Option<EnrollTokenRow>>;

    async fn policy_insert(&mut self, row: &PolicyRow) -> StoreResult<()>;
    async fn policy_update(&mut self, row: &PolicyRow) -> StoreResult<()>;
    async fn policy_delete(&mut self, id: &str) -> StoreResult<()>;
    async fn policy_get(&mut self, id: &str) -> StoreResult<Option<PolicyRow>>;
    async fn policies(&mut self) -> StoreResult<Vec<PolicyRow>>;

    // ── revocation ──
    async fn revocation_insert(&mut self, row: &RevocationRow) -> StoreResult<()>;
    /// Newest first.
    async fn revocations(&mut self) -> StoreResult<Vec<RevocationRow>>;
    async fn krl_entry_insert(&mut self, row: &KrlEntryRow) -> StoreResult<()>;
    /// Entries whose covered certificates may still be valid at `now`.
    async fn krl_entries_active(&mut self, now: i64) -> StoreResult<Vec<KrlEntryRow>>;

    // ── audit ──
    /// Takes the chain head (`seq`, `hash`) and holds it until the transaction
    /// ends, so appends from any number of nodes form one line.
    async fn audit_head_lock(&mut self) -> StoreResult<(i64, String)>;
    /// The head as committed, without holding it (read-only verification).
    async fn audit_head(&mut self) -> StoreResult<(i64, String)>;
    /// Inserts the record and moves the head to it.
    async fn audit_insert(&mut self, record: &AuditRecord) -> StoreResult<()>;
    async fn audit_query(&mut self, filter: &AuditFilter) -> StoreResult<Vec<AuditRecord>>;
    /// Records `audit_query` would match, ignoring `limit`, `offset` and the order.
    async fn audit_count(&mut self, filter: &AuditFilter) -> StoreResult<u64>;
    /// Records with `seq > after`, oldest first.
    async fn audit_after(&mut self, after: i64, limit: i64) -> StoreResult<Vec<AuditRecord>>;

    // ── SIEM export ──
    /// Sequence number delivered last, holding the cursor until the
    /// transaction ends; `None` when another node holds it right now.
    async fn siem_cursor_lock(&mut self) -> StoreResult<Option<i64>>;
    async fn siem_cursor_set(&mut self, seq: i64) -> StoreResult<()>;

    // ── presence ──
    /// Replaces what one device reported with its new heartbeat.
    async fn presence_replace(
        &mut self,
        member_id: &str,
        device_id: &str,
        rows: &[PresenceRow],
    ) -> StoreResult<()>;
    async fn presence_since(&mut self, heartbeat_after: i64) -> StoreResult<Vec<PresenceRow>>;

    // ── phase 2 records (records.rs gives them types) ──
    /// Inserts or replaces.
    async fn record_put(
        &mut self,
        kind: &str,
        id: &str,
        data: &str,
        sort_at: i64,
    ) -> StoreResult<()>;
    /// Locks the row: every read-modify-write of a record goes through it.
    async fn record_get(&mut self, kind: &str, id: &str) -> StoreResult<Option<String>>;
    /// Newest (`sort_at`) first.
    async fn records(&mut self, kind: &str, limit: i64) -> StoreResult<Vec<String>>;
    async fn record_delete(&mut self, kind: &str, id: &str) -> StoreResult<()>;

    /// Takes a named cluster-wide lock until the transaction ends; `false`
    /// when another node holds it (background workers take turns).
    async fn worker_lock(&mut self, name: &str) -> StoreResult<bool>;

    // ── housekeeping ──
    /// Deletes what can no longer matter: expired logins, OIDC states, nonces,
    /// enrolment tokens, sessions, stale presence and throttling rows.
    async fn purge_expired(&mut self, now: i64) -> StoreResult<()>;
}
