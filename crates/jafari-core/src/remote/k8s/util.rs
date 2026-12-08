//! Small, dependency-free helpers for the Kubernetes parsers: RFC 3339
//! timestamps, resource quantities, base64, and the JSON getters the
//! parsers share.

use serde_json::Value;

/// `2024-05-01T10:00:00Z`, `2024-05-01T10:00:00.123456+03:00`, and Helm's
/// `2024-05-01 10:00:00.123456789 +0000 UTC` → milliseconds since the epoch.
pub fn timestamp_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> { s.get(r)?.parse::<i64>().ok() };
    let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (hour, min, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    let mut rest = &s[19..];
    let mut millis = 0i64;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let ms: String = frac[..digits]
            .chars()
            .chain("000".chars())
            .take(3)
            .collect();
        millis = ms.parse().ok()?;
        rest = &frac[digits..];
    }
    let rest = rest.trim_start();
    let offset_min: i64 = if rest.is_empty() || rest.starts_with(['Z', 'z']) {
        0
    } else {
        let sign = rest.chars().next().filter(|c| *c == '+' || *c == '-')?;
        let o: String = rest[1..].chars().filter(|c| *c != ':').take(4).collect();
        if o.len() != 4 || !o.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let v = o[..2].parse::<i64>().ok()? * 60 + o[2..].parse::<i64>().ok()?;
        if sign == '-' { -v } else { v }
    };
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + min * 60 + sec - offset_min * 60;
    Some(secs * 1000 + millis)
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// A Kubernetes resource quantity (`250m`, `1.5Gi`, `12251692Ki`, `2e3`) as
/// a plain number.
pub fn quantity(s: &str) -> Option<f64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let split = s
        .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == '+'))
        .unwrap_or(s.len());
    let (num, suffix) = s.split_at(split);
    let n: f64 = num.parse().ok()?;
    let mult = match suffix {
        "" => 1.0,
        "n" => 1e-9,
        "u" => 1e-6,
        "m" => 1e-3,
        "k" => 1e3,
        "M" => 1e6,
        "G" => 1e9,
        "T" => 1e12,
        "P" => 1e15,
        "E" => 1e18,
        "Ki" => 1024.0,
        "Mi" => 1024f64.powi(2),
        "Gi" => 1024f64.powi(3),
        "Ti" => 1024f64.powi(4),
        "Pi" => 1024f64.powi(5),
        "Ei" => 1024f64.powi(6),
        e if e.starts_with(['e', 'E']) => 10f64.powi(e[1..].parse().ok()?),
        _ => return None,
    };
    let v = n * mult;
    v.is_finite().then_some(v)
}

/// CPU quantity in millicores.
pub fn millicores(s: &str) -> Option<u64> {
    quantity(s)
        .filter(|v| *v >= 0.0)
        .map(|v| (v * 1000.0).round() as u64)
}

/// Memory/storage quantity in bytes.
pub fn bytes(s: &str) -> Option<u64> {
    quantity(s).filter(|v| *v >= 0.0).map(|v| v.round() as u64)
}

/// Standard base64 (padding optional, whitespace ignored).
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let mut buf = 0u32;
    let mut bits = 0u32;
    let mut padding = false;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                padding = true;
                continue;
            }
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        if padding {
            return None;
        }
        buf = (buf << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// Decoded length of a base64 value without decoding it.
pub fn base64_len(s: &str) -> u64 {
    let n = s.bytes().filter(|c| !c.is_ascii_whitespace()).count() as u64;
    let pad = s.bytes().rev().take_while(|c| *c == b'=').count() as u64;
    (n / 4 * 3
        + match n % 4 {
            2 => 1,
            3 => 2,
            _ => 0,
        })
    .saturating_sub(pad)
}

// ---- JSON getters ------------------------------------------------------------------

pub fn s(v: &Value, ptr: &str) -> Option<String> {
    v.pointer(ptr)
        .and_then(Value::as_str)
        .filter(|x| !x.is_empty())
        .map(str::to_owned)
}

pub fn str_or(v: &Value, ptr: &str, default: &str) -> String {
    s(v, ptr).unwrap_or_else(|| default.to_owned())
}

pub fn u(v: &Value, ptr: &str) -> Option<u64> {
    v.pointer(ptr).and_then(Value::as_u64)
}

pub fn u32_at(v: &Value, ptr: &str) -> u32 {
    u(v, ptr).map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX))
}

pub fn b(v: &Value, ptr: &str) -> bool {
    v.pointer(ptr).and_then(Value::as_bool).unwrap_or(false)
}

pub fn arr<'a>(v: &'a Value, ptr: &str) -> &'a [Value] {
    v.pointer(ptr)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

pub fn time(v: &Value, ptr: &str) -> Option<i64> {
    v.pointer(ptr)
        .and_then(Value::as_str)
        .and_then(timestamp_ms)
}

/// `k=v,k2=v2` of a string map (labels, selectors), keys sorted.
pub fn map_text(v: &Value, ptr: &str) -> String {
    let Some(m) = v.pointer(ptr).and_then(Value::as_object) else {
        return String::new();
    };
    let mut pairs: Vec<String> = m
        .iter()
        .map(|(k, v)| format!("{k}={}", v.as_str().unwrap_or_default()))
        .collect();
    pairs.sort();
    pairs.join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps() {
        assert_eq!(timestamp_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            timestamp_ms("2026-12-07T12:55:34Z"),
            Some(1_796_648_134_000)
        );
        assert_eq!(
            timestamp_ms("2026-12-07T12:55:34.336817Z"),
            Some(1_796_648_134_336)
        );
        assert_eq!(
            timestamp_ms("2026-12-07T15:55:34+03:00"),
            Some(1_796_648_134_000)
        );
        // Helm's Go time format.
        assert_eq!(
            timestamp_ms("2026-12-07 12:55:34.5 +0000 UTC"),
            Some(1_796_648_134_500)
        );
        assert_eq!(timestamp_ms("2000-02-29T00:00:00Z"), Some(951_782_400_000));
        for bad in [
            "",
            "null",
            "2026-13-01T00:00:00Z",
            "2026-12-07",
            "2026-12-07T12:55:34X",
        ] {
            assert_eq!(timestamp_ms(bad), None, "{bad}");
        }
    }

    #[test]
    fn quantities() {
        assert_eq!(millicores("4"), Some(4000));
        assert_eq!(millicores("250m"), Some(250));
        assert_eq!(millicores("1.5"), Some(1500));
        assert_eq!(millicores("120000n"), Some(0));
        assert_eq!(bytes("12251692Ki"), Some(12_545_732_608));
        assert_eq!(bytes("64Mi"), Some(64 * 1024 * 1024));
        assert_eq!(bytes("1G"), Some(1_000_000_000));
        assert_eq!(bytes("2e3"), Some(2000));
        assert_eq!(bytes("<unknown>"), None);
        assert_eq!(bytes("12Qi"), None);
        assert_eq!(bytes(""), None);
    }

    #[test]
    fn base64() {
        assert_eq!(base64_decode("czNjcjN0LVBAc3M=").unwrap(), b"s3cr3t-P@ss");
        assert_eq!(base64_decode("YWRtaW4=").unwrap(), b"admin");
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(
            base64_decode("0L/RgNC40LLQtdGC").unwrap(),
            "привет".as_bytes()
        );
        assert!(base64_decode("a$b").is_none());
        assert!(base64_decode("YQ==YQ==").is_none());
        assert_eq!(base64_len("czNjcjN0LVBAc3M="), 11);
        assert_eq!(base64_len("YWRtaW4="), 5);
        assert_eq!(base64_len("iVBORw0KGgo="), 8);
        assert_eq!(base64_len(""), 0);
    }
}
