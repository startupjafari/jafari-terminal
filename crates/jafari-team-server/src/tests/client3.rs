//! Phase 3, client side: approver capability and ending a grant early,
//! admin counters, pending-change snapshots, notification links to the
//! audit log, break-glass justification, the agentless preparation bundle
//! and the access mode in the member catalog.

use axum::http::{Method, StatusCode};
use jafari_team_proto::gateway::{
    HostCertificateIssued, HostCertificateRequest, ServerAccess, ServerGatewaySettings, routes as g,
};
use jafari_team_proto::phase2::{
    AccessRequest, AccessRequestInput, AccessRequestStatus, BreakGlassCertificate, BreakGlassInput,
    BreakGlassIssued, CommentRequest, PendingChange, routes as p,
};
use jafari_team_proto::phase3_client::{
    AccessCapabilities, AdminCounts, ServerPreparation, routes as c3,
};
use jafari_team_proto::{AccessibleServer, AuditRecord, MemberPatch, Page, ServerGroup};
use serde_json::json;

use super::access::audit_log;
use super::control::{ask, decide, four_eyes_on, jit_policy, kinds_of, notifications};
use super::*;

async fn capabilities(app: &App, who: &Session) -> AccessCapabilities {
    app.call(get(c3::ACCESS_CAPABILITIES).bearer(&who.token))
        .await
        .expect(StatusCode::OK)
        .json()
}

async fn counts(app: &App, who: &Session) -> AdminCounts {
    app.call(get(c3::ADMIN_COUNTS).bearer(&who.token))
        .await
        .expect(StatusCode::OK)
        .json()
}

fn end(id: &str, who: &Session) -> Call {
    post(
        &path(c3::ACCESS_REQUEST_END, id),
        &CommentRequest {
            comment: "done early".into(),
        },
    )
    .bearer(&who.token)
}

#[tokio::test]
async fn approvers_know_it_before_any_request_and_end_grants_early() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let (_, alice) = app.member("alice", Role::Member).await;
    let (carol_row, carol) = app.member("carol", Role::Member).await;
    let (_, dave) = app.member("dave", Role::Member).await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;

    // Nobody is an approver of anything yet except administrators.
    assert!(capabilities(&app, &owner).await.approver);
    assert!(capabilities(&app, &admin).await.approver);
    assert!(!capabilities(&app, &carol).await.approver);
    assert!(!capabilities(&app, &auditor).await.approver);
    let policy = app
        .policy(
            &owner,
            &jit_policy("prod on request", &[Role::Member], &[&carol_row.id]),
        )
        .await;
    // Named in the policy: an approver before the first request arrives.
    assert!(capabilities(&app, &carol).await.approver);
    assert!(!capabilities(&app, &dave).await.approver);

    // A group request carries the group's name.
    let group: ServerGroup = app
        .call(
            post(
                routes::ADMIN_GROUPS,
                &json!({"name": "billing", "principal": null}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let mut input = jit_policy("billing on request", &[Role::Member], &[&carol_row.id]);
    input.environments = vec![];
    input.group_ids = vec![group.id.clone()];
    app.policy(&owner, &input).await;
    let by_group: AccessRequest = app
        .call(
            post(
                p::ACCESS_REQUESTS,
                &AccessRequestInput {
                    environment: None,
                    group_id: Some(group.id.clone()),
                    ..ask(1800, "billing incident")
                },
            )
            .bearer(&alice.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(by_group.group_name.as_deref(), Some("billing"));

    let request: AccessRequest = app
        .call(post(p::ACCESS_REQUESTS, &ask(1800, "incident 42")).bearer(&alice.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(request.group_name, None);
    assert_eq!(counts(&app, &owner).await.approval_inbox, 2);
    // Not running yet: nothing to end.
    app.call(end(&request.id, &carol))
        .await
        .expect(StatusCode::CONFLICT);
    decide(&app, &carol, &request.id, true)
        .await
        .expect(StatusCode::OK);

    // The approver sees the running grant; others and the requester do not.
    let granted =
        |who: &Session| get(&format!("{}?scope=granted", p::ACCESS_REQUESTS)).bearer(&who.token);
    let list: Vec<AccessRequest> = app
        .call(granted(&carol))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, request.id);
    for who in [&dave, &alice] {
        let none: Vec<AccessRequest> = app.call(granted(who)).await.json();
        assert!(none.is_empty());
    }

    // Not an approver: the request does not exist for them; the requester
    // never ends it through this route.
    app.call(end(&request.id, &dave))
        .await
        .expect(StatusCode::NOT_FOUND);
    app.call(end(&request.id, &alice))
        .await
        .expect(StatusCode::FORBIDDEN);
    let ended: AccessRequest = app
        .call(end(&request.id, &carol))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(ended.status, AccessRequestStatus::Revoked);
    assert_eq!(ended.grant_expires_at, Some(app.state.now()));
    assert_eq!(ended.comment, "done early");
    app.call(end(&request.id, &carol))
        .await
        .expect(StatusCode::CONFLICT);
    let log: Page<AuditRecord> = audit_log(&app, &owner.token, "kind=access.request.revoked").await;
    assert_eq!(log.items.len(), 1);
    assert_eq!(log.items[0].details["via"], "approver");
    assert_eq!(log.items[0].details["requestId"], json!(request.id));

    // Removed from the policy: no longer an approver, no longer ends grants.
    let mut changed = jit_policy("prod on request", &[Role::Member], &[]);
    changed.max_request_secs = 3600;
    app.call(
        send(
            Method::PUT,
            &path(routes::ADMIN_POLICY, &policy.id),
            &changed,
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let mut by_group_input = jit_policy("billing on request", &[Role::Member], &[]);
    by_group_input.environments = vec![];
    by_group_input.group_ids = vec![group.id];
    for p in app
        .call(get(routes::ADMIN_POLICIES).bearer(&owner.token))
        .await
        .json::<Vec<jafari_team_proto::Policy>>()
    {
        if p.name == "billing on request" {
            app.call(
                send(
                    Method::PUT,
                    &path(routes::ADMIN_POLICY, &p.id),
                    &by_group_input,
                )
                .bearer(&owner.token),
            )
            .await
            .expect(StatusCode::OK);
        }
    }
    assert!(!capabilities(&app, &carol).await.approver);
}

#[tokio::test]
async fn one_call_answers_the_admin_badges() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let (bob_row, bob) = app.member("bob", Role::Member).await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    app.call(get(c3::ADMIN_COUNTS).bearer(&bob.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    let zero = counts(&app, &auditor).await;
    assert_eq!(zero, AdminCounts::default());

    four_eyes_on(&app, &owner).await;
    // A role change to admin waits for a second administrator.
    let change: PendingChange = app
        .call(
            send(
                Method::PATCH,
                &path(routes::ADMIN_MEMBER, &bob_row.id),
                &MemberPatch {
                    display_name: None,
                    role: Some(Role::Admin),
                    active: None,
                },
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    // The snapshot of what was there when it was proposed.
    let before = change.before.clone().expect("a snapshot");
    assert_eq!(before["role"], "member");
    assert_eq!(before["login"], "bob");
    // Stored with the change, not recomputed: the list shows the same.
    let listed: Vec<PendingChange> = app
        .call(get(p::ADMIN_PENDING_CHANGES).bearer(&owner.token))
        .await
        .json();
    assert_eq!(listed[0].before, change.before);

    let unread = notifications(&app, &owner.token, "?unread=true")
        .await
        .len() as u32;
    assert!(unread >= 2, "four-eyes and the pending change");
    let for_admin = counts(&app, &admin).await;
    assert_eq!(for_admin.pending_changes, 1);
    assert_eq!(for_admin.changes_awaiting_me, 1);
    assert_eq!(for_admin.unread_notifications, unread);
    // The author does not decide their own change; the auditor decides none.
    assert_eq!(counts(&app, &owner).await.changes_awaiting_me, 0);
    let for_auditor = counts(&app, &auditor).await;
    assert_eq!(
        (for_auditor.pending_changes, for_auditor.changes_awaiting_me),
        (1, 0)
    );
    app.call(post(p::ADMIN_NOTIFICATIONS_READ_ALL, &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(counts(&app, &owner).await.unread_notifications, 0);
}

#[tokio::test]
async fn pending_changes_keep_what_was_there_when_proposed() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let server = app
        .server(
            &owner,
            &server_input(
                "db-1",
                Environment::Production,
                &[("deploy", &["env-prod"])],
            ),
        )
        .await;
    four_eyes_on(&app, &owner).await;
    let mut input = server_input(
        "db-1",
        Environment::Production,
        &[("deploy", &["env-prod"]), ("root", &["env-prod"])],
    );
    input.notes = "changed".into();
    let change: PendingChange = app
        .call(
            send(Method::PUT, &path(routes::ADMIN_SERVER, &server.id), &input).bearer(&admin.token),
        )
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    let before = change.before.expect("a snapshot");
    assert_eq!(before["id"], json!(server.id));
    assert_eq!(before["osUsers"].as_array().unwrap().len(), 1);
    assert_eq!(change.change["osUsers"].as_array().unwrap().len(), 2);
    // A creation has nothing before it.
    let created: PendingChange = app
        .call(
            post(
                routes::ADMIN_POLICIES,
                &policy_for_roles("prod", &[Role::Member], &[Environment::Production]),
            )
            .bearer(&admin.token),
        )
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    assert_eq!(created.before, None);
}

#[tokio::test]
async fn notifications_point_at_their_audit_record() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, alice) = app.member("alice", Role::Member).await;
    let (carol_row, _) = app.member("carol", Role::Member).await;
    app.policy(
        &owner,
        &jit_policy("prod on request", &[Role::Member], &[&carol_row.id]),
    )
    .await;
    app.call(post(p::ACCESS_REQUESTS, &ask(1800, "incident 7")).bearer(&alice.token))
        .await
        .expect(StatusCode::OK);
    let pending = notifications(&app, &owner.token, "?kind=approval.pending").await;
    let seq = pending[0].audit_seq.expect("linked to its audit record");
    let log = audit_log(&app, &owner.token, "kind=access.request.create").await;
    assert_eq!(log.items[0].seq, seq);
    assert!(
        kinds_of(&app, &owner.token)
            .await
            .contains(&"approval.pending".to_owned())
    );
}

#[tokio::test]
async fn break_glass_says_why_and_the_reason_is_kept() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let key = jafari_team_ca::generate_ed25519("safe").unwrap();
    let input = |justification: &str| BreakGlassInput {
        public_key: key.public_key().to_openssh().unwrap(),
        label: "safe-1".into(),
        ttl_days: None,
        justification: justification.into(),
    };
    for bad in ["", "   ", "line\u{7}bell", &"x".repeat(501)] {
        app.call(post(p::ADMIN_BREAK_GLASS, &input(bad)).bearer(&owner.token))
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    // An older admin that never sends it is refused the same way.
    app.call(
        post(
            p::ADMIN_BREAK_GLASS,
            &json!({"publicKey": key.public_key().to_openssh().unwrap(), "label": "safe-1",
                    "ttlDays": null}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::BAD_REQUEST);
    let issued: BreakGlassIssued = app
        .call(
            post(p::ADMIN_BREAK_GLASS, &input("  IdP outage, ticket OPS-9  ")).bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(issued.info.justification, "IdP outage, ticket OPS-9");
    let list: Vec<BreakGlassCertificate> = app
        .call(get(p::ADMIN_BREAK_GLASS).bearer(&owner.token))
        .await
        .json();
    assert_eq!(list[0].justification, "IdP outage, ticket OPS-9");
    let log = audit_log(&app, &owner.token, "kind=breakglass.issued").await;
    assert_eq!(
        log.items[0].details["justification"],
        "IdP outage, ticket OPS-9"
    );
    let notice = notifications(&app, &owner.token, "?kind=breakglass.issued").await;
    assert_eq!(notice[0].audit_seq, Some(log.items[0].seq));
}

#[tokio::test]
async fn an_agentless_server_gets_its_preparation_material() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    let (_, bob) = app.member("bob", Role::Member).await;
    let server = app
        .server(
            &owner,
            &server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]),
        )
        .await;
    let url = path(c3::ADMIN_SERVER_PREPARE, &server.id);
    for who in [&auditor, &bob] {
        app.call(get(&url).bearer(&who.token))
            .await
            .expect(StatusCode::FORBIDDEN);
    }
    let prep: ServerPreparation = app
        .call(get(&url).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(prep.server_id, server.id);
    assert_eq!(prep.access, ServerAccess::Direct);
    assert_eq!(prep.user_cas.len(), 1);
    assert_eq!(prep.principals.len(), 1);
    assert_eq!(prep.principals[0].user, "deploy");
    assert_eq!(prep.principals[0].principals, ["env-test"]);
    let krl = base64_decode(&prep.krl);
    assert!(krl.starts_with(b"SSHKRL\n\0"), "an OpenSSH KRL");

    // Gateway-only: the principals file carries only the gateway principal.
    app.call(
        send(
            Method::PUT,
            &path(g::ADMIN_SERVER_GATEWAY, &server.id),
            &ServerGatewaySettings {
                access: ServerAccess::Gateway,
                record_sessions: true,
                allow_sftp: false,
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let prep: ServerPreparation = app.call(get(&url).bearer(&owner.token)).await.json();
    assert_eq!(prep.access, ServerAccess::Gateway);
    assert_eq!(
        prep.principals[0].principals,
        [crate::gateway::principal(&server.id, "deploy")]
    );

    // The bearer session of Terminal signs the host key (admin role).
    let host = jafari_team_ca::generate_ed25519("host").unwrap();
    let issued: HostCertificateIssued = app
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
    assert!(
        issued
            .certificate
            .starts_with("ssh-ed25519-cert-v01@openssh.com ")
    );

    // With an agent: the agent owns those files.
    let (agent_server, _) = super::control::enrolled(
        &app,
        &owner,
        &server_input("web-2", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    app.call(get(&path(c3::ADMIN_SERVER_PREPARE, &agent_server.id)).bearer(&owner.token))
        .await
        .expect(StatusCode::CONFLICT);
}

fn base64_decode(s: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s).unwrap()
}

#[tokio::test]
async fn the_member_catalog_says_how_a_server_is_reached() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("testers", &[Role::Member], &[Environment::Testing]),
    )
    .await;
    let (_, alice) = app.member("alice", Role::Member).await;
    let direct = app
        .server(
            &owner,
            &server_input(
                "direct-1",
                Environment::Testing,
                &[("deploy", &["env-test"])],
            ),
        )
        .await;
    let gated = app
        .server(
            &owner,
            &server_input(
                "gated-1",
                Environment::Testing,
                &[("deploy", &["env-test"])],
            ),
        )
        .await;
    app.call(
        send(
            Method::PUT,
            &path(g::ADMIN_SERVER_GATEWAY, &gated.id),
            &ServerGatewaySettings {
                access: ServerAccess::Gateway,
                record_sessions: true,
                allow_sftp: true,
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let catalog: Vec<AccessibleServer> = app
        .call(get(routes::SERVERS).bearer(&alice.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let of = |id: &str| catalog.iter().find(|s| s.id == id).unwrap();
    assert_eq!(
        (of(&direct.id).access, of(&direct.id).recorded),
        (ServerAccess::Direct, false)
    );
    assert_eq!(
        (of(&gated.id).access, of(&gated.id).recorded),
        (ServerAccess::Gateway, true)
    );
    let routes: Vec<jafari_team_proto::gateway::GatewayRoute> = app
        .call(get(g::GATEWAY_ROUTES).bearer(&alice.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(routes.len(), 1);
    assert!(routes[0].allow_sftp);
    assert_eq!(routes[0].usernames, ["deploy%gated-1"]);
}
