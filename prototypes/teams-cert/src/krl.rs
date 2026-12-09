//! Minimal OpenSSH Key Revocation List encoder (PROTOCOL.krl, format 1).
//!
//! `ssh-key` reads and builds certificates but has no KRL support, and the Team
//! Server must not shell out to `ssh-keygen -k`. The subset written here is what
//! Teams needs: certificates revoked by serial or key id under one CA, and whole
//! device keys revoked explicitly. No signature section: sshd does not require it
//! and the file reaches servers over the agent's authenticated channel.

const MAGIC: u64 = 0x5353_484b_524c_0a00; // "SSHKRL\n\0"
const FORMAT_VERSION: u32 = 1;

const SECTION_CERTIFICATES: u8 = 1;
const SECTION_EXPLICIT_KEY: u8 = 2;
const CERT_SERIAL_LIST: u8 = 0x20;
const CERT_KEY_ID: u8 = 0x23;

#[derive(Default)]
pub struct Krl {
    /// Monotonic version; agents keep the newest.
    pub version: u64,
    pub comment: String,
    /// Wire blob of the CA public key the certificate entries apply to.
    pub ca_key: Vec<u8>,
    pub serials: Vec<u64>,
    pub key_ids: Vec<String>,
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
    u32be(out, u32::try_from(bytes.len()).expect("KRL field too long"));
    out.extend_from_slice(bytes);
}

impl Krl {
    pub fn encode(&self, generated_at: u64) -> Vec<u8> {
        let mut out = Vec::new();
        u64be(&mut out, MAGIC);
        u32be(&mut out, FORMAT_VERSION);
        u64be(&mut out, self.version);
        u64be(&mut out, generated_at);
        u64be(&mut out, 0); // flags
        string(&mut out, b""); // reserved
        string(&mut out, self.comment.as_bytes());

        if !self.serials.is_empty() || !self.key_ids.is_empty() {
            let mut sec = Vec::new();
            string(&mut sec, &self.ca_key);
            string(&mut sec, b""); // reserved
            if !self.serials.is_empty() {
                // sshd rejects an unsorted list.
                let mut serials = self.serials.clone();
                serials.sort_unstable();
                serials.dedup();
                let mut list = Vec::new();
                for s in serials {
                    u64be(&mut list, s);
                }
                sec.push(CERT_SERIAL_LIST);
                string(&mut sec, &list);
            }
            if !self.key_ids.is_empty() {
                let mut ids = Vec::new();
                for id in &self.key_ids {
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
