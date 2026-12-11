//! Command line: `enroll`, `run`, `status`, `version`.

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::ExitCode;

use jafari_team_proto::gateway::GatewayEnrollRequest;

use crate::api::Api;
use crate::config::Config;
use crate::state::{Enrollment, StateDir};
use crate::{GATEWAY_VERSION, daemon};

pub const ENROLL_TOKEN_ENV: &str = "JAFARI_GATEWAY_ENROLL_TOKEN";

pub const USAGE: &str = "\
jafari-team-gateway — SSH gateway with session recording for Jafari Terminal Teams

Usage: jafari-team-gateway [--config FILE] <command> [options]

Commands:
  enroll     Register this gateway with the Team Server
               --server URL         https:// address of the Team Server
               --token-file FILE    the one-time enrolment token (`-` or
                                    /dev/stdin: standard input), or the
                                    environment variable
                                    JAFARI_GATEWAY_ENROLL_TOKEN
               --force              replace an existing enrolment
  run        Run the service (started by systemd)
  status     Show the enrolment and ask the Team Server for the configuration
             Exit code: 0 healthy, 1 not enrolled, 2 enrolled with a problem
  version    Print the version

  --config FILE  configuration file (default /etc/jafari-team-gateway/gateway.toml);
                 JAFARI_GATEWAY_* variables override it: SERVER, LISTEN,
                 STATE_DIR, CA_FILE, INSECURE_HTTP, MAX_SESSIONS,
                 CONNECT_TIMEOUT_SECS; JAFARI_GATEWAY_LOG sets the log filter.
";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Enroll {
        server: Option<String>,
        token_file: Option<PathBuf>,
        force: bool,
    },
    Run,
    Status,
    Version,
    Help,
}

pub fn parse(args: &[String]) -> Result<(Option<PathBuf>, Command), String> {
    let mut config = None;
    let mut rest = args.iter();
    let mut command = None;
    let mut server = None;
    let mut token_file = None;
    let mut force = false;
    while let Some(arg) = rest.next() {
        let mut value = |name: &str| {
            rest.next()
                .cloned()
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match arg.as_str() {
            "--config" => config = Some(PathBuf::from(value("--config")?)),
            "--server" => server = Some(value("--server")?),
            "--token-file" => token_file = Some(PathBuf::from(value("--token-file")?)),
            "--force" => force = true,
            "-h" | "--help" | "help" => return Ok((config, Command::Help)),
            "enroll" | "run" | "status" | "version" if command.is_none() => {
                command = Some(arg.clone());
            }
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    let command = match command.as_deref() {
        Some("enroll") => Command::Enroll {
            server,
            token_file,
            force,
        },
        Some(other) if server.is_some() || token_file.is_some() || force => {
            return Err(format!("{other} takes no --server/--token-file/--force"));
        }
        Some("run") => Command::Run,
        Some("status") => Command::Status,
        Some("version") => Command::Version,
        _ => Command::Help,
    };
    Ok((config, command))
}

fn read_token(token_file: Option<&PathBuf>) -> Result<String, String> {
    let token = match token_file {
        Some(path) if path.as_os_str() == "-" || path.as_os_str() == "/dev/stdin" => {
            let mut s = String::new();
            std::io::stdin()
                .take(4096)
                .read_to_string(&mut s)
                .map_err(|e| format!("cannot read the token from standard input: {e}"))?;
            s
        }
        Some(path) => std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?,
        None => std::env::var(ENROLL_TOKEN_ENV).map_err(|_| {
            format!("give the enrolment token with --token-file or {ENROLL_TOKEN_ENV}")
        })?,
    };
    let token = token.trim().to_owned();
    if token.is_empty() || token.len() > 512 {
        return Err("the enrolment token is empty or too long".into());
    }
    Ok(token)
}

fn hostname() -> String {
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "gateway".into())
        .chars()
        .take(128)
        .collect()
}

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("cannot start the runtime: {e}"))
}

fn enroll(
    config: &Config,
    server: Option<String>,
    token_file: Option<&PathBuf>,
    force: bool,
) -> Result<(), String> {
    let state = StateDir::new(&config.state_dir);
    if state.enrollment()?.is_some() && !force {
        return Err("already enrolled (use --force to replace the enrolment)".into());
    }
    let server = server
        .or_else(|| config.server.clone())
        .ok_or("give the Team Server address with --server")?;
    let token = read_token(token_file)?;
    let api = Api::new(&server, config.ca_file.as_deref(), config.insecure_http)
        .map_err(|e| e.to_string())?;
    let host_key = state.host_key()?;
    let request = GatewayEnrollRequest {
        token,
        hostname: hostname(),
        host_public_key: host_key
            .public_key()
            .to_openssh()
            .map_err(|e| e.to_string())?,
        version: GATEWAY_VERSION.into(),
    };
    let response = runtime()?
        .block_on(api.enroll(&request))
        .map_err(|e| format!("enrolment failed: {e}"))?;
    state.save(
        &Enrollment {
            server,
            gateway_id: response.gateway_id.clone(),
            enrolled_at: crate::unix_now(),
        },
        &response.gateway_token,
    )?;
    println!("enrolled as gateway {}", response.gateway_id);
    Ok(())
}

fn status(config: &Config) -> ExitCode {
    let state = StateDir::new(&config.state_dir);
    let enrollment = match state.enrollment() {
        Ok(Some(e)) => e,
        Ok(None) => {
            println!("not enrolled");
            return ExitCode::from(1);
        }
        Err(e) => {
            println!("cannot read the state: {e}");
            return ExitCode::from(2);
        }
    };
    println!("gateway {} at {}", enrollment.gateway_id, enrollment.server);
    let server = config.server.clone().unwrap_or(enrollment.server);
    let checked = (|| -> Result<String, String> {
        let token = state.token()?;
        let api = Api::new(&server, config.ca_file.as_deref(), config.insecure_http)
            .map_err(|e| e.to_string())?
            .with_token(&token);
        let gw = runtime()?
            .block_on(api.config())
            .map_err(|e| e.to_string())?;
        let cert = match gw.host_certificate.as_deref() {
            Some(c) => match russh::keys::Certificate::from_openssh(c.trim()) {
                Ok(c) => format!("host certificate valid until {}", c.valid_before()),
                Err(e) => format!("host certificate unreadable: {e}"),
            },
            None => "no host certificate".into(),
        };
        Ok(format!("{} ({}); {cert}", gw.name, gw.address))
    })();
    match checked {
        Ok(line) => {
            println!("{line}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            println!("problem: {e}");
            ExitCode::from(2)
        }
    }
}

pub fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (config_path, command) = match parse(&args) {
        Ok(x) => x,
        Err(e) => {
            eprintln!("{e}\n\n{USAGE}");
            return ExitCode::from(64);
        }
    };
    let filter = std::env::var("JAFARI_GATEWAY_LOG").unwrap_or_else(|_| "info".into());
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(filter))
        .with_writer(std::io::stderr)
        .try_init();
    let env: HashMap<String, String> = std::env::vars().collect();
    let config = || Config::load(config_path.as_deref(), &env);
    let result = match command {
        Command::Help => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Command::Version => {
            println!("jafari-team-gateway {GATEWAY_VERSION}");
            return ExitCode::SUCCESS;
        }
        Command::Status => {
            return match config() {
                Ok(c) => status(&c),
                Err(e) => {
                    eprintln!("{e}");
                    ExitCode::from(2)
                }
            };
        }
        Command::Enroll {
            server,
            token_file,
            force,
        } => config().and_then(|c| enroll(&c, server, token_file.as_ref(), force)),
        Command::Run => config().and_then(|c| runtime()?.block_on(daemon::run(c))),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("jafari-team-gateway: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn commands() {
        assert_eq!(parse(&args("run")).unwrap().1, Command::Run);
        let (config, cmd) = parse(&args(
            "--config /x.toml enroll --server https://t --token-file - --force",
        ))
        .unwrap();
        assert_eq!(config, Some(PathBuf::from("/x.toml")));
        assert_eq!(
            cmd,
            Command::Enroll {
                server: Some("https://t".into()),
                token_file: Some(PathBuf::from("-")),
                force: true
            }
        );
        assert_eq!(parse(&[]).unwrap().1, Command::Help);
        assert!(parse(&args("run --force")).is_err());
        assert!(parse(&args("run --bogus")).is_err());
        assert!(parse(&args("enroll --server")).is_err());
    }
}
