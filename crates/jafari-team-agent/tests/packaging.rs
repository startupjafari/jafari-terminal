//! The packaging files next to the agent stay consistent with each other
//! and with the binary (nothing here builds a package).
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::Command;

fn packaging() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packaging/team-agent")
}

fn read(name: &str) -> String {
    std::fs::read_to_string(packaging().join(name)).unwrap()
}

#[test]
fn the_installer_embeds_the_shipped_unit_verbatim() {
    let unit = read("jafari-team-agent.service");
    let installer = read("install.sh");
    assert!(
        installer.contains(unit.trim_end()),
        "install.sh carries a copy of jafari-team-agent.service that has drifted; paste the unit again"
    );
}

#[test]
fn unit_and_scripts_use_the_paths_and_commands_the_agent_has() {
    let paths = jafari_team_agent::paths::Paths::new("/").unwrap();
    let unit = read("jafari-team-agent.service");
    assert!(unit.contains("ExecStart=/usr/bin/jafari-team-agent run\n"));
    assert!(unit.contains(&format!(
        "ConditionPathExists={}\n",
        paths.state_file().display()
    )));
    assert!(unit.contains("StateDirectory=jafari-team-agent\n"));
    assert!(unit.contains(&format!("ReadWritePaths={}\n", paths.ssh_dir().display())));
    for hardening in [
        "NoNewPrivileges=yes",
        "ProtectSystem=strict",
        "PrivateTmp=yes",
    ] {
        assert!(unit.contains(hardening), "{hardening}");
    }
    // What ending a revoked session needs from the sandbox: the capability
    // to signal another uid's process, the host's /proc and pid namespace,
    // and kill(2) inside the system call filter.
    let setting = |key: &str| {
        unit.lines()
            .find_map(|l| l.strip_prefix(&format!("{key}=")))
            .unwrap_or_else(|| panic!("{key} is not set"))
    };
    assert!(
        setting("CapabilityBoundingSet")
            .split(' ')
            .any(|c| c == "CAP_KILL")
    );
    assert_eq!(setting("ProtectProc"), "default");
    assert_eq!(setting("ProcSubset"), "all");
    assert_eq!(setting("PrivateUsers"), "no");
    assert_eq!(setting("SystemCallFilter"), "@system-service");
    for forbidden in ["PrivatePIDs=yes", "ProtectProc=invisible", "ProcSubset=pid"] {
        assert!(
            !unit.lines().any(|l| l.trim() == forbidden),
            "{forbidden} would blind the agent"
        );
    }
    let preremove = read("scripts/preremove.sh");
    assert!(preremove.contains(&paths.dropin().display().to_string()));
    assert!(preremove.contains("jafari-team-agent unenroll"));
    // Every option the installer passes exists in the agent's CLI.
    let installer = read("install.sh");
    for word in [
        "enroll --server",
        "--token-stdin",
        "--token-file",
        "--ca-file",
        "--force",
        "status",
        "version",
    ] {
        assert!(installer.contains(word), "{word}");
    }
    let args: Vec<String> = "enroll --server https://t --token-file /f --ca-file /c --force"
        .split(' ')
        .map(str::to_owned)
        .collect();
    assert!(jafari_team_agent::cli::parse(&args).is_ok());
    assert!(installer.contains(jafari_team_agent::cli::ENROLL_TOKEN_ENV));
    let args: Vec<String> = "enroll --server https://t --ca-file /c --force --token-stdin"
        .split(' ')
        .map(str::to_owned)
        .collect();
    assert!(jafari_team_agent::cli::parse(&args).is_ok());
    // The token never becomes an argument of the agent, and the usage text
    // does not teach putting it on a command line.
    for line in installer.lines().filter(|l| l.contains("\"$BIN\"")) {
        assert!(!line.contains("--token \"$TOKEN\""), "{line}");
    }
    assert!(
        !installer.contains("--token <"),
        "an example with the token in argv"
    );
}

#[test]
fn nfpm_lists_files_that_exist() {
    let nfpm = read("nfpm.yaml");
    let repo = packaging().join("../..");
    for line in nfpm.lines().map(str::trim) {
        let path = line
            .strip_prefix("- src: ")
            .or_else(|| line.strip_prefix("postinstall: "))
            .or_else(|| line.strip_prefix("preremove: "))
            .or_else(|| line.strip_prefix("postremove: "));
        // The binary is put under dist/ by the release build.
        if let Some(path) = path.filter(|p| !p.starts_with("dist/")) {
            assert!(repo.join(path).is_file(), "{path} is listed in nfpm.yaml");
        }
    }
    assert!(nfpm.contains("dst: /usr/bin/jafari-team-agent"));
}

#[test]
fn shell_scripts_parse() {
    for script in [
        "install.sh",
        "setup-server.sh",
        "scripts/postinstall.sh",
        "scripts/preremove.sh",
        "scripts/postremove.sh",
    ] {
        let status = Command::new("sh")
            .arg("-n")
            .arg(packaging().join(script))
            .status()
            .unwrap();
        assert!(status.success(), "{script}");
    }
}
