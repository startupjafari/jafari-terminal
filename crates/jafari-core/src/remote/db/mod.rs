//! Database Manager (ТЗ §21), agentless: queries run on the server through
//! its own client (`psql`, `mysql`/`mariadb`, `sqlite3`, `redis-cli`,
//! `mongosh`) over the remote engine — the database is reached the way the
//! server reaches it (localhost, a socket, a private network), so nothing
//! is exposed and no port is forwarded (ТЗ «через SSH»).
//!
//! Safety model:
//! - Connections are saved per SSH profile without secrets; a password goes
//!   to the secret store (OS keychain or the vault) and reaches the client
//!   only on stdin ([`scripts`]): never on a command line, in the preview,
//!   the audit or the history.
//! - The SQL text is lexed ([`sql`]): client commands that would run a shell
//!   on the server (`\!`, `system`, `.shell`) are refused; every statement is
//!   classified. Reads run under a server-enforced read-only session
//!   (`default_transaction_read_only`, `SET SESSION TRANSACTION READ ONLY`,
//!   `sqlite3 -readonly`). Anything else is a registry *action*
//!   (Caution, or Destructive for DROP/TRUNCATE/DELETE/UPDATE without WHERE)
//!   confirmed by the user and written to the audit with the statements'
//!   verbs and object names (never their literals).
//! - A connection marked read-only (the default for a new connection on a
//!   production server) refuses writes outright.
//! - Results are capped by rows and bytes.

pub mod parse;
pub mod scripts;
pub mod sql;
mod store;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::registry::{CommandDef, Danger};
use super::shell::{Cmd, Script, check_abs_path};
use super::{CommandOutput, RunOptions};
use crate::{Core, CoreError, CoreResult};
use jafari_security::SecretString;
use jafari_storage::Environment;
use parse::{DbResultSet, DbStatementResult, DbStatementStatus, Raw};
use sql::{Dialect, StatementKind};

pub use store::DbHistoryEntry;

// ---- registry -----------------------------------------------------------------------

pub static DB_PING: CommandDef = CommandDef::read("db.ping", "БД: проверка подключения")
    .with_timeout(Duration::from_secs(30))
    .with_limit(256 * 1024);
pub static DB_SCHEMA: CommandDef = CommandDef::read("db.schema", "БД: структура")
    .with_timeout(Duration::from_secs(60))
    .with_limit(8 * 1024 * 1024);
pub static DB_TABLE: CommandDef = CommandDef::read("db.table", "БД: столбцы и индексы")
    .with_timeout(Duration::from_secs(60))
    .with_limit(2 * 1024 * 1024);
pub static DB_BROWSE: CommandDef = CommandDef::read("db.browse", "БД: просмотр данных")
    .with_timeout(Duration::from_secs(150))
    .with_limit(QUERY_LIMIT);
pub static DB_QUERY: CommandDef = CommandDef::read("db.query", "БД: запрос на чтение")
    .with_timeout(Duration::from_secs(150))
    .with_limit(QUERY_LIMIT);
// ── s7d: auto-refreshed every few seconds: a background poll ──
pub static DB_ACTIVITY: CommandDef = CommandDef::read("db.activity", "БД: активные подключения")
    .with_timeout(Duration::from_secs(30))
    .with_limit(4 * 1024 * 1024)
    .polled();
// ── end s7d ──
pub static DB_DIAGNOSTICS: CommandDef =
    CommandDef::read("db.diagnostics", "БД: диагностика производительности")
        .with_timeout(Duration::from_secs(60))
        .with_limit(4 * 1024 * 1024);
pub static DB_REDIS_KEYS: CommandDef = CommandDef::read("db.redis_keys", "Redis: ключи")
    .with_timeout(Duration::from_secs(60))
    .with_limit(8 * 1024 * 1024);
pub static DB_REDIS_KEY: CommandDef = CommandDef::read("db.redis_key", "Redis: значение ключа")
    .with_timeout(Duration::from_secs(30))
    .with_limit(4 * 1024 * 1024);
pub static DB_WRITE: CommandDef =
    CommandDef::action("db.write", "БД: изменяющий запрос", Danger::Caution)
        .with_timeout(Duration::from_secs(300))
        .with_limit(QUERY_LIMIT);
pub static DB_WRITE_DESTRUCTIVE: CommandDef = CommandDef::action(
    "db.write_destructive",
    "БД: запрос, удаляющий данные",
    Danger::Destructive,
)
.with_timeout(Duration::from_secs(300))
.with_limit(QUERY_LIMIT);

/// Bytes of client output read per query.
pub const QUERY_LIMIT: usize = 16 * 1024 * 1024;
/// Longest query text accepted.
pub const MAX_QUERY_TEXT: usize = 1024 * 1024;
/// Most statements (or Redis commands) in one run.
pub const MAX_STATEMENTS: usize = 500;
pub const MAX_REDIS_COMMANDS: usize = 100;
/// Rows kept per result set by default and at most.
pub const DEFAULT_ROWS: u32 = 1000;
pub const MAX_ROWS: u32 = 10_000;

// ---- types --------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DbEngine {
    Postgres,
    Mysql,
    Mariadb,
    Sqlite,
    Redis,
    Mongo,
}

impl DbEngine {
    pub fn dialect(self) -> Option<Dialect> {
        match self {
            Self::Postgres => Some(Dialect::Postgres),
            Self::Mysql | Self::Mariadb => Some(Dialect::Mysql),
            Self::Sqlite => Some(Dialect::Sqlite),
            Self::Redis | Self::Mongo => None,
        }
    }
}

/// A saved connection (no secret: `has_password` says one is stored).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbConnection {
    pub id: String,
    pub name: String,
    pub engine: DbEngine,
    /// As the server sees it; empty = the client's default (local socket).
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    /// Database name; the file path for SQLite; the number for Redis.
    pub database: String,
    /// Writes refused (ТЗ §21: the default for new production connections).
    pub read_only: bool,
    pub has_password: bool,
    #[ts(type = "number")]
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbConnectionInput {
    pub name: String,
    pub engine: DbEngine,
    pub host: String,
    pub port: Option<u16>,
    pub user: String,
    pub database: String,
    /// `None` on a new connection: read-only on a production server.
    pub read_only: Option<bool>,
    /// `None` keeps the stored password; `""` removes it.
    pub password: Option<String>,
}

/// The connections of a server and what a new one defaults to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbConnections {
    pub connections: Vec<DbConnection>,
    pub environment: Environment,
    /// New connections start read-only here.
    pub read_only_default: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbPing {
    pub version: String,
    pub duration_ms: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DbObjectKind {
    Table,
    View,
    MaterializedView,
    ForeignTable,
    Collection,
    /// A Redis logical database (`db0`).
    Keyspace,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbObject {
    /// Postgres schema, MySQL database, Mongo database; empty for SQLite.
    pub schema: String,
    pub name: String,
    pub kind: DbObjectKind,
    /// Estimated rows / documents / keys.
    #[ts(type = "number | null")]
    pub rows: Option<i64>,
    #[ts(type = "number | null")]
    pub bytes: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbSchema {
    pub version: Option<String>,
    pub databases: Vec<String>,
    pub objects: Vec<DbObject>,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub primary: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbTableInfo {
    pub columns: Vec<DbColumn>,
    pub indexes: DbResultSet,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbQueryResult {
    pub statements: Vec<DbStatementResult>,
    /// The run changed data (it was confirmed and audited).
    pub write: bool,
    pub duration_ms: u32,
    /// The output limit was reached.
    pub truncated: bool,
}

/// One diagnostic view (its id names the i18n title in the UI).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbDiagSection {
    pub id: String,
    pub result: Option<DbResultSet>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbDiagnostics {
    pub sections: Vec<DbDiagSection>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbRedisKeys {
    pub keys: Vec<String>,
    /// More keys match than listed.
    pub more: bool,
    /// `db0:keys=12,expires=0,…` lines of `INFO keyspace`.
    pub keyspace: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbRedisKey {
    pub key: String,
    /// `string`, `hash`, `list`, `set`, `zset`, `stream`, `none`.
    pub key_type: String,
    /// Seconds; -1 no expiry, -2 gone.
    #[ts(type = "number | null")]
    pub ttl: Option<i64>,
    #[ts(type = "number | null")]
    pub length: Option<i64>,
    /// The first part of the value, as redis-cli shows it.
    pub value: String,
}

// ---- validation ---------------------------------------------------------------------

fn plain_text(field: &str, v: &str, max: usize) -> CoreResult<()> {
    if v.len() > max {
        return Err(CoreError::invalid(field, "is too long"));
    }
    if v.chars().any(char::is_control) {
        return Err(CoreError::invalid(field, "contains control characters"));
    }
    if v.starts_with('-') {
        return Err(CoreError::invalid(field, "must not start with '-'"));
    }
    Ok(())
}

/// Checks and normalizes what the user typed.
pub fn check_input(input: &DbConnectionInput) -> CoreResult<()> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(CoreError::invalid("name", "is empty"));
    }
    plain_text("name", name, 100)?;
    let host = input.host.trim();
    if !host.is_empty()
        && (host.len() > 253
            || host.starts_with('-')
            || !host.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '_' | '%' | '/')
            }))
    {
        return Err(CoreError::invalid(
            "host",
            "not a host name, address or socket path",
        ));
    }
    if input.port == Some(0) {
        return Err(CoreError::invalid("port", "must be 1–65535"));
    }
    plain_text("user", input.user.trim(), 128)?;
    let db = input.database.trim();
    match input.engine {
        DbEngine::Sqlite => check_abs_path("database", db)?,
        DbEngine::Redis => {
            if !db.is_empty() && db.parse::<u16>().is_err() {
                return Err(CoreError::invalid(
                    "database",
                    "a Redis database is a number",
                ));
            }
        }
        _ => plain_text("database", db, 255)?,
    }
    if let Some(p) = &input.password
        && (p.len() > 1024 || p.contains(['\0', '\n', '\r']))
    {
        return Err(CoreError::invalid(
            "password",
            "too long or contains a line break",
        ));
    }
    Ok(())
}

/// A schema / table / collection name used in a generated query.
pub fn check_db_name(field: &str, v: &str) -> CoreResult<()> {
    if v.is_empty() && field != "schema" {
        return Err(CoreError::invalid(field, "is empty"));
    }
    if v.len() > 255 || v.chars().any(char::is_control) || v.contains('\\') {
        return Err(CoreError::invalid(field, "unexpected characters"));
    }
    Ok(())
}

// ---- fixed queries ------------------------------------------------------------------

const PG_VERSION: &str = "select version()";
const PG_DATABASES: &str =
    "select datname from pg_database where not datistemplate and datallowconn order by 1";
const PG_OBJECTS: &str = "select n.nspname, c.relname, c.relkind::text, \
greatest(c.reltuples, -1)::bigint, case when c.relkind in ('r','m','p') then pg_total_relation_size(c.oid) end \
from pg_class c join pg_namespace n on n.oid = c.relnamespace \
where c.relkind in ('r','p','v','m','f') and n.nspname <> 'information_schema' \
and n.nspname not like 'pg\\_%' order by 1, 2 limit 5001";
const MY_VERSION: &str = "select version()";
const MY_DATABASES: &str = "show databases";
const MY_OBJECTS: &str = "select table_schema, table_name, table_type, table_rows, \
data_length + index_length from information_schema.tables \
where table_schema not in ('mysql','information_schema','performance_schema','sys') \
order by 1, 2 limit 5001";
const SQLITE_VERSION: &str = "select sqlite_version()";
const SQLITE_OBJECTS: &str = "select '', name, type, null, null from sqlite_master \
where type in ('table','view') and name not like 'sqlite\\_%' escape '\\' order by name limit 5001";

const PG_ACTIVITY: &str = "select pid, usename as user, datname as database, \
application_name as application, client_addr::text as client, state, \
date_trunc('second', now() - query_start)::text as duration, \
wait_event_type || ':' || wait_event as wait, left(query, 500) as query \
from pg_stat_activity where pid <> pg_backend_pid() order by query_start nulls last limit 1000";
const MY_ACTIVITY: &str = "select ID as id, USER as user, HOST as host, DB as db, \
COMMAND as command, TIME as seconds, STATE as state, left(INFO, 500) as query \
from information_schema.PROCESSLIST order by TIME desc limit 1000";

const PG_DIAG: &[(&str, &str)] = &[
    (
        "pg.database",
        "select numbackends as connections, xact_commit as commits, xact_rollback as rollbacks, \
round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2) as cache_hit_pct, \
deadlocks, conflicts, temp_files, pg_size_pretty(temp_bytes) as temp_size, \
pg_size_pretty(pg_database_size(datname)) as size, stats_reset::text \
from pg_stat_database where datname = current_database()",
    ),
    (
        "pg.longRunning",
        "select pid, usename as user, state, date_trunc('second', now() - query_start)::text as duration, \
wait_event_type || ':' || wait_event as wait, left(query, 300) as query from pg_stat_activity \
where state <> 'idle' and pid <> pg_backend_pid() and query_start < now() - interval '5 seconds' \
order by query_start limit 50",
    ),
    (
        "pg.locks",
        "select l.locktype, l.mode, l.granted, a.pid, a.usename as user, \
date_trunc('second', now() - a.query_start)::text as duration, left(a.query, 200) as query \
from pg_locks l join pg_stat_activity a on a.pid = l.pid where not l.granted limit 100",
    ),
    (
        "pg.tables",
        "select schemaname || '.' || relname as table, seq_scan, idx_scan, n_live_tup as live_rows, \
n_dead_tup as dead_rows, last_autovacuum::text, last_autoanalyze::text \
from pg_stat_user_tables order by seq_scan desc nulls last limit 30",
    ),
    (
        "pg.statements",
        "select left(query, 200) as query, calls, round(total_exec_time::numeric, 1) as total_ms, \
round(mean_exec_time::numeric, 2) as mean_ms, rows from pg_stat_statements \
order by total_exec_time desc limit 30",
    ),
];
const MY_DIAG: &[(&str, &str)] = &[
    (
        "my.status",
        "show global status where Variable_name in ('Uptime','Threads_connected','Threads_running',\
'Max_used_connections','Questions','Slow_queries','Aborted_connects','Aborted_clients',\
'Created_tmp_disk_tables','Innodb_buffer_pool_read_requests','Innodb_buffer_pool_reads',\
'Innodb_row_lock_waits','Innodb_row_lock_time_avg','Table_locks_waited')",
    ),
    (
        "my.longRunning",
        "select ID as id, USER as user, DB as db, COMMAND as command, TIME as seconds, STATE as state, \
left(INFO, 300) as query from information_schema.PROCESSLIST \
where COMMAND <> 'Sleep' and TIME >= 5 order by TIME desc limit 50",
    ),
    (
        "my.tables",
        "select concat(table_schema, '.', table_name) as `table`, table_rows as `rows`, \
data_length as data_bytes, index_length as index_bytes, data_free as free_bytes \
from information_schema.tables where table_schema not in \
('mysql','information_schema','performance_schema','sys') \
order by data_length + index_length desc limit 30",
    ),
];
const SQLITE_DIAG: &[(&str, &str)] = &[(
    "sqlite.file",
    "select (select page_count from pragma_page_count()) as pages, \
(select page_size from pragma_page_size()) as page_size, \
(select freelist_count from pragma_freelist_count()) as free_pages, \
(select journal_mode from pragma_journal_mode()) as journal_mode, \
(select count(*) from sqlite_master where type = 'table') as tables, \
(select count(*) from sqlite_master where type = 'index') as indexes",
)];

fn table_sql(engine: DbEngine, schema: &str, table: &str) -> Vec<String> {
    let s = sql::quote_literal(schema);
    let t = sql::quote_literal(table);
    match engine {
        DbEngine::Postgres | DbEngine::Mysql | DbEngine::Mariadb => {
            let pk = "exists (select 1 from information_schema.table_constraints tc \
join information_schema.key_column_usage k on k.constraint_name = tc.constraint_name \
and k.table_schema = tc.table_schema and k.table_name = tc.table_name \
where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = c.table_schema \
and tc.table_name = c.table_name and k.column_name = c.column_name)";
            let columns = format!(
                "select c.column_name, c.data_type, c.is_nullable, c.column_default, \
case when {pk} then 1 else 0 end from information_schema.columns c \
where c.table_schema = {s} and c.table_name = {t} order by c.ordinal_position"
            );
            let indexes = if engine == DbEngine::Postgres {
                format!(
                    "select indexname as name, indexdef as definition from pg_indexes \
where schemaname = {s} and tablename = {t} order by 1"
                )
            } else {
                format!(
                    "select index_name as name, group_concat(column_name order by seq_in_index) as columns, \
case when max(non_unique) = 0 then 'unique' else '' end as kind from information_schema.statistics \
where table_schema = {s} and table_name = {t} group by index_name order by 1"
                )
            };
            vec![columns, indexes]
        }
        DbEngine::Sqlite => vec![
            format!(
                "select name, type, case when \"notnull\" then 'NO' else 'YES' end, dflt_value, \
case when pk > 0 then 1 else 0 end from pragma_table_info({t})"
            ),
            format!(
                "select name, sql as definition from sqlite_master where type = 'index' \
and tbl_name = {t} order by name"
            ),
        ],
        DbEngine::Redis | DbEngine::Mongo => Vec::new(),
    }
}

fn browse_sql(
    engine: DbEngine,
    schema: &str,
    table: &str,
    offset: u32,
    limit: u32,
) -> CoreResult<String> {
    let d = engine
        .dialect()
        .ok_or_else(|| CoreError::invalid("engine", "not a SQL database"))?;
    let name = if schema.is_empty() {
        sql::quote_ident(table, d)
    } else {
        format!(
            "{}.{}",
            sql::quote_ident(schema, d),
            sql::quote_ident(table, d)
        )
    };
    Ok(format!(
        "select * from {name} limit {limit} offset {offset}"
    ))
}

// ---- redis commands -------------------------------------------------------------------

/// Commands that never change data.
const REDIS_READ: &[&str] = &[
    "get",
    "mget",
    "strlen",
    "getrange",
    "exists",
    "type",
    "ttl",
    "pttl",
    "expiretime",
    "pexpiretime",
    "scan",
    "hget",
    "hgetall",
    "hmget",
    "hkeys",
    "hvals",
    "hlen",
    "hexists",
    "hscan",
    "hstrlen",
    "hrandfield",
    "lrange",
    "llen",
    "lindex",
    "lpos",
    "smembers",
    "scard",
    "sismember",
    "smismember",
    "srandmember",
    "sscan",
    "sinter",
    "sunion",
    "sdiff",
    "sintercard",
    "zrange",
    "zrangebyscore",
    "zrevrange",
    "zrevrangebyscore",
    "zrangebylex",
    "zrevrangebylex",
    "zcard",
    "zcount",
    "zscore",
    "zmscore",
    "zrank",
    "zrevrank",
    "zscan",
    "zlexcount",
    "zrandmember",
    "xrange",
    "xrevrange",
    "xlen",
    "xinfo",
    "xpending",
    "info",
    "dbsize",
    "ping",
    "echo",
    "time",
    "lastsave",
    "randomkey",
    "bitcount",
    "getbit",
    "bitpos",
    "pfcount",
    "geopos",
    "geodist",
    "geohash",
    "georadius_ro",
    "georadiusbymember_ro",
    "geosearch",
    "role",
    "touch",
    "substr",
    "lcs",
    "object",
    "dump",
    "sort_ro",
    "keys",
];
/// Read only with these sub-commands.
const REDIS_READ_SUB: &[(&str, &[&str])] = &[
    (
        "memory",
        &["usage", "stats", "doctor", "malloc-stats", "help"],
    ),
    ("client", &["list", "info", "getname", "id", "help"]),
    ("slowlog", &["get", "len", "help"]),
    ("config", &["get", "help"]),
    (
        "command",
        &["count", "info", "docs", "list", "getkeys", "help"],
    ),
    ("latency", &["latest", "history", "doctor", "graph", "help"]),
    (
        "cluster",
        &[
            "info",
            "nodes",
            "slots",
            "shards",
            "myid",
            "keyslot",
            "countkeysinslot",
        ],
    ),
    ("acl", &["whoami", "cat", "list", "users", "log", "help"]),
    ("module", &["list", "help"]),
    ("function", &["list", "stats", "dump", "help"]),
    (
        "pubsub",
        &[
            "channels",
            "numsub",
            "numpat",
            "shardchannels",
            "shardnumsub",
            "help",
        ],
    ),
];
/// Never run: they block or stream until killed, or take over the connection.
const REDIS_REFUSED: &[&str] = &[
    "monitor",
    "subscribe",
    "psubscribe",
    "ssubscribe",
    "sync",
    "psync",
    "multi",
    "exec",
    "watch",
    "debug",
];
/// Writes that lose data or availability.
const REDIS_DESTRUCTIVE: &[&str] = &[
    "flushall",
    "flushdb",
    "del",
    "unlink",
    "shutdown",
    "replicaof",
    "slaveof",
    "failover",
    "swapdb",
    "cluster",
    "module",
    "acl",
    "config",
    "script",
    "function",
    "migrate",
    "rename",
    "restore",
    "move",
    "eval",
    "evalsha",
    "eval_ro",
    "evalsha_ro",
    "fcall",
    "fcall_ro",
    "getdel",
    "expire",
    "pexpire",
    "expireat",
    "pexpireat",
    "client",
    "save",
    "bgsave",
    "bgrewriteaof",
];

/// Splits one Redis command line like redis-cli does: words, `"…"` with
/// escapes (`\" \\ \n \r \t \xHH`) and `'…'` (only `\'`).
pub fn redis_words(line: &str) -> CoreResult<Vec<String>> {
    let mut out = Vec::new();
    let mut it = line.chars().peekable();
    loop {
        while it.peek().is_some_and(|c| c.is_whitespace()) {
            it.next();
        }
        let Some(&c) = it.peek() else { break };
        let mut w = String::new();
        if c == '"' || c == '\'' {
            it.next();
            let mut closed = false;
            while let Some(ch) = it.next() {
                if ch == c {
                    closed = true;
                    break;
                }
                if ch == '\\' {
                    let Some(e) = it.next() else { break };
                    if c == '\'' {
                        if e != '\'' {
                            w.push('\\');
                        }
                        w.push(e);
                        continue;
                    }
                    match e {
                        'n' => w.push('\n'),
                        'r' => w.push('\r'),
                        't' => w.push('\t'),
                        'x' => {
                            let h: String = [it.next(), it.next()].iter().flatten().collect();
                            let b = u8::from_str_radix(&h, 16)
                                .map_err(|_| CoreError::invalid("command", "bad \\x escape"))?;
                            w.push(char::from(b));
                        }
                        other => w.push(other),
                    }
                    continue;
                }
                w.push(ch);
            }
            if !closed {
                return Err(CoreError::invalid("command", "unbalanced quotes"));
            }
        } else {
            while let Some(&ch) = it.peek() {
                if ch.is_whitespace() {
                    break;
                }
                w.push(ch);
                it.next();
            }
        }
        out.push(w);
    }
    Ok(out)
}

/// Read, or the danger of a write; refused commands are an error.
pub fn redis_classify(words: &[String]) -> CoreResult<(StatementKind, Danger)> {
    let name = words
        .first()
        .map(|w| w.to_ascii_lowercase())
        .unwrap_or_default();
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
        || name.starts_with('-')
    {
        return Err(CoreError::invalid("command", "not a Redis command name"));
    }
    if REDIS_REFUSED.contains(&name.as_str()) {
        return Err(CoreError::domain(
            "db.redis_refused",
            format!(
                "{} is not supported here (it blocks or takes over the connection)",
                name.to_ascii_uppercase()
            ),
        ));
    }
    if REDIS_READ.contains(&name.as_str()) {
        return Ok((StatementKind::Read, Danger::Safe));
    }
    let sub = words
        .get(1)
        .map(|w| w.to_ascii_lowercase())
        .unwrap_or_default();
    if REDIS_READ_SUB
        .iter()
        .any(|(n, subs)| *n == name && subs.contains(&sub.as_str()))
    {
        return Ok((StatementKind::Read, Danger::Safe));
    }
    let danger = if REDIS_DESTRUCTIVE.contains(&name.as_str()) {
        Danger::Destructive
    } else {
        Danger::Caution
    };
    Ok((StatementKind::Write, danger))
}

/// The command for the history and the audit: arguments of commands that
/// carry secrets masked.
fn redis_masked(words: &[String]) -> String {
    let name = words
        .first()
        .map(|w| w.to_ascii_lowercase())
        .unwrap_or_default();
    let secret = matches!(
        name.as_str(),
        "auth" | "hello" | "acl" | "config" | "migrate"
    );
    words
        .iter()
        .enumerate()
        .map(|(i, w)| {
            if secret && i >= 2 || (name == "auth" && i == 1) {
                "***".to_owned()
            } else if w.is_empty() || w.chars().any(|c| c.is_whitespace() || c == '"') {
                format!("\"{}\"", w.replace('\\', "\\\\").replace('"', "\\\""))
            } else {
                w.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// ---- results ------------------------------------------------------------------------

/// Client-level failures (missing client, cannot connect) as errors.
fn client_failure(out: &CommandOutput, finished: usize) -> Option<CoreError> {
    let err = out.stderr.trim();
    if let Some(rest) = err.lines().find_map(|l| l.strip_prefix("jt:no-client ")) {
        return Some(CoreError::domain(
            "db.no_client",
            format!("{rest} is not installed on the server"),
        ));
    }
    if out.exit_code == Some(127) {
        return Some(CoreError::domain("db.no_client", first_lines(err)));
    }
    if finished > 0 {
        return None;
    }
    let lower = err.to_ascii_lowercase();
    let code = if lower.contains("password authentication failed")
        || lower.contains("access denied for user")
        || lower.contains("authentication failed")
        || lower.contains("wrongpass")
        || lower.contains("noauth")
    {
        "db.auth_failed"
    } else if lower.contains("could not connect")
        || lower.contains("connection refused")
        || lower.contains("can't connect")
        || lower.contains("connection to server")
        || lower.contains("unable to open database")
        || lower.contains("unknown mysql server host")
        || lower.contains("could not translate host name")
        || lower.contains("econnrefused")
        || lower.contains("server selection timed out")
        || lower.contains("does not exist")
    {
        "db.connect_failed"
    } else {
        return None;
    };
    Some(CoreError::domain(code, first_lines(err)))
}

fn first_lines(s: &str) -> String {
    let t: String = s.lines().take(8).collect::<Vec<_>>().join("\n");
    if t.is_empty() {
        "the client failed".into()
    } else {
        t
    }
}

/// Lines the user's statement text is cut to in results and errors.
fn short(text: &str) -> String {
    let mut s: String = text.chars().take(500).collect();
    if s.len() < text.len() {
        s.push('…');
    }
    s
}

/// Parses a SQL client's output into per-statement results.
fn sql_results(
    engine: DbEngine,
    out: &CommandOutput,
    statements: &[(String, StatementKind)],
    max_rows: usize,
    force: bool,
) -> Vec<DbStatementResult> {
    let (raws, tail, errors): (Vec<Raw>, String, Vec<String>) = match engine {
        DbEngine::Postgres => {
            let (r, t) = parse::psql(&out.stdout, max_rows);
            (r, t, parse::psql_errors(&out.stderr))
        }
        DbEngine::Mysql | DbEngine::Mariadb => {
            let (r, t) = parse::mysql(&out.stdout, max_rows);
            (r, t, parse::mysql_errors(&out.stderr))
        }
        _ => {
            let (r, t) = parse::sqlite(&out.stdout, max_rows);
            let errs = out.stderr.lines().filter(|l| !l.trim().is_empty()).fold(
                Vec::<String>::new(),
                |mut v, l| {
                    if l.starts_with(' ') && !v.is_empty() {
                        let last = v.len() - 1;
                        v[last].push('\n');
                        v[last].push_str(l);
                    } else {
                        v.push(l.to_owned());
                    }
                    v
                },
            );
            (r, t, errs)
        }
    };
    let mut errors = errors.into_iter();
    let mut failed_seen = false;
    let mut res = Vec::with_capacity(statements.len());
    for (i, (text, kind)) in statements.iter().enumerate() {
        let mut r = DbStatementResult {
            text: short(text),
            kind: *kind,
            status: DbStatementStatus::Ok,
            result: None,
            affected: None,
            output: None,
            error: None,
        };
        if failed_seen {
            r.status = DbStatementStatus::Skipped;
        } else if let Some(raw) = raws.get(i) {
            r.result = raw.result.clone();
            r.affected = raw.affected;
            if raw.failed && engine == DbEngine::Postgres {
                r.status = DbStatementStatus::Failed;
                r.error = errors.next();
                r.result = None;
                r.affected = None;
            } else if raw.failed {
                // mysql: a result set without its end marker (cut short).
                if let Some(rs) = r.result.as_mut() {
                    rs.truncated = true;
                }
            } else if force && r.result.is_none() && *kind == StatementKind::Read {
                // Without stop-on-error a failed read still gets its end
                // marker (mysql --force, sqlite without -bail): a read with
                // no result set and an error left over is the one that failed.
                if let Some(e) = errors.next() {
                    r.status = DbStatementStatus::Failed;
                    r.error = Some(e);
                }
            }
        } else {
            failed_seen = true;
            if out.truncated && !tail.is_empty() && engine == DbEngine::Postgres {
                // The output limit cut this statement's rows.
                let body = tail.strip_suffix('\n').unwrap_or(&tail);
                let mut recs = body.split(scripts::RS);
                let header = recs.next().unwrap_or("");
                let mut rs = DbResultSet {
                    columns: header.split(scripts::US).map(str::to_owned).collect(),
                    ..DbResultSet::default()
                };
                for rec in recs {
                    rs.row_count += 1;
                    if rs.rows.len() < max_rows {
                        rs.rows.push(
                            rec.split(scripts::US)
                                .map(|v| (v != scripts::NUL_MARK).then(|| v.to_owned()))
                                .collect(),
                        );
                    }
                }
                rs.truncated = true;
                r.result = Some(rs);
            } else {
                r.status = DbStatementStatus::Failed;
                r.error = Some(errors.next().unwrap_or_else(|| {
                    if out.truncated {
                        "the output limit was reached".into()
                    } else {
                        first_lines(out.stderr.trim())
                    }
                }));
            }
        }
        res.push(r);
    }
    res
}

/// Result set at `i` of a run of fixed statements (empty when missing).
fn nth(results: &[DbStatementResult], i: usize) -> DbResultSet {
    results
        .get(i)
        .and_then(|r| r.result.clone())
        .unwrap_or_default()
}

fn int(v: &Option<String>) -> Option<i64> {
    v.as_deref()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .map(|f| f as i64)
}

fn objects_from(rs: &DbResultSet) -> (Vec<DbObject>, bool) {
    let mut out = Vec::new();
    for row in rs.rows.iter().take(5000) {
        let get = |i: usize| row.get(i).cloned().flatten().unwrap_or_default();
        let kind = match get(2).as_str() {
            "v" | "view" | "VIEW" | "SYSTEM VIEW" => DbObjectKind::View,
            "m" => DbObjectKind::MaterializedView,
            "f" => DbObjectKind::ForeignTable,
            _ => DbObjectKind::Table,
        };
        out.push(DbObject {
            schema: get(0),
            name: get(1),
            kind,
            rows: row.get(3).and_then(int).filter(|n| *n >= 0),
            bytes: row.get(4).and_then(int),
        });
    }
    (out, rs.rows.len() > 5000 || rs.truncated)
}

fn columns_from(rs: &DbResultSet) -> Vec<DbColumn> {
    rs.rows
        .iter()
        .map(|row| {
            let get = |i: usize| row.get(i).cloned().flatten();
            DbColumn {
                name: get(0).unwrap_or_default(),
                data_type: get(1).unwrap_or_default(),
                nullable: get(2).is_none_or(|v| v.eq_ignore_ascii_case("yes")),
                default: get(3),
                primary: matches!(get(4).as_deref(), Some("1" | "t" | "true")),
            }
        })
        .collect()
}

// ---- engine -------------------------------------------------------------------------

/// A run of fixed or user statements through a SQL client.
struct SqlRun<'a> {
    conn: &'a DbConnection,
    def: &'static CommandDef,
    statements: Vec<(String, StatementKind)>,
    read: bool,
    stop_on_error: bool,
    /// Shown in the preview and the audit (verbs and names, no literals).
    note: Option<String>,
    confirmed: bool,
    max_rows: usize,
}

impl Core {
    async fn db_target(&self, session_id: &str) -> CoreResult<super::TargetInfo> {
        self.remote().target(self.sessions(), session_id).await
    }

    async fn db_conn(&self, session_id: &str, id: &str) -> CoreResult<DbConnection> {
        let t = self.db_target(session_id).await?;
        store::get(self.paths().data_dir.clone(), t.profile_id, id).await
    }

    async fn db_password(&self, conn: &DbConnection) -> CoreResult<Option<SecretString>> {
        if !conn.has_password {
            return Ok(None);
        }
        let secrets = self.secret_store();
        let key = store::secret_key(&conn.id);
        let got = tokio::task::spawn_blocking(move || secrets.get(&key))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .map_err(|e| CoreError::domain(e.code(), e.to_string()))?;
        Ok(got)
    }

    async fn db_exec(
        &self,
        session_id: &str,
        conn: &DbConnection,
        def: &'static CommandDef,
        script: Script,
        body: &str,
        confirmed: bool,
    ) -> CoreResult<CommandOutput> {
        let pw = self.db_password(conn).await?;
        let input = scripts::stdin(conn.engine, pw.as_ref().map(SecretString::expose), body);
        self.remote()
            .run(
                self.sessions(),
                session_id,
                def,
                script,
                RunOptions {
                    confirmed,
                    stdin: Some(super::StdinInput::text(input)),
                    ..RunOptions::default()
                },
            )
            .await
    }

    async fn db_sql(
        &self,
        session_id: &str,
        run: SqlRun<'_>,
    ) -> CoreResult<(Vec<DbStatementResult>, CommandOutput)> {
        let mut script = Script::new();
        if let Some(note) = &run.note {
            script = script.raw(":").cmd(Cmd::new("").arg(note)?).raw(";");
        }
        script = script.append(scripts::sql_client(run.conn, run.read, run.stop_on_error)?);
        let texts: Vec<&str> = run.statements.iter().map(|(t, _)| t.as_str()).collect();
        let body = scripts::sql_body(run.conn.engine, &texts);
        let out = self
            .db_exec(session_id, run.conn, run.def, script, &body, run.confirmed)
            .await?;
        let results = sql_results(
            run.conn.engine,
            &out,
            &run.statements,
            run.max_rows,
            !run.stop_on_error,
        );
        let finished = results
            .iter()
            .take_while(|r| r.status == DbStatementStatus::Ok)
            .count();
        if let Some(e) = client_failure(&out, finished) {
            return Err(e);
        }
        Ok((results, out))
    }

    /// Fixed read statements (schema, activity …): their results.
    async fn db_fixed(
        &self,
        session_id: &str,
        conn: &DbConnection,
        def: &'static CommandDef,
        statements: Vec<String>,
        stop_on_error: bool,
        max_rows: usize,
    ) -> CoreResult<Vec<DbStatementResult>> {
        let (results, _) = self
            .db_sql(
                session_id,
                SqlRun {
                    conn,
                    def,
                    statements: statements
                        .into_iter()
                        .map(|s| (s, StatementKind::Read))
                        .collect(),
                    read: true,
                    stop_on_error,
                    note: None,
                    confirmed: false,
                    max_rows,
                },
            )
            .await?;
        Ok(results)
    }

    async fn db_redis(
        &self,
        session_id: &str,
        conn: &DbConnection,
        def: &'static CommandDef,
        commands: &[Vec<String>],
        note: Option<String>,
        confirmed: bool,
    ) -> CoreResult<(Vec<String>, CommandOutput)> {
        let mut script = Script::new();
        if let Some(note) = &note {
            script = script.raw(":").cmd(Cmd::new("").arg(note)?).raw(";");
        }
        script = script.append(scripts::redis_commands(conn, commands)?);
        let out = self
            .db_exec(session_id, conn, def, script, "", confirmed)
            .await?;
        if let Some(e) = client_failure(&out, 1) {
            return Err(e);
        }
        let (replies, _) = parse::redis_replies(&out.stdout);
        if let Some(first) = replies.first()
            && first.starts_with("Could not connect")
        {
            return Err(CoreError::domain("db.connect_failed", first_lines(first)));
        }
        if let Some(first) = replies.first()
            && (first.contains("NOAUTH")
                || first.contains("WRONGPASS")
                || first.starts_with("AUTH failed"))
        {
            return Err(CoreError::domain("db.auth_failed", first_lines(first)));
        }
        Ok((replies, out))
    }

    async fn db_mongo(
        &self,
        session_id: &str,
        conn: &DbConnection,
        def: &'static CommandDef,
        op: scripts::MongoOp,
        find: Option<(&str, &str, u32, u32)>,
        body: &str,
    ) -> CoreResult<Vec<serde_json::Value>> {
        let script = scripts::mongo(conn, op, find)?;
        let out = self
            .db_exec(session_id, conn, def, script, body, false)
            .await?;
        let values = parse::mongo_values(&out.stdout);
        if values.is_empty() {
            if let Some(e) = client_failure(&out, 0) {
                return Err(e);
            }
            let msg = if out.stderr.trim().is_empty() {
                out.stdout.trim()
            } else {
                out.stderr.trim()
            };
            let lower = msg.to_ascii_lowercase();
            let code = if lower.contains("authentication failed") {
                "db.auth_failed"
            } else if lower.contains("econnrefused") || lower.contains("server selection") {
                "db.connect_failed"
            } else {
                "db.failed"
            };
            return Err(CoreError::domain(code, first_lines(msg)));
        }
        Ok(values)
    }

    // ---- connections ----------------------------------------------------------------

    pub async fn db_connections(&self, session_id: &str) -> CoreResult<DbConnections> {
        let t = self.db_target(session_id).await?;
        let connections = store::list(self.paths().data_dir.clone(), t.profile_id).await?;
        Ok(DbConnections {
            connections,
            environment: t.environment,
            read_only_default: t.environment == Environment::Production,
        })
    }

    /// Creates (`id` = None) or updates a connection; the password goes to
    /// the secret store.
    pub async fn db_connection_save(
        &self,
        session_id: &str,
        id: Option<String>,
        input: DbConnectionInput,
    ) -> CoreResult<DbConnection> {
        check_input(&input)?;
        let t = self.db_target(session_id).await?;
        let data = self.paths().data_dir.clone();
        let existing = match &id {
            Some(id) => Some(store::get(data.clone(), t.profile_id.clone(), id).await?),
            None => None,
        };
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let mut has_password = existing.as_ref().is_some_and(|c| c.has_password);
        if let Some(pw) = input.password.clone() {
            let secrets = self.secret_store();
            let key = store::secret_key(&id);
            if pw.is_empty() {
                tokio::task::spawn_blocking(move || secrets.delete(&key))
                    .await
                    .map_err(|e| CoreError::Internal(e.to_string()))?
                    .map_err(|e| CoreError::domain(e.code(), e.to_string()))?;
                has_password = false;
            } else {
                let secret = SecretString::new(pw);
                tokio::task::spawn_blocking(move || secrets.set(&key, &secret))
                    .await
                    .map_err(|e| CoreError::Internal(e.to_string()))?
                    .map_err(|e| CoreError::domain(e.code(), e.to_string()))?;
                has_password = true;
            }
        }
        let read_only = input.read_only.unwrap_or_else(|| {
            existing
                .as_ref()
                .map_or(t.environment == Environment::Production, |c| c.read_only)
        });
        let conn = DbConnection {
            id,
            name: input.name.trim().to_owned(),
            engine: input.engine,
            host: input.host.trim().to_owned(),
            port: input.port,
            user: input.user.trim().to_owned(),
            database: input.database.trim().to_owned(),
            read_only,
            has_password,
            created_at: existing
                .as_ref()
                .map_or_else(super::ops::now_ms, |c| c.created_at),
        };
        store::save(data, t.profile_id, conn.clone()).await?;
        Ok(conn)
    }

    pub async fn db_connection_delete(&self, session_id: &str, id: String) -> CoreResult<()> {
        let t = self.db_target(session_id).await?;
        let secrets = self.secret_store();
        let key = store::secret_key(&id);
        store::remove(self.paths().data_dir.clone(), t.profile_id, id).await?;
        // Best effort: a locked vault keeps the orphan entry until unlocked.
        let _ = tokio::task::spawn_blocking(move || secrets.delete(&key)).await;
        Ok(())
    }

    // ---- reads ----------------------------------------------------------------------

    pub async fn db_ping(&self, session_id: &str, id: &str) -> CoreResult<DbPing> {
        let conn = self.db_conn(session_id, id).await?;
        let started = std::time::Instant::now();
        let version = match conn.engine {
            DbEngine::Redis => {
                let (replies, _) = self
                    .db_redis(
                        session_id,
                        &conn,
                        &DB_PING,
                        &[vec!["INFO".into(), "server".into()]],
                        None,
                        false,
                    )
                    .await?;
                let info = replies.first().cloned().unwrap_or_default();
                if let Some(e) = parse::redis_error(&info) {
                    return Err(CoreError::domain("db.failed", e));
                }
                redis_version(&info).unwrap_or_default()
            }
            DbEngine::Mongo => {
                let v = self
                    .db_mongo(
                        session_id,
                        &conn,
                        &DB_PING,
                        scripts::MongoOp::Ping,
                        None,
                        "",
                    )
                    .await?;
                v.first()
                    .and_then(|x| x.get("version"))
                    .and_then(|x| x.as_str())
                    .unwrap_or_default()
                    .to_owned()
            }
            _ => {
                let q = match conn.engine {
                    DbEngine::Postgres => PG_VERSION,
                    DbEngine::Sqlite => SQLITE_VERSION,
                    _ => MY_VERSION,
                };
                let r = self
                    .db_fixed(session_id, &conn, &DB_PING, vec![q.into()], true, 1)
                    .await?;
                if let Some(e) = r.first().and_then(|r| r.error.clone()) {
                    return Err(CoreError::domain("db.failed", e));
                }
                nth(&r, 0)
                    .rows
                    .first()
                    .and_then(|row| row.first().cloned().flatten())
                    .unwrap_or_default()
            }
        };
        Ok(DbPing {
            version,
            duration_ms: u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX),
        })
    }

    pub async fn db_schema(&self, session_id: &str, id: &str) -> CoreResult<DbSchema> {
        let conn = self.db_conn(session_id, id).await?;
        match conn.engine {
            DbEngine::Redis => {
                let (replies, _) = self
                    .db_redis(
                        session_id,
                        &conn,
                        &DB_SCHEMA,
                        &[
                            vec!["INFO".into(), "server".into()],
                            vec!["INFO".into(), "keyspace".into()],
                        ],
                        None,
                        false,
                    )
                    .await?;
                let version = replies.first().and_then(|r| redis_version(r));
                let keyspace = replies.get(1).map(String::as_str).unwrap_or("");
                let objects: Vec<DbObject> = keyspace
                    .lines()
                    .filter_map(|l| {
                        let (db, rest) = l.trim().split_once(':')?;
                        db.strip_prefix("db")?.parse::<u16>().ok()?;
                        let keys = rest
                            .split(',')
                            .find_map(|kv| kv.strip_prefix("keys="))
                            .and_then(|n| n.parse().ok());
                        Some(DbObject {
                            schema: String::new(),
                            name: db.to_owned(),
                            kind: DbObjectKind::Keyspace,
                            rows: keys,
                            bytes: None,
                        })
                    })
                    .collect();
                Ok(DbSchema {
                    version,
                    databases: objects.iter().map(|o| o.name.clone()).collect(),
                    objects,
                    truncated: false,
                })
            }
            DbEngine::Mongo => {
                let v = self
                    .db_mongo(
                        session_id,
                        &conn,
                        &DB_SCHEMA,
                        scripts::MongoOp::Schema,
                        None,
                        "",
                    )
                    .await?;
                let v = v.into_iter().next().unwrap_or_default();
                let databases = v
                    .get("databases")
                    .and_then(|d| d.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let objects: Vec<DbObject> = v
                    .get("objects")
                    .and_then(|d| d.as_array())
                    .map(|a| {
                        a.iter()
                            .map(|o| DbObject {
                                schema: o
                                    .get("db")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_owned(),
                                name: o
                                    .get("name")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_owned(),
                                kind: if o.get("type").and_then(|x| x.as_str()) == Some("view") {
                                    DbObjectKind::View
                                } else {
                                    DbObjectKind::Collection
                                },
                                rows: o.get("count").and_then(serde_json::Value::as_i64),
                                bytes: None,
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Ok(DbSchema {
                    version: v.get("version").and_then(|x| x.as_str()).map(str::to_owned),
                    databases,
                    truncated: objects.len() >= 2000,
                    objects,
                })
            }
            engine => {
                let stmts: Vec<String> = match engine {
                    DbEngine::Postgres => {
                        vec![PG_VERSION.into(), PG_DATABASES.into(), PG_OBJECTS.into()]
                    }
                    DbEngine::Sqlite => vec![
                        SQLITE_VERSION.into(),
                        "select 'main'".into(),
                        SQLITE_OBJECTS.into(),
                    ],
                    _ => vec![MY_VERSION.into(), MY_DATABASES.into(), MY_OBJECTS.into()],
                };
                let r = self
                    .db_fixed(session_id, &conn, &DB_SCHEMA, stmts, true, 5001)
                    .await?;
                if let Some(e) = r.iter().find_map(|r| r.error.clone()) {
                    return Err(CoreError::domain("db.failed", e));
                }
                let (objects, truncated) = objects_from(&nth(&r, 2));
                Ok(DbSchema {
                    version: nth(&r, 0)
                        .rows
                        .first()
                        .and_then(|x| x.first().cloned().flatten()),
                    databases: nth(&r, 1)
                        .rows
                        .iter()
                        .filter_map(|x| x.first().cloned().flatten())
                        .collect(),
                    objects,
                    truncated,
                })
            }
        }
    }

    pub async fn db_table(
        &self,
        session_id: &str,
        id: &str,
        schema: &str,
        table: &str,
    ) -> CoreResult<DbTableInfo> {
        check_db_name("schema", schema)?;
        check_db_name("table", table)?;
        let conn = self.db_conn(session_id, id).await?;
        let stmts = table_sql(conn.engine, schema, table);
        if stmts.is_empty() {
            return Err(CoreError::domain(
                "db.unsupported",
                "no tables in this database",
            ));
        }
        let r = self
            .db_fixed(session_id, &conn, &DB_TABLE, stmts, false, 2000)
            .await?;
        if let Some(e) = r.first().and_then(|r| r.error.clone()) {
            return Err(CoreError::domain("db.failed", e));
        }
        Ok(DbTableInfo {
            columns: columns_from(&nth(&r, 0)),
            indexes: nth(&r, 1),
        })
    }

    /// Rows of a table or documents of a collection, a page at a time.
    #[allow(clippy::too_many_arguments)]
    pub async fn db_browse(
        &self,
        session_id: &str,
        id: &str,
        schema: &str,
        table: &str,
        filter: &str,
        offset: u32,
        limit: u32,
    ) -> CoreResult<DbResultSet> {
        check_db_name("schema", schema)?;
        check_db_name("table", table)?;
        let limit = limit.clamp(1, MAX_ROWS);
        let conn = self.db_conn(session_id, id).await?;
        if conn.engine == DbEngine::Mongo {
            if filter.len() > 64 * 1024 {
                return Err(CoreError::invalid("filter", "is too long"));
            }
            let docs = self
                .db_mongo(
                    session_id,
                    &conn,
                    &DB_BROWSE,
                    scripts::MongoOp::Find,
                    Some((schema, table, offset, limit)),
                    filter,
                )
                .await?;
            let docs = docs
                .into_iter()
                .next()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            return Ok(parse::documents(&docs, limit as usize));
        }
        let q = browse_sql(conn.engine, schema, table, offset, limit)?;
        let r = self
            .db_fixed(session_id, &conn, &DB_BROWSE, vec![q], true, limit as usize)
            .await?;
        if let Some(e) = r.first().and_then(|r| r.error.clone()) {
            return Err(CoreError::domain("db.failed", e));
        }
        Ok(nth(&r, 0))
    }

    pub async fn db_activity(&self, session_id: &str, id: &str) -> CoreResult<DbResultSet> {
        let conn = self.db_conn(session_id, id).await?;
        match conn.engine {
            DbEngine::Redis => {
                let (replies, _) = self
                    .db_redis(
                        session_id,
                        &conn,
                        &DB_ACTIVITY,
                        &[vec!["CLIENT".into(), "LIST".into()]],
                        None,
                        false,
                    )
                    .await?;
                let text = replies.first().cloned().unwrap_or_default();
                if let Some(e) = parse::redis_error(&text) {
                    return Err(CoreError::domain("db.failed", e));
                }
                Ok(parse::redis_clients(&text, 1000))
            }
            DbEngine::Mongo => {
                let v = self
                    .db_mongo(
                        session_id,
                        &conn,
                        &DB_ACTIVITY,
                        scripts::MongoOp::Activity,
                        None,
                        "",
                    )
                    .await?;
                let docs = v
                    .into_iter()
                    .next()
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_default();
                Ok(parse::documents(&docs, 1000))
            }
            DbEngine::Sqlite => Err(CoreError::domain(
                "db.unsupported",
                "SQLite is a file: it has no server connections",
            )),
            engine => {
                let q = if engine == DbEngine::Postgres {
                    PG_ACTIVITY
                } else {
                    MY_ACTIVITY
                };
                let r = self
                    .db_fixed(session_id, &conn, &DB_ACTIVITY, vec![q.into()], true, 1000)
                    .await?;
                if let Some(e) = r.first().and_then(|r| r.error.clone()) {
                    return Err(CoreError::domain("db.permission_or_failed", e));
                }
                Ok(nth(&r, 0))
            }
        }
    }

    /// Performance views the user's rights allow (each may fail alone).
    pub async fn db_diagnostics(&self, session_id: &str, id: &str) -> CoreResult<DbDiagnostics> {
        let conn = self.db_conn(session_id, id).await?;
        let sections = match conn.engine {
            DbEngine::Redis => {
                let (replies, _) = self
                    .db_redis(
                        session_id,
                        &conn,
                        &DB_DIAGNOSTICS,
                        &[
                            vec!["INFO".into()],
                            vec!["SLOWLOG".into(), "GET".into(), "20".into()],
                        ],
                        None,
                        false,
                    )
                    .await?;
                let info = replies.first().cloned().unwrap_or_default();
                let slow = replies.get(1).cloned().unwrap_or_default();
                vec![
                    DbDiagSection {
                        id: "redis.info".into(),
                        error: parse::redis_error(&info),
                        result: parse::redis_error(&info)
                            .is_none()
                            .then(|| parse::redis_info(&info)),
                    },
                    DbDiagSection {
                        id: "redis.slowlog".into(),
                        error: parse::redis_error(&slow),
                        result: parse::redis_error(&slow).is_none().then(|| DbResultSet {
                            columns: vec!["slowlog".into()],
                            rows: vec![vec![Some(slow.clone())]],
                            row_count: 1,
                            truncated: false,
                        }),
                    },
                ]
            }
            DbEngine::Mongo => {
                let v = self
                    .db_mongo(
                        session_id,
                        &conn,
                        &DB_DIAGNOSTICS,
                        scripts::MongoOp::Diagnostics,
                        None,
                        "",
                    )
                    .await?;
                let mut out = vec![DbDiagSection {
                    id: "mongo.server".into(),
                    result: v.first().map(parse::flatten),
                    error: None,
                }];
                if let Some(stats) = v.get(1) {
                    out.push(DbDiagSection {
                        id: "mongo.database".into(),
                        result: Some(parse::flatten(stats)),
                        error: None,
                    });
                }
                out
            }
            engine => {
                let list = match engine {
                    DbEngine::Postgres => PG_DIAG,
                    DbEngine::Sqlite => SQLITE_DIAG,
                    _ => MY_DIAG,
                };
                let r = self
                    .db_fixed(
                        session_id,
                        &conn,
                        &DB_DIAGNOSTICS,
                        list.iter().map(|(_, q)| (*q).to_owned()).collect(),
                        false,
                        200,
                    )
                    .await?;
                list.iter()
                    .zip(r)
                    .map(|((id, _), r)| DbDiagSection {
                        id: (*id).to_owned(),
                        result: if r.error.is_some() {
                            None
                        } else {
                            r.result.or_else(|| Some(DbResultSet::default()))
                        },
                        error: r.error,
                    })
                    .collect()
            }
        };
        Ok(DbDiagnostics { sections })
    }

    pub async fn db_redis_keys(
        &self,
        session_id: &str,
        id: &str,
        pattern: &str,
        limit: u32,
    ) -> CoreResult<DbRedisKeys> {
        let conn = self.db_conn(session_id, id).await?;
        if conn.engine != DbEngine::Redis {
            return Err(CoreError::invalid("engine", "not Redis"));
        }
        let pattern = if pattern.is_empty() { "*" } else { pattern };
        if pattern.len() > 1000 {
            return Err(CoreError::invalid("pattern", "is too long"));
        }
        let limit = limit.clamp(1, MAX_ROWS);
        let out = self
            .db_exec(
                session_id,
                &conn,
                &DB_REDIS_KEYS,
                scripts::redis_scan(&conn, pattern, limit)?,
                "",
                false,
            )
            .await?;
        if let Some(e) = client_failure(&out, 1) {
            return Err(e);
        }
        let sec = |name: &str| -> Vec<String> {
            let start = format!("@{name}\n");
            let Some(p) = out.stdout.find(&start) else {
                return Vec::new();
            };
            out.stdout[p + start.len()..]
                .lines()
                .take_while(|l| !l.starts_with('@'))
                .map(|l| l.trim_end_matches('\r').to_owned())
                .collect()
        };
        let keyspace: Vec<String> = sec("keyspace")
            .into_iter()
            .filter(|l| l.starts_with("db"))
            .collect();
        let mut keys = sec("keys");
        if let Some(first) = keys.first()
            && (first.starts_with("Could not connect") || parse::redis_error(first).is_some())
        {
            let code = if first.contains("NOAUTH") || first.contains("WRONGPASS") {
                "db.auth_failed"
            } else {
                "db.connect_failed"
            };
            return Err(CoreError::domain(code, first.clone()));
        }
        let more = keys.len() > limit as usize;
        keys.truncate(limit as usize);
        Ok(DbRedisKeys {
            keys,
            more,
            keyspace,
        })
    }

    pub async fn db_redis_key(
        &self,
        session_id: &str,
        id: &str,
        key: &str,
    ) -> CoreResult<DbRedisKey> {
        let conn = self.db_conn(session_id, id).await?;
        if conn.engine != DbEngine::Redis {
            return Err(CoreError::invalid("engine", "not Redis"));
        }
        if key.is_empty() || key.len() > 64 * 1024 {
            return Err(CoreError::invalid("key", "is empty or too long"));
        }
        let out = self
            .db_exec(
                session_id,
                &conn,
                &DB_REDIS_KEY,
                scripts::redis_key(&conn, key)?,
                "",
                false,
            )
            .await?;
        if let Some(e) = client_failure(&out, 1) {
            return Err(e);
        }
        Ok(redis_key_parse(key, &out.stdout))
    }

    pub async fn db_history(&self, session_id: &str, id: &str) -> CoreResult<Vec<DbHistoryEntry>> {
        let conn = self.db_conn(session_id, id).await?;
        store::history(self.paths().data_dir.clone(), conn.id).await
    }

    pub async fn db_history_clear(&self, session_id: &str, id: &str) -> CoreResult<()> {
        let conn = self.db_conn(session_id, id).await?;
        store::clear_history(self.paths().data_dir.clone(), conn.id).await
    }

    // ---- the editor -----------------------------------------------------------------

    /// Runs the SQL editor's text (or Redis commands, one per line). Reads
    /// run read-only; writes are confirmed actions, refused on a read-only
    /// connection.
    pub async fn db_query(
        &self,
        session_id: &str,
        id: &str,
        text: &str,
        max_rows: u32,
        confirmed: bool,
    ) -> CoreResult<DbQueryResult> {
        if text.trim().is_empty() {
            return Err(CoreError::invalid("query", "is empty"));
        }
        if text.len() > MAX_QUERY_TEXT || text.contains('\0') {
            return Err(CoreError::invalid("query", "too long or contains NUL"));
        }
        let max_rows = max_rows.clamp(1, MAX_ROWS) as usize;
        let conn = self.db_conn(session_id, id).await?;
        let started = std::time::Instant::now();
        let (statements, write, truncated, history_text) = match conn.engine {
            DbEngine::Mongo => {
                return Err(CoreError::domain(
                    "db.unsupported",
                    "MongoDB is browsed with a filter, not a query text",
                ));
            }
            DbEngine::Redis => {
                let mut commands = Vec::new();
                for line in text.lines() {
                    let l = line.trim();
                    if l.is_empty() || l.starts_with('#') || l.starts_with("//") {
                        continue;
                    }
                    let words = redis_words(l)?;
                    if !words.is_empty() {
                        commands.push(words);
                    }
                }
                if commands.is_empty() {
                    return Err(CoreError::invalid("query", "no commands"));
                }
                if commands.len() > MAX_REDIS_COMMANDS {
                    return Err(CoreError::invalid("query", "too many commands"));
                }
                let mut kinds = Vec::new();
                for c in &commands {
                    kinds.push(redis_classify(c)?);
                }
                let write = kinds.iter().any(|(k, _)| *k == StatementKind::Write);
                let destructive = kinds.iter().any(|(_, d)| *d == Danger::Destructive);
                let masked: Vec<String> = commands.iter().map(|c| redis_masked(c)).collect();
                if write && conn.read_only {
                    return Err(read_only_error());
                }
                let (def, note) = if write {
                    (
                        if destructive {
                            &DB_WRITE_DESTRUCTIVE
                        } else {
                            &DB_WRITE
                        },
                        Some(note_of(
                            commands
                                .iter()
                                .zip(&kinds)
                                .filter(|(_, (k, _))| *k == StatementKind::Write)
                                .map(|(c, _)| redis_masked(&c[..c.len().min(2)])),
                        )),
                    )
                } else {
                    (&DB_QUERY, None)
                };
                let (replies, out) = self
                    .db_redis(session_id, &conn, def, &commands, note, confirmed)
                    .await?;
                let mut results = Vec::new();
                for (i, m) in masked.iter().enumerate() {
                    let reply = replies.get(i);
                    let error = match reply {
                        Some(r) => parse::redis_error(r),
                        None => Some(if out.truncated {
                            "the output limit was reached".into()
                        } else {
                            first_lines(out.stderr.trim())
                        }),
                    };
                    results.push(DbStatementResult {
                        text: short(m),
                        kind: kinds[i].0,
                        status: if error.is_some() {
                            DbStatementStatus::Failed
                        } else {
                            DbStatementStatus::Ok
                        },
                        result: None,
                        affected: None,
                        output: reply.filter(|_| error.is_none()).cloned(),
                        error,
                    });
                }
                (results, write, out.truncated, masked.join("\n"))
            }
            engine => {
                let dialect = engine.dialect().unwrap_or(Dialect::Postgres);
                let lexed = sql::lex(text, dialect);
                if let Some(why) = lexed.meta {
                    return Err(CoreError::domain(
                        "db.client_command",
                        format!("client commands are not allowed ({why}): only SQL is sent"),
                    ));
                }
                if lexed.unterminated {
                    return Err(CoreError::domain(
                        "db.unterminated",
                        "a string, quoted name or comment is not closed",
                    ));
                }
                if lexed.statements.is_empty() {
                    return Err(CoreError::invalid("query", "no statements"));
                }
                if lexed.statements.len() > MAX_STATEMENTS {
                    return Err(CoreError::invalid("query", "too many statements"));
                }
                let kinds: Vec<StatementKind> =
                    lexed.statements.iter().map(sql::classify).collect();
                let write = kinds.contains(&StatementKind::Write);
                if write && conn.read_only {
                    return Err(read_only_error());
                }
                let destructive = lexed.statements.iter().zip(&kinds).any(|(s, k)| {
                    *k == StatementKind::Write && sql::danger(s) == Danger::Destructive
                });
                let statements: Vec<(String, StatementKind)> = lexed
                    .statements
                    .iter()
                    .zip(&kinds)
                    .map(|(s, k)| (s.text.clone(), *k))
                    .collect();
                let note = write.then(|| {
                    note_of(
                        lexed
                            .statements
                            .iter()
                            .zip(&kinds)
                            .filter(|(_, k)| **k == StatementKind::Write)
                            .map(|(s, _)| sql::summary(s)),
                    )
                });
                let def = match (write, destructive) {
                    (false, _) => &DB_QUERY,
                    (true, false) => &DB_WRITE,
                    (true, true) => &DB_WRITE_DESTRUCTIVE,
                };
                let (mut results, out) = self
                    .db_sql(
                        session_id,
                        SqlRun {
                            conn: &conn,
                            def,
                            statements,
                            read: !write,
                            stop_on_error: true,
                            note,
                            confirmed,
                            max_rows,
                        },
                    )
                    .await?;
                // Results show the statements with secrets masked.
                for r in &mut results {
                    r.text = short(&sql::mask_secrets(&r.text, dialect));
                }
                (
                    results,
                    write,
                    out.truncated,
                    sql::mask_secrets(text, dialect),
                )
            }
        };
        let duration_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
        let ok = statements.iter().all(|s| s.status == DbStatementStatus::Ok);
        let rows = statements
            .iter()
            .rev()
            .find_map(|s| s.result.as_ref().map(|r| r.row_count));
        let entry = DbHistoryEntry {
            at: super::ops::now_ms(),
            text: history_text,
            ok,
            write,
            duration_ms,
            rows,
        };
        if let Err(e) =
            store::push_history(self.paths().data_dir.clone(), conn.id.clone(), entry).await
        {
            tracing::warn!(error = %e, "query history not written");
        }
        Ok(DbQueryResult {
            statements,
            write,
            duration_ms,
            truncated,
        })
    }
}

fn read_only_error() -> CoreError {
    CoreError::domain(
        "db.read_only",
        "this connection is read-only: statements that change data are refused",
    )
}

/// The `: '<note>'` line of a write: the statements' verbs and names.
fn note_of(parts: impl Iterator<Item = String>) -> String {
    let mut s = String::from("jt-db:");
    for (i, p) in parts.enumerate() {
        if i == 8 {
            s.push_str(" | …");
            break;
        }
        s.push_str(if i == 0 { " " } else { " | " });
        s.push_str(&p.replace(['\n', '\r', '\0'], " "));
    }
    let mut cut = s.len().min(600);
    while !s.is_char_boundary(cut) {
        cut -= 1;
    }
    s.truncate(cut);
    s
}

fn redis_version(info: &str) -> Option<String> {
    info.lines()
        .find_map(|l| l.trim().strip_prefix("redis_version:"))
        .map(|v| v.trim().to_owned())
}

fn redis_key_parse(key: &str, out: &str) -> DbRedisKey {
    let sec = |name: &str| -> String {
        let start = format!("@{name}\n");
        let Some(p) = out.find(&start) else {
            return String::new();
        };
        let rest = &out[p + start.len()..];
        let end = ["\n@ttl\n", "\n@len\n", "\n@value\n", "\n@end"]
            .iter()
            .filter_map(|m| rest.find(m))
            .min()
            .unwrap_or(rest.len());
        rest[..end].trim_end_matches('\n').to_owned()
    };
    // `@type` is followed directly by `@ttl` (both one line).
    let key_type = sec("type").lines().next().unwrap_or("").trim().to_owned();
    DbRedisKey {
        key: key.to_owned(),
        key_type,
        ttl: sec("ttl").trim().parse().ok(),
        length: sec("len").trim().parse().ok(),
        value: sec("value"),
    }
}

#[cfg(test)]
mod tests;
