//! X.509 parsing on this side of the connection: the server only hands over
//! certificate bytes (PEM blocks or a DER file, never a private key), and
//! everything the Certificate Manager shows comes from here — typed, the
//! same on every distro, no `openssl x509 -text` scraping, and it works on a
//! server without OpenSSL at all.

use serde::Serialize;
use sha1::Digest as _;
use ts_rs::TS;
use x509_cert::certificate::{CertificateInner, Raw};
use x509_cert::der::asn1::Ia5String;
use x509_cert::der::{Decode, Encode, oid::ObjectIdentifier};
use x509_cert::ext::pkix::name::GeneralName;
use x509_cert::ext::pkix::{BasicConstraints, ExtendedKeyUsage, KeyUsage, SubjectAltName};

/// Lenient profile: real-world certificates with long or negative serials
/// are still shown (we display, we do not validate the encoding).
type Certificate = CertificateInner<Raw>;

/// Days before the end under which a certificate counts as expiring.
pub const EXPIRING_DAYS: i64 = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ValidityState {
    Valid,
    /// Fewer than [`EXPIRING_DAYS`] left.
    Expiring,
    Expired,
    NotYetValid,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CertInfo {
    /// RFC 4514 form (`CN=www.example.com,O=Example,C=KZ`).
    pub subject: String,
    pub issuer: String,
    pub common_name: Option<String>,
    pub issuer_common_name: Option<String>,
    /// `DNS:…`, `IP:…`, `email:…`, `URI:…`.
    pub subject_alt_names: Vec<String>,
    /// Hex, colon separated (`0A:1B:…`).
    pub serial: String,
    pub version: u8,
    #[ts(type = "number")]
    pub not_before: i64,
    #[ts(type = "number")]
    pub not_after: i64,
    /// Whole days until `not_after` at parse time (negative: expired).
    #[ts(type = "number")]
    pub days_left: i64,
    pub validity: ValidityState,
    pub sha256: String,
    pub sha1: String,
    pub signature_algorithm: String,
    pub signature_oid: String,
    pub public_key_algorithm: String,
    pub public_key_oid: String,
    pub public_key_bits: Option<u32>,
    /// Named curve of an EC key (`P-256` …).
    pub public_key_curve: Option<String>,
    /// `basicConstraints CA:TRUE`.
    pub is_ca: bool,
    /// Subject equals issuer.
    pub self_issued: bool,
    pub key_usage: Vec<String>,
    pub extended_key_usage: Vec<String>,
    /// A Russian GOST algorithm (signature or key): checking it needs a GOST
    /// provider on the server.
    pub gost: bool,
    /// The certificate itself (public data), for export.
    pub pem: String,
}

/// One OID → name table for what is worth naming; others show the OID.
const NAMES: &[(&str, &str)] = &[
    // Signature algorithms.
    ("1.2.840.113549.1.1.4", "md5WithRSAEncryption"),
    ("1.2.840.113549.1.1.5", "sha1WithRSAEncryption"),
    ("1.2.840.113549.1.1.14", "sha224WithRSAEncryption"),
    ("1.2.840.113549.1.1.11", "sha256WithRSAEncryption"),
    ("1.2.840.113549.1.1.12", "sha384WithRSAEncryption"),
    ("1.2.840.113549.1.1.13", "sha512WithRSAEncryption"),
    ("1.2.840.113549.1.1.10", "RSASSA-PSS"),
    ("1.2.840.10045.4.1", "ecdsa-with-SHA1"),
    ("1.2.840.10045.4.3.1", "ecdsa-with-SHA224"),
    ("1.2.840.10045.4.3.2", "ecdsa-with-SHA256"),
    ("1.2.840.10045.4.3.3", "ecdsa-with-SHA384"),
    ("1.2.840.10045.4.3.4", "ecdsa-with-SHA512"),
    ("1.2.840.10040.4.3", "dsa-with-SHA1"),
    ("2.16.840.1.101.3.4.3.2", "dsa-with-SHA256"),
    ("1.2.643.2.2.3", "GOST R 34.11-94 with GOST R 34.10-2001"),
    (
        "1.2.643.7.1.1.3.2",
        "GOST R 34.10-2012 (256) with GOST R 34.11-2012 (256)",
    ),
    (
        "1.2.643.7.1.1.3.3",
        "GOST R 34.10-2012 (512) with GOST R 34.11-2012 (512)",
    ),
    ("1.2.156.10197.1.501", "SM2-with-SM3"),
    // Public key algorithms.
    ("1.2.840.113549.1.1.1", "RSA"),
    ("1.2.840.10045.2.1", "EC"),
    ("1.2.840.10040.4.1", "DSA"),
    ("1.3.101.110", "X25519"),
    ("1.3.101.111", "X448"),
    ("1.3.101.112", "Ed25519"),
    ("1.3.101.113", "Ed448"),
    ("1.2.643.2.2.19", "GOST R 34.10-2001"),
    ("1.2.643.7.1.1.1.1", "GOST R 34.10-2012 (256)"),
    ("1.2.643.7.1.1.1.2", "GOST R 34.10-2012 (512)"),
    // Curves.
    ("1.2.840.10045.3.1.7", "P-256"),
    ("1.3.132.0.34", "P-384"),
    ("1.3.132.0.35", "P-521"),
    ("1.3.132.0.10", "secp256k1"),
    ("1.3.36.3.3.2.8.1.1.7", "brainpoolP256r1"),
    ("1.3.36.3.3.2.8.1.1.11", "brainpoolP384r1"),
    ("1.3.36.3.3.2.8.1.1.13", "brainpoolP512r1"),
    // Extended key usage.
    ("1.3.6.1.5.5.7.3.1", "serverAuth"),
    ("1.3.6.1.5.5.7.3.2", "clientAuth"),
    ("1.3.6.1.5.5.7.3.3", "codeSigning"),
    ("1.3.6.1.5.5.7.3.4", "emailProtection"),
    ("1.3.6.1.5.5.7.3.8", "timeStamping"),
    ("1.3.6.1.5.5.7.3.9", "OCSPSigning"),
    ("2.5.29.37.0", "anyExtendedKeyUsage"),
];

fn name_of(oid: &str) -> Option<&'static str> {
    NAMES.iter().find(|(o, _)| *o == oid).map(|(_, n)| *n)
}

fn named(oid: &ObjectIdentifier) -> String {
    let s = oid.to_string();
    name_of(&s).map_or(s, str::to_owned)
}

/// GOST OIDs live under 1.2.643 (Russian national arc).
pub fn is_gost_oid(oid: &str) -> bool {
    oid.starts_with("1.2.643.")
}

pub fn hex_colon(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 3);
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 {
            s.push(':');
        }
        s.push_str(&format!("{b:02X}"));
    }
    s
}

/// Bits of an unsigned big-endian integer (leading zero bytes ignored).
fn int_bits(bytes: &[u8]) -> u32 {
    let b: Vec<u8> = bytes.iter().copied().skip_while(|b| *b == 0).collect();
    match b.first() {
        None => 0,
        Some(first) => u32::try_from(b.len() * 8).unwrap_or(u32::MAX) - first.leading_zeros(),
    }
}

/// Reads one DER TLV: (tag, content, rest).
fn tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&len0, rest) = rest.split_first()?;
    let (len, rest) = if len0 < 0x80 {
        (usize::from(len0), rest)
    } else {
        let n = usize::from(len0 & 0x7f);
        if n == 0 || n > 4 || rest.len() < n {
            return None;
        }
        let len = rest[..n]
            .iter()
            .fold(0usize, |a, b| (a << 8) | usize::from(*b));
        (len, &rest[n..])
    };
    if rest.len() < len {
        return None;
    }
    Some((tag, &rest[..len], &rest[len..]))
}

/// Modulus size of a PKCS#1 `RSAPublicKey`.
fn rsa_bits(key: &[u8]) -> Option<u32> {
    let (0x30, seq, _) = tlv(key)? else {
        return None;
    };
    let (0x02, n, _) = tlv(seq)? else {
        return None;
    };
    Some(int_bits(n))
}

fn validity_state(now_ms: i64, not_before: i64, not_after: i64) -> (ValidityState, i64) {
    const DAY: i64 = 86_400_000;
    let days_left = (not_after - now_ms).div_euclid(DAY);
    let state = if now_ms < not_before {
        ValidityState::NotYetValid
    } else if now_ms > not_after {
        ValidityState::Expired
    } else if days_left < EXPIRING_DAYS {
        ValidityState::Expiring
    } else {
        ValidityState::Valid
    };
    (state, days_left)
}

fn millis(t: x509_cert::time::Time) -> i64 {
    i64::try_from(t.to_unix_duration().as_millis()).unwrap_or(i64::MAX)
}

fn common_name(name: &x509_cert::name::Name) -> Option<String> {
    name.common_name()
        .ok()
        .flatten()
        .map(|cn| cn.value().into_owned())
}

fn ia5(s: &Ia5String) -> String {
    s.as_str().to_owned()
}

fn general_name(n: &GeneralName) -> Option<String> {
    Some(match n {
        GeneralName::DnsName(s) => format!("DNS:{}", ia5(s)),
        GeneralName::Rfc822Name(s) => format!("email:{}", ia5(s)),
        GeneralName::UniformResourceIdentifier(s) => format!("URI:{}", ia5(s)),
        GeneralName::IpAddress(o) => {
            let b = o.as_bytes();
            let ip: std::net::IpAddr = match b.len() {
                4 => std::net::Ipv4Addr::new(b[0], b[1], b[2], b[3]).into(),
                16 => {
                    let mut a = [0u8; 16];
                    a.copy_from_slice(b);
                    std::net::Ipv6Addr::from(a).into()
                }
                _ => return Some(format!("IP:{}", hex_colon(b))),
            };
            format!("IP:{ip}")
        }
        GeneralName::DirectoryName(d) => format!("DirName:{d}"),
        GeneralName::RegisteredId(o) => format!("RID:{o}"),
        GeneralName::OtherName(o) => format!("othername:{}", o.type_id),
        GeneralName::EdiPartyName(_) => return None,
    })
}

type UsageBit = fn(&KeyUsage) -> bool;

const KEY_USAGES: &[(UsageBit, &str)] = &[
    (KeyUsage::digital_signature, "digitalSignature"),
    (KeyUsage::non_repudiation, "nonRepudiation"),
    (KeyUsage::key_encipherment, "keyEncipherment"),
    (KeyUsage::data_encipherment, "dataEncipherment"),
    (KeyUsage::key_agreement, "keyAgreement"),
    (KeyUsage::key_cert_sign, "keyCertSign"),
    (KeyUsage::crl_sign, "cRLSign"),
    (KeyUsage::encipher_only, "encipherOnly"),
    (KeyUsage::decipher_only, "decipherOnly"),
];

/// Parses one DER certificate. `now_ms` decides the validity state.
pub fn parse_der(der: &[u8], now_ms: i64) -> Result<CertInfo, String> {
    let cert = Certificate::from_der(der).map_err(|e| e.to_string())?;
    // The canonical encoding (a TRUSTED CERTIFICATE block carries trailing
    // aux data, and fingerprints are over the certificate alone).
    let der = cert.to_der().map_err(|e| e.to_string())?;
    let tbs = cert.tbs_certificate();
    let spki = tbs.subject_public_key_info();
    let key_oid = spki.algorithm.oid.to_string();
    let key_bytes = spki.subject_public_key.raw_bytes();
    let curve = spki
        .algorithm
        .parameters
        .as_ref()
        .and_then(|p| p.decode_as::<ObjectIdentifier>().ok())
        .map(|o| named(&o));
    let bits = match key_oid.as_str() {
        "1.2.840.113549.1.1.1" | "1.2.840.113549.1.1.10" => rsa_bits(key_bytes),
        "1.2.840.10045.2.1" => match curve.as_deref() {
            Some("P-256" | "secp256k1" | "brainpoolP256r1") => Some(256),
            Some("P-384" | "brainpoolP384r1") => Some(384),
            Some("P-521") => Some(521),
            Some("brainpoolP512r1") => Some(512),
            _ => None,
        },
        "1.3.101.112" | "1.3.101.110" => Some(256),
        "1.3.101.113" => Some(456),
        "1.3.101.111" => Some(448),
        "1.2.643.7.1.1.1.1" | "1.2.643.2.2.19" => Some(256),
        "1.2.643.7.1.1.1.2" => Some(512),
        _ => None,
    };
    // EC keys name their curve; for the others the parameter is not a name.
    let curve = if key_oid == "1.2.840.10045.2.1" {
        curve
    } else {
        None
    };
    let sig_oid = cert.signature_algorithm().oid.to_string();
    let validity = tbs.validity();
    let not_before = millis(validity.not_before);
    let not_after = millis(validity.not_after);
    let (state, days_left) = validity_state(now_ms, not_before, not_after);

    let san = tbs
        .get_extension::<SubjectAltName>()
        .ok()
        .flatten()
        .map(|(_, s)| s.0.iter().filter_map(general_name).collect())
        .unwrap_or_default();
    let is_ca = tbs
        .get_extension::<BasicConstraints>()
        .ok()
        .flatten()
        .is_some_and(|(_, b)| b.ca);
    let key_usage = tbs
        .get_extension::<KeyUsage>()
        .ok()
        .flatten()
        .map(|(_, ku)| {
            KEY_USAGES
                .iter()
                .filter(|(f, _)| f(&ku))
                .map(|(_, n)| (*n).to_owned())
                .collect()
        })
        .unwrap_or_default();
    let eku = tbs
        .get_extension::<ExtendedKeyUsage>()
        .ok()
        .flatten()
        .map(|(_, e)| e.0.iter().map(named).collect())
        .unwrap_or_default();
    let subject = tbs.subject().to_string();
    let issuer = tbs.issuer().to_string();
    let pem = x509_cert::der::pem::encode_string(
        "CERTIFICATE",
        x509_cert::der::pem::LineEnding::LF,
        &der,
    )
    .map_err(|e| e.to_string())?;
    Ok(CertInfo {
        self_issued: tbs.subject() == tbs.issuer(),
        common_name: common_name(tbs.subject()),
        issuer_common_name: common_name(tbs.issuer()),
        subject,
        issuer,
        subject_alt_names: san,
        serial: hex_colon(tbs.serial_number().as_bytes()),
        version: tbs.version() as u8 + 1,
        not_before,
        not_after,
        days_left,
        validity: state,
        sha256: hex_colon(&sha2::Sha256::digest(&der)),
        sha1: hex_colon(&sha1::Sha1::digest(&der)),
        signature_algorithm: name_of(&sig_oid).unwrap_or(&sig_oid).to_owned(),
        gost: is_gost_oid(&sig_oid) || is_gost_oid(&key_oid),
        signature_oid: sig_oid,
        public_key_algorithm: name_of(&key_oid).unwrap_or(&key_oid).to_owned(),
        public_key_oid: key_oid,
        public_key_bits: bits,
        public_key_curve: curve,
        is_ca,
        key_usage,
        extended_key_usage: eku,
        pem,
    })
}

/// Lenient base64 (whitespace skipped; stops at the first `=`).
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut acc = 0u32;
    let mut n = 0u8;
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b' ' | b'\t' | b'\r' | b'\n' => continue,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        n += 1;
        if n == 4 {
            out.extend_from_slice(&[(acc >> 16) as u8, (acc >> 8) as u8, acc as u8]);
            acc = 0;
            n = 0;
        }
    }
    match n {
        0 => {}
        2 => out.push((acc >> 4) as u8),
        3 => out.extend_from_slice(&[(acc >> 10) as u8, (acc >> 2) as u8]),
        _ => return None,
    }
    Some(out)
}

/// The certificate blocks of PEM text (`CERTIFICATE`, `X509 CERTIFICATE`,
/// `TRUSTED CERTIFICATE`), decoded. Other blocks (keys, CSRs) are skipped:
/// their content is never decoded. A broken block is reported by index.
pub fn pem_certificates(text: &str) -> (Vec<Vec<u8>>, Vec<String>) {
    let mut certs = Vec::new();
    let mut errors = Vec::new();
    let mut body: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(label) = line
            .strip_prefix("-----BEGIN ")
            .and_then(|l| l.strip_suffix("-----"))
        {
            body = matches!(
                label,
                "CERTIFICATE" | "X509 CERTIFICATE" | "TRUSTED CERTIFICATE"
            )
            .then(String::new);
            continue;
        }
        if line.starts_with("-----END ") {
            if let Some(b) = body.take() {
                match base64_decode(&b) {
                    Some(der) if !der.is_empty() => certs.push(der),
                    _ => errors.push(format!("block {} is not valid base64", certs.len() + 1)),
                }
            }
            continue;
        }
        if let Some(b) = body.as_mut() {
            b.push_str(line);
        }
    }
    (certs, errors)
}

/// Every certificate of PEM text, parsed; unreadable ones become errors.
pub fn parse_pem(text: &str, now_ms: i64) -> (Vec<CertInfo>, Vec<String>) {
    let (ders, mut errors) = pem_certificates(text);
    let mut out = Vec::with_capacity(ders.len());
    for (i, der) in ders.iter().enumerate() {
        match parse_der(der, now_ms) {
            Ok(c) => out.push(c),
            Err(e) => errors.push(format!("certificate {}: {e}", i + 1)),
        }
    }
    (out, errors)
}

/// How a host name matched (RFC 6125): through which SAN entry, or the
/// legacy Common Name when the certificate has no DNS names at all.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HostnameCheck {
    pub host: String,
    pub matches: bool,
    /// The name that matched (`DNS:*.example.com`, `IP:10.0.0.5`, `CN:…`).
    pub matched_by: Option<String>,
    /// Matched only through the Common Name (browsers ignore it).
    pub legacy_common_name: bool,
}

fn dns_matches(pattern: &str, host: &str) -> bool {
    let p = pattern.trim_end_matches('.').to_ascii_lowercase();
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if p.is_empty() || h.is_empty() {
        return false;
    }
    if let Some(rest) = p.strip_prefix("*.") {
        // The wildcard is the whole left-most label and stands for exactly
        // one label; `*.com`-style patterns (one label after it) never match.
        if !rest.contains('.') {
            return false;
        }
        return h
            .split_once('.')
            .is_some_and(|(first, tail)| !first.is_empty() && tail == rest);
    }
    !p.contains('*') && p == h
}

/// Whether `host` (a DNS name or an IP address) is covered by the certificate.
pub fn check_hostname(cert: &CertInfo, host: &str) -> HostnameCheck {
    let host = host.trim();
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let ip = bare.parse::<std::net::IpAddr>().ok();
    let found = cert.subject_alt_names.iter().find(|n| match ip {
        Some(ip) => {
            n.strip_prefix("IP:")
                .and_then(|v| v.parse::<std::net::IpAddr>().ok())
                == Some(ip)
        }
        None => n.strip_prefix("DNS:").is_some_and(|p| dns_matches(p, bare)),
    });
    let has_dns = cert.subject_alt_names.iter().any(|n| n.starts_with("DNS:"));
    let (matched_by, legacy) = match (found, ip, &cert.common_name) {
        (Some(n), _, _) => (Some(n.clone()), false),
        (None, None, Some(cn)) if !has_dns && dns_matches(cn, bare) => {
            (Some(format!("CN:{cn}")), true)
        }
        _ => (None, false),
    };
    HostnameCheck {
        host: host.to_owned(),
        matches: matched_by.is_some(),
        matched_by,
        legacy_common_name: legacy,
    }
}

/// The order of a chain from the leaf up (indexes into `certs`), and
/// whether it ends in a self-issued root.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChainOrder {
    pub order: Vec<u32>,
    /// Ends in a self-issued certificate (a root).
    pub complete: bool,
    /// Certificates that are not part of the chain from the leaf.
    pub unrelated: Vec<u32>,
}

/// Follows issuer → subject links from the leaf (the certificate nobody in
/// the set was issued by — or the first one).
pub fn order_chain(certs: &[CertInfo]) -> ChainOrder {
    if certs.is_empty() {
        return ChainOrder {
            order: vec![],
            complete: false,
            unrelated: vec![],
        };
    }
    let issues_another = |i: usize| {
        certs
            .iter()
            .enumerate()
            .any(|(j, c)| j != i && !c.self_issued && c.issuer == certs[i].subject)
    };
    let leaf = (0..certs.len())
        .find(|&i| !issues_another(i) && !certs[i].self_issued)
        .unwrap_or(0);
    let mut order = vec![leaf];
    let mut cur = leaf;
    while !certs[cur].self_issued {
        let next = certs
            .iter()
            .enumerate()
            .find(|(j, c)| !order.contains(j) && c.subject == certs[cur].issuer)
            .map(|(j, _)| j);
        match next {
            Some(n) => {
                order.push(n);
                cur = n;
            }
            None => break,
        }
    }
    let complete = certs[cur].self_issued;
    let to_u32 = |v: usize| u32::try_from(v).unwrap_or(u32::MAX);
    let unrelated = (0..certs.len())
        .filter(|i| !order.contains(i))
        .map(to_u32)
        .collect();
    ChainOrder {
        order: order.into_iter().map(to_u32).collect(),
        complete,
        unrelated,
    }
}

/// PEM certificate blocks back to DER for an export (anything that is not
/// a certificate is refused: a private key never leaves through here).
pub fn pem_to_der_list(pem: &str) -> Result<Vec<Vec<u8>>, String> {
    if pem.contains("PRIVATE KEY") {
        return Err("a private key is not exported".into());
    }
    let (ders, errors) = pem_certificates(pem);
    if let Some(e) = errors.into_iter().next() {
        return Err(e);
    }
    for d in &ders {
        Certificate::from_der(d).map_err(|e| e.to_string())?;
    }
    Ok(ders)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    // Generated with OpenSSL 3.0.13 for these tests (scratch CA, no secrets):
    // root EC P-384 → intermediate RSA 3072 → leaf EC P-256 with SANs.
    pub(crate) const LEAF: &str = include_str!("fixtures/leaf.pem");
    pub(crate) const FULLCHAIN: &str = include_str!("fixtures/fullchain.pem");
    const ROOT: &str = include_str!("fixtures/root.pem");
    const ED25519: &str = include_str!("fixtures/ed25519.pem");
    const CYRILLIC: &str = include_str!("fixtures/cyrillic-sha1.pem");
    const LEAF_DER: &[u8] = include_bytes!("fixtures/leaf.der");
    const LEAF_WITH_KEY: &str = include_str!("fixtures/leaf-with-key.pem");
    /// The first 40 certificates of Ubuntu 24.04 /etc/ssl/certs/ca-certificates.crt.
    const BUNDLE: &str = include_str!("fixtures/ca-bundle-ubuntu.crt");

    /// 2027-01-01 — inside every fixture's validity.
    const NOW: i64 = 1_798_761_600_000;

    #[test]
    fn leaf_fields() {
        let (c, e) = parse_pem(LEAF, NOW);
        assert!(e.is_empty(), "{e:?}");
        let c = &c[0];
        assert_eq!(c.common_name.as_deref(), Some("www.example.test"));
        assert_eq!(
            c.issuer_common_name.as_deref(),
            Some("Jafari Test Intermediate")
        );
        assert!(c.subject.contains("CN=www.example.test"), "{}", c.subject);
        // RFC 4514 escaping of the comma inside OU.
        assert!(c.subject.contains(r"OU=Ops\, Inc"), "{}", c.subject);
        assert_eq!(
            c.subject_alt_names,
            [
                "DNS:www.example.test",
                "DNS:*.api.example.test",
                "IP:10.0.0.5",
                "IP:2001:db8::1",
                "email:ops@example.test"
            ]
        );
        assert_eq!(c.version, 3);
        assert_eq!(c.public_key_algorithm, "EC");
        assert_eq!(c.public_key_curve.as_deref(), Some("P-256"));
        assert_eq!(c.public_key_bits, Some(256));
        assert_eq!(c.signature_algorithm, "sha256WithRSAEncryption");
        assert!(!c.is_ca && !c.self_issued && !c.gost);
        assert_eq!(c.key_usage, ["digitalSignature"]);
        assert_eq!(c.extended_key_usage, ["serverAuth", "clientAuth"]);
        assert_eq!(c.sha256.len(), 32 * 3 - 1);
        assert_eq!(c.validity, ValidityState::Valid);
        assert!(c.pem.starts_with("-----BEGIN CERTIFICATE-----\n"));
    }

    #[test]
    fn fingerprints_match_openssl() {
        // `openssl x509 -in leaf.pem -noout -fingerprint -sha256`
        let (c, _) = parse_pem(LEAF, NOW);
        assert_eq!(c[0].sha256, include_str!("fixtures/leaf.sha256").trim());
    }

    #[test]
    fn der_and_pem_are_the_same_certificate() {
        let der = parse_der(LEAF_DER, NOW).unwrap();
        let (pem, _) = parse_pem(LEAF, NOW);
        assert_eq!(der, pem[0]);
    }

    #[test]
    fn rsa_bits_root_and_other_algorithms() {
        let (chain, _) = parse_pem(FULLCHAIN, NOW);
        assert_eq!(chain.len(), 2);
        assert_eq!(chain[1].public_key_algorithm, "RSA");
        assert_eq!(chain[1].public_key_bits, Some(3072));
        assert_eq!(chain[1].signature_algorithm, "ecdsa-with-SHA384");
        assert!(chain[1].is_ca);
        assert_eq!(chain[1].key_usage, ["keyCertSign", "cRLSign"]);
        let (root, _) = parse_pem(ROOT, NOW);
        assert!(root[0].self_issued && root[0].is_ca);
        assert_eq!(root[0].public_key_curve.as_deref(), Some("P-384"));
        let (ed, _) = parse_pem(ED25519, NOW);
        assert_eq!(ed[0].public_key_algorithm, "Ed25519");
        assert_eq!(ed[0].signature_algorithm, "Ed25519");
        let (ru, _) = parse_pem(CYRILLIC, NOW);
        assert_eq!(ru[0].common_name.as_deref(), Some("ромашка.рф"));
        assert!(ru[0].subject.contains("O=ООО Ромашка"), "{}", ru[0].subject);
        assert_eq!(ru[0].signature_algorithm, "sha1WithRSAEncryption");
        assert_eq!(ru[0].public_key_bits, Some(2048));
    }

    #[test]
    fn validity_states() {
        let (c, _) = parse_pem(LEAF, NOW);
        let c = &c[0];
        let day = 86_400_000;
        assert_eq!(
            validity_state(c.not_before - 1, c.not_before, c.not_after).0,
            ValidityState::NotYetValid
        );
        assert_eq!(
            validity_state(c.not_after - 10 * day, c.not_before, c.not_after),
            (ValidityState::Expiring, 10)
        );
        let (s, days) = validity_state(c.not_after + day + 1, c.not_before, c.not_after);
        assert_eq!(s, ValidityState::Expired);
        assert!(days < 0);
    }

    #[test]
    fn a_key_in_the_file_is_skipped_not_decoded() {
        let (c, e) = parse_pem(LEAF_WITH_KEY, NOW);
        assert_eq!(c.len(), 1);
        assert!(e.is_empty());
        assert!(pem_to_der_list(LEAF_WITH_KEY).is_err());
        assert_eq!(pem_to_der_list(FULLCHAIN).unwrap().len(), 2);
    }

    #[test]
    fn broken_and_empty_input() {
        assert_eq!(parse_pem("", NOW).0.len(), 0);
        let (c, e) = parse_pem(
            "-----BEGIN CERTIFICATE-----\n%%%\n-----END CERTIFICATE-----\n",
            NOW,
        );
        assert!(c.is_empty());
        assert_eq!(e.len(), 1);
        // Truncated: the second half of a certificate is missing.
        let half = &LEAF[..LEAF.len() / 2];
        let cut = format!("{half}\n-----END CERTIFICATE-----\n");
        let (c, e) = parse_pem(&cut, NOW);
        assert!(c.is_empty());
        assert_eq!(e.len(), 1);
        assert!(parse_der(&[0x30, 0x03, 0x02, 0x01], NOW).is_err());
    }

    #[test]
    fn a_whole_system_bundle() {
        let (c, e) = parse_pem(BUNDLE, NOW);
        assert!(e.is_empty(), "{e:?}");
        assert!(c.len() == 40, "{}", c.len());
        assert!(c.iter().all(|c| c.self_issued || c.is_ca));
    }

    #[test]
    fn hostname_rules() {
        let (c, _) = parse_pem(LEAF, NOW);
        let c = &c[0];
        let ok = |h: &str| check_hostname(c, h).matches;
        assert!(ok("www.example.test"));
        assert!(ok("WWW.Example.Test."));
        assert!(ok("v1.api.example.test"));
        assert!(!ok("a.b.api.example.test"), "one label only");
        assert!(!ok("api.example.test"), "the wildcard needs a label");
        assert!(!ok("example.test"));
        assert!(ok("10.0.0.5"));
        assert!(ok("[2001:db8::1]"));
        assert!(!ok("10.0.0.6"));
        let m = check_hostname(c, "v1.api.example.test");
        assert_eq!(m.matched_by.as_deref(), Some("DNS:*.api.example.test"));
        // No SAN at all: the Common Name, flagged as legacy.
        let (ru, _) = parse_pem(CYRILLIC, NOW);
        let m = check_hostname(&ru[0], "ромашка.рф");
        assert!(m.matches && m.legacy_common_name);
        assert!(!dns_matches("*.com", "example.com"));
        assert!(!dns_matches("w*.example.com", "www.example.com"));
    }

    #[test]
    fn chain_order_from_any_order() {
        let (mut certs, _) = parse_pem(FULLCHAIN, NOW);
        let (root, _) = parse_pem(ROOT, NOW);
        let (ed, _) = parse_pem(ED25519, NOW);
        // root, intermediate, leaf, unrelated
        certs.reverse();
        certs.insert(0, root[0].clone());
        certs.push(ed[0].clone());
        let o = order_chain(&certs);
        assert_eq!(o.order, [2, 1, 0]);
        assert!(o.complete);
        assert_eq!(o.unrelated, [3]);
        let (only_leaf, _) = parse_pem(LEAF, NOW);
        let o = order_chain(&only_leaf);
        assert_eq!(o.order, [0]);
        assert!(!o.complete);
    }

    #[test]
    fn gost_oids_and_lenient_base64() {
        assert!(is_gost_oid("1.2.643.7.1.1.1.1"));
        assert!(!is_gost_oid("1.2.840.10045.2.1"));
        assert_eq!(
            name_of("1.2.643.7.1.1.1.2"),
            Some("GOST R 34.10-2012 (512)")
        );
        assert_eq!(base64_decode("aGk=").unwrap(), b"hi");
        assert_eq!(base64_decode("aG\r\nk=").unwrap(), b"hi");
        assert!(base64_decode("a").is_none());
        assert!(base64_decode("a$").is_none());
        assert_eq!(int_bits(&[0x00, 0x80, 0x00]), 16);
        assert_eq!(int_bits(&[]), 0);
    }
}
