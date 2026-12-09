//! Jafari Terminal Teams SSH gateway (phase 3, docs/teams/ARCHITECTURE.md,
//! TD-030…TD-035).
//!
//! ```text
//! Terminal / ssh ──SSH (team user certificate)──▶ gateway ──SSH (session certificate)──▶ target
//! ```
//!
//! - [`relay`] is the SSH server side. It accepts **only** OpenSSH user
//!   certificates of the team's user CA, reads the target from the user
//!   name (`<os-user>%<server>`, see [`username`]) and refuses port
//!   forwarding, agent forwarding, X11 and unknown subsystems — each refusal
//!   is reported to the Team Server and lands in its audit log.
//! - Every connection is authorised by the Team Server ([`api`]): it checks
//!   the member, the device, the policy and grants and the revocation list
//!   again and signs a five-minute certificate for a key generated here for
//!   this one session; the certificate's only principal opens just this OS
//!   user on just this server, and its `source-address` is the gateway's
//!   egress address.
//! - [`target`] connects to the target with that certificate and accepts
//!   the target only with a host certificate of the team's host CA — no
//!   trust on first use.
//! - [`record`] writes asciicast v2 and uploads it in chunks while the
//!   session runs (bounded memory: a full upload queue slows the session
//!   down instead of growing).
//! - [`session`] keeps the live sessions: deadline, idle limit, and the
//!   heartbeat through which the Team Server ends sessions of revoked
//!   certificates, disabled members or devices.
//! - [`daemon`] glues it together; [`cli`] is the command line.
//!
//! The gateway holds no CA key and decides nothing on its own: without the
//! Team Server no session starts.

pub mod api;
pub mod cli;
pub mod config;
pub mod daemon;
pub mod record;
pub mod relay;
pub mod session;
pub mod state;
pub mod target;
pub mod username;

/// Version reported to the Team Server.
pub const GATEWAY_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Seconds since the Unix epoch.
pub fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}
