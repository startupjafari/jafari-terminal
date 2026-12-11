//! CA rotation (threat T17, ARCHITECTURE §3.4).
//!
//! 1. **Start** (owner): a new CA of the kind is generated and becomes the
//!    signing one at once. The previous CA stays *trusted*: agents list both
//!    in `TrustedUserCAKeys`, clients trust both host CAs. For the host CA
//!    every enrolled server gets a host certificate from the new CA right
//!    away (agents pick it up with their next bundle).
//! 2. **Wait**: the previous CA is needed until every certificate it signed
//!    has expired — user certificates live hours, break-glass certificates
//!    up to 90 days — and, for the host CA, until every enrolled server has
//!    applied its new host certificate.
//! 3. **Retire** (owner, explicit): refused while the previous CA is still
//!    needed. A retired CA is no longer trusted anywhere; its key stays
//!    sealed in the database for the audit trail and is never used again.
//!
//! 4. **Emergency retirement** (owner, with a reason; four-eyes when on):
//!    after the previous CA's key leaked, it is retired at once, whatever
//!    still needs it (D-46). Certificates it signed stop working as soon as
//!    agents apply the new trust list; for the host CA every server and
//!    gateway still holding a host certificate of it gets one from the
//!    signing CA.
//!
//! Revoked certificates never keep a CA needed: the KRL stops them already.
//! The KRL keeps a section for every user CA, retired ones included.

use jafari_team_ca::ssh_key::{Certificate, PublicKey};
use jafari_team_proto::CaInfo;
use jafari_team_proto::Role;
use jafari_team_proto::phase2::CaEmergencyRetired;
use serde_json::json;

use crate::audit::{self, AuditDraft};
use crate::domain::{self, HOST_CERT_TTL_SECS};
use crate::error::{ApiErr, ApiResult};
use crate::gateway::{GatewayRow, KIND_GATEWAY};
use crate::model::{CaRow, MemberRow, SpaceRow};
use crate::notify::{self, Notice, SEVERITY_CRITICAL, SEVERITY_WARNING};
use crate::records::{self, BreakGlassRow, KIND_BREAK_GLASS};
use crate::store::{StoreResult, Tx};
use crate::{AppState, ca};

/// `valid_before` of `certificate` (an OpenSSH certificate line) when `ca`
/// signed it; `None` when another CA did or it does not parse.
fn signed_by(certificate: &str, ca: &CaRow) -> Option<i64> {
    let cert = Certificate::from_openssh(certificate.trim()).ok()?;
    let key = PublicKey::from_openssh(&ca.public_key).ok()?;
    (cert.signature_key() == key.key_data())
        .then(|| i64::try_from(cert.valid_before()).unwrap_or(i64::MAX))
}

/// Enrolled gateways holding a host certificate the CA signed that is still
/// valid, with its expiry. Read from the certificate itself: the stored
/// expiry is cleared to have the gateway re-signed.
async fn gateways_signed_by(
    tx: &mut dyn Tx,
    row: &CaRow,
    now: i64,
) -> StoreResult<Vec<(GatewayRow, i64)>> {
    Ok(records::list::<GatewayRow>(tx, KIND_GATEWAY)
        .await?
        .into_iter()
        .filter(|g| g.token_hash.is_some())
        .filter_map(|g| {
            let until = signed_by(g.host_certificate.as_deref()?, row)?;
            (until > now).then_some((g, until))
        })
        .collect())
}

/// Makes every gateway holding a host certificate of `row` fetch one from
/// the signing CA with its next configuration (the Team Server signs it
/// then). Returns their names.
async fn renew_gateway_host_certs(
    tx: &mut dyn Tx,
    row: &CaRow,
    now: i64,
) -> StoreResult<Vec<String>> {
    let mut names = Vec::new();
    for (mut g, _) in gateways_signed_by(tx, row, now).await? {
        g.host_cert_expires_at = None;
        records::put(tx, KIND_GATEWAY, &g.id, &g, g.created_at).await?;
        names.push(g.name);
    }
    Ok(names)
}

/// Why a trusted-only CA is still needed, and until when at the latest.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Need {
    pub until: Option<i64>,
    pub blockers: Vec<String>,
}

pub async fn need_of(tx: &mut dyn Tx, cas: &[CaRow], row: &CaRow, now: i64) -> StoreResult<Need> {
    let mut need = Need::default();
    let first = ca::is_first(cas, row);
    if row.kind == ca::KIND_USER {
        if let Some(expiry) = tx
            .certificates_latest_expiry_for_ca(&row.id, first, now)
            .await?
            .filter(|t| *t > now)
        {
            need.until = Some(expiry);
            need.blockers.push(format!(
                "user certificates it signed (not revoked) are valid until {}",
                crate::siem::rfc3339(expiry)
            ));
        }
        for bg in records::list::<BreakGlassRow>(tx, KIND_BREAK_GLASS).await? {
            if bg.ca_id == row.id && bg.public.revoked_at.is_none() && bg.public.valid_before > now
            {
                need.until = need.until.max(Some(bg.public.valid_before));
                need.blockers.push(format!(
                    "break-glass certificate `{}` it signed is valid until {} \
                     (issue a new one and revoke it)",
                    bg.public.label,
                    crate::siem::rfc3339(bg.public.valid_before)
                ));
            }
        }
    } else {
        let successor = cas
            .iter()
            .filter(|c| c.kind == row.kind && c.created_at > row.created_at)
            .map(|c| c.created_at)
            .min()
            .unwrap_or(now);
        // A server that never comes back must not block the retirement for
        // ever: past this moment every host certificate of the old CA has
        // expired by itself.
        let latest = successor + HOST_CERT_TTL_SECS;
        let space = tx.space().await?;
        for s in tx.servers().await? {
            if s.agent_token_hash.is_none() || s.host_public_key.is_none() {
                continue;
            }
            let signed_here = match &s.ext.host_cert_ca_id {
                Some(id) => id == &row.id,
                None => first,
            };
            let expected = space.as_ref().map_or(s.config_version, |sp| {
                domain::effective_config_version(sp, &s)
            });
            let applied = s.agent_config_version.is_some_and(|v| v >= expected);
            if signed_here && s.host_cert_expires_at.is_some_and(|t| t > now) {
                need.until = need.until.max(s.host_cert_expires_at);
                need.blockers.push(format!(
                    "server `{}` has no host certificate from the new CA yet",
                    s.name
                ));
            } else if !applied && now < latest {
                need.until = need.until.max(Some(latest));
                need.blockers.push(format!(
                    "server `{}` has not applied its new host certificate yet",
                    s.name
                ));
            }
        }
        for (g, until) in gateways_signed_by(tx, row, now).await? {
            need.until = need.until.max(Some(until));
            need.blockers.push(format!(
                "gateway `{}` has no host certificate from the new CA yet",
                g.name
            ));
        }
    }
    Ok(need)
}

/// `CaInfo` of every authority, with what keeps the trusted-only ones needed.
pub async fn list(tx: &mut dyn Tx, now: i64) -> StoreResult<Vec<CaInfo>> {
    let cas = tx.cas().await?;
    let mut out = Vec::with_capacity(cas.len());
    for row in &cas {
        let mut info = ca::info(&cas, row);
        if info.state == ca::STATE_TRUST_ONLY {
            let need = need_of(tx, &cas, row, now).await?;
            info.needed_until = need.until;
            info.blockers = need.blockers;
        }
        out.push(info);
    }
    Ok(out)
}

/// Starts a rotation. `space` must be held locked; the caller saves it.
pub async fn start(
    state: &AppState,
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    kind: &str,
    actor: &MemberRow,
    now: i64,
) -> ApiResult<CaRow> {
    if !matches!(kind, ca::KIND_USER | ca::KIND_HOST) {
        return Err(ApiErr::invalid("the kind must be `user` or `host`"));
    }
    let cas = tx.cas().await?;
    let previous = ca::signing_row(&cas, kind)
        .cloned()
        .ok_or_else(|| ApiErr::internal(format!("no active {kind} CA")))?;
    if cas.iter().filter(|c| c.kind == kind && c.active).count() > 1 {
        return Err(ApiErr::conflict(
            "a rotation of this CA is still open: retire the previous CA first",
        ));
    }
    // Strictly newer than the CA it replaces, whatever the clock says.
    let created_at = now.max(previous.created_at + 1);
    // Made by the configured backend: with an HSM the new key is generated
    // in the token, whatever held the previous one.
    let fresh = state
        .signers
        .generate(&state.secrets, &cas, kind, &space.slug, created_at)?;
    tx.ca_insert(&fresh).await?;
    // Agents and clients must learn the new trust list.
    space.ca_version = domain::next_config_version(space);
    audit::append(
        tx,
        now,
        AuditDraft::server("ca.rotate.start")
            .details(json!({
                "kind": kind,
                "fingerprint": fresh.fingerprint,
                "previousFingerprint": previous.fingerprint,
                "signer": fresh.signer,
                "hsmKey": ca::signer_details(&fresh),
            }))
            .by(actor),
    )
    .await?;
    if kind == ca::KIND_HOST {
        for listed in tx.servers().await? {
            let Some(mut server) = tx.server_get(&listed.id).await? else {
                continue;
            };
            if server.host_public_key.is_some() {
                domain::issue_host_cert_for_rotation(state, tx, space, &mut server, now).await?;
                tx.server_update(&server).await?;
            }
        }
        // Gateways are signed when they fetch their configuration.
        renew_gateway_host_certs(tx, &previous, now).await?;
    }
    notify::raise(
        tx,
        now,
        Notice::new(
            "ca.rotation.started",
            SEVERITY_WARNING,
            format!("Rotation of the {kind} CA was started by {}", actor.login),
        )
        .member(&actor.id)
        .details(json!({
            "kind": kind,
            "fingerprint": fresh.fingerprint,
            "previousFingerprint": previous.fingerprint,
        })),
    )
    .await?;
    Ok(fresh)
}

/// Ends the trust in a previous CA. Refused while it is still needed.
pub async fn retire(
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    ca_id: &str,
    actor: &MemberRow,
    now: i64,
) -> ApiResult<()> {
    let cas = tx.cas().await?;
    let mut row = cas
        .iter()
        .find(|c| c.id == ca_id)
        .cloned()
        .ok_or_else(|| ApiErr::not_found("CA"))?;
    match ca::state_of(&cas, &row) {
        ca::STATE_RETIRED => return Err(ApiErr::conflict("this CA is retired already")),
        ca::STATE_SIGNING => {
            return Err(ApiErr::conflict(
                "this CA signs new certificates: start a rotation first",
            ));
        }
        _ => {}
    }
    let need = need_of(tx, &cas, &row, now).await?;
    if !need.blockers.is_empty() {
        return Err(ApiErr::conflict(format!(
            "this CA is still needed: {}",
            need.blockers.join("; ")
        )));
    }
    row.active = false;
    row.retired_at = Some(now);
    tx.ca_update(&row).await?;
    space.ca_version = domain::next_config_version(space);
    notify::clear_flag(tx, &format!("ca-retirable:{}", row.id)).await?;
    audit::append(
        tx,
        now,
        AuditDraft::server("ca.retire")
            .details(json!({"kind": row.kind, "fingerprint": row.fingerprint}))
            .by(actor),
    )
    .await?;
    notify::raise(
        tx,
        now,
        Notice::new(
            "ca.retired",
            SEVERITY_WARNING,
            format!(
                "The previous {} CA was retired by {}",
                row.kind, actor.login
            ),
        )
        .member(&actor.id)
        .details(json!({"kind": row.kind, "fingerprint": row.fingerprint})),
    )
    .await?;
    Ok(())
}

/// Checks the reason of an emergency retirement: 1–500 characters, no
/// control characters.
pub fn emergency_reason(reason: &str) -> ApiResult<String> {
    let reason = reason.trim();
    if reason.is_empty() || reason.chars().count() > 500 || reason.chars().any(char::is_control) {
        return Err(ApiErr::invalid(
            "the reason is required: at most 500 characters without control characters",
        ));
    }
    Ok(reason.to_owned())
}

/// The trust-only CA `ca_id`, named by its fingerprint too: refused for a
/// signing or retired one, or when the fingerprint is another CA's.
pub async fn emergency_target(tx: &mut dyn Tx, ca_id: &str, fingerprint: &str) -> ApiResult<CaRow> {
    let cas = tx.cas().await?;
    let row = cas
        .iter()
        .find(|c| c.id == ca_id)
        .cloned()
        .ok_or_else(|| ApiErr::not_found("CA"))?;
    if row.fingerprint != fingerprint.trim() {
        return Err(ApiErr::invalid(
            "the fingerprint does not name this CA: check which CA you are retiring",
        ));
    }
    match ca::state_of(&cas, &row) {
        ca::STATE_RETIRED => Err(ApiErr::conflict("this CA is retired already")),
        ca::STATE_SIGNING => Err(ApiErr::conflict(
            "this CA signs new certificates: start a rotation first, then retire it",
        )),
        _ => Ok(row),
    }
}

/// Emergency retirement (D-46): ends the trust in a previous CA at once,
/// even while certificates it signed are still valid. `space` must be held
/// locked; the caller saves it. `actor` must still be the owner (an
/// approved four-eyes proposal is applied in its author's name).
#[allow(clippy::too_many_arguments)]
pub async fn retire_emergency(
    state: &AppState,
    tx: &mut dyn Tx,
    space: &mut SpaceRow,
    ca_id: &str,
    fingerprint: &str,
    reason: &str,
    actor: &MemberRow,
    now: i64,
) -> ApiResult<CaEmergencyRetired> {
    if actor.role != Role::Owner || !actor.active {
        return Err(ApiErr::conflict(
            "only the owner retires a CA in an emergency, and the author is no longer the owner",
        ));
    }
    let reason = emergency_reason(reason)?;
    let mut row = emergency_target(tx, ca_id, fingerprint).await?;
    let cas = tx.cas().await?;
    let overridden = need_of(tx, &cas, &row, now).await?.blockers;
    let signing = ca::signing_row(&cas, &row.kind)
        .cloned()
        .ok_or_else(|| ApiErr::internal(format!("no active {} CA", row.kind)))?;

    row.active = false;
    row.retired_at = Some(now);
    tx.ca_update(&row).await?;
    // Agents, gateways and clients must learn the new trust list now.
    space.ca_version = domain::next_config_version(space);

    let mut resigned = Vec::new();
    let mut manual_servers = Vec::new();
    for listed in tx.servers().await? {
        if listed.host_public_key.is_none() {
            continue;
        }
        // Prepared by hand: its files are on the server, only a new
        // preparation replaces them.
        if listed.agent_token_hash.is_none() {
            manual_servers.push(listed.name.clone());
        }
        if row.kind != ca::KIND_HOST || listed.ext.host_cert_ca_id.as_deref() == Some(&signing.id) {
            continue;
        }
        let Some(mut server) = tx.server_get(&listed.id).await? else {
            continue;
        };
        domain::issue_host_cert_for_rotation(state, tx, space, &mut server, now).await?;
        tx.server_update(&server).await?;
        resigned.push(server.name);
    }
    if row.kind == ca::KIND_HOST {
        resigned.extend(renew_gateway_host_certs(tx, &row, now).await?);
    }

    notify::clear_flag(tx, &format!("ca-retirable:{}", row.id)).await?;
    let details = json!({
        "kind": row.kind,
        "caId": row.id,
        "fingerprint": row.fingerprint,
        "signingFingerprint": signing.fingerprint,
        "reason": reason,
        "overridden": overridden,
        "manualServers": manual_servers,
        "resigned": resigned,
    });
    let record = audit::append(
        tx,
        now,
        AuditDraft::server("ca.retire.emergency")
            .details(details.clone())
            .by(actor),
    )
    .await?;
    notify::raise(
        tx,
        now,
        Notice::new(
            "ca.retired.emergency",
            SEVERITY_CRITICAL,
            format!(
                "The previous {} CA was retired in an emergency by {}: {}",
                row.kind, actor.login, reason
            ),
        )
        .member(&actor.id)
        .details(details)
        .audit(&record),
    )
    .await?;
    Ok(CaEmergencyRetired {
        cas: list(tx, now).await?,
        overridden,
        manual_servers,
        resigned,
    })
}
