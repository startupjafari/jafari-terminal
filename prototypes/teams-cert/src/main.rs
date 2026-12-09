//! Teams phase 0 prototype (docs/teams/ROADMAP.md, Ф0): proves the level-B
//! access model end to end against a real OpenSSH sshd before any product code.
//!
//!   run.sh  → starts the container, then: teams-cert-spike <container> <port> <workdir>
//!
//! Each scenario prints `PASS`/`FAIL` with what was expected; the process exits
//! non-zero if any scenario failed.

mod krl;

use std::borrow::Cow;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use russh::client::{self, Handle};
use russh::keys::ssh_key::certificate::{Builder, CertType};
use russh::keys::ssh_key::private::{Ed25519Keypair, KeypairData};
use russh::keys::ssh_key::{Fingerprint, HashAlg, LineEnding};
use russh::keys::{Algorithm, Certificate, PrivateKey, PublicKey, PublicKeyOrCertificate};
use russh::{ChannelMsg, Preferred};

const HOST_NAME: &str = "prod-01.acme.internal";

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

fn new_key(comment: &str) -> Result<PrivateKey> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|e| anyhow!("getrandom: {e}"))?;
    Ok(PrivateKey::new(
        KeypairData::Ed25519(Ed25519Keypair::from_seed(&seed)),
        comment,
    )?)
}

fn nonce() -> Result<Vec<u8>> {
    let mut n = vec![0u8; 32];
    getrandom::fill(&mut n).map_err(|e| anyhow!("getrandom: {e}"))?;
    Ok(n)
}

/// What the Team Server does on "issue certificate" (TD-003).
struct UserCert<'a> {
    serial: u64,
    key_id: &'a str,
    principals: &'a [&'a str],
    valid_after: u64,
    valid_before: u64,
}

fn sign_user(ca: &PrivateKey, subject: &PublicKey, c: &UserCert) -> Result<Certificate> {
    let mut b = Builder::new(nonce()?, subject.key_data().clone(), c.valid_after, c.valid_before)?;
    b.serial(c.serial)?
        .cert_type(CertType::User)?
        .key_id(c.key_id)?
        .extension("permit-pty", "")?;
    for p in c.principals {
        b.valid_principal(*p)?;
    }
    Ok(b.sign(ca)?)
}

fn sign_host(ca: &PrivateKey, host_key: &PublicKey) -> Result<Certificate> {
    let t = now();
    let mut b = Builder::new(nonce()?, host_key.key_data().clone(), t - 60, t + 30 * 86400)?;
    b.serial(1)?
        .cert_type(CertType::Host)?
        .key_id(format!("host/{HOST_NAME}"))?
        .valid_principal(HOST_NAME)?;
    Ok(b.sign(ca)?)
}

// ---------- container plumbing (stands in for the team agent) ----------

struct Box_ {
    name: String,
}

impl Box_ {
    fn put(&self, path: &str, bytes: &[u8]) -> Result<()> {
        use std::io::Write;
        let mut child = Command::new("docker")
            .args(["exec", "-i", &self.name, "sh", "-c", &format!("cat > {path}")])
            .stdin(Stdio::piped())
            .spawn()?;
        child.stdin.take().unwrap().write_all(bytes)?;
        if !child.wait()?.success() {
            bail!("docker put {path} failed");
        }
        Ok(())
    }

    fn sh(&self, cmd: &str) -> Result<String> {
        let out = Command::new("docker")
            .args(["exec", &self.name, "sh", "-c", cmd])
            .output()?;
        if !out.status.success() {
            bail!("docker exec `{cmd}`: {}", String::from_utf8_lossy(&out.stderr));
        }
        Ok(String::from_utf8(out.stdout)?)
    }

    fn logs(&self) -> Result<String> {
        let out = Command::new("docker").args(["logs", &self.name]).output()?;
        Ok(String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr))
    }
}

// ---------- the Terminal side ----------

struct Client {
    trusted_host_cas: Vec<Fingerprint>,
    host: String,
}

impl client::Handler for Client {
    type Error = russh::Error;

    /// Team servers are trusted by host certificate only (ARCHITECTURE.md §3.2):
    /// signed by a host CA of the space, of type host, naming this host, in date.
    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::Certificate(cert) = key else {
            return Ok(false);
        };
        Ok(cert.cert_type() == CertType::Host
            && cert.validate(self.trusted_host_cas.iter()).is_ok()
            && cert.valid_principals().iter().any(|p| p == &self.host))
    }
}

#[derive(Debug, PartialEq)]
enum Outcome {
    /// Logged in; `id -un` printed this.
    LoggedIn(String),
    /// The client refused the server (host certificate not trusted).
    HostRejected,
    /// sshd refused the user certificate.
    AuthRejected,
}

async fn login(
    port: u16,
    host_ca: &Fingerprint,
    user: &str,
    device: &Arc<PrivateKey>,
    cert: &Certificate,
) -> Result<Outcome> {
    let config = Arc::new(client::Config {
        preferred: Preferred {
            host_key_certificates: Cow::Borrowed(&[Algorithm::Ed25519]),
            ..Preferred::default()
        },
        inactivity_timeout: Some(Duration::from_secs(10)),
        ..Default::default()
    });
    let handler = Client {
        trusted_host_cas: vec![host_ca.clone()],
        host: HOST_NAME.into(),
    };
    let mut h: Handle<Client> = match client::connect(config, ("127.0.0.1", port), handler).await {
        Ok(h) => h,
        Err(russh::Error::UnknownKey) => return Ok(Outcome::HostRejected),
        Err(e) => return Err(e.into()),
    };
    let auth = h
        .authenticate_openssh_cert(user, device.clone(), cert.clone())
        .await?;
    if !auth.success() {
        return Ok(Outcome::AuthRejected);
    }
    let mut ch = h.channel_open_session().await?;
    ch.exec(true, "id -un").await?;
    let mut out = Vec::new();
    while let Some(msg) = ch.wait().await {
        if let ChannelMsg::Data { data } = msg {
            out.extend_from_slice(&data);
        }
    }
    h.disconnect(russh::Disconnect::ByApplication, "", "en").await.ok();
    Ok(Outcome::LoggedIn(String::from_utf8(out)?.trim().to_string()))
}

// ---------- scenarios ----------

struct Report {
    failed: usize,
}

impl Report {
    fn check(&mut self, name: &str, expected: &Outcome, actual: &Outcome) {
        if expected == actual {
            println!("PASS  {name}: {actual:?}");
        } else {
            self.failed += 1;
            println!("FAIL  {name}: expected {expected:?}, got {actual:?}");
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let [_, container, port, work] = args.as_slice() else {
        bail!("usage: teams-cert-spike <container> <port> <workdir>");
    };
    let port: u16 = port.parse()?;
    let work = PathBuf::from(work);
    let srv = Box_ { name: container.clone() };
    let mut r = Report { failed: 0 };

    // Team Server state: two CAs (TD-004), plus a CA of another company.
    let user_ca = new_key("acme user CA")?;
    let host_ca = new_key("acme host CA")?;
    let foreign_ca = new_key("other company CA")?;
    let host_ca_fp = host_ca.public_key().fingerprint(HashAlg::Sha256);
    let foreign_fp = foreign_ca.public_key().fingerprint(HashAlg::Sha256);

    // "Prepare server": trust the user CA, map OS users to principals, empty
    // KRL, host certificate signed by the host CA.
    srv.put(
        "/etc/ssh/jafari-team/user_ca.pub",
        user_ca.public_key().to_openssh()?.as_bytes(),
    )?;
    srv.put("/etc/ssh/jafari-team/principals/deploy", b"env-staging\nenv-prod\n")?;
    srv.put("/etc/ssh/jafari-team/principals/intern", b"env-dev\n")?;
    let empty = krl::Krl { version: 1, comment: "acme".into(), ..Default::default() };
    srv.put("/etc/ssh/jafari-team/revoked.krl", &empty.encode(now()))?;
    let host_pub = PublicKey::from_openssh(&srv.sh("cat /etc/ssh/ssh_host_ed25519_key.pub")?)?;
    let host_cert = sign_host(&host_ca, &host_pub)?;
    srv.put(
        "/etc/ssh/ssh_host_ed25519_key-cert.pub",
        host_cert.to_openssh()?.as_bytes(),
    )?;
    srv.sh("kill -HUP 1")?; // sshd re-reads config and loads the host certificate
    tokio::time::sleep(Duration::from_millis(800)).await;

    // Terminal: one device key per (person, laptop); private part never leaves it.
    let alice_laptop = Arc::new(new_key("alice@acme laptop-1")?);
    let bob_laptop = Arc::new(new_key("bob@acme laptop-7")?);
    let t = now();
    let ops = |serial, key_id, principals| UserCert {
        serial,
        key_id,
        principals,
        valid_after: t - 60,
        valid_before: t + 8 * 3600,
    };

    // 1. Happy path: DevOps (staging+prod) logs in as deploy.
    let alice = sign_user(&user_ca, alice_laptop.public_key(), &ops(1001, "alice@acme/laptop-1/1001", &["env-staging", "env-prod"]))?;
    let started = Instant::now();
    let got = login(port, &host_ca_fp, "deploy", &alice_laptop, &alice).await?;
    let login_ms = started.elapsed().as_millis();
    r.check("1 DevOps cert, prod server, OS user deploy", &Outcome::LoggedIn("deploy".into()), &got);

    // 2. Intern (env-dev only) cannot become deploy, but can be intern.
    let bob = sign_user(&user_ca, bob_laptop.public_key(), &ops(2001, "bob@acme/laptop-7/2001", &["env-dev"]))?;
    r.check("2a intern cert as deploy (needs env-prod)", &Outcome::AuthRejected, &login(port, &host_ca_fp, "deploy", &bob_laptop, &bob).await?);
    r.check("2b intern cert as intern (env-dev)", &Outcome::LoggedIn("intern".into()), &login(port, &host_ca_fp, "intern", &bob_laptop, &bob).await?);

    // 3. Expired certificate.
    let expired = sign_user(&user_ca, alice_laptop.public_key(), &UserCert { valid_after: t - 7200, valid_before: t - 3600, ..ops(1002, "alice@acme/laptop-1/1002", &["env-prod"]) })?;
    r.check("3 expired cert", &Outcome::AuthRejected, &login(port, &host_ca_fp, "deploy", &alice_laptop, &expired).await?);

    // 4. Certificate from another company's CA.
    let forged = sign_user(&foreign_ca, alice_laptop.public_key(), &ops(1003, "alice@acme/laptop-1/1003", &["env-prod"]))?;
    r.check("4 cert from a foreign CA", &Outcome::AuthRejected, &login(port, &host_ca_fp, "deploy", &alice_laptop, &forged).await?);

    // 5. Client trusts only its own space's host CA: a server presenting a
    //    certificate from another CA is refused before any credential is sent.
    r.check("5 server not certified by our host CA", &Outcome::HostRejected, &login(port, &foreign_fp, "deploy", &alice_laptop, &alice).await?);

    // 6. Instant revocation by serial: 1001 stops working, a fresh 1004 works.
    let alice2 = sign_user(&user_ca, alice_laptop.public_key(), &ops(1004, "alice@acme/laptop-1/1004", &["env-prod"]))?;
    let by_serial = krl::Krl {
        version: 2,
        comment: "acme".into(),
        ca_key: user_ca.public_key().to_bytes()?,
        serials: vec![1001],
        ..Default::default()
    };
    let krl_path = work.join("revoked.krl");
    std::fs::write(&krl_path, by_serial.encode(now()))?;
    srv.put("/etc/ssh/jafari-team/revoked.krl", &std::fs::read(&krl_path)?)?;
    r.check("6a revoked serial 1001", &Outcome::AuthRejected, &login(port, &host_ca_fp, "deploy", &alice_laptop, &alice).await?);
    r.check("6b same device, serial 1004", &Outcome::LoggedIn("deploy".into()), &login(port, &host_ca_fp, "deploy", &alice_laptop, &alice2).await?);

    // Cross-check our encoder with OpenSSH's own parser (ssh-keygen -Q).
    std::fs::write(work.join("alice-1001-cert.pub"), alice.to_openssh()?)?;
    std::fs::write(work.join("alice-1004-cert.pub"), alice2.to_openssh()?)?;
    let q = |f: &str| -> Result<bool> {
        let s = Command::new("ssh-keygen")
            .args(["-Q", "-f"])
            .arg(&krl_path)
            .arg(work.join(f))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?;
        Ok(!s.success()) // exit 1 = revoked
    };
    let (a, b) = (q("alice-1001-cert.pub")?, q("alice-1004-cert.pub")?);
    let parsed = if a && !b { "LoggedIn(\"1001 revoked, 1004 ok\")" } else { "mismatch" };
    if parsed == "mismatch" {
        r.failed += 1;
        println!("FAIL  6c ssh-keygen -Q disagrees: 1001 revoked={a}, 1004 revoked={b}");
    } else {
        println!("PASS  6c ssh-keygen -Q parses our KRL: 1001 revoked, 1004 not");
    }

    // 7. Lost laptop: revoke the device key itself → every cert on it dies,
    //    even one issued afterwards by mistake; other people are unaffected.
    let alice3 = sign_user(&user_ca, alice_laptop.public_key(), &ops(1005, "alice@acme/laptop-1/1005", &["env-prod"]))?;
    let by_device = krl::Krl {
        version: 3,
        comment: "acme".into(),
        ca_key: user_ca.public_key().to_bytes()?,
        serials: vec![1001],
        keys: vec![alice_laptop.public_key().to_bytes()?],
        ..Default::default()
    };
    srv.put("/etc/ssh/jafari-team/revoked.krl", &by_device.encode(now()))?;
    r.check("7a revoked device key, new cert 1005", &Outcome::AuthRejected, &login(port, &host_ca_fp, "deploy", &alice_laptop, &alice3).await?);
    r.check("7b other person unaffected", &Outcome::LoggedIn("intern".into()), &login(port, &host_ca_fp, "intern", &bob_laptop, &bob).await?);

    // 8. Revoke a person by key id (SCIM offboarding of everything "bob@acme/...").
    let by_id = krl::Krl {
        version: 4,
        comment: "acme".into(),
        ca_key: user_ca.public_key().to_bytes()?,
        key_ids: vec!["bob@acme/laptop-7/2001".into()],
        ..Default::default()
    };
    srv.put("/etc/ssh/jafari-team/revoked.krl", &by_id.encode(now()))?;
    r.check("8 revoked by key id", &Outcome::AuthRejected, &login(port, &host_ca_fp, "intern", &bob_laptop, &bob).await?);

    // 9. Server-side attribution: sshd itself logs whose certificate came in.
    let logs = srv.logs()?;
    let line = logs
        .lines()
        .find(|l| l.contains("Accepted publickey") && l.contains("alice@acme/laptop-1/1001"))
        .context("no sshd 'Accepted publickey … ID alice@…' line")?;
    println!("PASS  9 sshd log names the person: {}", line.trim());

    // 10. Issuing cost.
    let n = 1000;
    let started = Instant::now();
    for i in 0..n {
        sign_user(&user_ca, bob_laptop.public_key(), &ops(10_000 + i, "bench", &["env-dev"]))?;
    }
    let per = started.elapsed().as_secs_f64() * 1e6 / n as f64;
    println!("INFO  signing: {per:.0} µs per certificate; first login incl. handshake: {login_ms} ms");

    std::fs::write(work.join("user_ca.pub"), user_ca.public_key().to_openssh()?)?;
    let _ = LineEnding::LF;
    if r.failed > 0 {
        bail!("{} scenario(s) failed", r.failed);
    }
    println!("ALL PASS");
    Ok(())
}
