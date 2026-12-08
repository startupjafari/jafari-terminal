//! Parser tests on RECORDED client output (`testdata/`: psql 16.16 against
//! PostgreSQL 16, mysql 8.4.13, mariadb client 15.2 / server 11.8,
//! sqlite3 3.48 on Alpine, redis-cli 7.4, mongosh 2.3 against MongoDB 7),
//! produced by the real scripts. `JT_DB_LIVE=1 cargo test -p jafari-core
//! remote::db::tests::live -- --ignored` runs the scripts again inside the
//! `st6b-*` containers, rewrites the recordings and checks them the same way.

use std::path::PathBuf;

use super::parse::{self, DbStatementStatus};
use super::*;
use crate::remote::CommandOutput;

fn conn(engine: DbEngine, user: &str, database: &str) -> DbConnection {
    DbConnection {
        id: "t".into(),
        name: "t".into(),
        engine,
        host: if engine == DbEngine::Sqlite {
            String::new()
        } else {
            "127.0.0.1".into()
        },
        port: None,
        user: user.into(),
        database: database.into(),
        read_only: false,
        has_password: true,
        created_at: 0,
    }
}

fn testdata() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/remote/db/testdata")
}

fn fixture(name: &str) -> CommandOutput {
    let dir = testdata();
    let read = |ext: &str| {
        std::fs::read_to_string(dir.join(format!("{name}.{ext}")))
            .unwrap_or_else(|e| panic!("fixture {name}.{ext}: {e}"))
    };
    CommandOutput {
        stdout: read("stdout"),
        stderr: read("stderr"),
        exit_code: read("exit").trim().parse().ok(),
        truncated: false,
        duration_ms: 0,
    }
}

fn stmts(engine: DbEngine, text: &str) -> Vec<(String, StatementKind)> {
    let l = sql::lex(text, engine.dialect().unwrap());
    l.statements
        .iter()
        .map(|s| (s.text.clone(), sql::classify(s)))
        .collect()
}

// ---- the cases (shared by the recorded and the live tests) --------------------------

const SQL_QUERY: &str = "select 1 as a, NULL as \"b c\", 'x' || chr(10) || 'y<&>' as t; \
create temp table q(x int); insert into q values (1),(2); select * from q where 1 = 0; \
select * from q order by x; select bogus; select 2";
const MY_QUERY: &str = "select 1 as a, NULL as `b c`, concat('x', char(10), 'y<&>') as t; \
create temporary table q(x int); insert into q values (1),(2); select * from q where 1 = 0; \
select * from q order by x; select bogus; select 2";
const SQLITE_QUERY: &str = "select 1 as a, NULL as \"b c\", 'x' || char(10) || 'y<&>' as t; \
create temp table q(x int); insert into q values (1),(2); select * from q where 1 = 0; \
select * from q order by x; select bogus; select 2";
const SQL_WRITE_IN_READ: &str = "select 1; create table jt_should_not_exist(x int)";

fn check_query(engine: DbEngine, out: &CommandOutput) {
    let text = match engine {
        DbEngine::Postgres => SQL_QUERY,
        DbEngine::Sqlite => SQLITE_QUERY,
        _ => MY_QUERY,
    };
    let st = stmts(engine, text);
    let r = sql_results(engine, out, &st, 100, false);
    assert_eq!(r.len(), 7);
    let first = r[0].result.as_ref().expect("rows");
    assert_eq!(first.columns, ["a", "b c", "t"], "{engine:?}");
    assert_eq!(
        first.rows,
        [vec![Some("1".into()), None, Some("x\ny<&>".into())]]
    );
    assert_eq!(r[1].status, DbStatementStatus::Ok);
    assert!(r[1].result.is_none());
    assert_eq!(r[2].status, DbStatementStatus::Ok);
    assert_eq!(r[2].affected, Some(2), "{engine:?}");
    // An empty result: postgres keeps the header, mysql and sqlite print nothing.
    assert_eq!(r[3].status, DbStatementStatus::Ok);
    if engine == DbEngine::Postgres {
        assert_eq!(r[3].result.as_ref().unwrap().columns, ["x"]);
    }
    assert_eq!(r[3].result.as_ref().map_or(0, |x| x.rows.len()), 0);
    let four = r[4].result.as_ref().unwrap();
    assert_eq!(four.rows, [vec![Some("1".into())], vec![Some("2".into())]]);
    assert_eq!(four.row_count, 2);
    assert_eq!(r[5].status, DbStatementStatus::Failed, "{engine:?}");
    assert!(
        r[5].error.as_deref().unwrap().contains("bogus"),
        "{:?}",
        r[5].error
    );
    assert_eq!(r[6].status, DbStatementStatus::Skipped);
    assert!(client_failure(out, 5).is_none());
}

fn check_write_in_read(engine: DbEngine, out: &CommandOutput) {
    let st = stmts(engine, SQL_WRITE_IN_READ);
    let r = sql_results(engine, out, &st, 100, false);
    assert_eq!(r[0].status, DbStatementStatus::Ok);
    assert_eq!(
        r[1].status,
        DbStatementStatus::Failed,
        "{engine:?}: the server refused it"
    );
    let e = r[1].error.as_deref().unwrap().to_ascii_lowercase();
    assert!(
        e.contains("read-only") || e.contains("read only") || e.contains("readonly"),
        "{e}"
    );
}

fn schema_stmts(engine: DbEngine) -> Vec<String> {
    match engine {
        DbEngine::Postgres => vec![PG_VERSION.into(), PG_DATABASES.into(), PG_OBJECTS.into()],
        DbEngine::Sqlite => vec![
            SQLITE_VERSION.into(),
            "select 'main'".into(),
            SQLITE_OBJECTS.into(),
        ],
        _ => vec![MY_VERSION.into(), MY_DATABASES.into(), MY_OBJECTS.into()],
    }
}

fn reads(v: Vec<String>) -> Vec<(String, StatementKind)> {
    v.into_iter().map(|s| (s, StatementKind::Read)).collect()
}

fn check_schema(engine: DbEngine, out: &CommandOutput) {
    let r = sql_results(engine, out, &reads(schema_stmts(engine)), 5001, false);
    assert!(r.iter().all(|x| x.status == DbStatementStatus::Ok), "{r:?}");
    let version = nth(&r, 0).rows[0][0].clone().unwrap();
    assert!(!version.is_empty());
    let (objects, truncated) = objects_from(&nth(&r, 2));
    assert!(!truncated);
    let demo = objects
        .iter()
        .find(|o| o.name == "jt_demo")
        .unwrap_or_else(|| panic!("{engine:?}: {objects:?}"));
    assert_eq!(demo.kind, DbObjectKind::Table);
    let view = objects.iter().find(|o| o.name == "jt_demo_view").unwrap();
    assert_eq!(view.kind, DbObjectKind::View);
    if engine != DbEngine::Sqlite {
        assert!(!nth(&r, 1).rows.is_empty());
    }
}

fn check_table(engine: DbEngine, out: &CommandOutput) {
    let st = reads(table_sql(
        engine,
        if engine == DbEngine::Postgres {
            "public"
        } else {
            "jt"
        },
        "jt_demo",
    ));
    let r = sql_results(engine, out, &st, 2000, true);
    let cols = columns_from(&nth(&r, 0));
    assert_eq!(
        cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        ["id", "name", "note"],
        "{engine:?}"
    );
    assert!(cols[0].primary && !cols[1].primary);
    assert!(!cols[1].nullable && cols[2].nullable);
    assert!(
        cols[1].default.as_deref().unwrap_or("").contains('x'),
        "{:?}",
        cols[1]
    );
    assert!(!nth(&r, 1).rows.is_empty(), "{engine:?}: index list");
}

fn check_activity(engine: DbEngine, out: &CommandOutput) {
    let q = if engine == DbEngine::Postgres {
        PG_ACTIVITY
    } else {
        MY_ACTIVITY
    };
    let r = sql_results(engine, out, &reads(vec![q.into()]), 1000, false);
    let rs = nth(&r, 0);
    assert!(rs.columns.iter().any(|c| c == "query"), "{rs:?}");
    assert_eq!(r[0].status, DbStatementStatus::Ok);
}

fn check_diag(engine: DbEngine, out: &CommandOutput) {
    let list = match engine {
        DbEngine::Postgres => PG_DIAG,
        DbEngine::Sqlite => SQLITE_DIAG,
        _ => MY_DIAG,
    };
    let st = reads(list.iter().map(|(_, q)| (*q).to_owned()).collect());
    let r = sql_results(engine, out, &st, 200, true);
    assert_eq!(r.len(), list.len());
    assert_eq!(r[0].status, DbStatementStatus::Ok, "{:?}", r[0]);
    assert!(!nth(&r, 0).rows.is_empty());
    if engine == DbEngine::Postgres {
        // No pg_stat_statements extension on the test server: that view
        // fails alone, the others still answer.
        let last = r.last().unwrap();
        assert_eq!(last.status, DbStatementStatus::Failed);
        assert!(
            last.error
                .as_deref()
                .unwrap()
                .contains("pg_stat_statements")
        );
        assert_eq!(r[3].status, DbStatementStatus::Ok);
    }
}

fn check_bad_password(engine: DbEngine, out: &CommandOutput) {
    let st = reads(vec!["select 1".into()]);
    let r = sql_results(engine, out, &st, 10, false);
    let finished = r
        .iter()
        .filter(|x| x.status == DbStatementStatus::Ok)
        .count();
    let e = client_failure(out, finished).expect("a client failure");
    assert_eq!(e.code(), "db.auth_failed", "{e}");
}

const REDIS_CMDS: &[&[&str]] = &[
    &["SET", "jt:str", "hello world"],
    &["HSET", "jt:hash", "f1", "v1", "f 2", "it's"],
    &["GET", "jt:str"],
    &["HGETALL", "jt:hash"],
    &["GET", "jt:missing"],
    &["INCR", "jt:str"],
    &["DBSIZE"],
];

fn redis_cmds() -> Vec<Vec<String>> {
    REDIS_CMDS
        .iter()
        .map(|c| c.iter().map(|w| (*w).to_owned()).collect())
        .collect()
}

fn check_redis(out: &CommandOutput) {
    let (replies, _) = parse::redis_replies(&out.stdout);
    assert_eq!(replies.len(), REDIS_CMDS.len(), "{replies:?}");
    assert_eq!(replies[0], "OK");
    assert_eq!(replies[2], "\"hello world\"");
    assert!(
        replies[3].contains("1) \"f1\"") && replies[3].contains("\"it's\""),
        "{}",
        replies[3]
    );
    assert_eq!(replies[4], "(nil)");
    assert!(parse::redis_error(&replies[5]).is_some(), "{}", replies[5]);
    assert!(replies[6].starts_with("(integer)"));
    for r in [
        &replies[0],
        &replies[2],
        &replies[3],
        &replies[4],
        &replies[6],
    ] {
        assert!(parse::redis_error(r).is_none(), "{r}");
    }
}

fn check_redis_key(out: &CommandOutput) {
    let k = redis_key_parse("jt:hash", &out.stdout);
    assert_eq!(k.key_type, "hash");
    assert_eq!(k.ttl, Some(-1));
    assert_eq!(k.length, Some(2));
    assert!(
        k.value.contains("f1") && k.value.contains("it's"),
        "{}",
        k.value
    );
}

fn check_redis_info(info: &CommandOutput, clients: &CommandOutput) {
    let (r, _) = parse::redis_replies(&info.stdout);
    let rs = parse::redis_info(&r[0]);
    assert!(
        rs.rows
            .iter()
            .any(|row| row[1].as_deref() == Some("redis_version"))
    );
    assert!(redis_version(&r[0]).is_some());
    let (c, _) = parse::redis_replies(&clients.stdout);
    let rs = parse::redis_clients(&c[0], 100);
    assert!(!rs.rows.is_empty());
    assert!(
        rs.rows
            .iter()
            .any(|row| row[8].as_deref() == Some("client|list")),
        "{rs:?}"
    );
}

fn check_redis_scan(out: &CommandOutput) {
    assert!(out.stdout.contains("@keys\n"));
    assert!(out.stdout.contains("jt:hash"), "{}", out.stdout);
    assert!(out.stdout.contains("db0:keys="));
}

fn check_mongo_find(out: &CommandOutput) {
    let v = parse::mongo_values(&out.stdout);
    let docs = v[0].as_array().unwrap();
    let rs = parse::documents(docs, 100);
    assert_eq!(rs.columns[0], "_id");
    assert!(rs.columns.iter().any(|c| c == "tags"));
    assert_eq!(rs.rows.len(), 2, "filter applied: {rs:?}");
    // Nested values stay JSON.
    let tags = rs.columns.iter().position(|c| c == "tags").unwrap();
    assert!(rs.rows[0][tags].as_deref().unwrap().starts_with('['));
}

fn check_mongo_schema(out: &CommandOutput) {
    let v = parse::mongo_values(&out.stdout);
    let objects = v[0]["objects"].as_array().unwrap();
    assert!(
        objects
            .iter()
            .any(|o| o["name"] == "jt_demo" && o["db"] == "jt")
    );
    assert!(v[0]["version"].as_str().unwrap().starts_with('7'));
}

fn check_mongo_diag(out: &CommandOutput) {
    let v = parse::mongo_values(&out.stdout);
    let rs = parse::flatten(&v[0]);
    assert!(
        rs.rows
            .iter()
            .any(|r| r[0].as_deref() == Some("connections.current")),
        "{rs:?}"
    );
}

// ---- recorded --------------------------------------------------------------------------

#[test]
fn recorded_queries_parse_for_every_sql_engine() {
    for (name, e) in [
        ("pg_query", DbEngine::Postgres),
        ("mysql_query", DbEngine::Mysql),
        ("maria_query", DbEngine::Mariadb),
        ("sqlite_query", DbEngine::Sqlite),
    ] {
        check_query(e, &fixture(name));
    }
    for (name, e) in [
        ("pg_write_in_read", DbEngine::Postgres),
        ("mysql_write_in_read", DbEngine::Mysql),
        ("maria_write_in_read", DbEngine::Mariadb),
        ("sqlite_write_in_read", DbEngine::Sqlite),
    ] {
        check_write_in_read(e, &fixture(name));
    }
}

#[test]
fn recorded_schema_tables_activity_and_diagnostics() {
    for (p, e) in [
        ("pg", DbEngine::Postgres),
        ("mysql", DbEngine::Mysql),
        ("maria", DbEngine::Mariadb),
        ("sqlite", DbEngine::Sqlite),
    ] {
        check_schema(e, &fixture(&format!("{p}_schema")));
        check_table(e, &fixture(&format!("{p}_table")));
        check_diag(e, &fixture(&format!("{p}_diag")));
        if e != DbEngine::Sqlite {
            check_activity(e, &fixture(&format!("{p}_activity")));
            check_bad_password(e, &fixture(&format!("{p}_bad_password")));
        }
    }
}

#[test]
fn recorded_redis_and_mongo() {
    check_redis(&fixture("redis_commands"));
    check_redis_key(&fixture("redis_key"));
    check_redis_info(&fixture("redis_info"), &fixture("redis_clients"));
    check_redis_scan(&fixture("redis_scan"));
    check_mongo_find(&fixture("mongo_find"));
    check_mongo_schema(&fixture("mongo_schema"));
    check_mongo_diag(&fixture("mongo_diag"));
    let refused = fixture("redis_refused");
    let (r, _) = parse::redis_replies(&refused.stdout);
    assert!(r[0].starts_with("Could not connect"), "{r:?}");
    let mongo_bad = fixture("mongo_bad_password");
    assert!(parse::mongo_values(&mongo_bad.stdout).is_empty());
    assert!(
        (mongo_bad.stdout.clone() + &mongo_bad.stderr)
            .to_ascii_lowercase()
            .contains("authentication failed")
    );
}

// ---- synthetic odd cases ---------------------------------------------------------------

#[test]
fn odd_outputs_do_not_panic() {
    for e in [DbEngine::Postgres, DbEngine::Mysql, DbEngine::Sqlite] {
        let st = vec![("select 1".to_owned(), StatementKind::Read)];
        for text in [
            "",
            "\u{1e}\u{1f}",
            "<resultset",
            "<resultset statement=\"x\"><row><field name=\"a\">1",
            "@@jt:end",
            "@@jt:end\n@@jt:end x y",
        ] {
            let out = CommandOutput {
                stdout: text.into(),
                stderr: String::new(),
                exit_code: Some(1),
                truncated: true,
                duration_ms: 0,
            };
            let _ = sql_results(e, &out, &st, 10, false);
        }
    }
    let _ = parse::redis_replies("@@jt:end");
    let _ = parse::unescape("&#xZZ; &unknown; &#1114112; &");
    assert_eq!(parse::unescape("a&lt;b&#65;&#x42;"), "a<bAB");
}

#[test]
fn rows_are_capped_and_counted() {
    let mut stdout = String::from("n");
    for i in 0..50 {
        stdout.push('\u{1e}');
        stdout.push_str(&i.to_string());
    }
    stdout.push_str("\n@@jt:end 50 00000\n");
    let out = CommandOutput {
        stdout,
        stderr: String::new(),
        exit_code: Some(0),
        truncated: false,
        duration_ms: 0,
    };
    let r = sql_results(
        DbEngine::Postgres,
        &out,
        &[("select".into(), StatementKind::Read)],
        10,
        false,
    );
    let rs = r[0].result.as_ref().unwrap();
    assert_eq!(rs.rows.len(), 10);
    assert_eq!(rs.row_count, 50);
    assert!(rs.truncated);
}

#[test]
fn a_cut_postgres_result_keeps_its_rows() {
    let out = CommandOutput {
        stdout: "a\u{1f}b\u{1e}1\u{1f}2\u{1e}3\u{1f}".into(),
        stderr: String::new(),
        exit_code: None,
        truncated: true,
        duration_ms: 0,
    };
    let r = sql_results(
        DbEngine::Postgres,
        &out,
        &[("select".into(), StatementKind::Read)],
        10,
        false,
    );
    let rs = r[0].result.as_ref().unwrap();
    assert_eq!(rs.columns, ["a", "b"]);
    assert!(rs.truncated);
    assert_eq!(r[0].status, DbStatementStatus::Ok);
}

#[test]
fn inputs_are_validated() {
    let ok = DbConnectionInput {
        name: "prod".into(),
        engine: DbEngine::Postgres,
        host: "db.internal".into(),
        port: Some(5432),
        user: "app".into(),
        database: "app".into(),
        read_only: None,
        password: Some("p@ss w'rd".into()),
    };
    assert!(check_input(&ok).is_ok());
    let bad = |f: &dyn Fn(&mut DbConnectionInput)| {
        let mut i = ok.clone();
        f(&mut i);
        check_input(&i).is_err()
    };
    assert!(bad(&|i| i.name = " ".into()));
    assert!(bad(&|i| i.host = "-oProxyCommand=x".into()));
    assert!(bad(&|i| i.host = "a b".into()));
    assert!(bad(&|i| i.host = "$(id)".into()));
    assert!(bad(&|i| i.port = Some(0)));
    assert!(bad(&|i| i.user = "-x".into()));
    assert!(bad(&|i| i.database = "a\nb".into()));
    assert!(bad(&|i| i.password = Some("a\nb".into())));
    assert!(bad(&|i| {
        i.engine = DbEngine::Sqlite;
        i.database = "relative.db".into();
    }));
    assert!(bad(&|i| {
        i.engine = DbEngine::Redis;
        i.database = "x".into();
    }));
    assert!(check_db_name("table", "we\"ird `name`").is_ok());
    assert!(check_db_name("table", "a\\b").is_err());
    assert!(check_db_name("table", "").is_err());
    assert!(check_db_name("schema", "").is_ok());
}

#[test]
fn scripts_keep_secrets_and_values_off_the_command_line() {
    let mut c = conn(DbEngine::Postgres, "app; reboot", "my db");
    c.host = "db.internal".into();
    let s = scripts::sql_client(&c, true, true).unwrap();
    let line = s
        .command_line(crate::remote::shell::SudoWrap::None)
        .unwrap();
    assert!(!line.contains("secret"));
    assert!(s.body().contains("-U 'app; reboot'"), "{}", s.body());
    assert!(s.body().contains("default_transaction_read_only=on"));
    let w = scripts::sql_client(&c, false, true).unwrap();
    assert!(!w.body().contains("read_only"));
    let input = scripts::stdin(DbEngine::Mysql, Some("pa\"ss\\"), "select 1");
    assert_eq!(input, "pa\\\"ss\\\\\nselect 1");
    let m = scripts::mongo(
        &conn(DbEngine::Mongo, "root", "jt"),
        scripts::MongoOp::Find,
        Some(("jt", "a'b", 0, 10)),
    )
    .unwrap();
    assert!(m.body().contains("'JT_COLL=a'\\''b'"), "{}", m.body());
    let r = scripts::redis_commands(
        &conn(DbEngine::Redis, "", "0"),
        &[vec!["GET".into(), "-k $(id)".into()]],
    )
    .unwrap();
    assert!(r.body().contains("GET '-k $(id)'"), "{}", r.body());
}

#[test]
fn redis_lines_are_split_and_classified() {
    assert_eq!(
        redis_words(r#"SET "a b" 'it\'s' "x\ny" plain"#).unwrap(),
        ["SET", "a b", "it's", "x\ny", "plain"]
    );
    assert_eq!(redis_words(r#"GET "\x41""#).unwrap(), ["GET", "A"]);
    assert!(redis_words(r#"GET "open"#).is_err());
    let w = |s: &str| redis_words(s).unwrap();
    assert_eq!(
        redis_classify(&w("get k")).unwrap(),
        (StatementKind::Read, Danger::Safe)
    );
    assert_eq!(
        redis_classify(&w("CONFIG GET maxmemory")).unwrap().0,
        StatementKind::Read
    );
    assert_eq!(
        redis_classify(&w("CONFIG SET maxmemory 1")).unwrap(),
        (StatementKind::Write, Danger::Destructive)
    );
    assert_eq!(
        redis_classify(&w("set k v")).unwrap(),
        (StatementKind::Write, Danger::Caution)
    );
    assert_eq!(
        redis_classify(&w("FLUSHALL")).unwrap().1,
        Danger::Destructive
    );
    assert_eq!(
        redis_classify(&w("client kill id 5")).unwrap().1,
        Danger::Destructive
    );
    assert!(redis_classify(&w("MONITOR")).is_err());
    assert!(redis_classify(&w("-h x")).is_err());
    assert_eq!(redis_masked(&w("AUTH user hunter2")), "AUTH *** ***");
    assert_eq!(
        redis_masked(&w("CONFIG SET requirepass x")),
        "CONFIG SET *** ***"
    );
    assert_eq!(redis_masked(&w("SET \"a b\" v")), "SET \"a b\" v");
}

#[test]
fn notes_name_the_writes_without_literals() {
    let l = sql::lex(
        "update users set pw = 'x' where id = 1; delete from s",
        Dialect::Postgres,
    );
    let n = note_of(l.statements.iter().map(sql::summary));
    assert_eq!(n, "jt-db: UPDATE users set pw | DELETE from s");
    assert!(!n.contains('\''));
    let many = note_of((0..20).map(|i| format!("INSERT into t{i}")));
    assert!(many.ends_with("| …"));
}

#[test]
fn registry_entries_are_sane() {
    for d in [
        &DB_PING,
        &DB_SCHEMA,
        &DB_TABLE,
        &DB_BROWSE,
        &DB_QUERY,
        &DB_ACTIVITY,
        &DB_DIAGNOSTICS,
        &DB_REDIS_KEYS,
        &DB_REDIS_KEY,
    ] {
        assert_eq!(d.kind, crate::remote::registry::CommandKind::Read);
    }
    assert_eq!(DB_WRITE.danger, Danger::Caution);
    assert_eq!(DB_WRITE_DESTRUCTIVE.danger, Danger::Destructive);
    for d in [&DB_WRITE, &DB_WRITE_DESTRUCTIVE] {
        assert!(crate::remote::RemoteEngine::needs_confirmation(
            d,
            Environment::None
        ));
    }
}

// ---- live (records the fixtures) ----------------------------------------------------------

mod live {
    use super::*;
    use crate::remote::shell::SudoWrap;
    use std::io::Write;
    use std::process::{Command, Stdio};

    fn enabled() -> bool {
        std::env::var("JT_DB_LIVE").is_ok_and(|v| v == "1")
    }

    /// Runs `script` the way the engine does (`sh -c '<line>'`, stdin) in a container.
    fn run(container: &str, script: &Script, stdin: &str) -> CommandOutput {
        let line = script.command_line(SudoWrap::None).unwrap();
        let mut child = Command::new("docker")
            .args(["exec", "-i", container, "sh", "-c", &line])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        CommandOutput {
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            exit_code: out.status.code().and_then(|c| u32::try_from(c).ok()),
            truncated: false,
            duration_ms: 0,
        }
    }

    fn save(name: &str, out: &CommandOutput) {
        let dir = testdata();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{name}.stdout")), &out.stdout).unwrap();
        std::fs::write(dir.join(format!("{name}.stderr")), &out.stderr).unwrap();
        std::fs::write(
            dir.join(format!("{name}.exit")),
            out.exit_code.map(|c| c.to_string()).unwrap_or_default(),
        )
        .unwrap();
    }

    fn sql(
        container: &str,
        c: &DbConnection,
        read: bool,
        stop: bool,
        pw: &str,
        statements: &[String],
    ) -> CommandOutput {
        let s = scripts::sql_client(c, read, stop).unwrap();
        let texts: Vec<&str> = statements.iter().map(String::as_str).collect();
        let body = scripts::sql_body(c.engine, &texts);
        run(container, &s, &scripts::stdin(c.engine, Some(pw), &body))
    }

    fn texts(engine: DbEngine, text: &str) -> Vec<String> {
        stmts(engine, text).into_iter().map(|(t, _)| t).collect()
    }

    #[test]
    #[ignore = "needs the st6b-* database containers (JT_DB_LIVE=1)"]
    fn live_sql_engines() {
        if !enabled() {
            return;
        }
        let setup_pg = "create table if not exists jt_demo(id serial primary key, name text not null default 'x', note text); \
create or replace view jt_demo_view as select id from jt_demo; insert into jt_demo(note) values ('a')";
        let setup_my = "create database if not exists jt; use jt; create table if not exists jt_demo(id int auto_increment primary key, name varchar(20) not null default 'x', note text); \
create or replace view jt_demo_view as select id from jt_demo; insert into jt_demo(note) values ('a')";
        let cases: [(&str, &str, DbEngine, &str, &str, &str, &str); 4] = [
            (
                "pg",
                "st6b-pg",
                DbEngine::Postgres,
                "postgres",
                "postgres",
                setup_pg,
                SQL_QUERY,
            ),
            (
                "mysql",
                "st6b-mysql",
                DbEngine::Mysql,
                "root",
                "jt",
                setup_my,
                MY_QUERY,
            ),
            (
                "maria",
                "st6b-maria",
                DbEngine::Mariadb,
                "root",
                "jt",
                setup_my,
                MY_QUERY,
            ),
            (
                "sqlite",
                "st6b-redis",
                DbEngine::Sqlite,
                "",
                "/tmp/jt.db",
                "create table if not exists jt_demo(id integer primary key, name text not null default 'x', note text); create view if not exists jt_demo_view as select id from jt_demo; create index if not exists jt_demo_note on jt_demo(note)",
                SQLITE_QUERY,
            ),
        ];
        for (p, container, engine, user, db, setup, query) in cases {
            let mut c = conn(engine, user, db);
            if engine == DbEngine::Sqlite {
                c.database = db.into();
            } else if engine != DbEngine::Postgres {
                // The setup creates the database: connect without one first.
                c.database = String::new();
            }
            let o = sql(container, &c, false, true, "secret", &texts(engine, setup));
            assert!(
                o.stderr.trim().is_empty() || !o.stderr.contains("ERROR"),
                "{p} setup: {}",
                o.stderr
            );
            if engine == DbEngine::Mysql || engine == DbEngine::Mariadb {
                c.database = "jt".into();
            }
            let o = sql(container, &c, false, true, "secret", &texts(engine, query));
            save(&format!("{p}_query"), &o);
            check_query(engine, &o);
            let o = sql(
                container,
                &c,
                true,
                true,
                "secret",
                &texts(engine, SQL_WRITE_IN_READ),
            );
            save(&format!("{p}_write_in_read"), &o);
            check_write_in_read(engine, &o);
            let o = sql(container, &c, true, true, "secret", &schema_stmts(engine));
            save(&format!("{p}_schema"), &o);
            check_schema(engine, &o);
            let schema = if engine == DbEngine::Postgres {
                "public"
            } else {
                "jt"
            };
            let o = sql(
                container,
                &c,
                true,
                false,
                "secret",
                &table_sql(engine, schema, "jt_demo"),
            );
            save(&format!("{p}_table"), &o);
            check_table(engine, &o);
            let list = match engine {
                DbEngine::Postgres => PG_DIAG,
                DbEngine::Sqlite => SQLITE_DIAG,
                _ => MY_DIAG,
            };
            let o = sql(
                container,
                &c,
                true,
                false,
                "secret",
                &list
                    .iter()
                    .map(|(_, q)| (*q).to_owned())
                    .collect::<Vec<_>>(),
            );
            save(&format!("{p}_diag"), &o);
            check_diag(engine, &o);
            if engine != DbEngine::Sqlite {
                let q = if engine == DbEngine::Postgres {
                    PG_ACTIVITY
                } else {
                    MY_ACTIVITY
                };
                let o = sql(container, &c, true, true, "secret", &[q.to_owned()]);
                save(&format!("{p}_activity"), &o);
                check_activity(engine, &o);
                // The images trust 127.0.0.1: log in over the container's
                // own address, where the password is checked.
                let ip = Command::new("docker")
                    .args([
                        "inspect",
                        "-f",
                        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                        container,
                    ])
                    .output()
                    .unwrap();
                let mut bad = c.clone();
                bad.host = String::from_utf8_lossy(&ip.stdout).trim().to_owned();
                let o = sql(
                    container,
                    &bad,
                    true,
                    true,
                    "wrong",
                    &["select 1".to_owned()],
                );
                save(&format!("{p}_bad_password"), &o);
                check_bad_password(engine, &o);
            }
        }
    }

    #[test]
    #[ignore = "needs the st6b-* database containers (JT_DB_LIVE=1)"]
    fn live_redis_and_mongo() {
        if !enabled() {
            return;
        }
        let r = conn(DbEngine::Redis, "", "0");
        let o = run(
            "st6b-redis",
            &scripts::redis_commands(&r, &[vec!["DEL".into(), "jt:str".into(), "jt:hash".into()]])
                .unwrap(),
            "\n",
        );
        assert!(o.stdout.contains("(integer)"), "{o:?}");
        let o = run(
            "st6b-redis",
            &scripts::redis_commands(&r, &redis_cmds()).unwrap(),
            "\n",
        );
        save("redis_commands", &o);
        check_redis(&o);
        let o = run(
            "st6b-redis",
            &scripts::redis_key(&r, "jt:hash").unwrap(),
            "\n",
        );
        save("redis_key", &o);
        check_redis_key(&o);
        let info = run(
            "st6b-redis",
            &scripts::redis_commands(&r, &[vec!["INFO".into()]]).unwrap(),
            "\n",
        );
        save("redis_info", &info);
        let clients = run(
            "st6b-redis",
            &scripts::redis_commands(&r, &[vec!["CLIENT".into(), "LIST".into()]]).unwrap(),
            "\n",
        );
        save("redis_clients", &clients);
        check_redis_info(&info, &clients);
        let o = run(
            "st6b-redis",
            &scripts::redis_scan(&r, "jt:*", 100).unwrap(),
            "\n",
        );
        save("redis_scan", &o);
        check_redis_scan(&o);
        let mut bad = r.clone();
        bad.port = Some(1);
        let o = run(
            "st6b-redis",
            &scripts::redis_commands(&bad, &[vec!["PING".into()]]).unwrap(),
            "\n",
        );
        save("redis_refused", &o);

        let m = conn(DbEngine::Mongo, "root", "jt");
        let seed = "db.getSiblingDB('jt').jt_demo.deleteMany({}); db.getSiblingDB('jt').jt_demo.insertMany([{n:1,tags:['a','b'],sub:{x:1}},{n:2,tags:['c']},{n:3,other:true}])";
        let st = Command::new("docker")
            .args([
                "exec",
                "st6b-mongo",
                "mongosh",
                "--quiet",
                "-u",
                "root",
                "-p",
                "secret",
                "--eval",
                seed,
            ])
            .output()
            .unwrap();
        assert!(
            st.status.success(),
            "{}",
            String::from_utf8_lossy(&st.stderr)
        );
        let o = run(
            "st6b-mongo",
            &scripts::mongo(&m, scripts::MongoOp::Find, Some(("jt", "jt_demo", 0, 10))).unwrap(),
            "secret\n{\"n\": {\"$lte\": 2}}",
        );
        save("mongo_find", &o);
        check_mongo_find(&o);
        let o = run(
            "st6b-mongo",
            &scripts::mongo(&m, scripts::MongoOp::Schema, None).unwrap(),
            "secret\n",
        );
        save("mongo_schema", &o);
        check_mongo_schema(&o);
        let o = run(
            "st6b-mongo",
            &scripts::mongo(&m, scripts::MongoOp::Diagnostics, None).unwrap(),
            "secret\n",
        );
        save("mongo_diag", &o);
        check_mongo_diag(&o);
        let o = run(
            "st6b-mongo",
            &scripts::mongo(&m, scripts::MongoOp::Activity, None).unwrap(),
            "secret\n",
        );
        assert!(!parse::mongo_values(&o.stdout).is_empty(), "{o:?}");
        save("mongo_activity", &o);
        let o = run(
            "st6b-mongo",
            &scripts::mongo(&m, scripts::MongoOp::Ping, None).unwrap(),
            "wrong\n",
        );
        save("mongo_bad_password", &o);
    }
}
