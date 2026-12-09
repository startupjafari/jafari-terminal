//! Additions to the v1 contract made while implementing the Team Server:
//! pieces the browser side of a login needs (local account steps, approving a
//! pending login, CSRF for the session cookie) and two admin inputs.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub mod routes {
    /// `POST` [`super::LocalPasswordChangeRequest`] → 204. No session needed:
    /// the current password (and TOTP once enrolled) authenticates it.
    pub const LOCAL_PASSWORD: &str = "/api/v1/auth/local/password";
    /// `POST` [`super::LoginApproveRequest`] → 204. Browser session only.
    pub const LOGIN_APPROVE: &str = "/api/v1/auth/login/approve";
    /// `GET` → [`super::CsrfToken`] for the current session.
    pub const CSRF: &str = "/api/v1/auth/csrf";
    /// `POST` [`super::ResetCredentialsRequest`] → `Member`.
    pub const ADMIN_MEMBER_RESET: &str = "/api/v1/admin/members/{id}/reset-credentials";
}

/// Header every state-changing request authenticated by the session cookie
/// must carry (bearer-token requests do not need it).
pub const CSRF_HEADER: &str = "x-csrf-token";
/// Name of the HttpOnly session cookie of the web admin.
pub const SESSION_COOKIE: &str = "jts_session";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "team/")]
pub enum LocalLoginStatus {
    /// Signed in: the session cookie is set, `csrf_token` is present.
    Ok,
    /// The pending Terminal/CLI login named in the request is approved; no
    /// browser session is created.
    Approved,
    /// Repeat the request with `totp`.
    TotpRequired,
    /// First login: add `totp_enrollment.secret` to an authenticator app and
    /// repeat the request with a code from it.
    TotpEnrollRequired,
    /// The password is an initial one: change it with `LOCAL_PASSWORD`, then
    /// log in again.
    PasswordChangeRequired,
}

/// Answer of `POST /api/v1/auth/local` (HTTP 200 for every status here; wrong
/// credentials are a 401 `ApiError`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LocalLoginResponse {
    pub status: LocalLoginStatus,
    pub totp_enrollment: Option<TotpEnrollment>,
    pub csrf_token: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct TotpEnrollment {
    /// Base32 secret for manual entry.
    pub secret: String,
    /// `otpauth://totp/…` for a QR code.
    pub otpauth_url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LocalPasswordChangeRequest {
    pub email: String,
    pub current_password: String,
    pub new_password: String,
    /// Required once the member has enrolled a second factor.
    pub totp: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct LoginApproveRequest {
    /// `loginId` of the pending login (the `login` query value of the page).
    pub login: String,
    /// `false` denies it.
    pub approve: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct CsrfToken {
    pub csrf_token: String,
}

/// Body of `POST`/`PUT` on server groups (`ServerGroup` without its id).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ServerGroupInput {
    pub name: String,
    /// Defaults to `grp-<name as a slug>`.
    pub principal: Option<String>,
}

/// New initial password for a local account; also clears its TOTP enrolment
/// and ends its sessions (lost phone, forgotten password).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ResetCredentialsRequest {
    pub initial_password: String,
}
