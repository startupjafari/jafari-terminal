//! API of `jafari-team-agent` on target servers (TD-012). An agent only ever
//! pulls: its token is bound to one server, it cannot issue certificates and
//! it does not choose the names in its host certificate (threat T11).

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use jafari_team_proto::{AgentBundle, AgentEnrollRequest, AgentEnrollResponse, AgentReport};
use serde::Deserialize;
use serde_json::json;

use super::{AgentAuth, Body, ClientIp, Qs};
use crate::audit::{self, AuditDraft, SOURCE_AGENT};
use crate::domain::{self, AGENT_PREFIX, ENROLL_PREFIX, HOST_CERT_RENEW_BEFORE_SECS};
use crate::error::{ApiErr, ApiResult};
use crate::model::ServerRow;
use crate::store::Tx;
use crate::{AppState, ca, crypto};

const MAX_EVENTS_PER_REPORT: usize = 2000;
/// Audit kind of a login sshd accepted without a certificate of this space.
pub const KIND_SSHD_BYPASS: &str = "sshd.accepted.bypass";

fn clip(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

/// The `SHA256:…` key fingerprint in sshd's reason for a refusal
/// (`revoked: ED25519-CERT SHA256:… `), if there is one.
fn key_fingerprint(reason: &str) -> Option<&str> {
    reason.split_whitespace().find(|word| {
        word.strip_prefix("SHA256:").is_some_and(|b64| {
            b64.len() == 43
                && b64
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/'))
        })
    })
}

/// `POST /api/v1/agent/enroll`: trades the one-time token for the agent's own
/// token and registers the server's host key.
pub async fn enroll(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    Body(req): Body<AgentEnrollRequest>,
) -> ApiResult<Json<AgentEnrollResponse>> {
    if !req.token.starts_with(ENROLL_PREFIX) {
        return Err(ApiErr::unauthorized());
    }
    let (_, host_key, fingerprint) = ca::parse_ed25519(&req.host_public_key)
        .map_err(|e| ApiErr::invalid(format!("host key: {e}")))?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let Some(token) = tx
        .enroll_token_take(&crypto::token_hash(&req.token), now)
        .await?
    else {
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("agent.enroll.failed")
                .details(json!({"ip": ip, "hostname": clip(&req.hostname, 253)})),
        )
        .await?;
        tx.commit().await?;
        return Err(ApiErr::unauthorized());
    };
    let mut server = tx
        .server_get(&token.server_id)
        .await?
        .ok_or_else(|| ApiErr::not_found("server"))?;

    let agent_token = crypto::random_token(AGENT_PREFIX)?;
    // Enrolling again replaces the previous agent's token.
    let re_enrolment = server.agent_token_hash.is_some();
    server.agent_token_hash = Some(crypto::token_hash(&agent_token));
    server.host_public_key = Some(host_key);
    server.sshd_version = Some(clip(&req.sshd_version, 128));
    server.agent_version = Some(clip(&req.agent_version, 64));
    server.agent_last_seen_at = Some(now);
    server.agent_error = String::new();
    // A new agent numbers its events from wherever its own queue starts.
    server.agent_event_seq = None;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("agent.enroll")
            .target_server(&server)
            .details(json!({
                "ip": ip,
                "hostname": clip(&req.hostname, 253),
                "hostKey": fingerprint,
                "sshdVersion": server.sshd_version,
                "agentVersion": server.agent_version,
                "reEnrolment": re_enrolment,
            })),
    )
    .await?;
    domain::issue_host_cert(&state, tx.as_mut(), &mut space, &mut server, now).await?;
    tx.server_update(&server).await?;
    tx.space_update(&space).await?;
    tx.commit().await?;
    Ok(Json(AgentEnrollResponse {
        server_id: server.id,
        agent_token,
    }))
}

async fn agent_server(tx: &mut dyn Tx, auth: &AgentAuth) -> ApiResult<ServerRow> {
    tx.server_by_agent_token_hash(&auth.token_hash)
        .await?
        .filter(|s| s.id == auth.server_id)
        .ok_or_else(ApiErr::unauthorized)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleQuery {
    config_version: Option<u64>,
    krl_version: Option<u64>,
}

/// `GET /api/v1/agent/bundle?configVersion=&krlVersion=`: 304 when the agent
/// has both versions, the full bundle otherwise.
pub async fn bundle(
    State(state): State<AppState>,
    auth: AgentAuth,
    Qs(q): Qs<BundleQuery>,
) -> ApiResult<Response> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space(tx.as_mut()).await?;
    let mut server = agent_server(tx.as_mut(), &auth).await?;

    let renewal_due = server.host_public_key.is_some()
        && server
            .host_cert_expires_at
            .is_none_or(|t| t - now < HOST_CERT_RENEW_BEFORE_SECS);
    if renewal_due {
        // Serials come from the space row: retake everything in lock order.
        drop(tx);
        tx = state.store.begin().await?;
        space = domain::space_locked(tx.as_mut()).await?;
        server = agent_server(tx.as_mut(), &auth).await?;
        domain::issue_host_cert(&state, tx.as_mut(), &mut space, &mut server, now).await?;
        tx.space_update(&space).await?;
    }
    server.agent_last_seen_at = Some(now);
    tx.server_update(&server).await?;

    let config_version = domain::effective_config_version(&space, &server) as u64;
    let krl_version = space.krl_version as u64;
    if q.config_version == Some(config_version) && q.krl_version == Some(krl_version) {
        tx.commit().await?;
        return Ok(StatusCode::NOT_MODIFIED.into_response());
    }
    let cas = tx.cas().await?;
    let krl = ca::build_krl(tx.as_mut(), &space, &cas, now).await?;
    tx.commit().await?;
    Ok(Json(AgentBundle {
        config_version,
        user_cas: ca::public_keys(&cas, ca::KIND_USER),
        os_users: server.os_users,
        host_certificate: server.host_certificate,
        krl_version,
        krl: ca::krl_base64(&krl),
        poll_interval_secs: state.config.agent_poll_interval_secs,
    })
    .into_response())
}

/// `POST /api/v1/agent/events`: sshd's own account of who logged in, the
/// authoritative access trail (source `agent`), plus the agent's state.
pub async fn events(
    State(state): State<AppState>,
    auth: AgentAuth,
    Body(report): Body<AgentReport>,
) -> ApiResult<StatusCode> {
    if report.events.len() > MAX_EVENTS_PER_REPORT {
        return Err(ApiErr::invalid("too many events in one report"));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut server = agent_server(tx.as_mut(), &auth).await?;
    let previous_error = std::mem::take(&mut server.agent_error);
    server.agent_last_seen_at = Some(now);
    server.agent_config_version = i64::try_from(report.config_version).ok();
    server.agent_krl_version = i64::try_from(report.krl_version).ok();
    server.sshd_ok = Some(report.sshd_ok);
    server.sshd_version = Some(clip(&report.sshd_version, 128));
    server.agent_version = Some(clip(&report.agent_version, 64));
    server.agent_error = clip(&report.error, 1000);
    // Delivery is at-least-once: skip the events of a report (or of the
    // start of one) that was already recorded.
    let already = server.agent_event_seq;
    let seq_of = |index: usize| -> Option<i64> {
        let first = i64::try_from(report.first_seq?).ok()?;
        first.checked_add(i64::try_from(index).ok()?)
    };
    if let Some(last) = report.events.len().checked_sub(1).and_then(seq_of) {
        server.agent_event_seq = Some(already.map_or(last, |seen| seen.max(last)));
    }
    tx.server_update(&server).await?;

    // A server that stops applying bundles keeps stale access rules (T10):
    // worth a record when it starts, not on every report.
    if !server.agent_error.is_empty() && server.agent_error != previous_error {
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::new(SOURCE_AGENT, "agent.error")
                .target_server(&server)
                .details(json!({"error": server.agent_error, "sshdOk": report.sshd_ok})),
        )
        .await?;
    }
    for (index, ev) in report.events.iter().enumerate() {
        if let (Some(seq), Some(seen)) = (seq_of(index), already)
            && seq <= seen
        {
            continue;
        }
        if !matches!(ev.kind.as_str(), "accepted" | "rejected" | "closed") {
            continue;
        }
        // Attribute the event to a member only through a certificate this
        // server issued: the serial and the key id must agree.
        let cert = match ev.serial.and_then(|s| i64::try_from(s).ok()) {
            Some(serial) => tx
                .certificate_get(serial)
                .await?
                .filter(|c| c.key_id == ev.key_id),
            None => None,
        };
        // sshd let somebody in without a certificate of this space (a
        // password, a key in authorized_keys, another CA): access that went
        // around the team gets a kind of its own, so it can be found.
        let kind = if ev.kind == "accepted" && cert.is_none() {
            KIND_SSHD_BYPASS.to_owned()
        } else {
            format!("sshd.{}", ev.kind)
        };
        let mut draft = AuditDraft::new(SOURCE_AGENT, kind)
            .target_server(&server)
            .details(json!({
                "reportedAt": ev.at,
                "osUser": clip(&ev.os_user, 64),
                "keyId": clip(&ev.key_id, 256),
                "serial": ev.serial,
                "sourceIp": clip(&ev.source_ip, 64),
                "reason": clip(&ev.reason, 256),
            }));
        if let Some(cert) = cert {
            draft = draft.device(&cert.device_id);
            if let Some(member) = tx.member_get(&cert.member_id).await? {
                draft = draft.member(&member);
            }
        } else if ev.kind == "rejected"
            && let Some(fingerprint) = key_fingerprint(&ev.reason)
            && let Some(device) = tx.device_by_fingerprint(fingerprint).await?
        {
            // sshd names a revoked certificate by the fingerprint of its key
            // only (no key id, no serial): that is a device key of ours.
            // Whoever holds the public certificate can cause this line, so
            // it says "this device's key was presented", nothing more.
            draft = draft.device(&device.id);
            if let Some(member) = tx.member_get(&device.member_id).await? {
                draft = draft.member(&member);
            }
        }
        audit::append(tx.as_mut(), now, draft).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
