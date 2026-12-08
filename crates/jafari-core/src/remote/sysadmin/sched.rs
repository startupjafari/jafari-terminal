//! The scheduler (ТЗ §17): every cron table the login user (or root, with
//! sudo) can read, plus systemd timers, in one read; crontab edits through
//! `crontab(1)` with the new text on stdin; a job run by hand.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::cron::{self, CronEntry};
use super::timers::{self, TimerUnit};
use super::{check_account, checksum, has_section, section, sections};
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script};
use crate::{CoreError, CoreResult};

pub static SCHED_OVERVIEW: CommandDef = CommandDef::read("sched.overview", "Задачи по расписанию")
    .with_timeout(Duration::from_secs(30))
    .with_limit(4 * 1024 * 1024);
/// One user's crontab, read again right before an edit.
pub static SCHED_CRONTAB_READ: CommandDef = CommandDef::read("sched.crontab", "Чтение crontab")
    .with_timeout(Duration::from_secs(15))
    .with_limit(1024 * 1024);
pub static SCHED_CRONTAB_WRITE: CommandDef =
    CommandDef::action("sched.crontab_write", "Изменение crontab", Danger::Caution);
/// Deleting a job loses it.
pub static SCHED_CRONTAB_DELETE: CommandDef = CommandDef::action(
    "sched.crontab_delete",
    "Удаление задачи cron",
    Danger::Destructive,
);
/// Runs a job's command now, as its user, and returns what it printed.
pub static SCHED_CRON_RUN: CommandDef = CommandDef::action(
    "sched.cron_run",
    "Ручной запуск задачи cron",
    Danger::Caution,
)
.with_timeout(Duration::from_secs(600))
.with_limit(1024 * 1024);
/// The next runs of systemd calendar expressions (`systemd-analyze`).
pub static SCHED_CALENDAR: CommandDef =
    CommandDef::read("sched.calendar", "Расчёт запусков таймеров")
        .with_timeout(Duration::from_secs(15))
        .with_limit(1024 * 1024);

/// System-wide cron files and the periodic directories (`run-parts`).
const SYSTEM_TABLES: &str = "[ -r /etc/crontab ] && { echo '@@jt:system /etc/crontab'; cat /etc/crontab; }; \
for f in /etc/cron.d/*; do [ -f \"$f\" ] && [ -r \"$f\" ] && { echo \"@@jt:system $f\"; cat -- \"$f\"; }; done; \
for d in /etc/cron.hourly /etc/cron.daily /etc/cron.weekly /etc/cron.monthly /etc/periodic/15min \
/etc/periodic/hourly /etc/periodic/daily /etc/periodic/weekly /etc/periodic/monthly; do \
[ -d \"$d\" ] && { echo \"@@jt:periodic $d\"; ls -1 -- \"$d\" 2>/dev/null; }; done;";

/// Other users' crontabs (root only: the spool is not world-readable).
const SPOOL: &str = "if [ \"$(id -u)\" = 0 ]; then for f in /var/spool/cron/crontabs/* /var/spool/cron/* /etc/crontabs/*; do \
[ -f \"$f\" ] && { echo \"@@jt:spool $f\"; cat -- \"$f\"; }; done; fi;";

/// The read script (constant text).
pub fn overview_script() -> Script {
    Script::new()
        .raw("echo @@jt:now; date +%s; date +%z; id -un;")
        .raw(
            "if command -v crontab >/dev/null 2>&1; then jt_c=$(crontab -l 2>&1); jt_r=$?; \
echo \"@@jt:crontab $jt_r\"; printf '%s\\n' \"$jt_c\"; else echo @@jt:nocron; fi;",
        )
        .raw(SYSTEM_TABLES)
        .raw(SPOOL)
        .raw(timers::READ_SCRIPT)
        .raw("echo @@jt:end")
}

/// Where a cron table comes from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum CronSource {
    /// A user's crontab (`crontab -l [-u user]`): editable.
    #[serde(rename_all = "camelCase")]
    User { owner: String },
    /// `/etc/crontab`, `/etc/cron.d/*`: has a user field; read-only here.
    #[serde(rename_all = "camelCase")]
    System { path: String },
    /// `/etc/cron.daily` …: scripts run by `run-parts`.
    #[serde(rename_all = "camelCase")]
    Periodic { path: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CronTable {
    pub source: CronSource,
    /// Edits are possible (user crontabs).
    pub editable: bool,
    /// What edits are checked against (the text the UI saw).
    pub checksum: String,
    pub entries: Vec<CronEntry>,
    /// `crontab -l` refused (cron.allow / cron.deny …).
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SchedulerOverview {
    /// The server's clock (Unix ms) and UTC offset when read.
    #[ts(type = "number")]
    pub server_now: i64,
    pub utc_offset_minutes: i32,
    /// Who the read ran as (the login user, or root with sudo).
    pub user: String,
    /// `crontab` is installed.
    pub cron_available: bool,
    pub tables: Vec<CronTable>,
    /// systemd is running (timers are known).
    pub timers_available: bool,
    pub timers: Vec<TimerUnit>,
    pub truncated: bool,
}

/// `+0500` → minutes east of UTC.
fn offset_minutes(z: &str) -> i32 {
    let z = z.trim();
    let (sign, d) = match z.as_bytes().first() {
        Some(b'+') => (1, &z[1..]),
        Some(b'-') => (-1, &z[1..]),
        _ => return 0,
    };
    if d.len() != 4 || !d.chars().all(|c| c.is_ascii_digit()) {
        return 0;
    }
    let h: i32 = d[..2].parse().unwrap_or(0);
    let m: i32 = d[2..].parse().unwrap_or(0);
    sign * (h * 60 + m)
}

/// What `crontab -l` printed and its exit code → the text, or none with
/// the reason. «no crontab for x» is an empty table, not an error.
pub fn crontab_text(rc: i32, text: &str) -> Result<String, String> {
    if rc == 0 {
        return Ok(text.to_owned());
    }
    if text.to_ascii_lowercase().contains("no crontab for") {
        return Ok(String::new());
    }
    Err(text.trim().to_owned())
}

fn user_table(owner: &str, text: &str, now_s: i64, off: i32) -> CronTable {
    let norm = cron::normalize(text);
    CronTable {
        source: CronSource::User {
            owner: owner.to_owned(),
        },
        editable: true,
        checksum: checksum(&norm),
        entries: cron::parse_entries(&norm, owner, false, now_s, off),
        error: None,
    }
}

fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

fn periodic_schedule(dir: &str) -> &'static str {
    match basename(dir).trim_start_matches("cron.") {
        "15min" => "*/15 * * * *",
        "hourly" => "@hourly",
        "daily" => "@daily",
        "weekly" => "@weekly",
        "monthly" => "@monthly",
        _ => "",
    }
}

/// Parses what [`overview_script`] printed.
pub fn parse_overview(output: &str, truncated: bool) -> SchedulerOverview {
    let s = sections(output);
    let now = section(&s, "now");
    let now_s: i64 = now.first().and_then(|l| l.trim().parse().ok()).unwrap_or(0);
    let off_min = now.get(1).map_or(0, |z| offset_minutes(z));
    let off = off_min * 60;
    let user = now.get(2).map(|u| u.trim().to_owned()).unwrap_or_default();
    let mut tables = Vec::new();
    for (name, lines) in &s {
        if let Some(rc) = name.strip_prefix("crontab ") {
            let rc: i32 = rc.trim().parse().unwrap_or(1);
            let text = lines.join("\n");
            match crontab_text(rc, &text) {
                Ok(t) => tables.push(user_table(&user, &t, now_s, off)),
                Err(e) => tables.push(CronTable {
                    source: CronSource::User {
                        owner: user.clone(),
                    },
                    editable: false,
                    checksum: String::new(),
                    entries: Vec::new(),
                    error: Some(e),
                }),
            }
        } else if let Some(path) = name.strip_prefix("spool ") {
            let owner = basename(path);
            // The reader's own crontab came from `crontab -l` already.
            if owner == user || check_account("owner", owner).is_err() {
                continue;
            }
            tables.push(user_table(owner, &lines.join("\n"), now_s, off));
        } else if let Some(path) = name.strip_prefix("system ") {
            let text = lines.join("\n");
            tables.push(CronTable {
                source: CronSource::System {
                    path: path.to_owned(),
                },
                editable: false,
                checksum: checksum(&cron::normalize(&text)),
                entries: cron::parse_entries(&text, "root", true, now_s, off),
                error: None,
            });
        } else if let Some(path) = name.strip_prefix("periodic ") {
            let sched = periodic_schedule(path);
            let entries: Vec<CronEntry> = lines
                .iter()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty() && !l.starts_with('.'))
                .enumerate()
                .map(|(i, script)| CronEntry {
                    line: u32::try_from(i).unwrap_or(u32::MAX),
                    schedule: sched.to_owned(),
                    user: "root".into(),
                    command: format!("{}/{script}", path.trim_end_matches('/')),
                    comment: None,
                    enabled: true,
                    // When run-parts runs is up to /etc/crontab or anacron.
                    next_runs: Vec::new(),
                    week_hours: Vec::new(),
                    at_boot: false,
                })
                .collect();
            if !entries.is_empty() {
                tables.push(CronTable {
                    source: CronSource::Periodic {
                        path: path.to_owned(),
                    },
                    editable: false,
                    checksum: String::new(),
                    entries,
                    error: None,
                });
            }
        }
    }
    let timers_available = has_section(&s, "timers");
    SchedulerOverview {
        server_now: now_s * 1000,
        utc_offset_minutes: off_min,
        cron_available: !has_section(&s, "nocron"),
        tables,
        timers_available,
        timers: timers::parse(section(&s, "timers"), section(&s, "timer_services"), off),
        user,
        truncated: truncated || !has_section(&s, "end"),
    }
}

// ---- one crontab -------------------------------------------------------------

/// `crontab [-u owner] -l` with its exit code (and the clock, for the
/// entries' next runs). `owner` is set only when it differs from whoever
/// runs the command (root editing someone else's).
pub fn crontab_read_script(owner: Option<&str>) -> CoreResult<Script> {
    let mut c = Cmd::new("crontab");
    if let Some(o) = owner {
        check_account("owner", o)?;
        c = c.flag("-u").arg(o)?;
    }
    Ok(Script::new()
        .raw("echo @@jt:now; date +%s; date +%z; id -un;")
        .raw("jt_c=$(")
        .cmd(c.flag("-l"))
        .raw(
            "2>&1); jt_r=$?; echo \"@@jt:crontab $jt_r\"; printf '%s\\n' \"$jt_c\"; echo @@jt:end",
        ))
}

/// The text of a read crontab, or why it could not be read.
pub fn parse_crontab_read(output: &str) -> CoreResult<String> {
    let s = sections(output);
    if !has_section(&s, "end") {
        return Err(CoreError::domain(
            "sysadmin.failed",
            "the crontab was cut off",
        ));
    }
    for (name, lines) in &s {
        if let Some(rc) = name.strip_prefix("crontab ") {
            let rc: i32 = rc.trim().parse().unwrap_or(1);
            return crontab_text(rc, &lines.join("\n"))
                .map_err(|e| CoreError::domain("sysadmin.failed", e));
        }
    }
    Err(CoreError::domain(
        "sysadmin.failed",
        "crontab printed nothing",
    ))
}

/// Installs the stdin text as the crontab. `summary` (one line, what
/// changes) goes first as a no-op `:` so the confirmation and the audit
/// show it.
pub fn crontab_write_script(owner: Option<&str>, summary: &str) -> CoreResult<Script> {
    let mut c = Cmd::new("crontab");
    if let Some(o) = owner {
        check_account("owner", o)?;
        c = c.flag("-u").arg(o)?;
    }
    Ok(Script::new()
        .cmd(Cmd::new(":").arg(summary)?)
        .raw(";")
        .raw(super::SKIP_TO_INPUT)
        .cmd(c.flag("-")))
}

/// A job's command as cron would run it, or why it cannot be run by hand:
/// an unescaped `%` (cron turns it into stdin) is refused, `\%` becomes `%`.
pub fn runnable_command(command: &str) -> CoreResult<String> {
    let mut out = String::with_capacity(command.len());
    let mut chars = command.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&'%') => {
                out.push('%');
                chars.next();
            }
            '%' => {
                return Err(CoreError::domain(
                    "sysadmin.cron_stdin",
                    "the command feeds input through '%'; run it from the terminal",
                ));
            }
            c => out.push(c),
        }
    }
    Ok(out)
}

/// Runs `command` now: as the reader itself, or as `run_as` through `su`
/// (root only, so with sudo).
pub fn run_script(command: &str, run_as: Option<&str>) -> CoreResult<Script> {
    let cmd = runnable_command(command)?;
    let c = match run_as {
        None => Cmd::new("sh").flag("-c").arg(&cmd)?,
        Some(u) => {
            check_account("user", u)?;
            Cmd::new("su")
                .flag("-s")
                .flag("/bin/sh")
                .operand(u)?
                .flag("-c")
                .arg(&cmd)?
        }
    };
    Ok(Script::new().cmd(c))
}

// ---- timer calendars ---------------------------------------------------------

/// How many runs of each calendar expression the calendar view gets.
pub const CALENDAR_RUNS: usize = 60;

/// `systemd-analyze calendar --iterations=N -- <expr>…` for the timers'
/// `OnCalendar=` values (from the server itself, quoted all the same).
pub fn calendar_script(exprs: &[String]) -> CoreResult<Script> {
    if exprs.is_empty() || exprs.len() > 200 {
        return Err(CoreError::invalid("expressions", "1–200"));
    }
    let mut c = Cmd::new("systemd-analyze")
        .flag("calendar")
        .flag("--iterations=60")
        .flag("--");
    for e in exprs {
        if e.len() > 256 {
            return Err(CoreError::invalid("expressions", "too long"));
        }
        c = c.arg(e)?;
    }
    Ok(Script::new()
        .raw("echo @@jt:now; date +%z;")
        .raw("echo @@jt:cal;")
        .cmd(c)
        .raw("2>&1; echo @@jt:end"))
}

/// One expression's next runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CalendarRuns {
    /// As written in the unit (`Original form`).
    pub expression: String,
    #[ts(type = "number[]")]
    pub runs: Vec<i64>,
}

/// Parses `systemd-analyze calendar` output for `exprs` (in order). A
/// block starts at `Original form:`, or at `Normalized form:` when the
/// expression was already normal (no `Original form` line then); runs are
/// `Next elapse:` and `Iteration #n:` (older systemd: `Iter. #n:`) lines.
pub fn parse_calendar(output: &str, exprs: &[String]) -> Vec<CalendarRuns> {
    let s = sections(output);
    let off = section(&s, "now")
        .first()
        .map_or(0, |z| offset_minutes(z) * 60);
    let mut blocks: Vec<Vec<i64>> = Vec::new();
    let mut after_original = false;
    for l in section(&s, "cal") {
        let Some((k, v)) = l.split_once(": ") else {
            continue;
        };
        match k.trim() {
            "Original form" => {
                blocks.push(Vec::new());
                after_original = true;
            }
            "Normalized form" => {
                if !after_original {
                    blocks.push(Vec::new());
                }
                after_original = false;
            }
            k if k == "Next elapse" || k.starts_with("Iter") => {
                if let (Some(cur), Some(t)) = (blocks.last_mut(), timers::timestamp(v, off)) {
                    cur.push(t);
                }
            }
            _ => {}
        }
    }
    exprs
        .iter()
        .zip(blocks)
        .map(|(e, runs)| CalendarRuns {
            expression: e.clone(),
            runs,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debian_as_root_with_spool_and_system_tables() {
        let o = parse_overview(include_str!("testdata/debian12/sched_root.txt"), false);
        assert!(!o.truncated);
        assert_eq!(o.user, "root");
        assert!(o.cron_available);
        let mine = o
            .tables
            .iter()
            .find(|t| {
                t.source
                    == CronSource::User {
                        owner: "root".into(),
                    }
            })
            .unwrap();
        assert!(mine.editable && mine.error.is_none());
        let alice = o
            .tables
            .iter()
            .find(|t| {
                t.source
                    == CronSource::User {
                        owner: "alice".into(),
                    }
            })
            .expect("alice's spool crontab");
        assert!(alice.entries.iter().any(|e| !e.enabled));
        assert!(alice.entries.iter().all(|e| e.user == "alice"));
        let etc = o
            .tables
            .iter()
            .find(|t| matches!(&t.source, CronSource::System { path } if path == "/etc/crontab"))
            .unwrap();
        assert!(!etc.editable);
        assert!(!etc.entries.is_empty());
        assert!(
            o.tables
                .iter()
                .any(|t| matches!(&t.source, CronSource::Periodic { .. }))
        );
        // No systemd in the container.
        assert!(!o.timers_available && o.timers.is_empty());
    }

    #[test]
    fn a_busybox_user_whose_crontab_refuses() {
        let o = parse_overview(include_str!("testdata/alpine320/sched_tester.txt"), false);
        assert_eq!(o.user, "tester");
        let mine = &o.tables[0];
        assert_eq!(
            mine.source,
            CronSource::User {
                owner: "tester".into()
            }
        );
        // BusyBox crontab without its suid bit: a refusal, shown as such.
        assert!(!mine.editable);
        assert!(mine.error.as_deref().unwrap().contains("must be suid"));
        // Empty periodic directories make no tables.
        assert_eq!(o.tables.len(), 1);
        // Not root: no one else's crontab.
        assert!(
            !o.tables
                .iter()
                .any(|t| matches!(&t.source, CronSource::User { owner } if owner != "tester"))
        );
    }

    #[test]
    fn a_systemd_host_with_timers() {
        let o = parse_overview(include_str!("testdata/ubuntu2404/sched_host.txt"), false);
        assert!(o.timers_available);
        assert!(!o.timers.is_empty());
        assert_eq!(o.utc_offset_minutes, 300);
    }

    #[test]
    fn refusals_and_odd_outputs() {
        assert_eq!(crontab_text(1, "no crontab for bob"), Ok(String::new()));
        assert!(
            crontab_text(1, "You (bob) are not allowed to use this program (crontab)").is_err()
        );
        let o = parse_overview(
            "@@jt:now\n1796724000\n+0000\nbob\n@@jt:crontab 1\nYou (bob) are not allowed to use this program (crontab)\n@@jt:end\n",
            false,
        );
        assert_eq!(o.tables.len(), 1);
        assert!(o.tables[0].error.is_some() && !o.tables[0].editable);
        let o = parse_overview("@@jt:now\n1\n+0000\nbob\n@@jt:nocron\n", false);
        assert!(!o.cron_available && o.truncated);
        assert_eq!(offset_minutes("-0330"), -210);
        assert_eq!(offset_minutes("bad"), 0);
    }

    #[test]
    fn crontab_scripts() {
        assert_eq!(
            crontab_read_script(Some("alice")).unwrap().body(),
            "echo @@jt:now; date +%s; date +%z; id -un; jt_c=$( crontab -u alice -l 2>&1); jt_r=$?; echo \"@@jt:crontab $jt_r\"; printf '%s\\n' \"$jt_c\"; echo @@jt:end"
        );
        assert!(crontab_read_script(Some("-x")).is_err());
        let w = crontab_write_script(None, "add: 0 4 * * * /bin/x")
            .unwrap()
            .body();
        assert!(w.starts_with(": 'add: 0 4 * * * /bin/x' ;"));
        assert!(w.ends_with("crontab -"));
        assert!(
            parse_crontab_read(
                "@@jt:now\n1\n+0000\nroot\n@@jt:crontab 1\nno crontab for root\n@@jt:end\n"
            )
            .unwrap()
            .is_empty()
        );
        assert!(parse_crontab_read("@@jt:crontab 0\n* * * * * x\n").is_err());
    }

    #[test]
    fn running_a_job() {
        assert_eq!(runnable_command("date +\\%F").unwrap(), "date +%F");
        assert_eq!(
            runnable_command("mail -s hi root%body").unwrap_err().code(),
            "sysadmin.cron_stdin"
        );
        assert_eq!(
            run_script("/bin/backup >/dev/null 2>&1", None)
                .unwrap()
                .body(),
            "sh -c '/bin/backup >/dev/null 2>&1'"
        );
        assert_eq!(
            run_script("echo hi", Some("alice")).unwrap().body(),
            "su -s /bin/sh alice -c 'echo hi'"
        );
        assert!(run_script("x", Some("a b")).is_err());
    }

    #[test]
    fn calendar_runs() {
        let out = include_str!("testdata/ubuntu2404/calendar_host.txt");
        let exprs = ["daily".to_owned(), "Mon *-*-* 06:00:00".to_owned()];
        let c = parse_calendar(out, &exprs);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].expression, "daily");
        assert_eq!(c[0].runs.len(), CALENDAR_RUNS);
        assert!(c[0].runs.windows(2).all(|w| w[1] - w[0] == 86_400_000));
        // The already-normal expression has no «Original form» line.
        assert_eq!(c[1].runs.len(), CALENDAR_RUNS);
        assert!(c[1].runs.windows(2).all(|w| w[1] - w[0] == 7 * 86_400_000));
        assert!(calendar_script(&[]).is_err());
        assert!(
            calendar_script(&["*-*-* 06:00:00".into()])
                .unwrap()
                .body()
                .contains("systemd-analyze calendar --iterations=60 -- '*-*-* 06:00:00'")
        );
    }
}
