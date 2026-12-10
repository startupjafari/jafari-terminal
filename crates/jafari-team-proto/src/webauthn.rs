//! Phase 3: security keys and passkeys (WebAuthn) for local accounts, as a
//! second factor next to TOTP (TD-006). Additive: clients that do not know
//! these routes keep signing in with TOTP.
//!
//! Byte values (challenges, credential ids, client data, authenticator data,
//! signatures, attestation objects) travel as **base64url without padding**.
//! The options objects are what `navigator.credentials.create()` /
//! `.get()` take as `publicKey` once those fields are decoded to bytes.
//!
//! # Sign-in
//!
//! 1. `POST LOGIN_LOCAL` with email and password (no `totp`). When the
//!    account has security keys, the `totp_required` answer also carries
//!    [`crate::server_ext::LocalLoginResponse::webauthn`] (a challenge, valid
//!    5 minutes, usable once).
//! 2. The browser asks the key to sign it, then `POST`
//!    [`routes::LOGIN_WEBAUTHN`] with [`WebauthnLoginRequest`]: the answer is
//!    the same as `LOGIN_LOCAL` after a right TOTP code (`ok` with the
//!    session cookie, or `confirm_required` for a pending Terminal login).
//!    The TOTP code keeps working in place of the key.
//!
//! # Managing one's own keys (signed in, browser session)
//!
//! Registering needs the browser session cookie (not a bearer token, not a
//! console session opened from Terminal) and a current TOTP code. At most
//! [`MAX_KEYS`] keys per member. An administrator's reset of the second
//! factor (`resetTotp`) removes every key as well.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub mod routes {
    /// `POST` [`super::WebauthnLoginRequest`] →
    /// [`crate::server_ext::LocalLoginResponse`]. No session.
    pub const LOGIN_WEBAUTHN: &str = "/api/v1/auth/local/webauthn";
    /// `GET` → `[`[`super::WebauthnKey`]`]`: the caller's own keys. Session.
    pub const MY_KEYS: &str = "/api/v1/me/webauthn";
    /// `POST` [`super::WebauthnRegisterStart`] →
    /// [`super::WebauthnRegistrationChallenge`]. Browser session + CSRF.
    pub const REGISTER_START: &str = "/api/v1/me/webauthn/register/start";
    /// `POST` [`super::WebauthnRegisterFinish`] → [`super::WebauthnKey`].
    /// Browser session + CSRF.
    pub const REGISTER_FINISH: &str = "/api/v1/me/webauthn/register/finish";
    /// `DELETE` → 204. Session (+ CSRF for the cookie).
    pub const MY_KEY: &str = "/api/v1/me/webauthn/{id}";
}

/// Most security keys one member may register.
pub const MAX_KEYS: usize = 10;

/// A registered security key, as its owner sees it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnKey {
    pub id: String,
    pub name: String,
    /// `ES256` or `EdDSA`.
    pub algorithm: String,
    /// The key verified the person (PIN or biometrics) when registered.
    pub user_verified: bool,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number | null")]
    pub last_used_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnRegisterStart {
    /// A current code from the member's authenticator app.
    pub totp: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnRelyingParty {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnUserEntity {
    /// base64url user handle (opaque).
    pub id: String,
    pub name: String,
    pub display_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnCredentialParam {
    /// Always `public-key`.
    #[serde(rename = "type")]
    pub kind: String,
    /// COSE algorithm: −8 (EdDSA) or −7 (ES256).
    pub alg: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnCredentialDescriptor {
    /// Always `public-key`.
    #[serde(rename = "type")]
    pub kind: String,
    /// base64url credential id.
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnAuthenticatorSelection {
    /// `required` or `preferred`.
    pub user_verification: String,
    /// `discouraged`: a key is a second factor here, not a username.
    pub resident_key: String,
    pub require_resident_key: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnCreationOptions {
    /// base64url.
    pub challenge: String,
    pub rp: WebauthnRelyingParty,
    pub user: WebauthnUserEntity,
    pub pub_key_cred_params: Vec<WebauthnCredentialParam>,
    /// Milliseconds.
    pub timeout: u32,
    /// Always `none`: attestation is not verified.
    pub attestation: String,
    pub authenticator_selection: WebauthnAuthenticatorSelection,
    /// The member's keys already registered.
    pub exclude_credentials: Vec<WebauthnCredentialDescriptor>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnRegistrationChallenge {
    pub public_key: WebauthnCreationOptions,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnRequestOptions {
    /// base64url.
    pub challenge: String,
    pub rp_id: String,
    /// Milliseconds.
    pub timeout: u32,
    /// `required` or `preferred`.
    pub user_verification: String,
    pub allow_credentials: Vec<WebauthnCredentialDescriptor>,
}

/// With `totp_required`, for an account with security keys.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnLoginChallenge {
    pub public_key: WebauthnRequestOptions,
}

/// `AuthenticatorAttestationResponse`, base64url fields.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "team/")]
pub struct WebauthnAttestationResponse {
    #[serde(rename = "clientDataJSON")]
    pub client_data_json: String,
    #[serde(rename = "attestationObject")]
    pub attestation_object: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnRegistrationCredential {
    /// base64url credential id (`PublicKeyCredential.id`).
    pub id: String,
    pub response: WebauthnAttestationResponse,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnRegisterFinish {
    /// What the member calls the key (`YubiKey 5C`), 1–64 characters.
    pub name: String,
    pub credential: WebauthnRegistrationCredential,
}

/// `AuthenticatorAssertionResponse`, base64url fields.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "team/")]
pub struct WebauthnAssertionResponse {
    #[serde(rename = "clientDataJSON")]
    pub client_data_json: String,
    #[serde(rename = "authenticatorData")]
    pub authenticator_data: String,
    pub signature: String,
    #[serde(default, rename = "userHandle")]
    #[ts(optional)]
    pub user_handle: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnAssertionCredential {
    /// base64url credential id.
    pub id: String,
    pub response: WebauthnAssertionResponse,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "team/")]
pub struct WebauthnLoginRequest {
    pub email: String,
    pub credential: WebauthnAssertionCredential,
    /// The pending Terminal/CLI login, exactly as given to `LOGIN_LOCAL`.
    #[serde(default)]
    #[ts(optional)]
    pub login: Option<String>,
}
