//! `jafari-team-server`: `serve`, `migrate`, `init`, `rotate-secret`,
//! `disable-four-eyes`.

use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use jafari_team_server::config::Config;
use jafari_team_server::crypto::SecretBox;
use jafari_team_server::setup::{InitParams, disable_four_eyes, init_space, rotate_secret};
use jafari_team_server::store::pg::{PgStore, SchemaState};
use jafari_team_server::{AppState, SERVER_VERSION, http, notify, siem, tls};

const USAGE: &str = "\
Jafari Team Server

USAGE:
    jafari-team-server [--config <file.toml>] <command>

COMMANDS:
    serve [--migrate]    Run the server (--migrate applies pending migrations first)
    migrate              Apply database migrations and exit
    init                 Create the space, its two CAs and the owner account:
                           --space <slug>         short name used in key ids (acme)
                           --name <text>          display name of the space
                           --owner-email <email>
                           --owner-login <login>  default: the email's local part
                           --owner-name <text>    default: the login
                         The owner's initial password is read from
                         JAFARI_TEAM_INIT_OWNER_PASSWORD or generated and printed once.
    rotate-secret        Re-seal everything under a new server secret, in one
                         transaction. Stop every node first. The current secret
                         is the configured one; the new one is read from
                         JAFARI_TEAM_NEW_SECRET or JAFARI_TEAM_NEW_SECRET_FILE.
                         Afterwards configure the new secret and start the nodes.
    disable-four-eyes    Switch four-eyes off when nobody is left to approve
                         (audited, raises a notification)
    version              Print the version

CONFIGURATION (environment, or the same keys in lower case in the TOML file):
    JAFARI_TEAM_PUBLIC_URL        https://team.example.com      (required)
    JAFARI_TEAM_DATABASE_URL      postgres://user:pass@host/db  (required)
    JAFARI_TEAM_SECRET            >= 32 random characters       (required; or
    JAFARI_TEAM_SECRET_FILE         a file holding it). Seals the CA keys:
                                  losing it loses the CAs, leaking it leaks them.
    JAFARI_TEAM_LISTEN            default 127.0.0.1:8080
    JAFARI_TEAM_ADMIN_DIR         directory of the built web admin
    JAFARI_TEAM_TRUSTED_PROXY_HOPS  reverse proxies in front (default 0)
    JAFARI_TEAM_LOCAL_LOGIN       false disables local accounts
    JAFARI_TEAM_DANGEROUSLY_ALLOW_PLAIN_HTTP_PUBLIC_URL
                                  true accepts an http:// public URL that is not
                                  a loopback address (closed test networks only:
                                  passwords and tokens travel unencrypted)
    JAFARI_TEAM_TLS_CERT, JAFARI_TEAM_TLS_KEY
                                  PEM files: serve HTTPS directly (default: plain
                                  HTTP behind a reverse proxy). Re-read on SIGHUP
                                  and when the files change
    JAFARI_TEAM_CA_BACKEND        sealed (default) or pkcs11 (CA keys in an HSM):
      JAFARI_TEAM_PKCS11_MODULE     path of the PKCS#11 library
      JAFARI_TEAM_PKCS11_TOKEN_LABEL or JAFARI_TEAM_PKCS11_SLOT
      JAFARI_TEAM_PKCS11_PIN_FILE   file holding the user PIN (or
                                    JAFARI_TEAM_PKCS11_PIN); never an argument
      JAFARI_TEAM_PKCS11_KEY_TYPE   auto | ed25519 | ecdsa-p256 | ecdsa-p384
      JAFARI_TEAM_PKCS11_USER_CA_LABEL, JAFARI_TEAM_PKCS11_HOST_CA_LABEL
    JAFARI_TEAM_CA_ISSUE_LIMIT_PER_MINUTE  certificates one CA signs per minute
                                  at most (default 1000, 0 = no limit)
    JAFARI_TEAM_WEBAUTHN_REQUIRE_UV  true: security keys must verify the
                                  person (PIN or biometrics), not only touch
    JAFARI_TEAM_DB_MAX_CONNECTIONS, JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS,
    JAFARI_TEAM_AGENT_INSTALL_COMMAND, JAFARI_TEAM_OIDC_EXTRA_SCOPES,
    JAFARI_TEAM_LOG_FORMAT (text|json), JAFARI_TEAM_LOG (filter, default info)
";

fn init_logging(format: &str) {
    use tracing_subscriber::EnvFilter;
    // sqlx logs statements (never bound values) at debug; keep it quiet anyway.
    let filter = std::env::var("JAFARI_TEAM_LOG").unwrap_or_else(|_| "info,sqlx=warn".into());
    let filter = EnvFilter::try_new(filter).unwrap_or_else(|_| EnvFilter::new("info"));
    // Colours only for a person at a terminal: journald, `docker logs` and
    // log shippers would otherwise keep the escape sequences.
    let ansi = std::io::IsTerminal::is_terminal(&std::io::stderr());
    let builder = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(ansi)
        .with_writer(std::io::stderr);
    if format == "json" {
        builder.json().init();
    } else {
        builder.init();
    }
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

async fn connect(config: &Config) -> Result<PgStore, String> {
    PgStore::connect(&config.database_url, config.db_max_connections)
        .await
        .map_err(|e| format!("cannot connect to the database: {e}"))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}

async fn serve(config: Config, migrate: bool) -> Result<(), String> {
    let store = connect(&config).await?;
    if migrate {
        store.migrate().await.map_err(|e| e.to_string())?;
    }
    match store.schema_state().await.map_err(|e| e.to_string())? {
        SchemaState::Current(_) => {}
        SchemaState::Behind => {
            return Err(
                "the database schema is not up to date: run `jafari-team-server migrate`".into(),
            );
        }
        // Never run against a schema a newer release has changed: this
        // binary would misread it. (After a rollback: restore the backup
        // taken before the upgrade, or start the newer release again.)
        SchemaState::Ahead(version) => {
            return Err(format!(
                "the database schema is NEWER than this server (unknown migration {version}): \
                 refusing to start. Run the release that migrated it, or restore the backup \
                 taken before the upgrade"
            ));
        }
    }
    let listen = config.listen;
    if !config.is_https() {
        tracing::warn!(
            "the public URL is not https: session cookies are sent without `Secure`. \
             Use this for local development only"
        );
    }
    if config.insecure_http_override {
        tracing::error!(
            "DANGEROUS: the public URL is plain http on a non-loopback address \
             (JAFARI_TEAM_DANGEROUSLY_ALLOW_PLAIN_HTTP_PUBLIC_URL is set). Passwords, session \
             tokens and enrolment tokens cross the network unencrypted"
        );
    }
    if config.trusted_proxy_hops == 0 && !listen.ip().is_loopback() {
        tracing::warn!(
            "trusted_proxy_hops is 0: client addresses are taken from the TCP connection. If a \
             reverse proxy stands in front, every client shares its address (throttling, audit \
             log); set JAFARI_TEAM_TRUSTED_PROXY_HOPS to the number of proxies"
        );
    } else if config.trusted_proxy_hops > 0 {
        tracing::warn!(
            hops = config.trusted_proxy_hops,
            "client addresses are taken from X-Forwarded-For: make sure the server is reachable \
             only through the proxies, or clients can forge their address"
        );
    }
    // Fails before anything listens: a missing certificate file is a
    // configuration error, not something to discover at the first client.
    let tls = match &config.tls {
        Some(files) => Some(tls::Resolver::new(files.clone())?),
        None => None,
    };
    let state = AppState::new(Arc::new(store), config)?;
    {
        let mut tx = state.store.begin().await.map_err(|e| e.to_string())?;
        if tx.space().await.map_err(|e| e.to_string())?.is_none() {
            return Err("no space yet: run `jafari-team-server init` first".into());
        }
        // Every trusted CA key must open (right secret, HSM reachable, PIN
        // right, key present and matching) before the node takes requests.
        let cas = tx.cas().await.map_err(|e| e.to_string())?;
        state
            .signers
            .check(&state.secrets, &cas)
            .map_err(|e| format!("CA keys: {}", e.message))?;
    }

    tokio::spawn(siem::run(state.clone()));
    tokio::spawn(notify::run(state.clone()));
    tokio::spawn(jafari_team_server::gateway::run(state.clone()));
    let housekeeper = state.clone();
    tokio::spawn(async move {
        loop {
            let swept = async {
                let mut tx = housekeeper.store.begin().await?;
                tx.purge_expired(housekeeper.now()).await?;
                tx.commit().await
            };
            if let Err(error) = swept.await {
                tracing::warn!(%error, "housekeeping failed");
            }
            tokio::time::sleep(Duration::from_secs(300)).await;
        }
    });

    let listener = tokio::net::TcpListener::bind(listen)
        .await
        .map_err(|e| format!("cannot listen on {listen}: {e}"))?;
    match tls {
        Some(resolver) => {
            let server_config = resolver.server_config()?;
            resolver.spawn_reloader();
            let listener = tls::TlsListener::new(listener, server_config)
                .map_err(|e| format!("cannot listen on {listen}: {e}"))?;
            tracing::info!(%listen, version = SERVER_VERSION, "jafari-team-server is up (TLS)");
            axum::serve(listener, tls::WithPeer(http::router(state)))
                .with_graceful_shutdown(shutdown_signal())
                .await
                .map_err(|e| e.to_string())
        }
        None => {
            tracing::info!(%listen, version = SERVER_VERSION, "jafari-team-server is up");
            axum::serve(
                listener,
                http::router(state).into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(shutdown_signal())
            .await
            .map_err(|e| e.to_string())
        }
    }
}

async fn init(config: Config, args: &[String]) -> Result<(), String> {
    let need = |name: &str| flag_value(args, name).ok_or_else(|| format!("{name} is required"));
    let slug = need("--space")?;
    let email = need("--owner-email")?;
    let login = flag_value(args, "--owner-login").unwrap_or_else(|| {
        email
            .split('@')
            .next()
            .unwrap_or("owner")
            .to_ascii_lowercase()
    });
    let params = InitParams {
        name: flag_value(args, "--name").unwrap_or_else(|| slug.clone()),
        slug,
        owner_name: flag_value(args, "--owner-name").unwrap_or_else(|| login.clone()),
        owner_login: login,
        owner_email: email.clone(),
        owner_password: std::env::var("JAFARI_TEAM_INIT_OWNER_PASSWORD")
            .ok()
            .filter(|p| !p.is_empty()),
    };
    let store = connect(&config).await?;
    store.migrate().await.map_err(|e| e.to_string())?;
    let public_url = config.public_url.clone();
    let state = AppState::new(Arc::new(store), config)?;
    let outcome = init_space(&state, params).await?;
    // Deliberately stdout, not the log: the operator reads this once.
    println!("Space created. Sign in at {public_url}/login as {email}.");
    match outcome.generated_password {
        Some(p) => println!("Initial password (shown once, must be changed at first login): {p}"),
        None => println!("Initial password: the one given in JAFARI_TEAM_INIT_OWNER_PASSWORD."),
    }
    println!("User CA: {}", outcome.user_ca);
    println!("Host CA: {}", outcome.host_ca);
    Ok(())
}

fn new_secret() -> Result<String, String> {
    let direct = std::env::var("JAFARI_TEAM_NEW_SECRET")
        .ok()
        .filter(|s| !s.is_empty());
    let file = std::env::var("JAFARI_TEAM_NEW_SECRET_FILE")
        .ok()
        .filter(|s| !s.is_empty());
    let secret = match (direct, file) {
        (Some(s), None) => s,
        (None, Some(path)) => std::fs::read_to_string(&path)
            .map_err(|e| format!("cannot read {path}: {e}"))?
            .trim()
            .to_owned(),
        (Some(_), Some(_)) => {
            return Err(
                "set only one of JAFARI_TEAM_NEW_SECRET and JAFARI_TEAM_NEW_SECRET_FILE".into(),
            );
        }
        (None, None) => {
            return Err("the new secret is read from JAFARI_TEAM_NEW_SECRET or \
                 JAFARI_TEAM_NEW_SECRET_FILE"
                .into());
        }
    };
    Ok(secret)
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

async fn rotate(config: Config) -> Result<(), String> {
    let new = new_secret()?;
    if new == config.secret.as_str() {
        return Err("the new secret is the same as the current one".into());
    }
    let old = SecretBox::from_secret(&config.secret).map_err(|e| e.to_string())?;
    let new = SecretBox::from_secret(&new).map_err(|e| format!("the new secret: {e}"))?;
    let store = connect(&config).await?;
    let outcome = rotate_secret(&store, &old, &new, unix_now()).await?;
    println!(
        "Re-sealed under the new secret: {} CA key(s), {} TOTP secret(s), {} settings \
         secret(s), {} pending change(s).",
        outcome.cas, outcome.totp_secrets, outcome.settings_secrets, outcome.pending_changes
    );
    println!(
        "Now put the new secret into JAFARI_TEAM_SECRET (or its file) on every node and start \
         them. The old secret opens nothing any more; browser sessions get a new CSRF token."
    );
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let config_path = flag_value(&args, "--config");
    if let Some(i) = args.iter().position(|a| a == "--config") {
        args.drain(i..(i + 2).min(args.len()));
    }
    let command = args.first().map(String::as_str).unwrap_or("help");
    if matches!(command, "help" | "--help" | "-h") {
        print!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    if matches!(command, "version" | "--version" | "-V") {
        println!("jafari-team-server {SERVER_VERSION}");
        return ExitCode::SUCCESS;
    }
    let config = match Config::load(config_path.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("configuration: {e}");
            return ExitCode::from(2);
        }
    };
    init_logging(&config.log_format);
    let result = match command {
        "serve" => serve(config, args.iter().any(|a| a == "--migrate")).await,
        "migrate" => match connect(&config).await {
            Ok(store) => store.migrate().await.map_err(|e| e.to_string()),
            Err(e) => Err(e),
        },
        "init" => init(config, &args[1..]).await,
        "rotate-secret" => rotate(config).await,
        "disable-four-eyes" => match connect(&config).await {
            Ok(store) => disable_four_eyes(&store, unix_now()).await.map(|changed| {
                println!(
                    "{}",
                    if changed {
                        "Four-eyes is off. This was recorded in the audit log."
                    } else {
                        "Four-eyes was off already."
                    }
                );
            }),
            Err(e) => Err(e),
        },
        other => Err(format!("unknown command `{other}`; see --help")),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
