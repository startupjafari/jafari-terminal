//! The agent API (enrolment, bundle, 304, sshd events) and the SIEM export.

use std::sync::{Arc, Mutex};

use axum::http::{Method, StatusCode};
use base64::Engine;
use jafari_team_ca::ssh_key::{Certificate, PublicKey};
use jafari_team_proto::{
    AgentBundle, AgentEnrollRequest, AgentEnrollResponse, AgentReport, AuditRecord,
    EnrollmentToken, IssuedCertificate, Page, RevocationKind, RevocationRequest, SshdEvent, Trust,
};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;

use super::*;
use crate::siem;

pub(super) fn enroll_request(token: &str, host_key: &PrivateKey) -> AgentEnrollRequest {
    AgentEnrollRequest {
        token: token.into(),
        hostname: "web-1".into(),
        host_public_key: host_key.public_key().to_openssh().unwrap(),
        sshd_version: "OpenSSH_9.6p1".into(),
        agent_version: "1.0.0".into(),
    }
}

pub(super) async fn bundle(app: &App, agent_token: &str, query: &str) -> Reply {
    app.call(get(&format!("{}{query}", routes::AGENT_BUNDLE)).bearer(agent_token))
        .await
}

#[tokio::test]
async fn agent_enrols_fetches_bundles_and_reports() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Production]),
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
    assert!(!server.agent.enrolled);

    let token: EnrollmentToken = app
        .call(post(&path(routes::ADMIN_SERVER_ENROLL, &server.id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(token.token.starts_with("jte_"));
    assert_eq!(
        token.install_command,
        format!(
            "sudo jafari-team-agent enroll --server https://team.acme.test --token-stdin \
             <<'JAFARI_TEAM_ENROLL_TOKEN' && sudo systemctl enable --now \
             jafari-team-agent\n{}\nJAFARI_TEAM_ENROLL_TOKEN",
            token.token
        )
    );

    let host_key = jafari_team_ca::generate_ed25519("host").unwrap();
    // Wrong token, wrong kind of key.
    app.call(post(
        routes::AGENT_ENROLL,
        &enroll_request("jte_wrong", &host_key),
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);
    let mut bad_key = enroll_request(&token.token, &host_key);
    bad_key.host_public_key = "ssh-rsa AAAA nope".into();
    app.call(post(routes::AGENT_ENROLL, &bad_key))
        .await
        .expect(StatusCode::BAD_REQUEST);

    let enrolled: AgentEnrollResponse = app
        .call(post(
            routes::AGENT_ENROLL,
            &enroll_request(&token.token, &host_key),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(enrolled.server_id, server.id);
    assert!(enrolled.agent_token.starts_with("jta_"));
    // The enrolment token worked once.
    app.call(post(
        routes::AGENT_ENROLL,
        &enroll_request(&token.token, &host_key),
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);

    // First bundle: everything sshd needs.
    let trust: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    let first: AgentBundle = bundle(&app, &enrolled.agent_token, "")
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(first.user_cas, trust.user_cas);
    assert_eq!(first.os_users, server.os_users);
    assert_eq!(first.krl_version, trust.krl_version);
    assert_eq!(first.poll_interval_secs, 30);
    let krl = base64::engine::general_purpose::STANDARD
        .decode(&first.krl)
        .unwrap();
    assert_eq!(&krl[..8], b"SSHKRL\n\0");
    // The host certificate: signed by the host CA, for the catalog's host name
    // (not the name the agent reported), over the agent's host key.
    let host_cert = Certificate::from_openssh(first.host_certificate.as_deref().unwrap()).unwrap();
    let host_cas: Vec<PublicKey> = trust
        .host_cas
        .iter()
        .map(|k| PublicKey::from_openssh(k).unwrap())
        .collect();
    let now = app.state.now() as u64;
    assert!(jafari_team_ca::host_certificate_trusted(
        &host_cert,
        &host_cas,
        "web-1.acme.internal",
        now
    ));
    assert!(!jafari_team_ca::host_certificate_trusted(
        &host_cert, &host_cas, "web-1", now
    ));
    assert_eq!(host_cert.public_key(), host_key.public_key().key_data());

    // Nothing changed: 304, for as long as nothing changes.
    let current = format!(
        "?configVersion={}&krlVersion={}",
        first.config_version, first.krl_version
    );
    for _ in 0..2 {
        let unchanged = bundle(&app, &enrolled.agent_token, &current).await;
        assert_eq!(unchanged.status, StatusCode::NOT_MODIFIED);
        assert!(unchanged.body.is_empty());
    }
    // Only one of the two current: the full bundle.
    bundle(
        &app,
        &enrolled.agent_token,
        &format!("?configVersion={}", first.config_version),
    )
    .await
    .expect(StatusCode::OK);

    // An edit that sshd does not see (notes) keeps the version…
    let mut input = server_input(
        "web-1",
        Environment::Production,
        &[("deploy", &["env-prod"])],
    );
    input.notes = "behind the load balancer".into();
    let update = |input: &TeamServerInput| {
        send(Method::PUT, &path(routes::ADMIN_SERVER, &server.id), input).bearer(&owner.token)
    };
    app.call(update(&input)).await.expect(StatusCode::OK);
    assert_eq!(
        bundle(&app, &enrolled.agent_token, &current).await.status,
        StatusCode::NOT_MODIFIED
    );
    // …a change of OS users moves it.
    input.os_users.push(OsUser {
        user: "ops".into(),
        principals: vec!["env-prod".into(), "grp-sre".into()],
    });
    app.call(update(&input)).await.expect(StatusCode::OK);
    let second: AgentBundle = bundle(&app, &enrolled.agent_token, &current)
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(second.config_version > first.config_version);
    assert_eq!(second.os_users.len(), 2);
    assert_eq!(second.host_certificate, first.host_certificate);

    // A new address: a new host certificate, again a new version.
    input.host = "10.0.0.5".into();
    app.call(update(&input)).await.expect(StatusCode::OK);
    let third: AgentBundle = bundle(&app, &enrolled.agent_token, "").await.json();
    assert!(third.config_version > second.config_version);
    let renamed = Certificate::from_openssh(third.host_certificate.as_deref().unwrap()).unwrap();
    assert!(jafari_team_ca::host_certificate_trusted(
        &renamed, &host_cas, "10.0.0.5", now
    ));
    assert!(renamed.serial() > host_cert.serial());

    // A revocation moves the KRL version and nothing else.
    let (_, alice) = app.member("alice", Role::Member).await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let issued: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let current = format!(
        "?configVersion={}&krlVersion={}",
        third.config_version, third.krl_version
    );
    assert_eq!(
        bundle(&app, &enrolled.agent_token, &current).await.status,
        StatusCode::NOT_MODIFIED
    );
    app.call(
        post(
            routes::ADMIN_REVOCATIONS,
            &RevocationRequest {
                kind: RevocationKind::Certificate,
                target: issued.serial.to_string(),
                reason: "test".into(),
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let fourth: AgentBundle = bundle(&app, &enrolled.agent_token, &current)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(
        (fourth.config_version, fourth.krl_version),
        (third.config_version, third.krl_version + 1)
    );
    let krl = base64::engine::general_purpose::STANDARD
        .decode(&fourth.krl)
        .unwrap();
    assert!(krl.windows(8).any(|w| w == issued.serial.to_be_bytes()));

    // What sshd logged, as the agent parsed it.
    let event = |kind: &str, key_id: &str, serial: Option<u64>| SshdEvent {
        at: app.state.now() - 3,
        kind: kind.into(),
        os_user: "deploy".into(),
        key_id: key_id.into(),
        serial,
        source_ip: "203.0.113.7".into(),
        reason: String::new(),
    };
    let report = AgentReport {
        events: vec![
            event("accepted", &issued.key_id, Some(issued.serial)),
            // A serial with somebody else's key id is not attributed.
            event("rejected", "mallory@acme/x/1", Some(issued.serial)),
            event("closed", "", None),
            event("exploded", "", None),
            // sshd let somebody in without a team certificate.
            SshdEvent {
                reason: "no certificate: publickey".into(),
                ..event("accepted", "", None)
            },
        ],
        first_seq: Some(100),
        config_version: fourth.config_version,
        krl_version: fourth.krl_version,
        sshd_ok: true,
        sshd_version: "OpenSSH_9.7p1".into(),
        agent_version: "1.0.1".into(),
        error: String::new(),
    };
    app.call(post(routes::AGENT_EVENTS, &report).bearer(&enrolled.agent_token))
        .await
        .expect(StatusCode::NO_CONTENT);
    let log: Page<AuditRecord> = app
        .call(get(&format!("{}?source=agent", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    let kinds: Vec<&str> = log.items.iter().rev().map(|r| r.kind.as_str()).collect();
    assert_eq!(
        kinds,
        [
            "sshd.accepted",
            "sshd.rejected",
            "sshd.closed",
            "sshd.accepted.bypass"
        ]
    );
    let bypass = &log.items[0];
    assert_eq!(bypass.member_id, None);
    assert_eq!(bypass.details["reason"], "no certificate: publickey");
    assert_eq!(bypass.server_id.as_deref(), Some(server.id.as_str()));

    // Delivery is at-least-once: the same report again (its answer was
    // lost), now with one more event behind it, adds only the new event.
    let mut resent = report.clone();
    resent
        .events
        .push(event("accepted", "eve@elsewhere/x/9", Some(9)));
    for _ in 0..2 {
        app.call(post(routes::AGENT_EVENTS, &resent).bearer(&enrolled.agent_token))
            .await
            .expect(StatusCode::NO_CONTENT);
    }
    let log: Page<AuditRecord> = app
        .call(get(&format!("{}?source=agent", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    let kinds: Vec<&str> = log.items.iter().rev().map(|r| r.kind.as_str()).collect();
    assert_eq!(
        kinds,
        [
            "sshd.accepted",
            "sshd.rejected",
            "sshd.closed",
            "sshd.accepted.bypass",
            // A certificate this space did not issue is a bypass too.
            "sshd.accepted.bypass"
        ]
    );
    // An agent that does not number its events is recorded as it comes.
    // sshd names a revoked certificate only by the fingerprint of its key:
    // that is enough to say whose device it was.
    let unnumbered = AgentReport {
        events: vec![
            event("closed", "", None),
            SshdEvent {
                reason: format!("revoked: ED25519-CERT {}", device.fingerprint),
                ..event("rejected", "", None)
            },
        ],
        first_seq: None,
        ..report.clone()
    };
    app.call(post(routes::AGENT_EVENTS, &unnumbered).bearer(&enrolled.agent_token))
        .await
        .expect(StatusCode::NO_CONTENT);
    let closed: Page<AuditRecord> = app
        .call(get(&format!("{}?kind=sshd.closed", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(closed.items.len(), 2);
    let rejected: Page<AuditRecord> = app
        .call(get(&format!("{}?kind=sshd.rejected", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(rejected.items.len(), 2);
    assert_eq!(
        rejected.items[0].device_id.as_deref(),
        Some(device.id.as_str())
    );
    assert_eq!(rejected.items[0].member_login.as_deref(), Some("alice"));
    // A serial with somebody else's key id is attributed to nobody.
    assert_eq!(rejected.items[1].member_id, None);

    let log: Page<AuditRecord> = app
        .call(get(&format!("{}?kind=sshd.accepted", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    let accepted = log.items.last().unwrap();
    assert_eq!(accepted.member_login.as_deref(), Some("alice"));
    assert_eq!(accepted.device_id.as_deref(), Some(device.id.as_str()));
    assert_eq!(accepted.server_id.as_deref(), Some(server.id.as_str()));
    assert_eq!(accepted.environment, Some(Environment::Production));
    assert_eq!(accepted.details["sourceIp"], "203.0.113.7");

    // The admin sees the agent's state, including how far its KRL is.
    let seen: TeamServer = app
        .call(get(&path(routes::ADMIN_SERVER, &server.id)).bearer(&owner.token))
        .await
        .json();
    assert!(seen.agent.enrolled && seen.agent.host_certificate);
    assert_eq!(seen.agent.krl_version, Some(fourth.krl_version));
    assert_eq!(seen.agent.sshd_version.as_deref(), Some("OpenSSH_9.7p1"));
    assert!(seen.agent.last_seen_at.is_some());

    // A failing agent is on record once per distinct error.
    let failing = AgentReport {
        events: vec![],
        error: "sshd -t failed".into(),
        sshd_ok: false,
        ..report.clone()
    };
    for _ in 0..2 {
        app.call(post(routes::AGENT_EVENTS, &failing).bearer(&enrolled.agent_token))
            .await
            .expect(StatusCode::NO_CONTENT);
    }
    let errors: Page<AuditRecord> = app
        .call(get(&format!("{}?kind=agent.error", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(errors.items.len(), 1);

    // Tokens do not cross between people and agents.
    app.call(get(routes::AGENT_BUNDLE).bearer(&owner.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.call(get(routes::AGENT_BUNDLE))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.call(get(routes::ME).bearer(&enrolled.agent_token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.call(post(routes::CERT_NONCE, &Value::Null).bearer(&enrolled.agent_token))
        .await
        .expect(StatusCode::UNAUTHORIZED);

    // Enrolling again replaces the old agent; deleting the server ends it.
    let again: EnrollmentToken = app
        .call(post(&path(routes::ADMIN_SERVER_ENROLL, &server.id), &json!({})).bearer(&owner.token))
        .await
        .json();
    let replaced: AgentEnrollResponse = app
        .call(post(
            routes::AGENT_ENROLL,
            &enroll_request(&again.token, &host_key),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    bundle(&app, &enrolled.agent_token, "")
        .await
        .expect(StatusCode::UNAUTHORIZED);
    bundle(&app, &replaced.agent_token, "")
        .await
        .expect(StatusCode::OK);
    app.call(delete(&path(routes::ADMIN_SERVER, &server.id)).bearer(&owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    bundle(&app, &replaced.agent_token, "")
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn host_certificate_is_renewed_before_it_expires() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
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
    let token: EnrollmentToken = app
        .call(post(&path(routes::ADMIN_SERVER_ENROLL, &server.id), &json!({})).bearer(&owner.token))
        .await
        .json();
    let host_key = jafari_team_ca::generate_ed25519("host").unwrap();
    let enrolled: AgentEnrollResponse = app
        .call(post(
            routes::AGENT_ENROLL,
            &enroll_request(&token.token, &host_key),
        ))
        .await
        .json();
    let first: AgentBundle = bundle(&app, &enrolled.agent_token, "").await.json();
    let current = format!(
        "?configVersion={}&krlVersion={}",
        first.config_version, first.krl_version
    );

    app.state.clock.advance(19 * 86_400);
    assert_eq!(
        bundle(&app, &enrolled.agent_token, &current).await.status,
        StatusCode::NOT_MODIFIED
    );
    // Less than ten days left: the next poll carries a fresh certificate.
    app.state.clock.advance(2 * 86_400);
    let renewed: AgentBundle = bundle(&app, &enrolled.agent_token, &current)
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(renewed.config_version > first.config_version);
    assert_ne!(renewed.host_certificate, first.host_certificate);
    let cert = Certificate::from_openssh(renewed.host_certificate.as_deref().unwrap()).unwrap();
    assert!(cert.valid_before() as i64 > app.state.now() + 29 * 86_400);
}

/// Splits RFC 6587 octet-counted frames.
fn frames(mut bytes: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    while !bytes.is_empty() {
        let space = bytes.iter().position(|b| *b == b' ').unwrap();
        let len: usize = std::str::from_utf8(&bytes[..space])
            .unwrap()
            .parse()
            .unwrap();
        out.push(String::from_utf8(bytes[space + 1..space + 1 + len].to_vec()).unwrap());
        bytes = &bytes[space + 1 + len..];
    }
    out
}

async fn put_siem(app: &App, owner: &Session, siem: Value) {
    let mut settings: Value = app
        .call(get(routes::ADMIN_SETTINGS).bearer(&owner.token))
        .await
        .value();
    settings["siem"] = siem;
    app.call(send(Method::PUT, routes::ADMIN_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
}

#[tokio::test]
async fn siem_syslog_export_is_ordered_and_resumes() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    // Nothing configured: nothing sent, nothing skipped.
    assert_eq!(siem::run_once(&app.state).await, Ok(0));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target = listener.local_addr().unwrap().to_string();
    let received = Arc::new(Mutex::new(Vec::<u8>::new()));
    let sink = received.clone();
    let collector = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = Vec::new();
            let _ = socket.read_to_end(&mut buf).await;
            sink.lock().unwrap().extend_from_slice(&buf);
        }
    });
    put_siem(
        &app,
        &owner,
        json!({"kind": "syslog", "target": target, "tls": false, "token": ""}),
    )
    .await;

    let total = store.with(|s| s.audit.len()).await;
    assert_eq!(siem::run_once(&app.state).await, Ok(total));
    assert_eq!(siem::run_once(&app.state).await, Ok(0), "delivered once");
    // The collector appends after the connection closes; give it a moment.
    for _ in 0..50 {
        if frames(&received.lock().unwrap()).len() == total {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let messages = frames(&received.lock().unwrap());
    assert_eq!(messages.len(), total);
    for (i, m) in messages.iter().enumerate() {
        assert!(m.starts_with("<1"), "{m}");
        assert!(m.contains(" team.acme.test jafari-team-server - "));
        let json_part = &m[m.find(" - {").unwrap() + 3..];
        let record: AuditRecord = serde_json::from_str(json_part).unwrap();
        assert_eq!(record.seq, i as u64 + 1, "in order, none skipped");
    }
    assert!(messages.last().unwrap().contains(" settings.update - "));

    // The SIEM goes away: the export fails and the cursor stays. The dead
    // target is a port held bound but not listening, so a connection is
    // refused for sure: a port merely closed can be taken by a parallel
    // test, or become this very connection's source port (self-connect).
    collector.abort();
    let _ = collector.await;
    let dead = tokio::net::TcpSocket::new_v4().unwrap();
    dead.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    put_siem(
        &app,
        &owner,
        json!({"kind": "syslog", "target": dead.local_addr().unwrap().to_string(), "tls": false, "token": ""}),
    )
    .await;
    app.policy(
        &owner,
        &policy_for_roles("p", &[Role::Member], &[Environment::Development]),
    )
    .await;
    assert!(siem::run_once(&app.state).await.is_err());
    assert_eq!(store.with(|s| s.siem_cursor).await, total as i64);

    // It comes back (elsewhere): everything since the cursor arrives.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target = listener.local_addr().unwrap().to_string();
    let accept = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = Vec::new();
        socket.read_to_end(&mut buf).await.unwrap();
        buf
    });
    put_siem(
        &app,
        &owner,
        json!({"kind": "syslog", "target": target, "tls": false, "token": ""}),
    )
    .await;
    assert_eq!(siem::run_once(&app.state).await, Ok(3));
    drop(dead);
    let resumed = frames(&accept.await.unwrap());
    assert!(resumed[0].contains(" settings.update - "));
    assert!(resumed[1].contains(" policy.create - "));
    assert!(resumed[2].contains(" settings.update - "));
    assert_eq!(store.with(|s| s.siem_cursor).await, total as i64 + 3);
}

#[tokio::test]
async fn siem_webhook_export_carries_the_token() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    type Seen = Arc<Mutex<Vec<(String, Value)>>>;
    let seen: Seen = Arc::default();
    let fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let hook = {
        let (seen, fail) = (seen.clone(), fail.clone());
        axum::Router::new().route(
            "/ingest",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, axum::Json(body): axum::Json<Value>| {
                    let (seen, fail) = (seen.clone(), fail.clone());
                    async move {
                        if fail.load(std::sync::atomic::Ordering::SeqCst) {
                            return StatusCode::SERVICE_UNAVAILABLE;
                        }
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_owned();
                        seen.lock().unwrap().push((auth, body));
                        StatusCode::ACCEPTED
                    }
                },
            ),
        )
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/ingest", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, hook).await });
    put_siem(
        &app,
        &owner,
        json!({"kind": "webhook", "target": url, "tls": false, "token": "hook-t0ken"}),
    )
    .await;

    // A refusing webhook delivers nothing and loses nothing.
    let error = siem::run_once(&app.state).await.unwrap_err();
    assert!(error.contains("503") && !error.contains("t0ken"));
    fail.store(false, std::sync::atomic::Ordering::SeqCst);
    let delivered = siem::run_once(&app.state).await.unwrap();
    assert!(delivered >= 5);
    assert_eq!(siem::run_once(&app.state).await, Ok(0));
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].0, "Bearer hook-t0ken");
    assert_eq!(seen[0].1["space"], "acme");
    let records = seen[0].1["records"].as_array().unwrap();
    assert_eq!(records.len(), delivered);
    assert_eq!(records[0]["seq"], 1);
    assert_eq!(records[0]["kind"], "space.init");
    assert!(records[0]["hash"].as_str().unwrap().len() == 64);
}
