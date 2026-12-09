//! Local account credentials: Argon2id password hashes and TOTP (RFC 6238).
//! Local accounts exist for installations without an identity provider and
//! always need the second factor (threat T14).

use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use sha1::{Digest, Sha1};

use crate::crypto::{self, CryptoError};

pub const MIN_PASSWORD_LEN: usize = 12;
pub const MAX_PASSWORD_LEN: usize = 256;
/// An admin hands this out once; the member replaces it at first login.
pub const MIN_INITIAL_PASSWORD_LEN: usize = 8;

// OWASP minimum for Argon2id: 19 MiB, 2 passes, 1 lane.
const M_KIB: u32 = 19_456;
const T_COST: u32 = 2;
const P_COST: u32 = 1;

fn argon(m: u32, t: u32, p: u32) -> Option<argon2::Argon2<'static>> {
    let params = argon2::Params::new(m, t, p, Some(32)).ok()?;
    Some(argon2::Argon2::new(
        argon2::Algorithm::Argon2id,
        argon2::Version::V0x13,
        params,
    ))
}

/// PHC string: `$argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>`. CPU-heavy: call
/// from `spawn_blocking`.
pub fn hash_password(password: &str) -> Result<String, CryptoError> {
    let salt = crypto::random_bytes::<16>()?;
    let mut out = [0u8; 32];
    argon(M_KIB, T_COST, P_COST)
        .ok_or(CryptoError::Kdf)?
        .hash_password_into(password.as_bytes(), &salt, &mut out)
        .map_err(|_| CryptoError::Kdf)?;
    Ok(format!(
        "$argon2id$v=19$m={M_KIB},t={T_COST},p={P_COST}${}${}",
        STANDARD_NO_PAD.encode(salt),
        STANDARD_NO_PAD.encode(out)
    ))
}

/// Constant-time in the hash comparison; `false` for any malformed input.
pub fn verify_password(password: &str, encoded: &str) -> bool {
    let parts: Vec<&str> = encoded.split('$').collect();
    if parts.len() != 6 || parts[1] != "argon2id" || parts[2] != "v=19" {
        return false;
    }
    let mut m = None;
    let mut t = None;
    let mut p = None;
    for kv in parts[3].split(',') {
        match kv.split_once('=') {
            Some(("m", v)) => m = v.parse::<u32>().ok(),
            Some(("t", v)) => t = v.parse::<u32>().ok(),
            Some(("p", v)) => p = v.parse::<u32>().ok(),
            _ => return false,
        }
    }
    let (Some(m), Some(t), Some(p)) = (m, t, p) else {
        return false;
    };
    // Stored parameters come from our own database, but never let a damaged
    // row ask for gigabytes of memory.
    if m > 1 << 20 || t > 16 || p > 8 {
        return false;
    }
    let (Ok(salt), Ok(expected)) = (
        STANDARD_NO_PAD.decode(parts[4]),
        STANDARD_NO_PAD.decode(parts[5]),
    ) else {
        return false;
    };
    let mut out = vec![0u8; expected.len()];
    let Some(argon) = argon(m, t, p) else {
        return false;
    };
    if expected.len() < 16
        || argon
            .hash_password_into(password.as_bytes(), &salt, &mut out)
            .is_err()
    {
        return false;
    }
    crypto::ct_eq(&out, &expected)
}

pub fn check_new_password(password: &str) -> Result<(), &'static str> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err("the password must be at least 12 characters");
    }
    if password.len() > MAX_PASSWORD_LEN {
        return Err("the password is too long");
    }
    Ok(())
}

// ───────────────────────── TOTP ─────────────────────────

pub const TOTP_STEP_SECS: i64 = 30;
const TOTP_DIGITS: u32 = 6;

fn hmac_sha1(key: &[u8], message: &[u8]) -> [u8; 20] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..20].copy_from_slice(&Sha1::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha1::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(message);
    let mut outer = Sha1::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// RFC 4226 HOTP value for one counter.
pub fn totp_code(secret: &[u8], step: i64) -> u32 {
    let mac = hmac_sha1(secret, &(step as u64).to_be_bytes());
    let offset = usize::from(mac[19] & 0x0f);
    let bin = u32::from_be_bytes([
        mac[offset] & 0x7f,
        mac[offset + 1],
        mac[offset + 2],
        mac[offset + 3],
    ]);
    bin % 10u32.pow(TOTP_DIGITS)
}

/// The time step a code is valid for, allowing one step of clock drift each
/// way. Steps up to `last_step` were used already and are refused (replay).
pub fn totp_verify(secret: &[u8], code: &str, now: i64, last_step: i64) -> Option<i64> {
    let code = code.trim();
    if code.len() != TOTP_DIGITS as usize || !code.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let current = now.div_euclid(TOTP_STEP_SECS);
    let mut found = None;
    for step in [current - 1, current, current + 1] {
        let expected = format!("{:06}", totp_code(secret, step));
        // No early exit: every candidate is compared.
        if crypto::ct_eq(expected.as_bytes(), code.as_bytes()) && step > last_step {
            found = found.or(Some(step));
        }
    }
    found
}

/// `otpauth://` URI an authenticator app imports (as text or a QR code).
pub fn otpauth_url(issuer: &str, account: &str, secret_base32: &str) -> String {
    let enc = |s: &str| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
    let label = format!("{issuer}:{account}");
    format!(
        "otpauth://totp/{}?secret={secret_base32}&issuer={}&algorithm=SHA1&digits=6&period=30",
        enc(&label).replace('+', "%20"),
        enc(issuer).replace('+', "%20"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_round_trip() {
        let h = hash_password("correct horse battery").unwrap();
        assert!(h.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(verify_password("correct horse battery", &h));
        assert!(!verify_password("correct horse batterz", &h));
        assert!(!verify_password("x", "garbage"));
        assert!(!verify_password(
            "x",
            "$argon2id$v=19$m=99999999,t=2,p=1$AAAA$AAAA"
        ));
        assert_ne!(h, hash_password("correct horse battery").unwrap());
    }

    #[test]
    fn hmac_sha1_rfc2202() {
        assert_eq!(
            hex::encode(hmac_sha1(&[0x0b; 20], b"Hi There")),
            "b617318655057264e28bc0b6fb378c8ef146be00"
        );
        assert_eq!(
            hex::encode(hmac_sha1(b"Jefe", b"what do ya want for nothing?")),
            "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79"
        );
        assert_eq!(
            hex::encode(hmac_sha1(
                &[0xaa; 80],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "aa4ae5e15272d00e95705637ce8a3b55ed402112"
        );
    }

    #[test]
    fn totp_rfc6238_vectors() {
        // RFC 6238 appendix B (SHA-1), truncated to 6 digits.
        let secret = b"12345678901234567890";
        for (time, code) in [
            (59i64, 287_082u32),
            (1_111_111_109, 81_804),
            (1_111_111_111, 50_471),
            (1_234_567_890, 5_924),
            (2_000_000_000, 279_037),
        ] {
            assert_eq!(totp_code(secret, time / 30), code, "t={time}");
        }
    }

    #[test]
    fn totp_window_and_replay() {
        let secret = b"12345678901234567890";
        let now = 1_800_000_015;
        let step = now / 30;
        let code = format!("{:06}", totp_code(secret, step));
        assert_eq!(totp_verify(secret, &code, now, 0), Some(step));
        assert_eq!(totp_verify(secret, &code, now + 30, 0), Some(step), "drift");
        assert_eq!(totp_verify(secret, &code, now + 90, 0), None, "too old");
        assert_eq!(totp_verify(secret, &code, now, step), None, "replayed");
        assert_eq!(totp_verify(secret, "12345", now, 0), None);
        assert_eq!(totp_verify(secret, "abcdef", now, 0), None);
    }

    #[test]
    fn otpauth_url_is_escaped() {
        let u = otpauth_url("Acme Team", "alice@acme.test", "ABC");
        assert_eq!(
            u,
            "otpauth://totp/Acme%20Team%3Aalice%40acme.test?secret=ABC&issuer=Acme%20Team&algorithm=SHA1&digits=6&period=30"
        );
    }

    #[test]
    fn new_password_rules() {
        assert!(check_new_password("short").is_err());
        assert!(check_new_password("long enough pw").is_ok());
        assert!(check_new_password(&"x".repeat(300)).is_err());
    }
}
