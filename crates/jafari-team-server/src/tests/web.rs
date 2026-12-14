//! The web surface around the API: static files of the admin, security
//! headers, request limits.

use axum::http::StatusCode;
use serde_json::json;

use super::*;

#[tokio::test]
async fn serves_the_admin_bundle_with_spa_fallback() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("index.html"),
        "<!doctype html><title>admin</title>",
    )
    .unwrap();
    std::fs::create_dir(dir.path().join("assets")).unwrap();
    std::fs::write(dir.path().join("assets/app-abc123.js"), "console.log(1)").unwrap();
    std::fs::write(dir.path().join(".env"), "SECRET=1").unwrap();
    let outside = dir.path().parent().unwrap().join("jts-outside.txt");
    let config = test_config("https://team.acme.test", Some(dir.path().to_path_buf()));
    let app = App::over(
        std::sync::Arc::new(crate::store::mem::MemStore::new()),
        config,
    )
    .await;

    let index = app.call(get("/")).await.expect(StatusCode::OK);
    assert_eq!(index.headers["content-type"], "text/html; charset=utf-8");
    assert_eq!(index.headers["cache-control"], "no-cache");
    assert!(index.text().contains("<title>admin</title>"));
    let asset = app
        .call(get("/assets/app-abc123.js"))
        .await
        .expect(StatusCode::OK);
    assert_eq!(
        asset.headers["content-type"],
        "text/javascript; charset=utf-8"
    );
    assert!(
        asset.headers["cache-control"]
            .to_str()
            .unwrap()
            .contains("immutable")
    );
    // Client-side routes get the app; missing files and the API do not.
    let route = app.call(get("/servers/42")).await.expect(StatusCode::OK);
    assert!(route.text().contains("<title>admin</title>"));
    app.call(get("/assets/missing.js"))
        .await
        .expect(StatusCode::NOT_FOUND);
    let api = app
        .call(get("/api/v1/nope"))
        .await
        .expect(StatusCode::NOT_FOUND);
    assert_eq!(api.code(), "not_found");
    // Nothing outside the directory, no dot-files.
    for sneaky in [
        "/.env",
        "/assets/../.env",
        "/../jts-outside.txt",
        "/%2e%2e/jts-outside.txt",
        "/assets/..%2f.env",
    ] {
        let reply = app.call(get(sneaky)).await;
        assert!(!reply.text().contains("SECRET"), "{sneaky}");
        assert!(
            reply.status == StatusCode::NOT_FOUND || reply.text().contains("<title>admin</title>"),
            "{sneaky}"
        );
    }
    drop(outside);
    // A signed-in browser opening /login lands in the admin.
    let owner = app.owner_session().await;
    let redirect = app
        .call(get("/login").cookie(jafari_team_proto::server_ext::SESSION_COOKIE, &owner.token))
        .await
        .expect(StatusCode::SEE_OTHER);
    assert_eq!(redirect.headers["location"], "/");
    // So does one that is not signed in: with the admin served, the console's
    // own `/signin` is the sign-in page, and `/login` only approves a
    // pending Terminal/CLI login.
    let redirect = app.call(get("/login")).await.expect(StatusCode::SEE_OTHER);
    assert_eq!(redirect.headers["location"], "/");
    // The admin's routes that merely look like server paths are the admin's:
    // `/auth/…` and `/login` belong to the server, `/authorities` does not.
    for spa_route in ["/signin", "/authorities", "/my/devices", "/logins", "/auth"] {
        let page = app.call(get(spa_route)).await.expect(StatusCode::OK);
        assert!(page.text().contains("<title>admin</title>"), "{spa_route}");
        assert_eq!(page.headers["cache-control"], "no-cache", "{spa_route}");
        let csp = page.headers["content-security-policy"].to_str().unwrap();
        assert!(csp.contains("script-src 'self';"), "{spa_route}");
    }
    let api = app
        .call(get("/auth/nope"))
        .await
        .expect(StatusCode::NOT_FOUND);
    assert_eq!(api.code(), "not_found");
}

#[tokio::test]
async fn security_headers_and_limits() {
    let (app, _) = App::new().await;
    let meta = app.call(get(routes::META)).await.expect(StatusCode::OK);
    let h = &meta.headers;
    assert_eq!(h["cache-control"], "no-store");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert_eq!(h["x-frame-options"], "DENY");
    assert_eq!(h["referrer-policy"], "no-referrer");
    assert_eq!(
        h["content-security-policy"],
        "default-src 'none'; frame-ancestors 'none'"
    );
    assert!(
        h["strict-transport-security"]
            .to_str()
            .unwrap()
            .starts_with("max-age=31536000")
    );

    // Errors carry the same headers and the contract's error body.
    let missing = app
        .call(get("/nothing/here"))
        .await
        .expect(StatusCode::NOT_FOUND);
    assert_eq!(missing.code(), "not_found");
    assert_eq!(missing.headers["x-content-type-options"], "nosniff");

    let login = app.call(get("/login")).await.expect(StatusCode::OK);
    assert_eq!(login.headers["cache-control"], "no-store");
    let csp = login.headers["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("default-src 'none'") && csp.contains("frame-ancestors 'none'"));
    assert!(
        !login.text().contains("<script>") && !login.text().contains("style=\""),
        "nothing inline"
    );
    let js = app
        .call(get("/login/assets/login.js"))
        .await
        .expect(StatusCode::OK);
    assert_eq!(js.headers["content-type"], "text/javascript; charset=utf-8");
    app.call(get("/login/assets/login.css"))
        .await
        .expect(StatusCode::OK);
    let logo = app
        .call(get("/login/assets/logo.svg"))
        .await
        .expect(StatusCode::OK);
    assert_eq!(logo.headers["content-type"], "image/svg+xml");
    app.call(get("/login/assets/other"))
        .await
        .expect(StatusCode::NOT_FOUND);

    // Bodies: JSON only, and not arbitrarily large.
    let form = app
        .call(
            post(routes::LOGIN_START, &json!({}))
                .raw("application/x-www-form-urlencoded", b"client=terminal"),
        )
        .await
        .expect(StatusCode::BAD_REQUEST);
    assert_eq!(form.code(), "invalid");
    let huge = vec![b' '; crate::http::MAX_BODY_BYTES + 1];
    let too_big = app
        .call(post(routes::LOGIN_START, &json!({})).raw("application/json", &huge))
        .await;
    assert_eq!(too_big.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(too_big.code(), "invalid");

    // Without HTTPS in the public URL there is no HSTS and no Secure cookie
    // (local development); everything else stays.
    let plain = App::over(
        std::sync::Arc::new(crate::store::mem::MemStore::new()),
        test_config("http://localhost:8080", None),
    )
    .await;
    let meta = plain.call(get(routes::META)).await;
    assert!(!meta.headers.contains_key("strict-transport-security"));
    assert_eq!(meta.headers["x-frame-options"], "DENY");
}

#[tokio::test]
async fn forwarded_addresses_are_trusted_only_as_configured() {
    use crate::http::ClientIp;
    use axum::extract::FromRequestParts;
    let request = || {
        let (parts, ()) = axum::http::Request::builder()
            .uri("/")
            .header("x-forwarded-for", "6.6.6.6, 198.51.100.4")
            .header("x-forwarded-for", "10.0.0.2")
            .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [10, 0, 0, 1],
                5000,
            ))))
            .body(())
            .unwrap()
            .into_parts();
        parts
    };
    let (direct, _) = App::new().await;
    let ClientIp(ip) = ClientIp::from_request_parts(&mut request(), &direct.state)
        .await
        .unwrap();
    assert_eq!(
        ip, "10.0.0.1",
        "the header is ignored without a trusted proxy"
    );

    let mut config = test_config("https://team.acme.test", None);
    config.trusted_proxy_hops = 2;
    let proxied = App::over(
        std::sync::Arc::new(crate::store::mem::MemStore::new()),
        config,
    )
    .await;
    let ClientIp(ip) = ClientIp::from_request_parts(&mut request(), &proxied.state)
        .await
        .unwrap();
    assert_eq!(
        ip, "198.51.100.4",
        "two proxies appended; the client's own entry is not used"
    );
}

/// The login pages' logo is a copy inside the crate (the image build does not
/// see the repository's assets/): it must stay the product logo.
#[test]
fn the_login_logo_is_the_product_logo() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let ours = std::fs::read(root.join("assets/logo.svg")).unwrap();
    let product = std::fs::read(root.join("../../assets/brand/logo.svg")).unwrap();
    assert!(
        ours == product,
        "crates/jafari-team-server/assets/logo.svg differs from assets/brand/logo.svg: copy it again"
    );
}
