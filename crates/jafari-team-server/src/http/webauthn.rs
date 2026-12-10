//! Security keys (WebAuthn) for local accounts: registration and removal by
//! the member, and sign-in with a key in place of the TOTP code
//! (`jafari_team_proto::webauthn`). The verification itself is in
//! `crate::webauthn`.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use jafari_team_proto::listing::ListParams;
use jafari_team_proto::server_ext::LocalLoginStatus;
use jafari_team_proto::webauthn::{
    MAX_KEYS, WebauthnAuthenticatorSelection, WebauthnCreationOptions,
    WebauthnCredentialDescriptor, WebauthnCredentialParam, WebauthnKey, WebauthnLoginChallenge,
    WebauthnLoginRequest, WebauthnRegisterFinish, WebauthnRegisterStart,
    WebauthnRegistrationChallenge, WebauthnRelyingParty, WebauthnRequestOptions,
    WebauthnUserEntity, routes,
};
use serde_json::json;

use super::auth::{
    account_failure, account_key, complete_local_login, ip_refuses, local_answer, login_failed,
    throttle_check, totp_purpose,
};
use super::listing::{Key, Listed, Lister, listed};
use super::{Auth, Body, ClientIp, Qs};
use crate::audit::{self, AuditDraft};
use crate::error::{ApiErr, ApiResult};
use crate::model::{MemberRow, WebauthnChallengeRow, WebauthnCredRow};
use crate::notify::{self, Notice, SEVERITY_WARNING};
use crate::webauthn::{
    self as rp_core, ALG_ES256, CHALLENGE_TTL_SECS, CredentialKey, RelyingParty, TIMEOUT_MS,
    WebauthnError, b64, challenge_hash, unb64,
};
use crate::{AppState, crypto, domain, password};

const PURPOSE_LOGIN: &str = "login";
const PURPOSE_REGISTER: &str = "register";
/// Unanswered challenges kept per member (older ones are dropped).
const MAX_OPEN_CHALLENGES: usize = 5;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(routes::LOGIN_WEBAUTHN, post(login))
        .route(routes::MY_KEYS, get(list))
        .route(routes::REGISTER_START, post(register_start))
        .route(routes::REGISTER_FINISH, post(register_finish))
        .route(routes::MY_KEY, delete(remove))
}

/// This server as a relying party: the public URL's host and origin.
pub fn relying_party(state: &AppState) -> RelyingParty {
    let origin = url::Url::parse(&state.config.public_url)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_else(|_| state.config.public_url.clone());
    RelyingParty {
        id: state.config.public_host(),
        origin,
        require_uv: state.config.webauthn_require_uv,
    }
}

fn user_verification(state: &AppState) -> String {
    if state.config.webauthn_require_uv {
        "required"
    } else {
        "preferred"
    }
    .to_owned()
}

fn descriptors(member: &MemberRow) -> Vec<WebauthnCredentialDescriptor> {
    member
        .ext
        .webauthn
        .iter()
        .map(|k| WebauthnCredentialDescriptor {
            kind: "public-key".into(),
            id: k.credential_id.clone(),
        })
        .collect()
}

fn key_out(k: &WebauthnCredRow) -> WebauthnKey {
    WebauthnKey {
        id: k.id.clone(),
        name: k.name.clone(),
        algorithm: if k.alg == ALG_ES256 { "ES256" } else { "EdDSA" }.into(),
        user_verified: k.user_verified,
        created_at: k.created_at,
        last_used_at: k.last_used_at,
    }
}

/// Stores a fresh challenge (hashed) on the member; the caller saves it.
fn new_challenge(
    member: &mut MemberRow,
    purpose: &str,
    login: Option<&str>,
    now: i64,
) -> ApiResult<Vec<u8>> {
    let challenge = crypto::random_bytes::<32>()?.to_vec();
    let open = &mut member.ext.webauthn_challenges;
    open.retain(|c| c.expires_at > now);
    while open.len() >= MAX_OPEN_CHALLENGES {
        open.remove(0);
    }
    open.push(WebauthnChallengeRow {
        hash: challenge_hash(&challenge),
        purpose: purpose.to_owned(),
        expires_at: now + CHALLENGE_TTL_SECS,
        login: login.map(str::to_owned),
    });
    Ok(challenge)
}

/// Takes the challenge a client-data JSON answers off the member: a
/// challenge is gone after its first use, right or wrong. `None` when it is
/// unknown, of another purpose or expired.
fn take_challenge(
    member: &mut MemberRow,
    client_data: &[u8],
    purpose: &str,
    now: i64,
) -> Option<(Vec<u8>, WebauthnChallengeRow)> {
    let challenge = rp_core::client_challenge(client_data).ok()?;
    let hash = challenge_hash(&challenge);
    let open = &mut member.ext.webauthn_challenges;
    let found = open
        .iter()
        .position(|c| crypto::ct_eq(c.hash.as_bytes(), hash.as_bytes()))
        .map(|i| open.remove(i));
    open.retain(|c| c.expires_at > now);
    found
        .filter(|c| c.purpose == purpose && c.expires_at > now)
        .map(|c| (challenge, c))
}

/// The challenge of a sign-in, issued by `LOGIN_LOCAL` once the password
/// was right (auth.rs). The caller saves the member.
pub fn issue_login_challenge(
    state: &AppState,
    member: &mut MemberRow,
    login: Option<&str>,
    now: i64,
) -> ApiResult<WebauthnLoginChallenge> {
    let challenge = new_challenge(member, PURPOSE_LOGIN, login, now)?;
    Ok(WebauthnLoginChallenge {
        public_key: WebauthnRequestOptions {
            challenge: b64(&challenge),
            rp_id: relying_party(state).id,
            timeout: TIMEOUT_MS,
            user_verification: user_verification(state),
            allow_credentials: descriptors(member),
        },
    })
}

fn decode(field: &str) -> Option<Vec<u8>> {
    if field.len() > 128 * 1024 {
        return None;
    }
    unb64(field)
}

/// `POST /api/v1/auth/local/webauthn`: the second step of a local sign-in
/// with a security key instead of the TOTP code.
pub async fn login(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    Body(req): Body<WebauthnLoginRequest>,
) -> ApiResult<Response> {
    if !state.config.local_login {
        return Err(ApiErr::forbidden(
            "local accounts are disabled; use single sign-on",
        ));
    }
    let email = req.email.trim().to_owned();
    if email.is_empty() || email.len() > 254 {
        return Err(ApiErr::bad_credentials());
    }
    let now = state.now();
    let mut tx = state.store.begin().await?;
    ip_refuses(tx.as_mut(), &ip, &email, now).await?;
    throttle_check(tx.as_mut(), &account_key(&email), now).await?;
    let found = tx.member_by_email(&email).await?;
    let Some(mut member) = found
        .clone()
        .filter(|m| m.active && m.password_hash.is_some())
    else {
        return Err(login_failed(tx, now, &ip, &email, found.as_ref(), "webauthn").await);
    };

    let r = &req.credential.response;
    let decoded = (
        decode(&r.client_data_json),
        decode(&r.authenticator_data),
        decode(&r.signature),
        decode(&req.credential.id),
    );
    let (Some(client_data), Some(auth_data), Some(signature), Some(credential_id)) = decoded else {
        return Err(login_failed(tx, now, &ip, &email, Some(&member), "webauthn").await);
    };
    let login_id = req.login.as_deref().filter(|l| !l.is_empty());
    let taken = take_challenge(&mut member, &client_data, PURPOSE_LOGIN, now)
        // A challenge issued for one pending login answers no other.
        .filter(|(_, row)| row.login.as_deref() == login_id);
    let Some((challenge, _)) = taken else {
        tx.member_update(&member).await?;
        return Err(login_failed(tx, now, &ip, &email, Some(&member), "webauthn").await);
    };
    let wanted = b64(&credential_id);
    let Some(index) = member
        .ext
        .webauthn
        .iter()
        .position(|k| k.credential_id == wanted)
    else {
        tx.member_update(&member).await?;
        return Err(login_failed(tx, now, &ip, &email, Some(&member), "webauthn").await);
    };
    let stored = member.ext.webauthn[index].clone();
    let key = CredentialKey {
        alg: stored.alg,
        raw: unb64(&stored.public_key).ok_or_else(|| ApiErr::internal("stored key"))?,
    };
    let outcome = rp_core::verify_assertion(
        &relying_party(&state),
        &challenge,
        &key,
        stored.sign_count,
        &client_data,
        &auth_data,
        &signature,
    );
    let assertion = match outcome {
        Ok(a) => a,
        Err(WebauthnError::CounterRegression { stored: was, got }) => {
            // A signature counter that goes back means two authenticators
            // hold the same key: one of them is a copy.
            tx.member_update(&member).await?;
            let details = json!({
                "keyId": stored.id,
                "name": stored.name,
                "storedCounter": was,
                "presentedCounter": got,
                "ip": ip,
            });
            audit::append(
                tx.as_mut(),
                now,
                AuditDraft::server("member.webauthn.counter_regression")
                    .member(&member)
                    .details(details.clone()),
            )
            .await?;
            notify::raise(
                tx.as_mut(),
                now,
                Notice::new(
                    "member.webauthn.counter_regression",
                    SEVERITY_WARNING,
                    format!(
                        "A security key of {} answered with an old counter: it may be cloned",
                        member.login
                    ),
                )
                .member(&member.id)
                .details(details),
            )
            .await?;
            return Err(
                login_failed(tx, now, &ip, &email, Some(&member), "webauthn_counter").await,
            );
        }
        Err(_) => {
            tx.member_update(&member).await?;
            return Err(login_failed(tx, now, &ip, &email, Some(&member), "webauthn").await);
        }
    };
    if member.must_change_password {
        tx.member_update(&member).await?;
        tx.commit().await?;
        return Ok(Json(local_answer(LocalLoginStatus::PasswordChangeRequired)).into_response());
    }
    let k = &mut member.ext.webauthn[index];
    k.sign_count = assertion.sign_count;
    k.last_used_at = Some(now);
    let space = domain::space(tx.as_mut()).await?;
    complete_local_login(
        &state, tx, member, &space, &ip, &email, login_id, "webauthn", false, now,
    )
    .await
}

/// Registering and removing keys: the member's own browser session, for a
/// local account. A console session opened from Terminal (hand-off) adds
/// no factors.
fn own_browser_session(auth: &Auth) -> ApiResult<()> {
    if !auth.via_cookie || auth.session.client == domain::HANDOFF_CLIENT {
        return Err(ApiErr::forbidden(
            "security keys are added in the web console signed in with your password",
        ));
    }
    if auth.member.password_hash.is_none() {
        return Err(ApiErr::forbidden(
            "security keys are for local accounts; single sign-on accounts use the identity \
             provider's",
        ));
    }
    Ok(())
}

/// `GET /api/v1/me/webauthn[?page=…]`: the caller's own keys, all of them or a
/// page (sort columns, search fields and tags: `jafari_team_proto::listing`).
pub async fn list(
    State(state): State<AppState>,
    auth: Auth,
    Qs(p): Qs<ListParams>,
) -> ApiResult<Listed<WebauthnKey>> {
    let mut tx = state.store.begin().await?;
    let member = tx
        .member_get(&auth.member.id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    let rows: Vec<WebauthnKey> = member.ext.webauthn.iter().map(key_out).collect();
    let lister = Lister::new()
        .search(|k: &WebauthnKey| vec![k.name.clone(), k.algorithm.clone()])
        .sort("name", |k| Key::text(&k.name))
        .sort("added", |k| Key::num(k.created_at))
        .sort("used", |k| Key::opt_num(k.last_used_at))
        .tags(|k, t| {
            t.add_if(k.user_verified, "verified");
            t.add_if(k.last_used_at.is_none(), "never");
        });
    listed(rows, &p, lister)
}

pub async fn register_start(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<WebauthnRegisterStart>,
) -> ApiResult<Json<WebauthnRegistrationChallenge>> {
    own_browser_session(&auth)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut member = tx
        .member_lock(&auth.member.id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    if !member.totp_confirmed {
        return Err(ApiErr::conflict(
            "set up the authenticator app first: a security key is added next to it",
        ));
    }
    if member.ext.webauthn.len() >= MAX_KEYS {
        return Err(ApiErr::conflict(format!(
            "at most {MAX_KEYS} security keys: remove one first"
        )));
    }
    // Step-up: a session alone (a stolen cookie) must not add a factor.
    let key = account_key(&member.email);
    throttle_check(tx.as_mut(), &key, now).await?;
    let sealed = member
        .totp_secret_sealed
        .clone()
        .ok_or_else(|| ApiErr::internal("confirmed TOTP without a secret"))?;
    let secret = state.secrets.open(&totp_purpose(&member.id), &sealed)?;
    match password::totp_verify(&secret, req.totp.trim(), now, member.totp_last_step) {
        Some(step) => member.totp_last_step = step,
        None => {
            account_failure(tx.as_mut(), &key, now).await?;
            tx.commit().await?;
            return Err(ApiErr::invalid(
                "the authenticator code is wrong or was used already",
            ));
        }
    }
    let challenge = new_challenge(&mut member, PURPOSE_REGISTER, None, now)?;
    let space = domain::space(tx.as_mut()).await?;
    let rp = relying_party(&state);
    let options = WebauthnCreationOptions {
        challenge: b64(&challenge),
        rp: WebauthnRelyingParty {
            id: rp.id,
            name: space.name,
        },
        user: WebauthnUserEntity {
            id: b64(member.id.as_bytes()),
            name: member.email.clone(),
            display_name: member.display_name.clone(),
        },
        pub_key_cred_params: vec![
            WebauthnCredentialParam {
                kind: "public-key".into(),
                alg: -8,
            },
            WebauthnCredentialParam {
                kind: "public-key".into(),
                alg: -7,
            },
        ],
        timeout: TIMEOUT_MS,
        attestation: "none".into(),
        authenticator_selection: WebauthnAuthenticatorSelection {
            user_verification: user_verification(&state),
            resident_key: "discouraged".into(),
            require_resident_key: false,
        },
        exclude_credentials: descriptors(&member),
    };
    tx.member_update(&member).await?;
    tx.commit().await?;
    Ok(Json(WebauthnRegistrationChallenge {
        public_key: options,
    }))
}

fn clean_name(name: &str) -> Option<String> {
    let name: String = name.trim().chars().filter(|c| !c.is_control()).collect();
    (!name.is_empty() && name.chars().count() <= 64).then_some(name)
}

pub async fn register_finish(
    State(state): State<AppState>,
    auth: Auth,
    Body(req): Body<WebauthnRegisterFinish>,
) -> ApiResult<Json<WebauthnKey>> {
    own_browser_session(&auth)?;
    let name =
        clean_name(&req.name).ok_or_else(|| ApiErr::invalid("name the key: 1-64 characters"))?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut member = tx
        .member_lock(&auth.member.id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    let r = &req.credential.response;
    let (Some(client_data), Some(attestation)) =
        (decode(&r.client_data_json), decode(&r.attestation_object))
    else {
        return Err(ApiErr::invalid("the key's answer is not base64url"));
    };
    let Some((challenge, _)) = take_challenge(&mut member, &client_data, PURPOSE_REGISTER, now)
    else {
        tx.member_update(&member).await?;
        tx.commit().await?;
        return Err(ApiErr::invalid(
            "the registration expired or was finished already: start again",
        ));
    };
    let verified = rp_core::verify_registration(
        &relying_party(&state),
        &challenge,
        &client_data,
        &attestation,
    );
    let fresh = match verified {
        Ok(c) => c,
        Err(e) => {
            tx.member_update(&member).await?;
            tx.commit().await?;
            return Err(ApiErr::invalid(format!("the key was not added: {e}")));
        }
    };
    let credential_id = b64(&fresh.credential_id);
    if decode(&req.credential.id).is_none_or(|id| id != fresh.credential_id) {
        tx.member_update(&member).await?;
        tx.commit().await?;
        return Err(ApiErr::invalid(
            "the credential id does not match the key's data",
        ));
    }
    if member
        .ext
        .webauthn
        .iter()
        .any(|k| k.credential_id == credential_id)
    {
        return Err(ApiErr::conflict("this key is registered already"));
    }
    if member.ext.webauthn.len() >= MAX_KEYS {
        return Err(ApiErr::conflict(format!(
            "at most {MAX_KEYS} security keys: remove one first"
        )));
    }
    let row = WebauthnCredRow {
        id: domain::new_id(),
        credential_id,
        name,
        alg: fresh.key.alg,
        public_key: b64(&fresh.key.raw),
        sign_count: fresh.sign_count,
        user_verified: fresh.user_verified,
        created_at: now,
        last_used_at: None,
    };
    member.ext.webauthn.push(row.clone());
    tx.member_update(&member).await?;
    let out = key_out(&row);
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("member.webauthn.register")
            .member(&member)
            .details(json!({
                "keyId": out.id,
                "name": out.name,
                "algorithm": out.algorithm,
                "userVerified": out.user_verified,
                "attestation": fresh.attestation_format,
                "sessionId": auth.session.id,
            })),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(out))
}

pub async fn remove(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut member = tx
        .member_lock(&auth.member.id)
        .await?
        .ok_or_else(|| ApiErr::not_found("member"))?;
    let index = member
        .ext
        .webauthn
        .iter()
        .position(|k| k.id == id)
        .ok_or_else(|| ApiErr::not_found("security key"))?;
    let gone = member.ext.webauthn.remove(index);
    tx.member_update(&member).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("member.webauthn.remove")
            .member(&member)
            .details(json!({"keyId": gone.id, "name": gone.name, "sessionId": auth.session.id})),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
