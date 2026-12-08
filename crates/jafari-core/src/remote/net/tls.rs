//! TLS: certificate details (x509-parser), the handshake from this computer
//! (rustls, roots from the operating system's store) and the reading of
//! `openssl s_client` on a server.
//!
//! Verification is never silently bypassed: a recording wrapper around the
//! WebPKI verifier keeps the chain the server presented and the reason a
//! check failed, so a bad chain can still be shown. Only an explicit «не
//! проверять сертификат» of the HTTP client accepts it, and the response
//! then says the certificate was not verified and why.

use std::sync::{Arc, Mutex, OnceLock};

use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;
use x509_parser::prelude::*;

use super::NetFailure;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "NetCertInfo")]
pub struct CertInfo {
    pub subject: String,
    pub issuer: String,
    pub common_name: Option<String>,
    pub serial: String,
    /// Unix seconds.
    #[ts(type = "number")]
    pub not_before: i64,
    #[ts(type = "number")]
    pub not_after: i64,
    /// Negative once expired.
    #[ts(type = "number")]
    pub days_left: i64,
    pub dns_names: Vec<String>,
    pub ip_addresses: Vec<String>,
    pub signature_algorithm: String,
    pub public_key: String,
    pub is_ca: bool,
    pub self_signed: bool,
    /// SHA-256 fingerprint, `AB:CD:…`.
    pub sha256: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "NetTlsReport")]
pub struct TlsReport {
    pub host: String,
    pub port: u16,
    /// SNI sent (none for an IP address).
    pub server_name: Option<String>,
    pub address: Option<String>,
    /// `TLS 1.3`, `TLS 1.2` …
    pub protocol: Option<String>,
    pub cipher: Option<String>,
    pub alpn: Option<String>,
    /// The chain is trusted and valid for the name.
    pub verified: bool,
    /// Why it is not (expired, unknown issuer, name mismatch …).
    pub verify_error: Option<String>,
    /// Leaf first, as the server sent it.
    pub chain: Vec<CertInfo>,
    pub connect_ms: Option<f64>,
    pub handshake_ms: Option<f64>,
}

fn hex_colon(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

/// One certificate, decoded (`None`: not parseable X.509).
pub fn cert_info(der: &[u8]) -> Option<CertInfo> {
    let (_, c) = X509Certificate::from_der(der).ok()?;
    let subject = c.subject().to_string();
    let issuer = c.issuer().to_string();
    let common_name = c
        .subject()
        .iter_common_name()
        .next()
        .and_then(|a| a.as_str().ok())
        .map(str::to_owned);
    let mut dns_names = Vec::new();
    let mut ip_addresses = Vec::new();
    if let Ok(Some(san)) = c.subject_alternative_name() {
        for name in &san.value.general_names {
            match name {
                GeneralName::DNSName(d) => dns_names.push((*d).to_owned()),
                GeneralName::IPAddress(b) => {
                    if let Ok(v4) = <[u8; 4]>::try_from(*b) {
                        ip_addresses.push(std::net::Ipv4Addr::from(v4).to_string());
                    } else if let Ok(v6) = <[u8; 16]>::try_from(*b) {
                        ip_addresses.push(std::net::Ipv6Addr::from(v6).to_string());
                    }
                }
                _ => {}
            }
        }
    }
    let registry = x509_parser::objects::oid_registry();
    let oid_name = |oid: &x509_parser::der_parser::oid::Oid<'_>| {
        x509_parser::objects::oid2sn(oid, registry)
            .map(str::to_owned)
            .unwrap_or_else(|_| oid.to_id_string())
    };
    let public_key = match c.public_key().parsed() {
        Ok(x509_parser::public_key::PublicKey::RSA(k)) => format!("RSA {}", k.key_size()),
        Ok(x509_parser::public_key::PublicKey::EC(p)) => format!("EC {}", p.key_size()),
        Ok(x509_parser::public_key::PublicKey::DSA(_)) => "DSA".into(),
        _ => oid_name(&c.public_key().algorithm.algorithm),
    };
    let not_before = c.validity().not_before.timestamp();
    let not_after = c.validity().not_after.timestamp();
    Some(CertInfo {
        self_signed: subject == issuer,
        subject,
        issuer,
        common_name,
        serial: c.raw_serial_as_string(),
        not_before,
        not_after,
        days_left: (not_after - now_secs()).div_euclid(86_400),
        dns_names,
        ip_addresses,
        signature_algorithm: oid_name(&c.signature_algorithm.algorithm),
        public_key,
        is_ca: c.is_ca(),
        sha256: hex_colon(&Sha256::digest(der)),
    })
}

/// The DER of every `CERTIFICATE` PEM block in `text`.
pub fn pem_certificates(text: &str) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut inside: Option<String> = None;
    for line in text.lines() {
        let l = line.trim();
        if l == "-----BEGIN CERTIFICATE-----" {
            inside = Some(String::new());
        } else if l == "-----END CERTIFICATE-----" {
            if let Some(b64) = inside.take()
                && let Some(der) = super::base64_decode(&b64)
            {
                out.push(der);
            }
        } else if let Some(b) = inside.as_mut() {
            b.push_str(l);
        }
        if out.len() >= 16 {
            break;
        }
    }
    out
}

// ---- rustls ---------------------------------------------------------------------

fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

/// The operating system's trust anchors, loaded once.
fn roots() -> Result<Arc<RootCertStore>, String> {
    static ROOTS: OnceLock<Result<Arc<RootCertStore>, String>> = OnceLock::new();
    ROOTS
        .get_or_init(|| {
            let found = rustls_native_certs::load_native_certs();
            let mut store = RootCertStore::empty();
            let (added, _) = store.add_parsable_certificates(found.certs);
            if added == 0 {
                let why = found
                    .errors
                    .first()
                    .map_or_else(|| "no certificates".to_owned(), ToString::to_string);
                return Err(format!("system trust store unavailable: {why}"));
            }
            Ok(Arc::new(store))
        })
        .clone()
}

/// Delegates every decision to `inner`; remembers what it was shown. With
/// `accept_invalid` it lets a failed check through (the HTTP client's
/// explicit opt-out) — the failure is still recorded and reported.
#[derive(Debug)]
pub(crate) struct Recorder {
    inner: Arc<WebPkiServerVerifier>,
    accept_invalid: bool,
    chain: Mutex<Vec<Vec<u8>>>,
    error: Mutex<Option<rustls::Error>>,
}

impl Recorder {
    pub(crate) fn chain(&self) -> Vec<CertInfo> {
        self.chain
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .filter_map(|d| cert_info(d))
            .collect()
    }

    pub(crate) fn error(&self) -> Option<rustls::Error> {
        self.error.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

impl ServerCertVerifier for Recorder {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        *self.chain.lock().unwrap_or_else(|p| p.into_inner()) = std::iter::once(end_entity)
            .chain(intermediates)
            .map(|c| c.as_ref().to_vec())
            .collect();
        let r = self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        );
        match r {
            Ok(v) => Ok(v),
            Err(e) => {
                *self.error.lock().unwrap_or_else(|p| p.into_inner()) = Some(e.clone());
                if self.accept_invalid {
                    Ok(ServerCertVerified::assertion())
                } else {
                    Err(e)
                }
            }
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// A client certificate and its key, PEM files on this computer.
pub(crate) fn client_identity(
    cert_path: &str,
    key_path: &str,
) -> Result<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>), NetFailure> {
    use rustls::pki_types::pem::PemObject;
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert_path)
        .map_err(|e| NetFailure::new("client_cert", format!("{cert_path}: {e}")))?
        .collect::<Result<_, _>>()
        .map_err(|e| NetFailure::new("client_cert", format!("{cert_path}: {e}")))?;
    if certs.is_empty() {
        return Err(NetFailure::new(
            "client_cert",
            format!("{cert_path}: no PEM certificate"),
        ));
    }
    let key = PrivateKeyDer::from_pem_file(key_path).map_err(|e| {
        NetFailure::new(
            "client_cert",
            format!("{key_path}: {e} (an unencrypted PEM key is needed)"),
        )
    })?;
    Ok((certs, key))
}

/// A client config with the recording verifier.
pub(crate) fn client_config(
    accept_invalid: bool,
    alpn: &[&[u8]],
    identity: Option<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>)>,
) -> Result<(ClientConfig, Arc<Recorder>), NetFailure> {
    let roots = roots().map_err(|e| NetFailure::new("tls", e))?;
    let inner = WebPkiServerVerifier::builder_with_provider(roots, provider())
        .build()
        .map_err(|e| NetFailure::new("tls", e.to_string()))?;
    let recorder = Arc::new(Recorder {
        inner,
        accept_invalid,
        chain: Mutex::default(),
        error: Mutex::default(),
    });
    let builder = ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| NetFailure::new("tls", e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(recorder.clone());
    let mut cfg = match identity {
        Some((certs, key)) => builder
            .with_client_auth_cert(certs, key)
            .map_err(|e| NetFailure::new("client_cert", e.to_string()))?,
        None => builder.with_no_client_auth(),
    };
    cfg.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
    Ok((cfg, recorder))
}

/// A readable reason for a failed check.
pub(crate) fn describe(e: &rustls::Error) -> String {
    match e {
        rustls::Error::InvalidCertificate(c) => match c {
            CertificateError::Expired | CertificateError::ExpiredContext { .. } => {
                "certificate has expired".to_owned()
            }
            CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => {
                "certificate is not valid yet".to_owned()
            }
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => {
                "certificate is not valid for this name".to_owned()
            }
            CertificateError::UnknownIssuer => "unknown issuer (untrusted chain)".to_owned(),
            CertificateError::Revoked => "certificate was revoked".to_owned(),
            other => format!("invalid certificate: {other:?}"),
        },
        other => other.to_string(),
    }
}

/// What a finished handshake negotiated.
pub(crate) fn negotiated(conn: &rustls::ClientConnection, report: &mut TlsReport) {
    report.protocol = conn.protocol_version().map(|v| match v {
        rustls::ProtocolVersion::TLSv1_3 => "TLS 1.3".to_owned(),
        rustls::ProtocolVersion::TLSv1_2 => "TLS 1.2".to_owned(),
        other => format!("{other:?}"),
    });
    report.cipher = conn
        .negotiated_cipher_suite()
        .map(|s| format!("{:?}", s.suite()));
    report.alpn = conn
        .alpn_protocol()
        .map(|p| String::from_utf8_lossy(p).into_owned());
}

/// The server name to send: none for an IP address.
pub(crate) fn server_name(host: &str) -> Result<ServerName<'static>, NetFailure> {
    ServerName::try_from(host.to_owned()).map_err(|e| NetFailure::new("tls", e.to_string()))
}

// ---- openssl s_client on a server -------------------------------------------------------

/// Reads `openssl s_client -showcerts` (OpenSSL 1.1 and 3.x, LibreSSL).
pub fn parse_s_client(output: &str, report: &mut TlsReport) {
    report.chain = pem_certificates(output)
        .iter()
        .filter_map(|d| cert_info(d))
        .collect();
    let mut verify_code: Option<String> = None;
    for line in output.lines() {
        let l = line.trim();
        if let Some(v) = l.strip_prefix("Protocol") {
            let v = v.trim_start().trim_start_matches(':').trim();
            if !v.is_empty() {
                report.protocol = Some(tls_name(v));
            }
        } else if let Some(v) = l
            .strip_prefix("Cipher    :")
            .or_else(|| l.strip_prefix("Cipher:"))
        {
            let v = v.trim();
            if !v.is_empty() && v != "0000" && v != "(NONE)" {
                report.cipher = Some(v.to_owned());
            }
        } else if let Some(rest) = l.strip_prefix("New, ") {
            // `New, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384`
            let mut parts = rest.split(", Cipher is ");
            if let (Some(p), Some(c)) = (parts.next(), parts.next()) {
                if report.protocol.is_none() {
                    report.protocol = Some(tls_name(p.trim()));
                }
                if report.cipher.is_none() && c.trim() != "(NONE)" {
                    report.cipher = Some(c.trim().to_owned());
                }
            }
        } else if let Some(v) = l.strip_prefix("ALPN protocol:") {
            report.alpn = Some(v.trim().to_owned());
        } else if let Some(v) = l.strip_prefix("Verify return code:") {
            verify_code = Some(v.trim().to_owned());
        } else if let Some(v) = l.strip_prefix("Verification error:") {
            report.verify_error = Some(v.trim().to_owned());
        } else if l.starts_with("Connecting to ") {
            report.address = l
                .strip_prefix("Connecting to ")
                .map(|a| a.trim().to_owned());
        }
    }
    if let Some(code) = verify_code {
        report.verified = code.starts_with("0 ");
        if !report.verified && report.verify_error.is_none() {
            // `10 (certificate has expired)`
            let why = code
                .split_once('(')
                .map_or(code.as_str(), |(_, r)| r.trim_end_matches(')'));
            report.verify_error = Some(why.to_owned());
        }
    }
}

fn tls_name(v: &str) -> String {
    match v {
        "TLSv1.3" => "TLS 1.3".to_owned(),
        "TLSv1.2" => "TLS 1.2".to_owned(),
        "TLSv1.1" => "TLS 1.1".to_owned(),
        "TLSv1" => "TLS 1.0".to_owned(),
        other => other.to_owned(),
    }
}

/// Why `s_client` produced no handshake: the connection itself failed.
pub fn s_client_failure(output: &str) -> Option<NetFailure> {
    let lower = output.to_ascii_lowercase();
    let pick = |code: &str| Some(NetFailure::new(code, first_error_line(output)));
    if lower.contains("connection refused") {
        pick("refused")
    } else if lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
        || lower.contains("no address associated")
        || lower.contains("temporary failure in name resolution")
        || lower.contains("bio_lookup")
    {
        pick("dns")
    } else if lower.contains("no route to host") || lower.contains("network is unreachable") {
        pick("unreachable")
    } else if lower.contains("timed out") {
        pick("timeout")
    } else if lower.contains("wrong version number")
        || lower.contains("unknown protocol")
        || lower.contains("packet length too long")
        || lower.contains("handshake failure")
        || lower.contains("alert")
    {
        pick("tls")
    } else {
        None
    }
}

fn first_error_line(output: &str) -> String {
    output
        .lines()
        .map(str::trim)
        .find(|l| {
            let x = l.to_ascii_lowercase();
            x.contains("error")
                || x.contains("errno")
                || x.contains("refused")
                || x.contains("unable")
        })
        .unwrap_or("connection failed")
        .chars()
        .take(300)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A self-signed certificate (2026-12-08, ten years) made with
    /// `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -days 3650 -nodes -subj /CN=jt.test -addext subjectAltName=DNS:jt.test,IP:127.0.0.1`.
    const PEM: &str = "-----BEGIN CERTIFICATE-----
MIIBkzCCATmgAwIBAgIUZLwddH3MAub0KT/U5fvqli2g9JwwCgYIKoZIzj0EAwIw
EjEQMA4GA1UEAwwHanQudGVzdDAeFw0yNjEyMDgwNDMyMDhaFw0zNjEyMDUwNDMy
MDhaMBIxEDAOBgNVBAMMB2p0LnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AAQn+yQwvEdGluaduBX62PMTWgc6Tf3dzoO0g8NMJfep48OBkXiIcQAmhz5QbDa9
jsjYqst/RVBtNSljLTAYVSx/o20wazAdBgNVHQ4EFgQU0nRWdXSDgDR51B5DmTfT
aHb/yIMwHwYDVR0jBBgwFoAU0nRWdXSDgDR51B5DmTfTaHb/yIMwDwYDVR0TAQH/
BAUwAwEB/zAYBgNVHREEETAPggdqdC50ZXN0hwR/AAABMAoGCCqGSM49BAMCA0gA
MEUCIQDYPhYEJpRr8hBox7IhO1SQEHxmqKMJi3s2JILvVK6GywIgULPPqqa8fIPm
rDLLVoUSQXcPLbZGpO+7XqAvrSryzk4=
-----END CERTIFICATE-----";

    #[test]
    fn pem_blocks_are_extracted() {
        let ders = pem_certificates(&format!("junk\n{PEM}\nmore\n{PEM}\n"));
        assert_eq!(ders.len(), 2);
        let c = cert_info(&ders[0]).unwrap();
        assert_eq!(c.common_name.as_deref(), Some("jt.test"));
        assert_eq!(c.dns_names, ["jt.test"]);
        assert_eq!(c.ip_addresses, ["127.0.0.1"]);
        assert!(c.self_signed && c.is_ca);
        assert_eq!(c.public_key, "EC 256");
        assert!(c.days_left > 3000);
        assert!(c.sha256.starts_with("36:F8:BA:EC"));
        assert_eq!(
            c.serial.replace(':', "").to_uppercase(),
            "64BC1D747DCC02E6F4293FD4E5FBEA962DA0F49C"
        );
        assert!(
            pem_certificates("-----BEGIN CERTIFICATE-----\n!!!\n-----END CERTIFICATE-----")
                .is_empty()
        );
        assert!(cert_info(b"not a certificate").is_none());
        assert_eq!(hex_colon(&[0xab, 0x01]), "AB:01");
    }

    #[test]
    fn s_client_ok_and_failures() {
        let out = "CONNECTED(00000003)
depth=2 C = US, O = Internet Security Research Group, CN = ISRG Root X1
verify return:1
---
Certificate chain
 0 s:CN = example.org
   i:C = US, O = Let's Encrypt, CN = R11
---
New, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384
Server public key is 2048 bit
SSL-Session:
    Protocol  : TLSv1.3
    Cipher    : TLS_AES_256_GCM_SHA384
    Verify return code: 0 (ok)
---
DONE
";
        let mut r = TlsReport::default();
        parse_s_client(out, &mut r);
        assert!(r.verified);
        assert_eq!(r.protocol.as_deref(), Some("TLS 1.3"));
        assert_eq!(r.cipher.as_deref(), Some("TLS_AES_256_GCM_SHA384"));
        assert!(r.verify_error.is_none());
        assert!(s_client_failure(out).is_none());

        let expired = "CONNECTED(00000003)\nverify error:num=10:certificate has expired\nNew, TLSv1.2, Cipher is ECDHE-RSA-AES128-GCM-SHA256\nVerification error: certificate has expired\n    Verify return code: 10 (certificate has expired)\n";
        let mut r = TlsReport::default();
        parse_s_client(expired, &mut r);
        assert!(!r.verified);
        assert_eq!(r.verify_error.as_deref(), Some("certificate has expired"));
        assert_eq!(r.protocol.as_deref(), Some("TLS 1.2"));

        let old = "    Verify return code: 21 (unable to verify the first certificate)\n";
        let mut r = TlsReport::default();
        parse_s_client(old, &mut r);
        assert_eq!(
            r.verify_error.as_deref(),
            Some("unable to verify the first certificate")
        );

        let refused = "4067D7C1E87F0000:error:8000006F:system library:BIO_connect:Connection refused:../crypto/bio/bio_sock2.c:114:calling connect()\nconnect:errno=111\n";
        assert_eq!(s_client_failure(refused).unwrap().code, "refused");
        let dns = "40C7:error:10080002:BIO routines:BIO_lookup_ex:system lib:../crypto/bio/bio_addr.c:738:Name or service not known\nconnect:errno=2\n";
        assert_eq!(s_client_failure(dns).unwrap().code, "dns");
        let plain = "CONNECTED(00000003)\n40:error:0A00010B:SSL routines:ssl3_get_record:wrong version number:../ssl/record/ssl3_record.c:354:\nNew, (NONE), Cipher is (NONE)\n";
        assert_eq!(s_client_failure(plain).unwrap().code, "tls");
        let mut r = TlsReport::default();
        parse_s_client(plain, &mut r);
        assert!(r.cipher.is_none());
    }

    #[test]
    fn rustls_errors_read_well() {
        assert_eq!(
            describe(&rustls::Error::InvalidCertificate(
                CertificateError::Expired
            )),
            "certificate has expired"
        );
        assert!(
            describe(&rustls::Error::InvalidCertificate(
                CertificateError::UnknownIssuer
            ))
            .contains("unknown issuer")
        );
    }
}
