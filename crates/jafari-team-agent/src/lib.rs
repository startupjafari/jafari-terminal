//! Jafari Terminal Teams agent (docs/teams/ARCHITECTURE.md §2, §3.3, §3.4).
//!
//! A small root service on a target Linux server. It makes outgoing HTTPS
//! requests to the Team Server and nothing else on the network:
//!
//! - [`apply`] writes what the Team Server's [`AgentBundle`] says — the user
//!   CA, the principals file of every OS user, the revocation list and the
//!   host certificate — and one sshd drop-in that points sshd at them. Every
//!   file is written atomically; the sshd configuration is checked with
//!   `sshd -t` before sshd is reloaded and rolled back when the check fails.
//! - [`sshlog`] and [`follow`] read sshd's own log (journald or a syslog
//!   file) and turn it into [`SshdEvent`]s; [`spool`] keeps them on disk
//!   until the Team Server has them.
//! - [`daemon`] is the loop: poll the bundle, apply it, report.
//!
//! Threat T11 (a compromised agent or a hostile answer): the agent never
//! opens a listening socket and never runs anything the Team Server sends.
//! The only programs it starts are `sshd -t/-T/-V`, `systemctl`, `kill`,
//! `journalctl`, `date` and `hostname`, with arguments built here; text from
//! a bundle only ever becomes file content, after validation ([`bundle`]).
//!
//! Every path derives from one root prefix ([`paths::Paths`]), so the whole
//! agent runs in a temporary directory without privileges in tests.
//!
//! [`AgentBundle`]: jafari_team_proto::AgentBundle
//! [`SshdEvent`]: jafari_team_proto::SshdEvent

pub mod apply;
pub mod bundle;
pub mod cli;
pub mod daemon;
pub mod follow;
pub mod fsutil;
pub mod http;
pub mod krl;
pub mod log;
pub mod paths;
pub mod spool;
pub mod sshlog;
pub mod state;
pub mod system;
pub mod timeutil;

/// Version reported to the Team Server.
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
