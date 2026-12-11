//! Phase 3: gateways, per-session authorisation, recordings, revocation of
//! live sessions.

use axum::http::{Method, StatusCode};
use jafari_team_ca::ssh_key::Certificate;
use jafari_team_proto::gateway::{
    CHAIN_HEADER, Gateway, GatewayEnrollRequest, GatewayEnrollResponse, GatewayHeartbeat,
    GatewayHeartbeatReply, GatewayInput, GatewayRoute, GatewaySession, GatewaySessionEnd,
    GatewaySessionGrant, GatewaySessionRequest, GatewaySessionStatus, GatewaySettings,
    RecordingChunkAck, ServerAccess, ServerGatewayInfo, ServerGatewaySettings, TerminateRequest,
    routes as g,
};
use jafari_team_proto::phase2::{AccessRequest, AccessRequestInput, routes as p2};
use jafari_team_proto::{
    AuditRecord, EnrollmentToken, IssuedCertificate, MemberPatch, OsUser, Page, RevocationKind,
    RevocationRequest,
};
use serde_json::json;

use super::*;
use crate::crypto;
use crate::gateway as gw;

const EGRESS: &str = "10.9.0.5";
const CLIENT: &str = "192.0.2.10";

struct Fixture {
    app: App,
    store: MemStore,
    owner: Session,
    gateway: Gateway,
    gateway_token: String,
    server: TeamServer,
    alice: MemberRow,
    alice_session: Session,
    alice_device: Device,
    alice_cert: IssuedCertificate,
}

async fn put_server_gateway(app: &App, owner: &Session, server_id: &str, s: ServerGatewaySettings) {
    app.call(send(Method::PUT, &path(g::ADMIN_SERVER_GATEWAY, server_id), &s).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
}

async fn fixture() -> Fixture {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let server = app
        .server(
            &owner,
            &server_input("web-gw", Environment::Testing, &[("deploy", &["env-test"])]),
        )
        .await;
    put_server_gateway(
        &app,
        &owner,
        &server.id,
        ServerGatewaySettings {
            access: ServerAccess::Gateway,
            record_sessions: true,
            allow_sftp: false,
        },
    )
    .await;
    let gateway: Gateway = app
        .call(
            post(
                g::ADMIN_GATEWAYS,
                &GatewayInput {
                    name: "gw-1".into(),
                    address: "gw.acme.test:2222".into(),
                    egress_addresses: vec![EGRESS.into()],
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let gateway_token = enroll_gateway(&app, &owner, &gateway.id).await;
    app.policy(
        &owner,
        &policy_for_roles("testers", &[Role::Member], &[Environment::Testing]),
    )
    .await;
    let (alice, alice_session) = app.member("alice", Role::Member).await;
    let (alice_device, key) = app.register_device(&alice_session, "laptop").await;
    let alice_cert: IssuedCertificate = app
        .request_certificate(&alice_session, &alice_device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    Fixture {
        app,
        store,
        owner,
        gateway,
        gateway_token,
        server,
        alice,
        alice_session,
        alice_device,
        alice_cert,
    }
}

async fn enroll_gateway(app: &App, owner: &Session, id: &str) -> String {
    let token: EnrollmentToken = app
        .call(post(&path(g::ADMIN_GATEWAY_ENROLL, id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(token.install_command.contains("--token-file /dev/stdin"));
    let host = jafari_team_ca::generate_ed25519("gw host").unwrap();
    let enrolled: GatewayEnrollResponse = app
        .call(post(
            g::GATEWAY_ENROLL,
            &GatewayEnrollRequest {
                token: token.token.clone(),
                hostname: "gw".into(),
                host_public_key: host.public_key().to_openssh().unwrap(),
                version: "test".into(),
            },
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    // A one-time token.
    app.call(post(
        g::GATEWAY_ENROLL,
        &GatewayEnrollRequest {
            token: token.token,
            hostname: "gw".into(),
            host_public_key: host.public_key().to_openssh().unwrap(),
            version: "test".into(),
        },
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);
    enrolled.gateway_token
}

fn session_request(cert: &str, os_user: &str, target: &str) -> GatewaySessionRequest {
    let key = jafari_team_ca::generate_ed25519("session").unwrap();
    GatewaySessionRequest {
        certificate: cert.to_owned(),
        os_user: os_user.into(),
        target: target.into(),
        client_address: CLIENT.into(),
        session_public_key: key.public_key().to_openssh().unwrap(),
    }
}

impl Fixture {
    async fn authorize(&self, req: &GatewaySessionRequest) -> Reply {
        self.app
            .call(post(g::GATEWAY_SESSIONS, req).bearer(&self.gateway_token))
            .await
    }

    async fn open(&self) -> GatewaySessionGrant {
        self.authorize(&session_request(
            &self.alice_cert.certificate,
            "deploy",
            "web-gw",
        ))
        .await
        .expect(StatusCode::OK)
        .json()
    }

    async fn heartbeat(&self, sessions: &[&str]) -> GatewayHeartbeatReply {
        self.app
            .call(
                post(
                    g::GATEWAY_HEARTBEAT,
                    &GatewayHeartbeat {
                        sessions: sessions.iter().map(|s| (*s).to_owned()).collect(),
                        version: "test".into(),
                        refusals: vec![],
                    },
                )
                .bearer(&self.gateway_token),
            )
            .await
            .expect(StatusCode::OK)
            .json()
    }

    async fn upload(&self, session: &str, seq: i64, data: &[u8], chain: &str) -> Reply {
        let mut call = send(
            Method::PUT,
            &g::GATEWAY_SESSION_CHUNK
                .replace("{id}", session)
                .replace("{seq}", &seq.to_string()),
            &json!({}),
        )
        .bearer(&self.gateway_token)
        .raw("application/octet-stream", data);
        call.extra.push((CHAIN_HEADER.into(), chain.into()));
        self.app.call(call).await
    }

    async fn audit(&self, kind: &str) -> Vec<AuditRecord> {
        self.app
            .call(get(&format!("{}?kind={kind}", routes::ADMIN_AUDIT)).bearer(&self.owner.token))
            .await
            .expect(StatusCode::OK)
            .json::<Page<AuditRecord>>()
            .items
    }

    async fn end(&self, session: &str, body: &GatewaySessionEnd) -> GatewaySession {
        self.app
            .call(post(&path(g::GATEWAY_SESSION_END, session), body).bearer(&self.gateway_token))
            .await
            .expect(StatusCode::OK)
            .json()
    }
}

fn plain_end(reason: &str, terminated: bool) -> GatewaySessionEnd {
    GatewaySessionEnd {
        reason: reason.into(),
        terminated,
        chunks: 0,
        bytes: 0,
        chain: String::new(),
        sha256: String::new(),
    }
}

#[tokio::test]
async fn a_session_certificate_opens_one_server_as_one_user_from_the_gateway() {
    let f = fixture().await;
    let now = f.app.state.now();
    let grant = f.open().await;
    let cert = Certificate::from_openssh(&grant.certificate).unwrap();
    let principal = gw::principal(&f.server.id, "deploy");
    assert_eq!(cert.valid_principals(), std::slice::from_ref(&principal));
    assert_eq!(grant.principal, principal);
    assert_eq!(
        cert.critical_options()
            .get("source-address")
            .map(String::as_str),
        Some("10.9.0.5/32"),
        "the session certificate works only from the gateway's egress"
    );
    assert!(
        cert.key_id()
            .starts_with(&format!("gw:{}:alice:laptop", grant.session_id))
    );
    assert!(cert.valid_before() as i64 <= now + gw::SESSION_CERT_TTL_SECS);
    assert!(!cert.extensions().contains_key("permit-port-forwarding"));
    assert!(!cert.extensions().contains_key("permit-agent-forwarding"));
    // The session never outlives the person's certificate.
    assert!(grant.deadline <= f.alice_cert.valid_before);
    assert!(grant.record && !grant.record_input && !grant.allow_sftp);
    assert_eq!(grant.target.host, "web-gw.acme.internal");
    let started = f.audit("gateway.session.started").await;
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].member_login.as_deref(), Some("alice"));
    assert_eq!(started[0].details["sessionId"], json!(grant.session_id));
    assert_eq!(started[0].details["sessionCertSerial"], json!(grant.serial));
    // The direct certificate carries no gateway principal at all.
    assert!(
        f.alice_cert
            .principals
            .iter()
            .all(|p| !gw::is_reserved_principal(p))
    );
    // The member sees the route and the username to dial.
    let routes: Vec<GatewayRoute> = f
        .app
        .call(get(g::GATEWAY_ROUTES).bearer(&f.alice_session.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(routes.len(), 1);
    assert_eq!(routes[0].usernames, ["deploy%web-gw"]);
    assert_eq!(routes[0].gateways[0].address, "gw.acme.test:2222");
}

#[tokio::test]
async fn refusals_are_audited() {
    let f = fixture().await;
    let cert = f.alice_cert.certificate.clone();
    let cases: Vec<(GatewaySessionRequest, &str)> = vec![
        (session_request(&cert, "root", "web-gw"), "no_access"),
        (
            session_request(&cert, "deploy", "nowhere"),
            "unknown_server",
        ),
        (
            session_request("ssh-ed25519 AAAA nonsense", "deploy", "web-gw"),
            "not an OpenSSH certificate",
        ),
    ];
    for (req, reason) in &cases {
        let r = f.authorize(req).await.expect(StatusCode::FORBIDDEN);
        assert_eq!(r.code(), "no_access");
        let refused = f.audit("gateway.session.refused").await;
        assert_eq!(refused[0].details["reason"], json!(reason));
    }
    // A server reached directly is not reached through a gateway.
    let direct = f
        .app
        .server(
            &f.owner,
            &server_input(
                "web-direct",
                Environment::Testing,
                &[("deploy", &["env-test"])],
            ),
        )
        .await;
    f.authorize(&session_request(&cert, "deploy", &direct.id))
        .await
        .expect(StatusCode::FORBIDDEN);
    assert_eq!(
        f.audit("gateway.session.refused").await[0].details["reason"],
        json!("direct_only")
    );
    // A certificate signed by a foreign CA.
    let foreign = jafari_team_ca::FileSigner::generate("evil").unwrap();
    let key = jafari_team_ca::generate_ed25519("k").unwrap();
    let forged = jafari_team_ca::issue_user_certificate(
        &foreign,
        key.public_key(),
        &jafari_team_ca::UserCertRequest {
            serial: f.alice_cert.serial,
            key_id: f.alice_cert.key_id.clone(),
            principals: vec!["env-test".into()],
            now: f.app.state.now() as u64,
            ttl_secs: 3600,
            permit_pty: true,
            permit_port_forwarding: false,
            permit_agent_forwarding: false,
            source_addresses: vec![],
        },
    )
    .unwrap()
    .to_openssh()
    .unwrap();
    f.authorize(&session_request(&forged, "deploy", "web-gw"))
        .await
        .expect(StatusCode::FORBIDDEN);
    // A gateway without a valid token gets nothing.
    f.app
        .call(
            post(
                g::GATEWAY_SESSIONS,
                &session_request(&cert, "deploy", "web-gw"),
            )
            .bearer("jtg_nope"),
        )
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn revoked_certificate_disabled_device_member_or_policy_are_refused() {
    let f = fixture().await;
    let req = session_request(&f.alice_cert.certificate, "deploy", "web-gw");
    f.authorize(&req).await.expect(StatusCode::OK);

    // No policy any more.
    let policies: Vec<jafari_team_proto::Policy> = f
        .app
        .call(get(routes::ADMIN_POLICIES).bearer(&f.owner.token))
        .await
        .json();
    f.app
        .call(delete(&path(routes::ADMIN_POLICY, &policies[0].id)).bearer(&f.owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    f.authorize(&req).await.expect(StatusCode::FORBIDDEN);
    assert_eq!(
        f.audit("gateway.session.refused").await[0].details["reason"],
        json!("no_policy")
    );
    f.app
        .policy(
            &f.owner,
            &policy_for_roles("again", &[Role::Member], &[Environment::Testing]),
        )
        .await;
    f.authorize(&req).await.expect(StatusCode::OK);

    // The certificate revoked by serial.
    f.app
        .call(
            post(
                routes::ADMIN_REVOCATIONS,
                &RevocationRequest {
                    kind: RevocationKind::Certificate,
                    target: f.alice_cert.serial.to_string(),
                    reason: "test".into(),
                },
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK);
    f.authorize(&req).await.expect(StatusCode::FORBIDDEN);
    assert_eq!(
        f.audit("gateway.session.refused").await[0].details["reason"],
        json!("revoked")
    );

    // A second member: device disabled, then member disabled.
    let (bob, bob_session) = f.app.member("bob", Role::Member).await;
    let (bob_device, key) = f.app.register_device(&bob_session, "pc").await;
    let bob_cert: IssuedCertificate = f
        .app
        .request_certificate(&bob_session, &bob_device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let bob_req = session_request(&bob_cert.certificate, "deploy", "web-gw");
    f.authorize(&bob_req).await.expect(StatusCode::OK);
    f.app
        .call(
            post(
                &path(routes::ADMIN_DEVICE_DISABLE, &bob_device.id),
                &json!({}),
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK);
    let r = f.authorize(&bob_req).await.expect(StatusCode::FORBIDDEN);
    assert_eq!(r.code(), "device_disabled");
    f.app
        .call(
            send(
                Method::PATCH,
                &path(routes::ADMIN_MEMBER, &bob.id),
                &MemberPatch {
                    display_name: None,
                    role: None,
                    active: Some(false),
                },
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK);
    f.authorize(&bob_req).await.expect(StatusCode::FORBIDDEN);
    assert_eq!(
        f.audit("gateway.session.refused").await[0].details["reason"],
        json!("member_disabled")
    );
}

#[tokio::test]
async fn gateway_mode_rewrites_principals_and_reserves_the_prefix() {
    let f = fixture().await;
    let info: ServerGatewayInfo = f
        .app
        .call(get(&path(g::ADMIN_SERVER_GATEWAY, &f.server.id)).bearer(&f.owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let gw_principal = gw::principal(&f.server.id, "deploy");
    assert_eq!(
        info.principals[0].principals,
        std::slice::from_ref(&gw_principal)
    );
    assert_eq!(info.usernames, ["deploy%web-gw"]);

    // What an agent writes on that server: only the gateway principal, so
    // alice's direct certificate (env-test) is not accepted there.
    let mut tx = f.app.state.store.begin().await.unwrap();
    let row = tx.server_get(&f.server.id).await.unwrap().unwrap();
    let users = gw::bundle_os_users(tx.as_mut(), &row).await.unwrap();
    drop(tx);
    assert_eq!(
        users,
        [OsUser {
            user: "deploy".into(),
            principals: vec![gw_principal.clone()]
        }]
    );
    assert!(
        !users[0]
            .principals
            .iter()
            .any(|p| f.alice_cert.principals.contains(p)),
        "a direct certificate has no principal a gateway-only server accepts"
    );
    // `both` keeps the catalog's principals and adds the gateway one;
    // `direct` is exactly the catalog.
    assert_eq!(
        gw::apply_access(row.os_users.clone(), &row, ServerAccess::Both)[0].principals,
        ["env-test".to_owned(), gw_principal]
    );
    assert_eq!(
        gw::apply_access(row.os_users.clone(), &row, ServerAccess::Direct),
        row.os_users
    );

    // Nobody can list a gateway principal by hand.
    let r = f
        .app
        .call(
            post(
                routes::ADMIN_SERVERS,
                &server_input(
                    "sneaky",
                    Environment::Testing,
                    &[("root", &["gw-0000000000000000-root"])],
                ),
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::BAD_REQUEST);
    assert!(r.text().contains("reserved"));
}

#[tokio::test]
async fn an_access_request_grant_limits_the_session() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let server = app
        .server(
            &owner,
            &server_input(
                "db-prod",
                Environment::Production,
                &[("deploy", &["env-prod"])],
            ),
        )
        .await;
    put_server_gateway(
        &app,
        &owner,
        &server.id,
        ServerGatewaySettings {
            access: ServerAccess::Both,
            record_sessions: false,
            allow_sftp: false,
        },
    )
    .await;
    let gateway: Gateway = app
        .call(
            post(
                g::ADMIN_GATEWAYS,
                &GatewayInput {
                    name: "gw".into(),
                    address: "gw.acme.test".into(),
                    egress_addresses: vec!["10.0.0.0/24".into()],
                },
            )
            .bearer(&owner.token),
        )
        .await
        .json();
    let token = enroll_gateway(&app, &owner, &gateway.id).await;
    let mut jit = policy_for_roles("prod-jit", &[Role::Member], &[Environment::Production]);
    jit.requires_approval = true;
    app.policy(&owner, &jit).await;
    app.policy(
        &owner,
        &policy_for_roles("dev", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let (_, alice) = app.member("alice", Role::Member).await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let request: AccessRequest = app
        .call(
            post(
                p2::ACCESS_REQUESTS,
                &AccessRequestInput {
                    environment: Some(Environment::Production),
                    group_id: None,
                    duration_secs: 1200,
                    reason: "incident 42".into(),
                },
            )
            .bearer(&alice.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    app.call(
        post(
            &path(p2::ACCESS_REQUEST_DECIDE, &request.id),
            &json!({"approve": true, "comment": ""}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let cert: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let now = app.state.now();
    let grant: GatewaySessionGrant = app
        .call(
            post(
                g::GATEWAY_SESSIONS,
                &session_request(&cert.certificate, "deploy", "db-prod"),
            )
            .bearer(&token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(grant.deadline <= now + 1200, "clamped to the grant");
    assert!(!grant.record);
    let session_cert = Certificate::from_openssh(&grant.certificate).unwrap();
    assert!(session_cert.valid_before() as i64 <= grant.deadline + 1);
    assert_eq!(
        session_cert
            .critical_options()
            .get("source-address")
            .map(String::as_str),
        Some("10.0.0.0/24")
    );
    // After the grant: the next heartbeat ends the session.
    app.state.clock.advance(1300);
    let reply: GatewayHeartbeatReply = app
        .call(
            post(
                g::GATEWAY_HEARTBEAT,
                &GatewayHeartbeat {
                    sessions: vec![grant.session_id.clone()],
                    version: "t".into(),
                    refusals: vec![],
                },
            )
            .bearer(&token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(reply.terminate[0].reason, "deadline");
}

#[tokio::test]
async fn recordings_are_chained_size_limited_role_gated_and_audited() {
    let f = fixture().await;
    let grant = f.open().await;
    let id = grant.session_id.clone();
    let header = b"{\"version\":2,\"width\":80,\"height\":24}\n".to_vec();
    let line = b"[0.5,\"o\",\"hello\\r\\n\"]\n".to_vec();
    let c1 = gw::chain_next(&gw::chain_seed(&id), &header);
    let c2 = gw::chain_next(&c1, &line);

    f.upload(&id, 1, &header, "00")
        .await
        .expect(StatusCode::CONFLICT);
    f.upload(&id, 2, &line, &c2)
        .await
        .expect(StatusCode::CONFLICT);
    let ack: RecordingChunkAck = f
        .upload(&id, 1, &header, &c1)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(ack.chain, c1);
    // A retry with the same bytes is fine; other bytes are not.
    f.upload(&id, 1, &header, &c1).await.expect(StatusCode::OK);
    f.upload(&id, 1, &line, &c1)
        .await
        .expect(StatusCode::CONFLICT);
    f.upload(&id, 2, &line, &c2).await.expect(StatusCode::OK);

    let whole = [header.clone(), line.clone()].concat();
    let sha = crypto::sha256_hex(&whole);
    let ended = f
        .end(
            &id,
            &GatewaySessionEnd {
                reason: "closed".into(),
                terminated: false,
                chunks: 2,
                bytes: whole.len() as u64,
                chain: c2.clone(),
                sha256: sha.clone(),
            },
        )
        .await;
    assert_eq!(ended.status, GatewaySessionStatus::Ended);
    assert_eq!(ended.recording_sha256, sha);
    let record = &f.audit("gateway.session.ended").await[0];
    assert_eq!(record.details["recordingSha256"], json!(sha));
    assert_eq!(record.details["recordingChain"], json!(c2));
    assert_eq!(record.details["gatewayAgrees"], json!(true));
    // Nothing more after the end.
    f.upload(&id, 3, &line, &gw::chain_next(&c2, &line))
        .await
        .expect(StatusCode::CONFLICT);

    // Owner, admin and auditor read; a member does not.
    let (_, auditor) = f.app.member("audrey", Role::Auditor).await;
    let cast = f
        .app
        .call(get(&path(g::ADMIN_RECORDING_CAST, &id)).bearer(&auditor.token))
        .await
        .expect(StatusCode::OK);
    assert_eq!(cast.body, whole);
    assert_eq!(
        cast.headers[axum::http::header::CONTENT_TYPE],
        "application/x-asciicast"
    );
    let downloads = f.audit("recording.download").await;
    assert_eq!(downloads[0].details["by"], json!("audrey"));
    assert_eq!(downloads[0].details["sessionId"], json!(id));
    for p in [
        g::ADMIN_RECORDINGS.to_owned(),
        path(g::ADMIN_RECORDING, &id),
        path(g::ADMIN_RECORDING_CAST, &id),
        g::ADMIN_GATEWAY_SESSIONS.to_owned(),
    ] {
        f.app
            .call(get(&p).bearer(&f.alice_session.token))
            .await
            .expect(StatusCode::FORBIDDEN);
    }
    let list: Page<GatewaySession> = f
        .app
        .call(
            get(&format!("{}?memberId={}", g::ADMIN_RECORDINGS, f.alice.id)).bearer(&auditor.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(list.items.len(), 1);
    let none: Page<GatewaySession> = f
        .app
        .call(get(&format!("{}?serverId=other", g::ADMIN_RECORDINGS)).bearer(&auditor.token))
        .await
        .json();
    assert!(none.items.is_empty());
    // Only the owner changes recording settings.
    let (_, admin) = f.app.member("adam", Role::Admin).await;
    f.app
        .call(
            send(
                Method::PUT,
                g::ADMIN_GATEWAY_SETTINGS,
                &GatewaySettings::default(),
            )
            .bearer(&admin.token),
        )
        .await
        .expect(StatusCode::FORBIDDEN);

    // A changed stored chunk breaks the chain.
    f.store
        .with(|s| {
            s.gw_chunks.iter_mut().for_each(|(_, c)| {
                if c.seq == 2 {
                    c.data[1] ^= 1
                }
            })
        })
        .await;
    let mut tx = f.app.state.store.begin().await.unwrap();
    assert_eq!(
        gw::digest_recording(tx.as_mut(), &id).await.unwrap(),
        Err(2)
    );
}

#[tokio::test]
async fn a_recording_over_the_size_limit_is_refused() {
    let f = fixture().await;
    f.app
        .call(
            send(
                Method::PUT,
                g::ADMIN_GATEWAY_SETTINGS,
                &GatewaySettings {
                    max_recording_bytes: 1 << 20,
                    ..Default::default()
                },
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK);
    let id = f.open().await.session_id;
    let big = vec![b'x'; 400 * 1024];
    let mut chain = gw::chain_seed(&id);
    for seq in 1..=2 {
        chain = gw::chain_next(&chain, &big);
        f.upload(&id, seq, &big, &chain)
            .await
            .expect(StatusCode::OK);
    }
    let next = gw::chain_next(&chain, &big);
    f.upload(&id, 3, &big, &next)
        .await
        .expect(StatusCode::PAYLOAD_TOO_LARGE);
    let too_big = vec![b'x'; 600 * 1024];
    f.upload(&id, 3, &too_big, "x")
        .await
        .expect(StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn retention_purges_old_recordings() {
    let f = fixture().await;
    let id = f.open().await.session_id;
    let data = b"{\"version\":2}\n";
    let chain = gw::chain_next(&gw::chain_seed(&id), data);
    f.upload(&id, 1, data, &chain).await.expect(StatusCode::OK);
    f.end(&id, &plain_end("closed", false)).await;
    assert_eq!(gw::purge_due(&f.app.state).await.unwrap(), 0);
    f.app.state.clock.advance(91 * 86_400);
    let owner = f.app.owner_session().await;
    assert_eq!(gw::purge_due(&f.app.state).await.unwrap(), 1);
    f.app
        .call(get(&path(g::ADMIN_RECORDING_CAST, &id)).bearer(&owner.token))
        .await
        .expect(StatusCode::NOT_FOUND);
    let s: GatewaySession = f
        .app
        .call(get(&path(g::ADMIN_RECORDING, &id)).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(s.recording_purged);
    let purged: Page<AuditRecord> = f
        .app
        .call(get(&format!("{}?kind=recording.purged", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(purged.items.len(), 1);
    assert!(f.store.with(|s| s.gw_chunks.is_empty()).await);
}

#[tokio::test]
async fn revocation_and_admins_end_live_sessions() {
    let f = fixture().await;
    let a = f.open().await.session_id;
    let b = f.open().await.session_id;
    assert!(f.heartbeat(&[&a, &b]).await.terminate.is_empty());
    assert_eq!(
        f.heartbeat(&[&a, &b, "nope"]).await.terminate[0].reason,
        "unknown_session"
    );

    // An admin asks for one to end.
    let s: GatewaySession = f
        .app
        .call(
            post(
                &path(g::ADMIN_GATEWAY_SESSION_TERMINATE, &b),
                &TerminateRequest {
                    reason: "why".into(),
                },
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(s.terminate_requested);
    let reply = f.heartbeat(&[&a, &b]).await;
    assert_eq!(reply.terminate.len(), 1);
    assert_eq!(
        (
            reply.terminate[0].session_id.as_str(),
            reply.terminate[0].reason.as_str()
        ),
        (b.as_str(), "admin")
    );
    let ended = f.end(&b, &plain_end("admin", true)).await;
    assert_eq!(ended.status, GatewaySessionStatus::Terminated);
    assert_eq!(f.audit("gateway.session.terminated").await.len(), 1);

    // Revoking alice's certificate ends her other session.
    f.app
        .call(
            post(
                routes::ADMIN_REVOCATIONS,
                &RevocationRequest {
                    kind: RevocationKind::Certificate,
                    target: f.alice_cert.serial.to_string(),
                    reason: "stolen".into(),
                },
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK);
    assert_eq!(f.heartbeat(&[&a]).await.terminate[0].reason, "revoked");

    // Disabling the device is enough as well.
    f.app
        .call(
            post(
                &path(routes::ADMIN_DEVICE_DISABLE, &f.alice_device.id),
                &json!({}),
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK);
    assert_eq!(
        f.heartbeat(&[&a]).await.terminate[0].reason,
        "device_disabled"
    );

    // A session the gateway stops reporting is ended as lost.
    f.app.state.clock.advance(gw::LOST_AFTER_SECS + 1);
    f.heartbeat(&[]).await;
    let s: GatewaySession = f
        .app
        .call(get(&path(g::ADMIN_GATEWAY_SESSION, &a)).bearer(&f.owner.token))
        .await
        .json();
    assert_eq!(
        (s.status, s.end_reason.as_str()),
        (GatewaySessionStatus::Ended, "lost")
    );
}

#[tokio::test]
async fn a_deleted_gateway_loses_its_token_and_agentless_servers_get_host_certificates() {
    let f = fixture().await;
    f.app
        .call(get(g::GATEWAY_CONFIG).bearer(&f.gateway_token))
        .await
        .expect(StatusCode::OK);
    let host = jafari_team_ca::generate_ed25519("host").unwrap();
    let issued: jafari_team_proto::gateway::HostCertificateIssued = f
        .app
        .call(
            post(
                &path(g::ADMIN_SERVER_HOST_CERTIFICATE, &f.server.id),
                &jafari_team_proto::gateway::HostCertificateRequest {
                    host_public_key: host.public_key().to_openssh().unwrap(),
                },
            )
            .bearer(&f.owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let cert = Certificate::from_openssh(&issued.certificate).unwrap();
    assert_eq!(cert.valid_principals(), ["web-gw.acme.internal"]);
    f.app
        .call(delete(&path(g::ADMIN_GATEWAY, &f.gateway.id)).bearer(&f.owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    f.app
        .call(get(g::GATEWAY_CONFIG).bearer(&f.gateway_token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn refused_requests_inside_a_session_are_audited_up_to_a_cap() {
    let f = fixture().await;
    let id = f.open().await.session_id;
    let event = |kind: &str| jafari_team_proto::gateway::GatewaySessionEvent {
        kind: kind.into(),
        detail: "db.internal:5432\u{7}".into(),
    };
    let url = path(g::GATEWAY_SESSION_EVENTS, &id);
    f.app
        .call(post(&url, &event("direct-tcpip")).bearer(&f.gateway_token))
        .await
        .expect(StatusCode::NO_CONTENT);
    let audited = f.audit("gateway.session.denied_request").await;
    assert_eq!(audited.len(), 1);
    assert_eq!(audited[0].details["request"], json!("direct-tcpip"));
    assert_eq!(audited[0].details["detail"], json!("db.internal:5432?"));
    assert_eq!(audited[0].member_login.as_deref(), Some("alice"));
    for _ in 0..60 {
        f.app
            .call(post(&url, &event("x11")).bearer(&f.gateway_token))
            .await
            .expect(StatusCode::NO_CONTENT);
    }
    let all: Page<AuditRecord> = f
        .app
        .call(
            get(&format!(
                "{}?kind=gateway.session.denied_request&limit=200",
                routes::ADMIN_AUDIT
            ))
            .bearer(&f.owner.token),
        )
        .await
        .json();
    assert_eq!(all.items.len(), 50);
    // Another gateway's session is not this gateway's business.
    f.app
        .call(
            post(&path(g::GATEWAY_SESSION_EVENTS, "other"), &event("x11")).bearer(&f.gateway_token),
        )
        .await
        .expect(StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn logins_refused_at_the_gateway_are_audited_with_a_cap() {
    use jafari_team_proto::phase3_client::{
        GatewayRefusal, MAX_REFUSAL_RECORDS_PER_WINDOW, MAX_REFUSALS_PER_HEARTBEAT,
        REFUSAL_WINDOW_SECS,
    };
    let f = fixture().await;
    let refusal = |i: usize, reason: &str| GatewayRefusal {
        at: 1,
        client_address: format!("198.51.100.{}", i % 250),
        username: format!("deploy%web-gw\u{1b}[{i}m"),
        reason: reason.into(),
        fingerprint: "SHA256:abc".into(),
        key_id: String::new(),
        count: 3,
    };
    let beat = |refusals: Vec<GatewayRefusal>| {
        post(
            g::GATEWAY_HEARTBEAT,
            &GatewayHeartbeat {
                sessions: vec![],
                version: "t".into(),
                refusals,
            },
        )
        .bearer(&f.gateway_token)
    };
    f.app
        .call(beat(vec![refusal(1, "plain key"), refusal(2, "password")]))
        .await
        .expect(StatusCode::OK);
    let records = f.audit("gateway.login.refused").await;
    assert_eq!(records.len(), 2);
    let plain = records
        .iter()
        .find(|r| r.details["reason"] == "plain key")
        .unwrap();
    assert_eq!(plain.details["gatewayId"], json!(f.gateway.id));
    assert_eq!(plain.details["count"], 3);
    assert_eq!(plain.details["fingerprint"], "SHA256:abc");
    // Control characters from a hostile client never reach the log.
    assert_eq!(plain.details["username"], "deploy%web-gw[1m");

    // More than a heartbeat may carry, and more than a window allows: the
    // rest is counted, then written once when the window closes.
    let heartbeats = MAX_REFUSAL_RECORDS_PER_WINDOW as usize / MAX_REFUSALS_PER_HEARTBEAT + 2;
    for _ in 0..heartbeats {
        f.app
            .call(beat(
                (0..MAX_REFUSALS_PER_HEARTBEAT + 5)
                    .map(|i| refusal(i, "password"))
                    .collect(),
            ))
            .await
            .expect(StatusCode::OK);
    }
    assert_eq!(
        f.audit("gateway.login.refused&limit=500").await.len(),
        MAX_REFUSAL_RECORDS_PER_WINDOW as usize
    );
    assert!(f.audit("gateway.login.refused.suppressed").await.is_empty());
    let sent = 2 + heartbeats * (MAX_REFUSALS_PER_HEARTBEAT + 5);
    let suppressed = (sent - MAX_REFUSAL_RECORDS_PER_WINDOW as usize) * 3;
    f.app.state.clock.advance(REFUSAL_WINDOW_SECS);
    f.app.call(beat(vec![])).await.expect(StatusCode::OK);
    let summary = f.audit("gateway.login.refused.suppressed").await;
    assert_eq!(summary.len(), 1);
    assert_eq!(summary[0].details["suppressed"], suppressed as u64);
    // A new window writes again.
    f.app
        .call(beat(vec![refusal(9, "too many attempts")]))
        .await
        .expect(StatusCode::OK);
    assert_eq!(
        f.audit("gateway.login.refused&limit=500").await.len(),
        MAX_REFUSAL_RECORDS_PER_WINDOW as usize + 1
    );
}
