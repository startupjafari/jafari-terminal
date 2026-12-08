//! Documents of the HTTP / API client (ТЗ §11, ADR-0025): its history and
//! saved collections, as JSON rows of the existing `settings` key-value
//! table under their own keys. No migration: builds that do not know these
//! keys never read them (they only read `app.settings`), and the schema
//! version stays where it is (MODERNIZATION_PLAN §3.1).
//!
//! The JSON shape belongs to `jafari-core` (`remote::net::store`); here it
//! is an opaque string. **Secrets are never part of it**: tokens and
//! passwords go to the secret store (keychain or vault).

use rusqlite::{OptionalExtension, params};

use crate::util::now_ms;
use crate::{Storage, StorageError, StorageResult};

/// Which document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HttpDoc {
    History,
    Collections,
    /// The network diagnostics' history (ТЗ §10).
    DiagHistory,
}

impl HttpDoc {
    fn key(self) -> &'static str {
        match self {
            Self::History => "http.history",
            Self::Collections => "http.collections",
            Self::DiagHistory => "net.diag_history",
        }
    }
}

/// Largest document accepted (history bodies are cut well below this).
pub const MAX_HTTP_DOC: usize = 8 * 1024 * 1024;

impl Storage {
    /// The stored JSON, `None` when nothing was saved yet.
    pub fn http_doc_load(&self, doc: HttpDoc) -> StorageResult<Option<String>> {
        Ok(self
            .conn()
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [doc.key()],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn http_doc_save(&self, doc: HttpDoc, json: &str) -> StorageResult<()> {
        if json.len() > MAX_HTTP_DOC {
            return Err(StorageError::invalid("http", "document is too large"));
        }
        self.conn().execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![doc.key(), json, now_ms()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documents_round_trip_beside_the_settings() {
        let s = Storage::open_in_memory().unwrap();
        assert_eq!(s.http_doc_load(HttpDoc::History).unwrap(), None);
        s.http_doc_save(HttpDoc::History, "[1]").unwrap();
        s.http_doc_save(HttpDoc::Collections, "[2]").unwrap();
        s.http_doc_save(HttpDoc::History, "[3]").unwrap();
        assert_eq!(
            s.http_doc_load(HttpDoc::History).unwrap().as_deref(),
            Some("[3]")
        );
        assert_eq!(
            s.http_doc_load(HttpDoc::Collections).unwrap().as_deref(),
            Some("[2]")
        );
        // The app settings are untouched and still load.
        assert!(s.load_settings().is_ok());
        let big = "x".repeat(MAX_HTTP_DOC + 1);
        assert!(s.http_doc_save(HttpDoc::History, &big).is_err());
    }
}
