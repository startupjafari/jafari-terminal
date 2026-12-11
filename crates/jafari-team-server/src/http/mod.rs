//! HTTP surface: the routes of `jafari-team-proto`, the login page, the web
//! admin's static files, and the cross-cutting rules (authentication, CSRF,
//! security headers, request limits, access log without secrets).

pub mod access;
pub mod admin;
pub mod agent;
pub mod auth;
pub mod changes;
pub mod client3;
pub mod gateway;
pub mod handoff;
pub mod lang;
pub mod listing;
pub mod member;
pub mod oidc;
pub mod ops;
pub mod pages;
pub mod scim;
pub mod webauthn;

use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::time::Instant;

use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, MatchedPath, Request, State,
};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use jafari_team_proto::server_ext::{self, CSRF_HEADER, SESSION_COOKIE};
use jafari_team_proto::{Role, phase2, routes};
use serde::de::DeserializeOwned;

use crate::AppState;
use crate::crypto;
use crate::domain::{AGENT_PREFIX, SESSION_PREFIX};
use crate::error::{ApiErr, ApiResult};
use crate::model::{MemberRow, ServerRow, SessionRow};

/// Largest request body: a full batch of client or agent events fits.
pub const MAX_BODY_BYTES: usize = 1024 * 1024;

const CSP_API: &str = "default-src 'none'; frame-ancestors 'none'";
/// Pages rendered by this server: nothing inline, nothing third-party.
pub const CSP_PAGE: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
    img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; \
    frame-ancestors 'none'";
/// The web admin bundle: its UI kit injects style elements at run time.
pub const CSP_APP: &str = "default-src 'self'; script-src 'self'; \
    style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; \
    connect-src 'self'; object-src 'none'; form-action 'self'; base-uri 'none'; \
    frame-ancestors 'none'";

pub fn router(state: AppState) -> Router {
    use jafari_team_proto::phase3_client::routes as c3;
    use phase2::routes as p;
    use routes as r;
    use server_ext::routes as x;

    Router::new()
        // ── health ──
        .route(p::HEALTHZ, get(ops::healthz))
        .route(p::READYZ, get(ops::readyz))
        // ── access on request ──
        .route(p::ACCESS_REQUESTABLE, get(access::requestable))
        .route(
            p::ACCESS_REQUESTS,
            get(access::my_requests).post(access::create),
        )
        .route(p::ACCESS_REQUEST_CANCEL, post(access::cancel))
        .route(p::ACCESS_REQUEST_DECIDE, post(access::decide))
        .route(p::ADMIN_ACCESS_REQUESTS, get(access::admin_list))
        .route(p::ADMIN_ACCESS_REQUEST_REVOKE, post(access::admin_revoke))
        // ── phase 3, client side ──
        .route(c3::ACCESS_CAPABILITIES, get(access::capabilities))
        .route(c3::ACCESS_REQUEST_END, post(access::end_grant))
        .route(c3::ADMIN_COUNTS, get(client3::counts))
        .route(c3::ADMIN_SERVER_PREPARE, get(client3::server_prepare))
        // ── four-eyes ──
        .route(p::ADMIN_PENDING_CHANGES, get(changes::list))
        .route(p::ADMIN_PENDING_CHANGE_APPROVE, post(changes::approve))
        .route(p::ADMIN_PENDING_CHANGE_REJECT, post(changes::reject))
        .route(p::ADMIN_PENDING_CHANGE_CANCEL, post(changes::cancel))
        // ── phase 2 administration ──
        .route(
            p::ADMIN_SECURITY_SETTINGS,
            get(ops::security_get).put(ops::security_put),
        )
        .route(p::ADMIN_DIAGNOSTICS, get(ops::diagnostics))
        .route(p::ADMIN_CA_ROTATE, post(ops::ca_rotate))
        .route(p::ADMIN_CA_RETIRE, post(ops::ca_retire))
        .route(p::ADMIN_CA_EMERGENCY_RETIRE, post(ops::ca_emergency_retire))
        .route(p::ADMIN_NOTIFICATIONS, get(ops::notifications))
        .route(p::ADMIN_NOTIFICATION_READ, post(ops::notification_read))
        .route(
            p::ADMIN_NOTIFICATIONS_READ_ALL,
            post(ops::notifications_read_all),
        )
        .route(
            p::ADMIN_BREAK_GLASS,
            get(ops::break_glass_list).post(ops::break_glass_issue),
        )
        .route(p::ADMIN_BREAK_GLASS_REVOKE, post(ops::break_glass_revoke))
        .route(p::ADMIN_SCIM, get(ops::scim_status))
        .route(
            p::ADMIN_SCIM_TOKEN,
            post(ops::scim_token_create).delete(ops::scim_token_delete),
        )
        // ── SCIM 2.0 ──
        .route(
            p::SCIM_SERVICE_PROVIDER_CONFIG,
            get(scim::service_provider_config),
        )
        .route(p::SCIM_SCHEMAS, get(scim::schemas))
        .route("/scim/v2/Schemas/{id}", get(scim::schema))
        .route(p::SCIM_RESOURCE_TYPES, get(scim::resource_types))
        .route("/scim/v2/ResourceTypes/{id}", get(scim::resource_type))
        .route(p::SCIM_USERS, get(scim::users_list).post(scim::user_create))
        .route(
            p::SCIM_USER,
            get(scim::user_get)
                .put(scim::user_put)
                .patch(scim::user_patch)
                .delete(scim::user_delete),
        )
        .route(
            p::SCIM_GROUPS,
            get(scim::groups_list).post(scim::group_create),
        )
        .route(
            p::SCIM_GROUP,
            get(scim::group_get)
                .put(scim::group_put)
                .patch(scim::group_patch)
                .delete(scim::group_delete),
        )
        .route(r::META, get(auth::meta))
        // ── login ──
        .route(r::LOGIN_START, post(auth::login_start))
        .route(r::LOGIN_POLL, post(auth::login_poll))
        .route(r::LOGIN_PAGE, get(pages::login_page))
        .route("/login/assets/{name}", get(pages::login_asset))
        .route(r::LOGIN_LOCAL, post(auth::login_local))
        .route(x::LOCAL_PASSWORD, post(auth::local_password))
        .route(x::LOGIN_APPROVE, post(auth::login_approve))
        .route(x::CSRF, get(auth::csrf))
        .route(r::OIDC_START, get(oidc::start))
        .route(r::OIDC_CALLBACK, get(oidc::callback))
        .route(r::LOGOUT, post(auth::logout))
        // ── hand-off to the web admin (TD-029) ──
        .route(
            jafari_team_proto::handoff::routes::HANDOFF_TICKET,
            post(handoff::mint),
        )
        .route(
            jafari_team_proto::handoff::routes::HANDOFF_REDEEM,
            get(handoff::redeem),
        )
        .route(r::ME, get(auth::me))
        // ── member ──
        .route(
            r::DEVICES,
            get(member::devices).post(member::register_device),
        )
        .route(
            r::CERT_NONCE,
            post(member::cert_nonce).get(member::cert_nonce),
        )
        .route(r::CERTIFICATES, post(member::issue_certificate))
        .route(r::SERVERS, get(member::servers))
        .route(r::TRUST, get(member::trust))
        .route(r::EVENTS, post(member::events))
        .route(r::PRESENCE, post(member::presence).put(member::presence))
        // ── admin ──
        .route(
            r::ADMIN_MEMBERS,
            get(admin::members).post(admin::member_create),
        )
        .route(
            r::ADMIN_MEMBER,
            get(admin::member_get)
                .patch(admin::member_patch)
                .put(admin::member_patch),
        )
        .route(x::ADMIN_MEMBER_RESET, post(admin::member_reset))
        .route(r::ADMIN_DEVICES, get(admin::devices))
        .route(r::ADMIN_DEVICE_APPROVE, post(admin::device_approve))
        .route(r::ADMIN_DEVICE_DISABLE, post(admin::device_disable))
        .route(
            r::ADMIN_GROUPS,
            get(admin::groups).post(admin::group_create),
        )
        .route(
            r::ADMIN_GROUP,
            get(admin::group_get)
                .put(admin::group_update)
                .patch(admin::group_update)
                .delete(admin::group_delete),
        )
        .route(
            r::ADMIN_SERVERS,
            get(admin::servers).post(admin::server_create),
        )
        .route(
            r::ADMIN_SERVER,
            get(admin::server_get)
                .put(admin::server_update)
                .patch(admin::server_update)
                .delete(admin::server_delete),
        )
        .route(r::ADMIN_SERVER_ENROLL, post(admin::server_enroll))
        .route(
            r::ADMIN_POLICIES,
            get(admin::policies).post(admin::policy_create),
        )
        .route(
            r::ADMIN_POLICY,
            get(admin::policy_get)
                .put(admin::policy_update)
                .patch(admin::policy_update)
                .delete(admin::policy_delete),
        )
        .route(
            r::ADMIN_REVOCATIONS,
            get(admin::revocations).post(admin::revoke),
        )
        .route(r::ADMIN_AUDIT, get(admin::audit_list))
        .route(
            r::ADMIN_AUDIT_VERIFY,
            get(admin::audit_verify).post(admin::audit_verify),
        )
        .route(r::ADMIN_PRESENCE, get(admin::presence))
        .route(r::ADMIN_CAS, get(admin::cas))
        .route(
            r::ADMIN_SETTINGS,
            get(admin::settings_get)
                .put(admin::settings_put)
                .patch(admin::settings_put),
        )
        // ── agent ──
        .route(r::AGENT_ENROLL, post(agent::enroll))
        .route(r::AGENT_BUNDLE, get(agent::bundle))
        .route(r::AGENT_EVENTS, post(agent::events))
        .merge(gateway::routes())
        // ── security keys (phase 3) ──
        .merge(webauthn::routes())
        .fallback(pages::static_or_not_found)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn_with_state(state.clone(), common_layer))
        .with_state(state)
}

/// Security headers on every answer, plus one access-log line. The log has
/// the route template, never the query string or any header: login ids,
/// OIDC codes and tokens travel there.
async fn common_layer(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let started = Instant::now();
    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    let route = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_owned());
    let mut response = next.run(req).await;

    let api = path.starts_with("/api/")
        || path.starts_with("/auth/")
        || path.starts_with("/scim/")
        || path == "/login"
        || path == phase2::routes::HEALTHZ
        || path == phase2::routes::READYZ;
    let h = response.headers_mut();
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    h.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    if !h.contains_key(header::CONTENT_SECURITY_POLICY) {
        h.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(if api { CSP_API } else { CSP_APP }),
        );
    }
    if api {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if state.config.is_https() {
        h.insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }

    tracing::info!(
        method = %method,
        route = route.as_deref().unwrap_or("-"),
        status = response.status().as_u16(),
        ms = started.elapsed().as_millis() as u64,
        "request"
    );
    response
}

// ───────────────────────── extractors ─────────────────────────

/// JSON body with contract-shaped errors. The messages are fixed: serde's own
/// would echo request values, and requests carry passwords and proofs.
#[derive(Debug)]
pub struct Body<T>(pub T);

impl<T: DeserializeOwned> FromRequest<AppState> for Body<T> {
    type Rejection = ApiErr;

    async fn from_request(req: Request, state: &AppState) -> Result<Self, ApiErr> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(v)) => Ok(Self(v)),
            Err(rejection) => {
                let mut e = ApiErr::invalid(match rejection.status() {
                    StatusCode::PAYLOAD_TOO_LARGE => "the request body is too large",
                    StatusCode::UNSUPPORTED_MEDIA_TYPE => "Content-Type must be application/json",
                    StatusCode::UNPROCESSABLE_ENTITY => {
                        "the request body does not have the expected fields"
                    }
                    _ => "the request body is not valid JSON",
                });
                if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    e.status = StatusCode::PAYLOAD_TOO_LARGE;
                }
                Err(e)
            }
        }
    }
}

/// Query string with contract-shaped errors.
#[derive(Debug)]
pub struct Qs<T>(pub T);

impl<T: DeserializeOwned + Send> FromRequestParts<AppState> for Qs<T> {
    type Rejection = ApiErr;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiErr> {
        axum::extract::Query::<T>::from_request_parts(parts, state)
            .await
            .map(|q| Self(q.0))
            .map_err(|_| ApiErr::invalid("the query string has unexpected values"))
    }
}

/// Address the request came from, for throttling and the audit log.
#[derive(Clone, Debug)]
pub struct ClientIp(pub String);

impl FromRequestParts<AppState> for ClientIp {
    type Rejection = ApiErr;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiErr> {
        let hops = usize::from(state.config.trusted_proxy_hops);
        let forwarded = parts.headers.contains_key("x-forwarded-for");
        if hops == 0 && forwarded {
            // Somebody in front adds the header, and the server was not told:
            // every client then looks like that proxy's address.
            state.diag.forwarded_ignored.store(true, Ordering::Relaxed);
        }
        if hops > 0 {
            // Each trusted proxy appends the address it saw; the entry
            // `hops` from the right is the first one a client cannot forge.
            let chain: Vec<&str> = parts
                .headers
                .get_all("x-forwarded-for")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if let Some(ip) = chain.len().checked_sub(hops).and_then(|i| chain.get(i))
                && ip.parse::<std::net::IpAddr>().is_ok()
            {
                return Ok(Self((*ip).to_owned()));
            }
            // Fewer entries than proxies configured: the count is wrong (or
            // the request did not come through them).
            state.diag.forwarded_short.store(true, Ordering::Relaxed);
        }
        Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map_or_else(|| "unknown".to_owned(), |c| c.0.ip().to_string()),
        ))
    }
}

pub fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .map(str::trim)
}

/// CSRF token of a session: derived from the session token, which script in
/// the browser cannot read (HttpOnly), so nothing extra is stored.
pub fn csrf_token(state: &AppState, session_token: &str) -> String {
    state.secrets.derive("csrf", session_token.as_bytes())
}

/// `Set-Cookie` value for the web session.
pub fn session_cookie(state: &AppState, token: &str, max_age: i64) -> HeaderValue {
    let secure = if state.config.is_https() {
        "; Secure"
    } else {
        ""
    };
    HeaderValue::from_str(&format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{secure}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static(""))
}

/// A signed-in member.
#[derive(Clone, Debug)]
pub struct Auth {
    pub member: MemberRow,
    pub session: SessionRow,
    /// Authenticated by the browser cookie rather than a bearer token.
    pub via_cookie: bool,
    /// CSRF token of this session (answered by `GET /api/v1/auth/csrf`).
    pub csrf: String,
}

impl Auth {
    /// Owner or admin: manages the space.
    pub fn admin(&self) -> ApiResult<()> {
        match self.member.role {
            Role::Owner | Role::Admin => Ok(()),
            _ => Err(ApiErr::forbidden("administrators only")),
        }
    }

    pub fn owner(&self) -> ApiResult<()> {
        match self.member.role {
            Role::Owner => Ok(()),
            _ => Err(ApiErr::forbidden("the owner only")),
        }
    }

    /// Audit log and presence: admins and the read-only auditor.
    pub fn audit_reader(&self) -> ApiResult<()> {
        match self.member.role {
            Role::Owner | Role::Admin | Role::Auditor => Ok(()),
            Role::Member => Err(ApiErr::forbidden("administrators and auditors only")),
        }
    }
}

/// Resolves the session of a request, if it has a valid one.
pub async fn authenticate(state: &AppState, headers: &HeaderMap) -> ApiResult<Option<Auth>> {
    let (token, via_cookie) = match bearer(headers) {
        Some(t) => (t, false),
        None => match cookie(headers, SESSION_COOKIE) {
            Some(t) => (t, true),
            None => return Ok(None),
        },
    };
    if !token.starts_with(SESSION_PREFIX) {
        return Ok(None);
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let Some(session) = tx.session_by_token_hash(&crypto::token_hash(token)).await? else {
        return Ok(None);
    };
    if session.revoked_at.is_some() || session.expires_at <= now {
        return Ok(None);
    }
    let Some(member) = tx.member_get(&session.member_id).await? else {
        return Ok(None);
    };
    if !member.active {
        return Ok(None);
    }
    if member.last_seen_at.is_none_or(|t| now - t >= 60) {
        tx.member_touch(&member.id, now).await?;
        tx.commit().await?;
    }
    Ok(Some(Auth {
        member,
        session,
        via_cookie,
        csrf: csrf_token(state, token),
    }))
}

/// The browser attaches the cookie by itself, so a cookie alone never
/// authorises a change: the page must also present the CSRF token.
pub fn check_csrf(auth: &Auth, headers: &HeaderMap) -> ApiResult<()> {
    if auth.via_cookie {
        let presented = headers
            .get(CSRF_HEADER)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !crypto::ct_eq(presented.as_bytes(), auth.csrf.as_bytes()) {
            return Err(ApiErr::forbidden("missing or wrong CSRF token"));
        }
    }
    Ok(())
}

impl FromRequestParts<AppState> for Auth {
    type Rejection = ApiErr;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiErr> {
        let auth = authenticate(state, &parts.headers)
            .await?
            .ok_or_else(ApiErr::unauthorized)?;
        let safe = matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS);
        if !safe {
            check_csrf(&auth, &parts.headers)?;
        }
        Ok(auth)
    }
}

/// The agent of one server, by its bearer token.
#[derive(Clone, Debug)]
pub struct AgentAuth {
    pub server_id: String,
    pub token_hash: String,
}

impl FromRequestParts<AppState> for AgentAuth {
    type Rejection = ApiErr;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiErr> {
        let token = bearer(&parts.headers)
            .filter(|t| t.starts_with(AGENT_PREFIX))
            .ok_or_else(ApiErr::unauthorized)?;
        let token_hash = crypto::token_hash(token);
        let mut tx = state.store.begin().await?;
        let server: ServerRow = tx
            .server_by_agent_token_hash(&token_hash)
            .await?
            .ok_or_else(ApiErr::unauthorized)?;
        Ok(Self {
            server_id: server.id,
            token_hash,
        })
    }
}
