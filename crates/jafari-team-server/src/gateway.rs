//! Phase 3: what the Team Server knows and decides about SSH gateways and
//! the sessions through them (proto `gateway.rs`, docs/teams/API.md §7).
//!
//! The gateway is trusted to relay and record, not to decide: every session
//! is authorised here, per connection, with the same rules as a direct
//! certificate (member, device, policy, access-on-request grants,
//! revocation), and the session certificate the server signs can open only
//! that one server as that one OS user, from the gateway's egress addresses,
//! for a few minutes.

use std::time::Duration;

use jafari_team_ca::ssh_key::{Certificate, HashAlg, certificate::CertType};
use jafari_team_proto::gateway::{
    CHAIN_SEED_PREFIX, GATEWAY_PRINCIPAL_PREFIX, GatewaySessionStatus, GatewaySettings,
    GatewayTermination, MAX_TICKET_LEN, ServerAccess, ServerGatewaySettings, TICKET_PREFIX,
};
use jafari_team_proto::{DeviceStatus, OsUser};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::audit::{self, AuditDraft};
use crate::error::ApiResult;
use crate::http::member::grant_for;
use crate::model::{CaRow, KrlEntryRow, MemberRow, ServerRow};
use crate::policy::{self, Cidr};
use crate::records;
use crate::store::Tx;
use crate::store::gateway::{GwSessionFilter, GwSessionRow};
use crate::{ca, crypto};

pub const KIND_GATEWAY: &str = "gateway";
/// Token hash → gateway id.
pub const KIND_GATEWAY_TOKEN: &str = "gateway_token";
/// Enrolment token hash → gateway id.
pub const KIND_GATEWAY_ENROLL: &str = "gateway_enroll";
pub const KIND_GATEWAY_SETTINGS: &str = "gateway_settings";
/// Server id → [`ServerGatewaySettings`].
pub const KIND_SERVER_GATEWAY: &str = "server_gateway";
/// Connection ticket hash → [`TicketRow`] (TD-042).
pub const KIND_GATEWAY_TICKET: &str = "gateway_ticket";
const SETTINGS_ID: &str = "space";

pub const GATEWAY_TOKEN_PREFIX: &str = "jtg_";
pub const GATEWAY_ENROLL_PREFIX: &str = "jtw_";
pub const GATEWAY_ENROLL_TTL_SECS: i64 = 3600;
/// A session certificate is only needed for the login to the target.
pub const SESSION_CERT_TTL_SECS: i64 = 300;
/// A session must have at least this long to run to be worth opening.
pub const MIN_SESSION_SECS: i64 = 60;
pub const POLL_INTERVAL_SECS: u32 = 5;
/// A live session the gateway no longer reports, older than this, is lost.
pub const LOST_AFTER_SECS: i64 = 60;
pub const MAX_LIVE_PER_HEARTBEAT: usize = 10_000;

/// A gateway at rest.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRow {
    pub id: String,
    pub name: String,
    pub address: String,
    pub egress_addresses: Vec<String>,
    pub created_at: i64,
    #[serde(default)]
    pub token_hash: Option<String>,
    #[serde(default)]
    pub host_public_key: Option<String>,
    #[serde(default)]
    pub host_certificate: Option<String>,
    #[serde(default)]
    pub host_cert_expires_at: Option<i64>,
    #[serde(default)]
    pub last_seen_at: Option<i64>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub hostname: Option<String>,
    /// Phase 3 rate cap of `gateway.login.refused` records: start of the
    /// current window, records written and refusals left out in it.
    #[serde(default)]
    pub refusal_window_start: i64,
    #[serde(default)]
    pub refusal_records: u32,
    #[serde(default)]
    pub refusal_suppressed: u64,
}

impl GatewayRow {
    /// The host part of `address` (the principal of its host certificate).
    pub fn host(&self) -> &str {
        split_address(&self.address).map_or("", |(h, _)| h)
    }
}

/// A connection ticket at rest (TD-042, ADR-0042). The record id is the
/// hash of the ticket; the ticket itself is never stored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketRow {
    pub id: String,
    /// Not secret: names the ticket in the audit log.
    pub ticket_id: String,
    pub member_id: String,
    pub device_id: String,
    /// The bearer session that asked for it.
    pub session_id: String,
    pub server_id: String,
    pub os_user: String,
    pub gateway_id: String,
    pub created_at: i64,
    pub expires_at: i64,
}

/// What a connection is, as far as its ticket must match.
#[derive(Clone, Copy, Debug)]
pub struct TicketUse<'a> {
    pub member_id: &'a str,
    pub device_id: &'a str,
    /// `None`: the requested server does not exist.
    pub server_id: Option<&'a str>,
    pub os_user: &'a str,
    pub gateway_id: &'a str,
}

/// Why a ticket does not open this connection: the audit reason, and for a
/// mismatch the first field that differs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TicketRefusal {
    Missing,
    Unknown,
    Expired,
    Mismatch(&'static str),
}

impl TicketRefusal {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Missing => "ticket_missing",
            Self::Unknown => "ticket_unknown",
            Self::Expired => "ticket_expired",
            Self::Mismatch(_) => "ticket_mismatch",
        }
    }
}

/// A string that can be a ticket at all (cheap check before hashing).
pub fn ticket_shaped(t: &str) -> bool {
    t.starts_with(TICKET_PREFIX)
        && t.len() <= MAX_TICKET_LEN
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Removes the ticket from the store and returns what it was: a ticket
/// works at most once, whatever the outcome of the request that brought
/// it. The read locks the row, so of two requests racing with the same
/// ticket (two replicas) only one finds it.
pub async fn take_ticket(tx: &mut dyn Tx, ticket: Option<&str>) -> ApiResult<Option<TicketRow>> {
    let Some(ticket) = ticket.map(str::trim).filter(|t| ticket_shaped(t)) else {
        return Ok(None);
    };
    let hash = crypto::token_hash(ticket);
    let row = records::get::<TicketRow>(tx, KIND_GATEWAY_TICKET, &hash).await?;
    if row.is_some() {
        tx.record_delete(KIND_GATEWAY_TICKET, &hash).await?;
    }
    Ok(row)
}

/// Whether the ticket (as taken by [`take_ticket`]) opens this connection.
pub fn check_ticket(
    brought: bool,
    row: Option<&TicketRow>,
    used: &TicketUse<'_>,
    now: i64,
) -> Result<(), TicketRefusal> {
    let Some(row) = row else {
        return Err(if brought {
            TicketRefusal::Unknown
        } else {
            TicketRefusal::Missing
        });
    };
    if row.expires_at <= now {
        return Err(TicketRefusal::Expired);
    }
    let checks = [
        ("member", row.member_id == used.member_id),
        ("device", row.device_id == used.device_id),
        ("gateway", row.gateway_id == used.gateway_id),
        ("server", used.server_id == Some(row.server_id.as_str())),
        ("osUser", row.os_user == used.os_user),
    ];
    match checks.iter().find(|(_, ok)| !ok) {
        Some((field, _)) => Err(TicketRefusal::Mismatch(field)),
        None => Ok(()),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRow {
    pub gateway_id: String,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

/// `host[:port]` or `[v6]:port` → (host, port); port 22 when absent.
pub fn split_address(address: &str) -> Option<(&str, u16)> {
    let address = address.trim();
    if let Some(rest) = address.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = match after.strip_prefix(':') {
            Some(p) => p.parse().ok().filter(|p| *p > 0)?,
            None if after.is_empty() => 22,
            None => return None,
        };
        return (!host.is_empty()).then_some((host, port));
    }
    let (host, port) = match address.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (h, p.parse().ok().filter(|p| *p > 0)?),
        // A bare IPv6 address.
        Some(_) => (address, 22),
        None => (address, 22),
    };
    let ok = !host.is_empty()
        && host.len() <= 253
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'));
    ok.then_some((host, port))
}

/// The one principal that lets a session certificate in as `os_user` on
/// this server and nowhere else: `gw-<16 hex of SHA-256(server id)>-<user>`.
pub fn principal(server_id: &str, os_user: &str) -> String {
    let digest = crypto::sha256_hex(server_id.as_bytes());
    format!("{GATEWAY_PRINCIPAL_PREFIX}{}-{os_user}", &digest[..16])
}

/// Principals reserved for gateway session certificates.
pub fn is_reserved_principal(p: &str) -> bool {
    p.starts_with(GATEWAY_PRINCIPAL_PREFIX)
}

/// What a person dials on a gateway: `<os user>%<server>`. The server is
/// named by its name when that is a plain label, by its id otherwise.
pub fn username(os_user: &str, server: &ServerRow) -> String {
    let target = if policy::valid_name(&server.name) {
        server.name.as_str()
    } else {
        server.id.as_str()
    };
    format!("{os_user}%{target}")
}

pub async fn settings(tx: &mut dyn Tx) -> ApiResult<GatewaySettings> {
    Ok(records::get(tx, KIND_GATEWAY_SETTINGS, SETTINGS_ID)
        .await?
        .unwrap_or_default())
}

pub async fn settings_put(tx: &mut dyn Tx, s: &GatewaySettings) -> ApiResult<()> {
    Ok(records::put(tx, KIND_GATEWAY_SETTINGS, SETTINGS_ID, s, 0).await?)
}

pub async fn server_settings(tx: &mut dyn Tx, server_id: &str) -> ApiResult<ServerGatewaySettings> {
    Ok(records::get(tx, KIND_SERVER_GATEWAY, server_id)
        .await?
        .unwrap_or_default())
}

/// `AuthorizedPrincipalsFile` content for an agent, by the server's access
/// mode: `direct` leaves the catalog's principals; `gateway` replaces them
/// with each user's gateway principal (team certificates from elsewhere no
/// longer get in); `both` adds the gateway principal. The emergency
/// principal stays in every mode (TD-014).
pub fn apply_access(users: Vec<OsUser>, server: &ServerRow, access: ServerAccess) -> Vec<OsUser> {
    if access == ServerAccess::Direct {
        return users;
    }
    let catalog: Vec<&str> = server.os_users.iter().map(|u| u.user.as_str()).collect();
    users
        .into_iter()
        .map(|mut u| {
            if catalog.contains(&u.user.as_str()) {
                if access == ServerAccess::Gateway {
                    u.principals.retain(|p| {
                        !server
                            .os_users
                            .iter()
                            .any(|c| c.user == u.user && c.principals.contains(p))
                    });
                }
                let gw = principal(&server.id, &u.user);
                if !u.principals.contains(&gw) {
                    u.principals.push(gw);
                }
            }
            u
        })
        .collect()
}

/// The agent bundle's OS users, with the server's gateway mode applied.
pub async fn bundle_os_users(tx: &mut dyn Tx, server: &ServerRow) -> ApiResult<Vec<OsUser>> {
    let access = server_settings(tx, &server.id).await?.access;
    Ok(apply_access(
        crate::http::agent::bundle_os_users(server),
        server,
        access,
    ))
}

/// First value of the recording chain (proto `gateway.rs`).
pub fn chain_seed(session_id: &str) -> String {
    crypto::sha256_hex(format!("{CHAIN_SEED_PREFIX}{session_id}").as_bytes())
}

pub fn chain_next(prev: &str, chunk: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(prev.as_bytes());
    h.update(b"\n");
    h.update(chunk);
    hex::encode(h.finalize())
}

pub fn fingerprints(cas: &[CaRow], kind: &str) -> Vec<jafari_team_ca::ssh_key::Fingerprint> {
    cas.iter()
        .filter(|c| c.kind == kind && c.active)
        .filter_map(|c| {
            jafari_team_ca::ssh_key::PublicKey::from_openssh(&c.public_key)
                .ok()
                .map(|k| k.fingerprint(HashAlg::Sha256))
        })
        .collect()
}

/// A user certificate of this space as presented to a gateway: of type
/// user, signed by a trusted user CA, valid now, with no critical option
/// this server does not understand.
pub fn check_user_certificate(
    line: &str,
    cas: &[CaRow],
    now: i64,
) -> Result<Certificate, &'static str> {
    if line.len() > 8192 {
        return Err("certificate too long");
    }
    let cert = Certificate::from_openssh(line.trim()).map_err(|_| "not an OpenSSH certificate")?;
    if cert.cert_type() != CertType::User {
        return Err("not a user certificate");
    }
    let fps = fingerprints(cas, ca::KIND_USER);
    cert.validate_at(now.max(0) as u64, fps.iter())
        .map_err(|_| "not signed by a user CA of this space, or not valid now")?;
    if cert
        .critical_options()
        .keys()
        .any(|k| k.as_str() != "source-address")
    {
        return Err("unsupported critical option");
    }
    Ok(cert)
}

/// The certificate's `source-address` allows `ip` (no option = anywhere).
pub fn source_allows(cert: &Certificate, ip: &str) -> bool {
    let Some(list) = cert.critical_options().get("source-address") else {
        return true;
    };
    let Some(addr) = Cidr::parse(ip) else {
        return false;
    };
    list.split(',')
        .filter_map(Cidr::parse)
        .any(|net| net.contains(&addr))
}

/// Revoked by serial, or the device key revoked outright.
pub fn revoked(entries: &[KrlEntryRow], serials: &[i64], device_key: &str) -> bool {
    entries.iter().any(|e| {
        e.serial.is_some_and(|s| serials.contains(&s))
            || e.public_key.as_deref() == Some(device_key)
    })
}

/// Why a live session must end now, if it must.
pub async fn termination_reason(
    tx: &mut dyn Tx,
    row: &GwSessionRow,
    servers: &[ServerRow],
    krl: &[KrlEntryRow],
    now: i64,
) -> ApiResult<Option<&'static str>> {
    if row.terminate_requested.is_some() {
        return Ok(Some("admin"));
    }
    if now >= row.deadline {
        return Ok(Some("deadline"));
    }
    let Some(member) = tx.member_get(&row.member_id).await?.filter(|m| m.active) else {
        return Ok(Some("member_disabled"));
    };
    let Some(device) = tx
        .device_get(&row.device_id)
        .await?
        .filter(|d| d.status == DeviceStatus::Active)
    else {
        return Ok(Some("device_disabled"));
    };
    if revoked(
        krl,
        &[row.user_cert_serial, row.session_cert_serial],
        &device.public_key,
    ) {
        return Ok(Some("revoked"));
    }
    if !still_allowed(tx, &member, servers, &row.server_id, &row.os_user, now).await? {
        return Ok(Some("access_removed"));
    }
    Ok(None)
}

/// The member may still reach `os_user` on the server through a gateway.
pub async fn still_allowed(
    tx: &mut dyn Tx,
    member: &MemberRow,
    servers: &[ServerRow],
    server_id: &str,
    os_user: &str,
    now: i64,
) -> ApiResult<bool> {
    let Some(server) = servers.iter().find(|s| s.id == server_id) else {
        return Ok(false);
    };
    if server_settings(tx, server_id).await?.access == ServerAccess::Direct {
        return Ok(false);
    }
    let Ok(grant) = grant_for(tx, member, now).await? else {
        return Ok(false);
    };
    Ok(
        policy::reachable_os_users(&server.os_users, &grant.principals)
            .iter()
            .any(|u| u == os_user),
    )
}

/// Ends a live session in the store and the audit log.
pub async fn end_session(
    tx: &mut dyn Tx,
    row: &mut GwSessionRow,
    terminated: bool,
    reason: &str,
    extra: serde_json::Value,
    now: i64,
) -> ApiResult<()> {
    row.status = if terminated {
        GatewaySessionStatus::Terminated
    } else {
        GatewaySessionStatus::Ended
    };
    row.end_reason = reason.to_owned();
    row.ended_at = Some(now);
    tx.gw_session_put(row).await?;
    let mut details = json!({
        "sessionId": row.id,
        "gatewayId": row.gateway_id,
        "osUser": row.os_user,
        "reason": reason,
        "durationSecs": now - row.started_at,
        "recorded": row.recorded,
        "recordingChunks": row.chunks,
        "recordingBytes": row.bytes,
        "recordingChain": row.chain,
        "recordingSha256": row.sha256,
    });
    if let (serde_json::Value::Object(map), serde_json::Value::Object(more)) = (&mut details, extra)
    {
        map.extend(more);
    }
    let kind = if terminated {
        "gateway.session.terminated"
    } else {
        "gateway.session.ended"
    };
    let mut draft = AuditDraft::server(kind)
        .device(&row.device_id)
        .details(details);
    draft.member_id = Some(row.member_id.clone());
    draft.member_login = Some(row.member_login.clone());
    draft.server_id = Some(row.server_id.clone());
    draft.server_name = Some(row.server_name.clone());
    draft.environment = Some(row.environment);
    audit::append(tx, now, draft).await?;
    Ok(())
}

/// SHA-256 of a whole stored recording and its last chain value, checking
/// the chain on the way. `Err` names the first chunk that does not match.
pub async fn digest_recording(
    tx: &mut dyn Tx,
    session_id: &str,
) -> ApiResult<Result<(String, String, i64, i64), i64>> {
    let mut chain = chain_seed(session_id);
    let mut whole = Sha256::new();
    let mut after = 0;
    let mut bytes = 0i64;
    loop {
        let batch = tx.gw_chunks(session_id, after, 64).await?;
        if batch.is_empty() {
            break;
        }
        for c in batch {
            if c.seq != after + 1 {
                return Ok(Err(after + 1));
            }
            chain = chain_next(&chain, &c.data);
            if chain != c.chain {
                return Ok(Err(c.seq));
            }
            whole.update(&c.data);
            bytes += c.data.len() as i64;
            after = c.seq;
        }
    }
    Ok(Ok((hex::encode(whole.finalize()), chain, after, bytes)))
}

/// Deletes recordings older than the space's retention. Returns how many.
pub async fn purge_due(state: &AppState) -> ApiResult<usize> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    if !tx.worker_lock("gateway-retention").await? {
        return Ok(0);
    }
    let days = i64::from(settings(tx.as_mut()).await?.retention_days.clamp(1, 3650));
    let due = tx.gw_sessions_to_purge(now - days * 86_400, 100).await?;
    let count = due.len();
    for mut row in due {
        tx.gw_chunks_delete(&row.id).await?;
        row.purged_at = Some(now);
        tx.gw_session_put(&row).await?;
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("recording.purged").details(json!({
                "sessionId": row.id,
                "retentionDays": days,
                "recordingBytes": row.bytes,
                "recordingSha256": row.sha256,
            })),
        )
        .await?;
    }
    sweep_tickets(tx.as_mut(), now).await?;
    tx.commit().await?;
    Ok(count)
}

/// Drops expired connection tickets (they are refused anyway; this only
/// keeps the table small when nobody asks for new ones).
pub async fn sweep_tickets(tx: &mut dyn Tx, now: i64) -> ApiResult<()> {
    for row in records::list::<TicketRow>(tx, KIND_GATEWAY_TICKET).await? {
        if row.expires_at <= now {
            tx.record_delete(KIND_GATEWAY_TICKET, &row.id).await?;
        }
    }
    Ok(())
}

/// Background retention of recordings, every ten minutes.
pub async fn run(state: AppState) {
    loop {
        if let Err(error) = purge_due(&state).await {
            tracing::warn!(error = %error.message, "recording retention failed");
        }
        tokio::time::sleep(Duration::from_secs(600)).await;
    }
}

/// Live sessions of one gateway the server knows of.
pub async fn live_sessions(tx: &mut dyn Tx, gateway_id: &str) -> ApiResult<Vec<GwSessionRow>> {
    Ok(tx
        .gw_sessions(&GwSessionFilter {
            gateway_id: Some(gateway_id.to_owned()),
            status: Some(GatewaySessionStatus::Live),
            limit: MAX_LIVE_PER_HEARTBEAT as i64,
            ..Default::default()
        })
        .await?)
}

pub fn termination(session_id: &str, reason: &str) -> GatewayTermination {
    GatewayTermination {
        session_id: session_id.to_owned(),
        reason: reason.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(split_address("gw.acme.test"), Some(("gw.acme.test", 22)));
        assert_eq!(
            split_address("gw.acme.test:2222"),
            Some(("gw.acme.test", 2222))
        );
        assert_eq!(split_address("[::1]:2222"), Some(("::1", 2222)));
        assert_eq!(split_address("::1"), Some(("::1", 22)));
        for bad in ["", "gw:0", "gw:x", "a b", "[::1]x", "gw/1"] {
            assert_eq!(split_address(bad), None, "{bad}");
        }
    }

    #[test]
    fn gateway_principals_are_per_server_and_user() {
        let a = principal("server-a", "deploy");
        assert!(a.starts_with("gw-") && a.ends_with("-deploy") && a.len() == 3 + 16 + 1 + 6);
        assert_ne!(a, principal("server-b", "deploy"));
        assert_ne!(a, principal("server-a", "root"));
        assert!(policy::valid_name(&a));
        assert!(is_reserved_principal(&a) && !is_reserved_principal("env-prod"));
    }

    #[test]
    fn chain_is_seeded_by_the_session() {
        let a = chain_seed("s1");
        assert_ne!(a, chain_seed("s2"));
        assert_eq!(a.len(), 64);
        let one = chain_next(&a, b"hello");
        assert_ne!(one, chain_next(&a, b"hellp"));
        assert_eq!(one, chain_next(&a, b"hello"));
    }
}
