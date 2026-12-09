//! Human tables and `--json` output.

use jafari_core::Core;
use jafari_core::diagnostics::ProfileProbe;
use jafari_core::ssh::probe::{ProbeReport, ProbeStage};
use jafari_core::storage::{AuthMethod, TunnelType};
use serde::Serialize;
use serde_json::Value;

use crate::cli::ListWhat;
use crate::exit::{self, CliError};

/// Prints rows with columns padded to the widest cell.
pub fn table(header: &[&str], rows: &[Vec<String>]) {
    if rows.is_empty() {
        println!("(none)");
        return;
    }
    let mut widths: Vec<usize> = header.iter().map(|h| h.chars().count()).collect();
    for r in rows {
        for (i, c) in r.iter().enumerate() {
            widths[i] = widths[i].max(c.chars().count());
        }
    }
    let line = |cells: Vec<String>| {
        let last = cells.len() - 1;
        let text: Vec<String> = cells
            .into_iter()
            .enumerate()
            .map(|(i, c)| {
                if i == last {
                    c
                } else {
                    format!("{c:<w$}", w = widths[i])
                }
            })
            .collect();
        println!("{}", text.join("  ").trim_end());
    };
    line(header.iter().map(|h| (*h).to_owned()).collect());
    for r in rows {
        line(r.clone());
    }
}

pub fn json<T: Serialize>(v: &T) {
    println!(
        "{}",
        serde_json::to_string_pretty(v).unwrap_or_else(|_| "null".into())
    );
}

pub fn one_line(s: &str, max: usize) -> String {
    let flat: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if flat.chars().count() > max {
        format!("{}…", flat.chars().take(max - 1).collect::<String>())
    } else {
        flat
    }
}

pub async fn list(core: &Core, what: ListWhat, as_json: bool) -> Result<(), CliError> {
    match what {
        ListWhat::Profiles => {
            let all = core.list_profiles().await?;
            if as_json {
                json(&all);
                return Ok(());
            }
            let jump_name = |id: &Option<String>| {
                id.as_ref()
                    .and_then(|j| all.iter().find(|p| &p.id == j))
                    .map(|p| p.name.clone())
                    .unwrap_or_default()
            };
            let rows = all
                .iter()
                .map(|p| {
                    vec![
                        format!("{}{}", if p.favorite { "★ " } else { "" }, p.name),
                        format!("{}@{}:{}", p.username, p.host, p.port),
                        match p.auth_method {
                            AuthMethod::Password => "password",
                            AuthMethod::Key => "key",
                            AuthMethod::Agent => "agent",
                            AuthMethod::TeamCertificate => "team",
                        }
                        .to_owned(),
                        jump_name(&p.jump_profile_id),
                    ]
                })
                .collect::<Vec<_>>();
            table(&["NAME", "TARGET", "AUTH", "VIA"], &rows);
        }
        ListWhat::Workspaces => {
            let all: Vec<_> = core
                .list_workspaces()
                .await?
                .into_iter()
                .filter(|w| w.kind == "named")
                .collect();
            if as_json {
                json(&all);
                return Ok(());
            }
            let rows = all
                .iter()
                .map(|w| {
                    vec![
                        w.name.clone(),
                        w.layout.tabs.len().to_string(),
                        if w.auto_connect { "yes" } else { "no" }.to_owned(),
                    ]
                })
                .collect::<Vec<_>>();
            table(&["NAME", "TABS", "AUTO-CONNECT"], &rows);
        }
        ListWhat::Tunnels => {
            let all = core.list_tunnels().await?;
            if as_json {
                json(&all);
                return Ok(());
            }
            tunnels_table(core, &all, &[]).await?;
        }
        ListWhat::Snippets => {
            let all = core.list_snippets().await?;
            if as_json {
                json(&all);
                return Ok(());
            }
            let rows = all
                .iter()
                .map(|s| vec![s.name.clone(), s.category.clone(), one_line(&s.command, 60)])
                .collect::<Vec<_>>();
            table(&["NAME", "CATEGORY", "COMMAND"], &rows);
        }
        ListWhat::KnownHosts => {
            let all = core.list_known_hosts().await?;
            if as_json {
                json(&all);
                return Ok(());
            }
            let rows = all
                .iter()
                .map(|k| {
                    vec![
                        format!("{}:{}", k.host, k.port),
                        k.algorithm.clone(),
                        k.fingerprint.clone(),
                    ]
                })
                .collect::<Vec<_>>();
            table(&["HOST", "ALGORITHM", "FINGERPRINT"], &rows);
        }
    }
    Ok(())
}

pub async fn tunnels_table(
    core: &Core,
    all: &[jafari_core::storage::TunnelProfile],
    states: &[(String, String)],
) -> Result<(), CliError> {
    let profiles = core.list_profiles().await?;
    let rows = all
        .iter()
        .map(|t| {
            let via = profiles
                .iter()
                .find(|p| p.id == t.profile_id)
                .map(|p| p.name.clone())
                .unwrap_or_default();
            let (kind, from, to) = match t.kind {
                TunnelType::Local => (
                    "local",
                    format!("{}:{}", t.bind_host, t.bind_port),
                    format!("{}:{}", t.target_host, t.target_port),
                ),
                TunnelType::Remote => (
                    "remote",
                    format!("server {}:{}", t.bind_host, t.bind_port),
                    format!("{}:{}", t.target_host, t.target_port),
                ),
                TunnelType::Dynamic => (
                    "socks",
                    format!("{}:{}", t.bind_host, t.bind_port),
                    "*".to_owned(),
                ),
            };
            let mut row = vec![t.name.clone(), kind.to_owned(), from, to, via];
            if !states.is_empty() {
                row.push(
                    states
                        .iter()
                        .find(|(id, _)| id == &t.id)
                        .map_or("stopped".to_owned(), |(_, s)| s.clone()),
                );
            }
            row
        })
        .collect::<Vec<_>>();
    if states.is_empty() {
        table(&["NAME", "TYPE", "LISTEN", "TARGET", "VIA"], &rows);
    } else {
        table(&["NAME", "TYPE", "LISTEN", "TARGET", "VIA", "STATE"], &rows);
    }
    Ok(())
}

pub fn sessions(data: &Value, as_json: bool) {
    if as_json {
        json(data);
        return;
    }
    let rows = data
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or_default()
        .iter()
        .map(|s| {
            let kind = &s["kind"];
            let what = match kind["type"].as_str() {
                Some("ssh") => format!(
                    "ssh {}@{}:{}",
                    kind["username"].as_str().unwrap_or(""),
                    kind["host"].as_str().unwrap_or(""),
                    kind["port"]
                ),
                Some("local") => format!("local {}", kind["shellName"].as_str().unwrap_or("")),
                _ => "?".to_owned(),
            };
            vec![
                s["id"].as_str().unwrap_or("").chars().take(8).collect(),
                one_line(s["title"].as_str().unwrap_or(""), 40),
                what,
                s["state"].as_str().unwrap_or("").to_owned(),
            ]
        })
        .collect::<Vec<_>>();
    table(&["ID", "TITLE", "SESSION", "STATE"], &rows);
}

/// Prints the probe; the exit code reflects its first failure.
pub fn probe(p: &ProfileProbe, as_json: bool) -> u8 {
    let reports: Vec<(&str, &ProbeReport)> = [("jump host", &p.jump), ("server", &p.target)]
        .into_iter()
        .filter_map(|(k, r)| r.as_ref().map(|r| (k, r)))
        .collect();
    let code = reports
        .iter()
        .find_map(|(_, r)| r.failure.as_ref().map(|f| exit::for_code(&f.code)))
        .unwrap_or(exit::OK);
    if as_json {
        json(p);
        return code;
    }
    if p.jump.is_some() {
        println!("Through a jump host: only the jump host can be checked directly.");
    }
    for (what, r) in reports {
        println!("{what} {}:{}", r.host, r.port);
        let ms = |v: Option<f64>| v.map(|m| format!(" ({m:.1} ms)")).unwrap_or_default();
        let failed = r.failure.as_ref().map(|f| f.stage);
        let stages = [
            (
                ProbeStage::Dns,
                "DNS",
                format!("{}{}", r.addresses.join(", "), ms(r.dns_ms)),
            ),
            (
                ProbeStage::Tcp,
                "TCP",
                format!(
                    "{}{}",
                    r.connected_to.clone().unwrap_or_default(),
                    ms(r.tcp_ms)
                ),
            ),
            (
                ProbeStage::Banner,
                "SSH server",
                r.banner.clone().unwrap_or_default(),
            ),
            (
                ProbeStage::HostKey,
                "Host key",
                r.host_key
                    .as_ref()
                    .map(|k| format!("{} {}{}", k.algorithm, k.fingerprint, ms(r.handshake_ms)))
                    .unwrap_or_default(),
            ),
            (
                ProbeStage::Auth,
                "Login methods",
                r.auth_methods.clone().unwrap_or_default().join(", "),
            ),
        ];
        let mut reached_failure = false;
        for (stage, label, text) in stages {
            if reached_failure {
                println!("  -    {label:<14} not checked");
                continue;
            }
            if failed == Some(stage) {
                reached_failure = true;
                let f = r.failure.as_ref().expect("failure");
                let extra = if stage == ProbeStage::HostKey && !text.is_empty() {
                    format!(" — {text}")
                } else {
                    String::new()
                };
                println!("  FAIL {label:<14} {} [{}]{extra}", f.message, f.code);
            } else {
                println!("  ok   {label:<14} {text}");
            }
        }
    }
    code
}
