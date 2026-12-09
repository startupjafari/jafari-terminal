//! `jafari team …`: the team space from the terminal. Sign-in happens in
//! the browser (the CLI prints the page and the code, then waits); nothing
//! secret is ever typed here or passed as an argument. The session, the
//! device key and the certificate are the same ones the Desktop uses.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use jafari_core::Core;
use jafari_core::team::{TeamCertificateState, TeamMode, TeamState, TeamStatus};

use crate::connect;
use crate::exit::{AUTH, CliError, INTERRUPTED, OK, USAGE};
use crate::{lookup, output};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// `90` → `1 min`, `7300` → `2 h`: enough to say when something happens.
fn span(secs: i64) -> String {
    let s = secs.unsigned_abs();
    match s {
        0..=59 => format!("{s} s"),
        60..=7199 => format!("{} min", s / 60),
        7200..=172_799 => format!("{} h", s / 3600),
        _ => format!("{} d", s / 86_400),
    }
}

fn wire<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

pub async fn login(core: &Core, url: &str) -> Result<u8, CliError> {
    let info = core.team().login_start(url).await?;
    // stderr: stdout stays clean for scripts.
    eprintln!("Signing in to {} ({})", info.space_name, info.server_url);
    eprintln!();
    eprintln!("  Open this page in a browser:  {}", info.verification_url);
    eprintln!("  and check that it shows code: {}", info.user_code);
    eprintln!();
    eprintln!(
        "Waiting for approval (up to {}, Ctrl+C cancels)…",
        span(info.expires_at - now())
    );
    let status = tokio::select! {
        result = core.team().login_wait() => result?,
        _ = tokio::signal::ctrl_c() => {
            core.team().login_cancel().await;
            return Err(CliError::new(INTERRUPTED, "sign-in cancelled"));
        }
    };
    print_status(&status);
    if let Some(e) = &status.last_error {
        eprintln!(
            "jafari: signed in, but the first sync is incomplete: {} [{}]",
            e.message, e.code
        );
    }
    Ok(OK)
}

pub async fn status(core: &Core, json: bool) -> Result<u8, CliError> {
    let status = core.team().status().await?;
    if json {
        output::json(&status);
    } else {
        print_status(&status);
    }
    Ok(OK)
}

fn print_status(s: &TeamStatus) {
    let now = now();
    if s.mode == TeamMode::Personal {
        println!("Mode:        personal (not signed in to a team space)");
        if let Some(reason) = &s.unavailable_reason {
            println!("Team mode:   unavailable — {reason}");
        }
        return;
    }
    println!(
        "Mode:        team{}",
        match s.state {
            TeamState::NeedsSignIn => " — the session has ended, sign in again",
            _ => "",
        }
    );
    if let Some(space) = &s.space {
        println!(
            "Space:       {} ({}) — {}",
            space.space_name, space.space, space.server_url
        );
    }
    if let Some(m) = &s.member {
        println!("Member:      {} <{}>, {}", m.login, m.email, wire(&m.role));
    }
    if let Some(d) = &s.device {
        println!(
            "Device:      {}, {}, {}",
            d.name,
            wire(&d.status),
            d.fingerprint
        );
    }
    match &s.certificate {
        Some(c) => {
            let validity = match c.state {
                TeamCertificateState::Expired => {
                    format!("expired {} ago", span(now - c.valid_before))
                }
                _ => format!("valid for {}", span(c.valid_before - now)),
            };
            println!(
                "Certificate: #{}, {validity}, principals: {}",
                c.serial,
                c.principals.join(", ")
            );
        }
        None => println!("Certificate: none"),
    }
    let reach = match s.online {
        Some(true) => "reachable",
        Some(false) => "not reachable",
        None => "not contacted in this run",
    };
    let sync = match s.last_sync_at {
        Some(at) => format!("last sync {} ago", span(now - at)),
        None => "never synced".to_owned(),
    };
    println!("Team Server: {reach}, {sync}");
    if s.pending_events > 0 {
        println!("Events:      {} waiting to be delivered", s.pending_events);
    }
    if !s.personal_servers_allowed {
        println!("Policy:      the space does not allow personal servers");
    }
    if let Some(e) = &s.last_error {
        println!("Last error:  {} [{}]", e.message, e.code);
    }
}

pub async fn servers(core: &Core, refresh: bool, json: bool) -> Result<u8, CliError> {
    let catalog = core.team().servers(refresh).await?;
    if json {
        output::json(&catalog);
        return Ok(OK);
    }
    let rows: Vec<Vec<String>> = catalog
        .servers
        .iter()
        .map(|s| {
            vec![
                s.name.clone(),
                format!("{}:{}", s.host, s.port),
                wire(&s.environment),
                s.group.clone().unwrap_or_default(),
                s.os_users.join(","),
                s.id.clone(),
            ]
        })
        .collect();
    output::table(
        &["NAME", "ADDRESS", "ENVIRONMENT", "GROUP", "OS USERS", "ID"],
        &rows,
    );
    Ok(OK)
}

pub async fn connect(core: Arc<Core>, server: &str, user: Option<String>) -> Result<u8, CliError> {
    let catalog = core.team().servers(false).await?;
    let s = lookup::find(
        &catalog.servers,
        server,
        "team server",
        |s| &s.id,
        |s| &s.name,
    )?;
    let os_user = match (user, s.os_users.as_slice()) {
        (Some(u), _) => u,
        (None, [only]) => only.clone(),
        (None, []) => {
            return Err(CliError::new(
                AUTH,
                format!("your access to {} includes no OS user", s.name),
            ));
        }
        (None, many) => {
            return Err(CliError::new(
                USAGE,
                format!(
                    "{} can be opened as {}; choose one with --user",
                    s.name,
                    many.join(", ")
                ),
            ));
        }
    };
    let server_id = s.id.clone();
    // Certificate renewal, presence and event delivery while the session runs.
    core.team().start_background();
    let result = connect::run(
        core.clone(),
        connect::Target::Team { server_id, os_user },
        connect::ConnectOptions::default(),
    )
    .await;
    // The end of the session belongs to the space's log: give its report a
    // moment to leave before the process exits (it stays queued otherwise
    // and goes out with the next run of the Desktop or the CLI).
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        for _ in 0..20 {
            match core.team().status().await {
                Ok(s) if s.open_sessions > 0 => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                _ => break,
            }
        }
        let _ = core.team().flush_outbox().await;
        let _ = core.team().send_presence().await;
    })
    .await;
    result
}

pub async fn logout(core: &Core) -> Result<u8, CliError> {
    let before = core.team().status().await?;
    if before.mode == TeamMode::Personal {
        eprintln!("Not signed in to a team space.");
        return Ok(OK);
    }
    core.team_logout().await?;
    eprintln!(
        "Signed out{}. The device key, the certificate and the cached catalog were removed from this computer.",
        before
            .space
            .map(|s| format!(" of {}", s.space_name))
            .unwrap_or_default()
    );
    Ok(OK)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spans_read_naturally() {
        assert_eq!(span(42), "42 s");
        assert_eq!(span(90), "1 min");
        assert_eq!(span(3600), "60 min");
        assert_eq!(span(7300), "2 h");
        assert_eq!(span(-200_000), "2 d");
    }
}
