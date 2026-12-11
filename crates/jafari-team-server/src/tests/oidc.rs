//! Single sign-on against an in-process identity provider: discovery, PKCE,
//! ID token validation, account linking and provisioning.

use std::sync::{Arc, Mutex};

use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use axum::http::{Method, StatusCode};
use axum::routing::{get as route_get, post as route_post};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jafari_team_proto::server_ext::SESSION_COOKIE;
use jafari_team_proto::{
    AuditRecord, LoginPollRequest, LoginPollResponse, LoginStartRequest, LoginStartResponse,
    LoginStatus, Me, Member, MemberInput, Page,
};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::*;

const CLIENT_ID: &str = "jafari-team";
const CLIENT_SECRET: &str = "idp-client-s3cret";

/// What the fake provider will put into the next ID token, and what it saw.
#[derive(Default)]
struct Script {
    claims: Value,
    /// `code_challenge` of the authorization request being answered.
    challenge: String,
    /// Sign with a key that is not in the JWKS.
    rogue_key: bool,
    token_requests: usize,
}

struct Idp {
    issuer: String,
    script: Arc<Mutex<Script>>,
}

fn signing_key() -> (Vec<u8>, Value) {
    let pkcs8 =
        EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
            .unwrap();
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref()).unwrap();
    let point = pair.public_key().as_ref();
    assert_eq!((point.len(), point[0]), (65, 4), "uncompressed P-256 point");
    let jwk = json!({
        "kty": "EC", "crv": "P-256", "use": "sig", "alg": "ES256", "kid": "key-1",
        "x": URL_SAFE_NO_PAD.encode(&point[1..33]),
        "y": URL_SAFE_NO_PAD.encode(&point[33..]),
    });
    (pkcs8.as_ref().to_vec(), jwk)
}

async fn start_idp() -> Idp {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let issuer = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (key, jwk) = signing_key();
    let (rogue, _) = signing_key();
    let script: Arc<Mutex<Script>> = Arc::default();

    let discovery = json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorize"),
        "token_endpoint": format!("{issuer}/token"),
        "jwks_uri": format!("{issuer}/jwks"),
        "token_endpoint_auth_methods_supported": ["client_secret_basic"],
    });
    // One key of a type the server cannot use, next to the real one.
    let jwks = json!({"keys": [{"kty": "FUTURE", "kid": "key-0"}, jwk]});
    let token = {
        let script = script.clone();
        move |headers: axum::http::HeaderMap, body: String| {
            let script = script.clone();
            let (key, rogue) = (key.clone(), rogue.clone());
            async move {
                let form: std::collections::HashMap<String, String> =
                    url::form_urlencoded::parse(body.as_bytes())
                        .into_owned()
                        .collect();
                let mut script = script.lock().unwrap();
                script.token_requests += 1;
                // client_secret_basic, the authorization code, and PKCE.
                let basic = base64::engine::general_purpose::STANDARD
                    .encode(format!("{CLIENT_ID}:{CLIENT_SECRET}"));
                let authorized = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v == format!("Basic {basic}"));
                let verifier = form.get("code_verifier").cloned().unwrap_or_default();
                let pkce = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
                if !authorized
                    || form.get("grant_type").map(String::as_str) != Some("authorization_code")
                    || form.get("code").map(String::as_str) != Some("good-code")
                    || form.get("redirect_uri").map(String::as_str)
                        != Some("https://team.acme.test/auth/oidc/callback")
                    || pkce != script.challenge
                {
                    return (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({"error": "invalid_grant"})),
                    );
                }
                let mut header = Header::new(Algorithm::ES256);
                header.kid = Some("key-1".into());
                let signer = if script.rogue_key { &rogue } else { &key };
                let id_token = jsonwebtoken::encode(
                    &header,
                    &script.claims,
                    &EncodingKey::from_ec_der(signer),
                )
                .unwrap();
                (
                    StatusCode::OK,
                    axum::Json(
                        json!({"access_token": "unused", "token_type": "Bearer", "id_token": id_token}),
                    ),
                )
            }
        }
    };
    let router = axum::Router::new()
        .route(
            "/.well-known/openid-configuration",
            route_get(move || async move { axum::Json(discovery) }),
        )
        .route("/jwks", route_get(move || async move { axum::Json(jwks) }))
        .route("/token", route_post(token));
    tokio::spawn(async move { axum::serve(listener, router).await });
    Idp { issuer, script }
}

async fn configure(app: &App, owner: &Session, idp: &Idp, auto_provision: bool) {
    let mut settings: Value = app
        .call(get(routes::ADMIN_SETTINGS).bearer(&owner.token))
        .await
        .value();
    settings["oidc"] = json!({
        "issuer": idp.issuer,
        "clientId": CLIENT_ID,
        "clientSecret": CLIENT_SECRET,
        "groupsClaim": "groups",
        "autoProvision": auto_provision,
    });
    app.call(send(Method::PUT, routes::ADMIN_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
}

fn claims(idp: &Idp, nonce: &str, sub: &str, email: &str) -> Value {
    let now = jsonwebtoken::get_current_timestamp();
    json!({
        "iss": idp.issuer, "aud": CLIENT_ID, "sub": sub, "exp": now + 300, "iat": now,
        "nonce": nonce, "email": email, "email_verified": true,
        "name": "Dana Example", "preferred_username": "Dana.E", "groups": ["sre", "billing"],
    })
}

struct Redirect {
    state: String,
    nonce: String,
    cookie: String,
}

/// `GET /auth/oidc/start` as a browser, returning what went to the provider.
async fn begin(app: &App, idp: &Idp, login: Option<&str>) -> Redirect {
    let target = match login {
        Some(id) => format!("{}?login={id}", routes::OIDC_START),
        None => routes::OIDC_START.to_owned(),
    };
    let reply = app.call(get(&target)).await.expect(StatusCode::FOUND);
    let location = url::Url::parse(reply.headers["location"].to_str().unwrap()).unwrap();
    assert!(
        location
            .as_str()
            .starts_with(&format!("{}/authorize?", idp.issuer))
    );
    let q: std::collections::HashMap<String, String> =
        location.query_pairs().into_owned().collect();
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["client_id"], CLIENT_ID);
    assert_eq!(
        q["redirect_uri"],
        "https://team.acme.test/auth/oidc/callback"
    );
    assert_eq!(q["code_challenge_method"], "S256");
    assert!(q["scope"].split(' ').any(|s| s == "openid"));
    idp.script
        .lock()
        .unwrap()
        .challenge
        .clone_from(&q["code_challenge"]);
    let set_cookie = reply.headers["set-cookie"].to_str().unwrap();
    assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("SameSite=Lax"));
    Redirect {
        state: q["state"].clone(),
        nonce: q["nonce"].clone(),
        cookie: reply.set_cookie("jts_oidc").unwrap(),
    }
}

/// The callback, from an English browser (the pages follow `Accept-Language`).
async fn finish(app: &App, r: &Redirect, code: &str) -> Reply {
    finish_in(app, r, code, "en-US,en;q=0.9").await
}

async fn finish_in(app: &App, r: &Redirect, code: &str, accept_language: &str) -> Reply {
    let mut call = get(&format!(
        "{}?code={code}&state={}",
        routes::OIDC_CALLBACK,
        r.state
    ))
    .cookie("jts_oidc", &r.cookie);
    call.extra
        .push(("accept-language".into(), accept_language.into()));
    app.call(call).await
}

#[tokio::test]
async fn oidc_sign_in_provisions_links_and_refuses() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    // Not configured: the route does not exist.
    app.call(get(routes::OIDC_START))
        .await
        .expect(StatusCode::NOT_FOUND);
    let idp = start_idp().await;
    configure(&app, &owner, &idp, false).await;

    // ── an invited member signs in and approves a Terminal login ──
    let invited: Member = app
        .call(
            post(
                routes::ADMIN_MEMBERS,
                &MemberInput {
                    login: "dana".into(),
                    email: "dana@acme.test".into(),
                    display_name: String::new(),
                    role: Role::Member,
                    initial_password: None,
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let started: LoginStartResponse = app
        .call(post(
            routes::LOGIN_START,
            &LoginStartRequest {
                client: "terminal".into(),
                client_version: "1.0.0".into(),
            },
        ))
        .await
        .json();
    let login_id = started
        .verification_url
        .split("login=")
        .nth(1)
        .unwrap()
        .to_owned();
    let page = app
        .call(get(&format!("/login?login={login_id}")))
        .await
        .text();
    assert!(page.contains(&format!("/auth/oidc/start?login={login_id}")));

    let round = begin(&app, &idp, Some(&login_id)).await;
    idp.script.lock().unwrap().claims = claims(&idp, &round.nonce, "sub-dana", "Dana@acme.test");
    let done = finish(&app, &round, "good-code")
        .await
        .expect(StatusCode::OK);
    // A page of our own, not a redirect: the Strict cookie must be sent on
    // the navigation that follows.
    assert!(
        done.text()
            .contains(&format!("url=/login?login={login_id}"))
    );
    let cookie = done.set_cookie(SESSION_COOKIE).unwrap();
    assert!(done.headers.get_all("set-cookie").iter().any(|v| {
        let v = v.to_str().unwrap();
        v.starts_with("jts_session=") && v.contains("SameSite=Strict") && v.contains("HttpOnly")
    }));
    let me: Me = app
        .call(get(routes::ME).cookie(SESSION_COOKIE, &cookie))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(me.member.id, invited.id);
    assert_eq!(me.member.idp_groups, ["sre", "billing"]);
    assert_eq!(
        me.member.display_name, "dana",
        "the name an admin gave is kept"
    );

    // Signed in, the person still has to approve the pending login.
    let poll = || async {
        app.call(post(
            routes::LOGIN_POLL,
            &LoginPollRequest {
                poll_token: started.poll_token.clone(),
            },
        ))
        .await
        .json::<LoginPollResponse>()
    };
    assert_eq!(poll().await.status, LoginStatus::Pending);
    let approve_page = app
        .call(get(&format!("/login?login={login_id}&lang=en")).cookie(SESSION_COOKIE, &cookie))
        .await
        .text();
    // Signing in through the provider approves nothing: the page asks for
    // the code and does not show it.
    assert!(approve_page.contains("Approve sign-in") && !approve_page.contains(&started.user_code));
    let csrf = approve_page
        .split("data-csrf=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
        .to_owned();
    app.call(
        post(
            "/api/v1/auth/login/approve",
            &json!({"login": login_id, "approve": true}),
        )
        .cookie(SESSION_COOKIE, &cookie)
        .csrf(&csrf),
    )
    .await
    .expect(StatusCode::BAD_REQUEST);
    assert_eq!(poll().await.status, LoginStatus::Pending);
    app.call(
        post(
            "/api/v1/auth/login/approve",
            &json!({"login": login_id, "approve": true,
                    "userCode": started.user_code.to_lowercase().replace('-', " ")}),
        )
        .cookie(SESSION_COOKIE, &cookie)
        .csrf(&csrf),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    let polled = poll().await;
    assert_eq!(polled.status, LoginStatus::Approved);
    let terminal = polled.session.unwrap();
    let me: Me = app
        .call(get(routes::ME).bearer(&terminal.token))
        .await
        .json();
    assert_eq!(me.member.login, "dana");

    // The groups from the provider drive policies.
    let mut by_group = policy_for_roles("sre: prod", &[], &[Environment::Production]);
    by_group.subjects.idp_groups = vec!["sre".into()];
    app.policy(&owner, &by_group).await;
    let (device, key) = app.register_device(&terminal, "laptop").await;
    app.request_certificate(&terminal, &device, &key)
        .await
        .expect(StatusCode::OK);

    // ── the same person again: found by subject, groups refreshed ──
    let round = begin(&app, &idp, None).await;
    let mut again = claims(&idp, &round.nonce, "sub-dana", "renamed@acme.test");
    again["groups"] = json!("contractors");
    idp.script.lock().unwrap().claims = again;
    let done = finish(&app, &round, "good-code")
        .await
        .expect(StatusCode::OK);
    assert!(done.text().contains("url=/\""));
    let cookie = done.set_cookie(SESSION_COOKIE).unwrap();
    let me: Me = app
        .call(get(routes::ME).cookie(SESSION_COOKIE, &cookie))
        .await
        .json();
    assert_eq!(
        (me.member.id.as_str(), me.member.email.as_str()),
        (invited.id.as_str(), "dana@acme.test")
    );
    assert_eq!(me.member.idp_groups, ["contractors"]);
    // …and with the group gone, so is the access it gave.
    let refused = app.request_certificate(&terminal, &device, &key).await;
    assert_eq!(refused.code(), "no_access");

    // ── refusals ──
    #[track_caller]
    fn refused_with(reply: &Reply, text: &str) {
        assert_eq!(reply.status, StatusCode::FORBIDDEN, "{}", reply.text());
        assert!(reply.text().contains(text), "{}", reply.text());
        assert!(reply.set_cookie(SESSION_COOKIE).is_none());
    }
    // A stranger, while auto-provisioning is off.
    let round = begin(&app, &idp, None).await;
    idp.script.lock().unwrap().claims = claims(&idp, &round.nonce, "sub-eve", "eve@elsewhere.test");
    refused_with(
        &finish(&app, &round, "good-code").await,
        "no account in this space",
    );
    // The same refusal in a Kazakh browser.
    let round = begin(&app, &idp, None).await;
    idp.script.lock().unwrap().claims = claims(&idp, &round.nonce, "sub-eve", "eve@elsewhere.test");
    let kk = finish_in(&app, &round, "good-code", "kk-KZ,ru;q=0.8").await;
    refused_with(&kk, "Бұл кеңістікте сіздің есептік жазбаңыз жоқ");
    assert!(kk.text().contains("<html lang=\"kk\">") && kk.text().contains("Кіру сәтсіз аяқталды"));
    // A state value is good for one callback.
    refused_with(&finish(&app, &round, "good-code").await, "expired");
    // Someone else's callback URL in this browser (no matching cookie).
    let round = begin(&app, &idp, None).await;
    idp.script.lock().unwrap().claims = claims(&idp, &round.nonce, "sub-dana", "dana@acme.test");
    let foreign = app
        .call(get(&format!(
            "{}?code=good-code&state={}",
            routes::OIDC_CALLBACK,
            round.state
        )))
        .await;
    // No `Accept-Language`: the page is in Russian.
    refused_with(&foreign, "Срок этой попытки входа истёк");
    // The provider refuses the code.
    let round = begin(&app, &idp, None).await;
    refused_with(&finish(&app, &round, "stolen-code").await, "did not accept");
    // ID tokens that must not pass.
    type Tamper = fn(&mut Value, &mut Script);
    let cases: [(&str, Tamper); 7] = [
        ("replayed nonce", |c, _| c["nonce"] = json!("another-round")),
        ("other audience", |c, _| {
            c["aud"] = json!("some-other-client")
        }),
        ("other issuer", |c, _| {
            c["iss"] = json!("https://evil.example")
        }),
        ("expired", |c, _| {
            c["exp"] = json!(jsonwebtoken::get_current_timestamp() - 3600)
        }),
        ("unsigned by the provider", |_, s| s.rogue_key = true),
        ("several audiences, not ours as azp", |c, _| {
            c["aud"] = json!([CLIENT_ID, "other"]);
            c["azp"] = json!("other");
        }),
        ("unverified email", |c, _| {
            c["email_verified"] = json!(false)
        }),
    ];
    for (name, tamper) in cases {
        let round = begin(&app, &idp, None).await;
        {
            let mut script = idp.script.lock().unwrap();
            let mut c = claims(&idp, &round.nonce, "sub-dana", "dana@acme.test");
            tamper(&mut c, &mut script);
            script.claims = c;
        }
        let reply = finish(&app, &round, "good-code").await;
        idp.script.lock().unwrap().rogue_key = false;
        assert_eq!(
            reply.status,
            StatusCode::FORBIDDEN,
            "{name}: {}",
            reply.text()
        );
        assert!(reply.set_cookie(SESSION_COOKIE).is_none(), "{name}");
    }
    // A deactivated member.
    app.call(
        send(
            Method::PATCH,
            &path(routes::ADMIN_MEMBER, &invited.id),
            &json!({"displayName": null, "role": null, "active": false}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let round = begin(&app, &idp, None).await;
    idp.script.lock().unwrap().claims = claims(&idp, &round.nonce, "sub-dana", "dana@acme.test");
    refused_with(&finish(&app, &round, "good-code").await, "disabled");

    // ── auto-provisioning ──
    configure(&app, &owner, &idp, true).await;
    let round = begin(&app, &idp, None).await;
    idp.script.lock().unwrap().claims = claims(&idp, &round.nonce, "sub-eve", "eve@elsewhere.test");
    let done = finish(&app, &round, "good-code")
        .await
        .expect(StatusCode::OK);
    let me: Me = app
        .call(get(routes::ME).cookie(SESSION_COOKIE, &done.set_cookie(SESSION_COOKIE).unwrap()))
        .await
        .json();
    assert_eq!(
        (me.member.login.as_str(), me.member.role),
        ("dana-e", Role::Member)
    );
    assert_eq!(me.member.email, "eve@elsewhere.test");
    // The same email under another subject is not the same person.
    let round = begin(&app, &idp, None).await;
    idp.script.lock().unwrap().claims =
        claims(&idp, &round.nonce, "sub-impostor", "eve@elsewhere.test");
    refused_with(
        &finish(&app, &round, "good-code").await,
        "another single sign-on identity",
    );

    let log: Page<AuditRecord> = app
        .call(
            get(&format!(
                "{}?kind=member.login.failed&limit=500",
                routes::ADMIN_AUDIT
            ))
            .bearer(&owner.token),
        )
        .await
        .json();
    let reasons: Vec<&str> = log
        .items
        .iter()
        .filter_map(|r| r.details["reason"].as_str())
        .collect();
    for reason in [
        "not_invited",
        "state",
        "code_rejected",
        "nonce",
        "token_invalid",
        "authorized_party",
        "email_unverified",
        "inactive",
        "email_taken",
    ] {
        assert!(
            reasons.contains(&reason),
            "{reason} missing from {reasons:?}"
        );
    }
    let provisioned: Page<AuditRecord> = app
        .call(get(&format!("{}?kind=member.create", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(provisioned.items[0].details["by"], "oidc auto-provision");
    assert!(idp.script.lock().unwrap().token_requests >= 10);
}
