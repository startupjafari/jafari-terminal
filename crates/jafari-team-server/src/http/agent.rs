//! API of `jafari-team-agent` on target servers (TD-012). An agent only ever
//! pulls: its token is bound to one server, it cannot issue certificates and
//! it does not choose the names in its host certificate (threat T11).

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use jafari_team_proto::phase2::BREAK_GLASS_PRINCIPAL;
use jafari_team_proto::{
    AgentBundle, AgentEnrollRequest, AgentEnrollResponse, AgentReport, OsUser,
};
use serde::Deserialize;
use serde_json::json;

use super::{AgentAuth, Body, ClientIp, Qs};
use crate::audit::{self, AuditDraft, SOURCE_AGENT};
use crate::domain::{self, AGENT_PREFIX, ENROLL_PREFIX, HOST_CERT_RENEW_BEFORE_SECS};
use crate::error::{ApiErr, ApiResult};
use crate::model::ServerRow;
use crate::notify::{self, Notice, SEVERITY_CRITICAL, SEVERITY_WARNING};
use crate::records::{self, BreakGlassRow, KIND_BREAK_GLASS};
use crate::store::Tx;
use crate::{AppState, ca, crypto};

const MAX_EVENTS_PER_REPORT: usize = 2000;
/// Largest step forward an agent's event numbering may take in one report
/// when the number is also ahead of the clock (see
/// [`EVENT_SEQ_CLOCK_SLACK_MS`]).
/// A number beyond it (a corrupted queue, a hostile agent) is recorded but
/// not adopted: adopting it would make every later, honestly numbered event
/// look like a repeat and silence the server's access trail.
const MAX_EVENT_SEQ_JUMP: i64 = 1_000_000;
/// The agent starts every new queue at its clock in Unix milliseconds
/// (`jafari-team-agent`, `spool.rs`), so an honest number never runs ahead of
/// the server's clock by more than clock skew plus the events of the queue.
/// A number at most this far ahead of the server's clock is plausible: as a
/// first number, and as a step forward of any size (a new queue after a
/// reinstall).
const EVENT_SEQ_CLOCK_SLACK_MS: i64 = 24 * 60 * 60 * 1000;
/// A report this far behind the recorded number is not a repeat of a recent
/// one: the agent's queue was reset, and its numbering starts over.
const MAX_EVENT_SEQ_REPLAY: i64 = 100_000;
/// Audit kind of an accepted login with a break-glass certificate.
pub const KIND_BREAK_GLASS_USED: &str = "breakglass.used";

/// What the agent writes as `AuthorizedPrincipalsFile` content: the catalog's
/// OS users, plus the emergency principal for the users the server entry
/// enables it for (TD-014).
pub fn bundle_os_users(server: &ServerRow) -> Vec<OsUser> {
    let mut users = server.os_users.clone();
    for name in &server.ext.break_glass_users {
        match users.iter_mut().find(|u| &u.user == name) {
            Some(u) => {
                if !u.principals.iter().any(|p| p == BREAK_GLASS_PRINCIPAL) {
                    u.principals.push(BREAK_GLASS_PRINCIPAL.to_owned());
                }
            }
            None => users.push(OsUser {
                user: name.clone(),
                principals: vec![BREAK_GLASS_PRINCIPAL.to_owned()],
            }),
        }
    }
    users
}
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

/// The text with every run of digits replaced: two reports of the same
/// trouble that differ in a counter or an age compare equal.
fn same_but_numbers(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_digits = false;
    for c in text.chars() {
        if c.is_ascii_digit() {
            if !in_digits {
                out.push('#');
            }
            in_digits = true;
        } else {
            in_digits = false;
            out.push(c);
        }
    }
    out
}

async fn break_glass_by_serial(
    tx: &mut dyn Tx,
    serial: u64,
    key_id: &str,
) -> ApiResult<Option<BreakGlassRow>> {
    let found = records::list::<BreakGlassRow>(tx, KIND_BREAK_GLASS)
        .await?
        .into_iter()
        .find(|b| b.public.serial == serial && b.public.key_id == key_id);
    Ok(match found {
        // Again under the row lock: `last_used_at` is written back.
        Some(b) => records::get(tx, KIND_BREAK_GLASS, &b.public.id).await?,
        None => None,
    })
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
    let os_users = crate::gateway::bundle_os_users(tx.as_mut(), &server).await?;
    tx.commit().await?;
    Ok(Json(AgentBundle {
        config_version,
        user_cas: ca::public_keys(&cas, ca::KIND_USER),
        os_users,
        host_certificate: server.host_certificate,
        krl_version,
        krl: ca::krl_base64(&krl),
        poll_interval_secs: state.config.agent_poll_interval_secs,
        enforce_certificates_only: server.ext.enforce_certificates_only,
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
    // What the numbering of this report means for the recorded position.
    let first = seq_of(0).filter(|_| !report.events.is_empty());
    let last = report.events.len().checked_sub(1).and_then(seq_of);
    let mut skip_repeats = true;
    let mut numbering_problem: Option<(&str, i64)> = None;
    let plausible_until = now
        .saturating_mul(1000)
        .saturating_add(EVENT_SEQ_CLOCK_SLACK_MS);
    match (first, last, already) {
        (Some(first), Some(last), Some(seen)) => {
            if first > seen.saturating_add(MAX_EVENT_SEQ_JUMP) && last > plausible_until {
                // Absurd jump forward: keep our position.
                numbering_problem = Some(("agent.sequence_jump", first));
                skip_repeats = false;
            } else if last < seen.saturating_sub(MAX_EVENT_SEQ_REPLAY) {
                // Far behind: the agent started over.
                numbering_problem = Some(("agent.sequence_reset", first));
                skip_repeats = false;
                server.agent_event_seq = Some(last);
            } else {
                server.agent_event_seq = Some(seen.max(last));
            }
        }
        (Some(first), Some(last), None) => {
            if last > plausible_until {
                numbering_problem = Some(("agent.sequence_jump", first));
            } else {
                server.agent_event_seq = Some(last);
            }
        }
        // A number that does not fit: the events are recorded, the position
        // stays where it was.
        _ if report.first_seq.is_some() && !report.events.is_empty() => {
            numbering_problem = Some(("agent.sequence_jump", i64::MAX));
            skip_repeats = false;
        }
        _ => {}
    }
    tx.server_update(&server).await?;
    if let Some((kind, first)) = numbering_problem {
        let details = json!({
            "firstSeq": report.first_seq,
            "recordedSeq": already,
            "events": report.events.len(),
            "first": first,
        });
        let record = audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server(kind)
                .target_server(&server)
                .details(details.clone()),
        )
        .await?;
        notify::raise(
            tx.as_mut(),
            now,
            Notice::new(
                "agent.error",
                SEVERITY_WARNING,
                format!(
                    "Server {}: the agent's event numbering is out of order",
                    server.name
                ),
            )
            .server(&server)
            .details(details)
            .audit(&record),
        )
        .await?;
    }

    // A server that stops applying bundles keeps stale access rules (T10):
    // worth a record when it starts, not on every report. The same finding
    // with other numbers in it ("… last confirmed 240 s ago") is a repeat.
    if !server.agent_error.is_empty()
        && same_but_numbers(&server.agent_error) != same_but_numbers(&previous_error)
    {
        let record = audit::append(
            tx.as_mut(),
            now,
            AuditDraft::new(SOURCE_AGENT, "agent.error")
                .target_server(&server)
                .details(json!({"error": server.agent_error, "sshdOk": report.sshd_ok})),
        )
        .await?;
        notify::raise(
            tx.as_mut(),
            now,
            Notice::new(
                "agent.error",
                SEVERITY_WARNING,
                format!("Server {}: the agent reports an error", server.name),
            )
            .server(&server)
            .details(json!({"error": server.agent_error, "sshdOk": report.sshd_ok}))
            .audit(&record),
        )
        .await?;
    }
    let mut bypass_notified = false;
    let mut revoked_active_notified = false;
    for (index, ev) in report.events.iter().enumerate() {
        if skip_repeats
            && let (Some(seq), Some(seen)) = (seq_of(index), already)
            && seq <= seen
        {
            continue;
        }
        // The agent's word on certificates-only enforcement: kept as the
        // server's state, recorded when it changes.
        if ev.kind == "enforcement" {
            let said = clip(&ev.reason, 500);
            if said != server.ext.enforcement {
                let record = audit::append(
                    tx.as_mut(),
                    now,
                    AuditDraft::new(SOURCE_AGENT, "agent.enforcement")
                        .target_server(&server)
                        .details(json!({
                            "reportedAt": ev.at,
                            "state": said,
                            "previous": server.ext.enforcement,
                            "wanted": server.ext.enforce_certificates_only,
                        })),
                )
                .await?;
                if said.starts_with("not in effect") {
                    notify::raise(
                        tx.as_mut(),
                        now,
                        Notice::new(
                            "agent.enforcement",
                            SEVERITY_CRITICAL,
                            format!("Server {}: certificates-only is NOT in effect", server.name),
                        )
                        .server(&server)
                        .details(json!({"state": said}))
                        .audit(&record),
                    )
                    .await?;
                }
                server.ext.enforcement = said;
            }
            server.ext.enforcement_at = Some(now);
            tx.server_update(&server).await?;
            continue;
        }
        let audit_kind = match ev.kind.as_str() {
            "accepted" | "rejected" | "closed" | "terminated" => format!("sshd.{}", ev.kind),
            "revoked-active" => "sshd.revoked_active".to_owned(),
            _ => continue,
        };
        // A line the agent could not tie to a real sshd process: kept, but
        // it proves nothing about who logged in.
        let unverified = ev.reason.contains("unverified log line");
        // Attribute the event to a member only through a certificate this
        // server issued: the serial and the key id must agree.
        let cert = match ev.serial.and_then(|s| i64::try_from(s).ok()) {
            Some(serial) => tx
                .certificate_get(serial)
                .await?
                .filter(|c| c.key_id == ev.key_id),
            None => None,
        };
        // An emergency certificate (TD-014) is no member's: it is known by
        // its serial and key id, and its use is never routine.
        if cert.is_none()
            && ev.kind == "accepted"
            && let Some(serial) = ev.serial
            && let Some(mut bg) = break_glass_by_serial(tx.as_mut(), serial, &ev.key_id).await?
        {
            if !unverified {
                bg.public.last_used_at = Some(now);
                records::put(
                    tx.as_mut(),
                    KIND_BREAK_GLASS,
                    &bg.public.id,
                    &bg,
                    bg.public.issued_at,
                )
                .await?;
            }
            let details = json!({
                "reportedAt": ev.at,
                "osUser": clip(&ev.os_user, 64),
                "keyId": bg.public.key_id,
                "serial": serial,
                "label": bg.public.label,
                "sourceIp": clip(&ev.source_ip, 64),
                "revoked": bg.public.revoked_at.is_some(),
                "unverified": unverified,
            });
            let record = audit::append(
                tx.as_mut(),
                now,
                AuditDraft::new(SOURCE_AGENT, KIND_BREAK_GLASS_USED)
                    .target_server(&server)
                    .details(details.clone()),
            )
            .await?;
            notify::raise(
                tx.as_mut(),
                now,
                Notice::new(
                    "breakglass.used",
                    SEVERITY_CRITICAL,
                    format!(
                        "BREAK-GLASS certificate `{}` was used on server {}",
                        bg.public.label, server.name
                    ),
                )
                .server(&server)
                .details(details)
                .audit(&record),
            )
            .await?;
            continue;
        }
        // sshd let somebody in without a certificate of this space (a
        // password, a key in authorized_keys, another CA): access that went
        // around the team gets a kind of its own, so it can be found.
        let kind = if ev.kind == "accepted" && cert.is_none() {
            KIND_SSHD_BYPASS.to_owned()
        } else {
            audit_kind
        };
        // A revoked credential still has a live session the agent could not
        // end: somebody has to look. One notification per report.
        if ev.kind == "revoked-active" && !revoked_active_notified {
            revoked_active_notified = true;
            notify::raise(
                tx.as_mut(),
                now,
                Notice::new(
                    "sshd.revoked_active",
                    SEVERITY_CRITICAL,
                    format!(
                        "Server {}: a session of a REVOKED credential is still open",
                        server.name
                    ),
                )
                .server(&server)
                .details(json!({
                    "osUser": clip(&ev.os_user, 64),
                    "keyId": clip(&ev.key_id, 256),
                    "serial": ev.serial,
                    "sourceIp": clip(&ev.source_ip, 64),
                    "reason": clip(&ev.reason, 256),
                })),
            )
            .await?;
        }
        // One notification per report: a burst of such logins is one finding.
        if kind == KIND_SSHD_BYPASS && !bypass_notified {
            bypass_notified = true;
            notify::raise(
                tx.as_mut(),
                now,
                Notice::new(
                    "sshd.bypass",
                    SEVERITY_WARNING,
                    format!(
                        "Server {}: a login without a team certificate was accepted",
                        server.name
                    ),
                )
                .server(&server)
                .details(json!({
                    "osUser": clip(&ev.os_user, 64),
                    "sourceIp": clip(&ev.source_ip, 64),
                    "reason": clip(&ev.reason, 256),
                })),
            )
            .await?;
        }
        let mut draft = AuditDraft::new(SOURCE_AGENT, kind)
            .target_server(&server)
            .details(json!({
                "reportedAt": ev.at,
                "osUser": clip(&ev.os_user, 64),
                "keyId": clip(&ev.key_id, 256),
                "serial": ev.serial,
                "sourceIp": clip(&ev.source_ip, 64),
                "reason": clip(&ev.reason, 256),
                "unverified": unverified,
            }));
        if let Some(cert) = cert {
            if unverified {
                // Named, not attributed: anybody who can write to the log
                // file could have produced this line.
                if let serde_json::Value::Object(map) = &mut draft.details {
                    map.insert("claimedMemberId".into(), json!(cert.member_id));
                    map.insert("claimedDeviceId".into(), json!(cert.device_id));
                }
            } else {
                draft = draft.device(&cert.device_id);
                if let Some(member) = tx.member_get(&cert.member_id).await? {
                    draft = draft.member(&member);
                }
            }
        } else if matches!(
            ev.kind.as_str(),
            "rejected" | "terminated" | "revoked-active"
        ) && let Some(fingerprint) = key_fingerprint(&ev.reason)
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
