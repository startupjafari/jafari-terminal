//! Cron (ТЗ §17): crontab parsing, the cron expression (validation, next
//! runs) and the edits the UI makes to a user's crontab.
//!
//! A user's crontab is changed only through `crontab(1)` (never by writing
//! the spool), with the new text on stdin and a checksum of the text the
//! user saw: an edit made from a stale view is refused. A job is disabled by
//! commenting it out (`#` right before the schedule), which is also how it is
//! recognised when read back.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::checksum;
use crate::{CoreError, CoreResult};

// ---- the expression --------------------------------------------------------

/// One parsed field: the allowed values as a bit set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Field {
    bits: u64,
    /// Written as `*` (or `*/n`): matters for the day-of-month/day-of-week
    /// rule.
    star: bool,
}

impl Field {
    fn has(self, v: u32) -> bool {
        self.bits & (1 << v) != 0
    }
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const DAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/// A parsed five-field schedule (or a `@` shortcut).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CronExpr {
    minute: Field,
    hour: Field,
    dom: Field,
    month: Field,
    dow: Field,
}

fn value(s: &str, min: u32, max: u32, names: &[&str]) -> Result<u32, String> {
    if let Some(i) = names.iter().position(|n| n.eq_ignore_ascii_case(s)) {
        return Ok(u32::try_from(i).unwrap_or(0) + min);
    }
    let v: u32 = s.parse().map_err(|_| format!("«{s}» is not a number"))?;
    if v < min || v > max {
        return Err(format!("{v} is outside {min}–{max}"));
    }
    Ok(v)
}

fn field(text: &str, min: u32, max: u32, names: &[&str]) -> Result<Field, String> {
    let mut bits = 0u64;
    let mut star = false;
    if text.is_empty() {
        return Err("empty field".into());
    }
    for part in text.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => {
                let s: u32 = s.parse().map_err(|_| format!("bad step «{s}»"))?;
                if s == 0 || s > max {
                    return Err(format!("bad step {s}"));
                }
                (r, s)
            }
            None => (part, 1),
        };
        let (lo, hi) = if range == "*" {
            if part == text {
                star = true;
            }
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            let (a, b) = (value(a, min, max, names)?, value(b, min, max, names)?);
            if a > b {
                return Err(format!("range {a}-{b} goes backwards"));
            }
            (a, b)
        } else {
            let v = value(range, min, max, names)?;
            // `5/15`: from 5 to the end, every 15.
            (v, if step > 1 { max } else { v })
        };
        let mut v = lo;
        while v <= hi {
            bits |= 1 << v;
            v += step;
        }
    }
    Ok(Field { bits, star })
}

impl CronExpr {
    /// Parses `m h dom mon dow` or a shortcut (`@daily` …); `@reboot` is
    /// not a time and is refused here (see [`Schedule`]).
    pub fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim();
        let expanded = match text.to_ascii_lowercase().as_str() {
            "@yearly" | "@annually" => "0 0 1 1 *",
            "@monthly" => "0 0 1 * *",
            "@weekly" => "0 0 * * 0",
            "@daily" | "@midnight" => "0 0 * * *",
            "@hourly" => "0 * * * *",
            s if s.starts_with('@') => return Err(format!("unknown shortcut «{text}»")),
            _ => text,
        };
        let f: Vec<&str> = expanded.split_whitespace().collect();
        if f.len() != 5 {
            return Err(format!("{} fields instead of 5", f.len()));
        }
        let mut dow = field(f[4], 0, 7, &DAYS)?;
        // 7 is Sunday too.
        if dow.has(7) {
            dow.bits = (dow.bits | 1) & !(1 << 7);
        }
        Ok(Self {
            minute: field(f[0], 0, 59, &[])?,
            hour: field(f[1], 0, 23, &[])?,
            dom: field(f[2], 1, 31, &[])?,
            month: field(f[3], 1, 12, &MONTHS)?,
            dow,
        })
    }

    fn day_matches(&self, day: u32, weekday: u32) -> bool {
        // Vixie cron: when both day fields are restricted, either may match.
        match (self.dom.star, self.dow.star) {
            (true, true) => true,
            (false, true) => self.dom.has(day),
            (true, false) => self.dow.has(weekday),
            (false, false) => self.dom.has(day) || self.dow.has(weekday),
        }
    }

    /// The next `count` run times strictly after `after_s` (Unix seconds),
    /// in a fixed UTC offset (the server's at the time of reading; a DST
    /// switch in between shifts the answer by an hour). Looks at most about
    /// five years ahead (`0 0 30 2 *` never runs).
    pub fn next_runs(&self, after_s: i64, offset_s: i32, count: usize) -> Vec<i64> {
        let mut out = Vec::new();
        if count == 0 {
            return out;
        }
        let local = after_s + i64::from(offset_s);
        let first_day = local.div_euclid(86_400);
        let first_minute = local.rem_euclid(86_400) / 60 + 1;
        for day in first_day..first_day + 366 * 5 {
            let (_, m, dd) = civil_from_days(day);
            let weekday = u32::try_from((day + 4).rem_euclid(7)).unwrap_or(0);
            if self.month.has(m) && self.day_matches(dd, weekday) {
                let start = if day == first_day { first_minute } else { 0 };
                for minute_of_day in start..1440 {
                    let h = u32::try_from(minute_of_day / 60).unwrap_or(0);
                    let mi = u32::try_from(minute_of_day % 60).unwrap_or(0);
                    if self.hour.has(h) && self.minute.has(mi) {
                        out.push(day * 86_400 + minute_of_day * 60 - i64::from(offset_s));
                        if out.len() == count {
                            return out;
                        }
                    }
                }
            }
        }
        out
    }
}

/// Days since 1970-01-01 → (year, month 1–12, day 1–31). Howard Hinnant's
/// civil_from_days.
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = u32::try_from(doy - (153 * mp + 2) / 5 + 1).unwrap_or(1);
    let m = u32::try_from(if mp < 10 { mp + 3 } else { mp - 9 }).unwrap_or(1);
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// (year, month, day) → days since 1970-01-01.
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(m);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// When a job runs: a time expression, or at boot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Schedule {
    Expr(CronExpr),
    Reboot,
}

impl Schedule {
    pub fn parse(text: &str) -> Result<Self, String> {
        if text.trim().eq_ignore_ascii_case("@reboot") {
            Ok(Self::Reboot)
        } else {
            CronExpr::parse(text).map(Self::Expr)
        }
    }
}

/// What the cron builder shows: valid or why not, and the next runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CronCheck {
    pub valid: bool,
    pub error: Option<String>,
    /// `@reboot`: runs at boot, no times.
    pub at_boot: bool,
    /// Unix ms.
    #[ts(type = "number[]")]
    pub next_runs: Vec<i64>,
}

pub fn check(expr: &str, now_ms: i64, offset_minutes: i32, count: usize) -> CronCheck {
    match Schedule::parse(expr) {
        Ok(Schedule::Reboot) => CronCheck {
            valid: true,
            error: None,
            at_boot: true,
            next_runs: Vec::new(),
        },
        Ok(Schedule::Expr(e)) => CronCheck {
            valid: true,
            error: None,
            at_boot: false,
            next_runs: e
                .next_runs(now_ms.div_euclid(1000), offset_minutes * 60, count.min(50))
                .into_iter()
                .map(|s| s * 1000)
                .collect(),
        },
        Err(e) => CronCheck {
            valid: false,
            error: Some(e),
            at_boot: false,
            next_runs: Vec::new(),
        },
    }
}

// ---- crontab text ----------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CronEntry {
    /// Line index in the (normalized) crontab text.
    pub line: u32,
    pub schedule: String,
    /// The run-as user: the crontab's owner, or the sixth field of a system
    /// crontab.
    pub user: String,
    pub command: String,
    /// The comment line right above it, if any.
    pub comment: Option<String>,
    /// Not commented out.
    pub enabled: bool,
    /// Unix ms, a few; empty for `@reboot`.
    #[ts(type = "number[]")]
    pub next_runs: Vec<i64>,
    /// Hours in the next 7 days with at least one run (0 = the hour the
    /// read started in), for the calendar.
    pub week_hours: Vec<u16>,
    /// `@reboot`.
    pub at_boot: bool,
}

/// How many next runs each job carries.
pub const NEXT_RUNS: usize = 5;

/// Hours of the coming week with at least one run.
fn week_hours(e: &CronExpr, now_s: i64, offset_s: i32) -> Vec<u16> {
    let hour0 = now_s.div_euclid(3600);
    let mut out: Vec<u16> = Vec::new();
    // At most one run per minute: 168 h × 60 is the worst case; walk hour by
    // hour asking for the first run at or after its start.
    let mut t = hour0 * 3600 - 1;
    while let Some(&next) = e.next_runs(t, offset_s, 1).first() {
        let h = next.div_euclid(3600) - hour0;
        if !(0..168).contains(&h) {
            break;
        }
        let h16 = u16::try_from(h).unwrap_or(0);
        if out.last() != Some(&h16) {
            out.push(h16);
        }
        // Jump to the end of that hour.
        t = (next.div_euclid(3600) + 1) * 3600 - 1;
    }
    out
}

/// Vixie cron's header in spool files (`crontab -l` leaves it out).
fn is_header(line: &str) -> bool {
    line.starts_with("# DO NOT EDIT THIS FILE")
        || line.starts_with("# (- installed on")
        || line.starts_with("# (Cron version")
        || line.starts_with("# (/tmp/")
}

/// The crontab text without the spool header, so the spool file and
/// `crontab -l` give the same text (and checksum).
pub fn normalize(text: &str) -> String {
    let mut lines: Vec<&str> = text
        .lines()
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    while lines.first().is_some_and(|l| is_header(l)) {
        lines.remove(0);
    }
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

fn split_fields(line: &str, n: usize) -> Option<(Vec<&str>, &str)> {
    let mut rest = line.trim_start();
    let mut fields = Vec::with_capacity(n);
    for _ in 0..n {
        let end = rest.find(char::is_whitespace)?;
        fields.push(&rest[..end]);
        rest = rest[end..].trim_start();
    }
    (!rest.is_empty()).then_some((fields, rest))
}

/// A job line: `<schedule> [<user>] <command>`; `system` crontabs have the
/// user field.
fn parse_job(line: &str, system: bool) -> Option<(String, Option<String>, String)> {
    let line = line.trim();
    if line.starts_with('@') {
        let (f, rest) = split_fields(line, if system { 2 } else { 1 })?;
        Schedule::parse(f[0]).ok()?;
        let user = system.then(|| f[1].to_owned());
        return Some((f[0].to_owned(), user, rest.trim_end().to_owned()));
    }
    let (f, rest) = split_fields(line, if system { 6 } else { 5 })?;
    let sched = f[..5].join(" ");
    CronExpr::parse(&sched).ok()?;
    let user = system.then(|| f[5].to_owned());
    Some((sched, user, rest.trim_end().to_owned()))
}

fn is_env(line: &str) -> bool {
    let l = line.trim_start();
    match l.split_once('=') {
        Some((k, _)) => {
            let k = k.trim();
            !k.is_empty()
                && !k.contains(char::is_whitespace)
                && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        }
        None => false,
    }
}

/// The jobs of a crontab text (normalized first). `owner` is the user of a
/// user crontab; `system` reads the sixth (user) field.
pub fn parse_entries(
    text: &str,
    owner: &str,
    system: bool,
    now_s: i64,
    offset_s: i32,
) -> Vec<CronEntry> {
    let text = normalize(text);
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    for (i, raw) in lines.iter().enumerate() {
        let l = raw.trim();
        if l.is_empty() || is_env(l) {
            continue;
        }
        // Disabled: `#` right before the schedule (`#*/5 …`, `#@daily …`).
        let (body, enabled) = match l.strip_prefix('#') {
            Some(rest)
                if rest.starts_with(|c: char| c.is_ascii_digit() || c == '*' || c == '@') =>
            {
                (rest, false)
            }
            Some(_) => continue,
            None => (l, true),
        };
        let Some((schedule, user, command)) = parse_job(body, system) else {
            continue;
        };
        let comment = i
            .checked_sub(1)
            .and_then(|p| lines.get(p))
            .map(|p| p.trim())
            .and_then(|p| p.strip_prefix('#'))
            .filter(|c| !c.starts_with(|ch: char| ch.is_ascii_digit() || ch == '*' || ch == '@'))
            .map(|c| c.trim().to_owned())
            .filter(|c| !c.is_empty());
        let (next_runs, week, at_boot) = match Schedule::parse(&schedule) {
            Ok(Schedule::Expr(e)) => (
                e.next_runs(now_s, offset_s, NEXT_RUNS)
                    .into_iter()
                    .map(|s| s * 1000)
                    .collect(),
                week_hours(&e, now_s, offset_s),
                false,
            ),
            _ => (Vec::new(), Vec::new(), true),
        };
        out.push(CronEntry {
            line: u32::try_from(i).unwrap_or(u32::MAX),
            schedule,
            user: user.unwrap_or_else(|| owner.to_owned()),
            command,
            comment,
            enabled,
            next_runs,
            week_hours: week,
            at_boot,
        });
    }
    out
}

// ---- edits -----------------------------------------------------------------

/// One change to a user's crontab, made against the text whose checksum
/// the UI holds.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(tag = "op", rename_all = "camelCase")]
#[ts(export)]
pub enum CronEdit {
    #[serde(rename_all = "camelCase")]
    Add {
        schedule: String,
        command: String,
        comment: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Update {
        line: u32,
        schedule: String,
        command: String,
    },
    #[serde(rename_all = "camelCase")]
    Delete { line: u32 },
    #[serde(rename_all = "camelCase")]
    SetEnabled { line: u32, enabled: bool },
}

fn check_job(schedule: &str, command: &str) -> CoreResult<()> {
    Schedule::parse(schedule).map_err(|e| CoreError::invalid("schedule", e))?;
    if schedule.contains(['\n', '\r', '\0']) {
        return Err(CoreError::invalid("schedule", "line break"));
    }
    let c = command.trim();
    if c.is_empty() || c.len() > 4000 || c.contains(['\n', '\r', '\0']) {
        return Err(CoreError::invalid(
            "command",
            "one non-empty line, at most 4000",
        ));
    }
    Ok(())
}

fn job_line(schedule: &str, command: &str) -> String {
    format!(
        "{} {}",
        schedule.split_whitespace().collect::<Vec<_>>().join(" "),
        command.trim()
    )
}

/// Applies `edit` to `text` (as read now) after checking it is the text the
/// user saw. Returns the new text and a one-line summary for the preview.
pub fn apply(text: &str, expected: &str, edit: &CronEdit) -> CoreResult<(String, String)> {
    let text = normalize(text);
    if checksum(&text) != expected {
        return Err(CoreError::Conflict(
            "the crontab changed on the server; reload it".into(),
        ));
    }
    let mut lines: Vec<String> = if text.is_empty() {
        Vec::new()
    } else {
        text.lines().map(str::to_owned).collect()
    };
    let job_at = |lines: &[String], line: u32| -> CoreResult<(usize, bool)> {
        let i = usize::try_from(line).unwrap_or(usize::MAX);
        let l = lines
            .get(i)
            .ok_or_else(|| CoreError::invalid("line", "no such line"))?
            .trim();
        let (body, enabled) = match l.strip_prefix('#') {
            Some(rest) => (rest, false),
            None => (l, true),
        };
        parse_job(body, false)
            .map(|_| (i, enabled))
            .ok_or_else(|| CoreError::invalid("line", "not a job"))
    };
    let summary = match edit {
        CronEdit::Add {
            schedule,
            command,
            comment,
        } => {
            check_job(schedule, command)?;
            if let Some(c) = comment.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
                if c.contains(['\n', '\r', '\0']) {
                    return Err(CoreError::invalid("comment", "line break"));
                }
                lines.push(format!("# {c}"));
            }
            let l = job_line(schedule, command);
            lines.push(l.clone());
            format!("add: {l}")
        }
        CronEdit::Update {
            line,
            schedule,
            command,
        } => {
            check_job(schedule, command)?;
            let (i, enabled) = job_at(&lines, *line)?;
            let l = job_line(schedule, command);
            lines[i] = if enabled { l.clone() } else { format!("#{l}") };
            format!("update line {}: {l}", i + 1)
        }
        CronEdit::Delete { line } => {
            let (i, _) = job_at(&lines, *line)?;
            let old = lines.remove(i);
            format!("delete line {}: {old}", i + 1)
        }
        CronEdit::SetEnabled { line, enabled } => {
            let (i, was) = job_at(&lines, *line)?;
            let body = lines[i].trim().trim_start_matches('#').to_owned();
            if was != *enabled {
                lines[i] = if *enabled {
                    body.clone()
                } else {
                    format!("#{body}")
                };
            }
            format!(
                "{} line {}: {body}",
                if *enabled { "enable" } else { "disable" },
                i + 1
            )
        }
    };
    let mut out = lines.join("\n");
    // crontab(1) wants a final newline.
    out.push('\n');
    Ok((out, summary))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-08 10:00:00 UTC, a Tuesday.
    const NOW: i64 = 1_796_724_000;

    fn at(y: i64, mo: u32, d: u32, h: i64, mi: i64) -> i64 {
        days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60
    }

    #[test]
    fn calendar_math_round_trips() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(at(2026, 12, 8, 10, 0), NOW);
        for d in [-1000, 0, 59, 60, 365, 10_957, 20_000, 50_000] {
            let (y, m, dd) = civil_from_days(d);
            assert_eq!(days_from_civil(y, m, dd), d);
        }
    }

    #[test]
    fn expressions_and_next_runs() {
        let e = CronExpr::parse("*/15 * * * *").unwrap();
        assert_eq!(
            e.next_runs(NOW, 0, 3),
            [
                at(2026, 12, 8, 10, 15),
                at(2026, 12, 8, 10, 30),
                at(2026, 12, 8, 10, 45)
            ]
        );
        // Weekdays at 03:00: from Tuesday 10:00 the next is Wednesday.
        let e = CronExpr::parse("0 3 * * mon-fri").unwrap();
        assert_eq!(e.next_runs(NOW, 0, 1), [at(2026, 12, 9, 3, 0)]);
        // Friday 18:00 → next is Monday.
        let fri = at(2026, 12, 11, 18, 0);
        assert_eq!(e.next_runs(fri, 0, 1), [at(2026, 12, 14, 3, 0)]);
        // Sunday as 7.
        let e = CronExpr::parse("30 2 * * 7").unwrap();
        assert_eq!(e.next_runs(NOW, 0, 1), [at(2026, 12, 13, 2, 30)]);
        // Both day fields restricted: either matches (the 1st or a Monday).
        let e = CronExpr::parse("0 0 1 * 1").unwrap();
        assert_eq!(
            e.next_runs(NOW, 0, 3),
            [
                at(2026, 12, 14, 0, 0),
                at(2026, 12, 21, 0, 0),
                at(2026, 12, 28, 0, 0)
            ]
        );
        // A server five hours ahead of UTC: 00:00 local is 19:00 UTC.
        let e = CronExpr::parse("@daily").unwrap();
        assert_eq!(e.next_runs(NOW, 5 * 3600, 1), [at(2026, 12, 8, 19, 0)]);
        // Leap day.
        let e = CronExpr::parse("0 12 29 feb *").unwrap();
        assert_eq!(e.next_runs(NOW, 0, 1), [at(2028, 2, 29, 12, 0)]);
        // Never.
        assert!(
            CronExpr::parse("0 0 30 2 *")
                .unwrap()
                .next_runs(NOW, 0, 1)
                .is_empty()
        );
        // `5/20`: 5, 25, 45.
        let e = CronExpr::parse("5/20 10 * * *").unwrap();
        assert_eq!(e.next_runs(NOW, 0, 3)[2], at(2026, 12, 8, 10, 45));
    }

    #[test]
    fn bad_expressions_say_why() {
        for bad in [
            "",
            "* * * *",
            "60 * * * *",
            "* 24 * * *",
            "* * 0 * *",
            "* * * 13 *",
            "*/0 * * * *",
            "5-1 * * * *",
            "@sometimes",
            "a b c d e",
            "* * * * * *",
        ] {
            assert!(CronExpr::parse(bad).is_err(), "{bad:?}");
        }
        assert!(Schedule::parse("@reboot").is_ok());
        let c = check("61 * * * *", NOW * 1000, 0, 5);
        assert!(!c.valid && c.error.is_some());
        let c = check("@reboot", NOW * 1000, 0, 5);
        assert!(c.valid && c.at_boot && c.next_runs.is_empty());
        assert_eq!(check("0 * * * *", NOW * 1000, 0, 2).next_runs.len(), 2);
    }

    #[test]
    fn week_hours_of_frequent_and_rare_jobs() {
        let every = CronExpr::parse("* * * * *").unwrap();
        assert_eq!(week_hours(&every, NOW, 0).len(), 168);
        let daily = CronExpr::parse("0 12 * * *").unwrap();
        assert_eq!(week_hours(&daily, NOW, 0), [2, 26, 50, 74, 98, 122, 146]);
    }

    #[test]
    fn user_crontab_from_a_real_server() {
        let text = include_str!("testdata/fedora41/crontab_alice.txt");
        let jobs = parse_entries(text, "alice", false, NOW, 0);
        let s: Vec<(&str, bool)> = jobs
            .iter()
            .map(|j| (j.schedule.as_str(), j.enabled))
            .collect();
        assert_eq!(
            s,
            [
                ("*/5 * * * *", true),
                ("0 3 * * 1-5", true),
                ("30 2 * * 0", false),
                ("@reboot", true),
                ("15 1 1,15 * *", true),
            ]
        );
        assert_eq!(jobs[0].command, "/usr/local/bin/backup.sh >/dev/null 2>&1");
        assert_eq!(jobs[0].comment.as_deref(), Some("m h dom mon dow command"));
        assert_eq!(jobs[1].command, "/opt/report --daily  # weekdays");
        assert!(jobs[3].at_boot && jobs[3].next_runs.is_empty());
        assert_eq!(jobs[0].next_runs.len(), NEXT_RUNS);
        assert!(jobs.iter().all(|j| j.user == "alice"));
    }

    #[test]
    fn system_crontabs_have_a_user_field_and_comments_are_not_jobs() {
        let text = include_str!("testdata/debian12/etc_crontab.txt");
        let jobs = parse_entries(text, "root", true, NOW, 0);
        assert_eq!(jobs.len(), 4);
        assert!(jobs.iter().all(|j| j.user == "root" && j.enabled));
        assert_eq!(
            jobs[0].command,
            "cd / && run-parts --report /etc/cron.hourly"
        );
        // The «# * * * * * user-name command» example is a comment.
        assert!(!jobs.iter().any(|j| j.command.contains("user-name")));
    }

    #[test]
    fn spool_header_is_dropped() {
        let spool = "# DO NOT EDIT THIS FILE - edit the master and reinstall.\n# (- installed on Tue Dec  8 04:31:09 2026)\n# (Cron version -- $Id: crontab.c,v 2.13 1994/01/17 03:20:37 vixie Exp $)\nA=1\n* * * * * x\n";
        assert_eq!(normalize(spool), "A=1\n* * * * * x");
        assert_eq!(
            checksum(&normalize(spool)),
            checksum(&normalize("A=1\n* * * * * x\n\n"))
        );
    }

    #[test]
    fn edits() {
        let text = "MAILTO=a@b\n# backup\n*/5 * * * * /bin/backup\n#30 2 * * 0 /bin/off\n";
        let sum = checksum(&normalize(text));
        let (t, s) = apply(
            text,
            &sum,
            &CronEdit::Add {
                schedule: "0  4 * * *".into(),
                command: " /bin/new ".into(),
                comment: Some("nightly".into()),
            },
        )
        .unwrap();
        assert_eq!(
            t,
            "MAILTO=a@b\n# backup\n*/5 * * * * /bin/backup\n#30 2 * * 0 /bin/off\n# nightly\n0 4 * * * /bin/new\n"
        );
        assert_eq!(s, "add: 0 4 * * * /bin/new");
        let (t, _) = apply(
            text,
            &sum,
            &CronEdit::Update {
                line: 3,
                schedule: "0 1 * * *".into(),
                command: "/bin/off2".into(),
            },
        )
        .unwrap();
        assert!(t.contains("\n#0 1 * * * /bin/off2\n"), "stays disabled");
        let (t, _) = apply(
            text,
            &sum,
            &CronEdit::SetEnabled {
                line: 3,
                enabled: true,
            },
        )
        .unwrap();
        assert!(t.contains("\n30 2 * * 0 /bin/off\n"));
        let (t, _) = apply(
            text,
            &sum,
            &CronEdit::SetEnabled {
                line: 2,
                enabled: false,
            },
        )
        .unwrap();
        assert!(t.contains("\n#*/5 * * * * /bin/backup\n"));
        let (t, s) = apply(text, &sum, &CronEdit::Delete { line: 2 }).unwrap();
        assert_eq!(t, "MAILTO=a@b\n# backup\n#30 2 * * 0 /bin/off\n");
        assert_eq!(s, "delete line 3: */5 * * * * /bin/backup");
        // A comment or env line is not a job.
        assert!(apply(text, &sum, &CronEdit::Delete { line: 0 }).is_err());
        assert!(apply(text, &sum, &CronEdit::Delete { line: 1 }).is_err());
        assert!(apply(text, &sum, &CronEdit::Delete { line: 99 }).is_err());
        // Stale view.
        assert_eq!(
            apply(text, "0000", &CronEdit::Delete { line: 2 })
                .unwrap_err()
                .code(),
            "conflict"
        );
        // Bad input.
        for (sch, cmd) in [
            ("61 * * * *", "x"),
            ("* * * * *", ""),
            ("* * * * *", "a\nb"),
        ] {
            assert!(
                apply(
                    text,
                    &sum,
                    &CronEdit::Add {
                        schedule: sch.into(),
                        command: cmd.into(),
                        comment: None
                    }
                )
                .is_err()
            );
        }
        // An empty crontab.
        let (t, _) = apply(
            "",
            &checksum(""),
            &CronEdit::Add {
                schedule: "@reboot".into(),
                command: "/bin/x".into(),
                comment: None,
            },
        )
        .unwrap();
        assert_eq!(t, "@reboot /bin/x\n");
    }
}
