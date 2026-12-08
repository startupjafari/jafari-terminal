//! A small SQL lexer: enough to split a script into statements, find what
//! each one does, and refuse what the server's CLI client would run itself
//! instead of sending to the database.
//!
//! Why it matters: the SQL editor's text goes to `psql` / `mysql` /
//! `sqlite3` on stdin, and those clients have their own commands — psql
//! `\! cmd`, mysql `\! cmd` and `system cmd`, sqlite `.shell cmd` — that run
//! a shell on the server. A «read-only» connection must not become a shell,
//! so such text is refused before anything runs ([`Lexed::meta`]).
//!
//! Classification is deliberately conservative: a statement is a read only
//! when it starts with a read keyword and contains no word that can change
//! data. A misjudged read is still stopped by the server (the read path runs
//! in a read-only transaction / `-readonly`); a misjudged write only asks
//! for a confirmation it did not need.

use serde::Serialize;
use ts_rs::TS;

use crate::remote::registry::Danger;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    Postgres,
    Mysql,
    Sqlite,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Tok {
    /// An unquoted word, lowercased.
    Word(String),
    /// A string literal (content not kept).
    Literal,
    /// A quoted identifier, as written between the quotes.
    Ident(String),
    Punct(char),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    /// The statement's text without the trailing `;`.
    pub text: String,
    pub toks: Vec<Tok>,
    /// Byte ranges of string literals in `text` (for masking secrets).
    pub literals: Vec<(usize, usize)>,
    /// MySQL executable comment (`/*! … */`): its content runs.
    pub exec_comment: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Lexed {
    pub statements: Vec<Statement>,
    /// A client command outside any literal (see the module docs): why.
    pub meta: Option<String>,
    /// The text ends inside a literal or comment.
    pub unterminated: bool,
}

/// What one statement does.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum StatementKind {
    Read,
    Write,
}

const MYSQL_CLIENT_COMMANDS: &[&str] = &[
    "?",
    "charset",
    "clear",
    "connect",
    "delimiter",
    "edit",
    "ego",
    "exit",
    "go",
    "help",
    "nopager",
    "notee",
    "nowarning",
    "pager",
    "print",
    "prompt",
    "query_attributes",
    "quit",
    "rehash",
    "resetconnection",
    "source",
    "ssl_session_data_print",
    "status",
    "system",
    "tee",
    "warnings",
];

pub fn lex(text: &str, dialect: Dialect) -> Lexed {
    let b = text.as_bytes();
    let mut out = Lexed::default();
    let mut start = 0usize;
    let mut toks: Vec<Tok> = Vec::new();
    let mut literals: Vec<(usize, usize)> = Vec::new();
    let mut exec_comment = false;
    let mut i = 0usize;
    // At the start of a line with nothing of the current statement before
    // it (for sqlite dot-commands and mysql's named commands).
    let mut line_start = true;

    let finish = |out: &mut Lexed,
                  start: usize,
                  end: usize,
                  toks: &mut Vec<Tok>,
                  lits: &mut Vec<(usize, usize)>,
                  ec: &mut bool| {
        let raw = &text[start..end];
        let lead = raw.len() - raw.trim_start().len();
        let trimmed = raw.trim();
        if !toks.is_empty() {
            out.statements.push(Statement {
                text: trimmed.to_owned(),
                toks: std::mem::take(toks),
                literals: lits
                    .drain(..)
                    .map(|(a, z)| (a - start - lead, z - start - lead))
                    .collect(),
                exec_comment: std::mem::take(ec),
            });
        } else {
            lits.clear();
        }
    };

    while i < b.len() {
        let c = b[i];
        // Client commands at the start of a statement line.
        if line_start && !c.is_ascii_whitespace() {
            line_start = false;
            if toks.is_empty() {
                match dialect {
                    Dialect::Sqlite if c == b'.' => {
                        out.meta.get_or_insert_with(|| "sqlite dot-command".into());
                    }
                    Dialect::Mysql => {
                        let word: String = text[i..]
                            .chars()
                            .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '?')
                            .collect::<String>()
                            .to_ascii_lowercase();
                        if MYSQL_CLIENT_COMMANDS.contains(&word.as_str()) {
                            out.meta
                                .get_or_insert_with(|| format!("mysql client command `{word}`"));
                        }
                    }
                    _ => {}
                }
            }
        }
        match c {
            b'\n' => {
                line_start = true;
                i += 1;
            }
            _ if c.is_ascii_whitespace() => i += 1,
            b';' => {
                finish(
                    &mut out,
                    start,
                    i,
                    &mut toks,
                    &mut literals,
                    &mut exec_comment,
                );
                i += 1;
                start = i;
            }
            b'\\' => {
                // psql and mysql run backslash commands from anywhere
                // outside a literal; sqlite has none.
                if dialect != Dialect::Sqlite {
                    out.meta
                        .get_or_insert_with(|| "client backslash command".into());
                }
                toks.push(Tok::Punct('\\'));
                i += 1;
            }
            b'-' if b.get(i + 1) == Some(&b'-')
                && (dialect != Dialect::Mysql
                    || b.get(i + 2)
                        .is_none_or(|x| x.is_ascii_whitespace() || x.is_ascii_control())) =>
            {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'#' if dialect == Dialect::Mysql => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                if dialect == Dialect::Mysql && matches!(b.get(i + 2), Some(b'!' | b'+')) {
                    exec_comment = true;
                }
                let nested = dialect == Dialect::Postgres;
                let mut depth = 1;
                i += 2;
                while i < b.len() && depth > 0 {
                    if b[i] == b'*' && b.get(i + 1) == Some(&b'/') {
                        depth -= 1;
                        i += 2;
                    } else if nested && b[i] == b'/' && b.get(i + 1) == Some(&b'*') {
                        depth += 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                if depth > 0 {
                    out.unterminated = true;
                }
            }
            b'\'' => {
                // E'…' (postgres) takes backslash escapes; mysql strings always do.
                let escapes = match dialect {
                    Dialect::Mysql => true,
                    Dialect::Postgres => {
                        matches!(toks.last(), Some(Tok::Word(w)) if w == "e")
                            && i > 0
                            && matches!(b[i - 1], b'e' | b'E')
                    }
                    Dialect::Sqlite => false,
                };
                if escapes && dialect == Dialect::Postgres {
                    toks.pop();
                }
                let s = i;
                i = skip_quoted(b, i, b'\'', escapes, &mut out.unterminated);
                literals.push((s, i));
                toks.push(Tok::Literal);
            }
            b'"' => {
                let s = i;
                if dialect == Dialect::Mysql {
                    // A string in mysql's default sql_mode.
                    i = skip_quoted(b, i, b'"', true, &mut out.unterminated);
                    literals.push((s, i));
                    toks.push(Tok::Literal);
                } else {
                    i = skip_quoted(b, i, b'"', false, &mut out.unterminated);
                    toks.push(Tok::Ident(unquote_ident(&text[s..i], '"')));
                }
            }
            b'`' if dialect != Dialect::Postgres => {
                let s = i;
                i = skip_quoted(b, i, b'`', false, &mut out.unterminated);
                toks.push(Tok::Ident(unquote_ident(&text[s..i], '`')));
            }
            b'[' if dialect == Dialect::Sqlite => {
                let s = i;
                while i < b.len() && b[i] != b']' {
                    i += 1;
                }
                if i >= b.len() {
                    out.unterminated = true;
                } else {
                    i += 1;
                }
                toks.push(Tok::Ident(
                    text[s + 1..i.saturating_sub(1).max(s + 1)].to_owned(),
                ));
            }
            b'$' if dialect == Dialect::Postgres => {
                // $tag$ … $tag$ (not $1, a parameter).
                let tag_end = b[i + 1..]
                    .iter()
                    .position(|x| !(x.is_ascii_alphanumeric() || *x == b'_'))
                    .map(|p| i + 1 + p);
                match tag_end {
                    Some(e) if b[e] == b'$' && b.get(i + 1).is_none_or(|x| !x.is_ascii_digit()) => {
                        let tag = &text[i..=e];
                        let s = i;
                        match text[e + 1..].find(tag) {
                            Some(p) => i = e + 1 + p + tag.len(),
                            None => {
                                out.unterminated = true;
                                i = b.len();
                            }
                        }
                        literals.push((s, i));
                        toks.push(Tok::Literal);
                    }
                    _ => {
                        toks.push(Tok::Punct('$'));
                        i += 1;
                    }
                }
            }
            _ if c.is_ascii_alphabetic() || c == b'_' || c >= 0x80 => {
                let s = i;
                while i < b.len()
                    && (b[i].is_ascii_alphanumeric()
                        || b[i] == b'_'
                        || b[i] == b'$'
                        || b[i] >= 0x80)
                {
                    i += 1;
                }
                toks.push(Tok::Word(text[s..i].to_ascii_lowercase()));
            }
            _ if c.is_ascii_digit() => {
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'.') {
                    i += 1;
                }
                toks.push(Tok::Punct('0'));
            }
            _ => {
                toks.push(Tok::Punct(c as char));
                i += 1;
            }
        }
    }
    finish(
        &mut out,
        start,
        b.len(),
        &mut toks,
        &mut literals,
        &mut exec_comment,
    );
    out
}

/// Index just past the closing quote (or the end, marking it unterminated).
fn skip_quoted(b: &[u8], open: usize, q: u8, backslash: bool, unterminated: &mut bool) -> usize {
    let mut i = open + 1;
    while i < b.len() {
        if backslash && b[i] == b'\\' {
            i += 2;
            continue;
        }
        if b[i] == q {
            if b.get(i + 1) == Some(&q) {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    *unterminated = true;
    b.len()
}

fn unquote_ident(raw: &str, q: char) -> String {
    let inner = raw
        .strip_prefix(q)
        .map(|r| r.strip_suffix(q).unwrap_or(r))
        .unwrap_or(raw);
    let doubled: String = [q, q].iter().collect();
    inner.replace(&doubled, &q.to_string())
}

/// Statement keywords that only read.
const READ_START: &[&str] = &[
    "select", "with", "show", "explain", "values", "table", "describe", "desc", "pragma", "use",
];

/// Words that make a statement a write wherever they appear (outside literals).
const WRITE_WORDS: &[&str] = &[
    "insert", "update", "delete", "merge", "upsert", "replace", "into", "truncate", "drop",
    "create", "alter", "grant", "revoke", "call", "do", "copy", "lock", "vacuum", "attach",
    "detach", "reindex", "analyze", "cluster", "refresh", "notify", "listen", "set", "reset",
    "load", "handler", "prepare", "execute", "import",
];

/// Functions with side effects (or file/shell access) that a plain SELECT
/// can call.
const SIDE_EFFECT_FUNCTIONS: &[&str] = &[
    // postgres
    "pg_terminate_backend",
    "pg_cancel_backend",
    "pg_reload_conf",
    "pg_rotate_logfile",
    "pg_switch_wal",
    "pg_promote",
    "pg_file_write",
    "pg_create_restore_point",
    "lo_import",
    "lo_export",
    "lo_unlink",
    "lo_from_bytea",
    "lo_put",
    "set_config",
    "nextval",
    "setval",
    "dblink_exec",
    "pg_advisory_lock",
    "pg_advisory_xact_lock",
    "txid_current",
    // mysql
    "get_lock",
    "release_lock",
    "release_all_locks",
    "sleep",
    "benchmark",
    "outfile",
    "dumpfile",
    // sqlite shell extensions
    "writefile",
    "readfile",
    "edit",
    "load_extension",
    "fts3_tokenizer",
    "zipfile",
    "fsdir",
];

pub fn classify(st: &Statement) -> StatementKind {
    if st.exec_comment {
        return StatementKind::Write;
    }
    let first = st.toks.iter().find_map(|t| match t {
        Tok::Word(w) => Some(w.as_str()),
        Tok::Punct('(') => None,
        _ => Some(""),
    });
    let Some(first) = first else {
        return StatementKind::Write;
    };
    if !READ_START.contains(&first) {
        return StatementKind::Write;
    }
    let writes = st.toks.iter().any(|t| match t {
        Tok::Word(w) => {
            WRITE_WORDS.contains(&w.as_str()) || SIDE_EFFECT_FUNCTIONS.contains(&w.as_str())
        }
        _ => false,
    });
    // `EXPLAIN ANALYZE <write>` executes it; the word list covers it.
    if writes {
        StatementKind::Write
    } else {
        StatementKind::Read
    }
}

/// How dangerous a write is: data loss for DROP/TRUNCATE/DELETE and
/// UPDATE without WHERE, an interruption otherwise.
pub fn danger(st: &Statement) -> Danger {
    let words: Vec<&str> = st
        .toks
        .iter()
        .filter_map(|t| match t {
            Tok::Word(w) => Some(w.as_str()),
            _ => None,
        })
        .collect();
    let has = |w: &str| words.contains(&w);
    if has("drop") || has("truncate") || has("delete") || (has("alter") && has("drop")) {
        return Danger::Destructive;
    }
    if words.first() == Some(&"update") && !has("where") {
        return Danger::Destructive;
    }
    Danger::Caution
}

/// `UPDATE users`, `DELETE FROM sessions`, `DROP TABLE x` — for the
/// confirmation and the audit: verbs and object names, never literals.
pub fn summary(st: &Statement) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut it = st.toks.iter().peekable();
    let first = loop {
        match it.next() {
            Some(Tok::Word(w)) => break w.clone(),
            Some(_) => continue,
            None => return String::new(),
        }
    };
    parts.push(first.to_ascii_uppercase());
    // Up to three following words/identifiers (FROM x, TABLE y, INTO z).
    for t in it.take(4) {
        match t {
            Tok::Word(w) => parts.push(clean_name(w)),
            Tok::Ident(w) => parts.push(clean_name(w)),
            Tok::Punct('.') => parts.push(".".into()),
            _ => break,
        }
    }
    let mut s = parts.join(" ").replace(" . ", ".");
    s.truncate(120);
    s
}

fn clean_name(w: &str) -> String {
    w.chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(60)
        .collect()
}

/// The text with string literals after secret-bearing words replaced by
/// `'***'` (query history must not keep passwords: `ALTER USER … PASSWORD
/// '…'`, `IDENTIFIED BY '…'`).
pub fn mask_secrets(text: &str, dialect: Dialect) -> String {
    let lexed = lex(text, dialect);
    let mut out = String::new();
    for (n, st) in lexed.statements.iter().enumerate() {
        if n > 0 {
            out.push_str(";\n");
        }
        let words: Vec<&str> = st
            .toks
            .iter()
            .filter_map(|t| match t {
                Tok::Word(w) => Some(w.as_str()),
                _ => None,
            })
            .collect();
        let secret = words.iter().any(|w| {
            matches!(
                *w,
                "password" | "identified" | "encrypted" | "requirepass" | "masterauth" | "secret"
            )
        });
        if !secret {
            out.push_str(&st.text);
            continue;
        }
        let mut last = 0;
        for &(a, z) in &st.literals {
            if a < last || z > st.text.len() {
                continue;
            }
            out.push_str(&st.text[last..a]);
            out.push_str("'***'");
            last = z;
        }
        out.push_str(&st.text[last..]);
    }
    if lexed.statements.is_empty() {
        return text.trim().to_owned();
    }
    out
}

/// A SQL identifier quoted for `dialect`.
pub fn quote_ident(name: &str, dialect: Dialect) -> String {
    match dialect {
        Dialect::Mysql => format!("`{}`", name.replace('`', "``")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

/// A string literal. Names with a backslash are refused by the caller
/// (`check_db_name`), so doubling the quote is enough in every dialect.
pub fn quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(text: &str, d: Dialect) -> Vec<StatementKind> {
        lex(text, d).statements.iter().map(classify).collect()
    }

    #[test]
    fn splits_on_semicolons_outside_literals() {
        let l = lex(
            "select ';' as a; -- c;\nselect $$ ; $$, $f$x;$f$; /* ; */ select \"a;b\"",
            Dialect::Postgres,
        );
        assert_eq!(l.statements.len(), 3);
        assert!(l.meta.is_none());
        assert_eq!(l.statements[0].text, "select ';' as a");
        let l = lex("select 'it''s; fine'; select 2;", Dialect::Sqlite);
        assert_eq!(l.statements.len(), 2);
        let l = lex("select 'a\\';b'; select 2", Dialect::Mysql);
        assert_eq!(l.statements.len(), 2, "mysql escapes inside strings");
        let l = lex("select 1; ;  ; ", Dialect::Postgres);
        assert_eq!(l.statements.len(), 1);
        assert!(lex("select 'open", Dialect::Postgres).unterminated);
        assert!(lex("select $$ open", Dialect::Postgres).unterminated);
    }

    #[test]
    fn client_commands_are_refused() {
        for (text, d) in [
            ("\\! id", Dialect::Postgres),
            ("select 1 \\g /tmp/x", Dialect::Postgres),
            ("select 1;\n\\o /tmp/out", Dialect::Postgres),
            ("\\! id", Dialect::Mysql),
            ("system id", Dialect::Mysql),
            ("select 1;\n  SOURCE /etc/x.sql", Dialect::Mysql),
            ("delimiter //", Dialect::Mysql),
            (".shell id", Dialect::Sqlite),
            ("select 1;\n  .system id", Dialect::Sqlite),
            (".output /tmp/x", Dialect::Sqlite),
        ] {
            assert!(lex(text, d).meta.is_some(), "{text}");
        }
        // Inside literals, comments, dollar quotes: data, not commands.
        for (text, d) in [
            ("select '\\! id'", Dialect::Postgres),
            ("select E'a\\'b'", Dialect::Postgres),
            ("select $$ \\! id $$", Dialect::Postgres),
            ("-- \\! id\nselect 1", Dialect::Postgres),
            ("select '\\\\'", Dialect::Mysql),
            ("select \"\\\\\"", Dialect::Mysql),
            ("select id,\n  status from t", Dialect::Mysql),
            ("select '.shell'", Dialect::Sqlite),
            ("select '\\'", Dialect::Sqlite),
        ] {
            assert!(lex(text, d).meta.is_none(), "{text}");
        }
        // A standard string ends at the quote: what follows is outside.
        assert!(
            lex("select 'a\\'; \\! id --'", Dialect::Postgres)
                .meta
                .is_some()
        );
    }

    #[test]
    fn reads_and_writes() {
        use StatementKind::*;
        assert_eq!(
            kinds(
                "SELECT * FROM t WHERE s = 'update'; with x as (select 1) select * from x; show tables; explain select 1",
                Dialect::Postgres
            ),
            vec![Read, Read, Read, Read]
        );
        assert_eq!(
            kinds(
                "update t set a=1; with d as (delete from t returning *) select * from d; select * into n from t; \
                 select nextval('s'); explain analyze delete from t; select * from t for update; set x = 1; copy (select 1) to program 'id'; (select 1)",
                Dialect::Postgres
            ),
            vec![Write, Write, Write, Write, Write, Write, Write, Write, Read]
        );
        assert_eq!(
            kinds(
                "select * from t into outfile '/tmp/x'; /*! drop table t */ select 1",
                Dialect::Mysql
            ),
            vec![Write, Write]
        );
        assert_eq!(
            kinds(
                "select writefile('/tmp/x', 'y'); pragma table_info('t'); attach '/tmp/a' as a",
                Dialect::Sqlite
            ),
            vec![Write, Read, Write]
        );
        // Quoted identifiers are names, not keywords.
        assert_eq!(
            kinds("select \"update\" from \"delete\"", Dialect::Postgres),
            vec![Read]
        );
    }

    #[test]
    fn danger_and_summary() {
        let st = |s: &str| lex(s, Dialect::Postgres).statements.remove(0);
        assert_eq!(
            danger(&st("delete from t where id = 1")),
            Danger::Destructive
        );
        assert_eq!(danger(&st("drop table t")), Danger::Destructive);
        assert_eq!(danger(&st("update t set a = 1")), Danger::Destructive);
        assert_eq!(
            danger(&st("update t set a = 1 where id = 2")),
            Danger::Caution
        );
        assert_eq!(danger(&st("insert into t values (1)")), Danger::Caution);
        assert_eq!(
            summary(&st("update public.users set a='x'")),
            "UPDATE public.users set"
        );
        assert_eq!(
            summary(&st("DELETE FROM \"Sessions\" WHERE 1")),
            "DELETE from Sessions where"
        );
        assert_eq!(
            summary(&st("insert into t values ('secret')")),
            "INSERT into t values"
        );
    }

    #[test]
    fn secrets_are_masked() {
        assert_eq!(
            mask_secrets("ALTER USER bob WITH PASSWORD 'hunter2'", Dialect::Postgres),
            "ALTER USER bob WITH PASSWORD '***'"
        );
        assert_eq!(
            mask_secrets(
                "create user 'a'@'%' identified by 's3cret'; select 'keep'",
                Dialect::Mysql
            ),
            "create user '***'@'***' identified by '***';\nselect 'keep'"
        );
        assert_eq!(mask_secrets("select 'x'", Dialect::Sqlite), "select 'x'");
    }

    #[test]
    fn quoting() {
        assert_eq!(quote_ident("we\"ird", Dialect::Postgres), "\"we\"\"ird\"");
        assert_eq!(quote_ident("we`ird", Dialect::Mysql), "`we``ird`");
        assert_eq!(quote_literal("it's"), "'it''s'");
    }
}
