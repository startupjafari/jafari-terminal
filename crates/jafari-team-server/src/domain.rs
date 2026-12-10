//! Operations shared by several handlers: sessions, revocation, host
//! certificates, and the row → contract conversions.

use jafari_team_ca::{CaSigner, MAX_TTL_SECS, issue_host_certificate};
use jafari_team_proto::{
    AgentState, Device, DeviceStatus, Member, OidcSettings, Revocation, RevocationKind, Session,
    SiemSettings, SpaceSettings, TeamServer,
};
use serde_json::json;

use crate::AppState;
use crate::audit::{self, AuditDraft};
use crate::ca;
use crate::crypto;
use crate::error::{ApiErr, ApiResult};
use crate::model::*;
use crate::store::Tx;

pub const SESSION_PREFIX: &str = "jts_";
pub const AGENT_PREFIX: &str = "jta_";
pub const ENROLL_PREFIX: &str = "jte_";
pub const POLL_PREFIX: &str = "jtp_";
pub const NONCE_PREFIX: &str = "jtn_";
pub const HANDOFF_PREFIX: &str = "jth_";
/// `SessionRow::client` of a browser session of the web admin.
pub const WEB_CLIENT: &str = "web";
/// …and of one a Terminal opened with a hand-off ticket: it is a web session
/// that can neither approve pending logins nor ask for tickets.
pub const HANDOFF_CLIENT: &str = "web-handoff";

/// How long a Terminal/CLI login waits for the browser.
pub const LOGIN_TTL_SECS: i64 = 600;
pub const LOGIN_POLL_INTERVAL_SECS: u32 = 2;
/// A certificate nonce is requested right before it is signed.
pub const NONCE_TTL_SECS: i64 = 60;
pub const ENROLL_TOKEN_TTL_SECS: i64 = 3600;
pub const HOST_CERT_TTL_SECS: i64 = 30 * 86_400;
/// A host certificate is replaced once less than this is left of it.
pub const HOST_CERT_RENEW_BEFORE_SECS: i64 = 10 * 86_400;
/// A heartbeat older than this no longer counts as an open session.
/// Terminals beat every 60 s on a 20 s tick: one lost heartbeat must not
/// make a session disappear from the presence list.
pub const PRESENCE_TTL_SECS: i64 = 150;
/// KRL entries outlive the certificates they cover by this much (clock skew).
pub const KRL_MARGIN_SECS: i64 = 300;
/// A working day: there is no refresh route, so a session lasts this long
/// and then the person signs in again (the Terminal shows `needsSignIn`).
/// The owner can change it in the space settings.
pub const DEFAULT_SESSION_TTL_SECS: i64 = 12 * 3600;
pub const MIN_SESSION_TTL_SECS: i64 = 15 * 60;
pub const MAX_SESSION_TTL_SECS: i64 = 30 * 86_400;

pub async fn space(tx: &mut dyn Tx) -> ApiResult<SpaceRow> {
    tx.space().await?.ok_or_else(|| {
        ApiErr::internal("the space is not initialised: run `jafari-team-server init`")
    })
}

/// The space row under its lock. Transactions that change counters take it
/// before any member, device or server row, so lock order is the same
/// everywhere: space → member → device/server → audit head.
pub async fn space_locked(tx: &mut dyn Tx) -> ApiResult<SpaceRow> {
    tx.space_lock().await?.ok_or_else(|| {
        ApiErr::internal("the space is not initialised: run `jafari-team-server init`")
    })
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn member_out(m: &MemberRow) -> Member {
    Member {
        id: m.id.clone(),
        login: m.login.clone(),
        email: m.email.clone(),
        display_name: m.display_name.clone(),
        role: m.role,
        active: m.active,
        idp_groups: m.idp_groups.clone(),
        created_at: m.created_at,
        last_seen_at: m.last_seen_at,
    }
}

pub fn device_out(d: &DeviceRow) -> Device {
    Device {
        id: d.id.clone(),
        member_id: d.member_id.clone(),
        name: d.name.clone(),
        platform: d.platform.clone(),
        public_key: d.public_key.clone(),
        fingerprint: d.fingerprint.clone(),
        status: d.status,
        created_at: d.created_at,
        last_certificate_at: d.last_certificate_at,
    }
}

/// Why a server counts as lagging (threat T10): `silent` when its agent has
/// not been seen for `agent_silence_secs`, `krl` when it still runs an older
/// revocation list `revocation_lag_secs` after the list changed; empty when
/// it is fine or has no agent.
pub fn lag_reason(space: &SpaceRow, s: &ServerRow, now: i64) -> &'static str {
    if s.agent_token_hash.is_none() {
        return "";
    }
    if s.agent_last_seen_at
        .is_none_or(|t| now - t > space.ext.agent_silence_secs)
    {
        return "silent";
    }
    let behind = s.agent_krl_version.unwrap_or(0) < space.krl_version;
    if behind && now - space.ext.krl_changed_at > space.ext.revocation_lag_secs {
        return "krl";
    }
    ""
}

pub fn server_out(space: &SpaceRow, s: &ServerRow, now: i64) -> TeamServer {
    let lag = lag_reason(space, s, now);
    TeamServer {
        id: s.id.clone(),
        name: s.name.clone(),
        host: s.host.clone(),
        port: s.port,
        environment: s.environment,
        group_id: s.group_id.clone(),
        os_users: s.os_users.clone(),
        notes: s.notes.clone(),
        agent: AgentState {
            enrolled: s.agent_token_hash.is_some(),
            last_seen_at: s.agent_last_seen_at,
            krl_version: s.agent_krl_version.map(|v| v as u64),
            sshd_version: s.sshd_version.clone(),
            host_certificate: s.host_certificate.is_some(),
            last_error: s.agent_error.clone(),
            applied_config_version: s.agent_config_version.map(|v| v as u64),
            expected_config_version: Some(effective_config_version(space, s) as u64),
            expected_krl_version: Some(space.krl_version as u64),
            sshd_ok: s.sshd_ok,
            agent_version: s.agent_version.clone(),
            lagging: !lag.is_empty(),
            lag_reason: lag.to_owned(),
            enforcement: s.ext.enforcement.clone(),
            enforcement_at: s.ext.enforcement_at,
        },
        created_at: s.created_at,
        enforce_certificates_only: s.ext.enforce_certificates_only,
        break_glass_users: s.ext.break_glass_users.clone(),
    }
}

/// Settings as answered: secrets are write-only and come back empty.
pub fn settings_out(s: &SpaceRow) -> SpaceSettings {
    SpaceSettings {
        space_name: s.name.clone(),
        require_device_approval: s.require_device_approval,
        personal_servers_allowed: s.personal_servers_allowed,
        session_ttl_secs: s.session_ttl_secs as u32,
        oidc: s.oidc.as_ref().map(|o| OidcSettings {
            issuer: o.issuer.clone(),
            client_id: o.client_id.clone(),
            client_secret: String::new(),
            groups_claim: o.groups_claim.clone(),
            auto_provision: o.auto_provision,
        }),
        siem: s.siem.as_ref().map(|x| SiemSettings {
            kind: x.kind.clone(),
            target: x.target.clone(),
            tls: x.tls,
            token: String::new(),
        }),
    }
}

/// New session for a member; the token leaves the server exactly once.
pub async fn create_session(
    tx: &mut dyn Tx,
    space: &SpaceRow,
    member_id: &str,
    client: &str,
    now: i64,
) -> ApiResult<Session> {
    let token = crypto::random_token(SESSION_PREFIX)?;
    let row = SessionRow {
        id: new_id(),
        member_id: member_id.to_owned(),
        token_hash: crypto::token_hash(&token),
        client: client.to_owned(),
        created_at: now,
        expires_at: now + space.session_ttl_secs,
        revoked_at: None,
        device_id: None,
    };
    tx.session_insert(&row).await?;
    Ok(Session {
        id: row.id,
        token,
        expires_at: row.expires_at,
    })
}

/// Next agent configuration version (ARCHITECTURE §3.3: agents re-read their
/// files when it moves).
pub fn next_config_version(space: &mut SpaceRow) -> i64 {
    space.config_version += 1;
    space.config_version
}

/// The configuration version one server's agent must have applied.
pub fn effective_config_version(space: &SpaceRow, server: &ServerRow) -> i64 {
    server.config_version.max(space.ca_version)
}

async fn revoke_device_key(
    tx: &mut dyn Tx,
    revocation_id: &str,
    device: &mut DeviceRow,
    now: i64,
) -> ApiResult<()> {
    device.status = DeviceStatus::Disabled;
    tx.device_update(device).await?;
    // The Terminal on that device is signed out as well: its session must
    // not keep reading the catalog or reporting on the member's behalf.
    tx.sessions_revoke_for_device(&device.id, now).await?;
    let latest = tx.certificates_latest_expiry(&device.id).await?;
    tx.krl_entry_insert(&KrlEntryRow {
        id: new_id(),
        revocation_id: revocation_id.to_owned(),
        serial: None,
        public_key: Some(device.public_key.clone()),
        // Covers every certificate the key has, plus one a racing node may
        // still sign from a stale read.
        expires_at: latest.unwrap_or(0).max(now + MAX_TTL_SECS as i64) + KRL_MARGIN_SECS,
    })
    .await?;
    Ok(())
}

/// Moves the KRL version and restarts the revocation-lag clock.
pub fn bump_krl(space: &mut SpaceRow, now: i64) {
    space.krl_version += 1;
    space.ext.krl_changed_at = now;
}

/// Offboarding (threat T4), the same whoever asks for it (an administrator,
/// the identity provider through SCIM): the member is switched off, no
/// session survives, and every device key goes into the KRL so certificates
/// already issued stop working too. `space` must be held locked; it is saved
/// here. `via` names the channel in the audit record.
pub async fn offboard(
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    member: &mut MemberRow,
    by: Option<&MemberRow>,
    via: &str,
    now: i64,
) -> ApiResult<()> {
    member.active = false;
    tx.member_update(member).await?;
    tx.sessions_revoke_for_member(&member.id, now).await?;
    let mut draft = AuditDraft::server("member.deactivate")
        .member(member)
        .details(json!({"via": via}));
    if let Some(actor) = by {
        draft = draft.by(actor);
    }
    audit::append(tx, now, draft).await?;
    revoke(
        tx,
        space,
        RevocationKind::Member,
        &member.id,
        "member deactivated",
        by,
        now,
    )
    .await?;
    Ok(())
}

/// Revokes a certificate, a device or all devices of a member: bumps the KRL
/// version, records what the KRL must carry and writes the audit record.
/// `space` must be held locked by the caller and is saved here.
pub async fn revoke(
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    kind: RevocationKind,
    target: &str,
    reason: &str,
    by: Option<&MemberRow>,
    now: i64,
) -> ApiResult<Revocation> {
    bump_krl(space, now);
    let revocation = Revocation {
        id: new_id(),
        kind,
        target: target.to_owned(),
        reason: reason.to_owned(),
        by_member_id: by.map(|m| m.id.clone()),
        at: now,
        krl_version: space.krl_version as u64,
    };
    let mut draft;
    match kind {
        RevocationKind::Certificate => {
            let serial: i64 = target
                .parse()
                .ok()
                .filter(|s| *s > 0)
                .ok_or_else(|| ApiErr::invalid("the target must be a certificate serial"))?;
            // A serial this database never issued is still revoked: after a
            // compromise the admin may know serials the server does not.
            let cert = tx.certificate_get(serial).await?;
            tx.revocation_insert(&revocation).await?;
            tx.krl_entry_insert(&KrlEntryRow {
                id: new_id(),
                revocation_id: revocation.id.clone(),
                serial: Some(serial),
                public_key: None,
                expires_at: cert
                    .as_ref()
                    .map_or(now + MAX_TTL_SECS as i64, |c| c.valid_before)
                    + KRL_MARGIN_SECS,
            })
            .await?;
            draft = AuditDraft::server("certificate.revoke").details(json!({
                "serial": serial,
                "keyId": cert.as_ref().map(|c| c.key_id.clone()),
                "known": cert.is_some(),
            }));
            if let Some(c) = &cert {
                draft = draft.device(&c.device_id);
                if let Some(m) = tx.member_get(&c.member_id).await? {
                    draft = draft.member(&m);
                }
            }
        }
        RevocationKind::Device => {
            let mut device = tx
                .device_get(target)
                .await?
                .ok_or_else(|| ApiErr::not_found("device"))?;
            tx.revocation_insert(&revocation).await?;
            revoke_device_key(tx, &revocation.id, &mut device, now).await?;
            draft = AuditDraft::server("device.revoke")
                .device(&device.id)
                .details(json!({"name": device.name, "fingerprint": device.fingerprint}));
            if let Some(m) = tx.member_get(&device.member_id).await? {
                draft = draft.member(&m);
            }
        }
        RevocationKind::Member => {
            let member = tx
                .member_get(target)
                .await?
                .ok_or_else(|| ApiErr::not_found("member"))?;
            tx.revocation_insert(&revocation).await?;
            let mut revoked = Vec::new();
            for listed in tx.devices_for_member(&member.id).await? {
                // Re-read under the row lock; a device disabled earlier is in
                // the KRL already.
                let Some(mut device) = tx.device_get(&listed.id).await? else {
                    continue;
                };
                if device.status != DeviceStatus::Disabled {
                    revoke_device_key(tx, &revocation.id, &mut device, now).await?;
                    revoked.push(device.name);
                }
            }
            draft = AuditDraft::server("member.revoke")
                .member(&member)
                .details(json!({"devices": revoked}));
        }
    }
    if let serde_json::Value::Object(map) = &mut draft.details {
        map.insert("reason".into(), json!(reason));
        map.insert("krlVersion".into(), json!(space.krl_version));
    }
    if let Some(actor) = by {
        draft = draft.by(actor);
    }
    audit::append(tx, now, draft).await?;
    tx.space_update(space).await?;
    Ok(revocation)
}

/// Signs (or re-signs) the host certificate of a server whose host key is
/// known. Valid for exactly the name clients dial; the agent cannot choose
/// names (threat T11). `space` must be held locked; the caller saves both rows.
pub async fn issue_host_cert(
    state: &AppState,
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    server: &mut ServerRow,
    now: i64,
) -> ApiResult<()> {
    issue_host_cert_with(state, tx, space, server, now, true).await
}

/// Same, outside the per-CA issuance limit: the owner's CA rotation re-signs
/// every enrolled server at once (and is audited as one action).
pub async fn issue_host_cert_for_rotation(
    state: &AppState,
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    server: &mut ServerRow,
    now: i64,
) -> ApiResult<()> {
    issue_host_cert_with(state, tx, space, server, now, false).await
}

async fn issue_host_cert_with(
    state: &AppState,
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    server: &mut ServerRow,
    now: i64,
    guarded: bool,
) -> ApiResult<()> {
    let Some(host_key) = server.host_public_key.as_deref() else {
        return Ok(());
    };
    let (key, _, _) = ca::parse_ed25519(host_key).map_err(ApiErr::internal)?;
    let cas = tx.cas().await?;
    let (signer, ca_id) = state
        .signers
        .for_kind(&state.secrets, &cas, ca::KIND_HOST)?;
    if guarded {
        ca::issuance_guard(state, tx, &ca_id, ca::KIND_HOST, now).await?;
    }
    let serial = space.next_serial;
    space.next_serial += 1;
    let cert = issue_host_certificate(
        signer.as_ref() as &dyn CaSigner,
        &key,
        serial as u64,
        std::slice::from_ref(&server.host),
        now as u64,
        HOST_CERT_TTL_SECS as u64,
    )?;
    server.host_certificate = Some(cert.to_openssh().map_err(ApiErr::internal)?);
    server.host_cert_expires_at = Some(now + HOST_CERT_TTL_SECS);
    server.ext.host_cert_ca_id = Some(ca_id);
    server.config_version = next_config_version(space);
    audit::append(
        tx,
        now,
        AuditDraft::server("host_certificate.issue")
            .target_server(server)
            .details(json!({
                "serial": serial,
                "host": server.host,
                "validBefore": now + HOST_CERT_TTL_SECS,
                "ca": signer.public_key().fingerprint(Default::default()).to_string(),
            })),
    )
    .await?;
    Ok(())
}
