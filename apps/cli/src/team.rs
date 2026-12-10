//! `jafari team …`: the team space from the terminal. Sign-in happens in
//! the browser (the CLI prints the page and a code the person enters there,
//! then waits); nothing secret is ever typed here or passed as an argument.
//! The session, the device key and the certificate are the same ones the
//! Desktop uses. Since phase 2 also access on request (`team access …`) and
//! the team console (`team admin`).

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use jafari_core::Core;
use jafari_core::CoreEvent;
use jafari_core::remote::sudo_choice::SudoChoice;
use jafari_core::team::prepare::{TeamPreparePlan, TeamPrepareStep};
use jafari_core::team::proto::Environment;
use jafari_core::team::proto::gateway::ServerAccess;
use jafari_core::team::proto::phase2::{
    AccessRequest, AccessRequestInput, AccessRequestStatus, RequestableAccess,
};
use jafari_core::team::{TeamCertificateState, TeamMode, TeamState, TeamStatus, TeamVia};

use crate::cli::{AccessCmd, EnvArg, ViaArg};
use crate::connect;
use crate::exit::{AUTH, CliError, INTERRUPTED, OK, USAGE};
use crate::{lookup, output, prompt};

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
    eprintln!("  sign in there and enter this code: {}", info.user_code);
    eprintln!();
    eprintln!("  The page never shows the code: only enter it if you started this sign-in.");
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
    if s.access.pending_mine > 0 || s.access.active_grants > 0 {
        let ends = s
            .access
            .next_grant_end
            .map(|at| format!(", the first ends in {}", span(at - now)))
            .unwrap_or_default();
        println!(
            "Access:      {} request(s) pending, {} grant(s) in force{ends}",
            s.access.pending_mine, s.access.active_grants
        );
    }
    if s.access.awaiting_my_decision > 0 {
        println!(
            "Approvals:   {} request(s) await your decision (jafari team access inbox)",
            s.access.awaiting_my_decision
        );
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
                way_in(s.access).to_owned(),
                recorded(s.access, s.recorded).to_owned(),
                s.id.clone(),
            ]
        })
        .collect();
    output::table(
        &[
            "NAME",
            "ADDRESS",
            "ENVIRONMENT",
            "GROUP",
            "OS USERS",
            "VIA",
            "RECORDED",
            "ID",
        ],
        &rows,
    );
    Ok(OK)
}

/// How a server is reached, for the `VIA` column.
fn way_in(access: ServerAccess) -> &'static str {
    match access {
        ServerAccess::Direct => "direct",
        ServerAccess::Gateway => "gateway",
        ServerAccess::Both => "direct, gateway",
    }
}

/// Whether sessions are recorded, for the `RECORDED` column.
fn recorded(access: ServerAccess, recorded: bool) -> &'static str {
    match (access, recorded) {
        (ServerAccess::Direct, _) | (_, false) => "no",
        (ServerAccess::Gateway, true) => "yes",
        (ServerAccess::Both, true) => "via gateway",
    }
}

pub async fn connect(
    core: Arc<Core>,
    server: &str,
    user: Option<String>,
    via: ViaArg,
) -> Result<u8, CliError> {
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
    let via = match via {
        ViaArg::Auto => TeamVia::Auto,
        ViaArg::Direct => TeamVia::Direct,
        ViaArg::Gateway => TeamVia::Gateway,
    };
    // Said before the session starts: what is typed there may be recorded.
    let through_gateway = matches!(
        (s.access, via),
        (ServerAccess::Gateway, _) | (ServerAccess::Both, TeamVia::Gateway)
    );
    if through_gateway {
        let gateway = catalog
            .routes
            .iter()
            .find(|r| r.server_id == server_id)
            .and_then(|r| r.gateways.first())
            .map(|g| format!(" {}", g.name))
            .unwrap_or_default();
        if s.recorded {
            eprintln!(
                "Connecting to {} through the team's gateway{gateway}. This session is recorded.",
                s.name
            );
        } else {
            eprintln!(
                "Connecting to {} through the team's gateway{gateway}.",
                s.name
            );
        }
    }
    // Certificate renewal, presence and event delivery while the session runs.
    core.team().start_background();
    let result = connect::run(
        core.clone(),
        connect::Target::Team {
            server_id,
            os_user,
            via,
        },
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

// ---- «Подготовить сервер» -------------------------------------------------------

pub struct PrepareArgs {
    pub profile: String,
    pub server: String,
    pub yes: bool,
    pub plan_only: bool,
    pub no_sudo: bool,
    pub ask_sudo_password: bool,
    pub sudo_password_stdin: bool,
    pub accept_host_key: Option<String>,
    pub json: bool,
}

fn print_plan(plan: &TeamPreparePlan) {
    eprintln!(
        "Preparing {} ({}) for team access — {}, host key {}",
        plan.server_name,
        plan.address,
        if plan.openssh_version.is_empty() {
            "OpenSSH version unknown"
        } else {
            &plan.openssh_version
        },
        if plan.host_key_fingerprint.is_empty() {
            "missing"
        } else {
            &plan.host_key_fingerprint
        },
    );
    eprintln!();
    eprintln!("Files:");
    for f in &plan.files {
        eprintln!("  {} ({})", f.path, f.mode);
        for line in f.content.lines() {
            eprintln!("      {}", output::one_line(line, 160));
        }
    }
    eprintln!();
    eprintln!("Steps:");
    for c in &plan.commands {
        eprintln!("  {c}");
    }
    for w in &plan.warnings {
        eprintln!();
        eprintln!("Note: {}", w.message);
    }
    for b in &plan.blockers {
        eprintln!();
        eprintln!("In the way [{}]: {}", b.code, b.message);
    }
    eprintln!();
}

fn step_text(step: TeamPrepareStep) -> Option<&'static str> {
    Some(match step {
        TeamPrepareStep::Check => "Checking the server…",
        TeamPrepareStep::Certificate => "Having the host key signed by the space's host CA…",
        TeamPrepareStep::Apply => {
            "Saving the current files, writing the new ones, sshd -t, reload…"
        }
        TeamPrepareStep::Verify => "Test login with the team certificate on a new connection…",
        TeamPrepareStep::Confirm => "The login works: keeping the change…",
        TeamPrepareStep::Rollback => "The login failed: restoring the previous files…",
        TeamPrepareStep::Done | TeamPrepareStep::Failed => return None,
    })
}

pub async fn prepare(core: Arc<Core>, args: PrepareArgs) -> Result<u8, CliError> {
    // The sudo password is read before anything else touches stdin.
    let sudo = if args.no_sudo {
        SudoChoice::None
    } else if args.sudo_password_stdin {
        SudoChoice::Password {
            password: prompt::stdin_line()?,
        }
    } else if args.ask_sudo_password {
        SudoChoice::Password {
            password: prompt::secret("sudo password on the server: ")?,
        }
    } else {
        SudoChoice::NonInteractive
    };
    let servers = core.team().admin_servers().await?;
    let server = lookup::find(
        &servers,
        &args.server,
        "team server",
        |s| &s.id,
        |s| &s.name,
    )?;
    let server_id = server.id.clone();
    let profiles = core.list_profiles().await?;
    let profile =
        lookup::find(&profiles, &args.profile, "profile", |p| &p.id, |p| &p.name)?.clone();
    let jump = match &profile.jump_profile_id {
        Some(j) => profiles.iter().find(|x| &x.id == j).cloned(),
        None => None,
    };
    // The test login needs a fresh catalog and certificate.
    core.team().refresh().await?;
    let session = connect::open_quiet(
        &core,
        &profile,
        jump.as_ref(),
        &connect::ConnectOptions {
            auth: crate::auth::AuthOptions {
                accept_host_key: args.accept_host_key.clone(),
            },
            ..Default::default()
        },
    )
    .await?;
    let result = prepare_on(&core, &session, &server_id, sudo, &args).await;
    let _ = core.sessions().close(&session).await;
    result
}

async fn prepare_on(
    core: &Arc<Core>,
    session: &str,
    server_id: &str,
    sudo: SudoChoice,
    args: &PrepareArgs,
) -> Result<u8, CliError> {
    let plan = core.team_prepare_plan(session, server_id).await?;
    if args.json && args.plan_only {
        output::json(&plan);
    } else {
        print_plan(&plan);
    }
    if !plan.blockers.is_empty() {
        return Err(CliError::new(
            crate::exit::FAILURE,
            "the server cannot be prepared yet (see above); nothing was changed",
        ));
    }
    if args.plan_only {
        return Ok(OK);
    }
    if !args.yes {
        if !prompt::interactive() {
            return Err(CliError::new(
                USAGE,
                "not a terminal: pass --yes to apply the plan, or --plan to only print it",
            ));
        }
        if !prompt::confirm_yes("Apply this to the server?")? {
            eprintln!("Nothing was changed.");
            return Ok(OK);
        }
    }
    let mut events = core.events().subscribe();
    let progress = tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(CoreEvent::TeamPrepareProgress { progress }) => match step_text(progress.step) {
                    Some(text) => eprintln!("{text}"),
                    None => return,
                },
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
            }
        }
    });
    let outcome = core
        .team_prepare_apply(session, server_id, sudo, true)
        .await;
    let _ = tokio::time::timeout(Duration::from_secs(2), progress).await;
    match outcome {
        Ok(done) => {
            if args.json {
                output::json(&done);
            }
            eprintln!(
                "{} is ready for team access: the test login as {} worked{}. The host certificate is \
                 valid for {} — prepare the server again before it runs out.",
                done.server_name,
                done.verified_as,
                done.verified_via_gateway
                    .as_deref()
                    .map(|g| format!(" through the gateway {g}"))
                    .unwrap_or_default(),
                span(done.host_certificate_valid_before - now()),
            );
            Ok(OK)
        }
        Err(e) => {
            let payload = e.payload();
            if let Some(output) = payload
                .details
                .as_ref()
                .and_then(|d| d["output"].as_str())
                .filter(|o| !o.trim().is_empty())
            {
                eprintln!("The server said:");
                for line in output.lines().take(40) {
                    eprintln!("    {}", output::one_line(line, 200));
                }
            }
            Err(e.into())
        }
    }
}

// ---- «Управление командой» ------------------------------------------------------

pub async fn admin(core: &Core) -> Result<u8, CliError> {
    let link = core.team().admin_link().await?;
    let plain = core
        .team()
        .status()
        .await?
        .space
        .map(|s| s.server_url)
        .unwrap_or_default();
    if let Err(e) = open::that_detached(link.url.expose()) {
        // Never the one-time address: it would stay in the scrollback.
        return Err(CliError::new(
            crate::exit::FAILURE,
            format!("could not open a browser ({e}); open {plain} and sign in there"),
        ));
    }
    if link.opened.signed_in {
        eprintln!("The team console is opening in your browser, already signed in.");
    } else {
        let why = match link.opened.reason.as_deref() {
            Some("team.handoff_disabled") => "opening it signed in is switched off in this space",
            Some("team.forbidden") => "your role has no console",
            Some("team.signed_out") => "this computer's team session has ended",
            Some("team.handoff_unsupported") => "the Team Server is older than this feature",
            _ => "a one-time pass was not available",
        };
        eprintln!("The team console's sign-in page is opening in your browser ({why}).");
    }
    Ok(OK)
}

// ---- access on request ----------------------------------------------------------

fn env_of(e: EnvArg) -> Environment {
    match e {
        EnvArg::Production => Environment::Production,
        EnvArg::Staging => Environment::Staging,
        EnvArg::Development => Environment::Development,
        EnvArg::Testing => Environment::Testing,
    }
}

fn target(r: &AccessRequest) -> String {
    match (&r.environment, &r.group_id) {
        (Some(e), _) => wire(e),
        (None, Some(g)) => format!("group {g}"),
        (None, None) => r.principal.clone(),
    }
}

fn state(r: &AccessRequest, now: i64) -> String {
    match (r.status, r.grant_expires_at) {
        (AccessRequestStatus::Approved, Some(end)) if end > now => {
            format!("approved, {} left", span(end - now))
        }
        (AccessRequestStatus::Approved, _) => "approved, ended".to_owned(),
        (AccessRequestStatus::Pending, _) => {
            format!("pending, expires in {}", span(r.expires_at - now))
        }
        (status, _) => wire(&status),
    }
}

fn print_requests(list: &[AccessRequest], who: bool) {
    let now = now();
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|r| {
            let mut row = vec![r.id.clone()];
            if who {
                row.push(r.member_login.clone());
            }
            row.extend([
                target(r),
                span(i64::from(r.duration_secs)),
                state(r, now),
                r.reason.clone(),
            ]);
            row
        })
        .collect();
    if who {
        output::table(&["ID", "WHO", "ACCESS", "FOR", "STATE", "REASON"], &rows);
    } else {
        output::table(&["ID", "ACCESS", "FOR", "STATE", "REASON"], &rows);
    }
}

fn print_offer(list: &[RequestableAccess]) {
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|o| {
            let mut what: Vec<String> = o.environments.iter().map(wire).collect();
            what.extend(
                o.groups
                    .iter()
                    .map(|g| format!("group {} ({})", g.name, g.id)),
            );
            vec![
                o.policy_name.clone(),
                what.join(", "),
                format!("up to {}", span(i64::from(o.max_duration_secs))),
            ]
        })
        .collect();
    output::table(&["POLICY", "YOU MAY ASK FOR", "DURATION"], &rows);
}

pub async fn access(core: &Core, cmd: AccessCmd) -> Result<u8, CliError> {
    let team = core.team();
    match cmd {
        AccessCmd::Offer { json } => {
            let offer = team.access_requestable().await?;
            if json {
                output::json(&offer);
            } else if offer.is_empty() {
                eprintln!("Nothing to ask for: no on-request policy covers you.");
            } else {
                print_offer(&offer);
            }
        }
        AccessCmd::List { json } => {
            let mine = team.access_requests().await?;
            if json {
                output::json(&mine);
            } else {
                print_requests(&mine, false);
            }
        }
        AccessCmd::Request {
            env,
            group,
            duration,
            reason,
            wait,
            json,
        } => {
            let mut request = team
                .access_request(AccessRequestInput {
                    environment: env.map(env_of),
                    group_id: group,
                    duration_secs: duration,
                    reason,
                })
                .await?;
            if !json {
                eprintln!(
                    "Requested {} for {} ({}).",
                    target(&request),
                    span(i64::from(duration)),
                    request.id
                );
            }
            if wait && request.status == AccessRequestStatus::Pending {
                if !json {
                    eprintln!("Waiting for a decision (Ctrl+C stops waiting; the request stays)…");
                }
                request = tokio::select! {
                    r = wait_decided(core, &request.id) => r?,
                    _ = tokio::signal::ctrl_c() => {
                        return Err(CliError::new(INTERRUPTED, "stopped waiting; the request is still pending"));
                    }
                };
            }
            if json {
                output::json(&request);
            } else if request.status != AccessRequestStatus::Pending {
                let by = request
                    .decided_by_login
                    .as_deref()
                    .map(|l| format!(" by {l}"))
                    .unwrap_or_default();
                eprintln!("{}{by}.", state(&request, now()));
            }
            if request.status != AccessRequestStatus::Approved
                && request.status != AccessRequestStatus::Pending
            {
                return Ok(AUTH);
            }
        }
        AccessCmd::Cancel { id } => {
            let r = team.access_cancel(&id).await?;
            eprintln!("Request {} is {}.", r.id, wire(&r.status));
        }
        AccessCmd::Inbox { json } => {
            let inbox = team.access_inbox().await?;
            if json {
                output::json(&inbox);
            } else if inbox.is_empty() {
                eprintln!("No request awaits your decision.");
            } else {
                print_requests(&inbox, true);
            }
        }
        AccessCmd::Approve { id, comment } => {
            let r = team.access_decide(&id, true, comment).await?;
            eprintln!(
                "Approved: {} for {} ({}).",
                r.member_login,
                target(&r),
                r.id
            );
        }
        AccessCmd::Deny { id, comment } => {
            let r = team.access_decide(&id, false, comment).await?;
            eprintln!("Denied: {} for {} ({}).", r.member_login, target(&r), r.id);
        }
        AccessCmd::Granted { json } => {
            let granted = team.access_granted().await?;
            if json {
                output::json(&granted);
            } else if granted.is_empty() {
                eprintln!("No running grant of others is yours to end.");
            } else {
                print_requests(&granted, true);
            }
        }
        AccessCmd::End { id, comment } => {
            let r = team.access_end_grant(&id, comment).await?;
            eprintln!(
                "Ended: the access of {} to {} ({}).",
                r.member_login,
                target(&r),
                r.id
            );
        }
    }
    Ok(OK)
}

/// Polls the member's requests until `id` is decided. Each look also lets
/// the core follow a grant that started (new catalog, new certificate).
async fn wait_decided(core: &Core, id: &str) -> Result<AccessRequest, CliError> {
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let mine = core.team().access_requests().await?;
        match mine.into_iter().find(|r| r.id == id) {
            Some(r) if r.status != AccessRequestStatus::Pending => return Ok(r),
            Some(_) => {}
            None => {
                return Err(CliError::new(
                    crate::exit::NOT_FOUND,
                    format!("the request {id} is gone"),
                ));
            }
        }
    }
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
