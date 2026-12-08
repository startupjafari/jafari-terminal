//! systemd timers (ТЗ §17): what `systemctl show` says about every timer
//! unit and the service it starts, plus run-now / enable / disable.
//!
//! Only system timers (`systemctl --user` timers are deferred, ADR-0027).
//! Times come as `@<unix seconds>` (`--timestamp=unix`, systemd ≥ 248) or,
//! on older systemd, as `Tue 2026-12-08 10:00:00 UTC` in the server's zone.

use std::collections::HashMap;

use serde::Serialize;
use ts_rs::TS;

use super::cron::days_from_civil;
use crate::CoreResult;
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script, check_name};

/// Starts the timer's service now (the job runs once).
pub static TIMER_RUN: CommandDef =
    CommandDef::action("sched.timer_run", "Запуск задачи таймера", Danger::Caution)
        .with_timeout(std::time::Duration::from_secs(120));
pub static TIMER_ENABLE: CommandDef =
    CommandDef::action("sched.timer_enable", "Включение таймера", Danger::Safe);
/// Stops a schedule: jobs stop running.
pub static TIMER_DISABLE: CommandDef =
    CommandDef::action("sched.timer_disable", "Отключение таймера", Danger::Caution);

/// The timers part of the scheduler's read script (constant text). Unit
/// names come from systemd itself; templates (`foo@.timer`) are left out.
pub const READ_SCRIPT: &str = "if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then \
echo @@jt:timers; \
jt_u=$( { systemctl list-units --all --type=timer --no-legend --plain --no-pager; \
systemctl list-unit-files --type=timer --no-legend --no-pager; } 2>/dev/null \
| awk '{print $1}' | grep '[.]timer$' | grep -v '@[.]timer$' | sort -u); \
if [ -n \"$jt_u\" ]; then \
systemctl show --timestamp=unix -p Id,Description,Unit,ActiveState,UnitFileState,NextElapseUSecRealtime,LastTriggerUSec,TimersCalendar,TimersMonotonic,Result $jt_u 2>/dev/null \
|| systemctl show -p Id,Description,Unit,ActiveState,UnitFileState,NextElapseUSecRealtime,LastTriggerUSec,TimersCalendar,TimersMonotonic,Result $jt_u 2>/dev/null; \
echo @@jt:timer_services; \
jt_s=$(systemctl show -p Unit --value $jt_u 2>/dev/null | grep . | sort -u); \
if [ -n \"$jt_s\" ]; then systemctl show --timestamp=unix -p Id,ExecStart,User,ActiveState,Result,ExecMainExitTimestamp $jt_s 2>/dev/null \
|| systemctl show -p Id,ExecStart,User,ActiveState,Result $jt_s 2>/dev/null; fi; \
fi; fi;";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TimerUnit {
    /// `apt-daily.timer`.
    pub name: String,
    pub description: String,
    /// The unit it starts (`apt-daily.service`).
    pub service: String,
    /// The service's command line(s).
    pub command: String,
    /// The service's `User=` (root when empty).
    pub user: String,
    /// `OnCalendar=` expressions and monotonic rules (`OnBootSec=15min`).
    pub schedule: Vec<String>,
    /// `active`, `inactive` …
    pub active_state: String,
    /// `enabled`, `disabled`, `static` …
    pub unit_file_state: String,
    /// Unix ms.
    #[ts(type = "number | null")]
    pub next_run: Option<i64>,
    #[ts(type = "number | null")]
    pub last_run: Option<i64>,
    /// The service's last result (`success`, `exit-code` …).
    pub last_result: String,
}

/// `Key=Value` blocks separated by blank lines; a repeated key
/// (`TimersMonotonic=` once per rule) keeps every value, space-joined.
pub fn show_blocks<'a>(lines: &[&'a str]) -> Vec<HashMap<&'a str, String>> {
    let mut out = Vec::new();
    let mut cur: HashMap<&str, String> = HashMap::new();
    for l in lines {
        if l.trim().is_empty() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            continue;
        }
        if let Some((k, v)) = l.split_once('=') {
            cur.entry(k)
                .and_modify(|old| {
                    old.push(' ');
                    old.push_str(v);
                })
                .or_insert_with(|| v.to_owned());
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// A systemd timestamp → Unix ms. `@1796724000` directly; the human form
/// `Tue 2026-12-08 10:00:00 UTC` (or `+05`) as wall time in `offset_s`
/// unless the zone is numeric. Empty, `n/a` and `0` → none.
pub fn timestamp(v: &str, offset_s: i32) -> Option<i64> {
    let v = v.trim();
    if v.is_empty() || v == "n/a" || v == "0" {
        return None;
    }
    if let Some(s) = v.strip_prefix('@') {
        let s: i64 = s.parse().ok()?;
        return (s > 0).then_some(s * 1000);
    }
    let t: Vec<&str> = v.split_whitespace().collect();
    // [weekday] date time [zone]
    let (date, time, zone) = match t.as_slice() {
        [_, d, tm, z, ..] => (*d, *tm, Some(*z)),
        [_, d, tm] => (*d, *tm, None),
        _ => return None,
    };
    let mut dp = date.split('-');
    let y: i64 = dp.next()?.parse().ok()?;
    let mo: u32 = dp.next()?.parse().ok()?;
    let d: u32 = dp.next()?.parse().ok()?;
    let mut tp = time.split(':');
    let h: i64 = tp.next()?.parse().ok()?;
    let mi: i64 = tp.next()?.parse().ok()?;
    let s: i64 = tp.next().and_then(|x| x.parse().ok()).unwrap_or(0);
    let off = zone.and_then(numeric_zone).unwrap_or(offset_s);
    let local = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + s;
    Some((local - i64::from(off)) * 1000)
}

/// `+05`, `+0530`, `-08:00` → seconds east of UTC.
fn numeric_zone(z: &str) -> Option<i32> {
    let (sign, rest) = match z.as_bytes().first()? {
        b'+' => (1, &z[1..]),
        b'-' => (-1, &z[1..]),
        _ => return None,
    };
    let digits: String = rest.chars().filter(char::is_ascii_digit).collect();
    if digits.len() != rest.chars().filter(|c| *c != ':').count() {
        return None;
    }
    let (h, m) = match digits.len() {
        2 => (digits.parse::<i32>().ok()?, 0),
        4 => (digits[..2].parse().ok()?, digits[2..].parse().ok()?),
        _ => return None,
    };
    Some(sign * (h * 3600 + m * 60))
}

/// `{ OnCalendar=*-*-* 06:00:00 ; next_elapse=… }` (one or several) →
/// `["*-*-* 06:00:00"]`; monotonic ones keep their key: `OnBootUSec=15min`.
fn schedules(v: &str) -> Vec<String> {
    v.split('{')
        .filter_map(|part| {
            let spec = part.split(';').next()?.trim().trim_end_matches('}').trim();
            if spec.is_empty() {
                return None;
            }
            Some(match spec.strip_prefix("OnCalendar=") {
                Some(cal) => cal.trim().to_owned(),
                None => spec.replace("USec=", "Sec="),
            })
        })
        .collect()
}

/// `{ path=/usr/lib/apt/apt.systemd.daily ; argv[]=/usr/lib/apt/apt.systemd.daily update ; … }`
/// → `/usr/lib/apt/apt.systemd.daily update` (several joined with `; `).
fn exec_lines(v: &str) -> String {
    v.split('{')
        .filter_map(|part| {
            let a = part
                .split(" ; ")
                .find_map(|f| f.trim().strip_prefix("argv[]="))?;
            Some(a.trim().to_owned())
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// Parses the `timers` and `timer_services` sections.
pub fn parse(timers: &[&str], services: &[&str], offset_s: i32) -> Vec<TimerUnit> {
    let svc: HashMap<String, HashMap<&str, String>> = show_blocks(services)
        .into_iter()
        .filter_map(|b| Some((b.get("Id")?.clone(), b)))
        .collect();
    let mut out: Vec<TimerUnit> = show_blocks(timers)
        .into_iter()
        .filter_map(|b| {
            let name = b.get("Id")?.clone();
            if !name.ends_with(".timer") {
                return None;
            }
            let get = |k: &str| b.get(k).cloned().unwrap_or_default();
            let service = get("Unit");
            let s = svc.get(&service);
            let mut schedule = schedules(&get("TimersCalendar"));
            schedule.extend(schedules(&get("TimersMonotonic")));
            Some(TimerUnit {
                description: get("Description"),
                command: s
                    .and_then(|s| s.get("ExecStart"))
                    .map(|e| exec_lines(e))
                    .unwrap_or_default(),
                user: s.and_then(|s| s.get("User")).cloned().unwrap_or_default(),
                schedule,
                active_state: get("ActiveState"),
                unit_file_state: get("UnitFileState"),
                next_run: timestamp(&get("NextElapseUSecRealtime"), offset_s),
                last_run: timestamp(&get("LastTriggerUSec"), offset_s),
                last_result: s.and_then(|s| s.get("Result")).cloned().unwrap_or_default(),
                name,
                service,
            })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// `systemctl start <service>` / `enable --now` / `disable --now <timer>`.
pub fn action_script(def: &CommandDef, unit: &str) -> CoreResult<Script> {
    check_name("unit", unit)?;
    let c = Cmd::new("systemctl");
    let c = if std::ptr::eq(def, &TIMER_RUN) {
        c.flag("start").flag("--no-block")
    } else if std::ptr::eq(def, &TIMER_ENABLE) {
        c.flag("enable").flag("--now")
    } else {
        c.flag("disable").flag("--now")
    };
    Ok(Script::new().cmd(c.flag("--").operand(unit)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::sysadmin::{section, sections};

    #[test]
    fn timestamps_in_both_forms() {
        assert_eq!(timestamp("@1796724000", 0), Some(1_796_724_000_000));
        assert_eq!(timestamp("", 0), None);
        assert_eq!(timestamp("n/a", 0), None);
        assert_eq!(timestamp("@0", 0), None);
        assert_eq!(
            timestamp("Tue 2026-12-08 10:00:00 UTC", 0),
            Some(1_796_724_000_000)
        );
        // A named zone: the server's offset applies.
        assert_eq!(
            timestamp("Tue 2026-12-08 15:00:00 +05", 0),
            Some(1_796_724_000_000)
        );
        assert_eq!(
            timestamp("Tue 2026-12-08 15:00:00 PKT", 5 * 3600),
            Some(1_796_724_000_000)
        );
        assert_eq!(timestamp("garbage", 0), None);
        assert_eq!(numeric_zone("+0530"), Some(5 * 3600 + 30 * 60));
        assert_eq!(numeric_zone("-08:00"), Some(-8 * 3600));
        assert_eq!(numeric_zone("UTC"), None);
    }

    #[test]
    fn schedule_and_exec_fields() {
        assert_eq!(
            schedules(
                "{ OnCalendar=*-*-* 06,18:00:00 ; next_elapse=@1796724000 } { OnCalendar=Mon *-*-* 00:00:00 ; next_elapse=n/a }"
            ),
            ["*-*-* 06,18:00:00", "Mon *-*-* 00:00:00"]
        );
        assert_eq!(
            schedules(
                "{ OnBootUSec=15min ; next_elapse=0 } { OnUnitActiveUSec=1d ; next_elapse=0 }"
            ),
            ["OnBootSec=15min", "OnUnitActiveSec=1d"]
        );
        assert!(schedules("").is_empty());
        assert_eq!(
            exec_lines(
                "{ path=/usr/lib/apt/apt.systemd.daily ; argv[]=/usr/lib/apt/apt.systemd.daily update ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }"
            ),
            "/usr/lib/apt/apt.systemd.daily update"
        );
    }

    #[test]
    fn timers_of_a_real_ubuntu_host() {
        let out = include_str!("testdata/ubuntu2404/sched_host.txt");
        let s = sections(out);
        let t = parse(
            section(&s, "timers"),
            section(&s, "timer_services"),
            5 * 3600,
        );
        assert!(t.len() >= 3, "{t:?}");
        let apt = t.iter().find(|x| x.name == "apt-daily.timer").unwrap();
        assert_eq!(apt.service, "apt-daily.service");
        assert!(apt.command.contains("apt.systemd.daily"));
        assert!(!apt.schedule.is_empty());
        assert!(apt.next_run.is_some());
        assert!(t.iter().all(|x| x.name.ends_with(".timer")));
    }

    #[test]
    fn actions_name_the_unit_only() {
        assert_eq!(
            action_script(&TIMER_RUN, "apt-daily.service")
                .unwrap()
                .body(),
            "systemctl start --no-block -- apt-daily.service"
        );
        assert_eq!(
            action_script(&TIMER_ENABLE, "x.timer").unwrap().body(),
            "systemctl enable --now -- x.timer"
        );
        assert_eq!(
            action_script(&TIMER_DISABLE, "x.timer").unwrap().body(),
            "systemctl disable --now -- x.timer"
        );
        assert!(action_script(&TIMER_RUN, "a;b").is_err());
        assert!(action_script(&TIMER_RUN, "-x").is_err());
    }
}
