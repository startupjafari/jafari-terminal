//! Certificate Manager (ТЗ §14): certificates and key stores on a server.
//!
//! The split of work:
//! - the server hands over certificate **bytes** (PEM blocks cut out with
//!   `sed`, a DER file as `od` hex) and [`x509`] parses them here — typed
//!   fields, fingerprints, chain order, host name rules, the same on every
//!   distro and without OpenSSL on the server;
//! - what needs the server's own trust store or a secret runs there:
//!   `openssl verify`, `openssl s_client`, `openssl pkcs12`, `keytool`;
//! - a private key never leaves the server: PEM key blocks are not sent at
//!   all, binary key stores are not dumped, and the key ↔ certificate check
//!   compares *public* keys that OpenSSL derives on the server;
//! - passwords travel on stdin ([`super::StdinInput::lines`]) into an
//!   environment variable of that one shell (`-passin env:`), never on a
//!   command line, in the preview or in the audit.

pub mod parse;
pub mod x509;

use std::time::Duration;

use jafari_security::SecretString;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::registry::{CommandDef, Danger};
use super::shell::{Cmd, Script, check_abs_path};
use super::sudo_choice::SudoChoice;
use super::{RunOptions, ops::now_ms};
use crate::{Core, CoreError, CoreResult};
pub use parse::{
    CertCandidate, CertFile, CertFileKind, CryptoEnvironment, KeyMatch, Keystore, TlsReport,
    VerifyReport,
};

pub static CERT_SCAN: CommandDef = CommandDef::read("cert.scan", "Поиск сертификатов")
    .with_timeout(Duration::from_secs(45))
    .with_limit(1024 * 1024);
pub static CERT_INSPECT: CommandDef = CommandDef::read("cert.inspect", "Чтение сертификата")
    .with_timeout(Duration::from_secs(20))
    .with_limit(6 * 1024 * 1024);
pub static CERT_KEYSTORE: CommandDef = CommandDef::read("cert.keystore", "Чтение хранилища ключей")
    .with_timeout(Duration::from_secs(60))
    .with_limit(8 * 1024 * 1024);
pub static CERT_VERIFY: CommandDef = CommandDef::read("cert.verify", "Проверка цепочки доверия")
    .with_timeout(Duration::from_secs(20))
    .with_limit(256 * 1024);
pub static CERT_TLS: CommandDef = CommandDef::read("cert.tls", "Проверка TLS сервера")
    .with_timeout(Duration::from_secs(30))
    .with_limit(2 * 1024 * 1024);
pub static CERT_KEY_MATCH: CommandDef =
    CommandDef::read("cert.key_match", "Сверка закрытого ключа и сертификата")
        .with_timeout(Duration::from_secs(20))
        .with_limit(256 * 1024);
pub static CERT_ENV: CommandDef = CommandDef::read("cert.env", "Криптография сервера")
    .with_timeout(Duration::from_secs(20))
    .with_limit(256 * 1024);
pub static CERT_CONVERT: CommandDef =
    CommandDef::action("cert.convert", "Конвертация сертификата", Danger::Safe)
        .with_timeout(Duration::from_secs(60))
        .with_limit(256 * 1024);
pub static CERT_KEYSTORE_IMPORT: CommandDef = CommandDef::action(
    "cert.keystore_import",
    "Импорт сертификата в хранилище",
    Danger::Caution,
)
.with_timeout(Duration::from_secs(60))
.with_limit(256 * 1024);
pub static CERT_KEYSTORE_DELETE: CommandDef = CommandDef::action(
    "cert.keystore_delete",
    "Удаление записи из хранилища",
    Danger::Destructive,
)
.with_timeout(Duration::from_secs(60))
.with_limit(256 * 1024);

/// Most a PEM file is read (a system CA bundle is ~200 KiB).
const PEM_LIMIT: &str = "4194304";

/// `set -- <values>`: runtime values become `$1 $2 …` of the script, so the
/// fixed text below never has a value spliced into it.
fn positional(values: &[&str]) -> CoreResult<Cmd> {
    let mut c = Cmd::new("set").flag("--");
    for v in values {
        c = c.arg(v)?;
    }
    Ok(c)
}

pub fn scan_script() -> Script {
    Script::new()
        .raw("for d in /etc/ssl /etc/pki /etc/letsencrypt /etc/nginx /etc/apache2 /etc/httpd \
/etc/haproxy /etc/postfix /etc/dovecot /etc/ca-certificates /usr/local/share/ca-certificates \
/etc/kubernetes/pki /etc/docker/certs.d /usr/lib/jvm /opt \"$HOME\"; do [ -d \"$d\" ] && echo \"$d\"; done \
| while IFS= read -r d; do find \"$d\" -maxdepth 5 \\( -path /etc/ssl/certs -o -path '/usr/lib/jvm/*/man' \\) -prune \
-o \\( -type f -o -type l \\) \\( -name '*.pem' -o -name '*.crt' -o -name '*.cer' -o -name '*.der' \
-o -name '*.p12' -o -name '*.pfx' -o -name '*.jks' -o -name '*.keystore' -o -name '*.truststore' \
-o -name '*.key' -o -name cacerts -o -name 'ca-certificates.crt' -o -name 'ca-bundle.crt' \\) -print 2>/dev/null; done \
| head -n 2001 | while IFS= read -r f; do s=$(stat -L -c '%s|%Y' \"$f\" 2>/dev/null) && printf '%s|%s\\n' \"$s\" \"$f\"; done;")
        .raw("echo @bundles; for f in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt \
/etc/ssl/cert.pem /etc/ssl/ca-bundle.pem /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
/etc/ssl/certs/java/cacerts /etc/pki/java/cacerts; do [ -r \"$f\" ] && echo \"$f\"; done; echo @end")
}

pub fn inspect_script(path: &str) -> CoreResult<Script> {
    check_abs_path("path", path)?;
    Ok(Script::new().cmd(positional(&[path])?).raw(
        "; if [ ! -e \"$1\" ]; then echo @missing; exit 0; fi; \
if [ -d \"$1\" ]; then echo @notfile; exit 0; fi; \
if [ ! -r \"$1\" ]; then echo @denied; exit 0; fi; \
echo @size; wc -c < \"$1\"; \
m=$(head -c 8 \"$1\" | od -An -v -tx1 | tr -d ' \\n'); echo @magic; echo \"$m\"; \
if grep -q -e '-----BEGIN' \"$1\" 2>/dev/null; then \
echo @pem; sed -n -e '/-----BEGIN [A-Z0-9 ]*CERTIFICATE-----/,/-----END [A-Z0-9 ]*CERTIFICATE-----/p' \"$1\" | head -c ",
    )
    .raw(PEM_LIMIT)
    .raw(
        "; echo; \
echo @keys; grep -c -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' \"$1\"; \
echo @enckeys; grep -c -e '-----BEGIN ENCRYPTED PRIVATE KEY-----' -e 'Proc-Type: 4,ENCRYPTED' \"$1\"; \
else case \"$m\" in \
feedfeed*) echo @jks;; cececece*) echo @jceks;; \
3082????020103*|3081??020103*|3080020103*|3083??????020103*) echo @pkcs12;; \
3082????020100*|3081??020100*|3080020100*) echo @derkey;; \
*) echo @der; head -c 262144 \"$1\" | od -An -v -tx1;; esac; fi; echo @end",
    ))
}

/// Which tool reads a key store.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum KeystoreType {
    /// PKCS#12 (`.p12`, `.pfx`): OpenSSL, or keytool when there is no OpenSSL.
    Pkcs12,
    /// Java JKS / JCEKS: keytool.
    Jks,
}

/// The password is the first line on stdin.
const READ_PASS: &str = "IFS= read -r JT_PASS || JT_PASS=; export JT_PASS;";

pub fn keystore_script(path: &str, kind: KeystoreType) -> CoreResult<Script> {
    check_abs_path("path", path)?;
    let s = Script::new()
        .raw(READ_PASS)
        .cmd(positional(&[path])?)
        .raw("; [ -r \"$1\" ] || { echo @denied; exit 0; };");
    let keytool = "if [ -n \"$JT_PASS\" ]; then keytool -list -rfc -keystore \"$1\" $T -storepass:env JT_PASS 2>&1; \
else printf '\\n' | keytool -list -rfc -keystore \"$1\" $T 2>&1; fi; echo @rc; echo $?;";
    Ok(match kind {
        KeystoreType::Pkcs12 => s
            .raw(
                "if command -v openssl >/dev/null 2>&1; then echo @openssl; \
out=$(openssl pkcs12 -in \"$1\" -nokeys -info -passin env:JT_PASS 2>&1); rc=$?; \
if [ $rc -ne 0 ] && printf '%s' \"$out\" | grep -qi -e unsupported -e 'rc2'; then \
out=$(openssl pkcs12 -legacy -in \"$1\" -nokeys -info -passin env:JT_PASS 2>&1); rc=$?; echo @legacy; fi; \
echo @out; printf '%s\\n' \"$out\"; echo @rc; echo $rc; \
elif command -v keytool >/dev/null 2>&1; then echo @keytool; T='-storetype PKCS12'; echo @out;",
            )
            .raw(keytool)
            .raw(" else echo @notool; fi; echo @end"),
        KeystoreType::Jks => s
            .raw("if command -v keytool >/dev/null 2>&1; then echo @keytool; T=; echo @out;")
            .raw(keytool)
            .raw(" else echo @notool; fi; echo @end"),
    })
}

pub fn verify_script(path: &str, ca_file: Option<&str>) -> CoreResult<Script> {
    check_abs_path("path", path)?;
    if let Some(ca) = ca_file {
        check_abs_path("caFile", ca)?;
    }
    let s = Script::new()
        .raw("command -v openssl >/dev/null 2>&1 || { echo @notool; exit 0; };")
        .cmd(positional(&[path, ca_file.unwrap_or("")])?)
        .raw(
            "; if [ -n \"$2\" ]; then CA=\"-CAfile\"; else CA=; fi; \
if grep -q -e '-----BEGIN' \"$1\" 2>/dev/null; then \
if [ -n \"$CA\" ]; then openssl verify -CAfile \"$2\" -untrusted \"$1\" \"$1\" 2>&1; \
else openssl verify -untrusted \"$1\" \"$1\" 2>&1; fi; \
else if [ -n \"$CA\" ]; then openssl x509 -inform DER -in \"$1\" 2>&1 | openssl verify -CAfile \"$2\" 2>&1; \
else openssl x509 -inform DER -in \"$1\" 2>&1 | openssl verify 2>&1; fi; fi; echo @rc; echo $?",
        );
    Ok(s)
}

/// A host for `-connect`: a DNS name or an IP address, nothing else.
pub fn check_host(field: &str, host: &str) -> CoreResult<()> {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let ok = !host.is_empty()
        && host.len() <= 253
        && !host.starts_with('-')
        && (bare.parse::<std::net::IpAddr>().is_ok()
            || host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(field, "not a host name or IP address"))
    }
}

fn connect_target(host: &str, port: u16) -> String {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if bare.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{bare}]:{port}")
    } else {
        format!("{bare}:{port}")
    }
}

pub fn tls_script(host: &str, port: u16, server_name: Option<&str>) -> CoreResult<Script> {
    check_host("host", host)?;
    if port == 0 {
        return Err(CoreError::invalid("port", "must be 1–65535"));
    }
    let sni = server_name.unwrap_or(host);
    check_host("serverName", sni)?;
    // SNI is a DNS name; an IP address is sent without it.
    let sni = if sni
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<std::net::IpAddr>()
        .is_ok()
    {
        ""
    } else {
        sni
    };
    Ok(Script::new()
        .raw("command -v openssl >/dev/null 2>&1 || { echo @notool; exit 0; };")
        .cmd(positional(&[&connect_target(host, port), sni])?)
        .raw(
            "; if command -v timeout >/dev/null 2>&1; then TO='timeout 20'; else TO=; fi; \
if [ -n \"$2\" ]; then echo Q | $TO openssl s_client -connect \"$1\" -servername \"$2\" -verify_hostname \"$2\" -showcerts 2>&1; \
else echo Q | $TO openssl s_client -connect \"$1\" -showcerts 2>&1; fi; echo @rc; echo $?",
        ))
}

pub fn key_match_script(cert: &str, key: &str) -> CoreResult<Script> {
    check_abs_path("certPath", cert)?;
    check_abs_path("keyPath", key)?;
    Ok(Script::new()
        .raw(READ_PASS)
        .raw("command -v openssl >/dev/null 2>&1 || { echo @notool; exit 0; };")
        .cmd(positional(&[cert, key])?)
        .raw(
            "; [ -r \"$2\" ] || { echo @keydenied; exit 0; }; \
echo @cert; { openssl x509 -in \"$1\" -noout -pubkey 2>/dev/null || openssl x509 -inform DER -in \"$1\" -noout -pubkey 2>&1; }; \
echo @key; { openssl pkey -in \"$2\" -passin env:JT_PASS -pubout 2>/dev/null || openssl pkey -inform DER -in \"$2\" -passin env:JT_PASS -pubout 2>&1; }; \
echo @end",
        ))
}

pub fn env_script() -> Script {
    Script::new().raw(
        "echo @openssl; openssl version 2>/dev/null; \
echo @providers; openssl list -providers 2>/dev/null; \
echo @engines; openssl engine 2>/dev/null; \
echo @pkalgs; openssl list -public-key-algorithms 2>/dev/null | grep -i -e gost -e sm2 | head -20; \
echo @keytool; command -v keytool 2>/dev/null; \
echo @java; java -version 2>&1 | head -1; echo @end",
    )
}

/// What a conversion produces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ConvertKind {
    PemToDer,
    DerToPem,
    /// Certificates only (`-nokeys`): no unencrypted key is written.
    Pkcs12ToPem,
    /// Certificate + key → PKCS#12 protected by a password.
    PemToPkcs12,
    JksToPkcs12,
}

#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ConvertRequest {
    pub kind: ConvertKind,
    pub input: String,
    pub output: String,
    /// The private key for `pemToPkcs12`.
    #[serde(default)]
    pub key: Option<String>,
}

pub fn convert_script(req: &ConvertRequest) -> CoreResult<Script> {
    check_abs_path("input", &req.input)?;
    check_abs_path("output", &req.output)?;
    if req.input == req.output {
        return Err(CoreError::invalid("output", "must differ from the input"));
    }
    let key = req.key.as_deref().unwrap_or("");
    if req.kind == ConvertKind::PemToPkcs12 {
        check_abs_path("key", key)?;
    }
    // New files are private (a PKCS#12 holds a key); nothing is overwritten.
    let s = Script::new()
        .raw("IFS= read -r JT_PASS || JT_PASS=; IFS= read -r JT_PASS2 || JT_PASS2=; export JT_PASS JT_PASS2;")
        .cmd(positional(&[&req.input, &req.output, key])?)
        .raw("; [ -e \"$2\" ] && { echo @exists; exit 3; }; umask 077;");
    Ok(match req.kind {
        ConvertKind::PemToDer => {
            s.raw(" openssl x509 -in \"$1\" -outform DER -out \"$2\" 2>&1")
        }
        ConvertKind::DerToPem => {
            s.raw(" openssl x509 -inform DER -in \"$1\" -out \"$2\" 2>&1")
        }
        ConvertKind::Pkcs12ToPem => s.raw(
            " openssl pkcs12 -in \"$1\" -nokeys -passin env:JT_PASS -out \"$2\" 2>&1 \
|| openssl pkcs12 -legacy -in \"$1\" -nokeys -passin env:JT_PASS -out \"$2\" 2>&1",
        ),
        ConvertKind::PemToPkcs12 => s.raw(
            " [ -n \"$JT_PASS\" ] || { echo @nopass; exit 4; }; \
openssl pkcs12 -export -in \"$1\" -inkey \"$3\" -passin env:JT_PASS2 -passout env:JT_PASS -out \"$2\" 2>&1",
        ),
        ConvertKind::JksToPkcs12 => s.raw(
            " [ -n \"$JT_PASS\" ] || { echo @nopass; exit 4; }; \
keytool -importkeystore -noprompt -srckeystore \"$1\" -destkeystore \"$2\" -deststoretype PKCS12 \
-srcstorepass:env JT_PASS -deststorepass:env JT_PASS2 2>&1",
        ),
    })
}

/// A keytool alias: letters, digits and `._-` (and spaces, which keytool
/// keeps), no option look-alikes.
pub fn check_alias(alias: &str) -> CoreResult<()> {
    let ok = !alias.trim().is_empty()
        && alias.len() <= 128
        && !alias.starts_with('-')
        && alias
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' '));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid("alias", "unexpected characters"))
    }
}

pub fn keystore_import_script(keystore: &str, alias: &str, cert: &str) -> CoreResult<Script> {
    check_abs_path("keystore", keystore)?;
    check_abs_path("certPath", cert)?;
    check_alias(alias)?;
    Ok(Script::new()
        .raw(READ_PASS)
        .raw("command -v keytool >/dev/null 2>&1 || { echo @notool; exit 5; };")
        .cmd(positional(&[keystore, alias, cert])?)
        .raw(
            "; [ -n \"$JT_PASS\" ] || { echo @nopass; exit 4; }; \
keytool -importcert -noprompt -keystore \"$1\" -alias \"$2\" -file \"$3\" -storepass:env JT_PASS 2>&1",
        ))
}

pub fn keystore_delete_script(keystore: &str, alias: &str) -> CoreResult<Script> {
    check_abs_path("keystore", keystore)?;
    check_alias(alias)?;
    Ok(Script::new()
        .raw(READ_PASS)
        .raw("command -v keytool >/dev/null 2>&1 || { echo @notool; exit 5; };")
        .cmd(positional(&[keystore, alias])?)
        .raw(
            "; [ -n \"$JT_PASS\" ] || { echo @nopass; exit 4; }; \
keytool -delete -noprompt -keystore \"$1\" -alias \"$2\" -storepass:env JT_PASS 2>&1",
        ))
}

/// The outcome of an action that writes on the server.
fn action_result(out: &super::CommandOutput) -> CoreResult<()> {
    if out.success() {
        return Ok(());
    }
    let text = out.stdout.trim();
    if text.contains("@exists") {
        return Err(CoreError::domain(
            "cert.exists",
            "the output file already exists",
        ));
    }
    if text.contains("@nopass") {
        return Err(CoreError::invalid("password", "a password is required"));
    }
    if text.contains("@notool") {
        return Err(CoreError::domain(
            "cert.no_tool",
            "keytool is not installed",
        ));
    }
    if parse::wrong_password(text) {
        return Err(CoreError::domain("cert.wrong_password", "wrong password"));
    }
    let last = text
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("failed");
    Err(CoreError::domain(
        "cert.failed",
        last.chars().take(300).collect::<String>(),
    ))
}

fn secret(p: Option<String>) -> SecretString {
    SecretString::new(p.unwrap_or_default())
}

/// The confirmation's rule: `confirmed` from the UI after the preview.
fn opts(sudo: SudoChoice, confirmed: bool) -> RunOptions {
    RunOptions {
        sudo: sudo.into_sudo(),
        confirmed,
        ..RunOptions::default()
    }
}

/// [`opts`] with passwords for the script's `read -r` lines (ADR-0034).
fn opts_with(
    sudo: SudoChoice,
    confirmed: bool,
    secrets: &[&SecretString],
) -> CoreResult<RunOptions> {
    Ok(RunOptions {
        stdin: Some(super::StdinInput::lines(secrets)?),
        ..opts(sudo, confirmed)
    })
}

impl Core {
    /// Certificate and key store files in the usual places (ТЗ §14).
    pub async fn cert_scan(
        &self,
        session_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<parse::CertScan> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_SCAN,
                scan_script(),
                opts(sudo, false),
            )
            .await?;
        Ok(parse::parse_scan(&out.stdout, out.truncated))
    }

    /// One certificate file: its certificates parsed here, or what it is.
    pub async fn cert_inspect(
        &self,
        session_id: &str,
        path: &str,
        sudo: SudoChoice,
    ) -> CoreResult<CertFile> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_INSPECT,
                inspect_script(path)?,
                opts(sudo, false),
            )
            .await?;
        Ok(parse::parse_inspect(
            path,
            &out.stdout,
            out.truncated,
            now_ms(),
        ))
    }

    pub async fn cert_keystore(
        &self,
        session_id: &str,
        path: &str,
        kind: KeystoreType,
        password: Option<String>,
        sudo: SudoChoice,
    ) -> CoreResult<Keystore> {
        let pass = secret(password);
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_KEYSTORE,
                keystore_script(path, kind)?,
                opts_with(sudo, false, &[&pass])?,
            )
            .await?;
        Ok(parse::parse_keystore(path, &out.stdout, now_ms()))
    }

    pub async fn cert_verify(
        &self,
        session_id: &str,
        path: &str,
        ca_file: Option<String>,
        sudo: SudoChoice,
    ) -> CoreResult<VerifyReport> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_VERIFY,
                verify_script(path, ca_file.as_deref().filter(|c| !c.is_empty()))?,
                opts(sudo, false),
            )
            .await?;
        Ok(parse::parse_verify(&out.stdout))
    }

    /// The TLS handshake with `host:port` as the server sees it.
    pub async fn cert_tls(
        &self,
        session_id: &str,
        host: &str,
        port: u16,
        server_name: Option<String>,
    ) -> CoreResult<TlsReport> {
        let host = host.trim();
        let sni = server_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_TLS,
                tls_script(host, port, sni)?,
                RunOptions::default(),
            )
            .await?;
        Ok(parse::parse_tls(
            &connect_target(host, port),
            sni.unwrap_or(host),
            &out.stdout,
            now_ms(),
        ))
    }

    pub async fn cert_key_match(
        &self,
        session_id: &str,
        cert_path: &str,
        key_path: &str,
        password: Option<String>,
        sudo: SudoChoice,
    ) -> CoreResult<KeyMatch> {
        let pass = secret(password);
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_KEY_MATCH,
                key_match_script(cert_path, key_path)?,
                opts_with(sudo, false, &[&pass])?,
            )
            .await?;
        Ok(parse::parse_key_match(&out.stdout))
    }

    pub async fn cert_env(&self, session_id: &str) -> CoreResult<CryptoEnvironment> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_ENV,
                env_script(),
                RunOptions::default(),
            )
            .await?;
        Ok(parse::parse_env(&out.stdout))
    }

    /// Converts a file into a NEW file next to it (never overwrites).
    pub async fn cert_convert(
        &self,
        session_id: &str,
        req: ConvertRequest,
        password: Option<String>,
        key_password: Option<String>,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        // `JT_PASS` is the store's password, `JT_PASS2` the key's (for
        // pemToPkcs12) or the destination's (for jksToPkcs12: the same).
        let pass = secret(password);
        let second = match req.kind {
            ConvertKind::JksToPkcs12 => SecretString::new(pass.expose().to_owned()),
            _ => secret(key_password),
        };
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_CONVERT,
                convert_script(&req)?,
                opts_with(sudo, confirmed, &[&pass, &second])?,
            )
            .await?;
        action_result(&out)
    }

    #[allow(clippy::too_many_arguments)] // one IPC call, flat like its command
    pub async fn cert_keystore_import(
        &self,
        session_id: &str,
        keystore: &str,
        alias: &str,
        cert_path: &str,
        password: Option<String>,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        let pass = secret(password);
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_KEYSTORE_IMPORT,
                keystore_import_script(keystore, alias, cert_path)?,
                opts_with(sudo, confirmed, &[&pass])?,
            )
            .await?;
        action_result(&out)
    }

    pub async fn cert_keystore_delete(
        &self,
        session_id: &str,
        keystore: &str,
        alias: &str,
        password: Option<String>,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<()> {
        let pass = secret(password);
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &CERT_KEYSTORE_DELETE,
                keystore_delete_script(keystore, alias)?,
                opts_with(sudo, confirmed, &[&pass])?,
            )
            .await?;
        action_result(&out)
    }

    /// Whether `host` is covered by a certificate (RFC 6125), checked here.
    pub fn cert_check_hostname(&self, pem: &str, host: &str) -> CoreResult<x509::HostnameCheck> {
        let host = host.trim();
        if host.is_empty() || host.len() > 253 {
            return Err(CoreError::invalid("host", "is empty or too long"));
        }
        let (certs, errors) = x509::parse_pem(pem, now_ms());
        match certs.first() {
            Some(c) => Ok(x509::check_hostname(c, host)),
            None => Err(CoreError::invalid(
                "pem",
                errors
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| "no certificate".into()),
            )),
        }
    }

    /// Saves certificates (public data only) to a file on this computer:
    /// PEM (a bundle) or DER (one certificate).
    pub async fn cert_export_local(
        &self,
        pem: String,
        der: bool,
        dest: std::path::PathBuf,
    ) -> CoreResult<()> {
        if !dest.is_absolute() {
            return Err(CoreError::invalid("path", "must be an absolute path"));
        }
        let ders = x509::pem_to_der_list(&pem).map_err(|e| CoreError::invalid("pem", e))?;
        let bytes = match (der, ders.as_slice()) {
            (_, []) => return Err(CoreError::invalid("pem", "no certificate")),
            (true, [one]) => one.clone(),
            (true, _) => {
                return Err(CoreError::invalid("pem", "DER holds one certificate"));
            }
            (false, all) => {
                let mut text = String::new();
                for d in all {
                    text.push_str(
                        &x509_cert::der::pem::encode_string(
                            "CERTIFICATE",
                            x509_cert::der::pem::LineEnding::LF,
                            d,
                        )
                        .map_err(|e| CoreError::Internal(e.to_string()))?,
                    );
                }
                text.into_bytes()
            }
        };
        tokio::task::spawn_blocking(move || std::fs::write(&dest, bytes))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))?
            .map_err(|e| CoreError::domain("cert.export_failed", e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::shell::SudoWrap;

    #[test]
    fn values_only_enter_as_positional_parameters() {
        let hostile = "/tmp/$(reboot) 'x'; rm -rf /";
        for s in [
            inspect_script(hostile).unwrap(),
            keystore_script(hostile, KeystoreType::Jks).unwrap(),
            keystore_script(hostile, KeystoreType::Pkcs12).unwrap(),
            verify_script(hostile, Some(hostile)).unwrap(),
            key_match_script(hostile, hostile).unwrap(),
        ] {
            let body = s.body();
            // The value appears once, single-quoted, in `set --`.
            assert!(
                body.contains("set -- '/tmp/$(reboot) '\\''x'\\''; rm -rf /'"),
                "{body}"
            );
            assert!(s.command_line(SudoWrap::None).is_ok());
        }
        assert!(inspect_script("relative/path").is_err());
        assert!(inspect_script("/a\nb").is_err());
    }

    #[test]
    fn tls_targets_are_checked() {
        assert!(tls_script("example.com", 443, None).is_ok());
        assert!(
            tls_script("10.0.0.1", 8443, None)
                .unwrap()
                .body()
                .contains("set -- 10.0.0.1:8443 ''")
        );
        assert!(
            tls_script("::1", 443, None)
                .unwrap()
                .body()
                .contains("'[::1]:443'")
        );
        assert!(tls_script("-oProxyCommand=x", 443, None).is_err());
        assert!(tls_script("a b", 443, None).is_err());
        assert!(tls_script("example.com", 0, None).is_err());
        assert!(tls_script("example.com", 443, Some("$(id)")).is_err());
    }

    #[test]
    fn conversions_never_overwrite_and_keep_files_private() {
        let req = ConvertRequest {
            kind: ConvertKind::PemToPkcs12,
            input: "/etc/ssl/a.pem".into(),
            output: "/etc/ssl/a.p12".into(),
            key: Some("/etc/ssl/a.key".into()),
        };
        let body = convert_script(&req).unwrap().body();
        assert!(body.contains("[ -e \"$2\" ] && { echo @exists; exit 3; }; umask 077;"));
        assert!(body.contains("-passout env:JT_PASS"));
        assert!(!body.contains("pass:"), "no password on the command line");
        let same = ConvertRequest {
            output: req.input.clone(),
            ..req.clone()
        };
        assert!(convert_script(&same).is_err());
        let no_key = ConvertRequest { key: None, ..req };
        assert!(convert_script(&no_key).is_err());
    }

    #[test]
    fn aliases() {
        assert!(check_alias("web leaf").is_ok());
        assert!(check_alias("my-ca_2024.v1").is_ok());
        assert!(check_alias("-storepass").is_err());
        assert!(check_alias("a;b").is_err());
        assert!(check_alias("").is_err());
    }

    #[test]
    fn action_outcomes() {
        let out = |code: u32, stdout: &str| super::super::CommandOutput {
            stdout: stdout.into(),
            stderr: String::new(),
            exit_code: Some(code),
            truncated: false,
            duration_ms: 1,
        };
        assert!(action_result(&out(0, "")).is_ok());
        assert_eq!(
            action_result(&out(3, "@exists\n")).unwrap_err().code(),
            "cert.exists"
        );
        assert_eq!(
            action_result(&out(
                1,
                "keytool error: java.io.IOException: Keystore was tampered with, or password was incorrect\n"
            ))
            .unwrap_err()
            .code(),
            "cert.wrong_password"
        );
        let e = action_result(&out(
            1,
            "keytool error: java.lang.Exception: Certificate not imported, alias <x> already exists\n",
        ))
        .unwrap_err();
        assert_eq!(e.code(), "cert.failed");
        assert!(e.to_string().contains("already exists"));
    }

    #[tokio::test]
    async fn local_export_refuses_keys_and_relative_paths() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::Core::open_with(
            crate::Paths::under(dir.path()),
            crate::CoreOptions {
                use_keychain: false,
                ..Default::default()
            },
        )
        .unwrap();
        let pem = x509::tests::LEAF.to_owned();
        let dest = dir.path().join("leaf.der");
        core.cert_export_local(pem.clone(), true, dest.clone())
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            include_bytes!("fixtures/leaf.der")
        );
        let with_key =
            format!("{pem}-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
        assert!(
            core.cert_export_local(with_key, false, dir.path().join("x.pem"))
                .await
                .is_err()
        );
        assert!(
            core.cert_export_local(pem, false, "rel.pem".into())
                .await
                .is_err()
        );
    }
}
