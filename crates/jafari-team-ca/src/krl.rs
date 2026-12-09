//! OpenSSH Key Revocation List encoder (PROTOCOL.krl, format 1).
//!
//! `ssh-key` has no KRL support and the Team Server must not shell out to
//! `ssh-keygen -k`. The subset written here is what Teams needs: certificates
//! revoked by serial or key id under one CA, and whole device keys revoked
//! explicitly. No signature section: sshd does not require one and the file
//! reaches servers over the agent's authenticated channel. Proven against
//! OpenSSH 9.7 sshd and `ssh-keygen -Q` (prototypes/teams-cert).

const MAGIC: u64 = 0x5353_484b_524c_0a00; // "SSHKRL\n\0"
const FORMAT_VERSION: u32 = 1;

const SECTION_CERTIFICATES: u8 = 1;
const SECTION_EXPLICIT_KEY: u8 = 2;
const CERT_SERIAL_LIST: u8 = 0x20;
const CERT_KEY_ID: u8 = 0x23;

/// Certificates of one CA revoked by serial or key id.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CaRevocations {
    /// Wire blob of the CA public key (`PublicKey::to_bytes`).
    pub ca_key: Vec<u8>,
    pub serials: Vec<u64>,
    pub key_ids: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Krl {
    /// Monotonic version; agents keep the newest.
    pub version: u64,
    pub comment: String,
    /// One entry per CA (two during a CA rotation).
    pub cas: Vec<CaRevocations>,
    /// Wire blobs of plain public keys (device keys) revoked outright.
    pub keys: Vec<Vec<u8>>,
}

fn u32be(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn u64be(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn string(out: &mut Vec<u8>, bytes: &[u8]) {
    // A KRL field over 4 GiB cannot occur: the inputs are bounded lists of
    // short keys and ids; saturate rather than panic.
    u32be(out, u32::try_from(bytes.len()).unwrap_or(u32::MAX));
    out.extend_from_slice(bytes);
}

impl Krl {
    /// Binary KRL as sshd's `RevokedKeys` expects it.
    pub fn encode(&self, generated_at: u64) -> Vec<u8> {
        let mut out = Vec::new();
        u64be(&mut out, MAGIC);
        u32be(&mut out, FORMAT_VERSION);
        u64be(&mut out, self.version);
        u64be(&mut out, generated_at);
        u64be(&mut out, 0); // flags
        string(&mut out, b""); // reserved
        string(&mut out, self.comment.as_bytes());

        for ca in &self.cas {
            if ca.serials.is_empty() && ca.key_ids.is_empty() {
                continue;
            }
            let mut sec = Vec::new();
            string(&mut sec, &ca.ca_key);
            string(&mut sec, b""); // reserved
            if !ca.serials.is_empty() {
                // sshd rejects an unsorted list.
                let mut serials = ca.serials.clone();
                serials.sort_unstable();
                serials.dedup();
                let mut list = Vec::new();
                for s in serials {
                    u64be(&mut list, s);
                }
                sec.push(CERT_SERIAL_LIST);
                string(&mut sec, &list);
            }
            if !ca.key_ids.is_empty() {
                let mut ids = Vec::new();
                for id in &ca.key_ids {
                    string(&mut ids, id.as_bytes());
                }
                sec.push(CERT_KEY_ID);
                string(&mut sec, &ids);
            }
            out.push(SECTION_CERTIFICATES);
            string(&mut out, &sec);
        }

        if !self.keys.is_empty() {
            let mut sec = Vec::new();
            for k in &self.keys {
                string(&mut sec, k);
            }
            out.push(SECTION_EXPLICIT_KEY);
            string(&mut out, &sec);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_krl_is_header_only() {
        let k = Krl {
            version: 7,
            comment: "acme".into(),
            ..Default::default()
        };
        let b = k.encode(1_700_000_000);
        assert_eq!(&b[..8], &MAGIC.to_be_bytes());
        assert_eq!(&b[8..12], &1u32.to_be_bytes());
        assert_eq!(&b[12..20], &7u64.to_be_bytes());
        // magic 8 + format 4 + version 8 + date 8 + flags 8 + reserved 4 + comment 4+4
        assert_eq!(b.len(), 48);
    }

    #[test]
    fn serials_are_sorted_and_deduplicated() {
        let k = Krl {
            version: 1,
            cas: vec![CaRevocations {
                ca_key: vec![1, 2, 3],
                serials: vec![9, 2, 9, 5],
                key_ids: vec![],
            }],
            ..Default::default()
        };
        let b = k.encode(0);
        let tail = &b[b.len() - 24..];
        assert_eq!(
            tail,
            [2u64.to_be_bytes(), 5u64.to_be_bytes(), 9u64.to_be_bytes()].concat()
        );
    }
}
