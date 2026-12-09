//! Append-only, hash-chained audit log (TD-008, threats T2/T3).
//!
//! # The chain
//!
//! Records are numbered `seq = 1, 2, 3 …` without gaps. Each carries
//!
//! ```text
//! hash(n) = lowercase_hex( SHA-256( hash(n-1) ‖ "\n" ‖ canonical(n) ) )
//! hash(0) = "0" × 64                      (the genesis value)
//! ```
//!
//! where `hash(n-1)` enters as its 64 ASCII hex characters and `canonical(n)`
//! is the UTF-8 text of this JSON array, with no whitespace:
//!
//! ```text
//! [seq, at, source, kind, memberId, memberLogin, deviceId, serverId,
//!  serverName, environment, details]
//! ```
//!
//! - `seq`, `at`: decimal integers; `source`, `kind`: strings;
//! - the six optional fields: a string or `null` (`environment` is the wire
//!   name: `production`, `staging`, `development`, `testing`);
//! - `details`: a JSON object whose keys are sorted by Unicode code point at
//!   every nesting level; integers in decimal, no floats are ever written;
//! - strings are escaped the way `serde_json` does: `\"`, `\\`, `\b`, `\f`,
//!   `\n`, `\r`, `\t`, `\u00XX` for the other characters below U+0020, and
//!   everything else as literal UTF-8.
//!
//! Any third party holding the records (for example from the SIEM export) can
//! recompute the chain with nothing but SHA-256.
//!
//! # One line, many nodes
//!
//! An append first takes the head of the chain under a row lock
//! (`Tx::audit_head_lock`), so concurrent transactions on any number of
//! server nodes are serialised and the chain cannot fork. The record commits
//! in the same transaction as the action it describes.

use jafari_team_proto::{AuditRecord, AuditVerification, Environment};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::model::{MemberRow, ServerRow, enum_str};
use crate::store::{StoreResult, Tx};

pub const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

pub const SOURCE_SERVER: &str = "server";
pub const SOURCE_AGENT: &str = "agent";
pub const SOURCE_CLIENT: &str = "client";

/// A record before it has a place in the chain.
#[derive(Clone, Debug)]
pub struct AuditDraft {
    pub source: &'static str,
    pub kind: String,
    pub member_id: Option<String>,
    pub member_login: Option<String>,
    pub device_id: Option<String>,
    pub server_id: Option<String>,
    pub server_name: Option<String>,
    pub environment: Option<Environment>,
    pub details: Value,
}

impl AuditDraft {
    pub fn new(source: &'static str, kind: impl Into<String>) -> Self {
        Self {
            source,
            kind: kind.into(),
            member_id: None,
            member_login: None,
            device_id: None,
            server_id: None,
            server_name: None,
            environment: None,
            details: Value::Object(Default::default()),
        }
    }

    /// Something the Team Server itself did or decided.
    pub fn server(kind: impl Into<String>) -> Self {
        Self::new(SOURCE_SERVER, kind)
    }

    /// The member the record is about (for admin actions the acting admin is
    /// in `details.by`).
    pub fn member(mut self, m: &MemberRow) -> Self {
        self.member_id = Some(m.id.clone());
        self.member_login = Some(m.login.clone());
        self
    }

    pub fn device(mut self, id: &str) -> Self {
        self.device_id = Some(id.to_owned());
        self
    }

    pub fn target_server(mut self, s: &ServerRow) -> Self {
        self.server_id = Some(s.id.clone());
        self.server_name = Some(s.name.clone());
        self.environment = Some(s.environment);
        self
    }

    pub fn details(mut self, details: Value) -> Self {
        self.details = details;
        self
    }

    /// Adds who performed an administrative action.
    pub fn by(mut self, actor: &MemberRow) -> Self {
        if let Value::Object(map) = &mut self.details {
            map.insert("by".into(), Value::String(actor.login.clone()));
            map.insert("byMemberId".into(), Value::String(actor.id.clone()));
        }
        self
    }
}

fn write_canonical(v: &Value, out: &mut String) {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(k.clone()).to_string());
                out.push(':');
                write_canonical(&map[k], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

/// Compact JSON with object keys sorted at every level.
pub fn canonical_json(v: &Value) -> String {
    let mut out = String::new();
    write_canonical(v, &mut out);
    out
}

/// The exact text that is hashed for a record (module docs).
pub fn canonical_record(r: &AuditRecord) -> String {
    let opt = |s: &Option<String>| s.clone().map_or(Value::Null, Value::String);
    canonical_json(&Value::Array(vec![
        Value::from(r.seq),
        Value::from(r.at),
        Value::String(r.source.clone()),
        Value::String(r.kind.clone()),
        opt(&r.member_id),
        opt(&r.member_login),
        opt(&r.device_id),
        opt(&r.server_id),
        opt(&r.server_name),
        r.environment
            .map_or(Value::Null, |e| Value::String(enum_str(&e))),
        r.details.clone(),
    ]))
}

pub fn record_hash(prev_hash: &str, r: &AuditRecord) -> String {
    let mut h = Sha256::new();
    h.update(prev_hash.as_bytes());
    h.update(b"\n");
    h.update(canonical_record(r).as_bytes());
    hex::encode(h.finalize())
}

/// Appends a record to the chain inside the caller's transaction.
pub async fn append(tx: &mut dyn Tx, now: i64, draft: AuditDraft) -> StoreResult<AuditRecord> {
    let (head_seq, head_hash) = tx.audit_head_lock().await?;
    let mut record = AuditRecord {
        seq: head_seq as u64 + 1,
        at: now,
        source: draft.source.to_owned(),
        kind: draft.kind,
        member_id: draft.member_id,
        member_login: draft.member_login,
        device_id: draft.device_id,
        server_id: draft.server_id,
        server_name: draft.server_name,
        environment: draft.environment,
        details: draft.details,
        hash: String::new(),
    };
    record.hash = record_hash(&head_hash, &record);
    tx.audit_insert(&record).await?;
    Ok(record)
}

/// Recomputes the chain up to the head committed when the check starts and
/// compares it with that head. Takes no lock: appends continue meanwhile and
/// records newer than the captured head are simply not part of this run.
pub async fn verify(tx: &mut dyn Tx) -> StoreResult<AuditVerification> {
    let (head_seq, head_hash) = tx.audit_head().await?;
    let head_seq = head_seq as u64;
    let mut prev_hash = GENESIS_HASH.to_owned();
    let mut prev_seq = 0u64;
    let mut broken_at = None;
    'scan: while prev_seq < head_seq {
        let batch = tx.audit_after(prev_seq as i64, 1000).await?;
        if batch.is_empty() {
            break;
        }
        for r in &batch {
            if r.seq > head_seq {
                break 'scan;
            }
            // A missing record breaks the chain at the first one after the gap.
            if r.seq != prev_seq + 1 || record_hash(&prev_hash, r) != r.hash {
                broken_at = Some(r.seq);
                break 'scan;
            }
            prev_seq = r.seq;
            prev_hash.clone_from(&r.hash);
        }
    }
    // Records cut off the end leave the head pointing past the last one; a
    // rewritten tail no longer hashes to the head.
    if broken_at.is_none() && (prev_seq != head_seq || prev_hash != head_hash) {
        broken_at = Some(prev_seq + 1);
    }
    Ok(AuditVerification {
        ok: broken_at.is_none(),
        records: prev_seq,
        broken_at,
        head_hash,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record() -> AuditRecord {
        AuditRecord {
            seq: 1,
            at: 1_800_000_000,
            source: "server".into(),
            kind: "certificate.issue".into(),
            member_id: Some("m1".into()),
            member_login: Some("alice".into()),
            device_id: None,
            server_id: None,
            server_name: None,
            environment: Some(Environment::Production),
            details: json!({"serial": 7, "b": {"z": 1, "a": "x\n\"y\""}, "a": [true, null]}),
            hash: String::new(),
        }
    }

    #[test]
    fn canonical_text_is_fixed() {
        assert_eq!(
            canonical_record(&record()),
            r#"[1,1800000000,"server","certificate.issue","m1","alice",null,null,null,"production",{"a":[true,null],"b":{"a":"x\n\"y\"","z":1},"serial":7}]"#
        );
    }

    #[test]
    fn hash_is_sha256_of_prev_newline_canonical() {
        let r = record();
        let mut h = Sha256::new();
        h.update(format!("{GENESIS_HASH}\n{}", canonical_record(&r)).as_bytes());
        assert_eq!(record_hash(GENESIS_HASH, &r), hex::encode(h.finalize()));
        // Any field change moves the hash.
        let mut other = record();
        other.member_login = Some("mallory".into());
        assert_ne!(
            record_hash(GENESIS_HASH, &r),
            record_hash(GENESIS_HASH, &other)
        );
        assert_ne!(
            record_hash(GENESIS_HASH, &r),
            record_hash(&"1".repeat(64), &r)
        );
    }
}
