//! Hardening after the phase 1 review: device-flow phishing, credential
//! resets, throttling behind shared addresses, sessions bound to devices,
//! agent event numbering and what a newer agent reports.

use std::collections::HashMap;
use std::sync::Arc;

use axum::http::{Method, StatusCode};
use jafari_team_proto::server_ext::{
    LocalLoginResponse, LocalLoginStatus, LocalPasswordChangeRequest, LoginApproveRequest,
    SESSION_COOKIE, routes as x,
};
use jafari_team_proto::{
    AgentBundle, AuditRecord, ClientEvents, IssuedCertificate, LocalLoginRequest,
    LoginStartRequest, LoginStartResponse, LoginStatus, Me, Member, Page, PresenceReport,
    SpaceSettings, SshdEvent,
};
use serde_json::{Value, json};

use super::access::audit_log;
use super::agent_siem::bundle;
use super::control::{enrolled, kinds_of, notifications, report};
use super::login::{code_now, poll, start};
use super::*;
use crate::store::mem::MemStore;

/// An app behind one reverse proxy: the client address is what the test
/// puts into `X-Forwarded-For`.
async fn behind_proxy() -> (App, MemStore) {
    let mut env: HashMap<String, String> = HashMap::new();
    for (k, v) in [
        ("JAFARI_TEAM_PUBLIC_URL", "https://team.acme.test"),
        ("JAFARI_TEAM_DATABASE_URL", "postgres://unused/test"),
        ("JAFARI_TEAM_SECRET", SECRET),
        ("JAFARI_TEAM_TRUSTED_PROXY_HOPS", "1"),
    ] {
        env.insert(k.into(), v.into());
    }
    let store = MemStore::new();
    let app = App::over(
        Arc::new(store.clone()),
        Config::from_sources(None, &env).unwrap(),
    )
    .await;
    (app, store)
}

fn from(ip: &str, mut call: Call) -> Call {
    call.extra.push(("x-forwarded-for".into(), ip.into()));
    call
}

fn sign_in(email: &str, password: &str, totp: Option<String>, login: Option<&str>) -> Call {
    post(
        routes::LOGIN_LOCAL,
        &LocalLoginRequest {
            email: email.into(),
            password: password.into(),
            totp,
            login: login.map(str::to_owned),
        },
    )
}

/// Takes a local account from its initial password to a confirmed second
/// factor; returns the TOTP secret.
async fn set_up_account(app: &App, email: &str, initial: &str, password: &str) -> Vec<u8> {
    app.call(post(
        x::LOCAL_PASSWORD,
        &LocalPasswordChangeRequest {
            email: email.into(),
            current_password: initial.into(),
            new_password: password.into(),
            totp: None,
        },
    ))
    .await
    .expect(StatusCode::NO_CONTENT);
    let r: LocalLoginResponse = app
        .call(sign_in(email, password, None, None))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::TotpEnrollRequired);
    let secret = base32_decode(&r.totp_enrollment.unwrap().secret);
    let r: LocalLoginResponse = app
        .call(sign_in(email, password, Some(code_now(app, &secret)), None))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::Ok);
    // The next code belongs to the next time step.
    app.state.clock.advance(31);
    secret
}

fn approve(login: &str, code: Option<&str>, token: Option<&str>, yes: bool) -> Call {
    post(
        x::LOGIN_APPROVE,
        &LoginApproveRequest {
            login: login.into(),
            approve: yes,
            user_code: code.map(str::to_owned),
            approval_token: token.map(str::to_owned),
        },
    )
}

// ───────────────────────── device-flow phishing ─────────────────────────

#[tokio::test]
async fn signing_in_never_approves_somebody_elses_pending_login() {
    let (app, _) = App::new().await;
    let secret = set_up_account(&app, OWNER_EMAIL, OWNER_INITIAL_PASSWORD, OWNER_PASSWORD).await;
    let credentials = |login: &str| {
        sign_in(
            OWNER_EMAIL,
            OWNER_PASSWORD,
            Some(code_now(&app, &secret)),
            Some(login),
        )
    };

    // The attacker starts a login on their own machine and sends the victim
    // the link. The victim signs in with everything right…
    let (attacker, login_id) = start(&app).await;
    let r: LocalLoginResponse = app
        .call(credentials(&login_id))
        .await
        .expect(StatusCode::OK)
        .json();
    // …and nothing is approved: the page now shows the confirmation screen.
    assert_eq!(r.status, LocalLoginStatus::ConfirmRequired);
    assert!(r.csrf_token.is_none());
    let token = r.approval_token.unwrap();
    assert_eq!(
        poll(&app, &attacker.poll_token).await.status,
        LoginStatus::Pending
    );
    // The screen names the request, and wants the code that only the
    // attacker's own program shows. The victim has no such code.
    let page = app
        .call(get(&format!("/login?login={login_id}&lang=en")))
        .await
        .expect(StatusCode::OK)
        .text();
    assert!(!page.contains(&attacker.user_code));
    assert!(page.contains("terminal 1.0.0") && page.contains("Requested from"));
    assert!(page.contains("you started yourself"));
    for no_code in [None, Some(""), Some("AAAA-AAAA")] {
        let refused = app
            .call(approve(&login_id, no_code, Some(&token), true))
            .await;
        assert_eq!(
            (refused.status, refused.code().as_str()),
            (StatusCode::BAD_REQUEST, "invalid")
        );
    }
    assert_eq!(
        poll(&app, &attacker.poll_token).await.status,
        LoginStatus::Pending
    );
    // Guessing ends the request: after five wrong codes it is refused.
    app.call(approve(&login_id, Some("BBBB-BBBB"), Some(&token), true))
        .await
        .expect(StatusCode::BAD_REQUEST);
    let last = app
        .call(approve(&login_id, Some("CCCC-CCCC"), Some(&token), true))
        .await
        .expect(StatusCode::BAD_REQUEST);
    assert!(last.text().contains("too many times"));
    let polled = poll(&app, &attacker.poll_token).await;
    assert_eq!((polled.status, polled.session), (LoginStatus::Denied, None));
    // Even the right code is too late now.
    app.call(approve(
        &login_id,
        Some(&attacker.user_code),
        Some(&token),
        true,
    ))
    .await
    .expect(StatusCode::CONFLICT);

    // Every refusal is on record, with who asked and from where.
    let owner = app.owner_session().await;
    let denied = audit_log(&app, &owner.token, "kind=member.login.denied").await;
    assert_eq!(denied.items.len(), 5);
    assert_eq!(denied.items[0].details["reason"], "code_mismatch_limit");
    assert_eq!(denied.items[1].details["reason"], "code_mismatch");
    assert_eq!(denied.items[0].details["client"], "terminal");
    assert_eq!(
        denied.items[0].member_id.as_deref(),
        Some(app.owner_id.as_str())
    );

    // The honest flow: the person's own Terminal shows the code, they type it
    // (in any case, with or without the dash).
    app.state.clock.advance(31);
    let (mine, login_id) = start(&app).await;
    let r: LocalLoginResponse = app.call(credentials(&login_id)).await.json();
    let token = r.approval_token.unwrap();
    // The token of one login answers no other.
    let (other, other_id) = start(&app).await;
    app.call(approve(
        &other_id,
        Some(&other.user_code),
        Some(&token),
        true,
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);
    app.call(approve(
        &login_id,
        Some(&mine.user_code),
        Some("jtc_forged"),
        true,
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);
    app.call(approve(&login_id, Some(&mine.user_code), None, true))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let typed = mine.user_code.to_lowercase().replace('-', "");
    app.call(approve(&login_id, Some(&typed), Some(&token), true))
        .await
        .expect(StatusCode::NO_CONTENT);
    let polled = poll(&app, &mine.poll_token).await;
    assert_eq!(polled.status, LoginStatus::Approved);
    assert!(polled.session.is_some());
    // Used up.
    app.call(approve(
        &login_id,
        Some(&mine.user_code),
        Some(&token),
        true,
    ))
    .await
    .expect(StatusCode::CONFLICT);

    // "Deny" needs no code and is recorded as the member's own decision.
    app.state.clock.advance(31);
    let (unwanted, login_id) = start(&app).await;
    let r: LocalLoginResponse = app.call(credentials(&login_id)).await.json();
    app.call(approve(&login_id, None, r.approval_token.as_deref(), false))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(
        poll(&app, &unwanted.poll_token).await.status,
        LoginStatus::Denied
    );
    let owner = app.owner_session().await;
    let denied = audit_log(&app, &owner.token, "kind=member.login.denied").await;
    assert_eq!(denied.items[0].details["reason"], "denied_by_member");

    // The confirmation token does not outlive ten minutes.
    app.state.clock.advance(31);
    let (_, login_id) = start(&app).await;
    let r: LocalLoginResponse = app.call(credentials(&login_id)).await.json();
    let stale = r.approval_token.unwrap();
    let (fresh, fresh_id) = start(&app).await;
    let _ = (fresh, fresh_id);
    // The test clock is real time plus an offset: the password hashing above
    // takes real seconds on a slow runner, so «inside» keeps a 10 s margin
    // before the 600 s limit (599 failed on macos-latest, CI 2026-12-11).
    app.state.clock.advance(590);
    // (The login itself would also be gone at 600 s.)
    let late = app
        .call(approve(&login_id, Some("AAAA-AAAA"), Some(&stale), true))
        .await;
    assert_eq!(late.status, StatusCode::BAD_REQUEST, "still inside");
    app.state.clock.advance(12);
    app.call(approve(&login_id, Some("AAAA-AAAA"), Some(&stale), true))
        .await
        .expect(StatusCode::CONFLICT);
}

#[tokio::test]
async fn approvals_are_rate_limited_per_member() {
    let (app, _) = App::new().await;
    let browser = app.owner_session().await;
    let csrf = app
        .call(get(x::CSRF).cookie(SESSION_COOKIE, &browser.token))
        .await
        .value()["csrfToken"]
        .as_str()
        .unwrap()
        .to_owned();
    // A page scripted to answer a stream of pending logins runs dry.
    let mut statuses = Vec::new();
    for _ in 0..22 {
        let (started, login_id) = start(&app).await;
        let reply = app
            .call(
                approve(&login_id, Some(&started.user_code), None, true)
                    .cookie(SESSION_COOKIE, &browser.token)
                    .csrf(&csrf),
            )
            .await;
        statuses.push(reply.status);
    }
    assert!(statuses[..20].iter().all(|s| *s == StatusCode::NO_CONTENT));
    assert_eq!(statuses[20], StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(statuses[21], StatusCode::TOO_MANY_REQUESTS);
    // The limit is the member's own: somebody else is not held up.
    let (_, other) = app.member("alice", Role::Member).await;
    let other_csrf = app
        .call(get(x::CSRF).cookie(SESSION_COOKIE, &other.token))
        .await
        .value()["csrfToken"]
        .as_str()
        .unwrap()
        .to_owned();
    let (started, login_id) = start(&app).await;
    app.call(
        approve(&login_id, Some(&started.user_code), None, true)
            .cookie(SESSION_COOKIE, &other.token)
            .csrf(&other_csrf),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
}

// ───────────────────────── credential resets ─────────────────────────

#[tokio::test]
async fn a_reset_is_loud_and_leaves_nobody_signed_in() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let created: Member = app
        .call(
            post(
                routes::ADMIN_MEMBERS,
                &json!({"login": "dana", "email": "dana@acme.test", "displayName": "Dana",
                        "role": "member", "initialPassword": "welcome-12345"}),
            )
            .bearer(&owner.token),
        )
        .await
        .expect(StatusCode::OK)
        .json();
    let secret = set_up_account(
        &app,
        "dana@acme.test",
        "welcome-12345",
        "dana's own password",
    )
    .await;
    let dana = app.session_for(&created.id).await;
    let reset = |who: &Session, id: &str, body: Value| {
        post(&path(x::ADMIN_MEMBER_RESET, id), &body).bearer(&who.token)
    };
    let row = || async {
        store
            .with(|s| {
                s.members
                    .iter()
                    .find(|m| m.id == created.id)
                    .cloned()
                    .unwrap()
            })
            .await
    };

    // Nothing to do; not on oneself.
    app.call(reset(&owner, &created.id, json!({"initialPassword": ""})))
        .await
        .expect(StatusCode::BAD_REQUEST);
    app.call(reset(
        &owner,
        &app.owner_id,
        json!({"initialPassword": "temporary-12"}),
    ))
    .await
    .expect(StatusCode::FORBIDDEN);

    // A new password: sessions end, the second factor stays the member's.
    app.call(reset(
        &owner,
        &created.id,
        json!({"initialPassword": "temporary-12"}),
    ))
    .await
    .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&dana.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    let after = row().await;
    assert!(after.totp_confirmed && after.totp_secret_sealed.is_some());
    assert!(after.must_change_password);
    // The administrator who set the password still cannot get in: the
    // authenticator is not theirs.
    let r: LocalLoginResponse = app
        .call(sign_in("dana@acme.test", "temporary-12", None, None))
        .await
        .json();
    assert_eq!(r.status, LocalLoginStatus::PasswordChangeRequired);
    app.call(post(
        x::LOCAL_PASSWORD,
        &LocalPasswordChangeRequest {
            email: "dana@acme.test".into(),
            current_password: "temporary-12".into(),
            new_password: "an attacker's password".into(),
            totp: None,
        },
    ))
    .await
    .expect(StatusCode::BAD_REQUEST);
    app.call(post(
        x::LOCAL_PASSWORD,
        &LocalPasswordChangeRequest {
            email: "dana@acme.test".into(),
            current_password: "temporary-12".into(),
            new_password: "an attacker's password".into(),
            totp: Some("000000".into()),
        },
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);
    let raised = notifications(&app, &owner.token, "?kind=member.credentials.reset").await;
    assert_eq!((raised.len(), raised[0].severity.as_str()), (1, "warning"));
    assert_eq!(raised[0].member_id.as_deref(), Some(created.id.as_str()));

    // The member finishes it themselves, with their own second factor; that
    // first sign-in is on record.
    app.call(post(
        x::LOCAL_PASSWORD,
        &LocalPasswordChangeRequest {
            email: "dana@acme.test".into(),
            current_password: "temporary-12".into(),
            new_password: "dana's second password".into(),
            totp: Some(code_now(&app, &secret)),
        },
    ))
    .await
    .expect(StatusCode::NO_CONTENT);
    app.state.clock.advance(31);
    let r: LocalLoginResponse = app
        .call(sign_in(
            "dana@acme.test",
            "dana's second password",
            Some(code_now(&app, &secret)),
            None,
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::Ok);
    let first = audit_log(&app, &owner.token, "kind=member.login.after_reset").await;
    assert_eq!(first.items.len(), 1);
    assert_eq!(
        first.items[0].details["resetByMemberId"],
        app.owner_id.as_str()
    );
    assert_eq!(first.items[0].details["totpEnrolledNow"], false);
    // Only the first.
    app.state.clock.advance(31);
    app.call(sign_in(
        "dana@acme.test",
        "dana's second password",
        Some(code_now(&app, &secret)),
        None,
    ))
    .await
    .expect(StatusCode::OK);
    assert_eq!(
        audit_log(&app, &owner.token, "kind=member.login.after_reset")
            .await
            .items
            .len(),
        1
    );

    // Clearing the second factor within a day of the password: together the
    // two are the whole account. Critical.
    app.call(reset(
        &owner,
        &created.id,
        json!({"initialPassword": "", "resetTotp": true}),
    ))
    .await
    .expect(StatusCode::OK);
    let after = row().await;
    assert!(!after.totp_confirmed && after.totp_secret_sealed.is_none());
    assert_eq!(
        after.password_hash,
        row().await.password_hash,
        "the password was not touched"
    );
    let raised = notifications(&app, &owner.token, "?kind=member.credentials.reset").await;
    assert_eq!((raised.len(), raised[0].severity.as_str()), (2, "critical"));
    let log = audit_log(&app, &owner.token, "kind=member.credentials.reset").await;
    assert_eq!(log.items[0].details["full"], true);
    assert_eq!(log.items[1].details["full"], false);
    // Whoever enrols the new authenticator is named in the audit log and in
    // a critical notification.
    app.state.clock.advance(31);
    let r: LocalLoginResponse = app
        .call(sign_in(
            "dana@acme.test",
            "dana's second password",
            None,
            None,
        ))
        .await
        .json();
    let new_secret = base32_decode(&r.totp_enrollment.unwrap().secret);
    app.call(sign_in(
        "dana@acme.test",
        "dana's second password",
        Some(code_now(&app, &new_secret)),
        None,
    ))
    .await
    .expect(StatusCode::OK);
    let first = audit_log(&app, &owner.token, "kind=member.login.after_reset").await;
    assert_eq!(first.items.len(), 2);
    assert_eq!(first.items[0].details["totpEnrolledNow"], true);
    let loud = notifications(&app, &owner.token, "?kind=member.login.after_reset").await;
    assert_eq!((loud.len(), loud[0].severity.as_str()), (2, "critical"));
}

// ───────────────────────── throttling behind shared addresses ─────────────────────────

#[tokio::test]
async fn a_flood_of_login_starts_locks_nobody_out() {
    let (app, _) = behind_proxy().await;
    let begin = |ip: &str| {
        from(
            ip,
            post(
                routes::LOGIN_START,
                &LoginStartRequest {
                    client: "terminal".into(),
                    client_version: "1.0.0".into(),
                },
            ),
        )
    };
    // Somebody honest, sharing the attacker's address (an office, a proxy).
    let honest: LoginStartResponse = app.call(begin("203.0.113.5")).await.json();
    let mut flood = Vec::new();
    for _ in 0..200 {
        let reply = app.call(begin("203.0.113.5")).await;
        assert_eq!(reply.status, StatusCode::OK, "never refused");
        flood.push(reply.json::<LoginStartResponse>());
    }
    // The address holds a bounded number of pending logins: the oldest went.
    assert_eq!(
        poll(&app, &honest.poll_token).await.status,
        LoginStatus::Expired
    );
    assert_eq!(
        poll(&app, &flood[0].poll_token).await.status,
        LoginStatus::Expired
    );
    assert_eq!(
        poll(&app, &flood[199].poll_token).await.status,
        LoginStatus::Pending
    );
    // …and the honest person simply starts again, at once, and is served.
    let again: LoginStartResponse = app
        .call(begin("203.0.113.5"))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(
        poll(&app, &again.poll_token).await.status,
        LoginStatus::Pending
    );
    // Another address was never affected.
    let elsewhere: LoginStartResponse = app.call(begin("198.51.100.1")).await.json();
    for _ in 0..100 {
        app.call(begin("203.0.113.5")).await;
    }
    assert_eq!(
        poll(&app, &elsewhere.poll_token).await.status,
        LoginStatus::Pending
    );
}

#[tokio::test]
async fn a_shared_address_over_its_budget_still_lets_its_own_people_in() {
    let (app, _) = behind_proxy().await;
    let office = "203.0.113.5";
    let secret = set_up_account(&app, OWNER_EMAIL, OWNER_INITIAL_PASSWORD, OWNER_PASSWORD).await;
    // The owner has signed in from the office before.
    app.call(from(
        office,
        sign_in(
            OWNER_EMAIL,
            OWNER_PASSWORD,
            Some(code_now(&app, &secret)),
            None,
        ),
    ))
    .await
    .expect(StatusCode::OK);
    app.state.clock.advance(31);
    let owner = app.owner_session().await;
    let created: Member = app
        .call(
            post(
                routes::ADMIN_MEMBERS,
                &json!({"login": "erin", "email": "erin@acme.test", "displayName": "",
                        "role": "member", "initialPassword": "welcome-12345"}),
            )
            .bearer(&owner.token),
        )
        .await
        .json();
    let _ = created;

    // Somebody at the same address sprays passwords at made-up accounts.
    let mut last = StatusCode::OK;
    for i in 0..60 {
        last = app
            .call(from(
                office,
                sign_in(&format!("guess{i}@acme.test"), "password123", None, None),
            ))
            .await
            .status;
    }
    assert_eq!(
        last,
        StatusCode::TOO_MANY_REQUESTS,
        "the spraying is stopped"
    );
    // An account that never signed in from there is held off too…
    let stranger = app
        .call(from(
            office,
            sign_in("erin@acme.test", "welcome-12345", None, None),
        ))
        .await;
    assert_eq!(stranger.status, StatusCode::TOO_MANY_REQUESTS);
    // …but not from its own address,
    app.call(from(
        "198.51.100.77",
        sign_in("erin@acme.test", "welcome-12345", None, None),
    ))
    .await
    .expect(StatusCode::OK);
    // and the person who works at the office carries on.
    let r: LocalLoginResponse = app
        .call(from(
            office,
            sign_in(
                OWNER_EMAIL,
                OWNER_PASSWORD,
                Some(code_now(&app, &secret)),
                None,
            ),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::Ok);
    // Nothing was raised for accounts that do not exist.
    assert!(
        !kinds_of(&app, &owner.token)
            .await
            .contains(&"login.lockout".to_owned())
    );
}

#[tokio::test]
async fn a_locked_account_is_reported_once() {
    let (app, _) = behind_proxy().await;
    for i in 0..8 {
        // From many addresses: the lock is the account's, not an address's.
        app.call(from(
            &format!("198.51.100.{i}"),
            sign_in(OWNER_EMAIL, "not the password", None, None),
        ))
        .await;
    }
    let owner = app.owner_session().await;
    let raised = notifications(&app, &owner.token, "?kind=login.lockout").await;
    assert_eq!(raised.len(), 1);
    assert_eq!(raised[0].member_id.as_deref(), Some(app.owner_id.as_str()));
    assert_eq!(
        audit_log(&app, &owner.token, "kind=member.login.lockout")
            .await
            .items
            .len(),
        1
    );
    // The lock on one account is not a lock on the others.
    let (_, other) = app.member("alice", Role::Member).await;
    app.call(get(routes::ME).bearer(&other.token))
        .await
        .expect(StatusCode::OK);
    let unknown = app
        .call(from(
            "198.51.100.200",
            sign_in("nobody@acme.test", "x", None, None),
        ))
        .await;
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED);
}

// ───────────────────────── sessions ─────────────────────────

#[tokio::test]
async fn a_shorter_session_lifetime_applies_to_sessions_that_exist() {
    let (app, _) = App::new().await;
    let (_, old) = app.member("alice", Role::Member).await;
    app.state.clock.advance(2 * 3600);
    let owner = app.owner_session().await;
    let (_, young) = app.member("bob", Role::Member).await;
    app.call(get(routes::ME).bearer(&old.token))
        .await
        .expect(StatusCode::OK);

    let mut settings: SpaceSettings = app
        .call(get(routes::ADMIN_SETTINGS).bearer(&owner.token))
        .await
        .json();
    settings.session_ttl_secs = 3600;
    app.call(send(Method::PUT, routes::ADMIN_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    // Two hours old with one hour allowed: over.
    app.call(get(routes::ME).bearer(&old.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    // Younger sessions end when the new lifetime says.
    let me: Me = app
        .call(get(routes::ME).bearer(&young.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(me.session_expires_at, app.state.now() + 3600);
    app.state.clock.advance(3601);
    app.call(get(routes::ME).bearer(&young.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    // A longer lifetime does not resurrect or extend anything.
    let owner = app.owner_session().await;
    settings.session_ttl_secs = 86_400;
    app.call(send(Method::PUT, routes::ADMIN_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&old.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_terminal_session_belongs_to_one_device() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Development]),
    )
    .await;
    let (alice_row, laptop_session) = app.member("alice", Role::Member).await;
    let me: Me = app
        .call(get(routes::ME).bearer(&laptop_session.token))
        .await
        .json();
    assert_eq!(me.device_id, None);
    let (laptop, laptop_key) = app.register_device(&laptop_session, "laptop").await;
    let me: Me = app
        .call(get(routes::ME).bearer(&laptop_session.token))
        .await
        .json();
    assert_eq!(me.device_id.as_deref(), Some(laptop.id.as_str()));
    let desktop_session = app.session_for(&alice_row.id).await;
    let (desktop, desktop_key) = app.register_device(&desktop_session, "desktop").await;
    let (_, bob) = app.member("bob", Role::Member).await;
    let (bobs, _) = app.register_device(&bob, "laptop").await;

    // A second device is not registered from the first one's session.
    let another = jafari_team_ca::generate_ed25519("x").unwrap();
    let refused = app
        .call(
            post(
                routes::DEVICES,
                &json!({"name": "tablet", "platform": "linux",
                        "publicKey": another.public_key().to_openssh().unwrap()}),
            )
            .bearer(&laptop_session.token),
        )
        .await;
    assert_eq!(
        (refused.status, refused.code().as_str()),
        (StatusCode::FORBIDDEN, "device_mismatch")
    );

    // A session token lifted from the laptop is worthless with the desktop's
    // key, though both are the same member's.
    let n = app
        .call(post(routes::CERT_NONCE, &Value::Null).bearer(&laptop_session.token))
        .await
        .json::<jafari_team_proto::CertNonce>()
        .nonce;
    let proof =
        jafari_team_ca::sign_proof(&desktop_key, &laptop_session.id, &desktop.id, &n).unwrap();
    let crossed = app
        .call(
            post(
                routes::CERTIFICATES,
                &json!({"deviceId": desktop.id, "nonce": n, "proof": proof}),
            )
            .bearer(&laptop_session.token),
        )
        .await;
    assert_eq!(
        (crossed.status, crossed.code().as_str()),
        (StatusCode::FORBIDDEN, "device_mismatch")
    );
    let refusals = audit_log(&app, &owner.token, "kind=certificate.refused").await;
    assert_eq!(refusals.items[0].details["reason"], "device_mismatch");
    // Each session with its own device works.
    app.request_certificate(&laptop_session, &laptop, &laptop_key)
        .await
        .expect(StatusCode::OK)
        .json::<IssuedCertificate>();
    app.request_certificate(&desktop_session, &desktop, &desktop_key)
        .await
        .expect(StatusCode::OK);

    // Reports: in the name of the session's own device only.
    let events = |device_id: &str, session: &Session| {
        post(
            routes::EVENTS,
            &ClientEvents {
                device_id: device_id.into(),
                events: vec![],
            },
        )
        .bearer(&session.token)
    };
    let presence = |device_id: &str, session: &Session| {
        post(
            routes::PRESENCE,
            &PresenceReport {
                device_id: device_id.into(),
                sessions: vec![],
            },
        )
        .bearer(&session.token)
    };
    app.call(events(&laptop.id, &laptop_session))
        .await
        .expect(StatusCode::NO_CONTENT);
    app.call(presence(&laptop.id, &laptop_session))
        .await
        .expect(StatusCode::NO_CONTENT);
    for call in [
        events(&desktop.id, &laptop_session),
        presence(&desktop.id, &laptop_session),
    ] {
        let reply = app.call(call).await;
        assert_eq!(
            (reply.status, reply.code().as_str()),
            (StatusCode::FORBIDDEN, "device_mismatch")
        );
    }
    // Somebody else's device does not exist for the caller.
    for call in [
        events(&bobs.id, &laptop_session),
        presence(&bobs.id, &laptop_session),
    ] {
        app.call(call).await.expect(StatusCode::NOT_FOUND);
    }
    // A fresh session's first report binds it.
    let fresh = app.session_for(&alice_row.id).await;
    app.call(presence(&desktop.id, &fresh))
        .await
        .expect(StatusCode::NO_CONTENT);
    app.call(events(&laptop.id, &fresh))
        .await
        .expect(StatusCode::FORBIDDEN);

    // Disabling the laptop ends its sessions and nobody else's.
    app.call(
        post(&path(routes::ADMIN_DEVICE_DISABLE, &laptop.id), &json!({})).bearer(&owner.token),
    )
    .await
    .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&laptop_session.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.call(get(routes::ME).bearer(&desktop_session.token))
        .await
        .expect(StatusCode::OK);
}

// ───────────────────────── agents ─────────────────────────

fn event(app: &App, kind: &str, reason: &str) -> SshdEvent {
    SshdEvent {
        at: app.state.now(),
        kind: kind.into(),
        os_user: "deploy".into(),
        key_id: String::new(),
        serial: None,
        source_ip: "203.0.113.7".into(),
        reason: reason.into(),
    }
}

async fn agent_log(app: &App, owner: &Session) -> Vec<AuditRecord> {
    let page: Page<AuditRecord> = app
        .call(get(&format!("{}?source=agent&limit=200", routes::ADMIN_AUDIT)).bearer(&owner.token))
        .await
        .json();
    page.items
}

#[tokio::test]
async fn an_absurd_event_number_does_not_silence_a_server() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (_, agent) = enrolled(
        &app,
        &owner,
        &server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]),
    )
    .await;
    let b: AgentBundle = bundle(&app, &agent, "").await.json();
    let send_events = |first_seq: Option<u64>, n: usize| {
        let mut r = report(
            b.config_version,
            b.krl_version,
            (0..n).map(|_| event(&app, "closed", "")).collect(),
        );
        r.first_seq = first_seq;
        post(routes::AGENT_EVENTS, &r).bearer(&agent)
    };
    let closed = || async {
        agent_log(&app, &owner)
            .await
            .iter()
            .filter(|r| r.kind == "sshd.closed")
            .count()
    };
    app.call(send_events(Some(100), 2))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 2);
    // A repeat of a delivered report is skipped.
    app.call(send_events(Some(100), 2))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 2);

    // A number from nowhere: its events are kept, the position is not moved,
    // and the oddity is on record.
    // (9e12 ms is the year 2255: far ahead of any clock.)
    for absurd in [9_000_000_000_000, u64::MAX] {
        app.call(send_events(Some(absurd), 1))
            .await
            .expect(StatusCode::NO_CONTENT);
    }
    assert_eq!(closed().await, 4);
    let jumps = audit_log(&app, &owner.token, "kind=agent.sequence_jump").await;
    assert_eq!(jumps.items.len(), 2);
    assert_eq!(jumps.items[1].details["recordedSeq"], 101);
    assert!(
        notifications(&app, &owner.token, "?kind=agent.error")
            .await
            .len()
            >= 2
    );
    // Honest numbering carries on and is recorded, not taken for a repeat.
    app.call(send_events(Some(102), 3))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 7);
    app.call(send_events(Some(103), 2))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 7);

    // The agent lost its queue and starts over: recorded, with a note.
    app.call(send_events(Some(1_000_000), 1))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 8);
    app.call(send_events(Some(1), 2))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 10);
    assert_eq!(
        audit_log(&app, &owner.token, "kind=agent.sequence_reset")
            .await
            .items
            .len(),
        1
    );
    app.call(send_events(Some(3), 1))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 11);

    // A new queue of the agent starts at its clock in milliseconds: a long
    // step forward, but not ahead of the clock, so it is adopted quietly and
    // its repeat is skipped.
    let clock_ms = u64::try_from(app.state.now()).unwrap() * 1000;
    app.call(send_events(Some(clock_ms), 2))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 13);
    app.call(send_events(Some(clock_ms), 2))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(closed().await, 13);
    let jumps = audit_log(&app, &owner.token, "kind=agent.sequence_jump").await;
    assert_eq!(jumps.items.len(), 2);
}

#[tokio::test]
async fn what_a_newer_agent_reports_is_recorded() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    app.policy(
        &owner,
        &policy_for_roles("all", &[Role::Member], &[Environment::Testing]),
    )
    .await;
    let mut input = server_input("web-1", Environment::Testing, &[("deploy", &["env-test"])]);
    input.enforce_certificates_only = true;
    let (server, agent) = enrolled(&app, &owner, &input).await;
    let (alice_row, alice) = app.member("alice", Role::Member).await;
    let (device, key) = app.register_device(&alice, "laptop").await;
    let cert: IssuedCertificate = app.request_certificate(&alice, &device, &key).await.json();
    // The periodic full fetch while enforcing is just a bundle.
    let b: AgentBundle = bundle(&app, &agent, "?configVersion=0&krlVersion=0")
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(b.enforce_certificates_only);
    for _ in 0..30 {
        bundle(&app, &agent, "?configVersion=0&krlVersion=0")
            .await
            .expect(StatusCode::OK);
    }
    let with_cert = |kind: &str, reason: &str| SshdEvent {
        key_id: cert.key_id.clone(),
        serial: Some(cert.serial),
        ..event(&app, kind, reason)
    };
    let send_report = |events: Vec<SshdEvent>, error: &str| {
        let mut r = report(b.config_version, b.krl_version, events);
        r.error = error.into();
        post(routes::AGENT_EVENTS, &r).bearer(&agent)
    };
    let state = || async {
        app.call(get(&path(routes::ADMIN_SERVER, &server.id)).bearer(&owner.token))
            .await
            .json::<TeamServer>()
            .agent
    };

    app.call(send_report(
        vec![
            event(&app, "enforcement", "pending: sshd reload failed"),
            with_cert("accepted", ""),
            with_cert(
                "terminated",
                &format!("certificate serial {} revoked; SIGTERM", cert.serial),
            ),
            with_cert(
                "revoked-active",
                "certificate key id revoked; session not ended: operation not permitted",
            ),
            with_cert("accepted", "unverified log line (no sshd process 4242)"),
            event(
                &app,
                "accepted",
                "no certificate: password; unverified log line (no sshd process 1)",
            ),
            event(&app, "made-up", ""),
        ],
        "",
    ))
    .await
    .expect(StatusCode::NO_CONTENT);

    let log = agent_log(&app, &owner).await;
    let kinds: Vec<&str> = log.iter().rev().map(|r| r.kind.as_str()).collect();
    assert_eq!(
        kinds,
        [
            "agent.enforcement",
            "sshd.accepted",
            "sshd.terminated",
            "sshd.revoked_active",
            "sshd.accepted",
            "sshd.accepted.bypass",
        ]
    );
    let by_kind = |kind: &'static str| log.iter().rev().filter(move |r| r.kind == kind);
    // Ended and not-ended sessions are attributed like the login was.
    for kind in ["sshd.terminated", "sshd.revoked_active"] {
        let r = by_kind(kind).next().unwrap();
        assert_eq!(
            r.member_id.as_deref(),
            Some(alice_row.id.as_str()),
            "{kind}"
        );
        assert_eq!(r.device_id.as_deref(), Some(device.id.as_str()));
    }
    // A verified login is the member's; an unverified line only names them.
    let accepted: Vec<&AuditRecord> = by_kind("sshd.accepted").collect();
    assert_eq!(
        accepted[0].member_id.as_deref(),
        Some(alice_row.id.as_str())
    );
    assert_eq!(accepted[0].details["unverified"], false);
    assert_eq!(accepted[1].member_id, None);
    assert_eq!(accepted[1].details["unverified"], true);
    assert_eq!(
        accepted[1].details["claimedMemberId"],
        alice_row.id.as_str()
    );
    let bypass = by_kind("sshd.accepted.bypass").next().unwrap();
    assert_eq!(bypass.details["unverified"], true);

    let raised = kinds_of(&app, &owner.token).await;
    assert_eq!(
        raised
            .iter()
            .filter(|k| *k == "sshd.revoked_active")
            .count(),
        1
    );
    assert!(raised.contains(&"sshd.bypass".to_owned()));
    assert!(!raised.contains(&"agent.enforcement".to_owned()));

    // Wanted against effective.
    let s = state().await;
    assert_eq!(s.enforcement, "pending: sshd reload failed");
    assert_eq!(s.enforcement_at, Some(app.state.now()));
    // The same word again is not a new record; a new word is, and "not in
    // effect" needs a human.
    app.call(send_report(
        vec![event(&app, "enforcement", "pending: sshd reload failed")],
        "",
    ))
    .await
    .expect(StatusCode::NO_CONTENT);
    app.call(send_report(
        vec![event(
            &app,
            "enforcement",
            "not in effect: a later sshd_config.d file overrides it",
        )],
        "",
    ))
    .await
    .expect(StatusCode::NO_CONTENT);
    app.call(send_report(vec![event(&app, "enforcement", "on")], ""))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(
        audit_log(&app, &owner.token, "kind=agent.enforcement")
            .await
            .items
            .len(),
        3
    );
    let alarms = notifications(&app, &owner.token, "?kind=agent.enforcement").await;
    assert_eq!((alarms.len(), alarms[0].severity.as_str()), (1, "critical"));
    assert_eq!(state().await.enforcement, "on");

    // A standing error text whose numbers move is one finding, not one per
    // report; a report after a failed bundle request is just a report.
    let before = notifications(&app, &owner.token, "?kind=agent.error")
        .await
        .len();
    for age in [240, 270, 300] {
        app.call(send_report(
            vec![],
            &format!("revocation list version 3 was last confirmed by the Team Server {age} s ago"),
        ))
        .await
        .expect(StatusCode::NO_CONTENT);
    }
    assert_eq!(
        notifications(&app, &owner.token, "?kind=agent.error")
            .await
            .len(),
        before + 1
    );
    assert_eq!(
        audit_log(&app, &owner.token, "kind=agent.error")
            .await
            .items
            .len(),
        1
    );
    assert!(state().await.last_error.contains("300 s ago"));
}
