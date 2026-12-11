//! Jafari Terminal CLI — the `jafari` command (spec Phase 9, ADR-0010).
//!
//! A thin front end on the shared Jafari Terminal Core: profiles, workspaces, tunnels
//! and diagnostics come from the same database and code as the Desktop.
//! Passwords are never accepted as arguments (threat model T6): they come
//! from ssh-agent, the keychain/vault, a no-echo prompt or `--password-stdin`.

#![forbid(unsafe_code)]

mod auth;
mod cli;
mod connect;
mod desktop;
mod escape;
mod exit;
mod lookup;
mod output;
mod prompt;
mod team;
mod tunnel;

use std::process::ExitCode;
use std::sync::Arc;

use clap::Parser;
use jafari_core::control::{self, ControlRequest};
use jafari_core::{Core, CoreOptions, Paths};

use crate::cli::{Cli, Command, ListWhat, TeamCmd, TunnelCmd, WorkspaceCmd};
use crate::exit::CliError;

fn main() -> ExitCode {
    let cli = Cli::parse();
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("jafari: cannot start: {e}");
            return ExitCode::from(exit::FAILURE);
        }
    };
    let code = match rt.block_on(run(cli)) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("jafari: {}", e.message);
            e.code
        }
    };
    // A blocked stdin reader thread must not keep the process alive.
    rt.shutdown_timeout(std::time::Duration::from_millis(500));
    ExitCode::from(code)
}

/// Opens the shared core (same data directory as Jafari Terminal Desktop).
fn open_core(paths: &Paths) -> Result<Arc<Core>, CliError> {
    let options = CoreOptions {
        // Only the Desktop may decide that "connected" history rows are
        // leftovers of a crash: they may be its live sessions.
        recover_history: false,
        ..CoreOptions::for_paths(paths)
    };
    Core::open_with(paths.clone(), options).map_err(CliError::from)
}

async fn run(cli: Cli) -> Result<u8, CliError> {
    let paths = Paths::detect()?;
    paths.ensure()?;
    let _log =
        jafari_core::logging::init_for(&paths.log_dir, "jafari-terminal-cli", "info", false).ok();
    tracing::info!(command = ?cli.command.name(), "jafari");

    match cli.command {
        Command::List { what, json } => {
            let core = open_core(&paths)?;
            output::list(&core, what.unwrap_or(ListWhat::Profiles), json).await?;
            Ok(exit::OK)
        }
        Command::Connect {
            profile,
            password_stdin,
            save_password,
            accept_host_key,
        } => {
            let core = open_core(&paths)?;
            let profiles = core.list_profiles().await?;
            let p = lookup::find(&profiles, &profile, "profile", |p| &p.id, |p| &p.name)?.clone();
            let jump = match &p.jump_profile_id {
                Some(j) => profiles.iter().find(|x| &x.id == j).cloned(),
                None => None,
            };
            connect::run(
                core,
                connect::Target::Profile {
                    profile: Box::new(p),
                    jump: jump.map(Box::new),
                },
                connect::ConnectOptions {
                    password_stdin,
                    save_password,
                    auth: auth::AuthOptions { accept_host_key },
                },
            )
            .await
        }
        Command::Sessions { json } => {
            let data = control::request(&paths, &ControlRequest::Sessions).await?;
            output::sessions(&data, json);
            Ok(exit::OK)
        }
        Command::Workspace(WorkspaceCmd::List { json }) => {
            let core = open_core(&paths)?;
            output::list(&core, ListWhat::Workspaces, json).await?;
            Ok(exit::OK)
        }
        Command::Workspace(WorkspaceCmd::Open { name }) => {
            let core = open_core(&paths)?;
            let all = core.list_workspaces().await?;
            let ws = lookup::find(
                &all.iter()
                    .filter(|w| w.kind == "named")
                    .cloned()
                    .collect::<Vec<_>>(),
                &name,
                "workspace",
                |w| &w.id,
                |w| &w.name,
            )?
            .clone();
            desktop::open_workspace(&paths, &ws.id, &ws.name).await
        }
        Command::Tunnel(TunnelCmd::List { json }) => {
            let core = open_core(&paths)?;
            tunnel::list(&core, &paths, json).await
        }
        Command::Tunnel(TunnelCmd::Start {
            name,
            foreground,
            password_stdin,
            accept_host_key,
        }) => {
            let core = open_core(&paths)?;
            tunnel::start(
                core,
                &paths,
                &name,
                tunnel::StartOptions {
                    foreground,
                    password_stdin,
                    auth: auth::AuthOptions { accept_host_key },
                },
            )
            .await
        }
        Command::Tunnel(TunnelCmd::Stop { name }) => {
            let core = open_core(&paths)?;
            tunnel::stop(&core, &paths, &name).await
        }
        Command::Diagnose { profile, json } => {
            let core = open_core(&paths)?;
            let profiles = core.list_profiles().await?;
            let p = lookup::find(&profiles, &profile, "profile", |p| &p.id, |p| &p.name)?;
            let probe = core.probe_profile(p.id.clone()).await?;
            Ok(output::probe(&probe, json))
        }
        Command::Team(cmd) => {
            let core = open_core(&paths)?;
            core.team().set_client_kind("cli");
            match cmd {
                TeamCmd::Login { url } => team::login(&core, &url).await,
                TeamCmd::Status { json } => team::status(&core, json).await,
                TeamCmd::Servers { refresh, json } => team::servers(&core, refresh, json).await,
                TeamCmd::Connect { server, user, via } => {
                    team::connect(core, &server, user, via).await
                }
                TeamCmd::Prepare {
                    profile,
                    server,
                    yes,
                    plan,
                    no_sudo,
                    ask_sudo_password,
                    sudo_password_stdin,
                    accept_host_key,
                    json,
                } => {
                    team::prepare(
                        core,
                        team::PrepareArgs {
                            profile,
                            server,
                            yes,
                            plan_only: plan,
                            no_sudo,
                            ask_sudo_password,
                            sudo_password_stdin,
                            accept_host_key,
                            json,
                        },
                    )
                    .await
                }
                TeamCmd::Logout => team::logout(&core).await,
                TeamCmd::Admin => team::admin(&core).await,
                TeamCmd::Access(cmd) => team::access(&core, cmd).await,
            }
        }
    }
}
