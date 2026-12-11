//! In-memory store for tests. A transaction works on a copy of the whole
//! state while holding the only lock, so it is trivially serialisable and a
//! dropped transaction leaves nothing behind.

use std::sync::Arc;

use async_trait::async_trait;
use jafari_team_proto::AuditRecord;
use tokio::sync::{Mutex, OwnedMutexGuard};

use super::{Store, StoreResult, Tx};
use crate::model::*;

#[path = "mem_gateway.rs"]
mod gateway;

#[derive(Clone, Debug, Default)]
pub struct MemState {
    pub space: Option<SpaceRow>,
    pub cas: Vec<CaRow>,
    pub members: Vec<MemberRow>,
    pub sessions: Vec<SessionRow>,
    pub logins: Vec<LoginRow>,
    pub oidc_states: Vec<OidcStateRow>,
    pub throttle: Vec<ThrottleRow>,
    pub devices: Vec<DeviceRow>,
    pub nonces: Vec<NonceRow>,
    pub certificates: Vec<CertificateRow>,
    pub groups: Vec<GroupRow>,
    pub servers: Vec<ServerRow>,
    pub enroll_tokens: Vec<EnrollTokenRow>,
    pub policies: Vec<PolicyRow>,
    pub revocations: Vec<RevocationRow>,
    pub krl_entries: Vec<KrlEntryRow>,
    pub audit: Vec<AuditRecord>,
    pub siem_cursor: i64,
    pub presence: Vec<PresenceRow>,
    /// (kind, id, data, sort_at)
    pub records: Vec<(String, String, String, i64)>,
    pub gw_sessions: Vec<super::gateway::GwSessionRow>,
    /// (session id, chunk)
    pub gw_chunks: Vec<(String, super::gateway::ChunkRow)>,
}

#[derive(Clone, Debug, Default)]
pub struct MemStore {
    state: Arc<Mutex<MemState>>,
}

impl MemStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Direct access for tests that tamper with stored data.
    pub async fn with<R>(&self, f: impl FnOnce(&mut MemState) -> R) -> R {
        f(&mut *self.state.lock().await)
    }
}

#[async_trait]
impl Store for MemStore {
    async fn begin(&self) -> StoreResult<Box<dyn Tx>> {
        let guard = self.state.clone().lock_owned().await;
        let work = guard.clone();
        Ok(Box::new(MemTx { guard, work }))
    }
    async fn schema_version(&self) -> StoreResult<i64> {
        Ok(0)
    }
}

#[allow(missing_debug_implementations)]
pub struct MemTx {
    guard: OwnedMutexGuard<MemState>,
    work: MemState,
}

fn upsert<T: Clone>(list: &mut Vec<T>, row: &T, same: impl Fn(&T) -> bool) {
    match list.iter_mut().find(|r| same(r)) {
        Some(slot) => *slot = row.clone(),
        None => list.push(row.clone()),
    }
}

#[async_trait]
impl Tx for MemTx {
    async fn commit(mut self: Box<Self>) -> StoreResult<()> {
        *self.guard = std::mem::take(&mut self.work);
        Ok(())
    }

    async fn space(&mut self) -> StoreResult<Option<SpaceRow>> {
        Ok(self.work.space.clone())
    }
    async fn space_lock(&mut self) -> StoreResult<Option<SpaceRow>> {
        Ok(self.work.space.clone())
    }
    async fn space_insert(&mut self, row: &SpaceRow) -> StoreResult<()> {
        self.work.space = Some(row.clone());
        Ok(())
    }
    async fn space_update(&mut self, row: &SpaceRow) -> StoreResult<()> {
        self.work.space = Some(row.clone());
        Ok(())
    }

    async fn ca_insert(&mut self, row: &CaRow) -> StoreResult<()> {
        self.work.cas.push(row.clone());
        Ok(())
    }
    async fn cas(&mut self) -> StoreResult<Vec<CaRow>> {
        Ok(self.work.cas.clone())
    }

    async fn ca_update(&mut self, row: &CaRow) -> StoreResult<()> {
        upsert(&mut self.work.cas, row, |r| r.id == row.id);
        Ok(())
    }
    async fn member_insert(&mut self, row: &MemberRow) -> StoreResult<()> {
        self.work.members.push(row.clone());
        Ok(())
    }
    async fn member_update(&mut self, row: &MemberRow) -> StoreResult<()> {
        // As in PostgreSQL: `last_seen_at` moves through `member_touch` only.
        if let Some(slot) = self.work.members.iter_mut().find(|r| r.id == row.id) {
            let last_seen_at = slot.last_seen_at;
            *slot = MemberRow {
                last_seen_at,
                ..row.clone()
            };
        }
        Ok(())
    }
    async fn member_get(&mut self, id: &str) -> StoreResult<Option<MemberRow>> {
        Ok(self.work.members.iter().find(|m| m.id == id).cloned())
    }
    async fn member_lock(&mut self, id: &str) -> StoreResult<Option<MemberRow>> {
        self.member_get(id).await
    }
    async fn member_touch(&mut self, id: &str, now: i64) -> StoreResult<()> {
        for m in self.work.members.iter_mut().filter(|m| m.id == id) {
            m.last_seen_at = Some(now);
        }
        Ok(())
    }
    async fn member_by_email(&mut self, email: &str) -> StoreResult<Option<MemberRow>> {
        Ok(self
            .work
            .members
            .iter()
            .find(|m| m.email.eq_ignore_ascii_case(email))
            .cloned())
    }
    async fn member_by_login(&mut self, login: &str) -> StoreResult<Option<MemberRow>> {
        Ok(self.work.members.iter().find(|m| m.login == login).cloned())
    }
    async fn member_by_oidc_subject(&mut self, subject: &str) -> StoreResult<Option<MemberRow>> {
        Ok(self
            .work
            .members
            .iter()
            .find(|m| m.oidc_subject.as_deref() == Some(subject))
            .cloned())
    }
    async fn members(&mut self) -> StoreResult<Vec<MemberRow>> {
        Ok(self.work.members.clone())
    }

    async fn session_insert(&mut self, row: &SessionRow) -> StoreResult<()> {
        self.work.sessions.push(row.clone());
        Ok(())
    }
    async fn session_by_token_hash(&mut self, hash: &str) -> StoreResult<Option<SessionRow>> {
        Ok(self
            .work
            .sessions
            .iter()
            .find(|s| s.token_hash == hash)
            .cloned())
    }
    async fn session_revoke(&mut self, id: &str, now: i64) -> StoreResult<()> {
        for s in self.work.sessions.iter_mut().filter(|s| s.id == id) {
            s.revoked_at.get_or_insert(now);
        }
        Ok(())
    }
    async fn sessions_revoke_for_member(&mut self, member_id: &str, now: i64) -> StoreResult<()> {
        for s in self
            .work
            .sessions
            .iter_mut()
            .filter(|s| s.member_id == member_id)
        {
            s.revoked_at.get_or_insert(now);
        }
        Ok(())
    }

    async fn sessions_revoke_for_device(&mut self, device_id: &str, now: i64) -> StoreResult<()> {
        for s in self
            .work
            .sessions
            .iter_mut()
            .filter(|s| s.device_id.as_deref() == Some(device_id))
        {
            s.revoked_at.get_or_insert(now);
        }
        Ok(())
    }
    async fn session_bind_device(&mut self, id: &str, device_id: &str) -> StoreResult<()> {
        for s in self.work.sessions.iter_mut().filter(|s| s.id == id) {
            s.device_id.get_or_insert_with(|| device_id.to_owned());
        }
        Ok(())
    }
    async fn sessions_clamp_ttl(&mut self, ttl_secs: i64) -> StoreResult<()> {
        for s in &mut self.work.sessions {
            s.expires_at = s.expires_at.min(s.created_at + ttl_secs);
        }
        Ok(())
    }
    async fn login_insert(&mut self, row: &LoginRow) -> StoreResult<()> {
        self.work.logins.push(row.clone());
        Ok(())
    }
    async fn login_get(&mut self, id: &str) -> StoreResult<Option<LoginRow>> {
        Ok(self.work.logins.iter().find(|l| l.id == id).cloned())
    }
    async fn login_by_poll_hash(&mut self, hash: &str) -> StoreResult<Option<LoginRow>> {
        Ok(self
            .work
            .logins
            .iter()
            .find(|l| l.poll_hash == hash)
            .cloned())
    }
    async fn login_update(&mut self, row: &LoginRow) -> StoreResult<()> {
        upsert(&mut self.work.logins, row, |r| r.id == row.id);
        Ok(())
    }

    async fn logins_pending_for_ip(&mut self, ip: &str, now: i64) -> StoreResult<Vec<LoginRow>> {
        let mut rows: Vec<LoginRow> = self
            .work
            .logins
            .iter()
            .filter(|l| {
                l.requester_ip == ip
                    && l.status == jafari_team_proto::LoginStatus::Pending
                    && l.expires_at > now
            })
            .cloned()
            .collect();
        rows.sort_by_key(|l| l.created_at);
        Ok(rows)
    }
    async fn oidc_state_insert(&mut self, row: &OidcStateRow) -> StoreResult<()> {
        self.work.oidc_states.push(row.clone());
        Ok(())
    }
    async fn oidc_state_take(&mut self, state_hash: &str) -> StoreResult<Option<OidcStateRow>> {
        let at = self
            .work
            .oidc_states
            .iter()
            .position(|s| s.state_hash == state_hash);
        Ok(at.map(|i| self.work.oidc_states.remove(i)))
    }

    async fn throttle_get(&mut self, key: &str) -> StoreResult<Option<ThrottleRow>> {
        Ok(self.work.throttle.iter().find(|t| t.key == key).cloned())
    }
    async fn throttle_put(&mut self, row: &ThrottleRow) -> StoreResult<()> {
        upsert(&mut self.work.throttle, row, |r| r.key == row.key);
        Ok(())
    }
    async fn throttle_delete(&mut self, key: &str) -> StoreResult<()> {
        self.work.throttle.retain(|t| t.key != key);
        Ok(())
    }

    async fn device_insert(&mut self, row: &DeviceRow) -> StoreResult<()> {
        self.work.devices.push(row.clone());
        Ok(())
    }
    async fn device_update(&mut self, row: &DeviceRow) -> StoreResult<()> {
        upsert(&mut self.work.devices, row, |r| r.id == row.id);
        Ok(())
    }
    async fn device_get(&mut self, id: &str) -> StoreResult<Option<DeviceRow>> {
        Ok(self.work.devices.iter().find(|d| d.id == id).cloned())
    }
    async fn device_by_fingerprint(&mut self, fingerprint: &str) -> StoreResult<Option<DeviceRow>> {
        Ok(self
            .work
            .devices
            .iter()
            .find(|d| d.fingerprint == fingerprint)
            .cloned())
    }
    async fn devices(&mut self) -> StoreResult<Vec<DeviceRow>> {
        Ok(self.work.devices.clone())
    }
    async fn devices_for_member(&mut self, member_id: &str) -> StoreResult<Vec<DeviceRow>> {
        Ok(self
            .work
            .devices
            .iter()
            .filter(|d| d.member_id == member_id)
            .cloned()
            .collect())
    }

    async fn nonce_insert(&mut self, row: &NonceRow) -> StoreResult<()> {
        self.work.nonces.push(row.clone());
        Ok(())
    }
    async fn nonce_take(&mut self, nonce_hash: &str) -> StoreResult<Option<NonceRow>> {
        let at = self
            .work
            .nonces
            .iter()
            .position(|n| n.nonce_hash == nonce_hash);
        Ok(at.map(|i| self.work.nonces.remove(i)))
    }
    async fn certificate_insert(&mut self, row: &CertificateRow) -> StoreResult<()> {
        self.work.certificates.push(row.clone());
        Ok(())
    }
    async fn certificate_get(&mut self, serial: i64) -> StoreResult<Option<CertificateRow>> {
        Ok(self
            .work
            .certificates
            .iter()
            .find(|c| c.serial == serial)
            .cloned())
    }
    async fn certificates_latest_expiry(&mut self, device_id: &str) -> StoreResult<Option<i64>> {
        Ok(self
            .work
            .certificates
            .iter()
            .filter(|c| c.device_id == device_id)
            .map(|c| c.valid_before)
            .max())
    }

    async fn certificates_latest_expiry_for_ca(
        &mut self,
        ca_id: &str,
        with_unattributed: bool,
        now: i64,
    ) -> StoreResult<Option<i64>> {
        let w = &self.work;
        let active = || w.krl_entries.iter().filter(|e| e.expires_at > now);
        let revoked = |c: &CertificateRow| {
            active().any(|e| e.serial == Some(c.serial))
                || w.devices
                    .iter()
                    .find(|d| d.id == c.device_id)
                    .is_some_and(|d| {
                        active().any(|e| e.public_key.as_deref() == Some(d.public_key.as_str()))
                    })
        };
        Ok(w.certificates
            .iter()
            .filter(|c| match &c.ca_id {
                Some(id) => id == ca_id,
                None => with_unattributed,
            })
            .filter(|c| !revoked(c))
            .map(|c| c.valid_before)
            .max())
    }
    async fn group_insert(&mut self, row: &GroupRow) -> StoreResult<()> {
        self.work.groups.push(row.clone());
        Ok(())
    }
    async fn group_update(&mut self, row: &GroupRow) -> StoreResult<()> {
        upsert(&mut self.work.groups, row, |r| r.id == row.id);
        Ok(())
    }
    async fn group_delete(&mut self, id: &str) -> StoreResult<()> {
        self.work.groups.retain(|g| g.id != id);
        Ok(())
    }
    async fn group_get(&mut self, id: &str) -> StoreResult<Option<GroupRow>> {
        Ok(self.work.groups.iter().find(|g| g.id == id).cloned())
    }
    async fn groups(&mut self) -> StoreResult<Vec<GroupRow>> {
        Ok(self.work.groups.clone())
    }

    async fn server_insert(&mut self, row: &ServerRow) -> StoreResult<()> {
        self.work.servers.push(row.clone());
        Ok(())
    }
    async fn server_update(&mut self, row: &ServerRow) -> StoreResult<()> {
        upsert(&mut self.work.servers, row, |r| r.id == row.id);
        Ok(())
    }
    async fn server_delete(&mut self, id: &str) -> StoreResult<()> {
        self.work.servers.retain(|s| s.id != id);
        self.work.enroll_tokens.retain(|t| t.server_id != id);
        self.work.presence.retain(|p| p.server_id != id);
        Ok(())
    }
    async fn server_get(&mut self, id: &str) -> StoreResult<Option<ServerRow>> {
        Ok(self.work.servers.iter().find(|s| s.id == id).cloned())
    }
    async fn server_by_agent_token_hash(&mut self, hash: &str) -> StoreResult<Option<ServerRow>> {
        Ok(self
            .work
            .servers
            .iter()
            .find(|s| s.agent_token_hash.as_deref() == Some(hash))
            .cloned())
    }
    async fn servers(&mut self) -> StoreResult<Vec<ServerRow>> {
        Ok(self.work.servers.clone())
    }

    async fn enroll_token_insert(&mut self, row: &EnrollTokenRow) -> StoreResult<()> {
        self.work.enroll_tokens.push(row.clone());
        Ok(())
    }
    async fn enroll_token_take(
        &mut self,
        token_hash: &str,
        now: i64,
    ) -> StoreResult<Option<EnrollTokenRow>> {
        let found = self
            .work
            .enroll_tokens
            .iter_mut()
            .find(|t| t.token_hash == token_hash && t.used_at.is_none() && t.expires_at > now);
        Ok(found.map(|t| {
            t.used_at = Some(now);
            t.clone()
        }))
    }

    async fn policy_insert(&mut self, row: &PolicyRow) -> StoreResult<()> {
        self.work.policies.push(row.clone());
        Ok(())
    }
    async fn policy_update(&mut self, row: &PolicyRow) -> StoreResult<()> {
        upsert(&mut self.work.policies, row, |r| r.id == row.id);
        Ok(())
    }
    async fn policy_delete(&mut self, id: &str) -> StoreResult<()> {
        self.work.policies.retain(|p| p.id != id);
        Ok(())
    }
    async fn policy_get(&mut self, id: &str) -> StoreResult<Option<PolicyRow>> {
        Ok(self.work.policies.iter().find(|p| p.id == id).cloned())
    }
    async fn policies(&mut self) -> StoreResult<Vec<PolicyRow>> {
        Ok(self.work.policies.clone())
    }

    async fn revocation_insert(&mut self, row: &RevocationRow) -> StoreResult<()> {
        self.work.revocations.push(row.clone());
        Ok(())
    }
    async fn revocations(&mut self) -> StoreResult<Vec<RevocationRow>> {
        let mut all = self.work.revocations.clone();
        all.reverse();
        Ok(all)
    }
    async fn krl_entry_insert(&mut self, row: &KrlEntryRow) -> StoreResult<()> {
        self.work.krl_entries.push(row.clone());
        Ok(())
    }
    async fn krl_entries_active(&mut self, now: i64) -> StoreResult<Vec<KrlEntryRow>> {
        Ok(self
            .work
            .krl_entries
            .iter()
            .filter(|e| e.expires_at > now)
            .cloned()
            .collect())
    }

    async fn audit_head_lock(&mut self) -> StoreResult<(i64, String)> {
        Ok(match self.work.audit.last() {
            Some(r) => (r.seq as i64, r.hash.clone()),
            None => (0, crate::audit::GENESIS_HASH.to_owned()),
        })
    }
    async fn audit_head(&mut self) -> StoreResult<(i64, String)> {
        self.audit_head_lock().await
    }
    async fn audit_insert(&mut self, record: &AuditRecord) -> StoreResult<()> {
        self.work.audit.push(record.clone());
        Ok(())
    }
    async fn audit_query(&mut self, f: &AuditFilter) -> StoreResult<Vec<AuditRecord>> {
        let matching = self.work.audit.iter().filter(|r| audit_matches(f, r));
        let ordered: Box<dyn Iterator<Item = &AuditRecord>> = if f.ascending {
            Box::new(matching)
        } else {
            Box::new(matching.rev())
        };
        Ok(ordered
            .skip(f.offset.max(0) as usize)
            .take(f.limit.max(0) as usize)
            .cloned()
            .collect())
    }
    async fn audit_count(&mut self, f: &AuditFilter) -> StoreResult<u64> {
        Ok(self
            .work
            .audit
            .iter()
            .filter(|r| audit_matches(f, r))
            .count() as u64)
    }
    async fn audit_after(&mut self, after: i64, limit: i64) -> StoreResult<Vec<AuditRecord>> {
        Ok(self
            .work
            .audit
            .iter()
            .filter(|r| r.seq as i64 > after)
            .take(limit.max(0) as usize)
            .cloned()
            .collect())
    }

    async fn siem_cursor_lock(&mut self) -> StoreResult<Option<i64>> {
        Ok(Some(self.work.siem_cursor))
    }
    async fn siem_cursor_set(&mut self, seq: i64) -> StoreResult<()> {
        self.work.siem_cursor = seq;
        Ok(())
    }

    async fn presence_replace(
        &mut self,
        _member_id: &str,
        device_id: &str,
        rows: &[PresenceRow],
    ) -> StoreResult<()> {
        self.work.presence.retain(|p| p.device_id != device_id);
        self.work.presence.extend_from_slice(rows);
        Ok(())
    }
    async fn presence_since(&mut self, heartbeat_after: i64) -> StoreResult<Vec<PresenceRow>> {
        Ok(self
            .work
            .presence
            .iter()
            .filter(|p| p.last_heartbeat_at > heartbeat_after)
            .cloned()
            .collect())
    }

    async fn record_put(
        &mut self,
        kind: &str,
        id: &str,
        data: &str,
        sort_at: i64,
    ) -> StoreResult<()> {
        let row = (kind.to_owned(), id.to_owned(), data.to_owned(), sort_at);
        upsert(&mut self.work.records, &row, |r| r.0 == kind && r.1 == id);
        Ok(())
    }
    async fn record_get(&mut self, kind: &str, id: &str) -> StoreResult<Option<String>> {
        Ok(self
            .work
            .records
            .iter()
            .find(|r| r.0 == kind && r.1 == id)
            .map(|r| r.2.clone()))
    }
    async fn records(&mut self, kind: &str, limit: i64) -> StoreResult<Vec<String>> {
        let mut rows: Vec<&(String, String, String, i64)> =
            self.work.records.iter().filter(|r| r.0 == kind).collect();
        // Stable: equal times keep insertion order, newest insertion first.
        rows.reverse();
        rows.sort_by_key(|r| std::cmp::Reverse(r.3));
        Ok(rows
            .into_iter()
            .take(limit.max(0) as usize)
            .map(|r| r.2.clone())
            .collect())
    }
    async fn record_delete(&mut self, kind: &str, id: &str) -> StoreResult<()> {
        self.work.records.retain(|r| !(r.0 == kind && r.1 == id));
        Ok(())
    }
    async fn worker_lock(&mut self, _name: &str) -> StoreResult<bool> {
        Ok(true)
    }
    async fn purge_expired(&mut self, now: i64) -> StoreResult<()> {
        let w = &mut self.work;
        w.logins.retain(|l| l.expires_at + 3600 > now);
        w.oidc_states.retain(|s| s.expires_at > now);
        w.nonces.retain(|n| n.expires_at > now);
        w.enroll_tokens.retain(|t| t.expires_at + 86_400 > now);
        w.sessions.retain(|s| s.expires_at + 86_400 > now);
        w.presence.retain(|p| p.last_heartbeat_at + 3600 > now);
        w.throttle
            .retain(|t| t.locked_until > now || t.last_failure_at + 86_400 > now);
        Ok(())
    }
}

/// The `WHERE` of an audit listing (`store::pg` has it in SQL): every filter
/// of `f` but the page (`limit`, `offset`, order).
fn audit_matches(f: &AuditFilter, r: &AuditRecord) -> bool {
    let kind_matches = match f.kind.as_deref() {
        None => true,
        Some(k) => match k.strip_suffix('*') {
            Some(prefix) => r.kind.starts_with(prefix),
            None => r.kind == k,
        },
    };
    f.before_seq.is_none_or(|b| (r.seq as i64) < b)
        && f.member_id
            .as_ref()
            .is_none_or(|m| r.member_id.as_ref() == Some(m))
        && f.server_id
            .as_ref()
            .is_none_or(|s| r.server_id.as_ref() == Some(s))
        && kind_matches
        && f.source.as_ref().is_none_or(|s| &r.source == s)
        && f.environment.is_none_or(|e| r.environment == Some(e))
        && f.from.is_none_or(|t| r.at >= t)
        && f.to.is_none_or(|t| r.at <= t)
}
