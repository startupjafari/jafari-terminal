//! Who gets which certificate: policies, device proofs, revocation and the
//! KRL, the role matrix of the admin API, the audit chain.

use std::process::Command;

use axum::http::{Method, StatusCode};
use jafari_team_ca::ssh_key::{Certificate, HashAlg, PublicKey};
use jafari_team_proto::phase2::routes as p2;
use jafari_team_proto::server_ext::{ResetCredentialsRequest, ServerGroupInput, routes as x};
use jafari_team_proto::{
    AccessibleServer, AuditRecord, AuditVerification, CertNonce, CertificateRequest, ClientEvent,
    ClientEvents, DeviceStatus, IssuedCertificate, Member, MemberInput, MemberPatch, OpenSession,
    Page, PresenceEntry, PresenceReport, Revocation, RevocationKind, RevocationRequest,
    ServerGroup, SpaceSettings, Trust,
};
use serde_json::{Value, json};

use super::*;
use crate::audit;
use crate::ca;

pub(super) async fn audit_log(app: &App, token: &str, query: &str) -> Page<AuditRecord> {
    app.call(get(&format!("{}?{query}", routes::ADMIN_AUDIT)).bearer(token))
        .await
        .expect(StatusCode::OK)
        .json()
}

pub(super) async fn krl_bytes(app: &App) -> Vec<u8> {
    let mut tx = app.state.store.begin().await.unwrap();
    let space = tx.space().await.unwrap().unwrap();
    let cas = tx.cas().await.unwrap();
    ca::build_krl(tx.as_mut(), &space, &cas, app.state.now())
        .await
        .unwrap()
}

pub(super) fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Asks the real OpenSSH whether a certificate is revoked by a KRL. `None`
/// when `ssh-keygen` is not installed.
fn ssh_keygen_says_revoked(krl: &[u8], certificate: &str) -> Option<bool> {
    let dir = tempfile::tempdir().ok()?;
    let krl_path = dir.path().join("revoked.krl");
    let cert_path = dir.path().join("id-cert.pub");
    std::fs::write(&krl_path, krl).ok()?;
    std::fs::write(&cert_path, format!("{certificate}\n")).ok()?;
    let out = Command::new("ssh-keygen")
        .arg("-Q")
        .arg("-f")
        .arg(&krl_path)
        .arg(&cert_path)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    if text.contains("REVOKED") {
        Some(true)
    } else if text.contains(": ok") {
        Some(false)
    } else {
        panic!(
            "ssh-keygen -Q: {text} {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

#[track_caller]
pub(super) fn assert_revoked(krl: &[u8], certificate: &str, expected: bool) {
    match ssh_keygen_says_revoked(krl, certificate) {
        Some(actual) => assert_eq!(actual, expected, "ssh-keygen -Q disagrees"),
        None => eprintln!("ssh-keygen not found: KRL checked by content only"),
    }
}

#[tokio::test]
async fn certificate_carries_exactly_what_the_policies_grant() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (alice, session) = app.member("alice", Role::Member).await;
    let (device, key) = app.register_device(&session, "laptop-1").await;
    assert_eq!(device.status, DeviceStatus::Active);
    assert!(device.fingerprint.starts_with("SHA256:"));

    // No policy, no certificate — and no servers.
    let none = app.request_certificate(&session, &device, &key).await;
    assert_eq!(
        (none.status, none.code().as_str()),
        (StatusCode::FORBIDDEN, "no_access")
    );
    let visible: Vec<AccessibleServer> = app
        .call(get(routes::SERVERS).bearer(&session.token))
        .await
        .json();
    assert!(visible.is_empty());

    let group: ServerGroup = app
        .call(
            post(
                routes::ADMIN_GROUPS,
                &ServerGroupInput {
                    name: "Billing".into(),
                    principal: None,
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(group.principal, "grp-billing");
    app.policy(
        &owner,
        &policy_for_roles(
            "everyone: dev and staging",
            &[Role::Member],
            &[Environment::Development, Environment::Staging],
        ),
    )
    .await;
    let mut prod = policy_for_roles("alice: prod", &[], &[Environment::Production]);
    prod.subjects.member_ids = vec![alice.id.clone()];
    prod.group_ids = vec![group.id.clone()];
    prod.ttl_secs = 3600;
    prod.permit_port_forwarding = false;
    app.policy(&owner, &prod).await;
    // Policies for other people do not leak in.
    app.policy(
        &owner,
        &policy_for_roles("admins: testing", &[Role::Admin], &[Environment::Testing]),
    )
    .await;

    let now = app.state.now();
    let issued: IssuedCertificate = app
        .request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let expected = ["env-dev", "env-prod", "env-staging", "grp-billing"];
    assert_eq!(issued.principals, expected);
    assert_eq!(
        issued.key_id,
        format!("alice@acme/laptop-1/{}", issued.serial)
    );
    assert!(
        (issued.valid_before - now - 3600).abs() <= 2,
        "shortest lifetime wins"
    );
    assert!(
        (issued.renew_after - now - 2400).abs() <= 2,
        "renew at two thirds"
    );

    // What matters is what sshd will see: parse the certificate itself.
    let cert = Certificate::from_openssh(&issued.certificate).unwrap();
    assert_eq!(cert.serial(), issued.serial);
    assert_eq!(cert.key_id(), issued.key_id);
    assert_eq!(cert.valid_principals(), expected);
    assert_eq!(cert.valid_before() as i64, issued.valid_before);
    assert_eq!(cert.valid_after() as i64, issued.valid_after);
    assert_eq!(cert.public_key(), key.public_key().key_data());
    assert!(cert.extensions().contains_key("permit-pty"));
    assert!(!cert.extensions().contains_key("permit-port-forwarding"));
    assert!(!cert.extensions().contains_key("permit-agent-forwarding"));
    assert!(cert.critical_options().is_empty());
    let trust: Trust = app
        .call(get(routes::TRUST).bearer(&session.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!((trust.user_cas.len(), trust.host_cas.len()), (1, 1));
    assert_ne!(trust.user_cas, trust.host_cas);
    let user_ca = PublicKey::from_openssh(&trust.user_cas[0]).unwrap();
    let host_ca = PublicKey::from_openssh(&trust.host_cas[0]).unwrap();
    cert.validate_at(now as u64, [&user_ca.fingerprint(HashAlg::Sha256)])
        .unwrap();
    assert!(
        cert.validate_at(now as u64, [&host_ca.fingerprint(HashAlg::Sha256)])
            .is_err(),
        "the host CA never signs user certificates"
    );

    // Serials only grow.
    let next: IssuedCertificate = app
        .request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(next.serial, issued.serial + 1);

    // The catalog shows what those principals open, nothing else.
    let mut web = server_input(
        "web-1",
        Environment::Production,
        &[
            ("deploy", &["env-prod"]),
            ("dev", &["env-dev", "grp-billing"]),
            ("root", &["env-test"]),
        ],
    );
    web.group_id = Some(group.id.clone());
    app.server(&owner, &web).await;
    app.server(
        &owner,
        &server_input("lab-1", Environment::Testing, &[("root", &["env-test"])]),
    )
    .await;
    let visible: Vec<AccessibleServer> = app
        .call(get(routes::SERVERS).bearer(&session.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].name, "web-1");
    assert_eq!(visible[0].os_users, ["deploy", "dev"]);
    assert_eq!(visible[0].group.as_deref(), Some("Billing"));

    // A source restriction becomes a critical option.
    let mut vpn = policy_for_roles("vpn only", &[Role::Member], &[Environment::Development]);
    vpn.source_addresses = vec!["10.8.0.1/16".into()];
    app.policy(&owner, &vpn).await;
    let restricted: IssuedCertificate = app
        .request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let cert = Certificate::from_openssh(&restricted.certificate).unwrap();
    assert_eq!(
        cert.critical_options()
            .get("source-address")
            .map(String::as_str),
        Some("10.8.0.0/16")
    );

    // The issue is on record with everything an investigator needs.
    let log = audit_log(&app, &owner.token, "kind=certificate.issue").await;
    assert_eq!(log.items.len(), 3);
    let first = log.items.last().unwrap();
    assert_eq!(first.source, "server");
    assert_eq!(first.member_login.as_deref(), Some("alice"));
    assert_eq!(first.device_id.as_deref(), Some(device.id.as_str()));
    assert_eq!(first.details["serial"], issued.serial);
    assert_eq!(first.details["keyId"], issued.key_id);
    assert_eq!(first.details["principals"], json!(expected));
    assert_eq!(first.details["ttlSecs"], 3600);
    assert_eq!(
        first.details["policies"],
        json!(["everyone: dev and staging", "alice: prod"])
    );
}

#[tokio::test]
async fn device_proof_cannot_be_replayed_or_borrowed() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let (_, alice) = app.member("alice", Role::Member).await;
    let (_, bob) = app.member("bob", Role::Member).await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let (bob_device, bob_key) = app.register_device(&bob, "laptop").await;

    let app = &app;
    let nonce = |session: &Session| {
        let call = post(routes::CERT_NONCE, &Value::Null).bearer(&session.token);
        async move {
            app.call(call)
                .await
                .expect(StatusCode::OK)
                .json::<CertNonce>()
                .nonce
        }
    };
    let ask = |session: &Session, device_id: &str, nonce: &str, proof: String| {
        let call = post(
            routes::CERTIFICATES,
            &CertificateRequest {
                device_id: device_id.to_owned(),
                nonce: nonce.to_owned(),
                proof,
            },
        )
        .bearer(&session.token);
        async move { app.call(call).await }
    };
    let proof = |key: &PrivateKey, session: &Session, device_id: &str, nonce: &str| {
        jafari_team_ca::sign_proof(key, &session.id, device_id, nonce).unwrap()
    };
    #[track_caller]
    fn rejected(reply: &Reply) {
        assert_eq!(
            (reply.status, reply.code().as_str()),
            (StatusCode::FORBIDDEN, "proof_rejected")
        );
    }

    // A good request works once; the very same request again does not.
    let n = nonce(&alice).await;
    let p = proof(&key, &alice, &device.id, &n);
    ask(&alice, &device.id, &n, p.clone())
        .await
        .expect(StatusCode::OK);
    rejected(&ask(&alice, &device.id, &n, p).await);

    // A nonce is bound to the session that asked for it.
    let n = nonce(&bob).await;
    rejected(&ask(&alice, &device.id, &n, proof(&key, &alice, &device.id, &n)).await);
    // The proof must come from the registered key…
    let n = nonce(&alice).await;
    rejected(
        &ask(
            &alice,
            &device.id,
            &n,
            proof(&bob_key, &alice, &device.id, &n),
        )
        .await,
    );
    // …over this session, this device and this nonce.
    let n = nonce(&alice).await;
    rejected(&ask(&alice, &device.id, &n, proof(&key, &bob, &device.id, &n)).await);
    let n = nonce(&alice).await;
    let other = nonce(&alice).await;
    rejected(
        &ask(
            &alice,
            &device.id,
            &n,
            proof(&key, &alice, &device.id, &other),
        )
        .await,
    );
    let n = nonce(&alice).await;
    rejected(&ask(&alice, &device.id, &n, "not a signature".into()).await);
    // A made-up nonce, and one that got old.
    rejected(
        &ask(
            &alice,
            &device.id,
            "jtn_made_up",
            proof(&key, &alice, &device.id, "jtn_made_up"),
        )
        .await,
    );
    let n = nonce(&alice).await;
    app.state.clock.advance(61);
    rejected(&ask(&alice, &device.id, &n, proof(&key, &alice, &device.id, &n)).await);

    // Somebody else's device does not exist for you, even with its key.
    let n = nonce(&alice).await;
    let stolen = ask(
        &alice,
        &bob_device.id,
        &n,
        proof(&bob_key, &alice, &bob_device.id, &n),
    )
    .await;
    assert_eq!(stolen.status, StatusCode::NOT_FOUND);

    let refused = audit_log(app, &owner.token, "kind=certificate.refused").await;
    assert_eq!(refused.items.len(), 8);
    assert!(
        refused
            .items
            .iter()
            .all(|r| r.member_login.as_deref() == Some("alice"))
    );
    assert_eq!(
        audit_log(app, &owner.token, "kind=certificate.issue")
            .await
            .items
            .len(),
        1
    );
}

#[tokio::test]
async fn devices_wait_for_approval_when_the_space_says_so() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let mut settings: SpaceSettings = app
        .call(get(routes::ADMIN_SETTINGS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    settings.require_device_approval = true;
    app.call(send(Method::PUT, routes::ADMIN_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);

    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    assert_eq!(device.status, DeviceStatus::Pending);
    let pending = app.request_certificate(&alice, &device, &key).await;
    assert_eq!(
        (pending.status, pending.code().as_str()),
        (StatusCode::FORBIDDEN, "device_pending")
    );

    // Registering the same key again is the same device; other keys must be
    // ed25519 and the name must be free.
    let again = app
        .call(
            post(
                routes::DEVICES,
                &RegisterDeviceRequest {
                    name: "other-name".into(),
                    platform: "linux".into(),
                    public_key: device.public_key.clone(),
                },
            )
            .bearer(&alice.token),
        )
        .await
        .expect(StatusCode::OK)
        .json::<Device>();
    assert_eq!(again.id, device.id);
    // A second device is registered from its own sign-in.
    let elsewhere = app.session_for(&alice_row.id).await;
    let register = |name: &str, key: &str| {
        post(
            routes::DEVICES,
            &RegisterDeviceRequest {
                name: name.into(),
                platform: "linux".into(),
                public_key: key.into(),
            },
        )
        .bearer(&elsewhere.token)
    };
    let fresh = jafari_team_ca::generate_ed25519("x")
        .unwrap()
        .public_key()
        .to_openssh()
        .unwrap();
    app.call(register("laptop", &fresh))
        .await
        .expect(StatusCode::CONFLICT);
    app.call(register("bad/name", &fresh))
        .await
        .expect(StatusCode::BAD_REQUEST);
    let rsa = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC0 not-a-real-key";
    app.call(register("rsa", rsa))
        .await
        .expect(StatusCode::BAD_REQUEST);
    let ecdsa = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBHwf2HMM5TRXvo2SQJjsNkiDD5KqiiNjrGVv3UUh+mMT5RHxiRtOnlqvjhQtBq0VpmpCV/PwUdhOig4vkbqAcEc= k";
    app.call(register("ecdsa", ecdsa))
        .await
        .expect(StatusCode::BAD_REQUEST);

    let approved: Device = app
        .call(
            post(&path(routes::ADMIN_DEVICE_APPROVE, &device.id), &json!({})).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(approved.status, DeviceStatus::Active);
    let issued: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();

    let disabled: Device = app
        .call(
            post(&path(routes::ADMIN_DEVICE_DISABLE, &device.id), &json!({})).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(disabled.status, DeviceStatus::Disabled);
    // The Terminal on that device is signed out with it…
    app.call(get(routes::ME).bearer(&alice.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    // …and a new sign-in gets nothing for the disabled key.
    let alice = app.session_for(&alice_row.id).await;
    let refused = app.request_certificate(&alice, &device, &key).await;
    assert_eq!(
        (refused.status, refused.code().as_str()),
        (StatusCode::FORBIDDEN, "device_disabled")
    );
    // The certificate it already holds is dead through the KRL.
    assert_revoked(&krl_bytes(&app).await, &issued.certificate, true);
    // A revoked key never comes back.
    app.call(
        post(&path(routes::ADMIN_DEVICE_APPROVE, &device.id), &json!({})).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::CONFLICT);
    app.call(register("laptop-2", &device.public_key))
        .await
        .expect(StatusCode::CONFLICT);

    let listed: Vec<Device> = app
        .call(get(&format!("{}?status=disabled", routes::ADMIN_DEVICES)).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].last_certificate_at.is_some());
}

#[tokio::test]
async fn revocation_reaches_the_krl() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let (bob_row, bob) = app.member("bob", Role::Member).await;
    let (alice_device, alice_key) = app.register_device(&alice, "laptop").await;
    // Another device is another sign-in: a session belongs to one device.
    let alice_on_tablet = app.session_for(&alice_row.id).await;
    let (alice_phone, alice_phone_key) = app.register_device(&alice_on_tablet, "tablet").await;
    let (bob_device, bob_key) = app.register_device(&bob, "laptop").await;
    let cert = |reply: Reply| reply.expect(StatusCode::OK).json::<IssuedCertificate>();
    let a1 = cert(
        app.request_certificate(&alice, &alice_device, &alice_key)
            .await,
    );
    let a2 = cert(
        app.request_certificate(&alice, &alice_device, &alice_key)
            .await,
    );
    let a3 = cert(
        app.request_certificate(&alice_on_tablet, &alice_phone, &alice_phone_key)
            .await,
    );
    let b1 = cert(app.request_certificate(&bob, &bob_device, &bob_key).await);

    let trust = || async {
        app.call(get(routes::TRUST).bearer(&owner.token))
            .await
            .json::<Trust>()
            .krl_version
    };
    let v0 = trust().await;
    let empty = krl_bytes(&app).await;
    for c in [&a1, &a2, &a3, &b1] {
        assert_revoked(&empty, &c.certificate, false);
    }

    let revoke = |kind: RevocationKind, target: String| {
        post(
            routes::ADMIN_REVOCATIONS,
            &RevocationRequest {
                kind,
                target,
                reason: "lost laptop".into(),
            },
        )
        .bearer(&owner.token)
    };

    // One certificate, by serial.
    let r: Revocation = app
        .call(revoke(RevocationKind::Certificate, a1.serial.to_string()))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.krl_version, v0 + 1);
    assert_eq!(trust().await, v0 + 1);
    let krl = krl_bytes(&app).await;
    assert_eq!(&krl[12..20], &(v0 + 1).to_be_bytes(), "KRL version field");
    assert!(contains(&krl, &a1.serial.to_be_bytes()));
    assert_revoked(&krl, &a1.certificate, true);
    assert_revoked(&krl, &a2.certificate, false);
    assert_revoked(&krl, &b1.certificate, false);

    // A device: its key, so every certificate it ever got.
    app.call(revoke(RevocationKind::Device, bob_device.id.clone()))
        .await
        .expect(StatusCode::OK);
    let krl = krl_bytes(&app).await;
    let bob_blob = PublicKey::from_openssh(&bob_device.public_key)
        .unwrap()
        .to_bytes()
        .unwrap();
    assert!(contains(&krl, &bob_blob));
    assert_revoked(&krl, &b1.certificate, true);
    assert_revoked(&krl, &a2.certificate, false);
    app.call(get(routes::ME).bearer(&bob.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let bob = app.session_for(&bob_row.id).await;
    let refused = app.request_certificate(&bob, &bob_device, &bob_key).await;
    assert_eq!(refused.code(), "device_disabled");

    // Offboarding: sessions end, all devices are revoked.
    let patched: Member = app
        .call(
            send(
                Method::PATCH,
                &path(routes::ADMIN_MEMBER, &alice_row.id),
                &MemberPatch {
                    display_name: None,
                    role: None,
                    active: Some(false),
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(!patched.active);
    app.call(get(routes::ME).bearer(&alice.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.call(post(routes::CERT_NONCE, &Value::Null).bearer(&alice.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let krl = krl_bytes(&app).await;
    assert_eq!(trust().await, v0 + 3);
    for c in [&a1, &a2, &a3, &b1] {
        assert_revoked(&krl, &c.certificate, true);
    }
    let devices: Vec<Device> = app
        .call(
            get(&format!(
                "{}?memberId={}",
                routes::ADMIN_DEVICES,
                alice_row.id
            ))
            .bearer(&owner.token),
        )
        .await
        .json();
    assert!(devices.len() == 2 && devices.iter().all(|d| d.status == DeviceStatus::Disabled));

    let list: Vec<Revocation> = app
        .call(get(routes::ADMIN_REVOCATIONS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let kinds: Vec<RevocationKind> = list.iter().map(|r| r.kind).collect();
    assert_eq!(
        kinds,
        [
            RevocationKind::Member,
            RevocationKind::Device,
            RevocationKind::Certificate
        ]
    );
    assert_eq!(list[0].by_member_id.as_deref(), Some(app.owner_id.as_str()));
    for kind in [
        "certificate.revoke",
        "device.revoke",
        "member.revoke",
        "member.deactivate",
    ] {
        assert_eq!(
            audit_log(&app, &owner.token, &format!("kind={kind}"))
                .await
                .items
                .len(),
            1,
            "{kind}"
        );
    }

    // Unknown targets; a serial the server never issued is still revoked.
    app.call(revoke(RevocationKind::Device, "nope".into()))
        .await
        .expect(StatusCode::NOT_FOUND);
    app.call(revoke(RevocationKind::Certificate, "abc".into()))
        .await
        .expect(StatusCode::BAD_REQUEST);
    app.call(revoke(RevocationKind::Certificate, "999999".into()))
        .await
        .expect(StatusCode::OK);
    assert!(contains(&krl_bytes(&app).await, &999_999u64.to_be_bytes()));

    // Entries leave the KRL once nothing they cover can still be valid.
    app.state.clock.advance(13 * 3600);
    let later = krl_bytes(&app).await;
    assert_eq!(later.len(), empty.len(), "only the header is left");
    assert_eq!(
        &later[12..20],
        &(v0 + 4).to_be_bytes(),
        "the version never goes back"
    );
}

#[tokio::test]
async fn admin_api_role_matrix() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (admin_row, admin) = app.member("admin", Role::Admin).await;
    let (member_row, member) = app.member("member", Role::Member).await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    // The member the table's changing calls act on (a reset ends sessions).
    let (target_row, _) = app.member("target", Role::Member).await;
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
    let policy = app
        .policy(
            &owner,
            &policy_for_roles("p", &[Role::Member], &[Environment::Development]),
        )
        .await;
    let group: ServerGroup = app
        .call(
            post(
                routes::ADMIN_GROUPS,
                &ServerGroupInput {
                    name: "G".into(),
                    principal: None,
                },
            )
            .bearer(&owner.token),
        )
        .await
        .json();
    let (device, _) = app.register_device(&member, "laptop").await;
    // Something every role may ask for (phase 2: access on request).
    app.policy(
        &owner,
        &PolicyInput {
            requires_approval: true,
            ..policy_for_roles(
                "on request",
                &[Role::Owner, Role::Admin, Role::Member, Role::Auditor],
                &[Environment::Testing],
            )
        },
    )
    .await;
    let security: Value = app
        .call(get(p2::ADMIN_SECURITY_SETTINGS).bearer(&owner.token))
        .await
        .json();
    let settings: SpaceSettings = app
        .call(get(routes::ADMIN_SETTINGS).bearer(&owner.token))
        .await
        .json();

    const OWNER: u8 = 1;
    const ADMIN: u8 = 2;
    const MEMBER: u8 = 4;
    const AUDITOR: u8 = 8;
    let manage = OWNER | ADMIN;
    let read_audit = OWNER | ADMIN | AUDITOR;
    let everyone = OWNER | ADMIN | MEMBER | AUDITOR;
    let j = |v: Value| Some(v);
    let member_input = json!({"login": "x1", "email": "x1@acme.test", "displayName": "X", "role": "member", "initialPassword": null});
    let server_body =
        serde_json::to_value(server_input("web-9", Environment::Testing, &[])).unwrap();
    let policy_body = serde_json::to_value(policy_for_roles("p9", &[Role::Member], &[])).unwrap();
    // (method, path, body, roles that are let in)
    let table: Vec<(Method, String, Option<Value>, u8)> = vec![
        (Method::GET, routes::ADMIN_MEMBERS.into(), None, manage),
        (
            Method::POST,
            routes::ADMIN_MEMBERS.into(),
            j(member_input),
            manage,
        ),
        (
            Method::GET,
            path(routes::ADMIN_MEMBER, &member_row.id),
            None,
            manage,
        ),
        (
            Method::PATCH,
            path(routes::ADMIN_MEMBER, &target_row.id),
            j(json!({"displayName": "M", "role": null, "active": null})),
            manage,
        ),
        (
            Method::POST,
            path(x::ADMIN_MEMBER_RESET, &target_row.id),
            j(json!({"initialPassword": "temporary-1"})),
            manage,
        ),
        (Method::GET, routes::ADMIN_DEVICES.into(), None, manage),
        (
            Method::POST,
            path(routes::ADMIN_DEVICE_APPROVE, &device.id),
            j(json!({})),
            manage,
        ),
        (Method::GET, routes::ADMIN_GROUPS.into(), None, manage),
        (
            Method::POST,
            routes::ADMIN_GROUPS.into(),
            j(json!({"name": "G2", "principal": null})),
            manage,
        ),
        (
            Method::PUT,
            path(routes::ADMIN_GROUP, &group.id),
            j(json!({"name": "G", "principal": null})),
            manage,
        ),
        (
            Method::DELETE,
            path(routes::ADMIN_GROUP, "missing"),
            None,
            manage,
        ),
        (Method::GET, routes::ADMIN_SERVERS.into(), None, manage),
        (
            Method::POST,
            routes::ADMIN_SERVERS.into(),
            j(server_body.clone()),
            manage,
        ),
        (
            Method::GET,
            path(routes::ADMIN_SERVER, &server.id),
            None,
            manage,
        ),
        (
            Method::PUT,
            path(routes::ADMIN_SERVER, "missing"),
            j(server_body),
            manage,
        ),
        (
            Method::DELETE,
            path(routes::ADMIN_SERVER, "missing"),
            None,
            manage,
        ),
        (
            Method::POST,
            path(routes::ADMIN_SERVER_ENROLL, &server.id),
            j(json!({})),
            manage,
        ),
        (Method::GET, routes::ADMIN_POLICIES.into(), None, manage),
        (
            Method::POST,
            routes::ADMIN_POLICIES.into(),
            j(policy_body.clone()),
            manage,
        ),
        (
            Method::GET,
            path(routes::ADMIN_POLICY, &policy.id),
            None,
            manage,
        ),
        (
            Method::PUT,
            path(routes::ADMIN_POLICY, "missing"),
            j(policy_body),
            manage,
        ),
        (
            Method::DELETE,
            path(routes::ADMIN_POLICY, "missing"),
            None,
            manage,
        ),
        (Method::GET, routes::ADMIN_REVOCATIONS.into(), None, manage),
        (
            Method::POST,
            routes::ADMIN_REVOCATIONS.into(),
            j(json!({"kind": "device", "target": "missing", "reason": "r"})),
            manage,
        ),
        (Method::GET, routes::ADMIN_AUDIT.into(), None, read_audit),
        (
            Method::GET,
            routes::ADMIN_AUDIT_VERIFY.into(),
            None,
            read_audit,
        ),
        (Method::GET, routes::ADMIN_PRESENCE.into(), None, read_audit),
        (Method::GET, routes::ADMIN_CAS.into(), None, manage),
        (Method::GET, routes::ADMIN_SETTINGS.into(), None, manage),
        (
            Method::PUT,
            routes::ADMIN_SETTINGS.into(),
            j(serde_json::to_value(&settings).unwrap()),
            OWNER,
        ),
        (
            Method::POST,
            path(routes::ADMIN_DEVICE_DISABLE, "missing"),
            j(json!({})),
            manage,
        ),
        // ── phase 2 ──
        (Method::GET, p2::ACCESS_REQUESTABLE.into(), None, everyone),
        (Method::GET, p2::ACCESS_REQUESTS.into(), None, everyone),
        (
            Method::POST,
            p2::ACCESS_REQUESTS.into(),
            j(
                json!({"environment": "testing", "groupId": null, "durationSecs": 600,
                     "reason": "matrix"}),
            ),
            everyone,
        ),
        (
            Method::POST,
            path(p2::ACCESS_REQUEST_CANCEL, "missing"),
            j(json!({})),
            everyone,
        ),
        (
            Method::POST,
            path(p2::ACCESS_REQUEST_DECIDE, "missing"),
            j(json!({"approve": true, "comment": ""})),
            everyone,
        ),
        (
            Method::GET,
            p2::ADMIN_ACCESS_REQUESTS.into(),
            None,
            read_audit,
        ),
        (
            Method::POST,
            path(p2::ADMIN_ACCESS_REQUEST_REVOKE, "missing"),
            j(json!({"comment": ""})),
            manage,
        ),
        (
            Method::GET,
            p2::ADMIN_PENDING_CHANGES.into(),
            None,
            read_audit,
        ),
        (
            Method::POST,
            path(p2::ADMIN_PENDING_CHANGE_APPROVE, "missing"),
            j(json!({"comment": ""})),
            manage,
        ),
        (
            Method::POST,
            path(p2::ADMIN_PENDING_CHANGE_REJECT, "missing"),
            j(json!({"comment": ""})),
            manage,
        ),
        (
            Method::POST,
            path(p2::ADMIN_PENDING_CHANGE_CANCEL, "missing"),
            j(json!({})),
            manage,
        ),
        (
            Method::GET,
            p2::ADMIN_SECURITY_SETTINGS.into(),
            None,
            manage,
        ),
        (
            Method::PUT,
            p2::ADMIN_SECURITY_SETTINGS.into(),
            j(security),
            OWNER,
        ),
        (Method::GET, p2::ADMIN_DIAGNOSTICS.into(), None, manage),
        (
            Method::POST,
            p2::ADMIN_CA_ROTATE.into(),
            j(json!({"kind": "neither"})),
            OWNER,
        ),
        (
            Method::POST,
            path(p2::ADMIN_CA_RETIRE, "missing"),
            j(json!({})),
            OWNER,
        ),
        (
            Method::GET,
            p2::ADMIN_NOTIFICATIONS.into(),
            None,
            read_audit,
        ),
        (
            Method::POST,
            path(p2::ADMIN_NOTIFICATION_READ, "missing"),
            j(json!({})),
            manage,
        ),
        (
            Method::POST,
            p2::ADMIN_NOTIFICATIONS_READ_ALL.into(),
            j(json!({})),
            manage,
        ),
        (Method::GET, p2::ADMIN_BREAK_GLASS.into(), None, read_audit),
        (
            Method::POST,
            p2::ADMIN_BREAK_GLASS.into(),
            j(json!({"publicKey": "not a key", "label": "safe-1", "ttlDays": null})),
            OWNER,
        ),
        (
            Method::POST,
            path(p2::ADMIN_BREAK_GLASS_REVOKE, "missing"),
            j(json!({"comment": ""})),
            OWNER,
        ),
        (Method::GET, p2::ADMIN_SCIM.into(), None, manage),
        (
            Method::POST,
            p2::ADMIN_SCIM_TOKEN.into(),
            j(json!({})),
            OWNER,
        ),
        (Method::DELETE, p2::ADMIN_SCIM_TOKEN.into(), None, OWNER),
        (Method::GET, routes::ME.into(), None, everyone),
        (Method::GET, routes::SERVERS.into(), None, everyone),
        (Method::GET, routes::TRUST.into(), None, everyone),
        (Method::GET, routes::DEVICES.into(), None, everyone),
    ];
    let sessions = [
        (OWNER, &owner),
        (ADMIN, &admin),
        (MEMBER, &member),
        (AUDITOR, &auditor),
    ];
    for (method, route, body, allowed) in &table {
        let build = || match body {
            Some(b) => send(method.clone(), route, b),
            None => Call {
                method: Some(method.clone()),
                path: route.clone(),
                ..Default::default()
            },
        };
        let anonymous = app.call(build()).await;
        assert_eq!(
            anonymous.status,
            StatusCode::UNAUTHORIZED,
            "{method} {route} without a session"
        );
        // The least privileged first, so the changing calls of the owner and
        // admin do not disturb what the others are refused.
        for (bit, session) in sessions.iter().rev() {
            let reply = app.call(build().bearer(&session.token)).await;
            let let_in = reply.status != StatusCode::FORBIDDEN;
            assert_ne!(reply.status, StatusCode::UNAUTHORIZED, "{method} {route}");
            assert_ne!(
                reply.status,
                StatusCode::INTERNAL_SERVER_ERROR,
                "{method} {route}: {}",
                reply.text()
            );
            assert_eq!(
                let_in,
                allowed & bit != 0,
                "{method} {route} as role bit {bit}: {} {}",
                reply.status,
                reply.text()
            );
            // A conflict from the second caller of a create is still "let in".
            if !let_in {
                assert_eq!(reply.code(), "forbidden");
            }
        }
    }

    // Inside "manage": what only the owner may do.
    let patch = |id: &str, body: Value, s: &Session| {
        send(Method::PATCH, &path(routes::ADMIN_MEMBER, id), &body).bearer(&s.token)
    };
    let promote = json!({"displayName": null, "role": "admin", "active": null});
    app.call(patch(&member_row.id, promote.clone(), &admin))
        .await
        .expect(StatusCode::FORBIDDEN);
    let off = json!({"displayName": null, "role": null, "active": false});
    app.call(patch(&app.owner_id, off.clone(), &admin))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(patch(&admin_row.id, off.clone(), &admin))
        .await
        .expect(StatusCode::FORBIDDEN);
    let make_admin = json!({"login": "a2", "email": "a2@acme.test", "displayName": "", "role": "admin", "initialPassword": null});
    app.call(post(routes::ADMIN_MEMBERS, &make_admin).bearer(&admin.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(post(routes::ADMIN_MEMBERS, &make_admin).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    app.call(
        post(
            &path(x::ADMIN_MEMBER_RESET, &app.owner_id),
            &ResetCredentialsRequest {
                initial_password: "temporary-1".into(),
                reset_totp: false,
            },
        )
        .bearer(&admin.token),
    )
    .await
    .expect(StatusCode::FORBIDDEN);
    // Nobody edits their own role or switches themselves off.
    let demote = json!({"displayName": null, "role": "member", "active": null});
    app.call(patch(&app.owner_id, demote, &owner))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(patch(&app.owner_id, off.clone(), &owner))
        .await
        .expect(StatusCode::FORBIDDEN);
    // The owner promotes; the new admin is then out of the other admin's reach.
    app.call(patch(&member_row.id, promote, &owner))
        .await
        .expect(StatusCode::OK);
    app.call(patch(&member_row.id, off, &admin))
        .await
        .expect(StatusCode::FORBIDDEN);

    // Duplicate logins and emails.
    let dup = json!({"login": "auditor", "email": "new@acme.test", "displayName": "", "role": "member", "initialPassword": null});
    app.call(post(routes::ADMIN_MEMBERS, &dup).bearer(&owner.token))
        .await
        .expect(StatusCode::CONFLICT);
    let dup = json!({"login": "fresh", "email": "AUDITOR@acme.test", "displayName": "", "role": "member", "initialPassword": null});
    app.call(post(routes::ADMIN_MEMBERS, &dup).bearer(&owner.token))
        .await
        .expect(StatusCode::CONFLICT);
    let bad = json!({"login": "Bad Login", "email": "b@acme.test", "displayName": "", "role": "member", "initialPassword": null});
    app.call(post(routes::ADMIN_MEMBERS, &bad).bearer(&owner.token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn a_new_local_member_logs_in_with_the_initial_password() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let created: Member = app
        .call(
            post(
                routes::ADMIN_MEMBERS,
                &MemberInput {
                    login: "carol".into(),
                    email: "carol@acme.test".into(),
                    display_name: "Carol".into(),
                    role: Role::Member,
                    initial_password: Some("welcome-1".into()),
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(created.active && created.last_seen_at.is_none());
    let body = app
        .call(get(routes::ADMIN_MEMBERS).bearer(&owner.token))
        .await
        .text();
    assert!(
        !body.contains("argon2") && !body.contains("password"),
        "no credential fields in answers"
    );
    let login = |password: &str| {
        post(
            routes::LOGIN_LOCAL,
            &json!({"email": "carol@acme.test", "password": password, "totp": null, "login": null}),
        )
    };
    let r = app
        .call(login("welcome-1"))
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(r["status"], "password_change_required");
    // An admin reset replaces the password and ends sessions.
    let session = app.session_for(&created.id).await;
    app.call(
        post(
            &path(x::ADMIN_MEMBER_RESET, &created.id),
            &ResetCredentialsRequest {
                initial_password: "welcome-2".into(),
                reset_totp: false,
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.call(login("welcome-1"))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let r = app
        .call(login("welcome-2"))
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(r["status"], "password_change_required");
}

#[tokio::test]
async fn audit_chain_detects_tampering() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    for name in ["a", "b", "c"] {
        app.policy(
            &owner,
            &policy_for_roles(name, &[Role::Member], &[Environment::Development]),
        )
        .await;
    }
    let verify = || async {
        app.call(get(routes::ADMIN_AUDIT_VERIFY).bearer(&auditor.token))
            .await
            .expect(StatusCode::OK)
            .json::<AuditVerification>()
    };
    let total = store.with(|s| s.audit.len() as u64).await;
    assert_eq!(total, 7, "init wrote 4 records, the policies 3");
    let good = verify().await;
    assert!(good.ok);
    assert_eq!((good.records, good.broken_at), (total, None));

    // Every record chains to the one before; the first to the genesis value.
    let records = store.with(|s| s.audit.clone()).await;
    let mut prev = audit::GENESIS_HASH.to_owned();
    for (i, r) in records.iter().enumerate() {
        assert_eq!(r.seq, i as u64 + 1);
        assert_eq!(r.hash, audit::record_hash(&prev, r));
        prev.clone_from(&r.hash);
    }
    assert_eq!(good.head_hash, prev);

    // Rewriting history: who created the policy.
    store
        .with(|s| s.audit[4].details["by"] = json!("somebody-else"))
        .await;
    let bad = verify().await;
    assert_eq!((bad.ok, bad.broken_at), (false, Some(5)));
    // "Fixing" the hash of the edited record only moves the break forward.
    store
        .with(|s| {
            let prev = s.audit[3].hash.clone();
            s.audit[4].hash = audit::record_hash(&prev, &s.audit[4]);
        })
        .await;
    assert_eq!(verify().await.broken_at, Some(6));
    store.with(|s| s.audit.clone_from(&records)).await;
    assert!(verify().await.ok);

    // Removing a record in the middle, then one at the end.
    store.with(|s| drop(s.audit.remove(2))).await;
    assert_eq!(verify().await.broken_at, Some(4));
    store.with(|s| s.audit.clone_from(&records)).await;

    // Filters and paging, newest first.
    let page = audit_log(&app, &auditor.token, "limit=3").await;
    assert_eq!(
        page.items.iter().map(|r| r.seq).collect::<Vec<_>>(),
        [7, 6, 5]
    );
    assert_eq!(page.next.as_deref(), Some("5"));
    let page = audit_log(&app, &auditor.token, "limit=3&cursor=5").await;
    assert_eq!(
        page.items.iter().map(|r| r.seq).collect::<Vec<_>>(),
        [4, 3, 2]
    );
    let page = audit_log(&app, &auditor.token, "limit=3&cursor=2").await;
    assert_eq!((page.items.len(), page.next), (1, None));
    assert_eq!(
        audit_log(&app, &auditor.token, "kind=policy.create")
            .await
            .items
            .len(),
        3
    );
    assert_eq!(
        audit_log(&app, &auditor.token, "kind=ca.*")
            .await
            .items
            .len(),
        2
    );
    assert_eq!(
        audit_log(&app, &auditor.token, "source=agent")
            .await
            .items
            .len(),
        0
    );
    let by_member = audit_log(&app, &auditor.token, &format!("memberId={}", app.owner_id)).await;
    assert_eq!(by_member.items.len(), 1);
    assert_eq!(by_member.items[0].kind, "member.create");
    let now = app.state.now();
    assert_eq!(
        audit_log(&app, &auditor.token, &format!("from={}", now + 60))
            .await
            .items
            .len(),
        0
    );
    assert_eq!(
        audit_log(
            &app,
            &auditor.token,
            &format!("to={}&from={}", now + 60, now - 60)
        )
        .await
        .items
        .len(),
        7
    );
    app.call(get(&format!("{}?cursor=xyz", routes::ADMIN_AUDIT)).bearer(&auditor.token))
        .await
        .expect(StatusCode::BAD_REQUEST);
    app.call(get(&format!("{}?environment=moon", routes::ADMIN_AUDIT)).bearer(&auditor.token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn client_events_and_presence_only_for_team_servers() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let (_, bob) = app.member("bob", Role::Member).await;
    let (device, _) = app.register_device(&alice, "laptop").await;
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
    let now = app.state.now();

    let event = |server_id: &str, kind: &str| ClientEvent {
        at: now - 5,
        kind: kind.into(),
        server_id: server_id.into(),
        os_user: "deploy".into(),
        command: "service.restart".into(),
        preview: "systemctl restart nginx".into(),
        sudo: true,
        outcome: "ok".into(),
        exit_code: Some(0),
        duration_ms: 420,
    };
    let report = ClientEvents {
        device_id: device.id.clone(),
        events: vec![
            event(&server.id, "action"),
            // A personal server: not the space's business (threat T18).
            event("my-home-nas", "action"),
            event(&server.id, "made.up.kind"),
            event(&server.id, "session.open"),
        ],
    };
    app.call(post(routes::EVENTS, &report).bearer(&alice.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    // Not through someone else's device.
    app.call(post(routes::EVENTS, &report).bearer(&bob.token))
        .await
        .expect(StatusCode::NOT_FOUND);

    let log = audit_log(&app, &auditor.token, "source=client").await;
    assert_eq!(log.items.len(), 2);
    let action = &log.items[1];
    assert_eq!(
        (action.kind.as_str(), action.source.as_str()),
        ("action", "client")
    );
    assert_eq!(action.member_id.as_deref(), Some(alice_row.id.as_str()));
    assert_eq!(action.server_name.as_deref(), Some("web-1"));
    assert_eq!(action.environment, Some(Environment::Production));
    assert_eq!(action.details["command"], "service.restart");
    assert_eq!(action.details["reportedAt"], now - 5);
    let by_env = audit_log(&app, &auditor.token, "environment=production&source=client").await;
    assert_eq!(by_env.items.len(), 2);
    let by_server = audit_log(
        &app,
        &auditor.token,
        &format!("serverId={}&kind=session.open", server.id),
    )
    .await;
    assert_eq!(by_server.items.len(), 1);

    let heartbeat = PresenceReport {
        device_id: device.id.clone(),
        sessions: vec![
            OpenSession {
                server_id: server.id.clone(),
                os_user: "deploy".into(),
                since: now - 100,
            },
            OpenSession {
                server_id: "my-home-nas".into(),
                os_user: "me".into(),
                since: now,
            },
        ],
    };
    app.call(post(routes::PRESENCE, &heartbeat).bearer(&alice.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    let seen: Vec<PresenceEntry> = app
        .call(get(routes::ADMIN_PRESENCE).bearer(&auditor.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        (
            seen[0].member_login.as_str(),
            seen[0].device_name.as_str(),
            seen[0].server_name.as_str(),
            seen[0].os_user.as_str()
        ),
        ("alice", "laptop", "web-1", "deploy")
    );
    assert_eq!(seen[0].since, now - 100);

    // An empty heartbeat closes the sessions; silence expires them.
    app.call(
        post(
            routes::PRESENCE,
            &PresenceReport {
                device_id: device.id.clone(),
                sessions: vec![],
            },
        )
        .bearer(&alice.token),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    let seen: Vec<PresenceEntry> = app
        .call(get(routes::ADMIN_PRESENCE).bearer(&auditor.token))
        .await
        .json();
    assert!(seen.is_empty());
    app.call(post(routes::PRESENCE, &heartbeat).bearer(&alice.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    // One lost heartbeat (they come every 60–80 s) does not end a session.
    app.state.clock.advance(140);
    let seen: Vec<PresenceEntry> = app
        .call(get(routes::ADMIN_PRESENCE).bearer(&auditor.token))
        .await
        .json();
    assert_eq!(seen.len(), 1);
    app.state.clock.advance(11);
    let seen: Vec<PresenceEntry> = app
        .call(get(routes::ADMIN_PRESENCE).bearer(&auditor.token))
        .await
        .json();
    assert!(seen.is_empty());
}

#[tokio::test]
async fn settings_keep_secrets_write_only() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let put = |body: &Value| send(Method::PUT, routes::ADMIN_SETTINGS, body).bearer(&owner.token);
    let mut body = json!({
        "spaceName": "Acme Platform",
        "requireDeviceApproval": false,
        "personalServersAllowed": false,
        "sessionTtlSecs": 3600,
        "oidc": {"issuer": "https://id.acme.test/realms/main", "clientId": "jafari", "clientSecret": "oidc-s3cret", "groupsClaim": "", "autoProvision": true},
        "siem": {"kind": "webhook", "target": "https://siem.acme.test/ingest", "tls": true, "token": "siem-t0ken"},
    });
    let answer = app.call(put(&body)).await.expect(StatusCode::OK);
    assert!(!answer.text().contains("s3cret") && !answer.text().contains("t0ken"));
    let saved: SpaceSettings = answer.json();
    assert_eq!(saved.oidc.as_ref().unwrap().client_secret, "");
    assert_eq!(saved.oidc.as_ref().unwrap().groups_claim, "groups");
    assert_eq!(saved.siem.as_ref().unwrap().token, "");
    // At rest they are sealed, not readable.
    let (oidc_sealed, siem_sealed) = store
        .with(|s| {
            let space = s.space.as_ref().unwrap();
            (
                space.oidc.as_ref().unwrap().client_secret_sealed.clone(),
                space.siem.as_ref().unwrap().token_sealed.clone(),
            )
        })
        .await;
    assert!(oidc_sealed.starts_with("v1.") && !oidc_sealed.contains("s3cret"));
    assert_eq!(
        &**app.state.secrets.open("siem:token", &siem_sealed).unwrap(),
        b"siem-t0ken"
    );

    // An empty secret in a later request keeps the stored one…
    body["oidc"]["clientSecret"] = json!("");
    body["siem"]["token"] = json!("");
    app.call(put(&body)).await.expect(StatusCode::OK);
    let kept = store
        .with(|s| {
            s.space
                .as_ref()
                .unwrap()
                .siem
                .as_ref()
                .unwrap()
                .token_sealed
                .clone()
        })
        .await;
    assert_eq!(kept, siem_sealed);
    // …unless it would now be sent somewhere else.
    body["siem"]["target"] = json!("https://elsewhere.test/ingest");
    app.call(put(&body)).await.expect(StatusCode::OK);
    let moved = store
        .with(|s| {
            s.space
                .as_ref()
                .unwrap()
                .siem
                .as_ref()
                .unwrap()
                .token_sealed
                .clone()
        })
        .await;
    assert_eq!(moved, "");

    let me: Value = app.call(get(routes::ME).bearer(&owner.token)).await.value();
    assert_eq!(me["personalServersAllowed"], false);
    let meta: Value = app.call(get(routes::META)).await.value();
    assert_eq!(
        (meta["spaceName"].as_str(), meta["oidcEnabled"].as_bool()),
        (Some("Acme Platform"), Some(true))
    );

    for (field, value) in [
        ("sessionTtlSecs", json!(60)),
        ("spaceName", json!("")),
        (
            "oidc",
            json!({"issuer": "http://id.acme.test", "clientId": "x", "clientSecret": "", "groupsClaim": "groups", "autoProvision": false}),
        ),
        (
            "siem",
            json!({"kind": "kafka", "target": "x:1", "tls": false, "token": ""}),
        ),
        (
            "siem",
            json!({"kind": "syslog", "target": "no-port", "tls": false, "token": ""}),
        ),
    ] {
        let mut bad = body.clone();
        bad[field] = value;
        app.call(put(&bad)).await.expect(StatusCode::BAD_REQUEST);
    }
    let log = audit_log(&app, &owner.token, "kind=settings.update").await;
    assert_eq!(log.items.len(), 3);
    let text = serde_json::to_string(&log.items).unwrap();
    assert!(!text.contains("s3cret") && !text.contains("t0ken") && !text.contains("v1."));
}
