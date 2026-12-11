//! Release audit (THREAT_MODEL T1, T4): the CA private keys and every token,
//! password and configured secret stay out of the log, the API answers, the
//! audit log and the database — what a backup holds.
//!
//! Recognisable canary values go through the main flows of a space: init,
//! a Terminal login with a local account (initial password → new password →
//! TOTP enrolment → approval → poll), a browser session, members with initial
//! passwords and a reset, a device and its certificate, agent and gateway
//! enrolment, SCIM, «Управление командой», OIDC/SIEM/notification secrets, the
//! SIEM export and a CA rotation, with tracing at `trace`. Afterwards:
//!
//! - no log line, audit record or database row holds any of them;
//! - no API answer holds a CA private key, the server secret, a password or
//!   a configured secret; a token only appears in the one answer that hands
//!   it out.
//!
//! The database is read as a dump: the in-memory store's whole state, or, on
//! PostgreSQL (`JAFARI_TEAM_TEST_DATABASE_URL`), every row of every table and
//! the output of `pg_dump` when one that fits the server is on `PATH`.

use std::collections::HashMap;
use std::io::Write;
use std::sync::{Arc, Mutex};

use axum::http::{Method, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use jafari_team_proto::handoff::{HandoffTicket, routes as h};
use jafari_team_proto::phase2::{ScimTokenIssued, routes as p};
use jafari_team_proto::server_ext::{
    CsrfToken, LocalLoginResponse, LocalLoginStatus, LoginApproveRequest, SESSION_COOKIE,
    routes as x,
};
use jafari_team_proto::{
    AgentEnrollResponse, AuditRecord, EnrollmentToken, LocalLoginRequest, LoginPollRequest,
    LoginPollResponse, LoginStartRequest, LoginStartResponse, LoginStatus, Member, Page,
};
use serde_json::json;

use super::*;
use crate::{ca, password, siem};

const SERVER_SECRET: &str = "Canary-ServerSecret-5f1e9a7c3b2d4e6f8a0b1c2d3e4f5a6b";
const OWNER_INITIAL: &str = "Canary-OwnerInitial-a1b2c3d4";
const OWNER_NEW: &str = "Canary-OwnerPassword-e5f6a7b8";
const CAROL_INITIAL: &str = "Canary-CarolInitial-c9d0e1f2";
const CAROL_RESET: &str = "Canary-CarolReset-a3b4c5d6";
const OIDC_SECRET: &str = "Canary-OidcClientSecret-e7f8a9b0";
const SIEM_TOKEN: &str = "Canary-SiemToken-c1d2e3f4";
const NOTIFY_TOKEN: &str = "Canary-NotifyToken-a5b6c7d8";

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Canary {
    name: String,
    needle: String,
    /// Indexes of the answers that hand this value out (the only answers
    /// allowed to hold it).
    issued_in: Vec<usize>,
}

/// Every answer the test got, and every value to look for.
#[derive(Default)]
struct Watch {
    answers: Vec<(String, String)>,
    canaries: Vec<Canary>,
}

impl Watch {
    async fn call(&mut self, app: &App, what: &str, call: Call) -> Reply {
        let reply = app.call(call).await;
        let mut text = format!("{}\n", reply.status);
        for (k, v) in &reply.headers {
            text.push_str(&format!("{k}: {}\n", String::from_utf8_lossy(v.as_bytes())));
        }
        text.push_str(&String::from_utf8_lossy(&reply.body));
        self.answers.push((what.to_owned(), text));
        reply
    }

    /// A value no answer may hold.
    fn secret(&mut self, name: &str, value: &str) {
        assert!(value.len() >= 8, "{name}: a canary must be recognisable");
        self.canaries.push(Canary {
            name: name.to_owned(),
            needle: value.to_owned(),
            issued_in: vec![],
        });
    }

    /// A value the last answer handed out.
    fn issued(&mut self, name: &str, value: &str) {
        let last = self.answers.len() - 1;
        assert!(
            self.answers[last].1.contains(value),
            "{name} is not in the answer that issues it"
        );
        if let Some(c) = self.canaries.iter_mut().find(|c| c.needle == value) {
            c.issued_in.push(last);
            return;
        }
        self.secret(name, value);
        self.canaries.last_mut().unwrap().issued_in.push(last);
    }

    /// Every form a CA private key could leak in.
    fn ca_key(&mut self, label: &str, pem: &str) {
        let key = jafari_team_ca::ssh_key::PrivateKey::from_openssh(pem).unwrap();
        let seed = key.key_data().ed25519().unwrap().private.to_bytes();
        self.secret(&format!("{label}: OpenSSH PEM"), pem.trim());
        self.secret(&format!("{label}: seed hex"), &hex::encode(seed));
        self.secret(&format!("{label}: seed HEX"), &hex::encode_upper(seed));
        self.secret(
            &format!("{label}: seed base64"),
            &STANDARD_NO_PAD.encode(seed),
        );
        self.secret(
            &format!("{label}: seed base64url"),
            &URL_SAFE_NO_PAD.encode(seed),
        );
        // The body of the PEM past its public header: random check words,
        // the seed. Any of these lines is the key.
        let body: Vec<&str> = pem
            .lines()
            .filter(|l| !l.starts_with("-----") && !l.is_empty())
            .collect();
        for (i, line) in body.iter().enumerate().skip(2) {
            if line.len() >= 24 {
                self.secret(&format!("{label}: PEM line {i}"), line);
            }
        }
        // The whole PEM body as one base64 string (a PEM stored without
        // line breaks).
        let joined: String = body.concat();
        let raw = STANDARD.decode(&joined).unwrap();
        self.secret(&format!("{label}: PEM body"), &joined);
        self.secret(&format!("{label}: PEM body hex"), &hex::encode(&raw));
    }

    fn check_answers(&self) -> usize {
        for (i, (what, text)) in self.answers.iter().enumerate() {
            assert!(
                !text.contains("PRIVATE KEY"),
                "answer #{i} ({what}) holds a private key: {text}"
            );
            for c in &self.canaries {
                if text.contains(&c.needle) && !c.issued_in.contains(&i) {
                    panic!(
                        "answer #{i} ({what}) holds {} (issued only in {:?}): {text}",
                        c.name, c.issued_in
                    );
                }
            }
        }
        self.answers.len()
    }

    fn check_text(&self, what: &str, text: &str) {
        assert!(
            !text.contains("PRIVATE KEY"),
            "{what} holds a private key: {text}"
        );
        for c in &self.canaries {
            assert!(!text.contains(&c.needle), "{what} holds {}", c.name);
        }
    }
}

pub(super) fn canary_config() -> Config {
    let env: HashMap<String, String> = [
        ("JAFARI_TEAM_PUBLIC_URL", "https://team.acme.test"),
        ("JAFARI_TEAM_DATABASE_URL", "postgres://unused/test"),
        ("JAFARI_TEAM_SECRET", SERVER_SECRET),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .collect();
    Config::from_sources(None, &env).unwrap()
}

/// A fresh space whose owner's initial password is a canary too.
async fn canary_app(store: Arc<dyn Store>) -> App {
    let state = AppState::new(store, canary_config()).unwrap();
    let outcome = init_space(
        &state,
        InitParams {
            slug: "acme".into(),
            name: "Acme Team".into(),
            owner_login: "owner".into(),
            owner_email: OWNER_EMAIL.into(),
            owner_name: "The Owner".into(),
            owner_password: Some(OWNER_INITIAL.into()),
        },
    )
    .await
    .unwrap();
    App {
        router: http::router(state.clone()),
        state,
        owner_id: outcome.owner_id,
    }
}

/// The private keys of every CA in the store, opened with the server secret
/// the way the signer opens them.
async fn ca_private_keys(app: &App) -> Vec<(String, String)> {
    let mut tx = app.state.store.begin().await.unwrap();
    let cas = tx.cas().await.unwrap();
    cas.iter()
        .filter(|c| c.signer == ca::SIGNER_FILE)
        .map(|c| {
            let plain = app
                .state
                .secrets
                .open(&format!("ca:{}:{}", c.kind, c.id), &c.sealed_key)
                .unwrap();
            (
                format!("{} CA {}", c.kind, c.fingerprint),
                String::from_utf8(plain.to_vec()).unwrap(),
            )
        })
        .collect()
}

fn local(
    email: &str,
    password: &str,
    totp: Option<String>,
    login: Option<&str>,
) -> LocalLoginRequest {
    LocalLoginRequest {
        email: email.into(),
        password: password.into(),
        totp,
        login: login.map(str::to_owned),
    }
}

/// The flows. Returns the tracing output, the audit log as text.
async fn walk(app: &App, w: &mut Watch, captured: &Captured) -> (String, String) {
    w.secret("server secret", SERVER_SECRET);
    for (name, value) in [
        ("owner initial password", OWNER_INITIAL),
        ("owner password", OWNER_NEW),
        ("carol initial password", CAROL_INITIAL),
        ("carol reset password", CAROL_RESET),
        ("OIDC client secret", OIDC_SECRET),
        ("SIEM token", SIEM_TOKEN),
        ("notification webhook token", NOTIFY_TOKEN),
    ] {
        w.secret(name, value);
    }
    for (label, pem) in ca_private_keys(app).await {
        w.ca_key(&label, &pem);
    }

    // ── A Terminal login with the owner's local account ──
    w.call(app, "meta", get(routes::META))
        .await
        .expect(StatusCode::OK);
    let started: LoginStartResponse = w
        .call(
            app,
            "login start",
            post(
                routes::LOGIN_START,
                &LoginStartRequest {
                    client: "terminal".into(),
                    client_version: "1.0.0".into(),
                },
            ),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    w.issued("poll token", &started.poll_token);
    let login_id = started
        .verification_url
        .split("login=")
        .nth(1)
        .unwrap()
        .to_owned();
    w.call(app, "login page", get(&format!("/login?login={login_id}")))
        .await
        .expect(StatusCode::OK);
    let r: LocalLoginResponse = w
        .call(
            app,
            "initial password",
            post(
                routes::LOGIN_LOCAL,
                &local(OWNER_EMAIL, OWNER_INITIAL, None, Some(&login_id)),
            ),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::PasswordChangeRequired);
    w.call(
        app,
        "password change",
        post(
            x::LOCAL_PASSWORD,
            &json!({"email": OWNER_EMAIL, "currentPassword": OWNER_INITIAL, "newPassword": OWNER_NEW, "totp": null}),
        ),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    w.call(
        app,
        "wrong password",
        post(
            routes::LOGIN_LOCAL,
            &local(OWNER_EMAIL, OWNER_INITIAL, None, None),
        ),
    )
    .await
    .expect(StatusCode::UNAUTHORIZED);
    let r: LocalLoginResponse = w
        .call(
            app,
            "TOTP enrolment",
            post(
                routes::LOGIN_LOCAL,
                &local(OWNER_EMAIL, OWNER_NEW, None, Some(&login_id)),
            ),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::TotpEnrollRequired);
    let enrolment = r.totp_enrollment.unwrap();
    w.issued("TOTP secret (base32)", &enrolment.secret);
    let totp_secret = base32_decode(&enrolment.secret);
    w.secret("TOTP secret (hex)", &hex::encode(&totp_secret));
    w.secret(
        "TOTP secret (base64)",
        &STANDARD_NO_PAD.encode(&totp_secret),
    );
    let code = |app: &App| {
        format!(
            "{:06}",
            password::totp_code(&totp_secret, app.state.now() / 30)
        )
    };
    let r: LocalLoginResponse = w
        .call(
            app,
            "password + TOTP",
            post(
                routes::LOGIN_LOCAL,
                &local(OWNER_EMAIL, OWNER_NEW, Some(code(app)), Some(&login_id)),
            ),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::ConfirmRequired);
    let approval = r.approval_token.unwrap();
    w.issued("approval token", &approval);
    w.call(
        app,
        "approve",
        post(
            x::LOGIN_APPROVE,
            &LoginApproveRequest {
                login: login_id.clone(),
                approve: true,
                user_code: Some(started.user_code.clone()),
                approval_token: Some(approval),
            },
        ),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    let polled: LoginPollResponse = w
        .call(
            app,
            "poll",
            post(
                routes::LOGIN_POLL,
                &LoginPollRequest {
                    poll_token: started.poll_token.clone(),
                },
            ),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(polled.status, LoginStatus::Approved);
    let owner = polled.session.unwrap();
    w.issued("owner Terminal session token", &owner.token);
    w.call(
        app,
        "poll again",
        post(
            routes::LOGIN_POLL,
            &LoginPollRequest {
                poll_token: started.poll_token.clone(),
            },
        ),
    )
    .await
    .expect(StatusCode::OK);

    // ── A browser session ──
    app.state.clock.advance(90);
    let web = w
        .call(
            app,
            "web login",
            post(
                routes::LOGIN_LOCAL,
                &local(OWNER_EMAIL, OWNER_NEW, Some(code(app)), None),
            ),
        )
        .await
        .expect(StatusCode::OK);
    let cookie = web.set_cookie(SESSION_COOKIE).unwrap();
    w.issued("browser session cookie", &cookie);
    let csrf = web.json::<LocalLoginResponse>().csrf_token.unwrap();
    w.issued("CSRF token", &csrf);
    let fetched: CsrfToken = w
        .call(app, "CSRF", get(x::CSRF).cookie(SESSION_COOKIE, &cookie))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(fetched.csrf_token, csrf);
    w.issued("CSRF token", &csrf);
    w.call(
        app,
        "me (cookie)",
        get(routes::ME).cookie(SESSION_COOKIE, &cookie),
    )
    .await
    .expect(StatusCode::OK);

    // ── Members: initial password, reset ──
    let carol: Member = w
        .call(
            app,
            "new member",
            post(
                routes::ADMIN_MEMBERS,
                &json!({"login": "carol", "email": "carol@acme.test", "displayName": "Carol", "role": "member", "initialPassword": CAROL_INITIAL}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    w.call(
        app,
        "carol signs in",
        post(
            routes::LOGIN_LOCAL,
            &local("carol@acme.test", CAROL_INITIAL, None, None),
        ),
    )
    .await
    .expect(StatusCode::OK);
    w.call(
        app,
        "reset",
        post(
            &path(x::ADMIN_MEMBER_RESET, &carol.id),
            &json!({"initialPassword": CAROL_RESET, "resetTotp": true}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    w.call(
        app,
        "members",
        get(routes::ADMIN_MEMBERS).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);

    // ── Catalog, device, certificate ──
    let (_, alice) = app.member("alice", Role::Member).await;
    w.secret("alice session token", &alice.token);
    app.policy(
        &owner,
        &policy_for_roles("members", &[Role::Member], &[Environment::Production]),
    )
    .await;
    let server = app
        .server(
            &owner,
            &server_input(
                "web-1",
                Environment::Production,
                &[("deploy", &["env-prod"])],
            ),
        )
        .await;
    let device_key = jafari_team_ca::generate_ed25519("laptop").unwrap();
    w.secret(
        "device private key",
        &device_key.to_openssh(Default::default()).unwrap(),
    );
    let device: Device = w
        .call(
            app,
            "register device",
            post(
                routes::DEVICES,
                &RegisterDeviceRequest {
                    name: "laptop".into(),
                    platform: "linux".into(),
                    public_key: device_key.public_key().to_openssh().unwrap(),
                },
            )
            .bearer(&alice.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let nonce: CertNonce = w
        .call(
            app,
            "nonce",
            post(routes::CERT_NONCE, &Value::Null).bearer(&alice.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let proof =
        jafari_team_ca::sign_proof(&device_key, &alice.id, &device.id, &nonce.nonce).unwrap();
    w.call(
        app,
        "certificate",
        post(
            routes::CERTIFICATES,
            &CertificateRequest {
                device_id: device.id.clone(),
                nonce: nonce.nonce,
                proof,
            },
        )
        .bearer(&alice.token),
    )
    .await
    .expect(StatusCode::OK);
    w.call(app, "servers", get(routes::SERVERS).bearer(&alice.token))
        .await
        .expect(StatusCode::OK);
    w.call(app, "trust", get(routes::TRUST).bearer(&alice.token))
        .await
        .expect(StatusCode::OK);

    // ── Agent enrolment ──
    let token: EnrollmentToken = w
        .call(
            app,
            "enrolment token",
            post(&path(routes::ADMIN_SERVER_ENROLL, &server.id), &json!({})).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    w.issued("agent enrolment token", &token.token);
    let host_key = jafari_team_ca::generate_ed25519("host").unwrap();
    let agent: AgentEnrollResponse = w
        .call(
            app,
            "agent enrol",
            post(
                routes::AGENT_ENROLL,
                &json!({"token": token.token, "hostname": "web-1", "hostPublicKey": host_key.public_key().to_openssh().unwrap(), "sshdVersion": "OpenSSH_9.6", "agentVersion": "1.0.0"}),
            ),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    w.issued("agent token", &agent.agent_token);
    w.call(
        app,
        "agent bundle",
        get(routes::AGENT_BUNDLE).bearer(&agent.agent_token),
    )
    .await
    .expect(StatusCode::OK);
    w.call(
        app,
        "servers (admin)",
        get(routes::ADMIN_SERVERS).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);

    // ── Gateway enrolment ──
    let gateway: Value = w
        .call(
            app,
            "gateway",
            post(
                jafari_team_proto::gateway::routes::ADMIN_GATEWAYS,
                &json!({"name": "gw-1", "address": "gw.acme.test:2222", "egressAddresses": ["10.9.0.5"]}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    let gw_token: EnrollmentToken = w
        .call(
            app,
            "gateway enrolment token",
            post(
                &path(
                    jafari_team_proto::gateway::routes::ADMIN_GATEWAY_ENROLL,
                    gateway["id"].as_str().unwrap(),
                ),
                &json!({}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    w.issued("gateway enrolment token", &gw_token.token);
    let gw_host = jafari_team_ca::generate_ed25519("gw host").unwrap();
    let enrolled: Value = w
        .call(
            app,
            "gateway enrol",
            post(
                jafari_team_proto::gateway::routes::GATEWAY_ENROLL,
                &json!({"token": gw_token.token, "hostname": "gw", "hostPublicKey": gw_host.public_key().to_openssh().unwrap(), "version": "test"}),
            ),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    w.issued("gateway token", enrolled["gatewayToken"].as_str().unwrap());

    // ── Configured secrets: OIDC, SIEM, notification webhook ──
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hook_url = format!("http://{}/ingest", listener.local_addr().unwrap());
    let received: Arc<Mutex<Vec<String>>> = Arc::default();
    let sink = received.clone();
    let hook = axum::Router::new().route(
        "/ingest",
        axum::routing::post(move |headers: axum::http::HeaderMap| {
            let sink = sink.clone();
            async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                sink.lock().unwrap().push(auth);
                StatusCode::ACCEPTED
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, hook).await });
    w.call(
        app,
        "settings",
        send(
            Method::PUT,
            routes::ADMIN_SETTINGS,
            &json!({
                "spaceName": "Acme Team",
                "requireDeviceApproval": false,
                "personalServersAllowed": true,
                "sessionTtlSecs": 43200,
                "oidc": {"issuer": "https://id.acme.test/realms/main", "clientId": "jafari", "clientSecret": OIDC_SECRET, "groupsClaim": "groups", "autoProvision": false},
                "siem": {"kind": "webhook", "target": hook_url, "tls": false, "token": SIEM_TOKEN},
            }),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    w.call(
        app,
        "settings (read)",
        get(routes::ADMIN_SETTINGS).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let mut security: Value = w
        .call(
            app,
            "security settings",
            get(p::ADMIN_SECURITY_SETTINGS).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    security["notifyWebhook"] =
        json!({"url": "https://alerts.acme.test/hook", "token": NOTIFY_TOKEN});
    w.call(
        app,
        "security settings (write)",
        send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &security).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let delivered = siem::run_once(&app.state).await.unwrap();
    assert!(delivered > 0);
    assert_eq!(
        received.lock().unwrap().as_slice(),
        [format!("Bearer {SIEM_TOKEN}")],
        "the SIEM got its token (and only the SIEM may)"
    );

    // ── SCIM ──
    let scim: ScimTokenIssued = w
        .call(
            app,
            "SCIM token",
            post(p::ADMIN_SCIM_TOKEN, &json!({})).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    w.issued("SCIM token", &scim.token);
    w.call(app, "SCIM users", get(p::SCIM_USERS).bearer(&scim.token))
        .await
        .expect(StatusCode::OK);
    w.call(
        app,
        "SCIM create",
        post(
            p::SCIM_USERS,
            &json!({"schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"], "userName": "dave@acme.test", "externalId": "ext-dave", "active": true, "name": {"givenName": "Dave", "familyName": "D"}, "emails": [{"value": "dave@acme.test", "primary": true}]}),
        )
        .bearer(&scim.token),
    )
    .await
    .expect(StatusCode::CREATED);
    w.call(app, "SCIM status", get(p::ADMIN_SCIM).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);

    // ── «Управление командой»: the one-time pass into the web admin ──
    let ticket: HandoffTicket = w
        .call(
            app,
            "handoff ticket",
            post(h::HANDOFF_TICKET, &json!({})).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let pass = ticket.url.split("ticket=").nth(1).unwrap().to_owned();
    w.issued("handoff ticket", &pass);
    let redeemed = w
        .call(
            app,
            "handoff redeem",
            get(ticket.url.strip_prefix("https://team.acme.test").unwrap()),
        )
        .await
        .expect(StatusCode::SEE_OTHER);
    let handoff_cookie = redeemed.set_cookie(SESSION_COOKIE).unwrap();
    w.issued("handoff browser session", &handoff_cookie);

    // ── CA rotation: a new private key made while the test watches ──
    w.call(
        app,
        "CA rotation",
        post(p::ADMIN_CA_ROTATE, &json!({"kind": "user"})).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let before = w.canaries.len();
    for (label, pem) in ca_private_keys(app).await {
        if !w.canaries.iter().any(|c| c.needle == pem.trim()) {
            w.ca_key(&label, &pem);
        }
    }
    assert!(w.canaries.len() > before, "the rotation made a new key");

    // ── Reading back ──
    for (what, route) in [
        ("me", routes::ME),
        ("CAs", routes::ADMIN_CAS),
        ("devices", routes::ADMIN_DEVICES),
        ("presence", routes::ADMIN_PRESENCE),
        ("revocations", routes::ADMIN_REVOCATIONS),
        ("audit verify", routes::ADMIN_AUDIT_VERIFY),
        ("diagnostics", p::ADMIN_DIAGNOSTICS),
        ("notifications", p::ADMIN_NOTIFICATIONS),
        ("break-glass", p::ADMIN_BREAK_GLASS),
        ("trust (owner)", routes::TRUST),
    ] {
        w.call(app, what, get(route).bearer(&owner.token))
            .await
            .expect(StatusCode::OK);
    }
    let audit: Page<AuditRecord> = w
        .call(
            app,
            "audit",
            get(&format!("{}?limit=500", routes::ADMIN_AUDIT)).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    // The walk above really happened.
    let kinds: Vec<&str> = audit.items.iter().map(|r| r.kind.as_str()).collect();
    for kind in [
        "space.init",
        "member.password.change",
        "member.totp.enroll",
        "member.login",
        "agent.enroll",
        "settings.update",
        "ca.rotate.start",
        "session.handoff",
        "scim.token.create",
        "gateway.enroll",
    ] {
        assert!(kinds.contains(&kind), "{kind} missing from {kinds:?}");
    }
    w.call(
        app,
        "logout",
        post(routes::LOGOUT, &json!({})).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::NO_CONTENT);

    let log = String::from_utf8(captured.0.lock().unwrap().clone()).unwrap();
    (log, serde_json::to_string(&audit.items).unwrap())
}

fn trace_subscriber(captured: &Captured) -> impl tracing::Subscriber + Send + Sync {
    let sink = captured.clone();
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || sink.clone())
        .finish()
}

fn check_all(w: &Watch, log: &str, audit: &str, dumps: &[(&str, String)]) {
    // The log saw the flows at all levels (otherwise it proves nothing).
    assert!(log.contains("TRACE") || log.contains("DEBUG"), "{log}");
    assert!(log.contains(routes::LOGIN_LOCAL), "the access log ran");
    let answers = w.check_answers();
    w.check_text("the log", log);
    w.check_text("the audit log", audit);
    for (what, dump) in dumps {
        assert!(dump.len() > 1000, "{what} is not a dump: {dump}");
        w.check_text(what, dump);
    }
    eprintln!(
        "canaries: {} values, {answers} answers, log {} bytes, audit {} bytes, dumps {:?}",
        w.canaries.len(),
        log.len(),
        audit.len(),
        dumps.iter().map(|(n, d)| (*n, d.len())).collect::<Vec<_>>()
    );
}

#[tokio::test(flavor = "current_thread")]
async fn canaries_stay_out_of_logs_answers_audit_and_the_store() {
    let captured = Captured::default();
    let _guard = tracing::subscriber::set_default(trace_subscriber(&captured));
    let store = MemStore::new();
    let app = canary_app(Arc::new(store.clone())).await;
    tracing::callsite::rebuild_interest_cache();
    let mut w = Watch::default();
    let (log, audit) = walk(&app, &mut w, &captured).await;
    // The in-memory store has no file form: its whole state, printed.
    let dump = store.with(|s| format!("{s:#?}")).await;
    check_all(&w, &log, &audit, &[("the in-memory store", dump)]);
}

#[tokio::test(flavor = "current_thread")]
async fn pg_canaries_stay_out_of_logs_answers_audit_and_the_database_dump() {
    let captured = Captured::default();
    let _guard = tracing::subscriber::set_default(trace_subscriber(&captured));
    let Some(db) = super::pg::TestDb::create().await else {
        return;
    };
    let app = canary_app(Arc::new(db.store.clone())).await;
    tracing::callsite::rebuild_interest_cache();
    let mut w = Watch::default();
    let (log, audit) = walk(&app, &mut w, &captured).await;

    let mut dumps = vec![("every row of every table", db.rows_as_json().await)];
    match db.pg_dump() {
        Ok(text) => dumps.push(("pg_dump", text)),
        Err(why) => eprintln!("pg_dump not used: {why}"),
    }
    check_all(&w, &log, &audit, &dumps);
    db.drop_database().await;
}
