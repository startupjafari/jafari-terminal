//! Phase 2: access on request, four-eyes, CA rotation, revocation lag,
//! notifications, break-glass, health routes and secret rotation.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::http::{Method, StatusCode};
use jafari_team_ca::ssh_key::{Certificate, HashAlg, PublicKey};
use jafari_team_proto::phase2::{
    AccessDecision, AccessRequest, AccessRequestInput, AccessRequestStatus, BreakGlassCertificate,
    BreakGlassInput, BreakGlassIssued, Notification, NotifyWebhook, PendingChange,
    PendingChangeStatus, RequestableAccess, ScimTokenIssued, SecuritySettings, ServerDiagnostics,
    routes as p,
};
use jafari_team_proto::server_ext::{ResetCredentialsRequest, routes as x};
use jafari_team_proto::{
    AgentBundle, AgentEnrollResponse, AgentReport, AuditRecord, CaInfo, EnrollmentToken,
    IssuedCertificate, Member, Page, RevocationKind, RevocationRequest, SshdEvent, Trust,
};
use serde_json::{Value, json};

use super::access::{assert_revoked, audit_log, krl_bytes};
use super::agent_siem::{bundle, enroll_request};
use super::*;
use crate::crypto::SecretBox;
use crate::store::mem::MemStore;
use crate::store::{StoreError, StoreResult, Tx};
use crate::{notify, setup};

// ───────────────────────── helpers ─────────────────────────

pub(super) async fn notifications(app: &App, token: &str, query: &str) -> Vec<Notification> {
    app.call(get(&format!("{}{query}", p::ADMIN_NOTIFICATIONS)).bearer(token))
        .await
        .expect(StatusCode::OK)
        .json()
}

pub(super) async fn kinds_of(app: &App, token: &str) -> Vec<String> {
    notifications(app, token, "")
        .await
        .into_iter()
        .map(|n| n.kind)
        .collect()
}

async fn security(app: &App, owner: &Session) -> SecuritySettings {
    app.call(get(p::ADMIN_SECURITY_SETTINGS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json()
}

/// Switches four-eyes on (the space must have a second administrator).
pub(super) async fn four_eyes_on(app: &App, owner: &Session) {
    let mut s = security(app, owner).await;
    s.four_eyes = true;
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &s).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
}

pub(super) async fn enrolled(
    app: &App,
    owner: &Session,
    input: &TeamServerInput,
) -> (TeamServer, String) {
    let server = app.server(owner, input).await;
    let token: EnrollmentToken = app
        .call(post(&path(routes::ADMIN_SERVER_ENROLL, &server.id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let host_key = jafari_team_ca::generate_ed25519("host").unwrap();
    let agent: AgentEnrollResponse = app
        .call(post(
            routes::AGENT_ENROLL,
            &enroll_request(&token.token, &host_key),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    (server, agent.agent_token)
}

pub(super) fn report(config_version: u64, krl_version: u64, events: Vec<SshdEvent>) -> AgentReport {
    AgentReport {
        events,
        first_seq: None,
        config_version,
        krl_version,
        sshd_ok: true,
        sshd_version: "OpenSSH_9.7p1".into(),
        agent_version: "1.1.0".into(),
        error: String::new(),
    }
}

/// The agent applies whatever the server has for it and says so.
pub(super) async fn agent_catches_up(app: &App, agent_token: &str) -> AgentBundle {
    let b: AgentBundle = bundle(app, agent_token, "")
        .await
        .expect(StatusCode::OK)
        .json();
    app.call(
        post(
            routes::AGENT_EVENTS,
            &report(b.config_version, b.krl_version, vec![]),
        )
        .bearer(agent_token),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    b
}

pub(super) fn jit_policy(name: &str, roles: &[Role], approvers: &[&str]) -> PolicyInput {
    PolicyInput {
        requires_approval: true,
        approver_member_ids: approvers.iter().map(|a| (*a).to_owned()).collect(),
        max_request_secs: 3600,
        ..policy_for_roles(name, roles, &[Environment::Production])
    }
}

pub(super) fn ask(duration_secs: u32, reason: &str) -> AccessRequestInput {
    AccessRequestInput {
        environment: Some(Environment::Production),
        group_id: None,
        duration_secs,
        reason: reason.into(),
    }
}

pub(super) async fn decide(app: &App, who: &Session, id: &str, approve: bool) -> Reply {
    app.call(
        post(
            &path(p::ACCESS_REQUEST_DECIDE, id),
            &AccessDecision {
                approve,
                comment: "ticket OPS-1".into(),
            },
        )
        .bearer(&who.token),
    )
    .await
}

pub(super) async fn revoke_serial(app: &App, owner: &Session, serial: u64) {
    app.call(
        post(
            routes::ADMIN_REVOCATIONS,
            &RevocationRequest {
                kind: RevocationKind::Certificate,
                target: serial.to_string(),
                reason: "test".into(),
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
}

// ───────────────────────── health ─────────────────────────

/// A store whose database "does not answer" the readiness question.
struct NotReady(MemStore);

#[async_trait]
impl Store for NotReady {
    async fn begin(&self) -> StoreResult<Box<dyn Tx>> {
        self.0.begin().await
    }
    async fn schema_version(&self) -> StoreResult<i64> {
        Err(StoreError::Db(
            "connection refused to db.internal:5432".into(),
        ))
    }
}

#[tokio::test]
async fn health_routes_answer_without_a_session_and_without_details() {
    let (app, _) = App::new().await;
    let live = app.call(get(p::HEALTHZ)).await.expect(StatusCode::OK);
    assert_eq!(live.text(), "ok");
    let ready = app.call(get(p::READYZ)).await.expect(StatusCode::OK);
    assert_eq!(ready.value(), json!({"status": "ok"}));

    let broken = App::over(
        Arc::new(NotReady(MemStore::new())),
        test_config("https://team.acme.test", None),
    )
    .await;
    broken.call(get(p::HEALTHZ)).await.expect(StatusCode::OK);
    let not_ready = broken
        .call(get(p::READYZ))
        .await
        .expect(StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(not_ready.value(), json!({"status": "unavailable"}));
    assert!(!not_ready.text().contains("db.internal"));
}

// ───────────────────────── access on request ─────────────────────────

#[tokio::test]
async fn access_is_requested_approved_by_somebody_else_and_ends_on_time() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let (carol_row, carol) = app.member("carol", Role::Member).await;
    let (_, dave) = app.member("dave", Role::Member).await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    let policy = app
        .policy(
            &owner,
            &jit_policy("prod on request", &[Role::Member], &[&carol_row.id]),
        )
        .await;
    assert!(policy.requires_approval);
    let (device, key) = app.register_device(&alice, "laptop").await;

    // The policy alone gives nothing.
    let none = app.request_certificate(&alice, &device, &key).await;
    assert_eq!(
        (none.status, none.code().as_str()),
        (StatusCode::FORBIDDEN, "no_access")
    );
    let offered: Vec<RequestableAccess> = app
        .call(get(p::ACCESS_REQUESTABLE).bearer(&alice.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(offered.len(), 1);
    assert_eq!(
        (offered[0].policy_id.as_str(), offered[0].max_duration_secs),
        (policy.id.as_str(), 3600)
    );
    assert_eq!(offered[0].environments, [Environment::Production]);
    // Not a subject: nothing to ask for.
    let nothing: Vec<RequestableAccess> = app
        .call(get(p::ACCESS_REQUESTABLE).bearer(&auditor.token))
        .await
        .json();
    assert!(nothing.is_empty());

    let create = |who: &Session, input: &AccessRequestInput| {
        post(p::ACCESS_REQUESTS, input).bearer(&who.token)
    };
    for bad in [
        ask(3601, "too long"),
        ask(60, "too short"),
        ask(1800, "  "),
        AccessRequestInput {
            group_id: Some("g".into()),
            ..ask(1800, "two things")
        },
        AccessRequestInput {
            environment: None,
            ..ask(1800, "nothing")
        },
    ] {
        app.call(create(&alice, &bad))
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    let refused = app.call(create(&auditor, &ask(1800, "let me in"))).await;
    assert_eq!(
        (refused.status, refused.code().as_str()),
        (StatusCode::FORBIDDEN, "no_access")
    );

    let request: AccessRequest = app
        .call(create(&alice, &ask(1800, "deploy 4.2, OPS-1")))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(request.status, AccessRequestStatus::Pending);
    assert_eq!(request.principal, "env-prod");
    assert_eq!(request.expires_at, app.state.now() + 86_400);
    // One pending request per thing.
    app.call(create(&alice, &ask(900, "again")))
        .await
        .expect(StatusCode::CONFLICT);
    // Still nothing until somebody decides.
    assert_eq!(
        app.request_certificate(&alice, &device, &key).await.code(),
        "no_access"
    );

    // Who decides: not the requester, not a bystander.
    let own = decide(&app, &alice, &request.id, true).await;
    assert_eq!(
        (own.status, own.code().as_str()),
        (StatusCode::FORBIDDEN, "forbidden")
    );
    decide(&app, &dave, &request.id, true)
        .await
        .expect(StatusCode::NOT_FOUND);
    decide(&app, &auditor, &request.id, true)
        .await
        .expect(StatusCode::NOT_FOUND);
    let queue =
        |who: &Session| get(&format!("{}?scope=approve", p::ACCESS_REQUESTS)).bearer(&who.token);
    let for_carol: Vec<AccessRequest> = app.call(queue(&carol)).await.json();
    assert_eq!(for_carol.len(), 1);
    let for_dave: Vec<AccessRequest> = app.call(queue(&dave)).await.json();
    let for_alice: Vec<AccessRequest> = app.call(queue(&alice)).await.json();
    assert!(for_dave.is_empty() && for_alice.is_empty());

    // The approver the policy names approves.
    let approved: AccessRequest = decide(&app, &carol, &request.id, true)
        .await
        .expect(StatusCode::OK)
        .json();
    let now = app.state.now();
    assert_eq!(approved.status, AccessRequestStatus::Approved);
    assert_eq!(approved.grant_expires_at, Some(now + 1800));
    assert_eq!(
        (
            approved.decided_by_login.as_deref(),
            approved.comment.as_str()
        ),
        (Some("carol"), "ticket OPS-1")
    );
    decide(&app, &owner, &request.id, false)
        .await
        .expect(StatusCode::CONFLICT);

    // The certificate carries the principal and ends with the grant, though
    // the policy would allow eight hours.
    let issued: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(issued.principals, ["env-prod"]);
    assert_eq!(issued.valid_before, now + 1800);
    let cert = Certificate::from_openssh(&issued.certificate).unwrap();
    assert_eq!(cert.valid_before(), (now + 1800) as u64);
    assert_eq!(cert.valid_principals(), ["env-prod"]);

    // Later certificates shrink with what is left, below the usual minimum.
    app.state.clock.advance(1500);
    let late: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(late.valid_before, now + 1800);
    assert_eq!(late.valid_before - app.state.now(), 300);
    // Under a minute left: nothing is signed any more.
    app.state.clock.advance(260);
    assert_eq!(
        app.request_certificate(&alice, &device, &key).await.code(),
        "no_access"
    );
    app.state.clock.advance(60);
    assert_eq!(
        app.request_certificate(&alice, &device, &key).await.code(),
        "no_access"
    );

    // The trail.
    let log = audit_log(&app, &owner.token, "limit=100").await;
    let kinds: Vec<&str> = log.items.iter().map(|r| r.kind.as_str()).collect();
    for kind in ["access.request.create", "access.request.approved"] {
        assert!(kinds.contains(&kind), "{kind} in {kinds:?}");
    }
    let approval = log
        .items
        .iter()
        .find(|r| r.kind == "access.request.approved")
        .unwrap();
    assert_eq!(approval.member_id.as_deref(), Some(alice_row.id.as_str()));
    assert_eq!(approval.details["reason"], "deploy 4.2, OPS-1");
    let issue = log
        .items
        .iter()
        .find(|r| r.kind == "certificate.issue")
        .unwrap();
    assert_eq!(issue.details["clampedToGrant"], true);
    assert_eq!(issue.details["accessRequests"], json!([request.id]));
    let raised = kinds_of(&app, &owner.token).await;
    assert!(raised.contains(&"approval.pending".to_owned()));
    assert!(raised.contains(&"access.production_granted".to_owned()));

    // Lists.
    let mine: Vec<AccessRequest> = app
        .call(get(p::ACCESS_REQUESTS).bearer(&alice.token))
        .await
        .json();
    assert_eq!(mine.len(), 1);
    let all = |query: &str, who: &Session| {
        get(&format!("{}{query}", p::ADMIN_ACCESS_REQUESTS)).bearer(&who.token)
    };
    let listed: Vec<AccessRequest> = app.call(all("?status=approved", &auditor)).await.json();
    assert_eq!(listed.len(), 1);
    let listed: Vec<AccessRequest> = app.call(all("?status=pending", &owner)).await.json();
    assert!(listed.is_empty());
    app.call(all("", &alice))
        .await
        .expect(StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn requests_are_cancelled_denied_revoked_and_expire() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (admin_row, admin) = app.member("admin", Role::Admin).await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    // A standing development policy next to the on-request one.
    app.policy(
        &owner,
        &policy_for_roles(
            "dev",
            &[Role::Member, Role::Admin],
            &[Environment::Development],
        ),
    )
    .await;
    app.policy(
        &owner,
        &jit_policy("prod on request", &[Role::Member, Role::Admin], &[]),
    )
    .await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let create = |who: &Session, reason: &str| {
        post(p::ACCESS_REQUESTS, &ask(1800, reason)).bearer(&who.token)
    };
    let principals = || async {
        app.request_certificate(&alice, &device, &key)
            .await
            .expect(StatusCode::OK)
            .json::<IssuedCertificate>()
    };
    assert_eq!(principals().await.principals, ["env-dev"]);

    // Cancelled by the requester; nobody else can.
    let r: AccessRequest = app.call(create(&alice, "one")).await.json();
    app.call(post(&path(p::ACCESS_REQUEST_CANCEL, &r.id), &json!({})).bearer(&admin.token))
        .await
        .expect(StatusCode::NOT_FOUND);
    let cancelled: AccessRequest = app
        .call(post(&path(p::ACCESS_REQUEST_CANCEL, &r.id), &json!({})).bearer(&alice.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(cancelled.status, AccessRequestStatus::Cancelled);
    decide(&app, &admin, &r.id, true)
        .await
        .expect(StatusCode::CONFLICT);

    // Denied.
    let r: AccessRequest = app.call(create(&alice, "two")).await.json();
    let denied: AccessRequest = decide(&app, &admin, &r.id, false)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(
        (denied.status, denied.grant_expires_at),
        (AccessRequestStatus::Denied, None)
    );
    assert_eq!(principals().await.principals, ["env-dev"]);

    // An administrator asking for themselves is still not their own approver.
    let own: AccessRequest = app.call(create(&admin, "my own")).await.json();
    assert_eq!(own.member_id, admin_row.id);
    decide(&app, &admin, &own.id, true)
        .await
        .expect(StatusCode::FORBIDDEN);
    decide(&app, &owner, &own.id, true)
        .await
        .expect(StatusCode::OK);

    // Approved, used, then ended early by an administrator.
    let r: AccessRequest = app.call(create(&alice, "three")).await.json();
    decide(&app, &admin, &r.id, true)
        .await
        .expect(StatusCode::OK);
    let both = principals().await;
    assert_eq!(both.principals, ["env-dev", "env-prod"]);
    assert_eq!(
        both.valid_before,
        app.state.now() + 1800,
        "the whole certificate ends with the grant"
    );
    let revoke = |who: &Session| {
        post(
            &path(p::ADMIN_ACCESS_REQUEST_REVOKE, &r.id),
            &json!({"comment": "incident over"}),
        )
        .bearer(&who.token)
    };
    app.call(revoke(&alice)).await.expect(StatusCode::FORBIDDEN);
    let revoked: AccessRequest = app.call(revoke(&admin)).await.expect(StatusCode::OK).json();
    assert_eq!(revoked.status, AccessRequestStatus::Revoked);
    app.call(revoke(&admin)).await.expect(StatusCode::CONFLICT);
    let after = principals().await;
    assert_eq!(after.principals, ["env-dev"]);
    assert_eq!(after.valid_before, app.state.now() + 8 * 3600);

    // Nobody decides: the request expires.
    let r: AccessRequest = app.call(create(&alice, "four")).await.json();
    app.state.clock.advance(86_401);
    let owner = app.owner_session().await;
    let admin = app.session_for(&admin_row.id).await;
    let alice = app.session_for(&alice_row.id).await;
    decide(&app, &admin, &r.id, true)
        .await
        .expect(StatusCode::CONFLICT);
    notify::monitor_tick(&app.state).await.unwrap();
    let mine: Vec<AccessRequest> = app
        .call(get(p::ACCESS_REQUESTS).bearer(&alice.token))
        .await
        .json();
    assert_eq!(mine[0].status, AccessRequestStatus::Expired);
    let log = audit_log(&app, &owner.token, "limit=100").await;
    for kind in [
        "access.request.cancelled",
        "access.request.denied",
        "access.request.revoked",
        "access.request.expired",
    ] {
        assert!(log.items.iter().any(|r| r.kind == kind), "{kind}");
    }

    // A policy changed under a pending request voids it.
    let r: AccessRequest = app.call(create(&alice, "five")).await.json();
    let policies: Vec<Policy> = app
        .call(get(routes::ADMIN_POLICIES).bearer(&owner.token))
        .await
        .json();
    let jit = policies.iter().find(|p| p.requires_approval).unwrap();
    app.call(delete(&path(routes::ADMIN_POLICY, &jit.id)).bearer(&owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    decide(&app, &admin, &r.id, true)
        .await
        .expect(StatusCode::CONFLICT);
}

// ───────────────────────── four-eyes ─────────────────────────

async fn changes(app: &App, who: &Session, query: &str) -> Vec<PendingChange> {
    app.call(get(&format!("{}{query}", p::ADMIN_PENDING_CHANGES)).bearer(&who.token))
        .await
        .expect(StatusCode::OK)
        .json()
}

fn answer(route: &str, id: &str, who: &Session) -> Call {
    post(&path(route, id), &json!({"comment": "looked at it"})).bearer(&who.token)
}

#[tokio::test]
async fn four_eyes_changes_wait_for_a_second_administrator() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;

    // Off by default; cannot be switched on with nobody to approve.
    let mut settings = security(&app, &owner).await;
    assert!(!settings.four_eyes);
    settings.four_eyes = true;
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::CONFLICT);
    let (admin_row, admin) = app.member("admin", Role::Admin).await;
    let (bob_row, bob) = app.member("bob", Role::Member).await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&admin.token))
        .await
        .expect(StatusCode::FORBIDDEN);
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
    let dormant = app
        .policy(
            &owner,
            &PolicyInput {
                enabled: false,
                ..policy_for_roles("prod (off)", &[Role::Member], &[Environment::Production])
            },
        )
        .await;
    four_eyes_on(&app, &owner).await;

    // ── a policy that grants production ──
    let prod = policy_for_roles("prod", &[Role::Member], &[Environment::Production]);
    let proposed = app
        .call(post(routes::ADMIN_POLICIES, &prod).bearer(&admin.token))
        .await
        .expect(StatusCode::ACCEPTED);
    let change: PendingChange = proposed.json();
    assert_eq!(
        (change.kind.as_str(), change.status),
        ("policy.create", PendingChangeStatus::Pending)
    );
    assert_eq!(change.author_login, "admin");
    assert_eq!(change.change["name"], "prod");
    assert_eq!(change.expires_at, app.state.now() + 7 * 86_400);
    let policies = || async {
        app.call(get(routes::ADMIN_POLICIES).bearer(&owner.token))
            .await
            .json::<Vec<Policy>>()
    };
    assert_eq!(policies().await.len(), 1, "nothing was applied");

    // Never the author; never somebody who is not an administrator.
    let own = app
        .call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &change.id, &admin))
        .await;
    assert_eq!(
        (own.status, own.code().as_str()),
        (StatusCode::FORBIDDEN, "forbidden")
    );
    for outsider in [&bob, &auditor] {
        app.call(answer(
            p::ADMIN_PENDING_CHANGE_APPROVE,
            &change.id,
            outsider,
        ))
        .await
        .expect(StatusCode::FORBIDDEN);
    }
    assert_eq!(policies().await.len(), 1);
    assert_eq!(changes(&app, &auditor, "?status=pending").await.len(), 1);
    app.call(get(p::ADMIN_PENDING_CHANGES).bearer(&bob.token))
        .await
        .expect(StatusCode::FORBIDDEN);

    let done: PendingChange = app
        .call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &change.id, &owner))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(done.status, PendingChangeStatus::Approved);
    assert_eq!(done.decided_by_login.as_deref(), Some("owner"));
    let now_there = policies().await;
    assert!(now_there.iter().any(|p| p.name == "prod" && p.enabled));
    app.call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &change.id, &owner))
        .await
        .expect(StatusCode::CONFLICT);
    // Applied in the author's name, approved in the approver's.
    let log = audit_log(&app, &owner.token, "limit=100").await;
    let created = log
        .items
        .iter()
        .find(|r| r.kind == "policy.create" && r.details["name"] == "prod")
        .unwrap();
    assert_eq!(created.details["byMemberId"], admin_row.id.as_str());
    let approved = log
        .items
        .iter()
        .find(|r| r.kind == "change.approved")
        .unwrap();
    assert_eq!(approved.details["byMemberId"], app.owner_id.as_str());
    assert!(log.items.iter().any(|r| r.kind == "change.proposed"));

    // What does not reach production goes straight through.
    app.call(
        post(
            routes::ADMIN_POLICIES,
            &policy_for_roles("dev", &[Role::Member], &[Environment::Development]),
        )
        .bearer(&admin.token),
    )
    .await
    .expect(StatusCode::OK);
    // Enabling a production policy waits; switching one off does not.
    let enable = PolicyInput {
        enabled: true,
        ..policy_for_roles("prod (off)", &[Role::Member], &[Environment::Production])
    };
    let update = |input: &PolicyInput, who: &Session| {
        send(Method::PUT, &path(routes::ADMIN_POLICY, &dormant.id), input).bearer(&who.token)
    };
    let waiting: PendingChange = app
        .call(update(&enable, &owner))
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    assert_eq!(waiting.kind, "policy.update");
    assert!(
        !policies()
            .await
            .iter()
            .any(|p| p.id == dormant.id && p.enabled)
    );
    // The second person says no.
    app.call(answer(p::ADMIN_PENDING_CHANGE_REJECT, &waiting.id, &owner))
        .await
        .expect(StatusCode::FORBIDDEN);
    let rejected: PendingChange = app
        .call(answer(p::ADMIN_PENDING_CHANGE_REJECT, &waiting.id, &admin))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(rejected.status, PendingChangeStatus::Rejected);
    app.call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &waiting.id, &admin))
        .await
        .expect(StatusCode::CONFLICT);
    let disable = PolicyInput {
        enabled: false,
        name: "prod (still off)".into(),
        ..enable.clone()
    };
    app.call(update(&disable, &admin))
        .await
        .expect(StatusCode::OK);

    // ── OS users of a production server ──
    let mut input = server_input(
        "db-1",
        Environment::Production,
        &[("deploy", &["env-prod"])],
    );
    input.notes = "rack 4".into();
    let put = |input: &TeamServerInput, who: &Session| {
        send(Method::PUT, &path(routes::ADMIN_SERVER, &server.id), input).bearer(&who.token)
    };
    app.call(put(&input, &admin)).await.expect(StatusCode::OK);
    input.os_users.push(OsUser {
        user: "root".into(),
        principals: vec!["env-dev".into()],
    });
    let waiting: PendingChange = app
        .call(put(&input, &admin))
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    assert_eq!(
        (waiting.kind.as_str(), waiting.target_id.as_deref()),
        ("server.update", Some(server.id.as_str()))
    );
    let current: TeamServer = app
        .call(get(&path(routes::ADMIN_SERVER, &server.id)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(current.os_users.len(), 1);
    // Only the author takes a proposal back.
    app.call(
        post(
            &path(p::ADMIN_PENDING_CHANGE_CANCEL, &waiting.id),
            &json!({}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::FORBIDDEN);
    let cancelled: PendingChange = app
        .call(
            post(
                &path(p::ADMIN_PENDING_CHANGE_CANCEL, &waiting.id),
                &json!({}),
            )
            .bearer(&admin.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(cancelled.status, PendingChangeStatus::Cancelled);
    // Proposed again and approved: applied.
    let waiting: PendingChange = app.call(put(&input, &admin)).await.json();
    app.call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &waiting.id, &owner))
        .await
        .expect(StatusCode::OK);
    let current: TeamServer = app
        .call(get(&path(routes::ADMIN_SERVER, &server.id)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(current.os_users.len(), 2);

    // ── a member becomes an administrator ──
    let promote = |who: &Session| {
        send(
            Method::PATCH,
            &path(routes::ADMIN_MEMBER, &bob_row.id),
            &json!({"displayName": null, "role": "admin", "active": null}),
        )
        .bearer(&who.token)
    };
    let waiting: PendingChange = app
        .call(promote(&owner))
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    assert_eq!(waiting.kind, "member.role");
    let role_of_bob = || async {
        let viewer = app.owner_session().await;
        app.call(get(&path(routes::ADMIN_MEMBER, &bob_row.id)).bearer(&viewer.token))
            .await
            .json::<Member>()
            .role
    };
    assert_eq!(role_of_bob().await, Role::Member);
    // Left alone, it expires.
    app.state.clock.advance(7 * 86_400 + 1);
    let owner = app.owner_session().await;
    let admin = app.session_for(&admin_row.id).await;
    app.call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &waiting.id, &admin))
        .await
        .expect(StatusCode::CONFLICT);
    notify::monitor_tick(&app.state).await.unwrap();
    let expired = changes(&app, &owner, "?status=expired").await;
    assert!(expired.iter().any(|c| c.id == waiting.id));
    assert_eq!(role_of_bob().await, Role::Member);
    let waiting: PendingChange = app.call(promote(&owner)).await.json();
    app.call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &waiting.id, &admin))
        .await
        .expect(StatusCode::OK);
    assert_eq!(role_of_bob().await, Role::Admin);

    let log = audit_log(&app, &owner.token, "limit=200").await;
    for kind in [
        "change.proposed",
        "change.approved",
        "change.rejected",
        "change.cancelled",
        "change.expired",
    ] {
        assert!(log.items.iter().any(|r| r.kind == kind), "{kind}");
    }

    // ── the switch itself ──
    let mut off = security(&app, &owner).await;
    off.four_eyes = false;
    let waiting: PendingChange = app
        .call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &off).bearer(&owner.token))
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    assert!(security(&app, &owner).await.four_eyes);
    app.call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &waiting.id, &owner))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(answer(p::ADMIN_PENDING_CHANGE_APPROVE, &waiting.id, &admin))
        .await
        .expect(StatusCode::OK);
    assert!(!security(&app, &owner).await.four_eyes);
    // Off: production changes apply at once again.
    app.call(
        post(
            routes::ADMIN_POLICIES,
            &policy_for_roles("prod-2", &[Role::Member], &[Environment::Production]),
        )
        .bearer(&admin.token),
    )
    .await
    .expect(StatusCode::OK);
}

#[tokio::test]
async fn four_eyes_guards_resets_and_has_a_way_out() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let (admin_row, admin) = app.member("admin", Role::Admin).await;
    let (admin2_row, admin2) = app.member("admin2", Role::Admin).await;
    four_eyes_on(&app, &owner).await;

    // Resetting an administrator's credentials is a way into their account.
    let reset = |who: &Session, id: &str| {
        post(
            &path(x::ADMIN_MEMBER_RESET, id),
            &ResetCredentialsRequest {
                initial_password: "temporary-12".into(),
                reset_totp: false,
            },
        )
        .bearer(&who.token)
    };
    let waiting: PendingChange = app
        .call(reset(&owner, &admin_row.id))
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    assert_eq!(waiting.kind, "member.credentials.reset");
    // Neither the new password nor its hash is shown to anybody.
    let shown = serde_json::to_string(&changes(&app, &admin2, "").await).unwrap();
    assert!(!shown.contains("temporary-12") && !shown.contains("argon2"));
    app.call(get(routes::ME).bearer(&admin.token))
        .await
        .expect(StatusCode::OK);
    app.call(answer(
        p::ADMIN_PENDING_CHANGE_APPROVE,
        &waiting.id,
        &admin2,
    ))
    .await
    .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&admin.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let hash = store
        .with(|s| {
            s.members
                .iter()
                .find(|m| m.id == admin_row.id)
                .unwrap()
                .password_hash
                .clone()
        })
        .await;
    assert!(hash.is_some());

    // The last pair of administrators cannot be broken up from inside…
    let off = json!({"displayName": null, "role": null, "active": false});
    let patch =
        |id: &str| send(Method::PATCH, &path(routes::ADMIN_MEMBER, id), &off).bearer(&owner.token);
    app.call(patch(&admin_row.id)).await.expect(StatusCode::OK);
    app.call(patch(&admin2_row.id))
        .await
        .expect(StatusCode::CONFLICT);
    // …and when it breaks anyway, the operator has a loud way out.
    assert_eq!(
        setup::disable_four_eyes(&store, app.state.now()).await,
        Ok(true)
    );
    assert_eq!(
        setup::disable_four_eyes(&store, app.state.now()).await,
        Ok(false)
    );
    assert!(!security(&app, &owner).await.four_eyes);
    let raised = notifications(&app, &owner.token, "?kind=settings.*").await;
    assert_eq!(raised[0].severity, "critical");
}

// ───────────────────────── CA rotation ─────────────────────────

pub(super) async fn cas(app: &App, owner: &Session) -> Vec<CaInfo> {
    app.call(get(routes::ADMIN_CAS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json()
}

pub(super) fn of_kind<'a>(cas: &'a [CaInfo], kind: &str, state: &str) -> Vec<&'a CaInfo> {
    cas.iter()
        .filter(|c| c.kind == kind && c.state == state)
        .collect()
}

/// Whether the certificate verifies against the trust list right now.
pub(super) fn trusted(certificate: &str, user_cas: &[String], now: i64) -> bool {
    let cert = Certificate::from_openssh(certificate).unwrap();
    let fingerprints: Vec<_> = user_cas
        .iter()
        .map(|k| {
            PublicKey::from_openssh(k)
                .unwrap()
                .fingerprint(HashAlg::Sha256)
        })
        .collect();
    cert.validate_at(now as u64, &fingerprints).is_ok()
}

#[tokio::test]
async fn user_ca_rotation_trusts_both_signs_with_the_new_and_retires_the_old() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let issue = || async {
        app.request_certificate(&alice, &device, &key)
            .await
            .expect(StatusCode::OK)
            .json::<IssuedCertificate>()
    };
    let trust = || async {
        app.call(get(routes::TRUST).bearer(&alice.token))
            .await
            .json::<Trust>()
    };
    let old_cert = issue().await;
    // Not revoked below: it alone keeps the old CA needed (D-46).
    let kept = issue().await;
    let before = trust().await;
    assert_eq!(before.user_cas.len(), 1);
    let listed = cas(&app, &owner).await;
    assert_eq!(of_kind(&listed, "user", "signing").len(), 1);
    assert!(listed.iter().all(|c| c.state == "signing"));

    // Owner only.
    let rotate = |who: &Session, kind: &str| {
        post(p::ADMIN_CA_ROTATE, &json!({"kind": kind})).bearer(&who.token)
    };
    app.call(rotate(&admin, "user"))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(rotate(&owner, "root"))
        .await
        .expect(StatusCode::BAD_REQUEST);
    let after: Vec<CaInfo> = app
        .call(rotate(&owner, "user"))
        .await
        .expect(StatusCode::OK)
        .json();
    let old_ca = of_kind(&after, "user", "trust-only")[0].clone();
    let new_ca = of_kind(&after, "user", "signing")[0].clone();
    assert_eq!(old_ca.public_key, before.user_cas[0]);
    assert_ne!(new_ca.public_key, old_ca.public_key);
    assert_eq!(old_ca.needed_until, Some(old_cert.valid_before));
    assert!(old_ca.blockers[0].contains("user certificates"));
    assert_eq!(of_kind(&after, "host", "signing").len(), 1);
    // One rotation at a time.
    app.call(rotate(&owner, "user"))
        .await
        .expect(StatusCode::CONFLICT);

    // Both are trusted; new certificates come from the new one.
    let during = trust().await;
    assert_eq!(during.user_cas.len(), 2);
    assert!(during.user_cas.contains(&old_ca.public_key));
    let new_cert = issue().await;
    let now = app.state.now();
    assert!(trusted(&old_cert.certificate, &during.user_cas, now));
    assert!(trusted(&new_cert.certificate, &during.user_cas, now));
    let only_old = std::slice::from_ref(&old_ca.public_key);
    let only_new = std::slice::from_ref(&new_ca.public_key);
    assert!(trusted(&old_cert.certificate, only_old, now));
    assert!(!trusted(&old_cert.certificate, only_new, now));
    assert!(trusted(&new_cert.certificate, only_new, now));
    assert!(!trusted(&new_cert.certificate, only_old, now));

    // One KRL revokes under both authorities.
    let empty = krl_bytes(&app).await;
    assert_revoked(&empty, &old_cert.certificate, false);
    assert_revoked(&empty, &new_cert.certificate, false);
    revoke_serial(&app, &owner, old_cert.serial).await;
    revoke_serial(&app, &owner, new_cert.serial).await;
    let krl = krl_bytes(&app).await;
    assert_revoked(&krl, &old_cert.certificate, true);
    assert_revoked(&krl, &new_cert.certificate, true);
    for ca in [&old_ca, &new_ca] {
        let blob = PublicKey::from_openssh(&ca.public_key)
            .unwrap()
            .to_bytes()
            .unwrap();
        assert!(
            super::access::contains(&krl, &blob),
            "KRL names {}",
            ca.state
        );
    }
    let unrevoked = issue().await;
    assert_revoked(&krl, &unrevoked.certificate, false);

    // The old CA cannot be retired while one of its certificates can be
    // valid; the revoked one does not count, the other one does.
    assert_eq!(kept.valid_before, old_cert.valid_before);
    let retire = |who: &Session, id: &str| {
        post(&path(p::ADMIN_CA_RETIRE, id), &json!({})).bearer(&who.token)
    };
    app.call(retire(&admin, &old_ca.id))
        .await
        .expect(StatusCode::FORBIDDEN);
    let early = app.call(retire(&owner, &old_ca.id)).await;
    assert_eq!(early.status, StatusCode::CONFLICT);
    assert!(early.text().contains("still needed"));
    app.call(retire(&owner, &new_ca.id))
        .await
        .expect(StatusCode::CONFLICT);
    assert_eq!(trust().await.user_cas.len(), 2);

    // Its last certificate has expired: the worker says so, the owner retires.
    app.state.clock.advance(old_cert.valid_before - now + 1);
    let owner = app.owner_session().await;
    notify::monitor_tick(&app.state).await.unwrap();
    notify::monitor_tick(&app.state).await.unwrap();
    let raised = kinds_of(&app, &owner.token).await;
    assert_eq!(
        raised
            .iter()
            .filter(|k| *k == "ca.rotation.retirable")
            .count(),
        1
    );
    assert!(raised.contains(&"ca.rotation.started".to_owned()));
    let listed = cas(&app, &owner).await;
    let old_now = listed.iter().find(|c| c.id == old_ca.id).unwrap();
    assert!(old_now.blockers.is_empty() && old_now.needed_until.is_none());
    let done: Vec<CaInfo> = app
        .call(retire(&owner, &old_ca.id))
        .await
        .expect(StatusCode::OK)
        .json();
    let retired = done.iter().find(|c| c.id == old_ca.id).unwrap();
    assert_eq!(retired.state, "retired");
    assert!(!retired.active && retired.retired_at.is_some());
    app.call(retire(&owner, &old_ca.id))
        .await
        .expect(StatusCode::CONFLICT);
    let alice = app.session_for(&alice_row.id).await;
    let end: Trust = app
        .call(get(routes::TRUST).bearer(&alice.token))
        .await
        .json();
    assert_eq!(end.user_cas, std::slice::from_ref(&new_ca.public_key));
    // A retired CA is still named by the KRL: what it signed stays revoked.
    let krl = krl_bytes(&app).await;
    let blob = PublicKey::from_openssh(&old_ca.public_key)
        .unwrap()
        .to_bytes()
        .unwrap();
    assert!(super::access::contains(&krl, &blob));
    // The next rotation may start now.
    app.call(rotate(&owner, "user"))
        .await
        .expect(StatusCode::OK);
    let log = audit_log(&app, &owner.token, "limit=100").await;
    assert!(log.items.iter().any(|r| r.kind == "ca.rotate.start"));
    assert!(log.items.iter().any(|r| r.kind == "ca.retire"));
}

#[tokio::test]
async fn host_ca_rotation_waits_for_every_enrolled_server() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (server, agent) = enrolled(
        &app,
        &owner,
        &server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    let first = agent_catches_up(&app, &agent).await;
    let before: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();

    let after: Vec<CaInfo> = app
        .call(post(p::ADMIN_CA_ROTATE, &json!({"kind": "host"})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let old_ca = of_kind(&after, "host", "trust-only")[0].clone();
    let new_ca = of_kind(&after, "host", "signing")[0].clone();
    assert!(old_ca.blockers.iter().any(|b| b.contains("web-1")));
    let during: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    assert_eq!(during.host_cas.len(), 2);

    // The server was handed a host certificate of the new CA at once…
    let second: AgentBundle = bundle(&app, &agent, "").await.json();
    assert!(second.config_version > first.config_version);
    assert_ne!(second.host_certificate, first.host_certificate);
    let host_cert = Certificate::from_openssh(second.host_certificate.as_deref().unwrap()).unwrap();
    let now = app.state.now() as u64;
    let key_of = |line: &str| PublicKey::from_openssh(line).unwrap();
    assert!(jafari_team_ca::host_certificate_trusted(
        &host_cert,
        &[key_of(&new_ca.public_key)],
        "web-1.acme.internal",
        now
    ));
    assert!(!jafari_team_ca::host_certificate_trusted(
        &host_cert,
        &[key_of(&before.host_cas[0])],
        "web-1.acme.internal",
        now
    ));
    // …but has not applied it: the old CA stays.
    let retire = || post(&path(p::ADMIN_CA_RETIRE, &old_ca.id), &json!({})).bearer(&owner.token);
    let early = app.call(retire()).await;
    assert_eq!(early.status, StatusCode::CONFLICT);
    assert!(early.text().contains("web-1"));

    agent_catches_up(&app, &agent).await;
    let listed = cas(&app, &owner).await;
    assert!(
        listed
            .iter()
            .find(|c| c.id == old_ca.id)
            .unwrap()
            .blockers
            .is_empty()
    );
    app.call(retire()).await.expect(StatusCode::OK);
    let end: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    assert_eq!(end.host_cas, [new_ca.public_key]);
    let _ = server;
}

// ───────────────────────── revocation lag, notifications ─────────────────────────

#[tokio::test]
async fn a_server_behind_on_revocations_is_shown_and_reported() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    let (_, member) = app.member("member", Role::Member).await;
    let (server, agent) = enrolled(
        &app,
        &owner,
        &server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    let applied = agent_catches_up(&app, &agent).await;
    let state = || async {
        app.call(get(&path(routes::ADMIN_SERVER, &server.id)).bearer(&owner.token))
            .await
            .json::<TeamServer>()
            .agent
    };
    let s = state().await;
    assert!(!s.lagging && s.lag_reason.is_empty());
    assert_eq!(s.applied_config_version, Some(applied.config_version));
    assert_eq!(s.expected_config_version, Some(applied.config_version));
    assert_eq!(s.expected_krl_version, Some(applied.krl_version));
    assert_eq!(s.agent_version.as_deref(), Some("1.1.0"));
    assert_eq!(s.sshd_ok, Some(true));

    // A revocation the agent keeps not applying.
    revoke_serial(&app, &owner, 4242).await;
    let heartbeat = report(applied.config_version, applied.krl_version, vec![]);
    for _ in 0..3 {
        app.state.clock.advance(100);
        app.call(post(routes::AGENT_EVENTS, &heartbeat).bearer(&agent))
            .await
            .expect(StatusCode::NO_CONTENT);
        notify::monitor_tick(&app.state).await.unwrap();
    }
    assert!(!state().await.lagging, "inside the allowed five minutes");
    app.state.clock.advance(10);
    let s = state().await;
    assert!(s.lagging);
    assert_eq!(s.lag_reason, "krl");
    assert_eq!(s.expected_krl_version, Some(applied.krl_version + 1));
    notify::monitor_tick(&app.state).await.unwrap();
    notify::monitor_tick(&app.state).await.unwrap();
    let lag = notifications(&app, &owner.token, "?kind=revocation.lag").await;
    assert_eq!(lag.len(), 1, "reported once, not on every check");
    assert_eq!(lag[0].server_id.as_deref(), Some(server.id.as_str()));
    assert_eq!(lag[0].severity, "critical");
    assert!(!lag[0].read);
    let diag: ServerDiagnostics = app
        .call(get(p::ADMIN_DIAGNOSTICS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(diag.lagging_servers, 1);
    assert!(diag.unread_notifications >= 1);

    // The agent's own error is shown and reported too.
    let mut failing = heartbeat.clone();
    failing.error = "sshd -t failed: bad configuration option".into();
    failing.sshd_ok = false;
    app.call(post(routes::AGENT_EVENTS, &failing).bearer(&agent))
        .await
        .expect(StatusCode::NO_CONTENT);
    let s = state().await;
    assert!(s.last_error.contains("sshd -t failed"));
    assert_eq!(s.sshd_ok, Some(false));
    assert_eq!(
        notifications(&app, &owner.token, "?kind=agent.error")
            .await
            .len(),
        1
    );

    // It catches up.
    agent_catches_up(&app, &agent).await;
    notify::monitor_tick(&app.state).await.unwrap();
    assert!(!state().await.lagging);
    let log = audit_log(&app, &owner.token, "limit=100").await;
    assert!(log.items.iter().any(|r| r.kind == "agent.lagging"));
    assert!(log.items.iter().any(|r| r.kind == "agent.recovered"));

    // Silence is lag as well.
    app.state.clock.advance(601);
    let owner = app.owner_session().await;
    let silent: TeamServer = app
        .call(get(&path(routes::ADMIN_SERVER, &server.id)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(silent.agent.lag_reason, "silent");

    // Read state is shared; members see nothing, auditors read only.
    app.call(get(p::ADMIN_NOTIFICATIONS).bearer(&member.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    let seen = notifications(&app, &auditor.token, "?unread=true").await;
    assert!(seen.len() >= 2);
    let read = |id: &str, who: &Session| {
        post(&path(p::ADMIN_NOTIFICATION_READ, id), &json!({})).bearer(&who.token)
    };
    app.call(read(&seen[0].id, &auditor))
        .await
        .expect(StatusCode::FORBIDDEN);
    let marked: Notification = app
        .call(read(&seen[0].id, &owner))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(marked.read && marked.read_by_login.as_deref() == Some("owner"));
    assert_eq!(
        notifications(&app, &auditor.token, "?unread=true")
            .await
            .len(),
        seen.len() - 1
    );
    app.call(read("missing", &owner))
        .await
        .expect(StatusCode::NOT_FOUND);
    app.call(post(p::ADMIN_NOTIFICATIONS_READ_ALL, &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert!(
        notifications(&app, &owner.token, "?unread=true")
            .await
            .is_empty()
    );
    assert!(notifications(&app, &owner.token, "?limit=1").await.len() == 1);
}

#[tokio::test]
async fn notifications_reach_the_webhook_with_retries() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    type Seen = Arc<Mutex<Vec<(String, Value)>>>;
    let seen: Seen = Arc::default();
    let fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let hook = {
        let (seen, fail) = (seen.clone(), fail.clone());
        axum::Router::new().route(
            "/alerts",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, axum::Json(body): axum::Json<Value>| {
                    let (seen, fail) = (seen.clone(), fail.clone());
                    async move {
                        if fail.load(std::sync::atomic::Ordering::SeqCst) {
                            return StatusCode::BAD_GATEWAY;
                        }
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_owned();
                        seen.lock().unwrap().push((auth, body));
                        StatusCode::NO_CONTENT
                    }
                },
            ),
        )
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/alerts", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, hook).await });

    let mut settings = security(&app, &owner).await;
    // Plain http is for loopback only; credentials in the URL are refused.
    for bad in [
        "http://alerts.acme.test/hook",
        "https://u:p@alerts.acme.test/",
        "ftp://x/",
    ] {
        settings.notify_webhook = Some(NotifyWebhook {
            url: bad.into(),
            token: String::new(),
        });
        app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&owner.token))
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    settings.notify_webhook = Some(NotifyWebhook {
        url: url.clone(),
        token: "alert-t0ken".into(),
    });
    let saved: SecuritySettings = app
        .call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    // Write-only.
    assert_eq!(saved.notify_webhook.as_ref().unwrap().token, "");
    assert!(
        !audit_log(&app, &owner.token, "limit=50")
            .await
            .items
            .iter()
            .any(|r| r.details.to_string().contains("alert-t0ken"))
    );

    // Something worth telling: a break-glass certificate is issued.
    let key = jafari_team_ca::generate_ed25519("safe").unwrap();
    app.call(
        post(
            p::ADMIN_BREAK_GLASS,
            &BreakGlassInput {
                public_key: key.public_key().to_openssh().unwrap(),
                label: "safe-1".into(),
                ttl_days: None,
                justification: "the CA host is down".into(),
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let pending = notifications(&app, &owner.token, "?kind=breakglass.issued").await;
    assert_eq!(pending[0].delivery, "pending");

    // The hook is down: nothing is lost, the next try waits.
    assert_eq!(notify::deliver_due(&app.state).await.unwrap(), 0);
    fail.store(false, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        notify::deliver_due(&app.state).await.unwrap(),
        0,
        "not before the pause is over"
    );
    app.state.clock.advance(31);
    assert_eq!(notify::deliver_due(&app.state).await.unwrap(), 1);
    assert_eq!(notify::deliver_due(&app.state).await.unwrap(), 0);
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "Bearer alert-t0ken");
        assert_eq!(seen[0].1["space"], "acme");
        assert_eq!(seen[0].1["notification"]["kind"], "breakglass.issued");
        assert_eq!(seen[0].1["notification"]["severity"], "critical");
    }
    let owner = app.owner_session().await;
    let delivered = notifications(&app, &owner.token, "?kind=breakglass.issued").await;
    assert_eq!(delivered[0].delivery, "delivered");

    // Saving the same URL without a token keeps the token.
    let mut again = security(&app, &owner).await;
    again.agent_silence_secs = 900;
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &again).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    revoke_serial(&app, &owner, 7).await;
    let (_, agent) = enrolled(&app, &owner, &server_input("w", Environment::Testing, &[])).await;
    let _ = agent;
    app.state.clock.advance(901);
    notify::monitor_tick(&app.state).await.unwrap();
    assert_eq!(notify::deliver_due(&app.state).await.unwrap(), 1);
    assert_eq!(seen.lock().unwrap()[1].0, "Bearer alert-t0ken");
    assert_eq!(
        seen.lock().unwrap()[1].1["notification"]["kind"],
        "revocation.lag"
    );
}

// ───────────────────────── break-glass ─────────────────────────

#[tokio::test]
async fn break_glass_certificates_are_issued_once_used_loudly_and_revoked() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    let (_, alice) = app.member("alice", Role::Member).await;
    let key = jafari_team_ca::generate_ed25519("safe").unwrap();
    let input = |label: &str, ttl_days: Option<u32>| BreakGlassInput {
        public_key: key.public_key().to_openssh().unwrap(),
        label: label.into(),
        ttl_days,
        justification: "the identity provider is down".into(),
    };
    let issue = |who: &Session, input: &BreakGlassInput| {
        post(p::ADMIN_BREAK_GLASS, input).bearer(&who.token)
    };

    // The owner only; bounded lifetime; a key of its own.
    app.call(issue(&admin, &input("safe-1", None)))
        .await
        .expect(StatusCode::FORBIDDEN);
    for bad in [
        input("safe-1", Some(91)),
        input("safe-1", Some(0)),
        input("bad label", None),
    ] {
        app.call(issue(&owner, &bad))
            .await
            .expect(StatusCode::BAD_REQUEST);
    }
    let (device, _) = app.register_device(&alice, "laptop").await;
    app.call(issue(
        &owner,
        &BreakGlassInput {
            public_key: device.public_key.clone(),
            ..input("safe-1", None)
        },
    ))
    .await
    .expect(StatusCode::CONFLICT);

    let issued: BreakGlassIssued = app
        .call(issue(&owner, &input("safe-1", None)))
        .await
        .expect(StatusCode::OK)
        .json();
    let now = app.state.now();
    let cert = Certificate::from_openssh(&issued.certificate).unwrap();
    assert_eq!(cert.valid_principals(), ["break-glass"]);
    assert_eq!(cert.valid_before(), (now + 30 * 86_400) as u64);
    assert_eq!(cert.public_key(), key.public_key().key_data());
    assert_eq!(cert.serial(), issued.info.serial);
    assert_eq!(
        issued.info.key_id,
        format!("break-glass@acme/safe-1/{}", issued.info.serial)
    );
    assert_eq!(cert.key_id(), issued.info.key_id);
    assert!(!cert.extensions().contains_key("permit-port-forwarding"));
    let trust: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    assert!(trusted(&issued.certificate, &trust.user_cas, now));
    // Shown once, stored nowhere.
    let everything = store
        .with(|s| format!("{:?}{:?}", s.records, s.certificates))
        .await;
    let blob = issued.certificate.split(' ').nth(1).unwrap();
    assert!(!everything.contains(blob));
    app.call(issue(&owner, &input("safe-1", Some(90))))
        .await
        .expect(StatusCode::CONFLICT);
    let listed: Vec<BreakGlassCertificate> = app
        .call(get(p::ADMIN_BREAK_GLASS).bearer(&auditor.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(listed, std::slice::from_ref(&issued.info));
    app.call(get(p::ADMIN_BREAK_GLASS).bearer(&alice.token))
        .await
        .expect(StatusCode::FORBIDDEN);

    // Servers accept the principal only where the catalog says so, and only
    // for the OS users named there.
    let mut guarded = server_input(
        "db-1",
        Environment::Production,
        &[("deploy", &["env-prod"])],
    );
    guarded.break_glass_users = vec!["root".into(), "deploy".into()];
    guarded.enforce_certificates_only = true;
    let (server, agent) = enrolled(&app, &owner, &guarded).await;
    let (_, plain_agent) = enrolled(
        &app,
        &owner,
        &server_input(
            "web-1",
            Environment::Production,
            &[("deploy", &["env-prod"])],
        ),
    )
    .await;
    let with: AgentBundle = bundle(&app, &agent, "").await.json();
    let principals_of = |b: &AgentBundle, user: &str| {
        b.os_users
            .iter()
            .find(|u| u.user == user)
            .map(|u| u.principals.clone())
    };
    assert_eq!(principals_of(&with, "root").unwrap(), ["break-glass"]);
    assert_eq!(
        principals_of(&with, "deploy").unwrap(),
        ["env-prod", "break-glass"]
    );
    assert!(with.enforce_certificates_only);
    let without: AgentBundle = bundle(&app, &plain_agent, "").await.json();
    assert!(!without.enforce_certificates_only);
    assert!(
        without
            .os_users
            .iter()
            .all(|u| !u.principals.contains(&"break-glass".to_owned()))
    );
    assert_eq!(server.break_glass_users, ["root", "deploy"]);
    // The principal is reserved: it cannot be smuggled in as an ordinary one,
    // and no policy can hand it out.
    app.call(
        post(
            routes::ADMIN_SERVERS,
            &server_input("x", Environment::Testing, &[("root", &["break-glass"])]),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::BAD_REQUEST);
    app.call(
        post(
            routes::ADMIN_GROUPS,
            &json!({"name": "bg", "principal": "break-glass"}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::BAD_REQUEST);

    // Used: a record of its own kind and a critical notification.
    let accepted = SshdEvent {
        at: now,
        kind: "accepted".into(),
        os_user: "root".into(),
        key_id: issued.info.key_id.clone(),
        serial: Some(issued.info.serial),
        source_ip: "198.51.100.9".into(),
        reason: String::new(),
    };
    app.call(
        post(
            routes::AGENT_EVENTS,
            &report(
                with.config_version,
                with.krl_version,
                vec![accepted.clone()],
            ),
        )
        .bearer(&agent),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    let log: Page<AuditRecord> = audit_log(&app, &owner.token, "kind=breakglass.used").await;
    assert_eq!(log.items.len(), 1);
    assert_eq!(log.items[0].source, "agent");
    assert_eq!(log.items[0].server_id.as_deref(), Some(server.id.as_str()));
    assert_eq!(log.items[0].details["osUser"], "root");
    assert_eq!(log.items[0].details["sourceIp"], "198.51.100.9");
    assert!(
        audit_log(&app, &owner.token, "kind=sshd.accepted.bypass")
            .await
            .items
            .is_empty(),
        "an emergency login is not mistaken for a bypass"
    );
    let used = notifications(&app, &owner.token, "?kind=breakglass.used").await;
    assert_eq!((used.len(), used[0].severity.as_str()), (1, "critical"));
    let listed: Vec<BreakGlassCertificate> = app
        .call(get(p::ADMIN_BREAK_GLASS).bearer(&owner.token))
        .await
        .json();
    assert_eq!(listed[0].last_used_at, Some(now));

    // Revoked: in the KRL for as long as it could have lived.
    let revoke = |who: &Session| {
        post(
            &path(p::ADMIN_BREAK_GLASS_REVOKE, &issued.info.id),
            &json!({"comment": "safe was opened"}),
        )
        .bearer(&who.token)
    };
    assert_revoked(&krl_bytes(&app).await, &issued.certificate, false);
    app.call(revoke(&admin)).await.expect(StatusCode::FORBIDDEN);
    let revoked: BreakGlassCertificate =
        app.call(revoke(&owner)).await.expect(StatusCode::OK).json();
    assert!(revoked.revoked_at.is_some());
    app.call(revoke(&owner)).await.expect(StatusCode::CONFLICT);
    assert_revoked(&krl_bytes(&app).await, &issued.certificate, true);
    app.state.clock.advance(29 * 86_400);
    assert_revoked(&krl_bytes(&app).await, &issued.certificate, true);
    let owner = app.owner_session().await;
    for kind in ["breakglass.issued", "breakglass.revoked"] {
        assert_eq!(
            audit_log(&app, &owner.token, &format!("kind={kind}"))
                .await
                .items
                .len(),
            1,
            "{kind}"
        );
    }
    // A new one under the same label is possible once the old is revoked.
    app.call(issue(&owner, &input("safe-1", Some(90))))
        .await
        .expect(StatusCode::OK);
}

// ───────────────────────── secret rotation, diagnostics ─────────────────────────

#[tokio::test]
async fn the_server_secret_is_rotated_in_one_step() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let (_, alice) = app.member("alice", Role::Member).await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let mut settings = security(&app, &owner).await;
    settings.notify_webhook = Some(NotifyWebhook {
        url: "https://alerts.acme.test/hook".into(),
        token: "alert-t0ken".into(),
    });
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    // A second webhook token waits inside a pending change.
    four_eyes_on(&app, &owner).await;
    settings.four_eyes = true;
    settings.notify_webhook.as_mut().unwrap().token = "next-t0ken".into();
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::ACCEPTED);

    const NEW: &str = "another-secret-fedcba9876543210fedcba98";
    let old = SecretBox::from_secret(SECRET).unwrap();
    let new = SecretBox::from_secret(NEW).unwrap();
    let before = store.with(|s| (s.cas.clone(), s.space.clone())).await;

    // The wrong current secret changes nothing at all.
    let wrong = SecretBox::from_secret("not-the-secret-0123456789abcdef0123").unwrap();
    let error = setup::rotate_secret(&store, &wrong, &new, app.state.now())
        .await
        .unwrap_err();
    assert!(error.contains("nothing was changed"));
    assert_eq!(
        store.with(|s| (s.cas.clone(), s.space.clone())).await,
        before
    );

    let outcome = setup::rotate_secret(&store, &old, &new, app.state.now())
        .await
        .unwrap();
    assert_eq!(
        (
            outcome.cas,
            outcome.settings_secrets,
            outcome.pending_changes
        ),
        (2, 1, 1)
    );
    let (cas_after, space_after) = store.with(|s| (s.cas.clone(), s.space.clone())).await;
    for (was, is) in before.0.iter().zip(&cas_after) {
        assert_eq!(was.public_key, is.public_key);
        assert_ne!(was.sealed_key, is.sealed_key);
        let purpose = format!("ca:{}:{}", is.kind, is.id);
        assert!(old.open(&purpose, &is.sealed_key).is_err());
        assert_eq!(
            *new.open(&purpose, &is.sealed_key).unwrap(),
            *old.open(&purpose, &was.sealed_key).unwrap()
        );
    }
    let sealed = space_after.unwrap().ext.notify.unwrap().token_sealed;
    assert_eq!(
        &**new.open("notify:token", &sealed).unwrap(),
        b"alert-t0ken"
    );

    // A server started with the new secret carries on: it signs with the
    // same CAs, and the pending change still applies.
    let mut env = std::collections::HashMap::new();
    for (k, v) in [
        ("JAFARI_TEAM_PUBLIC_URL", "https://team.acme.test"),
        ("JAFARI_TEAM_DATABASE_URL", "postgres://unused/test"),
        ("JAFARI_TEAM_SECRET", NEW),
    ] {
        env.insert(k.to_owned(), v.to_owned());
    }
    let state = AppState::new(
        Arc::new(store.clone()),
        Config::from_sources(None, &env).unwrap(),
    )
    .unwrap();
    let restarted = App {
        router: http::router(state.clone()),
        state,
        owner_id: app.owner_id.clone(),
    };
    let (device, key) = restarted.register_device(&alice, "laptop").await;
    let issued: IssuedCertificate = restarted
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let trust: Trust = restarted
        .call(get(routes::TRUST).bearer(&alice.token))
        .await
        .json();
    assert!(trusted(
        &issued.certificate,
        &trust.user_cas,
        restarted.state.now()
    ));
    let waiting = changes(&restarted, &admin, "?status=pending").await;
    restarted
        .call(answer(
            p::ADMIN_PENDING_CHANGE_APPROVE,
            &waiting[0].id,
            &admin,
        ))
        .await
        .expect(StatusCode::OK);
    let sealed = store
        .with(|s| s.space.clone().unwrap().ext.notify.unwrap().token_sealed)
        .await;
    assert_eq!(&**new.open("notify:token", &sealed).unwrap(), b"next-t0ken");
    assert!(
        audit_log(&restarted, &owner.token, "kind=secret.rotate")
            .await
            .items
            .len()
            == 1
    );
}

#[tokio::test]
async fn diagnostics_tell_the_administrator_what_the_server_noticed() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;
    let read = || async {
        app.call(get(p::ADMIN_DIAGNOSTICS).bearer(&owner.token))
            .await
            .expect(StatusCode::OK)
            .json::<ServerDiagnostics>()
    };
    let d = read().await;
    assert!(d.public_url_https && !d.insecure_http_override);
    assert!(d.local_login_enabled && !d.scim_enabled && !d.four_eyes);
    assert_eq!(d.trusted_proxy_hops, 0);
    assert!(d.proxy_warnings.is_empty());
    assert_eq!(d.server_version, env!("CARGO_PKG_VERSION"));
    app.call(get(p::ADMIN_DIAGNOSTICS).bearer(&auditor.token))
        .await
        .expect(StatusCode::FORBIDDEN);

    // A proxy the server was not told about gives itself away.
    let mut call = post(
        routes::LOGIN_START,
        &json!({"client": "terminal", "clientVersion": "1.0.0"}),
    );
    call.extra
        .push(("x-forwarded-for".into(), "203.0.113.5".into()));
    app.call(call).await.expect(StatusCode::OK);
    let d = read().await;
    assert_eq!(d.proxy_warnings.len(), 1);
    assert!(d.proxy_warnings[0].contains("trusted_proxy_hops is 0"));

    let token: ScimTokenIssued = app
        .call(post(p::ADMIN_SCIM_TOKEN, &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(token.token.starts_with("jtscim_"));
    assert!(read().await.scim_enabled);
}
