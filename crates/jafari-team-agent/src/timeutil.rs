//! Calendar arithmetic without a time-zone database: Unix seconds to and
//! from UTC dates, and the two timestamp shapes syslog writes.

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `(year, month, day)` of a day count since 1970-01-01.
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// `2026-12-09T10:11:12Z`.
pub fn format_utc(at: i64) -> String {
    let (y, m, d) = civil_from_days(at.div_euclid(86_400));
    let s = at.rem_euclid(86_400);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        s / 3600,
        s % 3600 / 60,
        s % 60
    )
}

fn number(s: &str, len: usize) -> Option<i64> {
    (s.len() == len && s.bytes().all(|b| b.is_ascii_digit()))
        .then(|| s.parse().ok())
        .flatten()
}

fn clock(s: &str) -> Option<i64> {
    let (h, m, sec) = (
        number(s.get(0..2)?, 2)?,
        number(s.get(3..5)?, 2)?,
        number(s.get(6..8)?, 2)?,
    );
    (s.as_bytes().get(2) == Some(&b':')
        && s.as_bytes().get(5) == Some(&b':')
        && h < 24
        && m < 60
        && sec < 61)
        .then_some(h * 3600 + m * 60 + sec)
}

/// `+0500`, `+05:00`, `-0330` or `Z` to seconds east of UTC.
pub fn parse_utc_offset(s: &str) -> Option<i64> {
    let s = s.trim();
    if s == "Z" || s == "z" {
        return Some(0);
    }
    let sign = match s.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let digits: String = s[1..].chars().filter(|c| *c != ':').collect();
    let (h, m) = (number(digits.get(0..2)?, 2)?, number(digits.get(2..4)?, 2)?);
    (digits.len() == 4 && h < 24 && m < 60).then_some(sign * (h * 3600 + m * 60))
}

/// RFC 3339 as rsyslog and journald export it:
/// `2026-12-09T10:11:12.123456+05:00`.
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    let date = s.get(0..10)?;
    let (y, m, d) = (
        number(date.get(0..4)?, 4)?,
        number(date.get(5..7)?, 2)?,
        number(date.get(8..10)?, 2)?,
    );
    if date.as_bytes()[4] != b'-' || date.as_bytes()[7] != b'-' {
        return None;
    }
    if !matches!(s.as_bytes().get(10), Some(b'T' | b't' | b' ')) {
        return None;
    }
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let secs = clock(s.get(11..19)?)?;
    let mut rest = s.get(19..)?;
    if let Some(fraction) = rest.strip_prefix('.') {
        let end = fraction
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(fraction.len());
        rest = &fraction[end..];
    }
    let offset = parse_utc_offset(rest)?;
    Some(days_from_civil(y, m, d) * 86_400 + secs - offset)
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// Traditional syslog time (`Dec  9 10:11:12`): local time without a year.
/// The year is the one that puts the line closest before `now`; the zone is
/// `utc_offset_secs` (what `date +%z` says on this server).
pub fn parse_syslog_time(
    month: &str,
    day: &str,
    time: &str,
    now: i64,
    utc_offset_secs: i64,
) -> Option<i64> {
    let month = i64::try_from(MONTHS.iter().position(|m| *m == month)?).ok()? + 1;
    let day: i64 = day.parse().ok().filter(|d| (1..=31).contains(d))?;
    let secs = clock(time)?;
    let (year, _, _) = civil_from_days((now + utc_offset_secs).div_euclid(86_400));
    let at = |y: i64| days_from_civil(y, month, day) * 86_400 + secs - utc_offset_secs;
    let this_year = at(year);
    // A line dated "in the future" by more than a day was written last year.
    Some(if this_year > now + 86_400 {
        at(year - 1)
    } else {
        this_year
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_round_trip() {
        for days in [-1, 0, 1, 59, 60, 365, 11_016, 20_797, 30_000] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m, d), days);
        }
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(days_from_civil(2000, 3, 1), 11_017);
    }

    #[test]
    fn formats_utc() {
        assert_eq!(format_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc(1_796_811_072), "2026-12-09T10:11:12Z");
    }

    #[test]
    fn rfc3339_with_fraction_and_offset() {
        assert_eq!(parse_rfc3339("2026-12-09T10:11:12Z"), Some(1_796_811_072));
        assert_eq!(
            parse_rfc3339("2026-12-09T15:11:12.123456+05:00"),
            Some(1_796_811_072)
        );
        assert_eq!(
            parse_rfc3339("2026-12-09T06:41:12.5-0330"),
            Some(1_796_811_072)
        );
        assert_eq!(parse_rfc3339("2026-12-09T10:11:12"), None);
        assert_eq!(parse_rfc3339("2026-13-09T10:11:12Z"), None);
        assert_eq!(parse_rfc3339("garbage"), None);
    }

    #[test]
    fn syslog_time_uses_the_local_zone_and_guesses_the_year() {
        let now = 1_796_811_072; // 2026-12-09T10:11:12Z
        assert_eq!(
            parse_syslog_time("Dec", "9", "15:11:12", now, 5 * 3600),
            Some(now)
        );
        // A December line read in January belongs to the previous year.
        let january = days_from_civil(2027, 1, 2) * 86_400;
        assert_eq!(
            parse_syslog_time("Dec", "31", "23:59:59", january, 0),
            Some(days_from_civil(2026, 12, 31) * 86_400 + 86_399)
        );
        assert_eq!(parse_syslog_time("Foo", "9", "15:11:12", now, 0), None);
        assert_eq!(parse_syslog_time("Dec", "9", "25:11:12", now, 0), None);
    }

    #[test]
    fn utc_offsets() {
        assert_eq!(parse_utc_offset("+0500\n"), Some(18_000));
        assert_eq!(parse_utc_offset("-03:30"), Some(-12_600));
        assert_eq!(parse_utc_offset("Z"), Some(0));
        assert_eq!(parse_utc_offset("0500"), None);
    }
}
