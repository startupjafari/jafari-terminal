//! "Управление командой": the one-time ticket from a Terminal session to a
//! browser session of the web admin (TD-029).

use std::io::Write;
use std::sync::{Arc, Mutex};

use axum::http::{Method, StatusCode, header};
use jafari_team_proto::Me;
use jafari_team_proto::handoff::{HandoffTicket, TICKET_TTL_SECS, routes as h};
use jafari_team_proto::phase2::{SecuritySettings, routes as p};
use jafari_team_proto::server_ext::{CsrfToken, LoginApproveRequest, SESSION_COOKIE, routes as x};
use serde_json::json;

use super::access::audit_log;
use super::login::start;
use super::*;

async fn mint(app: &App, token: &str) -> Reply {
    app.call(post(h::HANDOFF_TICKET, &json!({})).bearer(token))
        .await
}

fn ticket_path(t: &HandoffTicket) -> String {
    let path = t
        .url
        .strip_prefix("https://team.acme.test")
        .expect("the ticket URL is on the public address");
    assert!(path.starts_with(&format!("{}?ticket=jth_", h::HANDOFF_REDEEM)));
    path.to_owned()
}

/// Redeems; returns the browser session token it set, if any.
async fn redeem(app: &App, path: &str) -> Option<String> {
    let reply = app.call(get(path)).await.expect(StatusCode::SEE_OTHER);
    assert_eq!(reply.headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(reply.headers[header::REFERRER_POLICY], "no-referrer");
    // No admin bundle in these tests: the server's own sign-in page.
    assert_eq!(reply.headers[header::LOCATION], routes::LOGIN_PAGE);
    reply.set_cookie(SESSION_COOKIE).filter(|c| !c.is_empty())
}

async fn reasons(app: &App, owner: &Session) -> Vec<String> {
    audit_log(app, &owner.token, "kind=member.login.failed")
        .await
        .items
        .iter()
        .filter(|r| r.details["method"] == "handoff")
        .map(|r| r.details["reason"].as_str().unwrap_or("").to_owned())
        .collect()
}

#[tokio::test]
async fn a_ticket_opens_one_separate_browser_session_once() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let (device, _) = app.register_device(&owner, "laptop").await;

    let ticket: HandoffTicket = mint(&app, &owner.token).await.expect(StatusCode::OK).json();
    assert_eq!(ticket.expires_in_secs, TICKET_TTL_SECS);
    const { assert!(TICKET_TTL_SECS <= 30) };
    let path = ticket_path(&ticket);

    let browser = redeem(&app, &path).await.expect("a browser session");
    assert_ne!(browser, owner.token);
    let me: Me = app
        .call(get(routes::ME).cookie(SESSION_COOKIE, &browser))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_ne!(me.session_id, owner.id);
    // Bound to the Terminal's device: it goes when that device goes.
    assert_eq!(me.device_id.as_deref(), Some(device.id.as_str()));

    // Never twice.
    assert_eq!(redeem(&app, &path).await, None);
    assert_eq!(reasons(&app, &owner).await, ["unknown_or_used"]);

    let logins = audit_log(&app, &owner.token, "kind=member.login").await;
    let login = logins
        .items
        .iter()
        .find(|r| r.details["method"] == "handoff")
        .expect("audited");
    assert_eq!(login.details["fromSessionId"], owner.id.as_str());
    assert_eq!(login.details["sessionId"], me.session_id.as_str());
    assert_eq!(login.device_id.as_deref(), Some(device.id.as_str()));
    assert_eq!(
        audit_log(&app, &owner.token, "kind=session.handoff")
            .await
            .items
            .len(),
        1
    );

    // The browser session is a session of its own: signing the Terminal
    // out leaves it, …
    app.call(post(routes::LOGOUT, &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    app.call(get(routes::ME).cookie(SESSION_COOKIE, &browser))
        .await
        .expect(StatusCode::OK);
    // … but disabling the device ends it.
    let admin = app.owner_session().await;
    app.call(
        post(
            &path_of(routes::ADMIN_DEVICE_DISABLE, &device.id),
            &json!({}),
        )
        .bearer(&admin.token),
    )
    .await
    .expect(StatusCode::OK);
    app.call(get(routes::ME).cookie(SESSION_COOKIE, &browser))
        .await
        .expect(StatusCode::UNAUTHORIZED);
}

fn path_of(template: &str, id: &str) -> String {
    super::path(template, id)
}

#[tokio::test]
async fn only_console_roles_get_tickets_and_only_from_the_app() {
    let (app, _) = App::new().await;
    let (_, member) = app.member("bob", Role::Member).await;
    let (_, auditor) = app.member("audrey", Role::Auditor).await;
    let (_, admin) = app.member("ada", Role::Admin).await;
    assert_eq!(
        mint(&app, &member.token)
            .await
            .expect(StatusCode::FORBIDDEN)
            .code(),
        "forbidden"
    );
    mint(&app, &auditor.token).await.expect(StatusCode::OK);
    mint(&app, &admin.token).await.expect(StatusCode::OK);
    app.call(post(h::HANDOFF_TICKET, &json!({})))
        .await
        .expect(StatusCode::UNAUTHORIZED);

    // Not with the browser cookie, even with its CSRF token.
    let owner = app.owner_session().await;
    let ticket: HandoffTicket = mint(&app, &owner.token).await.expect(StatusCode::OK).json();
    let browser = redeem(&app, &ticket_path(&ticket)).await.unwrap();
    let csrf: CsrfToken = app
        .call(get(x::CSRF).cookie(SESSION_COOKIE, &browser))
        .await
        .expect(StatusCode::OK)
        .json();
    app.call(
        post(h::HANDOFF_TICKET, &json!({}))
            .cookie(SESSION_COOKIE, &browser)
            .csrf(&csrf.csrf_token),
    )
    .await
    .expect(StatusCode::FORBIDDEN);
    // Nor with that session's token presented as a bearer.
    mint(&app, &browser).await.expect(StatusCode::FORBIDDEN);

    // And the hand-off session cannot approve a pending Terminal login.
    let (started, login_id) = start(&app).await;
    app.call(
        post(
            x::LOGIN_APPROVE,
            &LoginApproveRequest {
                login: login_id,
                approve: true,
                user_code: Some(started.user_code),
                approval_token: None,
            },
        )
        .cookie(SESSION_COOKIE, &browser)
        .csrf(&csrf.csrf_token),
    )
    .await
    .expect(StatusCode::FORBIDDEN);

    // A member whose role dropped before the redemption is refused.
    let (ada_row, ada) = app.member("ada2", Role::Admin).await;
    let ticket: HandoffTicket = mint(&app, &ada.token).await.expect(StatusCode::OK).json();
    let mut row = ada_row.clone();
    row.role = Role::Member;
    let mut tx = app.state.store.begin().await.unwrap();
    tx.member_update(&row).await.unwrap();
    tx.commit().await.unwrap();
    assert_eq!(redeem(&app, &ticket_path(&ticket)).await, None);
    assert_eq!(reasons(&app, &owner).await, ["role"]);
}

#[tokio::test]
async fn tickets_expire_and_die_with_their_session() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let late: HandoffTicket = mint(&app, &owner.token).await.expect(StatusCode::OK).json();
    app.state.clock.advance(i64::from(TICKET_TTL_SECS) + 1);
    assert_eq!(redeem(&app, &ticket_path(&late)).await, None);

    let orphan: HandoffTicket = mint(&app, &owner.token).await.expect(StatusCode::OK).json();
    app.call(post(routes::LOGOUT, &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    assert_eq!(redeem(&app, &ticket_path(&orphan)).await, None);

    // Garbage and missing tickets land on the sign-in page too.
    assert_eq!(redeem(&app, h::HANDOFF_REDEEM).await, None);
    assert_eq!(
        redeem(&app, &format!("{}?ticket=jth_nope", h::HANDOFF_REDEEM)).await,
        None
    );

    let reader = app.owner_session().await;
    let mut got = reasons(&app, &reader).await;
    got.sort();
    assert_eq!(
        got,
        [
            "expired",
            "session_ended",
            "unknown_or_used",
            "unknown_or_used"
        ]
    );
}

#[tokio::test]
async fn the_owner_can_switch_the_hand_off_off() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let mut settings: SecuritySettings = app
        .call(get(p::ADMIN_SECURITY_SETTINGS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(settings.admin_handoff, Some(true));
    let before: HandoffTicket = mint(&app, &owner.token).await.expect(StatusCode::OK).json();

    settings.admin_handoff = Some(false);
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    assert_eq!(
        mint(&app, &owner.token)
            .await
            .expect(StatusCode::FORBIDDEN)
            .code(),
        "handoff_disabled"
    );
    // A ticket minted before does not work either.
    assert_eq!(redeem(&app, &ticket_path(&before)).await, None);
    assert_eq!(reasons(&app, &owner).await, ["handoff_disabled"]);

    // A client that does not know the setting leaves it as it is.
    let mut unaware = serde_json::to_value(&settings).unwrap();
    unaware.as_object_mut().unwrap().remove("adminHandoff");
    let saved: SecuritySettings = app
        .call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &unaware).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(saved.admin_handoff, Some(false));

    settings.admin_handoff = Some(true);
    app.call(send(Method::PUT, p::ADMIN_SECURITY_SETTINGS, &settings).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    mint(&app, &owner.token).await.expect(StatusCode::OK);
}

#[tokio::test]
async fn minting_and_redeeming_are_rate_limited() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    for _ in 0..20 {
        mint(&app, &owner.token).await.expect(StatusCode::OK);
    }
    mint(&app, &owner.token)
        .await
        .expect(StatusCode::TOO_MANY_REQUESTS);
    for _ in 0..30 {
        app.call(get(h::HANDOFF_REDEEM))
            .await
            .expect(StatusCode::SEE_OTHER);
    }
    app.call(get(h::HANDOFF_REDEEM))
        .await
        .expect(StatusCode::TOO_MANY_REQUESTS);
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test(flavor = "current_thread")]
async fn the_ticket_never_reaches_the_log() {
    let captured = Captured::default();
    let sink = captured.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || sink.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);

    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    // Tests running in parallel threads (without this subscriber) may have
    // cached "nobody listens" for the server's callsites meanwhile.
    tracing::callsite::rebuild_interest_cache();
    let ticket: HandoffTicket = mint(&app, &owner.token).await.expect(StatusCode::OK).json();
    let path = ticket_path(&ticket);
    assert!(redeem(&app, &path).await.is_some());
    assert!(redeem(&app, &path).await.is_none());

    let secret = path.split("ticket=").nth(1).unwrap().to_owned();
    let log = String::from_utf8(captured.0.lock().unwrap().clone()).unwrap();
    assert!(log.contains(h::HANDOFF_REDEEM), "the access log ran: {log}");
    assert!(!log.contains(&secret), "{log}");
    assert!(!log.contains("ticket="), "{log}");
    // Nor does the audit log hold it.
    let all = audit_log(&app, &owner.token, "").await;
    let text = serde_json::to_string(&all.items).unwrap();
    assert!(!text.contains(&secret));
}
