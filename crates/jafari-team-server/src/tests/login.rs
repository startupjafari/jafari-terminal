//! Signing in: pending logins, local accounts with TOTP, throttling, the
//! browser session and its CSRF rule.

use axum::http::StatusCode;
use jafari_team_proto::server_ext::{
    CsrfToken, LocalLoginResponse, LocalLoginStatus, LocalPasswordChangeRequest,
    LoginApproveRequest, SESSION_COOKIE, routes as x,
};
use jafari_team_proto::{
    AuditRecord, AuditVerification, LocalLoginRequest, LoginPollRequest, LoginPollResponse,
    LoginStartRequest, LoginStartResponse, LoginStatus, Me, Meta, Page, routes,
};
use serde_json::{Value, json};

use super::*;
use crate::password;

pub(super) fn local(
    password: &str,
    totp: Option<String>,
    login: Option<&str>,
) -> LocalLoginRequest {
    LocalLoginRequest {
        email: OWNER_EMAIL.into(),
        password: password.into(),
        totp,
        login: login.map(str::to_owned),
    }
}

pub(super) async fn start(app: &App) -> (LoginStartResponse, String) {
    let started: LoginStartResponse = app
        .call(post(
            routes::LOGIN_START,
            &LoginStartRequest {
                client: "terminal".into(),
                client_version: "1.0.0".into(),
            },
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    let login_id = started
        .verification_url
        .split("login=")
        .nth(1)
        .unwrap()
        .to_owned();
    (started, login_id)
}

pub(super) async fn poll(app: &App, poll_token: &str) -> LoginPollResponse {
    app.call(post(
        routes::LOGIN_POLL,
        &LoginPollRequest {
            poll_token: poll_token.into(),
        },
    ))
    .await
    .expect(StatusCode::OK)
    .json()
}

pub(super) fn code_now(app: &App, secret: &[u8]) -> String {
    format!("{:06}", password::totp_code(secret, app.state.now() / 30))
}

pub(super) async fn enroll(
    app: &App,
    login_id: &str,
) -> jafari_team_proto::server_ext::TotpEnrollment {
    let r: LocalLoginResponse = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_PASSWORD, None, Some(login_id)),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::TotpEnrollRequired);
    r.totp_enrollment.unwrap()
}

#[tokio::test]
async fn terminal_login_with_local_account_and_totp() {
    let (app, _) = App::new().await;

    let meta: Meta = app
        .call(get(routes::META))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(
        (meta.space.as_str(), meta.space_name.as_str()),
        ("acme", "Acme Team")
    );
    assert!(meta.local_login_enabled && !meta.oidc_enabled);

    let (started, login_id) = start(&app).await;
    assert_eq!(
        started.verification_url,
        format!("https://team.acme.test/login?login={login_id}")
    );
    assert_eq!(
        poll(&app, &started.poll_token).await.status,
        LoginStatus::Pending
    );
    assert_eq!(poll(&app, "jtp_unknown").await.status, LoginStatus::Expired);

    // The browser page never shows the code the Terminal shows: the person
    // types it on the confirmation screen, after signing in.
    let page = app
        .call(get(&format!("/login?login={login_id}&lang=en")))
        .await
        .expect(StatusCode::OK);
    assert!(!page.text().contains(&started.user_code));
    assert!(page.text().contains("Sign in first"));
    assert!(page.text().contains("terminal 1.0.0"), "names the program");
    assert!(!page.text().contains(&started.poll_token));
    // The web admin's signed-out layout: the brand half, then the card.
    let html = page.text();
    let brand = html.find("id=\"brand\"").expect("the brand panel");
    let card = html.find("<main id=\"app\"").expect("the card");
    assert!(brand < card, "brand on the left, form on the right");
    assert!(html.contains("Server access with SSH certificates"));
    assert!(html.contains(&format!("Jafari Team Server {}", crate::SERVER_VERSION)));
    // Every page of the server has it, a message page too.
    let gone = app
        .call(get(
            "/login?login=00000000-0000-0000-0000-000000000000&lang=ru",
        ))
        .await
        .expect(StatusCode::GONE);
    assert!(gone.text().contains("id=\"brand\""));
    assert!(
        gone.text()
            .contains("Доступ к серверам по SSH-сертификатам")
    );
    let csp = page.headers["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("script-src 'self'") && !csp.contains("unsafe-inline"));

    // An initial password only lets its holder choose a real one.
    let r: LocalLoginResponse = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_INITIAL_PASSWORD, None, Some(&login_id)),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::PasswordChangeRequired);
    let change = |new: &str| LocalPasswordChangeRequest {
        email: OWNER_EMAIL.into(),
        current_password: OWNER_INITIAL_PASSWORD.into(),
        new_password: new.into(),
        totp: None,
    };
    let weak = app.call(post(x::LOCAL_PASSWORD, &change("short"))).await;
    assert_eq!(
        (weak.status, weak.code().as_str()),
        (StatusCode::BAD_REQUEST, "invalid")
    );
    app.call(post(x::LOCAL_PASSWORD, &change(OWNER_PASSWORD)))
        .await
        .expect(StatusCode::NO_CONTENT);
    app.call(post(
        routes::LOGIN_LOCAL,
        &local(OWNER_INITIAL_PASSWORD, None, None),
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);

    // No second factor yet: enrolment, with the same secret until confirmed.
    let first = enroll(&app, &login_id).await;
    assert_eq!(first, enroll(&app, &login_id).await);
    assert!(
        first
            .otpauth_url
            .starts_with("otpauth://totp/Acme%20Team%3Aowner%40acme.test?secret=")
    );
    let secret = base32_decode(&first.secret);
    assert_eq!(secret.len(), 20);

    let wrong = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_PASSWORD, Some("000000".into()), Some(&login_id)),
        ))
        .await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        poll(&app, &started.poll_token).await.status,
        LoginStatus::Pending
    );

    let code = code_now(&app, &secret);
    let r: LocalLoginResponse = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_PASSWORD, Some(code.clone()), Some(&login_id)),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    // Right credentials approve nothing by themselves.
    assert_eq!(r.status, LocalLoginStatus::ConfirmRequired);
    assert!(
        r.csrf_token.is_none(),
        "signing in for a Terminal login opens no browser session"
    );
    assert_eq!(
        poll(&app, &started.poll_token).await.status,
        LoginStatus::Pending
    );
    let approval_token = r.approval_token.unwrap();
    app.call(post(
        x::LOGIN_APPROVE,
        &LoginApproveRequest {
            login: login_id.clone(),
            approve: true,
            user_code: Some(started.user_code.clone()),
            approval_token: Some(approval_token),
        },
    ))
    .await
    .expect(StatusCode::NO_CONTENT);

    // The Terminal's poll gets the session exactly once.
    let polled = poll(&app, &started.poll_token).await;
    assert_eq!(polled.status, LoginStatus::Approved);
    let session = polled.session.unwrap();
    assert!(session.token.starts_with("jts_"));
    let again = poll(&app, &started.poll_token).await;
    assert_eq!((again.status, again.session), (LoginStatus::Approved, None));

    let me: Me = app
        .call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(me.member.email, OWNER_EMAIL);
    assert_eq!(me.session_id, session.id);
    assert!(me.personal_servers_allowed);

    // A used code is dead, even inside its time window.
    let replay = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_PASSWORD, Some(code), None),
        ))
        .await;
    assert_eq!(replay.status, StatusCode::UNAUTHORIZED);
    // Without a code an enrolled account is asked for one.
    let r: LocalLoginResponse = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_PASSWORD, None, None),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::TotpRequired);

    // Web login: cookie session + CSRF token.
    app.state.clock.advance(90);
    let web = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_PASSWORD, Some(code_now(&app, &secret)), None),
        ))
        .await
        .expect(StatusCode::OK);
    let set_cookie = web.headers["set-cookie"].to_str().unwrap().to_owned();
    assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("Secure"));
    assert!(set_cookie.contains("SameSite=Strict") && set_cookie.contains("Path=/"));
    let cookie = web.set_cookie(SESSION_COOKIE).unwrap();
    let body: LocalLoginResponse = web.json();
    assert_eq!(body.status, LocalLoginStatus::Ok);
    let csrf = body.csrf_token.unwrap();

    app.call(get(routes::ME).cookie(SESSION_COOKIE, &cookie))
        .await
        .expect(StatusCode::OK);
    let fetched: CsrfToken = app
        .call(get(x::CSRF).cookie(SESSION_COOKIE, &cookie))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(fetched.csrf_token, csrf);

    // The cookie alone never changes anything.
    let no_csrf = app
        .call(post(routes::LOGOUT, &json!({})).cookie(SESSION_COOKIE, &cookie))
        .await;
    assert_eq!(
        (no_csrf.status, no_csrf.code().as_str()),
        (StatusCode::FORBIDDEN, "forbidden")
    );
    app.call(
        post(routes::LOGOUT, &json!({}))
            .cookie(SESSION_COOKIE, &cookie)
            .csrf("wrong"),
    )
    .await
    .expect(StatusCode::FORBIDDEN);
    app.call(
        post(routes::LOGOUT, &json!({}))
            .cookie(SESSION_COOKIE, &cookie)
            .csrf(&csrf),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    app.call(get(routes::ME).cookie(SESSION_COOKIE, &cookie))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    // The Terminal's session is another session and lives on.
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::OK);

    // Everything above is in the audit log, and the chain holds.
    let log: Page<AuditRecord> = app
        .call(get(&format!("{}?limit=500", routes::ADMIN_AUDIT)).bearer(&session.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let kinds: Vec<&str> = log.items.iter().map(|r| r.kind.as_str()).collect();
    for kind in [
        "space.init",
        "member.password.change",
        "member.login.failed",
        "member.totp.enroll",
        "member.login",
        "session.create",
        "member.logout",
    ] {
        assert!(kinds.contains(&kind), "{kind} missing from {kinds:?}");
    }
    let text = serde_json::to_string(&log.items).unwrap();
    for secret_text in [
        OWNER_PASSWORD,
        OWNER_INITIAL_PASSWORD,
        &session.token,
        &first.secret,
    ] {
        assert!(
            !text.contains(secret_text),
            "a secret reached the audit log"
        );
    }
    let verified: AuditVerification = app
        .call(get(routes::ADMIN_AUDIT_VERIFY).bearer(&session.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(verified.ok);
    assert_eq!(verified.head_hash, log.items[0].hash);
}

#[tokio::test]
async fn wrong_passwords_lock_the_account() {
    let (app, _) = App::new().await;
    // An unknown account answers exactly like a wrong password.
    let unknown = app
        .call(post(
            routes::LOGIN_LOCAL,
            &LocalLoginRequest {
                email: "nobody@acme.test".into(),
                password: "whatever it is".into(),
                totp: None,
                login: None,
            },
        ))
        .await;
    let wrong = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local("not the password", None, None),
        ))
        .await;
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED);
    assert_eq!(unknown.body, wrong.body);

    for _ in 0..4 {
        app.call(post(
            routes::LOGIN_LOCAL,
            &local("not the password", None, None),
        ))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    }
    // Five failures: locked, even for the right password.
    let locked = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_INITIAL_PASSWORD, None, None),
        ))
        .await;
    assert_eq!(
        (locked.status, locked.code().as_str()),
        (StatusCode::TOO_MANY_REQUESTS, "rate_limited")
    );
    let retry: i64 = locked.headers["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=30).contains(&retry));
    // The password-change door is locked with it.
    app.call(post(
        x::LOCAL_PASSWORD,
        &LocalPasswordChangeRequest {
            email: OWNER_EMAIL.into(),
            current_password: OWNER_INITIAL_PASSWORD.into(),
            new_password: OWNER_PASSWORD.into(),
            totp: None,
        },
    ))
    .await
    .expect(StatusCode::TOO_MANY_REQUESTS);

    app.state.clock.advance(31);
    let r: LocalLoginResponse = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_INITIAL_PASSWORD, None, None),
        ))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(r.status, LocalLoginStatus::PasswordChangeRequired);
    // The next failure locks for longer (the count was not reset by a login
    // that did not finish).
    app.call(post(
        routes::LOGIN_LOCAL,
        &local("not the password", None, None),
    ))
    .await
    .expect(StatusCode::UNAUTHORIZED);
    let locked = app
        .call(post(
            routes::LOGIN_LOCAL,
            &local(OWNER_INITIAL_PASSWORD, None, None),
        ))
        .await
        .expect(StatusCode::TOO_MANY_REQUESTS);
    let retry: i64 = locked.headers["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((31..=60).contains(&retry), "{retry}");
}

#[tokio::test]
async fn pending_login_is_approved_or_denied_from_a_browser_session() {
    let (app, _) = App::new().await;
    let browser = app.owner_session().await;
    let csrf: CsrfToken = app
        .call(get(x::CSRF).cookie(SESSION_COOKIE, &browser.token))
        .await
        .expect(StatusCode::OK)
        .json();

    let (started, login_id) = start(&app).await;
    let page = app
        .call(
            get(&format!("/login?login={login_id}&lang=en")).cookie(SESSION_COOKIE, &browser.token),
        )
        .await
        .expect(StatusCode::OK);
    assert!(page.text().contains("Approve sign-in to Acme Team?"));
    // The page asks for the code; it never shows it.
    assert!(!page.text().contains(&started.user_code));
    assert!(page.text().contains("id=\"approve-code\""));
    assert!(page.text().contains(OWNER_EMAIL));

    let code = started.user_code.clone();
    let approve = move |ok: bool, id: &str| {
        post(
            x::LOGIN_APPROVE,
            &LoginApproveRequest {
                login: id.to_owned(),
                approve: ok,
                user_code: ok.then(|| code.clone()),
                approval_token: None,
            },
        )
    };
    // Not with a bearer token, not without the CSRF token.
    app.call(approve(true, &login_id).bearer(&browser.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(approve(true, &login_id).cookie(SESSION_COOKIE, &browser.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    assert_eq!(
        poll(&app, &started.poll_token).await.status,
        LoginStatus::Pending
    );

    app.call(
        approve(true, &login_id)
            .cookie(SESSION_COOKIE, &browser.token)
            .csrf(&csrf.csrf_token),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    let polled = poll(&app, &started.poll_token).await;
    assert_eq!(polled.status, LoginStatus::Approved);
    assert_ne!(polled.session.unwrap().id, browser.id);
    // Answered once.
    let twice = app
        .call(
            approve(false, &login_id)
                .cookie(SESSION_COOKIE, &browser.token)
                .csrf(&csrf.csrf_token),
        )
        .await;
    assert_eq!(
        (twice.status, twice.code().as_str()),
        (StatusCode::CONFLICT, "conflict")
    );

    // Denied.
    let (started, login_id) = start(&app).await;
    app.call(
        approve(false, &login_id)
            .cookie(SESSION_COOKIE, &browser.token)
            .csrf(&csrf.csrf_token),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    let denied = poll(&app, &started.poll_token).await;
    assert_eq!((denied.status, denied.session), (LoginStatus::Denied, None));

    // Expired: nothing to approve, nothing to poll.
    let (started, login_id) = start(&app).await;
    app.state.clock.advance(601);
    assert_eq!(
        poll(&app, &started.poll_token).await.status,
        LoginStatus::Expired
    );
    app.call(get(&format!("/login?login={login_id}")))
        .await
        .expect(StatusCode::GONE);
    app.call(
        approve(true, &login_id)
            .cookie(SESSION_COOKIE, &browser.token)
            .csrf(&csrf.csrf_token),
    )
    .await
    .expect(StatusCode::CONFLICT);
}

#[tokio::test]
async fn approved_login_of_a_deactivated_member_yields_no_session() {
    let (app, store) = App::new().await;
    let (alice, browser) = app.member("alice", Role::Member).await;
    let csrf: CsrfToken = app
        .call(get(x::CSRF).cookie(SESSION_COOKIE, &browser.token))
        .await
        .json();
    let (started, login_id) = start(&app).await;
    app.call(
        post(
            x::LOGIN_APPROVE,
            &LoginApproveRequest {
                login: login_id,
                approve: true,
                user_code: Some(started.user_code.clone()),
                approval_token: None,
            },
        )
        .cookie(SESSION_COOKIE, &browser.token)
        .csrf(&csrf.csrf_token),
    )
    .await
    .expect(StatusCode::NO_CONTENT);
    store
        .with(|s| {
            s.members
                .iter_mut()
                .find(|m| m.id == alice.id)
                .unwrap()
                .active = false
        })
        .await;
    let polled = poll(&app, &started.poll_token).await;
    assert_eq!((polled.status, polled.session), (LoginStatus::Denied, None));
}

#[tokio::test]
async fn sessions_expire_and_garbage_is_not_a_session() {
    let (app, _) = App::new().await;
    let session = app.owner_session().await;
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::OK);
    for bad in ["", "jts_", "jts_AAAA", "Bearer", &session.id] {
        let r = app.call(get(routes::ME).bearer(bad)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (StatusCode::UNAUTHORIZED, "unauthorized")
        );
    }
    app.call(get(routes::ME))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    app.state.clock.advance(7 * 86_400 + 1);
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    // Request bodies that are not the contract's shape get a contract error
    // that does not echo them.
    let bad: Value = app
        .call(post(
            routes::LOGIN_LOCAL,
            &json!({"email": "x", "password": 5, "hunter2": true}),
        ))
        .await
        .expect(StatusCode::BAD_REQUEST)
        .value();
    assert_eq!(bad["code"], "invalid");
    assert!(!bad["message"].as_str().unwrap().contains("hunter2"));
}

#[tokio::test]
async fn sign_in_page_speaks_the_browsers_language() {
    let (app, _) = App::new().await;
    // A space name that needs escaping in every language.
    {
        let mut tx = app.state.store.begin().await.unwrap();
        let mut space = domain::space(tx.as_mut()).await.unwrap();
        space.name = "<b>R&D</b> \"{email}\"".into();
        tx.space_update(&space).await.unwrap();
        tx.commit().await.unwrap();
    }
    let (_, login_id) = start(&app).await;
    let page = |query: &str, accept: Option<&str>| {
        let mut call = get(&format!("/login?login={login_id}{query}"));
        if let Some(a) = accept {
            call.extra.push(("accept-language".into(), a.into()));
        }
        let app = &app;
        async move { app.call(call).await.expect(StatusCode::OK) }
    };
    let cases = [
        ("", None, "ru", "Вход в "),
        (
            "",
            Some("kk-KZ,kk;q=0.9,ru;q=0.8"),
            "kk",
            " кеңістігіне кіру",
        ),
        ("", Some("en-US,en;q=0.9"), "en", "Sign in to "),
        ("", Some("de-DE,ru;q=0.5"), "ru", "Вход в "),
        ("", Some("de-DE,fr;q=0.8"), "en", "Sign in to "),
        ("&lang=kk", Some("en"), "kk", " кеңістігіне кіру"),
        ("&lang=en", None, "en", "Sign in to "),
    ];
    for (query, accept, lang, heading) in cases {
        let reply = page(query, accept).await;
        let html = reply.text();
        assert!(
            html.contains(&format!("<html lang=\"{lang}\">")),
            "{query} {accept:?}"
        );
        assert!(html.contains(heading), "{query} {accept:?}: {heading}");
        // The space name is escaped wherever it appears, and is not a template.
        assert!(!html.contains("<b>R&D"), "{lang}: unescaped space name");
        assert!(html.contains("&lt;b&gt;R&amp;D&lt;/b&gt; &quot;{email}&quot;"));
        // The script's messages ride in an escaped attribute, in that language.
        let msg = html
            .split("data-msg=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap()
            .replace("&quot;", "\"")
            .replace("&amp;", "&");
        let msg: Value = serde_json::from_str(&msg).unwrap();
        let l = crate::http::lang::Lang::parse(lang).unwrap();
        assert_eq!(
            msg["approvedTitle"],
            l.t(crate::http::lang::Msg::JsApprovedTitle)
        );
        // Still nothing inline.
        let csp = reply.headers["content-security-policy"].to_str().unwrap();
        assert!(csp.contains("script-src 'self'") && !csp.contains("unsafe-inline"));
        assert!(!html.contains("<script>"));
    }

    // An expired request, in Kazakh.
    let gone = app
        .call(get("/login?login=nope&lang=kk"))
        .await
        .expect(StatusCode::GONE)
        .text();
    assert!(gone.contains("<html lang=\"kk\">") && gone.contains("Кіру сұрауының мерзімі өтті"));
}
