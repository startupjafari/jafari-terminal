//! Parsers for what the certificate scripts print (marker sections, OpenSSL
//! and keytool text). Certificates themselves are always decoded by
//! [`super::x509`] from their PEM blocks — tool text only supplies what the
//! bytes cannot (aliases, verify results, the negotiated protocol).

use std::collections::HashMap;

use serde::Serialize;
use ts_rs::TS;

use super::x509::{self, CertInfo, ChainOrder, HostnameCheck};

/// Lines of each `@marker` section (a marker is a line `@word`).
fn sections(output: &str) -> HashMap<&str, Vec<&str>> {
    let mut map: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut current: Option<&str> = None;
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(m) = line.strip_prefix('@')
            && !m.is_empty()
            && m.chars().all(|c| c.is_ascii_alphanumeric())
        {
            current = Some(m);
            map.entry(m).or_default();
            continue;
        }
        if let Some(c) = current {
            map.entry(c).or_default().push(line);
        }
    }
    map
}

fn first<'a>(s: &HashMap<&str, Vec<&'a str>>, key: &str) -> Option<&'a str> {
    s.get(key)
        .and_then(|v| v.iter().find(|l| !l.trim().is_empty()))
        .map(|l| l.trim())
}

fn joined(s: &HashMap<&str, Vec<&str>>, key: &str) -> String {
    s.get(key).map(|v| v.join("\n")).unwrap_or_default()
}

/// OpenSSL's and keytool's ways of saying the password is wrong.
pub fn wrong_password(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("invalid password")
        || t.contains("password was incorrect")
        || t.contains("bad decrypt")
        || t.contains("mac verify failure")
        || t.contains("bad password read")
}

// ---- scan ----

/// What a file's name says it is (the content decides in `inspect`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CertFileKind {
    Pem,
    Der,
    Pkcs12,
    Jks,
    /// A private key file (`.key`): listed, never read.
    Key,
    /// A system trust bundle (`ca-certificates.crt` …).
    Bundle,
    /// A Java trust store (`cacerts`).
    Truststore,
    Unknown,
    /// Not there (inspect).
    Missing,
    /// A directory or a device (inspect).
    NotFile,
    /// No read permission (inspect).
    Denied,
    /// A DER private key (inspect: never decoded).
    DerKey,
    /// JCEKS (inspect).
    Jceks,
}

fn kind_by_name(path: &str) -> CertFileKind {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    if matches!(
        name.as_str(),
        "ca-certificates.crt"
            | "ca-bundle.crt"
            | "cert.pem"
            | "ca-bundle.pem"
            | "tls-ca-bundle.pem"
    ) {
        return CertFileKind::Bundle;
    }
    if name == "cacerts" || name.ends_with(".truststore") {
        return CertFileKind::Truststore;
    }
    match name.rsplit_once('.').map(|(_, e)| e) {
        Some("pem" | "crt") => CertFileKind::Pem,
        Some("cer" | "der") => CertFileKind::Der,
        Some("p12" | "pfx") => CertFileKind::Pkcs12,
        Some("jks" | "keystore") => CertFileKind::Jks,
        Some("key") => CertFileKind::Key,
        _ => CertFileKind::Unknown,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CertCandidate {
    pub path: String,
    #[ts(type = "number")]
    pub size: u64,
    /// Modification time, ms since the epoch.
    #[ts(type = "number")]
    pub modified: i64,
    pub kind: CertFileKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CertScan {
    pub files: Vec<CertCandidate>,
    /// The system trust bundles and Java trust stores that exist.
    pub bundles: Vec<String>,
    /// More files than the scan keeps (2000) or the output was cut.
    pub truncated: bool,
}

/// `size|mtime|path` lines, then `@bundles`.
pub fn parse_scan(stdout: &str, truncated: bool) -> CertScan {
    let mut files = Vec::new();
    let mut bundles = Vec::new();
    let mut in_bundles = false;
    for line in stdout.lines() {
        let line = line.trim_end_matches('\r');
        match line {
            "@bundles" => {
                in_bundles = true;
                continue;
            }
            "@end" => break,
            "" => continue,
            _ => {}
        }
        if in_bundles {
            if line.starts_with('/') {
                bundles.push(line.to_owned());
            }
            continue;
        }
        let mut parts = line.splitn(3, '|');
        let (Some(size), Some(mtime), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let (Ok(size), Ok(mtime)) = (size.parse::<u64>(), mtime.parse::<i64>()) else {
            continue;
        };
        if !path.starts_with('/') {
            continue;
        }
        files.push(CertCandidate {
            path: path.to_owned(),
            size,
            modified: mtime.saturating_mul(1000),
            kind: kind_by_name(path),
        });
    }
    let more = files.len() > 2000;
    files.truncate(2000);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files.dedup_by(|a, b| a.path == b.path);
    CertScan {
        files,
        bundles,
        truncated: truncated || more,
    }
}

// ---- inspect ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CertFile {
    pub path: String,
    /// What the content is (not the name).
    pub kind: CertFileKind,
    #[ts(type = "number")]
    pub size: u64,
    pub certificates: Vec<CertInfo>,
    /// The certificates as a chain from the leaf.
    pub chain: ChainOrder,
    /// Blocks that did not decode.
    pub errors: Vec<String>,
    /// Private key blocks in the file (counted, never read).
    pub private_keys: u32,
    pub encrypted_keys: u32,
    /// Only the first 4 MiB of PEM (or 256 KiB of DER) were read.
    pub truncated: bool,
}

fn hex_bytes(text: &str) -> Option<Vec<u8>> {
    let digits: Vec<u8> = text.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if !digits.len().is_multiple_of(2) {
        return None;
    }
    digits
        .chunks(2)
        .map(|p| u8::from_str_radix(std::str::from_utf8(p).ok()?, 16).ok())
        .collect()
}

pub fn parse_inspect(path: &str, stdout: &str, truncated: bool, now_ms: i64) -> CertFile {
    let s = sections(stdout);
    let mut file = CertFile {
        path: path.to_owned(),
        kind: CertFileKind::Unknown,
        size: first(&s, "size").and_then(|v| v.parse().ok()).unwrap_or(0),
        certificates: vec![],
        chain: x509::order_chain(&[]),
        errors: vec![],
        private_keys: 0,
        encrypted_keys: 0,
        truncated,
    };
    let marker = |k: &str| s.contains_key(k);
    if marker("missing") {
        file.kind = CertFileKind::Missing;
    } else if marker("notfile") {
        file.kind = CertFileKind::NotFile;
    } else if marker("denied") {
        file.kind = CertFileKind::Denied;
    } else if marker("pem") {
        file.kind = CertFileKind::Pem;
        let (certs, errors) = x509::parse_pem(&joined(&s, "pem"), now_ms);
        file.certificates = certs;
        file.errors = errors;
        file.private_keys = first(&s, "keys").and_then(|v| v.parse().ok()).unwrap_or(0);
        file.encrypted_keys = first(&s, "enckeys")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
    } else if marker("jks") {
        file.kind = CertFileKind::Jks;
    } else if marker("jceks") {
        file.kind = CertFileKind::Jceks;
    } else if marker("pkcs12") {
        file.kind = CertFileKind::Pkcs12;
    } else if marker("derkey") {
        file.kind = CertFileKind::DerKey;
    } else if marker("der") {
        file.kind = CertFileKind::Der;
        match hex_bytes(&joined(&s, "der")) {
            Some(der) if !der.is_empty() => match x509::parse_der(&der, now_ms) {
                Ok(c) => file.certificates.push(c),
                Err(e) => file.errors.push(format!("not a DER certificate: {e}")),
            },
            _ => file.errors.push("empty or unreadable file".into()),
        }
    }
    file.chain = x509::order_chain(&file.certificates);
    file
}

// ---- key stores ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum KeystoreState {
    Ok,
    WrongPassword,
    /// Neither OpenSSL nor keytool (as the store needs) on the server.
    NoTool,
    Denied,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum KeystoreEntryType {
    /// A private key with its certificate chain (the key is not shown).
    PrivateKey,
    TrustedCert,
    SecretKey,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct KeystoreEntry {
    pub alias: Option<String>,
    pub entry_type: KeystoreEntryType,
    /// keytool's «Creation date» as printed.
    pub created: Option<String>,
    pub certificates: Vec<CertInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Keystore {
    pub path: String,
    pub state: KeystoreState,
    /// `openssl` or `keytool`.
    pub tool: Option<String>,
    /// `JKS`, `PKCS12` … (keytool), or `PKCS12` (OpenSSL).
    pub store_type: Option<String>,
    pub entries: Vec<KeystoreEntry>,
    /// Listed without the password: keytool could not check the integrity.
    pub integrity_unverified: bool,
    /// Read with OpenSSL's legacy provider (RC2/3DES PKCS#12).
    pub legacy: bool,
    /// The tool's last words when it failed.
    pub message: Option<String>,
}

fn last_line(text: &str) -> Option<String> {
    text.lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| l.chars().take(300).collect())
}

/// keytool -list -rfc.
fn parse_keytool_list(text: &str, now_ms: i64) -> (Option<String>, Vec<KeystoreEntry>) {
    let mut store_type = None;
    let mut entries: Vec<KeystoreEntry> = Vec::new();
    let mut pem = String::new();
    let mut in_pem = false;
    let flush = |entries: &mut Vec<KeystoreEntry>, pem: &mut String| {
        if let Some(e) = entries.last_mut()
            && !pem.is_empty()
        {
            let (certs, _) = x509::parse_pem(pem, now_ms);
            e.certificates.extend(certs);
        }
        pem.clear();
    };
    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');
        if line.starts_with("-----BEGIN ") {
            in_pem = true;
        }
        if in_pem {
            pem.push_str(line);
            pem.push('\n');
            if line.starts_with("-----END ") {
                in_pem = false;
                flush(&mut entries, &mut pem);
            }
            continue;
        }
        if let Some(t) = line.strip_prefix("Keystore type:") {
            store_type = Some(t.trim().to_owned());
        } else if let Some(a) = line.strip_prefix("Alias name:") {
            entries.push(KeystoreEntry {
                alias: Some(a.trim().to_owned()),
                entry_type: KeystoreEntryType::Unknown,
                created: None,
                certificates: vec![],
            });
        } else if let Some(d) = line.strip_prefix("Creation date:") {
            if let Some(e) = entries.last_mut() {
                e.created = Some(d.trim().to_owned());
            }
        } else if let Some(t) = line.strip_prefix("Entry type:")
            && let Some(e) = entries.last_mut()
        {
            e.entry_type = match t.trim() {
                "PrivateKeyEntry" | "keyEntry" => KeystoreEntryType::PrivateKey,
                "trustedCertEntry" => KeystoreEntryType::TrustedCert,
                "SecretKeyEntry" => KeystoreEntryType::SecretKey,
                _ => KeystoreEntryType::Unknown,
            };
        }
    }
    (store_type, entries)
}

/// `openssl pkcs12 -info -nokeys`: certificate bags with their attributes.
fn parse_pkcs12_info(text: &str, now_ms: i64) -> Vec<KeystoreEntry> {
    let mut entries = Vec::new();
    let mut alias: Option<String> = None;
    let mut key_id = false;
    let mut pem = String::new();
    let mut in_pem = false;
    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');
        if line.starts_with("-----BEGIN ") {
            in_pem = true;
        }
        if in_pem {
            pem.push_str(line);
            pem.push('\n');
            if line.starts_with("-----END ") {
                in_pem = false;
                let (certs, _) = x509::parse_pem(&pem, now_ms);
                pem.clear();
                if !certs.is_empty() {
                    entries.push(KeystoreEntry {
                        alias: alias.take(),
                        // A certificate with a localKeyID belongs to the key.
                        entry_type: if key_id {
                            KeystoreEntryType::PrivateKey
                        } else {
                            KeystoreEntryType::TrustedCert
                        },
                        created: None,
                        certificates: certs,
                    });
                }
                key_id = false;
            }
            continue;
        }
        let t = line.trim();
        if t.starts_with("Bag Attributes") {
            alias = None;
            key_id = false;
        } else if let Some(n) = t.strip_prefix("friendlyName:") {
            alias = Some(n.trim().to_owned());
        } else if t.starts_with("localKeyID:") {
            key_id = true;
        }
    }
    entries
}

pub fn parse_keystore(path: &str, stdout: &str, now_ms: i64) -> Keystore {
    let s = sections(stdout);
    let mut ks = Keystore {
        path: path.to_owned(),
        state: KeystoreState::Error,
        tool: None,
        store_type: None,
        entries: vec![],
        integrity_unverified: false,
        legacy: s.contains_key("legacy"),
        message: None,
    };
    if s.contains_key("denied") {
        ks.state = KeystoreState::Denied;
        return ks;
    }
    if s.contains_key("notool") {
        ks.state = KeystoreState::NoTool;
        return ks;
    }
    let out = joined(&s, "out");
    let rc: Option<i32> = first(&s, "rc").and_then(|v| v.parse().ok());
    if s.contains_key("openssl") {
        ks.tool = Some("openssl".into());
        ks.store_type = Some("PKCS12".into());
        if rc == Some(0) {
            ks.state = KeystoreState::Ok;
            ks.entries = parse_pkcs12_info(&out, now_ms);
        } else if wrong_password(&out) {
            ks.state = KeystoreState::WrongPassword;
        } else {
            ks.message = last_line(&out);
        }
    } else if s.contains_key("keytool") {
        ks.tool = Some("keytool".into());
        if rc == Some(0) {
            let (t, entries) = parse_keytool_list(&out, now_ms);
            ks.state = KeystoreState::Ok;
            ks.store_type = t;
            ks.entries = entries;
            ks.integrity_unverified = out.contains("has NOT been verified");
        } else if wrong_password(&out) {
            ks.state = KeystoreState::WrongPassword;
        } else {
            ks.message = last_line(&out);
        }
    }
    ks
}

// ---- verify ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum VerifyState {
    Ok,
    Failed,
    NoTool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct VerifyIssue {
    /// OpenSSL's X509_V_ERR number (20: unknown issuer, 18: self-signed …).
    pub code: u32,
    /// 0 is the certificate itself, 1 its issuer …
    pub depth: u32,
    pub message: String,
    /// The certificate it is about (OpenSSL's one-line form).
    pub subject: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct VerifyReport {
    pub state: VerifyState,
    pub issues: Vec<VerifyIssue>,
    /// What OpenSSL said when it is not a chain problem (unreadable file …).
    pub message: Option<String>,
}

/// `error 20 at 1 depth lookup: unable to get local issuer certificate`.
fn verify_issue(line: &str) -> Option<(u32, u32, String)> {
    let rest = line.trim().strip_prefix("error ")?;
    let (code, rest) = rest.split_once(" at ")?;
    let (depth, rest) = rest.split_once(" depth lookup")?;
    let msg = rest.trim_start_matches(':').trim();
    Some((code.parse().ok()?, depth.parse().ok()?, msg.to_owned()))
}

pub fn parse_verify(stdout: &str) -> VerifyReport {
    if stdout.lines().any(|l| l.trim() == "@notool") {
        return VerifyReport {
            state: VerifyState::NoTool,
            issues: vec![],
            message: None,
        };
    }
    let (body, rc) = match stdout.rsplit_once("@rc") {
        Some((b, r)) => (b, r.trim().parse::<i32>().ok()),
        None => (stdout, None),
    };
    let mut issues = Vec::new();
    let mut prev: Option<&str> = None;
    for line in body.lines() {
        if let Some((code, depth, message)) = verify_issue(line) {
            let subject = prev
                .filter(|p| p.contains(" = ") || p.contains('='))
                .map(|p| p.trim().to_owned());
            issues.push(VerifyIssue {
                code,
                depth,
                message,
                subject,
            });
        }
        prev = Some(line);
    }
    let ok =
        rc == Some(0) && issues.is_empty() && body.lines().any(|l| l.trim_end().ends_with(": OK"));
    VerifyReport {
        state: if ok {
            VerifyState::Ok
        } else {
            VerifyState::Failed
        },
        message: if ok || !issues.is_empty() {
            None
        } else {
            last_line(body)
        },
        issues,
    }
}

// ---- TLS ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TlsState {
    /// A handshake happened (the verification may still have failed).
    Connected,
    /// The name did not resolve on the server.
    DnsFailed,
    Refused,
    /// No answer in 20 s (or another network error).
    Unreachable,
    /// TCP connected but no TLS (a plain-text port …).
    HandshakeFailed,
    NoTool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TlsReport {
    /// `host:port` as connected to.
    pub target: String,
    /// The name sent as SNI and checked against the certificate.
    pub server_name: String,
    pub state: TlsState,
    pub protocol: Option<String>,
    pub cipher: Option<String>,
    /// `X25519, 253 bits`.
    pub temp_key: Option<String>,
    pub peer_signature: Option<String>,
    /// What the server sent, leaf first.
    pub certificates: Vec<CertInfo>,
    pub chain: ChainOrder,
    /// OpenSSL's verdict against the server's trust store (0 = OK).
    pub verify_code: Option<u32>,
    pub verify_message: Option<String>,
    /// The leaf against `server_name`, checked here (RFC 6125).
    pub hostname: Option<HostnameCheck>,
    pub message: Option<String>,
    #[ts(type = "number")]
    pub checked_at: i64,
}

pub fn parse_tls(target: &str, server_name: &str, stdout: &str, now_ms: i64) -> TlsReport {
    let mut r = TlsReport {
        target: target.to_owned(),
        server_name: server_name.to_owned(),
        state: TlsState::HandshakeFailed,
        protocol: None,
        cipher: None,
        temp_key: None,
        peer_signature: None,
        certificates: vec![],
        chain: x509::order_chain(&[]),
        verify_code: None,
        verify_message: None,
        hostname: None,
        message: None,
        checked_at: now_ms,
    };
    if stdout.lines().any(|l| l.trim() == "@notool") {
        r.state = TlsState::NoTool;
        return r;
    }
    let body = stdout.rsplit_once("@rc").map_or(stdout, |(b, _)| b);
    // Only the first session block counts (TLS 1.3 servers send tickets twice).
    for line in body.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("New, ") {
            // `New, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384`
            if let Some((proto, cipher)) = rest.split_once(", Cipher is ") {
                r.protocol.get_or_insert_with(|| proto.trim().to_owned());
                r.cipher.get_or_insert_with(|| cipher.trim().to_owned());
            }
        } else if let Some(v) = t
            .strip_prefix("Protocol  :")
            .or_else(|| t.strip_prefix("Protocol :"))
        {
            r.protocol.get_or_insert_with(|| v.trim().to_owned());
        } else if let Some(v) = t.strip_prefix("Server Temp Key:") {
            r.temp_key.get_or_insert_with(|| v.trim().to_owned());
        } else if let Some(v) = t.strip_prefix("Peer signature type:") {
            r.peer_signature.get_or_insert_with(|| v.trim().to_owned());
        } else if let Some(v) = t.strip_prefix("Verify return code:")
            && r.verify_code.is_none()
        {
            // `20 (unable to get local issuer certificate)`
            let v = v.trim();
            let (code, msg) = v.split_once(' ').unwrap_or((v, ""));
            r.verify_code = code.parse().ok();
            let msg = msg.trim().trim_start_matches('(').trim_end_matches(')');
            if !msg.is_empty() {
                r.verify_message = Some(msg.to_owned());
            }
        }
    }
    let (certs, _) = x509::parse_pem(body, now_ms);
    r.chain = x509::order_chain(&certs);
    r.certificates = certs;
    if let Some(leaf) = r.certificates.first() {
        r.hostname = Some(x509::check_hostname(leaf, server_name));
    }
    let lower = body.to_ascii_lowercase();
    r.state = if r.protocol.is_some() && !r.certificates.is_empty() {
        TlsState::Connected
    } else if lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
        || lower.contains("temporary failure in name resolution")
        || lower.contains("no address associated")
    {
        TlsState::DnsFailed
    } else if lower.contains("connection refused") {
        TlsState::Refused
    } else if body.contains("CONNECTED(") {
        TlsState::HandshakeFailed
    } else {
        TlsState::Unreachable
    };
    if r.state != TlsState::Connected {
        r.message = body
            .lines()
            .map(str::trim)
            .find(|l| l.contains(":error:") || l.starts_with("connect:"))
            .map(|l| {
                l.rsplit(':')
                    .next()
                    .unwrap_or(l)
                    .trim()
                    .chars()
                    .take(300)
                    .collect()
            })
            .or_else(|| last_line(body));
    }
    r
}

// ---- key ↔ certificate ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum KeyMatchState {
    Matches,
    Mismatch,
    /// The key is encrypted and the password is wrong or missing.
    WrongPassword,
    KeyDenied,
    NoTool,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct KeyMatch {
    pub state: KeyMatchState,
    /// SHA-256 of the certificate's public key (SubjectPublicKeyInfo DER).
    pub cert_key_sha256: Option<String>,
    pub key_sha256: Option<String>,
    pub message: Option<String>,
}

/// The first `PUBLIC KEY` block of `text`, decoded.
fn public_key(text: &str) -> Option<Vec<u8>> {
    let start = text.find("-----BEGIN PUBLIC KEY-----")?;
    let rest = &text[start + "-----BEGIN PUBLIC KEY-----".len()..];
    let end = rest.find("-----END PUBLIC KEY-----")?;
    x509::base64_decode(&rest[..end]).filter(|b| !b.is_empty())
}

pub fn parse_key_match(stdout: &str) -> KeyMatch {
    use sha2::Digest as _;
    let s = sections(stdout);
    let mut m = KeyMatch {
        state: KeyMatchState::Error,
        cert_key_sha256: None,
        key_sha256: None,
        message: None,
    };
    if s.contains_key("notool") {
        m.state = KeyMatchState::NoTool;
        return m;
    }
    if s.contains_key("keydenied") {
        m.state = KeyMatchState::KeyDenied;
        return m;
    }
    let cert = joined(&s, "cert");
    let key = joined(&s, "key");
    let fp = |b: &[u8]| x509::hex_colon(&sha2::Sha256::digest(b));
    let (c, k) = (public_key(&cert), public_key(&key));
    m.cert_key_sha256 = c.as_deref().map(fp);
    m.key_sha256 = k.as_deref().map(fp);
    m.state = match (&c, &k) {
        (Some(c), Some(k)) if c == k => KeyMatchState::Matches,
        (Some(_), Some(_)) => KeyMatchState::Mismatch,
        (_, None) if wrong_password(&key) => KeyMatchState::WrongPassword,
        (None, _) => {
            m.message = Some("the certificate could not be read".into());
            KeyMatchState::Error
        }
        (_, None) => {
            m.message = Some("the key could not be read".into());
            KeyMatchState::Error
        }
    };
    m
}

// ---- crypto environment ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CryptoEnvironment {
    /// `OpenSSL 3.0.13 30 Jan 2024`; none when OpenSSL is missing.
    pub openssl: Option<String>,
    /// OpenSSL 3 providers (`default`, `legacy`, `gost` …).
    pub providers: Vec<String>,
    /// OpenSSL engines (`rdrand`, `gost` …).
    pub engines: Vec<String>,
    /// GOST algorithms are usable (a provider, an engine or the algorithm list).
    pub gost: bool,
    pub keytool: Option<String>,
    pub java: Option<String>,
}

pub fn parse_env(stdout: &str) -> CryptoEnvironment {
    let s = sections(stdout);
    let openssl = first(&s, "openssl")
        .filter(|v| v.to_ascii_lowercase().contains("ssl"))
        .map(str::to_owned);
    // `Providers:` / two-space id / four-space details.
    let providers: Vec<String> = s
        .get("providers")
        .map(|v| {
            v.iter()
                .filter(|l| l.starts_with("  ") && !l.starts_with("    "))
                .map(|l| l.trim().to_owned())
                .filter(|l| !l.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let engines: Vec<String> = s
        .get("engines")
        .map(|v| {
            v.iter()
                .filter_map(|l| {
                    let t = l.trim();
                    t.strip_prefix('(')
                        .and_then(|r| r.split_once(')'))
                        .map(|(id, _)| id.to_owned())
                })
                .collect()
        })
        .unwrap_or_default();
    let pk_gost = s
        .get("pkalgs")
        .is_some_and(|v| v.iter().any(|l| l.to_ascii_lowercase().contains("gost")));
    let gost = pk_gost
        || providers
            .iter()
            .any(|p| p.to_ascii_lowercase().contains("gost"))
        || engines
            .iter()
            .any(|e| e.to_ascii_lowercase().contains("gost"));
    CryptoEnvironment {
        openssl,
        providers,
        engines,
        gost,
        keytool: first(&s, "keytool")
            .filter(|v| v.starts_with('/'))
            .map(str::to_owned),
        java: first(&s, "java")
            .filter(|v| v.contains("version"))
            .map(str::to_owned),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_798_761_600_000;

    fn fx(name: &str) -> String {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/remote/certs/fixtures")
            .join(name);
        std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
    }

    #[test]
    fn scan_lines_and_bundles() {
        let out = "1350|1796704247|/etc/ssl/private/x.pem\n\
957|1796704247|/etc/nginx/ssl/leaf.der\n\
bad line\n\
12|1796704247|/etc/nginx/ssl/site.key\n\
2000|1796704247|/home/u/keys/store.p12\n\
3000|1796704247|/usr/lib/jvm/java-17/lib/security/cacerts\n\
55|1796704247|/etc/nginx/ssl/name with | bar.crt\n\
@bundles\n/etc/ssl/certs/ca-certificates.crt\n@end\n";
        let s = parse_scan(out, false);
        assert_eq!(s.files.len(), 6);
        let k = |p: &str| s.files.iter().find(|f| f.path == p).unwrap().kind;
        assert_eq!(k("/etc/nginx/ssl/site.key"), CertFileKind::Key);
        assert_eq!(k("/etc/nginx/ssl/leaf.der"), CertFileKind::Der);
        assert_eq!(k("/home/u/keys/store.p12"), CertFileKind::Pkcs12);
        assert_eq!(
            k("/usr/lib/jvm/java-17/lib/security/cacerts"),
            CertFileKind::Truststore
        );
        assert_eq!(k("/etc/nginx/ssl/name with | bar.crt"), CertFileKind::Pem);
        assert_eq!(s.files[0].modified, 1_796_704_247_000);
        assert_eq!(s.bundles, ["/etc/ssl/certs/ca-certificates.crt"]);
        assert!(!s.truncated);
        assert!(parse_scan("", false).files.is_empty());
    }

    #[test]
    fn inspect_pem_with_a_key() {
        let out = format!(
            "@size\n1449\n@magic\n2d2d2d2d2d424547\n@pem\n{}\n@keys\n1\n@enckeys\n0\n@end\n",
            fx("leaf.pem")
        );
        let f = parse_inspect("/x.pem", &out, false, NOW);
        assert_eq!(f.kind, CertFileKind::Pem);
        assert_eq!(f.size, 1449);
        assert_eq!(f.certificates.len(), 1);
        assert_eq!(f.private_keys, 1);
        assert_eq!(f.chain.order, [0]);
    }

    #[test]
    fn inspect_der_from_od_hex() {
        let der = include_bytes!("fixtures/leaf.der");
        let mut hex = String::new();
        for chunk in der.chunks(16) {
            for b in chunk {
                hex.push_str(&format!(" {b:02x}"));
            }
            hex.push('\n');
        }
        let out = format!("@size\n957\n@magic\n308203b9308202 21\n@der\n{hex}@end\n");
        let f = parse_inspect("/leaf.der", &out, false, NOW);
        assert_eq!(f.kind, CertFileKind::Der);
        assert_eq!(f.certificates.len(), 1, "{:?}", f.errors);
        assert_eq!(
            f.certificates[0].common_name.as_deref(),
            Some("www.example.test")
        );
        let broken = parse_inspect(
            "/x.der",
            "@size\n3\n@magic\n0102\n@der\n 01 02 03\n@end\n",
            false,
            NOW,
        );
        assert!(broken.certificates.is_empty() && broken.errors.len() == 1);
    }

    #[test]
    fn inspect_states() {
        for (out, kind) in [
            ("@missing\n", CertFileKind::Missing),
            ("@notfile\n", CertFileKind::NotFile),
            ("@denied\n", CertFileKind::Denied),
            (
                "@size\n10\n@magic\nfeedfeed\n@jks\n@end\n",
                CertFileKind::Jks,
            ),
            (
                "@size\n10\n@magic\n3082\n@pkcs12\n@end\n",
                CertFileKind::Pkcs12,
            ),
            (
                "@size\n10\n@magic\n3082\n@derkey\n@end\n",
                CertFileKind::DerKey,
            ),
            ("", CertFileKind::Unknown),
        ] {
            assert_eq!(parse_inspect("/f", out, false, NOW).kind, kind, "{out}");
        }
    }

    #[test]
    fn keytool_lists() {
        let out = format!("@keytool\n@out\n{}\n@rc\n0\n@end\n", fx("keytool-jks.txt"));
        let k = parse_keystore("/s.jks", &out, NOW);
        assert_eq!(k.state, KeystoreState::Ok);
        assert_eq!(k.store_type.as_deref(), Some("JKS"));
        assert_eq!(k.entries.len(), 2);
        assert_eq!(k.entries[0].alias.as_deref(), Some("test-root"));
        assert_eq!(k.entries[0].entry_type, KeystoreEntryType::TrustedCert);
        assert_eq!(k.entries[0].created.as_deref(), Some("Dec 8, 2026"));
        assert_eq!(k.entries[1].alias.as_deref(), Some("web leaf"));
        assert_eq!(k.entries[1].entry_type, KeystoreEntryType::PrivateKey);
        assert_eq!(k.entries[1].certificates.len(), 2);
        assert!(!k.integrity_unverified);

        let out = format!(
            "@keytool\n@out\n{}\n@rc\n0\n@end\n",
            fx("keytool-nopass.txt")
        );
        let k = parse_keystore("/s.jks", &out, NOW);
        assert!(k.integrity_unverified);
        assert_eq!(k.entries.len(), 2);

        let out = format!(
            "@keytool\n@out\n{}\n@rc\n1\n@end\n",
            fx("keytool-wrong.txt")
        );
        assert_eq!(
            parse_keystore("/s.jks", &out, NOW).state,
            KeystoreState::WrongPassword
        );
    }

    #[test]
    fn openssl_pkcs12() {
        for f in ["p12.txt", "p12-openssl31.txt"] {
            let out = format!("@openssl\n@out\n{}\n@rc\n0\n@end\n", fx(f));
            let k = parse_keystore("/s.p12", &out, NOW);
            assert_eq!(k.state, KeystoreState::Ok);
            assert_eq!(k.tool.as_deref(), Some("openssl"));
            assert_eq!(k.entries.len(), 2);
            assert_eq!(k.entries[0].alias.as_deref(), Some("web leaf"));
            assert_eq!(k.entries[0].entry_type, KeystoreEntryType::PrivateKey);
            assert_eq!(k.entries[1].entry_type, KeystoreEntryType::TrustedCert);
            assert_eq!(k.entries[1].alias, None);
        }
        let out = format!("@openssl\n@out\n{}\n@rc\n1\n@end\n", fx("p12-wrong.txt"));
        assert_eq!(
            parse_keystore("/s.p12", &out, NOW).state,
            KeystoreState::WrongPassword
        );
        assert_eq!(
            parse_keystore("/s.p12", "@denied\n", NOW).state,
            KeystoreState::Denied
        );
        assert_eq!(
            parse_keystore("/s.p12", "@notool\n@end\n", NOW).state,
            KeystoreState::NoTool
        );
        let other = parse_keystore(
            "/s.p12",
            "@openssl\n@out\nsomething odd\n@rc\n1\n@end\n",
            NOW,
        );
        assert_eq!(other.state, KeystoreState::Error);
        assert_eq!(other.message.as_deref(), Some("something odd"));
    }

    #[test]
    fn verify_reports() {
        let ok = parse_verify(&format!("{}@rc\n0\n", fx("verify-ok.txt")));
        assert_eq!(ok.state, VerifyState::Ok);
        for f in ["verify-untrusted.txt", "verify-leap-openssl31.txt"] {
            let r = parse_verify(&format!("{}@rc\n2\n", fx(f)));
            assert_eq!(r.state, VerifyState::Failed);
            assert_eq!(r.issues.len(), 1);
            assert_eq!(r.issues[0].code, 20);
            assert_eq!(r.issues[0].depth, 1);
            assert!(
                r.issues[0]
                    .subject
                    .as_deref()
                    .unwrap()
                    .contains("Intermediate")
            );
        }
        let s = parse_verify(&format!("{}@rc\n2\n", fx("verify-self.txt")));
        assert_eq!(s.issues[0].code, 18);
        assert_eq!(parse_verify("@notool\n").state, VerifyState::NoTool);
        let odd = parse_verify("Could not open file x\n@rc\n1\n");
        assert_eq!(odd.state, VerifyState::Failed);
        assert!(odd.message.is_some());
    }

    #[test]
    fn tls_handshakes() {
        for f in ["sclient-local.txt", "sclient-leap-openssl31.txt"] {
            let r = parse_tls(
                "127.0.0.1:8443",
                "www.example.test",
                &format!("{}@rc\n0\n", fx(f)),
                NOW,
            );
            assert_eq!(r.state, TlsState::Connected, "{f}");
            assert_eq!(r.protocol.as_deref(), Some("TLSv1.3"));
            assert_eq!(r.cipher.as_deref(), Some("TLS_AES_256_GCM_SHA384"));
            assert_eq!(r.certificates.len(), 2);
            assert_eq!(r.chain.order, [0, 1]);
            assert!(!r.chain.complete);
            assert_eq!(r.verify_code, Some(20));
            assert_eq!(
                r.verify_message.as_deref(),
                Some("unable to get local issuer certificate")
            );
            assert!(r.hostname.as_ref().unwrap().matches);
            assert_eq!(r.temp_key.as_deref(), Some("X25519, 253 bits"));
        }
        let r = parse_tls(
            "127.0.0.1:8444",
            "wrong.example.test",
            &format!("{}@rc\n0\n", fx("sclient-tls12.txt")),
            NOW,
        );
        assert_eq!(r.protocol.as_deref(), Some("TLSv1.2"));
        assert_eq!(r.verify_code, Some(62));
        assert!(!r.hostname.unwrap().matches);
        assert!(r.chain.complete);

        let dns = parse_tls(
            "nope.invalid:443",
            "nope.invalid",
            &format!("{}@rc\n1\n", fx("sclient-dns.txt")),
            NOW,
        );
        assert_eq!(dns.state, TlsState::DnsFailed);
        let refused = parse_tls(
            "127.0.0.1:1",
            "",
            &format!("{}@rc\n1\n", fx("sclient-refused.txt")),
            NOW,
        );
        assert_eq!(refused.state, TlsState::Refused);
        assert!(refused.message.is_some());
        assert_eq!(
            parse_tls("a:1", "a", "@notool\n", NOW).state,
            TlsState::NoTool
        );
        assert_eq!(
            parse_tls("a:1", "a", "@rc\n124\n", NOW).state,
            TlsState::Unreachable
        );
    }

    #[test]
    fn key_matching() {
        let pk = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEyIBrHYtPB6VEUpb/s7XWyLJI1sX6\niQ/is8yhTZh78NRoLLdkWawwdGxAv8jkePo0D9Nl411wbxGzrQq38RB42g==\n-----END PUBLIC KEY-----\n";
        let other = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=\n-----END PUBLIC KEY-----\n";
        let m = parse_key_match(&format!("@cert\n{pk}@key\n{pk}@end\n"));
        assert_eq!(m.state, KeyMatchState::Matches);
        assert_eq!(m.cert_key_sha256, m.key_sha256);
        assert_eq!(
            parse_key_match(&format!("@cert\n{pk}@key\n{other}@end\n")).state,
            KeyMatchState::Mismatch
        );
        for f in ["pkey-badpass.txt", "pkey-badpass-openssl31.txt"] {
            assert_eq!(
                parse_key_match(&format!("@cert\n{pk}@key\n{}@end\n", fx(f))).state,
                KeyMatchState::WrongPassword
            );
        }
        assert_eq!(
            parse_key_match("@keydenied\n").state,
            KeyMatchState::KeyDenied
        );
        assert_eq!(parse_key_match("@notool\n").state, KeyMatchState::NoTool);
        assert_eq!(
            parse_key_match(&format!("@cert\n{pk}@key\nCould not read key\n@end\n")).state,
            KeyMatchState::Error
        );
    }

    #[test]
    fn crypto_environment() {
        let out = format!(
            "@openssl\nOpenSSL 3.0.13 30 Jan 2024 (Library: OpenSSL 3.0.13 30 Jan 2024)\n\
@providers\nProviders:\n  default\n    name: OpenSSL Default Provider\n    version: 3.0.13\n    status: active\n  gostprov\n    name: GOST provider\n\
@engines\n{}@pkalgs\n@keytool\n/usr/bin/keytool\n@java\nopenjdk version \"21.0.5\" 2024-10-15\n@end\n",
            fx("engines-openssl31.txt")
        );
        let e = parse_env(&out);
        assert!(e.openssl.unwrap().starts_with("OpenSSL 3.0.13"));
        assert_eq!(e.providers, ["default", "gostprov"]);
        assert_eq!(e.engines, ["rdrand", "dynamic"]);
        assert!(e.gost);
        assert_eq!(e.keytool.as_deref(), Some("/usr/bin/keytool"));
        assert!(e.java.unwrap().contains("21.0.5"));
        let none = parse_env(
            "@openssl\n@providers\n@engines\n@pkalgs\n@keytool\n@java\nsh: java: not found\n@end\n",
        );
        assert!(
            none.openssl.is_none() && !none.gost && none.java.is_none() && none.keytool.is_none()
        );
    }

    #[test]
    fn passwords_are_recognised() {
        assert!(wrong_password(&fx("p12-wrong.txt")));
        assert!(wrong_password(&fx("keytool-wrong.txt")));
        assert!(wrong_password(&fx("pkey-badpass.txt")));
        assert!(!wrong_password("unable to load certificate"));
    }
}
