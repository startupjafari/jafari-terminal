//! Pages this server renders itself (the login page) and the web admin's
//! static files.

use std::path::{Component, Path, PathBuf};

use axum::extract::{Path as UrlPath, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use jafari_team_proto::{LoginStatus, routes};
use serde::Deserialize;

use super::{CSP_APP, CSP_PAGE, Qs, authenticate};
use crate::error::{ApiErr, ApiResult};
use crate::{AppState, domain};

pub fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// A complete HTML document in the login page's style. `head_extra` and
/// `body` are trusted markup: callers escape every value they interpolate.
pub fn html_page(status: StatusCode, title: &str, head_extra: &str, body: &str) -> Response {
    let html = format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
         <meta name=\"robots\" content=\"noindex\">{head_extra}\
         <title>{}</title><link rel=\"stylesheet\" href=\"/login/assets/login.css\"></head>\
         <body>{body}<script src=\"/login/assets/login.js\"></script></body></html>\n",
        escape(title)
    );
    let mut response = (status, html).into_response();
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP_PAGE),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub fn message_page(status: StatusCode, title: &str, text: &str) -> Response {
    html_page(
        status,
        title,
        "",
        &format!(
            "<main><h1>{}</h1><p>{}</p></main>",
            escape(title),
            escape(text)
        ),
    )
}

#[derive(Debug, Deserialize)]
pub struct LoginPageQuery {
    login: Option<String>,
}

/// `GET /login[?login=<loginId>]`: where a person signs in and, when a
/// Terminal/CLI login is pending, sees its code and approves it.
pub async fn login_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Qs(q): Qs<LoginPageQuery>,
) -> ApiResult<Response> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let space = domain::space(tx.as_mut()).await?;
    let pending = match q.login.as_deref().filter(|l| !l.is_empty()) {
        Some(id) => match tx.login_get(id).await? {
            Some(l) if l.status == LoginStatus::Pending && l.expires_at > now => Some(l),
            _ => {
                return Ok(message_page(
                    StatusCode::GONE,
                    "This sign-in request has expired",
                    "Start signing in again from the app.",
                ));
            }
        },
        None => None,
    };
    drop(tx);
    // Without a pending login this page is only a plain sign-in form. When
    // the web admin is served it has its own (`/signin`), so there is one
    // page per purpose: this one approves a Terminal/CLI login, the admin
    // signs in to the console.
    if pending.is_none() && state.config.admin_dir.is_some() {
        return Ok((StatusCode::SEE_OTHER, [(header::LOCATION, "/")]).into_response());
    }
    let auth = authenticate(&state, &headers)
        .await?
        .filter(|a| a.via_cookie);

    let space_name = escape(&space.name);
    let login_attr = pending
        .as_ref()
        .map(|l| format!(" data-login=\"{}\"", escape(&l.id)))
        .unwrap_or_default();
    let done = "<section id=\"done\" hidden><h1 id=\"done-title\"></h1>\
                <p id=\"done-text\"></p></section>";
    // The confirmation screen of a pending login. It names who asked (what
    // the requesting program said about itself, where from, how long ago) and
    // takes the code the person's own Terminal shows. The code is never
    // printed here: whoever sent the link does not get it for free, and a
    // person who started nothing has no code to type.
    let confirm = |hidden: bool, who: &str| {
        pending.as_ref().map(|l| {
            let age = (now - l.created_at).max(0);
            let ago = if age < 90 {
                "less than a minute ago".to_owned()
            } else {
                format!("about {} minutes ago", (age + 30) / 60)
            };
            format!(
                "<section id=\"approve\"{}><h1>Approve sign-in to {space_name}?</h1>\
                 <dl class=\"request\"><dt>Program</dt><dd>{} {}</dd>\
                 <dt>Requested from</dt><dd>{}</dd><dt>Started</dt><dd>{} ({})</dd></dl>\
                 <p>{who}Approve only a sign-in <strong>you started yourself, just now</strong>. \
                 Your app shows a code: type it here. If you did not start a sign-in, or \
                 somebody sent you this link or a code, choose Deny.</p>\
                 <form id=\"confirm\" autocomplete=\"off\"><label>Code from your app\
                 <input name=\"code\" id=\"approve-code\" maxlength=\"12\" \
                 autocapitalize=\"characters\" spellcheck=\"false\" placeholder=\"XXXX-XXXX\" \
                 required></label>\
                 <button id=\"approve-yes\" type=\"submit\">Approve</button>\
                 <button id=\"approve-no\" type=\"button\" class=\"secondary\">Deny</button>\
                 </form></section>",
                if hidden { " hidden" } else { "" },
                escape(&l.client),
                escape(&l.client_version),
                escape(if l.requester_ip.is_empty() {
                    "an unknown address"
                } else {
                    &l.requester_ip
                }),
                escape(&ago),
                escape(&crate::siem::rfc3339(l.created_at)),
            )
        })
    };

    let body = match (&auth, pending.is_some()) {
        (Some(a), true) => format!(
            "<main id=\"app\"{login_attr} data-csrf=\"{}\">{}{done}\
             <p id=\"error\" class=\"error\" role=\"alert\"></p></main>",
            escape(&a.csrf),
            confirm(
                false,
                &format!("You are signed in as {}. ", escape(&a.member.email))
            )
            .unwrap_or_default(),
        ),
        (Some(a), false) => {
            format!(
                "<main id=\"app\" data-csrf=\"{}\"><h1>{space_name}</h1>\
                 <p>You are signed in as {}.</p>\
                 <button id=\"signout\" type=\"button\" class=\"secondary\">Sign out</button>\
                 <p id=\"error\" class=\"error\" role=\"alert\"></p></main>",
                escape(&a.csrf),
                escape(&a.member.email),
            )
        }
        (None, _) => {
            let sso = if space.oidc.is_some() {
                let target = match &pending {
                    Some(l) => format!("{}?login={}", routes::OIDC_START, escape(&l.id)),
                    None => routes::OIDC_START.to_owned(),
                };
                format!("<a class=\"button\" href=\"{target}\">Continue with single sign-on</a>")
            } else {
                String::new()
            };
            let local = if state.config.local_login {
                format!(
                    "<form id=\"signin\" autocomplete=\"on\">\
                     <label>Email<input name=\"email\" type=\"email\" autocomplete=\"username\" \
                     required></label>\
                     <label>Password<input name=\"password\" type=\"password\" \
                     autocomplete=\"current-password\" required></label>\
                     <div id=\"enroll\" hidden><p>Add this key to an authenticator app, then \
                     enter the 6-digit code it shows.</p><div id=\"enroll-secret\" \
                     class=\"secret\"></div><p id=\"enroll-url\" class=\"muted secret\"></p></div>\
                     <div id=\"totp-row\" hidden><label>Authenticator code<input name=\"totp\" \
                     inputmode=\"numeric\" autocomplete=\"one-time-code\" maxlength=\"6\">\
                     </label><button id=\"webauthn\" type=\"button\" class=\"secondary\" \
                     hidden>Use a security key instead</button></div>\
                     <button type=\"submit\" class=\"{}\">Sign in</button></form>\
                     <form id=\"newpassword\" hidden><p>Choose a new password (at least 12 \
                     characters) to replace the initial one.</p>\
                     <label>New password<input name=\"next\" type=\"password\" \
                     autocomplete=\"new-password\" minlength=\"12\" required></label>\
                     <label>Repeat it<input name=\"repeat\" type=\"password\" \
                     autocomplete=\"new-password\" minlength=\"12\" required></label>\
                     <button type=\"submit\">Change password</button></form>",
                    if sso.is_empty() { "" } else { "secondary" },
                )
            } else {
                String::new()
            };
            let intro = if pending.is_some() {
                "<p id=\"intro\">An app asks to sign in to this space. Sign in first; you will \
                 then be asked to confirm the request with the code your app shows.</p>"
            } else {
                ""
            };
            format!(
                "<main id=\"app\"{login_attr}><div id=\"signin-box\"><h1>Sign in to \
                 {space_name}</h1>{intro}{sso}{local}</div>{}{done}\
                 <p id=\"error\" class=\"error\" role=\"alert\"></p></main>",
                confirm(true, "").unwrap_or_default(),
            )
        }
    };
    Ok(html_page(
        StatusCode::OK,
        &format!("Sign in · {}", space.name),
        "",
        &body,
    ))
}

pub async fn login_asset(UrlPath(name): UrlPath<String>) -> Response {
    let (body, content_type) = match name.as_str() {
        "login.js" => (
            include_str!("../../assets/login.js"),
            "text/javascript; charset=utf-8",
        ),
        "login.css" => (
            include_str!("../../assets/login.css"),
            "text/css; charset=utf-8",
        ),
        _ => return ApiErr::not_found("asset").into_response(),
    };
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        body,
    )
        .into_response()
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// Maps a URL path to a file strictly inside `root`: only plain name
/// components survive, so `..`, absolute paths and drive prefixes cannot
/// escape, and dot-files are never served.
fn safe_join(root: &Path, url_path: &str) -> Option<PathBuf> {
    let mut out = root.to_path_buf();
    for part in Path::new(url_path.trim_start_matches('/')).components() {
        match part {
            Component::Normal(name) => {
                let name = name.to_str()?;
                if name.starts_with('.') || name.contains('\\') {
                    return None;
                }
                out.push(name);
            }
            _ => return None,
        }
    }
    Some(out)
}

/// Everything no route claims: files of the web admin, `index.html` for the
/// SPA's own routes, and a contract 404 under `/api/`.
pub async fn static_or_not_found(State(state): State<AppState>, req: Request) -> Response {
    let path = req.uri().path();
    let api = path.starts_with("/api/")
        || path.starts_with("/auth/")
        || path.starts_with("/scim/")
        || path == "/healthz"
        || path == "/readyz";
    let Some(root) = state.config.admin_dir.as_deref().filter(|_| !api) else {
        return ApiErr::not_found("route").into_response();
    };
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return ApiErr::not_found("route").into_response();
    }
    // A percent-encoded path is not decoded: bundle files have plain names.
    let wanted = safe_join(root, path).filter(|_| path != "/" && !path.contains('%'));
    let (file, is_index) = match wanted {
        Some(p) if tokio::fs::metadata(&p).await.is_ok_and(|m| m.is_file()) => (p, false),
        // A missing asset is a real 404; anything else is an SPA route.
        Some(p) if p.extension().is_some() => {
            return ApiErr::not_found("file").into_response();
        }
        _ => (root.join("index.html"), true),
    };
    match tokio::fs::read(&file).await {
        Ok(bytes) => {
            let cache = if is_index {
                "no-cache"
            } else if path.starts_with("/assets/") {
                // Vite names these by content hash.
                "public, max-age=31536000, immutable"
            } else {
                "public, max-age=3600"
            };
            (
                [
                    (header::CONTENT_TYPE, content_type(&file)),
                    (header::CACHE_CONTROL, cache),
                    (header::CONTENT_SECURITY_POLICY, CSP_APP),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => ApiErr::not_found("page").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_join_stays_inside_root() {
        let root = Path::new("/srv/admin");
        assert_eq!(
            safe_join(root, "/assets/app.js"),
            Some(PathBuf::from("/srv/admin/assets/app.js"))
        );
        assert_eq!(safe_join(root, "/"), Some(PathBuf::from("/srv/admin")));
        for bad in [
            "/../etc/passwd",
            "/a/../../b",
            "/.env",
            "/a/.git/config",
            "/a\\..\\b",
        ] {
            assert_eq!(safe_join(root, bad), None, "{bad}");
        }
    }

    #[test]
    fn escape_html() {
        assert_eq!(
            escape("<a href=\"x\">&'</a>"),
            "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;"
        );
    }
}
