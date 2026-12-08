//! History and saved requests of the HTTP client, and the history of the
//! network diagnostics (ТЗ §10 «история проверок», §11).
//!
//! Stored as JSON documents in the `settings` table (no migration, see
//! `jafari_storage::http_client`). Secrets never go there: the history
//! drops them (the default ТЗ §11 asks for), a saved request keeps them in
//! the secret store (OS keychain or the vault) under `http-request:<id>`.

use std::sync::OnceLock;

use jafari_security::SecretString;
use jafari_storage::http_client::HttpDoc;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::NetSource;
use super::curl::is_secret_header;
use super::diag::{DiagResult, cap};
use super::http::{AuthKind, BodyKind, HttpBody, HttpResponse, HttpSpec, redact_url};
use crate::{Core, CoreError, CoreResult};

/// Entries kept in the HTTP history.
pub const HTTP_HISTORY_MAX: usize = 200;
/// Checks kept in the diagnostics history.
pub const DIAG_HISTORY_MAX: usize = 100;
/// A request body kept in the history.
const HISTORY_BODY_MAX: usize = 64 * 1024;
/// Raw output of a check kept in its history.
const DIAG_RAW_MAX: usize = 16 * 1024;
const SAVED_MAX: usize = 1000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HttpHistoryEntry {
    pub id: String,
    #[ts(type = "number")]
    pub at: i64,
    pub source: NetSource,
    /// The server's profile name (server source).
    pub server: Option<String>,
    /// The request without its secrets.
    pub spec: HttpSpec,
    pub status: Option<u16>,
    /// The failure code when there was no answer.
    pub failure: Option<String>,
    pub total_ms: Option<f64>,
    #[ts(type = "number")]
    pub body_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SavedRequest {
    pub id: String,
    pub name: String,
    /// The collection it belongs to (empty: none).
    pub collection: String,
    /// The request without its secrets.
    pub spec: HttpSpec,
    /// Its secrets are in the secret store.
    pub has_secrets: bool,
    #[ts(type = "number")]
    pub updated_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SaveRequestInput {
    /// Replace this saved request; `None` = a new one.
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub collection: String,
    pub spec: HttpSpec,
    /// Keep the tokens and passwords (in the secret store). Without it the
    /// request is saved without them.
    #[serde(default)]
    pub keep_secrets: bool,
}

/// What lives in the secret store for one saved request.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedSecrets {
    pub token: String,
    pub password: String,
    pub key_passphrase: String,
    pub proxy_password: String,
    /// Secret headers, by name.
    pub headers: Vec<(String, String)>,
    /// The URL when its query carries credentials (stored masked).
    pub url: Option<String>,
    /// Form / multipart text fields with a credential-like name (`password`,
    /// `client_secret`, `*_token` …), by name.
    pub fields: Vec<(String, String)>,
    /// The JSON / XML body when it carries credential-like keys (stored masked).
    pub body: Option<String>,
}

impl SavedSecrets {
    pub fn is_empty(&self) -> bool {
        self.token.is_empty()
            && self.password.is_empty()
            && self.key_passphrase.is_empty()
            && self.proxy_password.is_empty()
            && self.headers.iter().all(|(_, v)| v.is_empty())
            && self.url.is_none()
            && self.fields.iter().all(|(_, v)| v.is_empty())
            && self.body.is_none()
    }
}

/// What a masked secret looks like in a stored body.
const BODY_MASK: &str = "***";

/// A form field, JSON key or XML element that holds a credential.
pub fn is_secret_name(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase().replace('-', "_");
    matches!(
        n.as_str(),
        "password"
            | "passwd"
            | "pass"
            | "pwd"
            | "passphrase"
            | "secret"
            | "client_secret"
            | "token"
            | "access_token"
            | "refresh_token"
            | "id_token"
            | "auth_token"
            | "api_key"
            | "apikey"
            | "private_key"
    ) || n.ends_with("password")
        || n.ends_with("passwd")
        || n.ends_with("_token")
        || n.ends_with("_secret")
        || n.ends_with("_api_key")
}

/// Valid JSON with the string values of credential-like keys replaced by
/// `mask(key)`, the rest byte for byte; `None` when nothing was masked (or it
/// is not JSON).
fn mask_json(text: &str, mask: &dyn Fn(&str) -> String) -> Option<String> {
    serde_json::from_str::<serde::de::IgnoredAny>(text).ok()?;
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut last, mut changed) = (0usize, 0usize, false);
    // The key just read is a secret one and its value has not come yet.
    let mut secret_key: Option<&str> = None;
    while i < b.len() {
        if b[i] != b'"' {
            if secret_key.is_some() && !b[i].is_ascii_whitespace() && b[i] != b':' {
                secret_key = None;
            }
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        while i < b.len() && b[i] != b'"' {
            i += if b[i] == b'\\' { 2 } else { 1 };
        }
        // Valid JSON: the closing quote is there.
        let end = i.min(b.len() - 1);
        i = end + 1;
        let content = &text[start + 1..end];
        let mut j = i;
        while j < b.len() && b[j].is_ascii_whitespace() {
            j += 1;
        }
        if j < b.len() && b[j] == b':' {
            secret_key = is_secret_name(content).then_some(content);
            continue;
        }
        if let Some(key) = secret_key.take()
            && !content.is_empty()
        {
            out.push_str(&text[last..=start]);
            out.push_str(&mask(key));
            last = end;
            changed = true;
        }
    }
    out.push_str(&text[last..]);
    changed.then_some(out)
}

/// XML / SOAP with the text of credential-like elements (`<Password>`,
/// `<wsse:Password>`, `<token>` …) replaced by `mask(name)`; `None` when
/// nothing was masked.
fn mask_xml(text: &str, mask: &dyn Fn(&str) -> String) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut changed = false;
    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        let after = &rest[lt..];
        let Some(gt) = after.find('>') else {
            break;
        };
        let tag = &after[..=gt];
        out.push_str(tag);
        rest = &after[gt + 1..];
        let inner = &tag[1..tag.len() - 1];
        if inner.starts_with(['/', '!', '?']) || inner.ends_with('/') {
            continue;
        }
        let qname = inner.split(char::is_whitespace).next().unwrap_or("");
        let local = qname.rsplit(':').next().unwrap_or(qname);
        if qname.is_empty() || !is_secret_name(local) {
            continue;
        }
        if let Some(end) = rest.find(&format!("</{qname}>")) {
            let value = &rest[..end];
            if !value.trim().is_empty() && !value.contains('<') {
                out.push_str(&mask(local));
                rest = &rest[end..];
                changed = true;
            }
        }
    }
    out.push_str(rest);
    changed.then_some(out)
}

/// The body's text with its credentials masked (JSON and XML/SOAP bodies).
pub fn mask_body_text(body: &HttpBody, mask: &dyn Fn(&str) -> String) -> Option<String> {
    match body.kind {
        BodyKind::Json => mask_json(&body.text, mask),
        BodyKind::Xml => mask_xml(&body.text, mask),
        _ => None,
    }
}

/// Takes the credentials out of a body: credential-like form fields are
/// emptied (their values returned), a JSON / XML body is masked (the original
/// returned).
fn strip_body(body: &mut HttpBody, out: &mut SavedSecrets) {
    if matches!(body.kind, BodyKind::Form | BodyKind::Multipart) {
        for f in &mut body.fields {
            if !f.file && is_secret_name(&f.name) && !f.value.is_empty() {
                out.fields
                    .push((f.name.trim().to_owned(), std::mem::take(&mut f.value)));
            }
        }
    }
    if let Some(masked) = mask_body_text(body, &|_| BODY_MASK.to_owned()) {
        out.body = Some(std::mem::replace(&mut body.text, masked));
    }
}

/// The body for a cURL export without secrets: placeholders like the headers'.
pub fn body_placeholders(spec: &mut HttpSpec) {
    let placeholder = |name: &str| format!("{{{{{}}}}}", name.to_ascii_lowercase());
    if matches!(spec.body.kind, BodyKind::Form | BodyKind::Multipart) {
        for f in &mut spec.body.fields {
            if !f.file && is_secret_name(&f.name) && !f.value.is_empty() {
                f.value = placeholder(f.name.trim());
            }
        }
    }
    if let Some(masked) = mask_body_text(&spec.body, &placeholder) {
        spec.body.text = masked;
    }
}

/// `spec` without secrets, and the secrets taken out.
pub fn strip_secrets(spec: &HttpSpec) -> (HttpSpec, SavedSecrets) {
    let mut s = spec.clone();
    let mut out = SavedSecrets {
        token: std::mem::take(&mut s.auth.token),
        password: std::mem::take(&mut s.auth.password),
        key_passphrase: std::mem::take(&mut s.key_passphrase),
        ..SavedSecrets::default()
    };
    if let Some(p) = s.proxy.as_mut() {
        out.proxy_password = std::mem::take(&mut p.password);
    }
    for h in &mut s.headers {
        if h.secret || is_secret_header(&h.name) {
            h.secret = true;
            out.headers
                .push((h.name.trim().to_owned(), std::mem::take(&mut h.value)));
        }
    }
    let masked = redact_url(&s.url);
    if masked != s.url {
        out.url = Some(std::mem::replace(&mut s.url, masked));
    }
    strip_body(&mut s.body, &mut out);
    (s, out)
}

/// Fills what the form left blank with the stored secrets.
pub fn apply_secrets(spec: &mut HttpSpec, secrets: &SavedSecrets) {
    if spec.auth.token.is_empty() && spec.auth.kind == AuthKind::Bearer {
        spec.auth.token.clone_from(&secrets.token);
    }
    if spec.auth.password.is_empty() && spec.auth.kind == AuthKind::Basic {
        spec.auth.password.clone_from(&secrets.password);
    }
    if spec.key_passphrase.is_empty() {
        spec.key_passphrase.clone_from(&secrets.key_passphrase);
    }
    if let Some(p) = spec.proxy.as_mut()
        && p.password.is_empty()
    {
        p.password.clone_from(&secrets.proxy_password);
    }
    for h in &mut spec.headers {
        if h.value.is_empty()
            && let Some((_, v)) = secrets
                .headers
                .iter()
                .find(|(n, _)| n.eq_ignore_ascii_case(h.name.trim()))
        {
            h.value.clone_from(v);
        }
    }
    if let Some(u) = &secrets.url
        && redact_url(u) == spec.url
    {
        spec.url.clone_from(u);
    }
    if matches!(spec.body.kind, BodyKind::Form | BodyKind::Multipart) {
        for f in &mut spec.body.fields {
            if !f.file
                && f.value.is_empty()
                && let Some((_, v)) = secrets
                    .fields
                    .iter()
                    .find(|(n, _)| n.eq_ignore_ascii_case(f.name.trim()))
            {
                f.value.clone_from(v);
            }
        }
    }
    // The stored body comes back only while the form still shows its masked
    // copy: an edited body is the user's.
    if let Some(original) = &secrets.body {
        let probe = HttpBody {
            text: original.clone(),
            ..spec.body.clone()
        };
        if mask_body_text(&probe, &|_| BODY_MASK.to_owned()).as_deref() == Some(&spec.body.text) {
            spec.body.text.clone_from(original);
        }
    }
}

fn secret_key(id: &str) -> String {
    format!("http-request:{id}")
}

fn security_error(e: jafari_security::SecurityError) -> CoreError {
    CoreError::domain(e.code(), e.to_string())
}

/// Read-modify-write of the documents is serialized.
fn doc_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

async fn load<T: serde::de::DeserializeOwned + Send + 'static>(
    core: &Core,
    doc: HttpDoc,
) -> CoreResult<Vec<T>> {
    let storage = core.storage().clone();
    let json = tokio::task::spawn_blocking(move || storage.http_doc_load(doc)).await??;
    // A document this build cannot read (written by a newer one) is shown
    // as empty, never overwritten blindly: saving replaces it only when the
    // user changes something.
    Ok(json
        .and_then(|j| match serde_json::from_str(&j) {
            Ok(v) => Some(v),
            Err(e) => {
                tracing::warn!(error = %e, ?doc, "network document not readable");
                None
            }
        })
        .unwrap_or_default())
}

async fn save<T: Serialize>(core: &Core, doc: HttpDoc, items: &[T]) -> CoreResult<()> {
    let json = serde_json::to_string(items).map_err(|e| CoreError::Internal(e.to_string()))?;
    let storage = core.storage().clone();
    tokio::task::spawn_blocking(move || storage.http_doc_save(doc, &json)).await??;
    Ok(())
}

/// Fills `spec`'s blanks from a saved request's stored secrets.
pub(crate) async fn fill_secrets(core: &Core, id: &str, spec: &mut HttpSpec) -> CoreResult<()> {
    let store = core.secret_store().clone();
    let key = secret_key(id);
    let got = tokio::task::spawn_blocking(move || store.get(&key))
        .await?
        .map_err(security_error)?;
    if let Some(s) = got {
        let secrets: SavedSecrets = serde_json::from_str(s.expose()).unwrap_or_default();
        apply_secrets(spec, &secrets);
    }
    Ok(())
}

/// Appends a sent request to the history, secrets removed.
pub(crate) async fn record_history(
    core: &Core,
    spec: &HttpSpec,
    source: NetSource,
    server: Option<String>,
    at: i64,
    response: &HttpResponse,
) -> CoreResult<()> {
    let (mut clean, _) = strip_secrets(spec);
    clean.body.text = cap(&clean.body.text, HISTORY_BODY_MAX);
    let entry = HttpHistoryEntry {
        id: uuid::Uuid::new_v4().to_string(),
        at,
        source,
        server,
        spec: clean,
        status: response.status,
        failure: response.failure.as_ref().map(|f| f.code.clone()),
        total_ms: response.timings.total_ms,
        body_bytes: response.body_bytes,
    };
    let _g = doc_lock().lock().await;
    let mut list: Vec<HttpHistoryEntry> = load(core, HttpDoc::History).await?;
    list.insert(0, entry);
    list.truncate(HTTP_HISTORY_MAX);
    save(core, HttpDoc::History, &list).await
}

/// Appends a diagnostic to its history (raw output shortened).
pub(crate) async fn record_diag(core: &Core, result: &DiagResult) -> CoreResult<()> {
    let mut r = result.clone();
    r.raw = cap(&r.raw, DIAG_RAW_MAX);
    let _g = doc_lock().lock().await;
    let mut list: Vec<DiagResult> = load(core, HttpDoc::DiagHistory).await?;
    list.insert(0, r);
    list.truncate(DIAG_HISTORY_MAX);
    save(core, HttpDoc::DiagHistory, &list).await
}

impl Core {
    pub async fn http_history(&self) -> CoreResult<Vec<HttpHistoryEntry>> {
        load(self, HttpDoc::History).await
    }

    /// Removes one entry, or all with `None`.
    pub async fn http_history_delete(&self, id: Option<String>) -> CoreResult<()> {
        let _g = doc_lock().lock().await;
        let mut list: Vec<HttpHistoryEntry> = match &id {
            None => Vec::new(),
            Some(_) => load(self, HttpDoc::History).await?,
        };
        if let Some(id) = id {
            list.retain(|e| e.id != id);
        }
        save(self, HttpDoc::History, &list).await
    }

    pub async fn http_saved(&self) -> CoreResult<Vec<SavedRequest>> {
        load(self, HttpDoc::Collections).await
    }

    /// Saves a request into a collection; its secrets go to the secret
    /// store (or nowhere, without `keep_secrets`).
    pub async fn http_save(&self, input: SaveRequestInput) -> CoreResult<SavedRequest> {
        let name = input.name.trim().to_owned();
        if name.is_empty() || name.chars().count() > 200 {
            return Err(CoreError::invalid("name", "1–200 characters"));
        }
        let collection = input.collection.trim().to_owned();
        if collection.chars().count() > 200 {
            return Err(CoreError::invalid("collection", "at most 200 characters"));
        }
        // The URL is checked; the rest may be a draft.
        super::http::parse_url(&input.spec.url)?;
        let id = match input.id {
            Some(id) if uuid::Uuid::parse_str(&id).is_ok() => id,
            Some(_) => return Err(CoreError::invalid("id", "not a saved request")),
            None => uuid::Uuid::new_v4().to_string(),
        };
        let (clean, mut secrets) = strip_secrets(&input.spec);
        let store = self.secret_store().clone();
        let key = secret_key(&id);
        // Blank secret fields of an edited request keep what was stored.
        if input.keep_secrets {
            let k = key.clone();
            let s = store.clone();
            if let Ok(Ok(Some(old))) = tokio::task::spawn_blocking(move || s.get(&k)).await {
                let old: SavedSecrets = serde_json::from_str(old.expose()).unwrap_or_default();
                let mut merged = input.spec.clone();
                apply_secrets(&mut merged, &old);
                secrets = strip_secrets(&merged).1;
            }
        }
        let has_secrets = input.keep_secrets && !secrets.is_empty();
        if has_secrets {
            let json = SecretString::new(
                serde_json::to_string(&secrets).map_err(|e| CoreError::Internal(e.to_string()))?,
            );
            tokio::task::spawn_blocking(move || store.set(&key, &json))
                .await?
                .map_err(security_error)?;
        } else {
            // Best effort: nothing was stored, or a locked vault keeps the
            // orphan entry until it is unlocked.
            let _ = tokio::task::spawn_blocking(move || store.delete(&key)).await;
        }
        let saved = SavedRequest {
            id: id.clone(),
            name,
            collection,
            spec: clean,
            has_secrets,
            updated_at: super::super::ops::now_ms(),
        };
        let _g = doc_lock().lock().await;
        let mut list: Vec<SavedRequest> = load(self, HttpDoc::Collections).await?;
        match list.iter_mut().find(|r| r.id == id) {
            Some(r) => *r = saved.clone(),
            None => {
                if list.len() >= SAVED_MAX {
                    return Err(CoreError::invalid(
                        "collection",
                        "at most 1000 saved requests",
                    ));
                }
                list.push(saved.clone());
            }
        }
        save(self, HttpDoc::Collections, &list).await?;
        Ok(saved)
    }

    pub async fn http_saved_delete(&self, id: String) -> CoreResult<()> {
        let store = self.secret_store().clone();
        let key = secret_key(&id);
        tokio::task::spawn_blocking(move || store.delete(&key))
            .await?
            .map_err(security_error)?;
        let _g = doc_lock().lock().await;
        let mut list: Vec<SavedRequest> = load(self, HttpDoc::Collections).await?;
        list.retain(|r| r.id != id);
        save(self, HttpDoc::Collections, &list).await
    }

    /// A cURL command for the request. Secrets are placeholders unless
    /// `include_secrets` (then a saved request's stored ones fill blanks).
    pub async fn http_export_curl(
        &self,
        spec: HttpSpec,
        include_secrets: bool,
        saved_id: Option<String>,
    ) -> CoreResult<String> {
        let mut spec = spec;
        if include_secrets && let Some(id) = saved_id.as_deref() {
            fill_secrets(self, id, &mut spec).await?;
        }
        if !include_secrets {
            body_placeholders(&mut spec);
        }
        Ok(super::curl::export(&spec, include_secrets))
    }

    pub async fn net_diag_history(&self) -> CoreResult<Vec<DiagResult>> {
        load(self, HttpDoc::DiagHistory).await
    }

    pub async fn net_diag_history_clear(&self) -> CoreResult<()> {
        let _g = doc_lock().lock().await;
        save::<DiagResult>(self, HttpDoc::DiagHistory, &[]).await
    }
}

#[cfg(test)]
mod tests {
    use super::super::http::{HttpAuth, HttpHeader, HttpProxy};
    use super::*;

    fn spec() -> HttpSpec {
        HttpSpec {
            url: "https://api/x?access_token=QS&q=1".into(),
            auth: HttpAuth {
                kind: AuthKind::Bearer,
                token: "TOK".into(),
                ..HttpAuth::default()
            },
            headers: vec![
                HttpHeader {
                    name: "X-Api-Key".into(),
                    value: "KEY".into(),
                    enabled: true,
                    secret: false,
                },
                HttpHeader {
                    name: "Accept".into(),
                    value: "*/*".into(),
                    enabled: true,
                    secret: false,
                },
            ],
            proxy: Some(HttpProxy {
                url: "http://p:1".into(),
                username: "u".into(),
                password: "PP".into(),
            }),
            key_passphrase: "PH".into(),
            ..HttpSpec::default()
        }
    }

    #[test]
    fn secrets_are_stripped_and_restored() {
        let original = spec();
        let (clean, secrets) = strip_secrets(&original);
        let json = serde_json::to_string(&clean).unwrap();
        for s in ["TOK", "KEY", "PP", "PH", "QS"] {
            assert!(!json.contains(s), "{s} leaked: {json}");
        }
        assert!(clean.headers[0].secret && clean.headers[0].value.is_empty());
        assert_eq!(clean.headers[1].value, "*/*");
        assert_eq!(clean.url, "https://api/x?access_token=***&q=1");
        assert!(!secrets.is_empty());
        let mut back = clean.clone();
        apply_secrets(&mut back, &secrets);
        assert_eq!(back.auth.token, "TOK");
        assert_eq!(back.headers[0].value, "KEY");
        assert_eq!(back.proxy.as_ref().unwrap().password, "PP");
        assert_eq!(back.key_passphrase, "PH");
        assert_eq!(back.url, original.url);
        // A value typed in the form wins over the stored one.
        let mut typed = clean;
        typed.auth.token = "NEW".into();
        apply_secrets(&mut typed, &secrets);
        assert_eq!(typed.auth.token, "NEW");
    }

    fn body_spec(kind: BodyKind, text: &str) -> HttpSpec {
        HttpSpec {
            url: "https://api/login".into(),
            body: HttpBody {
                kind,
                text: text.into(),
                ..HttpBody::default()
            },
            ..HttpSpec::default()
        }
    }

    #[test]
    fn credential_fields_of_a_form_are_stripped_and_restored() {
        use super::super::http::FormField;
        let field = |name: &str, value: &str| FormField {
            name: name.into(),
            value: value.into(),
            file: false,
            enabled: true,
        };
        let mut original = body_spec(BodyKind::Form, "");
        original.body.fields = vec![field("username", "alice"), field("password", "FORMPW")];
        let (clean, secrets) = strip_secrets(&original);
        let json = serde_json::to_string(&clean).unwrap();
        assert!(!json.contains("FORMPW"), "{json}");
        assert!(json.contains("alice"));
        assert!(!secrets.is_empty());
        let mut back = clean;
        apply_secrets(&mut back, &secrets);
        assert_eq!(back.body.fields[1].value, "FORMPW");
    }

    #[test]
    fn credential_keys_of_json_and_xml_bodies_are_masked_and_restored() {
        let text = r#"{"user": "alice", "password": "JSONPW", "nested": {"api_key": "KEYVAL", "n": 1}, "esc": "a\"b"}"#;
        let original = body_spec(BodyKind::Json, text);
        let (clean, secrets) = strip_secrets(&original);
        assert!(!clean.body.text.contains("JSONPW") && !clean.body.text.contains("KEYVAL"));
        assert!(
            clean.body.text.contains(r#""password": "***""#),
            "{}",
            clean.body.text
        );
        assert!(clean.body.text.contains(r#""esc": "a\"b""#));
        serde_json::from_str::<serde_json::Value>(&clean.body.text).unwrap();
        let mut back = clean.clone();
        apply_secrets(&mut back, &secrets);
        assert_eq!(back.body.text, text);
        // A body edited after opening stays the user's.
        let mut edited = clean;
        edited.body.text = r#"{"password": "***", "user": "bob"}"#.into();
        apply_secrets(&mut edited, &secrets);
        assert!(edited.body.text.contains("bob"));

        let xml = r#"<soap:Envelope><soap:Header><wsse:Password Type="t">SOAPPW</wsse:Password></soap:Header><soap:Body><x>1</x></soap:Body></soap:Envelope>"#;
        let original = body_spec(BodyKind::Xml, xml);
        let (clean, secrets) = strip_secrets(&original);
        assert!(!clean.body.text.contains("SOAPPW"), "{}", clean.body.text);
        assert!(clean.body.text.contains("<x>1</x>"));
        let mut back = clean;
        apply_secrets(&mut back, &secrets);
        assert_eq!(back.body.text, xml);

        // Nothing to mask: nothing stored, the body untouched.
        let plain = body_spec(BodyKind::Json, r#"{"q": "x"}"#);
        let (clean, secrets) = strip_secrets(&plain);
        assert_eq!(clean.body.text, plain.body.text);
        assert!(secrets.is_empty());
    }

    #[test]
    fn a_curl_export_without_secrets_has_body_placeholders() {
        let mut spec = body_spec(BodyKind::Json, r#"{"password": "JSONPW"}"#);
        body_placeholders(&mut spec);
        assert_eq!(spec.body.text, r#"{"password": "{{password}}"}"#);
    }
}
