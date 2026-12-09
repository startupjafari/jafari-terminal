//! Signing in: the pending-login flow of Terminal/CLI, local accounts
//! (password + TOTP), sessions and logout.

use std::sync::OnceLock;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use jafari_team_proto::server_ext::{
    CsrfToken, LocalLoginResponse, LocalLoginStatus, LocalPasswordChangeRequest,
    LoginApproveRequest, TotpEnrollment,
};
use jafari_team_proto::{
    API_VERSION, LocalLoginRequest, LoginPollRequest, LoginPollResponse, LoginStartRequest,
    LoginStartResponse, LoginStatus, Me, Meta, routes,
};
use serde_json::json;

use super::{Auth, Body, ClientIp, csrf_token, session_cookie};
use crate::audit::{self, AuditDraft};
use crate::domain::{self, LOGIN_POLL_INTERVAL_SECS, LOGIN_TTL_SECS, POLL_PREFIX, new_id};
use crate::error::{ApiErr, ApiResult};
use crate::model::{LoginRow, MemberRow, ThrottleRow};
use crate::store::Tx;
use crate::{AppState, SERVER_VERSION, crypto, password};

pub async fn meta(State(state): State<AppState>) -> ApiResult<Json<Meta>> {
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    Ok(Json(Meta {
        api_version: API_VERSION,
        server_version: SERVER_VERSION.to_owned(),
        space_id: space.id,
        space: space.slug,
        space_name: space.name,
        oidc_enabled: space.oidc.is_some(),
        local_login_enabled: state.config.local_login,
    }))
}

// ───────────────────────── throttling ─────────────────────────

/// Wrong passwords or codes for one account before it locks.
const ACCOUNT_FREE_FAILURES: i64 = 5;
const ACCOUNT_LOCK_BASE_SECS: i64 = 30;
const ACCOUNT_LOCK_MAX_SECS: i64 = 15 * 60;
/// Failures older than this no longer count against an account.
const ACCOUNT_MEMORY_SECS: i64 = 15 * 60;
/// Per address (a whole office may share one): failed logins, and logins
/// started, per fixed window.
const IP_WINDOW_SECS: i64 = 10 * 60;
const IP_FAILURES_PER_WINDOW: i64 = 50;
const IP_STARTS_PER_WINDOW: i64 = 120;

fn account_key(email: &str) -> String {
    format!("login:account:{}", email.trim().to_lowercase())
}

fn ip_key(ip: &str) -> String {
    format!("login:ip:{ip}")
}

async fn throttle_check(tx: &mut dyn Tx, key: &str, now: i64) -> ApiResult<()> {
    match tx.throttle_get(key).await? {
        Some(t) if t.locked_until > now => Err(ApiErr::rate_limited(t.locked_until - now)),
        _ => Ok(()),
    }
}

/// Counts one failure of an account; from the `ACCOUNT_FREE_FAILURES`-th on
/// it locks for 30 s, 60 s, 120 s … up to 15 minutes.
async fn account_failure(tx: &mut dyn Tx, key: &str, now: i64) -> ApiResult<()> {
    let mut row = tx
        .throttle_get(key)
        .await?
        .filter(|t| now - t.last_failure_at < ACCOUNT_MEMORY_SECS || t.locked_until > now)
        .unwrap_or(ThrottleRow {
            key: key.to_owned(),
            failures: 0,
            last_failure_at: now,
            locked_until: 0,
        });
    row.failures += 1;
    row.last_failure_at = now;
    if row.failures >= ACCOUNT_FREE_FAILURES {
        let doublings = (row.failures - ACCOUNT_FREE_FAILURES).min(16) as u32;
        row.locked_until = now
            + ACCOUNT_LOCK_BASE_SECS
                .saturating_mul(1i64 << doublings)
                .min(ACCOUNT_LOCK_MAX_SECS);
    }
    tx.throttle_put(&row).await?;
    Ok(())
}

/// Counts one event in a fixed window (`last_failure_at` is the window
/// start); past `limit` the key is locked until the window ends.
async fn window_hit(
    tx: &mut dyn Tx,
    key: &str,
    now: i64,
    limit: i64,
    window: i64,
) -> ApiResult<()> {
    let mut row = tx
        .throttle_get(key)
        .await?
        .filter(|t| now - t.last_failure_at < window)
        .unwrap_or(ThrottleRow {
            key: key.to_owned(),
            failures: 0,
            last_failure_at: now,
            locked_until: 0,
        });
    row.failures += 1;
    if row.failures > limit {
        row.locked_until = row.last_failure_at + window;
    }
    tx.throttle_put(&row).await?;
    Ok(())
}

// ───────────────────────── pending logins ─────────────────────────

fn clean_label(s: &str, max: usize) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+' | ' '))
        .take(max)
        .collect()
}

pub async fn login_start(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    Body(req): Body<LoginStartRequest>,
) -> ApiResult<Json<LoginStartResponse>> {
    let client = clean_label(&req.client, 32);
    if client.is_empty() {
        return Err(ApiErr::invalid("client is required"));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    // Anyone can start a login, so bound the rows one address can create.
    let key = format!("start:ip:{ip}");
    throttle_check(tx.as_mut(), &key, now).await?;
    window_hit(tx.as_mut(), &key, now, IP_STARTS_PER_WINDOW, IP_WINDOW_SECS).await?;
    let poll_token = crypto::random_token(POLL_PREFIX)?;
    let row = LoginRow {
        id: new_id(),
        poll_hash: crypto::token_hash(&poll_token),
        user_code: crypto::user_code()?,
        client,
        client_version: clean_label(&req.client_version, 32),
        status: LoginStatus::Pending,
        member_id: None,
        created_at: now,
        expires_at: now + LOGIN_TTL_SECS,
        consumed: false,
    };
    tx.login_insert(&row).await?;
    tx.commit().await?;
    Ok(Json(LoginStartResponse {
        poll_token,
        verification_url: format!(
            "{}{}?login={}",
            state.config.public_url,
            routes::LOGIN_PAGE,
            row.id
        ),
        user_code: row.user_code,
        expires_in_secs: LOGIN_TTL_SECS as u32,
        poll_interval_secs: LOGIN_POLL_INTERVAL_SECS,
    }))
}

pub async fn login_poll(
    State(state): State<AppState>,
    Body(req): Body<LoginPollRequest>,
) -> ApiResult<Json<LoginPollResponse>> {
    let answer = |status| {
        Ok(Json(LoginPollResponse {
            status,
            session: None,
        }))
    };
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let Some(mut login) = tx
        .login_by_poll_hash(&crypto::token_hash(&req.poll_token))
        .await?
    else {
        return answer(LoginStatus::Expired);
    };
    match login.status {
        LoginStatus::Pending if login.expires_at <= now => answer(LoginStatus::Expired),
        LoginStatus::Approved if !login.consumed => {
            // The approval is only as good as the member is right now.
            let member = match &login.member_id {
                Some(id) => tx.member_get(id).await?.filter(|m| m.active),
                None => None,
            };
            let Some(member) = member else {
                return answer(LoginStatus::Denied);
            };
            let space = domain::space(tx.as_mut()).await?;
            let session =
                domain::create_session(tx.as_mut(), &space, &member.id, &login.client, now).await?;
            login.consumed = true;
            tx.login_update(&login).await?;
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("session.create")
                    .member(&member)
                    .details(json!({
                        "sessionId": session.id,
                        "client": login.client,
                        "clientVersion": login.client_version,
                        "expiresAt": session.expires_at,
                    })),
            )
            .await?;
            tx.commit().await?;
            Ok(Json(LoginPollResponse {
                status: LoginStatus::Approved,
                session: Some(session),
            }))
        }
        status => answer(status),
    }
}

/// Marks a pending login approved by `member`. The poll that follows creates
/// the session.
pub async fn approve_pending_login(
    tx: &mut dyn Tx,
    login_id: &str,
    member: &MemberRow,
    approve: bool,
    now: i64,
) -> ApiResult<LoginRow> {
    let mut login = tx
        .login_get(login_id)
        .await?
        .filter(|l| l.status == LoginStatus::Pending && l.expires_at > now)
        .ok_or_else(|| {
            ApiErr::conflict("this sign-in request has expired or was already answered")
        })?;
    login.status = if approve {
        LoginStatus::Approved
    } else {
        LoginStatus::Denied
    };
    login.member_id = Some(member.id.clone());
    tx.login_update(&login).await?;
    Ok(login)
}

pub async fn login_approve(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<LoginApproveRequest>,
) -> ApiResult<StatusCode> {
    // A person at a browser approves; a Terminal session cannot mint further
    // sessions for itself.
    if !auth.via_cookie {
        return Err(ApiErr::forbidden(
            "a pending login is approved from the browser session",
        ));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let login =
        approve_pending_login(tx.as_mut(), &req.login, &auth.member, req.approve, now).await?;
    let kind = if req.approve {
        "member.login"
    } else {
        "member.login.denied"
    };
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server(kind)
            .member(&auth.member)
            .details(json!({
                "method": "session",
                "client": login.client,
                "clientVersion": login.client_version,
                "userCode": login.user_code,
            })),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ───────────────────────── local accounts ─────────────────────────

/// Verified against when the account does not exist, so an unknown email
/// costs the same time as a wrong password.
fn dummy_hash() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| password::hash_password("no such account").unwrap_or_default())
}

async fn check_password(member: Option<&MemberRow>, password: String) -> ApiResult<bool> {
    let usable = member
        .filter(|m| m.active)
        .and_then(|m| m.password_hash.clone());
    let known = usable.is_some();
    let hash = usable.unwrap_or_else(|| dummy_hash().to_owned());
    let matches = tokio::task::spawn_blocking(move || password::verify_password(&password, &hash))
        .await
        .map_err(ApiErr::internal)?;
    Ok(matches && known)
}

fn totp_purpose(member_id: &str) -> String {
    format!("totp:{member_id}")
}

/// Records a failed attempt (committing it) and answers 401.
async fn login_failed(
    mut tx: Box<dyn Tx>,
    now: i64,
    ip: &str,
    email: &str,
    member: Option<&MemberRow>,
    reason: &str,
) -> ApiErr {
    let result: ApiResult<()> = async {
        account_failure(tx.as_mut(), &account_key(email), now).await?;
        window_hit(
            tx.as_mut(),
            &ip_key(ip),
            now,
            IP_FAILURES_PER_WINDOW,
            IP_WINDOW_SECS,
        )
        .await?;
        let mut draft = AuditDraft::server("member.login.failed").details(json!({
            "method": "local",
            "reason": reason,
            "ip": ip,
            // Only for accounts that do not exist: a typo may be a password.
            "email": if member.is_some() { None } else { Some(clean_label(email, 64)) },
        }));
        if let Some(m) = member {
            draft = draft.member(m);
        }
        audit::append(tx.as_mut(), now, draft).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    match result {
        Ok(()) => ApiErr::bad_credentials(),
        Err(e) => e,
    }
}

enum Totp {
    /// The code was right; the member row carries the new replay floor.
    Passed,
    Required,
    Enroll(TotpEnrollment),
    Wrong,
}

/// Second-factor step of a login whose password was already verified.
/// Changes `member` (new secret, confirmed enrolment, replay floor); the
/// caller saves it.
fn totp_step(
    state: &AppState,
    member: &mut MemberRow,
    code: Option<&str>,
    issuer: &str,
    now: i64,
) -> ApiResult<Totp> {
    let code = code.map(str::trim).filter(|c| !c.is_empty());
    let purpose = totp_purpose(&member.id);
    if !member.totp_confirmed {
        // Enrolment: the same pending secret is shown until a code proves the
        // authenticator has it.
        let secret = match &member.totp_secret_sealed {
            Some(sealed) => state.secrets.open(&purpose, sealed)?.to_vec(),
            None => {
                let fresh = crypto::random_bytes::<20>()?.to_vec();
                member.totp_secret_sealed = Some(state.secrets.seal(&purpose, &fresh)?);
                fresh
            }
        };
        return Ok(match code {
            None => {
                let b32 = crypto::base32(&secret);
                Totp::Enroll(TotpEnrollment {
                    otpauth_url: password::otpauth_url(issuer, &member.email, &b32),
                    secret: b32,
                })
            }
            Some(code) => match password::totp_verify(&secret, code, now, member.totp_last_step) {
                Some(step) => {
                    member.totp_confirmed = true;
                    member.totp_last_step = step;
                    Totp::Passed
                }
                None => Totp::Wrong,
            },
        });
    }
    let Some(code) = code else {
        return Ok(Totp::Required);
    };
    let sealed = member
        .totp_secret_sealed
        .as_deref()
        .ok_or_else(|| ApiErr::internal("confirmed TOTP without a secret"))?;
    let secret = state.secrets.open(&purpose, sealed)?;
    Ok(
        match password::totp_verify(&secret, code, now, member.totp_last_step) {
            Some(step) => {
                member.totp_last_step = step;
                Totp::Passed
            }
            None => Totp::Wrong,
        },
    )
}

fn local_answer(status: LocalLoginStatus) -> LocalLoginResponse {
    LocalLoginResponse {
        status,
        totp_enrollment: None,
        csrf_token: None,
    }
}

pub async fn login_local(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    Body(req): Body<LocalLoginRequest>,
) -> ApiResult<Response> {
    if !state.config.local_login {
        return Err(ApiErr::forbidden(
            "local accounts are disabled; use single sign-on",
        ));
    }
    let email = req.email.trim().to_owned();
    if email.is_empty() || email.len() > 254 || req.password.len() > password::MAX_PASSWORD_LEN {
        return Err(ApiErr::bad_credentials());
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    throttle_check(tx.as_mut(), &ip_key(&ip), now).await?;
    throttle_check(tx.as_mut(), &account_key(&email), now).await?;

    let member = tx.member_by_email(&email).await?;
    if !check_password(member.as_ref(), req.password).await? {
        return Err(login_failed(tx, now, &ip, &email, member.as_ref(), "credentials").await);
    }
    let Some(mut member) = member else {
        return Err(ApiErr::bad_credentials());
    };
    if member.must_change_password {
        return Ok(Json(local_answer(LocalLoginStatus::PasswordChangeRequired)).into_response());
    }

    let space = domain::space(tx.as_mut()).await?;
    let was_enrolled = member.totp_confirmed;
    match totp_step(&state, &mut member, req.totp.as_deref(), &space.name, now)? {
        Totp::Required => {
            return Ok(Json(local_answer(LocalLoginStatus::TotpRequired)).into_response());
        }
        Totp::Enroll(enrollment) => {
            tx.member_update(&member).await?;
            tx.commit().await?;
            return Ok(Json(LocalLoginResponse {
                totp_enrollment: Some(enrollment),
                ..local_answer(LocalLoginStatus::TotpEnrollRequired)
            })
            .into_response());
        }
        Totp::Wrong => {
            return Err(login_failed(tx, now, &ip, &email, Some(&member), "totp").await);
        }
        Totp::Passed => {}
    }
    tx.member_update(&member).await?;
    tx.throttle_delete(&account_key(&email)).await?;
    if !was_enrolled {
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("member.totp.enroll").member(&member),
        )
        .await?;
    }

    let login_id = req.login.as_deref().filter(|l| !l.is_empty());
    if let Some(login_id) = login_id {
        let login = approve_pending_login(tx.as_mut(), login_id, &member, true, now).await?;
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("member.login")
                .member(&member)
                .details(json!({
                    "method": "local",
                    "ip": ip,
                    "client": login.client,
                    "clientVersion": login.client_version,
                    "userCode": login.user_code,
                })),
        )
        .await?;
        tx.commit().await?;
        return Ok(Json(local_answer(LocalLoginStatus::Approved)).into_response());
    }

    let session = domain::create_session(tx.as_mut(), &space, &member.id, "web", now).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("member.login")
            .member(&member)
            .details(json!({
                "method": "local",
                "ip": ip,
                "client": "web",
                "sessionId": session.id,
            })),
    )
    .await?;
    tx.commit().await?;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        session_cookie(&state, &session.token, space.session_ttl_secs),
    );
    let body = LocalLoginResponse {
        csrf_token: Some(csrf_token(&state, &session.token)),
        ..local_answer(LocalLoginStatus::Ok)
    };
    Ok((headers, Json(body)).into_response())
}

pub async fn local_password(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    Body(req): Body<LocalPasswordChangeRequest>,
) -> ApiResult<StatusCode> {
    if !state.config.local_login {
        return Err(ApiErr::forbidden("local accounts are disabled"));
    }
    let email = req.email.trim().to_owned();
    if email.is_empty()
        || email.len() > 254
        || req.current_password.len() > password::MAX_PASSWORD_LEN
    {
        return Err(ApiErr::bad_credentials());
    }
    password::check_new_password(&req.new_password).map_err(ApiErr::invalid)?;
    if req.new_password == req.current_password {
        return Err(ApiErr::invalid(
            "the new password must differ from the current one",
        ));
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    throttle_check(tx.as_mut(), &ip_key(&ip), now).await?;
    throttle_check(tx.as_mut(), &account_key(&email), now).await?;
    let member = tx.member_by_email(&email).await?;
    if !check_password(member.as_ref(), req.current_password).await? {
        return Err(login_failed(tx, now, &ip, &email, member.as_ref(), "credentials").await);
    }
    let Some(mut member) = member else {
        return Err(ApiErr::bad_credentials());
    };
    if member.totp_confirmed {
        let space = domain::space(tx.as_mut()).await?;
        match totp_step(&state, &mut member, req.totp.as_deref(), &space.name, now)? {
            Totp::Passed => {}
            Totp::Required => return Err(ApiErr::invalid("the authenticator code is required")),
            _ => return Err(login_failed(tx, now, &ip, &email, Some(&member), "totp").await),
        }
    }
    let new_password = req.new_password;
    member.password_hash = Some(
        tokio::task::spawn_blocking(move || password::hash_password(&new_password))
            .await
            .map_err(ApiErr::internal)??,
    );
    member.must_change_password = false;
    tx.member_update(&member).await?;
    // Whoever knew the old password loses every session opened with it.
    tx.sessions_revoke_for_member(&member.id, now).await?;
    tx.throttle_delete(&account_key(&email)).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("member.password.change")
            .member(&member)
            .details(json!({"ip": ip})),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ───────────────────────── session ─────────────────────────

pub async fn logout(State(state): State<AppState>, auth: Auth) -> ApiResult<Response> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    tx.session_revoke(&auth.session.id, now).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("member.logout")
            .member(&auth.member)
            .details(json!({"sessionId": auth.session.id})),
    )
    .await?;
    tx.commit().await?;
    let mut headers = HeaderMap::new();
    if auth.via_cookie {
        headers.insert(header::SET_COOKIE, session_cookie(&state, "", 0));
    }
    Ok((StatusCode::NO_CONTENT, headers).into_response())
}

pub async fn me(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Me>> {
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    Ok(Json(Me {
        member: domain::member_out(&auth.member),
        session_id: auth.session.id,
        session_expires_at: auth.session.expires_at,
        personal_servers_allowed: space.personal_servers_allowed,
    }))
}

pub async fn csrf(auth: Auth) -> Json<CsrfToken> {
    Json(CsrfToken {
        csrf_token: auth.csrf,
    })
}
