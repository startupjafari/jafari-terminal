//! Scripts that run the server's own database clients (`psql`, `mysql` /
//! `mariadb`, `sqlite3`, `redis-cli`, `mongosh`) and the stdin they read.
//!
//! Every script reads one line from stdin first: the password (empty when
//! none). It ends up where each client takes it without a command line —
//! `PGPASSWORD`, a 0600 option file for mysql (removed on exit),
//! `REDISCLI_AUTH`, an environment variable the Mongo prelude reads — so
//! it never shows in `ps`, the preview or the audit. The rest of stdin is
//! the SQL / commands; client commands in it were refused by [`super::sql`].
//!
//! Output is machine-shaped: psql unaligned with control-character
//! separators, mysql `--xml`, sqlite3 with the same separators, mongosh
//! printing `@@jt:json <EJSON>` lines.

use super::{DbConnection, DbEngine};
use crate::CoreResult;
use crate::remote::shell::{Cmd, Script};

/// Unit / record separators and the NULL marker in psql / sqlite3 output.
pub const US: char = '\x1f';
pub const RS: char = '\x1e';
pub const NUL_MARK: &str = "\x1a";
/// Ends each statement's output (a psql line, a sqlite record, a mysql
/// column name, a line after each redis reply).
pub const END_MARK: &str = "@@jt:end";

const SEPARATORS: &str =
    "JT_US=$(printf '\\037'); JT_RS=$(printf '\\036'); JT_NUL=$(printf '\\032');";

const PG_PRELUDE: &str = "command -v psql >/dev/null 2>&1 || { echo 'jt:no-client psql' >&2; exit 127; }; \
IFS= read -r PGPASSWORD || PGPASSWORD=; if [ -n \"$PGPASSWORD\" ]; then export PGPASSWORD; else unset PGPASSWORD; fi; \
PGCONNECT_TIMEOUT=10 PGAPPNAME=jafari-terminal PGCLIENTENCODING=UTF8; export PGCONNECT_TIMEOUT PGAPPNAME PGCLIENTENCODING;";
/// Reads: a read-only transaction the server enforces, and a time limit.
/// `standard_conforming_strings=on` keeps psql's own lexer in step with
/// ours (a backslash in '…' is a character).
const PG_READ: &str = "PGOPTIONS='-c standard_conforming_strings=on -c default_transaction_read_only=on -c statement_timeout=120000'; export PGOPTIONS;";
const PG_WRITE: &str = "PGOPTIONS='-c standard_conforming_strings=on'; export PGOPTIONS;";
const PG_FLAGS: &str =
    "psql -X -w -q -A -P footer=off -F \"$JT_US\" -R \"$JT_RS\" -P \"null=$JT_NUL\"";

const MY_PRELUDE: &str = "JT_F=$(mktemp) || exit 4; trap 'rm -f \"$JT_F\"' EXIT; \
IFS= read -r JT_PW || JT_PW=; { echo '[client]'; [ -n \"$JT_PW\" ] && printf 'password=\"%s\"\\n' \"$JT_PW\"; } > \"$JT_F\"; unset JT_PW; \
if command -v mariadb >/dev/null 2>&1; then JT_M=mariadb; elif command -v mysql >/dev/null 2>&1; then JT_M=mysql; \
else echo 'jt:no-client mysql' >&2; exit 127; fi;";
/// `--defaults-extra-file` must be the first option.
const MY_FLAGS: &str = "\"$JT_M\" --defaults-extra-file=\"$JT_F\" --xml --batch --connect-timeout=10 --default-character-set=utf8mb4";
const MY_READ: &str = "--init-command='SET SESSION TRANSACTION READ ONLY'";

const SQLITE_PRELUDE: &str = "command -v sqlite3 >/dev/null 2>&1 || { echo 'jt:no-client sqlite3' >&2; exit 127; }; \
IFS= read -r JT_PW || :; unset JT_PW; \
if sqlite3 -safe -version >/dev/null 2>&1; then JT_SAFE=-safe; else JT_SAFE=; fi;";
const SQLITE_FLAGS: &str = "sqlite3 -batch -header -separator \"$JT_US\" -newline \"$JT_RS\" -nullvalue \"$JT_NUL\" $JT_SAFE";

const REDIS_PRELUDE: &str = "command -v redis-cli >/dev/null 2>&1 || { echo 'jt:no-client redis-cli' >&2; exit 127; }; \
IFS= read -r REDISCLI_AUTH || REDISCLI_AUTH=; if [ -n \"$REDISCLI_AUTH\" ]; then export REDISCLI_AUTH; else unset REDISCLI_AUTH; fi;";

const MONGO_PRELUDE: &str = "command -v mongosh >/dev/null 2>&1 || { echo 'jt:no-client mongosh' >&2; exit 127; }; \
JT_D=$(mktemp -d) || exit 4; trap 'rm -rf \"$JT_D\"' EXIT; \
IFS= read -r JT_PW || JT_PW=; export JT_PW; cat > \"$JT_D/in\"; JT_IN=\"$JT_D/in\"; export JT_IN; \
printf '%s\\n' 'const e=process.env;const fs=require(\"fs\");\
const jtu=e.JT_USER?encodeURIComponent(e.JT_USER)+\":\"+encodeURIComponent(e.JT_PW||\"\")+\"@\":\"\";\
const jtm=new Mongo(\"mongodb://\"+jtu+e.JT_HOST+\"/?authSource=\"+encodeURIComponent(e.JT_AUTHDB||\"admin\")+\"&serverSelectionTimeoutMS=10000&appName=jafari-terminal\");\
db=jtm.getDB(e.JT_DB||\"test\");const jtout=(v)=>print(\"@@jt:json \"+EJSON.stringify(v,{relaxed:true}));\
const jtin=()=>fs.readFileSync(e.JT_IN,\"utf8\");' > \"$JT_D/s.js\";";
const MONGO_RUN: &str = "mongosh --nodb --quiet \"$JT_D/s.js\"";

/// What the Mongo script does after connecting (constant JavaScript).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MongoOp {
    Ping,
    Schema,
    /// `JT_QDB`, `JT_COLL`, `JT_SKIP`, `JT_LIMIT`; the filter is stdin (EJSON data).
    Find,
    Activity,
    Diagnostics,
}

fn mongo_js(op: MongoOp) -> &'static str {
    match op {
        MongoOp::Ping => "printf '%s\\n' 'jtout({version: db.version()});' >> \"$JT_D/s.js\";",
        MongoOp::Schema => {
            "printf '%s\\n' 'let jtdbs=[];try{jtdbs=jtm.getDB(\"admin\").adminCommand({listDatabases:1,nameOnly:true}).databases.map(x=>x.name)}catch(x){jtdbs=[db.getName()]}\
const jto=[];let jtn=0;for(const n of jtdbs){if(jtn>=2000)break;let infos=[];try{infos=jtm.getDB(n).getCollectionInfos({},{nameOnly:true,authorizedCollections:true})}catch(x){continue}\
for(const c of infos){if(jtn>=2000)break;jtn++;let cnt=null;if(c.type!==\"view\"){try{cnt=jtm.getDB(n).getCollection(c.name).estimatedDocumentCount()}catch(x){}}\
jto.push({db:n,name:c.name,type:c.type||\"collection\",count:cnt})}}jtout({version:db.version(),databases:jtdbs,objects:jto});' >> \"$JT_D/s.js\";"
        }
        MongoOp::Find => {
            "printf '%s\\n' 'const jtq=jtin().trim();const jtf=jtq?EJSON.parse(jtq):{};\
jtout(jtm.getDB(e.JT_QDB).getCollection(e.JT_COLL).find(jtf).skip(Number(e.JT_SKIP)).limit(Number(e.JT_LIMIT)).toArray());' >> \"$JT_D/s.js\";"
        }
        MongoOp::Activity => {
            "printf '%s\\n' 'jtout(jtm.getDB(\"admin\").currentOp({active:true}).inprog.map(o=>({opid:o.opid,op:o.op,ns:o.ns,secs:o.secs_running,client:o.client||o.client_s,app:o.appName,desc:o.desc,command:JSON.stringify(o.command||{}).slice(0,300)})));' >> \"$JT_D/s.js\";"
        }
        MongoOp::Diagnostics => {
            "printf '%s\\n' 'const s=jtm.getDB(\"admin\").serverStatus();\
jtout({version:s.version,uptime:s.uptime,connections:s.connections,opcounters:s.opcounters,mem:s.mem,network:{bytesIn:s.network&&s.network.bytesIn,bytesOut:s.network&&s.network.bytesOut,numRequests:s.network&&s.network.numRequests}});\
try{jtout(db.stats())}catch(x){}' >> \"$JT_D/s.js\";"
        }
    }
}

/// Connection arguments after the fixed part of a client's command line.
fn conn_args(c: &DbConnection) -> CoreResult<Cmd> {
    let mut cmd = Cmd::new("");
    match c.engine {
        DbEngine::Postgres => {
            if !c.host.is_empty() {
                cmd = cmd.flag("-h").arg(&c.host)?;
            }
            if let Some(p) = c.port {
                cmd = cmd.flag("-p").arg(p.to_string())?;
            }
            if !c.user.is_empty() {
                cmd = cmd.flag("-U").arg(&c.user)?;
            }
            if !c.database.is_empty() {
                cmd = cmd.flag("-d").arg(&c.database)?;
            }
        }
        DbEngine::Mysql | DbEngine::Mariadb => {
            if !c.host.is_empty() {
                cmd = cmd.flag("-h").arg(&c.host)?;
            }
            if let Some(p) = c.port {
                cmd = cmd.flag("-P").arg(p.to_string())?;
            }
            if !c.user.is_empty() {
                cmd = cmd.flag("-u").arg(&c.user)?;
            }
            if !c.database.is_empty() {
                cmd = cmd.flag("-D").arg(&c.database)?;
            }
        }
        DbEngine::Redis => {
            if !c.host.is_empty() {
                cmd = cmd.flag("-h").arg(&c.host)?;
            }
            if let Some(p) = c.port {
                cmd = cmd.flag("-p").arg(p.to_string())?;
            }
            if !c.user.is_empty() {
                cmd = cmd.flag("--user").arg(&c.user)?;
            }
            if !c.database.is_empty() {
                cmd = cmd.flag("-n").arg(&c.database)?;
            }
        }
        DbEngine::Sqlite => {
            cmd = cmd.operand(&c.database)?;
        }
        DbEngine::Mongo => {}
    }
    Ok(cmd)
}

/// The SQL clients, reading statements on stdin. `read`: the server keeps
/// the session read-only; `stop_on_error`: the first error ends the run.
pub fn sql_client(c: &DbConnection, read: bool, stop_on_error: bool) -> CoreResult<Script> {
    let s = Script::new().raw(SEPARATORS);
    Ok(match c.engine {
        DbEngine::Postgres => s
            .raw(PG_PRELUDE)
            .raw(if read { PG_READ } else { PG_WRITE })
            .raw(PG_FLAGS)
            .raw(if stop_on_error {
                "-v ON_ERROR_STOP=1"
            } else {
                "-v ON_ERROR_STOP=0"
            })
            .cmd(conn_args(c)?),
        DbEngine::Mysql | DbEngine::Mariadb => s
            .raw(MY_PRELUDE)
            .raw(MY_FLAGS)
            .raw(if read { MY_READ } else { "" })
            .raw(if stop_on_error { "" } else { "--force" })
            .cmd(conn_args(c)?),
        DbEngine::Sqlite => s
            .raw(SQLITE_PRELUDE)
            .raw(SQLITE_FLAGS)
            .raw(if read { "-readonly" } else { "" })
            .raw(if stop_on_error { "-bail" } else { "" })
            .cmd(conn_args(c)?),
        DbEngine::Redis | DbEngine::Mongo => {
            return Err(crate::CoreError::invalid("engine", "not a SQL database"));
        }
    })
}

/// `redis-cli <connection>` (formatted replies unless `raw`).
fn redis_cli_cmd(c: &DbConnection, raw: bool) -> CoreResult<Script> {
    Ok(Script::new()
        .cmd(Cmd::new("redis-cli").flag(if raw { "--raw" } else { "--no-raw" }))
        .cmd(conn_args(c)?))
}

fn then(a: Script, b: Script) -> Script {
    a.append(b)
}

/// Each command as its own `redis-cli … CMD ARG…` (arguments quoted, the
/// command name checked by the caller), its reply and errors followed by
/// the end marker.
pub fn redis_commands(c: &DbConnection, commands: &[Vec<String>]) -> CoreResult<Script> {
    let mut s = Script::new().raw(REDIS_PRELUDE);
    for words in commands {
        let Some((name, args)) = words.split_first() else {
            continue;
        };
        s = then(s, redis_cli_cmd(c, false)?);
        let mut cmd = Cmd::new("").operand(name)?;
        for a in args {
            cmd = cmd.arg(a)?;
        }
        s = s.cmd(cmd).raw("2>&1; echo; echo @@jt:end;");
    }
    Ok(s)
}

/// Keys matching `pattern` (SCAN, never KEYS), at most `limit` + 1, and
/// the keyspace summary.
pub fn redis_scan(c: &DbConnection, pattern: &str, limit: u32) -> CoreResult<Script> {
    let mut s = Script::new().raw(REDIS_PRELUDE).raw("echo @keyspace;");
    s = then(s, redis_cli_cmd(c, true)?).raw("INFO keyspace 2>&1; echo @keys;");
    s = then(s, redis_cli_cmd(c, true)?)
        .cmd(
            Cmd::new("")
                .flag("--scan")
                .flag("--count")
                .flag("1000")
                .flag("--pattern")
                .arg(pattern)?,
        )
        .raw("2>&1 | head -n")
        .cmd(Cmd::new("").arg((limit + 1).to_string())?)
        .raw("; echo @end");
    Ok(s)
}

/// One key: type, TTL, length and the first part of its value.
pub fn redis_key(c: &DbConnection, key: &str) -> CoreResult<Script> {
    let k = || Cmd::new("").arg(key);
    let mut s = Script::new().raw(REDIS_PRELUDE).raw("echo @type; JT_T=$(");
    s = then(s, redis_cli_cmd(c, true)?)
        .raw("TYPE")
        .cmd(k()?)
        .raw("2>&1); echo \"$JT_T\"; echo @ttl;");
    s = then(s, redis_cli_cmd(c, true)?)
        .raw("TTL")
        .cmd(k()?)
        .raw("2>&1; echo @len; case \"$JT_T\" in");
    for (ty, len_cmd) in [
        ("string)", "STRLEN"),
        ("hash)", "HLEN"),
        ("list)", "LLEN"),
        ("set)", "SCARD"),
        ("zset)", "ZCARD"),
        ("stream)", "XLEN"),
    ] {
        s = then(s.raw(ty), redis_cli_cmd(c, true)?)
            .raw(len_cmd)
            .cmd(k()?)
            .raw("2>&1;;");
    }
    s = s.raw("esac; echo @value; case \"$JT_T\" in");
    for (ty, before, after) in [
        ("string)", "GETRANGE", "0 65535"),
        ("hash)", "HSCAN", "0 COUNT 200"),
        ("list)", "LRANGE", "0 199"),
        ("set)", "SSCAN", "0 COUNT 200"),
        ("zset)", "ZRANGE", "0 199 WITHSCORES"),
        ("stream)", "XREVRANGE", "+ - COUNT 50"),
    ] {
        s = then(s.raw(ty), redis_cli_cmd(c, false)?)
            .raw(before)
            .cmd(k()?)
            .raw(after)
            .raw("2>&1;;");
    }
    Ok(s.raw("esac; echo @end"))
}

/// `mongosh` with the constant prelude and `op`.
pub fn mongo(
    c: &DbConnection,
    op: MongoOp,
    find: Option<(&str, &str, u32, u32)>,
) -> CoreResult<Script> {
    let host = if c.host.is_empty() {
        "127.0.0.1".to_owned()
    } else if c.host.contains(':') {
        format!("[{}]", c.host)
    } else {
        c.host.clone()
    };
    let host = format!("{host}:{}", c.port.unwrap_or(27017));
    let mut env = Cmd::new("env").arg(format!("JT_HOST={host}"))?;
    if !c.user.is_empty() {
        env = env.arg(format!("JT_USER={}", c.user))?;
    }
    if !c.database.is_empty() {
        env = env.arg(format!("JT_DB={}", c.database))?;
    }
    if let Some((qdb, coll, skip, limit)) = find {
        env = env
            .arg(format!("JT_QDB={qdb}"))?
            .arg(format!("JT_COLL={coll}"))?
            .arg(format!("JT_SKIP={skip}"))?
            .arg(format!("JT_LIMIT={limit}"))?;
    }
    Ok(Script::new()
        .raw(MONGO_PRELUDE)
        .raw(mongo_js(op))
        .cmd(env)
        .raw(MONGO_RUN))
}

/// The stdin of a run: the password line, then `body`.
pub fn stdin(engine: DbEngine, password: Option<&str>, body: &str) -> String {
    let pw = password.unwrap_or("");
    let pw = match engine {
        // Inside "…" of the option file: backslash and quote escaped.
        DbEngine::Mysql | DbEngine::Mariadb => pw.replace('\\', "\\\\").replace('"', "\\\""),
        _ => pw.to_owned(),
    };
    let mut s = String::with_capacity(pw.len() + body.len() + 1);
    s.push_str(&pw);
    s.push('\n');
    s.push_str(body);
    s
}

/// The SQL sent for `statements`: each followed by a marker that tells
/// where its output ends and how many rows it touched. A newline before
/// every `;` ends a trailing `--` comment.
pub fn sql_body(engine: DbEngine, statements: &[&str]) -> String {
    let mut out = String::new();
    for st in statements {
        out.push_str(st);
        out.push_str("\n;\n");
        out.push_str(match engine {
            DbEngine::Postgres => "\\echo @@jt:end :ROW_COUNT :SQLSTATE\n",
            DbEngine::Mysql | DbEngine::Mariadb => "SELECT ROW_COUNT() AS `@@jt:end`;\n",
            _ => "SELECT changes() AS \"@@jt:end\";\n",
        });
    }
    out
}
