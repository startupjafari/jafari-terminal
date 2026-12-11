//! Jafari Terminal Core — the application core shared by Jafari Terminal Desktop and Jafari Terminal CLI.
//!
//! The UI never touches sockets, processes or secrets; it calls into this
//! crate through a thin adapter (Tauri commands in Desktop). Nothing here
//! depends on Tauri (ADR-0009).

#![forbid(unsafe_code)]

pub mod bench;
pub mod control;
mod core;
pub mod danger;
pub mod diagnostics;
mod error;
pub mod events;
pub mod files;
pub mod flow;
mod hostkeys;
pub mod hostprobe;
pub mod logging;
pub mod paths;
pub mod platform;
pub mod remote;
pub mod session;
pub mod sshconfig;
pub mod team;
pub mod tunnels;
pub mod update;

pub use crate::core::{AppInfo, Core, CoreOptions, ImportReport};
pub use error::{CoreError, CoreResult, ErrorPayload};
pub use events::{CoreEvent, EventBus};
pub use jafari_pty as pty;
pub use jafari_security as security;
pub use jafari_sftp as sftp;
pub use jafari_ssh as ssh;
pub use jafari_storage as storage;
pub use logging::Sensitive;
pub use paths::Paths;
pub use session::{SessionInfo, SessionKind, SessionManager, SessionState};
