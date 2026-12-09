//! Single sign-on through the customer's identity provider (TD-006):
//! OpenID Connect Authorization Code flow with PKCE.
//!
//! Round-trip state (state, nonce, PKCE verifier) lives in the database, so
//! the callback may land on another node than the one that started it. The
//! provider's metadata and signing keys are cached per node; that is a cache,
//! not state.

use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use jafari_team_proto::{LoginStatus, Role, routes};
use jsonwebtoken::jwk::Jwk;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::pages::{escape, html_page, message_page};
use super::{ClientIp, Qs, cookie, session_cookie};
use crate::audit::{self, AuditDraft};
use crate::domain::{self, new_id};
use crate::error::{ApiErr, ApiResult};
use crate::model::{MemberExt, MemberRow, OidcConfig, OidcStateRow};
use crate::store::Tx;
use crate::{AppState, crypto, policy};

const STATE_COOKIE: &str = "jts_oidc";
const STATE_TTL_SECS: i64 = 600;
const CACHE_TTL: Duration = Duration::from_secs(600);

#[derive(Clone, Debug, Deserialize)]
struct ProviderMeta {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
    #[serde(default)]
    token_endpoint_auth_methods_supported: Option<Vec<String>>,
}

#[derive(Clone, Debug)]
struct Provider {
    meta: ProviderMeta,
    keys: Vec<Jwk>,
    fetched_at: Instant,
}

/// Discovery document and JWKS of the configured issuer.
#[derive(Debug, Default)]
pub struct ProviderCache {
    current: tokio::sync::Mutex<Option<Provider>>,
}

/// Why a sign-in through the provider did not complete; `code` goes to the
/// audit log, `text` to the person.
#[derive(Debug)]
struct Refused {
    code: &'static str,
    text: &'static str,
}

fn refused(code: &'static str, text: &'static str) -> Refused {
    Refused { code, text }
}

/// HTTPS everywhere, except a loopback provider during development.
fn endpoint_allowed(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|u| match u.scheme() {
        "https" => true,
        "http" => matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")),
        _ => false,
    })
}

pub fn issuer_allowed(issuer: &str) -> bool {
    endpoint_allowed(issuer) && !issuer.contains(['?', '#'])
}

async fn fetch_provider(state: &AppState, issuer: &str) -> Result<Provider, String> {
    if !issuer_allowed(issuer) {
        return Err("the issuer must be an https URL".into());
    }
    let url = format!(
        "{}/.well-known/openid-configuration",
        issuer.trim_end_matches('/')
    );
    let meta: ProviderMeta = state
        .http
        .get(&url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("discovery: {e}"))?
        .json()
        .await
        .map_err(|e| format!("discovery document: {e}"))?;
    // OIDC Discovery §4.3: the document must name the issuer it was fetched for.
    if meta.issuer != issuer {
        return Err(format!(
            "the provider calls itself `{}`, not the configured issuer",
            meta.issuer
        ));
    }
    for endpoint in [
        &meta.authorization_endpoint,
        &meta.token_endpoint,
        &meta.jwks_uri,
    ] {
        if !endpoint_allowed(endpoint) {
            return Err("a provider endpoint is not https".into());
        }
    }
    let jwks: Value = state
        .http
        .get(&meta.jwks_uri)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("JWKS: {e}"))?
        .json()
        .await
        .map_err(|e| format!("JWKS document: {e}"))?;
    // Key by key: one entry of a type this build does not know must not make
    // the whole set unreadable.
    let keys: Vec<Jwk> = jwks
        .get("keys")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|k| serde_json::from_value(k.clone()).ok())
                .collect()
        })
        .unwrap_or_default();
    if keys.is_empty() {
        return Err("the provider publishes no usable signing key".into());
    }
    Ok(Provider {
        meta,
        keys,
        fetched_at: Instant::now(),
    })
}

async fn provider(state: &AppState, issuer: &str, refresh: bool) -> Result<Provider, String> {
    let mut slot = state.oidc.current.lock().await;
    if let Some(p) = slot.as_ref()
        && !refresh
        && p.meta.issuer == issuer
        && p.fetched_at.elapsed() < CACHE_TTL
    {
        return Ok(p.clone());
    }
    let fresh = fetch_provider(state, issuer).await?;
    *slot = Some(fresh.clone());
    Ok(fresh)
}

fn redirect_uri(state: &AppState) -> String {
    format!("{}{}", state.config.public_url, routes::OIDC_CALLBACK)
}

fn state_cookie(state: &AppState, value: &str, max_age: i64) -> HeaderValue {
    let secure = if state.config.is_https() {
        "; Secure"
    } else {
        ""
    };
    // Lax, not Strict: the cookie must come back on the redirect from the
    // provider's site.
    HeaderValue::from_str(&format!(
        "{STATE_COOKIE}={value}; Path=/auth/oidc; HttpOnly; SameSite=Lax; Max-Age={max_age}{secure}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static(""))
}

#[derive(Debug, Deserialize)]
pub struct StartQuery {
    login: Option<String>,
}

/// `GET /auth/oidc/start[?login=<loginId>]` → redirect to the provider.
pub async fn start(State(state): State<AppState>, Qs(q): Qs<StartQuery>) -> ApiResult<Response> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let Some(oidc) = space.oidc else {
        return Err(ApiErr::not_found("single sign-on"));
    };
    let login_id = q.login.filter(|l| !l.is_empty());
    if let Some(id) = &login_id {
        let live = tx
            .login_get(id)
            .await?
            .is_some_and(|l| l.status == LoginStatus::Pending && l.expires_at > now);
        if !live {
            return Ok(message_page(
                StatusCode::GONE,
                "This sign-in request has expired",
                "Start signing in again from the app.",
            ));
        }
    }
    let provider = match provider(&state, &oidc.issuer, false).await {
        Ok(p) => p,
        Err(e) => {
            tracing::warn!(error = %e, "identity provider unavailable");
            return Ok(message_page(
                StatusCode::BAD_GATEWAY,
                "Single sign-on is unavailable",
                "The identity provider could not be reached. Try again later.",
            ));
        }
    };

    let state_value = crypto::b64url(&crypto::random_bytes::<32>()?);
    let nonce = crypto::b64url(&crypto::random_bytes::<32>()?);
    let verifier = crypto::b64url(&crypto::random_bytes::<32>()?);
    let challenge = crypto::b64url(&Sha256::digest(verifier.as_bytes()));
    tx.oidc_state_insert(&OidcStateRow {
        state_hash: crypto::token_hash(&state_value),
        nonce: nonce.clone(),
        verifier,
        login_id,
        expires_at: now + STATE_TTL_SECS,
    })
    .await?;
    tx.commit().await?;

    let mut scope = "openid profile email".to_owned();
    for extra in state.config.oidc_extra_scopes.split_whitespace() {
        scope.push(' ');
        scope.push_str(extra);
    }
    let mut target =
        url::Url::parse(&provider.meta.authorization_endpoint).map_err(ApiErr::internal)?;
    target
        .query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &oidc.client_id)
        .append_pair("redirect_uri", &redirect_uri(&state))
        .append_pair("scope", &scope)
        .append_pair("state", &state_value)
        .append_pair("nonce", &nonce)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");

    let mut headers = HeaderMap::new();
    headers.insert(
        header::LOCATION,
        HeaderValue::from_str(target.as_str()).map_err(ApiErr::internal)?,
    );
    // Binds the round trip to this browser: a callback URL handed to someone
    // else's browser has no matching cookie there.
    headers.insert(
        header::SET_COOKIE,
        state_cookie(&state, &state_value, STATE_TTL_SECS),
    );
    Ok((StatusCode::FOUND, headers).into_response())
}

#[derive(Debug, Deserialize)]
pub struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

/// What the ID token says about the person.
#[derive(Debug)]
struct Identity {
    subject: String,
    email: String,
    name: String,
    username: String,
    groups: Vec<String>,
}

async fn exchange_code(
    state: &AppState,
    oidc: &OidcConfig,
    provider: &Provider,
    code: &str,
    verifier: &str,
) -> Result<String, Refused> {
    let secret = if oidc.client_secret_sealed.is_empty() {
        None
    } else {
        let opened = state
            .secrets
            .open("oidc:client-secret", &oidc.client_secret_sealed)
            .map_err(|_| refused("configuration", "Single sign-on is misconfigured."))?;
        Some(String::from_utf8_lossy(&opened).into_owned())
    };
    let redirect = redirect_uri(state);
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect.as_str()),
        ("code_verifier", verifier),
    ];
    let mut request = state.http.post(&provider.meta.token_endpoint);
    // RFC 6749 §2.3.1: Basic is the default; `post` only when the provider
    // says it does not take Basic.
    let basic = provider
        .meta
        .token_endpoint_auth_methods_supported
        .as_ref()
        .is_none_or(|m| m.iter().any(|x| x == "client_secret_basic"));
    match &secret {
        Some(secret) if basic => {
            request = request.basic_auth(&oidc.client_id, Some(secret));
        }
        Some(secret) => {
            form.push(("client_id", &oidc.client_id));
            form.push(("client_secret", secret));
        }
        None => form.push(("client_id", &oidc.client_id)),
    }
    let response = request.form(&form).send().await.map_err(|e| {
        tracing::warn!(error = %e, "token endpoint unreachable");
        refused(
            "provider_unreachable",
            "The identity provider could not be reached.",
        )
    })?;
    if !response.status().is_success() {
        tracing::warn!(
            status = response.status().as_u16(),
            "token endpoint refused the code"
        );
        return Err(refused(
            "code_rejected",
            "The identity provider did not accept the sign-in.",
        ));
    }
    let body: Value = response.json().await.map_err(|_| {
        refused(
            "bad_token_response",
            "The identity provider answered unexpectedly.",
        )
    })?;
    body.get("id_token")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| refused("no_id_token", "The identity provider sent no identity."))
}

fn verify_id_token(
    oidc: &OidcConfig,
    keys: &[Jwk],
    id_token: &str,
    nonce: &str,
) -> Result<Identity, Refused> {
    let bad = |code| {
        refused(
            code,
            "The identity provider's answer could not be verified.",
        )
    };
    let header = jsonwebtoken::decode_header(id_token).map_err(|_| bad("malformed_token"))?;
    // Asymmetric signatures only: with HS* the "public" client secret would
    // be the signing key.
    if !matches!(
        header.alg,
        Algorithm::RS256
            | Algorithm::RS384
            | Algorithm::RS512
            | Algorithm::PS256
            | Algorithm::PS384
            | Algorithm::PS512
            | Algorithm::ES256
            | Algorithm::ES384
            | Algorithm::EdDSA
    ) {
        return Err(bad("algorithm"));
    }
    let jwk = match &header.kid {
        Some(kid) => keys
            .iter()
            .find(|k| k.common.key_id.as_deref() == Some(kid.as_str())),
        None if keys.len() == 1 => keys.first(),
        None => None,
    }
    .ok_or_else(|| bad("unknown_key"))?;
    let key = DecodingKey::from_jwk(jwk).map_err(|_| bad("unusable_key"))?;
    let mut validation = Validation::new(header.alg);
    validation.set_issuer(&[&oidc.issuer]);
    validation.set_audience(&[&oidc.client_id]);
    validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    validation.leeway = 60;
    let claims: Value = jsonwebtoken::decode(id_token, &key, &validation)
        .map_err(|e| {
            tracing::warn!(error = %e, "ID token rejected");
            bad("token_invalid")
        })?
        .claims;

    let text = |name: &str| {
        claims
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned()
    };
    if !crypto::ct_eq(text("nonce").as_bytes(), nonce.as_bytes()) {
        return Err(bad("nonce"));
    }
    // OIDC Core §3.1.3.7: with several audiences the token must say it was
    // issued to this client.
    if claims
        .get("aud")
        .and_then(Value::as_array)
        .is_some_and(|a| a.len() > 1)
        && text("azp") != oidc.client_id
    {
        return Err(bad("authorized_party"));
    }
    let email = text("email");
    if email.is_empty() || !email.contains('@') {
        return Err(refused(
            "no_email",
            "The identity provider did not share your email address.",
        ));
    }
    // Accounts are matched by email on first sign-in, so an unverified one
    // could claim somebody else's account.
    let unverified = match claims.get("email_verified") {
        Some(Value::Bool(v)) => !v,
        Some(Value::String(v)) => v != "true",
        _ => false,
    };
    if unverified {
        return Err(refused(
            "email_unverified",
            "Your email address is not verified at the identity provider.",
        ));
    }
    let groups = match claims.get(&oidc.groups_claim) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        Some(Value::String(one)) => vec![one.clone()],
        _ => Vec::new(),
    };
    Ok(Identity {
        subject: text("sub"),
        email,
        name: text("name"),
        username: text("preferred_username"),
        groups: groups
            .into_iter()
            .filter(|g| g.len() <= 128)
            .take(200)
            .collect(),
    })
}

/// Finds, links or (when allowed) creates the member behind an identity.
async fn resolve_member(
    tx: &mut dyn Tx,
    oidc: &OidcConfig,
    who: &Identity,
    now: i64,
) -> ApiResult<Result<MemberRow, Refused>> {
    // The issuer is part of the key: a subject means nothing outside its provider.
    let subject = format!("{}#{}", oidc.issuer, who.subject);
    let mut created = false;
    let mut member = match tx.member_by_oidc_subject(&subject).await? {
        Some(m) => m,
        None => match tx.member_by_email(&who.email).await? {
            // Invited by an admin (or a local account): first SSO sign-in links it.
            Some(m) if m.oidc_subject.is_none() => MemberRow {
                oidc_subject: Some(subject.clone()),
                ..m
            },
            Some(_) => {
                return Ok(Err(refused(
                    "email_taken",
                    "This email address belongs to another single sign-on identity.",
                )));
            }
            None if oidc.auto_provision => {
                let base = match policy::slug(&who.username) {
                    s if s.is_empty() => policy::slug(who.email.split('@').next().unwrap_or("")),
                    s => s,
                };
                let base = if base.is_empty() {
                    "member".to_owned()
                } else {
                    base
                };
                let mut login = base.clone();
                let mut n = 1;
                while tx.member_by_login(&login).await?.is_some() {
                    n += 1;
                    login = format!("{base}-{n}");
                }
                created = true;
                MemberRow {
                    id: new_id(),
                    login,
                    email: who.email.clone(),
                    display_name: String::new(),
                    role: Role::Member,
                    active: true,
                    idp_groups: Vec::new(),
                    created_at: now,
                    last_seen_at: None,
                    password_hash: None,
                    must_change_password: false,
                    totp_secret_sealed: None,
                    totp_confirmed: false,
                    totp_last_step: 0,
                    oidc_subject: Some(subject.clone()),
                    ext: MemberExt::default(),
                }
            }
            None => {
                return Ok(Err(refused(
                    "not_invited",
                    "You have no account in this space. Ask an administrator to add you.",
                )));
            }
        },
    };
    if !member.active {
        return Ok(Err(refused(
            "inactive",
            "Your account in this space is disabled.",
        )));
    }
    // Groups of a SCIM-managed member are what the provider pushed through
    // SCIM; the claim of one sign-in does not replace them.
    if !member.ext.scim {
        member.idp_groups.clone_from(&who.groups);
    }
    if member.display_name.is_empty() {
        member.display_name = if who.name.is_empty() {
            member.login.clone()
        } else {
            who.name.chars().take(128).collect()
        };
    }
    if created {
        tx.member_insert(&member).await?;
        audit::append(
            tx,
            now,
            AuditDraft::server("member.create")
                .member(&member)
                .details(json!({
                    "role": "member",
                    "email": member.email,
                    "by": "oidc auto-provision",
                })),
        )
        .await?;
    } else {
        tx.member_update(&member).await?;
    }
    Ok(Ok(member))
}

async fn fail(
    state: &AppState,
    mut tx: Box<dyn Tx>,
    why: &Refused,
    ip: &str,
    email: Option<&str>,
) -> ApiResult<Response> {
    audit::append(
        tx.as_mut(),
        state.now(),
        AuditDraft::server("member.login.failed").details(json!({
            "method": "oidc",
            "reason": why.code,
            "ip": ip,
            "email": email,
        })),
    )
    .await?;
    tx.commit().await?;
    let mut response = message_page(StatusCode::FORBIDDEN, "Sign-in failed", why.text);
    response
        .headers_mut()
        .insert(header::SET_COOKIE, state_cookie(state, "", 0));
    Ok(response)
}

/// `GET /auth/oidc/callback?code=…&state=…`
pub async fn callback(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Qs(q): Qs<CallbackQuery>,
) -> ApiResult<Response> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let Some(oidc) = space.oidc.clone() else {
        return Err(ApiErr::not_found("single sign-on"));
    };
    let state_value = q.state.unwrap_or_default();
    let from_this_browser = cookie(&headers, STATE_COOKIE)
        .is_some_and(|c| !c.is_empty() && crypto::ct_eq(c.as_bytes(), state_value.as_bytes()));
    let round_trip = tx
        .oidc_state_take(&crypto::token_hash(&state_value))
        .await?
        .filter(|s| s.expires_at > now && from_this_browser);
    let Some(round_trip) = round_trip else {
        return fail(
            &state,
            tx,
            &refused("state", "This sign-in attempt has expired. Start again."),
            &ip,
            None,
        )
        .await;
    };
    // The state is spent whatever happens next.
    tx.commit().await?;
    let tx = state.store.begin().await?;

    if q.error.is_some() {
        let why = refused("provider_error", "The identity provider reported an error.");
        return fail(&state, tx, &why, &ip, None).await;
    }
    let Some(code) = q.code.filter(|c| !c.is_empty()) else {
        let why = refused("no_code", "The identity provider sent no sign-in code.");
        return fail(&state, tx, &why, &ip, None).await;
    };
    let provider_now = match provider(&state, &oidc.issuer, false).await {
        Ok(p) => p,
        Err(e) => {
            tracing::warn!(error = %e, "identity provider unavailable");
            let why = refused(
                "provider_unreachable",
                "The identity provider could not be reached.",
            );
            return fail(&state, tx, &why, &ip, None).await;
        }
    };
    let id_token =
        match exchange_code(&state, &oidc, &provider_now, &code, &round_trip.verifier).await {
            Ok(t) => t,
            Err(why) => return fail(&state, tx, &why, &ip, None).await,
        };
    let mut identity = verify_id_token(&oidc, &provider_now.keys, &id_token, &round_trip.nonce);
    if matches!(&identity, Err(r) if r.code == "unknown_key") {
        // The provider may have rotated its keys since they were cached.
        if let Ok(fresh) = provider(&state, &oidc.issuer, true).await {
            identity = verify_id_token(&oidc, &fresh.keys, &id_token, &round_trip.nonce);
        }
    }
    let identity = match identity {
        Ok(i) => i,
        Err(why) => return fail(&state, tx, &why, &ip, None).await,
    };

    let mut tx = tx;
    let member = match resolve_member(tx.as_mut(), &oidc, &identity, now).await? {
        Ok(m) => m,
        Err(why) => {
            // Start clean: nothing of the refused attempt may be committed
            // together with the audit record.
            drop(tx);
            let tx = state.store.begin().await?;
            return fail(&state, tx, &why, &ip, Some(&identity.email)).await;
        }
    };
    let session = domain::create_session(tx.as_mut(), &space, &member.id, "web", now).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("member.login")
            .member(&member)
            .details(json!({
                "method": "oidc",
                "ip": ip,
                "client": "web",
                "sessionId": session.id,
            })),
    )
    .await?;
    tx.commit().await?;

    let target = match &round_trip.login_id {
        Some(id) => format!("{}?login={}", routes::LOGIN_PAGE, id),
        None => "/".to_owned(),
    };
    let target = escape(&target);
    // Not a 302: the session cookie is SameSite=Strict, and a redirect chain
    // that began at the provider's site would not carry it. A page of our own
    // starts a same-site navigation instead.
    let mut response = html_page(
        StatusCode::OK,
        "Signed in",
        &format!("<meta http-equiv=\"refresh\" content=\"0;url={target}\">"),
        &format!(
            "<main><h1>Signed in</h1><p><a class=\"button\" href=\"{target}\">Continue</a></p></main>"
        ),
    );
    let h = response.headers_mut();
    h.append(
        header::SET_COOKIE,
        session_cookie(&state, &session.token, space.session_ttl_secs),
    );
    h.append(header::SET_COOKIE, state_cookie(&state, "", 0));
    Ok(response)
}
