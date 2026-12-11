//! `jafari-team-agent`: see the library crate for what it does.

#[cfg(unix)]
fn main() {
    std::process::exit(jafari_team_agent::cli::main());
}

/// The agent manages sshd on a Linux server; elsewhere it only says so.
#[cfg(not(unix))]
fn main() {
    use std::io::Write;
    let _ = writeln!(
        std::io::stderr(),
        "jafari-team-agent runs on Linux servers only"
    );
    std::process::exit(2);
}
