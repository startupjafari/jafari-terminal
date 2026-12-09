//! One error type for every handler: a status, the stable machine code of the
//! contract (`ApiError::code`) and an English message.

use axum::Json;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use jafari_team_proto::ApiError;

use crate::crypto::CryptoError;
use crate::store::StoreError;

#[derive(Debug)]
pub struct ApiErr {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub retry_after_secs: Option<i64>,
}

pub type ApiResult<T> = Result<T, ApiErr>;

impl ApiErr {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            retry_after_secs: None,
        }
    }

    pub fn unauthorized() -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", "sign in first")
    }
    pub fn bad_credentials() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "wrong email, password or code",
        )
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden", message)
    }
    pub fn not_found(what: &str) -> Self {
        Self::new(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("{what} not found"),
        )
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid", message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, "conflict", message)
    }
    pub fn device_pending() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "device_pending",
            "this device waits for an administrator's approval",
        )
    }
    pub fn device_disabled() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "device_disabled",
            "this device has been disabled",
        )
    }
    pub fn no_access(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "no_access", message)
    }
    pub fn proof_rejected() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "proof_rejected",
            "the device proof was rejected",
        )
    }
    /// The session is bound to one device and was used with another.
    pub fn device_mismatch() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "device_mismatch",
            "this session belongs to another device; sign in again on this one",
        )
    }
    /// The space switched the Terminal → web admin hand-off off.
    pub fn handoff_disabled() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "handoff_disabled",
            "opening the console from the app is switched off in this space; sign in to it in the browser",
        )
    }
    pub fn not_ready() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "not_ready",
            "the server is not ready",
        )
    }
    pub fn rate_limited(retry_after_secs: i64) -> Self {
        Self {
            retry_after_secs: Some(retry_after_secs.max(1)),
            ..Self::new(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "too many attempts, try again later",
            )
        }
    }
    /// The cause goes to the server log only; clients get no internals.
    pub fn internal(cause: impl std::fmt::Display) -> Self {
        tracing::error!(error = %cause, "internal error");
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "internal server error",
        )
    }
}

impl IntoResponse for ApiErr {
    fn into_response(self) -> Response {
        let body = ApiError {
            code: self.code.to_owned(),
            message: self.message,
        };
        let mut response = (self.status, Json(body)).into_response();
        if let Some(secs) = self.retry_after_secs
            && let Ok(v) = HeaderValue::from_str(&secs.to_string())
        {
            response.headers_mut().insert(header::RETRY_AFTER, v);
        }
        response
    }
}

impl From<StoreError> for ApiErr {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::Conflict(what) => {
                Self::conflict(format!("already exists or still in use ({what})"))
            }
            StoreError::Db(_) => Self::internal(e),
        }
    }
}

impl From<CryptoError> for ApiErr {
    fn from(e: CryptoError) -> Self {
        Self::internal(e)
    }
}

impl From<jafari_team_ca::CaError> for ApiErr {
    fn from(e: jafari_team_ca::CaError) -> Self {
        Self::internal(e)
    }
}
