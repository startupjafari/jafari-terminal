//! Log Viewer (ТЗ §12): sources (systemd journal, files under `/var/log`,
//! Docker containers and Compose projects), the commands that stream them
//! and the line parser shared by every stream ([`parse_line`]).
//!
//! Server-side filters where the tool has them (journald and Docker take
//! `--since`/`--until`, journald `-u`/`-p`); everything else — search,
//! regular expressions, levels, the time range of a plain file — is the
//! UI's, over the bounded buffer it keeps.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::RunOptions;
use super::docker;
use super::ops::now_ms;
use super::registry::CommandDef;
use super::shell::{Cmd, Script, check_abs_path, check_name};
use super::stream::StreamRequest;
use super::sudo_choice::SudoChoice;
use crate::flow::FrameSink;
use crate::{Core, CoreError, CoreResult};

// ---- registry --------------------------------------------------------------

/// Journal and `/var/log` discovery.
pub static LOGS_SOURCES: CommandDef = CommandDef::read("logs.sources", "Источники журналов")
    .with_timeout(std::time::Duration::from_secs(20))
    .with_limit(2 * 1024 * 1024);
/// Units that wrote to the journal (for the unit filter).
pub static LOGS_JOURNAL_UNITS: CommandDef =
    CommandDef::read("logs.journal_units", "Службы в журнале systemd")
        .with_timeout(std::time::Duration::from_secs(30))
        .with_limit(1024 * 1024);
/// Streams (`timeout` bounds a read without follow).
pub static LOGS_JOURNAL: CommandDef = CommandDef::read("logs.journal", "Журнал systemd")
    .with_timeout(std::time::Duration::from_secs(120));
pub static LOGS_FILE: CommandDef =
    CommandDef::read("logs.file", "Файл журнала").with_timeout(std::time::Duration::from_secs(120));
// ── s7a: links (pod → Log Viewer) ──
/// A Kubernetes pod's log (`kubectl logs [-f]`).
pub static LOGS_POD: CommandDef = CommandDef::read("logs.pod", "Журнал пода Kubernetes")
    .with_timeout(std::time::Duration::from_secs(120));
// ── end s7a ──

// ---- lines -------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
    Fatal,
}

/// One line of a log, as the UI shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LogLine {
    /// Position in its stream (stable key; gaps mean dropped lines).
    #[ts(type = "number")]
    pub seq: u64,
    /// When it was written (ms since the epoch), if the line says so with
    /// a time zone — never guessed.
    #[ts(type = "number | null")]
    pub ts: Option<i64>,
    pub level: Option<LogLevel>,
    /// Unit, program or Compose service that wrote it.
    pub source: Option<String>,
    pub text: String,
    /// Came on stderr.
    pub err: bool,
    /// Cut at the line limit.
    pub truncated: bool,
}

/// How a source's lines look.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineFormat {
    /// Text; time and level detected when unambiguous.
    Plain,
    /// `docker logs --timestamps`: an RFC 3339 time, a space, the text.
    DockerTimestamps,
    /// `docker compose logs --timestamps --no-color`: `service | time text`.
    ComposeTimestamps,
    /// `journalctl -o json`: one object per line.
    JournalJson,
}

/// Parses one line (without its `\n`).
pub fn parse_line(format: LineFormat, raw: &str, err: bool) -> LogLine {
    let mut line = LogLine {
        seq: 0,
        ts: None,
        level: None,
        source: None,
        text: String::new(),
        err,
        truncated: false,
    };
    match format {
        LineFormat::JournalJson => {
            if let Some(j) = parse_journal(raw) {
                return LogLine { err, ..j };
            }
            line.text = strip_ansi(raw);
        }
        LineFormat::DockerTimestamps => {
            let (ts, rest) = split_timestamp(raw);
            line.ts = ts;
            line.text = strip_ansi(rest);
        }
        LineFormat::ComposeTimestamps => match raw.split_once(" | ") {
            Some((service, rest)) if !service.trim().is_empty() && !service.contains('{') => {
                line.source = Some(service.trim().to_owned());
                let (ts, rest) = split_timestamp(rest);
                line.ts = ts;
                line.text = strip_ansi(rest);
            }
            _ => line.text = strip_ansi(raw),
        },
        LineFormat::Plain => {
            line.text = strip_ansi(raw);
            line.ts = find_timestamp(&line.text);
        }
    }
    line.level = detect_level(&line.text);
    line
}

/// `2026-12-07T10:00:00.123456789Z rest` → (time, rest).
fn split_timestamp(raw: &str) -> (Option<i64>, &str) {
    match raw.split_once(' ') {
        Some((first, rest)) => match parse_rfc3339(first) {
            Some(ts) => (Some(ts), rest),
            None => (None, raw),
        },
        None => (parse_rfc3339(raw), ""),
    }
}

/// journald's JSON export of one entry.
fn parse_journal(raw: &str) -> Option<LogLine> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    let o = v.as_object()?;
    let text = match o.get("MESSAGE") {
        Some(serde_json::Value::String(s)) => s.clone(),
        // Non-UTF-8 messages come as an array of bytes.
        Some(serde_json::Value::Array(bytes)) => {
            let b: Vec<u8> = bytes
                .iter()
                .filter_map(|x| x.as_u64().and_then(|n| u8::try_from(n).ok()))
                .collect();
            String::from_utf8_lossy(&b).into_owned()
        }
        _ => String::new(),
    };
    let field = |k: &str| o.get(k).and_then(|x| x.as_str()).filter(|s| !s.is_empty());
    let ts = field("__REALTIME_TIMESTAMP")
        .and_then(|s| s.parse::<i64>().ok())
        .map(|us| us / 1000);
    let level = field("PRIORITY")
        .and_then(|p| p.parse::<u8>().ok())
        .map(|p| match p {
            0..=2 => LogLevel::Fatal,
            3 => LogLevel::Error,
            4 => LogLevel::Warn,
            5 | 6 => LogLevel::Info,
            _ => LogLevel::Debug,
        });
    let source = field("SYSLOG_IDENTIFIER")
        .or_else(|| field("_SYSTEMD_UNIT"))
        .or_else(|| field("_COMM"))
        .map(|s| match field("_PID") {
            Some(pid) => format!("{s}[{pid}]"),
            None => s.to_owned(),
        });
    let text = strip_ansi(&text);
    let level = level.or_else(|| detect_level(&text));
    Some(LogLine {
        seq: 0,
        ts,
        level,
        source,
        text,
        err: false,
        truncated: false,
    })
}

/// Drops terminal escape sequences (colours) and other control characters
/// except tabs.
pub fn strip_ansi(s: &str) -> String {
    if !s.bytes().any(|b| b < 0x20 && b != b'\t' || b == 0x7f) {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek() {
                Some('[') => {
                    chars.next();
                    // CSI: parameters, then one final byte in @..~.
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    // OSC: up to BEL or ST.
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.peek() == Some(&'\\')) {
                            if c == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {
                    chars.next();
                }
            }
        } else if c == '\t' || !c.is_control() {
            out.push(c);
        }
    }
    out
}

/// [`strip_ansi`] line by line, keeping the line breaks (an action's output).
pub fn strip_ansi_block(s: &str) -> String {
    s.lines().map(strip_ansi).collect::<Vec<_>>().join("\n")
}

/// The level a line states, when it states one unambiguously: structured
/// fields (`"level":"warn"`, `level=error`), bracketed or upper-case tokens
/// (`[ERROR]`, `WARN`), glog prefixes (`E1207 …`). A lower-case word in
/// running text («no error found») is not a level.
pub fn detect_level(text: &str) -> Option<LogLevel> {
    let head: String = text.chars().take(240).collect();
    // Structured: JSON or logfmt.
    let lower = head.to_ascii_lowercase();
    for key in [
        "\"level\":\"",
        "\"level\": \"",
        "\"severity\":\"",
        "\"severity\": \"",
        "\"lvl\":\"",
        "level=",
        "lvl=",
        "severity=",
    ] {
        if let Some(i) = lower.find(key) {
            let rest = &lower[i + key.len()..];
            let word: String = rest
                .trim_start_matches('"')
                .chars()
                .take_while(|c| c.is_ascii_alphabetic())
                .collect();
            if let Some(l) = level_word(&word) {
                return Some(l);
            }
        }
    }
    // glog/klog: `E1207 10:00:00.000000 …`.
    let b = head.as_bytes();
    if b.len() > 6
        && matches!(b[0], b'I' | b'W' | b'E' | b'F')
        && b[1..5].iter().all(u8::is_ascii_digit)
        && b[5] == b' '
    {
        return Some(match b[0] {
            b'I' => LogLevel::Info,
            b'W' => LogLevel::Warn,
            b'E' => LogLevel::Error,
            _ => LogLevel::Fatal,
        });
    }
    // Tokens: upper-case words or any word in brackets.
    let mut best: Option<LogLevel> = None;
    let mut word = String::new();
    let mut bracketed = false;
    let mut prev = ' ';
    for c in head.chars().chain(std::iter::once(' ')) {
        if c.is_ascii_alphabetic() {
            if word.is_empty() {
                bracketed = matches!(prev, '[' | '<' | '(');
            }
            word.push(c);
        } else {
            if !word.is_empty() {
                let closed = matches!(c, ']' | '>' | ')' | ':');
                let upper = word.len() >= 3 && word.chars().all(|c| c.is_ascii_uppercase());
                if (upper || (bracketed && closed))
                    && let Some(l) = level_word(&word.to_ascii_lowercase())
                {
                    // The first stated level wins.
                    best = Some(l);
                    break;
                }
                word.clear();
            }
            prev = c;
        }
    }
    best
}

fn level_word(w: &str) -> Option<LogLevel> {
    Some(match w {
        "trace" | "trc" => LogLevel::Trace,
        "debug" | "dbg" => LogLevel::Debug,
        "info" | "inf" | "notice" | "log" => LogLevel::Info,
        "warn" | "warning" | "wrn" => LogLevel::Warn,
        "error" | "err" | "eror" => LogLevel::Error,
        "fatal" | "crit" | "critical" | "panic" | "emerg" | "emergency" | "alert" | "severe" => {
            LogLevel::Fatal
        }
        _ => return None,
    })
}

/// Days since 1970-01-01 of a civil date (proleptic Gregorian).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn num(b: &[u8]) -> Option<i64> {
    if b.is_empty() || !b.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(b).ok()?.parse().ok()
}

/// `YYYY-MM-DD[T ]HH:MM:SS[.frac](Z|±HH[:]MM)` → ms since the epoch. A time
/// without a zone is refused (the server's zone is not known here).
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b' ') {
        return None;
    }
    let (y, mo, d) = (num(&b[0..4])?, num(&b[5..7])?, num(&b[8..10])?);
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (h, mi, se) = (num(&b[11..13])?, num(&b[14..16])?, num(&b[17..19])?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    let mut i = 19;
    let mut ms = 0;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let frac = &b[start..i];
        let mut v = 0;
        for k in 0..3 {
            v = v * 10 + frac.get(k).map_or(0, |c| i64::from(c - b'0'));
        }
        ms = v;
    }
    let offset_min = match b.get(i)? {
        b'Z' | b'z' => 0,
        sign @ (b'+' | b'-') => {
            let rest = &b[i + 1..];
            let (oh, om) = if rest.len() >= 5 && rest[2] == b':' {
                (num(&rest[0..2])?, num(&rest[3..5])?)
            } else if rest.len() >= 4 {
                (num(&rest[0..2])?, num(&rest[2..4])?)
            } else {
                (num(rest.get(0..2)?)?, 0)
            };
            let m = oh * 60 + om;
            if *sign == b'-' { -m } else { m }
        }
        _ => return None,
    };
    let days = days_from_civil(y, mo, d);
    let secs = days * 86_400 + h * 3600 + mi * 60 + se - offset_min * 60;
    Some(secs * 1000 + ms)
}

/// `07/Dec/2026:10:00:00 +0000` (nginx, Apache) → ms since the epoch.
fn parse_clf(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 26 || b[2] != b'/' || b[6] != b'/' || b[11] != b':' || b[20] != b' ' {
        return None;
    }
    let d = num(&b[0..2])?;
    let mo = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .iter()
    .position(|m| m.as_bytes() == &b[3..6])? as i64
        + 1;
    let y = num(&b[7..11])?;
    let (h, mi, se) = (num(&b[12..14])?, num(&b[15..17])?, num(&b[18..20])?);
    let sign = match b[21] {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let off = sign * (num(&b[22..24])? * 60 + num(&b[24..26])?);
    let secs = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + se - off * 60;
    Some(secs * 1000)
}

/// A time with a zone near the start of a plain line: RFC 3339 (rsyslog on
/// current distributions, most applications) or the common log format.
pub fn find_timestamp(text: &str) -> Option<i64> {
    let head = &text[..text.len().min(64)];
    if let Some(ts) = head.split(' ').next().and_then(parse_rfc3339) {
        return Some(ts);
    }
    // `2026-12-07 10:00:00.123+0500 …`: date and time as two words.
    if let Some((a, rest)) = head.split_once(' ')
        && a.len() == 10
        && let Some(b) = rest.split(' ').next()
        && let Some(ts) = parse_rfc3339(&format!("{a}T{b}"))
    {
        return Some(ts);
    }
    if let Some(i) = head.find('[')
        && let Some(ts) = text.get(i + 1..).and_then(parse_clf)
    {
        return Some(ts);
    }
    // `[2026-12-07T10:00:00Z] …`
    head.strip_prefix('[')
        .and_then(|r| r.split([']', ' ']).next())
        .and_then(parse_rfc3339)
}

// ---- sources -----------------------------------------------------------------

/// Where a time bound points.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum TimeSpec {
    /// That many minutes before now.
    Ago { minutes: u32 },
    /// `YYYY-MM-DD[ HH:MM[:SS]]`, the server's local time.
    At { value: String },
}

impl TimeSpec {
    fn check(&self) -> CoreResult<()> {
        match self {
            Self::Ago { minutes } if *minutes == 0 || *minutes > 60 * 24 * 366 => {
                Err(CoreError::invalid("since", "out of range"))
            }
            Self::Ago { .. } => Ok(()),
            Self::At { value } => {
                let b = value.as_bytes();
                let shape = |pat: &str| {
                    pat.len() == b.len()
                        && pat.bytes().zip(b).all(|(p, c)| match p {
                            b'9' => c.is_ascii_digit(),
                            b'T' => *c == b' ' || *c == b'T',
                            p => p == *c,
                        })
                };
                if shape("9999-99-99") || shape("9999-99-99T99:99") || shape("9999-99-99T99:99:99")
                {
                    Ok(())
                } else {
                    Err(CoreError::invalid(
                        "since",
                        "expected YYYY-MM-DD HH:MM[:SS]",
                    ))
                }
            }
        }
    }

    /// journalctl's form: `-15min` or `2026-12-07 10:00:00`.
    fn journal(&self) -> String {
        match self {
            Self::Ago { minutes } => format!("-{minutes}min"),
            Self::At { value } => value.replace('T', " "),
        }
    }

    /// Docker's form: `15m` or `2026-12-07T10:00:00`.
    pub(crate) fn docker(&self) -> String {
        match self {
            Self::Ago { minutes } => format!("{minutes}m"),
            Self::At { value } if value.len() == 10 => format!("{value}T00:00:00"),
            Self::At { value } => value.replace(' ', "T"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum LogSource {
    /// The systemd journal, optionally one unit and the given priority or
    /// more severe (0 emerg … 7 debug).
    Journal {
        unit: Option<String>,
        priority: Option<u8>,
    },
    /// A file on the server (followed by name: rotation is handled).
    File { path: String },
    /// A container's output.
    Container { id: String },
    /// Every service of a Compose project, interleaved.
    Compose { project: String },
    // ── s7a: links (pod → Log Viewer, ADR-0030) ──
    /// A Kubernetes pod (one container of it, or kubectl's default one).
    Pod {
        #[serde(default)]
        #[ts(optional)]
        context: Option<String>,
        namespace: String,
        pod: String,
        #[serde(default)]
        #[ts(optional)]
        container: Option<String>,
    },
    // ── end s7a ──
}

/// What to stream and how much history first.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LogQuery {
    pub source: LogSource,
    /// Lines of history before following (at most [`MAX_TAIL`]).
    pub tail: u32,
    pub follow: bool,
    pub since: Option<TimeSpec>,
    pub until: Option<TimeSpec>,
    #[serde(default)]
    #[ts(optional)]
    pub sudo: Option<SudoChoice>,
}

pub const MAX_TAIL: u32 = 100_000;

/// Compressed rotations are read whole, never followed.
fn decompressor(path: &str) -> Option<&'static str> {
    let p = path.to_ascii_lowercase();
    [
        (".gz", "gzip"),
        (".bz2", "bzip2"),
        (".xz", "xz"),
        (".zst", "zstd"),
    ]
    .into_iter()
    .find(|(ext, _)| p.ends_with(ext))
    .map(|(_, tool)| tool)
}

/// Binary logs (`last`, `lastb`, journal files): not text.
fn is_binary_log(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let base = name.split('.').next().unwrap_or(name);
    matches!(base, "wtmp" | "btmp" | "lastlog" | "faillog" | "utmp")
        || name.ends_with(".journal")
        || name.ends_with(".journal~")
}

/// Builds the stream for `q` (validated).
pub fn stream_request(q: LogQuery) -> CoreResult<StreamRequest> {
    if q.tail > MAX_TAIL {
        return Err(CoreError::invalid("tail", "too many lines"));
    }
    if let Some(s) = &q.since {
        s.check()?;
    }
    if let Some(u) = &q.until {
        u.check()?;
    }
    let tail = q.tail.to_string();
    let sudo = q.sudo.unwrap_or_default().into_sudo();
    let (def, script, format, follow) = match q.source {
        LogSource::Journal { unit, priority } => {
            let mut c = Cmd::new("exec")
                .flag("journalctl")
                .flag("--no-pager")
                .flag("-o")
                .flag("json")
                .flag("$F")
                .flag("-n")
                .arg(&tail)?;
            if q.follow {
                c = c.flag("-f");
            }
            if let Some(u) = unit.filter(|u| !u.is_empty()) {
                check_name("unit", &u)?;
                c = c.flag("-u").arg(u)?;
            }
            if let Some(p) = priority {
                if p > 7 {
                    return Err(CoreError::invalid("priority", "0..7"));
                }
                c = c.flag("-p").arg(p.to_string())?;
            }
            if let Some(s) = &q.since {
                c = c.flag("--since").arg(s.journal())?;
            }
            if let Some(u) = &q.until {
                c = c.flag("--until").arg(u.journal())?;
            }
            // Fewer fields when journalctl can (systemd ≥ 236): a JSON
            // entry otherwise carries ~25 of them.
            let script = Script::new()
                .raw(
                    "F=; journalctl --output-fields=MESSAGE -n 0 >/dev/null 2>&1 && \
F=--output-fields=MESSAGE,PRIORITY,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT,_PID,_COMM;",
                )
                .cmd(c);
            (&LOGS_JOURNAL, script, LineFormat::JournalJson, q.follow)
        }
        LogSource::File { path } => {
            check_abs_path("path", &path)?;
            if is_binary_log(&path) {
                return Err(CoreError::invalid("path", "a binary log, not text"));
            }
            let script = match decompressor(&path) {
                Some(tool) => {
                    let unpack = match tool {
                        "gzip" => Cmd::new("gzip"),
                        "bzip2" => Cmd::new("bzip2"),
                        "xz" => Cmd::new("xz"),
                        _ => Cmd::new("zstd"),
                    }
                    .flag("-dc")
                    .operand(&path)?;
                    Script::new()
                        .cmd(unpack)
                        .raw("|")
                        .cmd(Cmd::new("tail").flag("-n").arg(&tail)?)
                }
                None => {
                    let mut c = Cmd::new("exec").flag("tail").flag("-n").arg(&tail)?;
                    if q.follow {
                        // By name: a rotated file is reopened.
                        c = c.flag("-F");
                    }
                    Script::new().cmd(c.operand(&path)?)
                }
            };
            let follow = q.follow && decompressor(&path).is_none();
            (&LOGS_FILE, script, LineFormat::Plain, follow)
        }
        LogSource::Container { id } => {
            let script = docker::container_logs_script(
                &id,
                &tail,
                q.follow,
                q.since.as_ref(),
                q.until.as_ref(),
            )?;
            (
                &docker::DOCKER_LOGS,
                script,
                LineFormat::DockerTimestamps,
                q.follow,
            )
        }
        LogSource::Compose { project } => {
            let script = docker::compose_logs_script(
                &project,
                &tail,
                q.follow,
                q.since.as_ref(),
                q.until.as_ref(),
            )?;
            (
                &docker::DOCKER_COMPOSE_LOGS,
                script,
                LineFormat::ComposeTimestamps,
                q.follow,
            )
        }
        // ── s7a: links (pod → Log Viewer) ──
        LogSource::Pod {
            context,
            namespace,
            pod,
            container,
        } => {
            let target = super::k8s::PodLogTarget {
                context: context.as_deref(),
                namespace: &namespace,
                pod: &pod,
                container: container.as_deref(),
            };
            let script = super::k8s::pod_logs_stream_script(
                &target,
                q.tail,
                q.follow,
                q.since.as_ref(),
                q.until.as_ref(),
            )?;
            (&LOGS_POD, script, LineFormat::DockerTimestamps, q.follow)
        } // ── end s7a ──
    };
    Ok(StreamRequest {
        def,
        script,
        sudo,
        format,
        follow,
    })
}

/// A file under `/var/log`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LogFile {
    pub path: String,
    #[ts(type = "number | null")]
    pub size: Option<u64>,
    /// Modified, ms since the epoch.
    #[ts(type = "number | null")]
    pub modified: Option<i64>,
    /// The login user can read it (otherwise: sudo).
    pub readable: bool,
    /// A compressed rotation (read whole, not followed).
    pub compressed: bool,
    /// Not text (wtmp, journal files).
    pub binary: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum JournalAccess {
    /// No journalctl.
    None,
    /// Only the login user's own entries (not root, not in a journal group).
    Own,
    /// The whole system journal.
    Full,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LogSources {
    pub journal: JournalAccess,
    /// `journalctl --disk-usage`, as printed.
    pub journal_usage: Option<String>,
    pub files: Vec<LogFile>,
    /// The listing stopped at [`MAX_FILES`].
    pub files_truncated: bool,
    #[ts(type = "number")]
    pub collected_at: i64,
}

pub const MAX_FILES: usize = 3000;

/// The discovery script: read-only, constant text.
pub fn sources_script() -> Script {
    Script::new()
        .raw("echo @journal; if command -v journalctl >/dev/null 2>&1; then echo yes; \
journalctl --disk-usage 2>/dev/null | head -n 1; fi;")
        .raw("echo @id; id -u 2>/dev/null; id -Gn 2>/dev/null;")
        .raw("echo @files; find /var/log -maxdepth 4 -type f 2>/dev/null | head -n 3001 | \
while IFS= read -r f; do if [ -r \"$f\" ]; then r=r; else r=-; fi; printf '%s %s\\n' \"$r\" \"$f\"; done;")
        .raw("echo @stat; find /var/log -maxdepth 4 -type f -exec stat -c '%s %Y %n' {} + 2>/dev/null | head -n 3001;")
        .raw("echo @end")
}

pub fn parse_sources(out: &str, collected_at: i64) -> LogSources {
    let mut section = "";
    let mut journal_tool = false;
    let mut journal_usage = None;
    let mut ids: Vec<&str> = Vec::new();
    let mut files: Vec<LogFile> = Vec::new();
    let mut stats: std::collections::HashMap<&str, (Option<u64>, Option<i64>)> =
        std::collections::HashMap::new();
    // Output cut at the command's limit: its last, unfinished line is not
    // a path.
    let out = match out.rfind('\n') {
        Some(i) if !out.ends_with('\n') => &out[..=i],
        _ => out,
    };
    for line in out.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(s) = line.strip_prefix('@')
            && matches!(s, "journal" | "id" | "files" | "stat" | "end")
        {
            section = s;
            continue;
        }
        match section {
            "journal" if line == "yes" => journal_tool = true,
            "journal" if !line.trim().is_empty() => journal_usage = Some(line.trim().to_owned()),
            "id" => ids.push(line),
            "files" => {
                let Some((flag, path)) = line.split_once(' ') else {
                    continue;
                };
                if !path.starts_with('/') {
                    continue;
                }
                files.push(LogFile {
                    path: path.to_owned(),
                    size: None,
                    modified: None,
                    readable: flag == "r",
                    compressed: decompressor(path).is_some(),
                    binary: is_binary_log(path),
                });
            }
            "stat" => {
                let mut it = line.splitn(3, ' ');
                if let (Some(size), Some(mtime), Some(path)) = (it.next(), it.next(), it.next()) {
                    stats.insert(
                        path,
                        (
                            size.parse().ok(),
                            mtime.parse::<i64>().ok().map(|s| s * 1000),
                        ),
                    );
                }
            }
            _ => {}
        }
    }
    let files_truncated = files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    for f in &mut files {
        if let Some((size, modified)) = stats.get(f.path.as_str()) {
            f.size = *size;
            f.modified = *modified;
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let uid = ids.first().map(|s| s.trim());
    let groups: Vec<&str> = ids
        .get(1)
        .map(|g| g.split_whitespace().collect())
        .unwrap_or_default();
    let journal = if !journal_tool {
        JournalAccess::None
    } else if uid == Some("0")
        || groups
            .iter()
            .any(|g| matches!(*g, "systemd-journal" | "adm" | "wheel" | "root"))
    {
        JournalAccess::Full
    } else {
        JournalAccess::Own
    };
    LogSources {
        journal,
        journal_usage,
        files,
        files_truncated,
        collected_at,
    }
}

/// `journalctl -F _SYSTEMD_UNIT`: units with entries, sorted.
pub fn parse_units(out: &str) -> Vec<String> {
    let mut units: Vec<String> = out
        .lines()
        .map(str::trim)
        .filter(|u| check_name("unit", u).is_ok())
        .map(str::to_owned)
        .collect();
    units.sort();
    units.dedup();
    units
}

/// Biggest export accepted (the UI's buffer is smaller).
pub const MAX_EXPORT_BYTES: usize = 256 * 1024 * 1024;

// ── st3a: Log Viewer — Core API ──
impl Core {
    /// What can be read on the server (ТЗ §12 «Источники»).
    pub async fn log_sources(&self, session_id: &str) -> CoreResult<LogSources> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &LOGS_SOURCES,
                sources_script(),
                RunOptions::default(),
            )
            .await?;
        Ok(parse_sources(&out.stdout, now_ms()))
    }

    /// Units that wrote to the journal.
    pub async fn log_journal_units(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<String>> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &LOGS_JOURNAL_UNITS,
                Script::new().raw("journalctl -F _SYSTEMD_UNIT 2>/dev/null | head -n 5000"),
                RunOptions {
                    sudo: sudo.unwrap_or_default().into_sudo(),
                    ..Default::default()
                },
            )
            .await?;
        Ok(parse_units(&out.stdout))
    }

    /// Starts streaming `query` to `sink`; returns the stream id (for
    /// `stream_ack` and [`Core::log_stream_stop`]). The stream runs until
    /// it ends, is stopped, its consumer goes or the session closes.
    pub async fn log_stream_start(
        self: &Arc<Self>,
        session_id: &str,
        query: LogQuery,
        mut sink: Box<dyn FrameSink>,
    ) -> CoreResult<String> {
        let req = stream_request(query)?;
        // Fail fast when it cannot run at all (not an SSH session).
        self.remote().target(self.sessions(), session_id).await?;
        let ticket = self.remote().streams().open(session_id)?;
        let id = ticket.id.clone();
        let core = self.clone();
        tokio::spawn(async move {
            let outcome = core
                .remote()
                .stream(core.sessions(), core.streams(), ticket, req, sink.as_mut())
                .await;
            tracing::debug!(?outcome.error, lines = outcome.lines, "log stream ended");
        });
        Ok(id)
    }

    /// Stops a stream; `false` when it had already ended.
    pub fn log_stream_stop(&self, stream_id: &str) -> bool {
        self.remote().streams().stop(stream_id)
    }

    /// Saves what the Log Viewer shows to a local file the user picked.
    pub async fn log_export(&self, path: std::path::PathBuf, text: String) -> CoreResult<()> {
        if !path.is_absolute() {
            return Err(CoreError::invalid("path", "must be absolute"));
        }
        if text.len() > MAX_EXPORT_BYTES {
            return Err(CoreError::invalid("text", "too large"));
        }
        tokio::task::spawn_blocking(move || std::fs::write(&path, text.as_bytes()))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .map_err(|e| CoreError::domain("logs.export_failed", e.to_string()))
    }
}
// ── end st3a ──

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc3339_times_parse_with_zones_only() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339("2026-12-07T10:00:00.123456789Z"),
            Some(1_796_637_600_123)
        );
        assert_eq!(
            parse_rfc3339("2026-12-07T15:00:00+05:00"),
            parse_rfc3339("2026-12-07T10:00:00Z")
        );
        assert_eq!(
            parse_rfc3339("2026-12-07 15:00:00.5+0500"),
            Some(1_796_637_600_500)
        );
        assert_eq!(parse_rfc3339("2026-12-07T10:00:00"), None, "no zone");
        assert_eq!(parse_rfc3339("2026-13-07T10:00:00Z"), None);
        assert_eq!(parse_rfc3339("garbage"), None);
        assert_eq!(parse_rfc3339(""), None);
    }

    #[test]
    fn docker_timestamps_are_split_off() {
        let l = parse_line(
            LineFormat::DockerTimestamps,
            "2026-12-07T10:00:00.000000001Z 2026/12/07 10:00:00 [error] 29#29: *1 open() failed",
            false,
        );
        assert_eq!(l.ts, Some(1_796_637_600_000));
        assert!(l.text.starts_with("2026/12/07"));
        assert_eq!(l.level, Some(LogLevel::Error));
        // Without --timestamps (or a broken line): text as is.
        let l = parse_line(LineFormat::DockerTimestamps, "plain text", true);
        assert_eq!(l.ts, None);
        assert_eq!(l.text, "plain text");
        assert!(l.err);
    }

    #[test]
    fn compose_lines_name_their_service() {
        let l = parse_line(
            LineFormat::ComposeTimestamps,
            "web-1  | 2026-12-07T10:00:00.5Z 172.18.0.1 - - \"GET / HTTP/1.1\" 200",
            false,
        );
        assert_eq!(l.source.as_deref(), Some("web-1"));
        assert_eq!(l.ts, Some(1_796_637_600_500));
        assert!(l.text.starts_with("172.18.0.1"));
        let l = parse_line(LineFormat::ComposeTimestamps, "{\"a\": \"x | y\"}", false);
        assert_eq!(l.source, None);
    }

    #[test]
    fn journal_entries_parse_with_priority_and_identifier() {
        let raw = r#"{"__CURSOR":"s=1","__REALTIME_TIMESTAMP":"1796637600123456","PRIORITY":"3","SYSLOG_IDENTIFIER":"sshd","_PID":"812","_SYSTEMD_UNIT":"ssh.service","MESSAGE":"error: kex_exchange_identification: Connection closed by remote host"}"#;
        let l = parse_line(LineFormat::JournalJson, raw, false);
        assert_eq!(l.ts, Some(1_796_637_600_123));
        assert_eq!(l.level, Some(LogLevel::Error));
        assert_eq!(l.source.as_deref(), Some("sshd[812]"));
        assert!(l.text.starts_with("error: kex"));
        // A non-UTF-8 message arrives as bytes; no priority: detected.
        let raw =
            r#"{"__REALTIME_TIMESTAMP":"1000","_COMM":"app","MESSAGE":[87,65,82,78,32,255,33]}"#;
        let l = parse_line(LineFormat::JournalJson, raw, false);
        assert_eq!(l.text, "WARN \u{fffd}!");
        assert_eq!(l.level, Some(LogLevel::Warn));
        assert_eq!(l.source.as_deref(), Some("app"));
        // journalctl's own complaints are not JSON.
        let l = parse_line(
            LineFormat::JournalJson,
            "No journal files were opened due to insufficient permissions.",
            true,
        );
        assert!(l.text.starts_with("No journal"));
        assert!(l.err);
    }

    #[test]
    fn levels_are_detected_only_when_stated() {
        for (line, level) in [
            (
                "2026-12-07T10:00:00Z ERROR [main] connection refused",
                Some(LogLevel::Error),
            ),
            (
                r#"{"time":"…","level":"warn","msg":"slow"}"#,
                Some(LogLevel::Warn),
            ),
            ("ts=2026-12-07 level=debug msg=tick", Some(LogLevel::Debug)),
            (
                "E1207 10:00:00.000000       1 reflector.go:1] failed",
                Some(LogLevel::Error),
            ),
            (
                "2026/12/07 10:00:00 [crit] 1#1: bind() failed",
                Some(LogLevel::Fatal),
            ),
            (
                "2026-12-07 10:00:00.001 UTC [1] LOG:  database system is ready",
                Some(LogLevel::Info),
            ),
            ("[Notice] started", Some(LogLevel::Info)),
            (
                "FATAL: password authentication failed",
                Some(LogLevel::Fatal),
            ),
            ("TRACE entering loop", Some(LogLevel::Trace)),
            ("no error found, all good", None),
            ("Errors: 0", None),
            ("", None),
        ] {
            assert_eq!(detect_level(line), level, "{line}");
        }
    }

    #[test]
    fn plain_lines_find_zoned_times() {
        let l = parse_line(
            LineFormat::Plain,
            "2026-12-07T15:00:00.123456+05:00 web-01 sshd[812]: Accepted publickey",
            false,
        );
        assert_eq!(l.ts, Some(1_796_637_600_123));
        let l = parse_line(
            LineFormat::Plain,
            "203.0.113.9 - - [07/Dec/2026:10:00:00 +0000] \"GET / HTTP/1.1\" 200 612",
            false,
        );
        assert_eq!(l.ts, Some(1_796_637_600_000));
        // BSD syslog: no year, no zone — not guessed.
        let l = parse_line(
            LineFormat::Plain,
            "Dec  7 10:00:00 web-01 CRON[1]: (root) CMD (true)",
            false,
        );
        assert_eq!(l.ts, None);
    }

    #[test]
    fn colours_and_control_characters_are_removed() {
        assert_eq!(
            strip_ansi("\x1b[32mINFO\x1b[0m ready\ttab\x07"),
            "INFO ready\ttab"
        );
        assert_eq!(strip_ansi("\x1b]0;title\x07text"), "text");
        assert_eq!(strip_ansi("plain"), "plain");
    }

    #[test]
    fn journal_query_is_built_safely() {
        let q = LogQuery {
            source: LogSource::Journal {
                unit: Some("nginx.service".into()),
                priority: Some(4),
            },
            tail: 500,
            follow: true,
            since: Some(TimeSpec::Ago { minutes: 15 }),
            until: None,
            sudo: None,
        };
        let r = stream_request(q).unwrap();
        let body = r.script.body();
        assert!(body.contains(
            "exec journalctl --no-pager -o json $F -n 500 -f -u nginx.service -p 4 --since -15min"
        ));
        assert!(r.follow);
        assert_eq!(r.format, LineFormat::JournalJson);
        // A unit name cannot smuggle options or shell.
        for bad in ["-x", "a;reboot", "$(id)"] {
            let q = LogQuery {
                source: LogSource::Journal {
                    unit: Some(bad.into()),
                    priority: None,
                },
                tail: 1,
                follow: false,
                since: None,
                until: None,
                sudo: None,
            };
            assert!(stream_request(q).is_err(), "{bad}");
        }
    }

    #[test]
    fn file_queries_follow_by_name_and_unpack_rotations() {
        let q = |path: &str, follow| LogQuery {
            source: LogSource::File { path: path.into() },
            tail: 1000,
            follow,
            since: None,
            until: None,
            sudo: None,
        };
        let r = stream_request(q("/var/log/nginx/access log", true)).unwrap();
        assert_eq!(
            r.script.body(),
            "exec tail -n 1000 -F '/var/log/nginx/access log'"
        );
        let r = stream_request(q("/var/log/syslog.2.gz", true)).unwrap();
        assert_eq!(
            r.script.body(),
            "gzip -dc /var/log/syslog.2.gz | tail -n 1000"
        );
        assert!(!r.follow, "a compressed rotation is not followed");
        assert!(stream_request(q("relative.log", false)).is_err());
        assert!(stream_request(q("/var/log/wtmp", false)).is_err());
        let mut big = q("/var/log/syslog", false);
        big.tail = MAX_TAIL + 1;
        assert!(stream_request(big).is_err());
    }

    // ── s7a: links (pod → Log Viewer) ──
    #[test]
    fn pod_query_is_built_safely() {
        let q = |context: Option<&str>, pod: &str, container: Option<&str>| LogQuery {
            source: LogSource::Pod {
                context: context.map(Into::into),
                namespace: "web".into(),
                pod: pod.into(),
                container: container.map(Into::into),
            },
            tail: 500,
            follow: true,
            since: Some(TimeSpec::Ago { minutes: 15 }),
            until: None,
            sudo: None,
        };
        let r = stream_request(q(Some("admin@k3s"), "api-7d9f-x2", Some("app"))).unwrap();
        assert_eq!(
            r.script.body(),
            "exec kubectl --context admin@k3s logs -n web api-7d9f-x2 -c app \
--timestamps --tail=500 -f --since=15m"
        );
        assert!(r.follow);
        assert_eq!(r.format, LineFormat::DockerTimestamps);
        assert_eq!(r.def.id, "logs.pod");
        // A context with spaces is one quoted word; no container → kubectl's default.
        let r = stream_request(q(Some("arn:aws:eks:x:cluster/my prod"), "api", None)).unwrap();
        assert!(r.script.body().starts_with(
            "exec kubectl --context 'arn:aws:eks:x:cluster/my prod' logs -n web api --timestamps"
        ));
        // Names cannot smuggle options or shell.
        for (pod, container) in [
            ("-f", None),
            ("a;reboot", None),
            ("$(id)", None),
            ("api", Some("x y")),
        ] {
            assert!(stream_request(q(None, pod, container)).is_err(), "{pod}");
        }
        assert!(stream_request(q(Some("--kubeconfig=/x"), "api", None)).is_err());
        let mut bad_ns = q(None, "api", None);
        bad_ns.source = LogSource::Pod {
            context: None,
            namespace: "web; reboot".into(),
            pod: "api".into(),
            container: None,
        };
        assert!(stream_request(bad_ns).is_err());
        // kubectl has no end time and no zone-less start time.
        let mut until = q(None, "api", None);
        until.until = Some(TimeSpec::Ago { minutes: 5 });
        assert!(stream_request(until).is_err());
        let mut at = q(None, "api", None);
        at.since = Some(TimeSpec::At {
            value: "2026-12-07 10:00".into(),
        });
        assert!(stream_request(at).is_err());
        // Without follow the read ends by itself.
        let mut once = q(None, "api", None);
        once.follow = false;
        once.since = None;
        assert_eq!(
            stream_request(once).unwrap().script.body(),
            "exec kubectl logs -n web api --timestamps --tail=500"
        );
    }
    // ── end s7a ──

    #[test]
    fn time_bounds_are_checked() {
        assert!(
            TimeSpec::At {
                value: "2026-12-07 10:00".into()
            }
            .check()
            .is_ok()
        );
        assert!(
            TimeSpec::At {
                value: "2026-12-07".into()
            }
            .check()
            .is_ok()
        );
        for bad in ["yesterday", "2026-12-07; reboot", "-1h", "2026-12-07 10"] {
            assert!(TimeSpec::At { value: bad.into() }.check().is_err(), "{bad}");
        }
        assert!(TimeSpec::Ago { minutes: 0 }.check().is_err());
        assert_eq!(TimeSpec::Ago { minutes: 60 }.docker(), "60m");
        assert_eq!(
            TimeSpec::At {
                value: "2026-12-07 10:00".into()
            }
            .docker(),
            "2026-12-07T10:00"
        );
    }

    /// Recorded on Ubuntu 24.04 (deploy in `adm`) and on the Alpine fixture.
    #[test]
    fn sources_parse() {
        let ubuntu = "@journal\nyes\nArchived and active journals take 1.2G in the file system.\n\
@id\n1000\ndeploy adm sudo docker\n@files\nr /var/log/syslog\n- /var/log/auth.log\nr /var/log/nginx/access.log\n\
r /var/log/syslog.2.gz\n- /var/log/btmp\nr /var/log/journal/abc/system.journal\n\
@stat\n1048576 1796637600 /var/log/syslog\n2048 1796637000 /var/log/auth.log\n\
10 1796637600 /var/log/nginx/access.log\n@end\n";
        let s = parse_sources(ubuntu, 5);
        assert_eq!(s.journal, JournalAccess::Full);
        assert!(s.journal_usage.as_deref().unwrap().contains("1.2G"));
        assert_eq!(s.files.len(), 6);
        let syslog = s
            .files
            .iter()
            .find(|f| f.path == "/var/log/syslog")
            .unwrap();
        assert_eq!(syslog.size, Some(1_048_576));
        assert_eq!(syslog.modified, Some(1_796_637_600_000));
        assert!(syslog.readable && !syslog.compressed && !syslog.binary);
        let auth = s
            .files
            .iter()
            .find(|f| f.path == "/var/log/auth.log")
            .unwrap();
        assert!(!auth.readable);
        assert!(s.files.iter().any(|f| f.compressed));
        assert_eq!(s.files.iter().filter(|f| f.binary).count(), 2);

        let alpine = "@journal\n@id\n1000\ntester\n@files\n@stat\n@end\n";
        let s = parse_sources(alpine, 5);
        assert_eq!(s.journal, JournalAccess::None);
        assert!(s.files.is_empty());

        let own = "@journal\nyes\n@id\n1001\nbob\n@files\n@stat\n@end\n";
        assert_eq!(parse_sources(own, 1).journal, JournalAccess::Own);
        // Truncated output (the command limit): what came is kept.
        let cut = "@journal\nyes\n@id\n0\nroot\n@files\nr /var/log/a\nr /var/l";
        let s = parse_sources(cut, 1);
        assert_eq!(s.journal, JournalAccess::Full);
        assert_eq!(s.files.len(), 1);
    }

    #[test]
    fn units_are_filtered_and_sorted() {
        assert_eq!(
            parse_units("ssh.service\ncron.service\n\nbad unit;x\nssh.service\n"),
            ["cron.service", "ssh.service"]
        );
    }

    #[test]
    fn discovery_is_read_only() {
        let body = sources_script().body();
        for bad in ["rm ", ">>", "tee ", "chmod", "kill", "sudo"] {
            assert!(!body.contains(bad), "{bad}");
        }
    }
}
