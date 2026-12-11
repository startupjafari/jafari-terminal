//! Reader of an OpenSSH KRL (PROTOCOL.krl, format 1).
//!
//! Two uses:
//!
//! - [`check`], before a list becomes sshd's `RevokedKeys`: sshd refuses
//!   **every** public-key login when that file is unreadable, so garbage
//!   must never reach it.
//! - [`read`], to know *what* is revoked: after a newer list is applied the
//!   agent ends the live sessions that were authenticated with a credential
//!   on it ([`crate::terminate`]).
//!
//! The subset understood is the one the Team Server writes
//! (`jafari_team_ca::Krl::encode`) plus its close relatives: per CA, serial
//! lists, serial ranges, serial bitmaps and key ids; explicit keys; SHA-256
//! key fingerprints. Sections that cannot be compared with what sshd logs
//! at a login (SHA-1 fingerprints, extensions) are counted in
//! [`Revocations::skipped`] and otherwise ignored — the agent then ends
//! fewer sessions than sshd would refuse logins, never more.

use std::collections::BTreeSet;

use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use sha2::{Digest, Sha256};

const MAGIC: [u8; 8] = *b"SSHKRL\n\0";
const SECTION_CERTIFICATES: u8 = 1;
const SECTION_EXPLICIT_KEY: u8 = 2;
const SECTION_FINGERPRINT_SHA1: u8 = 3;
const SECTION_SIGNATURE: u8 = 4;
const SECTION_FINGERPRINT_SHA256: u8 = 5;
const SECTION_EXTENSION: u8 = 255;
const CERT_SERIAL_LIST: u8 = 0x20;
const CERT_SERIAL_RANGE: u8 = 0x21;
const CERT_SERIAL_BITMAP: u8 = 0x22;
const CERT_KEY_ID: u8 = 0x23;
const CERT_EXTENSION: u8 = 0x39;
/// A bitmap may not expand into more serials than this (sshd's own bound is
/// far higher; the Team Server never writes bitmaps).
const BITMAP_BITS_MAX: usize = 1 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KrlInfo {
    /// `krl_version` of the header.
    pub version: u64,
    pub sections: usize,
}

/// `SHA256:<base64 without padding>` of a key blob — the text sshd logs for
/// the key of a login and for the CA of its certificate.
pub fn fingerprint(blob: &[u8]) -> String {
    format!("SHA256:{}", STANDARD_NO_PAD.encode(Sha256::digest(blob)))
}

/// Certificates revoked under one CA.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RevokedCerts {
    /// Fingerprint of the CA key; `None` when the section names no CA and
    /// so applies to certificates of every CA.
    pub ca_fingerprint: Option<String>,
    /// Sorted, without duplicates.
    pub serials: Vec<u64>,
    /// Inclusive `(low, high)`.
    pub ranges: Vec<(u64, u64)>,
    pub key_ids: BTreeSet<String>,
}

impl RevokedCerts {
    fn covers_ca(&self, ca_fingerprint: &str) -> bool {
        match &self.ca_fingerprint {
            None => true,
            // A login whose CA is unknown is never matched to a named CA.
            Some(fp) => !ca_fingerprint.is_empty() && fp == ca_fingerprint,
        }
    }

    pub fn has_serial(&self, serial: u64) -> bool {
        self.serials.binary_search(&serial).is_ok()
            || self
                .ranges
                .iter()
                .any(|(low, high)| (*low..=*high).contains(&serial))
    }
}

/// Everything a KRL revokes, in the terms of sshd's login line.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Revocations {
    pub version: u64,
    /// One entry per certificate section (one per CA; two during a rotation).
    pub cas: Vec<RevokedCerts>,
    /// Fingerprints of keys revoked outright (device keys), from explicit
    /// key sections and SHA-256 fingerprint sections.
    pub key_fingerprints: BTreeSet<String>,
    /// Sections and sub-sections that were structurally fine but hold
    /// nothing the agent can compare with a login.
    pub skipped: usize,
    sections: usize,
}

/// The credential of a login, as sshd logged it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Credential<'a> {
    /// `SHA256:…` of the key (for a certificate: of the key it certifies).
    pub key_fingerprint: &'a str,
    /// `SHA256:…` of the certificate's CA; empty without a certificate.
    pub ca_fingerprint: &'a str,
    /// Empty without a certificate.
    pub key_id: &'a str,
    pub serial: Option<u64>,
}

/// Why a credential is on the list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Revoked {
    Serial(u64),
    KeyId(String),
    Key(String),
}

impl std::fmt::Display for Revoked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Serial(serial) => write!(f, "certificate serial {serial} revoked"),
            Self::KeyId(_) => write!(f, "certificate key id revoked"),
            Self::Key(fp) => write!(f, "key {fp} revoked"),
        }
    }
}

impl Revocations {
    pub fn is_empty(&self) -> bool {
        self.key_fingerprints.is_empty()
            && self
                .cas
                .iter()
                .all(|c| c.serials.is_empty() && c.ranges.is_empty() && c.key_ids.is_empty())
    }

    /// Is this credential revoked? A certificate is matched by serial and
    /// key id only under its own CA; any login is matched by its key.
    pub fn find(&self, cred: &Credential<'_>) -> Option<Revoked> {
        let is_cert = !cred.key_id.is_empty() || cred.serial.is_some();
        if is_cert {
            for ca in self.cas.iter().filter(|c| c.covers_ca(cred.ca_fingerprint)) {
                // sshd does not revoke serial 0 by serial ("not set").
                if let Some(serial) = cred.serial.filter(|s| *s != 0 && ca.has_serial(*s)) {
                    return Some(Revoked::Serial(serial));
                }
                if !cred.key_id.is_empty() && ca.key_ids.contains(cred.key_id) {
                    return Some(Revoked::KeyId(cred.key_id.to_owned()));
                }
            }
        }
        (!cred.key_fingerprint.is_empty() && self.key_fingerprints.contains(cred.key_fingerprint))
            .then(|| Revoked::Key(cred.key_fingerprint.to_owned()))
    }
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.0.len() < n {
            return Err("truncated".into());
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Ok(head)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn u64(&mut self) -> Result<u64, String> {
        let b = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(b);
        Ok(u64::from_be_bytes(a))
    }
    fn string(&mut self) -> Result<&'a [u8], String> {
        let len = usize::try_from(self.u32()?).map_err(|_| "length overflow".to_owned())?;
        self.take(len)
    }
}

/// One certificate section: CA key, reserved, then sub-sections.
fn read_certificates(body: &[u8], skipped: &mut usize) -> Result<RevokedCerts, String> {
    let mut r = Reader(body);
    let ca_key = r.string()?;
    let _reserved = r.string()?;
    let mut certs = RevokedCerts {
        ca_fingerprint: (!ca_key.is_empty()).then(|| fingerprint(ca_key)),
        ..Default::default()
    };
    while !r.0.is_empty() {
        let kind = r.u8()?;
        let mut sub = Reader(r.string()?);
        match kind {
            CERT_SERIAL_LIST => {
                if sub.0.len() % 8 != 0 {
                    return Err("serial list is not a whole number of serials".into());
                }
                while !sub.0.is_empty() {
                    certs.serials.push(sub.u64()?);
                }
            }
            CERT_SERIAL_RANGE => {
                let (low, high) = (sub.u64()?, sub.u64()?);
                if !sub.0.is_empty() || low > high {
                    return Err("bad serial range".into());
                }
                certs.ranges.push((low, high));
            }
            CERT_SERIAL_BITMAP => {
                let offset = sub.u64()?;
                // mpint: big-endian, bit 0 is the lowest bit of the last byte.
                let bits = sub.string()?;
                if !sub.0.is_empty() {
                    return Err("bad serial bitmap".into());
                }
                if bits.len().saturating_mul(8) > BITMAP_BITS_MAX {
                    return Err("serial bitmap is too large".into());
                }
                for (i, byte) in bits.iter().rev().enumerate() {
                    for bit in 0..8u64 {
                        if byte & (1 << bit) != 0 {
                            let serial = offset
                                .checked_add(i as u64 * 8 + bit)
                                .ok_or("serial bitmap overflows")?;
                            certs.serials.push(serial);
                        }
                    }
                }
            }
            CERT_KEY_ID => {
                while !sub.0.is_empty() {
                    let id = std::str::from_utf8(sub.string()?)
                        .map_err(|_| "key id is not UTF-8".to_owned())?;
                    certs.key_ids.insert(id.to_owned());
                }
            }
            CERT_EXTENSION => *skipped += 1,
            other => return Err(format!("unknown certificate sub-section type {other}")),
        }
    }
    certs.serials.sort_unstable();
    certs.serials.dedup();
    Ok(certs)
}

/// Reads the header and every section; the file must end exactly at a
/// section boundary and every section must be well formed.
pub fn read(bytes: &[u8]) -> Result<Revocations, String> {
    let mut r = Reader(bytes);
    if r.take(8)
        .map_err(|_| "shorter than a KRL header".to_owned())?
        != MAGIC
    {
        return Err("not an OpenSSH KRL (bad magic)".into());
    }
    let format = r.u32()?;
    if format != 1 {
        return Err(format!("unsupported KRL format version {format}"));
    }
    let mut out = Revocations {
        version: r.u64()?,
        ..Default::default()
    };
    let _generated = r.u64()?;
    let _flags = r.u64()?;
    let _reserved = r.string()?;
    let _comment = r.string()?;
    while !r.0.is_empty() {
        let kind = r.u8()?;
        let body = r.string()?;
        match kind {
            SECTION_CERTIFICATES => {
                let certs = read_certificates(body, &mut out.skipped)
                    .map_err(|e| format!("certificate section: {e}"))?;
                out.cas.push(certs);
            }
            SECTION_EXPLICIT_KEY => {
                let mut keys = Reader(body);
                while !keys.0.is_empty() {
                    let blob = keys
                        .string()
                        .map_err(|e| format!("explicit key section: {e}"))?;
                    out.key_fingerprints.insert(fingerprint(blob));
                }
            }
            SECTION_FINGERPRINT_SHA256 => {
                let mut hashes = Reader(body);
                while !hashes.0.is_empty() {
                    let hash = hashes
                        .string()
                        .map_err(|e| format!("fingerprint section: {e}"))?;
                    if hash.len() != 32 {
                        return Err("fingerprint section: not a SHA-256 hash".into());
                    }
                    out.key_fingerprints
                        .insert(format!("SHA256:{}", STANDARD_NO_PAD.encode(hash)));
                }
            }
            SECTION_FINGERPRINT_SHA1 | SECTION_EXTENSION => out.skipped += 1,
            SECTION_SIGNATURE => {
                // `string signature_key` is the body; the signature follows.
                r.string()?;
                out.skipped += 1;
            }
            other => return Err(format!("unknown KRL section type {other}")),
        }
        out.sections += 1;
    }
    Ok(out)
}

/// Structural check: [`read`] without keeping what it found.
pub fn check(bytes: &[u8]) -> Result<KrlInfo, String> {
    read(bytes).map(|r| KrlInfo {
        version: r.version,
        sections: r.sections,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use jafari_team_ca::{CaRevocations, Krl};

    #[test]
    fn accepts_what_the_team_ca_encodes() {
        let empty = Krl {
            version: 7,
            comment: "acme".into(),
            ..Default::default()
        };
        assert_eq!(
            check(&empty.encode(1_700_000_000)).unwrap(),
            KrlInfo {
                version: 7,
                sections: 0
            }
        );
        let full = Krl {
            version: 9,
            comment: String::new(),
            cas: vec![CaRevocations {
                ca_key: vec![1, 2, 3],
                serials: vec![1001, 5],
                key_ids: vec!["bob@acme/laptop/3".into()],
            }],
            keys: vec![vec![9; 51]],
        };
        assert_eq!(
            check(&full.encode(0)).unwrap(),
            KrlInfo {
                version: 9,
                sections: 2
            }
        );
    }

    #[test]
    fn refuses_garbage_truncation_and_trailing_bytes() {
        assert!(check(b"").is_err());
        assert!(check(b"not a krl at all, definitely").is_err());
        let good = Krl {
            version: 1,
            cas: vec![CaRevocations {
                ca_key: vec![1],
                serials: vec![1],
                key_ids: vec![],
            }],
            ..Default::default()
        }
        .encode(0);
        assert!(check(&good[..good.len() - 1]).is_err());
        let mut trailing = good.clone();
        trailing.push(0xff);
        assert!(check(&trailing).is_err());
        let mut format2 = good;
        format2[11] = 2;
        assert!(check(&format2).is_err());
    }

    fn blob(seed: u8) -> Vec<u8> {
        // Shaped like an ed25519 key blob; only its bytes matter here.
        let mut b = vec![0, 0, 0, 11];
        b.extend_from_slice(b"ssh-ed25519");
        b.extend_from_slice(&[0, 0, 0, 32]);
        b.extend_from_slice(&[seed; 32]);
        b
    }

    fn cert<'a>(ca: &'a str, key: &'a str, key_id: &'a str, serial: u64) -> Credential<'a> {
        Credential {
            key_fingerprint: key,
            ca_fingerprint: ca,
            key_id,
            serial: Some(serial),
        }
    }

    #[test]
    fn reads_serials_key_ids_and_keys_of_two_cas() {
        let (ca1, ca2, device) = (blob(1), blob(2), blob(9));
        let krl = Krl {
            version: 12,
            comment: "acme".into(),
            cas: vec![
                CaRevocations {
                    ca_key: ca1.clone(),
                    serials: vec![1001, 5, 1001],
                    key_ids: vec!["bob@acme/laptop/3".into()],
                },
                CaRevocations {
                    ca_key: ca2.clone(),
                    serials: vec![7],
                    key_ids: vec![],
                },
            ],
            keys: vec![device.clone()],
        };
        let r = read(&krl.encode(1_800_000_000)).unwrap();
        assert_eq!(r.version, 12);
        assert_eq!(r.cas.len(), 2);
        assert_eq!(r.cas[0].serials, [5, 1001]);
        assert_eq!(r.skipped, 0);
        assert!(!r.is_empty());
        let (fp1, fp2, fpd) = (fingerprint(&ca1), fingerprint(&ca2), fingerprint(&device));
        assert!(fp1.starts_with("SHA256:") && fp1.len() == 50 && !fp1.ends_with('='));

        // A serial counts under its own CA only.
        assert_eq!(
            r.find(&cert(&fp1, "SHA256:x", "alice@acme/l/1001", 1001)),
            Some(Revoked::Serial(1001))
        );
        assert_eq!(
            r.find(&cert(&fp2, "SHA256:x", "alice@acme/l/1001", 1001)),
            None
        );
        assert_eq!(
            r.find(&cert(&fp2, "SHA256:x", "carol@acme/l/7", 7)),
            Some(Revoked::Serial(7))
        );
        assert_eq!(r.find(&cert(&fp1, "SHA256:x", "carol@acme/l/7", 7)), None);
        // A certificate whose CA the log did not name matches no CA section.
        assert_eq!(
            r.find(&cert("", "SHA256:x", "alice@acme/l/1001", 1001)),
            None
        );
        // Key id, under its CA.
        assert_eq!(
            r.find(&cert(&fp1, "SHA256:x", "bob@acme/laptop/3", 3)),
            Some(Revoked::KeyId("bob@acme/laptop/3".into()))
        );
        assert_eq!(
            r.find(&cert(&fp2, "SHA256:x", "bob@acme/laptop/3", 3)),
            None
        );
        // The device key, whatever certificate was made for it — and a
        // plain-key login with it.
        assert_eq!(
            r.find(&cert(&fp2, &fpd, "dave@acme/l/40", 40)),
            Some(Revoked::Key(fpd.clone()))
        );
        assert_eq!(
            r.find(&Credential {
                key_fingerprint: &fpd,
                ..Default::default()
            }),
            Some(Revoked::Key(fpd.clone()))
        );
        // Unrelated logins.
        assert_eq!(r.find(&cert(&fp1, "SHA256:x", "erin@acme/l/8", 8)), None);
        assert_eq!(r.find(&Credential::default()), None);
        // A password login has no serial: serial lists never match it.
        assert_eq!(
            r.find(&Credential {
                key_fingerprint: "",
                ca_fingerprint: &fp1,
                key_id: "",
                serial: None
            }),
            None
        );
    }

    #[test]
    fn an_empty_list_revokes_nothing() {
        let r = read(
            &Krl {
                version: 3,
                ..Default::default()
            }
            .encode(0),
        )
        .unwrap();
        assert!(r.is_empty() && r.cas.is_empty());
        assert_eq!(r.find(&cert("SHA256:a", "SHA256:b", "x", 1)), None);
    }

    /// Sections the Team Server does not write but `ssh-keygen -k` does.
    #[test]
    fn reads_ranges_bitmaps_and_fingerprint_sections() {
        let mut bytes = Krl {
            version: 1,
            ..Default::default()
        }
        .encode(0);
        let string = |out: &mut Vec<u8>, b: &[u8]| {
            out.extend_from_slice(&(b.len() as u32).to_be_bytes());
            out.extend_from_slice(b);
        };
        let mut sec = Vec::new();
        string(&mut sec, b""); // no CA: every CA
        string(&mut sec, b"");
        sec.push(CERT_SERIAL_RANGE);
        string(
            &mut sec,
            &[100u64.to_be_bytes(), 200u64.to_be_bytes()].concat(),
        );
        sec.push(CERT_SERIAL_BITMAP);
        let mut bitmap = 1000u64.to_be_bytes().to_vec();
        string(&mut bitmap, &[0b0000_0001, 0b0000_0101]); // bits 0, 2, 8
        string(&mut sec, &bitmap);
        bytes.push(SECTION_CERTIFICATES);
        string(&mut bytes, &sec);
        let mut hashes = Vec::new();
        string(&mut hashes, &[7u8; 32]);
        bytes.push(SECTION_FINGERPRINT_SHA256);
        string(&mut bytes, &hashes);
        let mut sha1 = Vec::new();
        string(&mut sha1, &[7u8; 20]);
        bytes.push(SECTION_FINGERPRINT_SHA1);
        string(&mut bytes, &sha1);

        let r = read(&bytes).unwrap();
        assert_eq!(r.cas[0].ca_fingerprint, None);
        assert_eq!(r.cas[0].serials, [1000, 1002, 1008]);
        assert_eq!(r.skipped, 1);
        for (serial, revoked) in [
            (99, false),
            (100, true),
            (200, true),
            (201, false),
            (1002, true),
        ] {
            assert_eq!(
                r.find(&cert("SHA256:any", "SHA256:x", "id", serial))
                    .is_some(),
                revoked,
                "{serial}"
            );
        }
        let fp = format!("SHA256:{}", STANDARD_NO_PAD.encode([7u8; 32]));
        assert!(r.find(&cert("", &fp, "", 0)).is_some());
        assert_eq!(check(&bytes).unwrap().sections, 3);
    }

    #[test]
    fn a_damaged_section_is_refused_not_half_read() {
        let good = Krl {
            version: 1,
            cas: vec![CaRevocations {
                ca_key: vec![1],
                serials: vec![1, 2],
                key_ids: vec!["a".into()],
            }],
            keys: vec![vec![3; 8]],
            comment: String::new(),
        }
        .encode(0);
        assert!(read(&good).is_ok());
        // Every single-byte length corruption inside the sections either
        // fails or still parses to the end; none panics.
        for i in 44..good.len() {
            let mut bad = good.clone();
            bad[i] = bad[i].wrapping_add(1);
            let _ = read(&bad);
        }
        // A serial list cut to 7 bytes.
        let mut bytes = Krl {
            version: 1,
            ..Default::default()
        }
        .encode(0);
        let mut sec = vec![0, 0, 0, 0, 0, 0, 0, 0, CERT_SERIAL_LIST, 0, 0, 0, 7];
        sec.extend_from_slice(&[0; 7]);
        bytes.push(SECTION_CERTIFICATES);
        bytes.extend_from_slice(&(sec.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&sec);
        assert!(read(&bytes).unwrap_err().contains("serial list"));
    }
}
