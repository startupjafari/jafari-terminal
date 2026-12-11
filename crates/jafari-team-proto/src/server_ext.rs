//! Additions to the v1 contract made while implementing the Team Server:
//! pieces the browser side of a login needs (local account steps, approving a
//! pending login, CSRF for the session cookie) and two admin inputs.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub mod routes {
    /// `POST` [`super::LocalPasswordChangeRequest`] → 204. No session needed:
    /// the current password (and TOTP once enrolled) authenticates it.
    pub const LOCAL_PASSWORD: &str = "/api/v1/auth/local/password";
    /// `POST` [`super::LoginApproveRequest`] → 204. Authenticated by the
    /// browser session (cookie + CSRF header) or, right after a local sign-in
    /// for a pending login, by `approvalToken`. Approving needs `userCode`;
    /// five wrong codes deny the login. Rate-limited per member.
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
    /// Not answered since phase 2 (a sign-in alone approves nothing; see
    /// `ConfirmRequired`). Kept for older clients of the type.
    Approved,
    /// Repeat the request with `totp`.
    TotpRequired,
    /// First login: add `totp_enrollment.secret` to an authenticator app and
    /// repeat the request with a code from it.
    TotpEnrollRequired,
    /// Phase 2: the credentials are right and a Terminal/CLI login is
    /// pending. Nothing is approved yet: show the confirmation screen and
    /// send [`LoginApproveRequest`] with `approval_token` and the user code
    /// the person typed. No browser session is created.
    ConfirmRequired,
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
    /// With `confirm_required`: a one-time secret (10 minutes) that lets this
    /// browser answer the pending login once.
    #[serde(default)]
    #[ts(optional)]
    pub approval_token: Option<String>,
    /// Phase 3: with `totp_required`, when the account has security keys —
    /// sign the challenge and send it to `webauthn::routes::LOGIN_WEBAUTHN`
    /// instead of a TOTP code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub webauthn: Option<crate::webauthn::WebauthnLoginChallenge>,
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
    /// The code the person's Terminal shows, typed by them. Required to
    /// approve; case, spaces and the dash do not matter.
    #[serde(default)]
    #[ts(optional)]
    pub user_code: Option<String>,
    /// From `LocalLoginResponse::approval_token`, when there is no browser
    /// session.
    #[serde(default)]
    #[ts(optional)]
    pub approval_token: Option<String>,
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

/// Resets credentials of a local account and ends its sessions.
///
/// Phase 2: the two factors are reset separately, so that an administrator
/// cannot sign in as the member with one call: a new initial password keeps
/// the member's TOTP, and `reset_totp` (lost phone) keeps the password the
/// administrator does not know. Resetting both (in one call, or one after the
/// other within 24 hours) is a full reset: it raises a notification, the
/// first sign-in after it is audited as such, and with four-eyes on it needs
/// a second approver (as does any reset of an admin or owner): the answer is
/// then `202` with a `phase2::PendingChange`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct ResetCredentialsRequest {
    /// New initial password (the member must change it); empty = keep the
    /// current password.
    pub initial_password: String,
    /// Clear the TOTP enrolment: the member enrols again at their next
    /// sign-in. Absent = `false`.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub reset_totp: bool,
}
