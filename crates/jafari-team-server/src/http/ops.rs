//! Phase 2 operations: health probes, security settings, diagnostics, CA
//! rotation, notifications, break-glass certificates and the SCIM token.

use std::sync::atomic::Ordering;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use jafari_team_ca::{
    BACKDATE_SECS, CaSigner, MAX_EMERGENCY_TTL_SECS, UserCertRequest,
    issue_user_certificate_with_limits,
};
use jafari_team_proto::phase2::{
    BREAK_GLASS_PRINCIPAL, BreakGlassCertificate, BreakGlassInput, BreakGlassIssued,
    CaEmergencyRetireRequest, CaRotateRequest, CommentRequest, Health, Notification,
    NotificationQuery, NotifyWebhook, ScimStatus, ScimTokenIssued, SecuritySettings,
    ServerDiagnostics, routes as p,
};
use jafari_team_proto::{CaInfo, Revocation, RevocationKind};
use serde_json::json;

use super::changes::{self, Action};
use super::{Auth, Body, Qs, admin};
use crate::audit::{self, AuditDraft};
use crate::domain::{self, KRL_MARGIN_SECS, new_id};
use crate::error::{ApiErr, ApiResult};
use crate::model::{KrlEntryRow, MemberRow, NotifyConfig, ScimConfig, SpaceRow};
use crate::notify::{self, Notice, SEVERITY_CRITICAL, SEVERITY_WARNING};
use crate::records::{
    self, BreakGlassRow, KIND_BREAK_GLASS, KIND_NOTIFICATION, KIND_SCIM_GROUP, NotificationRow,
    ScimGroupRow,
};
use crate::store::Tx;
use crate::{AppState, ca, crypto, rotation};

pub const SCIM_TOKEN_PREFIX: &str = "jtscim_";
/// Emergency certificates that can be valid at the same time.
const MAX_BREAK_GLASS: usize = 10;

// ───────────────────────── health ─────────────────────────

/// `GET /healthz`: the process answers. Nothing else is said or checked.
pub async fn healthz() -> &'static str {
    "ok"
}

/// `GET /readyz`: the database answers and has exactly this binary's schema.
/// No details either way: the route is open to anyone who can reach it.
pub async fn readyz(State(state): State<AppState>) -> Response {
    match state.store.schema_version().await {
        Ok(_) => Json(Health {
            status: "ok".to_owned(),
        })
        .into_response(),
        Err(error) => {
            tracing::warn!(%error, "readiness check failed");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(Health {
                    status: "unavailable".to_owned(),
                }),
            )
                .into_response()
        }
    }
}

// ───────────────────────── security settings ─────────────────────────

pub(crate) fn security_out(space: &SpaceRow) -> SecuritySettings {
    let e = &space.ext;
    SecuritySettings {
        four_eyes: e.four_eyes,
        pending_change_ttl_secs: e.pending_change_ttl_secs as u32,
        access_request_ttl_secs: e.access_request_ttl_secs as u32,
        revocation_lag_secs: e.revocation_lag_secs as u32,
        agent_silence_secs: e.agent_silence_secs as u32,
        break_glass_ttl_days: e.break_glass_ttl_days as u32,
        notify_webhook: e.notify.as_ref().map(|n| NotifyWebhook {
            url: n.url.clone(),
            token: String::new(),
        }),
        admin_handoff: Some(!e.admin_handoff_disabled),
    }
}

pub async fn security_get(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<SecuritySettings>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    Ok(Json(security_out(&domain::space(tx.as_mut()).await?)))
}

fn webhook_url_ok(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|u| {
        let loopback = match u.host() {
            Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
            Some(url::Host::Ipv4(a)) => a.is_loopback(),
            Some(url::Host::Ipv6(a)) => a.is_loopback(),
            None => false,
        };
        u.host().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && (u.scheme() == "https" || (u.scheme() == "http" && loopback))
    })
}

fn check_security(input: &SecuritySettings) -> ApiResult<()> {
    let within = |v: u32, min: u32, max: u32, what: &str| {
        if (min..=max).contains(&v) {
            Ok(())
        } else {
            Err(ApiErr::invalid(format!(
                "{what} must be between {min} and {max}"
            )))
        }
    };
    within(
        input.pending_change_ttl_secs,
        3600,
        30 * 86_400,
        "pendingChangeTtlSecs",
    )?;
    within(
        input.access_request_ttl_secs,
        300,
        7 * 86_400,
        "accessRequestTtlSecs",
    )?;
    within(input.revocation_lag_secs, 60, 86_400, "revocationLagSecs")?;
    within(input.agent_silence_secs, 60, 7 * 86_400, "agentSilenceSecs")?;
    within(input.break_glass_ttl_days, 1, 90, "breakGlassTtlDays")?;
    if let Some(w) = &input.notify_webhook {
        if w.url.len() > 2048 || !webhook_url_ok(&w.url) {
            return Err(ApiErr::invalid(
                "the notification webhook must be an https:// URL (http:// only for loopback)",
            ));
        }
        if w.token.len() > 4096 || w.token.chars().any(char::is_control) {
            return Err(ApiErr::invalid("the webhook token is not acceptable"));
        }
    }
    Ok(())
}

/// Applies validated security settings. `token_sealed` is the webhook token
/// to store (`None` = keep the stored one when the URL is the same).
pub async fn apply_security_settings(
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    actor: &MemberRow,
    input: SecuritySettings,
    token_sealed: Option<String>,
    now: i64,
) -> ApiResult<()> {
    check_security(&input)?;
    if actor.role != jafari_team_proto::Role::Owner {
        return Err(ApiErr::forbidden("the owner only"));
    }
    // Four-eyes with one administrator would lock the space: nobody could
    // approve anything, including switching it off.
    if input.four_eyes && !space.ext.four_eyes {
        let approvers = tx
            .members()
            .await?
            .iter()
            .filter(|m| m.active && admin::privileged(m.role))
            .count();
        if approvers < 2 {
            return Err(ApiErr::conflict(
                "four-eyes needs at least two active administrators (owner included)",
            ));
        }
    }
    let notify = input.notify_webhook.as_ref().map(|w| NotifyConfig {
        url: w.url.clone(),
        token_sealed: token_sealed.clone().unwrap_or_else(|| {
            space
                .ext
                .notify
                .as_ref()
                .filter(|old| old.url == w.url)
                .map(|old| old.token_sealed.clone())
                .unwrap_or_default()
        }),
    });
    let before = security_out(space);
    space.ext.four_eyes = input.four_eyes;
    space.ext.pending_change_ttl_secs = i64::from(input.pending_change_ttl_secs);
    space.ext.access_request_ttl_secs = i64::from(input.access_request_ttl_secs);
    space.ext.revocation_lag_secs = i64::from(input.revocation_lag_secs);
    space.ext.agent_silence_secs = i64::from(input.agent_silence_secs);
    space.ext.break_glass_ttl_days = i64::from(input.break_glass_ttl_days);
    // Absent = keep: a client that does not know the setting changes nothing.
    if let Some(on) = input.admin_handoff {
        space.ext.admin_handoff_disabled = !on;
    }
    let token_changed = notify.as_ref().map(|n| &n.token_sealed)
        != space.ext.notify.as_ref().map(|n| &n.token_sealed);
    space.ext.notify = notify;
    let after = security_out(space);
    let record = audit::append(
        tx,
        now,
        AuditDraft::server("settings.security.update")
            .details(json!({
                "before": before,
                "after": after,
                "webhookTokenChanged": token_changed,
                "webhookTokenSet": space.ext.notify.as_ref().is_some_and(|n| !n.token_sealed.is_empty()),
            }))
            .by(actor),
    )
    .await?;
    if before.four_eyes != after.four_eyes {
        notify::raise(
            tx,
            now,
            Notice::new(
                "settings.four_eyes",
                SEVERITY_WARNING,
                format!(
                    "Four-eyes was switched {} by {}",
                    if after.four_eyes { "ON" } else { "OFF" },
                    actor.login
                ),
            )
            .member(&actor.id)
            .details(json!({"fourEyes": after.four_eyes}))
            .audit(&record),
        )
        .await?;
    }
    Ok(())
}

pub async fn security_put(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<SecuritySettings>,
) -> ApiResult<Response> {
    auth.owner()?;
    check_security(&input)?;
    let token_sealed = match &input.notify_webhook {
        Some(w) if !w.token.is_empty() => {
            Some(state.secrets.seal("notify:token", w.token.as_bytes())?)
        }
        _ => None,
    };
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    // While four-eyes is on, its own switch (and where the alarms go) is the
    // first thing a lone attacker would reach for.
    if space.ext.four_eyes {
        let mut shown = input.clone();
        if let Some(w) = &mut shown.notify_webhook {
            w.token = String::new();
        }
        let summary = if input.four_eyes {
            "security settings: change".to_owned()
        } else {
            "security settings: switch four-eyes OFF".to_owned()
        };
        let change = changes::propose(
            tx.as_mut(),
            &space,
            &auth.member,
            "settings.security",
            summary,
            None,
            Action::SecuritySettings {
                input: shown.clone(),
                token_sealed,
            },
            serde_json::to_value(&shown).map_err(ApiErr::internal)?,
            now,
        )
        .await?;
        tx.commit().await?;
        return Ok(changes::accepted(change));
    }
    apply_security_settings(
        tx.as_mut(),
        &mut space,
        &auth.member,
        input,
        token_sealed,
        now,
    )
    .await?;
    tx.space_update(&space).await?;
    tx.commit().await?;
    Ok(Json(security_out(&space)).into_response())
}

// ───────────────────────── diagnostics ─────────────────────────

pub async fn diagnostics(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<ServerDiagnostics>> {
    auth.admin()?;
    let now = state.now();
    let schema_version = state.store.schema_version().await.unwrap_or(-1);
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let hops = state.config.trusted_proxy_hops;
    let mut proxy_warnings = Vec::new();
    if state.diag.forwarded_ignored.load(Ordering::Relaxed) {
        proxy_warnings.push(
            "requests arrive with X-Forwarded-For, but trusted_proxy_hops is 0: every client \
             is seen under the proxy's address (shared throttling, wrong addresses in the \
             audit log). Set trusted_proxy_hops to the number of your reverse proxies"
                .to_owned(),
        );
    }
    if state.diag.forwarded_short.load(Ordering::Relaxed) {
        proxy_warnings.push(format!(
            "trusted_proxy_hops is {hops}, but requests arrived with fewer X-Forwarded-For \
             entries: the count is too high or the server is reachable past the proxy"
        ));
    }
    let mut d = ServerDiagnostics {
        server_version: env!("CARGO_PKG_VERSION").to_owned(),
        schema_version,
        public_url_https: state.config.is_https(),
        insecure_http_override: state.config.insecure_http_override,
        trusted_proxy_hops: hops,
        proxy_warnings,
        local_login_enabled: state.config.local_login,
        scim_enabled: space.ext.scim.is_some(),
        four_eyes: space.ext.four_eyes,
        lagging_servers: 0,
        unread_notifications: 0,
        pending_changes: 0,
        pending_access_requests: 0,
    };
    let counters = notify::counters(tx.as_mut(), &space, now).await?;
    notify::fill_counters(&mut d, counters);
    Ok(Json(d))
}

// ───────────────────────── CA rotation ─────────────────────────

pub async fn ca_rotate(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<CaRotateRequest>,
) -> ApiResult<Json<Vec<CaInfo>>> {
    auth.owner()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    rotation::start(
        &state,
        tx.as_mut(),
        &mut space,
        &req.kind,
        &auth.member,
        now,
    )
    .await?;
    tx.space_update(&space).await?;
    let out = rotation::list(tx.as_mut(), now).await?;
    tx.commit().await?;
    Ok(Json(out))
}

pub async fn ca_retire(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<Vec<CaInfo>>> {
    auth.owner()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    rotation::retire(tx.as_mut(), &mut space, &id, &auth.member, now).await?;
    tx.space_update(&space).await?;
    let out = rotation::list(tx.as_mut(), now).await?;
    tx.commit().await?;
    Ok(Json(out))
}

/// Emergency retirement of a previous CA whose key leaked (D-46): owner
/// only, a reason and the CA's fingerprint required; held for a second
/// person while four-eyes is on.
pub async fn ca_emergency_retire(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<CaEmergencyRetireRequest>,
) -> ApiResult<Response> {
    auth.owner()?;
    let reason = rotation::emergency_reason(&req.reason)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    if space.ext.four_eyes {
        // Checked now as well: a proposal that cannot apply is not made.
        let row = rotation::emergency_target(tx.as_mut(), &id, &req.fingerprint).await?;
        let shown = json!({
            "kind": row.kind,
            "fingerprint": row.fingerprint,
            "reason": reason,
        });
        let change = changes::propose(
            tx.as_mut(),
            &space,
            &auth.member,
            "ca.emergency_retire",
            format!(
                "emergency retirement of the previous {} CA {}",
                row.kind, row.fingerprint
            ),
            Some(row.id.clone()),
            Action::CaEmergencyRetire {
                id: row.id,
                fingerprint: req.fingerprint,
                reason,
            },
            shown,
            now,
        )
        .await?;
        tx.commit().await?;
        return Ok(changes::accepted(change));
    }
    let out = rotation::retire_emergency(
        &state,
        tx.as_mut(),
        &mut space,
        &id,
        &req.fingerprint,
        &reason,
        &auth.member,
        now,
    )
    .await?;
    tx.space_update(&space).await?;
    tx.commit().await?;
    Ok(Json(out).into_response())
}

// ───────────────────────── notifications ─────────────────────────

pub async fn notifications(
    State(state): State<AppState>,
    auth: Auth,
    Qs(q): Qs<NotificationQuery>,
) -> ApiResult<Json<Vec<Notification>>> {
    auth.audit_reader()?;
    let limit = q.limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut tx = state.store.begin().await?;
    let rows: Vec<NotificationRow> = records::list(tx.as_mut(), KIND_NOTIFICATION).await?;
    Ok(Json(
        rows.into_iter()
            .map(|r| r.public)
            .filter(|n| !q.unread.unwrap_or(false) || !n.read)
            .filter(|n| match q.kind.as_deref() {
                None | Some("") => true,
                Some(k) => match k.strip_suffix('*') {
                    Some(prefix) => n.kind.starts_with(prefix),
                    None => n.kind == k,
                },
            })
            .take(limit)
            .collect(),
    ))
}

fn mark_read(row: &mut NotificationRow, by: &MemberRow, now: i64) {
    row.public.read = true;
    row.public.read_by_login = Some(by.login.clone());
    row.public.read_at = Some(now);
}

pub async fn notification_read(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<Json<Notification>> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut row: NotificationRow = records::get(tx.as_mut(), KIND_NOTIFICATION, &id)
        .await?
        .ok_or_else(|| ApiErr::not_found("notification"))?;
    if !row.public.read {
        mark_read(&mut row, &auth.member, now);
        records::put(tx.as_mut(), KIND_NOTIFICATION, &id, &row, row.public.at).await?;
        tx.commit().await?;
    }
    Ok(Json(row.public))
}

pub async fn notifications_read_all(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<StatusCode> {
    auth.admin()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let unread: Vec<String> = records::list::<NotificationRow>(tx.as_mut(), KIND_NOTIFICATION)
        .await?
        .into_iter()
        .filter(|r| !r.public.read)
        .map(|r| r.public.id)
        .collect();
    for id in unread {
        // Under the row lock: the delivery worker writes these rows too.
        if let Some(mut row) =
            records::get::<NotificationRow>(tx.as_mut(), KIND_NOTIFICATION, &id).await?
        {
            mark_read(&mut row, &auth.member, now);
            records::put(tx.as_mut(), KIND_NOTIFICATION, &id, &row, row.public.at).await?;
        }
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ───────────────────────── break-glass (TD-014) ─────────────────────────

/// `GET /api/v1/admin/break-glass[?page=…]`: the whole list, or a page of it
/// (`BreakGlassListQuery` documents the filters, sort columns and tags; the
/// state is taken by the server's clock).
pub async fn break_glass_list(
    State(state): State<AppState>,
    auth: Auth,
    Qs(f): Qs<jafari_team_proto::listing::BreakGlassListQuery>,
    Qs(p): Qs<jafari_team_proto::listing::ListParams>,
) -> ApiResult<super::listing::Listed<BreakGlassCertificate>> {
    use super::listing::{Key, Lister, listed};
    use jafari_team_proto::listing::BreakGlassState;
    auth.audit_reader()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let rows: Vec<BreakGlassRow> = records::list(tx.as_mut(), KIND_BREAK_GLASS).await?;
    let rows: Vec<BreakGlassCertificate> = rows.into_iter().map(|r| r.public).collect();
    let state_of = move |c: &BreakGlassCertificate| {
        if c.revoked_at.is_some() {
            BreakGlassState::Revoked
        } else if c.valid_before > now {
            BreakGlassState::Valid
        } else {
            BreakGlassState::Expired
        }
    };
    let lister = Lister::new()
        .filter(move |c: &BreakGlassCertificate| f.state.is_none_or(|s| state_of(c) == s))
        .search(|c| {
            vec![
                c.label.clone(),
                c.justification.clone(),
                c.issued_by_login.clone(),
                c.serial.to_string(),
                c.fingerprint.clone(),
            ]
        })
        .sort("label", |c| Key::text(&c.label))
        .sort("issued", |c| Key::num(c.issued_at))
        .sort("used", |c| Key::opt_num(c.last_used_at))
        .tags(move |c, t| {
            t.add(match state_of(c) {
                BreakGlassState::Valid => "valid",
                BreakGlassState::Expired => "expired",
                BreakGlassState::Revoked => "revoked",
            });
            t.add_if(c.last_used_at.is_some(), "used");
        });
    listed(rows, &p, lister)
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 32
        && label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Signs an emergency certificate for the owner's own key. The certificate
/// is answered once and stored nowhere; the server keeps what it needs to
/// list, recognise and revoke it.
pub async fn break_glass_issue(
    State(state): State<AppState>,
    auth: Auth,
    Body(input): Body<BreakGlassInput>,
) -> ApiResult<Json<BreakGlassIssued>> {
    auth.owner()?;
    let label = input.label.trim().to_owned();
    if !valid_label(&label) {
        return Err(ApiErr::invalid(
            "the label must be 1-32 letters, digits, `-`, `_` or `.`",
        ));
    }
    // Phase 3: an emergency certificate always says why it exists (required).
    let justification = admin::clean_text(&input.justification, 500, "the justification")?;
    let (key, _, fingerprint) = ca::parse_ed25519(&input.public_key).map_err(ApiErr::invalid)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let days = match input.ttl_days {
        Some(d) => i64::from(d),
        None => space.ext.break_glass_ttl_days,
    };
    if !(1..=90).contains(&days) {
        return Err(ApiErr::invalid("ttlDays must be between 1 and 90"));
    }
    let ttl_secs = (days as u64 * 86_400).min(MAX_EMERGENCY_TTL_SECS);
    // A device key must not double as an emergency key: the two are revoked
    // and audited differently.
    if tx.device_by_fingerprint(&fingerprint).await?.is_some() {
        return Err(ApiErr::conflict(
            "this key is registered as a device key: generate a separate one",
        ));
    }
    let existing: Vec<BreakGlassRow> = records::list(tx.as_mut(), KIND_BREAK_GLASS).await?;
    let live = |b: &&BreakGlassRow| b.public.revoked_at.is_none() && b.public.valid_before > now;
    if existing
        .iter()
        .filter(live)
        .any(|b| b.public.label == label)
    {
        return Err(ApiErr::conflict(
            "a valid break-glass certificate with this label exists: revoke it first",
        ));
    }
    if existing.iter().filter(live).count() >= MAX_BREAK_GLASS {
        return Err(ApiErr::conflict(
            "too many valid break-glass certificates: revoke one first",
        ));
    }

    let serial = space.next_serial;
    space.next_serial += 1;
    let key_id = format!("{BREAK_GLASS_PRINCIPAL}@{}/{label}/{serial}", space.slug);
    let cas = tx.cas().await?;
    let (signer, ca_id) = state
        .signers
        .for_kind(&state.secrets, &cas, ca::KIND_USER)?;
    ca::issuance_guard(&state, tx.as_mut(), &ca_id, ca::KIND_USER, now).await?;
    let certificate = issue_user_certificate_with_limits(
        signer.as_ref() as &dyn CaSigner,
        &key,
        &UserCertRequest {
            serial: serial as u64,
            key_id: key_id.clone(),
            principals: vec![BREAK_GLASS_PRINCIPAL.to_owned()],
            now: now as u64,
            ttl_secs,
            permit_pty: true,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: Vec::new(),
        },
        86_400,
        MAX_EMERGENCY_TTL_SECS,
    )?;
    let row = BreakGlassRow {
        public: BreakGlassCertificate {
            id: new_id(),
            serial: serial as u64,
            key_id,
            label,
            fingerprint,
            issued_by_member_id: auth.member.id.clone(),
            issued_by_login: auth.member.login.clone(),
            issued_at: now,
            valid_before: now + ttl_secs as i64,
            revoked_at: None,
            revoked_by_login: None,
            last_used_at: None,
            justification,
        },
        ca_id,
    };
    records::put(tx.as_mut(), KIND_BREAK_GLASS, &row.public.id, &row, now).await?;
    tx.space_update(&space).await?;
    let details = json!({
        "id": row.public.id,
        "serial": row.public.serial,
        "keyId": row.public.key_id,
        "label": row.public.label,
        "fingerprint": row.public.fingerprint,
        "validAfter": now - BACKDATE_SECS as i64,
        "validBefore": row.public.valid_before,
        "justification": row.public.justification,
    });
    let record = audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("breakglass.issued")
            .details(details.clone())
            .by(&auth.member),
    )
    .await?;
    notify::raise(
        tx.as_mut(),
        now,
        Notice::new(
            "breakglass.issued",
            SEVERITY_CRITICAL,
            format!(
                "Break-glass certificate `{}` was issued by {} ({days} days)",
                row.public.label, auth.member.login
            ),
        )
        .member(&auth.member.id)
        .details(details)
        .audit(&record),
    )
    .await?;
    tx.commit().await?;
    let certificate = certificate
        .to_openssh()
        .map_err(|e| ApiErr::internal(format!("encode certificate: {e}")))?;
    Ok(Json(BreakGlassIssued {
        certificate,
        info: row.public,
    }))
}

pub async fn break_glass_revoke(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
    Body(req): Body<CommentRequest>,
) -> ApiResult<Json<BreakGlassCertificate>> {
    auth.owner()?;
    let reason = admin::clean_text(&req.comment, 500, "the comment")?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut row: BreakGlassRow = records::get(tx.as_mut(), KIND_BREAK_GLASS, &id)
        .await?
        .ok_or_else(|| ApiErr::not_found("break-glass certificate"))?;
    if row.public.revoked_at.is_some() {
        return Err(ApiErr::conflict("this certificate is revoked already"));
    }
    row.public.revoked_at = Some(now);
    row.public.revoked_by_login = Some(auth.member.login.clone());
    records::put(
        tx.as_mut(),
        KIND_BREAK_GLASS,
        &id,
        &row,
        row.public.issued_at,
    )
    .await?;
    // Into the KRL for as long as the certificate could still be valid
    // (`domain::revoke` assumes the 12-hour maximum of ordinary ones).
    domain::bump_krl(&mut space, now);
    let revocation = Revocation {
        id: new_id(),
        kind: RevocationKind::Certificate,
        target: row.public.serial.to_string(),
        reason: if reason.is_empty() {
            "break-glass certificate revoked".to_owned()
        } else {
            reason.clone()
        },
        by_member_id: Some(auth.member.id.clone()),
        at: now,
        krl_version: space.krl_version as u64,
    };
    tx.revocation_insert(&revocation).await?;
    tx.krl_entry_insert(&KrlEntryRow {
        id: new_id(),
        revocation_id: revocation.id.clone(),
        serial: Some(row.public.serial as i64),
        public_key: None,
        expires_at: row.public.valid_before.max(now) + KRL_MARGIN_SECS,
    })
    .await?;
    tx.space_update(&space).await?;
    let details = json!({
        "id": row.public.id,
        "serial": row.public.serial,
        "keyId": row.public.key_id,
        "label": row.public.label,
        "reason": reason,
        "krlVersion": space.krl_version,
    });
    let record = audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("breakglass.revoked")
            .details(details.clone())
            .by(&auth.member),
    )
    .await?;
    notify::raise(
        tx.as_mut(),
        now,
        Notice::new(
            "breakglass.revoked",
            SEVERITY_WARNING,
            format!(
                "Break-glass certificate `{}` was revoked by {}",
                row.public.label, auth.member.login
            ),
        )
        .member(&auth.member.id)
        .details(details)
        .audit(&record),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(row.public))
}

// ───────────────────────── SCIM token ─────────────────────────

fn scim_base(state: &AppState) -> String {
    format!("{}{}", state.config.public_url, p::SCIM_BASE)
}

pub async fn scim_status(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<ScimStatus>> {
    auth.admin()?;
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let users = tx
        .members()
        .await?
        .iter()
        .filter(|m| m.ext.scim && !m.ext.scim_deleted)
        .count();
    let groups = records::list::<ScimGroupRow>(tx.as_mut(), KIND_SCIM_GROUP)
        .await?
        .len();
    Ok(Json(ScimStatus {
        enabled: space.ext.scim.is_some(),
        base_url: scim_base(&state),
        token_created_at: space.ext.scim.as_ref().map(|s| s.created_at),
        token_last_used_at: space.ext.scim.as_ref().and_then(|s| s.last_used_at),
        users: users as u32,
        groups: groups as u32,
    }))
}

/// Creates or replaces the SCIM bearer token. Only its hash is kept; the
/// previous token stops working at once.
pub async fn scim_token_create(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<ScimTokenIssued>> {
    auth.owner()?;
    let now = state.now();
    let token = crypto::random_token(SCIM_TOKEN_PREFIX)?;
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let rotated = space.ext.scim.is_some();
    space.ext.scim = Some(ScimConfig {
        token_hash: crypto::token_hash(&token),
        created_at: now,
        last_used_at: None,
    });
    tx.space_update(&space).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server(if rotated {
            "scim.token.rotate"
        } else {
            "scim.token.create"
        })
        .by(&auth.member),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ScimTokenIssued {
        token,
        base_url: scim_base(&state),
        created_at: now,
    }))
}

pub async fn scim_token_delete(State(state): State<AppState>, auth: Auth) -> ApiResult<StatusCode> {
    auth.owner()?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    if space.ext.scim.take().is_some() {
        tx.space_update(&space).await?;
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("scim.token.delete").by(&auth.member),
        )
        .await?;
        tx.commit().await?;
    }
    Ok(StatusCode::NO_CONTENT)
}
