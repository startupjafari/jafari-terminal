//! Validation of an [`AgentBundle`] before any of it reaches a file.
//!
//! The Team Server is trusted to decide *who* may log in, not to write
//! arbitrary text into sshd's files: OS user names become file names and
//! every line is read by sshd, so each field is checked for shape here
//! (threat T11: a hostile or broken answer must not turn into a path
//! traversal or an sshd option).

use std::collections::BTreeMap;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use jafari_team_proto::AgentBundle;

use crate::krl;

const HEADER: &str = "# Managed by jafari-team-agent (Jafari Terminal Teams). Do not edit.\n";
const KRL_MAX: usize = 32 * 1024 * 1024;
const CA_KEY_TYPES: [&str; 7] = [
    "ssh-ed25519",
    "ssh-rsa",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "sk-ssh-ed25519@openssh.com",
    "sk-ecdsa-sha2-nistp256@openssh.com",
];
const HOST_CERT_TYPE: &str = "ssh-ed25519-cert-v01@openssh.com";

/// File contents for everything but the revocation list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trust {
    /// `TrustedUserCAKeys`.
    pub user_ca: Vec<u8>,
    /// `AuthorizedPrincipalsFile` per OS user. A user without principals has
    /// no entry: with no file, no certificate logs in as that user.
    pub principals: BTreeMap<String, Vec<u8>>,
    pub host_cert: Option<Vec<u8>>,
    /// `SHA256:…` of every user CA key, as sshd names the CA of a login.
    pub user_ca_fingerprints: Vec<String>,
}

/// The binary KRL of a bundle, checked for structure.
pub fn decode_krl(bundle: &AgentBundle) -> Result<Vec<u8>, String> {
    let bytes = STANDARD
        .decode(bundle.krl.trim())
        .map_err(|e| format!("revocation list is not base64: {e}"))?;
    if bytes.len() > KRL_MAX {
        return Err("revocation list is larger than 32 MiB".into());
    }
    krl::check(&bytes).map_err(|e| format!("revocation list: {e}"))?;
    Ok(bytes)
}

/// First length-prefixed string of an SSH wire blob, and the rest.
fn wire_string(blob: &[u8]) -> Option<(&[u8], &[u8])> {
    let len = usize::try_from(u32::from_be_bytes(blob.get(..4)?.try_into().ok()?)).ok()?;
    let rest = blob.get(4..)?;
    (rest.len() >= len).then(|| rest.split_at(len))
}

/// `type base64 [comment]` with a blob that names the same type. Returns
/// the normalised line and the decoded blob.
fn key_line(line: &str, what: &str) -> Result<(String, Vec<u8>), String> {
    if line.chars().any(char::is_control) {
        return Err(format!("{what} contains a control character"));
    }
    let mut parts = line.split_whitespace();
    let (Some(kind), Some(b64)) = (parts.next(), parts.next()) else {
        return Err(format!("{what} is not a public key line"));
    };
    let blob = STANDARD
        .decode(b64)
        .map_err(|_| format!("{what} is not a public key line (bad base64)"))?;
    if wire_string(&blob).map(|(t, _)| t) != Some(kind.as_bytes()) {
        return Err(format!("{what}: key type does not match its data"));
    }
    let comment: Vec<&str> = parts.collect();
    let mut out = format!("{kind} {b64}");
    if !comment.is_empty() {
        out.push(' ');
        out.push_str(&comment.join(" "));
    }
    Ok((out, blob))
}

/// The 32-byte ed25519 key inside a plain key blob or a certificate blob.
fn ed25519_key(blob: &[u8], is_cert: bool) -> Option<&[u8]> {
    let (_, rest) = wire_string(blob)?;
    let rest = if is_cert { wire_string(rest)?.1 } else { rest };
    let (key, _) = wire_string(rest)?;
    (key.len() == 32).then_some(key)
}

/// A name that is safe as a file name and is a plausible Linux account.
pub fn valid_os_user(user: &str) -> bool {
    let mut chars = user.chars();
    let first_ok = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    first_ok
        && user.len() <= 64
        && user
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '@' | '$'))
}

/// Same alphabet as the Team CA's certificate principals.
pub fn valid_principal(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= 128
        && p.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '@' | '/' | ':'))
}

/// Checks the CA keys, OS users, principals and host certificate.
///
/// `host_key_pub` is the content of `ssh_host_ed25519_key.pub`; a host
/// certificate must be for exactly that key.
pub fn validate_trust(bundle: &AgentBundle, host_key_pub: Option<&str>) -> Result<Trust, String> {
    if bundle.user_cas.is_empty() {
        return Err("no user CA key".into());
    }
    let mut user_ca = HEADER.to_owned();
    let mut user_ca_fingerprints = Vec::new();
    for (i, line) in bundle.user_cas.iter().enumerate() {
        let what = format!("user CA key {}", i + 1);
        let (line, blob) = key_line(line, &what)?;
        let kind = line.split(' ').next().unwrap_or_default();
        if !CA_KEY_TYPES.contains(&kind) {
            return Err(format!("{what}: unsupported key type {kind}"));
        }
        user_ca_fingerprints.push(krl::fingerprint(&blob));
        user_ca.push_str(&line);
        user_ca.push('\n');
    }

    let mut merged: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for entry in &bundle.os_users {
        if !valid_os_user(&entry.user) {
            return Err(format!("invalid OS user name {:?}", entry.user));
        }
        let list = merged.entry(entry.user.clone()).or_default();
        for p in &entry.principals {
            if !valid_principal(p) {
                return Err(format!(
                    "invalid principal {p:?} for OS user {}",
                    entry.user
                ));
            }
            if !list.contains(p) {
                list.push(p.clone());
            }
        }
    }
    let principals = merged
        .into_iter()
        .filter(|(_, list)| !list.is_empty())
        .map(|(user, list)| {
            let mut text = HEADER.to_owned();
            for p in list {
                text.push_str(&p);
                text.push('\n');
            }
            (user, text.into_bytes())
        })
        .collect();

    let host_cert = match bundle.host_certificate.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(line) => {
            let (line, blob) = key_line(line, "host certificate")?;
            if !line.starts_with(HOST_CERT_TYPE) {
                return Err("host certificate is not an ed25519 certificate".into());
            }
            let ours = host_key_pub
                .and_then(|text| key_line(text.trim(), "host key").ok())
                .ok_or("host certificate received but this server has no ed25519 host key")?;
            if ed25519_key(&blob, true).is_none()
                || ed25519_key(&blob, true) != ed25519_key(&ours.1, false)
            {
                return Err("host certificate is for a different host key".into());
            }
            Some(format!("{line}\n").into_bytes())
        }
    };

    Ok(Trust {
        user_ca: user_ca.into_bytes(),
        principals,
        host_cert,
        user_ca_fingerprints,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use jafari_team_ca::ssh_key::PublicKey;
    use jafari_team_ca::{CaRevocations, CaSigner, FileSigner, Krl};
    use jafari_team_proto::OsUser;

    pub(crate) struct Fixture {
        pub user_ca: FileSigner,
        pub host_ca: FileSigner,
        pub host_key_pub: String,
        host_key: PublicKey,
    }

    impl Fixture {
        pub(crate) fn new() -> Self {
            let host = jafari_team_ca::generate_ed25519("host").unwrap();
            Self {
                user_ca: FileSigner::generate("user-ca").unwrap(),
                host_ca: FileSigner::generate("host-ca").unwrap(),
                host_key_pub: host.public_key().to_openssh().unwrap(),
                host_key: host.public_key().clone(),
            }
        }

        pub(crate) fn host_cert(&self) -> String {
            jafari_team_ca::issue_host_certificate(
                &self.host_ca,
                &self.host_key,
                1,
                &["prod-01.acme.internal".to_owned()],
                1_800_000_000,
                86_400,
            )
            .unwrap()
            .to_openssh()
            .unwrap()
        }

        pub(crate) fn krl(&self, version: u64, serials: &[u64]) -> String {
            let krl = Krl {
                version,
                comment: "acme".into(),
                cas: vec![CaRevocations {
                    ca_key: self.user_ca.public_key().to_bytes().unwrap(),
                    serials: serials.to_vec(),
                    key_ids: vec![],
                }],
                keys: vec![],
            };
            STANDARD.encode(krl.encode(1_800_000_000))
        }

        pub(crate) fn bundle(&self, config_version: u64, krl_version: u64) -> AgentBundle {
            AgentBundle {
                config_version,
                user_cas: vec![self.user_ca.public_key().to_openssh().unwrap()],
                os_users: vec![
                    OsUser {
                        user: "deploy".into(),
                        principals: vec!["env-prod".into(), "grp-billing".into()],
                    },
                    OsUser {
                        user: "intern".into(),
                        principals: vec!["env-dev".into()],
                    },
                ],
                host_certificate: None,
                krl_version,
                krl: self.krl(krl_version, &[]),
                poll_interval_secs: 30,
                enforce_certificates_only: false,
            }
        }
    }

    #[test]
    fn a_good_bundle_becomes_file_contents() {
        let f = Fixture::new();
        let mut b = f.bundle(1, 1);
        b.host_certificate = Some(f.host_cert());
        b.os_users.push(OsUser {
            user: "deploy".into(),
            principals: vec!["env-prod".into(), "env-staging".into()],
        });
        b.os_users.push(OsUser {
            user: "nobody".into(),
            principals: vec![],
        });
        let t = validate_trust(&b, Some(&f.host_key_pub)).unwrap();
        let ca = String::from_utf8(t.user_ca).unwrap();
        assert!(ca.starts_with("# Managed by jafari-team-agent"));
        assert!(ca.contains("\nssh-ed25519 AAAA"));
        assert!(ca.ends_with('\n'));
        let deploy = String::from_utf8(t.principals["deploy"].clone()).unwrap();
        assert!(deploy.ends_with("env-prod\ngrp-billing\nenv-staging\n"));
        assert!(!t.principals.contains_key("nobody"));
        assert_eq!(t.principals.len(), 2);
        assert!(t.host_cert.unwrap().starts_with(HOST_CERT_TYPE.as_bytes()));
        assert_eq!(krl::check(&decode_krl(&b).unwrap()).unwrap().version, 1);
    }

    #[test]
    fn hostile_names_and_lines_are_refused() {
        let f = Fixture::new();
        for user in [
            "../../etc/cron.d/x",
            "a/b",
            "",
            ".hidden",
            "-x",
            "a b",
            "a\nb",
        ] {
            let mut b = f.bundle(1, 1);
            b.os_users[0].user = user.into();
            assert!(validate_trust(&b, None).is_err(), "user {user:?}");
        }
        for principal in ["", "a b", "x\nroot", "#all", "cert-authority,x"] {
            let mut b = f.bundle(1, 1);
            b.os_users[0].principals = vec![principal.into()];
            assert!(validate_trust(&b, None).is_err(), "principal {principal:?}");
        }
        let good = f.user_ca.public_key().to_openssh().unwrap();
        for ca in [
            String::new(),
            "ssh-ed25519".into(),
            "ssh-ed25519 !!!".into(),
            format!("{good}\nssh-ed25519 AAAA"),
            good.replacen("ssh-ed25519", "ssh-rsa", 1),
            format!("principals=\"root\" {good}"),
        ] {
            let mut b = f.bundle(1, 1);
            b.user_cas = vec![ca.clone()];
            assert!(validate_trust(&b, None).is_err(), "ca {ca:?}");
        }
        let mut b = f.bundle(1, 1);
        b.user_cas.clear();
        assert!(validate_trust(&b, None).is_err());
    }

    #[test]
    fn host_certificate_must_match_this_host_key() {
        let f = Fixture::new();
        let other = Fixture::new();
        let mut b = f.bundle(1, 1);
        b.host_certificate = Some(other.host_cert());
        assert!(
            validate_trust(&b, Some(&f.host_key_pub))
                .unwrap_err()
                .contains("different host key")
        );
        b.host_certificate = Some(f.host_cert());
        assert!(validate_trust(&b, None).is_err());
        b.host_certificate = Some(f.host_key_pub.clone());
        assert!(validate_trust(&b, Some(&f.host_key_pub)).is_err());
        b.host_certificate = Some("  ".into());
        assert_eq!(validate_trust(&b, None).unwrap().host_cert, None);
    }

    #[test]
    fn a_broken_revocation_list_is_refused() {
        let f = Fixture::new();
        let mut b = f.bundle(1, 1);
        b.krl = "@@@".into();
        assert!(decode_krl(&b).is_err());
        b.krl = STANDARD.encode(b"hello");
        assert!(decode_krl(&b).is_err());
        b.krl = String::new();
        assert!(decode_krl(&b).is_err());
    }
}
