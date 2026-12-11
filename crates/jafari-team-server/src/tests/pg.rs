//! PostgreSQL-backed tests. They need a server the test user may create
//! databases on, named by `JAFARI_TEAM_TEST_DATABASE_URL`
//! (`postgres://postgres:test@127.0.0.1:55432/postgres`); without it they
//! print a notice and pass.

use std::sync::Arc;

use axum::http::{Method, StatusCode};
use jafari_team_proto::{
    AgentBundle, AgentEnrollRequest, AgentEnrollResponse, AuditRecord, AuditVerification,
    EnrollmentToken, IssuedCertificate, OpenSession, Page, PresenceEntry, PresenceReport,
    RevocationKind, RevocationRequest, Trust,
};
use serde_json::json;
use sqlx::Connection;

use super::*;
use crate::audit::{self, AuditDraft};
use crate::model::{NonceRow, ThrottleRow};
use crate::store::pg::PgStore;
use crate::store::{Store, StoreError};

pub(super) struct TestDb {
    admin_url: String,
    name: String,
    pub(super) store: PgStore,
}

impl TestDb {
    /// A fresh, migrated database, or `None` when no server is configured.
    pub(super) async fn create() -> Option<Self> {
        let Ok(admin_url) = std::env::var("JAFARI_TEAM_TEST_DATABASE_URL") else {
            eprintln!("skipped: set JAFARI_TEAM_TEST_DATABASE_URL to run the PostgreSQL tests");
            return None;
        };
        let name = format!("jts_test_{}", uuid::Uuid::new_v4().simple());
        let mut admin = sqlx::PgConnection::connect(&admin_url).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&mut admin)
            .await
            .unwrap();
        let mut url = url::Url::parse(&admin_url).unwrap();
        url.set_path(&name);
        let store = PgStore::connect(url.as_str(), 5).await.unwrap();
        assert!(!store.schema_current().await.unwrap(), "empty database");
        store.migrate().await.unwrap();
        store.migrate().await.unwrap();
        assert!(store.schema_current().await.unwrap());
        Some(Self {
            admin_url,
            name,
            store,
        })
    }

    /// The URL of this test database.
    fn url(&self) -> String {
        let mut url = url::Url::parse(&self.admin_url).unwrap();
        url.set_path(&self.name);
        url.to_string()
    }

    /// Every row of every table of the schema, one JSON object per line:
    /// what any dump of the database holds.
    pub(super) async fn rows_as_json(&self) -> String {
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT quote_ident(table_name) FROM information_schema.tables \
             WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1",
        )
        .fetch_all(self.store.pool())
        .await
        .unwrap();
        assert!(tables.len() > 5, "{tables:?}");
        let mut out = String::new();
        for table in tables {
            let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "SELECT row_to_json(t)::text FROM {table} t"
            )))
            .fetch_all(self.store.pool())
            .await
            .unwrap();
            out.push_str(&format!("-- {table}: {} rows\n", rows.len()));
            for row in rows {
                out.push_str(&row);
                out.push('\n');
            }
        }
        out
    }

    /// `pg_dump` of this database in plain SQL, when a `pg_dump` that can read
    /// this server is on `PATH`.
    pub(super) fn pg_dump(&self) -> Result<String, String> {
        let out = std::process::Command::new("pg_dump")
            .arg("--no-owner")
            .arg(format!("--dbname={}", self.url()))
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).into_owned());
        }
        String::from_utf8(out.stdout).map_err(|e| e.to_string())
    }

    pub(super) async fn drop_database(self) {
        self.store.pool().close().await;
        let mut admin = sqlx::PgConnection::connect(&self.admin_url).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&mut admin)
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn pg_full_flow_through_the_api() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let app = App::over(
        Arc::new(db.store.clone()),
        test_config("https://team.acme.test", None),
    )
    .await;
    let owner = app.owner_session().await;

    // Catalog, policy, device, certificate.
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let mut policy = policy_for_roles("members: prod", &[Role::Member], &[Environment::Production]);
    policy.source_addresses = vec!["10.0.0.0/8".into()];
    let policy = app.policy(&owner, &policy).await;
    let listed: Vec<jafari_team_proto::Policy> = app
        .call(get(routes::ADMIN_POLICIES).bearer(&owner.token))
        .await
        .json();
    assert_eq!(listed, std::slice::from_ref(&policy));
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
    let (device, key) = app.register_device(&alice, "laptop").await;
    let first: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    let second: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(second.serial, first.serial + 1);
    assert_eq!(first.principals, ["env-prod"]);

    // Uniqueness is enforced by the schema too.
    let dup = app
        .call(
            post(
                routes::ADMIN_POLICIES,
                &policy_for_roles("members: prod", &[], &[]),
            )
            .bearer(&owner.token),
        )
        .await;
    assert_eq!(dup.status, StatusCode::CONFLICT);

    // Agent: enrol, bundle, 304.
    let token: EnrollmentToken = app
        .call(post(&path(routes::ADMIN_SERVER_ENROLL, &server.id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let host_key = jafari_team_ca::generate_ed25519("host").unwrap();
    let enroll = AgentEnrollRequest {
        token: token.token,
        hostname: "web-1".into(),
        host_public_key: host_key.public_key().to_openssh().unwrap(),
        sshd_version: "OpenSSH_9.6".into(),
        agent_version: "1.0.0".into(),
    };
    let agent: AgentEnrollResponse = app
        .call(post(routes::AGENT_ENROLL, &enroll))
        .await
        .expect(StatusCode::OK)
        .json();
    app.call(post(routes::AGENT_ENROLL, &enroll))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let bundle: AgentBundle = app
        .call(get(routes::AGENT_BUNDLE).bearer(&agent.agent_token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(bundle.host_certificate.is_some());
    let current = format!(
        "{}?configVersion={}&krlVersion={}",
        routes::AGENT_BUNDLE,
        bundle.config_version,
        bundle.krl_version
    );
    assert_eq!(
        app.call(get(&current).bearer(&agent.agent_token))
            .await
            .status,
        StatusCode::NOT_MODIFIED
    );

    // Presence.
    let now = app.state.now();
    app.call(
        post(
            routes::PRESENCE,
            &PresenceReport {
                device_id: device.id.clone(),
                sessions: vec![OpenSession {
                    server_id: server.id.clone(),
                    os_user: "deploy".into(),
                    since: now,
                }],
            },
        )
        .bearer(&alice.token),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    let seen: Vec<PresenceEntry> = app
        .call(get(routes::ADMIN_PRESENCE).bearer(&owner.token))
        .await
        .json();
    assert_eq!(seen.len(), 1);

    // Offboarding → KRL version, sessions, devices.
    let before: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    app.call(
        send(
            Method::PATCH,
            &path(routes::ADMIN_MEMBER, &alice_row.id),
            &json!({"displayName": null, "role": null, "active": false}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&alice.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let after: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    assert_eq!(after.krl_version, before.krl_version + 1);
    let bundle: AgentBundle = app
        .call(get(&current).bearer(&agent.agent_token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(bundle.krl_version, after.krl_version);
    app.call(
        post(
            routes::ADMIN_REVOCATIONS,
            &RevocationRequest {
                kind: RevocationKind::Certificate,
                target: first.serial.to_string(),
                reason: "test".into(),
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    let revocations: Vec<jafari_team_proto::Revocation> = app
        .call(get(routes::ADMIN_REVOCATIONS).bearer(&owner.token))
        .await
        .json();
    assert_eq!(revocations.len(), 2);
    assert_eq!(revocations[0].kind, RevocationKind::Certificate);

    // The audit log, read back from PostgreSQL, still verifies: the canonical
    // text survived the round trip through the database.
    let log: Page<AuditRecord> = app
        .call(get(&format!("{}?limit=500", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    assert!(log.items.len() >= 12);
    assert!(log.items.windows(2).all(|w| w[0].seq == w[1].seq + 1));
    let issue: Page<AuditRecord> = app
        .call(
            get(&format!(
                "{}?kind=certificate.*&environment=production",
                routes::ADMIN_AUDIT
            ))
            .bearer(&owner.token),
        )
        .await
        .json();
    assert!(
        issue.items.is_empty(),
        "issues are not tied to an environment"
    );
    let issue: Page<AuditRecord> = app
        .call(
            get(&format!(
                "{}?kind=certificate.*&memberId={}",
                routes::ADMIN_AUDIT,
                alice_row.id
            ))
            .bearer(&owner.token),
        )
        .await
        .json();
    assert_eq!(issue.items.len(), 3);
    let verified: AuditVerification = app
        .call(get(routes::ADMIN_AUDIT_VERIFY).bearer(&owner.token))
        .await
        .json();
    assert!(verified.ok, "{verified:?}");
    assert_eq!(verified.records, log.items[0].seq);

    // The table itself refuses edits, whoever asks.
    let edit = sqlx::query("UPDATE audit SET kind = 'nothing.happened' WHERE seq = 2")
        .execute(db.store.pool())
        .await;
    assert!(edit.unwrap_err().to_string().contains("append-only"));
    let remove = sqlx::query("DELETE FROM audit WHERE seq = 2")
        .execute(db.store.pool())
        .await;
    assert!(remove.unwrap_err().to_string().contains("append-only"));
    let truncate = sqlx::query("TRUNCATE audit").execute(db.store.pool()).await;
    assert!(truncate.unwrap_err().to_string().contains("append-only"));

    // A superuser who disables the trigger is still caught by the chain.
    sqlx::query("ALTER TABLE audit DISABLE TRIGGER audit_no_change")
        .execute(db.store.pool())
        .await
        .unwrap();
    sqlx::query("UPDATE audit SET member_login = 'mallory' WHERE seq = 5")
        .execute(db.store.pool())
        .await
        .unwrap();
    let verified: AuditVerification = app
        .call(get(routes::ADMIN_AUDIT_VERIFY).bearer(&owner.token))
        .await
        .json();
    assert_eq!((verified.ok, verified.broken_at), (false, Some(5)));

    db.drop_database().await;
}

#[tokio::test]
async fn pg_transactions_and_single_use_rows() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let store: Arc<dyn Store> = Arc::new(db.store.clone());
    let app = App::over(store.clone(), test_config("https://team.acme.test", None)).await;

    // A dropped transaction leaves nothing, not even its audit record.
    let head_before = {
        let mut tx = store.begin().await.unwrap();
        tx.audit_head().await.unwrap()
    };
    {
        let mut tx = store.begin().await.unwrap();
        tx.nonce_insert(&NonceRow {
            nonce_hash: "n1".into(),
            session_id: "s".into(),
            expires_at: 10,
        })
        .await
        .unwrap();
        audit::append(tx.as_mut(), 1, AuditDraft::server("test.rolled_back"))
            .await
            .unwrap();
    }
    let mut tx = store.begin().await.unwrap();
    assert!(tx.nonce_take("n1").await.unwrap().is_none());
    assert_eq!(tx.audit_head().await.unwrap(), head_before);

    // Single-use rows are consumed atomically.
    tx.nonce_insert(&NonceRow {
        nonce_hash: "n2".into(),
        session_id: "s".into(),
        expires_at: 10,
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let mut tx = store.begin().await.unwrap();
    assert_eq!(tx.nonce_take("n2").await.unwrap().unwrap().session_id, "s");
    assert!(tx.nonce_take("n2").await.unwrap().is_none());
    tx.throttle_put(&ThrottleRow {
        key: "k".into(),
        failures: 1,
        last_failure_at: 5,
        locked_until: 0,
    })
    .await
    .unwrap();
    tx.throttle_put(&ThrottleRow {
        key: "k".into(),
        failures: 2,
        last_failure_at: 6,
        locked_until: 9,
    })
    .await
    .unwrap();
    assert_eq!(tx.throttle_get("k").await.unwrap().unwrap().failures, 2);
    tx.commit().await.unwrap();

    // Emails are unique without regard to case, logins exactly.
    let (alice, _) = app.member("alice", Role::Member).await;
    let mut tx = store.begin().await.unwrap();
    assert_eq!(
        tx.member_by_email("ALICE@acme.test")
            .await
            .unwrap()
            .unwrap()
            .id,
        alice.id
    );
    let mut twin = alice.clone();
    twin.id = new_id();
    twin.login = "alice2".into();
    twin.email = "Alice@Acme.Test".into();
    assert!(matches!(
        tx.member_insert(&twin).await,
        Err(StoreError::Conflict(_))
    ));
    drop(tx);

    // `last_seen_at` moves only through `member_touch`.
    let mut tx = store.begin().await.unwrap();
    tx.member_touch(&alice.id, 777).await.unwrap();
    let mut stale = alice.clone();
    stale.display_name = "Alice A.".into();
    tx.member_update(&stale).await.unwrap();
    let read = tx.member_get(&alice.id).await.unwrap().unwrap();
    assert_eq!(
        (read.last_seen_at, read.display_name.as_str()),
        (Some(777), "Alice A.")
    );
    tx.commit().await.unwrap();

    // Housekeeping removes only what has expired.
    let mut tx = store.begin().await.unwrap();
    tx.nonce_insert(&NonceRow {
        nonce_hash: "old".into(),
        session_id: "s".into(),
        expires_at: 100,
    })
    .await
    .unwrap();
    tx.nonce_insert(&NonceRow {
        nonce_hash: "new".into(),
        session_id: "s".into(),
        expires_at: 10_000,
    })
    .await
    .unwrap();
    tx.purge_expired(5_000).await.unwrap();
    assert!(tx.nonce_take("old").await.unwrap().is_none());
    assert!(tx.nonce_take("new").await.unwrap().is_some());
    tx.commit().await.unwrap();

    db.drop_database().await;
}

/// Many nodes appending at once: one chain, no gaps, no forks.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pg_concurrent_appends_form_one_chain() {
    let Some(db) = TestDb::create().await else {
        return;
    };
    let store: Arc<dyn Store> = Arc::new(db.store.clone());
    let mut tasks = Vec::new();
    for node in 0..4 {
        let store = store.clone();
        tasks.push(tokio::spawn(async move {
            for i in 0..10 {
                let mut tx = store.begin().await.unwrap();
                audit::append(
                    tx.as_mut(),
                    1_800_000_000 + i,
                    AuditDraft::server("test.concurrent").details(json!({"node": node, "i": i})),
                )
                .await
                .unwrap();
                tx.commit().await.unwrap();
            }
        }));
    }
    for t in tasks {
        t.await.unwrap();
    }
    let mut tx = store.begin().await.unwrap();
    let all = tx.audit_after(0, 1000).await.unwrap();
    assert_eq!(all.len(), 40);
    assert!(all.iter().enumerate().all(|(i, r)| r.seq == i as u64 + 1));
    let verified = audit::verify(tx.as_mut()).await.unwrap();
    assert!(verified.ok && verified.records == 40, "{verified:?}");
    // The SIEM cursor is taken by one node at a time.
    assert_eq!(tx.siem_cursor_lock().await.unwrap(), Some(0));
    let mut other = store.begin().await.unwrap();
    assert_eq!(
        other.siem_cursor_lock().await.unwrap(),
        None,
        "held elsewhere"
    );
    tx.siem_cursor_set(40).await.unwrap();
    tx.commit().await.unwrap();
    drop(other);
    let mut tx = store.begin().await.unwrap();
    assert_eq!(tx.siem_cursor_lock().await.unwrap(), Some(40));
    drop(tx);
    db.drop_database().await;
}

/// A connection ticket (TD-042) taken by two nodes at once: the one that
/// locked the row first gets it, the other finds nothing once the first
/// commits; a rolled-back take leaves the ticket usable.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pg_a_gateway_ticket_is_taken_once_across_nodes() {
    use crate::gateway::{self as gw, KIND_GATEWAY_TICKET, TicketRow};
    let Some(db) = TestDb::create().await else {
        return;
    };
    let mut url = url::Url::parse(&db.admin_url).unwrap();
    url.set_path(&db.name);
    // Two replicas: separate pools over the same database.
    let node_a: Arc<dyn Store> = Arc::new(db.store.clone());
    let node_b: Arc<dyn Store> = Arc::new(PgStore::connect(url.as_str(), 2).await.unwrap());
    let ticket = format!("jgt_{}", "A".repeat(43));
    let row = TicketRow {
        id: crate::crypto::token_hash(&ticket),
        ticket_id: "t1".into(),
        member_id: "m".into(),
        device_id: "d".into(),
        session_id: "s".into(),
        server_id: "srv".into(),
        os_user: "deploy".into(),
        gateway_id: "g".into(),
        created_at: 1,
        expires_at: 61,
    };
    let mut tx = node_a.begin().await.unwrap();
    crate::records::put(tx.as_mut(), KIND_GATEWAY_TICKET, &row.id, &row, 1)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // A take that rolls back gives nothing away.
    {
        let mut tx = node_b.begin().await.unwrap();
        assert!(
            gw::take_ticket(tx.as_mut(), Some(&ticket))
                .await
                .unwrap()
                .is_some()
        );
    }
    let mut first = node_a.begin().await.unwrap();
    assert_eq!(
        gw::take_ticket(first.as_mut(), Some(&ticket))
            .await
            .unwrap()
            .map(|r| r.ticket_id),
        Some("t1".into())
    );
    let racer = {
        let node_b = node_b.clone();
        let ticket = ticket.clone();
        tokio::spawn(async move {
            let mut tx = node_b.begin().await.unwrap();
            let got = gw::take_ticket(tx.as_mut(), Some(&ticket)).await.unwrap();
            tx.commit().await.unwrap();
            got
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !racer.is_finished(),
        "the second node waits for the row lock"
    );
    first.commit().await.unwrap();
    assert!(racer.await.unwrap().is_none(), "used once");
    let mut tx = node_b.begin().await.unwrap();
    assert!(
        gw::take_ticket(tx.as_mut(), Some(&ticket))
            .await
            .unwrap()
            .is_none()
    );
    drop(tx);
    db.drop_database().await;
}

/// Phase 2 over PostgreSQL: the additive migration and every new store call,
/// driven through the API.
#[tokio::test]
async fn pg_phase2_through_the_api() {
    use jafari_team_proto::phase2::{
        AccessRequest, BreakGlassIssued, Notification, PendingChange, ScimTokenIssued,
        SecuritySettings, routes as p,
    };
    use jafari_team_proto::{CaInfo, LoginStartResponse, Me, SpaceSettings};

    let Some(db) = TestDb::create().await else {
        return;
    };
    let app = App::over(
        Arc::new(db.store.clone()),
        test_config("https://team.acme.test", None),
    )
    .await;
    let owner = app.owner_session().await;
    let (admin_row, admin) = app.member("admin", Role::Admin).await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    assert_eq!(
        app.call(get(p::READYZ))
            .await
            .expect(StatusCode::OK)
            .value(),
        json!({"status": "ok"})
    );

    // Access on request: approved by somebody else, clamped certificate.
    app.policy(
        &owner,
        &PolicyInput {
            requires_approval: true,
            max_request_secs: 3600,
            ..policy_for_roles("on request", &[Role::Member], &[Environment::Production])
        },
    )
    .await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let me: Me = app.call(get(routes::ME).bearer(&alice.token)).await.json();
    assert_eq!(me.device_id.as_deref(), Some(device.id.as_str()));
    assert_eq!(
        app.request_certificate(&alice, &device, &key).await.code(),
        "no_access"
    );
    let request: AccessRequest = app
        .call(
            post(
                p::ACCESS_REQUESTS,
                &json!({"environment": "production", "groupId": null, "durationSecs": 1200,
                        "reason": "pg"}),
            )
            .bearer(&alice.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let decide = |who: &Session| {
        post(
            &path(p::ACCESS_REQUEST_DECIDE, &request.id),
            &json!({"approve": true, "comment": "ok"}),
        )
        .bearer(&who.token)
    };
    app.call(decide(&alice)).await.expect(StatusCode::FORBIDDEN);
    app.call(decide(&admin)).await.expect(StatusCode::OK);
    let issued: IssuedCertificate = app
        .request_certificate(&alice, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(issued.valid_before, app.state.now() + 1200);

    // A session is bound to its device in the database too.
    let other = app.session_for(&alice_row.id).await;
    let (tablet, _) = app.register_device(&other, "tablet").await;
    let crossed = app
        .call(
            post(
                routes::PRESENCE,
                &PresenceReport {
                    device_id: tablet.id.clone(),
                    sessions: vec![],
                },
            )
            .bearer(&alice.token),
        )
        .await;
    assert_eq!(crossed.code(), "device_mismatch");

    // CA rotation: both trusted, the old one needed while its certificate lives.
    let cas: Vec<CaInfo> = app
        .call(post(p::ADMIN_CA_ROTATE, &json!({"kind": "user"})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let old = cas
        .iter()
        .find(|c| c.kind == "user" && c.state == "trust-only")
        .unwrap();
    assert_eq!(old.needed_until, Some(issued.valid_before));
    app.call(post(&path(p::ADMIN_CA_RETIRE, &old.id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::CONFLICT);
    let trust: Trust = app
        .call(get(routes::TRUST).bearer(&owner.token))
        .await
        .json();
    assert_eq!(trust.user_cas.len(), 2);

    // Break-glass: issued, listed, revoked into the KRL.
    let safe = jafari_team_ca::generate_ed25519("safe").unwrap();
    let bg: BreakGlassIssued = app
        .call(
            post(
                p::ADMIN_BREAK_GLASS,
                &json!({"publicKey": safe.public_key().to_openssh().unwrap(),
                        "label": "safe-1", "ttlDays": 7,
                        "justification": "drill: PostgreSQL store"}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    app.call(
        post(
            &path(p::ADMIN_BREAK_GLASS_REVOKE, &bg.info.id),
            &json!({"comment": "test"}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    {
        let mut tx = db.store.begin().await.unwrap();
        let entries = tx.krl_entries_active(app.state.now()).await.unwrap();
        assert!(
            entries
                .iter()
                .any(|e| e.serial == Some(bg.info.serial as i64))
        );
    }

    // Four-eyes: proposed, not applied, approved by the second person.
    let mut security: SecuritySettings = app
        .call(get(p::ADMIN_SECURITY_SETTINGS).bearer(&owner.token))
        .await
        .json();
    security.four_eyes = true;
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &security).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    let change: PendingChange = app
        .call(
            post(
                routes::ADMIN_POLICIES,
                &policy_for_roles("prod", &[Role::Admin], &[Environment::Production]),
            )
            .bearer(&admin.token),
        )
        .await
        .expect(StatusCode::ACCEPTED)
        .json();
    let approve = |who: &Session| {
        post(
            &path(p::ADMIN_PENDING_CHANGE_APPROVE, &change.id),
            &json!({"comment": ""}),
        )
        .bearer(&who.token)
    };
    app.call(approve(&admin))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(approve(&owner)).await.expect(StatusCode::OK);
    let policies: Vec<jafari_team_proto::Policy> = app
        .call(get(routes::ADMIN_POLICIES).bearer(&owner.token))
        .await
        .json();
    assert!(policies.iter().any(|p| p.name == "prod"));

    // SCIM: provision, group, offboard.
    let scim: ScimTokenIssued = app
        .call(post(p::ADMIN_SCIM_TOKEN, &json!({})).bearer(&owner.token))
        .await
        .json();
    let scim_call = |method: Method, path: &str, body: serde_json::Value| {
        send(method, path, &body).bearer(&scim.token)
    };
    let created = app
        .call(scim_call(
            Method::POST,
            p::SCIM_USERS,
            json!({"schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
                   "userName": "carol@acme.test", "externalId": "x1"}),
        ))
        .await
        .expect(StatusCode::CREATED)
        .value();
    let carol = created["id"].as_str().unwrap().to_owned();
    app.call(scim_call(
        Method::POST,
        p::SCIM_GROUPS,
        json!({"displayName": "SRE", "members": [{"value": carol}]}),
    ))
    .await
    .expect(StatusCode::CREATED);
    let carol_session = app.session_for(&carol).await;
    let off = app
        .call(scim_call(
            Method::PATCH,
            &format!("/scim/v2/Users/{carol}"),
            json!({"schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
                   "Operations": [{"op": "Replace", "path": "active", "value": "False"}]}),
        ))
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(off["active"], false);
    assert_eq!(off["groups"][0]["display"], "SRE");
    app.call(get(routes::ME).bearer(&carol_session.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);

    // Notifications were written with their events; the worker's lock is
    // per transaction.
    let raised: Vec<Notification> = app
        .call(get(p::ADMIN_NOTIFICATIONS).bearer(&owner.token))
        .await
        .json();
    for kind in [
        "approval.pending",
        "ca.rotation.started",
        "breakglass.issued",
    ] {
        assert!(raised.iter().any(|n| n.kind == kind), "{kind}");
    }
    crate::notify::monitor_tick(&app.state).await.unwrap();
    {
        let mut one = db.store.begin().await.unwrap();
        let mut two = db.store.begin().await.unwrap();
        assert!(one.worker_lock("monitor").await.unwrap());
        assert!(!two.worker_lock("monitor").await.unwrap());
        assert!(two.worker_lock("notify").await.unwrap());
        // The lock lives exactly as long as its transaction.
        one.commit().await.unwrap();
        assert!(two.worker_lock("monitor").await.unwrap());
    }

    // Pending logins of one address are bounded by eviction.
    let mut first: Option<LoginStartResponse> = None;
    for _ in 0..61 {
        let started: LoginStartResponse = app
            .call(post(
                routes::LOGIN_START,
                &json!({"client": "terminal", "clientVersion": "1.0.0"}),
            ))
            .await
            .expect(StatusCode::OK)
            .json();
        if first.is_none() {
            first = Some(started);
            // Requests of one second are evicted in no particular order.
            app.state.clock.advance(1);
        }
    }
    let polled = app
        .call(post(
            routes::LOGIN_POLL,
            &json!({"pollToken": first.unwrap().poll_token}),
        ))
        .await
        .value();
    assert_eq!(polled["status"], "expired");

    // A shorter session lifetime reaches the sessions that exist.
    app.state.clock.advance(1000);
    let owner = app.owner_session().await;
    let mut settings: SpaceSettings = app
        .call(get(routes::ADMIN_SETTINGS).bearer(&owner.token))
        .await
        .json();
    settings.session_ttl_secs = 900;
    app.call(send(Method::PUT, routes::ADMIN_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&admin.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.call(get(routes::ME).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);

    // The secret is rotated in one transaction.
    let old = crate::crypto::SecretBox::from_secret(SECRET).unwrap();
    let new =
        crate::crypto::SecretBox::from_secret("another-secret-fedcba9876543210fedcba98").unwrap();
    let outcome = crate::setup::rotate_secret(&db.store, &old, &new, app.state.now())
        .await
        .unwrap();
    assert_eq!(outcome.cas, 3);
    crate::setup::rotate_secret(&db.store, &old, &new, app.state.now())
        .await
        .unwrap_err();

    let verified: AuditVerification = {
        let mut tx = db.store.begin().await.unwrap();
        audit::verify(tx.as_mut()).await.unwrap()
    };
    assert!(verified.ok);
    let _ = admin_row;
    db.drop_database().await;
}

/// D-46 over PostgreSQL: the revocation-aware "still needed" query and the
/// emergency retirement of a leaked CA (`ca_leak.rs`), each on a fresh
/// database.
#[tokio::test]
async fn pg_ca_leak_flows() {
    use super::ca_leak;

    for flow in 0..4 {
        let Some(db) = TestDb::create().await else {
            return;
        };
        let app = App::over(
            Arc::new(db.store.clone()),
            test_config("https://team.acme.test", None),
        )
        .await;
        match flow {
            0 => ca_leak::revoked_certificates_do_not_hold_a_ca(&app).await,
            1 => ca_leak::emergency_retirement_of_the_user_ca(&app).await,
            2 => ca_leak::emergency_retirement_under_four_eyes(&app).await,
            _ => ca_leak::emergency_retirement_of_the_host_ca(&app).await,
        }
        drop(app);
        db.drop_database().await;
    }
}

/// A database migrated by a newer release is recognised and refused.
#[tokio::test]
async fn pg_refuses_a_schema_from_the_future() {
    use crate::store::pg::SchemaState;
    use jafari_team_proto::phase2::routes as p;

    let Some(db) = TestDb::create().await else {
        return;
    };
    let SchemaState::Current(version) = db.store.schema_state().await.unwrap() else {
        panic!("a migrated database is current");
    };
    assert_eq!(db.store.schema_version().await.unwrap(), version);
    let app = App::over(
        Arc::new(db.store.clone()),
        test_config("https://team.acme.test", None),
    )
    .await;
    app.call(get(p::READYZ)).await.expect(StatusCode::OK);

    sqlx::query(
        "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) \
         VALUES (99990101000000, 'from the future', true, '\\x00', 0)",
    )
    .execute(db.store.pool())
    .await
    .unwrap();
    assert_eq!(
        db.store.schema_state().await.unwrap(),
        SchemaState::Ahead(99_990_101_000_000)
    );
    assert!(!db.store.schema_current().await.unwrap());
    assert!(db.store.schema_version().await.is_err());
    let not_ready = app
        .call(get(p::READYZ))
        .await
        .expect(StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(not_ready.value(), json!({"status": "unavailable"}));
    app.call(get(p::HEALTHZ)).await.expect(StatusCode::OK);
    db.drop_database().await;
}
