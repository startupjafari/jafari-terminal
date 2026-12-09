//! Jafari Terminal Teams server (docs/teams/ARCHITECTURE.md).
//!
//! Members sign in (OIDC or local accounts with TOTP), register device keys
//! and receive short-lived SSH user certificates decided by access policies;
//! agents on target servers fetch the trust material and the revocation list;
//! everything security-relevant lands in a hash-chained audit log.
//!
//! Nodes are stateless (TD-011): all state is behind [`store::Store`], which
//! is PostgreSQL in production.

pub mod audit;
pub mod ca;
pub mod config;
pub mod crypto;
pub mod domain;
pub mod error;
pub mod http;
pub mod model;
pub mod password;
pub mod policy;
pub mod setup;
pub mod siem;
pub mod store;

#[cfg(test)]
mod tests;

use std::ops::Deref;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::config::Config;
use crate::crypto::SecretBox;
use crate::store::Store;

pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Wall clock in Unix seconds. Tests move it forward instead of sleeping.
#[derive(Clone, Debug, Default)]
pub struct Clock {
    offset: Arc<AtomicI64>,
}

impl Clock {
    pub fn now(&self) -> i64 {
        let real = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        real + self.offset.load(Ordering::Relaxed)
    }

    pub fn advance(&self, secs: i64) {
        self.offset.fetch_add(secs, Ordering::Relaxed);
    }
}

#[allow(missing_debug_implementations)] // holds the secret box and CA signers
pub struct Inner {
    pub store: Arc<dyn Store>,
    pub config: Config,
    pub secrets: SecretBox,
    pub clock: Clock,
    pub signers: ca::Signers,
    /// Outbound HTTPS: the identity provider and the SIEM webhook.
    pub http: reqwest::Client,
    pub oidc: http::oidc::ProviderCache,
}

/// Shared by every request handler and background worker of one node.
#[derive(Clone)]
pub struct AppState(Arc<Inner>);

impl Deref for AppState {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}

impl std::fmt::Debug for AppState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppState")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl AppState {
    pub fn new(store: Arc<dyn Store>, config: Config) -> Result<Self, String> {
        let secrets = SecretBox::from_secret(&config.secret).map_err(|e| e.to_string())?;
        let http = reqwest::Client::builder()
            .user_agent(concat!("jafari-team-server/", env!("CARGO_PKG_VERSION")))
            .timeout(std::time::Duration::from_secs(15))
            .connect_timeout(std::time::Duration::from_secs(5))
            // Tokens and ID tokens are never fetched through a redirect.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("HTTP client: {e}"))?;
        Ok(Self(Arc::new(Inner {
            store,
            config,
            secrets,
            clock: Clock::default(),
            signers: ca::Signers::default(),
            http,
            oidc: Default::default(),
        })))
    }

    pub fn now(&self) -> i64 {
        self.clock.now()
    }
}
