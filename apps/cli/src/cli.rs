//! Command line grammar. There is deliberately no option that takes a
//! password or passphrase (threat model T6).

use clap::{Parser, Subcommand, ValueEnum};

#[derive(Debug, Parser)]
#[command(
    name = "jafari",
    version,
    about = "Jafari Terminal CLI — SSH sessions, workspaces and tunnels of Jafari Terminal from the terminal",
    long_about = "Jafari Terminal CLI works on the same profiles, known hosts, vault and workspaces as \
                  Jafari Terminal Desktop. `sessions`, `workspace open` and tunnels without \
                  --foreground talk to the running Desktop.\n\n\
                  Exit codes: 0 ok · 1 failure · 2 usage · 3 not found · 4 connection · \
                  5 authentication (also: not signed in to the team, device not approved) · \
                  6 host key · 7 Desktop not running · 130 interrupted. \
                  `connect` exits with the remote shell's status.",
    after_help = "Data directory: the Desktop's, or $JAFARI_TERMINAL_HOME, or Portable Mode \
                  (a `jafari-terminal-portable` file next to the executable)."
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// List saved profiles (default), workspaces, tunnels, snippets or known hosts
    List {
        #[arg(value_enum)]
        what: Option<ListWhat>,
        /// Machine-readable output
        #[arg(long)]
        json: bool,
    },
    /// Open an SSH session to a saved profile in this terminal (`~.` disconnects)
    Connect {
        /// Profile name or id
        profile: String,
        /// Read the password from the first line of stdin (for scripts)
        #[arg(long)]
        password_stdin: bool,
        /// Save a typed password in the keychain/vault after a successful login
        #[arg(long)]
        save_password: bool,
        /// Trust an unknown host key only if its fingerprint is exactly this (SHA256:…)
        #[arg(long, value_name = "FINGERPRINT")]
        accept_host_key: Option<String>,
    },
    /// Sessions open in the running Jafari Terminal Desktop
    Sessions {
        #[arg(long)]
        json: bool,
    },
    /// Saved workspaces
    #[command(subcommand)]
    Workspace(WorkspaceCmd),
    /// SSH tunnels
    #[command(subcommand)]
    Tunnel(TunnelCmd),
    /// Check DNS, TCP, the SSH server, its host key and login methods of a profile (no login)
    Diagnose {
        /// Profile name or id
        profile: String,
        #[arg(long)]
        json: bool,
    },
    /// Team space: sign in, the team's servers, connect with the team certificate
    #[command(subcommand)]
    Team(TeamCmd),
}

#[derive(Debug, Subcommand)]
pub enum TeamCmd {
    /// Sign in to a team space: prints a page to open in the browser and waits for approval
    Login {
        /// Address of the Team Server (https://team.example.com)
        url: String,
    },
    /// Who is signed in, this device, the certificate and the Team Server's reachability
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Servers of the team catalog you may connect to
    Servers {
        /// Ask the Team Server first instead of showing the cached list
        #[arg(long)]
        refresh: bool,
        #[arg(long)]
        json: bool,
    },
    /// Open an SSH session to a team server in this terminal (`~.` disconnects)
    Connect {
        /// Server name or id from `jafari team servers`
        server: String,
        /// OS user to log in as (needed when the catalog allows several)
        #[arg(long, short = 'u', value_name = "OS_USER")]
        user: Option<String>,
    },
    /// Sign out: removes the device key, the certificate and the cached catalog from this computer
    Logout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ListWhat {
    Profiles,
    Workspaces,
    Tunnels,
    Snippets,
    #[value(name = "known-hosts")]
    KnownHosts,
}

#[derive(Debug, Subcommand)]
pub enum WorkspaceCmd {
    /// List saved workspaces
    List {
        #[arg(long)]
        json: bool,
    },
    /// Open a workspace in Jafari Terminal Desktop (starting it if needed)
    Open {
        /// Workspace name or id
        name: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum TunnelCmd {
    /// List tunnels and, if Jafari Terminal Desktop runs, their state
    List {
        #[arg(long)]
        json: bool,
    },
    /// Start a tunnel: in Jafari Terminal Desktop if it runs, else here until Ctrl+C
    Start {
        /// Tunnel name or id
        name: String,
        /// Run in this process until Ctrl+C even if Jafari Terminal Desktop runs
        #[arg(long)]
        foreground: bool,
        /// Read the SSH password from the first line of stdin
        #[arg(long)]
        password_stdin: bool,
        /// Trust an unknown host key only if its fingerprint is exactly this
        #[arg(long, value_name = "FINGERPRINT")]
        accept_host_key: Option<String>,
    },
    /// Stop a tunnel running in Jafari Terminal Desktop
    Stop {
        /// Tunnel name or id
        name: String,
    },
}

impl Command {
    pub fn name(&self) -> &'static str {
        match self {
            Self::List { .. } => "list",
            Self::Connect { .. } => "connect",
            Self::Sessions { .. } => "sessions",
            Self::Workspace(_) => "workspace",
            Self::Tunnel(_) => "tunnel",
            Self::Diagnose { .. } => "diagnose",
            Self::Team(_) => "team",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn grammar_is_consistent() {
        Cli::command().debug_assert();
    }

    #[test]
    fn no_option_takes_a_secret() {
        fn walk(c: &clap::Command) {
            for a in c.get_arguments() {
                let id = a.get_id().as_str().to_ascii_lowercase();
                let takes_value = a.get_action().takes_values();
                assert!(
                    !(takes_value
                        && ["password", "passphrase", "token", "secret", "key"]
                            .iter()
                            .any(|w| id.replace("accept_host_key", "").contains(w))),
                    "{} --{id} would put a secret in argv",
                    c.get_name()
                );
            }
            for s in c.get_subcommands() {
                walk(s);
            }
        }
        walk(&Cli::command());
    }

    #[test]
    fn parses_examples() {
        let c = Cli::try_parse_from(["jafari", "connect", "prod", "--password-stdin"]).unwrap();
        assert!(matches!(
            c.command,
            Command::Connect {
                password_stdin: true,
                ..
            }
        ));
        let c = Cli::try_parse_from(["jafari", "list", "known-hosts", "--json"]).unwrap();
        assert!(matches!(
            c.command,
            Command::List {
                what: Some(ListWhat::KnownHosts),
                json: true
            }
        ));
        assert!(Cli::try_parse_from(["jafari", "connect", "prod", "--password", "x"]).is_err());
        assert!(Cli::try_parse_from(["jafari", "tunnel", "stop"]).is_err());
        let c = Cli::try_parse_from(["jafari", "team", "connect", "web-01", "-u", "deploy"]);
        assert!(matches!(
            c.unwrap().command,
            Command::Team(TeamCmd::Connect { user: Some(u), .. }) if u == "deploy"
        ));
        let c = Cli::try_parse_from(["jafari", "team", "servers", "--refresh", "--json"]).unwrap();
        assert!(matches!(
            c.command,
            Command::Team(TeamCmd::Servers {
                refresh: true,
                json: true
            })
        ));
        assert!(Cli::try_parse_from(["jafari", "team", "login"]).is_err());
        // No token, key or code is ever taken from the command line.
        assert!(Cli::try_parse_from(["jafari", "team", "login", "u", "--token", "x"]).is_err());
    }
}
