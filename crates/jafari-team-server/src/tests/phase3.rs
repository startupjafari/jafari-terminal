//! Phase 3: CA keys in an HSM (gated SoftHSM2 run), the per-CA issuance
//! limit and WebAuthn for local accounts.

use std::time::Duration;

use axum::http::StatusCode;
use jafari_team_ca::ssh_key::{Certificate, HashAlg, PublicKey};
use jafari_team_proto::{CaInfo, Environment, IssuedCertificate, Role, phase2::routes as p};
use serde_json::json;

use super::*;
use crate::ca;
use crate::config::{CaBackend, Pkcs11Settings};
use crate::model::CaRow;

/// Waits for a record the server writes from a background task.
async fn audit_kinds(store: &MemStore) -> Vec<String> {
    store
        .with(|s| s.audit.iter().map(|r| r.kind.clone()).collect())
        .await
}

async fn wait_for_audit(store: &MemStore, kind: &str) -> usize {
    for _ in 0..200 {
        let n = audit_kinds(store)
            .await
            .iter()
            .filter(|k| *k == kind)
            .count();
        if n > 0 {
            return n;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    0
}

async fn app_with(config: Config) -> (App, MemStore) {
    let store = MemStore::new();
    let app = App::over(Arc::new(store.clone()), config).await;
    (app, store)
}

/// A member with a device and a policy that gives it a certificate.
async fn cert_holder(app: &App) -> (Session, Device, jafari_team_ca::ssh_key::PrivateKey) {
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("everyone", &[Role::Member], &[Environment::Testing]),
    )
    .await;
    let (_, session) = app.member("alice", Role::Member).await;
    let (device, key) = app.register_device(&session, "laptop").await;
    (session, device, key)
}

fn signed_by(issued: &IssuedCertificate, ca_public: &str) -> bool {
    let cert = Certificate::from_openssh(&issued.certificate).unwrap();
    let ca = PublicKey::from_openssh(ca_public).unwrap();
    cert.signature_key() == ca.key_data()
}

#[tokio::test]
async fn sealed_backend_is_the_default_and_never_opens_an_hsm_row() {
    let (app, store) = App::new().await;
    let cas = store.with(|s| s.cas.clone()).await;
    assert!(
        cas.iter()
            .all(|c| c.signer == ca::SIGNER_FILE && c.signer_ref.is_none())
    );
    // A row that says "in an HSM" is never opened as anything else.
    let mut hsm_row: CaRow = cas[0].clone();
    hsm_row.signer = ca::SIGNER_PKCS11.into();
    hsm_row.signer_ref =
        Some(r#"{"v":1,"token":"t","label":"l","id":"01","alg":"ed25519"}"#.into());
    hsm_row.created_at += 10;
    let e = match app
        .state
        .signers
        .for_kind(&app.state.secrets, &[hsm_row], &cas[0].kind)
    {
        Ok(_) => panic!("an HSM row must not open with the sealed backend"),
        Err(e) => e,
    };
    assert_eq!(e.status, StatusCode::INTERNAL_SERVER_ERROR);
    // The start-up check passes for sealed keys.
    app.state.signers.check(&app.state.secrets, &cas).unwrap();
    // With another secret (a restore with the wrong one) it says so.
    let wrong =
        crate::crypto::SecretBox::from_secret("not-the-secret-0123456789abcdef0123").unwrap();
    let e = app.state.signers.check(&wrong, &cas).unwrap_err();
    assert!(
        e.message.contains("CA key (SHA256:") && e.message.contains("wrong server secret"),
        "{}",
        e.message
    );
}

#[tokio::test]
async fn issuance_limit_refuses_and_raises_one_alarm_per_minute() {
    let mut config = test_config("https://team.acme.test", None);
    config.ca_issue_limit_per_minute = 1;
    let (app, store) = app_with(config).await;
    let (session, device, key) = cert_holder(&app).await;

    app.request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK);
    let refused = app
        .request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(refused.code(), "rate_limited");
    assert_eq!(wait_for_audit(&store, "ca.issuance.limited").await, 1);
    // Refused again in the same minute: no second alarm.
    app.request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::TOO_MANY_REQUESTS);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let kinds = audit_kinds(&store).await;
    assert_eq!(
        kinds.iter().filter(|k| *k == "ca.issuance.limited").count(),
        1
    );
    let notes = store
        .with(|s| {
            s.records
                .iter()
                .filter(|(kind, _, data, _)| {
                    kind == "notification" && data.contains("ca.issuance.limited")
                })
                .count()
        })
        .await;
    assert_eq!(notes, 1, "one critical notification");
    // The next minute signs again.
    app.state.clock.advance(ca::ISSUE_WINDOW_SECS + 1);
    app.request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK);
}

#[tokio::test]
async fn host_ca_rotation_is_not_held_back_by_the_issuance_limit() {
    let mut config = test_config("https://team.acme.test", None);
    config.ca_issue_limit_per_minute = 1;
    let (app, _) = app_with(config).await;
    let owner = app.owner_session().await;
    super::control::enrolled(
        &app,
        &owner,
        &server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    app.state.clock.advance(ca::ISSUE_WINDOW_SECS + 1);
    super::control::enrolled(
        &app,
        &owner,
        &server_input("web-2", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    // Both servers are re-signed by the new host CA at once.
    let after: Vec<CaInfo> = app
        .call(post(p::ADMIN_CA_ROTATE, &json!({"kind": "host"})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(after.iter().filter(|c| c.kind == "host").count(), 2);
}

// ───────────────────────── SoftHSM2 (gated) ─────────────────────────

/// A fresh SoftHSM2 token, when `JAFARI_TEAM_TEST_PKCS11_MODULE` (and the
/// module's own `SOFTHSM2_CONF`) are set.
fn scratch_token() -> Option<(String, String, String)> {
    use cryptoki::context::{CInitializeArgs, CInitializeFlags, Pkcs11};
    use cryptoki::session::UserType;
    use cryptoki::types::AuthPin;
    let Ok(module) = std::env::var("JAFARI_TEAM_TEST_PKCS11_MODULE") else {
        eprintln!("skipped: set JAFARI_TEAM_TEST_PKCS11_MODULE to run the HSM tests");
        return None;
    };
    let label = format!("srv-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let pin = "server-test-pin".to_owned();
    let ctx = Pkcs11::new(&module).unwrap();
    match ctx.initialize(CInitializeArgs::new(CInitializeFlags::OS_LOCKING_OK)) {
        Ok(()) => {}
        Err(cryptoki::error::Error::Pkcs11(
            cryptoki::error::RvError::CryptokiAlreadyInitialized,
            _,
        )) => {}
        Err(e) => panic!("{e}"),
    }
    let free = ctx
        .get_slots_with_token()
        .unwrap()
        .into_iter()
        .find(|s| !ctx.get_token_info(*s).unwrap().token_initialized())
        .expect("a free slot");
    let so = AuthPin::from("server-test-so".to_owned());
    ctx.init_token(free, &so, &label).unwrap();
    let s = ctx.open_rw_session(free).unwrap();
    s.login(UserType::So, Some(&so)).unwrap();
    s.init_pin(&AuthPin::from(pin.clone())).unwrap();
    s.logout().unwrap();
    Some((module, label, pin))
}

fn hsm_config(module: &str, token: &str, pin: &str) -> Config {
    let mut config = test_config("https://team.acme.test", None);
    config.ca_backend = CaBackend::Pkcs11(Pkcs11Settings {
        token: jafari_team_ca::pkcs11::TokenConfig {
            module: module.into(),
            token: jafari_team_ca::pkcs11::TokenRef::Label(token.into()),
            pin: zeroize::Zeroizing::new(pin.into()),
        },
        key_type: None,
        user_ca_label: "user-ca".into(),
        host_ca_label: "host-ca".into(),
    });
    config
}

#[tokio::test]
async fn hsm_backed_cas_sign_rotate_and_survive_a_restart() {
    let Some((module, token, pin)) = scratch_token() else {
        return;
    };
    let (app, store) = app_with(hsm_config(&module, &token, &pin)).await;
    let cas = store.with(|s| s.cas.clone()).await;
    assert_eq!(cas.len(), 2);
    for c in &cas {
        assert_eq!(c.signer, ca::SIGNER_PKCS11);
        assert!(
            c.sealed_key.is_empty(),
            "nothing sealed: the key is in the token"
        );
        let reference = c.signer_ref.as_deref().unwrap();
        assert!(
            reference.contains(&format!("\"token\":\"{token}\"")),
            "{reference}"
        );
    }
    app.state.signers.check(&app.state.secrets, &cas).unwrap();
    let user_ca = cas.iter().find(|c| c.kind == "user").unwrap().clone();

    let (session, device, key) = cert_holder(&app).await;
    let first: IssuedCertificate = app
        .request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(signed_by(&first, &user_ca.public_key));

    // Rotation: the new key is generated in the token, under the label
    // plus a suffix, and signs from now on.
    let owner = app.owner_session().await;
    let after: Vec<CaInfo> = app
        .call(post(p::ADMIN_CA_ROTATE, &json!({"kind": "user"})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let signing = after
        .iter()
        .find(|c| c.kind == "user" && c.state == "signing")
        .unwrap();
    assert_eq!(signing.signer, "pkcs11");
    assert_ne!(signing.fingerprint, user_ca.fingerprint);
    let rows = store.with(|s| s.cas.clone()).await;
    let fresh = rows.iter().find(|c| c.id == signing.id).unwrap();
    assert!(
        fresh
            .signer_ref
            .as_deref()
            .unwrap()
            .contains("\"label\":\"user-ca-")
    );
    app.state.clock.advance(5);
    let second: IssuedCertificate = app
        .request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(signed_by(&second, &signing.public_key));
    let log = super::access::audit_log(&app, &owner.token, "kind=ca.rotate.start").await;
    assert_eq!(log.items[0].details["hsmKey"]["token"], json!(token));

    // Another node (or a restart): a new state over the same rows opens the
    // keys from the token again, nothing is cached in the database.
    let node2 = AppState::new(Arc::new(store.clone()), hsm_config(&module, &token, &pin)).unwrap();
    node2.signers.check(&node2.secrets, &rows).unwrap();
    let (signer, _) = node2
        .signers
        .for_kind(&node2.secrets, &rows, "user")
        .unwrap();
    assert_eq!(
        signer.public_key().fingerprint(HashAlg::Sha256).to_string(),
        signing.fingerprint
    );
    // (A wrong PIN is checked in jafari-team-ca: within one process the
    // token's login is shared, so it cannot be shown again here.)

    // `init` on another database with the same token uses the keys already
    // under the configured labels instead of generating new ones.
    let (again, store2) = app_with(hsm_config(&module, &token, &pin)).await;
    let reused = store2.with(|s| s.cas.clone()).await;
    let reused_user = reused.iter().find(|c| c.kind == "user").unwrap();
    assert_eq!(reused_user.fingerprint, user_ca.fingerprint);
    drop(again);
}

// ───────────────────────── WebAuthn ─────────────────────────

mod webauthn_flow {
    use jafari_team_proto::LocalLoginRequest;
    use jafari_team_proto::server_ext::{
        LocalLoginResponse, LocalLoginStatus, LocalPasswordChangeRequest, SESSION_COOKIE,
        routes as x,
    };
    use jafari_team_proto::webauthn::{
        WebauthnAssertionCredential, WebauthnAssertionResponse, WebauthnAttestationResponse,
        WebauthnKey, WebauthnLoginRequest, WebauthnRegisterFinish, WebauthnRegisterStart,
        WebauthnRegistrationChallenge, WebauthnRegistrationCredential, routes as w,
    };

    use super::*;
    use crate::model::WebauthnCredRow;
    use crate::webauthn::testkit::Authenticator;
    use crate::webauthn::{RelyingParty, b64, unb64};

    fn rp() -> RelyingParty {
        RelyingParty {
            id: "team.acme.test".into(),
            origin: "https://team.acme.test".into(),
            require_uv: false,
        }
    }

    struct Browser {
        cookie: String,
        csrf: String,
        totp: Vec<u8>,
    }

    fn sign_in(password: &str, totp: Option<String>, login: Option<&str>) -> Call {
        post(
            routes::LOGIN_LOCAL,
            &LocalLoginRequest {
                email: OWNER_EMAIL.into(),
                password: password.into(),
                totp,
                login: login.map(str::to_owned),
            },
        )
    }

    /// The owner changes the initial password, enrols TOTP and is signed in
    /// in a browser.
    async fn owner_browser(app: &App) -> Browser {
        app.call(post(
            x::LOCAL_PASSWORD,
            &LocalPasswordChangeRequest {
                email: OWNER_EMAIL.into(),
                current_password: OWNER_INITIAL_PASSWORD.into(),
                new_password: OWNER_PASSWORD.into(),
                totp: None,
            },
        ))
        .await
        .expect(StatusCode::NO_CONTENT);
        let r: LocalLoginResponse = app
            .call(sign_in(OWNER_PASSWORD, None, None))
            .await
            .expect(StatusCode::OK)
            .json();
        let totp = base32_decode(&r.totp_enrollment.unwrap().secret);
        let reply = app
            .call(sign_in(
                OWNER_PASSWORD,
                Some(super::super::login::code_now(app, &totp)),
                None,
            ))
            .await
            .expect(StatusCode::OK);
        let cookie = reply.set_cookie(SESSION_COOKIE).unwrap();
        let body: LocalLoginResponse = reply.json();
        assert!(body.webauthn.is_none(), "no keys yet: no challenge");
        app.state.clock.advance(31);
        Browser {
            cookie,
            csrf: body.csrf_token.unwrap(),
            totp,
        }
    }

    fn as_browser(b: &Browser, call: Call) -> Call {
        call.cookie(SESSION_COOKIE, &b.cookie).csrf(&b.csrf)
    }

    async fn register(app: &App, b: &Browser, key: &Authenticator, name: &str) -> Reply {
        let code = super::super::login::code_now(app, &b.totp);
        let options: WebauthnRegistrationChallenge = app
            .call(as_browser(
                b,
                post(w::REGISTER_START, &WebauthnRegisterStart { totp: code }),
            ))
            .await
            .expect(StatusCode::OK)
            .json();
        app.state.clock.advance(31);
        assert_eq!(options.public_key.rp.id, "team.acme.test");
        assert_eq!(options.public_key.attestation, "none");
        let challenge = unb64(&options.public_key.challenge).unwrap();
        let (cd, att) = key.register(&challenge);
        let finish = WebauthnRegisterFinish {
            name: name.into(),
            credential: WebauthnRegistrationCredential {
                id: b64(&key.credential_id),
                response: WebauthnAttestationResponse {
                    client_data_json: b64(&cd),
                    attestation_object: b64(&att),
                },
            },
        };
        let reply = app
            .call(as_browser(b, post(w::REGISTER_FINISH, &finish)))
            .await;
        // The same answer again: its challenge is gone.
        if reply.status == StatusCode::OK {
            app.call(as_browser(b, post(w::REGISTER_FINISH, &finish)))
                .await
                .expect(StatusCode::BAD_REQUEST);
        }
        reply
    }

    /// Password step; returns the challenge handed out for the key.
    async fn challenge(app: &App, login: Option<&str>) -> Vec<u8> {
        let r: LocalLoginResponse = app
            .call(sign_in(OWNER_PASSWORD, None, login))
            .await
            .expect(StatusCode::OK)
            .json();
        assert_eq!(r.status, LocalLoginStatus::TotpRequired);
        let w = r.webauthn.expect("a challenge for an account with keys");
        assert_eq!(w.public_key.rp_id, "team.acme.test");
        assert_eq!(w.public_key.allow_credentials.len(), 1);
        unb64(&w.public_key.challenge).unwrap()
    }

    fn answer(key: &mut Authenticator, challenge: &[u8], login: Option<&str>) -> Call {
        let triple = key.assert(challenge);
        answer_with(&key.credential_id, triple, login)
    }

    fn answer_with(
        credential_id: &[u8],
        (cd, ad, sig): (Vec<u8>, Vec<u8>, Vec<u8>),
        login: Option<&str>,
    ) -> Call {
        post(
            w::LOGIN_WEBAUTHN,
            &WebauthnLoginRequest {
                email: OWNER_EMAIL.into(),
                credential: WebauthnAssertionCredential {
                    id: b64(credential_id),
                    response: WebauthnAssertionResponse {
                        client_data_json: b64(&cd),
                        authenticator_data: b64(&ad),
                        signature: b64(&sig),
                        user_handle: None,
                    },
                },
                login: login.map(str::to_owned),
            },
        )
    }

    #[tokio::test]
    async fn register_sign_in_and_remove_a_security_key() {
        let (app, store) = App::new().await;
        let b = owner_browser(&app).await;
        let mut key = Authenticator::es256(21, &rp());

        // Registering needs the browser session and a current TOTP code.
        let owner = app.owner_session().await;
        app.call(
            post(
                w::REGISTER_START,
                &WebauthnRegisterStart {
                    totp: "000000".into(),
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::FORBIDDEN);
        app.call(as_browser(
            &b,
            post(
                w::REGISTER_START,
                &WebauthnRegisterStart {
                    totp: "000000".into(),
                },
            ),
        ))
        .await
        .expect(StatusCode::BAD_REQUEST);
        app.call(
            post(
                w::REGISTER_START,
                &WebauthnRegisterStart {
                    totp: "000000".into(),
                },
            )
            .cookie(SESSION_COOKIE, &b.cookie),
        )
        .await
        .expect(StatusCode::FORBIDDEN);

        let added: WebauthnKey = register(&app, &b, &key, "YubiKey 5C")
            .await
            .expect(StatusCode::OK)
            .json();
        assert_eq!(
            (added.name.as_str(), added.algorithm.as_str()),
            ("YubiKey 5C", "ES256")
        );

        // Sign-in with the key instead of the code.
        let c = challenge(&app, None).await;
        let reply = app
            .call(answer(&mut key, &c, None))
            .await
            .expect(StatusCode::OK);
        assert!(reply.set_cookie(SESSION_COOKIE).is_some());
        let body: LocalLoginResponse = reply.json();
        assert_eq!(body.status, LocalLoginStatus::Ok);
        let logins = super::super::access::audit_log(&app, &owner.token, "kind=member.login").await;
        assert_eq!(logins.items[0].details["factor"], json!("webauthn"));

        // The same answer again: refused (the challenge works once).
        let c = challenge(&app, None).await;
        let used = key.assert(&c);
        app.call(answer_with(&key.credential_id, used.clone(), None))
            .await
            .expect(StatusCode::OK);
        app.call(answer_with(&key.credential_id, used, None))
            .await
            .expect(StatusCode::UNAUTHORIZED);

        // Another origin (a phishing site relaying the challenge).
        let c = challenge(&app, None).await;
        let mut phish = Authenticator::es256(21, &rp());
        phish.counter = key.counter;
        phish.origin = "https://team-acme.test".into();
        app.call(answer(&mut phish, &c, None))
            .await
            .expect(StatusCode::UNAUTHORIZED);

        // A cloned key answering with an older counter.
        let c = challenge(&app, None).await;
        let mut clone = Authenticator::es256(21, &rp());
        clone.counter = 0;
        app.call(answer(&mut clone, &c, None))
            .await
            .expect(StatusCode::UNAUTHORIZED);
        assert_eq!(
            wait_for_audit(&store, "member.webauthn.counter_regression").await,
            1
        );

        // A pending Terminal login: the key verifies, the code is typed on
        // the confirmation screen as with TOTP; a challenge for one pending
        // login answers no other.
        let (_, login_id) = super::super::login::start(&app).await;
        let c = challenge(&app, Some(&login_id)).await;
        app.call(answer(&mut key, &c, None))
            .await
            .expect(StatusCode::UNAUTHORIZED);
        let c = challenge(&app, Some(&login_id)).await;
        let r: LocalLoginResponse = app
            .call(answer(&mut key, &c, Some(&login_id)))
            .await
            .expect(StatusCode::OK)
            .json();
        assert_eq!(r.status, LocalLoginStatus::ConfirmRequired);
        assert!(r.approval_token.is_some());

        // The TOTP code still works in place of the key.
        app.call(sign_in(
            OWNER_PASSWORD,
            Some(super::super::login::code_now(&app, &b.totp)),
            None,
        ))
        .await
        .expect(StatusCode::OK);

        // Own keys: listed and removed.
        let keys: Vec<WebauthnKey> = app
            .call(get(w::MY_KEYS).bearer(&owner.token))
            .await
            .expect(StatusCode::OK)
            .json();
        assert!(keys[0].last_used_at.is_some());
        app.call(as_browser(&b, delete(&path(w::MY_KEY, &keys[0].id))))
            .await
            .expect(StatusCode::NO_CONTENT);
        let r: LocalLoginResponse = app
            .call(sign_in(OWNER_PASSWORD, None, None))
            .await
            .expect(StatusCode::OK)
            .json();
        assert!(r.webauthn.is_none());
        let kinds = audit_kinds(&store).await;
        assert!(kinds.iter().any(|k| k == "member.webauthn.register"));
        assert!(kinds.iter().any(|k| k == "member.webauthn.remove"));
    }

    #[tokio::test]
    async fn eddsa_keys_and_strict_registration() {
        let (app, _) = App::new().await;
        let b = owner_browser(&app).await;
        // A key made for another site is not registered.
        let mut wrong_rp = Authenticator::ed25519(30, &rp());
        wrong_rp.rp_id = "evil.example".into();
        let e = register(&app, &b, &wrong_rp, "evil")
            .await
            .expect(StatusCode::BAD_REQUEST);
        assert!(e.text().contains("relying party"), "{}", e.text());
        let mut key = Authenticator::ed25519(31, &rp());
        let added: WebauthnKey = register(&app, &b, &key, "Passkey")
            .await
            .expect(StatusCode::OK)
            .json();
        assert_eq!(added.algorithm, "EdDSA");
        // The same key twice is refused.
        register(&app, &b, &key, "again")
            .await
            .expect(StatusCode::CONFLICT);
        let c = challenge(&app, None).await;
        app.call(answer(&mut key, &c, None))
            .await
            .expect(StatusCode::OK);
    }

    #[tokio::test]
    async fn user_verification_when_required() {
        let mut config = test_config("https://team.acme.test", None);
        config.webauthn_require_uv = true;
        let (app, _) = app_with(config).await;
        let b = owner_browser(&app).await;
        let mut key = Authenticator::es256(40, &rp());
        register(&app, &b, &key, "key").await.expect(StatusCode::OK);
        key.flags = 0x01; // presence only
        let c = challenge(&app, None).await;
        app.call(answer(&mut key, &c, None))
            .await
            .expect(StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_reset_of_the_second_factor_removes_security_keys() {
        let (app, store) = App::new().await;
        let (bob, _) = app.member("bob", Role::Member).await;
        store
            .with(|s| {
                let m = s.members.iter_mut().find(|m| m.id == bob.id).unwrap();
                m.password_hash = Some("x".into());
                m.totp_confirmed = true;
                m.ext.webauthn.push(WebauthnCredRow {
                    id: "k1".into(),
                    credential_id: "AQ".into(),
                    name: "key".into(),
                    alg: -7,
                    public_key: "AA".into(),
                    sign_count: 3,
                    user_verified: true,
                    created_at: 0,
                    last_used_at: None,
                });
            })
            .await;
        let owner = app.owner_session().await;
        // A new password alone keeps the keys (they are the second factor).
        app.call(
            post(
                &path(x::ADMIN_MEMBER_RESET, &bob.id),
                &json!({"initialPassword": "a new initial password"}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK);
        assert_eq!(
            store
                .with(|s| s
                    .members
                    .iter()
                    .find(|m| m.id == bob.id)
                    .unwrap()
                    .ext
                    .webauthn
                    .len())
                .await,
            1
        );
        app.state.clock.advance(2 * 86_400);
        let owner = app.owner_session().await;
        app.call(
            post(
                &path(x::ADMIN_MEMBER_RESET, &bob.id),
                &json!({"initialPassword": "", "resetTotp": true}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK);
        let bob_row = store
            .with(|s| s.members.iter().find(|m| m.id == bob.id).cloned().unwrap())
            .await;
        assert!(bob_row.ext.webauthn.is_empty() && !bob_row.totp_confirmed);
        let log =
            super::super::access::audit_log(&app, &owner.token, "kind=member.webauthn.reset").await;
        assert_eq!(log.items[0].details["keysRemoved"], json!(1));
    }
}
