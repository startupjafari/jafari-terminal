//! What every signed-in member can do: register devices, get certificates,
//! see the servers they can reach, report events and presence.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use jafari_team_ca::{
    BACKDATE_SECS, CaSigner, MAX_TTL_SECS, MIN_CLAMPED_TTL_SECS, MIN_TTL_SECS, UserCertRequest,
    issue_user_certificate_with_limits, key_id,
};
use jafari_team_proto::phase2::AccessRequestStatus;
use jafari_team_proto::{
    AccessibleServer, CertNonce, CertificateRequest, ClientEvents, Device, DeviceStatus,
    IssuedCertificate, PresenceReport, RegisterDeviceRequest, Trust,
};
use serde_json::json;

use super::admin;
use super::listing::{Key, Listed, Lister, listed};
use super::{Auth, Body, Qs};
use crate::audit::{self, AuditDraft, SOURCE_CLIENT};
use crate::domain::{self, NONCE_PREFIX, NONCE_TTL_SECS, new_id};
use crate::error::{ApiErr, ApiResult};
use crate::model::{CertificateRow, DeviceRow, MemberRow, NonceRow, PresenceRow};
use crate::policy::{self, ActiveGrant, Denied, Grant};
use crate::records::{self, AccessRequestRow, KIND_ACCESS_REQUEST};
use crate::store::Tx;
use crate::{AppState, ca, crypto};

const MAX_DEVICES_PER_MEMBER: usize = 50;
const MAX_EVENTS_PER_REQUEST: usize = 1000;
const MAX_SESSIONS_PER_HEARTBEAT: usize = 200;

/// Binds the session to `device_id` on its first use and refuses any other
/// device afterwards: a session token copied off one machine does not work
/// with a device key of another, and one Terminal cannot report in the name
/// of a second device of the same member.
pub async fn bind_session(tx: &mut dyn Tx, auth: &Auth, device_id: &str) -> ApiResult<()> {
    if auth
        .session
        .device_id
        .as_deref()
        .is_some_and(|bound| bound != device_id)
    {
        return Err(ApiErr::device_mismatch());
    }
    if auth.session.device_id.is_none() {
        // Sets it only while unset; then read what is there, so two racing
        // first uses cannot both win.
        tx.session_bind_device(&auth.session.id, device_id).await?;
        let bound = tx
            .session_by_token_hash(&auth.session.token_hash)
            .await?
            .and_then(|s| s.device_id);
        if bound.as_deref() != Some(device_id) {
            return Err(ApiErr::device_mismatch());
        }
    }
    Ok(())
}

/// `GET /api/v1/devices[?page=…]`: the caller's own devices, all of them or a
/// page (`MyDeviceListQuery` documents the filters, sort columns and tags).
/// The Terminal reads the whole list.
pub async fn devices(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<jafari_team_proto::listing::MyDeviceListQuery>,
    Qs(p): Qs<jafari_team_proto::listing::ListParams>,
) -> ApiResult<Listed<Device>> {
    let mut tx = state.store.begin().await?;
    let rows: Vec<Device> = tx
        .devices_for_member(&auth.member.id)
        .await?
        .iter()
        .map(domain::device_out)
        .collect();
    let status = f.status;
    let lister = Lister::new()
        .filter(move |d: &Device| status.is_none_or(|s| d.status == s))
        .search(|d| vec![d.name.clone(), d.platform.clone(), d.fingerprint.clone()])
        .sort("name", |d| Key::text(&d.name))
        .sort("status", |d| Key::num(admin::device_status_rank(d.status)))
        .sort("cert", |d| Key::opt_num(d.last_certificate_at))
        .tags(|d, t| t.add(admin::device_status_tag(d.status)));
    listed(rows, &p, lister)
}

pub async fn register_device(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<RegisterDeviceRequest>,
) -> ApiResult<Json<Device>> {
    let name = req.name.trim().to_owned();
    // The name is a part of certificate key ids (`alice@acme/<name>/42`).
    if !policy::valid_name(&name) || name.len() > 32 {
        return Err(ApiErr::invalid(
            "the device name must be 1–32 letters, digits, `-`, `_` or `.`",
        ));
    }
    if !matches!(req.platform.as_str(), "windows" | "macos" | "linux") {
        return Err(ApiErr::invalid("platform must be windows, macos or linux"));
    }
    let (_, public_key, fingerprint) =
        ca::parse_ed25519(&req.public_key).map_err(ApiErr::invalid)?;

    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    if let Some(existing) = tx.device_by_fingerprint(&fingerprint).await? {
        // Registering the same key again is a retry, not a new device.
        if existing.member_id == auth.member.id && existing.status != DeviceStatus::Disabled {
            bind_session(tx.as_mut(), &auth, &existing.id).await?;
            tx.commit().await?;
            return Ok(Json(domain::device_out(&existing)));
        }
        return Err(ApiErr::conflict(
            "this device key is already registered or was disabled; generate a new key",
        ));
    }
    // A session that already has a device does not get a second one.
    if auth.session.device_id.is_some() {
        return Err(ApiErr::device_mismatch());
    }
    let mine = tx.devices_for_member(&auth.member.id).await?;
    if mine.iter().any(|d| d.name == name) {
        return Err(ApiErr::conflict("you already have a device with this name"));
    }
    if mine.len() >= MAX_DEVICES_PER_MEMBER {
        return Err(ApiErr::conflict(
            "too many devices; ask an administrator to remove some",
        ));
    }
    let row = DeviceRow {
        id: new_id(),
        member_id: auth.member.id.clone(),
        name,
        platform: req.platform,
        public_key,
        fingerprint,
        status: if space.require_device_approval {
            DeviceStatus::Pending
        } else {
            DeviceStatus::Active
        },
        created_at: now,
        last_certificate_at: None,
    };
    tx.device_insert(&row).await?;
    bind_session(tx.as_mut(), &auth, &row.id).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("device.register")
            .member(&auth.member)
            .device(&row.id)
            .details(json!({
                "name": row.name,
                "platform": row.platform,
                "fingerprint": row.fingerprint,
                "status": row.status,
            })),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(domain::device_out(&row)))
}

pub async fn cert_nonce(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<CertNonce>> {
    let nonce = crypto::random_token(NONCE_PREFIX)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    tx.nonce_insert(&NonceRow {
        nonce_hash: crypto::token_hash(&nonce),
        session_id: auth.session.id,
        expires_at: now + NONCE_TTL_SECS,
    })
    .await?;
    tx.commit().await?;
    Ok(Json(CertNonce {
        nonce,
        expires_in_secs: NONCE_TTL_SECS as u32,
    }))
}

/// The member's approved access requests that still run long enough to
/// sign anything under them.
pub async fn active_grants(
    tx: &mut dyn Tx,
    member_id: &str,
    now: i64,
) -> ApiResult<Vec<ActiveGrant>> {
    Ok(records::list::<AccessRequestRow>(tx, KIND_ACCESS_REQUEST)
        .await?
        .into_iter()
        .filter(|r| r.member_id == member_id && r.status == AccessRequestStatus::Approved)
        .filter_map(|r| {
            let expires_at = r.grant_expires_at?;
            (expires_at - now >= MIN_CLAMPED_TTL_SECS as i64).then_some(ActiveGrant {
                request_id: r.id,
                policy_id: r.policy_id,
                principal: r.principal,
                expires_at,
            })
        })
        .collect())
}

/// The member's current grant, or why there is none.
pub async fn grant_for(
    tx: &mut dyn Tx,
    member: &MemberRow,
    now: i64,
) -> ApiResult<Result<Grant, Denied>> {
    let policies = tx.policies().await?;
    let groups = tx.groups().await?;
    let grants = active_grants(tx, &member.id, now).await?;
    Ok(policy::evaluate_with_grants(
        &member.id,
        member.role,
        &member.idp_groups,
        &policies,
        &groups,
        &grants,
    ))
}

/// Commits a refusal to the audit log and returns the error to answer with.
async fn refuse(
    mut tx: Box<dyn Tx>,
    now: i64,
    member: &MemberRow,
    device_id: &str,
    reason: &str,
    error: ApiErr,
) -> ApiErr {
    let draft = AuditDraft::server("certificate.refused")
        .member(member)
        .device(device_id)
        .details(json!({"reason": reason}));
    let written: ApiResult<()> = async {
        audit::append(tx.as_mut(), now, draft).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    written.err().unwrap_or(error)
}

/// `POST /api/v1/certificates`: a short-lived user certificate for a device
/// key, with exactly the principals the policies give the member right now.
pub async fn issue_certificate(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<CertificateRequest>,
) -> ApiResult<Json<IssuedCertificate>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    // Lock order: space first (it hands out the serial).
    let mut space = domain::space_locked(tx.as_mut()).await?;

    // The nonce is spent by this attempt whether or not it succeeds.
    let nonce = tx.nonce_take(&crypto::token_hash(&req.nonce)).await?;
    let nonce_ok = nonce.is_some_and(|n| n.session_id == auth.session.id && n.expires_at > now);

    let device = tx
        .device_get(&req.device_id)
        .await?
        .filter(|d| d.member_id == auth.member.id)
        .ok_or_else(|| ApiErr::not_found("device"))?;
    if auth
        .session
        .device_id
        .as_deref()
        .is_some_and(|bound| bound != device.id)
    {
        let e = ApiErr::device_mismatch();
        return Err(refuse(tx, now, &auth.member, &device.id, "device_mismatch", e).await);
    }
    if !nonce_ok {
        let e = ApiErr::proof_rejected();
        return Err(refuse(tx, now, &auth.member, &device.id, "nonce", e).await);
    }
    let (device_key, _, _) = ca::parse_ed25519(&device.public_key).map_err(ApiErr::internal)?;
    if jafari_team_ca::verify_proof(
        &device_key,
        &auth.session.id,
        &device.id,
        &req.nonce,
        &req.proof,
    )
    .is_err()
    {
        let e = ApiErr::proof_rejected();
        return Err(refuse(tx, now, &auth.member, &device.id, "proof", e).await);
    }
    match device.status {
        DeviceStatus::Active => {}
        DeviceStatus::Pending => {
            let e = ApiErr::device_pending();
            return Err(refuse(tx, now, &auth.member, &device.id, "device_pending", e).await);
        }
        DeviceStatus::Disabled => {
            let e = ApiErr::device_disabled();
            return Err(refuse(tx, now, &auth.member, &device.id, "device_disabled", e).await);
        }
    }
    // The session was checked a moment ago in another transaction; the member
    // may have been deactivated since.
    let member = tx
        .member_get(&auth.member.id)
        .await?
        .filter(|m| m.active)
        .ok_or_else(ApiErr::unauthorized)?;
    bind_session(tx.as_mut(), &auth, &device.id).await?;
    let grant = match grant_for(tx.as_mut(), &member, now).await? {
        Ok(g) => g,
        Err(Denied::NoPolicy) => {
            let e = ApiErr::no_access("no access policy gives you any server");
            return Err(refuse(tx, now, &member, &device.id, "no_policy", e).await);
        }
        Err(Denied::SourceConflict) => {
            let e = ApiErr::no_access(
                "your access policies allow disjoint source networks; ask an administrator",
            );
            return Err(refuse(tx, now, &member, &device.id, "source_conflict", e).await);
        }
    };

    // A certificate never outlives a time-limited grant it carries
    // (`active_grants` leaves out grants with under a minute to run).
    let remaining = grant.deadline.map_or(u64::MAX, |d| (d - now).max(0) as u64);
    let clamped = remaining < grant.ttl_secs;
    let ttl_secs = grant.ttl_secs.min(remaining);

    let serial = space.next_serial;
    space.next_serial += 1;
    let request = UserCertRequest {
        serial: serial as u64,
        key_id: key_id(&member.login, &space.slug, &device.name, serial as u64),
        principals: grant.principals.clone(),
        now: now as u64,
        ttl_secs,
        permit_pty: true,
        permit_port_forwarding: grant.permit_port_forwarding,
        permit_agent_forwarding: grant.permit_agent_forwarding,
        source_addresses: grant.source_addresses.clone(),
    };
    let cas = tx.cas().await?;
    let (signer, ca_id) = state
        .signers
        .for_kind(&state.secrets, &cas, ca::KIND_USER)?;
    ca::issuance_guard(&state, tx.as_mut(), &ca_id, ca::KIND_USER, now).await?;
    let certificate = issue_user_certificate_with_limits(
        signer.as_ref() as &dyn CaSigner,
        &device_key,
        &request,
        if clamped {
            MIN_CLAMPED_TTL_SECS
        } else {
            MIN_TTL_SECS
        },
        MAX_TTL_SECS,
    )?;
    let valid_after = now - BACKDATE_SECS as i64;
    let valid_before = now + ttl_secs as i64;

    tx.certificate_insert(&CertificateRow {
        serial,
        member_id: member.id.clone(),
        device_id: device.id.clone(),
        key_id: request.key_id.clone(),
        principals: grant.principals.clone(),
        valid_after,
        valid_before,
        issued_at: now,
        ca_id: Some(ca_id),
    })
    .await?;
    tx.device_update(&DeviceRow {
        last_certificate_at: Some(now),
        ..device.clone()
    })
    .await?;
    tx.space_update(&space).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("certificate.issue")
            .member(&member)
            .device(&device.id)
            .details(json!({
                "serial": serial,
                "keyId": request.key_id,
                "principals": grant.principals,
                "ttlSecs": ttl_secs,
                "validBefore": valid_before,
                "accessRequests": grant.access_requests,
                "clampedToGrant": clamped,
                "permitPortForwarding": grant.permit_port_forwarding,
                "permitAgentForwarding": grant.permit_agent_forwarding,
                "sourceAddresses": grant.source_addresses,
                "policies": grant.policies,
                "sessionId": auth.session.id,
                "ca": signer.public_key().fingerprint(Default::default()).to_string(),
            })),
    )
    .await?;
    tx.commit().await?;

    Ok(Json(IssuedCertificate {
        certificate: certificate.to_openssh().map_err(ApiErr::internal)?,
        serial: serial as u64,
        key_id: request.key_id,
        principals: grant.principals,
        valid_after,
        valid_before,
        // Renew with a third of the lifetime to spare.
        renew_after: now + (ttl_secs as i64) * 2 / 3,
    }))
}

/// `GET /api/v1/servers`: only servers, and only OS users, that a
/// certificate of this member would actually be accepted for.
pub async fn servers(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<Vec<AccessibleServer>>> {
    let mut tx = state.store.begin().await?;
    let now = state.now();
    let Ok(grant) = grant_for(tx.as_mut(), &auth.member, now).await? else {
        return Ok(Json(Vec::new()));
    };
    let groups = tx.groups().await?;
    let mut list = Vec::new();
    for s in tx.servers().await? {
        let os_users = policy::reachable_os_users(&s.os_users, &grant.principals);
        if os_users.is_empty() {
            continue;
        }
        // Phase 3: the access mode, so that a client never dials a
        // gateway-only server directly.
        let gw = crate::gateway::server_settings(tx.as_mut(), &s.id).await?;
        list.push(AccessibleServer {
            group: s
                .group_id
                .as_ref()
                .and_then(|id| groups.iter().find(|g| &g.id == id))
                .map(|g| g.name.clone()),
            id: s.id,
            name: s.name,
            host: s.host,
            port: s.port,
            environment: s.environment,
            os_users,
            notes: s.notes,
            access: gw.access,
            recorded: gw.record_sessions
                && gw.access != jafari_team_proto::gateway::ServerAccess::Direct,
        });
    }
    Ok(Json(list))
}

pub async fn trust(State(state): State<AppState>, _auth: Auth) -> ApiResult<Json<Trust>> {
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let cas = tx.cas().await?;
    Ok(Json(Trust {
        host_cas: ca::public_keys(&cas, ca::KIND_HOST),
        user_cas: ca::public_keys(&cas, ca::KIND_USER),
        krl_version: space.krl_version as u64,
    }))
}

fn clip(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

/// The device a report is made for: one of the caller's own, not disabled,
/// and the one this session is bound to (a report in another device's name
/// is refused, even for a device of the same member).
async fn own_device(tx: &mut dyn Tx, auth: &Auth, device_id: &str) -> ApiResult<DeviceRow> {
    let device = tx
        .device_get(device_id)
        .await?
        .filter(|d| d.member_id == auth.member.id && d.status != DeviceStatus::Disabled)
        .ok_or_else(|| ApiErr::not_found("device"))?;
    bind_session(tx, auth, &device.id).await?;
    Ok(device)
}

/// `POST /api/v1/events`: what a Terminal says it did. Stored with source
/// `client` (threat T12); events about servers outside the team catalog are
/// dropped, so personal servers never reach the space's log (threat T18).
pub async fn events(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<ClientEvents>,
) -> ApiResult<StatusCode> {
    if req.events.len() > MAX_EVENTS_PER_REQUEST {
        return Err(ApiErr::invalid("too many events in one request"));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let device = own_device(tx.as_mut(), &auth, &req.device_id).await?;
    let servers = tx.servers().await?;
    for ev in &req.events {
        let Some(server) = servers.iter().find(|s| s.id == ev.server_id) else {
            continue;
        };
        if !matches!(
            ev.kind.as_str(),
            "session.open" | "session.close" | "action"
        ) {
            continue;
        }
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::new(SOURCE_CLIENT, ev.kind.clone())
                .member(&auth.member)
                .device(&device.id)
                .target_server(server)
                .details(json!({
                    "reportedAt": ev.at,
                    "osUser": clip(&ev.os_user, 64),
                    "command": clip(&ev.command, 128),
                    "preview": clip(&ev.preview, 512),
                    "sudo": ev.sudo,
                    "outcome": clip(&ev.outcome, 32),
                    "exitCode": ev.exit_code,
                    "durationMs": ev.duration_ms,
                })),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/v1/presence`: the sessions a Terminal has open right now. Each
/// heartbeat replaces the device's previous one; silence expires it.
pub async fn presence(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<PresenceReport>,
) -> ApiResult<StatusCode> {
    if req.sessions.len() > MAX_SESSIONS_PER_HEARTBEAT {
        return Err(ApiErr::invalid("too many sessions in one heartbeat"));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let device = own_device(tx.as_mut(), &auth, &req.device_id).await?;
    let servers = tx.servers().await?;
    let mut rows: Vec<PresenceRow> = Vec::new();
    for s in &req.sessions {
        let os_user = clip(&s.os_user, 64);
        let known = servers.iter().any(|x| x.id == s.server_id);
        let duplicate = rows
            .iter()
            .any(|r| r.server_id == s.server_id && r.os_user == os_user);
        if known && !duplicate {
            rows.push(PresenceRow {
                member_id: auth.member.id.clone(),
                device_id: device.id.clone(),
                server_id: s.server_id.clone(),
                os_user,
                since: s.since.min(now),
                last_heartbeat_at: now,
            });
        }
    }
    tx.presence_replace(&auth.member.id, &device.id, &rows)
        .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
