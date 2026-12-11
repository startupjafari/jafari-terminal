//! Server-side paging of the admin lists (`http::listing`): every list route
//! keeps answering with the whole list without `?page=`, and with it returns
//! one page cut after the search, the filters and the sort.

use axum::http::StatusCode;
use jafari_team_proto::Member;
use jafari_team_proto::listing::Paged;
use serde_json::json;

use super::*;

#[tokio::test]
async fn members_page_searches_filters_sorts_and_counts_the_whole_list() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    for (login, role) in [("alice", "member"), ("bob", "admin"), ("carol", "member")] {
        let body = json!({"login": login, "email": format!("{login}@acme.test"), "displayName": login.to_uppercase(), "role": role, "initialPassword": null});
        app.call(post(routes::ADMIN_MEMBERS, &body).bearer(&owner.token))
            .await
            .expect(StatusCode::OK);
    }

    // Without `page`: the whole list, as before.
    let all: Vec<Member> = app
        .call(get(routes::ADMIN_MEMBERS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let n = all.len() as u64;
    assert!(n >= 4);

    let page = |query: &str| {
        let token = owner.token.clone();
        let app = &app;
        let query = query.to_owned();
        async move {
            app.call(get(&format!("{}?{query}", routes::ADMIN_MEMBERS)).bearer(&token))
                .await
                .expect(StatusCode::OK)
                .json::<Paged<Member>>()
        }
    };

    let first = page("page=1&limit=2&sort=name&dir=desc").await;
    assert_eq!(
        (first.total, first.unfiltered, first.limit, first.page),
        (n, n, 2, 1)
    );
    assert_eq!(first.items.len(), 2);
    let mut names: Vec<String> = all.iter().map(|m| m.display_name.to_lowercase()).collect();
    names.sort();
    names.reverse();
    assert_eq!(first.items[0].display_name.to_lowercase(), names[0]);
    // Counts cover the whole list, whatever the page shows.
    assert_eq!(first.counts.get("active"), Some(&n));
    assert!(first.counts.get("privileged").copied().unwrap_or(0) >= 2);

    let found = page("page=1&q=ALI").await;
    assert_eq!(found.total, 1);
    assert_eq!(found.items[0].login, "alice");
    assert_eq!(found.unfiltered, n);

    let admins = page("page=1&role=admin").await;
    assert!(admins.items.iter().all(|m| m.role == Role::Admin));
    assert!(admins.items.iter().any(|m| m.login == "bob"));

    // A page past the end answers with the last one.
    let last = page("page=99&limit=3").await;
    assert_eq!(last.page, n.div_ceil(3) as u32);

    app.call(get(&format!("{}?page=1&sort=password", routes::ADMIN_MEMBERS)).bearer(&owner.token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn admin_devices_page_searches_the_owner_and_counts_by_status() {
    use jafari_team_proto::{Device, DeviceStatus, SpaceSettings};

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (alice, _) = app.member("alice", Role::Member).await;
    let (bob, _) = app.member("bob", Role::Member).await;
    // A session is bound to the first device it registers: one per device.
    let (laptop, _) = app
        .register_device(&app.session_for(&alice.id).await, "laptop")
        .await;
    let (desk, _) = app
        .register_device(&app.session_for(&alice.id).await, "desk")
        .await;
    app.call(post(&path(routes::ADMIN_DEVICE_DISABLE, &desk.id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    let mut settings: SpaceSettings = app
        .call(get(routes::ADMIN_SETTINGS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    settings.require_device_approval = true;
    app.call(send(Method::PUT, routes::ADMIN_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    let (box_, _) = app
        .register_device(&app.session_for(&bob.id).await, "box")
        .await;
    assert_eq!(box_.status, DeviceStatus::Pending);

    let call = |query: &str| {
        let token = owner.token.clone();
        let app = &app;
        let path = format!("{}{query}", routes::ADMIN_DEVICES);
        async move { app.call(get(&path).bearer(&token)).await }
    };

    // Without `page`: the whole list; `status` still filters it.
    let all: Vec<Device> = call("").await.expect(StatusCode::OK).json();
    assert_eq!(all.len(), 3);
    let active: Vec<Device> = call("?status=active").await.expect(StatusCode::OK).json();
    assert_eq!(
        active.iter().map(|d| &d.id).collect::<Vec<_>>(),
        [&laptop.id]
    );

    let page = |query: &str| {
        let q = format!("?page=1&{query}");
        let call = &call;
        async move {
            call(&q)
                .await
                .expect(StatusCode::OK)
                .json::<Paged<Device>>()
        }
    };
    let first = page("limit=2&sort=status").await;
    assert_eq!(
        (first.total, first.unfiltered, first.items.len()),
        (3, 3, 2)
    );
    // What needs a decision first.
    assert_eq!(first.items[0].id, box_.id);
    for (tag, n) in [("active", 1), ("pending", 1), ("disabled", 1)] {
        assert_eq!(first.counts.get(tag), Some(&n), "{tag}");
    }

    // The search finds a device by its owner's login.
    let bobs = page("q=BOB").await;
    assert_eq!(
        bobs.items.iter().map(|d| &d.id).collect::<Vec<_>>(),
        [&box_.id]
    );
    assert_eq!(bobs.unfiltered, 3);

    let disabled = page("status=disabled").await;
    assert_eq!(
        disabled.items.iter().map(|d| &d.id).collect::<Vec<_>>(),
        [&desk.id]
    );
    assert_eq!(disabled.counts.get("active"), Some(&1));

    // By owner name, then the list's own order within one owner.
    let by_owner = page("sort=member&dir=desc").await;
    assert_eq!(by_owner.items[0].id, box_.id);

    let by_name = page("sort=name").await;
    let names: Vec<&str> = by_name.items.iter().map(|d| d.name.as_str()).collect();
    assert_eq!(names, ["box", "desk", "laptop"]);

    call("?page=1&sort=fingerprint")
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn my_devices_page_is_the_callers_own_list() {
    use jafari_team_proto::Device;

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let (bob, _) = app.member("bob", Role::Member).await;
    // A session is bound to the first device it registers: one per device.
    for name in ["zeta", "alpha", "mid"] {
        app.register_device(&app.session_for(&alice_row.id).await, name)
            .await;
    }
    app.register_device(&app.session_for(&bob.id).await, "other")
        .await;
    let (desk, _) = app
        .register_device(&app.session_for(&alice_row.id).await, "desk")
        .await;
    app.call(post(&path(routes::ADMIN_DEVICE_DISABLE, &desk.id), &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);

    let all: Vec<Device> = app
        .call(get(routes::DEVICES).bearer(&alice.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(all.len(), 4);

    let page = |query: &str| {
        let token = alice.token.clone();
        let app = &app;
        let path = format!("{}?page=1&{query}", routes::DEVICES);
        async move {
            app.call(get(&path).bearer(&token))
                .await
                .expect(StatusCode::OK)
                .json::<Paged<Device>>()
        }
    };
    let p = page("limit=2&sort=name&dir=desc").await;
    assert_eq!((p.total, p.unfiltered, p.page), (4, 4, 1));
    let names: Vec<&str> = p.items.iter().map(|d| d.name.as_str()).collect();
    assert_eq!(names, ["zeta", "mid"]);
    assert_eq!(
        (p.counts.get("active"), p.counts.get("disabled")),
        (Some(&3), Some(&1))
    );

    let found = page("q=alp").await;
    assert_eq!(found.items.len(), 1);
    assert_eq!(found.items[0].name, "alpha");
    let disabled = page("status=disabled").await;
    assert_eq!(
        disabled.items.iter().map(|d| &d.id).collect::<Vec<_>>(),
        [&desk.id]
    );
    // Someone else's device is never in the list.
    assert_eq!(page("q=other").await.total, 0);
}

#[tokio::test]
async fn my_security_keys_page_sorts_and_counts() {
    use jafari_team_proto::webauthn::{WebauthnKey, routes as w};

    use crate::model::WebauthnCredRow;

    let (app, _) = App::new().await;
    let (row, alice) = app.member("alice", Role::Member).await;
    {
        let mut tx = app.state.store.begin().await.unwrap();
        let mut member = tx.member_get(&row.id).await.unwrap().unwrap();
        for (i, (name, used)) in [("Yubi", Some(500)), ("phone", None), ("Titan", Some(100))]
            .into_iter()
            .enumerate()
        {
            member.ext.webauthn.push(WebauthnCredRow {
                id: new_id(),
                credential_id: format!("cred-{i}"),
                name: name.into(),
                alg: -7,
                public_key: String::new(),
                sign_count: 0,
                user_verified: i != 1,
                created_at: 1_000 + i as i64,
                last_used_at: used,
            });
        }
        tx.member_update(&member).await.unwrap();
        tx.commit().await.unwrap();
    }

    let all: Vec<WebauthnKey> = app
        .call(get(w::MY_KEYS).bearer(&alice.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(all.len(), 3);

    let page = |query: &str| {
        let token = alice.token.clone();
        let app = &app;
        let path = format!("{}?page=1&{query}", w::MY_KEYS);
        async move {
            app.call(get(&path).bearer(&token))
                .await
                .expect(StatusCode::OK)
                .json::<Paged<WebauthnKey>>()
        }
    };
    let names = |p: &Paged<WebauthnKey>| p.items.iter().map(|k| k.name.clone()).collect::<Vec<_>>();
    assert_eq!(names(&page("sort=name").await), ["phone", "Titan", "Yubi"]);
    assert_eq!(
        names(&page("sort=added&dir=desc").await),
        ["Titan", "phone", "Yubi"]
    );
    // Never used: last in both directions.
    assert_eq!(names(&page("sort=used").await), ["Titan", "Yubi", "phone"]);
    assert_eq!(
        names(&page("sort=used&dir=desc").await),
        ["Yubi", "Titan", "phone"]
    );

    let p = page("q=es256+ti").await;
    assert_eq!((names(&p), p.unfiltered), (vec!["Titan".to_owned()], 3));
    assert_eq!(
        (p.counts.get("verified"), p.counts.get("never")),
        (Some(&2), Some(&1))
    );
}

#[tokio::test]
async fn access_request_pages_search_filter_sort_and_focus_one_request() {
    use jafari_team_proto::phase2::{
        AccessRequest, AccessRequestInput, AccessRequestStatus, routes as p2,
    };

    use super::control::{ask, decide, jit_policy};

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let (_, bob) = app.member("bob", Role::Member).await;
    let (carol_row, carol) = app.member("carol", Role::Member).await;
    // One pending request per access and member: three environments to ask for.
    let mut policy = jit_policy("on request", &[Role::Member], &[&carol_row.id]);
    policy.environments = vec![
        Environment::Production,
        Environment::Staging,
        Environment::Development,
    ];
    app.policy(&owner, &policy).await;
    // A display name the search can find (the login would match anyway).
    app.call(
        send(
            Method::PATCH,
            &path(routes::ADMIN_MEMBER, &alice_row.id),
            &json!({"displayName": "Alice Cooper", "role": null, "active": null}),
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);

    let mut ids = Vec::new();
    for (who, env, reason) in [
        (&alice, Environment::Production, "incident 1"),
        (&alice, Environment::Staging, "database outage"),
        (&alice, Environment::Development, "incident 3"),
        (&bob, Environment::Production, "deploy"),
    ] {
        let input = AccessRequestInput {
            environment: Some(env),
            ..ask(1800, reason)
        };
        let r: AccessRequest = app
            .call(post(p2::ACCESS_REQUESTS, &input).bearer(&who.token))
            .await
            .expect(StatusCode::OK)
            .json();
        ids.push(r.id);
    }
    decide(&app, &carol, &ids[0], true)
        .await
        .expect(StatusCode::OK);
    decide(&app, &owner, &ids[2], false)
        .await
        .expect(StatusCode::OK);

    // Unpaged: the whole list, `status` still filters it.
    let all: Vec<AccessRequest> = app
        .call(get(p2::ADMIN_ACCESS_REQUESTS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(all.len(), 4);
    let pending: Vec<AccessRequest> = app
        .call(get(&format!("{}?status=pending", p2::ADMIN_ACCESS_REQUESTS)).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(pending.len(), 2);

    let page = |route: &'static str, who: &Session, query: &str| {
        let token = who.token.clone();
        let app = &app;
        let path = format!("{route}?page=1&{query}");
        async move {
            app.call(get(&path).bearer(&token))
                .await
                .expect(StatusCode::OK)
                .json::<Paged<AccessRequest>>()
        }
    };
    let admin = |query: &str| page(p2::ADMIN_ACCESS_REQUESTS, &owner, query);

    let first = admin("limit=2&sort=member&dir=desc").await;
    assert_eq!(
        (first.total, first.unfiltered, first.items.len()),
        (4, 4, 2)
    );
    assert_eq!(first.items[0].member_login, "bob");
    let counts = |p: &Paged<AccessRequest>, tag: &str| p.counts.get(tag).copied().unwrap_or(0);
    assert_eq!(
        ["pending", "approved", "denied", "running"].map(|t| counts(&first, t)),
        [2, 1, 1, 1]
    );

    let p = admin("status=pending").await;
    assert_eq!((p.total, p.unfiltered), (2, 4));
    assert_eq!(admin("q=OUTAGE").await.items[0].id, ids[1]);
    // The comment and the decider are searched too.
    assert_eq!(admin("q=ops-1%20carol").await.items[0].id, ids[0]);
    // An administrator finds a requester by display name.
    assert_eq!(admin("q=cooper").await.total, 3);
    let one = admin(&format!("id={}", ids[3])).await;
    assert_eq!((one.total, one.items[0].id.as_str()), (1, ids[3].as_str()));
    let by_status = admin("sort=status").await;
    assert_eq!(by_status.items[0].status, AccessRequestStatus::Pending);

    // The member route: the scope is the list, the filters narrow it.
    let inbox = page(p2::ACCESS_REQUESTS, &carol, "scope=approve").await;
    assert_eq!((inbox.total, inbox.unfiltered), (2, 2));
    let found = page(p2::ACCESS_REQUESTS, &carol, "scope=approve&q=deploy").await;
    assert_eq!(found.items[0].id, ids[3]);
    // A named approver who is not an administrator searches no display names.
    let hidden = page(p2::ACCESS_REQUESTS, &carol, "scope=approve&q=cooper").await;
    assert_eq!(hidden.total, 0);
    let focused = page(
        p2::ACCESS_REQUESTS,
        &carol,
        &format!("scope=approve&id={}", ids[1]),
    )
    .await;
    assert_eq!((focused.total, focused.unfiltered), (1, 2));
    let granted = page(p2::ACCESS_REQUESTS, &carol, "scope=granted&sort=until").await;
    assert_eq!(
        (granted.total, granted.items[0].id.as_str()),
        (1, ids[0].as_str())
    );

    app.call(
        get(&format!("{}?page=1&sort=reason", p2::ADMIN_ACCESS_REQUESTS)).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::BAD_REQUEST);
}

// ───────── the audit log and gateway sessions: paged in the store ─────────

/// A GET of `route?query` that must answer 200, read as `T`.
async fn get_as<T: serde::de::DeserializeOwned>(
    app: &App,
    token: &str,
    route: &str,
    query: &str,
) -> T {
    app.call(get(&format!("{route}?{query}")).bearer(token))
        .await
        .expect(StatusCode::OK)
        .json()
}

/// Thirty records of two kinds over the space's own, then the numbered pages
/// and the cursor mode next to each other.
async fn check_audit_pages(app: &App) {
    use jafari_team_proto::{AuditRecord, Page};

    let owner = app.owner_session().await;
    let mut tx = app.state.store.begin().await.unwrap();
    for i in 0..30 {
        let kind = if i % 3 == 0 {
            "test.beta"
        } else {
            "test.alpha"
        };
        crate::audit::append(
            tx.as_mut(),
            app.state.now() + i,
            crate::audit::AuditDraft::server(kind),
        )
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
    let token = owner.token.as_str();
    let route = routes::ADMIN_AUDIT;

    // Without `page`: the cursor page, as before.
    let all: Page<AuditRecord> = get_as(app, token, route, "limit=500").await;
    let n = all.items.len() as u64;
    let newest = all.items[0].seq;
    assert!(n >= 30 && all.next.is_none());
    let cursor: Page<AuditRecord> = get_as(app, token, route, "limit=5").await;
    assert_eq!(cursor.items.len(), 5);
    assert_eq!(cursor.next, Some(cursor.items[4].seq.to_string()));

    let first: Paged<AuditRecord> = get_as(app, token, route, "page=1&limit=7").await;
    assert_eq!(
        (first.total, first.unfiltered, first.page, first.limit),
        (n, n, 1, 7)
    );
    let seqs: Vec<u64> = first.items.iter().map(|r| r.seq).collect();
    assert_eq!(seqs, (newest - 6..=newest).rev().collect::<Vec<_>>());
    assert!(first.counts.is_empty());
    let second: Paged<AuditRecord> = get_as(app, token, route, "page=2&limit=7").await;
    assert_eq!(second.items[0].seq, newest - 7);

    // Filters narrow `total`, not `unfiltered`; the prefix form of `kind` works too.
    let beta: Paged<AuditRecord> = get_as(app, token, route, "page=2&limit=4&kind=test.beta").await;
    assert_eq!((beta.total, beta.unfiltered, beta.items.len()), (10, n, 4));
    assert!(beta.items.iter().all(|r| r.kind == "test.beta"));
    let tests: Paged<AuditRecord> = get_as(app, token, route, "page=1&kind=test.*").await;
    assert_eq!(tests.total, 30);

    // Oldest first, with the time column or with `dir` alone.
    for query in [
        "page=1&limit=3&sort=at&dir=asc",
        "page=1&limit=3&dir=asc",
        "page=1&limit=3&sort=seq",
    ] {
        let asc: Paged<AuditRecord> = get_as(app, token, route, query).await;
        assert_eq!(
            asc.items.iter().map(|r| r.seq).collect::<Vec<_>>(),
            [1, 2, 3],
            "{query}"
        );
    }
    let desc: Paged<AuditRecord> =
        get_as(app, token, route, "page=1&limit=3&sort=at&dir=desc").await;
    assert_eq!(desc.items[0].seq, newest);

    // A cursor bounds the records and the totals: the page of a deep link.
    let focus: Paged<AuditRecord> = get_as(
        app,
        token,
        route,
        &format!("page=1&limit=3&cursor={}", newest - 4),
    )
    .await;
    assert_eq!(focus.items[0].seq, newest - 5);
    assert_eq!((focus.total, focus.unfiltered), (newest - 5, n));

    // Past the end: the last page.
    let last: Paged<AuditRecord> = get_as(app, token, route, "page=999&limit=10").await;
    assert_eq!(last.page as u64, n.div_ceil(10));
    assert_eq!(last.items.last().map(|r| r.seq), Some(1));

    app.call(get(&format!("{route}?page=1&sort=kind")).bearer(token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

fn gw_row(i: i64) -> crate::store::gateway::GwSessionRow {
    use jafari_team_proto::gateway::GatewaySessionStatus;
    crate::store::gateway::GwSessionRow {
        id: format!("s{i:02}"),
        gateway_id: "gw-x".into(),
        member_id: if i > 6 { "m-b" } else { "m-a" }.into(),
        member_login: if i > 6 { "bob" } else { "alice" }.into(),
        device_id: "d-1".into(),
        device_name: "laptop".into(),
        server_id: "srv-1".into(),
        server_name: "web-01".into(),
        environment: Environment::Production,
        os_user: "deploy".into(),
        client_address: "192.0.2.10".into(),
        user_cert_serial: i,
        user_key_id: format!("key-{i}"),
        session_cert_serial: i,
        started_at: 1_700_000_000 + i * 10,
        deadline: 1_700_100_000,
        ended_at: (i % 4 != 0).then_some(1_700_000_005 + i * 10),
        status: if i % 4 == 0 {
            GatewaySessionStatus::Live
        } else {
            GatewaySessionStatus::Ended
        },
        end_reason: String::new(),
        recorded: i % 2 == 0,
        record_input: false,
        chunks: 0,
        bytes: 0,
        chain: String::new(),
        sha256: String::new(),
        purged_at: None,
        terminate_requested: None,
        denied: 0,
    }
}

/// Twelve sessions (every 4th live, every 2nd recorded, the last six bob's):
/// the sessions and recordings lists, numbered and by cursor.
async fn check_session_pages(app: &App) {
    use jafari_team_proto::Page;
    use jafari_team_proto::gateway::{GatewaySession, routes as g};

    let owner = app.owner_session().await;
    let mut tx = app.state.store.begin().await.unwrap();
    for i in 1..=12 {
        tx.gw_session_put(&gw_row(i)).await.unwrap();
    }
    tx.commit().await.unwrap();
    let token = owner.token.as_str();
    let ids = |p: &Paged<GatewaySession>| p.items.iter().map(|s| s.id.clone()).collect::<Vec<_>>();

    let cursor: Page<GatewaySession> =
        get_as(app, token, g::ADMIN_GATEWAY_SESSIONS, "limit=5").await;
    assert_eq!(cursor.items.len(), 5);
    assert!(cursor.next.is_some());

    let first: Paged<GatewaySession> =
        get_as(app, token, g::ADMIN_GATEWAY_SESSIONS, "page=1&limit=5").await;
    assert_eq!((first.total, first.unfiltered, first.page), (12, 12, 1));
    assert_eq!(ids(&first), ["s12", "s11", "s10", "s09", "s08"]);
    assert_eq!(first.counts.get("live"), Some(&3));
    let third: Paged<GatewaySession> =
        get_as(app, token, g::ADMIN_GATEWAY_SESSIONS, "page=3&limit=5").await;
    assert_eq!(ids(&third), ["s02", "s01"]);

    let live: Paged<GatewaySession> =
        get_as(app, token, g::ADMIN_GATEWAY_SESSIONS, "page=1&status=live").await;
    assert_eq!((live.total, live.unfiltered), (3, 12));
    let bobs: Paged<GatewaySession> = get_as(
        app,
        token,
        g::ADMIN_GATEWAY_SESSIONS,
        "page=2&limit=4&memberId=m-b&recorded=true",
    )
    .await;
    assert_eq!((bobs.total, bobs.page), (3, 1));
    assert_eq!(ids(&bobs), ["s12", "s10", "s08"]);
    let oldest: Paged<GatewaySession> = get_as(
        app,
        token,
        g::ADMIN_GATEWAY_SESSIONS,
        "page=1&limit=3&sort=started&dir=asc",
    )
    .await;
    assert_eq!(ids(&oldest), ["s01", "s02", "s03"]);

    // Recordings: only recorded sessions, whatever `recorded` says.
    let rec: Paged<GatewaySession> = get_as(
        app,
        token,
        g::ADMIN_RECORDINGS,
        "page=2&limit=4&recorded=false",
    )
    .await;
    assert_eq!((rec.total, rec.unfiltered, rec.page), (6, 6, 2));
    assert_eq!(ids(&rec), ["s04", "s02"]);
    assert_eq!(rec.counts.get("live"), Some(&3));

    app.call(get(&format!("{}?page=1&sort=status", g::ADMIN_GATEWAY_SESSIONS)).bearer(token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn audit_pages_are_cut_by_the_store_and_the_cursor_mode_stays() {
    let (app, _) = App::new().await;
    check_audit_pages(&app).await;
}

#[tokio::test]
async fn session_and_recording_pages_are_cut_by_the_store() {
    let (app, _) = App::new().await;
    check_session_pages(&app).await;
}

/// The same over PostgreSQL (`JAFARI_TEAM_TEST_DATABASE_URL`, as tests/pg.rs):
/// the `LIMIT`/`OFFSET` and count queries; without the variable it passes.
#[tokio::test]
async fn pg_audit_and_session_pages() {
    use sqlx::Connection;

    let Ok(admin_url) = std::env::var("JAFARI_TEAM_TEST_DATABASE_URL") else {
        eprintln!("skipped: set JAFARI_TEAM_TEST_DATABASE_URL to run the PostgreSQL tests");
        return;
    };
    let name = format!("jts_test_{}", uuid::Uuid::new_v4().simple());
    let mut admin = sqlx::PgConnection::connect(&admin_url).await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE {name}")))
        .execute(&mut admin)
        .await
        .unwrap();
    let mut url = url::Url::parse(&admin_url).unwrap();
    url.set_path(&name);
    let store = crate::store::pg::PgStore::connect(url.as_str(), 5)
        .await
        .unwrap();
    store.migrate().await.unwrap();
    let app = App::over(
        Arc::new(store.clone()),
        test_config("https://team.acme.test", None),
    )
    .await;
    check_audit_pages(&app).await;
    check_session_pages(&app).await;
    drop(app);
    store.pool().close().await;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP DATABASE {name} WITH (FORCE)"
    )))
    .execute(&mut admin)
    .await
    .unwrap();
}

#[tokio::test]
async fn presence_page_searches_sorts_and_counts_distinct() {
    use jafari_team_proto::PresenceEntry;

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let web = app
        .server(
            &owner,
            &server_input("web-01", Environment::Production, &[]),
        )
        .await;
    let db = app
        .server(&owner, &server_input("db-01", Environment::Staging, &[]))
        .await;
    let (alice, _) = app.member("alice", Role::Member).await;
    let (bob, _) = app.member("bob", Role::Member).await;
    let now = app.state.now();
    let row = |member: &str, server: &str, user: &str, since: i64| crate::model::PresenceRow {
        member_id: member.to_owned(),
        device_id: format!("{member}-laptop"),
        server_id: server.to_owned(),
        os_user: user.to_owned(),
        since,
        last_heartbeat_at: now,
    };
    let mut tx = app.state.store.begin().await.unwrap();
    tx.presence_replace(
        &alice.id,
        &format!("{}-laptop", alice.id),
        &[
            row(&alice.id, &web.id, "deploy", now - 30),
            row(&alice.id, &db.id, "postgres", now - 10),
        ],
    )
    .await
    .unwrap();
    tx.presence_replace(
        &bob.id,
        &format!("{}-laptop", bob.id),
        &[row(&bob.id, &web.id, "deploy", now - 20)],
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = owner.token.as_str();

    let all: Vec<PresenceEntry> = get_as(&app, token, routes::ADMIN_PRESENCE, "").await;
    assert_eq!(all.len(), 3);

    let page: Paged<PresenceEntry> = get_as(
        &app,
        token,
        routes::ADMIN_PRESENCE,
        "page=1&limit=2&sort=since&dir=desc",
    )
    .await;
    assert_eq!((page.total, page.unfiltered, page.items.len()), (3, 3, 2));
    assert_eq!(page.items[0].os_user, "postgres");
    assert_eq!(page.counts.get("members"), Some(&2));
    assert_eq!(page.counts.get("servers"), Some(&2));
    assert_eq!(page.counts.get("devices"), Some(&2));

    let found: Paged<PresenceEntry> =
        get_as(&app, token, routes::ADMIN_PRESENCE, "page=1&q=DEPLOY%20bob").await;
    assert_eq!(found.total, 1);
    assert_eq!(found.items[0].member_login, "bob");
    let by_server: Paged<PresenceEntry> =
        get_as(&app, token, routes::ADMIN_PRESENCE, "page=1&sort=server").await;
    assert_eq!(by_server.items[0].server_name, "db-01");

    app.call(get(&format!("{}?page=1&sort=osUser", routes::ADMIN_PRESENCE)).bearer(token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn servers_page_filters_searches_by_group_and_counts_agents() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let group: jafari_team_proto::ServerGroup = app
        .call(
            post(
                routes::ADMIN_GROUPS,
                &json!({"name": "Billing", "principal": null}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let mut alpha = server_input("alpha", Environment::Testing, &[("root", &["env-test"])]);
    alpha.group_id = Some(group.id.clone());
    let alpha = app.server(&owner, &alpha).await;
    app.server(
        &owner,
        &server_input(
            "bravo",
            Environment::Production,
            &[("deploy", &["env-prod"])],
        ),
    )
    .await;
    app.server(
        &owner,
        &server_input(
            "charlie",
            Environment::Production,
            &[("deploy", &["env-prod"])],
        ),
    )
    .await;

    let all: Vec<TeamServer> = app
        .call(get(routes::ADMIN_SERVERS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(all.len(), 3);

    let page = async |query: &str| {
        app.call(get(&format!("{}?{query}", routes::ADMIN_SERVERS)).bearer(&owner.token))
            .await
            .expect(StatusCode::OK)
            .json::<Paged<TeamServer>>()
    };

    // No group sorts last in both directions; counts cover the whole list.
    let by_group = page("page=1&sort=access&dir=desc").await;
    assert_eq!(by_group.items[0].name, "alpha");
    assert_eq!(by_group.counts.get("production"), Some(&2));
    assert_eq!(by_group.counts.get("noAgent"), Some(&3));
    assert_eq!(by_group.counts.get("enrolled"), None);

    // The search finds a server by its group's name.
    let found = page("page=1&q=billing").await;
    assert_eq!((found.total, found.unfiltered), (1, 3));
    assert_eq!(found.items[0].id, alpha.id);

    let prod = page("page=1&environment=production&sort=name&dir=desc").await;
    let names: Vec<&str> = prod.items.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, ["charlie", "bravo"]);

    let one = page(&format!("page=1&id={}", alpha.id)).await;
    assert_eq!(one.total, 1);

    // Without an agent every server sorts last by agent health, in list order.
    let by_agent = page("page=1&sort=agent").await;
    assert_eq!(by_agent.total, 3);
}

#[tokio::test]
async fn groups_page_counts_servers_and_policies_per_group() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let mut groups = Vec::new();
    for name in ["Billing", "Ops"] {
        let group: jafari_team_proto::ServerGroup = app
            .call(
                post(
                    routes::ADMIN_GROUPS,
                    &json!({"name": name, "principal": null}),
                )
                .bearer(&owner.token),
            )
            .await
            .expect(StatusCode::OK)
            .json();
        groups.push(group);
    }
    let billing = &groups[0];
    let mut input = server_input("alpha", Environment::Testing, &[("root", &["env-test"])]);
    input.group_id = Some(billing.id.clone());
    app.server(&owner, &input).await;
    app.server(
        &owner,
        &server_input("bravo", Environment::Testing, &[("root", &["env-test"])]),
    )
    .await;
    let mut policy = policy_for_roles("billing", &[Role::Member], &[]);
    policy.group_ids = vec![billing.id.clone()];
    app.policy(&owner, &policy).await;
    app.policy(
        &owner,
        &policy_for_roles("testers", &[Role::Member], &[Environment::Testing]),
    )
    .await;

    // Without `page`: the bare groups, as before.
    let all: Vec<jafari_team_proto::ServerGroup> = app
        .call(get(routes::ADMIN_GROUPS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(all.len(), 2);

    let page = async |query: &str| {
        app.call(get(&format!("{}?{query}", routes::ADMIN_GROUPS)).bearer(&owner.token))
            .await
            .expect(StatusCode::OK)
            .json::<Paged<jafari_team_proto::listing::ServerGroupRow>>()
    };
    let by_servers = page("page=1&sort=servers&dir=desc").await;
    assert_eq!(by_servers.items[0].name, "Billing");
    assert_eq!(
        (by_servers.items[0].servers, by_servers.items[0].policies),
        (1, 1)
    );
    assert_eq!(
        (by_servers.items[1].servers, by_servers.items[1].policies),
        (0, 0)
    );
    let n = |tag: &str| by_servers.counts.get(tag).copied();
    assert_eq!(
        (
            n("servers"),
            n("grouped"),
            n("ungrouped"),
            n("policies"),
            n("policiesWithGroups")
        ),
        (Some(2), Some(1), Some(1), Some(2), Some(1))
    );

    let found = page("page=1&q=GRP-OPS").await;
    assert_eq!((found.total, found.unfiltered), (1, 2));
    assert_eq!(found.items[0].name, "Ops");

    app.call(get(&format!("{}?page=1&sort=id", routes::ADMIN_GROUPS)).bearer(&owner.token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn gateways_page_searches_sorts_and_counts_states() {
    use jafari_team_proto::gateway::{Gateway, routes as g};

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let mut created = Vec::new();
    for (name, address) in [
        ("gw-fra", "fra.acme.test:2222"),
        ("gw-ams", "ams.acme.test"),
    ] {
        let gateway: Gateway = app
            .call(
                post(
                    g::ADMIN_GATEWAYS,
                    &json!({"name": name, "address": address, "egressAddresses": ["10.0.5.10"]}),
                )
                .bearer(&owner.token),
            )
            .await
            .expect(StatusCode::OK)
            .json();
        created.push(gateway);
    }

    let all: Vec<Gateway> = app
        .call(get(g::ADMIN_GATEWAYS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(all.len(), 2);

    let page = async |query: &str| {
        app.call(get(&format!("{}?{query}", g::ADMIN_GATEWAYS)).bearer(&owner.token))
            .await
            .expect(StatusCode::OK)
            .json::<Paged<Gateway>>()
    };
    let by_name = page("page=1&sort=name").await;
    let names: Vec<&str> = by_name.items.iter().map(|g| g.name.as_str()).collect();
    assert_eq!(names, ["gw-ams", "gw-fra"]);
    // Never enrolled: both still to set up, none online or silent.
    assert_eq!(by_name.counts.get("setup"), Some(&2));
    assert_eq!(by_name.counts.get("online"), None);
    assert_eq!(by_name.counts.get("live"), Some(&0));

    let found = page("page=1&q=FRA.acme").await;
    assert_eq!((found.total, found.unfiltered), (1, 2));
    assert_eq!(found.items[0].name, "gw-fra");

    let one = page(&format!("page=1&id={}", created[1].id)).await;
    assert_eq!(one.items.len(), 1);
    assert_eq!(one.items[0].name, "gw-ams");

    for sort in ["state", "seen", "live"] {
        assert_eq!(page(&format!("page=1&sort={sort}&dir=desc")).await.total, 2);
    }
}

#[tokio::test]
async fn policies_page_filters_by_state_searches_names_and_counts_modes() {
    use jafari_team_proto::{Environment, Policy, PolicyInput};

    use super::control::jit_policy;

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (carol, _) = app.member("carol", Role::Member).await;
    let off = PolicyInput {
        enabled: false,
        ..policy_for_roles("Staging off", &[Role::Admin], &[Environment::Staging])
    };
    let mut named = policy_for_roles("Dev for carol", &[], &[Environment::Development]);
    named.subjects.member_ids = vec![carol.id.clone()];
    for input in [
        policy_for_roles("Prod admins", &[Role::Admin], &[Environment::Production]),
        jit_policy("Prod on request", &[Role::Member], &[]),
        off,
        named,
    ] {
        app.policy(&owner, &input).await;
    }
    let all: Vec<Policy> = app
        .call(get(routes::ADMIN_POLICIES).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let n = all.len() as u64;
    let enabled = all.iter().filter(|x| x.enabled).count() as u64;

    let page = |query: &str| {
        let req = get(&format!("{}?page=1&{query}", routes::ADMIN_POLICIES)).bearer(&owner.token);
        let app = &app;
        async move {
            app.call(req)
                .await
                .expect(StatusCode::OK)
                .json::<Paged<Policy>>()
        }
    };
    let names = |p: &Paged<Policy>| p.items.iter().map(|x| x.name.clone()).collect::<Vec<_>>();

    let first = page("sort=mode").await;
    assert_eq!((first.total, first.unfiltered), (n, n));
    assert_eq!(first.counts.get("enabled"), Some(&enabled));
    assert_eq!(first.counts.get("disabled"), Some(&(n - enabled)));
    assert_eq!(first.counts.get("onRequest"), Some(&1));
    assert_eq!(
        first.counts.get("standing").copied().unwrap_or(0) + 1,
        enabled
    );
    assert!(first.counts.get("production").copied().unwrap_or(0) >= 2);
    // Standing grants first, switched-off ones last.
    assert_eq!(
        names(&first).last().map(String::as_str),
        Some("Staging off")
    );

    assert_eq!(names(&page("state=disabled").await), ["Staging off"]);
    assert_eq!(names(&page("state=onRequest").await), ["Prod on request"]);
    assert!(page("state=enabled").await.items.iter().all(|x| x.enabled));
    // The search knows the logins and the environments a policy names.
    assert_eq!(names(&page("q=carol").await), ["Dev for carol"]);
    assert_eq!(names(&page("q=staging").await), ["Staging off"]);
    app.call(get(&format!("{}?page=1&sort=ttl", routes::ADMIN_POLICIES)).bearer(&owner.token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn revocations_page_labels_targets_filters_by_kind_and_counts() {
    use jafari_team_proto::{Revocation, RevocationKind, RevocationRequest};

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (dave, _) = app.member("dave", Role::Member).await;
    for (kind, target, reason) in [
        (RevocationKind::Certificate, "4242".to_owned(), "leaked key"),
        (RevocationKind::Member, dave.id.clone(), "left the company"),
        (RevocationKind::Certificate, "77".to_owned(), "test"),
    ] {
        let req = RevocationRequest {
            kind,
            target,
            reason: reason.into(),
        };
        app.call(post(routes::ADMIN_REVOCATIONS, &req).bearer(&owner.token))
            .await
            .expect(StatusCode::OK);
    }
    let all: Vec<Revocation> = app
        .call(get(routes::ADMIN_REVOCATIONS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(all.len(), 3);

    let page = |query: &str| {
        let req =
            get(&format!("{}?page=1&{query}", routes::ADMIN_REVOCATIONS)).bearer(&owner.token);
        let app = &app;
        async move {
            app.call(req)
                .await
                .expect(StatusCode::OK)
                .json::<Paged<Revocation>>()
        }
    };
    let targets =
        |p: &Paged<Revocation>| p.items.iter().map(|r| r.target.clone()).collect::<Vec<_>>();

    let p = page("sort=target").await;
    // `#4242`, `#77`, then the member's login: the label, not the raw id.
    assert_eq!(targets(&p), ["4242", "77", dave.id.as_str()]);
    assert_eq!(
        (
            p.counts.get("certificate"),
            p.counts.get("member"),
            p.counts.get("device")
        ),
        (Some(&2), Some(&1), None)
    );
    // The member's login finds the revocation stored under their id.
    assert_eq!(targets(&page("q=DAVE").await), [dave.id.as_str()]);
    assert_eq!(targets(&page("q=leaked").await), ["4242"]);
    let certs = page("kind=certificate&sort=at&dir=desc").await;
    assert_eq!((certs.total, certs.unfiltered), (2, 3));
    assert!(
        certs
            .items
            .iter()
            .all(|r| r.kind == RevocationKind::Certificate)
    );
}

#[tokio::test]
async fn break_glass_page_counts_states_by_the_server_clock() {
    use jafari_team_proto::phase2::{
        BreakGlassCertificate, BreakGlassInput, BreakGlassIssued, CommentRequest, routes as p2,
    };

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let mut ids = Vec::new();
    for (label, days) in [("short", 1), ("long", 30), ("gone", 30)] {
        let key = jafari_team_ca::generate_ed25519(label).unwrap();
        let input = BreakGlassInput {
            public_key: key.public_key().to_openssh().unwrap(),
            label: label.into(),
            ttl_days: Some(days),
            justification: format!("drill {label}"),
        };
        let issued: BreakGlassIssued = app
            .call(post(p2::ADMIN_BREAK_GLASS, &input).bearer(&owner.token))
            .await
            .expect(StatusCode::OK)
            .json();
        ids.push(issued.info.id);
    }
    app.call(
        post(
            &path(p2::ADMIN_BREAK_GLASS_REVOKE, &ids[2]),
            &CommentRequest {
                comment: "drill over".into(),
            },
        )
        .bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    app.state.clock.advance(2 * 86_400);
    // The session would not outlive two days either.
    let owner = app.owner_session().await;

    let page = |query: &str| {
        let req = get(&format!("{}?page=1&{query}", p2::ADMIN_BREAK_GLASS)).bearer(&owner.token);
        let app = &app;
        async move {
            app.call(req)
                .await
                .expect(StatusCode::OK)
                .json::<Paged<BreakGlassCertificate>>()
        }
    };
    let labels = |p: &Paged<BreakGlassCertificate>| {
        p.items.iter().map(|c| c.label.clone()).collect::<Vec<_>>()
    };
    let p = page("sort=label").await;
    assert_eq!(labels(&p), ["gone", "long", "short"]);
    assert_eq!(
        (
            p.counts.get("valid"),
            p.counts.get("expired"),
            p.counts.get("revoked"),
            p.counts.get("used"),
        ),
        (Some(&1), Some(&1), Some(&1), None)
    );
    assert_eq!(labels(&page("state=expired").await), ["short"]);
    // The search also covers the key fingerprint, which is random: a short word
    // like "lo" matched another key's fingerprint now and then (CI, 2026-12-11).
    assert_eq!(labels(&page("q=drill%20long").await), ["long"]);
}

#[tokio::test]
async fn ca_page_keeps_the_table_order_and_counts_states() {
    use jafari_team_proto::CaInfo;
    use jafari_team_proto::phase2::routes as p2;

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.call(post(p2::ADMIN_CA_ROTATE, &json!({"kind": "user"})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    let all: Vec<CaInfo> = app
        .call(get(routes::ADMIN_CAS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let n = all.len() as u64;

    let page: Paged<CaInfo> = app
        .call(get(&format!("{}?page=1", routes::ADMIN_CAS)).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let order: Vec<(&str, &str)> = page
        .items
        .iter()
        .map(|c| (c.kind.as_str(), c.state.as_str()))
        .collect();
    assert_eq!(
        order,
        [
            ("user", "signing"),
            ("user", "trust-only"),
            ("host", "signing")
        ]
    );
    assert_eq!(
        (
            page.counts.get("signing"),
            page.counts.get("trust-only"),
            page.counts.get("trusted"),
        ),
        (Some(&2), Some(&1), Some(&n))
    );
    let hosts: Paged<CaInfo> = app
        .call(get(&format!("{}?page=1&sort=kind&dir=desc", routes::ADMIN_CAS)).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(hosts.items[0].kind, "host");
}
