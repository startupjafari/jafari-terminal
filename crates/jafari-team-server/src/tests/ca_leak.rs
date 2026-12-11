//! D-46: revoked certificates do not keep a CA needed, and a CA whose key
//! leaked is retired at once (owner, reason, fingerprint; four-eyes when
//! on). Every flow runs here over the in-memory store and in `pg.rs` over
//! PostgreSQL.

use axum::http::StatusCode;
use jafari_team_ca::ssh_key::{Certificate, PublicKey};
use jafari_team_proto::gateway::{
    Gateway, GatewayConfig, GatewayEnrollRequest, GatewayEnrollResponse, GatewayInput,
    HostCertificateIssued, HostCertificateRequest, routes as g,
};
use jafari_team_proto::phase2::{
    CaEmergencyRetireRequest, CaEmergencyRetired, PendingChange, PendingChangeStatus, routes as p,
};
use jafari_team_proto::{
    AgentBundle, CaInfo, EnrollmentToken, IssuedCertificate, RevocationKind, RevocationRequest,
    Trust,
};
use serde_json::json;

use super::access::audit_log;
use super::agent_siem::bundle;
use super::control::{
    agent_catches_up, cas, enrolled, four_eyes_on, notifications, of_kind, revoke_serial, trusted,
};
use super::*;
use crate::notify;

fn emergency(app_token: &str, ca: &CaInfo, reason: &str) -> Call {
    post(
        &path(p::ADMIN_CA_EMERGENCY_RETIRE, &ca.id),
        &CaEmergencyRetireRequest {
            reason: reason.into(),
            fingerprint: ca.fingerprint.clone(),
        },
    )
    .bearer(app_token)
}

fn retire(token: &str, ca: &CaInfo) -> Call {
    post(&path(p::ADMIN_CA_RETIRE, &ca.id), &json!({})).bearer(token)
}

async fn rotate(app: &App, owner: &Session, kind: &str) -> (CaInfo, CaInfo) {
    let after: Vec<CaInfo> = app
        .call(post(p::ADMIN_CA_ROTATE, &json!({"kind": kind})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    (
        of_kind(&after, kind, "trust-only")[0].clone(),
        of_kind(&after, kind, "signing")[0].clone(),
    )
}

fn find(cas: &[CaInfo], id: &str) -> CaInfo {
    cas.iter().find(|c| c.id == id).unwrap().clone()
}

/// Whether `ca_line` signed the certificate line.
fn signed_with(certificate: &str, ca_line: &str) -> bool {
    let cert = Certificate::from_openssh(certificate).unwrap();
    cert.signature_key() == PublicKey::from_openssh(ca_line).unwrap().key_data()
}

/// A server without the agent whose host key was signed (prepared by hand).
async fn prepared_server(app: &App, owner: &Session, name: &str) {
    let server = app
        .server(
            owner,
            &server_input(name, Environment::Testing, &[("deploy", &["env-test"])]),
        )
        .await;
    let host = jafari_team_ca::generate_ed25519("legacy host").unwrap();
    let _: HostCertificateIssued = app
        .call(
            post(
                &path(g::ADMIN_SERVER_HOST_CERTIFICATE, &server.id),
                &HostCertificateRequest {
                    host_public_key: host.public_key().to_openssh().unwrap(),
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
}

/// An enrolled gateway; returns its token.
async fn gateway(app: &App, owner: &Session, name: &str) -> String {
    let gw: Gateway = app
        .call(
            post(
                g::ADMIN_GATEWAYS,
                &GatewayInput {
                    name: name.into(),
                    address: format!("{name}.acme.test:2222"),
                    egress_addresses: vec!["10.9.0.5".into()],
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let token: EnrollmentToken = app
        .call(post(&path(g::ADMIN_GATEWAY_ENROLL, &gw.id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let host = jafari_team_ca::generate_ed25519("gw host").unwrap();
    let enrolled: GatewayEnrollResponse = app
        .call(post(
            g::GATEWAY_ENROLL,
            &GatewayEnrollRequest {
                token: token.token,
                hostname: name.into(),
                host_public_key: host.public_key().to_openssh().unwrap(),
                version: "test".into(),
            },
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    enrolled.gateway_token
}

async fn gateway_config(app: &App, token: &str) -> GatewayConfig {
    app.call(get(g::GATEWAY_CONFIG).bearer(token))
        .await
        .expect(StatusCode::OK)
        .json()
}

// ───────────────────────── flows (both stores) ─────────────────────────

/// Revoked by serial, by disabling the device, by revoking the member: each
/// stops counting, and the old CA retires the normal way once none is left.
pub(super) async fn revoked_certificates_do_not_hold_a_ca(app: &App) {
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let (bob_row, bob) = app.member("bob", Role::Member).await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let issue = |s: &Session, d: &Device, k: &jafari_team_ca::ssh_key::PrivateKey| {
        let (s, d, k) = (s.clone(), d.clone(), k.clone());
        async move {
            app.request_certificate(&s, &d, &k)
                .await
                .expect(StatusCode::OK)
                .json::<IssuedCertificate>()
        }
    };
    // Issued in this order, each expiring later than the one before.
    let (phone, phone_key) = app.register_device(&bob, "phone").await;
    let by_member = issue(&bob, &phone, &phone_key).await;
    app.state.clock.advance(10);
    let alice2 = app.session_for(&alice_row.id).await;
    let (desktop, desktop_key) = app.register_device(&alice2, "desktop").await;
    let by_device = issue(&alice2, &desktop, &desktop_key).await;
    app.state.clock.advance(10);
    let (laptop, laptop_key) = app.register_device(&alice, "laptop").await;
    let by_serial = issue(&alice, &laptop, &laptop_key).await;
    assert!(by_member.valid_before < by_device.valid_before);
    assert!(by_device.valid_before < by_serial.valid_before);

    let (old, _) = rotate(app, &owner, "user").await;
    assert_eq!(old.needed_until, Some(by_serial.valid_before));
    let needed = || async { find(&cas(app, &owner).await, &old.id) };

    revoke_serial(app, &owner, by_serial.serial).await;
    assert_eq!(needed().await.needed_until, Some(by_device.valid_before));
    app.call(
        post(&path(routes::ADMIN_DEVICE_DISABLE, &desktop.id), &json!({})).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    assert_eq!(needed().await.needed_until, Some(by_member.valid_before));
    app.call(retire(&owner.token, &old))
        .await
        .expect(StatusCode::CONFLICT);
    app.call(
        post(
            routes::ADMIN_REVOCATIONS,
            &RevocationRequest {
                kind: RevocationKind::Member,
                target: bob_row.id.clone(),
                reason: "left".into(),
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let free = needed().await;
    assert!(free.blockers.is_empty(), "{:?}", free.blockers);
    assert_eq!(free.needed_until, None);
    let done: Vec<CaInfo> = app
        .call(retire(&owner.token, &old))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(find(&done, &old.id).state, "retired");
}

/// The user CA's key leaked: the old CA is retired while a certificate and a
/// break-glass certificate it signed are valid; agents get the trust list
/// without it, the member gets a certificate of the new CA.
pub(super) async fn emergency_retirement_of_the_user_ca(app: &App) {
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Testing]),
    )
    .await;
    let (_, agent) = enrolled(
        app,
        &owner,
        &server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    prepared_server(app, &owner, "legacy-1").await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let old_cert: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let safe = jafari_team_ca::generate_ed25519("safe").unwrap();
    app.call(
        post(
            p::ADMIN_BREAK_GLASS,
            &json!({"publicKey": safe.public_key().to_openssh().unwrap(),
                    "label": "safe-1", "ttlDays": 7, "justification": "drill"}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let before = agent_catches_up(app, &agent).await;

    let (old, new) = rotate(app, &owner, "user").await;
    assert!(old.blockers.iter().any(|b| b.contains("break-glass")));
    let during = agent_catches_up(app, &agent).await;
    assert_eq!(during.user_cas.len(), 2);

    // Owner only; the fingerprint must name it; a reason is required; only
    // a trust-only CA.
    app.call(emergency(&admin.token, &old, "leak"))
        .await
        .expect(StatusCode::FORBIDDEN);
    let wrong = CaInfo {
        fingerprint: new.fingerprint.clone(),
        ..old.clone()
    };
    let reply = app.call(emergency(&owner.token, &wrong, "leak")).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{}", reply.text());
    assert!(reply.text().contains("fingerprint"));
    app.call(emergency(&owner.token, &old, "  "))
        .await
        .expect(StatusCode::BAD_REQUEST);
    app.call(emergency(&owner.token, &old, &"x".repeat(501)))
        .await
        .expect(StatusCode::BAD_REQUEST);
    app.call(emergency(&owner.token, &new, "leak"))
        .await
        .expect(StatusCode::CONFLICT);
    // The normal way waits.
    app.call(retire(&owner.token, &old))
        .await
        .expect(StatusCode::CONFLICT);

    let out: CaEmergencyRetired = app
        .call(emergency(&owner.token, &old, "INC-42: user CA key leaked"))
        .await
        .expect(StatusCode::OK)
        .json();
    let retired = find(&out.cas, &old.id);
    assert_eq!(retired.state, "retired");
    assert!(!retired.active && retired.retired_at.is_some());
    assert!(
        out.overridden
            .iter()
            .any(|b| b.contains("user certificates"))
    );
    assert!(out.overridden.iter().any(|b| b.contains("break-glass")));
    assert_eq!(out.manual_servers, ["legacy-1"]);
    assert!(out.resigned.is_empty());
    app.call(emergency(&owner.token, &old, "again"))
        .await
        .expect(StatusCode::CONFLICT);

    // The agent sees a new configuration without the old CA: sshd refuses
    // the certificate the leaked key signed, accepts one of the new CA.
    let stale = bundle(
        app,
        &agent,
        &format!(
            "?configVersion={}&krlVersion={}",
            during.config_version, during.krl_version
        ),
    )
    .await
    .expect(StatusCode::OK)
    .json::<AgentBundle>();
    assert!(stale.config_version > during.config_version);
    assert!(stale.config_version > before.config_version);
    assert_eq!(stale.user_cas, std::slice::from_ref(&new.public_key));
    let now = app.state.now();
    assert!(!trusted(&old_cert.certificate, &stale.user_cas, now));
    let fresh: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(trusted(&fresh.certificate, &stale.user_cas, now));
    let alice = app.session_for(&alice_row.id).await;
    let trust: Trust = app
        .call(get(routes::TRUST).bearer(&alice.token))
        .await
        .json();
    assert_eq!(trust.user_cas, std::slice::from_ref(&new.public_key));

    // Audited and notified as critical; no "can be retired" afterwards.
    let raised = notifications(app, &owner.token, "?kind=ca.retired.emergency").await;
    assert_eq!(raised.len(), 1);
    assert_eq!(raised[0].severity, "critical");
    assert!(raised[0].title.contains("INC-42"));
    notify::monitor_tick(&app.state).await.unwrap();
    assert!(
        notifications(app, &owner.token, "?kind=ca.rotation.retirable")
            .await
            .is_empty()
    );
    let log = audit_log(app, &owner.token, "kind=ca.retire.emergency").await;
    assert_eq!(log.items.len(), 1);
    let d = &log.items[0].details;
    assert_eq!(d["reason"], "INC-42: user CA key leaked");
    assert_eq!(d["fingerprint"], old.fingerprint.as_str());
    assert_eq!(d["by"], "owner");
    assert_eq!(d["manualServers"], json!(["legacy-1"]));
    // The next rotation may start.
    rotate(app, &owner, "user").await;
}

/// With four-eyes on the owner's call waits for a second person.
pub(super) async fn emergency_retirement_under_four_eyes(app: &App) {
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    four_eyes_on(app, &owner).await;
    let (old, _) = rotate(app, &owner, "user").await;
    let change: PendingChange = app
        .call(emergency(&owner.token, &old, "INC-7: leaked"))
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    assert_eq!(change.kind, "ca.emergency_retire");
    assert_eq!(change.target_id.as_deref(), Some(old.id.as_str()));
    assert_eq!(change.change["reason"], "INC-7: leaked");
    assert_eq!(change.before.as_ref().unwrap()["state"], "trust-only");
    assert_eq!(find(&cas(app, &owner).await, &old.id).state, "trust-only");
    // A wrong fingerprint is refused before anything is proposed.
    let wrong = CaInfo {
        fingerprint: "SHA256:nope".into(),
        ..old.clone()
    };
    app.call(emergency(&owner.token, &wrong, "x"))
        .await
        .expect(StatusCode::BAD_REQUEST);
    let approve = |who: &Session| {
        post(
            &path(p::ADMIN_PENDING_CHANGE_APPROVE, &change.id),
            &json!({"comment": "confirmed by phone"}),
        )
        .bearer(&who.token)
    };
    app.call(approve(&owner))
        .await
        .expect(StatusCode::FORBIDDEN);
    let decided: PendingChange = app
        .call(approve(&admin))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(decided.status, PendingChangeStatus::Approved);
    assert_eq!(find(&cas(app, &owner).await, &old.id).state, "retired");
    let log = audit_log(app, &owner.token, "kind=ca.retire.emergency").await;
    assert_eq!(log.items[0].details["by"], "owner", "in the author's name");
}

/// The host CA's key leaked: clients stop trusting it, every server and
/// gateway gets a host certificate of the new CA.
pub(super) async fn emergency_retirement_of_the_host_ca(app: &App) {
    let owner = app.owner_session().await;
    let (_, agent) = enrolled(
        app,
        &owner,
        &server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    agent_catches_up(app, &agent).await;
    let gw = gateway(app, &owner, "gw-1").await;
    let first = gateway_config(app, &gw).await;
    prepared_server(app, &owner, "legacy-1").await;

    let (old, new) = rotate(app, &owner, "host").await;
    let gw_cert = first.host_certificate.clone().unwrap();
    assert!(signed_with(&gw_cert, &old.public_key));
    // The gateway and the server keep the old CA needed (normal way).
    assert!(
        old.blockers.iter().any(|b| b.contains("gw-1")),
        "{:?}",
        old.blockers
    );
    assert!(old.blockers.iter().any(|b| b.contains("web-1")));

    let out: CaEmergencyRetired = app
        .call(emergency(&owner.token, &old, "INC-9: host CA key leaked"))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(out.overridden.iter().any(|b| b.contains("gw-1")));
    assert!(out.overridden.iter().any(|b| b.contains("web-1")));
    assert_eq!(out.resigned, ["gw-1"]);
    assert_eq!(out.manual_servers, ["legacy-1"]);

    // Clients trust only the new host CA; the agent and the gateway get
    // host certificates of it with their next fetch.
    let trust: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    assert_eq!(trust.host_cas, std::slice::from_ref(&new.public_key));
    let b = agent_catches_up(app, &agent).await;
    assert!(signed_with(
        b.host_certificate.as_deref().unwrap(),
        &new.public_key
    ));
    let after = gateway_config(app, &gw).await;
    assert!(signed_with(
        after.host_certificate.as_deref().unwrap(),
        &new.public_key
    ));
    assert_eq!(after.host_cas, std::slice::from_ref(&new.public_key));
}

// ───────────────────────── in-memory runs ─────────────────────────

#[tokio::test]
async fn revoked_certificates_do_not_keep_the_previous_ca_needed() {
    let (app, _) = App::new().await;
    revoked_certificates_do_not_hold_a_ca(&app).await;
}

#[tokio::test]
async fn a_leaked_user_ca_is_retired_at_once() {
    let (app, _) = App::new().await;
    emergency_retirement_of_the_user_ca(&app).await;
}

#[tokio::test]
async fn an_emergency_retirement_waits_for_four_eyes() {
    let (app, _) = App::new().await;
    emergency_retirement_under_four_eyes(&app).await;
}

#[tokio::test]
async fn a_leaked_host_ca_is_retired_and_hosts_are_signed_again() {
    let (app, _) = App::new().await;
    emergency_retirement_of_the_host_ca(&app).await;
}

/// A normal host rotation now waits for gateways too, and has them re-signed.
#[tokio::test]
async fn a_host_rotation_waits_for_gateways_and_has_them_signed_again() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let gw = gateway(&app, &owner, "gw-1").await;
    gateway_config(&app, &gw).await;
    let (old, new) = rotate(&app, &owner, "host").await;
    assert!(old.blockers.iter().any(|b| b.contains("gw-1")));
    app.call(retire(&owner.token, &old))
        .await
        .expect(StatusCode::CONFLICT);
    let config = gateway_config(&app, &gw).await;
    assert!(signed_with(
        config.host_certificate.as_deref().unwrap(),
        &new.public_key
    ));
    assert!(find(&cas(&app, &owner).await, &old.id).blockers.is_empty());
    app.call(retire(&owner.token, &old))
        .await
        .expect(StatusCode::OK);
}
