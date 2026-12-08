//! Capability Detector: what a connected server is and what it can do, in
//! one read-only round trip right after connecting. The UI turns modules on
//! and off from this (Docker without a daemon → «недоступно» with the reason)
//! and the engine refuses commands whose tools are missing.
//!
//! Nothing is installed or changed: the script only reads files, asks
//! `command -v` and runs `--version`-style queries. `sudo -n true` checks
//! for passwordless sudo without ever prompting.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::shell::Script;

/// Tools whose presence decides what the UI offers. A constant list: the
/// loop in [`script`] is fixed text.
// ── st5: sysadmin tools ──
/// Account, ACL and scheduler tools looked for on `PATH` and in the sbin
/// directories (a regular user's `PATH` on Debian has no `/usr/sbin`).
pub const ADMIN_TOOLS: &[&str] = &[
    "useradd",
    "adduser",
    "usermod",
    "gpasswd",
    "chpasswd",
    "getfacl",
    "setfacl",
    "systemd-analyze",
    "checkupdates",
];
// ── end st5 ──

pub const TOOLS: &[&str] = &[
    "bash",
    "sudo",
    "systemctl",
    "journalctl",
    "service",
    "rc-service",
    "crontab",
    "docker",
    "podman",
    "kubectl",
    "helm",
    "git",
    "openssl",
    "keytool",
    "curl",
    "wget",
    "ss",
    "netstat",
    "ip",
    "ping",
    "traceroute",
    "dig",
    "nslookup",
    "lsblk",
    "findmnt",
    "du",
    "df",
    "ps",
    "top",
    "ufw",
    "firewall-cmd",
    "nft",
    "iptables",
    "apt-get",
    "dnf",
    "yum",
    "pacman",
    "apk",
    "zypper",
    "tar",
    "gzip",
    "zip",
    "unzip",
    "python3",
    "psql",
    "mysql",
    "redis-cli",
    "mongosh",
    "sqlite3",
    // ── st6b: git/db ──
    "mariadb",
    // ── end st6b ──
];

/// The detection script (constant text, no runtime values).
pub fn script() -> Script {
    Script::new()
        .raw("echo @uname; uname -s 2>/dev/null; uname -r 2>/dev/null; uname -m 2>/dev/null;")
        .raw("echo @host; hostname 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null;")
        .raw("echo @osrelease; cat /etc/os-release 2>/dev/null || cat /usr/lib/os-release 2>/dev/null;")
        .raw("echo @id; id -un 2>/dev/null; id -u 2>/dev/null; id -Gn 2>/dev/null;")
        .raw("echo @shell; echo \"$SHELL\";")
        .raw("echo @init; cat /proc/1/comm 2>/dev/null; [ -d /run/systemd/system ] && echo systemd-runtime;")
        .raw(
            "echo @tools; for t in bash sudo systemctl journalctl service rc-service crontab docker \
podman kubectl helm git openssl keytool curl wget ss netstat ip ping traceroute dig nslookup \
lsblk findmnt du df ps top ufw firewall-cmd nft iptables apt-get dnf yum pacman apk zypper \
tar gzip zip unzip python3 psql mysql redis-cli mongosh sqlite3 mariadb; \
do command -v \"$t\" >/dev/null 2>&1 && echo \"$t\"; done;",
        )
        .raw("echo @sudo; if [ \"$(id -u 2>/dev/null)\" = 0 ]; then echo root; \
elif command -v sudo >/dev/null 2>&1; then if sudo -n true >/dev/null 2>&1; then echo nopasswd; else echo password; fi; \
else echo none; fi;")
        .raw("echo @docker; if command -v docker >/dev/null 2>&1; then \
docker version --format '{{.Server.Version}}' 2>&1 | head -3; fi;")
        .raw("echo @kubectl; if command -v kubectl >/dev/null 2>&1; then \
kubectl config current-context 2>/dev/null | head -1; fi;")
        .raw("echo @git; git --version 2>/dev/null | head -1;")
        .raw("echo @openssl; openssl version 2>/dev/null | head -1;")
        .raw("echo @cpu; nproc 2>/dev/null;")
        // ── st5: sysadmin tools (often in sbin, off a user's PATH) ──
        .raw(
            "echo @admin; for t in useradd adduser usermod gpasswd chpasswd getfacl setfacl \
systemd-analyze checkupdates; do command -v \"$t\" >/dev/null 2>&1 || [ -x \"/usr/sbin/$t\" ] \
|| [ -x \"/sbin/$t\" ] && echo \"$t\"; done;",
        )
        // ── end st5 ──
        .raw("echo @end")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum InitSystem {
    Systemd,
    Openrc,
    Sysvinit,
    Runit,
    S6,
    Launchd,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum PackageManager {
    Apt,
    Dnf,
    Yum,
    Pacman,
    Apk,
    Zypper,
}

/// What the login user may do as root.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SudoAccess {
    /// Already root.
    Root,
    /// `sudo -n` works.
    Passwordless,
    /// sudo is installed and asks for a password (whether the user is in
    /// sudoers is only known after trying).
    Password,
    /// No sudo on the server.
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerStatus {
    pub installed: bool,
    /// The daemon answered (`docker version` printed a server version).
    pub daemon: bool,
    pub server_version: Option<String>,
    /// Why the daemon is not usable (permission denied, not running …).
    pub problem: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServerCapabilities {
    /// The probe ran in a POSIX shell. `false`: Windows OpenSSH or a
    /// restricted shell — no module can work there.
    pub posix: bool,
    /// `uname -s`: Linux, Darwin, FreeBSD …
    pub os: String,
    pub kernel: String,
    pub arch: String,
    pub hostname: String,
    /// `/etc/os-release`: ID, PRETTY_NAME, VERSION_ID.
    pub distro_id: String,
    pub distro_name: String,
    pub distro_version: String,
    pub shell: String,
    pub user: String,
    pub uid: Option<u32>,
    pub groups: Vec<String>,
    pub cpus: Option<u32>,
    pub init: InitSystem,
    pub package_manager: Option<PackageManager>,
    /// Tools from [`TOOLS`] found on `PATH`.
    pub tools: Vec<String>,
    pub sudo: SudoAccess,
    pub docker: DockerStatus,
    pub kubectl_context: Option<String>,
    pub git_version: Option<String>,
    pub openssl_version: Option<String>,
    /// The SFTP subsystem opened on this connection.
    pub sftp: bool,
    // ── st5: sysadmin tools ──
    /// Tools from [`ADMIN_TOOLS`] found.
    #[serde(default)]
    pub admin_tools: Vec<String>,
    // ── end st5 ──
    /// When the probe ran (ms since the epoch) and how long it took.
    #[ts(type = "number")]
    pub detected_at: i64,
    pub duration_ms: u32,
}

impl ServerCapabilities {
    pub fn has(&self, tool: &str) -> bool {
        self.tools.iter().any(|t| t == tool)
    }

    // ── st5: sysadmin tools ──
    pub fn has_admin(&self, tool: &str) -> bool {
        self.admin_tools.iter().any(|t| t == tool)
    }
    // ── end st5 ──
}

/// Sections of the probe output by marker.
fn sections(output: &str) -> std::collections::HashMap<&str, Vec<&str>> {
    let mut map = std::collections::HashMap::new();
    let mut current: Option<&str> = None;
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(name) = line
            .strip_prefix('@')
            .filter(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_lowercase()))
        {
            current = Some(name);
            map.entry(name).or_insert_with(Vec::new);
            continue;
        }
        if let Some(name) = current {
            map.entry(name).or_insert_with(Vec::new).push(line);
        }
    }
    map
}

fn os_release_value(lines: &[&str], key: &str) -> String {
    lines
        .iter()
        .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
        .map(|v| v.trim().trim_matches('"').trim_matches('\'').to_owned())
        .unwrap_or_default()
}

fn init_from(lines: &[&str], os: &str) -> InitSystem {
    if lines.contains(&"systemd-runtime") {
        return InitSystem::Systemd;
    }
    let comm = lines.first().map(|s| s.trim()).unwrap_or("");
    match comm {
        "systemd" => InitSystem::Systemd,
        "openrc-init" | "openrc" => InitSystem::Openrc,
        "runit" | "runsvdir" => InitSystem::Runit,
        "s6-svscan" => InitSystem::S6,
        "launchd" => InitSystem::Launchd,
        "init" => InitSystem::Sysvinit,
        _ if os == "Darwin" => InitSystem::Launchd,
        _ => InitSystem::Unknown,
    }
}

/// Parses what [`script`] printed. `sftp`, timing and the clock come from
/// the caller.
pub fn parse(output: &str, sftp: bool, detected_at: i64, duration_ms: u32) -> ServerCapabilities {
    let s = sections(output);
    let get = |k: &str| s.get(k).cloned().unwrap_or_default();
    let posix = s.contains_key("uname") && s.contains_key("end");
    let uname = get("uname");
    let os = uname.first().copied().unwrap_or("").trim().to_owned();
    let release = get("osrelease");
    let id = get("id");
    let tools: Vec<String> = get("tools")
        .iter()
        .map(|t| t.trim())
        .filter(|t| TOOLS.contains(t))
        .map(str::to_owned)
        .collect();
    let has = |t: &str| tools.iter().any(|x| x == t);
    // The distribution's own manager first (dnf before yum on Fedora/RHEL 8+).
    let package_manager = [
        ("apt-get", PackageManager::Apt),
        ("dnf", PackageManager::Dnf),
        ("yum", PackageManager::Yum),
        ("pacman", PackageManager::Pacman),
        ("apk", PackageManager::Apk),
        ("zypper", PackageManager::Zypper),
    ]
    .into_iter()
    .find(|(t, _)| has(t))
    .map(|(_, pm)| pm);
    let sudo = match get("sudo").first().map(|s| s.trim()) {
        Some("root") => SudoAccess::Root,
        Some("nopasswd") => SudoAccess::Passwordless,
        Some("password") => SudoAccess::Password,
        _ => SudoAccess::Unavailable,
    };
    let docker_lines: Vec<String> = get("docker")
        .iter()
        .map(|l| l.trim().to_owned())
        .filter(|l| !l.is_empty())
        .collect();
    let docker = docker_status(has("docker"), &docker_lines);
    let first = |k: &str| {
        get(k)
            .first()
            .map(|l| l.trim().to_owned())
            .filter(|l| !l.is_empty())
    };
    ServerCapabilities {
        posix,
        kernel: uname
            .get(1)
            .map(|s| s.trim().to_owned())
            .unwrap_or_default(),
        arch: uname
            .get(2)
            .map(|s| s.trim().to_owned())
            .unwrap_or_default(),
        hostname: first("host").unwrap_or_default(),
        distro_id: os_release_value(&release, "ID"),
        distro_name: os_release_value(&release, "PRETTY_NAME"),
        distro_version: os_release_value(&release, "VERSION_ID"),
        shell: first("shell").unwrap_or_default(),
        user: id.first().map(|s| s.trim().to_owned()).unwrap_or_default(),
        uid: id.get(1).and_then(|s| s.trim().parse().ok()),
        groups: id
            .get(2)
            .map(|s| s.split_whitespace().map(str::to_owned).collect())
            .unwrap_or_default(),
        cpus: first("cpu").and_then(|s| s.parse().ok()),
        init: init_from(&get("init"), &os),
        os,
        package_manager,
        sudo,
        docker,
        kubectl_context: if has("kubectl") {
            first("kubectl")
        } else {
            None
        },
        git_version: first("git").map(|v| v.trim_start_matches("git version ").to_owned()),
        openssl_version: first("openssl"),
        tools,
        sftp,
        // ── st5: sysadmin tools ──
        admin_tools: get("admin")
            .iter()
            .map(|t| t.trim())
            .filter(|t| ADMIN_TOOLS.contains(t))
            .map(str::to_owned)
            .collect(),
        // ── end st5 ──
        detected_at,
        duration_ms,
    }
}

fn docker_status(installed: bool, lines: &[String]) -> DockerStatus {
    if !installed {
        return DockerStatus {
            installed: false,
            daemon: false,
            server_version: None,
            problem: None,
        };
    }
    // `--format '{{.Server.Version}}'` prints just the version when the
    // daemon answers; otherwise the client's error message.
    let version = lines
        .first()
        .filter(|l| l.chars().next().is_some_and(|c| c.is_ascii_digit()) && !l.contains(' '));
    match version {
        Some(v) => DockerStatus {
            installed: true,
            daemon: true,
            server_version: Some(v.clone()),
            problem: None,
        },
        None => {
            let text = lines.join(" ");
            let problem = if text.contains("permission denied") {
                "permission"
            } else if text.contains("Cannot connect")
                || text.contains("Is the docker daemon running")
            {
                "daemon_down"
            } else {
                "unknown"
            };
            DockerStatus {
                installed: true,
                daemon: false,
                server_version: None,
                problem: Some(problem.to_owned()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const UBUNTU: &str = "@uname\nLinux\n6.8.0-45-generic\nx86_64\n@host\nweb-01\n@osrelease\n\
PRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nNAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\nID=ubuntu\nID_LIKE=debian\n\
@id\ndeploy\n1000\ndeploy sudo docker\n@shell\n/bin/bash\n@init\nsystemd\nsystemd-runtime\n\
@tools\nbash\nsudo\nsystemctl\njournalctl\ndocker\ngit\nopenssl\napt-get\nss\nip\n\
@sudo\nnopasswd\n@docker\n27.3.1\n@kubectl\n@git\ngit version 2.43.0\n@openssl\nOpenSSL 3.0.13 30 Jan 2024 (Library: OpenSSL 3.0.13 30 Jan 2024)\n@cpu\n8\n@end\n";

    const ALPINE_CONTAINER: &str = "@uname\nLinux\n6.18.58.1-microsoft-standard-WSL2\nx86_64\n@host\njafari-terminal-target\n\
@osrelease\nNAME=\"Alpine Linux\"\nID=alpine\nVERSION_ID=3.20.3\nPRETTY_NAME=\"Alpine Linux v3.20\"\n\
@id\ntester\n1000\ntester\n@shell\n/bin/bash\n@init\nsh\n@tools\nbash\ndu\ndf\nps\ntop\nip\nping\napk\ntar\ngzip\n\
@sudo\nnone\n@docker\n@kubectl\n@git\n@openssl\n@cpu\n4\n@end\n";

    #[test]
    fn parses_a_systemd_server() {
        let c = parse(UBUNTU, true, 1, 120);
        assert!(c.posix);
        assert_eq!(c.os, "Linux");
        assert_eq!(c.kernel, "6.8.0-45-generic");
        assert_eq!(c.arch, "x86_64");
        assert_eq!(c.hostname, "web-01");
        assert_eq!(c.distro_id, "ubuntu");
        assert_eq!(c.distro_name, "Ubuntu 24.04.1 LTS");
        assert_eq!(c.distro_version, "24.04");
        assert_eq!(c.user, "deploy");
        assert_eq!(c.uid, Some(1000));
        assert_eq!(c.groups, ["deploy", "sudo", "docker"]);
        assert_eq!(c.init, InitSystem::Systemd);
        assert_eq!(c.package_manager, Some(PackageManager::Apt));
        assert_eq!(c.sudo, SudoAccess::Passwordless);
        assert!(c.docker.daemon);
        assert_eq!(c.docker.server_version.as_deref(), Some("27.3.1"));
        assert_eq!(c.git_version.as_deref(), Some("2.43.0"));
        assert!(
            c.openssl_version
                .as_deref()
                .unwrap()
                .starts_with("OpenSSL 3.0.13")
        );
        assert_eq!(c.cpus, Some(8));
        assert!(c.has("systemctl") && !c.has("kubectl"));
        assert_eq!(c.kubectl_context, None);
    }

    #[test]
    fn systemd_is_not_assumed() {
        let c = parse(ALPINE_CONTAINER, true, 1, 1);
        assert_eq!(c.init, InitSystem::Unknown);
        assert_eq!(c.package_manager, Some(PackageManager::Apk));
        assert_eq!(c.sudo, SudoAccess::Unavailable);
        assert!(!c.docker.installed && !c.docker.daemon);
        assert_eq!(c.git_version, None);
        assert!(!c.has("systemctl"));
    }

    #[test]
    fn docker_problems_are_named() {
        let denied = docker_status(
            true,
            &["permission denied while trying to connect to the Docker daemon socket".into()],
        );
        assert_eq!(denied.problem.as_deref(), Some("permission"));
        assert!(!denied.daemon);
        let down = docker_status(
            true,
            &["Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?".into()],
        );
        assert_eq!(down.problem.as_deref(), Some("daemon_down"));
    }

    #[test]
    fn a_non_posix_shell_is_reported_not_guessed() {
        // Windows OpenSSH with cmd.exe: `sh` is not found, no markers.
        let c = parse(
            "'sh' is not recognized as an internal or external command",
            false,
            1,
            1,
        );
        assert!(!c.posix);
        assert_eq!(c.os, "");
        assert_eq!(c.init, InitSystem::Unknown);
        assert!(c.tools.is_empty());
    }

    #[test]
    fn unknown_tools_in_the_output_are_ignored() {
        let c = parse(
            "@uname\nLinux\n@tools\ndocker\nrm -rf\nevil\n@end\n",
            false,
            1,
            1,
        );
        assert_eq!(c.tools, ["docker"]);
    }

    #[test]
    fn the_script_is_read_only_and_lists_every_tool() {
        let body = script().body();
        for bad in [
            "rm ", " > /", ">>", "tee ", "install", "sudo -S", "chmod", "kill",
        ] {
            assert!(!body.contains(bad), "{bad:?}");
        }
        assert!(body.contains("sudo -n true"));
        for tool in TOOLS {
            assert!(
                body.contains(&format!(" {tool} ")) || body.contains(&format!(" {tool};")),
                "{tool}"
            );
        }
    }
}
