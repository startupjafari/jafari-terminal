//! `jafari-team-server`: `serve`, `migrate`, `init`.

use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use jafari_team_server::config::Config;
use jafari_team_server::setup::{InitParams, init_space};
use jafari_team_server::store::pg::PgStore;
use jafari_team_server::{AppState, SERVER_VERSION, http, siem};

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
    JAFARI_TEAM_DB_MAX_CONNECTIONS, JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS,
    JAFARI_TEAM_AGENT_INSTALL_COMMAND, JAFARI_TEAM_OIDC_EXTRA_SCOPES,
    JAFARI_TEAM_LOG_FORMAT (text|json), JAFARI_TEAM_LOG (filter, default info)
";

fn init_logging(format: &str) {
    use tracing_subscriber::EnvFilter;
    // sqlx logs statements (never bound values) at debug; keep it quiet anyway.
    let filter = std::env::var("JAFARI_TEAM_LOG").unwrap_or_else(|_| "info,sqlx=warn".into());
    let filter = EnvFilter::try_new(filter).unwrap_or_else(|_| EnvFilter::new("info"));
    let builder = tracing_subscriber::fmt()
        .with_env_filter(filter)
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
    if !store.schema_current().await.map_err(|e| e.to_string())? {
        return Err(
            "the database schema is not up to date: run `jafari-team-server migrate`".into(),
        );
    }
    let listen = config.listen;
    if !config.is_https() {
        tracing::warn!(
            "the public URL is not https: session cookies are sent without `Secure`. \
             Use this for local development only"
        );
    }
    let state = AppState::new(Arc::new(store), config)?;
    {
        let mut tx = state.store.begin().await.map_err(|e| e.to_string())?;
        if tx.space().await.map_err(|e| e.to_string())?.is_none() {
            return Err("no space yet: run `jafari-team-server init` first".into());
        }
    }

    tokio::spawn(siem::run(state.clone()));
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
    tracing::info!(%listen, version = SERVER_VERSION, "jafari-team-server is up");
    axum::serve(
        listener,
        http::router(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .map_err(|e| e.to_string())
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
