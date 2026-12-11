//! "Управление командой": a signed-in Terminal opens the web admin in the
//! system browser, already signed in (TD-029, `jafari_team_proto::handoff`).
//!
//! The Terminal session mints a one-time ticket (random, 256 bits, stored
//! only as a hash, [`TICKET_TTL_SECS`] seconds, bound to the session that
//! asked for it). The browser redeems it once with a top-level `GET`; the
//! server then creates a **separate** web session, which
//! * can neither approve pending Terminal logins nor mint tickets in turn
//!   (`domain::HANDOFF_CLIENT`), so a stolen Terminal token cannot renew
//!   itself through the browser;
//! * is bound to the same device as the Terminal session, so disabling or
//!   revoking that device (a lost laptop) ends the browser session as well.
//!
//! The ticket never reaches a log: the access log records route templates
//! only, and nothing here prints the query.

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use jafari_team_proto::Role;
use jafari_team_proto::handoff::{HandoffTicket, TICKET_PARAM, TICKET_TTL_SECS, routes as h};
use jafari_team_proto::routes;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::auth::{IP_WINDOW_SECS, throttle_check, window_hit};
use super::{Auth, ClientIp, session_cookie};
use crate::audit::{self, AuditDraft};
use crate::domain::{self, HANDOFF_CLIENT, HANDOFF_PREFIX, WEB_CLIENT};
use crate::error::{ApiErr, ApiResult};
use crate::records::{self, KIND_HANDOFF};
use crate::store::Tx;
use crate::{AppState, crypto};

/// Tickets one member may mint per window (`IP_WINDOW_SECS`).
const MINTS_PER_WINDOW: i64 = 20;
/// Redeem attempts one address may make per window.
const REDEEMS_PER_WINDOW: i64 = 30;
/// Unredeemed tickets one session may hold at once; the oldest go first.
const OPEN_TICKETS_PER_SESSION: usize = 3;

/// A ticket at rest. The record id is the hash of the ticket.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct TicketRow {
    id: String,
    session_id: String,
    /// Looks the minting session up again at redemption.
    session_token_hash: String,
    member_id: String,
    device_id: Option<String>,
    created_at: i64,
    expires_at: i64,
}

/// Roles that may enter the web admin.
fn console_role(role: Role) -> bool {
    matches!(role, Role::Owner | Role::Admin | Role::Auditor)
}

/// Drops expired tickets, and the oldest of this session's beyond the
/// limit. Lists stay tiny: a ticket lives half a minute.
async fn prune(tx: &mut dyn Tx, session_id: &str, now: i64) -> ApiResult<()> {
    let mut rows: Vec<TicketRow> = records::list(tx, KIND_HANDOFF).await?;
    rows.sort_by_key(|r| std::cmp::Reverse(r.created_at));
    let mut kept = 0usize;
    for r in rows {
        let mine = r.session_id == session_id;
        if mine && r.expires_at > now {
            kept += 1;
        }
        if r.expires_at <= now || (mine && kept >= OPEN_TICKETS_PER_SESSION) {
            tx.record_delete(KIND_HANDOFF, &r.id).await?;
        }
    }
    Ok(())
}

/// `POST /api/v1/auth/handoff` (bearer session of a Terminal/CLI).
pub async fn mint(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<HandoffTicket>> {
    // A browser session, or a session that is itself a hand-off, never
    // mints: only the app's own bearer session does.
    if auth.via_cookie || auth.session.client == WEB_CLIENT || auth.session.client == HANDOFF_CLIENT
    {
        return Err(ApiErr::forbidden(
            "a hand-off ticket is issued to the app's own session only",
        ));
    }
    if !console_role(auth.member.role) {
        return Err(ApiErr::forbidden(
            "the team console is for owners, administrators and auditors",
        ));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    if space.ext.admin_handoff_disabled {
        return Err(ApiErr::handoff_disabled());
    }
    let rate_key = format!("handoff:member:{}", auth.member.id);
    throttle_check(tx.as_mut(), &rate_key, now).await?;
    window_hit(
        tx.as_mut(),
        &rate_key,
        now,
        MINTS_PER_WINDOW - 1,
        IP_WINDOW_SECS,
    )
    .await?;
    prune(tx.as_mut(), &auth.session.id, now).await?;

    let ticket = crypto::random_token(HANDOFF_PREFIX)?;
    let row = TicketRow {
        id: crypto::token_hash(&ticket),
        session_id: auth.session.id.clone(),
        session_token_hash: auth.session.token_hash.clone(),
        member_id: auth.member.id.clone(),
        device_id: auth.session.device_id.clone(),
        created_at: now,
        expires_at: now + i64::from(TICKET_TTL_SECS),
    };
    records::put(tx.as_mut(), KIND_HANDOFF, &row.id, &row, now).await?;
    let mut draft = AuditDraft::server("session.handoff")
        .member(&auth.member)
        .details(json!({
            "sessionId": auth.session.id,
            "expiresAt": row.expires_at,
        }));
    if let Some(device) = &row.device_id {
        draft = draft.device(device);
    }
    audit::append(tx.as_mut(), now, draft).await?;
    tx.commit().await?;

    let query: String = url::form_urlencoded::Serializer::new(String::new())
        .append_pair(TICKET_PARAM, &ticket)
        .finish();
    Ok(Json(HandoffTicket {
        url: format!("{}{}?{query}", state.config.public_url, h::HANDOFF_REDEEM),
        expires_in_secs: TICKET_TTL_SECS,
    }))
}

/// Where the browser goes: the console when it is served here, otherwise
/// the server's own sign-in page.
fn landing(state: &AppState) -> &'static str {
    if state.config.admin_dir.is_some() {
        "/"
    } else {
        routes::LOGIN_PAGE
    }
}

fn redirect(state: &AppState, cookie: Option<HeaderValue>) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::LOCATION, HeaderValue::from_static(landing(state)));
    // Set on every API answer by the common layer too; said here as well so
    // this answer stays uncacheable and referrer-free whatever changes there.
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if let Some(c) = cookie {
        headers.insert(header::SET_COOKIE, c);
    }
    (StatusCode::SEE_OTHER, headers).into_response()
}

/// The ticket from the raw query (read by hand: the extractor's rejection
/// would answer JSON to a browser).
fn ticket_of(query: Option<&str>) -> Option<String> {
    url::form_urlencoded::parse(query?.as_bytes())
        .find(|(k, _)| k == TICKET_PARAM)
        .map(|(_, v)| v.into_owned())
        .filter(|t| t.starts_with(HANDOFF_PREFIX) && t.len() <= 128)
}

/// Why a ticket was not honoured (audit `details.reason`).
enum Refusal {
    Unknown,
    Expired,
    SessionEnded,
    Role,
    Disabled,
}

impl Refusal {
    fn reason(&self) -> &'static str {
        match self {
            Self::Unknown => "unknown_or_used",
            Self::Expired => "expired",
            Self::SessionEnded => "session_ended",
            Self::Role => "role",
            Self::Disabled => "handoff_disabled",
        }
    }
}

/// `GET /auth/handoff?ticket=…` (top-level navigation of the browser).
pub async fn redeem(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    uri: axum::http::Uri,
) -> ApiResult<Response> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let rate_key = format!("handoff:ip:{ip}");
    throttle_check(tx.as_mut(), &rate_key, now).await?;
    window_hit(
        tx.as_mut(),
        &rate_key,
        now,
        REDEEMS_PER_WINDOW - 1,
        IP_WINDOW_SECS,
    )
    .await?;

    let ticket = ticket_of(uri.query());
    let row: Option<TicketRow> = match &ticket {
        Some(t) => records::get(tx.as_mut(), KIND_HANDOFF, &crypto::token_hash(t)).await?,
        None => None,
    };
    // Used at most once, whatever comes next: it is gone before any check.
    if let Some(r) = &row {
        tx.record_delete(KIND_HANDOFF, &r.id).await?;
    }
    let space = domain::space(tx.as_mut()).await?;
    let mut member = None;
    let outcome: Result<_, Refusal> = async {
        let row = row.as_ref().ok_or(Refusal::Unknown)?;
        if row.expires_at <= now {
            return Err(Refusal::Expired);
        }
        let session = tx
            .session_by_token_hash(&row.session_token_hash)
            .await
            .ok()
            .flatten()
            .filter(|s| s.id == row.session_id && s.revoked_at.is_none() && s.expires_at > now)
            .ok_or(Refusal::SessionEnded)?;
        let m = tx
            .member_get(&row.member_id)
            .await
            .ok()
            .flatten()
            .filter(|m| m.active && m.id == session.member_id)
            .ok_or(Refusal::SessionEnded)?;
        member = Some(m.clone());
        if space.ext.admin_handoff_disabled {
            return Err(Refusal::Disabled);
        }
        if !console_role(m.role) {
            return Err(Refusal::Role);
        }
        Ok((m, session))
    }
    .await;

    match outcome {
        Ok((m, from)) => {
            let session =
                domain::create_session(tx.as_mut(), &space, &m.id, HANDOFF_CLIENT, now).await?;
            if let Some(device) = &from.device_id {
                // The browser session goes when that device does.
                tx.session_bind_device(&session.id, device).await?;
            }
            let mut draft = AuditDraft::server("member.login")
                .member(&m)
                .details(json!({
                    "method": "handoff",
                    "ip": ip,
                    "client": HANDOFF_CLIENT,
                    "sessionId": session.id,
                    "fromSessionId": from.id,
                    "fromClient": from.client,
                    "deviceId": from.device_id,
                }));
            if let Some(device) = &from.device_id {
                draft = draft.device(device);
            }
            audit::append(tx.as_mut(), now, draft).await?;
            tx.commit().await?;
            Ok(redirect(
                &state,
                Some(session_cookie(
                    &state,
                    &session.token,
                    space.session_ttl_secs,
                )),
            ))
        }
        Err(refusal) => {
            let mut draft = AuditDraft::server("member.login.failed").details(json!({
                "method": "handoff",
                "reason": refusal.reason(),
                "ip": ip,
                "fromSessionId": row.as_ref().map(|r| r.session_id.clone()),
            }));
            if let Some(m) = &member {
                draft = draft.member(m);
            }
            if let Some(device) = row.as_ref().and_then(|r| r.device_id.as_deref()) {
                draft = draft.device(device);
            }
            audit::append(tx.as_mut(), now, draft).await?;
            tx.commit().await?;
            Ok(redirect(&state, None))
        }
    }
}
