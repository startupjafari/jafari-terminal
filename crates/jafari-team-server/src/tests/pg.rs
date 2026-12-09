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

struct TestDb {
    admin_url: String,
    name: String,
    store: PgStore,
}

impl TestDb {
    /// A fresh, migrated database, or `None` when no server is configured.
    async fn create() -> Option<Self> {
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

    async fn drop_database(self) {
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
