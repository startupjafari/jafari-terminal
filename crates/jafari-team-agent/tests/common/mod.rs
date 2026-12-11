//! Shared by the integration tests: a temporary server root and bundles
//! signed by a throw-away team CA.
#![allow(dead_code)]

use std::fs;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use jafari_team_agent::paths::Paths;
use jafari_team_ca::ssh_key::PrivateKey;
use jafari_team_ca::{CaRevocations, CaSigner, FileSigner, Krl};
use jafari_team_proto::{AgentBundle, OsUser};

pub struct Team {
    pub user_ca: FileSigner,
    pub host_ca: FileSigner,
}

impl Team {
    pub fn new() -> Self {
        Self {
            user_ca: FileSigner::generate("user-ca").unwrap(),
            host_ca: FileSigner::generate("host-ca").unwrap(),
        }
    }

    pub fn krl(&self, version: u64, serials: &[u64]) -> String {
        let krl = Krl {
            version,
            comment: "acme".into(),
            cas: vec![CaRevocations {
                ca_key: self.user_ca.public_key().to_bytes().unwrap(),
                serials: serials.to_vec(),
                key_ids: vec![],
            }],
            keys: vec![],
        };
        STANDARD.encode(krl.encode(1_800_000_000))
    }

    pub fn bundle(&self, config_version: u64, krl_version: u64) -> AgentBundle {
        AgentBundle {
            config_version,
            user_cas: vec![self.user_ca.public_key().to_openssh().unwrap()],
            os_users: vec![OsUser {
                user: "deploy".into(),
                principals: vec!["env-prod".into()],
            }],
            host_certificate: None,
            krl_version,
            krl: self.krl(krl_version, &[]),
            poll_interval_secs: 30,
            enforce_certificates_only: false,
        }
    }
}

/// A server root in a temporary directory: sshd_config with the Include,
/// an ed25519 host key, a pid file, a host name.
pub struct Root {
    pub dir: tempfile::TempDir,
    pub paths: Paths,
    pub host_key: PrivateKey,
}

impl Root {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path()).unwrap();
        let host_key = jafari_team_ca::generate_ed25519("host").unwrap();
        fs::create_dir_all(paths.ssh_dir()).unwrap();
        fs::write(
            paths.sshd_config(),
            "Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication no\n",
        )
        .unwrap();
        fs::write(
            paths.host_key_pub(),
            host_key.public_key().to_openssh().unwrap(),
        )
        .unwrap();
        fs::create_dir_all(paths.at("/run")).unwrap();
        fs::write(paths.at("/run/sshd.pid"), "4242\n").unwrap();
        fs::write(paths.at("/etc/hostname"), "prod-01\n").unwrap();
        Self {
            dir,
            paths,
            host_key,
        }
    }

    pub fn root_arg(&self) -> String {
        self.dir.path().to_string_lossy().into_owned()
    }
}

/// Writes `/proc/<pid>/{stat,status,cmdline}` under the root, as the agent
/// reads them: the test's process table.
pub fn fake_process(
    paths: &Paths,
    pid: u32,
    ppid: u32,
    comm: &str,
    uid: u32,
    start_ticks: u64,
    title: &str,
) {
    let dir = paths.at("/proc").join(pid.to_string());
    fs::create_dir_all(&dir).unwrap();
    let zeros = "0 ".repeat(14);
    fs::write(
        dir.join("stat"),
        format!("{pid} ({comm}) S {ppid} {pid} {pid} 0 {zeros}{start_ticks} 1000 200\n"),
    )
    .unwrap();
    fs::write(
        dir.join("status"),
        format!("Name:\t{comm}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n"),
    )
    .unwrap();
    fs::write(dir.join("cmdline"), title.replace(' ', "\0")).unwrap();
}

pub fn remove_process(paths: &Paths, pid: u32) {
    let _ = fs::remove_dir_all(paths.at("/proc").join(pid.to_string()));
}
