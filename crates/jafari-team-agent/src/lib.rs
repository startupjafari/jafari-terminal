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
//! - [`terminate`] ends the live sessions of a certificate or key that a
//!   newer revocation list names: the per-session sshd process, identified
//!   through [`proc`] and checked again immediately before every signal.
//! - [`enforce`] is certificates-only enforcement: no passwords and no
//!   personal keys once certificate login is known to work here.
//! - [`daemon`] is the loop: poll the bundle, apply it, check the live
//!   sessions, report.
//!
//! Threat T11 (a compromised agent or a hostile answer): the agent never
//! opens a listening socket and never runs anything the Team Server sends.
//! What a hostile Team Server *can* do through a bundle is what the bundle
//! is for — decide who may log in — and, since sessions of revoked
//! credentials are ended, end the sessions of the certificates and keys it
//! lists; it cannot name a process, a signal or a file.
//! The only programs it starts are `sshd -t/-T/-V`, `systemctl`, `kill`,
//! `journalctl`, `date` and `hostname`, with arguments built here; text from
//! a bundle only ever becomes file content, after validation ([`bundle`]).
//!
//! Every path derives from one root prefix ([`paths::Paths`]), so the whole
//! agent runs in a temporary directory without privileges in tests.
//!
//! [`AgentBundle`]: jafari_team_proto::AgentBundle
//! [`SshdEvent`]: jafari_team_proto::SshdEvent
//!
//! The agent is a Linux service: on other systems this crate is empty, so
//! workspace-wide builds and tests still pass there.
#![cfg(unix)]

pub mod apply;
pub mod bundle;
pub mod cli;
pub mod daemon;
pub mod enforce;
pub mod follow;
pub mod fsutil;
pub mod http;
pub mod krl;
pub mod log;
pub mod paths;
pub mod proc;
pub mod spool;
pub mod sshlog;
pub mod state;
pub mod system;
pub mod terminate;
pub mod timeutil;

/// Version reported to the Team Server.
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
