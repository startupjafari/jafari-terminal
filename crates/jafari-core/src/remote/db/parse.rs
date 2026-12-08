//! Parsers of the database clients' machine-shaped output (see
//! [`super::scripts`] for how it is produced). Every parser is total: odd,
//! truncated or empty input gives a partial result, never a panic.

use serde::Serialize;
use ts_rs::TS;

use super::scripts::{END_MARK, NUL_MARK, RS, US};
use super::sql::StatementKind;

/// A table of values: `None` is SQL NULL.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbResultSet {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    /// Rows the server returned (may be more than `rows` holds).
    pub row_count: u32,
    /// Rows were dropped: over the row cap or the output limit.
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DbStatementStatus {
    Ok,
    Failed,
    /// Not run: an earlier statement failed.
    Skipped,
}

/// What one statement of a run did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DbStatementResult {
    /// The statement (secrets masked, cut to a few hundred characters).
    pub text: String,
    pub kind: StatementKind,
    pub status: DbStatementStatus,
    /// Its rows, for a statement that returns some.
    pub result: Option<DbResultSet>,
    /// Rows changed, when the server says.
    #[ts(type = "number | null")]
    pub affected: Option<i64>,
    /// Plain reply text (Redis), when there is no table.
    pub output: Option<String>,
    pub error: Option<String>,
}

/// Results of one statement as the parser saw them (no text/kind yet).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Raw {
    pub result: Option<DbResultSet>,
    pub affected: Option<i64>,
    /// The statement failed (postgres SQLSTATE other than `00000`; mysql:
    /// a result set cut off without its end marker).
    pub failed: bool,
}

fn cell(v: &str) -> Option<String> {
    if v == NUL_MARK {
        None
    } else {
        Some(v.to_owned())
    }
}

/// Builds a result set from records, keeping at most `max_rows`.
fn table<'a>(header: &str, rows: impl Iterator<Item = &'a str>, max_rows: usize) -> DbResultSet {
    let columns: Vec<String> = if header.is_empty() {
        Vec::new()
    } else {
        header.split(US).map(str::to_owned).collect()
    };
    let mut out = DbResultSet {
        columns,
        ..DbResultSet::default()
    };
    for r in rows {
        out.row_count = out.row_count.saturating_add(1);
        if out.rows.len() < max_rows {
            out.rows.push(r.split(US).map(cell).collect());
        } else {
            out.truncated = true;
        }
    }
    out
}

// ---- postgres (psql -A -F US -R RS, `\echo @@jt:end :ROW_COUNT :SQLSTATE`) ----

/// Splits psql output at the end markers: the result text before each and
/// the marker's row count / SQLSTATE. The text after the last marker is
/// returned as the tail (a statement that did not finish).
pub fn psql(out: &str, max_rows: usize) -> (Vec<Raw>, String) {
    let mut raws = Vec::new();
    let mut rest = out;
    loop {
        let at = if rest.starts_with(END_MARK) {
            Some(0)
        } else {
            rest.find(&format!("\n{END_MARK}")).map(|p| p + 1)
        };
        let Some(at) = at else { break };
        let body = &rest[..at];
        let after = &rest[at + END_MARK.len()..];
        let (line, next) = after.split_once('\n').unwrap_or((after, ""));
        let mut it = line.split_whitespace();
        let rows: Option<i64> = it.next().and_then(|n| n.parse().ok());
        let state = it.next().unwrap_or("00000");
        let failed = state != "00000";
        let result = psql_table(body, max_rows);
        raws.push(Raw {
            affected: if result.is_some() { None } else { rows },
            result,
            failed,
        });
        rest = next;
    }
    (raws, rest.to_owned())
}

fn psql_table(body: &str, max_rows: usize) -> Option<DbResultSet> {
    let body = body.strip_suffix('\n').unwrap_or(body);
    if body.is_empty() {
        return None;
    }
    let mut recs = body.split(RS);
    let header = recs.next().unwrap_or("");
    Some(table(header, recs, max_rows))
}

/// psql's error messages, one per failed statement (`ERROR:` starts one;
/// `LINE`, `DETAIL`, `HINT` lines and the caret belong to it).
pub fn psql_errors(stderr: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in stderr.lines() {
        let l = line.trim_start();
        let starts = ["ERROR:", "FATAL:", "PANIC:", "psql:"]
            .iter()
            .any(|p| l.starts_with(p));
        if starts {
            let l = l.strip_prefix("psql:<stdin>:").map_or(l, |r| {
                // "psql:<stdin>:3: ERROR:  …": drop the position prefix.
                r.split_once(": ").map_or(r, |(_, m)| m)
            });
            out.push(l.to_owned());
        } else if let Some(last) = out.last_mut() {
            if !line.trim().is_empty() && last.len() < 4000 {
                last.push('\n');
                last.push_str(line);
            }
        } else if !line.trim().is_empty() && !l.starts_with("WARNING:") && !l.starts_with("NOTICE:")
        {
            out.push(line.to_owned());
        }
    }
    out
}

// ---- sqlite (sqlite3 -header -separator US -newline RS -nullvalue SUB) ----

/// sqlite prints every record (header included) followed by RS; a
/// statement that returns no rows prints nothing, not even its header.
pub fn sqlite(out: &str, max_rows: usize) -> (Vec<Raw>, String) {
    let mut raws = Vec::new();
    let mut recs: Vec<&str> = out.split(RS).collect();
    // The text after the last RS is not a finished record.
    let tail = recs.pop().unwrap_or("").to_owned();
    let mut buf: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < recs.len() {
        if recs[i] == END_MARK && i + 1 < recs.len() {
            let changes: Option<i64> = recs[i + 1].trim().parse().ok();
            let result = if buf.is_empty() {
                None
            } else {
                let header = buf[0];
                Some(table(header, buf[1..].iter().copied(), max_rows))
            };
            raws.push(Raw {
                affected: if result.is_some() { None } else { changes },
                result,
                failed: false,
            });
            buf.clear();
            i += 2;
            continue;
        }
        buf.push(recs[i]);
        i += 1;
    }
    let mut tail_text = buf.join(&RS.to_string());
    tail_text.push_str(&tail);
    (raws, tail_text)
}

// ---- mysql / mariadb (--xml) ---------------------------------------------------------

/// `mysql --xml` output: one `<resultset>` per statement that returns rows
/// (none for writes) and one per end marker (`… AS \`@@jt:end\``).
pub fn mysql(out: &str, max_rows: usize) -> (Vec<Raw>, String) {
    let mut raws = Vec::new();
    let mut pending: Option<DbResultSet> = None;
    let mut rest = out;
    while let Some(p) = rest.find("<resultset") {
        let after = &rest[p..];
        let Some(tag_end) = tag_end(after) else { break };
        let open = &after[..tag_end];
        let body_start = tag_end + 1;
        let (body, next) = if open.ends_with('/') {
            ("", &after[body_start..])
        } else if let Some(close) = after[body_start..].find("</resultset>") {
            (
                &after[body_start..body_start + close],
                &after[body_start + close + "</resultset>".len()..],
            )
        } else {
            // Cut short (output limit): keep what parsed so far.
            let rs = xml_rows(&after[body_start..], max_rows);
            if let Some(rs) = rs {
                let mut rs = rs;
                rs.truncated = true;
                pending = Some(rs);
            }
            break;
        };
        let rs = xml_rows(body, max_rows).unwrap_or_default();
        if rs.columns.len() == 1 && rs.columns[0] == END_MARK {
            let n: Option<i64> = rs
                .rows
                .first()
                .and_then(|r| r.first().cloned().flatten())
                .and_then(|v| v.trim().parse().ok());
            let result = pending.take();
            raws.push(Raw {
                affected: if result.is_some() {
                    None
                } else {
                    n.filter(|n| *n >= 0)
                },
                result,
                failed: false,
            });
        } else {
            pending = Some(rs);
        }
        rest = next;
    }
    let tail = if pending.is_some() { "pending" } else { "" };
    if let Some(rs) = pending {
        raws.push(Raw {
            result: Some(rs),
            affected: None,
            failed: true,
        });
    }
    (raws, tail.to_owned())
}

/// Index of the `>` closing the tag that starts `s` (quotes respected).
fn tag_end(s: &str) -> Option<usize> {
    let mut quoted = false;
    for (i, c) in s.char_indices() {
        match c {
            '"' => quoted = !quoted,
            '>' if !quoted => return Some(i),
            _ => {}
        }
    }
    None
}

fn xml_rows(body: &str, max_rows: usize) -> Option<DbResultSet> {
    let mut rs = DbResultSet::default();
    let mut rest = body;
    let mut first = true;
    while let Some(p) = rest.find("<row>") {
        let after = &rest[p + 5..];
        let (row_body, next) = match after.find("</row>") {
            Some(e) => (&after[..e], &after[e + 6..]),
            None => {
                rs.truncated = true;
                break;
            }
        };
        let mut row: Vec<Option<String>> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        let mut f = row_body;
        while let Some(fp) = f.find("<field") {
            let fa = &f[fp..];
            let Some(te) = tag_end(fa) else { break };
            let open = &fa[..te];
            let name = attr(open, "name").map(|n| unescape(&n)).unwrap_or_default();
            if open.ends_with('/') {
                row.push(if open.contains("xsi:nil=\"true\"") {
                    None
                } else {
                    Some(String::new())
                });
                f = &fa[te + 1..];
            } else {
                let content = &fa[te + 1..];
                let Some(ce) = content.find("</field>") else {
                    break;
                };
                row.push(Some(unescape(&content[..ce])));
                f = &content[ce + 8..];
            }
            names.push(name);
        }
        if first {
            rs.columns = names;
            first = false;
        }
        rs.row_count = rs.row_count.saturating_add(1);
        if rs.rows.len() < max_rows {
            rs.rows.push(row);
        } else {
            rs.truncated = true;
        }
        rest = next;
    }
    Some(rs)
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let key = format!(" {name}=\"");
    let p = tag.find(&key)? + key.len();
    let e = tag[p..].find('"')?;
    Some(tag[p..p + e].to_owned())
}

/// XML entities mysql writes (`&lt; &gt; &amp; &quot; &apos; &#NN;`).
pub fn unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(p) = rest.find('&') {
        out.push_str(&rest[..p]);
        let r = &rest[p..];
        let Some(e) = r[..r.len().min(12)].find(';') else {
            out.push('&');
            rest = &r[1..];
            continue;
        };
        let ent = &r[1..e];
        let ch = match ent {
            "lt" => Some('<'),
            "gt" => Some('>'),
            "amp" => Some('&'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => ent
                .strip_prefix("#x")
                .and_then(|h| u32::from_str_radix(h, 16).ok())
                .or_else(|| ent.strip_prefix('#').and_then(|d| d.parse().ok()))
                .and_then(char::from_u32),
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &r[e + 1..];
            }
            None => {
                out.push('&');
                rest = &r[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// mysql/mariadb errors: `ERROR 1054 (42S22) at line 3: …`, one per line
/// (mariadb also echoes the statement between dashed lines: dropped).
pub fn mysql_errors(stderr: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in stderr.lines() {
        let l = line.trim();
        if l.starts_with("ERROR") {
            // "ERROR 1054 (42S22) at line 13: Unknown …" → "ERROR 1054 (42S22): Unknown …"
            let msg = match (l.find(" at line "), l.find(": ")) {
                (Some(a), Some(c)) if a < c => format!("{}{}", &l[..a], &l[c..]),
                _ => l.to_owned(),
            };
            out.push(msg);
        }
    }
    if out.is_empty() {
        let s = stderr
            .lines()
            .filter(|l| {
                let t = l.trim();
                !t.is_empty() && !t.starts_with("-----") && !t.contains("Using a password")
            })
            .take(12)
            .collect::<Vec<_>>()
            .join("\n");
        if !s.is_empty() {
            out.push(s);
        }
    }
    out
}

// ---- redis (redis-cli per command, `@@jt:end` after each) -------------------------------

/// One reply text per command.
pub fn redis_replies(out: &str) -> (Vec<String>, String) {
    let mut replies = Vec::new();
    let mut rest = out;
    loop {
        let at = if rest.starts_with(END_MARK) {
            Some(0)
        } else {
            rest.find(&format!("\n{END_MARK}")).map(|p| p + 1)
        };
        let Some(at) = at else { break };
        replies.push(rest[..at].trim_end_matches('\n').to_owned());
        rest = rest[at + END_MARK.len()..]
            .split_once('\n')
            .map_or("", |(_, n)| n);
    }
    (replies, rest.to_owned())
}

/// A reply that is an error (`(error) ERR …`, a connection failure).
pub fn redis_error(reply: &str) -> Option<String> {
    let first = reply.lines().next().unwrap_or("").trim();
    let err = first.starts_with("(error)")
        || first.starts_with("ERR ")
        || first.starts_with("WRONGTYPE")
        || first.starts_with("NOAUTH")
        || first.starts_with("NOPERM")
        || first.starts_with("Could not connect")
        || first.starts_with("AUTH failed")
        || first.starts_with("Error:");
    err.then(|| reply.trim().to_owned())
}

/// `CLIENT LIST`: one client per line, `key=value` pairs.
pub fn redis_clients(text: &str, max_rows: usize) -> DbResultSet {
    const COLS: &[&str] = &[
        "id", "addr", "name", "user", "db", "age", "idle", "flags", "cmd", "qbuf", "omem",
    ];
    let mut rs = DbResultSet {
        columns: COLS.iter().map(|c| (*c).to_owned()).collect(),
        ..DbResultSet::default()
    };
    for line in text.lines().filter(|l| l.contains("id=")) {
        let kv: std::collections::HashMap<&str, &str> = line
            .split_whitespace()
            .filter_map(|p| p.split_once('='))
            .collect();
        rs.row_count += 1;
        if rs.rows.len() < max_rows {
            rs.rows.push(
                COLS.iter()
                    .map(|c| kv.get(c).map(|v| (*v).to_owned()))
                    .collect(),
            );
        } else {
            rs.truncated = true;
        }
    }
    rs
}

/// `INFO`: `# Section` headers and `key:value` lines → section/key/value rows.
pub fn redis_info(text: &str) -> DbResultSet {
    let mut rs = DbResultSet {
        columns: vec!["section".into(), "key".into(), "value".into()],
        ..DbResultSet::default()
    };
    let mut section = String::new();
    for line in text.lines() {
        let l = line.trim_end_matches('\r').trim();
        if let Some(s) = l.strip_prefix('#') {
            section = s.trim().to_owned();
        } else if let Some((k, v)) = l.split_once(':') {
            rs.rows.push(vec![
                Some(section.clone()),
                Some(k.to_owned()),
                Some(v.to_owned()),
            ]);
        }
    }
    rs.row_count = u32::try_from(rs.rows.len()).unwrap_or(u32::MAX);
    rs
}

// ---- mongo (mongosh printing `@@jt:json <EJSON>` lines) -------------------------------

pub const JSON_MARK: &str = "@@jt:json ";

pub fn mongo_values(out: &str) -> Vec<serde_json::Value> {
    out.lines()
        .filter_map(|l| l.strip_prefix(JSON_MARK))
        .filter_map(|j| serde_json::from_str(j).ok())
        .collect()
}

/// Documents → a table: top-level fields in order of first appearance
/// (at most 200 columns), strings as they are, everything else as JSON.
pub fn documents(docs: &[serde_json::Value], max_rows: usize) -> DbResultSet {
    let mut columns: Vec<String> = Vec::new();
    for d in docs.iter().take(max_rows) {
        if let Some(o) = d.as_object() {
            for k in o.keys() {
                if columns.len() < 200 && !columns.iter().any(|c| c == k) {
                    columns.push(k.clone());
                }
            }
        }
    }
    let mut rs = DbResultSet {
        columns,
        ..DbResultSet::default()
    };
    for d in docs {
        rs.row_count = rs.row_count.saturating_add(1);
        if rs.rows.len() >= max_rows {
            rs.truncated = true;
            continue;
        }
        let row = rs
            .columns
            .iter()
            .map(|c| match d.get(c) {
                None => Some(String::new()),
                Some(serde_json::Value::Null) => None,
                Some(serde_json::Value::String(s)) => Some(s.clone()),
                Some(v) => Some(v.to_string()),
            })
            .collect();
        rs.rows.push(row);
    }
    rs
}

/// A JSON object flattened to `key / value` rows (`a.b.c`), for status
/// documents. Arrays and deep levels stay JSON.
pub fn flatten(v: &serde_json::Value) -> DbResultSet {
    fn walk(prefix: &str, v: &serde_json::Value, depth: u32, out: &mut Vec<Vec<Option<String>>>) {
        match v {
            serde_json::Value::Object(o) if depth < 3 => {
                for (k, x) in o {
                    let key = if prefix.is_empty() {
                        k.clone()
                    } else {
                        format!("{prefix}.{k}")
                    };
                    walk(&key, x, depth + 1, out);
                }
            }
            serde_json::Value::String(s) => {
                out.push(vec![Some(prefix.to_owned()), Some(s.clone())])
            }
            serde_json::Value::Null => out.push(vec![Some(prefix.to_owned()), None]),
            other => out.push(vec![Some(prefix.to_owned()), Some(other.to_string())]),
        }
    }
    let mut rows = Vec::new();
    walk("", v, 0, &mut rows);
    rows.truncate(2000);
    DbResultSet {
        columns: vec!["key".into(), "value".into()],
        row_count: u32::try_from(rows.len()).unwrap_or(u32::MAX),
        rows,
        truncated: false,
    }
}
